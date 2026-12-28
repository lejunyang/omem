import { reviewAddress, reviewAnswerGuard } from "../review-decisions.ts";
import { createWorkerAsk, longTaskForRun } from "../../supervise/supervisor-code.ts";
import type { ViewComponent } from "../../../kernel/asks/ui-blocks.ts";
import type { App } from "../../../core/app.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { one } from "../../../core/db.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { cancelHostAsks, createAsk, setAskResult, type Ask } from "../../../kernel/asks/asks.ts";
import { type CodeChain, reportConversation, setChainAwaitingUser } from "../tasks/code-chain.ts";
import { latestRound } from "../code-steer.ts";
import { pendingReview, reviewBusy, requireCurrentReview, requireReviewed, type ReviewWaiver } from "./required.ts";
import { isBranchReview, worktreesOf } from "../code.ts";
import { reviewInput } from "./review-resume.ts";
import { requireReplaceableReviews, reviewChecks, roundFindings, SEVERITY_LABEL, STOP_LABEL, type LeadResult, type ReviewPlan, type Severity, independenceWarnings } from "./review.ts";
import { isTaskWork, roundText, workTitle } from "../tasks/code-tasks.ts";
import { createRun, getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { reviewCardLinks } from "./review-card.ts";
import { confirmDestination } from "../branch/code-branch.ts";
import { ownGit, pushHint, requirePushLogins } from "../branch/delegation-remote.ts";
import { type Out, chainOf, roundOf, currentPoints, designDigestOf } from "./context.ts";

export const guardReviewAnswer = reviewAnswerGuard(longTaskForRun);

// ---- asking the owner ---------------------------------------------------------------------------

/** How long a failed review check waits before its automatic second try. */
export let REVIEW_RETRY_DELAY_MS = 30_000;
export function setReviewRetryDelayForTests(ms: number) {
  REVIEW_RETRY_DELAY_MS = ms;
}

const RETRY_FAILED = "只重试没完成的";
const RETRY_ALL = "全部重新评审";
const RETRY_NO = "不用了";
const WAIVE = "本轮放行未完成项";

/**
 * Checks that failed twice: the owner decides whether to run them again. When the others came
 * through, retrying just the failed ones is the first choice. A task stage already ruled on
 * has turned findings into tasks and offers only another round. A stage held here has not.
 */
export async function askRetry(app: App, run: Run, chain: CodeChain | null, failed: { name: string; check: string; error: string }[], o: { all: boolean; partial: boolean; required?: string[] }) {
  const { all } = o;
  const must = failed.filter(f => o.required?.includes(f.name));
  const partial = (o.partial || !!must.length) && !all;
  const peer = !!run.input.peerReviewer;
  const retry = peer ? "请原设备补交" : "重试评审";
  // A required review with no result needs its retry card until the work is discarded.
  const labels = partial
    ? [...(peer ? [retry] : [failed.length === 1 ? `只重试${failed[0].check}` : RETRY_FAILED, RETRY_ALL]), must.length ? WAIVE : RETRY_NO]
    : must.length ? [retry] : [retry, RETRY_NO];
  const question = [
      peer ? `「${truncate(run.title, 40)}」的外部评审还有缺项。` : `「${truncate(run.title, 40)}」的评审${all ? "没有完成" : `有 ${failed.length} 项没有完成，其余已出结论`}，自动重试一次后仍然失败。要重试吗？`,
      await reviewCardLinks(app, run),
      ...(must.length ? [`你点名的${must.map(f => f.check).join("、")}还没查完。${all ? "还没有评审结论，需先重试。" : "先补审，或明确放行后按已有结果汇总。放行不会取消已有问题，也不会确认推送。"}`] : []),
      failed.map((f) => `- ${f.check}：${truncate(f.error, 160)}`).join("\n"),
      peer ? "请先恢复缺少的评审档案，再让原设备用 review_task 查看待补交的项目。" : partial
        ? "只重试没完成的项时，已出结论的项沿用这一轮的结果；也可以整轮重新评审。直接回一句补充要求的话，只重试没完成的项。"
        : "重试会重新跑这一轮的全部评审项。",
    ].join("\n\n");
  const [flowCard] = extensions("flowQuestionCard");
  const card = await flowCard?.(app, run, await runUser(app, run.id), "评审未完成", question);
  return createAsk(app, {
    ...await reviewAddress(app, run),
    conversationId: chain ? await reportConversation(app, chain) : null,
    question, options: labels.map((label) => ({ label })), allowText: !peer,
    context: { handler: "review-retry", ...(card && { stageCard: { ...card, textAction: "补充要求并重试" } }), codeRunId: run.id, ...(partial ? { failed: failed.map((f) => f.name), labels } : {}), ...(must.length ? { required: o.required } : {}) },
  });
}

type RetryContext = { codeRunId: string; failed?: string[]; labels?: string[]; required?: string[] };
function retryRequest(ask: Ask, ctx: RetryContext) {
  // Cards from before the per-check choice: 0 = retry the round.
  const picked = ask.choice === null ? null : ctx.labels ? ctx.labels[ask.choice] : ask.choice === 0 ? RETRY_ALL : RETRY_NO;
  if (picked === RETRY_NO || (!picked && !ask.answer)) return null;
  const only = ctx.failed?.length && picked !== RETRY_ALL ? ctx.failed : undefined;
  const note = (ask.choice === null ? ask.answer : ask.answer?.slice(ask.options[ask.choice].label.length + 1))?.trim() || undefined;
  return { only, note, waive: picked === WAIVE && !!ctx.required?.length };
}

export async function guardRetryAnswer(app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) {
  await guardReviewAnswer(app, ask, context, by);
  const ctx = context as RetryContext;
  const request = retryRequest(answer, ctx);
  if (!request) return;
  const run = await getRun(app, ctx.codeRunId);
  if (await reviewBusy(app, run)) throw new HttpError(409, "这次评审还在进行，等它结束再重试");
  const root = await getRun(app, String(run.input.continueFrom ?? run.id));
  if (root.output.appliedAt || root.output.discardedAt || (await latestRound(app, run.id)).id !== run.id ||
      (run.output.reviewRetryAskId !== undefined && run.output.reviewRetryAskId !== ask.id))
    throw new HttpError(409, "这张评审卡已失效，请查看最新一轮评审");
  if (ctx.required?.length && (run.output.reviewStage !== "incomplete" || run.output.reviewAskId !== ask.id ||
      pendingReview(root)?.codeRunId !== run.id)) throw new HttpError(409, "这次评审的未完成项已经变化");
  const { versions, same, moved } = reviewInput(run, await worktreesOf(app, root.id));
  if (moved) throw new HttpError(409, "工作分支的提交已经变化，请在最新提交上重新评审。");
  if (request.waive) {
    await requireCurrentReview(app, run, versions);
    return;
  }
  if (run.input.peerReviewer && ctx.required?.length) {
    if (request.note) throw new HttpError(400, "请用按钮让原设备补交。补充要求请直接告诉原设备。");
    const available = new Set(reviewChecks(app).filter(c => !c.missing).map(c => c.name));
    if (ctx.required.some(c => !available.has(c))) throw new HttpError(409, "请先恢复并启用缺少的评审档案，再请原设备补交");
    if (!same) throw new HttpError(409, "代码已经变化，请发起复审");
    return;
  }
  // A task stage already settled keeps its findings and retries in a new round.
  const plan = (run.output as Out).reviewPlan;
  if (!plan || (!ctx.required?.length && await isTaskWork(app, run.id))) return;
  const changed = run.output.reviewHeads && !same;
  await requireReplaceableReviews(app, run.id, roundOf(run), request.only && !changed ? request.only : plan.checks,
    changed ? "代码已经变化，请另开一轮评审。" : undefined);
}

/** Queue the continuation and save any explicit waiver in the answer transaction, including for deferred channel clicks. */
export async function commitRetryAnswer(app: App, ask: Ask, context: Record<string, unknown>): Promise<string | undefined> {
  const ctx = context as RetryContext;
  const request = retryRequest(ask, ctx);
  if (!request) return;
  const { only, note, waive } = request;
  const run = await getRun(app, ctx.codeRunId);
  const title = waive ? "汇总已完成的评审项" : only ? "重试评审项" : "重新评审";
  if (ctx.required?.length) {
    const chain = await chainOf(app, run);
    if (chain?.awaitingUser && chain.waitReason === "review") await setChainAwaitingUser(app, chain, false);
  }
  if (run.input.peerReviewer && ctx.required?.length && !waive) {
    await setRunOutput(app, run.id, { verdict: "awaiting-peer", reviewStage: "peer", reviewRetryAskId: null });
    return;
  }
  const child = await createRun(app, { kind: "review", spaceId: run.spaceId, title: `${title}：${truncate(run.title, 60)}`,
    input: { codeRunId: run.id, note, ...(waive ? { waivedAskId: ask.id } : only ? { only } : { retryAll: true }) },
    parentId: run.id, userId: await runUser(app, run.id) });
  const waiver: ReviewWaiver | null = waive ? { runId: child.id, askId: ask.id, by: ask.answeredBy!, at: ask.answeredAt ?? now(), round: roundOf(run), checks: ctx.required! } : null;
  await setRunOutput(app, run.id, { verdict: null, reviewStage: "queued", reviewConclusion: null, reviewStop: null,
    reviewRetryAskId: null, ...(waiver && { reviewWaiver: waiver }) });
  await cancelHostAsks(app, run.id, ["review-done", "review-escalation"]);
  return waive ? "已记录本轮放行的缺项，正在汇总其余评审结果。" : undefined;
}

/** How many problems a card names; the rest are on the web page. */
const CARD_FINDINGS = 5;
const SEVERITY_RANK: Record<string, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };
const bySeverity = <T extends { severity: string; id: number }>(list: T[]) => [...list].sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.id - b.id);

