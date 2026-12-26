import { seqFilter } from "../../core/seq.ts";
import { z } from "zod";
import { def } from "./registry.ts";
import { executionSchema, validateExecution, type Execution, executionArgs } from "../agent/execution.ts";
import { toolExecution } from "./named-ai.ts";
import { getRun, listRuns, stopRequested, createRun, runUser, setRunOutput, cancelRun } from "../agent/run/runs.ts";
import { canAccessRun } from "../identity/permissions.ts";
import { beneficiaryFor } from "../identity/run-subjects.ts";
import { HttpError } from "../../core/util.ts";
import { findAgentSpec } from "../agent/prompt/specs.ts";
import { taskOrigin } from "../agent/ai/categories.ts";
import { policyScope } from "../agent/prompt/ai-policy.ts";
import { findThread, updateThread } from "../agent/session/threads.ts";
import { aiLine } from "../agent/ai/model-names.ts";
import { run } from "../../core/db.ts";

export function registerSwitchRunAiTool() {
  def({
    name: "switch_run_ai",
    description:
      "给已经安排的运行换 AI（后端、模型、强度）。后端一直排队或失败、本人要求中途换模型时，传运行 id。成员换 AI 只影响他在本会话的选择，明确要求以后默认用时传 member_default=true 和 source=user。只有实际需要切换时才重开这一轮。接手的 Agent 会收到切换结果，直接回答这次请求。with_children=true 时连同它的子运行（如 Wiki 各页写作）一起换。排队中的直接改，进行中的停下后重排，失败的重试，已完成和已取消的不动。编码交办用 continue_code_run 的 execution / review_execution。",
    write: true,
    schema: z.object({
      run_id: z.string(),
      execution: executionSchema,
      member_default: z.boolean().optional().describe("仅成员明确要求以后默认用此 AI 时设为 true，同时更新他的个人默认"),
      with_children: z.boolean().optional().describe("默认 true"),
    }),
    handler: async (ctx, a) => {
      const [{ threadActor, releaseThreadSession }, { resolveRunProfile }, { isAiMember }, { memberThreadAi, setMemberThreadAi, setMemberAi }] = await Promise.all([
        import("../agent/session/sessions.ts"), import("../agent/run/runner.ts"), import("../agent/accounts/accounts.ts"), import("../agent/accounts/member-ai.ts")]);
      const root = await getRun(ctx.app, a.run_id);
      const caller = beneficiaryFor(ctx);
      const allowed = ctx.writable ?? ctx.spaces;
      const visible = async (r: { id: string; spaceId: string | null }) => (!r.spaceId || !allowed || allowed.includes(r.spaceId)) && await canAccessRun(ctx.app, caller, r.id, "runs.operate");
      if (!await visible(root)) throw new HttpError(403, "不能访问该运行的空间");
      if (root.kind === "code" || root.kind === "review") throw new HttpError(400, "编码交办换 AI 用 continue_code_run 的 execution / review_execution");
      const targets = [root, ...(a.with_children === false ? [] : await seqFilter(await listRuns(ctx.app, { parentId: root.id, limit: 500 }), async (r) => await visible(r) && r.kind !== "code" && r.kind !== "review"))];
      const rootSpec = typeof root.input.spec === "string" ? findAgentSpec(ctx.app, root.input.spec) : null;
      const execution = (await toolExecution(ctx, a.execution, await runUser(ctx.app, root.id), policyScope(ctx.app, root.kind, undefined, rootSpec ?? undefined, taskOrigin(root.kind, root.input))))!;
      if (a.member_default && (root.kind !== "ask" || !root.input.conversationId || execution.source !== "user" ||
        caller !== await runUser(ctx.app, root.id) || !await isAiMember(ctx.app, caller)))
        throw new HttpError(403, "只有成员在自己的对话中明确指定 AI 时，才能保存为个人默认");
      for (const target of targets) {
        const spec = typeof target.input.spec === "string" ? findAgentSpec(ctx.app, target.input.spec) : null;
        await validateExecution(ctx.app, execution, await runUser(ctx.app, target.id), false, policyScope(ctx.app, target.kind, undefined, spec ?? undefined, taskOrigin(target.kind, target.input)), execution.named);
      }
      if (targets.some(r => r.input.boardTaskId && ["queued", "running", "failed"].includes(r.status)))
        throw new HttpError(409, "任务板子任务换 AI 请用 work_review 退回并指定 execution；只切换发起运行可传 with_children=false");
      const done: string[] = [];
      const unchanged: string[] = [];
      for (const r of targets) {
        if (r.input.itemStepApproval && r.status !== "queued") {
          unchanged.push(`${r.id}：已确认的外部操作不能重开，请先核对结果`);
          continue;
        }
        if (typeof r.output.replacedBy === "string") {
          unchanged.push(`${r.id} 已由 ${r.output.replacedBy} 接手`);
          continue;
        }
        if (r.status === "done" || r.status === "cancelled" || stopRequested(r.id)) continue;
        // A conversation turn runs on its conversation's backend: the choice goes there (as /agent and
        // /model do), so the turn queued again, and the ones after it, run on the new one in a new session.
        const conv = r.kind === "ask" ? await findThread(ctx.app, String((r.input as { conversationId?: string }).conversationId ?? "")) : null;
        if (conv) {
          const { actor } = threadActor(ctx.app, conv);
          const userId = await runUser(ctx.app, r.id);
          const resolveChoice = (choice: Execution) => resolveRunProfile(ctx.app, { userId, actor, ...executionArgs(choice) });
          const target = await resolveChoice(execution);
          const matches = (choice: { profile: string; model?: string; effort?: string }) =>
            choice.profile === target.id && choice.model === target.model && choice.effort === target.effort;
          const member = await isAiMember(ctx.app, userId);
          const current = member ? await memberThreadAi(ctx.app, conv, userId) : { profile: conv.settings.profile, model: conv.settings.model ?? undefined, effort: conv.settings.effort ?? undefined };
          const configured = current.profile === target.id
            ? await resolveRunProfile(ctx.app, { userId, actor, profileId: target.id, model: current.model, effort: current.effort })
            : null;
          const alreadySet = configured && matches({ profile: configured.id, model: configured.model, effort: configured.effort });
          const alreadyRunning = r.status === "running" && r.ai && matches(r.ai);
          // A fallback can make the actual AI differ. Allow a first switch back to the requested AI,
          // but an attempt already made for this turn must not start over with the same choice.
          const applied = r.input.ai as Execution | undefined;
          const attempted = applied?.profile === target.id ? await resolveChoice(applied) : null;
          const alreadyTried = attempted && matches({ profile: attempted.id, model: attempted.model, effort: attempted.effort });
          const pick = { profile: execution.profile, model: execution.model, effort: execution.effort };
          if (a.member_default && r.id === root.id) {
            await setMemberAi(ctx.app, userId, pick);
            // Follow the new default, including later edits, instead of carrying the old pin into the next thread.
            await setMemberThreadAi(ctx.app, conv.id, userId, { profile: undefined, model: undefined, effort: undefined });
            done.push("已保存为你的个人默认 AI");
          } else if (member) await setMemberThreadAi(ctx.app, conv.id, userId, pick);
          else if (!alreadySet) await updateThread(ctx.app, conv.id, { settings: { profile: execution.profile, model: execution.model ?? null, effort: execution.effort ?? null, ...(execution.named ? { ownerNamedAi: true } : {}) } });
          if (r.status !== "failed" && (alreadyRunning || alreadyTried || (alreadySet && !r.ai && !applied && !r.input.turnAi && r.status !== "queued"))) {
            const selected = await aiLine({ profile: target.id, model: target.model, effort: target.effort });
            const actual = r.ai && !alreadyRunning ? `，本轮实际使用 ${await aiLine(r.ai)}` : "";
            unchanged.push(`${r.id} 的会话已设为 ${selected}，本轮无需重开${actual}`);
            continue;
          }
          await releaseThreadSession(conv.id);
        }
        // Agent rounds keep their choice in execution (it decides whether a session can be resumed); others in ai.
        const input = r.kind === "agent" ? { ...r.input, execution } : { ...r.input, ai: execution };
        if (r.status === "queued") {
          await run(ctx.app.db, "update runs set input = ? where id = ? and status = 'queued'", JSON.stringify(input), r.id);
          done.push(`${r.id} 改为新 AI 排队`);
        } else if (r.status === "running" || r.status === "failed") {
          const next = await createRun(ctx.app, { kind: r.kind, spaceId: r.spaceId, title: r.title, input, parentId: r.parentId, lane: r.lane, userId: await runUser(ctx.app, r.id) });
          // Whoever waits on the old run (a chat channel answering the owner) follows the new one (channels/common.ts).
          await setRunOutput(ctx.app, r.id, { replacedBy: next.id });
          if (r.status === "running") await cancelRun(ctx.app, r.id);
          done.push(`${r.id} ${r.status === "running" ? "已停下" : "失败"}，用新 AI 重新排队为 ${next.id}`);
        }
      }
      const ai = await aiLine(execution);
      const result = [...(done.length ? [`换成 ${ai}：\n${done.join("\n")}`] : []), ...unchanged];
      return result.join("\n") || "没有需要换的运行（都已完成或已停止）。";
    },
  });
}
