import { all, type Db, dbBackend } from "../../../core/db.ts";
import { type SkipRule, skips } from "../context-off.ts";

/** What a rule can ask of a material (context-off.ts). */
type Material = { id: string; kind: string; uri: string; at: string };
/** For one search: whether it leaves this passage out. */
export type Drops = (passage: number) => boolean;

/** Ids asked for at once: one by one in the statement, or PostgreSQL reads the whole table. */
const SOME = 500;
async function someAtATime<R extends Record<string, unknown>>(db: Db, ids: readonly (number | string)[], sql: (places: string) => string): Promise<R[]> {
  const found: R[] = [];
  for (let i = 0; i < ids.length; i += SOME) { const some = ids.slice(i, i + SOME); found.push(...await all<R>(db, sql(some.map(() => "?").join(",")), ...some)); }
  return found;
}

/** When a material `s` last changed. SQLite stores that behind the whole text, so it is read from an index. */
const changedAt = (db: Db) => dbBackend(db) !== "sqlite" ? "s.updated_at"
  : "(select o.updated_at from sources o indexed by sources_uri_browser where o.uri = s.uri collate nocase and o.id = s.id and o.deleted_at is null)";
export const materialsById = (db: Db, ids: readonly string[]) =>
  someAtATime<Material>(db, ids, (places) => `select s.id, s.kind, s.uri, ${changedAt(db)} at from sources s where s.id in (${places})`);

/**
 * Whose each passage of a space is, kept beside its vectors (vectors.ts) for the searches that leave some out: those
 * for chats only, or for what is new. Asked of the database passage by passage, a space without any of what is wanted
 * takes one query for nearly every passage in it, half a minute for a hundred thousand.
 *
 * Read when a search first needs it, and kept up with the passages that change, each with what its material says by
 * then. A material moved to another address as it is will be taken for what it was for a while. That only costs a
 * search some of its places: what it finds is checked again as it is read back (search.ts).
 */
export class Materials {
  private readonly space: string;
  private readonly list: Material[] = [];
  private readonly place = new Map<string, number>();
  /** Passages with successive ids and one material: the first, the last, and its place in `list`. */
  private from = new Int32Array(0);
  private to = new Int32Array(0);
  private of = new Int32Array(0);
  /** How many there were. */
  private total = 0;
  /** Those that came or changed since. */
  private readonly since = new Map<number, number>();
  /** Where the last passage asked for was: they mostly come in the order of their ids. */
  private near = 0;
  /** Read once a rule goes by them: each takes as long again as all the rest. */
  private readonly known = new Set<"uri" | "at">();
  /** When the last message in a passage of a chat was sent. */
  private said: Map<number, string> | undefined;

  private constructor(space: string) { this.space = space; }

  static async read(db: Db, space: string): Promise<Materials> {
    const m = new Materials(space), runs: [from: number, to: number, of: number][] = [], apart: string[] = [];
    for (const { id, kind, lo, hi, n } of await all<{ id: string; kind: string; lo: number; hi: number; n: number }>(db, `select s.id, s.kind, min(c.id) lo, max(c.id) hi, count(*) n
        from sources s indexed by sources_space_visibility cross join chunks c
       where s.space_id = ? and s.deleted_at is null and c.source_id = s.id group by s.kind, s.visibility, s.id`, space)) {
      const of = m.put({ id, kind, uri: "", at: "" });
      if (hi - lo + 1 === n) runs.push([lo, hi, of]); else apart.push(id);
      m.total += n;
    }
    // Most are stored in one go. A chat grows a passage at a time, with those of others in between.
    for (const { id, source_id } of await someAtATime<{ id: number; source_id: string }>(db, apart, (places) => `select id, source_id from chunks where source_id in (${places}) order by id`)) {
      const of = m.place.get(source_id)!, before = runs.at(-1);
      if (before?.[2] === of && before[1] === id - 1) before[1] = id; else runs.push([id, id, of]);
    }
    runs.sort((a, b) => a[0] - b[0]);
    [m.from, m.to, m.of] = [0, 1, 2].map((k) => Int32Array.from(runs, (r) => r[k]));
    return m;
  }

  private put(r: Material) {
    let at = this.place.get(r.id);
    if (at === undefined) this.place.set(r.id, at = this.list.length);
    this.list[at] = r;
    return at;
  }

  private async know(db: Db, what: "uri" | "at") {
    if (this.known.has(what)) return;
    const rows = await all<{ id: string; value: string }>(db, `select s.id, ${what === "uri" ? "s.uri" : changedAt(db)} value from sources s indexed by sources_space_visibility where s.space_id = ? and s.deleted_at is null`, this.space);
    for (const { id, value } of rows) { const at = this.place.get(id); if (at !== undefined) this.list[at][what] = value; }
    this.known.add(what);
  }

  /** These passages came, changed or went. False when so many have that it is better read again. */
  async follow(db: Db, passages: ReadonlySet<number>): Promise<boolean> {
    if (this.since.size + passages.size > Math.max(5000, this.total * 0.2)) return false;
    const now = await someAtATime<{ id: number; source_id: string; at: string | null }>(db, [...passages], (places) => `select id, source_id, at from chunks where id in (${places})`);
    for (const r of await materialsById(db, [...new Set(now.map((c) => c.source_id))])) this.put(r);
    for (const { id, source_id, at } of now) {
      this.since.set(id, this.place.get(source_id) ?? -1);
      if (at) this.said?.set(id, at); else this.said?.delete(id);
    }
    return true;
  }

  /** The place of a passage's material in `list`; -1 when it was not heard of. */
  private owner(id: number): number {
    const { from, to, of, since } = this;
    if (since.size) { const at = since.get(id); if (at !== undefined) return at; }
    let i = this.near;
    if (id > to[i]) i++;
    if (!(from[i] <= id && id <= to[i])) {
      i = 0;
      for (let end = from.length; i < end;) { const mid = (i + end) >> 1; if (from[mid] <= id) i = mid + 1; else end = mid; }
      if (!(id <= to[--i])) return -1;
    }
    this.near = i;
    return of[i];
  }

  /** What these rules (context-off.ts) leave out. A passage not heard of stays in. */
  async drops(db: Db, rules: readonly SkipRule[]): Promise<Drops> {
    const aged = rules.some((r) => r.before), out = skips(rules);
    if (rules.some((r) => [r, ...r.unless ?? []].some((c) => c.uriPrefix !== undefined))) await this.know(db, "uri");
    if (aged) await this.know(db, "at");
    const said = aged ? this.said ??= new Map((await all<{ id: number; at: string }>(db, `select c.id, c.at from sources s indexed by sources_space_visibility cross join chunks c
        where s.space_id = ? and s.deleted_at is null and s.kind = 'chat' and c.source_id = s.id and c.at is not null`, this.space)).map((c) => [c.id, c.at])) : undefined;
    const whole = this.list.map(out);
    return (passage) => {
      const of = this.owner(passage), at = said?.get(passage);
      return of >= 0 && (at === undefined ? whole[of] : out({ ...this.list[of], at }));
    };
  }
}
