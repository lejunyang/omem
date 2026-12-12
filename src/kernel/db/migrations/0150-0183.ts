export const MEMBER_CAPABILITIES_MIGRATION = `create table member_capability_overrides (
    user_id text not null references users(id), capability text not null,
    scope_kind text not null check(scope_kind in ('global','space')), scope_id text not null,
    effect text not null check(effect in ('allow','deny')), created_at text not null, created_by text not null,
    updated_at text not null default '', revoked integer not null default 0,
    primary key(user_id,capability,scope_kind,scope_id)
  );
  create index members_by_user on space_members(user_id,space_id);
  create index rules_by_space on rules(space_id,created_at);
  -- Preserve an existing custom role when reserving the built-in observer id.
  create temp table former_observer as
    with recursive ids(id) as (select 'observer-custom' union all select id || '-old' from ids where id in (select id from roles))
    select id, (select scope from roles where id='observer') scope from ids
    where id not in (select id from roles) and exists(select 1 from roles where id='observer');
  update users set role=(select id from former_observer) where role='observer' and exists(select 1 from former_observer where scope='global');
  update invites set role=(select id from former_observer) where role='observer' and exists(select 1 from former_observer where scope='global');
  update space_members set role=(select id from former_observer) where role='observer' and exists(select 1 from former_observer where scope='space');
  update invites set spaces=(select json_group_array(json(case when json_extract(value,'$.role')='observer'
    then json_set(value,'$.role',(select id from former_observer)) else value end)) from json_each(invites.spaces))
    where exists(select 1 from former_observer where scope='space') and exists(select 1 from json_each(invites.spaces) where json_extract(value,'$.role')='observer');
  update roles set id=(select id from former_observer) where id='observer';
  drop table former_observer;`;

const TURN_CONTEXT_LINK_INDEXES = `create index if not exists notifications_pushed_message on notifications(json_extract(context,'$.pushed.messageId'));
   create index if not exists notifications_lark_message on notifications(json_extract(context,'$.larkMessageId'));
   create index if not exists listen_contexts_conversation on listen_contexts(conversation_id);`;

export const METRIC_SERIES_INDEX = `create index if not exists metric_points_series_at on metric_points(metric_id,dims,at);`;

/**
 * The change ledger (items/changes.ts recordChange, docs/v2/architecture.md “变化台账”): a change's source
 * key and every key it was seen by, who added to it later; who handled an event and who stepped aside
 * (core/handling.ts, on the existing handled_messages); the owner's choices on proposals (items/choices.ts).
 */
export const CHANGE_LEDGER_MIGRATION = `alter table item_changes add column source_key text;
   alter table item_changes add column sources text;
   alter table item_changes add column added text;
   create unique index item_changes_source on item_changes(item_id,type,source_key) where source_key is not null;
   alter table handled_messages add column actor text;
   alter table handled_messages add column decision text;
   alter table handled_messages add column change_id text;
   alter table handled_messages add column reason text;
   create index if not exists handled_messages_message on handled_messages(message_id);
   create index if not exists rule_handled_key on rule_handled(key);
   create index if not exists rule_firings_event on rule_firings(event_key);
   create table owner_choices (
     user_id text not null, kind text not null, target text not null, version text,
     choice text not null check(choice in ('keep','drop','later','merged')), into_ref text, reason text,
     until text, via text, at text not null, updated_at text not null,
     primary key(user_id,kind,target)
   );
   create index owner_choices_recent on owner_choices(user_id,at desc);`;

const FLOW_SIGNAL_INDEXES = `create index flow_signal_stage on flow_signals(item_id,stage_id,type,id desc);
   create index flow_signal_age on flow_signals(at);
   create index doing_flow_stages on item_stages(item_id,stage_id) where state='doing';`;

