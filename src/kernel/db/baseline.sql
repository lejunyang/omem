-- SQLite 第 296 版，由 node scripts/sqlite-baseline.ts 生成。

CREATE TABLE spaces (
    id text primary key,
    name text not null,
    kind text not null default 'topic',      -- personal | project | repo | learning | topic（界面显示“通用”）
    description text not null default '',
    root_path text,                           -- repo spaces: working tree on disk
    settings text not null default '{}',
    created_at text not null,
    updated_at text not null
  , owner_id text not null default 'owner', parent_id text references spaces(id));

CREATE TABLE sources (
    id text primary key,
    space_id text not null references spaces(id),
    kind text not null,                       -- doc | code | chat | note | web | image | conversation
    uri text not null,                        -- stable identity: relative path, url, chat id
    title text not null,
    mime text,
    hash text not null,
    text text not null,
    meta text not null default '{}',
    captured_at text not null,
    updated_at text not null,
    deleted_at text, attention text, attention_by text, node_level text, node_level_by text, origin_key text, visibility text not null default 'space', attention_at text, attention_reason text not null default '', attention_run text, reading_tier text, reading_tier_by text, reading_empty integer not null default 0, reading_digest_empty integer not null default 0, reading_store_hint text,
    unique(space_id, uri)
  );

CREATE TABLE chunks (
    id integer primary key,
    source_id text not null references sources(id) on delete cascade,
    space_id text not null,
    ord integer not null,
    kind text not null,                       -- section | symbol | window | message | file
    title text not null default '',
    path text not null default '',            -- heading path or qualified symbol
    line_start integer not null,
    line_end integer not null,
    text text not null,
    embedding blob
  );

CREATE VIRTUAL TABLE chunks_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");

CREATE TABLE symbols (
    id integer primary key,
    source_id text not null references sources(id) on delete cascade,
    space_id text not null,
    name text not null,
    qname text not null,
    kind text not null,
    line_start integer not null,
    line_end integer not null,
    signature text,
    exported integer not null default 0
  );

CREATE TABLE code_refs (
    source_id text not null references sources(id) on delete cascade,
    space_id text not null,
    from_qname text not null,
    to_name text not null,
    kind text not null,                       -- import | call
    line integer not null
  , qualifier text, bindings text, to_source_id text, to_qname text);

CREATE TABLE pages (
    id text primary key,                      -- space/slug
    space_id text not null,
    slug text not null,
    title text not null,
    summary text not null default '',
    kind text not null default 'page',
    body text not null,
    hash text not null,
    updated_at text not null
  , created_at text, asks text not null default '[]');

CREATE VIRTUAL TABLE pages_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");

CREATE TABLE page_rowids (rowid integer primary key, page_id text unique not null);

CREATE TABLE page_links (from_id text not null, to_id text not null, primary key(from_id, to_id));

CREATE TABLE page_cites (page_id text not null, source_id text not null, line_start integer, line_end integer, hash text, entry_id text);

CREATE TABLE memories (
    id text primary key,
    space_id text not null,
    kind text not null,                       -- fact | agreement | preference | experience | person | decision
    subject text not null default '',
    content text not null,
    status text not null default 'active',    -- active | superseded | retracted
    valid_from text,
    valid_to text,
    superseded_by text,
    supersedes text,
    source_refs text not null default '[]',
    created_by text not null default 'agent', -- agent | user
    created_at text not null,
    updated_at text not null
  , user_id text, agent_profile text, model text, effort text, run_id text, reviewed_at text, review_verdict text, review_note text, reviewed_by text, agent text, tags text not null default '[]', embedding blob, folder text not null default '', asks text not null default '[]');

