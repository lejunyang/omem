import { seqMap, seqSome } from "../../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, run } from "../../../../core/db.ts";
import { findUser, nameForOthers } from "../../../../core/users.ts";
import { HttpError, json, localStamp, newId, now, sameJson, truncate } from "../../../../core/util.ts";
import { listVisibleProposals, readProposalDetail, submitHostProposal } from "../../../../kernel/proposals/service.ts";
import type { Proposal, ProposalKind } from "../../../../kernel/proposals/types.ts";
import { isSharedSpace } from "../../members/people.ts";
import { ACT_DAYS, effectId, ENOUGH, proposerOf } from "../effects/limits.ts";
import { pluginOf, teamTicketOf } from "../login.ts";
import { trackingOverview } from "../overview.ts";
import { saveTracking, trackingOf } from "../settings.ts";
import { factLines, spaceFacts } from "./facts.ts";
import { choicesOf, standardText } from "./options.ts";
import type { Condition, Field, Part, Standard, Standards } from "./schema.ts";
import { TEAM, type Signal } from "./store.ts";

/**
 * 对一条提醒说“不对”：记下是谁、哪条、当时的样子。同一种攒够三次，提一条改标准的提议给团队管理者（docs/v2/loops/team-tracking.md 2.3）。
 * 宿主不懂对错，只照着说不对的那几次改：天数的门槛挪到那几次之外；一句话的把那几次写成例外；别的只能停用。管理者看过再定。
 */
export const disputeInput = z.object({ itemId: z.string().min(1).max(200), signal: z.string().min(1).max(200) }).strict();
const KIND = "tracking-standard";

type Case = { title: string; by: string; at: string; text: string; days: Partial<Record<Field, number>> };
export async function disputeSignal(app: App, spaceId: string, by: string, { itemId, signal }: z.infer<typeof disputeInput>) {
  if (!await isSharedSpace(app, spaceId)) throw new HttpError(400, "个人空间的提醒没有团队标准可改");
  // 看得到哪些提醒由总览定，这里不另判一遍。
  const shown = (await trackingOverview(app, spaceId, by)).rows.find(r => r.item.id === itemId)?.signals.find(s => s.key === signal);
  if (!shown) throw new HttpError(404, "这条提醒已经没有了");
  if (shown.disputed) return;
  const f = (await spaceFacts(app, spaceId, new Date())).find(x => x.row.item.id === itemId)!;
  const days: Case["days"] = {};
  for (const field of ["stayedDays", "stageDueIn", "dueIn", "quietDays"] as const) {
    const values = [f.values, ...f.stages.map(s => s.values)].flatMap(v => (typeof v[field] === "number" ? [v[field]] : []));
    if (values.length) days[field] = field === "stayedDays" || field === "quietDays" ? Math.max(...values) : Math.min(...values);
  }
  // 提议给管理者和提出的人看，他们不一定打得开这件事项：只留外部单子上谁都看得到的那几样；成员自己的事项连标题也不留。
  const lines = factLines(app, f), team = await seqSome(f.basis, o => teamTicketOf(app, itemId, pluginOf(o.kind)));
  const facts = { title: team ? f.basis[0].title : "", text: team ? [lines["阶段"], lines["负责人"], lines["日期"], lines["单子现在的状态"]].flatMap(l => l ?? []).join("；") : "", days };
  await run(app.db, "insert into signal_feedback(id,space_id,item_id,signal,label,user_id,facts,at) values(?,?,?,?,?,?,?,?)", newId("sfb"), spaceId, itemId, signal, shown.name, by, JSON.stringify(facts), now());
  await proposeChange(app, spaceId, by, shown);
}

/** `before` 为空是插件给的；`after` 为空是停用。`said` 是两头说成的话。`unused`：不是说不对，是出现了这么多次都没人管。 */
type Change = { spaceId: string; signal: string; label: string; before: Standard | null; after: Standard | null; said: { before: string; after: string }; cases: Case[]; unused?: number };
/** 把说不对的那几次排除在外，改哪一处最少。改不出来时是 null：停用这一条。 */
function adjusted(s: Standard, cases: Case[]): Standard | null {
  if (s.ask) return cases.every(c => !c.text) ? null : { ...s, ask: truncate(`${s.ask}（下面这几种不算：${cases.flatMap(c => (c.text ? [truncate(c.text, 80)] : [])).join("｜")}）`, 600) };
  const edit = (p: Part): Part | null => {
    if ("not" in p || p.op !== "gte" && p.op !== "lte") return null;
    const { field, op } = p, seen = cases.flatMap(c => c.days[field] ?? []);
    if (seen.length < cases.length) return null;
    return { ...p, value: String(op === "gte" ? Math.max(...seen) + 1 : Math.min(...seen) - 1) };
  };
  const c = s.when!, parts = "all" in c ? c.all : c.any, at = parts.findIndex(p => edit(p));
  // “满足任意一条”时只挪一处拦不住别的几条。
  if (at < 0 || "any" in c && parts.length > 1) return null;
  const next = parts.map((p, i) => (i === at ? edit(p)! : p));
  return { ...s, when: ("all" in c ? { all: next } : { any: next }) as Condition };
}

type Named = Pick<Signal, "key" | "name" | "source">;
/** 这一种以前提过的，新的在前。 */
const proposed = async (app: App, spaceId: string, signal: string) => (await all<{ state: string; created_at: string; change: string }>(app.db, "select state,created_at,change from proposals where kind=? order by created_at desc", KIND))
  .map(p => ({ ...p, change: JSON.parse(p.change) as Change })).filter(p => p.change.spaceId === spaceId && p.change.signal === signal);
