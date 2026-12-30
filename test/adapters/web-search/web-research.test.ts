import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { App } from "../../../src/core/app.ts";
import { run, one } from "../../../src/core/db.ts";
import { setWebFetchForTests } from "../../../src/adapters/web-search/http.ts";
import { setWebKey } from "../../../src/adapters/web-search/keys.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { webReady, webSettings } from "../../../src/adapters/web-search/service.ts";
import { startWebResearch, researchStatus, pollWebResearch } from "../../../src/adapters/web-search/research.ts";
import { createRun, runUser, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { sourceText } from "../../../src/context/sources/store.ts";
import { createUser, addMember, removeMember } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { memberToolAccess } from "../../../src/kernel/identity/tools.ts";
import { callTool } from "../../../src/agents/tools.ts";
const apps: App[] = [];
async function setup(provider = "exa") {
  const app = await testApp(); apps.push(app); app.config.web.search.providers = [{ id: provider, enabled: true }]; setWebKey(app.home, provider, "fake-key");
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const origin = await createRun(app, { userId: "owner", kind: "ask", title: "research", spaceId: "personal", input: { spec: "assistant", threadId: thread.id } });
  return { app, thread, origin };
}
const input = (id: string) => ({ question: "Compare databases", depth: "standard" as const, spaceId: "personal", userId: "owner", runId: id });
const due = (app: App, id: string) => run(app.db, "update web_research_tasks set next_poll_at='2000-01-01T00:00:00Z' where id=?", id);
afterEach(() => { setWebFetchForTests(null); apps.splice(0).forEach(app => app.db.close()); });

describe("persistent research tasks", () => {
  it("starts, polls, writes work source and wakes only once", async () => {
    const { app, origin } = await setup(); const f = vi.fn(async () => Response.json({ id: "remote-1" })); setWebFetchForTests(f);
    const task = await startWebResearch(app, input(origin.id)); expect(task).toMatchObject({ status: "pending", estimatedUsd: 0.1 });
    const wake = vi.fn(); await due(app, task.id);
    f.mockImplementation(async () => Response.json({ status: "running" })); await pollWebResearch(app, { wake }); expect(wake).not.toHaveBeenCalled();
    await due(app, task.id); f.mockImplementation(async () => Response.json({ status: "completed", output: { text: "# Comparison\nDatabases differ. [Official](https://example.com)", grounding: [{ citations: [{ title: "Official", url: "https://example.com" }] }] } }));
    await pollWebResearch(app, { wake }); const done = await researchStatus(app, task.id, "owner"); expect(done).toMatchObject({ status: "completed", reportId: expect.any(String), deliveredAt: expect.any(String) });
    expect(await sourceText(app, done.reportId!)).toContain("## 来源"); expect(await sourceText(app, done.reportId!)).toContain("https://example.com");
    expect((await one<{ uri: string }>(app.db, "select uri from sources where id=?", done.reportId!))!.uri).toBe(`work/research/${task.id}.md`);
    expect(wake).toHaveBeenCalledTimes(1); expect(wake.mock.calls[0][1]).toMatchObject({ conversationId: task.threadId });
    await pollWebResearch(app, { wake }); expect(wake).toHaveBeenCalledTimes(1);
  });
  it("报告路径在调研期间被占用，结算时保留已有正文", async () => {
    const { app, origin } = await setup();
    const f = vi.fn(async () => Response.json({ id: "remote-1" }));
    setWebFetchForTests(f);
    const task = await startWebResearch(app, input(origin.id));
    const saved = await writeWorkFile(app, { spaceId: "personal", path: `research/${task.id}.md`, text: "人工核对过的内容" });
    await due(app, task.id);
    f.mockImplementation(async () => Response.json({ status: "completed", output: { text: "旧版报告" } }));
    await pollWebResearch(app, { wake: vi.fn() });
    expect(await researchStatus(app, task.id, "owner")).toMatchObject({ status: "failed", error: expect.stringContaining("未覆盖") });
    expect(await sourceText(app, saved.id)).toBe("人工核对过的内容");
  });
  it("keeps usable citations and settles the rest of the batch when a report is malformed", async () => {
    const { app, origin } = await setup();
    let starts = 0;
    setWebFetchForTests(async () => Response.json({ id: `remote-${++starts}` }));
    const tasks = [];
    for (let i = 0; i < 3; i++) {
      const task = await startWebResearch(app, input(origin.id));
      await run(app.db, "update web_research_tasks set next_poll_at=? where id=?", `200${i}-01-01`, task.id);
      tasks.push(task);
    }
    const poll = vi.fn(async (url: RequestInfo | URL) => {
      const output = String(url).endsWith("remote-1") ? {
        text: "See [Source](https://example.com/).",
        grounding: [null, {}, { citations: [null, { url: "https://example.com/", title: 42 }, { url: "invalid" }] }],
      } : { text: String(url).endsWith("remote-2") ? { content: "bad format" } : "Report" };
      return Response.json({ status: "completed", output });
    });
    setWebFetchForTests(poll);
    const wake = vi.fn();
    await pollWebResearch(app, { wake });
    const first = await researchStatus(app, tasks[0].id, "owner");
    expect(first.status).toBe("completed");
    const sources = (await sourceText(app, first.reportId!)).split("## 来源")[1];
    expect(sources.trim()).toBe("- [https://example.com/](https://example.com/)");
    expect(await researchStatus(app, tasks[1].id, "owner")).toMatchObject({ status: "failed", reportId: null });
    expect((await researchStatus(app, tasks[2].id, "owner")).status).toBe("completed");
    await pollWebResearch(app, { wake });
    expect(poll).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledTimes(3);
  });
  it("fails an invalid remote id without polling or resubmitting the task", async () => {
    const { app, origin } = await setup();
    const start = vi.fn(async () => Response.json({ id: "   " }));
    setWebFetchForTests(start);
    const task = await startWebResearch(app, input(origin.id));
    expect(task).toMatchObject({ status: "failed", error: "提供方没有返回任务编号" });
    const wake = vi.fn();
    await due(app, task.id);
    await pollWebResearch(app, { wake });
    expect(start).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
  });
  it("queues the existing wake mechanism atomically without starting an agent", async () => {
    const { app, origin, thread } = await setup(); setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const task = await startWebResearch(app, input(origin.id)); await due(app, task.id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    await pollWebResearch(app);
    const wake = (await one<{ id: string }>(app.db, "select id from runs where kind='wake' and parent_id=?", origin.id))!;
    expect(await getRun(app, wake.id)).toMatchObject({ status: "queued", input: { target: { conversationId: thread.id } } });
    await pollWebResearch(app);
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs where kind='wake' and parent_id=?", origin.id))!.n).toBe(1);
  });
  it("survives reopening the database without resubmitting", async () => {
    let { app, origin } = await setup(); setWebFetchForTests(async () => Response.json({ id: "remote-1" })); const task = await startWebResearch(app, input(origin.id)); await due(app, task.id);
    const home = app.home; apps.splice(apps.indexOf(app), 1); app.db.close(); app = await App.open(home); apps.push(app);
    const f = vi.fn(async (_url: RequestInfo | URL) => Response.json({ status: "completed", output: { text: "Report", grounding: [] } })); setWebFetchForTests(f);
    const wake = vi.fn(); await pollWebResearch(app, { wake }); expect((await researchStatus(app, task.id, "owner")).status).toBe("completed");
    expect(f.mock.calls[0][0]).toBe("https://api.exa.ai/agent/runs/remote-1"); expect(wake).toHaveBeenCalledTimes(1);
  });
  it("times out and wakes on provider failures", async () => {
    const { app, origin } = await setup(); setWebFetchForTests(async () => Response.json({ id: "remote-1" })); const task = await startWebResearch(app, input(origin.id));
    await run(app.db, "update web_research_tasks set expires_at='2000-01-01',next_poll_at='2000-01-01' where id=?", task.id);
    const wake = vi.fn(); await pollWebResearch(app, { wake }); expect((await researchStatus(app, task.id, "owner")).status).toBe("timeout"); expect(wake.mock.calls[0][3]).toContain("超时");
    const second = await startWebResearch(app, input(origin.id)); await due(app, second.id); setWebFetchForTests(async () => Response.json({ status: "failed" }));
    await pollWebResearch(app, { wake }); expect((await researchStatus(app, second.id, "owner")).status).toBe("failed"); expect(wake).toHaveBeenCalledTimes(2);
  });
  it("retains transient failures and retries polling instead of creating a second remote job", async () => {
    const { app, origin } = await setup(); setWebFetchForTests(async () => Response.json({ id: "remote-1" })); const task = await startWebResearch(app, input(origin.id)); await due(app, task.id);
    const f = vi.fn(async () => new Response("rate", { status: 429 })); setWebFetchForTests(f); const wake = vi.fn(); await pollWebResearch(app, { wake });
    expect(await researchStatus(app, task.id, "owner")).toMatchObject({ status: "pending", error: "提供方返回 HTTP 429" }); expect(wake).not.toHaveBeenCalled();
  });
  it("rejects task and monthly budget before sending, including concurrent starts", async () => {
    const { app, origin } = await setup(); const f = vi.fn(async () => Response.json({ id: "remote-1" })); setWebFetchForTests(f);
    app.config.web.search.research.perTaskUsd = 0.01;
    await expect(startWebResearch(app, input(origin.id))).rejects.toThrow("ask_user"); expect(f).not.toHaveBeenCalled();
    app.config.web.search.research.perTaskUsd = 1; app.config.web.search.research.monthlyUsd = 0.1;
    const result = await Promise.allSettled([startWebResearch(app, input(origin.id)), startWebResearch(app, input(origin.id))]);
    expect(result.map(x => x.status).sort()).toEqual(["fulfilled", "rejected"]); expect(f).toHaveBeenCalledTimes(1);
  });
  it("blocks questions, members' defaults and guests; status cannot cross space/user", async () => {
    const { app, origin } = await setup(); const f = vi.fn(async () => Response.json({ id: "remote-1" })); setWebFetchForTests(f);
    app.config.web.search.blockTerms = ["private-token"]; await expect(startWebResearch(app, { ...input(origin.id), question: "PRIVATE-TOKEN" })).rejects.toThrow("通用说法"); expect(f).not.toHaveBeenCalled();
    const task = await startWebResearch(app, input(origin.id)); await expect(Promise.resolve().then(() => researchStatus(app, task.id, "owner", []))).rejects.toThrow("找不到");
    await createUser(app, { id: "member-a", name: "User A", role: "member" }); await createSpace(app, { id: "project-a", name: "Project A" }); await addMember(app, "project-a", "member-a", "editor");
    for (const members of ["off", "search", "all"] as const) {
      app.config.web.search.members = members;
      expect("deniedCapability" in await (await memberToolAccess(app, "member-a"))("web_research")).toBe(members !== "all");
    }
    await expect(() => researchStatus(app, task.id, "member-a")).rejects.toThrow("找不到");
    const ctx = { userId: "owner", app, runId: origin.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    for (const role of ["guest", "gatekeeper"]) expect((await callTool({ ...ctx, role }, "web_research", { question: "q" })).isError).toBe(true);
  });
  it("rejects other users' origins and inaccessible origin, conversation or report spaces before sending", async () => {
    const { app, origin } = await setup(); app.config.web.search.members = "all";
    await createUser(app, { id: "member-a", name: "User A", role: "member" });
    await createSpace(app, { id: "project-a", name: "Project A" }); await addMember(app, "project-a", "member-a", "editor");
    const memberThread = await createThread(app, { spaceId: "project-a", channel: "web", userId: "member-a" });
    const foreignThread = await createThread(app, { spaceId: "project-a", channel: "web", userId: "owner" });
    const inaccessibleThread = await createThread(app, { spaceId: "personal", channel: "web", userId: "member-a" });
    const worker = (spaceId: string, threadId: string, userId = "member-a") => createRun(app, { kind: "agent", title: "Research", spaceId, userId, input: { spec: "researcher", threadId } });
    const f = vi.fn(async () => Response.json({ id: "remote-1" })); setWebFetchForTests(f);
    const ctx = { app, spaceId: "project-a", spaces: ["project-a"], writable: ["project-a"], tools: new Set(["web_research"]), actor: "agent" as const, role: "researcher", userId: "member-a" };
    for (const r of [origin, await worker("project-a", memberThread.id, "owner"), await worker("personal", memberThread.id), await worker("project-a", foreignThread.id), await worker("project-a", inaccessibleThread.id)]) {
      const result = await callTool({ ...ctx, runId: r.id }, "web_research", { question: "Compare databases" });
      expect(result.isError).toBe(true);
    }
    const valid = await worker("project-a", memberThread.id);
    const forbidden = await callTool({ ...ctx, runId: valid.id, spaceId: "personal", spaces: null, writable: undefined }, "web_research", { question: "Compare databases" });
    expect(forbidden.isError).toBe(true);
    expect(f).not.toHaveBeenCalled(); expect((await one<{ n: number }>(app.db, "select count(*) n from web_research_tasks"))!.n).toBe(0);
  });
  it("rechecks access before filing member reports and before each delivery attempt", async () => {
    const { app } = await setup();
    app.config.web.search.members = "all";
    const userId = "member-a", spaceId = "project-a", originSpace = "project-b";
    await createUser(app, { id: userId, name: "User A", role: "member" });
    for (const id of [spaceId, originSpace]) {
      await createSpace(app, { id, name: id });
      await addMember(app, id, userId, "editor");
    }
    const thread = await createThread(app, { spaceId: originSpace, channel: "web", userId });
    const origin = await createRun(app, { kind: "ask", title: "Research", spaceId: originSpace, userId, input: { threadId: thread.id } });
    const start = async () => {
      setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
      const task = await startWebResearch(app, { ...input(origin.id), userId, spaceId });
      await due(app, task.id);
      setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report" } }));
      return task.id;
    };
    const wake = vi.fn();
    const ok = await start();
    await pollWebResearch(app, { wake });
    expect(await researchStatus(app, ok, userId)).toMatchObject({ status: "completed", deliveredAt: expect.any(String) });
    expect(wake).toHaveBeenCalledOnce();
    wake.mockClear();

    const denied = await start();
    await removeMember(app, spaceId, userId);
    await pollWebResearch(app, { wake });
    expect(await researchStatus(app, denied, "owner")).toMatchObject({
      status: "failed", error: expect.stringContaining("权限"), reportId: null, deliveryCancelledAt: expect.any(String),
    });
    expect(await one(app.db, "select id from sources where space_id=? and uri=?", spaceId, `work/research/${denied}.md`)).toBeFalsy();
    expect(wake).not.toHaveBeenCalled();

    await addMember(app, spaceId, userId, "editor");
    const retry = await start();
    await pollWebResearch(app, { wake: () => { throw new Error("try again"); } });
    expect((await researchStatus(app, retry, userId)).deliveryError).toBe("try again");
    await removeMember(app, originSpace, userId);
    await run(app.db, "update web_research_tasks set next_delivery_at='2000-01-01' where id=?", retry);
    await pollWebResearch(app, { wake });
    expect(await researchStatus(app, retry, userId)).toMatchObject({
      status: "completed", reportId: expect.any(String), deliveredAt: null, deliveryCancelledAt: expect.any(String), nextDeliveryAt: null,
    });
    expect(wake).not.toHaveBeenCalled();
  });
  it("estimates Tavily's remaining credits from research cost", async () => {
    const { app, origin } = await setup("tavily"); app.config.web.search.research.perTaskUsd = 2;
    setWebFetchForTests(async () => Response.json({ request_id: "remote-1" }));
    await startWebResearch(app, input(origin.id));
    expect((await webSettings(app)).providers.find(p => p.id === "tavily")!.freeRemaining).toEqual({ unit: "credits", amount: 750 });
  });
  it("requires Gemini's existing AI key and rejects unsupported domain constraints", async () => {
    const { app, origin } = await setup("gemini"); expect(webReady(app, "research")).toBe(false);
    app.config.ai.providers.push({ id: "google-ai", name: "Google AI", kind: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", backends: [] });
    setKey(app.home, "google-ai", "fake-google-key"); expect(webReady(app, "research")).toBe(true);
    app.config.web.search.research.perTaskUsd = 5;
    await expect(startWebResearch(app, { ...input(origin.id), domains: ["example.com"] })).rejects.toThrow("域名");
    setWebFetchForTests(async () => Response.json({ id: "google-1" })); expect((await startWebResearch(app, input(origin.id))).provider).toBe("gemini");
  });
  it("does not reissue an ambiguous creation after restart; failed deliveries remain pending", async () => {
    const { app, origin } = await setup(); setWebFetchForTests(async () => Response.json({ id: "remote-1" })); const task = await startWebResearch(app, input(origin.id));
    await run(app.db, "update web_research_tasks set status='starting',remote_id=null,next_poll_at='2000-01-01' where id=?", task.id);
    const f = vi.fn(async () => Response.json({ id: "wrong" })); setWebFetchForTests(f);
    await pollWebResearch(app, { wake: () => { throw new Error("delivery failed"); } });
    expect(await researchStatus(app, task.id, "owner")).toMatchObject({ status: "failed", deliveredAt: null, deliveryError: "delivery failed" }); expect(f).not.toHaveBeenCalled();
    const wake = vi.fn(); await pollWebResearch(app, { wake }); expect(wake).not.toHaveBeenCalled();
    await run(app.db, "update web_research_tasks set next_delivery_at='2000-01-01' where id=?", task.id);
    await pollWebResearch(app, { wake }); expect(wake).toHaveBeenCalledTimes(1);
    expect((await researchStatus(app, task.id, "owner")).deliveryError).toBeNull();
  });
  it("isolates each delivery failure, rolls back its wake and persists retries across restart without blocking later reports", async () => {
    let { app, origin } = await setup();
    setWebFetchForTests(async () => Response.json({ id: "remote-1" }));
    const old = [];
    for (let i = 0; i < 4; i++) old.push(await startWebResearch(app, input(origin.id)));
    const next = await startWebResearch(app, input(origin.id));
    await run(app.db, "update web_research_tasks set next_poll_at='2000-01-01' where id<>?", next.id);
    await run(app.db, "update web_research_tasks set next_poll_at='2001-01-01' where id=?", next.id);
    setWebFetchForTests(async () => Response.json({ status: "completed", output: { text: "Report", grounding: [] } }));
    const failedWake = vi.fn(async () => {
      await createRun(app, { userId: await runUser(app, origin.id), kind: "wake", title: "Rolled back wake", parentId: origin.id });
      throw new Error("temporary delivery failure");
    });
    await pollWebResearch(app, { wake: failedWake });
    expect(failedWake).toHaveBeenCalledTimes(4);
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs where title='Rolled back wake'"))!.n).toBe(0);
    for (const task of old) {
      const state = await researchStatus(app, task.id, "owner");
      expect(state).toMatchObject({ status: "completed", deliveredAt: null, reportId: expect.any(String), deliveryError: "temporary delivery failure" });
      expect(Date.parse(state.nextDeliveryAt!) - Date.now()).toBeGreaterThan(50_000);
    }
    const home = app.home; apps.splice(apps.indexOf(app), 1); app.db.close(); app = await App.open(home); apps.push(app);
    const wake = vi.fn(); await pollWebResearch(app, { wake });
    expect(wake).toHaveBeenCalledTimes(1); expect(wake.mock.calls[0][2].id).toBe(next.id);
    expect((await researchStatus(app, next.id, "owner")).deliveredAt).toEqual(expect.any(String));
    await pollWebResearch(app, { wake }); expect(wake).toHaveBeenCalledTimes(1);
    await run(app.db, "update web_research_tasks set next_delivery_at='2000-01-01' where delivered_at is null");
    await pollWebResearch(app, { wake }); expect(wake).toHaveBeenCalledTimes(5);
    for (const task of old) expect(await researchStatus(app, task.id, "owner")).toMatchObject({ deliveredAt: expect.any(String), deliveryError: null });
  });
});
