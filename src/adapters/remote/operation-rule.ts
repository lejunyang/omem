import { z } from "zod";
import { createAsk, registerAskAction } from "../../kernel/asks/asks.ts";
import { currentRules, decide, saveOperationRules, type Operation } from "../../kernel/agent/commands/operation-policy.ts";
import { parsedBody } from "../../kernel/agent/commands/http-gate.ts";
import { audit, requirePerm } from "../../kernel/identity/permissions.ts";
import type { App } from "../../core/app.ts";
import { jsonPattern, operationRuleSchema, type OperationRule } from "../../core/config.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { userName } from "../../core/users.ts";
import { HttpError, newId } from "../../core/util.ts";
import { getRecording, recordingEndpoints, recordingStepLabel } from "./recording/recordings.ts";
import { isPathId, type Endpoint, type Req } from "./recording/requests.ts";

export const proposalSchema = z.object({
  recording_id: z.string().min(1).optional(),
  request_id: z.string().min(1).optional().describe("read_recording part=requests 列出的请求编号"),
  method: z.string().trim().regex(/^[a-z]+$/i).optional(),
  host: z.string().trim().regex(/^[a-z0-9.-]+$/i).optional(),
  path: z.string().startsWith("/").optional().describe("一个具体请求的路径"),
  body: jsonPattern.optional(),
  action: operationRuleSchema.shape.action.default("approve"),
  approver: z.string().regex(/^(caller|owner|user:.+|lark:.+)$/).default("caller").describe("默认 caller，谁发起运行就由谁审批。只有本人明确指定其他审批人时才更改。"),
  title: z.string().trim().min(1).max(1000),
}).refine(a => a.recording_id || a.request_id
  ? !!(a.recording_id && a.request_id) && !a.method && !a.host && !a.path
  : !!(a.method && a.host && a.path), "请指定一段录制和一个请求编号，或指定方法、主机和路径");

async function recordedTarget(app: App, userId: string, recordingId: string, requestId: string) {
  const recording = await getRecording(app, recordingId, userId);
  const list = recordingEndpoints(recording.dir);
  for (const endpoint of list) {
    const request = endpoint.requests.find(r => r.id === requestId);
    if (request) return { list, request, label: recordingStepLabel(recording.dir, request.step) };
  }
  throw new HttpError(400, `录制里没有请求 ${requestId}`);
}

