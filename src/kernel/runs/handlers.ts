import type { Run } from "../agent/run/runs.ts";
import { runKinds, type RunKind } from "../agent/run/run-kinds.ts";
import type { App } from "../../core/app.ts";
import { modules, onModuleSync } from "../modules/sync.ts";

export type RunContext = {
  app: App;
  run: Run;
  signal: AbortSignal;
  event(type: string, data: unknown): void;
  output(data: Record<string, unknown>): void;
};
export type RunHandler = (ctx: RunContext) => Promise<Record<string, unknown> | void>;
export const handlers = new Map<string, RunHandler>();

export function registerHandler(kind: RunKind, handler: RunHandler) {
  handlers.set(kind, handler);
}

const moduleKinds = new Set<string>();
const disabledKinds = new Map<string, string>();
const disabledKeys = new Map<string, string>();
const legacyOwners = new Map<string, NonNullable<import("../modules/manifest.ts").ModuleManifest["ownsLegacyRun"]>>();
onModuleSync((enabled) => {
  const owners = new Map<string, string>();
  for (const m of modules()) {
    for (const kind of m.adopts?.runKinds ?? []) {
      if (runKinds.some(k => k === kind)) throw new Error(`模块 ${m.id} 接管的运行种类仍在核心清单里：${kind}`);
      if (!Object.hasOwn(m.runKinds ?? {}, kind)) throw new Error(`模块 ${m.id} 接管的运行种类未声明：${kind}`);
    }
    for (const kind of Object.keys(m.runKinds ?? {})) {
      if ((!kind.startsWith(m.id + "-") && !m.adopts?.runKinds?.includes(kind)) || runKinds.some(k => k === kind))
        throw new Error(`模块 ${m.id} 的运行种类 ${kind} 必须以 ${m.id}- 开头或声明接管，且不能与内置种类同名`);
      const owner = owners.get(kind);
      if (owner) throw new Error(`模块 ${m.id} 与模块 ${owner} 的运行种类重复：${kind}`);
      owners.set(kind, m.id);
    }
  }
  for (const kind of moduleKinds) handlers.delete(kind);
  moduleKinds.clear();
  disabledKinds.clear();
  disabledKeys.clear();
  legacyOwners.clear();
  for (const m of modules()) {
    const on = enabled.includes(m);
    for (const [kind, handler] of Object.entries(m.runKinds ?? {})) {
      moduleKinds.add(kind);
      if (on) handlers.set(kind, handler);
      else disabledKinds.set(kind, m.id);
    }
    if (!on && m.ownsLegacyRun) legacyOwners.set(m.id, m.ownsLegacyRun);
    if (!on) for (const key of m.runInputKeys ?? []) disabledKeys.set(key, m.id);
  }
});

type Queued = { kind: string; input: string; lane?: string | null };
export const hasDisabledRuns = () => disabledKeys.size > 0 || disabledKinds.size > 0 || legacyOwners.size > 0;

/** A module's run cannot fall through to the ordinary agent or coding handler when it is off.
 * A resumed coding turn and its review can carry the guard's marker only on the first turn. */
export function disabledRunModule(row: Queued, lookup: (id: string) => Queued | undefined, app?: App, opts?: { outbound?: boolean }): string | undefined {
  if (!hasDisabledRuns()) return;
  const seen = new Set<string>();
  let current: Queued | undefined = row;
  while (current) {
    const input = JSON.parse(current.input) as Record<string, unknown>;
    if (!opts?.outbound && current === row && (input.boardDevice as { mode?: string } | undefined)?.mode === "remote") return;
    const owner = disabledKinds.get(current.kind);
    if (owner) return owner;
    for (const [key, id] of disabledKeys) if (Object.hasOwn(input, key)) return id;
    if (app && current === row) for (const [id, owns] of legacyOwners) if (owns(app, current, input)) return id;
    const parent = current.kind === "review" ? input.codeRunId : current.kind === "code" ? input.continueFrom : undefined;
    if (typeof parent !== "string" || seen.has(parent)) return;
    seen.add(parent);
    current = lookup(parent);
  }
}
