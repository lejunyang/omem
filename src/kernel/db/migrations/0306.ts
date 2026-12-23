/**
 * 每个人自己的采集设置（docs/v2/context/capture-privacy.md 第 2、3 节，实现在 src/kernel/identity/capture/rules.ts）：
 * - `capture_settings`：一行一个具体的会话、文档、知识库页面、文件夹或知识库；`collect`、`scope` 为空就是没单独设。
 *   原来分在两处的搬进来：本人对单个会话的采集方式（`chat_settings` 的 lark-capture）和每个人排除的文档（`users.settings.larkDocs.exclude`）；
 * - `capture_rules`：按 `ord` 从小到大看，每个旋钮各取第一条填了它的；删掉的留一行，别的设备才知道删了；
 * - `material_decisions`：哪个会话、哪条消息因为什么没收，不记内容，留 90 天。
 */
export const v306: readonly string[] = [
  `create table capture_settings (
    user_id text not null references users(id), channel text not null, target_kind text not null, target text not null,
    name text not null default '', url text not null default '', collect text, scope text,
    updated_at text not null, updated_by text not null,
    primary key(user_id, channel, target_kind, target)
  );
  create table capture_rules (
    id text primary key, user_id text not null references users(id), ord integer not null, name text not null,
    conditions text not null, collect text, scope text, enabled integer not null default 1, deleted_at text,
    updated_at text not null, updated_by text not null
  );
  create index capture_rules_user on capture_rules(user_id, ord);
  create table material_decisions (
    user_id text not null, channel text not null, target_kind text not null, target text not null, message_id text not null default '',
    name text not null default '', result text not null, decided_by text not null, rule_id text, at text not null,
    primary key(user_id, channel, target_kind, target, message_id)
  );
  create index material_decisions_at on material_decisions(at);
  create index material_decisions_user on material_decisions(user_id, at);
  insert into capture_settings(user_id,channel,target_kind,target,collect,updated_at,updated_by)
    select 'owner','lark','chat',chat_id,json_extract(settings,'$.policy'),sync_updated_at,'owner' from chat_settings
    where channel='lark-capture' and json_extract(settings,'$.policy') is not null;
  delete from chat_settings where channel='lark-capture';
  insert into capture_settings(user_id,channel,target_kind,target,name,url,collect,updated_at,updated_by)
    select u.id,'lark',json_extract(r.value,'$.kind'),json_extract(r.value,'$.token'),coalesce(json_extract(r.value,'$.title'),''),coalesce(json_extract(r.value,'$.url'),''),
      'skip',u.created_at,u.id from users u, json_each(u.settings,'$.larkDocs.exclude') r
    where json_extract(r.value,'$.kind') is not null and json_extract(r.value,'$.token') is not null on conflict do nothing;
  update users set settings=json_remove(settings,'$.larkDocs.exclude') where json_extract(settings,'$.larkDocs.exclude') is not null;`,
];
