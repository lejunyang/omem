import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../../src/core/git.ts";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createRun, getRun, setRunOutput, __testHandlers } from "../../../../src/kernel/agent/run/runs.ts";
import { unavailableSelection } from "../../../../src/kernel/agent/types.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import "../../../../src/kernel/agent/jobs.ts";
import { acceptPeerSubmission, askConfirm, peerReviewTask, peerSubmitted, reviewRound, setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { recordReview, reviewFor, roundFindings } from "../../../../src/loops/coding/review/review.ts";
import { setFindingDecision } from "../../../../src/loops/coding/review/review-fix.ts";
import { applyCodeRun, discardCodeRun } from "../../../../src/loops/coding/code.ts";
import { confirmBranchRun, deliverBranchWork } from "../../../../src/loops/coding/branch/code-branch.ts";
import { codeWork } from "../../../../src/loops/coding/tasks/code-works.ts";
import { setRoundReview } from "../../../../src/loops/coding/code-steer.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setReviewRetryDelayForTests(30_000);
  for (const app of apps.splice(0)) app.db.close();
});

async function setup(named = ["review-business"], checks = ["reviewer", "review-business"], member = false) {
  const app = await testApp();
  apps.push(app);
  app.config.review.crossFamily = "off";
  app.config.review.sessions = "separate";
  setReviewRetryDelayForTests(0);
  if (member) {
    await saveRole(app, { id: "coder", name: "开发", scope: "global", permissions: ["code.delegate"] });
    await createUser(app, { id: "dev", name: "开发成员", role: "coder" });
    for (const repo of ["shop", "api"]) {
      await createSpace(app, { id: repo, name: repo });
      await addMember(app, repo, "dev", "editor");
    }
  }
  const code = await createRun(app, { userId: member ? "dev" : "owner", kind: "code", spaceId: member ? "shop" : "personal", title: "退款调整",
    input: { task: "退款按商品行计算", ...(member && { repos: ["shop", "api"] }), reviewChecks: named, roundReview: { split: false } } });
  const id = code.id;
  await run(app.db, "update runs set status='done' where id=?", id);
  await setRunOutput(app, id, { reviewPlan: { checks, maxRounds: 3, reasons: [], metrics: {} } });
  const fail = new Set(["review-business"]);
  const called: string[] = [];
  const behavior = { unavailable: false, severe: false, textOnly: undefined as string | undefined, failLead: false, disconnect: false };
  vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
    const code = await getRun(a, input.runId!);
    const target = String(code.input.codeRunId ?? code.id);
    const round = Number((await getRun(a, target)).input.round ?? 1);
    called.push(input.hostSlot ?? input.role);
    if (input.hostSlot === "review-summary") {
      if (behavior.failLead) throw new Error("汇总中断");
      await setRunOutput(a, target, { reviewLeadDraft: { round, verdict: "approve", summary: "已做的检查没有发现问题", rerun: [], changeRequest: "" } });
    } else {
      if (fail.has(input.role)) {
        if (behavior.unavailable) throw unavailableSelection("指定模型不在目录中", "example");
        if (behavior.textOnly !== undefined) return { text: behavior.textOnly, stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
        throw new Error("连接失败");
      }
      await recordReview(a, { codeRunId: target, round, check: input.role, summary: "已核对",
        verdict: behavior.severe ? "changes_requested" : "approved", findings: behavior.severe
          ? [{ title: "重复退款", detail: "重试会多退一次", severity: "blocker", suggestion: "核对流水", confidence: "high", evidence: [] }] : [] });
      if (behavior.disconnect && input.role === "review-business") throw new Error("已交卷后断线");
    }
    return { text: "结论：通过", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  const rc = { runId: id, signal: new AbortController().signal, event() {} };
  const start = () => reviewRound(app, id, rc);
  const output = async () => (await getRun(app, id)).output;
  const pending = async () => (await listAsks(app, { status: "pending", runId: id })).filter(a => a.handler === "review-retry");
  const choose = async (label: string) => {
    const [ask] = await pending();
    const choice = ask.options.findIndex(option => option.label.includes(label));
    expect(choice).toBeGreaterThanOrEqual(0);
    await answerAsk(app, ask.id, { choice, by: "owner" });
    const children = await all<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='review' and status='queued'", id);
    expect(children).toHaveLength(1);
    return children[0].id;
  };
  const resume = async (child: string) => {
    const out = await __testHandlers.get("review")!({ app, run: await getRun(app, child), signal: rc.signal, event() {}, output: data => setRunOutput(app, child, data) });
    await run(app.db, "update runs set status='done' where id=?", child);
    return out;
  };
  return { app, code, id, fail, behavior, called, start, output, pending, choose, resume };
}

it("明确不可用的模型不按断线重试，点名项仍需补审，完成项保留", async () => {
  const { start, called, behavior, pending, output } = await setup();
  behavior.unavailable = true;
  expect(await start()).toMatchObject({ verdict: "awaiting-review" });
  expect(called).toEqual(["reviewer", "review-business"]);
  expect(await pending()).toHaveLength(1);
  expect((await output()).reviewMissing).toMatchObject({ required: ["review-business"] });
});

it("点名的项失败，先保留已交的结果。恢复不重复发卡，补审后才汇总", async () => {
  const { app, id, start, pending, output, choose, resume, called, fail } = await setup();
  expect(await start()).toMatchObject({ verdict: "awaiting-review" });
  expect(called).toEqual(["reviewer", "review-business", "review-business"]);
  const kept = (await reviewFor(app, id, 1, "reviewer"))!;
  const [card] = await pending();
  expect(card.question).toContain("业务");
  expect(await output()).toMatchObject({ verdict: "awaiting-review", reviewAskId: card.id, reviewStage: "incomplete" });
  expect((await output()).reviewConclusion).toBeFalsy();
  await start();
  expect(called).toHaveLength(3);
  expect((await pending()).map(a => a.id)).toEqual([card.id]);
  await expect(applyCodeRun(app, id)).rejects.toThrow(/点名/);
  await expect(confirmBranchRun(app, id, { push: false, force: true })).rejects.toThrow(/点名/);
  await expect(deliverBranchWork(app, id, { force: true })).rejects.toThrow(/点名/);
  fail.clear();
  await resume(await choose("只重试"));
  expect(called.slice(3)).toEqual(["review-business", "review-summary"]);
  expect((await reviewFor(app, id, 1, "reviewer"))?.id).toBe(kept.id);
  expect(await output()).toMatchObject({ verdict: "approved", reviewStage: "done" });
  expect((await output()).pendingReview).toBeFalsy();
  expect((await output()).reviewMissing).toBeFalsy();
  await expect(answerAsk(app, card.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 409 });
});

it.each([true, false])("放行只免去未完成项，保留阻塞问题和人工记录（汇总中断 %s）", async failLead => {
  const { app, id, start, pending, output, choose, resume, called, behavior } = await setup();
  behavior.severe = true;
  behavior.failLead = failLead;
  await start();
  const [f] = await roundFindings(app, id, 1);
  await setFindingDecision(app, id, f.id, "fix", "必须修复");
  const [card] = await pending();
  const child = await choose("放行");
  await expect(applyCodeRun(app, id)).rejects.toThrow(/点名/);
  await resume(child);
  expect(called.slice(3)).toEqual(["review-summary"]);
  expect((await output()).reviewWaiver).toMatchObject({ askId: card.id, by: "owner", checks: ["review-business"], round: 1 });
  expect(await output()).toMatchObject({ verdict: "changes-requested", reviewConclusion: { approved: false } });
  expect((await output()).review).toMatch(/业务.*放行|放行.*业务/);
  expect(await roundFindings(app, id, 1)).toMatchObject([{ id: f.id, decision: "fix", decision_note: "必须修复" }]);
  expect((await reviewFor(app, id, 1, "review-business"))?.verdict).toBe("failed");
  expect(await pending()).toHaveLength(0);
});

it("普通可选项不拦汇总。负责人没提到缺项，卡片结论也列出没查的项", async () => {
  const { id, app, output, start, pending } = await setup([]);
  expect(await start()).toMatchObject({ verdict: "approved" });
  const c = (await output()).reviewConclusion as { summary: string; text: string };
  expect(c.summary).toContain("业务");
  expect(c.text).toContain("业务");
  expect((await pending())[0].options.map(o => o.label)).toEqual(["只重试业务", "全部重新评审", "不用了"]);
  expect((await getRun(app, id)).output.pendingReview).toBeFalsy();
});

it.each([true, false])("单项或全部失败保留失败记录，不产生通过，也不能放行（单项 %s）", async single => {
  const { id, app, fail, start, output, pending, called, choose, resume } = await setup(["review-business"], single ? ["review-business"] : undefined);
  fail.add("reviewer");
  await expect(start()).rejects.toThrow(/评审没有完成/);
  expect((await reviewFor(app, id, 1, "review-business"))?.verdict).toBe("failed");
  expect((await output()).verdict).not.toBe("approved");
  const [card] = await pending();
  expect(card.options.map(o => o.label)).toEqual(["重试评审"]);
  await expect(answerAsk(app, card.id, { choice: 1, by: "owner" })).rejects.toMatchObject({ status: 400 });
  expect((await pending())[0].id).toBe(card.id);
  await run(app.db, "update runs set status='failed' where id=?", id);
  expect((await codeWork(app, id))?.next.actions).toEqual(["discard"]);
  expect(called).not.toContain("review-summary");
  fail.clear();
  await resume(await choose("重试"));
  expect((await output()).verdict).toBe("approved");
});

it("外部设备的点名项全部失败只能请原设备补交，清理评审工作区后卡片失效", async () => {
  const { app, code, id, start, pending } = await setup(["review-business"], ["review-business"]);
  const input = { ...code.input, branches: { personal: { branch: "demo" } }, peerReviewer: { caller: "paired-demo" } };
  await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), id);
  await expect(start()).rejects.toThrow(/评审没有完成/);
  const [card] = await pending();
  expect(card.options.map(o => o.label)).toEqual(["请原设备补交"]);
  expect((await codeWork(app, id))?.next.actions).toEqual(["clean"]);
  await discardCodeRun(app, id);
  expect((await getAsk(app, card.id)).status).toBe("cancelled");
});

