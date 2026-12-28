import { z } from "zod";
import { CODE_STARTERS, declaredGroupTools, expandTools, ROLE_TOOLS, WEB_TOOL_NAMES } from "../../../agents/tool-help.ts";
import { HttpError } from "../../../core/util.ts";
import { tools } from "../../tools/registry.ts";
import { executableName } from "../commands/operation-policy.ts";
import { commandDeclarations } from "../credentials/credential-registry.ts";
import { specAiSchema } from "../ai/ai-policy-schema.ts";

/** The guest commands understood by the chat loop, including its specific refusals. */
export const guestCommands = new Set(["help", "stop", "复盘", "跟进", "调研", "pair"]);

/** Subcommand paths, words separated by one space. */
const paths = (field: string) => z.array(z.string({ error: `${field} 要写成子命令的列表，如 ["log", "user get"]` })
  .overwrite(path => path.trim().split(/\s+/).join(" "))
  .refine(path => !!path && !path.split(" ").some(word => word.startsWith("-")), `${field} 每项写子命令，不能为空，也不带参数`),
{ error: `${field} 要写成子命令的列表，如 ["log", "user get"]` }).min(1, `${field} 不能是空列表，不限就去掉它`);

/** 和主的同时开始、只查数据的小助手（src/kernel/agent/session/guest-answer.ts）。命令名单和登录都照档案自己的。 */
const lookupSchema = z.strictObject({
  /** 要查什么、怎么查：对象怎么认、哪几条命令、要哪几项。 */
  task: z.string({ error: "lookup 要写 task：查什么、怎么查" }).trim().min(1, "lookup 要写 task：查什么、怎么查").max(6000),
  /** 不填就用档案自己的。 */
  ai: specAiSchema.optional(),
  skills: z.array(z.string()).default([]),
  minutes: z.number().int().min(1).max(10).default(3),
});
export type GuestLookup = z.infer<typeof lookupSchema>;

export const guestSchema = z.object({
  notice: z.string().default(""),
  /** Where the notice is repeated in a topic group: once for the group (default), or in every topic. */
  noticeEvery: z.enum(["chat", "topic"]).default("chat"),
  commands: z.array(z.string().refine(name => guestCommands.has(name), {
    error: issue => `访客不能用指令 /${issue.input}`,
  })).default(["help", "stop"]),
  allow: z.array(z.object({
    command: z.string({ error: "要写命令名" }).trim().min(1, "访客命令名不能为空"),
    /** Where a call may start, each a subcommand path ("log", "user get"); left out: the whole program. */
    subcommands: paths("subcommands").optional(),
    /** Taken out of the above. */
    except: paths("except").optional(),
    /** Only what the plugin calls a read; the rest is refused instead of asking for approval. */
    readOnly: z.boolean().optional(),
    lead: z.array(z.string({ error: "子命令前的参数名要写成字符串" }).trim(), { error: "lead 要写成参数名列表" }).optional(),
  }, { error: "访客命令名单每项要写 command，可选 subcommands、except、readOnly 和 lead" }).strict()).optional(),
  approver: z.enum(["owner", "members"]).optional(),
  perDay: z.number().int().positive().default(30),
  perChatDay: z.number().int().positive().default(200),
  /** 一次最多答这么久：到点就停下，按已经查到的写。 */
  minutes: z.number().int().min(2).max(60).default(10),
  lookup: lookupSchema.optional(),
  whenMemberPresent: z.enum(["guest", "open"]).optional().describe("群里有 omem 用户时仍按访客权限回答（guest，默认），或交给主助手（open）"),
});

/** Check at save time. Disabling a credential plugin must leave the rest of the profile readable. */
export function validateGuestCommands(guest?: z.infer<typeof guestSchema>) {
  if (!guest?.allow?.length) return;
  const declared = new Set(commandDeclarations().map(c => executableName(c.name)));
  for (const [i, { command, subcommands, except, lead }] of guest.allow.entries()) {
    const item = `guest.allow 第 ${i + 1} 项`;
    if (!declared.has(executableName(command))) throw new HttpError(400, `${item}的命令「${command}」没有凭据插件声明`);
    if (!lead) continue;
    if (!subcommands && !except) throw new HttpError(400, `${item}要先写 subcommands 或 except，才能设置 lead`);
    const names = new Set<string>();
    for (const option of lead) {
      const name = option.replace(/=$/, "");
      if (!/^-[^\s=]+$/.test(name)) throw new HttpError(400, `${item}的 lead 要写以 - 开头的参数名，带值的在末尾加 =`);
      if (name === "--") throw new HttpError(400, `${item}的 lead 不能包含 --`);
      if (names.has(name)) throw new HttpError(400, `${item}的 lead 里参数名「${name}」重复了`);
      names.add(name);
    }
  }
}

export type GuestAllow = NonNullable<z.infer<typeof guestSchema>["allow"]>[number];

