import { workRepos, backendEligibilityReason } from "./backend-eligibility.ts";
import { runGitWorktrees } from "./run-git.ts";

import { waitForPolicy, groupPick, groupProfiles, policyScope, policyReason, roleGroupProfiles, scopedProfiles, pickOf, type PolicyScope } from "./ai-policy.ts";
import { modelDisplayName } from "../core/ai-keys.ts";
import { audit } from "../auth/permissions.ts";
import { credentialSucceeded, mayUseCredential, selectedCredential } from "./credentials.ts";
import { commandLoginNote } from "./credential-execution.ts";
import { commandDeclarations, credentialMethods, protectedCommandLabels } from "./credential-registry.ts";
import { sceneWords, toolSections, UnknownScene, type InstructionScene } from "./instruction-sections.ts";
import { dataActive } from "../data/definitions.ts";
import type { RunKind } from "./run-kinds.ts";
export { toolSections } from "./instruction-sections.ts";
import { spacesWithCapability } from "../auth/capabilities.ts";
import { lentByOthers, localOnly, meshNote } from "../core/mesh.ts";
import { ACCOUNT_USE_LABEL } from "../core/member-assist.ts";
import { REVIEW_TOOLS } from "./review.ts";
import { acquireSandboxTmp } from "./sandbox-tmp.ts";
import { markSandboxedRun, unmarkSandboxedRun } from "./run-trouble.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import type { App } from "../core/app.ts";
import { keyedModelInfo, peerProfile, allProfiles, type AgentProfile, type RoleName } from "../core/config.ts";
import { ownFolderNote } from "../memory/folders.ts";
import { passiveBlock, passiveRecall } from "../memory/passive.ts";
import { recallPurpose, recordRecalls } from "../memory/recall-stats.ts";
import { findSpace, kindLabel, relatedSpaces, spaceDir } from "../core/spaces.ts";
import { all, one, run } from "../core/db.ts";
import { HttpError, json, now, truncate } from "../core/util.ts";
import { spaceGuide } from "../wiki/store.ts";
import { executionArgs, validateExecution, type Execution } from "./execution.ts";
import { resolveRoleProfile, reviewProfileAllowed } from "./models.ts";
import { runBackend } from "./dispatch.ts";
import { backgroundTurn } from "./background-sessions.ts";
import { backendAvailable } from "./availability.ts";
import { NetworkUnavailableError, networkReason, refreshForRun } from "./network-policy.ts";
import { acquire, hasRoom, choosableProfiles, clearDown, dailyCapReached, downReason, excluded, isModelQuotaMessage, isQuotaMessage, markOutOfQuota, ModelUnavailableError, noteFailure, outOfQuotaUntil, sourceOf } from "./capacity.ts";
import type { RunClass } from "./run-classes.ts";
import { aiLabel, candidateProfiles, routingCandidates, candidateWhen, choiceEvent, chooseAI, fallbackOrder, ORDER_LABEL, type ChoiceRecord, type ChooseResult, type ChooseScene, type OrderSource } from "./choose-ai.ts";
import { loadAvoid, quotaAvoid, quotaPressure, refreshLoads } from "./quota.ts";
import { catalogEntry, installHint, PluginBackendUnavailable, pluginBackendStatus, referencedPluginProfiles } from "./catalog.ts";
import { cloudAccess } from "./cloud-probe.ts";
import { cloudToolGuide } from "./cloud-tools.ts";
import { backendCapabilities, hasHostTools, prefersProtectedCommands, protectedCommandsMissing, protectedFirst, runsProtectedCommands, type BackendCapabilities } from "./capabilities.ts";
import { DOUBAO_CLI_INSTALL, DOUBAO_TOOL_NOTE, doubaoFeatures } from "./doubao-cli.ts";
import { dropUnavailable, issueToolToken, onToolTokenRevoked, revokeToolToken, toolList } from "./tools.ts";
import { runSetupFault } from "../core/run-setup.ts";
import { agentRunError, aiUsageText, isAgentRunError, type AgentEvent, type AgentRequest, type AgentResult, type InstructionParts, type McpAccess } from "./types.ts";
import { nameForOthers, OWNER, personalSpaceId, scopeFor, userName } from "../core/users.ts";
import { pluginSourceSpaces } from "../plugins/registry.ts";
import { trimTools } from "../auth/tools.ts";
import { personalSkillLines } from "./personal-skills.ts";
import { agentIndex, listAgentSpecs, DEFAULT_SPEC_TOOLS, skillIndex, skillsOutsideScope, spaceSkillsText, type AgentSpec, type McpServerSpec } from "./specs.ts";
import { skillBlock, skillSuggestReady, suggestSkills } from "./skill-suggest.ts";
import { expandTools, ROLE_TOOLS, WEB_TOOL_NAMES } from "./tool-help.ts";
import { applyOverlay, GUEST_ROLES, isBuiltinRole, overlayEmpty, roleOverlay, roleOverrideText, rolesDir, type RoleOverlay } from "./builtin-roles.ts";
import { agentToolEnv } from "./tool-cli.ts";
import { mcpServersFor } from "./mcp-servers.ts";
import { answerRelay } from "../core/ai-relay-addr.ts";
import { commandGateDir } from "./command-gate.ts";
import { watchCommandGate } from "./command-gate-watch.ts";
import { askVectorMatches, memoryScore } from "../search/ask-vectors.ts";
import { embeddingSpaces, embedQuery } from "../search/embeddings.ts";
import { asOfContent, memoryWhere, type RunView } from "./replay-view.ts";
import { citeText } from "../sources/cite-anchors.ts";
import { categoryStatus, withKeyedUser } from "../core/ai-keys.ts";
import { accountBlocked, accountPolicy, accountFor, isAiMember, memberAccountPlan, memberAccountUseOf, MemberOwnerQuotaChanged, remindOwnAiLogin, runBrowserProfilesRoot, selectedMemberAccount, unisolatedReason, withAccount } from "./accounts.ts";
import { memberAi } from "./member-ai.ts";
import { memberOrderCandidates, memberRunOrder, QUIET_MEMBER_KINDS, routinePlan, routineUses, selectMemberRunAccount } from "./member-run-ai.ts";
import { payerCandidates, spaceWorkPayer } from "./space-payer.ts";
import { aiLoginWait } from "./credential-wait.ts";
import { addRunEvent, answeringNow, getRun, ResumeRunAt, runUser, stoppedMeanwhile } from "./runs.ts";
import type { CodingRecovery } from "./code-recovery.ts";
import { SandboxStartError } from "./spawn.ts";
import { canonical, runAccess, under } from "./own-sandbox.ts";
import { ownRun } from "./own-run.ts";
import { applyGrants } from "./sandbox-grants.ts";
import { workspaceMounts } from "./workspaces.ts";
import type { WorktreeRef } from "./worktree-index.ts";
import { runAccount } from "./run-account.ts";
import { accountOf, egressRequested, egressSupport, type WorkspaceMounts } from "./sandbox.ts";
import { currentRules } from "./operation-policy.ts";
import { FIX_RUN_TOOLS, fixRunTool } from "../uidesign/fix-runs.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** What a run is told about the spaces related to its own. */
function relatedGuide(related: { space: string; name: string; kind: string; note: string }[], readOnly: boolean, searchTools: string) {
  return [
    ...related.map((r) => `- ${r.space}（${r.name}，${kindLabel(r.kind)}）${r.note ? `：${r.note}` : ""}`),
    "",
    searchTools ? `${searchTools} 不指定 space 时会同时查当前空间和这些空间，结果里标出所在空间；只查当前空间就传 space。问题或材料涉及它们（调用、依赖、共用的约定）时去读它们的材料和页面，不要只凭当前空间下结论。${readOnly ? "这次对这些空间只能读：记忆、事项、页面只写进当前空间，用到它们的材料时照常引用材料。" : ""}` : "",
  ].join("\n").trimEnd();
}
export type Role = { name: string; description: string; tools: string[]; writes: boolean; modes: string[]; skills: string[]; body: string; customized: boolean };

function parseRole(name: string, raw: string, customized: boolean, overlay?: RoleOverlay): Role {
  // Windows checkouts may have CRLF line endings.
  const text = raw.replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const meta = (m ? YAML.parse(m[1]) : {}) as Partial<Role>;
  const body = m ? text.slice(m[0].length) : text;
  if (body.includes("<!-- when:")) toolSections(body, new Set());
  return {
    name,
    description: meta.description ?? "",
    tools: expandTools(overlay ? applyOverlay(meta.tools ?? [], overlay.tools) : (meta.tools ?? [])),
    writes: !!meta.writes,
    modes: meta.modes ?? [],
    skills: overlay ? applyOverlay(meta.skills ?? [], overlay.skills) : (meta.skills ?? []),
    body,
    customized,
  };
}

/** A role as another version of its file reads (evals: one configuration per version), with the owner's added skills and tools on top as in use today. */
export function roleFromText(name: string, text: string, app: App): Role {
  return parseRole(name, text, true, isBuiltinRole(name) ? roleOverlay(app, name) : undefined);
}

const roleCache = new Map<string, Role>();
/** A built-in role: the owner's customized copy in the library when there is one, else the package's. */
export function loadRole(name: string, app?: App): Role {
  const own = app && isBuiltinRole(name) ? roleOverrideText(app, name) : null;
  // Skills and tools the owner added on top, whichever version is in use (builtin-roles.ts).
  const overlay = app && isBuiltinRole(name) ? roleOverlay(app, name) : undefined;
  const adjusted = !!overlay && !overlayEmpty(overlay);
  if (own !== null) {
    try {
      return parseRole(name, own, true, overlay);
    } catch (e) {
      if (e instanceof UnknownScene) throw e;
      console.warn(`[omem] 自定义角色 ${name} 无法解析，改用源码版本：${(e as Error).message}`);
    }
  }
  const cached = roleCache.get(name);
  if (cached && !adjusted && process.env.NODE_ENV === "production") return cached;
  const file = join(rolesDir(), `${name}.md`);
  if (!existsSync(file)) throw new HttpError(400, `未知角色：${name}`);
  if (adjusted) return parseRole(name, readFileSync(file, "utf8"), false, overlay);
  const role = parseRole(name, readFileSync(file, "utf8"), false);
  roleCache.set(name, role);
  return role;
}

/**
 * The shared guide, without the sections about tools this run does not have: a section whose heading
 * is followed by `<!-- tools: a b -->` stays when the run has any of them (a coder reads nothing
 * about items, wake-ups or how to write memories).
 */
export function commonGuide(tools: Set<string>, capabilities = backendCapabilities({ transport: "acp" }), scene: string[] = [], matched?: string[], unavailable?: ReadonlySet<string>) {
  const guide = readFileSync(join(rolesDir(), "_common.md"), "utf8");
  // The preamble before the first section describes the MCP interface.
  const sections = capabilities.omemAccess === "mcp" ? guide : guide.slice(guide.search(/^## /m));
  const body = toolSections(sections, tools, capabilities.localTools, scene, matched, unavailable);
  return capabilities.omemAccess === "shell-bridge" ? DOUBAO_TOOL_NOTE + "\n\n" + body : body;
}

export function listAgentProfiles(app: App, userId = OWNER) {
  const profiles = allProfiles(app.config);
  const references = new Set(listAgentSpecs(app, { includeDrafts: true }).flatMap(s => s.agent ?? []));
  for (const p of referencedPluginProfiles(references)) if (!profiles.some(e => e.id === p.id)) profiles.push(p);
  return profiles.map((p) => {
    const network = { networkReason: networkReason(app, p), pluginBackend: pluginBackendStatus(p) };
    if (p.transport === "doubao") return { ...p, ...network, installed: backendAvailable(p, app.home, app, userId), install: backendAvailable(p, app.home, app, userId) ? undefined : "omem doubao auth（设备码授权，omem doubao status 查权限）" };
    if (p.transport === "doubao-cli") return { ...p, ...network, installed: backendAvailable(p, app.home, app, userId), install: backendAvailable(p, app.home, app, userId) ? undefined : DOUBAO_CLI_INSTALL };
    const e = catalogEntry(p.id);
    // `installable`: a catalog npm package settings can install from the page (agents/adapter.ts).
    return { ...p, ...network, installed: backendAvailable(p, app.home, app, userId), install: e && e.command === p.command ? installHint(e) : undefined, ...(e?.npm && e.command === p.command && { installable: true }) };
  });
}

export function profileFor(app: App, role: RoleName | string): AgentProfile {
  const profiles = allProfiles(app.config);
  const wanted = app.config.agents.roles[role] ?? app.config.agents.default;
  if (wanted) {
    const p = profiles.find((x) => x.id === wanted);
    if (!p) throw new HttpError(400, `配置的 Agent ${wanted} 不存在`);
    return p;
  }
  const p = profiles.find((p) => backendAvailable(p, app.home));
  if (!p) throw new HttpError(503, "没有可用的 Agent。请安装任一支持 ACP 的 Agent（codex-acp、claude-agent-acp、gemini、copilot、qwen、opencode、cursor-agent…），运行 omem agents --all 查看安装方式。");
  return p;
}

export function mcpBridge(): { command: string; args: string[] } {
  const ts = resolve(here, "../mcp-bridge.ts");
  const js = resolve(here, "../mcp-bridge.js");
  return { command: process.execPath, args: [existsSync(js) ? js : ts] };
}

function localTime(app: App, at?: string) {
  const now = at ? new Date(at) : new Date();
  const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, dateStyle: "full", timeStyle: "short" });
  return `${fmt.format(now)}（时区 ${app.config.timezone}，ISO ${now.toISOString()}）`;
}

/**
 * Self-improvement loop: preferences the owner stated and lessons distilled by
 * the dreamer (experience memories) are handed to every future run.
 */
type Lesson = { id: string; kind: string; subject: string; content: string; agent: string | null; embedding: Uint8Array | null };

/** `spec`: whose own memories count besides the shared ones — a profile, a built-in role, or `assistant` for the main assistant. */
function lessonRows(app: App, spaceId: string, userId: string, spec: string | null, vectors = false, view?: RunView) {
  // With review on, only memories the reviewer (or the owner) accepted are handed to every run:
  // a bad lesson repeated in every prompt costs more than a missing one.
  const vetted = app.config.memory.review.enabled ? "and (created_by = 'user' or review_verdict = 'keep')" : "";
  // A replay arm: the lessons as they stood at the question's time, minus what its variant leaves out.
  const w = memoryWhere(view, "memories");
  const allowed = spacesWithCapability(app, userId, "memories.view");
  return all<Lesson>(
    app.db,
    // A profile's own experience goes with it whatever space it runs in (an investigator learns from
    // the on-call groups of one project space and is called from the personal space).
    `select id, kind, subject, content, agent, ${vectors ? "embedding" : "null as embedding"} from memories where ${view ? w.sql : "status = 'active'"} ${vetted} ${allowed ? "and space_id in (select value from json_each(?))" : ""} and (agent is null or agent = ?) and (
       (kind = 'preference' and space_id in (?, ?) and coalesce(user_id, 'owner') = ?) or (kind = 'experience' and (space_id = ? or agent = ?))
     ) order by kind = 'preference' desc, agent is not null desc, updated_at desc limit 2000`,
    ...(view ? w.params : []),
    ...(allowed ? [JSON.stringify(allowed)] : []),
    spec ?? "",
    personalSpaceId(userId),
    spaceId,
    userId,
    spaceId,
    spec ?? "",
  ).map((r) => ({ ...r, content: asOfContent(view, r.content) }));
}

/**
 * An experience carries its id: the run cites the ones its conclusion rests on (which is how the
 * recall accounting learns they were used) and can correct one that turns out wrong. Preferences
 * are how to work, not something to cite.
 */
const lessonLines = (rows: Lesson[]) => {
  const lines = rows.map((r) => `- ${r.kind === "preference" ? "偏好" : `经验 mem:${r.id}`}${r.agent ? "（本档案）" : ""}${r.subject ? `（${r.subject}）` : ""}：${r.content}`);
  if (rows.some((r) => r.kind === "experience")) lines.push("结论用到了哪条经验，照常写它的 mem:<id>；发现哪条不对，用这个编号更正。");
  return lines.join("\n");
};

/** The preferences and experience a run is told, and which memories those are (passive recall and the recall accounting leave them out or count them). */
export type LessonSet = { text: string; ids: string[]; recallNote?: string };

