import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig, moving } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { addRunEvent, createRun, flushRunText, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { all, run } from "../../../../src/core/db.ts";
import { recoverSessionCleanup, sessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { runBackend, pendingCloudTurn } from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { DOUBAO_SCOPES, setDoubaoFetchForTests, saveDoubaoToken } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { createUser } from "../../../../src/core/users.ts";
import { closeVault, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import * as cli from "../../../../src/kernel/agent/backends/cli.ts";
import { agentRunError } from "../../../../src/kernel/agent/types.ts";
import { threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, getThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { personSessions } from "../../../../src/kernel/agent/session/person-sessions.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setDoubaoFetchForTests(null); });
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } });
it.each([false, true])("continues a cloud reply by saved IDs (reply ID known: %s), without another message", async known => {
  const first = await testApp();
  const home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud", model: "endpoint-a", effort: "low", idleTimeoutMs: 5000 });
  first.config.agents.profiles = [profile];
  first.config.agents.default = "cloud";
  first.config.agents.doubao.project = "";
  testLarkConfig(first).appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", scope: DOUBAO_SCOPES.join(" "), savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = await createRun(first, { userId: "owner", kind: "agent", spaceId: "personal", title: "读材料" });
  let sends = 0;
  setDoubaoFetchForTests(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/models")) return ok({ models: [{ id: "endpoint-a", name: "模型 A", reasoning_efforts: ["low"] }] });
    if (url.includes("/messages/")) return new Response(JSON.stringify({ code: 403, msg: "连接中断" }), { status: 403 });
    if (init?.method === "POST" && url.endsWith("/v1/sessions")) { sends++; return ok({ id: "S1", messages: [{ id: "Q1" }] }); }
    if (url.endsWith("/events/Q1")) {
      if (!known) throw new Error("连接中断");
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('event: message.in_progress\ndata: {"message":{"id":"A1"}}\n\n')); },
        pull(c) { c.error(new Error("连接中断")); },
      }));
    }
    throw new Error("unexpected request " + url);
  });
  vi.useFakeTimers();
  try {
    const interrupted = expect(runBackend(first, profile, { cwd: home, runId: r.id, hostSlot: "assistant", prompt: "读材料" }, () => {})).rejects.toThrow("连接中断");
    await moving(interrupted);
  } finally { vi.useRealTimers(); }
  expect(await pendingCloudTurn(first, r.id, "assistant")).toMatchObject({ sessionId: "S1", queryId: "Q1", ...(known ? { replyId: "A1" } : {}) });
  first.db.close();
  const next = await testApp(home);
  next.config.agents.profiles = [profile];
  next.config.agents.default = "missing";
  testLarkConfig(next).appId = "example-app";
  const reads: string[] = [];
  setDoubaoFetchForTests(async input => {
    const url = String(input); reads.push(url);
    if (known && url.endsWith("/messages/A1")) return ok({ id: "A1", status: "completed", items: [{ id: "text", seq: 1, type: "text", text: "查到了" }] });
    if (!known && url.endsWith("/events/Q1")) return new Response('event: text\ndata: {"id":"text","seq":1,"type":"text","text":"查到了"}\n\nevent: message.completed\ndata: {"message":{"id":"A1"}}\n\n', { headers: { "content-type": "text/event-stream" } });
    if (url.endsWith("/sessions/S1")) return ok({});
    throw new Error("unexpected request " + url);
  });
  try {
    next.config.agents.profiles = known ? [] : [agentProfileSchema.parse({ id: profile.id, transport: "acp", command: "fixture-local" })];
    await expect(runRole(next, { role: "assistant", spaceId: "personal", task: "读材料", runId: r.id })).rejects.toThrow("原云端后端");
    expect(await pendingCloudTurn(next, r.id, "assistant")).toMatchObject({ sessionId: "S1", queryId: "Q1" });
    expect(reads).toHaveLength(0);
    next.config.agents.profiles = [profile];
    const result = await runRole(next, { role: "assistant", spaceId: "personal", task: "读材料", runId: r.id });
    expect(result.text).toBe("查到了");
    expect(result.profileId).toBe("cloud");
    expect(result.model).toBe("endpoint-a");
    expect(sends).toBe(1);
    expect(reads.some(url => url.endsWith(known ? "/messages/A1" : "/events/Q1"))).toBe(true);
    expect((await getRun(next, r.id)).output.doubaoTurns).toMatchObject({ assistant: { done: true } });
  } finally { next.db.close(); }
});

