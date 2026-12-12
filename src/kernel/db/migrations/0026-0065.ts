/** Knowledge-base nodes from what captures kept in meta (no network); idempotent, exported for tests. */
export const FILL_WIKI_NODES = `
  insert or ignore into wiki_spaces(id, name)
    select json_extract(meta, '$.wikiSpaceId'), max(coalesce(json_extract(meta, '$.wikiSpaceName'), ''))
    from sources where kind = 'doc' and coalesce(json_extract(meta, '$.wikiSpaceId'), '') != '' group by 1;
  insert or ignore into wiki_nodes(token, wiki_space_id, parent_token, title, obj_token, obj_type, source_id, error)
    select json_extract(meta, '$.wikiNodeToken'), json_extract(meta, '$.wikiSpaceId'), json_extract(meta, '$.wikiParentNodeToken'), title,
      json_extract(meta, '$.documentId'), 'docx', id, json_extract(meta, '$.wikiMetadataError')
    from sources where kind = 'doc' and deleted_at is null and coalesce(json_extract(meta, '$.wikiNodeToken'), '') != ''
    order by (uri like '%/wiki/%') desc, updated_at desc;
  insert or ignore into wiki_nodes(token, wiki_space_id, title)
    select json_extract(meta, '$.wikiParentNodeToken'), json_extract(meta, '$.wikiSpaceId'), coalesce(json_extract(meta, '$.wikiParentTitle'), '')
    from sources where kind = 'doc' and deleted_at is null and coalesce(json_extract(meta, '$.wikiParentNodeToken'), '') != '';
`;

