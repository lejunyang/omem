import { afterEach, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { callTool, contextToolNames, type ToolContext } from "../../../src/agents/tools.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import * as memberRunAi from "../../../src/kernel/agent/accounts/member-run-ai.ts";
import { queueSituationTeaching, situationToday, teachingSteps, teachingTask } from "../../../src/loops/situations/teaching.ts";
import { run } from "../../../src/core/db.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import * as oneshot from "../../../src/kernel/agent/backends/oneshot.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { listContexts } from "../../../src/loops/intake/listen.ts";
import { ownRulesDone } from "../../../src/loops/rules/engine.ts";
import { ruleById } from "../../../src/loops/rules/store.ts";
import { situationGrant, situationRuleId, requireSituation } from "../../../src/loops/situations/settings.ts";
import { listSituations } from "../../../src/loops/situations/instances.ts";
import { grant, GROUP, leave, LIN, OWNER_ID, ownRulesApp } from "../rules/members/own-fixture.ts";

const userId = "lin", home = "personal-lin";
const open: Awaited<ReturnType<typeof ownRulesApp>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  setLarkClient(null);
  for (const { app } of open.splice(0)) {
    await ownRulesDone(app);
    app.db.close();
  }
});

const template = { name: "项目 A 演练", recognize: "演练开始时", note: "跟进演练，结束后写小结", owner_requested: true };

async function setup(spaceId = home) {
  const f = await ownRulesApp(), { app } = f;
  open.push(f);
  await setAssist(app, { people: { lin: { perDay: 8, uses: ["shared"] } } });
  const thread = await createThread(app, { userId, spaceId, channel: "web" });
  const message = await addMessage(app, thread.id, "user", "帮我跟进项目 A 演练", null, { userId });
  const ask = await createRun(app, { userId, spaceId, kind: "ask", title: "演练", lane: thread.id,
    input: { userId, conversationId: thread.id, messageIds: [message] } });
  const ctx: ToolContext = { app, userId, spaceId, runId: ask.id, spaces: [spaceId], actor: "agent", role: "assistant", tools: null };
  vi.spyOn(oneshot, "askModel").mockResolvedValue(JSON.stringify({ name: template.name, trigger: { event: "message" },
    conditions: { field: "message.text", op: "contains", value: "演练开始" }, judge: "code" }));
  const save = (changes: object = {}) => callTool(ctx, "save_situation", { ...template, ...changes });
  const start = () => callTool(ctx, "start_situation", { name: template.name, about: "第一场演练" });
  const allow = (cap: string) => run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space',?,'allow',?,'owner')",
    userId, cap, spaceId, new Date().toISOString());
  const current = async () => (await listContexts(app, { userId, kind: "situation" }))[0];
  return { ...f, ctx, current, allow, save, start };
}

it("个人模板只使用创建者能看到的触发信号，手动启动权与编辑权可分开", async () => {
  const { app, current, allow, save, start, said, tell } = await setup();
  await grant(app, userId, "rules.own.ai", null);
  expect((await save()).isError).toBe(true);
  await grant(app, userId, "rules.own.ai");
  expect((await save({ for_member: "zhao" })).isError).toBe(true);
  const saved = await save();
  expect(saved.isError, saved.text).toBe(false);
  const template = await current();
  expect(template).toMatchObject({ status: "active", userId, spaceId: home });
  expect(await ruleById(app, situationRuleId(template.id))).toMatchObject({ userId, enabled: true });
  await expect(requireSituation(app, "owner", template.id)).rejects.toMatchObject({ status: 404 });
  expect((await start()).isError).toBe(true);
  await tell(said("演练开始", { chat: { id: "oc_unrelated" } }));
  expect(await listSituations(app, userId)).toHaveLength(0);
  await tell(said("演练开始"));
  expect(await listSituations(app, userId)).toHaveLength(1);
  await grant(app, userId, "rules.own", null);
  await allow("situations.start");
  expect((await save({ id: template.id })).isError).toBe(true);
  const started = await start();
  expect(started.isError, started.text).toBe(false);
  expect(await listSituations(app, userId)).toHaveLength(2);
  expect(await listSituations(app, "owner")).toHaveLength(0);
});

it("项目跟进由创建者运行，启用前需审批，等待中撤权不得启用", async () => {
  const { app, current, allow, save } = await setup("team");
  expect((await save()).isError).toBe(true);
  await allow("rules.space.edit");
  const saved = await save();
  expect(saved.isError, saved.text).toBe(false);
  const c = await current();
  expect(c.status).toBe("paused");
  const [q] = await listAsks(app, { userId: "owner", status: "pending" });
  await expect(answerAsk(app, q.id, { by: userId, choice: 0 })).rejects.toThrow();
  await grant(app, userId, "rules.space.edit", null);
  await answerAsk(app, q.id, { by: "owner", choice: 0 }).catch(e => expect(e.status).toBe(403));
  expect((await current()).status).toBe("paused");
  expect(await ruleById(app, situationRuleId(c.id))).toMatchObject({ enabled: false, userId });
});

