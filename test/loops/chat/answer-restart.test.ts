import { expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { __testHandlers, createRun, getRun, runsInLane, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import "../../../src/kernel/agent/jobs.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { addMessage, createThread, getThread, summaryMessages, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { summaryOrigins } from "../../../src/kernel/base/message-origins.ts";
import { keepVersion } from "../../../src/loops/chat/pair/pair-rewrite.ts";
import { mayStayQuiet } from "../../../src/loops/chat/quiet.ts";
import { recheckAnswer } from "../../../src/loops/chat/awareness.ts";

it("continues a saved answer check and returns its completed answer on another restart", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对示例结论" });
  await setRunOutput(first, r.id, { awareness: { recheckedAt: new Date().toISOString(), pendingRecheck: { prompt: "按新材料核对旧结论", draft: "旧结论" } } });
  first.db.close();
  const next = await testApp(first.home);
  let calls = 0;
  const rerun = async (prompt: string) => { calls++; expect(prompt).toBe("按新材料核对旧结论"); return "更新后的结论"; };
  const ctx = { app: next, run: await getRun(next, r.id), event() {}, signal: new AbortController().signal };
  try {
    expect(await recheckAnswer(ctx, "另一个草稿", rerun)).toBe("更新后的结论");
    expect(await recheckAnswer(ctx, "旧结论", rerun)).toBe("更新后的结论");
    expect(calls).toBe(1);
    expect(((await getRun(next, r.id)).output.awareness as { pendingRecheck: unknown }).pendingRecheck).toBeNull();
  } finally { next.db.close(); }
});

async function pendingThread(app: Awaited<ReturnType<typeof testApp>>) {
  const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
  const second = await addMessage(app, id, "user", "再查项目 B");
  const first = await addMessage(app, id, "user", "先查项目 A");
  // 恢复历史时写入顺序和消息时间可能不同。这两条之后还有大量命令。
  await run(app.db, "update messages set created_at = ? where id = ?", "2025-01-01T00:00:00.000Z", first);
  const commands = Array.from({ length: 400 }, (_, i) => [`cmd-${i}`, id, new Date(Date.now() + 1000 + i).toISOString()]);
  await run(app.db, `insert into messages(id,conversation_id,created_at,role,text,meta) values ${commands.map(() => `(?,?,?,'user','/status','{"command":true}')`).join(",")}`, ...commands.flat());
  return { id, first, second };
}

it("运行排队时又收了 400 条消息，仍按时间顺序回答原问题，并且只读本会话", async () => {
  const app = await testApp();
  const turn = vi.spyOn(sessions, "threadTurn").mockResolvedValue({ text: "已核对两个项目。", mode: "fresh", agent: "fake", profileId: "fake" });
  try {
    const { id, first, second } = await pendingThread(app);
    const wake = await addMessage(app, id, "assistant", "复查进度", null, { wake: true });
    const mixed = await createRun(app, { kind: "ask", userId: "owner", lane: id, title: "混合批次", input: { conversationId: id, messageIds: [first, wake] }, taken: true });
    expect(await mayStayQuiet(app, mixed)).toBe(false);
    const other = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const outside = await addMessage(app, other.id, "user", "其他会话的消息");
    const ask = async (input: Record<string, unknown>) => {
      const job = await createRun(app, { kind: "ask", userId: "owner", title: "排队的问题", lane: id, input: { conversationId: id, ...input }, taken: true });
      return __testHandlers.get("ask")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    };
    await ask({ messageIds: [second, outside, first, second, "missing"] });
    expect(turn.mock.calls[0]?.[2].map(m => m.id)).toEqual([first, second]);
    await ask({ messageId: first });
    expect(turn.mock.calls[1]?.[2].map(m => m.id)).toEqual([first]);
    expect(await ask({ messageIds: [outside, "missing"] })).toMatchObject({ skipped: "消息已不存在" });
    expect(await ask({})).toMatchObject({ skipped: "消息已不存在" });
    expect(turn).toHaveBeenCalledTimes(2);
  } finally { turn.mockRestore(); app.db.close(); }
});

it("命令不占摘要的消息名额，只有命令时不再整理", async () => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "两个项目都要查。", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } });
  try {
    const { id } = await pendingThread(app);
    expect(await sessions.maybeSummarize(app, id, 3)).toBeNull();
    const job = await sessions.maybeSummarize(app, id, 2);
    expect(job).not.toBeNull();
    await __testHandlers.get("thread-summary")!({ app, run: job!, signal: new AbortController().signal, event() {}, output() {} });
    const task = model.mock.calls[0]?.[1].task;
    expect(task).toMatch(/先查项目 A[\s\S]*再查项目 B/);
    expect(task).not.toContain("/status");
    expect((await getThread(app, id)).summary).toBe("两个项目都要查。");
    await run(app.db, "update runs set status = 'done' where id = ?", job!.id);
    expect(await sessions.maybeSummarize(app, id, 1)).toBeNull();
  } finally { model.mockRestore(); app.db.close(); }
});

