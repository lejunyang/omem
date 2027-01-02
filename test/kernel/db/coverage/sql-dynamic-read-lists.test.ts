import { afterEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { testApp } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../../src/core/app.ts";
import { createUser, createApiToken, addMember } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { listTaskTypes } from "../../../../src/kernel/agent/run/task-types.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { researchTasks } from "../../../../src/adapters/web-search/research.ts";
import { reviewTask } from "../../../../src/context/profiles/profile-jobs.ts";
import { search } from "../../../../src/context/search/search.ts";
import { saveReqs } from "../../../../src/context/items/work/requirements.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import * as readProcess from "../../../../src/context/search/read-process.ts";
import * as textIndex from "../../../../src/context/search/text-index.ts";
import * as textQuery from "../../../../src/context/search/text-query.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fixture = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const at = "2026-01-01T00:00:00.000Z";

it("检索构造的只读 SQL 在临时库执行，各类全文查询保留生成端调用位置", async () => {
  const app = await fixture();
  const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "example:search", title: "sampleIdentifier", text: "sampleIdentifier 示例材料" });
  // What is found is read back by its own kind: one of each.
  await writePage(app, "personal", "sample", { meta: { title: "示例页" }, body: "sampleIdentifier 示例页" }, { commit: false });
  await remember(app, { spaceId: "personal", kind: "fact", content: "sampleIdentifier 示例记忆" });
  await saveReqs(app, [{ op: "add", kind: "page", title: "示例需求", body: "sampleIdentifier" }], { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "personal" });
  // The production reader crosses a process boundary. Execute the same read queries in this fixture
  // so the recording contains their builders; worker behavior remains in search-process.test.ts.
  const query = vi.spyOn(readProcess, "searchRows").mockImplementation(async <T>(app: App, _stage: string, sql: string, ...params: SQLInputValue[]) => all<T>(app.db, sql, ...params));
  // The full-text queries go through the text index; run the backend's own implementation in this fixture for the same reason.
  const text = vi.spyOn(textQuery, "queryText").mockImplementation((async (app: App, _stage: string, kind: textIndex.TextKind, args: textIndex.TextQuery) => await (await textIndex.textIndex(app)).query(kind, args)) as typeof textQuery.queryText);
  try {
    const hits = await search(app, "sampleIdentifier", { userId: "owner", spaces: ["personal"], only: ["sources", "pages", "memory", "requirements"] });
    expect(hits.map(h => h.sourceId)).toContain(source.id);
    expect(hits.map(h => h.type).sort()).toEqual(["chunk", "memory", "page", "requirement"]);
    // 检索行问两遍：领头的几类一起排，其余的另排。
    expect(text.mock.calls.map(call => call[2]).sort()).toEqual(["chunk", "row", "row"]);
    expect(query.mock.calls.length + text.mock.calls.length).toBeGreaterThan(3);
    expect(await search(app, "unmatched", { userId: "owner", spaces: ["personal"], only: ["memory"] })).toEqual([]);
  } finally { query.mockRestore(); text.mockRestore(); readProcess.closeReadProcess(app); }
});

it("任务类型默认只列有效项，全量查询保留已停用项", async () => {
  const app = await fixture();
  await run(app.db, `insert into task_types(id,name,description,spaces,status,defined_by,created_at,updated_at) values
    ('active-type','示例类型','','[]','active','owner',?,?),
    ('dropped-type','停用类型','','[]','dropped','owner',?,?)`, at, at, at, at);
  expect((await listTaskTypes(app)).map(t => t.id)).toEqual(["active-type"]);
  expect((await listTaskTypes(app, { all: true })).map(t => t.id).sort()).toEqual(["active-type", "dropped-type"]);
});

it("档案复核素材在无历史运行时列出零条，主助手和编码角色分别组装素材", async () => {
  const app = await fixture();
  for (const role of ["assistant", "coder"]) {
    const result = await reviewTask(app, role, at);
    expect(result.runs).toBe(0);
    expect(result.task).toContain(`内置角色 ${role}`);
    expect(result.task).toContain("以来的运行（0）");
  }
});

it("会话和图谱读接口应用空间筛选，成员采集列表使用自己的范围", async () => {
  const app = await fixture(); await createSpace(app, { id: "shared", name: "示例共享空间" });
  await createUser(app, { id: "reader", name: "示例用户" }); await addMember(app, "shared", "reader", "reader");
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('reader','settings.knowledge.view','global','','allow',?,'owner')", at);
  const personal = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
  const shared = await createThread(app, { channel: "web", spaceId: "shared", userId: "owner" });
  const headers = { authorization: "Bearer " + await createApiToken(app, "owner", "test") };
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const all = await server.inject({ url: "/api/conversations", headers });
    expect(all.statusCode).toBe(200); expect(all.json().map((t: { id: string }) => t.id).sort()).toEqual([personal.id, shared.id].sort());
    const filtered = await server.inject({ url: "/api/conversations?space=shared", headers });
    expect(filtered.statusCode).toBe(200); expect(filtered.json().map((t: { id: string }) => t.id)).toEqual([shared.id]);
    for (const url of ["/api/graph", "/api/graph?space=shared"]) {
      const graph = await server.inject({ url, headers });
      expect(graph.statusCode).toBe(200); expect(graph.json()).toEqual({ nodes: [], edges: [] });
    }
    const memberHeaders = { authorization: "Bearer " + await createApiToken(app, "reader", "test") };
    const captured = await server.inject({ url: "/api/lark/captured", headers: memberHeaders });
    expect(captured.statusCode).toBe(200); expect(captured.json().chats).toEqual([]);
    expect(await researchTasks(app, "owner")).toEqual([]);
    expect(await researchTasks(app, "reader", at, 1)).toEqual([]);
  } finally { await server.close(); }
});

it("材料列表的组合筛选和更新时间排序返回对应材料", async () => {
  const app = await fixture();
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "example:doc", title: "示例文档", text: "一行\n两行" });
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "example:note", title: "另一份笔记", text: "笔记" });
  const { listSources, listSourcePaths } = await import("../../../../src/context/sources/store.ts");
  const result = await listSources(app, { spaceId: "personal", kind: "doc", q: "示例", updatedSince: at, limit: 1 });
  expect(result.sources.map(s => s.id)).toEqual([doc.id]); expect(result.total).toBe(1);
  expect((await listSourcePaths(app, { spaceId: "personal", kind: "doc", q: "示例" })).map(s => s.id)).toEqual([doc.id]);
});
