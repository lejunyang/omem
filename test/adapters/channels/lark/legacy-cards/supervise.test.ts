import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { createAsk, getAsk, answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { confirmLongTaskBrief, getLongTask, startLongTask } from "../../../../../src/loops/supervise/long-tasks.ts";
import { patchSupervisorState } from "../../../../../src/loops/supervise/supervisor.ts";
import { supervisorCardInput } from "../../../../../src/loops/supervise/long-task-card.ts";
import * as taskCards from "../../../../../src/loops/supervise/long-task-card.ts";
import { supervisorLegacyCard } from "../../../../../src/adapters/channels/lark/hooks/supervise.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { migrateLegacyCards } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { getThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { runCommand } from "../../../../../src/loops/chat/commands.ts";

const apps: ReturnType<typeof testApp>[] = [];
const stops: (() => void)[] = [];
const patch = vi.fn().mockResolvedValue({ code: 0 });
const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_new" } });
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.restoreAllMocks(); setLarkClient(null); setLarkCliForTests(null); for (const app of apps.splice(0)) app.db.close(); syncModules({}); patch.mockClear(); create.mockClear(); });

function fixture(allowed = ["ou_owner"]) {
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
  patchSupervisorState(app, task.id, { lastReport: lead.id, cardId: "om_old" });
  const id = recordInteraction(app, { purpose: "supervisor", messageId: "om_old", conversationId: task.threadId, chatId: "oc_example", runId: null, allowed, payload: { longTaskId: task.id } });
  setLarkClient({ im: { message: { patch, create } } });
  return { app, task: getLongTask(app, task.id), id };
}
const asks = (app: ReturnType<typeof testApp>, id: string) => all<{ id: string }>(app.db, "select id from asks where json_extract(context,'$.legacyCard')=?", id);
const click = (app: ReturnType<typeof testApp>, action: string, user = "ou_owner") => handleCardAction(app, { operator: { open_id: user }, context: { open_message_id: "om_old", open_chat_id: "oc_example" }, action: { value: { action } } });
async function start(app: ReturnType<typeof testApp>) {
  testLarkConfig(app).enabled = true;
  setLarkCliForTests(async () => ({ data: {} }));
  vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as Awaited<ReturnType<typeof bot.startLarkBot>>);
  stops.push(await startLark({ app, background: true }));
  await Promise.resolve();
}

it("真实模块启动、停、再启动：同一行和消息只换绑一次，不发卡或改卡", async () => {
  const { app, id } = fixture();
  await start(app); stops.pop()!(); await start(app);
  expect(asks(app, id)).toHaveLength(1);
  expect(getInteraction(app, id)).toMatchObject({ id, messageId: "om_old", purpose: "ask", status: "open", payload: { legacyPurpose: "supervisor", askId: asks(app, id)[0].id } });
  expect(patch).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
  expect(listAsks(app, { status: "pending" })).toEqual([]);
});

it.each(["暂停", "继续", "结束", "加 3 小时", "change-ai", "edit-brief", "detach"])("旧按钮 %s 和保留旧分支的效果、提示一致，提问保持 pending", async action => {
  const moved = fixture(), kept = fixture([]);
  if (action === "继续") for (const f of [moved, kept]) run(f.app.db, "update long_tasks set status='paused' where id=?", f.task.id);
  migrateLegacyCards(moved.app);
  const a = await click(moved.app, action), b = await click(kept.app, action);
  // The toast contains a task id for the command controls: compare after replacing those ids.
  expect(a.toast.content.replaceAll(moved.task.id, "TASK").replaceAll(moved.task.threadId, "THREAD")).toBe(b.toast.content.replaceAll(kept.task.id, "TASK").replaceAll(kept.task.threadId, "THREAD"));
  expect(a.toast.type).toBe(b.toast.type);
  const now = getLongTask(moved.app, moved.task.id);
  expect(now.status).toBe(getLongTask(kept.app, kept.task.id).status);
  if (action === "加 3 小时") expect(now.budget.hours).toBe(moved.task.budget.hours + 3);
  if (["change-ai", "edit-brief"].includes(action)) expect(listAsks(moved.app, { conversationId: moved.task.threadId }).map(a => a.handler)).toContain(action === "change-ai" ? "supervisor-ai" : "supervisor-brief");
  expect(getAsk(moved.app, asks(moved.app, moved.id)[0].id).status).toBe("pending");
});

