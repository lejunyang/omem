import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all } from "../../../../../src/core/db.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { createThread, getThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction, rawCard } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { applyModelCard } from "../../../../../src/adapters/channels/lark/bot/lark-model-card.ts";
import { legacyCardFor } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { start as larkStart } from "../../../../../src/adapters/channels/lark/module/start.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as messages from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import * as docs from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import * as roll from "../../../../../src/adapters/channels/lark/messages/lark-chat-roll.ts";
import * as wiki from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import * as knowledge from "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import * as auth from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import "../../../../../src/adapters/channels/lark/hooks/chat.ts";

let app: ReturnType<typeof testApp>;
const requests: string[] = [];
beforeEach(() => {
  app = testApp(); testLarkConfig(app).enabled = true; testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.agents.profiles = [{ id: "sample", transport: "acp", command: "sample", args: [], env: {}, idleTimeoutMs: 60000, model: "model-a" }];
  app.config.agents.default = "sample"; syncModules({}); requests.length = 0;
  setLarkClient({ im: { message: { create: async () => { requests.push("create"); return { code: 0 }; }, patch: async () => { requests.push("patch"); return { code: 0 }; } } } });
  setLarkCliForTests(async () => ({ code: 0, data: {} }));
  vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as never);
  vi.spyOn(messages, "cleanUpLarkIds").mockResolvedValue(undefined);
  vi.spyOn(docs, "migrateMissingDocReaders").mockImplementation(() => {});
  vi.spyOn(docs, "resumeRefresh").mockReturnValue(false);
  vi.spyOn(roll, "startChatRollMigration").mockImplementation(() => {});
  vi.spyOn(wiki, "resumeCrawls").mockImplementation(() => {});
  vi.spyOn(knowledge, "backfillFailures").mockReturnValue(0);
  vi.spyOn(auth, "watchOwnerLogin").mockImplementation(() => {});
  vi.spyOn(auth, "cliUser").mockResolvedValue(null);
});
afterEach(() => { vi.restoreAllMocks(); setLarkClient(null); setLarkCliForTests(null); syncModules({}); app.db.close(); });
const start = async () => { const stop = await larkStart.start!({ app, background: true }); await Promise.resolve(); stop?.(); };

it("模型旧卡两次真实模块启动仍不换绑、不重发，按钮和表单保持原卡输出与权限", async () => {
  const t = createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_project" });
  const twin = createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_expected" });
  const id = recordInteraction(app, { messageId: "om_model", chatId: "oc_project", conversationId: t.id, runId: null, purpose: "model", allowed: ["ou_owner"], payload: {}, bot: "main" });
  const before = getInteraction(app, id)!;
  await start(); await start();
  expect(getInteraction(app, id)).toEqual(before); expect(requests).toEqual([]);
  expect(all(app.db, "select id from asks where json_extract(context,'$.legacyCard')=?", id)).toEqual([]);
  expect(legacyCardFor("model")?.convert(app, { ...before, allowedUsers: ["owner"] })).toBeNull();
  const action = { value: {}, form_value: { profile: "sample", model: "model-b", effort: "high", modelText: "" } };
  const denied = await handleCardAction(app, { operator: { open_id: "ou_other" }, context: { open_message_id: "om_model" }, action });
  expect(denied.toast).toEqual({ type: "error", content: "只有 ou_owner 可以处理，已提醒" });
  expect(getThread(app, t.id).settings.model).toBeUndefined();
  // The unchanged model-card implementation is the before-refactor output oracle.
  const expected = applyModelCard(app, twin.id, { value: action.value, formValue: action.form_value });
  const actual = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model" }, action });
  expect(actual).toEqual({ card: rawCard(expected.card), toast: { type: "success", content: expected.toast } });
  expect(getThread(app, t.id).settings).toEqual(getThread(app, twin.id).settings);
  expect(getInteraction(app, id)!.purpose).toBe("model");
  expect((await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model" }, action })).toast.content).toBe("已经处理过了");
});

it("模型转换器随飞书关闭撤销、重开恢复，旧按钮值原样传递", () => {
  const legacy = legacyCardFor("model")!;
  const action = { name: "model", value: { action: "model:off" }, formValue: {} };
  expect(legacy.click({} as never, action)).toBe(action);
  syncModules({ modules: { disabled: ["lark"] } }); expect(legacyCardFor("model")).toBeUndefined();
  syncModules({}); expect(legacyCardFor("model")).toBe(legacy);
});
