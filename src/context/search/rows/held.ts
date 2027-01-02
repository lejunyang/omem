import { all, apart, type Db, one } from "../../../core/db.ts";
import { Nearness } from "../vectors/dot.ts";
import { dimsOf, unpackInto } from "../vectors/vector-codec.ts";
import { logEnd, modelOf } from "../vectors/vectors.ts";
import type { NearQuery, RowKey, Take } from "./near.ts";

/** 检索行的变化在 vector_log 里都记在这个名下，和片段的各个空间分开。迁移 0348 的触发器写的是同一个字。 */
const LOGGED_AS = "#rows";
/** 一块多少行：删掉一行拿最后一行来补，长大时添一块，都不用搬整片内存。 */
const BLOCK = 256;
/** 装和补都一页页来，页与页之间让别的请求先走。 */
const PAGE = 500;
/** 变了的行比这还多时，后台去补，这一次先从库里取。 */
const BEHIND = 1000;
/** 有搜索正从库里取时，装的那一趟每页歇这么久：抢着读，两边都要多等一倍。 */
const ASIDE_MS = 50;

type Held = RowKey & { live: boolean; group: Group; i: number };
type Group = { kind: string; part: string; rows: Held[]; codes: Int8Array[]; scales: Float32Array[] };
type Stored = RowKey & { part: string; live: number; embedding: Uint8Array };

/**
 * 检索行的向量留在读进程的内存里（docs/v2/context/recall.md 第 7 节）：一行要从库里读一千个字节，四万行要七八百毫秒，
 * 留着就只剩算分，二十毫秒上下。变了哪几行看 vector_log，查之前补上，和片段一样（vectors/vectors.ts）。
 * 第一次装和落下太多时在后台补，那时 `scan` 说没有，由调用方从库里取。
 */
export class HeldRows {
  private groups = new Map<string, Group>();
  private rows = new Map<number, Held>();
  private spaces = new Map<string, string>();
  private dims = 0;
  private model = "";
  /** 跟到 vector_log 的哪一条。-1 是还没装。 */
  private seen = -1;
  /** 后台正在装，或者正在补落下的一大批。 */
  private busy = false;
  /** 换了就是另起一趟，还在等库的那一趟看到不是自己的就停下：换模型时随时会来清空。 */
  private round = {};
  /** 内存里还不全，正从库里取的有几次搜索。 */
  private answering = 0;

  /** 服务刚起来时先装上，不等第一次搜索来问。 */
  async warm(db: Db) {
    const any = this.busy || this.seen >= 0 ? undefined : await one<{ embedding: Uint8Array }>(db, "select embedding from search_rows indexed by search_rows_embedded where embedding is not null limit 1");
    if (any) this.load(db, dimsOf(any.embedding), await modelOf(db));
  }

  clear() {
    this.groups.clear();
    this.rows.clear();
    this.spaces.clear();
    this.seen = -1;
    this.busy = false;
    this.round = {};
  }

  /** 要的那几种行都算一遍分，返回怎么算准其中一行。什么都不返回是内存里的还不全，一行也没给。 */
  async scan(db: Db, q: Float32Array, o: NearQuery, take: Take): Promise<((row: RowKey) => number) | undefined> {
    const among = o.among && new Set((await all<Record<string, string>>(db, o.among.sql, ...o.among.params)).map(r => Object.values(r)[0]));
    if (!await this.current(db, q.length)) return undefined;
    const near = new Nearness(q), spaces = o.spaces && new Set(o.spaces);
    for (const g of this.groups.values()) {
      const give = take(g.kind, g.part);
      if (!give) continue;
      const since = (o.skip ?? []).filter(s => s.kind === g.kind).map(s => s.before).sort().at(-1) ?? "";
      for (let b = 0; b < g.codes.length; b++) {
        const first = b * BLOCK, n = Math.min(BLOCK, g.rows.length - first), scores = near.atMost(g.codes[b], g.scales[b], 0, n);
        for (let i = 0; i < n; i++) {
          const r = g.rows[first + i];
          if ((r.live || o.history) && r.at >= since && (!spaces || spaces.has(r.space_id)) && (!among || among.has(r.item))) give(r, scores[i]);
        }
      }
    }
    return (row) => { const { group, i } = row as Held, b = Math.floor(i / BLOCK); return near.exact(group.codes[b], group.scales[b], i % BLOCK); };
  }

  /** `scan` 说没有的那一次：由 `look` 从库里取，这期间装的那一趟让着它。 */
  async meanwhile(look: () => Promise<void>) {
    this.answering++;
    try { await look(); } finally { this.answering--; }
  }

