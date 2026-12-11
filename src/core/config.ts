import { telemetryGrant } from "../plugins/telemetry-schema.ts";
import { modulesSchema } from "../kernel/modules/switch.ts";
import { markSecretsChanged } from "./secret-revision.ts";
import { databaseSchema, databaseSelection } from "./sql-driver/config.ts";
import { jsonPathPattern } from "./json-path.ts";
import { classSchema, emptyGroups, groupsSchema, policySchema } from "./ai-policy-schema.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { acpCatalog, catalogProfile, referencedPluginProfiles, upgradeProfileArgs } from "../agents/catalog.ts";
import { omemHome } from "./home.ts";
import { systemZone, validZone } from "./util.ts";
import { DECISION_SCENES, decisionThresholdDefaults } from "./decision-scenes.ts";
import { relayUrl } from "./ai-relay-addr.ts";
import { protectedCommandsSchema } from "./protected-commands.ts";
import { isIP } from "node:net";

/**
 * What a cloud backend may be allowed to call over HTTP: a few read tools, and the tools a study stage
 * hands its result in with (they only reach a run whose own tool list already has them: a study stage).
 */
export const cloudToolNames = ["search", "read_source", "read_page", "read_item", "read_ledger", "propose_directions", "trial_report", "record_finding", "close_direction", "stage_report"] as const;
export const cloudToolsSchema = z.object({
  enabled: z.boolean().default(false),
  git: z.boolean().default(false),
  gitMaxInputMB: z.number().int().min(1).max(1024).default(50),
  /**
   * The address may be on the internal network over plain http (`webUrl` such as http://10.0.0.5:4317):
   * for a cloud that runs inside the same network. The probe still has to succeed and be confirmed.
   */
  privateAddress: z.boolean().default(false),
  tools: z.array(z.enum(cloudToolNames)).max(cloudToolNames.length).default(["search", "read_source"]),
  ttlMinutes: z.number().int().min(1).max(30).default(15).describe("云端工具凭据的续期窗口（分钟）。运行仍在执行时可续期，运行结束即作废"),
  maxCalls: z.number().int().min(1).max(100).default(32),
  backends: z.array(z.string().min(1)).max(100).default([]),
  credentialIn: z.enum(["channel", "message"]).default("channel"),
});
const networkUrl = z.string().url().refine((s) => {
  try { const u = new URL(s); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
}, "地址须为 HTTP(S)，不能带账号和密码");
export const networkPolicySchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  name: z.string().trim().min(1).max(80),
  backends: z.array(z.string().min(1)).min(1).max(100),
  connection: z.discriminatedUnion("type", [z.object({ type: z.literal("system") }), z.object({ type: z.literal("proxy"), url: networkUrl })]).default({ type: "system" }),
  watch: z.object({ interface: z.string().trim().min(1).max(100).optional() }).default({}),
  probe: z.object({
    url: networkUrl,
    format: z.enum(["cloudflare-trace", "json"]).default("cloudflare-trace"),
    ipField: z.string().min(1).max(100).default("ip"),
    countryField: z.string().min(1).max(100).default("country_code"),
    timeoutMs: z.number().int().min(200).max(30000).default(3000),
    maxAgeSeconds: z.number().int().min(60).max(86400).default(3600),
  }),
  require: z.object({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250).default([]), ips: z.array(z.string().refine((s) => !!isIP(s), "请输入有效的 IP 地址")).max(100).default([]) }).default({ countries: [], ips: [] }),
  ipv6: z.object({
    enabled: z.boolean().default(false),
    doh: z.array(networkUrl.refine((s) => new URL(s).protocol === "https:", "DoH 须使用 HTTPS")).max(5).default(["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"]),
  }).default({ enabled: false, doh: ["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"] }),
  dns: z.object({
    enabled: z.boolean().default(false),
    expectedServers: z.array(z.string().refine((s) => !!isIP(s), "请输入 DNS 服务器的 IP 地址")).max(20).default([]),
    mihomoConfig: z.string().trim().min(1).max(4096).optional(),
  }).default({ enabled: false, expectedServers: [] }),
  onFailure: z.enum(["stop-and-fallback", "restrict-new"]).default("stop-and-fallback"),
});
export type NetworkPolicy = z.infer<typeof networkPolicySchema>;
const networkPoliciesSchema = z.array(networkPolicySchema).max(50).default([]).superRefine((list, ctx) => {
  const ids = new Set<string>(), backends = new Set<string>();
  for (const [i, p] of list.entries()) {
    if (ids.has(p.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: "网络条件的编号重复" });
    ids.add(p.id);
    for (const id of p.backends) {
      if (backends.has(id)) ctx.addIssue({ code: "custom", path: [i, "backends"], message: `后端 ${id} 只能绑定一份网络条件` });
      backends.add(id);
    }
  }
});

export const workDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  const ms = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}, "日期须为有效的 YYYY-MM-DD");
const workTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, "时间须为 HH:mm，24:00 只能作结束时间");
const workRange = z.object({ from: workTime, to: workTime }).strict().refine(r => r.from < r.to, "开始时间须早于结束时间");
const workBreak = z.object({ from: workTime, to: workTime, name: z.string().trim().min(1).max(80).optional() }).strict().refine(r => r.from < r.to, "开始时间须早于结束时间");
const holidayUrl = z.string().max(2048).refine(s => {
  try { const u = new URL(s.replaceAll("{year}", "2026")); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch { return false; }
}, "来源须为不带账号密码的 HTTP(S) 地址");
export const holidaySourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("json"), url: holidayUrl, format: z.enum(["holiday-cn", "list"]) }).strict().refine(s => s.format !== "holiday-cn" || s.url.includes("{year}"), "holiday-cn 地址须包含 {year}"),
  z.object({ kind: z.literal("ics"), url: holidayUrl }).strict(),
  z.object({ kind: z.literal("nager"), country: z.string().regex(/^[A-Z]{2}$/) }).strict(),
]);
export type HolidaySource = z.infer<typeof holidaySourceSchema>;
export const workCalendarSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), name: z.string().trim().min(1).max(80),
  timeZone: z.string().max(100).refine(validZone, "时区须为有效的 IANA 名称").optional(),
  days: z.array(z.number().int().min(1).max(7)).max(7).refine(ds => new Set(ds).size === ds.length, "星期不能重复"),
  hours: z.array(workRange).max(24), breaks: z.array(workBreak).max(24),
  holidays: z.object({ sources: z.array(holidaySourceSchema).max(10), add: z.array(workDateSchema).max(1000), remove: z.array(workDateSchema).max(1000) }).strict(),
}).strict();
export type WorkCalendar = z.infer<typeof workCalendarSchema>;
/** `preview.ports` read: `"4400-4419"` or one port; null when it is not a usable range (below 1024, reversed, over 1000 ports). */
export function parsePortRange(raw: string | undefined | null): { from: number; to: number } | null {
  const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(raw ?? "");
  if (!m) return null;
  const from = Number(m[1]), to = Number(m[2] ?? m[1]);
  if (from < 1024 || to > 65535 || to < from || to - from >= 1000) return null;
  return { from, to };
}

export function defaultWorkHours() {
  return { default: "duty", calendars: [
    { id: "duty", name: "值班时间", days: [1, 2, 3, 4, 5], hours: [{ from: "10:00", to: "21:00" }], breaks: [{ from: "12:00", to: "14:00", name: "午休" }, { from: "18:00", to: "19:00", name: "晚饭" }], holidays: { sources: [{ kind: "json" as const, url: "https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json", format: "holiday-cn" as const }], add: [], remove: [] } },
    { id: "natural", name: "自然时间", days: [1, 2, 3, 4, 5, 6, 7], hours: [{ from: "00:00", to: "24:00" }], breaks: [], holidays: { sources: [], add: [], remove: [] } },
  ] };
}
export const workHoursSchema = z.object({ default: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), calendars: z.array(workCalendarSchema).min(1).max(10) }).strict().superRefine((w, ctx) => {
  if (new Set(w.calendars.map(c => c.id)).size !== w.calendars.length) ctx.addIssue({ code: "custom", path: ["calendars"], message: "口径 id 不能重复" });
  if (!w.calendars.some(c => c.id === w.default)) ctx.addIssue({ code: "custom", path: ["default"], message: "默认口径不存在" });
});

/** Agents that can run with an API key (`ai.providers`) instead of the login on this machine. */
export const AI_KEY_BACKENDS = ["claude", "claude-cli", "codex", "codex-cli", "opencode"] as const;
export type KeyBackend = (typeof AI_KEY_BACKENDS)[number];
const aiMinuteLimits = {
  rpm: z.number().int().positive().optional().describe("每分钟最多发出的请求数"),
  tpm: z.number().int().positive().optional().describe("每分钟输入和输出的 token 总数"),
};
type ApiFormat = "openai" | "anthropic";
/** The API format each of them speaks: OpenCode either (OpenAI's first). */
const BACKEND_FORMATS: Record<KeyBackend, ApiFormat[]> = { claude: ["anthropic"], "claude-cli": ["anthropic"], codex: ["openai"], "codex-cli": ["openai"], opencode: ["openai", "anthropic"] };
type ProviderAddr = { url: string; official: boolean };
/** Volcengine Ark's public OpenAI-shaped address (Beijing region). */
export const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";
/**
 * Where a provider takes each API format: OpenAI and Anthropic keys their own vendor's (official
 * unless `baseUrl` says otherwise); a third-party (`openai-compatible`) key its OpenAI-shaped
 * `baseUrl` and, when known, its Anthropic-shaped `anthropicUrl`. Other kinds run no backend.
 */
export function providerFormats(pr: { kind: string; baseUrl?: string; anthropicUrl?: string }): Partial<Record<ApiFormat, ProviderAddr>> {
  const trim = (u: string) => u.replace(/\/+$/, "");
  if (pr.kind === "openai") return { openai: { url: trim(pr.baseUrl ?? "https://api.openai.com/v1"), official: !pr.baseUrl } };
  if (pr.kind === "anthropic") return { anthropic: { url: trim(pr.baseUrl ?? "https://api.anthropic.com"), official: !pr.baseUrl } };
  // Ark: the Anthropic-shaped API sits beside the OpenAI one (…/api/v3 → …/api/compatible).
  if (pr.kind === "ark") {
    const openai = trim(pr.baseUrl ?? ARK_BASE);
    // Not a vendor's own API even at its default address: Codex and Claude Code go there as to any third party.
    return { openai: { url: openai, official: false }, anthropic: { url: trim(pr.anthropicUrl ?? openai.replace(/\/v3$/, "/compatible")), official: false } };
  }
  if (pr.kind === "openai-compatible") return { ...(pr.baseUrl ? { openai: { url: trim(pr.baseUrl), official: false } } : {}), ...(pr.anthropicUrl ? { anthropic: { url: trim(pr.anthropicUrl), official: false } } : {}) };
  return {};
}
/** The backends a provider's key can run: those speaking a format it has an address for. */
export function keyBackendsOf(pr: { kind: string; baseUrl?: string; anthropicUrl?: string }): KeyBackend[] {
  const formats = providerFormats(pr);
  return AI_KEY_BACKENDS.filter((b) => BACKEND_FORMATS[b].some((f) => formats[f]));
}

/** A folder under the account folder: relative, no `..`, no placeholder. */
const accountRel = z.string().min(1).max(200).refine((s) => !/^([\\/]|~|[A-Za-z]:)/.test(s) && !s.split(/[\\/]/).includes("..") && !s.includes("{home}") && !s.includes("$"), "写账号目录下的相对路径（不能以 / 或 ~ 开头，不能有 .. 和 {home}）");
const accountPattern = z.string().min(1).max(500).refine((s) => {
  try { new RegExp(s); return true; } catch { return false; }
}, "不是有效的正则表达式");
/** No `{home}` outside the values of `env`. */
const noHome = z.string().refine((s) => !s.includes("{home}"), "{home} 只能写在 env 的值里");
/**
 * An env value of a user's account: under `{home}` (the account folder), or a plain value. An absolute
 * path, `~` or a variable would point outside the account folder, into the service's own HOME.
 */
const accountEnvValue = z.string().max(500).refine((v) => {
  if (v.startsWith("{home}")) return !v.slice(6).split(/[\\/]/).includes("..") && !v.slice(6).includes("{home}") && (v.length === 6 || /^[\\/]/.test(v.slice(6)));
  return !v.includes("{home}") && !/^([\\/]|~|[A-Za-z]:[\\/])/.test(v) && !v.includes("$");
}, "env 的值要么在 {home} 下（{home}/…），要么是普通值：不能写绝对路径、~ 或 ${…}（本机的安装放 mounts）");
/**
 * Each omem user's own account of a backend (docs/v2/agent-accounts.md §2), the same fields as the
 * catalog's `account` (agents/catalog.ts AccountSpec). Unknown keys are refused.
 */
export const accountSpecSchema = z
  .object({
    cli: noHome.pipe(z.string().min(1).max(500)).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "变量名只能用字母、数字和下划线"), accountEnvValue).default({}),
    dirs: z.array(accountRel).max(20).optional(),
    mounts: z.array(noHome.pipe(z.string().min(1).max(500))).max(20).optional(),
    owns: z.array(accountRel).min(1, "owns 至少写一个：退出时删掉这个后端在账号目录里的哪些东西").max(20),
    login: z.object({ args: z.array(noHome).max(20), url: accountPattern, code: accountPattern.optional(), input: accountPattern.optional(), qrArgs: z.array(noHome).min(1).max(20).optional(), timeoutMs: z.number().int().min(30_000).max(3_600_000).optional() }).strict().optional(),
    status: z.object({ args: z.array(noHome).max(20), user: accountPattern.optional() }).strict().optional(),
    logout: z.object({ args: z.array(noHome).max(20) }).strict().optional(),
    tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional(),
  })
  .strict();

export const agentProfileSchema = z.object({
  id: z.string().min(1),
  aliases: z.array(z.string().trim().min(1).max(120).regex(/^[^/\s]+$/, "命令别名须是一个不带斜杠的词")).max(100).optional(),
  name: z.string().optional(),
  /**
   * acp: Agent Client Protocol over stdio. claude-cli / codex-cli: one-shot fallbacks. doubao: Doubao OpenAPI (cloud, no omem tools).
   * doubao-cli: the Doubao CLI on this machine (omem tools through `omem tool` in its shell; agents/doubao-cli.ts).
   */
  transport: z.enum(["acp", "claude-cli", "codex-cli", "doubao", "doubao-cli"]),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Same executable, followed by these arguments and the session id; fallback when ACP has no session/delete. */
  archiveArgs: z.array(z.string()).optional(),
  /** Local history format used to discover disposable helper sessions absent from ACP updates. */
  sessionHistory: z.object({ format: z.literal("codex-rollout"), root: z.string().min(1), env: z.string().optional() }).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  allowClasses: z.array(classSchema).optional(),
  /** Include the probed cloud commands for read-only work; their execution bypasses the host gate. */
  cloudCommands: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  /** Abort when the agent produces no event for this long. */
  idleTimeoutMs: z.number().int().positive().default(600_000),
  /** While the agent runs a command (an `execute` tool call) whose processes keep working, silence is allowed up to this long; default 2 hours. */
  commandIdleTimeoutMs: z.number().int().positive().optional(),
  /** Cloud turn total limit, including reconnects and polling; default two hours. */
  runTimeoutMs: z.number().int().positive().optional(),
  /**
   * The account behind it: profiles with the same source (an ACP agent and its CLI fallback) share
   * one quota, so they share capacity and are never offered as two separate choices.
   */
  source: z.string().optional(),
  /** Catalog entry describing local state, independent of billing. */
  stateLayout: z.string().optional(),
  plugin: z.string().optional(),
  /** An ACP agent of another device (core/peer-acp.ts): runs there, tools stay here. command/args are filled in. */
  peer: z.object({ id: z.string().min(1), agent: z.string().min(1) }).optional(),
  /** Runs with the API key of this AI provider (`ai.providers`, key in secrets/ai-keys.json; core/ai-keys.ts). */
  keyRef: z.string().optional(),
  /** The environment variables that key goes in at launch (set by `keyedProfiles`). */
  keyVars: z.array(z.string()).optional(),
  /** Reaches the provider through omem's relay (core/ai-relay.ts): those variables get the relay's token, not the key. */
  keyRelay: z.boolean().optional(),
  /**
   * A third party's key: the models this backend may run on, from the key (`keyedProfiles`). The
   * model goes in at launch (`keyedModelEnv`, catalog.ts launchConfig, the CLI's --model), not
   * through the agent's own model list, which knows only its vendor's models.
   */
  keyModels: z.array(z.string()).optional(),
  /** Another login of the owner's (agents/login-slots.ts): the folder its `env` points the backend's login at. */
  loginDir: z.string().optional(),
  /**
   * Each omem user can run it with an account of their own (docs/v2/agent-accounts.md §2), like the
   * catalog's backends: keyed by its source (`source`, else its id). Not for a device's agent or an API key.
   */
  account: accountSpecSchema.optional(),
});
export type AgentProfile = z.infer<typeof agentProfileSchema>;

