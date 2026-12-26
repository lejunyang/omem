import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { remoteKey } from "../../../../src/kernel/base/repositories.ts";
import { relinkRepoSpace } from "../../../../src/loops/coding/branch/repo-relink.ts";
import { cleanupCandidates } from "../../../../src/loops/coding/code-cleanup.ts";
import { run as sql } from "../../../../src/core/db.ts";
import { createSpace, getSpace, listSpaces } from "../../../../src/core/spaces.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env });

// One repository, two checkouts: the space's, and the owner's own clone elsewhere (other remote form).
const base = mkdtempSync(join(tmpdir(), "omem-cw-"));
const first = join(base, "shop");
mkdirSync(first);
git(first, "init", "-q", "-b", "main");
writeFileSync(join(first, "app.ts"), "export const a = 1;\n");
git(first, "add", "-A");
git(first, "commit", "-q", "-m", "init");
git(first, "remote", "add", "origin", "git@example.com:Team/shop.git");
const second = join(base, "my-shop");
git(base, "clone", "-q", first, second);
git(second, "remote", "set-url", "origin", "https://example.com/team/shop");
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await callTool(ctx, name, args);
  if (r.isError) throw new Error(r.text);
  return r.text;
};

describe("delegation workspaces from the assistant", () => {
  it("protects a checkout during review and when 500 newer runs precede its record", async () => {
    const root = join(base, "another");
    git(base, "clone", "-q", first, root);
    await createSpace(app, { id: "another", kind: "repo", name: "示例仓库", rootPath: root });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "another", title: "改按钮", input: { repos: ["another"] } });
    const path = join(app.runsDir, r.id, "work", "another");
    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
    await setRunOutput(app, r.id, { worktrees: [{ space: "another", path, branch: "", base: git(root, "rev-parse", "HEAD").trim() }] });
    await sql(app.db, "update runs set status='done' where id=?", r.id);
    const scan = () => cleanupCandidates(app, { spaces: new Set(["another"]), userId: null, runIds: [r.id] });
    const review = await createRun(app, { userId: "owner", kind: "review", spaceId: "another", title: "再审", input: { codeRunId: r.id } });
    const busy = await scan();
    expect.soft(busy.items).toEqual([]);
    expect.soft(busy.running.map(x => x.run)).toEqual([r.id]);
    await sql(app.db, "update runs set status='done' where id=?", review.id);
    const newer = Array.from({ length: 500 }, (_, i) => `later-${i}`);
    await sql(app.db, `insert into runs(id,kind,status,created_at,user_id) values ${newer.map(() => "(?, 'code', 'done', '2099-01-01', 'owner')").join(",")}`, ...newer);
    expect((await scan()).items).toMatchObject([{ run: r.id, kind: "discard" }]);
    await sql(app.db, "update runs set status='running' where id=?", r.id);
    expect((await scan()).items).toEqual([]);
    await sql(app.db, "update runs set status='done' where id=?", r.id);
    await call("clean_code_runs", { run_ids: [r.id], confirm: true });
    expect(existsSync(path)).toBe(false);
    await sql(app.db, `delete from runs where id in (${newer.map(() => "?").join(",")})`, ...newer);
  });

  it("treats one repository's https and ssh remotes as the same", () => {
    expect(remoteKey("git@example.com:Team/shop.git")).toBe("example.com/team/shop");
    expect(remoteKey("https://example.com/team/shop")).toBe("example.com/team/shop");
    expect(remoteKey("ssh://git@example.com:22/team/shop.git/")).toBe("example.com/team/shop");
    expect(remoteKey("https://example.com/team/other.git")).not.toBe("example.com/team/shop");
  });

  it("finds the space of another checkout of the same repository instead of making a new one", async () => {
    await call("connect_repository", { repository: first, id: "shop", name: "商城" });
    const spaces = (await listSpaces(app)).length;
    const text = await call("connect_repository", { repository: second });
    expect(text).toContain("已经有空间 shop");
    expect(text).toContain("relink: true");
    expect((await listSpaces(app)).length).toBe(spaces);
    expect((await getSpace(app, "shop")).rootPath).toBe(realpathSync(first));
  });

  it("sets the setup command; the workspaces themselves need no settings", async () => {
    const text = await call("set_code_workspaces", { space: "shop", setup_command: "pnpm install" });
    expect(text).toContain("准备命令：pnpm install");
    expect((await getSpace(app, "shop")).settings).toMatchObject({ setupCommand: "pnpm install" });
    expect(await call("set_code_workspaces", { space: "shop", setup_command: "" })).toContain("准备命令：不准备（自动）");
    expect((await getSpace(app, "shop")).settings.setupCommand).toBeUndefined();
  });

  it("lists what delegations left behind, cleans only what the owner agreed to, then lets the space move", async () => {
    // A finished, unapplied delegation with a change in its worktree.
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "改按钮", input: { task: "改按钮", repos: ["shop"] } });
    const work = join(app.runsDir, r.id, "work", "shop");
    git(first, "worktree", "add", "-q", "-b", `omem/${r.id}`, work, "HEAD");
    writeFileSync(join(work, "app.ts"), "export const a = 2;\n");
    await setRunOutput(app, r.id, { worktrees: [{ space: "shop", path: work, branch: `omem/${r.id}`, base: git(first, "rev-parse", "HEAD").trim() }] });
    await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
    // A worktree under the runs directory whose delegation is gone.
    const stray = join(app.runsDir, "r-gone", "work", "shop");
    git(first, "worktree", "add", "-q", "--detach", stray, "HEAD");

    await expect(call("connect_repository", { repository: second, space: "shop", relink: true })).rejects.toThrow(new RegExp(r.id));

    const listed = await call("clean_code_runs", {});
    expect(listed).toContain(`[没应用的交办] ${r.id}`);
    expect(listed).toContain("改了 1 个文件");
    expect(listed).toContain("[遗留工作区] r-gone");
    expect(existsSync(work)).toBe(true);
    await expect(call("clean_code_runs", { confirm: true })).rejects.toThrow(/run_ids/);

    // Only the delegation the owner agreed to.
    await call("clean_code_runs", { confirm: true, run_ids: [r.id] });
    expect(existsSync(work)).toBe(false);
    expect((await getRun(app, r.id)).output.discardedAt).toBeTruthy();
    expect(git(first, "branch", "--list", `omem/${r.id}`).trim()).toBe("");
    expect(existsSync(stray)).toBe(true);
    await call("clean_code_runs", { confirm: true, run_ids: ["r-gone"] });
    expect(existsSync(stray)).toBe(false);
    expect(await call("clean_code_runs", {})).toContain("没有可清理");

    const moved = await call("connect_repository", { repository: second, space: "shop", relink: true });
    expect(moved).toContain("改为关联");
    expect((await getSpace(app, "shop")).rootPath).toBe(realpathSync(second));
  });

  it("moves the space to another clone once unapplied work is let go, and only to the same repository", async () => {
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "改标题", input: { task: "改标题", repos: ["shop"] } });
    const work = join(app.runsDir, r.id, "work", "shop");
    git(second, "worktree", "add", "-q", "-b", `omem/${r.id}`, work, "HEAD");
    await setRunOutput(app, r.id, { worktrees: [{ space: "shop", path: work, branch: `omem/${r.id}`, base: git(second, "rev-parse", "HEAD").trim() }] });
    await sql(app.db, "update runs set status = 'done' where id = ?", r.id);

    const asked = await relinkRepoSpace(app, "shop", first);
    expect(asked).toEqual({ done: false, pending: [{ run: r.id, title: "改标题" }] });
    expect((await getSpace(app, "shop")).rootPath).toBe(realpathSync(second));

    const done = await relinkRepoSpace(app, "shop", first, { discard: true });
    expect(done).toMatchObject({ done: true, root: realpathSync(first), discarded: [r.id] });
    expect((await getRun(app, r.id)).output.discardedAt).toBeTruthy();
    expect(existsSync(work)).toBe(false);

    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-q");
    git(other, "remote", "add", "origin", "https://example.com/team/other.git");
    await expect(relinkRepoSpace(app, "shop", other)).rejects.toThrow(/不是同一个/);
  });
});
