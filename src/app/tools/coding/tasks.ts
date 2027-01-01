import { seqMap } from "../../../core/seq.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { tx, one } from "../../../core/db.ts";
import { longTaskForRun, checkSupervisorBasis } from "../../../loops/supervise/supervisor-code.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { taskRound } from "../../../loops/coding/tools/tasks.ts";
import { assertBranchSyncIdle, abortBranchSyncForBlock } from "../../../loops/coding/branch/code-round-sync.ts";
import { codeSpace, space } from "../../../kernel/tools/scope.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { git } from "../../../core/git.ts";
import { artifactRoots } from "../../../kernel/tools/files.ts";
import { checkBrief } from "../../../loops/supervise/brief.ts";
import { ownerAskedThisTurn } from "../../../kernel/tools/turn.ts";

export function registerTaskPlanTools() {
  moduleDef("coding")({
    name: "plan_tasks",
    description: "编码 Agent 拆分修改项，交给当前编码会话；写预计路径供独立分组，回合还有待做项时直接接着做。",
    schema: z.object({
      tasks: z.array(z.object({
        goal: z.string().trim().min(1).max(2000).optional().describe("长任务书的目标或完成条件原文，省略时沿用交办目标"),
        deadline: z.string().datetime({ offset: true }).optional().describe("任务书或助手给本项指定的时限"),
        title: z.string().min(1).max(200).describe("一句话：这一项要做成什么"),
        done_when: z.string().max(2000).optional().describe("完成标准：怎样算做完（可核对）。只写在仓库和工作区里能做到、能验证的；把结果挂回事项、写工作文件、通知本人这些由发起的助手做，不拆成修改项"),
        files: z.array(z.string().max(500)).max(30).optional().describe("预计改的文件"),
        decision: z.string().max(12).optional().describe("交办照方案实现时：这一项属于方案的哪个决定（D1…）；不属于任何决定的不填"),
      })).min(1).max(60),
      rounds: z.number().int().min(1).max(50).optional().describe("估计自动推进几轮能做完（含评审后的修改）；本人给了预算时不用填"),
    }),
    handler: async (ctx, a) => {
      const { run: r, rootId, helper } = await taskRound(ctx, "plan_tasks");
      if (helper) throw new HttpError(400, "编码助手只做分给它的项；要加修改项告诉编码负责人（在说明里写）");
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      const named = a.tasks.filter((x) => x.decision);
      if (named.length) {
        const { goesBy } = await import("../../../loops/designs/work.ts");
        const d = await goesBy(ctx.app, rootId);
        if (!d) throw new HttpError(400, "这次交办没有照方案实现，decision 不用填");
        const bad = [...new Set(named.map((x) => x.decision!).filter((id) => !d.body.decisions.some((y) => y.id === id)))];
        if (bad.length) throw new HttpError(400, `方案 ${d.id} 没有决定 ${bad.join("、")}；有的是 ${d.body.decisions.map((y) => y.id).join("、")}`);
      }
      const { followCodePlan } = await import("../../../loops/coding/code-auto-follow.ts");
      const { made, taken, w } = await tx(ctx.app.db, async () => {
        const supervised = await followCodePlan(ctx.app, rootId, a.tasks.length, a.rounds) ?? await longTaskForRun(ctx.app, rootId);
        const inheritedGoal = (await getRun(ctx.app, rootId)).input.goal as string | undefined;
        if (supervised && a.tasks.some(x => x.goal && x.goal !== supervised.goal && !supervised.brief.doneWhen.includes(x.goal)))
          throw new HttpError(400, "修改项的 goal 要对应任务书的目标或完成条件原文");
        const made = await seqMap(a.tasks, (x) => t.addTask(ctx.app, rootId, { title: x.title, doneWhen: x.done_when ?? "", kind: "build", origin: { ...(supervised ? { goal: x.goal ?? inheritedGoal ?? supervised.goal, deadline: x.deadline } : {}), ...(x.files?.length ? { files: x.files } : {}), ...(x.decision ? { decision: x.decision } : {}) } }, "coder"));
        const taken = await seqMap(made, task => t.updateTask(ctx.app, rootId, task.seq, { state: "coding", coderRun: r.id }));
        const w = a.rounds ? await t.estimateBudget(ctx.app, rootId, a.rounds) : await t.workState(ctx.app, rootId);
        return { made, taken, w };
      });
      const groups = await (await import("../../../loops/coding/code-helpers.ts")).parallelTaskHint(ctx.app, r.id, taken);
      return `已建 ${made.map((x) => `${t.taskLabel(x.seq)} ${x.title}`).join("；")}。预算：最多连续自动推进 ${w.budget} 个回合${w.budgetBy === "owner" ? "（本人给的）" : ""}。每项单独提交带 Omem-Task 行，做完用 finish_task。${groups ? `\n\n${groups}` : ""}`;
    },
  });

  moduleDef("coding")({
    name: "finish_task",
    description: "编码 Agent 交单项结果（task、summary），或用 checkpoint 把本轮已完成、分别验证的一批交给本人确认推送。本轮继续，不自行推送。",
    schema: z.object({
      task: z.union([z.string(), z.number()]).optional().describe("修改项编号，如 T3；先单独提交，提交末尾加 Omem-Task: T3，不能提交则由宿主提交这一项"),
      summary: z.string().trim().min(1).max(4000).optional().describe("做了什么、改了哪些文件、怎么验证的（命令和结果）"),
      validation: z.string().trim().min(1).max(2000).optional().describe("本项相关测试：实际命令、结果；没跑的写原因，不跑全量"),
      checkpoint: z.array(z.object({ task: z.union([z.string(), z.number()]), validation: z.string().trim().min(1).max(1500).describe("实际运行并通过的单项验证命令及结果") })).min(1).max(20).optional().describe("本人要先验或长轮主动交付：只传 checkpoint，选已经 finish_task 的一批连续提交"),
      reasons: z.array(z.string().trim().min(1).max(500)).max(3).optional().describe("任务里说开着代码导读时：从代码看不出来的选择，为什么这么写、没选什么，一条一件；看代码就知道的不写"),
      deviation: z.string().max(2000).optional().describe("照方案实现时：实际做法和方案不一样的地方和原因；一样就不填"),
      simpler: z.string().max(2000).optional().describe("照方案实现时：做完以后看，有没有更简单或可以统一的做法没做"),
    }),
    handler: async (ctx, a) => {
      const { rootId, actor, worktrees, helper } = await taskRound(ctx, "finish_task");
      await assertBranchSyncIdle(ctx.app, actor);
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      if (a.checkpoint) {
        if (helper || a.task !== undefined || a.summary || a.validation || a.reasons || a.deviation || a.simpler) throw new HttpError(400, "中途检查点由主编码提交，只传 checkpoint");
        const { offerCheckpoint } = await import("../../../loops/coding/code-delivery.ts");
        const offer = await offerCheckpoint(ctx.app, actor, rootId, a.checkpoint.map(proof => ({ ...proof, task: t.parseTaskRef(proof.task) })), space => codeSpace(ctx, space));
        return `检查点 ${offer.seq} 已交给本人确认（${offer.ask.id}），没有推送；本轮继续，不用等本人。`;
      }
      if (a.task === undefined || !a.summary) throw new HttpError(400, "交单项结果要传 task 和 summary");
      const seq = t.parseTaskRef(a.task);
      const task = await t.getTask(ctx.app, rootId, seq);
      if (task.coderRun !== actor || task.state !== "coding") throw new HttpError(400, `${t.taskLabel(seq)} 不是你这一轮在做的项（现在：${t.TASK_STATE_LABEL[task.state]}）`);
      const { worktreesOf } = await import("../../../loops/coding/code.ts");
      const { identity } = await import("../../../loops/coding/branch/code-branch.ts");
      const committed = await t.commitTask(ctx.app, actor, rootId, seq, worktrees ?? await worktreesOf(ctx.app, rootId), identity);
      if (!helper) await t.attributeCommits(ctx.app, rootId, await worktreesOf(ctx.app, rootId), seq);
      const checks = [];
      for (const check of extensions("finishChecks")) {
        const result = await check(ctx.app, { rootId, runId: actor, seq, worktrees: worktrees ?? await worktreesOf(ctx.app, rootId), userId: ctx.userId });
        if (result.hold) throw new HttpError(409, result.text);
        checks.push(result);
      }
      // Screenshots and reports it left in OMEM_ARTIFACTS while doing it are this task's.
      const art = await import("../../../kernel/agent/run/artifacts.ts");
      const taken = await art.collectInbox(ctx.app, actor, { task: seq, source: "agent", by: "coder", keep: true });
      await t.updateTask(ctx.app, rootId, seq, { state: task.verifier ? "verify" : "done" }, { by: "coder", kind: "coder", text: `${a.summary}${a.validation ? `\n验证：${a.validation}` : ""}` });
      const recorded = a.reasons?.length && await (await import("../../../loops/coding/tour/mode.ts")).tourMode(ctx.app, await getRun(ctx.app, rootId)) !== "off" ? a.reasons : [];
      for (const text of recorded) await t.updateTask(ctx.app, rootId, seq, {}, { by: "coder", kind: "reason", text });
      for (const result of checks) if (result.note) await t.updateTask(ctx.app, rootId, seq, {}, { by: "host", kind: "host", text: result.note });
      // The round's own tasks are verified as they are finished, while it codes on (code-overlap.ts).
      const started = !helper && task.verifier ? await (await import("../../../loops/coding/branch/code-overlap.ts")).taskFinished(ctx.app, actor, seq) : false;
      const left = (await t.listTasks(ctx.app, rootId)).filter((x) => x.coderRun === actor && x.state === "coding");
      // What departed from the design, or could be simpler, goes onto the decision the task is under.
      let after = "";
      if (a.deviation?.trim() || a.simpler?.trim()) {
        const { goesBy } = await import("../../../loops/designs/work.ts");
        const d = await goesBy(ctx.app, rootId);
        if (d && task.origin.decision && d.body.decisions.some((x) => x.id === task.origin.decision)) {
          await (await import("../../../loops/designs/store.ts")).setDecisionAfter(ctx.app, d.id, task.origin.decision, { deviation: a.deviation, simpler: a.simpler, by: "coder", label: t.taskLabel(seq), append: true });
          after = `；${a.deviation?.trim() ? "偏差" : ""}${a.deviation?.trim() && a.simpler?.trim() ? "和" : ""}${a.simpler?.trim() ? "更简单的做法" : ""}记在 ${task.origin.decision} 上`;
        } else after = "；这一项没有挂在方案的决定上，偏差只留在这一项的说明里";
        await t.updateTask(ctx.app, rootId, seq, {}, { by: "coder", kind: "coder", text: [a.deviation?.trim() ? `偏差：${a.deviation.trim()}` : "", a.simpler?.trim() ? `更简单的做法：${a.simpler.trim()}` : ""].filter(Boolean).join("\n") });
      }
      const delivery = !helper ? await (await import("../../../loops/coding/code-delivery.ts")).partialDeliveryHint(ctx.app, await getRun(ctx.app, actor), rootId) : "";
      return `已记下 ${t.taskLabel(seq)}${after}${checks.flatMap((result) => result.reply ? [`；${result.reply}`] : []).join("")}${committed.length ? "，工作区里没提交的改动已作为这一项提交" : ""}${taken.made.length || taken.skipped.length ? `；${art.takenText(taken)}` : ""}${task.verifier ? `，交给 ${task.verifier} 验证${started ? "（已经开始，你接着做别的项；没改好会在这一轮告诉你）" : ""}` : ""}。${left.length ? `这一轮还有：${left.map((x) => t.taskLabel(x.seq)).join("、")}` : "这一轮的项都做完了，写最后的说明。"}${delivery}`;
    },
  });
}

