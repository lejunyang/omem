import { describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { trimTools } from "../../../src/kernel/identity/tools.ts";
import { getMemory, remember } from "../../../src/context/memory/store.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { draftOf, saveDraft } from "../../../src/context/wiki/verify.ts";

async function context(appGiven?: Awaited<ReturnType<typeof testApp>>): Promise<ToolContext> {
  const app = appGiven === undefined ? await testApp() : appGiven;
  return { app, runId: (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "问法验证" })).id, spaceId: "personal", spaces: null, tools: null, actor: "user", userId: "owner" };
}
const ask = "按钮按下毫无反应";
describe("question writing tools", () => {
  it("accepts questions on writes, merges page rewrites and replaces memory versions explicitly", async () => {
    const ctx = await context();
    const first = await writePage(ctx.app, "personal", "guides/protocol", { meta: { title: "入口校验" }, body: "检查协议入口" });
    const page = { base: first.revision, page: "guides/protocol", title: "入口校验", summary: "如何校验入口", body: "检查服务声明", asks: [ask] };
    expect((await callTool(ctx, "write_page", page)).isError).toBe(false);
    expect((await readPage(ctx.app, "personal", page.page)).meta.asks).toEqual([ask]);
    expect((await callTool(ctx, "write_page", { ...page, base: (await readPage(ctx.app, "personal", page.page)).revision, asks: [], replace_asks: true })).isError).toBe(false);
    expect((await readPage(ctx.app, "personal", page.page)).meta.asks).toEqual([]);
    expect((await callTool(ctx, "remember", { content: "核对协议版本", kind: "experience", asks: [ask] })).isError).toBe(false);
    const id = (await all<{ id: string }>(ctx.app.db, "select id from memories"))[0].id;
    expect((await getMemory(ctx.app, id)).asks).toEqual([ask]);
    expect((await callTool(ctx, "supersede", { memory_id: id, content: "先校验版本再检查路由", asks: [] })).isError).toBe(false);
    expect((await getMemory(ctx.app, (await getMemory(ctx.app, id)).supersededBy!)).asks).toEqual([]);
    ctx.app.db.close();
  });

  it("adds only metadata, preserves reviewed memory and body vectors, and records write/change events", async () => {
    const ctx = await context();
    const m = await remember(ctx.app, { spaceId: "personal", kind: "experience", content: "核对协议版本" });
    await run(ctx.app.db, "update memories set review_verdict='keep', reviewed_at='2026-12-01' where id=?", m.id);
    await run(ctx.app.db, "update search_rows set embedding=? where item=?", new Uint8Array([1, 2]), m.id);
    const before = await getMemory(ctx.app, m.id);
    const events: unknown[] = [];
    ctx.app.emit = async e => { events.push(e); };
    const p = await writePage(ctx.app, "personal", "guides/protocol", { meta: { title: "入口校验", aliases: ["old"] }, body: "正文\n\n## 本人补充\n\n保留补充" });
    for (const target of [`mem:${m.id}`, `page:${p.id}`]) {
      expect((await callTool(ctx, "add_asks", { target, asks: [ask, ask + "？"] })).isError).toBe(false);
    }
    expect(await all(ctx.app.db, "select id from memories")).toHaveLength(1);
    const after = await getMemory(ctx.app, m.id);
    expect({ ...after, asks: before.asks, updatedAt: before.updatedAt }).toEqual(before);
    const rows = await all<{ part: string; embedding: Uint8Array | null }>(ctx.app.db, "select part,embedding from search_rows where item=? order by id", m.id);
    expect(rows.map(r => [r.part, r.embedding && [...r.embedding]])).toEqual([["body", [1, 2]], ["ask", null]]);
    expect((await readPage(ctx.app, "personal", p.slug)).body).toBe(p.body);
    expect((await readPage(ctx.app, "personal", p.slug)).meta.aliases).toEqual(["old"]);
    expect(await all(ctx.app.db, "select * from run_events where run_id=? and type='tool-write'", ctx.runId!)).toHaveLength(2);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "changed", entity: "memory", id: m.id }), expect.objectContaining({ type: "changed", entity: "page", id: p.id })]));
    expect((await callTool({ ...ctx, tools: new Set(["search"]) }, "add_asks", { target: `mem:${m.id}`, asks: [ask] })).isError).toBe(true);
    expect((await callTool({ ...ctx, writable: [] }, "add_asks", { target: `mem:${m.id}`, asks: [ask] })).isError).toBe(true);
    ctx.app.db.close();
  });

  it("checks the target permission for a member with only wiki or only memory write access", async () => {
    const ctx = await context();
    await createSpace(ctx.app, { id: "team", name: "项目 A" });
    const m = await remember(ctx.app, { spaceId: "team", kind: "fact", content: "检查协议" });
    await writePage(ctx.app, "team", "guide", { meta: { title: "入口校验" }, body: "检查协议" });
    for (const permission of ["wiki.write", "memory.write"]) {
      const user = permission.split(".")[0];
      await createUser(ctx.app, { id: user, name: user });
      const role = await saveRole(ctx.app, { id: user, name: user, scope: "space", permissions: ["space.read", permission] });
      await addMember(ctx.app, "team", user, role.id);
      const member = { ...ctx, spaceId: "team", spaces: ["team"], userId: user };
      const offered = new Set(["add_asks"]);
      await trimTools(ctx.app, user, offered, member);
      expect(offered.has("add_asks")).toBe(true);
      for (const [kind, target] of [["memory", `mem:${m.id}`], ["wiki", "page:team/guide"]]) {
        expect((await callTool(member, "add_asks", { target, asks: [ask] })).isError).toBe(kind !== user);
      }
    }
    ctx.app.db.close();
  });

  it("keeps replacement intent through draft revisions", async () => {
    const ctx = await context();
    const draft = { slug: "guide", title: "入口校验", summary: "说明", kind: "guide", body: "正文" };
    await saveDraft(ctx.app, ctx.runId!, { ...draft, asks: [ask] });
    await saveDraft(ctx.app, ctx.runId!, draft);
    expect((await draftOf(ctx.app, ctx.runId!))?.asks).toEqual([ask]);
    await saveDraft(ctx.app, ctx.runId!, { ...draft, asks: [], replaceAsks: true });
    await saveDraft(ctx.app, ctx.runId!, draft);
    expect(await draftOf(ctx.app, ctx.runId!)).toMatchObject({ asks: [], replaceAsks: true });
    ctx.app.db.close();
  });
});
