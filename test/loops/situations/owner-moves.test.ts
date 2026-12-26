import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { addMessage, createThread, type ThreadMessage } from "../../../src/kernel/agent/session/threads.ts";
import { decide } from "../../../src/kernel/asks/decision.ts";
import { ladderToday } from "../../../src/kernel/runs/ladder.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { watchDeepLimit } from "../../../src/loops/intake/watch-trial.ts";
import { moveMatcher, movesForRound, sharedOwnerMoves, type OwnerMove, relayOwnerMoves, tickSituations } from "../../../src/loops/situations/awareness.ts";
import { registerSituationRoutes, registerSituationStartRoute } from "../../../src/loops/situations/http.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { ownerRelayLimit, recordSituationMark } from "../../../src/loops/situations/marks.ts";

vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ receive: vi.fn(async () => ({ runId: "run" })) }));
vi.mock("../../../src/kernel/asks/decision.ts", () => ({ decide: vi.fn(async () => ({ choice: "yes" })), decisionReady: () => true }));
afterEach(() => vi.clearAllMocks());

async function setup() {
  const app = await testApp();
  const c = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "跟进", knobs: { instanceKey: "chat", batchMinutes: 1 } });
  await routeSituation(app, c, { key: "first", kind: "message", at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A", kind: "group" }, message: { id: "first", type: "text",
      text: "单号 12345678 https://example.org/case?id=1", mentionsBot: false, mentionsOwner: false } }, "rule");
  const [i] = await listSituations(app, "owner", { contextId: c.id });
  const ext = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const at = Date.now();
  async function mark(belongs: boolean, opts: { local?: boolean; mixed?: boolean; failed?: boolean; at?: number } = {}) {
    const r = await createRun(app, { kind: "ask", title: "判断", lane: i.conversationId, userId: i.userId, input: { situation: i.id } });
    await addMessage(app, i.conversationId, "user", "单号 12345678", r.id, { situationOwnerMoves: true, situationOwnerLocal: opts.local });
    if (opts.mixed) await addMessage(app, i.conversationId, "user", "另一条", r.id, { situationEvent: "lark:other" });
    await run(app.db, "update runs set status=? where id=?", opts.failed ? "failed" : "done", r.id);
    return { seq: await recordSituationMark(app, i, "business", { belongs }, r.id, opts.at ?? at), id: r.id };
  }
  const move = (key: string, text: string, chat = "oc_other"): OwnerMove => ({ key, at: new Date(at).toISOString(), text, chat });
  vi.clearAllMocks();
  return { app, c, i, ext, at, mark, move };
}

