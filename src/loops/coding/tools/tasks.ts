import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { HttpError } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { one } from "../../../core/db.ts";
import { artifactRoots } from "../../../kernel/tools/files.ts";
import { briefSchema } from "../checks/pre-check.ts";
import { assertBranchSyncIdle } from "../branch/code-round-sync.ts";
import { codeSpace } from "../../../kernel/tools/scope.ts";

// --------------------------------------------- task-driven delegations (code-loop.ts)

/**
 * The coding round a coder's task tool call belongs to, refused outside a task-driven delegation.
 * A helper (code-helpers.ts) works for the round that dispatched it: `actor` is the helper's run (its
 * tasks name it), `worktrees` its own workspaces.
 */
export async function taskRound(ctx: ToolContext, tool: string) {
  const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
  const helperOf = me?.kind === "agent" ? (me.input as { helperOf?: string }).helperOf : undefined;
  const r = helperOf ? await getRun(ctx.app, helperOf) : me;
  const { isTaskWork, workRootOf } = await import("../tasks/code-tasks.ts");
  if (!me || !r || r.kind !== "code" || r.status !== "running" || !await isTaskWork(ctx.app, r.id)) throw new HttpError(400, `${tool} 只能在按修改项推进的交办编码里使用`);
  return { run: r, rootId: await workRootOf(ctx.app, r.id), actor: me.id, helper: !!helperOf, worktrees: helperOf ? (me.output.worktrees as import("../branch/worktree-index.ts").WorktreeRef[] | undefined) : undefined };
}

export function registerAttachArtifactTool() {
  moduleDef("coding")({
    name: "attach_artifact",
    description:
      "把截图、录屏、测试报告、日志交给这次运行：本人在交办页面上按修改项看，评审和逐项验证也拿得到。path 写工作区里的文件或目录（带 index.html 的目录作为一份报告，其他目录逐个文件收；几个仓库时带上仓库目录名），或 $OMEM_ARTIFACTS 下的文件。也可以不调用它，直接把文件放进 $OMEM_ARTIFACTS（放在 T<编号>/ 子目录里就归到那一项），宿主在 finish_task 和这一轮结束时收走。",
    schema: z.object({
      path: z.string().min(1).max(1000),
      caption: z.string().max(500).optional().describe("一句话说明：哪个页面、什么状态、改前还是改后、说明了什么"),
      task: z.union([z.string(), z.number()]).optional().describe("对应的修改项，如 T3"),
      req: z.string().max(80).optional().describe("对应的需求点或测试点 id（req_read 里的 id）"),
      name: z.string().max(200).optional().describe("显示的名字，默认用文件名"),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "attach_artifact 只能在运行里用");
      const art = await import("../../../kernel/agent/run/artifacts.ts");
      const { parseTaskRef } = await import("../tasks/code-tasks.ts");
      const task = a.task === undefined ? null : parseTaskRef(a.task);
      if (a.req && !await one(ctx.app.db, "select 1 from req_nodes where id = ?", a.req)) throw new HttpError(400, `没有需求点 ${a.req}（用 req_read / req_tree 看 id）`);
      const r = await art.attachPath(ctx.app, ctx.runId, a.path, await artifactRoots(ctx), { caption: a.caption, task, req: a.req ?? null, name: a.name, source: "agent", by: ctx.role ?? ctx.spec ?? "agent" });
      if (!r.made.length) throw new HttpError(400, r.skipped.length ? `没收下：${r.skipped.join("；")}` : `${a.path} 里没有可收的文件`);
      return art.takenText(r);
    },
  });
}

export function registerSubmitBriefTool() {
  moduleDef("coding")({
    name: "submit_brief",
    description: "编码前检查交结果：这次改动会碰到什么（要顾及的现有功能、调用方、接口）、这里以前出过什么问题（带依据）、可以直接用的已有实现（reuse：做什么、在哪、怎么用、还差什么，最多 20 项）、改完要回归什么（有自动化测试的写命令，没有的写人工步骤）、还没查清的。只调用一次；再调用会整份替换。",
    schema: briefSchema,
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (!me || me.kind !== "code" || me.status !== "running") throw new HttpError(400, "submit_brief 只在交办开始编码前的检查里用");
      const { workRootOf } = await import("../tasks/code-tasks.ts");
      const pc = await import("../checks/pre-check.ts");
      await pc.savePreCheck(ctx.app, await workRootOf(ctx.app, me.id), a);
      return `已记下：${pc.preCheckLine(a)}${a.design ? `；${a.design.needed ? "要" : "不用"}先写方案` : ""}。编码 Agent 拆修改项时会拿到它。`;
    },
  });
}

