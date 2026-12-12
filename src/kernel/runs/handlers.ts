import type { Run } from "../../agents/runs.ts";
import { runKinds, type RunKind } from "../../agents/run-kinds.ts";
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
onModuleSync((enabled) => {
  for (const kind of moduleKinds) handlers.delete(kind);
  moduleKinds.clear();
  disabledKinds.clear();
  disabledKeys.clear();
  for (const m of modules()) {
    const on = enabled.includes(m);
    for (const [kind, handler] of Object.entries(m.runKinds ?? {})) {
      if (!kind.startsWith(m.id + "-") || runKinds.some((k) => k === kind))
        throw new Error(`模块 ${m.id} 的运行种类 ${kind} 必须以 ${m.id}- 开头且不能与内置种类同名`);
      moduleKinds.add(kind);
      if (on) handlers.set(kind, handler);
      else disabledKinds.set(kind, m.id);
    }
    if (!on) for (const key of m.runInputKeys ?? []) disabledKeys.set(key, m.id);
  }
});

type Queued = { kind: string; input: string };
export const hasDisabledRuns = () => disabledKeys.size > 0 || disabledKinds.size > 0;

/** A module's run cannot fall through to the ordinary agent or coding handler when it is off.
 * A resumed coding turn and its review can carry the guard's marker only on the first turn. */
export function disabledRunModule(row: Queued, lookup: (id: string) => Queued | undefined): string | undefined {
  if (!hasDisabledRuns()) return;
  const seen = new Set<string>();
  let current: Queued | undefined = row;
  while (current) {
    const input = JSON.parse(current.input) as Record<string, unknown>;
    if (current === row && (input.boardDevice as { mode?: string } | undefined)?.mode === "remote") return;
    const owner = disabledKinds.get(current.kind);
    if (owner || !disabledKeys.size) return owner;
    for (const [key, id] of disabledKeys) if (Object.hasOwn(input, key)) return id;
    const parent = current.kind === "review" ? input.codeRunId : current.kind === "code" ? input.continueFrom : undefined;
    if (typeof parent !== "string" || seen.has(parent)) return;
    seen.add(parent);
    current = lookup(parent);
  }
}
