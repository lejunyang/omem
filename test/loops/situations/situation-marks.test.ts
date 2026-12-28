import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { routeSituation, listSituations } from "../../../src/loops/situations/instances.ts";
import { recordSituationMark, situationMarks } from "../../../src/loops/situations/marks.ts";
import { situationPrompt } from "../../../src/loops/situations/prompt.ts";
import { registerSituationRoutes } from "../../../src/loops/situations/http.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { deliverFirst } from "../../../src/kernel/agent/first-look/first-look.ts";
vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ receive: vi.fn(async (app, input) => ({ runId: (await createRun(app, { kind: "ask", title: "处理", lane: input.conversationId, userId: input.userId, input: { conversationId: input.conversationId } })).id })) }));
afterEach(() => setLarkClient(null));
async function setup() {
  const app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  const c = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查", knobs: { instanceKey: "chat", reply: "shadow", batchMinutes: 0 } });
  await routeSituation(app, c, { key: "first", kind: "message", at: new Date().toISOString(), via: "test", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, message: { id: "first", type: "text", text: "问题", mentionsBot: false, mentionsOwner: false } }, "rule");
  const i = (await listSituations(app, "owner", { contextId: c.id }))[0];
  const r = (await one<{ id: string }>(app.db, "select id from runs where lane=?", i.conversationId))!;
  const ctx = { app, runId: r.id, userId: "owner", actor: "agent" as const, role: "assistant" as const, spaceId: "personal", spaces: null, tools: null };
  return { app, c, i, r, ctx };
}
describe("只记不发的回复和按单记录", () => {
  it("“只记不发”不发消息且保留运行和依据，收尾带上已存回复与后来真人答复", async () => {
    const { app, c, i, r, ctx } = await setup();
    const send = vi.fn();
    setLarkClient({ im: { message: { create: send, reply: send } } } as never);
    expect(await callTool(ctx, "lark_send", { chat_id: "oc_demo", text: "已核对 [材料](src:demo#L1)" })).toMatchObject({ isError: false, text: expect.stringContaining("只记不发") });
    expect(send).not.toHaveBeenCalled();
    const shadow = (await one<{ seq: number; run_id: string }>(app.db, "select seq,run_id from situation_marks where kind='shadow'"))!;
    expect(shadow.run_id).toBe(r.id);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values('later','oc_demo','小林','user','最后确认恢复',?)", Date.now() + 1000);
    const prompt = await situationPrompt(app, i, "已有材料", true, true);
    expect(prompt).toContain("这一次选了“只记不发”");
    expect(prompt).toContain(`"seq":${shadow.seq}`);
    expect(prompt).toContain("最后确认恢复");
    expect((await callTool(ctx, "mark_situation", { kind: "shadow-verdict", shadow: shadow.seq, verdict: "correct", evidence: "真人确认恢复" })).isError).toBe(false);
    const fast = await createRun(app, { kind: "first-look", title: "先看", userId: "owner", lane: i.conversationId, input: {} });
    const delivery = await deliverFirst(app, fast, { source: "situation", userId: "owner", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, messages: [], brief: "", probes: [], to: "chat", direct: true, situation: { instanceId: i.id, contextId: c.id, name: "项目 A", text: "", event: {} } }, [], { outcome: "answered", text: "先看结论", evidence: "查到记录", by: "model" });
    expect(delivery.to).toBe("none");
    expect(send).not.toHaveBeenCalled();
    expect(await all(app.db, "select seq from situation_marks where kind='shadow'")).toHaveLength(2);
    // What only the owner can decide still reaches him in shadow (only him, never the group), and is no shadow.
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const request = vi.fn(async () => ({ code: 0, data: { message_id: "om_eph" } }));
    setLarkClient({ im: { message: { create: send, reply: send } }, request } as never);
    const ask = await deliverFirst(app, fast, { source: "situation", userId: "owner", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, messages: [{ id: "om_q", text: "要不要现在清退？", sender: "小王", topicId: null, at: new Date().toISOString() }], brief: "", probes: [], to: "ephemeral", direct: false, situation: { instanceId: i.id, contextId: c.id, name: "项目 A", text: "", event: {} } }, [{ id: "om_q", text: "要不要现在清退？", sender: "小王", topicId: null, at: new Date().toISOString() }], { outcome: "owner", text: "要不要现在清退？", evidence: "查到残留", by: "model" });
    expect(ask.to).toBe("ephemeral");
    expect(request).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(await all(app.db, "select seq from situation_marks where kind='shadow'")).toHaveLength(2);
    app.db.close();
  });

  it("已存回复和真人材料分页读到末尾，不丢第1001条或同时间消息", async () => {
    const { app, i, ctx } = await setup();
    for (let n = 0; n < 1005; n++) await recordSituationMark(app, i, "shadow", { content: `影子${n}` }, ctx.runId);
    const received: number[] = [];
    let after = 0;
    for (;;) {
      const result = await callTool(ctx, "read_situation_review", { kind: "shadow", after, limit: 50 });
      expect(result.isError).toBe(false);
      const page = JSON.parse(result.text);
      received.push(...page.rows.map((s: { seq: number }) => s.seq));
      if (!page.more) break;
      after = page.next;
    }
    expect(new Set(received).size).toBe(1005);
    const at = Date.now() + 1000;
    for (let n = 0; n < 3; n++) await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,content,create_ms) values(?,'oc_demo','小林','user',?,?)", `later-${n}`, `答复${n}`, at);
    const first = JSON.parse((await callTool(ctx, "read_situation_review", { kind: "human", limit: 2 })).text);
    expect(first.more).toBe(true);
    const last = JSON.parse((await callTool(ctx, "read_situation_review", { kind: "human", limit: 2, after: first.next, message: first.message })).text);
    expect(last.rows.map((m: { content: string }) => m.content)).toEqual(["答复2"]);
    expect(last.more).toBe(false);
    expect((await callTool({ ...ctx, runId: null }, "read_situation_review", { kind: "shadow" })).isError).toBe(true);
    app.db.close();
  });

  it("first-response只记一次，处理者仅能记本次判断，读接口本人可用且限制条数", async () => {
    const { app, c, i, ctx } = await setup();
    await recordSituationMark(app, i, "first-response", { by: "bot" }, ctx.runId);
    await recordSituationMark(app, i, "first-response", { by: "owner" }, ctx.runId);
    expect(await all(app.db, "select seq from situation_marks where kind='first-response'")).toHaveLength(1);
    for (const a of [{ kind: "business", belongs: false, guide: "找项目 B", evidence: "范围说明" }, { kind: "outcome", outcome: "guided", evidence: "引导到项目 B" }, { mode: "assist" }]) {
      expect((await callTool(ctx, "kind" in a ? "mark_situation" : "update_situation", a)).isError).toBe(false);
    }
    expect((await callTool({ ...ctx, runId: null }, "mark_situation", { kind: "business", belongs: true, evidence: "范围" })).isError).toBe(true);
    expect((await callTool(ctx, "mark_situation", { kind: "shadow-verdict", shadow: 9999, verdict: "wrong", evidence: "不是本次" })).isError).toBe(true);
    const server = Fastify();
    let user = "owner";
    registerSituationRoutes(server, app, () => user);
    expect((await server.inject({ url: `/api/situations/${c.id}/marks` })).json()).toHaveLength(4);
    expect((await server.inject({ url: `/api/situations/${c.id}/marks?from=2999-01-01T00:00:00.000Z` })).json()).toHaveLength(0);
    const plan = await queryPlan(app.db, "select seq from situation_marks where context_id=? and at>=? order by at desc,seq desc limit 1000", [c.id, "2000-01-01"], ["situation_marks_context_at"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("situation_marks_context_at");
    user = "member";
    expect((await server.inject({ url: `/api/situations/${c.id}/marks` })).statusCode).toBe(403);
    for (let n = 0; n < 1005; n++) await recordSituationMark(app, i, "business", { belongs: true }, ctx.runId);
    expect(await situationMarks(app, "owner", c.id)).toHaveLength(1000);
    await server.close();
    app.db.close();
  });
});
