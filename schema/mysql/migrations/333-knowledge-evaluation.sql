create table "eval_expectations" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "case_id" varchar(191) not null,
  "edition" bigint not null,
  "parent_id" longtext,
  "state" longtext not null,
  "run_id" longtext not null,
  "family" longtext not null,
  "body" longtext not null,
  "evidence" longtext not null,
  "spaces" longtext not null,
  "note" longtext not null,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "eval_expectations_user" ("user_id","case_id","edition"),
  unique key "sqlite_autoindex_eval_expectations_2" ("case_id","edition"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_cohorts" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "name" longtext not null,
  "edition" bigint not null,
  "purpose" longtext not null,
  "revisions" longtext not null,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_eval_cohorts_2" ("user_id",(cast(unhex(sha2("name",256)) as binary(32))),"edition"),
  key "sqlite_autoindex_eval_cohorts_2_prefix" ("user_id","name"(191),"edition"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_retrieval_reports" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "cohort_id" varchar(191),
  "settings" longtext not null,
  "outcomes" longtext not null,
  "created_at" varchar(40) not null,
  "rowid" bigint not null auto_increment unique,
  key "eval_reports_user" ("user_id","cohort_id","created_at"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;
