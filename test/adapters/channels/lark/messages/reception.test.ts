import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { startServer } from "../../../../../src/app/http/server.ts";
import { all } from "../../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { receptionPreview } from "../../../../../src/adapters/channels/lark/http/reception.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let server: Awaited<ReturnType<typeof startServer>>;
const base = "/api/lark/reception";
let member: string;
const cli = vi.fn(async () => { throw new Error("unexpected user action"); });
let ownerId: string;
const create = vi.fn(async ({ data }: any) => {
  ownerId = data.owner_id;
  return { code: 0, data: { chat_id: "oc_new" } };
});
const group = vi.fn(async () => ({ code: 0, data: { owner_id: ownerId, external: false } }));
const share = vi.fn(async (_: any) => ({ code: 0, data: { share_link: "https://tenant.larkoffice.com/join" } }));
const headers = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user) });
const configure = async (user: string, enabled = true, template?: string) =>
  server.inject({ method: "PUT", url: base, headers: await headers(user), payload: { enabled, template } });
const grant = async (allow: boolean) => server.inject({
  method: "PUT", url: `/api/members/${member}/capabilities`, headers: await headers("owner"),
  payload: { preset: "member", overrides: allow ? [{ capability: "lark.reception", scope_kind: "global", effect: "allow" }] : [] },
});
const post = (action: string, payload: object) => server.inject({ method: "POST", url: base + "/" + action, payload, remoteAddress: "192.0.2.15" });
const preview = (key: string) => post("preview", { key });
const submit = (key: string, nonce: string) => post("create", { key, nonce });
async function link(user: string) {
  const r = await configure(user);
  expect(r.statusCode, r.body).toBe(200);
  const url = new URL(r.json().url);
  expect(url.host).toBe("192.0.2.1:4317");
  expect(url.pathname).toMatch(/^\/lark\/r\/[a-f0-9]{48}$/);
  return url.pathname.split("/").at(-1)!;
}