export function registerTaskDispatchTools() {
  moduleDef("coding")({
    name: "dispatch_tasks",
    description: "编码负责人把这一轮几组互不相干的修改项分给编码助手，它们在各自的工作区里同时做（每组一个助手）。分出去后接着做自己的项；这一轮结束时宿主把它们的提交合进工作分支，有冲突会让你解决。项少、或者都改同一处时不要分。",
    schema: z.object({
      groups: z.array(z.object({
        tasks: z.array(z.union([z.string(), z.number()])).min(1).max(20).describe("这一组的修改项编号，如 [\"T2\", \"T3\"]"),
        note: z.string().max(3000).optional().describe("交代给这个助手的话：要注意什么、和别的项怎么对上"),
      })).min(1).max(8),
    }),
    handler: async (ctx, a) => {
      const { run: r, helper } = await taskRound(ctx, "dispatch_tasks");
      if (helper) throw new HttpError(400, "编码助手不能再分给别的助手");
      await assertBranchSyncIdle(ctx.app, r.id);
      const t = await import("../tasks/code-tasks.ts");
      const { dispatchTasks } = await import("../code-helpers.ts");
      return dispatchTasks(ctx.app, r.id, a.groups.map((g) => ({ tasks: g.tasks.map((x) => t.parseTaskRef(x)), note: g.note })));
    },
  });

  moduleDef("coding")({
    name: "ask_reviewer",
    description: "编码 Agent 对一个来自评审问题的修改项有疑问（说的是哪条路径、要改到什么程度、和需求是不是冲突）时，问提出它的评审项并等回答（同步，通常一两分钟）。它记得当初为什么提，问答也记在这一项上。对需求本身的疑问用 report_task 交给本人。",
    schema: z.object({
      task: z.union([z.string(), z.number()]).describe("修改项编号，如 T3"),
      question: z.string().min(1).max(4000).describe("问题本身：你看到了什么、哪里不明白、你打算怎么改"),
    }),
    handler: async (ctx, a) => {
      const { run: r, actor } = await taskRound(ctx, "ask_reviewer");
      const t = await import("../tasks/code-tasks.ts");
      const { askReviewer } = await import("../code-loop.ts");
      return askReviewer(ctx.app, r.id, actor, t.parseTaskRef(a.task), a.question, ctx.userId);
    },
  });
}

