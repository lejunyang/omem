import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { recordDecision } from "../../../../src/kernel/asks/decision-log.ts";
import type { DecisionPlan } from "../../../../src/kernel/asks/decision-plan.ts";
import { replayDecisionPlan } from "../../../../src/kernel/asks/plans/replay.ts";
import { testApp, testHome } from "../../../helpers.ts";

const task = "ingest-precheck";
const mine = { id: "mine", type: "yesno", instructions: "有人在等回复吗？" } as const;
const facts = { id: "facts", type: "yesno", instructions: "有进展吗？" } as const;
const plan: DecisionPlan = { task, questions: [mine, facts], context: {}, combine: { mode: "any", threshold: 0.7 } };
const owner = { userId: "owner" };
let app: ReturnType<typeof testApp>;

beforeEach(() => {
  app = testApp(testHome({ ai: {
    providers: [{ id: "demo", kind: "openai" }], decision: { provider: "demo", model: "a" },
  } }));
  setKey(app.home, "demo", "demo-key");
});
afterEach(() => {
  vi.restoreAllMocks();
  decision.setDecisionFetchForTests(null);
  app.db.close();
});

function batch(userId: string, spaceId: string, sourceIds: string[] = []) {
  return createRun(app, { kind: "ingest", title: "整理", userId, spaceId, input: { sourceIds, spaces: [spaceId] } }).id;
}

function record(ref: string, n: number, read: boolean, audit = false) {
  const group = `dg-${n}`, at = new Date(Date.now() - n * 1000).toISOString();
  addRunEvent(app, ref, "status", { task, group_id: group, conclusion: read ? "照常读" : "跳过", audit });
  for (const q of plan.questions) {
    const vote = { group, at, name: q.id, task, tier: 1, threshold: 0.7, stop: "no", adopted: true, shadow: false };
    const yes = read && q.id === mine.id;
    const answer = { choice: yes ? "yes" : "no", probabilities: { yes: yes ? 0.9 : 0.1, no: yes ? 0.1 : 0.9 }, confidence: null, by: "a" };
    const snapshot = JSON.stringify({ 新行: `第 ${n} 批` });
    recordDecision(app, undefined, q, snapshot, answer, { ref }, undefined, vote);
    recordDecision(app, undefined, q, snapshot, { ...answer, choice: "yes", probabilities: { yes: 1, no: 0 }, by: "b" },
      { ref }, undefined, { ...vote, adopted: false, shadow: true });
  }
  if (audit) run(app.db, "update decisions set label='needed',label_why='抽查漏看' where group_id=? and adopted=1", group);
}

it("按组复用采用的答案，停用、改权重和合成方式都不问模型", async () => {
  const judge = vi.spyOn(decision, "decideMany").mockResolvedValue(null);
  const id = batch("owner", "personal");
  record(id, 1, true);
  record(id, 2, false);
  record(id, 8 * 86400, false);
  expect(await replayDecisionPlan(app, task, { ...plan, combine: { mode: "all", threshold: 0.7 } }, owner))
    .toEqual({ recomputed: 2, unavailable: 0, more: 0, less: 1, missed: 0, missedGroups: [] });
  expect(await replayDecisionPlan(app, task, { ...plan, questions: [{ ...facts, weight: 3 }], combine: { mode: "score", threshold: 0.25 } }, owner))
    .toMatchObject({ recomputed: 2, more: 1, less: 0 });
  expect(await replayDecisionPlan(app, task, { ...plan, questions: [facts] }, owner)).toMatchObject({ more: 0, less: 1 });
  expect(judge).not.toHaveBeenCalled();
});

it("抽查照常读，重算会跳过的漏看批次按组计数，最多列最近十组", async () => {
  const id = batch("owner", "personal");
  for (let n = 1; n <= 12; n++) record(id, n, false, true);
  expect(await replayDecisionPlan(app, task, plan, owner)).toEqual({
    recomputed: 12, unavailable: 0, more: 0, less: 12, missed: 12,
    missedGroups: Array.from({ length: 10 }, (_, n) => `dg-${n + 1}`),
  });
});

it("只在最近 30 组的原快照上补问新题，计入 P3，漏答和其余组计为没法重算", async () => {
  const id = batch("owner", "personal");
  for (let n = 1; n <= 32; n++) record(id, n, false);
  const seen: { material: unknown; names: string[] }[] = [];
  decision.setDecisionFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    seen.push({ material: body.input[0].content[0].data, names: body.questions.map((q: { name: string }) => q.name) });
    return Response.json({ answers: seen.length === 1 ? [] : [{ type: "predicate", name: "due", probability: 0.9 }] });
  });
  const next = { ...plan, questions: [mine, facts, { ...mine, id: "due", instructions: "今天到期吗？" }] };
  expect(await replayDecisionPlan(app, task, next, owner))
    .toEqual({ recomputed: 29, unavailable: 3, more: 29, less: 0, missed: 0, missedGroups: [] });
  expect(seen).toEqual(Array.from({ length: 30 }, (_, n) => ({ material: { 新行: `第 ${n + 1} 批` }, names: ["due"] })));
  expect(all(app.db, "select distinct task,lane from model_sends")).toEqual([{ task: "ingest-precheck-replay", lane: "P3" }]);
});

it("只算本人可读的自己的运行，回放单群时排除多群批次", async () => {
  const member = createUser(app, { id: "reader", name: "小林" }).id;
  const space = personalSpaceId(member);
  const source = (chatId: string) => appendToSource(app, {
    spaceId: space, kind: "chat", uri: "lark:" + chatId, title: "项目 A", lines: ["收到"],
  }).id;
  const a = source("oc_a"), b = source("oc_b");
  record(batch("owner", "personal"), 1, true);
  const filtered = batch(member, space, [a, b]);
  run(app.db, "update runs set input=? where id=?", JSON.stringify({ sourceIds: [a, b], readingTiers: { [a]: { tier: "follow" } } }), filtered);
  record(filtered, 2, false);
  record(batch(member, space, [a, b]), 3, false);
  record(batch(member, space, [b]), 4, true);
  expect((await replayDecisionPlan(app, task, plan, owner)).recomputed).toBe(1);
  expect((await replayDecisionPlan(app, task, plan, { userId: member })).recomputed).toBe(3);
  expect((await replayDecisionPlan(app, task, plan, { userId: member, chatId: "oc_a" })).recomputed).toBe(1);
});
