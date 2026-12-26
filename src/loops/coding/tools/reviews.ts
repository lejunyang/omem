import { seqMap } from "../../../core/seq.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { one } from "../../../core/db.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { type BranchSync, checkSyncBranch, syncBranchTool } from "../branch/code-round-sync.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { codeSpace, space } from "../../../kernel/tools/scope.ts";
import { findSpace } from "../../../core/spaces.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { def, moduleDef } from "../../../kernel/tools/registry.ts";
import { runUser, getRun } from "../../../kernel/agent/run/runs.ts";
import { executionSchema, type Execution } from "../../../kernel/agent/execution.ts";
import { toolExecution } from "../../../kernel/tools/named-ai.ts";
import { policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { beneficiaryFor } from "../../../kernel/identity/run-subjects.ts";
import { git, defaultBaseRef } from "../../../core/git.ts";
import { branchIndexes, readRepositoryBranches } from "../branch/worktree-index.ts";
import { findingComment } from "../review/comment.ts";
import type { FindingRow } from "../review/review.ts";

/** Git work before coding (src/loops/coding/branch/code-sync.ts). */
const branchSyncFields = {
  pull: z.boolean().optional().describe("先拉取目标分支在 origin 上的新提交（能快进就快进，分叉了按 mode 合并或变基）"),
  onto: z.string().trim().min(1).max(250).optional().describe("合并或变基到这个分支的最新提交（如 main）；不填则拉取目标分支"),
  mode: z.enum(["merge", "rebase"]).optional().describe("merge（默认，产生合并提交）或 rebase"),
  fetch: z.boolean().optional().describe("先从 origin 拉取（默认 true）"),
  space: z.string().optional().describe("只同步交办中的这个仓库；主编码的多仓库同步须指定仓库"),
};

export const syncSchema = z.strictObject(branchSyncFields).refine((x) => x.pull !== false || x.onto, "pull=false 时须指定 onto");

export async function checkedBranchSync(ctx: ToolContext, repos: string[], request: BranchSync) {
  if (request.space && !repos.includes(request.space)) throw new HttpError(400, "space 只能指定这次交办里的仓库");
  const spaces = request.space ? [request.space] : repos;
  for (const id of spaces) {
    await codeSpace(ctx, id);
    const root = (await findSpace(ctx.app, id))?.rootPath;
    if (!root) throw new HttpError(400, `${id} 没有登记的仓库目录`);
    checkSyncBranch(root, request.onto);
  }
  return spaces;
}

export function registerSyncBranchTool() {
  moduleDef("coding")({
    name: "sync_branch",
    description: "主编码 Agent 请宿主拉取、合并或变基此次交办的工作分支，不推送。本人有待同步请求时用 request_id。冲突改完用 continue: true；删文件或二进制冲突需宿主暂存时在 resolved 里列出。解决不了用 abort: true 恢复同步前，不要做依赖这次同步的修改。",
    write: true,
    schema: z.strictObject({
      ...branchSyncFields,
      request_id: z.string().optional(),
      continue: z.boolean().optional(),
      abort: z.boolean().optional(),
      resolved: z.array(z.string()).max(500).optional(),
    }).refine(a => {
      const action = Number(!!a.request_id) + Number(!!a.continue) + Number(!!a.abort);
      return action <= 1 && (!a.resolved || a.continue) && (action ? a.onto === undefined && a.pull === undefined && a.mode === undefined && a.fetch === undefined : a.pull !== false || !!a.onto);
    }, "开始同步、执行待同步请求、继续和中止须分开调用"),
    handler: async (ctx, a) => {
      if (ctx.role !== "coder" || !ctx.runId || await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只有本轮主编码可以同步工作分支");
      return syncBranchTool(ctx.app, ctx.runId, a, async id => { await codeSpace(ctx, id); });
    },
  });
}

/** The review a delegation's rounds get from now on (code-steer.ts RoundReview). */
/** The AI per part of a review (review.ts namedReviewAI): a check's name, `review-lead`, or `split`. */
export const reviewAIsSchema = z.record(z.string(), executionSchema).optional().describe("按评审项指定 AI：键是评审项名（reviewer 功能、review-business 业务、review-arch 架构…，或专项评审的档案名）、review-lead（评审负责人）、split（需求拆分），值同 execution；没写的按评审设置。本人点名某项用哪个模型时用");

export async function reviewAIsOf(ctx: ToolContext, raw: Record<string, Execution> | undefined) {
  if (!raw || !Object.keys(raw).length) return undefined;
  if (ctx.peer) throw new HttpError(400, "设备的外部 Agent 发起的评审由它自己做，不能指定这台机器的评审 AI");
  const { reviewChecks, REVIEW_AI_PARTS } = await import("../review/review.ts");
  const known = new Set([...reviewChecks(ctx.app).map((c) => c.name), ...REVIEW_AI_PARTS]);
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) throw new HttpError(400, `review_executions 里没有这些评审项：${unknown.join("、")}；可选：${[...known].join("、")}`);
  return Object.fromEntries(await seqMap(Object.entries(raw), async ([k, v]) => [k, (await toolExecution(ctx, v, beneficiaryFor(ctx), policyScope(ctx.app, "review")))!]));
}

export const roundReviewSchema = {
  review_checks: z.array(z.string()).optional().describe("这一轮起要做的评审项（档案名，如 reviewer 是功能评审）：按轮推进的交办只做这些；按修改项推进的交办里评审负责人必须选上它们，别的由它按改动定。本人说“从简 / 只做功能评审”时传 [\"reviewer\"]"),
  split: z.boolean().optional().describe("false：这一轮起不再拆需求（变更点沿用之前的）"),
  rotate_models: z.boolean().optional().describe("true：之后每轮各评审项换用评审设置里轮换列表中的下一个模型（多轮看到不同的意见）；false：一直用各自档案的模型。不传：评审设置里有轮换列表就从第 2 轮起换"),
  review_executions: reviewAIsSchema,
};

export async function roundReviewOf(ctx: ToolContext, a: { review_checks?: string[]; split?: boolean; rotate_models?: boolean; review_executions?: Record<string, Execution> }) {
  if (a.review_checks === undefined && a.split === undefined && a.rotate_models === undefined && !a.review_executions) return undefined;
  const ais = await reviewAIsOf(ctx, a.review_executions);
  if (a.rotate_models && !ctx.app.config.review.rotation?.length) throw new HttpError(400, "评审设置里还没有轮换用的模型列表（Agent 页 → 评审 → 换模型复审）");
  await validateReviewChecks(ctx, a.review_checks);
  return { ...(a.review_checks ? { checks: a.review_checks } : {}), ...(a.split !== undefined ? { split: a.split } : {}), ...(a.rotate_models !== undefined ? { rotate: a.rotate_models } : {}), ...(ais ? { ais } : {}) };
}

export async function validateReviewChecks(ctx: ToolContext, checks?: string[]) {
  const { reviewChecks } = await import("../review/review.ts");
  const unknown = (checks ?? []).filter((c) => !reviewChecks(ctx.app).some((x) => x.name === c));
  if (unknown.length) throw new HttpError(400, `没有评审项 ${unknown.join("、")}；可选：${reviewChecks(ctx.app).map((x) => `${x.name}（${x.label}）`).join("、")}`);
}

/** Each finding as a comment ready to post, in a file the run's commands can read: long Markdown does not survive being typed into a command line. */
async function commentFiles(ctx: ToolContext, ids: number[], links: Map<number, string>) {
  const missing = ids.filter((id) => !links.has(id));
  if (missing.length) throw new HttpError(400, `这些问题不在这次评审还成立的问题里：${missing.map((id) => `#${id}`).join("、")}`);
  const rows = await seqMap([...new Set(ids)], async (id) => (await one<FindingRow>(ctx.app.db, "select * from review_findings where id = ?", id))!);
  const dir = join(ctx.app.runsDir, ctx.runId ?? "comments", "scratch", "files");
  mkdirSync(dir, { recursive: true });
  const lines = rows.map((f) => {
    const file = join(dir, `comment-${f.id}.md`);
    writeFileSync(file, findingComment(f, { id: f.id, link: links.get(f.id) }));
    return `- #${f.id} ${f.file_path ? `${f.file_path}${f.line ? `:${f.start_line && f.start_line !== f.line ? `${f.start_line}-` : ""}${f.line}` : ""}` : "（没有对应的行，发整体评论）"} → ${file}`;
  });
  return `每条评论的正文都排好了，存在下面的文件里。原样发，不改写、不删末尾的编号（复审时靠它对回去）：\n${lines.join("\n")}\n\n`;
}

export function registerShareReviewTool() {
  moduleDef("coding")({
    name: "share_review",
    description: "用户要求分享评审，或者用户定的流程、技能要把评审问题发到合并请求上时用。生成只读链接，拿到链接的人无需登录就能看结论、评审总结、每个问题和处理决定，也能看权限范围内随附的代码和材料片段。链接不含评审过程，发起分享的人可在设置 → 分享里撤销。要发到合并请求时带 comments：每条问题的评论正文（标题、背景、触发条件、问题、修法、直达这一条的链接）由 omem 排好，照着发，不用自己写。",
    write: true,
    schema: z.object({
      run_id: z.string().describe("评审所在的编码交办或分支评审的运行 id"),
      comments: z.array(z.number().int().positive()).max(60).optional().describe("要发成评论的问题编号（read_run 列出的 #编号）：每条返回一个存着正文的文件，发评论时读它的内容作正文"),
    }),
    handler: async (ctx, a) => {
      const r = await getRun(ctx.app, a.run_id);
      if (r.spaceId) await space(ctx, r.spaceId);
      const { shareReview } = await import("../../../kernel/identity/shares.ts");
      const sh = await shareReview(ctx.app, r.id, beneficiaryFor(ctx), ctx.spaces);
      const comments = a.comments?.length ? await commentFiles(ctx, a.comments, sh.links) : "";
      return `${comments}分享链接：${sh.url}\n里面有 ${sh.findings} 个问题和处理决定，引用的 ${sh.evidence} 处代码和材料能点开，不含评审过程。${sh.expiresAt ? `${sh.expiresAt.slice(0, 10)} 失效。` : ""}发起分享的人可以在设置 → 分享里撤销。`;
    },
  });
}

export function registerBranchHistoryTools() {
  def({
    name: "list_branches",
    write: false,
    description: "列出代码仓库空间的分支（本地和 origin 上的，按最近提交排序），以及已经建了检索索引的分支。查某个分支上的代码用 search / find_symbol 的 branch 参数。",
    schema: z.object({ space: z.string(), query: z.string().optional().describe("按名字筛选"), fetch: z.boolean().optional().describe("先从 origin 拉取全部分支（git fetch origin）") }),
    handler: async (ctx, a) => {
      const id = await space(ctx, a.space);
      await requirePerm(ctx.app, ctx.userId, "code.delegate", id);
      const root = (await findSpace(ctx.app, id))!.rootPath;
      if (!root) throw new HttpError(400, `空间 ${id} 没有关联 Git 仓库`);
      const list = (await readRepositoryBranches(root, a.fetch)).filter((b) => !a.query || b.name.toLowerCase().includes(a.query.toLowerCase())).slice(0, 60);
      const indexed = await branchIndexes(ctx.app, id);
      return [
        `${id} 当前检出：${git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim()}；默认基线：${defaultBaseRef(root) ?? "（无）"}`,
        ...list.map((b) => `- ${b.name}  ${b.commit.slice(0, 8)}  ${b.at.slice(0, 10)}  ${truncate(b.subject, 80)}`),
        indexed.length ? `\n已建索引的分支：\n${indexed.map((s) => `- ${s.settings.branch}（空间 ${s.id}，${String(s.settings.commit ?? "").slice(0, 8)}，相对 ${s.settings.baseRef}）`).join("\n")}` : "",
      ].filter(Boolean).join("\n") || "（没有分支）";
    },
  });

  def({
    name: "code_history",
    write: false,
    description: "查代码仓库里一些文件的历史：它们实现的需求点、改过它们的交办、在它们上面提过的评审问题、最近的提交。改之前看这里以前出过什么问题，评审时看这次有没有重犯。一次最多 20 个文件；业务空间下有几个仓库时路径写 仓库id/路径。",
    schema: z.object({
      space: z.string().describe("代码仓库空间，或挂着仓库的业务空间"),
      paths: z.array(z.string().min(1).max(500)).min(1).max(20).describe("仓库里的相对路径"),
      limit: z.number().int().min(1).max(20).optional().describe("每类最多列几条，默认 6"),
    }),
    handler: async (ctx, a) => {
      const id = await space(ctx, a.space);
      await requirePerm(ctx.app, ctx.userId, "code.delegate", id);
      const { codeHistory } = await import("../code-history.ts");
      return codeHistory(ctx.app, { space: id, paths: a.paths, spaces: ctx.spaces, limit: a.limit });
    },
  });
}
