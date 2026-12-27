import { App } from "../../core/app.ts";
import { useProcessZone } from "../../core/util.ts";
import { ensurePersonalSpace } from "../../core/spaces.ts";
import { contextOffText } from "../../kernel/modules/context-classes.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { loadProbedModelNames } from "../../loops/improve/probe.ts";

/**
 * Open a data directory for a command-line command. Every command that prints opens it here, so what the
 * service does at startup (main.ts) for printing is done before anything is printed: the time zone, the
 * personal space, and model names an older version's probes kept (`probe:*`) carried into the one table.
 * Runs are named by the service, not here.
 */
export async function openCliApp(home: string) {
  const app = await App.open(home);
  useProcessZone(app.config.timezone);
  await ensurePersonalSpace(app);
  await loadProbedModelNames(app, false);
  return app;
}

/** These commands read the store directly. Both the module and its knowledge kind must be enabled. */
export function requireCliContext(app: App, id: "memory" | "items") {
  const enabled = moduleEnabled(id);
  if (enabled && contextActive(id)) return app;
  app.db.close();
  throw new Error(enabled ? contextOffText(id) : `模块 ${id} 已关闭`);
}
