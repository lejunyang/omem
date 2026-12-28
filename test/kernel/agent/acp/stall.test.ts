import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { setCatalogRetryForTests, setCommandLookForTests, setEffortWaitForTests } from "../../../../src/kernel/agent/acp/acp.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { setCommandProbeForTests } from "../../../../src/kernel/agent/commands/command-activity.ts";
import { isBackendDown, isRetryableAgentError, noteBreakdown } from "../../../../src/kernel/agent/run/runner.ts";
import { downReason } from "../../../../src/kernel/agent/backends/capacity.ts";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { idleTimeoutFor } from "../../../../src/kernel/agent/host/spawn.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";

const fake = (env: Record<string, string>, idleTimeoutMs = 1500) =>
  agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env }, idleTimeoutMs });

describe("agent stalls and provider queue", () => {
  it("treats silence before the first real token as a retryable provider wait, hiding CLI notices", async () => {
    const events: AgentEvent[] = [];
    const err = await runAcp(fake({ FAKE_STALL: "before" }, 4000), { cwd: process.cwd(), prompt: "hi" }, (e) => events.push(e)).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/没有开始回答/);
    expect(isRetryableAgentError(err)).toBe(true);
    // The traex skills notice becomes a status line, not answer text.
    expect(events.some((e) => e.type === "text" && /Skill descriptions/.test(e.text))).toBe(false);
    expect(events.some((e) => e.type === "status" && /Skill descriptions/.test(e.text))).toBe(true);
    // So is the agent's own warning about a model its catalog has no metadata for.
    expect(events.some((e) => e.type === "text" && /Model metadata/.test(e.text))).toBe(false);
    expect(events.some((e) => e.type === "status" && /Model metadata for/.test(e.text))).toBe(true);
  }, 20_000);

  it("keeps a tool call's arguments that arrive after the call was announced, cutting long strings", async () => {
    const events: AgentEvent[] = [];
    await runAcp(fake({ FAKE_STALL: "late-input" }, 4000), { cwd: process.cwd(), prompt: "hi" }, (e) => events.push(e));
    const done = events.find((e) => e.type === "tool" && (e as { status?: string }).status === "completed") as { input?: { tool: string; args: { query: string; note: string } } } | undefined;
    expect(done?.input?.tool).toBe("recall");
    expect(done?.input?.args.query).toBe("差旅报销");
    expect(done?.input?.args.note.length).toBeLessThan(2100);
    expect(done?.input?.args.note).toMatch(/共 5000 字/);
  }, 20_000);

  it("turns the CLI's startup warnings into status lines, keeping the real text sent in the same chunk", async () => {
    const events: AgentEvent[] = [];
    const r = await runAcp(fake({ FAKE_STALL: "notices" }, 4000), { cwd: process.cwd(), prompt: "hi" }, (e) => events.push(e));
    expect(r.text).toBe("我先看一下材料。\n\nWarning: 这个改动会影响线上配置。");
    const texts = events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text);
    expect(texts.some((t) => /Config warning|Failed to update|无法访问 Git/.test(t))).toBe(false);
    const status = events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
    // While the session starts: the heading with the lines under it, as one status.
    expect(status).toContain("Config warning: Demo CLI is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.\nuser: `PostToolUse` is ignored.\nuser: `SessionStart` is ignored.");
    expect(status.some((t) => t.startsWith("Warning: Failed to update built-in plugin marketplace `demo-plugins`"))).toBe(true);
    expect(status.some((t) => t.startsWith("Warning: 无法访问 Git 仓库"))).toBe(true);
    // A hook of the CLI's own that gave no answer: said once for each, in the run's log and not in the answer.
    expect(status.filter((t) => t === "Warning: A hook gave no usable answer, so it didn't check this action.")).toHaveLength(2);
  }, 20_000);

  it("splits notices off the start of a chunk only", async () => {
    const { splitNotices } = await import("../../../../src/kernel/agent/acp/acp.ts");
    expect(splitNotices("Warning: x\n  detail\n好的", true)).toEqual({ notices: ["Warning: x\ndetail"], rest: "好的" });
    expect(splitNotices("Warning: 模型自己说的", false)).toEqual({ notices: [], rest: "Warning: 模型自己说的" });
    expect(splitNotices("Warning: Model metadata for `m9` not found.", false).notices).toHaveLength(1);
    expect(splitNotices("好的\nWarning: x", true)).toEqual({ notices: [], rest: "好的\nWarning: x" });
  });

  it("does not retry a turn that stalled after real output", async () => {
    const err = await runAcp(fake({ FAKE_STALL: "after" }, 4000), { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
    expect(String(err.message)).toMatch(/没有任何活动/);
    expect(isRetryableAgentError(err)).toBe(false);
  }, 20_000);

  it("names the tool call a turn went silent in, and does not set the backend aside for it", async () => {
    const events: AgentEvent[] = [];
    // Where its processes cannot be looked at, a command gets a fixed longer wait, said once.
    setCommandProbeForTests(() => null);
    const err = await runAcp({ ...fake({ FAKE_STALL: "tool" }, 3000), commandIdleTimeoutMs: 6000 }, { cwd: process.cwd(), prompt: "hi" }, (e) => events.push(e)).catch((e) => e);
    setCommandProbeForTests(null);
    expect(String(err.message)).toMatch(/卡在工具调用「npx vitest run」上，超过 6 秒/);
    expect(events.some((e) => e.type === "status" && /还在等它/.test(e.text))).toBe(true);
    expect(isRetryableAgentError(err)).toBe(false);
    // Another backend still takes the run over; the others keep this one.
    expect(isBackendDown(err)).toBe(true);
    const app = await testApp();
    const said: AgentEvent[] = [];
    await noteBreakdown(app, fake({}), err, (e) => said.push(e));
    expect(said).toEqual([{ type: "status", text: "这次是卡在一个工具调用上，不算后端故障，其他运行照常用它" }]);
    expect(await downReason(app, fake({}))).toBeNull();
    await noteBreakdown(app, fake({}), new Error("Agent 超过 600 秒没有任何活动，已停止"), () => {});
    expect(await downReason(app, fake({}))).toMatch(/没有任何活动/);
    app.db.close();
  }, 20_000);

  it("waits on a silent command while its processes work, stops it when they do nothing or past the cap, and never waits on a silent read", async () => {
    let work = 0;
    const working = () => new Map([[4242, ++work]]);
    const look = setCommandLookForTests(500);
    try {
      // Working: the turn goes on past the idle budget and ends normally.
      setCommandProbeForTests(working);
      const slow = { ...fake({ FAKE_STALL: "slow-command", FAKE_TOOL_MS: "6000" }, 3000), commandIdleTimeoutMs: 30_000 };
      const events: AgentEvent[] = [];
      const r = await runAcp(slow, { cwd: process.cwd(), prompt: "hi" }, (e) => events.push(e));
      expect(r.text).toContain("构建完了");
      expect(events.some((e) => e.type === "status" && /看它起的进程还在不在干活/.test(e.text))).toBe(true);
      // A silent read is not a command: the ordinary budget.
      const read = await runAcp({ ...slow, env: { ...slow.env, FAKE_TOOL_KIND: "read" } }, { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
      expect(String((read as Error).message)).toMatch(/卡在工具调用「cargo build --release」上，超过 3 秒/);
      // Nothing started or nothing moving (the agent waits on its own approval): stopped at the next look.
      setCommandProbeForTests(() => new Map());
      const started = Date.now();
      const idle = await runAcp(fake({ FAKE_STALL: "tool" }, 3000), { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
      expect(String((idle as Error).message)).toMatch(/卡在工具调用「npx vitest run」上，\d+ 秒没有输出，它起的进程也没有在干活/);
      expect(Date.now() - started).toBeLessThan(12_000);
      // Working for ever: stopped at the cap.
      setCommandProbeForTests(working);
      const capped = await runAcp({ ...fake({ FAKE_STALL: "tool" }, 3000), commandIdleTimeoutMs: 6000 }, { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
      expect(String((capped as Error).message)).toMatch(/命令一直在跑但超过 6 秒没有输出/);
    } finally {
      setCommandProbeForTests(null);
      setCommandLookForTests(look);
    }
  }, 90_000);

  it("gives the highest efforts more silence before a turn counts as stalled", async () => {
    expect([undefined, "high", "xhigh", "XHigh", "max"].map(effort => idleTimeoutFor({ idleTimeoutMs: 600_000, effort }))).toEqual([600_000, 600_000, 1_200_000, 1_200_000, 1_800_000]);
    // The same 4.5 s of thinking stops a turn at the default effort and passes at xhigh.
    const quiet = fake({ FAKE_DELAY: "4500" }, 3000);
    const stopped = await runAcp(quiet, { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
    expect(stopped).toBeInstanceOf(Error);
    const r = await runAcp({ ...quiet, effort: "xhigh" }, { cwd: process.cwd(), prompt: "hi" }, () => {});
    expect(r.stopReason).toBe("end_turn");
  }, 30_000);

  it("keeps waiting while the provider reports a queue longer than the idle budget", async () => {
    const events: AgentEvent[] = [];
    // The idle budget also covers starting the agent and the ACP handshake, which can take
    // well over a second under the full suite's load; the queue only has to outlast it.
    const r = await runAcp(fake({ FAKE_QUEUE: "6000" }, 3000), { cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 20_000 }, (e) => events.push(e));
    expect(r.text).toBe("queued-ok");
    expect(events.some((e) => e.type === "queue" && e.queued)).toBe(true);
  }, 30_000);

  it("reads traex's queueStatus meta: idle time is not counted while queued, and the wait is reported", async () => {
    const events: AgentEvent[] = [];
    const profile = { ...fake({ FAKE_TRAE: "1", FAKE_QUEUE: "6000" }, 3000), model: "m2", effort: "high" };
    const r = await runAcp(profile, { cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 20_000 }, (e) => events.push(e));
    expect(r.text).toBe("queued-ok m2");
    const q = events.filter((e): e is Extract<AgentEvent, { type: "queue" }> => e.type === "queue");
    expect(q.map((e) => [e.queued, e.position])).toEqual([[true, 3], [true, 1], [false, undefined]]);
    expect(q[0].message).toBe("排在第 3 位");
    const status = events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
    expect(status).toContain("模型排队中，前方约 3 位…");
    expect(status).toContain("模型排队中，前方约 1 位…");
    expect(status.some((t) => /^排队结束/.test(t))).toBe(true);
    // effort is set once the model offers it (it did not exist on the default model).
    expect(status.some((t) => /不支持设置 effort/.test(t))).toBe(false);
  }, 30_000);

  it("probes effort levels per model when they appear only after a model is selected", async () => {
    const r = await runAcp(fake({ FAKE_TRAE: "1" }, 5000), { cwd: process.cwd(), prompt: "", probe: true }, () => {});
    expect(r.probe?.effortsByModel).toEqual({ m1: [], m2: ["low", "medium", "high"], m3: ["low", "xhigh"] });
  }, 20_000);

  it("waits for an effort option the agent lists late when the run named the level, and gives up after the wait", async () => {
    const { setEffortWaitForTests } = await import("../../../../src/kernel/agent/acp/acp.ts");
    const strict = { cwd: process.cwd(), prompt: "hi", strictSelection: { model: true, effort: true } };
    const late: Record<string, string>[] = [{ FAKE_LATE_EFFORT: "1800" }, { FAKE_LATE_EFFORT: "1800", FAKE_LATE_EFFORT_ANNOUNCE: "1" }];
    for (const env of late) {
      const events: AgentEvent[] = [];
      const r = await runAcp({ ...fake({ FAKE_TRAE: "1", ...env }, 8000), model: "m2", effort: "high" }, strict, (e) => events.push(e));
      expect(r.text).toContain('"turn":1');
      const status = events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
      expect(status).toContain("后端还没列出思考强度的选项，等它加载完再取");
      expect(status.some((t) => /不支持设置 effort/.test(t))).toBe(false);
    }
    // Not named by the owner: no waiting, the agent's default level is used.
    const loose: AgentEvent[] = [];
    await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_LATE_EFFORT: "60000" }, 8000), model: "m2", effort: "high" }, { cwd: process.cwd(), prompt: "hi" }, (e) => loose.push(e));
    expect(loose.some((e) => e.type === "status" && /不支持设置 effort，使用其默认值/.test(e.text))).toBe(true);
    // Named, and it never shows up: fails once the wait is over.
    setEffortWaitForTests(700);
    try {
      const err = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_LATE_EFFORT: "60000" }, 8000), model: "m2", effort: "high" }, strict, () => {}).catch((e) => e);
      expect(String((err as Error).message)).toMatch(/不支持设置 effort，无法使用指定值 high/);
    } finally {
      setEffortWaitForTests(3_000);
    }
  }, 60_000);

  it("opens a fresh session after a wait when the agent lists less than it is known to have", async () => {
    const { setCatalogRetryForTests, setEffortWaitForTests } = await import("../../../../src/kernel/agent/acp/acp.ts");
    const { saveProbe } = await import("../../../../src/loops/improve/probe.ts");
    const { testApp } = await import("../../../helpers.ts");
    const app = await testApp();
    // What the backend listed when it was last probed: m2 with its levels.
    await saveProbe(app, "fake", { at: new Date().toISOString(), agent: "fake-agent 1", models: ["m1", "m2", "m3"], efforts: ["low", "medium", "high", "xhigh"], effortsByModel: { m1: [], m2: ["low", "medium", "high"], m3: ["low", "xhigh"] } });
    setEffortWaitForTests(200);
    const before = setCatalogRetryForTests({ named: [800, 800, 800, 800, 800], other: [300] });
    const named = { app, cwd: process.cwd(), prompt: "hi", strictSelection: { model: true, effort: true } };
    const statusOf = (events: AgentEvent[]) => events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
    try {
      // Cut down for a while (no level; then no m2 at all), whole again later: the run waits and goes through.
      for (const what of ["effort", "model"]) {
        const events: AgentEvent[] = [];
        const r = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_CUT: what, FAKE_CUT_UNTIL: String(Date.now() + 2200) }, 8000), model: "m2", effort: "high" }, named, (e) => events.push(e));
        expect(r.text).toContain('"turn":1');
        const status = statusOf(events);
        expect(status.some((t) => new RegExp(`指定的${what === "effort" ? "思考强度 high" : "模型 m2"} 这次不可用.*秒后重开会话再试`).test(t))).toBe(true);
        expect(status.some((t) => /不支持设置|用它的默认/.test(t))).toBe(false);
      }
      // An automatic review with an eligible alternative switches before waiting on this short catalog.
      const quick: AgentEvent[] = [];
      const problem = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_CUT: "effort", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, 8000), model: "m2", effort: "high" },
        { ...named, codeReview: true, reviewFallback: true }, e => quick.push(e)).catch(e => e);
      expect(problem).toMatchObject({ kind: "unavailable", unavailableSelection: true, model: "m2" });
      expect(isRetryableAgentError(problem)).toBe(true);
      expect(statusOf(quick).some(text => text.includes("秒后重开"))).toBe(false);
      expect(statusOf(quick).some(text => text.includes("直接尝试已配置的候选"))).toBe(true);
      // Never whole again: a named run fails saying so. It is not moved to another backend for this (the owner named this one).
      const err = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, 8000), model: "m2", effort: "high" }, { ...named }, () => {}).catch((e) => e);
      expect(String((err as Error).message)).toMatch(/指定的思考强度 high 这次不可用：.*上次检测时有它，这次没有列出思考强度/);
      expect(isRetryableAgentError(err)).toBe(false);
      // Not named: after its tries it goes on with the agent's defaults, as before.
      const loose: AgentEvent[] = [];
      const r = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, 8000), model: "m2", effort: "high" }, { app, cwd: process.cwd(), prompt: "hi" }, (e) => loose.push(e));
      expect(r.text).toContain('"turn":1');
      expect(statusOf(loose).some((t) => /不支持设置 effort，使用其默认值/.test(t))).toBe(true);
      // A model the probe knows to have no levels (m1): a required level is dropped, not a failure.
      const none: AgentEvent[] = [];
      const plain = await runAcp({ ...fake({ FAKE_TRAE: "1" }, 8000), model: "m1", effort: "high" }, { ...named }, (e) => none.push(e));
      expect(plain.text).toContain('"turn":1');
      expect(statusOf(none).some((t) => /没有思考强度设置，不用 high，按它的默认/.test(t))).toBe(true);
      expect(statusOf(none).some((t) => /等它加载完再取|不支持设置/.test(t))).toBe(false);
      // A level this backend never had is still refused at once (nothing known says it should be there).
      const never = await runAcp({ ...fake({ FAKE_TRAE: "1" }, 8000), model: "m2", effort: "ultra" }, { ...named }, () => {}).catch((e) => e);
      expect(String((never as Error).message)).toMatch(/指定 effort=ultra 不可用/);
      expect(isRetryableAgentError(never)).toBe(false);
    } finally {
      setCatalogRetryForTests(before);
      setEffortWaitForTests(3_000);
      await app.events.emit("close");
      app.db.close();
    }
  }, 90_000);

  it("设置里定的强度模型没有时换成最近的一档，人点名的照旧报错；后端根本不让设时按它的默认", async () => {
    const { saveProbe } = await import("../../../../src/loops/improve/probe.ts");
    const app = await testApp();
    const waits = setCatalogRetryForTests({ named: [], other: [] });
    setEffortWaitForTests(50);
    const status = (events: AgentEvent[]) => events.filter(e => e.type === "status").map(e => (e as { text: string }).text);
    try {
      const turn = async (env: Record<string, string>, effort: string, level: true | "near") => {
        const events: AgentEvent[] = [];
        await runAcp({ ...fake(env, 8000), model: "m2", effort }, { app, cwd: process.cwd(), prompt: "hi", strictSelection: { model: true, effort: level } }, e => events.push(e));
        return status(events);
      };
      // 会话列出了强度、没有这一档：没检测过也一样。
      expect((await turn({ FAKE_TRAE: "1" }, "minimal", "near")).join("\n")).toMatch(/没有思考强度 minimal，改用 low/);
      await expect(turn({ FAKE_TRAE: "1" }, "minimal", true)).rejects.toThrow(/指定 effort=minimal 不可用/);
      // 检测过这个模型只有 high，会话里没列：启动时就按 high。
      await saveProbe(app, "fake", { at: new Date().toISOString(), agent: "fake", models: ["m2"], efforts: ["high"] });
      const launched = { FAKE_TRAE: "1", FAKE_LAUNCHED: "m2:high", FAKE_CUT_UNTIL: String(Date.now() + 600_000) };
      expect(await turn(launched, "medium", "near")).toEqual(expect.arrayContaining([
        expect.stringMatching(/没有思考强度 medium，改用 high/), "思考强度 high 已在启动时指定（后端这次没有列出思考强度）"]));
      await expect(turn(launched, "medium", true)).rejects.toThrow(/不支持设置 effort，无法使用指定值 medium/);
      // 没检测过，会话也一直没有这项设置。
      await run(app.db, "delete from kv where key like 'probe:%'");
      expect((await turn({ FAKE_TRAE: "1", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, "high", "near")).join("\n")).toMatch(/不支持设置 effort，使用其默认值/);
    } finally {
      setCatalogRetryForTests(waits);
      setEffortWaitForTests(3_000);
      await app.events.emit("close");
      app.db.close();
    }
  }, 60_000);

  it("starts the backend on the named model and level where its catalog entry says how, and takes a session already on the level", async () => {
    const { launchConfigEnv } = await import("../../../../src/kernel/agent/backends/catalog.ts");
    const codex = { id: "codex", command: "codex-acp", env: {} as Record<string, string> };
    expect(JSON.parse(launchConfigEnv(codex, { model: "m2", effort: "high" }).CODEX_CONFIG)).toEqual({ model: "m2", model_reasoning_effort: "high" });
    expect(launchConfigEnv(codex, { model: "m2", effort: null })).toEqual({ CODEX_CONFIG: '{"model":"m2"}' });
    expect(launchConfigEnv(codex, {})).toEqual({});
    // What the profile already puts there stays, and wins.
    const own = { ...codex, env: { CODEX_CONFIG: '{"hooks":{"a":1},"model":"mine"}' } };
    expect(JSON.parse(launchConfigEnv(own, { model: "m2", effort: "high" }).CODEX_CONFIG)).toEqual({ hooks: { a: 1 }, model: "mine", model_reasoning_effort: "high" });
    expect(launchConfigEnv({ ...codex, env: { CODEX_CONFIG: "not json" } }, { model: "m2" })).toEqual({});
    // A profile made from the entry under another id, and a backend with no such setting.
    expect(Object.keys(launchConfigEnv({ id: "codex-work", source: "codex", command: "x", env: {} }, { model: "m2" }))).toEqual(["CODEX_CONFIG"]);
    expect(launchConfigEnv({ id: "fake", command: process.execPath, env: {} }, { model: "m2", effort: "high" })).toEqual({});

    // The agent lists no levels (its catalog does not know the model) but the session says it is on m2[high]: taken, at once.
    const events: AgentEvent[] = [];
    const started = Date.now();
    const r = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_LAUNCHED: "m2:high", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, 8000), model: "m2", effort: "high" },
      { cwd: process.cwd(), prompt: "hi", strictSelection: { model: true, effort: true } }, (e) => events.push(e));
    expect(r.text).toContain('"turn":1');
    const status = events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
    expect(status).toContain("思考强度 high 已在启动时指定（后端这次没有列出思考强度）");
    expect(status.some((t) => /等它加载完再取|不支持设置/.test(t))).toBe(false);
    expect(Date.now() - started).toBeLessThan(8_000);
    // On another level than the one named: not taken.
    const err = await runAcp({ ...fake({ FAKE_TRAE: "1", FAKE_LAUNCHED: "m2:low", FAKE_CUT_UNTIL: String(Date.now() + 600_000) }, 8000), model: "m2", effort: "high" },
      { cwd: process.cwd(), prompt: "hi", strictSelection: { model: true, effort: true } }, () => {}).catch((e) => e);
    expect(String((err as Error).message)).toMatch(/不支持设置 effort，无法使用指定值 high/);
  }, 60_000);

  it("does not start a closed watchdog again on later activity", async () => {
    const { idleWatchdog } = await import("../../../../src/kernel/agent/host/spawn.ts");
    let fired = 0;
    const w = idleWatchdog(50, () => fired++);
    w.close();
    w.touch();
    await new Promise((r) => setTimeout(r, 150));
    expect(fired).toBe(0);
    const live = idleWatchdog(50, () => fired++);
    live.touch();
    await new Promise((r) => setTimeout(r, 150));
    expect(fired).toBe(1);
  });

  it("fails a turn the agent ended as cancelled without omem asking, instead of answering with what it said so far", async () => {
    const err = await runAcp(fake({ FAKE_STALL: "cancelled" }, 4000), { cwd: process.cwd(), prompt: "hi" }, () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toMatch(/没做完就结束了这一轮/);
  }, 60_000);

  it("moves a saved profile still on an earlier default command line to the current one", async () => {
    const { upgradeProfileArgs } = await import("../../../../src/kernel/agent/backends/catalog.ts");
    const old = agentProfileSchema.parse({ id: "traex", transport: "acp", command: "traex", args: ["acp", "serve"] });
    expect(upgradeProfileArgs(old).args).toEqual(["acp", "serve", "-c", "features.headless_queue_status=true"]);
    const own = { ...old, args: ["acp", "serve", "-p", "work"] };
    expect(upgradeProfileArgs(own).args).toEqual(own.args);
  });
});
