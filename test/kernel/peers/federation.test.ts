import { stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { one, run, withinTx } from "../../../src/core/db.ts";
import { fedSearch, fedSource, peerRead, peerSearch, revokeShareAccount, shareInvite, subscribe, syncSubscription } from "../../../src/kernel/peers/federation.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";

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
});
