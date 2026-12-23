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
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { chatBinding } from "../../../../src/kernel/identity/capture-space.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { installDemo, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App, server: FastifyInstance, undo: () => void, inside: Set<string>, made: { name: string; owner_id: string; user_id_list: string[] }[];
beforeEach(async () => {
  app = testApp();
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_omem", ownerOpenId: "ou_owner" });
  await installDemo(app);
  createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  for (const [id, name, role] of [["lead", "小周", "manager"], ["lin", "小林", "editor"], ["wang", "小王", "editor"]] as const) {
    createUser(app, { id, name, email: id === "lin" ? "lin@example.com" : null }); addMember(app, "team", id, role); linkIdentity(app, id, "lark", `ou_${id}`);
  }
  signIn(app, "lead");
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
const call = (user: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) =>
  server.inject({ method, url: `/api/tracking/${url}`, headers: { authorization: `Bearer ${createApiToken(app, user, "test")}` }, ...(payload ? { payload } : {}) });
async function follow() {
  const { id } = (await call("lead", "PUT", "team/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `team/sources/${id}/pull`);
  await pollObjects(app);
  return one<{ id: string }>(app.db, "select item_id id from external_item_links where external_key='S-1'")!.id;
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
  expect(chatBinding(app, "lark", "oc_new")).toBe("team");
  expect(all(app.db, "select action from audit_events where action='lark.chat-create'")).toHaveLength(1);
  const again = await call("lin", "POST", groups);
  expect([again.statusCode, made.length]).toEqual([409, 1]);
});

it("设置：只有空间管理者能改；打开以后下一轮就去看，最近进的群按谁看得到给名字，改动能撤回", async () => {
  setStory(app, "S-1", { title: "列表页导出", assignee: lin, chats: [{ id: "oc_need", name: "导出需求群" }] });
  const id = await follow();
  await joinRound(app, new Date("2026-12-20T03:00:00Z"));
  expect((await call("lead", "GET", "team")).json()).toMatchObject({ join: { enabled: false, perDay: 10 }, joins: [] });
  expect((await call("lin", "PUT", "team", { join: { enabled: true, perDay: 10 } })).statusCode).toBe(403);
  expect((await call("lead", "PUT", "team", { join: { enabled: true, perDay: 0 } })).statusCode).toBe(400);
  setLarkCliForTests(async args => {
    if (args[1] === "chats") return { data: { chat_mode: "group", name: "导出需求群", external: false } };
    if (args[0] === "api") return { data: { is_in_chat: true } };
    throw new Error("只有群主能加人");
  });
  const { changes } = (await call("lead", "PUT", "team", { join: { enabled: true, perDay: 5 } })).json();
  expect(changes[0]).toMatchObject({ kind: "settings", undoable: true, before: { join: { enabled: false, perDay: 10 } }, after: { join: { enabled: true, perDay: 5 } } });
  await joinRound(app, new Date("2026-12-20T03:00:00Z"));
  const joins = async () => (await call("lead", "GET", "team")).json().joins;
  // 没进成：群不归这个空间，管理者自己也不在里面，不给名字；事项是小林的，只给外部单子的标题。
  expect(await joins()).toEqual([expect.objectContaining({ group: null, who: { id: "owner", name: "主人" }, result: "failed", error: "只有群主能加人", item: { id, title: "列表页导出", canOpen: false, line: false } })]);
  const whole = (await server.inject("/api/tracking/team")).json();
  expect(whole.joins[0]).toMatchObject({ group: "导出需求群", item: { canOpen: true } });
});
