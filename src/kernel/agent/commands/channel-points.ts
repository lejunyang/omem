import type { App } from "../../../core/app.ts";
import type { Ask } from "../../asks/asks.ts";
import { extensions, registeredExtensions } from "../../modules/extension-points.ts";
import type { GateContext, PreRequest } from "../command-gate/requests.ts";

export type CommandInstallation = { root: string; binary: string; script: string };
export type CommandMount = { command: string; installation(): CommandInstallation };
export type LoginTrouble = {
  command: string;
  loginGone(app: App, userId: string): string | undefined | Promise<string | undefined>;
};

/** What a settled approval card shows: the ask's context and how it ended (the channel draws it). */
export type CommandCardState = { context: GateContext; runId: string | null; state?: { kind: "approved" | "declined" | "expired"; by?: string; text?: string | null } };

/**
 * Approval cards of the command rules (command-gate.ts): who the owner is on the channel, the approver's own
 * card, a pre-request's card in the business chat and the card once its ask is settled. The ask itself and
 * every decision stay in the kernel; the web answers it without any of these.
 */
export type CommandApprovals = {
  /** A pre-request approver: the id the card @s and the ids whose clicks count. Throws when he cannot approve on the card. */
  approverIds(app: App, userId: string, name: string, bot: string | null): { lark: string; larkIds: string[] } | Promise<{ lark: string; larkIds: string[] }>;
  /** Holders of a command login who belong to the guest's group. */
  guestApprovers(app: App, chatId: string, bot: string | null, users: string[]): Promise<PreRequest["approvers"]>;
  /** The approver's card for an ask that has his id; marks the ask sent and records who may press it. */
  send(app: App, askId: string, context: GateContext, runId: string | null): Promise<void>;
  /** A pre-request's card in the business chat. When it cannot be posted the ask is cancelled and this throws. */
  sendPre(app: App, a: { askId: string; context: GateContext; runId: string; chatId: string; target: { chatId?: string; replyTo?: string; inThread?: boolean };
    bot: string | null; mentions: PreRequest["approvers"]; allowed: string[] }): Promise<{ messageId: string }>;
  /** The card once its ask is settled (answered on the web, on the card, or expired). */
  close(app: App, ask: Ask, context: GateContext): Promise<void>;
  /** A rule's `<channel>:<name>` approver as the channel knows him (see `approverByName`). Throws when it cannot tell who. */
  approverByName?(app: App, name: string): Promise<ApproverPerson>;
};

/** Who a rule's `<channel>:<name>` approver is on the channel: his id there and his name, or everyone. */
export type ApproverPerson = { name: string; userId: string } | { all: true };

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    commandMounts: CommandMount;
    loginTroubles: LoginTrouble;
    commandApprovals: CommandApprovals;
  }
}

export const commandMountHandlers = (): CommandMount[] => extensions("commandMounts");
export const loginTroubleHandlers = (): LoginTrouble[] => extensions("loginTroubles");
export const commandApprovals = (): CommandApprovals | undefined => extensions("commandApprovals")[0];

/**
 * The owner's id on the channel's main bot, read from its configuration. It says who the owner is and posts
 * nothing, so it is asked even while the channel module is off: an approver a rule names by his channel name
 * is still the owner then, and the web still offers him the wider grants. Hence it is registered here, apart
 * from the module-gated handlers above, by the channel's code (which is loaded either way).
 */
let ownerIdOf: ((app: App) => string | undefined) | null = null;
export function registerApprovalOwner(fn: (app: App) => string | undefined) {
  ownerIdOf = fn;
}
export const approvalOwnerId = (app: App): string | undefined => ownerIdOf?.(app);

/**
 * A rule's `<channel>:<name>` approver, asked of the registered channel with its module off too, as the tool
 * rules' approver is (kernel/tools/channel-points.ts): who approves is judged on the people omem keeps, so
 * switching the channel off neither hands the approval to the owner nor reaches out to the channel (its bot is
 * not connected then). Rejects when the channel cannot tell who it is, or none is loaded.
 */
export function approverByName(app: App, name: string): Promise<ApproverPerson> {
  const channel = registeredExtensions("commandApprovals").find((r) => r.handler.approverByName)?.handler;
  return channel?.approverByName ? channel.approverByName(app, name) : Promise.reject(new Error("没有加载聊天渠道"));
}
