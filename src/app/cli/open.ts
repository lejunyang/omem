import { App } from "../../core/app.ts";
import { useProcessZone } from "../../core/util.ts";
import { ensurePersonalSpace } from "../../core/spaces.ts";
import { loadProbedModelNames } from "../../loops/improve/probe.ts";

/**
 * Open a data directory for a command-line command. Every command that prints opens it here, so what the
 * service does at startup (main.ts) for printing is done before anything is printed: the time zone, the
 * personal space, and model names an older version's probes kept (`probe:*`) carried into the one table.
 * Runs are named by the service, not here.
 */
export function openCliApp(home: string) {
  const app = App.open(home);
  useProcessZone(app.config.timezone);
  ensurePersonalSpace(app);
  loadProbedModelNames(app, false);
  return app;
}
