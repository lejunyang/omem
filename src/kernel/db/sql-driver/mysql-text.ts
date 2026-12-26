export const mysqlTextTables = { chunk: "chunks_text", page: "pages_text", memory: "memories_text", requirement: "reqs_text" } as const;

export const mysqlTextDdl = [
  ...Object.values(mysqlTextTables).map(table => `create table ${table} (
    id ${table === mysqlTextTables.chunk ? "bigint" : "varchar(191)"} primary key,
    heading longtext not null, body longtext not null, fulltext(heading), fulltext(body)
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`),
  // 每个词只记出现过它的文档数。空词一行记这个种类的文档数和总词数。
  `create table text_df (
    kind varchar(16), term varchar(84), documents bigint not null, total_length bigint not null,
    primary key(kind,term)
  ) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin`,
];
