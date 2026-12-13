import { readdirSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { purposeHandlers } from "../../../../src/adapters/channels/lark/bot/actions/index.ts";
import type { CardActionHandlers } from "../../../../src/adapters/channels/lark/bot/actions/shared.ts";
import { getInteraction, recordInteraction, type Interaction } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../helpers.ts";

const purposes = [
  "supervisor", "ask", "guest-approval", "meeting-join", "listen-meeting", "meeting-answer",
  "rule-script", "command-gate", "mention-reply", "mention-reply-rest",
  "watch-brief", "watch-draft", "watch-promote", "probe-proposal", "first-look", "draft", "agent", "model",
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

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});

it.each(["unknown-purpose", "constructor", "__proto__"])("unknown purpose %s uses the existing callback fallback", async (purpose) => {
  const app = testApp();
  apps.push(app);
  const id = recordInteraction(app, {
    messageId: "om_unknown", chatId: null, conversationId: null, runId: null,
    purpose: purpose as Interaction["purpose"], allowed: [], payload: {},
  });
  expect(purposeHandlers.has(purpose)).toBe(false);
  const result = await handleCardAction(app, {
    operator: { open_id: "ou_clicker" }, context: { open_message_id: "om_unknown" },
    action: { tag: "button", value: { action: "unknown" } },
  });
  expect(result).toEqual({ toast: { type: "warning", content: "找不到对应的会话" } });
  expect(getInteraction(app, id)?.status).toBe("open");
});
