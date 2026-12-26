import { seqEach } from "../../../src/core/seq.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { ensurePersonalSpace } from "../../../src/core/spaces.ts";
import { codeChainRounds } from "../../../src/loops/coding/tasks/code-chain.ts";
import { lastRound } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { createRun, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { openHome } from "../../helpers.ts";
import { mysqlMode } from "../../test-database.ts";
import { mysqlPlan, postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";

// The shapes the coding loop uses (code-tasks.ts lastRound, code-loop.ts advanceWork and the split
// check, code-branch.ts rounds, code-chain.ts codeChainRounds).
const SHAPES = [
  "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 1",
  "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)",
  "select 1 from runs where (id = ? or json_extract(input, '$.continueFrom') = ?) and json_extract(output, '$.changePoints') is not null",
  "select id, status from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?) order by created_at",
  "select x.id from runs x where json_extract(x.input, '$.continueFrom') = ?",
  "select id from runs where parent_id = ? order by created_at",
];

it("a delegation's rounds and a chain's runs are found by index", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-runs-index-"));
  const app = await openHome(home);
  try {
    await ensurePersonalSpace(app);
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: {} });
    const root = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", round: 1 }, parentId: ask.id });
    const second = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "personal", title: "第 2 轮", input: { task: "退款", round: 2, continueFrom: root.id }, parentId: ask.id });
    await createRun(app, { userId: await runUser(app, second.id), kind: "review", spaceId: "personal", title: "评审", input: { codeRunId: second.id }, parentId: second.id });
    const other = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "另一次", input: { task: "别的" } });
    const otherSecond = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "另一次第 2 轮", input: { task: "别的", continueFrom: other.id } });
    // Runs made in the same millisecond tie on created_at; rounds are minutes apart in practice.
    await seqEach([root, second, other, otherSecond], (r, i) => run(app.db, "update runs set created_at = ? where id = ?", `2026-01-01T00:0${i}:00.000Z`, r.id));
    for (const sql of SHAPES) {
      const args = sql.split("?").length - 1 === 2 ? [root.id, root.id] : [root.id];
      const plan = await sqlitePlan(app.db, sql, ...args);
      if (plan) {
        expect(plan.some((d) => d.includes("SCAN runs") || d.includes("SCAN x")), `${sql}\n${plan.join("\n")}`).toBe(false);
        expect(plan.some((d) => d.includes("runs_continue_from") || d.includes("runs_parent")), sql).toBe(true);
      } else if (mysqlMode) {
        const steps = (await mysqlPlan(app.db, sql, args))?.rows;
        expect(steps!.some(r => r.possible_keys?.match(/runs_(continue_from|parent)\b/)), sql).toBe(true);
      } else {
        const pg = (await postgresPlan(app.db, sql, args, ["runs_continue_from", "runs_parent"]))!;
        expect(pg, sql).not.toMatch(/Seq Scan on runs\b/);
        expect(usesIndex(pg, "runs_continue_from") || usesIndex(pg, "runs_parent"), `${sql}\n${pg}`).toBe(true);
      }
    }
    // Same answers as before: the last round of this delegation only, and the chain's code runs in order.
    expect((await lastRound(app, root.id)).id).toBe(second.id);
    expect((await lastRound(app, other.id)).title).toBe("另一次第 2 轮");
    expect((await codeChainRounds(app, ask.id)).map((r) => r.id)).toEqual([root.id, second.id]);
  } finally {
    app.db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
