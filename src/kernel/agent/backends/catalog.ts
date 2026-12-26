import type { QuotaCommand } from "../accounts/quota-command.ts";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { AgentProfile } from "../../../core/config.ts";
import { commandExists } from "../host/spawn.ts";

/**
 * Known ACP agents. Each runs as a local command speaking ACP over stdio;
 * omem only needs the command and its ACP arguments. `npm` / `install` are
 * hints for setup; agents not listed here can be added from the official
 * ACP registry (`omem agents registry`) or by hand in config.agents.profiles.
 */
export type CatalogEntry = {
  memberModelSource?: string;
  /** Writable state of the local login beyond its session history and skill directory. */
  statePaths?: string[];
  stateFiles?: string[];
  plugin?: string;
  pluginName?: string;
  /** Names to inherit from the host environment; values are never stored in the manifest. */
  envNames?: string[];
  /**
   * Settings the agent takes when it starts, as a JSON object in an environment variable (`env`), and the keys
   * its model and thinking level go by there. A run that names a model or a level writes them in, so the
   * session starts on them whatever the agent's model catalog lists at that moment (acp.ts openAcp).
   */
  launchConfig?: { env: string; model?: string; effort?: string };
  egressHosts?: string[];
  id: string;
  name: string;
  command: string;
  args?: string[];
  /** Archive via the same executable when the ACP agent does not advertise session/delete. */
  archiveArgs?: string[];
  sessionHistory?: AgentProfile["sessionHistory"];
  env?: Record<string, string>;
  /** npm package that provides `command` (enables `npm i -g` / npx in setup). */
  npm?: string;
  /** Install hint when there is no npm package. */
  install?: string;
  model?: string;
  effort?: string;
  /** Earlier default args: a saved profile still using one of them gets the current `args`. */
  previousArgs?: string[][];
  /**
   * Turns off the agent's own memory across sessions, at every launch (ACP and the CLI fallback): omem's memory is the
   * one place for it. The agent's own would sit outside spaces and users (one store for everyone a machine runs for),
   * and its index is read before omem's tools on every turn. `args` go before a CLI subcommand.
   */
  ownMemoryOff?: { args?: string[]; env?: Record<string, string> };
  /**
   * Keeps the agent's work inside the turn, at every launch: no commands left running in the background
   * after it answers, and no running command moved to the background when omem steers mid-turn. omem ends
   * the run when the turn ends, so a turn that stops to wait for a background task hands its waiting words
   * over as the answer, and the task goes on between turns without the run's logins. To wait, the agent sets
   * a `wake`.
   */
  inTurnOnly?: { args?: string[]; env?: Record<string, string> };
  /**
   * The agent runs the commands it starts in a sandbox of its own, writable only in its working folder and
   * /tmp: how it is told about the other folders omem lets the run write (its scratch and artifact folders,
   * the workspace, folders the owner opened), so what omem announces as writable is. `codex-permissions`:
   * a permission profile extending the agent's `:workspace` one, made the default with `-c` (Codex-family
   * config). A session mode set afterwards replaces it, so omem sets none when the current one is wanted.
   */
  extraWritable?: "codex-permissions";
  /**
   * The backend runs one command in the sandbox of its own without a model: the arguments before the
   * command (Codex-family `sandbox`). The conformance matrix (sandbox-conformance.ts) uses it to try the
   * folders omem tells the backend are writable; a backend without it is left to a real session.
   */
  commandSandbox?: string[];
  /** The native CLI supports exec --add-dir and can verify the same roots with this subcommand.
   * The ACP adapter and the CLI can share an account without sharing a command line. */
  cliSandbox?: string[];
  /**
   * How the plan's usage limits of the logged-in account can be read (agents/quota.ts):
   * `codex-app-server` asks `codex app-server` (account/rateLimits/read), `claude-usage` runs the
   * local `/usage` command in an ACP session; `antigravity-usage` reads the CLI's structured /usage.
   * Accounts behind an API key have none.
   */
  quota?: "codex-app-server" | "claude-usage" | "antigravity-usage" | QuotaCommand;
  /** The provider reports queue positions explicitly. Never infer them from text in an answer. */
  structuredQueue?: boolean;
  /**
   * What the `usage` of its `session/prompt` responses counts, as seen from the adapter (acp/updates.ts
   * promptUsageReader): `turn` that one prompt, `session` everything since the session began (how the ACP
   * draft words it). Not set: not known, and omem takes no token counts from it rather than guess.
   */
  promptUsage?: "turn" | "session";
  /** A rollout directory for usage only, for agents without sessionHistory cleanup. */
  tokenHistory?: { format: "codex-rollout" | "claude-project"; root: string; env: string; subdir: string };
  /**
   * Where the agent finds its own skills (agent-skills.ts takes them over when the owner turns that
   * on): `read` every folder it loads, `write` the one omem puts the omem guide and the group hubs in
   * (one per agent, so an agent reading two folders does not see them twice). `~` and
   * `${VAR:-default}` are expanded.
   */
  skills?: { read: string[]; write: string };
  /**
   * Each omem user can run this backend with an account of their own (docs/v2/kernel/agent-accounts.md):
   * the user's account folder is the HOME of a sandbox the agent starts in (agents/sandbox.ts). Only
   * backends with this field take part; everything that differs between them is written here.
   */
  account?: AccountSpec;
};

