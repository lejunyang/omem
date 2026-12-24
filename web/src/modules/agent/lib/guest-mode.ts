/**
 * The `guest` block of an Agent profile (src/kernel/agent/prompt/guest-policy.ts `guestSchema`) and a
 * copy of the server's rule for the tools a guest profile may never have, so the form can show them
 * before saving. The server stays the source of truth: its message is shown when a save is refused.
 */
/** `subcommands`: where a call may start (none: the whole program); `except`: taken out of it; `readOnly`: only queries, the rest is refused. */
export type GuestAllow = { command: string; subcommands?: string[]; except?: string[]; readOnly?: boolean; lead?: string[] };
export type Guest = {
  notice: string;
  noticeEvery: "chat" | "topic";
  commands: string[];
  allow?: GuestAllow[];
  approver?: "owner" | "members";
  perDay: number;
  perChatDay: number;
  whenMemberPresent?: "guest" | "open";
  /** Minutes one answer may take; then it writes up what it has. */
  minutes: number;
  lookup?: GuestLookup;
};
/** A second agent that starts with the answer and only looks data up (src/kernel/agent/session/guest-answer.ts); no `ai`: the profile's own. */
export type GuestLookup = { task: string; ai?: { use?: string[]; deny?: string[]; strict?: boolean }; skills: string[]; minutes: number };
export const blankLookup = (): GuestLookup => ({ task: "", skills: [], minutes: 3 });

export const blankGuest = (): Guest => ({ notice: "", noticeEvery: "chat", commands: ["help", "stop"], perDay: 30, perChatDay: 200, minutes: 10 });

/** What the server sends, filled with the schema's defaults and copied so editing does not touch the loaded spec. */
export function guestFrom(g: Partial<Guest> | undefined | null): Guest | undefined {
  if (!g) return undefined;
  const b = blankGuest();
  return {
    notice: g.notice ?? b.notice,
    noticeEvery: g.noticeEvery ?? b.noticeEvery,
    commands: [...(g.commands ?? b.commands)],
    ...(g.allow ? { allow: g.allow.map((a) => ({
      command: a.command,
      ...(a.subcommands ? { subcommands: [...a.subcommands] } : {}),
      ...(a.except ? { except: [...a.except] } : {}),
      ...(a.readOnly ? { readOnly: true } : {}),
      ...(a.lead ? { lead: [...a.lead] } : {}),
    })) } : {}),
    ...(g.approver ? { approver: g.approver } : {}),
    perDay: g.perDay ?? b.perDay,
    perChatDay: g.perChatDay ?? b.perChatDay,
    ...(g.whenMemberPresent ? { whenMemberPresent: g.whenMemberPresent } : {}),
    minutes: g.minutes ?? b.minutes,
    ...(g.lookup ? { lookup: { ...blankLookup(), ...g.lookup, skills: [...(g.lookup.skills ?? [])] } } : {}),
  };
}

/** The slash commands the chat loop understands for guests (`guestCommands`). */
export const GUEST_COMMANDS: { value: string; label: string; hint: string }[] = [
  { value: "help", label: "/help", hint: "列出能用的指令" },
  { value: "stop", label: "/stop", hint: "停自己在当前会话的任务" },
  { value: "复盘", label: "/复盘", hint: "只回一句不可用" },
  { value: "跟进", label: "/跟进", hint: "只回一句不可用" },
  { value: "调研", label: "/调研", hint: "只回一句不可用" },
  { value: "pair", label: "/pair", hint: "只回一句不可用" },
];

/** `GUEST_FORBIDDEN_TOOLS` besides the browser and delegate groups and the web tools. */
const FORBIDDEN = new Set([
  "borrow_browser_profile", "web_search", "web_read", "web_research", "web_research_status",
  "list_conversations", "read_conversation", "peer_search", "peer_read",
  "start_long_task", "message_supervisor", "long_task_status", "wake", "cancel_wake", "digest_sources", "start_situation",
  "act_as", "list_rules", "read_change", "wait_answer", "withdraw_ask",
  "remember", "supersede", "forget", "organize_memories", "add_asks",
  "write_page", "correct_page", "move_page", "confirm_page", "generate_wiki", "settle_wiki_question", "answer_wiki_question",
  "save_skill", "share_skill", "organize_skills", "save_agent", "propose_profile_change", "revise_proposal",
  "ask_user", "ask_member_progress", "notify", "reply_to_asker", "say", "show",
  "lark_send", "lark_send_file", "lark_card", "lark_react", "lark_chat_create", "lark_invite", "lark_write",
  "lark_read", "lark_doc_fetch", "lark_message_file", "lark_wiki_crawl", "list_lark_chats",
  "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize",
  "collect_eval_case",
  // CODE_STARTERS
  "delegate_code", "review_branch", "continue_code_run", "settle_code_task",
]);

