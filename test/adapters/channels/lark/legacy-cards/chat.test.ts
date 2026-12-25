import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { createThread, getThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction, rawCard } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { applyModelCard } from "../../../../../src/adapters/channels/lark/bot/lark-model-card.ts";
import { start as larkStart } from "../../../../../src/adapters/channels/lark/module/start.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as docs from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import * as wiki from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import * as knowledge from "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import * as auth from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import "../../../../../src/adapters/channels/lark/hooks/chat.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const requests: string[] = [];
beforeEach(async () => {
  app = await testApp(); testLarkConfig(app).enabled = true; testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.agents.profiles = [{ id: "sample", transport: "acp", command: "sample", args: [], env: {}, idleTimeoutMs: 60000, model: "model-a" }];
  app.config.agents.default = "sample"; syncModules({}); requests.length = 0;
  setLarkClient({ im: { message: { create: async () => { requests.push("create"); return { code: 0 }; }, patch: async () => { requests.push("patch"); return { code: 0 }; } } } });
  setLarkCliForTests(async () => ({ code: 0, data: {} }));
  vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as never);
  vi.spyOn(docs, "resumeRefresh").mockResolvedValue(false);
  vi.spyOn(wiki, "resumeCrawls").mockImplementation(async () => {});
  vi.spyOn(knowledge, "backfillFailures").mockResolvedValue(0);
  vi.spyOn(auth, "watchOwnerLogin").mockImplementation(() => {});
  vi.spyOn(auth, "cliUser").mockResolvedValue(null);
});
afterEach(() => { vi.restoreAllMocks(); setLarkClient(null); setLarkCliForTests(null); syncModules({}); app.db.close(); });
const start = async () => { const stop = await larkStart.start!({ app, background: true }); await Promise.resolve(); stop?.(); };

it("模块启动两次后模型卡仍保留原来的输出和权限", async () => {
  const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_project" });
  const twin = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_expected" });
  const id = await recordInteraction(app, { messageId: "om_model", chatId: "oc_project", conversationId: t.id, runId: null, purpose: "model", allowed: ["ou_owner"], payload: {}, bot: "main" });
  const before = (await getInteraction(app, id))!;
  await start(); await start();
  expect(await getInteraction(app, id)).toEqual(before); expect(requests).toEqual([]);
  const action = { value: {}, form_value: { profile: "sample", model: "model-b", effort: "high", modelText: "" } };
  const denied = await handleCardAction(app, { operator: { open_id: "ou_other" }, context: { open_message_id: "om_model" }, action });
  expect(denied.toast).toEqual({ type: "error", content: "只有 ou_owner 可以处理，已提醒" });
  expect((await getThread(app, t.id)).settings.model).toBeUndefined();
  // The unchanged model-card implementation is the before-refactor output oracle.
  const expected = await applyModelCard(app, twin.id, { value: action.value, formValue: action.form_value });
  const actual = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model" }, action });
  expect(actual).toEqual({ card: rawCard(expected.card), toast: { type: "success", content: expected.toast } });
  expect((await getThread(app, t.id)).settings).toEqual((await getThread(app, twin.id)).settings);
  expect((await getInteraction(app, id))!.purpose).toBe("model");
  expect((await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model" }, action })).toast.content).toBe("已经处理过了");
});