/** Preferences a conversation carries whatever it turns out to be about. */
const STANDING_PREFS = 60;
/**
 * A profile's own experience is told whole while there is this little of it. Past that a run gets
 * the closest to its task (a conversation, having no task yet, the newest few); the rest it looks up
 * by folder, or passive recall brings it when a message or task is close to it.
 */
const OWN_WHOLE = 12;
const OWN_RECENT = 6;
const OWN_PREFS = 16;
/**
 * Shared preferences and experience a task run is told: the closest to the task, at most this many,
 * and only those at or above `memory.lessonFloor` (a summary of a chat is not told how the owner
 * wants refunds calculated because that happened to be the least distant of what there is).
 */
const TASK_LESSONS = 8;
/** A task can be a whole diff; what it is about is at its start. */
const ABOUT_CHARS = 2000;

function lessonSet(app: App, rows: Lesson[], own: string, left: number, canRecall: boolean, userId: string, view?: RunView): LessonSet {
  const where = left > 0 && canRecall ? ownFolderNote(app, own, 12, spacesWithCapability(app, userId, "memories.view")) : "";
  const note = where ? `你自己的经验还有 ${left} 条没列在这里，按目录放着；做到相关的事时用 recall(folder="目录", query="关键词") 查：\n${where}` : "";
  // The citations of what is told read as they are now (sources/cite-anchors.ts); a replay arm's as they stood then.
  const told = view ? rows : rows.map((r) => ({ ...r, content: citeText(app, `mem:${r.id}`, r.content, { footer: false }) }));
  return { text: lessonLines(told), recallNote: note, ids: rows.map((r) => r.id) };
}

/**
 * With no task in view (a conversation's standing context): every preference, and the profile's own
 * experience while it is small. Shared experience and whatever did not fit reach a turn through
 * passive recall (sessions.ts), which is told these ids so it does not repeat them.
 */
function standingLessons(app: App, spaceId: string, userId: string, own: string, canRecall: boolean): LessonSet {
  const rows = lessonRows(app, spaceId, userId, own);
  const prefs = rows.filter((r) => r.kind === "preference").slice(0, STANDING_PREFS);
  const exp = rows.filter((r) => r.kind === "experience" && r.agent);
  const shown = exp.length <= OWN_WHOLE ? exp : exp.slice(0, OWN_RECENT);
  return lessonSet(app, [...prefs, ...shown], own, exp.length - shown.length, canRecall, userId);
}

/**
 * For a task: the profile's or role's own preferences, its own experience (whole while small, else
 * the closest to the task), and of the shared lessons only the closest to the task (cosine on memory
 * vectors; the newest without vectors). A coder is not told how the owner swipes back on a phone, and
 * an investigator with hundreds of cases is told the ones like this one, not the last ones it wrote.
 */
async function taskLessons(app: App, spaceId: string, userId: string, own: string, about: string, canRecall: boolean, view?: RunView): Promise<LessonSet> {
  const rows = lessonRows(app, spaceId, userId, own, true, view);
  const mine = rows.filter((r) => r.agent);
  const exp = mine.filter((r) => r.kind === "experience");
  const shared = rows.filter((r) => !r.agent);
  const q = shared.length || exp.length > OWN_WHOLE ? await embedQuery(app, about.slice(0, ABOUT_CHARS), "query", [spaceId]).catch(() => null) : null;
  // The questions' vectors are read in the search process, behind whatever its lane is doing: after a
  // restart that is loading every vector, for minutes on a large library. No answer in time (or the
  // process gone) leaves the memories' own vectors to decide, as before there were question vectors;
  // it is no reason for the run not to start (one taken back after a restart failed here).
  const asked = q ? await askVectorMatches(app, q, { types: ["memory"], ids: rows.map(r => r.id), spaces: embeddingSpaces(app, null) ?? undefined, includeHistory: !!view, limit: rows.length }).catch((e) => {
    console.warn("[omem] 挑经验时没查到问法向量，只按经验自己的向量挑：", (e as Error).message);
    return [];
  }) : [];
  const questionScores = new Map(asked.map(h => [h.id, h.score]));
  const floor = app.config.memory.lessonFloor;
  /** `whole`: a list this short is told whole (a profile's own experience while it is small). */
  const closest = (list: Lesson[], n: number, whole: number) => {
    if (list.length <= whole || !q) return list.slice(0, n);
    const scored = list.flatMap((r) => {
      const s = Math.max(memoryScore(r.embedding, q), questionScores.get(r.id) ?? -Infinity);
      if (s === -Infinity) return [];
      return [{ r, s }];
    });
    // No vectors yet (just written, or the model changed): the newest, as without a model.
    if (!scored.length) return list.slice(0, n);
    return scored.filter((x) => x.s >= floor).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.r);
  };
  const told = closest(exp, OWN_WHOLE, OWN_WHOLE);
  return lessonSet(app, [...mine.filter((r) => r.kind === "preference").slice(0, OWN_PREFS), ...told, ...closest(shared, TASK_LESSONS, 0)], own, exp.length - told.length, canRecall, userId, view);
}

type LessonInput = { role: RoleName; spec?: AgentSpec; spaceId: string; userId?: string; task: string; replay?: ReplayArm };

/** The lessons that bear on a task run (a conversation gets the standing ones instead, see prepareRun). */
async function lessonsOfTask(app: App, input: LessonInput): Promise<LessonSet> {
  if (input.role === "guest" && !input.spec) return { text: "", ids: [] };
  const tools = input.spec ? (input.spec.tools.length ? expandTools(input.spec.tools) : DEFAULT_SPEC_TOOLS) : loadRole(input.role, app).tools;
  return taskLessons(app, input.spec?.space && !input.spaceId ? input.spec.space : input.spaceId, input.userId ?? OWNER, input.spec?.name ?? input.role, `${input.spec?.description ?? loadRole(input.role, app).description}
${input.task}`, tools.includes("recall"), input.replay?.view);
}

/** The ids of the lessons a task run is told (a replay records what the original run had in view). */
export async function lessonIdsForTask(app: App, input: LessonInput) {
  return (await lessonsOfTask(app, input)).ids;
}

export async function lessonsForTask(app: App, input: LessonInput) {
  const told = await lessonsOfTask(app, input);
  return [told.text, told.recallNote].filter(Boolean).join("\n\n");
}

export type RoleRunInput = {
  /** Use the initiating conversation scene for an independent answer with the same role. */
  scene?: InstructionScene;
  /** Confine a comparison to omem tools, including when a profile has read-only extra servers. */
  noExtraMcp?: boolean;
  /** The task includes a command write that requires the host gate. */
  protectedCommandWrite?: boolean;
  borrow?: { device: string; backend: string };
  boardAccess?: "read" | "write";
  itemTakeoverRead?: boolean;
  /** Host-assigned trees for this invocation (helpers carry their own leases). */
  worktrees?: WorktreeRef[];
  /**
   * A member's run that may only go on inside a sandbox (omem's own, or their account's): an attempt that
   * would run outside one fails before the backend starts (a prototype a member started, uidesign/protos.ts).
   */
  requireSandbox?: boolean;
  worktreeAccess?: "read" | "commit";
  /** This run needs the host's filesystem or commands, even without an assigned cwd. */
  requiresLocal?: boolean;
  /** Tools the caller needs for delivery. An empty list explicitly permits a text-only answer. */
  requiredTools?: string[];
  execution?: Execution;
  /** Deadline for acquiring the specified backend before an expensive task yields its slot. */
  queueUntil?: number;
  /** Optional observers skip a busy model instead of joining its queue. */
  noQueue?: boolean;
  /** An observer already resolved identity, AI policy and capacity without waiting. */
  selectedProfile?: AgentProfile;
  /** Require the backend to honor this turn's selected model and thinking level. */
  strictSelection?: AgentRequest["strictSelection"];
  /** Which choice setting applies when nothing pins the AI (choose-ai.ts): a rule's run, or any other task (the default). */
  choose?: ChooseScene;
  role: RoleName;
  spaceId: string;
  /** Spaces this run may touch; defaults to all for the assistant, the space otherwise. */
  spaces?: string[] | null;
  /** Extra spaces the run may read but never write (a delegation's indexed worktree changes). */
  alsoRead?: string[];
  /** Upper bound inherited from the initiating task, including related spaces. */
  readScope?: string[];
  task: string;
  runId: string | null;
  cwd?: string;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  profileId?: string;
  model?: string;
  effort?: string;
  /** Continue this coding Agent's previous session (code delegation rounds reuse one session). */
  resumeSessionId?: string;
  codingRecovery?: CodingRecovery;
  /** Keep the agent session resumable afterwards (multi-agent work rounds continue it). */
  persistSession?: boolean;
  /** Reuse a measured, live ACP session for recurring background work. */
  reuseSession?: boolean;
  /** A second role inside someone else's run (a Wiki page's checker): its own role's AI, not the run's `ai` nor a chooser's pick. */
  ownAI?: boolean;
  /**
   * Only this role's own AI, never another: for a judge whose readings are compared over time (the sweep of
   * answers), a different model is a different yardstick. No chooser, no fallbacks; when that AI cannot take
   * the run, the run fails and its caller tries again later.
   */
  fixedAI?: boolean;
  /** Comparison run: writes are recorded, not applied; no fallback. */
  shadow?: { parentRunId: string | null };
  /** omem tools this run must not have (a consulted agent cannot hand work on). */
  denyTools?: string[];
  /** 完全访问 decided for this run (a rule's switch, the guest setting); undefined = the profile's or role's own (prepareRun). */
  guestTurn?: boolean;
  guestSenderId?: string;
  fullAccess?: boolean;
  /** Feishu chats it may post into (a rule's agent: only the chat that triggered it), and whether it may buzz people or post to some members only. */
  lark?: LarkAccess;
  /** Running as a review check of a delegation: read-only tools plus submit_review, no writes or extra MCP. */
  reviewCheck?: boolean;
  /** A pre-coding check shares the review model policy but hands in a different result. */
  preCheck?: boolean;
  /** The check's name when it is not the role's or spec's own: a second look by another model (`<check>@复看`, code-overlap.ts). */
  checkName?: string;
  /** Distinct phases of one role must not claim each other's turns. */
  hostSlot?: string;
  stageKey?: string;
  /** Hand-in tools this run gets on top of its role's (and after a review run is cut to read-only): a task-driven delegation's plan_tasks, verify_tasks… */
  addTools?: string[];
  /** Running as review-lead of a delegation round: read-only tools plus rule_review. */
  reviewLead?: boolean;
  /** A host investigation: the role’s tools intersect this allowlist, with no full access. */
  investigationTools?: readonly string[];
  /** A replay arm (agents/replay.ts): what it sees and the only tools it gets. */
  replay?: ReplayArm;
  /**
   * Hands in artifacts (agents/artifacts.ts): the agent's commands get OMEM_ARTIFACTS, a folder
   * whose contents become the run's artifacts when its turn ends (or a task is finished).
   */
  artifacts?: boolean;
};

/**
 * A replay arm: it answers a past question as of its time (`view`), with only these read-only tools,
 * the backend in read-only mode, only the extra MCP servers marked `readOnly`, and the clock set to
 * the question's time. An evaluation arm (evals/run.ts) is one whose view also carries its case's
 * frozen evidence and recording; `roleText` runs it on another version of its role's instructions.
 */
export type ReplayArm = { view: RunView; tools: string[]; roleText?: string };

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

/** Who is acting: a built-in role, or an agent spec the assistant (or the owner) created. */
export type Actor = { role: RoleName } | { spec: AgentSpec };

export type PreparedRun = {
  acpWritable: boolean;
  isolation: ReturnType<typeof ownRun>;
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
  recall: { sourceSpace: string; spaces: string[] | null; agent: string | null; own: string; userId: string } | null;
  /**
   * Set when the instructions list skills by name only: each message or task then carries the
   * descriptions of the skills close to it (skill-suggest.ts). `told`: the ones already described.
   */
  skillSuggest: { sourceSpace: string; told: string[]; outside?: ReadonlySet<string> } | null;
};

/** Resolve defaults and one-run overrides without creating a tool token or session. */
export function resolveRunProfile(app: App, input: { actor: Actor; profileId?: string; model?: string; effort?: string; userId?: string }): AgentProfile {
  const spec = "spec" in input.actor ? input.actor.spec : null;
  const roleName = spec ? "assistant" : (input.actor as { role: RoleName }).role;
  const role = !spec;
  // A role on an AI group (`agents.roleGroups`): the group's first usable item, its model and level as the group says.
  const grouped = role && !input.profileId ? roleGroupProfiles(app, roleName, input.userId)[0] : undefined;
  if (grouped) {
    const profile: AgentProfile = { ...grouped, model: input.model ?? grouped.model, effort: input.effort ?? grouped.effort };
    if (input.model && input.model !== grouped.model && input.effort === undefined) profile.effort = undefined;
    return profile;
  }
  const baseProfile = input.profileId
    ? allProfiles(app.config).find((p) => p.id === input.profileId)
    : spec?.agent
      ? allProfiles(app.config).find((p) => p.id === spec.agent) ?? referencedPluginProfiles(new Set([spec.agent]))[0]
      : profileFor(app, roleName);
  if (!baseProfile) throw new HttpError(400, `Agent ${input.profileId ?? spec?.agent} 不存在`);
  // Role -> per-profile model/effort overrides apply first; a per-thread override (the
  // /model command or the Feishu model card) wins. Agent specs still set their own model.
  const roleProfile = role ? resolveRoleProfile(app, baseProfile, roleName) : baseProfile;
  // A different backend must not inherit a model belonging to the spec's backend.
  const specBackend = spec ? (spec.agent || profileFor(app, "assistant").id) : undefined;
  const defaults = spec && (!input.profileId || input.profileId === specBackend)
    ? { ...roleProfile, model: spec.model ?? roleProfile.model, effort: spec.effort ?? (spec.model && spec.model !== roleProfile.model ? undefined : roleProfile.effort) }
    : roleProfile;
  const profile: AgentProfile = { ...defaults, model: input.model ?? defaults.model, effort: input.effort ?? defaults.effort };
  // Changing only the model does not carry a model-specific default effort across models.
  if (input.model && input.model !== defaults.model && input.effort === undefined) profile.effort = undefined;
  return profile;
}

/**
 * Resolve backend, working directory, tool token and the standing context for
 * a role or agent spec. The caller owns the token (revoke it when done).
 */
/**
 * What a run runs on (backend, model, effort, whose account: run-account.ts), shown with the run. The first preparation is its
 * main actor (a coder before its reviewers); falling back to another backend replaces it.
 */
/**
 * The spaces an owner's run may read, as prepareRun works them out (its space or the spec's, narrowed by
 * `readScope`, with related spaces and `alsoRead`); null: every space.
 */
export function readableSpaces(app: App, input: Pick<RoleRunInput, "spaceId" | "spaces" | "role" | "readScope" | "alsoRead"> & { spec?: AgentSpec }): string[] | null {
  const spaces = input.spaces !== undefined ? input.spaces : input.spec ? (input.spec.spaces.includes("*") ? null : [...new Set([input.spaceId, ...input.spec.spaces])]) : input.role === "assistant" ? null : [input.spaceId];
  const scoped = scopeFor(app, OWNER, spaces)?.filter(id => !input.readScope || input.readScope.includes(id)) ?? (input.readScope ?? null);
  if (!scoped) return null;
  const allowed = scopeFor(app, OWNER, input.readScope ?? null);
  const open = (id: string) => !allowed || allowed.includes(id);
  return [...new Set([...scoped, ...relatedSpaces(app, input.spaceId).map(r => r.space).filter(open), ...(input.alsoRead ?? []).filter(open)])];
}

export function recordRunAI(app: App, runId: string | null, profile: AgentProfile, replace: boolean) {
  if (!runId) return;
  const account = runAccount(app, profile, runUser(app, runId));
  const modelName = profile.model ? modelDisplayName(profile.model) : undefined;
  const ai = JSON.stringify({ profile: profile.id, model: profile.model ?? undefined, ...(modelName && modelName !== profile.model ? { modelName } : {}), effort: profile.effort ?? undefined, ...(account ? { account } : {}) });
  run(app.db, replace ? "update runs set ai = ?, profile_id = ? where id = ?" : "update runs set ai = coalesce(ai, ?), profile_id = coalesce(profile_id, ?) where id = ?", ai, profile.id, runId);
}