it("成员模板设置代办人后只在账号持有人确认后取得授权", async () => {
  const { app, save, current } = await setup();
  await grant(app, userId, "rules.delegation.use");
  const result = await save({ for_member: "zhao" });
  expect(result.isError, result.text).toBe(false);
  const c = await current();
  expect(await situationGrant(app, userId, c.id)).toBeUndefined();
  const [q] = await listAsks(app, { userId: "zhao", status: "pending" });
  expect(q.question).toContain(template.note);
  await answerAsk(app, q.id, { by: "zhao", choice: 0 });
  await vi.waitFor(async () => expect(await situationGrant(app, userId, c.id)).toMatchObject({ holder: "zhao", requester: userId }));
  await grant(app, userId, "rules.delegation.use", null);
  expect(await situationGrant(app, userId, c.id)).toBeUndefined();
});

it("当前跟进的更新、标记和升级都受实例、群成员身份和预设场景限制", async () => {
  const { app, allow, save, start, current, ctx, queued, sent } = await setup();
  await allow("situations.start");
  await grant(app, userId, "lark.send");
  const escalation = { id: "help", scene: "需要接手", reason: "manual", role: "值班人员", waitMinutes: 10,
    steps: [{ kind: "command", text: "请值班人员接手演练" }] };
  const submitted = await save({ reply: "draft", escalations: [escalation] });
  expect(submitted.isError, submitted.text).toBe(false);
  const c = await current();
  expect(c.status).toBe("paused");
  const [ask] = await listAsks(app, { userId: "owner", status: "pending" });
  expect(ask.question).toContain(escalation.steps[0].text);
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  await vi.waitFor(async () => expect((await current()).status).toBe("active"));
  const opened = await start();
  expect(opened.isError, opened.text).toBe(false);
  const [i] = await listSituations(app, userId);
  const job = (await queued("ask")).find(r => r.lane === i.conversationId)!;
  const turn = { ...ctx, runId: job.id };
  const update = (args: object) => callTool(turn, "update_situation", args);
  const escalate = (id: string) => callTool(turn, "escalate_situation", { escalation: id, note: "请继续" });
  expect((await callTool(ctx, "update_situation", { current: "不相干的对话" })).isError).toBe(true);
  expect((await callTool({ ...turn, userId: "zhao" }, "mark_situation", { kind: "business", belongs: true, evidence: "不应写入" })).isError).toBe(true);
  expect((await update({ chat: "oc_unrelated" })).isError).toBe(true);
  const bound = await update({ chat: GROUP, current: "准备中", title: "这次演练" });
  expect(bound.isError, bound.text).toBe(false);
  expect(await listSituations(app, userId)).toMatchObject([{ current: "准备中", title: `${template.name}：这次演练`, chatId: GROUP }]);
  const marked = await callTool(turn, "mark_situation", { kind: "business", belongs: true, evidence: "通知里有本次编号" });
  expect(marked.isError, marked.text).toBe(false);
  expect((await escalate("not-listed")).isError).toBe(true);
  const sentBefore = sent.length;
  const result = await escalate("help");
  expect(result.isError, result.text).toBe(false);
  expect(JSON.stringify(sent.slice(sentBefore))).toContain(escalation.steps[0].text);
  await leave(app, GROUP, userId);
  expect((await escalate("help")).isError).toBe(true);
  expect((await update({ summary: "已完成" })).isError).toBe(false);
  expect((await update({ current: "不能再处理" })).isError).toBe(true);
});

