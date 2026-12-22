-- SQLite 迁移第 302 版的 PostgreSQL 升级脚本，在 node scripts/sql-pg-migration.ts 302 的结果上手写：
-- SQLite 换唯一约束要整张重建，这里直接改列、去掉旧约束。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 302。

-- 订阅可以归一个空间，写明用谁的登录读
alter table "item_provider_targets" add column "scope" text;
alter table "item_provider_targets" add column "read_by" text;
update item_provider_targets set scope='user:' || user_id;
alter table "item_provider_targets" alter column "scope" set not null;
alter table "item_provider_targets" drop constraint "item_provider_targets_user_id_space_id_provider_target_key";
alter table "item_provider_targets" add unique ("scope","space_id","provider","target");
alter table "item_provider_targets" add foreign key ("read_by") references "users" ("id") on update NO ACTION on delete NO ACTION;

-- 单子的唯一键从人改到空间：改名后唯一约束跟着列走
alter table "external_item_links" rename column "user_id" to "home_space";
update external_item_links set home_space=case home_space when 'owner' then 'personal' else 'personal-' || home_space end;

-- 对象的流程、事实和读到的时间
alter table "flow_objects" add column "workflow" jsonb not null default '{}';
alter table "flow_objects" add column "facts" jsonb not null default '{}';
alter table "flow_objects" add column "read_at" text;
alter table "flow_objects" add column "unreadable_at" text;
update flow_objects set read_at=case when error is null then checked_at else changed_at end;
