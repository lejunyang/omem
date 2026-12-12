export const v282: readonly string[] = [
  `create table proposals (
     id text not null,
     kind text not null,
     from_scope text not null,
     to_scope text,
     title text not null,
     change text not null,
     origin text not null,
     evidence text not null,
     state text not null,
     version text not null,
     decision text,
     decided_by text,
     decided_at text,
     expires_at text,
     undo_until text,
     result_refs text not null,
     created_at text not null,
     updated_at text not null,
     primary key(kind,id),
     check(state in ('draft','pending','processing','applied','rejected','expired','withdrawn')),
     check(state = 'draft' or to_scope is not null)
   );
   create index proposals_state_time on proposals(state,created_at);
   create index proposals_kind_time on proposals(kind,created_at);`,
];
