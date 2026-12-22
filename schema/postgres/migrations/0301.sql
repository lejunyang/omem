-- 由 node scripts/sql-pg-migration.ts 301 生成：SQLite 迁移第 301 版的 PostgreSQL 升级脚本。
-- omem setup database --migrate 在一个事务里执行它，并把结构版本记为 301。

-- 数据
update lark_messages set sender_kind='user' where sender_kind='owner'
    and sender_id in (select external_id from identities where channel='lark' and user_id<>'owner'
      union select p.cli_open_id from lark_people p join identities i on i.external_id=p.bot_open_id where i.channel='lark' and i.user_id<>'owner' and p.cli_open_id is not null
      union select p.bot_open_id from lark_people p join identities i on i.external_id=p.cli_open_id where i.channel='lark' and i.user_id<>'owner' and p.bot_open_id is not null)
    and sender_id not in (select external_id from identities where channel='lark' and user_id='owner');
