import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

let app: App, server: Awaited<ReturnType<typeof startServer>>;
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "manager", name: "管理员", role: "admin" });
  await createUser(app, { id: "xiaolin", name: "小林", role: "member" });
  server = await startServer(app, { port: 0, quiet: true });
}, 60_000);
afterEach(async () => { await server.close(); app.db.close(); });

async function call(userId: string, method: "GET" | "PUT" | "DELETE", url: string, payload?: object) {
  const r = await server.inject({ method, url, ...(payload ? { payload } : {}), headers: { authorization: "Bearer " + await createApiToken(app, userId) } });
  return { status: r.statusCode, body: r.json() };
}

it("成员能看清单和正文，改内容要能管 Agent；改完标成改过，删掉恢复内置", async () => {
  const list = await call("xiaolin", "GET", "/api/answers");
  expect(list.status).toBe(200);
  expect(list.body.templates.find((t: { id: string }) => t.id === "answer")).toMatchObject({ name: "问答", origin: "builtin" });
  expect(list.body).toMatchObject({ defaultAudience: "product-ops", defaultTemplate: "answer" });
  const input = { name: "报警通报", first: "哪里坏了", body: "只写影响。" };
  expect((await call("xiaolin", "PUT", "/api/answers/templates/alert", input)).status).toBe(403);
  expect((await call("xiaolin", "DELETE", "/api/answers/templates/alert")).status).toBe(403);
  expect((await call("manager", "PUT", "/api/answers/templates/alert", input)).body).toMatchObject({ id: "alert", origin: "edited" });
  expect((await call("xiaolin", "GET", "/api/answers/templates/alert")).body.body).toBe("只写影响。");
  expect((await call("xiaolin", "GET", "/api/answers/templates/alert/history")).status).toBe(403);
  expect((await call("manager", "GET", "/api/answers/templates/alert/history")).body.history).toHaveLength(1);
  expect((await call("manager", "DELETE", "/api/answers/templates/alert")).body.restored.origin).toBe("builtin");
  expect((await call("manager", "PUT", "/api/answers/templates/alert", { name: "报警通报" })).status).toBe(400);
  expect((await call("manager", "GET", "/api/answers/other/alert")).status).toBe(400);
});

it("自己的选择登录就能存，只影响自己；没选时说明现在按哪一种", async () => {
  expect((await call("xiaolin", "GET", "/api/me/answers")).body).toEqual({ audience: null, extra: "", effective: { id: "product-ops", name: "产品运营", why: "默认" } });
  const saved = await call("xiaolin", "PUT", "/api/me/answers", { audience: "qa", extra: "带上环境" });
  expect(saved.body).toMatchObject({ audience: "qa", extra: "带上环境", effective: { id: "qa", why: "对方在账号页选的" } });
  expect((await call("xiaolin", "PUT", "/api/me/answers", { audience: "nope" })).status).toBe(400);
  expect((await call("manager", "GET", "/api/me/answers")).body.audience).toBeNull();
  expect((await call("xiaolin", "PUT", "/api/me/answers", { audience: null })).body).toMatchObject({ audience: null, extra: "带上环境" });
});

it("群里有哪几种人：用群设置的权限，没选时给推出来的和依据，清空回到推出来的", async () => {
  const url = "/api/lark/chats/oc_project/answers";
  expect((await call("xiaolin", "GET", url)).status).toBe(403);
  expect((await call("xiaolin", "PUT", url, { audiences: ["dev"] })).status).toBe(403);
  expect((await call("owner", "GET", url)).body).toEqual({ audiences: [], effective: { audiences: [{ id: "product-ops", name: "产品运营" }], why: "默认" } });
  expect((await call("owner", "PUT", url, { audiences: ["dev", "product-ops"] })).body).toEqual({
    audiences: ["dev", "product-ops"], effective: { audiences: [{ id: "product-ops", name: "产品运营" }, { id: "dev", name: "研发" }], why: "群设置里选的" },
  });
  expect((await call("owner", "PUT", url, { audiences: ["nope"] })).status).toBe(400);
  expect((await call("owner", "PUT", url, { audiences: [] })).body.audiences).toEqual([]);
});

it("能管 Agent 的成员看得到档案选了哪份消息模板：规则和关注里的“按默认”要写明是它", async () => {
  saveAgentSpec(app, { name: "oncall", description: "查报警", prompt: "查。", template: "alert" }, "user");
  expect((await call("manager", "GET", "/api/agents")).body.find((s: { name: string }) => s.name === "oncall")).toMatchObject({ template: "alert" });
});