it("外部设备只缺可选项时按已有结果汇总，不提供放行", async () => {
  const { app, code, id, start, pending, output } = await setup([]);
  const input = { ...code.input, branches: { personal: { branch: "demo" } }, peerReviewer: { caller: "paired-demo" } };
  await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), id);
  await recordReview(app, { codeRunId: id, round: 1, check: "reviewer", verdict: "approved", summary: "已查", findings: [] });
  expect((await start()).verdict).toBe("approved");
  expect((await output()).reviewLead).toMatchObject({ summary: expect.stringContaining("业务") });
  expect(await pending()).toHaveLength(0);
});

it("没有点名项时，旧版的全失败卡可拒绝重试，不能视作放行", async () => {
  const { app, start, pending, output, called } = await setup([], ["review-business"]);
  await expect(start()).rejects.toThrow(/评审没有完成/);
  const [card] = await pending();
  expect(card.options.map(o => o.label)).toEqual(["重试评审", "不用了"]);
  await answerAsk(app, card.id, { choice: 1, by: "owner" });
  expect(await pending()).toHaveLength(0);
  expect((await output()).reviewWaiver).toBeFalsy();
  expect((await output()).verdict).not.toBe("approved");
  expect(called).not.toContain("review-summary");
});

it.each([
  ["结论：通过", "approved", "approved"],
  ["结论: 需要修改", "changes_requested", "changes-requested"],
])("旧版单项评审只写文字也能按明确结论汇总（%s）", async (text, check, verdict) => {
  const { app, id, behavior, pending, start } = await setup(["review-business"], ["review-business"]);
  behavior.textOnly = text;
  behavior.failLead = true;
  expect((await start()).verdict).toBe(verdict);
  expect(await reviewFor(app, id, 1, "review-business")).toMatchObject({ verdict: check, summary: text });
  expect(await pending()).toHaveLength(0);
});

