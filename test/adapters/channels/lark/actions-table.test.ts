import { readdirSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { purposeHandlers } from "../../../../src/adapters/channels/lark/bot/actions/index.ts";
import { actionHandlers as chat } from "../../../../src/adapters/channels/lark/bot/actions/chat.ts";
import { actionHandlers as context } from "../../../../src/adapters/channels/lark/bot/actions/context.ts";
import { actionHandlers as intakeChats } from "../../../../src/adapters/channels/lark/bot/actions/intake-chats.ts";
import { actionHandlers as intakeMeetings } from "../../../../src/adapters/channels/lark/bot/actions/intake-meetings.ts";
import type { CardActionHandlers } from "../../../../src/adapters/channels/lark/bot/actions/shared.ts";
import { createThread, findThread } from "../../../../src/kernel/agent/session/threads.ts";
import { linkIdentity } from "../../../../src/core/users.ts";
import { getInteraction, recordInteraction, type Interaction } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../helpers.ts";

const purposes = [
  "supervisor", "ask", "guest-approval", "meeting-join", "listen-meeting", "meeting-answer",
  "rule-script", "command-gate",
  "watch-brief", "watch-draft", "watch-promote", "probe-proposal", "first-look", "draft", "agent", "model", "pair-rewrite", "credential-login",
];
const directory = new URL("../../../../src/adapters/channels/lark/bot/actions/", import.meta.url);
const tables = await Promise.all(readdirSync(directory)
  .filter((file) => file.endsWith(".ts") && file !== "index.ts" && file !== "shared.ts")
  .map(async (file) => (await import(new URL(file, directory).href)).actionHandlers as CardActionHandlers));

it.each(purposes)("purpose %s has exactly one handler in the table", (purpose) => {
  const handlers = tables.flatMap((table) => Object.entries(table).filter(([key]) => key === purpose).map(([, handler]) => handler));
  expect(handlers).toHaveLength(1);
  expect(purposeHandlers.get(purpose)).toBe(handlers[0]);
});

it("registers the complete set of existing purposes", () => {
  expect([...purposeHandlers.keys()].sort()).toEqual([...purposes].sort());
});

it("keeps model cards in chat and agent cards in context", () => {
  expect(purposeHandlers.get("model")).toBe(chat.model);
  expect(Object.keys(context)).toEqual(["agent"]);
});

it("keeps all watch cards in intake-meetings and intake-chats empty", () => {
  expect(Object.keys(intakeChats)).toEqual([]);
  for (const purpose of ["watch-brief", "watch-draft", "watch-promote"] as const) {
    expect(purposeHandlers.get(purpose)).toBe(intakeMeetings[purpose]);
  }
});

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});

it.each(["unknown-purpose", "constructor", "__proto__"])("unknown purpose %s uses the existing callback fallback", async (purpose) => {
  const app = await testApp();
  apps.push(app);
  const id = await recordInteraction(app, {
    messageId: "om_unknown", chatId: null, conversationId: null, runId: null,
    purpose: purpose as Interaction["purpose"], allowed: [], payload: {},
  });
  expect(purposeHandlers.has(purpose)).toBe(false);
  const result = await handleCardAction(app, {
    operator: { open_id: "ou_clicker" }, context: { open_message_id: "om_unknown" },
    action: { tag: "button", value: { action: "unknown" } },
  });
  expect(result).toEqual({ toast: { type: "warning", content: "找不到对应的会话" } });
  expect((await getInteraction(app, id))?.status).toBe("open");
});

it.each([null, "missing-thread"])("model cards without a session (%s) use the callback fallback", async (conversationId) => {
  const app = await testApp();
  apps.push(app);
  await linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
  const id = await recordInteraction(app, {
    messageId: "om_model_missing", chatId: null, conversationId, runId: null,
    purpose: "model", allowed: [], payload: {},
  });
  const result = await handleCardAction(app, {
    operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model_missing" },
    action: { tag: "button", value: { action: "model:off" } },
  });
  expect(result).toEqual({ toast: { type: "warning", content: "找不到对应的会话" } });
  expect((await getInteraction(app, id))?.status).toBe("open");
});

it.each([
  ["agent", { tag: "button", value: { action: "model:off" } }],
  ["unknown-purpose", { tag: "button", value: { action: "model:off" } }],
  ["agent", { tag: "form", form_value: JSON.stringify({ modelText: "gpt-fast" }) }],
  ["unknown-purpose", { tag: "form", form_value: JSON.stringify({ modelText: "gpt-fast" }) }],
])("recognizes legacy model actions on %s cards", async (purpose, action) => {
  const app = await testApp();
  apps.push(app);
  await linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
  const thread = await createThread(app, {
    userId: "owner", spaceId: "personal", channel: "lark", key: "oc_model",
    settings: { model: "gpt-old" },
  });
  const id = await recordInteraction(app, {
    messageId: "om_model_legacy", chatId: "oc_model", conversationId: thread.id, runId: null,
    purpose: purpose as Interaction["purpose"], allowed: [], payload: {},
  });
  const result = await handleCardAction(app, {
    operator: { open_id: "ou_owner" }, context: { open_message_id: "om_model_legacy" }, action,
  });
  expect(result.toast.type).toBe("success");
  expect(result.card).toBeDefined();
  expect((await findThread(app, thread.id))?.settings.model).toBe("form_value" in action ? "gpt-fast" : null);
  expect((await getInteraction(app, id))?.status).toBe("done");
});
