import { seqMap } from "../../../core/seq.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { commandDeclarations } from "../credentials/credential-registry.ts";
import { doubaoFeatures } from "../../../adapters/backends/doubao/doubao-cli.ts";
type Profile = Pick<AgentProfile, "transport"> & Partial<AgentProfile>;
type CommandScope = [] | [app: App, userId: string, readOnly?: boolean];
type CloudCapability = { mode?: "header" | "url"; level?: number; commands: boolean };
let cloudCapability: (app: App, profile: AgentProfile, userId: string) => CloudCapability | Promise<CloudCapability> = () => ({ commands: false });
/** The cloud integration supplies user-specific state without loading its runtime into local backends. */
export function registerCloudCapability(provider: typeof cloudCapability) { cloudCapability = provider; }
export const backendCloudLevel = async (app: App, profile: AgentProfile, userId: string) => (await cloudCapability(app, profile, userId)).level ?? 0;

export type BackendCapabilities = {
  omemAccess: "mcp" | "shell-bridge" | "http" | "cloud-cli" | "none";
  cloudHttp?: false | "header" | "url";
  credentialChannel?: boolean;
  localTools: boolean;
  /**
   * Its terminal runs the protected commands (a credential plugin's and the owner's `security.protectedCommands`), through
   * the command gate with the run's token. The Doubao CLI's shells run in its shared background
   * service without one (`withoutRunToken`), and the cloud Doubao has no terminal here.
   */
  protectedCommands: boolean;
  where: "local" | "cloud";
};

const local = { omemAccess: "mcp", localTools: true, protectedCommands: true, where: "local" } as const;
const transports = {
  acp: local,
  "codex-cli": local,
  "claude-cli": local,
  "doubao-cli": { ...local, omemAccess: "shell-bridge", protectedCommands: false },
  doubao: { omemAccess: "none", cloudHttp: false, localTools: false, protectedCommands: false, where: "cloud" },
} satisfies Record<AgentProfile["transport"], BackendCapabilities>;

/** Sandbox planning only needs the transport and device. Probing optional capabilities may execute the configured command. */
export const isLocalBackend = (profile: Pick<AgentProfile, "transport" | "peer">) => !profile.peer && transports[profile.transport].where === "local";

/** The Doubao CLI has omem's tools over MCP once it speaks ACP (`doubao acp serve`); older ones through the shell. */
export async function backendCapabilities(profile: Profile, ...account: [] | [app: App, userId: string]): Promise<BackendCapabilities> {
  if (profile.transport === "doubao-cli" && profile.command && doubaoFeatures({ command: profile.command, args: profile.args ?? [], peer: profile.peer }).acp) return { ...local, protectedCommands: false };
  if (profile.transport === "doubao" && account.length) {
    const [app, userId] = account;
    const access = await cloudCapability(app, profile as AgentProfile, userId);
    if (access.mode) return { ...transports.doubao, omemAccess: (access.level ?? 0) >= 2 ? "cloud-cli" : "http", cloudHttp: access.mode };
  }
  return transports[profile.transport];
}

/** Whether the backend can use the workspace and commands of this host. */
export const hasHostTools = async (profile: AgentProfile) => !profile.peer && (await backendCapabilities(profile)).localTools;

/** Whether the backend can run this host's protected commands (another device's AI runs on that device's). */
export const runsProtectedCommands = async (profile: Profile, ...scope: CommandScope) => {
  if (!profile.peer && (await backendCapabilities(profile)).protectedCommands) return true;
  if (!scope.length || profile.transport !== "doubao" || !profile.cloudCommands || !profile.id) return false;
  const [app, userId, readOnly] = scope;
  return !!readOnly && (await cloudCapability(app, profile as AgentProfile, userId)).commands;
};

/**
 * Whether a run should go to a backend that can run the protected commands first, when this host
 * declares any: watching and triage (class `watch`) and a follow-up's turns check live state with
 * them, and work a backend that cannot run them handed on (run_agent / ask_agent) was handed on for
 * them. A preference only: the others stay in the chain after the ones that can.
 */
export async function prefersProtectedCommands(app: App, o: { classId?: string; situation?: boolean; parentRunId?: string | null }) {
  if (!commandDeclarations(app.config.security.protectedCommands).length) return false;
  if (o.classId === "watch" || o.situation) return true;
  if (!o.parentRunId) return false;
  const parent = await one<{ profile_id: string | null }>(app.db, "select profile_id from runs where id = ?", o.parentRunId);
  const profile = parent?.profile_id ? allProfiles(app.config).find(p => p.id === parent.profile_id) : undefined;
  return !!profile && !await runsProtectedCommands(profile);
}

/** The backends that can run the protected commands first, each part in its own order. */
export async function protectedFirst<T extends AgentProfile>(list: T[], ...scope: CommandScope): Promise<T[]> {
  const can = new Map(await seqMap(list, async p => [p, await runsProtectedCommands(p, ...scope)]));
  return [...list.filter(p => can.get(p)), ...list.filter(p => !can.get(p))];
}

/** The status line for a run that needs the protected commands and ends up on a backend that cannot run them. */
export async function protectedCommandsMissing(profile: AgentProfile, named = false) {
  const who = `${profile.name ?? profile.id}${profile.model ? ` · ${await modelDisplayName(profile.model)}` : ""}`;
  // Its terminal cannot, but it has this host's tools: it runs them through omem (run_protected_command, runner.ts).
  const via = !profile.peer && (await backendCapabilities(profile)).localTools;
  return named
    ? `本次需要内部命令行，这次定了用 ${who}，${via ? "它的终端执行不了，改经 omem 的工具运行" : "它执行不了，内部命令行查不了"}`
    : `本次需要内部命令行，可用的后端都执行不了，改用 ${who}，${via ? "它的终端执行不了，改经 omem 的工具运行" : "内部命令行查不了"}`;
}
