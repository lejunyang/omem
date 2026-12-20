import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { run } from "../../../../../src/core/db.ts";
import { linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { createAsk, getAsk, answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { confirmLongTaskBrief, getLongTask, startLongTask } from "../../../../../src/loops/supervise/long-tasks.ts";
import { patchSupervisorState } from "../../../../../src/loops/supervise/supervisor.ts";
import { supervisorCardInput } from "../../../../../src/loops/supervise/long-task-card.ts";
import * as taskCards from "../../../../../src/loops/supervise/long-task-card.ts";
import { extensions } from "../../../../../src/kernel/modules/extension-points.ts";
import { getInteraction, interactionForMessage, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { getThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../../../src/loops/chat/commands.ts";

const apps: ReturnType<typeof testApp>[] = [];
const stops: (() => void)[] = [];
const patch = vi.fn().mockResolvedValue({ code: 0 });
const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_new" } });
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.restoreAllMocks(); setLarkClient(null); setLarkCliForTests(null); for (const app of apps.splice(0)) app.db.close(); syncModules({}); patch.mockClear(); create.mockClear(); });

function taskFixture() {
  const app = testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: ["test/fake-acp-agent.ts"], env: {}, idleTimeoutMs: 60000 });
  linkIdentity(app, "owner", "lark", "ou_owner");
  const task = startLongTask(app, { userId: "owner", spaceId: "personal", goal: "核对项目 A", ai: { profile: "stub" } });
  confirmLongTaskBrief(app, task.id, { doneWhen: ["验收通过"] });
  run(app.db, "update long_tasks set source_kind='study',source_id=? where id=?", task.itemId, task.id);
  run(app.db, "update conversations set channel='lark',external_id='oc_example#omt_example',settings=? where id=?", JSON.stringify({ lastMessageId: "om_anchor" }), task.threadId);
  const lead = createRun(app, { userId: "owner", kind: "supervise", title: "核对", input: { longTaskId: task.id } });
  setRunOutput(app, lead.id, { progressText: "完整记录", supervisorReport: { stage: "核对", status: "on-track", progress: { done: [], doing: [], next: [] }, askOwner: [], goalCheck: [], decisions: [], actions: [] } });
  setLarkClient({ im: { message: { patch, create, reply: async () => ({ code: 0, data: { message_id: "om_old" } }) } } });
  return { app, task: getLongTask(app, task.id), lead };
}

function fixture(allowed = ["ou_owner"]) {
  const { app, task, lead } = taskFixture();
  patchSupervisorState(app, task.id, { lastReport: lead.id, cardId: "om_old" });
  const id = recordInteraction(app, { purpose: "supervisor", messageId: "om_old", conversationId: task.threadId, chatId: "oc_example", runId: null, allowed, payload: { longTaskId: task.id } });
  return { app, task, id };
}

async function progressCard(paused = false) {
  const { app, task, lead } = taskFixture();
  if (paused) run(app.db, "update long_tasks set status='paused' where id=?", task.id);
  patchSupervisorState(app, task.id, { lastReport: lead.id });
  const current = getLongTask(app, task.id);
  const ask = createAsk(app, supervisorCardInput(app, current, "完整记录"));
  await extensions("longTaskCards")[0]!.progress(app, current, ask);
  const id = interactionForMessage(app, "om_old")!.id;
  return { app, task: current, id, askId: ask.id };
}

const click = (app: ReturnType<typeof testApp>, action: string, user = "ou_owner") => handleCardAction(app, { operator: { open_id: user }, context: { open_message_id: "om_old", open_chat_id: "oc_example" }, action: { value: { action } } });
async function start(app: ReturnType<typeof testApp>) {
  testLarkConfig(app).enabled = true;
  setLarkCliForTests(async () => ({ data: {} }));
  vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as Awaited<ReturnType<typeof bot.startLarkBot>>);
  stops.push(await startLark({ app, background: true }));
  await Promise.resolve();
}

it("模块启动两次后进度卡仍对应同一条提问和消息", async () => {
  const { app, id, askId } = await progressCard();
  const before = getInteraction(app, id);
  await start(app); stops.pop()!(); await start(app);
  expect(getInteraction(app, id)).toEqual(before);
  expect(getInteraction(app, id)).toMatchObject({ id, messageId: "om_old", purpose: "ask", status: "open", payload: { askId } });
  expect(patch).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
  expect(listAsks(app, { status: "pending" })).toEqual([]);
});