/**
 * review-lead's conclusion as a card shows it: its first sentence, then at most four points of a
 * line each. The role writes it that way (src/loops/coding/roles/review-lead.md); here it is only laid out, and cut
 * when it comes longer — an older or customized role's single paragraph is cut as it is.
 */
export function conclusionText(summary: string): string {
  const lines = summary.split("\n").map((l) => l.trim()).filter(Boolean);
  const point = (l: string) => /^([-*•·]|\d+[.、)])\s+/.test(l);
  const first = lines.findIndex(point);
  if (first < 0) return cutLine(lines.join(" "), 240);
  const points = lines.filter(point).map((l) => l.replace(/^([-*•·]|\d+[.、)])\s+/, ""));
  // What it wrote after the points (where to read more, a link) stays, as one line.
  const after = lines.slice(first).filter((l) => !point(l)).join(" ");
  return [cutLine(lines.slice(0, first).join(" "), 160), ...points.slice(0, 4).map((l) => `- ${cutLine(l, 120)}`), cutLine(after, 160)].filter(Boolean).join("\n");
}

/** truncate, but never through the middle of a Markdown link (a cut link shows as raw text). */
function cutLine(text: string, max: number): string {
  const link = /\[[^\]]*\]\([^)]*\)/g;
  if (text.replace(link, (m) => m.slice(1, m.indexOf("]"))).length <= max) return text;
  let end = max - 1;
  for (const m of text.matchAll(link)) if (m.index < end && m.index + m[0].length > end) end = m.index + m[0].length;
  return `${text.slice(0, end)}…`;
}

