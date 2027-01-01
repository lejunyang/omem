import { seqEach } from "../../../../src/core/seq.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { configSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { persistChatMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { memoriesFor, routeWatchedMessages, seedContext } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { addMessage, createThread, findThread, setChatSettings, threadMessages, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { coldContext, watchedNote } from "../../../../src/kernel/agent/session/sessions.ts";
import { recallForTurn } from "../../../../src/kernel/agent/session/recall.ts";
import type { PreparedRun } from "../../../../src/kernel/agent/run/runner.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { __testHandlers, cancelRun, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { injectSteering, takeSteering } from "../../../../src/loops/chat/steer.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { noteMeetingRun } from "../../../../src/loops/intake/listen-meetings.ts";
import { problemsDue, problemsOf, trackProblem } from "../../../../src/loops/intake/listen-problems.ts";
import { noteInContext, saveContext } from "../../../../src/loops/intake/listen.ts";
import { runActions } from "../../../../src/loops/rules/actions.ts";
import { pollFastRules } from "../../../../src/loops/rules/fast.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { fireAfterWait } from "../../../../src/loops/rules/engine.ts";
import { setDiscussionForTests } from "../../../../src/loops/rules/context.ts";
import type { RuleAction, RuleEvent } from "../../../../src/loops/rules/types.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { embedPending, embedPendingRows, embedQuery, embeddingHealth, resetEmbedder } from "../../../../src/context/search/vectors/embeddings.ts";
import { encodeBatch } from "../../../../src/context/search/vectors/embedding-provider.ts";
import { modelChange, replaceIndex, vectorCounts } from "../../../../src/context/search/vectors/embedding-index.ts";
import { embedders, registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema, loadPlugins, trustPlugin, untrustPlugin, getPlugin, describePlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { trustState, setTrust } from "../../../../src/kernel/modules/plugins/trust.ts";
import { all, run } from "../../../../src/core/db.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { await seqEach(cleanup.splice(0).reverse(), async f => await f()); resetEmbedder(); });

async function fixture() {
  const app = await testApp();
  cleanup.push(() => app.db.close());
  resetEmbedder();
  await createSpace(app, { id: "allowed", name: "项目 A", kind: "project" });
  for (const spaceId of ["personal", "allowed"]) {
    await upsertSource(app, { spaceId, kind: "note", uri: spaceId, title: spaceId, text: spaceId + "材料" });
    await remember(app, { spaceId, kind: "fact", content: spaceId + "资料每周更新。" });
  }
  app.config.embeddings = configSchema.shape.embeddings.parse({ provider: "plugin:vector:small", timeoutMs: 300, batch: 2 });
  return app;
}

it("进程内向量遵守批量、字符和空间范围；模型改变先暂停通知，确认后重建", async () => {
  const app = await fixture();
  const undo: (() => void)[] = [];
  cleanup.push(() => undo.reverse().forEach(f => f()));
  const api = registerProcessHooks(manifestSchema.parse({ id: "vector", name: "向量", spaces: [{ id: "allowed", name: "项目 A" }], permissions: { embedder: true } }), undo);
  const embed = vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([3, 4])));
  const def = { id: "small", name: "示例向量", model: "first", dimensions: 2, maxBatch: 1, maxChars: 6, embed };
  api.embedder(def);
  expect(await embedPending(app)).toBe(1);
  expect(await embedPendingRows(app)).toBe(1);
  expect(embed.mock.calls.flatMap(c => c[0]).every(t => t.length <= 6 && !t.includes("personal"))).toBe(true);
  expect(await all(app.db, "select id from chunks where space_id='personal' and embedding is not null")).toHaveLength(0);
  expect(await all(app.db, "select id from search_rows where space_id='personal' and embedding is not null")).toHaveLength(0);
  expect(await embedQuery(app, "外部空间的问题", "query", ["personal"])).toBeNull();
  expect(await embedQuery(app, "问题", "query", ["allowed"])).toEqual(new Float32Array([0.6, 0.8]));
  const count = embed.mock.calls.length;
  def.model = "second";
  expect(await embedPending(app)).toBe(0);
  expect(await embedQuery(app, "问题")).toBeNull();
  expect(embed).toHaveBeenCalledTimes(count);
  expect(embeddingHealth(app).lastError).toContain("已变化");
  expect(await all(app.db, "select id from notifications where title='插件向量已暂停'")).toHaveLength(1);
  const change = (await modelChange(app, app.config))!;
  expect(change).toMatchObject({ clear: 2, rebuild: 2 });
  await replaceIndex(app, change.to);
  expect((await vectorCounts(app)).clear).toBe(0);
  expect(await embedPending(app)).toBe(1);
});

