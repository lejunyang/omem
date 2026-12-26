// 应用和清点脚本由 Node 原生加载，避免 Vitest 转换整棵应用依赖树。
// 测试建库、执行 SQL 和检查结构共用一份 db 模块。
export { sqliteTestApp } from "../../../helpers.ts";
export { all, dbTurn, exec, run } from "../../../../src/core/db.ts";
export { inspectSchema, quoteName } from "../../../../scripts/sql-schema.ts";
export { SQLITE_FILE_MODULES } from "../../../../scripts/sql-inventory.ts";

export const plans = import("../../../../scripts/sql-plan-guard.ts");
export const mysqlDiff = import("../../../../scripts/sql-mysql-diff.ts");
export const pgDiff = import("../../../../scripts/sql-pg-diff.ts");
