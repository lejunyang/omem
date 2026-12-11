// Built-in modules and whether they are on (docs/v2/restructure.md §4). A module that is off registers
// nothing for anyone: today that covers its tools (kernel/tools/registry.ts `moduleDef`); roles, routes,
// jobs and pages follow as they move into modules.
import { z } from "zod";

/** `modules` in the settings: ids of the built-in modules turned off on this instance. */
export const modulesSchema = z.object({ off: z.array(z.string().min(1).max(40)).max(100).default([]) }).default({ off: [] });

export type ModuleInfo = { id: string; title: string; description?: string };

const known = new Map<string, ModuleInfo>();

/** Announce a built-in module (its `module.ts`). The id is what `modules.off` names. */
export function defineModule(m: ModuleInfo): ModuleInfo {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(m.id)) throw new Error(`模块 id 不合法：${m.id}`);
  known.set(m.id, m);
  return m;
}

export const knownModules = (): ModuleInfo[] => [...known.values()];

/** Only the settings are read, so this works with a full App and with a test's stand-in. */
export const moduleOn = (app: { config: { modules?: { off?: readonly string[] } } }, id: string) => !app.config.modules?.off?.includes(id);