function accountProfile(app: App, input: Parameters<typeof resolveRunProfile>[1] & { userId?: string }) {
  const resolved = resolveRunProfile(app, input);
  return withAccount(app, input.userId ?? OWNER, resolved, () => failoverProfiles(app, input.actor, resolved).slice(1));
}

/** Called for the selected attempt, including a conversation reusing a live process. */
export function recordIsolation(app: App, runId: string | null, userId: string, profile: AgentProfile) {
  const choice = selectedMemberAccount(profile);
  if (choice) {
    if (!isAiMember(app, userId)) throw new Error("成员已停用");
    if (choice.holder === OWNER && choice.use !== "shared" && (outOfQuotaUntil(app, profile) || quotaPressure(app, profile).plan || choice.use === "owner" && memberAccountPlan(app, userId, profile).kind !== "ready"))
      throw new MemberOwnerQuotaChanged("本人额度刚变紧张，需要改用成员的 AI 账号");
    if (runId) addRunEvent(app, runId, "status", { text: choice.reason, account: { ...choice, profile: profile.id } });
  }
  const use = selectedCredential(profile);
  if (use) {
    if (!mayUseCredential(app, use) || use.requester !== userId || use.holder !== userId && accountPolicy(app, use.backend) !== "owner")
      throw new Error("凭据或出借设置已变化，请重新选择账号");
    if (use.holder !== userId) {
      const detail = { ...use, runId, reason: choice?.reason ?? "发起人没有自己的后端登录" };
      audit(app, userId, "credentials.borrow", use.kind, detail);
      if (runId) addRunEvent(app, runId, "status", { ...detail, text: `借用 ${use.holder} 的 ${use.kind}：${detail.reason}` });
    }
  }
  // Said only when this run would have gone through the proxy here: a member's run, with egress isolation asked for.
  const egress = app.config.security.egress.mode;
  if (profile.peer && runId && userId !== OWNER && egress !== "off" && (egress === "all-sandboxed" || app.config.agents.accountIsolation === "require"))
    addRunEvent(app, runId, "status", { text: "代跑的运行不经这台的出网代理" });
  const reason = unisolatedReason(app, userId, profile);
  if (!reason) return;
  if (app.config.agents.accountIsolation === "require") throw new Error(`这台机器不能隔离成员的运行：${reason}`);
  // Background work on their material is not a reason to ask them to log in.
  if (runId && !QUIET_MEMBER_KINDS.has(one<{ kind: string }>(app.db, "select kind from runs where id = ?", runId)?.kind ?? "")) void remindOwnAiLogin(app, userId, profile).catch(e => console.warn(`[omem] 提醒成员登录自己的 AI 账号失败：${(e as Error).message}`));
  if (runId) addRunEvent(app, runId, "status", { text: app.config.agents.ownSandbox.mode === "off" ? `这次运行没有隔离：${reason}` : `这次运行没有成员账号隔离：${reason}`, profile: profile.id });
}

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
 * The run kind the owner's sandbox filter (`agents.ownSandbox.includeKinds` / `excludeKinds`) judges a run
 * by: a delegation's review checks and its lead are reviews (`review`), whatever run they take place in,
 * so reviews can go into the sandbox (and so run on full access there) while coding stays out.
 */
export function sandboxKind(input: { scene?: { kind?: string }; reviewCheck?: boolean; reviewLead?: boolean }) {
  return input.reviewCheck || input.reviewLead ? "review" : input.scene?.kind;
}

