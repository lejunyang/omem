alter table "item_changes"
  add column "commitment" longtext after "due_guard",
  add column "commitment_check" varchar(191) after "commitment",
  add key "item_changes_recheck" ("commitment_check","item_id");