type Tool = { name: string; write: boolean; roleOnly?: boolean };
type Group = { id: string; tools: string[] };

/** Tools a guest profile can never have, whatever else is listed; `request_command_approval` only when named. */
export function guestBlocked(tools: Tool[], groups: Group[]): Set<string> {
  const out = new Set<string>(FORBIDDEN);
  for (const g of groups) if (g.id === "browser" || g.id === "delegate") for (const t of g.tools) out.add(t);
  for (const t of tools) if (t.roleOnly || (t.write && t.name !== "run_protected_command" && t.name !== "write_file")) out.add(t.name);
  out.delete("request_command_approval");
  return out;
}

/** The tools a `tools` list brings (as the server's expandTools: a whole group never brings the role-only ones). */
export function expandList(list: string[], tools: Tool[], groups: Group[]): string[] {
  const roleOnly = new Set(tools.filter((t) => t.roleOnly).map((t) => t.name));
  const out = new Set<string>();
  for (const e of list) {
    const g = /^group:(.+)$/.exec(e);
    if (g) for (const n of groups.find((x) => x.id === g[1])?.tools ?? []) { if (!roleOnly.has(n) && n !== "study_push") out.add(n); }
    else if (!e.startsWith("-")) out.add(e);
  }
  for (const e of list) if (e.startsWith("-")) out.delete(e.slice(1));
  return [...out];
}

/** The listed tools the server would refuse for a guest profile. */
export function guestDenied(list: string[], tools: Tool[], groups: Group[]): string[] {
  const blocked = guestBlocked(tools, groups);
  return expandList(list, tools, groups).filter((n) => blocked.has(n) || (n === "request_command_approval" && !list.includes(n)));
}

/** Allowed command rows as edited: the leading options are typed with spaces, the rest are lists. */
export type AllowRow = { command: string; subcommands: string[]; except: string[]; readOnly: boolean; lead: string };
export const blankRow = (): AllowRow => ({ command: "", subcommands: [], except: [], readOnly: true, lead: "" });
export const rowsOf = (allow: GuestAllow[] | undefined): AllowRow[] => (allow ?? []).map((a) => ({
  command: a.command, subcommands: [...(a.subcommands ?? [])], except: [...(a.except ?? [])], readOnly: !!a.readOnly, lead: (a.lead ?? []).join(" "),
}));
export function allowOf(rows: AllowRow[]): GuestAllow[] {
  return rows.flatMap((r) => {
    const command = r.command.trim();
    const lead = r.lead.split(/\s+/).filter(Boolean);
    if (!command && !r.subcommands.length && !r.except.length && !lead.length) return [];
    return [{
      command,
      ...(r.subcommands.length ? { subcommands: [...r.subcommands] } : {}),
      ...(r.except.length ? { except: [...r.except] } : {}),
      ...(r.readOnly ? { readOnly: true } : {}),
      ...(lead.length ? { lead } : {}),
    }];
  });
}
/** One entry as people read it: “acct：log、user get（不含 user export），只能查询”. */
export function allowText(a: GuestAllow): string {
  const except = a.except?.length ? `（不含 ${a.except.join("、")}）` : "";
  return `${a.command}：${a.subcommands?.length ? a.subcommands.join("、") : "全部子命令"}${except}${a.readOnly ? "，只能查询" : ""}`;
}

/** A command's subcommand groups that have queries, as its plugin lists them (`GET /api/credentials/queries`). */
export type CommandQueries = { subcommand: string; label?: string; count?: number };
export const queryOptions = (list: CommandQueries[], taken: string[]) => list.filter((q) => !taken.includes(q.subcommand)).map((q) => ({
  value: q.subcommand, label: q.subcommand, hint: [q.label, q.count ? `${q.count} 条查询` : ""].filter(Boolean).join(" · "),
}));

/** Commands declared by credential plugins (`GET /api/credentials` → `credentials[].commands`, "git push" style). */
export function declaredCommands(credentials: { name: string; commands: string[] }[]): { value: string; label: string; hint: string }[] {
  const by = new Map<string, Set<string>>();
  for (const c of credentials) for (const line of c.commands) {
    const name = line.trim().split(/\s+/)[0];
    if (name) by.set(name, (by.get(name) ?? new Set()).add(c.name));
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([name, from]) => ({ value: name, label: name, hint: [...from].join("、") }));
}
