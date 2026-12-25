import { seqFind, seqMap } from "../../../../src/core/seq.ts";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { personalSpaceId, removeMember, updateUser } from "../../../../src/core/users.ts";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { settingsPatch } from "../../../../src/kernel/identity/settings-sections.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { emitChannelEvents } from "../../../../src/kernel/channels/events.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { fireAfterWait, fireScheduledRule, ownRulesDone, testRule } from "../../../../src/loops/rules/engine.ts";
import { attachOmemEvents, dispatchOmemEvent } from "../../../../src/loops/rules/omem-events.ts";
import { ownRules, saveOwnRule } from "../../../../src/loops/rules/members/personal.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { grant, GROUP, join, leave, LIN, ownRulesApp, OWNER_ID } from "./own-fixture.ts";

/** 每个人自己的规则（docs/v2/loops/own-rules.md）：在他看得到的事上触发，结果只给他。 */
const open: Awaited<ReturnType<typeof ownRulesApp>>[] = [];
const setup = async () => { const f = await ownRulesApp(); open.push(f); return f; };
afterEach(async () => {
  for (const f of open) await ownRulesDone(f.app);
  vi.restoreAllMocks();
  vi.useRealTimers();
  setLarkClient(null);
  for (const f of open.splice(0)) f.app.db.close();
  await setImmediate();
});

it("两个人同群各写一条：各收各的；一个人退群后不再触发，另一个照常", async () => {
  const { app, said, rule, notices, tell, firings } = await setup();
  await rule("lin");
  await rule("zhao", { name: "口径", conditions: { field: "message.text", op: "contains", value: "口径" } });
  await tell(said("退款怎么算？"), said("口径是什么？"));
  expect((await notices("lin")).map((n) => n.title)).toEqual(["规则「退款」"]);
  expect((await notices("lin"))[0].body).toContain("退款怎么算？");
  expect((await notices("zhao")).map((n) => n.title)).toEqual(["规则「口径」"]);
  expect(await notices("owner")).toEqual([]);

  await leave(app, GROUP, "lin");
  await tell(said("退款口径变了"));
  expect(await firings("lin")).toHaveLength(1);
  expect(await firings("zhao")).toHaveLength(2);
});

it("从渠道来的消息也走到：共享规则照旧给主人，自己的规则给自己", async () => {
  const { app, said, rule, notices } = await setup();
  await saveRule(app, { name: "共享", description: "有人说退款", enabled: true, conditions: { field: "message.text", op: "contains", value: "退款" }, actions: [{ type: "notify" }] } as never, "user", "owner");
  await rule("lin");
  await emitChannelEvents(app, [said("退款怎么算？")] as never);
  await vi.waitFor(async () => { await ownRulesDone(app); expect(await notices("lin")).toHaveLength(1); });
  expect((await notices("owner")).map((n) => n.title)).toEqual(["规则「共享」"]);
});

it("私聊、他不在的群、机器人不在的群、他进群以前的话都触发不了，哪儿都不留内容", async () => {
  const { app, botGroups, said, rule, notices, tell, firings, nowhere } = await setup();
  await rule("lin");
  const secret = "退款口令是三七二十一";
  await join(app, "oc_dm", "lin");
  await join(app, "oc_nobot", "lin");
  await tell(
    said(secret, { chat: { id: "oc_dm", kind: "p2p" } }),
    said(secret, { chat: { id: "oc_other", name: "别人的群" } }),
    // 本人账号采集来的，机器人不在里面。
    said(secret, { chat: { id: "oc_nobot", name: "没有机器人的群" }, via: "capture" }),
  );
  await join(app, GROUP, "lin", Date.now() + 60_000);
  await tell(said(secret));
  expect(await notices("lin")).toEqual([]);
  expect(await firings("lin")).toEqual([]);
  await nowhere(secret);

  await join(app, GROUP, "lin");
  botGroups.add("oc_captured");
  await join(app, "oc_captured", "lin");
  await tell(said("退款采集来的", { chat: { id: "oc_captured", name: "采集的群" }, via: "capture" }));
  expect(await notices("lin")).toHaveLength(1);
});

