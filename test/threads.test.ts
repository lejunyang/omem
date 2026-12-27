import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, onTestFailed, vi } from "vitest";
import { deliverToThread, receive, registerThreadSender } from "../src/kernel/agent/session/inbox.ts";
import { getRun, runEvents, waitForRun } from "../src/kernel/agent/run/runs.ts";
import { live } from "../src/kernel/agent/session/live.ts";
import { releaseAll, releaseThreadSession } from "../src/kernel/agent/session/sessions.ts";
import { saveAgentSpec, saveSkill, skillIndex } from "../src/kernel/agent/prompt/specs.ts";
import { chatSettings, createThread, getThread, resolveThread, setChatSettings, threadMessages, updateThread } from "../src/kernel/agent/session/threads.ts";
import { createUser, personalSpaceId } from "../src/core/users.ts";
import { openLarkTopic, setLarkClient } from "../src/adapters/channels/lark/messages/lark-send.ts";
import { one, run } from "../src/core/db.ts";
import { answerAsk, createAsk } from "../src/kernel/asks/asks.ts";
import { answerFromChannel } from "../src/kernel/channels/common.ts";
import { remember } from "../src/context/memory/store.ts";
import { embedPending, embedPendingMemories, setEmbedderForTests } from "../src/context/search/vectors/embeddings.ts";
import { boot } from "../src/main.ts";
import { fakeEmbedder, readyHome } from "./helpers.ts";

type Echo = { session: string; turn: number; resumed: boolean; cold: boolean; msgs: string[]; role: string; summary: string | null; context: boolean; memories: string[]; woken: boolean };

