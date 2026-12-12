export const v223To279: readonly string[] = [
  // 无集的 Mock 对话也能按当前对话取提议，不扫描其他集的历史。
  `create index mock_proposals_conversation on mock_proposals(conversation_id,status,id);`,
  // What 整理 found in a batch, line by line, and what it learned about chats and people
  // (docs/v2/context/source-findings.md; sources/findings.ts, sources/profiles.ts). A correction is a new row:
  // the old one gets superseded_at / superseded_by; a retraction is a row with retracted = 1.
  `create table source_findings (
     id text primary key,                      -- sf…
     source_id text not null,
     chat_id text,                             -- from lark_messages of the cited lines (the host, not the model)
     thread_id text,
     kind text not null,                       -- progress | decision | deadline | blocker | result | ask | owner_reply | info
     item_id text,
     topic text,
     summary text not null,
     refs text not null default '[]',          -- ["src:<id>#L1-L3", …]
     people text not null default '[]',        -- [{id, name, role}]
     run_id text,
     "by" text not null,                       -- the role or profile of the run, or user:<id>
     reason text,                              -- why a revision or retraction was made
     retracted integer not null default 0,
     revises text,
     superseded_at text,
     superseded_by text,
     created_at text not null,
     updated_at text not null                  -- changes when the row is superseded (pulls take the newer)
   );
   create index source_findings_item on source_findings(item_id, created_at) where item_id is not null;
   create index source_findings_source on source_findings(source_id, created_at);
   create index source_findings_chat on source_findings(chat_id, created_at) where chat_id is not null;
   create index source_findings_revises on source_findings(revises) where revises is not null;
   create table profile_facts (
     id text primary key,                      -- pf…
     subject text not null,                    -- chat:<chat_id> | person:<email or open_id>
     aspect text not null,                     -- chat: purpose kind topic driver; person: role works_on key_in
     topic text,
     text text not null,
     refs text not null default '[]',
     run_id text,
     "by" text not null,
     reason text,
     retracted integer not null default 0,
     revises text,
     superseded_at text,
     superseded_by text,
     stale_at text,
     created_at text not null,
     updated_at text not null
   );
   create index profile_facts_subject on profile_facts(subject, aspect, updated_at);
   create index profile_facts_revises on profile_facts(revises) where revises is not null;`,
  // 事项收尾 judges the 整理结果 about an item once each (src/context/items/changes/expiry.ts): the ids already looked at.
  `alter table item_checks add column findings text not null default '[]';`,
  // A member reads the groups they speak in beyond the space each is filed in (auth/chat-readers.ts): their messages by sender.
  `create index lark_messages_sender on lark_messages(sender_id, chat_id, create_ms);
   create index if not exists lark_doc_links_chat on lark_doc_links(chat_id);`,
  // Who can see what in Feishu, kept up in the background (auth/lark-readers-sync.ts): a group's members as last
  // listed, whether each group could be listed, and whether a document is open to the whole company by link.
  `create table lark_chat_members (
     chat_id text not null,
     user_id text not null,
     since_ms integer,                          -- where their history starts, when their own connection told; null: all of it
     since_checked integer not null default 0,
     listed_at text not null,
     primary key (chat_id, user_id)
   );
   create index lark_chat_members_user on lark_chat_members(user_id);
   create table lark_chat_member_sync (chat_id text primary key, checked_at text not null, ok integer not null, error text);
   create table lark_doc_public (
     token text primary key,
     obj_type text not null,
     link_share text,
     open integer not null default 0,           -- readable by the whole company by link
     checked_at text not null,
     ok integer not null,
     error text
   );`,
  // A group several people capture is kept once per space; its messages are read by one 整理 (sources/chat-copies.ts): which run read each.
  `create table chat_reads (
     chat_id text not null,
     message_id text not null,
     source_id text not null,                   -- the copy that reads it
     run_id text,                               -- the run that read it; null: that copy's 整理 has not yet
     at text not null,
     primary key (chat_id, message_id)
   );
   create index chat_reads_run on chat_reads(run_id);`,
  // What a person works on points at the item or work line it is (sources/profiles.ts): over once that item is.
  `alter table profile_facts add column item_id text;
   create index profile_facts_item on profile_facts(item_id) where item_id is not null;`,
  // What is worth keeping from an answered task, a settled item, a data lookup or a document that defines
  // a data object (wiki/distill.ts): nominated by the sweep or the item role, written by the Wiki roles.
  `create table distill_nominations (
     id text primary key,
     kind text not null,                        -- case / knowledge / experience / data
     conclusion text not null,
     why text not null default '',
     space_id text not null,                    -- where it is to be written
     origin_space text,                         -- where the material is
     task_id text, item_id text, finding_id text, query_id text,
     topic text not null default '',            -- what batches go by: the task's kind or topic, a data object
     object text,                               -- data: the object as named
     corrected integer not null default 0,
     wrong text,                                -- corrected: what was wrong at the time
     refs text not null default '[]',
     existing text not null default '{}',       -- what the runs wrote then: {memories, pages, files}
     status text not null default 'pending',    -- pending / written / merged / rejected / owner
     note text not null default '',
     result text not null default '[]',         -- page:<space>/<slug>, mem:<id>, src:<id>
     batch_run text, write_run text, tries integer not null default 0,
     origin text not null default 'sweep',      -- sweep / backfill / item / queries / ingest
     "by" text, run_id text,
     created_at text not null, updated_at text not null, written_at text
   );
   create index distill_nominations_status on distill_nominations(status, space_id, kind);
   create index distill_nominations_task on distill_nominations(task_id) where task_id is not null;
   create unique index distill_nominations_query on distill_nominations(query_id) where query_id is not null;
   create unique index distill_nominations_finding on distill_nominations(finding_id) where finding_id is not null;
   alter table reply_tasks add column nominated_at text;
   -- What a run behind a later corrected task had written, sent back once to its reviewer: mem:<id> / page:<space>/<slug>.
   create table distill_rechecks (target text primary key, task_id text not null, run_id text, at text not null);
   -- Work files filed as process records (sources/work.ts): what each change was, so it can be undone.
   create table work_record_changes (
     id integer primary key autoincrement, source_id text not null, at text not null,
     before text not null, after text not null, undone_at text
   );
   create index work_record_changes_source on work_record_changes(source_id);`,
  // The host's own search for chats (removed 2026-12-02) kept a row for every chat it had looked at, in the
  // same state as a chat the item follows, and wrote "开始跟进会话" on the timeline for the ones it linked.
  // Rows for a chat that is not among the item's materials go, and so do those lines once their chat is
  // no longer on the item (the owner took it out, or it was never more than looked at).
  `delete from item_chat_follow where state = 'active'
     and not exists (select 1 from item_materials m join sources s on s.id = m.ref and s.kind = 'chat'
       where m.item_id = item_chat_follow.item_id and m.kind = 'source'
         and (s.uri = 'lark:' || item_chat_follow.chat_id or s.uri glob 'lark:' || item_chat_follow.chat_id || '@*'))
     and not exists (select 1 from item_materials m join conversations c on c.id = m.ref
       where m.item_id = item_chat_follow.item_id and m.kind = 'conversation'
         and (c.external_id = item_chat_follow.chat_id or c.external_id glob item_chat_follow.chat_id || '#*'));
   delete from item_changes where origin = 'context' and json_array_length(refs) > 0
     and (summary like '开始跟进会话「%' or summary like '重新跟进会话「%')
     and not exists (select 1 from json_each(item_changes.refs) r
       join sources s on s.id = substr(r.value, 5, case when instr(r.value, '#') > 0 then instr(r.value, '#') - 5 else length(r.value) end)
       join item_chat_follow f on f.item_id = item_changes.item_id and f.state != 'removed'
         and (s.uri = 'lark:' || f.chat_id or s.uri glob 'lark:' || f.chat_id || '@*'));`,
  // Learning from the agent's reports about failed commands (agents/command-learning.ts): reports waiting for
  // proof (a day), the examples proved by what happened next, and the owner's answer on changing a plugin's rules.
  `create table command_trouble_reports(
     id text primary key, plugin text not null, program text not null, words text not null default '', kind text not null,
     pattern text not null, excerpt text not null, apply_prefix text, args_hash text not null, holder text not null,
     run_id text, why text not null default '', created_at text not null
   );
   create index command_trouble_reports_command on command_trouble_reports(plugin, program, args_hash);
   create table learned_command_troubles(
     id text primary key, plugin text not null, program text not null, words text not null default '', kind text not null,
     pattern text not null, excerpt text not null, apply_prefix text, run_id text, evidence text not null default '',
     created_at text not null, confirmed_at text not null, hits integer not null default 0, last_hit_at text,
     misses integer not null default 0, disabled integer not null default 0, disabled_at text, disabled_why text,
     covered_at text, proposal_id text, unique(plugin, program, kind, pattern)
   );
   create table command_trouble_proposals(
     id text primary key, plugin text not null, ask_id text, run_id text, examples text not null, repo text,
     state text not null, created_at text not null, updated_at text not null
   );
   create index command_trouble_proposals_plugin on command_trouble_proposals(plugin, created_at);`,
  // A case can keep a whole conversation segment; existing single-turn cases remain independent.
  `alter table eval_cases add column turns text not null default '[]';
   drop index eval_cases_run;
   create unique index eval_cases_run on eval_cases(base_run_id) where kind = 'ask' and base_run_id is not null and status != 'deleted';
   create index runs_eval_conversation on runs(json_extract(input, '$.conversationId'), created_at);
   alter table eval_results add column turns integer not null default 1;
   update eval_results set turns = 0 where run_id is null;
   alter table eval_results add column resolved_at integer;
   alter table eval_results add column resolution_checked integer not null default 0;`,
  // A nomination says what it changes (an existing entry, page, memory or skill, or new) and how, so the
  // writer checks and edits instead of investigating again; leads (data lookups recorded before this, and
  // definitions 整理 found) are looked into by the lead check before anything is nominated (wiki/distill.ts).
  `alter table distill_nominations add column target text;
   alter table distill_nominations add column detail text not null default '';
   create index distill_nominations_target on distill_nominations(target) where target is not null;
   create table distill_leads (
     id text primary key,
     kind text not null,                        -- query (data_queries) / finding (source_findings of kind definition) / file (a work file)
     ref_id text not null,
     space_id text not null,
     object text not null default '',
     created_at text not null,
     run_id text,                               -- the check run that has it
     tries integer not null default 0,
     outcome text,                              -- nominated / covered / not_definition / unclear / skipped
     note text not null default '',
     nomination text,
     settled_at text
   );
   create unique index distill_leads_ref on distill_leads(kind, ref_id);
   create index distill_leads_open on distill_leads(space_id, created_at) where outcome is null;`,
  // A check run that failed (the AI broke off) does not count as having said nothing about its leads.
  `alter table distill_leads add column failures integer not null default 0;`,
  `create table incidents (
     id text primary key, area text not null, code text not null, severity text not null,
     message text not null, fingerprint text not null, run_id text, space_id text, user_id text,
     detail text, count integer not null default 1, first_at text not null, last_at text not null
   );
   create index incidents_fingerprint on incidents(area,code,fingerprint,last_at desc);
   create index incidents_last on incidents(last_at desc,id);
   create index incidents_area_last on incidents(area,last_at desc);`,
  // Local observations; the first-hit summary survives the thirty-day detail log.
  `create table search_log (
     id text primary key, at text not null, run_id text not null, user_id text not null,
     purpose text not null check(purpose = 'answer'), query text not null, query_hash text not null,
     spaces integer, results text not null default '[]', top_score real,
     opened text not null default '[]', cited text not null default '[]', opened_other integer not null default 0
   );
   create index search_log_run on search_log(run_id);
   create index search_log_at on search_log(at);
   create table search_seen (ref text primary key, space_id text not null, first_at text not null);
   create index search_seen_first on search_seen(first_at);
   create trigger search_log_seen after insert on search_log begin
     insert or ignore into search_seen(ref, space_id, first_at)
       select distinct json_extract(value, '$.ref'), json_extract(value, '$.space'), new.at from json_each(new.results);
   end;
   create index reply_tasks_run on reply_tasks(run_id);
   alter table pages add column created_at text;
   update pages set created_at = updated_at;
   create trigger pages_created_at after insert on pages when new.created_at is null begin
     update pages set created_at = new.updated_at where id = new.id;
   end;`,
  `create index sources_definitions on sources(space_id, captured_at, id, title)
     where kind = 'work' and deleted_at is null and uri like 'work/数据/口径/%';`,
  // Questions stay in page frontmatter; this column is its searchable cache. Rebuild in bounded batches after startup.
  `alter table pages add column asks text not null default '[]';
   alter table memories add column asks text not null default '[]';
   insert into kv(key,value) values('asks_fts_cursor','');`,
  // Derived question vectors follow their owners through ordinary writes, imports and deletes.
  `create table ask_vectors (
     id integer primary key, target_type text not null, target_id text not null, space_id text not null,
     ask text not null, embedding blob, unique(target_type,target_id,ask)
   );
   create index ask_vectors_pending on ask_vectors(space_id,id) where embedding is null;
   create index ask_vectors_embedded on ask_vectors(space_id,target_type,target_id) where embedding is not null;
   create trigger asks_pages_insert after insert on pages begin
     delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_each(new.asks));
     update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
     insert or ignore into ask_vectors(target_type,target_id,space_id,ask) select 'page',new.id,new.space_id,value from json_each(new.asks);
   end;
   create trigger asks_pages_update after update of asks,space_id on pages begin
     delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_each(new.asks));
     update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
     insert or ignore into ask_vectors(target_type,target_id,space_id,ask) select 'page',new.id,new.space_id,value from json_each(new.asks);
   end;
   create trigger asks_pages_delete after delete on pages begin
     delete from ask_vectors where target_type='page' and target_id=old.id;
   end;
   create trigger asks_memories_insert after insert on memories begin
     delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_each(new.asks));
     update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
     insert or ignore into ask_vectors(target_type,target_id,space_id,ask) select 'memory',new.id,new.space_id,value from json_each(new.asks);
   end;
   create trigger asks_memories_update after update of asks,space_id on memories begin
     delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_each(new.asks));
     update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
     insert or ignore into ask_vectors(target_type,target_id,space_id,ask) select 'memory',new.id,new.space_id,value from json_each(new.asks);
   end;
   create trigger asks_memories_delete after delete on memories begin
     delete from ask_vectors where target_type='memory' and target_id=old.id;
   end;
   insert or replace into kv(key,value) values('asks_fts_cursor','');`,
  // An owner's UPSERT overrides OR IGNORE inside its triggers. Only insert missing questions.
  ["pages", "memories"].flatMap(table => ["insert", "update"].map(event => {
    const type = table === "pages" ? "page" : "memory";
    return `drop trigger asks_${table}_${event};
      create trigger asks_${table}_${event} after ${event === "insert" ? "insert" : "update of asks,space_id"} on ${table} begin
        delete from ask_vectors where target_type='${type}' and target_id=new.id and ask not in (select value from json_each(new.asks));
        update ask_vectors set space_id=new.space_id where target_type='${type}' and target_id=new.id;
        insert into ask_vectors(target_type,target_id,space_id,ask)
          select '${type}',new.id,new.space_id,value from json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='${type}' and v.target_id=new.id and v.ask=q.value);
      end;`;
  })).join("\n"),
  `create index page_links_to on page_links(to_id);`,
  `create table pair_notes (
    id text primary key, at text not null, run_id text not null, scout_run_id text not null,
    conversation_id text not null, ref text not null, why text not null,
    state text not null check(state in ('delivered','late','seen','dropped')),
    delivered_at text, opened integer not null default 0, cited integer not null default 0,
    changed integer not null default 0,
    unique(run_id, ref)
  );
  create index pair_notes_at on pair_notes(at);
  create index pair_notes_scout on pair_notes(scout_run_id);
  create index pair_notes_conversation on pair_notes(conversation_id, at);`,
  `create index pages_without_asks on pages(space_id) where asks='[]';
   create index memories_without_asks on memories(space_id,valid_from,valid_to) where asks='[]' and status='active';`,
  `alter table distill_leads add column miss text not null default '{}';
   create index distill_leads_kind_created on distill_leads(kind,created_at);
   create index distill_leads_kind_settled on distill_leads(kind,settled_at);
   create index search_log_hash_at on search_log(query_hash,at);`,
  `create table pair_checks (
    id text primary key, at text not null, run_id text not null, check_run_id text not null,
    conversation_id text not null, item integer not null check(item between 1 and 5),
    result text not null check(result in ('yes','no','na')), gap text not null, basis text not null,
    severity text check(severity in ('must','minor')),
    state text not null check(state in ('delivered','late','dropped','passed')),
    delivered_at text, changed integer check(changed in (0,1)), unique(check_run_id,item)
  );
  create index pair_checks_run on pair_checks(run_id,item);
  create index pair_checks_at on pair_checks(at);
  create index pair_checks_check on pair_checks(check_run_id);`,
  `create table web_usage (
     provider text not null, date text not null, calls integer not null default 0,
     estimated_usd real not null default 0, last_error text, error_at text,
     primary key (provider,date)
   );`,
  `create table web_research_tasks (
    id text primary key, provider text not null, remote_id text, question text not null,
    depth text not null, domains text not null default '[]', space_id text not null,
    user_id text not null, run_id text, thread_id text, target text not null,
    status text not null, estimated_usd real not null, created_at text not null,
    updated_at text not null, expires_at text not null, next_poll_at text not null,
    report_id text, error text, delivered_at text
   );
   create index web_research_due on web_research_tasks(status,next_poll_at);
   create index web_research_user_created on web_research_tasks(user_id,created_at);
   create index web_research_month on web_research_tasks(created_at);
   create index web_research_delivery on web_research_tasks(updated_at) where delivered_at is null and status in ('completed','failed','timeout');`,
  `create index web_research_run_delivery on web_research_tasks(run_id,delivered_at);`,
  `alter table web_research_tasks add column delivery_cancelled_at text;
   alter table web_research_tasks add column delivery_error text;
   alter table web_research_tasks add column next_delivery_at text not null default '';
   drop index web_research_delivery;
   create index web_research_delivery on web_research_tasks(next_delivery_at,updated_at)
     where delivered_at is null and delivery_cancelled_at is null and status in ('completed','failed','timeout');`,
  `create table pair_looks (
    id text primary key, at text not null, run_id text not null, look_no integer not null,
    watch_run_id text unique, conversation_id text not null, elapsed_ms integer not null, tool_calls integer not null,
    signals text not null, verdict text check(verdict in ('ok','nudge','ask-owner')),
    text text not null default '', suggestion text not null default '', basis text not null default '', options text not null default '[]',
    state text not null default 'recorded' check(state in ('recorded','queued','delivered')),
    delivered_at text, ask_id text, owner_choice text check(owner_choice in ('continue','suggestion','stop')),
    skip_reason text, skip_detail text, unique(run_id,look_no)
  );
  create index pair_looks_at on pair_looks(at);
  create index pair_looks_watch on pair_looks(watch_run_id);`,
  `alter table session_cleanup add column user_id text not null default 'owner';`,
  `alter table session_cleanup add column reply_id text;
   alter table session_cleanup add column reply_run_id text;
   create index session_cleanup_session on session_cleanup(session_id);
   create index audit_events_action_target on audit_events(action,target,id);`,
  // Citation anchors (sources/cite-anchors.ts): each `src:<id>#La-Lb` a material cites, the passage
  // it pointed at and where that passage is now. `space_id`: the space the citation answers to (an
  // index's copies: their repository), kept for reading it after the source is gone.
  `create table cite_anchors (
    holder text not null, source_id text not null, line_start integer not null, line_end integer not null,
    space_id text, quote text not null default '', quote_hash text not null default '',
    version text, snapshot text, truncated integer not null default 0,
    cur_start integer, cur_end integer, state text not null default 'same' check(state in ('same','moved','changed','gone')),
    checked_at text not null, created_at text not null,
    primary key (holder, source_id, line_start, line_end)
  );
  create index cite_anchors_source on cite_anchors(source_id);`,
  // Anchors made afterwards for materials written before anchors existed (sources/cite-backfill.ts):
  // backfill | git-backfill | git-repair; null for those made when the material was saved.
  `alter table cite_anchors add column origin text;`,
  `create table pair_doubles (
    run_id text primary key, at text not null, conversation_id text not null,
    second_run_id text, second_ai text, merge_run_id text,
    result text not null check(result in ('running','merged','first','cancelled')), reason text, detail text,
    agreed integer, one_sided integer, conflicts integer, resolved integer, unresolved integer, wait_ms integer
  );
  create index pair_doubles_at on pair_doubles(at);
  create index pair_doubles_second on pair_doubles(second_run_id);
  create index pair_doubles_merge on pair_doubles(merge_run_id);`,
  `alter table agent_hosts add column ai text;`,
  `alter table agent_hosts add column relay_hash text;`,
  // A member's routine runs of the day, counted per person against the owner's cap (items/member-routine.ts):
  // only those runs carry `routine` in their input.
  `create index runs_routine on runs(user_id, created_at) where json_extract(input, '$.routine') is not null;`,
  // A matter's 关注 belongs to the person whose matter it is (channels/listen.ts saveContext): those of
  // members' lines were saved as the owner's.
  `update listen_contexts set user_id = coalesce((select coalesce(items.user_id, 'owner') from items where items.id = listen_contexts.item_id), user_id)
     where kind = 'item' and item_id is not null;`,

  // Who a flow stage waits on now when it is a named person's (loops/flows/people.ts): theirs to do (`by: person`)
  // or to let start (`gate: person`). Their 等我的 and daily card read it by this index.
  `alter table item_stages add column assignee text;
  create index person_stages on item_stages(assignee);`,
  // A document several people keep a copy of is read once per version, as a group's messages are
  // (sources/doc-copies.ts): which copy reads each version, and the run that read it.
  `create table source_reads (
     origin_key text not null,
     version text not null,                     -- the platform's revision, else the text's hash
     source_id text not null,                   -- the copy that reads it
     run_id text,                               -- the run that read it; null: that copy's 整理 has not yet
     at text not null,
     primary key (origin_key, version)
   );
   create index source_reads_run on source_reads(run_id);`,
  // A line several people follow (items/people.ts, docs/v2/context/team-work.md 第 5 节): one row per person on a
  // top-level item — their role in a sentence, the changes they care about, and the line's word on what is
  // theirs (`part`, written by the look at the line only when it changed). `muted`: they get no notices.
  `create table item_people (
     item_id text not null,
     user_id text not null,
     role text not null default '',
     focus text not null default '{}',          -- {"types":[…],"words":[…],"note":"…"}
     added_by text not null,                    -- who added them: a person's id, 'agent', or 'join'
     added_at text not null,
     muted integer not null default 0,
     part text,
     part_at text,
     part_run text,
     updated_at text not null,
     primary key (item_id, user_id)
   );
   create index item_people_user on item_people(user_id);
   -- An item of someone's that the host or a 整理 put on a shared line (items/shared-lines.ts): hung where it
   -- was, moved into the line's space and hung, or only noted on the line as theirs too (mode linked).
   -- What it was before, so “不是同一件事” puts it back.
   create table line_joins (
     id text primary key,
     line_id text not null,
     item_id text not null,
     user_id text not null,
     mode text not null,                        -- hung / moved / linked
     from_space text,
     from_parent text,
     basis text not null default '',
     actor text not null,                       -- host / agent / user
     auto integer not null default 0,
     run_id text,
     at text not null,
     undone_at text,
     updated_at text not null
   );
   create index line_joins_line on line_joins(line_id);
   create index line_joins_item on line_joins(item_id);`,
  // The program a recorded session was created with (agents/session-cleanup.ts): a backend whose other
  // settings changed since still cleans it up, one now started as another program does not. The cleanups
  // that gave up only because those other settings changed go back in line.
  `alter table session_cleanup add column command text;
   update session_cleanup set attempts = 0, failed_at = null, failure_reason = null
     where transport = 'acp' and failure_reason like '创建时使用的后端配置已变更或移除%';`,
  // Reader synchronization scans only live documents, ordered or looked up by their Feishu token.
  `create index if not exists sources_doc_token on sources(json_extract(meta, '$.documentId')) where kind = 'doc' and deleted_at is null;`,
  // Proposed changes to a design spec in library/_uidesign (loops/uidesign/spec-proposals.ts): one change each,
  // with what the item looked like when proposed (guard), accepted into the spec's files or rejected.
  `create table uidesign_spec_proposals (
     id text primary key,
     spec text not null,
     space_id text not null references spaces(id) on delete cascade,
     file text not null,
     kind text not null,
     target text not null,
     change text not null,
     reason text not null,
     evidence text not null default '[]',
     guard text not null,
     status text not null default 'pending',
     created_by text not null,
     run_id text,
     conversation_id text,
     created_at text not null,
     decided_by text,
     decided_at text,
     decision_note text,
     commit_hash text
   );
   create index uidesign_spec_proposals_spec on uidesign_spec_proposals(spec, status, created_at);
   create index uidesign_spec_proposals_space on uidesign_spec_proposals(space_id, status, created_at);`,
  // Previews opened by path on the preview port (agents/preview-access.ts, docs/v2/loops/coding/preview.md): what a
  // preview id was started from, so a link still opens it after it stopped for being idle or omem
  // restarted; and the key links people made for those who have no account.
  `create table preview_records (
     id text primary key,
     run_id text not null,
     space_id text not null,
     name text not null,
     base text not null default '',             -- /pv/<id>/ when it was opened by path, else ''
     started_at text not null,
     ended_at text,
     end_kind text                              -- idle / omem: opening the link starts it again
   );
   create table preview_keys (
     id text primary key,
     preview_id text not null,
     key_hash text not null unique,
     label text not null default '',
     created_by text not null,
     created_at text not null,
     expires_at text not null,
     revoked_at text,
     revoked_by text
   );
   create index preview_keys_preview on preview_keys(preview_id);`,
  // The design assistant's briefs (loops/uidesign/briefs.ts): one per uidesign_brief call, with the designer's
  // card and what came of it; covered, lead_ms and overturned are what the data page will count.
  `create table if not exists uidesign_briefs (
     id text primary key,
     space_id text not null,
     run_id text,
     conversation_id text,
     chat_id text,
     asked_by text not null,
     item_id text,
     designer text not null,
     requester text not null,
     title text not null,
     covered text not null,
     pattern text,
     decide text,
     body text not null,
     status text not null,
     ask_id text,
     overturned integer not null default 0,
     decision text,
     asked_at text,
     lead_ms integer,
     created_at text not null,
     updated_at text not null,
     decided_at text
   );
   create index if not exists uidesign_briefs_space on uidesign_briefs(space_id, created_at);
   create index if not exists uidesign_briefs_created on uidesign_briefs(created_at);
   create index if not exists uidesign_briefs_conversation on uidesign_briefs(conversation_id, title);`,
  // Interface checks (loops/uidesign/checks.ts): one row per check (a source check of a task or a run, a page
  // check of a probe), its findings beside it. A finding's status carries over to the next check of the
  // same target (`target`) by its finding id, so an ignored one stays ignored.
  `create table if not exists uidesign_checks (
     id text primary key,
     space_id text not null,
     run_id text,
     work_id text,
     task_seq integer,
     kind text not null,
     target text not null,
     scene text,
     spec text,
     probe_id text,
     outcome text not null,
     summary text not null,
     created_by text not null,
     created_at text not null
   );
   create index if not exists uidesign_checks_space on uidesign_checks(space_id, created_at);
   create index if not exists uidesign_checks_target on uidesign_checks(target, created_at);
   create index if not exists uidesign_checks_work on uidesign_checks(work_id, created_at);
   create table if not exists uidesign_findings (
     id text primary key,
     check_id text not null,
     space_id text not null,
     finding_id text not null,
     rule text not null,
     layer text not null,
     level text not null,
     node text,
     file text,
     line integer,
     expected text,
     actual text,
     delta real,
     fix text,
     shot text,
     status text not null,
     note text,
     status_by text,
     status_at text,
     updated_at text not null
   );
   create index if not exists uidesign_findings_check on uidesign_findings(check_id, level);
   create index if not exists uidesign_findings_space on uidesign_findings(space_id, status, updated_at);`,
  // Prototypes made in a business repository (loops/uidesign/protos/index.ts): one row per prototype, its branch
  // proto/<id> in a leased workspace (held by `holder_run_id`), the prototyper's latest run and session;
  // one row per version handed in, with its commit, scenes, screenshots and the checks' summary.
  `create table if not exists uidesign_protos (
     id text primary key,
     space_id text not null,
     repo_space_id text not null,
     title text not null,
     request text not null,
     created_by text not null,
     conversation_id text,
     item_id text,
     brief_id text,
     designer text,
     carrier text not null,
     branch text not null,
     base text,
     status text not null,
     version integer not null default 0,
     confirmed_version integer,
     preview_id text,
     holder_run_id text,
     run_id text,
     session_id text,
     handoff text,
     created_at text not null,
     updated_at text not null
   );
   create index if not exists uidesign_protos_space on uidesign_protos(space_id, status, updated_at);
   create index if not exists uidesign_protos_repo on uidesign_protos(repo_space_id, status);
   create index if not exists uidesign_protos_run on uidesign_protos(run_id);
   create index if not exists uidesign_protos_holder on uidesign_protos(holder_run_id);
   create table if not exists uidesign_proto_versions (
     id text primary key,
     proto_id text not null,
     seq integer not null,
     commit_sha text not null,
     run_id text,
     note text not null,
     scenes text not null,
     checks text not null,
     files text not null,
     failing integer not null default 0,
     ask_ids text,
     confirmed_by text,
     confirmed_at text,
     created_at text not null,
     updated_at text not null
   );
   create unique index if not exists uidesign_proto_versions_seq on uidesign_proto_versions(proto_id, seq);`,
  // A prototype's completion (loops/uidesign/protos/promote.ts): confirmed → migrated → integrated → gated, each
  // with who, when and on what grounds; and the delegation that turns it into production code.
  `alter table uidesign_protos add column stage text;
   alter table uidesign_protos add column stages text;
   alter table uidesign_protos add column promote text;
   alter table uidesign_protos add column promote_run_id text;
   create index if not exists uidesign_protos_promote on uidesign_protos(promote_run_id);`,
  // Comments on a prototype (loops/uidesign/comments.ts): numbered per prototype, at a version and scene,
  // where on the page (selector, the element's text and box, the viewport; all may be missing), who
  // (a user, or a key link's holder with the name they gave), from where, and how far it got: open,
  // doing (handed to the prototyper in a batch, `batch_run`), done (`fixed_in` the version), dropped.
  // A prototype is found by its preview (the preview page's comments).
  `create table if not exists uidesign_comments (
     id text primary key,
     proto_id text not null,
     space_id text not null,
     seq integer not null,
     version integer not null,
     scene text,
     selector text,
     anchor text,
     shot_id text,
     body text not null,
     images text not null default '[]',
     author_user text,
     author_key text,
     author_name text not null,
     source text not null,
     status text not null default 'open',
     batch_run text,
     fixed_in integer,
     reply text,
     reply_at text,
     created_at text not null,
     updated_at text not null
   );
   create unique index if not exists uidesign_comments_seq on uidesign_comments(proto_id, seq);
   create index if not exists uidesign_comments_status on uidesign_comments(proto_id, status);
   create index if not exists uidesign_protos_preview on uidesign_protos(preview_id);`,
  // Comparison checks (loops/uidesign/compare-check.ts): what a page was compared against (`baseline`: a
  // probe, a Figma node, a confirmed prototype version's scene) and the baseline's own probe. Node
  // pairs people gave between a baseline and a page (path and root selector) are kept and used again.
  `alter table uidesign_checks add column baseline text;
   alter table uidesign_checks add column baseline_probe_id text;
   create table if not exists uidesign_pairs (
     id text primary key,
     space_id text not null,
     baseline text not null,
     page text not null,
     root text not null,
     pairs text not null,
     created_by text not null,
     created_at text not null,
     updated_by text not null,
     updated_at text not null
   );
   create unique index if not exists uidesign_pairs_key on uidesign_pairs(space_id, baseline, page, root);
   create index if not exists uidesign_pairs_space on uidesign_pairs(space_id, updated_at);`,
  // A style patch on a comment (loops/uidesign/patches.ts): values tweaked on the preview page, kept as JSON
  // (selector, element text, each property's old and new value and token); the prototyper writes it back.
  `alter table uidesign_comments add column patch text;`,
  `create table operation_facts (
    plugin text not null, op text not null, effect text check(effect in ('read','write')),
    label text, why text, source text, by text, ask_id text, run_id text,
    seen integer not null default 0, last_seen_at text, hits integer not null default 0, last_hit_at text,
    created_at text not null, updated_at text not null,
    primary key (plugin, op)
  );`,
  // Folders the owner once decided a sandbox may mount (agents/sandbox-grants.ts): the answer to a
  // "the sandbox blocked this path" report, kept as scoped data so the next run of the same user or
  // space gets the mount without a code or config change. Device-local: the paths exist on this machine.
  `create table sandbox_grants(
     id text primary key,
     scope_kind text not null check(scope_kind in ('user', 'space', 'all')),
     scope_id text,
     path text not null,
     access text not null check(access in ('ro', 'rw')),
     "by" text not null,
     ask_id text,
     run_id text,
     reason text not null default '',
     created_at text not null,
     revoked_at text,
     hits integer not null default 0,
     last_hit_at text
   );
   create index sandbox_grants_scope on sandbox_grants(scope_kind, scope_id, revoked_at);
   create index sandbox_grants_path on sandbox_grants(path);`,
  // omem's Figma plugin paired with a person (loops/uidesign/figma-plugin/pairing.ts): a pairing code's hash
  // until it is redeemed, then the plugin's token hash; what the plugin last said about itself.
  `create table uidesign_figma_plugins (
     id text primary key,
     user_id text not null,
     code_hash text,
     code_expires_at text,
     token_hash text,
     label text not null default '',
     created_at text not null,
     paired_at text,
     last_seen_at text,
     file_key text,
     file_name text,
     page_name text,
     version text,
     revoked_at text
   );
   create unique index uidesign_figma_plugins_token on uidesign_figma_plugins(token_hash);
   create unique index uidesign_figma_plugins_code on uidesign_figma_plugins(code_hash);
   create index uidesign_figma_plugins_user on uidesign_figma_plugins(user_id, created_at);`,
  // A preview's own port when it opens from `/` (`preview.ports`, server/preview-direct.ts): kept with the
  // record so a restart under the same id keeps its address; the port is free again when the record goes.
  `alter table preview_records add column direct_port integer;
   create index preview_records_direct on preview_records(direct_port);`,
  // SQLite keeps JSON as text. The version exists for PostgreSQL, where the JSON columns become jsonb
  // (schema/postgres/migrations/0279.sql); scripts/sql-pg-schema.ts lists which columns those are.
  `-- PostgreSQL 的 JSON 列改 jsonb；SQLite 不变`,
];
