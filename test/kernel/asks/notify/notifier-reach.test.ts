import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { listOutlets } from "../../../../src/kernel/modules/plugins/services/notifier.ts";
import { reach, registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../helpers.ts";

let app: ReturnType<typeof testApp>;
let undo: (() => void)[];
beforeEach(() => { app = testApp(); undo = []; setLarkBotClient("main", null); });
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
  const userId = row.member ? createUser(app, { id: "member-a", name: "小王" }).id : "owner";
  app.config.lark.ownerOpenId = row.owner ? "ou_owner" : undefined;
  if (row.chat) run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_private')");
  if (row.bound) linkIdentity(app, userId, "lark", "ou_member");
  if (row.connected) {
    setLarkBotClient("main", {});
    undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  }
  const outlets = await listOutlets(app, userId);
  expect(outlets.find(outlet => outlet.id === "lark")?.reachable.ok).toBe(row.outlet);
  expect(!!reach(app, userId, "lark")).toBe(row.registry);
});

it("keeps the Feishu row unreachable when reach falls back to another channel", async () => {
  undo.push(registerChannel(app, { id: "example", label: "示例渠道", provider: "example", maxLength: 2000, caps: {}, notice: false,
    direct: () => ({ channel: "example", chatId: "private", kind: "p2p" }), send: async () => null }));
  expect(reach(app, "owner", "lark")?.channel).toBe("example");
  expect((await listOutlets(app, "owner")).find(outlet => outlet.id === "lark")?.reachable.ok).toBe(false);
});
