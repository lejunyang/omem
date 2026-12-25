import { seqFilter, seqSome } from "../../core/seq.ts";
import { z } from "zod";
import { type Tool, tools } from "./registry.ts";
import { WORK_BOARD_TOOLS, WEB_TOOL_NAMES, splitDirect, metaSchemas } from "../../agents/tool-help.ts";
import type { App } from "../../core/app.ts";
import type { ToolContext } from "./context.ts";
import { OWNER } from "../../core/users.ts";
import { extensions } from "../modules/extension-points.ts";
import { trimTools } from "../identity/tools.ts";
import { withConsultationTool } from "../identity/consultation.ts";

export type HostTool = Tool;

/** Tools a plugin brings (src/kernel/modules/plugins/registry.ts); names carry the plugin id as prefix. */
export function registerTool(t: HostTool, opts: { approval?: boolean } = {}) {
  if (tools.some((x) => x.name === t.name)) throw new Error(`工具 ${t.name} 已存在`);
  tools.push(t);
  if (opts.approval) alwaysApprove.add(t.name);
}

/** A plugin whose trust was withdrawn: its tools go away at once. */
export function unregisterTools(names: string[]) {
  for (const n of names) {
    const i = tools.findIndex((t) => t.name === n);
    if (i >= 0) tools.splice(i, 1);
    alwaysApprove.delete(n);
  }
}

/** Tools that wait for the owner's OK whatever approvals.tools says (a plugin's clicks and keystrokes on a machine). */
export const alwaysApprove = new Set<string>();

export const toolAlwaysApproves = (name: string) => alwaysApprove.has(name);

// ------------------------------------------------------------------ registry

export function toolList(filter?: Set<string> | null) {
  return tools.filter((t) => !filter || (filter.has(t.name) && (t.name === "work_status" || !WORK_BOARD_TOOLS.includes(t.name) || filter.has("run_agent"))));
}

/** Leave out the tools that are not for this person now (Tool.available). */
export async function dropUnavailable(app: App, userId: string, names: Set<string>, turn?: Pick<ToolContext, "role" | "runId">) {
  for (const t of tools) if (t.available && names.has(t.name) && !await t.available(app, userId, turn)) names.delete(t.name);
}

export async function contextToolNames(ctx: ToolContext) {
  if (!ctx.userId?.trim()) return new Set<string>();
  return withConsultationTool(ctx, () => namesForCaller(ctx));
}

async function namesForCaller(ctx: ToolContext) {
  const names = new Set(toolList(ctx.tools).map(tool => tool.name));
  // Modules may preserve hand-in tools for a member's specialized run.
  const fixKept = ctx.userId !== OWNER ? await seqFilter([...names], (t) => seqSome(extensions("runToolGrants"), async (grant) => await grant(ctx.app, ctx.userId, ctx.runId, t))) : [];
  await trimTools(ctx.app, ctx.userId, names, ctx);
  for (const t of fixKept) names.add(t);
  await dropUnavailable(ctx.app, ctx.userId, names, ctx);
  if (ctx.role === "guest" || ctx.role === "gatekeeper") for (const name of WEB_TOOL_NAMES) names.delete(name);
  return names;
}

export function toolSchemas(filter?: Set<string> | null) {
  return toolList(filter).map((t) => ({ name: t.name, description: t.description, inputSchema: t.jsonSchema ?? (z.toJSONSchema(t.schema) as Record<string, unknown>) }));
}

/** What an MCP client lists: the run's core tools, plus omem_help / omem_call for the rest (tool-help.ts). */
export function mcpTools(filter?: Set<string> | null) {
  const { direct, rest } = splitDirect(toolSchemas(filter));
  return rest.length ? [...direct.map(inBrief), ...metaSchemas(rest)] : direct;
}

/** Tool.brief: the parameter stays, taking anything of its kind; what it says instead of its shape is the brief text. */
function inBrief<T extends { name: string; inputSchema: Record<string, unknown> }>(t: T): T {
  const brief = tools.find((x) => x.name === t.name)?.brief;
  if (!brief) return t;
  const { $defs: _, ...schema } = t.inputSchema as { $defs?: unknown; properties: Record<string, { type?: string }> };
  const any = { type: "object", additionalProperties: true };
  const loose = Object.entries(brief).map(([name, description]) => [name, schema.properties[name].type === "array" ? { type: "array", items: any, description } : { ...any, description }]);
  return { ...t, inputSchema: { ...schema, properties: { ...schema.properties, ...Object.fromEntries(loose) } } };
}
