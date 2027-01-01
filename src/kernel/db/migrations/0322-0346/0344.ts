/**
 * 补算向量在一个空间里从最新的往回取（context/search/vectors/chunk-backlog.ts），PostgreSQL 的 chunks_unembedded 要带上编号。
 * SQLite 和 MySQL 的索引本来就以行号、主键结尾，这里不动：重建要扫整张 chunks，几百万段时会拖住启动。
 */
export const v344: readonly string[] = ["select 1;"];
