/**
 * 一批材料、标注或记忆交给 Agent 看时，逐条记它的结果（src/context/shared/batch-results.ts）：每条一行，只留最近一次。
 * `version` 是那次给它看的内容，`misses` 是连着几批没轮到，`skipped` 是没交给它看的原因。只在本机，不随拉取走。
 */
export const v320: readonly string[] = [
  `create table batch_results (
    task text not null, target text not null, space_id text not null, version text not null default '',
    result text not null, skipped text not null default '', misses integer not null default 0, run_id text, at text not null,
    primary key(task, target)
  );
  create index batch_results_run on batch_results(run_id);
  create index batch_results_version on batch_results(task, version);`,
];
