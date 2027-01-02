import { dataActive } from "../../../context/metrics/definitions.ts";
import { delimiter } from "node:path";
import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../../core/seq.ts";
import { memberGitEnv } from "../git/owner-git.ts";
import { ownModelProfile } from "../credentials/member-model-launch.ts";
import { loadRole, roleFromText } from "../load-role.ts";
import { workRepos } from "../backends/backend-eligibility.ts";
import { sandboxPackageEnv } from "../credentials/downloads.ts";
import { commandEntryNotes, entryNotes, visibleCommands } from "../commands/command-entry.ts";
import { commandLoginNote } from "../credentials/credential-execution.ts";
import { commandDeclarations, credentialMethods, protectedCommandLabels } from "../credentials/credential-registry.ts";
import { sceneWords, toolSections, type InstructionScene } from "../prompt/instruction-sections.ts";
import { spacesWithCapability } from "../../identity/capabilities.ts";
import { can, delegationInSandbox, isOwner } from "../../identity/permissions.ts";
import { meshNote } from "../../peers/mesh.ts";
import { REVIEW_TOOLS } from "../../../loops/coding/review/review.ts";
import { acquireSandboxTmp } from "../sandbox/sandbox-tmp.ts";
import { markSandboxedRun, unmarkSandboxedRun } from "./run-trouble.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../../core/app.ts";
import { keyedModelInfo, allProfiles, type AgentProfile, type RoleName } from "../../../core/config.ts";
import { findSpace, kindLabel, relatedSpaces, spaceDir } from "../../../core/spaces.ts";
import { one, run, dbLater } from "../../../core/db.ts";
import { processAccessDigest } from "../host/host-access.ts";
import { HttpError } from "../../../core/util.ts";
import { spaceGuide } from "../../../context/wiki/store.ts";
import { backendAvailable } from "../backends/availability.ts";
import { networkReason } from "../egress/network-policy.ts";
import { choosableProfiles, sourceOf } from "../backends/capacity.ts";
import { routingCandidates, candidateWhen } from "../backends/choose-ai.ts";
import { catalogEntry, installHint, pluginBackendStatus, referencedPluginProfiles } from "../backends/catalog.ts";
import { cloudAccess } from "../backends/cloud-probe.ts";
import { cloudToolGuide } from "../backends/cloud-tools.ts";
import { backendCapabilities, type BackendCapabilities } from "../backends/capabilities.ts";
import { DOUBAO_CLI_INSTALL, DOUBAO_TOOL_NOTE, doubaoFeatures } from "../../../adapters/backends/doubao/doubao-cli.ts";
import { dropUnavailable, issueToolToken, onToolTokenRevoked, toolList } from "../../../agents/tools.ts";
import { aiUsageText, type AgentEvent, type AgentRequest, type InstructionParts, type McpAccess } from "../types.ts";
import { nameForOthers, OWNER, personalSpaceId, scopeFor, userName } from "../../../core/users.ts";
import { pluginSourceSpaces } from "../../modules/plugins/registry.ts";
import { memberToolAccess, trimTools } from "../../identity/tools.ts";
import { readersFor } from "../../identity/run-subjects.ts";
import { listAgentSpecs, DEFAULT_SPEC_TOOLS, hiddenGroupMembers, skillsOutsideScope, type AgentSpec, type McpServerSpec } from "../prompt/specs.ts";
import { skillBlock, skillSuggestReady, suggestSkills } from "../../../context/skills/skill-suggest.ts";
import { DIRECT_ALL, expandTools, SEARCH_PLAN_TOOLS, WEB_TOOL_NAMES } from "../../../agents/tool-help.ts";
import { GUEST_ROLES, roleOverlay, packagedRoleText } from "../prompt/builtin-roles.ts";
import { guestCommandsNote, guestToolForbidden } from "../prompt/guest-policy.ts";
import { agentToolEnv, backendEnv, backendPath } from "../../../agents/tool-cli.ts";
import { mcpServersFor } from "../mcp-servers.ts";
import { commandGateDir } from "../commands/command-gate.ts";
import { watchCommandGate } from "../commands/command-gate-watch.ts";
import { categoryStatus, withKeyedUser } from "../ai/ai-keys.ts";
import { runBrowserProfilesRoot } from "../accounts/accounts.ts";
import { addRunEvent, runUser } from "./runs.ts";
import { environmentBlocks, injectionBase, runContextBase, type ContextBase } from "./context-inputs.ts";
import { canonical, runAccess, under } from "../sandbox/own-sandbox.ts";
import { hideLinkedFolders, ownCommandWorkspace, ownRun } from "./own-run.ts";
import { memberWorkspaceWithGrants } from "../sandbox/mount-plan.ts";
import { applyGrants } from "../sandbox/sandbox-grants.ts";
import { registerSandboxPlan } from "../sandbox/sandbox-recovery.ts";
import { workspaceMounts } from "../../../loops/coding/branch/workspaces.ts";
import { accountOf, egressRequested, egressSupport, type WorkspaceMounts } from "../sandbox/sandbox.ts";
import { currentRules } from "../commands/operation-policy.ts";
import { extensions } from "../../modules/extension-points.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { modules } from "../../modules/sync.ts";
import { runKinds } from "./run-kinds.ts";
import type { RoleRunInput } from "./runner.ts";
import type { AnswerStyle } from "../answer/choose.ts";
import { type LessonSet, ABOUT_CHARS, formatLessons, ownNames, standingLessons, type ReplayArm } from "./lessons.ts";
import { type Actor, recordRunAI, accountProfile } from "./profiles.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** What a run is told about the spaces related to its own. */
function relatedGuide(related: { via?: string; space: string; name: string; kind: string; note: string }[], readOnly: boolean, searchTools: string, writesHere = true) {
  return [
    ...(related.some(r => r.via === "descendant") ? ["本空间整理公共约定、业务全景和跨业务关系。下级已有的细节，查它的页面和原文后引用，避免重复写。"] : []),
    ...(related.some(r => r.via === "ancestor") ? ["本业务的细节留在本空间。涉及公共约定，先查上级空间。"] : []),
    ...related.map((r) => `- ${r.space}（${r.name}，${kindLabel(r.kind)}）${r.note ? `：${r.note}` : ""}`),
    "",
    searchTools ? `${searchTools} 不指定 space 时会同时查当前空间和这些空间，结果里标出所在空间；${related.some(r => r.via === "descendant") ? "指定业务空间也查它的下级" : "只查当前空间就传 space"}。问题或材料涉及它们（调用、依赖、共用的约定）时去读它们的材料和页面，不要只凭当前空间下结论。${readOnly ? `这次对这些空间只能读${writesHere ? "：记忆、事项、页面只写进当前空间" : ""}，用到它们的材料时照常引用材料。` : ""}` : "",
  ].join("\n").trimEnd();
}
/**
 * The shared guide, without the sections about tools this run does not have: a section whose heading
 * is followed by `<!-- tools: a b -->` stays when the run has any of them (a coder reads nothing
 * about items, wake-ups or how to write memories).
 */