/** 团队自己的那条标准；插件给的是 null，已经去掉了的是 undefined。 */
const standardOf = async (app: App, spaceId: string, signal: string) => (signal.startsWith(TEAM) ? (await trackingOf(app, spaceId)).standards.own.find(s => TEAM + s.id === signal) : null);
const saying = async (app: App, spaceId: string, { source }: Named, before: Standard | null, after: Standard | null) => {
  const choices = choicesOf((await trackingOverview(app, spaceId, null)).stages);
  return { before: before ? standardText(before, choices) : `「${source}」插件给`, after: after ? standardText(after, choices) : "停用，不再提醒" };
};
const SPACE = (spaceId: string) => ({ action: "space.manage", spaceId }) as const;

/** 出现了 `times` 次，没有一次有人因为它做过什么：提议停用（../effects/propose.ts 每天看一遍）。同一条标准、同一种插件提醒只提一次。 */
export async function proposeUnused(app: App, at: Date, spaceId: string, signal: Named, times: number) {
  const before = await standardOf(app, spaceId, signal.key);
  if (before === undefined || (await proposed(app, spaceId, signal.key)).some(p => p.state === "pending" || p.change.unused && sameJson(p.change.before, before))) return;
  await submitHostProposal(app, await proposerOf(app, SPACE(spaceId)), {
    ref: { kind: KIND, id: effectId(at, spaceId, signal.key) }, from: { level: "space", spaceId }, to: { level: "space", spaceId }, title: `不再给「${signal.name}」这种提醒`,
    change: { spaceId, signal: signal.key, label: signal.name, before, after: null, said: await saying(app, spaceId, signal, before, null), cases: [], unused: times } satisfies Change, evidence: { refs: [] },
  });
}

async function proposeChange(app: App, spaceId: string, by: string, shown: Named) {
  const { key: signal, name } = shown, [earlier] = await proposed(app, spaceId, signal);
  if (earlier?.state === "pending") return;
  const rows = await all<{ user_id: string; at: string; facts: string }>(app.db, "select user_id,at,facts from signal_feedback where space_id=? and signal=? and at>? order by at desc limit 10", spaceId, signal, earlier?.created_at ?? "");
  if (rows.length < ENOUGH) return;
  const cases = rows.map((r): Case => ({ ...json<Pick<Case, "title" | "text" | "days">>(r.facts, { title: "", text: "", days: {} }), by: r.user_id, at: r.at }));
  const before = await standardOf(app, spaceId, signal);
  if (before === undefined) return;
  const after = before && adjusted(before, cases);
  const change: Change = { spaceId, signal, label: name, before, after, said: await saying(app, spaceId, shown, before, after), cases };
  await submitHostProposal(app, by, {
    ref: { kind: KIND, id: newId("p") }, from: { level: "space", spaceId }, to: { level: "space", spaceId },
    title: change.after ? `改一下提醒标准「${name}」` : `不再给「${name}」这种提醒`, change, evidence: { refs: [] },
  });
}

const caseLines = async (app: App, cases: Case[]) => (await seqMap(cases, async c => `${localStamp(c.at, app.config.timezone, { short: true })} ${await findUser(app, c.by) ? await nameForOthers(app, c.by) : "已离开的人"}说${c.title ? `《${c.title}》不对：${c.text}` : "他自己的一件事项不对"}`)).join("\n");
const whyUnused = (times: number) => `出现过 ${times} 次，每次出现以后 ${ACT_DAYS} 个工作日里那件需求都没有动静，也没有人说它不对。`;
const UNDO_MS = 7 * 86_400_000;

/** 采纳就是照平常的设置改一次，撤销改回去；中间被人改过的不盖。 */
function apply(standards: Standards, { signal, before, after }: Pick<Change, "signal" | "before" | "after">, undo: boolean): Standards {
  const { own, off } = standards;
  if (!before) return { own, off: undo ? off.filter(k => k !== signal) : [...new Set([...off, signal])] };
  const [from, to] = undo ? [after, before] : [before, after], at = own.findIndex(s => s.id === before.id);
  if (from ? !sameJson(own[at], from) : at >= 0) throw new HttpError(409, "这条标准后来又改过，请到团队跟踪的设置里直接改");
  return { off, own: !from ? [...own, to!] : own.flatMap((s, i) => (i !== at ? s : to ?? [])) };
}

export const trackingStandardProposalKind: ProposalKind = {
  id: KIND, label: "提醒标准", store: "proposals",
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  // 里面有需求当时的样子，只给提出者和决定的人。
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => SPACE((p.change as Change).spaceId),
  async validate() {},
  async preview(app, p: Proposal) {
    const { said, cases, unused } = p.change as Change;
    return [
      { label: "标准", ...said },
      unused ? { label: "为什么", before: null, after: whyUnused(unused) } : { label: "说不对的几次", before: null, after: await caseLines(app, cases) },
    ];
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    const change = p.change as Change, undo = action === "undo";
    await saveTracking(app, change.spaceId, caller.userId, { standards: apply((await trackingOf(app, change.spaceId)).standards, change, undo) });
    return { resultRefs: [change.signal], undoUntil: undo ? null : new Date(Date.now() + UNDO_MS).toISOString() };
  },
  summary(p) {
    const { cases, before, after, said, label, spaceId, unused } = p.change as Change;
    return { text: `${unused ? whyUnused(unused) : `「${label}」被说了 ${cases.length} 次不对。`}${after ? `采纳后标准改成：${said.after}。` : `采纳后不再给这种提醒${before ? "，标准从设置里去掉" : ""}。`}`, link: `#/tracking/${encodeURIComponent(spaceId)}?tab=settings` };
  },
};
