import { expireContexts, saveContext } from "../../../src/loops/intake/listen.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { afterEach, expect, it, vi } from "vitest";
import { all } from "../../../src/core/db.ts";
import { answerAsk, createAsk } from "../../../src/kernel/asks/asks.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { tools } from "../../../src/kernel/tools/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { activeSituationsNote, tickSituations } from "../../../src/loops/situations/awareness.ts";
import { claimSituationQuestion, situationChatScope } from "../../../src/loops/situations/chat.ts";
import { escalateSituation, tickEscalations } from "../../../src/loops/situations/escalations.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { flushWatchSignals, noteCapturedMessages } from "../../../src/loops/situations/watch.ts";
import { testApp } from "../../helpers.ts";

const closed = { modules: { disabled: ["situations"] } };
afterEach(() => syncModules({}));

it("关闭持续跟进不认领、不排队、不调用渠道；仍可查历史及手动结束，再开恢复", async () => {
  const app = await testApp();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const c = (await saveSituation(app, "owner", { name: "项目 A", note: "检查", rule: {
      trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code",
      conditions: { field: "message.text", op: "contains", value: "告警" },
    }, knobs: { instanceKey: "chat", claimChat: true, reply: "draft" } })).context;
    const event = { key: "signal-a", kind: "message" as const, at: new Date().toISOString(), via: "test" as const,
      chat: { id: "oc_example", name: "项目 A", kind: "group" as const },
      sender: { id: "ou_example", name: "小王", kind: "user" as const },
      message: { id: "msg-a", text: "告警", type: "text", mentionsBot: false, mentionsOwner: false } };
    await routeSituation(app, c, event, "rule-a");
    const [i] = await listSituations(app, "owner");
    expect(i).toBeDefined();
    expect(tools.some(t => t.name === "start_situation")).toBe(true);
    const size = async () => (await all(app.db, "select id from runs")).length;
    const before = await size();
    const card = await createAsk(app, { runId: null, userId: "owner", kind: "question", question: "启用？", options: [{ label: "启用" }], context: { handler: "situation-enable" } });
    syncModules(closed);
    expect(tools.some(t => t.name === "start_situation")).toBe(false);
    expect(await disabledRunModule({ kind: "ask", input: JSON.stringify({ situation: i.id }) }, () => undefined)).toBe("situations");
    expect(await disabledRunModule({ kind: "first-look", input: JSON.stringify({ source: "situation", situation: { instanceId: i.id } }) }, () => undefined)).toBe("situations");
    expect(await disabledRunModule({ kind: "first-look", input: JSON.stringify({ source: "situation", situationTeam: { contextId: c.id } }) }, () => undefined)).toBe("situations");
    expect(await disabledRunModule({ kind: "item-settle", input: JSON.stringify({ situationTeaching: i.itemId }) }, () => undefined)).toBe("situations");
    expect(await disabledRunModule({ kind: "ask", input: "{}" }, () => undefined)).toBeUndefined();
    await expect(answerAsk(app, card.id, { choice: 0, by: "owner" })).rejects.toThrow(/模块.*关闭/);
    expect(await routeSituation(app, c, { ...event, key: "signal-b" }, "rule-a")).toMatchObject({ yielded: true });
    expect(await claimSituationQuestion(app, { chatId: "oc_example", messageId: "msg-b", senderId: "ou_example", senderName: "小王", userId: "owner", text: "告警", bot: "main" })).toBe(false);
    expect((await situationChatScope(app, i, true)).chats).toEqual([]);
    await expect(receive(app, { conversationId: i.conversationId, userId: "owner", text: "重试" })).rejects.toThrow(/模块已关闭/);
    expect(await activeSituationsNote(app, "owner")).toBe("");
    await expect(escalateSituation(app, i, "x", "升级", "run-x")).rejects.toThrow(/模块已关闭/);
    const batch = vi.fn(() => [{ id: "msg-b", text: "告警" }]);
    await noteCapturedMessages(app, batch);
    expect(batch).not.toHaveBeenCalled();
    expect(await flushWatchSignals(app)).toBe(0);
    await tickSituations(app);
    await tickEscalations(app);
    await saveContext(app, { id: c.id, kind: "situation", expiresAt: "2000-01-01T00:00:00.000Z" });
    expect(await expireContexts(app)).toBe(0);
    await saveContext(app, { id: c.id, kind: "situation", expiresAt: null });
    expect(await size()).toBe(before);
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    expect((await server.inject({ method: "POST", url: `/api/listen/${c.id}/start`, payload: { about: "不应开始" } })).statusCode).toBe(404);
    expect((await server.inject(`/api/situation-instances/${i.id}`)).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: `/api/situation-instances/${i.id}/end`, payload: { summary: "手动结束" } })).statusCode).toBe(200);
    expect((await listSituations(app, "owner"))[0].status).toBe("ended");
    await server.close(); server = undefined;
    syncModules({});
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    expect((await server.inject({ method: "POST", url: `/api/listen/${c.id}/start`, payload: { about: "重新启用后" } })).statusCode).toBe(200);
    expect(await listSituations(app, "owner")).toHaveLength(2);
  } finally { await server?.close(); app.db.close(); }
});