export function prepareRun(
  app: App,
  input: { actor: Actor; noExtraMcp?: boolean; browser?: import("../remote/browser-tools.ts").BrowserOrigin; investigationTools?: readonly string[]; itemTakeoverRead?: boolean; boardAccess?: "read" | "write"; scene?: InstructionScene; awarenessNote?: (withTools: boolean) => string; profile?: AgentProfile; spaceId: string; spaces?: string[] | null; alsoRead?: string[]; readScope?: string[]; runId: string | null; cwd?: string; profileId?: string; userId?: string; model?: string; effort?: string; lark?: LarkAccess; shadow?: { parentRunId: string | null }; denyTools?: string[]; reviewCheck?: boolean; checkName?: string; guestTurn?: boolean; guestSenderId?: string; reviewLead?: boolean; addTools?: string[]; lessons?: string; recallNote?: string; lessonIds?: string[]; replay?: ReplayArm; fullAccess?: boolean; worktrees?: WorktreeRef[]; reviewTrees?: WorktreeRef[]; worktreeAccess?: "read" | "commit"; inbox?: string },
): PreparedRun {
  const userId = input.userId ?? runUser(app, input.runId);
  const spec = "spec" in input.actor ? input.actor.spec : null;
  // An evaluation arm comparing versions of a role's instructions runs on the text it was given.
  const role = spec ? null : input.replay?.roleText ? roleFromText((input.actor as { role: RoleName }).role, input.replay.roleText, app) : loadRole((input.actor as { role: RoleName }).role, app);
  const roleName = role ? (input.actor as { role: RoleName }).role : "assistant";
  // A member's run uses their own account of the backend when they logged in to it (agents/accounts.ts);
  // not logged in to one that must be their own, it may move on in the run's fallback order (`own-or-other`).
  // A keyed Codex / Claude Code keeps a member's sessions in a config directory of their own (core/ai-keys.ts).
  const profile = withKeyedUser(input.profile ?? accountProfile(app, { ...input, userId }), userId, OWNER);
  if (!input.shadow) recordRunAI(app, input.runId, profile, false);
  if (role && input.runId && !input.shadow) run(app.db, "update runs set roles = coalesce(roles, '|') || ? || '|' where id = ? and instr(coalesce(roles, ''), ?) = 0", roleName, input.runId, `|${roleName}|`);
  const spaceId = spec?.space && !input.spaceId ? spec.space : input.spaceId;
  const space = findSpace(app, spaceId);
  if (!space) throw new HttpError(404, `空间不存在：${spaceId}`);
  if (!app.baseUrl) throw new Error("omem 服务尚未启动，无法为 Agent 提供工具");
  const cwd = input.cwd ?? spec?.cwd ?? space.rootPath ?? spaceDir(app, space.id);
  const tools = new Set(spec ? (spec.tools.length ? expandTools(spec.tools) : DEFAULT_SPEC_TOOLS) : role!.tools);
  /**
   * Answering someone who is not a user (guest role): only the role's own tools and the spaces it
   * was given — no skills (they may describe internal systems), no related spaces, none of the
   * owner's preferences or experience.
   */
  const guest = !spec && roleName === "guest";
  // Skills are offered to everyone who can read them.
  if (!guest) {
    tools.add("list_skills");
    tools.add("read_skill");
  }
  // Agents (and the main assistant) can ask one another a question; background roles cannot.
  if (spec || roleName === "assistant") { tools.add("ask_agent"); tools.add("list_ai_backends"); }
  // …and the owner: a question, or next steps as buttons under the reply. Waiting is for anyone
  // whose tool call is held for approval.
  if (spec || roleName === "assistant") for (const t of ["ask_user", "suggest_next", "withdraw_ask"]) tools.add(t);
  // Working files: where a long task keeps its current results and a scheduled rule its report.
  if (spec || roleName === "assistant") tools.add("write_file");
  // Wake-ups for its own follow-up work (after a while, or on a message in a chat).
  if (spec || roleName === "assistant") for (const t of ["wake", "cancel_wake"]) tools.add(t);
  if (!guest) tools.add("wait_answer");
  // A thread that may post into specific Feishu chats (watched groups) gets the bot's voice and notify.
  if (input.lark?.chats?.length) for (const t of ["lark_send", "lark_react", "lark_card", "lark_send_file", "notify"]) tools.add(t);
  // …and, for an agent working there, the host's approval card for a protected command it is about to run.
  if (input.lark?.chats?.length && (spec || roleName === "assistant") && !guest) tools.add("request_command_approval");
  // A run whose commands omem sees (the command gate's wrappers: a credential plugin's commands, command rules,
  // and the usual login tools in omem's sandbox) may say why one of them failed (command-trouble.ts).
  const watched = credentialMethods().some(m => m.provides.commands.length) || currentRules(app).some(r => r.enabled && r.match.kind === "command") ||
    app.config.security.protectedCommands.length > 0 || !!accountOf(profile) || app.config.agents.ownSandbox.mode !== "off";
  if (!guest && !input.guestTurn && !input.shadow && backendCapabilities(profile).localTools && watched) tools.add("report_command_trouble");
  for (const t of input.denyTools ?? []) tools.delete(t);
  // Tools that need a model configured in settings → AI exist only once it is (generate_image).
  if (tools.has("generate_image") && !categoryStatus(app.config, "image", app.home).ready) tools.delete("generate_image");
  // A review check only reads and reports, whatever its profile may do elsewhere.
  if (input.reviewCheck || input.reviewLead) {
    for (const t of [...tools]) if (!REVIEW_TOOLS.includes(t) && t !== "wait_answer") tools.delete(t);
    tools.add(input.reviewLead ? "rule_review" : "submit_review");
    if (input.reviewCheck) tools.add("submit_change_points");
  }
  for (const t of input.addTools ?? []) tools.add(t);
  if (guest || input.guestTurn) tools.delete("collect_eval_case");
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
  // Not what the person it works for may not do (src/auth/tools.ts), nor what needs something they lack.
  dropUnavailable(app, userId, tools);
  if (GUEST_ROLES.includes(roleName) || input.guestTurn)
    for (const name of WEB_TOOL_NAMES) tools.delete(name);
  // A role may name a plugin's tool outright (the follow-up reads a pull request's checks): while that plugin
  // is off there is no such tool to give, and the role's section about it (`<!-- tools: … -->`) goes with it.
  const registered = new Set(toolList().map(t => t.name));
  for (const t of tools) if (!registered.has(t)) tools.delete(t);
  const baseCapabilities = backendCapabilities(profile, app, userId);
  const access = input.runId && baseCapabilities.where === "cloud" ? cloudAccess(app, profile, undefined, userId) : null;
  const capabilities: BackendCapabilities = access?.mode ? { ...baseCapabilities, omemAccess: (access.level ?? 0) >= 2 ? "cloud-cli" : "http", cloudHttp: access.mode } : baseCapabilities;
  if (access?.mode && (access.level ?? 0) < 2) for (const t of tools) if (!app.config.agents.cloudTools.tools.some(name => name === t)) tools.delete(t);
  if (capabilities.omemAccess === "none") tools.clear();
  // The protected commands through omem (run_protected_command, protected-run.ts): for a backend with this host's
  // terminal that cannot run them there (the Doubao CLI), and, reads only, for the owner's cloud Doubao at L2.
  const commandsViaOmem = !profile.peer && (capabilities.localTools && !capabilities.protectedCommands || capabilities.omemAccess === "cloud-cli" && userId === OWNER);
  if (commandsViaOmem && !guest && !input.guestTurn && !input.shadow && !input.denyTools?.includes("run_protected_command") &&
    commandDeclarations(app.config.security.protectedCommands).length) tools.add("run_protected_command");
  const spaces =
    input.spaces !== undefined ? input.spaces : spec ? (spec.spaces.includes("*") ? null : [...new Set([space.id, ...spec.spaces])]) : roleName === "assistant" ? null : [space.id];
  const scoped = scopeFor(app, userId, spaces)?.filter(id => !input.readScope || input.readScope.includes(id)) ?? (input.readScope ?? null);
  if (scoped && !scoped.includes(space.id)) throw new HttpError(403, `${userName(app, userId)} 不能访问空间 ${space.id}`);
  // Related spaces: a run limited to its space also reads them (never writes), so work in one
  // repo or project sees what the others it depends on already say.
  const allowed = scopeFor(app, userId, input.readScope ?? null);
  const related = guest ? [] : relatedSpaces(app, space.id).filter((r) => !allowed || allowed.includes(r.space));
  const readable = scoped ? [...new Set([...scoped, ...related.map((r) => r.space), ...(input.alsoRead ?? []).filter((id) => !allowed || allowed.includes(id))])] : null;
  const sourceSpaces = spec?.plugin ? pluginSourceSpaces(app, spec.plugin, userId)?.filter(id => (!allowed || allowed.includes(id)) && (!input.spaces || input.spaces.includes(id))) : undefined;
  const writable = input.boardAccess === "read" ? [] : scoped ?? undefined;
  // A member's style-only delegation keeps the hand-in tools of coding and review (uidesign/fix-runs.ts).
  const fixKept = userId !== OWNER ? [...tools].filter((t) => FIX_RUN_TOOLS.includes(t) && fixRunTool(app, userId, input.runId, t)) : [];
  trimTools(app, userId, tools, { spaces: readable, writable });
  for (const t of fixKept) tools.add(t);
  // A member's own 关注 drafts its replies to him through the bot, only into its groups (LarkAccess.ownWatch;
  // the same two tools callTool lets through for it, channels/listen-member.ts OWN_WATCH_TOOLS).
  if (input.lark?.ownWatch && userId !== OWNER && input.lark.draft && input.lark.chats?.length && !guest && !input.guestTurn)
    for (const t of ["lark_send", "track_problem"]) if (!input.denyTools?.includes(t) && registered.has(t)) tools.add(t);
  // Feishu posting: the owner's own runs may post anywhere they are asked to; others only where their thread lives.
  const lark = input.lark ?? { chats: userId === OWNER ? null : [] };
  const account = accountOf(profile);
  const base = new URL(app.baseUrl);
  if (egressRequested(app.config,profile) && egressSupport().ok) base.hostname = "127.0.0.1";
  let toolBase = base.origin;
  const reconciling = roleName === "flow-reconcile";
  const browserRun = !reconciling && (spec || !GUEST_ROLES.includes(roleName)) && !input.boardAccess && !input.investigationTools && !input.itemTakeoverRead && !input.replay && !input.shadow && !input.reviewCheck && !input.reviewLead && !profile.peer && capabilities.localTools;
  const readOnly = reconciling || !!(input.boardAccess || input.investigationTools || input.itemTakeoverRead || input.reviewCheck || input.reviewLead || input.replay);
  // 完全访问: a run's own setting (a rule's switch, or the guest setting for a turn answering a guest) wins;
  // otherwise the profile's or the built-in role's, for the owner's own runs only. Checks, replays and comparisons never.
  const ownDefault = userId === OWNER && (spec ? spec.fullAccess : !GUEST_ROLES.includes(roleName) && !!roleOverlay(app, roleName).fullAccess);
  const legacyFull = !readOnly && !input.shadow && (input.fullAccess ?? ownDefault);
  const allowWrites = !readOnly && (spec ? spec.writes : role!.writes);
  const guestTurn = !!input.guestTurn || (!spec && GUEST_ROLES.includes(roleName));
  const mounts = (readOnly: boolean) => {
    // The evaluation creates this private cwd just for this arm, so restoring relative outputs need
    // not make the library or a repository writable.
    if (input.replay?.view.commandReplay?.root === cwd) return { ro: [], rw: [canonical(cwd)] };
    const trees = input.worktrees ?? (readOnly ? input.reviewTrees : undefined);
    return trees && (trees.length || input.worktreeAccess === "read") ? workspaceMounts(app, trees,
      input.worktreeAccess === "commit" ? input.runId ?? undefined : undefined,
      input.worktreeAccess === "read" || readOnly ? "read" : "write") : undefined;
  };
  const isolation = ownRun(app, profile, cwd, guestTurn || !allowWrites || !!input.shadow, input.runId,
    { workspace: mounts, userId, spaceId: space.id, restricted: guestTurn || !!input.shadow || !!input.boardAccess || !!input.investigationTools || !!input.itemTakeoverRead, kind: userId === OWNER && !guestTurn && !input.shadow ? sandboxKind(input) : null, inbox: input.inbox, env: agentToolEnv(app.home, toolBase, "", commandGateDir(app)) });
  if (isolation.box?.isolatedNetwork) { base.hostname = "127.0.0.1"; toolBase = base.origin; }
  // Someone else's browser opens only in a desktop executor, which mounts that person's own profiles and nothing
  // else (desktop-executor.ts). A member's run outside any sandbox runs here as omem's own system user, where a
  // browser could be pointed at anyone's profile: omem gives it no browser and no desktop.
  const unisolatedMember = userId !== OWNER && !isolation.box && !account;
  const browserProfilesRoot = browserRun && !unisolatedMember ? runBrowserProfilesRoot(app, userId, !!account) : undefined;
  // A lent profile is mounted only in a sandbox's desktop executor (remote/lending.ts).
  const executorBrowser = !!browserProfilesRoot && !!(isolation.box || account);
  if (!executorBrowser) tools.delete("borrow_browser_profile");
  let workspace: WorkspaceMounts | undefined = isolation.box?.plan ?? (account ? mounts(false) : undefined);
  // An overlapping check can write its host-created detached snapshot, alongside the read-only originals.
  if (account && workspace && input.worktreeAccess === "read" && input.runId) {
    const dir = canonical(cwd);
    if (under(dir, join(canonical(app.runsDir), input.runId, "snap"))) workspace.rw.push(dir);
  }
  // A member's account sandbox: the owner's card-approved mounts for this user or space. The same
  // workspace object reaches the command executor (commandWork), so protected commands share them;
  // a one-off run on a borrowed login replaces the workspace with an empty one and gets none.
  if (account && !guestTurn && !input.shadow) {
    const granted = applyGrants(app, { userId, spaceId: space.id, runId: input.runId ?? null,
      home: canonical(account.home), masked: account.masked });
    if (granted.grants.length || granted.missing.length) {
      workspace = { ...(workspace ?? { ro: [], rw: [] }),
        ro: [...(workspace?.ro ?? []), ...granted.ro], rw: [...(workspace?.rw ?? []), ...granted.rw],
        grants: granted.grants };
      if (granted.missing.length && input.runId)
        addRunEvent(app, input.runId, "status", { text: "本人授权但这台机器上不存在的目录本轮跳过：" + granted.missing.join("、") });
    }
  }
  if (isolation.box && spec?.cwd && !input.cwd) {
    const target = canonical(cwd);
    if (under(target, isolation.box.data) && !under(target, canonical(space.rootPath ?? spaceDir(app, space.id))))
      throw new Error("档案的工作目录不属于本空间，不能从 omem 数据目录挂回沙箱");
  }
  const accessMode = runAccess(reconciling ? "per-role" : app.config.agents.fullAccess, {
    owner: userId === OWNER && !input.shadow && !input.boardAccess && !input.investigationTools && !input.itemTakeoverRead, guest: guestTurn, box: isolation.box, allowWrites, legacyFull,
  });
  const acpBackend = profile.transport === "acp" || (profile.transport === "doubao-cli" && doubaoFeatures(profile).acp);
  const backendFull = acpBackend && allowWrites && !guestTurn && !input.shadow && app.config.agents.backendFullAccess.includes(sourceOf(profile));
  const memorySpaces = spacesWithCapability(app, userId, "memories.view");
  const guide = spaceGuide(app, space.id).trim();
  // A coding run (a round, its reviews and helpers) also gets what its repositories say about themselves.
  const repos = guest ? [] : workRepos(app, input.runId).filter((id) => id !== space.id).flatMap((id) => findSpace(app, id) ?? []);
  const repoGuides = repos.map((r) => ({ r, text: spaceGuide(app, r.id).trim() })).filter((g) => g.text).map((g) => `## 仓库 ${g.r.name}（${g.r.id}）的说明（SPACE.md）\n\n${g.text}`).join("\n\n");
  // Skills mounted on the space, the business it belongs to and the repositories it works in.
  const parent = space.parentId ? findSpace(app, space.parentId) : null;
  const skillSpaces = [space, ...(parent ? [parent] : []), ...repos].filter(s => (!input.boardAccess && userId === OWNER) || !readable || readable.includes(s.id));
  const mounted = !tools.has("read_skill") ? { text: "", names: [] as string[] } : spaceSkillsText(app, skillSpaces);
  // A built-in role learns like a spec: its own experience and preferences, its regular skills first.
  // The main assistant's own are the ones taught to `assistant` (a nightly review writes them there).
  const told: LessonSet = guest ? { text: "", ids: [] } : input.lessons !== undefined ? { text: input.lessons, recallNote: input.recallNote, ids: input.lessonIds ?? [] } : standingLessons(app, space.id, userId, spec?.name ?? roleName, tools.has("recall"));
  const lessons = [told.text, tools.has("recall") && told.recallNote].filter(Boolean).join("\n\n");
  const profileSkills = input.boardAccess ? spec?.skills ?? role!.skills : undefined;
  // With vectors for every skill, the directory is names only and each message or task brings the
  // descriptions of the skills close to it; a replay arm keeps the directory it is compared on.
  const suggest = tools.has("read_skill") && !input.replay && skillSuggestReady(app);
  const namedSkills = spec ? spec.skills : roleName === "assistant" && !suggest ? undefined : role!.skills;
  // An evaluation arm whose configuration runs without some skills: they are not in its directory either.
  const hideSkills = input.replay?.view.hideSkills;
  const skillsOutside = hideSkills?.length
    ? new Set([...(profileSkills ? skillsOutsideScope(app, profileSkills, readable) : skillsOutsideScope(app, namedSkills, [])), ...hideSkills])
    : profileSkills && skillsOutsideScope(app, profileSkills, readable);
  const skills = !tools.has("read_skill") ? "" : skillIndex(app, namedSkills, mounted.names, skillsOutside, suggest);
  // The person's own skills (personal-skills.ts), in runs for them only: not a guest's turn, a borrowed device, a shadow run or a replay arm.
  const ownSkills = !tools.has("read_skill") || guest || input.boardAccess || input.shadow || input.replay ? "" : personalSkillLines(app, userId);
  // Only what this run can do with them: an assistant run by a rule may consult but not hand work over.
  const agentUse = tools.has("run_agent") ? "可用 run_agent 交给它们" : tools.has("ask_agent") ? "这次运行不能交办，需要它们的专长时用 ask_agent 请教" : "";
  const agents = roleName === "assistant" && !spec && agentUse ? agentIndex(app) : "";
  const routing = !guest && DELEGATING.some((t) => tools.has(t)) ? routingGuide(app, profile) : "";
  // HTTP sessions have no MCP help or shell bridge to discover replacements for tools mentioned in mixed sections.
  const unavailable = access?.mode ? new Set([...toolList().map(t => t.name), "omem_call", "omem_help"].filter(name => !tools.has(name))) : undefined;
  const searchTools = ["search", "scan", "find_symbol"].filter(t => tools.has(t)).join("、");
  const awareness = input.awarenessNote?.(tools.size > 0) ?? "";
  const scene = sceneWords({ chat: false, ...input.scene, awareness: !!(input.scene?.awareness || awareness), situation: input.scene?.situation || awareness.includes("# 正在进行的跟进\n") }, tools);
  const matched: string[] = [];
  const render = (text: string) => toolSections(text, tools, capabilities.localTools, scene, matched, unavailable);
  const instructions = spec?.instructions && render(spec.instructions);
  const body = spec
    ? `# 角色：${spec.description}\n\n${render(spec.prompt)}${instructions ? `\n\n## 工作约定（AGENTS.md）\n\n${instructions}` : ""}`
    : `# 角色：${role!.description}\n\n${render(role!.body)}`;
  const common = commonGuide(tools, capabilities, scene, matched, unavailable) + (access?.mode ? cloudToolGuide(tools, access.mode, (access.level ?? 0) >= 2) : "");
  // Who else is on the network (core/mesh.ts): for the owner's own assistant and profiles that can ask.
  const mesh = userId === OWNER && tools.has("ask_agent") ? meshNote(app) : "";
  // A key's model that reads text only (its listing says so): the agent says it cannot see an image instead of sending one.
  const inputs = profile.keyModels ? keyedModelInfo(profile)?.inputs : undefined;
  const textOnly = !!inputs && !inputs.includes("image") ? "\n- 这次用的模型只读文字、看不了图片：遇到图片（飞书消息里的、附件里的）不要用图片工具打开，直接说明这个模型看不了图，需要的话请对方用文字描述，或换一个能看图的模型再问" : "";
  const unrunnable = capabilities.localTools && !capabilities.protectedCommands ? protectedCommandLabels(app.config.security.protectedCommands) : [];
  // A sandboxed run reaches browsers only through its desktop executor (desktop-executor.ts), which
  // runs the packaged script and puts the request gate in front of the page; the library copy of
  // the script may be an older one, and is not even visible inside the sandbox.
  const browserNote = capabilities.localTools && executorBrowser
    ? "- 开浏览器用 `aad omem-browser open <资料名> [--url 网址]`（还有 close、list，参数同 desktop-control 的 browser.mjs），不要自己起 Chrome\n" +
      (tools.has("borrow_browser_profile") ? "- 要用别人登录过的浏览器资料，先调 omem 工具 borrow_browser_profile 请资料的主人批准，再按它给的名字打开；不要按别人的资料名直接打开，那只会新建一份空资料\n" : "")
    : browserRun && unisolatedMember ? `- 这一轮没进沙箱，omem 不给浏览器和桌面：不要自己起 Chrome 或用别的资料目录。要开网页或操作桌面时，告诉对方这一步请${nameForOthers(app, OWNER)}来做\n` : "";
  const commandNote = (!capabilities.localTools ? (tools.has("run_protected_command") ? cloudCommandsNote(protectedCommandLabels(app.config.security.protectedCommands)) : "")
    : unrunnable.length ? protectedCommandsNote(unrunnable, tools) : commandLoginNote(app, userId)) + browserNote;
  // Role texts call the owner "本人"; other people reading an answer do not know who that is.
  const outward = userId === OWNER && (scene.includes("chat") || scene.includes("front") || ["lark_send", "reply_to_asker"].some(t => tools.has(t))) ? nameForOthers(app, OWNER) : "";
  const environment = `# 环境\n\n${userId !== OWNER ? `- 这次是在为 ${userName(app, userId)} 工作（不是 omem 的主人），只能使用其有权访问的空间；对话里的“本人”指 ${userName(app, userId)}；omem 的主人是 ${nameForOthers(app, OWNER)}，提到时写名字\n` : outward ? `- 说明里的“本人”指 ${outward}。回答和发出去的消息里不写“本人”：对别人称“${outward}”，对 ${outward} 自己称“你”\n` : ""}${commandNote}- 当前空间：${space.id}（${space.name}，${kindLabel(space.kind)}）${textOnly}${!capabilities.localTools ? "" : space.rootPath ? `\n- 工作目录是该空间关联的目录：${space.rootPath}` : `\n- 工作目录是该空间的知识库目录（wiki/ 下是页面 Markdown）`}${guide ? `\n\n## 空间说明（SPACE.md）\n\n${guide}` : ""}${repoGuides ? `\n\n${repoGuides}` : ""}${related.length ? `\n\n## 相关空间\n\n${relatedGuide(related, !!scoped, searchTools)}` : ""}${mesh ? `\n\n## 网络里的其他 omem\n\n${mesh}` : ""}${lessons ? `\n\n## 本人的偏好与以往经验（记忆中保存，按需遵循；与本次要求冲突时以本次为准）\n\n${lessons}` : ""}${mounted.text ? `\n\n## 这个空间和仓库的技能（这里的做法，做对应的事之前先用 read_skill 读全文并照做）\n\n${mounted.text}` : ""}${skills ? `\n\n## 可用技能（做对应的事之前先读全文并照做）\n\n${skills}` : ""}${ownSkills ? `\n\n## ${userId === OWNER ? "本人" : userName(app, userId)}自己的技能（只在为他跑的运行里有；做对应的事之前先用 read_skill 读全文并照做）\n\n${ownSkills}` : ""}${agents ? `\n\n## 已有的 Agent 档案（${agentUse}）\n\n${agents}` : ""}${routing ? `\n\n## 任务选型（交办时用 execution 选择）\n\n${routing}` : ""}`;
  const system = [common, body, environment].join("\n\n---\n\n");
  const commandWork = (): WorkspaceMounts => {
    // The executor shares the run's final mounts: card-approved folders go with it too. A run on a
    // borrowed login replaces this workspace with an empty one below, so those one-offs get none.
    if (isolation.box) {
      const work = isolation.box.plan.work;
      return { ...work, ro: [...work.ro, ...(isolation.box.grantRo ?? [])], rw: [...work.rw, ...(isolation.box.grantRw ?? [])],
        grants: isolation.box.grants };
    }
    const dir = canonical(cwd);
    const shareCwd = ![canonical(app.home), canonical(account!.home), "/tmp", "/"].some(root => under(root, dir));
    const read = guestTurn || !allowWrites || !!input.shadow;
    const work = workspace ?? { ro: read && shareCwd ? [dir] : [], rw: !read && shareCwd ? [dir] : [] };
    return { ...work, rw: [...new Set([...work.rw, ...(input.inbox ? [canonical(input.inbox)] : [])])],
      // Same host-selected paths as this member's Agent environment below. Borrowed one-offs
      // replace the entire workspace, removing these directories and the grants together.
      runDirs: { runDir: input.runId ? join(canonical(app.runsDir), input.runId, "scratch") : undefined,
        artifactDir: input.inbox } };
  };
  const commandSandbox = isolation.box || account ? { profile, own: isolation.box, workspace: commandWork() } : undefined;
  const tmp = commandSandbox && acquireSandboxTmp(app, input.shadow || input.replay ? null : input.runId, userId, guestTurn, input.guestSenderId);
  if (tmp) {
    if (isolation.box) isolation.box.plan.privateTmp = tmp.path;
    else {
      const dir = canonical(cwd);
      workspace = { ...(workspace ?? { ro: [], rw: dir === "/tmp" ? [] : [dir] }), privateTmp: tmp.path };
    }
    // The protected commands omem runs for the agent see this turn's /tmp too (a command started in
    // /tmp/<dir> runs there, and what it writes is there afterwards); the executor keeps its own
    // scratch (TMPDIR) below it, hidden from both.
    commandSandbox!.workspace = { ...commandSandbox!.workspace, privateTmp: tmp.path };
  }
  const gateDir = commandGateDir(app, !!commandSandbox);
  const token = issueToolToken({ browser: input.browser, commandSandbox, commandHomeUser: guestTurn ? null : account?.userId ?? OWNER, browserProfilesRoot, incomingWork: input.scene?.kind === "peer-work" ? { chatPages: new Map() } : undefined, boardAccess: input.boardAccess, profileSkills, runId: input.runId, spaceId: space.id, spaces: readable, writable, sourceSpaces, itemDiscoverySpaces: !spec && roleName === "ingest" ? (input.spaces === undefined ? allowed : scoped) : undefined, tools, actor: "agent", userId, larkChats: lark.chats, larkDraft: !!lark.draft, larkPowers: larkPowers(lark, userId), larkBot: lark.bot, agentProfile: profile.id, model: profile.model, effort: profile.effort, role: spec ? undefined : roleName, spec: spec?.name, ...(input.checkName ? { check: input.checkName } : {}), plugin: spec?.plugin, shadow: input.shadow, view: input.replay?.view });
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
    parts: { common: common.length, role: body.length, environment: environment.length - lessons.length - skills.length - mounted.text.length - ownSkills.length, lessons: lessons.length, lessonCount: lessons ? lessons.split("\n").filter((l) => l.startsWith("- 偏好") || l.startsWith("- 经验")).length : 0, skills: skills.length + mounted.text.length + ownSkills.length },
    token,
    mcp: { url: `${toolBase}/mcp`, baseUrl: toolBase, token, stdio: mcpBridge(), env: {
      ...agentToolEnv(app.home, toolBase, token, gateDir),
      ...(input.replay?.view.tape ? { OMEM_EVAL_REPLAY: "1" } : {}),
      ...(commandSandbox ? { GIT_ASKPASS: join(app.home, "bin", "sandbox", "bin", "git-askpass"), GIT_TERMINAL_PROMPT: "0" } : {}),
      ...(input.inbox ? { OMEM_ARTIFACTS: input.inbox } : {}),
      // A run in someone's own account sandbox sees omem's files only through this folder (sandbox.ts sandboxCommand).
      ...(account && input.runId ? { OMEM_RUN_DIR: join(canonical(app.runsDir), input.runId, "scratch") } : {}),
      ...(browserProfilesRoot ? { OMEM_BROWSER_PROFILES: browserProfilesRoot } : {}),
      ...(profile.peer ? { OMEM_PEER_MEMBER: userId } : {}),
      ...(guest || unisolatedMember || input.boardAccess || input.investigationTools || input.itemTakeoverRead || input.replay ? { OMEM_DESKTOP_TOOLS: "off" } : {}),
    } },
    // Its own MCP servers: the ones written into the profile, and the ones it names from the owner's list
    // (mcp-servers.ts) — those only on the owner's own runs, since they carry the owner's keys.
    extraMcp: (input.boardAccess && profile.peer) || input.noExtraMcp || input.reviewCheck || input.reviewLead || (roleName === "front-desk" || roleName === "tab-organizer" || roleName === "pair-scout" || roleName === "pair-checker") ? {} : extraMcpFor({ ...(guest || userId !== OWNER ? {} : mcpServersFor(app, spec ? spec.mcpServers : (roleOverlay(app, roleName).mcp ?? []))), ...(spec?.mcp ?? {}) }, readOnly),
    allowWrites,
    modes: readOnly ? ["read-only", "default", "plan"] : spec ? (spec.writes ? ["acceptEdits", "default"] : ["read-only", "default", "plan"]) : role!.modes,
    label: spec ? spec.name : roleName,
    lessonIds: told.ids,
    // Guests never see the owner's memories unasked. `agent` names the run in the recall accounting
    // (none for the main assistant); `own` is whose memories it sees besides the shared ones.
    recall: guest ? null : { sourceSpace: input.spaceId, spaces: memorySpaces?.filter(id => !readable || readable.includes(id)) ?? readable, agent: spec?.name ?? (roleName === "assistant" ? null : roleName), own: spec?.name ?? roleName, userId },
    skillSuggest: suggest ? { sourceSpace: input.spaceId, told: [...(namedSkills ?? []), ...mounted.names], outside: skillsOutside } : null,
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
function routingGuide(app: App, profile: AgentProfile) {
  const r = app.config.agents.routing;
  if (!r.automatic) return "";
  const candidates = routingCandidates(app);
  const ai = (c: { profile: string; model?: string; effort?: string }) => [c.profile, c.model, c.effort].filter(Boolean).join(" / ");
  const cloud = choosableProfiles(app).some(p => backendCapabilities(p).where === "cloud");
  // What changes during a session (load, the time) is not written here: these instructions are sent
  // once per session. The time opens every turn; the load comes from list_ai_backends.
  return [
    `你这次用的是 ${ai({ profile: profile.id, model: profile.model, effort: profile.effort })}；交办出去的运行不带 execution 时用对方档案的设置。`,
    ...(r.guidance.trim() ? [`本人的总体偏好：${r.guidance.trim()}`] : []),
    ...(candidates.length ? ["本人列出的候选：", ...candidates.map((c) => `- ${ai(c)}：${candidateWhen(candidates, c)}`)] : []),
    "偏好和候选里写了时段的（峰谷价格、排队高峰、某段时间不用），按每轮消息开头的现在时间对照着选。",
    "交办前用 list_ai_backends 看各模型现在的占用（正在用/上限）和近 7 天的完成、失败：同样合适时选空闲、失败少的，满了的会排队。",
    "它的 quota 是账号的套餐额度（各窗口已用百分比、多久后重置、周额度每天还能用多少）：标了 avoid 的账号快用完了，同样合适时选别的；本人偏好里写了额度条件的，按这些数字对照。",
    ...(one(app.db, "select 1 from replays where verdict in ('win','loss','tie') and axis in ('A1','A2') limit 1") ? ["其中的 replay28d 是夜间复盘的单变量对比（同一题只换模型），样本小，只作参考。"] : []),
    ...(cloud ? ["交给云端后端时把原文材料写进任务。本人确认并启用的后端还能经 HTTP 补查少数只读工具。需要调工具交结果的任务选本地后端。"] : []),
  ].join("\n");
}

/**
 * The role's other backends the owner configured a model for (roleModels), for when its default
 * model is full. CLI fallbacks of an installed ACP agent are left out (same account).
 */
function roleAlternatives(app: App, role: RoleName, base: AgentProfile): AgentProfile[] {
  const own = app.config.agents.roleModels[role] ?? {};
  return choosableProfiles(app).filter((p) => p.id !== base.id && own[p.id]).map((p) => resolveRoleProfile(app, p, role));
}
export function distinctProfiles(list: AgentProfile[]) {
  return list.filter((p, i) => list.findIndex((q) => q.id === p.id && q.model === p.model && q.effort === p.effort) === i);
}

/**
 * The backend itself broke down (its process died, the connection dropped, it went silent past the
 * idle watchdog, the command is missing): another backend should take over, and this one is set
 * aside for a while (capacity.ts markDown).
 */
export function isBackendDown(e: unknown): boolean {
  return e instanceof NetworkUnavailableError || e instanceof PluginBackendUnavailable || breakdownKind(e) !== null;
}

/**
 * The provider's side broke off the model's answer (the stream was cut, came back empty, was reset)
 * or failed a step of its own on the way (TraeX could not upload an image a tool read, and says to
 * retry): the backend process is fine and another try, or another backend, usually works.
 */
export function isTransientUpstream(e: unknown): boolean {
  return e instanceof Error && /stream disconnected|image upload failed|failed to resolve image resource|Client network socket disconnected before secure TLS connection was established|empty (llm )?(response|stream)|llm response empty|RST_STREAM|stream (was )?(terminated|closed|reset)|upstream (error|connect|request timeout|timed out)|bad gateway|service unavailable|gateway time-?out|\b50[234] (bad gateway|service|gateway)|ECONNREFUSED|ETIMEDOUT|unexpected EOF/i.test(e.message);
}

/** How a backend broke down: its process or connection (`crash`), or the upstream model stream (`transient`); null when it did not. */
export function breakdownKind(e: unknown): "crash" | "transient" | null {
  if (!(e instanceof Error)) return null;
  if (isAgentRunError(e) && e.kind === "idle") return "crash";
  if (isTransientUpstream(e)) return "transient";
  return /进程退出|进程已结束|connection closed|EPIPE|ECONNRESET|socket hang up|没有任何活动|长时间没有活动|退出码|找不到命令|spawn .*ENOENT/i.test(e.message) ? "crash" : null;
}

/**
 * Set a backend (or its model) aside after a failure that says it is not usable now — a crash, a
 * queue past the owner's limit, upstream errors in a row (capacity.ts noteFailure) — so the runs
 * after this one go elsewhere first instead of each meeting the same failure.
 */
export function noteBreakdown(app: App, p: AgentProfile, e: unknown, emit: (e: AgentEvent) => void) {
  const kind = breakdownKind(e) ?? (isAgentRunError(e) && e.kind === "queue" ? "queue" : null);
  if (!kind) return;
  // Silent inside one tool call (acp.ts `inTool`): that command, or an approval the agent waits on by
  // itself, not the backend; another backend takes the run, but the others keep this one.
  if (isAgentRunError(e) && e.kind === "idle" && (e as { inTool?: string }).inTool) {
    emit({ type: "status", text: "这次是卡在一个工具调用上，不算后端故障，其他运行照常用它" });
    return;
  }
  const failedProfile = kind === "queue" && isAgentRunError(e) && e.model ? { ...p, model: e.model } : p;
  const said = noteFailure(app, failedProfile, kind, (e as Error).message);
  if (said) emit({ type: "status", text: said });
}

/** Whether the run said it has nothing more to say (stay_quiet): set in its output by the tool. */
export function quietSet(app: App, runId: string | null) {
  return !!runId && !!one<{ q: string | null }>(app.db, "select json_extract(output, '$.stayQuiet') q from runs where id = ?", runId)?.q;
}

/**
 * The attempt ended its work with stay_quiet (nothing to post) and the backend failed only while
 * closing the turn — some providers answer an empty final message with an error ("empty stream")
 * after waiting minutes. Nothing is lost: the run is done, not failed, and no other backend redoes it.
 */
export function quietAfterAll(app: App, runId: string | null, quietBefore: boolean, e: unknown) {
  return !quietBefore && e instanceof Error && e.message !== "CANCELLED" && quietSet(app, runId);
}

/**
 * Where a run may go when the AI it started on cannot finish: the run's own AI when another was
 * chosen for it, the role's other configured backends, the fallbacks, then the owner's routing
 * candidates. Duplicates and options left out (limit 0, quota spent) are dropped.
 */
/** `declared`: the class of this turn when the kind does not say it (an unattended turn of a 关注, sessions.ts); a profile's own class stays. */
export function actorScope(app: App, actor: Actor, kind?: string, declared?: RunClass) {
  if ("spec" in actor) return policyScope(app, kind ?? "agent", undefined, declared && !actor.spec.class ? { ...actor.spec, class: declared } : actor.spec);
  return policyScope(app, kind, actor.role, declared ? { class: declared } : undefined);
}

export function failoverProfiles(app: App, actor: Actor, first: AgentProfile, own?: AgentProfile, userId?: string, scope: PolicyScope | null = actorScope(app, actor) ?? null): AgentProfile[] {
  const role = "spec" in actor ? "assistant" : (actor as { role: RoleName }).role;
  const list = [first, ...(own ? [own] : []), ...("spec" in actor ? [] : roleGroupProfiles(app, role, userId)), ...roleAlternatives(app, role, first), ...fallbackProfiles(app, actor, first.id, undefined, userId, null).slice(1), ...candidateProfiles(app, undefined, userId).map(({ when: _, ...p }) => p as AgentProfile)];
  return scopedProfiles(app, scope ?? undefined, distinctProfiles(list).filter((p, i) => i === 0 || userId || !excluded(app, p)), false, userId);
}

/** Whether a failure is worth retrying on a fallback backend/model. */
export function isRetryableAgentError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (isAgentRunError(e)) return e.kind === "queue" || e.kind === "unavailable" || e.kind === "rate-limit" || e.kind === "quota" || e.kind === "refused" || e.queued === true;
  return isQuotaMessage(e.message) || /rate.?limit|too many requests|429|capacity|overloaded|busy|try again later|resource.*(exhaust|unavailable)|排队/i.test(e.message);
}

