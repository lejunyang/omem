/**
 * 写出去之前查过的每一段文字（docs/v2/kernel/output-check.md 第 7 节，src/kernel/agent/answer/check/store.ts）。
 * `output` 是途径，`target` 是写到哪里；`text` 是第一次要写出去的，`revised` 是改后的；`preferred` 是本人选的哪版更好。
 */
export const v315: readonly string[] = [
  `create table output_checks (
    id text primary key, run_id text not null, at text not null, output text not null, target text not null,
    template text not null, audience text, mode text not null check(mode in ('note','revise')),
    text text not null, problems text not null, answers text not null,
    revised text, revised_problems text,
    outcome text not null check(outcome in ('passed','noted','returned','revised','original','dropped','held','lost')),
    ms integer not null, preferred text check(preferred in ('original','revised'))
  );
  create index output_checks_run on output_checks(run_id);
  create index output_checks_at on output_checks(at);`,
];
