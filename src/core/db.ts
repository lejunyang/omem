import { closeSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { backfillPulledRepositories, PULLED_REPOSITORIES_MIGRATION } from "./pull-repos.ts";
import { SITUATIONS_MIGRATION, SITUATION_CHAT_MIGRATION, SITUATION_RULE_NAME_MIGRATION, SITUATION_SPEAKER_MIGRATION, SITUATION_WATCH_MIGRATION } from "../situations/schema.ts";
import { migrateItemProviders } from "../items/provider-schema.ts";
import { FILE_REFS_MIGRATION, FILE_REF_TOMBSTONES_MIGRATION } from "./file-refs.ts";
import { HOOK_BODY_HASH_MIGRATION, HOOK_INBOX_MIGRATION } from "../plugins/hook-schema.ts";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type FunctionOptions } from "node:sqlite";
import { noteSync, sqlName } from "./loop-monitor.ts";
import { SQL_RECORDING, recordSql, recordCall, recordIterator } from "./sql-record.ts";
import { migrateModules } from "../kernel/modules/migrations.ts";

/**
 * One SQLite file holds everything that is not a human-readable file:
 * sources and their chunks, the search index, memories, items, runs.
 * Wiki pages live as Markdown in the library (a Git repository); the
 * `pages` table is only their search projection.
 */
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
/**
 * Where a metric came from and whether the owner wants it (src/data/metrics.ts): what question it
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

const MEMBER_CAPABILITIES_MIGRATION = `create table member_capability_overrides (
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

const METRIC_SERIES_INDEX = `create index if not exists metric_points_series_at on metric_points(metric_id,dims,at);`;

/**
 * The change ledger (items/changes.ts recordChange, docs/v2/architecture.md “变化台账”): a change's source
 * key and every key it was seen by, who added to it later; who handled an event and who stepped aside
 * (core/handling.ts, on the existing handled_messages); the owner's choices on proposals (items/choices.ts).
 */
