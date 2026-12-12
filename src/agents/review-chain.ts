import { createWorkerAsk, longTaskForRun } from "./supervisor-code.ts";
import { reviewAnswerGuard, requireCodeUser } from "../loops/coding/review-decisions.ts";
import { groupItems, policyScope, policyReason } from "./ai-policy.ts";
import { lessonsText, previousLessonMaterial } from "./code-lessons.ts";
import type { ViewComponent } from "./ui-blocks.ts";
import type { App } from "../core/app.ts";
import { citeFinding } from "../sources/cite-anchors.ts";
import { allProfiles, type RoleName } from "../core/config.ts";
import { notify } from "../core/notify.ts";
import { one } from "../core/db.ts";
import { HttpError, truncate } from "../core/util.ts";
import { createAsk, registerAskHandler, setAskResult, type Ask } from "./asks.ts";
import { type CodeChain, codeChainFor, queueNextCodeRound, maxCodeRounds, reportConversation, saveCodeChain, setChainAwaitingUser } from "./code-chain.ts";
import { codeDiffView, ignoredText, isBranchReview, isOthersReview, worktreesOf, type Check, type CodeInput, type IgnoredFiles, type PeerReviewer } from "./code.ts";
import { checkCommandOf } from "./code.ts";
import type { RoundReview } from "./code-steer.ts";
import {
  blocksAt, checkBrief, FINDING_FORMAT, namedReviewAI, recordReview, reviewChecks, reviewFor, reviewTiers, rotatedExecution, roundFindings, stopReason, suggestionOf,
  SEVERITY_LABEL, STOP_LABEL, type ChangePoint, type LeadResult, type ReviewPlan, type Severity, type StopReason,
  checkLabel, lookBase, coderAI, independenceWarnings,
} from "./review.ts";
import { loadRole, runRole, resolveRunProfile, type Actor } from "./runner.ts";
import { requireReviewModel, reviewProfileAllowed } from "./models.ts";
import { backendEligibilityReason, workRepos } from "./backend-eligibility.ts";
import { reviewerFor } from "./families.ts";
import { cachedProbe, effortsFor } from "./probe.ts";
import { backendAvailable } from "./availability.ts";
import { excluded, downReason } from "./capacity.ts";
import { quotaAvoid } from "./quota.ts";
import type { Execution } from "./execution.ts";
import { roundText, thirdFixText, workOwner, workRootOf, workTitle } from "./code-tasks.ts";
import { createRun, getRun, registerHandler, reviveReviewedRun, runUser, setRunOutput, type Run } from "./runs.ts";
import { readAgentSpec } from "./specs.ts";
import { replyOf } from "./types.ts";
import { reviewWorkspace, workDirOf } from "./workspaces.ts";
import { git } from "../core/git.ts";
import { designDigest, designReviewText } from "../loops/designs/work.ts";
import { reviewCardLinks } from "./review-card.ts";
import { reviewHeadsOf, sameReviewHeads } from "./review-resume.ts";

/**
 * One review round of a coding delegation (docs/v2/review.md §4): the planned checks run in their
 * own sessions; with a lead, review-lead rules on the findings (merge, accept / reject), writes the
 * change request and names what to re-review; the host then queues the next coding round, or stops
 * and asks the owner (round limit, no convergence, a stalemate, a disagreement on the approach).
 * It runs at the end of the coding run, or later as a `review` run once the owner confirmed the plan.
 * Everything it decides is written on the coding run, which the web page and Feishu card show.
 */

type Out = {
  task?: string;
  repos?: { space: string; diffStat: string; diffBytes: number; check: Check | null; ignored?: IgnoredFiles[] }[];
  coderSummary?: string;
  coderSessionId?: string;
  indexedSpaces?: string[];
  reviewPlan?: ReviewPlan;
  codeChain?: CodeChain;
  reviewLeadDraft?: Omit<LeadResult, "by" | "stop">;
};
export type RoundContext = { runId: string; signal: AbortSignal; event(type: string, data: unknown): void };

/** The coding run a tool call belongs to: the run itself, or the review run working on it. */
export function codeRunOf(app: App, runId: string | null): Run | null {
  if (!runId) return null;
  const r = getRun(app, runId);
  if (r.kind === "code") return r;
  // A second look at a stage works on the round whose stage it looks at (code-overlap.ts).
  const id = r.kind === "review" ? (r.input as { codeRunId?: string }).codeRunId : r.kind === "agent" ? (r.input as { secondLookOf?: string }).secondLookOf : undefined;
  return id ? getRun(app, id) : null;
}

const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";
const chainOf = (app: App, r: Run) => {
  const c = r.output.codeChain ? codeChainFor(app, r) : null;
  return c ? ((getRun(app, c.askRunId).output.codeChain as CodeChain | undefined) ?? c) : null;
};
const roundOf = (r: Run) => (r.input as { round?: number }).round ?? 1;

/**
 * What every reviewer of a delegation reads, and where: the task, the item's materials and the
 * owner's decisions, the checks, the diff; the spaces it may read and the working directory.
 * `since`: only the change after these commits (a delegation driven by tasks reviews what came
 * after its last stage review, code-loop.ts).
 */
/**
 * What every check of a round reads. `since`: only the change after these commits; `to`: up to these
 * commits instead of the worktree's HEAD, read in `dirs` (a snapshot, code-overlap.ts), not the
 * worktrees the coder is editing.
 */
