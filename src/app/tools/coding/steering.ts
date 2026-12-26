import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { executionSchema, type Execution } from "../../../kernel/agent/execution.ts";
import { toolExecution } from "../../../kernel/tools/named-ai.ts";
import { beneficiaryFor } from "../../../kernel/identity/run-subjects.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { queueBranchSync, normalizeBranchSync } from "../../../loops/coding/branch/code-round-sync.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { delegatedRun } from "../../../kernel/tools/scope.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { syncSchema, roundReviewSchema, checkedBranchSync, roundReviewOf } from "../../../loops/coding/tools/reviews.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { checkSupervisorBasis } from "../../../loops/supervise/supervisor-code.ts";
import { latestRound } from "../../../loops/coding/code-steer.ts";
import { getItem } from "../../../context/items/store.ts";
import { itemFor } from "../../../context/items/tools/requirements.ts";

export function registerCodeSteeringTools() {
  moduleDef("coding")({
    name: "continue_code_run",
    description:
      "接着一次编码交办或分支评审往下做，一个工具几种用法（run_id 都是交办或评审的任一运行 id，也可以是最初发起交办的 ask 运行 id）：\n- 开下一轮（默认）：评审要求修改，或本人看了结果要调整。复用同一次交办的工作区和编码 Agent 会话，不要重新 delegate_code。task 写这一轮要做的事。\n- 按评审结论改：fix 写要改的问题编号（read_run 的评审问题 #编号），later / wontfix 同时把问题标成暂不改或不改（不改要写业务理由，之后的评审不再提），task 写本人补充的要求。交办编码续在原工作区；分支评审基于该分支交办编码（只出意见的评审本身不能续轮）。只在本人明确要改时用。\n- 交给正在跑的这一轮（when=now）：本人在交办进行中说了新要求、纠正或补充，原话为主；编码 Agent 下一次调用 omem 工具时收到，已经在评审时随下一轮交给它。\n- 只改之后的评审（不写 task，只写 review_checks / split / rotate_models / review_executions）：本人说“后面从简 / 别再拆需求 / 这轮只要功能评审 / 业务评审换个模型”时用，不开新的一轮，还没开始评审的这一轮就按新的来，之后沿用。",
    write: true,
    schema: z.object({
      basis: z.string().trim().min(1).max(3000).optional().describe("跟进的依据：引用任务书条目、本人补充的原文或本长任务运行 ID"),
      run_id: z.string().describe("交办或分支评审的任一运行 id（r…），或最初发起交办的 ask 运行 id"),
      task: z.string().max(20000).optional().describe("这一轮要做什么、本人补充的要求或原话；你自己加的要求单独写在“助手补充的条件”下面，不混在本人的话里。只改之后的评审、只给问题定改不改时不写"),
      when: z.enum(["next", "now"]).optional().describe("now：交给正在进行的这一轮（不等它结束、不另开一轮）；默认 next：开下一轮"),
      fix: z.array(z.number().int()).optional().describe("按评审结论改：要改的问题编号"),
      later: z.array(z.number().int()).optional().describe("这次暂不改的问题编号"),
      wontfix: z.array(z.object({ id: z.number().int(), reason: z.string().min(1).max(1000) })).optional().describe("不改的问题和本人给的理由"),
      execution: executionSchema.optional().describe("编码 AI 的临时选择（换了 AI 就不接着原来的会话）"),
      review_execution: executionSchema.optional().describe("功能评审 AI 的临时选择"),
      new_item: z.boolean().optional().describe("独立的新修改填 true，记为修改项并交给正在编码的会话；细化、纠正或中途交付不填"),
      item_id: z.string().optional().describe("when=now：这段修改是为另一个事项做的（同一分支上别的事项的交办正在进行，把这件的修改并进去），填那个事项，交办会记到它上面，它的流程跟着这次交办走"),
      sync: syncSchema.optional().describe("Git 同步；正在编码就交给本轮，正在评审则记到下一轮编码前；已结束则随新轮执行"),
      onto_latest_target: z.boolean().optional().describe("只把改动移到目标分支的最新提交上（目标分支有了新提交、应用失败时用），task 可简单写原因；冲突交给编码 Agent，解决不了会问本人"),
      onto_latest_target_mode: z.enum(["merge", "rebase"]).optional().describe("配合 onto_latest_target：默认 merge，集中处理合并冲突；本人要求逐提交重放时才选 rebase"),
      apply_first: z.boolean().optional().describe("本人说“先应用到原分支再继续改”时 true：上一轮的改动先应用到目标分支（未提交，可再 code_git_action 提交），这一轮在同一个工作区接着改"),
      ...roundReviewSchema,
    }),
    handler: async (ctx, a) => {
      const userId = beneficiaryFor(ctx);
      const by = ctx.role === "supervisor" ? "supervisor" : userId;
      if (ctx.role === "supervisor") {
        const target = await supervisedRound(ctx, a.run_id, a.basis);
        // Once stop_code_run has released the checkout, an immediate correction starts work there again.
        if (target.output.stoppedBySupervisor && !["running", "queued"].includes(target.status) && a.when === "now") a = { ...a, when: "next" };
        a = { ...a, run_id: target.id };
        if (a.apply_first) throw new HttpError(403, "应用交办涉及推送，请在报告中交给本人确认");
        if (a.task) a = { ...a, task: a.task + "\n\n跟进依据：" + a.basis };
      }
      const execution = await toolExecution(ctx, a.execution, userId, policyScope(ctx.app, "code"));
      const reviewExecution = await toolExecution(ctx, a.review_execution, userId, policyScope(ctx.app, "review"));
      if (a.onto_latest_target && !a.apply_first && !a.fix?.length && !a.later?.length && !a.wontfix?.length) {
        const { latestRound, roundStage } = await import("../../../loops/coding/code-steer.ts");
        const round = await latestRound(ctx.app, a.run_id);
        const { isTaskWork } = await import("../../../loops/coding/tasks/code-tasks.ts");
        if (await isTaskWork(ctx.app, round.id)) {
          await steerable(ctx, round.id);
          const sync = { pull: true, mode: a.onto_latest_target_mode ?? "merge" } as const;
          const loop = await import("../../../loops/coding/code-loop.ts");
          const switched = await loop.setWorkAI(ctx.app, round.id, { execution, reviewExecution });
          if (roundStage(round) === "ended" && a.task?.trim()) {
            const spaces = await checkedBranchSync(ctx, (round.input.repos as string[] | undefined) ?? [round.spaceId!], sync);
            await queueBranchSync(ctx.app, round, spaces, sync);
            const note = await loop.ownerNote(ctx.app, round.id, a.task, by, { asTask: true });
            return `已登记同步到目标分支和 ${note?.task.title ?? "本人补充"}，接手后先同步再改（${note?.next?.id ?? round.id}）。${switched}`;
          }
          const next = await (await import("../../../loops/coding/code.ts")).queueMoveToTarget(ctx.app, round.id, userId, sync.mode);
          return [`已安排同步到目标分支（${next.id}）。`, a.task?.trim() ? await messageRound(ctx, a) : "", switched].filter(Boolean).join("\n");
        }
      }
      if (a.sync && !a.apply_first && !a.onto_latest_target && !a.fix?.length && !a.later?.length && !a.wontfix?.length) {
        const { latestRound, roundStage } = await import("../../../loops/coding/code-steer.ts");
        const round = await latestRound(ctx.app, a.run_id);
        await steerable(ctx, round.id);
        const spaces = await checkedBranchSync(ctx, (round.input.repos as string[] | undefined) ?? [round.spaceId!], a.sync);
        const switched = await keepAI(ctx, round.id, execution, reviewExecution);
        const stage = roundStage(round);
        const { requestCodeSync } = await import("../../../loops/coding/code.ts");
        if (stage === "ended" && a.task?.trim() && await (await import("../../../loops/coding/tasks/code-tasks.ts")).isTaskWork(ctx.app, round.id)) {
          await queueBranchSync(ctx.app, round, spaces, a.sync);
          const task = await (await import("../../../loops/coding/code-loop.ts")).ownerNote(ctx.app, round.id, a.task, by, { asTask: true });
          return `已登记同步和 ${task?.task.title ?? "本人补充"}，接手后先同步再改（${task?.next?.id ?? round.id}）。${switched}`;
        }
        const root = String(round.input.continueFrom ?? round.id);
        const before = (await getRun(ctx.app, root)).output.branchSyncRequests;
        const next = await requestCodeSync(ctx.app, round.id, a.sync, userId);
        const duplicate = sameJson(before, (await getRun(ctx.app, root)).output.branchSyncRequests);
        const message = `${duplicate ? "同样的同步已登记，没有重复添加" : "已登记待同步请求"}（${next.id}）：${next.input.syncOnly ? "没有待做的项，只同步" : stage === "coding" ? "编码 Agent 下次调用 omem 工具时收到，先同步再做依赖它的修改" : "交给接手的编码会话，先同步再做依赖它的修改"}。`;
        return [message, a.task?.trim() ? await messageRound(ctx, a) : "", switched].filter(Boolean).join("\n");
      }
      if (a.when === "now" && (!a.sync || a.task?.trim())) return messageRound(ctx, a, { execution, reviewExecution });
      if (a.task?.trim() && !a.sync && !a.apply_first && !a.onto_latest_target && !a.fix?.length && !a.later?.length && !a.wontfix?.length) {
        const { latestRound, roundStage } = await import("../../../loops/coding/code-steer.ts");
        const live = await latestRound(ctx.app, a.run_id);
        if (!live.input.branches && roundStage(live) !== "ended") return messageRound(ctx, a, { execution, reviewExecution });
      }
      const seedRun = await getRun(ctx.app, a.run_id);
      const reviewOfBranch = seedRun.kind === "code" && !!(seedRun.input as { branches?: unknown }).branches;
      if (a.fix?.length || a.later?.length || a.wontfix?.length || (reviewOfBranch && a.task?.trim())) return fixFindings(ctx, a, execution, reviewExecution);
      if (!a.task?.trim() && !a.sync && !a.onto_latest_target && !a.apply_first) return setLaterReview(ctx, a, { execution, reviewExecution });
      // Only a sync (sync / onto_latest_target without words for the coder): a round of Git work, nothing else.
      const gitOnly = !a.task?.trim();
      const task = a.task?.trim() || (a.onto_latest_target ? "把改动移到目标分支的最新提交上（只处理冲突，不改别的）" : "按 sync 同步工作分支（只处理冲突，不改别的）");
      const { codeChainFor, codeChainRounds, queueNextCodeRound } = await import("../../../loops/coding/tasks/code-chain.ts");
      const seed = await getRun(ctx.app, a.run_id);
      const rounds = ctx.role === "supervisor" ? [seed] : seed.kind === "code" ? await seqMap(await (await import("../../../loops/coding/review/review-fix.ts")).workRuns(ctx.app, seed.id), id => getRun(ctx.app, id))
        : (await codeChainRounds(ctx.app, seed.id)).filter((r) => r.kind === "code");
      const last = rounds.at(-1);
      if (!last) throw new HttpError(400, "这不是一次交办编码任务");
      if ((last.input as { branches?: unknown }).branches) throw new HttpError(400, "这是对已有分支的评审，本身不能续轮编码：要按评审意见修改就带 fix（问题编号）或 task，会基于该分支交办");
      const chain = await codeChainFor(ctx.app, last) ?? (last.output as { codeChain?: import("../../../loops/coding/tasks/code-chain.ts").CodeChain }).codeChain ?? null;

      await delegatedRun(ctx, last);
      if ((chain ? (await findThread(ctx.app, chain.conversationId))?.userId : await runUser(ctx.app, last.id)) !== userId) throw new HttpError(403, "只能继续本人发起的编码交办");
      // Waiting for its design to be confirmed: going on means coding without waiting (designs/work.ts).
      if (last.output.verdict === "awaiting-design") {
        if (ctx.role === "supervisor") throw new HttpError(403, "方案在等本人确认，请在报告中说明");
        const { skipDesign } = await import("../../../loops/designs/work.ts");
        await skipDesign(ctx.app, last.id, userId, task);
        return `交办 ${last.id} 不再等方案确认，现在开始编码（方案保留着，只作参考，不再是这次交办的基线；这段话交给编码 Agent）。要按方案改就别用这个，用 settle_design 转达本人的确认或意见。`;
      }
      // A failed round may have no session of its own: resume the latest one that has.
      // A task-driven delegation: a new change is a task, coded with a fresh budget; words about how to go
      // on are the next round's instructions.
      const { isTaskWork, taskLabel } = await import("../../../loops/coding/tasks/code-tasks.ts");
      const taskWork = await isTaskWork(ctx.app, last.id);
      // A new AI for task-driven work holds for the rounds it starts from now on, not only a round queued here.
      const switched = taskWork ? await (await import("../../../loops/coding/code-loop.ts")).setWorkAI(ctx.app, last.id, { execution, reviewExecution }) : "";
      if (taskWork && !a.sync && !a.onto_latest_target && !a.apply_first) {
        const loop = await import("../../../loops/coding/code-loop.ts");
        if (!a.new_item) return [await loop.workNote(ctx.app, last.id, task, by), switched].filter(Boolean).join("\n");
        const made = (await loop.ownerNote(ctx.app, last.id, task, by, { asTask: true }))!;
        return `${revisionHandoff(made, taskLabel(made.task.seq))}${switched}`;
      }
      if (!chain) throw new HttpError(400, "找不到这次交办的会话链");
      const sessionId = rounds.map((r) => (r.output as { coderSessionId?: string }).coderSessionId).filter(Boolean).at(-1);
      const extraInput = a.onto_latest_target ? { moveToTarget: true, moveToTargetMode: a.onto_latest_target_mode ?? "merge" } : a.sync ? { sync: { ...a.sync, ...normalizeBranchSync(a.sync) }, ...(gitOnly ? { syncOnly: true } : {}) } : undefined;
      const roundReview = await roundReviewOf(ctx, a);
      if (a.apply_first) await (await import("../../../loops/coding/code.ts")).applyCodeRun(ctx.app, last.id, { keepWorking: true });
      const next = await queueNextCodeRound(ctx.app, chain, task, { resumeSessionId: execution ? undefined : sessionId, manual: true, handOffBy: !extraInput && !a.apply_first && !execution && !reviewExecution && !roundReview ? userId : undefined, execution, reviewExecution, roundReview, extraInput });
      if (!next) throw new HttpError(409, "原交办记录不完整，无法继续；请查看 read_run");
      if (next.handedOff) return followingRound(next.run);
      return `已在原交办会话安排第 ${next.chain.round} 轮 ${next.run.id}：同样的工作区和编码会话，完成后自动检查、评审并通知。`;
    },
  });

  moduleDef("coding")({
    name: "revise_finding",
    description:
      "改编码交办或分支评审里的一条问题，两种用法：\n- 重新描述：本人说看不懂、描述不清时，先读相关代码（迁移的话也读源实现），再按“每条问题怎么写”重写标题和正文（现在的实现、源实现、触发条件、问题，引用写在正文里）。评审原来的写法会保留在网页上。只改描述，不改严重级别和本人的决定；结论变了（其实没问题、是别的问题）就在正文里写明。\n- 登记评论（comment）：把这条问题发到评审平台（合并请求的评论）以后记下是哪条评论，或更新评论的状态（resolve 了、作者回复了、过期了）。复审时旧问题带着它，已修且登记过的会列出来提醒去 resolve。",
    write: true,
    schema: z.object({
      run_id: z.string().describe("交办或分支评审的任一运行 id"),
      finding_id: z.number().int().describe("问题编号（网页上的 #id）"),
      title: z.string().max(200).optional().describe("新标题；不填保持原样"),
      detail: z.string().min(1).max(6000).optional().describe("新的正文（Markdown）；只登记评论时不填"),
      suggestion: z.string().max(4000).optional().describe("新的建议；不填保持原样"),
      comment: z.object({
        url: z.string().url().max(1000).describe("评论的链接"),
        ref: z.string().max(200).optional().describe("平台上讨论或评论的 id（resolve 时要用的）"),
        object_id: z.string().max(200).optional().describe("评论所在的平台对象（事项上挂着的合并请求的对象 id），有就填"),
        state: z.enum(["open", "resolved", "replied", "outdated"]).default("open").describe("open 开着 / resolved 已解决 / replied 作者回复了 / outdated 代码变了评论过期"),
      }).optional().describe("这条问题发到评审平台上的评论"),
    }),
    handler: async (ctx, a) => {
      await steerable(ctx, a.run_id);
      if (!a.detail && !a.comment) throw new HttpError(400, "detail（重新描述）和 comment（登记评论）至少给一个");
      let said = "";
      if (a.comment) {
        const { earlierReviews, setFindingExternal } = await import("../../../loops/coding/review/rereview.ts");
        const { workRuns } = await import("../../../loops/coding/review/review-fix.ts");
        const runs = new Set([...await workRuns(ctx.app, a.run_id), a.run_id, ...await earlierReviews(ctx.app, a.run_id)]);
        const c = a.comment;
        const ext = await setFindingExternal(ctx.app, a.finding_id, { url: c.url, state: c.state, ...(c.ref ? { ref: c.ref } : {}), ...(c.object_id ? { object: c.object_id } : {}) }, (id) => runs.has(id));
        said = `已记下 #${a.finding_id} 的评论：${ext.url}（${ext.state}）。`;
        if (!a.detail) return said;
      }
      const { deadRefs, inlineRefs } = await import("../../../loops/coding/review/review.ts");
      const dead = await deadRefs(ctx.app, inlineRefs(a.title, a.detail, a.suggestion));
      if (dead.length) throw new HttpError(400, `这些引用找不到对应的材料或记忆：${dead.join("、")}。id 多半抄错了，用 search / read_source 核对后改正再提交。`);
      const { reviseFinding } = await import("../../../loops/coding/review/review-fix.ts");
      const r = await reviseFinding(ctx.app, a.run_id, a.finding_id, { ...a, detail: a.detail! });
      return `${said}已重新描述 #${r.id}「${r.title}」；原来的写法保留在网页上。`;
    },
  });

  moduleDef("coding")({
    name: "stop_code_run",
    description: "停下一次编码交办正在进行的一轮（编码或评审）和排队中的评审，不再自动续轮；工作区和已经改的代码保留，之后可以 continue_code_run 接着做、apply_code_run 应用或丢弃。本人说“先停 / 别做了 / 这轮不要了”时用。",
    write: true,
    schema: z.object({ run_id: z.string().describe("交办的任一运行 id"), reason: z.string().max(1000).optional().describe("为什么停下"),
      basis: z.string().trim().min(1).max(3000).optional().describe("跟进纠偏时必填：任务书条目、本人补充原文或本长任务运行 ID") }),
    handler: async (ctx, a) => {
      const supervisor = ctx.role === "supervisor";
      const target = supervisor ? await supervisedRound(ctx, a.run_id, a.basis) : await steerable(ctx, a.run_id);
      const { stopCodeWork } = await import("../../../loops/coding/code-steer.ts");
      const r = await stopCodeWork(ctx.app, target.id, supervisor ? [a.reason, "跟进依据：" + a.basis].filter(Boolean).join("\n") : a.reason ?? "", supervisor ? "supervisor" : "owner");
      if (supervisor && r.stopped.length) {
        const { waitForRun } = await import("../../../kernel/agent/run/runs.ts");
        await Promise.all(r.stopped.map(id => waitForRun(ctx.app, id)));
      }
      return r.stopped.length ? `已停下 ${r.stopped.join("、")}；工作区保留，不会自动续轮。` : `${r.runId} 没有在进行或排队的编码和评审，不用停。`;
    },
  });

  moduleDef("coding")({
    name: "resplit_change_points",
    description:
      "重新整理已有评审的需求拆分（网页“变更”里的变更点），不重跑整个评审：本人说“按页面重新分组”“C3 拆细一点”“把需求点重新整理一遍”时用。在原来的变更点上按要求调整，没提到的保持；评审没有拆分时就新拆一份。交办编码或分支评审都可以，传任一轮的运行 id。返回拆分运行 id，完成后在运行页“变更”里看。",
    write: true,
    schema: z.object({
      run_id: z.string().describe("交办编码或分支评审的运行 id（任一轮）"),
      request: z.string().max(20000).optional().describe("本人要怎么改，原话为主（如“按前端页面分组，每页下面再列变更点”）；不传就按需求材料重新整理一遍"),
      execution: executionSchema.optional().describe("这次拆分用哪个 AI；不传按评审里给 split 指定的，再没有按角色设置"),
    }),
    handler: async (ctx, a) => {
      const r = await getRun(ctx.app, a.run_id);
      await delegatedRun(ctx, r);
      const { requestSplit } = await import("../../../loops/coding/review/review-chain.ts");
      const userId = beneficiaryFor(ctx);
      const split = await requestSplit(ctx.app, r.id, { note: a.request, revise: true, userId, execution: await toolExecution(ctx, a.execution, userId, policyScope(ctx.app, "req-split")) });
      return `已安排${(split.input as { revise?: boolean }).revise ? "重新整理需求拆分" : "需求拆分"}，运行 ${split.id}；完成后在运行页的“变更”里看，进度用 read_run 查看。`;
    },
  });
}

