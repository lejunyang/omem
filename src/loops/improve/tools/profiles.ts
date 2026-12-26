import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { def } from "../../../kernel/tools/registry.ts";
import { listAgentSpecs, saveAgentSpec, type AgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { guestSchema } from "../../../kernel/agent/prompt/guest-policy.ts";
import { listRoleSummaries } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { meshAgents } from "../../../kernel/peers/mesh.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { trimTools } from "../../../kernel/identity/tools.ts";
import { contextToolNames } from "../../../kernel/tools/catalog.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { canReadProfileDetails } from "../../../context/profiles/proposals/store.ts";
import { changeWords, beforeBehavior, noteBehavior } from "../behavior-changes.ts";
import { classSchema, specAiSchema } from "../../../kernel/agent/ai/ai-policy-schema.ts";

function profileLine(spec: AgentSpec, details: boolean) {
  const title = `- ${spec.name}${spec.status === "draft" ? "（草稿）" : ""}：${spec.description}`;
  const fields = [`后端 ${spec.agent ?? "默认"}${spec.model ? `/${spec.model}` : ""}`];
  if (details) {
    fields.push(`工具 ${spec.tools.length ? spec.tools.join(",") : "默认只读"}`);
    if (spec.writes) fields.push("可改文件");
    if (spec.skills.length) fields.push(`技能 ${spec.skills.join(",")}`);
    if (Object.keys(spec.mcp).length) fields.push(`MCP ${Object.keys(spec.mcp).join(",")}`);
    if (spec.cwd) fields.push(`目录 ${spec.cwd}`);
  }
  return `${title}\n  ${fields.join(" · ")}`;
}

/** Limit advice to tools available to both the caller and the beneficiary of this run. */
async function directoryTools(ctx: ToolContext, beneficiary: string) {
  const hints = ["run_agent", "ask_agent", "generate_wiki", "remember", "save_skill"];
  const tools = new Set(hints.filter(name => !ctx.tools || ctx.tools.has(name)));
  if (!tools.size) return tools;
  const available = await contextToolNames({ ...ctx, tools });
  if (beneficiary !== ctx.userId) await trimTools(ctx.app, beneficiary, available, ctx);
  // A personal skill cannot be attached to a role.
  if (available.has("save_skill") && !await can(ctx.app, beneficiary, "agents.manage")) available.delete("save_skill");
  return available;
}

export function registerAgentProfileTools() {
  def({
    name: "list_agents",
    write: false,
    description: "列出 Agent 档案的用途和后端，以及本次可交办的内置角色。为本人办事时还会列出档案的工具和技能。",
    schema: z.object({ include_drafts: z.boolean().optional() }),
    handler: async (ctx, a) => {
      const readers = readersFor(ctx);
      const available = await directoryTools(ctx, readers[1] ?? readers[0]);
      const details = readers.every(canReadProfileDetails) && await isOwner(ctx.app, ctx.userId);
      const list = listAgentSpecs(ctx.app, { includeDrafts: a.include_drafts });
      const specs = list.map(spec => profileLine(spec, details)).join("\n") || "还没有 Agent 档案。";
      const roles = listRoleSummaries(ctx.app);
      const workers = roles.filter(r => r.delegate).map(r => r.name);
      const hints = [
        available.has("run_agent") && workers.length && `run_agent 可指定 ${workers.join("、")}`,
        available.has("generate_wiki") && "生成 Wiki 用 generate_wiki",
        available.has("remember") && '记经验用 remember(agent="角色名")',
        available.has("save_skill") && '挂技能用 save_skill(agent="角色名")',
      ].filter(Boolean).join("，");
      const lines = roles.map(r => `- ${r.name}：${r.description}${details && r.customized ? "（本人自定义过）" : ""}`).join("\n");
      const others = details ? await meshAgents(ctx.app) : "";
      const ask = available.has("ask_agent") ? "（用 ask_agent 请教，name 写「档案@节点」）" : "";
      return `${specs}\n\n内置角色${hints ? `（${hints}）` : ""}：\n${lines}${others ? `\n\n别的 omem 的 Agent${ask}：\n${others}` : ""}`;
    },
  });

  def({
    name: "save_agent",
    description:
      "新建或修改 Agent 档案的**身份**：它做什么、什么时候交给它（description）、后端与模型、可用的 omem 工具、额外 MCP、技能名单、工作目录。档案正文（system prompt）只写稳定的职责和工作原则，保持简短。"
      + " 不要把单次任务的过程、查到的资料、临时结论写进档案：可复用的步骤用 save_skill（本人可按仓库/场景教它），偏好、风格、经验和“这次怎么做”的结论用 remember（scope=agent 的经验/偏好只有该档案看得到，会随工作积累）。"
      + " 本人明确要求改身份时直接改；你自己觉得有用时用 draft=true 起草，等本人 /approve。",
    schema: z.object({
      ...changeWords,
      name: z.string().describe("小写字母、数字、连字符"),
      description: z.string().optional().describe("做什么、什么时候该交给它（用于自动挑选）"),
      group: z.string().max(24).optional().describe("Agent 页列表里放进哪个分组（本人自己起的几个字，如“值班”“写作”）；只在本人说了放哪组时填"),
      prompt: z.string().optional().describe("system prompt 正文：职责、步骤、输出格式、注意事项"),
      class: classSchema.optional(),
      ai: specAiSchema.optional(),
      agent: z.string().optional().describe("后端 Agent id（codex、claude…），不填用默认"),
      model: z.string().optional(),
      effort: z.string().optional(),
      tools: z.array(z.string()).optional().describe("可用的 omem 工具：工具名；整类工具写 group:<分组 id>（omem_help 列出分组），该分组以后加的工具自动带上，-<工具名> 从中排除一个，如 group:read、group:wiki、-write_page。不填为只读检索工具"),
      writes: z.boolean().optional().describe("是否允许改工作目录里的文件"),
      space: z.string().optional(),
      spaces: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      skills: z.array(z.string()).optional(),
      template: z.string().optional().describe("它的结论按哪份消息模板写：answer 问答、alert 报警通报、release-watch 上线监控、investigation 调查结论，或本人自己加的；不填按“问答”，传空字符串取消"),
      docTemplate: z.string().optional().describe("它写飞书文档、工作文件时按哪份文档模板（for: document 的那些）；不填就是不指定，传空字符串取消"),
      guest: guestSchema.optional().describe("允许这份档案回答群里访客的提问。notice 是首次回复的声明，commands 限定访客指令，perDay 和 perChatDay 是每人和每群的每日上限。"),
      mcp: z.record(z.string(), z.any()).optional().describe('额外 MCP，如 {"github": {"command": "gh-mcp", "args": []}} 或 {"x": {"url": "https://…"}}；只读的服务器加 "readOnly": true（夜间复盘只放行这些）'),
      traits: z.array(z.string()).optional().describe("档案的类型标记：research 表示研究档案（查本库之外的材料，夜间复盘的 R3 轴交给它）"),
      instructions: z.string().optional().describe("像 AGENTS.md 那样的长期约定"),
      draft: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      const { draft, change_effect, change_reason, owner_request, ...rest } = a;
      if ((a.guest?.allow || a.guest?.approver) && !await isOwner(ctx.app, ctx.userId))
        throw new HttpError(403, "只有本人能设置访客命令名单和审批人");
      const target = { kind: "agent", id: a.name } as const;
      const before = await beforeBehavior(ctx, target);
      const spec = saveAgentSpec(ctx.app, { ...rest, ...(draft ? { status: "draft" } : {}) } as never, ctx.actor);
      await noteBehavior(ctx, target, spec.name, before, { change_effect, change_reason, owner_request });
      return `已保存 Agent 档案 ${spec.name}${spec.status === "draft" ? "（草稿，本人 /approve agent " + spec.name + " 后启用）" : ""}。`;
    },
  });
}
