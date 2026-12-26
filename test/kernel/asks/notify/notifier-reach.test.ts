import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { listOutlets } from "../../../../src/kernel/modules/plugins/services/notifier.ts";
import { reach, registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let undo: (() => void)[];
beforeEach(async () => { app = await testApp(); undo = []; setLarkBotClient("main", null); });
afterEach(() => {
  for (const remove of undo) remove();
  setLarkBotClient("main", null);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

// The outlet expectations are the existing larkReachable behavior, before B13a.
it.each([
  { name: "机器人未连接", connected: false, owner: true, chat: false, member: false, bound: false, outlet: false, registry: false },
  { name: "本人只有 openId", connected: true, owner: true, chat: false, member: false, bound: false, outlet: true, registry: true },
  { name: "本人只有已知私聊", connected: true, owner: false, chat: true, member: false, bound: false, outlet: true, registry: false },
  { name: "成员已绑定", connected: true, owner: false, chat: false, member: true, bound: true, outlet: true, registry: true },
  { name: "成员未绑定", connected: true, owner: false, chat: false, member: true, bound: false, outlet: false, registry: false },
])("compares the unchanged outlet and registry: $name", async row => {
  const userId = row.member ? (await createUser(app, { id: "member-a", name: "小王" })).id : "owner";
  testLarkConfig(app).ownerOpenId = row.owner ? "ou_owner" : undefined;
  if (row.chat) await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_private')");
  if (row.bound) await linkIdentity(app, userId, "lark", "ou_member");
  if (row.connected) {
    setLarkBotClient("main", {});
    undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  }
  const outlets = await listOutlets(app, userId);
  expect(outlets.find(outlet => outlet.id === "lark")?.reachable.ok).toBe(row.outlet);
  expect(!!await reach(app, userId, "lark")).toBe(row.registry);
});

it("keeps the Feishu row unreachable when reach falls back to another channel", async () => {
  undo.push(registerChannel(app, { id: "example", label: "示例渠道", provider: "example", maxLength: 2000, caps: {}, notice: false,
    direct: () => ({ channel: "example", chatId: "private", kind: "p2p" }), send: async () => null }));
  expect((await reach(app, "owner", "lark"))?.channel).toBe("example");
  expect((await listOutlets(app, "owner")).find(outlet => outlet.id === "lark")?.reachable.ok).toBe(false);
});

it("keeps the web notification pending when the Feishu module is disabled", async () => {
  Object.assign(testLarkConfig(app), { enabled: true, ownerOpenId: "ou_owner" });
  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
  const send = vi.fn();
  setLarkBotClient("main", { im: { message: { create: send } } });
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_private')");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const response = await server.inject("/api/notify/outlets");
    expect(response.statusCode).toBe(200);
    expect(response.json().outlets).toMatchObject([
      { id: "web", reachable: { ok: true } },
      { id: "lark", reachable: { ok: false } },
    ]);
    const pending = await notify(app, { userId: "owner", title: "项目 A 待处理", urgency: "later" });
    const list = (await server.inject("/api/notifications")).json().notifications;
    const saved = list.find((n: { id: string }) => n.id === pending.id);
    expect(saved).toMatchObject({ held: 1, readAt: null, unread: true });
    expect(saved).not.toHaveProperty("pushed");
    expect(send).not.toHaveBeenCalled();
  } finally {
    await server.close();
    app.config.modules.disabled = [];
    syncModules(app.config);
  }
});