type App = Awaited<ReturnType<typeof testApp>>;
const sameTime = "2026-01-01T00:00:00.001Z";
const numbers = (first: number, n: number) => Array.from({ length: n }, (_, i) => first + i);
const inTask = (task: string) => [...task.matchAll(/编号(\d+)/g)].map(m => Number(m[1]));
const generated = (text: string) => ({ text, agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } });

async function append(app: App, id: string, first: number, n: number) {
  // 同一毫秒，编号按入库顺序递增，消息 ID 故意反排。两批交界处夹着命令和回执。
  const rows = numbers(first, n).flatMap(i => {
    const key = id + "-" + (1000 - i);
    const meta = { sourceSpaces: [i <= 80 ? "space-a" : "space-b"] };
    const regular = [key, id, sameTime, "user", "编号" + i, JSON.stringify(meta)];
    return i === 81 ? [[key + "-a", id, sameTime, "user", "/status", '{"command":true}'],
      [key + "-b", id, sameTime, "assistant", "命令回执", '{"command":true}'], regular] : [regular];
  });
  await run(app.db, `insert into messages(id,conversation_id,created_at,role,text,meta) values ${rows.map(() => "(?,?,?,?,?,?)").join(",")}`, ...rows.flat());
}
const summarize = (app: App, job: Awaited<ReturnType<typeof getRun>>, signal = new AbortController().signal) =>
  __testHandlers.get("thread-summary")!({ app, run: job, signal, event() {}, output() {} });
const finish = (app: App, id: string) => run(app.db, "update runs set status='done' where id=?", id);

it("积压从最早的有效消息开始，每次至多两批，手动刷新只补余下的部分", async () => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockResolvedValueOnce(generated("前一批摘要")).mockResolvedValueOnce(generated("第二批摘要")).mockResolvedValue(generated("已补齐"));
  try {
    const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const old = await addMessage(app, id, "user", "旧对话");
    const at = "2026-01-01T00:00:00.000Z";
    await run(app.db, "update messages set created_at=? where id=?", at, old);
    await updateThread(app, id, { summary: "旧摘要", summaryAt: at });
    await append(app, id, 1, 161);
    const other = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    await append(app, other.id, 201, 1);
    const queued = (await Promise.all([sessions.maybeSummarize(app, id), sessions.maybeSummarize(app, id)])).filter(Boolean);
    expect(queued).toHaveLength(1);
    const job = queued[0]!;
    await setRunOutput(app, job.id, { stageResults: { "agent/summarizer": generated("旧版无批次缓存") } });
    await summarize(app, job);
    expect(model).toHaveBeenCalledTimes(2);
    const [a, b] = model.mock.calls.map(([, input]) => input);
    expect(a.task).toContain("旧摘要");
    expect(a.task).not.toContain("旧对话");
    expect(inTask(a.task)).toEqual(numbers(1, 80));
    expect(inTask(b.task)).toEqual(numbers(81, 80));
    expect(b.task).not.toMatch(/\/status|命令回执/);
    expect(b.task).toContain("前一批摘要");
    expect(a.stageKey).not.toBe("agent/summarizer");
    expect(b.stageKey).not.toBe(a.stageKey);
    // 同一运行恢复不能重置预算。
    await summarize(app, await getRun(app, job.id));
    expect(model).toHaveBeenCalledTimes(2);
    await finish(app, job.id);
    const command = async (text: string) => (await receive(app, { userId: "owner", conversationId: id, text })).reply;
    expect(await command("/summary")).toContain("/summary refresh");
    expect(await command("/summary refresh")).toContain("正在整理");
    expect(await command("/summary refresh")).toContain("正在整理");
    const waiting = await runsInLane(app, job.lane!);
    expect(waiting).toHaveLength(1);
    const [tail] = waiting;
    await summarize(app, tail);
    await finish(app, tail.id);
    expect(model).toHaveBeenCalledTimes(3);
    expect(inTask(model.mock.calls[2][1].task)).toEqual([161]);
    expect(model.mock.calls[2][1].task).toContain("第二批摘要");
    expect(await command("/summary")).toBe("已补齐");
    expect(await command("/summary refresh")).toContain("没有新的");
    expect(await runsInLane(app, job.lane!)).toEqual([]);
  } finally { model.mockRestore(); app.db.close(); }
});

