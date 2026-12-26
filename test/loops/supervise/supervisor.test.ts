import { seqMap } from "../../../src/core/seq.ts";
import { join } from "node:path";
import { git } from "../../../src/core/git.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import * as runs from "../../../src/kernel/agent/run/runs.ts";
import { addRunEvent, createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createWorkerAsk } from "../../../src/loops/supervise/supervisor-code.ts";
import { addTask, taskForFinding, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { addressed } from "../../../src/loops/rules/store.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { onLarkSent, setLarkBotClient, setLarkClient, setMentionResolver } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import Fastify from "fastify";
import { registerLongTaskRoutes } from "../../../src/loops/supervise/long-tasks-http.ts";
import { reattachThread, setChatSettings, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { type LongTask, changeLongTask, confirmLongTaskBrief, getLongTask, startLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { wakeSupervisor, checkSupervisorTimer, patchSupervisorState, runSupervisor, supervisorState } from "../../../src/loops/supervise/supervisor.ts";
import { flushSupervisorPush, submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { reportSchema } from "../../../src/loops/supervise/supervisor-schema.ts";
import { deliverToThread, receive } from "../../../src/kernel/agent/session/inbox.ts";
import { pendingWakes } from "../../../src/loops/supervise/wakes.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../src/core/users.ts";
import { run, all, one } from "../../../src/core/db.ts";
import { zonedParts } from "../../../src/core/util.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { agentRunError } from "../../../src/kernel/agent/types.ts";
import type { App } from "../../../src/core/app.ts";

const draftReport = reportSchema.parse({
  stage: "任务书", status: "on-track", goalCheck: ["改说明"], progress: { done: [], doing: [], next: ["核对说明"] },
  decisions: [{ what: "先核对入口", why: "目标要求逐项检查" }], actions: [], askOwner: [],
  brief: { scope: ["docs"], doneWhen: ["说明与入口一致"], outOfScope: ["发布"] },
});
async function setup() {
  const app = await testApp();
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  const task = await startLongTask(app, { spaceId: "personal", userId: "owner", goal: "逐项核对说明。", ai: { profile: "stub" } });
  return { app, task };
}

async function context(app: App, id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  return { app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: (data: Record<string,unknown>) => setRunOutput(app, id, data) };
}
async function turn(app: App, task: LongTask) {
  return context(app, (await wakeSupervisor(app, task.id, "新证据", { immediate: true }))!);
}

describe("长任务跟进", () => {
  it("交办的方案在等本人确认时，进度里写明是哪件，确认后去掉", async () => {
    const { app, task } = await setup();
    const root = await createRun(app, { kind: "code", title: "分步滚轮", input: { longTaskId: task.id }, userId: "owner" });
    const other = await createRun(app, { kind: "code", title: "别的交办", input: {}, userId: "owner" });
    const { createDesign } = await import("../../../src/loops/designs/store.ts");
    const { createAsk } = await import("../../../src/kernel/asks/asks.ts");
    const { plansForOwner, supervisorProgressText } = await import("../../../src/loops/supervise/supervisor-report.ts");
    const mine = await createDesign(app, { spaceId: "personal", title: "分步滚轮的方案", origin: "own", workId: root.id, userId: "owner" });
    const theirs = await createDesign(app, { spaceId: "personal", title: "别的方案", origin: "own", workId: other.id, userId: "owner" });
    const ask = await createAsk(app, { runId: root.id, userId: "owner", question: "方案写好了", context: { handler: "design-confirm", designId: mine.id, rootId: root.id } });
    await createAsk(app, { runId: other.id, userId: "owner", question: "方案写好了", context: { handler: "design-confirm", designId: theirs.id, rootId: other.id } });
    expect((await plansForOwner(app, task)).map(p => p.id)).toEqual([mine.id]);
    const text = await supervisorProgressText(app, task, draftReport);
    expect(text).toContain("等你确认的方案");
    expect(text).toContain("分步滚轮的方案");
    expect(text).not.toContain("别的方案");
    const { cancelAsk } = await import("../../../src/kernel/asks/asks.ts");
    await cancelAsk(app, ask.id, "已确认");
    expect(await supervisorProgressText(app, task, draftReport)).not.toContain("等你确认的方案");
  });

  it("按话题接收本人原话，和待处理事件合在一轮", async () => {
    const { app, task } = await setup();
    const queued = await wakeSupervisor(app, task.id, "修改项完成");
    await receive(app, { conversationId: task.threadId, text: "  保留这个换行\n和原有空格  ", userId: "owner" });
    const current = await getLongTask(app, task.id);
    expect(JSON.stringify(current.supplements)).toContain(JSON.stringify("  保留这个换行\n和原有空格  ").slice(1,-1));
    expect((await getRun(app, queued!)).input.events).toEqual(expect.arrayContaining([expect.objectContaining({ note: "修改项完成" })]));
    expect(await all(app.db, "select id from runs where kind='supervise'")).toHaveLength(1);
    expect(await all(app.db, "select id from runs where kind='ask'")).toHaveLength(0);
  });

  it("两次实际叫醒按上次分支位置把新增提交和范围外行数交给跟进 AI", async () => {
    const { app, task } = await setup();
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["核对说明"], scope: ["docs"] });
    const dir = join(app.home, "example-repo");
    await mkdir(dir);
    git(dir, ["init", "-b", "work"]);
    const commit = (title: string) => git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", title]);
    expect(commit("起点").ok).toBe(true);
    const base = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
    await run(app.db, "update spaces set root_path=? where id=?", dir, task.spaceId);
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: task.spaceId, title: "校对说明", input: { longTaskId: task.id } });
    await setRunOutput(app, code.id, { worktrees: [{ space: task.spaceId, path: dir, branch: "work", base, commits: true }] });
    const stub = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      await setRunOutput(app, input.runId!, { supervisorReport: { stage: "核对" } });
      return { profileId: "stub", ai: task.ai, agent: "stub", text: "", stopReason: "end_turn" };
    });
    try {
      for (const [folder, title] of [["docs", "添加说明"], ["examples", "添加示例"]]) {
        await mkdir(join(dir, folder));
        await writeFile(join(dir, folder, "readme"), title + "\n");
        git(dir, ["add", folder]);
        expect(commit(title).ok).toBe(true);
        const ctx = await turn(app, task);
        await runSupervisor(ctx);
        await run(app.db, "update runs set status='done' where id=?", ctx.run.id);
      }
      const [first, second] = stub.mock.calls.map(([, input]) => input.task);
      expect(first).toContain("添加说明");
      expect(second).not.toContain("添加说明");
      expect(second).toContain("添加示例");
      expect(second).toContain("【范围外】examples/ +1 -0");
    } finally { stub.mockRestore(); }
  });

  it("指定后端暂时不可用时原轮排队，超时在话题留记录", async () => {
    const { app, task } = await setup();
    app.config.agents.profiles = [];
    const ctx = await turn(app, task);
    const call = vi.spyOn(runner, "runRole");
    try {
      await expect(runSupervisor(ctx)).rejects.toMatchObject({ name: "Error", at: expect.any(String) });
      await setRunOutput(app, ctx.run.id, { queueSince: Date.now() - 241 * 60_000 });
      await expect(runSupervisor(await context(app, ctx.run.id))).rejects.toThrow(/本轮停止/);
      expect(call).not.toHaveBeenCalled();
      expect(await all(app.db, "select text from messages where conversation_id=? and role='assistant'", task.threadId)).toContainEqual({ text: expect.stringContaining("跟进中 · stub") });
    } finally { call.mockRestore(); }
  });

  it("创建和唤醒使用跟进类别，指定后端忙时沿用长任务的等待期限", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    const profile = { transport: "acp" as const, command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 };
    app.config.agents.profiles.push({ ...profile, id: "primary" }, { ...profile, id: "alternate" });
    app.config.agents.policy = policySchema.parse({ classes: {
      agents: { deny: ["ai:primary"] }, supervise: { use: ["ai:alternate", "ai:primary"], strict: true },
    } });
    const backend = vi.spyOn(dispatch, "runBackend").mockRejectedValue(new Error("backend busy"));
    try {
      const task = await startLongTask(app, { spaceId: "personal", userId: "owner", goal: "核对说明", ai: { profile: "primary" } });
      const ctx = await turn(app, task);
      await expect(runSupervisor(ctx)).rejects.toMatchObject({ at: expect.any(String) });
      expect(backend.mock.calls.map(call => call[1].id)).toEqual(["primary"]);
      const output = (await getRun(app, ctx.run.id)).output;
      expect(output.queueSince).toEqual(expect.any(Number));
      expect(output.aiPolicyWaitUntil).toBeUndefined();
      // A busy provider is a wait for a slot: the round goes back to the queue with its events, past the limit too, and says nothing.
      await setRunOutput(app, ctx.run.id, { queueSince: Date.now() - (app.config.agents.queueTimeoutMinutes + 1) * 60_000 });
      await expect(runSupervisor(await context(app, ctx.run.id))).rejects.toMatchObject({ at: expect.any(String) });
      expect(await all(app.db, "select text from messages where conversation_id=? and text like '%本轮停止%'", task.threadId)).toEqual([]);
    } finally { backend.mockRestore(); app.db.close(); }
  });

  it("这一轮中途断了：悄悄重试三次，之后才在话题里说", async () => {
    const { app, task } = await setup();
    const call = vi.spyOn(runner, "runRole").mockRejectedValue(agentRunError("Agent 超过 600 秒没有任何活动，已停止", "idle"));
    try {
      const ctx = await turn(app, task);
      const said = () => all(app.db, "select text from messages where conversation_id=? and text like '%本轮停止%'", task.threadId);
      for (const n of [1, 2, 3]) {
        await expect(runSupervisor(await context(app, ctx.run.id))).rejects.toMatchObject({ at: expect.any(String) });
        expect((await getRun(app, ctx.run.id)).output.silentRetries).toBe(n);
        expect(await said()).toEqual([]);
      }
      await expect(runSupervisor(await context(app, ctx.run.id))).rejects.toThrow(/本轮停止/);
      expect(await said()).toHaveLength(1);
      expect(call).toHaveBeenCalledTimes(4);
    } finally { call.mockRestore(); }
  });

  it("报告保存决定和进度，任务书由本人确认后生效", async () => {
    const { app, task } = await setup();
    const ctx = await turn(app, task);
    const view = await submitSupervisorReport(app, ctx.run.id, draftReport);
    expect(view).toContain("修改项 0/0");
    expect(view).toContain("跟进的判断与依据");
    expect(ctx.run.title).toContain("跟进");
    expect((await getRun(app, ctx.run.id)).output.progressText).toBe(view);
    const latest = await getLongTask(app,task.id);
    expect(JSON.stringify(latest.notes)).toContain("目标要求逐项检查");
    const card = (await listAsks(app, { conversationId: task.threadId, status: "pending" }))[0];
    expect(card).toBeDefined();
    expect(latest.status).toBe("draft");
    expect(card.ui?.fields?.some(f => f.type === "textarea")).toBe(true);
  });

  it("任务书只发一张确认卡，后续汇报直接更新话题内已有的进度卡", async () => {
    const { app, task } = await setup();
    const ctx = await turn(app, task);
    await reattachThread(app, task.threadId, "lark", "oc_example#topic");
    await updateThread(app, task.threadId, { settings: { lastMessageId: "om_anchor" } });
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_progress" } }));
    const patch = vi.fn(async () => ({ code: 0, data: {} }));
    setLarkClient({ im: { message: { reply, patch } } });
    try {
      const redundant = { question: "是否确认草案？", options: ["确认","调整"], prefer: "确认", why: "已覆盖目标" };
      await expect(submitSupervisorReport(app, ctx.run.id, { ...draftReport, askOwner: [redundant] })).rejects.toThrow(/确认卡/);
      await submitSupervisorReport(app, ctx.run.id, draftReport);
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: "om_anchor" }, data: expect.objectContaining({ reply_in_thread: true, content: expect.stringContaining("由 stub 跟进") }) }));
      expect(await listAsks(app, { conversationId: task.threadId, status: "pending" })).toHaveLength(1);
      await run(app.db, "update long_tasks set status='active' where id=?", task.id);
      const next = await turn(app, task);
      const text = await submitSupervisorReport(app, next.run.id, { ...draftReport, brief: undefined, stage: "验收" });
      expect(patch).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: "om_progress" }, data: { content: expect.stringContaining("验收") } }));
      expect(reply).toHaveBeenCalledTimes(1);
      expect((await getRun(app, next.run.id)).output.progressText).toBe(text);
    } finally { setLarkClient(null); }
  });

  it("群话题直接补充立即唤醒助手，命令、HTTP 和按钮操作同一任务，附件单独采集", async () => {
    const app = await testApp();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    app.config.agents.profiles.push({ id: "claude", model: "opus", transport: "acp", command: process.execPath, args: ["test/fake-acp-agent.ts"], env: {}, idleTimeoutMs: 60000 });
    await createSpace(app, { id: "docs", name: "项目文档" });
    await createUser(app, { id: "editor", name: "编辑" });
    await linkIdentity(app, "editor", "lark", "ou_editor");
    await addMember(app, "docs", "editor", "editor");
    await setChatSettings(app, "lark", "oc_example", { spaceId: "docs", mode: "chat" });
    let replyCount = 0;
    const reply = vi.fn(async ({ data }: { data: { content: string } }) => ({
      code: 0, data: { message_id: data.content.includes("长任务进度") ? "om_progress" : "om_reply_" + ++replyCount, thread_id: "omt_work" },
    }));
    const patch = vi.fn(async (_request: { path: { message_id: string }; data: { content: string } }) => ({ code: 0 }));
    const client = (openId: string) => ({
      request: async () => ({ bot: { open_id: openId } }),
      im: {
        message: { reply, patch }, chat: { get: async () => ({ data: { name: "项目群" } }) },
        messageResource: { get: async () => ({ writeFile: (path: string) => writeFile(path, "项目群附件") }) },
      },
    });
    const bot = await setupLarkBot(app, "main", client("ou_bot"));
    testLarkConfig(app).bots.push({ id: "other", appId: "cli_other", agent: "assistant", enabled: true, userId: "editor", ownerOpenId: "ou_editor_other" });
    const otherBot = await setupLarkBot(app, "other", client("ou_other"));
    const server = Fastify();
    registerLongTaskRoutes(server, app, () => "editor");
    let sequence = 0;
    const send = async (input: string | { file_key: string; file_name: string } | { image_key: string }, { sender = "ou_editor", chat = "oc_example", topic = "omt_work", mention = false, receiver = bot } = {}) => {
      const id = "om_command_" + ++sequence;
      await receiver.message({ sender: { sender_type: "user", sender_id: { open_id: sender } }, message: {
        message_id: id, chat_id: chat, chat_type: "group", thread_id: topic, create_time: String(Date.now()),
        message_type: typeof input === "string" ? "text" : "file_key" in input ? "file" : "image",
        content: JSON.stringify(typeof input === "string" ? { text: mention ? "@_user_1 " + input : input } : input),
        mentions: mention ? [{ key: "@_user_1", id: { open_id: "ou_bot" } }] : [],
      } });
      await receiver.settled();
      return id;
    };
    // Observe accidental ask runs without starting a worker.
    const wait = vi.spyOn(runs, "waitForRun").mockImplementation(async (app, id) => getRun(app, id));
    const expectCaptureOnly = async (task: LongTask, messageId: string, key: string) => {
      await vi.waitFor(async () => {
        const captured = await one<{ resources: string }>(app.db,
          "select resources from lark_messages where chat_id=? and message_id=?", "oc_example", messageId);
        expect(JSON.parse(captured?.resources ?? "{}")[key]?.file).toBeTruthy();
      });
      expect.soft((await getLongTask(app, task.id)).supplements).toEqual(task.supplements);
      expect.soft(await all(app.db, "select id from runs where kind='ask'")).toHaveLength(0);
    };
    try {
      const anchor = await send("/跟进 codex 核对示例", { topic: "", mention: true });
      const task = await getLongTask(app, (await one<{ id: string }>(app.db, "select id from long_tasks"))!.id);
      expect(task).toMatchObject({ spaceId: "docs", userId: "editor" });
      expect(await deliverToThread(app, task.threadId, task.goal, { openTopicFrom: anchor })).toBe(true);
      await confirmLongTaskBrief(app, task.id, { doneWhen: ["示例已校对"] });
      await submitSupervisorReport(app, (await turn(app, task)).run.id, { ...draftReport, brief: undefined, stage: "校对" });
      const repliesBefore = reply.mock.calls.length;
      for (const address of [{ sender: "ou_owner" }, { topic: "omt_other" }, { chat: "oc_other" }, { receiver: otherBot, sender: "ou_editor_other" }]) {
        await send("/跟进 暂停", address);
        await send("这条群消息不属于任务", address);
      }
      await send("/whoami");
      await send("/codex");
      await send("/claude");
      expect(reply).toHaveBeenCalledTimes(repliesBefore);
      expect((await getLongTask(app, task.id)).supplements).toEqual([]);
      await addMember(app, "docs", "editor", "reader");
      await send("/跟进 暂停");
      expect(reply.mock.calls.at(-1)?.[0].data.content).toContain("没有权限");
      expect((await getLongTask(app, task.id)).status).toBe("active");
      expect(patch).not.toHaveBeenCalled();
      await addMember(app, "docs", "editor", "editor");

      const supplements = [
        "  补充：先只改说明文件。\n    保留  示例格式。  ",
        "/api/long-tasks 先保留这个接口，下轮再改",
        "/claude/settings.json 先保留这个配置文件",
        "/fixtures 下的示例也要保留",
      ];
      for (const [i, supplement] of supplements.entries()) {
        const queued = (await wakeSupervisor(app, task.id, "修改项完成"))!;
        const dueAt = async () => Date.parse((await one<{ at: string }>(app.db, "select not_before at from runs where id=?", queued))!.at);
        expect(await dueAt()).toBeGreaterThan(Date.now());
        const messageId = await send(supplement);
        expect(await addressed(app, `lark:${messageId}`)).toBe(true);
        expect((await getLongTask(app, task.id)).supplements.map(s => s.text)).toEqual(supplements.slice(0, i + 1));
        expect((await getRun(app, queued)).input.events).toContainEqual(expect.objectContaining({ note: supplement }));
        expect(await dueAt()).toBeLessThanOrEqual(Date.now());
        await run(app.db, "update runs set status='done' where id=?", queued);
      }
      const supplemented = await getLongTask(app, task.id);
      await send("/跟进");
      expect(reply.mock.calls.at(-1)?.[0].data.content).toContain(task.id);

      await send("/跟进 暂停");
      expect((await getLongTask(app, task.id)).status).toBe("paused");
      expect(patch).toHaveBeenCalledTimes(1);
      expect(patch.mock.calls[0][0].data.content).toContain("已暂停");
      expect(patch.mock.calls[0][0].data.content).toContain('"action":"继续"');

      await expectCaptureOnly(supplemented, await send({ image_key: "img_example" }), "img_example");

      const resumed = await server.inject({ method: "PATCH", url: "/api/long-tasks/" + task.id, payload: { action: "resume" } });
      expect(resumed.json().status).toBe("active");
      expect(patch).toHaveBeenCalledTimes(2);
      expect(patch.mock.calls[1][0].data.content).toContain('"action":"暂停"');
      await handleCardAction(app, { operator: { open_id: "ou_editor" }, context: { open_message_id: "om_progress" }, action: { value: { action: "暂停" } } });
      expect(patch).toHaveBeenCalledTimes(3);
      expect(patch.mock.calls[2][0].data.content).toContain('"action":"继续"');

      await send("/跟进 继续");
      expect((await getLongTask(app, task.id)).status).toBe("active");
      await send("/跟进 加 3 小时");
      expect((await getLongTask(app, task.id)).budget.hours).toBe(task.budget.hours + 3);
      await send("/跟进 换 claude opus high");
      expect((await getLongTask(app, task.id)).ai).toMatchObject({ profile: "claude", model: "opus", effort: "high" });

      expect(patch.mock.calls.at(-1)![0].data.content).toContain("由 claude · opus · high 跟进");
      await handleCardAction(app, { operator: { open_id: "ou_editor" }, context: { open_message_id: "om_progress" }, action: { value: { action: "change-ai" } } });
      expect((await listAsks(app, { conversationId: task.threadId, status: "pending" })).filter(ask => ask.handler === "supervisor-ai"))
        .toEqual([expect.objectContaining({ question: "这件长任务接下来由哪个 AI 跟进？" })]);

      const beforeEnd = patch.mock.calls.length;
      await send("/跟进 结束");
      expect(patch).toHaveBeenCalledTimes(beforeEnd + 1);
      expect((await getLongTask(app, task.id)).status).toBe("ended");
      await expectCaptureOnly(supplemented, await send({ file_key: "file_example", file_name: "示例.txt" }), "file_example");
      await send("任务结束后回到群聊");
      expect(await all(app.db, "select id from runs where kind='ask'")).toHaveLength(0);
      const statusMessage = await send("/跟进");
      expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({
        path: { message_id: statusMessage }, data: expect.objectContaining({ content: expect.stringContaining("已结束") }),
      }));
      const final = patch.mock.calls.at(-1)![0].data.content;
      expect(final).toContain("已结束");
      expect(final).not.toContain('"tag":"button"');
      expect(patch.mock.calls.every(([request]) => request.path.message_id === "om_progress")).toBe(true);
      expect(reply.mock.calls.filter(([request]) => request.data.content.includes("长任务进度"))).toHaveLength(1);
    } finally {
      wait.mockRestore();
      onLarkSent(null);
      setMentionResolver(null);
      setLarkBotClient("other", null);
      setLarkClient(null);
      await server.close();
    }
  });

  it("同阶段续用会话，阶段变化或上下文到限时从任务书接手，信号原文置顶", async () => {
    const { app, task } = await setup();
    await run(app.db, "update long_tasks set status='active' where id=?", task.id);
    app.config.sessions.background.maxContextTokens = 4000;
    const stages = ["实现", "实现", "验收", "验收", "验收"];
    const sizes = [100, 200, 250, 5000, 80];
    let index = 0;
    const stub = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      const n = index++;
      await patchSupervisorState(app, task.id, { stage: stages[n] });
      await setRunOutput(app, input.runId!, { supervisorReport: { stage: stages[n] } });
      expect(input.task.startsWith("路径越界")).toBe(true);
      expect(input.task).toContain(task.goal);
      return { profileId: "stub", ai: task.ai, agent: "stub", text: "", stopReason: "end_turn", sessionId: "session-" + n,
        contextUsage: { used: sizes[n], size: 100000 } };
    });
    try {
      for (const _stage of stages) {
        const id = (await wakeSupervisor(app, task.id, "路径越界", { drift: true }))!;
        await runSupervisor(await context(app, id));
        await run(app.db, "update runs set status='done' where id=?", id);
      }
      expect(stub.mock.calls.map(([, input]) => input.resumeSessionId)).toEqual([undefined, "session-0", "session-1", undefined, undefined]);
    } finally { stub.mockRestore(); }
  });

  it("达到当天上限排到次日，定时检查没有新事实不排助手", async () => {
    const { app, task } = await setup();
    const ctx = await turn(app, task);
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
    await patchSupervisorState(app, task.id, { day, wakes: task.budget.dailyWakes });
    const call = vi.spyOn(runner, "runRole");
    try { await expect(runSupervisor(ctx)).rejects.toMatchObject({ at: expect.any(String) }); expect(call).not.toHaveBeenCalled(); }
    finally { call.mockRestore(); }
    await checkSupervisorTimer(app, task.id, "check");
    expect(await all(app.db, "select id from runs where kind='supervise'")).toHaveLength(1);
    expect(await pendingWakes(app)).toEqual([]);
  });

  it("失败的轮次不算当天的次数：没交报告的退回，交了报告的照算", async () => {
    const { app, task } = await setup();
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
    await patchSupervisorState(app, task.id, { day, wakes: 5 });
    const stub = vi.spyOn(runner, "runRole").mockImplementation(async () => ({ profileId: "stub", ai: task.ai, agent: "stub", text: "只回了一段话", stopReason: "end_turn" }));
    try {
      const failed = await turn(app, task);
      await expect(runSupervisor(failed)).rejects.toThrow(/没有提交 supervise_report/);
      expect((await supervisorState(app, task.id)).wakes).toBe(5);
      expect((await getRun(app, failed.run.id)).output.counted).toBe(false);
      await run(app.db, "update runs set status='failed' where id=?", failed.run.id);
      stub.mockImplementation(async (_app, input) => {
        await setRunOutput(app, input.runId!, { supervisorReport: { stage: "核对" } });
        return { profileId: "stub", ai: task.ai, agent: "stub", text: "", stopReason: "end_turn" };
      });
      await runSupervisor(await turn(app, task));
      expect((await supervisorState(app, task.id)).wakes).toBe(6);
    } finally { stub.mockRestore(); }
  });

  it("当天次数用完后宿主自己不再起一轮，本人发起的照样跑；卡片写明用完了并给“现在跟进一轮”", async () => {
    const { app, task } = await setup();
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["核对说明"] });
    for (const id of await all<{ id: string }>(app.db, "select id from runs where kind='supervise' and status='queued'")) await run(app.db, "update runs set status='done' where id=?", id.id);
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
    await patchSupervisorState(app, task.id, { day, wakes: task.budget.dailyWakes });
    const stub = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      await setRunOutput(app, input.runId!, { supervisorReport: { stage: "核对" } });
      return { profileId: "stub", ai: task.ai, agent: "stub", text: "", stopReason: "end_turn" };
    });
    try {
      const own = await turn(app, task);
      await expect(runSupervisor(own)).rejects.toMatchObject({ at: expect.any(String) });
      expect(stub).not.toHaveBeenCalled();
      const { ownerNotice } = await import("../../../src/loops/supervise/supervisor-report.ts");
      const { longTaskCard } = await import("../../../src/loops/supervise/long-task-card.ts");
      const current = await getLongTask(app, task.id);
      const notice = await ownerNotice(app, current);
      expect(notice.body).toContain(`今天的 ${task.budget.dailyWakes} 轮跟进用完了`);
      expect(notice.keys).toContain(`spent:${day}`);
      expect(JSON.stringify(await longTaskCard(app, { title: notice.title, body: notice.body, link: null, entityId: current.itemId, runId: null, tone: notice.tone }))).toContain(`long-task:wake:${task.id}`);
      // The owner asks: the round that was put off to tomorrow is the one that runs, now.
      await run(app.db, "update runs set status='queued' where id=?", own.run.id);
      await changeLongTask(app, task.id, { action: "wake" });
      const queued = await getRun(app, own.run.id);
      expect(queued.input.events).toEqual(expect.arrayContaining([expect.objectContaining({ note: "本人让跟进现在再跟进一轮", owner: true })]));
      await runSupervisor(await context(app, own.run.id));
      expect(stub).toHaveBeenCalledTimes(1);
      expect((await supervisorState(app, task.id)).wakes).toBe(task.budget.dailyWakes + 1);
      // Paused: nothing to wake.
      await run(app.db, "update runs set status='done' where id=?", own.run.id);
      await changeLongTask(app, task.id, { action: "pause" });
      await expect(changeLongTask(app, task.id, { action: "wake" })).rejects.toThrow(/先点继续/);
    } finally { stub.mockRestore(); }
  });

  it("定时检查只把最近有事实的在跑工作交给助手跟进", async () => {
    const { app, task } = await setup();
    const ctx = await turn(app, task);
    const child = await createRun(app, { userId: await runUser(app, ctx.run.id), kind: "code", title: "编辑说明", parentId: ctx.run.id });
    await patchSupervisorState(app, task.id, { lastWake: new Date(Date.now() - 45 * 60000).toISOString() });
    await run(app.db, "update runs set status='done' where id=?", ctx.run.id);
    await run(app.db, "delete from run_events where run_id=?", child.id);
    await checkSupervisorTimer(app, task.id, "check");
    expect(await all(app.db, "select id from runs where kind='supervise' and status='queued'")).toHaveLength(0);
    await addRunEvent(app, child.id, "check", { text: "类型检查通过" });
    await checkSupervisorTimer(app, task.id, "check");
    expect(await all(app.db, "select id from runs where kind='supervise' and status='queued'")).toHaveLength(1);
  });

  it("工作早已结束时，后端会话清理写到旧运行上的状态行不算进展，不叫醒跟进", async () => {
    const { app, task } = await setup();
    const ctx = await turn(app, task);
    const child = await createRun(app, { userId: await runUser(app, ctx.run.id), kind: "code", title: "编辑说明", parentId: ctx.run.id });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
    await run(app.db, "update runs set status='done', finished_at=? where id=?", ago(120), child.id);
    await run(app.db, "update runs set status='done' where id=?", ctx.run.id);
    await patchSupervisorState(app, task.id, { lastWake: ago(45), reportedAt: ago(44) });
    const queued = () => all(app.db, "select id from runs where kind='supervise' and status='queued'");
    // A cleanup that keeps failing writes its retry line on the finished run every pass.
    for (let i = 0; i < 3; i++) {
      await addRunEvent(app, child.id, "status", { text: "后端子会话清理失败，稍后重试：创建时使用的后端配置已变更或移除，等待原配置恢复后重试" });
      await checkSupervisorTimer(app, task.id, "check");
    }
    await addRunEvent(app, child.id, "status", { text: "已清理后端会话 s-1（traex，恢复待清理会话）" });
    await checkSupervisorTimer(app, task.id, "check");
    expect(await queued()).toHaveLength(0);
    // The work really stopping after the last report still wakes it.
    await run(app.db, "update runs set finished_at=? where id=?", ago(10), child.id);
    await checkSupervisorTimer(app, task.id, "check");
    expect(await queued()).toHaveLength(1);
  });

  it("工作者的问题先留给助手，必须由本人决定的合成一张卡，答复写回原问题", async () => {
    const { app, task } = await setup();
    await run(app.db, "update long_tasks set status='active' where id=?", task.id);
    const ctx = await turn(app, task);
    const worker = await createRun(app, { userId: await runUser(app, ctx.run.id), kind: "code", title: "编码", parentId: ctx.run.id });
    const questions = await seqMap(["是否扩大目录？", "是否改业务约束？"], async question => {
      const ask = await createWorkerAsk(app, { userId: "owner", runId: worker.id, question });
      return { questionId: ask.id, question, options: ["维持", "变更"], prefer: "维持", why: "沿用任务书" };
    });
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
    await run(app.db, "update runs set status='done' where id=?", worker.id);
    await expect(submitSupervisorReport(app, ctx.run.id, { ...draftReport, brief: undefined, status: "done" })).rejects.toThrow(/问题待处理/);
    await run(app.db, "update runs set status='running' where id=?", worker.id);
    await submitSupervisorReport(app, ctx.run.id, { ...draftReport, brief: undefined, status: "needs-owner", askOwner: questions });
    const cards = await listAsks(app, { conversationId: task.threadId, status: "pending" });
    expect(cards).toHaveLength(1);
    expect(cards[0].ui?.fields).toMatchObject([{ type: "choice", default: "维持" }, { type: "choice", default: "维持" }]);
    await answerAsk(app, cards[0].id, { by: "owner", value: { q0: "变更", q1: "维持" } });
    expect(await seqMap(questions, async q => (await getAsk(app, q.questionId)).answer)).toEqual(["变更", "维持"]);
    expect((await getLongTask(app, task.id)).supplements.at(-1)?.text).toContain("是否扩大目录？：变更");
  });

  it("免打扰结束后一条摘要带上各阶段的纠偏", async () => {
    const { app, task } = await setup();
    const hour = zonedParts(Date.now(), app.config.timezone).hour;
    app.config.notify.quietStart = hour;
    app.config.notify.quietEnd = (hour + 1) % 24;
    await run(app.db, "update long_tasks set status='active' where id=?", task.id);
    for (const action of ["收回范围外的改动", "补齐目标对应关系"]) {
      const ctx = await turn(app, task);
      await submitSupervisorReport(app, ctx.run.id, { ...draftReport, brief: undefined, status: "drifting", actions: [action] });
    }
    const notices = () => all<{ body: string }>(app.db, "select body from notifications where title like '长任务「%'");
    expect(await notices()).toHaveLength(0);
    app.config.notify.quietEnd = hour;
    await flushSupervisorPush(app, task);
    await flushSupervisorPush(app, task);
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0].body).toContain("收回范围外的改动");
    expect((await notices())[0].body).toContain("补齐目标对应关系");
  });

  it("立即上报缺少目标、跟进超过两层和耗时超出同一交办中位数的原项", async () => {
    const { app, task } = await setup();
    await run(app.db, "update long_tasks set status='active' where id=?", task.id);
    const supervisor = await turn(app, task);
    const worker = await createRun(app, { userId: await runUser(app, supervisor.run.id), kind: "code", title: "校对说明", parentId: supervisor.run.id });
    const newFinding = await taskForFinding(app, worker.id, { id: 1, title: "额外修改", suggestion: "", file_path: null, check_name: "评审" }, "review-lead");
    let parent = newFinding;
    for (let i = 0; i < 3; i++) {
      const next = await addTask(app, worker.id, { title: "继续修复", kind: "fix", origin: { goal: task.goal } }, "review-lead");
      parent = await updateTask(app, worker.id, next.seq, { origin: { ...next.origin, follows: parent.seq } });
    }
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
    for (const duration of [2, 4, 6]) await addTask(app, worker.id, { kind: "build", title: "已完成项", state: "done",
      origin: { startedAt: ago(30 + duration), finishedAt: ago(30) } }, "coder");
    const slow = await addTask(app, worker.id, { title: "核验示例", kind: "build", state: "coding", origin: { startedAt: ago(13) } }, "coder");
    await updateTask(app, worker.id, slow.seq, { state: "done" });
    const queued = await all<{ input: string }>(app.db, "select input from runs where kind='supervise' and status='queued'");
    expect(queued).toHaveLength(1);
    const events = JSON.parse(queued[0].input).events;
    for (const note of ["来源不明", "跟进修复超过两层", "中位数的三倍"])
      expect(events).toContainEqual({ drift: true, note: expect.stringContaining(note) });
  });
});
