alter table "spaces" add column "business_parent_id" varchar(191) after "parent_id";
create index "spaces_business_parent" on "spaces" ("business_parent_id");
alter table "spaces" add foreign key ("business_parent_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION;