describe("本人在别处的发言", () => {
  it("先按对象过滤，不把群名、首页或不同的链接当成依据；关联群的话仍可送达", async () => {
    const { app, i, move } = await setup();
    const matches = await moveMatcher(app, { ...i, watch: '["shop.api"]', title: "https://example.org/" });
    expect(["再试一下", "项目 A", "https://example.org/", "https://example.org/case?id=2", "shop.api2", "abc12345678"].map(matches)).toEqual(Array(6).fill(false));
    expect(["编号12345678", "https://example.org/case?id=1", "SHOP.API 已上线"].map(matches)).toEqual([true, true, true]);
    const batch = [move("lark:x", "可以了"), move("lark:y", "单号 12345678 已退"), move("lark:z", "我接手", "oc_demo")];
    expect(await relayOwnerMoves(app, i, batch)).toBe(2);
    expect(await relayOwnerMoves(app, i, batch)).toBe(0);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(receive).toHaveBeenCalledOnce();
    expect(await one(app.db, "select window_until from situation_instances where id=?", i.id)).toEqual({ window_until: i.windowUntil });
    const { meta, text } = vi.mocked(receive).mock.calls[0][1];
    expect(text).not.toContain("可以了");
    expect(meta).toMatchObject({ situationOwnerMoves: true, situationRoutine: true, situationOwnerLocal: true, triaged: "situation-awareness" });
    expect(meta).not.toHaveProperty("addressed");
    app.config.firstLook.ladder = "shared";
    expect(await watchDeepLimit(app, i.conversationId, [{ meta } as ThreadMessage])).toBeNull();
    expect((await ladderToday(app, i.userId)).deep.used).toBe(1);
    app.config.firstLook.perDay.deep = 1;
    expect(await relayOwnerMoves(app, i, [move("lark:later", "单号 12345678")])).toBe(0);
    expect(decide).toHaveBeenCalledTimes(2);
    app.db.close();
  });

  it("并行的轮次共享分页，消息和采集副本合并，同一时刻超过一页也不漏，弱关联完全不叫模型", async () => {
    const { app, i, ext, at } = await setup();
    for (let k = 0; k < 68; k++) {
      await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values(?,?,'小王','owner',?,?)",
        `om_${100 + k}`, `group_${k}`, k === 67 ? "单号 12345678 的结论" : "再试一下", at);
    }
    await addMessage(app, ext.id, "user", "重复副本", null, { externalId: "om_100" });
    const rounds = [i, { ...i, id: "other", current: "另一单", title: "另一单", chatId: "group_2", conversationId: "other" }];
    const first = await sharedOwnerMoves(app, rounds);
    expect(first).toHaveLength(30);
    expect((await movesForRound(app, rounds[1], first)).map(m => m.key)).toEqual(["lark:om_102"]);
    expect(await movesForRound(app, i, first)).toHaveLength(0);
    await tickSituations(app);
    expect(decide).not.toHaveBeenCalled();
    await tickSituations(app);
    await tickSituations(app);
    expect(decide).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledOnce();
    expect(vi.mocked(receive).mock.calls[0][1].text).toContain("单号 12345678 的结论");
    app.db.close();
  });

  it("两次独立负反馈临时暂停跨会话判断，撤销、到期、收到肯定、收尾都会解除，关联群不受影响", async () => {
    const { app, c, i, at, mark, move } = await setup();
    const a = await mark(false, { at: at - 3600_000 });
    await recordSituationMark(app, i, "business", { belongs: false }, a.id, at - 3600_000);
    await mark(false, { local: true });
    await mark(false, { mixed: true });
    await mark(false, { failed: true });
    expect(await ownerRelayLimit(app, i)).toBeNull();
    const b = await mark(false);
    expect(await ownerRelayLimit(app, i)).toMatchObject({ until: i.windowUntil, marks: [b.seq, expect.any(Number)] });
    const long = { ...i, windowUntil: new Date(at + 2 * 86400_000).toISOString() };
    expect((await ownerRelayLimit(app, long))?.until).toBe(new Date(at + 86400_000).toISOString());
    expect(await ownerRelayLimit(app, long, at + 86400_000 - 1)).not.toBeNull();
    expect(await ownerRelayLimit(app, long, at + 86400_000)).toBeNull();
    expect(await ownerRelayLimit(app, { ...i, status: "ended" })).toBeNull();
    expect(await ownerRelayLimit(app, { ...i, id: "other" })).toBeNull();
    const skipped = move("lark:x", "单号 12345678");
    await relayOwnerMoves(app, i, [skipped]);
    expect(decide).not.toHaveBeenCalled();
    await relayOwnerMoves(app, i, [move("lark:y", "我处理了", i.chatId!)]);
    expect(decide).toHaveBeenCalledOnce();
    expect(await all(app.db, "select seq from situation_marks where kind='owner-relay'")).toHaveLength(1);
    const server = Fastify();
    let user = "owner";
    registerSituationRoutes(server, app, () => user);
    registerSituationStartRoute(server, app, () => user);
    const read = async () => (await server.inject(`/api/situation-instances?contextId=${c.id}`)).json()[0].ownerRelay;
    expect(await read()).toEqual(await ownerRelayLimit(app, i));
    const restore = (latest: number) => server.inject({ method: "POST", url: `/api/situations/instances/${i.id}/restore-owner-relay`, payload: { latest } });
    user = "member";
    expect((await restore(b.seq)).statusCode).toBe(403);
    user = "owner";
    expect((await restore(a.seq)).statusCode).toBe(409);
    expect((await restore(b.seq)).json()).toEqual({ restored: true });
    expect(await read()).toBeNull();
    await relayOwnerMoves(app, i, [skipped]);
    expect(decide).toHaveBeenCalledOnce();
    await mark(false);
    expect(await ownerRelayLimit(app, i)).toBeNull();
    await mark(false);
    expect(await ownerRelayLimit(app, i)).not.toBeNull();
    await mark(true);
    expect(await ownerRelayLimit(app, i)).toBeNull();
    await server.close();
    app.db.close();
  });
});
