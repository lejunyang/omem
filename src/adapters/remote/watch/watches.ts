import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { accessibleSpaces, OWNER, personalSpaceId } from "../../../core/users.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { redactUrl } from "../recording/redact.ts";
import { normalizeBrowserUrl } from "../../../context/search/browser/browser-url.ts";
import { deleteRule, findRule, saveRule } from "../../../loops/rules/store.ts";
import type { OmemFacts } from "../../../loops/rules/types.ts";
import type { BrowserWatchResult } from "./watch-results.ts";

const urlSchema = z.string().min(1).max(2000).refine(v => normalizeBrowserUrl(v) !== null, "地址必须是 http(s) URL").transform(redactUrl);
const fields = {
  label: z.string().trim().min(1).max(160),
  condition: z.string().trim().min(1).max(500),
  intervalMinutes: z.number().int().min(5).max(1440),
  whenClosed: z.enum(["open_background", "skip"]),
};
export const watchSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,32}$/, "任务 id 只能用 32 位以内的字母、数字和短横"),
  url: urlSchema, ...fields,
  locator: z.strictObject({ css: z.string().min(1).max(2000), role: z.string().max(300).optional(), name: z.string().max(300).optional(), heading: z.string().max(300).optional() }),
  baselineText: z.string().max(8000), space: z.string().min(1).max(100).optional(),
});
export const watchPatchSchema = z.strictObject(fields).partial().extend({ paused: z.boolean().optional() });
const atSchema = z.iso.datetime({ offset: true }).transform(v => new Date(v).toISOString());
export const watchCheckedSchema = z.strictObject({ at: atSchema, state: z.enum(["ok", "missing", "invalid"]) });
export const watchChangedSchema = z.strictObject({ at: atSchema, url: urlSchema, oldText: z.string().max(8000), newText: z.string().max(8000) });
export const watchQuerySchema = z.strictObject({ url: urlSchema.optional() });

export function parseWatch<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues.map(i => `${i.path.join(".") || "观察任务"}：${i.message}`).join("；"));
  return result.data;
}
export type WatchState = "ok" | "missing" | "invalid" | "rule_stopped";
type Row = {
  id: string; user_id: string; space_id: string; url: string; label: string; locator: string; condition: string;
  interval_minutes: number; when_closed: "open_background" | "skip"; baseline_text: string; rule_id: string;
  state: "ok" | "missing" | "invalid"; paused: number; last_checked_at: string | null; last_changed_at: string | null;
  created_at: string; updated_at: string;
  last_result: string | null;
};
export type BrowserWatch = {
  id: string; url: string; label: string; locator: z.output<typeof watchSchema>["locator"]; condition: string;
  intervalMinutes: number; whenClosed: Row["when_closed"]; baselineText: string; space: string; ruleId: string;
  state: WatchState; paused: boolean; lastCheckedAt: string | null; lastChangedAt: string | null;
  lastResult: BrowserWatchResult | null;
};
async function requireOwner(app: App, user: string) {
  if (user !== OWNER || !await isOwner(app, user)) throw new HttpError(403, "只有本人可以观察网页内容");
}
async function requireSpace(app: App, user: string, space: string) {
  const spaces = await accessibleSpaces(app, user);
  if (spaces && !spaces.includes(space)) throw new HttpError(403, "无法访问这个空间");
  await getSpace(app, space);
}
async function rowOf(app: App, user: string, id: string) {
  await requireOwner(app, user);
  const row = await one<Row>(app.db, "select * from browser_watches where user_id=? and id=?", user, id);
  if (!row) throw new HttpError(404, "观察任务不存在");
  await requireSpace(app, user, row.space_id);
  return row;
}
function description(w: { label: string; url: string; condition: string }) {
  return `观察〈${w.label}〉（${truncate(w.url, 1000)}）：${w.condition}`;
}
async function syncRule(app: App, row: Pick<Row, "id" | "rule_id" | "space_id" | "label" | "url" | "condition">, create = false) {
  const previous = await findRule(app, row.rule_id);
  // Deleting a rule on its own is an explicit stop; an extension update never recreates it.
  if (!previous && !create) return;
  await saveRule(app, previous ? { ...previous, temporary: previous.temporary ?? undefined, spaceId: row.space_id, description: description(row) } : {
    id: row.rule_id, name: `观察：${truncate(row.label, 50)}`, description: description(row), spaceId: row.space_id,
    enabled: true, trigger: { event: "omem", omemTypes: ["browser.watch.changed"] },
    conditions: { field: "omem.watchId", op: "equals", value: row.id }, judge: "code+ai", actions: [{ type: "notify" }],
  }, "user", OWNER);
}
export async function saveBrowserWatch(app: App, user: string, value: unknown) {
  await requireOwner(app, user);
  const input = parseWatch(watchSchema, value);
  return withinTx(app.db, async () => {
    const previous = await one<Row>(app.db, "select * from browser_watches where user_id=? and id=?", user, input.id);
    if (!previous && (await one<{ n: number }>(app.db, "select count(*) n from browser_watches where user_id=?", user))!.n >= 50)
      throw new HttpError(400, "最多观察 50 块内容，请先删除不再需要的任务");
    const space = input.space ?? previous?.space_id ?? personalSpaceId(user);
    await requireSpace(app, user, space);
    const ruleId = previous?.rule_id ?? newId("rule");
    await syncRule(app, { ...input, rule_id: ruleId, space_id: space }, !previous);
    const at = now();
    await run(app.db, `insert into browser_watches(id,user_id,space_id,url,url_key,label,locator,condition,interval_minutes,when_closed,baseline_text,rule_id,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(user_id,id) do update set
      space_id=excluded.space_id,url=excluded.url,url_key=excluded.url_key,label=excluded.label,locator=excluded.locator,
      condition=excluded.condition,interval_minutes=excluded.interval_minutes,when_closed=excluded.when_closed,
      baseline_text=excluded.baseline_text,updated_at=excluded.updated_at`,
      input.id, user, space, input.url, normalizeBrowserUrl(input.url)!, input.label, JSON.stringify(input.locator), input.condition,
      input.intervalMinutes, input.whenClosed, input.baselineText, ruleId, at, at);
    return { id: input.id, ruleId };
  });
}
const columns = `w.id,w.url,w.label,w.locator,w.condition,w.interval_minutes,w.when_closed,substr(w.baseline_text,1,200) baseline_text,
  w.space_id,w.rule_id,w.paused,w.last_checked_at,w.last_changed_at,w.last_result,
  case when coalesce(r.enabled,0)=0 then 'rule_stopped' else w.state end state`;
