import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { all, one } from "../../../src/core/db.ts";
import { subscribe, syncAll, syncSubscription, unsubscribe } from "../../../src/kernel/peers/federation.ts";
import { flushOutbox, listOutbox, placementOf } from "../../../src/kernel/peers/mesh-write.ts";
import { addPeer, invite } from "../../../src/kernel/peers/peers.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { moveSource } from "../../../src/context/sources/intake/archive.ts";
import { remember } from "../../../src/context/memory/store.ts";

/**
 * The owner's two devices (docs/v2/kernel/mesh.md §5): the server is the home of a space, the laptop keeps a
 * synced mirror of it. What the laptop writes into the mirror is written on the home and comes back.
 */
describe("a space has one home: writes into its mirror go there", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-home-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-laptop-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "laptop" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await b.server.close();
    await a.server.close();
  });
  const A = a.app;
  const B = b.app;
  A.config.token = "owner-server";

  await createSpace(A, { id: "handbook", name: "手册" });
  const doc = await importText(A, "handbook", { title: "报销制度", text: "# 报销制度\n\n差旅报销在出差结束后 30 天内提交。\n住宿标准一线城市每晚 600 元。", kind: "doc" });
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);
  const sub = await subscribe(B, { peer: "server", remoteSpace: "handbook", mode: "sync" });
  await syncAll(B);
  const mirror = sub.localSpace;
  const localDoc = (await one<{ local_id: string }>(B.db, "select local_id from peer_aliases where peer = 'server' and entity = 'source' and remote_id = ?", doc.id))!.local_id;
  const ctx = (): ToolContext => ({ userId: "owner", app: B, spaceId: mirror, spaces: null, tools: null, actor: "agent", profile: "test", approved: true, runId: null }) as ToolContext;
  const memoriesOn = (app: typeof A, space: string) => all<{ content: string; source_refs: string }>(app.db, "select content, source_refs from memories where space_id = ? and status = 'active' order by created_at", space);

  it("writes a memory on the home, with the home's ids, and it comes back with the sync", async () => {
    expect(await placementOf(B, mirror)).toEqual({ kind: "replica", peer: "server", sync: true });
    expect(await placementOf(A, "handbook")).toEqual({ kind: "home" });
    const r = await callTool(ctx(), "remember", { kind: "fact", content: "一线城市住宿标准是每晚 600 元", source_refs: [`src:${localDoc}#L4`], space: mirror });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("主在 server");
    // On the home: the memory, citing the home's own document.
    expect(await memoriesOn(A, "handbook")).toEqual([expect.objectContaining({ content: "一线城市住宿标准是每晚 600 元", source_refs: JSON.stringify([`src:${doc.id}#L4`]) })]);
    // Here: one copy, the synced one (citing this node's mirror of the document), not a second local one.
    expect(await memoriesOn(B, mirror)).toEqual([expect.objectContaining({ content: "一线城市住宿标准是每晚 600 元", source_refs: JSON.stringify([`src:${localDoc}#L4`]) })]);
    // A space of this node's own is written here as always.
    await createSpace(B, { id: "notes", name: "笔记" });
    const own = await callTool({ ...ctx(), spaceId: "notes" }, "remember", { kind: "fact", content: "本机自己的一条", space: "notes" });
    expect(own.isError, own.text).toBe(false);
    expect(await memoriesOn(B, "notes")).toHaveLength(1);
    expect(await memoriesOn(A, "handbook")).toHaveLength(1);
  });

  it("refuses what cites something the home does not have", async () => {
    const stray = await importText(B, "notes", { title: "草稿", text: "只在笔记本上的草稿", kind: "note" });
    const r = await callTool(ctx(), "remember", { kind: "fact", content: "引用了本机的草稿", source_refs: [`src:${stray.id}#L1`], space: mirror });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining("主（server）上没有的材料") });
    expect(await memoriesOn(A, "handbook")).toHaveLength(1);
  });

  it("removes only the old mirror copy when the destination syncs a moved source first", async () => {
    await createSpace(A, { id: "manual", name: "指南" });
    await createSpace(A, { id: "archive", name: "归档" });
    const source = await importText(A, "manual", { kind: "doc", title: "报销流程", text: "先提交申请，再附上发票。" });
    const from = await subscribe(B, { peer: "server", remoteSpace: "manual", mode: "sync" });
    const to = await subscribe(B, { peer: "server", remoteSpace: "archive", mode: "sync" });
    const copies = () => all(B.db, "select space_id from sources where uri = ? and deleted_at is null", `peer:server:${source.id}`);
    await syncSubscription(B, from.id);
    expect(await copies()).toEqual([{ space_id: from.localSpace }]);
    await moveSource(A, source.id, "archive", "归档");
    await syncSubscription(B, to.id);
    await syncSubscription(B, from.id);
    expect(await copies()).toEqual([{ space_id: to.localSpace }]);
  });

  it("starts a replacement mirror from the beginning and leaves the old copies alone", async () => {
    await createSpace(A, { id: "guides", name: "办事指南" });
    const source = await importText(A, "guides", { kind: "doc", title: "报销办法", text: "申请要附上发票。" });
    await remember(A, { spaceId: "guides", kind: "fact", content: "报销要附上发票", sourceRefs: [`src:${source.id}#L1`] });
    const input = { peer: "server", remoteSpace: "guides", mode: "sync" } as const;
    const old = await subscribe(B, input);
    const first = await syncSubscription(B, old.id);
    expect(first.lastSeq).toBeGreaterThan(0);
    expect((await subscribe(B, input)).lastSeq).toBe(first.lastSeq);
    const next = await subscribe(B, { ...input, localSpace: "new-guides" });
    expect(next).toMatchObject({ id: old.id, lastSeq: 0, syncedAt: null, error: null });
    expect(await placementOf(B, old.localSpace)).toEqual({ kind: "home" });
    await syncSubscription(B, next.id);
    for (const space of [old.localSpace, next.localSpace]) {
      const doc = await one<{ id: string }>(B.db, "select id from sources where space_id = ? and deleted_at is null", space);
      expect(await memoriesOn(B, space)).toEqual([{ content: "报销要附上发票", source_refs: JSON.stringify([`src:${doc!.id}#L1`]) }]);
    }
    await expect(subscribe(B, { ...input, remoteSpace: "handbook", localSpace: next.localSpace })).rejects.toThrow(/已.*镜像/);
    expect((await subscribe(B, input)).localSpace).toBe(next.localSpace);
    await createSpace(B, { id: "local-facts", name: "本机记录" });
    await remember(B, { spaceId: "local-facts", kind: "fact", content: "纸质发票放在归档柜。" });
    await expect(subscribe(B, { ...input, localSpace: "local-facts" })).rejects.toThrow(/已有内容/);
  });

  it("ignores an incoming page if the mirror was unsubscribed while waiting", async () => {
    await createSpace(A, { id: "policy", name: "制度" });
    await importText(A, "policy", { kind: "doc", title: "订票", text: "出差前要先订票。" });
    const sub = await subscribe(B, { peer: "server", remoteSpace: "policy", mode: "sync" });
    const send = globalThis.fetch;
    const pending = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
      const result = await send(...args);
      await unsubscribe(B, sub.id);
      return result;
    });
    try { await syncSubscription(B, sub.id); } finally { pending.mockRestore(); }
    expect(await placementOf(B, sub.localSpace)).toEqual({ kind: "home" });
    expect(await one(B.db, "select 1 from sources where space_id = ?", sub.localSpace)).toBeUndefined();
  });

  it("keeps a write for a home that cannot be reached, and sends it when it can", async () => {
    // The home goes away: its address no longer answers.
    const file = join(B.home, "secrets", "peers.json");
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify((JSON.parse(saved) as { url: string; urls?: string[] }[]).map((p) => ({ ...p, url: "http://127.0.0.1:9", urls: ["http://127.0.0.1:9"] }))));
    const r = await callTool(ctx(), "remember", { kind: "fact", content: "报销要在 30 天内提交", source_refs: [`src:${localDoc}#L3`], space: mirror });
    expect(r).toMatchObject({ isError: false, text: expect.stringContaining("发件箱") });
    expect(await listOutbox(B)).toEqual([expect.objectContaining({ peer: "server", space: "handbook", tool: "remember", status: "waiting", summary: "报销要在 30 天内提交" })]);
    expect(await flushOutbox(B)).toMatchObject({ sent: 0, waiting: 1 });
    expect(await memoriesOn(A, "handbook")).toHaveLength(1);
    // Back again: the scheduled sync sends what waited, then brings it home.
    writeFileSync(file, saved);
    await syncAll(B);
    expect(await listOutbox(B)).toEqual([]);
    expect((await memoriesOn(A, "handbook")).map((m) => m.content)).toContain("报销要在 30 天内提交");
    expect((await memoriesOn(B, mirror)).map((m) => m.content)).toContain("报销要在 30 天内提交");
  }, 60_000);
});
