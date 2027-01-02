import { all, mysqlRead, mysqlRows, withinTx, type Db } from "../../../core/db.ts";
import { native } from "../../../kernel/db/sql-dialect/mysql/json.ts";
import { mysqlTextTables } from "../../../kernel/db/sql-driver/mysql-text.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextIndexBackend } from "../text-index.ts";
import { textEmpty, textMatches, textOwners, textRead } from "../sql/text-read.ts";

const IDS = `select v from ${native.json_table}(?, '$[*]' columns(v varchar(191) path '$')) ids`;
const ID_SET = `(${IDS})`;

// MySQL 每展开一行都重新解析整串 JSON。先筛选检索记录，每种相同的列表只展开一次。
// results 存对象列表，opened、cited 存字符串列表。引用由前缀和至多 191 字符的 id 组成。
export function mysqlSearchRefs(column: "results" | "opened" | "cited", where: string) {
  const path = column === "results" ? "$.ref" : "$";
  return `select distinct h.value ref from (select distinct l.${column} from search_log l where ${where}) l,
    ${native.json_table}(l.${column},'$[*]' columns(value varchar(255) collate utf8mb4_0900_bin path '${path}')) h`;
}

// MySQL 自带的排序不准，先按它取这么多条，再用 BM25 重排。
const CANDIDATES = 200;
// 同一段聊天分词后可能超过 MySQL 默认的 64 MiB 报文上限。按词串的 UTF-8 字节数拆批。
const BATCH_BYTES = 8 * 1024 * 1024;
type Fields = { heading: string; body: string };
type Frequency = { term: string; documents: number; total_length: number };

// 下划线也是转义字符，连同标点一起编码。两侧截取的是同一串 InnoDB 词字符。
function token(word: string) {
  return "zz" + word.toLowerCase().replace(/[^a-z0-9一-鿿]/gu, c => "_" + c.codePointAt(0)!.toString(16) + "_").slice(0, 82);
}

function score(row: Fields, weights: number[], idf: Map<string, number>, avg: number) {
  const tf = new Map<string, number>();
  let length = 0;
  for (const [i, field] of [row.heading, row.body].entries()) {
    if (!field) continue;
    const terms = field.split(" ");
    length += terms.length;
    for (const term of terms) if (idf.has(term)) tf.set(term, (tf.get(term) ?? 0) + weights[i]);
  }
  const norm = 1.2 * (0.25 + 0.75 * length / avg);
  let sum = 0;
  for (const [term, f] of tf) sum += idf.get(term)! * f * 2.2 / (f + norm);
  return sum;
}