export const v26To65: readonly string[] = [
  `alter table rules add column space_id text references spaces(id);
   alter table rules add column conversation_id text references conversations(id) on delete set null;`,
  `create table archive_rules(id text primary key, body text not null, priority integer not null);
   create table source_routes(source_id text primary key references sources(id) on delete cascade, origin_space text not null,
     mode text not null, reason text not null, rule_id text, decision_hash text, pending integer not null default 0, ingest integer not null default 0);
   create table source_locations(origin_space text not null, uri text not null, source_id text not null references sources(id) on delete cascade, primary key(origin_space,uri));
   create table source_moves(id integer primary key autoincrement, source_id text not null, from_space text not null, to_space text not null, reason text not null, at text not null);`,
  `alter table archive_rules drop column priority;
   update archive_rules set body = json_remove(body, '$.priority');`,
  // Structured code review (docs/v2/loops/coding/review.md): one row per check per round, findings under it.
  `create table reviews(id text primary key, code_run_id text not null references runs(id) on delete cascade, round integer not null default 1,
     check_name text not null, tier text, profile_id text, model text, effort text, verdict text not null, summary text not null default '',
     status text not null default 'done', created_at text not null);
   create index reviews_run on reviews(code_run_id, round);
   create table review_findings(id integer primary key autoincrement, review_id text not null references reviews(id) on delete cascade,
     severity text not null, file_path text, line integer, title text not null, detail text not null default '', suggestion text not null default '',
     evidence text not null default '[]', confidence text not null default 'medium', state text not null default 'open');
   create index review_findings_review on review_findings(review_id);`,
  // review-lead's rulings on findings (accepted / rejected / merged into another).
  `alter table review_findings add column merged_into integer;
   alter table review_findings add column triage_note text not null default '';`,
  // The AI a run actually used (backend, model, effort), recorded when its first Agent call succeeds.
  `alter table runs add column ai text;`,
  // Memory folders: one home per memory inside its space ('' = not filed yet). The table keeps
  // a folder's description (what belongs there) and folders that are empty for now.
  `alter table memories add column folder text not null default '';
   create index memories_folder on memories(space_id, folder);
   create table memory_folders(space_id text not null, path text not null, description text not null default '',
     created_by text not null default 'agent', created_at text not null, updated_at text not null, primary key(space_id, path));`,
  // Items close themselves (src/context/items/changes/expiry.ts). item_checks remembers how far the owner's later
  // activity in an item's source chat has been looked at, so the same evidence is judged once.
  // Items already past their deadline when this arrives wait for the owner to review the backlog.
  `create table item_checks(item_id text primary key references items(id) on delete cascade, checked_at text not null, evidence_ms integer not null default 0, reactions_at text);
   insert or replace into kv(key, value) values('item_expiry_since', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));`,
  // Turns a wake-up started that ended QUIET, and the wake-up runs themselves (the turn they start
  // is listed on its own), were kept in the run list.
  `update runs set quiet = 1
    where quiet = 0 and status = 'done' and json_valid(input) and json_extract(input, '$.wake') = 1 and kind in ('ask','agent')
      and upper(rtrim(trim(coalesce(case when json_valid(output) then json_extract(output, '$.answer') end, '')), '。.!！*\`_ ' || char(10) || char(13))) like '%QUIET';
   update runs set quiet = 1 where quiet = 0 and status = 'done' and kind = 'wake';`,
  // Archiving follows the judgement already made on another source of the same conversation.
  `create index sources_chat on sources(json_extract(meta, '$.chatId')) where json_extract(meta, '$.chatId') is not null;`,
  // Several Feishu bots: a card is updated through the bot that posted it (null = the main bot).
  `alter table card_interactions add column bot text;`,
  // How much an original matters to the owner (src/context/sources/intake/attention.ts): focus / normal / reference /
  // ignore, and who set it (owner, agent, rule). Notes mark line ranges as outdated, key or wrong.
  // Attention rules give new material a level; digest jobs work through stored material in batches.
  `alter table sources add column attention text;
   alter table sources add column attention_by text;
   create index sources_attention on sources(space_id, attention) where attention is not null;
   create table source_notes(id integer primary key, source_id text not null references sources(id) on delete cascade, line_start integer, line_end integer,
     kind text not null, note text not null default '', ref text, by text not null default 'agent', run_id text, created_at text not null);
   create index source_notes_source on source_notes(source_id);
   create table attention_rules(id text primary key, body text not null);
   create table digest_jobs(id text primary key, space_id text not null references spaces(id), mode text not null, body text not null,
     status text not null default 'active', total integer not null default 0, done integer not null default 0, run_id text, created_at text not null, updated_at text not null);
   create table digest_done(job_id text not null references digest_jobs(id) on delete cascade, source_id text not null, hash text not null, at text not null, primary key(job_id, source_id));`,
  // Built-in roles a run used ('|coder|reviewer|'), for filtering runs by role; older runs get the
  // role their kind runs. Items gain materials (documents, chats, repositories with a branch, runs)
  // that delegations and reviews of the item read; review checks may map requirement change points
  // to the code.
  `alter table runs add column roles text;
   update runs set roles = '|' || case kind
     when 'ask' then 'assistant' when 'ingest' then 'ingest' when 'archive' then 'archivist' when 'archive-rule-draft' then 'archive-rule-writer'
     when 'wiki-plan' then 'wiki-planner' when 'wiki-write' then 'wiki-writer' when 'wiki-lint' then 'wiki-linter' when 'heartbeat' then 'heartbeat'
     when 'dream' then 'dreamer' when 'code' then 'coder' when 'tutor' then 'tutor' when 'learn-feed' then 'tutor' when 'brief' then 'brief'
     when 'curate' then 'curator' when 'triage' then 'triager' when 'digest' then 'distiller' when 'thread-summary' then 'summarizer'
     when 'memory-review' then 'memory-reviewer' when 'memory-organize' then 'memory-organizer' when 'item-settle' then 'item-keeper'
     when 'profile-review' then 'coach' when 'guest' then 'guest' when 'agent-followup' then 'assistant' end || '|'
   where kind in ('ask','ingest','archive','archive-rule-draft','wiki-plan','wiki-write','wiki-lint','heartbeat','dream','code','tutor','learn-feed','brief','curate','triage','digest','thread-summary','memory-review','memory-organize','item-settle','profile-review','guest','agent-followup');
   update runs set roles = coalesce(roles, '|') || (select group_concat(check_name, '|') from (select distinct check_name from reviews where code_run_id = runs.id)) || '|'
   where exists (select 1 from reviews where code_run_id = runs.id);
   update runs set roles = coalesce(roles, '|') || 'review-lead|' where json_extract(output, '$.reviewLead.by') = 'lead';
   create table item_materials(id integer primary key, item_id text not null references items(id) on delete cascade, kind text not null,
     ref text not null, label text not null default '', meta text not null default '{}', added_by text not null default 'agent', created_at text not null,
     unique(item_id, kind, ref));
   create index item_materials_ref on item_materials(kind, ref);
   alter table reviews add column change_points text;`,
  // The owner's call on each finding (src/loops/coding/review/review-fix.ts): fix / later / wontfix and why.
  `alter table review_findings add column decision text;
   alter table review_findings add column decision_note text not null default '';`,
  // Integer primary keys are local counters. Give business rows a portable identity and
  // revision so pulling two databases neither collides nor loses later review decisions.
  ["item_events", "memory_recalls", "rule_firings", "source_moves", "review_findings", "source_notes", "item_materials", "archive_rules", "attention_rules",
    "reviews", "asks", "lark_messages", "item_update_proposals", "profile_proposals", "source_routes", "source_locations", "item_checks", "chat_settings", "digest_done"].map((table) => `
    alter table ${table} add column sync_key text not null default '';
    alter table ${table} add column sync_updated_at text not null default '';
    update ${table} set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
    create unique index ${table}_sync on ${table}(sync_key) where sync_key != '';
    create trigger ${table}_sync_insert after insert on ${table} when new.sync_key = '' begin
      update ${table} set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;
    create trigger ${table}_sync_update after update on ${table}
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update ${table} set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;
  `).join("\n") + `
    create table pull_aliases(table_name text not null, remote_key text not null, local_key text not null,
      primary key(table_name, remote_key));
  `,
  // Plugins (docs/v2/plugins.md): each plugin's own records, and the content blocks its agents
  // put in front of the owner (answers kept here, never sent to the page before submission).
  `
  create table plugin_records (
    id text primary key,
    plugin text not null,
    user_id text not null default 'owner',
    space_id text not null,
    collection text not null,
    key text not null,
    data text not null,
    created_at text not null,
    updated_at text not null
  );
  create unique index plugin_records_key on plugin_records(plugin, user_id, collection, key);
  create index plugin_records_recent on plugin_records(plugin, user_id, collection, created_at);
  create table plugin_blocks (
    id text primary key,
    plugin text not null,
    kind text not null,
    conversation_id text not null,
    run_id text,
    user_id text not null default 'owner',
    data text not null,
    status text not null default 'open',
    answers text,
    result text,
    created_at text not null,
    submitted_at text,
    updated_at text not null
  );
  create index plugin_blocks_conversation on plugin_blocks(conversation_id, created_at);
  `,
  // Meetings the owner joined (rules can bring bots in and listen): src/adapters/channels/lark/lark-meetings.ts.
  `
  create table lark_meetings (
    meeting_id text primary key,
    meeting_no text,
    topic text not null default '',
    calendar_event_id text,
    status text not null,
    participants text not null default '[]',
    plan text,
    bots text not null default '[]',
    source_id text,
    space_id text,
    page_token text,
    reader text,
    agent_seq integer not null default 0,
    agent_at text,
    error text,
    started_at text not null,
    ended_at text,
    minutes_token text,
    updated_at text not null
  );
  create index lark_meetings_status on lark_meetings(status, updated_at);
  create table lark_meeting_lines (
    meeting_id text not null,
    key text not null,
    seq integer not null,
    at_ms integer not null,
    kind text not null,
    speaker text not null default '',
    speaker_id text,
    text text not null,
    primary key (meeting_id, key)
  );
  create index lark_meeting_lines_seq on lark_meeting_lines(meeting_id, seq);
  `,
  // How many a meeting's calendar event invited (null: unknown).
  `alter table lark_meetings add column invited integer;`,
  // Read-only share links for what a message sent outside omem cites (core/shares.ts): a snapshot of
  // the cited items, found by the token's hash. A message's position in its chat (lark-cli's
  // message_position) makes a Feishu link that opens the chat at that message.
  `
  create table shares (
    id text primary key,
    token_hash text not null unique,
    user_id text not null default 'owner',
    run_id text,
    message_id text,
    origin text not null default '',
    title text not null default '',
    items text not null default '[]',
    created_at text not null,
    expires_at text,
    revoked_at text,
    views integer not null default 0,
    viewed_at text
  );
  create index shares_user on shares(user_id, created_at);
  create index shares_run on shares(run_id);
  alter table lark_messages add column position integer;
  `,
  // Where a wiki page used to live: a moved page keeps its old paths so links and citations to them still open it (src/context/wiki/store.ts movePages).
  `create table page_aliases(space_id text not null, alias text not null, slug text not null, primary key(space_id, alias));
  create index page_aliases_slug on page_aliases(space_id, slug);`,
  // What omem's bots posted in Feishu (src/adapters/channels/lark/cards/lark-feedback.ts), so a reaction on it finds the
  // run that wrote it; and the reactions themselves (everyone's; removing one only fills removed_at).
  `
  create table lark_sent (
    message_id text primary key,
    chat_id text,
    run_id text,
    conversation_id text,
    purpose text not null default 'answer',   -- answer | notification | card | progress
    bot text not null default 'main',
    at text not null
  );
  create index lark_sent_run on lark_sent(run_id);
  create table feedback (
    id text primary key,
    channel text not null default 'lark',
    message_id text not null,
    run_id text,
    bot text,
    on_bot integer not null default 1,        -- 0: the owner's reaction on someone else's message
    actor_id text not null,
    actor_kind text not null,                 -- owner | member | guest | bot
    emoji text not null,
    polarity text not null,                   -- positive | negative | ack | neutral
    at text not null,
    removed_at text
  );
  create index feedback_message on feedback(message_id);
  create index feedback_run on feedback(run_id, at);
  create index feedback_at on feedback(at);
  `,
  // Profile proposals nobody answered expire after 14 days (src/kernel/proposals/proposals.ts); the notice
  // sent before that is recorded so it goes out once.
  `alter table profile_proposals add column expiry_notice_at text;`,
  // Feishu knowledge bases as a tree (src/context/sources/catalog.ts): every node a doc sits under, captured
  // or not (source_id null), so the sources page and agents can browse and set levels by folder.
  // Filled from what earlier captures kept in meta (no network); checked_at stays null until the node
  // is read again (`lark-docs-refresh` with `unchecked`), which also writes the missing ancestors.
  // Levels set on a catalog node hold for its subtree (sources/attention.ts `setNodeLevel`); each
  // source keeps the nearest one in node_level so search can filter in SQL.
  `
  alter table sources add column node_level text;
  alter table sources add column node_level_by text;
  create table source_node_levels (
    space_id text not null,
    node_key text not null,
    level text not null,
    by text not null,
    status text not null default 'active',
    reason text not null default '',
    run_id text,
    updated_at text not null,
    primary key (space_id, node_key)
  );
  create table wiki_spaces (id text primary key, name text not null default '', checked_at text);
  create table wiki_nodes (
    token text primary key,
    wiki_space_id text,
    parent_token text,
    title text not null default '',
    obj_token text,
    obj_type text,
    node_type text,
    has_child integer,
    source_id text,
    checked_at text,
    error text
  );
  create index wiki_nodes_parent on wiki_nodes(parent_token);
  create index wiki_nodes_obj on wiki_nodes(obj_token) where obj_token is not null;
  ${FILL_WIKI_NODES}
  `,
  // Notes anchored to their passage and reviewed by the owner (sources/attention.ts, anchor.ts):
  // quote / quote_hash follow the passage when a document is read again, stale_at when it is gone;
  // agents' notes are pending until the owner confirms or rejects them. How often a note shaped search
  // results is counted per device (review order). source_cites: which answers cite a source (a light
  // ranking boost with the pages that cite it, sources/cites.ts).
  `
  alter table source_notes add column quote text;
  alter table source_notes add column quote_hash text;
  alter table source_notes add column status text not null default 'pending';
  alter table source_notes add column stale_at text;
  update source_notes set status = 'confirmed' where by = 'owner';
  create table source_note_hits (note_id integer primary key, n integer not null default 0, at text);
  create table source_cites (source_id text not null, ref text not null, kind text not null, at text not null, primary key (source_id, ref));
  create index source_cites_ref on source_cites(ref);
  `,
  // The same Feishu document captured by its /docx/ link and as a knowledge-base page: merged into the
  // wiki copy by an explicit job (sources/duplicates.ts); the old id stays as an alias so citations resolve.
  `
  create table source_aliases (alias_id text primary key, source_id text not null, reason text not null, detail text not null default '{}', created_at text not null);
  create index source_aliases_target on source_aliases(source_id);
  `,
  // Nightly replay (src/loops/improve/replay.ts, docs/v2/loops/replay.md): one past question answered again as of
  // its time, a baseline re-run against one variant that changes a single axis, deterministic checks,
  // a blind judge in both orders; what the result changes (memory re-review, suggestions) in replay_effects.
  `
  create table replays (
    id text primary key,
    task_run_id text,                         -- the replay run (kind replay)
    signal text not null,                     -- negative | correction | notFound | timeout | slow | normal | positive | manual
    task_type text,
    axis text not null,                       -- R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1
    variant text not null default '{}',       -- what the variant arm changed
    as_of text not null,
    base_run_id text not null,                -- the original run
    baseline_run_id text,                     -- the baseline re-run (kind replay-arm)
    arm_run_id text,                          -- the variant (kind replay-arm)
    touched text not null default '{}',       -- what the original run touched: memories, sources, pages
    checks text not null default '{}',
    verdict text,                             -- win | loss | tie | void | failed (from the variant's side)
    judge text not null default '{}',
    cost text not null default '{}',
    status text not null default 'running',   -- running | done | failed
    at text not null,
    finished_at text
  );
  create index replays_base on replays(base_run_id, axis);
  create index replays_at on replays(at);
  create table replay_effects (
    id text primary key,
    replay_id text not null,
    target_kind text not null,                -- memory | source | attention-rule | space | page | item | profile | routing | dream
    target_id text,
    effect text not null,                     -- rereview | helped | level | rule | relate | lint | import | prompt | digest-noise
    note text not null default '',
    status text not null default 'pending',   -- pending | adopted | ignored | applied | info
    at text not null,
    resolved_at text
  );
  create index replay_effects_replay on replay_effects(replay_id);
  create index replay_effects_target on replay_effects(target_kind, target_id, effect);
  `,
  // Every Feishu knowledge base the owner can see (channels/lark-knowledge.ts): what discovery read
  // (description, type, top-level sample; gone_at when no longer listed), the kb-scout's proposal
  // (which space, priority, initial level) and the owner's decision, and the daily reading into the
  // mapped space. A row with discovered_at null is only known from a captured doc. lark_kb_reads: one
  // row per day's batch of a knowledge base (read, already there, not docs, failed).
  `
  alter table wiki_spaces add column description text not null default '';
  alter table wiki_spaces add column space_type text;
  alter table wiki_spaces add column visibility text;
  alter table wiki_spaces add column discovered_at text;
  alter table wiki_spaces add column last_seen_at text;
  alter table wiki_spaces add column gone_at text;
  alter table wiki_spaces add column sample text;
  alter table wiki_spaces add column status text not null default 'new';
  alter table wiki_spaces add column target_space text;
  alter table wiki_spaces add column priority text not null default 'normal';
  alter table wiki_spaces add column level text not null default 'normal';
  alter table wiki_spaces add column daily_share integer;
  alter table wiki_spaces add column proposal text;
  alter table wiki_spaces add column scouted_at text;
  alter table wiki_spaces add column decided_at text;
  alter table wiki_spaces add column decided_by text;
  alter table wiki_spaces add column paused integer not null default 0;
  alter table wiki_spaces add column crawl_id text;
  alter table wiki_spaces add column updated_at text;
  create index wiki_spaces_status on wiki_spaces(status) where discovered_at is not null;
  create table lark_kb_reads (
    id integer primary key,
    at text not null,
    kb_id text not null,
    space_id text not null,
    read integer not null default 0,
    known integer not null default 0,
    skipped integer not null default 0,
    failed integer not null default 0
  );
  create index lark_kb_reads_kb on lark_kb_reads(kb_id, at);
  create index lark_kb_reads_at on lark_kb_reads(at);
  `,
  // Compressed stored media (core/media.ts): references keep the original name, stored-files.ts opens the variant.
  `create table file_variants (
    original text primary key,
    status text not null,
    file text,
    mode text not null,
    quality text not null default '',
    codec text not null default '',
    original_bytes integer not null,
    bytes integer,
    error text,
    created_at text not null
  );
  create index file_variants_file on file_variants(file) where file is not null;
  `,
  // Requirement trees (items/requirements.ts): per space, system → module → page → feature, test
  // points under features; every change kept as a version (a correction or a business change).
  `create table req_nodes (
    id text primary key,
    space_id text not null,
    parent_id text,
    kind text not null,
    seq integer not null default 0,
    title text not null,
    body text not null default '',
    acceptance text not null default '',
    refs text not null default '[]',
    tests text not null default '[]',
    confirmed integer not null default 0,
    status text not null default 'active',
    version integer not null default 1,
    created_by text not null default 'agent',
    created_at text not null,
    updated_at text not null
  );
  create index req_nodes_tree on req_nodes(space_id, parent_id, seq);
  create table req_versions (
    id text primary key,
    node_id text not null,
    version integer not null,
    change text not null,
    title text not null,
    body text not null default '',
    acceptance text not null default '',
    refs text not null default '[]',
    tests text not null default '[]',
    parent_id text,
    reason text not null default '',
    source_refs text not null default '[]',
    by text not null default 'agent',
    run_id text,
    at text not null
  );
  create index req_versions_node on req_versions(node_id, version);
  create table req_links (
    id text primary key,
    from_id text not null,
    to_id text not null,
    kind text not null default 'relates',
    note text not null default '',
    created_at text not null,
    unique(from_id, to_id)
  );
  create index req_links_to on req_links(to_id);
  create table req_status (
    id text primary key,
    node_id text not null,
    run_id text not null,
    round integer not null default 1,
    status text not null,
    locations text not null default '[]',
    note text not null default '',
    at text not null,
    unique(node_id, run_id, round)
  );
  create index req_status_node on req_status(node_id, at);
  create virtual table reqs_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");
  create table req_rowids (rowid integer primary key, node_id text unique not null);
  `,
  // Delegations and branch reviews for an item live in the item's space (code.ts homeSpace); earlier
  // ones took the first repository's. Move them, their rounds and their reviews over.
  `with recursive fam(id, item) as (
     select id, json_extract(input, '$.itemId') from runs
      where kind = 'code' and json_extract(input, '$.itemId') is not null and json_extract(input, '$.repos') is not null
     union
     select r.id, fam.item from runs r join fam on r.parent_id = fam.id or json_extract(r.input, '$.continueFrom') = fam.id or json_extract(r.input, '$.codeRunId') = fam.id
   )
   update runs set space_id = (select i.space_id from fam join items i on i.id = fam.item where fam.id = runs.id limit 1)
    where id in (select fam.id from fam join items i on i.id = fam.item)
      and space_id in (select id from spaces where root_path is not null)
      and space_id != (select i.space_id from fam join items i on i.id = fam.item where fam.id = runs.id limit 1);
   alter table review_findings add column owner_suggestion text;`,
  // …and an item with a requirement tree is the tree's business: its work moves there (from the
  // repository's space, or from the item's own space when that is not the tree's, e.g. personal).
  `with recursive home(item, space) as (
     select i.id, coalesce((select n.space_id from item_materials m join req_nodes n on n.id = m.ref where m.item_id = i.id and m.kind = 'req' and n.status = 'active' order by m.id limit 1), i.space_id) from items i
   ), fam(id, item) as (
     select id, json_extract(input, '$.itemId') from runs
      where kind = 'code' and json_extract(input, '$.itemId') is not null and json_extract(input, '$.repos') is not null
     union
     select r.id, fam.item from runs r join fam on r.parent_id = fam.id or json_extract(r.input, '$.continueFrom') = fam.id or json_extract(r.input, '$.codeRunId') = fam.id
   )
   update runs set space_id = (select h.space from fam join home h on h.item = fam.item where fam.id = runs.id limit 1)
    where id in (select fam.id from fam join home h on h.item = fam.item join items i on i.id = fam.item
                  where runs.space_id in (select id from spaces where root_path is not null) or runs.space_id = i.space_id)
      and space_id != (select h.space from fam join home h on h.item = fam.item where fam.id = runs.id limit 1);`,
  // The round of later work that took a finding on (review-fix.ts): another review of the same
  // branch shows it as being fixed / fixed instead of still open.
  `alter table review_findings add column fixed_by text;`,
  // A finding's first wording after it was re-described (review-fix.ts reviseFinding).
  `alter table review_findings add column revised text;`,
  // A delegation driven by tasks instead of rounds (docs/v2/loops/coding/coding-loop.md): each task has its own
  // commits and verification; checkpoints record the work branch after each round of coding.
  `create table code_tasks (
     id integer primary key autoincrement,
     work_id text not null references runs(id) on delete cascade,
     seq integer not null,
     title text not null,
     done_when text not null default '',
     kind text not null,
     origin text not null default '{}',
     state text not null,
     question text,
     options text,
     answer text,
     verifier text,
     coder_run text,
     attempts integer not null default 0,
     reverts integer not null default 0,
     commits text not null default '{}',
     checkpoint integer,
     notes text not null default '[]',
     created_by text not null,
     created_at text not null,
     updated_at text not null,
     unique(work_id, seq)
   );
   create table code_checkpoints (
     work_id text not null references runs(id) on delete cascade,
     seq integer not null,
     heads text not null,
     tasks text not null default '[]',
     by text not null,
     label text not null default '',
     created_at text not null,
     primary key (work_id, seq)
   );
   alter table review_findings add column task_id integer;`,
  // Tasks travel between devices like findings (core/pull-data.ts): a portable identity and revision.
  `alter table code_tasks add column sync_key text not null default '';
   alter table code_tasks add column sync_updated_at text not null default '';
   update code_tasks set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
   create unique index code_tasks_sync on code_tasks(sync_key) where sync_key != '';
   create trigger code_tasks_sync_insert after insert on code_tasks when new.sync_key = '' begin
     update code_tasks set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
   end;
   create trigger code_tasks_sync_update after update on code_tasks
     when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
     update code_tasks set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
   end;`,
  // A task waiting on the assistant that started the work has its own state; "owner" is only the owner's (code-loop.ts).
  `update code_tasks set state = 'assistant', origin = json_remove(origin, '$.blocked', '$.escalated')
     where state = 'owner' and json_extract(origin, '$.blocked') = 1 and json_extract(origin, '$.escalated') is null;
   update code_tasks set origin = json_remove(origin, '$.blocked', '$.escalated') where json_extract(origin, '$.blocked') is not null;`,
  // Logging in (src/auth, docs/v2/kernel/multi-user.md): a person signs in with a provider (Feishu first) and
  // gets a session cookie. users: pending until the owner approves; identities: the login id (Feishu
  // union_id) and per-app aliases (open_ids, which differ per app). Sessions, OAuth states, invites and
  // one-time login links are this device's own.
  `alter table users add column kind text not null default 'person';      -- person | service
   alter table users add column status text not null default 'active';   -- active | pending
   alter table users add column email text;
   alter table users add column avatar text;
   alter table identities add column tenant text not null default '';
   alter table identities add column kind text not null default 'login';  -- login | alias
   alter table identities add column app_id text;
   alter table identities add column display text not null default '';
   alter table identities add column verified_at text;
   update identities set kind = 'alias' where channel like 'lark%' and external_id like 'ou\\_%' escape '\\';
   create index identities_user on identities(user_id);
   create table auth_sessions (
     id_hash text primary key,
     user_id text not null,
     via text not null,                       -- provider id, link, invite
     restricted integer not null default 0,   -- 1: may only bind the primary login provider
     created_at text not null,
     last_seen_at text not null,
     expires_at text not null,
     ip text not null default '',
     user_agent text not null default ''
   );
   create index auth_sessions_user on auth_sessions(user_id);
   create table auth_states (
     state text primary key,
     provider text not null,
     verifier text not null,
     purpose text not null,                   -- login | bind
     user_id text,                            -- bind: who is binding
     session_hash text,                       -- bind: the session to lift out of restricted mode
     invite text,
     redirect_uri text not null,
     return_to text not null default '',
     created_at text not null
   );
   create table invites (
     id text primary key,
     token_hash text unique not null,
     role text not null default 'member',
     spaces text not null default '[]',       -- [{ space, role }]
     allow_any integer not null default 0,    -- may log in with providers other than the primary one
     note text not null default '',
     created_by text not null,
     created_at text not null,
     expires_at text not null,
     used_by text,
     used_at text,
     revoked_at text
   );
   create table login_links (
     code_hash text primary key,
     user_id text not null,
     channel text not null,
     created_at text not null,
     expires_at text not null,
     used_at text
   );`,
  // Roles and permissions (src/kernel/identity/permissions.ts): custom roles beside the built-in ones (owner,
  // admin, member, viewer; reader, contributor, editor, manager), who changed what, and the spaces a
  // run could read (who else may read the run). A space's former `owner` membership is its manager.
  `create table roles (
     id text primary key,
     name text not null,
     scope text not null,                     -- global | space
     description text not null default '',
     permissions text not null default '[]',
     created_at text not null,
     updated_at text not null
   );
   create table audit_events (
     id integer primary key autoincrement,
     at text not null,
     actor text not null,
     action text not null,
     target text not null,
     detail text not null default '{}'
   );
   alter table runs add column scope text;   -- JSON array of space ids, null: everything (the owner's)
   update space_members set role = 'manager' where role = 'owner';`,
  // Several people capturing the same things (docs/v2/kernel/multi-user.md, “多用户采集与去重”): a source's
  // platform identity (origin_key: lark:chat:<chat_id>, lark:doc:<document id>, …) so copies in different
  // spaces are known to be one thing; who else could see a source (source_viewers) when a capture found
  // it already in a space they read; and a message's line in each chat source it is part of — the same
  // private chat captured by both people in it, each into their own space. lark_messages.source_id /
  // line stay as the first copy (and what pulls carry).
  `alter table sources add column origin_key text;
   create index sources_origin on sources(origin_key) where origin_key is not null;
   update sources set origin_key = 'lark:chat:' || substr(uri, 6) where kind = 'chat' and uri like 'lark:oc\\_%' escape '\\' and instr(uri, '/') = 0;
   update sources set origin_key = uri where uri like 'lark:meeting:%' or uri like 'lark:minutes:%';
   update sources set origin_key = 'lark:event:' || substr(uri, 15) where uri like 'lark:calendar:%';
   update sources set origin_key = 'lark:doc:' || json_extract(meta, '$.documentId') where kind = 'doc' and coalesce(json_extract(meta, '$.documentId'), '') != '';
   create table source_viewers (
     source_id text not null references sources(id) on delete cascade,
     user_id text not null,
     evidence text not null default '',
     at text not null,
     primary key (source_id, user_id)
   );
   create table lark_message_lines (
     source_id text not null references sources(id) on delete cascade,
     message_id text not null,
     line integer not null,
     primary key (source_id, message_id)
   );
   create index lark_message_lines_message on lark_message_lines(message_id);
   insert or ignore into lark_message_lines(source_id, message_id, line)
     select source_id, message_id, line from lark_messages where source_id is not null and line is not null and source_id in (select id from sources);`,
  // Sharing with other omem servers (src/kernel/peers/federation.ts, docs/v2/kernel/multi-user.md “多服务连接”): what
  // each server's service account may see (peer_shares), what changed per space for those who sync
  // (change_log, kept by triggers), and here the other servers' spaces subscribed to, with the ids
  // their sources, pages and memories have in this server's mirror spaces (peer_aliases).
  `create table peer_shares (
     user_id text not null,
     space_id text not null,
     mode text not null default 'query',        -- query | sync
     kinds text not null default '["wiki","memory","doc"]',
     created_at text not null,
     primary key (user_id, space_id)
   );
   create table change_log (
     seq integer primary key autoincrement,
     entity text not null,                      -- source | page | memory
     entity_id text not null,
     space_id text not null,
     op text not null,                          -- upsert | delete
     at text not null
   );
   create index change_log_space on change_log(space_id, seq);
   create trigger change_source_insert after insert on sources begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create trigger change_source_update after update of hash, title, deleted_at, space_id on sources begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
     insert into change_log(entity, entity_id, space_id, op, at) select 'source', old.id, old.space_id, 'delete', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where old.space_id != new.space_id;
   end;
   create trigger change_page_insert after insert on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create trigger change_page_update after update of hash, title on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create trigger change_page_delete after delete on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', old.id, old.space_id, 'delete', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create trigger change_memory_insert after insert on memories begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create trigger change_memory_update after update of content, status on memories begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;
   create table peer_subscriptions (
     id text primary key,
     peer text not null,
     remote_space text not null,
     remote_name text not null default '',
     local_space text not null,
     mode text not null default 'query',        -- query | sync
     last_seq integer not null default 0,
     created_at text not null,
     synced_at text,
     error text,
     unique (peer, remote_space)
   );
   create table peer_aliases (
     peer text not null,
     entity text not null,
     remote_id text not null,
     local_id text not null,
     primary key (peer, entity, remote_id)
   );`,
];
