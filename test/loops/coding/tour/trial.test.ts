import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

await import("../../../../src/kernel/agent/jobs.ts");
const { __testHandlers, addRunEvent, getRun, setRunOutput } = await import("../../../../src/kernel/agent/run/runs.ts");
const { createBranchReview } = await import("../../../../src/loops/coding/code.ts");
const { checkoutBranch } = await import("../../../../src/loops/coding/run/worktrees.ts");
const { checkOfTests } = await import("../../../../src/loops/coding/checks/code-check-plan.ts");
const { managedSlot, listWorkspaces } = await import("../../../../src/loops/coding/branch/workspaces.ts");
const { fileChanges } = await import("../../../../src/loops/coding/tour/changes.ts");
const { saveTour } = await import("../../../../src/loops/coding/tour/store.ts");
const { questionTour, readNotes, theChange, tryTour } = await import("../../../../src/loops/coding/tour/tour.ts");
const { asksWithout } = await import("../../../../src/loops/coding/tour/trial.ts");
const { actOf, without } = await import("../../../../src/loops/coding/tour/without.ts");
const { all, dbLater, one, run: sql } = await import("../../../../src/core/db.ts");
const { createSpace, getSpace, updateSpace } = await import("../../../../src/core/spaces.ts");
const { testApp } = await import("../../../helpers.ts");

describe("taking a piece of the change back", () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-without-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  /** The change from one text of a file to another, as Git writes it. */
  const change = (before: string | null, after: string | null) => {
    const f = join(dir, "a.ts");
    execFileSync("git", ["rm", "-rfq", "--cached", "--ignore-unmatch", "."], { cwd: dir });
    if (before !== null) { writeFileSync(f, before); git("add", "a.ts"); } else execFileSync("rm", ["-f", f]);
    const tree = git("write-tree").trim();
    if (after !== null) { writeFileSync(f, after); git("add", "a.ts"); } else git("rm", "-q", "--cached", "a.ts");
    return fileChanges([{ space: "s", patch: git("diff", "--no-color", tree, git("write-tree").trim()) }])[0];
  };
  const at = (start?: number, end?: number, side?: "old") => ({ space: "s", file: "a.ts", start, end, side });
  const old = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n", now = "a\nB\nB2\nc\nd\ne\nf\ng\nnew\nh\nj\n";

  it("takes out what it added and puts back what it took out", () => {
    const f = change(old, now);
    expect(actOf(f, at())).toBe("undo");
    expect(without(f, at(), now)).toBe(old);
    expect([actOf(f, at(9)), without(f, at(9), now)]).toEqual(["remove", now.replace("new\n", "")]);
    expect([actOf(f, at(2, 3)), without(f, at(2, 3), now)]).toEqual(["undo", now.replace("B\nB2", "b")]);
    // Part of what replaced a line: the line comes back with the part that reads like it.
    expect([actOf(f, at(2)), without(f, at(2), now)]).toEqual(["undo", now.replace("B\n", "b\n")]);
    expect([actOf(f, at(3)), without(f, at(3), now)]).toEqual(["remove", now.replace("B2\n", "")]);
    expect([actOf(f, at(9, 9, "old")), without(f, at(9, 9, "old"), now)]).toEqual(["restore", now.replace("h\n", "h\ni\n")]);
    expect(actOf(f, at(5, 6))).toBeNull();
  });
  it("knows a file that came or went with the change", () => {
    const added = change(null, "x\n\ny\n"), gone = change("x\ny\n", null);
    expect([actOf(added, at()), without(added, at(1, 3), "x\n\ny\n")]).toEqual(["remove", null]);
    expect(without(added, at(3), "x\n\ny\n")).toBe("x\n\n");
    expect([actOf(gone, at()), without(gone, at(1, 2, "old"), null)]).toEqual(["restore", "x\ny\n"]);
  });
});

describe("the tests that came with the change", () => {
  it("are run by the check's own test runner", () => {
    const files = ["src/a.ts", "test/a.test.ts", "test/b c.test.ts"].slice(1);
    expect(checkOfTests("pnpm run check", { check: "tsc --noEmit && vitest run" }, files)).toBe("pnpm exec vitest run test/a.test.ts");
    expect(checkOfTests("npm test", { test: "jest" }, files)).toBe("npx --no-install jest test/a.test.ts");
    expect(checkOfTests("pytest", {}, ["tests/test_a.py"])).toBe("pytest tests/test_a.py");
    expect(checkOfTests("bun test", { test: "vitest run" }, files)).toBeNull();
    expect(checkOfTests("make check", {}, files)).toBeNull();
    expect(checkOfTests("npm test", { test: "jest" }, ["-x.test.ts", "a;b.test.ts", "../a.test.ts"])).toBeNull();
  });
  it("only questions about doing without the code are tried", () => {
    expect(["删掉会怎样？", "去掉这个判断行吗", "不要这一层行不行"].map(asksWithout)).toEqual([true, true, true]);
    expect(["为什么要排序？", "这里会不会慢"].map(asksWithout)).toEqual([false, false]);
  });
});

