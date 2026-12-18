// Apply only to the same explicit private database as DECISION_PILOT_SCHEMA. No application migration.
export const DECISION_PILOT_SEND_SCHEMA = `
create table decision_pilot_balances (
  bucket text primary key, capacity integer not null, used integer not null default 0,
  from_ms bigint not null, until_ms bigint not null, check(used>=0 and used<=capacity and until_ms>from_ms)
);
create table decision_pilot_claims (
  instance_id text not null, root_id text not null, invocation_id text not null,
  phase text not null check(phase='may-have-started'), binding text not null,
  primary key(instance_id,root_id,invocation_id),
  foreign key(instance_id,root_id) references decision_pilot_roots(instance_id,id)
);`;
