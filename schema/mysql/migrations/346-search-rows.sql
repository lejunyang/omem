create table "search_rows" (
  "id" bigint not null auto_increment,
  "kind" varchar(191) not null,
  "item" varchar(191) not null,
  "part" longtext not null,
  "space_id" varchar(191) not null,
  "section" longtext not null default (''),
  "live" bigint not null default (1),
  "at" longtext not null,
  "version" longtext not null,
  "title" longtext not null default (''),
  "also" longtext not null default (''),
  "text" longtext not null,
  "place" longtext,
  "embedding" longblob,
  primary key ("id"),
  key "search_rows_embedded" ((embedding is not null),"space_id"),
  key "search_rows_pending" ((embedding is null),"kind","id"),
  key "search_rows_space" ("space_id","kind"),
  key "search_rows_item" ("kind","item")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

-- 搬完还没记下来就断了，接着升级时这两条会再执行一遍，不能搬成两份。
insert into "search_rows" ("kind","item","part","space_id","at","version","text","embedding")
select case "target_type" when 'page' then 'pages' else 'memory' end,"target_id",'ask',"space_id",'','',"ask","embedding"
from "ask_vectors" where "embedding" is not null and not exists (select 1 from "search_rows") order by "id";

insert into "search_rows" ("kind","item","part","space_id","at","version","title","text","embedding")
select 'memory',"id",'body',"space_id","created_at",'',"subject","content","embedding"
from "memories" where "embedding" is not null and not exists (select 1 from "search_rows" where "part" = 'body') order by "rowid";

create table "rows_text" (
  "id" bigint primary key,
  "heading" longtext not null, "body" longtext not null, fulltext("heading"), fulltext("body")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

drop trigger if exists "asks_memories_delete";

drop trigger if exists "asks_memories_insert";

drop trigger if exists "asks_memories_update";

drop trigger if exists "asks_pages_delete";

drop trigger if exists "asks_pages_insert";

drop trigger if exists "asks_pages_update";

drop table if exists "ask_vectors","page_vectors","page_rowids","memory_rowids","req_rowids","pages_text","memories_text","reqs_text";

delete from "text_df" where "kind" in ('page','memory','requirement');

alter table "memories" drop index "memories_embedded",drop index "memories_unembedded",drop column "embedding";
