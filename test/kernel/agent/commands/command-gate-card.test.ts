import { afterEach, expect, it } from "vitest";
import { createAsk } from "../../../../src/kernel/asks/asks.ts";
import { registerLarkAsks } from "../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { listNotifications } from "../../../../src/kernel/asks/notify.ts";
import { testApp } from "../../../helpers.ts";

afterEach(() => setLarkClient(null));

it("a held command's approval reaches Feishu once: its own card, no notification saying the same", async () => {
  const app = await testApp();
  const sent: unknown[] = [];
  setLarkClient({ im: { message: { create: async (args: unknown) => { sent.push(args); return { code: 0, data: { message_id: "om_x" } }; } } } } as never);
  registerLarkAsks(app, () => "ou_owner");
  const gate = (lark: object | null) => createAsk(app, { userId: "owner", runId: null, conversationId: null, kind: "approval", question: "Agent 要执行受保护的命令",
    options: [{ label: "只这一次" }], tool: "command", context: { handler: "command-gate", ...(lark ? { lark } : {}) } });

  await gate({ id: "ou_owner", idType: "open_id" });
  await new Promise((ok) => setTimeout(ok, 50));
  expect(await listNotifications(app, "owner")).toEqual([]);
  expect(sent).toEqual([]);

  // No Feishu id for the approver: no card goes out, so the notification still tells them.
  await gate(null);
  await expect.poll(async () => (await listNotifications(app, "owner")).map((n) => n.title)).toEqual(["有操作等你批准"]);
});
