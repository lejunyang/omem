import { homedir } from "node:os";
import { posix } from "node:path";
import { accountOf } from "./sandbox.ts";
import { canonical, shortPath, under } from "./own-sandbox.ts";
import { inExternalHomeStore } from "./mount-plan.ts";
import type { CommandSandbox } from "../commands/command-executor.ts";

/**
 * What omem's sandbox lets a run's own processes see, as the host planned it (own-run.ts / own-sandbox.ts
 * `ownMounts` for the owner's machine-login sandbox, sandbox.ts `sandboxCommand` for a member's account
 * sandbox), so that an agent saying "the sandbox blocked this path" is answered from the plan and not from
 * what it guessed. The same order as bwrapArgs: the deepest mount over a path decides, at one path a
 * writable mount beats a read-only one, which beats an emptied (hidden) folder; login paths are masked last.
 */
export type SandboxView = {
  kind: "own" | "account";
  home: string;
  ro: string[]; rw: string[]; hide: string[]; masked: string[];
  /** Only the system folders are there besides the mounts (a run with isolated network). */
  minimalRoot: boolean;
  /** Its network goes through omem's egress proxy and operation rules. */
  network: boolean;
  /** HOME gets a throwaway layer: writes there land in the layer, not in the real folder. */
  homeLayer: boolean;
  /** Settings that hide folders on purpose (the owner's `agents.ownSandbox.hidden`). */
  hiddenBySetting: string[];
  /** Folders mounted because the owner approved a sandbox grant card (sandbox-grants.ts). */
  grants: { path: string; access: "ro" | "rw" }[];
};

export function sandboxView(scope: CommandSandbox | undefined): SandboxView | null {
  if (!scope) return null;
  if (scope.own) {
    const own = scope.own, plan = own.plan;
    return { kind: "own", home: own.home, ro: plan.ro, rw: plan.rw, hide: plan.hide, masked: [...(plan.masked ?? []), ...(own.masked ?? [])],
      minimalRoot: !!own.network, network: !!own.network, homeLayer: !!own.homeStore, hiddenBySetting: own.hidden,
      grants: own.grants ?? [] };
  }
  const acct = accountOf(scope.profile);
  if (!acct) return null;
  const work = scope.workspace;
  return { kind: "account", home: acct.home, ro: [...acct.ro, ...work.ro], rw: [...(acct.borrowed ? [] : [acct.home]), ...work.rw],
    hide: [...acct.hide, homedir()], masked: acct.masked ?? [], minimalRoot: !!acct.network, network: !!acct.network, homeLayer: false, hiddenBySetting: [],
    grants: work.grants ?? [] };
}

export type PathAccess = { access: "rw" | "ro" | "hidden" | "absent" | "tmp" | "layer"; by: string };
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"];

// Never follow a link from inside the private store to an otherwise accessible path.
const viewPath = (path: string) => inExternalHomeStore(path) ? path : canonical(path);

/** How the run's processes see `path` (absolute, or `~/…` for the HOME they see). */
export function pathAccess(view: SandboxView, raw: string): PathAccess {
  const expanded = raw === "~" || raw.startsWith("~/") ? posix.join(view.home, raw.slice(1)) : raw;
  const path = viewPath(posix.resolve(expanded));
  if (inExternalHomeStore(path)) return { access: "hidden", by: "identity" };
  if (view.masked.some(m => under(path, canonical(m)))) return { access: "hidden", by: "login" };
  const rank = { hidden: 0, tmp: 1, ro: 2, rw: 3 } as const;
  let best: { at: string; kind: keyof typeof rank } | undefined;
  const consider = (list: string[], kind: keyof typeof rank) => {
    for (const raw of list) {
      const at = canonical(raw);
      if (!under(path, at)) continue;
      if (!best || at.length > best.at.length || at.length === best.at.length && rank[kind] > rank[best.kind]) best = { at, kind };
    }
  };
  consider(view.hide.filter(p => p !== "/tmp"), "hidden");
  // /tmp is always the run's own: a private folder, writable, the host's /tmp not visible.
  consider(["/tmp"], "tmp");
  consider(view.ro, "ro");
  consider(view.rw, "rw");
  if (best?.kind === "tmp") return { access: "tmp", by: "/tmp" };
  if (best?.kind === "rw") return { access: "rw", by: best.at };
  // The HOME layer sits on HOME itself: a mount deeper inside HOME still decides.
  const home = canonical(view.home);
  if (view.homeLayer && under(path, home) && (!best || best.at.length <= home.length)) return { access: "layer", by: home };
  if (best) return { access: best.kind === "hidden" ? "hidden" : "ro", by: best.at };
  if (view.minimalRoot) return SYSTEM.some(dir => under(path, dir)) ? { access: "ro", by: "/" } : { access: "absent", by: "" };
  return { access: "ro", by: "/" };
}

/** The card-approved grant covering `path`, if any (the deepest one wins). */
export function grantAt(view: SandboxView, raw: string) {
  const path = viewPath(posix.normalize(raw));
  if (inExternalHomeStore(path)) return null;
  const covering = view.grants.filter(g => under(path, canonical(g.path)));
  return covering.sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

/** A short list of where the run may write, for an answer to the agent. */
export function writableRoots(view: SandboxView, limit = 8) {
  const roots = [...new Set(view.rw.map(canonical))].sort((a, b) => a.length - b.length);
  const shown = roots.slice(0, limit).map(p => shortPath(p));
  return [...shown, "/tmp（本轮私有）", ...(roots.length > limit ? [`等 ${roots.length} 处`] : [])].join("、");
}
