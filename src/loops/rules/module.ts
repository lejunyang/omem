import { AGENTS, cap, type RouteRule } from "../../kernel/identity/routes/rule.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers, coreConsumerIds } from "./consumers.ts";
import { RULES_MODULE, ruleSettings } from "./module/activation.ts";
import type { StepOutput } from "./probes/probes.ts";
import { ruleInputSchema, type RuleAction, type RuleEvent } from "./types.ts";

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "rule-fire": true; "rule-script": true }
}
declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    taskRuleSeeds: { skill: string; parse: typeof ruleInputSchema.parse };
  }
}

const rules: Record<string, RouteRule> = {
  "GET /api/rules": cap("rules.view"),
  "GET /api/rules/:id": cap("rules.view"),
  "POST /api/rules": cap("rules.edit"),
  "PUT /api/rules/:id": cap("rules.edit"),
  "DELETE /api/rules/:id": cap("rules.edit"),
  "POST /api/rules/draft": cap("rules.edit"),
  "POST /api/rules/test": cap("rules.edit"),
  "POST /api/rules/replay": cap("rules.edit"),
  "GET /api/rules/:id/permissions": AGENTS,
  "GET /api/rules/:id/run-as": AGENTS,
  "POST /api/rules/:id/run-as/:userId/ask": AGENTS,
  "GET /api/rule-run-as-candidates": AGENTS,
  "POST /api/rule-conversations": AGENTS,
  "POST /api/rules/:id/to-listen": AGENTS,
};

type RuleFire = {
  ruleId: string;
  key: string;
  event: RuleEvent;
  actions?: RuleAction[];
  reason?: string;
  discussion?: string;
  outputs?: StepOutput[];
  wait?: Extract<RuleAction, { type: "wait-message" }>;
  since?: number;
};

export const rulesModule: ModuleManifest = {
  id: RULES_MODULE,
  label: "规则",
  config: { schema: ruleSettings, section: "assistant" },
  description: "业务规则与自动触发，不影响操作审批、成员身份撤回和 Agent 的临时唤醒",
  modelTasks: () => [
    { id: "firstlook", label: "帮你回复判断", lane: "P1", onNoJudge: "run" },
    { id: "first-look:first-look", label: "帮你回复", lane: "P1", onNoJudge: "run" },
    { id: "rule-judge", label: "规则条件判断", lane: "P1", onNoJudge: "run" },
    { id: "rule-judge-replay", label: "规则对比回放", lane: "P3", replayOf: "rule-judge" },
    { id: "rule-check", label: "规则检查动作", lane: "P1", onNoJudge: "run" },
    { id: "rule-compile", label: "编写规则", lane: "P0" },
    { id: "rule-approver", label: "规则审批人判断", lane: "P1" },
  ],
  consumers: consumers.filter(c => !coreConsumerIds.includes(c.id)),
  extends: {
    taskRuleSeeds: [{ skill: "assigned-sweep", parse: input => ruleInputSchema.parse(input) }],
  },
  adopts: { runKinds: ["rule-fire", "rule-script"] },
  runKinds: {
    async "rule-fire"(ctx) {
      const { ruleId, key, event, actions, reason, discussion, outputs, wait, since } = ctx.run.input as RuleFire;
      if (wait) return (await import("./fast.ts")).waitThenAct(ctx.app, { ruleId, key, event, wait, actions: actions ?? [], reason, since: since ?? Date.now() }, ctx.signal, ctx.run);
      return (await import("./engine.ts")).fireAfterWait(ctx.app, ruleId, key, event, actions ? { actions, reason, discussion, outputs } : undefined, ctx.run);
    },
    async "rule-script"(ctx) {
      return (await import("./script.ts")).runScript(ctx.app, ctx.run, ctx.signal);
    },
  },
  // First-level rule jobs can also be ordinary agent runs with the stored rule marker. Wake uses its own kind.
  runInputKeys: ["rule"],
  askHandlers: ["rule-enable"],
  routes: {
    rules,
    sharedPrefix: true,
    legacy: Object.keys(rules).filter(key => !key.split(" ")[1].startsWith("/api/rules/")),
    // The existing HTTP registrar also installs core wake and consent routes; keep that shared call in server.ts.
    register() {},
  },
};
