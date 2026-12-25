import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { agentProfileSchema, allProfiles } from "../../../../src/core/config.ts";
import { chooseAI, type ChoiceRecord } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { DOUBAO_SCOPES, saveDoubaoToken } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { setFeatureOff } from "../../../../src/kernel/identity/connections/connections.ts";
import { downReason, noteFailure } from "../../../../src/kernel/agent/backends/capacity.ts";
import { loadAvoid, noteRateLimit, refreshQuota } from "../../../../src/kernel/agent/accounts/quota.ts";
import { declarePluginBackends, registerPluginBackends } from "../../../../src/kernel/agent/backends/catalog.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { runEvents, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { breakdownKind, isBackendDown, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { boot } from "../../../../src/main.ts";
import type { App } from "../../../../src/core/app.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { testApp, readyHome, testLarkConfig } from "../../../helpers.ts";

afterEach(() => setDecisionFetchForTests(null));

const fakeAgent = (id: string, env: Record<string, string> = {}) => ({ id, name: id, transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env }, idleTimeoutMs: 60000, model: "m1" });

function withDecision(app: App, answer: (body: any) => unknown, status = 200) {
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  const bodies: any[] = [];
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return new Response(JSON.stringify(answer(body)), { status });
  }) as unknown as typeof fetch);
  return bodies;
}
const statuses = (events: AgentEvent[]) => events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);

