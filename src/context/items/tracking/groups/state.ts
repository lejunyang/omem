import type { App } from "../../../../core/app.ts";
import { all, one, setKv } from "../../../../core/db.ts";
import { json, now, zonedParts, zoneMidnight } from "../../../../core/util.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import type { Found } from "./find.ts";

/** 一个群走到哪一步，每个群一条，存在 kv；拉了几次、用谁的身份、成没成在审计里。被移出过在会话设置的 botRemovedAt。 */
export type Trace = {
  space: string; items: string[]; name: string | null; at: string;
  /**
   * `pending` 等群管理员批准；`external` 有外部人员，问了本人；`asked` 发了卡片请人拉；`later` 今天已经给他发过一张，改天再请；
   * `nobody` 没有人能拉；`limit` 今天的次数用完了。
   */
  state: "joined" | "pending" | "external" | "asked" | "later" | "nobody" | "failed" | "limit";
  /** 用谁的身份拉的，或者在问谁。 */
  who?: string;
  error?: string;
  /** 现在这一步的提问。 */
  ask?: string;
  /** 本人对“有外部人员”的回答，问过一次就记着。 */
  external?: "ok" | "no";
  /** 在卡上点过“不用”和点过“拉进来”的人，这个群都不再问。 */
  declined?: string[]; agreed?: string[];
};
const PREFIX = "tracking_join:";
export const traceOf = async (app: App, chatId: string): Promise<Trace | null> => json<Trace | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", PREFIX + chatId))?.value, null);
/** 记下现在这一步；上一步的提问、原因和人不带过来，回答过的带着。 */
export async function setTrace(app: App, g: Found, state: Trace["state"], more: Partial<Pick<Trace, "who" | "error" | "ask" | "external" | "declined" | "agreed">> = {}) {
  const { external, declined, agreed } = await traceOf(app, g.id) ?? {};
  const next: Trace = { space: g.space, items: g.items.map(i => i.id), name: g.name, at: now(), state, external, declined, agreed, ...more };
  await setKv(app.db, PREFIX + g.id, JSON.stringify(next));
  return next;
}
export const traces = async (app: App) => (await all<{ key: string; value: string }>(app.db, "select key,value from kv where key>=? and key<?", PREFIX, "tracking_join;"))
  .map(r => ({ id: r.key.slice(PREFIX.length), ...JSON.parse(r.value) as Trace }));

// ------------------------------------------------------------------ 拉过的，从审计里读

const ACTION = "lark.invite-own-bot";
type Detail = { via: "tracking"; space: string; item: string; name: string | null; result: "joined" | "pending" | "failed"; error?: string };
export type Attempt = Detail & { at: string; who: string; chatId: string };
/** 每拉一次记一条：谁的身份、哪个群、为哪件需求、结果。 */
export const recordAttempt = (app: App, g: Found, who: string, result: Detail["result"], error?: string) =>
  audit(app, who, ACTION, g.id, { via: "tracking", space: g.space, item: g.items[0].id, name: g.name, result, ...(error ? { error } : {}) } satisfies Detail);
/** 一个空间最近的，新的在前。 */
export async function attempts(app: App, spaceId: string, since = ""): Promise<Attempt[]> {
  return (await all<{ at: string; actor: string; target: string; detail: string }>(app.db, "select at,actor,target,detail from audit_events where action=? and at>=? order by id desc", ACTION, since))
    .map(r => ({ at: r.at, who: r.actor, chatId: r.target, ...JSON.parse(r.detail) as Detail })).filter(a => a.via === "tracking" && a.space === spaceId);
}
export async function today(app: App, spaceId: string) {
  const list = await attempts(app, spaceId, zoneMidnight(zonedParts(Date.now(), app.config.timezone).date, app.config.timezone).toISOString());
  return {
    /** 今天进了（或等着批准）几个群。 */
    joined: new Set(list.filter(a => a.result !== "failed").map(a => a.chatId)).size,
    /** 今天用他的身份没拉进这个群，当天不再试。 */
    failed: (chatId: string, who: string) => list.some(a => a.result === "failed" && a.chatId === chatId && a.who === who),
  };
}
