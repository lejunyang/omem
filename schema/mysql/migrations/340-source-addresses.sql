create table "source_addresses" (
  "address_key" varchar(191) not null,
  "space_id" varchar(191) not null,
  "source_ref" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  key "source_addresses_by_space" ("space_id","source_ref"),
  primary key ("address_key"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;
create index "sources_address_title" on "sources" ("space_id","kind","title"(191));
