import { capabilityAccess, capabilityLabel, globalCapability, isCapability } from "./capabilities.ts";
import { nameForOthers, OWNER, scopeFor } from "../../core/users.ts";
import type { App } from "../../core/app.ts";
import { TOOL_GROUPS, type ToolCapability } from "../../agents/tool-help.ts";
import { can, delegateSpaces, GLOBAL_PERMS, SPACE_PERMS, spacesWith, type GlobalPerm, type SpacePerm } from "./permissions.ts";

/** Exceptions to the capability declared on each tool group. */
const toolCapabilities: Record<string, ToolCapability> = {
  save_situation: "rules.own", start_situation: "situations.start",
  update_situation: "items.edit", mark_situation: "items.edit", escalate_situation: "items.edit", propose_situation: "items.edit",
  peer_search: "peers.search", peer_read: "peers.pull",
  generate_image: "media.images.generate", plugin_query: "ask.send", plugin_put: "memory.write",
  propose_ai_policy: "settings.ai.edit", propose_probe: "rules.probes.suggest",
  read_change: "profiles.changes.view", revise_proposal: "profiles.proposals.edit",
  propose_directions: "items.edit", trial_report: "items.edit", study_push: "items.edit",
  record_finding: "studies.findings.edit", revise_study_finding: "studies.findings.edit",
  queue_study_fixes: "studies.findings.edit", close_direction: "studies.directions.edit",
  list_recordings: "desktop.control", read_recording: "desktop.control", propose_operation_rule: "browser.rules.suggest",
  browser_tabs: "browser.view", browser_tabs_overview: "browser.overview", browser_tabs_propose: "ask.send", submit_tab_plan: "browser.overview",
  browser_read: "browser.read", browser_act: "browser.act", browser_fetch: "browser.fetch", browser_replay: "browser.replay",
  browser_login_state: "browser.login.view", browser_login_propose: "browser.login.manage", browser_login_switch: "browser.login.manage", browser_wait: "browser.view",
  code_git_status: "code.work.view", code_branch: "code.work.view", code_git_action: "coding.commit", apply_code_run: "coding.apply",
  ask_member_progress: "items.progress.ask", claim_commits: "items.edit",
  inspect_item_notification: "items.notifications.view", read_item_repair: "items.repairs.view",
  repair_item_association: "items.repairs.edit", refresh_item_notification: "lark.notifications.edit",
  web_research: "sources.edit",
  propose_mock_change: "sources.edit", link_site: "space.manage", relate_spaces: "space.manage",
  add_users: "settings.members", attention_rules: "sources.levels.edit", save_flow: "flows.edit",
  // Members may ask for people to be added: the owner approves on a card (or the bot adds them to the group they are talking in).
  lark_invite: "ask.send",
  // A new group made by omem's bot, owned by whoever asks (members too): their own words this turn, or their OK on a card.
  lark_chat_create: "ask.send",
  // Members can request approval in their current group and set a timer for themselves.
  // The handlers check the actual destination and the kind of wake.
  request_command_approval: "ask.send", wake: "ask.send", lark_react: "ask.send", ui_page: "ask.send",
  lark_send: "lark.send", lark_card: "lark.card", meeting_suggest: "ask.send",
  set_chat_watch: "listen.own", submit_playbook: "listen.own",
  reply_to_asker: "ask.send", mention_result: "ask.send", report_rule_failure: "ask.send", act_as: "rules.delegation.use",
  // Either grant makes the tool visible. The handler checks the specific action again on approval.
  lark_chat_manage: "ask.send",
  // A member's own turn in a Feishu chat: the bot reads that chat's earlier messages and attachments and sends a
  // file into it. The handlers keep a member to the chat of the turn (lark_chat_history's chat_id, larkGuard, messageFile's chat).
  lark_chat_history: "ask.send", lark_message_file: "ask.send", lark_send_file: "ask.send",
  // Anyone's run with a sandboxed browser may ask to borrow someone's browser profile: its owner decides on a card (remote/lending.ts).
  borrow_browser_profile: "ask.send",
  // lark-cli as whoever the run works for, on their own Feishu connection (lark-auth.ts): a member writes only as himself,
  // his own files directly and the rest after he approves (tools.ts ownerDocGate), never with the owner's login.
  lark_read: "connector.use", lark_write: "connector.use", lark_doc_authorize: "connector.use",
  list_lark_chats: "connector.use", set_lark_subscription: "connector.use", set_lark_capture_policy: "connector.use",
  set_lark_backfill: "lark.backfill", propose_knowledge_mapping: "lark.knowledge.suggest",
  // A run for a member (their personal space's 整理, the follow-up of their item) tells that member: the handler only
  // notifies the person the run is for, about their own items; staying quiet only hides that run's answer.
  notify: "ask.send", stay_quiet: "ask.send",
  read_decision_plan: "ask.send", save_decision_plan: "ask.send", propose_decision_plan: "ask.send",
  // The handlers check who may see and set which place; whoever may not gets a proposal to whoever may.
  read_search_plan: "search.use", try_search_plan: "search.use", save_search_plan: "search.use",
  // Hand-ins of runs a member's 关注 starts as him (channels/listen-member.ts): the handlers take them only from their own run kind.
  listen_triage: "ask.send", first_look_outcome: "ask.send",
  // Judging where material belongs: the archivist's runs (the owner's) and a 整理 run, a member's too over their own
  // space; the handler keeps it to those roles and the run's sources, and checks where it files to (agents/tools.ts).
  track_problem: "listen.own", revise_reply_outcome: "runs.operate", review_reply_outcomes: "runs.operate", classify_source: "sources.edit",
  create_space: "spaces.create", connect_repository: "coding.repositories", propose_archive_rule: "agents.manage",
  digest_sources: "sources.digest", digest_results: "sources.digest", submit_level_check: "memory.write", set_reading_pace: "sources.view", lark_wiki_crawl: "settings.manage",
  // The team's skills with agents.manage, one's own with 建自己的技能 (skills.own): memberToolAccess lets either through, the handler tells them apart.
  save_skill: "skills.own", share_skill: "skills.own",
  list_skills: "agents.view", read_skill: "agents.view", list_agents: "agents.view", list_ai_backends: "agents.view",
  run_agent: "runs.operate", ask_agent: "runs.operate", dispatch_work: "runs.operate", work_cancel: "runs.operate",
  work_review: "runs.operate", work_status: "runs.view", list_item_proposals: "items.view",
  propose_item_update: "memory.write", propose_item_commitment: "items.edit", resolve_item_proposal: "items.edit",
  // 整理结果与画像 (sources/findings.ts, sources/profiles.ts): reads filtered by what the reader may see, writes checked as the writer.
  record_findings: "memory.write", revise_source_finding: "memory.write", update_profile: "memory.write", read_findings: "sources.view", read_profile: "sources.view",
  // Everyone's own Feishu capture settings: the handler reads and changes only those of the person the run is for.
  my_capture: "ask.send",
  // What someone wants deleted of their own collected material: worked out, never carried out; whose it is to delete is judged per material.
  find_to_delete: "ask.send",
  // A QR image of a text, kept on the run (nothing of a space is read): anyone who may use the assistant.
  make_qr: "ask.send",
  // A chart of numbers handed in, kept on the run the same way.
  make_chart: "ask.send",
  suggest_next: "ask.send", say: "ask.send", show: "ask.send", withdraw_ask: "ask.send",
  scan: "search.use", find_symbol: "search.use", source_outline: "sources.view", list_sources: "sources.view",
  write_file: "sources.edit", save_note: "sources.edit", import_url: "sources.edit", annotate_source: "sources.edit", set_source_attention: "sources.edit",
  describe_source: "sources.edit", review_notes: "sources.edit",
  supervise_report: "items.operate",
  attach_object: "items.edit", preview_request: "items.edit", propose_request: "items.edit", note_item_change: "items.edit", submit_item_step: "items.edit",
  list_memory_folders: "memories.view", remember: "memory.write", supersede: "memory.write", forget: "memory.write",
  review_memories: "memory.write", organize_memories: "memory.write",
  write_page: "wiki.write", correct_page: "wiki.write", move_page: "wiki.write", confirm_page: "wiki.write", generate_wiki: "wiki.write", answer_wiki_question: "wiki.write",
  save_requirements: "memory.write", split_requirements: "memory.write",
  read_design: "designs.view", assess_design: "memory.write", settle_design: "memory.write",
  list_conversations: "conversations.view", read_conversation: "conversations.view",
  list_runs: "runs.view", read_run: "runs.view", long_task_status: "items.view",
  metric_read: "metrics.view", metric_define: "metrics.edit", metric_record: "metrics.edit",
  read_acceptance: "flows.view", read_flow_reviews: "flows.view", read_flow_object: "flows.operate", submit_flow_reconcile: "flows.operate", flow_start: "flows.operate", stage_report: "flows.operate", stage_reopen: "flows.operate", change_flow_steps: "flows.operate",
  switch_run_ai: "runs.operate", take_over_run: "runs.operate",
  ask_user: "ask.send", wait_answer: "ask.send", cancel_wake: "ask.send", personal_rules: "rules.own", list_rules: "rules.view", save_rule: "rules.edit", list_items: "items.view", read_item: "items.view", read_line_overview: "items.view",
  list_flows: "flows.view", upsert_item: "items.edit", search: "search.use", read_source: "sources.view",
  list_pages: "wiki.view", read_page: "wiki.view", recall: "memories.view", req_read: "requirements.view", req_tree: "requirements.view",
};

