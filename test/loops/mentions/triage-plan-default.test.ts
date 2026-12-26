import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { markKeyPaused } from "../../../src/kernel/agent/backends/capacity.ts";
import * as oneshot from "../../../src/kernel/agent/backends/oneshot.ts";
import { roleSourceText, saveRoleOverride } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { loadRole, toolSections } from "../../../src/kernel/agent/run/runner.ts";
import { decideScene, decisionReport, labelDecisions } from "../../../src/kernel/asks/decision-log.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { clearInsightsCache, insights } from "../../../src/loops/insights/insights.ts";
import { triage } from "../../../src/loops/mentions/triage.ts";
import { testApp, testHome } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" },
  } }));
  setKey(app.home, "demo", "test-key");
  // 逐题问的做法；本人在共用阶梯下合成一次问，见 shared-triage.test.ts。
  app.config.firstLook.ladder = "legacy";
  vi.spyOn(oneshot, "askModel").mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

// 迁移前用角色说明和固定的三个选项提问。
const state = { 会话: "项目 A 群", 消息: "截止时间定了吗？" };
const options = {
  ignore: "本人不用管，没有要本人做的事：群发通知、寒暄、道谢、只是抄送、别人已经替本人答了、对方后来说不用了、让别人别打扰本人，或命中“不用提醒”的规则",
  notify: "有一件要本人亲自做的事，或一个会改变本人安排的消息，查资料帮不上，一句话能说清：约时间或改时间、审批、签字、到场、给个口头答复",
  handle: "值得先查再告诉本人：对方问了问题、要数据或结论、报了问题，或牵涉在办的事项，要读上下文、查资料才知道怎么回",
};
const instructions = () => toolSections(loadRole("mention-triage", app).body, new Set(), false, ["background", "mention"]);
const request = (model: string) => JSON.stringify({
  model, state, questions: { q: { type: "choice", instructions: instructions(), criteria: options } },
});
const defaults = { what: "", handler: "assistant", urgency: "normal", canProgress: false };
function answer(choice: string, p = 0.9) {
  const probabilities = Object.fromEntries(Object.keys(options).map(id => [id, id === choice ? p : (1 - p) / 2]));
  return { type: "choice", choice, probabilities, confidence: 0.1 };
}
function fake(answers: Record<string, object>) {
  const calls: string[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const raw = String(init!.body);
    calls.push(raw);
    const { model, questions } = JSON.parse(raw);
    return Response.json({ answers: questions.handler
      ? { handler: { choice: "demo", probabilities: { demo: 0.9 } }, progress: { type: "noul", noul: 0.65 } }
      : { q: answers[model] } });
  });
  return calls;
}

it("沿用角色说明，原题、门槛改判、拿不准的标记和理由逐字一致", async () => {
  for (const [p, threshold, action, line] of [
    [0.6, 0.6, "ignore", "做法：不用管（把握 0.60）"],
    [0.59, 0.6, "notify", "做法：不用管（把握 0.59，不到 0.6，按「简短提醒」处理）"],
    [0.75, 0.8, "notify", "做法：不用管（把握 0.75，不到 0.8，按「简短提醒」处理）"],
  ] as const) {
    app.config.ai.decision.thresholds!.triage = threshold;
    const calls = fake({ first: answer("ignore", p) });
    expect(await triage(app, "owner", state, { needProgress: true })).toEqual({
      ...defaults, action, by: "决策模型", parts: [line], reason: `决策模型（demo · first）：${line}`,
      ...(action === "notify" ? { unsure: true } : {}),
    });
    expect(calls).toEqual([request("first")]);
  }
  saveRoleOverride(app, "mention-triage", roleSourceText("mention-triage") + "\n项目 A 的改期要提醒。");
  expect(instructions()).toContain("项目 A 的改期要提醒。");
  const calls = fake({ first: answer("notify") });
  expect(await triage(app, "owner", state, { needProgress: true })).toEqual({
    ...defaults, action: "notify", by: "决策模型", parts: ["做法：简短提醒（把握 0.90）"], reason: "决策模型（demo · first）：做法：简短提醒（把握 0.90）",
  });
  expect(calls).toEqual([request("first")]);
});

it("先查时再合问处理者和直接答复，两次请求、理由和分项逐字一致", async () => {
  saveAgentSpec(app, { name: "demo", description: "负责项目 A", prompt: "核对项目 A 的信息。" }, "user");
  const calls = fake({ first: answer("handle") });
  const parts = ["做法：先查再告诉本人（把握 0.90）", "交给：demo（把握 0.90）", "查清后：能直接答复（把握 0.65，不到 0.7，按「要本人定」处理）"];
  expect(await triage(app, "owner", state, { needProgress: true })).toEqual({
    ...defaults, action: "handle", handler: "demo", by: "决策模型", parts, reason: `决策模型（demo · first）：${parts.join("；")}`,
  });
  expect(calls).toEqual([request("first"), JSON.stringify({ model: "first", state, questions: {
    handler: { type: "choice", instructions: "这件事交给谁先查：问题明显属于某个 Agent 档案说明的领域就选它，否则选主助手。", criteria: {
      assistant: "主助手：能读本人可访问的所有空间，查材料、事项、记忆和 Wiki，适合一般的问题和不确定归谁的事", demo: "demo：负责项目 A",
    } },
    progress: { type: "noul", instructions: "查清以后，能不能不经本人拍板就直接答复对方？涉及承诺、排期、审批、权限或本人的意见时答否。", criteria: { true: "能直接答复", false: "要本人定" } },
  } })]);
});

