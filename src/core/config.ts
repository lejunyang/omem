import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { acpCatalog, catalogProfile, referencedPluginProfiles, upgradeProfileArgs } from "../kernel/agent/backends/catalog.ts";
import { omemHome } from "./home.ts";
import { HttpError } from "./util.ts";
import { markSecretsChanged } from "../kernel/base/secret-revision.ts";
import { databaseSelection } from "../kernel/db/sql-driver/config.ts";
import { decisionThresholdDefaults } from "../kernel/asks/decision-scenes.ts";
import { relayUrl } from "../kernel/agent/ai/ai-relay-addr.ts";
import { systemFields } from "../kernel/config/system.ts";
import { agentFields, type AgentProfile } from "../kernel/config/agent.ts";
import { providersFields, BACKEND_FORMATS, keyBackendsOf, providerFormats, type ApiFormat } from "../kernel/config/providers.ts";
import { conversationFields } from "../kernel/config/conversation.ts";
import { securityFields } from "../kernel/config/security.ts";
import { knowledgeFields } from "../kernel/config/knowledge.ts";
import { channelsFields } from "../kernel/config/channels.ts";
import { workFields } from "../kernel/config/work.ts";

export { roleNames, roleGroups, roleGroupOf, upkeepRoles, type RoleName } from "../kernel/agent/role-catalog.ts";
export {
  workDateSchema, holidaySourceSchema, type HolidaySource, workCalendarSchema, type WorkCalendar,
  parsePortRange, defaultWorkHours, workHoursSchema, webSearchSchema,
} from "../kernel/config/system.ts";
export {
  cloudToolNames, cloudToolsSchema, networkPolicySchema, type NetworkPolicy, accountSpecSchema,
  agentProfileSchema, type AgentProfile, sandboxPaths, ownSandboxSchema, fullAccessMode,
} from "../kernel/config/agent.ts";
export { AI_KEY_BACKENDS, type KeyBackend, ARK_BASE, providerFormats, keyBackendsOf } from "../kernel/config/providers.ts";
export {
  sessionOthersSchema, type SessionOthers, pairScoutSchema, type PairScoutSettings, pairCheckSchema,
  type PairCheckSettings, pairWatchSchema, type PairWatchSettings, pairDoubleSchema,
  type PairDoubleSettings, pairPreset, pairingSchema,
} from "../kernel/config/conversation.ts";
export {
  commandRuleSchema, type CommandRule, jsonPattern, operationScopeSchema, operationRuleSchema,
  type OperationRule, operationRulesSchema, migrateCommands, legacyCommand, egressSchema,
} from "../kernel/config/security.ts";
export { searchApiFields, distillLimitsSchema, type DistillLimits } from "../kernel/config/knowledge.ts";
export { DEFAULT_FEEDBACK_EMOJI, capturePolicy, type CapturePolicy, outletSettings } from "../kernel/config/channels.ts";
export {
  REPLAY_SIGNALS, REPLAY_AXES, type ReplaySignal, type ReplayAxis, DEFAULT_REPLAY_TASK_TYPES,
  DEFAULT_REPLAY_PLAN, excludedReviewModelsSchema, supervisorAiSchema,
  MEMBER_ACCOUNT_USES, memberAssistValues, memberAssistOverride, type MemberAssist,
  type MemberAssistOverride,
} from "../kernel/config/work.ts";

