import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { createRun, getRun, setRunOutput } from "../src/agents/runs.ts";
import { all, run } from "../src/core/db.ts";
import { recoverSessionCleanup, sessionCleanup } from "../src/agents/session-cleanup.ts";
import { runBackend, pendingCloudTurn } from "../src/agents/dispatch.ts";
import { runRole } from "../src/agents/runner.ts";
import { DOUBAO_SCOPES, setDoubaoFetchForTests, saveDoubaoToken } from "../src/agents/doubao.ts";
import { saveLarkSecret } from "../src/channels/lark-setup.ts";
import { createUser } from "../src/core/users.ts";
import { closeVault, storeConnection } from "../src/auth/vault.ts";

afterEach(() => { vi.useRealTimers(); setDoubaoFetchForTests(null); });
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } });
it.each([false, true])("continues a cloud reply by saved IDs (reply ID known: %s), without another message", async known => {
  const first = testApp();
  const home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud", model: "endpoint-a", effort: "low", idleTimeoutMs: 5000 });
  first.config.agents.profiles = [profile];
  first.config.agents.default = "cloud";
  first.config.agents.doubao.project = "";
  first.config.lark.appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", scope: DOUBAO_SCOPES.join(" "), savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = createRun(first, { kind: "agent", spaceId: "personal", title: "读材料" });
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
    await vi.advanceTimersByTimeAsync(15_000);
    await interrupted;
  } finally { vi.useRealTimers(); }
  expect(pendingCloudTurn(first, r.id, "assistant")).toMatchObject({ sessionId: "S1", queryId: "Q1", ...(known ? { replyId: "A1" } : {}) });
  first.db.close();
  const next = testApp(home);
  next.config.agents.profiles = [profile];
  next.config.agents.default = "missing";
  next.config.lark.appId = "example-app";
  const reads: string[] = [];
  setDoubaoFetchForTests(async input => {
    const url = String(input); reads.push(url);
    if (known && url.endsWith("/messages/A1")) return ok({ id: "A1", status: "completed", items: [{ id: "text", seq: 1, type: "text", text: "查到了" }] });
    if (!known && url.endsWith("/events/Q1")) return new Response('event: text\ndata: {"id":"text","seq":1,"type":"text","text":"查到了"}\n\nevent: message.completed\ndata: {"message":{"id":"A1"}}\n\n', { headers: { "content-type": "text/event-stream" } });
    if (url.endsWith("/sessions/S1")) return ok({});
    throw new Error("unexpected request " + url);
  });
  try {
    const result = await runRole(next, { role: "assistant", spaceId: "personal", task: "读材料", runId: r.id });
    expect(result.text).toBe("查到了");
    expect(result.profileId).toBe("cloud");
    expect(result.model).toBe("endpoint-a");
    expect(sends).toBe(1);
    expect(reads.some(url => url.endsWith(known ? "/messages/A1" : "/events/Q1"))).toBe(true);
    expect(getRun(next, r.id).output.doubaoTurns).toMatchObject({ assistant: { done: true } });
  } finally { next.db.close(); }
});

it("resumes a member's saved reply with their credential and records its artifacts", async () => {
  const first = testApp(), home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud" });
  first.config.lark.appId = "example-app";
  createUser(first, { id: "user-a", name: "用户 A" });
  storeConnection(first, { userId: "user-a", provider: "lark", accountId: "user-a", accountName: "用户 A", scopes: DOUBAO_SCOPES, accessToken: "member-token", expiresIn: 7200 });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "owner-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = createRun(first, { kind: "agent", title: "读材料", userId: "user-a" });
  const cleanup = await sessionCleanup(first, profile, { cwd: home, runId: r.id, userId: "user-a", doubaoAppId: "example-app" }, () => {});
  cleanup.created("S1", true);
  setRunOutput(first, r.id, { doubaoTurns: { assistant: { profileId: "cloud", sessionId: "S1", queryId: "Q1", replyId: "A1" } } });
  closeVault(home);
  first.db.close();
  const next = testApp(home);
  next.config.lark.appId = "example-app";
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
    const records = all<{ user_id: string; detail: string }>(next.db, "select user_id,detail from audit_events where action = 'doubao.artifact' and target = ?", r.id);
    expect(records).toHaveLength(1);
    expect(records[0].user_id).toBe("user-a");
    expect(JSON.parse(records[0].detail)).toMatchObject({ artifactId: "artifact", url });
    expect(getRun(next, r.id).output.doubaoTurns).toMatchObject({ assistant: { done: true } });
  } finally { closeVault(home); next.db.close(); }
});

it("keeps only the sessions of pending cloud replies during restart cleanup", async () => {
  const first = testApp(), home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud" });
  first.config.lark.appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = createRun(first, { kind: "agent", title: "读材料" });
  const cleanup = await sessionCleanup(first, profile, { cwd: home, runId: r.id }, () => {});
  for (const id of ["pending", "completed", "unrelated"]) cleanup.created(id);
  setRunOutput(first, r.id, { doubaoTurns: {
    assistant: { sessionId: "pending", queryId: "Q1", profileId: "cloud" },
    checker: { sessionId: "completed", queryId: "Q2", profileId: "cloud", done: true },
  } });
  run(first.db, "update runs set status = 'running' where id = ?", r.id);
  run(first.db, "update session_cleanup set ready = 1, retry_at = ''");
  first.db.close();
  const next = testApp(home);
  next.config.lark.appId = "example-app";
  const deleted: string[] = [];
  setDoubaoFetchForTests(async (input, init) => {
    if (init?.method === "DELETE") deleted.push(String(input).split("/").at(-1)!);
    return ok({ session: { status: "idle" } });
  });
  try {
    await recoverSessionCleanup(next, () => {});
    expect(deleted.sort()).toEqual(["completed", "unrelated"]);
    expect(all<{ session_id: string }>(next.db, "select session_id from session_cleanup")).toEqual([{ session_id: "pending" }]);
    run(next.db, "update runs set status = 'done' where id = ?", r.id);
    await recoverSessionCleanup(next, () => {});
    expect(deleted).toContain("pending");
    expect(all(next.db, "select session_id from session_cleanup")).toEqual([]);
  } finally { next.db.close(); }
});
