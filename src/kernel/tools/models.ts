import { z } from "zod";
import { def } from "./registry.ts";
import { executionSchema, validateExecution, type Execution, executionArgs } from "../agent/execution.ts";
import { getRun, listRuns, stopRequested, createRun, runUser, setRunOutput, cancelRun } from "../agent/run/runs.ts";
import { canAccessRun } from "../identity/permissions.ts";
import { beneficiaryFor } from "../identity/run-subjects.ts";
import { HttpError } from "../../core/util.ts";
import { findAgentSpec } from "../agent/prompt/specs.ts";
import { policyScope } from "../agent/prompt/ai-policy.ts";
import { findThread, updateThread } from "../agent/session/threads.ts";
import { modelDisplayName } from "../agent/ai/ai-keys.ts";
import { run } from "../../core/db.ts";

export function registerSwitchRunAiTool() {
  def({
    name: "switch_run_ai",
    description:
      "给已经安排的运行换 AI（后端、模型、强度）。后端一直排队或失败、本人要求中途换模型时，传运行 id。对话轮次切换时，会话以后都用新 AI，只有实际需要切换时才重开这一轮。接手的 Agent 会收到切换结果，直接回答这次请求。with_children=true 时连同它的子运行（如 Wiki 各页写作）一起换。排队中的直接改，进行中的停下后重排，失败的重试，已完成和已取消的不动。编码交办用 continue_code_run 的 execution / review_execution。",
    write: true,
    schema: z.object({
      run_id: z.string(),
      execution: executionSchema,
      with_children: z.boolean().optional().describe("默认 true"),
    }),
    handler: async (ctx, a) => {
      const [{ threadActor, releaseThreadSession }, { resolveRunProfile }] = await Promise.all([import("../agent/session/sessions.ts"), import("../agent/run/runner.ts")]);
      const root = getRun(ctx.app, a.run_id);
      const caller = beneficiaryFor(ctx);
      const allowed = ctx.writable ?? ctx.spaces;
      const visible = (r: { id: string; spaceId: string | null }) => (!r.spaceId || !allowed || allowed.includes(r.spaceId)) && canAccessRun(ctx.app, caller, r.id, "runs.operate");
      if (!visible(root)) throw new HttpError(403, "不能访问该运行的空间");
      if (root.kind === "code" || root.kind === "review") throw new HttpError(400, "编码交办换 AI 用 continue_code_run 的 execution / review_execution");
      const targets = [root, ...(a.with_children === false ? [] : listRuns(ctx.app, { parentId: root.id, limit: 500 }).filter((r) => visible(r) && r.kind !== "code" && r.kind !== "review"))];
      const rootSpec = typeof root.input.spec === "string" ? findAgentSpec(ctx.app, root.input.spec) : null;
      const execution = validateExecution(ctx.app, a.execution, runUser(ctx.app, root.id), false, policyScope(ctx.app, root.kind, undefined, rootSpec ?? undefined))!;
      for (const target of targets) {
        const spec = typeof target.input.spec === "string" ? findAgentSpec(ctx.app, target.input.spec) : null;
        validateExecution(ctx.app, execution, runUser(ctx.app, target.id), false, policyScope(ctx.app, target.kind, undefined, spec ?? undefined));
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
        const conv = r.kind === "ask" ? findThread(ctx.app, String((r.input as { conversationId?: string }).conversationId ?? "")) : null;
        if (conv) {
          const { actor } = threadActor(ctx.app, conv);
          const userId = runUser(ctx.app, r.id);
          const resolveChoice = (choice: Execution) => resolveRunProfile(ctx.app, { userId, actor, ...executionArgs(choice) });
          const target = resolveChoice(execution);
          const matches = (choice: { profile: string; model?: string; effort?: string }) =>
            choice.profile === target.id && choice.model === target.model && choice.effort === target.effort;
          const configured = conv.settings.profile === target.id
            ? resolveRunProfile(ctx.app, { userId, actor, profileId: target.id, model: conv.settings.model ?? undefined, effort: conv.settings.effort ?? undefined })
            : null;
          const alreadySet = configured && matches({ profile: configured.id, model: configured.model, effort: configured.effort });
          const alreadyRunning = r.status === "running" && r.ai && matches(r.ai);
          // A fallback can make the actual AI differ. Allow a first switch back to the requested AI,
          // but an attempt already made for this turn must not start over with the same choice.
          const applied = r.input.ai as Execution | undefined;
          const attempted = alreadySet && applied?.profile === target.id ? resolveChoice(applied) : null;
          const alreadyTried = attempted && matches({ profile: attempted.id, model: attempted.model, effort: attempted.effort });
          if (!alreadySet) updateThread(ctx.app, conv.id, { settings: { profile: execution.profile, model: execution.model ?? null, effort: execution.effort ?? null } });
          if (r.status !== "failed" && (alreadyRunning || alreadyTried || (alreadySet && !r.ai))) {
            const selected = [target.id, target.model, target.effort].filter(Boolean).join(" · ");
            const actual = r.ai && !alreadyRunning ? `，本轮实际使用 ${[r.ai.profile, modelDisplayName(r.ai.model), r.ai.effort].filter(Boolean).join(" · ")}` : "";
            unchanged.push(`${r.id} 的会话已设为 ${selected}，本轮无需重开${actual}`);
            continue;
          }
          releaseThreadSession(conv.id);
        }
        // Agent rounds keep their choice in execution (it decides whether a session can be resumed); others in ai.
        const input = r.kind === "agent" ? { ...r.input, execution } : { ...r.input, ai: execution };
        if (r.status === "queued") {
          run(ctx.app.db, "update runs set input = ? where id = ? and status = 'queued'", JSON.stringify(input), r.id);
          done.push(`${r.id} 改为新 AI 排队`);
        } else if (r.status === "running" || r.status === "failed") {
          const next = createRun(ctx.app, { kind: r.kind, spaceId: r.spaceId, title: r.title, input, parentId: r.parentId, lane: r.lane, userId: runUser(ctx.app, r.id) });
          // Whoever waits on the old run (a chat channel answering the owner) follows the new one (channels/common.ts).
          setRunOutput(ctx.app, r.id, { replacedBy: next.id });
          if (r.status === "running") cancelRun(ctx.app, r.id);
          done.push(`${r.id} ${r.status === "running" ? "已停下" : "失败"}，用新 AI 重新排队为 ${next.id}`);
        }
      }
      const ai = [execution.profile, execution.model, execution.effort].filter(Boolean).join(" · ");
      const result = [...(done.length ? [`换成 ${ai}：\n${done.join("\n")}`] : []), ...unchanged];
      return result.join("\n") || "没有需要换的运行（都已完成或已停止）。";
    },
  });
}
