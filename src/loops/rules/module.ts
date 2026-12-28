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

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "rules.space.view": true; "rules.space.edit": true; "rules.own": true; "rules.own.ai": true; "rules.delegation.use": true }
}

const rules: Record<string, RouteRule> = {
  // Theirs to see and delete also after the permission is taken back (members/personal.ts).
  "GET /api/rules/personal": "handler",
  "DELETE /api/rules/personal/:id": "handler",
  "POST /api/rules/personal": cap("rules.own"),
  "PUT /api/rules/personal/:id": cap("rules.own"),
  "POST /api/rules/personal/test": cap("rules.own"),
  "POST /api/rules/personal/replay": cap("rules.own"),
  "POST /api/rules/personal/draft": cap("rules.own.ai"),
  "GET /api/members/:id/rules": "owner",
  "GET /api/rules": "handler",
  "GET /api/rules/:id": "handler",
  "POST /api/rules": "handler",
  "PUT /api/rules/:id": "handler",
  "DELETE /api/rules/:id": "handler",
  "POST /api/rules/draft": cap("rules.edit"),
  "POST /api/rules/test": cap("rules.edit"),
  "POST /api/rules/replay": cap("rules.edit"),
  // The editor checks what a rule it may edit needs from Feishu; the handler checks that rule (rules/access.ts).
  "GET /api/rules/:id/permissions": cap("rules.edit"),
  "GET /api/rules/:id/run-as": AGENTS,
  "POST /api/rules/:id/run-as/:userId/ask": AGENTS,
  "GET /api/rule-run-as-candidates": AGENTS,
  // Picking a captured group as the rule's destination, offered to whoever edits instance rules.
  "POST /api/rule-conversations": cap("rules.edit"),
  "POST /api/rules/:id/to-listen": AGENTS,
};

type RuleFire = {
  ruleId: string;
  key: string;
  event: RuleEvent;
  actions?: RuleAction[];
  reason?: string;
  discussion?: string;
  items?: string[];
  outputs?: StepOutput[];
  wait?: Extract<RuleAction, { type: "wait-message" }>;
  since?: number;
};

export const rulesModule: ModuleManifest = {
  id: RULES_MODULE,
  label: "规则",
  capabilities: {
    "rules.space.view": ["space", "看空间规则", "看这个共享空间的规则摘要，看不到全局规则。给了“看所有规则”就不用再给。", { explicitOnly: true }],
    "rules.space.edit": ["space", "改空间规则", "一起编辑这个共享空间的普通规则。全局规则、脚本和执行身份改不了，启用要主人确认。", { explicitOnly: true, denyOnMirror: true }],
    "rules.own": ["global", "管自己的规则", "他能看到的群消息、文档、事项、指标和自己的运行有了动静，或者到了时间，就通知他自己。不调用 AI，也不用你确认。", { explicitOnly: true }],
    "rules.delegation.use": ["global", "在规则中申请使用成员账号", "个人规则列出成员和用途，账号持有人同意后才能切换。改用途、撤回或满 30 天后要重新授权。", { explicitOnly: true }],
    "rules.own.ai": ["global", "自己的规则里用 AI", "他自己的规则可以交给助手或自己的关注、请模型判断，也能用一句话写规则。用他的 AI 账号，算在他每天的次数里；要先给“管自己的规则”。", { explicitOnly: true }],
  },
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
  toolGroups: [{ id: "personal-rules", label: "我的规则", capability: "rules.own", doc: "owner", tools: ["personal_rules"] }],
  consumers: consumers.filter(c => !coreConsumerIds.includes(c.id)),
  extends: {
    taskRuleSeeds: [{ skill: "assigned-sweep", parse: input => ruleInputSchema.parse(input) }],
  },
  adopts: { runKinds: ["rule-fire", "rule-script"] },
  runKinds: {
    async "rule-fire"(ctx) {
      const { ruleId, key, event, actions, reason, discussion, outputs, items, wait, since } = ctx.run.input as RuleFire;
      if (wait) return (await import("./fast.ts")).waitThenAct(ctx.app, { ruleId, key, event, wait, actions: actions ?? [], reason, since: since ?? Date.now() }, ctx.signal, ctx.run);
      return (await import("./engine.ts")).fireAfterWait(ctx.app, ruleId, key, event, actions ? { actions, reason, discussion, outputs, items } : undefined, ctx.run);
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
