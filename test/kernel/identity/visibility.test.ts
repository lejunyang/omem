import { seqFilter, seqMap } from "../../../src/core/seq.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { keptHere, setVisibility, sourceReadable, sourceVisible, visibleSourceIds } from "../../../src/kernel/identity/visibility.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { addMaterials, itemMaterials } from "../../../src/context/items/work/materials.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { fedSearch, serviceAccount, setShares } from "../../../src/kernel/peers/federation.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { getSource, upsertSource } from "../../../src/context/sources/store.ts";

/** Sources seen by fewer people than their space (docs/v2/kernel/multi-user.md “材料级可见性”). */
describe("who may see a source", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-vis-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ lark: { appId: "cli_test" } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const asked: string[] = [];
  setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    asked.push(`${String(url)} ${auth}`);
    // Feishu: ann may read doc_ok, nobody may read doc_no; asking about doc_flaky fails (a scope is missing).
    if (String(url).includes("/doc_flaky/")) return new Response(JSON.stringify({ code: 99991679, msg: "Unauthorized. You do not have permission to perform the requested operation on the resource." }), { status: 400 });
    const allowed = String(url).includes("/doc_ok/") && auth === "Bearer at_ann";
    return new Response(JSON.stringify({ code: 0, data: { auth_result: allowed } }));
  }) as typeof fetch);
  afterAll(async () => {
    setAuthFetchForTests(null);
    await server.close();
  });
  const base = app.baseUrl!;

  await createSpace(app, { id: "proj", name: "项目" });
  for (const id of ["ann", "bob", "mgr"]) await createUser(app, { name: id, id });
  await addMember(app, "proj", "ann", "editor");
  await addMember(app, "proj", "bob", "editor");
  await addMember(app, "proj", "mgr", "manager");
  const secret = await importText(app, "proj", { title: "单聊", text: "只给小安看的单聊 关键词甲乙", kind: "note" });
  const open = await importText(app, "proj", { title: "公开", text: "大家都能看的说明 关键词甲乙", kind: "note" });
  await setVisibility(app, secret.id, "restricted", ["ann"]);
  const tokens = Object.fromEntries(await seqMap(["ann", "bob", "mgr"], async (u) => [u, await createApiToken(app, u, "t")]));
  const as = (u: string, path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${tokens[u]}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
  const ctx = async (u: string) => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "proj", spaces: ["proj", `personal-${u}`], tools: null, actor: "agent", userId: u })))!;

  // Asked together or one by one, the answer is the same: in every state these tests leave behind.
  afterEach(async () => {
    const sources = await all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources");
    for (const user of ["owner", "ann", "bob", "mgr"])
      expect(await visibleSourceIds(app, user, sources)).toEqual(new Set((await seqFilter(sources, async (s) => await sourceVisible(app, user, s.id) === true)).map((s) => s.id)));
  });

  it("restricted: its viewers and the space's managers, nobody else in the space", async () => {
    expect(await sourceVisible(app, "ann", secret.id)).toBe(true);
    expect(await sourceVisible(app, "mgr", secret.id)).toBe(true);
    expect(await sourceVisible(app, "bob", secret.id)).toBe(false);
    expect(await sourceVisible(app, "owner", secret.id)).toBe(true);
    expect((await as("bob", `/api/sources/${secret.id}`)).status).toBe(404);
    expect((await as("ann", `/api/sources/${secret.id}`)).status).toBe(200);
    const list = await (await as("bob", "/api/sources?space=proj")).json();
    expect(list.sources.map((s: { id: string }) => s.id)).not.toContain(secret.id);
    const hits = await (await as("bob", "/api/search?q=关键词甲乙&space=proj")).json();
    expect(hits.hits.map((h: { sourceId?: string }) => h.sourceId)).not.toContain(secret.id);
    expect((await callTool(await ctx("bob"), "search", { query: "关键词甲乙", space: "proj" })).text).not.toContain(secret.id);
    expect((await callTool(await ctx("bob"), "read_source", { source: secret.id })).text).toMatch(/只对部分人开放/);
    expect((await callTool(await ctx("ann"), "read_source", { source: secret.id })).text).toContain("只给小安看的单聊");
    expect(await keptHere(app, secret.id)).toBe(true);
    expect(await keptHere(app, open.id)).toBe(false);
    // Only a manager decides it.
    expect((await as("bob", `/api/sources/${open.id}/visibility`, { method: "PUT", body: JSON.stringify({ visibility: "restricted" }) })).status).toBe(403);
  });

  it("is never sent to another server, nor quoted by a shared space's page", async () => {
    const svc = await serviceAccount(app, "other");
    await setShares(app, svc, [{ space: "proj", mode: "query", kinds: ["note", "wiki"] }]);
    const ids = (await fedSearch(app, svc, { query: "关键词甲乙" })).map((h) => h.id);
    expect(ids).toContain(open.id);
    expect(ids).not.toContain(secret.id);
    const r = await callTool(await ctx("ann"), "write_page", { page: "notes", title: "笔记", summary: "x", body: `见 [单聊](src:${secret.id}#L1-L1)`, space: "proj" });
    expect(r.text).toMatch(/不能引用只对部分人开放的材料/);
  });

  it.each([true, false])("首次添加飞书材料按来源答复决定是否写入材料（%s）", async (allowed) => {
    await updateSpace(app, "proj", { settings: { larkAccess: true } });
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "ann", scopes: [], accessToken: "at_ann", expiresIn: 7200 });
    const documentId = allowed ? "doc_ok" : "doc_no";
    const source = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `material:${documentId}`, title: "测试材料", text: "", meta: { documentId } });
    const item = await upsertItem(app, undefined, { spaceId: "proj", userId: "ann", title: "添加材料" }, "user");
    expect(await sourceVisible(app, "ann", source.id)).toBe("check");
    const res = await as("ann", `/api/items/${item.id}/materials`, { method: "POST", body: JSON.stringify({ materials: [{ kind: "source", ref: source.id }] }) });
    expect(res.status).toBe(allowed ? 200 : 403);
    expect((await itemMaterials(app, item.id)).map(m => m.ref)).toEqual(allowed ? [source.id] : []);
  });

  it.each(["网页详情", "read_item"])("%s 按飞书最新答复展示缓存过期的事项材料", async (entry) => {
    await updateSpace(app, "proj", { settings: { larkAccess: true } });
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "ann", scopes: [], accessToken: "at_ann", expiresIn: 7200 });
    const item = await upsertItem(app, undefined, { spaceId: "proj", userId: "ann", title: "复核材料" }, "user");
    const docs = await seqMap(["doc_ok", "doc_no"], documentId => upsertSource(app, {
      spaceId: "proj", kind: "doc", uri: `material:${entry}:${documentId}`, title: documentId, text: "", meta: { documentId },
    }));
    await addMaterials(app, item.id, docs.map(doc => ({ kind: "source", ref: doc.id })), "owner");
    const expired = new Date(Date.now() - 2 * 86400_000).toISOString();
    for (const doc of docs) {
      await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,'ann',?,?)", doc.id, Number(doc.id === docs[1].id), expired);
    }
    const read = async () => entry === "网页详情"
      ? (await (await as("ann", `/api/items/${item.id}`)).json()).materials
      : JSON.parse((await callTool(await ctx("ann"), "read_item", { item_id: item.id })).text).materials;
    const before = asked.length;
    expect(await read()).toEqual([expect.objectContaining({ title: "doc_ok" })]);
    expect(asked).toHaveLength(before + 2);
    expect(await read()).toEqual([expect.objectContaining({ title: "doc_ok" })]);
    expect(asked).toHaveLength(before + 2);
  });

  it("a space's Feishu documents in full only for those Feishu lets read them", async () => {
    await updateSpace(app, "proj", { settings: { larkAccess: true } });
    const ok = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_ok", title: "方案", text: "飞书文档 关键词丙丁", meta: { documentId: "doc_ok" } });
    const no = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_no", title: "名单", text: "飞书文档 关键词丙丁", meta: { documentId: "doc_no" } });
    // Without a connection: not at all.
    expect(await sourceReadable(app, "bob", ok.id)).toBe(false);
    await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "ann", scopes: [], accessToken: "at_ann", expiresIn: 7200 });
    // Unknown yet: search shows the title only.
    const before = await callTool(await ctx("ann"), "search", { query: "关键词丙丁", space: "proj" });
    expect(before.text).toMatch(/核对你在飞书里/);
    expect(await sourceReadable(app, "ann", ok.id)).toBe(true);
    expect(await sourceReadable(app, "ann", no.id)).toBe(false);
    // Kept a day: asked once.
    const n = asked.length;
    expect(await sourceReadable(app, "ann", ok.id)).toBe(true);
    expect(asked.length).toBe(n);
    expect((await as("ann", `/api/sources/${no.id}`)).status).toBe(404);
    expect((await as("ann", `/api/sources/${ok.id}`)).status).toBe(200);
    expect((await one<{ allowed: number }>(app.db, "select allowed from source_access where source_id = ? and user_id = 'ann'", ok.id))!.allowed).toBe(1);
    // Never leaves this server either; the owner is not checked.
    expect(await keptHere(app, ok.id)).toBe(true);
    expect(await sourceReadable(app, "owner", no.id)).toBe(true);
  });

  it("does not keep a failed Feishu call as a no", async () => {
    const doc = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_flaky", title: "周报", text: "飞书文档 周报", meta: { documentId: "doc_flaky" } });
    expect(await sourceReadable(app, "ann", doc.id)).toBe(false);
    expect(await one(app.db, "select 1 from source_access where source_id = ?", doc.id)).toBeFalsy();
    // Not asked again right away: in ten minutes it is.
    const n = asked.length;
    expect(await sourceReadable(app, "ann", doc.id)).toBe(false);
    expect(asked.length).toBe(n);
  });

  it("only the owner sets other space settings; nobody sets a mirror by hand", async () => {
    expect((await as("mgr", "/api/spaces/proj", { method: "PATCH", body: JSON.stringify({ settings: { larkAccess: false } }) })).status).toBe(200);
    expect((await as("mgr", "/api/spaces/proj", { method: "PATCH", body: JSON.stringify({ settings: { autoLint: false } }) })).status).toBe(403);
    expect((await fetch(`${base}/api/spaces/proj`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { mirror: { peer: "x", remoteSpace: "y" } } }) })).status).toBe(400);
  });

  it("a document's own “by Feishu permission”, in a space that does not filter", async () => {
    // The space's setting is off now: its Feishu documents are everyone's to read.
    const plain = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_no_plain", title: "排期", text: "飞书文档 关键词戊己", meta: { documentId: "doc_no" } });
    const own = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_no_own", title: "薪资", text: "飞书文档 关键词戊己", meta: { documentId: "doc_no" } });
    const mine = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_ok_own", title: "评审", text: "飞书文档 关键词戊己", meta: { documentId: "doc_ok" } });
    expect(await sourceVisible(app, "bob", plain.id)).toBe(true);
    // A manager sets it on the document; not on what is not a Feishu document.
    expect((await as("mgr", `/api/sources/${own.id}/visibility`, { method: "PUT", body: JSON.stringify({ visibility: "lark-access" }) })).status).toBe(200);
    expect((await as("mgr", `/api/sources/${open.id}/visibility`, { method: "PUT", body: JSON.stringify({ visibility: "lark-access" }) })).status).toBe(400);
    await setVisibility(app, mine.id, "lark-access");
    expect((await getSource(app, own.id)).visibility).toBe("lark-access");
    // Whoever set it is asked like everyone else: only the owner is not.
    expect((await as("mgr", `/api/sources/${own.id}`)).status).toBe(404);
    // Read as its space's filter would have it: Feishu's answer for each person, nothing for one without a connection.
    expect(await sourceReadable(app, "ann", mine.id)).toBe(true);
    expect(await sourceReadable(app, "ann", own.id)).toBe(false);
    expect(await sourceReadable(app, "bob", mine.id)).toBe(false);
    expect(await sourceReadable(app, "owner", own.id)).toBe(true);
    expect((await as("ann", `/api/sources/${own.id}`)).status).toBe(404);
    expect((await as("ann", `/api/sources/${plain.id}`)).status).toBe(200);
    expect(await keptHere(app, own.id)).toBe(true);
    expect(await keptHere(app, plain.id)).toBe(false);
    // Captured again, it keeps the property; set back, everyone in the space reads it.
    await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_no_own", title: "薪资", text: "飞书文档 关键词戊己 改过", meta: { documentId: "doc_no" } });
    expect(await sourceVisible(app, "ann", own.id)).toBe(false);
    await setVisibility(app, own.id, "space");
    expect(await sourceVisible(app, "ann", own.id)).toBe(true);
  });
});
