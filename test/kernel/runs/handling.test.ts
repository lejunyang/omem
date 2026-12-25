import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { handlingOf, handlingText, messageClaims, noteHandling, noteVerdict, noteYield, replyHolder, REPLY_ORDER, yieldTo } from "../../../src/kernel/runs/handling.ts";
import { appendToSource } from "../../../src/context/sources/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { recordChange } from "../../../src/context/items/changes/changes.ts";
import { answeredDirectly, routeWatchedMessages, watchChat } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { resolveTurn } from "../../../src/kernel/agent/session/turn-context.ts";
import { awarenessNote } from "../../../src/loops/chat/awareness.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
const fresh = async () => { const app = await testApp(); apps.push(app); return app; };
const tool = (app: App) => ({ app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner" });

describe("处理归属：谁接手了，后来的让开", () => {
  it("补记四个入口的结论后，认领的每个字段和原来的处理记录都相同", async () => {
    const app = await fresh();
    const event = "om_results";
    const snapshot = async () => {
      const c = messageClaims(app, { channel: "lark", messageId: event, userId: "owner", chatId: "oc_a", entry: "mention" });
      return { claims: { lease: await c.lease(), blocked: await c.blocked(), addressed: await c.addressed(), claimedByRule: await c.claimedByRule(), rule: await c.rule(), situation: await c.situation(), watched: await c.watched(),
        replyContext: await c.replyContext(), delivery: await c.delivery(), holder: await c.holder(), yieldTo: await c.yieldTo(), toldOwner: await c.toldOwner() },
      history: await handlingOf(app, event), text: await handlingText(app, event) };
    };
    const before = await snapshot();
    await noteVerdict(app, { event, actor: "watch", stage: "reply", verdict: "answered" });
    await noteVerdict(app, { event, actor: "rule", stage: "notify", verdict: "notify" });
    await noteVerdict(app, { event, actor: "mention", stage: "triage", verdict: "escalate" });
    await noteVerdict(app, { event, actor: "situation", stage: "new", verdict: null });
    expect(await snapshot()).toStrictEqual(before);

    await noteHandling(app, { event, actor: "situation", decision: "drafted", verdict: "owner", runId: "r" });
    const draft = await snapshot();
    expect(draft.claims.toldOwner).toMatchObject({ actor: "watch", decision: "drafted", runId: "r" });
    for (let i = 0; i < 41; i++) await noteVerdict(app, { event, actor: "rule", stage: "miss", by: `r${i}`, verdict: "quiet" });
    await run(app.db, "update handled_messages set at='2000-01-01' where channel like 'handled:rule:verdict:%'");
    expect(await snapshot()).toStrictEqual(draft);
  });

  it("回复的顺序只写在一处：当场回答、规则、关注、有人找你", async () => {
    expect(REPLY_ORDER).toEqual(["direct", "rule", "watch", "mention"]);
    const app = await fresh();
    await run(app.db, "insert into handled_messages(channel,message_id,rule,at) values('lark','om_1','ctx_a',?)", new Date().toISOString());
    expect(await yieldTo(app, "mention", "om_1")).toMatchObject({ actor: "watch" });
    expect(await yieldTo(app, "watch", "om_1")).toBeNull();
    expect(await yieldTo(app, "rule", "om_1")).toBeNull();
    // A rule claimed it and has not decided yet: nobody steps aside for it (it may still decline).
    await run(app.db, "insert into rule_handled(rule_id,key,at) values('rule_a','lark:om_1',?)", new Date().toISOString());
    expect(await replyHolder(app, "om_1")).toMatchObject({ actor: "rule", decision: "taken" });
    expect(await yieldTo(app, "watch", "om_1")).toBeNull();
    // It handed the message to an agent: the rule's side answers, the 关注 steps aside.
    const fired = (rule: string, key: string, results: unknown[]) =>
      run(app.db, "insert into rule_firings(rule_id,event_key,at,judged_by,results) values(?,?,?,'code',?)", rule, key, new Date().toISOString(), JSON.stringify(results));
    await fired("rule_a", "lark:om_1", [{ action: "notify", ok: true, detail: "已通知本人" }, { action: "agent", ok: true, detail: "交给 helper" }]);
    expect(await yieldTo(app, "watch", "om_1")).toMatchObject({ actor: "rule", decision: "handed" });
    // A rule that only forwarded it or told the owner holds no reply: the 关注 answers as before.
    await run(app.db, "insert into handled_messages(channel,message_id,rule,at) values('lark','om_3','ctx_a',?)", new Date().toISOString());
    await run(app.db, "insert into rule_handled(rule_id,key,at) values('rule_b','lark:om_3',?)", new Date().toISOString());
    await fired("rule_b", "lark:om_3", [{ action: "forward", ok: true, detail: "已转发" }, { action: "notify", ok: true, detail: "已通知本人" }]);
    expect((await handlingOf(app, "om_3")).find((h) => h.actor === "rule")).toMatchObject({ decision: "acted" });
    expect(await replyHolder(app, "om_3")).toMatchObject({ actor: "watch" });
    expect(await yieldTo(app, "watch", "om_3")).toBeNull();
    // One whose agent action failed did not hand it on either.
    await run(app.db, "insert into rule_handled(rule_id,key,at) values('rule_c','lark:om_4',?)", new Date().toISOString());
    await fired("rule_c", "lark:om_4", [{ action: "agent", ok: false, detail: "规则里已经没有这个 Agent" }]);
    expect(await yieldTo(app, "watch", "om_4")).toBeNull();
    // Only reading it is not taking it.
    await run(app.db, "insert into handled_messages(channel,message_id,rule,at) values('lark','om_2','read:ctx_a',?)", new Date().toISOString());
    expect(await replyHolder(app, "om_2")).toBeNull();
  });

  it("有人 @ 了机器人：关注让开，处理记录上写着为什么", async () => {
    const app = await fresh();
    saveAgentSpec(app, { name: "helper", description: "帮忙", prompt: "回答问题。" }, "user");
    await watchChat(app, "oc_team", { spec: "helper", on: "all", reply: "draft" });
    expect(await answeredDirectly(app, "oc_team", "om_asked")).toBe(true);
    expect(await routeWatchedMessages(app, "oc_team", "项目群", [{ id: "om_asked", time: String(Date.now()), sender: "小王", text: "@机器人 接口好了吗" }])).toBe(0);
    const list = await handlingOf(app, "om_asked");
    expect(list.map((h) => [h.actor, h.decision])).toEqual([["direct", "taken"], ["watch", "yielded"]]);
    expect(list[1].reason).toContain("当场回答");
    // Stepping aside is recorded once.
    await noteYield(app, { event: "om_asked", actor: "watch", to: "别的", reason: "第二次" });
    expect((await handlingOf(app, "om_asked")).filter((h) => h.decision === "yielded")).toHaveLength(1);
  });

  it("助手读群聊时看得到哪条消息已经被谁记成了什么；这一轮的处理记录也带进去", async () => {
    const app = await fresh();
    const item = await upsertItem(app, undefined, { title: "退款改造" }, "user");
    const chat = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_team", title: "项目群", lines: ["小王：运费也要退"], meta: { chatId: "oc_team" } });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,create_ms) values('om_r',?,?,1,'user','小王','运费也要退',?)", "oc_team", chat.id, Date.now());
    const c = (await recordChange(app, { itemId: item.id, type: "scope", summary: "运费也要退", refs: [`src:${chat.id}#L1`], origin: "follow", runId: "r_follow" }))!;
    const read = await callTool(tool(app), "read_source", { source: chat.id });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain(`L1 跟进（item-follow）记成了变化（变化 ${c.id}）`);

    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const id = await addMessage(app, thread.id, "user", "运费的事定了吗", null, { externalId: "om_r" });
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "问", input: { conversationId: thread.id }, notBefore: new Date(Date.now() + 60_000).toISOString() });
    const turn = await resolveTurn(app, r.id, thread, (await threadMessages(app, thread.id)).filter((m) => m.id === id), "owner");
    expect(turn.context.handled).toContain("记成了变化");
    expect(await awarenessNote(app, r.id, true, turn)).toContain("这条消息别处已经处理过");
  });

  it("线的页面上每条变化带着谁记的、谁补的，和这条消息上谁让开了", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { title: "退款改造", kind: "line" }, "user");
    const chat = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_team", title: "项目群", lines: ["小王：下周五上线"], meta: { chatId: "oc_team" } });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,create_ms) values('om_d',?,?,1,'user','小王','下周五上线',?)", "oc_team", chat.id, Date.now());
    const ref = `src:${chat.id}#L1`;
    await recordChange(app, { itemId: line.id, type: "deadline", summary: "提到改期", refs: [ref], origin: "owner", runId: "r_a" });
    await recordChange(app, { itemId: line.id, type: "deadline", summary: "上线改到下周五", due: "2026-12-04", refs: [ref], origin: "follow", runId: "r_b" });
    await noteYield(app, { event: "om_d", actor: "mention", to: "关注「项目群」", reason: "关注「项目群」已经接手这条消息的回复" });
    const { workDetail } = await import("../../../src/context/items/work/work-http.ts");
    const d = await workDetail(app, line.id, "owner");
    expect(d.timeline).toHaveLength(1);
    expect(d.timeline[0]).toMatchObject({ origin: "owner", sourceKey: "lark:om_d", added: [expect.objectContaining({ origin: "follow", fields: expect.arrayContaining(["due"]) })], yields: [expect.objectContaining({ label: "有人找你", reason: expect.stringContaining("接手") })] });
    expect(d.yielded.count).toBe(1);
  });
});
