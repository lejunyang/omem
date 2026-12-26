import { homedir } from "node:os";
import type { Config } from "../../../core/config.ts";
import { stripCommandLogin, type SandboxNetwork, type WorkspaceMounts } from "./sandbox.ts";

export { canonical, normalizeSandbox, standardCommandLogins, gitLoginPaths, defaultLoginPaths, under } from "./mount-plan.ts";
import { under, ownerMountPlan as ownMounts, privateTmpEnv } from "./mount-plan.ts";

export type OwnMountConfig = {
  dataView?: Awaited<ReturnType<typeof import("./sandbox-data.ts").sandboxData>>;
  homeStore?: import("./sandbox-home.ts").HomeStore; onSandboxStatus?: (message: string) => void;
  /** The read-only workspace that gets a throwaway layer when HOME has none (sandbox.ts SandboxPlan.workLayer). */
  workLayer?: string;
  data: string; home: string; state: string[]; stateFiles?: string[]; credentialFiles?: string[]; writable: string[]; hidden: string[];
  isolatedNetwork?: boolean; network?: SandboxNetwork; masked?: string[]; runtime: string[]; secretEnv: string[]; readOnly: boolean; snapshot?: string; runDir?: string; artifactDir?: string;
  /** Folders the owner granted on a card (sandbox-grants.ts), re-validated when the run was planned. */
  grantRo?: string[]; grantRw?: string[];
  /** The grant records behind grantRo/grantRw, so sandbox-access.ts can name them in an answer. */
  grants?: import("./sandbox-grants.ts").AppliedGrant[];
  /** Granted folders missing on this machine: mentioned in the run's opening note instead of bound. */
  grantMissing?: string[];
  /**
   * A delegation that stays in the sandbox (identity/permissions.ts delegationInSandbox): the folders spaces are
   * linked to on this machine, hidden. Its worktrees and their Git objects are mounted back on top.
   */
  linkedFolders?: string[];
  /** Replanned from the same workspace without optional writable paths and grants. */
  minimalPlan?: ReturnType<typeof ownMounts>;
};
export type OwnSandbox = OwnMountConfig & { guarded?: string; plan: ReturnType<typeof ownMounts> };

export { ownerMountPlan as ownMounts } from "./mount-plan.ts";

export function ownSandboxEnv(base: NodeJS.ProcessEnv, run: NodeJS.ProcessEnv, secretEnv: string[], scriptInputs?: NodeJS.ProcessEnv) {
  const out = { ...base };
  for (const key of Object.keys(out)) if (/^OMEM_/i.test(key)) delete out[key];
  Object.assign(out, run);
  // OMEM_AI_KEY / OMEM_AI_BASE_URL: a backend on a third party's key (config.ts keyedProfiles), as this launch set them.
  const runKeys = ["OMEM_TOKEN", "OMEM_URL", "OMEM_ARTIFACTS", "OMEM_RUN_DIR", "OMEM_BASE", "OMEM_COMMAND_GATE", "OMEM_DESKTOP_TOOLS", "OMEM_BROWSER_PROFILES", "OMEM_BROWSER_PROXY", "OMEM_AI_KEY", "OMEM_AI_BASE_URL"];
  for (const key of Object.keys(out)) if (secretEnv.includes(key) || (/^OMEM_/i.test(key) && !runKeys.includes(key))) delete out[key];
  // Only the host's script runner supplies event fields. Neither the service nor a backend's env can opt in.
  if (scriptInputs) for (const key of ["OMEM_WORKDIR", "OMEM_EVENT", "OMEM_RULE", "OMEM_PROBE", "OMEM_CAPTURES", "OMEM_ARGS"])
    if (scriptInputs[key] !== undefined && !secretEnv.includes(key)) out[key] = scriptInputs[key];
  stripCommandLogin(out, run);
  Object.assign(out, privateTmpEnv());
  return out;
}

export function shortPath(path: string, home = homedir()) {
  return under(path, home) ? "~" + path.slice(home.length) : path;
}

/** Owner agents and repository commands use the same rollout filter. null means an independent sandbox requirement. */
export function sandboxExclusion(settings: Config["agents"]["ownSandbox"], kind?: string | null) {
  if (kind === null) return;
  if (settings.includeKinds?.length && (!kind || !settings.includeKinds.includes(kind)))
    return "本轮未列入本人沙箱的运行类型：" + (kind ?? "无类型");
  if (kind && settings.excludeKinds?.includes(kind)) return "按运行类型排除本人沙箱：" + kind;
}

/**
 * Backend mode by role (P = existing per-role selection, F = full). Pairs are outside / inside
 * the machine-login sandbox. The member-account sandbox does not participate.
 *                         per-role    sandboxed    all
 * Owner, writable           P/P         P/F        F/F
 * Owner, read-only; guest   P/P         P/F        P/P
 * Member / borrowed login   P/P         P/P        P/P
 * ACP mutation permission stays at its legacy value except a read-only mount always vetoes it.
 */
export function runAccess(mode: Config["agents"]["fullAccess"], run: {
  owner: boolean; guest?: boolean; box?: Pick<OwnSandbox, "readOnly">; allowWrites: boolean; legacyFull?: boolean;
}) {
  const force = (mode === "sandboxed" && !!run.box && (run.owner || run.guest)) ||
    (mode === "all" && run.owner && run.allowWrites && !run.box?.readOnly && !run.guest);
  // Doubao grants always_allow to writable roles, and to the owner's own runs whose role has 完全访问 on:
  // otherwise the CLI asks the owner in the Doubao app for each risky step of a background run.
  // Guest turns keep risky approval even with the guest full-access setting.
  const doubaoPermission = run.allowWrites || force || (run.legacyFull && run.owner && !run.guest) ? "always_allow" : "ask_risky";
  return { fullAccess: !!run.legacyFull || !!force, doubaoPermission,
    acpWritable: !run.box?.readOnly && (run.allowWrites || !!run.legacyFull) } as const;
}
