/**
 * Material share entries (docs/v2/restructure/proposals.md §2.5): a row lets one target space read one
 * original in place. The original keeps its single row in sources; an entry stores no text.
 * At most one live entry per original and target space (the partial unique index); a revoked one
 * stays for its reason.
 */
export const v283: readonly string[] = [
  `create table source_entries (
     id text primary key,
     space_id text not null,
     source_id text not null,
     proposal_id text,
     created_by text not null,
     created_at text not null,
     revoked_at text,
     revoked_by text,
     revoke_reason text
   );
   create index source_entries_source on source_entries(source_id,space_id);
   create unique index source_entries_live on source_entries(source_id,space_id) where revoked_at is null;
   create index source_entries_space on source_entries(space_id,created_at);`,
];
