import { modules, onModuleSync } from "../kernel/modules/sync.ts";
import { PAIR_LABELS } from "../loops/chat/pair/pair-labels.ts";
/**
 * How omem's tools are offered to agents. A run sees its frequently used tools as MCP tools
 * of their own; everything else it may use goes through omem_help / omem_call (or `omem tool`
 * in a shell), so 100 tool schemas do not sit in every session's context. Which tools a run
 * may use is still decided by its token (tools.ts callTool), whichever way it calls them.
 */
import type { Capability } from "../kernel/identity/capabilities.ts";
import type { GlobalPerm } from "../kernel/identity/permissions.ts";
import { groupPage, helpPage, namedSection, nearSections } from "../kernel/tools/help-pages.ts";
import { describeParams, signature } from "../kernel/tools/shapes.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Offered as their own MCP tools whenever a run may use them. Each sits in every session's context, so a tool is here for
 * how often runs use it against how long it is (docs/v2/context/recall.md, "工具怎么给"): `show` and `notify`, long and
 * used by one run in fifty, are behind omem_call; asking the owner and remembering stay whatever they are used.
 */
export const CORE_TOOLS = new Set([
  "list_spaces", "search", "scan", "read_source", "find_symbol", "read_page", "write_page",
  "recall", "remember", "list_items", "read_item", "upsert_item", "list_item_proposals",
  "list_conversations", "read_conversation", "read_skill",
  "ask_user", "suggest_next", "say", "stay_quiet", "lark_send",
  "list_sources", "write_file", "list_runs", "read_run", "wake", "cancel_wake",
]);
/**
 * Behind omem_call and still used or looked up by more than one run in two hundred: the index has their parameters, so
 * that calling one takes no look at omem_help first. For the rest the names would cost more than the looks they save.
 */
const SPELLED = new Set([
  "source_outline", "list_pages", "supersede", "notify", "wait_answer", "withdraw_ask", "list_skills", "list_memory_folders",
  "track_problem", "report_rule_failure", "list_rules", "resolve_item_proposal", "nominate_distill", "read_findings",
  "metric_read", "metric_record", "import_url", "who_can",
  "run_agent", "list_agents", "list_ai_backends", "work_status", "take_over_run", "settle_code_task", "list_flows",
  "lark_read", "lark_message_file", "lark_chat_history", "lark_doc_fetch", "lark_doc_update", "lark_send_file", "list_lark_chats",
  "run_protected_command", "report_command_trouble",
]);
/** What a background role exists to hand in: always its own tool, and only for that role. */
/**
 * Tools that start or continue coding or a review (a delegation, its next round, a fix of a review,
 * the owner's words to a running round, a retried change item): runs that may not hand work on (an
 * assistant task, a hand-off, a lent run, a rule's or a mention's handling) are denied all of them.
 * A new tool that queues coding or review rounds goes here.
 */
export const CODE_STARTERS = ["delegate_code", "review_branch", "continue_code_run", "settle_code_task"];
/** What a run started for someone with nobody there may not do: coding, rules, handing work on, or changing anything in Feishu. */
export const unattendedDenied = () => [...CODE_STARTERS, "apply_code_run", "code_branch", "clean_code_runs", "set_code_workspaces", "code_git_action", "code_ci", "save_rule", "set_chat_watch", "run_agent", "ask_agent", "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize"];

/** Local conversation work. The writes require run_agent; none are lent to workers. */
export const WORK_BOARD_TOOLS = ["dispatch_work", "work_status", "work_review", "work_cancel"];
// 只给主助手对话、精读和巡检。它们是可选工具，不属于角色必须交结果的 ROLE_TOOLS。
export const DECISION_PLAN_TOOLS = ["read_decision_plan", "save_decision_plan", "propose_decision_plan"];
/** 看、试、存检索方式，同样只给正在和人说话的主助手。 */
export const SEARCH_PLAN_TOOLS = ["read_search_plan", "try_search_plan", "save_search_plan"];
export const WEB_TOOL_NAMES = ["web_search", "web_read", "web_research", "web_research_status"] as const;

