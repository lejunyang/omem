import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// Loaded first: the flow modules import each other in a cycle that a later first import of delivery.ts trips over.
import "../../../src/loops/flows/plugins/gates.ts";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { afterWorkCompleted, checkWatch, getWatch, tickCiWatches, watchPush, watchesOfRoot } from "../../../src/loops/coding/checks/code-ci.ts";
import { actCodeGit, readCodeGit } from "../../../src/loops/coding/branch/code-git.ts";
import { listTasks, setWorkState } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { createRun, getRun, runEvents, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, OWNER } from "../../../src/core/users.ts";
import { ciProviders } from "../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import type { CiStatus } from "../../../src/kernel/modules/plugins/types.ts";
import { testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
let next: (CiStatus | Error)[] = [];
let calls = 0;
function provider() {
  ciProviders.set("fake:ci", {
    plugin: "fake", spaces: [],
    def: {
      id: "ci", label: "假 CI",
      match: (url: string) => (/ci\.example\.org\/(.+?)(\.git)?$/.exec(url)?.[1] ?? null),
      async status() {
        calls++;
        const s = next.shift() ?? { state: "pending", checks: [{ name: "test", state: "pending" }] };
        if (s instanceof Error) throw s;
        return s;
      },
    },
    context: (_app, userId, spaceId, signal) => ({ userId, spaceId, signal, connection: async () => null }),
  });
}
const failed = (signature = "CI/test/npm test", cause: "code" | "infra" | "unknown" = "code"): CiStatus => ({
  state: "failure", url: "https://ci.example.org/acme/app/commit/x",
  checks: [{ name: "test", state: "failure" }, { name: "lint", state: "success" }],
  failure: { summary: "### CI / test\n```\nexpected 3 to be 2\n```", signature, cause },
});
const passed: CiStatus = { state: "success", checks: [{ name: "test", state: "success" }] };

async function repo(app: App, remote = "https://ci.example.org/acme/app.git") {
  const dir = mkdtempSync(join(tmpdir(), "omem-ci-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", remote);
  await createSpace(app, { id: "shop", name: "商城", kind: "repo", rootPath: dir });
  return dir;
}
/** A task-driven delegation on branch feat/x, its one round done. */
async function delegation(app: App, opts: { applied?: boolean; userId?: string } = {}) {
  const r = await createRun(app, { kind: "code", spaceId: "shop", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop"], taskMode: true, reviewTier: "完整", checkCommand: "npm test" }, userId: opts.userId ?? OWNER });
  await run(app.db, "update runs set status = 'done' where id = ?", r.id);
  await setRunOutput(app, r.id, { worktrees: [{ space: "shop", branch: "feat/x", targetBranch: "feat/x", path: join(tmpdir(), "gone"), commits: true }], ...(opts.applied ? { appliedAt: new Date().toISOString(), pushed: [{ space: "shop", branch: "feat/x", head: "a".repeat(40) }] } : {}) });
  return getRun(app, r.id);
}
/** As if the watch was made `minutes` ago and is due now. */
async function age(app: App, id: string, minutes: number) {
  await run(app.db, "update ci_watches set created_at = ?, next_check_at = ? where id = ?", new Date(Date.now() - minutes * 60_000).toISOString(), new Date(Date.now() - 1000).toISOString(), id);
}
const sha = (c: string) => c.repeat(40);

let app: App;
beforeEach(async () => {
  app = await testApp();
  next = [];
  calls = 0;
  provider();
});
afterEach(() => { ciProviders.delete("fake:ci"); });

describe("推送后盯 CI", () => {
  it("推送后建 watch、同一提交不重复、认不出的远端不盯，结果写回交办", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    expect(w).toMatchObject({ state: "watching", repo: "acme/app", rootRunId: r.id, attempt: 0 });
    expect(Date.parse(w.nextCheckAt) - Date.now()).toBeGreaterThan(10_000);
    expect(await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] })).toEqual([expect.objectContaining({ id: w.id })]);
    expect(await all(app.db, "select id from ci_watches")).toHaveLength(1);
    expect((await getRun(app, r.id)).output.ci).toEqual([expect.objectContaining({ id: w.id, state: "watching", branch: "feat/x" })]);
    expect((await runEvents(app, r.id)).some((e) => JSON.stringify(e.data).includes("开始盯 acme/app feat/x"))).toBe(true);

    const app2 = await testApp();
    await createSpace(app2, { id: "other", name: "别的", kind: "repo", rootPath: mkdtempSync(join(tmpdir(), "omem-ci-none-")) });
    expect(await watchPush(app2, { userId: OWNER, pushed: [{ space: "other", branch: "main", head: sha("b") }] })).toEqual([]);
  });

  it("同一提交在不同用户、分支和交办中各自跟踪，手动推送不互相取消", async () => {
    await repo(app);
    await createUser(app, { id: "member-a", name: "成员 A" });
    await createUser(app, { id: "member-b", name: "成员 B" });
    const manual = async (userId: string, branch: string, head: string) =>
      (await watchPush(app, { userId, manual: true, pushed: [{ space: "shop", branch, head }] }))[0];
    const a = await manual("member-a", "feat/a", sha("a"));
    const b = await manual("member-b", "feat/a", sha("a"));
    const otherBranch = await manual("member-a", "feat/b", sha("a"));
    expect(b).toMatchObject({ userId: "member-b", branch: "feat/a" });
    expect(otherBranch).toMatchObject({ userId: "member-a", branch: "feat/b" });
    expect(new Set([a.lineage, b.lineage, otherBranch.lineage]).size).toBe(3);
    const later = await manual("member-b", "feat/a", sha("b"));
    expect(later.lineage).toBe(b.lineage);
    expect((await getWatch(app, b.id)).state).toBe("stopped");
    expect((await getWatch(app, a.id)).state).toBe("watching");
    const work = await delegation(app, { userId: "member-a" });
    const [w] = await watchPush(app, { userId: "member-a", runId: work.id, pushed: [{ space: "shop", branch: "feat/a", head: sha("a") }] });
    expect(w.rootRunId).toBe(work.id);
    expect((await watchesOfRoot(app, work.id)).map(x => x.id)).toEqual([w.id]);
  });

  it("退避、出错指数退避、没有检查当作没有 CI、等太久放弃并告诉本人", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    await age(app, w.id, 1);
    let x = await checkWatch(app, w.id);
    const wait = (v: typeof x) => Math.round((Date.parse(v.nextCheckAt) - Date.now()) / 1000);
    expect(x.state).toBe("watching");
    expect(wait(x)).toBeGreaterThanOrEqual(28);
    expect(wait(x)).toBeLessThanOrEqual(30);
    x = await checkWatch(app, w.id);
    expect(wait(x)).toBeGreaterThan(55);
    next = [new Error("HTTP 502"), new Error("HTTP 502")];
    x = await checkWatch(app, w.id);
    expect(x).toMatchObject({ errors: 1, note: "HTTP 502" });
    expect(wait(x)).toBeGreaterThan(55);
    x = await checkWatch(app, w.id);
    expect(x.errors).toBe(2);
    expect(wait(x)).toBeGreaterThan(115);
    await age(app, w.id, 181);
    x = await checkWatch(app, w.id);
    expect(x.state).toBe("gave-up");
    expect(await one(app.db, "select 1 from audit_events where action = 'code.ci.gave-up'")).toBeTruthy();
    expect(await one(app.db, "select title from notifications where title like 'CI 等太久了%'")).toBeTruthy();

    const [n] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("b") }] });
    next = [{ state: "none", checks: [] }, { state: "none", checks: [] }];
    await age(app, n.id, 2);
    expect((await checkWatch(app, n.id)).state).toBe("watching");
    await age(app, n.id, 11);
    expect((await checkWatch(app, n.id)).state).toBe("none");
  });

  it("通过后写回交办、安静地通知推送的人", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    next = [passed];
    await age(app, w.id, 1);
    expect((await checkWatch(app, w.id)).state).toBe("passed");
    expect((await getRun(app, r.id)).output.ci).toEqual([expect.objectContaining({ state: "passed", checks: 1, failed: 0 })]);
    const n = (await one<{ context: string }>(app.db, "select context from notifications where title like 'CI 通过%'"))!;
    expect(JSON.parse(n.context).urgency).toBe("later");
  });

  it("开着的交办：失败变成待做项，watch 记 fixing、轮数加一", async () => {
    await repo(app);
    const r = await delegation(app);
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    next = [failed()];
    await age(app, w.id, 1);
    const x = await checkWatch(app, w.id);
    expect(x).toMatchObject({ state: "fixing", attempt: 1 });
    const task = (await listTasks(app, r.id)).find((t) => t.title.startsWith("推送后 CI 没过"))!;
    expect(task.doneWhen).toContain("expected 3 to be 2");
    expect(task.doneWhen).toContain("修到这些检查通过；本机能跑的先在本机复现");
    expect(await one(app.db, "select 1 from audit_events where action = 'code.ci.fix'")).toBeTruthy();
    expect((await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-ci")).toHaveLength(0);
  });

  it("已确认推送的交办：同一分支发起接续交办，新交办推送后沿用 lineage 和轮数", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    next = [failed()];
    await age(app, w.id, 1);
    await checkWatch(app, w.id);
    const follow = await seqMap(await all<{ id: string }>(app.db, "select id from runs where kind = 'code' and json_extract(input, '$.ciOf') = ?", r.id), (x) => getRun(app, x.id));
    expect(follow).toHaveLength(1);
    expect(follow[0].title).toBe("修 CI：退款金额");
    expect(follow[0].input).toMatchObject({ ciLineage: w.lineage, repos: ["shop"], fromBranches: { shop: "feat/x" }, checkCommand: "npm test" });
    // A tier left in an old delegation's input is not carried on.
    expect(follow[0].input).not.toHaveProperty("reviewTier");
    expect(String(follow[0].input.task)).toContain("这是「退款金额」推送后的 CI 修复，接着那个分支做");
    // The delegation it follows was handed over in a web conversation: its chain has a conversation and no Feishu key,
    // and its own input has no conversation. The follow-on takes the chain's conversation instead of failing to start.
    const thread = await createThread(app, { channel: "web", spaceId: "shop", userId: OWNER });
    await setRunOutput(app, r.id, { ...(await getRun(app, r.id)).output, codeChain: { askRunId: r.id, conversationId: thread.id, larkKey: null, larkMessageId: null, round: 1, rounds: [r.id], lastCodeRunId: r.id, awaitingUser: false } });
    expect(await codeChainFor(app, follow[0])).toMatchObject({ conversationId: thread.id, larkKey: null, rounds: [follow[0].id] });
    expect((await runEvents(app, r.id)).some((e) => JSON.stringify(e.data).includes(`修复交办 ${follow[0].id}`))).toBe(true);

    const [again] = await watchPush(app, { userId: OWNER, runId: follow[0].id, pushed: [{ space: "shop", branch: "feat/x", head: sha("b") }] });
    expect(again).toMatchObject({ lineage: w.lineage, attempt: 1, rootRunId: follow[0].id });
    // The same place fails again after that fix: the owner is asked, nothing is fixed on its own.
    next = [failed()];
    await age(app, again.id, 1);
    expect((await checkWatch(app, again.id)).state).toBe("failed");
    const card = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-ci")!;
    expect(card.question).toContain("同一个地方又失败了");
    expect(card.options.map((o) => o.label)).toEqual(["再修一轮", "我自己处理"]);
    // “再修一轮”: one more, the limit not applying; the follow-on was confirmed, so another one, still of the first.
    await setRunOutput(app, follow[0].id, { appliedAt: new Date().toISOString() });
    await answerAsk(app, card.id, { choice: 0, by: OWNER });
    await new Promise((res) => setTimeout(res, 50));
    expect(await getWatch(app, again.id)).toMatchObject({ state: "fixing", attempt: 2 });
    const fixes = await all<{ ciOf: string }>(app.db, "select json_extract(input, '$.ciOf') ciOf from runs where kind = 'code' and json_extract(input, '$.ciLineage') = ?", w.lineage);
    expect(fixes.map((f) => f.ciOf)).toEqual([r.id, r.id]);
  });

  it("到上限或像是环境问题时出卡片不自动修；“我自己处理”只记下来", async () => {
    await repo(app);
    app.config.agents.codeCi.maxFixRounds = 0;
    const r = await delegation(app);
    const [w] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    next = [failed()];
    await age(app, w.id, 1);
    await checkWatch(app, w.id);
    const card = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-ci")!;
    expect(card.question).toContain("到了上限");
    expect((await listTasks(app, r.id)).some((t) => t.title.startsWith("推送后 CI 没过"))).toBe(false);
    await answerAsk(app, card.id, { choice: 1, by: OWNER });
    await new Promise((res) => setTimeout(res, 50));
    expect(await getWatch(app, w.id)).toMatchObject({ state: "failed", note: "本人自己处理", askId: null });

    app.config.agents.codeCi.maxFixRounds = 3;
    const [infra] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("b") }] });
    next = [failed("CI/build/install", "infra")];
    await age(app, infra.id, 1);
    await checkWatch(app, infra.id);
    expect((await listAsks(app, { status: "pending" })).find((a) => a.handler === "code-ci")!.question).toContain("不是代码的问题");
    // A newer push replaces it: the card is withdrawn.
    await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("c") }] });
    expect((await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-ci")).toHaveLength(0);
  });

  it("新推送取代还在盯的旧 watch；没有连接时停下并说明；重启后到点的接着盯", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    const [a] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    const [b] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("b") }] });
    expect(await getWatch(app, a.id)).toMatchObject({ state: "stopped" });
    expect((await getWatch(app, a.id)).note).toContain("被新的推送");
    expect(b.lineage).toBe(a.lineage);

    next = [Object.assign(new Error("没有连接 GitHub：在账号页连接后再查"), { code: "CI_NOT_CONNECTED" })];
    await age(app, b.id, 1);
    expect((await checkWatch(app, b.id)).state).toBe("stopped");
    expect((await runEvents(app, r.id)).some((e) => JSON.stringify(e.data).includes("在账号页连接后可以在运行页点重新检查"))).toBe(true);

    // A watch left in the table (as after a restart) is picked up by the tick when due.
    const [c] = await watchPush(app, { userId: OWNER, runId: r.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("c") }] });
    expect(await tickCiWatches(app)).toBe(0);
    await age(app, c.id, 1);
    next = [passed];
    expect(await tickCiWatches(app)).toBe(1);
    expect((await getWatch(app, c.id)).state).toBe("passed");
  });

  it("没有交办的手动推送：没过只通知，不修", async () => {
    await repo(app);
    const [w] = await watchPush(app, { userId: OWNER, runId: null, pushed: [{ space: "shop", branch: "main", head: sha("d") }], manual: true });
    next = [failed()];
    await age(app, w.id, 1);
    expect((await checkWatch(app, w.id)).state).toBe("failed");
    expect(await one(app.db, "select 1 from notifications where title like 'CI 没过%'")).toBeTruthy();
    expect((await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-ci")).toHaveLength(0);
  });

  it("自动再推送只对 CI 修复的接续交办和推送过的开着的交办生效", async () => {
    await repo(app);
    const r = await delegation(app, { applied: true });
    expect(await afterWorkCompleted(app, r.id, 0)).toBeNull();
    app.config.agents.codeCi.redeliver = "auto";
    // An ordinary delegation: never pushed by itself.
    const plain = await delegation(app);
    expect(await afterWorkCompleted(app, plain.id, 0)).toBeNull();
    // An open delegation fixing its CI, but the owner never pushed it: nothing either.
    const [w] = await watchPush(app, { userId: OWNER, runId: plain.id, pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    await run(app.db, "update ci_watches set state = 'fixing' where id = ?", w.id);
    expect(await afterWorkCompleted(app, plain.id, 0)).toBeNull();
    // Pushed by the owner before (delivered): the push is tried, and its refusal stays with the card.
    await setWorkState(app, plain.id, { delivered: [{ at: new Date().toISOString(), branches: [{ space: "shop", branch: "feat/x", head: sha("a") }] }] });
    expect(await afterWorkCompleted(app, plain.id, 0)).toBeNull();
    expect((await runEvents(app, plain.id)).some((e) => JSON.stringify(e.data).includes("自动推送没成功"))).toBe(true);
  });
});

describe("推送点", () => {
  it("本人在接收目录手动提交推送后开始盯，算手动推送", { timeout: 60000 }, async () => {
    const root = join(app.home, "repo"), path = join(app.home, "receiving"), remote = join(app.home, "remote.git");
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    execFileSync("git", ["init", "--bare", "-q", remote]);
    sh(root, "config", "user.name", "Example"); sh(root, "config", "user.email", "example@example.com");
    writeFileSync(join(root, "app.txt"), "before\n");
    sh(root, "add", "."); sh(root, "commit", "-qm", "initial");
    sh(root, "remote", "add", "origin", remote);
    sh(root, "worktree", "add", "-q", "-b", "feature/refund", path);
    sh(path, "push", "-q", "origin", "HEAD:refs/heads/feature/refund");
    await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
    ciProviders.set("fake:local", { ...ciProviders.get("fake:ci")!, def: { ...ciProviders.get("fake:ci")!.def, match: (url: string) => (url.endsWith("remote.git") ? "acme/app" : null) } });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "显示退款状态", input: { repos: ["shop"] } });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    await setRunOutput(app, r.id, { appliedAt: new Date().toISOString(), appliedTo: [{ space: "shop", path, branch: "feature/refund" }] });
    writeFileSync(join(path, "app.txt"), "after\n"); sh(path, "add", "app.txt");
    const op = await actCodeGit(app, r.id, { space: "shop", action: "commit_push", message: "退款状态", expected_state: (await readCodeGit(app, r.id, "shop")).state });
    expect(op.pushed).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(await watchesOfRoot(app, r.id)).toEqual([expect.objectContaining({ provider: "fake:local", sha: op.head, branch: "feature/refund", rootRunId: null, runId: r.id })]);
    ciProviders.delete("fake:local");
  });
});

