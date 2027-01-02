-- InnoDB 的索引包含全表，没有向量的行本来就按种类取，只添按原名找用的这一条。
create index "search_rows_name" on "search_rows" ("part"(8),"text"(191));
