/**
 * Deletions travel between devices (docs/v2/context/capture-privacy.md 11.10): `kept` is what the person unticked, so that
 * another device leaves it too; “别再收” that was lifted keeps its row, or the other device would bring it back. Two
 * deletions of the same thing, one on each device, have a block each: taking one back leaves the other's.
 */
export const v311: readonly string[] = [
  `alter table erasures add column kept text not null default '[]';
  alter table capture_blocks add column lifted_at text;
  drop index capture_blocks_ref;
  create index capture_blocks_ref on capture_blocks(ref, space_id, user_id);`,
];
