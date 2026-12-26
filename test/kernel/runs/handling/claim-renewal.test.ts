// 认领有期限，运行没有：限额排队、同一个群排队都可能让一轮跑上几小时。还在做的续着，没人拿着的拿回来，
// 只有真的被别的入口接手才让开，并在运行过程里写明。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/adapters/channels/lark/hooks/sessions.ts";
import { answerNote } from "../../../../src/adapters/channels/lark/bot/messages.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import "../../../../src/kernel/agent/jobs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { withDefaultChannels } from "../../../../src/kernel/channels/points.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { claimMessage, messageClaims, noteVerdict, type VerdictEntry } from "../../../../src/kernel/runs/handling.ts";
import { requireReply } from "../../../../src/kernel/runs/reply-tools.ts";
import { reportRuleFailure } from "../../../../src/loops/rules/failure.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { fakeLark } from "../../channels/reply-sends/lark-fake.ts";

const chatId = "oc_demo", userId = "owner", ruleId = "rule_demo";
let app: App, lark: ReturnType<typeof fakeLark>, undo: () => void;
beforeEach(async () => {
  app = await testApp();
  syncModules({});
  expect(testLarkConfig(app).replyClaim).toBe("single");
  saveAgentSpec(app, { name: "alert-helper", description: "看报警", prompt: "按材料回答" }, "user");
  lark = fakeLark();
  undo = registerChannel(app, larkChannelInstance(app, "main"));
});
afterEach(() => {
  undo();
  lark.stop();
  vi.restoreAllMocks();
  syncModules({});
  app.db.close();
});

const read = (messageId: string, entry: VerdictEntry) => messageClaims(app, { channel: "lark", messageId, entry, userId });
const row = async (messageId: string) => (await one<{ actor: string; decision: string; rule: string }>(app.db,
  "select actor,decision,rule from handled_messages where channel='claim:lark:owner' and message_id=?", messageId))!;
/** 认领的时间到了。 */
async function expire(messageId: string) {
  const { rule } = await row(messageId);
  await run(app.db, "update handled_messages set rule=? where channel='claim:lark:owner' and message_id=?",
    JSON.stringify({ ...JSON.parse(rule), expiresAt: Date.now() - 1000 }), messageId);
}
/** 台账里没记是哪次运行（改这里之前派发的、另起的重试）：到期就放掉，和线上那几张报警一样。 */
const forgetRun = () => run(app.db, "delete from handled_messages where channel like 'handled:%'");
const candidate = { waitMs: 0, waiting: false, ruleIds: [ruleId] };

