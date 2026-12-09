import { DatabaseSync } from "node:sqlite";
export type Db = DatabaseSync;
export function all(db: Db, sql: string) { return db.prepare(sql).all(); }
export function one(db: Db, sql: string) { return db.prepare(sql).get(); }
export function run(db: Db, sql: string) { return db.prepare(sql).run(); }
export function tx(db: Db, fn: () => void) { db.exec("begin"); fn(); }
export const migrationSql = "create index partial on things(id) where id > 0;";
export const migrations = [migrationSql, ["things"].map(table => `create trigger t after insert on ${table} begin select json_each(new.data); end;`).join("\n")];