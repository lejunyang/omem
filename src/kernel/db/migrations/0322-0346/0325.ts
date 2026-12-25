/**
 * 每个人自己的规则（docs/v2/loops/own-rules.md）：`rules.user_id` 是这条规则属于谁，空的是大家共用的规则。
 * 以前的“我的运行提醒”记在 kv（`personal_run_rules:<人>`），一条条搬进规则表后删掉。原来只在应用里记一条通知、不推送，
 * 搬过来的动作写成 `quiet`，照旧。什么时候建的以前没记，写成他账号建立的时间。
 */
export const v325: readonly string[] = [
  `alter table rules add column user_id text;
  create index rules_by_user on rules(user_id, created_at);
  insert into rules(id, name, description, enabled, trigger, conditions, judge, judge_with, actions, created_by, created_at, updated_at, user_id)
    select json_extract(r.value, '$.id'), substr(json_extract(r.value, '$.name'), 1, 60),
      case json_extract(r.value, '$.event') when 'run.done' then '我的运行完成时提醒我' else '我的运行失败时提醒我' end,
      case when coalesce(json_extract(r.value, '$.enabled'), 0) = 0 then 0 else 1 end,
      '{"event":"omem","omemTypes":["' || json_extract(r.value, '$.event') || '"],"once":"event","waitMinutes":0,"unless":[]}',
      '{"field":"omem.kind","op":"in","value":' || coalesce(nullif(json_extract(r.value, '$.kinds'), '[]'), '["ask","agent","code"]') || '}',
      'code', 'decision', '[{"type":"notify","urgent":false,"quiet":true}]', 'user',
      u.created_at, u.created_at, u.id
    from users u join kv k on k.key = 'personal_run_rules:' || u.id, json_each(json_extract(k.value, '$.rules')) r;
  delete from kv where key like 'personal_run_rules:%';`,
];