export const ROLE_TOOLS = ["pair_progress", "pair_note", "pair_verdict", "pair_look", "pair_merge","submit_tab_plan", "name_work_branch", "claim_commits", "note_item_change", "submit_item_step", "describe_source", "classify_source", "propose_archive_rule", "review_notes", "review_memories", "digest_results", "settle_items", "submit_review", "submit_change_points", "review_task", "code_workspace", "rule_review", "propose_knowledge_mapping", "plan_tasks", "finish_task", "report_task", "ask_reviewer", "dispatch_tasks", "verify_tasks", "plan_review", "rule_dispute", "attach_artifact", "report_tests", "submit_brief", "meeting_suggest", "submit_playbook", "review_reply_outcomes", "submit_line_state", "propose_lines", "meeting_outcomes", "read_flow_object", "submit_flow_reconcile", "update_situation", "escalate_situation", "mark_situation", "read_situation_review", "propose_situation", "sync_assigned_item", "first_look_outcome", "listen_triage"];
for (const t of ROLE_TOOLS) CORE_TOOLS.add(t);
ROLE_TOOLS.push("record_follow_trial");
ROLE_TOOLS.push("pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login");
for (const t of ["pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login"]) CORE_TOOLS.add(t);
ROLE_TOOLS.push("sync_branch");
CORE_TOOLS.add("sync_branch");
// 整理 hands in what a batch said (docs/v2/context/source-findings.md); everything else reads them with read_findings.
ROLE_TOOLS.push("record_findings");
CORE_TOOLS.add("record_findings");
ROLE_TOOLS.push("submit_level_check");
CORE_TOOLS.add("submit_level_check");
/**
 * A run allowed this few tools gets every one of them directly: a background role or profile
 * with an exact list just over the line otherwise spends a turn on omem_help for each tool it
 * reaches through omem_call, which costs more than the schemas would.
 */
export const DIRECT_ALL = 30;

/**
 * The tool set by what a run uses it for, small enough that a profile takes only the purposes it
 * needs (`group:read` without `group:curate`). Every tool is in exactly one group
 * (test/kernel/tools/tool-help.test.ts); a new tool goes into the group of its purpose, or a new group when none
 * fits, never a catch-all. `doc` is the reference page at skills/omem/references/<doc>.md (several
 * groups share one; plugin groups have none): omem_help(<group>) returns the group's sections of it
 * (kernel/tools/help-pages.ts). `names`: hardly ever used, so the index has only the names of its tools.
 */
