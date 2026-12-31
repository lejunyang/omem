import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { testHome } from "../../helpers.ts";
import { boot } from "../../../src/main.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { dropWorktreeSpace } from "../../../src/loops/coding/branch/worktree-index.ts";
import { accessibleSpaces, addMember, createApiToken, createUser, personalSpaceId, scopeFor } from "../../../src/core/users.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { sandboxData } from "../../../src/kernel/agent/sandbox/sandbox-data.ts";
import { sweepJudge } from "../../../src/loops/improve/outcome-review.ts";
import { createRun, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { can, canReadRun, spacesWith } from "../../../src/kernel/identity/permissions.ts";
import { cardRunAccount, runSpaceLimit } from "../../../src/kernel/identity/run-subjects.ts";
import { sourceVisible, visibleHits } from "../../../src/kernel/identity/visibility.ts";
import { sharesFor } from "../../../src/kernel/peers/federation.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";

describe("personal space visibility", async () => {
  const home = await testHome();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => {
    await server.close();
    stopWorker();
    app.db.close();
    await setImmediate();
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const member = (await createUser(app, { id: "reader", name: "小林" })).id;
  const admin = (await createUser(app, { id: "manager", name: "小王", role: "admin" })).id;
  const personal = personalSpaceId(member);
  const team = (await createSpace(app, { id: "shared", name: "项目 A" })).id;
  await addMember(app, team, member, "reader");
  const tokens = new Map(await seqMap(["owner", member, admin], async id => [id, await createApiToken(app, id)]));
  const headers = (user: string) => ({ authorization: `Bearer ${tokens.get(user)}` });
  const get = (url: string, user = "owner") => server.inject({ url, headers: headers(user) });
  const change = (user: string, enabled: boolean) => server.inject({ method: "PUT", url: "/api/settings", headers: headers(user),
    payload: { members: { ownerSeesPersonal: enabled } } });
  const secret = "私人阅读摘录";
  const src = await upsertSource(app, { spaceId: personal, kind: "note", uri: "note:private", title: secret, text: secret });
  const shared = await upsertSource(app, { spaceId: team, kind: "note", uri: "note:shared", title: "共享笔记", text: "共享笔记" });
  const memory = await remember(app, { spaceId: personal, kind: "fact", content: secret, tags: ["摘录"] });
  const item = await upsertItem(app, undefined, { userId: member, spaceId: personal, title: secret, kind: "decision" });
  await writePage(app, personal, "private", { meta: { title: secret }, body: secret });
  const initial = app.config.members.ownerSeesPersonal;
  beforeEach(() => { app.config.members.ownerSeesPersonal = false; });

  it("keeps the installation default and persists only the owner's choice", async () => {
    expect(initial).toBe(true);
    expect((await change(admin, true)).statusCode).toBe(403);
    expect((await change(member, true)).statusCode).toBe(403);
    expect((await change("owner", true)).statusCode).toBe(200);
    expect(await accessibleSpaces(app, "owner")).toBeNull();
    expect((await get(`/api/sources/${src.id}`)).statusCode).toBe(200);
    expect((await get(`/api/sources/${src.id}`, admin)).statusCode).toBe(404);
    expect((await get("/api/auth/account", member)).json().ownerSeesPersonal).toBe(true);
    expect((await change("owner", false)).statusCode).toBe(200);
    expect(loadConfig(home).members.ownerSeesPersonal).toBe(false);
    expect((await get("/api/auth/account", member)).json().ownerSeesPersonal).toBe(false);
    expect(loadConfig(home).members.assist).toEqual(app.config.members.assist);
    expect((await get(`/api/sources/${src.id}`)).statusCode).toBe(404);
  });

  it("主人默认收起成员个人空间，记忆页先过滤再搜索和计数，权限和成员自己的列表不变", async () => {
    const display = (user: string, hidden: boolean) => server.inject({ method: "PUT", url: "/api/settings", headers: headers(user),
      payload: { members: { hideMemberPersonalSpaces: hidden } } });
    const menu = async (user = "owner") => (await get("/api/spaces", user)).json<{ id: string; hiddenInNavigation?: boolean }[]>()
      .filter(s => !s.hiddenInNavigation).map(s => s.id);
    const page = (path: string, user = "owner") => get(`/api/${path}${path.includes("?") ? "&" : "?"}view=memory`, user);
    expect((await change("owner", true)).statusCode).toBe(200);
    expect(app.config.members.hideMemberPersonalSpaces).toBe(true);
    expect((await display(admin, false)).statusCode).toBe(403);
    expect((await display(member, false)).statusCode).toBe(403);
    expect(await menu()).toEqual(expect.arrayContaining(["personal", team]));
    expect(await menu()).not.toContain(personal);
    expect(await menu(member)).toContain(personal);
    expect((await page("memories", member)).body).toContain(memory.id);
    expect(await accessibleSpaces(app, "owner")).toBeNull();
    expect((await get(`/api/memories/${memory.id}`)).statusCode).toBe(200);
    expect((await get("/api/memories")).body).toContain(memory.id);
    const paths = ["memories", "memories?q=" + encodeURIComponent(secret), "memory-folders", "memory-recall-stats"];
    for (const path of paths) {
      const result = await page(path);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.body).not.toContain(personal);
    }
    expect((await page("memory-recall-stats")).json().stats.total).toBe(0);
    expect((await page("memory-quality")).json().pending).toBe(0);
    expect((await page("memory-tags")).json()).toEqual([]);
    expect((await page(`memories?space=${personal}`)).json()).toEqual([]);
    expect((await page(`memory-tags?space=${personal}`)).json()).toEqual([]);
    expect((await display("owner", false)).statusCode).toBe(200);
    expect(loadConfig(home).members.hideMemberPersonalSpaces).toBe(false);
    expect(await menu()).toContain(personal);
    for (const path of paths) expect((await page(path)).body, path).toContain(personal);
    expect((await page("memory-recall-stats")).json().stats.total).toBe(1);
    expect((await page("memory-quality")).json().pending).toBe(1);
    expect((await page("memory-tags")).json()).toEqual([{ tag: "摘录", n: 1 }]);
    expect((await change("owner", false)).statusCode).toBe(200);
    expect(await menu()).not.toContain(personal);
    expect((await page("memories")).body).not.toContain(memory.id);
    expect((await display("owner", true)).statusCode).toBe(200);
  });

  it("separates instance administration from grants on other personal spaces", async () => {
    expect(await can(app, "owner", "users.manage")).toBe(true);
    for (const perm of ["space.read", "source.write", "memory.write", "wiki.write", "capture.route", "space.manage"] as const) {
      expect(await can(app, "owner", perm, personal)).toBe(false);
      expect(await spacesWith(app, "owner", perm)).not.toContain(personal);
      expect(await can(app, "owner", perm, "personal")).toBe(true);
      expect(await can(app, "owner", perm, team)).toBe(true);
    }
    expect(await can(app, "owner", "runs.view", personal)).toBe(false);
    expect(await can(app, "owner", "runs.view", team)).toBe(true);
    expect(await can(app, member, "space.manage", personal)).toBe(true);
    expect(await accessibleSpaces(app, member)).not.toContain("personal");
    expect(await scopeFor(app, "owner", [personal, team])).toEqual([team]);
    const me = (await get("/api/me")).json();
    for (const list of [me.spaces, me.writes, me.manages, me.wiki, me.spaceCaps["sources.view"], me.ownSpaceCaps["items.view"]]) {
      expect(list).toContain(team);
      expect(list).not.toContain(personal);
    }
    expect((await sharesFor(app, "owner")).map(s => s.space)).not.toContain(personal);
    expect((await sharesFor(app, "owner")).map(s => s.space)).toContain(team);
  });

  it("denies direct reads and writes, including owner-only endpoints", async () => {
    for (const path of [`/api/sources/${src.id}`, `/api/items/${item.id}`, `/api/memories/${memory.id}`, `/api/wiki/${personal}/page/private`,
      `/api/spaces/${personal}`, `/api/wiki/${personal}`, `/api/sources?space=${personal}`]) {
      const denied = await get(path);
      expect([403, 404], path).toContain(denied.statusCode);
      expect(denied.body).not.toContain(secret);
      expect((await get(path, member)).statusCode, path).toBe(200);
    }
    for (const [method, url, payload] of [
      ["PATCH", `/api/spaces/${personal}`, { name: "改名" }], ["DELETE", `/api/spaces/${personal}`, undefined],
      ["POST", "/api/ask", { space: personal, text: "读一下" }], ["POST", "/api/memories", { space: personal, kind: "fact", content: "草稿" }],
    ] as const) {
      const denied = await server.inject({ method, url, headers: headers("owner"), payload });
      expect([403, 404], url).toContain(denied.statusCode);
    }
    expect((await get(`/api/sources/${shared.id}`)).statusCode).toBe(200);
  });

  it("编辑器对话只续当前账号在同一空间的网页会话", async () => {
    const options = await get("/api/ask/options", member);
    expect(options.statusCode).toBe(200);
    expect(options.json().personalSpace).toBe(personal);
    const shared = await createThread(app, { userId: member, channel: "web", spaceId: team });
    const cli = await createThread(app, { userId: member, channel: "cli", spaceId: team });
    const send = (user: string, conversationId: string, space: string) => server.inject({
      method: "POST", url: "/api/ask", headers: headers(user),
      payload: { text: "/help", conversationId, space, editor: { context: "项目 A" } },
    });
    expect((await send(admin, shared.id, team)).statusCode).toBe(409);
    expect((await send(member, cli.id, team)).statusCode).toBe(409);
    expect((await send(member, shared.id, personal)).statusCode).toBe(409);
    expect((await send(member, shared.id, team)).statusCode).toBe(200);
  });

  it("filters catalogs before limits and hides personal sources from search and home", async () => {
    expect(await sourceVisible(app, "owner", src.id)).toBe(false);
    const hit = { sourceId: src.id, snippet: secret };
    expect(await visibleHits(app, "owner", [hit, { spaceId: personal, snippet: secret, type: "memory" }])).toEqual([]);
    for (const url of ["/api/spaces", "/api/home", "/api/memories", "/api/items", "/api/sources", "/api/search?q=" + encodeURIComponent(secret)]) {
      const result = await get(url);
      expect(result.statusCode, url).toBe(200);
      expect(result.body, url).not.toContain(secret);
      expect(result.body, url).not.toContain(personal);
    }
    const catalog = (await get("/api/sources?limit=1")).json();
    expect(catalog.total).toBe(1);
    expect(catalog.sources[0].id).toBe(shared.id);
  });

  it("hides private messages and membership metadata, preserving the member's own conversation", async () => {
    const thread = await createThread(app, { userId: member, channel: "web", spaceId: personal, title: secret });
    const msg = await addMessage(app, thread.id, "user", secret, null, { command: true });
    for (const path of [`/api/messages/${msg}`, `/api/conversations/${thread.id}`]) {
      expect((await get(path)).statusCode).toBe(404);
      expect((await get(path, member)).body).toContain(secret);
    }
    expect((await get("/api/users")).body).not.toContain(personal);
    expect((await server.inject({ method: "DELETE", url: `/api/conversations/${thread.id}`, headers: headers("owner") })).statusCode).toBe(404);
    expect((await get(`/api/messages/${msg}`, member)).body).toContain(secret);
  });

  it("applies coverage to batch edits, sandbox data and global sweeps", async () => {
    const edit = await server.inject({ method: "POST", url: "/api/sources/attention", headers: headers("owner"),
      payload: { filter: { ids: [src.id, shared.id] }, level: null, dryRun: true } });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().matched).toBe(1);
    expect(edit.body).not.toContain(secret);
    const link = await server.inject({ method: "POST", url: `/api/spaces/${team}/related`, headers: headers("owner"), payload: { space: personal } });
    expect(link.statusCode).toBe(403);
    expect((await sandboxData(app, "owner")).spaces).not.toContain(personal);
    expect((await sandboxData(app, "owner")).spaces).toContain(team);
    expect((await sweepJudge(app)).blocked).toContain("全库回扫");
  });

  it("refuses to prepare a queued job in a personal space after losing access", async () => {
    app.config.members.ownerSeesPersonal = true;
    const job = await createRun(app, { userId: "owner", kind: "ask", spaceId: personal, title: "整理摘录" });
    app.config.members.ownerSeesPersonal = false;
    await expect(() => prepareRun(app, { runId: job.id, actor: { role: "assistant" }, spaceId: personal })).rejects.toThrow("空间不存在");
    await expect(() => prepareRun(app, { userId: member, runId: null, actor: { role: "assistant" }, spaceId: "personal" })).rejects.toThrow("空间不存在");
  });

  it("restricts an existing event stream without reconnecting", async () => {
    app.config.members.ownerSeesPersonal = true;
    const job = await createRun(app, { userId: member, kind: "ask", spaceId: personal, title: secret });
    const abort = new AbortController();
    const response = await fetch(app.baseUrl + "/api/events", { signal: abort.signal, headers: headers("owner") });
    const reader = response.body!.getReader();
    const until = async (marker: string) => {
      let data = "";
      while (!data.includes(marker)) {
        const part = await reader.read();
        if (part.done) throw new Error("event stream closed");
        data += new TextDecoder().decode(part.value);
      }
      return data;
    };
    try {
      await app.emit({ type: "run", runId: job.id, status: "before" });
      await until("before");
      app.config.members.ownerSeesPersonal = false;
      await app.emit({ type: "run", runId: job.id, status: "hidden" });
      await app.emit({ type: "changed", entity: "source", id: src.id });
      await app.emit({ type: "changed", entity: "item", id: item.id });
      await app.emit({ type: "changed", entity: "space", id: personal });
      await app.emit({ type: "changed", entity: "space", id: team });
      const events = await until(team);
      for (const key of [job.id, src.id, item.id, personal]) expect(events).not.toContain(key);
    } finally { abort.abort(); }
  });

  it("清理临时索引后仍能回查同期交办，点名只读索引的运行不扩大到仓库", async () => {
    const repo = (await createSpace(app, { id: "shop", name: "示例仓库", kind: "repo" })).id;
    const index = (await createSpace(app, { id: "checkout", name: "临时索引", kind: "worktree" })).id;
    await updateSpace(app, index, { settings: { repo, runId: "example" } });
    const base = { userId: admin, kind: "code" as const, spaceId: team, title: "另一项交办" };
    const thread = { id: "example", userId: admin, spaceId: team };
    const job = await createRun(app, { ...base, input: { conversationId: thread.id } });
    const restricted = await createRun(app, { ...base, input: { conversationId: thread.id, spaces: [team] } });
    const limited = await createRun(app, { ...base, input: { spaces: [index] } });
    expect(await runSpaceLimit(app, limited.id)).toEqual([index]);
    expect(await canReadRun(app, admin, job.id)).toBe(true);
    expect((await cardRunAccount(app, job.id, thread))?.userId).toBe(admin);
    expect(await cardRunAccount(app, restricted.id, thread)).toBeNull();
    await dropWorktreeSpace(app, index);
    expect(await canReadRun(app, admin, job.id)).toBe(true);
    expect(await runSpaceLimit(app, job.id)).toContain(repo);
    expect(await canReadRun(app, member, job.id)).toBe(false);
    expect(await canReadRun(app, admin, limited.id)).toBe(false);
  });

  it("rechecks active tool tokens and mixed run history after a change", async () => {
    app.config.members.ownerSeesPersonal = true;
    const token = issueToolToken({ userId: "owner", runId: null, spaceId: team, spaces: null, tools: null, actor: "user" });
    const previous = await createRun(app, { userId: "owner", kind: "ask", spaceId: team, title: "旧的全库任务" });
    const mixed = await createRun(app, { userId: member, kind: "ask", spaceId: team, title: secret, input: { spaces: [personal, team] } });
    const restricted = await createRun(app, { userId: member, kind: "ask", spaceId: team, title: "共享任务", input: { spaces: [team] } });
    const tool = async (name: string, args = {}) => callTool((await toolContextForToken(app, token))!, name, args);
    expect((await tool("read_source", { source: src.id })).text).toContain(secret);
    expect(await canReadRun(app, "owner", mixed.id)).toBe(true);
    app.config.members.ownerSeesPersonal = false;
    expect(await runSpaceLimit(app, previous.id)).not.toContain(personal);
    expect(await canReadRun(app, "owner", previous.id)).toBe(false);
    expect(await canReadRun(app, "owner", mixed.id)).toBe(false);
    expect(await canReadRun(app, "owner", restricted.id)).toBe(true);
    expect(await canReadRun(app, member, mixed.id)).toBe(true);
    expect((await get(`/api/runs/${mixed.id}`)).statusCode).toBe(404);
    expect((await get("/api/runs")).body).not.toContain(secret);
    expect((await tool("list_spaces")).text).not.toContain(personal);
    expect((await tool("read_source", { source: src.id })).isError).toBe(true);
    const next = await createRun(app, { userId: "owner", kind: "ask", spaceId: team, title: "新的任务" });
    expect(await canReadRun(app, "owner", next.id)).toBe(true);
    app.config.members.ownerSeesPersonal = true;
    expect(await runSpaceLimit(app, next.id)).not.toContain(personal);
  });
});