describe("threads: continuity, merging, lanes, commands", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-threads-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_DELAY: "300", FAKE_FRONT_GATE: home, FAKE_PROMPT_LOG: prompts } }] },
      sessions: { mergeMs: 400, liveMinutes: 5, maxLive: 2, maxTurns: 40, idleHours: 12 },
    }),
  );
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await releaseAll();
    await server.close();
  });
  // 等待或断言失败时也放行，避免假后端继续等到超时。
  const hold = (...gates: string[]) => {
    const release = () => { for (const gate of gates) writeFileSync(join(home, `${gate}.go`), ""); };
    onTestFailed(release);
    return release;
  };
  const answer = async (runId: string | null) => {
    const r = await waitForRun(app, runId!);
    expect(r.error).toBeNull();
    return JSON.parse(String(((await getRun(app, runId!)).output as { answer: string }).answer)) as Echo;
  };

  it("posts a card answer's next turn back to its channel, including suggestions and merged chat messages", async () => {
    const sent: string[] = [];
    registerThreadSender("card-test", async (_t, text, meta) => { if (!meta.ask) sent.push(text); });
    const original = await receive(app, { userId: "owner", channel: "card-test", chatId: "room", text: "给我一个确认项", mergeMs: 0 });
    await answer(original.runId);
    expect(sent).toEqual([]); // The ordinary channel adapter owns the initial reply.
    const card = await createAsk(app, { runId: original.runId!, conversationId: original.thread.id, userId: "owner", question: "批量列出？", options: [{ label: "是" }] });
    await answerAsk(app, card.id, { choice: 0, text: "用表格一起列出", by: "owner" });
    const pending = (await one<{ id: string }>(app.db, "select id from runs where kind='ask' and status in ('queued','running') and lane=? order by created_at desc limit 1", original.thread.id))!;
    await answer(pending.id);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).msgs[0]).toContain("用表格一起列出");
    expect((await threadMessages(app, original.thread.id)).filter((m) => m.role === "assistant" && !m.meta.ask)).toHaveLength(2);

    // A card callback joins a queued chat turn: the adapter must not send its answer a second time.
    const chatReply = answerFromChannel(app, { userId: "owner", channel: "card-test", chatId: "room", text: "另外补充说明", mergeMs: 1000 });
    await new Promise((r) => setTimeout(r, 100));
    const suggestion = await createAsk(app, { runId: original.runId!, conversationId: original.thread.id, userId: "owner", kind: "suggestion", question: "", options: [{ label: "继续", message: "按原要求继续" }] });
    await answerAsk(app, suggestion.id, { choice: 0, by: "owner" });
    expect(await chatReply).toBeNull();
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]).msgs).toEqual(["另外补充说明", "按原要求继续"]);
  }, 60000);

  it("/stop on a chat turn leaves one reply: the stopped turn's own “已停止”", async () => {
    const input = { userId: "owner", channel: "stop-test", chatId: "room-stop", mergeMs: 0 };
    const reply = answerFromChannel(app, { ...input, text: "慢慢查一下", externalMessageId: "om_ask" });
    let lane: { id: string } | undefined;
    for (let i = 0; i < 50 && !lane; i++) {
      await new Promise((r) => setTimeout(r, 20));
      lane = await one<{ id: string }>(app.db, "select r.id from runs r join conversations c on c.id = r.lane where c.channel = 'stop-test' and r.status in ('queued','running')");
    }
    expect(lane).toBeDefined();
    const stop = await receive(app, { ...input, text: "/stop", externalMessageId: "om_stop" });
    expect(stop).toMatchObject({ reply: null, runId: null, merged: false });
    expect(await reply).toBe("已停止");
    expect((await getRun(app, lane!.id)).status).toBe("cancelled");
    // A turn some other way started (no channel message waiting on it) still gets the count.
    const web = await receive(app, { userId: "owner", channel: "stop-test", chatId: "room-stop", text: "再查一个", mergeMs: 0 });
    expect((await receive(app, { ...input, text: "/stop" })).reply).toBe("已停止 1 个任务。");
    expect((await waitForRun(app, web.runId!)).status).toBe("cancelled");
    expect((await receive(app, { ...input, text: "/stop" })).reply).toBe("没有正在运行的任务。");
  }, 30000);

  it("keeps the agent session across turns, resumes it after release, cold-starts with the summary", async () => {
    const a = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_dm", text: "第一句" });
    const first = await answer(a.runId);
    expect(first).toMatchObject({ turn: 1, cold: true, msgs: ["第一句"], resumed: false });
    // 已进入 prompt，但后端可用性检查还没结束。这时取消，后端不该收到问题。
    const controller = new AbortController();
    const cancelled = live.get(a.thread.id)!.handle.prompt("临时取消的问题", () => {}, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toThrow("CANCELLED");
    expect(readFileSync(prompts, "utf8").includes("临时取消的问题")).toBe(false);
    const b = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_dm", text: "第二句" });
    expect(b.thread.id).toBe(a.thread.id);
    const second = await answer(b.runId);
    expect(second).toMatchObject({ session: first.session, turn: 2, cold: false, msgs: ["第二句"] });

    // Process released (idle / restart): the agent's own session is resumed.
    await releaseThreadSession(a.thread.id);
    const c = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_dm", text: "第三句" });
    const third = await answer(c.runId);
    expect(third).toMatchObject({ session: first.session, resumed: true, cold: false });
    for (const { runId } of [a, b, c]) {
      const plans = (await runEvents(app, runId!)).filter(e => e.type === "status" || e.type === "session")
        .map(e => (e.data as { sandboxPlan?: unknown }).sandboxPlan).filter(Boolean);
      expect(plans).toEqual([{ kind: "ask", backend: "acp", scope: "host", reason: "disabled", readOnly: true }]);
    }

    // Session gone (other agent / too many turns): a fresh session gets the summary and recent messages.
    await releaseThreadSession(a.thread.id);
    await updateThread(app, a.thread.id, { agentSession: null, summary: "在讨论第一、二、三句", summaryAt: new Date().toISOString() });
    const fourth = await answer((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_dm", text: "第四句" })).runId);
    expect(fourth).toMatchObject({ cold: true, resumed: false, summary: "在讨论第一、二、三句" });
    expect(fourth.session).not.toBe(first.session);
  }, 60000);

  it("通过真实的角色缓存把两批消息分别交给假 ACP 摘要助手", async () => {
    const t = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const rows = Array.from({ length: 81 }, (_, i) => [`s-${i}`, t.id, `摘要样例${i + 1}`]);
    await run(app.db, `insert into messages(id, conversation_id, text, created_at, role, meta) values ${rows.map(() => "(?,?,?,'2026-01-01T00:00:00.000Z','user','{}')").join(",")}`, ...rows.flat());
    await receive(app, { userId: "owner", conversationId: t.id, text: "/summary refresh" });
    const job = await one<{ id: string }>(app.db, "select id from runs where lane = ?", `summary:${t.id}`);
    const done = await waitForRun(app, job!.id);
    expect(done.status, done.error ?? "").toBe("done");
    expect(done.output).toMatchObject({ summaryBatches: 2, summaryPending: false });
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line): string => JSON.parse(line))
      .filter(prompt => prompt.includes("摘要样例")).map(prompt => prompt.split("## 之后的新对话").at(-1)!);
    expect(sent.map(prompt => [...prompt.matchAll(/摘要样例(\d+)/g)].map(m => Number(m[1]))))
      .toEqual([Array.from({ length: 80 }, (_, i) => i + 1), [81]]);
    expect((await getThread(app, t.id)).summary).toBe(done.output.summary);
  }, 30_000);

  it("续聊时已排队的空闲回收不打断新一轮", async () => {
    const send = (text: string) => receive(app, { userId: "owner", conversationId: "c_idle", text });
    const a = await send("核对退款");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { first, expire } = await answer(a.runId).then(first => {
      const timer = live.get(a.thread.id)!.timer;
      return { first, expire: timers.mock.calls.find((_, i) => timers.mock.results[i].value === timer)![0] };
    }).finally(() => timers.mockRestore());
    const release = hold("idle");
    const b = await send("再核对渠道 @hold idle");
    await vi.waitFor(() => expect(existsSync(join(home, "idle.ready"))).toBe(true), { timeout: 5000 });
    // 上一轮的定时器已经触发，等到本轮进行中才轮到它执行。
    expire();
    release();
    expect(await answer(b.runId)).toMatchObject({ session: first.session, turn: 2 });
    expect(live.get(a.thread.id)?.timer).toBeDefined();
  }, 30_000);

  it("停止后马上续聊，旧轮迟到的回复不混入新答案", async () => {
    const send = (text: string) => receive(app, { userId: "owner", conversationId: "c_cancelled", text });
    const first = await answer((await send("核对账单")).runId);
    const release = hold("stopped", "fresh");
    const old = await send("继续核对旧账单 @hold stopped");
    await vi.waitFor(() => expect(existsSync(join(home, "stopped.ready"))).toBe(true), { timeout: 5000 });
    await send("/stop");
    expect((await waitForRun(app, old.runId!)).status).toBe("cancelled");
    const next = await send("只看新账单 @hold fresh");
    await vi.waitFor(() => expect(existsSync(join(home, "fresh.ready"))).toBe(true), { timeout: 5000 });
    release();
    expect(await answer(next.runId)).toMatchObject({ session: first.session, resumed: true, msgs: ["只看新账单 @hold fresh"] });
  }, 30_000);

  it("关联会话的可见范围变化时，在线和可恢复的助手都重建上下文", async () => {
    const userId = (await createUser(app, { id: "link-member", name: "用户 A" })).id;
    const target = await createThread(app, { userId, channel: "web", spaceId: personalSpaceId(userId) });
    const summary = "独立会话的样例摘要";
    await updateThread(app, target.id, { summary });
    const conversationId = (await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" })).id;
    const send = (text: string) => receive(app, { userId: "owner", conversationId, text });
    const turn = async (text: string, readable: boolean) => {
      const sent = await send(text);
      const result = await answer(sent.runId);
      const prompt = readFileSync(prompts, "utf8").trimEnd().split("\n")
        .map((line): string => JSON.parse(line)).find(entry => entry.includes(`msg:${sent.messageId}`));
      expect(prompt).toContain(text);
      expect(prompt?.includes(summary)).toBe(readable);
      expect(result).toMatchObject({ resumed: false, cold: true });
      return result.session;
    };
    const original = app.config.members.ownerSeesPersonal;
    try {
      app.config.members.ownerSeesPersonal = true;
      expect((await send(`/link ${target.id}`)).reply).toContain("已关联");
      const first = await turn("当前能读", true);
      expect((await answer((await send("仍有权限")).runId)).session).toBe(first);
      app.config.members.ownerSeesPersonal = false;
      const second = await turn("刚刚撤权", false);
      expect(second).not.toBe(first);
      await releaseThreadSession(conversationId);
      app.config.members.ownerSeesPersonal = true;
      expect(await turn("重新授权", true)).not.toBe(second);
    } finally {
      app.config.members.ownerSeesPersonal = original;
      await releaseThreadSession(conversationId);
    }
  }, 60000);

  it("merges a burst of messages into one turn and runs one turn per thread at a time", async () => {
    const x = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_burst", text: "第一条" });
    const y = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_burst", text: "第二条" });
    expect(y.merged).toBe(true);
    expect(y.runId).toBe(x.runId);
    const merged = await answer(x.runId);
    expect(merged.msgs).toEqual(["第一条", "第二条"]);

    // While a turn runs, the next message waits in the lane; another thread runs in parallel.
    const p1 = await receive(app, { userId: "owner", channel: "web", conversationId: "c_lane", text: "A1" });
    await new Promise((r) => setTimeout(r, 100));
    const p2 = await receive(app, { userId: "owner", channel: "web", conversationId: "c_lane", text: "A2" });
    const q1 = await receive(app, { userId: "owner", channel: "web", conversationId: "c_other", text: "B1" });
    expect(p2.runId).not.toBe(p1.runId);
    const [r1, r2, s1] = await Promise.all([answer(p1.runId), answer(p2.runId), answer(q1.runId)]);
    expect(r2.turn).toBe(r1.turn + 1);
    expect(r2.session).toBe(r1.session);
    expect(s1.session).not.toBe(r1.session);
    const t1 = await getRun(app, p1.runId!);
    const t2 = await getRun(app, p2.runId!);
    expect(Date.parse(t2.startedAt!)).toBeGreaterThanOrEqual(Date.parse(t1.finishedAt!));
  }, 60000);

  it.each(["lark", "lark:extra"])("sends group reply instructions for owner and colleague turns on %s", async (channel) => {
    const group = { channel, chatId: "oc_group_reply", isGroup: true, context: "群里正在讨论退款规则。", mergeMs: 0 };
    for (const asker of [undefined, "小王"]) {
      const text = asker ? "请更新我的文档。" : "退款规则是什么？";
      const turn = await receive(app, { userId: "owner", ...group, asker, text, externalMessageId: asker ? "om_colleague" : "om_owner" });
      await answer(turn.runId);
      const prompt = readFileSync(prompts, "utf8").trimEnd().split("\n")
        .map((line): string => JSON.parse(line))
        .find((entry) => entry.includes(`msg:${turn.messageId}`));
      expect(prompt).toContain(text);
      expect(prompt).toContain("回答要结合它");
      expect(prompt).toContain("你最后写的文字就是回复");
      expect(prompt).toContain("同一件事不要再用 `lark_send` 往这个群发一遍");
      expect(prompt?.includes("他的文档要写成什么样、他要的口径，他说了就算")).toBe(!!asker);
    }
  }, 60000);

  it("separates topics, honours /context, renews idle chats and passes group context", async () => {
    const t1 = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", topicId: "omt_1", isGroup: true, text: "话题一", context: "[10:00 · 话题 omt_1] 小王: 接口改了" });
    const t2 = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", topicId: "omt_2", isGroup: true, text: "话题二" });
    expect(t1.thread.id).not.toBe(t2.thread.id);
    expect((await answer(t1.runId)).context).toBe(true);
    await answer(t2.runId);

    const set = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", topicId: "omt_1", isGroup: true, text: "/context 群共用" });
    expect(set.reply).toMatch(/共用一个会话/);
    const t3 = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", topicId: "omt_3", isGroup: true, text: "合并后" });
    const t4 = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", text: "群里直接说" });
    expect(t3.thread.id).toBe(t4.thread.id);
    expect(t3.thread.key).toBe("oc_g");
    await answer(t3.runId);

    // Idle past the limit: a new thread that points back to the old one.
    await run(app.db, "update conversations set updated_at = ? where id = ?", new Date(Date.now() - 13 * 3600_000).toISOString(), t4.thread.id);
    const later = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_g", text: "第二天" });
    expect(later.started).toBe("renewed");
    expect(later.thread.parentId).toBe(t4.thread.id);
    expect((await getThread(app, t4.thread.id)).status).toBe("archived");
    await answer(later.runId);
  }, 60000);

  it("/context shows and sets how topics share context; /mode sets where answers go", async () => {
    const at = { userId: "owner", channel: "lark", chatId: "oc_ctx", isGroup: true } as const;
    const shown = await receive(app, { ...at, text: "/context" });
    expect(shown.reply).toMatch(/按话题（默认）/);
    expect(shown.reply).toMatch(/回复方式：平铺/);
    expect((await receive(app, { ...at, text: "/context 乱写" })).reply).toMatch(/用法/);
    expect((await receive(app, { ...at, text: "/context 话题独立" })).reply).toMatch(/话题独立/);
    expect((await chatSettings(app, "lark", "oc_ctx")).context).toBe("isolated");
    // An isolated topic still has its own thread, like the default.
    const a = await receive(app, { ...at, topicId: "omt_a", text: "/context" });
    expect(a.thread.key).toBe("oc_ctx#omt_a");
    expect(a.reply).toMatch(/每轮带上：这个话题里的消息$/m);
    // The default is stored as nothing, and an older /mode value goes with it.
    await setChatSettings(app, "lark", "oc_ctx", { mode: "chat" });
    await receive(app, { ...at, text: "/context 按话题" });
    expect(await chatSettings(app, "lark", "oc_ctx")).toEqual({});

    expect((await receive(app, { ...at, text: "/mode" })).reply).toMatch(/平铺（默认）/);
    expect((await receive(app, { ...at, text: "/mode chat" })).reply).toMatch(/\/context 群共用/);
    expect((await receive(app, { ...at, text: "/mode 话题" })).reply).toMatch(/开话题/);
    expect((await chatSettings(app, "lark", "oc_ctx")).reply).toBe("topic");
    await receive(app, { ...at, text: "/mode 平铺" });
    expect((await chatSettings(app, "lark", "oc_ctx")).reply).toBeUndefined();
    // The English words work as well.
    await receive(app, { ...at, text: "/mode topic" });
    expect((await chatSettings(app, "lark", "oc_ctx")).reply).toBe("topic");
    await receive(app, { ...at, text: "/mode flat" });
    expect((await chatSettings(app, "lark", "oc_ctx")).reply).toBeUndefined();
    await receive(app, { ...at, text: "/context isolated" });
    expect((await chatSettings(app, "lark", "oc_ctx")).context).toBe("isolated");
    await receive(app, { ...at, text: "/context topic" });
    expect((await chatSettings(app, "lark", "oc_ctx")).context).toBeUndefined();
    // Feishu topic groups always answer in the topic: nothing to set.
    await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at) values(?,?,?,?,?,?)", "oc_tg", "话题群", "topic", 0, "[]", new Date().toISOString());
    expect((await receive(app, { ...at, chatId: "oc_tg", topicId: "omt_t", text: "/mode 话题" })).reply).toMatch(/话题群/);
    expect((await chatSettings(app, "lark", "oc_tg")).reply).toBeUndefined();
    // Only Feishu chats have topics to answer in.
    expect((await receive(app, { userId: "owner", text: "/mode 话题" })).reply).toMatch(/只有飞书/);
  }, 60000);

  it("puts memories close to the owner's new message in front of the agent, once per session", async () => {
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    app.config.memory.passive.threshold = 0.5;
    try {
      const m = await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午发布，发布前要先跑回归测试。" });
      await embedPending(app);
      while (await embedPendingMemories(app)) {}
      const first = await answer((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_mem", text: "项目 A 周二发布前要做什么？" })).runId);
      expect(first.memories).toEqual([m.id]);
      // Already in this agent session: not repeated; unrelated messages get nothing.
      expect((await answer((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_mem", text: "项目 A 周二发布前还要做什么？" })).runId)).memories).toEqual([]);
      expect((await answer((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_mem2", text: "今天天气怎么样" })).runId)).memories).toEqual([]);
      expect((await one<{ n: number }>(app.db, "select count(*) n from memory_recalls where via = 'passive' and memory_id = ?", m.id))?.n).toBe(1);
    } finally {
      app.config.embeddings.provider = "none";
    }
  }, 60000);

  it("a wake-up it set gives the same agent session a turn, posted to the chat", async () => {
    const { fireWake } = await import("../src/loops/supervise/wakes.ts");
    const sent: string[] = [];
    registerThreadSender("wake-test", async (_t, md) => void sent.push(md));
    const a = await receive(app, { userId: "owner", channel: "wake-test", chatId: "room-w", text: "盯一下 CI" });
    const first = await answer(a.runId);
    const fired = await fireWake(app, { note: "看 CI 结果", target: { conversationId: a.thread.id }, setBy: { runId: a.runId, agent: "助理" }, setAt: new Date().toISOString() });
    const woke = await answer(fired.runId!);
    expect(woke).toMatchObject({ session: first.session, woken: true, msgs: [] });
    expect(sent.at(-1)).toContain(first.session);
    expect((await runEvents(app, a.runId!)).find(e => e.type === "prompt")?.data).toMatchObject({ scene: ["chat", "ask", "memory-write", "awareness", "help"] });
    expect((await runEvents(app, fired.runId!)).find(e => e.type === "prompt")?.data).toMatchObject({ via: "resumed", scene: ["background", "ask", "memory-write", "awareness", "help"] });
  }, 60000);

  it("handles commands without a model", async () => {
    const st = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/status" });
    expect(st.runId).toBeNull();
    expect(st.reply).toMatch(/空间：personal/);
    expect((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/space nope" })).reply).toMatch(/没有空间/);
    expect((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/todo 交报销单" })).reply).toMatch(/已加待办/);
    const n = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/new" });
    expect(n.reply).toMatch(/已开始新会话/);
    const after = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/status" });
    expect(after.thread.id).not.toBe(st.thread.id);
    expect(n.thread.id).toBe(after.thread.id);
    const back = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: `/resume ${st.thread.id}` });
    expect(back.reply).toMatch(/已切换/);
    expect((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/status" })).thread.id).toBe(st.thread.id);
    // Unknown commands go to the assistant as text.
    const unknown = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_cmd", text: "/whatever 这是什么" });
    expect(unknown.runId).toBeTruthy();
    await answer(unknown.runId);
    // Commands are kept in the thread but not indexed as conversation content.
    expect((await threadMessages(app, st.thread.id)).some((m) => m.meta.command)).toBe(true);
  }, 60000);

  it("starts unbound conversations in the sender's space and keeps an existing group in its original space", async () => {
    const userId = (await createUser(app, { id: "unbound", name: "项目成员" })).id;
    for (const channel of ["lark", "lark:helper", "lark-watch", "telegram"]) {
      const addr = { userId, channel, chatId: "oc_unbound", isGroup: true };
      const first = await resolveThread(app, addr);
      expect(first.thread).toMatchObject({ userId, spaceId: "personal-unbound" });
      expect((await resolveThread(app, { ...addr, userId: "owner" })).thread).toMatchObject({ id: first.thread.id, userId, spaceId: "personal-unbound" });
    }
    await expect(() => createThread(app, { channel: "web", userId: " ", spaceId: "personal" })).rejects.toThrow("发起人");
  });

  it("starts /new tasks immediately with no previous context, including web and member ownership", async () => {
    const user = await createUser(app, { id: "command-member", name: "小王" });
    const old = await receive(app, { channel: "web", userId: user.id, text: "/status" });
    await updateThread(app, old.thread.id, { summary: "旧任务的背景", settings: { links: [old.thread.id], review: { cardId: "old", stage: "rate", done: 0 } } });
    const task = "请比较项目 A 的两个方案。\n列出各自的问题。";
    const next = await receive(app, { channel: "web", userId: user.id, conversationId: old.thread.id, text: `/NEW ${task}`, context: "旧群消息" });
    expect(next.thread.id).not.toBe(old.thread.id);
    expect(next).toMatchObject({ started: "new", reply: null });
    expect(next.thread).toMatchObject({ userId: user.id, parentId: null, summary: "" });
    expect(next.thread.spaceId).toBe(old.thread.spaceId);
    expect(next.thread.settings.links).toBeUndefined();
    expect(next.thread.settings.review).toBeUndefined();
    expect((await getThread(app, old.thread.id)).status).toBe("archived");
    expect((await getRun(app, next.runId!)).input.userId).toBe(user.id);
    expect(await one(app.db, "select user_id from runs where id = ?", next.runId!)).toMatchObject({ user_id: user.id });
    const recorded = (await threadMessages(app, next.thread.id)).find((m) => m.role === "user")!;
    expect(recorded.text).toBe(task);
    expect(recorded.meta.context).toBeUndefined();
    expect(await answer(next.runId)).toMatchObject({ cold: true, summary: null });
    const follow = await receive(app, { channel: "web", conversationId: next.thread.id, userId: user.id, text: "继续" });
    expect(follow.thread.id).toBe(next.thread.id);
    expect((await answer(follow.runId)).turn).toBe(2);
  }, 60000);

  it("a member asking in a group kept in the owner's personal space gets a turn in their own space", async () => {
    const user = await createUser(app, { id: "group-member", name: "小李" });
    const asked = await receive(app, { channel: "lark", chatId: "oc_member_group", isGroup: true, userId: user.id, spaceId: "personal", externalMessageId: "om_m1", text: "看下这个数据" });
    expect(asked.thread.spaceId).toBe("personal");
    expect((await getRun(app, asked.runId!)).spaceId).toBe("personal-group-member");
    expect((await answer(asked.runId)).turn).toBe(1);
    // The owner in the same group keeps the conversation's own space.
    const owner = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_member_group", isGroup: true, spaceId: "personal", externalMessageId: "om_m2", text: "处理一下" });
    expect(owner.thread.id).toBe(asked.thread.id);
    expect((await getRun(app, owner.runId!)).spaceId).toBe("personal");
    await answer(owner.runId);
  }, 60000);

  it("keeps the last delivery topic even when the group shares one conversation", async () => {
    const address = { channel: "lark", chatId: "oc_shared", isGroup: true };
    await setChatSettings(app, "lark", address.chatId, { context: "chat" });
    const outside = await receive(app, { userId: "owner", ...address, externalMessageId: "om_out", text: "/status" });
    const inside = await receive(app, { userId: "owner", ...address, topicId: "omt_follow", externalMessageId: "om_in", text: "/status" });
    expect(inside.thread.id).toBe(outside.thread.id);
    expect((await getThread(app, inside.thread.id)).settings).toMatchObject({ lastMessageId: "om_in", lastTopicId: "omt_follow" });
    await receive(app, { userId: "owner", conversationId: inside.thread.id, externalMessageId: "om_card", text: "/status" });
    expect((await getThread(app, inside.thread.id)).settings.lastTopicId).toBe("omt_follow");
    await receive(app, { userId: "owner", ...address, externalMessageId: "om_back", text: "/status" });
    expect((await getThread(app, inside.thread.id)).settings.lastTopicId).toBeNull();
  });

  it.each([true, false])("opens /topic through the bot (isGroup=%s), isolates follow-ups, and rejects nested topics", async (isGroup) => {
    const chatId = isGroup ? "oc_topic_command" : "oc_private_topic_command";
    const old = await receive(app, { userId: "owner", channel: "lark", chatId, isGroup, text: "原来的任务" });
    const before = await answer(old.runId);
    await updateThread(app, old.thread.id, { settings: { lark: { chats: [chatId], draft: true } } });
    await setChatSettings(app, "lark", chatId, { context: "chat" });
    const replies: any[] = [];
    setLarkClient({ im: { message: { reply: async (args: any) => {
      replies.push(args);
      return { code: 0, data: { message_id: "om_topic_anchor", thread_id: "omt_command" } };
    } } } });
    try {
      const topic = await receive(app, { userId: "owner", channel: "lark", chatId, isGroup, text: "/topic 分析项目 A 的方案", externalMessageId: "om_request", context: "原聊天历史", openTopic: () => openLarkTopic("om_request") });
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ path: { message_id: "om_request" }, data: { reply_in_thread: true } });
      expect(topic.thread).toMatchObject({ key: `${chatId}#omt_command`, parentId: null, settings: { isolatedTopic: true, lastMessageId: "om_topic_anchor" } });
      expect(topic.thread.settings.lark).toEqual({ chats: [chatId], draft: true });
      expect((await getThread(app, old.thread.id)).status).toBe("active");
      const first = await answer(topic.runId);
      expect(first).toMatchObject({ msgs: ["分析项目 A 的方案"], cold: true });
      expect((await threadMessages(app, topic.thread.id)).find((m) => m.role === "user")!.meta.context).toBeUndefined();
      expect(first.session).not.toBe(before.session);
      const follow = await receive(app, { userId: "owner", channel: "lark", chatId, topicId: "omt_command", text: "展开第二点" });
      expect(follow.thread.id).toBe(topic.thread.id);
      expect(await answer(follow.runId)).toMatchObject({ session: first.session, turn: 2 });
      // Persisted routing still wins after the live Agent session has been released.
      await releaseThreadSession(topic.thread.id);
      expect((await resolveThread(app, { userId: "owner", channel: "lark", chatId, topicId: "omt_command" })).thread.id).toBe(topic.thread.id);
      expect((await resolveThread(app, { userId: "owner", channel: "lark", chatId })).thread.id).toBe(old.thread.id);
      const reset = await receive(app, { userId: "owner", channel: "lark", chatId, topicId: "omt_command", text: "/new /status 是什么意思？" });
      expect(reset.thread.settings.isolatedTopic).toBe(true);
      expect(reset.thread.parentId).toBeNull();
      expect(await answer(reset.runId)).toMatchObject({ msgs: ["/status 是什么意思？"], cold: true });
      expect((await resolveThread(app, { userId: "owner", channel: "lark", chatId, topicId: "omt_command" })).thread.id).toBe(reset.thread.id);
      const rejected = await receive(app, { userId: "owner", channel: "lark", chatId, isGroup, topicId: "omt_command", text: "/topic 换一个任务", openTopic: () => openLarkTopic("om_inside_topic") });
      expect(rejected.reply).toContain("已经在话题中");
      expect(rejected.runId).toBeNull();
      expect(rejected.thread.id).toBe(reset.thread.id);
      expect((await getThread(app, reset.thread.id)).status).toBe("active");
      expect((await getThread(app, old.thread.id)).status).toBe("active");
      expect(replies).toHaveLength(1);
      const afterRejection = await receive(app, { userId: "owner", channel: "lark", chatId, topicId: "omt_command", text: "继续刚才的任务" });
      expect(afterRejection.thread.id).toBe(reset.thread.id);
      expect((await answer(afterRejection.runId)).turn).toBe(2);
    } finally {
      setLarkClient(null);
    }
  }, 60000);

  it("does not start a task or replace the conversation when /topic cannot open a real topic", async () => {
    const base = { channel: "lark", chatId: "oc_topic_error", isGroup: true };
    const old = await receive(app, { userId: "owner", ...base, text: "/status" });
    const empty = await receive(app, { userId: "owner", ...base, text: "/topic", openTopic: async () => { throw new Error("不应调用"); } });
    expect(empty.reply).toContain("用法");
    const web = await receive(app, { userId: "owner", channel: "web", text: "/topic 测试" });
    expect(web.reply).toContain("飞书");
    expect(web.runId).toBeNull();
    // Even an ordinary topic merged into the main conversation (here by the /mode chat stored before /context) must reject /topic.
    await setChatSettings(app, "lark", base.chatId, { mode: "chat" });
    const existingTopic = await receive(app, { userId: "owner", ...base, topicId: "omt_existing", text: "/topic", openTopic: async () => { throw new Error("不应调用"); } });
    expect(existingTopic.reply).toContain("已经在话题中");
    expect(existingTopic.runId).toBeNull();
    expect(existingTopic.thread.id).toBe(old.thread.id);
    setLarkClient({ im: { message: { reply: async () => ({ code: 0, data: { message_id: "om_no_topic" } }) } } });
    try {
      const failed = await receive(app, { userId: "owner", ...base, text: "/topic 新任务", openTopic: () => openLarkTopic("om_request") });
      expect(failed.reply).toContain("未返回话题 ID");
      expect(failed.runId).toBeNull();
      expect(failed.thread.id).toBe(old.thread.id);
      expect((await getThread(app, old.thread.id)).status).toBe("active");
    } finally {
      setLarkClient(null);
    }
  });

  it("假 ACP 按点名运行，写明越过的规则，下一轮沿用点名的 AI 并接着原 Agent 会话", async () => {
    const profiles = app.config.agents.profiles, deny = app.config.agents.policy.deny;
    app.config.agents.profiles = [...profiles, { ...profiles.find(p => p.id === "fake")!, id: "second" }];
    app.config.agents.policy.deny = [...deny, "backend:second"];
    const send = (text: string) => receive(app, { userId: "owner", conversationId: "ai-command-turn", text });
    try {
      await send("/fake");
      const first = await waitForRun(app, (await send("/second 帮我整理")).runId!);
      expect(first.error).toBeNull();
      expect(first.ai?.profile).toBe("second");
      expect(await runEvents(app, first.id)).toContainEqual(expect.objectContaining({
        type: "status", data: { text: "本人点名，越过了「全局规则 不用 backend:second」" },
      }));
      const next = await waitForRun(app, (await send("接着整理")).runId!);
      expect(next.error).toBeNull();
      expect(next.ai?.profile).toBe("second");
      expect((await runEvents(app, next.id)).some(e => /继续会话中/.test(String((e.data as { text?: string }).text)))).toBe(true);
    } finally {
      app.config.agents.profiles = profiles;
      app.config.agents.policy.deny = deny;
    }
  }, 30000);

  it("answers with an agent spec, delegates to it and delivers back to the thread", async () => {
    await saveSkill(app, { name: "weekly-report", description: "写周报时用", body: "1. 列出本周完成的事\n2. 下周计划" }, "user");
    saveAgentSpec(app, { name: "reporter", description: "写周报的 Agent", prompt: "你负责写周报。", skills: ["weekly-report"] }, "user");
    expect(await skillIndex(app, ["weekly-report"])).toMatch(/weekly-report：写周报时用/);
    const sent: string[] = [];
    registerThreadSender("test", async (_t, md) => void sent.push(md));
    const as = await receive(app, { userId: "owner", channel: "test", chatId: "room", text: "/as reporter" });
    expect(as.reply).toMatch(/改由 reporter 回答/);
    const r = await answer((await receive(app, { userId: "owner", channel: "test", chatId: "room", text: "写本周周报" })).runId);
    expect(r.role).toBe("写周报的 Agent");
    const once = await receive(app, { userId: "owner", channel: "test", chatId: "room", text: "/as reporter 只写标题" });
    expect(once.reply).toMatch(/已交给 reporter/);
    const runId = /（(r[0-9a-z]+)）/.exec(once.reply!)![1];
    await waitForRun(app, runId);
    expect(sent.some((m) => m.includes("reporter") && m.includes("只写标题"))).toBe(true);
    expect(await deliverToThread(app, as.thread.id, "后来的结果")).toBe(true);
  }, 60000);
});