it("停用插件可调整批量和超时，未注册的提供者不能选用，恢复后沿用旧索引", async () => {
  const app = await fixture();
  const manifest = manifestSchema.parse({ id: "vector", name: "向量", permissions: { embedder: true } });
  const undo: (() => void)[] = [];
  const unload = () => undo.splice(0).reverse().forEach(stop => stop());
  cleanup.push(unload);
  const sent: number[] = [];
  const def = { id: "small", name: "示例", model: "first", dimensions: 2, async embed(texts: string[]) { sent.push(texts.length); return texts.map(() => [1, 0]); } };
  registerProcessHooks(manifest, undo).embedder(def);
  expect(await embedPending(app)).toBe(2);
  expect(sent).toEqual([2]);
  unload();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const state = async () => (await server.inject("/api/search/providers")).json().embeddings;
    const save = (embeddings: object) => server.inject({ method: "PUT", url: "/api/settings", payload: { embeddings } });
    expect(await state()).toMatchObject({ state: "unavailable", model: null });
    expect((await save({ batch: 1, timeoutMs: 600 })).statusCode).toBe(200);
    expect(app.config.embeddings).toMatchObject({ provider: "plugin:vector:small", batch: 1, timeoutMs: 600 });
    const missing = await save({ provider: "plugin:vector:other" });
    expect(missing.statusCode).toBe(400);
    expect(missing.body).toContain("不可用");
    expect((await vectorCounts(app)).clear).toBe(2);
    registerProcessHooks(manifest, undo).embedder(def);
    expect(await embedPendingRows(app)).toBe(2);
    expect(sent).toEqual([2, 1, 1]);
    expect(await state()).toMatchObject({ model: "first", lastError: null });
    expect(await modelChange(app, app.config)).toBeNull();
    expect(await all(app.db, "select id from notifications where title='插件向量已暂停'")).toHaveLength(0);
    registerProcessHooks(manifest, undo).embedder({ ...def, id: "other", model: "second" });
    const preview = await save({ provider: "plugin:vector:other" });
    expect(preview.statusCode).toBe(409);
    expect(preview.json().clear).toBe(4);
  } finally {
    await server.close();
  }
});

function personalEmbedder() {
  const undo: (() => void)[] = [];
  cleanup.push(() => undo.reverse().forEach(stop => stop()));
  const api = registerProcessHooks(manifestSchema.parse({ id: "vector", name: "向量", spaces: [{ id: "personal", name: "个人" }], permissions: { embedder: true } }), undo);
  const embed = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
  api.embedder({ id: "small", name: "示例", model: "first", dimensions: 2, embed });
  return embed;
}

it("对话前找相关的东西：只授权了部分空间的插件只拿到这条消息，没有限制的连前文一起", async () => {
  const app = await fixture(), undo: (() => void)[] = [], embed = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
  cleanup.push(() => undo.reverse().forEach(stop => stop()), () => closeReadProcess(app));
  const thread = await createThread(app, { spaceId: "personal", channel: "web", title: "项目 A 上线", userId: "owner" });
  await addMessage(app, thread.id, "user", "谁在管发布");
  await addMessage(app, thread.id, "assistant", "小王在管");
  const prep = { tools: new Set(["read_source", "read_page"]), recall: { sourceSpace: "personal", spaces: null, agent: null, own: "assistant", userId: "owner" }, profile: { id: "p" }, contextBase: { readable: null }, lessonIds: [] } as unknown as PreparedRun;
  const asked = async (spaces: { id: string; name: string }[], said: string) => {
    const message = await addMessage(app, thread.id, "user", said);
    undo.splice(0).reverse().forEach(stop => stop());
    registerProcessHooks(manifestSchema.parse({ id: "vector", name: "向量", spaces, permissions: { embedder: true } }), undo).embedder({ id: "small", name: "示例", model: "first", dimensions: 2, embed });
    resetEmbedder();
    embed.mockClear();
    const turn = await createRun(app, { kind: "ask", title: "问发布", spaceId: "personal", userId: "owner" });
    await recallForTurn(app, turn.id, thread.id, prep, { said, continuing: false, thread, messages: await threadMessages(app, thread.id, { limit: 1 }), context: { conversationId: thread.id, candidates: [] } });
    await run(app.db, "delete from messages where id = ?", message);
    return embed.mock.calls.flatMap(([texts]) => texts);
  };
  const some = [{ id: "personal", name: "个人" }];
  expect(await asked(some, "发布到哪一步了")).toEqual(["发布到哪一步了"]);
  expect(await asked([], "发布到哪一步了")).toEqual(["发布到哪一步了\n项目 A 上线\n谁在管发布\n小王在管"]);
  // Nothing in it to look up: what stands around it is, but not where that may not go.
  expect(await asked(some, "现在什么情况")).toEqual([]);
  expect(await asked([], "现在什么情况")).toEqual(["项目 A 上线\n谁在管发布\n小王在管"]);
});

