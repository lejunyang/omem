import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyCodeRun } from "../../../src/loops/coding/code.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../src/core/db.ts";
import { git } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";

function sh(cwd: string, ...args: string[]) {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(r.stderr);
  return r.stdout.trim();
}
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  sh(cwd, "add", file);
  sh(cwd, "commit", "-qm", file);
};

/** A repository with origin and a work branch `feat/refund` cut from main, one commit on it. */
async function repo(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  const root = join(app.home, id);
  const remote = join(app.home, `${id}.git`);
  mkdirSync(root);
  mkdirSync(remote);
  sh(remote, "init", "--bare", "-q");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.name", "Example");
  sh(root, "config", "user.email", "example@example.com");
  commit(root, "a.txt");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "push", "-q", "origin", "main");
  const base = sh(root, "rev-parse", "HEAD");
  sh(root, "branch", "feat/refund");
  sh(root, "worktree", "add", "-q", join(app.home, `${id}-wt`), "feat/refund");
  commit(join(app.home, `${id}-wt`), `${id}.txt`);
  await createSpace(app, { id, name: id, kind: "repo", rootPath: root });
  return { space: id, path: join(app.home, `${id}-wt`), branch: "feat/refund", base, start: base, commits: true, newBranch: true, cutFrom: "main" };
}

describe("confirming a delegation across repositories", () => {
  it("pushes only the repositories picked and leaves the others' branches as they are", async () => {
    const app = await testApp();
    const web = await repo(app, "shop-web");
    const api = await repo(app, "shop-api");
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-web", title: "退款状态", input: { task: "退款状态", repos: ["shop-web", "shop-api"] } });
    await setRunOutput(app, r.id, { worktrees: [web, api] });
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    const apiTip = sh(join(app.home, "shop-api"), "rev-parse", "feat/refund");

    await expect(applyCodeRun(app, r.id, { spaces: ["shop-other"] })).rejects.toThrow(/没有改到 shop-other/);
    await expect(applyCodeRun(app, r.id, { spaces: [] })).rejects.toThrow(/至少选一个/);

    const res = await applyCodeRun(app, r.id, { spaces: ["shop-web"] }) as Awaited<ReturnType<typeof applyCodeRun>> & { pushed: { space: string }[]; notes: string[] };
    expect(res.pushed.map((p) => p.space)).toEqual(["shop-web"]);
    expect(res.notes.join("\n")).toMatch(/shop-api：没动/);
    expect(sh(join(app.home, "shop-web.git"), "branch", "--list", "feat/refund")).toContain("feat/refund");
    expect(sh(join(app.home, "shop-api.git"), "branch", "--list", "feat/refund")).toBe("");
    // The repository left alone keeps its branch and commit.
    expect(sh(join(app.home, "shop-api"), "rev-parse", "feat/refund")).toBe(apiTip);
    expect((await getRun(app, r.id)).output.appliedAt).toBeTruthy();
  });

  // The fetch and push are awaited now: a second confirmation (the card and the page together) must not start beside the first.
  it("refuses a second confirmation while the first is still pushing", async () => {
    const app = await testApp();
    const web = await repo(app, "shop-web");
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-web", title: "退款状态", input: { task: "退款状态" } });
    await setRunOutput(app, r.id, { worktrees: [web] });
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    const first = applyCodeRun(app, r.id);
    await expect(applyCodeRun(app, r.id)).rejects.toThrow(/正在推送/);
    expect((await first as { pushed: { space: string }[] }).pushed.map((p) => p.space)).toEqual(["shop-web"]);
    await expect(applyCodeRun(app, r.id)).rejects.toThrow(/已经确认过/);
  });

  // A commit pushed earlier (先推上去验证) and then amended here: origin only holds an older copy of the same change.
  it("pushes over origin's older copies of amended commits on its own branch, and refuses real remote changes", async () => {
    const app = await testApp();
    const web = await repo(app, "shop-web");
    sh(web.path, "push", "-q", "origin", "feat/refund");
    sh(web.path, "commit", "-q", "--amend", "-m", "shop-web.txt\n\nOmem-Task: T1");
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-web", title: "退款状态", input: { task: "退款状态" } });
    await setRunOutput(app, r.id, { worktrees: [web] });
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    const res = await applyCodeRun(app, r.id) as { pushed: { forced?: boolean; rewritten?: number }[]; notes: string[] };
    expect(res.pushed[0]).toMatchObject({ forced: true, rewritten: 1 });
    expect(res.notes.join("\n")).toMatch(/1 个提交是本地提交改写前的旧版本/);
    expect(sh(join(app.home, "shop-web.git"), "rev-parse", "feat/refund")).toBe(sh(join(app.home, "shop-web"), "rev-parse", "feat/refund"));

    // Someone else's commit on origin is a change the work branch lacks: still refused, and named.
    const api = await repo(app, "shop-api");
    sh(api.path, "push", "-q", "origin", "feat/refund");
    const other = join(app.home, "shop-api-other");
    sh(app.home, "clone", "-q", "-b", "feat/refund", join(app.home, "shop-api.git"), other);
    sh(other, "config", "user.name", "Example");
    sh(other, "config", "user.email", "example@example.com");
    commit(other, "colleague.txt");
    sh(other, "push", "-q", "origin", "feat/refund");
    sh(api.path, "commit", "-q", "--amend", "-m", "shop-api.txt\n\nOmem-Task: T1");
    const r2 = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款接口", input: { task: "退款接口" } });
    await setRunOutput(app, r2.id, { worktrees: [api] });
    await run(app.db, "update runs set status = 'done' where id = ?", r2.id);
    await expect(applyCodeRun(app, r2.id)).rejects.toThrow(/有本地没有的改动.*colleague\.txt/);
  });
});
