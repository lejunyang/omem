create table if not exists text_index_state (
  singleton integer primary key check(singleton=1),
  active text check(active in ('ts_rank','bm25','pg_textsearch')),
  building text check(building in ('ts_rank','bm25','pg_textsearch')),
  kind text not null check(kind in ('chunk','page','memory','requirement')),
  cursor text not null
);
