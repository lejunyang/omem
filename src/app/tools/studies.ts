import { createHash } from "node:crypto";
import { seqSome } from "../../core/seq.ts";
import { git } from "../../core/git.ts";
import { taskInput } from "../../kernel/tools/turn.ts";
import { hostConsent } from "../../kernel/tools/approval.ts";
import { inScope, space } from "../../kernel/tools/scope.ts";
import { can, canReadRun, requirePerm } from "../../kernel/identity/permissions.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import { needsLentGit, withGitApproval } from "../../loops/coding/branch/delegation-remote.ts";
import { moduleDef } from "../../kernel/tools/registry.ts";
import {
  proposalSchema, trialReportSchema, studyPushSchema, ledgerSchema, recordFindingSchema, followTrialSchema,
  reviseStudyFindingSchema, queueStudyFixesSchema, closeDirectionSchema,
} from "../../loops/studies/schema.ts";
import { flowItem, flowActor } from "../../context/items/tools/flow.ts";
import { HttpError, json } from "../../core/util.ts";
import { cloudPathHint, checkEvidencePaths } from "../../context/sources/tools/resolve.ts";
import { flowRefs } from "../../loops/designs/tools/objects.ts";
import { attachText, deleteArtifacts } from "../../kernel/agent/run/artifacts.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { one } from "../../core/db.ts";

// The studies module's tools (src/loops/studies/module.ts): in the registry only while it is on.
const def = moduleDef("studies");

/** Check evidence again when an item or a repository may have moved since the trial. */
async function requireStudyEvidence(ctx: ToolContext, item: string, selected?: string[]) {
  if (isToolOwner(ctx.userId)) return;
  const { trials } = await import("../../loops/studies/store.ts");
  const refs = new Set<string>(), repos = new Set<string>();
  for (const trial of await trials(ctx.app, item)) {
    if (selected && !selected.includes(trial.id)) continue;
    if (trial.run_id && (await runUser(ctx.app, trial.run_id) !== ctx.userId || !await canReadRun(ctx.app, ctx.userId, trial.run_id)))
      throw new HttpError(403, "不能读取试验的原运行");
    for (const ref of json<string[]>(trial.evidence, [])) if (ref.startsWith("src:")) refs.add(ref);
    for (const repo of Object.keys(json<Record<string, string>>(trial.commits, {}))) repos.add(repo);
  }
  for (const repo of repos) await requirePerm(ctx.app, ctx.userId, "sources.view", await space(ctx, repo));
  await flowRefs(ctx, [...refs]);
}

