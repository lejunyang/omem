import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { HttpError, json, newId, sameJson, truncate } from "../../../../core/util.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import type { Check } from "../../../../kernel/identity/capture/checks.ts";
import { captureRuleById, saveCaptureRule, SENTENCE, sentenceOf, withSentence, type CaptureCondition, type CaptureRule } from "../../../../kernel/identity/capture/rules.ts";
import { listVisibleProposals, readProposalDetail, submitHostProposal } from "../../../../kernel/proposals/service.ts";
import type { Level, ProposalKind } from "../../../../kernel/proposals/types.ts";
import { saidIn } from "../messages/covered.ts";
import { describeCondition } from "./my-capture.ts";

/**
 * “判错了” (docs/v2/context/capture-privacy.md 3.4): their own word on one message or document a model judged by a
 * sentence of theirs. This one is put right at once, and once the same rule was wrong three times they are asked whether
 * to write it another way. The host does not know better words: it names those three as what the sentence does not mean.
 */
/** `applies`: whether the rule is for this one (context/sources/filter/judged.ts). `gone`: it was not kept, and cannot be read any more. */
export async function sayApplies(app: App, userId: string, what: { kind: string; target: string; messageId: string; rule: string }, applies: boolean): Promise<{ gone: boolean; proposed: boolean }> {
  const { gone, wrong } = await materialIntake().sayApplies(app, userId, { channel: "lark", ...what }, applies);
  const rule = wrong && await captureRuleById(app, userId, what.rule);
  return { gone, proposed: !!rule && !rule.everyone && await proposeSentence(app, userId, rule) };
}

// ---- writing the sentence another way ----------------------------------------------------

const KIND = "capture-sentence", ENOUGH = 3, UNDO_MS = 7 * 86400_000;
type Change = { rule: string; name: string; before: CaptureCondition; after: CaptureCondition; cases: string[] };

/** What the misjudged ones are, for telling them apart: a few words of a message, a document's title. */
async function wordsOf(app: App, userId: string, r: { kind: string; target: string; messageId: string; name: string }): Promise<string> {
  if (!r.messageId) return r.name ? `《${truncate(r.name, 40)}》` : "";
  const text = await saidIn(app, personalSpaceId(userId), r.messageId) ?? (await one<{ content: string }>(app.db, "select content from lark_messages where message_id = ?", r.messageId))?.content ?? "";
  return truncate(text.replace(/\s+/g, " ").trim(), 40);
}
async function proposeSentence(app: App, userId: string, rule: CaptureRule): Promise<boolean> {
  const earlier = (await all<{ state: string; created_at: string; change: string }>(app.db, "select state, created_at, change from proposals where kind = ? order by created_at desc", KIND)).find((p) => (JSON.parse(p.change) as Change).rule === rule.id);
  if (earlier?.state === "pending") return false;
  const wrong = (await all<{ kind: string; target: string; messageId: string; name: string; detail: string }>(app.db, `select target_kind kind, target, message_id "messageId", name, detail from material_decisions
    where user_id = ? and channel = 'lark' and decided_by = 'rule' and rule_id = ? and at > ? order by at desc limit 200`, userId, rule.id, earlier?.created_at ?? ""))
    .filter((r) => json<Check[]>(r.detail, []).some((c) => c.rule === rule.id && c.wrong));
  if (wrong.length < ENOUGH) return false;
  const cases = (await seqFlatMap(wrong, async (r) => await wordsOf(app, userId, r) || [])).slice(0, 5), says = sentenceOf(rule.conditions)!.says;
  if (!cases.length) return false;
  const after = withSentence(rule.conditions, truncate(`${says}（下面这几种不算：${cases.map((c) => `“${c}”`).join("、")}）`, SENTENCE));
  const home: Level = { level: "personal", userId, spaceId: personalSpaceId(userId) };
  await submitHostProposal(app, userId, {
    ref: { kind: KIND, id: newId("p") }, from: home, to: home, title: `改写采集规则“${rule.name}”`,
    change: { rule: rule.id, name: rule.name, before: rule.conditions, after, cases } satisfies Change, evidence: { refs: [] },
  });
  return true;
}

/** Their rule, their messages: nobody else sees it. */
export const captureSentenceProposalKind: ProposalKind = {
  id: KIND, label: "采集规则", store: "proposals",
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => ({ action: "resource.decide", ownerId: p.origin.userId! }),
  async validate() {},
  async preview(_app, p) {
    const { before, after, cases } = p.change as Change;
    return [{ label: "条件", before: describeCondition(before), after: describeCondition(after) }, { label: "你说判错的", before: null, after: cases.join("\n") }];
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    const { rule: id, before, after } = p.change as Change, undo = action === "undo", [from, to] = undo ? [after, before] : [before, after];
    const now = await captureRuleById(app, caller.userId, id);
    if (!now || now.everyone || !sameJson(now.conditions, from)) throw new HttpError(409, "这条规则后来又改过，到“采集设置 → 采集哪些内容”里直接改");
    await saveCaptureRule(app, caller.userId, { conditions: to }, id);
    return { resultRefs: [id], undoUntil: undo ? null : new Date(Date.now() + UNDO_MS).toISOString() };
  },
  summary(p) {
    const { name, after, cases } = p.change as Change;
    return { text: `规则“${name}”被你说判错了 ${cases.length} 次。同意后条件改成：${describeCondition(after)}`, link: "#/account?section=mine" };
  },
};