async function watchSearchFixture() {
  const app = await fixture();
  const embed = personalEmbedder();
  cleanup.push(() => closeReadProcess(app));
  app.config.rerank.enabled = false;
  const query = "refundWindow";
  await upsertSource(app, { spaceId: "personal", kind: "code", uri: "refund.ts", title: "退款",
    text: "export function refundWindow() { return 7; }" });
  const watch = await saveContext(app, { userId: "owner", kind: "place", name: "个人关注", spaceId: "personal", chats: ["personal-group"], knobs: { depth: "investigate" } });
  const conversationId = watch.conversationId!;
  async function search(runId: string, space?: string) {
    // The vectors of the last questions are kept: what is watched here is whether this search may ask for one.
    resetEmbedder();
    const ctx = { userId: "owner", app, runId, spaceId: "personal", actor: "agent" as const, spaces: ["personal"], tools: new Set(["search"]) };
    const found = await callTool(ctx, "search", { query, space });
    expect(found.isError).toBe(false);
    expect(found.text).toContain("全文");
    expect(found.text).toContain("符号");
  }
  return { app, embed, query, watch, conversationId, search };
}

it.each(["规则转入项目消息", "补充消息来源不明", "沿用上轮项目原话", "全部来自个人空间"])("关注助手主动搜索：%s", async mode => {
  const { app, embed, query, watch, conversationId, search } = await watchSearchFixture();
  if (mode === "沿用上轮项目原话") {
    const prior = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "项目成员", text: query, meta: { sourceSpaces: ["allowed"] } });
    await run(app.db, "update runs set status='done' where id=?", prior.runId);
  }
  const first = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员",
    text: mode === "全部来自个人空间" ? query : "跟进退款问题", meta: { sourceSpaces: ["personal"] } });
  const runId = first.runId!;
  if (mode === "规则转入项目消息") {
    const rule = await saveRule(app, { name: "跟进项目", description: "把项目群问题交给关注", judge: "code",
      conditions: { field: "chat.id", op: "equals", value: "project-group" }, actions: [{ type: "context", context: watch.id }] });
    const [result] = await runActions(app, rule, { key: "lark:project-message", kind: "message", via: "capture",
      at: new Date().toISOString(), sourceSpaces: ["allowed"], chat: { id: "project-group", name: "项目群", kind: "group" },
      message: { id: "project-message", text: query, type: "text", mentionsOwner: false, mentionsBot: false } }, "");
    expect(result).toMatchObject({ ok: true, runId });
  } else if (mode === "补充消息来源不明") {
    await run(app.db, "update runs set status='running' where id=?", runId);
    await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: query, externalMessageId: "legacy-message" });
    expect(await takeSteering(app, runId)).toContain(query);
  }
  expect((await threadMessages(app, conversationId)).some(message => message.text.includes(query))).toBe(true);
  for (const space of [undefined, "personal"]) await search(runId, space);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "全部来自个人空间" ? [[query], [query]] : []);
});

it.each(["个人材料", "项目材料", "混合更新", "旧问题", "未知消息"])("定时回查和后续搜索按问题材料授权：%s", async mode => {
  const { app, embed, query, watch, search } = await watchSearchFixture();
  let conversationId = watch.conversationId!;
  const message = (text: string, meta: Record<string, unknown>) =>
    receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text, meta });
  const done = async (id: string) => await run(app.db, "update runs set status='done' where id=?", id);
  const personal = { sourceSpaces: ["personal"] };
  const firstMeta = mode === "未知消息" ? {} : mode === "混合更新" || mode === "项目材料" ? { sourceSpaces: ["allowed"] } : personal;
  const first = await message(query, firstMeta);
  await search(first.runId!);
  expect(embed.mock.calls).toHaveLength(firstMeta === personal ? 1 : 0);
  embed.mockClear();

  const title = "核对退款时限", known = "已找到 " + query;
  await trackProblem(app, first.runId!, { title, state: "open", known, done_when: "核对完时限", recheck_after: "10m" });
  await done(first.runId!);
  if (mode === "混合更新" || mode === "旧问题") {
    if (mode === "旧问题") await run(app.db, "update listen_problems set source_spaces=null where context_id=?", watch.id);
    // Same problem, clean conversation: the latest run alone only accounts for the owner's update.
    await run(app.db, "update listen_contexts set conversation_id=null where id=?", watch.id);
    conversationId = (await saveContext(app, { kind: watch.kind, id: watch.id })).conversationId!;
    const update = await message("继续查", personal);
    await trackProblem(app, update.runId!, { title, state: "open", recheck_after: "10m" });
    await done(update.runId!);
  }
  const [problem] = await problemsOf(app, watch.id);
  expect(problem.known).toBe(known);
  const expected = mode === "旧问题" || mode === "未知消息" ? null : mode === "个人材料" ? ["personal"] : ["allowed", "personal"];
  expect(problem.sourceSpaces?.slice().sort() ?? null).toEqual(expected);
  expect(await problemsDue(app, problem.recheckAt!)).toBe(1);
  const check = (await threadMessages(app, conversationId)).at(-1)!;
  expect(check.meta).toMatchObject({ recheck: problem.id, sourceSpaces: problem.sourceSpaces });
  expect(check.text).toContain(known);
  const [{ run_id: checkRun }] = await all<{ run_id: string }>(app.db, "select run_id from messages where id=?", check.id);
  await search(checkRun);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "个人材料" ? [[query]] : []);
  await done(checkRun);
  embed.mockClear();
  const next = await message("继续核对", personal);
  await search(next.runId!);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "个人材料" ? [[query]] : []);
});

