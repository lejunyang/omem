import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { watchSettings, pairForRun, stopPair } from "../../../../src/loops/chat/pair/pair-scout.ts";
import { setPairWatchClockForTests, type WatchClock } from "../../../../src/loops/chat/pair/pair-watch.ts";
import { pairLooks } from "../../../../src/loops/chat/pair/pair-looks.ts";
import { noteLiveToolInput } from "../../../../src/loops/chat/live-progress.ts";
import { addRunEvent, getRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { markOutOfQuota, clearOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { createThread, conversationMessages, type ThreadMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { ask } from "../../../../src/kernel/agent/jobs.ts";
import { boot } from "../../../../src/main.ts";
import { testApp, readyHome } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";
import { createUser, updateUser } from "../../../../src/core/users.ts";

function manualClock() {
  let at = Date.now(); const jobs = new Set<{ at: number; fn: () => void }>();
  const clock: WatchClock = { now: () => at, timer(fn, ms) { const job = { at: at + ms, fn }; jobs.add(job); return () => jobs.delete(job); } };
  return { clock, count: () => jobs.size, delays: () => [...jobs].map(job => job.at - at), advance(ms: number) {
    const target = at + ms;
    let callbacksAtSameTime = 0;
    while (jobs.size) {
      const job = [...jobs].sort((a, b) => a.at - b.at)[0];
      if (job.at > target) break;
      callbacksAtSameTime = job.at === at ? callbacksAtSameTime + 1 : 1;
      if (callbacksAtSameTime > 100) throw new Error("定时回调在同一时间反复重排");
      at = job.at; jobs.delete(job); job.fn();
    }
    at = target;
  } };
}
it("manual clock detects callbacks rescheduled at the same time", () => {
  const time = manualClock();
  const spin = () => time.clock.timer(spin, 0);
  spin();
  expect(() => time.advance(0)).toThrow("定时回调在同一时间反复重排");
});
it("watch disabled does not query, create timers or runs", async () => {
  const app = await testApp(), t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const prepare = vi.spyOn(app.db, "prepare"); vi.useFakeTimers(); const count = vi.getTimerCount();
  try {
    const msgs = [{ role: "user", text: "项目 A 退款要多久？", meta: {} }] as ThreadMessage[];
    for (let i = 0; i < 1000; i++) { expect(watchSettings(app, t, "ask", {}, msgs, "owner")).toBeNull(); expect(pairForRun(app, "work")).toBeUndefined(); expect(await stopPair(app, t.id)).toBe(false); }
    expect(prepare).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(count);
  } finally { vi.useRealTimers(); prepare.mockRestore(); app.db.close(); }
}, 60_000);
it("only watches ordinary answers and filters member and channel", async () => {
  const app = await testApp(), t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  t.settings.pairing = { watch: { enabled: true } };
  const msgs = [{ role: "user", text: "项目 A 退款要多久？", meta: {} }] as ThreadMessage[];
  const pick = (kind = "ask", input = {}, user = "owner") => watchSettings(app, t, kind, input, msgs, user);
  try {
    expect(pick()).not.toBeNull();
    for (const kind of ["code", "study-trial", "peer-work", "agent", "pair-watch", "front"]) expect(pick(kind)).toBeNull();
    for (const key of ["wake", "coordinate", "handoff", "fromAsk", "mention", "itemStepApproval"]) expect(pick("ask", { [key]: {} })).toBeNull();
    expect(pick("ask", {}, "member")).toBeNull(); app.config.pairing.watch.members = true; expect(pick("ask", {}, "member")).not.toBeNull();
    t.channel = "lark"; t.settings.group = true; expect(pick()).toBeNull(); app.config.pairing.watch.channels.push("lark-group"); expect(pick()).not.toBeNull();
    t.settings.pairing.watch!.enabled = false; expect(pick()).toBeNull();
  } finally { app.db.close(); }
});

describe("watch live answers with fake ACP and an injected clock", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-watch-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", roles: { "pair-watcher": "fake" }, profiles: [{
    id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
    env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home, FAKE_STEER: "1", FAKE_STEER_LOG: join(home, "steer.jsonl") },
  }] }, sessions: { mergeMs: 0 }, pairing: { watch: { enabled: true } } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  let time = manualClock(); setPairWatchClockForTests(app, time.clock);
  const active: { runId: string; conversationId: string; userId: string }[] = [];
  afterEach(async () => {
    for (const r of active.splice(0)) { await stopPair(app, r.conversationId); await receive(app, { userId: r.userId, conversationId: r.conversationId, text: "/stop", channel: "web" }); await waitForRun(app, r.runId); }
    Object.assign(app.config.pairing.watch, { enabled: true, askOwner: false, members: false, maxLooks: 4, afterMinutes: 5, afterToolCalls: 40, everyMinutes: 5 });
    time = manualClock(); setPairWatchClockForTests(app, time.clock);
  });
  afterAll(async () => { await releaseAll(); await server.close(); }, 60_000);
  const go = (key: string, part: string) => writeFileSync(join(home, `${key}.${part}.go`), "");
  const ready = (key: string, part: string) => vi.waitFor(() => expect(existsSync(join(home, `${key}.${part}.ready`))).toBe(true), { timeout: 15_000 });
  const begin = async (key: string, suffix = "", userId = "owner") => {
    const r = await ask(app, { userId, text: `核对项目 A 的退款 @pair ${key} @work-gate ${suffix}` });
    active.push({ userId, runId: r.runId!, conversationId: r.conversationId }); await ready(key, "work"); return { ...r, runId: r.runId! };
  };
  const children = (id: string) => all<{ id: string; status: string }>(app.db, "select id,status from runs where parent_id=? and kind='pair-watch' order by rowid", id);
  const verdict = (key: string, kind: "ok" | "nudge" | "ask-owner") => writeFileSync(join(home, `${key}.watch-verdict`), JSON.stringify(kind === "ok" ? { verdict: kind, text: "正在打开新的原文，进展正常" } : {
    verdict: kind, text: kind === "nudge" ? "同一退款关键词反复检索" : "这次核对要采用当前规则还是历史规则？",
    suggestion: "打开已命中的退款规则原文，先核对生效时间", basis: "当前检索已有规则命中，尚未读原文",
    ...(kind === "ask-owner" ? { options: [{ label: "当前规则", effect: "按最新生效时间核对" }, { label: "历史规则", effect: "还需要订单日期" }] } : {}),
  }));
  const finishLook = async (key: string, id: string, n: number) => { await ready(key, `watch-${n}`); go(key, `watch-${n}`); const child = (await children(id)).at(-1)!; await waitForRun(app, child.id); await vi.waitFor(async () => expect((await getRun(app, child.id)).status).toBe("done")); };

  it("time threshold starts once, ok makes no intervention and answering clears timers", async () => {
    const r = await begin("time"); time.advance(120_000); expect(await children(r.runId)).toHaveLength(0);
    time.advance(180_000); await finishLook("time", r.runId, 1);
    expect((await pairLooks(app, r.runId))[0]).toMatchObject({ verdict: "ok", tool_calls: 0, elapsed_ms: 300_000, delivered_at: null, ask_id: null });
    go("time", "work"); await waitForRun(app, r.runId);
    expect(time.count()).toBe(0); expect((await getRun(app, r.runId)).output.pairing).toMatchObject({ looks: 1, nudges: 0, askedOwner: false, line: "" });
    expect((await conversationMessages(app, r.conversationId)).at(-1)?.meta && ((await conversationMessages(app, r.conversationId)).at(-1)!.meta as { pairing?: unknown }).pairing).toMatchObject({ looks: 1 });
  });
  it("tool threshold starts once and ignores completion updates", async () => {
    const r = await begin("calls");
    for (let i = 0; i < 40; i++) { await addRunEvent(app, r.runId, "tool-call", { name: `read_${i}`, phase: "start" }); await addRunEvent(app, r.runId, "tool-call", { name: `read_${i}`, phase: "end", ok: true }); }
    await finishLook("calls", r.runId, 1); expect(await children(r.runId)).toHaveLength(1); expect((await pairLooks(app, r.runId))[0].tool_calls).toBe(40);
  });
  it("worker tool and plan events keep the next look in the future after the first look", async () => {
    const r = await begin("interval"); time.advance(300_000); await finishLook("interval", r.runId, 1);
    await vi.waitFor(() => expect(time.delays()).toEqual([300_000]));
    time.advance(60_000);
    noteLiveToolInput(app, r.runId, "search", { query: "退款生效时间" });
    await addRunEvent(app, r.runId, "tool-call", { name: "search", phase: "start" });
    expect(time.delays()).toEqual([240_000]);
    await addRunEvent(app, r.runId, "tool-call", { name: "search", phase: "end", ok: true });
    await addRunEvent(app, r.runId, "plan", { entries: [{ content: "核对退款生效时间", status: "in_progress" }] });
    expect(time.delays()).toEqual([240_000]);
    time.advance(239_999);
    expect(await children(r.runId)).toHaveLength(1); expect(time.delays()).toEqual([1]);
    time.advance(1); await finishLook("interval", r.runId, 2);
    expect((await pairLooks(app, r.runId))[1]).toMatchObject({ elapsed_ms: 600_000, tool_calls: 1 });
    await vi.waitFor(() => expect(time.delays()).toEqual([300_000]));
  });
  it("signals advance the first look to two minutes, never earlier", async () => {
    const r = await begin("early");
    for (let i = 0; i < 4; i++) { noteLiveToolInput(app, r.runId, "search", { query: "退款" }); await addRunEvent(app, r.runId, "tool-call", { name: "search", phase: "start" }); await addRunEvent(app, r.runId, "tool-call", { name: "search", phase: "end" }); }
    time.advance(119_999); expect(await children(r.runId)).toHaveLength(0); time.advance(1); await finishLook("early", r.runId, 1);
    expect((await pairLooks(app, r.runId))[0].signals).toContain("4 次"); expect((await pairLooks(app, r.runId))[0].elapsed_ms).toBe(120_000);
  });
  it("steers at most two nudges with one look between and caps total looks", async () => {
    const r = await begin("nudges"); verdict("nudges", "nudge");
    for (let n = 1; n <= 4; n++) { time.advance(300_000); await finishLook("nudges", r.runId, n); }
    const rows = await pairLooks(app, r.runId); expect(rows.filter(r => r.delivered_at).map(r => r.look_no)).toEqual([1, 3]);
    expect(readFileSync(join(home, "steer.jsonl"), "utf8")).toContain("Pair 看进展后的建议（可以不采纳）");
    time.advance(300_000); expect(await children(r.runId)).toHaveLength(4); expect(time.count()).toBe(0);
  });
  it.each(["no-ai", "capacity", "quota"])("skips %s before starting a watcher and records the reason", async cause => {
    const key = `skip-${cause}`, r = await begin(key);
    const capacity = app.config.agents.capacity.perModel;
    try {
      if (cause === "no-ai") app.config.agents.roleModels["pair-watcher"] = { fake: { model: "unranked-model" } };
      if (cause === "capacity") app.config.agents.capacity.perModel = 1;
      if (cause === "quota") await markOutOfQuota(app, app.config.agents.profiles[0], "usage limit", new Date(), new Date(Date.now() + 3600_000));
      time.advance(300_000);
      await vi.waitFor(async () => expect((await pairLooks(app, r.runId))[0]?.skip_reason).toBe(cause));
      expect(await children(r.runId)).toEqual([]); expect((await pairLooks(app, r.runId))[0].skip_detail).toBeTruthy();
    } finally { delete app.config.agents.roleModels["pair-watcher"]; app.config.agents.capacity.perModel = capacity; await clearOutOfQuota(app, "fake"); }
  });
  it("watch budget cancels the short read without touching the worker", async () => {
    const r = await begin("budget"); time.advance(300_000); await ready("budget", "watch-1");
    time.advance(60_000); const child = (await children(r.runId))[0];
    expect((await waitForRun(app, child.id)).status).toBe("failed"); expect((await getRun(app, r.runId)).status).toBe("running");
    expect((await pairLooks(app, r.runId))[0].verdict).toBeNull();
  });
  it("ends unanswered owner choices with the worker and rejects stale clicks", async () => {
    app.config.pairing.watch.askOwner = true;
    const r = await begin("stale"); verdict("stale", "ask-owner"); time.advance(300_000); await finishLook("stale", r.runId, 1);
    const row = (await pairLooks(app, r.runId))[0];
    await expect(answerAsk(app, row.ask_id!, { choice: 2, by: "member" })).rejects.toThrow();
    expect((await getRun(app, r.runId)).status).toBe("running");
    go("stale", "work"); await waitForRun(app, r.runId);
    expect((await getAsk(app, row.ask_id!)).status).toBe("cancelled");
    await expect(answerAsk(app, row.ask_id!, { choice: 2, by: "owner" })).rejects.toThrow();
    expect((await pairLooks(app, r.runId))[0].owner_choice).toBeNull();
  });
  it("成员这一轮的建议只问成员，系统主人不能代他停止", async () => {
    const member = await createUser(app, { id: "watch-member", name: "小林" });
    Object.assign(app.config.pairing.watch, { askOwner: true, members: true });
    const key = "member-direction", r = await begin(key, "", member.id);
    verdict(key, "ask-owner"); time.advance(300_000); await finishLook(key, r.runId, 1);
    const row = (await pairLooks(app, r.runId))[0];
    const id = row.ask_id!;
    expect((await getAsk(app, id)).userId).toBe(member.id);
    expect(await all(app.db, "select user_id from notifications where json_extract(context,'$.askId')=?", id)).toEqual([{ user_id: member.id }]);
    await expect(answerAsk(app, id, { choice: 2, by: "owner" })).rejects.toThrow();
    expect((await getRun(app, r.runId)).status).toBe("running");
    expect((await pairLooks(app, r.runId))[0].owner_choice).toBeNull();
    await updateUser(app, member.id, { disabled: true });
    try {
      await expect(answerAsk(app, id, { choice: 2, by: member.id })).rejects.toThrow("发起人");
      expect((await getAsk(app, id)).status).toBe("pending");
    } finally {
      await updateUser(app, member.id, { disabled: false });
    }
    await answerAsk(app, id, { choice: 2, by: member.id });
    expect((await waitForRun(app, r.runId)).status).toBe("cancelled");
    expect((await pairLooks(app, r.runId))[0].owner_choice).toBe("stop");
  });
  it("ask-owner disabled only records its verdict", async () => {
    const r = await begin("ask-off"); verdict("ask-off", "ask-owner"); time.advance(300_000); await finishLook("ask-off", r.runId, 1);
    expect((await pairLooks(app, r.runId))[0]).toMatchObject({ verdict: "ask-owner", ask_id: null, delivered_at: null });
  });
  it.each([0, 1, 2])("owner notification choice %s continues, steers or stops only the current round", async choice => {
    app.config.pairing.watch.askOwner = true;
    const key = `choice-${["continue", "change", "stop"][choice]}`, r = await begin(key);
    verdict(key, "ask-owner"); time.advance(300_000); await finishLook(key, r.runId, 1);
    const row = (await pairLooks(app, r.runId))[0]; expect(row.ask_id).toBeTruthy();
    expect(await all(app.db, "select id from notifications where json_extract(context,'$.askId')=?", row.ask_id)).toHaveLength(1);
    expect((await getRun(app, r.runId)).status).toBe("running");
    expect((await getAsk(app, row.ask_id!)).options.map(o => o.label)).toEqual(["继续", "照建议改", "停下这一轮"]);
    await answerAsk(app, row.ask_id!, { choice, by: "owner" });
    expect((await pairLooks(app, r.runId))[0].owner_choice).toBe(["continue", "suggestion", "stop"][choice]);
    expect((await getRun(app, row.watch_run_id!)).output.pairing).toMatchObject({ look: {
      owner_choice: ["continue", "suggestion", "stop"][choice], delivered_at: choice === 1 ? expect.any(String) : null,
    }, watchElapsedMs: expect.any(Number) });
    if (choice === 2) expect((await waitForRun(app, r.runId)).status).toBe("cancelled");
    else { expect((await getRun(app, r.runId)).status).toBe("running"); expect(!!(await pairLooks(app, r.runId))[0].delivered_at).toBe(choice === 1); }
    if (choice === 0) { time.advance(300_000); await finishLook(key, r.runId, 2); expect((await pairLooks(app, r.runId)).filter(r => r.ask_id)).toHaveLength(1); }
  });
  it("owner-directed steering still acts after the automatic nudge budget is spent", async () => {
    app.config.pairing.watch.askOwner = true;
    const r = await begin("owner-budget"); verdict("owner-budget", "nudge");
    for (let n = 1; n <= 3; n++) { time.advance(300_000); await finishLook("owner-budget", r.runId, n); }
    verdict("owner-budget", "ask-owner"); time.advance(300_000); await finishLook("owner-budget", r.runId, 4);
    const row = (await pairLooks(app, r.runId)).at(-1)!;
    await answerAsk(app, row.ask_id!, { choice: 1, by: "owner" });
    expect((await pairLooks(app, r.runId)).filter(r => r.verdict === "nudge" && r.delivered_at)).toHaveLength(2);
    expect((await pairLooks(app, r.runId)).at(-1)?.delivered_at).toBeTruthy();
  });
  it("owner suggestion after the look ends keeps queued and delivered summaries in sync without instant steering", async () => {
    app.config.pairing.watch.askOwner = true;
    const env = app.config.agents.profiles[0].env!, steer = env.FAKE_STEER;
    env.FAKE_STEER = "";
    try {
      const key = "owner-queued", r = await begin(key, "@next-tool");
      verdict(key, "ask-owner"); time.advance(300_000); await finishLook(key, r.runId, 1);
      const row = (await pairLooks(app, r.runId))[0];
      const elapsed = ((await getRun(app, row.watch_run_id!)).output.pairing as { watchElapsedMs: number }).watchElapsedMs;
      const expectState = async (state: "recorded" | "queued" | "delivered", deliveredAt: unknown) => {
        expect((await pairLooks(app, r.runId))[0]).toMatchObject({ state, delivered_at: deliveredAt });
        const child = await getRun(app, row.watch_run_id!);
        expect(child.status).toBe("done");
        expect(child.output.pairing).toMatchObject({ look: { state, delivered_at: deliveredAt }, watchElapsedMs: elapsed });
      };
      await expectState("recorded", null);
      await answerAsk(app, row.ask_id!, { choice: 1, by: "owner" });
      expect((await getRun(app, r.runId)).status).toBe("running");
      await expectState("queued", null);
      expect((await getRun(app, row.watch_run_id!)).output.pairing).toMatchObject({ look: { owner_choice: "suggestion" } });
      go(key, "work"); await waitForRun(app, r.runId);
      const deliveredAt = (await pairLooks(app, r.runId))[0].delivered_at;
      expect(deliveredAt).toEqual(expect.any(String));
      await expectState("delivered", deliveredAt);
      const calls = readFileSync(join(home, "pair-tools.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      const search = calls.find(call => call.key === key && !call.watching && call.name === "search");
      expect(JSON.stringify(search.result)).toContain("Pair 看进展后的建议（本人选择照建议改）");
    } finally { env.FAKE_STEER = steer; }
  });
  it.each(["answer", "stop", "new"])("cancels an unfinished look on %s and never delivers it later", async mode => {
    const key = `end-${mode}`, r = await begin(key); time.advance(300_000); await ready(key, "watch-1");
    const child = (await children(r.runId))[0];
    if (mode === "answer") { go(key, "work"); await waitForRun(app, r.runId); }
    else if (mode === "stop") await receive(app, { userId: "owner", conversationId: r.conversationId, text: "/stop", channel: "web" });
    else { const next = await ask(app, { userId: "owner", conversationId: r.conversationId, text: "继续核对退款 @pair next" }); go(key, "work"); await waitForRun(app, next.runId!); }
    expect((await waitForRun(app, child.id)).status).toBe("cancelled");
    expect(time.count()).toBe(0); expect((await pairLooks(app, r.runId))[0].delivered_at).toBeNull();
  });
});
