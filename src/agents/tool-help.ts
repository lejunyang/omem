import { PAIR_LABELS } from "./pair-labels.ts";
/**
 * How omem's tools are offered to agents. A run sees its frequently used tools as MCP tools
 * of their own; everything else it may use goes through omem_help / omem_call (or `omem tool`
 * in a shell), so 100 tool schemas do not sit in every session's context. Which tools a run
 * may use is still decided by its token (tools.ts callTool), whichever way it calls them.
 */
import type { Capability } from "../auth/capabilities.ts";
import type { GlobalPerm } from "../auth/permissions.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Offered as their own MCP tools whenever a run may use them. */
export const CORE_TOOLS = new Set([
  "list_spaces", "search", "scan", "read_source", "source_outline", "find_symbol", "list_pages", "read_page", "write_page",
  "recall", "remember", "supersede", "list_items", "read_item", "upsert_item", "notify",
  "list_conversations", "read_conversation", "list_skills", "read_skill",
  "ask_user", "wait_answer", "suggest_next", "say", "show", "lark_send",
  "list_sources", "write_file", "list_runs", "read_run", "wake", "cancel_wake",
]);
/** What a background role exists to hand in: always its own tool, and only for that role. */
/**
 * Tools that start or continue coding or a review (a delegation, its next round, a fix of a review,
 * the owner's words to a running round, a retried change item): runs that may not hand work on (an
 * assistant task, a hand-off, a lent run, a rule's or a mention's handling) are denied all of them.
 * A new tool that queues coding or review rounds goes here.
 */
export const CODE_STARTERS = ["delegate_code", "review_branch", "continue_code_run", "settle_code_task", "uidesign_proto_promote", "uidesign_fix"];

/** Local conversation work. The writes require run_agent; none are lent to workers. */
export const WORK_BOARD_TOOLS = ["dispatch_work", "work_status", "work_review", "work_cancel"];
export const WEB_TOOL_NAMES = ["web_search", "web_read", "web_research", "web_research_status"] as const;

export const ROLE_TOOLS = ["pair_progress", "pair_note", "pair_verdict", "pair_look", "pair_merge","submit_tab_plan", "name_work_branch", "claim_commits", "note_item_change", "submit_item_step", "describe_source", "classify_source", "propose_archive_rule", "review_notes", "review_memories", "settle_items", "submit_plan", "submit_review", "submit_change_points", "review_task", "code_workspace", "rule_review", "propose_knowledge_mapping", "plan_tasks", "finish_task", "report_task", "ask_reviewer", "dispatch_tasks", "verify_tasks", "plan_review", "rule_dispute", "attach_artifact", "report_tests", "submit_brief", "submit_design", "reply_to_asker", "submit_page_check", "submit_level_check", "settle_wiki_question", "meeting_suggest", "submit_playbook", "review_reply_outcomes", "settle_leads", "settle_nominations", "submit_line_state", "propose_lines", "meeting_outcomes", "read_flow_object", "submit_flow_reconcile", "update_situation", "escalate_situation", "mark_situation", "read_situation_review", "propose_situation", "sync_assigned_item", "first_look_outcome", "mention_result", "listen_triage"];
for (const t of ROLE_TOOLS) CORE_TOOLS.add(t);
ROLE_TOOLS.push("supervise_report", "record_follow_trial");
CORE_TOOLS.add("supervise_report");
ROLE_TOOLS.push("pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login");
for (const t of ["pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login"]) CORE_TOOLS.add(t);
ROLE_TOOLS.push("sync_branch");
CORE_TOOLS.add("sync_branch");
// 整理 hands in what a batch said (docs/v2/source-findings.md); everything else reads them with read_findings.
ROLE_TOOLS.push("record_findings");
CORE_TOOLS.add("record_findings");
// The design assistant hands in what it found out (uidesign/briefs.ts); only its profile names it.
ROLE_TOOLS.push("uidesign_brief");
CORE_TOOLS.add("uidesign_brief");
// The prototyper hands in its versions and its delivery note (uidesign/protos.ts); only its profile names them.
ROLE_TOOLS.push("uidesign_proto_snapshot", "uidesign_proto_handoff");
for (const t of ["uidesign_proto_snapshot", "uidesign_proto_handoff"]) CORE_TOOLS.add(t);
/**
 * A run allowed this few tools gets every one of them directly: a background role or profile
 * with an exact list just over the line otherwise spends a turn on omem_help for each tool it
 * reaches through omem_call, which costs more than the schemas would.
 */