it.each(["新提问卡", "换绑旧卡", "保留旧卡"])("%s 过期后点继续等控制按钮，失败提示与 main 的命令路径一致", async kind => {
  const { app, task, id } = fixture(kind === "保留旧卡" ? [] : ["ou_owner"]);
  run(app.db, "update long_tasks set status='paused' where id=?", task.id);
  let askId: string | undefined;
  if (kind === "新提问卡") {
    const ask = createAsk(app, supervisorCardInput(app, getLongTask(app, task.id), "完整记录"));
    askId = ask.id;
    run(app.db, "update card_interactions set purpose='ask',payload=? where id=?", JSON.stringify({ askId, longTaskId: task.id }), id);
  } else if (kind === "换绑旧卡") {
    migrateLegacyCards(app);
    askId = asks(app, id)[0].id;
  }
  const thread = getThread(app, task.threadId);
  const controls = ["继续", "暂停", "结束", "加 3 小时"];
  const actions = kind === "新提问卡" ? controls.filter(text => getAsk(app, askId!).ui!.actions!.some(a => a.text === text)) : controls;
  for (const status of ["ended", "done"]) {
    // The message still has its paused controls after the task ended elsewhere.
    run(app.db, "update long_tasks set status=? where id=?", status, task.id);
    for (const action of actions) {
      const text = "/跟进 " + action;
      const before = await runCommand(app, thread, text, { userId: task.userId, channel: thread.channel, text });
      expect(before).toBe("命令失败：这件长任务已结束");
      const value = kind === "新提问卡" ? getAsk(app, askId!).ui!.actions!.find(a => a.text === action)!.action : action;
      expect((await click(app, value)).toast).toEqual({ type: "info", content: String(before).slice(0, 80) });
      expect(getLongTask(app, task.id)).toMatchObject({ status, budget: task.budget });
      expect(getInteraction(app, id)?.status).toBe("open");
      if (askId) expect(getAsk(app, askId).status).toBe("pending");
    }
  }
});

it.each([[[]], [["ou_unknown"]]])("空或换不出人的名单 %j 保留旧记录，主人仍按旧权限操作", async allowed => {
  const { app, id, task } = fixture(allowed);
  const before = getInteraction(app, id);
  await start(app); stops.pop()!(); await start(app);
  expect(asks(app, id)).toEqual([]); expect(getInteraction(app, id)).toEqual(before);
  if (!allowed.length) { expect((await click(app, "暂停")).toast.type).toBe("info"); expect(getLongTask(app, task.id).status).toBe("paused"); }
  else expect((await click(app, "暂停")).toast.type).toBe("error");
});

it("缺任务 payload 的记录不换绑", async () => {
  const { app, id } = fixture();
  run(app.db, "update card_interactions set payload='{}' where id=?", id);
  await start(app); stops.pop()!(); await start(app);
  expect(asks(app, id)).toEqual([]); expect(getInteraction(app, id)?.purpose).toBe("supervisor");
});

it("飞书和网页的非主人被拒，网页提交也不会关闭旁路卡", async () => {
  const { app, id, task } = fixture(); migrateLegacyCards(app);
  const askId = asks(app, id)[0].id;
  expect((await click(app, "暂停", "ou_other")).toast.type).toBe("error");
  await expect(answerAsk(app, askId, { by: "other", text: "暂停" })).rejects.toMatchObject({ status: 403 });
  await expect(answerAsk(app, askId, { by: "owner", text: "暂停" })).rejects.toMatchObject({ status: 400 });
  expect(getAsk(app, askId).status).toBe("pending");
  await click(app, "暂停"); await click(app, "暂停");
  expect(getLongTask(app, task.id).status).toBe("paused");
});