type ContinueArgs = { run_id: string; task?: string; fix?: number[]; later?: number[]; wontfix?: { id: number; reason: string }[]; new_item?: boolean; item_id?: string; apply_first?: boolean; review_checks?: string[]; split?: boolean; rotate_models?: boolean; review_executions?: Record<string, Execution>; sync?: unknown };

/** continue_code_run with findings: their decisions, then the fix (review-fix.ts startFix). */
async function fixFindings(ctx: ToolContext, a: ContinueArgs, execution: Execution | undefined, reviewExecution: Execution | undefined) {
    const r = await getRun(ctx.app, a.run_id);
    const review = await roundReviewOf(ctx, a);
    await delegatedRun(ctx, r);
    const { setFindingDecision, startFix } = await import("../../../loops/coding/review/review-fix.ts");
    for (const id of a.later ?? []) await setFindingDecision(ctx.app, r.id, id, "later", "", ctx.actor);
    for (const w of a.wontfix ?? []) await setFindingDecision(ctx.app, r.id, w.id, "wontfix", w.reason, ctx.actor);
    if (!a.fix?.length && !a.task?.trim()) return `已记下：${(a.later ?? []).length} 个暂不改，${(a.wontfix ?? []).length} 个不改。没有要改的，没有开始修改。`;
    const { othersReviewOf } = await import("../../../loops/coding/code.ts");
    if (await othersReviewOf(ctx.app, await getRun(ctx.app, String(r.input.continueFrom ?? r.id)))) throw new HttpError(409, "这是对别人分支的评审，只出结论：问题告诉作者，由作者改，不在这条分支上动代码。本人明确说要自己接手改这条分支时，用 delegate_code 传 from_branch 另起一次交办。");
    const next = await startFix(ctx.app, r.id, { findingIds: a.fix ?? [], text: a.task, actor: ctx.actor, review, execution, reviewExecution, applyFirst: a.apply_first }, beneficiaryFor(ctx));
    return `已开始修改，运行 ${next.id}（${next.title}）：改 ${(a.fix ?? []).length} 个问题${a.task?.trim() ? "和补充的要求" : ""}，暂不改 ${(a.later ?? []).length} 个，不改 ${(a.wontfix ?? []).length} 个。完成后会检查、评审并通知。`;
}