export type AccountSpec = {
  /** The command that logs in, checks and logs out, when not `command` (the ACP adapter is another program). `~` and `${VAR:-default}` expand. */
  cli?: string;
  /** Set at launch; `{home}` is the user's account folder (the sandbox's HOME). */
  env: Record<string, string>;
  /** Made beforehand under the account folder, 0700 (socket and temp folders). */
  dirs?: string[];
  /** This machine's installs the sandbox sees read-only (`~` and `${VAR:-default}` are the service's own). */
  mounts?: string[];
  /** What under the account folder belongs to this backend: removed when the user logs out of it. */
  owns: string[];
  /**
   * Logging in without a screen: arguments, and patterns that find the link and the code in what it prints.
   * `input`: the command then waits for the code the authorization page shows to be pasted back (a pattern
   * for its prompt); the page asks the person for it and omem writes it to the command.
   */
  login?: { args: string[]; url: string; code?: string; input?: string; qrArgs?: string[]; timeoutMs?: number };
  /** Exit code 0 is logged in; `user` finds the account name in the output. */
  status?: { args: string[]; user?: string };
  logout?: { args: string[] };
  /** Set only for the login, status and logout commands (not for runs): e.g. no display, so a login does not open a browser on the machine. */
  cliEnv?: Record<string, string>;
  /** A long-lived token can stand in for a login: the variable it goes in (kept in omem's vault, per user). */
  tokenEnv?: string;
};

// Patterns for what device logins print. Best effort: the first https link, a code like ABCD-1234.
const LOGIN_URL = "https://[^\\s\"'<>]+";
const DEVICE_CODE = "\\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\\b";