it.each(["暂停", "继续", "结束", "加 3 小时", "change-ai", "edit-brief", "detach"])("进度卡和自动跟进卡的 %s 操作效果、提示一致，提问保持 pending", async action => {
  const progress = await progressCard(action === "继续"), direct = fixture([]);
  if (action === "继续") run(direct.app.db, "update long_tasks set status='paused' where id=?", direct.task.id);
  const a = await click(progress.app, action), b = await click(direct.app, action);
  // The toast contains a task id for the command controls: compare after replacing those ids.
  expect(a.toast.content.replaceAll(progress.task.id, "TASK").replaceAll(progress.task.threadId, "THREAD")).toBe(b.toast.content.replaceAll(direct.task.id, "TASK").replaceAll(direct.task.threadId, "THREAD"));
  expect(a.toast.type).toBe(b.toast.type);
  const now = getLongTask(progress.app, progress.task.id);
  expect(now.status).toBe(getLongTask(direct.app, direct.task.id).status);
  if (action === "加 3 小时") expect(now.budget.hours).toBe(progress.task.budget.hours + 3);
  if (["change-ai", "edit-brief"].includes(action)) expect(listAsks(progress.app, { conversationId: progress.task.threadId }).map(a => a.handler)).toContain(action === "change-ai" ? "supervisor-ai" : "supervisor-brief");
  expect(getAsk(progress.app, progress.askId).status).toBe("pending");
});

it.each(["进度卡", "自动跟进卡"])("%s 过期后点继续等控制按钮，失败提示与 main 的命令路径一致", async kind => {
  const { app, task, id, askId } = kind === "进度卡" ? await progressCard(true) : { ...fixture([]), askId: undefined };
  if (!askId) run(app.db, "update long_tasks set status='paused' where id=?", task.id);
  const thread = getThread(app, task.threadId);
  const controls = ["继续", "暂停", "结束", "加 3 小时"];
  const actions = askId ? controls.filter(text => getAsk(app, askId).ui!.actions!.some(a => a.text === text)) : controls;
  for (const status of ["ended", "done"]) {
    // The message still has its paused controls after the task ended elsewhere.
    run(app.db, "update long_tasks set status=? where id=?", status, task.id);
    for (const action of actions) {
      const text = "/跟进 " + action;
      const before = await runCommand(app, thread, text, { userId: task.userId, channel: thread.channel, text });
      expect(before).toBe("命令失败：这件长任务已结束");
      const value = askId ? getAsk(app, askId).ui!.actions!.find(a => a.text === action)!.action : action;
      expect((await click(app, value)).toast).toEqual({ type: "info", content: String(before).slice(0, 80) });
      expect(getLongTask(app, task.id)).toMatchObject({ status, budget: task.budget });
      expect(getInteraction(app, id)?.status).toBe("open");
      if (askId) expect(getAsk(app, askId).status).toBe("pending");
    }
  }
});

it.each([[[]], [["ou_unknown"]]])("空名单或外部名单 %j 按原权限操作", async allowed => {
  const { app, id, task } = fixture(allowed);
  const before = getInteraction(app, id);
  await start(app); stops.pop()!(); await start(app);
  expect(getInteraction(app, id)).toEqual(before);
  if (!allowed.length) { expect((await click(app, "暂停")).toast.type).toBe("info"); expect(getLongTask(app, task.id).status).toBe("paused"); }
  else expect((await click(app, "暂停")).toast.type).toBe("error");
});

it("飞书和网页的非主人被拒，网页提交也不会关闭旁路卡", async () => {
  const { app, task, askId } = await progressCard();
  expect((await click(app, "暂停", "ou_other")).toast.type).toBe("error");
  await expect(answerAsk(app, askId, { by: "other", text: "暂停" })).rejects.toMatchObject({ status: 403 });
  await expect(answerAsk(app, askId, { by: "owner", text: "暂停" })).rejects.toMatchObject({ status: 400 });
  expect(getAsk(app, askId).status).toBe("pending");
  await click(app, "暂停"); await click(app, "暂停");
  expect(getLongTask(app, task.id).status).toBe("paused");
});

it("旁路处理失败仍可再点，成功后也保持 pending", async () => {
  const { app, task, id, askId } = await progressCard();
  const original = taskCards.longTaskCardAction;
  vi.spyOn(taskCards, "longTaskCardAction").mockRejectedValueOnce(new Error("暂时失败")).mockImplementation(original);
  await expect(click(app, "暂停")).rejects.toThrow("暂时失败");
  expect(getAsk(app, askId).status).toBe("pending");
  expect(getInteraction(app, id)?.status).toBe("open");
  await click(app, "暂停");
  expect(getLongTask(app, task.id).status).toBe("paused");
  expect(getAsk(app, askId).status).toBe("pending");
});

it("自动跟进卡未知操作仍先检查任务主人，再报告未知操作", async () => {
  const { app, task } = fixture([]);
  expect((await click(app, "unknown", "ou_other")).toast).toEqual({ type: "error", content: "只有任务发起人可以操作" });
  expect((await click(app, "unknown")).toast).toEqual({ type: "error", content: "未知的长任务操作" });
  expect(getLongTask(app, task.id).status).toBe("active");
});

it("飞书模块关闭时自动跟进卡和记录原样保留", () => {
  const { app, id } = fixture(); app.config.modules.disabled = ["lark"]; syncModules(app.config);
  // Disabled modules are not started by the host.
  expect(getInteraction(app, id)?.purpose).toBe("supervisor");
});
