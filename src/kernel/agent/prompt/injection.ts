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

/** 目录读取和 agentUse 文案仍由 prepare 构造；这里只绑定原判定与格式函数。 */
export function bindAgentInjections(): void {
  registerContextPredicate<"environment", AgentsIndexEnvironmentInput>("agents", "agents.index", "environment", "AgentsIndexEnvironmentInput",
    input => input.roleName === "assistant" && !input.spec && !!input.agentUse);
  registerContextInjection<"environment", AgentsIndexEnvironmentInput>("agents", "agents.index", "environment", "AgentsIndexEnvironmentInput", {
    mode: "sync", render: input => agentIndex(input.app, input.agents),
  });
}