export function registerReportTestsTool() {
  moduleDef("coding")({
    name: "report_tests",
    description:
      "交这一轮跑过的测试结果：每个用例对应哪个需求点或测试点（req，任务里“需求点”一节或 req_read 的 id）、结果、怎么跑的，可带截图、录屏、报告的路径。需求页上每个点显示最近的结果和产物，评审和下一轮拿得到。怎么跑测试、从哪里读结果按这个项目的技能或空间说明；跑一批交一次，重跑后再交一次（按时间取最新）。同一个测试只保留最近 3 次结果的产物。",
    schema: z.object({
      tests: z.array(z.object({
        req: z.string().max(40).optional().describe("对应的需求点或测试点 id（q…）；需求外的测试不填"),
        name: z.string().min(1).max(300).describe("用例名，和测试代码里的一致"),
        file: z.string().max(500).optional().describe("测试文件（仓库里的相对路径）"),
        status: z.enum(["passed", "failed", "skipped"]),
        mode: z.string().max(100).optional().describe("怎么跑的：如 单元、组件（jsdom）、浏览器、真机、人工"),
        note: z.string().max(1000).optional().describe("失败时：哪一步、期望什么、实际什么；人工验证写做了什么"),
        artifacts: z.array(z.string().min(1).max(1000)).max(10).optional().describe("这个用例的截图、录屏、报告：工作区里的路径或 $OMEM_ARTIFACTS 下的文件"),
      })).min(1).max(200),
      commit: z.string().max(64).optional().describe("测试跑在哪个提交；不填时宿主按工作区当前的提交记（只有一个仓库时）"),
      run_id: z.string().optional().describe("只在设备的外部 Agent 编码时填：delegate_code 返回的运行 id"),
      item: z.string().optional().describe("流程里一次验证几件事项时必填：这批结果属于哪件（事项 id），每件分开交"),
    }),
    handler: async (ctx, a) => {
      const art = await import("../../../kernel/agent/run/artifacts.ts");
      const rt = await import("../../../context/items/work/req-tests.ts");
      let runId: string;
      let roots: string[];
      let dirs: string[];
      let by: string;
      if (ctx.peer) {
        if (!a.run_id) throw new HttpError(400, "设备的外部 Agent 交测试结果要带 run_id");
        const { peerHandIn } = await import("../../../loops/coding/peer-code.ts");
        const { workDirOf } = await import("../../../loops/coding/branch/workspaces.ts");
        const h = await peerHandIn(ctx.app, a.run_id, ctx.peer.caller);
        runId = h.round;
        roots = h.roots;
        dirs = h.worktrees.map((w) => workDirOf(w as import("../../../loops/coding/branch/worktree-index.ts").WorktreeRef));
        by = `peer:${ctx.peer.caller}`;
      } else {
        if (!ctx.runId) throw new HttpError(400, "report_tests 只能在运行里用");
        runId = ctx.runId;
        roots = await artifactRoots(ctx);
        dirs = roots.slice(1);
        by = (ctx.via === "cloud-http" ? "cloud:" : "") + (ctx.role ?? ctx.spec ?? "agent");
      }
      const me = await getRun(ctx.app, runId);
      const { stageItemsOf } = await import("../../../loops/flows/engine.ts");
      const listed = me.kind === "flow-stage" ? stageItemsOf(me.input) : [];
      if (listed.length > 1 && !a.item) throw new HttpError(400, `这次一起验证几件事项（${listed.join("、")}）：report_tests 带 item，按事项分开交`);
      if (a.item && !listed.includes(a.item)) throw new HttpError(400, `这次运行不验证事项 ${a.item}${listed.length ? `：只能是 ${listed.join("、")}` : ""}`);
      const itemId = a.item ?? (listed.length === 1 ? listed[0] : null);
      const unknown: string[] = [];
      for (const t of a.tests) {
        if (!t.req) continue;
        const n = await one<{ space_id: string }>(ctx.app.db, "select space_id from req_nodes where id = ?", t.req);
        if (!n) unknown.push(t.req);
        else await space(ctx, n.space_id);
      }
      if (unknown.length) throw new HttpError(400, `这些需求点 id 不存在：${[...new Set(unknown)].join("、")}；照任务里“需求点”一节或 req_read 的 id 抄，需求外的测试不填 req`);
      const skipped: string[] = [];
      const tests = [];
      for (const t of a.tests) {
        const made = [];
        for (const path of t.artifacts ?? []) {
          try {
            const r = await art.attachPath(ctx.app, runId, path, roots, { caption: `${t.status === "passed" ? "" : `${rt.TEST_STATUS_LABEL[t.status]} · `}${t.name}`, req: t.req ?? null, source: "agent", by });
            made.push(...r.made);
            skipped.push(...r.skipped);
          } catch (e) {
            skipped.push(`${path}：${(e as Error).message}`);
          }
        }
        tests.push({ ...t, note: ctx.via === "cloud-http" ? `云端自报，仅供参考；以宿主工作区检查为准。${t.note ?? ""}` : t.note, artifacts: made });
      }
      const workId = await art.workOf(ctx.app, runId);
      let commit = a.commit;
      const own = dirs.filter((d) => existsSync(join(d, ".git")));
      if (!commit && own.length === 1) commit = git(own[0], ["rev-parse", "HEAD"]).stdout.trim() || undefined;
      const round = Number((me.input as { round?: number }).round ?? 1);
      const results = await rt.recordTests(ctx.app, { runId, workId, spaceId: me.spaceId, round, commit, by, tests, itemId });
      const count = (s: string) => results.filter((r) => r.status === s).length;
      const mapped = results.filter((r) => r.nodeId).length;
      const files = results.reduce((n, r) => n + r.artifacts.length, 0);
      return `已记录 ${results.length} 个测试结果（通过 ${count("passed")}，失败 ${count("failed")}，跳过 ${count("skipped")}）${mapped ? `，${mapped} 个对上了需求点` : ""}${files ? `，收下 ${files} 个产物` : ""}。${skipped.length ? `没收的产物：${skipped.slice(0, 5).join("；")}` : ""}`;
    },
  });
}

