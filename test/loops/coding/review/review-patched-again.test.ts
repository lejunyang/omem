import { describe, expect, it } from "vitest";
import { checkHistory, patchedAgain } from "../../../../src/loops/coding/code-loop.ts";
import { recordReview } from "../../../../src/loops/coding/review/review.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";
import { queryPlan } from "../../../db-backends.ts";

/** The fact review-lead reads about a stage: where a fix lands on a fix since the simplify check last looked. */
describe("telling review-lead where patching piles up", () => {
  const task = (app: Awaited<ReturnType<typeof testApp>>, work: string, seq: number, follows: number | null, at: string) =>
    run(app.db, "insert into code_tasks(work_id, seq, title, kind, origin, state, created_by, created_at, updated_at) values(?,?,?,?,?,?,?,?,?)", work, seq, `修改项 ${seq}`, follows ? "fix" : "build", JSON.stringify(follows ? { follows } : {}), "todo", "review-lead", at, at);
  const reviewed = (app: Awaited<ReturnType<typeof testApp>>, work: string, at: string) =>
    run(app.db, "insert into reviews(id, code_run_id, check_name, verdict, created_at) values(?,?,?,?,?)", `rv-${at}`, work, "review-simplify", "approve", at);

  it("names a fix of a fix, and stops naming it once the simplify check has looked", async () => {
    const app = await testApp();
    const work = (await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款改造", input: { task: "退款只按已发货行计算" } })).id;
    await task(app, work, 1, null, "2026-01-01T00:00:00.000Z");
    expect(await patchedAgain(app, work)).toBeNull();
    // A fix of the first task: one layer, nothing to say.
    await task(app, work, 2, 1, "2026-01-03T00:00:00.000Z");
    expect(await patchedAgain(app, work)).toBeNull();
    // A fix of that fix: the spot is being patched over and over.
    await task(app, work, 3, 2, "2026-01-04T00:00:00.000Z");
    expect(await patchedAgain(app, work)).toMatch(/T3 .*还没看过/);
    await reviewed(app, work, "2026-01-05T00:00:00.000Z");
    expect(await patchedAgain(app, work)).toBeNull();
    await task(app, work, 4, 3, "2026-01-06T00:00:00.000Z");
    expect(await patchedAgain(app, work)).toMatch(/T4 .*上次看过以后/);
    app.db.close();
  });
});

describe("repository review history", () => {
  it("counts the last 30 days in repository spaces, excluding this work, unrelated spaces and non-code runs", async () => {
    const app = await testApp();
    try {
      await createSpace(app, { id: "repo-a", name: "仓库 A", kind: "repo" });
      await createSpace(app, { id: "repo-b", name: "仓库 B", kind: "repo" });
      const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "repo-a", title: "本次", input: {} });
      const sample = async (space: string, state: string, opts: { kind?: "code" | "ask"; days?: number; continueFrom?: string; id?: string } = {}) => {
        const r = opts.id ? { id: opts.id } : await createRun(app, { userId: "owner", kind: opts.kind ?? "code", spaceId: space, title: "改退款", input: { continueFrom: opts.continueFrom } });
        await run(app.db, "update runs set created_at = ? where id = ?", new Date(Date.now() - (opts.days ?? 1) * 86400_000).toISOString(), r.id);
        const review = await recordReview(app, { codeRunId: r.id, round: 1, check: "review-style", verdict: "changes_requested", summary: "检查", findings: [{ severity: "minor", title: "约定", detail: "", suggestion: "", evidence: [], confidence: "high" }] });
        await run(app.db, "update review_findings set state = ? where review_id = ?", state, review);
      };
      await sample("repo-a", "accepted");
      await sample("repo-b", "rejected");
      await sample("repo-a", "open");
      await sample("repo-a", "accepted", { days: 31 });
      await sample("personal", "accepted");
      await sample("repo-a", "accepted", { kind: "ask" });
      await sample("repo-a", "accepted", { id: root.id });
      await sample("repo-a", "accepted", { continueFrom: root.id });
      expect((await checkHistory(app, root.id, ["repo-a", "repo-b"])).get("review-style")).toEqual({ raised: 3, accepted: 1, rejected: 1 });
      expect((await checkHistory(app, root.id)).get("review-style")).toEqual({ raised: 2, accepted: 2, rejected: 0 });
      expect(await checkHistory(app, root.id, [])).toEqual(new Map());
      // Most runs are no code of these repositories. With hardly any others, starting from the reviews costs PostgreSQL the same.
      for (let i = 0; i < 40; i++) await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "别的", input: {} });
      const plan = await queryPlan(app.db, "select r.check_name, f.state from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.kind = 'code' and x.space_id in (?, ?) and x.created_at >= ? and x.id != ? and coalesce(json_extract(x.input, '$.continueFrom'), '') != ?",
        ["repo-a", "repo-b", new Date(Date.now() - 30 * 86400_000).toISOString(), root.id, root.id], ["runs_code_history", "reviews_run", "review_findings_review"]);
      if (plan.sqlite !== null) {
        expect(plan.sqlite).not.toMatch(/SCAN [rf]\b/);
        expect(plan.sqlite).toContain("runs_code_history");
      } else if (plan.mysql) {
        for (const alias of ["r", "f"]) expect(plan.mysql.some(r => r.table === alias && r.possible_keys)).toBe(true);
      } else expect(plan.postgres).not.toMatch(/Seq Scan on (reviews|review_findings)\b/);
    } finally { app.db.close(); }
  });
});
