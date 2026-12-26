import { markRunRecalled } from "../../../../../src/adapters/channels/lark/cards/recall-mark.ts";
import { afterEach, expect, it } from "vitest";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { recordLarkSent } from "../../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { bindLarkOutputRecall, recallRunOutputs, recallSentOutput } from "../../../../../src/adapters/channels/lark/cards/recall-outputs.ts";
import { onLarkSent, recordInteraction, sendLark, setLarkBotClient, setLarkRecallGuard } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>> | undefined;
afterEach(() => {
  setLarkBotClient("main", null);
  setLarkRecallGuard(undefined);
  onLarkSent(null);
  app?.db.close();
});

it("recalls only confirmed outputs for the same bot, run and chat, including an in-flight send", async () => {
  const a = app = await testApp();
  const id = (await createRun(a, { userId: "owner", kind: "ask", title: "示例", input: {} })).id;
  const deleted: string[] = [];
  let release!: () => void;
  const reply = new Promise<void>((resolve) => { release = resolve; });
  let sends = 0;
  setLarkBotClient("main", { im: { message: {
    reply: async () => { sends++; await reply; return { code: 0, data: { message_id: "om_late", chat_id: "oc_here" } }; },
    delete: async ({ path }: { path: { message_id: string } }) => { deleted.push(path.message_id); return { code: 0 }; },
  } } } as any);
  onLarkSent(async (sent) => { if (!await recallSentOutput(a, sent)) await recordLarkSent(a, sent); });
  bindLarkOutputRecall(a);
  const here = { runId: id, bot: "main", chatId: "oc_here", purpose: "card" as const };
  await recordLarkSent(a, { ...here, messageId: "om_card" });
  await recordLarkSent(a, { ...here, messageId: "om_wrong_bot", bot: "side" });
  await recordLarkSent(a, { ...here, messageId: "om_wrong_chat", chatId: "oc_other" });
  await recordLarkSent(a, { ...here, messageId: "om_other_run", runId: null });
  await recordLarkSent(a, { ...here, messageId: "om_input" });
  const sending = sendLark({ ...here, replyTo: "om_input" }, { text: "在途" });

  await markRunRecalled(a, id, { bot: "main", chatId: "oc_here", messageId: "om_input" });
  await recallRunOutputs(a, id, "main", "oc_here");
  expect(deleted).toEqual(["om_card"]);
  await expect(sendLark({ ...here, replyTo: "om_input" }, { text: "取消后" })).rejects.toThrow("撤回");
  await expect(sendLark({ ...here, chatId: "oc_fallback" }, { text: "不要改发" })).rejects.toThrow("撤回");
  release();
  await sending;
  expect(sends).toBe(1);
  expect(deleted).toEqual(["om_card", "om_late"]);
});

it("uses the dedicated ephemeral API and retries pending late outputs without repeating confirmed deletes", async () => {
  const a = app = await testApp();
  const id = (await createRun(a, { userId: "owner", kind: "ask", title: "示例", input: {} })).id;
  const requests: unknown[] = [];
  const deletes: string[] = [];
  let succeed = false;
  setLarkBotClient("main", { request: async (req: unknown) => {
    requests.push(req);
    return { code: 18051 };
  }, im: { message: { delete: async ({ path }: { path: { message_id: string } }) => {
    deletes.push(path.message_id);
    if (!succeed) throw new Error("temporary failure");
    throw Object.assign(new Error("already gone"), { response: { data: { code: 230011 } } });
  } } } } as any);
  const scope = { runId: id, bot: "main", chatId: "oc_here" };
  await recordInteraction(a, { ...scope, messageId: "om_private", conversationId: null, allowed: [], payload: { ephemeral: true }, purpose: "ask" });
  await markRunRecalled(a, id, { bot: scope.bot, chatId: scope.chatId, messageId: "om_input" });
  expect(await recallSentOutput(a, { ...scope, messageId: "om_late" })).toBe(true);
  await recallRunOutputs(a, id, "main", "oc_here");
  // Tried when it was sent, and again here when that had already failed.
  const tried = deletes.length;
  expect(new Set(deletes)).toEqual(new Set(["om_late"]));
  expect(requests).toEqual([{ method: "POST", url: "/open-apis/ephemeral/v1/delete", data: { message_id: "om_private" } }]);
  succeed = true;
  await recallRunOutputs(a, id, "main", "oc_here");
  await recallRunOutputs(a, id, "main", "oc_here");
  expect(deletes).toHaveLength(tried + 1);
  expect(requests).toHaveLength(1);
});
