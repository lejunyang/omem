/**
 * 自动带进提示的内容后来用上没有（src/kernel/base/diagnostics/injection-uses.ts）：一次运行、一种注入一行。`refs` 是带的每一条和它用上没有，
 * `carried`、`used` 是其中有结论的条数和用上的条数，`done` 是运行跑完了、可以计入。满 30 天的按天合成一行，`run_id` 为空、`refs` 不留。只在本机，不随拉取走。
 */
export const v319: readonly string[] = [
  `create table injection_uses (
    run_id text not null, injection text not null, day text not null, refs text not null,
    carried integer not null, used integer not null, done integer not null, primary key(run_id, injection, day)
  );
  create index injection_uses_day on injection_uses(day);`,
];
