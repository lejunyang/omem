import { z } from "zod";
import { jsonPathPattern } from "../base/json-path.ts";
import { protectedCommandsSchema } from "../base/protected-commands.ts";

/**
 * One command rule (docs/v2/kernel/command-gate.md). `approver`: `owner`, `user:<omem user id>`,
 * `lark:<Feishu name or email>`, or `run` (the run names one of `approvers` in OMEM_APPROVER).
 */
export const commandRuleSchema = z
  .object({
    command: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, "命令名只能是可执行文件名（字母、数字、. _ + -），不带路径"),
    args: z.string().max(2000).default(""),
    action: z.enum(["approve", "deny", "allow"]).default("approve"),
    approver: z.string().trim().max(200).default("owner"),
    approvers: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
    waitSeconds: z.number().int().min(5).max(300).default(90),
    expireHours: z.number().min(0.1).max(168).default(24),
    reuse: z.enum(["once", "window"]).default("once"),
    note: z.string().max(1000).default(""),
  })
  .superRefine((r, ctx) => {
    try {
      new RegExp(r.args);
    } catch (e) {
      ctx.addIssue({ code: "custom", path: ["args"], message: `参数模式不是有效的正则：${(e as Error).message}` });
    }
    if (!/^(owner|caller|run|user:.+|lark:.+)$/.test(r.approver)) ctx.addIssue({ code: "custom", path: ["approver"], message: "审批人要写 owner、caller、run、user:<用户 id> 或 lark:<名字或邮箱>" });
    for (const a of r.approvers) if (!/^(owner|user:.+|lark:.+)$/.test(a)) ctx.addIssue({ code: "custom", path: ["approvers"], message: `名单里的「${a}」要写 owner、user:<用户 id> 或 lark:<名字或邮箱>` });
  });
export type CommandRule = z.infer<typeof commandRuleSchema>;

const pattern = z.string().max(2000).refine(s => { try { new RegExp(s); return true; } catch { return false; } }, "无效的正则表达式");
const names = z.array(z.string().min(1).max(200)).max(200);
export const jsonPattern = z.object({ jsonPath: z.string().max(500).regex(jsonPathPattern), regex: pattern }).strict();
export const operationScopeSchema = z.object({ members: names.optional(), roles: names.optional(), spaces: names.optional(), backends: names.optional(),
  guest: z.literal(true).optional(), guestSpec: z.string().min(1).optional(),
  skill: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional() }).strict();
export const operationRuleSchema = z.object({
  id: z.string().min(1).max(200), revision: z.number().int().positive(), enabled: z.boolean(), title: z.string().max(1000).optional(),
  scope: operationScopeSchema.optional(),
  match: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("command"), executable: z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/), subcommand: names.optional(),
      argv: z.array(z.object({ index: z.number().int().nonnegative(), regex: pattern })).max(100).optional(), argsRegex: pattern.optional() }).strict(),
    z.object({ kind: z.literal("http"), source: z.enum(["agent", "executor", "browser"]).optional(), methods: names.optional(), host: z.string().max(255).regex(/^(?:\*\.)?[a-zA-Z0-9.-]+$/), pathRegex: pattern.optional(), body: jsonPattern.optional() }).strict(),
    z.object({ kind: z.literal("file"), operations: z.array(z.enum(["read","write","delete","rename"])).min(1), pathRegex: pattern }).strict(),
    z.object({ kind: z.literal("tool"), server: z.string().optional(), name: z.string().min(1), args: z.array(jsonPattern).max(100).optional() }).strict(),
  ]),
  action: z.enum(["allow","deny","approve","log"]),
  whenPresent: z.enum(["ask", "default"]).optional(),
  recording: z.object({ id: z.string(), requestId: z.string(), step: z.number().int().nullable() }).optional(),
  approval: z.object({ approver: z.string().regex(/^(owner|caller|run|user:.+|lark:.+)$/).optional(), waitSeconds: z.number().int().min(1).max(300).optional(),
    expiresSeconds: z.number().int().min(1).max(604800).optional(), approvers: names.optional(), reuse: z.enum(["once","window"]).optional() }).optional(),
  pack: z.object({ name: z.string(), version: z.string(), ruleId: z.string() }).optional(),
});
export type OperationRule = z.infer<typeof operationRuleSchema>;
export const operationRulesSchema = z.array(operationRuleSchema).max(200).refine(rs => new Set(rs.map(r => r.id)).size === rs.length, "规则 id 重复");
export function migrateCommands(rules: CommandRule[]): OperationRule[] {
  return rules.map((r, i) => ({ id: `command-${i+1}`, revision: 1, enabled: true, title: r.note,
    match: { kind: "command", executable: r.command, argsRegex: r.args }, action: r.action,
    approval: { approver: r.approver, approvers: r.approvers, waitSeconds: r.waitSeconds, expiresSeconds: Math.round(r.expireHours*3600), reuse: r.reuse } }));
}
export function legacyCommand(r: OperationRule): CommandRule | undefined {
  const m = r.match;
  if (m.kind !== "command" || !r.enabled || r.scope || r.pack || m.argv || m.subcommand || r.action === "log" || (r.approval?.waitSeconds ?? 90)<5 || (r.approval?.expiresSeconds ?? 86400)<360) return;
  return { command: m.executable, args: m.argsRegex ?? "", action: r.action, note: r.title ?? "", approver: r.approval?.approver ?? "owner",
    approvers: r.approval?.approvers ?? [], waitSeconds: r.approval?.waitSeconds ?? 90, expireHours: (r.approval?.expiresSeconds ?? 86400)/3600, reuse: r.approval?.reuse ?? "once" };
}