it("本人的三轮互动才算收尾材料，提议、决定和后台额度都跟着这位成员", async () => {
  const { app, ctx, current, queued } = await setup();
  vi.spyOn(memberRunAi, "routineUseProblem").mockResolvedValue(null);
  const item = await upsertItem(app, undefined, { userId, spaceId: home, title: "共同演练" }, "user");
  const t = await createThread(app, { userId, spaceId: home, channel: "web", settings: { itemId: item.id } });
  await addLocalMaterials(app, item.id, [{ kind: "conversation", ref: t.id }], userId);
  const steps = ["核对范围", "查测试记录", "收集结论"];
  for (const text of [...steps, "借用账号的会话"]) {
    const r = await createRun(app, { kind: "ask", userId, spaceId: home, title: "演练", lane: t.id, input: { userId, conversationId: t.id } });
    await addMessage(app, t.id, "user", text, r.id, { userId });
    await addMessage(app, t.id, "assistant", "已完成", r.id);
    await run(app.db, "update runs set status='done',identity_id=? where id=?", steps.includes(text) ? userId : "zhao", r.id);
  }
  const done = await upsertItem(app, item.id, { status: "done" }, "user");
  expect((await teachingSteps(app, done)).map(s => s.said).sort()).toEqual([...steps].sort());
  expect(await queueSituationTeaching(app, done)).toBeNull();
  expect(await queued("item-settle")).toHaveLength(0);
  const routine = (on: boolean) => setAssist(app, { people: { lin: { perDay: 8, uses: ["shared"], routine: on } } });
  await routine(true);
  await grant(app, userId, "rules.own.ai", null);
  expect(await queueSituationTeaching(app, done)).toBeNull();
  await grant(app, userId, "rules.own.ai");
  const job = await queueSituationTeaching(app, done);
  expect(job?.input).toMatchObject({ situationTeaching: done.id, routine: true, accountUses: ["shared"], spaces: [home] });
  expect(await teachingTask(app, done, job!.id)).not.toContain("借用账号");
  const turn = { ...ctx, role: "item-follow", runId: job!.id };
  const args = { name: template.name, note: template.note, recognize: template.recognize, item_id: done.id, steps, gist: "核对演练范围和结论", until: "收集结论" };
  const propose = (context: ToolContext, data = args) => callTool(context, "propose_situation", data);
  expect((await propose(ctx)).isError).toBe(true);
  expect((await propose({ ...turn, userId: "zhao" })).isError).toBe(true);
  expect((await propose(turn, { ...args, item_id: "elsewhere" })).isError).toBe(true);
  const res = await propose(turn);
  expect(res.isError, res.text).toBe(false);
  expect(await current()).toBeUndefined();
  const [card] = await listAsks(app, { userId, status: "pending" });
  expect(card.handler).toBe("situation-teach");
  expect((await situationToday(app, userId, 1)).ids).toEqual([card.id]);
  expect((await situationToday(app, "owner", 1)).ids).toEqual([]);
  await expect(answerAsk(app, card.id, { by: "owner", choice: 0 })).rejects.toThrow();
  await grant(app, userId, "rules.own", null);
  await expect(answerAsk(app, card.id, { by: userId, choice: 0 })).rejects.toMatchObject({ status: 403 });
  await grant(app, userId, "rules.own");
  await routine(false);
  expect((await situationToday(app, userId, 1)).ids).toEqual([]);
  await expect(answerAsk(app, card.id, { by: userId, choice: 0 })).rejects.toMatchObject({ status: 403 });
  await routine(true);
  await answerAsk(app, card.id, { by: userId, choice: 0 });
  await vi.waitFor(async () => expect(await current()).toMatchObject({ status: "active", userId, spaceId: home }));
});

it("成员只能在跟进的绑定群起草回复，发出前核对确认人和群成员身份", async () => {
  const { app, save, allow, start, ctx, sent, queued } = await setup();
  await allow("situations.start");
  const saved = await save({ reply: "draft" });
  expect(saved.isError, saved.text).toBe(false);
  expect((await start()).isError).toBe(false);
  const [i] = await listSituations(app, userId);
  const job = (await queued("ask")).find(r => r.lane === i.conversationId)!;
  const turn = { ...ctx, runId: job.id };
  expect((await callTool(turn, "update_situation", { chat: GROUP })).isError).toBe(false);
  expect((await contextToolNames(turn)).has("lark_send")).toBe(true);
  const send = (text: string, args = {}) => callTool(turn, "lark_send", { chat_id: GROUP, text, ...args });
  expect((await callTool(ctx, "lark_send", { chat_id: GROUP, text: "普通会话" })).isError).toBe(true);
  expect((await send("不在这个群", { chat_id: "oc_other" })).isError).toBe(true);
  expect((await send("不能加急", { urgent: ["ou_wang"] })).isError).toBe(true);
  expect((await send("不能私发", { user_id: "ou_wang" })).isError).toBe(true);
  const reply = await send("演练已结束");
  expect(reply.isError, reply.text).toBe(false);
  expect(sent.at(-1)?.to).toBe(LIN);
  const click = (id: string, who: string) => handleCardAction(app, {
    operator: { open_id: who }, context: { open_message_id: id }, action: { value: { action: "send" } },
  });
  const draft = "om_bot" + sent.length;
  await click(draft, OWNER_ID);
  expect(sent.some(m => m.to === GROUP)).toBe(false);
  await click(draft, LIN);
  expect(sent.at(-1)).toMatchObject({ to: GROUP, content: expect.stringContaining("演练已结束") });
  expect((await send("补充小结")).isError).toBe(false);
  const before = sent.length;
  await leave(app, GROUP, userId);
  await click("om_bot" + before, LIN);
  expect(sent).toHaveLength(before);
  expect((await send("不能再发")).isError).toBe(true);
});
