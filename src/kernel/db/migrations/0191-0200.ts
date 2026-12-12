export const v191To200: readonly string[] = [
  `create table item_chat_follow (
     item_id text not null references items(id) on delete cascade,
     chat_id text not null, state text not null default 'active',
     empty_batches integer not null default 0, last_batch text,
     after_ms integer not null default 0, checked_at integer, clues text,
     evidence text, updated_at text not null, primary key(item_id,chat_id)
   );`,
  `update credential_holds set refresh_at=expires_at-1800000
     where user_id!='owner' and state='logged-in' and refresh_at=expires_at-600000;
   update credential_holds set state='logged-in', refresh_at=0, error='正在重试续签：先前续签或供给失败'
     where user_id!='owner' and state='expired' and error='续签或供给失败，请重新授权';`,
  `create index ai_choice_at on run_events(at) where type='status' and json_type(data,'$.choice')='object';`,
  // Resolve outcomes at read time so that late owner feedback and withdrawals are reflected.
  `alter table decisions add column route text;
   create view route_decision_outcomes as
     select d.id, d.at, d.ref, json_extract(d.route,'$.classId') class_id, json_extract(d.route,'$.by') ordering,
       case
         when json_extract(r.output,'$.replacedBy') is not null then 'rerun'
         when exists (select 1 from feedback f where f.run_id=d.ref and f.actor_kind='owner'
           and f.on_bot=1 and f.polarity='negative' and f.removed_at is null) then 'negative'
         when exists (select 1 from run_events e where e.run_id=d.ref and e.at>=d.at and e.type='status'
           and json_type(e.data,'$.failover')='object') then 'replaced'
         when r.status='done' then 'completed'
         when r.status='failed' then 'failed'
       end outcome
     from decisions d left join runs r on r.id=d.ref where d.scene='route';`,
  // The sweep of answers (agents/outcome-review.ts, docs/v2/loops/reply-sweep.md): answers grouped into tasks,
  // the kinds of task (two levels, defined as they come up), and the data looked up for someone.
  `create table reply_tasks (
     id text primary key, place text not null, chat_id text, conversation_id text,
     asker text, asker_name text not null default '', asker_kind text not null default '',
     first_at text not null, last_at text not null, title text not null default '', type_id text,
     topics text not null default '[]', outcome text not null default 'unclear', note text not null default '',
     rounds integer not null default 0, supplements integer not null default 0, corrections integer not null default 0,
     "by" text, run_id text, created_at text not null, updated_at text not null
   );
   create index reply_tasks_place on reply_tasks(place, last_at);
   create index reply_tasks_first on reply_tasks(first_at);
   create index reply_tasks_type on reply_tasks(type_id, first_at);
   create table task_types (
     id text primary key, name text not null, parent_id text, description text not null default '',
     spaces text not null default '[]', status text not null default 'active', merged_into text,
     defined_by text not null default 'agent', defined_run text, owner_note text,
     created_at text not null, updated_at text not null
   );
   create table data_queries (
     id text primary key, task_id text, run_id text not null, space_id text,
     asker text, asker_name text not null default '', question text not null, definition text not null default '',
     sources text not null default '[]', result text not null default '', at text not null, updated_at text not null
   );
   create index data_queries_at on data_queries(at);
   create index data_queries_run on data_queries(run_id);
   alter table reply_outcomes add column task_id text;
   alter table reply_outcomes add column missing text;
   alter table reply_outcomes add column swept_at text;
   alter table reply_outcomes add column sweep_tries integer not null default 0;
   create index reply_outcomes_task on reply_outcomes(task_id);
   create index reply_outcomes_unswept on reply_outcomes(at) where swept_at is null;`,
  `create table if not exists long_tasks (
     id text primary key, space_id text not null references spaces(id), user_id text not null,
     thread_id text not null unique references conversations(id) on delete cascade,
     item_id text not null unique references items(id) on delete cascade,
     goal text not null, ai text not null, status text not null default 'draft',
     brief text not null, confirmed_at text, supplements text not null default '[]',
     budget text not null, notifications text not null, notes text not null default '[]',
     state text not null default '{}', created_at text not null, updated_at text not null
   );
   create index if not exists long_tasks_space on long_tasks(space_id, updated_at desc);
   create index if not exists long_tasks_user on long_tasks(user_id, updated_at desc);
   create index if not exists long_tasks_open_items on long_tasks(item_id) where status in ('draft','active','paused');
   create index if not exists long_tasks_updated on long_tasks(updated_at desc);`,
  `create index if not exists supervised_code_rounds on runs(json_extract(input,'$.longTaskId'))
     where kind='code' and json_extract(input,'$.longTaskId') is not null;`,
  `alter table long_tasks add column source_kind text;
   alter table long_tasks add column source_id text;
   alter table long_tasks add column source_generation integer not null default 1;
   create unique index long_tasks_source on long_tasks(source_kind,source_id,source_generation) where source_kind is not null;
   create index conversation_children on conversations(parent_id) where parent_id is not null;
   create index supervised_pending_asks on asks(json_extract(context,'$.supervisorTaskId'))
     where status='pending' and json_extract(context,'$.supervisorTaskId') is not null;
   create index item_flows_unfinished on item_flows(item_id) where ended_at is null;
   create index if not exists runs_done_code_verdict on runs(json_extract(output,'$.verdict')) where kind='code' and status='done';`,
  `create index if not exists sources_recent_in_space on sources(space_id, updated_at desc) where deleted_at is null;`,
  // Agent processes that live on through a restart (agents/hosted.ts): this machine's, never pulled.
  `create table if not exists agent_hosts (
     id text primary key, run_id text not null, slot text not null, profile_id text not null, cwd text not null,
     session_id text not null, agent text not null default '', caps text not null default '{}',
     system integer not null default 0, resumed integer not null default 0,
     host_pid integer, agent_pid integer, socket text not null, key text not null,
     token_hash text, private_tmp text, owner text not null, created_at text not null, updated_at text not null
   );
   create index if not exists agent_hosts_run on agent_hosts(run_id, slot);`,
];
