import * as queries from "../../../src/core/db.ts";
import { describe, expect, it, vi } from "vitest";
import { createRun, runUser, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { itemWork } from "../../../src/context/items/work/work.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { run } from "../../../src/core/db.ts";
import { OWNER } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

describe("coding summaries for requirements", () => {
  it("点名项未交的分支评审即使没有待处理问题也要等发起人，补审通过后才完成", async () => {
    const app = await testApp();
    try {
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款验收", userId: "owner" }, "user");
      const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "分支评审",
        input: { branches: { personal: { branch: "feat/refund" } }, reviewChecks: ["review-business"] } });
      await addLocalMaterials(app, item.id, [{ kind: "run", ref: code.id }], "owner", "user");
      await run(app.db, "update runs set status='done' where id=?", code.id);
      await setRunOutput(app, code.id, { verdict: "awaiting-review" });
      expect((await itemWork(app, item))[0]).toMatchObject({ stage: "owner", branchReview: true, open: 0 });
      await setRunOutput(app, code.id, { verdict: "approved" });
      expect((await itemWork(app, item))[0].stage).toBe("done");
    } finally { app.db.close(); }
  });

  it("loads many rounds with large patches in bounded queries and without returning their bodies to JavaScript", async () => {
    const app = await testApp();
    try {
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款改造", userId: OWNER }, "user");
      const patch = "+退款明细\n".repeat(30_000);
      for (let i = 0; i < 12; i++) {
        const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: `退款项 ${i}`, input: { task: patch, fromBranches: { repo: `feature/refund-${i}` } } });
        await setRunOutput(app, root.id, { patches: [{ patch }], coderSummary: patch, worktrees: [{ space: "personal", path: "work", commits: true, branch: "work" }] });
        const round = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: `复验 ${i}`, input: { continueFrom: root.id, task: patch, round: 2 } });
        await setRunOutput(app, round.id, { patches: [{ patch }], verdict: "approved", repos: [{ check: { output: patch } }] });
        await run(app.db, "update runs set status = 'done' where id in (?, ?)", root.id, round.id);
        await addLocalMaterials(app, item.id, [{ kind: "run", ref: root.id }, { kind: "run", ref: round.id }], OWNER, "user");
      }
      const many = vi.spyOn(queries, "all"), single = vi.spyOn(queries, "one");
      try {
        const works = await itemWork(app, item);
        expect(works).toHaveLength(12);
        expect(works.every((w) => w.rounds.length === 2 && w.verdict === "approved" && w.branchWork && w.stage === "owner")).toBe(true);
        expect(new Set(works.map((w) => w.branch)).size).toBe(12);
        const rows = await Promise.all([...many.mock.results, ...single.mock.results].map(result => result.value));
        const largestResult = Math.max(...rows.map(result => JSON.stringify(result)?.length ?? 0));
        expect(rows.length).toBeLessThanOrEqual(6);
        expect(largestResult).toBeLessThan(32_000);
      } finally { many.mockRestore(); single.mockRestore(); }
    } finally { app.db.close(); }
  });

  it("keeps legacy worktrees, older application records and review stages in the summary", async () => {
    const app = await testApp();
    try {
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款验收", userId: OWNER }, "user");
      const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "旧交办", input: {} });
      await setRunOutput(app, root.id, { worktree: "legacy-work", branch: "feature/refund", base: "main" });
      const round = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "复验", input: { continueFrom: root.id } });
      await run(app.db, "update runs set status = 'done' where id in (?, ?)", root.id, round.id);
      await addLocalMaterials(app, item.id, [{ kind: "run", ref: round.id }], OWNER, "user");
      expect((await itemWork(app, item))[0]).toMatchObject({ branch: "feature/refund", branchWork: false, stage: "owner", rounds: [root.id, round.id] });
      const review = await createRun(app, { userId: await runUser(app, round.id), kind: "review", spaceId: "personal", title: "评审", input: {}, parentId: round.id });
      expect((await itemWork(app, item))[0].stage).toBe("reviewing");
      await run(app.db, "update runs set status = 'done' where id = ?", review.id);
      await setRunOutput(app, root.id, { appliedAt: "2026-10-01T00:00:00Z" });
      expect((await itemWork(app, item))[0].stage).toBe("applied");
    } finally { app.db.close(); }
  });
});