/** 规则为这几条消息起的一次运行，和派发时一样认领、记下是哪次运行。 */
async function ruleRun(ids: string[], also: { mention?: boolean } = {}) {
  const job = await createRun(app, { userId, kind: "agent", spaceId: "personal", title: "规则回复", input: {
    spec: "alert-helper", task: "看这条报警", rule: { id: ruleId, name: "演示规则", merge: true, mergeReply: "separate", failureTo: "owner" },
    triggers: ids.map(messageId => ({ messageId, topicId: null, at: new Date().toISOString(), summary: "请求错误数报警" })),
    replyAt: { chatId, messageId: ids[0], inThread: true }, lark: { chats: [chatId], draft: false },
  } });
  for (const id of ids) {
    await claimMessage(app, userId, id, { rule: candidate, ...also });
    await noteVerdict(app, { event: id, actor: "rule", stage: "agent", verdict: "escalate", by: ruleId, runId: job.id });
  }
  return job.id;
}
async function status(id: string, to: string) { await run(app.db, "update runs set status=? where id=?", to, id); }
async function handle(id: string) {
  await status(id, "running");
  const events: string[] = [];
  const out = await withDefaultChannels(async () => __testHandlers.get("agent")!({ app, run: await getRun(app, id), signal: new AbortController().signal,
    event: (_type, data) => { events.push(String((data as { text?: string }).text ?? "")); }, output() {} })) as Record<string, unknown>;
  return { out, events: events.join("\n") };
}
function answering(during?: () => unknown) {
  return vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await during?.();
    return { text: "接口超时，已经恢复。", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
}
const sent = () => lark.take().requests.map(r => r.args as { path: { message_id: string }; data: { content: string; msg_type: string } });

it("规则的运行还在排队或在跑，认领到期也不转给有人找你；安静结束后才轮到它", async () => {
  const id = await ruleRun(["om_long"], { mention: true });
  for (const now of ["queued", "running"]) {
    await status(id, now);
    await expire("om_long");
    const lease = (await read("om_long", "mention").lease())!;
    expect(lease).toMatchObject({ actor: "rule", status: "held" });
    // 有人找你按到期时间醒来再看：续到以后，不能停在过去。
    expect(lease.expiresAt).toBeGreaterThan(Date.now());
    expect(await read("om_long", "mention").blocked()).toBe(true);
    expect(await read("om_long", "rule").blocked()).toBe(false);
  }
  await status(id, "done");
  expect((await read("om_long", "mention").lease())?.actor).toBe("rule");
  await expire("om_long");
  expect((await read("om_long", "mention").lease())?.actor).toBe("mention");
});

it("并进另一次运行、换 AI 重跑的，看接着做的那一次", async () => {
  for (const key of ["steeredInto", "replacedBy"]) {
    const messageId = `om_${key}`;
    const id = await ruleRun([messageId], { mention: true });
    const next = await createRun(app, { userId, kind: "agent", spaceId: "personal", title: "接着做" });
    await setRunOutput(app, id, { [key]: next.id });
    await status(id, "cancelled");
    await expire(messageId);
    expect((await read(messageId, "mention").lease())?.actor).toBe("rule");
    await status(next.id, "done");
    await expire(messageId);
    expect((await read(messageId, "mention").lease())?.actor).toBe("mention");
  }
});

it("报警排了很久才轮到，认领早就到期放掉了：照样查，结论发出去，末尾写着运行和 AI", async () => {
  const id = await ruleRun(["om_wait"]);
  await forgetRun();
  await expire("om_wait");
  expect((await read("om_wait", "rule").lease())?.status).toBe("released");
  await run(app.db, "update runs set ai=? where id=?", JSON.stringify({ profile: "codex", model: "gpt-6.2-sol", effort: "high" }), id);
  const role = answering();
  const { out } = await handle(id);
  expect(role).toHaveBeenCalledOnce();
  expect(out.quiet).toBeUndefined();
  const [reply] = sent();
  expect(reply.path.message_id).toBe("om_wait");
  expect(reply.data.content).toContain("接口超时，已经恢复。");
  expect(reply.data.content).toContain((await answerNote(app, id))!);
  expect(await answerNote(app, id)).toContain(`id ${id} · `);
  expect(await answerNote(app, id)).toContain(" · gpt-6.2-sol · high");
  expect(await row("om_wait")).toMatchObject({ actor: "rule", decision: "done" });
});

it("跑的时候认领到期，结论照样发", async () => {
  const id = await ruleRun(["om_slow"], { mention: true });
  answering(() => expire("om_slow"));
  await handle(id);
  expect(sent()).toHaveLength(1);
  expect(await read("om_slow", "mention").lease()).toMatchObject({ actor: "rule", status: "done" });
});

it("真有别的入口接手才让开，运行过程里写明是谁", async () => {
  const early = await ruleRun(["om_taken"], { mention: true });
  await read("om_taken", "rule").release(ruleId);
  const role = answering();
  const before = await handle(early);
  expect(role).not.toHaveBeenCalled();
  expect(before.out).toMatchObject({ quiet: true, summary: "没有处理：触发的消息已由有人找你接手" });
  expect(before.events).toContain("已由有人找你接手");
  const late = await ruleRun(["om_taken_late"], { mention: true });
  role.mockImplementation(async () => {
    await read("om_taken_late", "rule").release(ruleId);
    return { text: "接口超时，已经恢复。", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const after = await handle(late);
  expect(after.out).toMatchObject({ quiet: true, answer: "接口超时，已经恢复。" });
  expect(after.events).toContain("结论没有发出：处理期间触发的消息已由有人找你接手");
  expect(sent()).toHaveLength(0);
});

it("一轮处理几条报警，放掉的那条也能逐条回，同样写着运行和 AI；回别的消息不写", async () => {
  const id = await ruleRun(["om_first", "om_second"]);
  await status(id, "running");
  await forgetRun();
  await expire("om_second");
  expect((await read("om_second", "rule").lease())?.status).toBe("released");
  const ctx = (await toolContextForToken(app, issueToolToken({ userId, runId: id, actor: "agent", tools: null, spaces: null, spaceId: "personal", larkChats: [chatId] })))!;
  for (const reply_to of ["om_second", "om_other"]) {
    await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms) values(?,?,?)", reply_to, chatId, Date.now());
    const out = await callTool(ctx, "lark_send", { reply_to, in_thread: true, markdown: "同一个原因，已经恢复。" });
    expect(out.text).toContain("已发送");
  }
  const [second, other] = sent();
  expect(second.data.content).toContain(`id ${id}`);
  expect(other.data.content).not.toContain(`id ${id}`);
  expect(await row("om_second")).toMatchObject({ actor: "rule", decision: "done" });
});

it("逐条回时写的是纯文本，也按 Markdown 发：加粗认得出，@ 的人还在，末尾有小字", async () => {
  const id = await ruleRun(["om_first", "om_second"]);
  await status(id, "running");
  await run(app.db, "insert into lark_people(name,user_id,bot_open_id,updated_at) values('小王','u_wang','ou_wang',?)", new Date().toISOString());
  const ctx = (await toolContextForToken(app, issueToolToken({ userId, runId: id, actor: "agent", tools: null, spaces: null, spaceId: "personal", larkChats: [chatId] })))!;
  for (const reply_to of ["om_second", "om_other"]) {
    await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms) values(?,?,?)", reply_to, chatId, Date.now());
    expect((await callTool(ctx, "lark_send", { reply_to, in_thread: true, mentions: ["ou_wang"], text: "**已经恢复。** @小王 看一下" })).text).toContain("已发送");
  }
  const [second, other] = sent();
  expect(second.data.msg_type).toBe("interactive");
  expect(second.data.content).toContain(`id ${id}`);
  expect(second.data.content).toContain("<at id=u_wang>");
  expect(other.data.msg_type).toBe("text");
});

it("失败时放掉、没人接的，重试能接着答；失败也照常报给本人", async () => {
  const id = await ruleRun(["om_retry"]);
  await status(id, "failed");
  await read("om_retry", "rule").release(ruleId);
  expect((await row("om_retry")).decision).toBe("released");
  const again = await createRun(app, { userId, kind: "agent", spaceId: "personal", title: "重试", input: { ...(await getRun(app, id)).input, retryOf: id } });
  await status(again.id, "running");
  expect(await requireReply(app, again.id, { replyTo: "om_retry" })).toHaveLength(1);
  expect(await row("om_retry")).toMatchObject({ actor: "rule", decision: "held" });
  await read("om_retry", "rule").release(ruleId);
  expect(await reportRuleFailure(app, again.id, "平台登录失效")).toContain("失败已通知本人");
});
