// Whether a built-in module is on (docs/v2/restructure.md §4). The settings name the modules turned
// off (`modules.disabled`); the host works out the full set when a data directory is opened (host.ts
// syncModules), and the process keeps it: routes cannot be taken back while the service runs, so a
// change takes a restart and nothing switches half-way.
import { z } from "zod";

/** `modules` in the settings: ids of the built-in modules turned off on this instance. Read at start-up. */
export const modulesSchema = z.object({ disabled: z.array(z.string().min(1).max(40)).max(100).default(() => []) }).default(() => ({ disabled: [] }));

const off = new Set<string>();

/** Process-wide: what opening the data directory decided, a module's dependants included. All on until the host says otherwise. */
export const moduleEnabled = (id: string) => !off.has(id);
/** The host's call (host.ts syncModules). */
export function setDisabledModules(ids: Iterable<string>) {
  off.clear();
  for (const id of ids) off.add(id);
}
