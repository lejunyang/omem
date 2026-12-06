import type { Db } from "../core/db.ts";
import { bm25Ddl, bm25Tables } from "./postgres-bm25-schema.ts";
import { all, one, run, exec, withinTx } from "../core/db.ts";
import { levelSql } from "../sources/attention.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "./text-index.ts";

const definitions = {
  chunk: { main: "chunks", alias: "c", weight: 4 },
  page: { main: "pages", alias: "p", weight: 4 },
  memory: { main: "memories", alias: "m", weight: 2 },
  requirement: { main: "req_nodes", alias: "q", weight: 3 },
} as const;

/** Isolated BM25 experiment. No application/configuration path selects this backend. */
export class PostgresBm25TextIndex implements TextIndexBackend {
  readonly db: Db;
  readonly statistics: "maintained" | "computed";
  constructor(db: Db, statistics: "maintained" | "computed" = "maintained") { this.db = db; this.statistics = statistics; }
  create(kind: TextKind) { exec(this.db, bm25Ddl(kind)); }
  put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    const t = bm25Tables[kind];
    withinTx(this.db, () => {
      // Serialize the corpus counters with the postings, including standalone put/remove.
      all(this.db, `select singleton from ${t}_stats where singleton=1 for update`);
      for (const record of records) {
        this.erase(kind, record.id);
        const id = kind === "chunk" ? Number(record.id) : record.id;
        const frequencies = new Map<string, [number, number]>();
        [record.titleTerms, record.bodyTerms].forEach((field, column) => {
          for (const word of field) {
            const term = word.toLowerCase(), tf = frequencies.get(term) ?? [0, 0];
            tf[column]++; frequencies.set(term, tf);
          }
        });
        run(this.db, `insert into ${t}(id,space_id,title_length,body_length) values(?,?,?,?)`, id, record.spaceId, record.titleTerms.length, record.bodyTerms.length);
        if (frequencies.size) {
          const rows = [...frequencies].map(([term, tf]) => [term, id, ...tf]);
          // Bound protocol parameters and the number of cached INSERT shapes for long pages.
          for (let offset = 0; offset < rows.length; offset += 500) {
            const batch = rows.slice(offset, offset + 500);
            run(this.db, `insert into ${t}_terms(term,id,title_tf,body_tf) values ${batch.map(() => "(?,?,?,?)").join(",")}`, ...batch.flat());
          }
          run(this.db, `insert into ${t}_df(term,documents) select term,1 from ${t}_terms where id=?
            on conflict(term) do update set documents=${t}_df.documents+1`, id);
        }
        run(this.db, `update ${t}_stats set documents=documents+1,total_length=total_length+? where singleton=1`, record.titleTerms.length + record.bodyTerms.length);
      }
    });
  }
  private erase(kind: TextKind, key: string) {
    const t = bm25Tables[kind], id = kind === "chunk" ? Number(key) : key;
    const old = one<{ title_length: number; body_length: number }>(this.db, `select title_length,body_length from ${t} where id=?`, id);
    if (!old) return;
    run(this.db, `update ${t}_df set documents=documents-1 where term in (select term from ${t}_terms where id=?)`, id);
    run(this.db, `delete from ${t}_df where documents=0 and term in (select term from ${t}_terms where id=?)`, id);
    run(this.db, `delete from ${t}_terms where id=?`, id);
    run(this.db, `delete from ${t} where id=?`, id);
    run(this.db, `update ${t}_stats set documents=documents-1,total_length=total_length-? where singleton=1`, old.title_length + old.body_length);
  }
  remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    withinTx(this.db, () => {
      all(this.db, `select singleton from ${bm25Tables[kind]}_stats where singleton=1 for update`);
      for (const id of ids) this.erase(kind, id);
    });
  }
  /** A bounded owner read; mapped page/memory batches use existing index membership. */
  owners(kind: TextKind, after: string, limit: number, mapped: boolean): TextOwner[] {
    const d = definitions[kind];
    const mapping = mapped && (kind === "page" || kind === "memory") ? `join ${bm25Tables[kind]} r on r.id = ${d.alias}.id` : "";
    if (kind === "requirement") {
      const rows = all<{ id: string; space_id: string; body: string; acceptance: string; status: string; kind: string; path_title: string }>(this.db,
        `with recursive batch as (select * from req_nodes where id > ? order by id limit ?),
         ancestors(root,id,parent_id,title,depth) as (
           select id,id,parent_id,title,0 from batch union all
           select a.root,n.id,n.parent_id,n.title,a.depth+1 from ancestors a join req_nodes n on n.id=a.parent_id where a.depth < 20
         ) select b.id,b.space_id,b.body,b.acceptance,b.status,b.kind,a.title path_title
         from batch b join ancestors a on a.root=b.id order by b.id,a.depth desc`, after, limit);
      const owners = new Map<string, TextOwner>();
      for (const r of rows) {
        const owner = owners.get(r.id);
        if (owner) owner.title += ` / ${r.path_title}`;
        else owners.set(r.id, { id: r.id, spaceId: r.space_id, title: r.path_title, body: `${r.body}\n${r.acceptance}`, indexable: r.status === "active" && r.kind !== "test" });
      }
      return [...owners.values()];
    }
    if (kind === "chunk") return all<{ id: number; space_id: string; title: string; path: string; text: string; stitle: string; uri: string; deleted_at: string | null }>(this.db,
      "select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri,s.deleted_at from chunks c join sources s on s.id=c.source_id where c.id > ? order by c.id limit ?", Number(after), limit)
      .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.stitle} ${r.title} ${r.path} ${r.uri}`, body: r.text, indexable: !r.deleted_at }));
    if (kind === "page") return all<{ id: string; space_id: string; slug: string }>(this.db,
      `select p.id,p.space_id,p.slug from pages p ${mapping} where p.id > ? order by p.id limit ?`, after, limit)
      .map(r => ({ id: r.id, spaceId: r.space_id, slug: r.slug, title: "", body: "", indexable: true }));
    return all<{ id: string; space_id: string; subject: string; content: string; asks: string; tags: string }>(this.db,
      `select m.id,m.space_id,m.subject,m.content,m.asks,m.tags from memories m ${mapping} where m.id > ? order by m.id limit ?`, after, limit)
      .map(r => ({ id: r.id, spaceId: r.space_id, title: r.subject, body: r.content, asks: r.asks, tags: r.tags, indexable: true }));
  }
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] {
    if (!args.terms.length || args.spaces?.length === 0) return [];
    const d = definitions[kind], v = args.visibility ?? {}, a = d.alias;
    const params: (string | number)[] = [];
    let scope = "";
    if (args.spaces?.length) { scope = ` and ${a}.space_id in (${args.spaces.map(() => "?").join(",")})`; params.push(...args.spaces); }
    else if (v.excludeSpaces?.length) { scope = ` and ${a}.space_id not in (${v.excludeSpaces.map(() => "?").join(",")})`; params.push(...v.excludeSpaces); }
    let filter = "";
    let columns: string;
    let join: string;
    if (kind === "chunk") {
      columns = `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash`;
      join = "join chunks c on c.id = f.id join sources s on s.id = c.source_id";
      if (v.sourceKinds?.length) { filter += ` and s.kind in (${v.sourceKinds.map(() => "?").join(",")})`; params.push(...v.sourceKinds); }
      if (v.sourceIds) { filter += " and c.source_id in (select value from json_array_elements_text(cast(? as json)) as ids(value))"; params.push(JSON.stringify(v.sourceIds)); }
      filter += ` and s.deleted_at is null ${v.includeIgnored ? "" : `and coalesce(${levelSql()}, '') != 'ignore'`}`;
    } else {
      join = `join ${d.main} ${a} on ${a}.id = f.id`;
      columns = kind === "page" ? "p.id,p.space_id,p.slug,p.title,p.summary,p.body,p.asks" : kind === "memory" ? "m.id,m.space_id,m.kind,m.subject,m.content,m.status,m.asks" : "q.id,q.space_id,q.kind,q.title,q.body,q.acceptance";
      if (kind === "requirement") filter += " and q.status = 'active'";
      if (kind === "memory") {
        if (v.asOf) {
          filter += ` and (m.created_at <= ? and (m.status = 'active'
            or (m.status = 'superseded' and coalesce((select n.created_at from memories n where n.id = m.superseded_by), m.updated_at) > ?)
            or (m.status = 'retracted' and coalesce(m.valid_to, m.updated_at) > ?)))`;
          params.push(v.asOf, v.asOf, v.asOf);
        } else if (!v.includeHistory) filter += " and m.status = 'active'";
        if (v.ignoreRunId !== undefined) { filter += " and coalesce(m.run_id, '') != ?"; params.push(v.ignoreRunId); }
      }
      if (kind === "page" && v.asOf) { filter += " and p.updated_at <= ?"; params.push(v.asOf); }
      if (v.excludeIds) { filter += ` and ${a}.id not in (select value from json_array_elements_text(cast(? as json)) as ids(value))`; params.push(JSON.stringify(v.excludeIds)); }
    }
    const weights = args.weights ?? [d.weight, 1], t = bm25Tables[kind];
    const terms = [...new Set(args.terms.map(term => term.toLowerCase()))];
    const placeholders = terms.map(() => "?").join(",");
    // FTS5 combines weighted field frequencies, but normalizes by the unweighted total length.
    // Its Robertson IDF floors ubiquitous terms at 1e-6; k1=1.2 and b=0.75 are fixed.
    const corpus = this.statistics === "maintained"
      ? `select documents n,cast(total_length as double precision)/nullif(documents,0) avgdl from ${t}_stats where singleton=1`
      : `select count(*) n,cast(avg(title_length+body_length) as double precision) avgdl from ${t}`;
    const df = this.statistics === "maintained"
      ? `select term,documents df from ${t}_df where term in (${placeholders})`
      : `select term,count(*) df from ${t}_terms where term in (${placeholders}) group by term`;
    const rows = all<TextData[K] & { text_score: number }>(this.db,
      `with corpus as (${corpus}), frequencies as (${df}),
       matched as (select p.id, p.title_tf * cast(? as double precision) + p.body_tf * cast(? as double precision) tf,
         case when c.n > 2*d.df then ln((cast(c.n as double precision)-d.df+0.5)/(d.df+0.5)) else 0.000001 end idf,
         1.2*(0.25+0.75*(f.title_length+f.body_length)/nullif(c.avgdl,0)) norm
         from ${t}_terms p join frequencies d on d.term=p.term join ${t} f on f.id=p.id cross join corpus c),
       scores as (select id,cast(sum(idf*tf*2.2/(tf+norm)) as double precision) text_score from matched group by id)
       select ${columns},f.text_score from scores f ${join} where 1=1
       ${scope} ${filter} order by text_score desc,f.id asc limit ?`, ...terms, ...weights, ...params, args.limit);
    return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
  }
}