export class MysqlTextIndex implements TextIndexBackend {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }
  create() { /* --init 建表，运行中执行 DDL 会提交调用方的事务。 */ }
  owners(kind: TextKind, after: string, limit: number) { return textOwners(this.db, kind, after, limit); }
  async put(kind: TextKind, records: TextRecord[]) {
    const rows = new Map(records.map(r => [r.id, { heading: r.titleTerms.map(token).join(" "), body: r.bodyTerms.map(token).join(" ") }]));
    await this.replace(kind, [...rows.keys()], rows);
  }
  async remove(kind: TextKind, ids: string[]) {
    await this.replace(kind, ids, new Map());
  }

  // 只保存每个词的文档数。覆盖、删除先扣掉旧文档，一批的净变化随索引一起提交。
  private async replace(kind: TextKind, ids: string[], rows: Map<string, Fields>) {
    if (!ids.length) return;
    const table = mysqlTextTables[kind];
    await withinTx(this.db, async () => {
      for (let start = 0; start < ids.length;) {
        const batch: string[] = [];
        let bytes = 0;
        while (start < ids.length && batch.length < 500) {
          const id = ids[start];
          if (rows.size) {
            const row = rows.get(id)!;
            bytes += Buffer.byteLength(row.heading) + Buffer.byteLength(row.body);
            if (batch.length && bytes > BATCH_BYTES) break;
          }
          batch.push(id);
          start++;
        }
        const keys = batch.map(Number);
        const where = `id in (${keys.map(() => "?").join(",")})`;
        const delta = new Map<string, number>();
        let length = 0;
        const add = (row: Fields, sign: number) => {
          const words = [row.heading, row.body].filter(Boolean).join(" ").split(" ").filter(Boolean);
          length += sign * words.length;
          for (const t of new Set(words)) delta.set(t, (delta.get(t) ?? 0) + sign);
        };
        const old = await mysqlRows<Fields>(this.db, `select heading,body from ${table} where ${where}`, keys);
        for (const row of old) add(row, -1);
        if (old.length) await mysqlRows(this.db, `delete from ${table} where ${where}`, keys);
        if (rows.size) {
          const values = batch.flatMap((id, i) => {
            const row = rows.get(id)!;
            add(row, 1);
            return [keys[i], row.heading, row.body];
          });
          await mysqlRows(this.db, `insert into ${table}(id,heading,body) values ${batch.map(() => "(?,?,?)").join(",")}`, values);
        }
        const count = (rows.size ? batch.length : 0) - old.length;
        if (count || length) await mysqlRows(this.db, `insert into text_df values (?,'',?,?) as v
          on duplicate key update documents=text_df.documents+v.documents,total_length=text_df.total_length+v.total_length`, [kind, count, length]);
        const changes = [...delta].filter(([, n]) => n);
        for (let i = 0; i < changes.length; i += 10000) {
          const part = changes.slice(i, i + 10000);
          await mysqlRows(this.db, `insert into text_df values ${part.map(() => "(?,?,?,0)").join(",")} as v
            on duplicate key update documents=text_df.documents+v.documents`, part.flatMap(([t, n]) => [kind, t, n]));
          const removed = part.filter(([, n]) => n < 0).map(([t]) => t);
          if (removed.length) await mysqlRows(this.db, `delete from text_df where kind=? and documents=0 and term in ${ID_SET}`, [kind, JSON.stringify(removed)]);
        }
      }
    });
  }

  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    if (textEmpty(kind, args, ID_SET)) return [];
    const among = args.visibility?.among;
    if (among) {
      // 下面的语句不经翻译，限定条目的这一句是按 SQLite 写的：先查出编号，当一份列表带进去。
      const ids = (await all<{ id: string }>(this.db, among.sql, ...among.params)).map(r => r.id);
      args = { ...args, visibility: { ...args.visibility, among: { sql: IDS, params: [JSON.stringify(ids)] } } };
    }
    const { columns, filter, params, weights } = textRead(kind, args, ID_SET);
    const join = kind === "chunk" ? "join chunks c on c.id=f.id join sources s on s.id=c.source_id" : "join search_rows r on r.id=f.id";
    const table = mysqlTextTables[kind], words = [...new Set(args.terms.map(token))], q = words.join(" ");
    // 两路各走单列 FULLTEXT。先过滤再截取，只有候选需要读回原文和词串。
    // 删除最后一条又回滚、表里刚有第一条时，InnoDB 记的行数是 0，相关度算成无穷大，拿来乘或相加会报 1690：先封顶。
    const field = (name: string) => {
      const match = `match(${name}) against (? in boolean mode)`;
      return `select id, ? weight, least(${match}, 1e6) points from ${table} where ${match}`;
    };
    const rows = await mysqlRead<TextData[K] & { ft_title: string; ft_body: string }>(this.db,
      `select ${columns},d.heading ft_title,d.body ft_body from (
         select f.id,sum(f.points*f.weight) points from (${field("heading")} union all ${field("body")}) f
         ${join} where 1=1 ${filter} group by f.id order by points desc,f.id limit ${Math.max(CANDIDATES, args.limit)}
       ) f join ${table} d on d.id=f.id ${join} order by f.id`,
      [weights[0], q, q, weights[1], q, q, ...params]);
    if (!rows.length) return [];
    const stats = await mysqlRead<Frequency>(this.db,
      `select term,documents,total_length from text_df where kind=? and term in ('',${words.map(() => "?").join(",")})`, [kind, ...words]);
    const { documents: n, total_length } = stats.find(r => !r.term)!;
    const idf = new Map(stats.map(({ term, documents: df }) => [term, n > 2 * df ? Math.log((n - df + 0.5) / (df + 0.5)) : 1e-6]));
    const ranked = rows.map(({ ft_title, ft_body, ...data }) => ({
      ...data as unknown as TextData[K], text_score: score({ heading: ft_title, body: ft_body }, weights, idf, total_length / n),
    }));
    return textMatches<K>(ranked.sort((a, b) => b.text_score - a.text_score).slice(0, args.limit));
  }
}
