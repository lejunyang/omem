import { join } from "node:path";
import { openDb, type Db } from "../../core/db.ts";
import type { Config } from "../../core/config.ts";
import { openMysqlDb, openPostgresDb, selectedBackend } from "./sql-driver/open.ts";

/**
 * The data directory's database, by `database.backend` (or OMEM_DATABASE_BACKEND): the SQLite file
 * `omem.db` (migrated on open), or the selected external database (version checked, never changed).
 * The service and its worker processes all open it here, so they always use the same backend.
 */
export async function openDatabase(home: string, config: Pick<Config, "database">): Promise<Db> {
  const backend = selectedBackend(config);
  if (backend === "mysql") return openMysqlDb(home, config);
  return backend === "postgres" ? await openPostgresDb(home, config) : openDb(join(home, "omem.db"));
}
/** What a worker process needs to open the same database: the data directory and the database settings. */
export type DatabaseTarget = { home: string; database: Config["database"] };
export const databaseTarget = (app: { home: string; config: Pick<Config, "database"> }): DatabaseTarget => ({ home: app.home, database: app.config.database });
