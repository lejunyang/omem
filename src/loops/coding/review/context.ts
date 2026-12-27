import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import { codeChainFor } from "../tasks/code-chain.ts";
import { groupItems, policyScope, policyReason } from "../../../kernel/agent/prompt/ai-policy.ts";
import { repoLessonsForTask } from "../injection.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import type { CodeChain } from "../tasks/code-chain.ts";
import { codeDiffView, ignoredText, isBranchReview, worktreesOf, type Check, type CodeInput, type IgnoredFiles, type PeerReviewer } from "../code.ts";
import { checkCommandOf } from "../code.ts";
import { namedReviewAI, reviewChecks, reviewFor, type ChangePoint, type LeadResult, type ReviewPlan, checkLabel, coderAI } from "./review.ts";
import { runRole, resolveRunProfile, type Actor } from "../../../kernel/agent/run/runner.ts";
import { reviewProfileAllowed } from "../../../kernel/agent/backends/models.ts";
import { backendEligibilityReason, workRepos } from "../../../kernel/agent/backends/backend-eligibility.ts";
import { reviewerFor } from "../../../kernel/agent/backends/families.ts";
import { userProbe, effortsFor } from "../../improve/probe.ts";
import { backendAvailable } from "../../../kernel/agent/backends/availability.ts";
import { excluded, downReason } from "../../../kernel/agent/backends/capacity.ts";
import { quotaAvoid } from "../../../kernel/agent/accounts/quota.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { workOwner, workRootOf } from "../tasks/code-tasks.ts";
import { createRun, getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { reviewWorkspace, workDirOf } from "../branch/workspaces.ts";
import { git } from "../../../core/git.ts";
import { codeDesigns } from "../extension-points.ts";

export type Out = {
  task?: string;
  repos?: { space: string; diffStat: string; diffBytes: number; check: Check | null; ignored?: IgnoredFiles[] }[];
  coderSummary?: string;
  coderSessionId?: string;
  indexedSpaces?: string[];
  reviewPlan?: ReviewPlan;
  codeChain?: CodeChain;
  reviewLeadDraft?: Omit<LeadResult, "by" | "stop">;
};
export type RoundContext = {
  runId: string; signal: AbortSignal; event(type: string, data: unknown): void;
  /** The owner requested another review of this round, even if the commits are unchanged. */
  retryAll?: boolean; note?: string;
};

/** The coding run a tool call belongs to: the run itself, or the review run working on it. */
export async function codeRunOf(app: App, runId: string | null): Promise<Run | null> {
  if (!runId) return null;
  const r = await getRun(app, runId);
  if (r.kind === "code") return r;
  // A second look at a stage works on the round whose stage it looks at (code-overlap.ts).
  const id = r.kind === "review" ? (r.input as { codeRunId?: string }).codeRunId : r.kind === "agent" ? (r.input as { secondLookOf?: string }).secondLookOf : undefined;
  return id ? await getRun(app, id) : null;
}

export const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";
export const chainOf = async (app: App, r: Run) => {
  const c = r.output.codeChain ? await codeChainFor(app, r) : null;
  return c ? (((await getRun(app, c.askRunId)).output.codeChain as CodeChain | undefined) ?? c) : null;
};
export const roundOf = (r: Run) => (r.input as { round?: number }).round ?? 1;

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
  const run = await getRun(app, codeRunId);
  const input = run.input as { task: string; reviewExecution?: import("../../../kernel/agent/execution.ts").Execution; repos?: string[]; readSpaces?: string[]; itemId?: string; contextItemId?: string; fromReview?: string; peerReviewer?: PeerReviewer };
  const { decisionsBrief, workRuns } = await import("./review-fix.ts");
  const view = await codeDiffView(app, codeRunId);
  const out = view.output as Out;
  const plan = out.reviewPlan;
  const round = roundOf(run);
  const branchReview = isBranchReview(run);
  const root = (run.input as { continueFrom?: string }).continueFrom ?? run.id;
  const original = root === run.id ? run : await getRun(app, root);
  const originalTask = String(original.input.task || input.task);
  const worktrees = await worktreesOf(app, root);
  const results = out.repos ?? [];
  const multi = results.length > 1;
  const workspace = reviewWorkspace(app, root, worktrees, opts.cwd);
  const { materialSpaces, materialsBrief } = await import("../../../context/items/work/materials.ts");
  const owner = await runUser(app, run.id);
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
  const checkText = (await seqMap(results, async (r) => {
    const wt = worktrees.find((w) => w.space === r.space);
    const where = wt ? `编码工作区（依赖和构建产物在这里）：${workDirOf(wt)}` : "";
    const c = r.check;
    if (!c) return `${head(r)}${await checkCommandOf(app, run, r.space) ? "宿主没有替这段改动运行仓库检查；看编码 Agent 的单项验证和阶段决定。" : "仓库没有设检查命令：宿主没有替这次改动跑检查，编码 Agent 说明里写的验证没有经过复核。"}${where ? `\n${where}` : ""}`;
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
  })).join("\n\n");
  const ignored = ignoredText(results);
  // The check before coding (pre-check.ts) and what the coding handed in (artifacts.ts), to check against.
  const { preCheckOf, preCheckText } = await import("../checks/pre-check.ts");
  const checked = await preCheckOf(app, root);
  const art = await import("../../../kernel/agent/run/artifacts.ts");
  const shots = branchReview ? [] : await art.listArtifacts(app, run.id);
  const rt = await import("../../../context/items/work/req-tests.ts");
  const tests = branchReview ? [] : await rt.testsOfWork(app, { workId: (await art.workOf(app, run.id)) ?? run.id });
  const shotPath = new Map(shots.map((a) => [a.id, art.artifactPath(app, a)]));
  // The design the work goes by (designs/work.ts): findings name the decision they are about.
  const designText = await codeDesigns().designReviewText(app, root);
  // A re-review of a branch (rereview.ts): what changed since, what the earlier reviews left open.
  const rereview = branchReview ? await (await import("./rereview.ts")).rereviewText(app, run.id, worktrees.map((w) => ({ space: w.space, path: workDirOf(w), tip: w.tip }))) : "";
  const brief = [
    `## ${branchReview ? "需求与评审要求" : "原始需求"}\n\n${originalTask}`,
    input.task && input.task !== originalTask ? `## 本轮任务\n\n${input.task}` : "",
    input.itemId ? await materialsBrief(app, input.itemId, owner, { since: root !== run.id ? original.createdAt : undefined, spaces })
      : input.contextItemId ? await materialsBrief(app, input.contextItemId, owner, { background: true, spaces }) : "",
    await decisionsBrief(app, [...await workRuns(app, run.id), ...(input.fromReview ? await workRuns(app, input.fromReview) : [])]),
    note ? `## 本人确认评审计划时补充\n\n${note}` : "",
    worktrees.length ? "评审时不改编码工作树里被 Git 跟踪的文件。被 Git 忽略的可以写（依赖、构建产物、测试缓存，比如 vitest 写的 `node_modules/.vite-temp`），所以跑测试、类型检查、构建可以直接在编码工作区里跑；报只读文件系统写不进去时，换到本轮快照或临时目录里跑。要改源码做实验时，在本轮快照里改，或者把所需源码复制到临时目录再测。" : "",
    multi ? `## 涉及的仓库\n\n${worktrees.map((w) => `- ${w.space}：${opts.dirs?.[w.space] ?? w.path}`).join("\n")}\n\n工作目录下每个子目录是一个仓库的 worktree；改过的文件也能用 omem 工具查（space: "*"）。` : "",
    `## ${branchReview ? "要评审的分支" : "编码 Agent 的说明"}\n\n${out.coderSummary ?? ""}`,
    rereview,
    `## 检查结果\n\n${checkText}`,
    checked ? preCheckText(checked, "review") : "",
    designText,
    await repoLessonsForTask(app, run, { repos: worktrees.map(w => w.space) }),
    tests.length ? `## 测试结果\n\n编码 Agent 用 report_tests 交的（每个测试取最近一次；是它自己报的，和检查结果、diff 对照着看）：\n\n${await rt.testsText(app, tests, { artifactPath: (id) => shotPath.get(id) ?? null })}` : "",
    shots.length ? `## 截图、录屏和报告\n\n编码 Agent 和检查命令交的（T 编号是对应的修改项），文件在这台机器上，需要时打开看：\n\n${art.artifactsText(app, shots)}` : "",
    ignored ? `## 提交了被忽略的文件\n\n仓库的 .gitignore 忽略这些文件（生成代码、依赖、构建产物），改动却把它们加进了提交：\n\n${ignored}\n\n重新安装或生成时它们会被覆盖；除非任务要求入库，这是要改的问题。` : "",
    `## ${since ? "上次评审以后的改动统计" : "改动统计"}\n\n${statText}`,
  ].filter(Boolean).join("\n\n");
  const diffText = diffs.join("\n\n");
  const reviewTask = `${brief}\n\n## ${since ? "上次评审以后的 diff（之前的改动已经评审过，需要时在工作区里读）" : "完整 diff"}\n\n${truncate(diffText, 80000)}`;

  return { run, input, out, plan, round, branchReview, root, original, worktrees, results, multi, workspace, spaces, indexed, infos, label, reviewTask, brief, diffText };
}