/** Git's “3 files changed, 40 insertions(+), 2 deletions(-)” as “3 个文件（+40 −2）”. */
function changeSize(diffStat: string): string {
  const last = diffStat.trim().split("\n").pop() ?? "";
  const n = (re: RegExp) => Number(last.match(re)?.[1] ?? 0);
  const files = n(/(\d+) files? changed/);
  return files ? `${files} 个文件（+${n(/(\d+) insertions?/)} −${n(/(\d+) deletions?/)}）` : last.trim();
}

/** The repository checks that failed, by name: a pass is not news. */
function failedChecks(run: Run): string {
  const repos = ((run.output as Out).repos ?? []).filter((r) => r.check && r.check.code !== 0);
  return repos.map((r) => `${repos.length > 1 || ((run.output as Out).repos ?? []).length > 1 ? `${r.space}：` : ""}\`${truncate(r.check!.command, 80)}\`（退出码 ${r.check!.code}）`).join("；");
}

/** The change points the code leaves undone or half done, by name; nothing when the requirement is covered. */
async function requirementGaps(app: App, run: Run): Promise<string> {
  const pts = await currentPoints(app, run);
  const named = (status: string) => pts.filter((p) => p.status === status).map((p) => `「${truncate(p.title, 30)}」`);
  const list = (label: string, names: string[]) => (names.length ? `${label} ${names.slice(0, 4).join("")}${names.length > 4 ? ` 等 ${names.length} 点` : ""}` : "");
  return [list("没实现", named("missing")), list("部分实现", named("partial"))].filter(Boolean).join("；");
}

