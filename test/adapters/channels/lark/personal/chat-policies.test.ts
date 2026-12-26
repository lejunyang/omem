import { afterAll, expect, it } from "vitest";
import { createApiToken, createUser, findUser } from "../../../../../src/core/users.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { boot } from "../../../../../src/main.ts";
import { testHome } from "../../../../helpers.ts";

const { app, server } = await boot(await testHome(), { port: 0, quiet: true, background: false });
await createUser(app, { id: "ann", name: "小安" });
await storeConnection(app, { userId: "ann", provider: "lark", accountId: "on_ann", accountName: "小安", scopes: scopesFor("lark", ["messages"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
const tokens = { ann: await createApiToken(app, "ann", "测试"), owner: await createApiToken(app, "owner", "测试") };
afterAll(async () => { await server.close(); });

async function call(who: keyof typeof tokens, path: string, body?: unknown) {
  const r = await fetch(app.baseUrl + path, { headers: { authorization: `Bearer ${tokens[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { method: "PUT", body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
}

it("成员改自己的采集开关和各类会话的处理方式：默认跟着实例，清掉就恢复", async () => {
  const saved = await call("ann", "/api/auth/connections/lark/capture", { group: true, calendar: false });
  expect(saved.body.connections[0].capture).toEqual({ group: true, p2p: false, docs: true, calendar: false, minutes: true });
  const defaults = { p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" };
  expect((await call("ann", "/api/lark/chat-policies")).body).toEqual({ defaults, own: {} });
  expect((await call("ann", "/api/lark/chat-policies", { kind: "muted", policy: "store" })).body).toEqual({ defaults, own: { muted: "store" } });
  expect((await findUser(app, "ann"))!.settings.larkCapture).toEqual({ group: true, calendar: false, policies: { muted: "store" } });
  expect((await call("ann", "/api/lark/chat-policies", { kind: "muted", policy: null })).body.own).toEqual({});
  expect((await call("ann", "/api/lark/chat-policies", { kind: "muted", policy: "everything" })).status).toBe(400);
});

it("主人的口径不从这里改", async () => {
  expect((await call("owner", "/api/lark/chat-policies", { kind: "muted", policy: "ingest" })).status).toBe(400);
  expect((await findUser(app, "owner"))!.settings.larkCapture).toBeUndefined();
});