export const DIRECT_ALL = 30;

/**
 * The tool set by what a run uses it for, small enough that a profile takes only the purposes it
 * needs (`group:read` without `group:curate`). Every tool is in exactly one group
 * (test/tool-help.test.ts); a new tool goes into the group of its purpose, or a new group when none
 * fits, never a catch-all. `doc` is the reference page at skills/omem/references/<doc>.md (several
 * groups share one; plugin groups have none), what omem_help(<group>) returns.
 */
export type ToolCapability = Capability | GlobalPerm | "memory.write" | "wiki.write" | "owner";
export const TOOL_GROUPS: { capability: ToolCapability; id: string; label: string; doc?: string; tools: readonly string[] }[] = [
  { id: "web", capability: "search.use", label: "外部搜索与调研", doc: "web", tools: WEB_TOOL_NAMES },
  { id: "study", capability: "owner", label: "研究：方向、试验和发现", doc: "flows", tools: ["propose_directions", "trial_report", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "study_push"] },
  { id: "flow", capability: "owner", label: "流程：一件事的阶段和关卡", doc: "flows", tools: ["list_flows", "save_flow", "flow_start", "stage_report", "stage_reopen", "note_item_change", "submit_item_step", "claim_commits", "attach_object", "read_flow_reviews", "read_flow_object", "submit_flow_reconcile"] },
  { id: "read", capability: "sources.view", label: "查找与阅读材料", doc: "sources", tools: ["list_spaces", "search", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "list_conversations", "read_conversation", "peer_search", "peer_read", "who_can", "read_situation_review", "read_findings", "read_profile"] },
  { id: "collect", capability: "sources.edit", label: "收进材料", doc: "sources", tools: ["import_url", "save_note", "write_file", "move_file", "digest_sources", "lark_wiki_crawl"] },
  { id: "curate", capability: "owner", label: "空间与材料治理", doc: "sources", tools: ["create_space", "connect_repository", "relate_spaces", "add_users", "set_source_attention", "annotate_source", "review_notes", "attention_rules", "describe_source", "classify_source", "propose_archive_rule", "record_findings", "revise_source_finding", "update_profile"] },
  { id: "memory", capability: "memory.write", label: "记忆", doc: "memory", tools: ["recall", "remember", "supersede", "forget", "review_memories", "list_memory_folders", "organize_memories"] },
  { id: "track", capability: "items.edit", label: "事项与需求", doc: "items", tools: ["req_tree", "req_read", "save_requirements", "split_requirements", "list_items", "read_item", "upsert_item", "settle_items", "propose_item_update", "list_item_proposals", "resolve_item_proposal", "submit_line_state", "propose_lines", "meeting_outcomes", "sync_assigned_item"] },
  { id: "lines", capability: "items.edit", label: "共同的线的跟进人", doc: "items", tools: ["line_people"] },
  { id: "notifications", capability: "agents.manage", label: "事项通知排查", doc: "items", tools: ["repair_item_association", "inspect_item_notification", "read_item_repair", "refresh_item_notification", "ignore_notification_rule"] },
  { id: "wiki", capability: "wiki.write", label: "Wiki", doc: "wiki", tools: ["list_pages", "read_page", "write_page", "correct_page", "move_page", "confirm_page", "generate_wiki", "submit_plan", "submit_page_check", "submit_level_check", "settle_wiki_question", "answer_wiki_question"] },
  { id: "distill", capability: "memory.write", label: "沉淀：提名该补或该改的知识、核查线索、给提名下结论", doc: "wiki", tools: ["nominate_distill", "settle_leads", "settle_nominations", "add_asks"] },
  { id: "supervise", capability: "items.edit", label: "长任务跟进", doc: "supervise", tools: ["start_long_task", "message_supervisor", "long_task_status", "supervise_report", "record_follow_trial"] },
  { id: "delegate", capability: "owner", label: "交给别的 Agent 与查看运行", doc: "agents", tools: ["list_agents", "run_agent", ...WORK_BOARD_TOOLS, "ask_agent", "list_ai_backends", "propose_ai_policy", "switch_run_ai", "list_runs", "read_run", "take_over_run", "revise_reply_outcome", "review_reply_outcomes"] },
  { id: "pair", capability: "ask.send", label: `${PAIR_LABELS.name} 进展与检查`, doc: "agents", tools: ["pair_progress", "pair_note", "pair_verdict", "pair_look", "pair_merge"] },
  { id: "front", capability: "ask.send", label: "前台轮转交与停止", doc: "agents", tools: ["pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login"] },
  { id: "skills", capability: "agents.manage", label: "技能与档案", doc: "agents", tools: ["list_skills", "read_skill", "save_skill", "share_skill", "organize_skills", "save_agent", "propose_profile_change", "read_change", "revise_proposal"] },
  { id: "mock", capability: "sources.view", label: "浏览器 Mock 集与站点归属", doc: "mock", tools: ["list_mock_sets", "read_mock_set", "propose_mock_change", "link_site"] },
  { id: "uidesign", capability: "sources.view", label: "界面设计：规范、检查与对照、简报", doc: "uidesign", tools: ["uidesign_spec", "uidesign_spec_propose", "uidesign_lint", "uidesign_probe", "uidesign_check", "uidesign_findings", "uidesign_brief"] },
  { id: "uidesign-proto", capability: "sources.view", label: "界面设计：原型的发起、继续、批注、交版本和转正", doc: "uidesign", tools: ["uidesign_proto_start", "uidesign_proto_continue", "uidesign_proto_status", "uidesign_proto_comments", "uidesign_proto_snapshot", "uidesign_proto_handoff", "uidesign_proto_promote"] },
  // The style-only delegation (uidesign/fix.ts): the owner, and members the owner gave uidesign.fix on a repository.
  { id: "uidesign-fix", capability: "uidesign.fix", label: "界面设计：只改样式的交办", doc: "uidesign", tools: ["uidesign_fix"] },
  { id: "browser", capability: "owner", label: "本人的浏览器", doc: "browser", tools: ["browser_tabs", "browser_read", "browser_act", "browser_fetch", "browser_wait", "browser_replay", "browser_login_state", "browser_login_propose", "browser_login_switch", "browser_tabs_overview", "browser_tabs_propose", "submit_tab_plan"] },
  { id: "remote", capability: "owner", label: "远程操作的录制，借用别人的浏览器资料", doc: "remote", tools: ["list_recordings", "read_recording", "propose_operation_rule", "borrow_browser_profile"] },
  { id: "ask", capability: "owner", label: "问人与通知", doc: "owner", tools: ["ask_user", "ask_member_progress", "wait_answer", "withdraw_ask", "suggest_next", "say", "show", "ui_page", "notify", "stay_quiet", "mention_result"] },
  { id: "wake", capability: "owner", label: "唤醒、规则与在跟的问题", doc: "owner", tools: ["wake", "cancel_wake", "track_problem", "list_rules", "save_rule", "report_rule_failure", "act_as", "save_situation", "start_situation", "update_situation", "escalate_situation", "mark_situation", "propose_situation", "propose_probe", "first_look_outcome"] },
  { id: "coding", capability: "code.delegate", label: "编码交办与跟进", doc: "code", tools: ["propose_repo_lesson", "delegate_code", "review_branch", "share_review", "continue_code_run", "revise_finding", "stop_code_run", "resplit_change_points", "retry_code_progress", "apply_code_run", "settle_code_task"] },
  { id: "evals", capability: "owner", label: "评测集：收录原问答和评分要点", doc: "agents", tools: ["collect_eval_case"] },
  { id: "improve", capability: "code.delegate", label: "改进循环：度量、留下或回退", doc: "code", tools: ["improve_start", "improve_round", "improve_status"] },
  { id: "design", capability: "owner", label: "方案：读、评估别人的方案、确认", doc: "code", tools: ["read_design", "assess_design", "settle_design"] },
  { id: "git", capability: "code.delegate", label: "代码仓库与 Git", doc: "code", tools: ["name_work_branch", "list_branches", "code_branch", "clean_code_runs", "set_code_workspaces", "code_git_status", "code_git_action", "code_history", "sync_branch", "code_ci"] },
  { id: "code-handin", capability: "code.delegate", label: "编码与评审角色交结果", doc: "code", tools: ["review_task", "code_workspace", "submit_review", "submit_change_points", "rule_review", "plan_tasks", "finish_task", "report_task", "ask_reviewer", "dispatch_tasks", "verify_tasks", "plan_review", "rule_dispute", "submit_brief", "submit_design"] },
  { id: "code-results", capability: "code.delegate", label: "编码的验证结果：截图、报告与测试结果", doc: "code", tools: ["attach_artifact", "report_tests"] },
  { id: "commands", capability: "ask.send", label: "执行命令：终端执行不了时经 omem 运行受保护命令，报告命令为什么失败（登录、权限、沙箱、找不到程序）", doc: "commands", tools: ["run_protected_command", "report_command_trouble"] },
  { id: "lark-msg", capability: "owner", label: "飞书消息、卡片与建群", doc: "lark", tools: ["lark_send", "lark_react", "meeting_suggest", "lark_card", "request_command_approval", "lark_send_file", "lark_message_file", "lark_chat_history", "lark_chat_create", "reply_to_asker"] },
  { id: "lark-docs", capability: "connector.use", label: "以运行用户身份读写飞书文档", doc: "lark", tools: ["lark_doc_fetch", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize"] },
  { id: "lark-owner", capability: "owner", label: "以本人身份读写飞书的表格、多维表格、任务，拉人进群", doc: "lark", tools: ["lark_read", "lark_write", "lark_invite"] },
  { id: "lark-capture", capability: "owner", label: "飞书采集设置", doc: "lark", tools: ["list_lark_chats", "set_chat_watch", "set_lark_backfill", "set_lark_capture_policy", "set_lark_subscription", "propose_knowledge_mapping", "submit_playbook", "listen_triage"] },
  { id: "learning", capability: "owner", label: "学习", doc: "learning", tools: ["create_card", "set_learning_goal", "learning_progress"] },
  { id: "data", capability: "memory.write", label: "数据：指标、采集和报表", doc: "data", tools: ["metric_define", "metric_record", "metric_read"] },
  { id: "media", capability: "owner", label: "图片生成与二维码", doc: "media", tools: ["generate_image", "make_qr"] },
  { id: "plugins", capability: "owner", label: "插件", doc: "plugins", tools: ["plugin_query", "plugin_put"] },
  // Filled by the plugin of the same id when it loads (connect_list, connect_read…): roles name the group
  // before the plugin is there, and its tools come with it.
  { id: "english", capability: "owner", label: "英语练习与今日学习", doc: "learning", tools: [] },
  { id: "connect", capability: "owner", label: "已连接平台的读取与同步", doc: "connect", tools: [] },
  // The built-in GitHub plugin's tools by purpose (PluginTool.group), as the person who connected GitHub.
  { id: "github", capability: "owner", label: "GitHub：读仓库、PR、issue 和搜索", doc: "github", tools: [] },
  { id: "github-write", capability: "owner", label: "GitHub：开改 PR 和 issue、评审、评论、分支和发布", doc: "github", tools: [] },
  { id: "github-ci", capability: "owner", label: "GitHub：检查和 Actions 运行（看日志、重跑、手动触发）", doc: "github", tools: [] },
  // The built-in Figma plugin's tools (plugins/figma), as the caller's Figma connection (or one shared with them).
  { id: "figma", capability: "owner", label: "Figma：读节点、渲染图、变量和组件", doc: "uidesign", tools: [] },
  { id: "figma-write", capability: "owner", label: "Figma：在节点上发评论、挂开发资源链接", doc: "uidesign", tools: [] },
  // The caller's own canvas through the omem Figma plugin they paired and have open (uidesign/figma-plugin/): members use their own.
  { id: "figma-canvas", capability: "sources.view", label: "Figma 画布：经自己开着的 omem 插件读选中、画图、标问题、按原型生成图层", doc: "uidesign", tools: ["figma_canvas_status", "figma_canvas_selection", "figma_canvas_draw", "figma_canvas_annotate", "figma_canvas_from_proto"] },
  // Filled by plugins whose object kinds declare actions (github_merge_pull_request…): the same tools as
  // the buttons on an item's object cards, each under its own approval rung (src/flows/object-actions.ts).
  { id: "object-actions", capability: "owner", label: "平台对象的动作（合并请求的合并……）", doc: "flows", tools: [] },
];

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

/** `group:<id>` entries that name no group. */
export const unknownGroups = (list: string[]) => list.filter((t) => /^group:/.test(t) && !TOOL_GROUPS.some((g) => g.id === t.slice(6)));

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

function grouped(tools: ToolInfo[]) {
  const names = new Set(tools.map((t) => t.name));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const g of TOOL_GROUPS) {
    const mine = tools.filter((t) => g.tools.includes(t.name) && !seen.has(t.name));
    if (!mine.length) continue;
    for (const t of mine) seen.add(t.name);
    out.push(`${g.label}（${g.id}）：\n${mine.map((t) => `- ${t.name}：${summary(t.description)}`).join("\n")}`);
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
      description: `查看 omem 工具的用法：topic 填工具名（可用逗号分隔多个）看完整说明和参数；填分组 id（${TOOL_GROUPS.map((g) => g.id).join("、")}，或插件 id）看这一类的做法和要点；不填列出本次能用的全部工具。`,
      inputSchema: { type: "object", properties: { topic: { type: "string", description: "工具名、分组 id，或不填" } } },
    },
    {
      name: "omem_call",
      description: `调用下面这些没有单独列出的 omem 工具（权限和直接调用一样）。不确定参数时先 omem_help(topic=工具名)。\n\n${grouped(rest)}`,
      inputSchema: {
        type: "object",
        properties: { tool: { type: "string", description: "工具名" }, args: { type: "object", description: "该工具的参数（对象）", additionalProperties: true } },
        required: ["tool"],
      },
    },
  ];
}