export function registerTaskReportTools() {
  moduleDef("coding")({
    name: "report_task",
    description: "编码 Agent 把一个修改项交出去，然后接着做别的项：owner = 认为要本人在业务或功能上取舍（写 question 和两三个 options，缺了会被拒绝；有发起交办的助手时先交给它，它定不了才问本人）；disputed = 认为评审的问题不成立（写理由，交提出它的评审项再看）；blocked = 被权限、环境、外部依赖挡住了，或缺别的团队给的字段、接口（写清楚是什么），交给发起交办的助手处理。",
    schema: z.object({
      task: z.union([z.string(), z.number()]),
      kind: z.enum(["owner", "disputed", "blocked"]),
      reason: z.string().min(1).max(3000).describe("为什么：分歧点和各自的影响、不成立的理由，或挡住的是什么。blocked 的会原样给本人看：第一段一句话写卡在什么上、要谁做什么，之后分段写现在、问题、做法、依据；日志和调查过程放附件，只引用"),
      question: z.string().max(2500).optional().describe("owner：给本人的问题：第一段一句话写要定什么，之后分段写现在、问题、各个做法的影响、依据"),
      options: z.array(z.string().min(1).max(40)).max(4).optional().describe("owner：两三个可选的做法"),
    }),
    handler: async (ctx, a) => {
      checkBrief(a.reason, "reason ");
      checkBrief(a.question, "question ");
      const { run: r, rootId, actor } = await taskRound(ctx, "report_task");
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      const seq = t.parseTaskRef(a.task);
      const task = await t.getTask(ctx.app, rootId, seq);
      if (task.coderRun !== actor || task.state !== "coding") throw new HttpError(400, `${t.taskLabel(seq)} 不是你这一轮在做的项`);
      // An objection goes back to the check that raised the finding: it withdraws it or answers it.
      // Objecting again after it insisted: review-lead rules; after a ruling, the owner decides.
      if (a.kind === "disputed" && task.verifier) {
        const before = task.notes.filter((n) => n.kind === "coder" && n.text.startsWith("有异议")).length;
        const ruled = task.notes.some((n) => n.kind === "lead" && n.text.startsWith("裁决"));
        const note = { by: "coder", kind: "coder" as const, text: `有异议：${a.reason}` };
        if (ruled) {
          const after = await t.toDecide(ctx.app, rootId, seq, { question: `${t.taskLabel(seq)}「${task.title}」评审负责人裁决后，编码 Agent 仍认为问题不成立：${truncate(a.reason, 600)}`, options: ["照评审的意见改", "不改"], why: a.reason }, note);
          if (after.state === "assistant") await (await import("../../../loops/coding/tasks/code-chain.ts")).wakeAssistantForTasks(ctx.app, rootId);
          return `${t.taskLabel(seq)} 评审负责人已经裁决过，这次交给${after.state === "assistant" ? "发起交办的助手（它定不了才问本人）" : "本人"}（这一项停着）。接着做别的项。`;
        }
        if (before) {
          await t.updateTask(ctx.app, rootId, seq, { state: "disputed" }, note);
          return `${task.verifier} 看过你的异议后仍坚持，这一轮结束后由评审负责人裁决 ${t.taskLabel(seq)}。接着做别的项。`;
        }
        await t.updateTask(ctx.app, rootId, seq, { state: "verify" }, note);
        if (actor === r.id) await (await import("../../../loops/coding/branch/code-overlap.ts")).taskFinished(ctx.app, actor, seq);
        return `已把 ${t.taskLabel(seq)} 的异议交给 ${task.verifier}，它会撤回或回应。接着做别的项。`;
      }
      // Held up, or objecting to a task no check raised (the assistant or the owner wrote it): the assistant looks first.
      if (a.kind === "blocked" || a.kind === "disputed") {
        if (a.kind === "blocked") {
          await abortBranchSyncForBlock(ctx.app, actor);
          if (actor === r.id && await (await import("../../../loops/coding/environment/blocked.ts")).holdBlockedTask(ctx.app, r, a.reason))
            return `已记下阻塞 ${t.taskLabel(seq)} 的环境问题。请结束这次回答，原修改项保留，环境恢复后继续。`;
        }
        const said = a.kind === "blocked" ? "被挡住了" : "认为这一项不该做";
        const { lead, body } = (await import("../../../loops/supervise/brief.ts")).briefParts(a.reason);
        const after = await t.toAssistant(ctx.app, rootId, seq, `编码 Agent ${said}：${lead}${body ? `\n\n${body}` : ""}`, { by: "coder", kind: "coder", text: `${said}：${a.reason}` });
        // Woken now, not when the work stops: it may settle this while the round goes on.
        if (after.state === "assistant") await (await import("../../../loops/coding/tasks/code-chain.ts")).wakeAssistantForTasks(ctx.app, rootId);
        return `已把 ${t.taskLabel(seq)} 交给${after.state === "assistant" ? "发起交办的助手（它现在就来处理，处理不了才问本人）" : "本人"}，这一项先停着。接着做别的项。`;
      }
      const options = (a.options ?? []).map((o) => o.trim()).filter(Boolean);
      if (a.kind === "owner" && (!a.question?.trim() || options.length < 2))
        throw new HttpError(400, "要本人决定的写 question（要定什么、各自的影响）和两三个 options（可选的做法）。没有可选的做法、只是要别人做事（补字段、给接口、改环境）的，用 blocked");
      // The assistant looks first and asks the owner only what it cannot settle (toDecide).
      const after = await t.toDecide(ctx.app, rootId, seq, { question: a.question!.trim(), options, why: a.reason }, { by: "coder", kind: "coder", text: `要本人决定：${a.reason}` });
      if (after.state === "assistant") await (await import("../../../loops/coding/tasks/code-chain.ts")).wakeAssistantForTasks(ctx.app, rootId);
      return `已把 ${t.taskLabel(seq)} 交给${after.state === "assistant" ? "发起交办的助手（它定不了才问本人）" : "本人"}，这一项先停着。接着做别的项。`;
    },
  });

  moduleDef("coding")({
    name: "settle_code_task",
    description: "发起交办的助手处理修改项。「等助手处理」的项（编码被挡住、改了几次没过、几轮没轮到、评审负责人没裁决、同一处修了几层，编码 Agent 或评审负责人认为要本人定的）由你处理：retry 写清这次怎么做（每项最多 2 次）、skip 写理由（不合理的评审改动、等别的团队、缺外部字段）、later 记成以后再做（问题成立但和这次要的关系不大：不挡交付，同一分支下一次交办会接上）、owner 只在要本人在业务或功能上取舍、要新的授权或越出原需求时，写 question 和两三个 options。评审提的待做项（还没做的）也可以直接 skip 驳回或 later 放下，写清理由；同一处你放下两次后再被提出，会直接问本人。add 新增一项（不填 task，写 title 和 note 作完成标准）：需求要求了却没有哪一项在做、或评审漏了的必要修复。「等你决定」的项（卡片已经发给本人）只在本人这一轮回答了才转达（retry / skip），本人回答前不动它。retry 和 add 在自动推进的轮数内接着开下一轮。已发的卡片随之关闭。编码 Agent 的提问：answer_question 用 ask_id 和 note 回答；ask_owner 用 ask_id 和改写后的 question 转交本人。Git 同步冲突（run_id 填停在冲突的那一轮）：sync_abort 放弃同步（resume=true 可在原预算内继续原任务），sync_retry 用 note 写做法再试一轮，sync_owner 用 note 写为什么需要本人处理并发卡片。",
    write: true,
    schema: z.object({
      basis: z.string().trim().min(1).max(3000).optional().describe("跟进的依据：引用任务书条目、本人补充的原文或本长任务运行 ID"),
      run_id: z.string().describe("这次交办的任一运行 id"),
      task: z.union([z.string(), z.number()]).optional().describe("修改项编号，如 T3；add 时不填"),
      action: z.enum(["retry", "skip", "owner", "later", "add", "answer_question", "ask_owner", "sync_abort", "sync_retry", "sync_owner"]),
      ask_id: z.string().optional().describe("answer_question / ask_owner：交回助手的编码提问 id"),
      resume: z.boolean().optional().describe("sync_abort：放弃同步后是否在原预算内续轮继续编码（默认不续）"),
      title: z.string().max(200).optional().describe("add：新的一项要做成什么，一句话"),
      note: z.string().trim().min(1).max(3000).describe("处理理由或做法：answer_question 是给编码 Agent 的答复；sync_retry 写冲突解法；sync_owner 用一两句说为什么只有本人能处理；add 写完成标准，其余写依据"),
      question: z.string().max(2500).optional().describe("owner：给本人的问题：第一段一句话写要定什么，之后分段写现在、问题、各个做法的影响、依据，不写调查过程"),
      options: z.array(z.string().min(1).max(60)).max(4).optional().describe("owner：两三个可选的做法"),
    }),
    handler: async (ctx, a) => {
      if (a.action === "answer_question" || a.action === "ask_owner" || a.action === "sync_abort" || a.action === "sync_retry" || a.action === "sync_owner") {
        const userId = ctx.userId;
        if (a.action === "sync_abort" || a.action === "sync_retry" || a.action === "sync_owner") {
          if (a.action === "sync_owner") checkCodeOwnerQuestion(a.note, "需要本人处理的原因");
          return (await import("../../../loops/coding/code.ts")).settleCodeSync(ctx.app, { runId: a.run_id, callerId: ctx.runId, userId, action: a.action, note: a.note, resume: a.resume }, id => codeSpace(ctx, id));
        }
        if (!a.ask_id) throw new HttpError(400, "要填编码 Agent 的提问 id（ask_id）");
        const { codeAssistantIn } = await import("../../../loops/coding/tasks/code-chain.ts");
        const r = await getRun(ctx.app, a.run_id);
        const target = await codeAssistantIn(ctx.app, ctx.runId, userId, r);
        if (!target) throw new HttpError(403, "只能处理这个会话的编码交办提问");
        if (r.spaceId) await space(ctx, r.spaceId);
        const { answerCodeQuestion, relayCodeQuestion } = await import("../../../loops/coding/code-questions.ts");
        if (a.action === "answer_question") {
          await answerCodeQuestion(ctx.app, target.rootId, a.ask_id, a.note);
          return `已回答 ${a.ask_id}，编码 Agent 可以取到回答。`;
        }
        const question = checkCodeOwnerQuestion(a.question, "要交给本人的问题");
        const ask = await relayCodeQuestion(ctx.app, target.rootId, a.ask_id, target.conversationId, question, a.options ?? []);
        return `已交给本人（${ask.id}），回答会传给编码 Agent。`;
      }
      if (ctx.role === "supervisor") {
        await checkSupervisorBasis(ctx.app, ctx.runId, a.run_id, a.basis);
        if (a.action === "owner") throw new HttpError(400, "需要本人决定的问题请合并到 supervise_report 的 askOwner");
        a = { ...a, note: a.note + "\n\n跟进依据：" + a.basis };
      }
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      const rootId = await t.workRootOf(ctx.app, a.run_id);
      if (await t.workOwner(ctx.app, rootId) !== ctx.userId) throw new HttpError(403, "只能处理本人的交办");
      if (a.action === "add") {
        if (!a.title?.trim()) throw new HttpError(400, "add 要写 title（这一项要做成什么）");
        const made = await (await import("../../../loops/coding/code-loop.ts")).addAssistantTask(ctx.app, rootId, { title: a.title, doneWhen: a.note, ownerWords: await ownerAskedThisTurn(ctx) }, ctx.role === "supervisor" ? "supervisor" : "assistant");
        return `已新增 ${t.taskLabel(made.task.seq)}「${made.task.title}」${made.next ? `，第 ${made.next.input.round ?? "?"} 轮已排上（${made.next.id}）` : "，下一轮做"}。`;
      }
      if (a.task === undefined) throw new HttpError(400, `${a.action} 要填 task（修改项编号）`);
      const seq = t.parseTaskRef(a.task);
      if (a.action === "owner") checkBrief(a.question, "question ");
      const next = await (await import("../../../loops/coding/code-loop.ts")).settleTask(ctx.app, rootId, seq, { action: a.action as "retry" | "skip" | "owner" | "later", text: a.note.trim(), ownerWords: await ownerAskedThisTurn(ctx), question: a.question, options: a.options }, ctx.role === "supervisor" ? "supervisor" : "assistant");
      const label = t.taskLabel(seq);
      if (a.action === "owner") return `已把 ${label} 交给本人（发了卡片）。`;
      if (a.action === "later") return `${label} 记成以后再做${next ? `，第 ${next.input.round ?? "?"} 轮已排上（${next.id}）` : ""}。`;
      if (a.action === "skip" || next) return `${label} ${a.action === "skip" ? "不做了" : "回到待做"}${next ? `，第 ${next.input.round ?? "?"} 轮已排上（${next.id}）` : ""}。`;
      const w = await t.workState(ctx.app, rootId);
      const busy = ["queued", "running"].includes((await t.lastRound(ctx.app, rootId)).status);
      return `${label} 回到待做；${busy ? "正在进行的这一轮结束后接着做" : w.paused ? `交办暂停着（${w.paused}），本人说继续才推进` : `自动推进的 ${w.until} 轮用完了，本人说继续才推进`}。`;
    },
  });
}