/** The delegation a steering call is about, checked against the caller's spaces and owner. */
async function steerable(ctx: ToolContext, runId: string) {
  const r = await getRun(ctx.app, runId);
  await delegatedRun(ctx, r);
  if (await runUser(ctx.app, r.id) !== beneficiaryFor(ctx)) throw new HttpError(403, "只能调整本人发起的编码交办");
  return r;
}

async function supervisedRound(ctx: ToolContext, id: string, basis?: string) {
  const requested = await getRun(ctx.app, id);
  if (!["code", "review"].includes(requested.kind)) throw new HttpError(400, "请指定编码交办或评审的运行 ID");
  await checkSupervisorBasis(ctx.app, ctx.runId, id, basis);
  const target = await latestRound(ctx.app, id);
  if (target.id !== id) await checkSupervisorBasis(ctx.app, ctx.runId, target.id, basis);
  return steerable(ctx, target.id);
}

function followingRound(round: Awaited<ReturnType<typeof getRun>>) {
  return `已交给第 ${round.input.round ?? 1} 轮 ${round.id}，跟着它；不用再起一轮，不是卡住。`;
}

function revisionHandoff(made: NonNullable<Awaited<ReturnType<typeof import("../../../loops/coding/code-loop.ts").ownerNote>>>, label: string) {
  return `已记成修改项 ${label}「${made.task.title}」${made.handedTo ? `。${followingRound(made.handedTo)}` : made.next ? `，第 ${made.next.input.round ?? 1} 轮 ${made.next.id} 开始做。` : "，下一轮做。"}`;
}

