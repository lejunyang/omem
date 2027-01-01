import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../src/core/app.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { addRunEvent, createRun, getRun, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, ensureConversation } from "../../../src/kernel/agent/session/threads.ts";
import { collectCase, loadFrozen } from "../../../src/loops/improve/evals/cases.ts";
import { compareConfigs, getEval, startEval, parseConfig, resolveConfigs } from "../../../src/loops/improve/evals/run.ts";
import { EvalPair, EvalSlots, latestUsage } from "../../../src/loops/improve/evals/pairing.ts";
import { recordTool } from "../../../src/loops/improve/evals/tape.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { addSourceNote } from "../../../src/context/sources/intake/attention.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { testApp } from "../../helpers.ts";

vi.mock("../../../src/core/git.ts", async original => ({ ...await original<typeof import("../../../src/core/git.ts")>(), ensureLibraryRepo: () => {}, commitLibrary: () => null }));

it("counts scouts in the four-call ceiling and cancels queued calls without leaking slots", async () => {
  const slots = new EvalSlots(4);
  let active = 0, peak = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const work = Array.from({ length: 8 }, () => slots.run(new AbortController().signal, async () => {
    active++; peak = Math.max(peak, active); await hold; active--;
  }));
  const abort = new AbortController();
  const queued = slots.run(abort.signal, async () => { throw new Error("should not run"); });
  const rejected = expect(queued).rejects.toThrow();
  abort.abort(new Error("budget reached"));
  await rejected;
  release(); await Promise.all(work);
  expect(peak).toBe(4); expect(slots.active).toBe(0);
});

it("only accepts references read through this arm's view, bounds notes and records delivery and adoption", () => {
  const pair = new EvalPair(1);
  expect(pair.tool("pair_note", { ref: "src:outside", why: "x" })?.isError).toBe(true);
  pair.read("read_source", { source: "outside" }, { text: "not allowed", isError: true }, true);
  expect(pair.tool("pair_note", { ref: "src:outside", why: "x" })?.isError).toBe(true);
  pair.read("read_source", { source: "s1" }, { text: "引用格式：[出处](src:s1#L1-L1)\n原文", isError: false }, true);
  expect(pair.tool("pair_note", { ref: "src:s1#L1", why: "相关" })?.isError).toBe(false);
  expect(pair.deliver()).toBe(""); // wait until the scout finishes
  pair.read("read_source", { source: "s2" }, { text: "引用格式：[出处](src:s2#L1-L1)\n原文", isError: false }, true);
  expect(pair.tool("pair_note", { ref: "src:s2", why: "相关" })?.isError).toBe(true);
  pair.closed = true;
  expect(pair.deliver()).toContain("Pair 查到");
  pair.read("read_source", { source: "s1" }, { text: "引用格式：[出处](src:s1#L1-L1)\n原文", isError: false }, false);
  pair.cite("[出处](src:s1#L1-L2)");
  expect(pair.notes[0]).toMatchObject({ beforeAnswer: true, opened: true, cited: true });
  expect(pair.deliver()).toBe("");
});

it("Pair 按回答里的 Wiki 地址核对提醒，不把代码示例或相对路径当引用", () => {
  const pair = new EvalPair(1);
  pair.read("read_page", {}, { text: "页面 项目甲/退货/流程 ·guide", isError: false }, true);
  pair.tool("pair_note", { ref: "page:项目甲/退货/流程", why: "相关" });
  pair.closed = true;
  pair.deliver();
  pair.cite("[流程](omem://spaces/项目甲/wiki/退货/流程.md#包装) [[说明]] [相对](./猜测.md) `[[示例]]`");
  expect([...pair.cited]).toEqual(["page:项目甲/退货/流程", "page:personal/说明"]);
  expect(pair.notes[0].cited).toBe(true);
});