export async function reviewContext(app: App, codeRunId: string, note?: string, opts: { since?: Record<string, string>; to?: Record<string, string>; dirs?: Record<string, string>; cwd?: string } = {}) {
  const run = getRun(app, codeRunId);
  const input = run.input as { task: string; reviewExecution?: import("./execution.ts").Execution; repos?: string[]; readSpaces?: string[]; itemId?: string; contextItemId?: string; fromReview?: string; peerReviewer?: PeerReviewer };
  const { decisionsBrief, workRuns } = await import("./review-fix.ts");
  const view = codeDiffView(app, codeRunId);
  const out = view.output as Out;
  const plan = out.reviewPlan;
  const round = roundOf(run);
  const branchReview = isBranchReview(run);
  const root = (run.input as { continueFrom?: string }).continueFrom ?? run.id;
  const original = root === run.id ? run : getRun(app, root);
  const originalTask = String(original.input.task || input.task);
  const worktrees = worktreesOf(app, root);
  const results = out.repos ?? [];
  const multi = results.length > 1;
  const workspace = reviewWorkspace(app, root, worktrees, opts.cwd);
  const { materialSpaces, materialsBrief } = await import("../items/materials.ts");
  const owner = runUser(app, run.id);
  const spaces = [...new Set([run.spaceId!, ...results.map((r) => r.space), ...(input.readSpaces ?? []), ...(input.itemId ?? input.contextItemId ? await materialSpaces(app, (input.itemId ?? input.contextItemId)!, owner) : [])])];
  const indexed = out.indexedSpaces ?? [];
  const since = opts.since;
  const ranged = since ? worktrees.map((w) => {
    const from = since[w.space];
    const dir = workDirOf(w);
    const to = opts.to?.[w.space] ?? "HEAD";
    return { space: w.space, patch: from ? git(dir, ["diff", "--no-color", from, to]).stdout : "", stat: from ? git(dir, ["diff", "--stat", from, to]).stdout.trim() : "" };
  }).filter((p) => p.patch.trim()) : null;
  const patches = ranged ?? view.patches;
  const diffs = patches.map((p) => (multi ? `### ${p.space}\n\n${fence("diff", p.patch)}` : fence("diff", p.patch)));
  const statText = ranged
    ? ranged.map((r) => (multi ? `[${r.space}]\n${r.stat}` : r.stat)).join("\n\n")
    : results.filter((r) => r.diffStat).map((r) => (multi ? `[${r.space}]\n${r.diffStat}` : r.diffStat)).join("\n\n");
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const label = (n: string) => checkLabel(infos, n);

  const head = (r: { space: string }) => (multi ? `### ${r.space}\n\n` : "");
  const checkText = results.map((r) => {
    const wt = worktrees.find((w) => w.space === r.space);
    const where = wt ? `编码工作区（依赖和构建产物在这里）：${workDirOf(wt)}` : "";
    const c = r.check;
    if (!c) return `${head(r)}${checkCommandOf(app, run, r.space) ? "宿主没有替这段改动运行仓库检查；看编码 Agent 的单项验证和阶段决定。" : "仓库没有设检查命令：宿主没有替这次改动跑检查，编码 Agent 说明里写的验证没有经过复核。"}${where ? `\n${where}` : ""}`;
    const seen = opts.to?.[r.space] ?? (wt ? git(workDirOf(wt), ["rev-parse", "HEAD"]).stdout.trim() : "");
    const commit = !c.commit ? "" : !seen || seen === c.commit ? `跑在提交 ${c.commit.slice(0, 8)}，就是这次看的代码` : `跑在提交 ${c.commit.slice(0, 8)}；这次看的是 ${seen.slice(0, 8)}，两者之间的改动没有经过检查`;
    return [
      `${head(r)}命令：${c.command}`,
      `退出码：${c.code}${c.ms ? `，用时 ${Math.round(c.ms / 1000)} 秒` : ""}`,
      commit,
      c.base ? `改动从 ${c.base.slice(0, 8)} 起（命令里的 OMEM_BASE）` : "",
      where,
      `输出末尾：\n\n${fence("", c.output.slice(-6000))}`,
    ].filter(Boolean).join("\n");
  }).join("\n\n");
  const ignored = ignoredText(results);
  // The check before coding (pre-check.ts) and what the coding handed in (artifacts.ts), to check against.
  const { preCheckOf, preCheckText } = await import("./pre-check.ts");
  const checked = preCheckOf(app, root);
  const art = await import("./artifacts.ts");
  const shots = branchReview ? [] : await art.listArtifacts(app, run.id);
  const rt = await import("../items/req-tests.ts");
  const tests = branchReview ? [] : rt.testsOfWork(app, { workId: (await art.workOf(app, run.id)) ?? run.id });
  const shotPath = new Map(shots.map((a) => [a.id, art.artifactPath(app, a)]));
  // The design the work goes by (designs/work.ts): findings name the decision they are about.
  const designText = designReviewText(app, root);
  // A re-review of a branch (rereview.ts): what changed since, what the earlier reviews left open.
  const rereview = branchReview ? (await import("./rereview.ts")).rereviewText(app, run.id, worktrees.map((w) => ({ space: w.space, path: workDirOf(w), tip: w.tip }))) : "";
  const brief = [
    `## ${branchReview ? "需求与评审要求" : "原始需求"}\n\n${originalTask}`,
    input.task && input.task !== originalTask ? `## 本轮任务\n\n${input.task}` : "",
    input.itemId ? await materialsBrief(app, input.itemId, owner, { since: root !== run.id ? original.createdAt : undefined })
      : input.contextItemId ? await materialsBrief(app, input.contextItemId, owner, { background: true }) : "",
    decisionsBrief(app, [...workRuns(app, run.id), ...(input.fromReview ? workRuns(app, input.fromReview) : [])]),
    note ? `## 本人确认评审计划时补充\n\n${note}` : "",
    worktrees.length ? "评审时不改编码工作树里被 Git 跟踪的文件。被 Git 忽略的可以写（依赖、构建产物、测试缓存，比如 vitest 写的 `node_modules/.vite-temp`），所以跑测试、类型检查、构建可以直接在编码工作区里跑；报只读文件系统写不进去时，换到本轮快照或临时目录里跑。要改源码做实验时，在本轮快照里改，或者把所需源码复制到临时目录再测。" : "",
    multi ? `## 涉及的仓库\n\n${worktrees.map((w) => `- ${w.space}：${opts.dirs?.[w.space] ?? w.path}`).join("\n")}\n\n工作目录下每个子目录是一个仓库的 worktree；改过的文件也能用 omem 工具查（space: "*"）。` : "",
    `## ${branchReview ? "要评审的分支" : "编码 Agent 的说明"}\n\n${out.coderSummary ?? ""}`,
    rereview,
    `## 检查结果\n\n${checkText}`,
    checked ? preCheckText(checked, "review") : "",
    designText,
    lessonsText(app, worktrees.map(w => w.space)),
    tests.length ? `## 测试结果\n\n编码 Agent 用 report_tests 交的（每个测试取最近一次；是它自己报的，和检查结果、diff 对照着看）：\n\n${rt.testsText(app, tests, { artifactPath: (id) => shotPath.get(id) ?? null })}` : "",
    shots.length ? `## 截图、录屏和报告\n\n编码 Agent 和检查命令交的（T 编号是对应的修改项），文件在这台机器上，需要时打开看：\n\n${art.artifactsText(app, shots)}` : "",
    ignored ? `## 提交了被忽略的文件\n\n仓库的 .gitignore 忽略这些文件（生成代码、依赖、构建产物），改动却把它们加进了提交：\n\n${ignored}\n\n重新安装或生成时它们会被覆盖；除非任务要求入库，这是要改的问题。` : "",
    `## ${since ? "上次评审以后的改动统计" : "改动统计"}\n\n${statText}`,
  ].filter(Boolean).join("\n\n");
  const diffText = diffs.join("\n\n");
  const reviewTask = `${brief}\n\n## ${since ? "上次评审以后的 diff（之前的改动已经评审过，需要时在工作区里读）" : "完整 diff"}\n\n${truncate(diffText, 80000)}`;

  return { run, input, out, plan, round, branchReview, root, worktrees, results, multi, workspace, spaces, indexed, infos, label, reviewTask, brief, diffText };
}

const SPLIT_BRIEF = [
  "## 你这次只做需求拆分",
  "不评问题，只把需求拆成可以对着代码审阅的变更点，给本人在网页上从需求走到代码：",
  "- 按业务划分（不按文件），编号 C1、C2…，标题一句话说清要做成什么；",
  "- 需求小（十来个点以内、集中在一处）就平铺；涉及几个页面或模块时建成树：先按页面或模块建分组节点（如 M1 退款申请页），再用 `parent` 把变更点挂在下面，必要时再往下分一层，最多 4 层。怎么分组跟着需求材料自己的组织走（需求文档的章节、原型的页面、技术方案的模块）；分组节点也写需求怎么说，状态按下面各项汇总；",
  "- 每个写需求怎么说（带 `src:` 引用，需求文档、群聊、技术方案里的原文）、代码怎么做；",
  "- 状态：done 已实现 / partial 部分实现 / missing 没实现 / extra 需求外的改动；",
  "- 实现位置：文件和改动后的行段（几个仓库时路径前加仓库空间 id），找不准行号就只写文件，不要编；引用的材料 id 要从 search / read_source 的结果里原样抄。",
  "- 任务里有“需求点”一节时，那就是拆好的需求：按它的层级和顺序给每个需求点（功能）一个变更点，`req` 填它的 id，标题沿用；不在需求点里的改动写成 extra、不填 `req`。测试点不单独成变更点，在对应功能的“代码怎么做”里说明有没有对应的测试。需求点本身有问题（写错、缺了、和代码的实际口径不一致）在最后的文字里说明，不要自己改需求树。",
  "读完材料和 diff 后调用一次 `submit_change_points` 提交，再用一两句话说明拆分的思路。",
].join("\n");

/**
 * The requirement split into change points mapped to the code (the run page's “变更”), on its own:
 * next to the checks when the tier has no business check, or on request for an earlier review.
 * The business reviewer's role does it, reading what the checks read.
 */
