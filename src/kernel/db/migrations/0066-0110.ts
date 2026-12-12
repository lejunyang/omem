export const v66To110: readonly string[] = [
  // Who may see a source beyond its space (src/kernel/identity/visibility.ts): restricted ones only their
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
  // A repository can belong to a business space (docs/v2/loops/coding/coding-work.md 第 4 节): searched, delegated
  // and reviewed as part of it. It stays a space of its own underneath (files, symbols, worktrees).
  `alter table spaces add column parent_id text references spaces(id);
   create index spaces_parent on spaces(parent_id) where parent_id is not null;`,
  // What someone did in a remote browser page or window (docs/v2/adapters/remote.md): the files stay in `dir`,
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
  // Which model answers a rule's AI checks (docs/v2/kernel/ai-models.md): the decision model first, or the general one.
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
  // Platforms someone asked to keep in sync (src/kernel/modules/plugins/catalog/platforms.ts): a reader of a platform pack, the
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
  // Run artifacts (src/kernel/agent/run/artifacts.ts): screenshots, recordings, reports a run hands in; the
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
  // Component blocks (docs/v2/kernel/interactive-ui.md): a question's form and what to look at (asks.ui),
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
  // Interactive pages (src/kernel/asks/ui-pages.ts), one row per version; a question's unsent draft.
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
  // Test results per requirement / test point (src/context/items/work/req-tests.ts): what a run's agent ran and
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
  // Using a remote omem from one's own computer (docs/v2/app/remote-clients.md): `omem login` asks in the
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
  // Which chunk vectors changed, in order (src/context/search/vectors/vectors.ts): the search process keeps its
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
  // Designs (src/designs, docs/v2/loops/coding/coding-plan.md): a set of decisions on an item or in a space — the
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
  // A review finding names the design's decision it is about (docs/v2/loops/coding/coding-plan.md §3); `decision`
  // is the owner's fix / later / wontfix and stays as it is.
  `alter table review_findings add column design_decision text;`,
  // What each run is working on (src/kernel/agent/run/run-scope.ts, docs/v2/loops/awareness.md): the Feishu chat and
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
  // Material leaving the owner's personal space (src/context/sources/intake/homing.ts, docs/v2/loops/archive-routing.md):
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
  // Open questions of a Wiki page (src/context/wiki/questions.ts, docs/v2/context/wiki-verify.md): what the writer was not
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
  // What the nightly “从个人空间归位” check (src/context/sources/intake/homing.ts) looks up per source, indexed so it
  // never scans: a source's knowledge-base folder, a source's moves, the archivist's open verdicts, and
  // which captured messages link which Feishu document (lark_doc_links: written when messages are
  // stored, older messages filled in by the check in batches, src/context/sources/links/doc-links.ts).
  `create index sources_wiki_parent on sources(json_extract(meta, '$.wikiParentNodeToken')) where json_extract(meta, '$.wikiParentNodeToken') is not null;
   create index source_moves_source on source_moves(source_id, id);
   create index source_routes_verdict on source_routes(verdict) where verdict is not null;
   create table lark_doc_links (token text not null, message_id text not null, chat_id text not null, primary key(token, message_id));`,
  // A knowledge base's documents live in the space it is filed under (src/context/sources/intake/kb-home.ts): the
  // documents of one knowledge base by index, and directories filed under a space of their own.
  `create index sources_wiki_space on sources(json_extract(meta, '$.wikiSpaceId'), space_id) where json_extract(meta, '$.wikiSpaceId') is not null;
   create table wiki_node_homes (token text primary key, wiki_space_id text, space_id text not null, by text not null default 'owner', at text not null);
   create index wiki_node_homes_kb on wiki_node_homes(wiki_space_id);`,
  // How a run came about and whose message or action led to it (src/kernel/runs/run-trigger.ts); the person's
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
  // What the owner does when someone looks for them (src/loops/mentions/reply-learn.ts): one row per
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
  // What another person's omem may use here besides shared spaces (src/kernel/peers/mesh.ts): ask an Agent,
  // borrow an AI backend, see the assistants on this node's card; `daily` caps uses a day.
  `create table peer_grants (user_id text not null, kind text not null, name text not null, daily integer, created_at text not null, primary key(user_id, kind, name));`,
  // Writes into a mirror of another node's space, waiting for its home to be reachable (src/kernel/peers/mesh-write.ts).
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
];