// Keep the field order stable for validation errors and saved config files.
const coreConfigSchema = z.object({
  database: systemFields.database,
  web: systemFields.web,
  browserBridge: systemFields.browserBridge,
  host: systemFields.host,
  port: systemFields.port,
  token: systemFields.token,
  webUrl: systemFields.webUrl,
  https: systemFields.https,
  plugins: systemFields.plugins,
  remoteGrants: systemFields.remoteGrants,
  shares: systemFields.shares,
  auth: systemFields.auth,
  timezone: systemFields.timezone,
  workHours: systemFields.workHours,
  commands: systemFields.commands,
  language: systemFields.language,
  concurrency: systemFields.concurrency,
  interactiveConcurrency: systemFields.interactiveConcurrency,
  dream: knowledgeFields.dream,
  ingest: knowledgeFields.ingest,
  pairing: conversationFields.pairing,
  sessions: conversationFields.sessions,
  agents: agentFields.agents,
  credentials: securityFields.credentials,
  review: workFields.review,
  approvals: securityFields.approvals,
  asks: securityFields.asks,
  archive: knowledgeFields.archive,
  security: securityFields.security,
  ide: systemFields.ide,
  preview: systemFields.preview,
  modules: systemFields.modules,
  context: systemFields.context,
  node: systemFields.node,
  backups: systemFields.backups,
  wiki: knowledgeFields.wiki,
  replies: knowledgeFields.replies,
  citations: knowledgeFields.citations,
  notes: knowledgeFields.notes,
  memory: knowledgeFields.memory,
  embeddings: knowledgeFields.embeddings,
  search: knowledgeFields.search,
  rerank: knowledgeFields.rerank,
  documents: knowledgeFields.documents,
  ai: providersFields.ai,
  guard: providersFields.guard,
  telegram: channelsFields.telegram,
  mentions: channelsFields.mentions,
  notify: channelsFields.notify,
  members: workFields.members,
  mcp: agentFields.mcp,
  quality: knowledgeFields.quality,
  heartbeat: workFields.heartbeat,
  firstLook: channelsFields.firstLook,
  feedback: channelsFields.feedback,
  agentSkills: agentFields.agentSkills,
  replay: workFields.replay,
  items: workFields.items,
  longTasks: workFields.longTasks,
  studies: workFields.studies,
  flows: workFields.flows,
  workLines: workFields.workLines,
  workState: workFields.workState,
  media: systemFields.media,
  diag: systemFields.diag,
  onebot: channelsFields.onebot,
});
export const configSchema = coreConfigSchema.loose();
export type Config = z.infer<typeof coreConfigSchema>;

/** Built-in profiles; users override or extend them in config.json. */
const cliProfiles: AgentProfile[] = [
  { id: "traex-cli", name: "TraeX (CLI)", transport: "codex-cli", command: "traex", args: [], model: "gpt-6.1-sol", effort: "low", env: {}, idleTimeoutMs: 600_000, source: "traex", stateLayout: "traex" },
  { id: "claude-cli", name: "Claude Code (CLI)", transport: "claude-cli", command: "claude", args: [], env: {}, idleTimeoutMs: 600_000, source: "claude", stateLayout: "claude" },
  { id: "codex-cli", name: "Codex (CLI)", transport: "codex-cli", command: "codex", args: [], model: "gpt-6.1-sol", effort: "low", env: {}, idleTimeoutMs: 600_000, source: "codex", stateLayout: "codex" },
];
/** Doubao through its OpenAPI: no local command (`command` is only a label); available once authorized. */
const doubaoProfile: AgentProfile = { id: "doubao", name: "豆包 (OpenAPI)", transport: "doubao", command: "doubao-openapi", args: [], env: {}, idleTimeoutMs: 600_000 };
/** The Doubao CLI prints nothing until a turn ends, so the idle limit is the whole turn's. */
const doubaoCliProfile: AgentProfile = { id: "doubao-cli", name: "豆包 (CLI)", transport: "doubao-cli", command: "doubao", args: [], env: {}, idleTimeoutMs: 1_800_000 };

/** ACP agents from the catalog (codex, claude, gemini, copilot, …) plus the one-shot CLI fallbacks. Order = auto-pick priority. */
export const builtinProfiles: AgentProfile[] = [...acpCatalog.slice(0, 3).map(catalogProfile), ...cliProfiles, ...acpCatalog.slice(3).map(catalogProfile), doubaoCliProfile, doubaoProfile];

export { omemHome };

export function configPath(home = omemHome()) {
  return join(home, "config.json");
}

function configBytes(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function configObject(text: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = text === undefined ? {} : JSON.parse(text);
    if (isObject(value)) return value;
  } catch { /* Do not quote malformed settings: they can contain credentials. */ }
  throw new HttpError(409, "设置文件格式有误，请先修复再保存");
}