it.each(["read_source", "read_conversation"])("个人关注用 %s 读取另一关注的项目原话，当轮和定时回查均只走全文与符号", async tool => {
  const { app, embed, query, watch, conversationId, search } = await watchSearchFixture();
  const other = await saveContext(app, { userId: "owner", kind: "place", name: "另一条个人关注", spaceId: "personal", chats: ["other-group"] });
  const externalId = "project-message";
  // The single-message read relies on the queued origin. The conversation read also needs the later archive.
  const queued = tool === "read_source" ? "allowed" : "personal";
  const id = await addMessage(app, other.conversationId!, "user", query, null, { sourceSpaces: [queued], externalId });
  if (tool === "read_conversation") await persistChatMessages(app, { chatId: "project-group", name: "项目群", spaceId: "allowed",
    messages: [{ message_id: externalId, create_time: String(Date.now()), msg_type: "text", content: { text: query } }] });

  const current = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: "查另一条关注提到的函数", meta: { sourceSpaces: ["personal"] } });
  const ctx = { userId: "owner", app, runId: current.runId!, spaceId: "personal", actor: "agent" as const, spaces: ["personal"], tools: new Set([tool]) };
  const read = await callTool(ctx, tool, tool === "read_source" ? { source: "msg:" + id } : { conversation: other.conversationId });
  expect(read.isError).toBe(false);
  expect(read.text).toContain(query);
  await search(ctx.runId);
  expect(embed).not.toHaveBeenCalled();

  await trackProblem(app, ctx.runId, { title: "核对退款时限", state: "open", known: query, done_when: "核对完成", recheck_after: "10m" });
  await run(app.db, "update runs set status='done' where id=?", ctx.runId);
  const [problem] = await problemsOf(app, watch.id);
  expect(problem.sourceSpaces?.slice().sort()).toEqual(["allowed", "personal"]);
  expect(await problemsDue(app, problem.recheckAt!)).toBe(1);
  const check = (await threadMessages(app, conversationId)).at(-1)!;
  expect(check.text).toContain(query);
  expect(check.meta).toMatchObject({ recheck: problem.id, sourceSpaces: problem.sourceSpaces });
  const [{ run_id }] = await all<{ run_id: string }>(app.db, "select run_id from messages where id=?", check.id);
  await search(run_id);
  expect(embed).not.toHaveBeenCalled();
});

it.each(["个人消息", "来源不明的消息", "来源不明的摘要"])("显式读取另一关注时只登记返回页中的材料：%s", async mode => {
  const { app, embed, query, conversationId, search } = await watchSearchFixture();
  const other = await saveContext(app, { userId: "owner", kind: "place", name: "另一条个人关注", spaceId: "personal", chats: ["other-group"] });
  const earlier = await addMessage(app, other.conversationId!, "user", "之前的项目材料", null, { sourceSpaces: ["allowed"] });
  await run(app.db, "update messages set created_at=? where id=?", "2026-01-01T00:00:00.000Z", earlier);
  await addMessage(app, other.conversationId!, "user", query, null, mode === "来源不明的消息" ? {} : { sourceSpaces: ["personal"] });
  if (mode === "来源不明的摘要") await updateThread(app, other.conversationId!, { summary: "旧会话摘要" });
  const current = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: "只查最新消息", meta: { sourceSpaces: ["personal"] } });
  const ctx = { userId: "owner", app, runId: current.runId!, spaceId: "personal", actor: "agent" as const, spaces: ["personal"], tools: new Set(["read_conversation"]) };
  const read = await callTool(ctx, "read_conversation", { conversation: other.conversationId, limit: 1 });
  expect(read.text).toContain(query);
  expect(read.text).not.toContain("之前的项目材料");
  await search(ctx.runId);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "个人消息" ? [[query]] : []);
});

it("新会话带入旧问题正文后，主动搜索沿用问题来源", async () => {
  const { app, watch, embed, query, search, conversationId } = await watchSearchFixture();
  const first = await receive(app, { userId: "owner", channel: "listen", conversationId, text: query, speaker: "成员", meta: { sourceSpaces: ["allowed"] } });
  await trackProblem(app, first.runId!, { title: "核对时限", state: "open", known: query, done_when: "核对完成" });
  await run(app.db, "update listen_contexts set conversation_id=null where id=?", watch.id);
  const fresh = (await findThread(app, (await saveContext(app, { kind: watch.kind, id: watch.id })).conversationId!))!;
  const next = await receive(app, { userId: "owner", channel: "listen", conversationId: fresh.id, text: "看看进展", speaker: "成员", meta: { sourceSpaces: ["personal"] } });
  expect(await watchedNote(app, next.thread, await threadMessages(app, fresh.id))).toContain("已查清：" + query);
  embed.mockClear();
  await search(next.runId!);
  expect(embed).not.toHaveBeenCalled();
});