describe("code_ci 工具", () => {
  it("四个动作，按交办的可见性和空间限定", async () => {
    await repo(app);
    const r = await delegation(app);
    const ctx: ToolContext = { app, actor: "agent", runId: null, spaceId: "shop", spaces: null, tools: null, userId: OWNER } as ToolContext;
    expect((await callTool(ctx, "code_ci", { action: "status", run_id: r.id })).text).toContain("没有盯过");
    // recheck with nothing watched: the pushed branches start being watched.
    await setRunOutput(app, r.id, { pushed: [{ space: "shop", branch: "feat/x", head: sha("a") }] });
    next = [{ state: "pending", checks: [{ name: "test", state: "pending" }] }];
    const started = await callTool(ctx, "code_ci", { action: "recheck", run_id: r.id });
    expect(started.text).toContain("开始盯 1 个提交");
    expect(calls).toBe(1);
    next = [failed("CI/test/npm test", "infra")];
    expect((await callTool(ctx, "code_ci", { action: "recheck", run_id: r.id })).text).toContain("重新查了 1 个提交");
    const status = await callTool(ctx, "code_ci", { action: "status", run_id: r.id });
    expect(status.text).toContain("没过");
    expect(status.text).toContain("expected 3 to be 2");
    const fixed = await callTool(ctx, "code_ci", { action: "fix", run_id: r.id });
    expect(fixed.isError).toBe(false);
    expect(fixed.text).toContain("交回交办");
    expect((await watchesOfRoot(app, r.id))[0]).toMatchObject({ state: "fixing", attempt: 1 });
    expect((await callTool(ctx, "code_ci", { action: "fix", run_id: r.id })).isError).toBe(true);
    expect((await callTool(ctx, "code_ci", { action: "recheck", space: "shop", branch: "feat/x" })).isError).toBe(false);
    expect((await callTool(ctx, "code_ci", { action: "stop", run_id: r.id })).text).toContain("不再盯");
    expect((await watchesOfRoot(app, r.id)).at(-1)!.state).toBe("stopped");

    // Someone else: not the owner's delegation, and not a space outside their scope.
    await createUser(app, { id: "ann", name: "成员 A" });
    const member = { ...ctx, userId: "ann", spaces: ["personal-ann"] } as ToolContext;
    expect((await callTool(member, "code_ci", { action: "status", run_id: r.id })).isError).toBe(true);
    expect((await callTool(member, "code_ci", { action: "stop", space: "shop", branch: "feat/x" })).isError).toBe(true);
  });
});
