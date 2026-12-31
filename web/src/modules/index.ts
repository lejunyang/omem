import { moduleOn } from "../lib/caps.js";
import { topics } from "./topics/index.js";
import { tracking } from "./tracking/index.js";
import type { NavEntry, WebModule } from "./types.js";
import { uiDesign } from "./uidesign/index.js";

const modules: WebModule[] = [uiDesign, tracking, topics];

// Register the addresses once, including on a cold start before /api/me arrives. Disabled pages
// redirect home. The remaining contributions all read the same modulesOff list from /api/me.
export const moduleRoutes = modules.flatMap(m => (m.routes ?? []).map(route => ({
  ...route, meta: { ...route.meta, module: m.id },
})));
export const activeModules = () => modules.filter(m => moduleOn(m.id));
export const moduleSettings = () => activeModules().flatMap(m => m.settings ?? []);

export function withModuleNav(nav: NavEntry[]): NavEntry[] {
  const entries = activeModules().flatMap(m => m.nav ?? []);
  return nav.flatMap(n => [n, ...entries.filter(entry => entry.after === n.to)]);
}
