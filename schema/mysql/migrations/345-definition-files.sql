create table "definition_files" (
  "source_id" varchar(191) not null,
  "space_id" longtext not null,
  "uri" longtext not null,
  "file_hash" longtext not null,
  "index_hash" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("source_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

insert into "definition_files" ("source_id","space_id","uri","file_hash","index_hash","updated_at")
select s."id",json_unquote(json_extract(k."value",'$.space')),json_unquote(json_extract(k."value",'$.uri')),
  json_unquote(json_extract(k."value",'$.hash')),json_unquote(json_extract(k."value",'$.index')),s."updated_at"
from "kv" k join "sources" s on s."id" = substr(k."key",17) where k."key" like 'wiki-definition/%';

delete from "kv" where "key" like 'wiki-definition/%';
