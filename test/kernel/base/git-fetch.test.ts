import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBranch, fetchBranchAsync } from "../../../src/core/git.ts";
import { setSpawnerDirectForTests } from "../../../src/kernel/runs/spawner.ts";
// The execFile mock below lives in this process; git commands must start here, not in the spawner helper.
setSpawnerDirectForTests(true);

const control = vi.hoisted(() => {
  // setup.ts already imports git.ts; reload it so the process boundary below is mocked.
  vi.resetModules();
  return {
    actions: new Map<string, { wait?: Promise<void>; error?: string; timeout?: boolean }[]>(),
    calls: [] as { cwd: string; timeout: number | undefined }[],
    active: 0,
    maxActive: 0,
    failCommonDir: false,
  };
});

// Keep real local Git operations; only delay completion or inject failures at the process boundary.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, args: string[], opts: import("node:child_process").ExecFileOptionsWithStringEncoding,
      callback: (error: import("node:child_process").ExecFileException | null, stdout: string, stderr: string) => void) => {
      if (control.failCommonDir && args.includes("--git-common-dir")) {
        return actual.execFile(process.execPath, ["-e", "process.exitCode = 1"], opts, callback);
      }
      if (file !== "git" || args[0] !== "fetch") return actual.execFile(file, args, opts, callback);
      const cwd = String(opts.cwd);
      const action = control.actions.get(cwd)?.shift();
      control.calls.push({ cwd, timeout: opts.timeout });
      control.maxActive = Math.max(control.maxActive, ++control.active);
      const done: typeof callback = (error, stdout, stderr) => {
        const finish = () => { control.active--; callback(error, stdout, stderr); };
        if (action?.wait) void action.wait.then(finish);
        else finish();
      };
      if (action?.timeout) return actual.execFile(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], opts, done);
      if (action?.error) return actual.execFile(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(action.error)}); process.exitCode = 1`], opts, done);
      return actual.execFile(file, args, opts, done);
    },
    spawnSync: (file: string, args: string[], opts: import("node:child_process").SpawnSyncOptionsWithStringEncoding) => {
      if (file !== "git" || args[0] !== "fetch") return actual.spawnSync(file, args, opts);
      control.calls.push({ cwd: String(opts.cwd), timeout: opts.timeout });
      const action = control.actions.get(String(opts.cwd))?.shift();
      if (action?.error) return actual.spawnSync(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(action.error)}); process.exitCode = 1`], opts);
      return actual.spawnSync(file, args, opts);
    },
  };
});

const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
  cwd, encoding: "utf8", windowsHide: true,
}).trim();

function repo() {
  const root = mkdtempSync(join(tmpdir(), "omem-fetch-"));
  dirs.push(root);
  const remote = join(root, "remote.git");
  const writer = join(root, "writer");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, writer);
  git(writer, "commit", "-q", "--allow-empty", "-m", "initial");
  git(writer, "push", "-q", "origin", "main");
  git(root, "clone", "-q", remote, clone);
  const old = git(clone, "rev-parse", "origin/main");
  git(writer, "commit", "-q", "--allow-empty", "-m", "update");
  git(writer, "push", "-q", "origin", "main");
  return { root, remote, clone, old, tip: git(writer, "rev-parse", "HEAD") };
}

function hold(clone: string) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  control.actions.set(clone, [{ wait }]);
  return release;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  control.actions.clear();
  control.calls.length = 0;
  control.active = control.maxActive = 0;
  control.failCommonDir = false;
});

