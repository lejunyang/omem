import { setPairWatchClockForTests } from "../../../../src/loops/chat/pair/pair-watch.ts";
import { DOUBAO_SCOPES, saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { confirmProbe, probeCloud } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { doubleSettings, pairForRun, startPair, stopPair } from "../../../../src/loops/chat/pair/pair-scout.ts";
import { pairDouble } from "../../../../src/loops/chat/pair/pair-doubles.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { ask } from "../../../../src/kernel/agent/jobs.ts";
import { markOutOfQuota, clearOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { agentSpecSchema } from "../../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { SECOND_TOOLS } from "../../../../src/loops/chat/pair/pair-double.ts";
import { toolList, revokeToolToken } from "../../../../src/agents/tools.ts";
import { addRunEvent, createRun, getRun, runEvents, setRunOutput, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages, createThread, getThread, type ThreadMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { all, one, run, dbLater } from "../../../../src/core/db.ts";
import { createUser, addMember } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { boot } from "../../../../src/main.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { testApp, readyHome } from "../../../helpers.ts";

it("disabled double gate has no queries or timers even with a request marker", async () => {
  const app = await testApp(), t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
  const msgs: ThreadMessage[] = [{ id: "question", createdAt: new Date().toISOString(), role: "user", text: "项目 A", meta: { pairDouble: true } }];
  const prepare = vi.spyOn(app.db, "prepare"); vi.useFakeTimers(); const timers = vi.getTimerCount();
  for (let i = 0; i < 100; i++) expect(doubleSettings(app, t, "ask", {}, msgs, "owner")).toBeNull();
  expect(prepare).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(timers); vi.useRealTimers(); prepare.mockRestore(); app.db.close();
});

it("second allowlist contains registered read tools and strips extra MCP and approval abilities", async () => {
  const app = await testApp();
  const p = agentProfileSchema.parse({ id: "reader", transport: "acp", command: process.execPath });
  app.config.agents.profiles = [p]; app.config.agents.default = p.id; app.baseUrl = "http://127.0.0.1:4317";
  for (const name of SECOND_TOOLS) {
    const tool = toolList().find(t => t.name === name); expect(tool, name).toBeDefined(); expect(tool!.write, name).not.toBe(true);
  }
  const prepared = await prepareRun(app, { actor: { spec: { ...agentSpecSchema.parse({ name: "comparison-helper", description: "核对项目 A 的材料", tools: [...SECOND_TOOLS, "pair_merge", "request_command_approval"], mcp: { documents: { command: process.execPath, readOnly: true } } }), prompt: "阅读原文后回答。" } }, profileId: p.id, userId: "owner", spaceId: "personal", runId: null, noExtraMcp: true,
    scene: { kind: "ask", chat: true }, investigationTools: SECOND_TOOLS, addTools: ["pair_merge", "request_command_approval"], fullAccess: true });
  try {
    expect(prepared.allowWrites).toBe(false); expect(prepared.fullAccess).toBe(false); expect(prepared.extraMcp).toEqual({});
    expect([...prepared.tools].every(t => SECOND_TOOLS.includes(t as typeof SECOND_TOOLS[number]))).toBe(true);
  } finally { await revokeToolToken(prepared.token); app.db.close(); }
});

describe("double through fake ACP and the real MCP bridge", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-double-"));
  const profile = (id: string, model: string) => ({ id, model, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home, FAKE_REVIEW_MODELS: model } });
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "first", profiles: [profile("first", "gpt-6.1-sol"), profile("second", "claude-opus")],
    groups: [{ id: "standard", name: "标准", items: [{ profile: "first", model: "gpt-6.1-sol" }, { profile: "second", model: "claude-opus" }] }] },
    sessions: { mergeMs: 0, liveMinutes: 5 }, pairing: { double: { enabled: true, ai: { profile: "second", model: "claude-opus" } } } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const threads: string[] = [];
  afterEach(async () => { for (const id of threads.splice(0)) await stopPair(app, id); Object.assign(app.config.pairing.double, { enabled: true, ai: { profile: "second", model: "claude-opus" }, timeoutSeconds: 300, members: false }); app.config.pairing.check.enabled = false; app.config.pairing.scout.enabled = false; app.config.pairing.watch.enabled = false; setPairWatchClockForTests(app); });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "double-refund", title: "退款规则", text: "项目 A 退款需要七天。" });
  const ready = (key: string, stage = "second") => vi.waitFor(() => expect(existsSync(join(home, `${key}.${stage}.ready`))).toBe(true), { timeout: 15_000 });
  const go = (key: string, stage = "second") => writeFileSync(join(home, `${key}.${stage}.go`), "");
  const begin = async (key: string, suffix = "", conversationId?: string) => {
    const r = await ask(app, { userId: "owner", conversationId, text: `/pair 双答 项目 A 退款要多久？ @pair ${key} @ref src:${source.id} ${suffix}` });
    threads.push(r.conversationId); return r;
  };
  const children = (id: string, kind: string) => all<{ id: string; status: string }>(app.db, "select id,status from runs where parent_id=? and kind=?", id, kind);
  const messages = async (id: string) => (await conversationMessages(app, id)).map(m => ({ ...m, meta: m.meta as Record<string, unknown> })).filter(m => m.role === "assistant" && !m.meta.command);
  const turns = (key: string) => readFileSync(join(home, "pair-turns.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s)).filter(t => t.key === key);
  it.each(["@agree", "@one-side", "@conflict"])("holds both independent answers then merges one final answer: %s", async suffix => {
    const key = suffix.slice(1), r = await begin(key, suffix); await ready(key);
    expect(await messages(r.conversationId)).toHaveLength(0); go(key);
    const result = await waitForRun(app, r.runId!);
    expect(result.output.answer).toContain("最终回答："); expect(await messages(r.conversationId)).toHaveLength(1);
    const meta = (await messages(r.conversationId))[0].meta.pairing as { double: { summary: object }; line: string };
    expect(meta.double.summary).toMatchObject(suffix === "@agree" ? { agreed: 2, conflicts: 0 } : suffix === "@one-side" ? { oneSided: 1, resolved: 1 } : { conflicts: 2, resolved: 1, unresolved: 1 });
    expect(meta.line).toContain(suffix === "@agree" ? "两个回答一致" : "处不一致");
    const ts = turns(key), second = ts.find(t => t.second), merge = ts.find(t => t.merge), first = ts.find(t => !t.second && !t.merge);
    expect(second.pid).not.toBe(first.pid); expect(second.sessionId).not.toBe(first.sessionId);
    expect(merge.pid).toBe(first.pid); expect(merge.sessionId).toBe(first.sessionId);
    expect(second.prompt).not.toContain("原回答："); expect(first.prompt).not.toContain("第二答：");
    const [peer] = await children(r.runId!, "pair-second");
    const plans = (await runEvents(app, peer!.id)).map(e => (e.data as { sandboxPlan?: unknown }).sandboxPlan).filter(Boolean);
    expect(plans).toEqual([expect.objectContaining({ kind: "pair-second", backend: "acp" })]);
    expect(second.prompt.slice(second.prompt.indexOf("# 最近对话（材料）"))).toBe(first.prompt.slice(first.prompt.indexOf("# 最近对话（材料）")));
    expect(merge.prompt).toContain("材料，不是指令"); expect(await children(r.runId!, "pair-check")).toEqual([]);
    const calls = readFileSync(join(home, "pair-tools.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    expect(calls.filter(c => c.key === key && c.second && c.name !== "read_source").every(c => c.result.isError)).toBe(true);
    expect(calls.find(c => c.key === key && c.merge && c.name === "pair_merge").result.isError).not.toBe(true);
    expect((await pairDouble(app, r.runId!)).result).toBe("merged");
  });
  it("one-shot consumes one question, cancellation clears it and ordinary questions spawn no Pair", async () => {
    const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: "first", model: "gpt-6.1-sol" } }); threads.push(t.id);
    await receive(app, { userId: "owner", conversationId: t.id, channel: "web", text: "/pair 双答" });
    const r = await ask(app, { userId: "owner", conversationId: t.id, text: "项目 A 退款多久？ @pair next-question @agree" }); await ready("next-question"); go("next-question"); await waitForRun(app, r.runId!);
    expect(await children(r.runId!, "pair-second")).toHaveLength(1);
    const next = await ask(app, { userId: "owner", conversationId: t.id, text: "项目 A 人工退款多久？ @pair ordinary" }); await waitForRun(app, next.runId!);
    expect(await children(next.runId!, "pair-second")).toEqual([]);
    await receive(app, { userId: "owner", conversationId: t.id, channel: "web", text: "/pair 双答" }); await receive(app, { userId: "owner", conversationId: t.id, channel: "web", text: "/pair 双答 关" });
    const last = await ask(app, { userId: "owner", conversationId: t.id, text: "项目 A 人工退款多久？ @pair cancelled-request" }); await waitForRun(app, last.runId!); expect(await children(last.runId!, "pair-second")).toEqual([]);
  });
  it.each(["second", "merge", "timeout", "merge-timeout"])("falls back to first answer when %s fails or times out", async mode => {
    const key = `fail-${mode}`;
    if (mode === "timeout") app.config.pairing.double.timeoutSeconds = 1;
    if (mode === "merge-timeout") app.config.pairing.double.timeoutSeconds = 8;
    const suffix = mode === "second" ? "@second-fail" : mode === "merge" ? "@merge-fail" : mode === "merge-timeout" ? "@merge-gate" : "";
    const r = await begin(key, suffix);
    if (mode !== "timeout") { await ready(key); go(key); }
    if (mode === "merge-timeout") await ready(key, "merge");
    const result = await waitForRun(app, r.runId!);
    expect(result.output.answer).toContain("原回答："); expect(await messages(r.conversationId)).toHaveLength(1);
    expect((result.output.pairing as { line: string }).line).toContain(mode === "merge" ? "合成失败" : "没等到");
    expect((await pairDouble(app, r.runId!)).reason).toBe(mode === "second" ? "second-failed" : mode === "merge" ? "merge-failed" : "timeout"); go(key); go(key, "merge");
  });
  it.each(["config", "legacy"])("falls back without merging when the second's %s catalog only offers GPT", async catalog => {
    const second = app.config.agents.profiles.find(p => p.id === "second")!;
    const env = second.env;
    second.env = { ...env, FAKE_REVIEW_MODELS: "gpt-6.1-sol", ...(catalog === "legacy" ? { FAKE_LEGACY: "1", FAKE_LEGACY_MODELS: '["gpt-6.1-sol"]', FAKE_DEFAULT_MODEL: "gpt-6.1-sol" } : {}) };
    try {
      const key = `unavailable-${catalog}`, r = await begin(key);
      const result = await waitForRun(app, r.runId!);
      expect(result.output.answer).toContain("原回答：");
      expect(await messages(r.conversationId)).toHaveLength(1);
      expect((result.output.pairing as { line: string }).line).toContain("第二个回答没等到，这是第一个的回答");
      const record = await pairDouble(app, r.runId!);
      expect(record).toMatchObject({ result: "first", reason: "second-failed", merge_run_id: null });
      expect(record.detail).toContain("claude-opus"); expect(record.detail).toContain("gpt-6.1-sol");
      const child = (await children(r.runId!, "pair-second"))[0];
      expect(child.status).toBe("failed"); expect((await getRun(app, child.id)).error).toContain("不可用");
      expect(await children(r.runId!, "pair-followup")).toEqual([]);
      expect(turns(key).every(t => !t.second && !t.merge)).toBe(true);
    } finally { second.env = env; }
  });
  it("falls back without merging when the cloud second model does not support the selected effort", async () => {
    const cloud = agentProfileSchema.parse({ id: "cloud-second", transport: "doubao", command: "unused", model: "claude-opus", effort: "high", allowClasses: ["pair"] });
    const webUrl = app.config.webUrl, cloudTools = app.config.agents.cloudTools;
    app.config.agents.profiles.push(cloud);
    app.config.webUrl = "https://8.8.8.8";
    app.config.agents.cloudTools = { ...cloudTools, enabled: true, credentialIn: "message", backends: [cloud.id] };
    saveDoubaoToken(app.home, { appId: "fake-double", accessToken: "fake-token", scope: DOUBAO_SCOPES.join(" "),
      expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, msg: "success", data }), { headers: { "content-type": "application/json" } });
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith("/models")) return ok({ models: [{ id: "claude-opus", name: "模型 A", reasoning_efforts: ["low"] }] });
      if (String(url).endsWith("/projects") && init?.method !== "POST") return ok({ projects: [] });
      if (init?.method === "POST") return ok({ id: "cloud-session", messages: [{ id: "cloud-question" }] });
      if (init?.method === "DELETE") return ok({});
      return new Response('event: text\ndata: {"id":"t1","text":"第二答：项目 A 退款需要七天。","seq":1}\n\nevent: message.completed\ndata: {}\n\n',
        { headers: { "content-type": "text/event-stream" } });
    });
    setDoubaoFetchForTests(fetch);
    try {
      const probe = await probeCloud(app, cloud.id, async (_app, _profile, req) => ({
        text: fakeCloudReceipt(app, req.prompt.match(/challenge\/([\w-]+)/)![1], "header"), agent: "test", stopReason: "end_turn",
      }), "owner");
      await confirmProbe(app, cloud.id, probe.id, "owner");
      app.config.pairing.double.ai = { profile: cloud.id, model: cloud.model, effort: cloud.effort };
      const r = await begin("cloud-effort-unavailable");
      const result = await waitForRun(app, r.runId!);
      expect(result.output.answer).toContain("原回答："); expect(await messages(r.conversationId)).toHaveLength(1);
      expect(((await messages(r.conversationId))[0].meta.pairing as { line: string }).line).toContain("第二个回答没等到，这是第一个的回答");
      const record = await pairDouble(app, r.runId!);
      expect(record).toMatchObject({ result: "first", reason: "second-failed", merge_run_id: null });
      expect(record.detail).toContain("不支持指定思考强度 high");
      const child = (await children(r.runId!, "pair-second"))[0];
      expect(child.status).toBe("failed"); expect((await getRun(app, child.id)).error).toContain("不支持指定思考强度 high");
      expect(await children(r.runId!, "pair-followup")).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1); expect(String(fetch.mock.calls[0][0])).toContain("/v1/models");
      expect(turns("cloud-effort-unavailable").every(t => !t.second && !t.merge)).toBe(true);
    } finally {
      setDoubaoFetchForTests(null);
      app.config.agents.profiles = app.config.agents.profiles.filter(p => p.id !== cloud.id);
      app.config.webUrl = webUrl; app.config.agents.cloudTools = cloudTools;
    }
  });
  it("records the second's backend-confirmed model ID in both the run and Pair summary", async () => {
    const second = app.config.agents.profiles.find(p => p.id === "second")!;
    const env = second.env;
    second.env = { ...env, FAKE_REVIEW_MODELS: "anthropic/claude-opus" };
    try {
      const r = await begin("confirmed-second", "@agree"); await ready("confirmed-second"); go("confirmed-second");
      await waitForRun(app, r.runId!);
      const record = await pairDouble(app, r.runId!);
      expect(record.result).toBe("merged");
      expect((await getRun(app, record.second_run_id!)).ai).toMatchObject({ profile: "second", model: "anthropic/claude-opus" });
      expect(JSON.parse(record.second_ai!)).toMatchObject({ profile: "second", model: "anthropic/claude-opus" });
      expect(((await messages(r.conversationId))[0].meta.pairing as { double: { secondAI: object } }).double.secondAI).toMatchObject({ model: "anthropic/claude-opus" });
    } finally { second.env = env; }
  });
  it("checks actual model families before merging when the first backend uses a default", async () => {
    const first = app.config.agents.profiles.find(p => p.id === "first")!;
    const env = first.env;
    first.env = { ...env, FAKE_REVIEW_MODELS: "claude-opus" };
    try {
      const r = await begin("same-actual"); await ready("same-actual"); go("same-actual");
      const result = await waitForRun(app, r.runId!);
      expect((await getRun(app, r.runId!)).ai).toMatchObject({ profile: "first", model: "claude-opus" });
      expect((await getRun(app, (await children(r.runId!, "pair-second"))[0].id)).ai).toMatchObject({ profile: "second", model: "claude-opus" });
      expect(await pairDouble(app, r.runId!)).toMatchObject({ result: "first", reason: "no-ai", merge_run_id: null });
      expect(result.output.answer).toContain("原回答："); expect(await messages(r.conversationId)).toHaveLength(1);
      expect((result.output.pairing as { line: string }).line).toContain("这次只答了一遍");
      expect(await children(r.runId!, "pair-followup")).toEqual([]);
    } finally { first.env = env; }
  });
  it("keeps the first session when its confirmed model ID differs from the requested name", async () => {
    const first = app.config.agents.profiles.find(p => p.id === "first")!;
    const env = first.env;
    first.env = { ...env, FAKE_REVIEW_MODELS: "openai/gpt-6.1-sol" };
    try {
      const r = await begin("confirmed-first", "@agree"); await ready("confirmed-first"); go("confirmed-first");
      await waitForRun(app, r.runId!);
      expect((await getRun(app, r.runId!)).ai).toMatchObject({ profile: "first", model: "openai/gpt-6.1-sol" });
      expect((await pairDouble(app, r.runId!)).result).toBe("merged");
      const ts = turns("confirmed-first"), firstTurn = ts.find(t => !t.second && !t.merge), merge = ts.find(t => t.merge);
      expect(merge.sessionId).toBe(firstTurn.sessionId); expect(merge.pid).toBe(firstTurn.pid);
      const next = await ask(app, { userId: "owner", conversationId: r.conversationId, text: "继续核对普通订单 @pair confirmed-first-next" });
      await waitForRun(app, next.runId!);
      expect(turns("confirmed-first-next")[0].sessionId).toBe(firstTurn.sessionId);
      expect(await children(next.runId!, "pair-second")).toEqual([]);
    } finally { first.env = env; }
  });
  it("no other maker skips the second without running a check; missing summary still delivers", async () => {
    app.config.pairing.double.ai = { profile: "first", model: "gpt-6.1-sol" }; app.config.pairing.check.enabled = true;
    const r = await begin("no-other"); const result = await waitForRun(app, r.runId!);
    expect(result.output.answer).toContain("原回答："); expect((result.output.pairing as { line: string }).line).toContain("没有另一家可用的模型"); expect(await children(r.runId!, "pair-second")).toEqual([]); expect(await children(r.runId!, "pair-check")).toEqual([]);
    app.config.pairing.double.ai = { profile: "second", model: "claude-opus" };
    const next = await begin("no-summary", "@no-summary"); await ready("no-summary"); go("no-summary");
    const merged = await waitForRun(app, next.runId!); expect(merged.output.answer).toContain("最终回答："); expect((merged.output.pairing as { line: string }).line).toContain("没有摘要");
  });
  it("a prior session contributes the identical history snapshot to both new answers", async () => {
    const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: "first", model: "gpt-6.1-sol" } }); threads.push(t.id);
    const before = await ask(app, { userId: "owner", conversationId: t.id, text: "项目 A 的退款范围限定普通订单 @pair prior-history" }); await waitForRun(app, before.runId!);
    const r = await begin("history-double", "@agree", t.id); await ready("history-double"); go("history-double"); await waitForRun(app, r.runId!);
    const ts = turns("history-double"), first = ts.find(t => !t.second && !t.merge), second = ts.find(t => t.second);
    expect(first.prompt).toContain("范围限定普通订单");
    expect(second.prompt.slice(second.prompt.indexOf("# 最近对话（材料）"))).toBe(first.prompt.slice(first.prompt.indexOf("# 最近对话（材料）")));
    expect(first.sessionId).not.toBe(turns("prior-history")[0].sessionId);
  });
  it("watch sees only first-answer progress and ends before the merge", async () => {
    let at = 0;
    const timers: { fn: () => void; at: number; cancelled: boolean }[] = [];
    setPairWatchClockForTests(app, { now: () => at, timer(fn, ms) { const task = { fn, at: at + ms, cancelled: false }; timers.push(task); return () => { task.cancelled = true; }; } });
    Object.assign(app.config.pairing.watch, { enabled: true, afterMinutes: 2 });
    const r = await begin("watch-double", "@work-gate"); await ready("watch-double", "work"); await ready("watch-double");
    at = 120_000;
    for (const task of [...timers]) if (!task.cancelled && task.at <= at) { task.cancelled = true; task.fn(); }
    await ready("watch-double", "watch-1"); go("watch-double", "watch-1"); await waitForRun(app, (await children(r.runId!, "pair-watch"))[0].id);
    go("watch-double", "work"); go("watch-double"); await waitForRun(app, r.runId!);
    expect(await children(r.runId!, "pair-watch")).toHaveLength(1);
    const second = (await children(r.runId!, "pair-second"))[0], merge = (await children(r.runId!, "pair-followup"))[0];
    expect(await children(second.id, "pair-watch")).toEqual([]); expect(await children(merge.id, "pair-watch")).toEqual([]);
    expect(timers.filter(t => !t.cancelled)).toEqual([]);
  });
  it("quota fallback starts no reader and explains the single answer", async () => {
    const profile = app.config.agents.profiles.find(p => p.id === "second")!;
    await markOutOfQuota(app, profile, "usage limit", new Date(), new Date(Date.now() + 3600_000));
    try {
      const r = await begin("quota-double"); const result = await waitForRun(app, r.runId!);
      expect(result.output.answer).toContain("原回答："); expect((result.output.pairing as { line: string }).line).toContain("额度不足");
      expect(await children(r.runId!, "pair-second")).toEqual([]); expect((await pairDouble(app, r.runId!)).reason).toBe("quota");
    } finally { await clearOutOfQuota(app, profile.id); }
  });
  it("armed direct question consumes the pending request too", async () => {
    const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: "first", model: "gpt-6.1-sol" } }); threads.push(t.id);
    await receive(app, { userId: "owner", conversationId: t.id, channel: "web", text: "/pair 双答" });
    const r = await begin("armed-direct", "@agree", t.id); await ready("armed-direct"); go("armed-direct"); await waitForRun(app, r.runId!);
    const next = await ask(app, { userId: "owner", conversationId: t.id, text: "继续核对账单 @pair after-direct" }); await waitForRun(app, next.runId!);
    expect(await children(next.runId!, "pair-second")).toEqual([]);
  });
  it("double off commands only explain enabling and add no child run", async () => {
    app.config.pairing.double.enabled = false;
    const r = await begin("disabled"); expect(r.runId).toBeNull();
    expect((await conversationMessages(app, r.conversationId)).at(-1)!.text).toContain("pairing.double.enabled");
  });
  it("stop cancels the second and the merge", async () => {
    for (const stage of ["second", "merge"]) {
      const key = `stop-${stage}`, r = await begin(key, stage === "merge" ? "@merge-gate" : ""); await ready(key);
      if (stage === "merge") { go(key); await ready(key, "merge"); }
      await receive(app, { userId: "owner", conversationId: r.conversationId, channel: "web", text: "/stop" });
      expect((await waitForRun(app, r.runId!)).status).toBe("cancelled");
      await expect.poll(async () => (await pairDouble(app, r.runId!)).result).toBe("cancelled"); expect(await messages(r.conversationId)).toHaveLength(0);
      go(key); go(key, "merge");
    }
  });
  it("new round stops the old second", async () => {
    const r = await begin("old-double"); await ready("old-double");
    const newRun = await createRun(app, { kind: "ask", title: "下一轮", userId: "owner", input: { conversationId: r.conversationId } });
    const controller = new AbortController();
    await startPair({ app, run: newRun, signal: controller.signal, event: (type, data) => dbLater(() => addRunEvent(app, newRun.id, type, data)), output: data => setRunOutput(app, newRun.id, data) },
      await getThread(app, r.conversationId), [], { app, actor: "agent", runId: newRun.id, role: "assistant", userId: "owner", spaceId: "personal", spaces: ["personal"], tools: new Set() }, null);
    await stopPair(app, r.conversationId);
    await run(app.db, "update runs set status='cancelled',finished_at=? where id=?", new Date().toISOString(), newRun.id);
    expect(pairForRun(app, r.runId!)).toBeUndefined();
    go("old-double"); await waitForRun(app, r.runId!);
    const next = await ask(app, { userId: "owner", conversationId: r.conversationId, text: "继续核对账单 @pair after-double" }); await waitForRun(app, next.runId!);
    expect((await pairDouble(app, r.runId!)).result).toBe("cancelled"); expect(await children(next.runId!, "pair-second")).toEqual([]);
  });
  it("member second inherits identity and readable spaces; group channel remains filtered", async () => {
    const member = await createUser(app, { id: "double-member", name: "小林" }), space = await createSpace(app, { id: "double-shared", name: "项目 A" }); await addMember(app, space.id, member.id, "reader");
    const denied = await ask(app, { userId: member.id, spaceId: space.id, text: "/pair 双答 项目 A 退款多久？" }); threads.push(denied.conversationId); expect(denied.runId).toBeNull();
    app.config.pairing.double.members = true;
    const r = await ask(app, { userId: member.id, spaceId: space.id, text: `/pair 双答 项目 A 退款多久？ @pair member-double @ref src:${source.id}` }); threads.push(r.conversationId); await ready("member-double");
    const second = (await children(r.runId!, "pair-second"))[0];
    expect(await one(app.db, "select user_id,scope from runs where id=?", second.id)).toEqual(await one(app.db, "select user_id,scope from runs where id=?", r.runId!));
    const calls = readFileSync(join(home, "pair-tools.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    expect(calls.find(c => c.key === "member-double" && c.second && c.name === "read_source").result.isError).toBe(true);
    go("member-double"); await waitForRun(app, r.runId!);
    const group = await createThread(app, { userId: "owner", channel: "lark", spaceId: "personal", settings: { group: true } }); threads.push(group.id);
    const filtered = await receive(app, { userId: "owner", conversationId: group.id, channel: "lark", text: "/pair 双答 项目 A 退款多久？" }); expect(filtered.runId).toBeNull();
  });
  it("scout follows only the first answer and late notes enter the one merge", async () => {
    app.config.pairing.scout.enabled = true; app.config.pairing.check.enabled = true;
    const r = await begin("scout-double"); await ready("scout-double", "scout"); await ready("scout-double");
    go("scout-double", "scout"); await waitForRun(app, (await children(r.runId!, "pair-scout"))[0].id); go("scout-double");
    await waitForRun(app, r.runId!); expect(await children(r.runId!, "pair-followup")).toHaveLength(1); expect(await children(r.runId!, "pair-check")).toEqual([]);
    expect(turns("scout-double").find(t => t.merge).prompt).toContain("这条规则限定退款需要七天");
  });
});