describe("choosing the AI before a run", () => {
  it.each(["group-no-token", "group-feature-off", "routing-no-token"] as const)("keeps the writing group's local order and records missing Doubao authorization: %s", async mode => {
    const app = await testApp();
    try {
      const first = fakeAgent("local-first"), current = fakeAgent("local-current");
      const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
      testLarkConfig(app).appId = "demo";
      if (mode === "group-feature-off") {
        await storeConnection(app, { userId: "owner", provider: "lark", accountId: "owner", accountName: "用户 A", scopes: DOUBAO_SCOPES, accessToken: "fake-owner-token", expiresIn: 7200 });
        await setFeatureOff(app, "owner", "lark", "doubao", true);
      }
      app.config.agents.profiles = [current, cloud, first];
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.candidates = mode === "routing-no-token" ? [{ profile: cloud.id, when: "写作" }] : [];
      app.config.agents.groups.push({ id: "writing-test", name: "写作组", items: [
        ...(mode === "routing-no-token" ? [] : [{ profile: cloud.id }]),
        { profile: first.id }, { profile: current.id },
      ] });
      app.config.agents.policy.classes.writing = { use: ["writing-test"], deny: [], strict: true, order: "fixed", said: [] };
      const records: ChoiceRecord[] = [];
      const result = await chooseAI(app, { scope: policyScope(app, undefined, undefined, { class: "writing" }),
        current, scene: "tasks", who: "assistant", task: "整理文章", userId: "owner", onRecord: r => records.push(r),
      });
      expect(result?.order.map(p => p.id)).toEqual([first.id, current.id]);
      expect(result?.pick?.profile).toBe(first.id);
      expect(records).toHaveLength(1);
      expect(records[0].order).toEqual(["local-first · m1", "local-current · m1"]);
      expect(records[0].excluded).toEqual([expect.stringMatching(/cloud.*没有授权豆包云端 AI/)]);
    } finally { closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it.each(["class", "authorization", "tools", "class-before-tools"] as const)("records the actual reason a candidate was left out: %s", async why => {
    const app = await testApp();
    try {
      const current = fakeAgent("local");
      const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
      testLarkConfig(app).appId = "demo";
      if (why !== "authorization") saveDoubaoToken(app.home, { appId: "demo", accessToken: "fake", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
      app.config.agents.profiles = [current, cloud];
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.choose.tasks = "always";
      app.config.agents.routing.candidates = [{ profile: cloud.id, when: "写作" }];
      const scope = policyScope(app, undefined, undefined, { class: why.startsWith("class") ? "agents" : "chat" });
      const records: ChoiceRecord[] = [];
      expect(await chooseAI(app, { userId: "owner", scope, current, scene: "tasks", who: "assistant", task: "任务",
        accepts: why.includes("tools") ? p => p.id !== cloud.id : undefined,
        onRecord: r => records.push(r),
      })).toBeNull();
      expect(records).toHaveLength(1);
      expect(records[0].outcome).toBe("skipped");
      const left = records[0].left?.join("\n");
      expect(left).toContain(why.startsWith("class") ? "不接" : why === "authorization" ? "没有授权豆包云端 AI" : "本次任务需要 omem 工具");
      if (why !== "tools") expect(left).not.toContain("本次任务需要 omem 工具");
    } finally { closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("records the current backend's class restriction before its tool restriction", async () => {
    const app = await testApp();
    try {
      const current = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "doubao-openapi" });
      const local = fakeAgent("local");
      testLarkConfig(app).appId = "demo";
      saveDoubaoToken(app.home, { appId: "demo", accessToken: "fake", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
      app.config.agents.profiles = [current, local];
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.choose.tasks = "decision";
      app.config.agents.routing.candidates = [{ profile: local.id, when: "任务" }];
      const bodies = withDecision(app, () => ({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [] }] }));
      const records: ChoiceRecord[] = [];
      const result = await chooseAI(app, { userId: "owner", scope: policyScope(app, undefined, undefined, { class: "agents" }), current, scene: "tasks", who: "assistant", task: "任务",
        accepts: p => p.id === local.id, onRecord: r => records.push(r),
      });
      expect(result?.order.map(p => p.id)).toEqual([local.id]);
      expect(bodies[0].questions[0].choices.map((c: { value: string }) => c.value)).toEqual(["c1"]);
      expect(records[0].left?.join("\n")).toContain("不接");
      expect(records[0].left?.join("\n")).not.toContain("本次任务需要 omem 工具");
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("asks the decision model among the candidates, and keeps the run's own AI when choice is off or fails", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(fakeAgent("slow"), fakeAgent("fast"));
    app.config.agents.default = "slow";
    app.config.agents.routing = { automatic: true, guidance: "简单的活用快模型", candidates: [{ profile: "fast", model: "m1", when: "简单整理、总结" }], choose: { conversation: "decision", rules: "decision", tasks: "decision" }, pinnedFallback: "unavailable" };
    const bodies = withDecision(app, () => ({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [{ value: "keep", probability: 0.2 }, { value: "c1", probability: 0.8 }] }] }));
    const events: AgentEvent[] = [];
    const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结一下这段话", onEvent: (e) => events.push(e) });
    expect(r.profileId).toBe("fast");
    expect(statuses(events).some((t) => /自动选 AI：fast · m1（决策模型（决策 · .*）：fast · m1 0\.80）/.test(t))).toBe(true);
    const q = bodies[0].questions[0];
    expect(q.choices.map((c: { value: string }) => c.value)).toEqual(["keep", "c1"]);
    expect(q.choices[1].description).toContain("简单整理、总结");
    expect(JSON.stringify(bodies[0].input)).toContain("简单的活用快模型");

    // Off for this kind of run: no question asked.
    app.config.agents.routing.choose.tasks = "off";
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "再总结" })).profileId).toBe("slow");
    expect(bodies).toHaveLength(1);

    // The decision model fails: the run keeps its own AI and says why.
    app.config.agents.routing.choose.tasks = "decision";
    withDecision(app, () => ({ error: "boom" }), 500);
    const failed: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "又一段", onEvent: (e) => failed.push(e) })).profileId).toBe("slow");
    expect(statuses(failed).some((t) => /自动选 AI 没有选成，用原来的 slow · m1（决策模型：出错/.test(t))).toBe(true);
  }, 60_000);

  it("offers only capable profiles when the default cannot deliver a role's result", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.default = "doubao";
    app.config.agents.profiles.push(fakeAgent("candidate-a"), fakeAgent("candidate-b"));
    app.config.agents.routing.automatic = true;
    app.config.agents.routing.choose.tasks = "decision";
    app.config.agents.routing.candidates = ["candidate-a", "candidate-b"].map(profile => ({ profile, when: "整理任务" }));
    const bodies = withDecision(app, () => ({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [] }] }));
    const result = await runRole(app, { role: "item-follow", spaceId: "personal", runId: null, task: "复核事项" });
    expect(result.profileId).toBe("candidate-a");
    expect(bodies[0].questions[0].choices.map((c: { value: string }) => c.value)).toEqual(["c1", "c2"]);
    app.db.close();
  });

  it("records every choice in the run, also when there was none and why", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(fakeAgent("slow"), fakeAgent("fast"), fakeAgent("flaky"));
    app.config.agents.default = "slow";
    app.config.agents.routing = { automatic: true, guidance: "", candidates: [{ profile: "fast", model: "", effort: "", when: "什么都行" }, { profile: "flaky", when: "也行" }], choose: { conversation: "decision", rules: "decision", tasks: "off" }, pinnedFallback: "unavailable" };
    const choices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "status" && e.choice ? [e] : []));
    // Off for this kind of run.
    const off: AgentEvent[] = [];
    await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: (e) => off.push(e) });
    expect(choices(off)).toHaveLength(1);
    expect(choices(off)[0]).toMatchObject({ text: expect.stringContaining("没有自动选 AI，用 slow · m1：这类运行（交办和后台任务）设成了“不选”"), choice: { outcome: "skipped", scene: "tasks" } });
    // Named by the owner.
    const named: AgentEvent[] = [];
    await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", execution: { profile: "fast", source: "user", reason: "本人要快的" }, onEvent: (e) => named.push(e) });
    expect(choices(named)[0].type === "status" && choices(named)[0]).toMatchObject({ text: expect.stringContaining("本人指定了 fast（本人要快的）") });
    // The chooser keeps the run's own AI: that is recorded too, with what it was offered. A candidate
    // that just broke down is not offered (it would only be set aside after the pick), and one written
    // with an empty model is the backend's own model, not a model named "".
    app.config.agents.routing.choose.tasks = "decision";
    await noteFailure(app, allProfiles(app.config).find((p) => p.id === "flaky")!, "crash", "Agent 进程退出（1）");
    const bodies = withDecision(app, () => ({ answers: [{ type: "choice", name: "q", choice: "keep", probabilities: [{ value: "keep", probability: 0.7 }] }] }));
    const kept: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: (e) => kept.push(e) })).profileId).toBe("slow");
    const rec = choices(kept)[0] as unknown as { text: string; choice: { outcome: string; options: string[]; left: string[] } };
    expect(rec.text).toMatch(/日常整理 · 范围：全部 AI\n自动选 AI：按原来的设置用 slow · m1（决策模型/);
    expect(rec.choice.outcome).toBe("kept");
    expect(rec.choice.left.join()).toContain("flaky · m1：刚出过故障");
    expect(bodies[0].questions[0].choices.map((c: { value: string }) => c.value)).toEqual(["keep", "c1"]);
    expect(bodies[0].questions[0].choices[1].description).toMatch(/^fast · m1：/);
  }, 60_000);

  it("never re-chooses an AI the caller named", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(fakeAgent("slow"), fakeAgent("fast"));
    app.config.agents.default = "slow";
    app.config.agents.routing = { automatic: true, guidance: "", candidates: [{ profile: "fast", when: "什么都行" }], choose: { conversation: "decision", rules: "decision", tasks: "decision" }, pinnedFallback: "unavailable" };
    const bodies = withDecision(app, () => ({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [] }] }));
    const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", execution: { profile: "slow", source: "user", reason: "规则指定" } });
    expect(r.profileId).toBe("slow");
    expect(bodies).toHaveLength(0);
  }, 60_000);
});

