import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { canRead } from "../../../kernel/tools/scope.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { getMemory, type MemoryKind } from "../store.ts";
import { logRejection, formatProblems, type MemoryProblem, checkMemory } from "../quality.ts";
import { run } from "../../../core/db.ts";
import { newId, now } from "../../../core/util.ts";

/** Roles that write memories from material on their own; they must say where each one comes from. */
const SOURCED_ROLES = new Set(["ingest", "dreamer", "heartbeat", "curator"]);

/**
 * A shadow (comparison) run proposes writes instead of making them. Memory proposals still
 * go through the write-time checks, so models are compared on the same rules; rejected ones
 * are logged as rejections and the model is told, exactly like a live run.
 */
export async function recordShadow(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  if (name === "remember" || name === "supersede") {
    const old = name === "supersede" ? await (async () => { try { return await getMemory(ctx.app, String(args.memory_id)); } catch { return null; } })() : null;
    const spaceId = old?.spaceId ?? (typeof args.space === "string" ? args.space : ctx.spaceId);
    const problems = await memoryProblems(ctx, { spaceId, kind: (args.kind as MemoryKind) ?? old?.kind ?? "fact", content: String(args.content ?? ""), subject: (args.subject as string) ?? old?.subject, sourceRefs: (args.source_refs as string[]) ?? [], replacing: old?.id });
    if (problems.length) {
      await logRejection(ctx.app, spaceId, { tool: name, kind: String(args.kind ?? old?.kind ?? ""), content: String(args.content ?? "") }, problems, { ...provenance(ctx), shadow: true });
      return formatProblems(problems);
    }
  }
  await run(
    ctx.app.db,
    "insert into shadow_writes(id,run_id,parent_run_id,space_id,tool,args,agent_profile,model,effort,at) values(?,?,?,?,?,?,?,?,?,?)",
    newId("sw"),
    ctx.runId ?? "",
    ctx.shadow?.parentRunId ?? null,
    typeof args.space === "string" ? args.space : ctx.spaceId,
    name,
    JSON.stringify(args),
    ctx.agentProfile ?? null,
    ctx.model ?? null,
    ctx.effort ?? null,
    now(),
  );
  return `（对比运行）已记录 ${name}，未实际写入。按正常流程继续。`;
}

export const provenance = (ctx: ToolContext) => ({ runId: ctx.runId, agentProfile: ctx.agentProfile, model: ctx.model, effort: ctx.effort });

export async function memoryProblems(ctx: ToolContext, m: { spaceId: string; kind: MemoryKind; content: string; subject?: string; sourceRefs?: string[]; replacing?: string }): Promise<MemoryProblem[]> {
  if (ctx.actor === "user") return [];
  const problems = await checkMemory(ctx.app, { ...m, requireSource: !!ctx.role && SOURCED_ROLES.has(ctx.role), ignoreRunId: ctx.shadow?.parentRunId });
  // A duplicate warning can itself quote a private memory into a group conversation.
  for (const p of problems) if (p.memoryId && (!await canRead(ctx, m.spaceId) || !await can(ctx.app, ctx.userId, "memories.view", m.spaceId)
      || await isHiddenPrivate(ctx.app, ctx.userId, "memory", p.memoryId))) {
    delete p.memoryId;
    p.message = "这条内容不能在当前对话里保存。";
  }
  return problems;
}
