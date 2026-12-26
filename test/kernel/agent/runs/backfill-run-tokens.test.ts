import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchTurns, planRepair, recover, rolloutTurns } from "../../../../scripts/backfill-run-tokens.ts";
import { run } from "../../../../src/core/db.ts";
import { addRunEvent, runEvents } from "../../../../src/kernel/agent/runs/events.ts";
import { testApp } from "../../../helpers.ts";

it("归档只补缺报轮次，复用会话取差值，重复检查和回填都不重记", async () => {
  const app = await testApp();
  try {
    const id = "00000000-0000-0000-0000-000000000001";
    const at = (n: number) => new Date(n * 1000).toISOString();
    const lines = [{ type: "session_meta", payload: { id } }];
    for (const n of [1, 5]) {
      const key = "r" + n;
      await run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values(?,?,?,?,?,'done')", key, "ask", at(n), at(n), at(n + 3));
      await addRunEvent(app, key, "session", { sessionId: id });
      if (n === 1) await addRunEvent(app, key, "tokens", { input: 10, output: 2, cached: 5 });
      const event = (type: string, time: number) => ({ type: "event_msg", timestamp: at(time), payload: { id, turn_id: key, type,
        info: { total_token_usage: { input_tokens: 10 * n, output_tokens: 2 * n, total_tokens: 12 * n, cached_input_tokens: 5 * n } } } });
      lines.push(event("task_started", n), event("token_count", n + 1), event("token_count", n + 1), event("task_complete", n + 2));
    }
    writeFileSync(join(app.home, "rollout-date-" + id + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n"));
    const check = (apply = false) => recover(app.db, at(0), at(9), [app.home], apply ? app : undefined);
    expect(await check()).toMatchObject({ matched: 1, recoverable: 1, input: 40, output: 8, applied: 0 });
    expect(await check(true)).toMatchObject({ applied: 1 });
    expect(await check(true)).toMatchObject({ matched: 2, applied: 0 });
    expect((await runEvents(app, "r5")).at(-1)?.data).toMatchObject({ input: 40, output: 8, cached: 20, source: "rollout" });
  } finally { app.db.close(); }
});

it("轮次跨运行或同时落在两次运行里时跳过", () => {
  const turns = [{ start: 2, end: 5, counts: { input: 7, output: 2 } }];
  const a = { id: "a", start: 1, end: 4 };
  expect(matchTurns(turns, [a]).size).toBe(0);
  expect(matchTurns(turns, [a, { id: "b", start: 1, end: 6 }]).size).toBe(0);
});

it("快照累计和独立账本基数不同，仍取本轮分项。末轮未结束也不丢前面已完成的轮次", async () => {
  const app = await testApp();
  try {
    const id = "00000000-0000-4000-8000-000000000007";
    const at = (n: number) => new Date(n).toISOString();
    const count = (n: number) => ({ input_tokens: n, output_tokens: 1, total_tokens: n + 1 });
    const event = (type: string, time: number, turn_id: string, info?: object) =>
      ({ type: "event_msg", timestamp: at(time), payload: { type, turn_id, info } });
    const record = (turn_id: string, time: number) => ({ type: "token_usage_record", timestamp: at(time),
      payload: { thread_id: id, turn_id, turn_token_usage: count(15), thread_token_usage: count(125) } });
    const lines = [
      { type: "session_meta", payload: { id } }, event("task_started", 1, "a"),
      record("a", 2), event("token_count", 3, "a", { total_token_usage: count(85) }),
      event("task_complete", 4, "a"), event("task_started", 5, "b"), record("b", 6),
    ];
    const path = join(app.home, "rollout-date-" + id + ".jsonl");
    writeFileSync(path, lines.map(l => JSON.stringify(l)).join("\n"));
    expect(await rolloutTurns(path, id)).toEqual([
      { start: 1, end: 4, counts: { input: 15, output: 1 }, thread: { input: 125, output: 1 } },
    ]);
  } finally { app.db.close(); }
});

it("同一运行的多个会话要全部对上才补，每个会话只加一次", async () => {
  const app = await testApp();
  try {
    const at = (n: number) => new Date(n * 1000).toISOString();
    await run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values('r1','ask',?,?,?,'failed')", at(1), at(1), at(5));
    const ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];
    for (const sessionId of [...ids, ids[1]]) await addRunEvent(app, "r1", "session", { sessionId });
    const write = (id: string) => {
      const event = (type: string, time: number) => ({ type: "event_msg", timestamp: at(time), payload: { turn_id: id, type,
        info: { total_token_usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 } } } });
      const lines = [{ type: "session_meta", payload: { id } }, event("task_started", 2), event("token_count", 3), event("task_complete", 4)];
      writeFileSync(join(app.home, "rollout-date-" + id + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n"));
    };
    const check = () => recover(app.db, at(0), at(9), [app.home], app);
    write(ids[0]);
    expect((await check()).applied).toBe(0);
    write(ids[1]);
    expect((await check()).applied).toBe(1);
    expect((await runEvents(app, "r1")).at(-1)?.data).toMatchObject({ input: 18, output: 2 });
  } finally { app.db.close(); }
});

it("只更正与归档累计吻合的回执，重算后续累计并补齐中断的一轮", async () => {
  const app = await testApp();
  try {
    const id = "00000000-0000-4000-8000-000000000003";
    const at = (n: number) => new Date(n * 1000).toISOString();
    const count = (n: number) => ({ input_tokens: 10 * n, output_tokens: n, total_tokens: 11 * n, cached_input_tokens: 5 * n });
    const parts = (n: number) => ({ input: 10 * n, output: n, cached: 5 * n });
    const lines: unknown[] = [{ type: "session_meta", payload: { id } }];
    function task(n: number, start: number, total: number, aborted = false) {
      const event = (type: string, t: number) => ({ type: "event_msg", timestamp: at(t), payload: { type, turn_id: String(start) } });
      lines.push(event("task_started", start), { type: "token_usage_record", timestamp: at(start + 1),
        payload: { thread_id: id, turn_id: String(start), turn_token_usage: count(n), thread_token_usage: count(total) } },
      event(aborted ? "turn_aborted" : "task_complete", start + 2));
    }
    lines.push({ type: "event_msg", payload: { type: "item_completed", text: "项目 A\u2028第二行\u2029下一段" } });
    task(5, 1, 5);
    task(2, 5, 7);
    task(3, 9, 10);
    task(4, 13, 14, true);
    const path = join(app.home, "rollout-date-" + id + ".jsonl");
    writeFileSync(path, lines.map(l => JSON.stringify(l)).join("\n"));
    // Restarted after the first two turns. The original session event predates the new started_at.
    await run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values('r','ask',?,?,?,'cancelled')", at(4), at(12), at(16));
    await addRunEvent(app, "r", "session", { sessionId: id, resumed: true });
    await addRunEvent(app, "r", "tokens", { ...parts(7), phase: "first" });
    await addRunEvent(app, "r", "tokens", { ...parts(3), phase: "second" });
    for (const [seq, t] of [[1, 4], [2, 7], [3, 11]]) await run(app.db, "update run_events set at=? where run_id='r' and seq=?", at(t), seq);
    const check = (apply: boolean, repair: boolean) => recover(app.db, at(0), at(20), [app.home], apply ? app : undefined, repair);
    expect(await check(true, false)).toMatchObject({ repairable: 1, applied: 0 });
    expect(await check(false, true)).toMatchObject({ input: -10, output: -1, applied: 0 });
    expect(await check(true, true)).toMatchObject({ applied: 1 });
    const events = (await runEvents(app, "r")).filter(e => e.type === "usage");
    expect(events.map(e => e.data)).toMatchObject([
      { ...parts(2), turn: parts(2), reportedTurn: parts(7), phase: "first", source: "rollout" },
      { ...parts(5), turn: parts(3), phase: "second" },
      { ...parts(9), turn: parts(4), source: "rollout" },
    ]);
    expect(events.at(-1)?.at).toBe(at(15));
    expect(await check(true, true)).toMatchObject({ matched: 1, applied: 0 });
  } finally { app.db.close(); }
});

it("不改无法解释的差异、跨时段的累计、重复匹配和中转回执", () => {
  const counts = { input: 10, output: 1, cached: 5 };
  const thread = { input: 30, output: 3, cached: 15 };
  const turn = { start: 100, end: 200, counts, thread };
  const row = (usage: typeof counts, at: number, source?: string) => ({
    seq: 1, at: new Date(at).toISOString(), data: JSON.stringify({ ...usage, turn: usage, source }),
  });
  expect(planRepair([row({ ...thread, cached: 14 }, 200)], [turn])).toBeUndefined();
  expect(planRepair([row(thread, 6000)], [turn])).toBeUndefined();
  expect(planRepair([row(thread, 200)], [turn, turn])).toBeUndefined();
  expect(planRepair([row(thread, 200, "relay")], [turn])).toBeUndefined();
});

it("旧回填的写入时间晚于运行时，保留回填时间并恢复实际轮次时间", () => {
  const counts = { input: 10, output: 1, cached: 5 };
  const late = { seq: 2, at: new Date(9000).toISOString(), data: JSON.stringify({ ...counts, turn: counts, source: "rollout" }) };
  const turns = [{ start: 100, end: 200, counts }];
  const plan = planRepair([late], turns, 300)!;
  expect(plan.updates[0].at).toBe(new Date(200).toISOString());
  expect(JSON.parse(plan.updates[0].data)).toMatchObject({ recoveredAt: late.at, ...counts });
  expect(planRepair(plan.updates, turns, 300)).toEqual({ updates: [], missing: [] });
});

it("Claude 会话按请求去重，保留每笔请求的时间。已有本轮合计时不再补", async () => {
  const app = await testApp();
  try {
    const sessionId = "00000000-0000-4000-8000-000000000008";
    const at = (t: number) => new Date(t).toISOString();
    await run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values('r','ask',?,?,?,'done')", at(1), at(1), at(5));
    await addRunEvent(app, "r", "session", { sessionId });
    const block = (requestId: string, t: number) => JSON.stringify({ type: "assistant", sessionId, requestId, timestamp: at(t),
      message: { usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } });
    writeFileSync(join(app.home, sessionId + ".jsonl"), [block("one", 2), block("one", 2), block("two", 4), block("later", 7)].join("\n"));
    const check = () => recover(app.db, at(0), at(10), [app.home], app, true);
    expect(await check()).toMatchObject({ applied: 1, added: 2, input: 20, output: 2 });
    expect((await runEvents(app, "r")).filter(e => e.type === "usage").map(e => e.at)).toEqual([at(2), at(4)]);
    expect(await check()).toMatchObject({ applied: 0, matched: 1 });
  } finally { app.db.close(); }
});
