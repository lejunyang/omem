import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { hitFilter, setVisibility, sourceReadable, sourceVisible, sourceVisibleViaEntry, visibleHits } from "../../../../src/kernel/identity/visibility.ts";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import { appendToSource, deleteSource, purgeSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry, liveEntry } from "../../../../src/context/sources/shared/entries.ts";
import { entryResolver, listEntries, readEntry, resolveEntry, revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { registerSharedEntryRoutes } from "../../../../src/context/sources/http/shared-entries.ts";
import { resolveEntryRef } from "../../../../src/context/sources/tools/resolve.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setAuthFetchForTests(null); for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["peer", "小赵"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-a", "peer", "reader");
  await addMember(app, "project-b", "outsider", "manager");
  await addMember(app, "project-b", "writer", "editor");
  const own = personalSpaceId("writer");
  const original = await upsertSource(app, { spaceId: own, kind: "chat", uri: "chat:plan", title: "排期讨论", text: "第一行：先定范围\n第二行：再排人" });
  const share = (spaceId = "project-a", sourceId = original.id) => insertEntry(app, { spaceId, sourceId, proposalId: null, createdBy: "writer" });
  return { app, own, original, share };
}
const status = async (fn: () => unknown | Promise<unknown>) => { try { await fn(); } catch (error) { return error instanceof HttpError ? error.status : -1; } return 200; };
const rejects = async (p: Promise<unknown>) => { try { await p; } catch (error) { return error instanceof HttpError ? error.status : -1; } return 200; };
async function feishuDoc(app: App, own: string, documentId: string, extra: Record<string, unknown> = {}) {
  return upsertSource(app, { spaceId: own, kind: "doc", uri: `https://tenant.larkoffice.com/docx/${documentId}`, title: "方案", text: "飞书正文", meta: { documentId, ...extra } });
}
function feishuSays(answers: Record<string, boolean>) {
  const asked: string[] = [];
  setAuthFetchForTests((async (url: string | URL | Request) => {
    const doc = Object.keys(answers).find(d => String(url).includes(`/${d}/`));
    asked.push(doc ?? String(url));
    return new Response(JSON.stringify({ code: 0, data: { auth_result: doc ? answers[doc] : false } }), { status: 200 });
  }) as typeof fetch);
  return asked;
}
const connect = (app: App, userId: string) =>
  storeConnection(app, { userId, provider: "lark", accountId: `on_${userId}`, accountName: userId, scopes: [], accessToken: `at_${userId}`, expiresIn: 7200 });

it("同一原件在两个空间各有一条条目，sources 里只有原件一行，正文、分块不复制", async () => {
  const { app, original, share } = await setup();
  const sources = (await all(app.db, "select id from sources")).length, chunks = (await all(app.db, "select id from chunks")).length;
  const a = await share("project-a"), b = await share("project-b");
  expect(a.id).not.toBe(b.id);
  expect(await all(app.db, "select id from sources")).toHaveLength(sources);
  expect(await all(app.db, "select id from chunks")).toHaveLength(chunks);
  expect(await all(app.db, "select id from sources where id=?", original.id)).toHaveLength(1);
  expect((await readEntry(app, "reader", a.id)).text).toBe("第一行：先定范围\n第二行：再排人");
  expect((await readEntry(app, "outsider", b.id)).text).toBe("第一行：先定范围\n第二行：再排人");
  // Same original and space: the live entry is returned, no second row.
  expect((await share("project-a")).id).toBe(a.id);
  expect(await all(app.db, "select id from source_entries where source_id=? and space_id='project-a'", original.id)).toHaveLength(1);
});

it("持续共享：条目建好后原件追加内容，经条目读到的是原件最新内容，原件始终一行", async () => {
  const { app, own, original, share } = await setup();
  const entry = await share();
  await appendToSource(app, { spaceId: own, kind: "chat", uri: "chat:plan", title: "排期讨论", lines: ["第三行：周五评审"] });
  const read = await readEntry(app, "reader", entry.id);
  expect(read.state).toBe("active");
  expect(read.text).toContain("第三行：周五评审");
  expect(read).toMatchObject({ lineStart: 1, lineEnd: 3, lines: 3 });
  expect(await readEntry(app, "reader", entry.id, { from: 3, to: 3 })).toMatchObject({ text: "第三行：周五评审", lineStart: 3 });
  expect(await all(app.db, "select id from sources where id=?", original.id)).toHaveLength(1);
  expect(await all(app.db, "select id from sources where uri='chat:plan'")).toHaveLength(1);
});

it("不在目标空间的成员读不到条目；有条目不放宽原件自己 id 的权限", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  expect(await status(() => resolveEntry(app, "outsider", entry.id))).toBe(404);
  expect(await rejects(readEntry(app, "outsider", entry.id))).toBe(404);
  expect(await resolveEntry(app, "reader", entry.id)).toMatchObject({ state: "active", access: true, originalId: original.id, title: "排期讨论" });
  expect(await sourceVisible(app, "reader", original.id)).toBe(false);
  expect(await sourceReadable(app, "reader", original.id)).toBe(false);
  expect(await sourceVisibleViaEntry(app, "reader", original.id, "project-a")).toBe(true);
  expect(await sourceVisibleViaEntry(app, "outsider", original.id, "project-a")).toBe(false);
});

