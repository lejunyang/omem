import { exec, one, run, tx, type Db } from "../db/sync.ts";
import { modules } from "./host.ts";
import type { ModuleManifest } from "./manifest.ts";

export const MODULE_VERSIONS_TABLE = "omem_module_versions";

const currentVersion = (db: Db, id: string) =>
  one<{ version: number }>(db, "select version from omem_module_versions where module = ?", id)?.version ?? 0;

/** A new worker may have been loaded from disk by an older server. Never migrate on its behalf. */
export function requireCurrentModules(db: Db, list: readonly ModuleManifest[] = modules()) {
  for (const m of list) {
    const current = currentVersion(db, m.id), required = m.migrations?.length ?? 0;
    if (current !== required) throw new Error(`子进程与数据库的模块 ${m.id} 版本不一致（需要 ${required}，当前 ${current}），请先核实服务版本再重试`);
  }
}

/** Core migrations run first. Module tables always exist, even while their module is disabled. */
export function migrateModules(db: Db, list: readonly ModuleManifest[] = modules()) {
  for (const m of list) {
    const chain = m.migrations ?? [];
    const from = currentVersion(db, m.id);
    if (from > chain.length) throw new Error(`模块 ${m.id} 的数据库版本 ${from} 比这一版 omem（${chain.length}）新`);
    for (let version = from + 1; version <= chain.length; version++) tx(db, () => {
      // Another opener may have applied this version while this one waited for the write lock.
      if (currentVersion(db, m.id) >= version) return;
      exec(db, chain[version - 1]);
      run(db, `insert into omem_module_versions(module, version, updated_at) values (?, ?, ?)
        on conflict(module) do update set version = excluded.version, updated_at = excluded.updated_at`, m.id, version, new Date().toISOString());
    });
  }
}
