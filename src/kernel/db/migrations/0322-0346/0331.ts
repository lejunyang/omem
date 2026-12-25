/**
 * `search_candidates`：一次检索是从哪些里挑的（docs/v2/context/recall.md）。每行一次：候选按给出的先后排，各在哪几路排第几、
 * 合起来多少分、重排多少分；这一轮结束时在 `used` 里记哪些被引用、打开过，没结束的是空的。只有编号和数字，没有正文，
 * 用来学怎么排（scripts/learn-ranking.ts）。和检索记录一样保留三个月，只属于本机。
 */
export const v331: readonly string[] = [
  `create table search_candidates (
    id integer primary key, run_id text not null, at text not null, kind text not null, shown integer not null, list text not null, used text
  );
  create index search_candidates_at on search_candidates(at);
  create index search_candidates_run on search_candidates(run_id);`,
];