/** Read the persisted document without defaults, migration, or replacing a process's saved baseline. */
export function readConfigDocument(home: string): Record<string, unknown> {
  return configObject(configBytes(configPath(home)));
}

/** A PID is meaningful only on this Linux boot and in this PID namespace. Be conservative elsewhere. */
function configWriterScope() {
  if (process.platform !== "linux") return null;
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + readlinkSync("/proc/self/ns/pid"); }
  catch { return null; }
}

function absentConfigLock(lock: string) {
  try { lstatSync(lock); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function configLockBusy() {
  return new HttpError(409, "另一进程正在保存设置，请稍后重试；若一直失败，请先确认没有写入进程，再检查数据目录的配置写入锁");
}

/** Remove only this exact attempt's marker, then an empty directory. The names are never reused. */
function dropConfigLock(lock: string, claimant?: string) {
  if (claimant) try { unlinkSync(join(lock, claimant)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try { rmdirSync(lock); }
  catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function retireDeadConfigWriter(lock: string, scope: string | null) {
  try {
    const dir = lstatSync(lock), uid = process.getuid?.();
    if (!dir.isDirectory() || (uid !== undefined && uid !== dir.uid)) return;
    const names = readdirSync(lock);
    // Publishers install a nonempty directory; only an interrupted release can leave this empty.
    if (!names.length) { dropConfigLock(lock); return; }
    if (!scope || names.length !== 1 || !/^owner-[0-9a-f-]+\.json$/.test(names[0])) return;
    const claim = join(lock, names[0]), meta = lstatSync(claim);
    if (!meta.isFile() || meta.uid !== uid) return;
    const { pid, namespace } = JSON.parse(readFileSync(claim, "utf8")) as { pid?: unknown; namespace?: unknown };
    if (namespace !== scope || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return;
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") dropConfigLock(lock, names[0]); }
  } catch { /* Unreadable, foreign, or concurrently released: acquisition below still fails safely if held. */ }
}

function withConfigWriter<T>(home: string, write: (path: string) => T): T {
  mkdirSync(home, { recursive: true });
  const logical = configPath(realpathSync(home));
  const path = absentConfigLock(logical) ? logical : realpathSync(logical);
  const lock = path + ".write-lock", namespace = configWriterScope();
  const staging = mkdtempSync(path + ".locking-");
  const claimant = `owner-${randomUUID()}.json`;
  let owned = false;
  try {
    writeFileSync(join(staging, claimant), JSON.stringify({ pid: process.pid, namespace }), { mode: 0o600 });
    if (!absentConfigLock(lock)) retireDeadConfigWriter(lock, namespace);
    if (!absentConfigLock(lock)) throw configLockBusy();
    // Atomic acquisition on Unix and Windows: a competing writer's directory is always nonempty.
    try { renameSync(staging, lock); owned = true; }
    catch (error) { if (!absentConfigLock(lock)) throw configLockBusy(); throw error; }
    return write(path);
  } finally {
    dropConfigLock(owned ? lock : staging, claimant);
  }
}

function writeConfigDocument(target: string, document: Record<string, unknown>) {
  // withConfigWriter resolved any existing symlink, so both the lock and atomic save cover its actual target.
  const mode = process.platform !== "win32" && existsSync(target) ? statSync(target).mode & 0o777 : undefined;
  const temp = mkdtempSync(join(dirname(target), ".config-write-"));
  const candidate = join(temp, "config.json");
  try {
    const fd = openSync(candidate, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(document, null, 2) + "\n");
      if (mode !== undefined) fchmodSync(fd, mode);
      fsyncSync(fd);
    }
    finally { closeSync(fd); }
    renameSync(candidate, target);
  } finally {
    if (existsSync(candidate)) unlinkSync(candidate);
    rmdirSync(temp);
  }
}

/** Apply an already-authorized, synchronous change to the latest persisted fields, leaving other fields alone. */
export function editConfigDocument<T>(home: string, edit: (raw: Record<string, unknown>) => { changed: boolean; result: T }): T {
  return withConfigWriter(home, path => {
    const raw = configObject(configBytes(path));
    const { changed, result } = edit(raw);
    if (changed) {
      writeConfigDocument(path, raw);
      markSecretsChanged(home);
    }
    return result;
  });
}

const presetScheduleIntents = new WeakMap<Config, unknown>();
/** Private value captured alongside the same config snapshot. Consumer validates it before use. */
export const configPresetScheduleIntent = (config: Config): unknown => presetScheduleIntents.get(config);

export function loadConfig(home = omemHome()): Config {
  mkdirSync(home, { recursive: true });
  const path = configPath(home);
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  // Before 2026-10-18 the default was 127.0.0.1, and saveConfig writes every field, so
  // that value in a file is the old default rather than a choice; "localhost" is how to
  // keep it local now.
  if (raw.host === "127.0.0.1") delete raw.host;
  moveOldSettings(raw);
  const { _presetScheduleIntent, ...settings } = raw;
  const config = configSchema.parse(settings);
  if (_presetScheduleIntent !== undefined) presetScheduleIntents.set(config, _presetScheduleIntent);
  config.ai.decision.thresholds ??= decisionThresholdDefaults();
  if (process.env.OMEM_PORT) config.port = Number(process.env.OMEM_PORT);
  config.database = databaseSelection(config.database);
  loadedAs.set(resolve(home), structuredClone(config));
  return config;
}

/**
 * Settings that moved, carried over from a file written before (in place). 有人找你 was `lark.mentions`
 * until 2026-11-11 and is `mentions` now (its reply settings under `mentions.reply.lark`). It had not
 * been turned on anywhere yet, so this can go after a release or two.
 */
export function moveOldSettings(raw: Record<string, any>) {
  // The old tiers and routing candidates are not copied into `agents.groups`: an empty built-in group
  // (and a missing `candidates` group) reads them where they are (agents/ai-policy.ts groupItems), so
  // the settings page that still edits them keeps working. Saving groups (PUT /api/ai/groups) moves them.
  moveItemPush(raw);
  // Review tiers went away on 2026-12-14 (review-lead picks the checks for every change): the list is dropped, and the next save leaves it out of the file.
  if (raw?.review && typeof raw.review === "object") delete raw.review.tiers;
  const old = raw?.lark?.mentions;
  if (!old || typeof old !== "object") return raw;
  delete raw.lark.mentions;
  if (raw.mentions === undefined) {
    const { reply, ...rest } = old;
    raw.mentions = { ...rest, ...(reply ? { reply: { lark: reply } } : {}) };
  }
  return raw;
}

/**
 * The members' push switch was `notify.itemPush.members` (their default) and `.people` (one per member)
 * until 2026-12-06; it is `push` in `members.assist` now (docs/v2/context/team-work.md 第 2 节). Carried over as it
 * was: what is already set there wins; the old keys go either way. In place.
 */
export function moveItemPush(raw: Record<string, any>) {
  const old = raw?.notify?.itemPush;
  if (!old || typeof old !== "object" || (!("members" in old) && !("people" in old))) return raw;
  const assist = ((raw.members ??= {}).assist ??= {});
  const defaults = (assist.defaults ??= {});
  if (typeof old.members === "boolean" && defaults.push === undefined) defaults.push = old.members;
  if (old.people && typeof old.people === "object") {
    const people = (assist.people ??= {});
    for (const [id, on] of Object.entries(old.people)) {
      if (typeof on !== "boolean") continue;
      const p = (people[id] ??= {});
      if (p.push === undefined) p.push = on;
    }
  }
  delete old.members;
  delete old.people;
  return raw;
}

/** The config each home was last loaded or saved as by this process: what a save diffs against. */
const loadedAs = new Map<string, Config>();
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three-way merge: what this process changed since it loaded (`ours` against `base`) goes over the
 * file as it is now (`theirs`); everything else stays as the file has it. Objects merge key by key,
 * other values (arrays included) are taken whole.
 */
export function mergeConfig(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (same(ours, base)) return theirs;
  if (!isObject(ours) || !isObject(base) || !isObject(theirs)) return ours;
  const out: Record<string, unknown> = { ...theirs };
  for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(ours[k], base[k])) continue;
    if (ours[k] === undefined) delete out[k];
    else out[k] = mergeConfig(base[k], ours[k], theirs[k]);
  }
  return out;
}

/**
 * Save a config. The service, `omem setup` and CLI commands each hold the config they loaded; a
 * plain write of the whole object would undo what another of them (or a hand edit) changed since.
 * So only the fields this process changed are written over the file as it is now, and `config`
 * becomes the merged result (callers then copy it into `app.config`). A synchronous validation
 * callback can return a response based on that result. If it throws, the save is not applied.
 */
export function saveConfig(config: Config, home?: string): void;
export function saveConfig<T>(config: Config, home: string, validate: (candidate: Config) => T): T;
export function saveConfig<T>(config: Config, home = omemHome(), validate?: (candidate: Config) => T) {
  const save = prepareConfigSave(config, home);
  const result = validate?.(save.candidate);
  save.write();
  return result;
}

/** Inspect the merged settings and synchronously commit that same candidate after validation. */
export function prepareConfigSave(config: Config, home: string) {
  const path = configPath(home);
  const base = loadedAs.get(resolve(home));
  const before = configBytes(path);
  let theirs: unknown;
  try {
    theirs = before === undefined ? undefined : JSON.parse(before);
    // The file may still have settings in their old place: merged as they are now, or they would come back.
    if (isObject(theirs)) moveOldSettings(theirs);
  } catch {
    theirs = undefined;
  }
  const intent = isObject(theirs) ? theirs._presetScheduleIntent : undefined;
  if (isObject(theirs)) delete theirs._presetScheduleIntent;
  let merged = base && isObject(theirs) ? mergeConfig(base, config, theirs) : config;
  let parsed: Config | undefined;
  if (merged !== config) {
    // A file another hand left unreadable for this version is overwritten as before, not merged.
    const r = configSchema.safeParse((merged as { host?: string }).host === "127.0.0.1" ? { ...(merged as object), host: undefined } : merged);
    if (r.success) parsed = r.data;
    else merged = config;
  }
  if (parsed && process.env.OMEM_PORT) parsed.port = Number(process.env.OMEM_PORT);
  const candidate = parsed ?? config;
  function write() {
    const security = candidate.security;
    const persisted: Record<string, unknown> = { ...(merged as Config), security: { egress: security.egress, operationRules: security.operationRules,
      ...(security.protectedCommands.length > 0 && { protectedCommands: security.protectedCommands }) } };
    delete persisted._presetScheduleIntent;
    if (intent !== undefined) persisted._presetScheduleIntent = intent;
    withConfigWriter(home, target => {
      if (configBytes(target) !== before) throw new HttpError(409, "设置已在别处修改，请重新读取后再保存");
      writeConfigDocument(target, persisted);
    });
    if (parsed) {
      // Only the sections the file changed are replaced: others keep their objects (some are held by reference).
      for (const k of Object.keys(parsed) as (keyof Config)[]) if (!same(config[k], parsed[k])) (config as Record<string, unknown>)[k] = parsed[k];
    }
    loadedAs.set(resolve(home), structuredClone(config));
    markSecretsChanged(home);
  }
  return { candidate, write };
}

export function allProfiles(config: Config): AgentProfile[] {
  const byId = new Map(builtinProfiles.map((p) => [p.id, p]));
  const referenced = new Set([config.longTasks.supervisor?.profile, config.agents.default, ...Object.values(config.agents.roles),
  ...config.agents.groups.flatMap(g => g.items.map(i => i.profile)),
    ...Object.values(config.agents.tiers).map(t => t.profile),
    ...Object.values(config.agents.roleModels).flatMap(models => Object.keys(models)),
    ...config.agents.fallback.map(p => p.profile), ...config.agents.members.order.map(p => p.profile), ...config.agents.routing.candidates.map(p => p.profile),
    ...(config.review.rotation ?? []).map(p => p.profile),
  ].filter((v): v is string => !!v));
  for (const p of referencedPluginProfiles(referenced)) byId.set(p.id, p);
  for (const e of acpCatalog.filter(e => e.plugin)) byId.set(e.id, catalogProfile(e));
  const keyed = keyedProfiles(config);
  for (const p of keyed) byId.set(p.id, p);
  for (const p of config.agents.profiles) {
    // A key's backend saved from the general page: its model and level are already taken in above; the rest follows the key.
    if (keyed.some((k) => k.id === p.id)) continue;
    const profile = p.peer ? peerProfile(p) : upgradeProfileArgs(p);
    const twin = p.peer ? undefined : sameProgramBuiltin(profile);
    // A saved backend that runs a built-in entry's program the same way is that backend under
    // another name: it takes the entry's place (unless the entry's own id is in use) and shares its
    // quota, login and account folder.
    if (twin && !referenced.has(twin.id) && !config.agents.profiles.some(o => o.id === twin.id)) {
      byId.delete(twin.id);
      byId.set(p.id, { ...profile, source: profile.source ?? twin.source ?? twin.id });
    } else byId.set(p.id, profile);
  }
  return [...byId.values()];
}

/**
 * The built-in entry whose program a saved profile runs: the same command name (a path to it
 * counts), the same arguments, no environment of its own. Programs omem downloaded from the ACP
 * registry (under <home>/agents/<id>/<version>/) are their own packages and never match.
 */
function sameProgramBuiltin(p: AgentProfile): AgentProfile | undefined {
  if (p.source || p.keyRef || Object.keys(p.env ?? {}).length || /[\\/]agents[\\/][^\\/]+[\\/][^\\/]+[\\/]/.test(p.command)) return undefined;
  const name = basename(p.command).replace(/\.(exe|cmd|bat|ps1)$/i, "");
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  return builtinProfiles.find(b => b.id !== p.id && b.transport === p.transport && !Object.keys(b.env ?? {}).length && norm(b.command) === norm(name) &&
    JSON.stringify(b.args) === JSON.stringify(p.args));
}

/**
 * Backends run with an API key: one per chosen agent of each provider, named `<agent>@<provider>`.
 * Its own source, so its quota and capacity are apart from the logged-in one. The key is added to
 * the environment at launch (core/ai-keys.ts `keyEnv`, into the variables `keyVars` names), never
 * stored in the profile. How each agent is pointed at another address and model:
 *
 * - Claude Code: `ANTHROPIC_BASE_URL`; a third party's key goes in `ANTHROPIC_AUTH_TOKEN` (sent as
 *   Bearer, which those services want) and its model in `ANTHROPIC_MODEL` and the per-tier defaults.
 * - Codex: the official API with `CODEX_API_KEY`; any other address as a model provider of its own
 *   (`omem-key`, Responses API), since Codex no longer reads `OPENAI_BASE_URL`.
 * - OpenCode: an inline config (`OPENCODE_CONFIG_CONTENT`) with one provider and the model.
 *
 * Every one goes through omem's relay (core/ai-relay.ts) while the service runs: the agent gets the
 * relay's address and a token of its own, omem adds the key and sees every error the provider
 * returns (its rate limits and quotas). Without the service (tests, a one-off command) they go direct. `OMEM_AI_BASE_URL` carries a
 * direct address for the egress allowance (agents/egress-policy.ts); the relay is this service's own.
 */
/** The models a key's provider listed (ai-keys.ts reads its cache): set by ai-keys, which imports this file. */
type Listed = { models: string[]; info?: Record<string, { formats?: string[]; type?: string; tools?: boolean; efforts?: string[]; context?: number; inputs?: string[] }>; endpointOnly?: boolean; endpoints?: Record<string, string> } | null;
let listedFor: (provider: string) => Listed = () => null;
export function useListedModels(f: (provider: string) => Listed) {
  listedFor = f;
}
export const listedModelsOf = (provider: string) => listedFor(provider);
const isThirdParty = (kind: string) => kind === "ark" || kind === "openai-compatible";
/** The models an owner named for a key's backends, first the default (`models`, or the older single `model`). */
export function providerModels(pr: { models?: string[]; model?: string }) {
  return pr.models?.length ? pr.models : pr.model ? [pr.model] : [];
}
/** The API format each backend speaks, as the model listing names it. */
const LISTED_FORMAT: Record<string, string> = { codex: "responses", "codex-cli": "responses", claude: "anthropic", "claude-cli": "anthropic" };
/**
 * The models one backend made from a third party's key may run on: those the owner named, else the
 * listing's models that suit it (a text model, tool calls not ruled out, the backend's API format
 * when the listing says which it takes).
 */
function keyModelsFor(pr: { id: string; models?: string[]; model?: string }, backend: string, fmt: ApiFormat) {
  const named = providerModels(pr);
  if (named.length) return named;
  const listed = listedFor(pr.id);
  // A key that takes endpoint IDs only: the listing's names would all be refused.
  if (!listed || listed.endpointOnly) return [];
  const want = LISTED_FORMAT[backend] ?? (fmt === "anthropic" ? "anthropic" : "chat");
  return listed.models.filter((m) => {
    const i = listed.info?.[m];
    if (!i) return true;
    if (i.type && !/LLM|VLM|chat|text/i.test(i.type)) return false;
    if (i.tools === false) return false;
    return !i.formats?.length || i.formats.includes(want);
  });
}

/**
 * The environment that puts a key's backend on one of its models at launch: Claude Code reads its
 * model from variables, OpenCode from its config (Codex takes it through catalog.ts launchConfig).
 */
/** What a key's listing says about the model a backend runs on (an endpoint ID: the model it answered as when checked). */
export function keyedModelInfo(profile: Pick<AgentProfile, "keyRef" | "model">) {
  const listed = profile.keyRef && profile.model ? listedFor(profile.keyRef) : null;
  if (!listed) return undefined;
  return listed.info?.[profile.model!] ?? listed.info?.[listed.endpoints?.[profile.model!] ?? ""];
}

export function keyedModelEnv(profile: Pick<AgentProfile, "id"> & Partial<Pick<AgentProfile, "model" | "env" | "keyModels" | "keyRef">>): Record<string, string> {
  const model = profile.model;
  if (!profile.keyModels || !model) return {};
  const b = profile.id.split("@")[0];
  // Codex has no metadata for a third party's model ("Model metadata … not found") and would guess its
  // window: the listing's context length tells it when to compact.
  if (b === "codex" && profile.env?.CODEX_CONFIG) {
    const context = keyedModelInfo(profile)?.context;
    if (!context) return {};
    try {
      return { CODEX_CONFIG: JSON.stringify({ ...JSON.parse(profile.env.CODEX_CONFIG), model_context_window: context }) };
    } catch {
      return {};
    }
  }
  if (b === "claude" || b === "claude-cli") return { ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model };
  if (b === "opencode" && profile.env?.OPENCODE_CONFIG_CONTENT) {
    try {
      const c = JSON.parse(profile.env.OPENCODE_CONFIG_CONTENT);
      c.model = `omem-key/${model}`;
      c.provider["omem-key"].models = { [model]: {} };
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify(c) };
    } catch {
      return {};
    }
  }
  return {};
}

export function keyedProfiles(config: Config): AgentProfile[] {
  const out: AgentProfile[] = [];
  for (const pr of config.ai?.providers ?? []) {
    const formats = providerFormats(pr);
    const offered = keyBackendsOf(pr);
    for (const b of pr.backends) {
      if (!offered.includes(b)) continue;
      const base = builtinProfiles.find((p) => p.id === b);
      if (!base) continue;
      const label = (base.name ?? base.id).replace(/\)$/, ` · ${pr.name || pr.id})`);
      const fmt = BACKEND_FORMATS[b].find((f) => formats[f])!;
      const direct = formats[fmt]!;
      const relayed = relayUrl(pr.id, `${b}@${pr.id}`, fmt);
      const at = relayed ? { url: relayed, official: false } : direct;
      // A third party's models come from the key; a default the owner picked on the general page
      // (saved as a profile of this id) counts while it is still one of them.
      const keyModels = isThirdParty(pr.kind) ? keyModelsFor(pr, b, fmt) : undefined;
      const saved = config.agents?.profiles?.find((x) => x.id === `${b}@${pr.id}`);
      const picked = saved?.model && (!keyModels || keyModels.includes(saved.model)) ? saved.model : undefined;
      const model = picked ?? keyModels?.[0] ?? (isThirdParty(pr.kind) ? undefined : providerModels(pr)[0]);
      let env: Record<string, string> = {};
      let args = base.args;
      let keyVars: string[];
      // The default the general page shows: the key's model; an official key without one keeps the agent's own.
      const profileModel = model ?? (isThirdParty(pr.kind) ? undefined : base.model);
      if (b === "claude" || b === "claude-cli") {
        keyVars = [at.official || pr.kind === "anthropic" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"];
        if (!at.official) env.ANTHROPIC_BASE_URL = at.url;
        if (model) {
          env.ANTHROPIC_MODEL = model;
          if (pr.kind !== "anthropic") Object.assign(env, { ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model });
        }
        if (pr.kind !== "anthropic") {
          env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
          // A third party's short rate limits: give up after a few tries so the run can move on, not
          // after Claude Code's own ten (minutes of silence). The relay already waits out short ones.
          env.CLAUDE_CODE_MAX_RETRIES = "3";
        }
      } else if (b === "codex" || b === "codex-cli") {
        if (at.official) keyVars = ["CODEX_API_KEY", "OPENAI_API_KEY"];
        else {
          keyVars = ["OMEM_AI_KEY"];
          const provider = { name: pr.name || pr.id, base_url: at.url, env_key: "OMEM_AI_KEY", wire_api: "responses" };
          if (!relayed) env.OMEM_AI_BASE_URL = at.url;
          if (b === "codex") Object.assign(env, { MODEL_PROVIDER: "omem-key", CODEX_CONFIG: JSON.stringify({ model_provider: "omem-key", model_providers: { "omem-key": provider } }) });
          else args = [...base.args, "-c", `model_provider="omem-key"`, "-c", `model_providers.omem-key={${Object.entries(provider).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",")}}`];
        }
      } else {
        // OpenCode: one provider of its own and the model, nothing written to its config files.
        keyVars = ["OMEM_AI_KEY"];
        const name = model || (fmt === "openai" && direct.official ? builtinProfiles.find((p) => p.id === "codex")?.model : undefined);
        if (!name) continue;
        const npm = fmt === "anthropic" ? "@ai-sdk/anthropic" : direct.official ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible";
        const baseURL = fmt === "anthropic" ? `${at.url}/v1` : at.url;
        if (!relayed) env.OMEM_AI_BASE_URL = at.url;
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: `omem-key/${name}`, provider: { "omem-key": { npm, name: pr.name || pr.id, options: { baseURL, apiKey: "{env:OMEM_AI_KEY}" }, models: { [name]: {} } } } });
      }
      out.push({ ...base, id: `${b}@${pr.id}`, name: label, aliases: saved?.aliases, args, model: profileModel, effort: saved?.effort ?? base.effort, env: { ...base.env, ...env }, keyRef: pr.id, keyVars, ...(relayed ? { keyRelay: true } : {}), ...(keyModels ? { keyModels } : {}), source: `key:${pr.id}` });
    }
  }
  return out;
}

/** A device's agent: this omem's own `peer acp` bridge is the command (core/peer-acp.ts). */
export function peerProfile(p: AgentProfile): AgentProfile {
  const here = dirname(fileURLToPath(import.meta.url));
  const js = resolve(here, "../cli.js");
  const cli = existsSync(js) ? js : resolve(here, "../cli.ts");
  return { ...p, transport: "acp", command: process.execPath, args: [cli, "peer", "acp", p.peer!.id, p.peer!.agent], source: p.source ?? `peer:${p.peer!.id}:${p.peer!.agent}` };
}