export async function splitChangePoints(app: App, codeRunId: string, rc: RoundContext, opts: { note?: string; revise?: boolean; execution?: Execution } = {}) {
  const { run, input, workspace, spaces, indexed, reviewTask, branchReview, root } = await reviewContext(app, codeRunId);
  // A branch review held against a design (designs/): its split puts the files under the decisions.
  // With no design it stays the requirement's change points, as does a delegation's (its tasks name
  // their decisions themselves).
  const design = branchReview ? (await import("../loops/designs/store.ts")).designForWork(app, root) : null;
  if (design && design.origin !== "derived" && design.revision) return splitOntoDesign(app, run, rc, { workspace, spaces, indexed, reviewTask, execution: opts.execution ?? namedReviewAI(run.input as CodeInput, "split") }, opts.note);
  // Reworking an earlier split: the points as they stand and what the owner wants changed.
  const before = opts.revise ? currentPoints(app, run) : [];
  const revise = [
    before.length ? `## 之前的拆分\n\n在它的基础上按本人的要求调整：本人没提到的地方保持原样，编号尽量不变（挪进新的分组也保留原编号）；要求本身就是重拆的，才整个重拆。提交时交完整的一份（整份替换）。\n\n${fence("json", JSON.stringify(before, null, 1))}` : "",
    opts.note?.trim() ? `## 本人这次的要求\n\n${opts.note.trim()}` : "",
  ].filter(Boolean).join("\n\n");
  rc.event("status", { text: before.length ? "按要求重新整理需求拆分" : "拆分需求、对上代码" });
  await runRole(app, {
    role: "review-business",
    hostSlot: "review-split",
    reviewCheck: true,
    spaceId: run.spaceId!,
    spaces,
    alsoRead: indexed,
    task: [reviewTask, SPLIT_BRIEF, revise].filter(Boolean).join("\n\n"),
    runId: rc.runId,
    ...workspace,
    signal: rc.signal,
    onEvent: (e) => rc.event(e.type, { ...e, phase: "reviewer", check: "split" }),
    profileId: app.config.agents.roles["review-business"],
    userId: runUser(app, run.id),
    execution: opts.execution ?? namedReviewAI(run.input as CodeInput, "split"),
  });
  const saved = (getRun(app, run.id).output as { changePoints?: { round: number } }).changePoints;
  if (saved?.round !== roundOf(run)) throw new Error("没有提交变更点");
}

type SplitContext = { workspace: ReturnType<typeof reviewWorkspace>; spaces: string[]; indexed: string[]; reviewTask: string; execution?: import("./execution.ts").Execution };

const DESIGN_SPLIT = [
  "## 你这次只做拆分：把改动归到方案的决定上",
  "这条分支照上面“方案”一节的方案做（那是方案作者的，不要改写它）。不评问题，只看 diff 里每个改到的文件是在实现哪个决定：",
  "- 一个文件可以归到几个决定；只是顺带改动（格式化、生成的文件、锁文件）且说不上属于哪个决定的不归；",
  "- 归不上任何决定的文件不用列，宿主把它们算作“方案之外的改动”；",
  "- 路径照 diff 里的写（几个仓库时写成 仓库空间id/路径）。",
  "读完方案和 diff 后调用一次 `submit_change_points`，只传 `decisions`（每项 decision 和 files），再用一两句话说明：哪些决定没有对应的改动、方案之外的改动是什么。",
].join("\n");

/** A branch review against a design: the split only says where the code landed (attributeBranch). */
async function splitOntoDesign(app: App, run: Run, rc: RoundContext, c: SplitContext, note?: string) {
  rc.event("status", { text: "把分支的改动归到方案的各个决定上" });
  await runRole(app, {
    role: "review-business",
    hostSlot: "review-split",
    reviewCheck: true,
    spaceId: run.spaceId!,
    spaces: c.spaces,
    alsoRead: c.indexed,
    task: [c.reviewTask, DESIGN_SPLIT, note?.trim() ? `## 本人这次的要求\n\n${note.trim()}` : ""].filter(Boolean).join("\n\n"),
    runId: rc.runId,
    ...c.workspace,
    signal: rc.signal,
    onEvent: (e) => rc.event(e.type, { ...e, phase: "reviewer", check: "split" }),
    profileId: app.config.agents.roles["review-business"],
    userId: runUser(app, run.id),
    execution: c.execution,
  });
  const saved = (getRun(app, run.id).output as { designSplit?: { round: number } }).designSplit;
  if (saved?.round !== roundOf(run)) throw new Error("没有把改动归到方案的决定上");
}

/**
 * A split of its own for a delegation's or branch review's latest round, as a `review` run: for an
 * earlier review that has none, or (`revise`) reworking the points it has by the owner's note.
 */
export async function requestSplit(app: App, runId: string, opts: { note?: string; revise?: boolean; userId: string; execution?: Execution }) {
  const { workRuns } = await import("./review-fix.ts");
  const last = getRun(app, workRuns(app, runId).at(-1)!);
  if (last.kind !== "code" || !last.output.reviewPlan) throw new HttpError(400, "只有评审过的交办或分支评审能拆分需求");
  const revise = !!opts.revise && currentPoints(app, last).length > 0;
  if (one(app.db, "select 1 from runs where parent_id = ? and kind = 'review' and status in ('queued', 'running')", last.id)) {
    throw new HttpError(409, "这次评审还在进行，等它结束再拆分");
  }
  return createRun(app, {
    kind: "review", spaceId: last.spaceId, title: `${revise ? "重新整理需求拆分" : "需求拆分"}：${last.title.slice(0, 60)}`,
    input: { codeRunId: last.id, splitOnly: true, revise, note: opts.note?.trim() || undefined, ...(opts.execution ? { execution: opts.execution } : {}) }, parentId: last.id, userId: workOwner(app, workRootOf(app, last.id), opts.userId),
  });
}

/** The change points a round shows now: the split of its own if one ran, else the business check's. */
export function currentPoints(app: App, run: Run): ChangePoint[] {
  const own = (run.output as { changePoints?: { round: number; points: ChangePoint[] } | null }).changePoints;
  if (own?.round === roundOf(run) && own.points.length) return own.points;
  const row = reviewFor(app, run.id, roundOf(run), "review-business");
  return row?.change_points ? (JSON.parse(row.change_points) as ChangePoint[]) : [];
}

/**
 * A delegation driven by tasks (code-loop.ts) reviews a stretch of the work with the checks
 * review-lead picked; each check keeps its session across reviews and verifications; the ruling
 * comes back instead of a next round or a card.
 */
export type TaskReviewOptions = {
  since?: Record<string, string>;
  split: boolean;
  /** The work's tasks so far (code-tasks.ts taskList): checks do not raise them again, review-lead merges into them. */
  tasks(): string;
  session(check: string): string | undefined;
  onSession(check: string, id: string | undefined, used: number | undefined): void;
};

/** Only replaces a check's own AI. Rotation and owner choices are resolved by the caller first. */
export function crossFamilyExecution(app: App, codeRunId: string, actor: Actor): Execution | undefined {
  if ((app.config.review.crossFamily ?? "prefer") === "off") return undefined;
  const own = resolveRunProfile(app, { actor });
  const profiles = allProfiles(app.config);
  const scope = policyScope(app, "review", undefined, "spec" in actor ? actor.spec : undefined);
  const repositoryCount = workRepos(app, codeRunId).length;
  const others = !app.config.agents.routing.automatic ? [] : [...(app.config.review.rotation ?? []), ...groupItems(app, "candidates")].flatMap((c) => {
    const p = profiles.find((p) => p.id === c.profile);
    if (!p || !backendAvailable(p, app.home, app, runUser(app, codeRunId))) return [];
    const model = c.model || p.model;
    const wanted = c.effort || (model === p.model ? p.effort : undefined);
    // A level the model's detected list leaves out (or a model detected with none) would refuse the run: its default instead.
    const probe = cachedProbe(app, p.id), levels = model ? effortsFor(probe, model) : [];
    const listed = !!model && !!probe?.effortsByModel && Object.hasOwn(probe.effortsByModel, model);
    const effort = wanted && (levels.length ? levels.includes(wanted) : !listed) ? wanted : undefined;
    const resolved = { ...p, model, effort };
    if (backendEligibilityReason(app, resolved, { classId: "review", userId: runUser(app, codeRunId), repositoryCount }) || policyReason(scope, resolved) || !reviewProfileAllowed(resolved, app.config.review.excludedModels) || excluded(app, resolved) || downReason(app, resolved) || quotaAvoid(app, resolved)) return [];
    return [{ profile: p.id, model, effort }];
  });
  const { pick } = reviewerFor(coderAI(app, codeRunId), { profile: own.id, model: own.model }, others);
  return pick ? { ...pick, source: "auto", reason: "和编码不是同一家模型" } : undefined;
}

