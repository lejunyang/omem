import { dbTurn } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { postgresTextCapabilities, resolvePostgresTextRanking } from "./postgres-text-ranking.ts";
import { PostgresTextSwitch, postgresTextSwitch } from "./postgres-text-switch.ts";
import { recordPostgresTextStatus } from "./postgres-text-status.ts";
import { recordIncident } from "../../../kernel/base/diagnostics/incidents.ts";
import type { Db } from "../../../core/db.ts";
/** App.open calls this once on PostgreSQL: select the ranking, then rebuild in the background if it changed. */
export async function preparePostgresTextIndex(app: App, db: Db = app.db) {
  const capabilities = await postgresTextCapabilities(db);
  let selection = await resolvePostgresTextRanking(app, capabilities);
  const index = db === app.db ? await postgresTextSwitch(app) : await PostgresTextSwitch.open(app, db);
  try { await index.select(selection.ranking); }
  catch (error) {
    if (selection.ranking !== "pg_textsearch") throw error;
    selection = { ...await resolvePostgresTextRanking(app, { ...capabilities, extensionUsable: false }),
      fallback: { requested: "pg_textsearch", reason: `扩展索引初始化失败：${String(error)}` } };
    await index.select(selection.ranking);
  }
  await recordPostgresTextStatus(app, { selection, state: await index.state() });
  const ready = dbTurn(async () => {
    // Yield before the first bounded batch so callers can continue querying the active index.
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      while (!await index.step()) {
        await recordPostgresTextStatus(app, { selection, state: await index.state() });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await recordPostgresTextStatus(app, { selection, state: await index.state() });
    } catch (error) {
      await recordPostgresTextStatus(app, { selection, state: await index.state(), error: "重建中断，旧索引继续查询；下一次启动接着重建" });
      await recordIncident(app, { area: "search", code: "postgres-text-rebuild", severity: "error", message: String(error), fingerprint: "postgres-text-rebuild" });
      throw error;
    }
  });
  return { index, selection, ready };
}
