/**
 * 外部系统接入（docs/v2/loops/team-tracking.md 第 2 节）：
 * - `item_provider_targets.scope`：`user:<id>` 是一个人自己的订阅，`space` 是整个空间的，后者写明用谁的登录读（`read_by`）；
 * - `external_item_links` 的唯一键从人改到空间：`home_space` 是这张单子归哪个空间，个人订阅记他的个人空间；
 * - `flow_objects` 按插件给的原样存流程（`workflow`）和事实（`facts`），记最后读到的时间和从什么时候起读不到。
 * 三张订阅表互相引用，唯一约束又要换，只能整张重建；原有的行和编号都不变。
 */
export const v302: readonly string[] = [
  `create table v302_targets as select * from item_provider_targets;
  create table v302_links as select * from external_item_links;
  create table v302_writes as select * from item_provider_writes;
  drop table item_provider_writes;
  drop table external_item_links;
  drop table item_provider_targets;
  create table item_provider_targets (
    id text primary key, provider text not null, target text not null,
    user_id text not null references users(id), space_id text not null references spaces(id),
    mode text not null, import_mode text not null, enabled integer not null default 1, cursor text, error text, subjects text not null default '{}',
    scope text not null, read_by text references users(id),
    unique(scope, space_id, provider, target)
  );
  create table external_item_links (
    item_id text primary key references items(id) on delete cascade,
    target_id text not null references item_provider_targets(id),
    provider text not null, home_space text not null, subjects text not null,
    direction text not null default 'pull', error text, revision text,
    external_key text not null, synced_at text not null, snapshot text not null, dismissed integer not null default 0,
    unique(provider, home_space, subjects, external_key)
  );
  create table item_provider_writes (
    id text primary key, item_id text not null unique references external_item_links(item_id) on delete cascade,
    status text not null, revision text not null, ask_id text, state text not null, error text
  );
  insert into item_provider_targets(id,provider,target,user_id,space_id,mode,import_mode,enabled,cursor,error,subjects,scope)
    select id,provider,target,user_id,space_id,mode,import_mode,enabled,cursor,error,subjects,'user:' || user_id from v302_targets;
  insert into external_item_links(item_id,target_id,provider,home_space,subjects,direction,error,revision,external_key,synced_at,snapshot,dismissed)
    select item_id,target_id,provider,case user_id when 'owner' then 'personal' else 'personal-' || user_id end,subjects,direction,error,revision,external_key,synced_at,snapshot,dismissed from v302_links;
  insert into item_provider_writes(id,item_id,status,revision,ask_id,state,error)
    select id,item_id,status,revision,ask_id,state,error from v302_writes;
  drop table v302_writes;
  drop table v302_links;
  drop table v302_targets;
  create index item_provider_targets_enabled on item_provider_targets(enabled);
  create index external_item_links_target on external_item_links(target_id,item_id);
  alter table flow_objects add column workflow text not null default '{}';
  alter table flow_objects add column facts text not null default '{}';
  alter table flow_objects add column read_at text;
  alter table flow_objects add column unreadable_at text;
  update flow_objects set read_at=case when error is null then checked_at else changed_at end;`,
];
