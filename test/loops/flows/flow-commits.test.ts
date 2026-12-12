import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import * as gitTools from "../../../src/core/git.ts";
import * as users from "../../../src/core/users.ts";
import { createSpace, findSpace, updateSpace } from "../../../src/core/spaces.ts";
import { createRun, getRun, listRuns, setRunOutput, __testHandlers, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { addLocalMaterials, itemMaterials, removeMaterials } from "../../../src/context/items/work/materials.ts";
import { materialCandidates } from "../../../src/context/items/members/places.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
import { checkGitSignals } from "../../../src/loops/flows/signals.ts";
import { checkUnclaimedCommits, claimCommits, finishCommitClaim } from "../../../src/loops/flows/commits.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
function git(path: string, args: string[]) {
  const result = gitTools.git(path, args);
  if (!result.ok) throw new Error(`${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
async function setup(quiet = 0) {
  const app = testApp(); apps.push(app); app.config.flows.commits.quietMinutes = quiet;
  const path = join(app.home, "repo"); mkdirSync(path);
  git(path, ["init", "-q", "-b", "main"]);
  git(path, ["config", "user.name", "Example"]); git(path, ["config", "user.email", "example@example.com"]);
  git(path, ["config", "core.autocrlf", "false"]);
  let seq = 0;
  const commit = (title = "实现退款校验", author?: string) => {
    writeFileSync(join(path, "refund.txt"), `${++seq}\n`);
    git(path, ["add", "."]); git(path, ["commit", "-qm", title, ...(author ? ["--author", author] : [])]);
    return git(path, ["rev-parse", "HEAD"]);
  };
  const base = commit("初始内容");
  createSpace(app, { id: "demo", name: "示例商城", kind: "repo", rootPath: path });
  const origin = Date.now(), scan = (minutes: number) => checkUnclaimedCommits(app, new Date(origin + minutes * 60000));
  await scan(0);
  const runs = () => listRuns(app, { kind: "commit-claim", includeQuiet: true });
  const cursor = () => one<{ commit_id: string; pending: string | null }>(app.db, "select * from git_commit_cursors where space_id='demo' and branch='main'")!;
  const item = () => upsertItem(app, undefined, { title: "实现退款校验", spaceId: "personal" }, "user");
  const processing = async (minutes = 30) => {
    commit(); await scan(minutes); const r = runs()[0]; expect(r).toBeDefined();
    run(app.db, "update runs set status='running' where id=?", r.id); return getRun(app, r.id);
  };
  const claim = async (r: Run, input: Parameters<typeof claimCommits>[2]) => {
    claimCommits(app, r.id, input); await finishCommitClaim(app, r);
    run(app.db, "update runs set status='done' where id=?", r.id);
  };
  const silent = async (r: Run, reason: string) => {
    setRunOutput(app, r.id, { stayQuiet: reason }); await finishCommitClaim(app, r);
    run(app.db, "update runs set status='done' where id=?", r.id);
  };
  const outcomes = () => all<{ outcome: string }>(app.db, "select outcome from flow_signals where type='git.commits' order by id").map((v) => v.outcome);
  return { app, path, base, commit, scan, runs, cursor, item, processing, claim, quiet: silent, outcomes };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

describe("没人认领的提交", () => {
  it("首次只记顶端，三十分钟限频，顶端安静满期才成一批；Git 全部异步带超时", async () => {
    const t = await setup(30); expect(t.cursor().commit_id).toBe(t.base); expect(t.runs()).toHaveLength(0);
    const asyncGit = vi.spyOn(gitTools, "gitAsync"), syncGit = vi.spyOn(gitTools, "git");
    t.commit(); syncGit.mockClear();
    await t.scan(29); expect(asyncGit).not.toHaveBeenCalled();
    await t.scan(30); expect(t.runs()).toHaveLength(0);
    await t.scan(59); expect(t.runs()).toHaveLength(0);
    await t.scan(60); expect(t.runs()).toHaveLength(1);
    expect(asyncGit.mock.calls.every((c) => c[2]?.timeoutMs === 15000)).toBe(true);
    expect(syncGit).not.toHaveBeenCalled();
    expect(String(t.runs()[0].input.task)).toContain("refund.txt");
    expect(String(t.runs()[0].input.task)).not.toContain("初始内容");
  });
  it("二十条立即成批，同分支并发巡检只起一个运行，关闭设置完全不读 Git", async () => {
    const t = await setup(30);
    for (let i = 0; i < 20; i++) t.commit(`退款校验 ${i}`);
    await Promise.all([t.scan(30), t.scan(30)]); expect(t.runs()).toHaveLength(1);
    await t.scan(60); expect(t.runs()).toHaveLength(1);
    t.app.config.flows.commits.enabled = false; const spy = vi.spyOn(gitTools, "gitAsync");
    await t.scan(90); expect(spy).not.toHaveBeenCalled();
  });
  it("作者不符和远端跟踪分支不算；合并带入的本人提交也不算", async () => {
    const t = await setup();
    t.commit("他人的修改", "Other <other@example.com>");
    git(t.path, ["switch", "-qc", "side"]); const side = t.commit("侧线退款");
    git(t.path, ["switch", "main"]); git(t.path, ["merge", "--no-ff", "-qm", "合并", "side"]);
    git(t.path, ["branch", "-D", "side"]); git(t.path, ["update-ref", "refs/remotes/origin/side", side]);
    await t.scan(30); expect(t.runs()).toHaveLength(0);
    expect(all(t.app.db, "select branch from git_commit_cursors")).toEqual([{ branch: "main" }]);
  });
  it("交办工作分支、应用提交和已挂到未结束事项的分支不再判断", async () => {
    const t = await setup();
    const head = t.commit();
    const work = createRun(t.app, { userId: "owner", kind: "code", title: "交办", spaceId: "demo" });
    setRunOutput(t.app, work.id, { appliedTo: [{ space: "demo", branch: "main", base: t.base, head }] });
    await t.scan(30); expect(t.runs()).toHaveLength(0); expect(t.cursor().commit_id).toBe(head);
    setRunOutput(t.app, work.id, { worktrees: [{ space: "demo", branch: "main", base: head }] });
    t.commit(); await t.scan(60); expect(t.runs()).toHaveLength(0);
    setRunOutput(t.app, work.id, { worktrees: undefined, worktree: join(t.app.home, "old-worktree"), branch: "main", base: head });
    t.commit(); await t.scan(90); expect(t.runs()).toHaveLength(0);
    setRunOutput(t.app, work.id, { worktree: undefined });
    addLocalMaterials(t.app, t.item().id, [{ kind: "repo", ref: "demo", branch: "main" }], "owner");
    await t.scan(120); expect(t.runs()).toHaveLength(0);
  });
  it("仓库邮箱缺失就跳过，缺少本机目录的空间不看", async () => {
    const t = await setup(); t.commit(); git(t.path, ["config", "user.email", ""]);
    createSpace(t.app, { id: "missing", name: "未落地的仓库", kind: "repo" });
    const spy = vi.spyOn(gitTools, "gitAsync");
    await t.scan(30); expect(t.runs()).toHaveLength(0); expect(spy).toHaveBeenCalledTimes(1);
  });
  it("旧的原地补丁应用核对留存补丁，不把本人后续提交都当成交办", async () => {
    const t = await setup(), head = t.commit("应用交办补丁");
    const patch = git(t.path, ["diff", t.base, head]);
    const work = createRun(t.app, { userId: "owner", kind: "code", title: "旧交办", spaceId: "demo" });
    const dir = join(t.app.runsDir, work.id, "patches"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "demo.patch"), `${patch}\n`);
    setRunOutput(t.app, work.id, { appliedAt: new Date().toISOString(), appliedTo: [{ space: "demo", branch: "main", base: t.base }],
      worktrees: [{ space: "demo", branch: "main", base: t.base, start: t.base, path: t.path, inPlace: true }], repos: [{ space: "demo", diffBytes: patch.length }] });
    const sync = vi.spyOn(gitTools, "git");
    await t.scan(30); expect(t.runs()).toHaveLength(0); expect(t.cursor().commit_id).toBe(head); expect(sync).not.toHaveBeenCalled();
    t.commit("本人另外修改"); sync.mockClear(); await t.scan(60);
    expect(t.runs()).toHaveLength(1); expect(String(t.runs()[0].input.task)).toContain("本人另外修改"); expect(sync).not.toHaveBeenCalled();
  });
  it("每次最多十个仓库，每个最多最近二十条本地分支，下次轮到剩下仓库", async () => {
    const t = await setup();
    for (let i = 0; i < 25; i++) git(t.path, ["branch", `feature-${String(i).padStart(2, "0")}`]);
    for (let i = 0; i < 10; i++) createSpace(t.app, { id: `repo-${i}`, name: `仓库 ${i}`, kind: "repo", rootPath: t.path });
    await t.scan(1);
    expect(all(t.app.db, "select distinct space_id from git_commit_cursors")).toHaveLength(11);
    expect(all(t.app.db, "select * from git_commit_cursors where space_id='repo-0'")).toHaveLength(20);
    expect(all(t.app.db, "select * from git_commit_cursors where space_id='demo'")).toHaveLength(1);
    // All ten additional repositories were due; demo was still throttled.
    const app2 = testApp(); apps.push(app2);
    for (let i = 0; i < 11; i++) createSpace(app2, { id: `repo-${i}`, name: `仓库 ${i}`, kind: "repo", rootPath: t.path });
    const at = new Date(); await checkUnclaimedCommits(app2, at);
    expect(all(app2.db, "select distinct space_id from git_commit_cursors")).toHaveLength(10);
    await checkUnclaimedCommits(app2, new Date(at.getTime() + 60000));
    expect(all(app2.db, "select distinct space_id from git_commit_cursors")).toHaveLength(11);
  }, 90000);
  it("工具只给本角色本次运行，只收一件本人可写且未结束的事项，不收新建", async () => {
    const t = await setup(), r = await t.processing(), item = t.item();
    const ctx: ToolContext = { app: t.app, role: "commit-claim", runId: r.id, actor: "agent", userId: "owner", tools: new Set(["claim_commits"]), spaces: null, spaceId: "demo" };
    const args = { item: item.id, reason: "实现了退款校验" };
    expect((await callTool({ ...ctx, role: "assistant" }, "claim_commits", args)).isError).toBe(true);
    expect((await callTool(ctx, "claim_commits", { claims: [args] })).isError).toBe(true);
    expect((await callTool(ctx, "claim_commits", { title: "退款校验", detail: "新建一件", reason: "只搭了入口" })).isError).toBe(true);
    run(t.app.db, "update items set status='done' where id=?", item.id);
    expect(() => claimCommits(t.app, r.id, args)).toThrow("没结束");
    run(t.app.db, "update items set status='open',user_id='someone' where id=?", item.id);
    expect(() => claimCommits(t.app, r.id, args)).toThrow("本人可写");
    run(t.app.db, "update items set user_id='owner' where id=?", item.id);
    const noWrite = vi.spyOn(users, "canWrite").mockReturnValue(false);
    expect(() => claimCommits(t.app, r.id, args)).toThrow("本人可写"); noWrite.mockRestore();
    expect((await callTool(ctx, "claim_commits", args)).isError).toBe(false);
    const fake = createRun(t.app, { userId: "owner", kind: "commit-claim", title: "另一个批次", input: r.input });
    expect(() => claimCommits(t.app, fake.id, args)).toThrow("本次运行");
    // Handing in changes nothing: the item is touched when the run ends.
    expect(itemMaterials(t.app, item.id)).toHaveLength(0);
  });
  it.each(["pending", "gated", "doing", "done"])("确定对得上就直接挂到事项、记时间线，不出卡也不通知；编码阶段 %s 的补录边界", async (state) => {
    const t = await setup(), item = t.item();
    saveFlow(t.app, YAML.stringify({ id: "demo", name: "示例交付", stages: [
      { id: "clarify", name: "澄清", by: "wait" },
      { id: "code", name: "编码", by: { object: "code-work" }, needs: ["clarify"] },
      { id: "verify", name: "验证", by: "wait", needs: ["code"] },
    ] }), "owner");
    await startFlow(t.app, item.id, "demo", { actor: "owner", userId: "owner" });
    run(t.app.db, "update item_stages set state=? where item_id=? and stage_id='code'", state, item.id);
    const before = one<{ n: number }>(t.app.db, "select count(*) n from notifications")!.n;
    const r = await t.processing(); await t.claim(r, { item: item.id, reason: "提交实现了退款校验" });
    expect(listAsks(t.app, {}).filter((a) => a.handler === "commit-claim")).toHaveLength(0);
    expect(one<{ n: number }>(t.app.db, "select count(*) n from notifications where title like '%提交%'")!.n).toBe(0);
    if (!["pending", "gated"].includes(state)) expect(one<{ n: number }>(t.app.db, "select count(*) n from notifications")!.n).toBe(before);
    expect(itemMaterials(t.app, item.id)[0]).toMatchObject({ kind: "repo", ref: "demo#main", meta: { space: "demo", branch: "main" } });
    const stage = getStage(t.app, item.id, "code");
    if (["pending", "gated"].includes(state)) { expect(stage.control.recorded).toBe(true); expect(getStage(t.app, item.id, "verify").state).toBe("doing"); }
    else expect(stage.state).toBe(state);
    const event = all<{ text: string; actor: string }>(t.app.db, "select text,actor from item_events where item_id=?", item.id).find((v) => v.text.includes("1 条提交挂到这件事"))!;
    expect(event).toMatchObject({ actor: "agent", text: expect.stringContaining("提交实现了退款校验") });
    expect(event.text).toContain("在材料里移掉这条分支");
    expect(t.outcomes()).toEqual(["挂到了 实现退款校验"]);
    expect(t.cursor().pending).toBeNull();
    // Taking the branch off the item undoes it; the commits are not looked at again.
    removeMaterials(t.app, item.id, [itemMaterials(t.app, item.id)[0].id], "owner", "user");
    await t.scan(120); expect(t.runs()).toHaveLength(1);
  });
  it("对上的事项在运行期间结束了：什么都不挂，只前移游标", async () => {
    const t = await setup(), item = t.item(), r = await t.processing();
    claimCommits(t.app, r.id, { item: item.id, reason: "退款校验" });
    run(t.app.db, "update items set status='done' where id=?", item.id);
    await finishCommitClaim(t.app, r);
    expect(itemMaterials(t.app, item.id)).toHaveLength(0);
    expect(t.outcomes()).toEqual(["对上的事项已经结束，没动"]); expect(t.cursor().pending).toBeNull();
  });
  it("对不上就不动：前移游标并留下结局，同一提交出现在另一分支也不再看；不从提交新建事项", async () => {
    const t = await setup(); t.item();
    git(t.path, ["branch", "other"]); await t.scan(30);
    const items = one<{ n: number }>(t.app.db, "select count(*) n from items")!.n;
    const r = await t.processing(60); await t.quiet(r, "已完成的独立修复");
    const head = git(t.path, ["rev-parse", "HEAD"]); expect(t.cursor().commit_id).toBe(head);
    git(t.path, ["branch", "-f", "other", head]);
    await t.scan(90); expect(t.runs()).toHaveLength(1);
    expect(t.outcomes()).toEqual(["没对上在办的事项，没动"]);
    expect(one<{ n: number }>(t.app.db, "select count(*) n from items")!.n).toBe(items);
    expect(listAsks(t.app, {})).toHaveLength(0); expect(one<{ n: number }>(t.app.db, "select count(*) n from notifications")!.n).toBe(0);
  });
  it("仓库关掉提交关联后，之后的提交不再起运行", async () => {
    const t = await setup();
    updateSpace(t.app, "demo", { settings: { ...findSpace(t.app, "demo")!.settings, commitClaim: false } });
    t.commit(); await t.scan(30); await t.scan(120);
    expect(t.runs()).toHaveLength(0);
  });
  it("stay_quiet 前移、不出卡；没交结果算失败；运行失败保留游标，同一批最多两次", async () => {
    const t = await setup(), r = await t.processing();
    await expect(finishCommitClaim(t.app, r)).rejects.toThrow("没有交结果"); expect(t.cursor().commit_id).toBe(t.base);
    const ctx: ToolContext = { app: t.app, role: "commit-claim", runId: r.id, actor: "agent", userId: "owner", tools: null, spaces: null, spaceId: "demo" };
    expect((await callTool(ctx, "stay_quiet", { reason: "只有格式整理" })).isError).toBe(false);
    await finishCommitClaim(t.app, r); run(t.app.db, "update runs set status='done' where id=?", r.id);
    expect(listAsks(t.app, { runId: r.id })).toHaveLength(0); expect(t.cursor().commit_id).not.toBe(t.base);
    const next = await t.processing(60), previous = t.cursor().commit_id;
    const spy = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("模型暂不可用"));
    const invoke = (r: Run) => __testHandlers.get("commit-claim")!({ app: t.app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} });
    run(t.app.db, "update runs set scope=? where id=?", JSON.stringify(["demo"]), next.id);
    await expect(invoke(next)).rejects.toMatchObject({ status: 403 });
    expect(spy).not.toHaveBeenCalled();
    expect(t.cursor().commit_id).toBe(previous);
    run(t.app.db, "update runs set scope=null where id=?", next.id);
    await expect(invoke(next)).rejects.toThrow("模型暂不可用");
    expect(spy).toHaveBeenCalledWith(t.app, expect.objectContaining({ role: "commit-claim", runId: next.id, userId: "owner" }));
    run(t.app.db, "update runs set status='failed' where id=?", next.id);
    await t.scan(90); expect(t.runs()).toHaveLength(3);
    run(t.app.db, "update runs set status='failed' where kind='commit-claim' and status='queued'");
    await t.scan(120); expect(t.runs()).toHaveLength(3); expect(t.cursor().commit_id).toBe(previous);
  });
  it("以前发出、还没答的认领卡片在下一次检查时收回：批次结案、不动事项，重复检查不再有动作", async () => {
    const t = await setup(), item = t.item(), r = await t.processing();
    run(t.app.db, "update runs set status='done' where id=?", r.id);
    // What the card-asking version left behind: a pending card and a batch waiting on it.
    const ask = createAsk(t.app, { runId: r.id, userId: "owner", question: "仓库「示例商城」的 main 分支有 1 条提交：", options: [{ label: `挂到「${item.title}」` }, { label: "不用管" }], allowText: false, context: { handler: "commit-claim", repo: "demo", branch: "main", runId: r.id } });
    const pending = JSON.parse(t.cursor().pending!);
    run(t.app.db, "update git_commit_cursors set pending=? where space_id='demo' and branch='main'", JSON.stringify({ ...pending, askId: ask.id, claims: [{ item: item.id, reason: "退款校验" }] }));
    const orphan = createAsk(t.app, { runId: null, userId: "owner", question: "仓库「示例商城」的 old 分支有 2 条提交：", options: [{ label: "不用管" }], allowText: false, context: { handler: "commit-claim", repo: "demo", branch: "old" } });
    await t.scan(31);
    expect(getAsk(t.app, ask.id)).toMatchObject({ status: "cancelled", result: "不再为提交询问" });
    expect(getAsk(t.app, orphan.id).status).toBe("cancelled");
    expect(t.cursor().pending).toBeNull(); expect(t.cursor().commit_id).toBe(git(t.path, ["rev-parse", "HEAD"]));
    expect(itemMaterials(t.app, item.id)).toHaveLength(0);
    expect(t.outcomes()).toEqual(["以前问过本人、没答，不再问"]);
    await t.scan(62); expect(t.outcomes()).toHaveLength(1); expect(t.runs()).toHaveLength(1);
  });
  it("安静期内又有新提交：合进同一批，旧运行不能再交结果", async () => {
    const t = await setup(), item = t.item(), r = await t.processing();
    run(t.app.db, "update runs set status='failed' where id=?", r.id);
    const next = await t.processing(60);
    expect(next.id).not.toBe(r.id); expect(JSON.parse(t.cursor().pending!).commits).toHaveLength(2);
    expect(() => claimCommits(t.app, r.id, { item: item.id, reason: "过时" })).toThrow("本次运行");
    await t.claim(next, { item: item.id, reason: "退款校验及边界情况" });
    expect(all<{ text: string }>(t.app.db, "select text from item_events where item_id=?", item.id).some((v) => v.text.includes("2 条提交挂到这件事"))).toBe(true);
  });
  it("重写历史只重置基线，不追溯新历史；现有 Git 核对入口也初始化提交游标", async () => {
    const t = await setup(); git(t.path, ["checkout", "--orphan", "rewritten"]); t.commit("新的历史");
    git(t.path, ["branch", "-f", "main", "HEAD"]); git(t.path, ["checkout", "main"]); git(t.path, ["branch", "-D", "rewritten"]);
    await t.scan(30); expect(t.runs()).toHaveLength(0); expect(t.cursor().commit_id).not.toBe(t.base);
    run(t.app.db, "delete from git_commit_cursors"); run(t.app.db, "delete from kv where key like 'flow-commits:%'");
    await checkGitSignals(t.app); expect(t.cursor()).toBeDefined();
  });
  it("Git 读取失败保留原游标，不误当历史重写；下次仍能处理", async () => {
    const t = await setup(); t.commit();
    const original = gitTools.gitAsync;
    const spy = vi.spyOn(gitTools, "gitAsync").mockImplementation((path, args, options) => args.includes("--ancestry-path") ? Promise.resolve({ ok: false, stdout: "", stderr: "temporary failure" }) : original(path, args, options));
    await t.scan(30); expect(t.cursor().commit_id).toBe(t.base); expect(t.runs()).toHaveLength(0);
    spy.mockRestore(); await t.scan(60); expect(t.runs()).toHaveLength(1);
  });
  it("候选复用共同词、链接和时间打分，最多三项；最近清单最多三十个标题", async () => {
    const t = await setup();
    for (let i = 0; i < 35; i++) upsertItem(t.app, undefined, { title: `退款 金额 校验 refund amount check ${i}`, detail: "https://example.com/refund", spaceId: "personal" }, "user");
    const scored = materialCandidates(t.app, "refund amount check https://example.com/refund", "owner", 3, { lastAt: new Date().toISOString() });
    expect(scored).toHaveLength(3); expect(scored[0].reasons).toEqual(expect.arrayContaining(["时间相近", "有 6 处共同的词", "同一个链接或单号（https://example.com/refund）"]));
    const r = await t.processing();
    const task = String(r.input.task); expect(task.split("本人最近没结束的事项（id、标题）：")[1].trim().split("\n\n")).toHaveLength(30);
    expect(runner.loadRole("commit-claim", t.app).tools).toEqual(["read_item", "search", "read_source", "claim_commits", "stay_quiet"]);
  });
});

describe("之后才新建的分支", () => {
  it("从它离开已经看过的位置算起：新分支上马上做的提交也会成批来看；第一次看一个仓库仍然不翻历史", async () => {
    const t = await setup(30);
    expect(t.runs()).toHaveLength(0);
    git(t.path, ["checkout", "-qb", "feat/export"]);
    const first = t.commit("导出加筛选"), second = t.commit("导出加测试");
    await t.scan(31);
    // Seen for the first time, but the repository was already known: it starts at the fork point, and the quiet period begins.
    expect(one<{ commit_id: string }>(t.app.db, "select commit_id from git_commit_cursors where space_id='demo' and branch='feat/export'")!.commit_id).toBe(t.base);
    expect(t.runs()).toHaveLength(0);
    run(t.app.db, "delete from kv where key like 'flow-commits:%'");
    await t.scan(62);
    const r = t.runs()[0];
    expect(r).toBeDefined();
    expect(String(r.input.task)).toContain("导出加筛选"); expect(String(r.input.task)).toContain("导出加测试"); expect(String(r.input.task)).not.toContain("初始内容");
    expect(r.input.batch).toMatchObject({ from: t.base, to: second });
    expect(first).not.toBe(second);
  });
});