it("没有提交也没有旧版文字结论时按未完成处理；下一轮的点名不能改本轮的要求", async () => {
  const { app, id, behavior, pending, output, start, resume, choose } = await setup();
  behavior.textOnly = "还在查";
  expect(await start()).toMatchObject({ verdict: "awaiting-review" });
  await setRoundReview(app, id, { checks: ["reviewer"] });
  const [card] = await pending();
  behavior.textOnly = "{}";
  await answerAsk(app, card.id, { text: "放行", by: "owner" });
  const [child] = await all<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='review'", id);
  await resume(child.id);
  expect((await reviewFor(app, id, 1, "review-business"))?.verdict).toBe("failed");
  expect((await output()).verdict).toBe("awaiting-review");
  expect((await output()).reviewWaiver).toBeFalsy();
  await resume(await choose("放行"));
  expect((await output()).verdict).toBe("approved");
  expect((await output()).reviewConclusion).toMatchObject({ approved: true, summary: expect.stringContaining("业务") });
});

it("专项档案失效时也要发起人决定。旧卡不能放行后来的一轮", async () => {
  const { app, id, start, pending, output } = await setup(["review-extra"], ["reviewer"]);
  expect(await start()).toMatchObject({ verdict: "awaiting-review" });
  const [card] = await pending();
  expect(card.question).toContain("review-extra");
  const choice = card.options.findIndex(o => o.label.includes("放行"));
  expect(choice).toBeGreaterThanOrEqual(0);
  await setRunOutput(app, id, { reviewHeads: { personal: "another" } });
  await expect(answerAsk(app, card.id, { choice, by: "owner" })).rejects.toMatchObject({ status: 409 });
  await setRunOutput(app, id, { reviewHeads: {} });
  await createRun(app, { userId: "owner", kind: "code", title: "续轮", spaceId: "personal", input: { continueFrom: id, round: 2 } });
  await expect(answerAsk(app, card.id, { choice, by: "owner" })).rejects.toMatchObject({ status: 409 });
  expect((await getAsk(app, card.id)).status).toBe("pending");
  expect((await output()).reviewWaiver).toBeFalsy();
});