it("主人把这个群设成仅私下，成员的规则就看不到它", async () => {
  const { app, said, rule, notices, tell } = await setup();
  await rule("lin");
  const at = new Date().toISOString();
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,origin_key,visibility,meta) values('s1','personal','chat',?,'群','h','',?,?,?,'private','{}')", `lark:${GROUP}`, at, at, `lark:chat:${GROUP}`);
  const uri = (await one<{ uri: string }>(app.db, "select uri from sources where id = 's1'"))!.uri;
  const { captureRoutingOf } = await import("../../../../src/kernel/channels/points.ts");
  await run(app.db, "update sources set uri = ? where id = 's1'", captureRoutingOf("lark")?.sourceUri?.(GROUP) ?? uri);
  await tell(said("退款怎么算？"));
  expect(await notices("lin")).toEqual([]);
  await run(app.db, "update sources set visibility = 'space' where id = 's1'");
  await tell(said("退款怎么算？"));
  expect(await notices("lin")).toHaveLength(1);
});

it("规则里的“本人”是他自己：@ 他、他发的才算，@ 主人不算", async () => {
  const { said, rule, tell, firings } = await setup();
  await rule("lin", { name: "找我", conditions: { field: "message.mentionsOwner", op: "is", value: true } });
  await rule("zhao", { name: "主人说话", conditions: { field: "sender.kind", op: "equals", value: "owner" } });
  await tell(said("看一下", { message: { mentions: [OWNER_ID], mentionsOwner: true } }), said("我来", { sender: { id: OWNER_ID, name: "主人", kind: "owner" } }));
  expect(await firings("lin")).toEqual([]);
  expect(await firings("zhao")).toEqual([]);
  await tell(said("看一下", { message: { mentions: [LIN] } }));
  expect(await firings("lin")).toHaveLength(1);
});

it("omem 里的事：别人的运行触发不了，自己的可以；事项和指标要看得到", async () => {
  const { app, rule, notices, tell, firings, nowhere } = await setup();
  attachOmemEvents(app);
  await rule("lin", { name: "失败", trigger: { event: "omem", omemTypes: ["run.failed"] }, conditions: null });
  await rule("lin", { name: "事项", trigger: { event: "omem", omemTypes: ["item.status"] }, conditions: null });
  await rule("lin", { name: "指标", trigger: { event: "omem", omemTypes: ["metric.crossed"] }, conditions: null });
  const failed = async (userId: string, title: string, over: Record<string, string> = {}) => {
    const r = await createRun(app, { kind: "code", userId, spaceId: personalSpaceId(userId), title, input: {} });
    await run(app.db, "update runs set status = 'failed', error = '超时'" + Object.keys(over).map((k) => `, ${k} = ?`).join("") + " where id = ?", ...Object.values(over), r.id);
    await app.emit({ type: "run", runId: r.id, status: "failed" });
    return r.id;
  };
  await failed("zhao", "小赵的编码");
  await failed("owner", "主人的编码");
  await failed("lin", "替小赵做的", { beneficiary_id: "zhao" });
  const own = await failed("lin", "小林的编码");
  await vi.waitFor(async () => { await ownRulesDone(app); expect(await notices("lin")).toHaveLength(1); });
  expect((await notices("lin"))[0]).toMatchObject({ title: "规则「失败」" });
  expect((await one<{ link: string }>(app.db, "select link from notifications where user_id = 'lin'"))!.link).toBe(`#/runs/${own}`);

  const event = (omem: Record<string, unknown>): RuleEvent => ({ key: `omem:${omem.type}:${omem.id}:${omem.title}`, kind: "omem", at: new Date().toISOString(), via: "omem", omem: omem as never });
  const theirs = (await upsertItem(app, undefined, { title: "看不到的事项", spaceId: "secret", userId: "owner" }, "user")).id;
  const shared = (await upsertItem(app, undefined, { title: "看得到的事项", spaceId: "team", userId: "owner" }, "user")).id;
  await tell(event({ type: "item.status", id: theirs, title: "看不到的事项", item: { id: theirs, title: "看不到的事项" }, space: "secret", status: "done" }));
  await tell(event({ type: "metric.crossed", id: "m1", title: "看不到的指标", space: "secret" }));
  expect(await firings("lin")).toHaveLength(1);
  for (const text of ["小赵的编码", "主人的编码", "替小赵做的"]) expect(await all(app.db, "select 1 from rule_firings where instr(summary, ?) > 0", text)).toEqual([]);
  await nowhere("看不到的指标");
  await tell(event({ type: "item.status", id: shared, title: "看得到的事项", item: { id: shared, title: "看得到的事项" }, space: "team", status: "done", runId: "r_别人的运行" }));
  await tell(event({ type: "metric.crossed", id: "m2", title: "看得到的指标", space: "team" }));
  expect(await firings("lin")).toHaveLength(3);
  expect((await firings("lin")).map((f) => f.summary).join()).toContain("看得到的事项");
  // 谁的运行动的这件事项，不告诉他。
  expect(await all(app.db, "select 1 from rule_firings where instr(summary || reason, 'r_别人的运行') > 0")).toEqual([]);
  // 移出空间以后，事项和指标都不再触发。
  await removeMember(app, "team", "lin");
  await tell(event({ type: "item.status", id: shared, title: "看得到的事项（移出后）", item: { id: shared, title: "看得到的事项" }, space: "team", status: "open" }));
  expect(await firings("lin")).toHaveLength(3);
});