/** `only`: run just these checks again (the owner's retry of the ones that failed); the others keep this round's results. */
export async function reviewRound(app: App, codeRunId: string, rc: RoundContext, opts: { note?: string; task?: TaskReviewOptions; only?: string[] } = {}): Promise<{ verdict: string; continuedRunId?: string; lead?: LeadResult }> {
  const { run, input, out, plan, round, branchReview, root, worktrees, results, multi, workspace, spaces, indexed, infos, label, reviewTask } = await reviewContext(app, codeRunId, opts.note, { since: opts.task?.since });
  if (!plan) throw new HttpError(409, "这次交办还没有评审计划");
  // An outside Agent on a paired device already submitted every check (and the split, if it made one).
  const peer = input.peerReviewer;
  const reviewHeads = reviewHeadsOf(worktrees);
  const resume = sameReviewHeads(run.output.reviewHeads, reviewHeads);
  setRunOutput(app, run.id, { reviewStage: "checks", reviewHeads });
  if (!resume) setRunOutput(app, run.id, { reviewLeadDraft: null, reviewLead: null });
  // A retry of some checks keeps what the others concluded this round (a check without a usable result runs anyway).
  const kept = new Map(!peer && (resume || opts.only && !opts.task && !run.output.reviewHeads) ? plan.checks.flatMap((name) => {
    const row = reviewFor(app, run.id, round, name);
    return !opts.only?.includes(name) && row && row.verdict !== "failed" ? [[name, row] as const] : [];
  }) : []);
  const toRun = plan.checks.filter((n) => !kept.has(n));
  rc.event("status", { text: kept.size
    ? `${toRun.length ? `重新评审没有完成的项：${toRun.map(label).join("、")}` : "评审项已完成，只接着汇总"}（${[...kept.keys()].map(label).join("、")}沿用这一轮的结论）`
    : `独立评审中：「${plan.tierName}」档，${plan.checks.map(label).join("、")}（${plan.reasons.join("；")}）` });
  // The requirement split into change points runs as a session of its own next to the checks, in
  // every tier: left to the business check, a long submission would often come without it.
  const splitOnce = () => splitChangePoints(app, run.id, rc).then(() => true, (e) => {
    rc.event("status", { text: `需求拆分没有完成：${(e as Error).message}` });
    return false;
  });
  // The owner can leave the split out (“只做最简评审”): the change points stay as the last round had them.
  const splitKept = resume && (run.output.changePoints as { round?: number } | undefined)?.round === round;
  if (splitKept) rc.event("status", { text: "沿用这一轮已完成的需求拆分" });
  const noSplit = !!peer || splitKept || (run.input as { roundReview?: RoundReview }).roundReview?.split === false || (!!opts.task && !opts.task.split);
  const split = noSplit ? Promise.resolve(true) : splitOnce();

  // Each check is its own session with read-only tools; one failing does not stop the others.
  const runCheck = async (name: string) => {
    if (peer) {
      const row = reviewFor(app, run.id, round, name);
      if (!row) throw new Error(`设备 ${peer.caller} 的外部 Agent 没有提交这一项`);
      const profile = row.profile_id ?? `peer:${peer.caller}`;
      return { name, text: row.summary, ai: { profile, model: row.model ?? undefined, effort: row.effort ?? undefined }, profileId: profile };
    }
    rc.event("status", { phase: "reviewer", check: name, text: `开始评审：${label(name)}` });
    const info = infos.get(name)!;
    const spec = info.builtin ? undefined : readAgentSpec(app, name);
    const actor: Actor = spec ? { spec } : { role: name as RoleName };
    // What the owner named for this check comes first; then the round's rotation; the functional check's older single pick.
    const named = namedReviewAI(run.input as CodeInput, name);
    const prior = named ?? (opts.task ? null : rotatedExecution(app, round, plan.checks.indexOf(name), (run.input as { roundReview?: RoundReview }).roundReview?.rotate ?? plan.rotateModels)) ?? (name === "reviewer" ? input.reviewExecution : undefined);
    const execution = prior ?? crossFamilyExecution(app, run.id, actor);
    const before = reviewFor(app, run.id, round, name)?.id;
    const res = await runRole(app, {
      role: (info.builtin ? name : "reviewer") as RoleName,
      ...(spec ? { spec } : {}),
      reviewCheck: true,
      // Rounds after the first may each take another model (the tier's or the owner's choice), for a different take.
      // Not a task-driven delegation's: each check keeps its model and session there, and another
      // model takes a second look under its own name instead (code-overlap.ts).
      execution,
      spaceId: run.spaceId!,
      spaces,
      alsoRead: indexed,
      task: `${reviewTask}\n\n${checkBrief(info, plan)}${plan.focus?.[name] ? `\n\n## 这次请重点看\n\n${plan.focus[name]}` : ""}${opts.task ? `\n\n${taskCheckBrief(opts.task.tasks())}` : ""}`,
      runId: rc.runId,
      ...workspace,
      signal: rc.signal,
      // Screenshots of what it checked; not the artifacts folder, which is the coder's (the checks share its run).
      addTools: ["attach_artifact", "report_tests"],
      onEvent: (e) => rc.event(e.type, { ...e, phase: "reviewer", check: name }),
      profileId: info.builtin ? app.config.agents.roles[name] : undefined,
      // A check of a task-driven delegation keeps one session: it remembers what it raised and why.
      ...(opts.task ? { resumeSessionId: opts.task.session(name), persistSession: true } : {}),
    });
    opts.task?.onSession(name, res.sessionId, res.contextUsage?.used);
    const text = replyOf(res).trim();
    // A check that only wrote text (an older customized prompt) still counts, by its verdict line.
    if (reviewFor(app, run.id, round, name)?.id === before) {
      const ok = /结论[：:]\s*通过/.test(text) || (!/结论[：:]/.test(text) && /结论[：:]\s*通过/.test(res.text));
      recordReview(app, { codeRunId: run.id, round, check: name, tier: plan.tier, verdict: ok ? "approved" : "changes_requested", summary: truncate(text, 4000), findings: [], ai: res.ai });
    }
    return { name, text, ai: res.ai, profileId: res.profileId };
  };
  const outcomes = await Promise.allSettled(plan.checks.map((name) => {
    const row = kept.get(name);
    if (!row) return runCheck(name);
    const ai = { profile: row.profile_id ?? undefined, model: row.model ?? undefined, effort: row.effort ?? undefined };
    return Promise.resolve({ name, text: row.summary, ai, profileId: row.profile_id ?? undefined });
  }));
  const splitOk = await split;
  if (rc.signal.aborted) throw new Error("CANCELLED");
  // A review is worth a second try (a stalled backend, a dropped connection); what fails again goes
  // to the owner, who decides whether to try once more. The split gets its second try alongside.
  const retry = plan.checks.flatMap((name, i) => (outcomes[i].status === "rejected" ? [i] : []));
  if ((retry.length || !splitOk) && !rc.signal.aborted && !peer) {
    const what = [...retry.map((i) => label(plan.checks[i])), ...(splitOk ? [] : ["需求拆分"])];
    rc.event("status", { text: `${what.join("、")}没有完成，${REVIEW_RETRY_DELAY_MS / 1000} 秒后自动重试一次` });
    await new Promise((ok) => { const t = setTimeout(ok, REVIEW_RETRY_DELAY_MS); rc.signal.addEventListener("abort", () => { clearTimeout(t); ok(null); }, { once: true }); });
    if (rc.signal.aborted) throw new Error("CANCELLED");
    const [again] = await Promise.all([Promise.allSettled(retry.map((i) => runCheck(plan.checks[i]))), splitOk ? null : splitOnce()]);
    retry.forEach((i, k) => { outcomes[i] = again[k]; });
  }
  const failed = outcomes.flatMap((o, i) => (o.status === "rejected" ? [{ name: plan.checks[i], error: (o.reason as Error).message }] : []));
  if (failed.length && !rc.signal.aborted && !peer) {
    const ask = askRetry(app, run, chainOf(app, run), failed.map((f) => ({ name: f.name, check: label(f.name), error: f.error })), { all: failed.length === outcomes.length, partial: !opts.task });
    setRunOutput(app, run.id, { reviewAskId: ask.id });
  }
  if (failed.length === outcomes.length) throw new Error(`评审没有完成（已自动重试一次，是否再试已发给本人）：${failed.map((f) => `${label(f.name)}：${f.error}`).join("；")}`);
  for (const f of failed) recordReview(app, { codeRunId: run.id, round, check: f.name, tier: plan.tier, verdict: "failed", summary: f.error, findings: [] });
  const done = outcomes.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
  const single = plan.checks.length === 1 && done.length === 1;
  const reviewText = [single
    ? done[0].text
    : [...done.map((d) => `### ${label(d.name)}（${reviewFor(app, run.id, round, d.name)?.verdict === "approved" ? "通过" : "需要修改"}）\n\n${d.text}`), ...failed.map((f) => `### ${label(f.name)}（没有完成）\n\n${f.error}`)].join("\n\n"), independenceWarnings(app, run.id, round)].filter(Boolean).join("\n\n");
  setRunOutput(app, run.id, { review: reviewText, reviewAI: done[0]?.ai, reviewAgent: done[0]?.profileId });

  // ---- ruling: review-lead, or the host's simple merge ----------------------------------------
  const priorLead = resume && !toRun.length && (run.output.reviewLead as LeadResult | undefined)?.round === round ? run.output.reviewLead as LeadResult : null;
  let lead: LeadResult = priorLead ?? hostRuling(app, run.id, round, done.map((d) => ({ name: d.name, text: d.text })), single);
  if (priorLead) rc.event("status", { text: "沿用这一轮已完成的负责人汇总" });
  if (plan.lead && !priorLead) {
    setRunOutput(app, run.id, { reviewStage: "lead", reviewLeadDraft: resume && !toRun.length ? run.output.reviewLeadDraft ?? null : null });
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
        task: leadTask(app, run, plan, reviewTask, failed.map((f) => f.name), opts.task?.tasks()),
        runId: rc.runId,
        ...workspace,
        signal: rc.signal,
        onEvent: (e) => rc.event(e.type, { ...e, phase: "lead" }),
        profileId: app.config.agents.roles["review-lead"],
        execution: namedReviewAI(run.input as CodeInput, "review-lead"),
      });
      const draft = (getRun(app, run.id).output as Out).reviewLeadDraft;
      if (draft && draft.round === round) lead = { ...draft, by: "lead" } as LeadResult;
      else rc.event("status", { text: "评审负责人没有提交裁决，按各评审项的结论合并" });
    } catch (e) {
      if (rc.signal.aborted) throw e;
      rc.event("status", { text: `评审负责人没有完成（${(e as Error).message}），按各评审项的结论合并` });
    }
  }

  const warnings = independenceWarnings(app, run.id, round);
  if (warnings) lead = { ...lead, summary: `${lead.summary}\n${warnings}` };

  // A task-driven delegation decides what comes next from its task list (code-loop.ts).
  if (opts.task) {
    lead = { ...lead, round };
    setRunOutput(app, run.id, { reviewLead: lead, reviewStage: "done" });
    return { verdict: lead.verdict, lead };
  }

  // ---- what next ---------------------------------------------------------------------------
  let chain = chainOf(app, run);
  if (chain && chain.maxRounds !== plan.maxRounds) {
    chain = { ...chain, maxRounds: plan.maxRounds };
    saveCodeChain(app, chain, chain.askRunId, ...chain.rounds);
  }
  const rounds = (chain?.rounds ?? [run.id]).map((id) => getRun(app, id)).filter((r) => roundOf(r) <= round).map((r) => ({ runId: r.id, round: roundOf(r) }));
  // A re-review (rereview.ts): the earlier findings nobody looked at are marked so; one that is still there
  // and would block keeps the branch from passing, whatever this review's own findings are.
  const rere = branchReview ? (await import("./rereview.ts")).settleRereview(app, run.id) : null;
  if (rere) setRunOutput(app, run.id, { rereview: rere });
  const approved = lead.verdict === "approve" && !rere?.stillBlocking;
  let stop: StopReason | null = null;
  if (!approved) stop = plan.lead ? stopReason(app, rounds, maxCodeRounds(app, chain), lead.verdict) : round >= maxCodeRounds(app, chain) ? "auto-limit" : null;
  lead = { ...lead, round, ...(stop ? { stop } : {}) };
  setRunOutput(app, run.id, { reviewLead: lead, reviewStage: "done", reviewStop: stop, verdict: approved ? "approved" : "changes-requested" });

  // Reviewing an existing branch ends with the review: nobody here codes on it.
  if (!approved && !stop && chain && !branchReview) {
    // Keep the same delegation going: the coder resumes its session and works the change request.
    const every = app.config.review.rereviewAllEvery;
    const reviewOnly = plan.lead && (round + 1) % every !== 0 && lead.rerun.length ? lead.rerun : undefined;
    const next = queueNextCodeRound(app, chain, `评审要求修改（第 ${round} 轮评审）：\n\n${lead.changeRequest.slice(0, 12000)}`, { resumeSessionId: (run.output as Out).coderSessionId, reviewOnly });
    if (next) {
      rc.event("status", { text: `评审要求修改，已在同一会话安排第 ${next.chain.round} 轮${reviewOnly ? `，下一轮只复审：${reviewOnly.map(label).join("、")}` : ""}` });
      setRunOutput(app, run.id, { codeChain: next.chain });
      return { verdict: "changes-requested", continuedRunId: next.run.id };
    }
    stop = "auto-limit";
    setRunOutput(app, run.id, { reviewStop: stop, reviewLead: { ...lead, stop } });
  }
  const others = isOthersReview(getRun(app, run.id));
  const rereLine = rere ? (await import("./rereview.ts")).rereviewLine(rere, others) : "";
  const digest = `${rereLine ? `${rereLine}\n\n` : ""}${reviewDigest(app, getRun(app, run.id), round, lead)}`;
  // Named after the work the owner knows (the review's own title, the delegation's), not the round.
  const name = branchReview ? run.title.replace(/^复审：/, "") : workTitle(app, run.id) || run.title;
  const title = branchReview ? `分支${rere ? "复审" : "评审"}${approved ? "通过" : "要求修改"}：${name}` : `${approved ? "交办完成，评审通过" : stop ? `交办第 ${round} 轮评审停下来等你决定：${STOP_LABEL[stop]}` : "交办评审要求修改"}：${name}`;
  // The conclusion as the card reads it, for whoever tells it on (a flow's stage, the assistant that asked).
  setRunOutput(app, run.id, { reviewConclusion: reviewConclusion(app, getRun(app, run.id), round, lead, { title, approved, others, rereview: rereLine }) });
  // Someone else's branch: the review only says what it found. Nobody here is asked “fix it?” — the
  // code is the author's — so there is no card; whoever asked for the review takes the conclusion on.
  // The owner's next step otherwise goes out as a card with buttons, in the conversation that asked for the work.
  const ask = others ? null : stop && plan.lead && chain && !branchReview ? escalate(app, run, chain, { ...lead, stop }, digest) : askDone(app, run, chain, { title, digest, approved, branchReview });
  if (ask) setRunOutput(app, run.id, { reviewAskId: ask.id });
  else {
    const { workForChild } = await import("./agent-work.ts");
    const work = chain?.separate ? null : workForChild(app, run);
    // Told by someone else already — the item's flow shows it on its stage card, the assistant that
    // asked reports it in its conversation — it only goes into the web's list.
    const relayed = others && (!!chain || await flowTakesResult(app, input.itemId));
    notify(app, {
      title, userId: runUser(app, run.id),
      body: digest,
      link: `#/runs/${run.id}`,
      runId: run.id,
      ...(relayed ? { urgency: "silent" as const } : {}),
      // Inside a multi-agent work the nudge belongs to the work's current topic, not a private DM.
      ...(work ? { larkConversationId: work.workConversationId } : {}),
    });
  }
  // The item's timeline records the outcome (an item deleted since then has none).
  if (input.itemId && one(app.db, "select 1 from items where id = ?", input.itemId)) {
    const { addItemEvent } = await import("../items/store.ts");
    const verdict = `${branchReview ? (rere ? "分支复审" : "分支评审") : `交办第 ${round} 轮评审`}${approved ? "通过" : "要求修改"}`;
    addItemEvent(app, input.itemId, "note", `${verdict}（${run.id}）${rereLine ? `；${rereLine}` : ""}${lead.summary ? `：${truncate(lead.summary, 400)}` : ""}`);
    // The verdict as a result on the line's timeline (items/changes.ts), once per review run.
    const { addChange } = await import("../items/changes.ts");
    addChange(app, { itemId: input.itemId, type: "result", origin: "review", source: `review:${run.id}`, runId: run.id, refs: [`run:${run.id}`], summary: verdict, detail: lead.summary ? truncate(lead.summary, 1000) : null });
  }
  return { verdict: approved ? "approved" : "changes-requested" };
}

