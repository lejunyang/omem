// Optional A5 schema. No application migration, module, setup command or boot code applies it.
export const DECISION_PILOT_SCHEMA = `
create table decision_pilot_bindings (
  instance_id text not null, id text not null, generation integer not null default 1,
  connection_kind text not null check(connection_kind='instance-provider-key'), connection_ref text not null,
  connection_version text not null, route_ref text not null, route_version text not null,
  issuer text not null, quota_kind text not null, quota_account_ref text not null, account_proof_ref text not null,
  until_ms bigint not null, revoked_ms bigint, current_slot integer default 1,
  check((revoked_ms is null and current_slot is not null and current_slot=1)
    or (revoked_ms is not null and current_slot is null)),
  primary key(instance_id,id), unique(instance_id,account_proof_ref),
  unique(instance_id,connection_ref,connection_version,route_ref,route_version),
  unique(instance_id,connection_ref,route_ref,current_slot)
);
create table decision_pilot_approvals (
  instance_id text not null, id text not null, generation integer not null default 1,
  entry text not null, binding_id text not null, binding_generation integer not null,
  payer_ref text not null, beneficiary_ref text not null, sender_ref text not null, resource_ref text not null,
  scope_grant_ref text not null, funding_proof_ref text not null, until_ms bigint not null, revoked_ms bigint,
  primary key(instance_id,id), unique(instance_id,funding_proof_ref),
  foreign key(instance_id,binding_id) references decision_pilot_bindings(instance_id,id)
);
create table decision_pilot_roots (
  instance_id text not null, id text not null, generation integer not null default 1,
  entry text not null, occurrence_ref text not null, invocation_id text not null,
  binding_id text not null, binding_generation integer not null, approval_id text not null, approval_generation integer not null,
  deadline_ms bigint not null, revoked_ms bigint,
  primary key(instance_id,id), unique(instance_id,invocation_id), unique(instance_id,entry,occurrence_ref),
  foreign key(instance_id,binding_id) references decision_pilot_bindings(instance_id,id),
  foreign key(instance_id,approval_id) references decision_pilot_approvals(instance_id,id)
);`;
