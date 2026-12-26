import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { applyCodeRun, codeApplyTargets, codePatches, codeRepos, discardCodeRun, runCodeTask, worktreesOf } from "../../../../src/loops/coding/code.ts";
import { cleanItems, cleanupCandidates } from "../../../../src/loops/coding/code-cleanup.ts";
import { createRun, getRun, setRunOutput, trackAbort } from "../../../../src/kernel/agent/run/runs.ts";
import { retryRun } from "../../../../src/kernel/agent/run/retry.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { codeDesigns } from "../../../../src/loops/coding/extension-points.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { dropWorktreeSpace, indexWorktree, setIndexSliceForTests, sweepWorktreeSpaces, worktreeSpaceId, worktreeSpacesOf, type WorktreeRef } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { expireOverlays } from "../../../../src/context/sources/code/code-index.ts";
import { one, run as sql } from "../../../../src/core/db.ts";
import { createSpace, findSpace, listSpaces } from "../../../../src/core/spaces.ts";
import { search } from "../../../../src/context/search/search.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp, until } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });

function repo(name: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), `omem-${name}-`));
  sh(dir, "init", "-q");
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  return dir;
}

const web = repo("web", { "app.ts": "export function showOrder() {\n  return 1;\n}\n" });
const api = repo("api", { "orders.ts": "export function listOrders() {\n  return [];\n}\n" });
await createSpace(app, { id: "shop", name: "商城", kind: "project" });
await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: web });
await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: api });

/** What runCodeTask leaves behind once the coder is done, without running an agent. */
async function finishedRun(changes: Record<string, Record<string, string>>) {
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "订单页显示退款状态", input: { task: "订单页显示退款状态", repos: Object.keys(changes) } });
  const worktrees: WorktreeRef[] = [];
  const repos: { space: string; diffStat: string; diffBytes: number; check: null }[] = [];
  mkdirSync(join(app.runsDir, r.id, "patches"), { recursive: true });
  for (const [space, files] of Object.entries(changes)) {
    const root = (await findSpace(app, space))!.rootPath!;
    const path = join(app.runsDir, r.id, "work", space);
    const base = sh(root, "rev-parse", "HEAD").trim();
    sh(root, "worktree", "add", "-q", "-b", `omem/${r.id}`, path, base);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(path, f), text);
    sh(path, "add", "-A");
    const diff = sh(path, "diff", "--cached", "--no-color", "HEAD");
    writeFileSync(join(app.runsDir, r.id, "patches", `${space}.patch`), diff);
    worktrees.push({ space, path, branch: `omem/${r.id}`, base });
    repos.push({ space, diffStat: "", diffBytes: diff.length, check: null });
  }
  await setRunOutput(app, r.id, { worktrees, repos });
  await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
  return { id: r.id, worktrees };
}