export async function commonGuide(tools: Set<string>, capabilitiesGiven?: Awaited<ReturnType<typeof backendCapabilities>>, scene: string[] = [], matched?: string[], unavailable?: ReadonlySet<string>) {
  const capabilities = capabilitiesGiven === undefined ? await backendCapabilities({ transport: "acp" }) : capabilitiesGiven;
  const guide = packagedRoleText("_common");
  // The preamble before the first section describes the MCP interface.
  const sections = capabilities.omemAccess === "mcp" ? guide : guide.slice(guide.search(/^## /m));
  const body = toolSections(sections, tools, capabilities.localTools, scene, matched, unavailable);
  return capabilities.omemAccess === "shell-bridge" ? DOUBAO_TOOL_NOTE + "\n\n" + body : body;
}

export async function listAgentProfiles(app: App, userId: string) {
  const profiles = allProfiles(app.config);
  const references = new Set(listAgentSpecs(app, { includeDrafts: true }).flatMap(s => s.agent ?? []));
  for (const p of referencedPluginProfiles(references)) if (!profiles.some(e => e.id === p.id)) profiles.push(p);
  return seqMap(profiles, async (p) => {
    const network = { networkReason: await networkReason(app, p), pluginBackend: pluginBackendStatus(p) };
    const installed = await backendAvailable(p, app.home, app, userId);
    if (p.transport === "doubao") return { ...p, ...network, installed, install: installed ? undefined : "omem doubao auth（设备码授权，omem doubao status 查权限）" };
    if (p.transport === "doubao-cli") return { ...p, ...network, installed, install: installed ? undefined : DOUBAO_CLI_INSTALL };
    const e = catalogEntry(p.id);
    // `installable`: a catalog npm package settings can install from the page (agents/adapter.ts).
    return { ...p, ...network, installed, install: e && e.command === p.command ? installHint(e) : undefined, ...(e?.npm && e.command === p.command && { installable: true }) };
  });
}

export function mcpBridge(): { command: string; args: string[] } {
  const ts = resolve(here, "../../../mcp-bridge.ts");
  const js = resolve(here, "../../../mcp-bridge.js");
  return { command: process.execPath, args: [existsSync(js) ? js : ts] };
}

function localTime(app: App, at?: string) {
  const now = at ? new Date(at) : new Date();
  const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, dateStyle: "full", timeStyle: "short" });
  return `${fmt.format(now)}（时区 ${app.config.timezone}，ISO ${now.toISOString()}）`;
}

/**
 * Urgent and members-only Feishu messages: a rule's agent when the rule allows them; the owner's own
 * runs that may post anywhere (the owner asks in words; the tool says to use them only then).
 */
function larkPowers(lark: LarkAccess, userId: string) {
  if (lark.chats === null && userId === OWNER) return { urgent: true, private: true };
  return lark.urgent || lark.private ? { urgent: !!lark.urgent, private: !!lark.private } : undefined;
}

/**
 * `bot`: posts go out as that one of lark.bots (a conversation with it), not the main bot. `ownWatch`: a
 * member's turn in his own 关注 (channels/listen-member.ts), set by the host: it gets lark_send into the
 * 关注's groups (always a draft card to him, agents/tools.ts) and track_problem, which members otherwise lack.
 */
export type LarkAccess = { chats: string[] | null; draft?: boolean; urgent?: boolean; private?: boolean; bot?: string; ownWatch?: boolean };

export type PreparedRun = {
  acpWritable: boolean;
  isolation: Awaited<ReturnType<typeof ownRun>>;
  sandboxPlan: ReturnType<typeof sandboxPlan>;
  workspace?: WorkspaceMounts;
  profile: AgentProfile;
  capabilities: BackendCapabilities;
  tools: Set<string>;
  cwd: string;
  /**
   * Standing instructions: shared rules, role or spec, environment, learned context. Without the
   * clock, so a session can keep them (as its system prompt) across turns; see `now`.
   */
  system: string;
  /** The current time, said at the start of each turn. */
  now: string;
  /** What `system` is made of, reported with each turn for the run page. */
  parts: InstructionParts;
  scene: string[];
  awareness: string;
  sceneGuide: string;
  token: string;
  mcp: McpAccess;
  extraMcp: Record<string, McpServerSpec>;
  allowWrites: boolean;
  doubaoPermission: ReturnType<typeof runAccess>["doubaoPermission"];
  modes: string[];
  /** Commands outside the backend's sandbox, no approvals (see prepareRun). */
  fullAccess: boolean;
  backendFull: boolean;
  label: string;
  /** The memories behind the preferences and experience in `system` (passive recall leaves them out). */
  lessonIds: string[];
  /** What passive recall may draw on: readable spaces (null = all) and whose own memories count. */
  recall: { sourceSpace: string; spaces: string[] | null; agent: string | null; own: string[]; userId: string } | null;
  /**
   * Set when the instructions list skills by name only: each message or task then carries the
   * descriptions of the skills close to it (skill-suggest.ts). `told`: the ones already described.
   */
  skillSuggest: { sourceSpace: string; told: string[]; outside?: ReadonlySet<string> } | null;
  /** What every context injection of this run is given besides its slot (context-inputs.ts). */ contextBase: ContextBase;
};

/** Sent with every task, including a resumed session that already has its role instructions. */
export function turnHeader(prep: PreparedRun) {
  const clock = `（${prep.now}）`;
  return prep.isolation.box ? clock + "\n\n" + prep.isolation.note + " 写入失败时不要反复重试，告诉本人需要放开哪个目录。" : clock;
}

// Local host tools available for a device investigation. The run still needs the profile's tool and user permission.
const boardReads = new Set([...DEFAULT_SPEC_TOOLS, "read_item", "lark_read", "lark_doc_fetch", "connect_list", "connect_request", "attach_artifact"]);
const boardWrites = new Set(["remember", "write_page", "upsert_item"]);

/**
 * For a backend whose terminal cannot run the protected commands (capabilities.ts): what to do when
 * the work needs them, so it neither tries the internal platforms in a browser nor reads the chat and
 * calls that checked.
 */
/** For the owner's cloud Doubao at L2: the protected commands run on this host through omem, reads only. */
export function cloudCommandsNote(names: string[]) {
  return `- 内部命令行（${names.join("、")}）：用 omem 工具 run_protected_command 在 omem 所在的机器上运行（command 写程序名，args 写参数数组），用本人的登录、经 omem 的命令规则，能查到内网；只能跑插件登记为只读的调用，写操作不执行。查这些系统时用它，不用云端沙箱里自己装的同名命令\n`;
}

export function protectedCommandsNote(names: string[], tools: ReadonlySet<string>) {
  if (tools.has("run_protected_command"))
    return `- 内部命令行（${names.join("、")}）：这个后端的终端执行不了，不是没登录，也不用去登录。用 omem 工具 run_protected_command 运行它们（command 写程序名，args 写参数数组，不经 shell），规则、审批和登录由 omem 按这一轮处理；它们的其余用法（先读 help、输出长就写文件再读）照常。不要改用浏览器打开内部平台，也不要只读消息就当作查过了\n`;
  const handOn = ["run_agent", "ask_agent"].filter(t => tools.has(t));
  const how = handOn.length
    ? `需要用它们查的，用 ${handOn.join(" 或 ")} 交给别的 Agent 去查（omem 会交给能执行它们的后端），写清要查什么、用哪条命令；交办时不要指定执行不了它们的后端`
    : "这一轮交不了别的 Agent：需要用它们查的，在结果里写明哪一步没查、该用哪条命令查什么";
  return `- 内部命令行（${names.join("、")}）：这个后端的终端执行不了，不是没登录，也不用去登录。${how}。不要改用浏览器打开内部平台，也不要只读消息就当作查过了\n`;
}

/**
 * Filter on the recorded kind. A task can borrow a different kind's instructions.
 * A delegation's review checks and lead still count as reviews even within a coding run.
 */
export function sandboxKind(input: { runKind?: string; scene?: { kind?: string }; reviewCheck?: boolean; reviewLead?: boolean }) {
  return input.reviewCheck || input.reviewLead ? "review" : input.runKind ?? input.scene?.kind;
}

/** Only registry keys and transport categories belong in the observation. A plan precedes launch. */
export function sandboxPlan(kind: string | undefined, profile: AgentProfile, where: BackendCapabilities["where"],
  isolation: Awaited<ReturnType<typeof ownRun>>, readOnly: boolean) {
  const known = kind && (runKinds.some(k => k === kind) || modules().some(m => Object.hasOwn(m.runKinds ?? {}, kind)));
  const scope = profile.peer || where !== "local" ? "remote" : isolation.box ? "own" : accountOf(profile) ? "account" : "host";
  const reason = scope === "host" ? isolation.reason ?? "disabled" : undefined;
  return { kind: known ? kind : "unknown", backend: profile.transport, scope, readOnly,
    ...(reason && { reason }), ...(reason === "unavailable" && { degraded: true }) };
}