export type ToolCapability = Capability | GlobalPerm | "memory.write" | "wiki.write" | "space.manage" | "owner";
export const TOOL_GROUPS: { capability: ToolCapability; id: string; label: string; doc?: string; tools: readonly string[]; names?: boolean }[] = [
  { id: "proposals", capability: "ask.send", label: "提议的统一读取与晋升", doc: "proposals", tools: ["list_proposals", "read_proposal", "propose_promotion"] },
  { id: "web", capability: "search.use", label: "外部搜索与调研", doc: "web", tools: WEB_TOOL_NAMES },
  { id: "flow", capability: "owner", label: "流程：一件事的阶段和关卡", doc: "flows", tools: ["list_flows", "save_flow", "flow_start", "preview_request", "propose_request", "stage_report", "stage_reopen", "change_flow_steps", "note_item_change", "submit_item_step", "claim_commits", "attach_object", "read_flow_reviews", "read_flow_object", "submit_flow_reconcile"] },
  { id: "read", capability: "sources.view", label: "查找与阅读材料", doc: "sources", tools: ["list_spaces", "search", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "list_conversations", "read_conversation", "peer_search", "peer_read", "who_can", "read_situation_review", "read_findings", "read_profile"] },
  { id: "search-plan", capability: "search.use", label: "检索方式：搜索时先看哪类、哪类不查、只看多久以内的", doc: "sources", tools: SEARCH_PLAN_TOOLS, names: true },
  { id: "collect", capability: "sources.edit", label: "收进材料，找出要删的", doc: "sources", tools: ["import_url", "save_note", "write_file", "move_file", "digest_sources", "digest_results", "set_reading_pace", "lark_wiki_crawl", "find_to_delete"] },
  { id: "curate", capability: "owner", label: "空间与材料治理", doc: "sources", tools: ["create_space", "connect_repository", "relate_spaces", "add_users", "set_source_attention", "annotate_source", "review_notes", "attention_rules", "describe_source", "classify_source", "propose_archive_rule", "record_findings", "revise_source_finding", "update_profile", "submit_level_check"] },
  { id: "track", capability: "items.edit", label: "事项与需求", doc: "items", tools: ["req_tree", "req_read", "save_requirements", "split_requirements", "list_items", "read_item", "upsert_item", "settle_items", "propose_item_update", "list_item_proposals", "resolve_item_proposal", "submit_line_state", "propose_lines", "meeting_outcomes", "sync_assigned_item"] },
  { id: "notifications", capability: "agents.manage", label: "事项通知排查", doc: "items", tools: ["repair_item_association", "inspect_item_notification", "read_item_repair", "refresh_item_notification", "ignore_notification_rule"], names: true },
  { id: "distill", capability: "memory.write", label: "沉淀：提名该补或该改的知识、核查线索、给提名下结论", doc: "wiki", tools: ["nominate_distill", "settle_leads", "settle_nominations", "add_asks"] },
  { id: "supervise", capability: "items.edit", label: "长任务跟进", doc: "supervise", tools: ["start_long_task", "message_supervisor", "long_task_status", "supervise_report", "record_follow_trial"] },
  { id: "delegate", capability: "owner", label: "交给别的 Agent 与查看运行", doc: "agents", tools: ["list_agents", "run_agent", ...WORK_BOARD_TOOLS, "ask_agent", "list_ai_backends", "propose_ai_policy", "switch_run_ai", "list_runs", "read_run", "take_over_run", "revise_reply_outcome", "review_reply_outcomes"] },
  { id: "pair", capability: "ask.send", label: `${PAIR_LABELS.name} 进展与检查`, doc: "agents", tools: ["pair_progress", "pair_note", "pair_verdict", "pair_look", "pair_merge"] },
  { id: "front", capability: "ask.send", label: "前台轮转交与停止", doc: "agents", tools: ["pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login"] },
  { id: "skills", capability: "agents.manage", label: "技能与档案", doc: "agents", tools: ["list_skills", "read_skill", "save_skill", "share_skill", "organize_skills", "save_agent", "propose_profile_change", "read_change", "revise_proposal"] },
  { id: "browser", capability: "owner", label: "本人的浏览器", doc: "browser", tools: ["browser_tabs", "browser_read", "browser_act", "browser_fetch", "browser_wait", "browser_replay", "browser_login_state", "browser_login_propose", "browser_login_switch", "browser_tabs_overview", "browser_tabs_propose", "submit_tab_plan"], names: true },
  { id: "remote", capability: "owner", label: "远程操作的录制，借用别人的浏览器资料", doc: "remote", tools: ["list_recordings", "read_recording", "propose_operation_rule", "borrow_browser_profile"], names: true },
  { id: "ask", capability: "owner", label: "问人、通知与判断方案", doc: "owner", tools: ["ask_user", "read_acceptance", "ask_member_progress", "propose_item_commitment", "wait_answer", "withdraw_ask", "suggest_next", "say", "show", "ui_page", "notify", "stay_quiet", ...DECISION_PLAN_TOOLS] },
  { id: "wake", capability: "owner", label: "唤醒、规则与在跟的问题", doc: "owner", tools: ["wake", "cancel_wake", "track_problem", "list_rules", "save_rule", "report_rule_failure", "act_as", "save_situation", "start_situation", "update_situation", "escalate_situation", "mark_situation", "propose_situation", "propose_probe", "first_look_outcome"] },
  { id: "coding", capability: "code.delegate", label: "编码交办与跟进", doc: "code", tools: ["propose_repo_lesson", "delegate_code", "review_branch", "share_review", "continue_code_run", "revise_finding", "stop_code_run", "resplit_change_points", "retry_code_progress", "apply_code_run", "settle_code_task"] },
  { id: "improve", capability: "code.delegate", label: "改进循环：度量、留下或回退", doc: "code", tools: ["improve_start", "improve_round", "improve_status"], names: true },
  { id: "git", capability: "code.delegate", label: "代码仓库与 Git", doc: "code", tools: ["name_work_branch", "list_branches", "code_branch", "clean_code_runs", "set_code_workspaces", "code_git_status", "code_git_action", "code_history", "sync_branch", "code_ci"] },
  { id: "code-handin", capability: "code.delegate", label: "编码与评审角色交结果", doc: "code", tools: ["review_task", "code_workspace", "submit_review", "submit_change_points", "rule_review", "plan_tasks", "finish_task", "report_task", "ask_reviewer", "dispatch_tasks", "verify_tasks", "plan_review", "rule_dispute", "submit_brief", "submit_design"] },
  { id: "code-results", capability: "code.delegate", label: "编码的验证结果：截图、报告与测试结果", doc: "code", tools: ["attach_artifact", "report_tests"] },
  { id: "commands", capability: "ask.send", label: "执行命令：终端执行不了时经 omem 运行受保护命令，报告命令为什么失败（登录、权限、沙箱、找不到程序）", doc: "commands", tools: ["run_protected_command", "report_command_trouble"] },
  { id: "media", capability: "owner", label: "数据图表、图片生成与二维码", doc: "media", tools: ["make_chart", "generate_image", "make_qr"] },
  { id: "plugins", capability: "owner", label: "插件", doc: "plugins", tools: ["plugin_query", "plugin_put"] },
  // Filled by the plugin of the same id when it loads (connect_list, connect_read…): roles name the group
  // before the plugin is there, and its tools come with it.
  { id: "english", capability: "owner", label: "英语练习与今日学习", doc: "learning", tools: [], names: true },
  { id: "connect", capability: "owner", label: "已连接平台的读取与同步", doc: "connect", tools: [], names: true },
  // The built-in GitHub plugin's tools by purpose (PluginTool.group), as the person who connected GitHub.
  { id: "github", capability: "owner", label: "GitHub：读仓库、PR、issue 和搜索", doc: "github", tools: [], names: true },
  { id: "github-write", capability: "owner", label: "GitHub：开改 PR 和 issue、评审、评论、分支和发布", doc: "github", tools: [], names: true },
  { id: "github-ci", capability: "owner", label: "GitHub：检查和 Actions 运行（看日志、重跑、手动触发）", doc: "github", tools: [], names: true },
  // The built-in Figma plugin's tools (plugins/figma), as the caller's Figma connection (or one shared with them).
  { id: "figma", capability: "owner", label: "Figma：读节点、渲染图、变量和组件", doc: "uidesign", tools: [], names: true },
  { id: "figma-write", capability: "owner", label: "Figma：在节点上发评论、挂开发资源链接", doc: "uidesign", tools: [], names: true },
  // Filled by plugins whose object kinds declare actions (github_merge_pull_request…): the same tools as
  // the buttons on an item's object cards, each under its own approval rung (src/loops/flows/object-actions.ts).
  { id: "object-actions", capability: "owner", label: "平台对象的动作（合并请求的合并……）", doc: "flows", tools: [], names: true },
];