describe("fetch 按共享 Git 目录排队", () => {
  it("同一个克隆并发取十次：全部成功，引用更新且同一时刻只有一次 fetch", async () => {
    const { clone, old, tip } = repo();
    expect(git(clone, "rev-parse", "origin/main")).toBe(old);
    const results = await Promise.all(Array.from({ length: 10 }, () => fetchBranchAsync(clone, "main")));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(git(clone, "rev-parse", "origin/main")).toBe(tip);
    expect(control.calls).toHaveLength(10);
    expect(control.maxActive).toBe(1);
  });

  it("两个不同克隆互不等待：一个延迟完成，另一个先取完", async () => {
    const { root, remote, clone, tip } = repo();
    const other = join(root, "other");
    git(root, "clone", "-q", remote, other);
    const release = hold(clone);
    let slowDone = false;
    const slow = fetchBranchAsync(clone, "main").then((result) => { slowDone = true; return result; });
    await vi.waitFor(() => expect(control.calls).toHaveLength(1));
    const fast = fetchBranchAsync(other, "main");
    try {
      expect((await fast).ok).toBe(true);
      expect(slowDone).toBe(false);
      expect(git(other, "rev-parse", "origin/main")).toBe(tip);
      expect(control.maxActive).toBe(2);
    } finally {
      release();
      await Promise.all([slow, fast]);
    }
    expect((await slow).ok).toBe(true);
  });

  it("一次真实进程超时后，队列里的下一次继续并更新引用", async () => {
    const { clone, tip } = repo();
    control.actions.set(clone, [{ timeout: true }]);
    const first = fetchBranchAsync(clone, "main", 500);
    await vi.waitFor(() => expect(control.calls).toHaveLength(1));
    const second = fetchBranchAsync(clone, "main", 5000);
    const [failed, success] = await Promise.all([first, second]);
    expect(failed.ok).toBe(false);
    expect(failed.stderr).toContain("Command failed");
    expect(success.ok).toBe(true);
    expect(control.calls.map((call) => call.timeout)).toEqual([500, 5000]);
    expect(control.maxActive).toBe(1);
    expect(git(clone, "rev-parse", "origin/main")).toBe(tip);
  });

  it("主目录、worktree 和目录别名共用队列", async () => {
    const { root, clone, tip } = repo();
    const worktree = join(root, "worktree");
    const alias = join(root, "alias");
    git(clone, "worktree", "add", "-q", "-b", "work", worktree);
    symlinkSync(clone, alias, process.platform === "win32" ? "junction" : "dir");
    const release = hold(clone);
    const first = fetchBranchAsync(clone, "main");
    await vi.waitFor(() => expect(control.calls).toHaveLength(1));
    const others = [fetchBranchAsync(worktree, "origin/main"), fetchBranchAsync(relative(process.cwd(), alias), "refs/heads/main")];
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(control.calls).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first, ...others]);
    }
    expect((await Promise.all([first, ...others])).every((result) => result.ok)).toBe(true);
    expect(control.maxActive).toBe(1);
    expect(git(worktree, "rev-parse", "origin/main")).toBe(tip);
  });

  it("读不到共享 Git 目录时，按规范化的仓库路径排队", async () => {
    const { clone } = repo();
    control.failCommonDir = true;
    const release = hold(clone);
    const first = fetchBranchAsync(clone, "main");
    await vi.waitFor(() => expect(control.calls).toHaveLength(1));
    const second = fetchBranchAsync(relative(process.cwd(), clone), "main");
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(control.calls).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect((await second).ok).toBe(true);
    expect(control.maxActive).toBe(1);
  });

  it("普通 fetch 失败保持原错误、不重试，后面的请求照常执行", async () => {
    const { clone, tip } = repo();
    const release = hold(clone);
    const first = fetchBranchAsync(clone, "missing");
    let second: ReturnType<typeof fetchBranchAsync> | undefined;
    try {
      await vi.waitFor(() => expect(control.calls).toHaveLength(1));
      second = fetchBranchAsync(clone, "main");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(control.calls).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    const [failed, success] = await Promise.all([first, second!]);
    expect(failed.ok).toBe(false);
    expect(failed.stderr).toContain("couldn't find remote ref refs/heads/missing");
    expect(success.ok).toBe(true);
    expect(control.calls).toHaveLength(2);
    expect(git(clone, "rev-parse", "origin/main")).toBe(tip);
  });
});

describe.each(["同步", "异步"] as const)("%s fetch 撞锁重试", (mode) => {
  const fetch = (dir: string, name: string) => mode === "同步" ? fetchBranch(dir, name) : fetchBranchAsync(dir, name);
  const lockError = "error: cannot lock ref 'refs/remotes/origin/main': is at new but expected old\n";

  it("撞锁后重试一次，引用取到远端新提交", async () => {
    const { clone, tip } = repo();
    control.actions.set(clone, [{ error: lockError }]);
    expect((await fetch(clone, "main")).ok).toBe(true);
    expect(control.calls).toHaveLength(2);
    expect(git(clone, "rev-parse", "origin/main")).toBe(tip);
  });

  it("第二次仍撞锁就返回该错误，最多取两次", async () => {
    const { clone } = repo();
    control.actions.set(clone, [{ error: lockError }, { error: lockError }]);
    expect(await fetch(clone, "main")).toEqual({ ok: false, stdout: "", stderr: lockError });
    expect(control.calls).toHaveLength(2);
  });

  it("其他错误原样返回，不重试", async () => {
    const { clone } = repo();
    const error = "fatal: repository unavailable\n";
    control.actions.set(clone, [{ error }]);
    expect(await fetch(clone, "main")).toEqual({ ok: false, stdout: "", stderr: error });
    expect(control.calls).toHaveLength(1);
  });

  it("没有 origin 保持原来的报错", async () => {
    const { clone } = repo();
    git(clone, "remote", "remove", "origin");
    expect(await fetch(clone, "main")).toEqual({ ok: false, stdout: "", stderr: "没有名为 origin 的远端" });
    expect(control.calls).toHaveLength(0);
  });
});