const CHANGE_LEDGER_MIGRATION = `alter table item_changes add column source_key text;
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

// Browser context: URI ranges, including old mixed-case hosts and clips' original page URLs.
const BROWSER_CONTEXT_INDEXES = `create index sources_uri_browser on sources(uri collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;
   create index sources_page_url on sources(json_extract(meta, '$.pageUrl') collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;
   create index remote_recordings_target on remote_recordings(target collate nocase, skill, created_at, user_id) where skill is not null and skill != '';`;

export const migrations: readonly string[] = [
  `
  create table spaces (
    id text primary key,
    name text not null,
    kind text not null default 'topic',      -- personal | project | repo | learning | topic（界面显示“通用”）
    description text not null default '',
    root_path text,                           -- repo spaces: working tree on disk
    settings text not null default '{}',
    created_at text not null,
    updated_at text not null
  );

  create table sources (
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
    deleted_at text,
    unique(space_id, uri)
  );
  create index sources_space on sources(space_id, kind, updated_at);

  create table chunks (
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
  create index chunks_source on chunks(source_id, ord);
  create virtual table chunks_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");

  create table symbols (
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
  create index symbols_name on symbols(space_id, name);
  create table code_refs (
    source_id text not null references sources(id) on delete cascade,
    space_id text not null,
    from_qname text not null,
    to_name text not null,
    kind text not null,                       -- import | call
    line integer not null
  );
  create index code_refs_to on code_refs(space_id, to_name);

  create table pages (
    id text primary key,                      -- space/slug
    space_id text not null,
    slug text not null,
    title text not null,
    summary text not null default '',
    kind text not null default 'page',
    body text not null,
    hash text not null,
    updated_at text not null
  );
  create virtual table pages_fts using fts5(title, body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");
  create table page_rowids (rowid integer primary key, page_id text unique not null);
  create table page_links (from_id text not null, to_id text not null, primary key(from_id, to_id));
  create table page_cites (page_id text not null, source_id text not null, line_start integer, line_end integer, hash text);
  create index page_cites_source on page_cites(source_id);

  create table memories (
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
  );
  create index memories_space on memories(space_id, status);
  create virtual table memories_fts using fts5(subject, content, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");
  create table memory_rowids (rowid integer primary key, memory_id text unique not null);

  create table items (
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
  );
  create index items_open on items(status, remind_at);
  create table item_events (
    id integer primary key,
    item_id text not null references items(id) on delete cascade,
    at text not null,
    kind text not null,                       -- created | updated | note | status | reminded
    text text not null,
    source_refs text not null default '[]',
    actor text not null default 'agent'
  );

  create table conversations (
    id text primary key,
    space_id text not null,
    channel text not null default 'web',
    title text not null default '',
    external_id text,
    created_at text not null,
    updated_at text not null
  );
  create table messages (
    id text primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    role text not null,                       -- user | assistant
    text text not null,
    run_id text,
    meta text not null default '{}',
    created_at text not null
  );
  create index messages_conv on messages(conversation_id, created_at);

  create table runs (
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
  );
  create index runs_status on runs(status, created_at);
  create table run_events (
    run_id text not null references runs(id) on delete cascade,
    seq integer not null,
    at text not null,
    type text not null,                       -- text | tool | status | change | error
    data text not null,
    primary key(run_id, seq)
  );

  create table schedules (
    id text primary key,
    kind text not null,                       -- heartbeat | dream | lark-poll | wiki-lint
    cron text not null,
    space_id text,
    config text not null default '{}',
    enabled integer not null default 0,
    last_run_at text
  );

  create table cards (
    id text primary key,
    space_id text not null,
    front text not null,
    back text not null,
    source_refs text not null default '[]',
    state text not null,                      -- serialized FSRS card
    due_at text not null,
    created_at text not null,
    suspended integer not null default 0
  );
  create index cards_due on cards(space_id, suspended, due_at);
  create table card_reviews (card_id text not null, at text not null, rating integer not null);

  create table kv (key text primary key, value text not null);

  create table notifications (
    id text primary key,
    at text not null,
    title text not null,
    body text not null default '',
    link text,
    read_at text
  );
  `,
  // Cross-file call resolution: qualifier of `ns.fn()` calls, import bindings,
  // and the resolved target symbol when the import chain can be followed.
  `
  alter table code_refs add column qualifier text;
  alter table code_refs add column bindings text;
  alter table code_refs add column to_source_id text;
  alter table code_refs add column to_qname text;
  create index code_refs_target on code_refs(to_source_id, to_qname);
  create index code_refs_from on code_refs(source_id, from_qname);
  -- force code files to be re-parsed on the next sync so refs get bindings
  update sources set hash = '' where kind = 'code';
  `,
  // Conversations become threads: a channel key (chat, topic, thread), a live or
  // resumable agent session, a rolling summary for cold starts, per-chat settings.
  // Runs get a lane (one at a time per thread) and a not-before time (burst merge).
  `
  alter table conversations add column status text not null default 'active';
  alter table conversations add column parent_id text;
  alter table conversations add column summary text not null default '';
  alter table conversations add column summary_at text;
  alter table conversations add column settings text not null default '{}';
  alter table conversations add column agent_profile text;
  alter table conversations add column agent_session text;
  alter table conversations add column agent_cwd text;
  alter table conversations add column agent_turns integer not null default 0;
  create index conversations_key on conversations(channel, external_id, status);
  create table chat_settings (
    channel text not null,
    chat_id text not null,
    settings text not null default '{}',
    primary key(channel, chat_id)
  );
  alter table runs add column lane text;
  alter table runs add column not_before text;
  create index runs_lane on runs(lane, status);
  `,
  // Room for more than one person: users, their channel identities, space
  // membership and per-user API tokens. Everything existing belongs to "owner".
  `
  create table users (
    id text primary key,
    name text not null,
    role text not null default 'member',      -- owner | member
    settings text not null default '{}',
    created_at text not null,
    disabled_at text
  );
  insert into users(id, name, role, created_at) values ('owner', '本人', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  create table identities (
    channel text not null,                    -- lark | telegram | onebot | web …
    external_id text not null,                -- open_id, Telegram user id, QQ number…
    user_id text not null references users(id),
    created_at text not null,
    primary key(channel, external_id)
  );
  create table space_members (
    space_id text not null,
    user_id text not null,
    role text not null default 'reader',      -- reader | editor | owner
    primary key(space_id, user_id)
  );
  create table api_tokens (
    token_hash text primary key,
    user_id text not null,
    label text not null default '',
    created_at text not null,
    last_used_at text
  );
  alter table spaces add column owner_id text not null default 'owner';
  alter table conversations add column user_id text not null default 'owner';
  alter table items add column user_id text not null default 'owner';
  alter table memories add column user_id text;
  alter table cards add column user_id text not null default 'owner';
  alter table card_reviews add column user_id text not null default 'owner';
  alter table runs add column user_id text;
  alter table notifications add column user_id text not null default 'owner';
  create index items_user on items(user_id, status);
  create index conversations_user on conversations(user_id, updated_at);
  create index cards_user on cards(user_id, suspended, due_at);
  `,
  // Learning goals: what someone is learning, how many new cards a day, when to remind.
  `
  create table learn_goals (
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
  alter table cards add column goal_id text;
  `,
  // Feishu: interactive cards the bot sent and who may act on them; per-chat
  // capture cursors for the owner's messages; messages already handed to a handler.
  `
  create table card_interactions (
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
  );
  create index card_interactions_msg on card_interactions(message_id);
  create table lark_cursors (
    chat_id text primary key,
    name text not null default '',
    chat_mode text not null default '',
    last_time integer not null default 0,
    last_ids text not null default '[]',
    updated_at text
  );
  create table handled_messages (
    channel text not null,
    message_id text not null,
    rule text not null default '',
    run_id text,
    at text not null,
    primary key(channel, message_id)
  );
  `,
  // Background runs that found nothing (heartbeat/dream/ingest "QUIET") are hidden
  // from the run list by default; failures and runs that produced output still show.
  `
  alter table runs add column quiet integer not null default 0;
  create index runs_quiet on runs(quiet, created_at);
  `,
  // Which backend/model/effort produced a memory, for evaluating model quality.
  `
  alter table memories add column agent_profile text;
  alter table memories add column model text;
  alter table memories add column effort text;
  alter table memories add column run_id text;
  `,
  // Memory quality: write-time rejections, review verdicts, shadow (comparison) runs,
  // and procedural memories scoped to one agent spec.
  `
  alter table memories add column reviewed_at text;
  alter table memories add column review_verdict text;   -- keep | rewrite | retract
  alter table memories add column review_note text;
  alter table memories add column reviewed_by text;
  alter table memories add column agent text;            -- agent spec name: only that spec (and the owner) sees it
  alter table memories add column tags text not null default '[]';
  update memories set reviewed_at = updated_at, review_verdict = 'keep', reviewed_by = 'legacy' where created_by = 'user';
  create index memories_review on memories(reviewed_at, status);
  create table memory_rejections (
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
  create index memory_rejections_at on memory_rejections(at);
  create table shadow_writes (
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
  create index shadow_writes_run on shadow_writes(parent_run_id, run_id);
  alter table lark_cursors add column kind text not null default '';     -- p2p | bot | own-bot | group | topic | thread
  alter table lark_cursors add column muted integer not null default 0;
  alter table lark_cursors add column involved integer not null default 0;  -- the owner spoke or was @-mentioned here
  `,
  // Feishu messages kept structured next to the chat source text: replies/quotes, images and
  // reactions render as a chat, and history can be backfilled into monthly archive sources.
  `
  create table lark_messages (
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
  );
  create index lark_messages_chat on lark_messages(chat_id, create_ms);
  create index lark_messages_source on lark_messages(source_id, line);
  alter table lark_cursors add column oldest_ms integer;          -- earliest time already captured (live or backfilled)
  alter table lark_cursors add column backfill_to_ms integer;     -- backfill history down to this time
  alter table lark_cursors add column backfill_ingest integer not null default 0;
  `,
  // Spaces that belong together (a repo and the service it calls, a project and its repos):
  // runs scoped to one space also read the related ones, and searches include them by default.
  `
  create table space_relations (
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
  `,
  // People seen in Feishu: open_ids differ per app (lark-cli vs the bot), so a person is matched by email,
  // and the bot @-mentions by the tenant-wide user_id. Mentions of a message keep lark-cli's ids.
  `
  create table lark_people (
    email text,
    name text not null default '',
    cli_open_id text unique,
    bot_open_id text unique,
    user_id text,
    updated_at text not null
  );
  create unique index lark_people_email on lark_people(email) where email is not null;
  create index lark_people_user on lark_people(user_id);
  create index lark_people_name on lark_people(name);
  alter table lark_messages add column mentions text not null default '[]';   -- [{ id (lark-cli open_id), name }]
  `,
  // Notification evidence is a snapshot, independent of the item's accumulated evidence.
  `
  alter table notifications add column context text not null default '{}';
  create table item_repairs (
    id text primary key, at text not null, user_id text not null, run_id text,
    reason text not null, snapshot text not null
  );
  create table item_update_proposals (
    id text primary key, item_id text not null references items(id), user_id text not null,
    from_space text not null, run_id text, note text not null, source_refs text not null,
    status text not null default 'pending', created_at text not null, applied_at text, resolution text, resolved_by text, resolved_run_id text
  );
  `,
  // Feishu topic keys keep the thread id as Feishu sends it (omt_…). Work topics opened by omem
  // used to drop the prefix, so the owner's replies in the topic became a second conversation:
  // normalise the keys, then fold each later duplicate into the earliest conversation of the topic.
  `
  update conversations set external_id = substr(external_id, 1, instr(external_id, '#')) || 'omt_' || substr(external_id, instr(external_id, '#') + 1)
    where channel = 'lark' and instr(external_id, '#') > 0 and substr(external_id, instr(external_id, '#') + 1, 4) != 'omt_';
  create temp table topic_dupes as
    select c.id as dupe, (select k.id from conversations k where k.channel = 'lark' and k.external_id = c.external_id and k.status = 'active' order by k.created_at limit 1) as keep
    from conversations c
    where c.channel = 'lark' and c.status = 'active' and instr(c.external_id, '#') > 0
      and exists (select 1 from conversations o where o.channel = 'lark' and o.external_id = c.external_id and o.status = 'active' and o.created_at < c.created_at);
  update messages set conversation_id = (select keep from topic_dupes where dupe = messages.conversation_id) where conversation_id in (select dupe from topic_dupes);
  update conversations set status = 'archived', settings = json_set(coalesce(settings, '{}'), '$.mergedInto', (select keep from topic_dupes where dupe = conversations.id)) where id in (select dupe from topic_dupes);
  drop table topic_dupes;
  `,
  // Turns asked in a merged duplicate belong to the conversation it was merged into.
  `
  update runs set input = json_set(input, '$.conversationId', (select json_extract(c.settings, '$.mergedInto') from conversations c where c.id = json_extract(runs.input, '$.conversationId')))
    where json_extract(input, '$.conversationId') in (select id from conversations where json_extract(settings, '$.mergedInto') is not null);
  update runs set lane = (select json_extract(c.settings, '$.mergedInto') from conversations c where c.id = runs.lane)
    where lane in (select id from conversations where json_extract(settings, '$.mergedInto') is not null) and status not in ('queued', 'running');
  `,
  // Recall accounting: every time a memory is returned by recall, and whether the run used it.
  // Lets the owner see which memories are effective vs never recalled.
  `
  create table memory_recalls (
    id integer primary key autoincrement,
    memory_id text not null,
    run_id text,
    agent_profile text,
    agent_spec text,
    used integer not null default 0,
    at text not null
  );
  create index memory_recalls_mem on memory_recalls(memory_id, at);
  `,
  // Data fixes: a run that used a memory marked every earlier recall of it as used too, so
  // recompute "used" per run; agent runs stored their whole narration a second time (fullText).
  `
  update memory_recalls set used = case when run_id is not null and (
      exists (select 1 from runs r where r.id = memory_recalls.run_id and instr(coalesce(r.output, ''), memory_recalls.memory_id) > 0)
      or exists (select 1 from messages m where m.run_id = memory_recalls.run_id and instr(m.text, memory_recalls.memory_id) > 0)
      or exists (select 1 from run_events e where e.run_id = memory_recalls.run_id and e.type in ('tool-write', 'text') and instr(e.data, memory_recalls.memory_id) > 0)
    ) then 1 else 0 end;
  update runs set output = json_remove(output, '$.fullText') where kind = 'agent' and json_type(output, '$.fullText') is not null;
  `,
  // Changes a profile review proposes for an agent spec or built-in role (prompt, skill,
  // settings); the owner applies or rejects them. Memories are written directly (checked and reviewed).
  `
  create table profile_proposals (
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
  );
  create index profile_proposals_target on profile_proposals(target, status);
  `,
  // The digest step of multi-agent work is gone (the main assistant coordinates instead).
  `
  update runs set status = 'cancelled', finished_at = coalesce(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) where kind = 'agent-followup' and status in ('queued', 'running');
  `,
  // Rules (docs/v2/rules.md): when an event matches, run the actions; each firing is logged and
  // each event handled once per rule.
  `
  create table rules (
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
  );
  create table rule_firings (
    id integer primary key autoincrement,
    rule_id text not null,
    event_key text not null,
    at text not null,
    summary text not null default '',
    judged_by text not null,
    reason text not null default '',
    results text not null default '[]'
  );
  create index rule_firings_rule on rule_firings(rule_id, at);
  create table rule_handled (rule_id text not null, key text not null, at text not null, primary key (rule_id, key));
  `,
  `alter table lark_messages add column raw_content text;
   create index lark_messages_chat_cursor on lark_messages(chat_id,create_ms,message_id);`,
  // Background runs that said a sentence before QUIET were not recognized as quiet (jobs.ts isQuiet).
  `update runs set quiet = 1
    where quiet = 0 and status = 'done' and kind in ('heartbeat','wiki-lint','curate','memory-review','dream','profile-review')
      and upper(rtrim(trim(coalesce(case when json_valid(output) then json_extract(output, '$.summary') end, '')), '。.!！*\`_ ' || char(10) || char(13))) like '%QUIET';`,
  // Memory vectors for passive recall (the same model as chunks; cleared when it changes).
  `alter table memories add column embedding blob;
   alter table memory_recalls add column via text not null default 'recall';`,
  // Questions, suggested next steps and approvals put to the owner (agents/asks.ts).
  `create table asks (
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
  );
  create index asks_conversation on asks(conversation_id, status);
  create index asks_run on asks(run_id);
  create index asks_pending on asks(status, created_at);`,
  // Temporary rules an agent sets to be woken by an event (agents/wakes.ts): expiry, who set it.
  `alter table rules add column temporary text;`,
  `alter table rules add column space_id text references spaces(id);
   alter table rules add column conversation_id text references conversations(id) on delete set null;`,
  `create table archive_rules(id text primary key, body text not null, priority integer not null);
   create table source_routes(source_id text primary key references sources(id) on delete cascade, origin_space text not null,
     mode text not null, reason text not null, rule_id text, decision_hash text, pending integer not null default 0, ingest integer not null default 0);
   create table source_locations(origin_space text not null, uri text not null, source_id text not null references sources(id) on delete cascade, primary key(origin_space,uri));
   create table source_moves(id integer primary key autoincrement, source_id text not null, from_space text not null, to_space text not null, reason text not null, at text not null);`,
  `alter table archive_rules drop column priority;
   update archive_rules set body = json_remove(body, '$.priority');`,
  // Structured code review (docs/v2/review.md): one row per check per round, findings under it.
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
  // Items close themselves (src/items/expiry.ts). item_checks remembers how far the owner's later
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
  // How much an original matters to the owner (src/sources/attention.ts): focus / normal / reference /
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
  // The owner's call on each finding (src/agents/review-fix.ts): fix / later / wontfix and why.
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
  // Meetings the owner joined (rules can bring bots in and listen): src/channels/lark-meetings.ts.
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
  // Where a wiki page used to live: a moved page keeps its old paths so links and citations to them still open it (src/wiki/store.ts movePages).
  `create table page_aliases(space_id text not null, alias text not null, slug text not null, primary key(space_id, alias));
  create index page_aliases_slug on page_aliases(space_id, slug);`,
  // What omem's bots posted in Feishu (src/channels/lark-feedback.ts), so a reaction on it finds the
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
  // Profile proposals nobody answered expire after 14 days (src/agents/proposals.ts); the notice
  // sent before that is recorded so it goes out once.
  `alter table profile_proposals add column expiry_notice_at text;`,
  // Feishu knowledge bases as a tree (src/sources/catalog.ts): every node a doc sits under, captured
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
  // Nightly replay (src/agents/replay.ts, docs/v2/replay.md): one past question answered again as of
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
  // A delegation driven by tasks instead of rounds (docs/v2/coding-loop.md): each task has its own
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
  // Logging in (src/auth, docs/v2/multi-user.md): a person signs in with a provider (Feishu first) and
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
  // Roles and permissions (src/auth/permissions.ts): custom roles beside the built-in ones (owner,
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
  // Several people capturing the same things (docs/v2/multi-user.md, “多用户采集与去重”): a source's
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
  // Sharing with other omem servers (src/core/federation.ts, docs/v2/multi-user.md “多服务连接”): what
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
  // Who may see a source beyond its space (src/auth/visibility.ts): restricted ones only their
  // viewers and the space's managers; under a space's Feishu access check, what Feishu said each
  // person may view, kept a day.
  `alter table sources add column visibility text not null default 'space';   -- space | restricted
   create table source_access (
     source_id text not null references sources(id) on delete cascade,
     user_id text not null,
     allowed integer not null,
     checked_at text not null,
     primary key (source_id, user_id)
   );`,
  // The same text embedded once (search/embeddings.ts): copies of one chat or document in several
  // spaces find the vector already made by its length and start, then compare the whole text.
  `create index chunks_text_head on chunks(length(text), substr(text, 1, 80)) where embedding is not null;`,
  // Only sessions explicitly retired or created for a one-off turn; never infer this from history.
  `create table doubao_session_cleanup (
     session_id text primary key,
     transport text not null,
     app_id text,
     run_id text,
     owner_pid integer not null,
     ready integer not null default 0,
     retry_at text not null
   );`,
  `create table session_cleanup (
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
     retry_at text not null,
     primary key (backend_key, session_id)
   );
   insert into session_cleanup(backend_key,session_id,transport,app_id,run_id,owner_pid,ready,retry_at)
     select 'doubao:' || coalesce(app_id,''),session_id,transport,app_id,run_id,owner_pid,ready,retry_at from doubao_session_cleanup;
   drop table doubao_session_cleanup;`,
  // Vector counts and keyset pages must stay within one space, including spaces with no vectors.
  `create index chunks_vector_space on chunks(space_id, id) where embedding is not null;`,
  // Temporary workspaces purge originals one at a time during startup. Both the explicit
  // symbol deletion and the source_locations foreign-key cascade must find only that source.
  `create index symbols_source on symbols(source_id);
   create index source_locations_source on source_locations(source_id);`,
  // A delegation's rounds are found by `id = ? or json_extract(input, '$.continueFrom') = ?` (about 26
  // places in the coding loop) and a chain's children by parent_id: without these every lookup scanned
  // all runs and parsed each one's input. Queries must keep the expression exactly as written here.
  `create index runs_continue_from on runs(json_extract(input, '$.continueFrom'));
   create index runs_parent on runs(parent_id);`,
  // A repository can belong to a business space (docs/v2/coding-work.md 第 4 节): searched, delegated
  // and reviewed as part of it. It stays a space of its own underneath (files, symbols, worktrees).
  `alter table spaces add column parent_id text references spaces(id);
   create index spaces_parent on spaces(parent_id) where parent_id is not null;`,
  // What someone did in a remote browser page or window (docs/v2/remote.md): the files stay in `dir`,
  // the steps that replay it among them; an agent turns one into a skill.
  `create table remote_recordings (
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
   create index remote_recordings_user on remote_recordings(user_id, created_at);`,
  // Feishu documents omem's bot subscribed to (channels/lark-doc-events.ts): edits, comments and
  // multidimensional-table records arrive as events instead of being polled. `snapshot`: the text last
  // seen of a document no source keeps, to tell what an edit changed.
  `create table lark_doc_subscriptions (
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
   );
   create index lark_doc_subscriptions_source on lark_doc_subscriptions(source_id) where source_id is not null;
   create index lark_doc_subscriptions_link on lark_doc_subscriptions(link);`,
  // A rule's document the bot cannot subscribe to is checked on a schedule instead (lark-doc-events.ts
  // pollRuleDocs): when it was last looked at, and Feishu's last edit time then.
  `alter table lark_doc_subscriptions add column polled_at text;
   alter table lark_doc_subscriptions add column modified_ms integer;`,
  // Which model answers a rule's AI checks (docs/v2/ai-models.md): the decision model first, or the general one.
  `alter table rules add column judge_with text not null default 'decision';`,
  // Voice conversations kept after the call (core/voice.ts); a practice links its review run.
  `create table voice_sessions (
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
  create index voice_sessions_user on voice_sessions(user_id, purpose, started_at);`,
  // Platforms someone asked to keep in sync (src/plugins/platforms.ts): a reader of a platform pack, the
  // thing on the platform, the space its sources go to, and the reader's own position (what changed since).
  `create table platform_watches (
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
  alter table auth_states add column scopes text not null default '';`,
  // Run artifacts (src/agents/artifacts.ts): screenshots, recordings, reports a run hands in; the
  // files are under <home>/artifacts/<id>/, served by the key (a report's own files load by relative URL).
  `create table run_artifacts (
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
  );
  create index run_artifacts_work on run_artifacts(work_id, created_at);
  create index run_artifacts_run on run_artifacts(run_id);`,
  // Component blocks (docs/v2/interactive-ui.md): a question's form and what to look at (asks.ui),
  // the checked answers (asks.value); views an agent shows under its reply (ui_views).
  `alter table asks add column ui text;
  alter table asks add column value text;
  create table ui_views (
    id text primary key,
    run_id text,
    conversation_id text,
    user_id text not null default 'owner',
    title text not null default '',
    components text not null,
    delivered_at text,
    created_at text not null
  );
  create index ui_views_conversation on ui_views(conversation_id, created_at);
  create index ui_views_run on ui_views(run_id);`,
  // Interactive pages (src/agents/ui-pages.ts), one row per version; a question's unsent draft.
  `alter table asks add column draft text;
  create table ui_pages (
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
  create index ui_pages_conversation on ui_pages(conversation_id);`,
  // Test results per requirement / test point (src/items/req-tests.ts): what a run's agent ran and
  // how it went, with the artifacts it handed in for it (only the latest few results keep theirs).
  // An artifact file's content hash: the same file handed in again is a link to the stored one.
  `create table req_tests (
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
  );
  create index req_tests_node on req_tests(node_id, at);
  create index req_tests_run on req_tests(run_id);
  create index req_tests_work on req_tests(work_id);
  alter table run_artifacts add column sha text;
  create index run_artifacts_sha on run_artifacts(sha);`,
  // Space pairs the dreamer read and found unrelated: the kinds of evidence it saw (counts left out),
  // so relation candidates bring the pair back only when a new kind turns up. Nightly dream's walk
  // through older memories keeps its place in kv (dream_stock_cursor).
  `
  create table space_relation_declines (
    space_a text not null,
    space_b text not null,
    signals text not null default '[]',
    reason text not null default '',
    at text not null,
    primary key (space_a, space_b)
  );`,
  // Using a remote omem from one's own computer (docs/v2/remote-clients.md): `omem login` asks in the
  // browser and gets an API token for this client; tokens say which client holds them; emails are
  // compared in lower case (accounts made ahead of time are claimed by email).
  `
  create table cli_logins (
    code_hash text primary key,
    secret_hash text not null,
    client text not null default '',
    user_id text,
    created_at text not null,
    expires_at text not null,
    approved_at text,
    issued_at text
  );
  alter table api_tokens add column client text not null default '';
  update users set email = nullif(lower(trim(email)), '') where email is not null;`,
  // Which chunk vectors changed, in order (src/search/vectors.ts): the search process keeps its
  // in-memory matrices current from this log and trusts its on-disk snapshot only up to the log's
  // position, instead of reading every vector again (a million 1024-dim vectors took 20+ seconds).
  // Written by triggers so every writer counts, the directory-import process included. A row is
  // "this id in this space may have changed": the reader drops it and reads it again if present.
  // Wiki page citations by page: listing a space's pages counts stale citations per page (without
  // it, 26k citations were scanned once per page, ~1.5 s on the main thread per list_pages). Symbols
  // by name and by qualified name in any space for find_symbol (`name = ? or qname = ?` scanned
  // every symbol of the spaces asked, a million in a code space).
  `
  create table vector_log (seq integer primary key, space_id text not null, chunk_id integer not null);
  create index vector_log_space on vector_log(space_id, seq);
  create trigger vector_log_insert after insert on chunks when new.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values (new.space_id, new.id);
  end;
  create trigger vector_log_update after update of embedding, space_id on chunks
    when old.embedding is not null or new.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
    insert into vector_log(space_id, chunk_id) select new.space_id, new.id where new.space_id != old.space_id;
  end;
  create trigger vector_log_delete after delete on chunks when old.embedding is not null begin
    insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
  end;
  create index page_cites_page on page_cites(page_id);
  create index symbols_qname on symbols(qname);
  create index symbols_any_name on symbols(name);`,
  // How often cleaning a backend session has failed: retries back off, and give up in the end.
  `alter table session_cleanup add column attempts integer not null default 0`,
  // Designs (src/designs, docs/v2/coding-plan.md): a set of decisions on an item or in a space — the
  // owner's own (written before coding, confirmed by the owner), someone else's technical design as
  // assessed, or a change description written after the code. `body` is the current version; every
  // version handed in is kept in design_revisions.
  `
  create table designs (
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
  create index designs_item on designs(item_id, updated_at);
  create index designs_space on designs(space_id, updated_at);
  create index designs_work on designs(work_id);
  create table design_revisions (
    design_id text not null, revision integer not null, body text not null,
    run_id text, note text not null default '', at text not null,
    primary key (design_id, revision)
  );`,
  // A review finding names the design's decision it is about (docs/v2/coding-plan.md §3); `decision`
  // is the owner's fix / later / wontfix and stays as it is.
  `alter table review_findings add column design_decision text;`,
  // What each run is working on (src/agents/run-scope.ts, docs/v2/awareness.md): the Feishu chat and
  // topic it answers in or was triggered from, the conversation, the messages that started it, and the
  // items it was given or touched. Derived by the host, never stated by the model; runs that share a
  // key see each other, and the owner's words in their scope are checked before they post.
  `
  create table run_scope (
    run_id text not null,
    kind text not null,                 -- chat | conversation | item | message
    key text not null,
    topic text not null default '',     -- chat: the topic (thread) id, '' for the chat as a whole
    via text not null default 'input',  -- input | tool
    at text not null,
    primary key (run_id, kind, key, topic)
  );
  create index run_scope_key on run_scope(kind, key);`,
  // Material leaving the owner's personal space (src/sources/homing.ts, docs/v2/archive-routing.md):
  // how each move was made (manual | rule | binding | ai | follow) and the facts it was made on; the
  // archivist's verdict on what it kept (personal | unsure | proposed) with the spaces it considered;
  // the queue of sources to be judged again and the evidence each one was last judged with.
  `alter table source_moves add column mode text;
   alter table source_moves add column detail text not null default '{}';
   alter table source_routes add column verdict text;
   alter table source_routes add column suggested text not null default '[]';
   create table archive_recheck (source_id text primary key, reason text not null, priority integer not null default 1, queued_at text not null);
   create index archive_recheck_order on archive_recheck(priority, queued_at);
   create table archive_evidence (source_id text primary key, fingerprint text not null, at text not null);`,
  // Open questions of a Wiki page (src/wiki/questions.ts, docs/v2/wiki-verify.md): what the writer was not
  // sure of, kept out of the page. Investigated by an agent; what it cannot settle waits on the page for whoever uses it next.
  `create table wiki_questions (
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
  create index wiki_questions_page on wiki_questions(space_id, page, status);
  create index wiki_questions_status on wiki_questions(space_id, status, importance);`,
  // What the nightly “从个人空间归位” check (src/sources/homing.ts) looks up per source, indexed so it
  // never scans: a source's knowledge-base folder, a source's moves, the archivist's open verdicts, and
  // which captured messages link which Feishu document (lark_doc_links: written when messages are
  // stored, older messages filled in by the check in batches, src/sources/doc-links.ts).
  `create index sources_wiki_parent on sources(json_extract(meta, '$.wikiParentNodeToken')) where json_extract(meta, '$.wikiParentNodeToken') is not null;
   create index source_moves_source on source_moves(source_id, id);
   create index source_routes_verdict on source_routes(verdict) where verdict is not null;
   create table lark_doc_links (token text not null, message_id text not null, chat_id text not null, primary key(token, message_id));`,
  // A knowledge base's documents live in the space it is filed under (src/sources/kb-home.ts): the
  // documents of one knowledge base by index, and directories filed under a space of their own.
  `create index sources_wiki_space on sources(json_extract(meta, '$.wikiSpaceId'), space_id) where json_extract(meta, '$.wikiSpaceId') is not null;
   create table wiki_node_homes (token text primary key, wiki_space_id text, space_id text not null, by text not null default 'owner', at text not null);
   create index wiki_node_homes_kb on wiki_node_homes(wiki_space_id);`,
  // How a run came about and whose message or action led to it (src/core/run-trigger.ts); the person's
  // key on its own column for the run page's filter. Older runs: what their input says.
  `alter table runs add column trigger text;
   alter table runs add column trigger_by text;
   create index runs_trigger_by on runs(trigger_by, created_at) where trigger_by is not null;
   update runs set
     trigger_by = (case when json_extract(input, '$.fromApp') then 'bot:' else 'lark:' end) || json_extract(input, '$.senderId'),
     trigger = json_object('via', 'guest',
       'by', json_object('key', (case when json_extract(input, '$.fromApp') then 'bot:' else 'lark:' end) || json_extract(input, '$.senderId'), 'name', coalesce(json_extract(input, '$.senderName'), '')),
       'where', case when json_extract(input, '$.chatType') = 'p2p' then '私聊机器人' else coalesce(json_extract(input, '$.chatName'), '群聊') end)
     where kind = 'guest' and json_extract(input, '$.senderId') is not null;
   update runs set
     trigger_by = 'lark:' || json_extract(input, '$.mention.senderId'),
     trigger = json_object('via', 'mention',
       'by', json_object('key', 'lark:' || json_extract(input, '$.mention.senderId'), 'name', coalesce(json_extract(input, '$.mention.senderName'), '')),
       'where', case when json_extract(input, '$.mention.chatKind') = 'p2p' then '私聊' else json_extract(input, '$.mention.chatName') end)
     where kind = 'agent' and json_extract(input, '$.mention.senderId') is not null;
   update runs set
     trigger_by = 'user:' || coalesce(user_id, 'owner'),
     trigger = json_object('via', 'chat', 'by', json_object('key', 'user:' || coalesce(user_id, 'owner'),
       'name', case when coalesce(user_id, 'owner') = 'owner' then '你' else coalesce((select name from users where id = runs.user_id), user_id) end))
     where kind = 'ask';`,
  // What the owner does when someone looks for them (src/mentions/reply-learn.ts): one row per
  // message that reached 有人找你 — the draft, what became of it, and the owner's own reply or silence.
  `create table reply_samples (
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
   );
   create index reply_samples_asker on reply_samples(asker_id, created_at);
   create index reply_samples_chat on reply_samples(chat_id, created_at);
   create index reply_samples_open on reply_samples(created_at) where settled_at is null;
   create index reply_samples_handle on reply_samples(handle_run) where handle_run is not null;`,
  // What another person's omem may use here besides shared spaces (src/core/mesh.ts): ask an Agent,
  // borrow an AI backend, see the assistants on this node's card; `daily` caps uses a day.
  `create table peer_grants (user_id text not null, kind text not null, name text not null, daily integer, created_at text not null, primary key(user_id, kind, name));`,
  // Writes into a mirror of another node's space, waiting for its home to be reachable (src/core/mesh-write.ts).
  `create table fed_outbox (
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
   create index fed_outbox_waiting on fed_outbox(created_at) where status = 'waiting';`,
  // Chunk vectors are stored packed (search/vector-codec.ts, a quarter of the float32 values). Storing
  // an old row's same vector packed is not a change: it is what the index already holds for it.
  `drop trigger if exists vector_log_update;
   create trigger vector_log_update after update of embedding, space_id on chunks
     when (old.embedding is not null or new.embedding is not null)
      and not (old.embedding is not null and new.embedding is not null and old.space_id = new.space_id
               and substr(old.embedding, 1, 4) != x'4F563801' and substr(new.embedding, 1, 4) = x'4F563801') begin
     insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
     insert into vector_log(space_id, chunk_id) select new.space_id, new.id where new.space_id != old.space_id;
   end;`,
  // The chunks still waiting for a vector are looked for every half minute (embedPending). Without an
  // index that reads the whole table, and packed vectors sit in the table's own pages, where a scan
  // cannot skip them the way it skipped the overflow pages of the float32 values.
  `create index chunks_unembedded on chunks(space_id) where embedding is null;`,
  // Recall accounting keeps apart the runs that answer or act and the roles that keep the knowledge
  // in order (config.upkeepRoles as of this migration): the latter look memories up before writing,
  // which is most of the rows and says nothing about a memory's use (memory/recall-stats.ts).
  `alter table memory_recalls add column purpose text not null default 'answer';
   update memory_recalls set purpose = 'upkeep' where agent_spec in ('ingest', 'archivist', 'archive-rule-writer', 'wiki-planner', 'wiki-writer', 'wiki-linter',
     'wiki-organizer', 'wiki-checker', 'dreamer', 'curator', 'triager', 'distiller', 'summarizer', 'memory-reviewer', 'memory-organizer', 'item-keeper', 'coach',
     'replay-judge', 'kb-scout', 'req-splitter', 'tutor', 'work-state');
   create index memory_recalls_run on memory_recalls(run_id);`,
  // The nightly audit (quality/audit.ts) samples what the agents wrote on their own. It needs to know
  // who wrote each page version (page_writes: the run, or the owner), which pages the runs that answer
  // or act actually read (page_reads, a count per day), and keeps what each audit found (quality_audits).
  `create table page_writes (
     id integer primary key autoincrement,
     space_id text not null,
     slug text not null,
     at text not null,
     actor text not null,                 -- agent | user
     run_id text
   );
   create index page_writes_at on page_writes(at);
   create index page_writes_page on page_writes(space_id, slug, at);
   create table page_reads (space_id text not null, slug text not null, day text not null, n integer not null default 0, primary key(space_id, slug, day));
   create table quality_audits (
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
   );
   create index quality_audits_pipeline on quality_audits(pipeline, at);
   create index quality_audits_target on quality_audits(space_id, target, at);`,
  `alter table reviews add column independence text;`,
  `create index runs_code_history on runs(space_id, created_at) where kind = 'code';`,
  `alter table notifications add column outcome text;
   alter table notifications add column outcome_at text;
   create index notifications_outcome_pending on notifications(at) where outcome is null and user_id = 'owner'
     and coalesce(json_extract(context, '$.urgency'), '') != 'silent'
     and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null;
   create index notifications_user_at on notifications(user_id, at);
   create index item_events_item_at on item_events(item_id, at);`,
  // Source notes are independently reviewed before only the uncertain ones reach the owner.
  `alter table source_notes add column reviewed_at text;
   alter table source_notes add column reviewed_by text;
   alter table source_notes add column review_note text;`,
  `alter table rules add column origin text;`,
  // Coverage attempts survive device pulls; the compound key also serves the 30-day exclusion.
  `create table wiki_coverage_tries (
     space_id text not null, source_id text not null, at text not null, generation_id text not null,
     primary key(space_id, source_id, at)
   );`,
  `create table page_corrections (
     id text primary key, space_id text not null, slug text not null,
     wrong text not null, right text not null, "by" text not null, at text not null,
     pipeline text, status text not null default 'open' check(status in ('open','swept')),
     sweep_run_id text, checked integer not null default 0, fixed integer not null default 0,
     updated_at text not null
   );
   create index page_corrections_space on page_corrections(space_id, at desc);
   create index page_writes_latest on page_writes(space_id, slug, id desc);
   create index page_writes_space_at on page_writes(space_id, at);`,
  // Agent level decisions: provenance, audit identity and the owner's disposition.
  `alter table sources add column attention_at text;
   alter table sources add column attention_reason text not null default '';
   alter table sources add column attention_run text;
   create trigger sources_attention_timestamp after update of attention, attention_by on sources
     when (old.attention is not new.attention or old.attention_by is not new.attention_by) and old.attention_at is new.attention_at begin
     update sources set attention_at = max(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(old.attention_at, '1970-01-01'), '+0.001 seconds')),
       attention_reason = '', attention_run = null where id = new.id;
   end;
   create index sources_agent_attention on sources(space_id, attention_at) where attention_by = 'agent' and deleted_at is null;
   alter table quality_audits add column category text not null default 'page';
   alter table quality_audits add column level text;
   alter table quality_audits add column suggested_level text;
   alter table quality_audits add column review_reason text;
   alter table quality_audits add column resolved_at text;
   create index quality_audits_decision on quality_audits(space_id, target, written_at) where category = 'level';
   create index quality_audits_level_review on quality_audits(space_id, target) where category = 'level' and verdict = 'wrong' and resolved_at is null;
   create index source_node_levels_agent on source_node_levels(space_id, updated_at) where by = 'agent' and status = 'active';`,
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
  // Metrics of the owner's work and of omem itself (src/data/metrics.ts): definitions and points. One point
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
  FILE_REFS_MIGRATION,
  FILE_REF_TOMBSTONES_MIGRATION,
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
  SITUATIONS_MIGRATION,
  `create table item_change_steps (
     id text primary key, change_id text not null references item_changes(id) on delete cascade,
     batch_id text not null, anchor text not null, item_id text not null, who text not null,
     step text not null, done_when text not null, waiting_for text, check_at text, state text not null,
     run_id text, ask_id text, result text, refs text, updated_at text not null);
   create index item_change_steps_change on item_change_steps(change_id,id);
   create index item_change_steps_batch on item_change_steps(batch_id,id);
   create index item_change_steps_ready on item_change_steps(check_at,batch_id) where state in ('pending','waiting');`,
  SITUATION_CHAT_MIGRATION,
  SITUATION_RULE_NAME_MIGRATION,
  HOOK_INBOX_MIGRATION,
  HOOK_BODY_HASH_MIGRATION,
  SITUATION_SPEAKER_MIGRATION,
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
  // The sweep of answers (agents/outcome-review.ts, docs/v2/reply-sweep.md): answers grouped into tasks,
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
  PULLED_REPOSITORIES_MIGRATION,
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
  // The evaluation set (src/evals, docs/v2/evals.md): questions kept as cases, each with a stable id,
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
  SITUATION_WATCH_MIGRATION,
  // 无集的 Mock 对话也能按当前对话取提议，不扫描其他集的历史。
  `create index mock_proposals_conversation on mock_proposals(conversation_id,status,id);`,
  // What 整理 found in a batch, line by line, and what it learned about chats and people
  // (docs/v2/source-findings.md; sources/findings.ts, sources/profiles.ts). A correction is a new row:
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
  // 事项收尾 judges the 整理结果 about an item once each (src/items/expiry.ts): the ids already looked at.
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
  // A line several people follow (items/people.ts, docs/v2/team-work.md 第 5 节): one row per person on a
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
  // Previews opened by path on the preview port (agents/preview-access.ts, docs/v2/preview.md): what a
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

/**
 * The application's database handle. SQLite is `DatabaseSync` itself; an external database (PostgreSQL)
 * is an adapter with the same members the SQL entry below uses (`prepare`, `exec`, `isTransaction`,
 * `isOpen`, `close`). Modules never call either directly: they go through the entry functions.
 */
export type Db = DatabaseSync;
export type DbBackend = "sqlite" | "postgres";
/** The synchronous facade an external backend provides (core/sql-driver/index.ts). */
type DriverExecution = {
  stmt(sql: string): SqlStatement; exec(sql: string): void;
  readonly inTx: boolean;
  begin(options?: { mode?: "deferred" | "immediate" }): void;
  commit(): void; rollback(): void;
  tx<T>(fn: () => T, options?: { mode?: "deferred" | "immediate" }): T;
  close?(): void;
};
const executionDrivers = new WeakMap<Db, DriverExecution>();
/** A feature that only exists for the SQLite file (vacuum, attach, dbstat, registered SQL functions). */
export class SqliteOnlyError extends Error {
  /** The HTTP answer when a route reaches it (server/http.ts reads statusCode). */
  readonly statusCode = 409;
  constructor(what: string) { super(`${what}只在 SQLite 数据库上可用；当前数据库是 PostgreSQL`); this.name = "SqliteOnlyError"; }
}
export function sqlDriverDb(driver: DriverExecution): Db {
  let open = true;
  const db = {
    prepare: (sql: string) => driver.stmt(sql),
    get isTransaction() { return driver.inTx; },
    get isOpen() { return open; },
    exec(sql: string) {
      if (/^begin(?: immediate)?$/i.test(sql)) driver.begin(/immediate/i.test(sql) ? { mode: "immediate" } : { mode: "deferred" });
      else if (/^commit$/i.test(sql)) driver.commit();
      else if (/^rollback$/i.test(sql)) driver.rollback();
      else driver.exec(sql);
    },
    close() { if (!open) return; open = false; driver.close?.(); },
    function(name: string) { throw new SqliteOnlyError(`应用注册的 SQL 函数 ${name} `); },
  } as unknown as Db;
  executionDrivers.set(db, driver);
  return db;
}
export function dbBackend(db: Db): DbBackend { return executionDrivers.has(db) ? "postgres" : "sqlite"; }
/** Refuse a SQLite-file feature on another backend with a readable reason, before any SQL runs. */
export function requireSqlite(db: Db, what: string) { if (executionDrivers.has(db)) throw new SqliteOnlyError(what); }
const sqliteOnly = requireSqlite;

/** Open a SQLite file without application migrations or connection pragmas. `timeout`: busy timeout in ms. */
export function openSqliteFile(path: string, options: { readOnly?: boolean; timeout?: number } = {}): Db {
  const start = performance.now();
  try { return new DatabaseSync(path, options); }
  finally { noteSync("sqlite open file", start); }
}

/**
 * The file each application connection opened (openDb), for the WAL size beside it. Only SQLite
 * connections are here; the PostgreSQL facade never is.
 */
const sqliteFiles = new WeakMap<Db, string>();
/** The application database file behind `db`; null for PostgreSQL, `:memory:` and other connections. */
export function sqliteFilePath(db: Db): string | null {
  const path = sqliteFiles.get(db);
  return path && path !== ":memory:" ? path : null;
}
/** Size of the `-wal` file beside the database (0 when there is none). */
export function walFileBytes(path: string): number {
  try { return statSync(`${path}-wal`).size; } catch { return 0; }
}
/**
 * Bytes one WAL frame takes (page size + 24-byte frame header), from the WAL file's own header (the
 * page size is at byte 8, big-endian; 1 means 65536). Null when there is no WAL or no header yet.
 */
export function walFrameBytes(path: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(`${path}-wal`, "r");
    const head = Buffer.alloc(32);
    if (readSync(fd, head, 0, 32, 0) < 32) return null;
    const page = head.readUInt32BE(8);
    return (page === 1 ? 65536 : page) + 24;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
/**
 * What core/wal-checkpoint.ts saw at its last checkpoint: frames in the WAL (`used`) and frames not yet
 * copied into the database (`pending`), in bytes. The WAL file itself keeps its size between resets (up
 * to journal_size_limit), so its size says little about how much of it is in use.
 */
export type WalSeen = { usedBytes: number; pendingBytes: number; at: number };
const walSeen = new WeakMap<Db, WalSeen>();
export function noteWalUse(db: Db, seen: WalSeen) { walSeen.set(db, seen); }
/** A write or commit this slow gets the WAL size in its stall line: a checkpoint inside a commit shows as a full WAL. */
const WAL_NOTE_MS = 200;
const walMb = (bytes: number) => (bytes / 2 ** 20).toFixed(1);
/**
 * Only after a slow write: how much of the WAL was in use and not yet copied back at the checkpointer's
 * last look (a few seconds old at most while it runs), and one stat of the file now (none on the fast path).
 */
function walDetail(db: Db, start: number): string | undefined {
  if (performance.now() - start < WAL_NOTE_MS) return undefined;
  const path = sqliteFilePath(db);
  if (!path) return undefined;
  const file = `文件 ${walMb(walFileBytes(path))} MB`;
  const seen = walSeen.get(db);
  return seen
    ? `WAL 已用 ${walMb(seen.usedBytes)} MB、未写回 ${walMb(seen.pendingBytes)} MB（${Math.max(0, Math.round((Date.now() - seen.at) / 1000))} 秒前），${file}`
    : `WAL ${file}`;
}

/** `through` stops after that many migrations: only the PostgreSQL script generator (scripts/sql-pg-migration.ts) uses it. */
export function openDb(path: string, options: { through?: number } = {}): Db {
  const db = openSqliteFile(path);
  // synchronous = NORMAL: in WAL mode a commit no longer waits for fsync (the WAL is synced at
  // checkpoints); a power loss can drop the last commits but cannot corrupt the file.
  // wal_autocheckpoint: core/wal-checkpoint.ts checkpoints in a worker thread every few seconds; the
  // automatic checkpoint inside a commit (on this thread) is only the fallback that keeps the WAL
  // bounded when that worker is not running (about 40 MB of 4 KB pages, instead of SQLite's 1000).
  // journal_size_limit: a WAL that grew past 64 MB is cut back to it when it starts over.
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000; pragma synchronous = normal; pragma wal_autocheckpoint = 10000; pragma journal_size_limit = 67108864;");
  sqliteFiles.set(db, path);
  let version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
  // Plugin and operation branches used the first file-reference slot for their own schema.
  if (version === migrations.indexOf(FILE_REFS_MIGRATION) + 1 &&
      !db.prepare("select 1 from sqlite_schema where type='table' and name='stored_file_refs'").get()) {
    version--;
  }
  // The egress branch used the ledger's version for egress_runs. Replay the ledger
  // for those databases before applying the idempotent egress migration.
  if (version === migrations.indexOf(CHANGE_LEDGER_MIGRATION) + 1 &&
      !db.prepare("select 1 from sqlite_schema where type='table' and name='owner_choices'").get()) {
    version--;
  }
  for (let i = version; i < (options.through ?? migrations.length); i++) {
    db.exec("begin");
    try {
      // A capabilities database may already have migrated its observer role at the
      // version main used for the metric series index. Supply that missing index once.
      const fromCapabilitiesBranch = migrations[i] === MEMBER_CAPABILITIES_MIGRATION
        && db.prepare("select 1 from sqlite_schema where type='table' and name='member_capability_overrides'").get();
      db.exec(fromCapabilitiesBranch ? METRIC_SERIES_INDEX : migrations[i]);
      if (migrations[i] === PULLED_REPOSITORIES_MIGRATION) backfillPulledRepositories(db, dirname(path));
      db.exec(`pragma user_version = ${i + 1}`);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }
  exec(db, `create table if not exists omem_module_versions (
    module text primary key, version integer not null, updated_at text not null
  )`);
  if (options.through === undefined) try { migrateModules(db); } catch (error) { db.close(); throw error; } // no open handle left behind: the caller never got it
  migrateItemProviders(db);
  return db;
}

/** Join the caller's transaction when composing synchronous store operations. */
export function withinTx<T>(db: Db, fn: () => T): T {
  return inTx(db) ? fn() : tx(db, fn);
}

export function tx<T>(db: Db, fn: () => T, options: { mode?: "deferred" | "immediate" } = {}): T {
  const driver = executionDrivers.get(db);
  // The facade times its own BEGIN (with the writer lock) and COMMIT (core/sql-driver/index.ts `timing`).
  if (driver) return driver.tx(fn, options);
  // Both can hold the main thread: waiting for another process's write lock (busy_timeout, up to
  // 5 s), and the commit's sync to disk. Timed so a stall names them.
  let start = performance.now();
  db.exec(options.mode === "deferred" ? "begin" : "begin immediate");
  noteSync(options.mode === "deferred" ? "sql begin" : "sql begin immediate（等写锁）", start);
  try {
    const result = fn();
    start = performance.now();
    db.exec("commit");
    noteSync("sql commit", start, walDetail(db, start));
    return result;
  } catch (error) {
    exec(db, "rollback");
    throw error;
  }
}

export function inTx(db: Db): boolean {
  return db.isTransaction;
}

export type SqlRow = Record<string, SQLOutputValue>;
export type SqlParams = SQLInputValue[] | [Record<string, SQLInputValue>, ...SQLInputValue[]];
export type SqlChanges = { changes: number | bigint; lastInsertRowid: number | bigint };
export type SqlColumn = { column: string | null; database: string | null; name: string; table: string | null; type: string | null };
/** A reusable statement owned by the SQL entry, with no driver methods exposed. */
export interface SqlStatement {
  all(...params: SqlParams): SqlRow[];
  get(...params: SqlParams): SqlRow | undefined;
  run(...params: SqlParams): SqlChanges;
  iterate(...params: SqlParams): IterableIterator<SqlRow>;
  columns(): SqlColumn[];
}

export function stmt(db: Db, sql: string): SqlStatement {
  const name = sqlName(sql);
  const start = performance.now();
  const statement = (() => {
    try { return db.prepare(sql); }
    finally { noteSync(name, start); }
  })();
  let readAll = statement.all.bind(statement) as (...params: SqlParams) => SqlRow[];
  let readOne = statement.get.bind(statement) as (...params: SqlParams) => SqlRow | undefined;
  let write = statement.run.bind(statement) as (...params: SqlParams) => SqlChanges;
  let rows = statement.iterate.bind(statement) as (...params: SqlParams) => IterableIterator<SqlRow>;
  if (SQL_RECORDING) {
    recordSql("stmt", sql);
    const actualAll = readAll, actualOne = readOne, actualWrite = write, actualRows = rows;
    readAll = (...params) => recordCall(db, "stmt", "all", sql, params, () => actualAll(...params));
    readOne = (...params) => recordCall(db, "stmt", "get", sql, params, () => actualOne(...params));
    write = (...params) => recordCall(db, "stmt", "run", sql, params, () => actualWrite(...params));
    rows = (...params) => recordIterator(db, sql, params, actualRows(...params)) as IterableIterator<SqlRow>;
  }
  return {
    all(...params) {
      const start = performance.now();
      try { return readAll(...params); } finally { noteSync(name, start); }
    },
    get(...params) {
      const start = performance.now();
      try { return readOne(...params); } finally { noteSync(name, start); }
    },
    run(...params) {
      const start = performance.now();
      try { return write(...params); } finally { noteSync(name, start, walDetail(db, start)); }
    },
    iterate(...params) {
      const start = performance.now();
      let iterator: IterableIterator<SqlRow>;
      try { iterator = rows(...params); } finally { noteSync(name, start); }
      const timed: IterableIterator<SqlRow> = {
        [Symbol.iterator]() { return this; },
        next() {
          const start = performance.now();
          try { return iterator.next(); } finally { noteSync(name, start); }
        },
        return() {
          const start = performance.now();
          try { return iterator.return!(); } finally { noteSync(name, start); }
        },
      };
      return timed;
    },
    columns() {
      const start = performance.now();
      try { return statement.columns(); } finally { noteSync(name, start); }
    },
  };
}

export function iterate<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): IterableIterator<T> {
  return stmt(db, sql).iterate(...params) as IterableIterator<T>;
}

/** Execute scripts and DDL; parameters belong in run/stmt. */
export function exec(db: Db, sql: string): void {
  const start = performance.now();
  try { if (SQL_RECORDING) recordCall(db,"exec","exec",sql,[],()=>db.exec(sql)); else db.exec(sql); } finally { noteSync(sqlName(sql), start, walDetail(db, start)); }
}

/** SQLite file management and catalogue reads, separate from portable SQL. Refused on other backends. */
export function sqliteAll<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T[] {
  sqliteOnly(db, "SQLite 目录与文件查询"); return all<T>(db, sql, ...params);
}
export function sqliteOne<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T | undefined {
  sqliteOnly(db, "SQLite 目录与文件查询"); return one<T>(db, sql, ...params);
}
export function sqliteRun(db: Db, sql: string, ...params: SqlParams): SqlChanges {
  sqliteOnly(db, "SQLite 文件操作"); return run(db, sql, ...params);
}
export function sqliteExec(db: Db, sql: string): void { sqliteOnly(db, "SQLite 文件操作"); exec(db, sql); }
export function sqliteFunction(db: Db, name: string, options: FunctionOptions, fn: (...args: SQLOutputValue[]) => SQLInputValue): void {
  sqliteOnly(db, `应用注册的 SQL 函数 ${name} `);
  const start = performance.now();
  try { db.function(name, options, fn); } finally { noteSync(`sqlite function ${name}`, start); }
}

// Each call is timed (core/loop-monitor.ts): a query that holds the main thread is named in the stall log.
export function all<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T[] {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "all", "all", sql, params, () => (db.prepare(sql).all as (...params: SqlParams) => SqlRow[])(...params)) as T[];
    const statement = db.prepare(sql); return (statement.all as (...params: SqlParams) => SqlRow[])(...params) as T[];
  }
  finally { noteSync(sqlName(sql), start); }
}
export function one<T = SqlRow>(db: Db, sql: string, ...params: SqlParams): T | undefined {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "one", "get", sql, params, () => (db.prepare(sql).get as (...params: SqlParams) => SqlRow | undefined)(...params)) as T | undefined;
    const statement = db.prepare(sql); return (statement.get as (...params: SqlParams) => SqlRow | undefined)(...params) as T | undefined;
  }
  finally { noteSync(sqlName(sql), start); }
}
export function run(db: Db, sql: string, ...params: SqlParams) {
  const start = performance.now();
  try {
    if (SQL_RECORDING) return recordCall(db, "run", "run", sql, params, () => (db.prepare(sql).run as (...params: SqlParams) => SqlChanges)(...params));
    const statement = db.prepare(sql); return (statement.run as (...params: SqlParams) => SqlChanges)(...params);
  }
  finally { noteSync(sqlName(sql), start, walDetail(db, start)); }
}