it.each(["conversation", "conversation/recheck", "conversation/revise"])("recovers a cloud fallback in %s without sending another turn or changing its session owner", async slot => {
  const first = await testApp(), home = first.home;
  first.baseUrl = "http://127.0.0.1:1";
  const primary = agentProfileSchema.parse({ id: "primary", transport: "codex-cli", command: process.execPath });
  const cloud = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud", idleTimeoutMs: 5000 });
  first.config.agents.profiles = [primary, cloud];
  first.config.agents.default = primary.id;
  first.config.agents.fallback = [{ profile: cloud.id }];
  first.config.agents.doubao.project = "";
  testLarkConfig(first).appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const thread = await createThread(first, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: primary.id } });
  await addMessage(first, thread.id, "user", "核对材料");
  const r = await createRun(first, { userId: "owner", kind: "ask", spaceId: "personal", title: "核对材料", input: { conversationId: thread.id } });
  const context = async (app: typeof first) => ({ app, run: await getRun(app, r.id), signal: new AbortController().signal,
    event: (type: string, data: unknown) => addRunEvent(app, r.id, type, data),
    output: (data: Record<string, unknown>) => setRunOutput(app, r.id, data),
  });
  const primaryTurn = vi.spyOn(cli, "runCli").mockRejectedValue(agentRunError("排队超时", "queue", true));
  let sends = 0;
  setDoubaoFetchForTests(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/v1/sessions")) { sends++; return ok({ id: "S1", messages: [{ id: "Q1" }] }); }
    if (url.endsWith("/events/Q1")) return new Response('event: message.in_progress\ndata: {"message":{"id":"A1"}}\n\n');
    if (url.endsWith("/messages/A1")) return new Response(JSON.stringify({ code: 403, msg: "连接中断" }), { status: 403 });
    throw new Error("unexpected request " + url);
  });
  const override = slot === "conversation" ? undefined : "重新核对这份回复";
  // 只快进重连等待。查库期间拨快系统时间会让云端凭据提前过期。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const interrupted = threadTurn(await context(first), thread.id, await threadMessages(first, thread.id), "owner", override, slot).catch(e => e as Error);
    expect(await moving(interrupted)).toMatchObject({ message: expect.stringContaining("连接中断") });
  } finally { vi.useRealTimers(); }
  expect(primaryTurn).toHaveBeenCalledTimes(1);
  expect(await pendingCloudTurn(first, r.id, slot)).toMatchObject({ profileId: cloud.id, sessionId: "S1", queryId: "Q1", replyId: "A1" });
  if (slot !== "conversation") expect(await pendingCloudTurn(first, r.id, "conversation")).toBeUndefined();
  expect((await getRun(first, r.id)).output.conversationSession).toMatchObject({ key: expect.stringMatching(/^cloud\|/), turns: 1 });
  await flushRunText(first, r.id);
  first.db.close();
  const next = await testApp(home);
  next.config.agents.profiles = [primary, cloud];
  next.config.agents.default = primary.id;
  next.config.agents.fallback = [];
  testLarkConfig(next).appId = "example-app";
  primaryTurn.mockClear().mockResolvedValue({ text: "主后端的新回复", stopReason: "end_turn", agent: primary.id });
  const reads: string[] = [];
  setDoubaoFetchForTests(async (input, init) => {
    const url = String(input); reads.push(url);
    expect(init?.method).toBe("GET");
    expect(url).toContain("/sessions/S1/messages/A1");
    return ok({ id: "A1", status: "completed", items: [{ id: "text", seq: 1, type: "text", text: "核对完成" }] });
  });
  try {
    const result = await threadTurn(await context(next), thread.id, await threadMessages(next, thread.id), "owner", override, slot);
    expect(result).toMatchObject({ text: "核对完成", profileId: cloud.id, mode: "resumed" });
    expect(primaryTurn).not.toHaveBeenCalled();
    expect(sends).toBe(1);
    expect(reads).toHaveLength(1);
    expect((await getRun(next, r.id)).output.doubaoTurns).toMatchObject({ [slot]: { done: true } });
    expect(await personSessions(next, await getThread(next, thread.id))).toEqual([expect.objectContaining({ key: expect.stringMatching(/^cloud\|/), session: "S1", turns: 1 })]);
  } finally { await flushRunText(next, r.id); next.db.close(); }
});