function registerStudyTools() {
  def({
    available: async (app, user, turn) => {
      const input = await taskInput(app, user, turn?.runId, ["flow-stage"]);
      return !!input?.stageId && (!Array.isArray(input.stageTools) || input.stageTools.includes("propose_directions"));
    },
    name: "propose_directions", readsOwnerData: true, description: "定方向阶段交零到三个方向，宿主对照已有记录去重后请本人选；空数组是正常结果，note 写原因。每个试验的 features 填它覆盖的功能清单二级标题原文，覆盖情况按它统计。", write: true, schema: proposalSchema,
    handler: async (ctx, a) => {
      await flowItem(ctx, a.item, "write");
      return (await import("../../loops/studies/service.ts")).proposeDirections(ctx.app, a, flowActor(ctx));
    },
  });

  def({
    available: async (app, user, turn) => !!await taskInput(app, user, turn?.runId, ["study-trial", "peer-trial"]),
    name: "trial_report", readsOwnerData: true, description: "只交这个试验的结果：passed / failed / blocked / unclear；拿不准标 unsure。把证据正文直接填 evidence_text；evidence 填 src: 引用或宿主 $OMEM_ARTIFACTS 里的文件路径。findings 只是候选，由小结归并。", write: true, schema: trialReportSchema,
    handler: async (ctx, a) => {
      // A trial another of the owner's devices sent here (studies/remote-host.ts): kept with the run, fetched by that device.
      const remote = await import("../../loops/studies/remote-host.ts");
      if (await remote.isPeerTrialRun(ctx.app, ctx.runId)) return remote.reportPeerTrial(ctx.app, ctx.runId!, a, flowActor(ctx).actor);
      const store = await import("../../loops/studies/store.ts");
      await flowItem(ctx, (await store.trial(ctx.app, a.trial)).item_id, "write");
      if (ctx.via === "cloud-http" && a.evidence?.some(ref => !ref.startsWith("src:"))) throw new HttpError(400, cloudPathHint);
      await flowRefs(ctx, (a.evidence ?? []).filter((r) => r.startsWith("src:")));
      return (await import("../../loops/studies/service.ts")).reportTrial(ctx.app, a, flowActor(ctx));
    },
  });

  def({
    available: async (app, user, turn) => {
      const input = await taskInput(app, user, turn?.runId, ["study-trial"]);
      if (typeof input?.itemId !== "string") return false;
      const scope = await (await import("../../loops/studies/scope.ts")).studyScope(app, input.itemId);
      return !!scope.pushRemote && !!scope.pushPrefix && await seqSome(scope.repos, r => can(app, user, "coding.push", r.id));
    },
    name: "study_push", readsOwnerData: true, description: "将本试验工作区的 HEAD 推到研究登记的远端和固定分支前缀，必须干净，不能强推。", write: true, schema: studyPushSchema,
    handler: async (ctx, a) => {
      const store = await import("../../loops/studies/store.ts");
      const item = await flowItem(ctx, (await store.trial(ctx.app, a.trial)).item_id, "write");
      const { studyPush } = await import("../../loops/studies/push.ts");
      const { studyOperation } = await import("../../loops/flows/engine.ts");
      const loan = ctx.accountGrant === "study_push";
      let confirmation: { target: string; why: string } | undefined;
      const result = await studyOperation(ctx.app, item.id, () => withGitApproval(loan, () =>
        studyPush(ctx.app, a, ctx.runId, ctx.userId, async target => {
          await inScope(ctx, target.repo, "研究推送", "coding.push");
          if (isToolOwner(ctx.userId)) return true;
          const address = git(target.path, ["remote", "get-url", "--push", "--all", target.remote]).stdout.trim();
          if (!address || address.includes("\n")) throw new HttpError(403, "请先核对登记的远端");
          const hash = createHash("sha256").update(JSON.stringify([target, address])).digest("hex");
          if (loan && ctx.approvalTarget !== hash) throw new HttpError(403, "研究的分支、提交或远端已变化");
          if (!loan && await needsLentGit(ctx.app, ctx.userId, target.path, target.remote)) {
            confirmation = { target: hash, why: `借用本机 Git 推送研究 ${target.repo} 的 ${target.commit.slice(0, 12)} 到 ${target.remote}/${target.branch}` };
            return false;
          }
          return true;
        })));
      if (confirmation) return await hostConsent({ ...ctx, approvalTarget: confirmation.target }, "study_push", a, confirmation.why) ?? result;
      return result;
    },
  });

  def({
    name: "read_ledger", readsOwnerData: true, write: false, description: "读方向编号、目标与试验计数，以及试验摘要、证据、候选与正式发现。可按方向、对象、结果和轮次查询，定方向阶段禁止读取。", schema: ledgerSchema,
    handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "read");
      await requirePerm(ctx.app, ctx.userId, "studies.view", item.spaceId);
      await requireStudyEvidence(ctx, item.id);
      return (await import("../../loops/studies/service.ts")).readLedger(ctx.app, a, ctx.runId);
    },
  });

  def({
    name: "record_finding", readsOwnerData: true, description: "把有复现依据的试验归并成发现。repro 是 Markdown 正文，分“条件 / 现象 / 为什么是问题 / 建议”几段，命令和输出放代码块，可以放 read_ledger 给出的图片。额外的文本证据填 evidence_text，宿主会把产物链接附在发现后面。遇到相近标题先读：same_as 合并到已有发现，distinct_from 列明确不同的已有发现 id；至少一个本研究有结果的试验。", write: true, schema: recordFindingSchema,
    handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "write");
      await inScope(ctx, item.spaceId, "研究发现", "studies.findings.edit");
      await requireStudyEvidence(ctx, item.id, a.trials);
      await (await import("../../loops/studies/service.ts")).assertLedgerReader(ctx.app, ctx.runId);
      const { studyOperation } = await import("../../loops/flows/engine.ts");
      const { itemFlow } = await import("../../loops/flows/store.ts");
      const store = await import("../../loops/studies/store.ts");
      return studyOperation(ctx.app, a.item, async () => {
        const flow = await itemFlow(ctx.app, a.item);
        if (!flow || flow.endedAt || !store.isStudy(flow)) throw new HttpError(409, "事项没有进行中的研究流程。用 upsert_item 的 id 和 note 给普通事项记发现，或直接回复本人。");
        checkEvidencePaths(ctx, [a.repro]);
        if (!a.evidence_text) return store.recordFinding(ctx.app, a);
        if (!ctx.runId) throw new HttpError(400, "evidence_text 需要一个交结果的运行；也可以把文字直接写在 repro 里");
        const artifact = await attachText(ctx.app, ctx.runId, a.evidence_text, { source: "agent", by: flowActor(ctx).actor, caption: "发现证据" });
        try { return await store.recordFinding(ctx.app, a, `[${artifact.caption}](${artifact.url})`); }
        catch (error) { await deleteArtifacts(ctx.app, { ids: [artifact.id] }); throw error; }
      });
    },
  });

  def({
    name: "record_follow_trial", description: "跟进研究时用：把你在本长任务里用 run_agent 派出、已经结束的试验运行（补跑、计划外的真实项目）记成研究的试验。先读运行报告核实结果，summary 写条件、命令、期望和实际、关键输出。这一轮的小结已写完会重开，由小结归并成发现；一次运行只记一次。", write: true, schema: followTrialSchema,
    handler: async (ctx, a) => {
      if (ctx.role !== "supervisor" || !ctx.runId) throw new HttpError(403, "只有跟进角色可以补记研究的试验");
      const task = await (await import("../../loops/supervise/supervisor-code.ts")).longTaskForRun(ctx.app, ctx.runId);
      if (task?.sourceKind !== "study" || !task.sourceId || await runUser(ctx.app, ctx.runId) !== ctx.userId || await runUser(ctx.app, a.run) !== ctx.userId)
        throw new HttpError(403, "只能登记自己跟进的研究和试验");
      await flowItem(ctx, task.sourceId, "write");
      return (await import("../../loops/studies/service.ts")).recordFollowTrial(ctx.app, ctx.runId, a);
    },
  });

  def({
    name: "revise_study_finding", readsOwnerData: true,description: "改一条研究发现：重写标题或正文（Markdown，分条件 / 现象 / 为什么是问题 / 建议几段，第一次改时宿主留原文）、改类型，或改状态（confirmed 认可、rejected 不算、later 以后再说、fixed 已改好，reason 写依据，比如修复的提交或交办）。本人在对话里要改时只改本人明确要改的；跟进研究时可以判定新发现的状态（不改标题正文、不标已改好），reason 写核对的依据。", write: true, schema: reviseStudyFindingSchema,
    handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "write");
      if (a.state) await inScope(ctx, item.spaceId, "发现判定", "studies.findings.decide");
      if (!a.state || a.title || a.repro || a.kind) await inScope(ctx, item.spaceId, "研究发现", "studies.findings.edit");
      if (a.repro) checkEvidencePaths(ctx, [a.repro]);
      await requireStudyEvidence(ctx, a.item);
      const store = await import("../../loops/studies/store.ts");
      if (ctx.role === "supervisor") {
        await followedStudy(ctx, a.item, false);
        if (a.title || a.repro || a.kind || !a.state || a.state === "fixed") throw new HttpError(400, "跟进只判定状态（confirmed / rejected / later），改正文或标已改好由本人做");
        if (!a.reason?.trim()) throw new HttpError(400, "跟进判定发现要在 reason 写依据");
        a = { ...a, reason: `跟进判定：${a.reason.trim()}` };
      }
      await store.assertOwner(ctx.app, a.item, ctx.userId);
      return (await import("../../loops/flows/engine.ts")).studyOperation(ctx.app, a.item, async () => store.reviseFinding(ctx.app, a));
    },
  });

  def({
    name: "queue_study_fixes", readsOwnerData: true, description: "把研究的发现交给改：一次交多条（不限轮次和类型），宿主按交的顺序一次交办一条，用研究范围里指定的 AI 改代码和评审（ai 换掉它，之后的修复都用新的），评审通过的自动标为已改好，没过的留给本人。研究范围要允许改代码。note 是给每条交办都带上的要求。本人在对话里说交哪些时照本人的挑；跟进研究时在任务书和本人补充允许改代码的范围内交已认可的发现，受跟进预算限制。", write: true, schema: queueStudyFixesSchema,
    handler: async (ctx, a) => {
      const item = await flowItem(ctx, a.item, "write");
      await inScope(ctx, item.spaceId, "研究发现", "studies.findings.edit");
      if (ctx.role === "supervisor") await followedStudy(ctx, a.item, true);
      const { scope } = await (await import("../../loops/studies/fix.ts")).requireFixScope(ctx.app, item.id);
      for (const repo of scope.repos) {
        await space(ctx, repo.id);
        if (ctx.writable && !ctx.writable.includes(repo.id) && !ctx.writable.includes(item.spaceId)) throw new HttpError(403, "仓库不在本轮可写范围");
      }
      await requireStudyEvidence(ctx, item.id);
      const q = await import("../../loops/studies/fix-queue.ts");
      return (await import("../../loops/flows/engine.ts")).studyOperation(ctx.app, a.item, async () => {
        if (a.ai) {
          const scope = await import("../../loops/studies/scope.ts");
          const current = (await scope.studyScope(ctx.app, a.item)).fixAI;
          await scope.putScope(ctx.app, a.item, { fixAI: { coder: a.ai.coder ?? current.coder, reviewer: a.ai.reviewer ?? current.reviewer } }, ctx.userId);
        }
        const n = await q.queueFixes(ctx.app, a.item, a.findings, a.note, ctx.userId);
        const started = await q.tickFixQueue(ctx.app, a.item);
        return `已交给改 ${n} 条，按顺序一次交办一条${started ? `；第一条的交办：${started.workId}` : "；前面还有在改的"}。`;
      });
    },
  });

  def({
    name: "close_direction", readsOwnerData: true, description: "结束（done）或放弃（dropped）方向。方向 id 来自 read_ledger 的“方向”一节，必须写结论，未做完的试验跳过。", write: true, schema: closeDirectionSchema,
    handler: async (ctx, a) => {
      const store = await import("../../loops/studies/store.ts");
      const study = await import("../../loops/studies/service.ts");
      const d = await store.findDirection(ctx.app, a.direction);
      const flow = !d && ctx.runId ? (await study.runStage(ctx.app, ctx.runId)).f : null;
      const itemId = d?.item_id ?? flow?.itemId;
      if (!itemId) throw new HttpError(404, "没有这个方向。用 read_ledger 查询这项研究的方向 id。");
      const item = await flowItem(ctx, itemId, "write");
      await inScope(ctx, item.spaceId, "研究方向", "studies.directions.edit");
      await study.assertLedgerReader(ctx.app, ctx.runId);
      if (!d) {
        const available = (await store.directions(ctx.app, itemId)).filter(store.isOpenDirection);
        const hint = available.length ? `本轮可结束的方向：\n${available.map((d) => `- ${d.id} ${d.goal}`).join("\n")}` : "本轮没有可结束的方向。";
        throw new HttpError(404, `没有这个方向。\n${hint}`);
      }
      return (await import("../../loops/flows/engine.ts")).studyOperation(ctx.app, itemId, async () => { await store.closeDirection(ctx.app, a.direction, a.state, a.conclusion); return "方向已结束，结论已记下。"; });
    },
  });
}

/** The study's follow-up acts on its own study only, while it is following and has not reported this round. */
async function followedStudy(ctx: ToolContext, item: string, startsWork: boolean) {
  const { longTaskForRun, workBudgetStop } = await import("../../loops/supervise/supervisor-code.ts");
  const task = await longTaskForRun(ctx.app, ctx.runId ?? null);
  if (!task || task.sourceKind !== "study" || task.sourceId !== item) throw new HttpError(403, "跟进只能处理自己跟进的研究");
  if (task.status !== "active") throw new HttpError(409, "只有推进中的跟进可以处理研究的发现");
  if (await one(ctx.app.db, "select 1 from runs where id=? and json_extract(output,'$.supervisorReport') is not null", ctx.runId))
    throw new HttpError(409, "本轮已交报告");
  const stop = startsWork ? await workBudgetStop(ctx.app, task) : null;
  if (stop) throw new HttpError(409, `${stop}。要本人加预算的写进 askOwner`);
  return task;
}

registerStudyTools();