export const v150To183: readonly string[] = [
  TURN_CONTEXT_LINK_INDEXES,
  METRIC_SERIES_INDEX,
  `create index runs_work_conversation on runs(json_extract(output,'$.agentWork.workConversationId'),created_at desc) where json_extract(output,'$.agentWork.workConversationId') is not null;`,
  // main and turn-context used the same migration number for different indexes.
  // Replay the link indexes for databases upgraded on main.
  // The operation-rules branch used the asks_deferred migration number for its operation indexes.
  `${TURN_CONTEXT_LINK_INDEXES}
   create index if not exists asks_deferred on asks(json_extract(context,'$.deferredUntil')) where status='pending' and json_extract(context,'$.deferredUntil') is not null;
   create index if not exists asks_operation_target on asks(json_extract(context,'$.key'),json_extract(context,'$.chain'),status,answered_at desc);
   create index if not exists asks_operation_run on asks(json_extract(context,'$.runKey'),status);
   create index if not exists asks_operation_expiry on asks(json_extract(context,'$.expiresAt')) where status='pending' and json_extract(context,'$.handler')='command-gate';`,
  `create table if not exists plugin_subscriptions(plugin text not null,subscriber text not null,type text not null,primary key(plugin,subscriber,type));
   create index if not exists plugin_subscriptions_type on plugin_subscriptions(type);
   create table if not exists plugin_events(seq integer primary key autoincrement,id text unique not null,at text not null,user_id text not null,body text not null);
   create index if not exists plugin_events_at on plugin_events(at);
   create table if not exists plugin_deliveries(subscriber text not null,seq integer not null references plugin_events(seq) on delete cascade,
     entity text not null,state text not null default 'pending',attempts integer not null default 0,due integer not null default 0,error text,
     primary key(subscriber,seq));
   create index if not exists plugin_deliveries_seq on plugin_deliveries(seq);
   create index if not exists plugin_deliveries_due on plugin_deliveries(subscriber,state,due,seq);
   create index if not exists plugin_deliveries_order on plugin_deliveries(subscriber,entity,seq) where state!='done';`,
  MEMBER_CAPABILITIES_MIGRATION,
  `alter table review_findings add column reviewed_head text;`,
  `create index review_findings_checked_run on review_findings(checked_run) where checked_run is not null;
   create index review_thread_due on review_findings(coalesce(json_extract(external,'$.checkedAt'),''),id)
     where json_extract(external,'$.delivery')='published' and json_extract(external,'$.state') in ('open','replied');
   create index review_thread_object on review_findings(json_extract(external,'$.object'),coalesce(json_extract(external,'$.checkedAt'),''),id)
     where json_extract(external,'$.delivery')='published' and json_extract(external,'$.state') in ('open','replied');`,
  `alter table review_findings add column start_line integer;
   alter table review_findings add column diff_side text;`,
  `create table remote_grants (
     id text primary key, session_id text not null, user_id text not null references users(id),
     mode text not null check(mode in ('view','operate')), expires_at text not null,
     created_by text not null, created_at text not null, revoked_at text
   );
   create unique index remote_grants_member on remote_grants(session_id,user_id) where revoked_at is null;`,
  CHANGE_LEDGER_MIGRATION,
  `create table outlet_deliveries (
    seq integer primary key, outlet text not null, object_id text not null, user_id text not null,
    op text not null, dedup text not null, urgency text not null, state text not null default 'pending', due integer not null,
    attempts integer not null default 0, updated text, error text, ref text, identities text,
    unique(outlet, object_id, op)
  );
  create index outlet_due on outlet_deliveries(state,due);
  create index outlet_history on outlet_deliveries(user_id,outlet,updated desc);
  create index outlet_dedup on outlet_deliveries(outlet,dedup,seq);
  create unique index outlet_ask_ref on outlet_deliveries(outlet,ref,user_id) where op='ask';
  create index outlet_object on outlet_deliveries(object_id,op);`,
  `create index notifications_pushed_at on notifications(user_id,json_extract(context,'$.pushed.channel'),json_extract(context,'$.pushed.at') desc)
    where json_extract(context,'$.pushed.channel') is not null;`,
  `create table if not exists egress_runs (
     run_id text primary key, seq integer not null, updated_at text not null,
     foreign key(run_id,seq) references run_events(run_id,seq) on delete cascade
   );
   create index if not exists egress_recent on egress_runs(updated_at desc);
   create index if not exists asks_egress_pending on asks(created_at desc) where status='pending' and json_type(context,'$.egressFallback') is not null;`,
  `alter table remote_grants add column ended text;
   create index remote_grants_recent on remote_grants(user_id,revoked_at) where ended is not null;
   create index remote_grant_candidates on member_capability_overrides(capability,user_id)
     where capability in ('remote.view','remote.operate') and revoked=0 and effect='allow';`,
  // How many tool calls a run made over the cloud HTTP path, and its last error (agents/cloud-tools.ts).
  `create table cloud_tool_usage (
     run_id text primary key references runs(id) on delete cascade, calls integer not null, errors integer not null default 0,
     last_error text, at text not null
   );
   create index cloud_tool_usage_at on cloud_tool_usage(at);`,
  // The unified progress view (agents/progress.ts): the runs and conversations of an item, token usage, review checks, who took a change item over.
  `create index if not exists progress_runs_item on runs(json_extract(input,'$.itemId'),created_at desc) where json_extract(input,'$.itemId') is not null;
   create index if not exists progress_thread_item on conversations(json_extract(settings,'$.itemId')) where json_extract(settings,'$.itemId') is not null;
   create index if not exists progress_board_item on runs(json_extract(output,'$.turnContext.item.id'),created_at desc) where json_extract(output,'$.turnContext.item.id') is not null;
   create index if not exists progress_tokens on run_events(run_id,seq desc) where type='usage' and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer';`,
  `create index if not exists progress_review_checks on run_events(run_id,json_extract(data,'$.check'))
     where json_extract(data,'$.phase')='reviewer';`,
  `create table if not exists code_task_run_history (
     work_id text not null, seq integer not null, run_id text not null,
     primary key(work_id, seq, run_id),
     foreign key(work_id, seq) references code_tasks(work_id, seq) on delete cascade
   );
   create trigger if not exists code_task_reassigned after update of coder_run on code_tasks
   when old.coder_run is not null and old.coder_run is not new.coder_run begin
     insert into code_task_run_history(work_id,seq,run_id) values(old.work_id,old.seq,old.coder_run)
       on conflict(work_id,seq,run_id) do nothing;
   end;`,
  `create index progress_code_takeovers on run_events(run_id)
     where type='status' and json_extract(data,'$.text') glob '这一轮做 T*';`,
  FLOW_SIGNAL_INDEXES,
  `update item_stages as s set control=json_set(control,'$.runnerDeadline',
      (select round((julianday(s.entered_at)-2440587.5)*86400000 + json_extract(d.value,'$.budget.minutes')*60000)
       from item_flows f,json_each(f.definition,'$.stages') d where f.item_id=s.item_id and json_extract(d.value,'$.id')=s.stage_id))
     where state='doing' and exists(select 1 from runs r where r.id=s."by" and r.kind='flow-runner');
   create index flow_runner_deadlines on item_stages(json_extract(control,'$.runnerDeadline'))
     where state='doing' and json_extract(control,'$.reported') is not 1;`,
  `create unique index if not exists peer_work_attempt on runs(json_extract(input,'$.pair'),json_extract(input,'$.request.key'))
     where kind='peer-work';`,
  `create table if not exists board_peer_polls (
     run_id text primary key, task_id text not null, device text not null, remote_run text,
     seen_at text not null, next_at text not null, deadline text not null
   );
   create index if not exists board_peer_due on board_peer_polls(next_at);`,
  `create index if not exists spaces_with_skills on spaces(id) where instr(settings, '"skills"') > 0;`,
  `create index if not exists memories_unembedded on memories(space_id) where status = 'active' and embedding is null;
   create index if not exists memories_embedded on memories(status, space_id) where embedding is not null;`,
  `alter table listen_problems add column source_spaces text;`,
  `create index rules_full_access on rules(id,name) where instr(json(actions), '"fullAccess":true') > 0;`,
  `create table credential_kinds(kind text primary key, plugin text not null, declaration text not null);
   create table credential_holds(
     user_id text not null, kind text not null, state text not null default 'none',
     account_name text, expires_at real, refresh_at real, check_day text not null default '',
     checked_at text, sharing text not null, notified text not null default '{}',
     last_used_at text, error text, provision text, supplied_backends text not null default '[]',
     primary key(user_id,kind)
   );
   create index credential_refresh_due on credential_holds(refresh_at) where state='logged-in';
   create index credential_check_due on credential_holds(check_day,user_id,kind);
   create index credential_lenders on credential_holds(kind,state,last_used_at desc);
   create table credential_onboarding(user_id text primary key, notified_at text not null);`,
  `create table credential_access(
     kind text not null, resource text not null, user_id text not null references users(id) on delete cascade,
     allowed integer not null check(allowed in (0,1)), observed_at text not null, source text not null,
     apply_url text, apply_at text, primary key(kind,resource,user_id)
   );
   create index credential_access_resource on credential_access(resource,kind,observed_at desc);`,
  `create table credential_run_grants(
     root text not null references runs(id) on delete cascade, requester text not null, holder text not null,
     kind text not null, resource text not null, primary key(root,requester,holder,kind,resource)
   );
   -- A chat can dispatch several independent tasks. A continued coding round points
   -- to its own task even when its parent_id still points to the originating chat.
   create view credential_task_runs as
     select r.id, r.status, r.title, (with recursive lineage(id,kind,parent,continued,depth) as (
       select r.id,r.kind,r.parent_id,json_extract(r.input,'$.continueFrom'),0
       union all
       select p.id,p.kind,p.parent_id,json_extract(p.input,'$.continueFrom'),l.depth+1
       from lineage l join runs p on p.id=coalesce(l.continued,l.parent)
       where l.depth<100 and (l.continued is not null or p.kind!='ask' or l.kind='ask')
     ) select id from lineage order by depth desc limit 1) root from runs r;
   create trigger credential_grant_end after update of status on runs
     when new.status in ('done','failed','cancelled') and exists(select 1 from credential_run_grants) begin
       delete from credential_run_grants where root=(select root from credential_task_runs where id=new.id)
         and root not in (select root from credential_task_runs where status in ('queued','running'));
     end;
   create index credential_ask_expiry on asks(json_extract(context,'$.expiresAt'))
     where status='pending' and json_extract(context,'$.handler')='credential-confirm';
   create index card_ask_id on card_interactions(json_extract(payload,'$.askId')) where purpose='ask';
   create index credential_application on credential_access(kind,resource,apply_at desc);`,
  // A rule's agent may switch to members who agreed to it (rules/run-as.ts).
  `create table rule_run_as(rule_id text not null, user_id text not null, status text not null, reason text, ask_id text,
     updated_at text not null, primary key(rule_id, user_id));`,
  // A study finding can be closed as fixed (and by what), keeps its first wording when someone
  // re-describes it, and a trial names the features of the study's list it covers (studies/store.ts).
  `alter table study_findings add column fixed_at text;
   alter table study_findings add column fixed_note text not null default '';
   alter table study_findings add column revised text;
   alter table study_trials add column features text not null default '[]';`,
  // A study's fix queue (studies/fix-queue.ts) and the AI its changes are coded and reviewed with.
  `alter table study_findings add column fix_queued_at text;
   alter table study_findings add column fix_note text not null default '';
   alter table study_scopes add column fix_ai text not null default '{}';`,
];