/** Some CLIs announce a session without a status. Annotate only the first of either per attempt. */
export function withSandboxPlan<T>(prep: Pick<PreparedRun, "sandboxPlan">, emit: (event: AgentEvent) => T) {
  let noted = false;
  return (event: AgentEvent) => {
    if (noted || (event.type !== "status" && event.type !== "session")) return emit(event);
    noted = true;
    const annotated = { ...event, sandboxPlan: prep.sandboxPlan };
    return emit(annotated);
  };
}

/** To a review session on another device's AI: the task and the roles speak of a working directory it does not have. */
const AWAY_REVIEW_NOTE = `\n- 要评审的代码不在你这台设备上，工作目录是空的。任务和角色说明里说的“工作目录”“直接读文件”，都改用 omem 工具 code_workspace：list 列文件、read 读文件、grep 搜代码、git=diff 看这次的改动（path 只看一个文件，超长时按 from 接着取）、git=log 看提交。不要在本机另找同名仓库来读，那不是这次的版本\n- 这里跑不了测试和构建：要跑过才能确认的，在 evidence 里写“未运行，依据是读代码”`;

export async function prepareRun(
  app: App,
  input: { actor: Actor; role?: RoleName; noExtraMcp?: boolean; browser?: import("../../../adapters/remote/browser/browser-tools.ts").BrowserOrigin; investigationTools?: readonly string[]; itemTakeoverRead?: boolean; boardAccess?: "read" | "write"; runKind?: InstructionScene["kind"]; scene?: InstructionScene; awarenessNote?: (withTools: boolean) => string | Promise<string>; profile?: AgentProfile; spaceId: string; spaces?: string[] | null; alsoRead?: string[]; readScope?: string[]; runId: string | null; cwd?: string; profileId?: string; userId?: string; model?: string; effort?: string; lark?: LarkAccess; shadow?: { parentRunId: string | null }; aside?: true; denyTools?: string[]; reviewCheck?: boolean; checkName?: string; checks?: string[]; awayReview?: boolean; guestTurn?: boolean; guestSenderId?: string; reviewLead?: boolean; addTools?: string[]; lessons?: string; recallNote?: string; lessonIds?: string[]; replay?: ReplayArm; fullAccess?: boolean; worktrees?: RoleRunInput["worktrees"]; reviewTrees?: RoleRunInput["worktrees"]; worktreeAccess?: "read" | "commit"; inbox?: string; answer?: AnswerStyle },
): Promise<PreparedRun> {
  const userId = input.userId ?? await runUser(app, input.runId);
  const [, skillMember] = readersFor({ actor: "agent", userId, runId: input.runId });
  const spec = "spec" in input.actor ? input.actor.spec : null;
  // A queued run can lose its working space before it starts. Check before
  // choosing an account, loading its guide or mounting the working directory.
  const spaceId = spec?.space && !input.spaceId ? spec.space : input.spaceId;
  const space = await findSpace(app, spaceId);
  if (!space || (space.kind === "personal" && !await can(app, userId, "space.read", space.id)))
    throw new HttpError(404, `空间不存在：${spaceId}`);
  // An evaluation arm comparing versions of a role's instructions runs on the text it was given.
  const role = spec ? null : input.replay?.roleText ? roleFromText((input.actor as { role: RoleName }).role, input.replay.roleText, app) : loadRole((input.actor as { role: RoleName }).role, app);
  const guestSpec = input.role === "guest" ? spec : null;
  const roleName = role ? (input.actor as { role: RoleName }).role : guestSpec ? "guest" : "assistant";
  // A member's run uses their own account of the backend when they logged in to it (agents/accounts.ts);
  // not logged in to one that must be their own, it may move on in the run's fallback order (`own-or-other`).
  // A keyed Codex / Claude Code keeps a member's sessions in a config directory of their own (core/ai-keys.ts).
  const selected = await hideLinkedFolders(app, input.runId, await ownModelProfile(app,withKeyedUser(input.profile ?? await accountProfile(app, { ...input, userId }), userId, OWNER),userId));
  if (!input.shadow && !input.aside) await recordRunAI(app, input.runId, selected, false);
  if (role && input.runId && !input.shadow) await run(app.db, "update runs set roles = coalesce(roles, '|') || ? || '|' where id = ? and instr(coalesce(roles, ''), ?) = 0", roleName, input.runId, `|${roleName}|`);
  if (!app.baseUrl) throw new Error("omem 服务尚未启动，无法为 Agent 提供工具");
  const cwd = input.cwd ?? spec?.cwd ?? space.rootPath ?? spaceDir(app, space.id);
  const tools = new Set(spec ? (guestSpec || spec.tools.length ? expandTools(spec.tools) : DEFAULT_SPEC_TOOLS) : role!.tools);
  // Guest profiles get only the declared tools and skills. Neither guest path inherits
  // related spaces, personal skills, preferences or experience.
  const guest = GUEST_ROLES.includes(roleName);
  if (guestSpec) {
    for (const t of tools) if (guestToolForbidden(t, guestSpec.tools)) tools.delete(t);
    if (!guestSpec.skills.length) {
      tools.delete("list_skills");
      tools.delete("read_skill");
    }
  }
  // Skills are offered to everyone who can read them, while the skills module is on (it defines the two tools).
  if (!guest && moduleEnabled("skills")) {
    tools.add("list_skills");
    tools.add("read_skill");
  }
  // Agents and the main assistant can ask one another or the owner, keep working files and wake up.
  if (!guest && (spec || roleName === "assistant"))
    for (const t of ["ask_agent", "list_ai_backends", "ask_user", "suggest_next", "withdraw_ask", "write_file", "wake", "cancel_wake"]) tools.add(t);
  if (!guest) tools.add("wait_answer");
  // A thread that may post into specific Feishu chats (watched groups) gets the bot's voice and notify.
  if (!guestSpec && input.lark?.chats?.length) for (const t of ["lark_send", "lark_react", "lark_card", "lark_send_file", "notify"]) tools.add(t);
  // …and, for an agent working there, the host's approval card for a protected command it is about to run.
  if (input.lark?.chats?.length && (spec || roleName === "assistant") && !guest) tools.add("request_command_approval");
  const baseCapabilities = await backendCapabilities(selected, app, userId);
  // Planning and startup must see the same PATH. Tool variables never include the backend's other settings.
  const local = !selected.peer && baseCapabilities.where === "local";
  const env = local ? backendEnv(selected.env) : selected.env;
  const profile = env === selected.env ? selected : { ...selected, env };
  const servicePath = local ? backendPath(env) : {};
  const toolPath = { ...servicePath };
  const access = input.runId && baseCapabilities.where === "cloud" ? await cloudAccess(app, profile, undefined, userId) : null;
  const capabilities: BackendCapabilities = access?.mode ? { ...baseCapabilities, omemAccess: (access.level ?? 0) >= 2 ? "cloud-cli" : "http", cloudHttp: access.mode } : baseCapabilities;
  // The protected commands through omem (run_protected_command, protected-run.ts): for a backend with this host's
  // terminal that cannot run them there (the Doubao CLI), and, reads only, for the owner's cloud Doubao at L2.
  const commandsViaOmem = !profile.peer && (capabilities.localTools && !capabilities.protectedCommands || capabilities.omemAccess === "cloud-cli" && userId === OWNER);
  // Add these before every role, replay and capability filter. A narrower tool list must stay narrow.
  if (commandsViaOmem && !guest && !input.guestTurn && !input.shadow &&
    commandDeclarations(app.config.security.protectedCommands).length) tools.add("run_protected_command");
  // A run whose commands omem sees may report a failure (command-trouble.ts).
  const watched = credentialMethods().some(m => m.provides.commands.length) || currentRules(app).some(r => r.enabled && r.match.kind === "command") ||
    app.config.security.protectedCommands.length > 0 || !!accountOf(profile) || app.config.agents.ownSandbox.mode !== "off";
  if (!guest && !input.guestTurn && !input.shadow && capabilities.localTools && watched) tools.add("report_command_trouble");
  for (const t of input.denyTools ?? []) tools.delete(t);
  // Tools that need a model configured in settings → AI exist only once it is (generate_image).
  if (tools.has("generate_image") && !(await categoryStatus(app.config, "image", app.home)).ready) tools.delete("generate_image");
  // On another device's AI there is no checkout: it reads this machine's through omem.
  const away = !!input.awayReview && !!profile.peer;
  // A review check only reads and reports, whatever its profile may do elsewhere.
  if (input.reviewCheck || input.reviewLead) {
    for (const t of [...tools]) if (!REVIEW_TOOLS.includes(t) && t !== "wait_answer") tools.delete(t);
    tools.add(input.reviewLead ? "rule_review" : "submit_review");
    if (input.reviewCheck) tools.add("submit_change_points");
    if (away) tools.add("code_workspace");
  }
  if (!guestSpec) for (const t of input.addTools ?? []) tools.add(t);
  if (guest || input.guestTurn) tools.delete("collect_eval_case");
  const planChat = roleName === "assistant" && !spec && input.scene?.chat && !input.guestTurn && !input.shadow;
  const planBatch = input.runId && !input.shadow && extensions("decisionPlan").find(p => p.proposer === roleName &&
    (!p.handling || (!spec && !input.guestTurn && input.addTools?.includes(p.handling.tool))));
  if (planBatch && planBatch.handling) tools.add("propose_decision_plan");
  if (!planChat) for (const t of ["save_decision_plan", ...SEARCH_PLAN_TOOLS]) tools.delete(t);
  if (!planBatch) tools.delete("propose_decision_plan");
  if (!planChat && !planBatch) tools.delete("read_decision_plan");
  if (input.guestTurn || spec || roleName !== "assistant" || input.shadow || input.scene?.chat !== true)
    for (const t of ["browser_tabs", "browser_read", "browser_act", "browser_fetch", "browser_wait", "browser_tabs_overview", "browser_tabs_propose"]) tools.delete(t);
  // A replay arm reads and nothing else, whatever its role or profile may do elsewhere.
  if (input.replay) for (const t of [...tools]) if (!input.replay.tools.includes(t)) tools.delete(t);
  if (input.boardAccess) {
    for (const name of tools) {
      if (!boardReads.has(name) && !(input.boardAccess === "write" && boardWrites.has(name))) tools.delete(name);
    }
  }
  if (input.investigationTools) for (const t of tools) if (!input.investigationTools.includes(t)) tools.delete(t);
  // Not what the person it works for may not do (src/kernel/identity/tools.ts), nor what needs something they lack.
  // Keep the turn's upper bound. Help, live tool listings and execution recheck readiness after any required preview.
  await dropUnavailable(app, userId, tools, { role: roleName, runId: input.runId, spec: spec?.name, plugin: spec?.plugin }, "prepare");
  if (guest || input.guestTurn)
    for (const name of WEB_TOOL_NAMES) tools.delete(name);
  // A role may name a plugin's tool outright (the follow-up reads a pull request's checks): while that plugin
  // is off there is no such tool to give, and the role's section about it (`<!-- tools: … -->`) goes with it.
  const registered = new Set(toolList().map(t => t.name));
  for (const t of tools) if (!registered.has(t)) tools.delete(t);
  if (access?.mode && (access.level ?? 0) < 2) for (const t of tools) if (!app.config.agents.cloudTools.tools.some(name => name === t)) tools.delete(t);
  if (capabilities.omemAccess === "none") tools.clear();
  const spaces =
    input.spaces !== undefined ? input.spaces : spec ? (spec.spaces.includes("*") ? null : [...new Set([space.id, ...spec.spaces])]) : roleName === "assistant" ? null : [space.id];
  const scoped = (await scopeFor(app, userId, spaces))?.filter(id => !input.readScope || input.readScope.includes(id)) ?? (input.readScope ?? null);
  if (scoped && !scoped.includes(space.id)) throw new HttpError(403, `${await userName(app, userId)} 不能访问空间 ${space.id}`);
  // Related spaces: a run limited to its space also reads them (never writes), so work in one
  // repo or project sees what the others it depends on already say.
  const allowed = await scopeFor(app, userId, input.readScope ?? null);
  const related = guest ? [] : (await relatedSpaces(app, space.id)).filter((r) => !allowed || allowed.includes(r.space));
  const readable = scoped ? [...new Set([...scoped, ...related.map((r) => r.space), ...(input.alsoRead ?? []).filter((id) => !allowed || allowed.includes(id))])] : null;
  const sourceSpaces = spec?.plugin ? (await pluginSourceSpaces(app, spec.plugin, userId))?.filter(id => (!allowed || allowed.includes(id)) && (!input.spaces || input.spaces.includes(id))) : undefined;
  const writable = guestSpec || input.boardAccess === "read" ? [] : scoped ?? undefined;
  // Modules may preserve hand-in tools for a member's specialized run.
  const fixKept = userId !== OWNER ? await seqFilter([...tools], (t) => seqSome(extensions("runToolGrants"), async (grant) => await grant(app, userId, input.runId, t))) : [];
  await trimTools(app, userId, tools, { spaces: readable, writable });
  for (const t of fixKept) tools.add(t);
  // A member's own 关注 drafts its replies to him through the bot, only into its groups (LarkAccess.ownWatch;
  // the same two tools callTool lets through for it, channels/listen-member.ts OWN_WATCH_TOOLS).
  if (input.lark?.ownWatch && userId !== OWNER && input.lark.draft && input.lark.chats?.length && !guest && !input.guestTurn)
    for (const t of ["lark_send", "track_problem"]) if (!input.denyTools?.includes(t) && registered.has(t)) tools.add(t);
  // Feishu posting: the owner's own runs may post anywhere they are asked to; others only where their thread lives.
  const lark: LarkAccess = guestSpec ? { chats: [] } : input.lark ?? { chats: userId === OWNER ? null : [] };
  const account = accountOf(profile);
  const base = new URL(app.baseUrl);
  if (egressRequested(app.config,profile) && egressSupport().ok) base.hostname = "127.0.0.1";
  let toolBase = base.origin;
  const reconciling = roleName === "flow-reconcile";
  const browserRun = !reconciling && !guest && !input.boardAccess && !input.investigationTools && !input.itemTakeoverRead && !input.replay && !input.shadow && !input.reviewCheck && !input.reviewLead && !profile.peer && capabilities.localTools;
  const readOnly = reconciling || !!(guestSpec || input.boardAccess || input.investigationTools || input.itemTakeoverRead || input.reviewCheck || input.reviewLead || input.replay);
  // 完全访问: a run's own setting (a rule's switch, or the guest setting for a turn answering a guest) wins;
  // otherwise the profile's or the built-in role's, for the owner's own runs only. Checks, replays and comparisons never.
  const ownDefault = userId === OWNER && (spec ? spec.fullAccess : !GUEST_ROLES.includes(roleName) && !!roleOverlay(app, roleName).fullAccess);
  const legacyFull = !readOnly && !input.shadow && (input.fullAccess ?? ownDefault);
  const allowWrites = !readOnly && (spec ? spec.writes : role!.writes);
  const guestTurn = !!input.guestTurn || guest;
  const assigned = input.worktrees ?? input.reviewTrees;
  const selectedTools = local && input.runId && assigned?.length && !guestTurn && !input.shadow && !input.replay && !input.boardAccess
    ? await extensions("worktreeTools")[0]?.(app, input.runId, userId, assigned) : undefined;
  if (selectedTools?.bin) {
    const key = process.platform === "win32" ? "Path" : "PATH";
    Object.assign(toolPath, selectedTools.env, { [key]: [selectedTools.bin, toolPath[key] ?? process.env[key]].filter(Boolean).join(delimiter) });
  }
  const mounts = async (readOnly: boolean) => {
    // The evaluation creates this private cwd just for this arm, so restoring relative outputs need
    // not make the library or a repository writable.
    if (input.replay?.view.commandReplay?.root === cwd) return { ro: [], rw: [canonical(cwd)] };
    const trees = input.worktrees ?? (readOnly ? input.reviewTrees : undefined);
    const mount = trees && (trees.length || input.worktreeAccess === "read") ? await workspaceMounts(app, trees,
      input.worktreeAccess === "commit" ? input.runId ?? undefined : undefined,
      input.worktreeAccess === "read" || readOnly ? "read" : "write", await delegationInSandbox(app, input.runId)) : undefined;
    return mount && selectedTools?.bin ? { ...mount, ro: [...new Set([...mount.ro, ...selectedTools.ro])], toolBin: selectedTools.bin } : mount;
  };
  const kind = sandboxKind(input), sandboxReadOnly = guestTurn || !allowWrites || !!input.shadow;
  const isolation = await ownRun(app, profile, cwd, sandboxReadOnly, input.runId,
    { workspace: mounts, userId, spaceId: space.id, restricted: guestTurn || !!input.shadow || !!input.boardAccess || !!input.investigationTools || !!input.itemTakeoverRead, keepNothing: !!input.replay, kind: userId === OWNER && !guestTurn && !input.shadow ? kind : null, inbox: input.inbox, env: agentToolEnv(app.home, toolBase, "", commandGateDir(app), servicePath) });
  if (isolation.box?.isolatedNetwork) { base.hostname = "127.0.0.1"; toolBase = base.origin; }
  // Someone else's browser opens only in a desktop executor, which mounts that person's own profiles and nothing
  // else (desktop-executor.ts). A member's run outside any sandbox runs here as omem's own system user, where a
  // browser could be pointed at anyone's profile: omem gives it no browser and no desktop.
  const unisolatedMember = userId !== OWNER && !isolation.box && !account;
  const browserProfilesRoot = browserRun && !unisolatedMember ? runBrowserProfilesRoot(app, userId, !!account) : undefined;
  // A lent profile is mounted only in a sandbox's desktop executor (remote/lending.ts).
  const executorBrowser = !!browserProfilesRoot && !!(isolation.box || account);
  if (!executorBrowser) tools.delete("borrow_browser_profile");
  let workspace: WorkspaceMounts | undefined = isolation.box?.plan ?? (account ? await mounts(false) : undefined);
  // An overlapping check can write its host-created detached snapshot, alongside the read-only originals.
  if (account && workspace && input.worktreeAccess === "read" && input.runId) {
    const dir = canonical(cwd);
    if (under(dir, join(canonical(app.runsDir), input.runId, "snap"))) workspace.rw.push(dir);
  }
  // Grants are extra mounts. Resolve each sandbox's own default workspace before adding them:
  // the Agent needs its cwd, while a protected command may only read it or not share it at all.
  const granted = account && !guestTurn && !input.shadow ? await applyGrants(app, {
    userId, spaceId: space.id, home: canonical(account.home), masked: account.masked,
  }) : undefined;
  if (granted?.missing.length && input.runId)
    await addRunEvent(app, input.runId, "status", { text: "本轮跳过这台机器上不存在的授权路径。" + granted.missing.join("、") });
  if (isolation.box && spec?.cwd && !input.cwd) {
    const target = canonical(cwd);
    if (under(target, isolation.box.data) && !under(target, canonical(space.rootPath ?? spaceDir(app, space.id))))
      throw new Error("档案的工作目录不属于本空间，不能从 omem 数据目录挂回沙箱");
  }
  const accessMode = runAccess(reconciling || guestSpec ? "per-role" : app.config.agents.fullAccess, {
    owner: userId === OWNER && !input.shadow && !input.boardAccess && !input.investigationTools && !input.itemTakeoverRead, guest: guestTurn, box: isolation.box, allowWrites, legacyFull,
  });
  const acpBackend = profile.transport === "acp" || (profile.transport === "doubao-cli" && doubaoFeatures(profile).acp);
  const backendFull = acpBackend && allowWrites && !guestTurn && !input.shadow && app.config.agents.backendFullAccess.includes(sourceOf(profile));
  const memorySpaces = await spacesWithCapability(app, userId, "memories.view");
  const guide = spaceGuide(app, space.id).trim();
  // A coding run (a round, its reviews and helpers) also gets what its repositories say about themselves.
  const repos = guest ? [] : await seqFlatMap((await workRepos(app, input.runId)).filter((id) => id !== space.id && (!allowed || allowed.includes(id))), async (id) => await findSpace(app, id) ?? []);
  const repoGuides = repos.map((r) => ({ r, text: spaceGuide(app, r.id).trim() })).filter((g) => g.text).map((g) => `## 仓库 ${g.r.name}（${g.r.id}）的说明（SPACE.md）\n\n${g.text}`).join("\n\n");
  // Skills mounted on the space, the business it belongs to and the repositories it works in.
  const parent = space.parentId && (!allowed || allowed.includes(space.parentId)) ? await findSpace(app, space.parentId) : null;
  // An assignment already active at preparation time also bounds what the skill directory can show.
  const skillAccess = skillMember ? await (await memberToolAccess(app, skillMember, { spaces: readable }))("read_skill") : null;
  const skillsView = !skillAccess ? undefined : "deniedCapability" in skillAccess ? "none" : "shared";
  const skillScope = skillAccess && "spaces" in skillAccess ? skillAccess.spaces : readable;
  const skillSpaces = [space, ...(parent ? [parent] : []), ...repos].filter(s => (!skillMember && !input.boardAccess && userId === OWNER) || !skillScope || skillScope.includes(s.id));
  // A built-in role learns like a spec: its own experience and preferences, its regular skills first.
  // The main assistant's own are the ones taught to `assistant` (a nightly review writes them there).
  const learns = ownNames({ role: roleName, spec, checks: input.checks });
  const told: LessonSet = guest ? { text: "", ids: [] } : input.lessons !== undefined ? { text: input.lessons, recallNote: input.recallNote, ids: input.lessonIds ?? [] } : await standingLessons(app, space.id, userId, learns, tools.has("recall"));
  const profileSkills = guestSpec || input.boardAccess ? spec?.skills ?? role!.skills : undefined;
  // With vectors for every skill, the directory is names only and each message or task brings the
  // descriptions of the skills close to it; a replay arm keeps the directory it is compared on.
  const suggest = skillsView !== "none" && !guestSpec && tools.has("read_skill") && !input.replay && await skillSuggestReady(app);
  // A review session that covers several checks has the skills of each (review/sessions.ts).
  const carriedSkills = spec ? spec.skills : learns.length > 1 ? [...new Set(learns.flatMap(n => loadRole(n, app).skills))] : role!.skills;
  const namedSkills = roleName === "assistant" && !spec && !suggest ? undefined : carriedSkills;
  // An evaluation arm whose configuration runs without some skills: they are not in its directory either.
  const hideSkills = input.replay?.view.hideSkills;
  // What the role or profile names in its own `skills`: with the skills kind off, the only skills it gets (agents.skills).
  const outside = skillsView === "shared" ? await skillsOutsideScope(app, undefined, skillScope) : undefined;
  const memberHidden = outside && skillMember && !await can(app, skillMember, "agents.manage") ? hiddenGroupMembers(app, outside) : outside;
  const roleSkills = guest || skillsView === "none" ? [] : carriedSkills.filter(name => !hideSkills?.includes(name) && !memberHidden?.has(name));
  const skillsOutside = guestSpec ? new Set<string>() : hideSkills?.length
    ? new Set([...(profileSkills ? await skillsOutsideScope(app, profileSkills, readable) : await skillsOutsideScope(app, namedSkills, [])), ...hideSkills])
    : profileSkills && await skillsOutsideScope(app, profileSkills, readable);
  // The regular directory omits skills mounted elsewhere. Suggestions have their own wider baseline.
  const indexOutside = memberHidden ? new Set([...(skillsOutside ?? await skillsOutsideScope(app, namedSkills, [])), ...memberHidden]) : skillsOutside;
  // Only what this run can do with them: an assistant run by a rule may consult but not hand work over.
  const agentUse = tools.has("run_agent") ? "可用 run_agent 交给它们" : tools.has("ask_agent") ? "这次运行不能交办，需要它们的专长时用 ask_agent 请教" : "";
  const contextBase = await runContextBase(app, input.runId, userId, space.id, readable);
  if (input.replay?.injection) contextBase.replayInjection = input.replay.injection;
  if (input.replay || input.shadow) contextBase.trial = true;
  const routing = !guest && DELEGATING.some((t) => tools.has(t)) ? await routingGuide(app, profile, userId) : "";
  // HTTP sessions have no MCP help or shell bridge to discover replacements for tools mentioned in mixed sections.
  const unavailable = access?.mode ? new Set([...toolList().map(t => t.name), "omem_call", "omem_help"].filter(name => !tools.has(name))) : undefined;
  const searchTools = ["search", "scan", "find_symbol"].filter(t => tools.has(t)).join("、");
  const awareness = await input.awarenessNote?.(tools.size > 0) ?? "";
  // Sessions prepare their own scene, bypassing the background runner. Check only the requested, readable spaces.
  const data = input.scene?.data ?? (!!input.scene && !guestTurn && input.scene.kind !== "guest" && !input.shadow && !input.replay &&
    await dataActive(app, [space.id, ...(input.spaces ?? []), ...(input.alsoRead ?? [])].filter(id =>
      (!readable || readable.includes(id)) && (!sourceSpaces || sourceSpaces.includes(id)))));
  const scene = sceneWords({ chat: false, ...input.scene, data, awareness: !!(input.scene?.awareness || awareness), situation: input.scene?.situation || awareness.includes("# 正在进行的跟进\n"),
    help: !access?.mode && (tools.size > DIRECT_ALL || capabilities.omemAccess === "shell-bridge") }, tools);
  // The sections from the registered context injections, each at its old place in the environment (context-inputs.ts).
  const { lessons: lessonsBlock, mounted, mountedNames, skills, ownSkills, agents, roleSkills: roleSkillsBlock, answerTemplate } = await environmentBlocks(injectionBase(app, { contextBase, tools, scene, capabilities }), { told, canRecall: tools.has("recall"), own: learns,
    skillSpaces, namedSkills, skillsOutside: indexOutside, skillsView, compact: suggest, userId, guest, boardAccess: !!input.boardAccess, shadow: !!input.shadow, replay: !!input.replay, roleName, spec: spec ?? undefined, agentUse, roleSkills, answer: input.answer });
  const lessons = formatLessons(told, tools.has("recall"));
  const matched: string[] = [];
  const render = (text: string) => toolSections(text, tools, capabilities.localTools, scene, matched, unavailable);
  const instructions = spec?.instructions && render(spec.instructions);
  const body = spec
    ? `# 角色：${spec.description}\n\n${render(spec.prompt)}${instructions ? `\n\n## 工作约定（AGENTS.md）\n\n${instructions}` : ""}`
    : `# 角色：${role!.description}\n\n${render(role!.body)}`;
  const common = await commonGuide(tools, capabilities, scene, matched, unavailable) + (access?.mode ? cloudToolGuide(tools, access.mode, (access.level ?? 0) >= 2) : "");
  // Who else is on the network (core/mesh.ts): for the owner's own assistant and profiles that can ask.
  const mesh = userId === OWNER && tools.has("ask_agent") ? await meshNote(app) : "";
  // A key's model that reads text only (its listing says so): the agent says it cannot see an image instead of sending one.
  const inputs = profile.keyModels ? keyedModelInfo(profile)?.inputs : undefined;
  const textOnly = !!inputs && !inputs.includes("image") ? "\n- 这次用的模型只读文字、看不了图片：遇到图片（飞书消息里的、附件里的）不要用图片工具打开，直接说明这个模型看不了图，需要的话请对方用文字描述，或换一个能看图的模型再问" : "";
  // Pin the same physical path in the member's environment, grants and executor metadata.
  // The executor still checks it for changes before each command.
  const inbox = account && input.inbox ? canonical(input.inbox) : input.inbox;
  const commandWork = (): WorkspaceMounts => {
    // The executor shares the run's final mounts: card-approved folders go with it too. A run on a
    // borrowed login replaces this workspace with an empty one below, so those one-offs get none.
    if (isolation.box) return ownCommandWorkspace(isolation.box);
    const dir = canonical(cwd);
    const shareCwd = ![canonical(app.home), canonical(account!.home), "/tmp", "/"].some(root => under(root, dir));
    const read = guestTurn || !allowWrites || !!input.shadow;
    const work = workspace ?? { ro: read && shareCwd ? [dir] : [], rw: !read && shareCwd ? [dir] : [] };
    return { ...work, rw: [...new Set([...work.rw, ...(inbox ? [inbox] : [])])],
      // Same host-selected paths as this member's Agent environment below. Borrowed one-offs
      // replace the entire workspace, removing these directories and the grants together.
      runDirs: { runDir: input.runId ? join(canonical(app.runsDir), input.runId, "scratch") : undefined,
        artifactDir: inbox } };
  };
  const commandBase = isolation.box || account ? commandWork() : undefined;
  const commandSandbox = commandBase && { profile, own: isolation.box, workspace: memberWorkspaceWithGrants(commandBase, granted) };
  const showCommands = !guestTurn && !input.shadow && !input.boardAccess && !input.replay &&
    (capabilities.localTools && capabilities.protectedCommands || tools.has("run_protected_command"));
  const visible = showCommands ? await visibleCommands({ app, userId, actor: "agent", runId: input.runId, spaceId: space.id,
    agentProfile: profile.id, role: spec ? undefined : roleName, spec: spec?.name, tools, spaces: readable }) : undefined;
  const entries = visible ? commandEntryNotes(capabilities.protectedCommands ? profile.env : undefined, commandSandbox, visible) : new Map<string, string>();
  const labels = visible && !capabilities.protectedCommands
    ? protectedCommandLabels(app.config.security.protectedCommands, visible).filter(name => !entries.has(name)) : [];
  // A sandboxed run reaches browsers only through its desktop executor (desktop-executor.ts), which
  // runs the packaged script and puts the request gate in front of the page; the library copy of
  // the script may be an older one, and is not even visible inside the sandbox.
  const browserNote = capabilities.localTools && executorBrowser
    ? "- 开浏览器用 `aad omem-browser open <资料名> [--url 网址]`（还有 close、list，参数同 desktop-control 的 browser.mjs），不要自己起 Chrome\n" +
      (tools.has("borrow_browser_profile") ? "- 要用别人登录过的浏览器资料，先调 omem 工具 borrow_browser_profile 请资料的主人批准，再按它给的名字打开；不要按别人的资料名直接打开，那只会新建一份空资料\n" : "")
    : browserRun && unisolatedMember ? `- 这一轮没进沙箱，omem 不给浏览器和桌面：不要自己起 Chrome 或用别的资料目录。要开网页或操作桌面时，告诉对方这一步请${await nameForOthers(app, OWNER)}来做\n` : "";
  const commandNote = guestSpec ? guestCommandsNote(guestSpec.guest?.allow, tools.has("run_protected_command"))
    : (!visible ? "" : capabilities.protectedCommands ? await commandLoginNote(app, userId, entries, visible)
    : labels.length ? (capabilities.localTools ? protectedCommandsNote(labels, tools) : cloudCommandsNote(labels)) + entryNotes(entries) : "") + browserNote;
  // Role texts call the owner "本人"; other people reading an answer do not know who that is.
  // A member who only reads this space: say so, and where what is about him can still be written.
  const readOnlyHere = !await isOwner(app, userId) && tools.has("remember") && !await can(app, userId, "memory.write", space.id);
  const own = personalSpaceId(userId);
  const ownSpace = readOnlyHere && (!writable || writable.includes(own)) && await can(app, userId, "memory.write", own) ? own : null;
  const member = readOnlyHere ? await userName(app, userId) : "";
  const readsHere = readOnlyHere ? `\n- ${member} 在当前空间只能读，记忆、事项和页面写不进去。${ownSpace ? `${member} 自己的偏好、约定和决定写进 ta 的个人空间 ${ownSpace}（写入时 space 传它）；` : ""}团队的经验写不进时，在回答里说明，不要换空间硬写` : "";
  const outward = userId === OWNER && (scene.includes("chat") || scene.includes("front") || ["lark_send", "reply_to_asker"].some(t => tools.has(t))) ? await nameForOthers(app, OWNER) : "";
  const environment = `# 环境\n\n${userId !== OWNER ? `- 这次是在为 ${await userName(app, userId)} 工作（不是 omem 的主人），只能使用其有权访问的空间；对话里的“本人”指 ${await userName(app, userId)}；omem 的主人是 ${await nameForOthers(app, OWNER)}，提到时写名字\n` : outward ? `- 说明里的“本人”指 ${outward}。回答和发出去的消息里不写“本人”：对别人称“${outward}”，对 ${outward} 自己称“你”\n` : ""}${commandNote}- 当前空间：${space.id}（${space.name}，${kindLabel(space.kind)}）${readsHere}${textOnly}${away ? AWAY_REVIEW_NOTE : !capabilities.localTools ? "" : space.rootPath ? `\n- 工作目录是该空间关联的目录：${space.rootPath}` : `\n- 工作目录是该空间的知识库目录（wiki/ 下是页面 Markdown）`}${guide ? `\n\n## 空间说明（SPACE.md）\n\n${guide}` : ""}${repoGuides ? `\n\n${repoGuides}` : ""}${related.length ? `\n\n## 相关空间\n\n${relatedGuide(related, !!scoped, searchTools, !readOnlyHere)}` : ""}${mesh ? `\n\n## 网络里的其他 omem\n\n${mesh}` : ""}${lessonsBlock ? `\n\n${lessonsBlock}` : ""}${mounted ? `\n\n## 这个空间和仓库的技能（这里的做法，做对应的事之前先用 read_skill 读全文并照做）\n\n${mounted}` : ""}${skills ? `\n\n## 可用技能（做对应的事之前先读全文并照做）\n\n${skills}` : ""}${roleSkillsBlock ? `\n\n## 角色自带的技能（全文附在下面，做对应的事照它做）\n\n${roleSkillsBlock}` : ""}${ownSkills ? `\n\n## ${userId === OWNER ? "本人" : await userName(app, userId)}自己的技能（只在为他跑的运行里有；做对应的事之前先用 read_skill 读全文并照做）\n\n${ownSkills}` : ""}${agents ? `\n\n## 已有的 Agent 档案（${agentUse}）\n\n${agents}` : ""}${routing ? `\n\n## 任务选型（交办时用 execution 选择）\n\n${routing}` : ""}${answerTemplate ? `\n\n${answerTemplate}` : ""}`;
  const system = [common, body, environment].join("\n\n---\n\n");
  const tmp = commandSandbox && await acquireSandboxTmp(app, input.shadow || input.replay ? null : input.runId, userId, guestTurn, input.guestSenderId);
  if (tmp) {
    let minimal: { agent: WorkspaceMounts; command: WorkspaceMounts } | undefined;
    if (isolation.box) {
      isolation.box.plan.privateTmp = tmp.path;
      const plan = isolation.box.minimalPlan;
      if (plan) minimal = { agent: plan, command: plan.work };
    }
    else {
      const dir = canonical(cwd);
      const base = workspace ?? { ro: [], rw: dir === "/tmp" ? [] : [dir] };
      if (granted?.grants.length) minimal = { agent: base, command: commandBase! };
      workspace = { ...memberWorkspaceWithGrants(base, granted), privateTmp: tmp.path };
    }
    // The protected commands omem runs for the agent see this turn's /tmp too (a command started in
    // /tmp/<dir> runs there, and what it writes is there afterwards); the executor keeps its own
    // scratch (TMPDIR) below it, hidden from both.
    commandSandbox!.workspace = { ...commandSandbox!.workspace, privateTmp: tmp.path };
    if (workspace && selectedTools?.executables?.length) {
      workspace.requiredTools = selectedTools.executables;
      if (minimal) minimal.agent.requiredTools = selectedTools.executables;
    }
    if (workspace) registerSandboxPlan(workspace, { userId, spaceId: space.id, command: commandSandbox!, minimal });
  }
  const gateDir = commandGateDir(app, !!commandSandbox);
  // Extra servers and local access modes belong to the process, not to its replaceable tool token.
  const extraMcp = guest || (input.boardAccess && profile.peer) || input.noExtraMcp || input.reviewCheck || input.reviewLead || (roleName === "front-desk" || roleName === "tab-organizer" || roleName === "pair-scout" || roleName === "pair-checker") ? {} : extraMcpFor({ ...(userId !== OWNER ? {} : mcpServersFor(app, spec ? spec.mcpServers : (roleOverlay(app, roleName).mcp ?? []))), ...(spec?.mcp ?? {}) }, readOnly);
  const processAccess = processAccessDigest(profile, {
    full: accessMode.fullAccess, backendFull, allowWrites, extraMcp, browserProfilesRoot,
  });
  const token = issueToolToken({ processAccess, browser: input.browser, commandSandbox, commandHomeUser: guestTurn ? null : account?.userId ?? OWNER, browserProfilesRoot, incomingWork: input.scene?.kind === "peer-work" ? { chatPages: new Map() } : undefined, boardAccess: input.boardAccess, profileSkills, runId: input.runId, spaceId: space.id, spaces: readable, writable, sourceSpaces, itemDiscoverySpaces: !spec && roleName === "ingest" ? (input.spaces === undefined ? allowed : scoped) : undefined, tools, actor: "agent", userId, larkChats: lark.chats, larkDraft: !!lark.draft, larkPowers: larkPowers(lark, userId), larkBot: lark.bot, agentProfile: profile.id, model: profile.model, effort: profile.effort, role: spec && !guestSpec ? undefined : roleName, spec: spec?.name, ...(input.checkName ? { check: input.checkName } : {}), ...(input.checks ? { checks: input.checks } : {}), ...(away ? { awayReview: true } : {}), plugin: spec?.plugin, shadow: input.shadow, view: input.replay?.view });
  if (tmp) {
    const off = onToolTokenRevoked(token, () => {
      off();
      tmp.release();
    });
  }
  if (input.runId && userId === OWNER)
    watchCommandGate(app, input.runId, !commandSandbox && !profile.peer && capabilities.protectedCommands ? gateDir : null);
  if (commandSandbox && input.runId) {
    const runId = input.runId;
    markSandboxedRun(runId);
    const off = onToolTokenRevoked(token, () => { off(); unmarkSandboxedRun(runId); });
  }
  return {
    isolation,
    sandboxPlan: sandboxPlan(kind, profile, capabilities.where, isolation, sandboxReadOnly),
    workspace,
    ...accessMode,
    fullAccess: accessMode.fullAccess || backendFull,
    backendFull,
    profile,
    capabilities,
    tools,
    cwd,
    system, scene, awareness, sceneGuide: matched.join("\n\n"),
    // A replay arm answers as of the question's time.
    now: `现在：${localTime(app, input.replay?.view.asOf)}`,
    parts: { common: common.length, role: body.length, environment: environment.length - lessons.length - skills.length - mounted.length - ownSkills.length - roleSkillsBlock.length, lessons: lessons.length, lessonCount: lessons ? lessons.split("\n").filter((l) => l.startsWith("- 偏好") || l.startsWith("- 经验")).length : 0, skills: skills.length + mounted.length + ownSkills.length + roleSkillsBlock.length },
    token,
    mcp: { url: `${toolBase}/mcp`, baseUrl: toolBase, token, stdio: mcpBridge(),
      ...(selectedTools?.bin && { backendPath: agentToolEnv(app.home, toolBase, "", gateDir, servicePath)[process.platform === "win32" ? "Path" : "PATH"] }),
      env: {
      ...agentToolEnv(app.home, toolBase, token, gateDir, toolPath),
      ...(guestSpec ? { OMEM_GUEST_SPEC: guestSpec.name } : {}),
      ...(tmp && !profile.peer ? await sandboxPackageEnv(app, token, toolBase) : {}),
      ...(input.replay?.view.tape ? { OMEM_EVAL_REPLAY: "1" } : {}),
      ...(commandSandbox ? { GIT_ASKPASS: join(app.home, "bin", "sandbox", "bin", "git-askpass"), GIT_TERMINAL_PROMPT: "0" } : {}),
      // Commits a member's run makes are the member's, also where it works in the owner's HOME.
      ...(guestTurn ? {} : await memberGitEnv(app, userId)),
      ...(inbox ? { OMEM_ARTIFACTS: inbox } : {}),
      // A run in someone's own account sandbox sees omem's files only through this folder (sandbox.ts sandboxCommand).
      ...(account && input.runId ? { OMEM_RUN_DIR: join(canonical(app.runsDir), input.runId, "scratch") } : {}),
      ...(browserProfilesRoot ? { OMEM_BROWSER_PROFILES: browserProfilesRoot } : {}),
      ...(profile.peer ? { OMEM_PEER_MEMBER: userId } : {}),
      ...(guest || unisolatedMember || input.boardAccess || input.investigationTools || input.itemTakeoverRead || input.replay ? { OMEM_DESKTOP_TOOLS: "off" } : {}),
    } },
    extraMcp,
    allowWrites,
    modes: guestSpec ? ["read-only"] : readOnly ? ["read-only", "default", "plan"] : spec ? (spec.writes ? ["acceptEdits", "default"] : ["read-only", "default", "plan"]) : role!.modes,
    label: spec ? spec.name : roleName,
    lessonIds: told.ids,
    // Guests never see the owner's memories unasked. `agent` names the run in the recall accounting
    // (none for the main assistant); `own` is whose memories it sees besides the shared ones.
    recall: guest ? null : { sourceSpace: input.spaceId, spaces: memorySpaces?.filter(id => !readable || readable.includes(id)) ?? readable, agent: spec?.name ?? (roleName === "assistant" ? null : roleName), own: learns, userId },
    skillSuggest: suggest ? { sourceSpace: input.spaceId, told: [...(namedSkills ?? []), ...mountedNames], outside: memberHidden ? new Set([...(skillsOutside ?? []), ...memberHidden]) : skillsOutside } : null, contextBase,
  };
}