/** Whether a call is within one entry of the list. What cannot be placed is outside. */
export function matchesGuestArgs(argv: readonly string[], { subcommands, except, lead = [] }: Omit<GuestAllow, "command">) {
  if (!subcommands && !except) return true;
  let start = 0;
  while (argv[start]?.startsWith("-")) {
    const arg = argv[start++], eq = arg.indexOf("=");
    if (eq >= 0) {
      if (!lead.includes(arg.slice(0, eq + 1)) || eq === arg.length - 1) return false;
    } else if (!lead.includes(arg)) {
      if (!lead.includes(arg + "=") || !argv[start] || argv[start].startsWith("-")) return false;
      start++;
    }
  }
  const call = argv.slice(start);
  // Options may stand between the words of a subcommand, or carry one as their value: an excluded
  // path counts as soon as its words appear in this order.
  const loose = call.map(arg => arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg);
  const excluded = (path: string) => {
    const [first, ...more] = path.split(" ");
    let at = 0;
    return loose[0] === first && more.every(word => (at = loose.indexOf(word, at + 1)) > 0);
  };
  return (!subcommands || subcommands.some(path => path.split(" ").every((word, i) => call[i] === word))) && !except?.some(excluded);
}

/** The list as the guest run reads it. */
export function guestCommandsNote(allow: GuestAllow[] | undefined, wrapper: boolean) {
  if (!allow?.length) return "";
  const lines = allow.map(({ command, subcommands, except, readOnly, lead = [] }) => {
    const call = [command, ...lead.map(option => `[${option.replace(/=$/, "=<值>")}]`)].join(" ");
    const range = subcommands?.length === 1 ? `\`${call} ${subcommands[0]}\`` : `\`${call}\`${subcommands ? `，子命令限 ${subcommands.join("、")}` : ""}`;
    return `  - ${range}${except ? `，不含 ${except.join("、")}` : ""}${readOnly ? "，只能查询" : ""}`;
  });
  return [`- 访客可用的命令（写到哪一级，下面的子命令都算）：${wrapper ? "用 run_protected_command 运行。" : ""}不知道有哪些子命令和参数时，先带 \`--help\` 看`, ...lines,
    `  - 查询仍受插件借用权限限制。需要审批时等候，拒绝后不要换写法重试。${allow.some(a => a.readOnly) ? "标了“只能查询”的，写操作和判不出性质的调用会被拒绝，不用重试。" : ""}${allow.every(a => a.readOnly) ? "" : "其他调用等审批卡批准，无人批准时请告诉提问人要等有权限的同事处理。"}`,
  ].join("\n") + "\n";
}

/** The bot delivers the answer itself. No access to the owner's conversations or other runs. */
const GUEST_FORBIDDEN_TOOLS = new Set([
  ...declaredGroupTools("browser"), "borrow_browser_profile", "shared_query", ...WEB_TOOL_NAMES,
  ...declaredGroupTools("delegate"), "list_conversations", "read_conversation", "peer_search", "peer_read",
  "start_long_task", "message_supervisor", "long_task_status", "wake", "cancel_wake", "digest_sources", "start_situation",
  "act_as", "list_rules", "read_change", "wait_answer", "withdraw_ask",
  "remember", "supersede", "forget", "organize_memories", "add_asks",
  "write_page", "correct_page", "move_page", "confirm_page", "generate_wiki", "settle_wiki_question", "answer_wiki_question",
  "save_skill", "share_skill", "organize_skills", "save_agent", "propose_profile_change", "revise_proposal",
  "ask_user", "ask_member_progress", "notify", "reply_to_asker", "say", "show",
  "lark_send", "lark_send_file", "lark_card", "lark_react", "lark_chat_create", "lark_chat_manage", "lark_invite", "lark_write",
  "lark_read", "lark_doc_fetch", "lark_message_file", "lark_wiki_crawl", "list_lark_chats",
  "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize",
  "collect_eval_case",
]);

// Protected commands have their own gate. write_file checks the run's writable spaces (empty for guests).
export const guestToolForbidden = (name: string, declared: string[]) =>
  name === "request_command_approval" ? !declared.includes(name) :
  GUEST_FORBIDDEN_TOOLS.has(name) || CODE_STARTERS.includes(name) || ROLE_TOOLS.includes(name) ||
  (name !== "run_protected_command" && name !== "write_file" && tools.some(t => t.name === name && t.write));

export function validateGuestSpec(spec: { guest?: unknown; tools: string[]; fullAccess: boolean }, ctx: z.RefinementCtx) {
  if (!spec.guest) return;
  if (spec.fullAccess) ctx.addIssue({ code: "custom", path: ["fullAccess"], message: "访客档案必须关闭 fullAccess" });
  const tools = expandTools(spec.tools);
  if (!tools.length) ctx.addIssue({ code: "custom", path: ["tools"], message: "访客档案必须在 tools 里明确列出工具" });
  const denied = tools.filter(name => guestToolForbidden(name, spec.tools));
  if (denied.length) ctx.addIssue({ code: "custom", path: ["tools"], message: `访客档案不能用工具 ${denied.join("、")}` });
}