// promptUsage: what several prompts in one session reported (2026-12: claude-agent-acp 0.113, codex-acp 2.14,
// traex 0.221, agy), or the adapter's source where it could not run (gemini-cli 0.70). The others are not known yet.
export const acpCatalog: CatalogEntry[] = [
  {
    id: "codex", promptUsage: "turn", cliSandbox: ["sandbox"], launchConfig: { env: "CODEX_CONFIG", model: "model", effort: "model_reasoning_effort" }, egressHosts: ["api.openai.com","chatgpt.com","auth.openai.com"], name: "Codex", command: "codex-acp", npm: "@agentclientprotocol/codex-acp", model: "gpt-6.1-sol", effort: "low", sessionHistory: { format: "codex-rollout", root: "~/.codex", env: "CODEX_HOME" }, quota: "codex-app-server", skills: { read: ["${CODEX_HOME:-~/.codex}/skills", "~/.agents/skills"], write: "~/.agents/skills" },
    account: { cli: "codex", env: { CODEX_HOME: "{home}/.codex" }, dirs: [".codex"], owns: [".codex"], login: { args: ["login", "--device-auth"], url: LOGIN_URL, code: DEVICE_CODE, timeoutMs: 900_000 }, status: { args: ["login", "status"], user: "(?:as|account:?)\\s+([^\\s()]+@[^\\s()]+|[^\\s()]+)" }, logout: { args: ["logout"] } },
  },
  // headless_queue_status: traex reports the provider queue as session_info_update._meta.trae.queueStatus.
  {
    id: "traex", promptUsage: "turn", statePaths: ["${TRAE_HOME:-~/.trae}"], name: "TraeX", command: "traex", args: ["acp", "serve", "-c", "features.headless_queue_status=true"], ownMemoryOff: { args: ["-c", "features.memories=false"] }, extraWritable: "codex-permissions", commandSandbox: ["sandbox", "linux"], cliSandbox: ["sandbox", "linux"], archiveArgs: ["archive"], previousArgs: [["acp", "serve"]], model: "gpt-6.1-sol", effort: "low", install: "安装 TraeX CLI", skills: { read: ["${TRAE_HOME:-~/.trae}/skills", "~/.agents/skills"], write: "~/.agents/skills" },
    structuredQueue: true, tokenHistory: { format: "codex-rollout", root: "~/.trae", env: "TRAE_HOME", subdir: "cli" },
    quota: { command: "traex", args: ["debug", "models", "--remote"], skipLoadAbove: 200, mapping: {
      items: ["models"], model: ["slug"],
      loadPercent: ["business_metadata", "load", "load_percent"], queueSize: ["business_metadata", "load", "queue_size"],
      outQpm: ["business_metadata", "load", "out_qpm"], totalQpm: ["business_metadata", "load", "total_qpm"],
    } },
    // Its socket folder and temp folder must be private (0700) and not links.
    account: { env: { TRAE_HOME: "{home}/.trae", XDG_RUNTIME_DIR: "{home}/.run", TMPDIR: "{home}/.tmp" }, dirs: [".trae", ".run", ".tmp"], owns: [".trae"], login: { args: ["login", "--sso-device"], url: LOGIN_URL, code: DEVICE_CODE, timeoutMs: 900_000 }, status: { args: ["login", "status"], user: "(?:as|user:?|account:?)\\s+([^\\s()]+)" }, logout: { args: ["logout"] } },
  },
  {
    id: "claude", promptUsage: "turn", statePaths: ["${CLAUDE_CONFIG_DIR:-~/.claude}"], stateFiles: ["~/.claude.json"], egressHosts: ["api.anthropic.com","platform.claude.com"], name: "Claude Code", command: "claude-agent-acp", npm: "@agentclientprotocol/claude-agent-acp", ownMemoryOff: { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }, inTurnOnly: { env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } }, quota: "claude-usage", skills: { read: ["${CLAUDE_CONFIG_DIR:-~/.claude}/skills"], write: "${CLAUDE_CONFIG_DIR:-~/.claude}/skills" },
    tokenHistory: { format: "claude-project", root: "~/.claude", env: "CLAUDE_CONFIG_DIR", subdir: "projects" },
    // `claude setup-token` prints a long-lived token on the person's own machine; pasted here, it goes in the vault.
    account: { cli: "claude", env: { CLAUDE_CONFIG_DIR: "{home}/.claude" }, dirs: [".claude"], owns: [".claude", ".claude.json"], tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN", login: { args: ["auth", "login"], url: LOGIN_URL, input: "Paste code", timeoutMs: 900_000 }, status: { args: ["auth", "status"], user: "([^\\s\"]+@[^\\s\"]+)" } },
  },
  // Its own login needs a real terminal (it refuses to ask for the code when stdin is a pipe) and calls back to
  // a loopback port: from a page, only an API key works.
  {
    id: "gemini", promptUsage: "turn", statePaths: ["${GEMINI_CLI_HOME:-~}/.gemini"], egressHosts: ["generativelanguage.googleapis.com","cloudcode-pa.googleapis.com","oauth2.googleapis.com"], name: "Gemini CLI", command: "gemini", args: ["--acp"], npm: "@google/gemini-cli",
    account: { env: { GEMINI_CLI_HOME: "{home}" }, dirs: [".gemini"], owns: [".gemini"], tokenEnv: "GEMINI_API_KEY" },
  },
  {
    id: "antigravity", name: "Antigravity CLI", command: "agy", args: ["acp"], promptUsage: "turn", statePaths: ["~/.gemini/antigravity-cli", "${XDG_CONFIG_HOME:-~/.config}/antigravity"], quota: "antigravity-usage",
    install: "见 antigravity.google/docs/getting-started 安装官方 CLI，再运行 agy acp --login 登录",
    // With a D-Bus session it keeps the login in the system keyring, one per system user whatever HOME is. With no
    // bus it keeps it in $XDG_CONFIG_HOME/antigravity: its own config and runtime folders and no bus make a login of its own.
    // `acp --login` prints the link and waits for the code (or the page's whole URL) to be pasted back; `-p /usage` runs no model turn.
    account: {
      env: { XDG_CONFIG_HOME: "{home}/.config", XDG_RUNTIME_DIR: "{home}/.run", DBUS_SESSION_BUS_ADDRESS: "" }, dirs: [".config", ".run"], owns: [".config/antigravity", ".gemini/antigravity-cli"],
      cliEnv: { DISPLAY: "", WAYLAND_DISPLAY: "", BROWSER: "" },
      login: { args: ["acp", "--login"], url: LOGIN_URL, input: "paste the authorization code", timeoutMs: 900_000 }, status: { args: ["-p", "/usage", "--output-format", "json"] },
    },
  },
  // `login --device-code` prints GitHub's device page and a code; there is no status command, so the login's exit code says.
  {
    id: "copilot", statePaths: ["${COPILOT_HOME:-~/.copilot}"], name: "GitHub Copilot CLI", command: "copilot", args: ["--acp"], npm: "@github/copilot",
    account: { env: { COPILOT_HOME: "{home}/.copilot" }, dirs: [".copilot"], owns: [".copilot"], login: { args: ["login", "--device-code"], url: LOGIN_URL, code: DEVICE_CODE, timeoutMs: 900_000 }, tokenEnv: "COPILOT_GITHUB_TOKEN" },
  },
  { id: "qwen", statePaths: ["~/.qwen"], name: "Qwen Code", command: "qwen", args: ["--acp", "--experimental-skills"], previousArgs: [["--acp"]], npm: "@qwen-code/qwen-code" },
  { id: "cursor", statePaths: ["${CURSOR_CONFIG_DIR:-~/.cursor}/chats", "${XDG_CONFIG_HOME:-~/.config}/cursor"], stateFiles: ["${CURSOR_CONFIG_DIR:-~/.cursor}/auth.json"], name: "Cursor Agent", command: "cursor-agent", args: ["acp"], install: "curl https://cursor.com/install -fsS | bash（Windows 见 cursor.com/cli）" },
  // The npm package opencode-ai stays on 1.x; 2.x ships as a program (ACP registry: binary).
  { id: "opencode", statePaths: ["${XDG_DATA_HOME:-~/.local/share}/opencode", "${XDG_STATE_HOME:-~/.local/state}/opencode"], name: "OpenCode", command: "opencode", args: ["acp"], install: "curl -fsSL https://opencode.ai/install | bash（或从 ACP 注册表下载）" },
  { id: "goose", statePaths: ["${XDG_CONFIG_HOME:-~/.config}/goose", "${XDG_DATA_HOME:-~/.local/share}/goose", "${XDG_STATE_HOME:-~/.local/state}/goose"], name: "goose", command: "goose", args: ["acp"], install: "见 block.github.io/goose 安装说明" },
  {
    id: "kimi", name: "Kimi Code", command: "kimi", args: ["acp"], npm: "@moonshot-ai/kimi-code",
    // Its bin/ and updates/ live alongside the session data.
    statePaths: ["credentials", "sessions", "locks", "logs", "user-history"].map(dir => "${KIMI_CODE_HOME:-~/.kimi-code}/" + dir),
    stateFiles: ["${KIMI_CODE_HOME:-~/.kimi-code}/session_index.jsonl"],
  },
  { id: "kilo", statePaths: ["${XDG_DATA_HOME:-~/.local/share}/kilo", "${XDG_STATE_HOME:-~/.local/state}/kilo"], name: "Kilo", command: "kilo", args: ["acp"], npm: "@kilocode/cli" },
  { id: "auggie", statePaths: ["~/.augment/sessions"], stateFiles: ["~/.augment/session.json"], name: "Auggie (Augment)", command: "auggie", args: ["--acp"], env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" }, npm: "@augmentcode/auggie" },
  { id: "cline", statePaths: ["~/.cline/data"], name: "Cline", command: "cline", args: ["--acp"], npm: "cline" },
  { id: "codebuddy", statePaths: ["~/.codebuddy/sessions", "~/.codebuddy/projects", "~/.codebuddy/logs", "~/.codebuddy/memories"], stateFiles: ["~/.codebuddy/history.jsonl"], name: "CodeBuddy Code", command: "codebuddy", args: ["--acp"], npm: "@tencent-ai/codebuddy-code" },
  { id: "qoder", statePaths: ["${QODER_CONFIG_DIR:-~/.qoder}"], name: "Qoder CLI", command: "qodercli", args: ["--acp"], npm: "@qoder-ai/qodercli" },
  { id: "iflow", statePaths: ["~/.iflow"], name: "iFlow CLI", command: "iflow", args: ["--experimental-acp"], npm: "@iflow-ai/iflow-cli" },
  {
    id: "droid", statePaths: ["~/.factory/sessions", "~/.factory/logs"], stateFiles: ["~/.factory/auth.v2.file", "~/.factory/auth.v2.key", "~/.factory/auth.encrypted", "~/.factory/auth.json"],
    name: "Factory Droid",
    command: "droid",
    args: ["exec", "--output-format", "acp-daemon"],
    env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
    npm: "droid",
  },
  {
    id: "grok", name: "Grok Build", command: "grok", args: ["agent", "stdio"], npm: "@xai-official/grok",
    // The installer keeps the host executable under GROK_HOME/bin.
    statePaths: ["${GROK_HOME:-~/.grok}/sessions", "${GROK_HOME:-~/.grok}/logs"],
    stateFiles: ["${GROK_HOME:-~/.grok}/auth.json"],
  },
  { id: "minimax", statePaths: ["${MINIMAX_DATA_DIR:-~/.minimax}"], name: "MiniMax Code", command: "code-acp", args: ["acp"], npm: "@minimax-ai/code-acp" },
  { id: "amp", statePaths: ["${XDG_DATA_HOME:-~/.local/share}/amp"], name: "Amp", command: "amp-acp", npm: "amp-acp" },
  { id: "vibe", statePaths: ["${VIBE_HOME:-~/.vibe}/logs"], name: "Mistral Vibe", command: "vibe-acp", install: "uv tool install mistral-vibe" },
  { id: "junie", statePaths: ["${JUNIE_HOME:-~/.junie}/sessions", "${JUNIE_HOME:-~/.junie}/logs"], name: "Junie (JetBrains)", command: "junie", args: ["--acp=true"], install: "见 jetbrains.com/junie" },
  { id: "devin", statePaths: ["${XDG_CONFIG_HOME:-~/.config}/devin", "${XDG_DATA_HOME:-~/.local/share}/devin/cli"], name: "Devin", command: "devin", args: ["acp"], install: "见 devin.ai/cli" },
  { id: "pi", statePaths: ["${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions", "~/.pi/pi-acp"], stateFiles: ["${PI_CODING_AGENT_DIR:-~/.pi/agent}/auth.json"], name: "pi", command: "pi-acp", npm: "pi-acp" },
  // The npm ACP adapter keeps sessions in LangGraph MemorySaver.
  { id: "deepagents", statePaths: [], name: "DeepAgents", command: "deepagents-acp", npm: "deepagents-acp" },
  { id: "kiro", statePaths: ["~/.kiro/settings", "${XDG_DATA_HOME:-~/.local/share}/kiro-cli"], name: "Kiro CLI", command: "kiro-cli", args: ["acp", "--agent-engine=v3"], install: "见 kiro.dev/cli（或从 ACP 注册表下载）" },
  { id: "bob", statePaths: ["~/.bob/tmp", "~/.bob/history", "~/.bob/logs"], stateFiles: ["~/.bob/settings/auth-secrets.json"], name: "IBM Bob", command: "bob", args: ["acp"], npm: "@ibm/bob" },
  { id: "glm", statePaths: ["${XDG_CONFIG_HOME:-~/.config}/glm-acp-agent", "${XDG_STATE_HOME:-~/.local/state}/glm-acp-agent"], name: "GLM", command: "glm-acp-agent", npm: "glm-acp-agent" },
];

/**
 * Backends that are not ACP agents but can run with each user's own account: the Doubao CLI
 * (agents/doubao-cli.ts). Its native program starts from this machine's install by absolute path,
 * so that install is mounted read-only; its data and login go under the user's account folder.
 */
export const accountOnlyCatalog: CatalogEntry[] = [
  {
    id: "doubao-cli", statePaths: ["${XDG_DATA_HOME:-~/.local/share}/doubao_cli"], name: "豆包 (CLI)", command: "doubao", install: "npm i -g @bytedance/doubao-cli",
    account: {
      cli: "${XDG_DATA_HOME:-~/.local/share}/doubao_cli/app/current/doubao",
      env: { XDG_DATA_HOME: "{home}/.local/share" },
      dirs: [".local/share"],
      mounts: ["${XDG_DATA_HOME:-~/.local/share}/doubao_cli/app"],
      owns: [".local/share/doubao_cli"],
      login: { args: ["login", "--qr=full"], qrArgs: ["login", "--qr=png"], url: LOGIN_URL, timeoutMs: 600_000 },
      status: { args: ["auth", "status"] },
    },
  },
];

const pluginDeclarations = new Map<string, CatalogEntry>();
export function declarePluginBackends(plugin: string, name: string, entries: CatalogEntry[]) {
  for (const [id, e] of pluginDeclarations) if (e.plugin === plugin) pluginDeclarations.delete(id);
  for (const e of entries) {
    const entry = { ...e, id: `${plugin}:${e.id}`, plugin, pluginName: name };
    pluginDeclarations.set(entry.id, entry);
  }
}
export function registerPluginBackends(plugin: string) {
  const entries = [...pluginDeclarations.values()].filter(e => e.plugin === plugin);
  acpCatalog.push(...entries);
  return () => {
    for (const e of entries) {
      const i = acpCatalog.indexOf(e);
      if (i >= 0) acpCatalog.splice(i, 1);
    }
  };
}
export function pluginBackendStatus(profile: Pick<AgentProfile, "id" | "source" | "plugin">) {
  const id = profile.source ?? profile.id, e = pluginDeclarations.get(id);
  if (!e && !profile.plugin) return undefined;
  const available = !!e && acpCatalog.some(c => c.id === id && c.plugin === e.plugin);
  return { ...(e?.memberModelSource && {memberModelSource:e.plugin+":"+e.memberModelSource}), plugin: e?.plugin ?? profile.plugin!, name: e?.pluginName ?? profile.plugin!, available, ...(!available && { reason: "这个后端来自已停用或未信任的插件" }) };
}
export class PluginBackendUnavailable extends Error {}
export function requirePluginBackend(profile: Pick<AgentProfile, "id" | "source" | "plugin" | "peer">) {
  const status = !profile.peer && pluginBackendStatus(profile);
  if (status && !status.available) throw new PluginBackendUnavailable(status.reason);
}
export function referencedPluginProfiles(ids: Set<string>) {
  return [...ids].flatMap(id => {
    const known = pluginDeclarations.get(id);
    if (known) return [catalogProfile(known)];
    // A saved qualified ID retains its origin after the manifest has been uninstalled.
    const plugin = /^([a-z][a-z0-9]{1,23}):[a-z][a-z0-9-]{0,47}$/.exec(id)?.[1];
    return plugin ? [catalogProfile({id, name:id, plugin, command:""})] : [];
  });
}

/**
 * Every backend that can run with a user's own account: the catalog's, then the owner's own profiles
 * (`agents.profiles`) that carry an `account` — keyed by their source, so one replaces a catalog entry
 * of the same id. A device's agent or an API key never takes part.
 */
export function accountCatalog(profiles: AgentProfile[] = [], scope: "active" | "declared" = "active"): (CatalogEntry & { account: AccountSpec })[] {
  const backends = scope === "active" ? acpCatalog : [...acpCatalog.filter(entry => !entry.plugin), ...pluginDeclarations.values()];
  const out = [...backends, ...accountOnlyCatalog].filter((e): e is CatalogEntry & { account: AccountSpec } => !!e.account);
  for (const p of profiles) {
    if (!p.account || p.peer || p.keyRef || p.transport === "doubao") continue;
    const id = p.source ?? p.id;
    const entry = { id, name: p.name ?? p.id, command: p.command, account: p.account as AccountSpec };
    const at = out.findIndex((e) => e.id === id);
    if (at >= 0) out[at] = { ...out[at], ...entry, name: out[at].name };
    else out.push(entry);
  }
  return out;
}

export function catalogProfile(e: CatalogEntry): AgentProfile {
  return {
    id: e.id,
    name: `${e.name} (ACP)`,
    stateLayout: e.id,
    transport: "acp",
    command: e.command,
    args: e.args ?? [],
    archiveArgs: e.archiveArgs,
    sessionHistory: e.sessionHistory,
    model: e.model,
    effort: e.effort,
    env: e.env ?? {},
    ...(e.plugin && { source: e.id, plugin: e.plugin }),
    idleTimeoutMs: 600_000,
  };
}

export function entryForProfile(profile: Pick<AgentProfile, "source" | "id" | "command">, entries = [...acpCatalog, ...accountOnlyCatalog]) {
  return entries.find(e => e.id === (profile.source ?? profile.id))
    ?? entries.find(e => !e.plugin && (e.command === profile.command || e.account?.cli === profile.command));
}

/** What turns off this profile's agent's own memory at launch (`ownMemoryOff`); nothing for a backend without one. */
export function ownMemoryOff(profile: Pick<AgentProfile, "source" | "id" | "command">): { args: string[]; env: Record<string, string> } {
  const off = entryForProfile(profile)?.ownMemoryOff;
  return { args: off?.args ?? [], env: off?.env ?? {} };
}

/** Everything the catalog turns off at every launch: the agent's own memory (`ownMemoryOff`) and background work (`inTurnOnly`). */
export function launchSwitches(profile: Pick<AgentProfile, "source" | "id" | "command">): { args: string[]; env: Record<string, string> } {
  const memory = ownMemoryOff(profile);
  const inTurn = entryForProfile(profile)?.inTurnOnly;
  return { args: [...memory.args, ...(inTurn?.args ?? [])], env: { ...memory.env, ...inTurn?.env } };
}

/** Only absolute, non-root directories selected by the host can become additional write roots. */
export function writableRoots(dirs: (string | undefined)[]) {
  return [...new Set(dirs.filter((d): d is string => !!d && /^\/[^/]/.test(d) && !/(?:^|\/)\.{1,2}(?:\/|$)|[\x00-\x1f]/.test(d)))];
}

/** Launch args that let the agent's own sandbox write the folders omem's lets this run write (extraWritable). */
export function extraWritableArgs(profile: Pick<AgentProfile, "source" | "id" | "command">, dirs: (string | undefined)[]): string[] {
  const paths = writableRoots(dirs);
  if (entryForProfile(profile)?.extraWritable !== "codex-permissions" || !paths.length) return [];
  // JSON strings are TOML basic strings for these (no control characters).
  return ["-c", 'default_permissions="omem"', "-c", 'permissions.omem.extends=":workspace"',
    "-c", `permissions.omem.filesystem={${paths.map(p => `${JSON.stringify(p)}="write"`).join(",")}}`];
}

export const nodeLauncher = (command: string) => /^(?:node|nodejs)(?:\.exe)?$/i.test(basename(command));

/** The fixed path of a CLI installed as a Node script. Never forward an arbitrary
 * configured command line to the unattended check (it may start a real session). */
export function cliScript(profile: AgentProfile) {
  const [file] = profile.args;
  if (profile.transport === "codex-cli" && nodeLauncher(profile.command) &&
    profile.args.length === 1 && file && isAbsolute(file) && /\.[cm]?js$/i.test(file)) return file;
}

/** Mirror exec's workspace-write and --add-dir. The CLI's sandbox subcommand accepts config, not exec flags. */
export function commandSandboxArgs(profile: AgentProfile, dirs: (string | undefined)[]) {
  const entry = entryForProfile(profile);
  if (profile.transport === "codex-cli" && entry?.cliSandbox) {
    const script = cliScript(profile);
    if (!script && (profile.args.length || nodeLauncher(profile.command))) return;
    return [...(script ? [script] : []), ...entry.cliSandbox, "-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.writable_roots=" + JSON.stringify(writableRoots(dirs))];
  }
  if (profile.transport === "acp" && entry?.commandSandbox) return [...entry.commandSandbox, ...extraWritableArgs(profile, dirs)];
}

/** A saved profile with the catalog's current default args when it still has an earlier default. */
export function upgradeProfileArgs(p: AgentProfile): AgentProfile {
  const e = p.transport === "acp" ? entryForProfile(p, acpCatalog) : undefined;
  const previous = e?.previousArgs?.some((a) => a.length === p.args.length && a.every((v, i) => v === p.args[i]));
  return e ? { ...p, args: previous ? e.args ?? [] : p.args, archiveArgs: p.archiveArgs ?? e.archiveArgs, sessionHistory: p.sessionHistory ?? e.sessionHistory } : p;
}

/**
 * The environment variable that starts this profile's agent on a model and a thinking level, when its catalog
 * entry declares one (`launchConfig`). What the profile's own env already puts there is kept; a value there
 * that is not a JSON object is left alone.
 */
export function launchConfigEnv(profile: Pick<AgentProfile, "id" | "source" | "command" | "env">, want: { model?: string | null; effort?: string | null }): Record<string, string> {
  const spec = entryForProfile(profile)?.launchConfig;
  if (!spec) return {};
  let base: Record<string, unknown> = {};
  const given = profile.env?.[spec.env];
  if (given) {
    try {
      const parsed: unknown = JSON.parse(given);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      base = parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  const next = { ...base };
  if (spec.model && want.model && next[spec.model] === undefined) next[spec.model] = want.model;
  if (spec.effort && want.effort && next[spec.effort] === undefined) next[spec.effort] = want.effort;
  return Object.keys(next).length === Object.keys(base).length ? {} : { [spec.env]: JSON.stringify(next) };
}

/** What this profile's agent's prompt responses count (`promptUsage`); a device's agent goes by its backend there. */
export function promptUsageOf(profile: Pick<AgentProfile, "source" | "id" | "command" | "peer">) {
  return entryForProfile(profile)?.promptUsage ?? (profile.peer ? catalogEntry(profile.peer.agent)?.promptUsage : undefined);
}

/** `<id>#<n>`: another login of the same backend (agents/login-slots.ts) is the same catalog entry. */
export const baseSource = (id: string) => id.split("#")[0];
export function catalogEntry(id: string) {
  const base = baseSource(id);
  return acpCatalog.find((e) => e.id === base);
}

/** Profile that runs an npm-published agent through npx without a global install. */
export function npxProfile(e: CatalogEntry): AgentProfile {
  if (!e.npm) throw new Error(`${e.id} 没有 npm 包`);
  return { ...catalogProfile(e), command: "npx", args: ["-y", e.npm, ...(e.args ?? [])] };
}

export function installHint(e: CatalogEntry) {
  return e.npm ? `npm i -g ${e.npm}` : (e.install ?? "");
}

// ---- official ACP registry --------------------------------------------------

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

type Launch = { package?: string; args?: string[]; env?: Record<string, string> };
type BinaryTarget = { archive: string; cmd: string; args?: string[]; env?: Record<string, string>; sha256?: string };
export type RegistryAgent = {
  id: string;
  name: string;
  version: string;
  description?: string;
  website?: string;
  repository?: string;
  distribution: { npx?: Launch; uvx?: Launch; binary?: Record<string, BinaryTarget> };
};

export async function fetchRegistry(url = REGISTRY_URL): Promise<RegistryAgent[]> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`读取 ACP 注册表失败：HTTP ${res.status}`);
  const data = (await res.json()) as { agents?: RegistryAgent[] };
  return data.agents ?? [];
}

export function platformKey(platform = process.platform, arch = process.arch) {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${os}-${cpu}`;
}

export type RegistryOption =
  | { kind: "npx" | "uvx"; profile: AgentProfile; available: boolean }
  | { kind: "binary"; target: BinaryTarget; available: boolean };

/** Ways to run a registry agent on this machine, best first. */
export function registryOptions(agent: RegistryAgent, platform = platformKey()): RegistryOption[] {
  const base = { id: agent.id, name: `${agent.name} (ACP)`, transport: "acp" as const, idleTimeoutMs: 600_000 };
  const out: RegistryOption[] = [];
  const d = agent.distribution;
  const bin = d.binary?.[platform];
  if (bin) out.push({ kind: "binary", target: bin, available: true });
  if (d.npx?.package)
    out.push({ kind: "npx", available: commandExists("npx"), profile: { ...base, command: "npx", args: ["-y", d.npx.package, ...(d.npx.args ?? [])], env: d.npx.env ?? {} } });
  if (d.uvx?.package)
    out.push({ kind: "uvx", available: commandExists("uvx"), profile: { ...base, command: "uvx", args: [d.uvx.package, ...(d.uvx.args ?? [])], env: d.uvx.env ?? {} } });
  // A local install of the same agent beats both npx and a download.
  return out.sort((a, b) => Number(b.available) - Number(a.available) || (a.kind === "binary" ? 1 : 0) - (b.kind === "binary" ? 1 : 0));
}

/**
 * Download and unpack a registry binary into <home>/agents/<id>/<version>,
 * checking sha256 when the registry gives one. Returns a ready profile.
 */
export async function installRegistryBinary(agent: RegistryAgent, target: BinaryTarget, home: string, log: (s: string) => void = () => {}): Promise<AgentProfile> {
  const dir = resolve(home, "agents", agent.id, agent.version);
  const cmd = resolve(dir, target.cmd);
  if (!existsSync(cmd)) {
    mkdirSync(dir, { recursive: true });
    log(`下载 ${target.archive}`);
    const res = await fetch(target.archive, { signal: AbortSignal.timeout(600_000) });
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (target.sha256) {
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== target.sha256.toLowerCase()) throw new Error(`校验失败：sha256 ${got} ≠ ${target.sha256}`);
    }
    const name = basename(new URL(target.archive).pathname);
    const file = join(dir, name);
    writeFileSync(file, buf);
    extract(file, dir);
    if (/\.(zip|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(name)) rmSync(file, { force: true });
    else if (!existsSync(cmd)) renameSync(file, cmd); // bare executable
    if (!existsSync(cmd)) throw new Error(`解压后找不到 ${target.cmd}（目录内容：${readdirSync(dir).join(", ")}）`);
  }
  if (process.platform !== "win32") chmodSync(cmd, 0o755);
  return { id: agent.id, name: `${agent.name} (ACP)`, transport: "acp", command: cmd, args: target.args ?? [], env: target.env ?? {}, idleTimeoutMs: 600_000 };
}

function extract(file: string, dir: string) {
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: dir, stdio: "ignore", windowsHide: true }).status === 0;
  if (/\.(tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(file)) {
    if (!run("tar", ["-xf", file, "-C", dir])) throw new Error("tar 解压失败");
  } else if (/\.zip$/i.test(file)) {
    // Windows' tar.exe (bsdtar) reads zip; elsewhere use unzip.
    const ok =
      (process.platform === "win32" && run("tar", ["-xf", file, "-C", dir])) ||
      (commandExists("unzip") && run("unzip", ["-oq", file, "-d", dir])) ||
      (process.platform === "win32" && run("powershell", ["-NoProfile", "-Command", `Expand-Archive -Force -LiteralPath '${file}' -DestinationPath '${dir}'`]));
    if (!ok) throw new Error("zip 解压失败（请安装 unzip）");
  }
}