// Built-in modules bring the groups and marks of their own tools (their manifest, kernel/modules/manifest.ts).
// The tables hold those of the modules that are on: kept in step whenever a data directory is opened.
onModuleSync((enabled) => {
  const without = <T>(list: T[], gone: (x: T) => boolean) => { for (let i = list.length - 1; i >= 0; i--) if (gone(list[i])) list.splice(i, 1); };
  const all = modules();
  const groups = new Set(all.flatMap((m) => (m.toolGroups ?? []).map((g) => g.id)));
  const handIn = new Set(all.flatMap((m) => m.toolMarks?.handIn ?? [])), starters = new Set(all.flatMap((m) => m.toolMarks?.startsCode ?? []));
  without(TOOL_GROUPS, (g) => groups.has(g.id));
  without(ROLE_TOOLS, (x) => handIn.has(x));
  without(CODE_STARTERS, (x) => starters.has(x));
  for (const x of handIn) CORE_TOOLS.delete(x);
  for (const m of enabled) {
    for (const g of m.toolGroups ?? []) TOOL_GROUPS.push({ ...g, capability: g.capability as ToolCapability });
    for (const x of m.toolMarks?.handIn ?? []) { ROLE_TOOLS.push(x); CORE_TOOLS.add(x); }
    CODE_STARTERS.push(...(m.toolMarks?.startsCode ?? []));
  }
});

/**
 * Tools folded into another one with a parameter: a role, profile or approval list that still names the
 * old tool gets the new one (expandTools), and a call by the old name says what to call instead.
 */
export const MERGED_TOOLS: Record<string, { into: string; how: string }> = {
  fix_review: { into: "continue_code_run", how: "传 fix / later / wontfix" },
  message_code_run: { into: "continue_code_run", how: "传 when: \"now\" 和 task" },
  set_code_review: { into: "continue_code_run", how: "不传 task，只传评审设置" },
  rereview_branch: { into: "review_branch", how: "传 rereview_of" },
  link_finding_external: { into: "revise_finding", how: "传 comment" },
  flow_round: { into: "flow_start", how: "不传 flow" },
  lark_update_card: { into: "lark_card", how: "传 message_id" },
  wake_later: { into: "wake", how: "传 after" },
  wake_on_message: { into: "wake", how: "传 on_message" },
  continue_agent_work: { into: "run_agent", how: "传 work_id，或 own_topic=true 且不传 name" },
};