it("restricted 原件：按原 viewer 名单放行或拒绝，目标空间的管理者不在名单里也被拒绝", async () => {
  const { app, original, share } = await setup();
  await setVisibility(app, original.id, "restricted", ["reader"]);
  const entry = await share();
  // Allowed: on the original's viewer list, reading through the target space.
  expect((await readEntry(app, "reader", entry.id)).text).toContain("第一行");
  // Refused: a member of the target space not on the list, and the target's manager.
  expect(await status(() => resolveEntry(app, "peer", entry.id))).toBe(403);
  expect(await rejects(readEntry(app, "peer", entry.id))).toBe(403);
  expect(await status(() => resolveEntry(app, "lead", entry.id))).toBe(403);
  expect(await rejects(readEntry(app, "lead", entry.id))).toBe(403);
  expect(await sourceVisibleViaEntry(app, "lead", original.id, "project-a")).toBe(false);
  // The original's own space managers stay exempt: its owner reads it as before.
  expect(await sourceVisible(app, "writer", original.id)).toBe(true);
});

it("飞书：按原件所在空间的设置判断，目标空间的设置不起作用", async () => {
  const { app, own, share } = await setup();
  const plain = await feishuDoc(app, own, "doc_plain");
  await updateSpace(app, "project-a", { settings: { larkAccess: true } });
  expect((await resolveEntry(app, "reader", (await share("project-a", plain.id)).id)).access).toBe(true);
  await updateSpace(app, own, { settings: { larkAccess: true } });
  expect((await resolveEntry(app, "reader", (await liveEntry(app, plain.id, "project-a"))!.id)).access).toBe("check");
});

it("飞书：按读者自己的连接核对，放行时给正文并记下答复，拒绝时不给", async () => {
  const { app, own, share } = await setup();
  const ok = await feishuDoc(app, own, "doc_ok"), no = await feishuDoc(app, own, "doc_no");
  await setVisibility(app, ok.id, "lark-access");
  await setVisibility(app, no.id, "lark-access");
  const okEntry = await share("project-a", ok.id), noEntry = await share("project-a", no.id);
  await connect(app, "reader");
  const asked = feishuSays({ doc_ok: true, doc_no: false });
  expect(await resolveEntry(app, "reader", okEntry.id)).toMatchObject({ access: "check" });
  const read = await readEntry(app, "reader", okEntry.id);
  expect(read).toMatchObject({ state: "active", text: "飞书正文", entry: { access: true } });
  expect(asked).toEqual(["doc_ok"]);
  expect((await one<{ allowed: number }>(app.db, "select allowed from source_access where source_id=? and user_id='reader'", ok.id))?.allowed).toBe(1);
  expect(await rejects(readEntry(app, "reader", noEntry.id))).toBe(403);
  // Afterwards the kept answers decide without asking again.
  expect((await resolveEntry(app, "reader", okEntry.id)).access).toBe(true);
  expect(await status(() => resolveEntry(app, "reader", noEntry.id))).toBe(403);
});

it("飞书：已记下的来源权限放行或拒绝；权限未知且读者没有连接时只有标题，没有正文", async () => {
  const { app, own, share } = await setup();
  const doc = await feishuDoc(app, own, "doc_cached");
  await setVisibility(app, doc.id, "lark-access");
  const entry = await share("project-a", doc.id);
  const asked = feishuSays({});
  const view = await resolveEntry(app, "peer", entry.id);
  expect(view).toMatchObject({ access: "check", title: "方案" });
  expect(view).not.toHaveProperty("text");
  expect(await rejects(readEntry(app, "peer", entry.id))).toBe(403);
  expect(asked).toEqual([]);
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", doc.id, "reader", 1, new Date().toISOString());
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", doc.id, "lead", 0, new Date().toISOString());
  expect((await readEntry(app, "reader", entry.id)).text).toBe("飞书正文");
  expect(await status(() => resolveEntry(app, "lead", entry.id))).toBe(403);
});

it("按读者采集的原件（perReader）经条目读不了", async () => {
  const { app, own, share } = await setup();
  const copy = await feishuDoc(app, own, "doc_embeds", { perReader: true, capturedBy: "writer" });
  const entry = await share("project-a", copy.id);
  expect(await sourceVisibleViaEntry(app, "reader", copy.id, "project-a")).toBe(false);
  expect(await status(() => resolveEntry(app, "reader", entry.id))).toBe(403);
  expect(await rejects(readEntry(app, "reader", entry.id))).toBe(403);
  expect(await sourceReadable(app, "reader", copy.id, "project-a")).toBe(false);
});