it.each(["失败", "取消", "空白"])("第二批%s时只保留首批，下一次自动整理接着补不足十条的尾批", async outcome => {
  const app = await testApp();
  const abort = new AbortController();
  const model = vi.spyOn(runner, "runRole").mockResolvedValueOnce(generated("第一批"))
    .mockImplementationOnce(async () => {
      if (outcome === "失败") throw new Error("整理失败");
      if (outcome === "取消") abort.abort();
      return generated(outcome === "空白" ? "  " : "取消前迟到的摘要");
    }).mockResolvedValue(generated("完整摘要"));
  try {
    const { id } = await createThread(app, { userId: "owner", channel: "listen", spaceId: "personal" });
    await append(app, id, 1, 81);
    const job = (await sessions.maybeSummarize(app, id))!;
    const first = summarize(app, job, abort.signal);
    if (outcome === "空白") await first;
    else await expect(first).rejects.toThrow(outcome === "失败" ? "整理失败" : /cancel|abort/i);
    expect(model).toHaveBeenCalledTimes(2);
    expect((await getThread(app, id)).summary).toBe("第一批");
    expect(summaryOrigins(await getThread(app, id))).toEqual(["personal", "space-a"]);
    await finish(app, job.id);
    const next = (await sessions.maybeSummarize(app, id))!;
    await summarize(app, next);
    expect(model).toHaveBeenCalledTimes(3);
    expect(inTask(model.mock.calls[2][1].task)).toEqual([81]);
    expect((await getThread(app, id)).summary).toBe("完整摘要");
    expect(summaryOrigins(await getThread(app, id))).toEqual(["personal", "space-a", "space-b"]);
  } finally { model.mockRestore(); app.db.close(); }
});

it("整理时收到同毫秒的新消息留到下一次，迟到的旧结果不能覆盖新摘要", async () => {
  const app = await testApp();
  const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
  const model = vi.spyOn(runner, "runRole").mockImplementationOnce(async () => {
    await append(app, id, 3, 1);
    return generated("原来的两条");
  }).mockImplementationOnce(async () => {
    const other = await createRun(app, { kind: "thread-summary", input: { threadId: id }, title: "重叠整理", spaceId: "personal", userId: "owner", taken: true });
    await summarize(app, other);
    return generated("迟到的旧结果");
  }).mockResolvedValue(generated("新的摘要"));
  try {
    await append(app, id, 1, 2);
    const job = (await sessions.maybeSummarize(app, id, 2))!;
    await summarize(app, job);
    await finish(app, job.id);
    expect(model).toHaveBeenCalledTimes(1);
    expect(inTask(model.mock.calls[0][1].task)).toEqual([1, 2]);
    const next = (await sessions.maybeSummarize(app, id, 1))!;
    await summarize(app, next);
    await finish(app, next.id);
    expect(inTask(model.mock.calls[1][1].task)).toEqual([3]);
    expect((await getThread(app, id)).summary).toBe("新的摘要");
    expect(await sessions.maybeSummarize(app, id, 1)).toBeNull();
  } finally { model.mockRestore(); app.db.close(); }
});

it("同一任务中断后只重试第二批，旧的会话设置不能把进度改回去", async () => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockResolvedValueOnce(generated("第一批"))
    .mockRejectedValueOnce(new Error("第二批中断")).mockResolvedValue(generated("第二批"));
  try {
    const { id } = await createThread(app, { userId: "owner", channel: "listen", spaceId: "personal" });
    await append(app, id, 1, 161);
    const job = (await sessions.maybeSummarize(app, id))!;
    await expect(summarize(app, job)).rejects.toThrow("第二批中断");
    const previous = await getThread(app, id);
    await summarize(app, await getRun(app, job.id));
    expect(model).toHaveBeenCalledTimes(3);
    expect(inTask(model.mock.calls[2][1].task)).toEqual(numbers(81, 80));
    expect(model.mock.calls[2][1].stageKey).toBe(model.mock.calls[1][1].stageKey);
    const current = await updateThread(app, id, { settings: { ...previous.settings, lastMessageId: "later" } });
    expect(current.summary).toBe("第二批");
    expect(summaryOrigins(current)).toEqual(["personal", "space-a", "space-b"]);
    expect((await summaryMessages(app, current, 80)).map(m => m.text)).toEqual(["编号161"]);
  } finally { model.mockRestore(); app.db.close(); }
});

