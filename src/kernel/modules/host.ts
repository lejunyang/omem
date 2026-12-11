// The host of the built-in modules (docs/v2/restructure/modules.md §3.3): one static list, ordered by
// what each module needs; at start-up the modules the settings turn off are taken out of the
// process-wide tables. Today that is the tools; groups, capabilities, routes and runs follow.
import { moduleList } from "../../app/module-list.ts";
import { unregisterModuleTools } from "../tools/registry.ts";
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

/** Tables kept outside the kernel (tool groups, capabilities, route rules) take the off modules' entries out through this. */
const switchListeners: ((off: readonly ModuleManifest[]) => void)[] = [];
export function onModuleSwitch(fn: (off: readonly ModuleManifest[]) => void) { switchListeners.push(fn); }

let ordered: ModuleManifest[] | null = null;
/** Every built-in module, a module after the ones it requires. */
export const modules = (): readonly ModuleManifest[] => (ordered ??= orderModules(moduleList));
/** Ids of the modules that are off in this process. */
export const disabledModuleIds = () => modules().filter((m) => !moduleEnabled(m.id)).map((m) => m.id);
/** The modules that are on. */
export const enabledModules = () => modules().filter((m) => moduleEnabled(m.id));

/** The handlers the enabled modules registered for an extension point, in module order. */
export function extensions<K extends keyof ExtensionPoints>(point: K): ExtensionPoints[K][] {
  return enabledModules().flatMap((m) => (m.extends?.[point] ?? []) as ExtensionPoints[K][]);
}

/**
 * Start-up, once: read `modules.disabled`, work out what is off and take it out of the process-wide
 * tables. Changing the setting takes a restart.
 */
export function applyModuleSwitch(app: { config: { modules?: { disabled?: readonly string[] } } }, list: readonly ModuleManifest[] = modules()) {
  const { off, unknown } = resolveDisabled(list, app.config.modules?.disabled ?? []);
  setDisabledModules(off.keys());
  const tools = unregisterModuleTools(new Set(off.keys()));
  const gone = list.filter((m) => off.has(m.id));
  for (const fn of switchListeners) fn(gone);
  for (const id of unknown) console.warn(`[omem] 设置 modules.disabled 里的 ${id} 不是内置模块，忽略`);
  for (const [id, why] of off) console.log(`[omem] 模块 ${id} 已关闭${why.because ? `（它依赖的 ${why.because} 关着）` : ""}`);
  return { off: [...off].map(([id, why]) => ({ id, ...why })), unknown, tools };
}