export const SPLIT_BRIEF = [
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
  const design = branchReview ? await (await import("../extension-points.ts")).codeDesigns().splitText(app, root) : null;
  if (design) return splitOntoDesign(app, run, rc, { workspace, spaces, indexed, reviewTask, execution: opts.execution ?? namedReviewAI(run.input as CodeInput, "split") }, design, opts.note);
  // Reworking an earlier split: the points as they stand and what the owner wants changed.
  const before = opts.revise ? await currentPoints(app, run) : [];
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
    userId: await runUser(app, run.id),
    execution: opts.execution ?? namedReviewAI(run.input as CodeInput, "split"),
  });
  if (!await splitSubmitted(app, run, "changePoints")) throw new Error("没有提交变更点");
}

type SplitContext = { workspace: ReturnType<typeof reviewWorkspace>; spaces: string[]; indexed: string[]; reviewTask: string; execution?: import("../../../kernel/agent/execution.ts").Execution };

/** A branch review against a design: the split only says where the code landed (attributeBranch). */
async function splitOntoDesign(app: App, run: Run, rc: RoundContext, c: SplitContext, design: string, note?: string) {
  rc.event("status", { text: "把分支的改动归到方案的各个决定上" });
  await runRole(app, {
    role: "review-business",
    hostSlot: "review-split",
    reviewCheck: true,
    spaceId: run.spaceId!,
    spaces: c.spaces,
    alsoRead: c.indexed,
    task: [c.reviewTask, design, note?.trim() ? `## 本人这次的要求\n\n${note.trim()}` : ""].filter(Boolean).join("\n\n"),
    runId: rc.runId,
    ...c.workspace,
    signal: rc.signal,
    onEvent: (e) => rc.event(e.type, { ...e, phase: "reviewer", check: "split" }),
    profileId: app.config.agents.roles["review-business"],
    userId: await runUser(app, run.id),
    execution: c.execution,
  });
  if (!await splitSubmitted(app, run, "designSplit")) throw new Error("没有把改动归到方案的决定上");
}