it("对象和文档：只带他看得到的事项，读不到的文档不触发", async () => {
  const { app, rule, tell, firings } = await setup();
  await rule("lin", { name: "对象", trigger: { event: "object" }, conditions: null });
  await rule("lin", { name: "文档", trigger: { event: "doc" }, conditions: { field: "change.kind", op: "equals", value: "edit" } });
  const theirs = (await upsertItem(app, undefined, { title: "看不到的事项", spaceId: "secret", userId: "owner" }, "user")).id;
  const shared = (await upsertItem(app, undefined, { title: "看得到的事项", spaceId: "team", userId: "owner" }, "user")).id;
  const object = (items: { id: string; title: string; space: string }[]): RuleEvent => ({ key: `object:${items.map((i) => i.id)}`, kind: "object", at: new Date().toISOString(), via: "object",
    object: { id: "o1", kind: "demo:pr", label: "合并请求", title: "改退款", from: "open", fromLabel: "打开", to: "merged", toLabel: "已合并", link: "", items, space: items[0].space } });
  await tell(object([{ id: theirs, title: "看不到的事项", space: "secret" }]));
  expect(await firings("lin")).toEqual([]);
  await tell(object([{ id: theirs, title: "看不到的事项", space: "secret" }, { id: shared, title: "看得到的事项", space: "team" }]));
  expect(await firings("lin")).toHaveLength(1);
  expect((await firings("lin"))[0].summary).not.toContain("看不到的事项");

  const at = new Date().toISOString();
  for (const [id, space] of [["d_secret", "secret"], ["d_team", "team"]])
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,meta) values(?,?,'doc',?,'退款口径','h','',?,?,'{}')", id, space, `https://tenant.larkoffice.com/docx/${id}`, at, at);
  const doc = (sourceId?: string): RuleEvent => ({ key: `doc:${sourceId}`, kind: "doc", at, via: "doc", doc: { id: "t", type: "docx", title: "退款口径", link: "", sourceId, space: "secret" },
    change: { kind: "edit", text: "改了一行", added: "", mentions: [] } } as never);
  await tell(doc(), doc("d_secret"));
  expect(await firings("lin")).toHaveLength(1);
  await tell(doc("d_team"));
  expect(await firings("lin")).toHaveLength(2);
});

it("一条规则一分钟最多提醒一次，多的并进那一条；不推送的只在列表里", async () => {
  const { said, rule, notices, tell, app } = await setup();
  await rule("lin");
  await tell(said("退款一"), said("退款二"), said("退款三"));
  const shown = (await notices("lin")).filter((n) => !n.replacedBy);
  expect(shown).toHaveLength(1);
  expect(shown[0].title).toBe("规则「退款」（3 条）");
  for (const text of ["退款一", "退款二", "退款三"]) expect(shown[0].body).toContain(text);
  await run(app.db, "update notifications set at = '2020-01-01T00:00:00.000Z'");
  await tell(said("退款四"));
  expect((await notices("lin")).filter((n) => !n.replacedBy)).toHaveLength(2);

  await rule("zhao", { actions: [{ type: "notify", quiet: true }] });
  await tell(said("退款五"));
  expect(await notices("zhao")).toMatchObject([{ urgency: "silent" }]);
});

