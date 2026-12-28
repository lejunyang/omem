import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createApiToken, addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { addPeer } from "../../../src/kernel/peers/peers.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { resolveCitationsNow } from "../../../src/kernel/channels/citations.ts";
import { readTape, recordTool } from "../../../src/loops/improve/evals/tape.ts";
import { toolOutput } from "../../../src/kernel/agent/acp/updates.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { one, run, withinTx } from "../../../src/core/db.ts";
import { fedChanges, setShares, unsubscribe, fedSearch, fedSource, peerRead, peerSearch, revokeShareAccount, shareInvite, subscribe, syncSubscription } from "../../../src/kernel/peers/federation.ts";
import { createSpace, relateSpaces } from "../../../src/core/spaces.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { pageContext, readPage, writePage } from "../../../src/context/wiki/store.ts";

/** Two servers (docs/v2/kernel/multi-user.md “多服务连接”): A shares a space with B, B searches and mirrors it. */
describe("sharing between servers", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-fed-a-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-fed-b-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server-a" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "server-b" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => {
    await a.server.close();
    await b.server.close();
  });
  const A = a.app;
  const B = b.app;

  await createSpace(B, { id: "project", name: "项目 B" });
  await createSpace(A, { id: "handbook", name: "手册" });
  await createSpace(A, { id: "secret", name: "保密" });
  const doc = await importText(A, "handbook", { title: "报销制度", text: "# 报销制度\n\n差旅报销在出差结束后 30 天内提交。\n住宿标准一线城市每晚 600 元。", kind: "doc" });
  const secret = await importText(A, "secret", { title: "薪资", text: "薪资调整方案 机密", kind: "doc" });
  const chat = await importText(A, "handbook", { title: "群聊", text: "[10:00] 小王: 报销截止是 30 天", kind: "chat" });
  await writePage(A, "handbook", "travel", { meta: { title: "差旅" }, body: `出差结束后 30 天内提交报销（[依据](src:${doc.id}#L3-L3)）。` });
  await remember(A, { spaceId: "handbook", kind: "fact", content: `差旅报销期限是 30 天 src:${doc.id}#L3`, sourceRefs: [`src:${doc.id}#L3`] });

  let serviceUser = "";
  it("pairs another server as a service account that sees only what is shared", async () => {
    const r = await shareInvite(A, { label: "server-b", shares: [{ space: "handbook", mode: "sync", kinds: ["wiki", "memory", "doc"] }], url: A.baseUrl! });
    serviceUser = r.userId;
    expect((await one<{ kind: string }>(A.db, "select kind from users where id = ?", serviceUser))!.kind).toBe("service");
    const added = await b.server.inject({ method: "POST", url: "/api/peer/add", payload: { code: r.code } });
    expect(added.json()).toMatchObject({ id: "server-a", online: true, error: null });
    // What A gives this account: the doc and the page, not the chat (kind not shared) or the other space.
    expect((await fedSearch(A, serviceUser, { query: "报销" })).map((h) => h.space)).not.toContain("secret");
    expect((await fedSearch(A, serviceUser, { query: "薪资 机密" })).length).toBe(0);
    await expect(() => fedSource(A, serviceUser, secret.id)).rejects.toThrow(/没有共享/);
    await expect(() => fedSource(A, serviceUser, chat.id)).rejects.toThrow(/没有共享/);
    // The service account is not a person: the rest of A's API stays closed to it.
    const token = /"token":"([^"]+)"/.exec(Buffer.from(r.code.slice(6), "base64url").toString())![1];
    expect((await fetch(`${A.baseUrl}/api/spaces/secret`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect((await fetch(`${A.baseUrl}/api/settings`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect((await fetch(`${A.baseUrl}/api/diag`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
  });

  it("searches the other server live, and brings a source here to cite it", async () => {
    const s = await subscribe(B, { peer: "server-a", remoteSpace: "handbook", mode: "sync" });
    expect(s.localSpace).toBe("server-a-handbook");
    const r = await peerSearch(B, "住宿标准");
    expect(r.missed).toEqual([]);
    const hit = r.hits.find((h) => h.type === "source")!;
    expect(hit.peer).toBe("server-a");
    const local = await peerRead(B, "server-a", hit.id);
    const row = (await one<{ space_id: string; text: string; uri: string }>(B.db, "select space_id, text, uri from sources where id = ?", local.id))!;
    expect(row.space_id).toBe("server-a-handbook");
    expect(row.text).toContain("每晚 600 元");
    expect(row.uri).toBe(`peer:server-a:${hit.id}`);
    // Reading it again keeps the one copy.
    expect((await peerRead(B, "server-a", hit.id)).id).toBe(local.id);
  });

  it("成员只向获准订阅查询，取回前核对命中，响应后重新检查权限", async () => {
    const userId = "remote-reader", spaceId = "server-a-handbook", peer = "server-a";
    await createUser(B, { id: userId, name: "小林" });
    await addMember(B, spaceId, userId, "reader");
    const grant = async (cap: string, effect = "allow") => {
      await run(B.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space',?,?,?,'owner')", userId, cap, spaceId, effect, new Date().toISOString());
    };
    const ctx: ToolContext = { app: B, userId, spaceId, runId: null, spaces: [spaceId], actor: "agent", tools: null };
    const search = () => callTool(ctx, "peer_search", { peer, query: "住宿标准" });
    const read = (source: string) => callTool(ctx, "peer_read", { peer, source });
    expect((await search()).isError).toBe(true);
    await grant("peers.search");
    const hit = await search();
    expect(hit.isError, hit.text).toBe(false);
    expect(hit.text).toContain(doc.id);
    expect((await read(doc.id)).isError).toBe(true);
    await grant("peers.pull");
    expect((await read(secret.id)).text).toContain("先在有权限的镜像空间");
    await expect(fedSource(A, serviceUser, doc.id, "secret")).rejects.toMatchObject({ status: 404 });
    let checks = 0;
    await expect(peerRead(B, peer, doc.id, async () => ++checks === 1)).rejects.toMatchObject({ status: 403 });
    expect(checks).toBe(2);
    const copied = await read(doc.id);
    expect(copied.isError, copied.text).toBe(false);
    expect(copied.text).toContain("报销制度");
    expect((await callTool({ ...ctx, spaces: ["project"] }, "peer_read", { peer, source: doc.id })).isError).toBe(true);
    await grant("sources.view", "deny");
    expect((await search()).text).not.toContain("材料 " + doc.id);
    expect((await read(doc.id)).isError).toBe(true);
    await removeMember(B, spaceId, userId);
    expect((await search()).text).not.toContain("住宿标准");
  });

  it("syncs pages and memories with citations pointing at the local copies, read-only here", async () => {
    const r = await syncSubscription(B, (await subscribe(B, { peer: "server-a", remoteSpace: "handbook", mode: "sync" })).id);
    expect(r.applied).toBeGreaterThan(0);
    const localDoc = (await one<{ local_id: string }>(B.db, "select local_id from peer_aliases where peer = 'server-a' and entity = 'source' and remote_id = ?", doc.id))!.local_id;
    expect((await readPage(B, "server-a-handbook", "travel")).body).toContain(`src:${localDoc}#L3-L3`);
    const m = (await one<{ content: string; reviewed_at: string | null }>(B.db, "select content, reviewed_at from memories where space_id = 'server-a-handbook'"))!;
    expect(m.content).toContain(`src:${localDoc}#L3`);
    expect(m.reviewed_at).not.toBeNull();
    // The chat was not shared: it did not come along.
    expect(await one(B.db, "select 1 from sources where space_id = 'server-a-handbook' and kind = 'chat'")).toBeUndefined();
    // A mirror is written by the sync only.
    expect(await can(B, "owner", "wiki.write", "server-a-handbook")).toBe(false);
    expect(await can(B, "owner", "space.read", "server-a-handbook")).toBe(true);
    // A later change on A arrives with the next sync.
    await writePage(A, "handbook", "travel", { meta: { title: "差旅" }, body: "改成 45 天内提交。" });
    await syncSubscription(B, (await subscribe(B, { peer: "server-a", remoteSpace: "handbook", mode: "sync" })).id);
    expect((await readPage(B, "server-a-handbook", "travel")).body).toContain("45 天");
  });

  it("sync propagates changes and tombstones without deleting the other team's writing", async () => {
    const sub = await subscribe(B, { peer: "server-a", remoteSpace: "handbook", mode: "sync" });
    const input = { spaceId: "handbook", kind: "doc" as const, title: "归档期限", uri: "archive.md", text: "资料保留六个月。" };
    const original = await upsertSource(A, input);
    await syncSubscription(B, sub.id);
    const copy = (await one<{ local_id: string }>(B.db, "select local_id from peer_aliases where peer=? and remote_id=?", sub.peer, original.id))!.local_id;
    await writePage(B, "project", "archive", { meta: { title: "归档" }, body: `按[规定](src:${copy}#L1)保留六个月。` });
    await upsertSource(A, { ...input, text: "资料保留一年。" });
    await syncSubscription(B, sub.id);
    expect(await sourceText(B, copy)).toBe("资料保留一年。");
    expect((await pageContext(B, "project", "archive")).sources[0].stale).toBe(true);
    await deleteSource(A, original.id);
    await syncSubscription(B, sub.id);
    expect((await getSource(B, copy)).deletedAt).toBeTruthy();
    expect(await sourceText(B, copy)).toBe("");
    expect((await pageContext(B, "project", "archive")).sources[0].deleted).toBe(true);
    expect((await readPage(B, "project", "archive")).body).toContain("六个月");
  });

  it("reports a connected service account as online without requiring device diagnostics", async () => {
    const status = await b.server.inject({ method: "GET", url: "/api/peers/server-a/status" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ online: true, agents: [] });
  });

  it("can find a result beyond the first fifty subscribed spaces", async () => {
    // Older subscriptions that A no longer shares still count towards the request limit.
    await withinTx(B.db, async () => {
      for (let i = 0; i < 50; i++) {
        const id = `other-${i}`;
        await run(B.db, "insert into peer_subscriptions(id, peer, remote_space, local_space, created_at) values(?, 'server-a', ?, ?, '2020-01-01')", id, id, id);
      }
    });
    try {
      const r = await peerSearch(B, "住宿标准", { limit: 1 });
      expect(r.missed).toEqual([]);
      expect(r.hits).toMatchObject([{ peer: "server-a", space: "handbook" }]);
    } finally { await run(B.db, "delete from peer_subscriptions where id like 'other-%'"); }
  });

  it("stops at once when A stops sharing", async () => {
    await revokeShareAccount(A, serviceUser);
    const status = await b.server.inject({ method: "GET", url: "/api/peers/server-a/status" });
    expect(status.json()).toMatchObject({ online: false, agents: [] });
    const r = await peerSearch(B, "报销");
    expect(r.hits).toEqual([]);
    expect(r.missed).toEqual(["server-a"]);
    const subscription = (await one<{ id: string }>(B.db, "select id from peer_subscriptions where mode='sync' limit 1"))!;
    await expect(syncSubscription(B, subscription.id)).rejects.toThrow();
    expect(await one(B.db, "select id from incidents where code='subscription-failed'")).toBeTruthy();
  });

  it("keeps only addresses for live citations, rechecks readers, and restores old links after reauthorization", async () => {
    await createSpace(A, { id: "rules", name: "规则" });
    const raw = { spaceId: "rules", kind: "doc" as const, uri: "budget.md", title: "差旅预算", text: "差旅预算\n专用额度为八百元。\n核算由项目负责。" };
    const source = await upsertSource(A, raw);
    await writePage(A, "rules", "budget", { meta: { title: "差旅预算" }, body: "差旅预算要提前申请。" });
    await remember(A, { spaceId: "rules", kind: "fact", content: "差旅预算按月结算。" });
    const shares = [{ space: "rules", mode: "cite" as const, kinds: ["wiki", "doc", "memory"] }];
    const pair = async () => {
      const grant = await shareInvite(A, { label: "server-b", shares, url: A.baseUrl! });
      if (serviceUser) expect(grant.userId).toBe(serviceUser);
      serviceUser = grant.userId;
      await addPeer(B, grant.code);
    };
    await pair();
    const request = { peer: "server-a", remoteSpace: "rules" };
    await expect(subscribe(B, { ...request, mode: "sync" })).rejects.toThrow(/不能同步/);
    const sub = await subscribe(B, { ...request, mode: "query" });
    expect(sub.mode).toBe("cite");
    await expect(fedChanges(A, serviceUser, "rules", 0)).rejects.toThrow();
    await expect(syncSubscription(B, sub.id)).rejects.toThrow();
    await expect(peerRead(B, sub.peer, source.id)).rejects.toThrow(/不能取回/);
    await relateSpaces(B, "project", sub.localSpace, { origin: "owner" });
    for (const member of ["editor", "reader"]) {
      await createUser(B, { id: member, name: member });
      await addMember(B, "project", member, member);
    }
    await addMember(B, sub.localSpace, "editor", "reader");
    const ctx: ToolContext = { app: B, runId: null, spaceId: "project", userId: "editor", actor: "agent", role: "assistant",
      spaces: ["project", sub.localSpace], writable: ["project"], tools: new Set(["search", "read_source", "write_page"]) };
    const query = { query: "差旅预算" };
    const found = await callTool(ctx, "search", query);
    expect(found.text).toContain("专用额度");
    const hits = (await peerSearch(B, query.query)).hits;
    expect(new Set(hits.map(h => h.type))).toEqual(new Set(["source", "page", "memory"]));
    const ref = hits.find(h => h.type === "source")!.reference!;
    expect(found.text).toContain("src:" + ref);
    expect((await callTool({ ...ctx, role: "guest" }, "search", query)).text).not.toContain(ref);
    expect((await callTool(ctx, "search", { ...query, scope: "pages" })).text).not.toContain(ref);
    expect((await callTool({ ...ctx, spaces: ["project"] }, "search", query)).text).not.toContain(ref);
    const writer = { ...ctx, role: "wiki-writer" };
    expect((await callTool(writer, "search", query)).text).toContain(ref);
    const read = await callTool(writer, "read_source", { source: ref, from: 2, to: 2 });
    expect(read.text).toContain("专用额度");
    expect(read.text).not.toContain("核算由项目");
    expect((await callTool({ ...writer, spaces: ["project"] }, "read_source", { source: ref })).isError).toBe(true);
    expect((await callTool({ ...writer, role: "guest" }, "read_source", { source: ref })).isError).toBe(true);
    expect((await callTool(writer, "read_source", { source: ref, as_cited: "page:project/budget" })).isError).toBe(true);
    recordTool(B, "test-live", "search", query, found, 1, false);
    recordTool(B, "test-live", "read_source", { source: ref }, read, 1, false);
    expect(JSON.stringify(readTape(B, "test-live"))).not.toContain("专用额度");
    expect(toolOutput([], read.text)).not.toContain("专用额度");
    const links = hits.map(h => `[依据](src:${h.reference}#L${h.type === "source" ? 2 : 1})`).join(" ");
    const page = { page: "budget", title: "出差前的安排", kind: "guide", summary: "安排预算", body: "出差前先预留当月额度。" + links };
    expect((await callTool(writer, "write_page", page)).isError).toBe(true);
    const token = await createApiToken(B, "reader", "read");
    const open = (id = ref) => b.server.inject({ method: "GET", url: `/api/peer-citations/${id}`, headers: { authorization: `Bearer ${token}` } });
    expect((await open()).statusCode).toBe(404);
    await addMember(B, sub.localSpace, "reader", "reader");
    const written = await callTool(writer, "write_page", page);
    expect(written.isError, written.text).toBe(false);
    expect((await pageContext(B, "project", page.page)).sources).toHaveLength(3);
    expect((await callTool(writer, "write_page", { ...page, body: page.body.replace("#L2", "#L100") })).text).toContain("超出");
    B.config.webUrl = "https://omem.example.com";
    expect((await resolveCitationsNow(B, [page.body]))[0]).toContain("#/ask?citation=" + ref);
    for (const h of hits) {
      const opened = await open(h.reference);
      expect(opened.statusCode, opened.body).toBe(200);
      expect(opened.headers["cache-control"]).toContain("no-store");
      expect(opened.json().text).toContain("差旅预算");
    }
    for (const table of ["sources", "pages", "memories", "chunks"])
      expect(await one(B.db, `select 1 from ${table} where space_id=?`, sub.localSpace)).toBeUndefined();
    expect(await one(B.db, "select 1 from cite_anchors where source_id=?", ref)).toBeUndefined();
    await upsertSource(A, { ...raw, text: "差旅预算\n新额度为九百元。" });
    expect((await open()).json().text).toContain("九百元");
    await setVisibility(A, source.id, "restricted");
    expect((await open()).statusCode).toBe(404);
    await setVisibility(A, source.id, "space");
    await setShares(A, serviceUser, [{ ...shares[0], kinds: ["wiki"] }]);
    expect((await open()).statusCode).toBe(404);
    await setShares(A, serviceUser, []);
    expect((await open(hits.find(h => h.type === "page")!.reference)).statusCode).toBe(404);
    expect((await callTool(writer, "read_source", { source: ref })).isError).toBe(true);
    expect((await callTool(writer, "write_page", page)).isError).toBe(true);
    const closed = await b.server.inject({ method: "PUT", url: "/api/wiki/project/page/budget", payload: { title: "测试", body: `见 src:${ref}#L1` } });
    expect(closed.statusCode).toBe(400);
    await setShares(A, serviceUser, shares);
    expect((await open()).statusCode).toBe(200);
    await revokeShareAccount(A, serviceUser);
    expect((await open()).statusCode).toBe(404);
    await pair();
    expect((await open()).statusCode).toBe(200);
    await removeMember(B, sub.localSpace, "reader");
    expect((await open()).statusCode).toBe(404);
    await addMember(B, sub.localSpace, "reader", "reader");
    await unsubscribe(B, sub.id);
    expect((await open()).statusCode).toBe(404);
    await subscribe(B, request);
    expect((await open()).statusCode).toBe(200);
    await deleteSource(A, source.id);
    expect((await open()).statusCode).toBe(410);
    expect((await readPage(B, "project", page.page)).body).toContain(ref);
  });
});
