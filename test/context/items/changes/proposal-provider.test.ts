import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { getItem, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { pendingActions } from "../../../../src/context/items/pending.ts";
import { registerWorkRoutes } from "../../../../src/context/items/work/work-http.ts";
import { settleItemUpdates } from "../../../../src/context/items/changes/update-proposals.ts";
import { itemUpdateProposalKind as provider } from "../../../../src/context/items/changes/proposal-provider.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { findProposalKind, registerProposalKind } from "../../../../src/kernel/proposals/registry.ts";
import { encodeProposalCursor, listMergedProposals } from "../../../../src/kernel/proposals/repository.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const caller = { userId: "member", runId: null };
async function fixture() {
  const app = await testApp(); apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createUser(app, { id: caller.userId, name: "成员" });
  await addMember(app, "project-a", caller.userId, "contributor");
  const item = await upsertItem(app, undefined, { userId: caller.userId, spaceId: "project-a", title: "交付接口" });
  const doc = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:progress", title: "接口进展", text: "接口已交付" });
  const refs = [`src:${doc.id}#L1-L1`];
  const ctx: ToolContext = { app, ...caller, spaceId: "project-a", spaces: ["project-a"], actor: "user", tools: null };
  return { app, item, refs, ctx };
}
async function propose(ctx: ToolContext, itemId: string, refs: string[]) {
  const result = await callTool(ctx, "propose_item_update", { item_id: itemId, note: "接口已交付", source_refs: refs });
  expect(result.isError, result.text).toBe(false);
  return /提案 (ip\w+)/.exec(result.text)![1];
}

describe("事项更新原表 provider", () => {
  it("加载只导出，登记由组装负责", () => {
    // src/app/proposal-code.ts names the permanent kinds; a second registration of the same kind is refused.
    expect(findProposalKind(provider.id)).toBe(provider);
    expect(() => registerProposalKind(null, provider)).toThrow(/登记了两次/);
  });
  it("旧工具采纳后读到 applied；provider 采纳后旧表和旧工具同状态", async () => {
    const { app, item, refs, ctx } = await fixture();
    const id = await propose(ctx, item.id, refs);
    const detail = await provider.read(app, id, caller);
    expect(detail).toMatchObject({ actions: ["adopt", "reject"], proposal: { state: "pending", nativeState: "pending", decision: null, evidence: { refs } } });
    expect(await provider.decision(app, detail.proposal)).toBeNull();
    expect((await callTool(ctx, "resolve_item_proposal", { proposal_id: id, action: "apply", reason: "核对过接口" })).isError).toBe(false);
    expect((await provider.read(app, id, caller)).proposal).toMatchObject({ state: "applied", nativeState: "apply", decided: { by: caller.userId }, resultRefs: [`item:${item.id}`] });
    const second = await callTool(ctx, "propose_item_update", { item_id: item.id, note: "接口补充了说明", source_refs: refs });
    const id2 = /提案 (ip\w+)/.exec(second.text)![1];
    const entry = (await provider.read(app, id2, caller)).proposal;
    expect((await provider.adopt!(app, entry, caller)).state).toBe("applied");
    expect(JSON.parse((await callTool(ctx, "list_item_proposals", {})).text)).toEqual([]);
    expect((await callTool(ctx, "resolve_item_proposal", { proposal_id: id2, action: "apply", reason: "再次采纳" })).isError).toBe(true);
    expect(await one(app.db, "select status from item_update_proposals where id=?", id2)).toEqual({ status: "apply" });
    expect((await itemEvents(app, item.id)).filter(e => e.kind === "note")).toHaveLength(2);
    expect((await getItem(app, item.id)).sourceRefs).toEqual(refs);
  });
  it("两个 HTTP 入口与统一列表是同一标识，采纳后一起移除，链接保持原样", async () => {
    const { app, ctx, item, refs } = await fixture();
    const id = await propose(ctx, item.id, refs);
    const server = Fastify();
    registerWorkRoutes(server, app, () => caller.userId);
    try {
      const pending = (await server.inject("/api/pending")).json();
      const work = (await server.inject("/api/work")).json();
      expect(work.pending).toEqual(pending);
      const merged = await listMergedProposals(app, [provider], { state: "pending", limit: 10 }, caller);
      expect(pending.find((p: { id: string }) => p.id === `item-update:${id}`)).toMatchObject({ proposal: merged.entries[0].ref, href: `#/items/${item.id}` });
      await provider.adopt!(app, merged.entries[0], caller);
      expect((await server.inject("/api/pending")).json()).toEqual((await server.inject("/api/work")).json().pending);
      expect((await pendingActions(app, caller.userId)).some(p => p.proposal?.id === id)).toBe(false);
      expect((await provider.list(app, { state: "pending", limit: 10 }, caller)).entries).toEqual([]);
    } finally { await server.close(); }
  });
  it("自动并入照常，不列待决定，不造决定人", async () => {
    const { app, refs } = await fixture();
    const item = await upsertItem(app, undefined, { userId: "owner", spaceId: "project-a", title: "主人事项" });
    const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "project-a", spaces: null, actor: "agent", tools: null };
    expect((await callTool(ctx, "propose_item_update", { item_id: item.id, note: "接口已交付", source_refs: refs })).isError).toBe(false);
    const result = await provider.list(app, { state: "applied", limit: 10 }, { userId: "owner", runId: null });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ nativeState: "apply", decided: null });
    expect((await provider.read(app, result.entries[0].ref.id, { userId: "owner", runId: null })).actions).toEqual([]);
    expect((await pendingActions(app, "owner")).some(p => p.via === "item-update")).toBe(false);
  });
  it("成员不串 pending；管理者不能代主人决定私有事项；失权后不能采纳或拒绝", async () => {
    const { app, ctx, item, refs } = await fixture();
    const id = await propose(ctx, item.id, refs);
    const entry = (await provider.read(app, id, caller)).proposal;
    await createUser(app, { id: "admin", name: "管理者", role: "admin" });
    expect((await provider.list(app, { limit: 10 }, { userId: "admin", runId: null })).entries).toEqual([]);
    await expect(provider.read(app, id, { userId: "admin", runId: null })).rejects.toMatchObject({ status: 404 });
    const owner = { userId: "owner", runId: null };
    // The owner may look at a member's by its link; waiting ones are not in the owner's list.
    expect((await provider.list(app, { state: "pending", limit: 10 }, owner)).entries).toEqual([]);
    expect((await provider.list(app, { state: "pending", limit: 10 }, caller)).entries).toHaveLength(1);
    expect((await provider.read(app, id, owner)).actions).toEqual([]);
    await expect(provider.adopt!(app, entry, owner)).rejects.toMatchObject({ status: 404 });
    for (const cap of ["items.edit", "items.operate"]) await run(app.db,
      "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space',?,'deny','0','owner')", caller.userId, cap, item.spaceId);
    expect((await provider.read(app, id, caller)).actions).toEqual([]);
    await expect(provider.adopt!(app, entry, caller)).rejects.toMatchObject({ status: 403 });
    await expect(provider.reject!(app, entry, caller, "拒绝")).rejects.toMatchObject({ status: 403 });
    expect(await one(app.db, "select status from item_update_proposals where id=?", id)).toEqual({ status: "pending" });
  });
  it("成员的事项结束后，还等着的进展自动收掉；没结束的照样等他", async () => {
    const { app, ctx, item, refs } = await fixture();
    const open = await upsertItem(app, undefined, { userId: caller.userId, spaceId: "project-a", title: "还在做" });
    const id = await propose(ctx, item.id, refs), waiting = await propose(ctx, open.id, refs);
    expect(await settleItemUpdates(app)).toEqual({ applied: 0, rejected: 0 });
    await run(app.db, "update items set status='done' where id=?", item.id);
    expect(await settleItemUpdates(app)).toEqual({ applied: 0, rejected: 1 });
    expect(await one(app.db, "select status,resolved_by from item_update_proposals where id=?", id)).toEqual({ status: "reject", resolved_by: "host" });
    expect(await one(app.db, "select status from item_update_proposals where id=?", waiting)).toEqual({ status: "pending" });
    expect((await itemEvents(app, item.id)).filter(e => e.kind === "note")).toEqual([]);
  });
  it("双空间范围、引用和版本校验保持；拒绝写原状态", async () => {
    const { app, ctx, item, refs } = await fixture();
    const id = await propose(ctx, item.id, refs);
    const entry = (await provider.read(app, id, caller)).proposal;
    await run(app.db, "update item_update_proposals set note='补充后的进展' where id=?", id);
    await expect(provider.adopt!(app, entry, caller)).rejects.toMatchObject({ code: "PROPOSAL_VERSION_CONFLICT" });
    const updated = (await provider.read(app, id, caller)).proposal;
    await run(app.db, "update sources set deleted_at='0' where id=?", refs[0].split(":")[1].split("#")[0]);
    await expect(provider.adopt!(app, updated, caller)).rejects.toThrow();
    expect((await itemEvents(app, item.id)).filter(e => e.kind === "note")).toEqual([]);
    expect((await provider.reject!(app, updated, caller, "引用已撤回"))).toMatchObject({ state: "rejected", nativeState: "reject" });
    await run(app.db, "update item_update_proposals set from_space='personal' where id=?", id);
    expect((await provider.list(app, { limit: 10 }, caller)).entries).toEqual([]);
    await expect(provider.read(app, id, caller)).rejects.toMatchObject({ status: 404 });
  });
  it("按统一时间、种类、id 游标分页，状态和空间可筛选", async () => {
    const { app, item } = await fixture();
    for (const id of ["b", "a", "c"]) await run(app.db,
      "insert into item_update_proposals(id,item_id,user_id,from_space,note,source_refs,created_at) values(?,?,?,'project-a',?,'[]','2026-12-01T00:00:00.000Z')", id, item.id, caller.userId, id);
    const first = await provider.list(app, { state: "pending", space: "project-a", limit: 1 }, caller);
    const second = await provider.list(app, { limit: 2, cursor: first.next! }, caller);
    expect(first.entries.map(p => p.ref.id)).toEqual(["a"]);
    expect(second.entries.map(p => p.ref.id)).toEqual(["b", "c"]);
    expect(second.next).toBeNull();
    const beforeKind = encodeProposalCursor({ ...first.entries[0], ref: { kind: "aaa", id: "z" } });
    expect((await provider.list(app, { limit: 10, cursor: beforeKind }, caller)).entries).toHaveLength(3);
    expect((await provider.list(app, { limit: 10, state: "processing" }, caller)).entries).toEqual([]);
    expect((await provider.list(app, { limit: 10, space: "personal" }, caller)).entries).toEqual([]);
    expect((await provider.list(app, { limit: 10, kind: "other" }, caller)).entries).toEqual([]);
    expect(await all(app.db, "select * from proposals")).toEqual([]);
  });
});
