import { DatabaseSync as Connection } from "node:sqlite";
import { all as query, type Db } from "./core/db.ts";
import * as store from "./core/db.ts";
const db = new Connection(":memory:");
export function read() { query(db, "select id from things"); store.one(db, `select id from things`); db.prepare("select 1"); db.exec("pragma foreign_keys = on"); }
function unrelated(all: (x: string) => void) { all("hello"); /select/.exec("select 1"); const re = new RegExp("pragma"); re.exec("select 1"); }
const other = { prepare(s: number) {}, exec(s: number) {} }; other.exec(1);