/**
 * Built-in plugins' tools (plugins/registry.ts groupTools: connect, the platform packs). They work as
 * whoever calls them: they read a platform through that person's own connection, and what they save
 * goes through the host, checked against the spaces that person may edit. So a read tool needs only the
 * assistant (ask.send) and one that writes needs sources.edit in some space of the run. A plugin from
 * the data directory is code the owner trusted for themself (in omem's process it can do anything
 * omem can): its tools stay the owner's, and so do the buttons on an item's platform objects
 * (the object-actions group).
 */
const pluginTools = new Map<string, ToolCapability>();
export function setPluginToolCapabilities(tools: { name: string; write: boolean; capability?: ToolCapability }[]) {
  for (const t of tools) pluginTools.set(t.name, t.capability ?? (t.write ? "sources.edit" : "ask.send"));
}
export function forgetPluginToolCapabilities(names: string[]) {
  for (const name of names) pluginTools.delete(name);
}

type ToolScope = { spaces: string[] | null; writable?: string[] };
const unrestricted: ToolScope = { spaces: null };

// These actions are part of a person's own assistant. The viewer presets can ask questions too.
const memberBasics = new Set(["use_owner_login", "request_command_approval", "wake", "lark_react", "ui_page", "learning_progress", "set_learning_goal", "create_card"]);

