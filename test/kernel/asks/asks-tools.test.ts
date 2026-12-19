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

function context(app = testApp()): ToolContext {
  return { app, runId: createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "问法验证" }).id, spaceId: "personal", spaces: null, tools: null, actor: "user", userId: "owner" };
}
const ask = "按钮按下毫无反应";
describe("question writing tools", () => {
  it("accepts questions on writes, merges page rewrites and replaces memory versions explicitly", async () => {
    const ctx = context();
    writePage(ctx.app, "personal", "guides/protocol", { meta: { title: "入口校验" }, body: "检查协议入口" });
    const page = { page: "guides/protocol", title: "入口校验", summary: "如何校验入口", body: "检查服务声明", asks: [ask] };
    expect((await callTool(ctx, "write_page", page)).isError).toBe(false);
    expect(readPage(ctx.app, "personal", page.page).meta.asks).toEqual([ask]);
    expect((await callTool(ctx, "write_page", { ...page, asks: [], replace_asks: true })).isError).toBe(false);
    expect(readPage(ctx.app, "personal", page.page).meta.asks).toEqual([]);
    expect((await callTool(ctx, "remember", { content: "核对协议版本", kind: "experience", asks: [ask] })).isError).toBe(false);
    const id = all<{ id: string }>(ctx.app.db, "select id from memories")[0].id;
    expect(getMemory(ctx.app, id).asks).toEqual([ask]);
    expect((await callTool(ctx, "supersede", { memory_id: id, content: "先校验版本再检查路由", asks: [] })).isError).toBe(false);
    expect(getMemory(ctx.app, getMemory(ctx.app, id).supersededBy!).asks).toEqual([]);
    ctx.app.db.close();
  });

  it("adds only metadata, preserves reviewed memory and body vectors, and records write/change events", async () => {
    const ctx = context();
    const m = remember(ctx.app, { spaceId: "personal", kind: "experience", content: "核对协议版本" });
    run(ctx.app.db, "update memories set review_verdict='keep', reviewed_at='2026-12-01', embedding=? where id=?", new Uint8Array([1, 2]), m.id);
    const before = getMemory(ctx.app, m.id);
    const events: unknown[] = [];
    ctx.app.emit = e => { events.push(e); };
    const p = writePage(ctx.app, "personal", "guides/protocol", { meta: { title: "入口校验", aliases: ["old"] }, body: "正文\n\n## 本人补充\n\n保留补充" });
    for (const target of [`mem:${m.id}`, `page:${p.id}`]) {
      expect((await callTool(ctx, "add_asks", { target, asks: [ask, ask + "？"] })).isError).toBe(false);
    }
    expect(all(ctx.app.db, "select id from memories")).toHaveLength(1);
    const after = getMemory(ctx.app, m.id);
    expect({ ...after, asks: before.asks, updatedAt: before.updatedAt }).toEqual(before);
    expect(readPage(ctx.app, "personal", p.slug).body).toBe(p.body);
    expect(readPage(ctx.app, "personal", p.slug).meta.aliases).toEqual(["old"]);
    expect(all(ctx.app.db, "select * from run_events where run_id=? and type='tool-write'", ctx.runId!)).toHaveLength(2);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "changed", entity: "memory", id: m.id }), expect.objectContaining({ type: "changed", entity: "page", id: p.id })]));
    expect((await callTool({ ...ctx, tools: new Set(["search"]) }, "add_asks", { target: `mem:${m.id}`, asks: [ask] })).isError).toBe(true);
    expect((await callTool({ ...ctx, writable: [] }, "add_asks", { target: `mem:${m.id}`, asks: [ask] })).isError).toBe(true);
    ctx.app.db.close();
  });

  it("checks the target permission for a member with only wiki or only memory write access", async () => {
    const ctx = context();
    createSpace(ctx.app, { id: "team", name: "项目 A" });
    const m = remember(ctx.app, { spaceId: "team", kind: "fact", content: "检查协议" });
    writePage(ctx.app, "team", "guide", { meta: { title: "入口校验" }, body: "检查协议" });
    for (const permission of ["wiki.write", "memory.write"]) {
      const user = permission.split(".")[0];
      createUser(ctx.app, { id: user, name: user });
      const role = saveRole(ctx.app, { id: user, name: user, scope: "space", permissions: ["space.read", permission] });
      addMember(ctx.app, "team", user, role.id);
      const member = { ...ctx, spaceId: "team", spaces: ["team"], userId: user };
      const offered = new Set(["add_asks"]);
      trimTools(ctx.app, user, offered, member);
      expect(offered.has("add_asks")).toBe(true);
      for (const [kind, target] of [["memory", `mem:${m.id}`], ["wiki", "page:team/guide"]]) {
        expect((await callTool(member, "add_asks", { target, asks: [ask] })).isError).toBe(kind !== user);
      }
    }
    ctx.app.db.close();
  });

  it("keeps replacement intent through draft revisions", () => {
    const ctx = context();
    const draft = { slug: "guide", title: "入口校验", summary: "说明", kind: "guide", body: "正文" };
    saveDraft(ctx.app, ctx.runId!, { ...draft, asks: [ask] });
    saveDraft(ctx.app, ctx.runId!, draft);
    expect(draftOf(ctx.app, ctx.runId!)?.asks).toEqual([ask]);
    saveDraft(ctx.app, ctx.runId!, { ...draft, asks: [], replaceAsks: true });
    saveDraft(ctx.app, ctx.runId!, draft);
    expect(draftOf(ctx.app, ctx.runId!)).toMatchObject({ asks: [], replaceAsks: true });
    ctx.app.db.close();
  });
});
