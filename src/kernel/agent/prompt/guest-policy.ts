import { z } from "zod";
import { CODE_STARTERS, declaredGroupTools, expandTools, ROLE_TOOLS, WEB_TOOL_NAMES } from "../../../agents/tool-help.ts";
import { tools } from "../../tools/registry.ts";

/** The guest commands understood by the chat loop, including its specific refusals. */
export const guestCommands = new Set(["help", "stop", "复盘", "跟进", "调研", "pair"]);

export const guestSchema = z.object({
  notice: z.string().default(""),
  commands: z.array(z.string().refine(name => guestCommands.has(name), {
    error: issue => `访客不能用指令 /${issue.input}`,
  })).default(["help", "stop"]),
  perDay: z.number().int().positive().default(30),
  perChatDay: z.number().int().positive().default(200),
  whenMemberPresent: z.enum(["guest", "open"]).optional().describe("群里有 omem 用户时仍按访客权限回答（guest，默认），或交给主助手（open）"),
});

/** The bot delivers the answer itself. No access to the owner's conversations or other runs. */
const GUEST_FORBIDDEN_TOOLS = new Set([
  ...declaredGroupTools("browser"), "borrow_browser_profile", ...WEB_TOOL_NAMES,
  ...declaredGroupTools("delegate"), "list_conversations", "read_conversation", "peer_search", "peer_read",
  "start_long_task", "message_supervisor", "long_task_status", "wake", "cancel_wake", "digest_sources", "start_situation",
  "act_as", "list_rules", "read_change", "wait_answer", "withdraw_ask",
  "remember", "supersede", "forget", "organize_memories", "add_asks",
  "write_page", "correct_page", "move_page", "confirm_page", "generate_wiki", "settle_wiki_question", "answer_wiki_question",
  "save_skill", "share_skill", "organize_skills", "save_agent", "propose_profile_change", "revise_proposal",
  "ask_user", "ask_member_progress", "notify", "reply_to_asker", "say", "show",
  "lark_send", "lark_send_file", "lark_card", "lark_react", "lark_chat_create", "lark_invite", "lark_write",
  "lark_read", "lark_doc_fetch", "lark_message_file", "lark_wiki_crawl", "list_lark_chats",
  "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize",
  "request_command_approval", "collect_eval_case",
]);

// Protected commands have their own gate. write_file checks the run's writable spaces (empty for guests).
export const guestToolForbidden = (name: string) =>
  GUEST_FORBIDDEN_TOOLS.has(name) || CODE_STARTERS.includes(name) || ROLE_TOOLS.includes(name) ||
  (name !== "run_protected_command" && name !== "write_file" && tools.some(t => t.name === name && t.write));

export function validateGuestSpec(spec: { guest?: unknown; tools: string[]; fullAccess: boolean }, ctx: z.RefinementCtx) {
  if (!spec.guest) return;
  if (spec.fullAccess) ctx.addIssue({ code: "custom", path: ["fullAccess"], message: "访客档案必须关闭 fullAccess" });
  const tools = expandTools(spec.tools);
  if (!tools.length) ctx.addIssue({ code: "custom", path: ["tools"], message: "访客档案必须在 tools 里明确列出工具" });
  const denied = tools.filter(guestToolForbidden);
  if (denied.length) ctx.addIssue({ code: "custom", path: ["tools"], message: `访客档案不能用工具 ${denied.join("、")}` });
}
