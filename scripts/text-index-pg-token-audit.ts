/** Public-subset token/position audit. Owns its cluster; never reads a service DB. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { findPostgres, withPostgres } from "./sql-pg-check.ts";
import { terms, queryTerms } from "../src/context/search/tokenize.ts";
import { postgresOrQuery } from "../src/context/search/postgres/postgres-text-index.ts";

export function sample<T>(rows: T[], count: number, seed = 7): T[] {
  const copy = [...rows]; let state = seed;
  for (let i = copy.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor(state / 2 ** 32 * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}
export function queryLexemes(query: string): string[] {
  return [...query.matchAll(/'((?:''|\\.|[^'])*)'/g)].map(m => m[1].replace(/''/g, "'").replace(/\\(.)/g, "$1"));
}
type Row = { id: string; text: string };
type Lexeme = { lexeme: string; positions: number[] };
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
/** The libc UTF-8 locale to compare against C: glibc/musl call it C.UTF-8; Windows has no such name, en-US classifies characters the same way. */
export const UTF8_LOCALE = process.platform === "win32" ? "en-US" : "C.UTF-8";
export async function audit(corpus: Row[], queries: Row[]) {
  const documents = sample(corpus, 200), questions = sample(queries, 100);
  const input = [...documents.map(d => ({ id: d.id, kind: "document", terms: terms(d.text) })), ...questions.map(q => ({ id: q.id, kind: "query", terms: queryTerms(q.text) }))];
  const unique = [...new Set(input.flatMap(r => r.terms))];
  return withPostgres(findPostgres()!, async pg => {
    const locales = ["environment", "C", UTF8_LOCALE];
    const results = [];
    for (const [i, locale] of locales.entries()) {
      const lc = locale === "environment" ? process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "C" : locale;
      const database = `token_audit_${i}`;
      await pg.psql(`create database ${database} template template0 encoding 'UTF8' lc_ctype ${literal(lc)} lc_collate ${literal(lc)};`, true);
      const run = async (sql: string) => (await pg.psql(`\\connect ${database}\n${sql}`, true)).stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      const [settings] = await run("select json_build_object('lc_ctype',datctype,'lc_collate',datcollate,'encoding',current_setting('server_encoding'),'version',current_setting('server_version')) from pg_database where datname=current_database();");
      const tokens = await run(`select json_build_object('term',t,'vector',coalesce((select json_agg(u.lexeme) from unnest(to_tsvector('simple',t)) u),'[]'::json),'query',to_tsquery('simple',q)::text) from json_to_recordset(${literal(JSON.stringify(unique.map(t => ({ t, q: postgresOrQuery([t]) }))))}) as x(t text,q text);`);
      const byTerm = new Map<string, { vector: string[]; query: string[] }>(tokens.map(r => [r.term, { vector: r.vector, query: queryLexemes(r.query) }]));
      const vectors = await run(`select json_build_object('id',id,'kind',kind,'vector',coalesce((select json_agg(json_build_object('lexeme',u.lexeme,'positions',u.positions)) from unnest(to_tsvector('simple',text)) u),'[]'::json),'query',case when kind='query' then to_tsquery('simple',q)::text else null end) from json_to_recordset(${literal(JSON.stringify(input.map(r => ({ id:r.id,kind:r.kind,text:r.terms.join(" "),q:postgresOrQuery(r.terms) }))))}) as x(id text,kind text,text text,q text);`);
      const vectorById = new Map(vectors.map(r=>[`${r.kind}:${r.id}`,r]));
      const cases = new Map<string, number>();
      const perRecord = input.map(r => {
        const vector = vectorById.get(`${r.kind}:${r.id}`)!;
        const actual = vector.vector as Lexeme[], actualMap = new Map(actual.map(v => [v.lexeme,v.positions]));
        const expected = new Map<string, number[]>();
        r.terms.forEach((t,p) => expected.set(t,[...(expected.get(t) ?? []),p+1]));
        let lost = 0, split = 0, rewritten = 0, extra = 0, positionDifferences = 0, queryLost = 0, querySplit = 0;
        const differences = [];
        for (const [term,positions] of expected) {
          const parsed = byTerm.get(term)!;
          const changed = parsed.vector.length !== 1 || parsed.vector[0] !== term;
          if (!parsed.vector.length) lost += positions.length;
          else if (parsed.vector.length > 1) split += positions.length;
          else if (changed) rewritten += positions.length;
          if (changed) { const key = `${term} → ${parsed.vector.join(" + ") || "∅"}`; cases.set(key,(cases.get(key) ?? 0)+positions.length); differences.push({term,positions,parsed}); }
          if (JSON.stringify(actualMap.get(term) ?? []) !== JSON.stringify(positions)) positionDifferences++;
          if (r.kind === "query") {
            if (!parsed.query.length) queryLost++;
            else if (parsed.query.length !== 1 || parsed.query[0] !== term) querySplit++;
          }
        }
        for (const v of actual) if (!expected.has(v.lexeme)) extra += v.positions.length;
        return { id:r.id,kind:r.kind,tokens:r.terms.length,lost,split,rewritten,extra,positionDifferences,queryLost,querySplit,differences,vector:actual,query:vector.query };
      });
      const totals = (kind: string) => perRecord.filter(r => r.kind===kind).reduce((sum,r) => ({ records:sum.records+1,tokens:sum.tokens+r.tokens,lost:sum.lost+r.lost,split:sum.split+r.split,rewritten:sum.rewritten+r.rewritten,extra:sum.extra+r.extra,positionDifferences:sum.positionDifferences+r.positionDifferences,queryLost:sum.queryLost+r.queryLost,querySplit:sum.querySplit+r.querySplit }),{records:0,tokens:0,lost:0,split:0,rewritten:0,extra:0,positionDifferences:0,queryLost:0,querySplit:0});
      results.push({locale,settings,documents:totals("document"),queries:totals("query"),top20:[...cases].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0])).slice(0,20),perRecord});
      console.error(`token audit ${locale} complete`);
    }
    return {seed:7,random:"LCG Fisher-Yates",results,needsDirect:results.some(r=>r.documents.lost+r.documents.split+r.documents.rewritten+r.queries.queryLost+r.queries.querySplit>0)};
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [corpusPath,queriesPath,output=".scratch/pg-rank/tokens.json"] = process.argv.slice(2);
  const read = (p: string) => readFileSync(p,"utf8").split("\n").filter(Boolean).map(line=>JSON.parse(line));
  const result = await audit(read(corpusPath),read(queriesPath));
  writeFileSync(output,JSON.stringify({...result,corpusSha256:createHash("sha256").update(readFileSync(corpusPath)).digest("hex"),querySha256:createHash("sha256").update(readFileSync(queriesPath)).digest("hex")},null,2));
  console.log(JSON.stringify({...result,results:result.results.map(({perRecord,...r})=>r)},null,2));
}
