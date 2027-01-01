alter table "sources" add column "chat_cut" bigint not null default (0) after "visibility_at";
create index "sources_chat_cut" on "sources" ("chat_cut","kind","deleted_at","updated_at","id");
alter table "chunks" add column "at" longtext after "embedding";