it("本人从网页写给个人关注的话保留来源，后续个人搜索可以使用插件", async () => {
  const { app, embed, query, conversationId, search } = await watchSearchFixture();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const response = await server.inject({ method: "POST", url: "/api/ask", payload: { conversationId, text: query, space: "allowed" } });
    expect(response.statusCode).toBe(200);
    expect((await threadMessages(app, conversationId))[0].meta.sourceSpaces).toEqual(["personal"]);
    await run(app.db, "update runs set status='done' where id=?", response.json().runId);
    const next = await receive(app, { userId: "owner", channel: "listen", conversationId, text: "继续查", speaker: "成员", meta: { sourceSpaces: ["personal"] } });
    await search(next.runId!);
    expect(embed.mock.calls.map(([texts]) => texts)).toEqual([[query]]);
  } finally {
    await server.close();
  }
});

it.each(["仅操作记录", "读取会话", "读取消息", "会议纪要"])("旁听会议后的个人搜索：%s", async mode => {
  const { app, embed, query, conversationId, watch, search } = await watchSearchFixture();
  const log = "（本人让我进会旁听会议「例会」）";
  await noteInContext(app, watch, log);
  if (mode === "会议纪要") await noteMeetingRun(app, { meetingId: "example", contextId: watch.id, topic: "例会", final: true }, "meeting-run", query);
  const next = await receive(app, { userId: "owner", channel: "listen", conversationId, text: "继续查", speaker: "成员", meta: { sourceSpaces: ["personal"] } });
  const messages = await threadMessages(app, conversationId);
  const anchor = messages.find(m => m.id === next.messageId)!;
  expect(await coldContext(app, next.thread, anchor, [], true, "owner")).not.toContain(log);
  if (mode === "读取会话" || mode === "读取消息") {
    const ctx = { userId: "owner", app, runId: next.runId!, spaceId: "personal", actor: "agent" as const, spaces: ["personal"], tools: new Set(["read_conversation", "read_source"]) };
    const result = mode === "读取会话" ? await callTool(ctx, "read_conversation", { conversation: conversationId })
      : await callTool(ctx, "read_source", { source: "msg:" + messages.find(m => m.text === log)!.id });
    expect(result.text).toContain(log);
  }
  await search(next.runId!);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "仅操作记录" ? [[query]] : []);
});

it.each(["项目消息", "个人消息", "来源不明的消息", "旧摘要"])("关注冷启动注入的摘要含%s", async mode => {
  const { app, embed, query, conversationId, search } = await watchSearchFixture();
  const first = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: "继续调查", meta: { sourceSpaces: ["personal"] } });
  const [anchor] = await threadMessages(app, conversationId);
  await run(app.db, "update messages set created_at=? where id=?", "2026-01-01T00:00:00.000Z", anchor.id);
  const summary = "需要核对 " + query;
  if (mode === "旧摘要") {
    await updateThread(app, conversationId, { summary });
  } else {
    const meta = mode === "来源不明的消息" ? {} : { sourceSpaces: [mode === "项目消息" ? "allowed" : "personal"] };
    const messageId = await addMessage(app, conversationId, "user", query, null, meta);
    const reply = "我会核对退款时限。";
    await addMessage(app, conversationId, "assistant", reply, null, { agent: "fake", session: "fresh", replyTo: [messageId] });
    const summarizer = vi.spyOn(await import("../../../../src/kernel/agent/run/runner.ts"), "runRole").mockResolvedValue({
      text: summary, agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" },
    });
    cleanup.push(() => summarizer.mockRestore());
    await import("../../../../src/kernel/agent/jobs.ts");
    const run = await createRun(app, { userId: "owner", kind: "thread-summary", spaceId: "personal", title: "整理关注", input: { threadId: conversationId } });
    await __testHandlers.get("thread-summary")!({ app, run, signal: new AbortController().signal, event() {}, output() {} });
    expect(summarizer.mock.calls[0][1].task).toContain(query);
    expect(summarizer.mock.calls[0][1].task).toContain(reply);
    const origins = (await findThread(app, conversationId))!.settings.summaryOrigins!.spaces;
    if (mode === "来源不明的消息") expect(origins).toBeNull();
    else expect(origins).toEqual(mode === "项目消息" ? ["personal", "allowed"] : ["personal"]);
  }
  const thread = (await findThread(app, conversationId))!;
  const [current] = await threadMessages(app, conversationId);
  expect(await coldContext(app, thread, current, [], true, "owner")).toContain(summary);
  await updateThread(app, conversationId, { summary: "后来生成的摘要" });
  await search(first.runId!);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(mode === "个人消息" ? [[query]] : []);
});

