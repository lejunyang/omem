import { registerContextInjection, registerContextPredicate } from "../../modules/context-registry.ts";
import type { InjectionInput } from "../../modules/context-types.ts";
import { agentIndex } from "./specs.ts";
import type { AgentSpec } from "./specs.ts";

export type AgentsIndexEnvironmentInput = InjectionInput<"environment"> & {
  roleName: string;
  spec: AgentSpec | undefined;
  agentUse: string;
  agents: readonly Pick<AgentSpec, "name" | "description">[];
};

/**
 * agents.skills：技能种类关着时，这次运行的角色或档案在自己的 `skills` 里点名、现在在用的技能（启用、所需模型已配、
 * 所在分组没停用），连同全文。名单和取数由入口按种类开关定（context-inputs.ts），开着时为空。
 */
export type AgentsSkillsEnvironmentInput = InjectionInput<"environment"> & {
  named: readonly { name: string; description: string; body: string; files: readonly string[] }[];
};

const namedSkillText = (s: AgentsSkillsEnvironmentInput["named"][number]) =>
  `### ${s.name}：${s.description}\n\n${s.body}${s.files.length ? `\n\n（附带文件 ${s.files.join("、")} 这次读不到）` : ""}`;

/** 目录读取和 agentUse 文案仍由 prepare 构造；这里只绑定原判定与格式函数。 */
export function bindAgentInjections(): void {
  registerContextPredicate<"environment", AgentsIndexEnvironmentInput>("agents", "agents.index", "environment", "AgentsIndexEnvironmentInput",
    input => input.roleName === "assistant" && !input.spec && !!input.agentUse);
  registerContextInjection<"environment", AgentsIndexEnvironmentInput>("agents", "agents.index", "environment", "AgentsIndexEnvironmentInput", {
    mode: "sync", render: input => agentIndex(input.app, input.agents), refs: input => input.agents.map(a => `agent:${a.name}`),
  });
  registerContextPredicate<"environment", AgentsSkillsEnvironmentInput>("agents", "agents.skills", "environment", "AgentsSkillsEnvironmentInput",
    input => input.named.length > 0);
  registerContextInjection<"environment", AgentsSkillsEnvironmentInput>("agents", "agents.skills", "environment", "AgentsSkillsEnvironmentInput", {
    mode: "sync", render: input => input.named.map(namedSkillText).join("\n\n"),
  });
}
