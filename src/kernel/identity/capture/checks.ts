import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { json, now, sameJson } from "../../../core/util.ts";
import type { MaterialMoment } from "../../../../packages/plugin-sdk/material.ts";

/**
 * What was done to a piece of material on its way in, by which plugin, by the look for passwords and keys, or by a
 * person's own sentence that a model judged it by (docs/v2/context/capture-privacy.md 3.4, 5.3): in `material_decisions`,
 * beside what was not kept (rules.ts), for as long. Never what it said. One row for a material or message, with what each
 * of them did in `detail`.
 */
export const CHECK_RESULTS = {
  held: "没有响应，还没采集", later: "先采集进来，等恢复了再看", skip: "不采集", out: "没把握，先没采集", doubt: "没把握，先按没有这条规则采集", ask: "移到团队前先问", private: "改成仅私下", mine: "留在自己这里", shared: "可以共享",
  mask: "打码", rewrite: "改写", store: "只保存，不整理", take: "采集", tag: "贴标签",
} as const;
type Result = keyof typeof CHECK_RESULTS;
/**
 * `by`: a plugin's filter (`<plugin>:<id>`), `secret`, or `rule:<id>` for a sentence of theirs. `rule`: that id, with how
 * sure the model was (`sure`, 0 to 1; left out when none answered) and which model and sentence that was (`v`). `own`:
 * whether the sentence fits, in their own word since; `wrong`: the model had said otherwise.
 */
export type Check = { moment: MaterialMoment; by: string; label: string; result: Result; hits?: number; tags?: string[]; reason?: string; space?: string; rule?: string; sure?: number; v?: string; own?: boolean; wrong?: true };
/** `target`: the chat, or the material's address. `userId`: whose it is; null for what only a team's space has. */
export type About = { userId: string | null; channel: string; kind: string; target: string; messageId?: string; name?: string };

/** On record under this kind: a message a bot was handed once. What a poll reads it reads again by itself. */
export const HEARD = "heard";
const RESULTS = Object.keys(CHECK_RESULTS) as Result[];
const weightiest = (checks: Check[]) => checks.toSorted((a, b) => RESULTS.indexOf(a.result) - RESULTS.indexOf(b.result))[0];
const key = (w: About) => [w.userId ?? "", w.channel, w.kind, w.target, w.messageId ?? ""] as const;

/** `checks` stand in for what the same ones said of it at the same moment before. */
export async function noteChecks(app: App, what: About, checks: Check[]) {
  if (!checks.length) return;
  const last = await one<{ detail: string }>(app.db, "select detail from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what));
  const detail = [...json<Check[]>(last?.detail, []).filter((o) => !checks.some((c) => c.by === o.by && c.moment === o.moment)), ...checks];
  const top = weightiest(detail);
  const values = [what.name ?? "", top.result, top.rule ? "rule" : top.by === "secret" ? "secret" : "plugin", top.rule ?? top.by, now(), JSON.stringify(detail), ...key(what)];
  if (last) await run(app.db, "update material_decisions set name = ?, result = ?, decided_by = ?, rule_id = ?, at = ?, detail = ? where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...values);
  else await run(app.db, "insert into material_decisions(name, result, decided_by, rule_id, at, detail, user_id, channel, target_kind, target, message_id) values(?,?,?,?,?,?,?,?,?,?,?)", ...values);
}

type Row = { user_id: string; channel: string; target_kind: string; target: string; message_id: string; name: string; result: Result; at: string; detail: string };
const decided = (r: Row) => ({ userId: r.user_id || null, channel: r.channel, kind: r.target_kind, target: r.target, messageId: r.message_id, name: r.name, result: r.result, at: r.at, checks: json<Check[]>(r.detail, []) });
export type Waiting = ReturnType<typeof decided>;
/** Not looked at yet: `held` was not kept, `later` was kept as it came. Oldest first. */
export const waiting = async (app: App, limit = 500): Promise<Waiting[]> =>
  (await all<Row>(app.db, "select user_id, channel, target_kind, target, message_id, name, result, at, detail from material_decisions where result in ('held', 'later') order by at limit ?", limit)).map(decided);
/** A model could not tell: worth asking again once another one, or another sentence, is asked for. */
export const doubted = async (app: App, limit = 500): Promise<Waiting[]> =>
  (await all<Row>(app.db, "select user_id, channel, target_kind, target, message_id, name, result, at, detail from material_decisions where result in ('out', 'doubt') order by at limit ?", limit)).map(decided);
/** One of them, for its person. */
export async function decisionOn(app: App, what: About): Promise<Waiting | null> {
  const r = await one<Row>(app.db, "select user_id, channel, target_kind, target, message_id, name, result, at, detail from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what));
  return r ? decided(r) : null;
}
/** Whether something kept of this chat has not been judged by their sentences yet. */
export const openIn = async (app: App, userId: string, channel: string, chat: string): Promise<boolean> =>
  !!await one(app.db, "select 1 from material_decisions where user_id = ? and channel = ? and target_kind = 'chat' and target = ? and decided_by = 'rule' and result in ('later', 'doubt') limit 1", userId, channel, chat);
/** Rewrites what is on record of it; what is left without a word of anyone goes. */
export async function correct(app: App, what: About, change: (c: Check) => Check | null) {
  const last = await decisionOn(app, what), next = last?.checks.flatMap((c) => change(c) ?? []);
  if (!last || sameJson(last.checks, next)) return;
  await run(app.db, "delete from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what));
  await noteChecks(app, { ...what, name: last.name }, next!);
}
/** They looked at it since: only what they found stays on record. */
export async function settled(app: App, what: About) {
  await correct(app, what, (c) => (c.result === "held" || c.result === "later" ? null : c));
}

/** For the one it belongs to, newest first. What a sentence of theirs left out is with the rest of what was not kept (rules.ts `notKept`). */
export async function checksOf(app: App, userId: string, opts: { limit: number; before?: string }) {
  return (await all<{ channel: string; kind: string; target: string; messageId: string; name: string; at: string; detail: string }>(app.db,
    `select channel, target_kind kind, target, message_id "messageId", name, at, detail from material_decisions
      where user_id = ? and (decided_by in ('plugin', 'secret') or decided_by = 'rule' and result not in ('skip', 'held', 'out')) and at < ? order by at desc limit ?`, userId, opts.before ?? "9999", opts.limit))
    .map(({ detail, ...r }) => ({ ...r, checks: json<Check[]>(detail, []).map(({ space: _, ...c }) => ({ ...c, says: CHECK_RESULTS[c.result] })) }));
}
/** For the owner of the instance: how much each looked something up in, and not in what. */
export const checkCounts = async (app: App) => Object.fromEntries((await all<{ by: string; n: number }>(app.db,
  "select rule_id \"by\", count(*) n from material_decisions where decided_by in ('plugin', 'secret') group by rule_id")).map((r) => [r.by, r.n]));
