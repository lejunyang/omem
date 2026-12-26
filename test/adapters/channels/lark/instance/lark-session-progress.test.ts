import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { run } from "../../../../../src/core/db.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { startReplyProgress } from "../../../../../src/adapters/channels/lark/cards/lark-progress.ts";
import { finishCot } from "../../../../../src/adapters/channels/lark/cards/lark-cot.ts";

afterEach(() => setLarkClient(null));
it("分离回复经真实实例沿用旧进度请求，思考气泡关闭时不发兜底卡", async () => {
  const app = await testApp();
  app.config.agents.progress.thinking = "off";
  const requests: { kind: string; args: unknown }[] = [];
  setLarkClient({ im: {
    messageReaction: {
      create: async (args: unknown) => { requests.push({ kind: "reaction", args }); return { code: 0, data: { reaction_id: "reaction-demo" } }; },
      delete: async (args: unknown) => { requests.push({ kind: "unreact", args }); return { code: 0 }; },
    },
    message: {
      create: async (args: unknown) => { requests.push({ kind: "create", args }); return { code: 0, data: { message_id: "om_status" } }; },
      reply: async (args: unknown) => { requests.push({ kind: "reply", args }); return { code: 0, data: { message_id: "om_status" } }; },
      patch: async (args: unknown) => { requests.push({ kind: "patch", args }); return { code: 0 }; },
    },
  } });
  try {
    const job = await createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "演示进度" });
    await run(app.db, "update runs set status='running' where id=?", job.id);
    const old = await startReplyProgress(app, { chatId: "oc_demo", messageId: "om_trigger", inThread: true }, job.id, { bubble: false, fallbackCard: false });
    finishCot(app, job.id, true); await old.close();
    const expected = requests.splice(0);
    const progress = await larkChannelInstance(app, "main").progress!({ channel: "lark", chatId: "oc_demo", kind: "group", topicId: "omt_demo", replyTo: "om_trigger" }, job.id, { reply: { answersOwner: true } });
    await progress.close(true);
    expect(requests).toEqual(expected);
    expect(requests.map(r => r.kind)).toEqual(["reaction", "unreact"]);
  } finally { app.db.close(); }
});
