alter table "items" add column "due_revision" longtext after "tier_at";
alter table "item_changes" add column "due_guard" longtext after "added";
