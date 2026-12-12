import { createWorkerAsk } from "../../../agents/supervisor-code.ts";
import type { ViewComponent } from "../../../agents/ui-blocks.ts";
import type { App } from "../../../core/app.ts";
import { notify } from "../../../core/notify.ts";
import { one } from "../../../core/db.ts";
import { truncate } from "../../../core/util.ts";
import { createAsk, setAskResult, type Ask } from "../../../agents/asks.ts";
import { type CodeChain, reportConversation } from "../../../agents/code-chain.ts";
import { isBranchReview } from "../../../agents/code.ts";
import { reviewChecks, reviewTiers, roundFindings, SEVERITY_LABEL, STOP_LABEL, type LeadResult, type ReviewPlan, type Severity, independenceWarnings } from "../../../agents/review.ts";
import { roundText, workTitle } from "../../../agents/code-tasks.ts";
import { createRun, getRun, setRunOutput, type Run } from "../../../agents/runs.ts";
import { reviewCardLinks } from "../../../agents/review-card.ts";
import { type Out, roundOf, currentPoints, designDigestOf } from "./context.ts";

// ---- asking the owner ---------------------------------------------------------------------------

/** Plan confirmation before reviews start (tiers with confirmPlan). */
export function askPlan(app: App, run: Run, chain: CodeChain | null, plan: ReviewPlan) {
  const tiers = reviewTiers(app).filter((t) => t.id !== plan.tier);
  const labels = new Map(reviewChecks(app).map((c) => [c.name, c.label]));
  const options = [{ label: "按计划开始评审" }, ...tiers.slice(0, 4).map((t) => ({ label: `改用「${t.name}」档` }))];
  // What the coder did, so the card says more than “done”.
  const out = run.output as Out;
  // How big the change is weighs on the tier to pick; a check is only named when it failed.
  const repos = (out.repos ?? []).filter((r) => r.diffStat);
  const change = repos.map((r) => `${repos.length > 1 ? `${r.space} ` : ""}${changeSize(r.diffStat)}`).join("；");
  const failed = failedChecks(run);
  const coded = isBranchReview(run) ? "" : [change && `**改动**：${change}`, failed && `**检查没通过**：${failed}`, out.coderSummary && `**编码 Agent 的说明**：${truncate(out.coderSummary.trim(), 600)}`].filter(Boolean).join("\n");
  // The plan as component blocks (docs/v2/interactive-ui.md): a table on the web and in the Feishu card, text elsewhere.
  const blocks = new Map(reviewChecks(app).map((c) => [c.name, c.blocks]));
  const view: ViewComponent[] = [
    ...(coded ? [{ type: "markdown" as const, text: coded }] : []),
    { type: "metric", items: [{ label: "评审档", value: plan.tierName }, { label: "最多轮数", value: plan.maxRounds }, { label: "评审项", value: plan.checks.length }] },
    { type: "table", title: "评审计划", columns: ["评审项", "多严重算阻塞"], rows: plan.checks.map((c) => [labels.get(c) ?? c, `${SEVERITY_LABEL[(blocks.get(c) ?? "major") as Severity]}及以上`]) },
    ...(plan.reasons.length ? [{ type: "markdown" as const, text: `**理由**：${plan.reasons.join("；")}` }] : []),
  ];
  return createAsk(app, {
    runId: run.id,
    conversationId: chain ? reportConversation(app, chain) : null,
    question: `「${truncate(run.title, 40)}」${isBranchReview(run) ? "分支已检出" : "第 1 轮编码完成"}，按下面的计划评审。开始评审吗？也可以直接回一句补充要求。\n\n${reviewCardLinks(app, run)}`,
    options,
    context: { handler: "review-plan", codeRunId: run.id, tiers: [plan.tier, ...tiers.slice(0, 4).map((t) => t.id)] },
    ui: { view },
  });
}

/** How long a failed review check waits before its automatic second try. */
export let REVIEW_RETRY_DELAY_MS = 30_000;
export function setReviewRetryDelayForTests(ms: number) {
  REVIEW_RETRY_DELAY_MS = ms;
}

const RETRY_FAILED = "只重试没完成的";
const RETRY_ALL = "全部重新评审";
const RETRY_NO = "不用了";

/**
 * Checks that failed twice: the owner decides whether to run them again. When the others came
 * through, retrying just the failed ones is the first choice; a task-driven delegation has already
 * turned the others' findings into tasks, so it only offers the whole round.
 */
