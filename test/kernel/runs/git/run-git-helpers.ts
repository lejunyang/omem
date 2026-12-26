import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { testApp } from "../../../helpers.ts";

export const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
export const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true,
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0" } }).trim();
export function commit(cwd: string, message = "更新功能", name = "feature.txt") {
  writeFileSync(join(cwd, name), message);
  git(cwd, ["add", "--", name]);
  execFileSync("git", ["-c", "core.hooksPath=", "-c", "user.name=omem", "-c", "user.email=omem@example.com", "commit", "-q", "--file=-"],
    { cwd, encoding: "utf8", input: message, windowsHide: true });
  return git(cwd, ["rev-parse", "HEAD"]);
}
export async function gitFixture() {
  const app = await testApp();
  const workspace = join(app.home, "workspace");
  mkdirSync(workspace);
  git(workspace, ["init", "-q", "-b", "main"]);
  const base = commit(workspace, "初始内容");
  git(workspace, ["checkout", "-qb", "feat/task"]);
  git(workspace, ["branch", "private-branch"]);
  git(workspace, ["update-ref", "refs/remotes/origin/private", base]);
  git(workspace, ["tag", "private-tag"]);
  await createSpace(app, { id: "repo", name: "项目 A", kind: "repo", rootPath: workspace });
  const id = (await createRun(app, { userId: "owner", kind: "code", title: "编码", spaceId: "repo" })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  await setRunOutput(app, id, { worktrees: [{ space: "repo", path: workspace, branch: "feat/task", base, commits: true }] });
  app.config.agents.cloudTools.git = true;
  return { app, workspace, id, base };
}