/**
 * A finished review in a few lines for the owner's card: the ruling, what is wrong (a failed check,
 * the most serious problems the fix would take up, the parts of the requirement not done) — not what
 * went fine, and not the size of the diff.
 */
export async function reviewDigest(app: App, run: Run, round: number, lead: LeadResult) {
  const warnings = await independenceWarnings(app, run.id, round);
  const findings = (await roundFindings(app, run.id, round)).filter((f) => !["rejected", "merged"].includes(f.state));
  const counts = (["blocker", "major", "minor", "nit"] as const).map((s) => [s, findings.filter((f) => f.severity === s).length] as const).filter(([, n]) => n);
  const toFix = bySeverity(await fixCandidates(app, run.id, round));
  const failed = failedChecks(run);
  const gaps = await requirementGaps(app, run);
  const design = await designDigestOf(app, run);
  return [
    lead.summary ? `**结论**：${conclusionText(warnings ? lead.summary.replace(warnings, "").trim() : lead.summary)}` : "",
    warnings,
    failed ? `**检查没通过**：${failed}` : "",
    counts.length ? `**问题**：${counts.map(([s, n]) => `${SEVERITY_LABEL[s]} ${n}`).join(" · ")}${toFix.length ? `，默认要改 ${toFix.length} 个` : ""}` : "**问题**：没有",
    toFix.slice(0, CARD_FINDINGS).map((f, i) => `${i + 1}. [${SEVERITY_LABEL[f.severity as Severity]}] ${truncate(f.title, 70)}`).join("\n"),
    toFix.length > CARD_FINDINGS ? `……另有 ${toFix.length - CARD_FINDINGS} 个，在网页上看` : "",
    gaps ? `**需求没做全**：${gaps}` : "",
    design,
  ].filter(Boolean).join("\n");
}

/**
 * What a review concluded, kept on the run (`output.reviewConclusion`) for whoever passes it on: a
 * flow's stage card, the assistant that asked for the review. `others`: someone else's branch — the
 * problems are for its author, nothing here fixes them.
 */