it("交给助手：发起人、受益人、身份、付费人、空间和能读的都是他的，结论只给他，算在他每天的次数里", async () => {
  const { app, role, said, rule, notices, queued, handle, tell, sent, firings } = await setup();
  await setAssist(app, { people: { lin: { perDay: 2, uses: ["shared"] } } });
  await rule("lin", { actions: [{ type: "agent", task: "查一下口径" }] });
  await tell(said("退款怎么算？"));
  const [job] = await queued();
  const row = (await one<Record<string, string>>(app.db, "select user_id, beneficiary_id, identity_id, space_id, scope from runs where id = ?", job.id))!;
  expect(row).toMatchObject({ user_id: "lin", beneficiary_id: "lin", identity_id: "lin", space_id: personalSpaceId("lin") });
  expect(JSON.parse(row.scope).sort()).toEqual([personalSpaceId("lin"), "team"].sort());
  expect(job.input).toMatchObject({ spec: "assistant", routine: true, accountUses: ["shared"], lark: { chats: [] }, assistantScope: { userId: "lin", spaces: null, lark: { chats: [] } } });
  expect((job.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["save_rule", "run_agent", "delegate_code", "lark_write", "lark_invite"]));
  expect(job.input).not.toHaveProperty("fullAccess");
  expect(job.input).not.toHaveProperty("replyAt");

  await handle(job.id);
  const asked = role.mock.calls[0][1] as unknown as Record<string, unknown>;
  expect(asked).toMatchObject({ userId: "lin", spaceId: personalSpaceId("lin"), spaces: null, lark: { chats: [] } });
  expect(asked.fullAccess).toBeUndefined();
  expect((await notices("lin")).at(-1)!.body).toContain("退款按未发货的行算");
  expect(await notices("owner")).toEqual([]);
  expect(sent.filter((s) => s.to !== LIN)).toEqual([]);

  // 每天两次：第三次不起，记录里写明为什么。
  await tell(said("退款二"));
  await handle((await queued())[0].id);
  await tell(said("退款三"));
  expect(await queued()).toEqual([]);
  expect((await firings("lin"))[0].results[0]).toMatchObject({ ok: false, detail: expect.stringContaining("上限") });
});

it("只喊一声时按前面说的去找，他进群以前的话不算，任务里也没有", async () => {
  const { app, said, rule, tell, queued } = await setup();
  await rule("lin", { conditions: { field: "message.text", op: "contains", value: "看一下" }, actions: [{ type: "agent" }] });
  const e = said("看一下", { message: { topicId: "omt_1" } }), came = Date.parse(e.at) - 60_000;
  const before = (id: string, text: string, ms: number) => run(app.db, "insert into lark_messages(message_id, chat_id, thread_id, sender_name, content, create_ms) values(?,?,'omt_1','小王',?,?)", id, GROUP, text, ms);
  await before("om_old", "退款口令是三七二十一", came - 1000);
  await before("om_new", "退款按哪天的汇率算", came + 1000);
  await before(e.message!.id, "看一下", Date.parse(e.at));
  await join(app, GROUP, "lin", came);
  await tell(e);
  const [job] = await queued();
  expect(job.input.triggers).toEqual([expect.objectContaining({ problem: "退款按哪天的汇率算" })]);
  expect(JSON.stringify(job.input)).not.toContain("三七二十一");
});

it("选了能写的空间就在那儿做；不能写了就停下并写明原因", async () => {
  const { app, said, rule, queued, tell, firings } = await setup();
  await expect(rule("lin", { actions: [{ type: "agent", space: "secret" }] })).rejects.toThrow("没有这个空间");
  await rule("lin", { actions: [{ type: "agent", space: "team" }] });
  await tell(said("退款一"));
  expect((await queued())[0].spaceId).toBe("team");
  await removeMember(app, "team", "lin");
  await tell(said("退款二"));
  expect(await firings("lin")).toHaveLength(1);
  expect((await ownRules(app, "lin")).rules[0].stopped).toContain("项目 A");
});