it("转换失败下次启动再试，失败事务没有留下提问", async () => {
  const { app, id } = fixture();
  const original = supervisorLegacyCard.convert;
  vi.spyOn(supervisorLegacyCard, "convert").mockImplementationOnce(() => { throw new Error("暂时失败"); }).mockImplementation(original);
  await start(app); expect(asks(app, id)).toEqual([]); expect(getInteraction(app, id)?.purpose).toBe("supervisor");
  stops.pop()!(); await start(app); expect(asks(app, id)).toHaveLength(1);
});

it("旁路处理失败仍可再点，成功后也保持 pending", async () => {
  const { app, task, id } = fixture(); migrateLegacyCards(app);
  const askId = asks(app, id)[0].id;
  const original = taskCards.longTaskCardAction;
  vi.spyOn(taskCards, "longTaskCardAction").mockRejectedValueOnce(new Error("暂时失败")).mockImplementation(original);
  await expect(click(app, "暂停")).rejects.toThrow("暂时失败");
  expect(getAsk(app, askId).status).toBe("pending");
  expect(getInteraction(app, id)?.status).toBe("open");
  await click(app, "暂停");
  expect(getLongTask(app, task.id).status).toBe("paused");
  expect(getAsk(app, askId).status).toBe("pending");
});

it("旧卡未知操作仍先检查任务主人，再报告未知操作", async () => {
  const { app, task } = fixture([]);
  expect((await click(app, "unknown", "ou_other")).toast).toEqual({ type: "error", content: "只有任务发起人可以操作" });
  expect((await click(app, "unknown")).toast).toEqual({ type: "error", content: "未知的长任务操作" });
  expect(getLongTask(app, task.id).status).toBe("active");
});

it.each([true, false])("拉回来的提问名单相符=%s，只复用相符的提问", async matches => {
  const { app, task, id } = fixture();
  const input = supervisorCardInput(app, task, "完整记录");
  const ask = createAsk(app, { ...input, ...(matches ? {} : { userId: "other", decision: undefined }), context: { ...input.context, legacyCard: id } });
  await start(app); stops.pop()!(); await start(app);
  expect(asks(app, id)).toHaveLength(1);
  expect(getInteraction(app, id)?.purpose).toBe(matches ? "ask" : "supervisor");
  if (matches) { expect(getInteraction(app, id)?.payload.askId).toBe(ask.id); await click(app, "暂停"); expect(getAsk(app, ask.id).status).toBe("pending"); }
});

it("两台都换绑：保留较早提问，旧按钮只操作保留的提问", async () => {
  const { app, task, id } = fixture(); migrateLegacyCards(app);
  const later = asks(app, id)[0].id;
  const input = supervisorCardInput(app, task, "完整记录");
  const earlier = createAsk(app, { ...input, context: { ...input.context, legacyCard: id } });
  run(app.db, "update asks set created_at='2026-01-01T00:00:00Z' where id=?", earlier.id);
  await start(app);
  expect(getAsk(app, later).status).toBe("cancelled"); expect(getInteraction(app, id)?.payload.askId).toBe(earlier.id);
  await click(app, "暂停"); expect(getAsk(app, earlier.id).status).toBe("pending");
});

it("飞书模块关闭时旧卡和记录原样保留", () => {
  const { app, id } = fixture(); app.config.modules.disabled = ["lark"]; syncModules(app.config);
  // Disabled modules are not started by the host.
  expect(getInteraction(app, id)?.purpose).toBe("supervisor"); expect(asks(app, id)).toEqual([]);
});
