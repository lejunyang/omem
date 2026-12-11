// Whether a built-in module is on (docs/v2/restructure.md §4). The settings name the modules turned
// off (`modules.disabled`); the host works out the full set once at start-up (host.ts applyModuleSwitch),
// because routes and other process-wide tables cannot be taken back while the service runs.
import { z } from "zod";

/** `modules` in the settings: ids of the built-in modules turned off on this instance. Read at start-up. */
export const modulesSchema = z.object({ disabled: z.array(z.string().min(1).max(40)).max(100).default([]) }).default({ disabled: [] });

const off = new Set<string>();

/** Process-wide: what start-up decided, a module's dependants included. All on until the host says otherwise. */
export const moduleEnabled = (id: string) => !off.has(id);
/** The host's call at start-up (and tests'). */
export function setDisabledModules(ids: Iterable<string>) {
  off.clear();
  for (const id of ids) off.add(id);
}

/** What the settings say, for entry points that open the data without booting (the command line): only the settings are read. */
export const moduleOn = (app: { config: { modules?: { disabled?: readonly string[] } } }, id: string) => moduleEnabled(id) && !app.config.modules?.disabled?.includes(id);