/** Feishu emoji_type names by what they say about an answer (checked against real events; `feedback.emoji`). */
export const DEFAULT_FEEDBACK_EMOJI = {
  positive: ["THUMBSUP", "APPLAUSE", "PRAISE", "AWESOMEN", "FINGERHEART", "HEART", "MUSCLE", "Fire", "HUNDRED", "100", "LGTM"],
  negative: ["ThumbsDown", "CrossMark", "FACEPALM", "SPEECHLESS", "WHAT", "DIZZY", "ERROR"],
  ack: ["OK", "DONE", "Get", "CheckMark", "JIAYI", "OnIt", "Yes"],
};

export const roleNames = [
  "supervisor",
  "commit-claim",
  "item-follow",
  "flow-reconcile",
  "assistant",
  "researcher",
  "ingest",
  "archivist",
  "archive-rule-writer",
  "ai-policy-writer",
  "wiki-planner",
  "wiki-writer",
  "wiki-linter",
  "wiki-organizer",
  "wiki-checker",
  "heartbeat",
  "dreamer",
  "coder",
  "reviewer",
  "tutor",
  "brief",
  "curator",
  "triager",
  "distiller",
  "distill-scout",
  "file-scout",
  "miss-scout",
  "asks-writer",
  "summarizer",
  "memory-reviewer",
  "note-reviewer",
  "memory-organizer",
  "skill-organizer",
  "coach",
  "gatekeeper",
  "front-desk",
  "pair-scout",
  "pair-checker", "pair-watcher",
  "guest",
  "review-business",
  "review-arch",
  "review-style",
  "review-history",
  "review-simplify",
  "review-lead",
  "replay-judge",
  "eval-judge",
  "kb-scout",
  "req-splitter",
  "business-analyst",
  "tech-designer",
  "mention-triage",
  "work-state",
  "listen-coach",
  "outcome-reviewer",
  "first-look",
  "tab-organizer",
  "listen-triage",
] as const;
export type RoleName = (typeof roleNames)[number];

/**
 * The built-in roles by what they are for, in the order the Agent page lists them. Every role is in
 * exactly one group (test/role-groups.test.ts); a new role goes into the group of its use.
 */
export const roleGroups: readonly { id: string; title: string; roles: readonly RoleName[] }[] = [
  { id: "research", title: "调研", roles: ["researcher"] },
  { id: "chat", title: "对话与代答", roles: ["assistant", "front-desk", "pair-scout", "pair-checker", "pair-watcher", "gatekeeper", "guest", "first-look", "mention-triage", "listen-triage", "summarizer", "tab-organizer"] },
  { id: "work", title: "事项与流程", roles: ["heartbeat", "brief", "item-follow", "flow-reconcile", "commit-claim", "work-state", "supervisor"] },
  { id: "code", title: "编码与评审", roles: ["req-splitter", "business-analyst", "tech-designer", "coder", "reviewer", "review-lead", "review-business", "review-arch", "review-history", "review-simplify", "review-style"] },
  { id: "intake", title: "采集与归档", roles: ["ingest", "archivist", "archive-rule-writer", "triager", "curator", "kb-scout", "note-reviewer"] },
  { id: "wiki", title: "Wiki", roles: ["wiki-planner", "wiki-writer", "wiki-checker", "wiki-linter", "wiki-organizer", "distiller", "distill-scout", "file-scout", "miss-scout", "asks-writer", "tutor"] },
  { id: "memory", title: "记忆与技能", roles: ["dreamer", "memory-reviewer", "memory-organizer", "skill-organizer"] },
  { id: "improve", title: "复盘与改进", roles: ["coach", "listen-coach", "replay-judge", "eval-judge", "outcome-reviewer", "ai-policy-writer"] },
];

export const roleGroupOf = (name: string) => roleGroups.find((g) => (g.roles as readonly string[]).includes(name));

/**
 * Roles whose job is keeping the knowledge in order (taking material in, writing and checking pages,
 * reviewing and filing memories). When they look memories up it is to avoid writing one twice, not to
 * answer with it, so recall accounting keeps them apart (memory/recall-stats.ts) and their runs are
 * not handed memories unasked (runner.ts).
 */
export const upkeepRoles: ReadonlySet<string> = new Set<RoleName>([
  "ingest", "archivist", "archive-rule-writer", "wiki-planner", "wiki-writer", "wiki-linter", "wiki-organizer", "wiki-checker",
  "asks-writer", "dreamer", "curator", "triager", "distiller", "summarizer", "memory-reviewer", "note-reviewer", "memory-organizer", "skill-organizer", "item-follow", "coach",
  "replay-judge", "eval-judge", "kb-scout", "req-splitter", "tutor", "work-state", "pair-scout", "pair-checker", "pair-watcher",
]);

/**
 * Nightly replay (src/agents/replay.ts, docs/v2/replay.md). Signals a past run shows, and the axes a
 * variant arm may change: retrieval (R1 deep search, R2 related spaces, R3 a research profile), source
 * levels (S1 focus+reference only, S2 ignore too), memories (M1 without the ones the run touched, M2
 * none, M3 without digest-written experience), the Wiki (W1 no pages, W2 pages first), the model
 * (A1 one step down, A2 one step up). `random` picks any axis that applies (a control).
 */
export const REPLAY_SIGNALS = ["negative", "correction", "notFound", "timeout", "slow", "normal", "positive"] as const;
export const REPLAY_AXES = ["R1", "R2", "R3", "S1", "S2", "M1", "M2", "M3", "W1", "W2", "A1", "A2", "K1"] as const;
export type ReplaySignal = (typeof REPLAY_SIGNALS)[number];
export type ReplayAxis = (typeof REPLAY_AXES)[number];
export const DEFAULT_REPLAY_TASK_TYPES = ["事实查询", "汇总计数", "代码路径", "时间线与变化", "排查", "写作"];
export const DEFAULT_REPLAY_PLAN: Record<ReplaySignal, (ReplayAxis | "random")[]> = {
  negative: ["M1", "K1", "S1", "W1", "A2"],
  correction: ["M1", "K1", "S1", "W1", "A2"],
  notFound: ["S2", "R2", "R1", "R3", "A2"],
  timeout: ["A1"],
  slow: ["K1", "A1", "M3"],
  normal: ["K1", "A1"],
  positive: ["random"],
};
const replayAxes = z.array(z.enum([...REPLAY_AXES, "random"])).max(14);
const replayPlanSchema = z.object(Object.fromEntries(REPLAY_SIGNALS.map((s) => [s, replayAxes.default(DEFAULT_REPLAY_PLAN[s])])) as Record<ReplaySignal, z.ZodDefault<typeof replayAxes>>);

export const excludedReviewModelsSchema = z.array(z.string().trim().min(1).max(128)).max(32).optional();

/** Light = today's single reviewer; heavier tiers add independent checks for larger changes. */
export function defaultReviewTiers() {
  return [
    { id: "full", name: "完整", guide: "", checks: ["reviewer", "review-simplify", "review-arch", "review-business", "review-history", "review-style"], maxRounds: 3, lead: true, confirmPlan: true, rotateModels: false,
      when: { any: [{ field: "change.repos", op: "gte", value: 2 }, { field: "change.lines", op: "gte", value: 600 }, { field: "change.paths", op: "contains", value: "migration" }] } },
    { id: "standard", name: "标准", guide: "", checks: ["reviewer", "review-simplify", "review-business"], maxRounds: 3, lead: true, confirmPlan: false, rotateModels: false,
      when: { any: [{ field: "change.lines", op: "gte", value: 80 }, { field: "change.files", op: "gte", value: 3 }] } },
    { id: "light", name: "轻", guide: "", checks: ["reviewer"], maxRounds: 3, lead: false, confirmPlan: false, rotateModels: false, when: null },
  ];
}

/**
 * One command rule (docs/v2/command-gate.md). `approver`: `owner`, `user:<omem user id>`,
 * `lark:<Feishu name or email>`, or `run` (the run names one of `approvers` in OMEM_APPROVER).
 */
export const commandRuleSchema = z
  .object({
    command: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, "命令名只能是可执行文件名（字母、数字、. _ + -），不带路径"),
    args: z.string().max(2000).default(""),
    action: z.enum(["approve", "deny", "allow"]).default("approve"),
    approver: z.string().trim().max(200).default("owner"),
    approvers: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
    waitSeconds: z.number().int().min(5).max(300).default(90),
    expireHours: z.number().min(0.1).max(168).default(24),
    reuse: z.enum(["once", "window"]).default("once"),
    note: z.string().max(1000).default(""),
  })
  .superRefine((r, ctx) => {
    try {
      new RegExp(r.args);
    } catch (e) {
      ctx.addIssue({ code: "custom", path: ["args"], message: `参数模式不是有效的正则：${(e as Error).message}` });
    }
    if (!/^(owner|caller|run|user:.+|lark:.+)$/.test(r.approver)) ctx.addIssue({ code: "custom", path: ["approver"], message: "审批人要写 owner、caller、run、user:<用户 id> 或 lark:<名字或邮箱>" });
    for (const a of r.approvers) if (!/^(owner|user:.+|lark:.+)$/.test(a)) ctx.addIssue({ code: "custom", path: ["approvers"], message: `名单里的「${a}」要写 owner、user:<用户 id> 或 lark:<名字或邮箱>` });
  });
export type CommandRule = z.infer<typeof commandRuleSchema>;

const pattern = z.string().max(2000).refine(s => { try { new RegExp(s); return true; } catch { return false; } }, "无效的正则表达式");
const names = z.array(z.string().min(1).max(200)).max(200);
export const jsonPattern = z.object({ jsonPath: z.string().max(500).regex(jsonPathPattern), regex: pattern }).strict();
export const operationScopeSchema = z.object({ members: names.optional(), roles: names.optional(), spaces: names.optional(), backends: names.optional(),
  skill: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional() }).strict();
export const operationRuleSchema = z.object({
  id: z.string().min(1).max(200), revision: z.number().int().positive(), enabled: z.boolean(), title: z.string().max(1000).optional(),
  scope: operationScopeSchema.optional(),
  match: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("command"), executable: z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/), subcommand: names.optional(),
      argv: z.array(z.object({ index: z.number().int().nonnegative(), regex: pattern })).max(100).optional(), argsRegex: pattern.optional() }).strict(),
    z.object({ kind: z.literal("http"), source: z.enum(["agent", "executor", "browser"]).optional(), methods: names.optional(), host: z.string().max(255).regex(/^(?:\*\.)?[a-zA-Z0-9.-]+$/), pathRegex: pattern.optional(), body: jsonPattern.optional() }).strict(),
    z.object({ kind: z.literal("file"), operations: z.array(z.enum(["read","write","delete","rename"])).min(1), pathRegex: pattern }).strict(),
    z.object({ kind: z.literal("tool"), server: z.string().optional(), name: z.string().min(1), args: z.array(jsonPattern).max(100).optional() }).strict(),
  ]),
  action: z.enum(["allow","deny","approve","log"]),
  whenPresent: z.enum(["ask", "default"]).optional(),
  recording: z.object({ id: z.string(), requestId: z.string(), step: z.number().int().nullable() }).optional(),
  approval: z.object({ approver: z.string().regex(/^(owner|caller|run|user:.+|lark:.+)$/).optional(), waitSeconds: z.number().int().min(1).max(300).optional(),
    expiresSeconds: z.number().int().min(1).max(604800).optional(), approvers: names.optional(), reuse: z.enum(["once","window"]).optional() }).optional(),
  pack: z.object({ name: z.string(), version: z.string(), ruleId: z.string() }).optional(),
});
export type OperationRule = z.infer<typeof operationRuleSchema>;
export const operationRulesSchema = z.array(operationRuleSchema).max(200).refine(rs => new Set(rs.map(r => r.id)).size === rs.length, "规则 id 重复");
export function migrateCommands(rules: CommandRule[]): OperationRule[] {
  return rules.map((r, i) => ({ id: `command-${i+1}`, revision: 1, enabled: true, title: r.note,
    match: { kind: "command", executable: r.command, argsRegex: r.args }, action: r.action,
    approval: { approver: r.approver, approvers: r.approvers, waitSeconds: r.waitSeconds, expiresSeconds: Math.round(r.expireHours*3600), reuse: r.reuse } }));
}
export function legacyCommand(r: OperationRule): CommandRule | undefined {
  const m = r.match;
  if (m.kind !== "command" || !r.enabled || r.scope || r.pack || m.argv || m.subcommand || r.action === "log" || (r.approval?.waitSeconds ?? 90)<5 || (r.approval?.expiresSeconds ?? 86400)<360) return;
  return { command: m.executable, args: m.argsRegex ?? "", action: r.action, note: r.title ?? "", approver: r.approval?.approver ?? "owner",
    approvers: r.approval?.approvers ?? [], waitSeconds: r.approval?.waitSeconds ?? 90, expireHours: (r.approval?.expiresSeconds ?? 86400)/3600, reuse: r.approval?.reuse ?? "once" };
}

export const capturePolicy = z.enum(["ingest", "involved", "store", "skip"]);
export type CapturePolicy = z.infer<typeof capturePolicy>;

const outletSetting = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/),
  minUrgency: z.enum(["later", "normal", "urgent"]).default("later"),
  askKinds: z.array(z.string().min(1).max(100)).max(64).default(["question"]),
}).strict();
export const outletSettings = z.array(outletSetting).max(64).refine(xs => new Set(xs.map(x => x.id)).size === xs.length, "出口重复");
export const egressSchema = z.object({
  mode: z.enum(["strict-only", "all-sandboxed", "off"]).default("strict-only"),
  default: z.enum(["allow","approve","deny"]).default("allow"),
  tunnelWhenUnsure: z.enum(["allow","approve","deny"]).default("allow"),
  inspect: z.array(z.string().max(253).regex(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i)).max(32).default([]),
  waitSeconds: z.number().int().min(1).max(300).default(90),
});

// Search API providers receive query text and the passages being indexed or ranked.
export const searchApiFields = {
  // Any http(s) address: a model server on localhost or the LAN is as usual as a hosted one.
  url: z.url({ protocol: /^https?$/ }).optional(),
  keyRef: z.string().min(1).optional(),
  apiKeyEnv: z.string().default("OPENAI_API_KEY"),
  timeoutMs: z.number().int().min(1).max(120_000).default(5000),
};

export const sandboxPaths = z.array(z.string().trim().min(1).max(1024)).max(32);
const sandboxRunKinds = z.array(z.string().trim().min(1).max(100)).max(64);
export const ownSandboxSchema = z.object({
  mode: z.enum(["off", "prefer", "require"]).default("off"),
  writable: sandboxPaths.default([]),
  hidden: sandboxPaths.default([]),
  loginPaths: sandboxPaths.optional(),
  includeKinds: sandboxRunKinds.optional(),
  excludeKinds: sandboxRunKinds.optional(),
}).strict();
export const fullAccessMode = z.enum(["per-role", "sandboxed", "all"]);

export const supervisorAiSchema = z.object({
  profile: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional(),
});

export const sessionOthersSchema = z.enum(["follow", "material", "separate"]);
export type SessionOthers = z.infer<typeof sessionOthersSchema>;

