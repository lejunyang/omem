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
import type { TextRanking } from "./postgres-text-ranking.ts";
import type { TextIndexBackend, TextKind, TextRecord, TextQuery, TextMatch, TextOwner } from "../text-index.ts";
const kinds = ["chunk","page","memory","requirement"] as const;
const tables = { ts_rank: postgresTextTables, bm25: bm25Tables, pg_textsearch: pgTextsearchTables };
const switches = new WeakMap<App, PostgresTextSwitch>();
/** The service's coordinator on its own database (textIndex(app) and the start-up selection share it). */
export async function postgresTextSwitch(app: App): Promise<PostgresTextSwitch> {
  if (switches.has(app)) return switches.get(app)!;
  const opened = await PostgresTextSwitch.open(app, app.db);
  if (!switches.has(app)) switches.set(app, opened);
  return switches.get(app)!;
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
  static async open(app: App, db: Db): Promise<PostgresTextSwitch> {
    await exec(db, postgresTextStateDdl);
    return new PostgresTextSwitch(app, db);
  }
  async state(): Promise<PostgresTextState | undefined> {
    return one<PostgresTextState>(this.db, "select active,building,kind,cursor from text_index_state where singleton=1");
  }
  private async locked(write: boolean): Promise<PostgresTextState> {
    return (await one<PostgresTextState>(this.db, `select active,building,kind,cursor from text_index_state where singleton=1 for ${write ? "update" : "share"}`))!;
  }
  private async drop(ranking: TextRanking) {
    for (const kind of kinds) {
      const table = tables[ranking][kind];
      if (ranking === "bm25") await exec(this.db, `drop table if exists ${table}_terms; drop table if exists ${table}_df; drop table if exists ${table}_stats;`);
      await exec(this.db, `drop table if exists ${table}`);
    }
  }
  /** Resume a saved cursor; a changed target starts a fresh complete build beside the active index. */
  async select(ranking: TextRanking) {
    await tx(this.db, async () => {
      await run(this.db, "insert into text_index_state(singleton,active,building,kind,cursor) values(1,null,null,'chunk','') on conflict(singleton) do nothing");
      const state = await this.locked(true);
      if (state.building === ranking || state.active === ranking && !state.building) return;
      if (state.building) await this.drop(state.building);
      if (state.active === ranking) {
        await run(this.db, "update text_index_state set active=?,building=null,kind='chunk',cursor='' where singleton=1", state.active); return;
      }
      await this.drop(ranking);
      if (ranking === "pg_textsearch") await exec(this.db, "create extension if not exists pg_textsearch");
      for (const kind of kinds) await this.backends[ranking].create(kind);
      await run(this.db, "update text_index_state set active=?,building=?,kind='chunk',cursor='' where singleton=1", state.active, ranking);
    });
  }
  async create(kind: TextKind) { await this.write(async backend => await backend.create(kind)); }
  private async write(fn: (backend: TextIndexBackend) => unknown) {
    await withinTx(this.db, async () => {
      const state = await this.locked(false);
      if (state.active) await fn(this.backends[state.active]);
      if (state.building) await fn(this.backends[state.building]);
    });
  }
  async put(kind: TextKind, records: TextRecord[]) { await this.write(async backend => await backend.put(kind, records)); }
  async remove(kind: TextKind, ids: string[]) { await this.write(async backend => await backend.remove(kind, ids)); }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    return withinTx(this.db, async () => {
      const state = await this.locked(false);
      return state.active ? await this.backends[state.active].query(kind, args) : [];
    });
  }
  async owners(kind: TextKind, after: string, limit: number, mapped: boolean): Promise<TextOwner[]> {
    return withinTx(this.db, async () => {
      const state = await this.locked(false);
      return await this.backends[(mapped ? state.active : state.building) ?? state.active ?? state.building!].owners(kind, after, limit, mapped);
    });
  }
  /** Page owner locks precede the state lock; a changed checkpoint discards the read batch. */
  async step(limit = 100): Promise<boolean> {
    // 查询用不到，重建时才加载。放在事务外面：事务里只查库。
    const { prepareTextBatch, writeTextBatch } = await import("../text-reindex.ts");
    return tx(this.db, async () => {
      const initial = (await this.state())!;
      // Owner writers update pages before taking the index lock. Keep the same order here.
      const owners = initial.building && initial.kind === "page"
        ? await postgresTextOwners(this.db, tables[initial.building].page, "page", initial.cursor, Math.max(1, Math.min(500, limit)), false, true) : undefined;
      const state = await this.locked(true);
      if (state.building !== initial.building || state.kind !== initial.kind || state.cursor !== initial.cursor) return false;
      if (!state.building) return true;
      const backend = this.backends[state.building], args = { job: "full" as const, after: state.cursor, limit };
      const prepared = await prepareTextBatch(this.app, backend, state.kind, args, owners);
      await writeTextBatch(this.db, backend, state.kind, args, prepared);
      if (!prepared.result.done) {
        await run(this.db, "update text_index_state set cursor=? where singleton=1", prepared.result.nextCursor); return false;
      }
      if (state.building === "pg_textsearch") {
        // Fresh index and owner statistics prevent the planner from choosing per-row standalone scoring.
        await exec(this.db, `analyze ${pgTextsearchTables[state.kind]}; analyze ${postgresTextDefinitions[state.kind].main};`);
        if (state.kind === "chunk") await exec(this.db, "analyze sources");
      }
      const next = kinds[kinds.indexOf(state.kind) + 1];
      if (next) { await run(this.db, "update text_index_state set kind=?,cursor='' where singleton=1", next); return false; }
      await run(this.db, "update text_index_state set active=building,building=null,kind='chunk',cursor='' where singleton=1");
      if (state.active) await this.drop(state.active);
      return true;
    });
  }
  async rebuild() {
    while (!await this.step()) await new Promise<void>(resolve => setImmediate(resolve));
  }
}