/** A retry or revision must submit again. A previous result of the same round stays visible on failure. */
async function splitSubmitted(app: App, before: Run, key: "changePoints" | "designSplit") {
  const prior = before.output[key] as { round: number; at?: string } | undefined;
  const saved = (await getRun(app, before.id)).output[key] as typeof prior;
  return saved?.round === roundOf(before) && (!prior || prior.round !== saved.round || prior.at !== saved.at);
}

/** Both the coding run itself and a separate review run can be writing this round's results. */
export async function reviewBusy(app: App, run: Run) {
  if (run.output.reviewStage && ["queued", "running"].includes(run.status)) return true;
  return !!await one(app.db, "select 1 from runs where parent_id = ? and kind = 'review' and status in ('queued', 'running')", run.id);
}

/**
 * A split of its own for a delegation's or branch review's latest round, as a `review` run: for an
 * earlier review that has none, or (`revise`) reworking the points it has by the owner's note.
 */
export async function requestSplit(app: App, runId: string, opts: { note?: string; revise?: boolean; userId: string; execution?: Execution }) {
  const { workRuns } = await import("./review-fix.ts");
  const last = await getRun(app, (await workRuns(app, runId)).at(-1)!);
  if (last.kind !== "code" || !last.output.reviewPlan) throw new HttpError(400, "只有评审过的交办或分支评审能拆分需求");
  const revise = !!opts.revise && (await currentPoints(app, last)).length > 0;
  if (await reviewBusy(app, last)) {
    throw new HttpError(409, "这次评审还在进行，等它结束再拆分");
  }
  return createRun(app, {
    kind: "review", spaceId: last.spaceId, title: `${revise ? "重新整理需求拆分" : "需求拆分"}：${last.title.slice(0, 60)}`,
    input: { codeRunId: last.id, splitOnly: true, revise, note: opts.note?.trim() || undefined, ...(opts.execution ? { execution: opts.execution } : {}) }, parentId: last.id, userId: await workOwner(app, await workRootOf(app, last.id), opts.userId),
  });
}