const scoutLimits = (batch: number) => z.object({
  /** 一次核查运行交多少条线索。 */
  batch: z.number().int().min(1).max(50).default(batch),
  /** 一天最多几次核查运行；0 是停掉。 */
  perDay: z.number().int().min(0).max(500).default(60),
  /** 同时最多几次。 */
  parallel: z.number().int().min(1).max(8).default(3),
}).default(() => ({ batch, perDay: 60, parallel: 3 }));
export const distillLimitsSchema = z.object({
  writing: z.object({
    /** 一天最多几批写作；0 是停掉。 */
    runsPerDay: z.number().int().min(0).max(200).default(8),
    /** 一批最多几条提名（页面、经验、查法、工作文件）。 */
    batch: z.number().int().min(1).max(50).default(10),
    /** 口径类一批最多几条。 */
    dataBatch: z.number().int().min(1).max(100).default(25),
    /** 一批最多写几个页面，多出来的留给下一批。 */
    pagesPerBatch: z.number().int().min(1).max(12).default(4),
  }).default(() => ({ runsPerDay: 8, batch: 10, dataBatch: 25, pagesPerBatch: 4 })),
  /** 按核查角色的运行类型：distill-scout 核查口径线索，file-scout 核查以前写的工作文件。 */
  scouts: z.object({ "distill-scout": scoutLimits(20), "file-scout": scoutLimits(8) })
    .default(() => ({ "distill-scout": { batch: 20, perDay: 60, parallel: 3 }, "file-scout": { batch: 8, perDay: 60, parallel: 3 } })),
  /** 补提名：给以前的事回头提名。 */
  backfill: z.object({
    runsPerDay: z.number().int().min(0).max(100).default(6),
    batch: z.number().int().min(1).max(50).default(15),
  }).default(() => ({ runsPerDay: 6, batch: 15 })),
});
export type DistillLimits = z.infer<typeof distillLimitsSchema>;

export const pairScoutSchema = z.object({
  enabled: z.boolean().default(false),
  deliver: z.enum(["hold", "followup"]).default("followup"),
  budgetSeconds: z.number().int().min(10).max(600).default(60),
  holdSeconds: z.number().int().min(0).max(600).default(30),
  maxNotes: z.number().int().min(1).max(8).default(3),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
}).refine(s => s.holdSeconds <= s.budgetSeconds, { path: ["holdSeconds"], message: "回答等待时间不能超过帮查时限" });
export type PairScoutSettings = z.infer<typeof pairScoutSchema>;

export const webSearchSchema = z.object({
  providers: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), enabled: z.boolean().default(false),
    dailyCap: z.number().int().nonnegative().optional(), monthlyCap: z.number().int().nonnegative().optional() }).strict()).max(50)
    .refine(xs => new Set(xs.map(x => x.id)).size === xs.length, "提供方重复").default([]),
  order: z.object({ general: z.array(z.string()).max(50).default([]), code: z.array(z.string()).max(50).default([]),
    academic: z.array(z.string()).max(50).default([]), news: z.array(z.string()).max(50).default([]) }).default(() => ({ general: [], code: [], academic: [], news: [] })),
  blockTerms: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  members: z.enum(["off", "search", "all"]).default("search"),
  research: z.object({ perTaskUsd: z.number().nonnegative().default(1), monthlyUsd: z.number().nonnegative().default(10),
    geminiKeyRef: z.string().max(32).default(""),
    pollSeconds: z.number().int().min(5).max(300).default(15), timeoutMinutes: z.number().int().min(1).max(120).default(30) })
    .default(() => ({ perTaskUsd: 1, monthlyUsd: 10, geminiKeyRef: "", pollSeconds: 15, timeoutMinutes: 30 })),
}).strict();

export const pairCheckSchema = z.object({
  enabled: z.boolean().default(false),
  deliver: z.enum(["hold", "followup"]).default("followup"),
  budgetSeconds: z.number().int().min(10).max(600).default(45),
  holdSeconds: z.number().int().min(0).max(600).default(45),
  minAnswerChars: z.number().int().min(0).max(10000).default(80),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
}).refine(s => s.holdSeconds <= s.budgetSeconds, { path: ["holdSeconds"], message: "回答等待时间不能超过检查时限" });
export type PairCheckSettings = z.infer<typeof pairCheckSchema>;
export const pairWatchSchema = z.object({
  enabled: z.boolean().default(false),
  afterMinutes: z.number().min(2).max(60).default(5),
  afterToolCalls: z.number().int().min(1).max(1000).default(40),
  everyMinutes: z.number().min(2).max(60).default(5),
  maxLooks: z.number().int().min(1).max(8).default(4),
  budgetSeconds: z.number().int().min(10).max(600).default(60),
  askOwner: z.boolean().default(false),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
});
export type PairWatchSettings = z.infer<typeof pairWatchSchema>;
export const pairDoubleSchema = z.object({
  enabled: z.boolean().default(false),
  ai: z.union([z.string().trim(), z.object({ profile: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional() }).strict()]).default(""),
  timeoutSeconds: z.number().int().min(10).max(600).default(300),
  channels: z.array(z.enum(["web", "lark-p2p", "lark-group"])).default(["web", "lark-p2p"]),
  members: z.boolean().default(false),
});
export type PairDoubleSettings = z.infer<typeof pairDoubleSchema>;
export function pairPreset(scout: boolean, check: boolean, watch = false, double = false) {
  if (watch || double) return "custom" as const;
  return check ? scout ? "steady" as const : "custom" as const : scout ? "frugal" as const : "off" as const;
}
export const pairingSchema = z.object({
  preset: z.enum(["off", "frugal", "steady", "custom"]).optional(),
  scout: pairScoutSchema.default(() => pairScoutSchema.parse({})),
  check: pairCheckSchema.default(() => pairCheckSchema.parse({})),
  watch: pairWatchSchema.default(() => pairWatchSchema.parse({})),
  double: pairDoubleSchema.default(() => pairDoubleSchema.parse({})),
}).transform(s => {
  const preset = s.preset ?? pairPreset(s.scout.enabled, s.check.enabled, s.watch.enabled, s.double.enabled);
  return { preset, scout: { ...s.scout, enabled: preset === "custom" ? s.scout.enabled : preset !== "off" },
    check: { ...s.check, enabled: preset === "custom" ? s.check.enabled : preset === "steady" },
    watch: { ...s.watch, enabled: preset === "custom" && s.watch.enabled },
    double: { ...s.double, enabled: preset === "custom" && s.double.enabled } };
});

/** Where a member's routine runs may take their AI from (items/member-routine.ts), tried in this order. */
export const MEMBER_ACCOUNT_USES = ["own", "shared", "owner"] as const;
const hhmm = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/);
const memberAssistShape = {
  /** The routine work on their own lines: the daily look, steps started by themselves, follow-ups, flow take-overs and checks, the wrap-up. */
  routine: z.boolean(),
  /** Whose AI those runs may use, in order: their own login, a shared backend (`agents.members.order` items with `use: shared`), the owner's login. */
  uses: z.array(z.enum(MEMBER_ACCOUNT_USES)).min(1).max(3).refine((u) => new Set(u).size === u.length, "账号来源不能重复"),
  /** At most this many such runs a day for the person. */
  perDay: z.number().int().min(0).max(200),
  /** Their own 关注 (stored now; phase 2 of docs/v2/team-work.md uses it). */
  listen: z.boolean(),
  /** Their own skills, read only by their own runs (agents/personal-skills.ts, docs/v2/personal-skills.md). */
  skills: z.boolean(),
  /** Their own morning card (items/today.ts), at `todayAt` (null: the owner's `notify.today.at`). */
  today: z.boolean(),
  todayAt: hhmm.nullable(),
  /** A notice with the review when a flow on one of their items ends (flows/review.ts). */
  flowReview: z.boolean(),
  /** Item notices the assistant starts by itself go to their Feishu (core/item-push.ts). */
  push: z.boolean(),
};
export const memberAssistValues = z.object({
  routine: memberAssistShape.routine.default(false),
  uses: memberAssistShape.uses.default(["own", "shared"]),
  perDay: memberAssistShape.perDay.default(12),
  listen: memberAssistShape.listen.default(false),
  skills: memberAssistShape.skills.default(false),
  today: memberAssistShape.today.default(false),
  todayAt: memberAssistShape.todayAt.default(null),
  flowReview: memberAssistShape.flowReview.default(false),
  push: memberAssistShape.push.default(false),
});
export const memberAssistOverride = z.object(memberAssistShape).partial();
export type MemberAssist = z.infer<typeof memberAssistValues>;
export type MemberAssistOverride = z.infer<typeof memberAssistOverride>;