describe("the order to move on in follows the routing notes", () => {
  // The owner's notes say jia goes before yi; the static fallback list says yi first.
  const setup = async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push({ ...fakeAgent("def"), source: "claude" }, fakeAgent("yi"), fakeAgent("jia"), fakeAgent("dying", { FAKE_DIE: "1" }));
    app.config.agents.default = "def";
    app.config.agents.fallback = [{ profile: "yi" }, { profile: "jia" }];
    app.config.agents.routing = { automatic: true, guidance: "jia 优先于 yi", candidates: [{ profile: "yi", when: "普通任务" }, { profile: "jia", when: "普通任务" }], choose: { conversation: "decision", rules: "decision", tasks: "decision" }, pinnedFallback: "unavailable" };
    // The default account is nearly spent: it goes after the others when a slot is taken.
    await noteRateLimit(app, allProfiles(app.config).find((p) => p.id === "def")!, { type: "rate-limit", window: "five_hour", usedPercent: 97 });
    return app;
  };
  // A decision model that reads the notes: jia first, then yi, the rest after.
  const byNotes = (app: App) => withDecision(app, (body) => {
    const choices = body.questions[0].choices as { value: string; description: string }[];
    const score = (c: { description: string }) => (/^jia/.test(c.description) ? 0.6 : /^yi/.test(c.description) ? 0.3 : 0.1 / choices.length);
    const best = choices.reduce((a, b) => (score(b) > score(a) ? b : a));
    return { answers: [{ type: "choice", name: "q", choice: best.value, probabilities: choices.map((c) => ({ value: c.value, probability: score(c) })) }] };
  });

  it("the chooser ranks every option, the default nearly spent, and the run follows its order", async () => {
    const app = await setup();
    const bodies = byNotes(app);
    const events: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: (e) => events.push(e) })).profileId).toBe("jia");
    // It was told the notes and that the default is nearly spent.
    expect(JSON.stringify(bodies[0].input)).toContain("jia 优先于 yi");
    expect(bodies[0].questions[0].choices[0].description).toContain("快用完了");
    const rec = events.find((e) => e.type === "status" && e.choice) as unknown as { text: string; choice: { outcome: string; order: string[]; reason: string } };
    expect(rec.choice.outcome).toBe("chosen");
    expect(rec.choice.order.slice(0, 2)).toEqual(["jia · m1", "yi · m1"]);
    expect(rec.choice.reason).toContain("决策模型");
    expect(rec.text).toContain("用不了时依次换 yi · m1");
  }, 60_000);

  it("a run that was not chosen for asks the decision model once when it has to move on, then uses that order a while", async () => {
    const app = await setup();
    app.config.agents.routing.choose.tasks = "off";
    const bodies = byNotes(app);
    const events: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: (e) => events.push(e) })).profileId).toBe("jia");
    const moved = events.find((e) => e.type === "status" && e.failover) as unknown as { text: string; failover: { orderBy: string; orderReason: string } };
    expect(moved.failover.orderBy).toBe("决策模型按选型说明排的顺序");
    expect(moved.failover.orderReason).toContain("jia");
    expect(moved.text).toContain("的额度快用完了");
    expect(bodies).toHaveLength(1);
    // The next run of the same kind with the same options: the order is reused, nothing is asked.
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "再总结" })).profileId).toBe("jia");
    expect(bodies).toHaveLength(1);
  }, 60_000);

  it("a named AI that breaks down goes on in the notes' order too", async () => {
    const app = await setup();
    byNotes(app);
    const events: AgentEvent[] = [];
    const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", execution: { profile: "dying", source: "user", reason: "规则指定" }, onEvent: (e) => events.push(e) });
    expect(r.profileId).toBe("jia");
    const moved = events.find((e) => e.type === "status" && e.failover) as unknown as { failover: { orderBy: string; pinned: boolean } };
    expect(moved.failover).toMatchObject({ orderBy: "决策模型按选型说明排的顺序", pinned: true });
  }, 60_000);

  it("without a decision model the static order stays, and the run says so", async () => {
    const app = await setup();
    app.config.agents.routing.choose.tasks = "off";
    const events: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: (e) => events.push(e) })).profileId).toBe("yi");
    const moved = events.find((e) => e.type === "status" && e.failover) as unknown as { failover: { orderBy: string } };
    expect(moved.failover.orderBy).toBe("设置里的静态顺序（没有决策模型时）");
  }, 60_000);
});