export function askRetry(app: App, run: Run, chain: CodeChain | null, failed: { name: string; check: string; error: string }[], o: { all: boolean; partial: boolean }) {
  const { all } = o;
  const partial = o.partial && !all;
  const labels = partial ? [failed.length === 1 ? `只重试${failed[0].check}` : RETRY_FAILED, RETRY_ALL, RETRY_NO] : ["重试评审", RETRY_NO];
  return createAsk(app, {
    runId: run.id,
    conversationId: chain ? reportConversation(app, chain) : null,
    question: [
      `「${truncate(run.title, 40)}」的评审${all ? "没有完成" : `有 ${failed.length} 项没有完成，其余已出结论`}，自动重试一次后仍然失败。要重试吗？`,
      reviewCardLinks(app, run),
      failed.map((f) => `- ${f.check}：${truncate(f.error, 160)}`).join("\n"),
      partial
        ? "只重试没完成的项时，已出结论的项沿用这一轮的结果；也可以整轮重新评审。直接回一句补充要求的话，只重试没完成的项。"
        : "重试会重新跑这一轮的全部评审项。",
    ].join("\n\n"),
    options: labels.map((label) => ({ label })),
    context: { handler: "review-retry", codeRunId: run.id, ...(partial ? { failed: failed.map((f) => f.name), labels } : {}) },
  });
}

export async function onRetryAnswer(app: App, ask: Ask, ctx: { codeRunId: string; failed?: string[]; labels?: string[] }) {
  const typed = ask.choice === null && !!ask.answer;
  // Cards from before the per-check choice: 0 = retry the round.
  const picked = ask.choice === null ? null : ctx.labels ? ctx.labels[ask.choice] : ask.choice === 0 ? RETRY_ALL : RETRY_NO;
  if (!typed && (!picked || picked === RETRY_NO)) return;
  const only = ctx.failed?.length && picked !== RETRY_ALL ? ctx.failed : undefined;
  const run = getRun(app, ctx.codeRunId);
  setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  createRun(app, { kind: "review", spaceId: run.spaceId, title: `${only ? "重试评审项" : "重新评审"}：${truncate(run.title, 60)}`, input: { codeRunId: run.id, note: typed ? ask.answer ?? undefined : undefined, ...(only ? { only } : {}) }, parentId: run.id });
}

/** How many problems a card names; the rest are on the web page. */
const CARD_FINDINGS = 5;
const SEVERITY_RANK: Record<string, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };
const bySeverity = <T extends { severity: string; id: number }>(list: T[]) => [...list].sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.id - b.id);

/**
 * review-lead's conclusion as a card shows it: its first sentence, then at most four points of a
 * line each. The role writes it that way (roles/review-lead.md); here it is only laid out, and cut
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
function requirementGaps(app: App, run: Run): string {
  const pts = currentPoints(app, run);
  const named = (status: string) => pts.filter((p) => p.status === status).map((p) => `「${truncate(p.title, 30)}」`);
  const list = (label: string, names: string[]) => (names.length ? `${label} ${names.slice(0, 4).join("")}${names.length > 4 ? ` 等 ${names.length} 点` : ""}` : "");
  return [list("没实现", named("missing")), list("部分实现", named("partial"))].filter(Boolean).join("；");
}

/**
 * A finished review in a few lines for the owner's card: the ruling, what is wrong (a failed check,
 * the most serious problems the fix would take up, the parts of the requirement not done) — not what
 * went fine, and not the size of the diff.
 */
