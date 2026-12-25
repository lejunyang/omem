/**
 * 按脚本的输出唤醒时，每次检查查到了什么（docs/v2/loops/script-wake.md，src/loops/supervise/script-checks.ts）：按人、脚本、参数（`args` 是
 * 键排过序的 JSON）和脚本的保存版本归成一组，换个条件时拿它试算。`run_id` 是哪一个唤醒查的，`judged` 是当时按它的条件判成什么，
 * `every_ms` 是当时的间隔；没跑成的（`ok` 为 0）`output` 放原因。每组留最近 500 条，最久 90 天。只在本机，不随拉取走。
 */
export const v324: readonly string[] = [
  `create table script_checks (
    id integer primary key, user_id text not null, script text not null, args text not null, version text not null,
    at text not null, every_ms integer not null, run_id text not null, judged text not null, ok integer not null, output text not null
  );
  create index script_checks_series on script_checks(user_id, script, args, version, at);
  create index script_checks_run on script_checks(run_id, at);`,
];
