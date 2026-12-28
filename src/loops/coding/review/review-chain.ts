import { seqEach, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { repoLessonsForTask } from "../injection.ts";
import { breaksText } from "../code-lessons.ts";
import type { App } from "../../../core/app.ts";
import { citeFinding } from "../../../context/sources/links/cite-anchors.ts";
import type { RoleName } from "../../../core/config.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { one, dbTurn } from "../../../core/db.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { cancelHostAsks, getAsk, registerAskHandler, type Ask } from "../../../kernel/asks/asks.ts";
import { queueNextCodeRound, maxCodeRounds, saveCodeChain, setChainAwaitingUser } from "../tasks/code-chain.ts";
import { isOthersReview, worktreesOf, type CodeInput } from "../code.ts";
import { latestRound, type RoundReview } from "../code-steer.ts";
import { finishReview, holdReview, requiredChecks, requireCurrentReview, requireReviewed, reviewRowIds, type MissingReview, type ReviewWaiver } from "./required.ts";
import {
  blockingAccepted, blocksAt, namedReviewAI, recordReview, requireReplaceableReviews, reviewChecks, reviewFor, roundFindings, stopReason, suggestionOf, SEVERITY_LABEL, STOP_LABEL,
  type LeadResult, type ReviewPlan, type Severity, type StopReason, checkLabel, lookBase, independenceWarnings,
} from "./review.ts";
import { runRole, type Actor } from "../../../kernel/agent/run/runner.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { thirdFixText, workRootOf, workTitle } from "../tasks/code-tasks.ts";
import { createRun, getRun, runUser, type RunContext, reviveReviewedRun, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { readAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { replyOf, selectionFailed } from "../../../kernel/agent/types.ts";
import { reviewInput, sameReviewHeads } from "./review-resume.ts";
import { reviewSessions, sessionBrief, sessionExecution, sessionName, sessionTools, type ReviewSession } from "./sessions.ts";
import { type Out, type RoundContext, chainOf, roundOf, reviewContext, splitChangePoints, type TaskReviewOptions, crossFamilyExecution } from "./context.ts";
import { REVIEW_RETRY_DELAY_MS, askRetry, commitRetryAnswer, guardRetryAnswer, reviewDigest, reviewConclusion, flowTakesResult, askDone, onDoneAnswer, escalate, guardDoneAnswer, guardReviewAnswer } from "./decisions.ts";

export { type RoundContext, codeRunOf, reviewContext, splitChangePoints, requestSplit, currentPoints, type TaskReviewOptions, crossFamilyExecution } from "./context.ts";
export { REVIEW_RETRY_DELAY_MS, setReviewRetryDelayForTests, conclusionText, reviewDigest, type ReviewConclusion, askDone, askConfirm } from "./decisions.ts";
export { peerReviewTask, acceptPeerSubmission, peerSubmitted } from "./external.ts";

/**
 * One review round of a coding delegation (docs/v2/loops/coding/review.md §4): the planned checks run in one
 * session or a few (sessions.ts); with a lead, review-lead rules on the findings (merge, accept / reject), writes the
 * change request and names what to re-review; the host then queues the next coding round, or stops
 * and asks the owner (round limit, no convergence, a stalemate, a disagreement on the approach).
 * It runs at the end of the coding run, or later as a `review` run (a retry, an outside Agent's submissions).
 * Everything it decides is written on the coding run, which the web page and Feishu card show.
 */

/** `only`: run just these checks again (the owner's retry of the ones that failed); the others keep this round's results. */
export async function reviewRound(app: App, codeRunId: string, rc: RoundContext, opts: { note?: string; task?: TaskReviewOptions; only?: string[] } = {}): Promise<{ verdict: string; continuedRunId?: string; lead?: LeadResult }> {
  const { run, input, out, plan: savedPlan, round, branchReview, root, original, worktrees, results, multi, workspace, spaces, indexed, infos, label, reviewTask } = await reviewContext(app, codeRunId, opts.note ?? rc.note, { since: opts.task?.since });
  if (!savedPlan) throw new HttpError(409, "这次交办还没有评审计划");
  const required = requiredChecks(savedPlan, run, original, !!opts.task);
  // A missing or inactive named profile still owes a result. Keep its name even if the planner omitted it.
  const plan = { ...savedPlan, required, checks: [...new Set([...savedPlan.checks, ...required])] };
  // An outside Agent on a paired device already submitted every check (and the split, if it made one).
  const peer = input.peerReviewer;
  const { heads: reviewHeads, versions, same: resume } = reviewInput(run, worktrees);
  const waiver = run.output.reviewWaiver as ReviewWaiver | undefined;
  const waived = waiver?.runId === rc.runId ? await requireCurrentReview(app, run, versions, waiver) : null;
  if (required.length) {
    if ((await latestRound(app, run.id)).id !== run.id || original.output.appliedAt || original.output.discardedAt)
      throw new HttpError(409, "请在最新一轮查看评审");
    // Restoring a worker that had already asked the owner must not resubmit the checks or send another card.
    if (resume && run.output.reviewStage === "incomplete" && run.output.reviewRetryAskId &&
        (await getAsk(app, String(run.output.reviewRetryAskId))).status === "pending") return { verdict: "awaiting-review" };
  }
  const previous = run.output.reviewRetry as { runId: string; ids: string[]; splitAt?: string | null } | undefined;
  const newRetry = previous?.runId !== rc.runId && !!(rc.retryAll || opts.only?.length);
  const redoAll = (!resume && !!run.output.reviewHeads) || (newRetry && !!rc.retryAll);
  const splitResult = (run.output.changePoints ?? run.output.designSplit) as { round: number; at?: string } | undefined;
  // Keep the old ids until replaced. If this retry itself is interrupted, only its new results count.
  const rows = !peer && (resume || redoAll || newRetry) ? await seqFlatMap(plan.checks, async (name) => {
    const row = await reviewFor(app, run.id, round, name);
    return row && row.verdict !== "failed" ? [row] : [];
  }) : [];
  const replaced = !peer && (redoAll || newRetry) ? {
    runId: rc.runId, ids: rows.filter(r => redoAll || opts.only?.includes(r.check_name)).map(r => r.id),
    ...(redoAll && splitResult && { splitAt: splitResult.at ?? null }),
  } : previous;
  const kept = new Map(rows.filter(r => !replaced?.ids.includes(r.id)).map(r => [r.check_name, r]));
  const toRun = plan.checks.filter((n) => !kept.has(n) && !waived?.failed.some(f => f.name === n));
  if (!peer && (redoAll || newRetry || replaced)) await requireReplaceableReviews(app, run.id, round, toRun);
  if (required.length) await holdReview(app, root, run.id, required);
  await setRunOutput(app, run.id, { reviewStage: "checks", reviewHeads, reviewVersions: Object.values(reviewHeads).includes(null) ? versions : undefined, reviewPlan: plan, ...(replaced && { reviewRetry: replaced }),
    ...(!resume || toRun.length ? { reviewLeadDraft: null, reviewLead: null } : {}) });
  const sessions = reviewSessions(app, plan, run.input as CodeInput);
  const apart = !peer && sessions.length < plan.checks.length ? `，分 ${sessions.length} 个会话` : "";
  rc.event("status", { text: kept.size
    ? `${waived ? "按发起人的决定汇总已完成的评审项" : toRun.length ? `重新评审没有完成的项：${toRun.map(label).join("、")}` : "评审项已完成，只接着汇总"}（${[...kept.keys()].map(label).join("、")}沿用这一轮的结论）`
    : `独立评审中：${plan.checks.map(label).join("、")}${apart}（${plan.reasons.join("；")}）` });
  // The requirement split into change points runs as a session of its own next to the checks, whatever
  // the checks are: left to the business check, a long submission would often come without it.
  let splitUnavailable = false;
  const splitOnce = () => splitChangePoints(app, run.id, rc).then(() => true, (e) => {
    splitUnavailable = selectionFailed(e);
    rc.event("status", { text: `需求拆分没有完成：${(e as Error).message}` });
    return false;
  });
  // The owner can leave the split out (“只做最简评审”): the change points stay as the last round had them.
  const splitKept = resume && splitResult?.round === round && replaced?.splitAt !== (splitResult.at ?? null);
  if (splitKept) rc.event("status", { text: "沿用这一轮已完成的需求拆分" });
  const noSplit = !!peer || !!waived || splitKept || (run.input as { roundReview?: RoundReview }).roundReview?.split === false || (!!opts.task && !opts.task.split);
  const split = noSplit ? Promise.resolve(true) : splitOnce();

  // Each session has read-only tools and one or more checks (sessions.ts); one failing does not stop the others.
  type Done = { name: string; text: string; ai: { profile?: string; model?: string; effort?: string }; profileId?: string };
  const outcomes = new Map<string, Done | Error>([...kept].map(([name, row]) => [name, { name, text: row.summary, profileId: row.profile_id ?? undefined,
    ai: { profile: row.profile_id ?? undefined, model: row.model ?? undefined, effort: row.effort ?? undefined } }]));
  const submitted = async (name: string) => (await reviewFor(app, run.id, round, name))?.id;
  const runSession = async (session: ReviewSession, names: string[], again: boolean) => {
    const info = infos.get(names[0]), tag = sessionName(names);
    if (!info || info.missing) {
      for (const name of names) outcomes.set(name, new Error("评审档案不存在或未启用"));
      return;
    }
    rc.event("status", { phase: "reviewer", check: tag, text: `开始评审：${names.map(label).join("、")}` });
    const before = new Map(await seqMap(names, async (n) => [n, await submitted(n)]));
    const handedIn = async (n: string) => await submitted(n) !== before.get(n);
    try {
      const spec = info.builtin ? undefined : readAgentSpec(app, names[0]);
      const role = (info.builtin ? names[0] : "reviewer") as RoleName;
      const actor: Actor = spec ? { spec } : { role };
      const roundReview = (run.input as { roundReview?: RoundReview }).roundReview;
      // What the owner named for this check comes first; then the model this session takes beside the others or in
      // a later round (sessions.ts sessionExecution), not on the second try: that model may be another device's,
      // and the device off; the functional check's older single pick.
      const execution = namedReviewAI(run.input as CodeInput, names[0]) ?? (again ? null : await sessionExecution(app, session, plan, opts.task ? null : round, roundReview?.rotate !== false))
        ?? (names[0] === "reviewer" ? input.reviewExecution : undefined) ?? await crossFamilyExecution(app, run.id, actor);
      const res = await runRole(app, {
        role,
        ...(spec ? { spec } : {}),
        reviewCheck: true,
        awayReview: true,
        ...(names.length > 1 ? { checks: names } : {}),
        execution,
        spaceId: run.spaceId!,
        spaces,
        alsoRead: indexed,
        task: `${reviewTask}\n\n${sessionBrief(app, names, infos, plan)}${opts.task ? `\n\n${taskCheckBrief(await opts.task.tasks())}` : ""}`,
        runId: rc.runId,
        ...workspace,
        signal: rc.signal,
        // Screenshots of what it checked; not the artifacts folder, which is the coder's (the checks share its run).
        addTools: ["attach_artifact", "report_tests", ...sessionTools(app, names)],
        onEvent: (e) => rc.event(e.type, { ...e, phase: "reviewer", check: tag }),
        profileId: info.builtin ? app.config.agents.roles[names[0]] : undefined,
        // A task-driven delegation keeps the session: it remembers what it raised and why.
        ...(opts.task ? { resumeSessionId: await opts.task.session(names), persistSession: true } : {}),
      });
      await opts.task?.onSession(names, res.sessionId, res.contextUsage?.used, res.ai);
      const text = replyOf(res).trim();
      // A check that only wrote text (an older customized prompt) still counts, by its verdict line.
      if (names.length === 1 && !await handedIn(names[0])) {
        const verdict = /结论[：:]\s*(通过|需要修改)/.exec(/结论[：:]/.test(text) ? text : res.text);
        if (verdict) await recordReview(app, { codeRunId: run.id, round, check: names[0], verdict: verdict[1] === "通过" ? "approved" : "changes_requested", summary: truncate(text, 4000), findings: [], ai: res.ai });
      }
      for (const name of names) outcomes.set(name, await handedIn(name)
        ? { name, text: names.length === 1 ? text : (await reviewFor(app, run.id, round, name))!.summary, ai: res.ai, profileId: res.profileId }
        : new Error("评审会话结束了，这一项没有提交结论"));
    } catch (e) {
      // A result handed in before the connection dropped stands, also in a single-check session.
      for (const name of names) {
        const row = await handedIn(name) ? (await reviewFor(app, run.id, round, name))! : null;
        outcomes.set(name, row ? { name, text: row.summary, profileId: row.profile_id ?? undefined, ai: { profile: row.profile_id ?? undefined, model: row.model ?? undefined, effort: row.effort ?? undefined } } : e instanceof Error ? e : new Error(String(e)));
      }
    }
  };
  const peerCheck = async (name: string) => {
    const row = await reviewFor(app, run.id, round, name);
    const profile = row?.profile_id ?? `peer:${peer!.caller}`;
    outcomes.set(name, row && row.verdict !== "failed" ? { name, text: row.summary, ai: { profile, model: row.model ?? undefined, effort: row.effort ?? undefined }, profileId: profile } : new Error(`设备 ${peer!.caller} 的外部 Agent 没有提交这一项`));
  };
  const runChecks = (wanted: string[], again = false) => Promise.all(sessions.flatMap((s) => { const names = s.names.filter((n) => wanted.includes(n)); return names.length ? [dbTurn(() => runSession(s, names, again))] : []; }));
  if (peer) await seqEach(toRun, peerCheck);
  else await runChecks(toRun);
  const splitOk = await split;
  if (rc.signal.aborted) throw new Error("CANCELLED");
  // A review is worth a second try (a stalled backend, a dropped connection, a check a session left out);
  // what fails again goes to the owner, who decides whether to try once more. The split gets its second try alongside.
  const unfinished = () => plan.checks.flatMap((name) => { const o = outcomes.get(name); return o instanceof Error ? [{ name, error: o.message }] : []; });
  const unavailable = unfinished().filter(f => selectionFailed(outcomes.get(f.name))).map(f => f.name);
  const retry = unfinished().flatMap(f => unavailable.includes(f.name) ? [] : [f.name]);
  if (unavailable.length || splitUnavailable) {
    const names = [...unavailable.map(label), ...(splitUnavailable ? ["需求拆分"] : [])];
    rc.event("status", { text: `${names.join("、")}的模型或思考强度不可用，保留已完成的评审，不重复请求同一配置。` });
  }
  const retrySplit = !splitOk && !splitUnavailable;
  if ((retry.length || retrySplit) && !rc.signal.aborted && !peer) {
    const what = [...retry.map(label), ...(retrySplit ? ["需求拆分"] : [])];
    rc.event("status", { text: `${what.join("、")}没有完成，${REVIEW_RETRY_DELAY_MS / 1000} 秒后自动重试一次` });
    await new Promise((ok) => { const t = setTimeout(ok, REVIEW_RETRY_DELAY_MS); rc.signal.addEventListener("abort", () => { clearTimeout(t); ok(null); }, { once: true }); });
    if (rc.signal.aborted) throw new Error("CANCELLED");
    await Promise.all([runChecks(retry, true), retrySplit ? splitOnce() : null]);
  }
  const failed = waived?.failed ?? unfinished();
  const must = failed.filter(f => required.includes(f.name)).map(f => f.name);
  if (!waived) for (const f of failed) await recordReview(app, { codeRunId: run.id, round, check: f.name, verdict: "failed", summary: f.error, findings: [] });
  const done = plan.checks.flatMap((name) => { const o = outcomes.get(name); return !o || o instanceof Error ? [] : [o]; });
  const single = plan.checks.length === 1 && done.length === 1;
  const notice = failed.length ? `未完成的评审项有${failed.map(f => label(f.name)).join("、")}。${waived ? "发起人已放行本轮缺项。" : ""}` : "";
  const reviewText = [notice, single
    ? done[0].text
    : [...await seqMap(done, async (d) => `### ${label(d.name)}（${(await reviewFor(app, run.id, round, d.name))?.verdict === "approved" ? "通过" : "需要修改"}）\n\n${d.text}`), ...failed.map((f) => `### ${label(f.name)}（没有完成）\n\n${f.error}`)].join("\n\n"), await independenceWarnings(app, run.id, round)].filter(Boolean).join("\n\n");
  const gap: MissingReview | null = failed.length ? { failed, required: must, message: notice, versions, rows: must.length ? await reviewRowIds(app, run.id, round) : [] } : null;
  await setRunOutput(app, run.id, { review: reviewText, reviewAI: done[0]?.ai, reviewAgent: done[0]?.profileId, reviewMissing: gap });
  if (rc.signal.aborted) throw new Error("CANCELLED");
  if (failed.length && !waived) {
    if (must.length) await holdReview(app, root, run.id, must);
    if (!peer || must.length) {
      await cancelHostAsks(app, run.id, must.length ? ["review-retry", "review-done", "review-escalation"] : "review-retry");
      const ask = await askRetry(app, run, await chainOf(app, run), failed.map((f) => ({ name: f.name, check: label(f.name), error: f.error })), { all: !done.length, partial: !opts.task, required: must });
      await setRunOutput(app, run.id, { reviewAskId: ask.id, reviewRetryAskId: ask.id, ...(must.length && {
        verdict: "awaiting-review", reviewStage: "incomplete", reviewConclusion: null, reviewLead: null, reviewStop: null,
      }) });
    }
  }
  if (!done.length) throw new Error(`评审没有完成（已自动重试一次，是否再试已发给本人）：${failed.map((f) => `${label(f.name)}：${f.error}`).join("；")}`);
  if (must.length && !waived) return { verdict: "awaiting-review" };

  // ---- ruling: review-lead, or the host's simple merge ----------------------------------------
  const priorLead = resume && !toRun.length && (run.output.reviewLead as LeadResult | undefined)?.round === round ? run.output.reviewLead as LeadResult : null;
  let lead: LeadResult = priorLead ?? await hostRuling(app, run.id, round, done.map((d) => ({ name: d.name, text: d.text })), single);
  if (priorLead) rc.event("status", { text: "沿用这一轮已完成的负责人汇总" });
  // An outside Agent's review is ruled by the host's merge: nobody here leads it.
  if (!peer && !priorLead) {
    await setRunOutput(app, run.id, { reviewStage: "lead", reviewLeadDraft: resume && !toRun.length ? run.output.reviewLeadDraft ?? null : null });
    rc.event("status", { text: "评审负责人汇总各评审项的问题" });
    try {
      await runRole(app, {
        role: "review-lead",
        hostSlot: "review-summary",
        reviewLead: true,
        addTools: ["propose_repo_lesson"],
        spaceId: run.spaceId!,
        spaces,
        alsoRead: indexed,
        task: await leadTask(app, run, plan, reviewTask, failed.map((f) => f.name), await opts.task?.tasks()),
        runId: rc.runId,
        ...workspace,
        signal: rc.signal,
        onEvent: (e) => rc.event(e.type, { ...e, phase: "lead" }),
        profileId: app.config.agents.roles["review-lead"],
        execution: namedReviewAI(run.input as CodeInput, "review-lead"),
      });
      const draft = ((await getRun(app, run.id)).output as Out).reviewLeadDraft;
      if (draft && draft.round === round) lead = { ...draft, by: "lead" } as LeadResult;
      else rc.event("status", { text: "评审负责人没有提交裁决，按各评审项的结论合并" });
    } catch (e) {
      if (rc.signal.aborted) throw e;
      rc.event("status", { text: `评审负责人没有完成（${(e as Error).message}），按各评审项的结论合并` });
    }
  }

  // Waiving an unavailable check leaves unresolved blocking findings of the completed checks in force.
  if (waived && lead.by === "lead" && lead.verdict === "approve") {
    const blocking = (await blockingAccepted(app, run.id, round)).filter(f => f.decision !== "wontfix" && f.decision !== "later");
    if (blocking.length) lead = { ...lead, by: "host", verdict: "revise", summary: "已完成的评审中仍有阻塞问题。",
      changeRequest: blocking.map(f => `- ${f.title} ${suggestionOf(f)}`).join("\n"), rerun: [...new Set(blocking.map(f => f.check_name))] };
  }
  const warnings = await independenceWarnings(app, run.id, round);
  if (warnings) lead = { ...lead, summary: `${lead.summary}\n${warnings}` };

  if (notice && !lead.summary.startsWith(notice)) {
    const summary = lead.by === "host" && lead.verdict === "approve" ? "已完成的评审项没有发现阻塞问题。" : lead.summary;
    lead = { ...lead, summary: `${notice}\n${summary}` };
  }
  if (required.length || original.output.waivedReviewHeads) {
    if ((await latestRound(app, run.id)).id !== run.id) throw new HttpError(409, "已有更新一轮的评审");
    const current = reviewInput(run, await worktreesOf(app, root));
    if (!sameReviewHeads(versions, current.versions)) throw new HttpError(409, "评审期间工作分支或补丁发生变化，请在最新提交上重新评审。");
    if (waived) await requireCurrentReview(app, await getRun(app, run.id), current.versions, waiver);
    await finishReview(app, root, run.id, waived);
  }

  // A task-driven delegation decides what comes next from its task list (code-loop.ts).
  if (opts.task) {
    lead = { ...lead, round };
    await setRunOutput(app, run.id, { reviewLead: lead, reviewStage: "done" });
    return { verdict: lead.verdict, lead };
  }

  // ---- what next ---------------------------------------------------------------------------
  let chain = await chainOf(app, run);
  if (chain && chain.maxRounds !== plan.maxRounds) {
    chain = { ...chain, maxRounds: plan.maxRounds };
    await saveCodeChain(app, chain, chain.askRunId, ...chain.rounds);
  }
  const rounds = (await seqMap(chain?.rounds ?? [run.id], (id) => getRun(app, id))).filter((r) => roundOf(r) <= round).map((r) => ({ runId: r.id, round: roundOf(r) }));
  // A re-review (rereview.ts): the earlier findings nobody looked at are marked so; one that is still there
  // and would block keeps the branch from passing, whatever this review's own findings are.
  const rere = branchReview ? await (await import("./rereview.ts")).settleRereview(app, run.id) : null;
  if (rere) await setRunOutput(app, run.id, { rereview: rere });
  const approved = lead.verdict === "approve" && !rere?.stillBlocking;
  let stop: StopReason | null = null;
  if (!approved) stop = !peer ? await stopReason(app, rounds, maxCodeRounds(app, chain), lead.verdict) : round >= maxCodeRounds(app, chain) ? "auto-limit" : null;
  lead = { ...lead, round, ...(stop ? { stop } : {}) };
  await setRunOutput(app, run.id, { reviewLead: lead, reviewStage: "done", reviewStop: stop, verdict: approved ? "approved" : "changes-requested" });

  // Reviewing an existing branch ends with the review: nobody here codes on it.
  if (!approved && !stop && chain && !branchReview) {
    // Keep the same delegation going: the coder resumes its session and works the change request.
    const every = app.config.review.rereviewAllEvery;
    const reviewOnly = !peer && (round + 1) % every !== 0 && lead.rerun.length ? lead.rerun : undefined;
    const next = await queueNextCodeRound(app, chain, `评审要求修改（第 ${round} 轮评审）：\n\n${lead.changeRequest.slice(0, 12000)}`, { resumeSessionId: (run.output as Out).coderSessionId, reviewOnly });
    if (next) {
      rc.event("status", { text: `评审要求修改，已在同一会话安排第 ${next.chain.round} 轮${reviewOnly ? `，下一轮只复审：${reviewOnly.map(label).join("、")}` : ""}` });
      await setRunOutput(app, run.id, { codeChain: next.chain });
      return { verdict: "changes-requested", continuedRunId: next.run.id };
    }
    stop = "auto-limit";
    await setRunOutput(app, run.id, { reviewStop: stop, reviewLead: { ...lead, stop } });
  }
  const others = isOthersReview(await getRun(app, run.id));
  const rereLine = rere ? (await import("./rereview.ts")).rereviewLine(rere, others) : "";
  const digest = `${rereLine ? `${rereLine}\n\n` : ""}${await reviewDigest(app, await getRun(app, run.id), round, lead)}`;
  // Named after the work the owner knows (the review's own title, the delegation's), not the round.
  const name = branchReview ? run.title.replace(/^复审：/, "") : await workTitle(app, run.id) || run.title;
  const branchResult = approved ? (notice ? "部分完成" : "通过") : "要求修改";
  const result = approved ? (notice ? "交办完成，部分评审未完成" : "交办完成，评审通过")
    : stop ? `交办第 ${round} 轮评审停下来等你决定：${STOP_LABEL[stop]}` : "交办评审要求修改";
  const title = branchReview ? `分支${rere ? "复审" : "评审"}${branchResult}：${name}` : `${result}：${name}`;
  // The conclusion as the card reads it, for whoever tells it on (a flow's stage, the assistant that asked).
  await setRunOutput(app, run.id, { reviewConclusion: await reviewConclusion(app, await getRun(app, run.id), round, lead, { title, approved, others, rereview: rereLine }) });
  // Someone else's branch: the review only says what it found. Nobody here is asked “fix it?” — the
  // code is the author's — so there is no card; whoever asked for the review takes the conclusion on.
  // The owner's next step otherwise goes out as a card with buttons, in the conversation that asked for the work.
  const ask = others ? null : stop && !peer && chain && !branchReview ? await escalate(app, run, chain, { ...lead, stop }, digest) : await askDone(app, run, chain, { title, digest, approved, branchReview });
  if (ask) await setRunOutput(app, run.id, { reviewAskId: ask.id });
  else {
    const { workForChild } = await import("../../../context/work/agent-work.ts");
    const work = chain?.separate ? null : await workForChild(app, run);
    // Told by someone else already — the item's flow shows it on its stage card, the assistant that
    // asked reports it in its conversation — it only goes into the web's list.
    const relayed = others && (!!chain || await flowTakesResult(app, input.itemId));
    await notify(app, {
      title, userId: await runUser(app, run.id),
      body: digest,
      link: `#/runs/${run.id}`,
      runId: run.id,
      ...(relayed ? { urgency: "silent" as const } : {}),
      // Inside a multi-agent work the nudge belongs to the work's current topic, not a private DM.
      ...(work ? { larkConversationId: work.workConversationId } : {}),
    });
  }
  // The item's timeline records the outcome (an item deleted since then has none).
  if (input.itemId && await one(app.db, "select 1 from items where id = ?", input.itemId)) {
    const { addItemEvent } = await import("../../../context/items/store.ts");
    const verdict = `${branchReview ? (rere ? "分支复审" : "分支评审") : `交办第 ${round} 轮评审`}${branchResult}`;
    await addItemEvent(app, input.itemId, "note", `${verdict}（${run.id}）${rereLine ? `；${rereLine}` : ""}${lead.summary ? `：${truncate(lead.summary, 400)}` : ""}`);
    // The verdict as a result on the line's timeline (items/changes.ts), once per review run.
    const { addChange } = await import("../../../context/items/changes/changes.ts");
    await addChange(app, { itemId: input.itemId, type: "result", origin: "review", source: `review:${run.id}`, runId: run.id, refs: [`run:${run.id}`], summary: verdict, detail: lead.summary ? truncate(lead.summary, 1000) : null });
  }
  return { verdict: approved ? "approved" : "changes-requested" };
}

/**
 * Without a lead: every finding at or above its check's blocking level must be fixed; checks
 * that found none pass. The change request lists those, then each asking check's own words.
 */
async function hostRuling(app: App, codeRunId: string, round: number, done: { name: string; text: string }[], single: boolean): Promise<LeadResult> {
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const findings = await roundFindings(app, codeRunId, round);
  const asking = (await seqMap(done, async (d) => {
    const info = infos.get(d.name) ?? { label: d.name, blocks: "major" as const };
    const row = (await reviewFor(app, codeRunId, round, d.name))!;
    const mine = findings.filter((f) => f.check_name === d.name);
    const blocking = mine.filter((f) => blocksAt(f.severity, info.blocks));
    // Findings below the check's blocking level do not hold the change, whatever the verdict said.
    const ok = !blocking.length && (row.verdict === "approved" || mine.length > 0);
    return { ...d, label: info.label, ok, blocking };
  })).filter((v) => !v.ok);
  const changeRequest = asking.map((v) => [
    single ? "" : `### ${v.label}`,
    v.blocking.map((f, i) => `${i + 1}. [${SEVERITY_LABEL[f.severity as Severity]}] ${f.file_path ? `${f.file_path}${f.line ? `:${f.line}` : ""} ` : ""}${f.title}${suggestionOf(f) ? `：${suggestionOf(f)}` : ""}`).join("\n"),
    v.text,
  ].filter(Boolean).join("\n\n")).join("\n\n");
  return {
    round,
    verdict: asking.length ? "revise" : "approve",
    summary: asking.length ? `${asking.map((v) => v.label).join("、")}评审要求修改` : "各评审项都通过",
    changeRequest,
    rerun: asking.map((v) => v.name),
    by: "host",
  };
}

/** What review-lead reads: this round's findings by number, earlier rulings, and the change. */
export const TASK_RULING = [
  "## 这次交办按修改项推进",
  "不用写修改单（change_request 可以不填）：你接受的每条问题都会变成一个修改项，编码 Agent 逐项改，由提出它的评审项验证。",
  "每条先问它和这次交办的关系：照需求和代码现在实际被调用的方式（谁调、怎么调、同时几个调用方、输入从哪来），它会不会让验收标准做不到、让用户或调用方拿到错的结果、丢数据或留下安全问题？",
  "- 会：接受，再判断能不能不问本人就改。说得清（哪里、什么情况下、错在哪）、改法明确、改动不大好回退的直接改，不按严重程度划线，一条“提示”符合也改。需求没说清或材料矛盾、用户看得到的行为有几种合理做法、超出原需求、数据迁移 / 对外接口 / 性能与成本的取舍、改动大不好回退的，在 `owner` 里写给本人的问题（一两句话，说清分歧和影响）和两三个选项；本人回答前这一项停着，别的项照做；",
  "- 问题成立，但只在现在的用法碰不到的情况下出现（假想的并发客户端、协议被故意乱用、极少见的时序、需求没要求的加固）：`defer` 记成以后再做，note 写要什么条件才会碰到。它不挡这次交付，同一分支的下一次交办会接上。评审项标的严重程度不改变这个判断；",
  "- 引用了仓库约定（lesson:<id>）、代码确实违反了的：接受，不用再问上面那一句；",
  "- 说不清问题在哪、只是风格偏好且项目没有约定的：驳回。",
  "和“已有的修改项”说的是同一件事的（等本人决定、还在改的也算），`merge` 并在 `task` 填那一项（如 T5），不要再接受成新的一项。已完成的项没改好或改出了新问题，accept / defer 为新的一项，`follows` 填那一项。同一处连着修了几层还在出问题，多半是做法不对或在磨用不到的边界：越往后越要严格地问它是不是需求真要的，宿主也会把超过两层的交给助手判断。",
  "verdict：没有要改的写 approve（只有 defer 的也是），有要改的写 revise；只有方案本身的分歧挡住了整件事才 escalate。",
].join("\n");

/** What a check of a task-driven delegation reads about the tasks already there. */
export const taskCheckBrief = (list: string) => `## 这次交办已有的修改项\n\n${list || "（没有）"}\n\n已经是修改项的问题（包括等本人决定、以后再做的）不要再提。某一项改过了还有问题，或者有新的情况要补充，照常提问题，在标题里写明是哪一项（如“T3 没改好：……”），评审负责人会把它并到那一项。\n\n先找会让需求的验收标准做不到、或在现在的实际用法下出错的问题。只在假想的用法下出现的（多个客户端并发、协议被故意乱用、极少见的时序），严重程度如实标，并在问题里写清要什么条件才会碰到；不要为了找出问题往越来越深的边界里挖。`;

export async function leadTask(app: App, run: Run, plan: ReviewPlan, reviewTask: string, failed: string[], tasks?: string) {
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const round = roundOf(run);
  const fmt = async (f: Awaited<ReturnType<typeof roundFindings>>[number]) => {
    const info = infos.get(lookBase(f.check_name));
    const blocking = info && blocksAt(f.severity, info.blocks);
    return `- #${f.id} [${checkLabel(infos, f.check_name)} · ${SEVERITY_LABEL[f.severity]}${blocking ? " · 达到阻塞级别" : ""}${breaksText(f)}] ${f.file_path ? `${f.file_path}${f.line ? `:${f.line}` : ""} ` : ""}${f.title}${f.detail ? `\n  ${await citeFinding(app, f.id, truncate(f.detail, 600))}` : ""}${f.owner_suggestion?.trim() ? `\n  建议（本人改写）：${truncate(f.owner_suggestion.trim(), 800)}` : f.suggestion ? `\n  建议：${truncate(f.suggestion, 400)}` : ""}`;
  };
  const now = await roundFindings(app, run.id, round);
  const chain = await chainOf(app, run);
  const earlier = await seqMap((await seqMap(chain?.rounds ?? [], (id) => getRun(app, id))).filter((r) => roundOf(r) < round), async (r) => {
    const l = (r.output as { reviewLead?: LeadResult }).reviewLead;
    const accepted = (await roundFindings(app, r.id, roundOf(r))).filter((f) => ["accepted", "open"].includes(f.state));
    return `### 第 ${roundOf(r)} 轮\n\n${l ? `结论：${l.verdict}；${l.summary}` : "（没有负责人裁决）"}\n${accepted.map((f) => `- [${infos.get(f.check_name)?.label ?? f.check_name}] ${f.title}`).join("\n") || "- （没有要改的）"}`;
  });
  const reviews = await seqMap(plan.checks, async (n) => {
    const row = await reviewFor(app, run.id, round, n);
    return `- ${infos.get(n)?.label ?? n}（${n}）：${row ? `${[row.profile_id, row.model, row.effort].filter(Boolean).join(" · ") || "模型未记录"}${row.independence === "same" ? "（和编码同一家模型）" : ""}；${row.verdict}；${truncate(row.summary.replace(/\s+/g, " "), 300)}` : "没有结果"}`;
  });
  return [
    `## 你在裁决第 ${round} 轮（最多 ${plan.maxRounds} 轮）`,
    `## 各评审项的结论\n\n${reviews.join("\n")}${failed.length ? `\n\n没有完成的评审项：${failed.join("、")}（不要替它们下结论，在 summary 里说明缺了哪项）` : ""}`,
    await independenceWarnings(app, run.id, round),
    `## 这一轮的问题\n\n${(await seqMap(now, fmt)).join("\n") || "（没有问题）"}`,
    "采纳的问题能提炼成这个仓库可复用的约定时，用 propose_repo_lesson 提议并带上 findings；是否同类由你判断，能机械表达才给 pattern 和 paths。",
    await repoLessonsForTask(app, run, { repos: async () => (await worktreesOf(app, String(run.input.continueFrom ?? run.id))).map(w => w.space), root: String(run.input.continueFrom ?? run.id), findings: now }),
    earlier.length ? `## 之前的轮次\n\n${earlier.join("\n\n")}\n\n同一个问题修过还在报时，判断是没修好还是评审要求不合理；连续僵持说明该交给本人（escalate）。` : "",
    tasks !== undefined ? `## 已有的修改项\n\n${tasks || "（没有）"}\n\n${TASK_RULING}` : `## 评审项（下一轮可选择只复审其中受影响的）\n\n${plan.checks.map((n) => `- ${n}（${infos.get(n)?.label ?? n}）：${SEVERITY_LABEL[infos.get(n)?.blocks ?? "major"]}及以上阻塞`).join("\n")}`,
    tasks !== undefined ? await thirdFixText(app, await workRootOf(app, run.id)) : "",
    reviewTask,
  ].filter(Boolean).join("\n\n");
}

/** A plan confirmation asked before review tiers were removed (2026-12-14): any answer starts the review as planned. */
async function onPlanAnswer(app: App, ask: Ask, ctx: { codeRunId: string }) {
  const run = await getRun(app, ctx.codeRunId);
  const chain = await chainOf(app, run);
  if (chain) await setChainAwaitingUser(app, chain, false);
  await setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  await createRun(app, { kind: "review", spaceId: run.spaceId, title: `评审：${truncate(run.title, 60)}`, input: { codeRunId: run.id, note: ask.choice === null ? ask.answer ?? undefined : undefined }, parentId: run.id, userId: await runUser(app, run.id) });
}

async function onEscalationAnswer(app: App, ask: Ask, ctx: { codeRunId: string; labels: string[] }) {
  const run = await getRun(app, ctx.codeRunId);
  const chain = await chainOf(app, run);
  const lead = (run.output as { reviewLead?: LeadResult }).reviewLead;
  const picked = ask.choice !== null ? ctx.labels[ask.choice] : null;
  if (!chain) return;
  if (picked === "接受现在的改动") {
    await setRunOutput(app, run.id, { verdict: "approved", ...(ask.answeredBy === "supervisor" ? { acceptedBySupervisor: true } : { acceptedByOwner: true }), reviewStop: null });
    await saveCodeChain(app, { ...chain, awaitingUser: false, waitReason: undefined }, chain.askRunId, ...chain.rounds);
    return;
  }
  if (picked === "先停下，我来调整") return;
  const who = ask.answeredBy === "supervisor" ? "助手" : "本人";
  // Another round: the lead's change request, the option the owner picked, or the owner's own words.
  const task = picked === "按修改单再改一轮" || picked === null && !ask.answer
    ? `评审要求修改（第 ${lead?.round ?? 1} 轮评审，${who}确认继续）：\n\n${lead?.changeRequest ?? ""}`
    : `${who}决定：${ask.answer ?? picked}\n\n${lead?.changeRequest ? `评审负责人的修改单（按本人的决定取舍）：\n\n${lead.changeRequest}` : ""}`;
  await queueNextCodeRound(app, chain, task, { manual: true, resumeSessionId: (run.output as Out).coderSessionId });
}

registerAskHandler("review-plan", (app, ask, ctx) => onPlanAnswer(app, ask, ctx as { codeRunId: string }), guardReviewAnswer);
registerAskHandler("review-retry", async () => {}, guardRetryAnswer, undefined, commitRetryAnswer);
async function guardConclusionAnswer(app: App, ask: Ask, ctx: Record<string, unknown>, by: string, answer: Ask) {
  await guardReviewAnswer(app, ask, ctx, by);
  if (ask.handler === "review-done") return guardDoneAnswer(app, ctx, answer);
  if (answer.choice !== null && (ctx.labels as string[])[answer.choice] === "接受现在的改动") {
    const run = await getRun(app, ask.runId!);
    requireReviewed(await getRun(app, String(run.input.continueFrom ?? run.id)));
  }
}
registerAskHandler("review-done", (app, ask, ctx) => onDoneAnswer(app, ask, ctx as { codeRunId: string; labels: string[] }), guardConclusionAnswer);
registerAskHandler("review-escalation", (app, ask, ctx) => onEscalationAnswer(app, ask, ctx as { codeRunId: string; labels: string[] }), guardConclusionAnswer);

// A confirmed plan reviews in a run of its own; the coding run it reviews keeps the results.
export async function runCodeReview(ctx: RunContext) {
  const { withEnvironmentWait } = await import("../environment/wait.ts");
  return withEnvironmentWait(ctx, () => runReview(ctx));
}
async function runReview(ctx: RunContext) {
  const { codeRunId, note, splitOnly, revise, only, retryAll, execution } = ctx.run.input as { codeRunId: string; note?: string; splitOnly?: boolean; revise?: boolean; only?: string[]; retryAll?: boolean; execution?: Execution };
  await requireCodeUser(ctx.app, await getRun(ctx.app, codeRunId), await runUser(ctx.app, ctx.run.id));
  const target = await getRun(ctx.app, codeRunId);
  await (await import("../checks/recheck-guard.ts")).requireRecheckIdle(ctx.app, String(target.input.continueFrom ?? target.id));
  const { waitingForEnvironment } = await import("../environment/wait.ts");
  const wait = waitingForEnvironment(ctx.run);
  if (wait) {
    const { prepareRepositories } = await import("../environment/prepare.ts");
    await prepareRepositories({ ...ctx, job: ctx.run, run: target, worktrees: await worktreesOf(ctx.app, String(target.input.continueFrom ?? target.id)), phase: wait.phase, force: wait.repair, checkOnly: true });
  }
  if (splitOnly) {
    await splitChangePoints(ctx.app, codeRunId, { runId: ctx.run.id, signal: ctx.signal, event: ctx.event }, { note, revise, execution });
    return { changePoints: true };
  }
  const { isTaskWork } = await import("../tasks/code-tasks.ts");
  // The round failed only because its first review could not run: this review came through, so it is done again
  // (its result card can be confirmed: code-branch.ts confirms only finished rounds).
  const revived = async <T,>(out: T) => { await reviveReviewedRun(ctx.app, codeRunId); return out; };
  const rc = { runId: ctx.run.id, signal: ctx.signal, event: ctx.event, retryAll, note };
  if (await isTaskWork(ctx.app, codeRunId)) {
    const { taskReview } = await import("../code-loop.ts");
    return revived(await taskReview(ctx.app, codeRunId, rc));
  }
  return revived(await reviewRound(ctx.app, codeRunId, rc, { only }));
}
