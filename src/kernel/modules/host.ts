// The host of the built-in modules (docs/v2/restructure/modules.md §3.1, §3.3): one static list, ordered
// by what each module needs. Opening a data directory (core/app.ts) works out which modules are on and
// has every process-wide table (tools, tool groups; capabilities and route rules as they move) put
// itself in step with that set. Entry points that never boot the service get the same set.
import { hostReady, listenForModules, onModuleSync, runModuleSync, setKnownModules } from "./sync.ts";
// Loaded for what it announces (sync.ts announceModules): a manifest may import code that reaches this
// host before the list has finished loading, so the host never reads the list's binding directly.
import "../../app/module-list.ts";
import { syncModuleTools } from "../tools/registry.ts";
import { extensions } from "./extension-points.ts";
import type { ModuleManifest } from "./manifest.ts";
import { moduleEnabled, setDisabledModules } from "./switch.ts";
import { settleContextState } from "./context-state.ts";

const ID = /^[a-z][a-z0-9]{1,23}$/;

/** The list checked and ordered so that a module comes after the ones it requires. Throws on a bad id, a duplicate, an unknown requirement or a cycle. */
export function orderModules(list: readonly ModuleManifest[]): ModuleManifest[] {
  const byId = new Map<string, ModuleManifest>();
  for (const m of list) {
    if (!ID.test(m.id)) throw new Error(`模块 id 不合法：${m.id}`);
    if (byId.has(m.id)) throw new Error(`模块 ${m.id} 登记了两次`);
    byId.set(m.id, m);
  }
  const out: ModuleManifest[] = [], state = new Map<string, "visiting" | "done">();
  const visit = (m: ModuleManifest, path: string[]) => {
    if (state.get(m.id) === "done") return;
    if (state.get(m.id) === "visiting") throw new Error(`模块依赖成环：${[...path, m.id].join(" → ")}`);
    state.set(m.id, "visiting");
    for (const need of m.requires ?? []) {
      const dep = byId.get(need);
      if (!dep) throw new Error(`模块 ${m.id} 依赖的 ${need} 不存在`);
      visit(dep, [...path, m.id]);
    }
    state.set(m.id, "done");
    out.push(m);
  };
  for (const m of list) visit(m, []);
  return out;
}

/** Which modules end up off when the settings name `disabled`: those, and every module that requires one of them. `because` names the module that pulled it down. */
export function resolveDisabled(list: readonly ModuleManifest[], disabled: readonly string[]) {
  const out = new Map<string, { because?: string }>();
  for (const m of orderModules(list)) {
    if (disabled.includes(m.id)) { out.set(m.id, {}); continue; }
    const need = (m.requires ?? []).find((r) => out.has(r));
    if (need) out.set(m.id, { because: need });
  }
  return { off: out, unknown: disabled.filter((id) => !list.some((m) => m.id === id)) };
}

let builtin: readonly ModuleManifest[] = [];
let ordered: ModuleManifest[] | null = null;
/** Every built-in module, a module after the ones it requires. */
export const modules = (): readonly ModuleManifest[] => ordered ?? [];
/** Replace the static list in tests; reset with no argument or null. Call syncModules after changing it. */
export function setModulesForTests(list?: readonly ModuleManifest[] | null) {
  ordered = orderModules(list ?? builtin);
  setKnownModules(ordered);
}
/** Ids of the modules that are off in this process. */
export const disabledModuleIds = () => modules().filter((m) => !moduleEnabled(m.id)).map((m) => m.id);
/** The modules that are on. */
export const enabledModules = () => modules().filter((m) => moduleEnabled(m.id));

/**
 * Whether a request reaches a module that is off: one of its own routes (its rules, matched on the registered
 * route), or any path under `/api/<id>/` unless core routes share that prefix (`routes.sharedPrefix`).
 */
export function closedModuleRoute(method: string, route: string | undefined, path: string): boolean {
  for (const m of modules()) {
    if (moduleEnabled(m.id)) continue;
    const rules = m.routes?.rules ?? {};
    if (route && [`${method} ${route}`, `* ${route}`, ...(method === "HEAD" ? [`GET ${route}`] : [])].some(key => key in rules)) return true;
    if (path.startsWith(`/api/${m.id}/`) && (!m.routes?.sharedPrefix || !route)) return true;
  }
  return false;
}

/** The handlers of the enabled modules for an extension point (extension-points.ts). */
export { extensions };

/** Tables kept outside the kernel put themselves in step with the enabled modules through this (sync.ts). */
export { onModuleSync };
export { judgedTasks, modelTask } from "./model-tasks.ts";

export type ModuleSwitch = { off: { id: string; because?: string }[]; unknown: string[]; tools: string[] };
let last: ModuleSwitch = { off: [], unknown: [], tools: [] };
/** What the last sync decided: for the start-up log and `omem modules`. */
export const moduleSwitch = (): ModuleSwitch => last;

/**
 * Called when a data directory is opened: read `modules.disabled`, work out what is off (a module's
 * dependants with it) and bring every process-wide table in step. The process keeps the result;
 * changing the setting takes a restart of the service. The context kinds that are on (context-state.ts,
 * `context.disabled` and the kinds of the modules turned off) are settled before the tables sync, so they
 * all read the same snapshot.
 */
export function syncModules(config: { modules?: { disabled?: readonly string[] }; context?: { disabled?: readonly string[] } }, list: readonly ModuleManifest[] = modules()): ModuleSwitch {
  const { off, unknown } = resolveDisabled(list, config.modules?.disabled ?? []);
  setDisabledModules(off.keys());
  settleContextState({ modules: list, off: off.keys(), disabled: config.context?.disabled ?? [] });
  const tools = syncModuleTools();
  const enabled = list.filter((m) => !off.has(m.id));
  runModuleSync(list, enabled);
  return (last = { off: [...off].map(([id, why]) => ({ id, ...why })), unknown, tools });
}

// The list, once it has loaded (now, or later when this host was reached from inside it): order it and let
// the tables that registered meanwhile sync.
listenForModules((raw) => {
  builtin = raw;
  ordered = orderModules(raw);
  hostReady(modules(), enabledModules);
});