export function registerReviewPlanTools() {
  moduleDef("coding")({
    name: "verify_tasks",
    description: "评审项验证自己提出的问题有没有改好（只在按修改项推进的交办的验证里可用）：每项 fixed / not_fixed / regressed / withdrawn，除了 fixed 都要写 note。",
    schema: z.object({
      results: z.array(z.object({
        task: z.union([z.string(), z.number()]).describe("修改项编号，如 T3"),
        verdict: z.enum(["fixed", "not_fixed", "regressed", "withdrawn"]),
        note: z.string().max(3000).optional().describe("not_fixed：还差什么、怎么改；regressed：改出了什么问题、证据；withdrawn：为什么不成立"),
      })).min(1).max(60),
    }),
    handler: async (ctx, a) => {
      const { codeRunOf } = await import("../review/review-chain.ts");
      const r = await codeRunOf(ctx.app, ctx.runId);
      const check = ctx.check ?? ctx.spec ?? ctx.role;
      const { isTaskWork, parseTaskRef } = await import("../tasks/code-tasks.ts");
      if (!r || !check || !await isTaskWork(ctx.app, r.id)) throw new HttpError(400, "verify_tasks 只能在按修改项推进的交办的验证里使用");
      const { recordVerification } = await import("../code-loop.ts");
      const done = await recordVerification(ctx.app, r.id, check, a.results.map((x) => ({ task: parseTaskRef(x.task), verdict: x.verdict, note: x.note })));
      return `已记录：${done.join("；")}。`;
    },
  });

  moduleDef("coding")({
    name: "plan_review",
    description: "评审负责人决定这次评审看什么：哪些评审项参加、各看什么，没选的写理由。",
    schema: z.object({
      checks: z.array(z.object({
        name: z.string().min(1).describe("评审项名，照任务里“可用的评审项”抄"),
        focus: z.string().min(1).max(1500).describe("这次请它重点看什么：哪些文件、哪类问题"),
        session: z.number().int().min(1).max(3).optional().describe("放在第几个评审会话里看，不填是 1：内置评审项都由一个会话一起看。改动很大或风险高、一个会话看不细时，把一部分放到 2（最多 3），由另一个会话同时看"),
      })).min(1).max(12),
      skipped: z.array(z.object({ name: z.string(), reason: z.string().min(1).max(500) })).max(12).optional(),
      second_look: z.array(z.object({
        name: z.string().min(1).describe("要复看的评审项名（必须也在 checks 里）"),
        focus: z.string().min(1).max(1500).describe("复看重点看什么：第一次可能没看透的地方"),
      })).max(12).optional().describe("请另一个模型复看同一段改动的评审项（评审设置里配了轮换模型才有）：编码 Agent 修这次的问题时，复看同时进行。值得复看的才选"),
      repository_checks: z.array(z.object({
        space: z.string(), mode: z.enum(["full", "focused", "skip"]),
        commands: z.array(z.string().min(1).max(1000)).max(12).optional(),
        covers: z.array(z.string()).max(300).optional().describe("覆盖的变更文件，照事实列表填完整路径"),
        reruns_failure: z.boolean().optional().describe("是否重跑了上次失败的用例，在 reason 写明"),
        reason: z.string().trim().min(1).max(1000),
      })).max(30).optional().describe("仓库检查范围：full / focused / skip，每个配置检查命令的仓库一项"),
      summary: z.string().min(1).max(1000).describe("一句话：为什么这样安排（给本人看）"),
    }),
    handler: async (ctx, a) => {
      const { codeRunOf } = await import("../review/review-chain.ts");
      const r = await codeRunOf(ctx.app, ctx.runId);
      if (!r || ctx.role !== "review-lead") throw new HttpError(400, "plan_review 只能在交办编码或分支评审的评审负责人运行里使用");
      const { reviewChecks } = await import("../review/review.ts");
      const known = new Map(reviewChecks(ctx.app).filter((c) => !c.missing).map((c) => [c.name, c]));
      const unknown = a.checks.map((c) => c.name).filter((n) => !known.has(n));
      if (unknown.length) throw new HttpError(400, `没有评审项 ${unknown.join("、")}；可用的：${[...known.keys()].join("、")}`);
      const looks = a.second_look ?? [];
      if (looks.length && !ctx.app.config.review.rotation?.length) throw new HttpError(400, "评审设置里没有轮换用的模型，不能复看；去掉 second_look");
      const stray = looks.map((c) => c.name).filter((n) => !a.checks.some((c) => c.name === n));
      if (stray.length) throw new HttpError(400, `复看的评审项要先在 checks 里：${stray.join("、")}`);
      let left: string[] = [];
      if (a.repository_checks) {
        for (const choice of a.repository_checks) await codeSpace(ctx, choice.space);
        const { validateRepositoryChecks } = await import("../checks/code-check-plan.ts");
        const settled = await validateRepositoryChecks(ctx.app, r, a.repository_checks);
        a.repository_checks = settled.choices;
        left = settled.left;
      }
      await setRunOutput(ctx.app, r.id, { reviewPlanDraft: { checks: a.checks, skipped: a.skipped ?? [], secondLook: looks, repositoryChecks: a.repository_checks, summary: a.summary, at: new Date().toISOString() } });
      return `${left.length ? `${left.join("、")} 没有配置检查命令，没有列进仓库检查。\n` : ""}已记下评审计划：${a.checks.map((c) => known.get(c.name)!.label).join("、")}${looks.length ? `；换模型复看：${looks.map((c) => known.get(c.name)!.label).join("、")}` : ""}。`;
    },
  });
}