/** Readable parameter list from a JSON Schema: what a model needs to fill the call. */
export function describeParams(schema: Record<string, unknown>, indent = ""): string {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required ?? []) as string[]);
  const lines: string[] = [];
  for (const [name, p] of Object.entries(props)) {
    const s = unwrap(p);
    const desc = (p.description ?? s.description ?? "") as string;
    lines.push(`${indent}- ${name}（${typeName(s)}${required.has(name) ? "，必填" : ""}）${desc ? `：${desc}` : ""}`);
    const item = s.type === "array" ? unwrap((s.items ?? {}) as Record<string, unknown>) : s;
    if (item.properties && indent.length < 8) lines.push(describeParams(item, indent + "  "));
  }
  return lines.join("\n");
}

function unwrap(s: Record<string, unknown>): Record<string, unknown> {
  const alt = (s.anyOf ?? s.oneOf) as Record<string, unknown>[] | undefined;
  if (alt) {
    const real = alt.filter((a) => a.type !== "null");
    if (real.length === 1) return { ...unwrap(real[0]), description: s.description ?? real[0].description };
  }
  return s;
}

function typeName(s: Record<string, unknown>): string {
  if (s.enum) return (s.enum as unknown[]).map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  const alt = (s.anyOf ?? s.oneOf) as Record<string, unknown>[] | undefined;
  if (alt) return alt.map((a) => typeName(unwrap(a))).join(" | ");
  if (s.type === "array") return `${typeName(unwrap((s.items ?? {}) as Record<string, unknown>))}[]`;
  return Array.isArray(s.type) ? s.type.join(" | ") : ((s.type as string) ?? "任意");
}