export const egressSchema = z.object({
  mode: z.enum(["strict-only", "all-sandboxed", "off"]).default("strict-only"),
  default: z.enum(["allow","approve","deny"]).default("allow"),
  tunnelWhenUnsure: z.enum(["allow","approve","deny"]).default("allow"),
  inspect: z.array(z.string().max(253).regex(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i)).max(32).default([]),
  waitSeconds: z.number().int().min(1).max(300).default(90),
});

export const securityFields = {
  credentials: z.object({
    lending: z.enum(["auto", "confirm", "off"]).default("auto"),
    /**
     * With lending "auto": a member's declared read-only command uses their own login first; when it
     * gives nothing usable (no login, expired, no permission) they are asked to authorize and the
     * owner's login (if lent to them) answers now — without the precheck that they could read it.
     */
    ownerFallback: z.boolean().default(false),
    /**
     * With lending "auto": a member without a Git login of their own clones, fetches and hands coding work over on the
     * owner's (this machine's) Git, with the commits in the member's name (agent/git/owner-git.ts). Their own login goes first.
     */
    ownerGit: z.boolean().default(true),
    confirm: z.object({ inviteAsOwner: z.boolean().default(false) }).default({ inviteAsOwner: false }),
  }).default({ lending: "auto", ownerFallback: false, ownerGit: true, confirm: { inviteAsOwner: false } }),
  /**
   * omem tools an agent may only use with the owner's OK (e.g. lark_send, apply_code_run, forget):
   * the call waits for approval on a card or in the web, a refusal's reason goes back to the agent.
   */
  /**
   * Tools that need the owner (agents/approval-ladder.ts): `tools` wait for an OK every time; `report`
   * run and the owner is told afterwards. After `promoteAfter` approvals in a row of a tool in `tools`
   * the owner is asked once whether it may move to `report` (0: never asked).
   */
  approvals: z
    .object({ tools: z.array(z.string()).default([]), report: z.array(z.string()).optional(), promoteAfter: z.number().int().min(0).max(100).optional(), waitSeconds: z.number().int().min(0).max(50).default(40) })
    .default({ tools: [], waitSeconds: 40 }),
  /** Questions, suggestions and approvals nobody answered for this many days lapse (agents/ask-expiry.ts); 0 keeps them. */
  asks: z.object({
    staleDays: z.number().int().min(0).max(365).default(7),
    /** 助手在事项上主动来问的（下一步、会议结果、临期预查）过几天没理就收起；不会比 staleDays 更久。 */
    offerDays: z.number().int().min(1).max(365).default(3),
  }).default({ staleDays: 7, offerDays: 3 }),
  /**
   * Commands an agent's processes may not run unchecked (docs/v2/kernel/command-gate.md): a wrapper of the
   * same name in front of PATH asks omem first. Only the owner changes this (PUT /api/security/operation-rules).
   */
  security: z.object({ protectedCommands: protectedCommandsSchema.optional(), egress: egressSchema.optional(), operationRules: operationRulesSchema.optional(), commandRules: z.array(commandRuleSchema).max(200).optional() }).default({}).transform(s => {
    const operationRules = s.operationRules ?? migrateCommands(s.commandRules ?? []);
    return { protectedCommands: s.protectedCommands ?? [], egress: s.egress ?? egressSchema.parse({}), operationRules, commandRules: operationRules.flatMap(r => legacyCommand(r) ?? []) };
  }),
};
