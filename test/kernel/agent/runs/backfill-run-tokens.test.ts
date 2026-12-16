import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchTurns, recover } from "../../../../scripts/backfill-run-tokens.ts";
import { run } from "../../../../src/core/db.ts";
import { addRunEvent, runEvents } from "../../../../src/kernel/agent/runs/events.ts";
import { testApp } from "../../../helpers.ts";

it("归档只补缺报轮次，复用会话取差值，重复检查和回填都不重记", async () => {
  const app = testApp();
  try {
    const id = "00000000-0000-0000-0000-000000000001";
    const at = (n: number) => new Date(n * 1000).toISOString();
    const lines = [{ type: "session_meta", payload: { id } }];
    for (const n of [1, 5]) {
      const key = "r" + n;
      run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values(?,?,?,?,?,'done')", key, "ask", at(n), at(n), at(n + 3));
      addRunEvent(app, key, "session", { sessionId: id });
      if (n === 1) addRunEvent(app, key, "tokens", { input: 10, output: 2, cached: 5 });
      const event = (type: string, time: number) => ({ type: "event_msg", timestamp: at(time), payload: { id, turn_id: key, type,
        info: { total_token_usage: { input_tokens: 10 * n, output_tokens: 2 * n, total_tokens: 12 * n, cached_input_tokens: 5 * n } } } });
      lines.push(event("task_started", n), event("token_count", n + 1), event("token_count", n + 1), event("task_complete", n + 2));
    }
    writeFileSync(join(app.home, "rollout-date-" + id + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n"));
    const check = (apply = false) => recover(app.db, at(0), at(9), [app.home], apply ? app : undefined);
    expect(await check()).toMatchObject({ matched: 1, recoverable: 1, input: 40, output: 8, applied: 0 });
    expect(await check(true)).toMatchObject({ applied: 1 });
    expect(await check(true)).toMatchObject({ matched: 2, applied: 0 });
    expect(runEvents(app, "r5").at(-1)?.data).toMatchObject({ input: 40, output: 8, cached: 20, source: "rollout" });
  } finally { app.db.close(); }
});

it("轮次跨运行或同时落在两次运行里时跳过", () => {
  const turns = [{ start: 2, end: 5, counts: { input: 7, output: 2 } }];
  const a = { id: "a", start: 1, end: 4 };
  expect(matchTurns(turns, [a]).size).toBe(0);
  expect(matchTurns(turns, [a, { id: "b", start: 1, end: 6 }]).size).toBe(0);
});

it("同一运行的多个会话要全部对上才补，每个会话只加一次", async () => {
  const app = testApp();
  try {
    const at = (n: number) => new Date(n * 1000).toISOString();
    run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status) values('r1','ask',?,?,?,'failed')", at(1), at(1), at(5));
    const ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];
    for (const sessionId of [...ids, ids[1]]) addRunEvent(app, "r1", "session", { sessionId });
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
    expect(runEvents(app, "r1").at(-1)?.data).toMatchObject({ input: 18, output: 2 });
  } finally { app.db.close(); }
});