/**
 * Without a lead: every finding at or above its check's blocking level must be fixed; checks
 * that found none pass. The change request lists those, then each asking check's own words.
 */
function hostRuling(app: App, codeRunId: string, round: number, done: { name: string; text: string }[], single: boolean): LeadResult {
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const findings = roundFindings(app, codeRunId, round);
  const asking = done.map((d) => {
    const info = infos.get(d.name)!;
    const row = reviewFor(app, codeRunId, round, d.name)!;
    const mine = findings.filter((f) => f.check_name === d.name);
    const blocking = mine.filter((f) => blocksAt(f.severity, info.blocks));
    // Findings below the check's blocking level do not hold the change, whatever the verdict said.
    const ok = !blocking.length && (row.verdict === "approved" || mine.length > 0);
    return { ...d, label: info.label, ok, blocking };
  }).filter((v) => !v.ok);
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
  "- 说不清问题在哪、只是风格偏好且项目没有约定的：驳回。",
  "和“已有的修改项”说的是同一件事的（等本人决定、还在改的也算），`merge` 并在 `task` 填那一项（如 T5），不要再接受成新的一项。已完成的项没改好或改出了新问题，accept / defer 为新的一项，`follows` 填那一项。同一处连着修了几层还在出问题，多半是做法不对或在磨用不到的边界：越往后越要严格地问它是不是需求真要的，宿主也会把超过两层的交给助手判断。",
  "verdict：没有要改的写 approve（只有 defer 的也是），有要改的写 revise；只有方案本身的分歧挡住了整件事才 escalate。",
].join("\n");

