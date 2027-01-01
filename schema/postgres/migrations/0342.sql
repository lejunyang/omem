-- 由 node scripts/sql-pg-migration.ts 342 生成，删表部分手写（新库里没有这几张表，比对不出来）：SQLite 迁移第 342 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 342。

-- 结构
drop table if exists "topic_checks";
drop table if exists "topic_watches";
drop table if exists "topic_facts";
drop table if exists "topic_subjects";
drop table if exists "topic_revisions";
drop table if exists "topic_heads";

-- 数据。早先建的库可能还没有模块版本表，升级程序在核心脚本之后才补建。
do $$ begin
  if to_regclass('omem_module_versions') is not null then
    delete from omem_module_versions where module = 'topics';
  end if;
end $$;
delete from schedules where kind = 'topic-checks';