export async function draftOperationRule(app: App, userId: string, input: z.output<typeof proposalSchema>) {
  const recorded = input.recording_id ? await recordedTarget(app, userId, input.recording_id, input.request_id!) : null;
  const method = recorded?.request.method ?? input.method!.toUpperCase();
  const host = recorded?.request.host ?? input.host!;
  const path = recorded?.request.path ?? new URL("https://" + host + input.path!).pathname;
  if (recorded && !/^https?:\/\//i.test(recorded.request.url)) throw new HttpError(400, "请选择 HTTP 或 HTTPS 请求");
  if (host.includes(":")) throw new HttpError(400, "操作规则按主机名匹配，无法限定录制地址中的端口或 IPv6 地址");
  const segments = path.split("/");
  const regex = segments.map(s => isPathId(s) ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
  const displayPath = segments.map(s => isPathId(s) ? "*" : s).join("/");
  const rule = operationRuleSchema.parse({
    id: newId("http"), revision: 1, enabled: true, title: input.title, action: input.action,
    ...(!isToolOwner(userId) && { scope: { members: [userId] } }),
    match: { kind: "http", host, methods: [method], pathRegex: "^" + regex + "$", body: input.body },
    approval: input.action === "approve" ? { approver: input.approver } : undefined,
    recording: recorded ? { id: input.recording_id, requestId: recorded.request.id, step: recorded.request.step } : undefined,
  });
  const check = recorded ? verifyRecording(app, userId, rule, recorded.list, recorded.request).check : null;
  return { rule, method, host, path, displayPath, check, stepLabel: recorded?.label };
}

/** Run the gate's bounded matcher on a single rule without changing the live config.
 * A log action distinguishes a match from default allow and regex budget denial. */
function previewMatcher(app: App, userId: string, rule: OperationRule) {
  const config = { ...app.config, security: { ...app.config.security, operationRules: [{ ...rule, action: "log" as const }] } };
  const preview = Object.assign(Object.create(app), { config });
  return (op: Operation) => {
    const decision = decide(preview, op, { member: userId });
    if (decision.action === "deny") throw new HttpError(400, `核对「${rule.title ?? rule.id}」时正则匹配超限，请缩小条件`);
    return decision.action === "log";
  };
}

function recordedOperation(req: Req) {
  const body = typeof req.sent === "string" ? parsedBody({ body: req.sent }) : req.sent;
  return { kind: "http" as const, method: req.method, url: req.url, body };
}

function verifyRecording(app: App, userId: string, rule: OperationRule, list: Endpoint[], target: Req) {
  const matches = previewMatcher(app, userId, rule);
  const requests: Operation[] = [];
  let reads = 0, noise = 0;
  let hitTarget = false;
  for (const endpoint of list) {
    for (const req of endpoint.requests) {
      const read = req.method === "GET" || req.method === "HEAD";
      if (read) reads++;
      if (endpoint.noise) noise++;
      if (!/^https?:\/\//i.test(req.url)) continue;
      const op = recordedOperation(req);
      if (!matches(op)) continue;
      if (read || endpoint.noise) throw new HttpError(400, `规则命中${read ? "读请求" : "噪声请求"} ${req.id}，请重新选择或收窄条件`);
      requests.push(op);
      if (req === target) hitTarget = true;
    }
  }
  if (!hitTarget) throw new HttpError(400, "规则未命中所选请求，请核对请求体字段条件");
  return { check: { matched: requests.length, reads, noise }, requests };
}

export async function proposeOperationRule(app: App, userId: string, runId: string | null, input: z.output<typeof proposalSchema>) {
  await requirePerm(app, userId, "browser.rules.suggest");
  if (input.recording_id) await requirePerm(app, userId, "desktop.control");
  const { rule, method, host, path, displayPath, check, stepLabel } = await draftOperationRule(app, userId, input);
  const decider = (await hostAccount(app)).userId;
  const by = input.approver === "caller" ? "发起人" : input.approver === "owner" ? "本人" : input.approver;
  const action = { approve: `要${by}批准`, deny: "拒绝请求", allow: "放行请求", log: "记录后放行" }[rule.action];
  const source = rule.recording;
  const where = source?.step ? `第 ${source.step} 步${stepLabel ? `「${stepLabel}」` : ""}` : "未关联操作步骤";
  return createAsk(app, {
    runId: userId === decider ? runId : null, userId: decider, question: [
      userId !== decider && `${await userName(app, userId)} 提议，仅用于该成员。`,
      `启用「${rule.title}」吗？`,
      `在 ${host} 上调用 \`${method} ${displayPath}\` 时，${action}。`,
      input.body && `仅当请求体字段 \`${input.body.jsonPath}\` 匹配正则 \`${input.body.regex}\` 时生效。`,
      source && `录制 ${source.id}，${where}，请求 ${source.requestId}。`,
      check ? `核对了整段录制：命中所选请求，共命中 ${check.matched} 次。读请求 ${check.reads} 个、噪声请求 ${check.noise} 个，均未命中。` : "按指定的方法、主机和路径起草，未经录制核对。",
      source ? "启用后排在覆盖该接口的放行规则之前。两条规则都限定正文时，用录制中命中的请求核对。可在设置 → 安全 → 操作规则中删除。"
        : "启用后排在覆盖指定接口的放行规则之前。缺少请求正文时，可能重叠的放行规则也按此顺序处理。可在设置 → 安全 → 操作规则中删除。",
    ].filter(Boolean).join("\n\n"),
    options: [{ label: "启用" }, { label: "不用" }], allowText: false,
    context: { handler: "operation-rule-enable", rule, path, proposer: userId, sourceRun: runId },
  });
}

registerAskAction("operation-rule-enable", async (app, ask, context) => {
  if (ask.answeredBy !== ask.userId) throw new HttpError(403, "只有指定决策人可以确认操作规则");
  await requirePerm(app, ask.userId, "settings.security.edit");
  const userId = String(context.proposer ?? ask.userId);
  if (ask.choice === 1) return "已放弃草稿。";
  if (ask.choice !== 0) throw new HttpError(400, "请选择启用或不用");
  const rule = operationRuleSchema.parse(context.rule);
  const m = rule.match;
  if (m.kind !== "http") throw new HttpError(400, "请选择网页请求规则");
  const rules = currentRules(app).slice();
  await requirePerm(app, userId, "browser.rules.suggest");
  if (rule.recording) await requirePerm(app, userId, "desktop.control");
  const recorded = rule.recording && await recordedTarget(app, userId, rule.recording.id, rule.recording.requestId);
  const requests = recorded
    ? verifyRecording(app, userId, rule, recorded.list, recorded.request).requests
    : [{ kind: "http" as const, method: m.methods![0]!, url: "https://" + m.host + String(context.path) }];
  const before = rules.findIndex(existing => {
    const match = existing.match;
    if (existing.action !== "allow" || match.kind !== "http") return false;
    // An unrestricted draft covers any body the allow rule accepts at this URL.
    const matches = previewMatcher(app, userId, { ...existing, enabled: true, scope: undefined,
      match: recorded && m.body ? match : { ...match, body: undefined } });
    return requests.some(matches);
  });
  rules.splice(before < 0 ? rules.length : before, 0, rule);
  await saveOperationRules(app, rules);
  await audit(app, ask.userId, "operation.rules", "security", { proposer: userId, ruleId: rule.id, recording: rule.recording, askId: ask.id });
  return `已启用「${rule.title}」。`;
});