describe("delegated coding across repositories", () => {
  it.each(["sync", "design"])("retries an incomplete checkout as the original first round (%s)", async mode => {
    const branch = "later-" + mode;
    const options = mode === "sync" ? { syncOnly: true, sync: { onto: "HEAD", fetch: false } } : { taskMode: true, design: "always", preCheck: true };
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "准备分支", taken: true,
      input: { task: "准备分支", repos: ["shop-web", "shop-api"], fromBranches: { "shop-api": branch }, ...options } });
    const statuses: unknown[] = [];
    const start = async () => runCodeTask({ app, run: await getRun(app, r.id), signal: new AbortController().signal,
      event: (_type, data) => { statuses.push(data); }, output: (data) => setRunOutput(app, r.id, data) });
    await expect(start()).rejects.toThrow(/没有分支 later/);
    const [first] = await worktreesOf(app, r.id);
    expect(first).toMatchObject({ space: "shop-web", branch: `omem/${r.id}` });
    await sql(app.db, "update runs set status=?,error='checkout failed' where id=?", mode === "sync" ? "failed" : "cancelled", r.id);
    await expect(retryRun(app, r.id, "other")).rejects.toMatchObject({ status: 403 });
    const release = trackAbort(r.id, new AbortController());
    try { await expect(retryRun(app, r.id)).rejects.toMatchObject({ status: 409 }); }
    finally { release(); }
    const attempts = await Promise.allSettled([retryRun(app, r.id), retryRun(app, r.id)]);
    expect(attempts.filter(a => a.status === "fulfilled")).toMatchObject([{ value: { id: r.id, status: "queued", error: null, input: options } }]);
    expect(attempts.filter(a => a.status === "rejected")).toMatchObject([{ reason: { status: 409 } }]);
    await sql(app.db, "update runs set status='running' where id=?", r.id);
    sh(api, "branch", branch);
    const preCheck = app.config.agents.autoAdvance.preCheck;
    app.config.agents.autoAdvance.preCheck = true;
    const agent = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("预查没有额外意见"));
    const design = vi.spyOn(codeDesigns(), "designStage").mockResolvedValue({ wait: true });
    try {
      const result = await start();
      expect(agent.mock.calls.map(([, a]) => a.role)).toEqual(mode === "sync" ? [] : ["business-analyst"]);
      expect(result.verdict).toBe(mode === "sync" ? "synced" : "awaiting-design");
      expect(design).toHaveBeenCalledTimes(mode === "sync" ? 0 : 1);
      if (mode === "design") expect(statuses).toContainEqual({ text: "编码 Agent 先拆分修改项" });
      await setRunOutput(app, r.id, result);
    } finally { app.config.agents.autoAdvance.preCheck = preCheck; design.mockRestore(); agent.mockRestore(); }
    const trees = await worktreesOf(app, r.id);
    expect(trees.map(t => t.space)).toEqual(["shop-web", "shop-api"]);
    expect(trees[0].path).toBe(first.path);
    await sql(app.db, "update runs set status='done' where id=?", r.id);
    expect((await getRun(app, r.id)).output.checkoutPending).toBeFalsy();
    if (mode === "design") await expect(retryRun(app, r.id)).rejects.toThrow(/方案/);
    await discardCodeRun(app, r.id);
    expect(trees.every(t => !existsSync(t.path))).toBe(true);
    sh(api, "branch", "-D", branch);
  });

  it("does not discard the rest of a delegation when only one repository was listed", async () => {
    const { id, worktrees } = await finishedRun({ "shop-web": { "new.ts": "new\n" }, "shop-api": { "extra.ts": "extra\n" } });
    const preview = await cleanupCandidates(app, { spaces: null, userId: null, runIds: [id] });
    const next = await createRun(app, { userId: "owner", kind: "code", title: "继续", input: { continueFrom: id } });
    expect(await cleanItems(app, preview.items)).toMatchObject({ done: [], failed: [expect.stringContaining("进行中")] });
    await sql(app.db, "update runs set status='cancelled' where id=?", next.id);
    expect(await cleanItems(app, preview.items)).toMatchObject({ done: [], failed: [expect.stringContaining("最新一轮")] });
    const partial = await cleanupCandidates(app, { spaces: new Set(["shop-web"]), userId: null, runIds: [id] });
    expect(await cleanItems(app, partial.items)).toMatchObject({ done: [], failed: [expect.stringContaining("清单只列出了部分仓库")] });
    expect(worktrees.every(t => existsSync(t.path))).toBe(true);
    const full = await cleanupCandidates(app, { spaces: null, userId: null, runIds: [id] });
    const review = await createRun(app, { userId: "owner", kind: "review", title: "核对", input: { codeRunId: id } });
    expect(await cleanItems(app, full.items)).toMatchObject({ done: [], failed: [expect.stringContaining("进行中")] });
    await sql(app.db, "update runs set status='cancelled' where id=?", review.id);
    const events = vi.spyOn(app, "emit");
    try {
      expect((await cleanItems(app, full.items)).failed).toEqual([]);
      expect(events.mock.calls.filter(([e]) => e.type === "omem" && e.event.type === "code.discarded")).toHaveLength(1);
    } finally { events.mockRestore(); }
    expect(worktrees.every(t => !existsSync(t.path))).toBe(true);
    expect((await getRun(app, id)).output.discardedAt).toBeTruthy();
    expect((await getRun(app, next.id)).output.discardedAt).toBeTruthy();
  });

  it("checks that every repository is a Git repository", async () => {
    expect((await codeRepos(app, "shop", ["shop-web", "shop-api"])).map((s) => s.id)).toEqual(["shop-web", "shop-api"]);
    await expect(() => codeRepos(app, "shop")).rejects.toThrow(/没有关联 Git 仓库/);
  });

  it("indexes only the changed files while the worktree exists; apply puts every repository's change in place and drops the index", async () => {
    const { id, worktrees } = await finishedRun({
      "shop-web": { "app.ts": "export function showOrder() {\n  return refundBadge();\n}\n", "badge.ts": "export function refundBadge() {\n  return '退款中';\n}\n" },
      "shop-api": { "orders.ts": "export function listOrders() {\n  return [{ refundStatus: 'pending' }];\n}\n" },
    });
    for (const wt of worktrees) await indexWorktree(app, id, wt);
    const spaces = (await worktreeSpacesOf(app, id)).map((s) => s.id).sort();
    expect(spaces).toEqual([worktreeSpaceId(id, "shop-api"), worktreeSpaceId(id, "shop-web")]);
    // Temporary spaces stay out of ordinary listings but are searchable.
    expect((await listSpaces(app)).some((s) => s.kind === "worktree")).toBe(false);
    const hits = await search(app, "refundBadge", { userId: "owner", spaces });
    expect(hits.some((h) => h.spaceId === worktreeSpaceId(id, "shop-web"))).toBe(true);
    expect(await search(app, "refundBadge", { userId: "owner", spaces: ["shop-web"] })).toEqual([]);

    // Agents may read them, never write into them.
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
    const refused = await callTool(ctx, "remember", { content: "退款状态由订单服务返回", kind: "fact", space: worktreeSpaceId(id, "shop-web") });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/只能读/);

    expect((await codePatches(app, id)).map((p) => p.space)).toEqual(["shop-web", "shop-api"]);
    expect((await applyCodeRun(app, id)).spaces).toEqual(["shop-web", "shop-api"]);
    expect(readFileSync(join(web, "badge.ts"), "utf8")).toContain("退款中");
    expect(readFileSync(join(api, "orders.ts"), "utf8")).toContain("refundStatus");
    expect(worktrees.every((w) => !existsSync(w.path))).toBe(true);
    expect(await worktreeSpacesOf(app, id)).toEqual([]);
    expect(await search(app, "refundBadge", { userId: "owner", spaces })).toEqual([]);
    await expect(applyCodeRun(app, id)).rejects.toThrow(/已经应用过/);
    sh(web, "reset", "-q", "--hard");
    sh(web, "clean", "-qfd");
    sh(api, "reset", "-q", "--hard");
  });

  it("applies nothing when one repository cannot take its change", async () => {
    const { id } = await finishedRun({
      "shop-web": { "app.ts": "export function showOrder() {\n  return 2;\n}\n" },
      "shop-api": { "orders.ts": "export function listOrders() {\n  return [1];\n}\n" },
    });
    writeFileSync(join(api, "orders.ts"), "// rewritten locally\n");
    await expect(applyCodeRun(app, id)).rejects.toThrow(/shop-api：无法干净应用/);
    expect(readFileSync(join(web, "app.ts"), "utf8")).toContain("return 1");
    sh(api, "reset", "-q", "--hard");
    await discardCodeRun(app, id);
  });

  it("keeps each round readable but applies only the latest patch in a shared legacy worktree", async () => {
    const { id, worktrees } = await finishedRun({ "shop-web": { "app.ts": "export const v = 1;\n" } });
    const next = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "继续", input: { continueFrom: id } });
    const path = worktrees[0].path;
    writeFileSync(join(path, "app.ts"), "export const v = 2;\n");
    sh(path, "add", "app.ts");
    const patches = join(app.runsDir, next.id, "patches");
    await setRunOutput(app, next.id, { ...(await getRun(app, id)).output, patchesByRound: true });
    await sql(app.db, "update runs set status='done' where id=?", next.id);
    await expect(applyCodeRun(app, next.id)).rejects.toThrow(/缺少本轮补丁/);
    mkdirSync(patches, { recursive: true });
    writeFileSync(join(patches, "shop-web.patch"), sh(path, "diff", "--cached", "HEAD"));
    expect((await codePatches(app, id))[0].patch).toContain("v = 1");
    expect((await codePatches(app, next.id))[0].patch).toContain("v = 2");
    await expect(codeApplyTargets(app, id)).rejects.toThrow(/最新一轮/);
    await expect(applyCodeRun(app, id)).rejects.toThrow(/最新一轮/);
    expect(existsSync(path)).toBe(true);
    expect(sh(web, "status", "--porcelain")).toBe("");
    await applyCodeRun(app, next.id);
    expect(readFileSync(join(web, "app.ts"), "utf8")).toContain("v = 2");
    sh(web, "reset", "-q", "--hard");
  });

  it("applies a legacy second round to the original remote-only branch without switching the main checkout", async () => {
    const original = sh(api, "branch", "--show-current").trim();
    sh(api, "update-ref", "refs/remotes/origin/feature/refund", "HEAD");
    const { id, worktrees } = await finishedRun({
      "shop-web": { "app.ts": "export function showOrder() { return 9; }\n" },
      "shop-api": { "orders.ts": "export function listOrders() { return [9]; }\n" },
    });
    await sql(app.db, "update runs set input=json_set(input,'$.fromBranches',json(?)) where id=?", JSON.stringify({ "shop-api": "origin/feature/refund" }), id);
    const first = await getRun(app, id);
    const next = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "第二轮", input: { continueFrom: id } });
    await setRunOutput(app, next.id, first.output);
    await sql(app.db, "update runs set status='done' where id=?", next.id);
    const before = sh(api, "status", "--porcelain");
    const preview = await codeApplyTargets(app, next.id);
    const target = preview.find(t => t.space === "shop-api")!;
    expect(target.branch).toBe("feature/refund");
    expect(existsSync(target.path)).toBe(false);
    expect(sh(api, "branch", "--list", "feature/refund")).toBe("");
    const result = await applyCodeRun(app, next.id);
    expect(result.targets).toMatchObject(preview);
    expect(sh(api, "status", "--porcelain")).toBe(before);
    expect(sh(api, "branch", "--show-current").trim()).toBe(original);
    expect(sh(target.path, "branch", "--show-current").trim()).toBe("feature/refund");
    expect(readFileSync(join(target.path, "orders.ts"), "utf8")).toContain("[9]");
    expect(readFileSync(join(api, "orders.ts"), "utf8")).not.toContain("[9]");
    expect(worktrees.every(w => !existsSync(w.path))).toBe(true);
    // What is kept is the preview's targets, each with the commit it was applied on (flows' Git signals read it).
    const kept = (await getRun(app, id)).output.appliedTo as { base?: string }[];
    expect(kept).toMatchObject(preview);
    expect(kept.every((t) => /^[0-9a-f]{40}$/.test(t.base ?? ""))).toBe(true);
    await expect(applyCodeRun(app, id)).rejects.toThrow(/已经应用过/);
    sh(web, "reset", "--hard", "HEAD");
    sh(api, "worktree", "remove", "--force", target.path);
    sh(api, "branch", "-D", "feature/refund");
  });

  it("reuses the target branch's existing worktree, preserving unrelated local changes", async () => {
    const target = join(app.home, "existing-target");
    sh(web, "worktree", "add", "-b", "feature/existing", target, "HEAD");
    const { id } = await finishedRun({ "shop-web": { "app.ts": "export const changed = true;\n" } });
    await sql(app.db, "update runs set input=json_set(input,'$.fromBranches',json(?)) where id=?", JSON.stringify({ "shop-web": "feature/existing" }), id);
    writeFileSync(join(target, "local-note.txt"), "keep this");
    expect((await applyCodeRun(app, id)).targets[0].path).toBe(target);
    expect(readFileSync(join(target, "app.ts"), "utf8")).toContain("changed");
    expect(readFileSync(join(target, "local-note.txt"), "utf8")).toBe("keep this");
    expect(readFileSync(join(web, "app.ts"), "utf8")).toContain("showOrder");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const file = await fetch(`${app.baseUrl}/api/runs/${id}/file?space=shop-web&path=app.ts`).then(r => r.json()) as { lines: string[] };
      expect(file.lines.join("\n")).toContain("changed = true");
    } finally { await server.close(); }
    sh(web, "worktree", "remove", "--force", target);
    sh(web, "branch", "-D", "feature/existing");
  });

  it("checks out an existing local target branch in a separate receiving worktree", async () => {
    sh(web, "branch", "feature/local");
    const { id, worktrees } = await finishedRun({ "shop-web": { "app.ts": "export const local = true;\n" } });
    await setRunOutput(app, id, { worktrees: worktrees.map(w => ({ ...w, targetBranch: "feature/local" })) });
    const target = (await applyCodeRun(app, id)).targets[0];
    expect(sh(target.path, "branch", "--show-current").trim()).toBe("feature/local");
    sh(web, "worktree", "remove", "--force", target.path);
    sh(web, "branch", "-D", "feature/local");
  });

  it("cleans newly prepared destinations when another repository fails preflight", async () => {
    sh(web, "update-ref", "refs/remotes/origin/feature/new-target", "HEAD");
    const { id, worktrees } = await finishedRun({
      "shop-web": { "app.ts": "export const changed = true;\n" },
      "shop-api": { "orders.ts": "export const changed = true;\n" },
    });
    await sql(app.db, "update runs set input=json_set(input,'$.fromBranches',json(?)) where id=?", JSON.stringify({ "shop-web": "origin/feature/new-target" }), id);
    const target = (await codeApplyTargets(app, id))[0];
    writeFileSync(join(api, "orders.ts"), "// local changes\n");
    await expect(applyCodeRun(app, id)).rejects.toThrow(/无法干净应用/);
    expect(existsSync(target.path)).toBe(false);
    expect(sh(web, "branch", "--list", "feature/new-target")).toBe("");
    expect(worktrees.every(w => existsSync(w.path))).toBe(true);
    expect(readFileSync(join(api, "orders.ts"), "utf8")).toContain("local changes");
    sh(api, "reset", "--hard", "HEAD");
    await discardCodeRun(app, id);
  });

  it("drops the index when a worktree is removed by hand, and on discard", async () => {
    const a = await finishedRun({ "shop-web": { "app.ts": "export function showOrder() {\n  return 3;\n}\n" } });
    await indexWorktree(app, a.id, a.worktrees[0]);
    sh(web, "worktree", "remove", "--force", a.worktrees[0].path);
    expect(await sweepWorktreeSpaces(app)).toBe(1);
    expect(await worktreeSpacesOf(app, a.id)).toEqual([]);

    const b = await finishedRun({ "shop-api": { "orders.ts": "export function listOrders() {\n  return [2];\n}\n" } });
    await indexWorktree(app, b.id, b.worktrees[0]);
    await discardCodeRun(app, b.id);
    expect(await worktreeSpacesOf(app, b.id)).toEqual([]);
    expect(existsSync(b.worktrees[0].path)).toBe(false);
    expect(sh(api, "branch", "--list", `omem/${b.id}`).trim()).toBe("");
  });

  it("drops a large index a slice at a time, and a restart finishes a drop cut short", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.ts`] = `export const v${i} = ${i};
`;
    const a = await finishedRun({ "shop-web": files });
    const { space } = await indexWorktree(app, a.id, a.worktrees[0]);
    const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from sources where space_id = ?", space))!.n;
    expect(await count()).toBe(6);
    setIndexSliceForTests(0);
    try {
      const done = dropWorktreeSpace(app, space);
      // The space is no longer the run's index, its rows go later.
      await until(async () => !(await worktreeSpacesOf(app, a.id)).length);
      expect(await findSpace(app, space)).not.toBeNull();
      expect(await worktreeSpacesOf(app, a.id)).toEqual([]);
      await Promise.all([done, dropWorktreeSpace(app, space)]);
      expect(await findSpace(app, space)).toBeNull();
      expect(await count()).toBe(0);

      // A drop the service did not finish (restarted halfway): the hourly look picks it up.
      const b = await finishedRun({ "shop-api": files });
      const wt = await indexWorktree(app, b.id, b.worktrees[0]);
      await sql(app.db, "update spaces set settings = json(?) where id = ?", JSON.stringify({ repo: "shop-api", base: "", dropping: new Date().toISOString() }), wt.space);
      expect((await expireOverlays(app)).dropped).toContain(wt.space);
      await dropWorktreeSpace(app, wt.space);
      expect(await findSpace(app, wt.space)).toBeNull();
      await discardCodeRun(app, a.id);
      await discardCodeRun(app, b.id);
    } finally {
      setIndexSliceForTests(null);
    }
  });
});