/** What a check of a task-driven delegation reads about the tasks already there. */
export const taskCheckBrief = (list: string) => `## 这次交办已有的修改项\n\n${list || "（没有）"}\n\n已经是修改项的问题（包括等本人决定、以后再做的）不要再提。某一项改过了还有问题，或者有新的情况要补充，照常提问题，在标题里写明是哪一项（如“T3 没改好：……”），评审负责人会把它并到那一项。\n\n先找会让需求的验收标准做不到、或在现在的实际用法下出错的问题。只在假想的用法下出现的（多个客户端并发、协议被故意乱用、极少见的时序），严重程度如实标，并在问题里写清要什么条件才会碰到；不要为了找出问题往越来越深的边界里挖。`;

export function leadTask(app: App, run: Run, plan: ReviewPlan, reviewTask: string, failed: string[], tasks?: string) {
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const round = roundOf(run);
  const fmt = (f: ReturnType<typeof roundFindings>[number]) => {
    const info = infos.get(lookBase(f.check_name));
    const blocking = info && blocksAt(f.severity, info.blocks);
    return `- #${f.id} [${checkLabel(infos, f.check_name)} · ${SEVERITY_LABEL[f.severity]}${blocking ? " · 达到阻塞级别" : ""}] ${f.file_path ? `${f.file_path}${f.line ? `:${f.line}` : ""} ` : ""}${f.title}${f.detail ? `\n  ${citeFinding(app, f.id, truncate(f.detail, 600))}` : ""}${f.owner_suggestion?.trim() ? `\n  建议（本人改写）：${truncate(f.owner_suggestion.trim(), 800)}` : f.suggestion ? `\n  建议：${truncate(f.suggestion, 400)}` : ""}`;
  };
  const now = roundFindings(app, run.id, round);
  const chain = chainOf(app, run);
  const earlier = (chain?.rounds ?? []).map((id) => getRun(app, id)).filter((r) => roundOf(r) < round).map((r) => {
    const l = (r.output as { reviewLead?: LeadResult }).reviewLead;
    const accepted = roundFindings(app, r.id, roundOf(r)).filter((f) => ["accepted", "open"].includes(f.state));
    return `### 第 ${roundOf(r)} 轮\n\n${l ? `结论：${l.verdict}；${l.summary}` : "（没有负责人裁决）"}\n${accepted.map((f) => `- [${infos.get(f.check_name)?.label ?? f.check_name}] ${f.title}`).join("\n") || "- （没有要改的）"}`;
  });
  const reviews = plan.checks.map((n) => {
    const row = reviewFor(app, run.id, round, n);
    return `- ${infos.get(n)?.label ?? n}（${n}）：${row ? `${[row.profile_id, row.model, row.effort].filter(Boolean).join(" · ") || "模型未记录"}${row.independence === "same" ? "（和编码同一家模型）" : ""}；${row.verdict}；${truncate(row.summary.replace(/\s+/g, " "), 300)}` : "没有结果"}`;
  });
  return [
    `## 你在裁决第 ${round} 轮（「${plan.tierName}」档，最多 ${plan.maxRounds} 轮）`,
    `## 各评审项的结论\n\n${reviews.join("\n")}${failed.length ? `\n\n没有完成的评审项：${failed.join("、")}（不要替它们下结论，在 summary 里说明缺了哪项）` : ""}`,
    independenceWarnings(app, run.id, round),
    `## 这一轮的问题\n\n${now.map(fmt).join("\n") || "（没有问题）"}`,
    "采纳的问题能提炼成这个仓库可复用的约定时，用 propose_repo_lesson 提议并带上 findings；是否同类由你判断，能机械表达才给 pattern 和 paths。",
    ...worktreesOf(app, String(run.input.continueFrom ?? run.id)).map(w => previousLessonMaterial(app, w.space, String(run.input.continueFrom ?? run.id), now)),
    earlier.length ? `## 之前的轮次\n\n${earlier.join("\n\n")}\n\n同一个问题修过还在报时，判断是没修好还是评审要求不合理；连续僵持说明该交给本人（escalate）。` : "",
    tasks !== undefined ? `## 已有的修改项\n\n${tasks || "（没有）"}\n\n${TASK_RULING}` : `## 评审项（下一轮可选择只复审其中受影响的）\n\n${plan.checks.map((n) => `- ${n}（${infos.get(n)?.label ?? n}）：${SEVERITY_LABEL[infos.get(n)?.blocks ?? "major"]}及以上阻塞`).join("\n")}`,
    tasks !== undefined ? thirdFixText(app, workRootOf(app, run.id)) : "",
    reviewTask,
  ].filter(Boolean).join("\n\n");
}

// ---- asking the owner ---------------------------------------------------------------------------