/**
 * The account's usage quota is spent: leave its backends out until the reset time the provider
 * gave, so this run's fallback and later runs skip it instead of failing one by one.
 */
export function noteQuota(app: App, profile: AgentProfile, e: unknown, emit: (e: AgentEvent) => void) {
  if (!(e instanceof Error) || !(isAgentRunError(e) ? e.kind === "quota" : isQuotaMessage(e.message))) return false;
  // A user's own account is set aside for that user's runs only (capacity.ts keeps it apart from the owner's).
  // An API key's relay says when (core/ai-relay.ts `relayFailure`), and that the whole key is spent.
  const known = (e as { resetAt?: Date }).resetAt;
  const until = known ? markOutOfQuota(app, profile, e.message, new Date(), known, false) : markOutOfQuota(app, profile, e.message);
  const one = !known && !!profile.model && isModelQuotaMessage(e.message, profile.model);
  emit({ type: "status", text: `${accountOf(profile) ? "你自己的 " : ""}${profile.name ?? profile.id}${accountOf(profile) ? " 账号" : ""}${one ? ` 的模型 ${modelDisplayName(profile.model)}` : ""} 的额度用完了，${until.toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 前自动改用${one ? "其他模型和后端" : "其他后端"}` });
  return true;
}

/** Build the ordered profile list for one role run: primary then configured fallbacks. */
export function fallbackProfiles(
  app: App,
  actor: Actor,
  baseId: string,
  thread?: { model?: string | null; effort?: string | null },
  userId?: string,
  scope: PolicyScope | null = actorScope(app, actor) ?? null,
): AgentProfile[] {
  const specs = allProfiles(app.config);
  const roleName = "spec" in actor ? null : (actor as { role: RoleName }).role;
  const make = (id: string, modelOverride?: string, effortOverride?: string): AgentProfile | null => {
    const p = specs.find((x) => x.id === id) ?? referencedPluginProfiles(new Set([id]))[0];
    if (!p) return null;
    // Role defaults first; explicit step overrides win over them.
    let out = roleName ? resolveRoleProfile(app, p, roleName) : p;
    out = { ...out, model: modelOverride ?? out.model, effort: effortOverride ?? out.effort };
    if (thread?.model !== undefined || thread?.effort !== undefined)
      out = { ...out, model: thread.model ?? out.model, effort: thread.effort ?? out.effort };
    return out;
  };
  const chain: AgentProfile[] = [];
  const primary = make(baseId);
  if (primary) chain.push(primary);
  for (const f of app.config.agents.fallback ?? []) {
    if (f.profile === baseId && f.model === undefined && f.effort === undefined) continue;
    const p = make(f.profile, f.model, f.effort);
    if (p && (userId || !excluded(app, p)) && !chain.some((x) => x.id === p.id && x.model === p.model && x.effort === p.effort)) chain.push(p);
  }
  return scopedProfiles(app, scope ?? undefined, chain, false, userId);
}

/** Run a role-defined agent turn with omem tools attached. */
/**
 * A model swapped in for one run (generate_wiki's execution, switch_run_ai), kept as the run's
 * input.ai. Coding and review runs choose per role (coder / reviewer) instead.
 */
/**
 * The tools a run must end up holding: the hand-in tools among those selected for it. A run narrowed to
 * `investigationTools` or to a replay's tools has the others taken away on purpose, so they are not asked of it:
 * a role that declares a hand-in tool for its usual work (the Wiki writer's `settle_wiki_question`) would
 * otherwise fail every narrowed run with "缺少必需工具".
 */
export function handInTools(input: Pick<RoleRunInput, "reviewLead" | "reviewCheck" | "replay" | "investigationTools">, selected: readonly string[]): string[] {
  if (input.reviewLead) return ["rule_review"];
  if (input.reviewCheck) return ["submit_review"];
  return [...new Set(selected.filter(t => ROLE_TOOLS.includes(t)
    && (!input.replay || input.replay.tools.includes(t))
    && (!input.investigationTools || input.investigationTools.includes(t))))];
}

export async function runRole(app: App, input: RoleRunInput & { spec?: AgentSpec; userId?: string }): Promise<AgentResult & { profileId: string; ai: { profile: string; model?: string; effort?: string } }> {
  if (!input.stageKey || !input.runId) return runRoleOnce(app, input);
  const { stageResult } = await import("./stage-results.ts");
  return stageResult({ app, run: getRun(app, input.runId), signal: input.signal ?? new AbortController().signal,
    event: (type, data) => input.onEvent ? input.onEvent({ ...data as AgentEvent, type } as AgentEvent) : addRunEvent(app, input.runId!, type, data),
  }, input.stageKey, input.spec?.name ?? input.role, () => runRoleOnce(app, { ...input, hostSlot: input.hostSlot ?? input.stageKey }));
}