it("群里回复：没人答就由机器人回在那条下面；别人先答了，只把结论给他", async () => {
  const { app, said, rule, notices, queued, handle, tell, sent } = await setup();
  const auto = { actions: [{ type: "agent", reply: "auto" }] };
  await rule("lin", auto);
  await rule("zhao", auto);
  const first = said("退款怎么算？");
  await tell(first);
  // 同一条消息只有一个人的规则在群里回。
  const jobs = await queued();
  expect(jobs.map((j) => !!j.input.replyAt)).toEqual([true, false]);
  for (const j of jobs) await handle(j.id);
  expect(sent.filter((s) => s.to === `reply:${first.message!.id}`)).toHaveLength(1);
  expect((await notices("zhao")).at(-1)!.body).toContain("退款按未发货的行算");

  // 本人那边已经接了（有人 @ 机器人、他的规则在答）：不再在群里发。
  const asked = said("退款机器人看看", { message: { mentionsBot: true } });
  const { markAddressed } = await import("../../../../src/loops/rules/store.ts");
  await markAddressed(app, asked.key);
  await tell(asked);
  expect((await queued()).map((j) => j.input.replyAt)).toEqual([undefined, undefined]);
  for (const j of await queued()) await handle(j.id);
  expect(sent.filter((s) => s.to === `reply:${asked.message!.id}`)).toEqual([]);
  expect((await notices("lin")).at(-1)!.body).toContain("退款按未发货的行算");
});

it("跑到一半他退了群、停了规则或别人先答了：答案不发到群里，只给他", async () => {
  const { app, said, rule, notices, queued, handle, tell, sent } = await setup();
  const r = await rule("lin", { actions: [{ type: "agent", reply: "auto" }] });
  const inGroup = () => sent.filter((s) => s.to.startsWith("reply:"));
  await tell(said("退款一"));
  await leave(app, GROUP, "lin");
  await handle((await queued())[0].id);
  expect(inGroup()).toEqual([]);
  expect((await notices("lin")).at(-1)!.body).toMatch(/不在这个群里.*\n\n退款按未发货的行算/s);

  await join(app, GROUP, "lin");
  await tell(said("退款二"));
  await saveOwnRule(app, "lin", r.id, { ...r, enabled: false }, "user");
  await handle((await queued())[0].id);
  expect(inGroup()).toEqual([]);

  await saveOwnRule(app, "lin", r.id, r, "user");
  const third = said("退款三");
  await tell(third);
  const { markAddressed } = await import("../../../../src/loops/rules/store.ts");
  await markAddressed(app, third.key);
  await handle((await queued())[0].id);
  expect(inGroup()).toEqual([]);
  expect((await notices("lin")).at(-1)!.body).toContain("已经有人在答");
});

it("延时和等待到点再看一次：看不到了就不做，也不把内容写进结果", async () => {
  const { app, said, rule, notices, queued, tell, nowhere } = await setup();
  await rule("lin", { actions: [{ type: "delay", minutes: 5 }, { type: "notify" }] });
  await rule("zhao", { trigger: { event: "message", waitMinutes: 5 } });
  await tell(said("退款怎么算？"));
  const waiting = await queued("rule-fire");
  const whose = async (id: string) => (await one<{ user_id: string }>(app.db, "select user_id from runs where id = ?", id))!.user_id;
  expect((await seqMap(waiting, async (r) => [await whose(r.id), r.spaceId])).sort()).toEqual([["lin", personalSpaceId("lin")], ["zhao", personalSpaceId("zhao")]]);
  const later = async (id: string) => {
    const job = await getRun(app, id), i = job.input as { ruleId: string; key: string; event: RuleEvent; actions?: never };
    return fireAfterWait(app, i.ruleId, i.key, i.event, i.actions ? { actions: i.actions } : undefined, job);
  };
  await leave(app, GROUP, "lin");
  const lins = (await seqFind(waiting, async (r) => await whose(r.id) === "lin"))!;
  expect(await later(lins.id)).toEqual({ summary: "触发这条规则的内容你现在看不到了，没有执行" });
  expect(await notices("lin")).toEqual([]);
  await later((await seqFind(waiting, async (r) => await whose(r.id) === "zhao"))!.id);
  expect(await notices("zhao")).toHaveLength(1);
  await nowhere("并不存在的话");
});

