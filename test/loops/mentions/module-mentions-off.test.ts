import { afterEach, expect, it } from "vitest";
import { one } from "../../../src/core/db.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { toolList } from "../../../src/agents/tools.ts";
import { startServer, registeredRoutes } from "../../../src/app/http/server.ts";
import { recordInteraction, getInteraction } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { roleNames } from "../../../src/kernel/agent/role-catalog.ts";
import { createAsk, answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../src/kernel/asks/ask-expiry.ts";
import { consumerActive } from "../../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { queueMentions, type MentionChannel } from "../../../src/loops/mentions/mentions.ts";
import { decideMentionReply } from "../../../src/loops/mentions/mention-reply.ts";
import { syncMentionStartup } from "../../../src/loops/mentions/state.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

afterEach(() => { syncModules({}); registeredRoutes.clear(); });

it("关闭有人找你不挡通用入口，草稿与未处理队列不复活", async () => {
  const home = testHome();
  let app = testApp(home);
  expect(roleNames.includes("mention-triage")).toBe(true);
  expect(toolList().some(t => t.name === "reply_to_asker")).toBe(true);
  expect(__testHandlers.has("mention")).toBe(true);
  const old = createAsk(app, { userId: "owner", conversationId: null, runId: null, kind: "question", question: "示例草稿", options: [{ label: "发" }], context: { handler: "mention-reply", notificationOnly: true } });
  const oldCard = recordInteraction(app, { purpose: "mention-reply", messageId: null, chatId: null, conversationId: null, runId: null, allowed: ["owner"], payload: {} });
  const job = createRun(app, { kind: "mention", title: "示例提醒", input: {}, userId: "owner" });
  const pending = notify(app, { title: "旧草稿", body: "示例", replyDraft: "草稿", userId: "owner", runId: job.id }, { push: false });
  app.db.close();
  writeHomeConfig(home, { modules: { disabled: ["mentions"] } });
  app = testApp(home);
  const at = Date.now();
  const channel = { id: "fixture", messages: () => [], spaceOf: () => "personal" } as unknown as MentionChannel;
  const chat = { id: "fixture", kind: "group" as const, name: "示例群" };
  const seen = (id: string, when: number) => [{ id, atMs: when, sender: "示例", topicId: null }];
  const http = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  try {
    expect((await http.inject("/api/settings")).statusCode).toBe(200);
    expect((await http.inject("/api/mentions")).statusCode).toBe(404);
    expect(roleNames.includes("mention-triage")).toBe(false);
    expect(consumerActive("mention")).toBe(false);
    expect(toolList().some(t => t.name === "reply_to_asker" || t.name === "mention_result")).toBe(false);
    expect(__testHandlers.has("mention")).toBe(false);
    for (const x of [{ kind: "mention", input: "{}" }, { kind: "agent", input: '{"mention":{}}' }, { kind: "first-look", input: '{"mentionLook":{}}' }])
      expect(disabledRunModule(x, () => undefined)).toBe("mentions");
    expect(disabledRunModule({ kind: "agent", input: "{}" }, () => undefined)).toBeUndefined();
    expect(queueMentions(app, channel, chat, seen("during", at))).toBeNull();
    await expect(decideMentionReply(app, { runId: "missing", text: "示例" }, true, null, "owner")).rejects.toThrow("草稿已失效");
    await expect(answerAsk(app, old.id, { choice: 0, by: "owner" })).rejects.toThrow("模块 mentions 已关闭");
    sweepStaleAsks(app);
    syncMentionStartup(app, at);
    expect(getInteraction(app, oldCard)?.status).toBe("expired");
    const context = JSON.parse(one<{ context: string }>(app.db, "select context from notifications where id=?", pending.id)!.context);
    expect(context.replyDraft).toBeUndefined();
    expect(context.quiet).toContain("已关闭");
  } finally {
    await http.close();
    app.db.close();
  }
  writeHomeConfig(home, {});
  app = testApp(home);
  try {
    syncMentionStartup(app, at + 10);
    expect(queueMentions(app, channel, chat, seen("during", at))).toBeNull();
    expect(queueMentions(app, channel, chat, seen("fresh", at + 20))?.kind).toBe("mention");
    expect(getAsk(app, old.id).status).not.toBe("pending");
    expect(getInteraction(app, oldCard)?.status).toBe("expired");
    const context = JSON.parse(one<{ context: string }>(app.db, "select context from notifications where id=?", pending.id)!.context);
    expect(context.replyDraft).toBeUndefined();
    expect(context.quiet).toContain("已关闭");
  } finally {
    app.db.close();
  }
});
