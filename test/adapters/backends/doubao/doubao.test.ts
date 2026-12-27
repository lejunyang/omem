import { afterEach, describe, expect, it, vi } from "vitest";
import { one, dbLater, run as dbRun, all } from "../../../../src/core/db.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { DOUBAO_SCOPES, authorizeDoubao, checkDoubaoApp, doubaoAccessToken, doubaoModels, readDoubaoTokens, runDoubao, saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { runBackend } from "../../../../src/kernel/agent/run/dispatch.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, getThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { testApp, testLarkConfig, moving, until } from "../../../helpers.ts";

const profile = agentProfileSchema.parse({ id: "doubao", transport: "doubao", command: "doubao-openapi", idleTimeoutMs: 5000 });
const botApp = { appId: "cli_bot", secret: "s" };
const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ code: 0, msg: "success", data }), { status, headers: { "content-type": "application/json" } });
const stream = (frames: [string, unknown][]) =>
  new Response(new ReadableStream({ start(c) { for (const [e, d] of frames) c.enqueue(new TextEncoder().encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
const future = () => new Date(Date.now() + 3600_000).toISOString();

afterEach(() => setDoubaoFetchForTests(null));

async function authorizedApp() {
  const app = await testApp();
  saveLarkSecret(app.home, { appId: botApp.appId, appSecret: botApp.secret });
  testLarkConfig(app).appId = botApp.appId;
  saveDoubaoToken(app.home, { appId: botApp.appId, accessToken: "u-1", expiresAt: future(), savedAt: "" });
  return app;
}

describe("doubao backend", () => {
  it("reconnects a dropped stream from its last SSE ID and replaces deltas with full text", async () => {
    const app = await authorizedApp();
    let reads = 0;
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).includes("/messages/")) return new Response(null, { status: 404 });
      reads++;
      if (reads === 1) return new Response('id: A1:1\nevent: message.in_progress\ndata: {"message":{"id":"A1"}}\n\nid: A1:2\nevent: text.delta\ndata: {"id":"t1","delta":"旧草稿"}\n\n');
      expect((init?.headers as Record<string, string>)["Last-Event-ID"]).toBe("A1:2");
      return new Response('id: A1:3\nevent: text\ndata: {"id":"t1","text":"定稿","seq":1}\n\nid: A1:4\nevent: message.completed\ndata: {"message":{"id":"A1"}}\n\n');
    });
    vi.useFakeTimers();
    try {
      const task = runDoubao(profile, { cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp });
      expect((await moving(task)).text).toBe("定稿");
      expect(reads).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("polls the stored reply every fifteen seconds after five reconnect failures", async () => {
    const app = await authorizedApp();
    let streams = 0, polls = 0;
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).includes("/events/Q1")) {
        streams++;
        if (streams > 1) return new Response(null, { status: 503 });
        return new Response('id: A1:1\nevent: message.in_progress\ndata: {"message":{"id":"A1"}}\n\nid: A1:2\nevent: text.delta\ndata: {"id":"t1","delta":"草稿"}\n\n');
      }
      expect(String(url)).toContain("/messages/A1");
      polls++;
      return ok({ id: "A1", status: polls === 1 ? "in_progress" : "completed", items: [{ id: "t1", type: "text", text: polls === 1 ? "草稿" : "完整结果" }] });
    });
    vi.useFakeTimers();
    try {
      const task = runDoubao(profile, { cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp });
      await until(() => streams === 1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(streams).toBe(6); expect(polls).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await task).text).toBe("完整结果"); expect(polls).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("refreshes the same owner's token before reconnecting and retains its scopes", async () => {
    const app = await authorizedApp();
    saveDoubaoToken(app.home, { appId: botApp.appId, accessToken: "old", refreshToken: "refresh", scope: DOUBAO_SCOPES.join(" "), expiresAt: future(), savedAt: "" });
    let streams = 0;
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).includes("/authen/v2/oauth/token")) return new Response(JSON.stringify({ access_token: "new", expires_in: 7200 }));
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      streams++;
      if (streams === 1) {
        saveDoubaoToken(app.home, { ...readDoubaoTokens(app.home)[botApp.appId], expiresAt: new Date(Date.now() + 60_000).toISOString() });
        return stream([["message.in_progress", { message: { id: "A1" } }]]);
      }
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer new");
      return stream([["message.completed", {}]]);
    });
    vi.useFakeTimers();
    try {
      const task = runDoubao(profile, { app, cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp, project: "" });
      expect((await moving(task)).stopReason).toBe("end_turn");
      expect(readDoubaoTokens(app.home)[botApp.appId].scope).toBe(DOUBAO_SCOPES.join(" "));
    } finally { vi.useRealTimers(); }
  });

  it("checks a quiet session and reconnects while it remains in progress", async () => {
    const app = await authorizedApp();
    let streams = 0, statuses = 0;
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).endsWith("/S1")) { statuses++; return ok({ session: { status: "in_progress" } }); }
      if (String(url).includes("/messages/")) return new Response(null, { status: 404 });
      streams++;
      if (streams === 1) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: message.in_progress\ndata: {"message":{"id":"A1"}}\n\n')); } }));
      return stream([["text", { id: "t1", text: "完成" }], ["message.completed", {}]]);
    });
    vi.useFakeTimers();
    try {
      const task = runDoubao({ ...profile, idleTimeoutMs: 50 }, { cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp });
      await until(() => streams === 1);
      await vi.advanceTimersByTimeAsync(50);
      expect((await task).text).toBe("完成"); expect(statuses).toBe(1); expect(streams).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("stops a quiet session that is idle with no terminal reply", async () => {
    const app = await authorizedApp();
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).endsWith("/S1")) return ok({ session: { status: "idle" } });
      if (String(url).includes("/messages/")) return ok({ id: "A1", status: "in_progress" });
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: message.in_progress\ndata: {"message":{"id":"A1"}}\n\n')); } }));
    });
    vi.useFakeTimers();
    try {
      const task = expect(runDoubao({ ...profile, idleTimeoutMs: 50 }, { cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp })).rejects.toThrow("会话已停止");
      await moving(task, 50);
    } finally { vi.useRealTimers(); }
  });

  it("ends a resumed reply that stops changing: waits while the session runs, then interrupts and keeps what it has", async () => {
    const app = await authorizedApp();
    let interrupted = false, statuses = 0;
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/events") && init?.method === "POST") { interrupted = true; return ok({}); }
      if (String(url).endsWith("/S1")) { statuses++; return ok({ session: { status: "in_progress" } }); }
      return ok({ id: "A1", status: "in_progress", items: [{ id: "t1", type: "text", text: "结论已交" }] });
    });
    const events: AgentEvent[] = [];
    vi.useFakeTimers();
    try {
      const task = runDoubao({ ...profile, idleTimeoutMs: 50 }, { cwd: app.home, prompt: "任务", doubaoTurn: { sessionId: "S1", queryId: "Q1", replyId: "A1" } }, e => events.push(e), { home: app.home, app: botApp });
      await vi.advanceTimersByTimeAsync(130_000);
      expect(statuses).toBe(1); expect(interrupted).toBe(false);
      await vi.advanceTimersByTimeAsync(130_000);
      const r = await task;
      expect(r.text).toBe("结论已交"); expect(r.stopReason).toBe("end_turn"); expect(interrupted).toBe(true);
      expect(events.some(e => e.type === "status" && e.text.includes("已打断"))).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("fails a resumed reply with no content once its session has stopped", async () => {
    const app = await authorizedApp();
    setDoubaoFetchForTests(async (url) => {
      if (String(url).endsWith("/S1")) return ok({ session: { status: "idle" } });
      return ok({ id: "A1", status: "in_progress" });
    });
    vi.useFakeTimers();
    try {
      const task = expect(runDoubao({ ...profile, idleTimeoutMs: 50 }, { cwd: app.home, prompt: "任务", doubaoTurn: { sessionId: "S1", queryId: "Q1", replyId: "A1" } }, () => {}, { home: app.home, app: botApp })).rejects.toThrow("没有写出内容");
      await vi.advanceTimersByTimeAsync(130_000); await task;
    } finally { vi.useRealTimers(); }
  });

  it("enforces the total limit even while the session keeps running, then interrupts it", async () => {
    const app = await authorizedApp();
    let interrupted = false;
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/events") && init?.method === "POST") { interrupted = true; return ok({}); }
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).endsWith("/S1")) return ok({ session: { status: "in_progress" } });
      return new Response(new ReadableStream({ start() {} }));
    });
    await expect(runDoubao({ ...profile, idleTimeoutMs: 20, runTimeoutMs: 90 }, { cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp })).rejects.toThrow("运行总时限");
    expect(interrupted).toBe(true);
  });

  it("classifies a conflicting reply belonging to another run as retryable without making a new session", async () => {
    const app = await authorizedApp();
    const calls: string[] = [];
    setDoubaoFetchForTests(async url => { calls.push(String(url)); return new Response(JSON.stringify({ code: 409, msg: "busy" }), { status: 409 }); });
    const err = await runDoubao(profile, { cwd: app.home, prompt: "任务", resumeSessionId: "S1" }, () => {}, { home: app.home, app: botApp }).catch(e => e);
    expect(err).toMatchObject({ kind: "queue" }); expect(calls).toHaveLength(1);
  });

  it.each([false, true])("waits for this run's own reply before retrying a 409 (interrupt=%s)", async needsInterrupt => {
    const app = await authorizedApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "任务" });
    await dbRun(app.db, "insert into session_cleanup(backend_key,session_id,transport,app_id,cwd,run_id,owner_pid,ready,retry_at,user_id,reply_id,reply_run_id) values('doubao:cli_bot','S1','doubao','cli_bot','',?,0,-1,'','owner','A0',?)", r.id, r.id);
    let posts = 0, polls = 0, interrupts = 0;
    const uuids: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.events[0].type === "user.interrupt") { interrupts++; return ok({}); }
        uuids.push(body.uuid); posts++;
        if (posts === 1) return new Response(JSON.stringify({ code: 409, msg: "busy" }), { status: 409 });
        return ok({ messages: [{ id: "Q1" }] });
      }
      if (String(url).includes("/messages/A0")) { polls++; return ok({ id: "A0", status: !needsInterrupt && polls === 2 ? "completed" : "in_progress" }); }
      return stream([["message.completed", { message: { id: "A1" } }]]);
    });
    vi.useFakeTimers();
    try {
      const task = runDoubao(profile, { app, runId: r.id, cwd: app.home, prompt: "任务", resumeSessionId: "S1" }, () => {}, { home: app.home, app: botApp });
      // 每次重看前先读凭据，等这次请求发出后再拨下一个十五秒。
      for (let i = 1; i <= (needsInterrupt ? 40 : 1); i++) {
        expect(await until(() => polls === i)).toBe(true);
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect((await task).stopReason).toBe("end_turn"); expect(posts).toBe(2); expect(uuids[0]).toBe(uuids[1]);
      expect(interrupts).toBe(needsInterrupt ? 1 : 0); expect(polls).toBe(needsInterrupt ? 40 : 2);
    } finally { vi.useRealTimers(); }
  });

  it("records each artifact once in audit metadata and keeps its link in the answer", async () => {
    const app = await authorizedApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "任务" });
    const artifact = { id: "a1", type: "artifact", artifact_type: "document", name: "项目 A", document: { url: "https://tenant.larkoffice.com/docx/demo" } };
    setDoubaoFetchForTests(async (_url, init) => init?.method === "POST" ? ok({ id: "S1", messages: [{ id: "Q1" }] }) : stream([["artifact", artifact], ["artifact", artifact], ["text", { id: "t1", text: "保密正文" }], ["message.completed", {}]]));
    const result = await runDoubao(profile, { app, runId: r.id, cwd: app.home, prompt: "任务" }, () => {}, { home: app.home, app: botApp });
    const rows = await all<{ detail: string }>(app.db, "select detail from audit_events where action='doubao.artifact' and target=?", r.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ runId: r.id, type: "document", name: "项目 A", url: artifact.document.url });
    expect(rows[0].detail).not.toContain("保密正文");
    expect(result.text).toContain(`[项目 A](${artifact.document.url})`);
  });
  it("caches model IDs and effort lists by owner and app for ten minutes", async () => {
    const app = await testApp();
    let reads = 0;
    setDoubaoFetchForTests(async url => {
      expect(String(url)).toContain("/v1/models");
      reads++;
      return ok({ models: [{ id: "endpoint-a", name: "模型 A", reasoning_efforts: ["low"], default_reasoning_effort: "low" }] });
    });
    const c = { token: "u", appId: "app-a", userId: "user-a", scope: DOUBAO_SCOPES.join(" ") };
    expect((await doubaoModels(app.home, c))[0].id).toBe("endpoint-a");
    await doubaoModels(app.home, c);
    expect(reads).toBe(1);
    await doubaoModels(app.home, { ...c, userId: "user-b" });
    await doubaoModels(app.home, { ...c, appId: "app-b" });
    expect(reads).toBe(3);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    try { await doubaoModels(app.home, c); expect(reads).toBe(4); } finally { now.mockRestore(); }
  });

  it.each([[undefined, false], ["low", false], ["invalid", false], ["low", true]] as const)("pins the model on create and resume with effort %s (strict=%s)", async (effort, strict) => {
    const app = await authorizedApp();
    const c = { token: "u", appId: botApp.appId, userId: "owner", scope: DOUBAO_SCOPES.join(" ") };
    const bodies: any[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/models")) return ok({ models: [{ id: "endpoint-a", name: "模型 A", reasoning_efforts: ["low"] }] });
      if (init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return ok({ id: "S1", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    const selected = { ...profile, model: "endpoint-a", effort };
    const req = { cwd: app.home, strictSelection: strict ? { model: true, effort: true } : undefined };
    await runDoubao(selected, { ...req, prompt: "任务" }, () => {}, { home: app.home, app: botApp, credential: c, project: "" });
    await runDoubao(selected, { ...req, prompt: "继续", resumeSessionId: "S1" }, () => {}, { home: app.home, app: botApp, credential: c });
    const expected = { model_config: { model: "endpoint-a", ...(effort === "low" ? { reasoning_effort: "low" } : {}) } };
    expect(bodies[0].agent_config).toEqual(expected);
    expect(bodies[1].events[0].agent_config).toEqual(expected);
  });

  it.each([false, true])("pins a model named the way the Doubao CLI names it, and runs on the default when Doubao refuses it (refused=%s)", async refused => {
    const app = await authorizedApp();
    const c = { token: "u", appId: botApp.appId, userId: "owner", scope: DOUBAO_SCOPES.join(" ") };
    const bodies: any[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/models")) return ok({ models: [{ id: "5262373378", name: "GPT 6.1 Sol", reasoning_efforts: ["low", "high"] }] });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (refused && body.agent_config) return new Response(JSON.stringify({ code: 3440001, msg: "param is invalid" }), { status: 400 });
        return ok({ id: "S1", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    const events: AgentEvent[] = [];
    const r = await runDoubao({ ...profile, model: "GPT 6.1 Sol", effort: "high" }, { cwd: app.home, prompt: "任务" }, e => events.push(e), { home: app.home, app: botApp, credential: c, project: "" });
    expect(bodies[0].agent_config).toEqual({ model_config: { model: "5262373378", reasoning_effort: "high" } });
    const said = events.filter(e => e.type === "status").map(e => (e as { text: string }).text);
    if (refused) {
      expect(bodies).toHaveLength(2);
      expect(bodies[1].agent_config).toBeUndefined();
      expect(bodies[1].uuid).not.toBe(bodies[0].uuid);
      expect(said).toContain("豆包不接受模型 GPT 6.1 Sol · high，这一轮用默认模型");
      expect(said).toContain("已连接 豆包 · 默认模型");
      expect(r.model).toBeUndefined();
    } else {
      expect(bodies).toHaveLength(1);
      expect(said).toContain("已连接 豆包 · GPT 6.1 Sol");
      expect(r.model).toBe("5262373378");
    }
  });

  it.each(["model", "effort"] as const)("rejects unavailable strict %s before creating or resuming a cloud session", async key => {
    const app = await authorizedApp();
    const credential = { token: "u", appId: botApp.appId, userId: "owner", scope: DOUBAO_SCOPES.join(" ") };
    const fakeFetch = vi.fn<typeof fetch>(async () => ok({ models: [{ id: "endpoint-a", name: "模型 A", reasoning_efforts: ["low"] }] }));
    setDoubaoFetchForTests(fakeFetch);
    const selected = { ...profile, model: key === "model" ? "missing-model" : "endpoint-a", effort: "high" };
    try {
      for (const resumeSessionId of [undefined, "S1"]) {
        await expect(runDoubao(selected, { cwd: app.home, prompt: "任务", resumeSessionId, strictSelection: { model: true, effort: true } },
          () => {}, { home: app.home, app: botApp, credential })).rejects.toThrow(key === "model" ? /指定模型 missing-model 不可用/ : /不支持指定思考强度 high/);
      }
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      expect(String(fakeFetch.mock.calls[0][0])).toContain("/v1/models");
    } finally { app.db.close(); }
  });

  it.each([true, false])("lists projects before creating one, then reuses its local ID (exists=%s)", async exists => {
    const app = await authorizedApp();
    const c = { token: "u", appId: botApp.appId, userId: "owner", scope: DOUBAO_SCOPES.join(" ") };
    const calls: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path.endsWith("/projects") && !init?.method?.includes("POST")) return ok({ projects: exists ? [{ id: "P1", name: "项目 A" }] : [] });
      if (path.endsWith("/projects")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ name: "项目 A", uuid: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        return ok({ id: "P1" });
      }
      if (path.endsWith("/sessions")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ name: "题".repeat(60), project_id: "P1" });
        expect(JSON.parse(String(init?.body)).agent_config).toBeUndefined();
        return ok({ id: "S1", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    for (let i = 0; i < 2; i++) await runDoubao(profile, { cwd: app.home, prompt: "题".repeat(70) }, () => {}, { home: app.home, app: botApp, credential: c, project: "项目 A" });
    expect(calls.filter(s => s.endsWith("/projects"))).toHaveLength(exists ? 1 : 2);
  });

  it("uploads the whole long prompt as Markdown followed by one instruction", async () => {
    const app = await authorizedApp();
    const text = "正文".repeat(30_001);
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/files")) {
        const form = init?.body as FormData;
        expect(form.get("filename")).toBe("完整提示.md");
        expect(await (form.get("file") as Blob).text()).toBe("说明\n\n---\n\n" + text);
        expect(form.get("uuid")).toMatch(/^[0-9a-f-]{36}$/);
        return ok({ uri: "file://prompt" });
      }
      if (init?.method === "POST") {
        const contents = JSON.parse(String(init.body)).initial_events[0].contents;
        expect(contents[0]).toEqual({ type: "file", uri: "file://prompt", name: "完整提示.md" });
        expect(contents[1].text).toContain("最后是这一轮要做的事");
        expect(contents[1].text).toContain("不要问先做哪件");
        return ok({ id: "S1", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    await runDoubao(profile, { cwd: app.home, prompt: text, system: "说明" }, () => {}, { home: app.home, app: botApp });
  });

  it("long instructions go in a file and the turn's own task stays in the message", async () => {
    const app = await authorizedApp();
    const system = "说明".repeat(30_000);
    const task = "查一下 UID 1 的私信入口";
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/files")) {
        const form = init?.body as FormData;
        expect(form.get("filename")).toBe("工作说明.md");
        expect(await (form.get("file") as Blob).text()).toBe(system);
        return ok({ uri: "file://rules" });
      }
      if (init?.method === "POST") {
        const contents = JSON.parse(String(init.body)).initial_events[0].contents;
        expect(contents[0]).toEqual({ type: "file", uri: "file://rules", name: "工作说明.md" });
        expect(contents[1].text.endsWith(`---\n\n${task}`)).toBe(true);
        expect(contents[1].text).toContain("不是要你汇报的材料");
        return ok({ id: "S1", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    await runDoubao(profile, { cwd: app.home, prompt: task, system }, () => {}, { home: app.home, app: botApp });
  });

  it.each([true, false])("without doubao:model:read takes the CLI's models the OpenAPI accepts (scope granted=%s)", async granted => {
    const app = await testApp();
    const calls: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path.endsWith("/v1/models")) return new Response(JSON.stringify({ code: 99991679, msg: "need doubao:model:read" }), { status: 400 });
      if (method === "POST") {
        const body = JSON.parse(String(init?.body));
        expect(body.initial_events).toBeUndefined();
        return body.agent_config.model_config.model === "9" ? new Response(JSON.stringify({ code: 3440001, msg: "param is invalid" }), { status: 400 }) : ok({ id: `S-${body.agent_config.model_config.model}` });
      }
      return ok({});
    });
    const scope = DOUBAO_SCOPES.filter(s => granted || s !== "doubao:model:read").join(" ");
    const c = { token: "u", appId: "app-a", userId: "user-a", scope };
    const cli = vi.fn(async () => [{ id: "9", name: "Auto", efforts: ["low"] }, { id: "5101", name: "模型 B", efforts: ["low", "max"], defaultEffort: "low" }, { name: "没有 id" }].map(m => ({ efforts: [], ...m })));
    const events: AgentEvent[] = [];
    const models = await doubaoModels(app.home, c, e => events.push(e), undefined, cli);
    expect(models).toEqual([{ id: "5101", name: "模型 B", reasoning_efforts: ["low", "max"], default_reasoning_effort: "low", description: "列表取自本机的豆包命令行" }]);
    expect(calls.filter(s => s.startsWith("GET"))).toHaveLength(granted ? 1 : 0);
    expect(calls.filter(s => s.startsWith("POST"))).toHaveLength(2);
    expect(calls).toContain("DELETE /open-apis/agent/v1/sessions/S-5101");
    expect(events.some(e => e.type === "status" && e.text.includes("本机豆包命令行"))).toBe(true);
    // Kept past the ten minutes of a listed result: checking costs a session per model.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    try { await doubaoModels(app.home, c, undefined, undefined, cli); expect(cli).toHaveBeenCalledTimes(1); } finally { now.mockRestore(); }
  });
  it("degrades optional features for old tokens and permission refusals", async () => {
    const app = await authorizedApp();
    const events: AgentEvent[] = [];
    setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 99991668, msg: "missing scope" }), { status: 403 }));
    const c = { token: "u", appId: botApp.appId, userId: "owner", scope: DOUBAO_SCOPES.join(" ") };
    expect(await doubaoModels(app.home, c, e => events.push(e))).toEqual([]);
    expect(await doubaoModels(app.home, { ...c, scope: "" }, e => events.push(e))).toEqual([]);
    expect(events.every(e => e.type === "status" && e.text.includes("重新授权豆包"))).toBe(true);
  });
  it.each(["delta", "text", "stored"])("keeps one copy of a text block sent twice (%s)", async (how) => {
    const app = await authorizedApp();
    const answer = "结论：这条链路里角色在业务侧不缓存，下游权限服务自己有几分钟的本地缓存；前端的权限快照只在内存里，页面不刷新就一直沿用进页面时的结果，所以要先让用户刷新页面或重新登录再看。";
    const frames: [string, unknown][] = [
      ["message.in_progress", { message: { id: "A1" } }],
      ["text.delta", { id: "t0", delta: "先查材料。" }],
      ["text.delta", { id: "t1", delta: answer.slice(0, 10) }],
      ["text.delta", { id: "t1", delta: answer.slice(10) }],
    ];
    if (how === "delta") frames.push(["text.delta", { id: "t1", delta: answer }]);
    if (how === "text") frames.push(["text", { id: "t1", seq: 2, text: answer + answer }]);
    frames.push(["message.completed", { message: { id: "A1" } }]);
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "POST") return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (String(url).endsWith("/messages/A1")) return how === "stored"
        ? ok({ id: "A1", status: "completed", items: [{ id: "t0", type: "text", seq: 1, text: "先查材料。" }, { id: "t1", type: "text", seq: 2, text: answer + answer }] })
        : new Response(null, { status: 404 });
      return stream(frames);
    });
    const events: AgentEvent[] = [];
    const r = await runDoubao(profile, { cwd: app.home, prompt: "任务" }, e => events.push(e), { home: app.home, app: botApp });
    expect(r.text).toBe(`先查材料。\n\n${answer}`);
    expect(r.reply).toBe(answer);
    expect(events.filter(e => e.type === "text").map(e => (e as { text: string }).text).join("")).toBe(`先查材料。${answer}`);
    expect(events.some(e => e.type === "status" && e.text.includes("整段重复"))).toBe(true);
  });

  it("creates a session, streams the reply and keeps the session to continue", async () => {
    const app = await testApp();
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "u-1", expiresAt: future(), savedAt: new Date().toISOString() });
    const calls: { method: string; url: string; body?: any; auth?: string }[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: (init?.headers as Record<string, string>)?.authorization });
      if (url.endsWith("/v1/sessions") && init?.method === "POST") return ok({ id: "S1", status: "in_progress", messages: [{ id: "Q1", role: "user", status: "completed" }] }, 201);
      if (url.endsWith("/v1/sessions/S1/events") && init?.method === "POST") return ok({ messages: [{ id: "Q2", role: "user", status: "completed" }] }, 202);
      if (url.endsWith("/v1/sessions/S1/events/Q1") || url.endsWith("/v1/sessions/S1/events/Q2"))
        return stream([
          ["message.in_progress", { message: { id: "A1", role: "assistant", status: "in_progress" } }],
          ["reasoning.start", { id: "r1", type: "reasoning" }],
          ["reasoning.delta", { id: "r1", summary_index: 0, delta: "想一想" }],
          ["text.start", { id: "t1", type: "text" }],
          ["text.delta", { id: "t1", delta: "北京明天" }],
          ["text", { id: "t1", seq: 3, type: "text", text: "北京明天多云。" }],
          ["artifact", { id: "a1", seq: 4, type: "artifact", artifact_type: "document", name: "天气", document: { url: "https://tenant.larkoffice.com/docx/abc" } }],
          ["message.completed", { message: { id: "A1", status: "completed" } }],
        ]);
      throw new Error(`unexpected ${url}`);
    });
    const events: AgentEvent[] = [];
    const r = await runDoubao(profile, { cwd: app.home, prompt: "查天气" }, (e) => events.push(e), { home: app.home, app: botApp });
    expect(r.sessionId).toBe("S1");
    expect(events).toContainEqual({ type: "session", sessionId: "S1", resumed: false });
    expect(r.text).toBe("北京明天多云。\n\n[天气](https://tenant.larkoffice.com/docx/abc)");
    // The streamed text and the completed item's remainder, never twice.
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("北京明天多云。");
    expect(events.some((e) => e.type === "thought" && e.text === "想一想")).toBe(true);
    expect(calls[0].body.initial_events[0]).toEqual({ type: "user.message", contents: [{ type: "text", text: "查天气" }] });
    expect(calls[0].body.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].auth).toBe("Bearer u-1");

    // A thread continues in the same Doubao session.
    const r2 = await runDoubao(profile, { cwd: app.home, prompt: "那后天呢", resumeSessionId: "S1" }, () => {}, { home: app.home, app: botApp });
    expect(r2.sessionId).toBe("S1");
    expect(calls.some((c) => c.url.endsWith("/v1/sessions/S1/events") && c.body.events[0].contents[0].text === "那后天呢")).toBe(true);
  });

  it.each(["stream-unavailable", "reply-failed"])("deletes a new OpenAPI session when %s, while keeping resumed sessions", async (failure) => {
    const app = await authorizedApp();
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        deleted.push(url.split("/v1/sessions/")[1]);
        return ok({});
      }
      if (init?.method === "POST" && url.endsWith("/v1/sessions")) return ok({ id: "S1", messages: [{ id: "Q1" }] });
      if (init?.method === "POST" && url.endsWith("/events")) return ok({ messages: [{ id: "Q1" }] });
      if (url.endsWith("/events/Q1")) {
        if (failure === "stream-unavailable") return new Response("unavailable", { status: 503 });
        return stream([["message.failed", { message: { id: "A1", status: "failed" } }]]);
      }
      throw new Error(`unexpected ${url}`);
    });
    const error = failure === "stream-unavailable" ? /运行总时限/ : /failed/;
    const selected = failure === "stream-unavailable" ? { ...profile, runTimeoutMs: 100 } : profile;
    await expect(runBackend(app, selected, { cwd: app.home, prompt: "临时任务" }, () => {})).rejects.toThrow(error);
    expect(deleted).toEqual(["S1"]);
    await expect(runBackend(app, selected, { cwd: app.home, prompt: "继续", resumeSessionId: "S2" }, () => {})).rejects.toThrow(error);
    await expect(runBackend(app, selected, { cwd: app.home, prompt: "聊天", persistSession: true }, () => {})).rejects.toThrow(error);
    expect(deleted).toEqual(["S1"]);
  });

  it("rebuilds the full first turn when a thread loses its cloud session", async () => {
    const app = await authorizedApp();
    app.baseUrl = "http://localhost";
    app.config.agents.profiles = [profile];
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: profile.id } });
    const created: string[] = [];
    const resumed: string[] = [];
    const retired: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "DELETE") {
        retired.push(String(url).split("/").at(-1)!);
        return ok({});
      }
      if (init?.method === "GET" || !init?.method) return stream([["message.completed", {}]]);
      const body = JSON.parse(String(init.body));
      if (body.events) {
        resumed.push(body.events[0].contents[0].text);
        return new Response(null, { status: 404 });
      }
      created.push(body.initial_events[0].contents[0].text);
      return ok({ id: `S${created.length}`, messages: [{ id: "Q1" }] });
    });
    const turn = async (text: string) => {
      await addMessage(app, thread.id, "user", text);
      const run = await createRun(app, { userId: "owner", kind: "ask", title: text, input: { conversationId: thread.id } });
      return threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, (await threadMessages(app, thread.id)).slice(-1), "owner");
    };
    await turn("样品选蓝色");
    expect(await turn("要两份")).toMatchObject({ mode: "fresh" });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).not.toContain("# 会话背景");
    expect(created).toHaveLength(2);
    for (const part of ["# 会话背景", "样品选蓝色", "要两份"]) expect(created[1]).toContain(part);
    expect(await getThread(app, thread.id)).toMatchObject({ agentSession: "S2", agentTurns: 1 });
    await vi.waitFor(() => expect(retired).toEqual(["S1"]));
  });

  it("replaces and keeps a lost session when the caller supplies the full task", async () => {
    const app = await authorizedApp();
    const requests: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path.endsWith("/old/events")) return new Response(null, { status: 404 });
      if (path.endsWith("/v1/sessions")) {
        const first = JSON.parse(String(init?.body)).initial_events[0].contents[0].text;
        expect(first).toBe("角色说明\n\n---\n\n最近的私聊和本轮要求");
        return ok({ id: "new", messages: [{ id: "Q1" }] });
      }
      return stream([["message.completed", {}]]);
    });
    const result = await runBackend(app, profile, {
      cwd: app.home, system: "角色说明", prompt: "最近的私聊和本轮要求", resumeSessionId: "old", persistSession: true,
    }, () => {});
    expect(result.sessionId).toBe("new");
    expect(requests).toEqual(["POST /open-apis/agent/v1/sessions/old/events", "POST /open-apis/agent/v1/sessions", "GET /open-apis/agent/v1/sessions/new/events/Q1"]);
  });

  it.each([true, false])("releases only the replacement of a temporary task (stream succeeds=%s)", async (success) => {
    const app = await authorizedApp();
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (init?.method === "DELETE") { deleted.push(String(url).split("/").at(-1)!); return ok({}); }
      if (String(url).endsWith("/old/events")) return new Response(null, { status: 404 });
      if (String(url).endsWith("/v1/sessions")) {
        expect(JSON.parse(String(init?.body)).initial_events[0].contents[0].text).toBe("角色说明\n\n---\n\n完整任务");
        return ok({ id: "replacement", messages: [{ id: "Q1" }] });
      }
      return success ? stream([["message.completed", {}]]) : new Response(null, { status: 503 });
    });
    const result = runBackend(app, { ...profile, runTimeoutMs: 100 }, { cwd: app.home, system: "角色说明", prompt: "完整任务", resumeSessionId: "old" }, () => {});
    if (success) expect((await result).sessionId).toBe("replacement");
    else await expect(result).rejects.toThrow(/运行总时限/);
    expect(deleted).toEqual(["replacement"]);
  });

  it("cancels the resume POST without starting another request", async () => {
    const app = await authorizedApp();
    const cancel = new AbortController();
    const requests: string[] = [];
    let openingSignal: AbortSignal | null | undefined;
    setDoubaoFetchForTests(async (url, init) => {
      requests.push(new URL(String(url)).pathname);
      openingSignal = init?.signal;
      cancel.abort();
      init?.signal?.throwIfAborted();
      throw new Error("opening POST missed cancellation");
    });
    await expect(runBackend(app, profile, { cwd: app.home, prompt: "任务", signal: cancel.signal, resumeSessionId: "old" }, () => {})).rejects.toThrow("CANCELLED");
    expect(requests).toEqual(["/open-apis/agent/v1/sessions/old/events"]);
    expect(openingSignal?.aborted).toBe(true);
  });

  it.each([
    { resumeSessionId: undefined, persistSession: false },
    { resumeSessionId: "old", persistSession: true },
  ])("collects the receipt after cancellation and releases the new session ($resumeSessionId, keep=$persistSession)", async ({ resumeSessionId, persistSession }) => {
    const app = await authorizedApp();
    const cancel = new AbortController();
    const events: AgentEvent[] = [];
    const operations: string[] = [];
    let readyAtReceipt: number | undefined;
    setDoubaoFetchForTests(async (input, init) => {
      const path = new URL(String(input)).pathname;
      operations.push(`${init?.method} ${path}`);
      if (path.endsWith("/old/events")) return new Response(null, { status: 404 });
      if (path.endsWith("/v1/sessions")) {
        const { uuid } = JSON.parse(String(init?.body));
        expect(events).toContainEqual({ type: "status", text: `正在创建豆包会话（请求 ${uuid}）` });
        // The server has created the session. Its receipt body is still in flight.
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            cancel.abort();
            await Promise.resolve();
            init?.signal?.throwIfAborted();
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ code: 0, data: { id: "late", messages: [{ id: "Q1" }] } })));
            controller.close();
          },
        });
        return new Response(body);
      }
      if (persistSession && init?.method === "DELETE") return new Response(null, { status: 503 });
      if (path.endsWith("/late/events")) expect(JSON.parse(String(init?.body)).events[0].type).toBe("user.interrupt");
      return ok({});
    });
    await expect(runBackend(app, profile, {
      cwd: app.home, prompt: "任务", signal: cancel.signal, resumeSessionId, persistSession,
    }, e => {
      events.push(e);
      if (e.type === "session") dbLater(async () => {
        readyAtReceipt = (await one<{ ready: number }>(app.db, "select ready from session_cleanup where session_id = ?", e.sessionId))?.ready;
      });
    })).rejects.toThrow("CANCELLED");
    expect(readyAtReceipt).toBe(0);
    expect(events).toContainEqual({ type: "session", sessionId: "late", resumed: false });
    expect(operations).toEqual([
      ...(resumeSessionId ? ["POST /open-apis/agent/v1/sessions/old/events"] : []),
      "POST /open-apis/agent/v1/sessions", "POST /open-apis/agent/v1/sessions/late/events", "DELETE /open-apis/agent/v1/sessions/late",
    ]);
    const pending = await one(app.db, "select ready, attempts from session_cleanup where session_id = ?", "late");
    if (persistSession) expect(pending).toMatchObject({ ready: 1, attempts: 1 });
    else expect(pending).toBeUndefined();
  });

  it("records the create request when the receipt deadline expires after cancellation", async () => {
    const app = await authorizedApp();
    const cancel = new AbortController();
    const deadline = new AbortController();
    const events: AgentEvent[] = [];
    let uuid = "";
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      setDoubaoFetchForTests(async (_url, init) => {
        uuid = JSON.parse(String(init?.body)).uuid;
        cancel.abort();
        expect(init?.signal?.aborted).toBe(false);
        return new Response(new ReadableStream({
          pull(controller) {
            deadline.abort(new Error("receipt deadline"));
            controller.error(init?.signal?.reason);
          },
        }));
      });
      await expect(runDoubao(profile, { cwd: app.home, prompt: "任务", signal: cancel.signal }, e => events.push(e), { home: app.home, app: botApp })).rejects.toThrow("CANCELLED");
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(events).toContainEqual({ type: "status", text: `取消时未取得豆包会话 ID（创建请求 ${uuid}）：receipt deadline` });
      expect(events.some(e => e.type === "session")).toBe(false);
    } finally {
      timeout.mockRestore();
    }
  });

  it("interrupts and deletes a temporary session cancelled as soon as its id arrives", async () => {
    const app = await authorizedApp();
    const cancel = new AbortController();
    const operations: string[] = [];
    setDoubaoFetchForTests(async (url, init) => {
      if (String(url).endsWith("/v1/sessions") && init?.method === "POST") return ok({ id: "new", messages: [{ id: "Q1" }] });
      operations.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      if (init?.method === "POST") expect(JSON.parse(String(init.body)).events[0].type).toBe("user.interrupt");
      return ok({});
    });
    await expect(runBackend(app, profile, { cwd: app.home, prompt: "任务", signal: cancel.signal }, (e) => {
      if (e.type === "session") cancel.abort();
    })).rejects.toThrow("CANCELLED");
    expect(operations).toEqual(["POST /open-apis/agent/v1/sessions/new/events", "DELETE /open-apis/agent/v1/sessions/new"]);
  });

  it("refreshes an expiring token and keeps the old refresh token when none comes back", async () => {
    const app = await testApp();
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "old", refreshToken: "r-1", expiresAt: new Date(Date.now() + 60_000).toISOString(), savedAt: "" });
    setDoubaoFetchForTests(async (input, init) => {
      expect(String(input)).toContain("/authen/v2/oauth/token");
      expect(JSON.parse(String(init?.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "r-1", client_id: "cli_bot" });
      return new Response(JSON.stringify({ access_token: "new", expires_in: 7200 }));
    });
    expect(await doubaoAccessToken(app.home, botApp)).toBe("new");
    expect(readDoubaoTokens(app.home).cli_bot.refreshToken).toBe("r-1");
  });

  it("reports which app has the doubao user scopes and whether the saved authorization works", async () => {
    const app = await testApp();
    setDoubaoFetchForTests(async (input) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t" }));
      if (url.includes("/application/v6/applications/"))
        return new Response(JSON.stringify({ code: 0, data: { app: { app_name: "小王的助理", scopes: [{ scope: "doubao:session:write", token_types: ["user"] }, { scope: "doubao:session.event:write", token_types: ["user"] }, { scope: "im:message", token_types: ["tenant"] }] } } }));
      if (url.includes("open.doubao.com")) return ok({ sessions: [], has_more: false });
      throw new Error(url);
    });
    const before = await checkDoubaoApp(app.home, botApp);
    expect(before).toMatchObject({ name: "小王的助理", granted: ["doubao:session:write", "doubao:session.event:write"], missing: ["doubao:session.message.stream:read"], authorized: false });
    // The optional ones too, and one developer-console link that applies for all of them as user scopes.
    expect(before.optional).toContain("doubao:model:read");
    expect(before.optional).not.toContain("doubao:session:write");
    const link = new URL(before.applyLink!);
    expect(link.pathname).toBe("/app/cli_bot/auth");
    expect(link.searchParams.get("token_type")).toBe("user");
    expect(link.searchParams.get("q")!.split(",").sort()).toEqual([...before.missing, ...before.optional].sort());
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "u", expiresAt: future(), savedAt: "" });
    expect((await checkDoubaoApp(app.home, botApp)).authorized).toBe(true);
  });

  it("asks the device authorization for the doubao scopes the app has, all of them when a required one is missing", async () => {
    const app = await testApp();
    const has = ["doubao:session:write", "doubao:session.event:write", "doubao:session.message.stream:read", "doubao:session:read", "doubao:file:write"];
    let enabled = has;
    const asked: string[][] = [];
    setDoubaoFetchForTests(async (input, init) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t" }));
      if (url.includes("/application/v6/applications/")) return new Response(JSON.stringify({ code: 0, data: { app: { scopes: enabled.map((scope) => ({ scope, token_types: ["user"] })) } } }));
      if (url.includes("device_authorization")) {
        asked.push(new URLSearchParams(String(init?.body)).get("scope")!.split(" "));
        return new Response(JSON.stringify({ error: "invalid_scope" }));
      }
      throw new Error(url);
    });
    await expect(authorizeDoubao(app.home, botApp, () => {})).rejects.toThrow(/invalid_scope/);
    expect(asked[0].sort()).toEqual([...has, "offline_access"].sort());
    enabled = has.slice(1);
    await expect(authorizeDoubao(app.home, botApp, () => {})).rejects.toThrow(/invalid_scope/);
    expect(asked[1].sort()).toEqual([...DOUBAO_SCOPES, "offline_access"].sort());
  });

  it("says how to authorize when there is no token, and classifies rate limits as retryable", async () => {
    const app = await testApp();
    await expect(runDoubao(profile, { cwd: app.home, prompt: "hi" }, () => {}, { home: app.home, app: botApp })).rejects.toThrow(/omem doubao auth/);
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "u", expiresAt: future(), savedAt: "" });
    setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 429001, msg: "rate limited", data: null }), { status: 429 }));
    const err = await runDoubao(profile, { cwd: app.home, prompt: "hi" }, () => {}, { home: app.home, app: botApp }).catch((e) => e);
    const { isRetryableAgentError } = await import("../../../../src/kernel/agent/run/runner.ts");
    expect(isRetryableAgentError(err)).toBe(true);
  });
});