export type ReviewConclusion = {
  title: string; approved: boolean; others: boolean; round: number;
  /** review-lead's conclusion as written, and laid out for a card. */
  summary: string; text: string;
  counts: Partial<Record<Severity, number>>;
  /** The problems to fix, most serious first. */
  findings: { id: number; severity: Severity; title: string; file: string | null; line: number | null }[];
  failedChecks: string; gaps: string; rereview: string;
};
export async function reviewConclusion(app: App, run: Run, round: number, lead: LeadResult, d: { title: string; approved: boolean; others: boolean; rereview: string }): Promise<ReviewConclusion> {
  const open = (await roundFindings(app, run.id, round)).filter((f) => !["rejected", "merged"].includes(f.state));
  return {
    title: d.title, approved: d.approved, others: d.others, round,
    summary: lead.summary, text: conclusionText(lead.summary),
    counts: Object.fromEntries((["blocker", "major", "minor", "nit"] as const).map((s) => [s, open.filter((f) => f.severity === s).length] as const).filter(([, n]) => n)),
    findings: bySeverity(await fixCandidates(app, run.id, round)).slice(0, 50).map((f) => ({ id: f.id, severity: f.severity as Severity, title: f.title, file: f.file_path, line: f.line })),
    failedChecks: failedChecks(run), gaps: await requirementGaps(app, run), rereview: d.rereview,
  };
}

/**
 * Whether the review's item is in a flow that follows its code work (a stage carried by, or done
 * on, the `code-work` object): that flow puts the conclusion before the owner on its stage card.
 */
export async function flowTakesResult(app: App, itemId: string | undefined): Promise<boolean> {
  if (!itemId || !await one(app.db, "select 1 from items where id = ?", itemId)) return false;
  const { itemFlow } = await import("../../flows/store.ts");
  const flow = await itemFlow(app, itemId);
  const follows = (spec: unknown) => typeof spec === "object" && !!spec && "object" in spec && (spec as { object: string }).object === "code-work";
  return !!flow && !flow.endedAt && (flow.definition.stages ?? []).some((s) => follows(s.by) || follows(s.done));
}

/** The findings a fix takes up without the owner picking: their own “改”, else the accepted and the serious open ones. */
async function fixCandidates(app: App, codeRunId: string, round: number) {
  return (await roundFindings(app, codeRunId, round)).filter((f) => {
    const decision = (f as { decision?: string | null }).decision;
    if (decision) return decision === "fix";
    return f.state === "accepted" || (f.state === "open" && (f.severity === "blocker" || f.severity === "major"));
  });
}

const FIX = "按评审修改";
const LATER = "先不改";
const APPLY = "应用到仓库";
const CONFIRM = "确认并推送";
const DISCARD = "丢弃改动";