describe("trying the change without a piece", async () => {
  const app = await testApp(), mine = { userId: "owner", spaces: null };
  afterAll(() => app.db.close());
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const dir = mkdtempSync(join(tmpdir(), "omem-trial-")), outside = mkdtempSync(join(tmpdir(), "omem-trial-out-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  const commit = (files: Record<string, string>, message: string) => {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("init", "-q", "-b", "main");
  commit({ "lines.mjs": "export const lines = (all) => all;\n" }, "init");
  git("checkout", "-q", "-b", "feature/refund");
  symlinkSync(outside, join(dir, "linked"));
  commit({
    "lines.mjs": "export const lines = (all) => all.filter((l) => !l.shipped);\nexport const spare = 1;\n",
    "extra.mjs": "export const extra = 2;\n",
    "test/lines.test.mjs": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { lines } from '../lines.mjs';\ntest('open only', () => assert.equal(lines([{ shipped: true }]).length, 0));\n",
  }, "只退未发货的行");
  git("checkout", "-q", "main");
  await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
  const check = (checkCommand: string) => updateSpace(app, "shop-api", { settings: { checkCommand } } as never);

  /** A branch review with a tour over each changed file, and the key of each piece by its file. */
  async function toured() {
    const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "退款", fetch: false }, undefined, "owner");
    const wt = await checkoutBranch(app, await getSpace(app, "shop-api"), r.id, { branch: "feature/refund" }, join(app.runsDir, r.id, "work", "shop-api"), false, () => {});
    await setRunOutput(app, r.id, { worktrees: [wt] });
    await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
    const { repos, patches } = await theChange(app, r.id, [wt], "owner");
    const seg = (file: string, start?: number) => ({ space: "shop-api", file, ...(start ? { start, end: start } : {}), what: "讲解", why: [] });
    const segments = [seg("lines.mjs", 1), seg("lines.mjs", 2), seg("extra.mjs"), seg("test/lines.test.mjs")];
    saveTour(app, r.id, { patches, tour: { runId: "t", codeRunId: r.id, round: 1, at: new Date().toISOString(), early: false, ai: null, repos: repos.map(({ space, from, to }) => ({ space, from, to })), background: { problem: "x", why: [], compare: [], watch: [], missing: [] }, steps: [{ id: "S1", title: "一步", tags: [], segments }], skim: [], missed: [], lines: 1, covered: 1 } as never });
    const { pieces } = await readNotes(app, r.id, mine);
    return { id: r.id, pieces, keys: pieces.map((p) => p.key), work: wt };
  }
  async function work(id: string) {
    await sql(app.db, "update runs set status = 'running' where id = ?", id);
    const r = await getRun(app, id);
    try {
      const out = await __testHandlers.get(r.kind)!({ app, run: r, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: (data) => setRunOutput(app, id, data) }) as Record<string, unknown>;
      await setRunOutput(app, id, out ?? {});
      await sql(app.db, "update runs set status = 'done' where id = ?", id);
    } catch (e) { await sql(app.db, "update runs set status = 'failed', error = ? where id = ?", (e as Error).message, id); }
  }
  const queued = async () => (await all<{ id: string }>(app.db, "select id from runs where kind = 'coding-trial' and status = 'queued' order by created_at, id")).map((r) => r.id);
  const tree = (at: string) => execFileSync("git", ["status", "--porcelain"], { cwd: at, encoding: "utf8" });

  it("says whether the check minds, runs what stands beside it first, and leaves everything as it was", async () => {
    await check("node --test");
    const { id, keys, pieces, work: wt } = await toured(), before = tree(wt.path);
    expect(pieces.map((p) => p.trial)).toEqual(["undo", "remove", "remove", null]);
    await expect(tryTour(app, id, mine, { key: keys[3] })).rejects.toThrow("没什么可试的");

    expect((await tryTour(app, id, mine, { key: keys[0] })).trials).toMatchObject([{ key: keys[0], scope: "tests", command: "node --test test/lines.test.mjs", state: "waiting", old: false }]);
    // Asked again while it waits: the same one.
    await tryTour(app, id, mine, { key: keys[0] });
    await tryTour(app, id, mine, { key: keys[1] });
    const runs = await queued();
    expect(runs).toHaveLength(2);
    for (const r of runs) await work(r);
    const { trials } = await readNotes(app, id, mine), of = (key: string) => trials.find((t) => t.key === key)!;
    expect(of(keys[0])).toMatchObject({ state: "fails", text: expect.stringContaining("不通过；不动它是通过的"), output: expect.stringContaining("open only") });
    expect(of(keys[1])).toMatchObject({ state: "passes", output: null, text: expect.stringContaining("完整的检查还没跑") });

    await tryTour(app, id, mine, { key: keys[1], full: true });
    await work((await queued())[0]);
    expect((await readNotes(app, id, mine)).trials.filter((t) => t.key === keys[1]).map((t) => [t.scope, t.command, t.state]).sort()).toEqual([["full", "node --test", "passes"], ["tests", "node --test test/lines.test.mjs", "passes"]]);

    expect(tree(wt.path)).toBe(before);
    expect(tree(dir)).toBe("");
    for (const r of runs) expect(existsSync(join(app.runsDir, r, "work", "shop-api"))).toBe(false);
    const repo = await getSpace(app, "shop-api");
    expect(listWorkspaces(app, repo).filter((w) => w.path !== wt.slot).map((w) => w.state)).toEqual(["free"]);
  });

  it("does not blame the piece for a check that fails anyway, and says so when nothing can run", async () => {
    await check("node -e process.exit(3)");
    const { id, keys } = await toured();
    await tryTour(app, id, mine, { key: keys[2] });
    await work((await queued())[0]);
    expect((await readNotes(app, id, mine)).trials).toMatchObject([{ scope: "full", state: "broken", text: expect.stringContaining("看不出来") }]);
    await updateSpace(app, "shop-api", { settings: {} } as never);
    await check("");
    await expect(tryTour(app, id, mine, { key: keys[2], full: true })).rejects.toThrow("没有设检查命令");
  });

  it("starts again after the service was stopped in the middle", async () => {
    await check("node --test");
    const { id, keys } = await toured();
    await tryTour(app, id, mine, { key: keys[1] });
    const [run] = await queued(), { leaseWorkspace } = await import("../../../../src/loops/coding/branch/workspaces.ts");
    const link = join(app.runsDir, run, "work", "shop-api");
    const slot = await leaseWorkspace(app, await getSpace(app, "shop-api"), run, link, () => {});
    writeFileSync(join(slot!.path, "lines.mjs"), "half done");
    await work(run);
    expect((await readNotes(app, id, mine)).trials[0].state).toBe("passes");
    expect(tree(slot!.path)).toBe("");
    expect(managedSlot(app, "shop-api", 1)).toContain("workspaces");
  });

  it("is tried along with the question, and the answer is told not to guess", async () => {
    await check("node --test");
    const { id, keys } = await toured();
    await questionTour(app, id, mine, { text: "为什么要过滤？", key: keys[0] });
    expect(await queued()).toEqual([]);
    const n = await questionTour(app, id, mine, { text: "删掉会怎样？", key: keys[0] });
    expect(n.trials).toMatchObject([{ key: keys[0], state: "waiting" }]);
    const told = JSON.stringify(await one(app.db, "select * from messages where id = ?", n.questions.at(-1)!.messageId));
    expect(told).toContain("不要猜结果");
  });

  it("runs under the isolation of the work it belongs to, as its checks do", async () => {
    await check("node --test");
    const { id, keys } = await toured(), { repositorySandbox } = await import("../../../../src/loops/coding/branch/workspaces.ts");
    await tryTour(app, id, mine, { key: keys[1] });
    const run = (await queued()).at(-1)!, own = app.config.agents.ownSandbox;
    expect(await repositorySandbox(app, run)).toBeUndefined();
    await sql(app.db, "update runs set input = json_set(input, '$.executor', 'sandbox') where id = ?", id);
    expect(await repositorySandbox(app, run)).toMatchObject({ member: true });
    await sql(app.db, "update runs set input = json_remove(input, '$.executor') where id = ?", id);
    // The owner's own rule names kinds of runs: a trial counts as coding, so it never slips past it.
    app.config.agents.ownSandbox = { ...own, mode: "require", includeKinds: ["code"] };
    try { expect(await repositorySandbox(app, run)).toMatchObject({ member: false }); }
    finally { app.config.agents.ownSandbox = own; }
  });

  it("nobody but who asked for the work, or the owner, can start one", async () => {
    const { id, keys } = await toured();
    await expect(tryTour(app, id, { userId: "someone", spaces: null }, { key: keys[0] })).rejects.toThrow();
  });
});