it("收回权限、停用账号、关掉规则模块：规则留着不触发，写明为什么", async () => {
  const { app, said, rule, notices, tell } = await setup();
  await rule("lin");
  await rule("lin", { name: "交给助手", conditions: { field: "message.text", op: "contains", value: "口径" }, actions: [{ type: "agent" }] });
  const why = async () => (await ownRules(app, "lin")).rules.map((r) => r.stopped);
  expect(await why()).toEqual([null, null]);

  await grant(app, "lin", "rules.own.ai", null);
  await tell(said("退款口径一"));
  expect((await why())[0]).toBeNull();
  expect((await why())[1]).toContain("用 AI");
  expect(await all(app.db, "select 1 from runs where kind = 'agent'")).toEqual([]);
  expect(await notices("lin")).toHaveLength(1);

  await grant(app, "lin", "rules.own", null);
  await tell(said("退款口径二"));
  expect((await why())[0]).toContain("权限被收回");
  expect(await ownRules(app, "lin")).toMatchObject({ edit: false, ai: false });
  expect(await notices("lin")).toHaveLength(1);

  await grant(app, "lin", "rules.own");
  await updateUser(app, "lin", { disabled: true });
  await tell(said("退款口径三"));
  expect(await notices("lin")).toHaveLength(1);
  await updateUser(app, "lin", { disabled: false });
  await tell(said("退款口径四"));
  expect((await notices("lin")).at(-1)!.body).toContain("退款口径四");
});

it("模型判断按人算每小时次数，用他自己的账号来源", async () => {
  const { app, said, rule, tell, firings } = await setup();
  const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue('{"match":true,"reason":"是"}');
  Object.assign(app.config, settingsPatch(app.config, { rules: { aiPerHour: 1 } }));
  await rule("lin", { judge: "code+ai" });
  await rule("lin", { name: "另一条", judge: "code+ai" });
  await tell(said("退款怎么算？"));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0][2]).toMatchObject({ userId: "lin", memberRouting: true });
  expect((await firings("lin")).flatMap((f) => f.results.map((r) => r.action))).toEqual(["notify"]);
});

it("定时的到点就做；试一条只拿他看得到的群消息，不做任何动作", async () => {
  const { app, rule, notices, queued } = await setup();
  const s = await rule("lin", { name: "每天", trigger: { event: "schedule", cron: "0 9 * * 1-5" }, conditions: null });
  expect(await one(app.db, "select 1 from schedules where id = ?", `rule:${s.id}`)).toBeTruthy();
  await fireScheduledRule(app, s.id);
  expect(await notices("lin")).toHaveLength(1);

  const say = (id: string, chat: string, content: string) => run(app.db, "insert into lark_messages(message_id, chat_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions) values(?,?,'ou_wang','小王','user','text',?,?,'[]')", id, chat, content, Date.now() - 1000);
  for (const [id, mode] of [[GROUP, "group"], ["oc_dm", "p2p"], ["oc_other", "group"]]) await run(app.db, "insert into lark_cursors(chat_id, name, chat_mode) values(?,?,?)", id, id, mode);
  await join(app, "oc_dm", "lin");
  await say("om_a", GROUP, "退款甲"); await say("om_b", "oc_dm", "退款乙"); await say("om_c", "oc_other", "退款丙");
  const tried = await testRule(app, "lin", { name: "退款", description: "退款", trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "退款" }, actions: [{ type: "notify" }] } as never, { own: true });
  expect(tried.matches.map((m) => m.text)).toEqual(["退款甲"]);
  expect(await notices("lin")).toHaveLength(1);
  expect(await queued()).toEqual([]);
});

it("自己的规则起的运行结束了，不会再叫醒自己看运行的规则", async () => {
  const { app, rule, queued, handle, tell, said, firings } = await setup();
  attachOmemEvents(app);
  await rule("lin", { name: "跑完", trigger: { event: "omem", omemTypes: ["run.done"] }, conditions: null, actions: [{ type: "agent" }] });
  await rule("lin", { actions: [{ type: "agent" }] });
  await tell(said("退款怎么算？"));
  const [job] = await queued();
  await handle(job.id);
  await dispatchOmemEvent(app, { type: "run.done", id: job.id, runId: job.id, title: job.title, status: "done" } as never);
  await ownRulesDone(app);
  expect(await firings("lin")).toHaveLength(2);
  // 由“跑完”这条起的那一轮，结束时不再叫醒它。
  const again = (await queued())[0];
  await handle(again.id);
  await dispatchOmemEvent(app, { type: "run.done", id: again.id, runId: again.id, title: again.title, status: "done" } as never);
  await ownRulesDone(app);
  expect(await firings("lin")).toHaveLength(2);
});