/** Plan confirmation before reviews start (tiers with confirmPlan). */
export function askPlan(app: App, run: Run, chain: CodeChain | null, plan: ReviewPlan) {
  const tiers = reviewTiers(app).filter((t) => t.id !== plan.tier);
  const labels = new Map(reviewChecks(app).map((c) => [c.name, c.label]));
  const options = [{ label: "按计划开始评审" }, ...tiers.slice(0, 4).map((t) => ({ label: `改用「${t.name}」档` }))];
  const out = run.output as Out;
  // How big the change is weighs on the tier to pick; a check is only named when it failed.
  const repos = (out.repos ?? []).filter((r) => r.diffStat);
  const change = repos.map((r) => `${repos.length > 1 ? `${r.space} ` : ""}${changeSize(r.diffStat)}`).join("；");
  const failed = failedChecks(run);
  const coded = isBranchReview(run) ? "" : [change && `**改动**：${change}`, failed && `**检查没通过**：${failed}`, out.coderSummary && `**编码 Agent 的说明**：${truncate(out.coderSummary.trim(), 600)}`].filter(Boolean).join("\n");
  const blocks = new Map(reviewChecks(app).map((c) => [c.name, c.blocks]));
  const view: ViewComponent[] = [
    ...(coded ? [{ type: "markdown" as const, text: coded }] : []),
    { type: "metric", items: [{ label: "评审档", value: plan.tierName }, { label: "最多轮数", value: plan.maxRounds }, { label: "评审项", value: plan.checks.length }] },
    { type: "table", title: "评审计划", columns: ["评审项", "多严重算阻塞"], rows: plan.checks.map((c) => [labels.get(c) ?? c, `${SEVERITY_LABEL[(blocks.get(c) ?? "major") as Severity]}及以上`]) },
    ...(plan.reasons.length ? [{ type: "markdown" as const, text: `**理由**：${plan.reasons.join("；")}` }] : []),
  ];
  return createAsk(app, {
    runId: run.id, userId: runUser(app, run.id),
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
function askRetry(app: App, run: Run, chain: CodeChain | null, failed: { name: string; check: string; error: string }[], o: { all: boolean; partial: boolean }) {
  const { all } = o;
  const partial = o.partial && !all;
  const labels = partial ? [failed.length === 1 ? `只重试${failed[0].check}` : RETRY_FAILED, RETRY_ALL, RETRY_NO] : ["重试评审", RETRY_NO];
  return createAsk(app, {
    runId: run.id, userId: runUser(app, run.id),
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

async function onRetryAnswer(app: App, ask: Ask, ctx: { codeRunId: string; failed?: string[]; labels?: string[] }) {
  const typed = ask.choice === null && !!ask.answer;
  // Cards from before the per-check choice: 0 = retry the round.
  const picked = ask.choice === null ? null : ctx.labels ? ctx.labels[ask.choice] : ask.choice === 0 ? RETRY_ALL : RETRY_NO;
  if (!typed && (!picked || picked === RETRY_NO)) return;
  const only = ctx.failed?.length && picked !== RETRY_ALL ? ctx.failed : undefined;
  const run = getRun(app, ctx.codeRunId);
  setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  createRun(app, { kind: "review", spaceId: run.spaceId, title: `${only ? "重试评审项" : "重新评审"}：${truncate(run.title, 60)}`, input: { codeRunId: run.id, note: typed ? ask.answer ?? undefined : undefined, ...(only ? { only } : {}) }, parentId: run.id, userId: runUser(app, run.id) });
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
function reviewConclusion(app: App, run: Run, round: number, lead: LeadResult, d: { title: string; approved: boolean; others: boolean; rereview: string }): ReviewConclusion {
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
async function flowTakesResult(app: App, itemId: string | undefined): Promise<boolean> {
  if (!itemId || !one(app.db, "select 1 from items where id = ?", itemId)) return false;
  const { itemFlow } = await import("../loops/flows/store.ts");
  const flow = itemFlow(app, itemId);
  const follows = (spec: unknown) => typeof spec === "object" && !!spec && "object" in spec && (spec as { object: string }).object === "code-work";
  return !!flow && !flow.endedAt && (flow.definition.stages ?? []).some((s) => follows(s.by) || follows(s.done));
}

/** The design's decisions for a closing card (designs/work.ts), or nothing. */
const designDigestOf = (app: App, run: Run) => designDigest(app, String((run.input as { continueFrom?: string }).continueFrom ?? run.id));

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
    runId: run.id, userId: runUser(app, run.id),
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
    runId: run.id, userId: runUser(app, run.id),
    ...(chain ? { conversationId: reportConversation(app, chain) } : {}),
    question: `**${title}**\n\n${reviewCardLinks(app, run)}\n\n${digest}\n\n${branch ? "改动已经按修改项提交在工作分支上；确认后推到 origin，归还工作区。还要改就直接说，或在网页上加修改项。" : "改动在独立的工作区里，应用后成为仓库里未提交的修改。"}`,
    options: labels.map((label) => ({ label })),
    context: { handler: "review-done", codeRunId: run.id, labels, ...(held ? { held } : {}) },
  });
}

async function onDoneAnswer(app: App, ask: Ask, ctx: { codeRunId: string; labels: string[] }) {
  const run = getRun(app, ctx.codeRunId);
  const picked = ask.choice !== null ? ctx.labels[ask.choice] : null;
  const extra = (picked ? (ask.answer ?? "").slice(picked.length + 1) : ask.answer ?? "").trim();
  // What the owner knows the work by; which round this was is said in the text.
  const name = workTitle(app, run.id) || run.title;
  const round = roundText(run);
  const link = `#/runs/${run.id}`;
    // The clicked card holds the result. Separate messages are for failures.
  const done = (result: string, title: string) => {
    setAskResult(app, ask.id, result);
    notify(app, { userId: ask.userId, runId: run.id, title, body: result, link, urgency: "silent" });
  };
  try {
    if (picked === FIX || (!picked && extra)) {
      const { startFix } = await import("./review-fix.ts");
      const next = await startFix(app, run.id, { findingIds: fixCandidates(app, run.id, roundOf(run)).map((f) => f.id), text: extra || undefined }, ask.userId);
      setAskResult(app, ask.id, `已开始修改（${roundText(next) || "新的一轮"}），改完会检查、评审，再告诉你。`);
    } else if (picked === APPLY || picked === CONFIRM) {
      const { applyCodeRun, requestCodeSync } = await import("./code.ts");
      const behind = picked === CONFIRM ? (await import("./code-branch.ts")).behindLanding(app, run.id) : [];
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
        const { checkGitSignalsAfterPush } = await import("../loops/flows/signals.ts");
        await checkGitSignalsAfterPush(app).catch((err) => console.warn("[omem] 推送成功后检查流程信号失败", err));
      }
    } else if (picked === DISCARD) {
      const { discardCodeRun } = await import("./code.ts");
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

function escalate(app: App, run: Run, chain: CodeChain, lead: LeadResult, digest = "") {
  const options = [
    ...(lead.changeRequest ? [{ label: "按修改单再改一轮" }] : []),
    ...(lead.escalation?.options ?? []).slice(0, 3).map((o) => ({ label: o })),
    { label: "接受现在的改动" },
    { label: "先停下，我来调整" },
  ];
  return createWorkerAsk(app, {
    runId: run.id, userId: runUser(app, run.id),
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

// ---- an outside Agent as the reviewer ------------------------------------------------------------

/** The branch review a device's outside Agent reviews, checked against the caller. */
function peerReview(app: App, codeRunId: string, caller: string, model?: string | null) {
  const run = getRun(app, codeRunId);
  const peer = run.kind === "code" ? (run.input as { peerReviewer?: PeerReviewer }).peerReviewer : undefined;
  if (!peer) throw new HttpError(400, `运行 ${codeRunId} 不是交给设备外部 Agent 的分支评审`);
  if (peer.caller !== caller) throw new HttpError(403, `这次评审交给的是设备 ${peer.caller}，不是 ${caller}`);
  requireReviewModel(model, app.config.review.excludedModels);
  return { run, peer };
}

const DIFF_PAGE = 40_000;

/**
 * What the outside Agent reads to review: the same materials the checks here read, each check's
 * own guide (its role or profile), and how to hand results in. `diff` pages through the full diff.
 */
export async function peerReviewTask(app: App, codeRunId: string, caller: string, opts: { part?: "brief" | "diff"; offset?: number; model?: string | null } = {}) {
  const { run } = peerReview(app, codeRunId, caller, opts.model);
  const stage = (run.output as { reviewStage?: string }).reviewStage;
  if (!(run.output as Out).reviewPlan) {
    if (run.status === "queued" || run.status === "running") return `运行 ${run.id} 还在准备：检出分支、取改动、建索引。过一两分钟再取。`;
    throw new HttpError(409, `运行 ${run.id} 没有准备好评审（${run.status}${run.error ? `：${run.error}` : ""}）`);
  }
  const { plan, round, indexed, infos, label, brief, diffText, results, worktrees } = await reviewContext(app, codeRunId);
  if (opts.part === "diff") {
    const at = Math.max(0, opts.offset ?? 0);
    const page = diffText.slice(at, at + DIFF_PAGE);
    const next = at + page.length < diffText.length ? `\n\n（共 ${diffText.length} 字，下一段 offset=${at + page.length}）` : "\n\n（diff 到此为止）";
    return `${fence("diff", page)}${next}`;
  }
  const submitted = new Set(plan!.checks.filter((c) => reviewFor(app, run.id, round, c)));
  const pending = plan!.checks.filter((c) => !submitted.has(c));
  const points = currentPoints(app, run).length;
  const guide = (name: string) => {
    const info = infos.get(name)!;
    const text = info.builtin ? loadRole(name, app).body : readAgentSpec(app, name).prompt;
    return [`## 评审项 ${name}（${label(name)}）${submitted.has(name) ? "：已提交" : ""}`, info.guide ? `本人对这一项的要求：${info.guide}` : "", text, checkBrief(info, plan!)].filter(Boolean).join("\n\n");
  };
  const stageLine = stage === "peer" ? `还没提交：${pending.length ? pending.map(label).join("、") : "（无）"}` : `评审已经${stage === "done" ? "结束" : "在汇总"}，不再接收提交`;
  return [
    `# 分支评审 ${run.id}：${run.title}`,
    [
      `这次评审交给你（第 ${round} 轮，「${plan!.tierName}」档）。${stageLine}；需求拆分${points ? `已提交 ${points} 个变更点` : "还没提交"}。`,
      "工作区在评审所在的机器上，不在你这台机器上：",
      `- 改过的文件已建索引，空间 ${indexed.length ? indexed.join("、") : "（没有）"}：用 read_source / search / find_symbol 读，space 填这些 id；`,
      `- 没改过的文件在仓库空间 ${results.map((r) => r.space).join("、")}（检出的是它平时的分支，和这次的基线可能有出入）；`,
      "- 完整 diff 用 review_task 的 part=diff 分页取。",
      "提交：先用 submit_change_points（带 run_id）交需求拆分（可选，交了网页“变更”视图才有内容），再每个评审项调用一次 submit_review（带 run_id 和 check）。最后一项交上去，这台机器就汇总结论、通知本人；不用再写文字结论。",
      worktrees.length > 1 ? `涉及 ${worktrees.length} 个仓库：文件路径写成 仓库空间id/路径。` : "",
    ].filter(Boolean).join("\n"),
    brief,
    FINDING_FORMAT,
    `## 需求拆分（可选）\n\n${SPLIT_BRIEF.replace(/^## .*\n/, "")}`,
    ...plan!.checks.map(guide),
  ].join("\n\n");
}

/** Whether the run takes this outside Agent's submissions now (throws why not). */
export function acceptPeerSubmission(app: App, codeRunId: string, caller: string, check?: string, model?: string | null) {
  const { run } = peerReview(app, codeRunId, caller, model);
  const out = run.output as Out & { reviewStage?: string };
  if (out.reviewStage !== "peer" || !out.reviewPlan) throw new HttpError(409, out.reviewPlan ? "这次评审已经在汇总或结束了，不再接收提交" : "评审还在准备，先用 review_task 看准备好了没有");
  if (check && !out.reviewPlan.checks.includes(check)) throw new HttpError(400, `这次评审没有评审项 ${check}；有：${out.reviewPlan.checks.join("、")}`);
  return run;
}

/**
 * After each check an outside Agent submits: with every check in, queue the `review` run that
 * rules (reviewRound reads the submissions instead of running the checks). Returns what to tell it.
 */
export function peerSubmitted(app: App, codeRunId: string) {
  const run = getRun(app, codeRunId);
  const plan = (run.output as Out).reviewPlan!;
  const round = roundOf(run);
  const pending = plan.checks.filter((c) => !reviewFor(app, run.id, round, c));
  if (pending.length) return `还差：${pending.join("、")}。`;
  setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  const r = createRun(app, { kind: "review", spaceId: run.spaceId, title: `评审：${truncate(run.title, 60)}`, input: { codeRunId: run.id }, parentId: run.id, userId: runUser(app, run.id) });
  return `评审项都交齐了，已开始汇总（运行 ${r.id}），结论会通知本人。`;
}

async function onPlanAnswer(app: App, ask: Ask, ctx: { codeRunId: string; tiers: string[] }) {
  const run = getRun(app, ctx.codeRunId);
  const chain = chainOf(app, run);
  const tier = ask.choice !== null ? ctx.tiers[ask.choice] : undefined;
  if (tier && tier !== (run.output as Out).reviewPlan?.tier) {
    const { planReview } = await import("./review.ts");
    const prev = (run.output as Out).reviewPlan!;
    const plan = planReview(app, prev.metrics, { tier });
    setRunOutput(app, run.id, { reviewPlan: { ...plan, reasons: [...plan.reasons, "本人确认计划时改了档位"] } });
  }
  if (chain) setChainAwaitingUser(app, chain, false);
  setRunOutput(app, run.id, { verdict: null, reviewStage: "queued" });
  createRun(app, { kind: "review", spaceId: run.spaceId, title: `评审：${truncate(run.title, 60)}`, input: { codeRunId: run.id, note: ask.choice === null ? ask.answer ?? undefined : undefined }, parentId: run.id, userId: runUser(app, run.id) });
}

async function onEscalationAnswer(app: App, ask: Ask, ctx: { codeRunId: string; labels: string[] }) {
  const run = getRun(app, ctx.codeRunId);
  const chain = chainOf(app, run);
  const lead = (run.output as { reviewLead?: LeadResult }).reviewLead;
  const picked = ask.choice !== null ? ctx.labels[ask.choice] : null;
  if (!chain) return;
  if (picked === "接受现在的改动") {
    setRunOutput(app, run.id, { verdict: "approved", ...(ask.answeredBy === "supervisor" ? { acceptedBySupervisor: true } : { acceptedByOwner: true }), reviewStop: null });
    saveCodeChain(app, { ...chain, awaitingUser: false, waitReason: undefined }, chain.askRunId, ...chain.rounds);
    return;
  }
  if (picked === "先停下，我来调整") return;
  const who = ask.answeredBy === "supervisor" ? "助手" : "本人";
  // Another round: the lead's change request, the option the owner picked, or the owner's own words.
  const task = picked === "按修改单再改一轮" || picked === null && !ask.answer
    ? `评审要求修改（第 ${lead?.round ?? 1} 轮评审，${who}确认继续）：\n\n${lead?.changeRequest ?? ""}`
    : `${who}决定：${ask.answer ?? picked}\n\n${lead?.changeRequest ? `评审负责人的修改单（按本人的决定取舍）：\n\n${lead.changeRequest}` : ""}`;
  queueNextCodeRound(app, chain, task, { manual: true, resumeSessionId: (run.output as Out).coderSessionId });
}

const guardReviewAnswer = reviewAnswerGuard(longTaskForRun);
registerAskHandler("review-plan", (app, ask, ctx) => onPlanAnswer(app, ask, ctx as { codeRunId: string; tiers: string[] }), guardReviewAnswer);
registerAskHandler("review-retry", (app, ask, ctx) => onRetryAnswer(app, ask, ctx as { codeRunId: string; failed?: string[]; labels?: string[] }), guardReviewAnswer);
registerAskHandler("review-done", (app, ask, ctx) => onDoneAnswer(app, ask, ctx as { codeRunId: string; labels: string[] }), guardReviewAnswer);
registerAskHandler("review-escalation",(app, ask, ctx) => onEscalationAnswer(app, ask, ctx as { codeRunId: string; labels: string[] }), guardReviewAnswer);

// A confirmed plan reviews in a run of its own; the coding run it reviews keeps the results.
registerHandler("review", async (ctx) => {
  const { codeRunId, note, splitOnly, revise, only, execution } = ctx.run.input as { codeRunId: string; note?: string; splitOnly?: boolean; revise?: boolean; only?: string[]; execution?: Execution };
  requireCodeUser(ctx.app, getRun(ctx.app, codeRunId), runUser(ctx.app, ctx.run.id));
  if (splitOnly) {
    await splitChangePoints(ctx.app, codeRunId, { runId: ctx.run.id, signal: ctx.signal, event: ctx.event }, { note, revise, execution });
    return { changePoints: true };
  }
  const { isTaskWork } = await import("./code-tasks.ts");
  // The round failed only because its first review could not run: this review came through, so it is done again
  // (its result card can be confirmed: code-branch.ts confirms only finished rounds).
  const revived = <T,>(out: T) => { reviveReviewedRun(ctx.app, codeRunId); return out; };
  if (isTaskWork(ctx.app, codeRunId)) {
    const { taskReview } = await import("./code-loop.ts");
    return revived(await taskReview(ctx.app, codeRunId, { runId: ctx.run.id, signal: ctx.signal, event: ctx.event }));
  }
  return revived(await reviewRound(ctx.app, codeRunId, { runId: ctx.run.id, signal: ctx.signal, event: ctx.event }, { note, only }));
});
