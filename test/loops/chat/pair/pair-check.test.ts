import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { checkSettings, pairForRun, pairSettings, stopPair } from "../../../../src/loops/chat/pair/pair-scout.ts";
import { receive, registerThreadSender } from "../../../../src/kernel/agent/session/inbox.ts";
import { ask } from "../../../../src/kernel/agent/jobs.ts";
import { waitForRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages, createThread, type ThreadMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { pairChecks } from "../../../../src/loops/chat/pair/pair-checks.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { boot } from "../../../../src/main.ts";
import { testApp, readyHome } from "../../../helpers.ts";
import { createUser, addMember } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { recordLarkSent } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { all, one } from "../../../../src/core/db.ts";

it("checks disabled have no queries, promises, timers or runs", async () => {
  const app = await testApp();
  const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const msgs = [{ role: "user", text: "项目 A 的退款多久？", meta: {} }] as ThreadMessage[];
  const prepare = vi.spyOn(app.db, "prepare"); vi.useFakeTimers();
  const count = vi.getTimerCount();
  for (let i = 0; i < 1000; i++) {
    expect(checkSettings(app, t, "ask", {}, msgs, "owner")).toBeNull();
    expect(pairSettings(app, t, "ask", {}, msgs, "owner")).toBeNull();
    expect(await stopPair(app, t.id)).toBe(false);
  }
  expect(prepare).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(count);
  vi.useRealTimers(); prepare.mockRestore(); app.db.close();
});
it("check gate filters kind, sender, channel and member independently", async () => {
  const app = await testApp(), t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  t.settings.pairing = { check: { enabled: true } };
  const msgs = [{ role: "user", text: "项目 A 的退款多久？", meta: {} }] as ThreadMessage[];
  const choose = (kind = "ask", input = {}, messages = msgs, user = "owner") => checkSettings(app, t, kind, input, messages, user);
  expect(choose()).not.toBeNull();
  for (const kind of ["front", "guest", "agent", "pair-check", "pair-followup"]) expect(choose(kind)).toBeNull();
  for (const key of ["wake", "coordinate", "handoff", "mention", "fromAsk"]) expect(choose("ask", { [key]: {} })).toBeNull();
  for (const meta of [{ asker: "小王" }, { speaker: "小王" }]) expect(choose("ask", {}, [{ ...msgs[0], meta }])).toBeNull();
  expect(choose("ask", {}, msgs, "member")).toBeNull(); app.config.pairing.check.members = true;
  expect(choose("ask", {}, msgs, "member")).not.toBeNull();
  t.channel = "lark"; t.settings.group = true; expect(choose()).toBeNull();
  app.config.pairing.check.channels.push("lark-group"); expect(choose()).not.toBeNull();
  t.channel = "telegram"; expect(choose()).toBeNull(); app.db.close();
});

describe("check after generation through fake ACP and MCP", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-check-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home } }] },
    sessions: { mergeMs: 0, liveMinutes: 5 }, pairing: { check: { enabled: true } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const threads: string[] = [];
  afterEach(async () => {
    for (const id of threads.splice(0)) await stopPair(app, id);
    Object.assign(app.config.pairing.check, { enabled: true, deliver: "followup", holdSeconds: 45, budgetSeconds: 45, minAnswerChars: 80 });
    Object.assign(app.config.pairing.scout, { enabled: false, deliver: "followup", holdSeconds: 30, budgetSeconds: 60 });
  });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const go = (key: string, part = "check") => writeFileSync(join(home, `${key}.${part}.go`), "");
  const ready = (key: string, part = "check") => vi.waitFor(() => expect(existsSync(join(home, `${key}.${part}.ready`))).toBe(true), { timeout: 15_000 });
  const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "check-refund", title: "退款规则", text: "项目 A 退款需要七天。" });
  const begin = async (key: string, suffix = "", long = true) => {
    const r = await ask(app, { userId: "owner", text: `项目 A 退款要多久？ @pair ${key} @ref src:${source.id} ${long ? "@long" : ""} ${suffix}` });
    threads.push(r.conversationId); return r;
  };
  const children = async (id: string, kind = "pair-check") => await all<{ id: string; status: string; output: string }>(app.db, "select id,status,output from runs where parent_id=? and kind=?", id, kind);
  const settled = (id: string) => vi.waitFor(() => expect(pairForRun(app, id)).toBeUndefined(), { timeout: 15_000 });
  const messages = async (id: string) => (await conversationMessages(app, id)).filter(m => m.role === "assistant");

  it.each(["short", "quiet", "disabled"])("skips the check for %s answers", async mode => {
    if (mode === "disabled") app.config.pairing.check.enabled = false;
    const r = await begin(`skip-${mode}`, mode === "quiet" ? "@work-gate" : "", mode !== "short");
    if (mode === "quiet") {
      await ready(`skip-${mode}`, "work");
      await setRunOutput(app, r.runId!, { stayQuiet: "这一轮选择不回" });
      go(`skip-${mode}`, "work");
    }
    await waitForRun(app, r.runId!); expect(await children(r.runId!)).toEqual([]);
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
  });
  it.each(["followup", "hold"] as const)("pass in %s creates no revision or extra message", async deliver => {
    app.config.pairing.check.deliver = deliver;
    const key = `pass-${deliver}`, r = await begin(key, "@check-pass");
    await ready(key);
    expect(await messages(r.conversationId)).toHaveLength(deliver === "hold" ? 0 : 1);
    go(key); const work = await waitForRun(app, r.runId!); await settled(r.runId!);
    expect(work.output.answer).toContain("原回答："); expect(await children(r.runId!, "pair-followup")).toEqual([]);
    expect(await messages(r.conversationId)).toHaveLength(1);
    expect(await pairChecks(app, r.runId!)).toHaveLength(5);
    expect(((await messages(r.conversationId))[0].meta as { pairing?: unknown }).pairing).toMatchObject({ checked: true, gaps: 0, must: 0, checkChanged: false });
  });
  it.each(["followup", "hold"] as const)("must in %s revises once on the same session", async deliver => {
    app.config.pairing.check.deliver = deliver;
    const key = `must-${deliver}`, r = await begin(key);
    await ready(key); expect(await messages(r.conversationId)).toHaveLength(deliver === "hold" ? 0 : 1);
    go(key); await waitForRun(app, r.runId!); await settled(r.runId!);
    expect(await children(r.runId!, "pair-followup")).toHaveLength(1);
    expect(await children(r.runId!)).toHaveLength(1);
    expect(await messages(r.conversationId)).toHaveLength(deliver === "hold" ? 1 : 2);
    expect((await messages(r.conversationId)).at(-1)!.text).toBe(deliver === "hold" ? "退款需要七天。" : "补充：退款需要七天。");
    expect((await pairChecks(app, r.runId!)).find(g => g.result === "no")).toMatchObject({ state: "delivered", changed: 1 });
    const revisions = readFileSync(join(home, "pair-revisions.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    expect(revisions.find(r => r.key === key).prompt).toContain("对每条 must 说明理由");
    const turns = readFileSync(join(home, "pair-turns.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s))
      .filter(t => t.key === key && !t.scout && !t.check);
    expect(turns).toHaveLength(2);
    expect(turns[0].sessionId).toBe(turns[1].sessionId);
    expect(turns[0].pid).toBe(turns[1].pid);
  });
  it("minor is recorded without a revision", async () => {
    const r = await begin("minor", "@check-minor"); await ready("minor"); go("minor");
    await waitForRun(app, r.runId!); await settled(r.runId!);
    expect(await children(r.runId!, "pair-followup")).toEqual([]); expect(await messages(r.conversationId)).toHaveLength(1);
    expect((await pairChecks(app, r.runId!)).find(g => g.result === "no")).toMatchObject({ severity: "minor", state: "dropped", changed: null });
  });
  it("waits for the original Feishu receipt before sending a check supplement", async () => {
    const r = await ask(app, { userId: "owner", channel: "lark", text: `项目 A 退款要多久 @pair check-receipt @long` });
    threads.push(r.conversationId);
    await waitForRun(app, r.runId!); await ready("check-receipt"); go("check-receipt");
    await waitForRun(app, (await children(r.runId!))[0].id);
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
    const send = vi.fn(async (..._args: unknown[]) => {}), remove = registerThreadSender("lark", send);
    try {
      await recordLarkSent(app, { messageId: "check-original", runId: r.runId!, conversationId: r.conversationId, purpose: "answer", bot: "main" });
      await settled(r.runId!); expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toBe("补充：退款需要七天。");
    } finally { remove(); }
  });
  it("member check inherits worker identity and scope and rejects owner-only sources", async () => {
    const member = await createUser(app, { id: "check-member", name: "小林" });
    const space = await createSpace(app, { id: "check-shared", name: "项目 A" }); await addMember(app, space.id, member.id, "reader");
    app.config.pairing.check.members = true;
    const r = await ask(app, { userId: member.id, spaceId: space.id, text: `项目 A 退款要多久 @pair check-member @long @ref src:${source.id} @check-pass` });
    threads.push(r.conversationId);
    await waitForRun(app, r.runId!); await ready("check-member");
    const checker = (await children(r.runId!))[0];
    expect(await one(app.db, "select user_id,scope from runs where id=?", checker.id))
      .toEqual(await one(app.db, "select user_id,scope from runs where id=?", r.runId!));
    const calls = readFileSync(join(home, "pair-tools.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    expect(calls.find(c => c.key === "check-member" && c.check && c.name === "read_source").result.isError).toBe(true);
    go("check-member"); await settled(r.runId!); app.config.pairing.check.members = false;
  });
  it.each(["@quiet", "@same"])("declining the gaps retains the original and records no change (%s)", async suffix => {
    app.config.pairing.check.deliver = "hold";
    const key = suffix === "@quiet" ? "decline" : "same", r = await begin(key, suffix);
    await ready(key); go(key); const work = await waitForRun(app, r.runId!);
    expect(work.output.answer).toContain("原回答："); expect(await messages(r.conversationId)).toHaveLength(1);
    expect((await pairChecks(app, r.runId!)).find(g => g.result === "no")).toMatchObject({ changed: 0 });
  });
  it.each(["followup", "hold"] as const)("scout and checker merge into one %s revision", async deliver => {
    app.config.pairing.scout.enabled = true; app.config.pairing.check.deliver = deliver;
    const key = `both-${deliver}`, r = await begin(key);
    await ready(key, "scout"); await ready(key);
    go(key); await waitForRun(app, (await children(r.runId!))[0].id);
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
    go(key, "scout"); await waitForRun(app, r.runId!); await settled(r.runId!);
    expect(await children(r.runId!, "pair-followup")).toHaveLength(1);
    const revisions = readFileSync(join(home, "pair-revisions.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    const prompt = revisions.find(r => r.key === key).prompt;
    expect(prompt).toContain("这条规则限定退款需要七天"); expect(prompt).toContain("清单 2 [must]");
  });
  it.each(["check", "revision"])("hold deadline during %s retains the original", async stage => {
    app.config.pairing.check.deliver = "hold";
    app.config.pairing.check.holdSeconds = stage === "check" ? 0.1 : 8;
    const key = `deadline-${stage}`, r = await begin(key, stage === "revision" ? "@revision-gate" : "");
    if (stage === "revision") { await ready(key); go(key); await ready(key, "revision"); }
    const work = await waitForRun(app, r.runId!);
    expect(work.output.answer).toContain("原回答："); expect(await messages(r.conversationId)).toHaveLength(1);
    expect(work.output.pairing).toMatchObject({ checkChanged: false }); go(key); go(key, "revision");
  });
  it("hold uses the longer bound once when both are enabled", async () => {
    Object.assign(app.config.pairing.scout, { enabled: true, deliver: "hold", holdSeconds: 0.1 });
    Object.assign(app.config.pairing.check, { deliver: "hold", holdSeconds: 0.2 });
    const r = await begin("joint-deadline"); const work = await waitForRun(app, r.runId!);
    expect(work.output.answer).toContain("原回答：");
    const meta = work.output.pairing as { holdMs: number; checkHoldMs: number };
    expect(meta.holdMs).toBe(meta.checkHoldMs); expect(meta.holdMs).toBeLessThan(500);
  });
  it("check failure sends the original", async () => {
    app.config.pairing.check.deliver = "hold";
    const r = await begin("failed", "@check-fail"); await ready("failed"); go("failed");
    expect((await waitForRun(app, r.runId!)).output.answer).toContain("原回答：");
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
    expect((await waitForRun(app, (await children(r.runId!))[0].id)).status).toBe("failed");
  });
  it("stop cancels a check after the original answer", async () => {
    const r = await begin("stop-check"); await waitForRun(app, r.runId!); await ready("stop-check");
    await receive(app, { userId: "owner", conversationId: r.conversationId, text: "/stop", channel: "web" });
    expect((await waitForRun(app, (await children(r.runId!))[0].id)).status).toBe("cancelled");
    expect(await children(r.runId!, "pair-followup")).toEqual([]);
  });
  it("a new question stops the old check", async () => {
    const r = await begin("old-check"); await waitForRun(app, r.runId!); await ready("old-check");
    const next = await ask(app, { userId: "owner", conversationId: r.conversationId, text: "继续查账单 @pair new-check @long @check-pass" });
    await waitForRun(app, next.runId!); await ready("new-check"); go("new-check");
    expect((await waitForRun(app, (await children(r.runId!))[0].id)).status).toBe("cancelled"); await settled(next.runId!);
  });
});
