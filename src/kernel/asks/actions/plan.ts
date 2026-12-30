import type { App } from "../../../core/app.ts";
import { activeUser, canWrite, findUser } from "../../../core/users.ts";
import { HttpError, sameJson, stableJson } from "../../../core/util.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { ToolContext } from "../../tools/context.ts";
import { createHash } from "node:crypto";
import { redactRecordedJwts, sensitiveKey } from "../../base/network-redaction.ts";
import { operations, type CardOperation } from "./schema.ts";

export type CardScope = {
  userId: string; spaceId: string; chats: string[];
  itemId?: string; sourceRefs?: string[]; module?: string;
};
export type PreparedCall = CardOperation & { identity: string; effect: string; policy: string; binding?: string; extraApproval?: string };
export type CardPlan = { scope: CardScope; calls: PreparedCall[]; expires: number };
export type CardOrigin = { kind: "notice" | "ask" | "next"; id: string; option: number };
export type ChannelReview = { args?: Record<string, unknown>; effect: string; binding?: string; identity?: string };
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    cardTools: {
      confirmDiscovered(name: string): boolean;
      prepare(app: App, scope: CardScope, op: CardOperation, runId: string | null): Promise<PreparedCall>;
      execute(app: App, scope: CardScope, op: PreparedCall, runId: string, stepId?: string): Promise<{ text: string; isError: boolean; pendingApproval?: boolean }>;
      validate(app: App, plan: CardPlan, origin: CardOrigin, runId: string): Promise<void>;
      finish(app: App, plan: CardPlan, origin: CardOrigin, runId: string, summary: string, completed: boolean): Promise<void>;
    };
    cardChannelReview: (ctx: ToolContext, op: CardOperation) => Promise<ChannelReview | undefined>;
  }
}

export function cardTools() {
  const tools = extensions("cardTools")[0];
  if (!tools) throw new HttpError(409, "卡片操作模块未开启");
  return tools;
}

export async function planAccess(app: App, scope: CardScope) {
  if (!activeUser(await findUser(app, scope.userId)) || !await canWrite(app, scope.userId, scope.spaceId))
    throw new HttpError(403, "操作人无权在这个空间执行");
}

function hasCredentials(value: unknown): boolean {
  if (typeof value === "string") return redactRecordedJwts(value) !== value || /(?:\bBearer\s+\S+|[?&](?:access_token|password|api_key|secret)=|\b(?:cookie|authorization):\s*\S+)/i.test(value);
  return !!value && typeof value === "object" && Object.entries(value).some(([k, v]) => sensitiveKey(k) || hasCredentials(v));
}

export async function prepareCard(app: App, scope: CardScope, input: CardOperation[]): Promise<CardPlan> {
  const requests = operations.unwrap().parse(input);
  await planAccess(app, scope);
  const calls: PreparedCall[] = [];
  for (const op of requests) {
    if (hasCredentials(op.args)) throw new HttpError(400, "不能把登录凭据写进卡片");
    if (calls.at(-1)?.extraApproval) throw new HttpError(400, "另需审批的操作请放在最后，后续动作等有了结果再定");
    const call = await cardTools().prepare(app, scope, op, null);
    if (calls.some(x => x.tool === call.tool && sameJson(x.args, call.args))) throw new HttpError(400, "同一个操作不能重复提交");
    calls.push(call);
  }
  const plan = { scope, calls, expires: Date.now() + 86_400_000 };
  if (Buffer.byteLength(planText(plan)) > 6800) throw new HttpError(400, "操作详情超出卡片容量，请拆开确认");
  return plan;
}

// The preview always includes canonical arguments. Never render arguments as active Markdown.
const literal = (s: string) => s.replace(/[`<>\u202a-\u202e\u2066-\u2069]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
export function planText(plan: CardPlan) {
  return [`确认后按顺序执行一次 · 空间 ${literal(plan.scope.spaceId)}`, ...plan.calls.map((o, i) =>
    `${i + 1}. ${literal(o.effect)}（${o.identity} · ${o.tool}）${o.extraApproval ? "，还需" + literal(o.extraApproval) : ""}\n\n\`\`\`json\n${literal(JSON.stringify(o.args, null, 2))}\n\`\`\``)].join("\n\n");
}

export function checkPlans(plans: (CardPlan | undefined)[]) {
  if (plans.reduce((n, p) => n + (p ? Buffer.byteLength(planText(p)) : 0), 0) > 11000)
    throw new HttpError(400, "选项中的操作太多，卡片无法完整显示，请分开提交");
}

export function checkPlan(plan: CardPlan, by: string) {
  if (!plan || plan.scope.userId !== by || !Number.isFinite(plan.expires) || plan.expires <= Date.now())
    throw new HttpError(409, "操作人已变化或确认已过期，请重新核对");
  cardTools();
}

export const planId = (plan: CardPlan) => createHash("sha256").update(stableJson(plan)).digest("hex");
