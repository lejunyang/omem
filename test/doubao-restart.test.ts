import { afterEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { createRun, getRun, setRunOutput } from "../src/agents/runs.ts";
import { all, run } from "../src/core/db.ts";
import { recoverSessionCleanup, sessionCleanup } from "../src/agents/session-cleanup.ts";
import { runBackend, pendingCloudTurn } from "../src/agents/dispatch.ts";
import { runRole } from "../src/agents/runner.ts";
import { setDoubaoFetchForTests, saveDoubaoToken } from "../src/agents/doubao.ts";
import { saveLarkSecret } from "../src/channels/lark-setup.ts";

afterEach(() => setDoubaoFetchForTests(null));
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { headers: { "content-type": "application/json" } });
it.each([false, true])("continues a cloud reply by saved IDs (reply ID known: %s), without another message", async known => {
  const first = testApp();
  const home = first.home;
  const profile = agentProfileSchema.parse({ id: "cloud", transport: "doubao", command: "cloud", idleTimeoutMs: 5000 });
  first.config.agents.profiles = [profile];
  first.config.agents.default = "cloud";
  first.config.lark.appId = "example-app";
  saveLarkSecret(home, { appId: "example-app", appSecret: "example-secret" });
  saveDoubaoToken(home, { appId: "example-app", accessToken: "example-token", savedAt: "", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const r = createRun(first, { kind: "agent", spaceId: "personal", title: "读材料" });
  let sends = 0;
  setDoubaoFetchForTests(async (input, init) => {
    const url = String(input);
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
  await expect(runBackend(first, profile, { cwd: home, runId: r.id, hostSlot: "assistant", prompt: "读材料" }, () => {})).rejects.toThrow("连接中断");
  expect(pendingCloudTurn(first, r.id, "assistant")).toMatchObject({ sessionId: "S1", queryId: "Q1" });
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
    expect(sends).toBe(1);
    expect(reads.some(url => url.endsWith(known ? "/messages/A1" : "/events/Q1"))).toBe(true);
    expect(getRun(next, r.id).output.doubaoTurns).toMatchObject({ assistant: { done: true } });
  } finally { next.db.close(); }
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