/**
 * A profile's extra MCP servers as the backend gets them (without omem's own `readOnly` mark); a
 * replay arm only gets those marked `readOnly: true` (a research profile's search, never one that writes).
 */
function extraMcpFor(mcp: Record<string, McpServerSpec>, onlyReadOnly: boolean): Record<string, McpServerSpec> {
  return Object.fromEntries(
    Object.entries(mcp)
      .filter(([, s]) => !onlyReadOnly || s.readOnly === true)
      .map(([name, s]) => {
        const { readOnly: _, ...rest } = s;
        return [name, rest as McpServerSpec];
      }),
  );
}

/** Tools that hand work to another run and accept an `execution` choice. */
const DELEGATING = ["run_agent", "ask_agent", "delegate_code", "review_branch", "continue_code_run", "generate_wiki"];
/**
 * The owner's routing candidates, for a run that delegates. Without them in view the assistant
 * never looked them up (list_ai_backends) and every delegation used the profile default.
 */
async function routingGuide(app: App, profile: AgentProfile, userId: string) {
  const r = app.config.agents.routing;
  if (!r.automatic) return "";
  const candidates = routingCandidates(app);
  const ai = (c: { profile: string; model?: string; effort?: string }) => [c.profile, c.model, c.effort].filter(Boolean).join(" / ");
  const cloud = await seqSome(await choosableProfiles(app, userId), async p => (await backendCapabilities(p)).where === "cloud");
  // What changes during a session (load, the time) is not written here: these instructions are sent
  // once per session. The time opens every turn; the load comes from list_ai_backends.
  return [
    `你这次用的是 ${ai({ profile: profile.id, model: profile.model, effort: profile.effort })}；交办出去的运行不带 execution 时用对方档案的设置。`,
    ...(r.guidance.trim() ? [`本人的总体偏好：${r.guidance.trim()}`] : []),
    ...(candidates.length ? ["本人列出的候选：", ...candidates.map((c) => `- ${ai(c)}：${candidateWhen(candidates, c)}`)] : []),
    "偏好和候选里写了时段的（峰谷价格、排队高峰、某段时间不用），按每轮消息开头的现在时间对照着选。",
    "交办前用 list_ai_backends 看各模型现在的占用（正在用/上限）和近 7 天的完成、失败：同样合适时选空闲、失败少的，满了的会排队。",
    "它的 quota 是账号的套餐额度（各窗口已用百分比、多久后重置、周额度每天还能用多少）：标了 avoid 的账号快用完了，同样合适时选别的；本人偏好里写了额度条件的，按这些数字对照。",
    ...(await one(app.db, "select 1 from replays where verdict in ('win','loss','tie') and axis in ('A1','A2') limit 1") ? ["其中的 replay28d 是夜间复盘的单变量对比（同一题只换模型），样本小，只作参考。"] : []),
    ...(cloud ? ["交给云端后端时把原文材料写进任务。本人确认并启用的后端还能经 HTTP 补查少数只读工具。需要调工具交结果的任务选本地后端。"] : []),
  ].join("\n");
}