it("关注实时补入在等待确认和并队失败后都按已交付材料授权", async () => {
  const { app, embed, query, conversationId, search } = await watchSearchFixture();
  const first = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: "继续调查", meta: { sourceSpaces: ["personal"] } });
  const runId = first.runId!;
  const [anchor] = await threadMessages(app, conversationId);
  await run(app.db, "update messages set created_at=? where id=?", "2026-01-01T00:00:00.000Z", anchor.id);
  await run(app.db, "update runs set status='running' where id=?", runId);
  const extra = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: query, meta: { sourceSpaces: ["allowed"] } });
  expect(await injectSteering(app, runId, async text => {
    expect(text).toContain(query);
    await cancelRun(app, extra.runId!);
    await search(runId);
    expect(embed).not.toHaveBeenCalled();
    return "injected";
  })).toBe(true);
  expect((await getRun(app, runId)).output?.steered).toBeUndefined();
  await search(runId, "personal");
  expect(embed).not.toHaveBeenCalled();
});

it.each(["personal", "allowed"])("关注的历史背景采用群消息的归档空间 %s", async spaceId => {
  const { app, embed, query, watch, conversationId, search } = await watchSearchFixture();
  const time = String(Date.parse(watch.since) - 3600_000);
  await setChatSettings(app, "lark", "personal-group", { spaceId });
  const archive = await persistChatMessages(app, { chatId: "personal-group", spaceId, name: "示例群", messages: [
    { message_id: "archived-message", create_time: time, msg_type: "text", content: { text: query } },
  ] });
  expect((await getSource(app, archive.id!)).spaceId).toBe(spaceId);
  await setChatSettings(app, "lark", "personal-group", { spaceId: "personal" });
  await seedContext(app, { ...watch, knobs: { ...watch.knobs, backlog: "off" } });
  const [background] = await threadMessages(app, conversationId);
  expect(background.text).toContain(query);
  expect(background.meta).toMatchObject({ externalIds: ["archived-message"], sourceSpaces: [spaceId] });
  const first = await receive(app, { userId: "owner", channel: "listen", conversationId, speaker: "成员", text: "查一下背景中的问题", meta: { sourceSpaces: ["personal"] } });
  await search(first.runId!);
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual(spaceId === "personal" ? [[query]] : []);
});

it("关注可查个人记忆时仍按群消息来源授权，混合批次不外发", async () => {
  const app = await fixture();
  const embed = personalEmbedder();
  await embedPendingRows(app);
  embed.mockClear();
  const watched = (text: string, spaceId: string | null, origins: string[]) =>
    memoriesFor(app, text, { userId: "owner", spaceId }, origins.map(id => ({ meta: { sourceSpaces: [id] } })));
  expect(await watched("项目群的原始消息", "allowed", ["allowed"])).toBe("");
  expect(await watched("两个群的合并消息", null, ["personal", "allowed"])).toBe("");
  expect(embed).not.toHaveBeenCalled();
  expect(await watched("个人空间的一条消息", null, ["personal"])).toContain("personal资料");
  expect(embed).toHaveBeenCalledTimes(1);
});

it.each(["规则转入", "普通关注"])("%s的项目消息入队后改绑个人空间，跟进保留正文且个人向量插件零调用", async (route) => {
  const app = await fixture();
  const embed = personalEmbedder();

  const chatId = "project-group";
  const text = "项目群的跟进材料";
  const id = "project-message";
  const watch = await saveContext(app, { userId: "owner", kind: "place", name: "个人关注", spaceId: "personal", chats: route === "规则转入" ? ["personal-group"] : [chatId] });
  await setChatSettings(app, "lark", chatId, { spaceId: "allowed" });
  const time = String(Date.now());
  const archive = await persistChatMessages(app, { chatId, spaceId: "allowed", name: "项目群", messages: [
    { message_id: id, create_time: time, msg_type: "text", content: { text } },
  ] });
  if (route === "规则转入") {
    const rule = await saveRule(app, { name: "项目提醒", description: "项目消息交给个人关注", judge: "code",
      conditions: { all: [{ field: "chat.id", op: "equals", value: chatId }] },
      actions: [{ type: "context", context: watch.id }] });
    const [result] = await runActions(app, rule, {
      key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "capture",
      chat: { id: chatId, name: "项目群", kind: "group" },
      message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false },
    }, "");
    expect(result.ok).toBe(true);
  } else {
    expect(await routeWatchedMessages(app, chatId, "项目群", [{ id, time, sender: "小王", text }])).toBe(1);
  }
  await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
  expect((await getSource(app, archive.id!)).spaceId).toBe("allowed");
  const thread = (await findThread(app, watch.conversationId!))!;
  const [message] = await threadMessages(app, thread.id);
  expect(message.meta.sourceSpaces).toEqual(["allowed"]);
  expect(message.meta.chatId).toBe(route === "规则转入" ? undefined : chatId);
  expect(await watchedNote(app, thread, [message])).toContain(text);
  expect(embed).not.toHaveBeenCalled();

  // A legacy row has no snapshot. Another may have been enqueued before capture finished.
  for (const meta of [{ sourceChatId: chatId }, { sourceSpaces: ["personal"] }]) {
    await watchedNote(app, thread, [{ ...message, meta: { ...meta, externalId: id } }]);
    expect(embed).not.toHaveBeenCalled();
  }
  const personal = { ...message, text: "个人消息", meta: { sourceSpaces: ["personal"] } };
  const unknown = { ...message, meta: { chatId } };
  await watchedNote(app, thread, [personal, unknown]);
  expect(embed).not.toHaveBeenCalled();
  await watchedNote(app, thread, [personal]);
  expect(embed).toHaveBeenCalledTimes(1);
});

