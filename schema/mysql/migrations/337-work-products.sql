create table "work_products" (
  "source_id" varchar(191) not null,
  "source_hash" longtext not null,
  "writes" bigint not null,
  "first_run" varchar(191),
  "first_at" varchar(40),
  "last_run" varchar(191),
  "last_at" varchar(40) not null,
  "manifest" longtext,
  "rowid" bigint not null auto_increment unique,
  key "work_products_last" ("last_run","last_at"),
  key "work_products_first" ("first_run","first_at"),
  primary key ("source_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;
