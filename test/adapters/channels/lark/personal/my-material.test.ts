import { seqMap } from "../../../../../src/core/seq.ts";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { moveSource } from "../../../../../src/context/sources/intake/archive.ts";
import { upsertSource } from "../../../../../src/context/sources/store.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { setChatCapture } from "../../../../../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { captureRecentDocs } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { testHome, testLarkConfig } from "../../../../helpers.ts";

/** 账号页“我的资料”用的接口（personal/{my-capture,kept}.ts，context/sources/intake/member-moves.ts）：每个人只看到、只改到自己的。 */
const { app, server } = await boot(await testHome(), { port: 0, quiet: true, background: false });
const cfg = testLarkConfig(app);
Object.assign(cfg, { appId: "cli_omem", ownerOpenId: "ou_owner" });
cfg.capture = { ...cfg.capture, mode: "subscribed", recentDocs: false };
await createSpace(app, { id: "project-a", name: "项目 A" });
for (const id of ["ann", "bob"]) await createUser(app, { id, name: id });
await linkIdentity(app, "ann", "lark", "ou_ann", { appId: "cli_omem" });
await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "ann", scopes: scopesFor("lark", ["messages", "docs"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
await setChatCapture(app, "ann", { group: true });
const tokens: Record<string, string> = Object.fromEntries(await seqMap(["ann", "bob", "owner"], async (id) => [id, await createApiToken(app, id, "测试")]));
afterAll(async () => { setLarkCliForTests(null); await server.close(); });
afterEach(async () => { for (const table of ["capture_settings", "capture_rules", "sources", "source_moves"]) await run(app.db, `delete from ${table}`); });

const ORIGIN = "https://tenant.larkoffice.com";
let asked: string[] = [];
beforeEach(() => {
  asked = [];
  setLarkCliForTests(async (args) => {
    if (args.includes("+search")) return { data: { has_more: false, results: [{ result_meta: { url: `${ORIGIN}/docx/Pay` } }] } };
    if (args.includes("+node-get")) return { data: { node: { title: "项目 A 手册", obj_token: "objA", node_token: "NodeA", obj_type: "docx", space_id: "kb1" } } };
    if (args.includes("+fetch")) {
      asked.push(args[args.indexOf("--doc") + 1]);
      return { data: { document: { document_id: "doc_Pay", revision_id: 1, content: "<title>表格</title>\n薪资明细" } } };
    }
    return { data: { messages: [], items: [], results: [], has_more: false } };
  });
});

async function call(who: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${app.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
}
const mine = (who: string) => call(who, "GET", "/api/lark/my-capture").then((r) => r.body);
type Row = { id: string; title: string; what: string; scope: string; said: boolean; target?: string };
const keptBy = async (who: string, query = "") => (await call(who, "GET", `/api/lark/my-capture/kept${query}`)).body as { items: Row[]; next: string | null };
const put = async (spaceId: string, kind: "chat" | "doc" | "event" | "meeting" | "web", uri: string, title: string, day: string, meta: object = {}) => {
  const { id } = await upsertSource(app, { spaceId, kind, uri, title, text: title, meta: { ...meta } });
  await run(app.db, "update sources set updated_at = ? where id = ?", `${day}T08:00:00.000Z`, id);
  return id;
};

it("现在读不读：成员按自己的授权和开关，本人按实例的采集设置；默认给谁看各按各的", async () => {
  expect((await mine("ann")).reads).toEqual({ host: false, connected: true, expired: false, subscribed: false, granted: ["group", "docs"], on: ["group", "docs"] });
  expect((await mine("bob")).reads).toEqual({ host: false, connected: false, expired: false, subscribed: false, granted: [], on: [] });
  expect((await mine("owner")).reads).toMatchObject({ host: true, subscribed: true, on: expect.not.arrayContaining(["docs"]) });
  expect((await mine("owner")).scopes).toMatchObject({ group: "shared", p2p: "mine", doc: "shared" });
  // 没有能归过去的团队空间，文档就留在自己这里。
  expect((await mine("ann")).scopes).toMatchObject({ group: "mine", doc: "mine" });
  await addMember(app, "project-a", "ann", "editor");
  expect((await mine("ann")).scopes.doc).toBe("shared");
  await run(app.db, "delete from space_members where user_id = 'ann' and space_id = 'project-a'");
});

it("规则里的会话和文档说名字：贴的链接先认出来，存下时带着名字；没有名字的不露编号", async () => {
  expect((await call("ann", "POST", "/api/lark/my-capture/target", { link: "https://example.com/a" })).status).toBe(400);
  const { body } = await call("ann", "POST", "/api/lark/my-capture/target", { link: `${ORIGIN}/wiki/NodeA?from=x` });
  expect(body).toEqual({ target: "NodeA", name: "项目 A 手册" });
  const rule = (value: string[], names?: object) => call("ann", "POST", "/api/lark/my-capture/rules", { name: "试试", conditions: { field: "target", op: "in", value, ...(names ? { names } : {}) }, collect: "skip" });
  expect((await rule(["oc_a", "NodeA"], { oc_a: "值班群", NodeA: body.name })).status).toBe(200);
  await rule(["oc_b"]);
  const got = await mine("ann");
  expect(got.rules.map((r: { says: string }) => r.says)).toEqual(["具体的会话、文档、知识库或文件夹是 值班群、项目 A 手册", "具体的会话、文档、知识库或文件夹是 一个会话"]);
  expect(got.names).toEqual({ oc_a: "值班群", NodeA: "项目 A 手册" });
});

it("已经收的：只有自己个人空间里从飞书收来的，一个会话一行，按种类、名字、时间筛，一页一页拿", async () => {
  await put("personal-ann", "chat", "lark:oc_a", "值班群", "2026-12-20", { chatKind: "topic" });
  await put("personal-ann", "chat", "lark:oc_a@2026-11", "值班群", "2026-12-21", { chatKind: "topic" });
  await put("personal-ann", "doc", `${ORIGIN}/docx/Plan`, "项目 A 方案", "2026-12-19", { captureScope: "shared" });
  await put("personal-ann", "event", "lark:calendar:e1", "日程：周会", "2026-12-18");
  await put("personal-ann", "web", "https://example.com/docx/x", "网页剪藏", "2026-12-22");
  await put("personal-bob", "chat", "lark:oc_b", "小波的单聊", "2026-12-22");
  await put("project-a", "chat", "lark:oc_c", "项目 A 群", "2026-12-22");
  const all = await keptBy("ann");
  expect(all.items.map((r) => [r.title, r.what, r.scope, r.said, r.target])).toEqual([
    ["值班群", "topic", "mine", false, "oc_a"], ["项目 A 方案", "doc", "shared", true, `${ORIGIN}/docx/Plan`], ["日程：周会", "event", "mine", false, undefined],
  ]);
  expect((await keptBy("ann", "?kind=doc")).items.map((r) => r.title)).toEqual(["项目 A 方案"]);
  expect((await keptBy("ann", `?q=${encodeURIComponent("值班")}`)).items).toHaveLength(1);
  expect((await keptBy("ann", "?since=2026-12-19T00:00:00.000Z&until=2026-12-20T00:00:00.000Z")).items.map((r) => r.title)).toEqual(["项目 A 方案"]);
  const first = await keptBy("ann", "?limit=2");
  expect(first.items).toHaveLength(2);
  expect((await keptBy("ann", `?limit=2&after=${encodeURIComponent(first.next!)}`))).toMatchObject({ items: [{ title: "日程：周会" }], next: null });
  await call("ann", "PUT", "/api/lark/my-capture/setting", { target: "oc_a", scope: "private" });
  expect((await keptBy("ann", "?kind=chat")).items).toMatchObject([{ scope: "private", said: true }]);
  // 仅私下的，本人自己的清单里也没有它。
  expect((await keptBy("owner")).items).toEqual([]);
});

it("本人从个人空间归出去的：列在一处、按空间筛、能移回；手动移的和别人的不在里面", async () => {
  const id = await put("personal", "doc", `${ORIGIN}/docx/A`, "项目 A 手册", "2026-12-20"), byHand = await put("personal", "doc", `${ORIGIN}/docx/B`, "随手记", "2026-12-20"), hers = await put("personal-ann", "doc", `${ORIGIN}/docx/C`, "小安的", "2026-12-20");
  await moveSource(app, id, "project-a", "讲的是项目 A", "ai");
  await moveSource(app, byHand, "project-a", "本人指定空间", "manual");
  await moveSource(app, hers, "project-a", "讲的是项目 A", "ai", undefined, undefined, { member: "ann" });
  const list = (who: string, query = "") => call(who, "GET", `/api/me/team-documents${query}`).then((r) => r.body);
  expect(await list("owner")).toMatchObject({ total: 1, spaces: [{ id: "project-a", name: "项目 A", n: 1 }], items: [{ id, spaceName: "项目 A", access: "space", reason: "讲的是项目 A", returnable: true }] });
  expect(await list("owner", "?space=elsewhere")).toMatchObject({ total: 0, items: [] });
  expect((await list("ann")).items.map((d: { id: string }) => d.id)).toEqual([hers]);
  expect((await call("owner", "POST", "/api/me/team-documents/return", { ids: [hers] })).status).toBe(403);
  expect((await call("owner", "POST", "/api/me/team-documents/return", { ids: [id] })).body.results).toEqual([{ id, ok: true }]);
  expect(await one(app.db, "select space_id from sources where id = ?", id)).toEqual({ space_id: "personal" });
  expect((await list("owner")).total).toBe(0);
});

it("因为内容没收的文档，单独改成收以后下一轮会再读一次", async () => {
  await call("owner", "POST", "/api/lark/my-capture/rules", { name: "薪资不收", conditions: { field: "text", op: "contains", value: "薪资" }, collect: "skip" });
  await captureRecentDocs(app, new Map());
  await captureRecentDocs(app, new Map());
  expect(asked).toHaveLength(1);
  const { rows } = (await call("owner", "GET", "/api/lark/my-capture/not-kept")).body;
  expect(rows).toMatchObject([{ kind: "doc", target: `${ORIGIN}/docx/Pay`, by: "rule", ruleName: "薪资不收" }]);
  await call("owner", "PUT", "/api/lark/my-capture/setting", { target: rows[0].target, collect: "store" });
  await captureRecentDocs(app, new Map());
  expect(asked).toHaveLength(2);
  expect((await keptBy("owner")).items.map((r) => r.title)).toEqual(["表格"]);
});