export function taskSkillHints(app: App, input: RoleRunInput & { spec?: AgentSpec }, suggest: NonNullable<PreparedRun["skillSuggest"]>) {
  return suggestSkills(app, { text: input.task.slice(0, ABOUT_CHARS), sourceSpace: suggest.sourceSpace, exclude: new Set(suggest.told), outside: suggest.outside,
      trace: (t) => dbLater(async () => { if (input.runId && !input.shadow) await addRunEvent(app, input.runId, "skills", { about: "task", ...(input.checkName || input.spec?.name ? { who: input.checkName ?? input.spec?.name } : {}), ...t }); }) }).catch((e) => {
      console.warn("[omem] 给任务带上相近的技能失败：", (e as Error).message);
      return [];
    });
}

export function taskWithHints(task: string, memories: string, skillHits: Awaited<ReturnType<typeof taskSkillHints>>, tools: ReadonlySet<string>) {
  return [task, memories, tools.has("read_skill") ? skillBlock(skillHits, "这次任务") : ""].filter(Boolean).join("\n\n");
}

export async function reportAiUsage(profile: AgentProfile, prep: PreparedRun, selection: AgentRequest["selection"], emit: (e: AgentEvent) => void) {
  if (profile.transport !== "doubao-cli" || doubaoFeatures(profile).acp)
    emit({ type: "status", text: await aiUsageText(profile, prep.fullAccess ? "完全访问" : undefined, selection) });
}
