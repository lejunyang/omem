-- 由 node scripts/sql-mysql-schema.ts 生成，请先安装 compat.sql。
-- SQLite 最终结构版本 331；MySQL 8.0.31+。
-- 模块结构版本 skills=0,memory=0,wiki=0,work=0,learn=0,insights=0,improve=0,profiles=0,items=0,flows=0,coding=0,studies=0,designs=0,mocks=0,uidesign=0,emulator=0,queries=0,lark=0,telegram=0,onebot=0,metrics=0,lines=0,tracking=0,rules=0,mentions=0,intake=0,situations=0,supervise=0


create table "agent_hosts" (
  "id" varchar(191) not null,
  "run_id" longtext not null,
  "slot" longtext not null,
  "profile_id" longtext not null,
  "cwd" longtext not null,
  "session_id" longtext not null,
  "agent" longtext not null default (''),
  "caps" longtext not null default ('{}'),
  "system" bigint not null default (0),
  "resumed" bigint not null default (0),
  "host_pid" bigint,
  "agent_pid" bigint,
  "socket" longtext not null,
  "key" longtext not null,
  "token_hash" longtext,
  "private_tmp" longtext,
  "owner" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "ai" longtext,
  "relay_hash" longtext,
  "rowid" bigint not null auto_increment unique,
  key "agent_hosts_run" ("run_id"(191),"slot"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "runs" (
  "id" varchar(191) not null,
  "kind" longtext not null,
  "space_id" longtext,
  "status" longtext not null default ('queued'),
  "title" longtext not null default (''),
  "input" longtext not null default ('{}'),
  "output" longtext not null default ('{}'),
  "profile_id" longtext,
  "parent_id" longtext,
  "error" longtext,
  "created_at" longtext not null,
  "started_at" longtext,
  "finished_at" longtext,
  "lane" longtext,
  "not_before" longtext,
  "user_id" longtext,
  "quiet" bigint not null default (0),
  "ai" longtext,
  "roles" longtext,
  "scope" longtext,
  "trigger" longtext,
  "trigger_by" longtext,
  "beneficiary_id" longtext,
  "identity_id" longtext,
  "payer_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "runs_agent_work" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.agentWorkId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "runs_restarted_pending" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.restarted.sessionId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "runs_user_finish" ("user_id"(191),"kind"(191),"finished_at"(191)),
  key "runs_routine" ("user_id"(191),"created_at"(191)),
  key "runs_eval_conversation" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.conversationId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191)),
  key "guest_run_sender_at" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.senderId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191)),
  key "runs_done_code_verdict" ((cast(json_unquote(nullif(json_extract(nullif("output",''),'$.verdict'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "supervised_code_rounds" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.longTaskId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  unique key "peer_work_attempt" ((case when "kind"='peer-work' then unhex(sha2(json_unquote(nullif(json_extract(nullif("input",''),'$.pair'),cast('null' as json))) collate utf8mb4_0900_bin,256)) end),(case when "kind"='peer-work' then unhex(sha2(json_unquote(nullif(json_extract(nullif("input",''),'$.request.key'),cast('null' as json))) collate utf8mb4_0900_bin,256)) end)),
  key "peer_work_attempt_prefix" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.pair'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("input",''),'$.request.key'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "progress_board_item" ((cast(json_unquote(nullif(json_extract(nullif("output",''),'$.turnContext.item.id'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191) desc),
  key "progress_runs_item" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.itemId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191) desc),
  key "runs_work_conversation" ((cast(json_unquote(nullif(json_extract(nullif("output",''),'$.agentWork.workConversationId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191) desc),
  key "runs_insights" ("created_at"(51),"id"(51),"kind"(51),"status"(51),"space_id"(51),"user_id"(51),"trigger_by"(51),"profile_id"(51),"ai"(51),"started_at"(51),"finished_at"(51),"roles"(51),"quiet",(cast(json_unquote(nullif(json_extract(nullif("input",''),'$.spec'),cast('null' as json))) collate utf8mb4_0900_bin as char(51) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("trigger",''),'$.via'),cast('null' as json))) collate utf8mb4_0900_bin as char(51) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("trigger",''),'$.where'),cast('null' as json))) collate utf8mb4_0900_bin as char(51) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "runs_code_history" ("space_id"(191),"created_at"(191)),
  key "runs_trigger_by" ("trigger_by"(191),"created_at"(191)),
  key "runs_parent" ("parent_id"(191)),
  key "runs_continue_from" ((cast(json_unquote(nullif(json_extract(nullif("input",''),'$.continueFrom'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "runs_quiet" ("quiet","created_at"(191)),
  key "runs_lane" ("lane"(191),"status"(191)),
  key "runs_status" ("status"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "agent_work_tasks" (
  "id" varchar(191) not null,
  "work_id" varchar(191) not null,
  "seq" bigint not null,
  "title" longtext not null,
  "goal" longtext not null,
  "accept" longtext not null,
  "agent" longtext,
  "execution" longtext,
  "scope" longtext not null,
  "space_id" longtext,
  "required" bigint not null default (1),
  "status" longtext not null default ('pending'),
  "attempts" longtext not null default ('[]'),
  "report" longtext not null default (''),
  "verdict" longtext,
  "run_id" longtext,
  "notice" bigint not null default (1),
  "deadline_minutes" bigint not null,
  "deadline_at" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "work_task_run" ("run_id"(191)),
  key "work_task_active" ("deadline_at"(191)),
  unique key "sqlite_autoindex_agent_work_tasks_2" ("work_id","seq"),
  primary key ("id"),
  foreign key ("work_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "api_tokens" (
  "token_hash" longtext,
  "user_id" longtext not null,
  "label" longtext not null default (''),
  "created_at" longtext not null,
  "last_used_at" longtext,
  "client" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_api_tokens_1" ((unhex(sha2("token_hash",256)))),
  key "sqlite_autoindex_api_tokens_1_prefix" ("token_hash"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "archive_evidence" (
  "source_id" varchar(191) not null,
  "fingerprint" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("source_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "archive_recheck" (
  "source_id" varchar(191) not null,
  "reason" longtext not null,
  "priority" bigint not null default (1),
  "queued_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "archive_recheck_order" ("priority","queued_at"(191)),
  primary key ("source_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "archive_rules" (
  "id" varchar(191) not null,
  "body" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  unique key "archive_rules_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "asks" (
  "id" varchar(191) not null,
  "run_id" longtext,
  "conversation_id" longtext,
  "user_id" longtext not null default ('owner'),
  "kind" longtext not null,
  "question" longtext not null default (''),
  "options" longtext not null default ('[]'),
  "allow_text" bigint not null default (1),
  "tool" longtext,
  "args" longtext,
  "context" longtext,
  "status" longtext not null default ('pending'),
  "answer" longtext,
  "choice" bigint,
  "approved" bigint,
  "result" longtext,
  "consumed" bigint not null default (0),
  "shown_at" longtext,
  "created_at" longtext not null,
  "answered_at" longtext,
  "answered_by" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "ui" longtext,
  "value" longtext,
  "draft" longtext,
  "rowid" bigint not null auto_increment unique,
  key "asks_browser_pending" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.browser.browserId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"created_at"(191)),
  key "supervised_pending_asks" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.supervisorTaskId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "credential_ask_expiry" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.expiresAt'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "asks_egress_pending" ("created_at"(191) desc),
  key "asks_operation_expiry" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.expiresAt'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "asks_operation_run" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.runKey'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"status"(191)),
  key "asks_operation_target" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.key'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("context",''),'$.chain'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"status"(191),"answered_at"(191) desc),
  key "pending_user_asks" ("user_id"(191),"created_at"(191) desc,"id"),
  key "asks_deferred" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.deferredUntil'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  unique key "asks_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "asks_pending" ("status"(191),"created_at"(191)),
  key "asks_run" ("run_id"(191)),
  key "asks_conversation" ("conversation_id"(191),"status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "ask_other_recipients" (
  "user_id" varchar(191) not null,
  "ask_id" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  key "ask_other_by_ask" ("ask_id"),
  primary key ("user_id","ask_id"),
  foreign key ("ask_id") references "asks" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "ask_vectors" (
  "id" bigint not null auto_increment,
  "target_type" varchar(191) not null,
  "target_id" varchar(191) not null,
  "space_id" longtext not null,
  "ask" longtext not null,
  "embedding" longblob,
  primary key ("id"),
  key "ask_vectors_embedded" ("space_id"(191),"target_type","target_id"),
  key "ask_vectors_pending" ("space_id"(191),"id"),
  unique key "sqlite_autoindex_ask_vectors_1" ("target_type","target_id",(unhex(sha2("ask",256)))),
  key "sqlite_autoindex_ask_vectors_1_prefix" ("target_type","target_id","ask"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "attention_rules" (
  "id" varchar(191) not null,
  "body" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  unique key "attention_rules_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "audit_events" (
  "id" bigint not null auto_increment,
  "at" longtext not null,
  "actor" longtext not null,
  "action" longtext not null,
  "target" longtext not null,
  "detail" longtext not null default ('{}'),
  primary key ("id"),
  key "audit_events_action_target" ("action"(191),"target"(191),"id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "auth_sessions" (
  "id_hash" longtext,
  "user_id" longtext not null,
  "via" longtext not null,
  "restricted" bigint not null default (0),
  "created_at" longtext not null,
  "last_seen_at" longtext not null,
  "expires_at" longtext not null,
  "ip" longtext not null default (''),
  "user_agent" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  key "auth_sessions_user" ("user_id"(191)),
  unique key "sqlite_autoindex_auth_sessions_1" ((unhex(sha2("id_hash",256)))),
  key "sqlite_autoindex_auth_sessions_1_prefix" ("id_hash"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "auth_states" (
  "state" varchar(191) not null,
  "provider" longtext not null,
  "verifier" longtext not null,
  "purpose" longtext not null,
  "user_id" longtext,
  "session_hash" longtext,
  "invite" longtext,
  "redirect_uri" longtext not null,
  "return_to" longtext not null default (''),
  "created_at" longtext not null,
  "scopes" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  primary key ("state")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "batch_results" (
  "task" longtext not null,
  "target" longtext not null,
  "space_id" longtext not null,
  "version" longtext not null default (''),
  "result" longtext not null,
  "skipped" longtext not null default (''),
  "misses" bigint not null default (0),
  "run_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "batch_results_version" ("task"(191),"version"(191)),
  key "batch_results_run" ("run_id"(191)),
  unique key "sqlite_autoindex_batch_results_1" ((unhex(sha2("task",256))),(unhex(sha2("target",256)))),
  key "sqlite_autoindex_batch_results_1_prefix" ("task"(191),"target"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "board_peer_polls" (
  "run_id" varchar(191) not null,
  "task_id" longtext not null,
  "device" longtext not null,
  "remote_run" longtext,
  "seen_at" longtext not null,
  "next_at" longtext not null,
  "deadline" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "board_peer_due" ("next_at"(191)),
  primary key ("run_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "spaces" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "kind" longtext not null default ('topic'),
  "description" longtext not null default (''),
  "root_path" longtext,
  "settings" longtext not null default ('{}'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "owner_id" longtext not null default ('owner'),
  "parent_id" varchar(191),
  "rowid" bigint not null auto_increment unique,
  key "spaces_with_mock_sites" ("id"),
  key "spaces_with_skills" ("id"),
  key "spaces_parent" ("parent_id"),
  primary key ("id"),
  foreign key ("parent_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "users" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "role" longtext not null default ('member'),
  "settings" longtext not null default ('{}'),
  "created_at" longtext not null,
  "disabled_at" longtext,
  "kind" longtext not null default ('person'),
  "status" longtext not null default ('active'),
  "email" longtext,
  "avatar" longtext,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "browser_watches" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "url" longtext not null,
  "url_key" longtext not null,
  "label" longtext not null,
  "locator" longtext not null,
  "condition" longtext not null,
  "interval_minutes" bigint not null,
  "when_closed" longtext not null,
  "baseline_text" longtext not null,
  "rule_id" longtext not null,
  "state" longtext not null default ('ok'),
  "paused" bigint not null default (0),
  "last_checked_at" longtext,
  "last_changed_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "last_event_id" longtext,
  "last_result" longtext,
  "rowid" bigint not null auto_increment unique,
  key "browser_watches_rule" ("rule_id"(191)),
  key "browser_watches_url" ("user_id","url_key"(191),"created_at"(191)),
  primary key ("user_id","id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE,
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "capture_blocks" (
  "id" varchar(191) not null,
  "user_id" longtext not null,
  "space_id" longtext not null,
  "kind" longtext not null,
  "ref" longtext not null,
  "source_id" longtext,
  "erasure_id" longtext,
  "created_at" longtext not null,
  "lifted_at" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("kind" in ('chat','material','message')),
  key "capture_blocks_ref" ("ref"(191),"space_id"(191),"user_id"(191)),
  key "capture_blocks_user" ("user_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "capture_rules" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "ord" bigint not null,
  "name" longtext not null,
  "conditions" longtext not null,
  "collect" longtext,
  "scope" longtext,
  "enabled" bigint not null default (1),
  "deleted_at" longtext,
  "updated_at" longtext not null,
  "updated_by" longtext not null,
  "everyone" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  key "capture_rules_user" ("user_id","ord"),
  primary key ("id"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "capture_settings" (
  "user_id" varchar(191) not null,
  "channel" longtext not null,
  "target_kind" varchar(191) not null,
  "target" longtext not null,
  "name" longtext not null default (''),
  "url" longtext not null default (''),
  "collect" longtext,
  "scope" longtext,
  "updated_at" longtext not null,
  "updated_by" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_capture_settings_1" ("user_id",(unhex(sha2("channel",256))),"target_kind",(unhex(sha2("target",256)))),
  key "sqlite_autoindex_capture_settings_1_prefix" ("user_id","channel"(191),"target_kind","target"(191)),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "card_interactions" (
  "id" varchar(191) not null,
  "channel" longtext not null default ('lark'),
  "message_id" longtext,
  "chat_id" longtext,
  "conversation_id" longtext,
  "run_id" longtext,
  "purpose" longtext not null,
  "allowed" longtext not null default ('[]'),
  "payload" longtext not null default ('{}'),
  "status" longtext not null default ('open'),
  "created_at" longtext not null,
  "handled_at" longtext,
  "handled_by" longtext,
  "bot" longtext,
  "rowid" bigint not null auto_increment unique,
  key "pending_drafts" ("status"(191),"created_at"(191) desc,"purpose"(191)),
  key "card_ask_id" ((cast(json_unquote(nullif(json_extract(nullif("payload",''),'$.askId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "card_interactions_msg" ("message_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "card_reviews" (
  "card_id" longtext not null,
  "at" longtext not null,
  "rating" bigint not null,
  "user_id" longtext not null default ('owner'),
  "rowid" bigint not null auto_increment unique
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "cards" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "front" longtext not null,
  "back" longtext not null,
  "source_refs" longtext not null default ('[]'),
  "state" longtext not null,
  "due_at" longtext not null,
  "created_at" longtext not null,
  "suspended" bigint not null default (0),
  "user_id" longtext not null default ('owner'),
  "goal_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "cards_user" ("user_id"(191),"suspended","due_at"(191)),
  key "cards_due" ("space_id"(191),"suspended","due_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "change_log" (
  "seq" bigint not null auto_increment,
  "entity" longtext not null,
  "entity_id" longtext not null,
  "space_id" longtext not null,
  "op" longtext not null,
  "at" longtext not null,
  primary key ("seq"),
  key "change_log_space" ("space_id"(191),"seq")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "chat_reads" (
  "chat_id" varchar(191) not null,
  "message_id" varchar(191) not null,
  "source_id" longtext not null,
  "run_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "chat_reads_run" ("run_id"(191)),
  primary key ("chat_id","message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "chat_settings" (
  "channel" longtext not null,
  "chat_id" varchar(191) not null,
  "settings" longtext not null default ('{}'),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  unique key "chat_settings_sync" ((case when "sync_key" != '' then "sync_key" end)),
  unique key "sqlite_autoindex_chat_settings_1" ((unhex(sha2("channel",256))),"chat_id"),
  key "sqlite_autoindex_chat_settings_1_prefix" ("channel"(191),"chat_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "sources" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "kind" longtext not null,
  "uri" longtext not null,
  "title" longtext not null,
  "mime" longtext,
  "hash" longtext not null,
  "text" longtext not null,
  "meta" longtext not null default ('{}'),
  "captured_at" longtext not null,
  "updated_at" longtext not null,
  "deleted_at" longtext,
  "attention" longtext,
  "attention_by" longtext,
  "node_level" longtext,
  "node_level_by" longtext,
  "origin_key" longtext,
  "visibility" longtext not null default ('space'),
  "attention_at" longtext,
  "attention_reason" longtext not null default (''),
  "attention_run" longtext,
  "reading_tier" longtext,
  "reading_tier_by" longtext,
  "reading_empty" bigint not null default (0),
  "reading_digest_empty" bigint not null default (0),
  "reading_store_hint" longtext,
  "visibility_by" longtext,
  "visibility_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "sources_cite_state" ("id","hash"(191),"kind"(191),"deleted_at"(191)),
  key "sources_visibility" ("visibility"(191),"space_id"),
  key "sources_doc_lookup" ("space_id"(153),"uri"(153),(cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.token'),cast('null' as json))) collate utf8mb4_0900_bin as char(153) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.documentId'),cast('null' as json))) collate utf8mb4_0900_bin as char(153) character set utf8mb4) collate utf8mb4_0900_bin),"id"(153)),
  key "sources_space_visibility" ("space_id"(153),"deleted_at"(153),"kind"(153),"visibility"(153),"id"(153)),
  key "sources_reading_empty" ("reading_empty"),
  key "sources_doc_token" ((cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.documentId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "sources_definitions" ("space_id","captured_at"(191),"id","title"(191)),
  key "sources_page_url" ((cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.pageUrl'),cast('null' as json))) collate utf8mb4_0900_bin as char(109) character set utf8mb4) collate utf8mb4_0900_as_ci),"id"(109),"title"(109),"kind"(109),"space_id"(109),"updated_at"(109),"visibility"(109)),
  key "sources_uri_browser" ("uri"(109),"id"(109),"title"(109),"kind"(109),"space_id"(109),"updated_at"(109),"visibility"(109)),
  key "sources_recent_in_space" ("space_id","updated_at"(191) desc),
  key "sources_uri" ("uri"(191)),
  key "sources_agent_attention" ("space_id","attention_at"(191)),
  key "sources_wiki_space" ((cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.wikiSpaceId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"space_id"),
  key "sources_wiki_parent" ((cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.wikiParentNodeToken'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "sources_origin" ("origin_key"(191)),
  key "sources_attention" ("space_id","attention"(191)),
  key "sources_chat" ((cast(json_unquote(nullif(json_extract(nullif("meta",''),'$.chatId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "sources_space" ("space_id","kind"(191),"updated_at"(191)),
  unique key "sqlite_autoindex_sources_2" ("space_id",(unhex(sha2("uri",256)))),
  key "sqlite_autoindex_sources_2_prefix" ("space_id","uri"(191)),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "chunks" (
  "id" bigint not null auto_increment,
  "source_id" varchar(191) not null,
  "space_id" longtext not null,
  "ord" bigint not null,
  "kind" longtext not null,
  "title" longtext not null default (''),
  "path" longtext not null default (''),
  "line_start" bigint not null,
  "line_end" bigint not null,
  "text" longtext not null,
  "embedding" longblob,
  primary key ("id"),
  key "chunks_unembedded" ("space_id"(191)),
  key "chunks_vector_space" ("space_id"(191),"id"),
  key "chunks_text_head" ((char_length("text")),(cast(substr("text", 1, 80) as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "chunks_source" ("source_id","ord"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "ci_watches" (
  "id" varchar(191) not null,
  "user_id" longtext not null,
  "root_run_id" longtext,
  "run_id" longtext,
  "space_id" longtext not null,
  "provider" longtext not null,
  "repo" longtext not null,
  "branch" longtext not null,
  "sha" longtext not null,
  "state" longtext not null,
  "attempt" bigint not null default (0),
  "lineage" longtext not null,
  "checks" longtext,
  "failure" longtext,
  "url" longtext,
  "note" longtext,
  "ask_id" longtext,
  "errors" bigint not null default (0),
  "next_check_at" longtext not null,
  "checked" bigint not null default (0),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "ended_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "ci_watches_commit" ("repo"(191),"sha"(191)),
  key "ci_watches_lineage" ("lineage"(191),"created_at"(191)),
  key "ci_watches_root" ("root_run_id"(191)),
  key "ci_watches_due" ("next_check_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "cite_anchors" (
  "holder" longtext not null,
  "source_id" varchar(191) not null,
  "line_start" bigint not null,
  "line_end" bigint not null,
  "space_id" longtext,
  "quote" longtext not null default (''),
  "quote_hash" longtext not null default (''),
  "version" longtext,
  "snapshot" longtext,
  "truncated" bigint not null default (0),
  "cur_start" bigint,
  "cur_end" bigint,
  "state" longtext not null default ('same'),
  "checked_at" longtext not null,
  "created_at" longtext not null,
  "origin" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('same','moved','changed','gone')),
  key "cite_anchors_source" ("source_id"),
  unique key "sqlite_autoindex_cite_anchors_1" ((unhex(sha2("holder",256))),"source_id","line_start","line_end"),
  key "sqlite_autoindex_cite_anchors_1_prefix" ("holder"(191),"source_id","line_start","line_end")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "cli_logins" (
  "code_hash" longtext,
  "secret_hash" longtext not null,
  "client" longtext not null default (''),
  "user_id" longtext,
  "created_at" longtext not null,
  "expires_at" longtext not null,
  "approved_at" longtext,
  "issued_at" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_cli_logins_1" ((unhex(sha2("code_hash",256)))),
  key "sqlite_autoindex_cli_logins_1_prefix" ("code_hash"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "cloud_tool_usage" (
  "run_id" varchar(191) not null,
  "calls" bigint not null,
  "errors" bigint not null default (0),
  "last_error" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "cloud_tool_usage_at" ("at"(191)),
  primary key ("run_id"),
  foreign key ("run_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "code_checkpoints" (
  "work_id" varchar(191) not null,
  "seq" bigint not null,
  "heads" longtext not null,
  "tasks" longtext not null default ('[]'),
  "by" longtext not null,
  "label" longtext not null default (''),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("work_id","seq"),
  foreign key ("work_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "code_refs" (
  "source_id" varchar(191) not null,
  "space_id" longtext not null,
  "from_qname" longtext not null,
  "to_name" longtext not null,
  "kind" longtext not null,
  "line" bigint not null,
  "qualifier" longtext,
  "bindings" longtext,
  "to_source_id" longtext,
  "to_qname" longtext,
  "rowid" bigint not null auto_increment unique,
  key "code_refs_from" ("source_id","from_qname"(191)),
  key "code_refs_target" ("to_source_id"(191),"to_qname"(191)),
  key "code_refs_to" ("space_id"(191),"to_name"(191)),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "code_tasks" (
  "id" bigint not null auto_increment,
  "work_id" varchar(191) not null,
  "seq" bigint not null,
  "title" longtext not null,
  "done_when" longtext not null default (''),
  "kind" longtext not null,
  "origin" longtext not null default ('{}'),
  "state" longtext not null,
  "question" longtext,
  "options" longtext,
  "answer" longtext,
  "verifier" longtext,
  "coder_run" longtext,
  "attempts" bigint not null default (0),
  "reverts" bigint not null default (0),
  "commits" longtext not null default ('{}'),
  "checkpoint" bigint,
  "notes" longtext not null default ('[]'),
  "created_by" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  primary key ("id"),
  unique key "code_tasks_sync" ((case when "sync_key" != '' then "sync_key" end)),
  unique key "sqlite_autoindex_code_tasks_1" ("work_id","seq"),
  foreign key ("work_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "code_task_run_history" (
  "work_id" varchar(191) not null,
  "seq" bigint not null,
  "run_id" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("work_id","seq","run_id"),
  foreign key ("work_id","seq") references "code_tasks" ("work_id","seq") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "command_trouble_proposals" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "ask_id" longtext,
  "run_id" longtext,
  "examples" longtext not null,
  "repo" longtext,
  "state" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "command_trouble_proposals_plugin" ("plugin"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "command_trouble_reports" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "program" longtext not null,
  "words" longtext not null default (''),
  "kind" longtext not null,
  "pattern" longtext not null,
  "excerpt" longtext not null,
  "apply_prefix" longtext,
  "args_hash" longtext not null,
  "holder" longtext not null,
  "run_id" longtext,
  "why" longtext not null default (''),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "command_trouble_reports_command" ("plugin"(191),"program"(191),"args_hash"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "conversation_sessions" (
  "conversation_id" varchar(191) not null,
  "person" longtext not null,
  "session_key" longtext not null,
  "agent_session" longtext,
  "cwd" longtext,
  "turns" bigint not null default (0),
  "state" longtext not null default ('{}'),
  "last_used_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "conversation_sessions_person" ("person"(191)),
  key "conversation_sessions_session" ("agent_session"(191)),
  unique key "sqlite_autoindex_conversation_sessions_1" ("conversation_id",(unhex(sha2("person",256)))),
  key "sqlite_autoindex_conversation_sessions_1_prefix" ("conversation_id","person"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "conversations" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "channel" longtext not null default ('web'),
  "title" longtext not null default (''),
  "external_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "status" longtext not null default ('active'),
  "parent_id" longtext,
  "summary" longtext not null default (''),
  "summary_at" longtext,
  "settings" longtext not null default ('{}'),
  "agent_profile" longtext,
  "agent_session" longtext,
  "agent_cwd" longtext,
  "agent_turns" bigint not null default (0),
  "user_id" longtext not null default ('owner'),
  "rowid" bigint not null auto_increment unique,
  key "conversation_children" ("parent_id"(191)),
  key "progress_thread_item" ((cast(json_unquote(nullif(json_extract(nullif("settings",''),'$.itemId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "conversations_user" ("user_id"(191),"updated_at"(191)),
  key "conversations_key" ("channel"(191),"external_id"(191),"status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "credential_access" (
  "kind" varchar(191) not null,
  "resource" longtext not null,
  "user_id" varchar(191) not null,
  "allowed" bigint not null,
  "observed_at" longtext not null,
  "source" longtext not null,
  "apply_url" longtext,
  "apply_at" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("allowed" in (0,1)),
  key "credential_application" ("kind","resource"(191),"apply_at"(191) desc),
  key "credential_access_resource" ("resource"(191),"kind","observed_at"(191) desc),
  unique key "sqlite_autoindex_credential_access_1" ("kind",(unhex(sha2("resource",256))),"user_id"),
  key "sqlite_autoindex_credential_access_1_prefix" ("kind","resource"(191),"user_id"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "credential_holds" (
  "user_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "state" longtext not null default ('none'),
  "account_name" longtext,
  "expires_at" double,
  "refresh_at" double,
  "check_day" longtext not null default (''),
  "checked_at" longtext,
  "sharing" longtext not null,
  "notified" longtext not null default ('{}'),
  "last_used_at" longtext,
  "error" longtext,
  "provision" longtext,
  "supplied_backends" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  key "credential_lenders" ("kind","state"(191),"last_used_at"(191) desc),
  key "credential_check_due" ("check_day"(191),"user_id","kind"),
  key "credential_refresh_due" ("refresh_at"),
  primary key ("user_id","kind")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "credential_kinds" (
  "kind" varchar(191) not null,
  "plugin" longtext not null,
  "declaration" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("kind")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "credential_onboarding" (
  "user_id" varchar(191) not null,
  "notified_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "credential_run_grants" (
  "root" varchar(191) not null,
  "requester" longtext not null,
  "holder" longtext not null,
  "kind" varchar(191) not null,
  "resource" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_credential_run_grants_1" ("root",(unhex(sha2("requester",256))),(unhex(sha2("holder",256))),"kind",(unhex(sha2("resource",256)))),
  key "sqlite_autoindex_credential_run_grants_1_prefix" ("root"(153),"requester"(153),"holder"(153),"kind"(153),"resource"(153)),
  foreign key ("root") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "data_queries" (
  "id" varchar(191) not null,
  "task_id" longtext,
  "run_id" longtext not null,
  "space_id" longtext,
  "asker" longtext,
  "asker_name" longtext not null default (''),
  "question" longtext not null,
  "definition" longtext not null default (''),
  "sources" longtext not null default ('[]'),
  "result" longtext not null default (''),
  "at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "data_queries_run" ("run_id"(191)),
  key "data_queries_at" ("at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "decision_plan_layers" (
  "id" varchar(191) not null,
  "task" longtext not null,
  "scope" varchar(191) not null,
  "scope_id" varchar(191) not null,
  "patch" longtext not null,
  "status" longtext not null,
  "by" longtext not null,
  "by_user" longtext not null,
  "reason" longtext not null,
  "created_at" longtext not null,
  "reverted_at" longtext,
  "replaces" varchar(191),
  "rowid" bigint not null auto_increment unique,
  unique key "decision_plan_active" ((unhex(sha2("task",256))),"scope","scope_id",((case when "status"='active' then 1 end))),
  key "decision_plan_active_prefix" ("task"(191),"scope","scope_id",((case when "status"='active' then 1 end))),
  primary key ("id"),
  foreign key ("replaces") references "decision_plan_layers" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "decision_sweeps" (
  "source_id" varchar(191) not null,
  "run_id" varchar(191) not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "decision_sweeps_at" ("at"(191)),
  key "decision_sweeps_source_at" ("source_id","at"(191)),
  primary key ("source_id","run_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "decisions" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "scene" longtext not null,
  "by" longtext not null,
  "question" longtext not null,
  "material" longtext not null,
  "probabilities" longtext not null,
  "choice" longtext not null,
  "taken" longtext not null,
  "threshold" double not null,
  "ref" longtext,
  "sources" longtext not null default ('[]'),
  "label" longtext,
  "label_why" longtext,
  "labelled_at" longtext,
  "next_label_at" longtext not null default (''),
  "route" longtext,
  "group_id" longtext,
  "tier" bigint,
  "shadow" bigint not null default (0),
  "adopted" bigint not null default (1),
  "task" longtext,
  "stop_choice" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("label" in ('needed','unneeded','unclear')),
  key "decisions_group" ("group_id"(191),"adopted"),
  key "decisions_ref" ("ref"(191)),
  key "decisions_pending" ("next_label_at"(191),"at"(191)),
  key "decisions_at" ("at"(191)),
  key "decisions_scene_at" ("scene"(191),"at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "design_revisions" (
  "design_id" varchar(191) not null,
  "revision" bigint not null,
  "body" longtext not null,
  "run_id" longtext,
  "note" longtext not null default (''),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("design_id","revision")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "designs" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "item_id" longtext,
  "title" longtext not null,
  "origin" longtext not null,
  "author" longtext,
  "sources" longtext not null default ('[]'),
  "repos" longtext not null default ('[]'),
  "status" longtext not null,
  "revision" bigint not null default (0),
  "body" longtext not null default ('{}'),
  "feedback" longtext not null default ('[]'),
  "work_id" longtext,
  "run_id" longtext,
  "user_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "designs_work" ("work_id"(191)),
  key "designs_space" ("space_id"(191),"updated_at"(191)),
  key "designs_item" ("item_id"(191),"updated_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "digest_jobs" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "mode" longtext not null,
  "body" longtext not null,
  "status" longtext not null default ('active'),
  "total" bigint not null default (0),
  "done" bigint not null default (0),
  "run_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "digest_done" (
  "job_id" varchar(191) not null,
  "source_id" varchar(191) not null,
  "hash" longtext not null,
  "at" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  unique key "digest_done_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("job_id","source_id"),
  foreign key ("job_id") references "digest_jobs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "distill_leads" (
  "id" varchar(191) not null,
  "kind" varchar(191) not null,
  "ref_id" varchar(191) not null,
  "space_id" longtext not null,
  "object" longtext not null default (''),
  "created_at" longtext not null,
  "run_id" longtext,
  "tries" bigint not null default (0),
  "outcome" longtext,
  "note" longtext not null default (''),
  "nomination" longtext,
  "settled_at" longtext,
  "failures" bigint not null default (0),
  "miss" longtext not null default ('{}'),
  "rowid" bigint not null auto_increment unique,
  key "distill_leads_kind_settled" ("kind","settled_at"(191)),
  key "distill_leads_kind_created" ("kind","created_at"(191)),
  key "distill_leads_open" ("space_id"(191),"created_at"(191)),
  unique key "distill_leads_ref" ("kind","ref_id"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "distill_nominations" (
  "id" varchar(191) not null,
  "kind" longtext not null,
  "conclusion" longtext not null,
  "why" longtext not null default (''),
  "space_id" longtext not null,
  "origin_space" longtext,
  "task_id" longtext,
  "item_id" longtext,
  "finding_id" varchar(191),
  "query_id" varchar(191),
  "topic" longtext not null default (''),
  "object" longtext,
  "corrected" bigint not null default (0),
  "wrong" longtext,
  "refs" longtext not null default ('[]'),
  "existing" longtext not null default ('{}'),
  "status" longtext not null default ('pending'),
  "note" longtext not null default (''),
  "result" longtext not null default ('[]'),
  "batch_run" longtext,
  "write_run" longtext,
  "tries" bigint not null default (0),
  "origin" longtext not null default ('sweep'),
  "by" longtext,
  "run_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "written_at" longtext,
  "target" longtext,
  "detail" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  key "distill_nominations_run" ("run_id"(191)),
  key "distill_nominations_target" ("target"(191)),
  unique key "distill_nominations_finding" ((case when "finding_id" is not null then "finding_id" end)),
  unique key "distill_nominations_query" ((case when "query_id" is not null then "query_id" end)),
  key "distill_nominations_task" ("task_id"(191)),
  key "distill_nominations_status" ("status"(191),"space_id"(191),"kind"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "distill_rechecks" (
  "target" longtext,
  "task_id" longtext not null,
  "run_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_distill_rechecks_1" ((unhex(sha2("target",256)))),
  key "sqlite_autoindex_distill_rechecks_1_prefix" ("target"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "run_events" (
  "run_id" varchar(191) not null,
  "seq" bigint not null,
  "at" longtext not null,
  "type" longtext not null,
  "data" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "ai_choice_at" ("at"(191)),
  key "progress_code_takeovers" ("run_id"),
  key "progress_review_checks" ("run_id",(cast(json_unquote(nullif(json_extract(nullif("data",''),'$.check'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "progress_tokens" ("run_id","seq" desc),
  primary key ("run_id","seq"),
  foreign key ("run_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "egress_runs" (
  "run_id" varchar(191) not null,
  "seq" bigint not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "egress_recent" ("updated_at"(191) desc),
  primary key ("run_id"),
  foreign key ("run_id","seq") references "run_events" ("run_id","seq") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "erasure_held" (
  "erasure_id" varchar(191) not null,
  "seq" bigint not null,
  "op" longtext not null,
  "tbl" longtext not null,
  "data" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("erasure_id","seq")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "erasure_items" (
  "erasure_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "ref" longtext not null,
  "class" longtext not null,
  "space_id" longtext,
  "state" longtext not null,
  "detail" longtext not null default ('{}'),
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("class" in ('target','only','shared','trace','beyond')),
  check ("state" in ('hidden','masked','rewrite','erased','left','restored')),
  key "erasure_items_ref" ("kind","ref"(191)),
  unique key "sqlite_autoindex_erasure_items_1" ("erasure_id","kind",(unhex(sha2("ref",256)))),
  key "sqlite_autoindex_erasure_items_1_prefix" ("erasure_id","kind","ref"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "erasure_prints" (
  "erasure_id" varchar(191) not null,
  "passages" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("erasure_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "erasures" (
  "id" varchar(191) not null,
  "user_id" longtext not null,
  "scope" longtext not null,
  "reason" longtext,
  "status" longtext not null,
  "sweep" longtext,
  "hidden_at" longtext not null,
  "erase_at" longtext not null,
  "erased_at" longtext,
  "restored_at" longtext,
  "receipt" longtext not null default ('{}'),
  "updated_at" longtext not null,
  "kept" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  check ("status" in ('hidden','erased','restored')),
  key "erasures_user" ("user_id"(191),"hidden_at"(191)),
  key "erasures_due" ("status"(191),"erase_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_cases" (
  "id" varchar(191) not null,
  "kind" longtext not null default ('ask'),
  "status" longtext not null default ('active'),
  "user_id" longtext not null default ('owner'),
  "space_id" longtext not null,
  "title" longtext not null,
  "question" longtext not null,
  "context" longtext not null default (''),
  "as_of" longtext not null,
  "base_run_id" varchar(191),
  "replay_id" longtext,
  "evolution_id" longtext,
  "original" longtext not null default ('{}'),
  "reference" longtext not null default (''),
  "reference_from" longtext,
  "rubric" longtext not null default ('[]'),
  "tags" longtext not null default ('[]'),
  "added_by" longtext not null,
  "signal" longtext,
  "complete" bigint not null default (1),
  "missing" longtext not null default ('[]'),
  "materials" longtext not null default ('{}'),
  "drift_streak" bigint not null default (0),
  "pinned" bigint not null default (0),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "turns" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  unique key "eval_cases_run" ((case when "kind" = 'ask' and "base_run_id" is not null and "status" != 'deleted' then "base_run_id" end)),
  key "eval_cases_status" ("user_id"(191),"status"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_pairs" (
  "id" varchar(191) not null,
  "eval_run_id" varchar(191) not null,
  "case_id" varchar(191) not null,
  "a" longtext not null,
  "b" longtext not null,
  "verdict" longtext not null,
  "agree" bigint not null default (0),
  "reason" longtext not null default (''),
  "judge" longtext not null default ('{}'),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_eval_pairs_2" ("eval_run_id","case_id",(unhex(sha2("a",256))),(unhex(sha2("b",256)))),
  key "sqlite_autoindex_eval_pairs_2_prefix" ("eval_run_id","case_id","a"(191),"b"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_results" (
  "id" varchar(191) not null,
  "eval_run_id" varchar(191) not null,
  "case_id" varchar(191) not null,
  "config" longtext not null,
  "run_id" longtext,
  "status" longtext not null,
  "health" longtext not null,
  "health_note" longtext not null default (''),
  "answer" longtext not null default (''),
  "score" double,
  "points" longtext not null default ('[]'),
  "misses" longtext not null default ('[]'),
  "frozen_used" longtext not null default ('[]'),
  "cost" longtext not null default ('{}'),
  "error" longtext,
  "at" longtext not null,
  "turns" bigint not null default (1),
  "resolved_at" bigint,
  "resolution_checked" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  key "eval_results_case" ("case_id","at"(191)),
  unique key "sqlite_autoindex_eval_results_2" ("eval_run_id","case_id",(unhex(sha2("config",256)))),
  key "sqlite_autoindex_eval_results_2_prefix" ("eval_run_id","case_id","config"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "eval_runs" (
  "id" varchar(191) not null,
  "user_id" longtext not null default ('owner'),
  "title" longtext not null,
  "set_spec" longtext not null default (''),
  "case_ids" longtext not null default ('[]'),
  "configs" longtext not null default ('[]'),
  "status" longtext not null default ('queued'),
  "task_run_id" longtext,
  "judge" longtext not null default ('{}'),
  "summary" longtext not null default ('{}'),
  "created_at" longtext not null,
  "finished_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "eval_runs_at" ("user_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_provider_targets" (
  "id" varchar(191) not null,
  "provider" longtext not null,
  "target" longtext not null,
  "user_id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "mode" longtext not null,
  "import_mode" longtext not null,
  "enabled" bigint not null default (1),
  "cursor" longtext,
  "error" longtext,
  "subjects" longtext not null default ('{}'),
  "scope" varchar(191) not null,
  "read_by" varchar(191),
  "rowid" bigint not null auto_increment unique,
  key "item_provider_targets_enabled" ("enabled"),
  unique key "sqlite_autoindex_item_provider_targets_2" ("scope","space_id",(unhex(sha2("provider",256))),(unhex(sha2("target",256)))),
  key "sqlite_autoindex_item_provider_targets_2_prefix" ("scope","space_id","provider"(191),"target"(191)),
  primary key ("id"),
  foreign key ("read_by") references "users" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "items" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "kind" longtext not null,
  "title" longtext not null,
  "detail" longtext not null default (''),
  "status" longtext not null default ('open'),
  "priority" bigint not null default (2),
  "due_at" longtext,
  "remind_at" longtext,
  "waiting_on" longtext,
  "watch" longtext,
  "source_refs" longtext not null default ('[]'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "closed_at" longtext,
  "user_id" longtext not null default ('owner'),
  "parent_id" longtext,
  "now" longtext,
  "phase" longtext,
  "phase_since" longtext,
  "watch_until" longtext,
  "visibility" longtext not null default ('space'),
  "visibility_by" longtext,
  "visibility_at" longtext,
  "tier" longtext,
  "tier_by" longtext,
  "tier_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "items_visibility" ("visibility"(191),"space_id"(191)),
  key "items_parent" ("parent_id"(191)),
  key "items_user" ("user_id"(191),"status"(191)),
  key "items_open" ("status"(191),"remind_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "external_item_links" (
  "item_id" varchar(191) not null,
  "target_id" varchar(191) not null,
  "provider" longtext not null,
  "home_space" varchar(191) not null,
  "subjects" longtext not null,
  "direction" longtext not null default ('pull'),
  "error" longtext,
  "revision" longtext,
  "external_key" longtext not null,
  "synced_at" longtext not null,
  "snapshot" longtext not null,
  "dismissed" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  key "external_item_links_target" ("target_id","item_id"),
  unique key "sqlite_autoindex_external_item_links_2" ((unhex(sha2("provider",256))),"home_space",(unhex(sha2("subjects",256))),(unhex(sha2("external_key",256)))),
  key "sqlite_autoindex_external_item_links_2_prefix" ("provider"(191),"home_space","subjects"(191),"external_key"(191)),
  primary key ("item_id"),
  foreign key ("target_id") references "item_provider_targets" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "fed_outbox" (
  "id" varchar(191) not null,
  "peer" longtext not null,
  "space" longtext not null,
  "tool" longtext not null,
  "args" longtext not null,
  "run_id" longtext,
  "created_at" longtext not null,
  "tries" bigint not null default (0),
  "status" longtext not null default ('waiting'),
  "error" longtext,
  "sent_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "fed_outbox_waiting" ("created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "feedback" (
  "id" varchar(191) not null,
  "channel" longtext not null default ('lark'),
  "message_id" longtext not null,
  "run_id" longtext,
  "bot" longtext,
  "on_bot" bigint not null default (1),
  "actor_id" longtext not null,
  "actor_kind" longtext not null,
  "emoji" longtext not null,
  "polarity" longtext not null,
  "at" longtext not null,
  "removed_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "feedback_at" ("at"(191)),
  key "feedback_run" ("run_id"(191),"at"(191)),
  key "feedback_message" ("message_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "file_variants" (
  "original" longtext,
  "status" longtext not null,
  "file" longtext,
  "mode" longtext not null,
  "quality" longtext not null default (''),
  "codec" longtext not null default (''),
  "original_bytes" bigint not null,
  "bytes" bigint,
  "error" longtext,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "file_variants_file" ("file"(191)),
  unique key "sqlite_autoindex_file_variants_1" ((unhex(sha2("original",256)))),
  key "sqlite_autoindex_file_variants_1_prefix" ("original"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "flow_gate_grants" (
  "flow_id" varchar(191) not null,
  "stage_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "granted_at" longtext not null,
  "revoked_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("flow_id","stage_id","user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "flow_objects" (
  "id" varchar(191) not null,
  "kind" varchar(191) not null,
  "key" longtext not null,
  "title" longtext not null,
  "status" longtext not null,
  "link" longtext not null,
  "fields" longtext not null default ('[]'),
  "checked_at" longtext,
  "changed_at" longtext not null,
  "error" longtext,
  "updated_at" longtext not null,
  "revision" longtext,
  "revised_at" longtext,
  "workflow" longtext not null default ('{}'),
  "facts" longtext not null default ('{}'),
  "read_at" longtext,
  "unreadable_at" longtext,
  "signals" longtext not null default ('{}'),
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_flow_objects_2" ("kind",(unhex(sha2("key",256)))),
  key "sqlite_autoindex_flow_objects_2_prefix" ("kind","key"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "flow_signals" (
  "id" bigint not null auto_increment,
  "at" longtext not null,
  "type" longtext not null,
  "keys" longtext not null,
  "item_id" longtext not null,
  "stage_id" longtext not null,
  "outcome" longtext not null,
  primary key ("id"),
  key "flow_signal_age" ("at"(191)),
  key "flow_signal_stage" ("item_id"(191),"stage_id"(191),"type"(191),"id" desc)
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "git_commit_cursors" (
  "space_id" varchar(191) not null,
  "branch" longtext not null,
  "commit_id" longtext not null,
  "updated_at" longtext not null,
  "tip" longtext not null,
  "tip_at" longtext not null,
  "pending" longtext,
  "processed" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_git_commit_cursors_1" ("space_id",(unhex(sha2("branch",256)))),
  key "sqlite_autoindex_git_commit_cursors_1_prefix" ("space_id","branch"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "handled_messages" (
  "channel" longtext not null,
  "message_id" varchar(191) not null,
  "rule" longtext not null default (''),
  "run_id" longtext,
  "at" longtext not null,
  "actor" longtext,
  "decision" longtext,
  "change_id" longtext,
  "reason" longtext,
  "verdict" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("verdict" in ('quiet','notify','answered','owner','escalate')),
  key "handled_messages_actor_at" ("actor"(191),"at"(191)),
  key "handled_messages_message" ("message_id"),
  unique key "sqlite_autoindex_handled_messages_1" ((unhex(sha2("channel",256))),"message_id"),
  key "sqlite_autoindex_handled_messages_1_prefix" ("channel"(191),"message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "holiday_days" (
  "source_key" longtext not null,
  "date" varchar(191) not null,
  "off" bigint not null,
  "name" longtext,
  "fetched_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("off" in (0,1)),
  unique key "sqlite_autoindex_holiday_days_1" ((unhex(sha2("source_key",256))),"date"),
  key "sqlite_autoindex_holiday_days_1_prefix" ("source_key"(191),"date")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "holiday_fetches" (
  "source_key" longtext not null,
  "year" bigint not null,
  "fetched_at" longtext,
  "count" bigint not null default (0),
  "attempted_at" longtext not null,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_holiday_fetches_1" ((unhex(sha2("source_key",256))),"year"),
  key "sqlite_autoindex_holiday_fetches_1_prefix" ("source_key"(191),"year")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "identities" (
  "channel" longtext not null,
  "external_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "created_at" longtext not null,
  "tenant" longtext not null default (''),
  "kind" longtext not null default ('login'),
  "app_id" longtext,
  "display" longtext not null default (''),
  "verified_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "identities_user" ("user_id"),
  unique key "sqlite_autoindex_identities_1" ((unhex(sha2("channel",256))),"external_id"),
  key "sqlite_autoindex_identities_1_prefix" ("channel"(191),"external_id"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "improve_goals" (
  "id" varchar(191) not null,
  "run_id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "name" longtext not null,
  "metric_command" longtext not null,
  "direction" longtext not null,
  "target" double,
  "min_gain" double not null default (0.01),
  "max_rounds" bigint not null default (6),
  "until" longtext,
  "protect" longtext not null default ('[]'),
  "baseline" double not null,
  "best" double not null,
  "head" longtext not null,
  "rounds" bigint not null default (0),
  "stale" bigint not null default (0),
  "state" longtext not null,
  "stop_reason" longtext,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("direction" in ('down','up')),
  check ("max_rounds" between 1 and 20),
  check ("state" in ('running','done','stopped')),
  unique key "improve_one_running" ((case when "state" = 'running' then "run_id" end)),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("run_id") references "runs" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "improve_rounds" (
  "goal_id" varchar(191) not null,
  "seq" bigint not null,
  "at" longtext not null,
  "note" longtext not null,
  "expect" longtext,
  "from_commit" longtext not null,
  "to_commit" longtext not null,
  "before" double not null,
  "after" double,
  "verdict" longtext not null,
  "why" longtext not null,
  "revert_commit" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("verdict" in ('kept','reverted','broken','protected','nothing')),
  primary key ("goal_id","seq"),
  foreign key ("goal_id") references "improve_goals" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "incidents" (
  "id" varchar(191) not null,
  "area" longtext not null,
  "code" longtext not null,
  "severity" longtext not null,
  "message" longtext not null,
  "fingerprint" longtext not null,
  "run_id" longtext,
  "space_id" longtext,
  "user_id" longtext,
  "detail" longtext,
  "count" bigint not null default (1),
  "first_at" longtext not null,
  "last_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "incidents_area_last" ("area"(191),"last_at"(191) desc),
  key "incidents_last" ("last_at"(191) desc,"id"),
  key "incidents_fingerprint" ("area"(191),"code"(191),"fingerprint"(191),"last_at"(191) desc),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "injection_renders" (
  "day" varchar(191) not null,
  "injection" longtext not null,
  "slot" longtext not null,
  "blocks" bigint not null,
  "chars" bigint not null,
  "items" bigint not null,
  "blocks_without_items" bigint not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_injection_renders_1" ("day",(unhex(sha2("injection",256))),(unhex(sha2("slot",256)))),
  key "sqlite_autoindex_injection_renders_1_prefix" ("day","injection"(191),"slot"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "injection_uses" (
  "run_id" varchar(191) not null,
  "injection" longtext not null,
  "day" varchar(191) not null,
  "refs" longtext not null,
  "carried" bigint not null,
  "used" bigint not null,
  "done" bigint not null,
  "rowid" bigint not null auto_increment unique,
  key "injection_uses_day" ("day"),
  unique key "sqlite_autoindex_injection_uses_1" ("run_id",(unhex(sha2("injection",256))),"day"),
  key "sqlite_autoindex_injection_uses_1_prefix" ("run_id","injection"(191),"day")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "invites" (
  "id" varchar(191) not null,
  "token_hash" longtext not null,
  "role" longtext not null default ('member'),
  "spaces" longtext not null default ('[]'),
  "allow_any" bigint not null default (0),
  "note" longtext not null default (''),
  "created_by" longtext not null,
  "created_at" longtext not null,
  "expires_at" longtext not null,
  "used_by" longtext,
  "used_at" longtext,
  "revoked_at" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_invites_2" ((unhex(sha2("token_hash",256)))),
  key "sqlite_autoindex_invites_2_prefix" ("token_hash"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_changes" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "at" longtext not null,
  "type" varchar(191) not null,
  "summary" longtext not null,
  "detail" longtext,
  "req" longtext,
  "stages" longtext not null default ('[]'),
  "refs" longtext not null,
  "run_id" longtext not null,
  "status" longtext not null default ('noted'),
  "ask_id" longtext,
  "updated_at" longtext not null,
  "due" longtext,
  "risk" longtext,
  "next" longtext,
  "origin" longtext not null default ('follow'),
  "noise" bigint not null default (0),
  "source_key" longtext,
  "sources" longtext,
  "added" longtext,
  "rowid" bigint not null auto_increment unique,
  key "item_changes_run" ("run_id"(191)),
  unique key "item_changes_source" ((case when "source_key" is not null then "item_id" end),(case when "source_key" is not null then "type" end),(case when "source_key" is not null then unhex(sha2("source_key",256)) end)),
  key "item_changes_source_prefix" ("item_id","type","source_key"(191)),
  key "pending_changes" ("at"(191) desc),
  key "item_changes_item_at" ("item_id","at"(191)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_change_steps" (
  "id" varchar(191) not null,
  "change_id" varchar(191) not null,
  "batch_id" longtext not null,
  "anchor" longtext not null,
  "item_id" longtext not null,
  "who" longtext not null,
  "step" longtext not null,
  "done_when" longtext not null,
  "waiting_for" longtext,
  "check_at" longtext,
  "state" longtext not null,
  "run_id" longtext,
  "ask_id" longtext,
  "result" longtext,
  "refs" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "item_change_steps_ready" ("check_at"(191),"batch_id"(191)),
  key "item_change_steps_batch" ("batch_id"(191),"id"),
  key "item_change_steps_change" ("change_id","id"),
  primary key ("id"),
  foreign key ("change_id") references "item_changes" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_chat_follow" (
  "item_id" varchar(191) not null,
  "chat_id" varchar(191) not null,
  "state" longtext not null default ('active'),
  "empty_batches" bigint not null default (0),
  "last_batch" longtext,
  "after_ms" bigint not null default (0),
  "checked_at" bigint,
  "clues" longtext,
  "evidence" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id","chat_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_checks" (
  "item_id" varchar(191) not null,
  "checked_at" longtext not null,
  "evidence_ms" bigint not null default (0),
  "reactions_at" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "findings" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  unique key "item_checks_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("item_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_events" (
  "id" bigint not null auto_increment,
  "item_id" varchar(191) not null,
  "at" longtext not null,
  "kind" longtext not null,
  "text" longtext not null,
  "source_refs" longtext not null default ('[]'),
  "actor" longtext not null default ('agent'),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "run_id" longtext,
  primary key ("id"),
  key "item_events_run" ("run_id"(191)),
  key "item_events_item_at" ("item_id","at"(191)),
  unique key "item_events_sync" ((case when "sync_key" != '' then "sync_key" end)),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_flow_reviews" (
  "item_id" varchar(191) not null,
  "started_at" varchar(191) not null,
  "flow_id" longtext not null,
  "user_id" longtext not null,
  "ended_at" longtext not null,
  "how" longtext not null,
  "review" longtext not null,
  "coach_run" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "item_flow_reviews_flow" ("flow_id"(191),"user_id"(191),"ended_at"(191)),
  primary key ("item_id","started_at"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_flow_rounds" (
  "item_id" varchar(191) not null,
  "started_at" varchar(191) not null,
  "round" bigint not null,
  "ended_at" longtext not null,
  "stages" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id","started_at","round"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_flows" (
  "item_id" varchar(191) not null,
  "flow_id" longtext not null,
  "definition" longtext not null,
  "started_at" longtext not null,
  "ended_at" longtext,
  "auto_streak" bigint not null default (0),
  "card" longtext,
  "started_by" longtext not null,
  "updated_at" longtext not null,
  "round" bigint not null default (1),
  "round_started_at" longtext,
  "round_closed_at" longtext,
  "next_round_at" longtext,
  "changes" longtext,
  "rowid" bigint not null auto_increment unique,
  key "item_flows_unfinished" ("item_id"),
  primary key ("item_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_follow_cursors" (
  "item_id" varchar(191) not null,
  "source_id" varchar(191) not null,
  "started_at" longtext not null,
  "line" bigint not null default (0),
  "source_updated_at" longtext not null,
  "seen" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id","source_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_links" (
  "item_id" varchar(191) not null,
  "waits_for" varchar(191) not null,
  "origin" longtext not null,
  "added_by" longtext,
  "due" longtext,
  "upstream_due" longtext,
  "created_at" longtext not null,
  "removed_at" longtext,
  "removed_by" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("origin" in ('manual','ticket','breakdown')),
  key "item_links_waits" ("waits_for"),
  primary key ("item_id","waits_for"),
  foreign key ("waits_for") references "items" ("id") on update NO ACTION on delete CASCADE,
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_materials" (
  "id" bigint not null auto_increment,
  "item_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "ref" longtext not null,
  "label" longtext not null default (''),
  "meta" longtext not null default ('{}'),
  "added_by" longtext not null default ('agent'),
  "created_at" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "via" longtext,
  primary key ("id"),
  unique key "item_materials_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "item_materials_ref" ("kind","ref"(191)),
  unique key "sqlite_autoindex_item_materials_1" ("item_id","kind",(unhex(sha2("ref",256)))),
  key "sqlite_autoindex_item_materials_1_prefix" ("item_id","kind","ref"(191)),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_milestones" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "name" longtext not null,
  "due" longtext,
  "needs" longtext not null,
  "reached_at" longtext,
  "added_by" longtext not null,
  "created_at" longtext not null,
  "removed_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "item_milestones_item" ("item_id"),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_next" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "text" longtext not null,
  "why" longtext not null default (''),
  "refs" longtext not null default ('[]'),
  "kind" longtext not null default ('read'),
  "status" longtext not null default ('open'),
  "run_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "decided_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "item_next_item" ("item_id","status"(191),"created_at"(191)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_object_skips" (
  "item_id" varchar(191) not null,
  "object_id" varchar(191) not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id","object_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_people" (
  "item_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "role" longtext not null default (''),
  "focus" longtext not null default ('{}'),
  "added_by" longtext not null,
  "added_at" longtext not null,
  "muted" bigint not null default (0),
  "part" longtext,
  "part_at" longtext,
  "part_run" longtext,
  "updated_at" longtext not null,
  "steward" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  key "item_people_user" ("user_id"),
  primary key ("item_id","user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_provider_writes" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "status" longtext not null,
  "revision" longtext not null,
  "ask_id" longtext,
  "state" longtext not null,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_item_provider_writes_2" ("item_id"),
  primary key ("id"),
  foreign key ("item_id") references "external_item_links" ("item_id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_repairs" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "user_id" longtext not null,
  "run_id" longtext,
  "reason" longtext not null,
  "snapshot" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_signals" (
  "item_id" varchar(191) not null,
  "signals" longtext not null default ('[]'),
  "judged" longtext not null default ('{}'),
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_stage_log" (
  "id" bigint not null auto_increment,
  "item_id" varchar(191) not null,
  "stage_id" longtext not null,
  "at" longtext not null,
  "from_state" longtext,
  "to_state" longtext not null,
  "actor" longtext not null,
  "run_id" longtext,
  "refs" longtext not null default ('[]'),
  "note" longtext not null default (''),
  "sync_key" varchar(191) not null default (lower(hex(random_bytes(16)))),
  "round" bigint not null default (1),
  "waiting_on" longtext,
  "event" longtext,
  primary key ("id"),
  key "item_stage_log_at" ("at"(191)),
  key "item_stage_log_item_at" ("item_id","at"(191)),
  unique key "sqlite_autoindex_item_stage_log_1" ("sync_key"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_stages" (
  "item_id" varchar(191) not null,
  "stage_id" varchar(191) not null,
  "state" longtext not null,
  "attempt" bigint not null default (0),
  "entered_at" longtext,
  "done_at" longtext,
  "by" longtext,
  "waiting_on" longtext,
  "evidence" longtext not null default ('[]'),
  "note" longtext not null default (''),
  "ask_id" longtext,
  "since" longtext not null,
  "control" longtext not null default ('{}'),
  "updated_at" longtext not null,
  "round" bigint not null default (1),
  "assignee" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('pending','gated','doing','blocked','done','skipped','stale')),
  key "person_stages" ("assignee"(191)),
  key "flow_runner_deadlines" ((cast(json_unquote(nullif(json_extract(nullif("control",''),'$.runnerDeadline'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "doing_flow_stages" ("item_id","stage_id"),
  key "pending_stages" ("since"(191)),
  primary key ("item_id","stage_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_tickets" (
  "item_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "user_id" varchar(191) not null,
  "node" longtext not null,
  "state" longtext not null,
  "fields" longtext not null,
  "run_id" longtext,
  "ask_id" longtext,
  "object_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('agreed','calling','made','asking','declined')),
  key "item_tickets_object" ("object_id"(191)),
  primary key ("item_id","kind"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "item_update_proposals" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "user_id" longtext not null,
  "from_space" longtext not null,
  "run_id" longtext,
  "note" longtext not null,
  "source_refs" longtext not null,
  "status" longtext not null default ('pending'),
  "created_at" longtext not null,
  "applied_at" longtext,
  "resolution" longtext,
  "resolved_by" longtext,
  "resolved_run_id" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  key "item_update_proposals_run" ("run_id"(191)),
  key "pending_updates" ("user_id"(191),"created_at"(191) desc),
  unique key "item_update_proposals_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "kv" (
  "key" longtext,
  "value" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "cached_chat_files" ("value"(191),"key"(191)),
  unique key "sqlite_autoindex_kv_1" ((unhex(sha2("key",256)))),
  key "sqlite_autoindex_kv_1_prefix" ("key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_chat_member_sync" (
  "chat_id" varchar(191) not null,
  "checked_at" longtext not null,
  "ok" bigint not null,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  primary key ("chat_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_chat_members" (
  "chat_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "since_ms" bigint,
  "since_checked" bigint not null default (0),
  "listed_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_chat_members_user" ("user_id"),
  primary key ("chat_id","user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_cursors" (
  "chat_id" varchar(191) not null,
  "name" longtext not null default (''),
  "chat_mode" longtext not null default (''),
  "last_time" bigint not null default (0),
  "last_ids" longtext not null default ('[]'),
  "updated_at" longtext,
  "kind" longtext not null default (''),
  "muted" bigint not null default (0),
  "involved" bigint not null default (0),
  "oldest_ms" bigint,
  "backfill_to_ms" bigint,
  "backfill_ingest" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  primary key ("chat_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_doc_links" (
  "token" longtext not null,
  "message_id" varchar(191) not null,
  "chat_id" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_doc_links_chat" ("chat_id"(191)),
  unique key "sqlite_autoindex_lark_doc_links_1" ((unhex(sha2("token",256))),"message_id"),
  key "sqlite_autoindex_lark_doc_links_1_prefix" ("token"(191),"message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_doc_public" (
  "token" longtext,
  "obj_type" longtext not null,
  "link_share" longtext,
  "open" bigint not null default (0),
  "checked_at" longtext not null,
  "ok" bigint not null,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_lark_doc_public_1" ((unhex(sha2("token",256)))),
  key "sqlite_autoindex_lark_doc_public_1_prefix" ("token"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_doc_subscriptions" (
  "file_token" longtext,
  "file_type" longtext not null,
  "link" longtext not null default (''),
  "node_token" longtext,
  "title" longtext not null default (''),
  "source_id" longtext,
  "space_id" longtext,
  "bot" longtext not null default ('main'),
  "status" longtext not null,
  "error" longtext,
  "snapshot" longtext,
  "attempted_at" longtext not null,
  "subscribed_at" longtext,
  "last_event_at" longtext,
  "polled_at" longtext,
  "modified_ms" bigint,
  "rowid" bigint not null auto_increment unique,
  key "lark_doc_subscriptions_link" ("link"(191)),
  key "lark_doc_subscriptions_source" ("source_id"(191)),
  unique key "sqlite_autoindex_lark_doc_subscriptions_1" ((unhex(sha2("file_token",256)))),
  key "sqlite_autoindex_lark_doc_subscriptions_1_prefix" ("file_token"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_kb_failures" (
  "space_id" varchar(191) not null,
  "url" longtext not null,
  "part" longtext not null default ('page'),
  "kb_id" longtext,
  "crawl_id" longtext,
  "token" longtext,
  "title" longtext not null default (''),
  "kind" longtext not null default ('other'),
  "error" longtext not null default (''),
  "tries" bigint not null default (1),
  "at" longtext not null,
  "retry_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "lark_kb_failures_kb" ("kb_id"(191),"kind"(191)),
  unique key "sqlite_autoindex_lark_kb_failures_1" ("space_id",(unhex(sha2("url",256))),(unhex(sha2("part",256)))),
  key "sqlite_autoindex_lark_kb_failures_1_prefix" ("space_id","url"(191),"part"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_kb_pending" (
  "source_id" varchar(191) not null,
  "kb_id" longtext not null,
  "space_id" longtext not null,
  "read_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_kb_pending_kb" ("kb_id"(191),"read_at"(191)),
  primary key ("source_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_kb_reads" (
  "id" bigint not null auto_increment,
  "at" longtext not null,
  "kb_id" longtext not null,
  "space_id" longtext not null,
  "read" bigint not null default (0),
  "known" bigint not null default (0),
  "skipped" bigint not null default (0),
  "failed" bigint not null default (0),
  primary key ("id"),
  key "lark_kb_reads_at" ("at"(191)),
  key "lark_kb_reads_kb" ("kb_id"(191),"at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_meeting_lines" (
  "meeting_id" varchar(191) not null,
  "key" longtext not null,
  "seq" bigint not null,
  "at_ms" bigint not null,
  "kind" longtext not null,
  "speaker" longtext not null default (''),
  "speaker_id" longtext,
  "text" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_meeting_lines_seq" ("meeting_id","seq"),
  unique key "sqlite_autoindex_lark_meeting_lines_1" ("meeting_id",(unhex(sha2("key",256)))),
  key "sqlite_autoindex_lark_meeting_lines_1_prefix" ("meeting_id","key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_meetings" (
  "meeting_id" varchar(191) not null,
  "meeting_no" longtext,
  "topic" longtext not null default (''),
  "calendar_event_id" longtext,
  "status" longtext not null,
  "participants" longtext not null default ('[]'),
  "plan" longtext,
  "bots" longtext not null default ('[]'),
  "source_id" longtext,
  "space_id" longtext,
  "page_token" longtext,
  "reader" longtext,
  "agent_seq" bigint not null default (0),
  "agent_at" longtext,
  "error" longtext,
  "started_at" longtext not null,
  "ended_at" longtext,
  "minutes_token" longtext,
  "updated_at" longtext not null,
  "invited" bigint,
  "answers" longtext not null default ('{}'),
  "chat_id" longtext,
  "chat_name" longtext,
  "started_by" longtext,
  "owner_in" bigint not null default (1),
  "context_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "lark_meetings_status" ("status"(191),"updated_at"(191)),
  primary key ("meeting_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_message_lines" (
  "source_id" varchar(191) not null,
  "message_id" varchar(191) not null,
  "line" bigint not null,
  "redactions" longtext,
  "rowid" bigint not null auto_increment unique,
  key "lark_message_lines_line" ("source_id","line"),
  key "lark_message_lines_message" ("message_id"),
  primary key ("source_id","message_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_messages" (
  "message_id" varchar(191) not null,
  "chat_id" longtext not null,
  "thread_id" longtext,
  "parent_id" longtext,
  "sender_id" longtext,
  "sender_name" longtext not null default (''),
  "sender_kind" longtext not null default ('user'),
  "msg_type" longtext not null default ('text'),
  "content" longtext not null default (''),
  "create_ms" bigint not null,
  "source_id" longtext,
  "line" bigint,
  "archive" longtext,
  "resources" longtext not null default ('{}'),
  "reactions" longtext not null default ('[]'),
  "mentions" longtext not null default ('[]'),
  "raw_content" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "position" bigint,
  "rowid" bigint not null auto_increment unique,
  key "lark_messages_sender" ("sender_id"(191),"chat_id"(191),"create_ms"),
  key "lark_chat_human_time" ("chat_id"(191),"create_ms" desc),
  key "situation_owner_lark" ("create_ms","message_id"),
  unique key "lark_messages_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "lark_messages_chat_cursor" ("chat_id"(191),"create_ms","message_id"),
  key "lark_messages_source" ("source_id"(191),"line"),
  key "lark_messages_chat" ("chat_id"(191),"create_ms"),
  primary key ("message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_people" (
  "email" longtext,
  "name" longtext not null default (''),
  "cli_open_id" varchar(191),
  "bot_open_id" varchar(191),
  "user_id" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_people_name" ("name"(191)),
  key "lark_people_user" ("user_id"(191)),
  unique key "lark_people_email" ((case when "email" is not null then unhex(sha2("email",256)) end)),
  key "lark_people_email_prefix" ("email"(191)),
  unique key "sqlite_autoindex_lark_people_2" ("bot_open_id"),
  unique key "sqlite_autoindex_lark_people_1" ("cli_open_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "lark_sent" (
  "message_id" varchar(191) not null,
  "chat_id" longtext,
  "run_id" longtext,
  "conversation_id" longtext,
  "purpose" longtext not null default ('answer'),
  "bot" longtext not null default ('main'),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "lark_sent_run" ("run_id"(191)),
  primary key ("message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "learn_goals" (
  "id" varchar(191) not null,
  "user_id" longtext not null default ('owner'),
  "space_id" longtext not null,
  "title" longtext not null,
  "detail" longtext not null default (''),
  "daily_new" bigint not null default (10),
  "remind_at" longtext not null default ('20:30'),
  "status" longtext not null default ('active'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "last_fed_at" longtext,
  "last_reminded_at" longtext,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "learned_command_troubles" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "program" longtext not null,
  "words" longtext not null default (''),
  "kind" varchar(191) not null,
  "pattern" longtext not null,
  "excerpt" longtext not null,
  "apply_prefix" longtext,
  "run_id" longtext,
  "evidence" longtext not null default (''),
  "created_at" longtext not null,
  "confirmed_at" longtext not null,
  "hits" bigint not null default (0),
  "last_hit_at" longtext,
  "misses" bigint not null default (0),
  "disabled" bigint not null default (0),
  "disabled_at" longtext,
  "disabled_why" longtext,
  "covered_at" longtext,
  "proposal_id" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_learned_command_troubles_2" ((unhex(sha2("plugin",256))),(unhex(sha2("program",256))),"kind",(unhex(sha2("pattern",256)))),
  key "sqlite_autoindex_learned_command_troubles_2_prefix" ("plugin"(191),"program"(191),"kind","pattern"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "line_joins" (
  "id" varchar(191) not null,
  "line_id" longtext not null,
  "item_id" longtext not null,
  "user_id" longtext not null,
  "mode" longtext not null,
  "from_space" longtext,
  "from_parent" longtext,
  "basis" longtext not null default (''),
  "actor" longtext not null,
  "auto" bigint not null default (0),
  "run_id" longtext,
  "at" longtext not null,
  "undone_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "line_joins_item" ("item_id"(191)),
  key "line_joins_line" ("line_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "listen_contexts" (
  "id" varchar(191) not null,
  "kind" longtext not null,
  "name" longtext not null,
  "chats" longtext not null default ('[]'),
  "item_id" longtext,
  "spec" longtext not null default ('assistant'),
  "space_id" longtext,
  "conversation_id" longtext,
  "settings" longtext not null default ('{}'),
  "status" longtext not null default ('active'),
  "expires_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "user_id" longtext not null default ('owner'),
  "rowid" bigint not null auto_increment unique,
  key "listen_contexts_conversation" ("conversation_id"(191)),
  key "listen_contexts_item" ("item_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "listen_problems" (
  "id" varchar(191) not null,
  "context_id" longtext not null,
  "chat_id" longtext not null,
  "topic_id" longtext not null default (''),
  "title" longtext not null,
  "state" longtext not null,
  "known" longtext not null default (''),
  "awaiting" longtext not null default (''),
  "done_when" longtext not null default (''),
  "conclusion" longtext not null default (''),
  "recheck_at" longtext,
  "run_id" longtext,
  "rounds" bigint not null default (1),
  "seen_ms" bigint not null default (0),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "closed_at" longtext,
  "source_spaces" longtext,
  "rowid" bigint not null auto_increment unique,
  key "listen_problems_recheck" ("recheck_at"(191)),
  key "listen_problems_chat" ("chat_id"(191),"state"(191)),
  key "listen_problems_place" ("context_id"(191),"chat_id"(191),"topic_id"(191),"updated_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "login_links" (
  "code_hash" longtext,
  "user_id" longtext not null,
  "channel" longtext not null,
  "created_at" longtext not null,
  "expires_at" longtext not null,
  "used_at" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_login_links_1" ((unhex(sha2("code_hash",256)))),
  key "sqlite_autoindex_login_links_1_prefix" ("code_hash"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "long_tasks" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "user_id" longtext not null,
  "thread_id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "goal" longtext not null,
  "ai" longtext not null,
  "status" longtext not null default ('draft'),
  "brief" longtext not null,
  "confirmed_at" longtext,
  "supplements" longtext not null default ('[]'),
  "budget" longtext not null,
  "notifications" longtext not null,
  "notes" longtext not null default ('[]'),
  "state" longtext not null default ('{}'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "source_kind" varchar(191),
  "source_id" varchar(191),
  "source_generation" bigint not null default (1),
  "rowid" bigint not null auto_increment unique,
  unique key "long_tasks_source" ((case when "source_kind" is not null then "source_kind" end),(case when "source_kind" is not null then "source_id" end),(case when "source_kind" is not null then "source_generation" end)),
  key "long_tasks_updated" ("updated_at"(191) desc),
  key "long_tasks_open_items" ("item_id"),
  key "long_tasks_user" ("user_id"(191),"updated_at"(191) desc),
  key "long_tasks_space" ("space_id","updated_at"(191) desc),
  unique key "sqlite_autoindex_long_tasks_3" ("item_id"),
  unique key "sqlite_autoindex_long_tasks_2" ("thread_id"),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE,
  foreign key ("thread_id") references "conversations" ("id") on update NO ACTION on delete CASCADE,
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "material_decisions" (
  "user_id" varchar(191) not null,
  "channel" longtext not null,
  "target_kind" varchar(191) not null,
  "target" longtext not null,
  "message_id" varchar(191) not null default (''),
  "name" longtext not null default (''),
  "result" longtext not null,
  "decided_by" longtext not null,
  "rule_id" longtext,
  "at" longtext not null,
  "detail" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  key "material_decisions_waiting" ("result"(191),"at"(191)),
  key "material_decisions_user" ("user_id","at"(191)),
  key "material_decisions_at" ("at"(191)),
  unique key "sqlite_autoindex_material_decisions_1" ("user_id",(unhex(sha2("channel",256))),"target_kind",(unhex(sha2("target",256))),"message_id"),
  key "sqlite_autoindex_material_decisions_1_prefix" ("user_id"(153),"channel"(153),"target_kind"(153),"target"(153),"message_id"(153))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "member_capability_overrides" (
  "user_id" varchar(191) not null,
  "capability" longtext not null,
  "scope_kind" varchar(191) not null,
  "scope_id" varchar(191) not null,
  "effect" longtext not null,
  "created_at" longtext not null,
  "created_by" longtext not null,
  "updated_at" longtext not null default (''),
  "revoked" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  check ("scope_kind" in ('global','space')),
  check ("effect" in ('allow','deny')),
  key "remote_grant_candidates" ("capability"(191),"user_id"),
  unique key "sqlite_autoindex_member_capability_overrides_1" ("user_id",(unhex(sha2("capability",256))),"scope_kind","scope_id"),
  key "sqlite_autoindex_member_capability_overrides_1_prefix" ("user_id","capability"(191),"scope_kind","scope_id"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "memories" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "kind" longtext not null,
  "subject" longtext not null default (''),
  "content" longtext not null,
  "status" longtext not null default ('active'),
  "valid_from" longtext,
  "valid_to" longtext,
  "superseded_by" longtext,
  "supersedes" longtext,
  "source_refs" longtext not null default ('[]'),
  "created_by" longtext not null default ('agent'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "user_id" longtext,
  "agent_profile" longtext,
  "model" longtext,
  "effort" longtext,
  "run_id" longtext,
  "reviewed_at" longtext,
  "review_verdict" longtext,
  "review_note" longtext,
  "reviewed_by" longtext,
  "agent" longtext,
  "tags" longtext not null default ('[]'),
  "embedding" longblob,
  "folder" longtext not null default (''),
  "asks" longtext not null default ('[]'),
  "visibility" longtext not null default ('space'),
  "visibility_by" longtext,
  "visibility_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "memories_visibility" ("visibility"(191),"space_id"(191)),
  key "memories_run" ("run_id"(191)),
  key "memories_without_asks" ("space_id"(191),"valid_from"(191),"valid_to"(191)),
  key "memories_embedded" ("status"(191),"space_id"(191)),
  key "memories_unembedded" ("space_id"(191)),
  key "memories_folder" ("space_id"(191),"folder"(191)),
  key "memories_review" ("reviewed_at"(191),"status"(191)),
  key "memories_space" ("space_id"(191),"status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "memory_folders" (
  "space_id" varchar(191) not null,
  "path" longtext not null,
  "description" longtext not null default (''),
  "created_by" longtext not null default ('agent'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_memory_folders_1" ("space_id",(unhex(sha2("path",256)))),
  key "sqlite_autoindex_memory_folders_1_prefix" ("space_id","path"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "memory_recalls" (
  "id" bigint not null auto_increment,
  "memory_id" longtext not null,
  "run_id" longtext,
  "agent_profile" longtext,
  "agent_spec" longtext,
  "used" bigint not null default (0),
  "at" longtext not null,
  "via" longtext not null default ('recall'),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "purpose" longtext not null default ('answer'),
  "helped" bigint not null default (0),
  primary key ("id"),
  key "memory_recalls_run" ("run_id"(191)),
  unique key "memory_recalls_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "memory_recalls_mem" ("memory_id"(191),"at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "memory_rejections" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "tool" longtext not null,
  "kind" longtext not null,
  "content" longtext not null,
  "codes" longtext not null default ('[]'),
  "run_id" longtext,
  "agent_profile" longtext,
  "model" longtext,
  "effort" longtext,
  "shadow" bigint not null default (0),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "memory_rejections_at" ("at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "memory_rowids" (
  "rowid" bigint not null auto_increment,
  "memory_id" varchar(191) not null,
  primary key ("rowid"),
  unique key "sqlite_autoindex_memory_rowids_1" ("memory_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "messages" (
  "id" varchar(191) not null,
  "conversation_id" varchar(191) not null,
  "role" longtext not null,
  "text" longtext not null,
  "run_id" longtext,
  "meta" longtext not null default ('{}'),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "situation_owner_messages" ("created_at"(191),"id"),
  key "messages_conv" ("conversation_id","created_at"(191)),
  primary key ("id"),
  foreign key ("conversation_id") references "conversations" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "metrics" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "description" longtext not null default (''),
  "unit" longtext not null default (''),
  "source" longtext not null default (''),
  "query" longtext not null default (''),
  "item_id" longtext,
  "context_id" longtext,
  "space_id" longtext not null default ('personal'),
  "schedule" longtext not null default ('none'),
  "settings" longtext not null default ('{}'),
  "status" longtext not null default ('active'),
  "last_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "why" longtext not null default (''),
  "plan_ref" longtext,
  "defined_by" longtext not null default ('agent'),
  "defined_run" longtext,
  "confirmed_at" longtext,
  "dropped_at" longtext,
  "owner_note" longtext,
  "view" longtext,
  "rowid" bigint not null auto_increment unique,
  key "pending_metrics" ("created_at"(191) desc),
  key "metrics_item" ("item_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "metric_points" (
  "metric_id" varchar(191) not null,
  "at" varchar(191) not null,
  "value" double not null,
  "dims" longtext not null default ('{}'),
  "note" longtext,
  "run_id" longtext,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "metric_points_series_at" ("metric_id","dims"(191),"at"),
  unique key "sqlite_autoindex_metric_points_1" ("metric_id","at",(unhex(sha2("dims",256)))),
  key "sqlite_autoindex_metric_points_1_prefix" ("metric_id","at","dims"(191)),
  foreign key ("metric_id") references "metrics" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "mock_proposals" (
  "id" varchar(191) not null,
  "set_id" longtext not null,
  "space_id" varchar(191) not null,
  "base_revision" bigint not null,
  "changes" longtext not null,
  "guards" longtext not null,
  "result" longtext not null,
  "status" longtext not null default ('pending'),
  "run_id" longtext,
  "conversation_id" longtext,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "mock_proposals_conversation" ("conversation_id"(191),"status"(191),"id"),
  key "mock_proposals_set" ("set_id"(191),"status"(191),"id"),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "mock_sets" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "name" longtext not null,
  "sites" longtext not null,
  "repo" longtext,
  "content" longtext not null,
  "scenes" longtext not null,
  "revision" bigint not null,
  "status" longtext not null default ('active'),
  "conversation_id" longtext,
  "updated_by" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "mock_sets_space" ("space_id","status"(191),"id"),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "mock_set_revisions" (
  "set_id" varchar(191) not null,
  "revision" bigint not null,
  "snapshot" longtext not null,
  "note" longtext not null,
  "updated_by" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("set_id","revision"),
  foreign key ("set_id") references "mock_sets" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "mock_set_sites" (
  "set_id" varchar(191) not null,
  "host_pattern" longtext not null,
  "path_prefix" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "mock_sites_host" ("host_pattern"(191),"set_id","path_prefix"(191)),
  unique key "sqlite_autoindex_mock_set_sites_1" ("set_id",(unhex(sha2("host_pattern",256))),(unhex(sha2("path_prefix",256)))),
  key "sqlite_autoindex_mock_set_sites_1_prefix" ("set_id","host_pattern"(191),"path_prefix"(191)),
  foreign key ("set_id") references "mock_sets" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "model_sends" (
  "day" varchar(191) not null,
  "site" longtext not null,
  "task" longtext not null,
  "lane" longtext not null default (''),
  "provider" longtext not null,
  "model" longtext not null,
  "outcome" varchar(191) not null,
  "sends" bigint not null,
  "tokens_in" bigint not null,
  "tokens_out" bigint not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_model_sends_1" ("day",(unhex(sha2("site",256))),(unhex(sha2("task",256))),(unhex(sha2("lane",256))),(unhex(sha2("provider",256))),(unhex(sha2("model",256))),"outcome"),
  key "sqlite_autoindex_model_sends_1_prefix" ("day"(109),"site"(109),"task"(109),"lane"(109),"provider"(109),"model"(109),"outcome"(109))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "notifications" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "title" longtext not null,
  "body" longtext not null default (''),
  "link" longtext,
  "read_at" longtext,
  "user_id" longtext not null default ('owner'),
  "context" longtext not null default ('{}'),
  "outcome" longtext,
  "outcome_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "notifications_pushed_at" ("user_id"(191),(cast(json_unquote(nullif(json_extract(nullif("context",''),'$.pushed.channel'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),(cast(json_unquote(nullif(json_extract(nullif("context",''),'$.pushed.at'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin) desc),
  key "notifications_lark_message" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.larkMessageId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "notifications_pushed_message" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.pushed.messageId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin)),
  key "notifications_run" ((cast(json_unquote(nullif(json_extract(nullif("context",''),'$.runId'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"at"(191)),
  key "notifications_user_at" ("user_id"(191),"at"(191)),
  key "notifications_outcome_pending" ("at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "operation_facts" (
  "plugin" longtext not null,
  "op" varchar(191) not null,
  "effect" longtext,
  "label" longtext,
  "why" longtext,
  "source" longtext,
  "by" longtext,
  "ask_id" longtext,
  "run_id" longtext,
  "seen" bigint not null default (0),
  "last_seen_at" longtext,
  "hits" bigint not null default (0),
  "last_hit_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("effect" in ('read','write')),
  unique key "sqlite_autoindex_operation_facts_1" ((unhex(sha2("plugin",256))),"op"),
  key "sqlite_autoindex_operation_facts_1_prefix" ("plugin"(191),"op")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "outlet_deliveries" (
  "seq" bigint not null auto_increment,
  "outlet" longtext not null,
  "object_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "op" varchar(191) not null,
  "dedup" longtext not null,
  "urgency" longtext not null,
  "state" longtext not null default ('pending'),
  "due" bigint not null,
  "attempts" bigint not null default (0),
  "updated" longtext,
  "error" longtext,
  "ref" longtext,
  "identities" longtext,
  primary key ("seq"),
  key "outlet_object" ("object_id","op"),
  unique key "outlet_ask_ref" ((case when "op"='ask' then unhex(sha2("outlet",256)) end),(case when "op"='ask' then unhex(sha2("ref",256)) end),(case when "op"='ask' then "user_id" end)),
  key "outlet_ask_ref_prefix" ("outlet"(191),"ref"(191),"user_id"),
  key "outlet_dedup" ("outlet"(191),"dedup"(191),"seq"),
  key "outlet_history" ("user_id","outlet"(191),"updated"(191) desc),
  key "outlet_due" ("state"(191),"due"),
  unique key "sqlite_autoindex_outlet_deliveries_1" ((unhex(sha2("outlet",256))),"object_id","op"),
  key "sqlite_autoindex_outlet_deliveries_1_prefix" ("outlet"(191),"object_id","op")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "output_checks" (
  "id" varchar(191) not null,
  "run_id" longtext not null,
  "at" longtext not null,
  "output" longtext not null,
  "target" longtext not null,
  "template" longtext not null,
  "audience" longtext,
  "mode" longtext not null,
  "text" longtext not null,
  "problems" longtext not null,
  "answers" longtext not null,
  "revised" longtext,
  "revised_problems" longtext,
  "outcome" longtext not null,
  "ms" bigint not null,
  "preferred" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("mode" in ('note','revise')),
  check ("outcome" in ('passed','noted','returned','revised','original','dropped','held','lost')),
  check ("preferred" in ('original','revised')),
  key "output_checks_at" ("at"(191)),
  key "output_checks_run" ("run_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "owner_choices" (
  "user_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "target" longtext not null,
  "version" longtext,
  "choice" longtext not null,
  "into_ref" longtext,
  "reason" longtext,
  "until" longtext,
  "via" longtext,
  "at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("choice" in ('keep','drop','later','merged')),
  key "owner_choices_recent" ("user_id","at"(191) desc),
  unique key "sqlite_autoindex_owner_choices_1" ("user_id","kind",(unhex(sha2("target",256)))),
  key "sqlite_autoindex_owner_choices_1_prefix" ("user_id","kind","target"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_aliases" (
  "space_id" varchar(191) not null,
  "alias" longtext not null,
  "slug" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "page_aliases_slug" ("space_id","slug"(191)),
  unique key "sqlite_autoindex_page_aliases_1" ("space_id",(unhex(sha2("alias",256)))),
  key "sqlite_autoindex_page_aliases_1_prefix" ("space_id","alias"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_cites" (
  "page_id" longtext not null,
  "source_id" longtext not null,
  "line_start" bigint,
  "line_end" bigint,
  "hash" longtext,
  "entry_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "page_cites_page" ("page_id"(191)),
  key "page_cites_source" ("source_id"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_corrections" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "slug" longtext not null,
  "wrong" longtext not null,
  "right" longtext not null,
  "by" longtext not null,
  "at" longtext not null,
  "pipeline" longtext,
  "status" longtext not null default ('open'),
  "sweep_run_id" longtext,
  "checked" bigint not null default (0),
  "fixed" bigint not null default (0),
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("status" in ('open','swept')),
  key "page_corrections_space" ("space_id"(191),"at"(191) desc),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_helps" (
  "space_id" varchar(191) not null,
  "slug" longtext not null,
  "day" varchar(191) not null,
  "n" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_page_helps_1" ("space_id",(unhex(sha2("slug",256))),"day"),
  key "sqlite_autoindex_page_helps_1_prefix" ("space_id","slug"(191),"day")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_links" (
  "from_id" varchar(191) not null,
  "to_id" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  key "page_links_to" ("to_id"),
  primary key ("from_id","to_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_reads" (
  "space_id" varchar(191) not null,
  "slug" longtext not null,
  "day" varchar(191) not null,
  "n" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_page_reads_1" ("space_id",(unhex(sha2("slug",256))),"day"),
  key "sqlite_autoindex_page_reads_1_prefix" ("space_id","slug"(191),"day")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_rowids" (
  "rowid" bigint not null auto_increment,
  "page_id" varchar(191) not null,
  primary key ("rowid"),
  unique key "sqlite_autoindex_page_rowids_1" ("page_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_vectors" (
  "page_id" varchar(191) not null,
  "space_id" longtext not null,
  "hash" longtext not null,
  "sections" longtext not null,
  "embedding" longblob not null,
  "rowid" bigint not null auto_increment unique,
  key "page_vectors_space" ("space_id"(191)),
  primary key ("page_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "page_writes" (
  "id" bigint not null auto_increment,
  "space_id" longtext not null,
  "slug" longtext not null,
  "at" longtext not null,
  "actor" longtext not null,
  "run_id" longtext,
  "origin" longtext,
  primary key ("id"),
  key "page_writes_space_at" ("space_id"(191),"at"(191)),
  key "page_writes_latest" ("space_id"(191),"slug"(191),"id" desc),
  key "page_writes_page" ("space_id"(191),"slug"(191),"at"(191)),
  key "page_writes_at" ("at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pages" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "slug" longtext not null,
  "title" longtext not null,
  "summary" longtext not null default (''),
  "kind" longtext not null default ('page'),
  "body" longtext not null,
  "hash" longtext not null,
  "updated_at" longtext not null,
  "created_at" longtext,
  "asks" longtext not null default ('[]'),
  "visibility" longtext not null default ('space'),
  "visibility_by" longtext,
  "rowid" bigint not null auto_increment unique,
  key "pages_space_slug" ("space_id"(191),"slug"(191)),
  key "pages_hash" ("id","hash"(191)),
  key "pages_visibility" ("visibility"(191),"space_id"(191)),
  key "pages_without_asks" ("space_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pair_checks" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "run_id" longtext not null,
  "check_run_id" varchar(191) not null,
  "conversation_id" longtext not null,
  "item" bigint not null,
  "result" longtext not null,
  "gap" longtext not null,
  "basis" longtext not null,
  "severity" longtext,
  "state" longtext not null,
  "delivered_at" longtext,
  "changed" bigint,
  "rowid" bigint not null auto_increment unique,
  check ("item" between 1 and 5),
  check ("result" in ('yes','no','na')),
  check ("severity" in ('must','minor')),
  check ("state" in ('delivered','late','dropped','passed')),
  check ("changed" in (0,1)),
  key "pair_checks_check" ("check_run_id"),
  key "pair_checks_at" ("at"(191)),
  key "pair_checks_run" ("run_id"(191),"item"),
  unique key "sqlite_autoindex_pair_checks_2" ("check_run_id","item"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pair_doubles" (
  "run_id" varchar(191) not null,
  "at" longtext not null,
  "conversation_id" longtext not null,
  "second_run_id" longtext,
  "second_ai" longtext,
  "merge_run_id" longtext,
  "result" longtext not null,
  "reason" longtext,
  "detail" longtext,
  "agreed" bigint,
  "one_sided" bigint,
  "conflicts" bigint,
  "resolved" bigint,
  "unresolved" bigint,
  "wait_ms" bigint,
  "rowid" bigint not null auto_increment unique,
  check ("result" in ('running','merged','first','cancelled')),
  key "pair_doubles_merge" ("merge_run_id"(191)),
  key "pair_doubles_second" ("second_run_id"(191)),
  key "pair_doubles_at" ("at"(191)),
  primary key ("run_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pair_looks" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "run_id" varchar(191) not null,
  "look_no" bigint not null,
  "watch_run_id" varchar(191),
  "conversation_id" longtext not null,
  "elapsed_ms" bigint not null,
  "tool_calls" bigint not null,
  "signals" longtext not null,
  "verdict" longtext,
  "text" longtext not null default (''),
  "suggestion" longtext not null default (''),
  "basis" longtext not null default (''),
  "options" longtext not null default ('[]'),
  "state" longtext not null default ('recorded'),
  "delivered_at" longtext,
  "ask_id" longtext,
  "owner_choice" longtext,
  "skip_reason" longtext,
  "skip_detail" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("verdict" in ('ok','nudge','ask-owner')),
  check ("state" in ('recorded','queued','delivered')),
  check ("owner_choice" in ('continue','suggestion','stop')),
  key "pair_looks_watch" ("watch_run_id"),
  key "pair_looks_at" ("at"(191)),
  unique key "sqlite_autoindex_pair_looks_3" ("run_id","look_no"),
  unique key "sqlite_autoindex_pair_looks_2" ("watch_run_id"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pair_notes" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "run_id" varchar(191) not null,
  "scout_run_id" longtext not null,
  "conversation_id" longtext not null,
  "ref" longtext not null,
  "why" longtext not null,
  "state" longtext not null,
  "delivered_at" longtext,
  "opened" bigint not null default (0),
  "cited" bigint not null default (0),
  "changed" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('delivered','late','seen','dropped')),
  key "pair_notes_conversation" ("conversation_id"(191),"at"(191)),
  key "pair_notes_scout" ("scout_run_id"(191)),
  key "pair_notes_at" ("at"(191)),
  unique key "sqlite_autoindex_pair_notes_2" ("run_id",(unhex(sha2("ref",256)))),
  key "sqlite_autoindex_pair_notes_2_prefix" ("run_id","ref"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "peer_aliases" (
  "peer" longtext not null,
  "entity" varchar(191) not null,
  "remote_id" varchar(191) not null,
  "local_id" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_peer_aliases_1" ((unhex(sha2("peer",256))),"entity","remote_id"),
  key "sqlite_autoindex_peer_aliases_1_prefix" ("peer"(191),"entity","remote_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "peer_grants" (
  "user_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "name" longtext not null,
  "daily" bigint,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_peer_grants_1" ("user_id","kind",(unhex(sha2("name",256)))),
  key "sqlite_autoindex_peer_grants_1_prefix" ("user_id","kind","name"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "peer_shares" (
  "user_id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "mode" longtext not null default ('query'),
  "kinds" longtext not null default ('["wiki","memory","doc"]'),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("user_id","space_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "peer_subscriptions" (
  "id" varchar(191) not null,
  "peer" longtext not null,
  "remote_space" longtext not null,
  "remote_name" longtext not null default (''),
  "local_space" longtext not null,
  "mode" longtext not null default ('query'),
  "last_seq" bigint not null default (0),
  "created_at" longtext not null,
  "synced_at" longtext,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_peer_subscriptions_2" ((unhex(sha2("peer",256))),(unhex(sha2("remote_space",256)))),
  key "sqlite_autoindex_peer_subscriptions_2_prefix" ("peer"(191),"remote_space"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "platform_watches" (
  "id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "provider" longtext not null,
  "kind" varchar(191) not null,
  "target" longtext not null,
  "title" longtext not null default (''),
  "space_id" longtext not null,
  "cursor" longtext,
  "last_run_at" longtext,
  "last_error" longtext,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_platform_watches_2" ("user_id",(unhex(sha2("provider",256))),"kind",(unhex(sha2("target",256)))),
  key "sqlite_autoindex_platform_watches_2_prefix" ("user_id","provider"(191),"kind","target"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_blocks" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "kind" longtext not null,
  "conversation_id" longtext not null,
  "run_id" longtext,
  "user_id" longtext not null default ('owner'),
  "data" longtext not null,
  "status" longtext not null default ('open'),
  "answers" longtext,
  "result" longtext,
  "created_at" longtext not null,
  "submitted_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "plugin_blocks_conversation" ("conversation_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_events" (
  "seq" bigint not null auto_increment,
  "id" varchar(191) not null,
  "at" longtext not null,
  "user_id" longtext not null,
  "body" longtext not null,
  primary key ("seq"),
  key "plugin_events_at" ("at"(191)),
  unique key "sqlite_autoindex_plugin_events_1" ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_deliveries" (
  "subscriber" longtext not null,
  "seq" bigint not null,
  "entity" longtext not null,
  "state" longtext not null default ('pending'),
  "attempts" bigint not null default (0),
  "due" bigint not null default (0),
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  key "plugin_deliveries_order" ("subscriber"(191),"entity"(191),"seq"),
  key "plugin_deliveries_due" ("subscriber"(191),"state"(191),"due","seq"),
  key "plugin_deliveries_seq" ("seq"),
  unique key "sqlite_autoindex_plugin_deliveries_1" ((unhex(sha2("subscriber",256))),"seq"),
  key "sqlite_autoindex_plugin_deliveries_1_prefix" ("subscriber"(191),"seq"),
  foreign key ("seq") references "plugin_events" ("seq") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_hook_deliveries" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "name" longtext not null,
  "key" longtext,
  "key_until" bigint,
  "received_at" bigint not null,
  "status" longtext not null,
  "due_at" bigint,
  "attempts" bigint not null default (0),
  "duration_ms" bigint,
  "error" longtext,
  "duplicate_of" longtext,
  "duplicates" bigint not null default (0),
  "last_duplicate_at" bigint,
  "format" longtext not null,
  "envelope" longtext,
  "body" longtext,
  "body_hash" longtext,
  "rowid" bigint not null auto_increment unique,
  key "plugin_hook_received" ("received_at"),
  key "plugin_hook_recent" ("plugin"(191),"name"(191),"received_at" desc),
  key "plugin_hook_pending" ("status"(191)),
  key "plugin_hook_due" ("due_at"),
  key "plugin_hook_key" ("plugin"(191),"name"(191),"key"(191),"key_until"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_records" (
  "id" varchar(191) not null,
  "plugin" longtext not null,
  "user_id" varchar(191) not null default ('owner'),
  "space_id" longtext not null,
  "collection" longtext not null,
  "key" longtext not null,
  "data" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "plugin_records_recent" ("plugin"(191),"user_id","collection"(191),"created_at"(191)),
  unique key "plugin_records_key" ((unhex(sha2("plugin",256))),"user_id",(unhex(sha2("collection",256))),(unhex(sha2("key",256)))),
  key "plugin_records_key_prefix" ("plugin"(191),"user_id","collection"(191),"key"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "plugin_subscriptions" (
  "plugin" longtext not null,
  "subscriber" longtext not null,
  "type" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  key "plugin_subscriptions_type" ("type"),
  unique key "sqlite_autoindex_plugin_subscriptions_1" ((unhex(sha2("plugin",256))),(unhex(sha2("subscriber",256))),"type"),
  key "sqlite_autoindex_plugin_subscriptions_1_prefix" ("plugin"(191),"subscriber"(191),"type")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "preview_keys" (
  "id" varchar(191) not null,
  "preview_id" longtext not null,
  "key_hash" longtext not null,
  "label" longtext not null default (''),
  "created_by" longtext not null,
  "created_at" longtext not null,
  "expires_at" longtext not null,
  "revoked_at" longtext,
  "revoked_by" longtext,
  "rowid" bigint not null auto_increment unique,
  key "preview_keys_preview" ("preview_id"(191)),
  unique key "sqlite_autoindex_preview_keys_2" ((unhex(sha2("key_hash",256)))),
  key "sqlite_autoindex_preview_keys_2_prefix" ("key_hash"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "preview_records" (
  "id" varchar(191) not null,
  "run_id" longtext not null,
  "space_id" longtext not null,
  "name" longtext not null,
  "base" longtext not null default (''),
  "started_at" longtext not null,
  "ended_at" longtext,
  "end_kind" longtext,
  "direct_port" bigint,
  "rowid" bigint not null auto_increment unique,
  key "preview_records_direct" ("direct_port"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "profile_facts" (
  "id" varchar(191) not null,
  "subject" longtext not null,
  "aspect" longtext not null,
  "topic" longtext,
  "text" longtext not null,
  "refs" longtext not null default ('[]'),
  "run_id" longtext,
  "by" longtext not null,
  "reason" longtext,
  "retracted" bigint not null default (0),
  "revises" longtext,
  "superseded_at" longtext,
  "superseded_by" longtext,
  "stale_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "item_id" longtext,
  "kind_code" longtext,
  "rowid" bigint not null auto_increment unique,
  key "profile_facts_item" ("item_id"(191)),
  key "profile_facts_revises" ("revises"(191)),
  key "profile_facts_subject" ("subject"(191),"aspect"(191),"updated_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "profile_proposals" (
  "id" varchar(191) not null,
  "target" longtext not null,
  "kind" longtext not null,
  "title" longtext not null,
  "body" longtext not null,
  "reason" longtext not null default (''),
  "status" longtext not null default ('pending'),
  "run_id" longtext,
  "created_at" longtext not null,
  "resolved_at" longtext,
  "resolved_by" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "expiry_notice_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "pending_profiles" ("created_at"(191) desc),
  unique key "profile_proposals_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "profile_proposals_target" ("target"(191),"status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "proposals" (
  "id" varchar(191) not null,
  "kind" varchar(191) not null,
  "from_scope" longtext not null,
  "to_scope" longtext,
  "title" longtext not null,
  "change" longtext not null,
  "origin" longtext not null,
  "evidence" longtext not null,
  "state" longtext not null,
  "version" longtext not null,
  "decision" longtext,
  "decided_by" longtext,
  "decided_at" longtext,
  "expires_at" longtext,
  "undo_until" longtext,
  "result_refs" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('draft','pending','processing','applied','rejected','expired','withdrawn')),
  check ("state" = 'draft' or "to_scope" is not null),
  key "proposals_kind_time" ("kind","created_at"(191)),
  key "proposals_state_time" ("state"(191),"created_at"(191)),
  primary key ("kind","id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pull_aliases" (
  "table_name" varchar(191) not null,
  "remote_key" longtext not null,
  "local_key" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_pull_aliases_1" ("table_name",(unhex(sha2("remote_key",256)))),
  key "sqlite_autoindex_pull_aliases_1_prefix" ("table_name","remote_key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "pulled_repositories" (
  "space_id" varchar(191) not null,
  "checkout" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_pulled_repositories_1" ("space_id",(unhex(sha2("checkout",256)))),
  key "sqlite_autoindex_pulled_repositories_1_prefix" ("space_id","checkout"(191)),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "quality_audits" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "pipeline" longtext not null,
  "space_id" longtext not null,
  "target" longtext not null,
  "written_at" longtext not null,
  "writer_run" longtext,
  "writer_ai" longtext,
  "checker_ai" longtext,
  "audit_run" longtext,
  "verdict" longtext not null,
  "wrong" bigint not null default (0),
  "style" bigint not null default (0),
  "findings" longtext not null default ('[]'),
  "why" longtext not null default (''),
  "fix_run" longtext,
  "category" longtext not null default ('page'),
  "level" longtext,
  "suggested_level" longtext,
  "review_reason" longtext,
  "resolved_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "quality_audits_level_review" ("space_id"(191),"target"(191)),
  key "quality_audits_decision" ("space_id"(191),"target"(191),"written_at"(191)),
  key "quality_audits_target" ("space_id"(191),"target"(191),"at"(191)),
  key "quality_audits_pipeline" ("pipeline"(191),"at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "remote_grants" (
  "id" varchar(191) not null,
  "session_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "mode" longtext not null,
  "expires_at" longtext not null,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "revoked_at" longtext,
  "ended" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("mode" in ('view','operate')),
  key "remote_grants_recent" ("user_id","revoked_at"(191)),
  unique key "remote_grants_member" ((case when "revoked_at" is null then "session_id" end),(case when "revoked_at" is null then "user_id" end)),
  primary key ("id"),
  foreign key ("user_id") references "users" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "remote_recordings" (
  "id" varchar(191) not null,
  "kind" longtext not null,
  "goal" longtext not null default (''),
  "target" longtext not null default (''),
  "status" longtext not null,
  "dir" longtext not null,
  "summary" longtext not null default ('{}'),
  "replay" longtext,
  "conversation_id" longtext,
  "skill" longtext,
  "user_id" longtext not null default ('owner'),
  "created_at" longtext not null,
  "finished_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "remote_recordings_target" ("target"(191),"skill"(191),"created_at"(191),"user_id"(191)),
  key "remote_recordings_user" ("user_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "replay_effects" (
  "id" varchar(191) not null,
  "replay_id" longtext not null,
  "target_kind" longtext not null,
  "target_id" longtext,
  "effect" longtext not null,
  "note" longtext not null default (''),
  "status" longtext not null default ('pending'),
  "at" longtext not null,
  "resolved_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "replay_effects_target" ("target_kind"(191),"target_id"(191),"effect"(191)),
  key "replay_effects_replay" ("replay_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "replays" (
  "id" varchar(191) not null,
  "task_run_id" longtext,
  "signal" longtext not null,
  "task_type" longtext,
  "axis" longtext not null,
  "variant" longtext not null default ('{}'),
  "as_of" longtext not null,
  "base_run_id" longtext not null,
  "baseline_run_id" longtext,
  "arm_run_id" longtext,
  "touched" longtext not null default ('{}'),
  "checks" longtext not null default ('{}'),
  "verdict" longtext,
  "judge" longtext not null default ('{}'),
  "cost" longtext not null default ('{}'),
  "status" longtext not null default ('running'),
  "at" longtext not null,
  "finished_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "replays_at" ("at"(191)),
  key "replays_base" ("base_run_id"(191),"axis"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "reply_outcomes" (
  "run_id" varchar(191) not null,
  "at" longtext not null,
  "channel" longtext not null default ('conversation'),
  "chat_id" longtext,
  "conversation_id" longtext,
  "message_id" longtext,
  "label" longtext,
  "confidence" double,
  "by" longtext,
  "evidence" longtext not null default ('[]'),
  "labelled_at" longtext,
  "revised_label" longtext,
  "revised_by" longtext,
  "revised_why" longtext,
  "revised_at" longtext,
  "due_at" longtext not null,
  "checked" longtext,
  "checked_label" longtext,
  "checked_by" longtext,
  "checked_why" longtext,
  "checked_pick" longtext,
  "checked_at" longtext,
  "task_id" longtext,
  "missing" longtext,
  "swept_at" longtext,
  "sweep_tries" bigint not null default (0),
  "swept_by" longtext,
  "rowid" bigint not null auto_increment unique,
  key "reply_outcomes_unswept" ("at"(191)),
  key "reply_outcomes_task" ("task_id"(191)),
  key "reply_outcomes_chat" ("chat_id"(191),"at"(191)),
  key "reply_outcomes_at" ("at"(191)),
  key "reply_outcomes_due" ("due_at"(191)),
  primary key ("run_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "reply_samples" (
  "id" varchar(191) not null,
  "handle_run" longtext,
  "channel" longtext not null,
  "chat_id" longtext not null,
  "chat_kind" longtext not null,
  "chat_name" longtext not null default (''),
  "topic_id" longtext,
  "asker_id" longtext,
  "asker_name" longtext not null default (''),
  "ask" longtext not null,
  "what" longtext not null default (''),
  "message_ids" longtext not null default ('[]'),
  "last_ms" bigint not null,
  "draft" longtext,
  "decision" longtext,
  "final" longtext,
  "reason" longtext,
  "decided_at" longtext,
  "owner_reply" longtext,
  "owner_reply_at" longtext,
  "settled_at" longtext,
  "created_at" longtext not null,
  "context_id" longtext,
  "source" longtext not null default ('mention'),
  "scene" longtext,
  "verdict" longtext,
  "note" longtext,
  "checked" longtext,
  "reply_id" longtext,
  "user_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "reply_samples_context" ("context_id"(191),"created_at"(191)),
  key "reply_samples_handle" ("handle_run"(191)),
  key "reply_samples_open" ("created_at"(191)),
  key "reply_samples_chat" ("chat_id"(191),"created_at"(191)),
  key "reply_samples_asker" ("asker_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "reply_tasks" (
  "id" varchar(191) not null,
  "place" longtext not null,
  "chat_id" longtext,
  "conversation_id" longtext,
  "asker" longtext,
  "asker_name" longtext not null default (''),
  "asker_kind" longtext not null default (''),
  "first_at" longtext not null,
  "last_at" longtext not null,
  "title" longtext not null default (''),
  "type_id" longtext,
  "topics" longtext not null default ('[]'),
  "outcome" longtext not null default ('unclear'),
  "note" longtext not null default (''),
  "rounds" bigint not null default (0),
  "supplements" bigint not null default (0),
  "corrections" bigint not null default (0),
  "by" longtext,
  "run_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "nominated_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "reply_tasks_run" ("run_id"(191)),
  key "reply_tasks_type" ("type_id"(191),"first_at"(191)),
  key "reply_tasks_first" ("first_at"(191)),
  key "reply_tasks_place" ("place"(191),"last_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "repo_lessons" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "text" longtext not null,
  "pattern" longtext,
  "paths" longtext,
  "state" longtext not null,
  "evidence" longtext not null default ('[]'),
  "hits" bigint not null default (0),
  "last_hit_at" longtext,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "announced" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('proposed','on','off')),
  key "repo_lessons_space_state" ("space_id","state"(191),"hits" desc,"created_at"(191) desc),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_links" (
  "id" varchar(191) not null,
  "from_id" varchar(191) not null,
  "to_id" varchar(191) not null,
  "kind" longtext not null default ('relates'),
  "note" longtext not null default (''),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "req_links_to" ("to_id"),
  unique key "sqlite_autoindex_req_links_2" ("from_id","to_id"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_nodes" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "parent_id" longtext,
  "kind" longtext not null,
  "seq" bigint not null default (0),
  "title" longtext not null,
  "body" longtext not null default (''),
  "acceptance" longtext not null default (''),
  "refs" longtext not null default ('[]'),
  "tests" longtext not null default ('[]'),
  "confirmed" bigint not null default (0),
  "status" longtext not null default ('active'),
  "version" bigint not null default (1),
  "created_by" longtext not null default ('agent'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "req_nodes_tree" ("space_id"(191),"parent_id"(191),"seq"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_rowids" (
  "rowid" bigint not null auto_increment,
  "node_id" varchar(191) not null,
  primary key ("rowid"),
  unique key "sqlite_autoindex_req_rowids_1" ("node_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_status" (
  "id" varchar(191) not null,
  "node_id" varchar(191) not null,
  "run_id" varchar(191) not null,
  "round" bigint not null default (1),
  "status" longtext not null,
  "locations" longtext not null default ('[]'),
  "note" longtext not null default (''),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "req_status_node" ("node_id","at"(191)),
  unique key "sqlite_autoindex_req_status_2" ("node_id","run_id","round"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_tests" (
  "id" varchar(191) not null,
  "node_id" longtext,
  "space_id" longtext,
  "run_id" longtext not null,
  "work_id" longtext,
  "round" bigint not null default (1),
  "name" longtext not null,
  "file" longtext not null default (''),
  "status" longtext not null,
  "mode" longtext not null default (''),
  "note" longtext not null default (''),
  "commit_sha" longtext not null default (''),
  "artifacts" longtext not null default ('[]'),
  "pruned" bigint not null default (0),
  "created_by" longtext not null default (''),
  "at" longtext not null,
  "owner_verdict" longtext,
  "owner_note" longtext,
  "owner_at" longtext,
  "item_id" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("owner_verdict" in ('ok','wrong')),
  key "req_tests_work" ("work_id"(191)),
  key "req_tests_run" ("run_id"(191)),
  key "req_tests_node" ("node_id"(191),"at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "req_versions" (
  "id" varchar(191) not null,
  "node_id" longtext not null,
  "version" bigint not null,
  "change" longtext not null,
  "title" longtext not null,
  "body" longtext not null default (''),
  "acceptance" longtext not null default (''),
  "refs" longtext not null default ('[]'),
  "tests" longtext not null default ('[]'),
  "parent_id" longtext,
  "reason" longtext not null default (''),
  "source_refs" longtext not null default ('[]'),
  "by" longtext not null default ('agent'),
  "run_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "req_versions_node" ("node_id"(191),"version"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "reviews" (
  "id" varchar(191) not null,
  "code_run_id" varchar(191) not null,
  "round" bigint not null default (1),
  "check_name" longtext not null,
  "tier" longtext,
  "profile_id" longtext,
  "model" longtext,
  "effort" longtext,
  "verdict" longtext not null,
  "summary" longtext not null default (''),
  "status" longtext not null default ('done'),
  "created_at" longtext not null,
  "change_points" longtext,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "independence" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "reviews_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "reviews_run" ("code_run_id","round"),
  primary key ("id"),
  foreign key ("code_run_id") references "runs" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "review_findings" (
  "id" bigint not null auto_increment,
  "review_id" varchar(191) not null,
  "severity" longtext not null,
  "file_path" longtext,
  "line" bigint,
  "title" longtext not null,
  "detail" longtext not null default (''),
  "suggestion" longtext not null default (''),
  "evidence" longtext not null default ('[]'),
  "confidence" longtext not null default ('medium'),
  "state" longtext not null default ('open'),
  "merged_into" bigint,
  "triage_note" longtext not null default (''),
  "decision" longtext,
  "decision_note" longtext not null default (''),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "owner_suggestion" longtext,
  "fixed_by" longtext,
  "revised" longtext,
  "task_id" bigint,
  "design_decision" longtext,
  "resolution" longtext,
  "resolution_note" longtext,
  "checked_run" longtext,
  "resolved_run" longtext,
  "external" longtext,
  "reviewed_head" longtext,
  "start_line" bigint,
  "diff_side" longtext,
  primary key ("id"),
  key "review_thread_object" ((cast(json_unquote(nullif(json_extract(nullif("external",''),'$.object'),cast('null' as json))) collate utf8mb4_0900_bin as char(191) character set utf8mb4) collate utf8mb4_0900_bin),(cast(coalesce(json_unquote(nullif(json_extract(nullif("external",''),'$.checkedAt'),cast('null' as json))) collate utf8mb4_0900_bin,'') as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"id"),
  key "review_thread_due" ((cast(coalesce(json_unquote(nullif(json_extract(nullif("external",''),'$.checkedAt'),cast('null' as json))) collate utf8mb4_0900_bin,'') as char(191) character set utf8mb4) collate utf8mb4_0900_bin),"id"),
  key "review_findings_checked_run" ("checked_run"(191)),
  unique key "review_findings_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "review_findings_review" ("review_id"),
  foreign key ("review_id") references "reviews" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "roles" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "scope" longtext not null,
  "description" longtext not null default (''),
  "permissions" longtext not null default ('[]'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "rule_firings" (
  "id" bigint not null auto_increment,
  "rule_id" longtext not null,
  "event_key" longtext not null,
  "at" longtext not null,
  "summary" longtext not null default (''),
  "judged_by" longtext not null,
  "reason" longtext not null default (''),
  "results" longtext not null default ('[]'),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  primary key ("id"),
  key "rule_firings_event" ("event_key"(191)),
  unique key "rule_firings_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "rule_firings_rule" ("rule_id"(191),"at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "rule_handled" (
  "rule_id" varchar(191) not null,
  "key" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "rule_handled_key" ("key"(191)),
  unique key "sqlite_autoindex_rule_handled_1" ("rule_id",(unhex(sha2("key",256)))),
  key "sqlite_autoindex_rule_handled_1_prefix" ("rule_id","key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "rule_run_as" (
  "rule_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "status" longtext not null,
  "reason" longtext,
  "ask_id" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("rule_id","user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "rules" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "description" longtext not null,
  "enabled" bigint not null default (0),
  "trigger" longtext not null,
  "conditions" longtext,
  "judge" longtext not null default ('code'),
  "actions" longtext not null,
  "created_by" longtext not null default ('user'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "hits" bigint not null default (0),
  "last_fired_at" longtext,
  "temporary" longtext,
  "space_id" varchar(191),
  "conversation_id" varchar(191),
  "judge_with" longtext not null default ('decision'),
  "origin" longtext,
  "user_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "rules_by_user" ("user_id"(191),"created_at"(191)),
  key "rules_full_access" ("id","name"(191)),
  key "rules_by_space" ("space_id","created_at"(191)),
  primary key ("id"),
  foreign key ("conversation_id") references "conversations" ("id") on update NO ACTION on delete SET NULL,
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "run_artifacts" (
  "id" varchar(191) not null,
  "key" longtext not null,
  "run_id" longtext not null,
  "work_id" longtext,
  "space_id" longtext,
  "task" bigint,
  "req" longtext,
  "name" longtext not null,
  "caption" longtext not null default (''),
  "kind" longtext not null,
  "mime" longtext not null default (''),
  "size" bigint not null default (0),
  "entry" longtext not null,
  "source" longtext not null,
  "created_by" longtext not null default (''),
  "created_at" longtext not null,
  "sha" longtext,
  "rowid" bigint not null auto_increment unique,
  key "run_artifacts_space_run" ("space_id"(191),"run_id"(191),"id"),
  key "run_artifacts_sha" ("sha"(191)),
  key "run_artifacts_run" ("run_id"(191)),
  key "run_artifacts_work" ("work_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "run_scope" (
  "run_id" varchar(191) not null,
  "kind" varchar(191) not null,
  "key" longtext not null,
  "topic" longtext not null default (''),
  "via" longtext not null default ('input'),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "run_scope_key" ("kind","key"(191)),
  unique key "sqlite_autoindex_run_scope_1" ("run_id","kind",(unhex(sha2("key",256))),(unhex(sha2("topic",256)))),
  key "sqlite_autoindex_run_scope_1_prefix" ("run_id","kind","key"(191),"topic"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "sandbox_grants" (
  "id" varchar(191) not null,
  "scope_kind" longtext not null,
  "scope_id" longtext,
  "path" longtext not null,
  "access" longtext not null,
  "by" longtext not null,
  "ask_id" longtext,
  "run_id" longtext,
  "reason" longtext not null default (''),
  "created_at" longtext not null,
  "revoked_at" longtext,
  "hits" bigint not null default (0),
  "last_hit_at" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("scope_kind" in ('user', 'space', 'all')),
  check ("access" in ('ro', 'rw')),
  key "sandbox_grants_path" ("path"(191)),
  key "sandbox_grants_scope" ("scope_kind"(191),"scope_id"(191),"revoked_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "schedules" (
  "id" varchar(191) not null,
  "kind" longtext not null,
  "cron" longtext not null,
  "space_id" longtext,
  "config" longtext not null default ('{}'),
  "enabled" bigint not null default (0),
  "last_run_at" longtext,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "script_checks" (
  "id" bigint not null auto_increment,
  "user_id" longtext not null,
  "script" longtext not null,
  "args" longtext not null,
  "version" longtext not null,
  "at" longtext not null,
  "every_ms" bigint not null,
  "run_id" longtext not null,
  "judged" longtext not null,
  "ok" bigint not null,
  "output" longtext not null,
  primary key ("id"),
  key "script_checks_run" ("run_id"(191),"at"(191)),
  key "script_checks_series" ("user_id"(153),"script"(153),"args"(153),"version"(153),"at"(153))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "search_candidates" (
  "id" bigint not null auto_increment,
  "run_id" longtext not null,
  "at" longtext not null,
  "kind" longtext not null,
  "shown" bigint not null,
  "list" longtext not null,
  "used" longtext,
  primary key ("id"),
  key "search_candidates_run" ("run_id"(191)),
  key "search_candidates_at" ("at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "search_log" (
  "id" varchar(191) not null,
  "at" longtext not null,
  "run_id" longtext not null,
  "user_id" longtext not null,
  "purpose" longtext not null,
  "query" longtext not null,
  "query_hash" longtext not null,
  "spaces" bigint,
  "results" longtext not null default ('[]'),
  "top_score" double,
  "opened" longtext not null default ('[]'),
  "cited" longtext not null default ('[]'),
  "opened_other" bigint not null default (0),
  "rowid" bigint not null auto_increment unique,
  check ("purpose" = 'answer'),
  key "search_log_hash_at" ("query_hash"(191),"at"(191)),
  key "search_log_at" ("at"(191)),
  key "search_log_run" ("run_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "search_seen" (
  "ref" longtext,
  "space_id" longtext not null,
  "first_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "search_seen_first" ("first_at"(191)),
  unique key "sqlite_autoindex_search_seen_1" ((unhex(sha2("ref",256)))),
  key "sqlite_autoindex_search_seen_1_prefix" ("ref"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "search_uses" (
  "id" bigint not null auto_increment,
  "run_id" varchar(191) not null,
  "user_id" longtext not null,
  "conversation_id" longtext,
  "at" longtext not null,
  "text" longtext not null,
  "cited" longtext not null default ('[]'),
  "opened" longtext not null default ('[]'),
  "embedding" longblob,
  "origin" longtext,
  primary key ("id"),
  key "search_uses_origin" ("origin"(191)),
  key "search_uses_embedded" ("at"(191)),
  key "search_uses_pending" ("id"),
  key "search_uses_conversation" ("conversation_id"(191)),
  key "search_uses_at" ("at"(191)),
  unique key "sqlite_autoindex_search_uses_1" ("run_id",(unhex(sha2("text",256)))),
  key "sqlite_autoindex_search_uses_1_prefix" ("run_id","text"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "session_cleanup" (
  "backend_key" longtext not null,
  "session_id" varchar(191) not null,
  "transport" longtext not null,
  "profile_id" longtext,
  "fingerprint" longtext,
  "app_id" longtext,
  "cwd" longtext not null default (''),
  "run_id" longtext,
  "owner_pid" bigint not null,
  "ready" bigint not null default (0),
  "retry_at" longtext not null,
  "attempts" bigint not null default (0),
  "failed_at" longtext,
  "failure_reason" longtext,
  "user_id" longtext not null default ('owner'),
  "reply_id" longtext,
  "reply_run_id" longtext,
  "command" longtext,
  "rowid" bigint not null auto_increment unique,
  key "session_cleanup_session" ("session_id"),
  unique key "sqlite_autoindex_session_cleanup_1" ((unhex(sha2("backend_key",256))),"session_id"),
  key "sqlite_autoindex_session_cleanup_1_prefix" ("backend_key"(191),"session_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "shadow_writes" (
  "id" varchar(191) not null,
  "run_id" longtext not null,
  "parent_run_id" longtext,
  "space_id" longtext,
  "tool" longtext not null,
  "args" longtext not null default ('{}'),
  "agent_profile" longtext,
  "model" longtext,
  "effort" longtext,
  "verdict" longtext,
  "verdict_note" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "shadow_writes_run" ("parent_run_id"(191),"run_id"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "shares" (
  "id" varchar(191) not null,
  "token_hash" longtext not null,
  "user_id" longtext not null default ('owner'),
  "run_id" longtext,
  "message_id" longtext,
  "origin" longtext not null default (''),
  "title" longtext not null default (''),
  "items" longtext not null default ('[]'),
  "created_at" longtext not null,
  "expires_at" longtext,
  "revoked_at" longtext,
  "views" bigint not null default (0),
  "viewed_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "shares_run" ("run_id"(191)),
  key "shares_user" ("user_id"(191),"created_at"(191)),
  unique key "sqlite_autoindex_shares_2" ((unhex(sha2("token_hash",256)))),
  key "sqlite_autoindex_shares_2_prefix" ("token_hash"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "signal_feedback" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "item_id" varchar(191) not null,
  "signal" longtext not null,
  "label" longtext not null,
  "user_id" longtext not null,
  "facts" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "signal_feedback_space" ("space_id"(191),"signal"(191),"at"(191)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_escalations" (
  "id" varchar(191) not null,
  "instance_id" varchar(191) not null,
  "context_id" longtext not null,
  "scene" longtext not null,
  "note" longtext not null,
  "step" bigint not null default (0),
  "status" longtext not null,
  "due_at" longtext not null,
  "started_at" longtext not null,
  "step_at" longtext,
  "targets" longtext not null default ('[]'),
  "responders" longtext not null default ('[]'),
  "steps" longtext not null default ('[]'),
  "run_id" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "situation_escalation_instance" ("instance_id","started_at"(191)),
  key "situation_escalation_due" ("status"(191),"due_at"(191)),
  unique key "situation_escalation_pending" ((case when "status"='waiting' then "instance_id" end)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_feedback" (
  "seq" bigint not null auto_increment,
  "instance_id" longtext not null,
  "run_id" longtext,
  "actor" longtext not null,
  "text" longtext not null,
  primary key ("seq"),
  key "situation_feedback_instance" ("instance_id"(191),"seq")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_guest_asks" (
  "message_id" varchar(191) not null,
  "sender_id" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "situation_guest_sender_at" ("sender_id"(191),"at"(191)),
  primary key ("message_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_instances" (
  "id" varchar(191) not null,
  "context_id" longtext not null,
  "user_id" longtext not null,
  "item_id" varchar(191) not null,
  "conversation_id" varchar(191) not null,
  "space_id" longtext not null,
  "title" longtext not null,
  "status" longtext not null,
  "started_at" longtext not null,
  "window_until" longtext not null,
  "current" longtext not null,
  "summary" longtext,
  "ended_at" longtext,
  "closing_run" longtext,
  "closing_deadline" longtext,
  "chat_id" longtext,
  "quiet_until" longtext,
  "mode" longtext not null default ('lead'),
  "watch" longtext not null default ('[]'),
  "guest" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("status" in ('active','ended')),
  check ("mode" in ('lead','assist')),
  key "situation_quiet_due" ("user_id"(191),"quiet_until"(191)),
  key "situation_active_chat" ("chat_id"(191),"context_id"(191),"started_at"(191) desc),
  key "situation_active" ("user_id"(191),"window_until"(191)),
  key "situation_context_started" ("user_id"(191),"context_id"(191),"started_at"(191) desc),
  unique key "sqlite_autoindex_situation_instances_3" ("conversation_id"),
  unique key "sqlite_autoindex_situation_instances_2" ("item_id"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_marks" (
  "seq" bigint not null auto_increment,
  "instance_id" varchar(191) not null,
  "context_id" longtext not null,
  "kind" longtext not null,
  "at" longtext not null,
  "data" longtext not null,
  "run_id" longtext,
  primary key ("seq"),
  unique key "situation_first_response" ((case when "kind"='first-response' then "instance_id" end)),
  key "situation_marks_instance_kind" ("instance_id","kind"(191),"seq"),
  key "situation_marks_context_at" ("context_id"(191),"at"(191)),
  key "situation_marks_context_kind_at" ("context_id"(191),"kind"(191),"at"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "situation_seen" (
  "context_id" varchar(191) not null,
  "key" longtext not null,
  "instance_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "situation_seen_instance" ("instance_id"(191)),
  unique key "sqlite_autoindex_situation_seen_1" ("context_id",(unhex(sha2("key",256)))),
  key "sqlite_autoindex_situation_seen_1_prefix" ("context_id","key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_access" (
  "source_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "allowed" bigint not null,
  "checked_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("source_id","user_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_aliases" (
  "alias_id" varchar(191) not null,
  "source_id" longtext not null,
  "reason" longtext not null,
  "detail" longtext not null default ('{}'),
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "source_aliases_target" ("source_id"(191)),
  primary key ("alias_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_cites" (
  "source_id" varchar(191) not null,
  "ref" longtext not null,
  "kind" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "source_cites_ref" ("ref"(191)),
  unique key "sqlite_autoindex_source_cites_1" ("source_id",(unhex(sha2("ref",256)))),
  key "sqlite_autoindex_source_cites_1_prefix" ("source_id","ref"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_entries" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "source_id" varchar(191) not null,
  "proposal_id" longtext,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "revoked_at" longtext,
  "revoked_by" longtext,
  "revoke_reason" longtext,
  "rowid" bigint not null auto_increment unique,
  key "source_entries_space" ("space_id","created_at"(191)),
  unique key "source_entries_live" ((case when "revoked_at" is null then "source_id" end),(case when "revoked_at" is null then "space_id" end)),
  key "source_entries_source" ("source_id","space_id"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_findings" (
  "id" varchar(191) not null,
  "source_id" longtext not null,
  "chat_id" longtext,
  "thread_id" longtext,
  "kind" longtext not null,
  "item_id" longtext,
  "topic" longtext,
  "summary" longtext not null,
  "refs" longtext not null default ('[]'),
  "people" longtext not null default ('[]'),
  "run_id" longtext,
  "by" longtext not null,
  "reason" longtext,
  "retracted" bigint not null default (0),
  "revises" longtext,
  "superseded_at" longtext,
  "superseded_by" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "embedding" longblob,
  "rowid" bigint not null auto_increment unique,
  key "source_findings_embedded" ("created_at"(191)),
  key "source_findings_unembedded" ("created_at"(191)),
  key "source_findings_run" ("run_id"(191)),
  key "source_findings_revises" ("revises"(191)),
  key "source_findings_chat" ("chat_id"(191),"created_at"(191)),
  key "source_findings_source" ("source_id"(191),"created_at"(191)),
  key "source_findings_item" ("item_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_locations" (
  "origin_space" varchar(191) not null,
  "uri" longtext not null,
  "source_id" varchar(191) not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  key "source_locations_source" ("source_id"),
  unique key "source_locations_sync" ((case when "sync_key" != '' then "sync_key" end)),
  unique key "sqlite_autoindex_source_locations_1" ("origin_space",(unhex(sha2("uri",256)))),
  key "sqlite_autoindex_source_locations_1_prefix" ("origin_space","uri"(191)),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_moves" (
  "id" bigint not null auto_increment,
  "source_id" longtext not null,
  "from_space" longtext not null,
  "to_space" longtext not null,
  "reason" longtext not null,
  "at" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "mode" longtext,
  "detail" longtext not null default ('{}'),
  primary key ("id"),
  key "source_moves_source" ("source_id"(191),"id"),
  unique key "source_moves_sync" ((case when "sync_key" != '' then "sync_key" end))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_node_levels" (
  "space_id" varchar(191) not null,
  "node_key" longtext not null,
  "level" longtext not null,
  "by" longtext not null,
  "status" longtext not null default ('active'),
  "reason" longtext not null default (''),
  "run_id" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "source_node_levels_agent" ("space_id","updated_at"(191)),
  unique key "sqlite_autoindex_source_node_levels_1" ("space_id",(unhex(sha2("node_key",256)))),
  key "sqlite_autoindex_source_node_levels_1_prefix" ("space_id","node_key"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_note_hits" (
  "note_id" bigint not null auto_increment,
  "n" bigint not null default (0),
  "at" longtext,
  primary key ("note_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_notes" (
  "id" bigint not null auto_increment,
  "source_id" varchar(191) not null,
  "line_start" bigint,
  "line_end" bigint,
  "kind" longtext not null,
  "note" longtext not null default (''),
  "ref" longtext,
  "by" longtext not null default ('agent'),
  "run_id" longtext,
  "created_at" longtext not null,
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "quote" longtext,
  "quote_hash" longtext,
  "status" longtext not null default ('pending'),
  "stale_at" longtext,
  "reviewed_at" longtext,
  "reviewed_by" longtext,
  "review_note" longtext,
  primary key ("id"),
  unique key "source_notes_sync" ((case when "sync_key" != '' then "sync_key" end)),
  key "source_notes_source" ("source_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_reading_pace" (
  "source_id" varchar(191) not null,
  "user_id" longtext not null,
  "tier" longtext not null,
  "condition" longtext,
  "reason" longtext not null,
  "expires_at" longtext not null,
  "run_id" longtext,
  "cancelled_at" longtext,
  "rowid" bigint not null auto_increment unique,
  primary key ("source_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_reads" (
  "origin_key" longtext not null,
  "version" longtext not null,
  "source_id" longtext not null,
  "run_id" longtext,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "source_reads_run" ("run_id"(191)),
  unique key "sqlite_autoindex_source_reads_1" ((unhex(sha2("origin_key",256))),(unhex(sha2("version",256)))),
  key "sqlite_autoindex_source_reads_1_prefix" ("origin_key"(191),"version"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_routes" (
  "source_id" varchar(191) not null,
  "origin_space" longtext not null,
  "mode" longtext not null,
  "reason" longtext not null,
  "rule_id" longtext,
  "decision_hash" longtext,
  "pending" bigint not null default (0),
  "ingest" bigint not null default (0),
  "sync_key" varchar(191) not null default (''),
  "sync_updated_at" longtext not null default (''),
  "verdict" longtext,
  "suggested" longtext not null default ('[]'),
  "copy_of" longtext,
  "rowid" bigint not null auto_increment unique,
  key "source_routes_copy" ("copy_of"(191)),
  key "source_routes_verdict" ("verdict"(191)),
  unique key "source_routes_sync" ((case when "sync_key" != '' then "sync_key" end)),
  primary key ("source_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_versions" (
  "id" varchar(191) not null,
  "source_id" longtext not null,
  "space_id" longtext not null,
  "kind" longtext not null,
  "uri" longtext not null,
  "title" longtext not null,
  "meta" longtext not null,
  "hash" longtext not null,
  "chars" bigint not null,
  "stored" bigint not null,
  "valid_from" longtext not null,
  "valid_to" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "source_versions_to" ("valid_to"(191),"stored"),
  key "source_versions_hash" ("hash"(191)),
  key "source_versions_source" ("source_id"(191),"valid_to"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "source_viewers" (
  "source_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "evidence" longtext not null default (''),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("source_id","user_id"),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "space_members" (
  "space_id" varchar(191) not null,
  "user_id" varchar(191) not null,
  "role" longtext not null default ('reader'),
  "rowid" bigint not null auto_increment unique,
  key "members_by_user" ("user_id","space_id"),
  primary key ("space_id","user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "space_relation_declines" (
  "space_a" varchar(191) not null,
  "space_b" varchar(191) not null,
  "signals" longtext not null default ('[]'),
  "reason" longtext not null default (''),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("space_a","space_b")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "space_relations" (
  "space_a" varchar(191) not null,
  "space_b" varchar(191) not null,
  "note" longtext not null default (''),
  "origin" longtext not null default ('owner'),
  "status" longtext not null default ('active'),
  "evidence" longtext not null default (''),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("space_a","space_b")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "stored_file_backfill" (
  "origin" varchar(191) not null,
  "pos" bigint not null,
  "last" bigint not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("origin")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "stored_file_refs" (
  "origin" varchar(191) not null,
  "ref" longtext not null,
  "name" longtext not null,
  "target" longtext not null,
  key "stored_files_by_target" ("target"(191),"origin","name"(191)),
  key "stored_files_by_name" ("name"(191),"origin","target"(191)),
  unique key "sqlite_autoindex_stored_file_refs_1" ("origin",(unhex(sha2("ref",256))),(unhex(sha2("name",256))),(unhex(sha2("target",256)))),
  key "sqlite_autoindex_stored_file_refs_1_prefix" ("origin","ref"(191),"name"(191),"target"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "stored_file_uploads" (
  "name" longtext not null,
  "user_id" varchar(191) not null,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_stored_file_uploads_1" ((unhex(sha2("name",256))),"user_id"),
  key "sqlite_autoindex_stored_file_uploads_1_prefix" ("name"(191),"user_id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "study_directions" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "round" bigint not null,
  "goal" longtext not null,
  "approach" longtext not null,
  "acceptance" longtext not null,
  "env" longtext not null default (''),
  "estimate" longtext not null default (''),
  "state" longtext not null,
  "conclusion" longtext not null default (''),
  "note" longtext not null default (''),
  "plan" longtext not null default ('[]'),
  "removed" longtext not null default ('[]'),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "baseline" longtext not null default ('{}'),
  "third_party" bigint not null default (0),
  "allow_code" bigint not null default (0),
  "workspace_run_id" longtext,
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('proposed','confirmed','active','done','dropped')),
  key "study_directions_item" ("item_id","state"(191),"round"),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "study_findings" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "kind" longtext not null,
  "title" longtext not null,
  "repro" longtext not null,
  "trials" longtext not null,
  "round" bigint not null default (0),
  "flow_started_at" longtext,
  "state" longtext not null,
  "state_reason" longtext not null default (''),
  "same_as" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "work_id" longtext,
  "fixed_at" longtext,
  "fixed_note" longtext not null default (''),
  "revised" longtext,
  "fix_queued_at" longtext,
  "fix_note" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  check ("kind" in ('defect','gap','idea')),
  check ("state" in ('new','confirmed','rejected','later','duplicate')),
  key "study_findings_item" ("item_id","state"(191),"created_at"(191)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "study_pushes" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "trial_id" longtext not null,
  "repo" longtext not null,
  "remote" longtext not null,
  "branch" longtext not null,
  "commit" longtext not null,
  "note" longtext not null,
  "run_id" longtext not null,
  "round" bigint not null,
  "flow_started_at" longtext not null,
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "study_pushes_item" ("item_id","at"(191)),
  primary key ("id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "study_scopes" (
  "item_id" varchar(191) not null,
  "repos" longtext not null default ('[]'),
  "allow_code" bigint not null default (0),
  "third_party" bigint not null default (0),
  "updated_at" longtext not null,
  "push_remote" longtext not null default (''),
  "push_prefix" longtext not null default (''),
  "fix_ai" longtext not null default ('{}'),
  "rowid" bigint not null auto_increment unique,
  primary key ("item_id"),
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "study_trials" (
  "id" varchar(191) not null,
  "item_id" varchar(191) not null,
  "direction_id" varchar(191) not null,
  "round" bigint not null,
  "seq" bigint not null,
  "object" longtext not null,
  "check" longtext not null,
  "env" longtext not null default (''),
  "state" longtext not null,
  "result" longtext,
  "summary" longtext not null default (''),
  "evidence" longtext not null default ('[]'),
  "run_id" longtext,
  "attempts" bigint not null default (0),
  "prior" longtext,
  "findings" longtext not null default ('[]'),
  "unsure" bigint not null default (0),
  "failures" bigint not null default (0),
  "escalated" bigint not null default (0),
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "commits" longtext not null default ('{}'),
  "fix_of" longtext,
  "work_id" longtext,
  "peer" longtext,
  "peer_run" longtext,
  "peer_seen" longtext,
  "features" longtext not null default ('[]'),
  "rowid" bigint not null auto_increment unique,
  check ("state" in ('queued','running','reported','skipped')),
  check ("result" in ('passed','failed','blocked','unclear')),
  key "study_trials_fix" ("fix_of"(191),"work_id"(191),"seq"),
  key "study_trials_round" ("item_id","round","result"(191)),
  key "study_trials_item" ("item_id","direction_id","state"(191),"seq"),
  primary key ("id"),
  foreign key ("direction_id") references "study_directions" ("id") on update NO ACTION on delete NO ACTION,
  foreign key ("item_id") references "items" ("id") on update NO ACTION on delete NO ACTION
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "symbols" (
  "id" bigint not null auto_increment,
  "source_id" varchar(191) not null,
  "space_id" longtext not null,
  "name" longtext not null,
  "qname" longtext not null,
  "kind" longtext not null,
  "line_start" bigint not null,
  "line_end" bigint not null,
  "signature" longtext,
  "exported" bigint not null default (0),
  primary key ("id"),
  key "symbols_any_name" ("name"(191)),
  key "symbols_qname" ("qname"(191)),
  key "symbols_source" ("source_id"),
  key "symbols_name" ("space_id"(191),"name"(191)),
  foreign key ("source_id") references "sources" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "task_types" (
  "id" varchar(191) not null,
  "name" longtext not null,
  "parent_id" longtext,
  "description" longtext not null default (''),
  "spaces" longtext not null default ('[]'),
  "status" longtext not null default ('active'),
  "merged_into" longtext,
  "defined_by" longtext not null default ('agent'),
  "defined_run" longtext,
  "owner_note" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "team_posts" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "kind" longtext not null,
  "chat_id" longtext not null,
  "chat_name" longtext,
  "day" longtext not null,
  "items" longtext not null default ('[]'),
  "why" longtext not null default (''),
  "text" longtext not null default (''),
  "snapshot" longtext not null default ('{}'),
  "state" longtext not null,
  "reason" longtext,
  "node" longtext not null,
  "ask_id" longtext,
  "message_id" longtext,
  "decided_by" longtext,
  "edited" bigint not null default (0),
  "outcome" longtext not null default ('{}'),
  "created_at" longtext not null,
  "decided_at" longtext,
  "sent_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "team_posts_message" ("message_id"(191)),
  key "team_posts_state" ("state"(191),"created_at"(191)),
  key "team_posts_day" ("chat_id"(191),"day"(191)),
  key "team_posts_space" ("space_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "ui_pages" (
  "id" varchar(191) not null,
  "version" bigint not null,
  "run_id" longtext,
  "conversation_id" longtext,
  "user_id" longtext not null default ('owner'),
  "title" longtext not null default (''),
  "html" longtext not null,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "ui_pages_conversation" ("conversation_id"(191)),
  primary key ("id","version")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "ui_views" (
  "id" varchar(191) not null,
  "run_id" longtext,
  "conversation_id" longtext,
  "user_id" longtext not null default ('owner'),
  "title" longtext not null default (''),
  "components" longtext not null,
  "delivered_at" longtext,
  "created_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "ui_views_run" ("run_id"(191)),
  key "ui_views_conversation" ("conversation_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_briefs" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "run_id" longtext,
  "conversation_id" longtext,
  "chat_id" longtext,
  "asked_by" longtext not null,
  "item_id" longtext,
  "designer" longtext not null,
  "requester" longtext not null,
  "title" longtext not null,
  "covered" longtext not null,
  "pattern" longtext,
  "decide" longtext,
  "body" longtext not null,
  "status" longtext not null,
  "ask_id" longtext,
  "overturned" bigint not null default (0),
  "decision" longtext,
  "asked_at" longtext,
  "lead_ms" bigint,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "decided_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_briefs_conversation" ("conversation_id"(191),"title"(191)),
  key "uidesign_briefs_created" ("created_at"(191)),
  key "uidesign_briefs_space" ("space_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_checks" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "run_id" longtext,
  "work_id" longtext,
  "task_seq" bigint,
  "kind" longtext not null,
  "target" longtext not null,
  "scene" longtext,
  "spec" longtext,
  "probe_id" longtext,
  "outcome" longtext not null,
  "summary" longtext not null,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "baseline" longtext,
  "baseline_probe_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_checks_work" ("work_id"(191),"created_at"(191)),
  key "uidesign_checks_target" ("target"(191),"created_at"(191)),
  key "uidesign_checks_space" ("space_id"(191),"created_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_comments" (
  "id" varchar(191) not null,
  "proto_id" varchar(191) not null,
  "space_id" longtext not null,
  "seq" bigint not null,
  "version" bigint not null,
  "scene" longtext,
  "selector" longtext,
  "anchor" longtext,
  "shot_id" longtext,
  "body" longtext not null,
  "images" longtext not null default ('[]'),
  "author_user" longtext,
  "author_key" longtext,
  "author_name" longtext not null,
  "source" longtext not null,
  "status" longtext not null default ('open'),
  "batch_run" longtext,
  "fixed_in" bigint,
  "reply" longtext,
  "reply_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "patch" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_comments_status" ("proto_id","status"(191)),
  unique key "uidesign_comments_seq" ("proto_id","seq"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_figma_plugins" (
  "id" varchar(191) not null,
  "user_id" longtext not null,
  "code_hash" longtext,
  "code_expires_at" longtext,
  "token_hash" longtext,
  "label" longtext not null default (''),
  "created_at" longtext not null,
  "paired_at" longtext,
  "last_seen_at" longtext,
  "file_key" longtext,
  "file_name" longtext,
  "page_name" longtext,
  "version" longtext,
  "revoked_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_figma_plugins_user" ("user_id"(191),"created_at"(191)),
  unique key "uidesign_figma_plugins_code" ((unhex(sha2("code_hash",256)))),
  key "uidesign_figma_plugins_code_prefix" ("code_hash"(191)),
  unique key "uidesign_figma_plugins_token" ((unhex(sha2("token_hash",256)))),
  key "uidesign_figma_plugins_token_prefix" ("token_hash"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_findings" (
  "id" varchar(191) not null,
  "check_id" longtext not null,
  "space_id" longtext not null,
  "finding_id" longtext not null,
  "rule" longtext not null,
  "layer" longtext not null,
  "level" longtext not null,
  "node" longtext,
  "file" longtext,
  "line" bigint,
  "expected" longtext,
  "actual" longtext,
  "delta" double,
  "fix" longtext,
  "shot" longtext,
  "status" longtext not null,
  "note" longtext,
  "status_by" longtext,
  "status_at" longtext,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_findings_space" ("space_id"(191),"status"(191),"updated_at"(191)),
  key "uidesign_findings_check" ("check_id"(191),"level"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_pairs" (
  "id" varchar(191) not null,
  "space_id" varchar(191) not null,
  "baseline" longtext not null,
  "page" longtext not null,
  "root" varchar(191) not null,
  "pairs" longtext not null,
  "created_by" longtext not null,
  "created_at" longtext not null,
  "updated_by" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_pairs_space" ("space_id","updated_at"(191)),
  unique key "uidesign_pairs_key" ("space_id",(unhex(sha2("baseline",256))),(unhex(sha2("page",256))),"root"),
  key "uidesign_pairs_key_prefix" ("space_id","baseline"(191),"page"(191),"root"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_proto_versions" (
  "id" varchar(191) not null,
  "proto_id" varchar(191) not null,
  "seq" bigint not null,
  "commit_sha" longtext not null,
  "run_id" longtext,
  "note" longtext not null,
  "scenes" longtext not null,
  "checks" longtext not null,
  "files" longtext not null,
  "failing" bigint not null default (0),
  "ask_ids" longtext,
  "confirmed_by" longtext,
  "confirmed_at" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  unique key "uidesign_proto_versions_seq" ("proto_id","seq"),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_protos" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "repo_space_id" longtext not null,
  "title" longtext not null,
  "request" longtext not null,
  "created_by" longtext not null,
  "conversation_id" longtext,
  "item_id" longtext,
  "brief_id" longtext,
  "designer" longtext,
  "carrier" longtext not null,
  "branch" longtext not null,
  "base" longtext,
  "status" longtext not null,
  "version" bigint not null default (0),
  "confirmed_version" bigint,
  "preview_id" longtext,
  "holder_run_id" longtext,
  "run_id" longtext,
  "session_id" longtext,
  "handoff" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "stage" longtext,
  "stages" longtext,
  "promote" longtext,
  "promote_run_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_protos_preview" ("preview_id"(191)),
  key "uidesign_protos_promote" ("promote_run_id"(191)),
  key "uidesign_protos_holder" ("holder_run_id"(191)),
  key "uidesign_protos_run" ("run_id"(191)),
  key "uidesign_protos_repo" ("repo_space_id"(191),"status"(191)),
  key "uidesign_protos_space" ("space_id"(191),"status"(191),"updated_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "uidesign_spec_proposals" (
  "id" varchar(191) not null,
  "spec" longtext not null,
  "space_id" varchar(191) not null,
  "file" longtext not null,
  "kind" longtext not null,
  "target" longtext not null,
  "change" longtext not null,
  "reason" longtext not null,
  "evidence" longtext not null default ('[]'),
  "guard" longtext not null,
  "status" longtext not null default ('pending'),
  "created_by" longtext not null,
  "run_id" longtext,
  "conversation_id" longtext,
  "created_at" longtext not null,
  "decided_by" longtext,
  "decided_at" longtext,
  "decision_note" longtext,
  "commit_hash" longtext,
  "rowid" bigint not null auto_increment unique,
  key "uidesign_spec_proposals_space" ("space_id","status"(191),"created_at"(191)),
  key "uidesign_spec_proposals_spec" ("spec"(191),"status"(191),"created_at"(191)),
  primary key ("id"),
  foreign key ("space_id") references "spaces" ("id") on update NO ACTION on delete CASCADE
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "vector_log" (
  "seq" bigint not null auto_increment,
  "space_id" longtext not null,
  "chunk_id" bigint not null,
  primary key ("seq"),
  key "vector_log_space" ("space_id"(191),"seq")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "voice_sessions" (
  "id" varchar(191) not null,
  "user_id" longtext not null,
  "purpose" longtext not null,
  "scenario" longtext not null default (''),
  "api" longtext not null,
  "model" longtext not null,
  "transcript" longtext not null,
  "started_at" longtext not null,
  "ended_at" longtext not null,
  "review_run_id" longtext,
  "rowid" bigint not null auto_increment unique,
  key "voice_sessions_user" ("user_id"(191),"purpose"(191),"started_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "web_research_tasks" (
  "id" varchar(191) not null,
  "provider" longtext not null,
  "remote_id" longtext,
  "question" longtext not null,
  "depth" longtext not null,
  "domains" longtext not null default ('[]'),
  "space_id" longtext not null,
  "user_id" longtext not null,
  "run_id" longtext,
  "thread_id" longtext,
  "target" longtext not null,
  "status" longtext not null,
  "estimated_usd" double not null,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "expires_at" longtext not null,
  "next_poll_at" longtext not null,
  "report_id" longtext,
  "error" longtext,
  "delivered_at" longtext,
  "delivery_cancelled_at" longtext,
  "delivery_error" longtext,
  "next_delivery_at" longtext not null default (''),
  "rowid" bigint not null auto_increment unique,
  key "web_research_delivery" ("next_delivery_at"(191),"updated_at"(191)),
  key "web_research_run_delivery" ("run_id"(191),"delivered_at"(191)),
  key "web_research_month" ("created_at"(191)),
  key "web_research_user_created" ("user_id"(191),"created_at"(191)),
  key "web_research_due" ("status"(191),"next_poll_at"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "web_usage" (
  "provider" longtext not null,
  "date" varchar(191) not null,
  "calls" bigint not null default (0),
  "estimated_usd" double not null default (0),
  "last_error" longtext,
  "error_at" longtext,
  "rowid" bigint not null auto_increment unique,
  unique key "sqlite_autoindex_web_usage_1" ((unhex(sha2("provider",256))),"date"),
  key "sqlite_autoindex_web_usage_1_prefix" ("provider"(191),"date")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "wiki_coverage_tries" (
  "space_id" varchar(191) not null,
  "source_id" varchar(191) not null,
  "at" varchar(191) not null,
  "generation_id" longtext not null,
  "rowid" bigint not null auto_increment unique,
  primary key ("space_id","source_id","at")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "wiki_node_homes" (
  "token" longtext,
  "wiki_space_id" longtext,
  "space_id" longtext not null,
  "by" longtext not null default ('owner'),
  "at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "wiki_node_homes_kb" ("wiki_space_id"(191)),
  unique key "sqlite_autoindex_wiki_node_homes_1" ((unhex(sha2("token",256)))),
  key "sqlite_autoindex_wiki_node_homes_1_prefix" ("token"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "wiki_nodes" (
  "token" longtext,
  "wiki_space_id" longtext,
  "parent_token" longtext,
  "title" longtext not null default (''),
  "obj_token" longtext,
  "obj_type" longtext,
  "node_type" longtext,
  "has_child" bigint,
  "source_id" longtext,
  "checked_at" longtext,
  "error" longtext,
  "rowid" bigint not null auto_increment unique,
  key "wiki_nodes_obj" ("obj_token"(191)),
  key "wiki_nodes_parent" ("parent_token"(191)),
  unique key "sqlite_autoindex_wiki_nodes_1" ((unhex(sha2("token",256)))),
  key "sqlite_autoindex_wiki_nodes_1_prefix" ("token"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "wiki_questions" (
  "id" varchar(191) not null,
  "space_id" longtext not null,
  "page" longtext not null,
  "question" longtext not null,
  "why" longtext not null default (''),
  "refs" longtext not null default ('[]'),
  "source" longtext not null,
  "status" longtext not null,
  "importance" bigint not null default (2),
  "answer" longtext,
  "note" longtext not null default (''),
  "ask_id" longtext,
  "run_id" longtext,
  "created_at" longtext not null,
  "updated_at" longtext not null,
  "rowid" bigint not null auto_increment unique,
  key "wiki_questions_status" ("space_id"(191),"status"(191),"importance"),
  key "wiki_questions_page" ("space_id"(191),"page"(191),"status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "wiki_spaces" (
  "id" varchar(191) not null,
  "name" longtext not null default (''),
  "checked_at" longtext,
  "description" longtext not null default (''),
  "space_type" longtext,
  "visibility" longtext,
  "discovered_at" longtext,
  "last_seen_at" longtext,
  "gone_at" longtext,
  "sample" longtext,
  "status" longtext not null default ('new'),
  "target_space" longtext,
  "priority" longtext not null default ('normal'),
  "level" longtext not null default ('normal'),
  "daily_share" bigint,
  "proposal" longtext,
  "scouted_at" longtext,
  "decided_at" longtext,
  "decided_by" longtext,
  "paused" bigint not null default (0),
  "crawl_id" longtext,
  "updated_at" longtext,
  "rowid" bigint not null auto_increment unique,
  key "wiki_spaces_status" ("status"(191)),
  primary key ("id")
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table "work_record_changes" (
  "id" bigint not null auto_increment,
  "source_id" longtext not null,
  "at" longtext not null,
  "before" longtext not null,
  "after" longtext not null,
  "undone_at" longtext,
  primary key ("id"),
  key "work_record_changes_source" ("source_id"(191))
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;

create table omem_mock_revision_keys (
  set_id varchar(191) not null, revision bigint not null, primary key(set_id,revision),
  foreign key(set_id) references mock_sets(id) on delete cascade
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_0900_bin;
alter table mock_set_revisions add foreign key(set_id,revision) references omem_mock_revision_keys(set_id,revision) on delete cascade;

CREATE VIEW credential_task_runs as
     select r.id, r.status, r.title, (with recursive lineage(id,kind,parent,continued,depth) as (
       select r.id,r.kind,r.parent_id,json_value(r.input,'$.continueFrom'),0
       union all
       select p.id,p.kind,p.parent_id,json_value(p.input,'$.continueFrom'),l.depth+1
       from lineage l join runs p on p.id=coalesce(l.continued,l.parent)
       where l.depth<100 and (l.continued is not null or p.kind!='ask' or l.kind='ask')
     ) select id from lineage order by depth desc limit 1) root from runs r;

create view file_refs_lark_messages as select m.rowid pos,m.message_id ref,
        omem_file_name(m.resources,'',r.n,'file') name,coalesce(r.source_id,m.source_id,'') target
        from lark_messages m,json_table(m.resources,'$[*]' columns(n for ordinality, obj json path '$',source_id longtext path '$.sourceId')) r
        where json_type(r.obj)=_utf8mb4'OBJECT' collate utf8mb4_bin;

create view file_refs_messages as select m.rowid pos,m.id ref,
        omem_file_name(m.meta,'attachments',a.n,'name') name,m.id target
        from messages m,json_table(m.meta,'$.attachments[*]' columns(n for ordinality, obj json path '$')) a
        where m.role='user' and json_type(a.obj)=_utf8mb4'OBJECT' collate utf8mb4_bin;

create view file_refs_run_events as select rowid pos,concat(run_id,':',seq) ref,
        omem_file_name(data,'',0,'name') name,run_id target from run_events where type='image';

create view file_refs_sources as select s.rowid pos,s.id ref,omem_file_name(s.meta,'',0,'original') name,s.id target
        from sources s where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null)
        union all select s.rowid,s.id,json_unquote(m.obj) collate utf8mb4_0900_bin,s.id from sources s,
        json_table(s.meta,'$.media[*]' columns(obj json path '$')) m where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null) and json_type(m.obj)=_utf8mb4'STRING' collate utf8mb4_bin;

CREATE VIEW route_decision_outcomes as
     select d.id, d.at, d.ref, json_value(d.route,'$.classId') class_id, json_value(d.route,'$.by') ordering,
       case
         when json_value(r.output,'$.replacedBy') is not null then 'rerun'
         when exists (select 1 from feedback f where f.run_id=d.ref and f.actor_kind='owner'
           and f.on_bot=1 and f.polarity='negative' and f.removed_at is null) then 'negative'
         when exists (select 1 from run_events e where e.run_id=d.ref and e.at>=d.at and e.type='status'
           and json_type(json_extract(e.data,'$.failover'))=_utf8mb4'OBJECT' collate utf8mb4_bin) then 'replaced'
         when r.status='done' then 'completed'
         when r.status='failed' then 'failed'
       end outcome
     from decisions d left join runs r on r.id=d.ref where d.scene='route';
