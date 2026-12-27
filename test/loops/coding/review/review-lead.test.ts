import { seqMap } from "../../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { codeChainFor, queueNextCodeRound, trySettleCodeChain, type CodeChain } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { recordReview, roundFindings, stopReason, applyRulings, blockingAccepted, type LeadResult } from "../../../../src/loops/coding/review/review.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, listRuns, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { run, dbLater } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { snapshot } from "../../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import { testApp } from "../../../helpers.ts";

/** Run a queued run's handler the way the worker does, and mark it finished. */
async function work(app: Awaited<ReturnType<typeof testApp>>, id: string, texts: Record<string, string> = {}) {
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  const r = await getRun(app, id);
  const out = await __testHandlers.get(r.kind)!({
    app, run: r, signal: new AbortController().signal,
    event: (type, data) => dbLater(async () => { await addRunEvent(app, id, type, data); const d = data as { phase?: string; text?: string }; if (type === "text" && d.phase) texts[d.phase] = (texts[d.phase] ?? "") + d.text; }),
    output: (data) => setRunOutput(app, id, data),
  }) as Record<string, unknown>;
  await setRunOutput(app, id, out ?? {});
  await run(app.db, "update runs set status = 'done' where id = ?", id);
  await trySettleCodeChain(app, r.kind === "review" ? String(r.input.codeRunId) : id);
  return out;
}

