import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { sameJson } from "../../../core/util.ts";
import type { TeamTarget } from "./login.ts";
import type { Tracking } from "./schema.ts";
import { trackingOf } from "./settings.ts";

type SourceState = { provider: string; target: string; readBy: string; enabled: boolean };
type Change = { id: number; at: string; by: { id: string; name: string }; undoable: boolean } & (
  | { kind: "settings"; before: Partial<Tracking>; after: Partial<Tracking> }
  | { kind: "source"; before: SourceState | null; after: SourceState }
);

/** 现在的“定级以后自己开始流程”是谁打开的，没记到是 null。 */
export async function autoFlowOpener(app: App, spaceId: string): Promise<string | null> {
  return (await all<{ actor: string; detail: string }>(app.db, "select actor,detail from audit_events where action='tracking.settings' and target=? order by id desc", spaceId))
    .find(r => (JSON.parse(r.detail) as { after: Partial<Tracking> }).after.autoFlow)?.actor ?? null;
}

/**
 * 设置最近的几次修改，从审计里读，新的在前。撤回就是把 `before` 照平常的接口写回去；`undoable` 是现在还和改完时
 * 一样：之后同一处又改过的，写回去会盖掉后来的改动。
 */
export async function trackingChanges(app: App, spaceId: string): Promise<Change[]> {
  const now = await trackingOf(app, spaceId);
  return seqMap(await all<{ id: number; at: string; actor: string; action: string; detail: string }>(app.db,
    "select id,at,actor,action,detail from audit_events where action in ('tracking.settings','tracking.source') and target=? order by id desc limit 5", spaceId), async r => {
    const base = { id: r.id, at: r.at, by: { id: r.actor, name: await nameForOthers(app, r.actor) } };
    if (r.action === "tracking.settings") {
      const { before, after } = JSON.parse(r.detail) as { before: Partial<Tracking>; after: Partial<Tracking> };
      return { ...base, kind: "settings", before, after, undoable: (Object.keys(after) as (keyof Tracking)[]).every(k => sameJson(now[k] ?? null, after[k])) };
    }
    const { id, before, after } = JSON.parse(r.detail) as { id: string; before: SourceState | null; after: SourceState };
    const t = await one<TeamTarget>(app.db, "select * from item_provider_targets where id=?", id);
    return { ...base, kind: "source", before, after, undoable: !!t && t.read_by === after.readBy && !!t.enabled === after.enabled };
  });
}
