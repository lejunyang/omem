import type { App } from "../../core/app.ts";
import { extensions, extend } from "../../kernel/modules/extension-points.ts";
import type { Said } from "./context.ts";
import type { ChatBot } from "./conditions.ts";
import type { PermissionReport } from "./permissions.ts";
import type { Rule, RuleAction, RuleEvent } from "./types.ts";

/** 为谁做、用谁的个人登录、谁能决定；调用方分别给出，不从触发消息推人。 */
export type RuleChannelIdentity = { userId: string; loginUserId: string; decisionUserId: string };
export type RuleMeetingRequest = Extract<RuleAction, { type: "meeting-bot" }> & {
  ruleId: string; ruleName: string; ruleDescription: string; ruleSpace?: string;
};
export type RuleForwardTarget = { chatId: string; name: string; kind: "group" | "p2p" };
export type RulePermissionInput = Pick<Rule, "trigger" | "actions" | "enabled"> & { spaceId?: string };
export type RuleWatchOptions = Pick<Extract<RuleAction, { type: "watch" }>, "spec" | "on" | "pattern" | "reply"> & { note?: string };

/** 动作分别登记：没有实现的能力没有处理者，第三波调用方按渠道和动作取。 */
export type RuleActionMethods = {
  "invite-bot": (app: App, identity: RuleChannelIdentity, chatId: string) => Promise<void>;
  capture: (app: App, identity: RuleChannelIdentity, chatId: string, name: string) => Promise<number>;
  "meeting-bot": (app: App, identity: RuleChannelIdentity, request: RuleMeetingRequest, event: RuleEvent) => Promise<string>;
  /** 只解析转发目标；文本、去重和发送仍由规则环节负责。 */
  forward: (app: App, identity: RuleChannelIdentity, label: string, target: RuleForwardTarget, person?: { id: string; name: string }) => Promise<{ chatId: string; note: string }>;
  /** 把群之后的消息交给一个处理者（规则动作“交给处理者”）。 */
  watch: (app: App, identity: RuleChannelIdentity, chatId: string, options: RuleWatchOptions) => Promise<void>;
};
export type RuleActionKind = keyof RuleActionMethods;
export type RuleActionHandler = {
  [P in RuleActionKind]: { id: string; label: string; type: P; execute: RuleActionMethods[P] }
}[RuleActionKind];

export type RuleContextChannel = {
  id: string;
  label: string;
  /** 文档规则里的链接是否指向这篇文档；同步匹配。 */
  matchesDoc?(app: App, link: string, token: string): boolean | Promise<boolean>;
  /** 这个链接指向的文档在 omem 里的材料 id；还没收进来是 null。 */
  docSource?(app: App, link: string): string | null | Promise<string | null>;
  /** 本机采集账号看到的群机器人；读不到时返回 null。 */
  chatBots?(app: App, chatId: string, replay?: Map<string, ChatBot[] | null>): Promise<ChatBot[] | null>;
  /** 外部应用是不是主机器人的应用；不包含额外机器人。 */
  isOwnApp?(app: App, externalId: string): boolean;
  /** 这台有没有配主机器人的应用；没有时“群里有没有自己的机器人”保持未知。 */
  hasOwnApp?(app: App): boolean;
  /** 本机采集账号在采集消息里的发送人 id。 */
  capturedOwnerId?(): Promise<string | undefined>;
  capturedGuest?(app: App, senderId: string | null): boolean | Promise<boolean>;
  /** 最近记录的会议，按原采集顺序和条数返回。 */
  recentMeetings?(app: App, limit: number): RuleEvent[] | Promise<RuleEvent[]>;
  /** fromCli 的只读讨论列表；存储合并和参与判断仍由规则环节负责。 */
  discussion(app: App, identity: RuleChannelIdentity, chatId: string, topicId: string | null, sinceMs: number): Promise<Said[]>;
  /** 没有个人登录时不推进快速规则的时间窗。 */
  searchAvailable?(app: App, identity: RuleChannelIdentity): Promise<boolean>;
  /** 等待步骤只读列消息；匹配、最新一条和超时仍由规则环节判断。 */
  waitMessages?(app: App, identity: RuleChannelIdentity, chatId: string, sinceMs: number, endMs: number): Promise<Said[]>;
  /** 快速规则按词和时间窗搜索，返回已有规则事件结构。 */
  search(app: App, identity: RuleChannelIdentity, queries: string[], sinceMs: number, endMs: number): Promise<RuleEvent[]>;
};
export type RulePermissionCheck = {
  id: string;
  label: string;
  check(app: App, identity: RuleChannelIdentity, rule: RulePermissionInput): Promise<PermissionReport>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    ruleActions: RuleActionHandler;
    ruleContext: RuleContextChannel;
    permissionChecks: RulePermissionCheck;
  }
}

export function registerRuleAction(module: string, handler: RuleActionHandler) {
  extend(module, "ruleActions", handler);
}

export function ruleActions(): RuleActionHandler[] {
  return extensions("ruleActions");
}

export function ruleAction<K extends RuleActionKind>(id: string, type: K): Extract<RuleActionHandler, { type: K }> | null {
  return ruleActions().find((handler): handler is Extract<RuleActionHandler, { type: K }> => handler.id === id && handler.type === type) ?? null;
}

export function registerRuleContext(module: string, channel: RuleContextChannel) {
  extend(module, "ruleContext", channel);
}

export function ruleContexts(): RuleContextChannel[] {
  return extensions("ruleContext");
}

export function ruleContext(id: string): RuleContextChannel | null {
  return ruleContexts().find(channel => channel.id === id) ?? null;
}

/** 渠道的自有应用判断；没有处理者或这台没配自己的应用时为 undefined，条件保持未知。 */
export function ownAppCheck(app: App, channel: RuleContextChannel | null): ((externalId: string) => boolean) | undefined {
  if (!channel?.isOwnApp || channel.hasOwnApp?.(app) === false) return undefined;
  return externalId => channel.isOwnApp!(app, externalId);
}

export function registerPermissionCheck(module: string, check: RulePermissionCheck) {
  extend(module, "permissionChecks", check);
}

export function permissionChecks(): RulePermissionCheck[] {
  return extensions("permissionChecks");
}

export function permissionCheck(id: string): RulePermissionCheck | null {
  return permissionChecks().find(check => check.id === id) ?? null;
}
