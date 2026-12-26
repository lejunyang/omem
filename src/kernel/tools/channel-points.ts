// What the tool path asks of a chat channel (docs/v2/restructure/channels.md 2.6): which of its identities a
// tool call uses, who a rule's `<channel>:<name>` approver is, the call run as that identity, a post the host
// makes on a tool's behalf, and whether the chats an ingest cites are its person's. Feishu registers them
// (src/adapters/channels/lark/hooks/tools.ts).
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER, activeUser, findUser } from "../../core/users.ts";
import { extensions, registeredExtensions } from "../modules/extension-points.ts";
import type { ToolContext } from "./context.ts";
import type { Tool } from "./registry.ts";

/** Whether a tool uses a personal connection or the bot, or needs the owner's own identity. */
export type ToolIdentity = "user" | "bot" | "bot-with-user-read" | "owner";

export type ToolIdentities = {
  channel: string;
  /** The identity this call uses, its arguments considered; undefined: none of the channel's. */
  identityOf(name: string, args: Record<string, unknown>): ToolIdentity | undefined;
  /** A rule's `<channel>:<name>` approver: the omem user that person is, or null. */
  approver(app: App, name: string): Promise<string | null>;
  /** The call, run as the identity the context names (`larkUserId`, the rule's member) or as its caller. */
  run(ctx: ToolContext, tool: Tool, args: Record<string, unknown>): ReturnType<Tool["handler"]>;
};

/** A text the host posts as the bot into one of the channel's chats on a tool's behalf (a flow's reconcile draft). */
export type ToolPost = {
  channel: string;
  text(ctx: ToolContext, chat: string, text: string): Promise<string>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    toolIdentities: ToolIdentities;
    toolPosts: ToolPost;
    /** Refuses (throws) when the chats an ingest's new item or notice cites are not its person's; other refs are not its to judge. */
    ownersChats: (ctx: ToolContext, refs: string[]) => Promise<void>;
  }
}

/**
 * Asked of the registered channel, its module off included: a channel switched off keeps saying which of its
 * identities a call uses, and the call still runs as that person, as it did before the channel was a module.
 * Code outside the channel may reach its personal command line during any call, and a call made outside the
 * person's identity would run on the owner's login. With no channel registered a call uses none and runs as it is.
 */
const identities = (): ToolIdentities | undefined => registeredExtensions("toolIdentities")[0]?.handler;

export const toolChannelIdentity = (name: string, args: Record<string, unknown>): ToolIdentity | undefined => identities()?.identityOf(name, args);

export function runWithChannelIdentity(ctx: ToolContext, tool: Tool, args: Record<string, unknown>) {
  const channel = identities();
  return channel ? channel.run(ctx, tool, args) : tool.handler(ctx, args);
}

/** A tool rule's approver: `owner` or `run` (tools have no trusted nomination channel), `user:<id>`, or a channel's `<channel>:<name>`. */
export async function toolRuleApprover(app: App, entry = "owner") {
  // Tools have no trusted nomination channel. Like commands, "run" defaults to the owner.
  if (entry === "owner" || entry === "run") return OWNER;
  let id: string | null = entry.slice(5);
  const channel = identities();
  if (channel && entry.startsWith(`${channel.channel}:`)) id = await channel.approver(app, entry.slice(channel.channel.length + 1));
  // No channel loaded: its `<channel>:<name>` names no one here, never the omem user who happens to have that id.
  else if (!channel && !entry.startsWith("user:") && entry.includes(":")) id = null;
  if (!id || !activeUser(await findUser(app, id))) throw new Error("规则指定的审批人没有可用的 omem 账号");
  return id;
}

/** Posts as the bot of the channel that is on; none: the step fails, it is not taken as sent. */
export function channelPost(ctx: ToolContext, chat: string, text: string): Promise<string> {
  const channel = extensions("toolPosts")[0];
  if (!channel) return Promise.reject(new HttpError(503, "没有可用的渠道发送：聊天渠道没有打开"));
  return channel.text(ctx, chat, text);
}

/**
 * The chats an ingest cites, judged by each registered channel, its module off included: the messages it captured
 * stay citable after it is switched off, and the check reads only what omem keeps.
 */
export async function checkOwnersChats(ctx: ToolContext, refs: string[]) {
  for (const { handler } of registeredExtensions("ownersChats")) await handler(ctx, refs);
}
