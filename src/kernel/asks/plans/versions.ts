import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { audit } from "../../identity/permissions.ts";

/**
 * 一层一层的改动怎么存（表 `decision_plan_layers`）：一处同时只有一版生效，换下来的都留着，能退回上一版。
 * 判断方案（layers.ts）和检索方式（context/search/plan/）共用，补丁里写什么、谁能改各管各的。
 */
export type LayerPlace<S extends string = string> = { task: string; scope: S; scope_id: string };
export type LayerBy = "agent" | "user" | "proposal";
export type LayerRow<S extends string = string> = LayerPlace<S> & {
  id: string; patch: string; reason: string; by: LayerBy; by_user: string; created_at: string; replaces: string | null;
};
export type LayerKind = {
  /** 审计里的名字：存是 `<audit>.save`，退回是 `<audit>.revert`。历史靠它认出谁退的。 */
  audit: string;
  /** 换了版以后还要成立的。不成立就抛错，整次不算。 */
  check?(app: App): Promise<void>;
};

export async function writeLayer(app: App, next: LayerPlace & { patch: unknown; reason: string; replaces: string | null },
  by: LayerBy, userId: string, kind: LayerKind): Promise<string> {
  const { task, scope, scope_id, patch, reason, replaces } = next;
  const id = newId("dpl"), at = now();
  return withinTx(app.db, async () => {
    if (replaces) await run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", at, replaces);
    await run(app.db, `insert into decision_plan_layers(id,task,scope,scope_id,patch,status,"by",by_user,reason,created_at,replaces)
      values(?,?,?,?,?,'active',?,?,?,?,?)`, id, task, scope, scope_id, JSON.stringify(patch), by, userId, reason, at, replaces);
    await kind.check?.(app);
    await audit(app, userId, `${kind.audit}.save`, id, { task, scope, scope_id, by, reason });
    return id;
  });
}

/** 现在生效的退下来，它换掉的那一版接着生效。`only`：只退这一版。`within`：存了这么久以后就不能再退。 */
export async function revertLayer(app: App, place: LayerPlace, userId: string, reason: string,
  kind: LayerKind, { only, within }: { only?: string; within?: number } = {}): Promise<void> {
  return withinTx(app.db, async () => {
    const current = await one<Pick<LayerRow, "id" | "replaces" | "created_at">>(app.db, `select id,replaces,created_at from decision_plan_layers
      where task=? and scope=? and scope_id=? and status='active'`, place.task, place.scope, place.scope_id);
    if (!current || only && current.id !== only) throw new HttpError(409, "这一版已经被替换或撤回");
    if (within && Date.now() - Date.parse(current.created_at) > within) throw new HttpError(409, `修改已超过 ${within / 86400_000} 天，不能撤回`);
    await run(app.db, "update decision_plan_layers set status='reverted',reverted_at=? where id=?", now(), current.id);
    if (current.replaces) await run(app.db, "update decision_plan_layers set status='active',reverted_at=null where id=?", current.replaces);
    await kind.check?.(app);
    await audit(app, userId, `${kind.audit}.revert`, current.id, { reason, restored: current.replaces });
  });
}

/** 这几处最近的各版，合起来新的在前。替换和撤回都写 reverted_at：沿生效版的 replaces 回溯，链外的旧版才是被撤回的。 */
export async function layerHistory<P>(app: App, task: string, places: Omit<LayerPlace, "task">[], audited: string, limit = 20) {
  type Version = Omit<LayerRow, "task"> & { status: string; reverted_at: string | null; reverted_by: string | null; saved: number | null };
  const rows = (await Promise.all(places.map(({ scope, scope_id }) => all<Version>(app.db, `select l.id,l.scope,l.scope_id,l.patch,l."by",l.by_user,l.reason,l.created_at,
      l.status,l.replaces,l.reverted_at,r.actor as reverted_by,s.id as saved
    from decision_plan_layers l
    left join audit_events s on s.action=? and s.target=l.id
    left join audit_events r on r.action=? and r.target=l.id
    where l.task=? and l.scope=? and l.scope_id=?
    order by l.created_at desc,s.id desc limit ?`, `${audited}.save`, `${audited}.revert`, task, scope, scope_id, limit)))).flat()
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || (b.saved ?? 0) - (a.saved ?? 0)).slice(0, limit);
  const replaced = new Set<string>();
  return rows.map(({ status, replaces, reverted_at, reverted_by, patch, saved: _, ...fields }) => {
    const version = { ...fields, patch: JSON.parse(patch) as P };
    if (status !== "active" && !replaced.has(fields.id))
      return { ...version, state: "reverted" as const, reverted_at, reverted_by: reverted_by ?? undefined };
    if (replaces) replaced.add(replaces);
    return status === "active" ? { ...version, state: "active" as const } : { ...version, state: "replaced" as const, replaced_at: reverted_at };
  });
}
