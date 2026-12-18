import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { all, exec, openSqliteFile, sqliteRun, tx, type Db } from "../../../../src/core/db.ts";

// Child before parent. None of these records is a device-portable approval or identity.
const localTableNames = [
  "personal_rule_drafts", "personal_rule_storage_grants",
  "decision_pilot_roots", "decision_pilot_approvals", "decision_pilot_bindings",
] as const;
const localTables = new Set<string>(localTableNames);
const localReference = new RegExp(`(?:^|[^a-z0-9_])(?:${localTableNames.join("|")})(?:$|[^a-z0-9_])`, "i");
type CatalogEntry = { type: string; name: string; tbl_name: string; sql: string | null };
const catalog = (db: Db) => all<CatalogEntry>(db, "select type,name,tbl_name,sql from sqlite_schema");
const namesPrivate = (object: CatalogEntry) => [object.name, object.tbl_name].some(name => localTables.has(name.toLowerCase()));
const refersPrivate = (object: CatalogEntry) => !!object.sql && localReference.test(object.sql);

function hasLocalControlSchema(file: string): boolean {
  const db = openSqliteFile(file, { readOnly: true });
  try { return catalog(db).some(entry => namesPrivate(entry) || refersPrivate(entry)); }
  finally { db.close(); }
}

/** An incoming file must pass before a consumer migrates its database or moves local files.
 * Ordinary old schemas can pass the trial; this is not proof of producer protocol or authority. */
export function assertNoLocalControlSchema(file: string): void {
  if (hasLocalControlSchema(file)) throw new Error("设备快照包含不可携带的本机记录结构，未应用");
}

/** Do not erase locally owned data through an otherwise portable overwrite.
 * The caller must keep both reviewed files stable until the future real operation completes. */
export function assertTrialOverwriteLeavesLocalControlsAlone(incoming: string, local: string): void {
  assertNoLocalControlSchema(incoming);
  if (existsSync(local) && hasLocalControlSchema(local))
    throw new Error("本机有尚无安全恢复方案的私人记录，未覆盖");
}

function removeLocalCatalog(db: Db) {
  // Trial tables are ordinary, self-contained storage. Reject an unplanned dependency instead of
  // guessing which unrelated schema to rewrite or silently widening what the receiver accepts.
  for (const object of catalog(db)) {
    if (namesPrivate(object)) {
      if (object.type === "table" && (!object.sql || !/^\s*create\s+table\s/i.test(object.sql)))
        throw new Error("本机记录结构不符合快照隔离试验，未生成快照");
    } else if (refersPrivate(object)) {
      throw new Error("待携带的结构依赖本机记录，未生成快照");
    }
  }
  tx(db, () => exec(db, `
    drop table if exists personal_rule_drafts;
    drop table if exists personal_rule_storage_grants;
    drop table if exists decision_pilot_roots;
    drop table if exists decision_pilot_approvals;
    drop table if exists decision_pilot_bindings;
  `));
}

/** Unwired local trial: prepare a clean SQLite input for the existing portable snapshot generator.
 * The first consistent clone may contain local rows and never leaves the private scratch directory.
 * Only the second VACUUM INTO, after the catalog has been pruned, can be used as portable input. */
export function stageLocalControlFreeSqlite(file: string, tempRoot = tmpdir()): { home: string; dispose: () => void } {
  const root = mkdtempSync(join(tempRoot, "omem-portable-db-"));
  const scratch = join(root, "scratch"), home = join(root, "portable");
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const intermediate = join(scratch, "complete.db"), portable = join(home, "omem.db");
    const source = openSqliteFile(file, { readOnly: true });
    try { sqliteRun(source, "vacuum into ?", intermediate); } finally { source.close(); }
    const copy = openSqliteFile(intermediate);
    try {
      removeLocalCatalog(copy);
      sqliteRun(copy, "vacuum into ?", portable);
    } finally { copy.close(); }
    rmSync(scratch, { recursive: true, force: true });
    assertNoLocalControlSchema(portable);
    return { home, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