export const configSchema = z.object({
  database: databaseSchema,
  web: z.object({ search: webSearchSchema.default(() => webSearchSchema.parse({})) }).default(() => ({ search: webSearchSchema.parse({}) })),
  browserBridge: z.object({ timeoutSeconds: z.number().int().min(1).max(600).default(120) }).default({ timeoutSeconds: 120 }),
  /**
   * Listen address. All interfaces by default, so other devices can pair with this one;
   * requests from other machines need a token (see http.ts), requests from this machine
   * do not. "localhost" keeps it to this machine only.
   */
  host: z.string().default("0.0.0.0"),
  port: z.number().int().default(4317),
  /** Optional bearer token for the HTTP API; when set, even this machine needs it. */
  token: z.string().optional(),
  /**
   * Where the owner opens the web pages from elsewhere (another device, a Feishu card), e.g.
   * http://192.0.2.10:4317 or a reverse proxy. Links to pages (#/...) become absolute with it.
   */
  webUrl: z.string().optional(),
  /**
   * An HTTPS listener beside `port`, for browsers (src/server/secure.ts): they speak HTTP/2 over it,
   * one connection for all tabs instead of six per address. `cert` / `key`: paths (relative to the
   * data directory, or `~/…`); or `selfSigned` makes one with openssl in `<data>/tls/` for this
   * machine's names and addresses, `webUrl`'s host and `hosts` (browsers warn until it is trusted).
   * The plain port keeps serving everything else (agents, the CLI, paired devices).
   */
  https: z
    .object({
      port: z.number().int().min(0).max(65535).default(4443),
      cert: z.string().optional(),
      key: z.string().optional(),
      selfSigned: z.boolean().default(false),
      hosts: z.array(z.string()).default([]),
    })
    .optional(),
  /**
   * Read-only share links that messages sent outside omem (Feishu) use for what they cite
   * (core/shares.ts); they need `webUrl`. expiryDays 0: links do not expire (revoke them in settings).
   */
  /** Per-plugin choices of the owner that are not the plugin's own settings: the nav icon. */
  /** Plugins: the nav icon the owner chose, and the ones turned off (their code does not load). */
  plugins: z.object({ telemetry: z.record(z.string(), telemetryGrant).default({}), eventSpaces: z.record(z.string(), z.array(z.string())).default({}), icons: z.record(z.string(), z.string()).default({}), disabled: z.array(z.string()).default([]) }).default({ telemetry: {}, eventSpaces: {}, icons: {}, disabled: [] }),
  remoteGrants: z.object({ defaultHours: z.number().positive().max(8760).default(2), maxHours: z.number().positive().max(8760).default(24) }).default({ defaultHours: 2, maxHours: 24 }),
  shares: z.object({ expiryDays: z.number().int().min(0).max(3650).default(0) }).default({ expiryDays: 0 }),
  /**
   * Other people logging in (src/auth, docs/v2/multi-user.md). Off: the page asks for a token as
   * before. On: a browser on another machine gets the login page; this machine and paired devices
   * stay the owner without logging in, but a request that came through a reverse proxy is not this
   * machine. Every provider in `providers` can log in and create accounts (pending until approved,
   * per `signup`); once `primary` is set only it logs in, the others are for binding.
   */
  auth: z
    .object({
      enabled: z.boolean().default(false),
      providers: z.array(z.string()).default(["lark"]),
      primary: z.string().nullable().default(null),
      signup: z.record(z.string(), z.enum(["approve", "closed", "open"])).default({}),
      sessionDays: z.number().int().min(1).max(365).default(30),
      /** Platforms offered on the account page for connecting (plugin connectors); Feishu and the login providers always are. */
      connectors: z.array(z.string()).default([]),
    })
    .default({ enabled: false, providers: ["lark"], primary: null, signup: {}, sessionDays: 30, connectors: [] }),
  /**
   * The owner's time zone (IANA name): schedules, quiet hours, daily counts and every time shown in
   * the web pages and messages. Starts as the machine's own zone; a name this runtime does not know
   * falls back to it.
   */
  timezone: z.string().default(systemZone).transform((z) => (validZone(z) ? z : systemZone())),
  workHours: workHoursSchema.default(defaultWorkHours),
  /**
   * The owner's own slash commands (设置 → 系统 → 命令; agents/commands.ts `expandShortcut`): `/name rest`
   * becomes `text rest` before anything else reads it. The text may be another command (`/agy gemini-4-neon`)
   * or words for the assistant. Names are checked against the built-in commands, backends and groups when saved.
   */
  commands: z.object({
    shortcuts: z.array(z.object({
      name: z.string().trim().min(1).max(40).regex(/^[^/\s]+$/, "快捷命令名须是一个不带斜杠的词"),
      text: z.string().trim().min(1).max(4000),
      description: z.string().trim().max(200).optional(),
    })).max(200).default([]),
    /**
     * How loosely a command word is read (agents/ai-spec.ts). `bareModel`: what `/模型名` alone may be —
     * off; `exact` the whole id or name (/gemini-4-neon); `words` also its words in any order, letters and
     * digits apart (/neon4), each word of letters at least 3 long; `prefix` also a name a model's word
     * begins with (/opus, /deepseek). `typo`: a backend name one letter off is read as that backend.
     */
    match: z.object({
      bareModel: z.enum(["off", "exact", "words", "prefix"]).default("prefix"),
      typo: z.boolean().default(true),
    }).default({ bareModel: "prefix", typo: true }),
    /** A word several backends answer to (gemini, codex…): the backend it means, before the automatic order. */
    prefer: z.record(z.string(), z.string()).default({}),
  }).default({ shortcuts: [], match: { bareModel: "prefix", typo: true }, prefer: {} }),
  language: z.string().default("zh-CN"),
  /**
   * 后台任务（含唤醒、持续跟进、有人找你、规则与会议）同时最多: runs nobody waits on (ingest, wiki, dream…,
   * and conversation turns no person started). Each model's own limit is agents.capacity.
   */
  concurrency: z.number().int().min(1).max(32).default(2),
  /** 每人的对话（有人在等的回答）同时最多: turns a person waits on, per person (runs.ts isAnswer). */
  interactiveConcurrency: z.number().int().min(1).max(16).default(4),
  dream: z.object({
    consolidate: z.object({
      min: z.number().int().min(1).default(30),
      perNight: z.number().int().min(0).default(2),
    }).default(() => ({ min: 30, perNight: 2 })),
    /**
     * The nightly firing waits for enough new material (agents/jobs.ts "dream"): fewer than `minMemories`
     * changed memories and `minSaid` things the owner said, and no shortcomings, digest experiences to
     * merge or folders to consolidate, is left for a later night, until `maxWaitDays` since the last one.
     * Running it by hand does not wait.
     */
    gate: z.object({
      minMemories: z.number().int().min(1).max(200).default(10),
      minSaid: z.number().int().min(1).max(200).default(15),
      maxWaitDays: z.number().int().min(1).max(30).default(7),
    }).default(() => ({ minMemories: 10, minSaid: 15, maxWaitDays: 7 })),
  }).default(() => ({ consolidate: { min: 30, perNight: 2 }, gate: { minMemories: 10, minSaid: 15, maxWaitDays: 7 } })),
  /**
   * New lines in a chat (agents/jobs.ts scheduleIngest): a few short ones wait `chatWaitMinutes` to be
   * read with whatever follows; `chatLines` lines or `chatChars` characters not yet read, a note with the
   * request, or a document in the same batch has the batch read within half a minute.
   */
  ingest: z.object({
    chatLines: z.number().int().min(1).max(500).default(15),
    chatChars: z.number().int().min(1).max(20000).default(500),
    chatWaitMinutes: z.number().int().min(1).max(240).default(15),
  }).default(() => ({ chatLines: 15, chatChars: 500, chatWaitMinutes: 15 })),
  pairing: pairingSchema.default(() => pairingSchema.parse({})),
  sessions: z
    .object({
      others: sessionOthersSchema.default("follow"),
      turnContextChars: z.number().int().min(256).default(1800),
      /** Keep a thread's agent process alive this long after a reply (ACP agents). */
      liveMinutes: z.number().min(0).default(20),
      /** At most this many live agent processes; the least recently used is released first. */
      maxLive: z.number().int().min(0).default(3),
      /** After this many turns in one agent session, start a fresh one from the thread summary. */
      maxTurns: z.number().int().min(4).default(40),
      /** Background role sessions are separate from interactive conversations. */
      background: z.object({
        enabled: z.boolean().default(true),
        liveMinutes: z.number().min(0).default(60),
        maxLive: z.number().int().min(0).max(8).default(3),
        maxContextRatio: z.number().positive().max(1).default(0.6),
        /**
         * Also start a new session once the context holds more than this many tokens, whatever the
         * window size (a 1M window at 0.6 would otherwise carry 600k into every call). 0: ratio only.
         */
        maxContextTokens: z.number().int().min(0).default(120_000),
      }).default({ enabled: true, liveMinutes: 60, maxLive: 3, maxContextRatio: 0.6, maxContextTokens: 120_000 }),
      /**
       * A coding round continues the previous round's agent session only while that session held at
       * most this many tokens of context; past it (every call of the round would carry the whole
       * history) the round starts a new session that picks the work up from the branch. 0: always new.
       */
      codeResumeMaxTokens: z.number().int().min(0).default(100_000),
      /** Chats (not web, not topics) idle this long start a new thread that remembers the previous one. */
      idleHours: z.number().min(0).default(12),
      /** Wait this long for more messages before starting a turn, so bursts become one turn. */
      mergeMs: z.number().int().min(0).default(1500),
      /** A message that is only material (shared group, forward, image, file) waits this long for the words that usually follow. */
      contentWaitMs: z.number().int().min(0).default(15_000),
    })
    .default(() => ({ others: "follow" as const, turnContextChars: 1800, liveMinutes: 20, maxLive: 3, maxTurns: 40, background: { enabled: true, liveMinutes: 60, maxLive: 3, maxContextRatio: 0.6, maxContextTokens: 120_000 }, codeResumeMaxTokens: 100_000, idleHours: 12, mergeMs: 1500, contentWaitMs: 15_000 })),
  agents: z
    .object({
      default: z.string().optional(),
      doubao: z.object({ project: z.string().max(60).default("omem") }).default({ project: "omem" }),
      cloudTools: cloudToolsSchema.default(() => cloudToolsSchema.parse({})),
      groups: groupsSchema.default(emptyGroups),
      policy: policySchema.default(() => policySchema.parse({})),
      tiers: z.object({
        strong: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
        standard: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
        cheap: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
      }).default({}),
      roles: z.record(z.string(), z.string()).default({}),
      /**
       * Per-role model/effort overrides, resolved after the backend profile:
       * role -> profile id -> { model, effort }. The backend stays one profile
       * (its command/session), the model/effort vary per task.
       */
      roleModels: z
        .record(z.string(), z.record(z.string(), z.object({ model: z.string().optional(), effort: z.string().optional() })))
        .default({}),
      /**
       * Ordered fallbacks tried once when the primary backend fails because of a
       * provider queue / rate limit / queue-timeout. Each step is another profile
       * id, optionally with a different model/effort: { profile, model, effort }.
       * Role picks apply per step the same way they do for the primary profile.
       */
      fallback: z
        .array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }))
        .default([]),
      /** Max minutes to wait in the provider queue (traex queue_begin…) before giving up and trying a fallback. */
      queueTimeoutMinutes: z.number().min(1).max(240).default(30),
      /**
       * With more requests than this ahead in the provider queue, stop waiting at once and try a
       * fallback: that many do not clear within the wait above. Only providers that report a
       * position are affected; a `queue` rule's `maxPosition` overrides it for a backend or a model.
       */
      queueMaxPosition: z.number().int().min(1).max(1_000_000).default(800),
      queue: z.array(z.object({
        profile: z.string().min(1), model: z.string().min(1).optional(),
        maxWaitSeconds: z.number().positive().optional(),
        maxPosition: z.number().int().nonnegative().optional(),
        dailyAfter: z.number().int().positive().optional(),
      })).default([]),
      /**
       * How far work goes on without the owner: `turns` is how many times the main assistant may hand
       * a multi-agent work on after the owner last spoke; `codeRounds` how many rounds a coding
       * delegation runs before the reviewer's requests wait for the owner. A delegation driven by
       * tasks (docs/v2/coding-loop.md) gets its own budget (given when delegating, else the coder's
       * estimate), never more than `codeRoundsMax`, so a loop that does not converge still stops.
       * `taskLoop: false` starts new delegations the older way (rounds, tiers, plan confirmation).
       * `parallelCoders`: how many helpers the coder of a round may hand groups of tasks to (0: none).
       * `preCheck`: a new delegation's first round is checked before coding (agents/pre-check.ts).
       * `codeOnQuota`: a coding round whose AI ran out of quota with no backend of its tier left to move to
       * (agents/code-stops.ts): `stop` fails the round and waits for the owner; `wait` puts the round back
       * in the queue until the quota resets and goes on by itself; `switch` first moves to the other usable
       * models, weaker ones included (strongest first), and waits like `wait` when there is none. `switch`
       * does the same when the queues of the coder's tier are full (a full queue has no reset to wait for).
       */
      workBoard: z.object({ concurrency: z.number().int().min(1).max(6).default(3), deadlineMinutes: z.number().int().positive().default(30) }).default({ concurrency: 3, deadlineMinutes: 30 }),
      autoAdvance: z.object({ turns: z.number().int().min(0).max(50).default(6), codeRounds: z.number().int().min(1).max(20).default(3), codeRoundsMax: z.number().int().min(1).max(50).default(12), taskLoop: z.boolean().default(true), parallelCoders: z.number().int().min(0).max(8).default(3), preCheck: z.boolean().default(true), codeOnQuota: z.enum(["stop", "wait", "switch"]).default("switch") }).default({ turns: 6, codeRounds: 3, codeRoundsMax: 12, taskLoop: true, parallelCoders: 3, preCheck: true, codeOnQuota: "switch" }),
      /**
       * After a delegation's branch is pushed (agents/code-ci.ts): watch the commit's CI through a
       * plugin's CI provider. A failure goes back to the same work as a task (or a follow-on delegation on
       * the same branch once it was confirmed), at most `maxFixRounds` times on one line of pushes; then,
       * or when it does not look like the code, the owner is asked. `redeliver`: `ask` leaves the fixed
       * work to the owner's confirm as usual; `auto` pushes a CI fix again by itself, only on a branch the
       * owner already had pushed. `timeoutMinutes`: give up waiting; `noneAfterMinutes`: no checks this long, no CI.
       */
      codeCi: z.object({
        enabled: z.boolean().default(true),
        maxFixRounds: z.number().int().min(0).max(10).default(3),
        redeliver: z.enum(["ask", "auto"]).default("ask"),
        timeoutMinutes: z.number().int().min(5).max(1440).default(180),
        noneAfterMinutes: z.number().int().min(1).max(120).default(10),
      }).default({ enabled: true, maxFixRounds: 3, redeliver: "ask", timeoutMinutes: 180, noneAfterMinutes: 10 }),
      /**
       * How many runs one model of one source takes at a time (`perModel`, or a `limits` entry for a
       * source / model; 0 = do not use it). A role run whose model is full takes the first free one of
       * its other configured backends (roleModels) and the fallbacks, else waits.
       * Plan usage limits (agents/quota.ts): an account with a window used past `quotaAvoidAbove`
       * percent (100: never), or a window of a day or longer whose remaining percent per day until
       * its reset is under `quotaPerDayBelow` (0: not looked at), goes after the others in a role
       * run's choices and is marked `avoid` for the assistant's own choice. `quotaBySource` sets
       * either threshold for one account (its source: the ACP agent and its CLI fallback are one).
       */
      capacity: z.object({
        perModel: z.number().int().min(1).max(32).default(3),
        /** `perDay`: runs a day on this model at most (omem's own count, the owner's time zone), for providers that cap some models per day without reporting what is left. */
        limits: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), max: z.number().int().min(0).max(32), perDay: z.number().int().min(0).max(100000).optional() })).max(100).default([]),
        quotaAvoidAbove: z.number().min(50).max(100).default(90),
        quotaPerDayBelow: z.number().min(0).max(100).default(0),
        loadMaxAgeMinutes: z.number().positive().max(60).optional(),
        softQuotaLoadBelow: z.number().nonnegative().max(1000).optional(),
        loadAvoidAbove: z.number().positive().max(1000).optional(),
        quotaBySource: z.record(z.string(), z.object({
          avoidAbove: z.number().min(50).max(100).optional(), perDayBelow: z.number().min(0).max(100).optional(),
          loadMaxAgeMinutes: z.number().positive().max(60).optional(), softQuotaLoadBelow: z.number().nonnegative().max(1000).optional(), loadAvoidAbove: z.number().positive().max(1000).optional(),
        })).default({}),
      }).default(() => ({ perModel: 3, limits: [], quotaAvoidAbove: 90, quotaPerDayBelow: 0, quotaBySource: {} })),
      routing: z.object({
        automatic: z.boolean().default(true),
        guidance: z.string().max(8000).default(""),
        candidates: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional(), when: z.string().min(1).max(2000) })).max(50).default([]),
        /**
         * Choosing among the candidates before a run starts (agents/choose-ai.ts), per kind of run:
         * `off` uses the profile's AI; `decision` asks the decision model when one is configured
         * (otherwise the profile's AI); `always` asks the general model when there is no decision
         * model. A conversation chooses when it starts a new agent session, and never asks the
         * general model (a turn would wait for it). A rule that names its AI, a run the assistant gave
         * an execution, and an owner's /model pick are never re-chosen.
         */
        choose: z.object({
          conversation: z.enum(["off", "decision"]).default("decision"),
          rules: z.enum(["off", "decision", "always"]).default("decision"),
          tasks: z.enum(["off", "decision", "always"]).default("off"),
        }).default(() => ({ conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const })),
        /**
         * A run whose AI was named (by the owner, a rule, or the assistant's execution) when that AI
         * cannot take it: `unavailable` moves it to the fallbacks and candidates when the named backend
         * is busy (queue, rate limit, quota) or breaks down, saying so in the run; `never` lets it fail.
         */
        pinnedFallback: z.enum(["unavailable", "never"]).default("unavailable"),
      }).default(() => ({ automatic: true, guidance: "", candidates: [], choose: { conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const }, pinnedFallback: "unavailable" as const })),
      /**
       * Designs (docs/v2/coding-plan.md §3): `mode` whether a delegation first writes a design (`auto`:
       * when the check before coding says so; `always`; `never`); `confirm` who confirms an own design
       * — the owner, or the assistant that delegated when no question in it waits on the owner.
       */
      design: z.object({ mode: z.enum(["auto", "always", "never"]).default("auto"), confirm: z.enum(["owner", "assistant"]).default("owner") }).default({ mode: "auto", confirm: "owner" }),
      /**
       * What reaches the chat while agents work (channels/lark-work-progress.ts, lark-agent-cot.ts):
       * `messages` — `milestones`: a multi-agent work keeps one progress card in its topic, updated in
       * place, and posts only when it is done, needs the owner, or answers the owner's words there
       * (a coordination turn that only handed out the next round stays in the work conversation);
       * `all`: every coordination reply is posted. `thinking` — native thinking bubbles: `all` for
       * every run, `own` only for the turn answering the owner's own message, `off` never.
       */
      progress: z.object({ messages: z.enum(["milestones", "all"]).default("milestones"), thinking: z.enum(["all", "own", "off"]).default("own") }).default({ messages: "milestones", thinking: "own" }),
      profiles: z.array(agentProfileSchema).default([]),
      networkPolicies: networkPoliciesSchema,
      ownSandbox: ownSandboxSchema.default({ mode: "off", writable: [], hidden: [] }),
      fullAccess: fullAccessMode.default("per-role"),
      /** Only the backend's ACP permission mode, for writable owner/member runs. */
      backendFullAccess: z.array(z.string().min(1)).default([]),
      accountIsolation: z.enum(["prefer", "require"]).default("prefer"),
      /**
       * A turn of a run lives on through a restart of omem (docs/v2/restart-hold.md): its agent process
       * runs under a small host process, and the omem that comes back takes the turn up where it is.
       * `minutes`: how long a host holds the turn for omem to come back before it stops the agent.
       */
      restartHold: z.object({ enabled: z.boolean().default(true), minutes: z.number().min(0.5).max(60).default(5) }).default({ enabled: true, minutes: 5 }),
      /**
       * The run page shows what each turn sent its agent (agents/prompt-log.ts): the instructions and the
       * message are kept on this machine for `days` after their last use.
       */
      promptLog: z.object({ enabled: z.boolean().default(true), days: z.number().int().min(1).max(365).default(14) }).default({ enabled: true, days: 14 }),
      /**
       * Skills close to a turn or a task are put in front of the agent with their descriptions, and the
       * standing instructions list the others by name only (agents/skill-suggest.ts). Needs a vector
       * model; without one, or while off, every run gets the whole directory. `threshold`: the cosine a
       * skill's description must reach (0.55 on bge-small-zh keeps about nine in ten related ones).
       * `standout`: with thirty skills or more, how many standard deviations above the mean score of all
       * of them it must also be (some description is always the least far; 3.5 lets a chance one through
       * for about one text in ten among a few hundred skills).
       */
      skillSuggest: z.object({ enabled: z.boolean().default(true), limit: z.number().int().min(1).max(10).default(4), threshold: z.number().min(0).max(1).default(0.55), standout: z.number().min(0).max(8).default(3.5) }).default({ enabled: true, limit: 4, threshold: 0.55, standout: 3.5 }),
      /** Notify about frequently read or similar personal skills (agents/skill-promote.ts). */
      skillPromote: z.object({ enabled: z.boolean().default(true), usedRuns: z.number().int().min(1).max(100).default(5), usedDays: z.number().int().min(1).max(60).default(14), alike: z.number().min(0.5).max(0.99).default(0.86) }).default({ enabled: true, usedRuns: 5, usedDays: 14, alike: 0.86 }),
      /**
       * Members' runs on a backend that can use their own account (docs/v2/agent-accounts.md), when
       * they have not logged in to it: `owner` borrows the owner's login (as before), `own` fails the
       * run and tells them to log in, `own-or-other` moves the run to another backend they are logged
       * in to or may borrow (the run's fallback order). Keyed by the account backend (catalog id:
       * codex, claude, traex, doubao-cli). Only on machines that can start the sandbox (agents/sandbox.ts).
       */
      accountsDefault: z.enum(["owner", "own", "own-or-other"]).default("owner"),
      accounts: z.record(z.string(), z.enum(["owner", "own", "own-or-other"])).default({}),
      members: z.object({
        order: z.array(z.object({
          profile: z.string().trim().min(1).max(200),
          model: z.string().max(200).optional(),
          effort: z.string().max(80).optional(),
          use: z.enum(["own", "owner", "shared"]),
          note: z.string().max(2000).optional(),
        }).strict()).max(100).default([]),
        login: z.enum(["meanwhile", "wait"]).default("meanwhile"),
        /**
         * Background work in a member's personal space (agents/space-payer.ts): `own` runs it on that member's
         * own AI account first; the owner's account then only when the run's AI was named or the owner's
         * quota on that backend is used below `ownerBelow` percent.
         */
        spaceWork: z.object({ own: z.boolean().default(true), ownerBelow: z.number().int().min(0).max(100).default(70) }).strict()
          .default(() => ({ own: true, ownerBelow: 70 })),
      }).strict().default(() => ({ order: [], login: "meanwhile" as const, spaceWork: { own: true, ownerBelow: 70 } })),
      /**
       * Backends the owner turned off (agents/capacity.ts `disabledReason`), keyed by the account behind
       * them (`source`: codex covers its ACP agent and CLI fallback; `key:<id>` an API key's backends;
       * `peer:<device>:<agent>` a device's). Left out of every choice, a pinned one included, until
       * `until` (none: until turned on again). A member's own login of the same backend is not affected.
       */
      /**
       * A built-in role that runs on an AI group (agents/ai-policy.ts `roleGroupProfiles`) instead of one
       * backend: the group's first usable item now, the others next, then the role's usual fallbacks.
       * Keyed by role, the value a group id. A run's own named AI still wins.
       */
      roleGroups: z.record(z.string().min(1), z.string().min(1)).default({}),
      disabled: z.record(z.string().min(1).max(200), z.object({
        until: z.string().datetime({ offset: true }).optional(),
        note: z.string().max(200).optional(),
        at: z.string().optional(),
      })).default({}),
    })
    .default(() => ({ roleGroups: {}, disabled: {}, doubao: { project: "omem" }, cloudTools: cloudToolsSchema.parse({}), ownSandbox: { mode: "off" as const, writable: [], hidden: [] }, fullAccess: "per-role" as const, backendFullAccess: [], accountIsolation: "prefer" as const, restartHold: { enabled: true, minutes: 5 }, promptLog: { enabled: true, days: 14 }, skillSuggest: { enabled: true, limit: 4, threshold: 0.55, standout: 3.5 }, skillPromote: { enabled: true, usedRuns: 5, usedDays: 14, alike: 0.86 }, accountsDefault: "owner" as const, accounts: {}, members: { order: [], login: "meanwhile" as const, spaceWork: { own: true, ownerBelow: 70 } }, groups: emptyGroups(), policy: policySchema.parse({}), tiers: {}, roles: {}, roleModels: {}, fallback: [], networkPolicies: [], queueTimeoutMinutes: 30, queueMaxPosition: 800, queue: [], workBoard: { concurrency: 3, deadlineMinutes: 30 }, autoAdvance: { turns: 6, codeRounds: 3, codeRoundsMax: 12, taskLoop: true, parallelCoders: 3, preCheck: true, codeOnQuota: "switch" as const }, codeCi: { enabled: true, maxFixRounds: 3, redeliver: "ask" as const, timeoutMinutes: 180, noneAfterMinutes: 10 }, design: { mode: "auto" as const, confirm: "owner" as const }, progress: { messages: "milestones" as const, thinking: "own" as const }, capacity: { perModel: 3, limits: [], quotaAvoidAbove: 90, quotaPerDayBelow: 0, quotaBySource: {} }, routing: { automatic: true, guidance: "", candidates: [], choose: { conversation: "decision" as const, rules: "decision" as const, tasks: "off" as const }, pinnedFallback: "unavailable" as const }, profiles: [] })),
  /**
   * omem tools an agent may only use with the owner's OK (e.g. lark_send, apply_code_run, forget):
   * the call waits for approval on a card or in the web, a refusal's reason goes back to the agent.
   */
  /**
   * Code review after a delegation (docs/v2/review.md): ordered tiers, the first whose condition
   * matches the change decides which review checks run; checks are built-in review roles or agent
   * specs. Conditions use the rule condition shape and are validated in src/agents/review.ts.
   */
  credentials: z.object({
    lending: z.enum(["auto", "confirm", "off"]).default("auto"),
    /**
     * With lending "auto": a member's declared read-only command uses their own login first; when it
     * gives nothing usable (no login, expired, no permission) they are asked to authorize and the
     * owner's login (if lent to them) answers now — without the precheck that they could read it.
     */
    ownerFallback: z.boolean().default(false),
    confirm: z.object({ inviteAsOwner: z.boolean().default(false) }).default({ inviteAsOwner: false }),
  }).default({ lending: "auto", ownerFallback: false, confirm: { inviteAsOwner: false } }),
  review: z
    .object({
      tiers: z.array(z.object({
        id: z.string().regex(/^[a-z0-9-]{1,32}$/),
        name: z.string().trim().min(1).max(20),
        when: z.any().nullable().default(null),
        /** The owner's words on when this tier fits; a model weighs them against the change. */
        guide: z.string().max(2000).default(""),
        checks: z.array(z.string()).min(1).max(12),
        maxRounds: z.number().int().min(1).max(10).default(3),
        /** review-lead rules on the findings each round (merge, accept / reject, what to re-review, when to stop). */
        lead: z.boolean().default(false),
        /** The plan (tier, checks, reasons) waits for the owner's OK before reviews start. */
        confirmPlan: z.boolean().default(false),
        /** From the second round each check runs on the next model of `rotation`. */
        rotateModels: z.boolean().optional(),
      })).min(1).max(12).default(() => defaultReviewTiers()),
      checks: z.record(z.string(), z.object({
        label: z.string().trim().min(1).max(12),
        blocks: z.enum(["blocker", "major", "minor"]).default("major"),
        when: z.any().nullable().default(null),
        guide: z.string().max(2000).default(""),
      })).default({}),
      /** Accepted review findings may become curated conventions of one repository. */
      lessons: z.object({ auto: z.boolean().default(true), max: z.number().int().min(1).max(100).default(30) }).default({ auto: true, max: 30 }).optional(),
      /** With a lead, rounds re-review only the checks the fixes touch; every this many rounds all run again. */
      rereviewAllEvery: z.number().int().min(1).max(10).default(2),
      excludedModels: excludedReviewModelsSchema,
      /** Prefer a different maker than the coder; require only adds a warning when unavailable. */
      crossFamily: z.enum(["off", "prefer", "require"]).optional(),
      /** The models review rounds rotate through (tiers with `rotateModels`, or the owner's choice for a delegation). */
      rotation: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).optional(),
    })
    .default(() => ({ tiers: defaultReviewTiers(), checks: {}, lessons: { auto: true, max: 30 }, rereviewAllEvery: 2, rotation: [], crossFamily: "prefer" as const })),
  /**
   * Tools that need the owner (agents/approval-ladder.ts): `tools` wait for an OK every time; `report`
   * run and the owner is told afterwards. After `promoteAfter` approvals in a row of a tool in `tools`
   * the owner is asked once whether it may move to `report` (0: never asked).
   */
  approvals: z
    .object({ tools: z.array(z.string()).default([]), report: z.array(z.string()).optional(), promoteAfter: z.number().int().min(0).max(100).optional(), waitSeconds: z.number().int().min(0).max(50).default(40) })
    .default({ tools: [], waitSeconds: 40 }),
  /** Questions, suggestions and approvals nobody answered for this many days lapse (agents/ask-expiry.ts); 0 keeps them. */
  asks: z.object({ staleDays: z.number().int().min(0).max(365).default(7) }).default({ staleDays: 7 }),
  /**
   * Material leaving the owner's personal space (src/sources/homing.ts): `autoMove` lets the archivist
   * move what it judged to belong to a business space (off: its judgement waits for the owner);
   * `nightly` caps how many sources the nightly check hands it again.
   */
  archive: z.object({
    autoMove: z.boolean().default(true),
    nightly: z.number().int().min(0).max(500).default(60),
    /** Members' Feishu documents are filed into the team spaces they may capture into (sources/member-homing.ts); each member can turn their own off. */
    members: z.boolean().default(true),
  }).default({ autoMove: true, nightly: 60, members: true }),
  /**
   * Commands an agent's processes may not run unchecked (docs/v2/command-gate.md): a wrapper of the
   * same name in front of PATH asks omem first. Only the owner changes this (PUT /api/security/command-rules).
   */
  security: z.object({ protectedCommands: protectedCommandsSchema.optional(), egress: egressSchema.optional(), operationRules: operationRulesSchema.optional(), commandRules: z.array(commandRuleSchema).max(200).optional() }).default({}).transform(s => {
    const operationRules = s.operationRules ?? migrateCommands(s.commandRules ?? []);
    return { protectedCommands: s.protectedCommands ?? [], egress: s.egress ?? egressSchema.parse({}), operationRules, commandRules: operationRules.flatMap(r => legacyCommand(r) ?? []) };
  }),
  /** Web VS Code under /ide: the official `code serve-web` behind omem's own auth (src/server/ide-web.ts). */
  ide: z
    .object({
      web: z
        .object({
          command: z.string().optional(),
          /** Install the repo's own VS Code extension (vscode/) into it, kept at the repo's version (on unless false). */
          omemExtension: z.boolean().optional(),
          /** Seed its machine settings from Remote-SSH's (or the desktop VS Code's) on this machine when it has none (on unless false). */
          reuseSettings: z.boolean().optional(),
          /** Copy the extensions Remote-SSH (or the desktop VS Code) installed here that fit this platform and server, each once (off unless true). */
          reuseExtensions: z.boolean().optional(),
          /** Open a coding delegation's own folder (worktree or applied target) trusted, without VS Code's trust prompt (on unless false). */
          trustCodeFolders: z.boolean().optional(),
          /** Where omem fetches VS Code server builds itself (with progress, newer ones in the background); "off" leaves it to serve-web. */
          updateUrl: z.string().optional(),
        })
        .default({}),
    })
    .default({ web: {} }),
  /**
   * Previews of a delegation's workspace (docs/v2/preview.md): stopped after this long with no connection.
   * `port`: a separate listener that opens previews by path (`/pv/<id>/`) for members and key links; it
   * has no omem API, so a previewed page cannot use its viewer's omem login. Unset: that way is off.
   * `host`: the host name in the links (else the one the omem page was reached by); `url`: the whole
   * address in front of `/pv/` when a reverse proxy serves the port (https, no port number). Read at start.
   * `ports`: a range (`"4400-4419"`) from which each preview whose command does not set a base path gets a
   * port of its own that forwards from `/` (server/preview-direct.ts), for projects that do not take a base
   * path. Unset: off. Read at start.
   */
  preview: z.object({
    idleMinutes: z.number().int().min(1).max(24 * 60).default(30),
    port: z.number().int().min(1).max(65535).optional(),
    host: z.string().regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:]+\]$/, "只填主机名").optional(),
    url: z.string().url().optional(),
    ports: z.string().trim().regex(/^\d{1,5}(\s*-\s*\d{1,5})?$/, "填一段端口，如 4400-4419")
      .refine((v) => parsePortRange(v) !== null, "端口要在 1024–65535 之间，前小后大，最多 1000 个").optional(),
  }).default({ idleMinutes: 30 }),
  /**
   * Interface design (docs/v2/ui-design.md). `lintOnFinish`: when a coding task changed interface files
   * in a space with a design spec, check the lines it changed at finish_task; open errors keep the task
   * from counting as done (uidesign/finish-lint.ts). Off: never runs. `compareOnMigrated`: once a
   * confirmed prototype became production code, open its scenes on the delegation's workspace and compare
   * them with the confirmed version (uidesign/compare-migrated.ts). Off: not compared by itself.
   */
  /** Built-in modules turned off on this instance (kernel/modules/switch.ts). */
  modules: modulesSchema,
  uidesign: z.object({
    lintOnFinish: z.boolean().default(true),
    compareOnMigrated: z.boolean().default(true),
  }).default({ lintOnFinish: true, compareOnMigrated: true }),
  /** This instance among its peers (`omem peer`): defaults to the host name. */
  node: z.object({
    id: z.string().optional(),
    /**
     * `backup`: this instance only keeps copies of other devices and lends its agents to them (core/node-mode.ts):
     * no schedule but the backup, no background runs, no channels or background loops. Unset is `full`.
     */
    mode: z.enum(["full", "backup"]).optional(),
    acceptWork: z.enum(["off", "read", "write"]).optional(),
    acceptWorkFrom: z.record(z.string().regex(/^[0-9a-f]{16}$/), z.enum(["off", "read", "write"])).optional(),
  }).default({}),
  /**
   * Copies of other devices' data kept here by themselves (src/core/peer-backup.ts): the device, the
   * data directory its data is pulled into (not this instance's own), how many hours apart, and what
   * besides the database. Looked at every twenty minutes; a device that is away is tried again then.
   */
  backups: z.array(z.object({ peer: z.string().min(1), to: z.string().min(1), everyHours: z.number().int().min(1).max(720).default(12), /** Once a day from this time on (HH:mm, the configured timezone) instead of every `everyHours`. */ at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), parts: z.array(z.enum(["library", "files", "repos", "runs"])).default(["library", "files", "repos"]) })).default([]),
  /** Memory quality: write-time checks, cross-model review, side-by-side comparison. */
  wiki: z.object({
    /**
     * 提名、核查和写作各自的批次上限（wiki/distill.ts）。默认值就是原来写死的数；
     * 本人在 设置 → 检索与记忆 → “提名、核查与写作的批次” 里改。
     */
    distill: distillLimitsSchema.default(() => distillLimitsSchema.parse({})),
    coverage: z.object({ nightly: z.number().int().min(0).default(3), perSpace: z.number().int().min(0).default(2) }).default(() => ({ nightly: 3, perSpace: 2 })),
    corrections: z.object({ sweep: z.number().int().min(0).default(15) }).default(() => ({ sweep: 15 })),
    questions: z.object({ nightly: z.number().int().min(0).default(20), expireDays: z.number().int().min(1).default(45) }).default(() => ({ nightly: 20, expireDays: 45 })),
  }).default(() => ({ distill: distillLimitsSchema.parse({}), questions: { nightly: 20, expireDays: 45 }, coverage: { nightly: 3, perSpace: 2 }, corrections: { sweep: 15 } })),
  /** A reply that says nothing (only an intent, an acknowledgement, a way out) goes back to the agent once before it is posted (agents/reply-check.ts). */
  replies: z.object({
    check: z.boolean().default(true),
    /** Reading what was said after a reply to tell whether it helped (agents/reply-outcomes.ts). */
    outcome: z.object({
      enabled: z.boolean().default(true),
      afterHours: z.number().min(1).max(72).default(6),
      threshold: z.number().min(0).max(1).default(0.6),
      /**
       * The sweep (agents/outcome-review.ts, docs/v2/reply-sweep.md): every answer a day old, up to `days`
       * days back, is read again by the role outcome-reviewer with its conversation, `batch` answers to a
       * run, at most `max` answers a day (a job further back may allow more). Stretches start only from
       * `fromHour` to `toHour` in the owner's time zone (the small hours by default, when nobody waits for
       * the judge's quota; may run over midnight; the same hour twice, or 0 to 24, is the whole day).
       */
      review: z.object({
        enabled: z.boolean().default(true),
        max: z.number().int().min(1).max(5000).default(200),
        batch: z.number().int().min(1).max(40).default(15),
        days: z.number().int().min(2).max(14).default(3),
        fromHour: z.number().int().min(0).max(23).default(0),
        toHour: z.number().int().min(0).max(24).default(7),
      }).default(() => ({ enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 })),
    }).default(() => ({ enabled: true, afterHours: 6, threshold: 0.6, review: { enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 } })),
  }).default(() => ({ check: true, outcome: { enabled: true, afterHours: 6, threshold: 0.6, review: { enabled: true, max: 200, batch: 15, days: 3, fromHour: 0, toHour: 7 } } })),
  /**
   * Citation anchors (sources/cite-anchors.ts, docs/v2/cite-anchors.md). `codeSnapshot`: how records
   * (design versions, review findings, chat findings) keep the code they cite. "text" stores the
   * passage (first 8 KB); "git" stores the commit it was read from (`git:<commit>:<path>`) and pins it
   * with `refs/omem/cited/<commit>`, falling back to text when the file at that commit is not exactly
   * the text cited (a delegation's worktree, uncommitted changes). Other sources always keep text.
   */
  citations: z.object({
    codeSnapshot: z.enum(["text", "git"]).default("text"),
  }).default(() => ({ codeSnapshot: "text" as const })),
  notes: z.object({
    /** The hourly firing waits for `minBatch` notes in a space, or `maxWaitHours` since its last review (or its oldest waiting note). */
    review: z.object({
      enabled: z.boolean().default(true),
      batch: z.number().int().min(1).max(100).default(20),
      minBatch: z.number().int().min(1).max(100).default(10),
      maxWaitHours: z.number().min(1).max(168).default(24),
    }).default(() => ({ enabled: true, batch: 20, minBatch: 10, maxWaitHours: 24 })),
  }).default(() => ({ review: { enabled: true, batch: 20, minBatch: 10, maxWaitHours: 24 } })),
  memory: z
    .object({
      /**
       * Hard limit: longer than this is a document or summary, not a memory, and is rejected
       * with advice to split it or write a page. Between longChars and maxChars it is stored
       * and the reviewer checks whether it should be split.
       */
      maxChars: z.number().int().min(100).default(400),
      longChars: z.number().int().min(60).default(180),
      /**
       * The cosine a preference or an experience must reach against a task to be told to its run
       * (runner.ts taskLessons); below it none are told, however few that leaves. Lower than passive
       * recall's gate: these are how the owner wants things done.
       */
      lessonFloor: z.number().min(0).max(1).default(0.55),
      /** Bigram overlap above which a new memory counts as a duplicate of an existing one. */
      duplicateThreshold: z.number().min(0.3).max(1).default(0.72),
      review: z
        .object({
          /** Review new agent memories in batches (keep / rewrite / retract against the source). */
          enabled: z.boolean().default(true),
          /** Backend for the reviewer; best a different model from the writer. Empty = agents.roles["memory-reviewer"] or the default. */
          profile: z.string().optional(),
          model: z.string().optional(),
          effort: z.string().optional(),
          /** Memories per review run. */
          batch: z.number().int().min(1).max(100).default(30),
          /** The hourly firing waits for this many in a space, or `maxWaitHours` since its last review (or its oldest waiting one). */
          minBatch: z.number().int().min(1).max(100).default(10),
          maxWaitHours: z.number().min(1).max(168).default(24),
          /**
           * Memories sent back to review because a passage they cite in code or a document changed
           * (or its source went; sources/cite-anchors.ts citedForReview): at most this many in 24 hours,
           * reviewed with the new ones. 0 turns it off.
           */
          citedPerDay: z.number().int().min(0).max(500).default(20),
        })
        .default({ enabled: true, batch: 30, minBatch: 10, maxWaitHours: 24, citedPerDay: 20 }),
      /**
       * Shadow runs: each ingest also runs with these backends/models; their writes are
       * recorded, not applied, and graded by the same checks and reviewer for comparison.
       */
      compare: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).default([]),
      /**
       * Passive recall: memories whose cosine to the owner's new chat message reaches the
       * threshold are added to that turn (needs embeddings). Calibrated in docs/v2/evaluation.md.
       */
      passive: z
        .object({
          enabled: z.boolean().default(true),
          threshold: z.number().min(0).max(1).default(0.6),
          limit: z.number().int().min(1).max(20).default(5),
        })
        .default({ enabled: true, threshold: 0.6, limit: 5 }),
    })
    .default({ maxChars: 400, longChars: 180, lessonFloor: 0.55, duplicateThreshold: 0.72, review: { enabled: true, batch: 30, minBatch: 10, maxWaitHours: 24, citedPerDay: 20 }, compare: [], passive: { enabled: true, threshold: 0.6, limit: 5 } }),
  embeddings: z
    .object({
      provider: z.string().regex(/^(none|local|openai|api|plugin:[a-z0-9-]+:[a-z0-9-]+)$/).transform(p => p === "openai" ? "api" : p).default("none"),
      /** local: model id or directory for transformers.js. openai: model name. */
      model: z.string().default("Xenova/bge-small-zh-v1.5"),
      /** bge-zh (query prefix + CLS), bge-m3 / bge (CLS), other (mean pooling). Inferred from the model name when absent. */
      family: z.enum(["bge-zh", "bge-m3", "bge", "other"]).optional(),
      ...searchApiFields,
      dimensions: z.number().int().positive().max(65536).optional(),
      batch: z.number().int().min(1).max(256).default(32),
      /** local: keep onnxruntime's CPU memory arena (faster; holds the peak of the largest batch). false gives it back after each batch. */
      memArena: z.boolean().optional(),
    })
    .default({ provider: "none", model: "Xenova/bge-small-zh-v1.5", batch: 32, timeoutMs: 5000, apiKeyEnv: "OPENAI_API_KEY" }),
  search: z.object({
    retrievers: z.array(z.object({
      provider: z.string().min(1),
      spaces: z.array(z.string().min(1)).optional(),
      kinds: z.array(z.enum(["chunk", "page", "memory"])).optional(),
      timeoutMs: z.number().int().min(1).max(15000).default(400),
      limit: z.number().int().min(1).max(100).default(20),
    })).max(32).refine(rows => new Set(rows.map(row => row.provider)).size === rows.length, "召回提供者重复").default([]),
  }).default({ retrievers: [] }),
  /**
   * Reranking (search/rerank.ts): a cross-encoder reads the question with each of the first `top`
   * fused hits and reorders them; passive recall keeps only memories it scores at least
   * the threshold for the scoring provider. Local scores (transformers.js, ONNX) calibrated in docs/v2/evaluation.md.
   */
  rerank: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.string().regex(/^(local|api|plugin:[a-z0-9-]+:[a-z0-9-]+)$/).default("local"),
      /** The external service receives the query and the top documents. */
      api: z.object({ ...searchApiFields, model: z.string().min(1) }).optional(),
      /** Model id or local directory (osdk `rerank-m3`). */
      model: z.string().default("onnx-community/bge-reranker-v2-m3-ONNX"),
      top: z.number().int().min(5).max(100).default(20),
      /** Tokens of question + passage the model reads; longer passages are cut. */
      maxTokens: z.number().int().min(128).max(1024).default(512),
      /** onnxruntime threads; 0 = half the logical cores, at most 16 (search/local-models.ts onnxThreads). */
      threads: z.number().int().min(0).max(256).default(0),
      /** Past this the hits keep the fused order (the work stops at the next batch). */
      timeoutMs: z.number().int().min(500).max(120_000).default(10_000),
      passiveThreshold: z.number().min(0).max(1).default(0.5),
      pluginPassiveThreshold: z.number().finite().optional(),
    })
    .default({ enabled: false, provider: "local", model: "onnx-community/bge-reranker-v2-m3-ONNX", top: 20, maxTokens: 512, threads: 0, timeoutMs: 10_000, passiveThreshold: 0.5 }),
  documents: z
    .object({
      parserOrder: z.array(z.string()).optional(),
      /** Command that prints Markdown for PDF/DOCX on stdout. {file} is replaced. */
      converter: z.string().optional(),
      /** Which built-in converters to try, in order. */
      engines: z.array(z.enum(["docling", "pdftotext", "pandoc"])).default(["docling", "pdftotext", "pandoc"]),
      /** Docling layout/table models (a directory prepared by `omem setup`); without it Docling reads DOCX only. */
      doclingArtifacts: z.string().optional(),
    })
    .default({ engines: ["docling", "pdftotext", "pandoc"] }),
  /**
   * Models omem calls itself over HTTP, besides the agents (docs/v2/ai-models.md): API-key providers
   * (keys in secrets/ai-keys.json, never here) and what each category uses. A provider of kind openai
   * or anthropic can also run Codex / Claude Code with its key as separate backends (`backends`).
   */
  ai: z
    .object({
      providers: z.array(z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
        name: z.string().trim().max(40).default(""),
        /**
         * typesafe: Jev (TypeSafe's own API); openrouter: OpenRouter (Jev and others); cloudflare: Workers AI
         * (the Clef decision models, Jev-shaped); ark: Volcengine Ark (火山方舟), OpenAI- and Anthropic-shaped
         * at known places, its own error codes; openai-compatible: any other OpenAI-shaped API.
         */
        kind: z.enum(["openai", "anthropic", "typesafe", "openrouter", "cloudflare", "ark", "openai-compatible"]),
        baseUrl: z.string().url().optional(),
        /** openai-compatible: the same service's Anthropic-shaped address (Claude Code goes there), when it has one. */
        anthropicUrl: z.string().url().optional(),
        /**
         * Third parties: the models the backends made from this key may run on, the first the default
         * (model names or endpoint IDs). Empty: every model the key's listing names that suits the
         * backend's API format. `model` is the single one older settings named.
         */
        models: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        model: z.string().trim().max(200).optional(),
        limits: z.object({
          ...aiMinuteLimits,
          models: z.record(z.string().min(1).max(200), z.object(aiMinuteLimits).strict()).optional()
            .describe("按请求中的模型名或接入点 ID 覆盖 RPM / TPM，未填的字段继承上面的值"),
          /**
           * Background work (no one waiting on the answer): how long one request may wait in the minute
           * queue and keep retrying after the provider refuses it, before omem passes the refusal on.
           * Unset: 30 minutes. Answers wait at most 90 seconds and then move to another AI.
           */
          backgroundWaitMinutes: z.number().int().min(1).max(720).optional()
            .describe("后台任务按限额排队、被拒后重试的最长分钟数，不填为 30"),
        }).strict().optional(),
        /** cloudflare: the account whose Workers AI is called (not secret; the API token is the key). */
        accountId: z.string().trim().regex(/^[0-9a-f]{32}$/i, "Cloudflare 账号 ID 是 32 位十六进制").optional(),
        backends: z.array(z.enum(AI_KEY_BACKENDS)).default([]),
      })).max(20).default([]),
      /** Voice: question-page voice input and live conversation, plugin pages' voice (the English plugin's speaking practice). live = GPT-Live, realtime = Realtime API. */
      voice: z.object({
        provider: z.string().default(""),
        api: z.enum(["live", "realtime"]).default("live"),
        model: z.string().default(""),
        voice: z.string().default(""),
        /** Speech to text for the voice input box (`/audio/transcriptions`). */
        transcribeModel: z.string().default(""),
        /** GPT-Live hands reasoning and tools to this Responses model (its `delegation`); Realtime calls tools itself. */
        delegateModel: z.string().default(""),
      }).default(() => ({ provider: "", api: "live" as const, model: "", voice: "", transcribeModel: "", delegateModel: "" })),
      /**
       * Decision model: bounded judgments (one of a few options, yes/no, a score) with probabilities.
       * provider "startlux" is the local judge (`guard`). Where a decision is wanted and this is not
       * configured or fails, `fallback` "general" asks a general model (the role's agent) instead.
       *
       * Several may be named: `provider` / `model` is the first, `others` the rest. `pick: fixed`
       * (the default) asks the first usable one in that order; `random` asks any usable one, so no
       * single provider's limits or habits decide everything. Either way one that is not usable, or
       * fails, is passed over and the next is asked (core/decision.ts).
       */
      decision: z.object({
        provider: z.string().default(""),
        model: z.string().default(""),
        others: z.array(z.object({ provider: z.string().min(1), model: z.string().default("") })).max(8).optional(),
        pick: z.enum(["fixed", "random"]).optional(),
        fallback: z.enum(["general", "none"]).default("general"),
        routeMinGap: z.number().min(0).max(1).optional(),
        thresholds: z.object({
          route: z.number().min(0.5).max(0.99).default(DECISION_SCENES.route.default),
          heartbeat: z.number().min(0.5).max(0.99).default(DECISION_SCENES.heartbeat.default),
          watch: z.number().min(0.5).max(0.99).default(DECISION_SCENES.watch.default),
          follow: z.number().min(0.5).max(0.99).default(DECISION_SCENES.follow.default),
          meeting: z.number().min(0.5).max(0.99).default(DECISION_SCENES.meeting.default),
          triage: z.number().min(0.5).max(0.99).default(DECISION_SCENES.triage.default),
          progress: z.number().min(0.5).max(0.99).default(DECISION_SCENES.progress.default),
          item: z.number().min(0.5).max(0.99).default(DECISION_SCENES.item.default),
          firstlook: z.number().min(0.5).max(0.99).default(DECISION_SCENES.firstlook.default),
          "notify-known": z.number().min(0.5).max(0.99).default(DECISION_SCENES["notify-known"].default),
          "flow-blocker": z.number().min(0.5).max(0.99).default(DECISION_SCENES["flow-blocker"].default),
          // An older config may still carry "item-place" (the host's own search for an item's chats, now 整理's
          // call): unknown keys are dropped here, so it loads; its old rows in `decisions` stay as they are.
        }).optional(),
        /** The guest gatekeeper (lark-guest.ts) asks the decision model first. */
        gatekeeper: z.boolean().default(true),
      }).default(() => ({ provider: "", model: "", fallback: "general" as const, gatekeeper: true })),
      image: z.object({
        provider: z.string().default(""),
        model: z.string().default(""),
        size: z.string().default(""),
        quality: z.string().default(""),
      }).default(() => ({ provider: "", model: "", size: "", quality: "" })),
    })
    .default(() => ({ providers: [], voice: { provider: "", api: "live" as const, model: "", voice: "", transcribeModel: "", delegateModel: "" }, decision: { provider: "", model: "", fallback: "general" as const, gatekeeper: true }, image: { provider: "", model: "", size: "", quality: "" } })),
  /** Optional prompt-injection flagging with a local judge (StartLux-Decision). Flags only, never blocks. */
  guard: z
    .object({
      provider: z.enum(["none", "startlux"]).default("none"),
      /** Directory with the StartLux-Decision GGUF repo (weights + startlux_decision/); omem starts and stops the judge itself. */
      modelDir: z.string().optional(),
      /** Use a judge server you run yourself (…/v1/systemone) instead of the one omem starts. */
      url: z.string().optional(),
      /** Stop the judge after this long without requests. */
      idleMs: z.number().int().min(10_000).default(180_000),
      threshold: z.number().min(0).max(1).default(0.6),
      /** Source kinds written by other people that get checked. */
      kinds: z.array(z.string()).default(["chat", "web", "doc"]),
      maxChars: z.number().int().min(200).default(1200),
      timeoutMs: z.number().int().default(60_000),
    })
    .default({ provider: "none", idleMs: 180_000, threshold: 0.6, kinds: ["chat", "web", "doc"], maxChars: 1200, timeoutMs: 60_000 }),
  lark: z
    .object({
      enabled: z.boolean().default(false),
      appId: z.string().optional(),
      appSecretEnv: z.string().default("OMEM_LARK_APP_SECRET"),
      /**
       * The main bot's app has the web app ability (网页应用) with `<webUrl>/lark/` as its home page:
       * links to forms and pages in Feishu then open in its sidebar, signed in without a login page
       * (docs/v2/interactive-ui.md, “飞书网页应用入口”).
       */
      webApp: z.boolean().default(false),
      /** open_id of the owner; only the owner may command the bot. */
      ownerOpenId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
      /**
       * More bots beside the main one (src/channels/lark-bots.ts), each answering as its own Agent
       * profile (`agent`; "assistant" = the main assistant role) in conversations of its own. They
       * answer the owner and users who @ them or talk to them one-to-one; captures, notifications,
       * cards and rules stay with the main bot. `ownerOpenId` is the owner in this app's id space
       * (open_ids differ per app). The secret lives in secrets/lark.json under its App ID.
       */
      bots: z
        .array(
          z.object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id 用小写字母、数字和连字符"),
            appId: z.string().regex(/^cli_[A-Za-z0-9]+$/),
            agent: z.string().min(1).default("assistant"),
            enabled: z.boolean().default(true),
            ownerOpenId: z.string().optional(),
            /** Whose assistant this bot is (src/agents/assistants.ts): a member's runs as that member; left out, the owner's. `ownerOpenId` is then that person's id in this app. */
            userId: z.string().max(64).optional(),
            /** What the assistant is called and what it is for (shown to the other bots and on the node's card). */
            name: z.string().max(40).optional(),
            description: z.string().max(200).optional(),
            /** Turns a day in this bot's conversations; past it the sender is told to come back tomorrow. */
            dailyRuns: z.number().int().min(1).max(100000).optional(),
          }),
        )
        .default([])
        .refine((bots) => new Set(bots.map((b) => b.id)).size === bots.length, "机器人 id 不能重复"),
      /** Bots @-ing one another in a chat: at most this many hand-offs in a row before a person speaks again. */
      botRelay: z.number().int().min(0).max(20).default(4),
      /** Watched groups: the decision model screens each batch before the handler runs (channels/lark-watch.ts prefilterBatch); a watch may say otherwise. */
      watchPrefilter: z.boolean().default(true),
      /** Reading the owner's own Feishu (lark-cli, user identity, read-only). */
      capture: z
        .object({
          /** all: every chat with new messages (minus excluded); subscribed: only chosen chats; off. */
          mode: z.enum(["all", "subscribed", "off"]).default("subscribed"),
          exclude: z.array(z.string()).default([]),
          /** Space for captured chats without their own mapping. */
          space: z.string().default("personal"),
          /** First read of a chat goes back this far. */
          lookbackHours: z.number().default(72),
          /** Stop scanning after this many chats in a row without anything new (chats come most-recent first). */
          quietStop: z.number().int().default(8),
          maxChats: z.number().int().default(300),
          /** Download images/files in messages and import them; import Feishu docs linked in messages. */
          attachments: z.boolean().default(true),
          docs: z.boolean().default(true),
          /** Docs (docx, old docs, wiki) the owner opened in the last `recentDocsDays`, read before the chats; each once, updates by the docs check. */
          recentDocs: z.boolean().default(true),
          recentDocsDays: z.number().int().min(1).max(90).default(7),
          /** Feishu docs: videos/attachments up to this size are downloaded (images and whiteboards always). */
          docMediaMaxMB: z.number().min(0).default(100),
          /** Feishu docs: levels of linked docs imported along with a doc (0 = none), at most docMaxLinked per doc. */
          docLinkDepth: z.number().int().min(0).max(5).default(2),
          docMaxLinked: z.number().int().min(0).default(30),
          /**
           * Wiki pages: their child nodes in the knowledge base count as links of the same level (at most
           * docWikiChildren per page). One import reads at most docMaxPerImport docs in all (links, children,
           * their links); bigger trees go through a wiki crawl (lark-wiki-crawl.ts), batch by batch.
           */
          docWikiChildren: z.number().int().min(0).default(50),
          docMaxPerImport: z.number().int().min(1).default(100),
          /** A wiki crawl reads at most this many docs unless told otherwise. */
          wikiCrawlMaxDocs: z.number().int().min(1).default(2000),
          /** Linked docs that could not be read: retried every docRetryHours, at most docRetryMax times, then given up quietly. */
          docRetryHours: z.number().min(1).default(6),
          docRetryMax: z.number().int().min(0).default(3),
          /** Update checks: a doc is checked once at each of these many days after its last edit; never after the last one. */
          docRecheckDays: z.array(z.number().positive()).default([7, 30, 90, 180, 365]),
          calendar: z.boolean().default(true),
          minutes: z.boolean().default(true),
          /**
           * What happens to new messages by kind of chat (a chat's own setting wins):
           * ingest = keep and let the ingest role turn them into memories/items;
           * involved = keep, and ingest only batches where the owner speaks, is @-mentioned or
           *   replies in the topic; store = keep searchable, never ingest; skip = do not read.
           * p2p = one-to-one with a person, bot = one-to-one with a bot/app (notifications),
           * group = regular group, topic = topic group, muted = any chat set to do-not-disturb.
           * omem's own bot chat is never captured.
           */
          policies: z
            .object({
              p2p: capturePolicy.default("ingest"),
              bot: capturePolicy.default("store"),
              group: capturePolicy.default("involved"),
              topic: capturePolicy.default("involved"),
              muted: capturePolicy.default("skip"),
            })
            .default({ p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" }),
          /**
           * History before the first read: chats captured for the first time whose policy is in
           * `policies` get `days` of history (0 = none), a few pages per poll, into monthly archive
           * sources. Any chat can be backfilled on request (web, set_lark_backfill).
           */
          backfill: z
            .object({
              days: z.number().int().min(0).default(30),
              policies: z.array(capturePolicy).default(["ingest"]),
              /** History pages fetched per minute, all chats together (one page is 50 messages). */
              pagesPerMinute: z.number().int().min(1).max(300).default(20),
              /** Chats read at the same time. */
              concurrency: z.number().int().min(1).max(8).default(2),
            })
            .default({ days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 }),
        })
        .default({
          mode: "subscribed",
          exclude: [],
          space: "personal",
          lookbackHours: 72,
          quietStop: 8,
          maxChats: 300,
          attachments: true,
          docs: true,
          recentDocs: true,
          recentDocsDays: 7,
          docMediaMaxMB: 100,
          docLinkDepth: 2,
          docMaxLinked: 30,
          docWikiChildren: 50,
          docMaxPerImport: 100,
          wikiCrawlMaxDocs: 2000,
          docRetryHours: 6,
          docRetryMax: 3,
          docRecheckDays: [7, 30, 90, 180, 365],
          calendar: true,
          minutes: true,
          policies: { p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" },
          backfill: { days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 },
        }),
      /**
       * People who are not users @-ing the bot in a group (or writing to it one-to-one when `p2p`),
       * and other bots @-ing it: the gatekeeper role decides whether to answer, refuse or ignore,
       * and the guest role answers with read tools only, in the group's space (never a personal
       * one) and `spaces`. Off: they get nothing, as before.
       */
      guests: z
        .object({
          enabled: z.boolean().default(false),
          p2p: z.boolean().default(false),
          spaces: z.array(z.string()).default([]),
          perHour: z.number().int().min(1).max(200).default(20),
          /**
           * In a group the owner is in: guest = as anywhere else (gatekeeper, then the guest role);
           * gated = the gatekeeper checks, then the assistant answers as in the owner's own chats;
           * free = the assistant answers right away.
           */
          ownerPresent: z.enum(["guest", "gated", "free"]).default("guest"),
          /**
           * 完全访问 for runs answering guests (the guest role, and the assistant's turns that answer
           * a guest when ownerPresent is gated / free): commands outside the backend's sandbox, no approvals.
           */
          fullAccess: z.boolean().default(false),
        })
        .default({ enabled: false, p2p: false, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false }),
      /**
       * Commands the owner types in a one-to-one chat with someone (read with lark-cli once a
       * minute): `ai` has the assistant handle it and answer there as the owner, signed; `group`
       * makes a group of the owner, that person and the bot, where the bot carries on.
       */
      commands: z
        .object({
          enabled: z.boolean().default(false),
          ai: z.string().min(1).default("/ai"),
          group: z.string().min(1).default("/ai拉群"),
          signature: z.string().default("（此消息由 AI 代发）"),
          context: z.number().int().min(1).max(100).default(30),
          /** How `/ai` sends as the owner: lark-cli's user identity, or a one-off Doubao session (channels/doubao-send.ts). */
          signedVia: z.enum(["lark-cli", "doubao"]).default("lark-cli"),
        })
        .default({ enabled: false, ai: "/ai", group: "/ai拉群", signature: "（此消息由 AI 代发）", context: 30, signedVia: "lark-cli" }),
      /**
       * Adding members to the owner's groups as the owner (`lark_invite`, src/channels/lark-invite.ts):
       * people always wait for the owner's OK; bots omem knows by name join directly unless `botApproval`.
       */
      invite: z
        .object({
          botApproval: z.boolean().default(false),
        })
        .default({ botApproval: false }),
      /**
       * Knowledge bases the owner can see (src/channels/lark-knowledge.ts, read-only): discovered weekly,
       * sorted into spaces by the kb-scout role along `direction` (the owner's words), and read a little
       * every night: `dailyDocs` docs in all, shared by the mapped ones by priority. `autoApply`: the
       * scout's map/ignore proposals take effect in safe mode, creates too in all; off waits for the owner.
       * `origin`: host of the doc links (e.g. https://tenant.larkoffice.com); by default the one most
       * captured docs use.
       *
       * Reading and digesting keep their own pace. `readMode` nightly reads `dailyDocs` with the
       * nightly task; steady reads `steady.docs` every `steady.minutes` all day and the nightly task
       * reads nothing. What was read waits (searchable, not digested) until the nightly task hands
       * `digestDocs` of it to understanding (unset: as many as `dailyDocs`; 0: only when the owner asks).
       */
      knowledge: z
        .object({
          direction: z.string().max(4000).default(""),
          autoApply: z.preprocess((v) => v === true ? "all" : v === false ? "off" : v, z.enum(["off", "safe", "all"]).default("safe")),
          dailyDocs: z.number().int().min(0).max(2000).default(30),
          readMode: z.enum(["nightly", "steady"]).default("nightly"),
          steady: z.object({ minutes: z.number().int().min(1).max(1440).default(5), docs: z.number().int().min(1).max(200).default(1) }).default({ minutes: 5, docs: 1 }),
          digestDocs: z.number().int().min(0).max(5000).optional(),
          origin: z.string().url().optional(),
        })
        .default({ direction: "", autoApply: "safe", dailyDocs: 30, readMode: "nightly", steady: { minutes: 5, docs: 1 } }),
    })
    .default({
      enabled: false,
      appSecretEnv: "OMEM_LARK_APP_SECRET",
      webApp: false,
      defaultSpace: "personal",
      bots: [],
      botRelay: 4,
      watchPrefilter: true,
      capture: {
        mode: "subscribed",
        exclude: [],
        space: "personal",
        lookbackHours: 72,
        quietStop: 8,
        maxChats: 300,
        attachments: true,
        docs: true,
        recentDocs: true,
        recentDocsDays: 7,
        docMediaMaxMB: 100,
        docLinkDepth: 2,
        docMaxLinked: 30,
        docWikiChildren: 50,
        docMaxPerImport: 100,
        wikiCrawlMaxDocs: 2000,
        docRetryHours: 6,
        docRetryMax: 3,
        docRecheckDays: [7, 30, 90, 180, 365],
        calendar: true,
        minutes: true,
        policies: { p2p: "ingest", bot: "store", group: "involved", topic: "involved", muted: "skip" },
        backfill: { days: 30, policies: ["ingest"], pagesPerMinute: 20, concurrency: 2 },
      },
      guests: { enabled: false, p2p: false, spaces: [], perHour: 20, ownerPresent: "guest", fullAccess: false },
      commands: { enabled: false, ai: "/ai", group: "/ai拉群", signature: "（此消息由 AI 代发）", context: 30, signedVia: "lark-cli" },
      invite: { botApproval: false },
      knowledge: { direction: "", autoApply: "safe", dailyDocs: 30, readMode: "nightly", steady: { minutes: 5, docs: 1 } },
    }),
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      tokenEnv: z.string().default("OMEM_TELEGRAM_TOKEN"),
      ownerChatId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
    })
    .default({ enabled: false, tokenEnv: "OMEM_TELEGRAM_TOKEN", defaultSpace: "personal" }),
  /**
   * 有人找你 (src/mentions/mentions.ts, docs/v2/mentions.md): someone @-ing the owner in a group, or
   * writing to them one-to-one (`p2p`), on any chat channel — for what no rule took. Free checks first
   * (after `delayMinutes`: read, reacted, answered, or a watch already on it); then one small judgement
   * (the mention-triage role, on the decision model; `noDecision` without one): ignore, a short
   * reminder, or handle — the main assistant (or an Agent 档案) reads up and tells the owner, the short
   * reminder going out when it fails or runs past `timeoutMinutes`. `guidance`: the owner's words for
   * the triage. `perDay`: triages and handlings a day, past which the short reminder goes out.
   * `firstLook` (帮你回复, docs/v2/first-look.md): before a handling, the fast first look (role first-look,
   * the cheap tier) tries to answer within its budget. An answer reaches the owner as the reminder with the
   * reply drafted under it, a question for the owner as a reminder, nothing to say as nothing; only what it
   * cannot answer goes on to the handling, with what it found. It counts as the handling it may replace.
   * `reply.<channel>`: whether the handler may answer the asker there — off, a draft the owner sends
   * with one click, or auto (only when the triage also found it can move on alone). On Feishu a private
   * chat is answered in a group of the owner, them and the bot (`p2pVia: group`) or as the owner, signed
   * (`signedVia`: lark-cli, or Doubao where the tenant keeps lark-cli from sending private messages).
   */
  mentions: z
    .object({
      enabled: z.boolean().default(true),
      p2p: z.boolean().default(true),
      delayMinutes: z.number().int().min(0).max(240).default(3),
      /** Which of the owner's own signals mean they have it already: read, an emoji reaction, a reply after it. */
      skipWhen: z.object({ read: z.boolean().default(true), reacted: z.boolean().default(true), replied: z.boolean().default(true) }).default({ read: true, reacted: true, replied: true }),
      timeoutMinutes: z.number().int().min(1).max(60).default(10),
      guidance: z.string().max(4000).default(""),
      noDecision: z.enum(["general", "notify", "handle"]).default("general"),
      perDay: z.object({ triage: z.number().int().min(0).max(1000).default(80), handle: z.number().int().min(0).max(10000).default(1000) }).default({ triage: 80, handle: 1000 }),
      firstLook: z.boolean().default(false),
      /** Where the reminder of a group mention goes: that group, as a card only the owner sees (falls back to the private chat when it cannot be sent there), or the private chat with the bot. */
      to: z.enum(["ephemeral", "dm"]).default("ephemeral"),
      reply: z
        .object({
          lark: z
            .object({
              group: z.enum(["off", "draft", "auto"]).default("off"),
              p2p: z.enum(["off", "draft", "auto"]).default("off"),
              p2pVia: z.enum(["group", "signed"]).default("group"),
              /** `signed` goes out as the owner through lark-cli, or through a one-off Doubao session where lark-cli may not send (channels/doubao-send.ts). */
              signedVia: z.enum(["lark-cli", "doubao"]).default("lark-cli"),
            })
            .default({ group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" }),
          /**
           * After this many drafts in a row sent exactly as drafted (per kind of chat), the owner is asked
           * once whether such replies may go out by themselves (mentions/reply-ladder.ts); 0: never asked.
           * Absent = 10.
           */
          promoteAfter: z.number().int().min(0).max(100).optional(),
        })
        .default({ lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } }),
    })
    .default({ enabled: true, p2p: true, delayMinutes: 3, skipWhen: { read: true, reacted: true, replied: true }, timeoutMinutes: 10, guidance: "", noDecision: "general", perDay: { triage: 80, handle: 1000 }, firstLook: false, to: "ephemeral", reply: { lark: { group: "off", p2p: "off", p2pVia: "group", signedVia: "lark-cli" } } }),
  /**
   * When omem may push to chat channels. Defaults:
   * - quiet hours: nothing outside urgent/overdue 22:00–09:00 local;
   * - onlyUnread: when the triggering Feishu message is known to be read by the owner, skip it;
   * - firstNudgeDelayMinutes: grace period for a normal, non-overdue item's first
   *   nudge — give the owner time to handle it in their own rhythm; urgent/overdue/scheduled bypass.
   */
  notify: z
    .object({
      outlets: z.record(z.string(), outletSettings).default({}),
      outletAskGrants: z.record(z.string(), z.record(z.string(), z.array(z.string()))).default({}),
      onlyUnread: z.boolean().default(true),
      learnFromReactions: z.boolean().default(true),
      firstNudgeDelayMinutes: z.number().int().min(0).default(30),
      quietStart: z.number().int().min(0).max(23).default(22),
      quietEnd: z.number().int().min(0).max(23).default(9),
      /** When what was sent as `later` (nothing to do now: finished background work, reports) goes out together, HH:mm on the server's clock; empty = at once, like normal ones. */
      laterTimes: z.array(z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/)).max(12).default(["09:30", "13:30", "18:30"]),
      /**
       * One card in the morning (items/today.ts): the lines' next steps, what waits on the owner, what the
       * night's work proposed. Off: the next-step card, the item digest and the nightly line proposals go out
       * on their own, at their own times. `at` is HH:mm in `timezone`.
       */
      today: z.object({ enabled: z.boolean().default(true), at: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).default("09:30") }).default({ enabled: true, at: "09:30" }),
      /**
       * Item notices the assistant starts by itself (整理, the patrol, an item's follow-up and wrap-up,
       * flows, the item digest; core/item-push.ts): whether they reach the owner's own Feishu. Off: kept on
       * the web list only. The members' switch is `members.assist` (`push`); a file from before keeps its
       * `members` / `people` there (moveOldSettings). Owner only.
       */
      itemPush: z.object({ owner: z.boolean().default(true) }).default(() => ({ owner: true })),
    })
    .default(() => ({ outlets: {}, outletAskGrants: {}, onlyUnread: true, learnFromReactions: true, firstNudgeDelayMinutes: 30, quietStart: 22, quietEnd: 9, laterTimes: ["09:30", "13:30", "18:30"], today: { enabled: true, at: "09:30" }, itemPush: { owner: true } })),
  /**
   * What the owner turns on for the members' assistants (docs/v2/team-work.md 第 1、2 节, core/member-assist.ts):
   * a default for every member and an override per member (`people`, by user id; a key left out follows the
   * default). Owner only. A member may turn `push` and `today` off (or back on) for themselves in their own
   * settings, except where the owner's override for them says off.
   */
  members: z.object({
    assist: z.object({
      defaults: memberAssistValues.default(() => memberAssistValues.parse({})),
      people: z.record(z.string().min(1).max(100), memberAssistOverride).default(() => ({})),
    }).default(() => ({ defaults: memberAssistValues.parse({}), people: {} })),
  }).default(() => ({ assist: { defaults: memberAssistValues.parse({}), people: {} } })),
  /**
   * MCP servers the owner set up for agents (Agent 页 → MCP, agents/mcp-servers.ts): a command to
   * start (stdio) or a URL (HTTP). An Agent 档案 names the ones it uses (`mcpServers`), a built-in
   * role in its overlay; only the owner's own runs are given them. `env` / `headers` list the names
   * only: their values are keys and live in the secrets file, never here or in the library's Git.
   * `readOnly`: it only looks things up — the only kind a nightly replay arm is given.
   */
  mcp: z
    .object({
      servers: z
        .record(
          z.string(),
          z.object({
            description: z.string().default(""),
            command: z.string().optional(),
            args: z.array(z.string()).default([]),
            env: z.array(z.string()).default([]),
            url: z.string().optional(),
            headers: z.array(z.string()).default([]),
            readOnly: z.boolean().default(false),
          }),
        )
        .default({}),
    })
    .default(() => ({ servers: {} })),
  /**
   * The nightly audit (quality/audit.ts): pages the agents wrote on their own (while taking material
   * in, fixing pages after a source changed, distilling…) are sampled and read by the checker role.
   * `max` pages a night, at most `perPipeline` from one kind of run, among those written in the last
   * `lookbackDays`. A kind of run whose share of pages without factual findings over `days` days
   * (with at least `minSamples` judged) falls below `threshold` has every page audited, up to
   * `strictMax` a night, until the share is back. `fix`: which pages go back to a writer — those
   * with factual findings (`wrong`), also those with writing findings only (`all`), or none (`off`).
   */
  quality: z
    .object({
      audit: z
        .object({
          enabled: z.boolean().default(true),
          max: z.number().int().min(1).max(100).default(8),
          levels: z.number().int().min(0).max(100).default(6),
          perPipeline: z.number().int().min(1).max(50).default(3),
          strictMax: z.number().int().min(1).max(100).default(12),
          lookbackDays: z.number().int().min(1).max(30).default(3),
          days: z.number().int().min(1).max(90).default(14),
          minSamples: z.number().int().min(1).max(100).default(6),
          threshold: z.number().min(0).max(1).default(0.8),
          fix: z.enum(["off", "wrong", "all"]).default("wrong"),
        })
        .default(() => ({ enabled: true, max: 8, levels: 6, perPipeline: 3, strictMax: 12, lookbackDays: 3, days: 14, minSamples: 6, threshold: 0.8, fix: "wrong" as const })),
    })
    .default(() => ({ audit: { enabled: true, max: 8, levels: 6, perPipeline: 3, strictMax: 12, lookbackDays: 3, days: 14, minSamples: 6, threshold: 0.8, fix: "wrong" as const } })),
  /**
   * The heartbeat (agents/jobs.ts): due reminders are delivered by the host; the agent is only needed
   * when new material may bear on something watched or waited for. `gate: decision` asks the decision
   * model first (agents/heartbeat-gate.ts) and skips the agent on a "no"; what was skipped is handed
   * to the agent in a full sweep at least every `sweepHours`. `off`: the agent looks every time.
   */
  heartbeat: z
    .object({ gate: z.enum(["off", "decision"]).default("decision"), sweepHours: z.number().min(1).max(72).default(12) })
    .default({ gate: "decision", sweepHours: 12 }),
  /**
   * The fast path (docs/v2/first-look.md): where a first look's message goes when a rule action or a
   * 关注 does not say — the triggering chat, the owning user's private chat with the bot, or a card in
   * the group only that user sees (falls back to the private chat when it cannot be sent).
   */
  firstLook: z
    .object({ to: z.enum(["chat", "dm", "ephemeral"]).default("dm") })
    .default({ to: "dm" }),
  /**
   * Reactions on what the bots sent (src/channels/lark-feedback.ts). Feishu emoji_type names, matched
   * without case; anything not listed is neutral. Acknowledgements (OK, DONE, +1…) say "received", not
   * "good": they are kept apart and do not count as quality.
   */
  feedback: z
    .object({
      emoji: z
        .object({
          positive: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.positive),
          negative: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.negative),
          ack: z.array(z.string()).default(DEFAULT_FEEDBACK_EMOJI.ack),
        })
        .default(DEFAULT_FEEDBACK_EMOJI),
    })
    .default({ emoji: DEFAULT_FEEDBACK_EMOJI }),
  /**
   * The agents' own skill folders (src/agents/agent-skills.ts, docs/v2/agent-skills.md). `takeOver`
   * (off by default): every `everyMinutes` the skills other tools installed there move into the
   * library, grouped, and the folders keep only the omem guide and one hub per group that is on.
   * `extraDirs`: folders to take over besides the known agents' (taken from, never written to).
   * `autoOrganize` (on by default): skills that arrive, whose description changes, or the owner's
   * ungrouped skills once there are many, are handed to the skill-organizer role to group and file.
   */
  agentSkills: z
    .object({
      takeOver: z.boolean().default(false),
      everyMinutes: z.number().int().min(1).max(1440).default(10),
      extraDirs: z.array(z.string().min(1)).max(20).default([]),
      autoOrganize: z.boolean().default(true),
    })
    .default({ takeOver: false, everyMinutes: 10, extraDirs: [], autoOrganize: true }),
  /**
   * Nightly replay (docs/v2/replay.md): the scheduled job `replay` (off by default) picks `max` past
   * questions a night and answers each again as of its time, a baseline re-run against one variant.
   * No token limits: the owner sets how many questions; each arm is an ordinary run with its usual
   * time limit. The judge is the built-in role replay-judge, whose AI the owner must choose first.
   */
  replay: z
    .object({
      skills: z.object({ adoptAfter: z.number().int().min(0).default(2) }).default(() => ({ adoptAfter: 2 })),
      max: z.number().int().min(1).max(20).default(1),
      /** Questions are picked from runs of the last this many days. */
      days: z.number().int().min(1).max(14).default(3),
      /** Task types the judge labels questions with (routing evidence is kept per type). */
      taskTypes: z.array(z.string().trim().min(1).max(20)).min(1).max(20).default(DEFAULT_REPLAY_TASK_TYPES),
      /** Signal → axes to try in order; the first that applies and was not tried on that question is used. */
      plan: replayPlanSchema.default(() => structuredClone(DEFAULT_REPLAY_PLAN)),
      /** The A axis: models from cheaper to stronger. Without it, one effort level down / up on the same model. */
      models: z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).default([]),
    })
    .prefault({}),
  /**
   * Items close themselves: one with no new progress for `days[kind]` (counted from its
   * last activity: the owner touching it or new evidence) becomes "expired"; a reminder
   * expires `days.reminder` after its time. A due or reminder time still ahead holds it open.
   * `infer`: an item whose source chat shows the owner acting on it afterwards is checked by
   * the item-follow role (its 收尾 section) and closed as done with its reason. Both are undone from the item.
   */
  items: z
    .object({
      expiry: z.boolean().default(true),
      days: z
        .object({
          todo: z.number().int().min(1).max(365).default(14),
          decision: z.number().int().min(1).max(365).default(7),
          watch: z.number().int().min(1).max(365).default(7),
          waiting: z.number().int().min(1).max(365).default(14),
          reminder: z.number().int().min(1).max(365).default(1),
        })
        .default({ todo: 14, decision: 7, watch: 7, waiting: 14, reminder: 1 }),
      infer: z.boolean().default(true),
    })
    .default({ expiry: true, days: { todo: 14, decision: 7, watch: 7, waiting: 14, reminder: 1 }, infer: true }),
  longTasks: z.object({
    auto: z.object({
      studies: z.boolean().default(true), code: z.boolean().default(true), agentWork: z.boolean().default(true),
      minTasks: z.number().int().positive().default(6), minRounds: z.number().int().positive().default(3),
    }).prefault({}),
    supervisor: supervisorAiSchema.optional().describe("长任务跟进用的 AI"),
    checkMinutes: z.number().int().positive().default(40),
  }).prefault({}),
  /**
   * The owner's work state (docs/v2/work-state.md): the nightly `work-state` job hands the role of
   * that name `days` of facts (chats the owner spoke in, documents, coding, items, meetings, asks)
   * and rewrites the page personal/state/work, then updates up to `people` person cards
   * (personal/people/*) of those with new messages. `inject`: a summary of up to `briefChars` goes
   * into the main assistant's turns, the patrol, the triage of 有人找你 and meeting summaries.
   */
  studies: z.object({
    envs: z.array(z.object({
      id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/).refine((s) => s.toLowerCase() !== "local", "local 是内置环境"),
      name: z.string().trim().min(1).max(100), note: z.string().max(12000),
      ai: z.union([z.string().min(1), z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })]).optional(),
      thirdParty: z.boolean(),
      /** Trials in this environment go to this paired device of the owner's (studies/remote.ts); it runs them with its own AI. */
      peer: z.string().trim().min(1).max(80).optional(),
    })).default([]).superRefine((envs, ctx) => {
      const names = new Set(["local", "本机"]);
      for (const e of envs) {
        const keys = [...new Set([e.id.toLowerCase(), e.name.toLowerCase()])];
        if (keys.some((k) => names.has(k))) ctx.addIssue({ code: "custom", message: "执行环境的 id 和名字不能重名或占用本机" });
        keys.forEach((k) => names.add(k));
      }
    }),
  }).default(() => ({ envs: [] })),
  flows: z.object({
    commits: z.object({ enabled: z.boolean().default(true), quietMinutes: z.number().min(0).max(1440).default(30) }).default(() => ({ enabled: true, quietMinutes: 30 })),
    gateLadder: z.object({ enabled: z.boolean().default(true), after: z.number().int().min(1).max(1000).default(5) }).default(() => ({ enabled: true, after: 5 })),
    follow: z.object({
      enabled: z.boolean().default(true),
      quietMinutes: z.number().min(0).max(1440).default(20),
      maxMessages: z.number().int().min(1).max(1000).default(30),
      maxRunsPerDay: z.number().int().min(0).max(100000).default(12),
    }).default(() => ({ enabled: true, quietMinutes: 20, maxMessages: 30, maxRunsPerDay: 12 })),
    idleRounds: z.number().int().min(1).max(100).default(3),
    autoAdvance: z.number().int().min(1).max(20).default(3),
    staleDays: z.number().min(1).max(365).default(2),
  }).default(() => ({ commits: { enabled: true, quietMinutes: 30 }, autoAdvance: 3, staleDays: 2, idleRounds: 3, gateLadder: { enabled: true, after: 5 }, follow: { enabled: true, quietMinutes: 20, maxMessages: 30, maxRunsPerDay: 12 } })),
  /**
   * Work lines (items/lifecycle.ts): a line that looks done is watched `watchDays` (its 关注 still reads its
   * groups, its metrics are still taken) and ends by itself once nothing new came up in that time.
   */
  workLines: z.object({
    watchDays: z.number().int().min(1).max(60).default(14),
  }).default(() => ({ watchDays: 14 })),
  workState: z
    .object({
      days: z.number().int().min(3).max(60).default(21),
      people: z.number().int().min(0).max(50).default(8),
      briefChars: z.number().int().min(100).max(2000).default(500),
      inject: z.boolean().default(true),
    })
    .default({ days: 21, people: 8, briefChars: 500, inject: true }),
  /**
   * Compressing stored media (src/core/media.ts): how many ffmpeg run at once, and whether media
   * downloaded from now on is compressed by itself (with these settings) while ffmpeg is there.
   */
  media: z
    .object({
      concurrency: z.number().int().min(1).max(64).default(2),
      auto: z
        .object({
          enabled: z.boolean().default(false),
          types: z.array(z.enum(["image", "video", "audio"])).min(1).default(["image", "video", "audio"]),
          mode: z.enum(["lossless", "lossy"]).default("lossy"),
          quality: z.enum(["high", "medium", "low"]).default("medium"),
          maxSide: z.number().int().min(0).max(16384).default(0),
          minBytes: z.number().int().min(0).default(100 * 1024),
          deleteOriginals: z.boolean().default(true),
        })
        .default({ enabled: false, types: ["image", "video", "audio"], mode: "lossy", quality: "medium", maxSide: 0, minBytes: 100 * 1024, deleteOriginals: true }),
    })
    .default({ concurrency: 2, auto: { enabled: false, types: ["image", "video", "audio"], mode: "lossy", quality: "medium", maxSide: 0, minBytes: 100 * 1024, deleteOriginals: true } }),
  /**
   * Diagnostics of omem itself. `heapSampling`: the service samples where the V8 heap's live objects
   * were allocated, in process (node:inspector, no port), and saves the samples under
   * `<home>/cache/heap-sampling` (src/core/heap-sampling.ts). Read on every check, so turning it off
   * applies without a restart.
   */
  diag: z
    .object({ heapSampling: z.boolean().default(false) })
    .default({ heapSampling: false }),
  /** OneBot v11 forward WebSocket: QQ (NapCat / LLOneBot / Lagrange) and compatible WeChat bridges. */
  onebot: z
    .object({
      enabled: z.boolean().default(false),
      name: z.string().default("QQ"),
      url: z.string().optional(),
      tokenEnv: z.string().optional(),
      ownerUserId: z.string().optional(),
      defaultSpace: z.string().default("personal"),
      groupSpaces: z.record(z.string(), z.string()).default({}),
    })
    .default({ enabled: false, name: "QQ", defaultSpace: "personal", groupSpaces: {} }),
});
export type Config = z.infer<typeof configSchema>;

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