export function toolCapability(name: string): ToolCapability {
  if (Object.hasOwn(toolCapabilities, name)) return toolCapabilities[name];
  const plugin = pluginTools.get(name);
  if (plugin) return plugin;
  return TOOL_GROUPS.find(g => g.tools.includes(name))?.capability ?? "owner";
}

/** The instance owner's tool privileges do not follow a role copied to another account. */
export const isToolOwner = (userId: string) => userId === OWNER;

/** One permission snapshot per call or directory listing. */
export async function memberToolAccess(app: App, userId: string, scope: ToolScope = unrestricted) {
  const access = await capabilityAccess(app, userId);
  const spaces = await scopeFor(app, userId, scope.spaces);
  const allowedScope = { spaces, writable: scope.writable?.filter(id => !spaces || spaces.includes(id)) };
  const writableInRun = (ids: string[]) => ids.filter(id => (!spaces || spaces.includes(id)) && (!scope.writable || scope.writable.includes(id)));
  const global = new Map<GlobalPerm, boolean>();
  const legacy = new Map<SpacePerm, string[]>();
  let owner: string | undefined;
  const ownerName = async () => (owner ??= await nameForOthers(app, OWNER));
  return async (name: string): Promise<ToolScope | { deniedCapability: ToolCapability; reason: string }> => {
    const cap = toolCapability(name);
    // Report the missing prerequisite, even when the tool's primary permission is already granted.
    const denied = async (required: ToolCapability = cap) => {
      const refusal = (reason: string) => ({ deniedCapability: required, reason });
      if (required === "code.delegate") return refusal("本次能写的空间里，没有你能交办编码的仓库：要在仓库或它所属的空间里是“编辑”或“管理”，或有带“交办编码”的角色");
      if (required === "owner") return refusal(`这项操作仅限${await ownerName()}`);
      const inSpace = (label: string) => refusal(`在本次范围内没有这项权限。请核对目标空间的“${label}”和本次任务的空间范围`);
      if (isCapability(required)) return globalCapability(required)
        ? refusal(`在本次范围内没有这项权限：要${await ownerName()}在 设置 → 成员 打开“${capabilityLabel(required)}”`)
        : inSpace(capabilityLabel(required));
      if (required === "memory.write" || required === "wiki.write" || required === "space.manage") return inSpace(SPACE_PERMS[required]);
      return refusal(GLOBAL_PERMS[required] ? `在本次范围内没有这项权限。请核对角色中的“${GLOBAL_PERMS[required]}”` : "当前模块未启用这项权限");
    };
    if (!access.active) return { deniedCapability: cap, reason: "成员账号未启用" };
    if (name.startsWith("web_") && userId !== OWNER && (app.config.web.search.members === "off" || (name === "web_research" && app.config.web.search.members !== "all")))
      return { deniedCapability: cap, reason: "外部搜索已对成员关闭" };
    // The ordinary member's unrestricted conversation carries the list of all their own spaces.
    if (name === "create_space" || name === "connect_repository") {
      const normal = await scopeFor(app, userId, null);
      if ([scope.spaces, scope.writable].some(ids => ids && (!ids.length || !normal || normal.some(id => !ids.includes(id)))))
        return { deniedCapability: cap, reason: "新建空间或接入仓库需要在未限定空间的会话中发起" };
    }
    // Space-specific and general templates have distinct grants. Check the actual template again on save.
    if (name === "save_flow" && access.preset !== "owner") {
      const writable = writableInRun(access.spaces.filter(s => s.kind !== "personal" && access.source("flows.edit", s.id)).map(s => s.id));
      return writable.length || access.source("flows.templates") ? { ...allowedScope, writable }
        : { deniedCapability: cap, reason: "起草空间流程需要该空间的“改流程”，未指定空间需要“改通用流程”" };
    }
    if (name === "attention_rules" && access.source("sources.levels.manage")) return allowedScope;
    if (name === "set_lark_backfill" && !await can(app, userId, "connector.use")) return denied("connector.use");
    if (cap === "owner") return isToolOwner(userId) && access.preset === "owner" ? allowedScope : await denied();
    if (memberBasics.has(name) &&
        (access.kind !== "person" || access.preset === "viewer" || access.preset === "observer"))
      return { deniedCapability: cap, reason: "这项操作需要可使用个人助手的成员账号，访客、只读观察者和服务账号不能使用" };
    if (access.preset === "owner") return allowedScope;
    if (name.startsWith("browser_") || name === "submit_tab_plan") {
      if (!access.source("browser.view")) return { deniedCapability: "browser.view", reason: "请先授权连接自己的浏览器" };
      if (name === "browser_tabs_propose" && !access.source("browser.overview")) return denied("browser.overview");
      if (name === "browser_replay" && !access.source("browser.read")) return denied("browser.read");
      if (name === "browser_replay" && !access.source("browser.act")) return denied("browser.act");
      if ((name === "browser_login_propose" || name === "browser_login_switch") && !access.source("browser.login.view")) return denied("browser.login.view");
    }
    if (name === "lark_chat_manage" && !access.source("lark.pin") && !access.source("lark.rename"))
      return { deniedCapability: cap, reason: "请在设置 → 成员中授权飞书 Pin 和取消 Pin，或修改群名" };
    if (name === "revise_proposal" && !await can(app, userId, "agents.manage"))
      return { deniedCapability: "agents.manage", reason: "修改档案提议还需管理助手" };
    if (name === "save_skill") return access.source("skills.own") || await can(app, userId, "agents.manage") ? allowedScope : await denied();
    // Research may reference materials in other readable spaces. Check the item grant in
    // the handler without filtering away the separately authorized repository and evidence.
    if (cap === "studies.view" || cap === "studies.findings.edit" || cap === "studies.directions.edit") {
      const range = cap === "studies.view" ? spaces : scope.writable ?? spaces;
      if (access.spaces.some(s => (!range || range.includes(s.id)) && (access.source(cap, s.id) ||
        name === "revise_study_finding" && access.source("studies.findings.decide", s.id)))) return allowedScope;
      return name === "revise_study_finding"
        ? { deniedCapability: cap, reason: "请核对研究所在空间和本次可写范围。改内容需要“维护研究发现”，改状态需要“判定研究发现”" }
        : await denied();
    }
    if (["code_branch", "code_git_status", "code_git_action", "apply_code_run"].includes(name)) {
      const read = name === "code_branch" || name === "code_git_status";
      const capable = access.spaces.filter(s => s.kind === "repo" && (!spaces || spaces.includes(s.id)) &&
        access.source("code.work.view", s.id) && access.source("sources.view", s.id) &&
        (read || access.source(name === "code_git_action" ? "coding.commit" : "coding.apply", s.id) || access.source("coding.push", s.id))
      ).map(s => s.id);
      const required = "请核对本次交办的仓库范围，每个仓库都要能“看材料”和“看编码”";
      if (read) return capable.length ? { ...allowedScope, spaces: capable } : { deniedCapability: cap, reason: required };
      const writable = writableInRun(capable);
      return writable.length ? { ...allowedScope, writable } : { deniedCapability: cap,
        reason: `${required}。在本次可写仓库中，按操作还需“${name === "code_git_action" ? "提交代码" : "应用交办改动"}”或“推送代码”` };
    }
    if (name === "save_situation") {
      if (!access.source("rules.own.ai")) return { deniedCapability: "rules.own.ai", reason: "设置持续跟进还需自己的规则里用 AI" };
      const eligible = access.spaces.filter(s => (!spaces || spaces.includes(s.id)) && access.source("items.edit", s.id) && !s.mirror &&
        (s.kind === "personal" ? s.owner_id === userId && access.source("rules.own")
          : access.source("rules.space.edit", s.id) || access.source("rules.edit"))).map(s => s.id);
      const writable = writableInRun(eligible);
      return writable.length ? { ...allowedScope, writable } : { deniedCapability: cap,
        reason: "本次可写空间需要“改事项”。个人空间还需“管自己的规则”，项目空间还需“改空间规则”或“改所有规则”" };
    }
    if (cap === "peers.search" || cap === "peers.pull") {
      const permitted = access.spaces.filter(s => s.mirror && (!spaces || spaces.includes(s.id)) && access.source(cap, s.id)
        && access.source(cap === "peers.search" ? "search.use" : "sources.view", s.id)).map(s => s.id);
      return permitted.length ? { ...allowedScope, spaces: permitted } : { deniedCapability: cap,
        reason: `请在本次范围内的镜像空间核对“${capabilityLabel(cap)}”和“${capabilityLabel(cap === "peers.search" ? "search.use" : "sources.view")}”` };
    }
    if (name === "list_rules" || name === "save_rule") {
      // A global grant retains its existing scope; a space grant is only for shared
      // rules within that space, with the rule handler enforcing the actual target.
      const read = name === "list_rules";
      if (access.source(read ? "rules.view" : "rules.edit")) return allowedScope;
      const permitted = access.spaces.filter(s => (!spaces || spaces.includes(s.id)) &&
        (access.source("rules.space.edit", s.id) || (read && access.source("rules.space.view", s.id)))).map(s => s.id);
      if (read) return permitted.length ? { ...allowedScope, spaces: permitted } : await denied();
      const writable = writableInRun(permitted);
      return writable.length ? { ...allowedScope, spaces: writable, writable } : await denied();
    }
    // Retrieval metadata can belong to either kind; the handler checks the target permission.
    if (name === "add_asks") {
      const writable = writableInRun([...new Set([...(await spacesWith(app, userId, "wiki.write") ?? []), ...(await spacesWith(app, userId, "memory.write") ?? [])])]);
      return writable.length ? { ...allowedScope, writable } : await denied();
    }
    if (cap === "memory.write" || cap === "wiki.write" || cap === "space.manage") {
      if (!legacy.has(cap)) legacy.set(cap, writableInRun(await spacesWith(app, userId, cap) ?? []));
      const writable = legacy.get(cap)!;
      return writable.length ? { ...allowedScope, writable } : await denied();
    }
    if (!isCapability(cap)) {
      // 交办编码 goes by space too: offered when this run may write one they may delegate in; the call names its repositories.
      if (!global.has(cap)) global.set(cap, await can(app, userId, cap) || (cap === "code.delegate" && writableInRun(await delegateSpaces(app, userId) ?? []).length > 0));
      return global.get(cap) ? allowedScope : await denied();
    }
    if (globalCapability(cap)) return access.source(cap) ? allowedScope : await denied();
    const write = cap.endsWith(".edit") || cap.endsWith(".operate") || cap === "sources.digest";
    const own = cap === "items.view" || cap === "runs.view";
    const capable = access.spaces.filter(s => (!scope.spaces || scope.spaces.includes(s.id)) &&
      (name !== "find_symbol" || access.source("sources.view", s.id)) &&
      (access.source(cap, s.id, own) || (name === "upsert_item" && access.source("items.operate", s.id)))).map(s => s.id);
    if (write) {
      const writable = writableInRun(capable);
      return writable.length ? { ...allowedScope, writable } : await denied();
    }
    return capable.length ? { ...allowedScope, spaces: capable } : await denied();
  };
}

export async function toolAllowed(app: App, userId: string, name: string) {
  return !!userId && !("deniedCapability" in await (await memberToolAccess(app, userId))(name));
}

export async function trimTools(app: App, userId: string, tools: Set<string>, scope?: ToolScope) {
  const allowed = await memberToolAccess(app, userId, scope);
  for (const name of tools) if ("deniedCapability" in await allowed(name)) tools.delete(name);
}