it("专项重审只补本次范围和前轮没完成的点名项，补齐后不扩大以后的范围", async () => {
  const { app, id, start, called, fail } = await setup();
  await start();
  const targeted = async (round: number) => {
    const r = await createRun(app, { kind: "code", userId: "owner", spaceId: "personal", title: "只复查规范", input: {
      task: "复查命名", continueFrom: id, round, reviewOnly: ["review-style"], reviewChecks: ["review-business"], roundReview: { split: false },
    } });
    await setRunOutput(app, r.id, { reviewPlan: { checks: ["review-style"], maxRounds: 4, reasons: [] } });
    const response = await reviewRound(app, r.id, { runId: r.id, signal: new AbortController().signal, event() {} });
    return { response, r };
  };
  called.length = 0;
  expect((await targeted(2)).response.verdict).toBe("awaiting-review");
  expect(called.filter(c => c === "review-business")).toHaveLength(2);
  fail.clear();
  called.length = 0;
  const { response, r } = await targeted(3);
  expect(response.verdict).toBe("approved");
  expect((await getRun(app, r.id)).output.reviewPlan).toMatchObject({ required: ["review-business"] });
  expect((await getRun(app, id)).output.pendingReview).toBeFalsy();
  called.length = 0;
  await targeted(4);
  expect(called).toEqual(["review-style", "review-summary"]);
});

it("专项评审成功交卷后断线，保留结论，不误判为没有完成", async () => {
  const { app, id, start, called, behavior, fail, pending } = await setup();
  fail.clear();
  behavior.disconnect = true;
  expect((await start()).verdict).toBe("approved");
  expect(called.filter(c => c === "review-business")).toHaveLength(1);
  expect((await reviewFor(app, id, 1, "review-business"))?.verdict).toBe("approved");
  expect(await pending()).toHaveLength(0);
});

it("排队期间结果被替换，旧放行决定不能用于新的评审结果", async () => {
  const { app, id, start, choose, resume, output } = await setup();
  await start();
  const child = await choose("放行");
  await recordReview(app, { codeRunId: id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "重查后仍有问题", findings: [] });
  await expect(resume(child)).rejects.toMatchObject({ status: 409 });
  expect((await output()).verdict).not.toBe("approved");
  expect((await output()).pendingReview).toBeTruthy();
});

it("点名项只能由仍有所有仓库权限的原发起人放行，已有确认卡不能代答", async () => {
  const { app, code, id, start, pending, resume, output } = await setup(undefined, undefined, true);
  await start();
  const old = await askConfirm(app, code, null, "请确认", "已有改动");
  const [card] = await pending();
  const choice = card.options.findIndex(option => option.label.includes("放行"));
  expect(card.userId).toBe("dev");
  expect(card.answerers).toEqual(["dev"]);
  for (const by of ["owner", "supervisor", "code-assistant"]) {
    await expect(answerAsk(app, card.id, { choice, by })).rejects.toMatchObject({ status: 403 });
  }
  await expect(answerAsk(app, old.id, { by: "dev", choice: 0 })).rejects.toMatchObject({ status: 409 });
  await removeMember(app, "api", "dev");
  await expect(answerAsk(app, card.id, { choice, by: "dev" })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, card.id)).status).toBe("pending");
  await addMember(app, "api", "dev", "editor");
  await answerAsk(app, card.id, { choice, by: "dev" });
  const [child] = await all<{ id: string; user_id: string }>(app.db, "select id,user_id from runs where parent_id=? and kind='review'", id);
  expect(child.user_id).toBe("dev");
  await removeMember(app, "api", "dev");
  await expect(resume(child.id)).rejects.toMatchObject({ status: 403 });
  expect((await output()).pendingReview).toBeTruthy();
  await addMember(app, "api", "dev", "editor");
  await resume(child.id);
  expect((await output()).reviewWaiver).toMatchObject({ by: "dev", askId: card.id });
  expect((await output()).pendingReview).toBeFalsy();
});

