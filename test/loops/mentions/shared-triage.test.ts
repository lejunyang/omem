import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testHome } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { saveDecisionPlan } from "../../../src/kernel/asks/plans/manage.ts";
import { triage } from "../../../src/loops/mentions/triage.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "typesafe" }],
    decision: { provider: "demo", model: "first", thresholds: { progress: 0.8 } },
  } }));
  setKey(app.home, "demo", "test-key");
  saveAgentSpec(app, { name: "demo", description: "负责项目 A", prompt: "核对项目 A 的信息。" }, "user");
});
afterEach(() => {
  setDecisionFetchForTests(null);
  vi.restoreAllMocks();
  app.db.close();
});

const judge = async (userId: string) => {
  const ref = (await createRun(app, { kind: "mention", userId, title: "分诊", spaceId: personalSpaceId(userId) })).id;
  return triage(app, userId, { 消息: "项目 A 来得及吗？" }, { needProgress: true, ref });
};
function requests(choice: string, progress: number) {
  const model = {
    async fetch(_url: Parameters<typeof fetch>[0], init?: RequestInit) {
      const { questions } = JSON.parse(String(init!.body));
      const answers = Object.entries(questions as Record<string, { type: string; criteria: Record<string, string> }>).map(([id, q]) => {
        if (q.type === "noul") return [id, { type: "noul", noul: q.criteria.true === "能直接答复" ? progress : 0.9 }];
        const selected = q.criteria.demo ? "demo" : choice;
        return [id, { type: "choice", choice: selected, probabilities: { [selected]: 0.98 } }];
      });
      return Response.json({ answers: Object.fromEntries(answers) });
    },
  };
  const send = vi.spyOn(model, "fetch");
  setDecisionFetchForTests(model.fetch);
  return () => send.mock.calls.map(([, init]) => Object.keys(JSON.parse(String(init!.body)).questions));
}

it("先查按旧做法分两次问，共用阶梯下本人只问一次，成员仍问两次", async () => {
  const calls = requests("handle", 0.7);
  const expected = { action: "handle", handler: "demo", canProgress: false };
  app.config.firstLook.ladder = "legacy";
  expect(await judge("owner")).toMatchObject(expected);
  app.config.firstLook.ladder = "shared";
  expect(await judge("owner")).toMatchObject(expected);
  await createUser(app, { id: "lin", name: "小林" });
  // 成员的只交给主助手，不问交给谁。
  expect(await judge("lin")).toMatchObject({ ...expected, handler: "assistant" });
  expect(calls()).toEqual([
    ["q"], ["handler", "progress"],
    ["triage", "handler", "progress"],
    ["q"], ["q"],
  ]);
  expect(await all(app.db, "select choice,taken,threshold from decisions where scene='progress'")).toEqual(
    Array(3).fill({ choice: "yes", taken: "no", threshold: 0.8 }));
});

it("旧做法八题分诊后另问两题，共用阶梯合问，按加题上调后的结论选处理者", async () => {
  const ids = ["handler", "progress", "time", "delivery", "sign", "review", "meeting"];
  await saveDecisionPlan({ app, userId: "owner", spaces: null }, {
    task: "triage", scope: "global", reason: "核对交付情况",
    add: ids.map(id => ({ id, instructions: "涉及项目 A 的交付吗？", pick: "handle" })),
  }, "user");
  const calls = requests("ignore", 0.9);
  const expected = { action: "handle", handler: "demo", canProgress: true };
  app.config.firstLook.ladder = "legacy";
  expect(await judge("owner")).toMatchObject(expected);
  app.config.firstLook.ladder = "shared";
  expect(await judge("owner")).toMatchObject(expected);
  expect(calls()).toEqual([
    ["triage", ...ids], ["handler", "progress"],
    ["triage", ...ids, "_handler", "_progress"],
  ]);
});

it("旧做法只提醒时不问处理者和直接答复，共用阶梯一起问，答复权限仍只在先查时采用", async () => {
  const calls = requests("notify", 0.95);
  const expected = { action: "notify", handler: "assistant", canProgress: false };
  app.config.firstLook.ladder = "legacy";
  expect(await judge("owner")).toMatchObject(expected);
  app.config.firstLook.ladder = "shared";
  expect(await judge("owner")).toMatchObject(expected);
  expect(calls()).toEqual([["q"], ["triage", "handler", "progress"]]);
  expect(await all(app.db, "select choice from decisions where scene='progress'")).toEqual([]);
});

it("旧做法第一级模型判定忽略就停，共用阶梯合问的直接答复题没过门槛也不单独追问", async () => {
  app.config.ai.decision.routes = { triage: ["tiny", "next"] };
  app.config.ai.decision.tiers = {
    tiny: { agree: "all", models: [{ provider: "demo", model: "first" }] },
    next: { agree: "all", models: [{ provider: "demo", model: "second" }] },
  };
  const calls = requests("ignore", 0.7);
  app.config.firstLook.ladder = "legacy";
  expect((await judge("owner")).action).toBe("ignore");
  app.config.firstLook.ladder = "shared";
  expect((await judge("owner")).action).toBe("ignore");
  expect(calls()).toEqual([["q"], ["triage", "handler", "progress"]]);
});
