// DDL for an isolated trial only. Do not register it until outbound snapshots and inbound
// restore exclude both tables, including older peers that ship an entire database file.
export const PERSONAL_RULE_DRAFT_TRIAL_DDL = `
  create table personal_rule_storage_grants (
    personal_owner_id text primary key references users(id),
    allowed integer not null check (allowed in (0, 1))
  );
  create table personal_rule_drafts (
    personal_owner_id text not null references users(id),
    id text not null,
    name text not null,
    description text not null,
    revision integer not null check (revision > 0),
    primary key (personal_owner_id, id)
  );
`;
