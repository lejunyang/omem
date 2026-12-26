import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { pairSettings, stopPair, pairForRun } from "../../../../src/loops/chat/pair/pair-scout.ts";
import { receive, registerThreadSender } from "../../../../src/kernel/agent/session/inbox.ts";
import { ask } from "../../../../src/kernel/agent/jobs.ts";
import { getRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages, createThread, getThread, type ThreadMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { pairNotes } from "../../../../src/loops/chat/pair/pair-notes.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, addMember } from "../../../../src/core/users.ts";
import { recordLarkSent } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { boot } from "../../../../src/main.ts";
import { testApp, readyHome } from "../../../helpers.ts";
import { all, one } from "../../../../src/core/db.ts";

it("keeps the disabled gate synchronous with zero queries, runs or timers", async () => {
  const app = await testApp();
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const prepare = vi.spyOn(app.db, "prepare");
  vi.useFakeTimers();
  const at = Date.now(), timers = vi.getTimerCount();
  const messages = [{ role: "user", text: "项目 A 退款要多久？", meta: {} }] as ThreadMessage[];
  for (let i = 0; i < 1000; i++) {
    expect(pairSettings(app, thread, "ask", {}, messages, "owner")).toBeNull();
    expect(pairForRun(app, "work")).toBeUndefined();
    expect(await stopPair(app, thread.id)).toBe(false);
  }
  expect(prepare).not.toHaveBeenCalled();
  expect(Date.now()).toBe(at);
  expect(vi.getTimerCount()).toBe(timers);
  vi.useRealTimers(); prepare.mockRestore(); app.db.close();
});
it("gates by answer kind, origin, channel, length and member, allowing a conversation override", async () => {
  const app = await testApp();
  const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const msgs = [{ role: "user", text: "项目 A 退款要多久？", meta: {} }] as ThreadMessage[];
  t.settings.pairing = { scout: { enabled: true } };
  const choose = (kind = "ask", input = {}, messages = msgs, userId = "owner") => pairSettings(app, t, kind, input, messages, userId);
  expect(choose()?.enabled).toBe(true);
  for (const kind of ["front", "guest", "agent", "pair-scout", "pair-followup"]) expect(choose(kind)).toBeNull();
  for (const key of ["wake", "coordinate", "handoff", "mention", "fromAsk"]) expect(choose("ask", { [key]: {} })).toBeNull();
  for (const meta of [{ asker: "同事" }, { speaker: "同事" }]) expect(choose("ask", {}, [{ ...msgs[0], meta }])).toBeNull();
  for (const text of ["你好", "/search 项目 A 退款"]) expect(choose("ask", {}, [{ ...msgs[0], text }])).toBeNull();
  expect(choose("ask", {}, msgs, "member")).toBeNull();
  app.config.pairing.scout.members = true;
  expect(choose("ask", {}, msgs, "member")).not.toBeNull();
  t.channel = "lark"; t.settings.group = true;
  expect(choose()).toBeNull();
  app.config.pairing.scout.channels.push("lark-group");
  expect(choose()).not.toBeNull();
  t.settings.pairing.scout!.enabled = false;
  app.config.pairing.scout.enabled = true;
  expect(choose()).toBeNull();
  app.db.close();
});

describe("paired conversation through ACP and MCP", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-pair-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home, FAKE_STEER: "1", FAKE_STEER_LOG: join(home, "steer.jsonl") } }] },
    sessions: { mergeMs: 0, liveMinutes: 5 }, pairing: { scout: { enabled: true } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const threads: string[] = [];
  afterEach(async () => { for (const id of threads.splice(0)) await stopPair(app, id); app.config.pairing.scout.enabled = true; app.config.pairing.scout.deliver = "followup"; app.config.pairing.scout.holdSeconds = 30; });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const go = (key: string, part = "scout") => writeFileSync(join(home, `${key}.${part}.go`), "");
  const ready = (key: string, part = "scout") => vi.waitFor(() => expect(existsSync(join(home, `${key}.${part}.ready`))).toBe(true), { timeout: 15_000 });
  const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "pair-refund", title: "退款规则", text: "项目 A 退款需要七天。" });
  const begin = async (key: string, suffix = "", withNote = true) => {
    const r = await ask(app, { userId: "owner", text: `项目 A 退款要多久？ @pair ${key} ${withNote ? `@ref src:${source.id}` : ""} ${suffix}` });
    threads.push(r.conversationId);
    return r;
  };
  const children = async (id: string, kind = "pair-scout") => await all<{ id: string; status: string; output: string }>(app.db, "select id,status,output from runs where parent_id=? and kind=?", id, kind);
  const settled = async (id: string) => vi.waitFor(() => expect(pairForRun(app, id)).toBeUndefined(), { timeout: 15_000 });
  const messages = async (id: string) => (await conversationMessages(app, id)).filter(m => m.role === "assistant");

  it("answers normally when disabled without creating a scout", async () => {
    app.config.pairing.scout.enabled = false;
    const r = await begin("disabled");
    expect((await waitForRun(app, r.runId!)).output.answer).toBe("原回答：退款需三天。");
    expect(await children(r.runId!)).toEqual([]);
    expect(await messages(r.conversationId)).toHaveLength(1);
  });
  it("delivers a sourced reminder while working through immediate steering", async () => {
    const r = await begin("live", "@work-gate");
    await ready("live", "work"); await ready("live"); go("live");
    await vi.waitFor(async () => expect((await pairNotes(app, r.runId!))[0]?.state).toBe("delivered"), { timeout: 10_000 });
    expect(readFileSync(join(home, "steer.jsonl"), "utf8")).toContain("Pair 查到可能相关的");
    go("live", "work");
    expect((await waitForRun(app, r.runId!)).output.pairing).toMatchObject({ notes: 1, beforeAnswer: 1 });
    await settled(r.runId!);
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
  });
  it.each([false, true])("followup sends the answer first and revises once (quiet=%s)", async quiet => {
    const key = quiet ? "quiet" : "follow";
    const r = await begin(key, quiet ? "@quiet" : "");
    const work = await waitForRun(app, r.runId!);
    expect(work.output.answer).toBe("原回答：退款需三天。");
    expect(await messages(r.conversationId)).toHaveLength(1);
    await ready(key); go(key); await settled(r.runId!);
    expect(await children(r.runId!, "pair-followup")).toHaveLength(1);
    expect(await messages(r.conversationId)).toHaveLength(quiet ? 1 : 2);
    if (!quiet) expect((await messages(r.conversationId))[1].text).toBe("补充：退款需要七天。");
    expect((await pairNotes(app, r.runId!))[0]).toMatchObject({ state: "late", changed: quiet ? 0 : 1 });
    expect(((await messages(r.conversationId))[0].meta as { pairing?: unknown }).pairing).toMatchObject({ notes: 1, beforeAnswer: 0 });
  });
  it("waits for the original Feishu send receipt before queuing a supplement", async () => {
    const r = await ask(app, { userId: "owner", channel: "lark", text: `核对项目 A 的退款 @pair sent @ref src:${source.id}` });
    threads.push(r.conversationId);
    await waitForRun(app, r.runId!); await ready("sent"); go("sent");
    await waitForRun(app, (await children(r.runId!))[0].id);
    expect(await children(r.runId!, "pair-followup")).toHaveLength(0);
    expect(pairForRun(app, r.runId!)).toBeDefined();
    const send = vi.fn(async (..._args: unknown[]) => {});
    const remove = registerThreadSender("lark", send);
    try {
      await recordLarkSent(app, { messageId: "original-answer", runId: r.runId!, conversationId: r.conversationId, purpose: "answer", bot: "main" });
      await settled(r.runId!);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toBe("补充：退款需要七天。");
    } finally { remove(); }
  });
  it("hold waits for the scout and sends only the revised complete answer", async () => {
    app.config.pairing.scout.deliver = "hold";
    const r = await begin("hold");
    await ready("hold");
    expect(await messages(r.conversationId)).toHaveLength(0);
    go("hold");
    const done = await waitForRun(app, r.runId!);
    expect(done.output.answer).toBe("退款需要七天。");
    expect(await messages(r.conversationId)).toHaveLength(1);
    expect(await children(r.runId!, "pair-followup")).toHaveLength(1);
    expect((await pairNotes(app, r.runId!))[0].changed).toBe(1);
  });
  it("hold falls back on its deadline and records one incident", async () => {
    app.config.pairing.scout.deliver = "hold";
    app.config.pairing.scout.holdSeconds = 0.05;
    const r = await begin("timeout");
    const done = await waitForRun(app, r.runId!);
    expect(done.output.answer).toBe("原回答：退款需三天。");
    expect(await one(app.db, "select count(*) n from incidents where run_id=? and code='pair-failed'", r.runId!)).toEqual({ n: 1 });
    go("timeout");
    await waitForRun(app, (await children(r.runId!))[0].id);
  });
  it("hold with no reminders needs no extra round", async () => {
    app.config.pairing.scout.deliver = "hold";
    const r = await begin("empty", "", false);
    await ready("empty"); go("empty");
    expect((await waitForRun(app, r.runId!)).output.answer).toBe("原回答：退款需三天。");
    expect(await children(r.runId!, "pair-followup")).toHaveLength(0);
  });
  it.each(["scout", "revision"])("hold keeps the original answer when %s fails", async stage => {
    app.config.pairing.scout.deliver = "hold";
    const key = `fail-${stage}`;
    const r = await begin(key, `@${stage}-fail`);
    await ready(key); go(key);
    expect((await waitForRun(app, r.runId!)).output.answer).toBe("原回答：退款需三天。");
    expect(await messages(r.conversationId)).toHaveLength(1);
    expect(await one(app.db, "select count(*) n from incidents where run_id=? and code='pair-failed'", r.runId!)).toEqual({ n: 1 });
  });
  it("keeps a member scout on the worker identity and rejects private sources", async () => {
    const member = await createUser(app, { id: "pair-member", name: "小林" });
    const space = await createSpace(app, { id: "pair-shared", name: "项目 A" });
    await addMember(app, space.id, member.id, "reader");
    app.config.pairing.scout.members = true;
    const r = await ask(app, { userId: member.id, spaceId: space.id, text: `核对项目 A 的退款 @pair member @outside src:${source.id}` });
    threads.push(r.conversationId);
    await waitForRun(app, r.runId!); await ready("member");
    const scout = (await children(r.runId!))[0];
    const identity = await one(app.db, "select user_id,scope from runs where id=?", scout.id);
    expect(identity).toEqual(await one(app.db, "select user_id,scope from runs where id=?", r.runId!));
    const calls = readFileSync(join(home, "pair-tools.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s)).filter(c => c.key === "member" && c.scout && ["read_source", "pair_note"].includes(c.name));
    expect(calls).toHaveLength(2);
    expect(calls.every(c => c.result.isError)).toBe(true);
    expect(await pairNotes(app, r.runId!)).toEqual([]);
    go("member"); await settled(r.runId!);
    app.config.pairing.scout.members = false;
  });
  it("stop cancels both a live worker and its scout", async () => {
    const r = await begin("stop-both", "@work-gate");
    await ready("stop-both", "work"); await ready("stop-both");
    await receive(app, { userId: "owner", conversationId: r.conversationId, text: "/stop", channel: "web" });
    expect((await waitForRun(app, r.runId!)).status).toBe("cancelled");
    expect((await waitForRun(app, (await children(r.runId!))[0].id)).status).toBe("cancelled");
    expect(await children(r.runId!, "pair-followup")).toHaveLength(0);
  });
  it("stops an old scout at a new turn and stops a scout after the worker answered", async () => {
    const r = await begin("old"); await waitForRun(app, r.runId!); await ready("old");
    const next = await ask(app, { userId: "owner", conversationId: r.conversationId, text: "继续核对账单 @pair newer" });
    await waitForRun(app, next.runId!); await ready("newer");
    expect((await waitForRun(app, (await children(r.runId!))[0].id)).status).toBe("cancelled");
    const stopped = await receive(app, { userId: "owner", conversationId: r.conversationId, text: "/stop", channel: "web" });
    expect(stopped.reply).toContain("已停止");
    expect((await waitForRun(app, (await children(next.runId!))[0].id)).status).toBe("cancelled");
    expect(await children(next.runId!, "pair-followup")).toHaveLength(0);
  });
});