export function reviewDigest(app: App, run: Run, round: number, lead: LeadResult) {
  const warnings = independenceWarnings(app, run.id, round);
  const findings = roundFindings(app, run.id, round).filter((f) => !["rejected", "merged"].includes(f.state));
  const counts = (["blocker", "major", "minor", "nit"] as const).map((s) => [s, findings.filter((f) => f.severity === s).length] as const).filter(([, n]) => n);
  const toFix = bySeverity(fixCandidates(app, run.id, round));
  const failed = failedChecks(run);
  const gaps = requirementGaps(app, run);
  const design = designDigestOf(app, run);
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
export function reviewConclusion(app: App, run: Run, round: number, lead: LeadResult, d: { title: string; approved: boolean; others: boolean; rereview: string }): ReviewConclusion {
  const open = roundFindings(app, run.id, round).filter((f) => !["rejected", "merged"].includes(f.state));
  return {
    title: d.title, approved: d.approved, others: d.others, round,
    summary: lead.summary, text: conclusionText(lead.summary),
    counts: Object.fromEntries((["blocker", "major", "minor", "nit"] as const).map((s) => [s, open.filter((f) => f.severity === s).length] as const).filter(([, n]) => n)),
    findings: bySeverity(fixCandidates(app, run.id, round)).slice(0, 50).map((f) => ({ id: f.id, severity: f.severity as Severity, title: f.title, file: f.file_path, line: f.line })),
    failedChecks: failedChecks(run), gaps: requirementGaps(app, run), rereview: d.rereview,
  };
}

/**
 * Whether the review's item is in a flow that follows its code work (a stage carried by, or done
 * on, the `code-work` object): that flow puts the conclusion before the owner on its stage card.
 */
export async function flowTakesResult(app: App, itemId: string | undefined): Promise<boolean> {
  if (!itemId || !one(app.db, "select 1 from items where id = ?", itemId)) return false;
  const { itemFlow } = await import("../../flows/store.ts");
  const flow = itemFlow(app, itemId);
  const follows = (spec: unknown) => typeof spec === "object" && !!spec && "object" in spec && (spec as { object: string }).object === "code-work";
  return !!flow && !flow.endedAt && (flow.definition.stages ?? []).some((s) => follows(s.by) || follows(s.done));
}

/** The findings a fix takes up without the owner picking: their own “改”, else the accepted and the serious open ones. */
function fixCandidates(app: App, codeRunId: string, round: number) {
  return roundFindings(app, codeRunId, round).filter((f) => {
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
export function askDone(app: App, run: Run, chain: CodeChain | null, d: { title: string; digest: string; approved: boolean; branchReview: boolean }) {
  const toFix = bySeverity(fixCandidates(app, run.id, roundOf(run)));
  // A passed branch review with nothing to fix leaves nothing to decide.
  const branch = ((getRun(app, String(run.input.continueFrom ?? run.id)).output.worktrees ?? []) as { commits?: boolean }[]).some((w) => w.commits);
  const labels = !d.branchReview && chain && d.approved ? [branch ? CONFIRM : APPLY, DISCARD] : toFix.length || !d.approved ? [FIX, LATER] : null;
  if (!labels) return null;
  const hint = labels[0] === FIX
    ? `点“${FIX}”就改默认要改的这 ${toFix.length || "几"} 个问题；可以在输入框补充要求（也会一起改）。要逐个挑选，在网页上的“概览”里选。`
    : branch
    ? "改动已经按提交在工作分支上；确认后推到 origin，归还工作区。要压缩提交、改分支名或先在仓库目录检出验证，在网页的运行页操作。"
    : "改动在独立的工作区里，应用后成为仓库里未提交的修改。";
  // The most serious problems as a table: a line each, no file paths (where each is, and the rest, is on the web page).
  const view: ViewComponent[] | null = toFix.length
    ? [{ type: "table", title: labels[0] === FIX ? "默认要改的问题" : "要改的问题", columns: ["#", "级别", "问题"], rows: toFix.slice(0, CARD_FINDINGS).map((f, i) => [i + 1, SEVERITY_LABEL[f.severity as Severity], truncate(f.title, 70)]), ...(toFix.length > CARD_FINDINGS ? { note: `另有 ${toFix.length - CARD_FINDINGS} 个，在网页上看` } : {}) }]
    : null;
  const digest = view ? d.digest.split("\n").filter((l) => !/^\d+\. \[/.test(l) && !l.startsWith("……另有")).join("\n") : d.digest;
  return createAsk(app, {
    runId: run.id,
    ...(chain ? { conversationId: reportConversation(app, chain) } : {}),
    question: `**${d.title}**\n\n${reviewCardLinks(app, run)}\n\n${digest}\n\n${hint}`,
    options: labels.map((label) => ({ label })),
    context: { handler: "review-done", codeRunId: run.id, labels },
    ...(view ? { ui: { view } } : {}),
  });
}

/**
 * The end of a task-driven delegation (code-loop.ts): confirm (push) or apply, or discard. `held`:
 * someone may settle the work first (code-confirm-hold.ts); the card goes out when they did not.
 */
export function askConfirm(app: App, run: Run, chain: CodeChain | null, title: string, digest: string, held?: string | null) {
  const branch = ((getRun(app, String(run.input.continueFrom ?? run.id)).output.worktrees ?? []) as { commits?: boolean }[]).some((w) => w.commits);
  const labels = [branch ? CONFIRM : APPLY, DISCARD];
  return createAsk(app, {
    runId: run.id,
    ...(chain ? { conversationId: reportConversation(app, chain) } : {}),
    question: `**${title}**\n\n${reviewCardLinks(app, run)}\n\n${digest}\n\n${branch ? "改动已经按修改项提交在工作分支上；确认后推到 origin，归还工作区。还要改就直接说，或在网页上加修改项。" : "改动在独立的工作区里，应用后成为仓库里未提交的修改。"}`,
    options: labels.map((label) => ({ label })),
    context: { handler: "review-done", codeRunId: run.id, labels, ...(held ? { held } : {}) },
  });
}

export async function onDoneAnswer(app: App, ask: Ask, ctx: { codeRunId: string; labels: string[] }) {
  const run = getRun(app, ctx.codeRunId);
  const picked = ask.choice !== null ? ctx.labels[ask.choice] : null;
  const extra = (picked ? (ask.answer ?? "").slice(picked.length + 1) : ask.answer ?? "").trim();
  // What the owner knows the work by; which round this was is said in the text.
  const name = workTitle(app, run.id) || run.title;
  const round = roundText(run);
  const link = `#/runs/${run.id}`;
  // What came of the click is written on the card that was clicked. A separate message is for what
  // did not go as asked; what went through only leaves a line in the web's list.
  const done = (result: string, title: string) => {
    setAskResult(app, ask.id, result);
    notify(app, { userId: ask.userId, runId: run.id, title, body: result, link, urgency: "silent" });
  };
  try {
    if (picked === FIX || (!picked && extra)) {
      const { startFix } = await import("../../../agents/review-fix.ts");
      const next = await startFix(app, run.id, { findingIds: fixCandidates(app, run.id, roundOf(run)).map((f) => f.id), text: extra || undefined }, ask.userId);
      setAskResult(app, ask.id, `已开始修改（${roundText(next) || "新的一轮"}），改完会检查、评审，再告诉你。`);
    } else if (picked === APPLY || picked === CONFIRM) {
      const { applyCodeRun, requestCodeSync } = await import("../../../agents/code.ts");
      const behind = picked === CONFIRM ? (await import("../../../agents/code-branch.ts")).behindLanding(app, run.id) : [];
      if (behind.length) {
        for (const b of behind) await requestCodeSync(app, run.id, { space: b.space, onto: b.onto, mode: "merge" }, ask.userId);
        const again = getRun(app, String(run.input.continueFrom ?? run.id)).input.taskMode ? "没冲突、检查通过会再发一张确认卡，到时再点确认。" : "同步完了在交办页上再确认。";
        const body = `还没推送：${behind.map((b) => `${behind.length > 1 ? `${b.space} 的 ` : ""}${b.onto}`).join("、")} 上有这次交办之外的新提交，已经开始把它合进工作分支。${again}有冲突会另外问你。`;
        setAskResult(app, ask.id, body);
        notify(app, { userId: ask.userId, runId: run.id, title: `先同步再确认：${name}`, body, link });
        return;
      }
      const res = await applyCodeRun(app, run.id) as { pushed?: { branch: string }[]; notes?: string[] };
      if (picked === CONFIRM) done([res.pushed?.length ? `已推送到 ${[...new Set(res.pushed.map((p) => p.branch))].join("、")}，工作区已归还。` : "已确认，工作区已归还，分支保留。", ...(res.notes ?? [])].join("\n"), `已确认并推送：${name}`);
      else done("已应用：改动成为仓库工作区里未提交的修改，请在仓库里检查后提交。", `已应用到仓库：${name}`);
      if (picked === CONFIRM && res.pushed?.length) {
        const { checkGitSignalsAfterPush } = await import("../../flows/signals.ts");
        await checkGitSignalsAfterPush(app).catch((err) => console.warn("[omem] 推送成功后检查流程信号失败", err));
      }
    } else if (picked === DISCARD) {
      const { discardCodeRun } = await import("../../../agents/code.ts");
      discardCodeRun(app, run.id);
      setAskResult(app, ask.id, "已丢弃，工作区已归还。");
    }
  } catch (e) {
    const what = picked ?? FIX;
    const why = (e as Error).message;
    setAskResult(app, ask.id, `失败：没能${what}。${why}`);
    notify(app, { userId: ask.userId, runId: run.id, title: `没能${what}：${name}`, body: `${round ? `${round}：` : ""}${why}\n\n${what === CONFIRM ? "提交都还在本地的工作分支上，没有丢。" : what === APPLY ? "改动还在交办自己的工作区里，没有丢。" : ""}处理后在交办页上再点一次。`, link, tone: "warning" });
  }
}

export function escalate(app: App, run: Run, chain: CodeChain, lead: LeadResult, digest = "") {
  const options = [
    ...(lead.changeRequest ? [{ label: "按修改单再改一轮" }] : []),
    ...(lead.escalation?.options ?? []).slice(0, 3).map((o) => ({ label: o })),
    { label: "接受现在的改动" },
    { label: "先停下，我来调整" },
  ];
  return createWorkerAsk(app, {
    runId: run.id,
    conversationId: reportConversation(app, chain),
    question: [
      `「${truncate(run.title, 40)}」第 ${lead.round} 轮评审后停了下来：${STOP_LABEL[lead.stop!]}。怎么继续？`,
      reviewCardLinks(app, run),
      lead.escalation?.summary ?? lead.summary,
      digest,
      "也可以在卡片的输入框里写新的要求，作为下一轮的任务（在会话里直接说的话交给助手，不当作这里的回答）。",
    ].filter(Boolean).join("\n\n"),
    options: options.slice(0, 6),
    context: { handler: "review-escalation", codeRunId: run.id, labels: options.map((o) => o.label) },
  });
}