/**
 * Another AI named on a path that starts no round of its own (a sync, words for the round going on, only
 * review settings): task-driven work keeps it for its rounds from now on (code-loop.ts setWorkAI). Other
 * work changes AI only when a round is started for it, so the caller hears it did not change.
 */
async function keepAI(ctx: ToolContext, runId: string, execution?: Execution, reviewExecution?: Execution): Promise<string> {
  if (!execution && !reviewExecution) return "";
  const { isTaskWork } = await import("../../../loops/coding/tasks/code-tasks.ts");
  if (await isTaskWork(ctx.app, runId)) return (await import("../../../loops/coding/code-loop.ts")).setWorkAI(ctx.app, runId, { execution, reviewExecution });
  return "这次没有换 AI：这次交办不按修改项推进，只在开新的一轮时换。要换就去掉 when=now 和 sync，带 task 和 execution 再调用一次。";
}

/** continue_code_run with when=now: the owner's words to the round in progress (code-steer.ts addCodeNote). */
async function messageRound(ctx: ToolContext, a: ContinueArgs, ai: { execution?: Execution; reviewExecution?: Execution } = {}) {
  if (!a.task?.trim()) throw new HttpError(400, "when=now 要写 task：交给编码 Agent 的话");
    const by = ctx.role === "supervisor" ? "supervisor" : beneficiaryFor(ctx);
    await steerable(ctx, a.run_id);
    const switched = await keepAI(ctx, a.run_id, ai.execution, ai.reviewExecution);
    let joinedItem: string | undefined;
    if (a.item_id) {
      const item = await itemFor(ctx, a.item_id);
      joinedItem = item;
      const w = await (await import("../../../loops/coding/tasks/code-works.ts")).codeWork(ctx.app, a.run_id);
      if (!w) throw new HttpError(400, "item_id 要和交办的编码运行一起用：run_id 写交办的任一轮");
      await (await import("../../../loops/flows/objects.ts")).joinCodeWork(ctx.app, await getItem(ctx.app, item), w.rootId);
    }
    // A task-driven delegation between rounds: a new change becomes a task (code-loop.ts); other words wait for the next round.
    const { isTaskWork, taskLabel } = await import("../../../loops/coding/tasks/code-tasks.ts");
    const taskWork = await isTaskWork(ctx.app, a.run_id);
    if (taskWork && a.new_item) {
      const made = (await (await import("../../../loops/coding/code-loop.ts")).ownerNote(ctx.app, a.run_id, a.task!, by, { asTask: true, item: joinedItem }))!;
      return `${revisionHandoff(made, taskLabel(made.task.seq))}${switched}`;
    }
    const { addCodeNote } = await import("../../../loops/coding/code-steer.ts");
    const r = await addCodeNote(ctx.app, a.run_id, a.task!, by, joinedItem);
    if ((await getRun(ctx.app, r.runId)).output.verdict === "awaiting-design") {
      const wait = (await getRun(ctx.app, r.runId)).output.designWait as { designId?: string } | undefined;
      return `${switched ? `${switched}\n` : ""}交办在等方案${wait?.designId ? ` ${wait.designId}` : ""} 确认，还没开始编码：这段补充记下了，开始编码时交给编码 Agent。是对方案的意见就用 settle_design（comment）转达，写方案的会话会改一版；本人要不等方案直接改，用 continue_code_run（不带 when）。`;
    }
    return [r.stage === "coding" || r.stage === "queued" ? followingRound(await getRun(ctx.app, r.runId))
      : r.stage === "review" ? `${r.runId} 已经写完代码、在评审中：补充记下了，按修改项推进的交办会直接交给下一个编码回合。`
      : `${r.runId} 这一轮已经结束：补充记下了，下一轮（continue_code_run）开始时交给编码 Agent。`, switched].filter(Boolean).join("\n");
}

