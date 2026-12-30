/** 工作文件的首次产出、最近一次写入与可选的分批清单。文件的正文和修订仍由材料维护。 */
export const v337: readonly string[] = [
  `create table work_products(
    source_id text primary key references sources(id) on delete cascade,
    source_hash text not null,
    writes integer not null,
    first_run text,
    first_at text,
    last_run text,
    last_at text not null,
    manifest text
  );
  create index work_products_first on work_products(first_run,first_at);
  create index work_products_last on work_products(last_run,last_at);`,
];