it("外部评审缺少点名档案时，恢复后只让原设备补交，还差一项也不提前汇总", async () => {
  const { app, code, id, pending, output, resume, start, called } = await setup(["extra-a", "extra-b"], ["reviewer"]);
  const input = { ...code.input, branches: { personal: { branch: "demo" } }, peerReviewer: { caller: "paired-demo" } };
  await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), id);
  const submit = (check: string) => recordReview(app, { codeRunId: id, round: 1, check, verdict: "approved", summary: "已核对", findings: [] });
  const saved = await submit("reviewer");
  expect(await start()).toMatchObject({ verdict: "awaiting-review" });
  expect(await peerReviewTask(app, id, "paired-demo", { model: "example-model" })).toContain("评审档案不存在或未启用");
  const [ask] = await pending();
  expect(ask.allowText).toBe(false);
  await expect(answerAsk(app, ask.id, { text: "再查一次", by: "owner" })).rejects.toMatchObject({ status: 400 });
  await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow(/恢复/);
  for (const name of ["extra-a", "extra-b"]) {
    saveAgentSpec(app, { name, description: "查看项目约定", prompt: "核对约定", tools: ["search"] }, "user");
    app.config.review.checks[name] = { label: name, blocks: "major", guide: "", when: null };
  }
  await answerAsk(app, ask.id, { choice: 0, by: "owner" });
  expect((await output()).reviewStage).toBe("peer");
  const check = (name: string, caller = "paired-demo") => acceptPeerSubmission(app, id, caller, name, "example-model");
  await expect(check("extra-a", "other-device")).rejects.toMatchObject({ status: 403 });
  await expect(check("reviewer")).rejects.toMatchObject({ status: 409 });
  await check("extra-a");
  await submit("extra-a");
  expect(await peerSubmitted(app, id)).toContain("还差：extra-b");
  expect(await peerReviewTask(app, id, "paired-demo", { model: "example-model" })).toContain("还没提交：extra-b");
  await check("extra-b");
  await submit("extra-b");
  expect(await peerSubmitted(app, id)).toContain("已开始汇总");
  const children = await all<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='review'", id);
  expect(children).toHaveLength(1);
  await resume(children[0].id);
  expect((await output()).verdict).toBe("approved");
  expect((await reviewFor(app, id, 1, "reviewer"))?.id).toBe(saved);
  expect(called).toEqual([]);
});

it.each(["工作分支", "旧补丁"])("%s 改变后不能沿用旧卡放行，放行后再变化也不能确认", async mode => {
  const { app, id, start, pending, resume, choose, output } = await setup();
  const repo = join(app.runsDir, id, "repo");
  mkdirSync(repo, { recursive: true });
  const command = (...args: string[]) => {
    const out = git(repo, ["-c", "user.name=Example", "-c", "user.email=demo@example.org", ...args]);
    expect(out.ok).toBe(true);
    return out.stdout.trim();
  };
  command("init", "-q", "-b", "main");
  const commit = (text: string) => {
    writeFileSync(join(repo, "file"), text);
    command("add", "file");
    command("commit", "-qm", text);
    return command("rev-parse", "HEAD");
  };
  const base = commit("base");
  const reviewed = commit("first");
  const commits = mode === "工作分支";
  const tree = join(app.runsDir, id, "detached");
  command("worktree", "add", "-q", "--detach", tree, reviewed);
  const next = commit("second");
  const use = (version: string) => {
    if (commits) command("branch", "-f", "topic", version);
    else writeFileSync(join(tree, "file"), version);
  };
  use(reviewed);
  await setRunOutput(app, id, { worktrees: [{ space: "personal", path: tree, branch: "topic", base, commits }] });
  await start();
  const [card] = await pending();
  use(next);
  if (commits) await expect(answerAsk(app, card.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 409 });
  await expect(answerAsk(app, card.id, { by: "owner", choice: card.options.findIndex(o => o.label.includes("放行")) })).rejects.toMatchObject({ status: 409 });
  expect((await getAsk(app, card.id)).status).toBe("pending");
  use(reviewed);
  await resume(await choose("放行"));
  expect((await output()).verdict).toBe("approved");
  use(next);
  if (commits) await expect(confirmBranchRun(app, id, { push: false })).rejects.toThrow(/放行已失效/);
  else await expect(applyCodeRun(app, id)).rejects.toThrow(/放行已失效/);
  expect((await output()).appliedAt).toBeFalsy();
});
