import { join } from "node:path";
import { openDb, type Db } from "../../core/db.ts";
import type { Config } from "../../core/config.ts";
import { openMysqlDb, openPostgresDb, selectedBackend } from "./sql-driver/open.ts";

/**
 * The data directory's database, by `database.backend` (or OMEM_DATABASE_BACKEND): the SQLite file
 * `omem.db` (migrated on open), or the selected external database (version checked, never changed).
 * A worker can start after a build while the previous server is still running. It checks both
 * SQLite versions before doing any work. Only the application can apply migrations.
 */
export async function openDatabase(home: string, config: Pick<Config, "database">, caller: "app" | "worker"): Promise<Db> {
  const backend = selectedBackend(config);
  if (backend === "mysql") return openMysqlDb(home, config);
  if (backend === "postgres") return openPostgresDb(home, config);
  return openDb(join(home, "omem.db"), caller === "app" ? {} : { worker: true });
}
/** What a worker process needs to open the same database: the data directory and the database settings. */
export type DatabaseTarget = { home: string; database: Config["database"] };
export const databaseTarget = (app: { home: string; config: Pick<Config, "database"> }): DatabaseTarget => ({ home: app.home, database: app.config.database });
