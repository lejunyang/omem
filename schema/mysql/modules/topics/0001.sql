create table "topic_heads" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "personal_by" varchar(191) not null,
  "revision" longtext not null,
  "meaning" varchar(191) not null,
  "enabled" bigint not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_topic_heads_2" ("space_id","personal_by","meaning"),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "topic_revisions" (
  "id" varchar(191) not null,
  "topic_id" varchar(191) not null,
  "previous_id" longtext,
  "definition" longtext not null,
  "enabled" bigint not null,
  "stamp" longtext not null,
  "proposal_id" longtext not null,
  "actor_id" longtext not null,
  "recorded_at" varchar(40) not null,
  "rowid" bigint not null auto_increment unique,
  key "topic_revisions_by_topic" ("topic_id","recorded_at"),
  primary key ("id"),
  foreign key ("topic_id") references "topic_heads" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;