/** The end of a review that needs nothing more from the reviewers: what the owner can do next, as buttons. */
export async function askDone(app: App, run: Run, chain: CodeChain | null, d: { title: string; digest: string; approved: boolean; branchReview: boolean }) {
  const toFix = bySeverity(await fixCandidates(app, run.id, roundOf(run)));
  // A passed branch review with nothing to fix leaves nothing to decide.
  const branch = (((await getRun(app, String(run.input.continueFrom ?? run.id))).output.worktrees ?? []) as { commits?: boolean }[]).some((w) => w.commits);
  const labels = !d.branchReview && chain && d.approved ? [branch ? CONFIRM : APPLY, DISCARD] : toFix.length || !d.approved ? [FIX, LATER] : null;
  if (!labels) return null;
  const hint = labels[0] === FIX
    ? `点“${FIX}”就改默认要改的这 ${toFix.length || "几"} 个问题；可以在输入框补充要求（也会一起改）。要逐个挑选，在网页上的“概览”里选。`
    : branch
    ? `改动已经按提交在工作分支上；${await confirmDestination(app, run.id)}，归还工作区。要压缩提交、改分支名或先在仓库目录检出验证，在网页的运行页操作。${labels[0] === CONFIRM ? await pushHint(app, run.id) : ""}`
    : "改动在独立的工作区里，应用后成为仓库里未提交的修改。";
  // The most serious problems as a table: a line each, no file paths (where each is, and the rest, is on the web page).
  const view: ViewComponent[] | null = toFix.length
    ? [{ type: "table", title: labels[0] === FIX ? "默认要改的问题" : "要改的问题", columns: ["#", "级别", "问题"], rows: toFix.slice(0, CARD_FINDINGS).map((f, i) => [i + 1, SEVERITY_LABEL[f.severity as Severity], truncate(f.title, 70)]), ...(toFix.length > CARD_FINDINGS ? { note: `另有 ${toFix.length - CARD_FINDINGS} 个，在网页上看` } : {}) }]
    : null;
  const digest = view ? d.digest.split("\n").filter((l) => !/^\d+\. \[/.test(l) && !l.startsWith("……另有")).join("\n") : d.digest;
  return createAsk(app, {
    ...await reviewAddress(app, run),
    ...(chain ? { conversationId: await reportConversation(app, chain) } : {}),
    question: `**${d.title}**\n\n${await reviewCardLinks(app, run)}\n\n${digest}\n\n${hint}`,
    options: labels.map((label) => ({ label })),
    context: { handler: "review-done", codeRunId: run.id, labels },
    ...(view ? { ui: { view } } : {}),
  });
}

/**
 * The end of a task-driven delegation (code-loop.ts): confirm (push) or apply, or discard. `held`:
 * someone may settle the work first (code-confirm-hold.ts); the card goes out when they did not.
 */
export async function askConfirm(app: App, run: Run, chain: CodeChain | null, title: string, digest: string, held?: string | null) {
  const branch = (((await getRun(app, String(run.input.continueFrom ?? run.id))).output.worktrees ?? []) as { commits?: boolean }[]).some((w) => w.commits);
  const labels = [branch ? CONFIRM : APPLY, DISCARD];
  return createAsk(app, {
    ...await reviewAddress(app, run),
    ...(chain ? { conversationId: await reportConversation(app, chain) } : {}),
    question: `**${title}**\n\n${await reviewCardLinks(app, run)}\n\n${digest}\n\n${branch ? `改动已经按修改项提交在工作分支上；${await confirmDestination(app, run.id)}，归还工作区。还要改就直接说，或在网页上加修改项。${await pushHint(app, run.id)}` : "改动在独立的工作区里，应用后成为仓库里未提交的修改。"}`,
    options: labels.map((label) => ({ label })),
    context: { handler: "review-done", codeRunId: run.id, labels, ...(held ? { held } : {}) },
  });
}

/** A confirmation that cannot push yet (the initiator's Git login is missing) is refused with what to do, and the card stays to be clicked again. */
export async function guardDoneAnswer(app: App, ctx: Record<string, unknown>, answer: Ask) {
  const { codeRunId, labels } = ctx as { codeRunId: string; labels: string[] };
  if (answer.choice !== null && [APPLY, CONFIRM].includes(labels[answer.choice])) {
    const run = await getRun(app, codeRunId);
    requireReviewed(await getRun(app, String(run.input.continueFrom ?? run.id)));
    if (labels[answer.choice] === CONFIRM) await requirePushLogins(app, codeRunId);
  }
}

export async function onDoneAnswer(app: App, ask: Ask, ctx: { codeRunId: string; labels: string[] }) {
  const run = await getRun(app, ctx.codeRunId);
  const picked = ask.choice !== null ? ctx.labels[ask.choice] : null;
  const extra = (picked ? (ask.answer ?? "").slice(picked.length + 1) : ask.answer ?? "").trim();
  // What the owner knows the work by; which round this was is said in the text.
  const name = await workTitle(app, run.id) || run.title;
  const round = roundText(run);
  const link = `#/runs/${run.id}`;
    // The clicked card holds the result. Separate messages are for failures.
  const done = async (result: string, title: string) => {
    await setAskResult(app, ask.id, result);
    await notify(app, { userId: ask.userId, runId: run.id, title, body: result, link, urgency: "silent" });
  };
  try {
    if (picked === FIX || (!picked && extra)) {
      const { startFix } = await import("./review-fix.ts");
      const next = await startFix(app, run.id, { findingIds: (await fixCandidates(app, run.id, roundOf(run))).map((f) => f.id), text: extra || undefined }, ask.userId);
      await setAskResult(app, ask.id, `已开始修改（${roundText(next) || "新的一轮"}），改完会检查、评审，再告诉你。`);
    } else if (picked === APPLY || picked === CONFIRM) {
      const { applyCodeRun, requestCodeSync } = await import("../code.ts");
      const behind = picked === CONFIRM ? await (await import("../branch/code-branch.ts")).behindLanding(app, run.id) : [];
      if (behind.length) {
        for (const b of behind) await requestCodeSync(app, run.id, { space: b.space, onto: b.onto, mode: "merge" }, ask.userId);
        const again = (await getRun(app, String(run.input.continueFrom ?? run.id))).input.taskMode ? "没冲突、检查通过会再发一张确认卡，到时再点确认。" : "同步完了在交办页上再确认。";
        const body = `还没推送：${behind.map((b) => `${behind.length > 1 ? `${b.space} 的 ` : ""}${b.onto}`).join("、")} 上有这次交办之外的新提交，已经开始把它合进工作分支。${again}有冲突会另外问你。`;
        await setAskResult(app, ask.id, body);
        await notify(app, { userId: ask.userId, runId: run.id, title: `先同步再确认：${name}`, body, link });
        return;
      }
      const res = await applyCodeRun(app, run.id) as { pushed?: { branch: string }[]; notes?: string[] };
      if (picked === CONFIRM) await done([res.pushed?.length ? `已${await ownGit(app, run.id)}推送到 ${[...new Set(res.pushed.map((p) => p.branch))].join("、")}，工作区已归还。` : "已确认，工作区已归还，分支保留。", ...(res.notes ?? [])].join("\n"), `已确认并推送：${name}`);
      else await done("已应用：改动成为仓库工作区里未提交的修改，请在仓库里检查后提交。", `已应用到仓库：${name}`);
      if (picked === CONFIRM && res.pushed?.length) {
        const { checkGitSignalsAfterPush } = await import("../../flows/signals.ts");
        await checkGitSignalsAfterPush(app).catch((err) => console.warn("[omem] 推送成功后检查流程信号失败", err));
      }
    } else if (picked === DISCARD) {
      const { discardCodeRun } = await import("../code.ts");
      await discardCodeRun(app, run.id);
      await setAskResult(app, ask.id, "已丢弃，工作区已归还。");
    }
  } catch (e) {
    const what = picked ?? FIX;
    const why = (e as Error).message;
    await setAskResult(app, ask.id, `失败：没能${what}。${why}`);
    await notify(app, { userId: ask.userId, runId: run.id, title: `没能${what}：${name}`, body: `${round ? `${round}：` : ""}${why}\n\n${what === CONFIRM ? "提交都还在本地的工作分支上，没有丢。" : what === APPLY ? "改动还在交办自己的工作区里，没有丢。" : ""}处理后在交办页上再点一次。`, link, tone: "warning" });
  }
}

export async function escalate(app: App, run: Run, chain: CodeChain, lead: LeadResult, digest = "") {
  const options = [
    ...(lead.changeRequest ? [{ label: "按修改单再改一轮" }] : []),
    ...(lead.escalation?.options ?? []).slice(0, 3).map((o) => ({ label: o })),
    { label: "接受现在的改动" },
    { label: "先停下，我来调整" },
  ];
  return createWorkerAsk(app, {
    runId: run.id, userId: await runUser(app, run.id),
    conversationId: await reportConversation(app, chain),
    question: [
      `「${truncate(run.title, 40)}」第 ${lead.round} 轮评审后停了下来：${STOP_LABEL[lead.stop!]}。怎么继续？`,
      await reviewCardLinks(app, run),
      lead.escalation?.summary ?? lead.summary,
      digest,
      "也可以在卡片的输入框里写新的要求，作为下一轮的任务（在会话里直接说的话交给助手，不当作这里的回答）。",
    ].filter(Boolean).join("\n\n"),
    options: options.slice(0, 6),
    context: { handler: "review-escalation", codeRunId: run.id, labels: options.map((o) => o.label) },
  });
}
