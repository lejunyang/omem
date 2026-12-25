import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { hasAllSpaces } from "../../../../src/kernel/identity/permissions.ts";
import { setVisibility, sourceVisibleViaEntry } from "../../../../src/kernel/identity/visibility.ts";
import { registerProposalRoutes } from "../../../../src/kernel/proposals/http.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { entriesShownTo, readEntry, revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { sourceShareProposalKind as kind } from "../../../../src/context/sources/shared/provider.ts";
import "../../../../src/app/proposal-code.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setAuthFetchForTests(null); for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
const caller = (userId: string) => ({ userId, runId: null });
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["lead2", "小吴"], ["reader", "小陈"], ["peer", "小赵"], ["outsider", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await addMember(app, "project-a", "writer", "editor");
  await addMember(app, "project-a", "lead", "manager");
  await addMember(app, "project-a", "lead2", "manager");
  await addMember(app, "project-a", "reader", "reader");
  await addMember(app, "project-a", "peer", "reader");
  await addMember(app, "project-b", "outsider", "manager");
  const own = personalSpaceId("writer");
  const chat = (uri = "chat:plan", title = "排期讨论") => upsertSource(app, { spaceId: own, kind: "chat", uri, title, text: "第一行：先定范围" });
  const doc = (documentId: string) => upsertSource(app, { spaceId: own, kind: "doc", uri: `https://tenant.larkoffice.com/docx/${documentId}`,
    title: "方案", text: "飞书正文", meta: { documentId } });
  const offer = (sourceId: string) => submitProposal(app, caller("writer"),
    { kind: kind.id, input: { source: `src:${sourceId}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true } } });
  return { app, own, chat, doc, offer };
}
const adopt = (app: App, p: Proposal, userId = "lead") => decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });
const listed = async (app: App, userId: string, limit = 50) =>
  (await listVisibleProposals(app, caller(userId), { kind: kind.id, limit })).entries.map(p => p.ref.id);
const detailStatus = async (app: App, userId: string, p: Proposal) => {
  try { await readProposalDetail(app, caller(userId), p.ref); } catch (error) { return error instanceof HttpError ? error.status : -1; }
  return 200;
};
/** Listed and readable in detail, or neither (404, as if it did not exist). */
async function sees(app: App, userId: string, p: Proposal): Promise<boolean> {
  const inList = (await listed(app, userId)).includes(p.ref.id), detail = await detailStatus(app, userId, p);
  expect([inList, detail]).toEqual(inList ? [true, 200] : [false, 404]);
  return inList;
}
const known = (app: App, sourceId: string, userId: string, allowed: number) =>
  run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", sourceId, userId, allowed, new Date().toISOString());

it("restricted 原件：名单外的目标空间成员在提议列表里看不到、详情 404；名单内的成员照常看到", async () => {
  const { app, chat, offer } = await setup();
  const original = await chat();
  const p = await adopt(app, await offer(original.id));
  expect(await sees(app, "reader", p)).toBe(true);
  await setVisibility(app, original.id, "restricted", ["peer"]);
  expect(await sees(app, "reader", p)).toBe(false);
  expect(await sees(app, "peer", p)).toBe(true);
  // Outside the target space it stays hidden as before.
  expect(await sees(app, "outsider", p)).toBe(false);
});

it("飞书权限被拒的成员看不到；记下放行的成员看到", async () => {
  const { app, doc, offer } = await setup();
  const original = await doc("doc_denied");
  await setVisibility(app, original.id, "lark-access");
  const p = await adopt(app, await offer(original.id));
  await known(app, original.id, "reader", 0);
  await known(app, original.id, "peer", 1);
  expect(await sees(app, "reader", p)).toBe(false);
  expect(await sees(app, "peer", p)).toBe(true);
});

it("飞书权限未知（check）按看不到处理，列表和详情都不去问飞书", async () => {
  const { app, doc, offer } = await setup();
  const original = await doc("doc_unknown");
  await setVisibility(app, original.id, "lark-access");
  const p = await adopt(app, await offer(original.id));
  await storeConnection(app, { userId: "reader", provider: "lark", accountId: "on_reader", accountName: "reader", scopes: [], accessToken: "at_reader", expiresIn: 7200 });
  const asked: string[] = [];
  setAuthFetchForTests((async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ code: 0, data: { auth_result: true } }), { status: 200 });
  }) as typeof fetch);
  expect(await sees(app, "reader", p)).toBe(false);
  await new Promise<void>(r => setImmediate(r));
  expect(asked).toEqual([]);
});

it("条目撤销或原件删除后，除了提的人和决定人，目标空间成员都看不到", async () => {
  const { app, chat, offer } = await setup();
  const a = await adopt(app, await offer((await chat("chat:a", "甲")).id));
  const second = await chat("chat:b", "乙");
  const b = await adopt(app, await offer(second.id));
  await revokeEntry(app, "writer", a.resultRefs[0].slice(4), "收回");
  expect(await sees(app, "reader", a)).toBe(false);
  expect(await sees(app, "lead2", a)).toBe(false);
  expect(await sees(app, "writer", a)).toBe(true);
  expect(await sees(app, "lead", a)).toBe(true);
  await deleteSource(app, second.id);
  expect(await sees(app, "reader", b)).toBe(false);
  expect(await sees(app, "writer", b)).toBe(true);
  expect(await sees(app, "lead", b)).toBe(true);
});

it("目标空间的管理者不在 viewer 名单里时仍能看到并决定；采纳后其他名单外的管理者看不到", async () => {
  const { app, chat, offer } = await setup();
  const original = await chat();
  await setVisibility(app, original.id, "restricted", ["reader"]);
  const p = await offer(original.id);
  expect(await sees(app, "lead", p)).toBe(true);
  expect((await readProposalDetail(app, caller("lead"), p.ref)).actions).toContain("adopt");
  const applied = await adopt(app, p);
  expect(applied.state).toBe("applied");
  expect(await sees(app, "lead", applied)).toBe(true);
  expect(await sees(app, "reader", applied)).toBe(true);
  expect(await sees(app, "lead2", applied)).toBe(false);
  expect(await sees(app, "peer", applied)).toBe(false);
});

it("分页：被藏起的记录不占页，下一页从上一页最后一条接着取，不重不漏", async () => {
  const { app, chat, offer } = await setup();
  const ids: string[] = [];
  for (const n of [1, 2, 3, 4, 5]) {
    const original = await chat(`chat:${n}`, `第 ${n} 份`);
    const p = await adopt(app, await offer(original.id));
    if (n % 2 === 0) await setVisibility(app, original.id, "restricted", ["peer"]);
    else ids.push(p.ref.id);
    // Distinct creation times keep the order stable.
    await run(app.db, "update proposals set created_at=? where id=?", new Date(Date.UTC(2026, 0, n)).toISOString(), p.ref.id);
  }
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listVisibleProposals(app, caller("reader"), { kind: kind.id, limit: 1, ...(cursor && { cursor }) });
    pages.push(page.entries.map(p => p.ref.id));
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(pages.flat()).toEqual([...ids].reverse());
  expect(pages.every(page => page.length === 1)).toBe(true);
});

it("HTTP：名单外的成员列表里没有、详情 404；名单内的成员和决定人照常", async () => {
  const { app, chat, offer } = await setup();
  const original = await chat();
  const p = await adopt(app, await offer(original.id));
  await setVisibility(app, original.id, "restricted", ["peer"]);
  const server = Fastify();
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
  server.setErrorHandler((error: Error, _req, reply) => { reply.status(error instanceof HttpError ? error.status : 500).send({ error: error.message }); });
  registerProposalRoutes(server, app);
  const as = (user: string, url: string) => server.inject({ method: "GET", url, headers: { "x-user": user } });
  const ids = async (user: string) => (await as(user, `/api/proposals?kind=${kind.id}`)).json().entries.map((e: Proposal) => e.ref.id);
  expect(await ids("reader")).toEqual([]);
  expect((await as("reader", `/api/proposals/${kind.id}/${p.ref.id}`)).statusCode).toBe(404);
  expect(await ids("peer")).toEqual([p.ref.id]);
  expect((await as("peer", `/api/proposals/${kind.id}/${p.ref.id}`)).json().proposal.title).toContain("排期讨论");
  expect(await ids("lead")).toEqual([p.ref.id]);
  expect((await as("lead", `/api/proposals/${kind.id}/${p.ref.id}`)).statusCode).toBe(200);
  await server.close();
});

it("实例主人默认能看所有空间，遗留的按读者采集原件（perReader）的条目仍读不到，提议也看不到", async () => {
  const { app, chat, doc, offer } = await setup();
  await createUser(app, { id: "boss", name: "小钱", role: "owner" });
  // Default settings: the owner sees every space, personal ones included.
  expect(await hasAllSpaces(app, "boss")).toBe(true);
  const copy = await doc("doc_reader"), plain = await chat();
  const leftover = await adopt(app, await offer(copy.id)), ordinary = await adopt(app, await offer(plain.id));
  // An entry left over from before the check: its original is a per-reader copy now.
  await run(app.db, "update sources set meta=json_set(meta,'$.perReader',1) where id=?", copy.id);
  const entryOf = (p: Proposal) => p.resultRefs[0].slice(4);
  const status = (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => e instanceof HttpError ? e.status : -1);
  expect(await one(app.db, "select 1 from source_entries where id=? and revoked_at is null", entryOf(leftover))).toBeTruthy();
  expect(await sourceVisibleViaEntry(app, "boss", copy.id, "project-a")).toBe(false);
  expect([...await entriesShownTo(app, "boss", [entryOf(leftover), entryOf(ordinary)])]).toEqual([entryOf(ordinary)]);
  expect(await sees(app, "boss", leftover)).toBe(false);
  expect(await status(readEntry(app, "boss", entryOf(leftover)))).toBe(403);
  // The ordinary share stays readable for the owner; members keep both sides as before.
  expect(await sourceVisibleViaEntry(app, "boss", plain.id, "project-a")).toBe(true);
  expect(await sees(app, "boss", ordinary)).toBe(true);
  expect((await readEntry(app, "boss", entryOf(ordinary))).text).toBe("第一行：先定范围");
  expect(await sees(app, "reader", ordinary)).toBe(true);
  expect(await sees(app, "reader", leftover)).toBe(false);
  expect(await sees(app, "outsider", ordinary)).toBe(false);
});