it.each([
  { mode: "延时转入", expected: ["allowed"] },
  { mode: "分页期间改绑", expected: ["allowed"] },
  { mode: "复用关注批次", expected: ["allowed", "personal"] },
  { mode: "后来归档", expected: ["allowed", "personal"] },
  { mode: "接收前已归档", expected: ["allowed"] },
  { mode: "旧事件无来源", expected: [] },
  { mode: "旧事件复用批次", expected: ["personal"] },
])("$mode 时按规则接收消息的来源保护正文", async ({ mode, expected }) => {
  const app = await fixture();
  const embed = personalEmbedder();
  setDiscussionForTests(async () => []);
  cleanup.push(() => setDiscussionForTests(null));
  const chatId = "project-group", id = "waiting-message", text = "项目 A 的交付日期有变";
  const reuse = mode === "复用关注批次" || mode === "旧事件复用批次";
  const watch = await saveContext(app, { userId: "owner", kind: "place", name: "个人关注", spaceId: "personal",
    chats: reuse ? [chatId] : ["personal-group"] });
  await setChatSettings(app, "lark", chatId, { spaceId: "allowed" });
  const rule = await saveRule(app, { name: "延时跟进", description: "稍后跟进项目群消息", enabled: true, judge: "code",
    trigger: { event: "message", fast: true, waitMinutes: 1, once: "event", unless: [] },
    conditions: { field: "chat.id", op: "equals", value: chatId },
    actions: [{ type: "delay", minutes: 1 }, { type: "context", context: watch.id }] });
  const incoming = { message_id: id, chat_id: chatId, chat_name: "项目群", create_time: String(Date.now()),
    msg_type: "text", content: { text }, sender: { id: "member", name: "小王" }, mentions: [{ id: "owner" }] };
  if (mode === "接收前已归档") {
    await persistChatMessages(app, { chatId, spaceId: "allowed", name: "讨论群", messages: [incoming] });
    await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
  }
  let groupPages = 0;
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "owner" } } } };
    if (args.includes("group") && mode === "分页期间改绑") {
      groupPages++;
      if (!args.includes("--page-token")) return { data: { messages: [incoming], has_more: true, page_token: "next" } };
      await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
      return { data: { messages: [incoming], has_more: false } };
    }
    if (args.includes("p2p") && mode === "后来归档") await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
    return { data: { messages: args.includes("group") ? [incoming] : [], has_more: false } };
  });
  cleanup.push(() => setLarkCliForTests(null));
  expect(await pollFastRules(app)).toBe(1);
  if (mode === "分页期间改绑") expect(groupPages).toBe(2);
  const saved = async () => {
    const [row] = await all<{ input: string }>(app.db, "select input from runs where kind='rule-fire' order by rowid desc limit 1");
    return JSON.parse(row.input) as { event: RuleEvent; key: string; actions: RuleAction[] };
  };
  const trigger = await saved();
  expect(trigger.event.sourceSpaces).toEqual(["allowed"]);
  await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
  await fireAfterWait(app, rule.id, trigger.key, trigger.event);
  const delayed = await saved();
  expect(delayed.event.sourceSpaces).toEqual(["allowed"]);
  expect(delayed.actions).toEqual(rule.actions.slice(1));
  if (mode === "旧事件无来源" || mode === "旧事件复用批次") delete delayed.event.sourceSpaces;
  if (mode === "后来归档") await persistChatMessages(app, { chatId, spaceId: "personal", name: "讨论群", messages: [
    { message_id: id, create_time: String(Date.now()), msg_type: "text", content: { text } },
  ] });
  if (reuse) {
    expect(await routeWatchedMessages(app, chatId, "讨论群", [{ id, time: String(Date.now()), sender: "小王", text }])).toBe(1);
  }
  await fireAfterWait(app, rule.id, delayed.key, delayed.event, { actions: delayed.actions });
  const thread = (await findThread(app, watch.conversationId!))!;
  const messages = await threadMessages(app, thread.id);
  expect(messages).toHaveLength(1);
  expect(messages[0].meta.sourceSpaces).toEqual(expected);
  expect(messages[0].meta.rule).toBe(rule.id);
  expect(await watchedNote(app, thread, messages)).toContain(text);
  expect(embed).not.toHaveBeenCalled();
});