/** continue_code_run with review settings only: how the rounds from now on are reviewed, no new round (code-steer.ts). */
async function setLaterReview(ctx: ToolContext, a: ContinueArgs, ai: { execution?: Execution; reviewExecution?: Execution } = {}) {
    await steerable(ctx, a.run_id);
    const review = await roundReviewOf(ctx, a);
    const switched = await keepAI(ctx, a.run_id, ai.execution, ai.reviewExecution);
    if (!review && switched) return switched;
    if (!review) throw new HttpError(400, "review_checks、split、rotate_models、review_executions 至少给一个（或者写 task 开下一轮）");
    const { setRoundReview } = await import("../../../loops/coding/code-steer.ts");
    const r = await setRoundReview(ctx.app, a.run_id, review);
    const what = [r.review.checks?.length ? `只做 ${r.review.checks.join("、")}` : "", r.review.split === false ? "不拆需求" : r.review.split ? "照常拆需求" : "", r.review.rotate ? "每轮换模型" : r.review.rotate === false ? "不换模型" : "", r.review.ais ? `指定了 ${Object.keys(r.review.ais).join("、")} 的 AI` : ""].filter(Boolean).join("，");
    return `已设好评审：${what}。${r.current ? `${r.runId} 这一轮还没开始评审，就按这个来` : `${r.runId} 这一轮已经在评审，从下一轮开始`}；之后的轮次沿用。${switched ? `\n${switched}` : ""}`;
}
