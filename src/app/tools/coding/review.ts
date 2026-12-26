import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { findReq, recordReqStatus } from "../../../context/items/work/requirements.ts";
import { setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { longTaskForRun } from "../../../loops/supervise/supervisor-code.ts";

export function registerCodeReviewTools() {
  moduleDef("coding")({
    name: "submit_review",
    description: "评审项提交这一轮的结论和问题清单（只在交办编码的评审里可用）。每条问题写清严重级别、文件和行、问题、建议和依据；没有问题时 findings 传空数组。提交后再用文字写结论。",
    schema: z.object({
      verdict: z.enum(["approved", "changes_requested"]).describe("approved = 通过；changes_requested = 需要修改"),
      summary: z.string().min(1).max(4000).describe("一两句话的结论，没有问题时写清查了什么"),
      findings: z.array(z.object({
        severity: z.enum(["blocker", "major", "minor", "nit"]).describe("blocker 阻断 / major 严重 / minor 一般 / nit 提示"),
        file: z.string().max(500).optional().describe("仓库内路径；几个仓库时写成 仓库空间id/路径"),
        line: z.number().int().min(1).optional(),
        startLine: z.number().int().min(1).optional().describe("多行问题的起始行，line 填结束行"),
        side: z.enum(["LEFT", "RIGHT"]).optional().describe("删除侧填 LEFT，默认用改动后的 RIGHT"),
        title: z.string().min(1).max(200),
        detail: z.string().max(4000).optional().describe("Markdown：现在的实现、源实现（迁移时）、触发条件、问题，各点后面直接带引用 [说明](路径:起-止)、[说明](src:<材料id>#L起-L止)（任务里的“每条问题怎么写”）"),
        suggestion: z.string().max(4000).optional(),
        evidence: z.array(z.string().max(300)).max(20).optional().describe("正文里没引用到的补充依据：src:<材料id>#L起-L止、mem:<id>，或 文件:行"),
        confidence: z.enum(["high", "medium", "low"]).optional(),
        decision: z.string().max(12).optional().describe("任务里有“方案”一节时：这条问题属于哪个决定（D1…）；对不上任何决定和需求点的（方案之外的改动）不填"),
      })).max(100),
      change_points: z.array(z.object({
        id: z.string().max(12).describe("编号：C1、C2…"),
        parent: z.string().max(12).optional().describe("上一级变更点的编号：需求大时先按页面或模块分组，再在下面拆；平铺就不填"),
        title: z.string().max(200).describe("一句话：这个变更点要做成什么"),
        status: z.enum(["done", "partial", "missing", "extra"]).describe("done 已实现 / partial 部分实现 / missing 没实现 / extra 需求外的改动"),
        requirement: z.string().max(2000).optional().describe("需求怎么说（带 src: 引用）"),
        implementation: z.string().max(2000).optional().describe("代码怎么做、为什么这么写"),
        refs: z.array(z.string().max(300)).max(20).optional().describe("依据：src:<材料id>#L起-L止、mem:<id>"),
        locations: z.array(z.object({ file: z.string().max(500).describe("仓库内路径；几个仓库时写成 仓库空间id/路径"), start: z.number().int().min(1).optional(), end: z.number().int().min(1).optional() })).max(30).optional().describe("实现它的代码位置（改动后的行号）；找不到精确行就只写文件"),
      })).max(100).optional().describe("不用填：变更点由和评审同时进行的需求拆分提交（submit_change_points）。只为兼容旧的自定义评审说明保留"),
      prior: z.array(z.object({
        id: z.number().int().describe("任务“旧问题”里的编号（#后面的数字）"),
        status: z.enum(["fixed", "still", "moot"]).describe("fixed 已经改对了 / still 还在 / moot 代码改了方向或作者的理由成立，这条不再适用"),
        note: z.string().max(2000).optional().describe("still：现在的情况；moot：为什么不再适用；fixed：怎么改的（可不写）"),
      })).max(200).optional().describe("只在复审时填：对任务里列出的旧问题逐条给结论；不是你这一项管的不填"),
      run_id: z.string().optional().describe("只在设备的外部 Agent 评审时填：review_branch 返回的运行 id"),
      check: z.string().optional().describe("这条结论属于哪个评审项（任务里“你负责的评审项”或 review_task 列出的名字）。一个会话负责几项、或者设备的外部 Agent 评审时填；只负责一项时不用填"),
    }),
    handler: async (ctx, a) => {
      const chain = await import("../../../loops/coding/review/review-chain.ts");
      if (ctx.peer && (!a.run_id || !a.check)) throw new HttpError(400, "设备的外部 Agent 提交评审要带 run_id 和 check");
      const several = ctx.peer ? undefined : ctx.checks;
      if (several && !(a.check && several.includes(a.check))) throw new HttpError(400, `这个会话负责 ${several.length} 个评审项，提交时用 check 写明是哪一项：${several.join("、")}`);
      const check = ctx.peer || several ? a.check : (ctx.check ?? ctx.spec ?? ctx.role);
      const r = ctx.peer ? await chain.acceptPeerSubmission(ctx.app, a.run_id!, ctx.peer.caller, a.check, ctx.model) : await chain.codeRunOf(ctx.app, ctx.runId);
      const plan = (r?.output as { reviewPlan?: import("../../../loops/coding/review/review.ts").ReviewPlan } | undefined)?.reviewPlan;
      if (!r || !check || !(plan?.checks.includes(check) || plan?.looks?.includes(check))) throw new HttpError(400, "submit_review 只能在交办编码的评审项里使用");
      const { changePointSchema, findingSchema, recordReview } = await import("../../../loops/coding/review/review.ts");
      const findings = a.findings.map((f) => findingSchema.parse(f));
      const named = [...new Set(findings.map((f) => f.decision).filter((x): x is string => !!x))];
      if (named.length) {
        const { workRootOf } = await import("../../../loops/coding/tasks/code-tasks.ts");
        const d = await (await import("../../../loops/designs/store.ts")).designForWork(ctx.app, await workRootOf(ctx.app, r.id));
        const bad = named.filter((id) => !d?.body.decisions.some((x) => x.id === id));
        if (bad.length) throw new HttpError(400, d ? `方案 ${d.id} 没有决定 ${bad.join("、")}；有的是 ${d.body.decisions.map((x) => x.id).join("、")}` : "这次评审没有方案，decision 不用填");
      }
      const changePoints = (a.change_points ?? []).map((c) => changePointSchema.parse(c));
      const { deadRefs, inlineRefs, pointTreeProblem } = await import("../../../loops/coding/review/review.ts");
      const badTree = pointTreeProblem(changePoints);
      if (badTree) throw new HttpError(400, `变更点的层级不对：${badTree}。改正后再提交。`);
      // Links written in the text count too: a PRD cited in a finding's body is what the owner clicks.
      const dead = await deadRefs(ctx.app, [
        ...findings.flatMap((f) => [...f.evidence, ...inlineRefs(f.title, f.detail, f.suggestion)]),
        ...changePoints.flatMap((c) => [...c.refs, ...inlineRefs(c.requirement, c.implementation)]),
      ]);
      if (dead.length) throw new HttpError(400, `这些引用找不到对应的材料或记忆：${dead.join("、")}。id 多半抄错了，用 search / read_source 核对后改正再提交（找不到就去掉这条依据）。`);
      // A re-review's verdicts on the earlier findings first: a wrong number refuses the whole submission.
      const priorN = a.prior?.length ? await (await import("../../../loops/coding/review/rereview.ts")).recordPrior(ctx.app, r.id, a.prior) : 0;
      await recordReview(ctx.app, { codeRunId: r.id, round: (r.input as { round?: number }).round ?? 1, check, verdict: a.verdict, summary: a.summary, findings, changePoints, ai: { profile: ctx.agentProfile, model: ctx.model ?? undefined, effort: ctx.effort ?? undefined } });
      const what = `已记录${ctx.peer || several ? `「${check}」的` : ""}评审结论（${a.verdict === "approved" ? "通过" : "需要修改"}，${findings.length} 条问题${changePoints.length ? `，${changePoints.length} 个变更点` : ""}${priorN ? `，${priorN} 条旧问题的结论` : ""}）。`;
      return ctx.peer ? `${what}${await chain.peerSubmitted(ctx.app, r.id)}` : several ? `${what}这个会话负责 ${several.join("、")}：没交的接着交，都交齐了再用文字写总的结论。` : `${what}接着用文字写结论。`;
    },
  });

  moduleDef("coding")({
    name: "submit_change_points",
    description: "提交需求拆分（只在交办编码 / 分支评审的评审会话里可用）。分支评审对照方案时：传 decisions，把这条分支改到的文件归到方案的各个决定上（不改方案正文，归不上的文件自动算方案之外）。其他时候传 change_points：需求拆成的变更点和各自的实现位置，网页“变更”视图按它把需求和代码对上。再次提交覆盖这一轮之前的。",
    schema: z.object({
      decisions: z.array(z.object({
        decision: z.string().max(12).describe("决定 id（D1…）"),
        files: z.array(z.string().min(1).max(500)).max(200).describe("归到这个决定的文件：这次 diff 里的路径（几个仓库时写成 仓库空间id/路径）"),
      })).max(60).optional().describe("对照方案的分支评审：每个决定落在哪些文件"),
      change_points: z.array(z.object({
        id: z.string().max(12).describe("编号：C1、C2…；分组节点也可以用 M1、P1"),
        parent: z.string().max(12).optional().describe("上一级变更点的编号：需求涉及几个页面或模块时，先建页面 / 模块节点，再把变更点挂在下面，最多 4 层；平铺就不填"),
        title: z.string().max(200),
        status: z.enum(["done", "partial", "missing", "extra"]).describe("分组节点按下面各项汇总：全部已实现写 done，有没做完的写 partial"),
        requirement: z.string().max(2000).optional().describe("需求怎么说（带 src: 引用）"),
        implementation: z.string().max(2000).optional().describe("代码怎么做、为什么这么写"),
        refs: z.array(z.string().max(300)).max(20).optional(),
        locations: z.array(z.object({ file: z.string().max(500), start: z.number().int().min(1).optional(), end: z.number().int().min(1).optional() })).max(30).optional(),
        req: z.string().max(40).optional().describe("事项有需求点时：这个变更点对应的需求点 id（q…）。每个需求点都要有一个变更点；需求外的改动不填"),
      })).min(1).max(100).optional(),
      run_id: z.string().optional().describe("只在设备的外部 Agent 评审时填：review_branch 返回的运行 id"),
    }),
    handler: async (ctx, a) => {
      const { acceptPeerSubmission, codeRunOf } = await import("../../../loops/coding/review/review-chain.ts");
      if (ctx.peer && !a.run_id) throw new HttpError(400, "设备的外部 Agent 提交需求拆分要带 run_id");
      const r = ctx.peer ? await acceptPeerSubmission(ctx.app, a.run_id!, ctx.peer.caller, undefined, ctx.model) : await codeRunOf(ctx.app, ctx.runId);
      if (!r) throw new HttpError(400, "submit_change_points 只能在交办编码或分支评审的评审里使用");
      if (a.decisions) {
        const { attributeBranch } = await import("../../../loops/designs/changes.ts");
        return attributeBranch(ctx.app, r, a.decisions);
      }
      if (!a.change_points?.length) throw new HttpError(400, "传 change_points（需求拆分），或对照方案时传 decisions");
      const { changePointSchema, deadRefs, pointTreeProblem } = await import("../../../loops/coding/review/review.ts");
      const points = a.change_points.map((c) => changePointSchema.parse(c));
      const bad = pointTreeProblem(points);
      if (bad) throw new HttpError(400, `变更点的层级不对：${bad}。改正后再提交。`);
      const { inlineRefs } = await import("../../../loops/coding/review/review.ts");
      const dead = await deadRefs(ctx.app, points.flatMap((c) => [...c.refs, ...inlineRefs(c.requirement, c.implementation)]));
      if (dead.length) throw new HttpError(400, `这些引用找不到对应的材料或记忆：${dead.join("、")}。id 多半抄错了，用 search / read_source 核对后改正再提交（找不到就去掉）。`);
      const unknown = (await seqFilter(points, async (p) => p.req && !await findReq(ctx.app, p.req))).map((p) => p.req);
      if (unknown.length) throw new HttpError(400, `这些需求点 id 不存在：${unknown.join("、")}；照任务里“需求点”一节的 id 抄`);
      const round = (r.input as { round?: number }).round ?? 1;
      await setRunOutput(ctx.app, r.id, { changePoints: { round, points, at: new Date().toISOString() } });
      await recordReqStatus(ctx.app, r.id, round, points);
      const mapped = points.filter((p) => p.req).length;
      return `已记录 ${points.length} 个变更点${mapped ? `，其中 ${mapped} 个对上了需求点` : ""}。`;
    },
  });

  moduleDef("coding")({
    name: "rule_review",
    description: "评审负责人提交这一轮的裁决：每条问题接受 / 驳回 / 合并（合到这一轮的另一条，或按修改项推进时合到已有的修改项）/ 以后再做（按修改项推进时：问题成立，但和这次的需求与实际用法关系不大），结论（approve 通过 / revise 再改一轮 / escalate 交给本人），修改单和下一轮要重新评审的评审项。只在交办编码的评审负责人运行里可用。",
    schema: z.object({
      rulings: z.array(z.object({
        id: z.number().int().describe("问题编号（任务里列出的 #编号）"),
        decision: z.enum(["accept", "reject", "merge", "defer"]).describe("defer：只在按修改项推进的交办里用，记成“以后再做”，不挡这次交付，同一分支下一次交办会接上；note 写为什么现在不做"),
        into: z.number().int().optional().describe("merge 时合并到的那条问题编号"),
        task: z.union([z.string(), z.number()]).optional().describe("按修改项推进的交办里，merge 到已有的修改项时填它的编号（如 T5），这时不填 into"),
        note: z.string().max(1000).optional().describe("理由；驳回必须写。问题引用了仓库约定 lesson:<id> 时，不能因为是写法小事就驳回或推后：真没违反、或约定在这里不适用，把这个编号和理由一起写上"),
        owner: z.object({ question: z.string().min(1).max(1000), options: z.array(z.string().min(1).max(40)).min(1).max(4) }).optional().describe("只在按修改项推进的交办里用：接受的问题要本人决定时，给本人的问题和两三个选项"),
        goal: z.string().trim().min(1).max(2000).optional().describe("长任务中，此问题对应的目标或完成条件原文；跟进原项时默认继承"),
        follows: z.union([z.string(), z.number()]).optional().describe("按修改项推进的交办里，accept / defer 的问题是某个已完成修改项没改好或改出来的新问题时，填那一项（如 T5）"),
      })).max(300),
      verdict: z.enum(["approve", "revise", "escalate"]),
      summary: z.string().min(1).max(2000).describe("这一轮的结论，原样显示在给本人的卡片上：第一行一句话说结果（能不能合、还要不要再改，卡住的问题有几个）；最要紧的要点另起行，每行以“- ”开头、只写一句，最多 4 条；不写问题编号、代码和完整文件路径；提到合并请求、工单时，材料里有链接就写成 Markdown 链接"),
      change_request: z.string().max(12000).optional().describe("revise 时交给编码 Agent 的修改单：只列接受的问题，写清位置、问题、怎么改"),
      rerun: z.array(z.string()).optional().describe("revise 时下一轮需要重新评审的评审项名"),
      escalation: z.object({ summary: z.string().min(1).max(4000), options: z.array(z.string().min(1).max(40)).min(1).max(4) }).optional().describe("escalate 时：分歧点、各方依据、建议，以及给本人选的做法"),
      decisions: z.array(z.object({
        id: z.string().max(12).describe("决定 id（D1…）"),
        done: z.enum(["yes", "partly", "no"]).describe("代码做了没有：yes 做了 / partly 部分 / no 没做"),
        deviation: z.string().max(2000).optional().describe("实际做法和方案不一样的地方；一样就不填"),
        concerns: z.array(z.object({ id: z.string().max(12).describe("意见 id（C…）"), state: z.enum(["open", "resolved", "dropped"]), note: z.string().max(1000).optional() })).max(30).optional()
          .describe("方案评估时的意见现在是否还成立：resolved 代码解决了 / dropped 不再成立 / open 仍然存在"),
      })).max(60).optional().describe("任务里有“方案”一节时：逐个决定写代码做了没有、和方案的偏差、评估时的意见现在的状态"),
    }),
    handler: async (ctx, a) => {
      const { codeRunOf } = await import("../../../loops/coding/review/review-chain.ts");
      const r = await codeRunOf(ctx.app, ctx.runId);
      const plan = (r?.output as { reviewPlan?: import("../../../loops/coding/review/review.ts").ReviewPlan } | undefined)?.reviewPlan;
      if (!r || ctx.role !== "review-lead" || !plan) throw new HttpError(400, "rule_review 只能在交办编码的评审负责人运行里使用");
      // Checked before anything is recorded: the decisions and concerns it names are the design's.
      let design: import("../../../loops/designs/store.ts").Design | null = null;
      if (a.decisions?.length) {
        const { workRootOf } = await import("../../../loops/coding/tasks/code-tasks.ts");
        design = await (await import("../../../loops/designs/store.ts")).designForWork(ctx.app, await workRootOf(ctx.app, r.id));
        // Nothing to hold them against: left out, the rulings stand.
        if (design?.origin === "derived") design = null;
        const ids = new Set(design?.body.decisions.map((x) => x.id));
        const concerns = new Set([...(design?.body.concerns ?? []), ...(design?.body.decisions ?? []).flatMap((x) => x.concerns ?? [])].map((c) => c.id));
        const bad = design ? a.decisions.filter((x) => !ids.has(x.id)).map((x) => x.id) : [];
        const badC = design ? a.decisions.flatMap((x) => (x.concerns ?? []).filter((c) => !concerns.has(c.id)).map((c) => c.id)) : [];
        if (design && (bad.length || badC.length)) throw new HttpError(400, `方案 ${design.id} 没有${bad.length ? `决定 ${bad.join("、")}` : ""}${bad.length && badC.length ? "，也没有" : ""}${badC.length ? `意见 ${badC.join("、")}` : ""}`);
      }
      const round = (r.input as { round?: number }).round ?? 1;
      const { applyRulings, reviewChecks } = await import("../../../loops/coding/review/review.ts");
      const { requireLessonReason } = await import("../../../loops/coding/code-lessons.ts");
      for (const x of a.rulings) if (x.decision === "reject" && !x.note?.trim()) throw new HttpError(400, `驳回问题 ${x.id} 要写理由`);
      const { isTaskWork } = await import("../../../loops/coding/tasks/code-tasks.ts");
      const tasks = await isTaskWork(ctx.app, r.id);
      if (a.verdict === "revise" && !tasks && !a.change_request?.trim()) throw new HttpError(400, "revise 需要写修改单 change_request");
      for (const x of a.rulings) if (x.owner && x.decision !== "accept") throw new HttpError(400, `问题 ${x.id}：只有接受的问题才交给本人决定`);
      for (const x of a.rulings) if (x.decision === "defer" && !x.note?.trim()) throw new HttpError(400, `问题 ${x.id}：以后再做要写为什么现在不做`);
      for (const x of a.rulings.filter((x) => x.decision === "reject" || x.decision === "defer"))
        // What was merged into it goes with it.
        await requireLessonReason(ctx.app, `问题 ${x.id} `, [x.id, ...a.rulings.filter((m) => m.decision === "merge" && m.into === x.id).map((m) => m.id)], x.note ?? "");
      if (!tasks && a.rulings.some((x) => x.decision === "defer" || x.follows !== undefined)) throw new HttpError(400, "defer 和 follows 只在按修改项推进的交办里用");
      if (a.verdict === "escalate" && !a.escalation) throw new HttpError(400, "escalate 需要写 escalation");
      const known = new Set(reviewChecks(ctx.app).map((c) => c.name));
      const unknown = (a.rerun ?? []).filter((c) => !known.has(c));
      if (unknown.length) throw new HttpError(400, `没有评审项 ${unknown.join("、")}`);
      // A finding that restates a task the work already has joins that task (checked before any ruling is recorded).
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      const rootId = tasks ? await t.workRootOf(ctx.app, r.id) : null;
      const goals: Record<string, string> = {};
      const supervised = rootId && await longTaskForRun(ctx.app, rootId);
      for (const x of a.rulings) if (x.goal) {
        if (!supervised || (x.goal !== supervised.goal && !supervised.brief.doneWhen.includes(x.goal))) throw new HttpError(400, "goal 要对应本长任务的目标或完成条件原文");
        goals[x.id] = x.goal;
      }
      const follows: Record<string, number> = {};
      for (const x of a.rulings) {
        if (x.follows === undefined) continue;
        if (x.decision !== "accept" && x.decision !== "defer") throw new HttpError(400, `问题 ${x.id}：follows 只用于 accept 或 defer`);
        const seq = t.parseTaskRef(x.follows);
        await t.getTask(ctx.app, rootId!, seq);
        follows[String(x.id)] = seq;
      }
      const rulings = await seqMap(a.rulings, async ({ follows: _, goal: _goal, ...x }) => {
        if (x.task === undefined) return { ...x, task: undefined };
        if (!rootId) throw new HttpError(400, `问题 ${x.id}：只有按修改项推进的交办才能合并到修改项`);
        if (x.decision !== "merge") throw new HttpError(400, `问题 ${x.id}：填了 task 就要用 merge`);
        const seq = t.parseTaskRef(x.task);
        const task = await t.getTask(ctx.app, rootId, seq);
        if (!t.JOINABLE.includes(task.state)) throw new HttpError(400, `问题 ${x.id}：${t.taskLabel(seq)} 现在是“${t.TASK_STATE_LABEL[task.state]}”，不能再并进去；问题还在就 accept 为新的一项，在 note 里写是哪一项没改好`);
        return { ...x, task: seq };
      });
      await applyRulings(ctx.app, r.id, round, rulings);
      for (const x of rulings) if (x.task) await t.joinTask(ctx.app, rootId!, x.id, x.task);
      const owner = Object.fromEntries(a.rulings.filter((x) => x.owner).map((x) => [String(x.id), x.owner!]));
      await setRunOutput(ctx.app, r.id, { reviewLeadDraft: { round, verdict: a.verdict, summary: a.summary, changeRequest: a.change_request ?? "", rerun: a.rerun ?? [], escalation: a.escalation, ...(Object.keys(owner).length ? { owner } : {}), ...(Object.keys(follows).length ? { follows } : {}), ...(Object.keys(goals).length ? { goals } : {}) } });
      if (design && a.decisions?.length) {
        const ds = await import("../../../loops/designs/store.ts");
        for (const x of a.decisions) {
          await ds.setDecisionAfter(ctx.app, design.id, x.id, { done: x.done, deviation: x.deviation, by: "review-lead" });
          for (const c of x.concerns ?? []) await ds.setConcernState(ctx.app, design.id, c.id, { state: c.state, note: c.note, by: "review-lead" });
        }
      }
      return `已记录第 ${round} 轮裁决（${a.verdict}，${a.rulings.length} 条）${a.decisions?.length && design ? `，方案 ${design.id} 的 ${a.decisions.length} 个决定` : ""}。${a.decisions?.length && !design ? "这次评审没有对照方案，decisions 没有记。" : ""}`;
    },
  });
}
