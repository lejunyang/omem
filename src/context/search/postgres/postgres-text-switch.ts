import type { App } from "../../../core/app.ts";
import { one, run, exec, tx, withinTx, type Db } from "../../../core/db.ts";
import { PostgresTextIndex } from "./postgres-text-index.ts";
import { PostgresBm25TextIndex } from "./postgres-bm25-text-index.ts";
import { PostgresPgTextsearchIndex } from "./postgres-pg-textsearch-index.ts";
import { postgresTextDefinitions, postgresTextOwners } from "./postgres-text-read.ts";
import { postgresTextTables } from "./postgres-text-schema.ts";
import { bm25Tables } from "./postgres-bm25-schema.ts";
import { pgTextsearchTables } from "./postgres-pg-textsearch-schema.ts";
import { postgresTextStateDdl, type PostgresTextState } from "./postgres-text-state.ts";
import { prepareTextBatch, writeTextBatch } from "../text-reindex.ts";
import type { TextRanking } from "./postgres-text-ranking.ts";
import type { TextIndexBackend, TextKind, TextRecord, TextQuery, TextMatch, TextOwner } from "../text-index.ts";
const kinds = ["chunk","page","memory","requirement"] as const;
const tables = { ts_rank: postgresTextTables, bm25: bm25Tables, pg_textsearch: pgTextsearchTables };
const switches = new WeakMap<App, PostgresTextSwitch>();
/** The service's coordinator on its own database (textIndex(app) and the start-up selection share it). */
export function postgresTextSwitch(app: App): PostgresTextSwitch {
  let index = switches.get(app);
  if (!index) switches.set(app, index = PostgresTextSwitch.open(app, app.db));
  return index;
}
/** PostgreSQL coordinator of the three rankings; textIndex(app) uses it when the database is PostgreSQL. */
export class PostgresTextSwitch implements TextIndexBackend {
  readonly db: Db;
  readonly app: App;
  private readonly backends: Record<TextRanking, TextIndexBackend>;
  private constructor(app: App, db: Db) {
    this.app = app; this.db = db;
    this.backends = { ts_rank: new PostgresTextIndex(db), bm25: new PostgresBm25TextIndex(db), pg_textsearch: new PostgresPgTextsearchIndex(db) };
  }
  static open(app: App, db: Db): PostgresTextSwitch {
    exec(db, postgresTextStateDdl);
    return new PostgresTextSwitch(app, db);
  }
  state(): PostgresTextState | undefined {
    return one<PostgresTextState>(this.db, "select active,building,kind,cursor from text_index_state where singleton=1");
  }
  private locked(write: boolean): PostgresTextState {
    return one<PostgresTextState>(this.db, `select active,building,kind,cursor from text_index_state where singleton=1 for ${write ? "update" : "share"}`)!;
  }
  private drop(ranking: TextRanking) {
    for (const kind of kinds) {
      const table = tables[ranking][kind];
      if (ranking === "bm25") exec(this.db, `drop table if exists ${table}_terms; drop table if exists ${table}_df; drop table if exists ${table}_stats;`);
      exec(this.db, `drop table if exists ${table}`);
    }
  }
  /** Resume a saved cursor; a changed target starts a fresh complete build beside the active index. */
  select(ranking: TextRanking) {
    tx(this.db, () => {
      run(this.db, "insert into text_index_state(singleton,active,building,kind,cursor) values(1,null,null,'chunk','') on conflict(singleton) do nothing");
      const state = this.locked(true);
      if (state.building === ranking || state.active === ranking && !state.building) return;
      if (state.building) this.drop(state.building);
      if (state.active === ranking) {
        run(this.db, "update text_index_state set active=?,building=null,kind='chunk',cursor='' where singleton=1", state.active); return;
      }
      this.drop(ranking);
      if (ranking === "pg_textsearch") exec(this.db, "create extension if not exists pg_textsearch");
      for (const kind of kinds) this.backends[ranking].create(kind);
      run(this.db, "update text_index_state set active=?,building=?,kind='chunk',cursor='' where singleton=1", state.active, ranking);
    });
  }
  create(kind: TextKind) { this.write(backend => backend.create(kind)); }
  private write(fn: (backend: TextIndexBackend) => void) {
    withinTx(this.db, () => {
      const state = this.locked(false);
      if (state.active) fn(this.backends[state.active]);
      if (state.building) fn(this.backends[state.building]);
    });
  }
  put(kind: TextKind, records: TextRecord[]) { this.write(backend => backend.put(kind, records)); }
  remove(kind: TextKind, ids: string[]) { this.write(backend => backend.remove(kind, ids)); }
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] {
    return withinTx(this.db, () => {
      const state = this.locked(false);
      return state.active ? this.backends[state.active].query(kind, args) : [];
    });
  }
  owners(kind: TextKind, after: string, limit: number, mapped: boolean): TextOwner[] {
    return withinTx(this.db, () => {
      const state = this.locked(false);
      return this.backends[(mapped ? state.active : state.building) ?? state.active ?? state.building!].owners(kind, after, limit, mapped);
    });
  }
  /** Page owner locks precede the state lock; a changed checkpoint discards the read batch. */
  step(limit = 100): boolean {
    return tx(this.db, () => {
      const initial = this.state()!;
      // Owner writers update pages before taking the index lock. Keep the same order here.
      const owners = initial.building && initial.kind === "page"
        ? postgresTextOwners(this.db, tables[initial.building].page, "page", initial.cursor, Math.max(1, Math.min(500, limit)), false, true) : undefined;
      const state = this.locked(true);
      if (state.building !== initial.building || state.kind !== initial.kind || state.cursor !== initial.cursor) return false;
      if (!state.building) return true;
      const backend = this.backends[state.building], args = { job: "full" as const, after: state.cursor, limit };
      const prepared = prepareTextBatch(this.app, backend, state.kind, args, owners);
      writeTextBatch(this.db, backend, state.kind, args, prepared);
      if (!prepared.result.done) {
        run(this.db, "update text_index_state set cursor=? where singleton=1", prepared.result.nextCursor); return false;
      }
      if (state.building === "pg_textsearch") {
        // Fresh index and owner statistics prevent the planner from choosing per-row standalone scoring.
        exec(this.db, `analyze ${pgTextsearchTables[state.kind]}; analyze ${postgresTextDefinitions[state.kind].main};`);
        if (state.kind === "chunk") exec(this.db, "analyze sources");
      }
      const next = kinds[kinds.indexOf(state.kind) + 1];
      if (next) { run(this.db, "update text_index_state set kind=?,cursor='' where singleton=1", next); return false; }
      run(this.db, "update text_index_state set active=building,building=null,kind='chunk',cursor='' where singleton=1");
      if (state.active) this.drop(state.active);
      return true;
    });
  }
  async rebuild() {
    while (!this.step()) await new Promise<void>(resolve => setImmediate(resolve));
  }
}