/** Names models ask for that omem has under another: said to whoever asks, granted to nobody (unlike MERGED_TOOLS). */
export const OTHER_NAMES: Record<string, string> = {
  read_file: "omem 里的材料和工作文件用 read_source 读；你自己工作区里的文件用自带的读文件工具",
  list_files: "omem 里的材料和工作文件用 list_sources 列；你自己工作区里的文件用自带的工具",
  list_wakes: "待触发的唤醒用 cancel_wake 看，不传 id 就只列出来",
};

/**
 * A role's or profile's `tools` as tool names: `group:<id>` stands for every tool of that group
 * (so a tool added to the group needs no edit of the roles, nor of the owner's customized copies),
 * `-<name>` takes one back out. A role's own hand-in tools (ROLE_TOOLS) never come with a group.
 */
export function expandTools(list: string[]): string[] {
  const out = new Set<string>();
  for (const t of list) {
    const g = /^group:(.+)$/.exec(t);
    if (g) {
      for (const name of TOOL_GROUPS.find((x) => x.id === g[1])?.tools ?? []) if (!ROLE_TOOLS.includes(name) && name !== "study_push") out.add(name);
    } else if (!t.startsWith("-")) out.add(MERGED_TOOLS[t]?.into ?? t);
  }
  for (const t of list) if (t.startsWith("-")) out.delete(MERGED_TOOLS[t.slice(1)]?.into ?? t.slice(1));
  return [...out];
}

/** Tools known to a stored definition, including a module's group when that module is off.
 * For actual tool expansion and grants use the active TOOL_GROUPS, never this declaration. */
export function declaredGroupTools(id: string): readonly string[] {
  return modules().flatMap(m => m.toolGroups ?? []).find(g => g.id === id)?.tools
    ?? TOOL_GROUPS.find(g => g.id === id)?.tools ?? [];
}

/** `group:<id>` entries that name no group. */
/** A group of a module that is off is still a known name (it expands to nothing): roles and profiles that name it keep parsing and saving. */
const moduleGroup = (id: string) => modules().some((m) => m.toolGroups?.some((g) => g.id === id));
export const unknownGroups = (list: string[]) => list.filter((t) => /^group:/.test(t) && !TOOL_GROUPS.some((g) => g.id === t.slice(6)) && !moduleGroup(t.slice(6)));

type ToolInfo = { name: string; description: string; inputSchema: Record<string, unknown> };

/** Which of the allowed tools are offered directly; the rest go through omem_call. */
export function splitDirect<T extends { name: string }>(allowed: T[]): { direct: T[]; rest: T[] } {
  if (allowed.length <= DIRECT_ALL) return { direct: allowed, rest: [] };
  return { direct: allowed.filter((t) => CORE_TOOLS.has(t.name)), rest: allowed.filter((t) => !CORE_TOOLS.has(t.name)) };
}

/** skills/omem sits at the package root both in source (src/agents) and build (dist/src/agents). */
export function omemSkillDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [resolve(here, "../../skills/omem"), resolve(here, "../../../skills/omem")]) if (existsSync(join(c, "SKILL.md"))) return c;
  return null;
}

const summary = (d: string) => {
  const s = d.split(/[。\n]/)[0].trim();
  return s.length > 60 ? s.slice(0, 59) + "…" : s;
};

/** `index`: what sits in every session (omem_call's description), against the list omem_help gives when asked. */
function grouped(tools: ToolInfo[], index = false) {
  const names = new Set(tools.map((t) => t.name));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const g of TOOL_GROUPS) {
    const mine = tools.filter((t) => g.tools.includes(t.name) && !seen.has(t.name));
    if (!mine.length) continue;
    for (const t of mine) seen.add(t.name);
    out.push(index && g.names ? `${g.label}（${g.id}）：${mine.map((t) => t.name).join("、")}`
      : `${g.label}（${g.id}）：\n${mine.map((t) => `- ${t.name}${index && SPELLED.has(t.name) ? `(${signature(t.inputSchema)})` : ""}：${summary(t.description)}`).join("\n")}`);
  }
  const other = [...names].filter((n) => !seen.has(n));
  if (other.length) out.push(`其他：\n${other.map((n) => `- ${n}`).join("\n")}`);
  return out.join("\n\n");
}

