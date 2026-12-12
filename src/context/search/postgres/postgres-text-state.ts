import type { TextRanking } from "./postgres-text-ranking.ts";
import type { TextKind } from "../text-index.ts";
export const POSTGRES_TEXT_STATE_TABLE = "text_index_state";
export type PostgresTextState = { active: TextRanking | null; building: TextRanking | null; kind: TextKind; cursor: string };
/** Derived, device-local metadata: always rebuilt on a pulled database. */
export const postgresTextStateDdl = `create table if not exists text_index_state (
  singleton integer primary key check(singleton=1),
  active text check(active in ('ts_rank','bm25','pg_textsearch')),
  building text check(building in ('ts_rank','bm25','pg_textsearch')),
  kind text not null check(kind in ('chunk','page','memory','requirement')),
  cursor text not null
);
`;