/** omem_help: one or more tools in full, an area's reference page, or everything this run may use. */
export function helpText(allowed: ToolInfo[], topic?: string | null): string {
  const t = topic?.trim();
  if (!t)
    return `本次能用的 omem 工具（omem_help(topic=工具名) 看参数，omem_help(topic=分组) 看这类的做法）：\n\n${grouped(allowed)}\n\n${SHELL_NOTE}`;
  // A group id, or a reference page several groups share.
  const groups = TOOL_GROUPS.filter((g) => g.id === t || g.doc === t);
  if (groups.length) {
    const dir = omemSkillDir();
    const docs = [...new Set(groups.map((g) => g.doc ?? g.id))].map((d) => {
      const file = dir && join(dir, "references", `${d}.md`);
      return file && existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim() : "";
    });
    const lists = groups.map((g) => {
      const mine = allowed.filter((x) => g.tools.includes(x.name));
      return `本次能用的${g.label}工具（${g.id}）：\n${mine.length ? mine.map((x) => `- ${x.name}：${summary(x.description)}`).join("\n") : "（无）"}`;
    });
    return `${docs.filter(Boolean).join("\n\n")}\n\n${lists.join("\n\n")}`.trim();
  }
  const names = t.split(/[,，\s]+/).filter(Boolean);
  return names
    .map((n) => {
      const x = allowed.find((a) => a.name === n);
      if (!x) return MERGED_TOOLS[n] ? `${n} 已并入 ${MERGED_TOOLS[n].into}：${MERGED_TOOLS[n].how}。` : `${n}：本次不能用或没有这个工具。`;
      const params = describeParams(x.inputSchema);
      return `## ${x.name}\n\n${x.description}\n\n参数：\n${params || "（无）"}`;
    })
    .join("\n\n");
}

export const SHELL_NOTE =
  "在终端里也能调：`omem tool <工具名> '<JSON参数>'`、`omem tool <工具名> 键=值 …`（值是 JSON 就按 JSON 解析）、`omem tool <工具名> -f 参数.json`，`omem tool help [主题]` 看说明。权限与这里相同。";
