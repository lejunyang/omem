/**
 * Deleting on purpose (docs/v2/context/capture-privacy.md 第 4 节, src/context/erasure/). None of `erasures`,
 * `erasure_items` and `capture_blocks` holds what was deleted. `erasure_prints` is hashes of its passages, for finding
 * them again; apart, because `erasures` is written at every step. What an undo needs is in `erasure_held`, whose rows
 * go when the text is wiped.
 */
export const v305: readonly string[] = [
  `create table erasures (
    id text primary key, user_id text not null, scope text not null, reason text,
    status text not null check(status in ('hidden','erased','restored')),
    sweep text,
    hidden_at text not null, erase_at text not null, erased_at text, restored_at text,
    receipt text not null default '{}', updated_at text not null
  );
  create index erasures_due on erasures(status, erase_at);
  create index erasures_user on erasures(user_id, hidden_at);
  create table erasure_items (
    erasure_id text not null, kind text not null, ref text not null,
    class text not null check(class in ('target','only','shared','trace','beyond')),
    space_id text, state text not null check(state in ('hidden','masked','rewrite','erased','left','restored')),
    detail text not null default '{}', updated_at text not null,
    primary key(erasure_id, kind, ref)
  );
  create index erasure_items_ref on erasure_items(kind, ref);
  create table erasure_prints (erasure_id text primary key, passages text not null);
  create table erasure_held (
    erasure_id text not null, seq integer not null, op text not null, tbl text not null, data text not null,
    primary key(erasure_id, seq)
  );
  create table capture_blocks (
    id text primary key, user_id text not null, space_id text not null, kind text not null check(kind in ('chat','material','message')),
    ref text not null, source_id text, erasure_id text, created_at text not null
  );
  create unique index capture_blocks_ref on capture_blocks(ref, space_id, user_id);
  create index capture_blocks_user on capture_blocks(user_id, created_at);`,
];
