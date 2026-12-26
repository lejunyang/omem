import { afterEach, expect, it, vi } from "vitest";
import { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { createThread, addMessage } from "../../../src/kernel/agent/session/threads.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { itemEvents } from "../../../src/context/items/store.ts";
import { situationOwnerMoves } from "../../../src/loops/situations/awareness.ts";
import { tickEscalations } from "../../../src/loops/situations/escalations.ts";
import { closeDueSituations, finishSituation, listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { situationCutoff, syncSituationStartup } from "../../../src/loops/situations/state.ts";
import { backfillWatch, flushWatchSignals } from "../../../src/loops/situations/watch.ts";
import { testApp, writeHomeConfig } from "../../helpers.ts";

const sideEffect = vi.hoisted(() => vi.fn());
vi.mock("../../../src/kernel/channels/registry.ts", async (original) => ({
  ...await original<typeof import("../../../src/kernel/channels/registry.ts")>(),
  deliverTo: sideEffect,
}));
afterEach(() => { syncModules({}); sideEffect.mockClear(); });

it("跨落盘重开只接受新信号；旧升级留历史不补送，旧轮仍可手动结束", async () => {
  let app = await testApp();
  const t = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const signal = (id: string, chat: string, at: number) => ({
    key: id, kind: "message" as const, at: iso(at), via: "test" as const,
    chat: { id: chat, name: chat, kind: "group" as const },
    sender: { id: "ou_example", name: "小王", kind: "user" as const },
    message: { id, text: "发布告警", type: "text", mentionsBot: false, mentionsOwner: false },
  });
  try {
    const c = (await saveSituation(app, "owner", { name: "项目 A", note: "检查", rule: {
      trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code",
      conditions: { field: "message.text", op: "contains", value: "发布告警" },
    }, knobs: { instanceKey: "chat", claimChat: true, reply: "draft" } })).context;
    await routeSituation(app, c, signal("old-start", "oc_old", t - 100), "rule");
    const [old] = await listSituations(app, "owner");
    const round = async () => (await one<{ status: string; startedAt: string; windowUntil: string; quietUntil: string | null }>(app.db,
      "select status,started_at startedAt,window_until windowUntil,quiet_until quietUntil from situation_instances where id=?", old.id))!;
    await run(app.db, "update situation_instances set started_at=?,window_until=?,watch=? where id=?",
      iso(t - 100), iso(t + 10000), '["shop.api"]', old.id);
    const oldSteps = JSON.stringify([{ kind: "command", step: 0 }]);
    await run(app.db, "insert into situation_escalations(id,instance_id,context_id,scene,note,status,due_at,started_at,steps,run_id) values(?,?,?,'{}','旧待发送','waiting',?,?,?,?)",
      "escalation-old", old.id, c.id, iso(t + 250), iso(t - 100), oldSteps, "run-old");
    const existingItemHistory = (await itemEvents(app, old.itemId)).length;
    expect(existingItemHistory).toBeGreaterThan(0);
    const home = app.home;
    writeHomeConfig(home, { modules: { disabled: ["situations"] } });
    app.db.close();
    app = await App.open(home);
    await syncSituationStartup(app, t + 100);
    expect(await one(app.db, "select status,steps from situation_escalations where id=?", "escalation-old")).toEqual({ status: "cancelled", steps: oldSteps });
    const besides = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const addMove = async (text: string, at: number) => {
      const msg = await addMessage(app, besides.id, "user", text);
      await run(app.db, "update messages set created_at=? where id=?", iso(at), msg);
    };
    await addMove("停用中的旧进展", t + 150);
    const capture = (id: string, at: number) => persistChatMessages(app, {
      chatId: "oc_capture", spaceId: "personal", name: "示例采集",
      messages: [{ message_id: id, chat_id: "oc_capture", msg_type: "text", content: "shop.api", create_time: String(at),
        sender: { id: "ou_other", name: "小明", sender_type: "user" } }],
    });
    await capture("old-capture", t + 160);
    await run(app.db, "insert into situation_feedback(instance_id,actor,text) values(?,'user','停用中积压')", old.id);
    writeHomeConfig(home, {});
    app.db.close();
    app = await App.open(home);
    expect(await syncSituationStartup(app, t + 300)).toBe(t + 300);
    expect(await syncSituationStartup(app, t + 400)).toBe(t + 300);
    expect(await situationCutoff(app)).toBe(t + 300);
    expect(await one(app.db, "select 1 from situation_feedback where instance_id=?", old.id)).toBeUndefined();
    await tickEscalations(app, t + 350);
    expect(sideEffect).not.toHaveBeenCalled();
    expect(await itemEvents(app, old.itemId)).toHaveLength(existingItemHistory);
    expect((await round()).status).toBe("active");
    expect(await backfillWatch(app, { id: old.id, startedMs: t - 100, watch: ["shop.api"] })).toBe(0);
    await capture("fresh-capture", t + 320);
    expect(await backfillWatch(app, { id: old.id, startedMs: t - 100, watch: ["shop.api"] })).toBe(1);
    expect(await flushWatchSignals(app)).toBe(1);
    expect(await routeSituation(app, c, signal("old-replay", "oc_old", t + 200), "rule")).toMatchObject({ yielded: true });
    expect(await routeSituation(app, c, signal("new-start", "oc_new", t + 500), "rule")).not.toMatchObject({ yielded: true });
    await addMove("重开后的新进展", t + 600);
    expect((await situationOwnerMoves(app, { ...old, watch: '["新进展","旧进展"]', startedAt: iso(t - 100) })).map(m => m.text)).toContain("重开后的新进展");
    expect((await situationOwnerMoves(app, { ...old, watch: '["新进展","旧进展"]', startedAt: iso(t - 100) })).map(m => m.text)).not.toContain("停用中的旧进展");

    const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from runs"))!.n;
    const before = await count();
    // A round whose deadline was during the pause doesn't send a delayed closure.
    await run(app.db, "update situation_instances set window_until=? where id=?", iso(t + 250), old.id);
    await closeDueSituations(app, t + 700);
    expect(await count()).toBe(before);
    expect((await round()).status).toBe("active");
    expect(await flushWatchSignals(app)).toBe(0);
    expect((await finishSituation(app, "owner", old.id, "手动结束")).status).toBe("ended");
    expect((await listSituations(app, "owner")).some(i => i.chatId === "oc_new" && i.status === "active")).toBe(true);
  } finally { app.db.close(); }
});