it("模型处理期间补入更早的消息，旧结果不能让进度越过漏读的原话", async () => {
  const app = await testApp();
  const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
  const model = vi.spyOn(runner, "runRole").mockImplementationOnce(async () => {
    await run(app.db, "insert into messages(id,conversation_id,created_at,role,text,meta) values(?,?,?,'user','编号1','{}')", "imported", id, "2026-01-01T00:00:00.000Z");
    return generated("漏了旧消息的摘要");
  }).mockResolvedValue(generated("已补齐"));
  try {
    await append(app, id, 2, 2);
    const job = (await sessions.maybeSummarize(app, id, 1))!;
    await summarize(app, job);
    expect(await getThread(app, id)).toMatchObject({ summary: "", summaryAt: null });
    await finish(app, job.id);
    await summarize(app, (await sessions.maybeSummarize(app, id, 1))!);
    expect(inTask(model.mock.calls[1][1].task)).toEqual([1, 2, 3]);
  } finally { model.mockRestore(); app.db.close(); }
});

it.each(["改选回答", "更正发言人"])("整理期间%s，保留进度并在重试时按新内容整理", async change => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("意外的摘要调用"));
  try {
    const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const check = { checkId: "demo-check", at: new Date(0).toISOString() };
    const question = await addMessage(app, id, "user", "核对账期", null, { speaker: "小林" });
    const original = await addMessage(app, id, "assistant", "初稿的结论", null, { pairing: { rewrite: check } });
    await addMessage(app, id, "assistant", "改稿的结论", null, { pairRewrite: { checkId: check.checkId, of: original } });
    await keepVersion(app, id, check, "revised");
    const keep = change === "改选回答" ? "original" : "revised";
    model.mockImplementationOnce(async () => {
      if (change === "改选回答") await keepVersion(app, id, check, keep);
      else await run(app.db, "update messages set meta = ? where id = ?", JSON.stringify({ speaker: "小王" }), question);
      return generated("迟到的摘要");
    }).mockImplementationOnce(async () => {
      // 确认仍用同一版只会更新偏好，不改变模型读到的内容。
      await keepVersion(app, id, check, keep, keep);
      return generated("当前摘要");
    });
    const job = (await sessions.maybeSummarize(app, id, 1))!;
    await summarize(app, job);
    expect(model).toHaveBeenCalledTimes(1);
    const first = model.mock.calls[0][1];
    expect(first.task).toMatch(/小林（[\s\S]*改稿的结论/);
    expect(first.task).not.toContain("初稿的结论");
    const before = await getThread(app, id);
    expect(before).toMatchObject({ summary: "", summaryAt: null });
    expect(before.settings.summaryCursor).toBeUndefined();
    const retry = await getRun(app, job.id);
    expect(retry.output.summaryBatches).toBeUndefined();
    await summarize(app, retry);
    expect(model).toHaveBeenCalledTimes(2);
    const second = model.mock.calls[1][1];
    expect(second.stageKey).not.toBe(first.stageKey);
    expect(second.task).toContain(change === "改选回答" ? "初稿的结论" : "小王（");
    expect(second.task).not.toContain(change === "改选回答" ? "改稿的结论" : "小林（");
    expect((await getThread(app, id)).summary).toBe("当前摘要");
  } finally { model.mockRestore(); app.db.close(); }
});

it("整理第二批时归档了群消息，保存的关注摘要同时保留入队和归档空间", async () => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("意外的摘要调用")).mockResolvedValueOnce(generated("上批摘要"))
    .mockImplementationOnce(async () => {
      await run(app.db, "insert into lark_message_lines(source_id,message_id,line) values('archive','om_in_flight',1)");
      return generated("两批摘要");
    });
  try {
    await createSpace(app, { id: "project", name: "项目 A" });
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values('archive','project','chat','chat:example','示例群','h','',?,?)", sameTime, sameTime);
    const { id } = await createThread(app, { userId: "owner", channel: "listen", spaceId: "personal" });
    await append(app, id, 1, 80);
    await addMessage(app, id, "user", "后来归档的话", null, { sourceSpaces: ["personal"], externalId: "om_in_flight" });
    await summarize(app, (await sessions.maybeSummarize(app, id))!);
    expect(model).toHaveBeenCalledTimes(2);
    expect(summaryOrigins(await getThread(app, id))).toEqual(["personal", "space-a", "project"]);
  } finally { model.mockRestore(); app.db.close(); }
});

it("摘要入队中途失败时撤回排队记录，两个入口重试只排一轮", async () => {
  const app = await testApp();
  try {
    const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    await append(app, id, 1, 161);
    const emit = vi.spyOn(app, "emit").mockRejectedValueOnce(new Error("入队中断"));
    try { await expect(sessions.maybeSummarize(app, id)).rejects.toThrow("入队中断"); }
    finally { emit.mockRestore(); }
    expect(await runsInLane(app, `summary:${id}`)).toHaveLength(0);
    const queued = await Promise.all([sessions.maybeSummarize(app, id), sessions.maybeSummarize(app, id, 1)]);
    expect(queued.filter(Boolean)).toHaveLength(1);
    expect(await runsInLane(app, `summary:${id}`)).toHaveLength(1);
  } finally { app.db.close(); }
});