export async function listBrowserWatches(app: App, user: string, url?: string): Promise<BrowserWatch[]> {
  await requireOwner(app, user);
  const key = url === undefined ? undefined : normalizeBrowserUrl(parseWatch(urlSchema, url));
  const spaces = await accessibleSpaces(app, user);
  return (await all<Row>(app.db, `select ${columns} from browser_watches w left join rules r on r.id=w.rule_id
    where w.user_id=? ${key === undefined ? "" : "and w.url_key=?"}
    ${spaces ? "and w.space_id in (select value from json_each(?))" : ""} order by w.created_at,w.id limit 50`,
    user, ...(key === undefined ? [] : [key!]), ...(spaces ? [JSON.stringify(spaces)] : []))).map(row => ({
      id: row.id, url: row.url, label: row.label, locator: JSON.parse(row.locator), condition: row.condition,
      intervalMinutes: row.interval_minutes, whenClosed: row.when_closed, baselineText: row.baseline_text, space: row.space_id,
      ruleId: row.rule_id, state: row.state, paused: !!row.paused, lastCheckedAt: row.last_checked_at, lastChangedAt: row.last_changed_at,
      lastResult: row.last_result === null ? null : JSON.parse(row.last_result),
    }));
}
export async function patchBrowserWatch(app: App, user: string, id: string, value: unknown) {
  const patch = parseWatch(watchPatchSchema, value);
  await withinTx(app.db, async () => {
    const row = await rowOf(app, user, id);
    const next = { ...row, ...patch };
    if (patch.label !== undefined || patch.condition !== undefined) await syncRule(app, next);
    await run(app.db, `update browser_watches set label=?,condition=?,interval_minutes=?,when_closed=?,paused=?,updated_at=? where user_id=? and id=?`,
      next.label, next.condition, patch.intervalMinutes ?? row.interval_minutes, patch.whenClosed ?? row.when_closed,
      patch.paused === undefined ? row.paused : Number(patch.paused), now(), user, id);
  });
  return { ok: true };
}
export async function deleteBrowserWatch(app: App, user: string, id: string) {
  await withinTx(app.db, async () => {
    const row = await rowOf(app, user, id);
    if (await findRule(app, row.rule_id)) await deleteRule(app, row.rule_id);
    await run(app.db, "delete from browser_watches where user_id=? and id=?", user, id);
  });
  return { ok: true };
}
export async function checkedBrowserWatch(app: App, user: string, id: string, value: unknown) {
  await rowOf(app, user, id);
  const input = parseWatch(watchCheckedSchema, value);
  await run(app.db, `update browser_watches set state=?,last_checked_at=?,updated_at=? where user_id=? and id=?
    and (last_checked_at is null or last_checked_at<=?)`, input.state, input.at, now(), user, id, input.at);
  return { ok: true };
}
export async function changedBrowserWatch(app: App, user: string, id: string, value: unknown) {
  const row = await rowOf(app, user, id);
  const input = parseWatch(watchChangedSchema, value);
  if (normalizeBrowserUrl(input.url) !== normalizeBrowserUrl(row.url)) throw new HttpError(400, "变化的地址与观察任务不一致，请先更新任务地址");
  const eventId = newId("event");
  await run(app.db, "update browser_watches set baseline_text=?,last_changed_at=?,last_event_id=?,last_result=null,updated_at=? where user_id=? and id=?",
    input.newText, input.at, eventId, now(), user, id);
  const facts: OmemFacts = { type: "browser.watch.changed", id, watchId: id, title: row.label, label: row.label, url: input.url,
    condition: row.condition, oldText: input.oldText, newText: input.newText, space: row.space_id };
  await app.emit({ type: "omem", event: facts, at: input.at, eventId });
  return { ok: true, eventId };
}