/** The change points a round shows now: the split of its own if one ran, else the business check's. */
export async function currentPoints(app: App, run: Run): Promise<ChangePoint[]> {
  const own = (run.output as { changePoints?: { round: number; points: ChangePoint[] } | null }).changePoints;
  if (own?.round === roundOf(run) && own.points.length) return own.points;
  const row = await reviewFor(app, run.id, roundOf(run), "review-business");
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
  tasks(): string | Promise<string>;
  /** The session these checks share (code-overlap.ts sessionFor), and what it became after a turn. */
  session(checks: string[]): string | undefined | Promise<string | undefined>;
  onSession(checks: string[], id: string | undefined, used: number | undefined, ai: { profile: string; model?: string; effort?: string }): unknown;
};

/** Only replaces a check's own AI. Rotation and owner choices are resolved by the caller first. */
export async function crossFamilyExecution(app: App, codeRunId: string, actor: Actor): Promise<Execution | undefined> {
  if ((app.config.review.crossFamily ?? "prefer") === "off") return undefined;
  const userId = await runUser(app, codeRunId);
  const own = await resolveRunProfile(app, { userId, actor });
  const profiles = allProfiles(app.config);
  const scope = policyScope(app, "review", undefined, "spec" in actor ? actor.spec : undefined);
  const repositoryCount = (await workRepos(app, codeRunId)).length;
  const others = !app.config.agents.routing.automatic ? [] : await seqFlatMap([...(app.config.review.rotation ?? []), ...groupItems(app, "candidates")], async (c) => {
    const p = profiles.find((p) => p.id === c.profile);
    if (!p || !await backendAvailable(p, app.home, app, userId)) return [];
    const model = c.model || p.model;
    const wanted = c.effort || (model === p.model ? p.effort : undefined);
    // A level the model's detected list leaves out (or a model detected with none) would refuse the run: its default instead.
    const probe = await userProbe(app, userId, p.id), levels = model ? effortsFor(probe, model) : [];
    const listed = !!model && !!probe?.effortsByModel && Object.hasOwn(probe.effortsByModel, model);
    const effort = wanted && (levels.length ? levels.includes(wanted) : !listed) ? wanted : undefined;
    const resolved = { ...p, model, effort };
    if (await backendEligibilityReason(app, resolved, { classId: "review", userId, repositoryCount }) || await policyReason(scope, resolved) || !reviewProfileAllowed(resolved, app.config.review.excludedModels) || await excluded(app, resolved) || await downReason(app, resolved) || await quotaAvoid(app, resolved)) return [];
    return [{ profile: p.id, model, effort }];
  });
  const { pick } = reviewerFor(await coderAI(app, codeRunId), { profile: own.id, model: own.model }, others);
  return pick ? { ...pick, source: "auto", reason: "和编码不是同一家模型" } : undefined;
}

/** The design's decisions for a closing card (designs/work.ts), or nothing. */
export const designDigestOf = async (app: App, run: Run) => await codeDesigns().designDigest(app, String((run.input as { continueFrom?: string }).continueFrom ?? run.id));