beforeEach(async () => {
  vi.clearAllMocks();
  app = await testApp();
  app.config.webUrl = "http://192.0.2.1:4317";
  app.config.auth.enabled = true;
  Object.assign(testLarkConfig(app), { enabled: true, ownerOpenId: "ou_host", appId: "cli_test" });
  member = (await createUser(app, { name: "小林", role: "member" })).id;
  await linkIdentity(app, member, "lark", "ou_member", { kind: "alias", appId: "cli_test" });
  setLarkClient({ im: { chat: { create, link: share, get: group }, chatMembers: { get: async () => ({ code: 0, data: { items: [] } }) } } }, "ou_bot");
  setLarkCliForTests(cli);
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(async () => {
  await server.close();
  app.db.close();
  setLarkClient(null);
  setLarkCliForTests(null);
  expect(cli).not.toHaveBeenCalled();
});

it("binds each public link to its own host and template without an omem session or visitor identity", async () => {
  expect((await server.inject({ url: base, remoteAddress: "192.0.2.15" })).statusCode).toBe(401);
  expect((await configure(member)).statusCode).toBe(403);
  expect((await grant(true)).statusCode).toBe(200);
  const key = await link(member);
  const own = await link("owner");
  expect(key).not.toEqual(own);
  const result = await preview(key);
  expect(result.json()).toEqual({ host: "小林", nonce: expect.any(String) });
  const nonce = result.json().nonce;
  expect((await post("preview", { key, resume: nonce })).json().nonce).toBe(nonce);
  expect((await submit(own, nonce)).statusCode).toBe(410);
  expect((await post("create", { key, nonce, openId: "ou_fake" })).statusCode).toBe(400);
  expect((await configure(member, true, "{访客}")).statusCode).toBe(400);
  expect((await configure(member, true, "{姓名} {日期} {时间} {序号}")).json().url).toContain(key);
  expect(create).not.toHaveBeenCalled();
  const requests = await Promise.all([submit(key, nonce), submit(key, nonce)]);
  for (const r of requests) expect(r.json()).toEqual({ url: "https://tenant.larkoffice.com/join" });
  expect((await post("preview", { key, resume: nonce })).json().url).toBe("https://tenant.larkoffice.com/join");
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({
    params: { user_id_type: "open_id", set_bot_manager: true, uuid: expect.any(String) },
    data: { owner_id: "ou_member", user_id_list: [], name: expect.stringMatching(/^小林 \d{4}-\d\d-\d\d \d\d:\d\d 001$/),
      description: expect.any(String), chat_mode: "group", chat_type: "private" },
  });
  expect(share).toHaveBeenCalledTimes(1);
  expect(share).toHaveBeenCalledWith({ path: { chat_id: "oc_new" }, data: { validity_period: "week" } });
  const next = (await preview(key)).json().nonce;
  expect((await submit(key, next)).statusCode).toBe(200);
  expect(create.mock.calls[1][0].data.name).toMatch(/002$/);
  expect(create.mock.calls[1][0].params.uuid).not.toBe(create.mock.calls[0][0].params.uuid);
  expect((await submit(own, (await preview(own)).json().nonce)).statusCode).toBe(200);
  expect(create.mock.calls[2][0].data.owner_id).toBe("ou_host");
  const events = await all(app.db, "select actor,detail from audit_events where action like 'lark.%'");
  expect(JSON.stringify(events)).not.toContain(key);
  expect(JSON.stringify(events)).not.toContain("/join");
  expect(events).toContainEqual({ actor: member, detail: expect.any(String) });
});

it("revoking the permission, changing the app or disabling a link also blocks open pages", async () => {
  await grant(true);
  const key = await link(member);
  const nonce = (await preview(key)).json().nonce;
  await grant(false);
  expect((await submit(key, nonce)).statusCode).toBe(404);
  await grant(true);
  testLarkConfig(app).appId = "cli_other";
  expect((await submit(key, nonce)).statusCode).toBe(404);
  testLarkConfig(app).appId = "cli_test";
  expect((await configure(member, false)).json().url).toBeNull();
  expect(await link(member)).not.toBe(key);
  expect((await preview(key)).statusCode).toBe(404);
  expect((await submit(key, nonce)).statusCode).toBe(404);
  expect(create).not.toHaveBeenCalled();
});

it("does not return a link when Feishu cannot confirm the host or an internal group", async () => {
  const key = await link("owner");
  const { nonce } = (await preview(key)).json();
  group.mockResolvedValueOnce({ code: 0, data: { owner_id: "ou_other", external: false } });
  expect((await submit(key, nonce)).statusCode).toBe(502);
  group.mockResolvedValueOnce({ code: 0, data: { owner_id: "ou_host", external: true } });
  expect((await submit(key, nonce)).statusCode).toBe(502);
  expect(share).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
});

it("retries share failures without creating a second group and limits new anonymous requests", async () => {
  const key = await link("owner");
  share.mockResolvedValueOnce({ code: 0, data: { share_link: "https://example.test/bad" } });
  const nonce = (await preview(key)).json().nonce;
  expect((await submit(key, nonce)).statusCode).toBe(502);
  expect((await submit(key, nonce)).statusCode).toBe(200);
  expect(create).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 4; i++) expect((await submit(key, (await preview(key)).json().nonce)).statusCode).toBe(200);
  expect((await submit(key, (await preview(key)).json().nonce)).statusCode).toBe(429);
  expect(create).toHaveBeenCalledTimes(5);
});

it("the address in the signature opens the group page without a session; the old one still works", async () => {
  const key = await link("owner");
  const r = await server.inject({ url: "/lark/r/" + key, remoteAddress: "192.0.2.15" });
  expect([r.statusCode, r.headers.location, r.headers["cache-control"]]).toEqual([302, "/lark/#/reception/" + key, "no-store"]);
  expect((await server.inject({ url: "/lark/r/other", remoteAddress: "192.0.2.15" })).statusCode).toBe(400);
});

it("Feishu gets the text to show for a live link and nothing for any other address", async () => {
  const text = (url: string) => receptionPreview(app, { context: { url } });
  const key = await link("owner");
  const state = async () => (await server.inject({ url: base, headers: await headers("owner") })).json();
  // An IP cannot be registered in Feishu.
  expect((await state()).linkPreview).toEqual({ rule: null, console: "https://open.feishu.cn/app/cli_test", seenAt: null, manage: true });
  app.config.webUrl = "https://omem.example.com";
  expect((await state()).linkPreview.rule).toBe("omem.example.com/lark/r");
  const byDefault = (await state()).preview;
  expect(byDefault).toMatch(/^和.+建群$/);
  expect(await text("https://omem.example.com/lark/r/" + key)).toEqual({ inline: { title: byDefault } });
  expect((await state()).linkPreview.seenAt).toMatch(/^\d{4}-\d\d-\d\d$/);
  const saved = await server.inject({ method: "PUT", url: base, headers: await headers("owner"), payload: { enabled: true, preview: "找我聊需求" } });
  expect(saved.json()).toMatchObject({ preview: "找我聊需求", rename: true });
  expect(await text("https://omem.example.com/lark/r/" + key)).toEqual({ inline: { title: "找我聊需求" } });
  expect(await text("https://omem.example.com/lark/#/reception/" + key)).toEqual({ inline: { title: "找我聊需求" } });
  for (const url of ["https://omem.example.com/lark/r/" + "0".repeat(48), "https://omem.example.com/#/items", "https://omem.example.com/lark/r/" + key + "ab", ""]) expect(await text(url)).toEqual({});
  expect((await configure("owner", false)).statusCode).toBe(200);
  expect(await text("https://omem.example.com/lark/r/" + key)).toEqual({});
});
