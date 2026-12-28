// Places in the core paths where a module may add a handler (docs/v2/restructure/modules.md §3.4).
// A member is added to the interface, by `declare module`, next to the core path that walks it
// (`extensions(point)` in host.ts). Handlers come from two places:
//   - a manifest's `extends`, for handlers that load their implementation when called (a manifest
//     stays thin: it imports types, constants and argument schemas only);
//   - `extend(module, point, handler)` at the top of the implementing file, for handlers that must
//     answer synchronously. The file is loaded where the module's tools are (its tools/index.ts).
// This file imports only the list the host pushes in (sync.ts) and the switch, so a core path that
// asks for handlers, or a file that registers one, cannot be caught in an import cycle with the host.
import type { App } from "../../core/app.ts";
import { modules } from "./sync.ts";
import { moduleEnabled } from "./switch.ts";

/** 次序是旧巡检契约：先收阶段证据与归属，再用新材料跟进，最后安排核对进展。 */
export const workHeartbeatPhases = ["stage-git", "commit-claim", "item-follow", "stage-reconcile"] as const;

export interface ExtensionPoints {
  previewPreparation: (app: App, root: string, space: string, folder: string) =>
    Promise<{ env: Record<string, string>; prepared: boolean } | undefined>;
  /** Host-selected tools for the worktrees of this turn. Only the selected install directories are mounted, read-only. */
  worktreeTools: (app: App, runId: string, userId: string, trees: { space: string; path: string; slot?: string }[]) =>
    Promise<{ ro: string[]; bin?: string; executables?: string[]; env: Record<string, string> }>;
  workHeartbeat: { phase: (typeof workHeartbeatPhases)[number]; consumer: string; run(app: App, at: Date): Promise<void> };
  /** 内置模块的旧工作认领：在启动的禁用期结算后，普通编码交办与 worker 恢复前。不是外部插件钩子。 */
  beforeWorkRecovery: (app: App) => void | Promise<void>;
  /** The lines of a person's own skills in a run for them (agent/run/context-inputs.ts); none while the skills module is off. */
  personalSkillLines: (app: App, userId: string) => string | Promise<string>;
}

type Registered = { module: string; handler: unknown };
const registered = new Map<string, Registered[]>();

/** Register a handler for an extension point on behalf of a built-in module; it counts only while the module is on. */
export function extend<K extends keyof ExtensionPoints>(module: string, point: K, handler: ExtensionPoints[K]) {
  const list = registered.get(point) ?? [];
  if (!list.some((r) => r.module === module && r.handler === handler)) list.push({ module, handler });
  registered.set(point, list);
}

/** Every handler registered with `extend`, with the module it belongs to (the host leaves out the modules that are off). */
export function registeredExtensions<K extends keyof ExtensionPoints>(point: K): { module: string; handler: ExtensionPoints[K] }[] {
  return (registered.get(point) ?? []) as { module: string; handler: ExtensionPoints[K] }[];
}

/** The handlers of the modules that are on, for an extension point: the manifests' first, in module order, then the self-registered ones. */
export function extensions<K extends keyof ExtensionPoints>(point: K): ExtensionPoints[K][] {
  return [
    ...modules().filter((m) => moduleEnabled(m.id)).flatMap((m) => (m.extends?.[point] ?? []) as ExtensionPoints[K][]),
    ...registeredExtensions(point).filter((r) => moduleEnabled(r.module)).map((r) => r.handler),
  ];
}
