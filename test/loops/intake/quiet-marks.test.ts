import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testHome } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import * as oneshot from "../../../src/kernel/agent/backends/oneshot.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { aiIgnoreMatch } from "../../../src/kernel/asks/notify-ai-gate.ts";
import { addIgnoreRule } from "../../../src/kernel/asks/notify-lessons.ts";
import { previewDecisionPlan } from "../../../src/kernel/asks/plans/manage.ts";
import { noteVerdict, type Verdict, type VerdictEntry } from "../../../src/kernel/runs/handling.ts";
import type { MentionChannel } from "../../../src/loops/mentions/channel.ts";
import { noteAsk } from "../../../src/loops/mentions/reply-learn.ts";
import { triage, triageMaterial } from "../../../src/loops/mentions/triage.ts";
import { coachTask } from "../../../src/loops/intake/listen-coach.ts";
import { defaultContext, getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { markRemind, quietMessages } from "../../../src/loops/intake/quiet-marks.ts";

let app: App;
const chat = "oc_demo";
const channel: MentionChannel = { id: "test", label: "测试渠道", messages: () => [], inChat: () => true, spaceOf: () => "personal", ownerSeen: async () => false, takenElsewhere: () => false, ruleKey: (id) => id, talkAround: () => "", senderLine: (_app, _user, m) => m.sender, handedLines: () => [], ownerConversation: () => null, readHint: "" };
beforeEach(async () => {
  app = await testApp(await testHome({ ai: { providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" } } }));
  setKey(app.home, "demo", "test-key");
  await run(app.db, "insert into lark_cursors(chat_id,name) values(?,'项目 A 讨论群')", chat);
  setDecisionFetchForTests(async (_url, init) => Response.json({ answers: Object.fromEntries(Object.entries(JSON.parse(String(init!.body)).questions as Record<string, { type: string }>).map(([id, q]) =>
    [id, q.type === "choice" ? { type: "choice", choice: "ignore", probabilities: { ignore: 0.95 } } : { type: "noul", noul: 0.05 }])) }));
});
afterEach(async () => {
  vi.restoreAllMocks(); setDecisionFetchForTests(null);
  await new Promise<void>((r) => setImmediate(r)); await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true });
});
const said = (id: string, text: string) => run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,content,create_ms) values(?,?,'小王',?,?)", id, chat, text, Date.now());
const verdict = (event: string, actor: VerdictEntry, v: Verdict, runId?: string, by?: string) => noteVerdict(app, { event, actor, stage: "triage", verdict: v, runId, by });
/** 有人找你、判成不用管的一次。 */
async function ignored(id: string, text: string) {
  await said(id, text);
  const ref = (await createRun(app, { kind: "mention", userId: "owner", spaceId: "personal", title: "有人找你", input: { chatId: chat, messageIds: [id] } })).id;
  expect((await triage(app, "owner", { 消息: text }, { ref, chatId: chat, needProgress: false })).action).toBe("ignore");
  await verdict(id, "mention", "quiet", ref);
  return ref;
}

it("标“这条该提醒我”：进“不用提醒”的反例、判断方案的回放和关注复盘；取消后都撤掉", async () => {
  const ref = await ignored("om_1", "发布单还差你点一下"), other = await ignored("om_2", "收到，谢谢");
  await addIgnoreRule(app, "owner", "群里的客套话不用提醒", "谢谢");
  await markRemind(app, "owner", "om_1", true);
  expect((await quietMessages(app, "owner", "mention")).messages.map((m) => [m.id, m.marked])).toEqual([["om_2", false], ["om_1", true]]);

  const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue('{"mute":false,"ruleId":null}');
  await aiIgnoreMatch(app, { userId: "owner", title: "发布单等你确认" });
  expect(ask.mock.calls[0][1]).toContain("发布单还差你点一下");
  const material = () => triageMaterial(app, "owner", channel, { chatId: chat, chatName: "项目 A 讨论群", chatKind: "group", topicId: null, spaceId: "personal", messages: [] });
  expect(JSON.stringify(await material())).toContain("发布单还差你点一下");

  const label = (id: string) => one<{ label: string | null; label_why: string | null }>(app.db, "select label, label_why from decisions where ref = ? and scene = 'triage'", id);
  expect(await label(ref)).toMatchObject({ label: "needed", label_why: expect.stringContaining("该提醒我") });
  expect((await label(other))!.label).toBeNull();
  const replay = () => previewDecisionPlan({ app, userId: "owner", spaces: null }, { task: "triage", scope: "global", add: [{ id: "later", instructions: "和发布有关？", pick: "notify" }] });
  expect(await replay()).toMatchObject({ recomputed: 2, needed: 1, missed: 1 });

  expect(await coachTask(app, await defaultContext(app))).toContain("发布单还差你点一下");
  expect(await all(app.db, "select verdict from reply_samples where verdict = 'should-reply'")).toHaveLength(1);

  await markRemind(app, "owner", "om_1", false);
  expect((await quietMessages(app, "owner", "mention")).messages.every((m) => !m.marked)).toBe(true);
  expect(JSON.stringify(await material())).not.toContain("发布单还差你点一下");
  expect((await label(ref))!.label).toBeNull();
  expect(await all(app.db, "select verdict from reply_samples where verdict is not null")).toEqual([]);
});

it("一次分诊合并两条消息，最后一条标记取消时才撤掉整批的标签和案例纠正", async () => {
  const ref = await ignored("om_a", "请看一下发布单");
  await said("om_b", "今天要确认");
  await verdict("om_b", "mention", "quiet", ref);
  await noteAsk(app, "owner", ref, channel, { chatId: chat, chatName: "项目 A", chatKind: "group", topicId: null },
    ["om_a", "om_b"].map(id => ({ id, sender: "小王", senderId: null, atMs: Date.now(), text: id, topicId: null, quoted: null, sourceId: null, ref: null })));
  const labels = () => one(app.db, "select label, verdict from decisions d join reply_samples s on d.ref = s.id where d.ref = ? and d.scene = 'triage'", ref);
  await markRemind(app, "owner", "om_a", true);
  await markRemind(app, "owner", "om_b", true);
  await markRemind(app, "owner", "om_a", false);
  expect((await quietMessages(app, "owner", "mention")).messages.filter(m => m.marked).map(m => m.id)).toEqual(["om_b"]);
  expect(await labels()).toEqual({ label: "needed", verdict: "should-reply" });
  await markRemind(app, "owner", "om_b", false);
  expect(await labels()).toEqual({ label: null, verdict: null });
});

it("消息编号互为前缀，标记和取消只影响各自的案例", async () => {
  await ignored("om_10", "周一发布");
  await ignored("om_1", "周二开会");
  await markRemind(app, "owner", "om_10", true);
  await markRemind(app, "owner", "om_1", true);
  const marked = () => all(app.db, "select ask from reply_samples where verdict = 'should-reply' order by message_ids");
  expect(await marked()).toEqual([{ ask: "周二开会" }, { ask: "周一发布" }]);
  await markRemind(app, "owner", "om_1", false);
  expect(await marked()).toEqual([{ ask: "周一发布" }]);
});

it("只列真没提醒的：别的入口提醒过、答过的不列，超过 7 天的不列，成员关注里的不算本人的；关注看过的记在那个关注上", async () => {
  const watch = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: [chat], knobs: { reply: "none" } });
  await createUser(app, { id: "lin", name: "小林" });
  const hers = await saveContext(app, { userId: "lin", kind: "place", name: "她的关注", chats: [chat], knobs: { reply: "none" } });
  for (const [id, text] of [["om_a", "只有关注看过"], ["om_b", "规则已经提醒过"], ["om_c", "上上周的"], ["om_d", "她那边看过的"]]) await said(id, text);
  await verdict("om_a", "watch", "quiet", undefined, watch.id);
  await verdict("om_b", "watch", "quiet", undefined, watch.id); await verdict("om_b", "rule", "notify", undefined, "r1");
  await verdict("om_c", "watch", "quiet", undefined, watch.id); await run(app.db, "update handled_messages set at = ? where message_id = 'om_c'", new Date(Date.now() - 8 * 86400_000).toISOString());
  await verdict("om_d", "watch", "quiet", undefined, hers.id);
  expect((await quietMessages(app, "owner", "watch")).messages).toMatchObject([{ id: "om_a", chat: "项目 A 讨论群", sender: "小王", text: "只有关注看过" }]);
  expect((await quietMessages(app, "owner", "rule")).messages).toEqual([]);
  await expect(() => markRemind(app, "owner", "om_b", true)).rejects.toThrow("没有这条");
  await markRemind(app, "owner", "om_a", true);
  expect(await all(app.db, "select context_id, ask, verdict from reply_samples")).toEqual([{ context_id: watch.id, ask: "只有关注看过", verdict: "should-reply" }]);
  expect(await coachTask(app, (await getContext(app, watch.id))!)).toContain("本人说该回");
});

it("接口只给本人", async () => {
  await ignored("om_1", "发布单还差你点一下");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect((await server.inject({ url: "/api/listen/quiet?entry=mention" })).json().messages).toHaveLength(1);
    expect((await server.inject({ method: "PUT", url: "/api/listen/quiet/om_1", payload: { remind: true } })).json()).toEqual({ marked: true });
    expect((await server.inject({ url: "/api/notify-ignore-rules" })).json().reminds).toMatchObject([{ id: "om_1" }]);
    expect((await server.inject({ method: "PUT", url: "/api/listen/quiet/om_x", payload: { remind: true } })).statusCode).toBe(404);
  } finally { await server.close(); }
});
