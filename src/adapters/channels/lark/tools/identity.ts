import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { getRun, addRunEvent } from "../../../../kernel/agent/run/runs.ts";
import { HttpError } from "../../../../core/util.ts";
import { OWNER, userName, identityOwner, activeUser, findUser } from "../../../../core/users.ts";
import { type Tool } from "../../../../kernel/tools/registry.ts";
import { situationOfRun } from "../../../../loops/situations/chat.ts";
import { actingMember } from "../../../../loops/rules/acting.ts";
import { ownerOnly } from "./documents.ts";
import { isLarkImportUrl } from "../../../../context/sources/import.ts";
import type { App } from "../../../../core/app.ts";
import { withBot } from "../bot-context.ts";
import { asRuleLarkUser, asLarkUser } from "../auth/lark-user.ts";
import { commandPath } from "../lark-cli-tools.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { larkActor } from "../lark-cli.ts";

/** Whether a tool uses a personal connection or the bot, or needs the owner's own identity. */
export const LARK_TOOL_IDENTITIES: Readonly<Partial<Record<string, "user" | "bot" | "bot-with-user-read" | "owner">>> = {
  lark_read: "user", lark_write: "user",
  lark_doc_fetch: "user", lark_doc_create: "user", lark_doc_update: "user",
  lark_doc_move: "user", lark_doc_copy: "user", lark_doc_authorize: "user",
  lark_wiki_crawl: "user", import_url: "user",
  lark_message_file: "user", list_lark_chats: "user",
  // Posting uses the bot. Resolving a citation may read a missing Feishu message position.
  lark_send: "bot-with-user-read", lark_card: "bot-with-user-read", request_command_approval: "bot-with-user-read",
  lark_send_file: "bot-with-user-read", lark_react: "bot",
  lark_chat_history: "bot", meeting_suggest: "bot", lark_chat_create: "bot",
  lark_invite: "owner", reply_to_asker: "owner", update_situation: "owner",
  set_lark_subscription: "owner", set_lark_capture_policy: "owner", set_lark_backfill: "owner",
  propose_knowledge_mapping: "owner", save_rule: "owner",
};

export const ruleLarkMember = (ctx: ToolContext) => actingMember(ctx);

export function larkToolIdentity(name: string, args: Record<string, unknown>) {
  if ((name === "lark_doc_fetch" || name === "lark_doc_update") && args.identity === "bot") return "bot";
  if (name === "import_url" && !isLarkImportUrl(String(args.url))) return undefined;
  // Only binding a chat checks the owner's membership with the owner's login; the round's state, title and
  // summary are not Feishu at all, and a 持续跟进 working for a member (knobs.forMember) still writes them.
  if (name === "update_situation" && !args.chat) return undefined;
  return LARK_TOOL_IDENTITIES[name];
}

export async function toolRuleApprover(app: App, entry = "owner") {
  // Tools have no trusted nomination channel. Like commands, "run" defaults to the owner.
  if (entry === "owner" || entry === "run") return OWNER;
  let id: string | null = entry.slice(5);
  if (entry.startsWith("lark:")) {
    const { resolveMention } = await import("../identity/lark-people.ts");
    const person = await resolveMention(app, id);
    id = "all" in person ? null : identityOwner(app, "lark", person.userId);
  }
  if (!id || !activeUser(findUser(app, id))) throw new Error("规则指定的审批人没有可用的 omem 账号");
  return id;
}

export function runWithLarkIdentity(ctx: ToolContext, tool: Tool, args: Record<string, unknown>) {
  const { app, runId } = ctx;
  const owner = ctx.userId;
  const citationRead = LARK_TOOL_IDENTITIES[tool.name] === "bot-with-user-read";
  const userId = ctx.larkUserId ?? (citationRead ? ruleLarkMember(ctx) : null) ?? owner;
  const invoke = () => withBot(ctx.larkBot, () => tool.handler(ctx, args));
  if (userId !== owner) {
    // A rule's agent action names its rule; a 持续跟进 working for a member (knobs.forMember) is its own rule.
    const situation = runId ? situationOfRun(app, runId, owner) : null;
    const ruleId = runId && ((getRun(app, runId).input.rule as { id?: string } | undefined)?.id ?? (situation ? `situation:${situation.contextId}` : undefined));
    if (!ruleId || !runId) throw new HttpError(403, "找不到这次换身份的规则");
    const actor = { userId, ruleId, runId };
    if (citationRead) return asRuleLarkUser(app, actor, invoke, { citationPositionsOnly: true });
    return asRuleLarkUser(app, actor, () => {
      // These tools can use local data in ordinary runs; check the connection up front when delegated.
      if (tool.name === "lark_message_file" || tool.name === "list_lark_chats") ownerOnly(ctx, "messages");
      if (tool.name === "lark_wiki_crawl" && (args.action === "start" || args.action === "continue")) ownerOnly(ctx, "docs");
      if (tool.name === "import_url") ownerOnly(ctx, "docs");
      return invoke();
    }, {
      afterWrite(command) {
        const operation = commandPath(command).join(" ");
        audit(app, userId, "lark.run-as.write", ruleId, { runId, tool: tool.name, operation });
        addRunEvent(app, runId, "status", { text: `以${userName(app, userId)}的身份写入飞书（${operation}）`, actingAs: userId });
      },
    });
  }
  // A new tool that reaches the personal CLI must declare its identity before a switched run can use it.
  if (ctx.larkUserId === undefined && ruleLarkMember(ctx)) {
    return larkActor.run({ app, userId, runId, beforeCall: () => {
      throw new HttpError(403, "本次调用没有声明飞书个人身份，无法在换身份后使用个人登录");
    } }, invoke);
  }
  return asLarkUser(app, userId, invoke, runId);
}
