/**
 * Where a metric came from and whether the owner wants it (src/context/metrics/metrics.ts): what question it
 * answers (`why`), the observation-plan section it came from (`plan_ref`, a src: ref), who defined it
 * (owner / agent / omem, and the run), when the owner kept it (`confirmed_at`) or dropped it
 * (`dropped_at`, status `dropped`, with the owner's word in `owner_note`), and how it is drawn (`view`,
 * JSON). A background agent's metric is `proposed` until the owner decides; it is still taken but its
 * changes are never told. None of the metrics before this were confirmed by the owner: the work ones
 * become proposals (paused ones stay paused, unconfirmed), omem's own usage counts as kept. Exported for tests.
 */
export const METRIC_ORIGIN_MIGRATION = `alter table metrics add column why text not null default '';
   alter table metrics add column plan_ref text;
   alter table metrics add column defined_by text not null default 'agent';
   alter table metrics add column defined_run text;
   alter table metrics add column confirmed_at text;
   alter table metrics add column dropped_at text;
   alter table metrics add column owner_note text;
   alter table metrics add column view text;
   update metrics set defined_by = 'omem', confirmed_at = created_at where source = 'omem';
   update metrics set status = 'proposed' where source != 'omem' and status = 'active';`;

export const v111To147: readonly string[] = [
  `create table decisions (
     id text primary key, at text not null, scene text not null, "by" text not null,
     question text not null, material text not null, probabilities text not null,
     choice text not null, taken text not null, threshold real not null, ref text,
     sources text not null default '[]', label text check(label in ('needed','unneeded','unclear')),
     label_why text, labelled_at text, next_label_at text not null default ''
   );
   create index decisions_scene_at on decisions(scene, at);
   create index decisions_at on decisions(at);
   create index decisions_pending on decisions(next_label_at, at) where label is null and scene in ('heartbeat','triage');
   create index decisions_ref on decisions(ref);
   create table decision_sweeps (
     source_id text not null, run_id text not null, at text not null,
     primary key(source_id, run_id)
   );
   create index decision_sweeps_source_at on decision_sweeps(source_id, at);
   create index decision_sweeps_at on decision_sweeps(at);
   create index notifications_run on notifications(json_extract(context, '$.runId'), at);
   alter table item_events add column run_id text;
   create index item_events_run on item_events(run_id);`,
  // Improvement measurements describe a delegation's local worktree, not portable knowledge.
  `create table improve_goals (
     id text primary key, run_id text not null references runs(id), space_id text not null references spaces(id),
     name text not null, metric_command text not null, direction text not null check(direction in ('down','up')),
     target real, min_gain real not null default 0.01, max_rounds integer not null default 6 check(max_rounds between 1 and 20),
     until text, protect text not null default '[]', baseline real not null, best real not null, head text not null,
     rounds integer not null default 0, stale integer not null default 0,
     state text not null check(state in ('running','done','stopped')), stop_reason text,
     created_by text not null, created_at text not null, updated_at text not null
   );
   create unique index improve_one_running on improve_goals(run_id) where state = 'running';
   create table improve_rounds (
     goal_id text not null references improve_goals(id), seq integer not null, at text not null,
     note text not null, expect text, from_commit text not null, to_commit text not null,
     before real not null, after real, verdict text not null check(verdict in ('kept','reverted','broken','protected','nothing')),
     why text not null, revert_commit text, primary key(goal_id, seq)
   );`,
  // Conventions a repository space has learned from review (agents/code-lessons.ts), curated by the owner.
  `create table repo_lessons (
     id text primary key, space_id text not null references spaces(id) on delete cascade,
     text text not null, pattern text, paths text, state text not null check(state in ('proposed','on','off')),
     evidence text not null default '[]', hits integer not null default 0, last_hit_at text,
     created_by text not null, created_at text not null, updated_at text not null,
     announced integer not null default 0
   );
   create index repo_lessons_space_state on repo_lessons(space_id, state, hits desc, created_at desc);`,
  // 成效聚合只读这张覆盖索引；JSON 仅在写入索引时提取，不在请求路径解析大字段。
  `create index runs_insights on runs(created_at, id, kind, status, space_id, user_id, trigger_by, profile_id, ai, started_at, finished_at, roles, quiet,
     json_extract(input, '$.spec'), json_extract(trigger, '$.via'), json_extract(trigger, '$.where'), coalesce(json_extract(input, '$.lark.bot'), json_extract(input, '$.bot')),
     json_extract(input, '$.continueFrom'), json_extract(output, '$.appliedAt'), json_extract(output, '$.discardedAt'),
     json_extract(output, '$.verdict'), json_extract(output, '$.triage.action'), json_extract(output, '$.handleRun'),
     json_extract(output, '$.joined'), json_extract(input, '$.waited'));`,
  // Per-item flows: tiny state and append-only history, with portable keys and explicit timestamps.
  `create table item_flows (
     item_id text primary key references items(id), flow_id text not null, definition text not null,
     started_at text not null, ended_at text, auto_streak integer not null default 0,
     card text, started_by text not null, updated_at text not null
   );
   create table item_stages (
     item_id text not null references items(id), stage_id text not null,
     state text not null check(state in ('pending','gated','doing','blocked','done','skipped','stale')),
     attempt integer not null default 0, entered_at text, done_at text, "by" text, waiting_on text,
     evidence text not null default '[]', note text not null default '', ask_id text,
     since text not null, control text not null default '{}', updated_at text not null,
     primary key(item_id,stage_id)
   );
   create table item_stage_log (
     id integer primary key autoincrement, item_id text not null references items(id), stage_id text not null,
     at text not null, from_state text, to_state text not null, actor text not null, run_id text,
     refs text not null default '[]', note text not null default '',
     sync_key text not null unique default (lower(hex(randomblob(16))))
   );
   create index item_stage_log_item_at on item_stage_log(item_id,at);
   create index item_stage_log_at on item_stage_log(at);`,
  // Whether a reply helped, judged from what was said after it (agents/reply-outcomes.ts): one row per answering run.
  `create table reply_outcomes (
     run_id text primary key, at text not null, channel text not null default 'conversation',
     chat_id text, conversation_id text, message_id text,
     label text, confidence real, "by" text, evidence text not null default '[]', labelled_at text,
     revised_label text, revised_by text, revised_why text, revised_at text,
     due_at text not null
   );
   create index reply_outcomes_due on reply_outcomes(due_at) where label is null;
   create index reply_outcomes_at on reply_outcomes(at);
   create index reply_outcomes_chat on reply_outcomes(chat_id, at);`,
  // Git observations are device-local evidence, retained for thirty days.
  `create table flow_signals (
     id integer primary key autoincrement, at text not null, type text not null,
     keys text not null, item_id text not null, stage_id text not null, outcome text not null
   );`,
  // Round snapshots travel with items; active stages keep their existing natural key.
  `alter table item_flows add column round integer not null default 1;
   alter table item_flows add column round_started_at text;
   alter table item_flows add column round_closed_at text;
   alter table item_flows add column next_round_at text;
   update item_flows set round_started_at=started_at;
   alter table item_stages add column round integer not null default 1;
   alter table item_stage_log add column round integer not null default 1;
   create table item_flow_rounds (
     item_id text not null references items(id), started_at text not null, round integer not null,
     ended_at text not null, stages text not null, updated_at text not null,
     primary key(item_id,started_at,round)
   );`,
  // Study facts travel with their item; plans await the owner's choice.
  `create table study_directions (
     id text primary key, item_id text not null references items(id), round integer not null,
     goal text not null, approach text not null, acceptance text not null, env text not null default '', estimate text not null default '',
     state text not null check(state in ('proposed','confirmed','active','done','dropped')), conclusion text not null default '',
     note text not null default '', plan text not null default '[]', removed text not null default '[]', created_at text not null, updated_at text not null
   );
   create index study_directions_item on study_directions(item_id,state,round);
   create table study_trials (
     id text primary key, item_id text not null references items(id), direction_id text not null references study_directions(id),
     round integer not null, seq integer not null, object text not null, "check" text not null, env text not null default '',
     state text not null check(state in ('queued','running','reported','skipped')), result text check(result in ('passed','failed','blocked','unclear')),
     summary text not null default '', evidence text not null default '[]', run_id text, attempts integer not null default 0, prior text,
     findings text not null default '[]', unsure integer not null default 0, failures integer not null default 0,
     escalated integer not null default 0, created_at text not null, updated_at text not null
   );
   create index study_trials_item on study_trials(item_id,direction_id,state,seq);
   create index study_trials_round on study_trials(item_id,round,result);
   create table study_findings (
     id text primary key, item_id text not null references items(id), kind text not null check(kind in ('defect','gap','idea')),
     title text not null, repro text not null, trials text not null, round integer not null default 0, flow_started_at text,
     state text not null check(state in ('new','confirmed','rejected','later','duplicate')), state_reason text not null default '', same_as text,
     created_at text not null, updated_at text not null
   );
   create index study_findings_item on study_findings(item_id,state,created_at);`,
  // Local cursor IDs may outlive an overwritten snapshot; changes travel with their item.
  `create table item_follow_cursors (
     item_id text not null, source_id text not null,
     started_at text not null, line integer not null default 0, source_updated_at text not null,
     seen text, updated_at text not null, primary key(item_id,source_id)
   );
   create table item_changes (
     id text primary key, item_id text not null references items(id), at text not null,
     type text not null, summary text not null, detail text, req text,
     stages text not null default '[]', refs text not null, run_id text not null,
     status text not null default 'noted', ask_id text, updated_at text not null
   );
   create index item_changes_item_at on item_changes(item_id,at);`,
  // Owner signatures belong to individual result rows, never to a case name.
  `alter table req_tests add column owner_verdict text check(owner_verdict in ('ok','wrong'));
   alter table req_tests add column owner_note text;
   alter table req_tests add column owner_at text;`,
  // Durable owner consent travels with items, including revocations.
  `create table flow_gate_grants (
     flow_id text not null, stage_id text not null, user_id text not null,
     granted_at text not null, revoked_at text, updated_at text not null,
     primary key(flow_id,stage_id,user_id)
   );`,
  `create table study_scopes (
     item_id text primary key references items(id), repos text not null default '[]',
     allow_code integer not null default 0, third_party integer not null default 0, updated_at text not null
   );
   alter table study_directions add column baseline text not null default '{}';
   alter table study_directions add column third_party integer not null default 0;
   alter table study_directions add column allow_code integer not null default 0;
   alter table study_directions add column workspace_run_id text;
   alter table study_trials add column commits text not null default '{}';
   alter table study_findings add column work_id text;`,
  `alter table study_scopes add column push_remote text not null default '';
   alter table study_scopes add column push_prefix text not null default '';
   alter table study_trials add column fix_of text;
   alter table study_trials add column work_id text;
   create index study_trials_fix on study_trials(fix_of,work_id,seq);
   create table study_pushes (
     id text primary key, item_id text not null references items(id), trial_id text not null,
     repo text not null, remote text not null, branch text not null, "commit" text not null,
     note text not null, run_id text not null, round integer not null, flow_started_at text not null, at text not null
   );
   create index study_pushes_item on study_pushes(item_id,at);`,
  // Commit observations and pending owner decisions belong to this device.
  `create table git_commit_cursors (
     space_id text not null, branch text not null, commit_id text not null, updated_at text not null,
     tip text not null, tip_at text not null, pending text, processed text not null default '[]',
     primary key(space_id,branch)
   );`,
  // What a plugin's object looked like when last read; travels with the items it is linked to.
  `create table flow_objects (
     id text primary key, kind text not null, key text not null, title text not null,
     status text not null, link text not null, fields text not null default '[]',
     checked_at text, changed_at text not null, error text, updated_at text not null,
     unique(kind,key)
   );`,
  // The time a deadline change names: a proposal keeps it until the owner accepts or declines.
  `alter table item_changes add column due text;`,
  // Lookups by address alone (a chat's `lark:<id>`, a pasted link) were full scans of the source text.
  `create index sources_uri on sources(uri);`,
  // A flow's review when it ends (loops/flows/review.ts): computed from its own records, travels with the item.
  // The stage log keeps whom a stage waited on and what kind of step a row was, so reviews need not read notes.
  `alter table item_stage_log add column waiting_on text;
   alter table item_stage_log add column event text;
   create table item_flow_reviews (
     item_id text not null references items(id), started_at text not null, flow_id text not null, user_id text not null,
     ended_at text not null, how text not null, review text not null, coach_run text, updated_at text not null,
     primary key(item_id,started_at)
   );
   create index item_flow_reviews_flow on item_flow_reviews(flow_id,user_id,ended_at);
   create index lark_message_lines_line on lark_message_lines(source_id,line);`,
  // A trial handed to another of the owner's devices: which one and its run there; when it last answered stays here.
  `alter table study_trials add column peer text;
   alter table study_trials add column peer_run text;
   alter table study_trials add column peer_seen text;`,
  // Answering in a meeting's chat (channels/meeting-answers.ts): paused or not, what was answered, skipped and in flight.
  `alter table lark_meetings add column answers text not null default '{}';`,
  // A meeting started in a group one of omem's bots is in (lark-meetings.ts groupMeetingStarted): which group, who
  // started it, and whether the owner is in it (0 until they join; meetings they joined are 1).
  `alter table lark_meetings add column chat_id text;
   alter table lark_meetings add column chat_name text;
   alter table lark_meetings add column started_by text;
   alter table lark_meetings add column owner_in integer not null default 1;`,
  // Re-reviewing a branch (agents/rereview.ts): what a later review found of a finding (fixed / still / moot /
  // unchecked) and in which run, and the comment it was posted as on the platform the change is reviewed on.
  `alter table review_findings add column resolution text;
   alter table review_findings add column resolution_note text;
   alter table review_findings add column checked_run text;
   alter table review_findings add column resolved_run text;
   alter table review_findings add column external text;`,
  // A plugin object's own change mark (plugins/types.ts PluginObjectState.revision): a move while the
  // status stays is an “updated” signal (loops/flows/plugins/objects.ts).
  `alter table flow_objects add column revision text;
   alter table flow_objects add column revised_at text;`,
  // A flow stage run done for several items at once (loops/flows/engine.ts `together: push`): which item a
  // test result belongs to, so each item's page shows its own.
  `alter table req_tests add column item_id text;`,
  // 「关注」(channels/listen.ts): a place (groups), a matter (an item) or the built-in “someone looks for
  // you”, each with its brief, knobs and one handling conversation. Cases (reply_samples) say which
  // one they belong to, where they came from, the scene the coach filed them under, and the owner's
  // correction on the web.
  `create table listen_contexts (
     id text primary key,
     kind text not null,                  -- place | item | default
     name text not null,
     chats text not null default '[]',
     item_id text,
     spec text not null default 'assistant',
     space_id text,
     conversation_id text,
     settings text not null default '{}',
     status text not null default 'active',
     expires_at text,
     created_at text not null,
     updated_at text not null
   );
   create index listen_contexts_item on listen_contexts(item_id);
   alter table reply_samples add column context_id text;
   alter table reply_samples add column source text not null default 'mention';
   alter table reply_samples add column scene text;
   alter table reply_samples add column verdict text;
   alter table reply_samples add column note text;
   alter table reply_samples add column checked text;
   alter table reply_samples add column reply_id text;
   create index reply_samples_context on reply_samples(context_id, created_at);`,
  // The 「关注」 that asked about a meeting or went into it (channels/listen-meetings.ts): one per meeting.
  `alter table lark_meetings add column context_id text;`,
  // Metrics of the owner's work and of omem itself (src/context/metrics/metrics.ts): definitions and points. One point
  // per metric, time and dimensions; the same again replaces it.
  `create table metrics (
     id text primary key,
     name text not null,
     description text not null default '',
     unit text not null default '',
     source text not null default '',
     query text not null default '',
     item_id text,
     context_id text,
     space_id text not null default 'personal',
     schedule text not null default 'none',
     settings text not null default '{}',
     status text not null default 'active',
     last_at text,
     created_at text not null,
     updated_at text not null
   );
   create index metrics_item on metrics(item_id);
   create table metric_points (
     metric_id text not null references metrics(id) on delete cascade,
     at text not null,
     value real not null,
     dims text not null default '{}',
     note text,
     run_id text,
     created_at text not null,
     primary key(metric_id, at, dims)
   );`,
  // The nightly second reading of reply outcomes (agents/outcome-review.ts): whether a stronger model,
  // with a day of what followed, agreed with the first label (`confirmed`) or changed it (`revised`, which
  // also writes revised_*); why it was picked (signal / unsure / unclear / sample). The first label stays.
  `alter table reply_outcomes add column checked text;
   alter table reply_outcomes add column checked_label text;
   alter table reply_outcomes add column checked_by text;
   alter table reply_outcomes add column checked_why text;
   alter table reply_outcomes add column checked_pick text;
   alter table reply_outcomes add column checked_at text;`,
  // The problems a 关注 (or 有人找你) is helping with, one open per group or topic (channels/listen-problems.ts):
  // where each stands (open / waiting / blocked / closed), what is known, who or what it waits for, when
  // it counts as done, the conclusion, and when to look again. New messages there are read against it.
  `create table listen_problems (
     id text primary key,
     context_id text not null,
     chat_id text not null,
     topic_id text not null default '',
     title text not null,
     state text not null,
     known text not null default '',
     awaiting text not null default '',
     done_when text not null default '',
     conclusion text not null default '',
     recheck_at text,
     run_id text,
     rounds integer not null default 1,
     seen_ms integer not null default 0,
     created_at text not null,
     updated_at text not null,
     closed_at text
   );
   create index listen_problems_place on listen_problems(context_id, chat_id, topic_id, updated_at);
   create index listen_problems_chat on listen_problems(chat_id, state);
   create index listen_problems_recheck on listen_problems(recheck_at) where recheck_at is not null;`,
  // Work lines (items/lines.ts, docs/v2/status.md “工作线”): an item hangs under another (a line, kind `line`, or a
  // requirement a defect belongs to; three levels at most). A line says where it stands in one sentence
  // with its people and the last weeks (`now`), and suggests its next steps (`item_next`). The key
  // changes of every item come from several writers now: where each came from, its risk and next step,
  // and whether the owner said it was of no use to them.
  `alter table items add column parent_id text;
   alter table items add column now text;
   create index items_parent on items(parent_id);
   create table item_next (
     id text primary key,
     item_id text not null references items(id),
     text text not null,
     why text not null default '',
     refs text not null default '[]',
     kind text not null default 'read',
     status text not null default 'open',
     run_id text,
     created_at text not null,
     updated_at text not null,
     decided_at text
   );
   create index item_next_item on item_next(item_id, status, created_at);
   alter table item_changes add column risk text;
   alter table item_changes add column next text;
   alter table item_changes add column origin text not null default 'follow';
   alter table item_changes add column noise integer not null default 0;`,
  // A line's lifecycle (items/lifecycle.ts): 进行中 (phase null) → 观察中 (`watching` until `watch_until`)
  // → 已结束 (status done / cancelled, closed_at). `phase_since`: when it entered its phase.
  `alter table items add column phase text;
   alter table items add column phase_since text;
   alter table items add column watch_until text;`,
  METRIC_ORIGIN_MIGRATION,
  `create index asks_deferred on asks(json_extract(context,'$.deferredUntil')) where status='pending' and json_extract(context,'$.deferredUntil') is not null;`,
  `create index pending_stages on item_stages(since) where state='gated' or waiting_on='owner' or (state='doing' and "by"='owner');
   create index pending_changes on item_changes(at desc) where status='asked';
   create index pending_updates on item_update_proposals(user_id,created_at desc) where status='pending';
   create index pending_metrics on metrics(created_at desc) where status='proposed';
   create index pending_profiles on profile_proposals(created_at desc) where status='pending';
   create index pending_drafts on card_interactions(created_at desc) where status='open' and purpose in ('draft','mention-reply','watch-draft','meeting-answer');
   create index pending_user_asks on asks(user_id,created_at desc,id) where status='pending';`,
  `create table agent_work_tasks (
    id text primary key, work_id text not null references runs(id) on delete cascade, seq integer not null,
    title text not null, goal text not null, accept text not null, agent text, execution text, scope text not null, space_id text,
    required integer not null default 1, status text not null default 'pending',
    attempts text not null default '[]', report text not null default '', verdict text,
    run_id text, notice integer not null default 1, deadline_minutes integer not null,
    deadline_at text not null, created_at text not null, updated_at text not null, unique(work_id,seq)
  );
  create index work_task_active on agent_work_tasks(deadline_at) where status in ('pending','running','rejected');
  create index work_task_run on agent_work_tasks(run_id);`,
  `alter table session_cleanup add column failed_at text;
   alter table session_cleanup add column failure_reason text;`,
];