export function loadConfig(home = omemHome()): Config {
  mkdirSync(home, { recursive: true });
  const path = configPath(home);
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  // Before 2026-10-18 the default was 127.0.0.1, and saveConfig writes every field, so
  // that value in a file is the old default rather than a choice; "localhost" is how to
  // keep it local now.
  if (raw.host === "127.0.0.1") delete raw.host;
  moveOldSettings(raw);
  const config = configSchema.loose().parse(raw);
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
 * until 2026-12-06; it is `push` in `members.assist` now (docs/v2/team-work.md 第 2 节). Carried over as it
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
  let theirs: unknown;
  try {
    theirs = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    // The file may still have settings in their old place: merged as they are now, or they would come back.
    if (isObject(theirs)) moveOldSettings(theirs);
  } catch {
    theirs = undefined;
  }
  let merged = base && isObject(theirs) ? mergeConfig(base, config, theirs) : config;
  let parsed: Config | undefined;
  if (merged !== config) {
    // A file another hand left unreadable for this version is overwritten as before, not merged.
    const r = configSchema.loose().safeParse((merged as { host?: string }).host === "127.0.0.1" ? { ...(merged as object), host: undefined } : merged);
    if (r.success) parsed = r.data;
    else merged = config;
  }
  if (parsed && process.env.OMEM_PORT) parsed.port = Number(process.env.OMEM_PORT);
  const candidate = parsed ?? config;
  function write() {
    mkdirSync(home, { recursive: true });
    const security = candidate.security;
    const persisted = { ...(merged as Config), security: { egress: security.egress, operationRules: security.operationRules,
      ...(security.protectedCommands.length > 0 && { protectedCommands: security.protectedCommands }) } };
    writeFileSync(path, JSON.stringify(persisted, null, 2) + "\n");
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