CREATE VIRTUAL TABLE memories_fts using fts5(subject, content, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");

CREATE TABLE memory_rowids (rowid integer primary key, memory_id text unique not null);

CREATE TABLE items (
    id text primary key,
    space_id text not null,
    kind text not null,                       -- todo | waiting | reminder | watch | decision
    title text not null,
    detail text not null default '',
    status text not null default 'open',      -- open | waiting | snoozed | done | cancelled
    priority integer not null default 2,
    due_at text,
    remind_at text,
    waiting_on text,
    watch text,                               -- watch items: json {sources:[..], spaces:[..], query}
    source_refs text not null default '[]',
    created_at text not null,
    updated_at text not null,
    closed_at text
  , user_id text not null default 'owner', parent_id text, now text, phase text, phase_since text, watch_until text);

CREATE TABLE item_events (
    id integer primary key,
    item_id text not null references items(id) on delete cascade,
    at text not null,
    kind text not null,                       -- created | updated | note | status | reminded
    text text not null,
    source_refs text not null default '[]',
    actor text not null default 'agent'
  , sync_key text not null default '', sync_updated_at text not null default '', run_id text);

CREATE TABLE conversations (
    id text primary key,
    space_id text not null,
    channel text not null default 'web',
    title text not null default '',
    external_id text,
    created_at text not null,
    updated_at text not null
  , status text not null default 'active', parent_id text, summary text not null default '', summary_at text, settings text not null default '{}', agent_profile text, agent_session text, agent_cwd text, agent_turns integer not null default 0, user_id text not null default 'owner');

CREATE TABLE messages (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    role text not null,                       -- user | assistant
    text text not null,
    run_id text,
    meta text not null default '{}',
    created_at text not null
  );

CREATE TABLE runs (
    id text primary key,
    kind text not null,
    space_id text,
    status text not null default 'queued',    -- queued | running | done | failed | cancelled
    title text not null default '',
    input text not null default '{}',
    output text not null default '{}',
    profile_id text,
    parent_id text,
    error text,
    created_at text not null,
    started_at text,
    finished_at text
  , lane text, not_before text, user_id text, quiet integer not null default 0, ai text, roles text, scope text, trigger text, trigger_by text, beneficiary_id text, identity_id text, payer_id text);

CREATE TABLE run_events (
    run_id text not null references runs(id) on delete cascade,
    seq integer not null,
    at text not null,
    type text not null,                       -- text | tool | status | change | error
    data text not null,
    primary key(run_id, seq)
  );

CREATE TABLE schedules (
    id text primary key,
    kind text not null,                       -- heartbeat | dream | lark-poll | wiki-lint
    cron text not null,
    space_id text,
    config text not null default '{}',
    enabled integer not null default 0,
    last_run_at text
  );

CREATE TABLE cards (
    id text primary key,
    space_id text not null,
    front text not null,
    back text not null,
    source_refs text not null default '[]',
    state text not null,                      -- serialized FSRS card
    due_at text not null,
    created_at text not null,
    suspended integer not null default 0
  , user_id text not null default 'owner', goal_id text);

CREATE TABLE card_reviews (card_id text not null, at text not null, rating integer not null, user_id text not null default 'owner');

CREATE TABLE kv (key text primary key, value text not null);

CREATE TABLE notifications (
    id text primary key,
    at text not null,
    title text not null,
    body text not null default '',
    link text,
    read_at text
  , user_id text not null default 'owner', context text not null default '{}', outcome text, outcome_at text);

CREATE TABLE chat_settings (
    channel text not null,
    chat_id text not null,
    settings text not null default '{}', sync_key text not null default '', sync_updated_at text not null default '',
    primary key(channel, chat_id)
  );

CREATE TABLE users (
    id text primary key,
    name text not null,
    role text not null default 'member',      -- owner | member
    settings text not null default '{}',
    created_at text not null,
    disabled_at text
  , kind text not null default 'person', status text not null default 'active', email text, avatar text);

CREATE TABLE identities (
    channel text not null,                    -- lark | telegram | onebot | web …
    external_id text not null,                -- open_id, Telegram user id, QQ number…
    user_id text not null references users(id),
    created_at text not null, tenant text not null default '', kind text not null default 'login', app_id text, display text not null default '', verified_at text,
    primary key(channel, external_id)
  );

CREATE TABLE space_members (
    space_id text not null,
    user_id text not null,
    role text not null default 'reader',      -- reader | editor | owner
    primary key(space_id, user_id)
  );

CREATE TABLE api_tokens (
    token_hash text primary key,
    user_id text not null,
    label text not null default '',
    created_at text not null,
    last_used_at text
  , client text not null default '');

CREATE TABLE learn_goals (
    id text primary key,
    user_id text not null default 'owner',
    space_id text not null,
    title text not null,
    detail text not null default '',
    daily_new integer not null default 10,
    remind_at text not null default '20:30',     -- local HH:MM
    status text not null default 'active',       -- active | paused | done
    created_at text not null,
    updated_at text not null,
    last_fed_at text,
    last_reminded_at text
  );

CREATE TABLE card_interactions (
    id text primary key,
    channel text not null default 'lark',
    message_id text,
    chat_id text,
    conversation_id text,
    run_id text,
    purpose text not null,                    -- agent | draft
    allowed text not null default '[]',       -- open_ids allowed to act; [] = anyone in the chat
    payload text not null default '{}',
    status text not null default 'open',      -- open | done | expired
    created_at text not null,
    handled_at text,
    handled_by text
  , bot text);

CREATE TABLE lark_cursors (
    chat_id text primary key,
    name text not null default '',
    chat_mode text not null default '',
    last_time integer not null default 0,
    last_ids text not null default '[]',
    updated_at text
  , kind text not null default '', muted integer not null default 0, involved integer not null default 0, oldest_ms integer, backfill_to_ms integer, backfill_ingest integer not null default 0);

CREATE TABLE handled_messages (
    channel text not null,
    message_id text not null,
    rule text not null default '',
    run_id text,
    at text not null, actor text, decision text, change_id text, reason text,
    primary key(channel, message_id)
  );

CREATE TABLE memory_rejections (
    id text primary key,
    space_id text not null,
    tool text not null,
    kind text not null,
    content text not null,
    codes text not null default '[]',
    run_id text,
    agent_profile text,
    model text,
    effort text,
    shadow integer not null default 0,
    at text not null
  );

CREATE TABLE shadow_writes (
    id text primary key,
    run_id text not null,
    parent_run_id text,
    space_id text,
    tool text not null,
    args text not null default '{}',
    agent_profile text,
    model text,
    effort text,
    verdict text,
    verdict_note text,
    at text not null
  );

CREATE TABLE lark_messages (
    message_id text primary key,
    chat_id text not null,
    thread_id text,
    parent_id text,
    sender_id text,
    sender_name text not null default '',
    sender_kind text not null default 'user',   -- user | app | owner | system
    msg_type text not null default 'text',
    content text not null default '',
    create_ms integer not null,
    source_id text,                             -- chat source this message is a line of (null: only fetched as quoted context)
    line integer,
    archive text,                               -- YYYY-MM for backfilled history, null for live capture
    resources text not null default '{}',       -- resource key -> { sourceId?, file?, name?, type }
    reactions text not null default '[]'
  , mentions text not null default '[]', raw_content text, sync_key text not null default '', sync_updated_at text not null default '', position integer);

CREATE TABLE space_relations (
    space_a text not null,                      -- the smaller id of the pair
    space_b text not null,
    note text not null default '',              -- how they relate, in a sentence
    origin text not null default 'owner',       -- owner | agent
    status text not null default 'active',      -- active | rejected (the owner removed it; agents do not add it again)
    evidence text not null default '',          -- what an agent saw (shared citations, dependencies)
    created_at text not null,
    updated_at text not null,
    primary key (space_a, space_b)
  );

CREATE TABLE lark_people (
    email text,
    name text not null default '',
    cli_open_id text unique,
    bot_open_id text unique,
    user_id text,
    updated_at text not null
  );

CREATE TABLE item_repairs (
    id text primary key, at text not null, user_id text not null, run_id text,
    reason text not null, snapshot text not null
  );

CREATE TABLE item_update_proposals (
    id text primary key, item_id text not null references items(id), user_id text not null,
    from_space text not null, run_id text, note text not null, source_refs text not null,
    status text not null default 'pending', created_at text not null, applied_at text, resolution text, resolved_by text, resolved_run_id text
  , sync_key text not null default '', sync_updated_at text not null default '');

CREATE TABLE memory_recalls (
    id integer primary key autoincrement,
    memory_id text not null,
    run_id text,
    agent_profile text,
    agent_spec text,
    used integer not null default 0,
    at text not null
  , via text not null default 'recall', sync_key text not null default '', sync_updated_at text not null default '', purpose text not null default 'answer', helped integer not null default 0);

CREATE TABLE profile_proposals (
    id text primary key,
    target text not null,
    kind text not null,
    title text not null,
    body text not null,
    reason text not null default '',
    status text not null default 'pending',
    run_id text,
    created_at text not null,
    resolved_at text,
    resolved_by text
  , sync_key text not null default '', sync_updated_at text not null default '', expiry_notice_at text);

CREATE TABLE rules (
    id text primary key,
    name text not null,
    description text not null,
    enabled integer not null default 0,
    trigger text not null,
    conditions text,
    judge text not null default 'code',
    actions text not null,
    created_by text not null default 'user',
    created_at text not null,
    updated_at text not null,
    hits integer not null default 0,
    last_fired_at text
  , temporary text, space_id text references spaces(id), conversation_id text references conversations(id) on delete set null, judge_with text not null default 'decision', origin text);

CREATE TABLE rule_firings (
    id integer primary key autoincrement,
    rule_id text not null,
    event_key text not null,
    at text not null,
    summary text not null default '',
    judged_by text not null,
    reason text not null default '',
    results text not null default '[]'
  , sync_key text not null default '', sync_updated_at text not null default '');

CREATE TABLE rule_handled (rule_id text not null, key text not null, at text not null, primary key (rule_id, key));

CREATE TABLE asks (
    id text primary key,
    run_id text,
    conversation_id text,
    user_id text not null default 'owner',
    kind text not null,
    question text not null default '',
    options text not null default '[]',
    allow_text integer not null default 1,
    tool text,
    args text,
    context text,
    status text not null default 'pending',
    answer text,
    choice integer,
    approved integer,
    result text,
    consumed integer not null default 0,
    shown_at text,
    created_at text not null,
    answered_at text,
    answered_by text
  , sync_key text not null default '', sync_updated_at text not null default '', ui text, value text, draft text);

CREATE TABLE archive_rules(id text primary key, body text not null, sync_key text not null default '', sync_updated_at text not null default '');

CREATE TABLE source_routes(source_id text primary key references sources(id) on delete cascade, origin_space text not null,
     mode text not null, reason text not null, rule_id text, decision_hash text, pending integer not null default 0, ingest integer not null default 0, sync_key text not null default '', sync_updated_at text not null default '', verdict text, suggested text not null default '[]');

CREATE TABLE source_locations(origin_space text not null, uri text not null, source_id text not null references sources(id) on delete cascade, sync_key text not null default '', sync_updated_at text not null default '', primary key(origin_space,uri));

CREATE TABLE source_moves(id integer primary key autoincrement, source_id text not null, from_space text not null, to_space text not null, reason text not null, at text not null, sync_key text not null default '', sync_updated_at text not null default '', mode text, detail text not null default '{}');

CREATE TABLE reviews(id text primary key, code_run_id text not null references runs(id) on delete cascade, round integer not null default 1,
     check_name text not null, tier text, profile_id text, model text, effort text, verdict text not null, summary text not null default '',
     status text not null default 'done', created_at text not null, change_points text, sync_key text not null default '', sync_updated_at text not null default '', independence text);

CREATE TABLE review_findings(id integer primary key autoincrement, review_id text not null references reviews(id) on delete cascade,
     severity text not null, file_path text, line integer, title text not null, detail text not null default '', suggestion text not null default '',
     evidence text not null default '[]', confidence text not null default 'medium', state text not null default 'open', merged_into integer, triage_note text not null default '', decision text, decision_note text not null default '', sync_key text not null default '', sync_updated_at text not null default '', owner_suggestion text, fixed_by text, revised text, task_id integer, design_decision text, resolution text, resolution_note text, checked_run text, resolved_run text, external text, reviewed_head text, start_line integer, diff_side text);

CREATE TABLE memory_folders(space_id text not null, path text not null, description text not null default '',
     created_by text not null default 'agent', created_at text not null, updated_at text not null, primary key(space_id, path));

CREATE TABLE item_checks(item_id text primary key references items(id) on delete cascade, checked_at text not null, evidence_ms integer not null default 0, reactions_at text, sync_key text not null default '', sync_updated_at text not null default '', findings text not null default '[]');

CREATE TABLE source_notes(id integer primary key, source_id text not null references sources(id) on delete cascade, line_start integer, line_end integer,
     kind text not null, note text not null default '', ref text, by text not null default 'agent', run_id text, created_at text not null, sync_key text not null default '', sync_updated_at text not null default '', quote text, quote_hash text, status text not null default 'pending', stale_at text, reviewed_at text, reviewed_by text, review_note text);

CREATE TABLE attention_rules(id text primary key, body text not null, sync_key text not null default '', sync_updated_at text not null default '');

CREATE TABLE digest_jobs(id text primary key, space_id text not null references spaces(id), mode text not null, body text not null,
     status text not null default 'active', total integer not null default 0, done integer not null default 0, run_id text, created_at text not null, updated_at text not null);

CREATE TABLE digest_done(job_id text not null references digest_jobs(id) on delete cascade, source_id text not null, hash text not null, at text not null, sync_key text not null default '', sync_updated_at text not null default '', primary key(job_id, source_id));

CREATE TABLE item_materials(id integer primary key, item_id text not null references items(id) on delete cascade, kind text not null,
     ref text not null, label text not null default '', meta text not null default '{}', added_by text not null default 'agent', created_at text not null, sync_key text not null default '', sync_updated_at text not null default '',
     unique(item_id, kind, ref));

CREATE TABLE pull_aliases(table_name text not null, remote_key text not null, local_key text not null,
      primary key(table_name, remote_key));

CREATE TABLE plugin_records (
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

CREATE TABLE plugin_blocks (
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

CREATE TABLE lark_meetings (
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
  , invited integer, answers text not null default '{}', chat_id text, chat_name text, started_by text, owner_in integer not null default 1, context_id text);

CREATE TABLE lark_meeting_lines (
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

CREATE TABLE shares (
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

CREATE TABLE page_aliases(space_id text not null, alias text not null, slug text not null, primary key(space_id, alias));

CREATE TABLE lark_sent (
    message_id text primary key,
    chat_id text,
    run_id text,
    conversation_id text,
    purpose text not null default 'answer',   -- answer | notification | card | progress
    bot text not null default 'main',
    at text not null
  );

CREATE TABLE feedback (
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

CREATE TABLE source_node_levels (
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

CREATE TABLE wiki_spaces (id text primary key, name text not null default '', checked_at text, description text not null default '', space_type text, visibility text, discovered_at text, last_seen_at text, gone_at text, sample text, status text not null default 'new', target_space text, priority text not null default 'normal', level text not null default 'normal', daily_share integer, proposal text, scouted_at text, decided_at text, decided_by text, paused integer not null default 0, crawl_id text, updated_at text);

CREATE TABLE wiki_nodes (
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

CREATE TABLE source_note_hits (note_id integer primary key, n integer not null default 0, at text);

CREATE TABLE source_cites (source_id text not null, ref text not null, kind text not null, at text not null, primary key (source_id, ref));

CREATE TABLE source_aliases (alias_id text primary key, source_id text not null, reason text not null, detail text not null default '{}', created_at text not null);

CREATE TABLE replays (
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

CREATE TABLE replay_effects (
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

CREATE TABLE lark_kb_reads (
    id integer primary key,
    at text not null,
    kb_id text not null,
    space_id text not null,
    read integer not null default 0,
    known integer not null default 0,
    skipped integer not null default 0,
    failed integer not null default 0
  );

CREATE TABLE file_variants (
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

CREATE TABLE req_nodes (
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

CREATE TABLE req_versions (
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

CREATE TABLE req_links (
    id text primary key,
    from_id text not null,
    to_id text not null,
    kind text not null default 'relates',
    note text not null default '',
    created_at text not null,
    unique(from_id, to_id)
  );

CREATE TABLE req_status (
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

CREATE VIRTUAL TABLE reqs_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");

CREATE TABLE req_rowids (rowid integer primary key, node_id text unique not null);

CREATE TABLE code_tasks (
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
     updated_at text not null, sync_key text not null default '', sync_updated_at text not null default '',
     unique(work_id, seq)
   );

CREATE TABLE code_checkpoints (
     work_id text not null references runs(id) on delete cascade,
     seq integer not null,
     heads text not null,
     tasks text not null default '[]',
     by text not null,
     label text not null default '',
     created_at text not null,
     primary key (work_id, seq)
   );

CREATE TABLE auth_sessions (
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

CREATE TABLE auth_states (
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
   , scopes text not null default '');

CREATE TABLE invites (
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

CREATE TABLE login_links (
     code_hash text primary key,
     user_id text not null,
     channel text not null,
     created_at text not null,
     expires_at text not null,
     used_at text
   );

CREATE TABLE roles (
     id text primary key,
     name text not null,
     scope text not null,                     -- global | space
     description text not null default '',
     permissions text not null default '[]',
     created_at text not null,
     updated_at text not null
   );

CREATE TABLE audit_events (
     id integer primary key autoincrement,
     at text not null,
     actor text not null,
     action text not null,
     target text not null,
     detail text not null default '{}'
   );

CREATE TABLE source_viewers (
     source_id text not null references sources(id) on delete cascade,
     user_id text not null,
     evidence text not null default '',
     at text not null,
     primary key (source_id, user_id)
   );

CREATE TABLE lark_message_lines (
     source_id text not null references sources(id) on delete cascade,
     message_id text not null,
     line integer not null,
     primary key (source_id, message_id)
   );

CREATE TABLE peer_shares (
     user_id text not null,
     space_id text not null,
     mode text not null default 'query',        -- query | sync
     kinds text not null default '["wiki","memory","doc"]',
     created_at text not null,
     primary key (user_id, space_id)
   );

CREATE TABLE change_log (
     seq integer primary key autoincrement,
     entity text not null,                      -- source | page | memory
     entity_id text not null,
     space_id text not null,
     op text not null,                          -- upsert | delete
     at text not null
   );

CREATE TABLE peer_subscriptions (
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

CREATE TABLE peer_aliases (
     peer text not null,
     entity text not null,
     remote_id text not null,
     local_id text not null,
     primary key (peer, entity, remote_id)
   );

CREATE TABLE source_access (
     source_id text not null references sources(id) on delete cascade,
     user_id text not null,
     allowed integer not null,
     checked_at text not null,
     primary key (source_id, user_id)
   );

CREATE TABLE session_cleanup (
     backend_key text not null,
     session_id text not null,
     transport text not null,
     profile_id text,
     fingerprint text,
     app_id text,
     cwd text not null default '',
     run_id text,
     owner_pid integer not null,
     ready integer not null default 0,
     retry_at text not null, attempts integer not null default 0, failed_at text, failure_reason text, user_id text not null default 'owner', reply_id text, reply_run_id text, command text,
     primary key (backend_key, session_id)
   );

CREATE TABLE remote_recordings (
     id text primary key,
     kind text not null,
     goal text not null default '',
     target text not null default '',
     status text not null,
     dir text not null,
     summary text not null default '{}',
     replay text,
     conversation_id text,
     skill text,
     user_id text not null default 'owner',
     created_at text not null,
     finished_at text
   );

CREATE TABLE lark_doc_subscriptions (
     file_token text primary key,
     file_type text not null,
     link text not null default '',
     node_token text,
     title text not null default '',
     source_id text,
     space_id text,
     bot text not null default 'main',
     status text not null,
     error text,
     snapshot text,
     attempted_at text not null,
     subscribed_at text,
     last_event_at text
   , polled_at text, modified_ms integer);

CREATE TABLE voice_sessions (
    id text primary key,
    user_id text not null,
    purpose text not null,
    scenario text not null default '',
    api text not null,
    model text not null,
    transcript text not null,
    started_at text not null,
    ended_at text not null,
    review_run_id text
  );

CREATE TABLE platform_watches (
    id text primary key,
    user_id text not null,
    provider text not null,
    kind text not null,
    target text not null,
    title text not null default '',
    space_id text not null,
    cursor text,
    last_run_at text,
    last_error text,
    created_at text not null,
    unique (user_id, provider, kind, target)
  );

CREATE TABLE run_artifacts (
    id text primary key,
    key text not null,
    run_id text not null,
    work_id text,
    space_id text,
    task integer,
    req text,
    name text not null,
    caption text not null default '',
    kind text not null,
    mime text not null default '',
    size integer not null default 0,
    entry text not null,
    source text not null,
    created_by text not null default '',
    created_at text not null
  , sha text);

CREATE TABLE ui_views (
    id text primary key,
    run_id text,
    conversation_id text,
    user_id text not null default 'owner',
    title text not null default '',
    components text not null,
    delivered_at text,
    created_at text not null
  );

CREATE TABLE ui_pages (
    id text not null,
    version integer not null,
    run_id text,
    conversation_id text,
    user_id text not null default 'owner',
    title text not null default '',
    html text not null,
    created_at text not null,
    primary key (id, version)
  );

CREATE TABLE req_tests (
    id text primary key,
    node_id text,
    space_id text,
    run_id text not null,
    work_id text,
    round integer not null default 1,
    name text not null,
    file text not null default '',
    status text not null,
    mode text not null default '',
    note text not null default '',
    commit_sha text not null default '',
    artifacts text not null default '[]',
    pruned integer not null default 0,
    created_by text not null default '',
    at text not null
  , owner_verdict text check(owner_verdict in ('ok','wrong')), owner_note text, owner_at text, item_id text);

CREATE TABLE space_relation_declines (
    space_a text not null,
    space_b text not null,
    signals text not null default '[]',
    reason text not null default '',
    at text not null,
    primary key (space_a, space_b)
  );

CREATE TABLE cli_logins (
    code_hash text primary key,
    secret_hash text not null,
    client text not null default '',
    user_id text,
    created_at text not null,
    expires_at text not null,
    approved_at text,
    issued_at text
  );

CREATE TABLE vector_log (seq integer primary key, space_id text not null, chunk_id integer not null);

CREATE TABLE designs (
    id text primary key,
    space_id text not null,
    item_id text,
    title text not null,
    origin text not null,
    author text,
    sources text not null default '[]',
    repos text not null default '[]',
    status text not null,
    revision integer not null default 0,
    body text not null default '{}',
    feedback text not null default '[]',
    work_id text,
    run_id text,
    user_id text,
    created_at text not null,
    updated_at text not null
  );

CREATE TABLE design_revisions (
    design_id text not null, revision integer not null, body text not null,
    run_id text, note text not null default '', at text not null,
    primary key (design_id, revision)
  );

CREATE TABLE run_scope (
    run_id text not null,
    kind text not null,                 -- chat | conversation | item | message
    key text not null,
    topic text not null default '',     -- chat: the topic (thread) id, '' for the chat as a whole
    via text not null default 'input',  -- input | tool
    at text not null,
    primary key (run_id, kind, key, topic)
  );

CREATE TABLE archive_recheck (source_id text primary key, reason text not null, priority integer not null default 1, queued_at text not null);

CREATE TABLE archive_evidence (source_id text primary key, fingerprint text not null, at text not null);

CREATE TABLE wiki_questions (
    id text primary key,
    space_id text not null,
    page text not null,
    question text not null,
    why text not null default '',
    refs text not null default '[]',
    source text not null,
    status text not null,
    importance integer not null default 2,
    answer text,
    note text not null default '',
    ask_id text,
    run_id text,
    created_at text not null,
    updated_at text not null
  );

CREATE TABLE lark_doc_links (token text not null, message_id text not null, chat_id text not null, primary key(token, message_id));

CREATE TABLE wiki_node_homes (token text primary key, wiki_space_id text, space_id text not null, by text not null default 'owner', at text not null);

CREATE TABLE reply_samples (
     id text primary key,                 -- the mention run
     handle_run text,                     -- the handling run, when one started
     channel text not null,
     chat_id text not null,
     chat_kind text not null,
     chat_name text not null default '',
     topic_id text,
     asker_id text,
     asker_name text not null default '',
     ask text not null,
     what text not null default '',
     message_ids text not null default '[]',
     last_ms integer not null,
     draft text,
     decision text,                       -- sent | edited | dropped | auto | preempted (the owner answered before the draft reached them)
     final text,
     reason text,                         -- why a draft was not sent: no-need | self | wrong | unfit | no-conclusion | other (earlier also verbose); the owner's sentence in note
     decided_at text,
     owner_reply text,                    -- what the owner wrote there themselves afterwards
     owner_reply_at text,
     settled_at text,                     -- no longer watched for the owner's own reply
     created_at text not null
   , context_id text, source text not null default 'mention', scene text, verdict text, note text, checked text, reply_id text);

CREATE TABLE peer_grants (user_id text not null, kind text not null, name text not null, daily integer, created_at text not null, primary key(user_id, kind, name));

CREATE TABLE fed_outbox (
     id text primary key,
     peer text not null,
     space text not null,                 -- the space on the home
     tool text not null,
     args text not null,                  -- with the home's ids
     run_id text,
     created_at text not null,
     tries integer not null default 0,
     status text not null default 'waiting',   -- waiting | sent | rejected
     error text,
     sent_at text
   );

CREATE TABLE page_writes (
     id integer primary key autoincrement,
     space_id text not null,
     slug text not null,
     at text not null,
     actor text not null,                 -- agent | user
     run_id text
   , origin text);

CREATE TABLE page_reads (space_id text not null, slug text not null, day text not null, n integer not null default 0, primary key(space_id, slug, day));

CREATE TABLE quality_audits (
     id text primary key,
     at text not null,
     pipeline text not null,              -- the kind of run that wrote it (ingest, wiki-lint, digest…)
     space_id text not null,
     target text not null,                -- page slug
     written_at text not null,            -- the version looked at
     writer_run text,
     writer_ai text,
     checker_ai text,
     audit_run text,
     verdict text not null,               -- ok | style | wrong | unchecked
     wrong integer not null default 0,    -- findings about facts (cite, code, negative, conflict)
     style integer not null default 0,    -- findings about the writing
     findings text not null default '[]',
     why text not null default '',        -- why this page was picked
     fix_run text
   , category text not null default 'page', level text, suggested_level text, review_reason text, resolved_at text);

CREATE TABLE wiki_coverage_tries (
     space_id text not null, source_id text not null, at text not null, generation_id text not null,
     primary key(space_id, source_id, at)
   );

CREATE TABLE page_corrections (
     id text primary key, space_id text not null, slug text not null,
     wrong text not null, right text not null, "by" text not null, at text not null,
     pipeline text, status text not null default 'open' check(status in ('open','swept')),
     sweep_run_id text, checked integer not null default 0, fixed integer not null default 0,
     updated_at text not null
   );

CREATE TABLE decisions (
     id text primary key, at text not null, scene text not null, "by" text not null,
     question text not null, material text not null, probabilities text not null,
     choice text not null, taken text not null, threshold real not null, ref text,
     sources text not null default '[]', label text check(label in ('needed','unneeded','unclear')),
     label_why text, labelled_at text, next_label_at text not null default ''
   , route text, group_id text, tier integer, shadow integer not null default 0, adopted integer not null default 1, task text, stop_choice text);

CREATE TABLE decision_sweeps (
     source_id text not null, run_id text not null, at text not null,
     primary key(source_id, run_id)
   );

CREATE TABLE improve_goals (
     id text primary key, run_id text not null references runs(id), space_id text not null references spaces(id),
     name text not null, metric_command text not null, direction text not null check(direction in ('down','up')),
     target real, min_gain real not null default 0.01, max_rounds integer not null default 6 check(max_rounds between 1 and 20),
     until text, protect text not null default '[]', baseline real not null, best real not null, head text not null,
     rounds integer not null default 0, stale integer not null default 0,
     state text not null check(state in ('running','done','stopped')), stop_reason text,
     created_by text not null, created_at text not null, updated_at text not null
   );

CREATE TABLE improve_rounds (
     goal_id text not null references improve_goals(id), seq integer not null, at text not null,
     note text not null, expect text, from_commit text not null, to_commit text not null,
     before real not null, after real, verdict text not null check(verdict in ('kept','reverted','broken','protected','nothing')),
     why text not null, revert_commit text, primary key(goal_id, seq)
   );

CREATE TABLE repo_lessons (
     id text primary key, space_id text not null references spaces(id) on delete cascade,
     text text not null, pattern text, paths text, state text not null check(state in ('proposed','on','off')),
     evidence text not null default '[]', hits integer not null default 0, last_hit_at text,
     created_by text not null, created_at text not null, updated_at text not null,
     announced integer not null default 0
   );

CREATE TABLE item_flows (
     item_id text primary key references items(id), flow_id text not null, definition text not null,
     started_at text not null, ended_at text, auto_streak integer not null default 0,
     card text, started_by text not null, updated_at text not null
   , round integer not null default 1, round_started_at text, round_closed_at text, next_round_at text);

CREATE TABLE item_stages (
     item_id text not null references items(id), stage_id text not null,
     state text not null check(state in ('pending','gated','doing','blocked','done','skipped','stale')),
     attempt integer not null default 0, entered_at text, done_at text, "by" text, waiting_on text,
     evidence text not null default '[]', note text not null default '', ask_id text,
     since text not null, control text not null default '{}', updated_at text not null, round integer not null default 1, assignee text,
     primary key(item_id,stage_id)
   );

CREATE TABLE item_stage_log (
     id integer primary key autoincrement, item_id text not null references items(id), stage_id text not null,
     at text not null, from_state text, to_state text not null, actor text not null, run_id text,
     refs text not null default '[]', note text not null default '',
     sync_key text not null unique default (lower(hex(randomblob(16))))
   , round integer not null default 1, waiting_on text, event text);

CREATE TABLE reply_outcomes (
     run_id text primary key, at text not null, channel text not null default 'conversation',
     chat_id text, conversation_id text, message_id text,
     label text, confidence real, "by" text, evidence text not null default '[]', labelled_at text,
     revised_label text, revised_by text, revised_why text, revised_at text,
     due_at text not null
   , checked text, checked_label text, checked_by text, checked_why text, checked_pick text, checked_at text, task_id text, missing text, swept_at text, sweep_tries integer not null default 0, swept_by text);

CREATE TABLE flow_signals (
     id integer primary key autoincrement, at text not null, type text not null,
     keys text not null, item_id text not null, stage_id text not null, outcome text not null
   );

CREATE TABLE item_flow_rounds (
     item_id text not null references items(id), started_at text not null, round integer not null,
     ended_at text not null, stages text not null, updated_at text not null,
     primary key(item_id,started_at,round)
   );

CREATE TABLE study_directions (
     id text primary key, item_id text not null references items(id), round integer not null,
     goal text not null, approach text not null, acceptance text not null, env text not null default '', estimate text not null default '',
     state text not null check(state in ('proposed','confirmed','active','done','dropped')), conclusion text not null default '',
     note text not null default '', plan text not null default '[]', removed text not null default '[]', created_at text not null, updated_at text not null
   , baseline text not null default '{}', third_party integer not null default 0, allow_code integer not null default 0, workspace_run_id text);

CREATE TABLE study_trials (
     id text primary key, item_id text not null references items(id), direction_id text not null references study_directions(id),
     round integer not null, seq integer not null, object text not null, "check" text not null, env text not null default '',
     state text not null check(state in ('queued','running','reported','skipped')), result text check(result in ('passed','failed','blocked','unclear')),
     summary text not null default '', evidence text not null default '[]', run_id text, attempts integer not null default 0, prior text,
     findings text not null default '[]', unsure integer not null default 0, failures integer not null default 0,
     escalated integer not null default 0, created_at text not null, updated_at text not null
   , commits text not null default '{}', fix_of text, work_id text, peer text, peer_run text, peer_seen text, features text not null default '[]');

CREATE TABLE study_findings (
     id text primary key, item_id text not null references items(id), kind text not null check(kind in ('defect','gap','idea')),
     title text not null, repro text not null, trials text not null, round integer not null default 0, flow_started_at text,
     state text not null check(state in ('new','confirmed','rejected','later','duplicate')), state_reason text not null default '', same_as text,
     created_at text not null, updated_at text not null
   , work_id text, fixed_at text, fixed_note text not null default '', revised text, fix_queued_at text, fix_note text not null default '');

CREATE TABLE item_follow_cursors (
     item_id text not null, source_id text not null,
     started_at text not null, line integer not null default 0, source_updated_at text not null,
     seen text, updated_at text not null, primary key(item_id,source_id)
   );

CREATE TABLE item_changes (
     id text primary key, item_id text not null references items(id), at text not null,
     type text not null, summary text not null, detail text, req text,
     stages text not null default '[]', refs text not null, run_id text not null,
     status text not null default 'noted', ask_id text, updated_at text not null
   , due text, risk text, next text, origin text not null default 'follow', noise integer not null default 0, source_key text, sources text, added text);

CREATE TABLE flow_gate_grants (
     flow_id text not null, stage_id text not null, user_id text not null,
     granted_at text not null, revoked_at text, updated_at text not null,
     primary key(flow_id,stage_id,user_id)
   );

CREATE TABLE study_scopes (
     item_id text primary key references items(id), repos text not null default '[]',
     allow_code integer not null default 0, third_party integer not null default 0, updated_at text not null
   , push_remote text not null default '', push_prefix text not null default '', fix_ai text not null default '{}');

CREATE TABLE study_pushes (
     id text primary key, item_id text not null references items(id), trial_id text not null,
     repo text not null, remote text not null, branch text not null, "commit" text not null,
     note text not null, run_id text not null, round integer not null, flow_started_at text not null, at text not null
   );

CREATE TABLE git_commit_cursors (
     space_id text not null, branch text not null, commit_id text not null, updated_at text not null,
     tip text not null, tip_at text not null, pending text, processed text not null default '[]',
     primary key(space_id,branch)
   );

CREATE TABLE flow_objects (
     id text primary key, kind text not null, key text not null, title text not null,
     status text not null, link text not null, fields text not null default '[]',
     checked_at text, changed_at text not null, error text, updated_at text not null, revision text, revised_at text,
     unique(kind,key)
   );

CREATE TABLE item_flow_reviews (
     item_id text not null references items(id), started_at text not null, flow_id text not null, user_id text not null,
     ended_at text not null, how text not null, review text not null, coach_run text, updated_at text not null,
     primary key(item_id,started_at)
   );

CREATE TABLE listen_contexts (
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
   , user_id text not null default 'owner');

CREATE TABLE metrics (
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
   , why text not null default '', plan_ref text, defined_by text not null default 'agent', defined_run text, confirmed_at text, dropped_at text, owner_note text, view text);

CREATE TABLE metric_points (
     metric_id text not null references metrics(id) on delete cascade,
     at text not null,
     value real not null,
     dims text not null default '{}',
     note text,
     run_id text,
     created_at text not null,
     primary key(metric_id, at, dims)
   );

CREATE TABLE listen_problems (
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
   , source_spaces text);

CREATE TABLE item_next (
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

CREATE TABLE agent_work_tasks (
    id text primary key, work_id text not null references runs(id) on delete cascade, seq integer not null,
    title text not null, goal text not null, accept text not null, agent text, execution text, scope text not null, space_id text,
    required integer not null default 1, status text not null default 'pending',
    attempts text not null default '[]', report text not null default '', verdict text,
    run_id text, notice integer not null default 1, deadline_minutes integer not null,
    deadline_at text not null, created_at text not null, updated_at text not null, unique(work_id,seq)
  );

CREATE TABLE stored_file_refs(origin text not null, ref text not null, name text not null, target text not null,
  primary key(origin,ref,name,target)) without rowid;

CREATE TABLE stored_file_uploads(name text not null, user_id text not null, primary key(name,user_id));

CREATE TABLE stored_file_backfill(origin text primary key, pos integer not null, last integer not null);

CREATE TABLE plugin_subscriptions(plugin text not null,subscriber text not null,type text not null,primary key(plugin,subscriber,type));

CREATE TABLE plugin_events(seq integer primary key autoincrement,id text unique not null,at text not null,user_id text not null,body text not null);

CREATE TABLE plugin_deliveries(subscriber text not null,seq integer not null references plugin_events(seq) on delete cascade,
     entity text not null,state text not null default 'pending',attempts integer not null default 0,due integer not null default 0,error text,
     primary key(subscriber,seq));

CREATE TABLE member_capability_overrides (
    user_id text not null references users(id), capability text not null,
    scope_kind text not null check(scope_kind in ('global','space')), scope_id text not null,
    effect text not null check(effect in ('allow','deny')), created_at text not null, created_by text not null,
    updated_at text not null default '', revoked integer not null default 0,
    primary key(user_id,capability,scope_kind,scope_id)
  );

CREATE TABLE remote_grants (
     id text primary key, session_id text not null, user_id text not null references users(id),
     mode text not null check(mode in ('view','operate')), expires_at text not null,
     created_by text not null, created_at text not null, revoked_at text
   , ended text);

CREATE TABLE owner_choices (
     user_id text not null, kind text not null, target text not null, version text,
     choice text not null check(choice in ('keep','drop','later','merged')), into_ref text, reason text,
     until text, via text, at text not null, updated_at text not null,
     primary key(user_id,kind,target)
   );

CREATE TABLE outlet_deliveries (
    seq integer primary key, outlet text not null, object_id text not null, user_id text not null,
    op text not null, dedup text not null, urgency text not null, state text not null default 'pending', due integer not null,
    attempts integer not null default 0, updated text, error text, ref text, identities text,
    unique(outlet, object_id, op)
  );

CREATE TABLE egress_runs (
     run_id text primary key, seq integer not null, updated_at text not null,
     foreign key(run_id,seq) references run_events(run_id,seq) on delete cascade
   );

CREATE TABLE cloud_tool_usage (
     run_id text primary key references runs(id) on delete cascade, calls integer not null, errors integer not null default 0,
     last_error text, at text not null
   );

CREATE TABLE code_task_run_history (
     work_id text not null, seq integer not null, run_id text not null,
     primary key(work_id, seq, run_id),
     foreign key(work_id, seq) references code_tasks(work_id, seq) on delete cascade
   );

CREATE TABLE board_peer_polls (
     run_id text primary key, task_id text not null, device text not null, remote_run text,
     seen_at text not null, next_at text not null, deadline text not null
   );

CREATE TABLE credential_kinds(kind text primary key, plugin text not null, declaration text not null);

CREATE TABLE credential_holds(
     user_id text not null, kind text not null, state text not null default 'none',
     account_name text, expires_at real, refresh_at real, check_day text not null default '',
     checked_at text, sharing text not null, notified text not null default '{}',
     last_used_at text, error text, provision text, supplied_backends text not null default '[]',
     primary key(user_id,kind)
   );

CREATE TABLE credential_onboarding(user_id text primary key, notified_at text not null);

CREATE TABLE credential_access(
     kind text not null, resource text not null, user_id text not null references users(id) on delete cascade,
     allowed integer not null check(allowed in (0,1)), observed_at text not null, source text not null,
     apply_url text, apply_at text, primary key(kind,resource,user_id)
   );

CREATE TABLE credential_run_grants(
     root text not null references runs(id) on delete cascade, requester text not null, holder text not null,
     kind text not null, resource text not null, primary key(root,requester,holder,kind,resource)
   );

CREATE TABLE rule_run_as(rule_id text not null, user_id text not null, status text not null, reason text, ask_id text,
     updated_at text not null, primary key(rule_id, user_id));

CREATE TABLE situation_instances (
    id text primary key, context_id text not null, user_id text not null,
    item_id text not null unique, conversation_id text not null unique, space_id text not null,
    title text not null, status text not null check(status in ('active','ended')),
    started_at text not null, window_until text not null, current text not null,
    summary text, ended_at text, closing_run text, closing_deadline text
  , chat_id text, quiet_until text, mode text not null default 'lead' check(mode in ('lead','assist')), watch text not null default '[]');

CREATE TABLE situation_seen (
    context_id text not null, key text not null, instance_id text, at text not null,
    primary key(context_id,key)
  );

CREATE TABLE situation_feedback (
    seq integer primary key, instance_id text not null, run_id text, actor text not null, text text not null
  );

CREATE TABLE item_change_steps (
     id text primary key, change_id text not null references item_changes(id) on delete cascade,
     batch_id text not null, anchor text not null, item_id text not null, who text not null,
     step text not null, done_when text not null, waiting_for text, check_at text, state text not null,
     run_id text, ask_id text, result text, refs text, updated_at text not null);

CREATE TABLE plugin_hook_deliveries (
   id text primary key, plugin text not null, name text not null,
   key text, key_until integer, received_at integer not null,
   status text not null, due_at integer, attempts integer not null default 0, duration_ms integer,
   error text, duplicate_of text, duplicates integer not null default 0, last_duplicate_at integer,
   format text not null, envelope text, body text, body_hash text);

CREATE TABLE item_chat_follow (
     item_id text not null references items(id) on delete cascade,
     chat_id text not null, state text not null default 'active',
     empty_batches integer not null default 0, last_batch text,
     after_ms integer not null default 0, checked_at integer, clues text,
     evidence text, updated_at text not null, primary key(item_id,chat_id)
   );

CREATE TABLE reply_tasks (
     id text primary key, place text not null, chat_id text, conversation_id text,
     asker text, asker_name text not null default '', asker_kind text not null default '',
     first_at text not null, last_at text not null, title text not null default '', type_id text,
     topics text not null default '[]', outcome text not null default 'unclear', note text not null default '',
     rounds integer not null default 0, supplements integer not null default 0, corrections integer not null default 0,
     "by" text, run_id text, created_at text not null, updated_at text not null
   , nominated_at text);

CREATE TABLE task_types (
     id text primary key, name text not null, parent_id text, description text not null default '',
     spaces text not null default '[]', status text not null default 'active', merged_into text,
     defined_by text not null default 'agent', defined_run text, owner_note text,
     created_at text not null, updated_at text not null
   );

CREATE TABLE data_queries (
     id text primary key, task_id text, run_id text not null, space_id text,
     asker text, asker_name text not null default '', question text not null, definition text not null default '',
     sources text not null default '[]', result text not null default '', at text not null, updated_at text not null
   );

CREATE TABLE long_tasks (
     id text primary key, space_id text not null references spaces(id), user_id text not null,
     thread_id text not null unique references conversations(id) on delete cascade,
     item_id text not null unique references items(id) on delete cascade,
     goal text not null, ai text not null, status text not null default 'draft',
     brief text not null, confirmed_at text, supplements text not null default '[]',
     budget text not null, notifications text not null, notes text not null default '[]',
     state text not null default '{}', created_at text not null, updated_at text not null
   , source_kind text, source_id text, source_generation integer not null default 1);

CREATE TABLE agent_hosts (
     id text primary key, run_id text not null, slot text not null, profile_id text not null, cwd text not null,
     session_id text not null, agent text not null default '', caps text not null default '{}',
     system integer not null default 0, resumed integer not null default 0,
     host_pid integer, agent_pid integer, socket text not null, key text not null,
     token_hash text, private_tmp text, owner text not null, created_at text not null, updated_at text not null
   , ai text, relay_hash text);

CREATE TABLE pulled_repositories (
  space_id text not null references spaces(id) on delete cascade,
  checkout text not null, primary key(space_id, checkout)
);

CREATE TABLE ci_watches (
     id text primary key, user_id text not null, root_run_id text, run_id text, space_id text not null,
     provider text not null, repo text not null, branch text not null, sha text not null,
     state text not null, attempt integer not null default 0, lineage text not null,
     checks text, failure text, url text, note text, ask_id text, errors integer not null default 0,
     next_check_at text not null, checked integer not null default 0,
     created_at text not null, updated_at text not null, ended_at text
   );

CREATE TABLE lark_kb_pending (
     source_id text primary key, kb_id text not null, space_id text not null, read_at text not null
   );

CREATE TABLE lark_kb_failures (
     space_id text not null, url text not null, part text not null default 'page',
     kb_id text, crawl_id text, token text, title text not null default '',
     kind text not null default 'other', error text not null default '',
     tries integer not null default 1, at text not null, retry_at text,
     primary key (space_id, url, part)
   );

CREATE TABLE mock_sets (
     id text primary key, space_id text not null references spaces(id) on delete cascade,
     name text not null, sites text not null, repo text, content text not null, scenes text not null,
     revision integer not null, status text not null default 'active', conversation_id text,
     updated_by text not null, created_at text not null, updated_at text not null
   );

CREATE TABLE mock_set_sites (
     set_id text not null references mock_sets(id) on delete cascade,
     host_pattern text not null, path_prefix text not null, primary key(set_id,host_pattern,path_prefix)
   );

CREATE TABLE mock_set_revisions (
     set_id text not null references mock_sets(id) on delete cascade, revision integer not null,
     snapshot text not null, note text not null, updated_by text not null, updated_at text not null,
     primary key(set_id,revision)
   );

CREATE TABLE mock_proposals (
     id text primary key, set_id text not null, space_id text not null references spaces(id) on delete cascade,
     base_revision integer not null, changes text not null, guards text not null, result text not null,
     status text not null default 'pending', run_id text, conversation_id text, created_at text not null
   );

CREATE TABLE browser_watches (
     id text not null, user_id text not null references users(id), space_id text not null references spaces(id) on delete cascade,
     url text not null, url_key text not null, label text not null, locator text not null, condition text not null,
     interval_minutes integer not null, when_closed text not null, baseline_text text not null,
     rule_id text not null, state text not null default 'ok', paused integer not null default 0,
     last_checked_at text, last_changed_at text, created_at text not null, updated_at text not null, last_event_id text, last_result text,
     primary key(user_id,id)
   );

CREATE TABLE holiday_days (
     source_key text not null, date text not null, off integer not null check(off in (0,1)),
     name text, fetched_at text not null, primary key(source_key,date)
   );

CREATE TABLE holiday_fetches (
     source_key text not null, year integer not null, fetched_at text, count integer not null default 0,
     attempted_at text not null, error text, primary key(source_key,year)
   );

CREATE TABLE situation_guest_asks (message_id text primary key, sender_id text not null, at text not null);

CREATE TABLE situation_escalations (
     id text primary key, instance_id text not null, context_id text not null, scene text not null, note text not null,
     step integer not null default 0, status text not null, due_at text not null, started_at text not null,
     step_at text, targets text not null default '[]', responders text not null default '[]', steps text not null default '[]', run_id text not null
   );

CREATE TABLE situation_marks (
     seq integer primary key, instance_id text not null, context_id text not null, kind text not null, at text not null, data text not null, run_id text
   );

CREATE TABLE conversation_sessions (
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

CREATE TABLE eval_cases (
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
   , turns text not null default '[]');

CREATE TABLE eval_runs (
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

CREATE TABLE eval_results (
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
     at text not null, turns integer not null default 1, resolved_at integer, resolution_checked integer not null default 0,
     unique(eval_run_id, case_id, config)
   );

CREATE TABLE eval_pairs (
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
   );

CREATE TABLE source_findings (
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

CREATE TABLE profile_facts (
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
   , item_id text, kind_code text);

CREATE TABLE lark_chat_members (
     chat_id text not null,
     user_id text not null,
     since_ms integer,                          -- where their history starts, when their own connection told; null: all of it
     since_checked integer not null default 0,
     listed_at text not null,
     primary key (chat_id, user_id)
   );

CREATE TABLE lark_chat_member_sync (chat_id text primary key, checked_at text not null, ok integer not null, error text);

CREATE TABLE lark_doc_public (
     token text primary key,
     obj_type text not null,
     link_share text,
     open integer not null default 0,           -- readable by the whole company by link
     checked_at text not null,
     ok integer not null,
     error text
   );

CREATE TABLE chat_reads (
     chat_id text not null,
     message_id text not null,
     source_id text not null,                   -- the copy that reads it
     run_id text,                               -- the run that read it; null: that copy's 整理 has not yet
     at text not null,
     primary key (chat_id, message_id)
   );

CREATE TABLE distill_nominations (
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
   , target text, detail text not null default '');

CREATE TABLE distill_rechecks (target text primary key, task_id text not null, run_id text, at text not null);

CREATE TABLE work_record_changes (
     id integer primary key autoincrement, source_id text not null, at text not null,
     before text not null, after text not null, undone_at text
   );

CREATE TABLE command_trouble_reports(
     id text primary key, plugin text not null, program text not null, words text not null default '', kind text not null,
     pattern text not null, excerpt text not null, apply_prefix text, args_hash text not null, holder text not null,
     run_id text, why text not null default '', created_at text not null
   );

CREATE TABLE learned_command_troubles(
     id text primary key, plugin text not null, program text not null, words text not null default '', kind text not null,
     pattern text not null, excerpt text not null, apply_prefix text, run_id text, evidence text not null default '',
     created_at text not null, confirmed_at text not null, hits integer not null default 0, last_hit_at text,
     misses integer not null default 0, disabled integer not null default 0, disabled_at text, disabled_why text,
     covered_at text, proposal_id text, unique(plugin, program, kind, pattern)
   );

CREATE TABLE command_trouble_proposals(
     id text primary key, plugin text not null, ask_id text, run_id text, examples text not null, repo text,
     state text not null, created_at text not null, updated_at text not null
   );

CREATE TABLE distill_leads (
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
   , failures integer not null default 0, miss text not null default '{}');

CREATE TABLE incidents (
     id text primary key, area text not null, code text not null, severity text not null,
     message text not null, fingerprint text not null, run_id text, space_id text, user_id text,
     detail text, count integer not null default 1, first_at text not null, last_at text not null
   );

CREATE TABLE search_log (
     id text primary key, at text not null, run_id text not null, user_id text not null,
     purpose text not null check(purpose = 'answer'), query text not null, query_hash text not null,
     spaces integer, results text not null default '[]', top_score real,
     opened text not null default '[]', cited text not null default '[]', opened_other integer not null default 0
   );

CREATE TABLE search_seen (ref text primary key, space_id text not null, first_at text not null);

CREATE TABLE ask_vectors (
     id integer primary key, target_type text not null, target_id text not null, space_id text not null,
     ask text not null, embedding blob, unique(target_type,target_id,ask)
   );

CREATE TABLE pair_notes (
    id text primary key, at text not null, run_id text not null, scout_run_id text not null,
    conversation_id text not null, ref text not null, why text not null,
    state text not null check(state in ('delivered','late','seen','dropped')),
    delivered_at text, opened integer not null default 0, cited integer not null default 0,
    changed integer not null default 0,
    unique(run_id, ref)
  );

CREATE TABLE pair_checks (
    id text primary key, at text not null, run_id text not null, check_run_id text not null,
    conversation_id text not null, item integer not null check(item between 1 and 5),
    result text not null check(result in ('yes','no','na')), gap text not null, basis text not null,
    severity text check(severity in ('must','minor')),
    state text not null check(state in ('delivered','late','dropped','passed')),
    delivered_at text, changed integer check(changed in (0,1)), unique(check_run_id,item)
  );

CREATE TABLE web_usage (
     provider text not null, date text not null, calls integer not null default 0,
     estimated_usd real not null default 0, last_error text, error_at text,
     primary key (provider,date)
   );

CREATE TABLE web_research_tasks (
    id text primary key, provider text not null, remote_id text, question text not null,
    depth text not null, domains text not null default '[]', space_id text not null,
    user_id text not null, run_id text, thread_id text, target text not null,
    status text not null, estimated_usd real not null, created_at text not null,
    updated_at text not null, expires_at text not null, next_poll_at text not null,
    report_id text, error text, delivered_at text
   , delivery_cancelled_at text, delivery_error text, next_delivery_at text not null default '');

CREATE TABLE pair_looks (
    id text primary key, at text not null, run_id text not null, look_no integer not null,
    watch_run_id text unique, conversation_id text not null, elapsed_ms integer not null, tool_calls integer not null,
    signals text not null, verdict text check(verdict in ('ok','nudge','ask-owner')),
    text text not null default '', suggestion text not null default '', basis text not null default '', options text not null default '[]',
    state text not null default 'recorded' check(state in ('recorded','queued','delivered')),
    delivered_at text, ask_id text, owner_choice text check(owner_choice in ('continue','suggestion','stop')),
    skip_reason text, skip_detail text, unique(run_id,look_no)
  );

CREATE TABLE cite_anchors (
    holder text not null, source_id text not null, line_start integer not null, line_end integer not null,
    space_id text, quote text not null default '', quote_hash text not null default '',
    version text, snapshot text, truncated integer not null default 0,
    cur_start integer, cur_end integer, state text not null default 'same' check(state in ('same','moved','changed','gone')),
    checked_at text not null, created_at text not null, origin text,
    primary key (holder, source_id, line_start, line_end)
  );

CREATE TABLE pair_doubles (
    run_id text primary key, at text not null, conversation_id text not null,
    second_run_id text, second_ai text, merge_run_id text,
    result text not null check(result in ('running','merged','first','cancelled')), reason text, detail text,
    agreed integer, one_sided integer, conflicts integer, resolved integer, unresolved integer, wait_ms integer
  );

CREATE TABLE source_reads (
     origin_key text not null,
     version text not null,                     -- the platform's revision, else the text's hash
     source_id text not null,                   -- the copy that reads it
     run_id text,                               -- the run that read it; null: that copy's 整理 has not yet
     at text not null,
     primary key (origin_key, version)
   );

CREATE TABLE item_people (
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

CREATE TABLE line_joins (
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

CREATE TABLE uidesign_spec_proposals (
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

CREATE TABLE preview_records (
     id text primary key,
     run_id text not null,
     space_id text not null,
     name text not null,
     base text not null default '',             -- /pv/<id>/ when it was opened by path, else ''
     started_at text not null,
     ended_at text,
     end_kind text                              -- idle / omem: opening the link starts it again
   , direct_port integer);

CREATE TABLE preview_keys (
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

CREATE TABLE uidesign_briefs (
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

CREATE TABLE uidesign_checks (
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
   , baseline text, baseline_probe_id text);

CREATE TABLE uidesign_findings (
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

CREATE TABLE uidesign_protos (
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
   , stage text, stages text, promote text, promote_run_id text);

CREATE TABLE uidesign_proto_versions (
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

CREATE TABLE uidesign_comments (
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
   , patch text);

CREATE TABLE uidesign_pairs (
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

CREATE TABLE operation_facts (
    plugin text not null, op text not null, effect text check(effect in ('read','write')),
    label text, why text, source text, by text, ask_id text, run_id text,
    seen integer not null default 0, last_seen_at text, hits integer not null default 0, last_hit_at text,
    created_at text not null, updated_at text not null,
    primary key (plugin, op)
  );

CREATE TABLE sandbox_grants(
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

CREATE TABLE uidesign_figma_plugins (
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

CREATE TABLE ask_other_recipients (user_id text not null, ask_id text not null references asks(id) on delete cascade,
    primary key(user_id,ask_id));

CREATE TABLE proposals (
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

CREATE TABLE source_entries (
     id text primary key,
     space_id text not null,
     source_id text not null,
     proposal_id text,
     created_by text not null,
     created_at text not null,
     revoked_at text,
     revoked_by text,
     revoke_reason text
   );

CREATE TABLE injection_renders (
    day text not null, injection text not null, slot text not null,
    blocks integer not null, chars integer not null, items integer not null, blocks_without_items integer not null,
    primary key(day, injection, slot)
  );

CREATE TABLE "model_sends" (
    day text not null, site text not null, task text not null, lane text not null default '',
    provider text not null, model text not null, outcome text not null,
    sends integer not null, tokens_in integer not null, tokens_out integer not null,
    primary key(day, site, task, lane, provider, model, outcome)
  );

CREATE TABLE page_helps (
     space_id text not null, slug text not null, day text not null, n integer not null default 0,
     primary key(space_id, slug, day)
   );

CREATE TABLE source_reading_pace (
     source_id text primary key references sources(id) on delete cascade,
     user_id text not null,
     tier text not null,
     condition text,
     reason text not null,
     expires_at text not null,
     run_id text,
     cancelled_at text
   );

CREATE TABLE decision_plan_layers (
     id text primary key,
     task text not null,
     scope text not null,
     scope_id text not null,
     patch text not null,
     status text not null,
     "by" text not null,
     by_user text not null,
     reason text not null,
     created_at text not null,
     reverted_at text,
     replaces text references decision_plan_layers(id)
   );

CREATE TABLE omem_module_versions (
    module text primary key, version integer not null, updated_at text not null
  );

CREATE TABLE item_provider_targets (
        id text primary key, provider text not null, target text not null,
        user_id text not null references users(id), space_id text not null references spaces(id),
        mode text not null, import_mode text not null, enabled integer not null default 1, cursor text, error text, subjects text not null default '{}',
        unique(user_id, space_id, provider, target)
      );

CREATE TABLE external_item_links (
        item_id text primary key references items(id) on delete cascade,
        target_id text not null references item_provider_targets(id),
        provider text not null, user_id text not null, subjects text not null,
        direction text not null default 'pull', error text, revision text,
        external_key text not null, synced_at text not null, snapshot text not null, dismissed integer not null default 0,
        unique(provider, user_id, subjects, external_key)
      );

CREATE TABLE item_provider_writes (
        id text primary key, item_id text not null unique references external_item_links(item_id) on delete cascade,
        status text not null, revision text not null, ask_id text, state text not null, error text
      );

CREATE INDEX sources_space on sources(space_id, kind, updated_at);

CREATE INDEX chunks_source on chunks(source_id, ord);

CREATE INDEX symbols_name on symbols(space_id, name);

CREATE INDEX code_refs_to on code_refs(space_id, to_name);

CREATE INDEX page_cites_source on page_cites(source_id);

CREATE INDEX memories_space on memories(space_id, status);

CREATE INDEX items_open on items(status, remind_at);

CREATE INDEX messages_conv on messages(conversation_id, created_at);

CREATE INDEX runs_status on runs(status, created_at);

CREATE INDEX cards_due on cards(space_id, suspended, due_at);

CREATE INDEX code_refs_target on code_refs(to_source_id, to_qname);

CREATE INDEX code_refs_from on code_refs(source_id, from_qname);

CREATE INDEX conversations_key on conversations(channel, external_id, status);

CREATE INDEX runs_lane on runs(lane, status);

CREATE INDEX items_user on items(user_id, status);

CREATE INDEX conversations_user on conversations(user_id, updated_at);

CREATE INDEX cards_user on cards(user_id, suspended, due_at);

CREATE INDEX card_interactions_msg on card_interactions(message_id);

CREATE INDEX runs_quiet on runs(quiet, created_at);

CREATE INDEX memories_review on memories(reviewed_at, status);

CREATE INDEX memory_rejections_at on memory_rejections(at);

CREATE INDEX shadow_writes_run on shadow_writes(parent_run_id, run_id);

CREATE INDEX lark_messages_chat on lark_messages(chat_id, create_ms);

CREATE INDEX lark_messages_source on lark_messages(source_id, line);

CREATE UNIQUE INDEX lark_people_email on lark_people(email) where email is not null;

CREATE INDEX lark_people_user on lark_people(user_id);

CREATE INDEX lark_people_name on lark_people(name);

CREATE INDEX memory_recalls_mem on memory_recalls(memory_id, at);

CREATE INDEX profile_proposals_target on profile_proposals(target, status);

CREATE INDEX rule_firings_rule on rule_firings(rule_id, at);

CREATE INDEX lark_messages_chat_cursor on lark_messages(chat_id,create_ms,message_id);

CREATE INDEX asks_conversation on asks(conversation_id, status);

CREATE INDEX asks_run on asks(run_id);

CREATE INDEX asks_pending on asks(status, created_at);

CREATE INDEX reviews_run on reviews(code_run_id, round);

CREATE INDEX review_findings_review on review_findings(review_id);

CREATE INDEX memories_folder on memories(space_id, folder);

CREATE INDEX sources_chat on sources(json_extract(meta, '$.chatId')) where json_extract(meta, '$.chatId') is not null;

CREATE INDEX sources_attention on sources(space_id, attention) where attention is not null;

CREATE INDEX source_notes_source on source_notes(source_id);

CREATE INDEX item_materials_ref on item_materials(kind, ref);

CREATE UNIQUE INDEX item_events_sync on item_events(sync_key) where sync_key != '';

CREATE UNIQUE INDEX memory_recalls_sync on memory_recalls(sync_key) where sync_key != '';

CREATE UNIQUE INDEX rule_firings_sync on rule_firings(sync_key) where sync_key != '';

CREATE UNIQUE INDEX source_moves_sync on source_moves(sync_key) where sync_key != '';

CREATE UNIQUE INDEX review_findings_sync on review_findings(sync_key) where sync_key != '';

CREATE UNIQUE INDEX source_notes_sync on source_notes(sync_key) where sync_key != '';

CREATE UNIQUE INDEX item_materials_sync on item_materials(sync_key) where sync_key != '';

CREATE UNIQUE INDEX archive_rules_sync on archive_rules(sync_key) where sync_key != '';

CREATE UNIQUE INDEX attention_rules_sync on attention_rules(sync_key) where sync_key != '';

CREATE UNIQUE INDEX reviews_sync on reviews(sync_key) where sync_key != '';

CREATE UNIQUE INDEX asks_sync on asks(sync_key) where sync_key != '';

CREATE UNIQUE INDEX lark_messages_sync on lark_messages(sync_key) where sync_key != '';

CREATE UNIQUE INDEX item_update_proposals_sync on item_update_proposals(sync_key) where sync_key != '';

CREATE UNIQUE INDEX profile_proposals_sync on profile_proposals(sync_key) where sync_key != '';

CREATE UNIQUE INDEX source_routes_sync on source_routes(sync_key) where sync_key != '';

CREATE UNIQUE INDEX source_locations_sync on source_locations(sync_key) where sync_key != '';

CREATE UNIQUE INDEX item_checks_sync on item_checks(sync_key) where sync_key != '';

CREATE UNIQUE INDEX chat_settings_sync on chat_settings(sync_key) where sync_key != '';

CREATE UNIQUE INDEX digest_done_sync on digest_done(sync_key) where sync_key != '';

CREATE UNIQUE INDEX plugin_records_key on plugin_records(plugin, user_id, collection, key);

CREATE INDEX plugin_records_recent on plugin_records(plugin, user_id, collection, created_at);

CREATE INDEX plugin_blocks_conversation on plugin_blocks(conversation_id, created_at);

CREATE INDEX lark_meetings_status on lark_meetings(status, updated_at);

CREATE INDEX lark_meeting_lines_seq on lark_meeting_lines(meeting_id, seq);

CREATE INDEX shares_user on shares(user_id, created_at);

CREATE INDEX shares_run on shares(run_id);

CREATE INDEX page_aliases_slug on page_aliases(space_id, slug);

CREATE INDEX lark_sent_run on lark_sent(run_id);

CREATE INDEX feedback_message on feedback(message_id);

CREATE INDEX feedback_run on feedback(run_id, at);

CREATE INDEX feedback_at on feedback(at);

CREATE INDEX wiki_nodes_parent on wiki_nodes(parent_token);

CREATE INDEX wiki_nodes_obj on wiki_nodes(obj_token) where obj_token is not null;

CREATE INDEX source_cites_ref on source_cites(ref);

CREATE INDEX source_aliases_target on source_aliases(source_id);

CREATE INDEX replays_base on replays(base_run_id, axis);

CREATE INDEX replays_at on replays(at);

CREATE INDEX replay_effects_replay on replay_effects(replay_id);

CREATE INDEX replay_effects_target on replay_effects(target_kind, target_id, effect);

CREATE INDEX wiki_spaces_status on wiki_spaces(status) where discovered_at is not null;

CREATE INDEX lark_kb_reads_kb on lark_kb_reads(kb_id, at);

CREATE INDEX lark_kb_reads_at on lark_kb_reads(at);

CREATE INDEX file_variants_file on file_variants(file) where file is not null;

CREATE INDEX req_nodes_tree on req_nodes(space_id, parent_id, seq);

CREATE INDEX req_versions_node on req_versions(node_id, version);

CREATE INDEX req_links_to on req_links(to_id);

CREATE INDEX req_status_node on req_status(node_id, at);

CREATE UNIQUE INDEX code_tasks_sync on code_tasks(sync_key) where sync_key != '';

CREATE INDEX identities_user on identities(user_id);

CREATE INDEX auth_sessions_user on auth_sessions(user_id);

CREATE INDEX sources_origin on sources(origin_key) where origin_key is not null;

CREATE INDEX lark_message_lines_message on lark_message_lines(message_id);

CREATE INDEX change_log_space on change_log(space_id, seq);

CREATE INDEX chunks_text_head on chunks(length(text), substr(text, 1, 80)) where embedding is not null;

CREATE INDEX chunks_vector_space on chunks(space_id, id) where embedding is not null;

CREATE INDEX symbols_source on symbols(source_id);

CREATE INDEX source_locations_source on source_locations(source_id);

CREATE INDEX runs_continue_from on runs(json_extract(input, '$.continueFrom'));

CREATE INDEX runs_parent on runs(parent_id);

CREATE INDEX spaces_parent on spaces(parent_id) where parent_id is not null;

CREATE INDEX remote_recordings_user on remote_recordings(user_id, created_at);

CREATE INDEX lark_doc_subscriptions_source on lark_doc_subscriptions(source_id) where source_id is not null;

CREATE INDEX lark_doc_subscriptions_link on lark_doc_subscriptions(link);

CREATE INDEX voice_sessions_user on voice_sessions(user_id, purpose, started_at);

CREATE INDEX run_artifacts_work on run_artifacts(work_id, created_at);

CREATE INDEX run_artifacts_run on run_artifacts(run_id);

CREATE INDEX ui_views_conversation on ui_views(conversation_id, created_at);

CREATE INDEX ui_views_run on ui_views(run_id);

CREATE INDEX ui_pages_conversation on ui_pages(conversation_id);

CREATE INDEX req_tests_node on req_tests(node_id, at);

CREATE INDEX req_tests_run on req_tests(run_id);

CREATE INDEX req_tests_work on req_tests(work_id);

CREATE INDEX run_artifacts_sha on run_artifacts(sha);

CREATE INDEX vector_log_space on vector_log(space_id, seq);

CREATE INDEX page_cites_page on page_cites(page_id);

CREATE INDEX symbols_qname on symbols(qname);

CREATE INDEX symbols_any_name on symbols(name);

CREATE INDEX designs_item on designs(item_id, updated_at);

CREATE INDEX designs_space on designs(space_id, updated_at);

CREATE INDEX designs_work on designs(work_id);

CREATE INDEX run_scope_key on run_scope(kind, key);

CREATE INDEX archive_recheck_order on archive_recheck(priority, queued_at);

CREATE INDEX wiki_questions_page on wiki_questions(space_id, page, status);

CREATE INDEX wiki_questions_status on wiki_questions(space_id, status, importance);

CREATE INDEX sources_wiki_parent on sources(json_extract(meta, '$.wikiParentNodeToken')) where json_extract(meta, '$.wikiParentNodeToken') is not null;

CREATE INDEX source_moves_source on source_moves(source_id, id);

CREATE INDEX source_routes_verdict on source_routes(verdict) where verdict is not null;

CREATE INDEX sources_wiki_space on sources(json_extract(meta, '$.wikiSpaceId'), space_id) where json_extract(meta, '$.wikiSpaceId') is not null;

CREATE INDEX wiki_node_homes_kb on wiki_node_homes(wiki_space_id);

CREATE INDEX runs_trigger_by on runs(trigger_by, created_at) where trigger_by is not null;

CREATE INDEX reply_samples_asker on reply_samples(asker_id, created_at);

CREATE INDEX reply_samples_chat on reply_samples(chat_id, created_at);

CREATE INDEX reply_samples_open on reply_samples(created_at) where settled_at is null;

CREATE INDEX reply_samples_handle on reply_samples(handle_run) where handle_run is not null;

CREATE INDEX fed_outbox_waiting on fed_outbox(created_at) where status = 'waiting';

CREATE INDEX chunks_unembedded on chunks(space_id) where embedding is null;

CREATE INDEX memory_recalls_run on memory_recalls(run_id);

CREATE INDEX page_writes_at on page_writes(at);

CREATE INDEX page_writes_page on page_writes(space_id, slug, at);

CREATE INDEX quality_audits_pipeline on quality_audits(pipeline, at);

CREATE INDEX quality_audits_target on quality_audits(space_id, target, at);

CREATE INDEX runs_code_history on runs(space_id, created_at) where kind = 'code';

CREATE INDEX notifications_outcome_pending on notifications(at) where outcome is null and user_id = 'owner'
     and coalesce(json_extract(context, '$.urgency'), '') != 'silent'
     and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null;

CREATE INDEX notifications_user_at on notifications(user_id, at);

CREATE INDEX item_events_item_at on item_events(item_id, at);

CREATE INDEX page_corrections_space on page_corrections(space_id, at desc);

CREATE INDEX page_writes_latest on page_writes(space_id, slug, id desc);

CREATE INDEX page_writes_space_at on page_writes(space_id, at);

CREATE INDEX sources_agent_attention on sources(space_id, attention_at) where attention_by = 'agent' and deleted_at is null;

CREATE INDEX quality_audits_decision on quality_audits(space_id, target, written_at) where category = 'level';

CREATE INDEX quality_audits_level_review on quality_audits(space_id, target) where category = 'level' and verdict = 'wrong' and resolved_at is null;

CREATE INDEX source_node_levels_agent on source_node_levels(space_id, updated_at) where by = 'agent' and status = 'active';

CREATE INDEX decisions_scene_at on decisions(scene, at);

CREATE INDEX decisions_at on decisions(at);

CREATE INDEX decisions_pending on decisions(next_label_at, at) where label is null and scene in ('heartbeat','triage');

CREATE INDEX decisions_ref on decisions(ref);

CREATE INDEX decision_sweeps_source_at on decision_sweeps(source_id, at);

CREATE INDEX decision_sweeps_at on decision_sweeps(at);

CREATE INDEX notifications_run on notifications(json_extract(context, '$.runId'), at);

CREATE INDEX item_events_run on item_events(run_id);

CREATE UNIQUE INDEX improve_one_running on improve_goals(run_id) where state = 'running';

CREATE INDEX repo_lessons_space_state on repo_lessons(space_id, state, hits desc, created_at desc);

CREATE INDEX runs_insights on runs(created_at, id, kind, status, space_id, user_id, trigger_by, profile_id, ai, started_at, finished_at, roles, quiet,
     json_extract(input, '$.spec'), json_extract(trigger, '$.via'), json_extract(trigger, '$.where'), coalesce(json_extract(input, '$.lark.bot'), json_extract(input, '$.bot')),
     json_extract(input, '$.continueFrom'), json_extract(output, '$.appliedAt'), json_extract(output, '$.discardedAt'),
     json_extract(output, '$.verdict'), json_extract(output, '$.triage.action'), json_extract(output, '$.handleRun'),
     json_extract(output, '$.joined'), json_extract(input, '$.waited'));

CREATE INDEX item_stage_log_item_at on item_stage_log(item_id,at);

CREATE INDEX item_stage_log_at on item_stage_log(at);

CREATE INDEX reply_outcomes_due on reply_outcomes(due_at) where label is null;

CREATE INDEX reply_outcomes_at on reply_outcomes(at);

CREATE INDEX reply_outcomes_chat on reply_outcomes(chat_id, at);

CREATE INDEX study_directions_item on study_directions(item_id,state,round);

CREATE INDEX study_trials_item on study_trials(item_id,direction_id,state,seq);

CREATE INDEX study_trials_round on study_trials(item_id,round,result);

CREATE INDEX study_findings_item on study_findings(item_id,state,created_at);

CREATE INDEX item_changes_item_at on item_changes(item_id,at);

CREATE INDEX study_trials_fix on study_trials(fix_of,work_id,seq);

CREATE INDEX study_pushes_item on study_pushes(item_id,at);

CREATE INDEX sources_uri on sources(uri);

CREATE INDEX item_flow_reviews_flow on item_flow_reviews(flow_id,user_id,ended_at);

CREATE INDEX lark_message_lines_line on lark_message_lines(source_id,line);

CREATE INDEX listen_contexts_item on listen_contexts(item_id);

CREATE INDEX reply_samples_context on reply_samples(context_id, created_at);

CREATE INDEX metrics_item on metrics(item_id);

CREATE INDEX listen_problems_place on listen_problems(context_id, chat_id, topic_id, updated_at);

CREATE INDEX listen_problems_chat on listen_problems(chat_id, state);

CREATE INDEX listen_problems_recheck on listen_problems(recheck_at) where recheck_at is not null;

CREATE INDEX items_parent on items(parent_id);

CREATE INDEX item_next_item on item_next(item_id, status, created_at);

CREATE INDEX asks_deferred on asks(json_extract(context,'$.deferredUntil')) where status='pending' and json_extract(context,'$.deferredUntil') is not null;

CREATE INDEX pending_stages on item_stages(since) where state='gated' or waiting_on='owner' or (state='doing' and "by"='owner');

CREATE INDEX pending_changes on item_changes(at desc) where status='asked';

CREATE INDEX pending_updates on item_update_proposals(user_id,created_at desc) where status='pending';

CREATE INDEX pending_metrics on metrics(created_at desc) where status='proposed';

CREATE INDEX pending_profiles on profile_proposals(created_at desc) where status='pending';

CREATE INDEX pending_drafts on card_interactions(created_at desc) where status='open' and purpose in ('draft','mention-reply','watch-draft','meeting-answer');

CREATE INDEX pending_user_asks on asks(user_id,created_at desc,id) where status='pending';

CREATE INDEX work_task_active on agent_work_tasks(deadline_at) where status in ('pending','running','rejected');

CREATE INDEX work_task_run on agent_work_tasks(run_id);

CREATE INDEX stored_files_by_name on stored_file_refs(name,origin,target);

CREATE INDEX cached_chat_files on kv(value,key) where key glob 'lark_res:*';

CREATE INDEX notifications_pushed_message on notifications(json_extract(context,'$.pushed.messageId'));

CREATE INDEX notifications_lark_message on notifications(json_extract(context,'$.larkMessageId'));

CREATE INDEX listen_contexts_conversation on listen_contexts(conversation_id);

CREATE INDEX metric_points_series_at on metric_points(metric_id,dims,at);

CREATE INDEX runs_work_conversation on runs(json_extract(output,'$.agentWork.workConversationId'),created_at desc) where json_extract(output,'$.agentWork.workConversationId') is not null;

CREATE INDEX asks_operation_target on asks(json_extract(context,'$.key'),json_extract(context,'$.chain'),status,answered_at desc);

CREATE INDEX asks_operation_run on asks(json_extract(context,'$.runKey'),status);

CREATE INDEX asks_operation_expiry on asks(json_extract(context,'$.expiresAt')) where status='pending' and json_extract(context,'$.handler')='command-gate';

CREATE INDEX plugin_subscriptions_type on plugin_subscriptions(type);

CREATE INDEX plugin_events_at on plugin_events(at);

CREATE INDEX plugin_deliveries_seq on plugin_deliveries(seq);

CREATE INDEX plugin_deliveries_due on plugin_deliveries(subscriber,state,due,seq);

CREATE INDEX plugin_deliveries_order on plugin_deliveries(subscriber,entity,seq) where state!='done';

CREATE INDEX members_by_user on space_members(user_id,space_id);

CREATE INDEX rules_by_space on rules(space_id,created_at);

CREATE INDEX review_findings_checked_run on review_findings(checked_run) where checked_run is not null;

CREATE INDEX review_thread_due on review_findings(coalesce(json_extract(external,'$.checkedAt'),''),id)
     where json_extract(external,'$.delivery')='published' and json_extract(external,'$.state') in ('open','replied');

CREATE INDEX review_thread_object on review_findings(json_extract(external,'$.object'),coalesce(json_extract(external,'$.checkedAt'),''),id)
     where json_extract(external,'$.delivery')='published' and json_extract(external,'$.state') in ('open','replied');

CREATE UNIQUE INDEX remote_grants_member on remote_grants(session_id,user_id) where revoked_at is null;

CREATE UNIQUE INDEX item_changes_source on item_changes(item_id,type,source_key) where source_key is not null;

CREATE INDEX handled_messages_message on handled_messages(message_id);

CREATE INDEX rule_handled_key on rule_handled(key);

CREATE INDEX rule_firings_event on rule_firings(event_key);

CREATE INDEX owner_choices_recent on owner_choices(user_id,at desc);

CREATE INDEX outlet_due on outlet_deliveries(state,due);

CREATE INDEX outlet_history on outlet_deliveries(user_id,outlet,updated desc);

CREATE INDEX outlet_dedup on outlet_deliveries(outlet,dedup,seq);

CREATE UNIQUE INDEX outlet_ask_ref on outlet_deliveries(outlet,ref,user_id) where op='ask';

CREATE INDEX outlet_object on outlet_deliveries(object_id,op);

CREATE INDEX notifications_pushed_at on notifications(user_id,json_extract(context,'$.pushed.channel'),json_extract(context,'$.pushed.at') desc)
    where json_extract(context,'$.pushed.channel') is not null;

CREATE INDEX egress_recent on egress_runs(updated_at desc);

CREATE INDEX asks_egress_pending on asks(created_at desc) where status='pending' and json_type(context,'$.egressFallback') is not null;

CREATE INDEX remote_grants_recent on remote_grants(user_id,revoked_at) where ended is not null;

CREATE INDEX remote_grant_candidates on member_capability_overrides(capability,user_id)
     where capability in ('remote.view','remote.operate') and revoked=0 and effect='allow';

CREATE INDEX cloud_tool_usage_at on cloud_tool_usage(at);

CREATE INDEX progress_runs_item on runs(json_extract(input,'$.itemId'),created_at desc) where json_extract(input,'$.itemId') is not null;

CREATE INDEX progress_thread_item on conversations(json_extract(settings,'$.itemId')) where json_extract(settings,'$.itemId') is not null;

CREATE INDEX progress_board_item on runs(json_extract(output,'$.turnContext.item.id'),created_at desc) where json_extract(output,'$.turnContext.item.id') is not null;

CREATE INDEX progress_tokens on run_events(run_id,seq desc) where type='usage' and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer';

CREATE INDEX progress_review_checks on run_events(run_id,json_extract(data,'$.check'))
     where json_extract(data,'$.phase')='reviewer';

CREATE INDEX progress_code_takeovers on run_events(run_id)
     where type='status' and json_extract(data,'$.text') glob '这一轮做 T*';

CREATE INDEX flow_signal_stage on flow_signals(item_id,stage_id,type,id desc);

CREATE INDEX flow_signal_age on flow_signals(at);

CREATE INDEX doing_flow_stages on item_stages(item_id,stage_id) where state='doing';

CREATE INDEX flow_runner_deadlines on item_stages(json_extract(control,'$.runnerDeadline'))
     where state='doing' and json_extract(control,'$.reported') is not 1;

CREATE UNIQUE INDEX peer_work_attempt on runs(json_extract(input,'$.pair'),json_extract(input,'$.request.key'))
     where kind='peer-work';

CREATE INDEX board_peer_due on board_peer_polls(next_at);

CREATE INDEX spaces_with_skills on spaces(id) where instr(settings, '"skills"') > 0;

CREATE INDEX memories_unembedded on memories(space_id) where status = 'active' and embedding is null;

CREATE INDEX memories_embedded on memories(status, space_id) where embedding is not null;

CREATE INDEX rules_full_access on rules(id,name) where instr(json(actions), '"fullAccess":true') > 0;

CREATE INDEX credential_refresh_due on credential_holds(refresh_at) where state='logged-in';

CREATE INDEX credential_check_due on credential_holds(check_day,user_id,kind);

CREATE INDEX credential_lenders on credential_holds(kind,state,last_used_at desc);

CREATE INDEX credential_access_resource on credential_access(resource,kind,observed_at desc);

CREATE INDEX credential_ask_expiry on asks(json_extract(context,'$.expiresAt'))
     where status='pending' and json_extract(context,'$.handler')='credential-confirm';

CREATE INDEX card_ask_id on card_interactions(json_extract(payload,'$.askId')) where purpose='ask';

CREATE INDEX credential_application on credential_access(kind,resource,apply_at desc);

CREATE INDEX situation_context_started on situation_instances(user_id,context_id,started_at desc);

CREATE INDEX situation_owner_messages on messages(created_at,id) where role='user';

CREATE INDEX situation_owner_lark on lark_messages(create_ms,message_id) where sender_kind='owner';

CREATE INDEX situation_active on situation_instances(user_id,window_until) where status='active';

CREATE INDEX situation_seen_instance on situation_seen(instance_id);

CREATE INDEX situation_feedback_instance on situation_feedback(instance_id,seq);

CREATE INDEX item_change_steps_change on item_change_steps(change_id,id);

CREATE INDEX item_change_steps_batch on item_change_steps(batch_id,id);

CREATE INDEX item_change_steps_ready on item_change_steps(check_at,batch_id) where state in ('pending','waiting');

CREATE INDEX plugin_hook_key on plugin_hook_deliveries(plugin,name,key,key_until) where key_until is not null;

CREATE INDEX plugin_hook_due on plugin_hook_deliveries(due_at) where status='pending';

CREATE INDEX plugin_hook_pending on plugin_hook_deliveries(status) where body is not null;

CREATE INDEX plugin_hook_recent on plugin_hook_deliveries(plugin,name,received_at desc);

CREATE INDEX plugin_hook_received on plugin_hook_deliveries(received_at);

CREATE INDEX ai_choice_at on run_events(at) where type='status' and json_type(data,'$.choice')='object';

CREATE INDEX reply_tasks_place on reply_tasks(place, last_at);

CREATE INDEX reply_tasks_first on reply_tasks(first_at);

CREATE INDEX reply_tasks_type on reply_tasks(type_id, first_at);

CREATE INDEX data_queries_at on data_queries(at);

CREATE INDEX data_queries_run on data_queries(run_id);

CREATE INDEX reply_outcomes_task on reply_outcomes(task_id);

CREATE INDEX reply_outcomes_unswept on reply_outcomes(at) where swept_at is null;

CREATE INDEX long_tasks_space on long_tasks(space_id, updated_at desc);

CREATE INDEX long_tasks_user on long_tasks(user_id, updated_at desc);

CREATE INDEX long_tasks_open_items on long_tasks(item_id) where status in ('draft','active','paused');

CREATE INDEX long_tasks_updated on long_tasks(updated_at desc);

CREATE INDEX supervised_code_rounds on runs(json_extract(input,'$.longTaskId'))
     where kind='code' and json_extract(input,'$.longTaskId') is not null;

CREATE UNIQUE INDEX long_tasks_source on long_tasks(source_kind,source_id,source_generation) where source_kind is not null;

CREATE INDEX conversation_children on conversations(parent_id) where parent_id is not null;

CREATE INDEX supervised_pending_asks on asks(json_extract(context,'$.supervisorTaskId'))
     where status='pending' and json_extract(context,'$.supervisorTaskId') is not null;

CREATE INDEX item_flows_unfinished on item_flows(item_id) where ended_at is null;

CREATE INDEX runs_done_code_verdict on runs(json_extract(output,'$.verdict')) where kind='code' and status='done';

CREATE INDEX sources_recent_in_space on sources(space_id, updated_at desc) where deleted_at is null;

CREATE INDEX agent_hosts_run on agent_hosts(run_id, slot);

CREATE INDEX ci_watches_due on ci_watches(next_check_at) where state = 'watching';

CREATE INDEX ci_watches_root on ci_watches(root_run_id);

CREATE INDEX ci_watches_lineage on ci_watches(lineage, created_at);

CREATE INDEX ci_watches_commit on ci_watches(repo, sha);

CREATE INDEX lark_kb_pending_kb on lark_kb_pending(kb_id, read_at);

CREATE INDEX lark_kb_failures_kb on lark_kb_failures(kb_id, kind);

CREATE INDEX sources_uri_browser on sources(uri collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;

CREATE INDEX sources_page_url on sources(json_extract(meta, '$.pageUrl') collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;

CREATE INDEX remote_recordings_target on remote_recordings(target collate nocase, skill, created_at, user_id) where skill is not null and skill != '';

CREATE INDEX mock_sets_space on mock_sets(space_id,status,id);

CREATE INDEX mock_sites_host on mock_set_sites(host_pattern,set_id,path_prefix);

CREATE INDEX mock_proposals_set on mock_proposals(set_id,status,id);

CREATE INDEX spaces_with_mock_sites on spaces(id) where json_type(settings,'$.sites')='array';

CREATE INDEX asks_browser_pending on asks(json_extract(context,'$.browser.browserId'),created_at)
    where status='pending' and json_type(context,'$.browser')='object';

CREATE INDEX browser_watches_url on browser_watches(user_id,url_key,created_at);

CREATE INDEX browser_watches_rule on browser_watches(rule_id);

CREATE INDEX situation_active_chat on situation_instances(chat_id,context_id,started_at desc)
    where status='active' and chat_id is not null;

CREATE INDEX lark_chat_human_time on lark_messages(chat_id,create_ms desc)
    where sender_kind in ('owner','user');

CREATE INDEX situation_quiet_due on situation_instances(user_id,quiet_until) where status='active' and quiet_until is not null;

CREATE INDEX situation_guest_sender_at on situation_guest_asks(sender_id,at);

CREATE INDEX guest_run_sender_at on runs(json_extract(input,'$.senderId'),created_at) where kind='guest';

CREATE UNIQUE INDEX situation_escalation_pending on situation_escalations(instance_id) where status='waiting';

CREATE INDEX situation_escalation_due on situation_escalations(status,due_at);

CREATE INDEX situation_escalation_instance on situation_escalations(instance_id,started_at);

CREATE INDEX situation_marks_context_kind_at on situation_marks(context_id,kind,at);

CREATE INDEX situation_marks_context_at on situation_marks(context_id,at);

CREATE INDEX situation_marks_instance_kind on situation_marks(instance_id,kind,seq);

CREATE UNIQUE INDEX situation_first_response on situation_marks(instance_id) where kind='first-response';

CREATE INDEX conversation_sessions_session on conversation_sessions(agent_session);

CREATE INDEX conversation_sessions_person on conversation_sessions(person);

CREATE INDEX eval_cases_status on eval_cases(user_id, status, created_at);

CREATE INDEX eval_runs_at on eval_runs(user_id, created_at);

CREATE INDEX eval_results_case on eval_results(case_id, at);

CREATE INDEX mock_proposals_conversation on mock_proposals(conversation_id,status,id);

CREATE INDEX source_findings_item on source_findings(item_id, created_at) where item_id is not null;

CREATE INDEX source_findings_source on source_findings(source_id, created_at);

CREATE INDEX source_findings_chat on source_findings(chat_id, created_at) where chat_id is not null;

CREATE INDEX source_findings_revises on source_findings(revises) where revises is not null;

CREATE INDEX profile_facts_subject on profile_facts(subject, aspect, updated_at);

CREATE INDEX profile_facts_revises on profile_facts(revises) where revises is not null;

CREATE INDEX lark_messages_sender on lark_messages(sender_id, chat_id, create_ms);

CREATE INDEX lark_doc_links_chat on lark_doc_links(chat_id);

CREATE INDEX lark_chat_members_user on lark_chat_members(user_id);

CREATE INDEX chat_reads_run on chat_reads(run_id);

CREATE INDEX profile_facts_item on profile_facts(item_id) where item_id is not null;

CREATE INDEX distill_nominations_status on distill_nominations(status, space_id, kind);

CREATE INDEX distill_nominations_task on distill_nominations(task_id) where task_id is not null;

CREATE UNIQUE INDEX distill_nominations_query on distill_nominations(query_id) where query_id is not null;

CREATE UNIQUE INDEX distill_nominations_finding on distill_nominations(finding_id) where finding_id is not null;

CREATE INDEX work_record_changes_source on work_record_changes(source_id);

CREATE INDEX command_trouble_reports_command on command_trouble_reports(plugin, program, args_hash);

CREATE INDEX command_trouble_proposals_plugin on command_trouble_proposals(plugin, created_at);

CREATE UNIQUE INDEX eval_cases_run on eval_cases(base_run_id) where kind = 'ask' and base_run_id is not null and status != 'deleted';

CREATE INDEX runs_eval_conversation on runs(json_extract(input, '$.conversationId'), created_at);

CREATE INDEX distill_nominations_target on distill_nominations(target) where target is not null;

CREATE UNIQUE INDEX distill_leads_ref on distill_leads(kind, ref_id);

CREATE INDEX distill_leads_open on distill_leads(space_id, created_at) where outcome is null;

CREATE INDEX incidents_fingerprint on incidents(area,code,fingerprint,last_at desc);

CREATE INDEX incidents_last on incidents(last_at desc,id);

CREATE INDEX incidents_area_last on incidents(area,last_at desc);

CREATE INDEX search_log_run on search_log(run_id);

CREATE INDEX search_log_at on search_log(at);

CREATE INDEX search_seen_first on search_seen(first_at);

CREATE INDEX reply_tasks_run on reply_tasks(run_id);

CREATE INDEX sources_definitions on sources(space_id, captured_at, id, title)
     where kind = 'work' and deleted_at is null and uri like 'work/数据/口径/%';

CREATE INDEX ask_vectors_pending on ask_vectors(space_id,id) where embedding is null;

CREATE INDEX ask_vectors_embedded on ask_vectors(space_id,target_type,target_id) where embedding is not null;

CREATE INDEX page_links_to on page_links(to_id);

CREATE INDEX pair_notes_at on pair_notes(at);

CREATE INDEX pair_notes_scout on pair_notes(scout_run_id);

CREATE INDEX pair_notes_conversation on pair_notes(conversation_id, at);

CREATE INDEX pages_without_asks on pages(space_id) where asks='[]';

CREATE INDEX memories_without_asks on memories(space_id,valid_from,valid_to) where asks='[]' and status='active';

CREATE INDEX distill_leads_kind_created on distill_leads(kind,created_at);

CREATE INDEX distill_leads_kind_settled on distill_leads(kind,settled_at);

CREATE INDEX search_log_hash_at on search_log(query_hash,at);

CREATE INDEX pair_checks_run on pair_checks(run_id,item);

CREATE INDEX pair_checks_at on pair_checks(at);

CREATE INDEX pair_checks_check on pair_checks(check_run_id);

CREATE INDEX web_research_due on web_research_tasks(status,next_poll_at);

CREATE INDEX web_research_user_created on web_research_tasks(user_id,created_at);

CREATE INDEX web_research_month on web_research_tasks(created_at);

CREATE INDEX web_research_run_delivery on web_research_tasks(run_id,delivered_at);

CREATE INDEX web_research_delivery on web_research_tasks(next_delivery_at,updated_at)
     where delivered_at is null and delivery_cancelled_at is null and status in ('completed','failed','timeout');

CREATE INDEX pair_looks_at on pair_looks(at);

CREATE INDEX pair_looks_watch on pair_looks(watch_run_id);

CREATE INDEX session_cleanup_session on session_cleanup(session_id);

CREATE INDEX audit_events_action_target on audit_events(action,target,id);

CREATE INDEX cite_anchors_source on cite_anchors(source_id);

CREATE INDEX pair_doubles_at on pair_doubles(at);

CREATE INDEX pair_doubles_second on pair_doubles(second_run_id);

CREATE INDEX pair_doubles_merge on pair_doubles(merge_run_id);

CREATE INDEX runs_routine on runs(user_id, created_at) where json_extract(input, '$.routine') is not null;

CREATE INDEX person_stages on item_stages(assignee);

CREATE INDEX source_reads_run on source_reads(run_id);

CREATE INDEX item_people_user on item_people(user_id);

CREATE INDEX line_joins_line on line_joins(line_id);

CREATE INDEX line_joins_item on line_joins(item_id);

CREATE INDEX sources_doc_token on sources(json_extract(meta, '$.documentId')) where kind = 'doc' and deleted_at is null;

CREATE INDEX uidesign_spec_proposals_spec on uidesign_spec_proposals(spec, status, created_at);

CREATE INDEX uidesign_spec_proposals_space on uidesign_spec_proposals(space_id, status, created_at);

CREATE INDEX preview_keys_preview on preview_keys(preview_id);

CREATE INDEX uidesign_briefs_space on uidesign_briefs(space_id, created_at);

CREATE INDEX uidesign_briefs_created on uidesign_briefs(created_at);

CREATE INDEX uidesign_briefs_conversation on uidesign_briefs(conversation_id, title);

CREATE INDEX uidesign_checks_space on uidesign_checks(space_id, created_at);

CREATE INDEX uidesign_checks_target on uidesign_checks(target, created_at);

CREATE INDEX uidesign_checks_work on uidesign_checks(work_id, created_at);

CREATE INDEX uidesign_findings_check on uidesign_findings(check_id, level);

CREATE INDEX uidesign_findings_space on uidesign_findings(space_id, status, updated_at);

CREATE INDEX uidesign_protos_space on uidesign_protos(space_id, status, updated_at);

CREATE INDEX uidesign_protos_repo on uidesign_protos(repo_space_id, status);

CREATE INDEX uidesign_protos_run on uidesign_protos(run_id);

CREATE INDEX uidesign_protos_holder on uidesign_protos(holder_run_id);

CREATE UNIQUE INDEX uidesign_proto_versions_seq on uidesign_proto_versions(proto_id, seq);

CREATE INDEX uidesign_protos_promote on uidesign_protos(promote_run_id);

CREATE UNIQUE INDEX uidesign_comments_seq on uidesign_comments(proto_id, seq);

CREATE INDEX uidesign_comments_status on uidesign_comments(proto_id, status);

CREATE INDEX uidesign_protos_preview on uidesign_protos(preview_id);

CREATE UNIQUE INDEX uidesign_pairs_key on uidesign_pairs(space_id, baseline, page, root);

CREATE INDEX uidesign_pairs_space on uidesign_pairs(space_id, updated_at);

CREATE INDEX sandbox_grants_scope on sandbox_grants(scope_kind, scope_id, revoked_at);

CREATE INDEX sandbox_grants_path on sandbox_grants(path);

CREATE UNIQUE INDEX uidesign_figma_plugins_token on uidesign_figma_plugins(token_hash);

CREATE UNIQUE INDEX uidesign_figma_plugins_code on uidesign_figma_plugins(code_hash);

CREATE INDEX uidesign_figma_plugins_user on uidesign_figma_plugins(user_id, created_at);

CREATE INDEX preview_records_direct on preview_records(direct_port);

CREATE INDEX ask_other_by_ask on ask_other_recipients(ask_id);

CREATE INDEX proposals_state_time on proposals(state,created_at);

CREATE INDEX proposals_kind_time on proposals(kind,created_at);

CREATE INDEX source_entries_source on source_entries(source_id,space_id);

CREATE UNIQUE INDEX source_entries_live on source_entries(source_id,space_id) where revoked_at is null;

CREATE INDEX source_entries_space on source_entries(space_id,created_at);

CREATE INDEX runs_user_finish on runs(user_id,kind,finished_at);

CREATE INDEX decisions_group on decisions(group_id, adopted);

CREATE INDEX sources_reading_empty on sources(reading_empty);

CREATE INDEX memories_run on memories(run_id);

CREATE INDEX source_findings_run on source_findings(run_id);

CREATE INDEX distill_nominations_run on distill_nominations(run_id);

CREATE INDEX item_changes_run on item_changes(run_id);

CREATE INDEX item_update_proposals_run on item_update_proposals(run_id);

CREATE UNIQUE INDEX decision_plan_active on decision_plan_layers(task,scope,scope_id,
     (case when status='active' then 1 end));

CREATE INDEX external_item_links_target on external_item_links(target_id,item_id);

CREATE INDEX item_provider_targets_enabled on item_provider_targets(enabled);

CREATE VIEW file_refs_messages as select m.rowid pos, m.id ref, a.value->>'name' name, m.id target
           from messages m, json_each(m.meta,'$.attachments') a where m.role='user' and a.type='object';

CREATE VIEW file_refs_lark_messages as select m.rowid pos, m.message_id ref, r.value->>'file' name, coalesce(r.value->>'sourceId',m.source_id,'') target
           from lark_messages m, json_each(m.resources) r where r.type='object';

CREATE VIEW file_refs_run_events as select rowid pos, run_id || ':' || seq ref, data->>'name' name, run_id target from run_events where type='image';

CREATE VIEW file_refs_sources as select s.rowid pos, s.id ref, json_extract(s.meta,'$.original') name, s.id target from sources s where (s.meta->>'originKey' is null or s.meta->>'capturedBy' is null)
           union all select s.rowid, s.id, m.value, s.id from sources s, json_each(s.meta,'$.media') m
           where (s.meta->>'originKey' is null or s.meta->>'capturedBy' is null) and m.type='text';

CREATE VIEW credential_task_runs as
     select r.id, r.status, r.title, (with recursive lineage(id,kind,parent,continued,depth) as (
       select r.id,r.kind,r.parent_id,json_extract(r.input,'$.continueFrom'),0
       union all
       select p.id,p.kind,p.parent_id,json_extract(p.input,'$.continueFrom'),l.depth+1
       from lineage l join runs p on p.id=coalesce(l.continued,l.parent)
       where l.depth<100 and (l.continued is not null or p.kind!='ask' or l.kind='ask')
     ) select id from lineage order by depth desc limit 1) root from runs r;

CREATE VIEW route_decision_outcomes as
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
     from decisions d left join runs r on r.id=d.ref where d.scene='route';

CREATE TRIGGER item_events_sync_insert after insert on item_events when new.sync_key = '' begin
      update item_events set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_events_sync_update after update on item_events
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update item_events set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER memory_recalls_sync_insert after insert on memory_recalls when new.sync_key = '' begin
      update memory_recalls set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER memory_recalls_sync_update after update on memory_recalls
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update memory_recalls set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER rule_firings_sync_insert after insert on rule_firings when new.sync_key = '' begin
      update rule_firings set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER rule_firings_sync_update after update on rule_firings
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update rule_firings set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_moves_sync_insert after insert on source_moves when new.sync_key = '' begin
      update source_moves set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_moves_sync_update after update on source_moves
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update source_moves set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER review_findings_sync_insert after insert on review_findings when new.sync_key = '' begin
      update review_findings set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER review_findings_sync_update after update on review_findings
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update review_findings set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_notes_sync_insert after insert on source_notes when new.sync_key = '' begin
      update source_notes set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_notes_sync_update after update on source_notes
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update source_notes set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_materials_sync_insert after insert on item_materials when new.sync_key = '' begin
      update item_materials set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_materials_sync_update after update on item_materials
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update item_materials set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER archive_rules_sync_insert after insert on archive_rules when new.sync_key = '' begin
      update archive_rules set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER archive_rules_sync_update after update on archive_rules
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update archive_rules set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER attention_rules_sync_insert after insert on attention_rules when new.sync_key = '' begin
      update attention_rules set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER attention_rules_sync_update after update on attention_rules
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update attention_rules set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER reviews_sync_insert after insert on reviews when new.sync_key = '' begin
      update reviews set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER reviews_sync_update after update on reviews
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update reviews set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER asks_sync_insert after insert on asks when new.sync_key = '' begin
      update asks set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER asks_sync_update after update on asks
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update asks set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER lark_messages_sync_insert after insert on lark_messages when new.sync_key = '' begin
      update lark_messages set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER lark_messages_sync_update after update on lark_messages
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update lark_messages set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_update_proposals_sync_insert after insert on item_update_proposals when new.sync_key = '' begin
      update item_update_proposals set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_update_proposals_sync_update after update on item_update_proposals
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update item_update_proposals set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER profile_proposals_sync_insert after insert on profile_proposals when new.sync_key = '' begin
      update profile_proposals set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER profile_proposals_sync_update after update on profile_proposals
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update profile_proposals set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_routes_sync_insert after insert on source_routes when new.sync_key = '' begin
      update source_routes set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_routes_sync_update after update on source_routes
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update source_routes set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_locations_sync_insert after insert on source_locations when new.sync_key = '' begin
      update source_locations set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER source_locations_sync_update after update on source_locations
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update source_locations set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_checks_sync_insert after insert on item_checks when new.sync_key = '' begin
      update item_checks set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER item_checks_sync_update after update on item_checks
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update item_checks set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER chat_settings_sync_insert after insert on chat_settings when new.sync_key = '' begin
      update chat_settings set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER chat_settings_sync_update after update on chat_settings
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update chat_settings set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER digest_done_sync_insert after insert on digest_done when new.sync_key = '' begin
      update digest_done set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER digest_done_sync_update after update on digest_done
      when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
      update digest_done set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
    end;

CREATE TRIGGER code_tasks_sync_insert after insert on code_tasks when new.sync_key = '' begin
     update code_tasks set sync_key = lower(hex(randomblob(16))), sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
   end;

CREATE TRIGGER code_tasks_sync_update after update on code_tasks
     when new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at begin
     update code_tasks set sync_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where rowid = new.rowid;
   end;

CREATE TRIGGER change_source_insert after insert on sources begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER change_source_update after update of hash, title, deleted_at, space_id on sources begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
     insert into change_log(entity, entity_id, space_id, op, at) select 'source', old.id, old.space_id, 'delete', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where old.space_id != new.space_id;
   end;

CREATE TRIGGER change_page_insert after insert on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER change_page_update after update of hash, title on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER change_page_delete after delete on pages begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('page', old.id, old.space_id, 'delete', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER change_memory_insert after insert on memories begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER change_memory_update after update of content, status on memories begin
     insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   end;

CREATE TRIGGER vector_log_insert after insert on chunks when new.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values (new.space_id, new.id);
  end;

CREATE TRIGGER vector_log_delete after delete on chunks when old.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
  end;

CREATE TRIGGER vector_log_update after update of embedding, space_id on chunks
     when (old.embedding is not null or new.embedding is not null)
      and not (old.embedding is not null and new.embedding is not null and old.space_id = new.space_id
               and substr(old.embedding, 1, 4) != x'4F563801' and substr(new.embedding, 1, 4) = x'4F563801') begin
     insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
     insert into vector_log(space_id, chunk_id) select new.space_id, new.id where new.space_id != old.space_id;
   end;

CREATE TRIGGER sources_attention_timestamp after update of attention, attention_by on sources
     when (old.attention is not new.attention or old.attention_by is not new.attention_by) and old.attention_at is new.attention_at begin
     update sources set attention_at = max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(old.attention_at, '1970-01-01'), '+0.001 seconds')),
       attention_reason = '', attention_run = null where id = new.id;
   end;

CREATE TRIGGER file_refs_sources_insert after insert on sources begin delete from stored_file_refs where origin='sources' and ref=new.id; insert or ignore into stored_file_refs select distinct 'sources',ref,name,target from file_refs_sources
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_sources_update after update of id,meta,deleted_at on sources begin delete from stored_file_refs where origin='sources' and ref=old.id; insert or ignore into stored_file_refs select distinct 'sources',ref,name,target from file_refs_sources
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_sources_delete after delete on sources begin delete from stored_file_refs where origin='sources' and ref=old.id; end;

CREATE TRIGGER file_refs_messages_insert after insert on messages begin delete from stored_file_refs where origin='messages' and ref=new.id; insert or ignore into stored_file_refs select distinct 'messages',ref,name,target from file_refs_messages
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_messages_update after update of id,role,meta on messages begin delete from stored_file_refs where origin='messages' and ref=old.id; insert or ignore into stored_file_refs select distinct 'messages',ref,name,target from file_refs_messages
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_messages_delete after delete on messages begin delete from stored_file_refs where origin='messages' and ref=old.id; end;

CREATE TRIGGER file_refs_lark_messages_insert after insert on lark_messages begin delete from stored_file_refs where origin='lark_messages' and ref=new.message_id; insert or ignore into stored_file_refs select distinct 'lark_messages',ref,name,target from file_refs_lark_messages
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_lark_messages_update after update of message_id,resources,source_id on lark_messages begin delete from stored_file_refs where origin='lark_messages' and ref=old.message_id; insert or ignore into stored_file_refs select distinct 'lark_messages',ref,name,target from file_refs_lark_messages
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_lark_messages_delete after delete on lark_messages begin delete from stored_file_refs where origin='lark_messages' and ref=old.message_id; end;

CREATE TRIGGER file_refs_run_events_insert after insert on run_events begin delete from stored_file_refs where origin='run_events' and ref=new.run_id || ':' || new.seq; insert or ignore into stored_file_refs select distinct 'run_events',ref,name,target from file_refs_run_events
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_run_events_update after update of run_id,seq,type,data on run_events begin delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq; insert or ignore into stored_file_refs select distinct 'run_events',ref,name,target from file_refs_run_events
    where pos=new.rowid and typeof(name)='text' and name!='' and target is not null; end;

CREATE TRIGGER file_refs_run_events_delete after delete on run_events begin delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq; end;

CREATE TRIGGER code_task_reassigned after update of coder_run on code_tasks
   when old.coder_run is not null and old.coder_run is not new.coder_run begin
     insert into code_task_run_history(work_id,seq,run_id) values(old.work_id,old.seq,old.coder_run)
       on conflict(work_id,seq,run_id) do nothing;
   end;

CREATE TRIGGER credential_grant_end after update of status on runs
     when new.status in ('done','failed','cancelled') and exists(select 1 from credential_run_grants) begin
       delete from credential_run_grants where root=(select root from credential_task_runs where id=new.id)
         and root not in (select root from credential_task_runs where status in ('queued','running'));
     end;

CREATE TRIGGER situation_item_event after insert on item_events begin
    insert into situation_feedback(instance_id,run_id,actor,text)
      select id,new.run_id,new.actor,new.text from situation_instances where item_id=new.item_id and status='active' and length(new.text)>0;
  end;

CREATE TRIGGER situation_item_change after insert on item_changes begin
    insert into situation_feedback(instance_id,run_id,actor,text)
      select id,new.run_id,new.origin,new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new.next,'')
      from situation_instances where item_id=new.item_id and status='active';
  end;

CREATE TRIGGER situation_item_change_added after update of added on item_changes when new.added is not old.added begin
    insert into situation_feedback(instance_id,run_id,actor,text)
      select id,json_extract(new.added,'$[#-1].runId'),json_extract(new.added,'$[#-1].origin'),new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new.next,'')
      from situation_instances where item_id=new.item_id and status='active' and json_array_length(new.added)>0;
  end;

CREATE TRIGGER mock_sites_insert after insert on mock_sets when new.status='active' begin
     insert into mock_set_sites select new.id, value->>'host', coalesce(value->>'pathPrefix','/') from json_each(new.sites);
   end;

CREATE TRIGGER mock_sites_update after update of sites,status on mock_sets begin
     delete from mock_set_sites where set_id=new.id;
     insert into mock_set_sites select new.id, value->>'host', coalesce(value->>'pathPrefix','/') from json_each(new.sites)
       where new.status='active';
   end;

CREATE TRIGGER mock_revisions_trim after insert on mock_set_revisions begin
     delete from mock_set_revisions where set_id=new.set_id and revision <=
       (select max(revision)-50 from mock_set_revisions where set_id=new.set_id);
   end;

CREATE TRIGGER situation_human_insert after insert on lark_messages when new.sender_kind in ('owner','user') begin
     update situation_instances set quiet_until=strftime('%Y-%m-%dT%H:%M:%fZ',new.create_ms/1000.0,'unixepoch','+' ||
       (select json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days')
       where chat_id=new.chat_id and status='active' and (quiet_until is null or quiet_until < strftime('%Y-%m-%dT%H:%M:%fZ',new.create_ms/1000.0,'unixepoch','+' ||
       (select json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days'));
   end;

CREATE TRIGGER search_log_seen after insert on search_log begin
     insert or ignore into search_seen(ref, space_id, first_at)
       select distinct json_extract(value, '$.ref'), json_extract(value, '$.space'), new.at from json_each(new.results);
   end;

CREATE TRIGGER pages_created_at after insert on pages when new.created_at is null begin
     update pages set created_at = new.updated_at where id = new.id;
   end;

CREATE TRIGGER asks_pages_delete after delete on pages begin
     delete from ask_vectors where target_type='page' and target_id=old.id;
   end;

CREATE TRIGGER asks_memories_delete after delete on memories begin
     delete from ask_vectors where target_type='memory' and target_id=old.id;
   end;

CREATE TRIGGER asks_pages_insert after insert on pages begin
        delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_each(new.asks));
        update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
        insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'page',new.id,new.space_id,value from json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
      end;

CREATE TRIGGER asks_pages_update after update of asks,space_id on pages begin
        delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_each(new.asks));
        update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
        insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'page',new.id,new.space_id,value from json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
      end;

CREATE TRIGGER asks_memories_insert after insert on memories begin
        delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_each(new.asks));
        update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
        insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'memory',new.id,new.space_id,value from json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
      end;

CREATE TRIGGER asks_memories_update after update of asks,space_id on memories begin
        delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_each(new.asks));
        update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
        insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'memory',new.id,new.space_id,value from json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
      end;

insert into users(id, name, role, created_at) values ('owner', '本人', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
insert into kv(key, value) values ('item_expiry_since', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ('asks_fts_cursor', '');
