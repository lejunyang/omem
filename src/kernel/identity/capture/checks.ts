import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import type { MaterialMoment } from "../../../../packages/plugin-sdk/material.ts";

/**
 * What was done to a piece of material on its way in, by which plugin or by the look for passwords and keys
 * (docs/v2/context/capture-privacy.md 5.3): in `material_decisions`, beside what was not kept (rules.ts), for as long.
 * Never what it said. One row for a material or message, with what each of them did in `detail`.
 */
export const CHECK_RESULTS = {
  held: "插件没有响应，还没收", later: "先收下，等插件恢复再看", skip: "不收", ask: "移到团队前先问", private: "改成仅私下", mine: "留在自己这里", shared: "可以共享",
  mask: "打码", rewrite: "改写", store: "收下但不整理", tag: "贴标签",
} as const;
type Result = keyof typeof CHECK_RESULTS;
/** `by`: a plugin's filter (`<plugin>:<id>`) or `secret`. */
export type Check = { moment: MaterialMoment; by: string; label: string; result: Result; hits?: number; tags?: string[]; reason?: string; space?: string };
/** `target`: the chat, or the material's address. `userId`: whose it is; null for what only a team's space has. */
export type About = { userId: string | null; channel: string; kind: string; target: string; messageId?: string; name?: string };

/** On record under this kind: a message a bot was handed once. What a poll reads it reads again by itself. */
export const HEARD = "heard";
const RESULTS = Object.keys(CHECK_RESULTS) as Result[];
const weightiest = (checks: Check[]) => checks.toSorted((a, b) => RESULTS.indexOf(a.result) - RESULTS.indexOf(b.result))[0];
const key = (w: About) => [w.userId ?? "", w.channel, w.kind, w.target, w.messageId ?? ""] as const;

/** `checks` stand in for what the same ones said of it at the same moment before. */
export function noteChecks(app: App, what: About, checks: Check[]) {
  if (!checks.length) return;
  const last = one<{ detail: string }>(app.db, "select detail from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what));
  const detail = [...json<Check[]>(last?.detail, []).filter((o) => !checks.some((c) => c.by === o.by && c.moment === o.moment)), ...checks];
  const top = weightiest(detail);
  const values = [what.name ?? "", top.result, top.by === "secret" ? "secret" : "plugin", top.by, now(), JSON.stringify(detail), ...key(what)];
  if (last) run(app.db, "update material_decisions set name = ?, result = ?, decided_by = ?, rule_id = ?, at = ?, detail = ? where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...values);
  else run(app.db, "insert into material_decisions(name, result, decided_by, rule_id, at, detail, user_id, channel, target_kind, target, message_id) values(?,?,?,?,?,?,?,?,?,?,?)", ...values);
}

export type Waiting = About & { result: "held" | "later"; at: string; checks: Check[] };
/** Not looked at yet: `held` was not kept, `later` was kept as it came. Oldest first. */
export function waiting(app: App, limit = 500): Waiting[] {
  return all<{ user_id: string; channel: string; target_kind: string; target: string; message_id: string; name: string; result: "held" | "later"; at: string; detail: string }>(app.db,
    "select user_id, channel, target_kind, target, message_id, name, result, at, detail from material_decisions where result in ('held', 'later') order by at limit ?", limit)
    .map((r) => ({ userId: r.user_id || null, channel: r.channel, kind: r.target_kind, target: r.target, messageId: r.message_id, name: r.name, result: r.result, at: r.at, checks: json<Check[]>(r.detail, []) }));
}
/** They looked at it since: only what they found stays on record. */
export function settled(app: App, what: About) {
  const detail = json<Check[]>(one<{ detail: string }>(app.db, "select detail from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what))?.detail, []).filter((c) => c.result !== "held" && c.result !== "later");
  run(app.db, "delete from material_decisions where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", ...key(what));
  noteChecks(app, what, detail);
}

/** For the one it belongs to, newest first. */
export function checksOf(app: App, userId: string, opts: { limit: number; before?: string }) {
  return all<{ channel: string; kind: string; target: string; messageId: string; name: string; at: string; detail: string }>(app.db,
    `select channel, target_kind kind, target, message_id "messageId", name, at, detail from material_decisions
      where user_id = ? and decided_by in ('plugin', 'secret') and at < ? order by at desc limit ?`, userId, opts.before ?? "9999", opts.limit)
    .map(({ detail, ...r }) => ({ ...r, checks: json<Check[]>(detail, []).map(({ space: _, ...c }) => ({ ...c, says: CHECK_RESULTS[c.result] })) }));
}
/** For the owner of the instance: how much each looked something up in, and not in what. */
export const checkCounts = (app: App) => Object.fromEntries(all<{ by: string; n: number }>(app.db,
  "select rule_id \"by\", count(*) n from material_decisions where decided_by in ('plugin', 'secret') group by rule_id").map((r) => [r.by, r.n]));
