import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repoRefsAsync, resolveRef, resolveRefAsync } from "../../../../src/core/git.ts";
import { createSpace, findSpace } from "../../../../src/core/spaces.ts";
import { all, run } from "../../../../src/core/db.ts";
import { dropWorktreeSpace, indexBranch, refreshBranchIndexes, sweepWorktreeSpaces } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { cleanItems } from "../../../../src/loops/coding/code-cleanup.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp, until } from "../../../helpers.ts";
import { setSpawnerDirectForTests } from "../../../../src/kernel/runs/spawner.ts";
// The execFile mock below lives in this process; git commands must start here, not in the spawner helper.
setSpawnerDirectForTests(true);

const calls = vi.hoisted(() => { vi.resetModules(); return [] as string[][]; });
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: (file: string, args: string[], ...rest: unknown[]) => {
    if (file === "git") calls.push(args);
    return Reflect.apply(actual.execFile, actual, [file, args, ...rest]);
  } };
});

const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd, encoding: "utf8" }).trim();
function repo() {
  const root = mkdtempSync(join(tmpdir(), "omem-refs-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "-b", "feature");
  git(root, "commit", "-q", "--allow-empty", "-m", "feature");
  return { root, base, tip: git(root, "rev-parse", "HEAD") };
}
afterEach(() => { calls.length = 0; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("批量 Git ref", () => {
  it("本地、origin、其他远端、tag、hash 和表达式与原解析一致", async () => {
    const { root, base, tip } = repo();
    git(root, "update-ref", "refs/remotes/origin/feature", base);
    git(root, "update-ref", "refs/remotes/origin/remote-only", tip);
    git(root, "update-ref", "refs/remotes/upstream/other", tip);
    git(root, "tag", "feature", base);
    git(root, "tag", "light", base);
    git(root, "tag", "-a", "annotated", "-m", "tag", tip);
    git(root, "tag", "-a", "nested", "-m", "nested", "annotated");
    git(root, "update-ref", "refs/remotes/origin/nested-remote", git(root, "rev-parse", "nested"));
    git(root, "tag", "nested-remote", base);
    const refs = await repoRefsAsync(root);
    expect(refs?.get("refs/tags/annotated")).toBe(tip);
    const names = ["feature", "refs/heads/feature", "origin/feature", "refs/remotes/origin/feature", "remote-only", "origin/remote-only", "upstream/other", "light", "annotated", "refs/tags/annotated", "nested", "nested-remote", tip, tip.slice(0, 10), "HEAD", "HEAD~1", "missing"];
    for (const name of names) expect(await resolveRefAsync(root, name, refs), name).toEqual(resolveRef(root, name));
    expect(await resolveRefAsync(root, "feature", refs)).toEqual({ ref: "refs/heads/feature", commit: tip });
    calls.length = 0;
    for (const name of ["feature", "origin/feature", "upstream/other", "annotated"]) await resolveRefAsync(root, name, refs);
    expect(calls).toHaveLength(0);
    git(root, "branch", "late", base);
    expect(await resolveRefAsync(root, "late", refs)).toEqual(resolveRef(root, "late"));
    expect(calls.some((args) => args.includes("--verify"))).toBe(true);
  });

  it("列举失败时回退到异步单个解析", async () => {
    const { root } = repo();
    expect(await repoRefsAsync(join(root, "missing"))).toBeNull();
    expect(await resolveRefAsync(root, "feature", null)).toEqual(resolveRef(root, "feature"));
  });

  it("刷新与清扫每个共享仓库只列举一次，批量读取保留过滤和相对路径", async () => {
    const { root } = repo();
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "text.ts"), "export const message = '中文内容';\n");
    writeFileSync(join(root, "empty.ts"), "");
    writeFileSync(join(root, "binary.ts"), Buffer.from([65, 0, 66]));
    writeFileSync(join(root, "large.ts"), "x".repeat(1_000_001));
    const odd = process.platform !== "win32" ? "line\nbreak.ts" : "space name.ts";
    writeFileSync(join(root, odd), "export const odd = true;\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "files");
    git(root, "branch", "second");
    const app = await testApp();
    try {
      await createSpace(app, { id: "repo", name: "项目 A", kind: "repo", rootPath: root });
      await createSpace(app, { id: "sub", name: "子目录", kind: "repo", rootPath: join(root, "sub") });
      const index = await indexBranch(app, "repo", "feature", { base: "main" });
      expect(index.files).toBe(2);
      expect(await all<{ uri: string; text: string }>(app.db, "select uri, text from sources where space_id = ?", index.space)).toEqual(expect.arrayContaining([
        { uri: "sub/text.ts", text: "export const message = '中文内容';\n" }, { uri: odd, text: "export const odd = true;\n" },
      ]));
      expect(calls.filter((args) => args.includes("--batch-check"))).toHaveLength(1);
      expect(calls.filter((args) => args.includes("--batch"))).toHaveLength(1);
      const sub = await indexBranch(app, "sub", "second", { base: "main" });
      calls.length = 0;
      await refreshBranchIndexes(app);
      expect(calls.filter((args) => args[0] === "for-each-ref")).toHaveLength(1);
      expect(calls.filter((args) => args.includes("--verify"))).toHaveLength(0);
      calls.length = 0;
      expect(await sweepWorktreeSpaces(app)).toBe(0);
      expect(calls.filter((args) => args[0] === "for-each-ref")).toHaveLength(1);
      git(root, "checkout", "-q", "main");
      git(root, "branch", "-D", "feature", "second");
      expect(await sweepWorktreeSpaces(app)).toBe(2);
      expect(await until(async () => !await findSpace(app, index.space) && !await findSpace(app, sub.space))).toBe(true);
    } finally { app.db.close(); }
  });

  it("后台丢弃等待工作树删除，命令运行时计时器可以执行", async () => {
    const { root, base } = repo();
    const app = await testApp();
    try {
      await createSpace(app, { id: "repo", name: "项目 A", kind: "repo", rootPath: root });
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "repo", title: "修改代码", input: { repos: ["repo"] } });
      const path = join(root, "worktree");
      git(root, "worktree", "add", "-q", "-b", "work", path);
      await setRunOutput(app, r.id, { worktrees: [{ space: "repo", path, branch: "work", base }] });
      await run(app.db, "update runs set status='done' where id=?", r.id);
      let ticked = false;
      const timer = setTimeout(() => { ticked = true; }, 0);
      const result = await cleanItems(app, [{ kind: "discard", run: r.id, title: r.title, space: "repo", path, changed: 0 }]);
      clearTimeout(timer);
      expect(ticked).toBe(true);
      expect(result).toEqual({ done: [`丢弃交办 ${r.id}`], failed: [] });
      expect((await getRun(app, r.id)).output.discardedAt).toBeTruthy();
      expect(git(root, "branch", "--list", "work")).toBe("");
      expect(calls.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(true);
    } finally { app.db.close(); }
  });

  it("重启中断的合并关系检查仍能把引用移到基线材料", async () => {
    const { root } = repo();
    writeFileSync(join(root, "note.ts"), "export const note = true;\n");
    git(root, "add", "note.ts");
    git(root, "commit", "-q", "-m", "note");
    const app = await testApp();
    try {
      await createSpace(app, { id: "repo", name: "项目 A", kind: "repo", rootPath: root });
      const index = await indexBranch(app, "repo", "feature", { base: "main" });
      git(root, "checkout", "-q", "main");
      git(root, "merge", "-q", "feature");
      const { upsertSource, getSource } = await import("../../../../src/context/sources/store.ts");
      const source = await upsertSource(app, { spaceId: "repo", uri: "note.ts", title: "note.ts", kind: "code", text: "export const note = true;\n" });
      const copy = (await all<{ id: string }>(app.db, "select id from sources where space_id = ?", index.space))[0].id;
      await run(app.db, "update spaces set settings = ? where id = ?", JSON.stringify({ repo: "repo", base: index.base, dropping: new Date().toISOString(), mergeCheck: { branch: "feature", commit: index.commit, baseRef: "main" } }), index.space);
      await dropWorktreeSpace(app, index.space);
      expect((await getSource(app, copy)).id).toBe(source.id);
    } finally { app.db.close(); }
  });
});