  /** 和库里对得上才是 true。差几行当场补，差得多就去后台补。 */
  private async current(db: Db, dims: number): Promise<boolean> {
    if (this.busy) return false;
    const { round } = this, going = () => this.round === round;
    const model = await modelOf(db), log = await one<{ oldest: number | null; newest: number | null }>(db, "select (select min(seq) from vector_log) oldest, (select max(seq) from vector_log) newest"), last = log?.newest ?? 0;
    // 换了模型、换了一份库、记录已经清到没跟上的那几条：从头装。
    if (this.seen < 0 || this.dims !== dims || this.model !== model || last < this.seen || (log?.oldest ?? 0) > this.seen + 1) {
      this.load(db, dims, model);
      return false;
    }
    if (last === this.seen) return true;
    const ids = (await all<{ id: number }>(db, "select distinct chunk_id id from vector_log where space_id = ? and seq > ? and seq <= ?", LOGGED_AS, this.seen, last)).map(r => r.id);
    if (ids.length > BEHIND) {
      if (going()) this.behind((going) => this.patch(db, ids, last, going));
      return false;
    }
    await this.patch(db, ids, last, going);
    return going();
  }

  private load(db: Db, dims: number, model: string) {
    this.clear();
    this.dims = dims;
    this.behind(async (going) => {
      // 先记位置再读：读的时候又变了的，装完接着补。
      const from = await logEnd(db);
      for (let after = 0, more = true; more;) {
        const page = await all<Stored>(db,
          "select id,kind,item,part,space_id,live,at,embedding from search_rows where embedding is not null and id > ? order by id limit ?", after, PAGE);
        if (!going()) return;
        for (const r of page) this.put(r);
        more = page.length === PAGE;
        if (more) after = page[PAGE - 1].id;
        await this.rest();
      }
      if (going()) [this.seen, this.model] = [from, model];
    });
  }

  private rest() { return new Promise<void>(go => this.answering ? setTimeout(go, ASIDE_MS) : setImmediate(go)); }

  private behind(fill: (going: () => boolean) => Promise<void>) {
    const round = this.round = {}, going = () => this.round === round;
    this.busy = true;
    void apart(() => fill(going)).catch((e: unknown) => {
      if (going()) this.clear();
      console.warn("[omem] 检索行的向量没有装进内存，先从库里取：", (e as Error).message);
    }).finally(() => { if (going()) this.busy = false; });
  }

  /** 这几行照库里现在的样子重来：删掉了的、没有向量了的就不留。做完就跟到了 `last`。 */
  private async patch(db: Db, ids: readonly number[], last: number, going: () => boolean) {
    for (let i = 0; i < ids.length; i += PAGE) {
      const some = ids.slice(i, i + PAGE), now = await all<Stored>(db,
        "select id,kind,item,part,space_id,live,at,embedding from search_rows where embedding is not null and id in (select value from json_each(?))", JSON.stringify(some));
      if (!going()) return;
      for (const id of some) this.drop(id);
      for (const r of now) this.put(r);
      if (i + PAGE < ids.length) await this.rest();
    }
    if (going()) this.seen = last;
  }

  private put({ id, kind, item, part, space_id, live, at, embedding }: Stored) {
    if (dimsOf(embedding) !== this.dims) return;
    const key = `${kind} ${part}`, space = this.spaces.get(space_id) ?? space_id;
    this.spaces.set(space, space);
    let group = this.groups.get(key);
    if (!group) this.groups.set(key, group = { kind, part, rows: [], codes: [], scales: [] });
    const i = group.rows.length, b = Math.floor(i / BLOCK);
    if (b === group.codes.length) { group.codes.push(new Int8Array(BLOCK * this.dims)); group.scales.push(new Float32Array(BLOCK)); }
    group.scales[b][i % BLOCK] = unpackInto(embedding, group.codes[b], (i % BLOCK) * this.dims);
    const row: Held = { id, kind: group.kind, item, space_id: space, at, live: !!live, group, i };
    group.rows.push(row);
    this.rows.set(id, row);
  }

  private drop(id: number) {
    const row = this.rows.get(id);
    if (!row) return;
    const { group: { rows, codes, scales }, i } = row, last = rows.pop()!, from = Math.floor(last.i / BLOCK), to = Math.floor(i / BLOCK), at = (last.i % BLOCK) * this.dims;
    if (last !== row) {
      codes[to].set(codes[from].subarray(at, at + this.dims), (i % BLOCK) * this.dims);
      scales[to][i % BLOCK] = scales[from][last.i % BLOCK];
      rows[i] = last;
      last.i = i;
    }
    if (rows.length <= (codes.length - 1) * BLOCK) { codes.pop(); scales.pop(); }
    this.rows.delete(id);
  }

  stats() {
    let blocks = 0;
    for (const g of this.groups.values()) blocks += g.codes.length;
    return { rows: this.rows.size, bytes: blocks * BLOCK * (this.dims + 4) };
  }
}
