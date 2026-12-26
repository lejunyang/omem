import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { joinRound } from "../../../../src/context/items/tracking/groups/join.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { chatBinding } from "../../../../src/kernel/identity/capture-space.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App, server: FastifyInstance, undo: () => void, inside: Set<string>, made: { name: string; owner_id: string; user_id_list: string[] }[];
beforeEach(async () => {
  app = await testApp();
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_omem", ownerOpenId: "ou_owner" });
  await installDemo(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  for (const [id, name, role] of [["lead", "小周", "manager"], ["lin", "小林", "editor"], ["wang", "小王", "editor"]] as const) {
    await createUser(app, { id, name, email: id === "lin" ? "lin@example.com" : null }); await addMember(app, "team", id, role); await linkIdentity(app, id, "lark", `ou_${id}`);
  }
  await signIn(app, "lead");
  inside = new Set(); made = [];
  const client = {
    im: {
      chat: { create: async (a: { data: (typeof made)[number] }) => { made.push(a.data); inside.add("oc_new"); return { code: 0, data: { chat_id: "oc_new" } }; } },
      chatMembers: { get: async () => ({ code: 0, data: { items: [], has_more: false } }) },
    },
    request: async () => ({ code: 0, data: {} }),
  };
  setLarkClient(client as never, "ou_bot");
  undo = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, send: async () => null, direct: () => null, inChat: async id => inside.has(id) });
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(async () => {
  undo(); setLarkClient(null); setLarkCliForTests(null);
  await server.close();
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close(); closeVault(app.home);
});
const call = async (user: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) =>
  server.inject({ method, url: `/api/tracking/${url}`, headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` }, ...(payload ? { payload } : {}) });
async function follow() {
  const { id } = (await call("lead", "PUT", "team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `team/sources/${id}/pull`);
  await pollObjects(app);
  return (await one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key='S-1'"))!.id;
}
const lin = { id: "xiaolin", name: "小林", email: "lin@example.com" };

it("没有需求群：读得到的人看到“没有”；改得了这件事项的人能让机器人建一个，建好就挂上、归到这个空间，建的人当群主，不拉别人", async () => {
  setStory(app, "S-1", { title: "列表页导出", assignee: lin });
  const id = await follow(), groups = `-/items/${id}/groups`;
  expect((await call("lin", "GET", groups)).json()).toEqual({ groups: [] });
  // 小王进得去空间，但看不了别人的事项。
  expect((await call("wang", "GET", groups)).statusCode).toBe(404);
  expect((await call("wang", "POST", groups)).statusCode).toBe(403);
  expect(made).toEqual([]);
  expect((await call("lin", "POST", groups)).json()).toEqual({ groups: [{ id: "oc_new", name: "列表页导出", state: "in", text: "机器人在群里" }] });
  expect(made).toEqual([expect.objectContaining({ name: "列表页导出", owner_id: "ou_lin", user_id_list: [] })]);
  expect(await chatBinding(app, "lark", "oc_new")).toBe("team");
  expect(await all(app.db, "select action from audit_events where action='lark.chat-create'")).toHaveLength(1);
  const again = await call("lin", "POST", groups);
  expect([again.statusCode, made.length]).toEqual([409, 1]);
});

it("设置：空间管理者能打开；能不能用本人的身份只有他自己能定，别人打开时问他一次，允许了下一轮才用；群名按谁看得到给", async () => {
  setStory(app, "S-1", { title: "列表页导出", assignee: lin, chats: [{ id: "oc_need", name: "导出需求群" }] });
  const id = await follow(), round = () => joinRound(app, new Date("2026-12-20T03:00:00Z")), consent = async () => (await listAsks(app, {})).filter(a => a.handler === "tracking-as-owner");
  await round();
  expect((await call("lead", "GET", "team")).json()).toMatchObject({ join: { enabled: false, perDay: 10, asOwner: false }, joins: [] });
  expect((await call("lin", "PUT", "team", { join: { enabled: true } })).statusCode).toBe(403);
  expect((await call("lead", "PUT", "team", { join: { enabled: true, perDay: 0 } })).statusCode).toBe(400);
  expect((await call("lead", "PUT", "team", { join: { enabled: true, asOwner: true } })).statusCode).toBe(403);
  expect(await consent()).toEqual([]);
  const as: string[] = [];
  setLarkCliForTests(async (args, _cwd, who) => {
    as.push(who ?? "owner");
    if (args[1] === "chats") return { data: { chat_mode: "group", name: "导出需求群", external: false } };
    if (args[0] === "api") return { data: { is_in_chat: true } };
    throw new Error("只有群主能加人");
  });
  const { changes } = (await call("lead", "PUT", "team", { join: { enabled: true, perDay: 5 } })).json();
  expect(changes[0]).toMatchObject({ undoable: true, before: { join: { enabled: false, perDay: 10 } }, after: { join: { enabled: true, perDay: 5, asOwner: false } } });
  await round();
  expect(as).toEqual([]);
  // 关了再开也只问一次。
  for (const enabled of [false, true]) await call("lead", "PUT", "team", { join: { enabled } });
  expect(await consent()).toHaveLength(1);
  expect((await consent())[0]).toMatchObject({ userId: "owner", status: "pending", question: expect.stringContaining("「项目 A」打开了自动进需求群，要不要允许用你的身份拉机器人进你在的群") });
  await expect(answerAsk(app, (await consent())[0].id, { choice: 0, by: "lead" })).rejects.toThrow("只有被问的人");
  await answerAsk(app, (await consent())[0].id, { choice: 0, by: "owner" });
  expect((await call("lead", "GET", "team")).json().join).toEqual({ enabled: true, perDay: 5, asOwner: true });
  await round();
  expect(new Set(as)).toEqual(new Set(["owner"]));
  expect((await call("lead", "PUT", "team", { join: { asOwner: false } })).statusCode).toBe(403);
  // 没进成：群不归这个空间，管理者自己也不在里面，不给名字；事项是小林的，只给外部单子的标题。
  expect((await call("lead", "GET", "team")).json().joins).toEqual([expect.objectContaining({ group: null, who: { id: "owner", name: "主人" }, result: "failed", error: "只有群主能加人", item: { id, title: "列表页导出", canOpen: false, line: false } })]);
  const whole = (await server.inject("/api/tracking/team")).json();
  expect(whole.joins[0]).toMatchObject({ group: "导出需求群", item: { canOpen: true } });
});

it("本人自己在设置里定了，还没答的那次提问就收起来；他自己打开时不问", async () => {
  const consent = async () => (await listAsks(app, {})).filter(a => a.handler === "tracking-as-owner").map(a => a.status);
  const own = (join: object) => server.inject({ method: "PUT", url: "/api/tracking/team", payload: { join } });
  await call("lead", "PUT", "team", { join: { enabled: true } });
  expect(await consent()).toEqual(["pending"]);
  expect((await own({ asOwner: false })).statusCode).toBe(200);
  expect(await consent()).toEqual(["cancelled"]);
  await createSpace(app, { id: "other", name: "项目 B", kind: "project" });
  await server.inject({ method: "PUT", url: "/api/tracking/other", payload: { join: { enabled: true, asOwner: true } } });
  expect(await consent()).toHaveLength(1);
});