describe("moving on when a backend breaks down", () => {
  it("tells a breakdown from other failures", () => {
    expect(isBackendDown(new Error("Agent 进程退出（1）"))).toBe(true);
    expect(isBackendDown(new Error("ACP connection closed"))).toBe(true);
    expect(isBackendDown(new Error("Agent 超过 600 秒没有任何活动，已停止"))).toBe(true);
    expect(isBackendDown(new Error("指定模型 x 不可用"))).toBe(false);
    // The upstream model stream broke off: the backend lives on, another try or backend usually works.
    const cut = new Error('Internal error：{"message":"stream disconnected before completion: llm response empty stream","will_retry":false}');
    expect(breakdownKind(cut)).toBe("transient");
    expect(breakdownKind(new Error("命令行后端退出码 1：rpc error: code = 13 desc = stream terminated by RST_STREAM with error code: INTERNAL_ERROR"))).toBe("transient");
    expect(breakdownKind(new Error("Agent 进程退出（1）"))).toBe("crash");
    expect(breakdownKind(new Error("Client network socket disconnected before secure TLS connection was established"))).toBe("transient");
    // TraeX failed to upload an image a tool read (its own TOS step) and asks to retry the request.
    expect(breakdownKind(new Error('Internal error：{"message":"failed to resolve image resource: tool image upload failed; retry the request","trae_error_info":"badRequest","will_retry":false}'))).toBe("transient");
    expect(breakdownKind(new Error("certificate has expired"))).toBeNull();
    expect(breakdownKind(new Error("Internal error：model `x` is unavailable because its metadata could not be resolved"))).toBeNull();
  });

  it("sets a model aside after upstream errors in a row or a queue past the limit, and a backend after a crash", async () => {
    const app = await testApp();
    const p = (model: string) => ({ id: "acct", transport: "acp" as const, command: "x", args: [], env: {}, idleTimeoutMs: 1000, model });
    const now = Date.now();
    expect(await noteFailure(app, p("a"), "transient", "stream disconnected", now)).toBeNull();
    expect(await downReason(app, p("a"), now)).toBeNull();
    expect(await noteFailure(app, p("a"), "transient", "stream disconnected", now + 1000)).toContain("上游出错 2 次");
    expect(await downReason(app, p("a"), now + 2000)).toBeTruthy();
    expect(await downReason(app, p("b"), now + 2000)).toBeNull();
    expect(await downReason(app, p("a"), now + 20 * 60_000)).toBeNull();
    await noteFailure(app, p("b"), "queue", "排队超过 10 分钟仍未开始，已停止", now);
    expect(await downReason(app, p("b"), now + 1000)).toContain("排队");
    await noteFailure(app, p("c"), "crash", "Agent 进程退出（1）", now);
    expect(await downReason(app, p("zzz"), now + 1000)).toContain("进程退出");
  });

  it.each(["FAKE_DIE", "FAKE_TLS_DISCONNECT"])("a named AI moves on after %s unless fallback is off", async (failure) => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(fakeAgent("dying", { [failure]: "1" }), fakeAgent("spare"));
    app.config.agents.default = "spare";
    app.config.agents.fallback = [{ profile: "spare" }];
    const events: AgentEvent[] = [];
    const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", execution: { profile: "dying", source: "user", reason: "规则指定" }, onEvent: (e) => events.push(e) });
    expect(r.profileId).toBe("spare");
    const moved = events.find((e) => e.type === "status" && !!e.failover) as { text: string; failover: Record<string, unknown> };
    expect(moved.text).toMatch(/^原指定的 AI（dying(?: · m1)?）没有开始工作就失败了（(Agent 进程退出|ACP connection closed|Internal error).*改用 spare/s);
    expect(moved.failover).toMatchObject({ from: "dying · m1", to: "spare · m1", pinned: true });
    app.config.agents.routing.pinnedFallback = "never";
    await expect(runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "再总结", execution: { profile: "dying", source: "user", reason: "规则指定" } })).rejects.toThrow(/进程退出|connection closed|secure TLS/);
  }, 60_000);

  it("an Agent 档案 run moves to the fallback when its backend dies, and later runs try that backend last", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(fakeAgent("dying", { FAKE_DIE: "1" }), fakeAgent("spare"));
    app.config.agents.default = "dying";
    app.config.agents.fallback = [{ profile: "spare" }];
    const spec = saveAgentSpec(app, { name: "helper-a", description: "帮忙", prompt: "帮忙", status: "active", agent: "dying" }, "user");
    const events: AgentEvent[] = [];
    const r = await runRole(app, { role: "assistant", spec, spaceId: "personal", runId: null, task: "看一下", onEvent: (e) => events.push(e) });
    expect(r.profileId).toBe("spare");
    expect(statuses(events).some((t) => /改用 spare/.test(t))).toBe(true);
    const dying = allProfiles(app.config).find((p) => p.id === "dying")!;
    expect(await downReason(app, dying)).toBeTruthy();
    const later: AgentEvent[] = [];
    expect((await runRole(app, { role: "assistant", spec, spaceId: "personal", runId: null, task: "再看", onEvent: (e) => later.push(e) })).profileId).toBe("spare");
  }, 60_000);

  it.each(["FAKE_DIE", "FAKE_TLS_DISCONNECT"])("a conversation moves on after %s and stays on the fallback", async (failure) => {
    const home = mkdtempSync(join(tmpdir(), "omem-down-"));
    const agent = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env } });
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "dying", fallback: [{ profile: "spare" }], profiles: [agent("dying", { [failure]: "1" }), agent("spare", {})] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const turn = async (text: string) => {
        const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "down", text, mergeMs: 0 });
        const r = await waitForRun(app, runId!);
        expect(r.error).toBeNull();
        return { r, texts: (await runEvents(app, runId!)).filter((e) => e.type === "status").map((e) => String((e.data as { text?: string }).text ?? "")) };
      };
      const first = await turn("你好");
      expect(first.texts.some((t) => /dying 出错/.test(t) && /改用 spare/.test(t))).toBe(true);
      await releaseAll();
      const second = await turn("再问一句");
      expect(second.texts.some((t) => /出错/.test(t))).toBe(false);
      expect(second.r.profileId).toBe("spare");
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);

  it.each([
    { next: "cold", expected: "cold" },
    { next: null, expected: "hot" },
    { next: "unavailable", expected: "hot" },
  ])("uses a low-load fallback after the healthy primary crashes (next: $next)", async ({ next, expected }) => {
    const home = mkdtempSync(join(tmpdir(), "omem-load-fallback-"));
    const loadSource = "sample-load:backend";
    declarePluginBackends("sample-load", "示例负载", [{ id: "backend", name: "示例", command: process.execPath, quota: {
      command: process.execPath, args: ["-e", "console.log(process.env.SAMPLE_LOAD)"], soft: true,
      mapping: { items: ["models"], model: ["id"], usedPercent: ["usage"], resetsAt: ["reset"], resetUnit: "seconds", windowMinutes: 1440, loadPercent: ["load"] },
    } }]);
    const unregister = registerPluginBackends("sample-load");
    const loadEnv = { FAKE_MODE: "thread", FAKE_LEGACY: "1", SAMPLE_LOAD: JSON.stringify({ models: [{ id: "m1", load: 133 }, { id: "m2", load: 10 }] }) };
    const hot = { ...fakeAgent("hot"), source: loadSource, env: loadEnv };
    const cold = { ...fakeAgent("cold"), source: loadSource, model: "m2", env: loadEnv };
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: {
      default: "primary", routing: { automatic: false },
      fallback: [{ profile: "hot" }, ...(next ? [{ profile: next }] : [])],
      capacity: { limits: next === "unavailable" ? [{ profile: next, max: 0 }] : [] },
      profiles: [fakeAgent("primary", { FAKE_DIE: "1" }), hot, cold, fakeAgent("unavailable")],
    } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const profile = allProfiles(app.config).find(p => p.id === "hot")!;
      await refreshQuota(app, profile, 0);
      expect(await loadAvoid(app, profile)).toContain("133%");
      const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "load-fallback", text: "你好", mergeMs: 0 });
      const result = await waitForRun(app, runId!);
      expect(result.error).toBeNull();
      expect(result.profileId).toBe(expected);
      const failovers = (await runEvents(app, runId!)).flatMap(e => e.type === "status" && (e.data as { failover?: unknown }).failover ? [e.data] : []);
      expect(failovers).toHaveLength(1);
      expect(failovers[0]).toMatchObject({ failover: { from: "primary · m1", to: `${expected} · ${expected === "cold" ? "m2" : "m1"}` } });
    } finally {
      await releaseAll();
      await server.close();
      unregister();
      declarePluginBackends("sample-load", "示例负载", []);
    }
  }, 60_000);

  it("a conversation on a CLI backend that dies at start moves on to the fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-cli-down-"));
    const script = join(home, "dying-cli.sh");
    writeFileSync(script, "#!/bin/sh\necho 'failed to open lock file' >&2\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "dying", fallback: [{ profile: "spare" }], profiles: [
      { id: "dying", transport: "claude-cli", command: script },
      { id: "spare", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } },
    ] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "cli-down", text: "你好", mergeMs: 0 });
      const r = await waitForRun(app, runId!);
      expect(r.error).toBeNull();
      expect(r.profileId).toBe("spare");
      const texts = (await runEvents(app, runId!)).filter((e) => e.type === "status").map((e) => String((e.data as { text?: string }).text ?? ""));
      expect(texts.some((t) => /dying 出错（Agent 退出码 1/.test(t) && /改用 spare/.test(t))).toBe(true);
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);
});

it("本人用 /agent 给当前会话点名时照用，并记录越过的规则", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-named-policy-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: {
      default: "normal", profiles: [fakeAgent("normal"), fakeAgent("named")],
      policy: { classes: { chat: { deny: ["backend:named"] } } }
    }
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  try {
    await receive(app, { userId: "owner", channel: "web", chatId: "named", text: "/agent named", mergeMs: 0 });
    const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "named", text: "你好", mergeMs: 0 });
    const result = await waitForRun(app, runId!);
    expect(result.error).toBeNull();
    expect(result.ai?.profile).toBe("named");
    expect((await runEvents(app, runId!)).some(e => String((e.data as { text?: string }).text).includes("本人点名，越过了「对话 不用 backend:named」"))).toBe(true);
  } finally {
    await releaseAll();
    await server.close();
  }
}, 60000);