describe("review-lead", () => {
  it("拒绝评审问题互相合并，保留已经交过的有效裁决", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "调整退款" });
      await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "核对退款金额",
        findings: ["金额不对", "折扣没扣", "折后金额算错"].map(title => ({ title, severity: "major", detail: "", suggestion: "", evidence: [], confidence: "high" })) });
      const findings = () => roundFindings(app, r.id, 1);
      const [a, b, c] = (await findings()).map(f => f.id);
      const merge = (id: number, into: number) => ({ id, decision: "merge" as const, into });
      const accept = (id: number) => ({ id, decision: "accept" as const });
      const rule = (...rulings: Parameters<typeof applyRulings>[3]) => applyRulings(app, r.id, 1, rulings);
      await expect(rule(merge(a, a))).rejects.toThrow("另一条问题");
      await expect(rule(accept(a), merge(b, c), merge(c, b))).rejects.toThrow("循环合并");
      expect((await findings()).map(f => f.state)).toEqual(["open", "open", "open"]);
      await rule(merge(a, b), merge(b, c), accept(c));
      const saved = await findings();
      expect((await blockingAccepted(app, r.id, 1)).map(f => f.id)).toEqual([c]);
      await expect(rule(merge(c, a))).rejects.toThrow("循环合并");
      expect(await findings()).toEqual(saved);
      // Check the final graph: this batch changes the remaining finding from C to A.
      await rule(merge(c, a), accept(a));
      expect((await blockingAccepted(app, r.id, 1)).map(f => f.id)).toEqual([a]);
    } finally { app.db.close(); }
  });

  it("stops on a stalemate: the same blocking problem reported in three rounds in a row", async () => {
    const app = await testApp();
    const ids = await seqMap([1, 2, 3], async (round) => {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "改", input: { task: "改", round } });
      await recordReview(app, { codeRunId: r.id, round, check: "reviewer", verdict: "changes_requested", summary: "要改", findings: [
        { severity: "major", file: "a.ts", line: round, title: "金额 没有 四舍五入。", detail: "", suggestion: "", evidence: [], confidence: "high" },
        ...(round === 1 ? [{ severity: "major" as const, file: "b.ts", title: "另一个问题", detail: "", suggestion: "", evidence: [], confidence: "high" as const }] : []),
      ] });
      await applyRulings(app, r.id, round, (await roundFindings(app, r.id, round)).map((f) => ({ id: f.id, decision: "accept" as const })));
      return { runId: r.id, round };
    });
    expect(await stopReason(app, ids.slice(0, 2), 5, "revise")).toBeNull();
    expect(await stopReason(app, ids, 5, "revise")).toBe("stalemate");
    expect(await stopReason(app, ids, 3, "revise")).toBe("auto-limit");
    expect(await stopReason(app, ids.slice(0, 1), 5, "escalate")).toBe("escalated");
    app.db.close();
  });

  it("plans the review, rules on findings, re-reviews only what is affected and escalates when fixes do not converge", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: "reviewer,review-business,review-style" }, idleTimeoutMs: 60000 });
    app.config.agents.autoAdvance.codeRounds = 4;
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-lead-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    app.config.review = { checks: {}, rereviewAllEvery: 3 };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-api", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-api", title: "交办", input: { conversationId: t.id } });
      const r1 = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "按已发货行计算退款金额", repos: ["shop-api"] }, parentId: ask.id });
      await codeChainFor(app, r1);

      // Round 1 codes; review-lead picks the checks and the review runs on the same worktree, nobody asked.
      const texts: Record<string, string> = {};
      const reviewed = await work(app, r1.id, texts);
      expect((await getRun(app, r1.id)).output.reviewPlan).toMatchObject({ checks: ["reviewer", "review-business", "review-style"], maxRounds: 4 });
      expect(await listRuns(app, { kind: "review" })).toHaveLength(0);
      expect(reviewed.verdict).toBe("changes-requested");
      // The ruling session's tools (the planning session before it says its own lines).
      const leadTools = JSON.parse(texts.lead.split("\n").filter((l) => l.includes('"tools"')).at(-1)!).tools as string[];
      expect(leadTools).toContain("rule_review");
      expect(leadTools).not.toContain("submit_review");
      const out1 = (await getRun(app, r1.id)).output as { reviewLead: LeadResult; codeChain: CodeChain };
      expect(out1.reviewLead).toMatchObject({ by: "lead", verdict: "revise", rerun: ["review-business"] });
      const states = (await roundFindings(app, r1.id, 1)).map((f) => [f.check_name, f.severity, f.state]);
      expect(states).toContainEqual(["review-business", "major", "accepted"]);
      expect(states.filter(([, , s]) => s === "rejected").length).toBeGreaterThan(0);

      // Round 2 re-reviews business only; the same problem again does not converge: ask the owner.
      const r2 = await getRun(app, ((await getRun(app, ask.id)).output.codeChain as CodeChain).lastCodeRunId!);
      expect(r2.input).toMatchObject({ round: 2, reviewOnly: ["review-business"] });
      expect(r2.input.task).toContain("过滤已发货行");
      await work(app, r2.id);
      const out2 = (await getRun(app, r2.id)).output as { reviewPlan: { checks: string[] }; reviewLead: LeadResult; reviewStop: string; reviewAskId: string };
      expect(out2.reviewPlan.checks).toEqual(["review-business"]);
      expect(out2.reviewStop).toBe("not-converging");
      expect(((await getRun(app, ask.id)).output.codeChain as CodeChain)).toMatchObject({ awaitingUser: true, waitReason: "not-converging" });
      const card = JSON.stringify(await snapshot(app, (await getRun(app, ask.id)).output.codeChain as CodeChain));
      expect(card).toContain("停下来等你决定");
      expect(card).toContain("业务：要求修改");
      expect(card).toContain("负责人：");
      // The check line is a summary, not the run's raw repos output.
      expect(card).toContain("没有配置检查命令");
      expect(card).toContain("改了 1 个文件");
      expect(card).not.toContain("diffStat");
      const decide = await getAsk(app, out2.reviewAskId);
      expect(decide.question).toContain("没有收敛");
      expect((await listAsks(app, { status: "pending" })).map((a) => a.id)).toContain(decide.id);

      // The owner accepts the change as it is.
      await answerAsk(app, decide.id, { choice: decide.options.findIndex((o) => o.label === "接受现在的改动"), by: "owner" });
      expect((await getRun(app, r2.id)).output).toMatchObject({ verdict: "approved", acceptedByOwner: true });
      const chain = (await getRun(app, ask.id)).output.codeChain as CodeChain;
      expect(chain.awaitingUser).toBe(false);
      // The previous round reviewed a subset. The third must recover the full original plan.
      const next = await queueNextCodeRound(app, chain, "再核对整笔退款", { manual: true });
      expect(next!.run.input.reviewOnly).toBeUndefined();
      await work(app, next!.run.id);
      expect((await getRun(app, next!.run.id)).output.reviewPlan).toMatchObject({ checks: ["reviewer", "review-business", "review-style"] });
    } finally {
      await server.close();
      app.db.close();
    }
  }, 180000);
});
