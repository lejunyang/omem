import { afterEach, beforeEach, expect, it } from "vitest";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { App } from "../../../../../src/core/app.ts";
import { chatSettings, setChatSettings } from "../../../../../src/kernel/agent/session/threads.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_omem", ownerOpenId: "ou_owner", bots: [{ id: "ops", appId: "cli_ops", enabled: true }] });
});
afterEach(() => { setLarkClient(null); app.db.close(); });
const client: any = new Proxy(() => {}, { get: (_t, key) => key === "then" ? undefined : client, apply: () => Promise.resolve({ code: 0, data: {}, bot: { open_id: "ou_bot", app_name: "助手" } }) });

it("主机器人被移出记在会话设置里，被拉回来清掉，别的设置不动；别的机器人进出不算", async () => {
  await setChatSettings(app, "lark", "oc_a", { spaceId: "personal" });
  const main = await setupLarkBot(app, "main", client), ops = await setupLarkBot(app, "ops", client);
  await ops.botMoved({ chat_id: "oc_a" }, false);
  expect(await chatSettings(app, "lark", "oc_a")).toEqual({ spaceId: "personal" });
  await main.botMoved({ chat_id: "oc_a" }, false);
  expect(await chatSettings(app, "lark", "oc_a")).toEqual({ spaceId: "personal", botRemovedAt: expect.any(String) });
  await main.botMoved({ chat_id: "oc_a", operator_id: { open_id: "ou_x" } }, true);
  expect(await chatSettings(app, "lark", "oc_a")).toEqual({ spaceId: "personal" });
  main.stop(); ops.stop();
});
