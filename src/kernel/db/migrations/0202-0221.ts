// Browser context: URI ranges, including old mixed-case hosts and clips' original page URLs.
const BROWSER_CONTEXT_INDEXES = `create index sources_uri_browser on sources(uri collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;
   create index sources_page_url on sources(json_extract(meta, '$.pageUrl') collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;
   create index remote_recordings_target on remote_recordings(target collate nocase, skill, created_at, user_id) where skill is not null and skill != '';`;

export const v202To221: readonly string[] = [
  // CI of pushed commits being watched (agents/code-ci.ts): this machine's runs and connections, never pulled.
  `create table if not exists ci_watches (
     id text primary key, user_id text not null, root_run_id text, run_id text, space_id text not null,
     provider text not null, repo text not null, branch text not null, sha text not null,
     state text not null, attempt integer not null default 0, lineage text not null,
     checks text, failure text, url text, note text, ask_id text, errors integer not null default 0,
     next_check_at text not null, checked integer not null default 0,
     created_at text not null, updated_at text not null, ended_at text
   );
   create index if not exists ci_watches_due on ci_watches(next_check_at) where state = 'watching';
   create index if not exists ci_watches_root on ci_watches(root_run_id);
   create index if not exists ci_watches_lineage on ci_watches(lineage, created_at);
   create index if not exists ci_watches_commit on ci_watches(repo, sha);`,
  // Feishu knowledge bases (channels/lark-knowledge.ts): docs read and waiting to be handed to
  // understanding (reading and digesting keep their own pace), and the pages a crawl could not read,
  // one row each with the reason, until they are read. Both are this device's own reading.
  `create table if not exists lark_kb_pending (
     source_id text primary key, kb_id text not null, space_id text not null, read_at text not null
   );
   create index if not exists lark_kb_pending_kb on lark_kb_pending(kb_id, read_at);
   create table if not exists lark_kb_failures (
     space_id text not null, url text not null, part text not null default 'page',
     kb_id text, crawl_id text, token text, title text not null default '',
     kind text not null default 'other', error text not null default '',
     tries integer not null default 1, at text not null, retry_at text,
     primary key (space_id, url, part)
   );
   create index if not exists lark_kb_failures_kb on lark_kb_failures(kb_id, kind);`,
  BROWSER_CONTEXT_INDEXES,
  `create table mock_sets (
     id text primary key, space_id text not null references spaces(id) on delete cascade,
     name text not null, sites text not null, repo text, content text not null, scenes text not null,
     revision integer not null, status text not null default 'active', conversation_id text,
     updated_by text not null, created_at text not null, updated_at text not null
   );
   create index mock_sets_space on mock_sets(space_id,status,id);
   create table mock_set_sites (
     set_id text not null references mock_sets(id) on delete cascade,
     host_pattern text not null, path_prefix text not null, primary key(set_id,host_pattern,path_prefix)
   );
   create index mock_sites_host on mock_set_sites(host_pattern,set_id,path_prefix);
   create trigger mock_sites_insert after insert on mock_sets when new.status='active' begin
     insert into mock_set_sites select new.id, value->>'host', coalesce(value->>'pathPrefix','/') from json_each(new.sites);
   end;
   create trigger mock_sites_update after update of sites,status on mock_sets begin
     delete from mock_set_sites where set_id=new.id;
     insert into mock_set_sites select new.id, value->>'host', coalesce(value->>'pathPrefix','/') from json_each(new.sites)
       where new.status='active';
   end;
   create table mock_set_revisions (
     set_id text not null references mock_sets(id) on delete cascade, revision integer not null,
     snapshot text not null, note text not null, updated_by text not null, updated_at text not null,
     primary key(set_id,revision)
   );
   create trigger mock_revisions_trim after insert on mock_set_revisions begin
     delete from mock_set_revisions where set_id=new.set_id and revision <=
       (select max(revision)-50 from mock_set_revisions where set_id=new.set_id);
   end;`,
  `create table mock_proposals (
     id text primary key, set_id text not null, space_id text not null references spaces(id) on delete cascade,
     base_revision integer not null, changes text not null, guards text not null, result text not null,
     status text not null default 'pending', run_id text, conversation_id text, created_at text not null
   );
   create index mock_proposals_set on mock_proposals(set_id,status,id);`,
  `create index spaces_with_mock_sites on spaces(id) where json_type(settings,'$.sites')='array';`,
  `create index asks_browser_pending on asks(json_extract(context,'$.browser.browserId'),created_at)
    where status='pending' and json_type(context,'$.browser')='object';`,
  `create index sources_lark_doc_origin on sources(substr(uri, 1, instr(substr(uri, 9), '/') + 7))
    where kind='doc' and deleted_at is null and json_extract(meta,'$.via')='lark-cli'
    and (uri glob 'https://*/*' or uri glob 'http://*/*');`,
  `drop index if exists sources_lark_doc_origin;`,
  `create table browser_watches (
     id text not null, user_id text not null references users(id), space_id text not null references spaces(id) on delete cascade,
     url text not null, url_key text not null, label text not null, locator text not null, condition text not null,
     interval_minutes integer not null, when_closed text not null, baseline_text text not null,
     rule_id text not null, state text not null default 'ok', paused integer not null default 0,
     last_checked_at text, last_changed_at text, created_at text not null, updated_at text not null,
     primary key(user_id,id)
   );
   create index browser_watches_url on browser_watches(user_id,url_key,created_at);
   create index browser_watches_rule on browser_watches(rule_id);`,
  `create table holiday_days (
     source_key text not null, date text not null, off integer not null check(off in (0,1)),
     name text, fetched_at text not null, primary key(source_key,date)
   );
   create table holiday_fetches (
     source_key text not null, year integer not null, fetched_at text, count integer not null default 0,
     attempted_at text not null, error text, primary key(source_key,year)
   );`,
  `create index situation_active_chat on situation_instances(chat_id,context_id,started_at desc)
    where status='active' and chat_id is not null;`,
  `create index lark_chat_human_time on lark_messages(chat_id,create_ms desc)
    where sender_kind in ('owner','user');
   alter table situation_instances add column quiet_until text;
   create index situation_quiet_due on situation_instances(user_id,quiet_until) where status='active' and quiet_until is not null;
   create trigger situation_human_insert after insert on lark_messages when new.sender_kind in ('owner','user') begin
     update situation_instances set quiet_until=strftime('%Y-%m-%dT%H:%M:%fZ',new.create_ms/1000.0,'unixepoch','+' ||
       (select json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days')
       where chat_id=new.chat_id and status='active' and (quiet_until is null or quiet_until < strftime('%Y-%m-%dT%H:%M:%fZ',new.create_ms/1000.0,'unixepoch','+' ||
       (select json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days'));
   end;`,
  `create table situation_guest_asks (message_id text primary key, sender_id text not null, at text not null);
   create index situation_guest_sender_at on situation_guest_asks(sender_id,at);
   create index guest_run_sender_at on runs(json_extract(input,'$.senderId'),created_at) where kind='guest';`,
  `alter table situation_instances add column mode text not null default 'lead' check(mode in ('lead','assist'));
   create table situation_escalations (
     id text primary key, instance_id text not null, context_id text not null, scene text not null, note text not null,
     step integer not null default 0, status text not null, due_at text not null, started_at text not null,
     step_at text, targets text not null default '[]', responders text not null default '[]', steps text not null default '[]', run_id text not null
   );
   create unique index situation_escalation_pending on situation_escalations(instance_id) where status='waiting';
   create index situation_escalation_due on situation_escalations(status,due_at);
   create index situation_escalation_instance on situation_escalations(instance_id,started_at);`,
  `create table situation_marks (
     seq integer primary key, instance_id text not null, context_id text not null, kind text not null, at text not null, data text not null, run_id text
   );
   create index situation_marks_context_kind_at on situation_marks(context_id,kind,at);
   create index situation_marks_context_at on situation_marks(context_id,at);
   create index situation_marks_instance_kind on situation_marks(instance_id,kind,seq);
   create unique index situation_first_response on situation_marks(instance_id) where kind='first-response';`,
  `alter table browser_watches add column last_event_id text;
   alter table browser_watches add column last_result text;`,
  // One agent session per person in a conversation (agents/person-sessions.ts). The conversation's
  // agent_* columns stay as a copy of the most recently used entry.
  `create table conversation_sessions (
     conversation_id text not null,
     person text not null,
     session_key text not null,
     agent_session text,
     cwd text,
     turns integer not null default 0,
     state text not null default '{}',
     last_used_at text not null,
     primary key(conversation_id, person)
   );
   create index conversation_sessions_session on conversation_sessions(agent_session);
   create index conversation_sessions_person on conversation_sessions(person);`,
  // The evaluation set (src/evals, docs/v2/loops/evals.md): questions kept as cases, each with a stable id,
  // its frozen evidence and tool recordings under <home>/evals/<id>/; an evaluation runs a set of
  // cases under one or more configurations side by side and keeps each answer's score.
  `create table eval_cases (
     id text primary key,                      -- ec…: stable, what results and exports refer to
     kind text not null default 'ask',         -- ask: the owner asked the assistant (other shapes later)
     status text not null default 'active',    -- active | stale (drifted several evaluations in a row) | retired (an auto-collected one aged out) | deleted
     user_id text not null default 'owner',
     space_id text not null,
     title text not null,
     question text not null,
     context text not null default '',         -- the conversation before the question
     as_of text not null,                      -- when it was asked: what a re-run is cut to
     base_run_id text,                         -- the run it was collected from
     replay_id text,
     evolution_id text,
     original text not null default '{}',      -- the original answer, its AI, the owner's reaction
     reference text not null default '',       -- the reference answer (may be empty)
     reference_from text,                      -- owner | correction | reply
     rubric text not null default '[]',        -- [{id, text}]: the points an answer is scored on
     tags text not null default '[]',
     added_by text not null,                   -- owner | assistant
     signal text,                              -- why the assistant picked it (negative | correction)
     complete integer not null default 1,
     missing text not null default '[]',       -- what could not be frozen, in words
     materials text not null default '{}',     -- an index of what was frozen (files hold the content)
     drift_streak integer not null default 0,
     pinned integer not null default 0,        -- the owner keeps it whatever its drift
     created_at text not null,
     updated_at text not null
   );
   create unique index eval_cases_run on eval_cases(base_run_id) where base_run_id is not null and status != 'deleted';
   create index eval_cases_status on eval_cases(user_id, status, created_at);
   create table eval_runs (
     id text primary key,                      -- ev…
     user_id text not null default 'owner',
     title text not null,
     set_spec text not null default '',        -- how the cases were chosen (default | tag:x | ids)
     case_ids text not null default '[]',
     configs text not null default '[]',       -- [{key, label, ai?, role?, skills?, note?}]
     status text not null default 'queued',    -- queued | running | done | failed
     task_run_id text,                         -- the run (kind eval) that carries it out
     judge text not null default '{}',
     summary text not null default '{}',
     created_at text not null,
     finished_at text
   );
   create index eval_runs_at on eval_runs(user_id, created_at);
   create table eval_results (
     id text primary key,
     eval_run_id text not null,
     case_id text not null,
     config text not null,                     -- the configuration's key within its evaluation
     run_id text,                              -- the arm (kind eval-arm)
     status text not null,                     -- done | failed | skipped (drifted) | void (cited something later than the question)
     health text not null,                     -- stable | frozen | drifted
     health_note text not null default '',
     answer text not null default '',
     score real,                               -- 0..1 over the rubric points; null when there is nothing to score against
     points text not null default '[]',        -- [{id, verdict: met | partial | missed, reason}]
     misses text not null default '[]',        -- external calls that had no recording
     frozen_used text not null default '[]',   -- frozen copies the arm was given
     cost text not null default '{}',          -- {ms, peak, tools}
     error text,
     at text not null,
     unique(eval_run_id, case_id, config)
   );
   create index eval_results_case on eval_results(case_id, at);
   create table eval_pairs (
     id text primary key,
     eval_run_id text not null,
     case_id text not null,
     a text not null,
     b text not null,
     verdict text not null,                    -- a | b | tie
     agree integer not null default 0,         -- both orders said the same
     reason text not null default '',
     judge text not null default '{}',
     at text not null,
     unique(eval_run_id, case_id, a, b)
   );`,
  // Who read each answer in the sweep (agents/outcome-review.ts): "backend · model" as the run reported it.
  // Labels are compared within one judge (reply-outcomes.ts `judgeOf`); earlier sweeps are filled in from
  // the reading they left, or from the task they put the answer in.
  `alter table reply_outcomes add column swept_by text;
   update reply_outcomes set swept_by = coalesce(case when checked_pick = 'sweep' then checked_by end, (select t."by" from reply_tasks t where t.id = reply_outcomes.task_id))
     where swept_at is not null;`,
];
