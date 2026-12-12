import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrations, run } from "../../../src/core/db.ts";
import { ensurePersonalSpace } from "../../../src/core/spaces.ts";
import { codeChainRounds } from "../../../src/loops/coding/tasks/code-chain.ts";
import { lastRound } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { createRun, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { openHome, pgMode } from "../../helpers.ts";
import { postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";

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

// Builds a library one migration behind by running every SQLite migration: over 20 seconds on a slow machine.
it("upgrades existing libraries so a delegation's rounds and a chain's runs are found by index", { timeout: 120_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "omem-runs-index-"));
  // SQLite: a library one migration behind. PostgreSQL has no upgrade path of its own (the baseline is
  // installed whole), so there the same checks run against the baseline.
  if (!pgMode) {
    const old = new DatabaseSync(join(home, "omem.db"));
    for (const migration of migrations.slice(0, -1)) old.exec(migration);
    old.exec(`pragma user_version=${migrations.length - 1}`);
    old.close();
  }
  const app = openHome(home);
  try {
    ensurePersonalSpace(app);
    const ask = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: {} });
    const root = createRun(app, { userId: runUser(app, ask.id), kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", round: 1 }, parentId: ask.id });
    const second = createRun(app, { userId: runUser(app, ask.id), kind: "code", spaceId: "personal", title: "第 2 轮", input: { task: "退款", round: 2, continueFrom: root.id }, parentId: ask.id });
    createRun(app, { userId: runUser(app, second.id), kind: "review", spaceId: "personal", title: "评审", input: { codeRunId: second.id }, parentId: second.id });
    const other = createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "另一次", input: { task: "别的" } });
    const otherSecond = createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "另一次第 2 轮", input: { task: "别的", continueFrom: other.id } });
    // Runs made in the same millisecond tie on created_at; rounds are minutes apart in practice.
    [root, second, other, otherSecond].forEach((r, i) => run(app.db, "update runs set created_at = ? where id = ?", `2026-01-01T00:0${i}:00.000Z`, r.id));
    for (const sql of SHAPES) {
      const args = sql.split("?").length - 1 === 2 ? [root.id, root.id] : [root.id];
      const plan = sqlitePlan(app.db, sql, ...args);
      if (plan) {
        expect(plan.some((d) => d.includes("SCAN runs") || d.includes("SCAN x")), `${sql}\n${plan.join("\n")}`).toBe(false);
        expect(plan.some((d) => d.includes("runs_continue_from") || d.includes("runs_parent")), sql).toBe(true);
      } else {
        const pg = postgresPlan(app.db, sql, args, ["runs_continue_from", "runs_parent"])!;
        expect(pg, sql).not.toMatch(/Seq Scan on runs\b/);
        expect(usesIndex(pg, "runs_continue_from") || usesIndex(pg, "runs_parent"), `${sql}\n${pg}`).toBe(true);
      }
    }
    // Same answers as before: the last round of this delegation only, and the chain's code runs in order.
    expect(lastRound(app, root.id).id).toBe(second.id);
    expect(lastRound(app, other.id).title).toBe("另一次第 2 轮");
    expect(codeChainRounds(app, ask.id).map((r) => r.id)).toEqual([root.id, second.id]);
  } finally {
    app.db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