it("records long-annotated source reads for scout notes and worker deduplication", async () => {
  const app = await testApp();
  try {
    const uri = "annotated-plan.md";
    const id = (await upsertSource(app, { spaceId: "personal", uri, title: "项目 A 约定", kind: "doc", text: "第一条\n第二条\n第三条\n第四条" })).id;
    for (let line = 1; line <= 4; line++) await addSourceNote(app, { sourceId: id, lineStart: line, lineEnd: line, kind: "key", note: "标注内容".repeat(120), by: "owner" });
    const context = (pair: EvalPair, scout: boolean): ToolContext => ({
      app, runId: null, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", userId: "owner",
      view: { asOf: new Date().toISOString(), evalTools: { result: (name, args, out) => pair.read(name, args, out, scout) } },
    });
    const pair = new EvalPair(4);
    const read = await callTool(context(pair, true), "read_source", { source: uri });
    expect(read.isError).toBe(false);
    expect(read.text.indexOf("\n引用格式：")).toBeGreaterThan(1600);
    expect(pair.tool("pair_note", { ref: `src:${id}#L1-L4`, why: "相关" })).toMatchObject({ isError: false });
    expect(pair.notes).toHaveLength(1);

    const seen = new EvalPair(4);
    await callTool(context(seen, false), "read_source", { source: uri });
    await callTool(context(seen, true), "read_source", { source: id });
    expect(seen.tool("pair_note", { ref: `src:${id}`, why: "相关" })).toEqual({ text: "干活的已经看过。", isError: false });
    expect(seen.notes).toEqual([]);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

describe("evaluation scouts over fake ACP", () => {
  let app: App, server: FastifyInstance, caseId: string, source: string;
  let planFile: string;
  beforeAll(async () => {
    app = await testApp(); planFile = join(app.home, "pair-plan.json");
    writeFileSync(planFile, "{}");
    const fake = { transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 60_000, env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN_FILE: planFile, FAKE_EVAL_USAGE: "1" } };
    app.config.agents.profiles = [{ id: "fake", ...fake }, { id: "fake-scout", ...fake }];
    app.config.agents.default = "fake";
    app.config.agents.roles["eval-judge"] = "fake";
    app.config.agents.roles["pair-scout"] = "fake";
    server = await startServer(app, { port: 0, quiet: true });
    // 与后端一样每轮报本轮用量，由 addRunEvent 合入运行累计。
    app.events.on("event", async event => {
      if (event.type !== "run-event" || event.event.type !== "usage") return;
      const data = event.event.data as { used?: number; input?: number };
      if ((data.used !== 30 && data.used !== 50) || data.input !== undefined) return;
      const scout = data.used === 30;
      await addRunEvent(app, event.runId, "tokens", { input: scout ? 20 : 100, output: scout ? 5 : 10, cached: scout ? 4 : 10 });
    });
    await startWorker(app);
    const old = new Date(Date.now() - 3600_000).toISOString();
    source = (await upsertSource(app, { spaceId: "personal", uri: "pair-plan.md", title: "项目 A 约定", kind: "doc", text: "按新做法处理。" })).id;
    await run(app.db, "update sources set captured_at=?,updated_at=? where id=?", old, old, source);
    const conv = await ensureConversation(app, { spaceId: "personal" });
    const msg = await addMessage(app, conv, "user", "项目 A 应该怎么处理", null);
    await run(app.db, "update messages set created_at=? where id=?", old, msg);
    const asked = await dbTurn(async () => {
      const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "项目 A", input: { conversationId: conv, messageIds: [msg] } });
      await run(app.db, "update runs set status='done',created_at=?,output=? where id=?", old, JSON.stringify({ answer: "旧做法" }), asked.id);
      return asked;
    });
    caseId = (await collectCase(app, asked.id, { userId: "owner", by: "owner", rubric: ["按新做法处理"] })).id;
  });
  afterAll(async () => {
    stopWorker(); await server?.close(); app?.db.close();
    await new Promise(r => setTimeout(r, 500));
    rmSync(app.home, { recursive: true, force: true });
  });
  const evaluate = async (pair: object) => {
    writeFileSync(planFile, JSON.stringify({ pair: { read: source, ...pair } }));
    rmSync(`${planFile}.answers`, { force: true });
    const started = await startEval(app, { userId: "owner", caseIds: [caseId], configs: [{ label: "关闭", pairing: { mode: "off" } }, { label: "帮查", pairing: { mode: "scout" } }] });
    const done = await waitForRun(app, started.runId);
    expect(done.error).toBeNull();
    return getEval(app, started.id, "owner");
  };
  it("scores the final revised answer, compares off/scout, and never writes live notes", async () => {
    // The scout notes after both arms answered: the run's first search starts the search process and can outlast a fixed delay.
    const e = await evaluate({ afterAnswers: 2 });
    expect(e.rows[0].results.A).toMatchObject({ status: "done", score: 0.5 });
    const b = e.rows[0].results.B;
    expect(b).toMatchObject({ status: "done", score: 1, pairing: [{ status: "done", revised: true, changed: true, notes: [{ delivered: true, beforeAnswer: false, cited: true }] }] });
    expect(b.answer).toContain("新做法");
    expect(b.pairing?.[0].usage).toEqual({ input: 20, output: 5, cached: 4, reported: 1, missing: 0 });
    expect((await latestUsage(app, b.runId!)).usage).toMatchObject({ input: 200, output: 20, cached: 20 });
    expect(b.usage).toEqual({ input: 220, output: 25, cached: 24, reported: 3, missing: 0 });
    expect(e.summary?.configs[1]).toMatchObject({ usage: b.usage, pairing: { notes: 1, beforeAnswer: 0, cited: 1, adopted: 1, changed: 1, usage: b.pairing?.[0].usage } });
    expect((await compareConfigs(app, e.id, "A", "B", "owner")).tally.b).toBe(1);
    expect((await one<{ n: number }>(app.db, "select count(*) n from pair_notes"))!.n).toBe(0);
    expect(await one(app.db, "select id from runs where parent_id=? and kind='pair-scout'", b.runId)).toBeTruthy();
  }, 60_000);
  it("delivers completed scout notes before the answer through a tool result", async () => {
    const e = await evaluate({ workerDelay: 2000 });
    expect(e.rows[0].results.B).toMatchObject({ score: 1, pairing: [{ revised: false, notes: [{ beforeAnswer: true, cited: true }] }] });
  }, 60_000);
  it("keeps an unrecorded scout read_profile miss out of the worker and evaluation result", async () => {
    expect(loadFrozen(app, caseId).tape.some(e => e.name === "read_profile")).toBe(false);
    const e = await evaluate({ calls: [{ tool: "read_profile", args: { subject: "person:people/小王" } }] });
    const b = e.rows[0].results.B;
    expect(b).toMatchObject({ status: "done", score: 1, misses: [], pairing: [{ status: "done" }] });
    expect(e.rows[0].results.A.misses).toEqual([]);
    expect(e.summary?.configs[1].misses).toBe(0);
    expect((await getRun(app, b.runId!)).output).toMatchObject({ misses: 0 });
    const events = (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='tool-call' order by seq desc limit 30", b.pairing![0].runId)).map(e => JSON.parse(e.data));
    expect(events).toContainEqual(expect.objectContaining({ name: "read_profile", phase: "end", ok: false }));
  }, 60_000);
  it("keeps recorded answers and frozen-use accounting independent for the scout and worker", async () => {
    const old = new Date(Date.now() - 3600_000).toISOString();
    const uri = "frozen-pair-plan.md";
    const frozen = (await upsertSource(app, { spaceId: "personal", uri, title: "项目 A 冻结约定", kind: "doc", text: "按新做法处理。" })).id;
    await run(app.db, "update sources set captured_at=?,updated_at=? where id=?", old, old, frozen);
    const conv = await ensureConversation(app, { spaceId: "personal" });
    const msg = await addMessage(app, conv, "user", "项目 A 应该怎么处理", null);
    await run(app.db, "update messages set created_at=? where id=?", old, msg);
    const asked = await dbTurn(async () => {
      const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "项目 A", input: { conversationId: conv, messageIds: [msg] } });
      await run(app.db, "update runs set status='done',created_at=?,output=? where id=?", old, JSON.stringify({ answer: "旧做法" }), asked.id);
      return asked;
    });
    recordTool(app, asked.id, "read_source", { source: frozen }, { text: "按新做法处理。", isError: false }, 1, false);
    const profile = { tool: "read_profile", args: { subject: "person:people/小王" } };
    for (const text of ["第一次画像", "第二次画像"]) recordTool(app, asked.id, profile.tool, profile.args, { text, isError: false }, 1, false);
    const c = await collectCase(app, asked.id, { userId: "owner", by: "owner", rubric: ["按新做法处理"] });
    await upsertSource(app, { spaceId: "personal", uri, title: "项目 A 冻结约定", kind: "doc", text: "提问之后改过的内容。" });
    expect(await loadFrozen(app, c.id).pack.sourceStanding(app, frozen)).toBe("frozen");
    writeFileSync(planFile, JSON.stringify({ calls: [profile], pair: { read: frozen, calls: [profile], workerDelay: 2000 } }));
    const started = await startEval(app, { userId: "owner", caseIds: [c.id], configs: [{ label: "帮查", pairing: { mode: "scout" } }] });
    expect((await waitForRun(app, started.runId)).error).toBeNull();
    const b = (await getEval(app, started.id, "owner")).rows[0].results.A;
    expect(b).toMatchObject({ status: "done", score: 1, misses: [], frozenUsed: [], pairing: [{ status: "done", revised: false, notes: [{ beforeAnswer: true, cited: true }] }] });
    expect(b.answer).toContain("read_profile=第一次画像");
    expect(b.answer).not.toContain("第二次画像");
    expect((await getRun(app, b.runId!)).output).toMatchObject({ frozenUsed: [] });
  }, 60_000);
  it("still scores the original answer when the scout fails", async () => {
    const e = await evaluate({ fail: true });
    expect(e.rows[0].results.B).toMatchObject({ status: "done", score: 0.5, pairing: [{ status: "failed", notes: [], revised: false }] });
  }, 60_000);
  it("keeps every default result field identical to an explicit off configuration", async () => {
    writeFileSync(planFile, "{}");
    const started = await startEval(app, { userId: "owner", caseIds: [caseId], configs: [{ label: "默认" }, { label: "关闭", pairing: { mode: "off" } }] });
    await waitForRun(app, started.runId);
    const e = await getEval(app, started.id, "owner");
    const { runId: _a, ms: _b, config: _c, ...plain } = e.rows[0].results.A;
    const { runId: _d, ms: _e, config: _f, usage: _g, ...off } = e.rows[0].results.B;
    expect(plain).toEqual(off);
    expect(Object.keys(e.rows[0].results.A)).not.toContain("pairing");
    expect(Object.keys(e.rows[0].results.A)).not.toContain("usage");
    expect(e.summary?.configs[0]).not.toHaveProperty("pairing");
    expect(e.summary?.configs[0]).not.toHaveProperty("usage");
  }, 60_000);
  it("parses pairing in either field order and rejects unsupported modes and unavailable AIs", async () => {
    expect(parseConfig("pairing=scout;pair-ai=fake,m1,low")).toEqual(parseConfig("pair-ai=fake,m1,low;pairing=scout"));
    expect(parseConfig("pairing=off")).toEqual({ label: "", pairing: { mode: "off" } });
    expect(() => parseConfig("pairing=check")).toThrow(/off 或 scout/);
    expect(() => parseConfig("pairing=off;pair-ai=fake")).toThrow(/只用于/);
    await expect(() => resolveConfigs(app, [{ label: "", pairing: { mode: "scout", ai: { profile: "missing" } } }], "owner")).rejects.toThrow(/没有这个帮查后端/);
    const rejected = await server.inject({ method: "POST", url: "/api/evals/runs", payload: { caseIds: [caseId], configs: [{ pairing: { mode: "check" } }] } });
    expect(rejected.statusCode).toBe(400);
  });
  it("accepts the pairing API field and uses the scout AI override", async () => {
    writeFileSync(planFile, JSON.stringify({ pair: { read: source, delay: 1500 } }));
    const response = await server.inject({ method: "POST", url: "/api/evals/runs", payload: { caseIds: [caseId], configs: [{ label: "", pairing: { mode: "scout", ai: { profile: "fake-scout" } } }] } });
    expect(response.statusCode).toBe(200);
    const started = response.json();
    await waitForRun(app, started.runId);
    const e = await getEval(app, started.id, "owner");
    const scout = e.rows[0].results.A.pairing![0];
    expect((await one<{ profile_id: string }>(app.db, "select profile_id from runs where id=?", scout.runId))?.profile_id).toBe("fake-scout");
    expect(e.configDetails[0].pairing).toEqual({ mode: "scout", ai: { profile: "fake-scout" } });
  }, 60_000);
  it("uses the same historical cutoff for the scout and worker", async () => {
    const later = (await upsertSource(app, { spaceId: "personal", uri: "later.md", title: "后来的约定", kind: "doc", text: "提问之后才有。" })).id;
    const e = await evaluate({ read: later });
    expect(e.rows[0].results.B).toMatchObject({ status: "done", score: 0.5, pairing: [{ status: "failed", notes: [] }] });
  }, 60_000);
  it("starts only one scout for a multi-turn case and keeps the arm's own preceding answer", async () => {
    const conv = await ensureConversation(app, { spaceId: "personal" });
    const ids: string[] = [];
    for (const [i, question] of ["项目 A 应该怎么处理", "再核对一次项目 A 的处理方式"].entries()) {
      const at = new Date(Date.now() - (60 - i * 2) * 60_000).toISOString();
      const msg = await addMessage(app, conv, "user", question, null);
      await run(app.db, "update messages set created_at=? where id=?", at, msg);
      await dbTurn(async () => {
        const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: question, input: { conversationId: conv, messageIds: [msg] } });
        await run(app.db, "update runs set status='done',created_at=?,output=? where id=?", at, JSON.stringify({ answer: "旧做法" }), r.id);
        ids.push(r.id);
      });
    }
    const c = await collectCase(app, ids[0], { userId: "owner", by: "owner", scope: "session", rubric: ["按新做法处理"] });
    writeFileSync(planFile, JSON.stringify({ pair: { read: source, delay: 1500 } }));
    const started = await startEval(app, { userId: "owner", caseIds: [c.id], configs: [{ label: "", pairing: { mode: "scout" } }] });
    await waitForRun(app, started.runId);
    const e = await getEval(app, started.id, "owner");
    expect(e.rows[0].results.A).toMatchObject({ turns: 2 });
    expect(e.rows[0].results.A.pairing).toHaveLength(1);
    expect(e.summary?.configs[0].pairing?.runs).toBe(1);
  }, 60_000);
  it("counts missing complete usage separately from zero consumption", async () => {
    const r = await createRun(app, { userId: "owner", kind: "eval-arm", title: "缺报" });
    await addRunEvent(app, r.id, "usage", { used: 51, size: 1000 });
    expect((await latestUsage(app, r.id)).usage).toEqual({ input: 0, output: 0, cached: null, reported: 0, missing: 1 });
    await addRunEvent(app, r.id, "usage", { input: 0, output: 0, cached: 0 });
    expect((await latestUsage(app, r.id)).usage).toEqual({ input: 0, output: 0, cached: 0, reported: 1, missing: 0 });
    await run(app.db, "update runs set status='done' where id=?", r.id);
  });
  it("totals missing usage for the worker, scout and late revision", async () => {
    const env = app.config.agents.profiles[0].env!;
    const usageFlag = env.FAKE_EVAL_USAGE;
    env.FAKE_EVAL_USAGE = "";
    try {
      const e = await evaluate({ delay: 1500 });
      const b = e.rows[0].results.B;
      expect(b.pairing?.[0]).toMatchObject({ revised: true, usage: { reported: 0, missing: 1 } });
      expect(b.usage).toEqual({ input: 0, output: 0, cached: null, reported: 0, missing: 3 });
      expect(e.summary?.configs[1].usage).toEqual(b.usage);
    } finally { env.FAKE_EVAL_USAGE = usageFlag; }
  }, 60_000);
  it("gives the third scout a full budget after waiting for a slot among four configurations", async () => {
    const budget = app.config.pairing.scout.budgetSeconds;
    app.config.pairing.scout.budgetSeconds = 2;
    let active = 0, peak = 0;
    const starts: number[] = [];
    const mock = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      const result = (text: string) => ({ text, stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } });
      if (input.role === "eval-judge") return result(JSON.stringify(input.task.includes("# 要判的回答")
        ? { points: [{ id: 1, verdict: "partial", reason: "旧做法" }], note: "" } : { better: "平", reason: "回答相同" }));
      const scout = input.role === "pair-scout";
      if (scout) starts.push(Date.now());
      active++; peak = Math.max(peak, active);
      try {
        const signal = input.signal!;
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, scout ? 1500 : 4500);
          const abort = () => { clearTimeout(timer); reject(signal.reason); };
          signal.addEventListener("abort", abort, { once: true });
        });
        return result(scout ? "帮查完成" : "旧做法");
      } finally { active--; }
    });
    try {
      const started = await startEval(app, { userId: "owner", caseIds: [caseId], configs: [
        { label: "帮查一", pairing: { mode: "scout", ai: { profile: "fake" } } },
        { label: "帮查二", pairing: { mode: "scout", ai: { profile: "fake" } } },
        { label: "帮查三", pairing: { mode: "scout", ai: { profile: "fake" } } },
        { label: "关闭", pairing: { mode: "off" } },
      ] });
      expect((await waitForRun(app, started.runId)).error).toBeNull();
      const e = await getEval(app, started.id, "owner");
      expect(starts).toHaveLength(3);
      expect(starts[2] - starts[0]).toBeGreaterThanOrEqual(1400);
      for (const key of ["A", "B", "C"]) expect(e.rows[0].results[key]).toMatchObject({ status: "done", score: 0.5, pairing: [{ status: "done", notes: [] }] });
      expect(e.rows[0].results.C.pairing![0].ms).toBeGreaterThan(2000);
      expect(peak).toBe(4);
      expect(active).toBe(0);
    } finally { mock.mockRestore(); app.config.pairing.scout.budgetSeconds = budget; }
  }, 60_000);
  it("enforces the scout time budget and still scores", async () => {
    const budget = app.config.pairing.scout.budgetSeconds;
    app.config.pairing.scout.budgetSeconds = 0.05;
    try {
      const e = await evaluate({ delay: 2000 });
      expect(e.rows[0].results.B).toMatchObject({ status: "done", score: 0.5, pairing: [{ status: "timeout", notes: [], revised: false }] });
    } finally { app.config.pairing.scout.budgetSeconds = budget; }
  }, 60_000);
});