it("撤销只关这一条：之后经它读返回已撤销，原件和别的条目照旧", async () => {
  const { app, original, share } = await setup();
  const a = await share("project-a"), b = await share("project-b");
  expect(await status(() => revokeEntry(app, "reader", a.id, ""))).toBe(403);
  expect(await status(() => revokeEntry(app, "outsider", a.id, ""))).toBe(404);
  expect(await revokeEntry(app, "writer", a.id, "")).toMatchObject({ state: "revoked", revoked: { by: "writer", reason: "分享人收回了分享" } });
  expect(await readEntry(app, "reader", a.id)).toMatchObject({ state: "revoked", text: null, entry: { title: null } });
  expect(await status(() => revokeEntry(app, "writer", a.id, ""))).toBe(409);
  expect((await readEntry(app, "outsider", b.id)).text).toContain("第一行");
  expect(await sourceVisible(app, "writer", original.id)).toBe(true);
  // A manager of the target space may close it too; a new entry can then be made for that space.
  expect((await revokeEntry(app, "outsider", b.id, "不再需要")).revoked).toMatchObject({ by: "outsider", reason: "不再需要" });
  expect((await share("project-b")).id).not.toBe(b.id);
  expect(await entryResolver(app)(a.id)).toBeNull();
});

it("原件被删：条目读到墓碑；没有墓碑的清除同样如此", async () => {
  const { app, own, original, share } = await setup();
  const entry = await share();
  await deleteSource(app, original.id);
  expect(await readEntry(app, "reader", entry.id)).toMatchObject({ state: "gone", text: null });
  const temp = await upsertSource(app, { spaceId: own, kind: "note", uri: "note:temp", title: "临时", text: "临时内容" });
  const tempEntry = await share("project-a", temp.id);
  await purgeSource(app, temp.id);
  expect(await resolveEntry(app, "reader", tempEntry.id)).toMatchObject({ state: "gone", title: null });
});

it("列表只列读者能读的有效条目", async () => {
  const { app, own, share } = await setup();
  const open = await share();
  const locked = await upsertSource(app, { spaceId: own, kind: "note", uri: "note:locked", title: "受限", text: "x" });
  await setVisibility(app, locked.id, "restricted", ["reader"]);
  await share("project-a", locked.id);
  expect((await listEntries(app, "peer", "project-a", 50)).map(e => e.id)).toEqual([open.id]);
  expect(await listEntries(app, "reader", "project-a", 50)).toHaveLength(2);
  expect(await status(() => listEntries(app, "outsider", "project-a", 50))).toBe(403);
});

it("检索的默认过滤不变；给了可信条目解析回调才按条目空间放行", async () => {
  const { app, share } = await setup();
  const entry = await share();
  const hits = [{ sourceId: entry.id, snippet: "第一行", spaceId: "project-a" }];
  expect(await (await hitFilter(app, "reader"))!(entry.id)).toBe(false);
  expect(await visibleHits(app, "reader", hits)).toEqual([]);
  expect(await (await hitFilter(app, "reader", entryResolver(app)))!(entry.id)).toBe(true);
  expect(await visibleHits(app, "reader", hits, entryResolver(app))).toEqual(hits);
  expect(await (await hitFilter(app, "outsider", entryResolver(app)))!(entry.id)).toBe(false);
});

it("工具上下文的条目解析按本次运行的空间范围，不是条目的 id 返回 null", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  const ctx = (spaces: string[] | null): ToolContext => ({ app, userId: "reader", runId: null, spaceId: "project-a", spaces, actor: "agent", tools: new Set() });
  expect(await resolveEntryRef(ctx(null), `src:${entry.id}#L1-L2`)).toMatchObject({ id: entry.id, originalId: original.id });
  expect(await resolveEntryRef(ctx(null), `src:${original.id}`)).toBeNull();
  expect(await status(() => resolveEntryRef(ctx(["project-b"]), entry.id))).toBe(403);
});

it("HTTP 入口按登录用户判断，读者不能自己指定条目空间", async () => {
  const { app, share } = await setup();
  const entry = await share();
  const server = Fastify();
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
  server.setErrorHandler((error: Error, _req, reply) => { reply.status(error instanceof HttpError ? error.status : 500).send({ error: error.message }); });
  registerSharedEntryRoutes(server, app);
  const as = (user: string, url: string, method: "GET" | "POST" = "GET", payload?: unknown) =>
    server.inject({ method, url, headers: { "x-user": user }, ...(payload !== undefined && { payload: payload as object }) });
  expect((await as("reader", `/api/source-entries/${entry.id}/text?space=${personalSpaceId("writer")}`)).json()).toMatchObject({ state: "active", text: expect.stringContaining("第一行") });
  expect((await as("outsider", `/api/source-entries/${entry.id}/text`)).statusCode).toBe(404);
  expect((await as("reader", `/api/source-entries?space=project-a`)).json().entries).toHaveLength(1);
  expect((await as("reader", `/api/source-entries/${entry.id}/revoke`, "POST", {})).statusCode).toBe(403);
  expect((await as("writer", `/api/source-entries/${entry.id}/revoke`, "POST", { reason: "收回" })).json()).toMatchObject({ state: "revoked" });
  expect((await as("reader", `/api/source-entries/${entry.id}`)).json()).toMatchObject({ state: "revoked", revoked: { reason: "收回" } });
  await server.close();
});