/** The two tools that stand in for everything not offered directly. */
export function metaSchemas(rest: ToolInfo[]): ToolInfo[] {
  return [
    {
      name: "omem_help",
      description: `查看 omem 工具的用法。topic 填工具名看完整参数（多个用逗号分隔），填分组 id（${TOOL_GROUPS.map((g) => g.id).join("、")}，或插件 id）看做法。分组和工具同名时用 group:分组名，如 group:wake。填节名只看那一节，不填列出本次能用的工具。`,
      inputSchema: { type: "object", properties: { topic: { type: "string", description: "工具名、分组 id、节名，或不填" } } },
    },
    {
      name: "omem_call",
      description: `调用下面这些没有单独列出的 omem 工具（权限和直接调用一样）。括号里写了参数的照着填，带 ? 的可以不填；没写的先 omem_help(topic=工具名)，有分组只列了名字的，先 omem_help(topic=分组 id)。\n\n${grouped(rest, true)}`,
      inputSchema: {
        type: "object",
        properties: { tool: { type: "string", description: "工具名" }, args: { type: "object", description: "该工具的参数（对象）", additionalProperties: true } },
        required: ["tool"],
      },
    },
  ];
}

/** A practice given along with a tool's parameters; a longer one is only named. */
const WITH_TOOL = 1_600;

/** omem_help: one or more tools in full, an area's sections of its reference page, one section by name, or everything this run may use. */
export function helpText(allowed: ToolInfo[], topic?: string | null): string {
  const t = topic?.trim();
  if (!t)
    return `本次能用的 omem 工具（omem_help(topic=工具名) 看参数，omem_help(topic=分组) 看这类的做法）：\n\n${grouped(allowed)}\n\n${SHELL_NOTE}`;
  // A tool's brief schema may point here by name, even if a group shares it (wake).
  const tool = allowed.some((x) => x.name === t);
  const explicitGroup = t.startsWith("group:") ? t.slice(6) : null;
  const groups = tool ? [] : TOOL_GROUPS.filter((g) => explicitGroup === null ? g.id === t || g.doc === t : g.id === explicitGroup);
  if (groups.length) {
    const dir = omemSkillDir(), asked = new Set(groups.map((g) => g.id));
    const docs = [...new Set(groups.map((g) => g.doc ?? g.id))].map((d) => { const page = helpPage(dir, d); return page ? groupPage(page, asked) : ""; });
    const lists = groups.map((g) => {
      const mine = allowed.filter((x) => g.tools.includes(x.name));
      return `本次能用的${g.label}工具（${g.id}）：\n${mine.length ? mine.map((x) => `- ${x.name}：${summary(x.description)}`).join("\n") : "（无）"}`;
    });
    return `${docs.filter(Boolean).join("\n\n")}\n\n${lists.join("\n\n")}`.trim();
  }
  const dir = omemSkillDir(), pages = new Map([...new Set(TOOL_GROUPS.map((g) => g.doc ?? g.id))].flatMap((d) => { const page = helpPage(dir, d); return page ? [[d, page] as const] : []; }));
  const named = !tool && namedSection([...pages.values()], t);
  if (named) return named.text;
  if (/[\u4e00-\u9fff]/.test(t)) return `没有「${t}」这一节。${nearSections([...pages.values()], t).map((x, i) => `${i ? "" : "名字相近的："}「${x}」`).join("")}`;
  const names = t.split(/[,，\s]+/).filter(Boolean);
  // The practice that goes with the tools asked about, once each.
  const about = new Set(names.filter((n) => allowed.some((a) => a.name === n)).flatMap((n) => [...pages.values()].flatMap((p) => p.sections.filter((x) => x.tools.includes(n)))));
  return [...names
    .map((n) => {
      const x = allowed.find((a) => a.name === n);
      if (!x) return MERGED_TOOLS[n] ? `${n} 已并入 ${MERGED_TOOLS[n].into}：${MERGED_TOOLS[n].how}。` : OTHER_NAMES[n] ? `${n}：omem 没有这个工具，${OTHER_NAMES[n]}。` : `${n}：本次不能用或没有这个工具。`;
      const params = describeParams(x.inputSchema);
      return `## ${x.name}\n\n${x.description}\n\n参数：\n${params || "（无）"}`;
    }), ...[...about].map((x) => (x.text.length <= WITH_TOOL ? x.text : `做法较长，见 omem_help(topic="${x.title}")。`))]
    .join("\n\n");
}

export const SHELL_NOTE =
  "在终端里也能调：`omem tool <工具名> '<JSON参数>'`、`omem tool <工具名> 键=值 …`（值是 JSON 就按 JSON 解析）、`omem tool <工具名> -f 参数.json`，`omem tool help [主题]` 看说明。权限与这里相同。";
