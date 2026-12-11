// The host of the built-in modules (docs/v2/restructure/modules.md §3.1, §3.3): one static list, ordered
// by what each module needs. Opening a data directory (core/app.ts) works out which modules are on and
// has every process-wide table (tools, tool groups; capabilities and route rules as they move) put
// itself in step with that set. Entry points that never boot the service get the same set.
import { moduleList } from "../../app/module-list.ts";
import { syncModuleTools } from "../tools/registry.ts";
import type { ExtensionPoints } from "./extension-points.ts";
import type { ModuleManifest } from "./manifest.ts";
import { moduleEnabled, setDisabledModules } from "./switch.ts";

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

let ordered: ModuleManifest[] | null = null;
/** Every built-in module, a module after the ones it requires. */
export const modules = (): readonly ModuleManifest[] => (ordered ??= orderModules(moduleList));
/** Replace the static list in tests; reset with no argument or null. Call syncModules after changing it. */
export function setModulesForTests(list?: readonly ModuleManifest[] | null) {
  ordered = list ? orderModules(list) : null;
}
/** Ids of the modules that are off in this process. */
export const disabledModuleIds = () => modules().filter((m) => !moduleEnabled(m.id)).map((m) => m.id);
/** The modules that are on. */
export const enabledModules = () => modules().filter((m) => moduleEnabled(m.id));

/** The handlers the enabled modules registered for an extension point, in module order. */
export function extensions<K extends keyof ExtensionPoints>(point: K): ExtensionPoints[K][] {
  return enabledModules().flatMap((m) => (m.extends?.[point] ?? []) as ExtensionPoints[K][]);
}

/** Tables kept outside the kernel (tool groups; capabilities, route rules) put themselves in step with the enabled modules through this. */
// Hoisted so a manifest's synchronous hook may import a table that registers before this host finishes loading.
var syncers: ((enabled: readonly ModuleManifest[]) => void)[] | undefined;
var moduleTableReady: boolean | undefined;
/** Register a table's sync and run it once now, so the table is right from its import on. */
export function onModuleSync(fn: (enabled: readonly ModuleManifest[]) => void) {
  (syncers ??= []).push(fn);
  if (moduleTableReady) fn(enabledModules());
}

export type ModuleSwitch = { off: { id: string; because?: string }[]; unknown: string[]; tools: string[] };
let last: ModuleSwitch = { off: [], unknown: [], tools: [] };
/** What the last sync decided: for the start-up log and `omem modules`. */
export const moduleSwitch = (): ModuleSwitch => last;

/**
 * Called when a data directory is opened: read `modules.disabled`, work out what is off (a module's
 * dependants with it) and bring every process-wide table in step. The process keeps the result;
 * changing the setting takes a restart of the service.
 */
export function syncModules(config: { modules?: { disabled?: readonly string[] } }, list: readonly ModuleManifest[] = modules()): ModuleSwitch {
  const { off, unknown } = resolveDisabled(list, config.modules?.disabled ?? []);
  setDisabledModules(off.keys());
  const tools = syncModuleTools();
  const enabled = list.filter((m) => !off.has(m.id));
  for (const fn of syncers ?? []) fn(enabled);
  return (last = { off: [...off].map(([id, why]) => ({ id, ...why })), unknown, tools });
}

// A module-list entry can still be evaluating above this host in the ESM graph. Sync after that graph finishes.
queueMicrotask(() => {
  moduleTableReady = true;
  for (const fn of syncers ?? []) fn(enabledModules());
});