async function runRoleOnce(app: App, input: RoleRunInput & { spec?: AgentSpec; userId?: string }): Promise<AgentResult & { profileId: string; ai: { profile: string; model?: string; effort?: string } }> {
  input = { ...input, userId: input.userId ?? runUser(app, input.runId) };
  await refreshForRun(app);
  const row = input.runId ? one<{ kind: RunKind; input: string; parent_id: string | null }>(app.db, "select kind, input, parent_id from runs where id = ?", input.runId) : undefined;
  const runKind = row?.kind;
  const needsHost = !!(input.requiresLocal || input.cwd || input.spec?.cwd || input.spec?.writes || input.worktrees ||
    input.worktreeAccess || input.reviewCheck || input.reviewLead || input.preCheck || input.role === "coder" ||
    runKind === "code" || runKind === "review" || runKind === "study-trial" || runKind === "peer-trial");
  const actor: Actor = input.spec ? { spec: input.spec } : { role: input.role };
  const hostSlot = input.runId && !input.shadow && !input.replay ? { runId: input.runId, slot: input.hostSlot ?? input.checkName ?? input.spec?.name ?? input.role } : undefined;
  if (hostSlot) {
    const { pendingCloudTurn } = await import("./dispatch.ts");
    const cloud = pendingCloudTurn(app, hostSlot.runId, hostSlot.slot);
    const cloudProfile = cloud && allProfiles(app.config).find(p => p.id === cloud.profileId);
    if (cloud && cloudProfile) {
      takeRestart(app, hostSlot.runId);
      const profile = { ...cloudProfile, model: cloud.model, effort: cloud.effort };
      // Only a turn that saved its tool grant needs the host bridge restored. Older replies
      // keep reading by their saved IDs, even if cloud tools were enabled after they started.
      const saved = getRun(app, hostSlot.runId).output.cloudGrants as Record<string, string> | undefined;
      const prep = saved?.[hostSlot.slot] ? prepareRun(app, { ...input, actor, profile }) : undefined;
      try {
        if (prep?.capabilities.omemAccess === "none") throw new HttpError(403, "恢复云端轮次的工具权限已结束");
        const result = await runBackend(app, prep?.profile ?? profile, { cwd: prep?.cwd ?? input.cwd ?? app.home, runId: input.runId, hostSlot: hostSlot.slot, prompt: "", mcp: prep?.mcp,
          capabilities: prep?.capabilities ?? backendCapabilities(profile),
          signal: input.signal, persistSession: input.persistSession, codeReview: !!(input.reviewCheck || input.reviewLead || input.preCheck) }, input.onEvent ?? (() => {}));
        return { ...result, profileId: cloud.profileId, ai: { profile: cloud.profileId, model: cloud.model, effort: cloud.effort } };
      } finally { if (prep) revokeToolToken(prep.mcp.token); }
    }
    const { heldHost, claimHost } = await import("./hosted.ts");
    const held = heldHost(app, hostSlot);
    const profile = held && allProfiles(app.config).find(p => p.id === held.profile_id);
    if (held && profile) {
      const ai = held.ai ? JSON.parse(held.ai) as { model: string | null; effort: string | null } : { model: profile.model, effort: profile.effort };
      const prep = prepareRun(app, { ...input, actor, profile: { ...profile, model: ai.model ?? undefined, effort: ai.effort ?? undefined } });
      const attached = await claimHost(app, hostSlot, held.profile_id, prep.cwd, prep.mcp.token);
      if (attached) {
        takeRestart(app, hostSlot.runId);
        const { openAcp } = await import("./acp.ts");
        try {
          const handle = await openAcp(prep.profile, {
            app, host: hostSlot, attached, cwd: prep.cwd, mcp: prep.mcp, workspace: prep.workspace,
            ownSandbox: prep.isolation.box, signal: input.signal,
          }, input.onEvent ?? (() => {}));
          try {
            const result = await handle.prompt("", input.onEvent ?? (() => {}), input.signal);
            return { ...result, profileId: profile.id, ai: { profile: profile.id, model: ai.model ?? undefined, effort: ai.effort ?? undefined } };
          } finally { handle.close(); }
        } finally { revokeToolToken(prep.token); }
      }
      revokeToolToken(prep.token);
    }
  }
  const scope = actorScope(app, actor, input.reviewCheck || input.reviewLead ? "review" : runKind);
  const runInput = json<{ ai?: Execution; turnContext?: unknown; conversationId?: string; threadId?: string; accountUses?: unknown; ownAccountOnly?: boolean; protectedCommandWrite?: boolean }>(row?.input ?? "{}", {});
  const ownAI = input.ownAI || runKind === "code" || runKind === "review";
  const member = input.role !== "guest" && input.role !== "gatekeeper" && !input.borrow && !input.shadow && !input.replay && isAiMember(app, input.userId!) ? input.userId : undefined;
  // Routine work on a member's line (items/member-routine.ts): only the account sources the owner allows for them, in order.
  const uses = member ? routineUses(runInput) : null;
  const login = aiLoginWait(app, input.runId);
  if (login && (!member || login.userId !== member)) throw new Error("等待登录的成员已不可用");
  const personal = member && !ownAI && !input.borrow && !input.resumeSessionId && !input.profileId && !input.model && !input.effort ? memberAi(app, member) : {};
  const specified = !!(personal.profile || personal.model || personal.effort);
  const requested = input.execution ?? (ownAI ? undefined : runInput.ai);
  const coding = input.codingRecovery;
  let execution: Execution | undefined;
  try {
    execution = input.borrow || login || (specified && requested?.source === "auto") ? undefined : validateExecution(app, requested, input.userId, !!coding, scope ?? null);
  } catch (e) {
    // Coding named for a group none of whose members can run, at least one of them for a spent quota: a
    // stop on that quota like any other (code-stops.ts), with when the first of them is due back.
    const back = coding && requested && e instanceof HttpError ? groupProfiles(app, requested.profile).map(p => outOfQuotaUntil(app, p)).filter((t): t is string => !!t).sort()[0] : undefined;
    if (back) throw new (await import("./code-recovery.ts")).CodingStopped((e as Error).message, e, back);
    throw e;
  }
  input = { ...input, ...executionArgs(execution) };
  if (login) input = { ...input, profileId: login.pick.profile, model: login.pick.model, effort: login.pick.effort, resumeSessionId: undefined };
  else if (!execution && specified) input = { ...input, profileId: personal.profile, model: personal.model, effort: personal.effort };
  const tiers = ["cheap", "standard", "strong"] as const;
  // Capability comes from every configured member, regardless of its current availability.
  const tierMembers = coding ? tiers.map(tier => groupProfiles(app, tier).filter(p => !policyReason(scope, p))) : [];
  const recovery = coding ? await import("./code-recovery.ts") : null;
  const asked = coding ? resolveRunProfile(app, { ...input, actor }) : undefined;
  const meetsFloor = recovery && asked ? recovery.codingCandidateFloor(asked, tierMembers) : (_profile: AgentProfile) => true;
  const tierProfiles = coding ? tiers.map(tier => {
    const pick = groupPick(app, tier, scope, false, meetsFloor);
    if (!pick) return undefined;
    try { return resolveRunProfile(app, { actor, profileId: pick.profile, model: pick.model, effort: pick.effort }); }
    catch { return undefined; }
  }) : [];
  if (coding?.resumeAI && input.resumeSessionId) {
    const { profile, model, effort } = coding.resumeAI;
    const resumed = { profileId: profile, model, effort };
    let usable = false;
    // A weaker model that took over for a spent quota (`quotaSwitch`, below) keeps its session while the quota is still out.
    const spent = !!asked && outOfQuotaUntil(app, accountFor(app, input.userId, asked)) !== null;
    // The AI the owner named for the coding takes the round back once it can: a backend that took over while it was
    // busy keeps its session only while the named one's quota is still out, even when it serves the same model.
    const named = execution?.source === "user" ? execution.profile : undefined;
    const elsewhere = !!named && profile !== named && !groupProfiles(app, named).some(p => p.id === profile);
    try { usable = (!elsewhere || spent) && (meetsFloor(resolveRunProfile(app, { actor, ...resumed })) || (!!coding.quotaSwitch && spent)); } catch { /* The saved backend was removed. */ }
    if (!usable && elsewhere) {
      const back = { type: "status" as const, text: `上一轮的会话在 ${aiLabel({ profile, model, effort })} 上（当时 ${aiLabel(execution!)} 没空），这一轮回到本人指定的 AI，开新会话从工作分支接着做` };
      if (input.onEvent) input.onEvent(back); else if (input.runId) addRunEvent(app, input.runId, "status", back);
    }
    input = usable ? { ...input, ...resumed } : { ...input, resumeSessionId: undefined };
  }
  const declared = input.spec ? (input.spec.tools.length ? expandTools(input.spec.tools) : DEFAULT_SPEC_TOOLS) : loadRole(input.role, app).tools;
  const selectedTools = [...declared.filter(t => !input.denyTools?.includes(t)), ...(input.addTools ?? [])];
  const required = input.requiredTools ?? handInTools(input, selectedTools);
  const textAnswer = (input.role === "assistant" || input.role === "guest") && !input.choose && !input.spec;
  const needsAccess = required.length > 0 || (input.requiredTools === undefined && declared.length > 0 && !textAnswer);
  const requirement = required.length ? required.join("、") : "omem 工具";
  // A cloud backend reaches omem's tools over HTTP (cloud-tools.ts) when its probe is confirmed: enough when
  // every tool this run must hand its result in with is among the tools the owner lets a cloud backend call.
  const overHttp = (profile: AgentProfile) => required.length > 0 && !!input.runId && backendCapabilities(profile).where === "cloud"
    && !!cloudAccess(app, profile, undefined, input.userId ?? OWNER).mode && required.every(t => app.config.agents.cloudTools.tools.some(name => name === t));
  const commandWrite = !!input.protectedCommandWrite || runInput.protectedCommandWrite === true || (!!prefersProtectedCommands(app, { classId: scope?.classId, parentRunId: row?.parent_id }) &&
    (input.spec ? input.spec.writes : loadRole(input.role, app).writes));
  const repositoryCount = input.worktrees?.length ?? workRepos(app, input.runId).length;
  const cloudTrees = input.runId && ["coding", "review"].includes(scope?.classId ?? "") ? await runGitWorktrees(app, input.runId) : [];
  const eligibility = (profile: AgentProfile) => backendEligibilityReason(app, profile, { userId: input.userId, classId: scope?.classId, cloud: input.spec?.cloud, guest: input.guestTurn || input.role === "guest" || input.role === "gatekeeper", repositoryCount, protectedCommandWrite: commandWrite, protectedCommands: prefersProtectedCommands(app, { classId: scope?.classId, parentRunId: row?.parent_id }) });
  const cloudWorkspace = (profile: AgentProfile) => !input.requiresLocal && cloudTrees.length === 1 && profile.transport === "doubao" &&
    ["coding", "review"].includes(scope?.classId ?? "") && cloudAccess(app, profile, undefined, input.userId ?? OWNER).level === 3 && app.config.agents.cloudTools.git;
  const workspaceBackend = (profile: AgentProfile) => hasHostTools(profile) || cloudWorkspace(profile);
  const supports = (profile: AgentProfile) => !eligibility(profile) && (!needsHost || workspaceBackend(profile))
    && (!needsAccess || ["mcp", "shell-bridge", "cloud-cli"].includes(backendCapabilities(profile, app, input.userId ?? OWNER).omemAccess) || overHttp(profile));
  const told = input.role === "front-desk" ? { text: "", ids: [] } as LessonSet : await lessonsOfTask(app, input);
  const lessons = told.text;
  // Nothing pins the AI (no execution, no caller's pick, not a session being continued, not a coding
  // or review run): choose among the owner's candidates (choose-ai.ts). The run's own AI then follows
  // the chosen one as a failover.
  let own: AgentProfile | undefined;
  let chosen: ChooseResult | null = null;
  // Checks, replays and comparisons run on what their caller set and are not choices of their own.
  const codeReview = !!(input.reviewCheck || input.reviewLead || input.preCheck);
  const internal = !scope || !!(input.borrow || input.shadow || input.replay || input.reviewCheck || input.reviewLead || input.checkName || input.ownAI);
  const scene = input.choose ?? "tasks";
  // Whether the AI was named before choosing (chooseAI writes its pick into input): space-payer.ts lets the owner's account take such work.
  const namedBeforeChoice = !!execution || !!input.profileId || !!input.model || !!input.spec?.agent || !!input.spec?.model;
  const useMemberOrder = !!member && app.config.agents.members.order.length > 0 && !ownAI && !internal &&
    !login && !execution && !specified && scope?.classId !== "coding" && scope?.classId !== "review" && !input.profileId && !input.model && !input.effort && !input.resumeSessionId &&
    !input.spec?.agent && !input.spec?.model && !input.spec?.effort && !uses;
  const memberOrder = useMemberOrder ? memberRunOrder(app, scope, p => supports(p) && meetsFloor(p)) : undefined;
  // A routine run reads the owner's member AI order source by source (member-run-ai.ts routineMemberAccount).
  const routineOrder = uses && app.config.agents.members.order.length ? memberRunOrder(app, scope, p => supports(p) && meetsFloor(p)) : undefined;
  // Watching and the like check live state with the protected commands (capabilities.ts): unless the
  // AI was named for this run, the backends that can run them go first and the others after them.
  const needsCommands = !internal && prefersProtectedCommands(app, { classId: scope?.classId, parentRunId: row?.parent_id });
  const steerCommands = needsCommands && !login && !execution && !specified && !memberOrder && !input.resumeSessionId && !input.profileId && !input.model && !input.effort;
  const say = (text: string) => {
    const event = { type: "status" as const, text };
    if (input.onEvent) input.onEvent(event);
    else if (input.runId) addRunEvent(app, input.runId, "status", event);
  };
  let choiceRecorded: ChoiceRecord | undefined;
  const recordChoice = (choice: ChoiceRecord) => { choiceRecorded = choice; };
  const emitChoice = (choice: ChoiceRecord) => {
    const event = choiceEvent(choice);
    if (input.onEvent) input.onEvent(event);
    else if (input.runId) addRunEvent(app, input.runId, "status", event);
  };
  const notChosen = (reason: string) => {
    const current = resolveRunProfile(app, { actor, profileId: input.profileId, model: input.model, effort: input.effort });
    recordChoice({ scene, outcome: "skipped", current: aiLabel({ profile: current.id, model: current.model, effort: current.effort }), reason });
  };
  if (internal) {
    // nothing to record
  } else if (login) notChosen("继续等待登录前的 AI 选择");
  else if (execution) notChosen(`${execution.source === "flow" ? "流程指定了" : execution.source === "user" ? member ? "成员指定了" : "本人指定了" : "助手交办时选了"} ${aiLabel(execution)}（${execution.reason}）`);
  else if (specified) notChosen("成员指定了个人默认 AI");
  else if (memberOrder) notChosen("按成员 AI 顺序选择");
  else if (scope?.classId === "coding" || scope?.classId === "review") notChosen("编码和评审按各自角色的设置，不在运行前自动选");
  else if (input.resumeSessionId) notChosen("接着之前的 Agent 会话，沿用它的 AI");
  else if (input.profileId || input.model || input.effort) notChosen("发起这次运行时已经定了 AI");
  else {
    const current = resolveRunProfile(app, { actor, userId: input.userId });
    chosen = await chooseAI(app, { scene, scope, runId: input.runId ?? undefined, accepts: supports, task: input.task, who: input.spec?.name ?? input.role, current, userId: input.userId, signal: input.signal, onStatus: say, onRecord: recordChoice, protectedCommands: steerCommands, protectedCommandWrite: commandWrite });
    const pick = chosen?.pick;
    if (pick) {
      own = current;
      input = { ...input, profileId: pick.profile, model: pick.model, effort: pick.effort };
    }
  }
  const borrowed = input.borrow;
  if (!borrowed) {
    const current = resolveRunProfile(app, { ...input, actor });
    await refreshLoads(app, failoverProfiles(app, actor, current, own, member, scope ?? null)
      .filter(p => backendAvailable(p, app.home, app, input.userId)).map(p => accountFor(app, input.userId, p)));
  }
  const raw = member && !input.selectedProfile ? resolveRunProfile(app, { ...input, actor }) : undefined;
  const supervising = input.role === "supervisor";
  const memberOptions = { userId: input.userId!, runId: input.runId, threadId: runInput.conversationId ?? runInput.threadId, pinned: specified || execution?.source === "user" || supervising, uses, waitForLogin: supervising, signal: input.signal, order: memberOrder ?? routineOrder, quiet: !!runKind && QUIET_MEMBER_KINDS.has(runKind) };
  const primary = input.selectedProfile ?? (borrowed ? peerProfile({
    id: `peer:${borrowed.device}:${borrowed.backend}`, peer: { id: borrowed.device, agent: borrowed.backend },
    transport: "acp", command: "omem", args: [], env: { OMEM_HOME: app.home }, idleTimeoutMs: 600000,
    model: input.execution?.model, effort: input.execution?.effort,
  }) : member && raw && !eligibility(raw) ? await selectMemberRunAccount(app, raw, { ...memberOptions, alternatives: supervising ? [] : failoverProfiles(app, actor, raw, own, member, scope ?? null).filter(p => p !== raw).filter(p => supports(p) && meetsFloor(p)) })
    : accountProfile(app, { ...input, actor }));
  const { artifactInbox, collectInbox, takenText } = await import("./artifacts.ts");
  const inbox = input.artifacts && input.runId && !input.shadow ? artifactInbox(app, input.runId) : undefined;
  let reviewTrees: WorktreeRef[] | undefined;
  if (!input.worktrees && input.runId && (input.reviewCheck || input.reviewLead)) {
    const { workRootOf } = await import("./code-tasks.ts");
    const { worktreesOf } = await import("./code.ts");
    reviewTrees = worktreesOf(app, workRootOf(app, input.runId));
  }
  const { awarenessNote } = await import("./awareness.ts");
  const prepare = (profile: AgentProfile) => prepareRun(app, {
    ...input, actor, profile, reviewTrees, inbox, lessons, lessonIds: told.ids, recallNote: told.recallNote,
    scene: input.scene ?? { kind: runKind, chat: !internal && (runKind === "ask" || runKind === "guest" || runKind === "lark-command"), awareness: !internal && !!runInput.turnContext, data: runKind !== "guest" && dataActive(app, [input.spaceId, ...(input.spaces ?? []), ...(input.alsoRead ?? [])]) },
    awarenessNote: internal ? undefined : withTools => awarenessNote(app, input.runId, withTools),
  });
  if (execution && primary.id === execution.profile) validateExecution(app, { ...execution, model: primary.model, effort: primary.effort }, input.userId, !!coding, scope ?? null);
  // A run (a role's or an Agent 档案's) may move to its other configured backends when its model is
  // full, and to the fallbacks when the backend is busy, out of quota, or breaks down (failoverProfiles).
  // An AI the owner or the assistant named for this run is used first and alone while it can take the
  // run (a full model waits for it, a nearly spent account is still used); only when it cannot —
  // busy, out of quota, broke down — does the run move on, unless the owner set `pinnedFallback: never`.

  // The order to move on in: the chooser's ranking by the owner's routing notes when it ran, then the
  // static order (the role's other backends, the fallbacks, the candidates) for whatever it did not rank.
  const single = !eligibility(primary) && (supervising || !!input.boardAccess || !!input.shadow || !!input.fixedAI || execution?.source === "flow" || ((execution || specified || login) && app.config.agents.routing.pinnedFallback === "never"));
  if (eligibility(primary)) say(`跳过后端 ${primary.id}：${eligibility(primary)}`);
  const fallbacks = memberOrder ? memberOrderCandidates(app, member!, memberOrder) : single ? [] : [...(routineOrder ?? []).map(i => i.profile), ...failoverProfiles(app, actor, primary, own, member, scope ?? null), ...tierProfiles.filter((p): p is AgentProfile => !!p && backendAvailable(p, app.home))];
  const list = distinctProfiles([primary, ...(single ? [] : chosen?.order ?? []), ...fallbacks]);
  const hostable = needsHost && !single ? list.filter(workspaceBackend) : list;
  const allowed = memberOrder ? hostable : supervising ? hostable.filter(p => !policyReason(scope, p)) : scopedProfiles(app, scope, hostable, !single);
  const options = input.selectedProfile ? allowed.filter(p => p.id === primary.id && p.model === primary.model && p.effort === primary.effort) : chosen && !single ? distinctProfiles([...list.filter(p => !policyReason(scope, p)), ...allowed]) : allowed;
  // An explicit choice (including the chooser's first group) leads the allowed alternatives.
  const primaryIndex = options.findIndex(p => p.id === primary.id && p.model === primary.model && p.effort === primary.effort);
  if (primaryIndex >= 0 && (single || execution || chosen || specified || memberOrder)) options.unshift(...options.splice(primaryIndex, 1));
  if (single) options.splice(1);
  // Coding with `quotaSwitch` (the owner's setting for a spent quota): what the floor leaves out is kept
  // aside for when spent quotas or full queues leave nothing of the coder's tier (takeSpare below).
  let spare: AgentProfile[] = [];
  /** Backends this run may use that are set aside for a spent quota now: when the first is due back is how long a stopped round waits. */
  const spentUntil: string[] = [];
  const candidates = options.flatMap(p => {
    if (p === primary) return [p];
    const low = !meetsFloor(p);
    if (low && !coding?.quotaSwitch) return [];
    const plan = member ? uses ? routinePlan(app, member, p, uses) : memberAccountPlan(app, member, p) : null;
    const ready = plan ? (plan.kind === "ready" ? plan.profile : null) : accountBlocked(app, input.userId ?? OWNER, p) ? null : accountFor(app, input.userId, p);
    if (!ready) return [];
    if (excluded(app, ready)) {
      const until = coding ? outOfQuotaUntil(app, ready) : null;
      if (until) spentUntil.push(until);
      return [];
    }
    if (!low) return [ready];
    spare.push(ready);
    return [];
  });
  // A space kept on this machine only is never handed to an AI borrowed from someone else's server (core/mesh.ts):
  // such backends are passed over; when the run starts on one, it says so instead.
  // Routine work on a member's line (items/member-routine.ts): only the account sources the owner allows for
  // them, the earlier ones first (the run's first pick stays first); nothing else, whatever the run's own AI is.
  if (member && uses) {
    const rank = (p: AgentProfile) => { const use = memberAccountUseOf(app, member, p); return use ? uses.indexOf(use) : -1; };
    for (let k = candidates.length - 1; k >= 0; k--) if (rank(candidates[k]) < 0) candidates.splice(k, 1);
    const first = candidates[0] === primary ? candidates.splice(0, 1) : [];
    candidates.sort((a, b) => rank(a) - rank(b));
    candidates.unshift(...first);
    spare = spare.filter(p => rank(p) >= 0);
    if (!candidates.length) throw new Error(`这是成员的例行推进，只用本人给的账号来源（${uses.map(u => ACCOUNT_USE_LABEL[u]).join(" → ")}）：都用不了`);
  }
  // Background work in a member's personal space runs on their own AI account first; the owner's only when
  // this run's AI was named or the owner's quota is plentiful (space-payer.ts). Reads beyond their spaces: never.
  const payer = !member && runKind && !borrowed && !input.shadow && !input.replay && !input.selectedProfile
    ? spaceWorkPayer(app, { kind: runKind, userId: input.userId, spaceId: input.spaceId }, readableSpaces(app, input)) : null;
  if (payer) {
    const role = input.spec ? undefined : input.role;
    const named = namedBeforeChoice ||
      (!!role && (!!app.config.agents.roleGroups[role] || !!app.config.agents.roles[role] || !!app.config.agents.roleModels[role]));
    const { list, note, skipped } = payerCandidates(app, payer, candidates, named);
    if (!list.length) throw new Error(`这是 ${payer.name} 空间里的后台任务，先用他自己的 AI 账号：他没有能用的，本人的也不在可用条件里（${skipped.join("；") || "没有候选"}）`);
    candidates.splice(0, candidates.length, ...list);
    say([note, skipped.length ? `不用本人的：${skipped.join("、")}` : ""].filter(Boolean).join("；"));
  }
  if (candidates.length && localOnly(app, input.spaceId)) {
    if (lentByOthers(app, candidates[0])) throw new HttpError(400, `这个空间设了“仅本机”，不能用别人的 omem 借出的 AI（${candidates[0].id}）：给这次运行或这个角色换一个本机的后端`);
    for (let k = candidates.length - 1; k > 0; k--) if (lentByOthers(app, candidates[k])) candidates.splice(k, 1);
    spare = spare.filter(p => !lentByOthers(app, p));
  }
  const chain = candidates.filter(p => {
    if (codeReview && !reviewProfileAllowed(p, app.config.review.excludedModels)) {
      say(`按编码评审的模型限制跳过 ${p.id} · ${p.model || "默认模型"}`);
      return false;
    }
    if (supports(p)) return true;
    say(eligibility(p) ? `跳过后端 ${p.id}：${eligibility(p)}` : needsHost && !workspaceBackend(p) ? `跳过后端 ${p.id}：本次运行需要本机工作区或本机命令`
      : `跳过后端 ${p.id}：本次运行需要 ${requirement}，该后端没有 omem 工具通道`);
    return false;
  });
  if (steerCommands && !single) chain.splice(0, chain.length, ...protectedFirst(chain, app, input.userId ?? OWNER, !commandWrite));
  // The strongest tier first among what is kept aside (the order they came in within a tier; in no tier, last).
  spare = spare.filter(supports);
  if (recovery) spare.sort((a, b) => recovery.codingTierRank(b, tierMembers) - recovery.codingTierRank(a, tierMembers));
  const keptAside = [...spare];
  // The long task owns the queue deadline and reports timeouts in its work topic.
  if (supervising && !chain.length) throw agentRunError("指定的 AI 无法接手本轮，所需工具：" + requirement, "queue");
  if (!supervising && scope?.strict && (!chain.length || chain.every(p => !backendAvailable(p, app.home) || excluded(app, p) || !!downReason(app, p) || !hasRoom(app, p)))) {
    await waitForPolicy(app, scope, input.runId);
  }
  if (choiceRecorded || (scope && (scope.use.length || scope.deny.length))) {
    const reasons = list.flatMap(p => { const why = policyReason(scope, p); return why ? [aiLabel(pickOf(p)) + "（" + why + "）"] : []; });
    const actual = chain[0];
    emitChoice({
      scene, outcome: "skipped", current: aiLabel(pickOf(primary)), reason: "按角色设置", ...choiceRecorded, ...(actual && { ai: pickOf(actual) }),
      ...(scope && { class: scope.classId, scope: scope.groups.map(g => g.name), deny: scope.deny.map(d => d.selector), said: scope.said, excluded: [...new Set([...(choiceRecorded?.excluded ?? []), ...reasons])] }),
      ...(actual && (scope?.use.length || scope?.deny.length) && { picked: aiLabel(pickOf(actual)), order: chain.map(p => aiLabel(pickOf(p))) })
    });
  }
  // Neither is the agent's failure: the owner hears of a kind of task nothing may take (core/run-setup.ts).
  const setupAt = { runId: input.runId, role: input.spec?.name ?? input.role, kind: runKind ?? "" };
  if (!chain.length && scope?.deny.length) throw runSetupFault(app, "no-backend", policyReason(scope, primary) ?? "范围内没有可用后端", setupAt);
  if (!chain.length) throw runSetupFault(app, "no-backend", `没有可交付这次任务的后端：需要 ${[needsHost && "能访问本机工作区或本机命令的后端", needsAccess && requirement].filter(Boolean).join("、")}${codeReview && app.config.review.excludedModels?.length ? "，且模型须符合编码评审的限制" : ""}`, setupAt);
  const primaryKept = primary === chain[0];
  const pinned = !!(execution || specified || login) && primaryKept;
  const base = prepare(chain[0]);
  const missing = required.filter(name => !base.tools.has(name));
  if (missing.length) {
    revokeToolToken(base.token);
    const reason = `本次运行缺少必需工具：${missing.join("、")}`;
    say(reason);
    throw runSetupFault(app, "missing-tools", reason, setupAt);
  }
  if (!primaryKept && !input.shadow) recordRunAI(app, input.runId, base.profile, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
  let orderBy: OrderSource = chosen ? chosen.by : "static";
  let orderReason = chosen?.reason ?? "";
  /**
   * A run the chooser did not rank (its AI was named, choosing is off, no decision model for it):
   * the first time it has to move on, the decision model ranks what is left by the routing notes
   * (cached per kind of run and set of options, fallbackOrder), else the static order stays.
   */
  let ordered = !!chosen || single || !!memberOrder;
  const reorder = async (from: number, why: string) => {
    if (ordered || chain.length - from < 2) return;
    ordered = true;
    const r = await fallbackOrder(app, { scene, scope, who: input.spec?.name ?? input.role, from: chain[0], why, options: chain.slice(from), userId: member, signal: input.signal });
    chain.splice(from, chain.length - from, ...(steerCommands ? protectedFirst(r.order, app, input.userId ?? OWNER, !commandWrite) : r.order));
    orderBy = r.by;
    orderReason = r.reason;
  };
  const emit = input.onEvent ?? (() => {});
  let lastError: unknown;
  let failed = false;
  /** Why the previous backend was left: busy (queue, rate limit, quota), it failed before doing anything, or it broke down midway. */
  let leftBecause: { busy: boolean; untouched: boolean; why: string; first?: boolean } | null = null;
  /** What a backend that broke down midway already did, for the one taking over. */
  let carry = "";
  let acted = false;
  let writesBefore = 0;
  let retrySame: { index: number; sessionId?: string } | undefined;
  /** A backend of this run was left because its quota is spent. */
  let quotaLeft = false;
  /** From this index on the chain holds what the coder's floor left out (`quotaSwitch`). */
  let belowFrom = Infinity;
  /** What made the coder's tier run out when the weaker models were taken. */
  let belowWhy: "quota" | "busy" = "quota";
  const takeSpare = (why: "quota" | "busy") => {
    const usable = spare.splice(0).filter(p => !excluded(app, p));
    if (!usable.length) return false;
    belowFrom = chain.length;
    belowWhy = why;
    chain.push(...usable);
    emit({ type: "status", text: `${why === "quota" ? "额度用完后" : "排队太久，"}没有不低于原编码档位的后端可换，按设置改用其余可用的模型（可能比原来的弱）` });
    return true;
  };
  /** When the first of this run's backends is due back from a spent quota, by the host's records. */
  const quotaBackAt = () => {
    const at = Date.now();
    return [...chain, ...keptAside].map(p => outOfQuotaUntil(app, p)).concat(spentUntil).filter((t): t is string => !!t && Date.parse(t) > at).sort()[0];
  };
  // The default account's plan limit is nearly used: acquire puts it after the others.
  const nearlySpent = chain.length > 1 ? quotaAvoid(app, chain[0]) : null;
  const writes = () => (input.runId ? one<{ n: number }>(app.db, "select count(*) n from run_events where run_id = ? and type = 'tool-write'", input.runId)!.n : 0);
  /** Who the first AI was, for the words when the run moves on. */
  const firstWho = pinned ? `原指定的 AI（${aiLabel({ profile: chain[0].id, model: chain[0].model, effort: chain[0].effort })}）` : own ? `自动选中的 AI（${aiLabel({ profile: chain[0].id, model: chain[0].model })}）` : "默认后端";
  // Memories close to the task that its instructions did not carry (memory/passive.ts), for the runs
  // that answer or act. The roles that keep the knowledge in order look memories up themselves, and
  // a replay arm is given its own (replay.ts). A comparison run sees the same and is not counted.
  let hits: Awaited<ReturnType<typeof passiveRecall>> = [];
  if (base.recall && !input.replay && recallPurpose(input.spec?.name ?? input.role) === "answer") {
    const by = { runId: input.runId, profile: base.profile.id, spec: base.recall.agent ?? undefined };
    const count = !!input.runId && !input.shadow;
    if (count) recordRecalls(app, told.ids, { ...by, via: "lesson" });
    try {
      hits = await passiveRecall(app, { text: input.task.slice(0, ABOUT_CHARS), sourceSpaces: [base.recall.sourceSpace], spaces: base.recall.spaces, userId: base.recall.userId, spec: base.recall.own, exclude: new Set(told.ids) });
      if (count) recordRecalls(app, hits.map((h) => h.memory.id), { ...by, via: "passive" });
    } catch (e) {
      console.warn("[omem] 给任务带上相关记忆失败：", (e as Error).message);
    }
  }
  // …and the skills close to it, whose descriptions its instructions left out (skill-suggest.ts).
  const skillHits = base.skillSuggest
    ? await suggestSkills(app, { text: input.task.slice(0, ABOUT_CHARS), sourceSpace: base.skillSuggest.sourceSpace, exclude: new Set(base.skillSuggest.told), outside: base.skillSuggest.outside,
        trace: (t) => { if (input.runId && !input.shadow) addRunEvent(app, input.runId, "skills", { about: "task", ...(input.checkName || input.spec?.name ? { who: input.checkName ?? input.spec?.name } : {}), ...t }); } }).catch((e) => {
        console.warn("[omem] 给任务带上相近的技能失败：", (e as Error).message);
        return [];
      })
    : [];
  // A restart cut this run off (runs.ts markRestarted): the first agent turn it starts again
  // continues in the session it was in, when that is the same AI and folder, told what happened.
  const restarted = input.runId && !input.shadow && !input.replay ? takeRestart(app, input.runId) : null;
  let commandsMissingSaid = false;
  try {
    for (let i = 0; i < chain.length; i++) {
      const retry = retrySame?.index === i ? retrySame : undefined;
      retrySame = undefined;
      // The named AI is out of quota or past the owner's daily cap: go straight to the next.
      if (!retry && pinned && i === 0 && chain.length === 1 && outOfQuotaUntil(app, chain[0]) && !networkReason(app, chain[0])) takeSpare("quota");
      if (!retry && pinned && i === 0 && chain.length > 1) {
        const until = outOfQuotaUntil(app, chain[0]);
        if (until && !networkReason(app, chain[0])) quotaLeft = true;
        const why = networkReason(app, chain[0]) ?? (until ? `额度用完（${new Date(until).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 恢复）` : dailyCapReached(app, chain[0]));
        if (why) {
          revokeToolToken(base.token);
          leftBecause = { busy: true, untouched: true, why, first: true };
          failed = true;
          await reorder(1, why);
          continue;
        }
      }
      // The first AI will be set aside (nearly spent, just broke down): who goes instead follows the notes.
      if (i === 0 && !pinned) {
        const aside = quotaAvoid(app, chain[0]) ?? downReason(app, chain[0]);
        if (aside) await reorder(1, aside);
      }
      let slot;
      try {
        slot = await acquire(app, retry || (coding || pinned) && i === 0 && !loadAvoid(app, chain[i]) ? [chain[i]] : chain.slice(i), { runId: input.runId, signal: input.signal, waitUntil: input.queueUntil, noWait: input.noQueue, onWait: (text) => emit({ type: "status", text }) });
      } catch (e) {
        if (i === 0) revokeToolToken(base.token);
        if (coding && !input.signal?.aborted && (isBackendDown(e) || e instanceof ModelUnavailableError) && i < chain.length - 1) {
          leftBecause = { busy: e instanceof ModelUnavailableError, untouched: true, why: (e as Error).message, first: i === 0 };
          await reorder(i + 1, (e as Error).message);
          continue;
        }
        throw e;
      }
      if (i === 0 && slot.index > 0) revokeToolToken(base.token);
      const moved = slot.index > 0;
      i += slot.index;
      const profile = chain[i];
      if (needsCommands && !commandsMissingSaid && !runsProtectedCommands(profile, app, input.userId ?? OWNER, !commandWrite)) {
        commandsMissingSaid = true;
        say(protectedCommandsMissing(profile, !steerCommands));
      }
      const prep = i === 0 && !retry ? base : prepare(profile);
      // A check may fall back inside the code run: its AI belongs on the review, not over the coder's.
      if (i > 0 && !input.shadow) recordRunAI(app, input.runId, prep.profile, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
      acted = false;
      writesBefore = writes();
      let attemptSession: string | undefined;
      let requestedSession: string | undefined;
      try {
        recordIsolation(app, input.runId, input.userId!, prep.profile);
        if (input.requireSandbox && input.userId !== OWNER && !prep.isolation.box && !accountOf(prep.profile))
          throw new HttpError(403, `${userName(app, input.userId!)}的这次运行没进沙箱（${unisolatedReason(app, input.userId!, prep.profile) ?? "这台机器或这个后端不能隔离成员的运行"}），不能在工作区里改文件`);
        if (prep.isolation.note) emit({ type: "status", text: prep.isolation.note });
        const task = [input.task, passiveBlock(hits, "这次任务", prep.tools.has("recall"), app), prep.tools.has("read_skill") ? skillBlock(skillHits, "这次任务") : ""].filter(Boolean).join("\n\n");
        const workspace = prep.workspace;
        let resumeSessionId = retry ? retry.sessionId : primaryKept && i === 0 ? input.resumeSessionId ?? (!coding && restarted?.sessionId && restarted.profileId === prep.profile.id && restarted.cwd === prep.cwd ? restarted.sessionId : undefined) : undefined;
        if (member && resumeSessionId && prep.profile.transport === "acp") {
          const { sessionMatchesAccount } = await import("./session-cleanup.ts");
          if (!sessionMatchesAccount(app, resumeSessionId, prep.profile)) {
            emit({ type: "status", text: "未能核对原会话所属的 AI 账号，带上任务上下文开始新会话" });
            resumeSessionId = undefined;
          }
        }
        requestedSession = resumeSessionId;
        const sceneUpdate = resumeSessionId && prep.sceneGuide ? `\n\n## 本轮适用的场景说明\n\n${prep.sceneGuide}` : "";
        const codingPrompt = coding && `${turnHeader(prep)}\n\n# 任务\n\n${coding.freshTask()}${prep.awareness}`;
        const req = {
          runId: input.runId,
          userId: input.userId, guest: input.guestTurn || input.role === "guest" || input.role === "gatekeeper",
          selection: pinned && i === 0 ? execution : undefined,
          codeReview,
          strictSelection: input.strictSelection ?? (memberOrder ? { model: !!profile.model, effort: !!profile.effort } : pinned && profile.id === primary.id ? { model: !!(login?.pick.model ?? execution?.model ?? personal.model), effort: !!(login?.pick.effort ?? execution?.effort ?? personal.effort) } : undefined),
          cwd: prep.cwd,
          workspace,
          ownSandbox: prep.isolation.box,
          // The instructions go once per session (see withInstructions); a resumed session gets the task alone.
          system: prep.system,
          capabilities: prep.capabilities,
          parts: prep.parts,
          scene: prep.scene,
          prompt: codingPrompt && (retry || !resumeSessionId) ? codingPrompt : `${turnHeader(prep)}\n\n${carry ? `${carry}\n\n---\n\n` : ""}${!coding && primaryKept && i === 0 && restarted ? `${restartNote(app, input.runId!, restarted)}\n\n---\n\n` : ""}# 任务\n\n${task}${prep.awareness}${sceneUpdate}${workspace?.pointers?.length ? "\n\n成员沙箱中的 Git 目录属于本轮。请在分配的分支上直接提交，宿主按登记的分支接收提交。临时分支需要命名时用分支说明中指定的宿主工具。" : ""}`,
          freshPrompt: codingPrompt || undefined,
          allowWrites: prep.allowWrites, doubaoPermission: prep.doubaoPermission,
          modes: prep.modes,
          fullAccess: prep.fullAccess,
          backendFull: prep.backendFull,
          acpWritable: prep.acpWritable,
          signal: input.signal,
          mcp: prep.mcp,
          extraMcp: prep.extraMcp,
          resumeSessionId,
          persistSession: input.persistSession ?? !!input.resumeSessionId,
          // The turn may live on through a restart of omem; the re-run takes it back by run and role or check (hosted.ts).
          hostSlot: hostSlot?.slot,
          cloudGit: cloudWorkspace(profile) ? scope?.classId === "coding" && !codeReview && (input.role === "coder" || prep.allowWrites) ? "write" as const : "read" as const : undefined,
          queueTimeoutMs: input.queueUntil === undefined ? app.config.agents.queueTimeoutMinutes * 60_000 : Math.max(1, input.queueUntil - Date.now()),
          // Someone is waiting on this run (an answer, a colleague's question): ahead of background work in an
          // API key's queue, and no minutes there (ai-relay.ts).
          relay: answerRelay(() => answeringNow(input.runId)),
        };
        if (i > 0 && !retry) {
          const network = networkReason(app, chain[0]);
          const why = network ? `${firstWho}网络受限（${network}）` : leftBecause && !leftBecause.busy && !moved
            ? `${leftBecause.first ? firstWho : "上一个后端"}${leftBecause.untouched ? "没有开始工作就失败了" : "中途出错"}（${leftBecause.why}）`
            : failed && !moved ? `${firstWho}不可用（${leftBecause?.why ?? "排队、限流或额度用完"}）`
            : failed ? "重试时原来的模型已满"
            : loadAvoid(app, chain[0]) ?? (nearlySpent ? `${firstWho}的额度快用完了（${nearlySpent}）` : null)
            ?? downReason(app, chain[0])
            ?? `${firstWho}的模型已满`;
          const to = aiLabel({ profile: profile.id, model: profile.model, effort: profile.effort });
          emit({ type: "status", text: `${why}，改用 ${profile.name ?? profile.id}${profile.model ? ` · ${profile.model}` : ""}（${ORDER_LABEL[orderBy]}）`, failover: { inScope: !policyReason(scope, profile), from: aiLabel({ profile: chain[0].id, model: chain[0].model, effort: chain[0].effort }), to, why, orderBy: ORDER_LABEL[orderBy], ...(orderReason ? { orderReason } : {}), ...(pinned ? { pinned: true } : {}), ...(own ? { chosen: true } : {}), ...(i >= belowFrom ? { belowFloor: belowWhy } : {}) } });
        }
        if (profile.transport !== "doubao-cli" || doubaoFeatures(profile).acp)
          emit({ type: "status", text: aiUsageText(profile, prep.fullAccess ? "完全访问" : undefined, req.selection) });
        // Whether this attempt did anything (a tool call of its own, or a write through omem's tools).
        const quietBefore = quietSet(app, input.runId);
        const ai = { profile: prep.profile.id, model: prep.profile.model, effort: prep.profile.effort };
        const watch = (e: AgentEvent) => {
          if (e.type === "tool") acted = true;
          if (coding && e.type === "session") {
            attemptSession = e.sessionId;
            coding.onSession({ sessionId: e.sessionId, ai });
          }
          emit(e);
        };
        let result: AgentResult;
        try {
          if (input.reuseSession && !codeReview && !input.shadow && !input.persistSession && !req.resumeSessionId && prep.profile.transport === "acp") {
            result = await backgroundTurn(app, prep, req, `${task}${prep.awareness}`, input.runId, watch);
            credentialSucceeded(app, prep.profile);
          } else {
            result = await runBackend(app, prep.profile, req, watch);
          }
        } catch (e) {
          if (!quietAfterAll(app, input.runId, quietBefore, e)) throw e;
          emit({ type: "status", text: `这一轮已经用 stay_quiet 结束，后端收尾时出错（${(e as Error).message.slice(0, 120)}），按已完成处理` });
          credentialSucceeded(app, prep.profile);
          result = { text: "", stopReason: "end_turn", agent: prep.profile.name ?? prep.profile.id };
        }
        revokeToolToken(prep.token);
        if (result.model) {
          ai.model = result.model;
          if (!input.shadow) recordRunAI(app, input.runId, { ...prep.profile, model: result.model }, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
        }
        clearDown(app, prep.profile, result.model ?? prep.profile.model);
        return { ...result, profileId: prep.profile.id, ai };
      } catch (e) {
        revokeToolToken(prep.token);
        if (await stoppedMeanwhile(e, input.signal)) throw e;
        const spent = noteQuota(app, prep.profile, e, emit);
        // A backend that failed before doing anything (it could not start, prepare its environment, log
        // in) is left for the next one too: nothing was done, so nothing is done twice.
        const busy = isRetryableAgentError(e);
        // The backend broke down (crash, dropped connection, silent past the watchdog, the upstream
        // stream cut off): another one takes over even midway, told what this attempt already wrote.
        const down = !busy && isBackendDown(e);
        const resumeLost = !!requestedSession && !attemptSession && e instanceof Error && /(?:session|thread|会话).*(?:not found|does not exist|no rollout|missing|不存在|找不到)|no (?:session|thread|rollout)/i.test(e.message);
        if (coding && !retry && !input.signal?.aborted && (down || resumeLost)) {
          retrySame = { index: i, sessionId: resumeLost ? undefined : attemptSession ?? requestedSession };
          emit({ type: "status", text: resumeLost ? "原编码会话已不在，先在同一后端带上已有进展开新会话" : "编码后端中途出错，先在同一后端重试一次，能恢复就沿用原会话" });
          i--;
          continue;
        }
        // Set it (or its model) aside for a while, so the next runs go elsewhere first.
        noteBreakdown(app, prep.profile, e, emit);
        const untouched = !acted && writes() === writesBefore;
        if ((spent || e instanceof MemberOwnerQuotaChanged) && member && selectedMemberAccount(prep.profile)?.holder === OWNER && selectedMemberAccount(prep.profile)?.use !== "shared" && untouched && !writesBefore && !input.signal?.aborted) {
          slot.release();
          const retry = resolveRunProfile(app, { actor, profileId: profile.id, model: profile.model, effort: profile.effort });
          const next = await selectMemberRunAccount(app, retry, memberOptions);
          chain.splice(i + 1, 0, next);
          leftBecause = { busy: true, untouched: true, why: "本人额度紧张", first: i === 0 };
          failed = true;
          continue;
        }
        // The AI named for the run moves on only when it cannot take it (busy or broke down).
        const movable = e instanceof SandboxStartError || (pinned && i === 0 ? busy || down || resumeLost : busy || untouched || down);
        if (e instanceof ResumeRunAt || (e as Error).message === "CANCELLED" || input.signal?.aborted || !movable) throw e;
        if (spent) quotaLeft = true;
        // Nothing of the coder's tier is left and a spent quota or a full queue is why: the models kept aside take over, when the owner's setting says so.
        if (i === chain.length - 1 && (quotaLeft || busy)) takeSpare(quotaLeft ? "quota" : "busy");
        if (i === chain.length - 1) {
          if (!supervising && scope?.strict && untouched && (busy || down)) await waitForPolicy(app, scope, input.runId);
          if (recovery) throw new recovery.CodingStopped(`${belowFrom < Infinity ? "没有可用的后端可换（其余可用的模型也试过了），已停止" : "没有可用且确认不低于原编码档位的后端，已停止，不降档"}：${(e as Error).message}`, e, quotaLeft ? quotaBackAt() ?? new Date(Date.now() + 3_600_000).toISOString() : undefined);
          throw e;
        }
        if (!untouched && !coding) carry = (await import("./retry.ts")).partialAttemptNote(app, input.runId, writesBefore, e, aiLabel({ profile: prep.profile.id, model: prep.profile.model }));
        leftBecause = { busy, untouched, why: (e as Error).message.slice(0, 120), first: i === 0 };
        await reorder(i + 1, (e as Error).message);
        lastError = e;
        failed = true;
      } finally {
        slot.release();
      }
    }
    throw lastError ?? new Error("没有可用的 Agent");
  } finally {
    // The kept session was disposable: once continued (or not used), it is cleaned up as before.
    if (restarted?.sessionId && (restarted.ready ?? 0) >= 0) run(app.db, "update session_cleanup set ready = 1, retry_at = ? where session_id = ? and transport = 'acp' and ready = -1", now(), restarted.sessionId);
    // What the agent left in its artifacts folder (finish_task took what belongs to a task).
    if (inbox && input.runId) {
      const taken = await collectInbox(app, input.runId, { source: "agent", by: input.spec?.name ?? input.checkName ?? input.role }).catch((e: Error) => ({ made: [], skipped: [e.message] }));
      if (taken.made.length || taken.skipped.length) emit({ type: "status", text: takenText(taken) });
    }
  }
}

type Restarted = { at: string; writes: number; sessionId?: string; profileId?: string | null; cwd?: string; ready?: number };

/** The restart note of a run, once: later agent turns of the same run start as usual. */
function takeRestart(app: App, runId: string): Restarted | null {
  const row = one<{ r: string | null }>(app.db, "select json_extract(input, '$.restarted') r from runs where id = ? and json_extract(input, '$.restarted.used') is null", runId);
  if (!row?.r) return null;
  run(app.db, "update runs set input = json_set(input, '$.restarted.used', json('true')) where id = ?", runId);
  return json<Restarted>(row.r, { at: "", writes: 0 });
}

/** What the agent is told when it picks up a run a restart cut off: what it already wrote, by the run's own record. */
function restartNote(app: App, runId: string, r: Restarted) {
  const writes = all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool-write' order by seq limit ?", runId, r.writes).map((row) => {
    const d = json<{ name?: string; args?: unknown }>(row.data, {});
    return `- ${d.name ?? "?"} ${truncate(JSON.stringify(d.args ?? {}), 300)}`;
  });
  return [
    "# omem 重启打断了这次任务，现在接着做",
    "",
    r.sessionId ? "如果你还记得之前的对话，就从断开的地方接着做；不记得就按下面的任务重新看一遍现状再做。" : "之前的对话没有保留，按下面的任务重新看一遍现状再做。",
    writes.length ? `\n重启前已经做过这些写入，不要重复（已发的消息不要再发，写过的文件接着用）：\n${writes.slice(-30).join("\n")}` : "\n重启前还没有做过写入，可能已经读过一些材料。",
  ].join("\n");
}