it("没配置、没给出选择、拒答、限流和冷却按原设置分流", async () => {
  const judge = () => triage(app, "owner", state, { needProgress: false });
  const fixed = (action: string, reason: string) => ({ ...defaults, action, reason, by: "设置" });
  const cfg = app.config.ai.decision;
  for (const [action, why] of [["notify", "按设置简短提醒"], ["handle", "按设置交给助手"]] as const) {
    app.config.mentions.noDecision = action;
    const calls = fake({ first: { type: "choice", probabilities: {} } });
    cfg.provider = "";
    expect(await judge()).toEqual(fixed(action, "没有决策模型，" + why));
    cfg.provider = "demo";
    expect(await judge()).toEqual(fixed(action, "决策模型没有给出选择，" + why));
    expect(calls).toEqual([request("first")]);
    fake({ first: { type: "refusal" } });
    expect(await judge()).toEqual(fixed(action, "决策模型出错（决策模型拒绝回答这个问题），" + why));
  }
  app.config.mentions.noDecision = "general";
  cfg.fallback = "none";
  setDecisionFetchForTests(async () => Response.json({}, { status: 429 }));
  expect(await judge()).toEqual(fixed("notify", "决策模型出错（决策模型返回 429：{}），按简短提醒"));
  expect(oneshot.askModel).not.toHaveBeenCalled();
  cfg.fallback = "general";
  cfg.provider = "";
  expect(await judge()).toEqual(fixed("notify", "没有决策模型，通用模型没有给出可用的判断，按简短提醒"));
  vi.mocked(oneshot.askModel).mockResolvedValue(JSON.stringify({ action: "handle", reason: "需要查证" }));
  const general = (prefix: string) => ({ ...defaults, action: "handle", reason: prefix + "通用模型：需要查证", by: "通用模型" });
  expect(await judge()).toEqual(general("没有决策模型，"));
  cfg.provider = "demo";
  const calls = fake({ first: { type: "choice", choice: "other" } });
  expect(await judge()).toEqual(general("决策模型没有给出选择，"));
  cfg.tasks = { triage: { onNoJudge: "skip" } };
  await markKeyPaused(app, "demo", "first", "daily");
  expect(await judge()).toEqual(general("决策模型出错（决策模型的额度都用完了，恢复前不再问），改用通用模型："));
  expect(calls).toEqual([request("first")]);
  expect(oneshot.askModel).toHaveBeenCalledTimes(4);
});

it.each([false, true])("按分诊运行标注漏看和多看，迁移前后的投票、报告和数据页一致（分级 %s）", async tiered => {
  const model = (model: string) => ({ provider: "demo", model });
  if (tiered) {
    app.config.ai.decision.routes = { triage: ["tiny", "small"] };
    app.config.ai.decision.tiers = {
      tiny: { agree: "all", models: [model("first")], shadow: [model("shadow")] },
      small: { agree: "all", models: [model("next")] },
    };
  }
  const at = new Date().toISOString(), ms = Date.now() - 3 * 86400_000;
  for (const action of ["ignore", "notify"]) {
    await run(app.db, `insert into runs(id,kind,status,created_at,finished_at,user_id,space_id,input,output)
      values(?,'mention','done',?,?,'owner','personal',?,?)`, action, at, at,
    JSON.stringify({ chatId: "chat", messageIds: ["ask"] }), JSON.stringify({ triage: { action } }));
  }
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,content) values('ask','chat',?,'约评审')", ms);
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,sender_kind,content) values('reply','chat',?,'owner','下午有空')", ms + 60000);
  await run(app.db, "insert into notifications(id,at,title,user_id,context,outcome) values('n',?,'评审','owner',?,'unread')", at, JSON.stringify({ runId: "notify" }));
  async function sample(ask: (ref: string) => Promise<string>) {
    const ignored = fake({ first: answer("ignore"), shadow: answer("notify") });
    expect(await ask("ignore")).toBe("ignore");
    expect(ignored).toEqual((tiered ? ["first", "shadow"] : ["first"]).map(request));
    const notified = fake({ first: answer("notify"), shadow: answer("ignore"), next: answer("notify") });
    expect(await ask("notify")).toBe("notify");
    expect(notified).toEqual((tiered ? ["first", "shadow", "next"] : ["first"]).map(request));
    await run(app.db, "update decisions set at=? where ref='ignore'", new Date(ms).toISOString());
    expect(await labelDecisions(app)).toBe(2);
    const votes = await all(app.db, `select ref,"by",question,material,choice,taken,threshold,probabilities,task,stop_choice,tier,shadow,adopted,label,label_why
      from decisions where scene='triage' order by ref,tier,shadow`);
    expect(votes).toHaveLength(tiered ? 5 : 2);
    const { scenes, models } = await decisionReport(app);
    const scene = scenes.find(s => s.scene === "triage");
    expect(scene).toMatchObject({ records: 2, risky: 1, misses: 1, wasted: 1 });
    if (tiered) expect(models).toContainEqual(expect.objectContaining({ shadow: true, answers: 2, agreement: 0 }));
    clearInsightsCache(app);
    const { sections } = await insights(app, "owner", {}, { sections: ["sends", "shield"] });
    const metrics = Object.fromEntries(sections.flatMap(s => s.metrics.map(m => [m.key, m.value])));
    expect(metrics).toMatchObject({ "shield:triaged": 2, "shield:delivered": 1 });
    expect(await one(app.db, "select sum(sends) n from model_sends where task='triage' and lane='P1'")).toEqual({ n: votes.length });
    return { votes, scene, models, metrics };
  }
  const before = await sample(async ref => {
    const r = await decideScene(app, "triage", state, { type: "choice", instructions: instructions(), options }, { ref, timeoutMs: 20_000 });
    return r!.taken;
  });
  await run(app.db, "delete from decisions");
  await run(app.db, "delete from model_sends");
  expect(await sample(async ref => (await triage(app, "owner", state, { needProgress: false, ref })).action)).toEqual(before);
});