it("同一群的归档消息按材料授权，实时消息按入队时的空间授权", async () => {
  const app = await fixture();
  const embed = personalEmbedder();
  const chatId = "project-group";
  const watch = await saveContext(app, { userId: "owner", kind: "place", name: "个人关注", spaceId: "personal", chats: [chatId] });
  const time = String(Date.now());
  await setChatSettings(app, "lark", chatId, { spaceId: "allowed" });
  const archive = await persistChatMessages(app, { chatId, name: "项目群", spaceId: "allowed", messages: [
    { message_id: "archived", create_time: time, msg_type: "text", content: { text: "归档的项目材料" } },
  ] });
  await setChatSettings(app, "lark", chatId, { spaceId: "personal" });
  expect(await routeWatchedMessages(app, chatId, "讨论群", [
    { id: "archived", time, sender: "小王", text: "归档的项目材料" },
    { id: "live", time, sender: "小王", text: "刚收到的个人消息" },
  ])).toBe(2);
  await setChatSettings(app, "lark", chatId, { spaceId: "allowed" });
  expect((await getSource(app, archive.id!)).spaceId).toBe("allowed");
  const thread = (await findThread(app, watch.conversationId!))!;
  const messages = await threadMessages(app, thread.id);
  expect(messages.find(m => m.meta.externalId === "archived")?.meta.sourceSpaces).toEqual(["allowed"]);
  expect(await watchedNote(app, thread, messages)).toContain("归档的项目材料");
  expect(embed).not.toHaveBeenCalled();
  const live = messages.find(m => m.meta.externalId === "live")!;
  expect(live.meta.sourceSpaces).toEqual(["personal"]);
  await watchedNote(app, thread, [live]);
  expect(embed).toHaveBeenCalledTimes(1);
});

it("插件无权限不能注册，链接插件新增向量权限也要重新确认", async () => {
  const app = await fixture();
  const undo: (() => void)[] = [];
  cleanup.push(() => undo.reverse().forEach(f => f()));
  expect(() => registerProcessHooks(manifestSchema.parse({ id: "blocked", name: "示例" }), undo)
    .embedder({ id: "small", name: "示例", model: "m", dimensions: 2, async embed() { return []; } })).toThrow("permissions.embedder");
  const dir = join(app.home, "plugins", "linked");
  mkdirSync(dir, { recursive: true });
  setTrust(app, "linked", dir, "isolated", true);
  expect(trustState(app, "linked", dir, true, undefined, true)).toBe("changed");
});

it("统一调用层分批、限流重试、维度变化整次作废", async () => {
  const embed = vi.fn(async (texts: string[]) => texts.map(() => [3, 4]));
  const e = { id: "plugin:demo", maxBatch: 2, dimensions: 2, embed };
  embed.mockRejectedValueOnce(Object.assign(new Error("限流"), { status: 429 }));
  expect(await encodeBatch(e, ["a", "b", "c"], "passage", 500)).toHaveLength(3);
  expect(embed.mock.calls.map(c => c[0].length)).toEqual([2, 2, 1]);
  embed.mockImplementationOnce(async () => [[3, 4], [3, 4]]).mockImplementationOnce(async () => [[1]]);
  await expect(encodeBatch(e, ["a", "b", "c"], "passage", 500)).rejects.toThrow("维度");
});

it.each([429, 503])("沙箱向量首次返回 %i 时退避重试并写入，权限声明和使用状态可查", async (status) => {
  const app = await fixture();
  const plugin = "vector" + status;
  app.config.embeddings.provider = `plugin:${plugin}:small`;
  const dir = join(app.home, "plugins", plugin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), `id: ${plugin}\nname: 向量\nspaces: [{ id: allowed, name: 项目 A }]\npermissions: { embedder: true }\n`);
  writeFileSync(join(dir, "server.mjs"), `let attempts = 0; export default api => api.embedder({ id: "small", name: "示例", model: "sandbox", dimensions: 2, maxBatch: 1, async embed(texts, kind, signal) { if (++attempts === 1) throw Object.assign(new Error("稍后重试"), { status: ${status} }); if (!signal || !["query", "passage"].includes(kind)) throw Error("参数"); return texts.map(() => new Float32Array([3, 4])); } });`);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  cleanup.push(() => untrustPlugin(app, plugin));
  expect((await trustPlugin(app, plugin)).runMode).toBe("isolated");
  const embed = vi.spyOn(embedders.get(plugin + ":small")!.def, "embed");
  expect(await embedPending(app)).toBe(1);
  expect(embed).toHaveBeenCalledTimes(2);
  expect(await all(app.db, "select id from chunks where space_id='allowed' and embedding is not null")).toHaveLength(1);
  expect(await embedPendingRows(app)).toBe(1);
  expect(await embedQuery(app, "问题")).toEqual(new Float32Array([0.6, 0.8]));
  expect((await describePlugin(getPlugin(plugin))).permissions.embeddingNotice).toContain("外部服务");
});