function checkCodeOwnerQuestion(text: string | undefined, what: string) {
  const brief = text?.trim();
  if (!brief || brief.length > 240 || /[\r\n]/.test(brief)) throw new HttpError(400, `${what}请写成一两句（最多 240 字），不贴文件清单和工作区路径`);
  return brief;
}

export function registerRuleDisputeTool() {
  moduleDef("coding")({
    name: "rule_dispute",
    description: "评审负责人裁决一个有分歧的修改项（只在按修改项推进的交办里可用）：评审项看过编码 Agent 的异议后仍坚持，编码 Agent 还是认为问题不成立。coder = 异议成立，这一项不做；reviewer = 照评审的意见改；owner = 其实是需求或业务上没定的事，交给本人。",
    schema: z.object({
      task: z.union([z.string(), z.number()]).describe("修改项编号，如 T3"),
      decision: z.enum(["coder", "reviewer", "owner"]),
      note: z.string().min(1).max(3000).describe("理由：依据哪段需求、哪段代码；判 reviewer 时写清为什么，编码 Agent 照这个改"),
      question: z.string().max(1000).optional().describe("owner：给本人的问题（分歧在哪、各自的影响）"),
      options: z.array(z.string().min(1).max(40)).max(4).optional().describe("owner：两三个可选的做法"),
    }),
    handler: async (ctx, a) => {
      const { codeRunOf } = await import("../../../loops/coding/review/review-chain.ts");
      const r = await codeRunOf(ctx.app, ctx.runId);
      const t = await import("../../../loops/coding/tasks/code-tasks.ts");
      if (!r || ctx.role !== "review-lead" || !await t.isTaskWork(ctx.app, r.id)) throw new HttpError(400, "rule_dispute 只能在按修改项推进的交办的评审负责人运行里使用");
      if (a.decision === "owner" && !a.question?.trim()) throw new HttpError(400, "交给本人要写 question");
      if (a.decision === "owner") checkBrief(a.question, "question ");
      const { ruleDispute } = await import("../../../loops/coding/code-loop.ts");
      return ruleDispute(ctx.app, await t.workRootOf(ctx.app, r.id), t.parseTaskRef(a.task), a);
    },
  });
}
