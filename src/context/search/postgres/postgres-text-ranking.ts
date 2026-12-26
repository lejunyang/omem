import type { App } from "../../../core/app.ts";
import { getEmbedder } from "../vectors/embeddings.ts";
import { all, one, type Db } from "../../../core/db.ts";
import { PG_TEXTSEARCH_SLOW_QUERIES_RESOLVED } from "./postgres-pg-textsearch-index.ts";
export type TextRanking = "ts_rank" | "bm25" | "pg_textsearch";
export type TextRankingConfig = "auto" | TextRanking;
export type TextRankingFacts = {
  serverVersion: number;
  extensionUsable: boolean;
  slowQueriesResolved: boolean;
  vectorEnabled: boolean;
  configured: TextRankingConfig;
};
export type TextRankingSelection = { ranking: TextRanking; reason: string; fallback?: { requested: TextRanking; reason: string } };
/** No database or application access: every auto/manual combination is deterministic. */
export function selectTextRanking(facts: TextRankingFacts): TextRankingSelection {
  const extensionFailure = facts.serverVersion < 170000 ? "pg_textsearch 需要 PostgreSQL 17 或更新版本"
    : !facts.extensionUsable ? "pg_textsearch 未就绪：需要预加载，并已安装或具备安装条件" : undefined;
  const auto = (): TextRankingSelection => {
    if (!extensionFailure && facts.slowQueriesResolved) return { ranking: "pg_textsearch", reason: "PG 17+ 的 pg_textsearch 可用，慢查询已处理" };
    const why = extensionFailure ?? "当前扩展的慢查询仍未解决，auto 暂不选它";
    return facts.vectorEnabled ? { ranking: "ts_rank", reason: `${why}；向量可用，采用容量和写入成本较低的 ts_rank(0)` }
      : { ranking: "bm25", reason: `${why}；向量不可用，采用纯 SQL BM25 保持全文质量` };
  };
  if (facts.configured === "auto") return auto();
  if (facts.configured === "pg_textsearch" && extensionFailure) return { ...auto(), fallback: { requested: "pg_textsearch", reason: extensionFailure } };
  return { ranking: facts.configured, reason: `配置指定 ${facts.configured}${facts.configured === "pg_textsearch" && !facts.slowQueriesResolved ? "；慢查询仍有风险，手动选择保留" : ""}` };
}
export type PostgresTextCapabilities = { serverVersion: number; extensionInstalled: boolean; extensionUsable: boolean; extensionVersion: string | null; preloaded: boolean };
/** Bounded catalog reads; --check never installs an extension or modifies server settings. */
export async function postgresTextCapabilities(db: Db): Promise<PostgresTextCapabilities> {
  const server = (await one<{ version: string; preloaded: number }>(db,
    "select current_setting('server_version_num') version,exists(select 1 from pg_settings where name='pg_textsearch.default_limit') preloaded"))!;
  const rows = await all<{ version: string; installed: number; can_create: number }>(db, `select a.version,
    exists(select 1 from pg_extension e where e.extname=a.name) installed,
    (select rolsuper from pg_roles where rolname=current_user) or
    ((not a.superuser or a.trusted) and has_database_privilege(current_database(),'CREATE') and has_schema_privilege('public','CREATE')) can_create
    from pg_available_extension_versions a join pg_available_extensions d on d.name=a.name and d.default_version=a.version
    where a.name='pg_textsearch' limit 1`);
  const installed = await one<{ version: string; usable: number }>(db, `select e.extversion version,
    has_schema_privilege(n.oid,'USAGE') and n.nspname=any(current_schemas(false))
    and to_regprocedure(format('%I.to_bm25query(text,text)',n.nspname)) is not null usable
    from pg_extension e join pg_namespace n on n.oid=e.extnamespace where e.extname='pg_textsearch' limit 1`);
  const preloaded = !!server.preloaded;
  return { serverVersion: Number(server.version), extensionInstalled: !!installed,
    extensionUsable: preloaded && (installed ? !!installed.usable : !!rows[0]?.can_create),
    extensionVersion: installed?.version ?? rows[0]?.version ?? null, preloaded };
}
export function choosePostgresTextRanking(capabilities: PostgresTextCapabilities, vectorEnabled: boolean, configured: TextRankingConfig = "auto") {
  return selectTextRanking({ ...capabilities, vectorEnabled, configured, slowQueriesResolved: PG_TEXTSEARCH_SLOW_QUERIES_RESOLVED });
}

/** Probe vectors only when their availability can change the selected ranking. */
export async function resolvePostgresTextRanking(app: App, capabilities: PostgresTextCapabilities) {
  const configured = app.config.database.postgres?.textRanking ?? "auto";
  const withoutVectors = choosePostgresTextRanking(capabilities, false, configured);
  const withVectors = choosePostgresTextRanking(capabilities, true, configured);
  if (withoutVectors.ranking === withVectors.ranking) return withoutVectors;
  return await getEmbedder(app) ? withVectors : withoutVectors;
}
