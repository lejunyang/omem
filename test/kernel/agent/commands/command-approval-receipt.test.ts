import { afterEach, expect, it } from "vitest";
import { createAsk } from "../../../../src/kernel/asks/asks.ts";
import { expireCommandAsks } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { all } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

/** An approval card past its time, with nothing left to pick the outcome up (no run, no conversation). */
async function expired(app: Awaited<ReturnType<typeof testApp>>, approverName: string) {
  return createAsk(app, { runId: null, conversationId: null, userId: "owner", kind: "approval", question: "要执行 acmectl deploy 吗？",
    context: { handler: "command-gate", command: "acmectl", args: ["deploy"], cwd: "/tmp", approverName, rule: "发布要批准", expiresAt: new Date(Date.now() - 1000).toISOString(), expireHours: 1 } });
}
const told = (app: Awaited<ReturnType<typeof testApp>>) => all<{ title: string; body: string; urgency: string }>(app.db, "select title, body, json_extract(context, '$.urgency') urgency from notifications where title = '命令审批有了结果'");

it("an approval the owner let lapse on his own card is only recorded, not sent back to him as a new message", async () => {
  const app = await testApp();
  apps.push(app);
  await expired(app, "本人");
  expect(await expireCommandAsks(app)).toBe(1);
  expect(await told(app)).toMatchObject([{ title: "命令审批有了结果", urgency: "silent", body: expect.stringContaining("审批过期了") }]);
});

it("someone else's approval that lapsed is something the owner hears of with the day's other progress", async () => {
  const app = await testApp();
  apps.push(app);
  await expired(app, "小王");
  expect(await expireCommandAsks(app)).toBe(1);
  expect(await told(app)).toMatchObject([{ title: "命令审批有了结果", urgency: "later", body: expect.stringContaining("小王 没有批准") }]);
});