it("resumes a member's saved reply with their credential and records its artifacts", async () => {
  const first = await testApp(), home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud" });
  testLarkConfig(first).appId = "example-app";
  await createUser(first, { id: "user-a", name: "用户 A" });
  await storeConnection(first, { userId: "user-a", provider: "lark", accountId: "user-a", accountName: "用户 A", scopes: DOUBAO_SCOPES, accessToken: "member-token", expiresIn: 7200 });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "owner-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = await createRun(first, { kind: "agent", title: "读材料", userId: "user-a" });
  const cleanup = await sessionCleanup(first, profile, { cwd: home, runId: r.id, userId: "user-a", doubaoAppId: "example-app" }, () => {});
  await cleanup.created("S1", true);
  await setRunOutput(first, r.id, { doubaoTurns: { assistant: { profileId: "cloud", sessionId: "S1", queryId: "Q1", replyId: "A1" } } });
  closeVault(home);
  first.db.close();
  const next = await testApp(home);
  testLarkConfig(next).appId = "example-app";
  next.config.agents.profiles = [profile];
  const url = "https://tenant.larkoffice.com/docx/demo";
  setDoubaoFetchForTests(async (input, init) => {
    expect(init?.method).toBe("GET");
    expect(String(input)).toContain("/sessions/S1/messages/A1");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer member-token");
    return ok({ id: "A1", status: "completed", items: [
      { id: "text", seq: 1, type: "text", text: "查到了" },
      { id: "artifact", seq: 2, type: "artifact", artifact_type: "document", name: "项目 A", document: { url } },
    ] });
  });
  try {
    const result = await runRole(next, { role: "assistant", spaceId: "personal", runId: r.id, task: "读材料", persistSession: true });
    expect(result.text).toContain(`[项目 A](${url})`);
    const records = await all<{ actor: string; detail: string }>(next.db, "select actor,detail from audit_events where action = 'doubao.artifact' and target = ?", r.id);
    expect(records).toHaveLength(1);
    expect(records[0].actor).toBe("user-a");
    expect(JSON.parse(records[0].detail)).toMatchObject({ artifactId: "artifact", url });
    expect((await getRun(next, r.id)).output.doubaoTurns).toMatchObject({ assistant: { done: true } });
  } finally { closeVault(home); next.db.close(); }
});

it("keeps only the sessions of pending cloud replies during restart cleanup", async () => {
  const first = await testApp(), home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud" });
  testLarkConfig(first).appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = await createRun(first, { userId: "owner", kind: "agent", title: "读材料" });
  const cleanup = await sessionCleanup(first, profile, { cwd: home, runId: r.id }, () => {});
  for (const id of ["pending", "completed", "unrelated"]) await cleanup.created(id);
  await setRunOutput(first, r.id, { doubaoTurns: {
    assistant: { sessionId: "pending", queryId: "Q1", profileId: "cloud" },
    checker: { sessionId: "completed", queryId: "Q2", profileId: "cloud", done: true },
  } });
  await run(first.db, "update runs set status = 'running' where id = ?", r.id);
  await run(first.db, "update session_cleanup set ready = 1, retry_at = ''");
  first.db.close();
  const next = await testApp(home);
  testLarkConfig(next).appId = "example-app";
  const deleted: string[] = [];
  setDoubaoFetchForTests(async (input, init) => {
    if (init?.method === "DELETE") deleted.push(String(input).split("/").at(-1)!);
    return ok({ session: { status: "idle" } });
  });
  try {
    await recoverSessionCleanup(next, () => {});
    expect(deleted.sort()).toEqual(["completed", "unrelated"]);
    expect(await all<{ session_id: string }>(next.db, "select session_id from session_cleanup")).toEqual([{ session_id: "pending" }]);
    await run(next.db, "update runs set status = 'done' where id = ?", r.id);
    await recoverSessionCleanup(next, () => {});
    expect(deleted).toContain("pending");
    expect(await all(next.db, "select session_id from session_cleanup")).toEqual([]);
  } finally { next.db.close(); }
});
