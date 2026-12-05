# PostgreSQL 动态 SQL 待补录制

由 node scripts/sql-pg-check.ts --record <文件> 生成。静态片段与动态调用可能属于同一执行链，分开计数。历史初始化由正式基线替代，其他点供补测试或手工核对。

| 文件:行 | 函数 | 类型 | 骨架 |
| --- | --- | --- | --- |
| src/agents/artifacts.ts:186 | used | 动态 | select coalesce(sum(size), 0) n from run_artifacts where run_id = ? and work_id is null |
| src/agents/artifacts.ts:483 | deleteArtifacts | 动态 | select id from run_artifacts where work_id = ? |
| src/agents/artifacts.ts:523 | artifactsByIds | 动态 | select * from run_artifacts where id in (${…}) |
| src/agents/awareness.ts:135 | ownerMoves | 动态 | select message_id, chat_id, thread_id, parent_id, content, create_ms from lark_messages         where sender_kind = 'owner' and create_ms > ?           and (chat_id in (${…}) or pa |
| src/agents/awareness.ts:157 | ownerMoves | 动态 | select m.id, m.conversation_id, m.text, m.created_at, json_extract(m.meta, '$.externalId') ext, c.title from messages m join conversations c on c.id = m.conversation_id         whe |
| src/agents/behavior-changes.ts:569 | settleOldChanges | 动态 | update notifications set read_at=coalesce(read_at, ?), context=json_remove(context,'$.held') where json_extract(context,'$.askId') in (${…}) |
| src/agents/board-lark-read.ts:23 | boardLarkDocument | 动态 | select 1 from sources where ${…} and kind='doc' and deleted_at is null     and exists (select 1 from json_each(?) where value=space_id) limit 1 |
| src/agents/code-branch.ts:580 | landingBranch | 动态 | select json_extract(w.value, '$.cutFrom') cut from runs r, json_each(r.output, '$.worktrees') w     where r.kind = 'code' and r.space_id in (${…}) and r.id != ?       and json_extr |
| src/agents/code-branch.ts:755 | settleCodeWorks | 动态 | select 1 from runs where kind = 'review' and status in ('queued', 'running') and parent_id in (${…}) |
| src/agents/code-chain.ts:541 | reportedSince | 动态 | select text from messages where id in (${…}) |
| src/agents/code-ci.ts:113 | update | 动态 | update ci_watches set ${…}, updated_at = ? where id = ? |
| src/agents/code-lessons.ts:94 | proposeLesson | 动态 | select ${…} from review_findings f join reviews r on r.id = f.review_id join runs x on x.id = r.code_run_id where f.id = ? |
| src/agents/code-lessons.ts:152 | previousLessonMaterial | 动态 | select f.id, f.title, r.created_at, ${…} from reviews r join runs x on x.id = r.code_run_id join review_findings f on f.review_id = r.id       where r.created_at >= ? and ${…} orde |
| src/agents/code-loop.ts:187 | checkHistory | 动态 | select ${…} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.kind = 'code' and x.space_id in (${…}) and x.created_at >= ? and |
| src/agents/code-loop.ts:188 | checkHistory | 动态 | select ${…} from runs x join reviews r on r.code_run_id = x.id join review_findings f on f.review_id = r.id where x.id = ? or json_extract(x.input, '$.continueFrom') = ? |
| src/agents/command-gate.ts:979 | usePreCommand | 动态 | update asks set context=json_set(context,'${…}.wrapperTurn',?) where id=?       and json_extract(context,'${…}.wrapperTurn') is null and coalesce(json_extract(context,'${…}.used'), |
| src/agents/command-gate.ts:981 | usePreCommand | 动态 | update asks set context=json_set(context,'${…}.used',1) where id=?     and (json_extract(context,'${…}.wrapperTurn') is null or json_extract(context,'${…}.wrapperTurn')=?)     and  |
| src/agents/command-gate.ts:989 | markPre | 动态 | update asks set context=json_set(context,'${…}.outcome',?${…}) where id=?${…} |
| src/agents/command-learning.ts:390 |  | 动态 | select * from learned_command_troubles where id in (${…}) and disabled=0 |
| src/agents/conversation-review.ts:25 | reviewTurns | 动态 | select id, input, output, space_id, user_id, started_at, finished_at, error from runs      where kind = 'ask' and status in ('done','failed') and json_extract(input,'$.conversation |
| src/agents/conversation-review.ts:125 | missedKnowledge | 动态 | select m.id, m.space_id, m.content from memories_fts f join memory_rowids r on r.rowid = f.rowid join memories m on m.id = r.memory_id      where memories_fts match ? ${…} and ${…} |
| src/agents/conversation-review.ts:129 | missedKnowledge | 动态 | select p.id, p.title, p.summary from pages_fts f join page_rowids r on r.rowid = f.rowid join pages p on p.id = r.page_id      where pages_fts match ? ${…} and p.updated_at <= ? an |
| src/agents/credential-access.ts:29 | visibleRecords | 动态 | select a.kind,u.name,a.allowed,a.observed_at,a.apply_url,a.apply_at from credential_access a      join users u on u.id=a.user_id left join credential_holds h on h.user_id=a.user_id |
| src/agents/credential-access.ts:46 | sharedHolders | 动态 | select u.id from credential_holds h join users u on u.id=h.user_id     where ${…} and h.kind=? and (h.state='logged-in' or (h.user_id=? and h.state='none'))     and (h.expires_at i |
| src/agents/credentials.ts:136 | selectCredential | 动态 | select * from credential_holds where kind in (${…})     and (state='logged-in' or user_id=?) order by (user_id=?) desc,last_used_at desc,user_id,kind |
| src/agents/credentials.ts:652 | tickCredentialRefreshes | 动态 | select h.* from credential_holds h indexed by credential_refresh_due     join users u on u.id=h.user_id where h.state='logged-in' and h.refresh_at<=? and h.user_id!=?     and h.kin |
| src/agents/dream-consolidate.ts:24 | dreamFolders | 动态 | select agent profile, folder, count(*) count from memories where status = 'active' and kind = 'experience'       and agent is not null and folder != ''${…} group by agent, folder h |
| src/agents/dream-consolidate.ts:36 | dreamFolders | 动态 | select m.subject from memories m where m.status = 'active' and m.kind = 'experience' and m.agent = ? and m.folder = ?${…}         order by (select count(*) from memory_recalls r wh |
| src/agents/heartbeat-gate.ts:38 | gateMaterial | 动态 | select id, case when kind = 'chat' then substr(text, -${…}) else substr(text, 1, ${…}) end snip from sources where id in (${…}) |
| src/agents/heartbeat-gate.ts:108 | sweepDue | 动态 | select id, space_id, uri, title, kind from sources where deleted_at is null and id in (${…}) order by updated_at desc |
| src/agents/heartbeat-gate.ts:120 | swept | 动态 | select id from sources where deleted_at is null and id in (${…}) |
| src/agents/jobs.ts:1861 |  | 动态 | select id, space_id, kind, title, status, remind_at, due_at from items where updated_at > ? or (status in ('open','waiting','snoozed') and coalesce(${…}, ${…}, '9999') < ?) order b |
| src/agents/live-progress.ts:19 | seesProgress | 动态 | select 1 from runs r where r.id=? and ${…} |
| src/agents/long-tasks.ts:80 | getLongTask | 动态 | select ${…} from long_tasks where id=? |
| src/agents/owner-now.ts:44 | ownerSessions | 动态 | select c.id, c.title, max(m.created_at) last from messages m join conversations c on c.id = m.conversation_id       where c.user_id = ? and m.created_at >= ? and m.created_at <= ?  |
| src/agents/owner-now.ts:133 | toldOwner | 动态 | select m.text from messages m join conversations c on c.id = m.conversation_id         where c.user_id = ? and m.created_at >= ? and ${…} and trim(m.text) != ''           and c.id  |
| src/agents/pair-notes.ts:89 | checkedRef | 动态 | select space_id from sources where id=? and deleted_at is null |
| src/agents/peer-agent.ts:148 | sessionRun | 动态 | select id, status from runs where kind = 'peer-agent' and coalesce(user_id, 'owner') = ? and json_extract(input, '$.caller') = ? and json_extract(input, '$.session') = ? order by c |
| src/agents/peer-agent.ts:202 | peerToolCall | 动态 | select id, status from runs where kind = 'peer-agent' and coalesce(user_id, 'owner') = ? and json_extract(input, '$.caller') = ? and json_extract(input, '$.session') = ? order by c |
| src/agents/proactive.ts:32 | freshCases | 动态 | select id, context_id, chat_id, chat_kind, chat_name, settled_at, asker_id, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, created_at, |
| src/agents/profile-jobs.ts:74 | assistantRuns | 动态 | select ${…} from runs where kind = 'agent' and created_at > ? and json_extract(input, '$.mention') is not null and status in ('done','failed') and (quiet = 0 or ${…}) ${…} |
| src/agents/profile-jobs.ts:75 | assistantRuns | 动态 | select ${…} from runs where kind = 'ask' and created_at > ? and ${…} and status in ('done','failed') and (quiet = 0 or ${…}) ${…} |
| src/agents/profile-jobs.ts:76 | assistantRuns | 动态 | select ${…} from runs where kind = 'ask' and created_at > ? and not coalesce(${…}, 0) and status in ('done','failed') and quiet = 0 order by ${…} > 0 desc, created_at desc limit ? |
| src/agents/profile-jobs.ts:89 | recentRuns | 动态 | select ${…} from runs where kind in (${…}) and created_at > ? and status in ('done','failed') and quiet = 0 order by ${…} > 0 desc, created_at desc limit ? |
| src/agents/profile-jobs.ts:91 | recentRuns | 动态 | select ${…} from runs where kind = 'agent' and json_extract(input, '$.spec') = ? and created_at > ? and status in ('done','failed') order by ${…} > 0 desc, created_at desc limit ? |
| src/agents/profile-jobs.ts:115 | caseSignal | 动态 | select 1 from runs where id = ? and ${…} |
| src/agents/progress-evidence.ts:23 | stageEvidence | 动态 | select 'run' kind,r.id,r.title,null space from runs r     where r.id in (select value from json_each(?)) and ${…}     union all select 'design',id,title,space_id from designs where |
| src/agents/progress-runs.ts:40 | rootRun | 动态 | with recursive ancestors(id,parent,depth) as (     select r.id,coalesce(r.parent_id,json_extract(r.input,'$.continueFrom')),0 from runs r where r.id=? and ${…}     union all select |
| src/agents/progress-runs.ts:53 | runForest | 动态 | with recursive tree(id) as (     select r.id from runs r where r.id in (select value from json_each(?)) and ${…}     union select r.id from tree cross join runs r indexed by runs_p |
| src/agents/progress.ts:271 | studyView | 动态 | select * from study_directions where item_id=?${…} order by round,created_at |
| src/agents/progress.ts:272 | studyView | 动态 | select * from study_trials where item_id=?${…} order by round,direction_id,seq |
| src/agents/progress.ts:360 | workViews | 动态 | select r.id,     exists(select 1 from agent_work_tasks where work_id=r.id) board,     (${…} and (r.kind='code' and json_extract(input,'$.continueFrom') is null and json_extract(inp |
| src/agents/progress.ts:438 | itemForest | 动态 | with refs(id) as (select id from runs where json_extract(input,'$.itemId')=?     union select id from runs indexed by progress_board_item where json_extract(output,'$.turnContext.i |
| src/agents/progress.ts:465 | boardForReader | 动态 | select r.id from agent_work_tasks t join json_each(t.attempts) a     join runs r on r.id=json_extract(a.value,'$.runId') where t.work_id=? and ${…} |
| src/agents/proposals.ts:338 | expireProposals | 动态 | update profile_proposals set status = 'expired', resolved_at = ?, resolved_by = 'system' where status = 'pending' and created_at < ? and expiry_notice_at <= ? ${…} |
| src/agents/proposals.ts:341 | expireProposals | 动态 | select id, target, kind, title, created_at from profile_proposals where status = 'pending' and created_at < ? and expiry_notice_at is null ${…} order by target, created_at |
| src/agents/quiet-followup.ts:52 | checkQuietFollowup | 动态 | select x.id, x.text, json_extract(x.meta, '$.recheck') recheck, json_extract(x.meta, '$.externalId') external,        coalesce(m.chat_id, json_extract(x.meta, '$.chatId')) chat, m. |
| src/agents/quiet-followup.ts:69 | checkQuietFollowup | 动态 | select p.id, p.title, p.recheck_at, c.status from listen_problems p join listen_contexts c on c.id = p.context_id     where p.state != 'closed' and (p.run_id in (${…}) ${…}) |
| src/agents/replay-skills.ts:51 | skillTried | 动态 | select 1 from replays where axis = 'K1' and status != 'failed' and json_extract(variant, '$.candidateId') = ?${…} limit 1 |
| src/agents/replay-view.ts:90 | visibleMemories | 动态 | select m.id from memories m where m.id in (select value from json_each(?)) and ${…} |
| src/agents/replay-view.ts:110 | sourceRows | 动态 | select s.id, s.kind, s.captured_at, s.updated_at, s.deleted_at, ${…} level from sources s where s.id in (select value from json_each(?)) |
| src/agents/replay.ts:289 | levelOf | 动态 | select ${…} level from sources s where s.id = ? |
| src/agents/replay.ts:964 | listReplays | 动态 | select * from replays ${…} order by at desc limit ? |
| src/agents/replay.ts:1077 | replayCoachText | 动态 | select r.* from replays r join runs b on b.id = r.base_run_id where r.at > ? and r.verdict in ('win', 'loss', 'tie') and (${…}) order by r.at desc limit 20 |
| src/agents/rereview.ts:49 | openPrior | 动态 | select f.id, f.title, f.file_path, f.line, f.severity, f.detail, f.decision, f.resolution, f.resolution_note, f.checked_run, f.external, r.check_name, r.code_run_id     from review |
| src/agents/rereview.ts:105 | judgedIn | 动态 | select f.id, f.title, f.file_path, f.line, f.severity, f.detail, f.decision, f.state, f.resolution, f.resolution_note, f.resolved_run, f.checked_run, f.external, r.check_name, r.co |
| src/agents/rereview.ts:145 | settleRereview | 动态 | select f.id,f.file_path,f.line from review_findings f join reviews r on r.id = f.review_id     where r.code_run_id in (${…}) and f.state not in ('rejected', 'merged') and coalesce( |
| src/agents/rereview.ts:154 | settleRereview | 动态 | select f.id, f.title, f.resolution, f.external, f.severity, f.decision from review_findings f join reviews r on r.id = f.review_id     where r.code_run_id in (${…}) and f.checked_r |
| src/agents/review-fix.ts:38 | findingOf | 动态 | select f.*, r.check_name, r.round, r.code_run_id from review_findings f join reviews r on r.id = f.review_id where f.id = ? and r.code_run_id in (${…}) |
| src/agents/review-fix.ts:205 | ownerDecisions | 动态 | select f.*, r.check_name, r.round, r.code_run_id from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${…}) and f.decision in ('later', 'wontfix') or |
| src/agents/review-sync.ts:185 | refreshThreads | 动态 | select f.*,r.code_run_id origin,coalesce(u.user_id,'owner') runUser,u.space_id space,o.kind,i.space_id itemSpace,i.user_id itemUser   from review_findings f join reviews r on r.id= |
| src/agents/review-sync.ts:205 | resolvable | 动态 | select f.*,r.code_run_id origin,coalesce(u.user_id,'owner') runUser,u.space_id space,o.kind,i.space_id itemSpace,i.user_id itemUser   from review_findings f join reviews r on r.id= |
| src/agents/review-sync.ts:229 | reviewResolutionChanged | 动态 | select f.*,r.code_run_id origin,coalesce(u.user_id,'owner') runUser,u.space_id space,o.kind,i.space_id itemSpace,i.user_id itemUser   from review_findings f join reviews r on r.id= |
| src/agents/review.ts:492 | reviewsOf | 动态 | select * from reviews where code_run_id in (${…}) order by round, created_at |
| src/agents/review.ts:494 | reviewsOf | 动态 | select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (${…}) order by f.id |
| src/agents/run-scope.ts:232 | hasRunningInScope | 动态 | select 1 from run_scope a     join run_scope b on ${…}     join runs r on r.id = b.run_id join runs self on self.id = a.run_id     where a.run_id = ? and a.kind != 'run' and b.run_ |
| src/agents/runs.ts:207 | reviewRounds | 动态 | select * from runs where id in (select value from json_each(?))${…} |
| src/agents/runs.ts:216 | reviewRounds | 动态 | select parent_id,id,status,title from runs where kind='review' and parent_id in (select value from json_each(?))${…} order by created_at |
| src/agents/runs.ts:297 | runAis | 动态 | select ${…} profile, json_extract(ai, '$.model') model, count(*) n from runs       where created_at > ? and ${…} is not null ${…} group by profile, model |
| src/agents/runs.ts:465 | runningFor | 动态 | select count(*) n from runs where status = 'running' and kind in (${…}) and coalesce(user_id, 'owner') = ? |
| src/agents/runs.ts:605 | queueReason | 动态 | select count(*) n from runs where status = 'running' and ${…} |
| src/agents/runs.ts:606 | queueReason | 动态 | select count(*) n from runs where status = 'queued' and ${…} and created_at < ? and (not_before is null or not_before <= ?) |
| src/agents/sandbox-data.ts:35 | sandboxData | 动态 | select id, space_id, run_id from run_artifacts${…} |
| src/agents/sandbox-data.ts:50 | sandboxData | 动态 | select distinct f.name, v.file variant       from stored_file_refs f join sources on sources.id=f.target join spaces s on s.id=sources.space_id       left join file_variants v on v |
| src/agents/supervisor.ts:140 | waitingTaskQuestions | 动态 | with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (   select id from runs where lane=?   union select r.id from  |
| src/agents/supervisor.ts:150 | supervisorRounds | 动态 | with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (   select id from runs where lane=?   union select r.id from  |
| src/agents/supervisor.ts:161 | supervisorHours | 动态 | with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (   select id from runs where lane=?   union select r.id from  |
| src/agents/supervisor.ts:170 | supervisorUsage | 动态 | with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (   select id from runs where lane=?   union select r.id from  |
| src/agents/supervisor.ts:184 | supervisorFacts | 动态 | with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as (   select id from runs where lane=?   union select r.id from  |
| src/agents/task-types.ts:25 | listTaskTypes | 动态 | select * from task_types ${…} order by created_at |
| src/agents/threads.ts:369 | listThreads | 动态 | select c.*, (select count(*) from messages m where m.conversation_id = c.id) messages from conversations c ${…} order by c.updated_at desc limit ? |
| src/agents/tools.ts:943 | handler | 动态 | select id, uri, title, text, kind, captured_at, updated_at, ${…} level, coalesce(json_extract(meta,'$.date'), captured_at) as date from sources where ${…} order by date |
| src/agents/tools.ts:974 | handler | 动态 | select m.id, m.kind, m.subject, m.content, m.valid_from from memories m where ${…} ${…} and (${…}) limit 60 |
| src/agents/tools.ts:1202 | lookup | 动态 | select y.id, y.source_id, y.space_id, s.uri, y.qname, y.kind, y.line_start, y.line_end, y.signature from symbols y join sources s on s.id = y.source_id where y.${…} = ? ${…} and s. |
| src/agents/tools.ts:1218 | handler | 动态 | ${…} where r.to_source_id = ? and r.to_qname = ? and r.kind = 'call' and s.deleted_at is null limit 40 |
| src/agents/tools.ts:1219 | handler | 动态 | ${…} where r.source_id = ? and r.from_qname = ? and r.kind = 'call' order by r.line limit 60 |
| src/agents/tools.ts:1220 | handler | 动态 | ${…} where r.to_source_id = ? and r.kind = 'import' and s.deleted_at is null limit 30 |
| src/agents/tools.ts:1230 | handler | 动态 | ${…} where r.to_name = ? and r.kind = 'call' and r.to_qname is null ${…} and s.deleted_at is null limit 40 |
| src/agents/tools.ts:2281 | handler | 动态 | select parent_id, count(*) n from items where parent_id in (${…}) and (? is null or space_id in (select value from json_each(?))) and status not in ('done','cancelled','expired','c |
| src/agents/tools.ts:4467 | larkPost | 动态 | select 1 from lark_people where ${…}user_id = ? |
| src/agents/tools.ts:4469 | nameOf | 动态 | select name from lark_people where ${…}user_id = ? limit 1 |
| src/agents/tools.ts:6524 | requesterOf | 动态 | select json_extract(meta, '$.askerId') id, json_extract(meta, '$.asker') name from messages where id in (${…}) and role = 'user' and json_extract(meta, '$.askerId') is not null ord |
| src/agents/tools.ts:7735 | handler | 动态 | select json_extract(meta, '$.asker') asker from messages where id in (${…}) and role = 'user' |
| src/agents/turn-focus.ts:71 | changes | 动态 | select at,type,summary,status,due from item_changes where item_id in (select value from json_each(?)) and noise=0     and ${…} order by at desc,id desc limit ? |
| src/agents/work-board.ts:222 | current | 动态 | select * from agent_work_tasks where id=? and run_id=? and status in ${…} |
| src/agents/work-state.ts:84 | mergePersonCards | 动态 | select cli_open_id from lark_people where name = ? and cli_open_id is not null${…} |
| src/auth/audit-view.ts:182 | auditRows | 动态 | select id, at, actor, action, target, detail from audit_events where ${…} order by id desc limit ? |
| src/auth/permissions.ts:150 | can | 动态 | select space_id from ${…} where id=? |
| src/auth/routes.ts:724 | locate | 动态 | select space_id from ${…} where id=? |
| src/auth/stored-files.ts:30 | storedFileReadable | 动态 | select 1 from stored_file_uploads where user_id=? and name in (${…}) limit 1 |
| src/auth/stored-files.ts:32 | storedFileReadable | 动态 |      with names as (${…}), refs as (       select origin,ref,target from stored_file_refs where name in (select name from names)     ), chats as (       select ref id from refs whe |
| src/auth/visibility.ts:76 | readableSourceIds | 动态 | select sources.id from sources join spaces on spaces.id=sources.space_id     where sources.id in (select value from json_each(?)) and ${…}     ${…}     and ((coalesce(json_extract( |
| src/browser/watch-results.ts:21 | recordBrowserWatchResult | 动态 | update browser_watches set last_result=json_set(?,       '$.notified',json(case when ? or json_extract(last_result,'$.notified') then 'true' else 'false' end),       '$.handedToAss |
| src/browser/watches.ts:109 | listBrowserWatches | 动态 | select ${…} from browser_watches w left join rules r on r.id=w.rule_id     where w.user_id=? ${…}     ${…} order by w.created_at,w.id limit 50 |
| src/channels/lark-actions.ts:75 | mayAct | 动态 | select cli_open_id, bot_open_id, user_id from lark_people where ${…}user_id = ? limit 1 |
| src/channels/lark-bot-history.ts:82 | readChatHistory | 动态 | select message_id, line, source_id from lark_message_lines where message_id in (${…}) |
| src/channels/lark-code-progress.ts:526 | recover | 动态 | select a.id, json_extract(a.output,'$.codeChain') chain, json_extract(a.output,'$.codeProgress') progress,   l.id last, l.status, json_extract(l.output,'$.verdict') verdict, json_e |
| src/channels/lark-code-progress.ts:526 | recover | 动态 | ${…} and a.id in (select value from json_each(?)) |
| src/channels/lark-docs.ts:1060 | startRefresh | 动态 | select id from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'        ${…} ${…} ${…} order by updated_at desc limit ? |
| src/channels/lark-knowledge.ts:352 | scoutTask | 动态 | ${…} where discovered_at is not null and status = 'mapped' |
| src/channels/lark-meetings.ts:122 | update | 动态 | update lark_meetings set ${…}, updated_at = ? where meeting_id = ? |
| src/channels/lark-meetings.ts:295 | ownerJoinedMeeting | 动态 | select * from lark_meetings where meeting_id = ? and status in ${…} |
| src/channels/lark-meetings.ts:691 | groupMeetingStarted | 动态 | select 1 from lark_meetings where meeting_no = ? and (status in ${…} or started_at > ?) |
| src/channels/lark-mentions.ts:85 | talkAround | 动态 | select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${…} and create_ms <= ? order by create_ms desc limit ? |
| src/channels/lark-mentions.ts:86 | talkAround | 动态 | select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${…} and create_ms > ? order by create_ms limit 5 |
| src/channels/lark-mentions.ts:143 | handedLines | 动态 | select l.source_id, l.line from handled_messages h join lark_message_lines l on l.message_id = h.message_id         where h.channel = ? and h.at > ? and l.source_id in (${…}) order |
| src/channels/lark-messages.ts:520 | missingResources | 动态 | select message_id, content, raw_content, msg_type, resources from lark_messages where (content like '%img_%' or content like '%file_%' or raw_content like '%key%' or resources != ' |
| src/channels/lark-messages.ts:532 | missingResources | 动态 | select text from sources where kind = 'chat' and deleted_at is null${…} |
| src/channels/lark-people.ts:43 | rememberPerson | 动态 | select rowid as id, * from lark_people where ${…} = ? |
| src/channels/lark-people.ts:86 | peopleByCliIds | 动态 | select * from lark_people where cli_open_id in (${…}) |
| src/channels/listen-assist.ts:46 | lastMoved | 动态 | select max(updated_at) at from items where id in (${…}) |
| src/channels/listen-assist.ts:94 | assistDue | 动态 | select 1 from item_changes where item_id in (${…}) and at > ? limit 1 |
| src/channels/listen-cases.ts:83 | nearCases | 动态 | select id, context_id, chat_id, chat_kind, chat_name, settled_at, asker_id, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, created_at  |
| src/channels/listen-coach.ts:140 | submitPlaybook | 动态 | select * from reply_samples where context_id = ? and id in (${…}) |
| src/channels/listen-coach.ts:239 | collectOwnerReplies | 动态 | select message_id, chat_id, parent_id, content, create_ms from lark_messages where sender_kind = 'owner' and parent_id is not null and create_ms > ?        and chat_id in (${…}) or |
| src/channels/listen-first-look.ts:142 | answeredMeanwhile | 动态 | select max(create_ms) ms from lark_messages where message_id in (${…}) |
| src/channels/listen-first-look.ts:171 | dueOf | 动态 | select 1 from messages where conversation_id = ? and run_id = ? and json_extract(meta, '$.externalId') in (${…}) limit 1 |
| src/channels/listen-http.ts:97 | casesOf | 动态 | select id, context_id, source, chat_id, chat_name, chat_kind, asker_name, ask, draft, decision, final, reason, owner_reply, verdict, note, scene, checked, handle_run, created_at, d |
| src/channels/listen-http.ts:109 | memoriesFrom | 动态 | select id from sources where deleted_at is null and (${…}) |
| src/channels/listen-http.ts:111 | memoriesFrom | 动态 | select id, kind, subject, content, created_at, status from memories where status = 'active' and (user_id is null or user_id = 'owner') and exists (select 1 from json_each(memories. |
| src/channels/listen-http.ts:128 | handlingOf | 动态 | select id, kind, status, title, created_at, output from runs where lane in (${…}) and kind in ('ask','item-follow','item-takeover') order by created_at desc limit ? |
| src/channels/listen-http.ts:135 | handlingOf | 动态 | select summary from item_changes where id in (${…}) order by at |
| src/channels/listen-problems.ts:73 | problemsOf | 动态 | select * from listen_problems where context_id = ? ${…} ${…}       order by state = 'closed', updated_at desc limit ? |
| src/channels/listen-problems.ts:199 | newLines | 动态 | select m.message_id, m.sender_name, m.sender_kind, m.content, m.create_ms from lark_messages m       where m.chat_id = ? and m.create_ms > ? and m.sender_kind in ('user','owner') $ |
| src/channels/owner-notification-knowledge.ts:39 | ownerMessages | 动态 | select m.id, json_extract(m.meta,'$.externalId') ext, m.conversation_id, m.text, m.created_at      from messages m join conversations c on c.id=m.conversation_id      where c.user_ |
| src/channels/watch-trial.ts:533 | noteQuiet | 动态 | select text, meta from messages where conversation_id = ? and id in (${…}) order by created_at |
| src/core/db.ts:809 |  | 历史初始化 | ${…}     create table pull_aliases(table_name text not null, remote_key text not null, local_key text not null,       primary key(table_name, remote_key));    |
| src/core/db.ts:964 |  | 历史初始化 |    alter table sources add column node_level text;   alter table sources add column node_level_by text;   create table source_node_levels (     space_id text not null,     node_key |
| src/core/db.ts:2319 |  | 历史初始化 | alter table metrics add column why text not null default '';    alter table metrics add column plan_ref text;    alter table metrics add column defined_by text not null default 'ag |
| src/core/db.ts:2340 |  | 历史初始化 |  create table stored_file_refs(origin text not null, ref text not null, name text not null, target text not null,   primary key(origin,ref,name,target)) without rowid; create index |
| src/core/db.ts:2341 |  | 历史初始化 |  drop view file_refs_sources; create view file_refs_sources as ${…}; insert or replace into stored_file_backfill select 'sources',0,max(rowid) from sources having max(rowid)>0; |
| src/core/db.ts:2342 |  | 历史初始化 | create index if not exists notifications_pushed_message on notifications(json_extract(context,'$.pushed.messageId'));    create index if not exists notifications_lark_message on no |
| src/core/db.ts:2343 |  | 历史初始化 | create index if not exists metric_points_series_at on metric_points(metric_id,dims,at); |
| src/core/db.ts:2348 |  | 历史初始化 | ${…}    create index if not exists asks_deferred on asks(json_extract(context,'$.deferredUntil')) where status='pending' and json_extract(context,'$.deferredUntil') is not null;    |
| src/core/db.ts:2363 |  | 历史初始化 | create table member_capability_overrides (     user_id text not null references users(id), capability text not null,     scope_kind text not null check(scope_kind in ('global','spa |
| src/core/db.ts:2378 |  | 历史初始化 | alter table item_changes add column source_key text;    alter table item_changes add column sources text;    alter table item_changes add column added text;    create unique index  |
| src/core/db.ts:2427 |  | 历史初始化 | create index flow_signal_stage on flow_signals(item_id,stage_id,type,id desc);    create index flow_signal_age on flow_signals(at);    create index doing_flow_stages on item_stages |
| src/core/db.ts:2500 |  | 历史初始化 |    alter table listen_contexts add column user_id text not null default 'owner';   create table situation_instances (     id text primary key, context_id text not null, user_id tex |
| src/core/db.ts:2509 |  | 历史初始化 | alter table situation_instances add column chat_id text; |
| src/core/db.ts:2510 |  | 历史初始化 | update rules set name = substr(name, 4) where json_extract(origin,'$.kind') = 'situation' and name like '情境：%' and length(name) > 3; |
| src/core/db.ts:2511 |  | 历史初始化 | create table plugin_hook_deliveries (    id text primary key, plugin text not null, name text not null,    key text, key_until integer, received_at integer not null,    status text |
| src/core/db.ts:2512 |  | 历史初始化 | alter table plugin_hook_deliveries add column body_hash text; |
| src/core/db.ts:2513 |  | 历史初始化 | update runs set trigger = json_set(trigger,'$.by.key','name:持续跟进','$.by.name','持续跟进'), trigger_by = 'name:持续跟进' where trigger_by = 'name:情境';   update messages set meta = json_set( |
| src/core/db.ts:2606 |  | 历史初始化 | create table pulled_repositories (   space_id text not null references spaces(id) on delete cascade,   checkout text not null, primary key(space_id, checkout) ); |
| src/core/db.ts:2635 |  | 历史初始化 | create index sources_uri_browser on sources(uri collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null;    create index sources_page_url on sou |
| src/core/db.ts:2831 |  | 历史初始化 | alter table situation_instances add column watch text not null default '[]'; |
| src/core/db.ts:3098 |  | 历史初始化 | drop trigger asks_${…}_${…};       create trigger asks_${…}_${…} after ${…} on ${…} begin         delete from ask_vectors where target_type='${…}' and target_id=new.id and ask not  |
| src/core/db.ts:3237 | openDb | 历史初始化 | create index if not exists metric_points_series_at on metric_points(metric_id,dims,at); |
| src/core/db.ts:3239 | openDb | 历史初始化 | pragma user_version = ${…} |
| src/core/db.ts:3259 | tx | 动态 | ${…} |
| src/core/db.ts:3351 | sqliteAll | 动态 | ${…} |
| src/core/db.ts:3354 | sqliteOne | 动态 | ${…} |
| src/core/db.ts:3357 | sqliteRun | 动态 | ${…} |
| src/core/db.ts:3359 | sqliteExec | 动态 | ${…} |
| src/core/handling.ts:161 | handlingOfLines | 动态 | select distinct message_id from handled_messages where message_id in (${…}) and channel not like 'lark-bot%' |
| src/core/handling.ts:162 | handlingOfLines | 动态 | select distinct key from rule_handled where key in (${…}) |
| src/core/handling.ts:179 | yieldsOf | 动态 | select * from handled_messages where message_id in (${…}) and channel like 'yield:%' order by at desc limit ? |
| src/core/health.ts:102 | addPoints | 动态 | insert into metric_points(metric_id,at,value,dims,note,run_id,created_at) values(?,?,?,?,null,null,?)         on conflict(metric_id,at,dims) do update set value = ${…}, created_at  |
| src/core/health.ts:188 | rows | 动态 | select at, dims, value from metric_points where metric_id = ? and at >= ? and length(at) ${…} order by at |
| src/core/holidays.ts:27 | holidayYear | 动态 | select source_key,date,off,name from holiday_days where source_key in (${…}) and date>=? and date<? order by date |
| src/core/holidays.ts:34 | holidayYear | 动态 | select source_key from holiday_fetches where source_key in (${…}) and year=? and fetched_at is not null |
| src/core/incidents.ts:62 | listIncidents | 动态 | select id,area,code,severity,message,fingerprint,run_id runId,space_id spaceId,user_id userId,     detail,count,first_at firstAt,last_at lastAt from incidents ${…}     order by las |
| src/core/mesh-write.ts:124 | flushOutbox | 动态 | select id, peer, space, tool, args from fed_outbox where status = 'waiting' ${…} order by created_at limit 200 |
| src/core/notify.ts:341 | lookup | 动态 | select name from listen_contexts where id = ?${…} |
| src/core/notify.ts:342 | lookup | 动态 | select title name from items where id = ?${…} |
| src/core/notify.ts:343 | lookup | 动态 | select title name from runs where id = ?${…} |
| src/core/notify.ts:616 | markReadIds | 动态 | update notifications set read_at = ? where read_at is null and id in (${…}) |
| src/core/notify.ts:640 | takeDeferred | 动态 | update notifications set context = json_remove(context, '$.deferred') where id in (${…}) |
| src/core/peer-exec.ts:116 | count | 动态 | ${…} |
| src/core/peer-exec.ts:767 | run | 动态 | ${…} |
| src/core/run-trigger.ts:109 | triggerers | 动态 | select case when trigger_by = 'user:owner' then trigger_by else 'name:' \|\| coalesce(json_extract(trigger, '$.by.name'), trigger_by) end key,        max(json_extract(trigger, '$.b |
| src/core/shares.ts:223 | shareReview | 动态 | select severity, title, detail, suggestion, file_path, line, state, merged_into, decision, decision_note, resolution from review_findings where review_id in (${…}) and merged_into  |
| src/core/space-candidates.ts:133 | relationCandidates | 动态 | select s.space_id, s.uri, s.text from sources s join spaces p on p.id = s.space_id       where p.root_path is not null and s.deleted_at is null and (${…}) |
| src/core/spaces.ts:282 | spaceContent | 动态 | pragma table_info("${…}") |
| src/core/spaces.ts:283 | spaceContent | 动态 | select count(*) n from "${…}" where space_id = ? |
| src/core/users.ts:288 | listApiTokens | 动态 | select user_id, label, created_at, last_used_at from api_tokens${…} order by created_at |
| src/data/definitions.ts:60 | entries | 动态 | select id, space_id, uri, title, text, updated_at from sources where kind = 'work' and deleted_at is null and uri like 'work/${…}/%'     ${…} order by uri |
| src/data/http.ts:54 | registerMetricRoutes | 动态 | select id,title from sources where id in (select value from json_each(?))       and deleted_at is null and ${…} and (? is null or space_id in (select value from json_each(?)))      |
| src/data/http.ts:86 | registerMetricRoutes | 动态 | select id, title, uri, space_id, meta, updated_at, instr(text, '```chart') > 0 charts from sources        where kind = 'work' and deleted_at is null and ${…} ${…} and (uri like 'wo |
| src/data/http.ts:118 | registerMetricRoutes | 动态 | select * from distill_nominations ${…} order by updated_at desc limit ? |
| src/data/metrics.ts:272 | metricPoints | 动态 | select at, value, dims, note, run_id from metric_points where metric_id = ? ${…} ${…} order by at desc limit ? |
| src/data/metrics.ts:627 | metricDecisions | 动态 | select * from metrics where defined_by = 'agent' and ((status = 'dropped' and dropped_at > ?) or (status != 'dropped' and confirmed_at > ?)) ${…}      order by coalesce(dropped_at, |
| src/data/metrics.ts:642 | metricLessons | 动态 | select count(*) n from metrics where status = 'proposed' ${…} |
| src/data/omem-usage.ts:74 | take | 动态 | ${…} |
| src/designs/changes.ts:47 | roundsOf | 动态 | select id, ${…} visible from runs where kind='code'       and (id=? or json_extract(input,'$.continueFrom')=?) order by created_at |
| src/designs/changes.ts:152 | findingsBy | 动态 | select f.design_decision d, f.state, f.decision from review_findings f join reviews r on r.id = f.review_id     where r.code_run_id in (${…}) and f.design_decision is not null |
| src/designs/store.ts:110 | listDesigns | 动态 | select * from designs ${…} order by updated_at desc, rowid desc limit ? |
| src/evals/cases.ts:429 | listCases | 动态 | select * from eval_cases where ${…} order by created_at desc limit ? |
| src/evals/cases.ts:474 | updateCase | 动态 | update eval_cases set ${…}, updated_at = ? where id = ? |
| src/flows/blocker-facts.ts:26 | itemFacts | 动态 | select * from (     select coalesce(json_extract(c.added,'$[#-1].at'),c.at) at, substr(c.summary,1,300) summary, c.refs, c.origin='owner' owner, null source, null space       from  |
| src/flows/blocker-facts.ts:92 | itemFacts | 动态 | select msg.created_at at, '本人在其他会话' \|\| case when c.title='' then '' else '「' \|\| substr(c.title,1,45) \|\| '」' end \|\| '说：' \|\| substr(msg.text,1,200) summary,     json_array( |
| src/flows/engine.ts:1473 |  | 动态 | select 1 from item_stage_log where item_id=? and at>=? and id>?     and event='reopen' and stage_id in (${…}) limit 1 |
| src/flows/engine.ts:1525 | stageShots | 动态 | select id, sha from run_artifacts where id in (${…}) |
| src/flows/follow.ts:147 | reconcileChatLines | 动态 | ${…} |
| src/flows/http.ts:19 | currentStages | 动态 |      select * from (select f.item_id, i.title, i.space_id, coalesce(i.user_id,'owner') user_id, i.due_at,       f.flow_id, json_extract(f.definition,'$.name') flow_name, f.round,   |
| src/flows/objects.ts:26 | latestCodeWork | 动态 | select id from runs where id in (${…}) and (json_extract(output,'$.discardedAt') is not null or json_extract(output,'$.supersededBy') is not null) |
| src/flows/objects.ts:67 | codeWorkSettledAt | 动态 | select max(finished_at) at from runs where finished_at is not null and (id in (${…}) or parent_id in (${…})) |
| src/flows/reconcile.ts:340 | reconcileReminder | 动态 | select json_extract(context,'$.action') action from asks where status='pending' and ${…}     and json_extract(context,'$.startedAt')=? and json_extract(context,'$.key')=? limit 1 |
| src/flows/review.ts:241 | listReviews | 动态 | select r.*,i.space_id from item_flow_reviews r join items i on i.id=r.item_id     where r.user_id=?${…}${…} order by r.ended_at desc limit 200 |
| src/insights/insights.ts:95 | context | 动态 | select ${…} from runs indexed by runs_insights where created_at >= ? and created_at < ? |
| src/insights/insights.ts:342 | deliverySection | 动态 | select ${…} from runs indexed by runs_insights where created_at >= ? and kind = 'code' |
| src/insights/insights.ts:448 | studySection | 动态 | select ${…} from runs where id=? |
| src/insights/insights.ts:700 | insightBreakdown | 动态 | select ${…} from runs where id in (${…}) |
| src/insights/pairing.ts:134 | pairingInsights | 动态 | with turns as materialized (   select id,json_extract(output,'$.pairing.double') double_info from runs indexed by runs_insights where created_at>=? and created_at<? and kind='ask'  |
| src/insights/search-funnel.ts:50 | searchMissSummary | 动态 | with ${…} select count(*) searches, coalesce(sum(opened = '[]' and opened_other = 0),0) unopened,     count(distinct run_id) runs, (select count(*) from miss_runs) unopenedRuns fro |
| src/insights/search-funnel.ts:52 | searchMissSummary | 动态 | with ${…} select count(*) total, coalesce(sum(outcome = 'unfinished'),0) unfinished,     coalesce(sum(corrections > 0),0) corrected, coalesce(sum(supplements > 0),0) supplement fro |
| src/insights/search-funnel.ts:61 | searchMisses | 动态 | with ${…} select id, run_id runId, query, at, run_id in (select run_id from miss_runs) wholeRun     from logs where opened = '[]' and opened_other = 0 order by at desc, id limit :l |
| src/items/assigned-sweep.ts:43 | syncAssigned | 动态 | select i.id,s.uri,json_extract(s.meta,'$.url') url,i.title,i.due_at dueAt,i.space_id space,s.space_id sourceSpace ${…}       and i.status in ('open','waiting','snoozed','expired')  |
| src/items/assigned-sweep.ts:51 | syncAssigned | 动态 | select i.id,s.space_id,json_extract(s.meta,'$.url') url ${…} and s.uri=? order by i.created_at,i.id limit 1 |
| src/items/assigned-sweep.ts:79 | syncAssigned | 动态 | select i.id ${…} and s.uri=? order by i.created_at,i.id limit 1 |
| src/items/assigned-sweep.ts:94 | assignedForToday | 动态 | select i.id,i.title,i.due_at from items i where i.user_id=?     and i.status in ('open','waiting','snoozed') and i.due_at is not null and exists(       select 1 from json_each(i.so |
| src/items/assigned-sweep.ts:103 | notifyAssignedSweep | 动态 | select i.id,i.title,i.due_at from item_events e join items i on i.id=e.item_id     where e.run_id=? and e.kind='created' and i.user_id=? and i.status in ('open','waiting','snoozed' |
| src/items/auto-cases.ts:99 | itemCases | 动态 | select id, ask, decision, reason, asker_name, decided_at, final from reply_samples where source = 'item' and decided_at > ? ${…} order by decided_at desc limit 200 |
| src/items/auto.ts:49 | citesOwner | 动态 | select 1 from messages where id = ? and role = 'user' and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null and json_extract(meta, '$.wake') is null |
| src/items/auto.ts:165 | sameAutoItem | 动态 | select id, title, status from items where user_id = ? ${…} and (status = 'candidate' or (status = 'cancelled' and closed_at > ? and id in (select final from reply_samples where sou |
| src/items/auto.ts:215 | pendingCandidates | 动态 | select id from items where user_id = ? and status = 'candidate' ${…} order by created_at desc limit ? |
| src/items/auto.ts:247 | itemLessons | 动态 | select coalesce(sum(decision = 'sent'), 0) kept, coalesce(sum(decision = 'dropped'), 0) dropped from reply_samples where source = 'item' and decided_at > ? ${…} |
| src/items/deadline-check.ts:58 | queueDeadlineCheck | 动态 | select id from items where status in ('open','waiting','snoozed') and due_at is not null       and ${…} > ? and ${…} < ? and created_at < ?       order by ${…}, priority, id |
| src/items/expiry.ts:166 | recentFindings | 动态 | select ${…} from source_findings where item_id in (select value from json_each(?)) and kind != 'info' and superseded_at is null and retracted = 0       order by created_at desc, id |
| src/items/expiry.ts:176 | recentFindings | 动态 | select ${…}, thread_id from source_findings where chat_id = ? and item_id is null and kind != 'info' and superseded_at is null and retracted = 0 and created_at >= ?         order b |
| src/items/lines.ts:288 | decideNext | 动态 | select 1 from item_next where status = 'open' and id in (${…}) |
| src/items/member-work.ts:121 | changesOf | 动态 | select ${…} from item_changes c join items i on i.id = c.item_id     where c.item_id in (select value from json_each(?)) and c.noise = 0 and c.status in ('noted','confirmed') order |
| src/items/member-work.ts:190 | memberOverview | 动态 | select i.id from items i where coalesce(i.user_id,'owner')='owner' and i.parent_id is null and i.status='open'       and i.space_id in (select value from json_each(?)) and ${…} ord |
| src/items/member-work.ts:192 | memberOverview | 动态 | select i.id from items i where i.id in (select value from json_each(?)) and ${…} |
| src/items/notice.ts:74 | busyElsewhere | 动态 | select r.id, r.kind from runs r join run_scope s on s.run_id = r.id       where (${…}) and r.id != ? and r.status in ('queued','running')         and (r.kind = 'mention' or (r.kind |
| src/items/notice.ts:84 | busyElsewhere | 动态 | select r.id from runs r where r.status = 'queued' and r.kind = 'mention' and r.id != ?       and exists (select 1 from json_each(r.input, '$.messageIds') j where j.value in (${…})) |
| src/items/pending.ts:57 | pendingMetrics | 动态 | select m.id,m.name,coalesce(m.why,'') why,coalesce(m.unit,'') unit,i.id itemId,m.created_at at,coalesce(m.query,'') q from metrics m left join listen_contexts l on l.id=m.context_i |
| src/items/pending.ts:74 | pendingProfileProposals | 动态 | select p.id,p.target,p.kind,p.title,coalesce(p.reason,'') reason,p.created_at at,p.expiry_notice_at noticedAt,p.body     from profile_proposals p left join runs r on r.id=p.run_id  |
| src/items/pending.ts:94 | pendingView | 动态 | select a.*, i.id itemId, coalesce(json_extract(a.context,'$.deadline'),json_extract(a.context,'$.expiresAt')) deadline      from asks a left join runs r on r.id=coalesce(a.run_id,j |
| src/items/pending.ts:130 | pendingView | 动态 | select i.id itemId, i.title, json_extract(f.definition,'$.name') flowName, s.stage_id stageId,        json_extract(d.value,'$.name') name, s.state, s.since, s.ask_id askId      fro |
| src/items/pending.ts:142 | pendingView | 动态 | select ${…} from item_changes c join items i on i.id=c.item_id     where c.status='asked' and ${…} and ${…}     and (c.ask_id is null or c.ask_id not in (select value from json_eac |
| src/items/pending.ts:148 | pendingView | 动态 | select p.id,p.item_id itemId,p.note,p.created_at at from item_update_proposals p join items i on i.id=p.item_id      where p.status='pending' and p.user_id=? and ${…} and ${…} and  |
| src/items/pending.ts:155 | pendingView | 动态 | , ancestors(seed,id,title,parent,depth) as (     select i.id,i.id,i.title,i.parent_id,0 from json_each(?) seed join items i on i.id=seed.value     union all select a.seed,i.id,i.ti |
| src/items/pending.ts:168 | pendingView | 动态 | select purpose,max(at) at,count(*) count from (       select c.purpose,c.created_at at from card_interactions c left join runs r on r.id=c.run_id left join conversations t on t.id= |
| src/items/places.ts:38 | placesOfRun | 动态 | select id from conversations where channel like 'lark%' and status='active' and external_id in (?,?)       ${…} order by external_id=? desc, updated_at desc limit ? |
| src/items/places.ts:42 | placesOfRun | 动态 | select id from sources where uri=? and kind='chat' and deleted_at is null and ${…}       ${…} order by updated_at desc limit 1 |
| src/items/req-tests.ts:85 | pruneTest | 动态 | select * from req_tests where ${…} and file = ? and name = ? and pruned = 0 and artifacts != '[]' order by at desc, id desc |
| src/items/req-tests.ts:105 | testsOf | 动态 | select * from req_tests where node_id in (${…}) order by at desc, id desc |
| src/items/requirements.ts:93 | reqTree | 动态 | select * from req_nodes where space_id = ? ${…} order by seq, created_at |
| src/items/requirements.ts:293 | saveReqs | 动态 | select max(seq) m from req_nodes where space_id = ? and parent_id ${…} |
| src/items/requirements.ts:435 | ownerCorrections | 动态 | select v.*, q.space_id, q.kind, (select title from req_nodes p where p.id = q.parent_id) parent from req_versions v join req_nodes q on q.id = v.node_id      where ${…} and ((v.by  |
| src/items/store.ts:323 | dueReminders | 动态 | select * from items where status in ('open','waiting','snoozed') and remind_at is not null and ${…} <= ? |
| src/items/today.ts:134 | duePart | 动态 | select id, title, due_at from items where coalesce(user_id,'owner') = ? and status in ('open','waiting') and kind != 'line' and due_at is not null and ${…} <= ?       order by ${…} |
| src/items/work-http.ts:158 | workActivities | 动态 | select ${…}, i.space_id from item_changes c join items i on i.id = c.item_id       where coalesce(i.user_id,'owner') in (?, ?) and c.at >= ? and c.at < ?         ${…}         ${…}  |
| src/items/work.ts:85 | itemWork | 动态 | select id, coalesce(json_extract(input, '$.continueFrom'), id) root_id,     space_id, status, title, created_at, finished_at,     json_object('branches', json_extract(input, '$.bra |
| src/items/work.ts:100 | itemWork | 动态 | select r.code_run_id id, count(*) n from review_findings f join reviews r on r.id = f.review_id     where r.code_run_id in (${…}) and f.state in ('open', 'accepted') and f.severity |
| src/items/work.ts:102 | itemWork | 动态 | select distinct parent_id from runs where kind = 'review' and status in ('queued', 'running') and parent_id in (${…}) |
| src/learn/cards.ts:99 | listCards | 动态 | select * from cards ${…} order by created_at desc limit 1000 |
| src/memory/folders.ts:34 | listFolders | 动态 | select space_id, folder, count(*) n from memories where status = 'active' and folder != '' and ${…} group by space_id, folder |
| src/memory/passive.ts:49 | nearMemories | 动态 | select id, embedding from memories where ${…} |
| src/memory/quality.ts:196 | unreviewedMemories | 动态 | select id from memories where status = 'active' and created_by = 'agent' and reviewed_at is null ${…} order by created_at limit ? |
| src/memory/store.ts:300 | memoryTags | 动态 | select j.value tag, count(*) n from memories, json_each(memories.tags) j where status = 'active' ${…} group by j.value order by n desc limit 100 |
| src/memory/store.ts:308 | memorySubjects | 动态 | select subject, count(*) n from memories where status = 'active' ${…} and subject != '' group by subject order by n desc limit 200 |
| src/mentions/mentions.ts:216 | ingestPending | 动态 | select 1 from runs where kind = 'ingest' and status in ('queued','running') and created_at <= ?       and exists (select 1 from json_each(runs.input, '$.sourceIds') j where j.value |
| src/mentions/mentions.ts:346 | recentOfSender | 动态 | select id, status from runs where kind = 'agent' and json_extract(input, '$.mention.chatId') = ? and coalesce(json_extract(input, '$.mention.topicId'), '') = ?        and json_extr |
| src/mentions/triage.ts:88 | itemLines | 动态 | select id, title, kind, status, detail, source_refs, space_id, updated_at from items where user_id = ? and status in ('open','waiting','snoozed')${…} order by updated_at desc limit |
| src/mocks/proposals.ts:126 | listProposals | 动态 | select ${…} from mock_proposals where set_id=? and status='pending' and id>? order by id limit 100 |
| src/mocks/proposals.ts:131 | listConversationProposals | 动态 | select ${…} from mock_proposals where conversation_id=? and status='pending'     ${…} ${…}     order by id limit 100 |
| src/mocks/proposals.ts:137 | proposalRow | 动态 | select ${…},space_id space,changes,guards,result from mock_proposals where id=? and set_id=? |
| src/mocks/sites.ts:43 | lookup | 动态 | with candidates as (${…}), ranked as (          select c.space,r.id repo,c.host,c.pathPrefix,c.environment,            dense_rank() over (order by h.key,length(rtrim(coalesce(c.pat |
| src/mocks/store.ts:48 | getMockSet | 动态 | select ${…},content,updated_by updatedBy,updated_at updatedAt     from mock_sets where id=? and status='active' |
| src/mocks/store.ts:66 | listMockSets | 动态 | select ${…} from mock_sets where ${…} order by id limit 100 |
| src/plugins/hook-inbox.ts:36 | makeRoom | 动态 | delete from plugin_hook_deliveries where rowid in (     select rowid from plugin_hook_deliveries where status in ${…} and coalesce(key_until,0)<=? order by received_at,rowid limit  |
| src/plugins/settings.ts:53 | spaceOptions | 动态 | select id as value, name as label from spaces where kind != 'worktree'     ${…}     ${…} order by name, id |
| src/plugins/store.ts:62 | list | 动态 | select key, data, space_id, created_at, updated_at from plugin_records where ${…} order by created_at desc, key desc limit ? |
| src/remote/demos.ts:212 | ownerLarkMessages | 动态 | select message_id, chat_id, thread_id, content, create_ms from lark_messages         where chat_id in (${…}) and create_ms >= ? and create_ms <= ? and sender_kind = 'owner'         |
| src/remote/grants.ts:14 | grantsFor | 动态 | select ${…} ${…} where g.session_id in (select value from json_each(?))     and (g.user_id=? or g.session_id in (select value from json_each(?)))     and g.revoked_at is null and g |
| src/remote/grants.ts:71 | endSessionGrants | 动态 | select ${…} ${…} where g.session_id=? and g.revoked_at is null |
| src/remote/grants.ts:87 | effectiveGrant | 动态 | select ${…} ${…}     left join member_capability_overrides c on c.user_id=u.id and c.scope_kind='global' and c.scope_id=''       and c.capability='remote.'\|\|g.mode and c.revoked= |
| src/remote/grants.ts:102 | changeGrant | 动态 | select ${…} ${…} where g.session_id=? and g.id=? and g.revoked_at is null |
| src/remote/grants.ts:117 | changeGrant | 动态 | select ${…} ${…} where g.session_id=? and g.user_id=? and g.revoked_at is null |
| src/remote/recordings.ts:68 | updateRecording | 动态 | update remote_recordings set ${…} where id = ? |
| src/rules/context.ts:48 | fromStore | 动态 | select message_id, create_ms, sender_name, sender_kind, content, parent_id, thread_id from lark_messages where chat_id = ? and ${…} and sender_kind != 'system' order by create_ms d |
| src/rules/engine.ts:353 | testRule | 动态 | select message_id, chat_id, thread_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions from lark_messages      where create_ms > ? and sender_kind != 's |
| src/search/asks-backfill.ts:14 | pendingAsks | 动态 | select count(*) n from pages where asks='[]'${…} |
| src/search/asks-backfill.ts:16 | pendingAsks | 动态 | select count(*) n from memories where asks='[]' and status='active'     and (valid_from is null or valid_from<=?) and (valid_to is null or valid_to>?)${…} |
| src/search/browser-context-query.ts:93 | queryBrowserSources | 动态 | ${…} |
| src/search/browser-context-worker.ts:13 | queryBrowserContext | 动态 | ${…} |
| src/search/embedding-index.ts:58 | pendingVectorCount | 动态 | chunks indexed by chunks_unembedded where embedding is null and space_id not like 'wt-%'${…} |
| src/search/embedding-index.ts:59 | pendingVectorCount | 动态 | memories indexed by memories_unembedded where status='active' and embedding is null${…} |
| src/search/embedding-index.ts:60 | pendingVectorCount | 动态 | ask_vectors indexed by ask_vectors_pending where embedding is null and (target_type='page' or exists(select 1 from memories where id=ask_vectors.target_id and status='active'))${…} |
| src/search/embedding-index.ts:75 | vectorCounts | 动态 | chunks indexed by chunks_vector_space where embedding is not null and space_id not like 'wt-%'${…} |
| src/search/embedding-index.ts:76 | vectorCounts | 动态 | memories indexed by memories_embedded where status='active' and embedding is not null${…} |
| src/search/embedding-index.ts:77 | vectorCounts | 动态 | ask_vectors indexed by ask_vectors_embedded where embedding is not null and (target_type='page' or exists(select 1 from memories where id=ask_vectors.target_id and status='active') |
| src/search/embeddings.ts:225 | embedPendingAsks | 动态 | select a.id,a.ask from ask_vectors a indexed by ask_vectors_pending      left join memories m on a.target_type='memory' and m.id=a.target_id      where a.embedding is null and (a.t |
| src/search/embeddings.ts:290 | embeddingStatus | 动态 | select id from spaces where id not like 'wt-%'${…} order by id limit 1000 |
| src/search/present.ts:160 | presentHits | 动态 | select id, text from chunks where id in (${…}) |
| src/search/present.ts:163 | presentHits | 动态 | select id, meta from sources where id in (${…}) |
| src/search/present.ts:165 | presentHits | 动态 | select id, summary, body from pages where id in (${…}) |
| src/search/present.ts:167 | presentHits | 动态 | select id, content from memories where id in (${…}) |
| src/search/read-process.ts:159 | searchRows | 动态 | ${…} |
| src/search/search.ts:256 | hydrateRoute | 动态 | select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, ${…} attention, s.hash        from chunks c join sources s o |
| src/search/search.ts:270 | hydrateRoute | 动态 | select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${…} |
| src/search/search.ts:312 | searchInner | 动态 | select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, ${…} attention, s.hash        from chunks_fts f join chunks  |
| src/search/search.ts:338 | searchInner | 动态 | select y.source_id, y.space_id, y.name, y.qname, y.kind, y.line_start, y.line_end, y.signature, s.uri          from symbols y join sources s on s.id = y.source_id          where lo |
| src/search/search.ts:373 | searchInner | 动态 | select p.id, p.space_id, p.slug, p.title, p.summary, p.body, p.asks from pages_fts f join page_rowids r on r.rowid = f.rowid join pages p on p.id = r.page_id        where pages_fts |
| src/search/search.ts:394 | searchInner | 动态 | select q.id, q.space_id, q.kind, q.title, q.body, q.acceptance from reqs_fts f join req_rowids r on r.rowid = f.rowid join req_nodes q on q.id = r.node_id        where reqs_fts mat |
| src/search/search.ts:415 | searchInner | 动态 | select m.id, m.space_id, m.kind, m.subject, m.content, m.status, m.asks from memories_fts f join memory_rowids r on r.rowid = f.rowid join memories m on m.id = r.memory_id        w |
| src/search/search.ts:437 | searchInner | 动态 | select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, s.deleted_at, ${…} attention, s.hash          from chunks c  |
| src/search/search.ts:471 | searchInner | 动态 | select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${…} |
| src/search/search.ts:578 | rerankHits | 动态 | select id, text from chunks where id in (${…}) |
| src/search/vectors.ts:152 | patch | 动态 | select id, embedding from chunks where space_id = ? and embedding is not null and id in (${…}) |
| src/server/http.ts:850 | startServer | 动态 | select id,title from runs where id in (${…}) limit 100 |
| src/server/http.ts:1397 | startServer | 动态 | select * from conversations where ${…} order by updated_at desc limit 100 |
| src/server/http.ts:1826 | startServer | 动态 | select id, title, space_id, kind from pages ${…} |
| src/server/http.ts:2804 | startServer | 动态 | select distinct f.fixed_by b from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${…}) and f.fixed_by is not null |
| src/server/http.ts:3499 | startServer | 动态 | select c.chat_id chatId, sources.title name, sources.space_id spaceId, c.kind,         case when c.last_time>0 then strftime('%Y-%m-%dT%H:%M:%fZ',c.last_time/1000.0,'unixepoch') en |
| src/server/http.ts:4740 | runContext | 动态 | select text from messages where conversation_id = ? and role = 'user' and id in (${…}) order by created_at |
| src/server/long-tasks-http.ts:36 | registerLongTaskRoutes | 动态 | select id,space_id spaceId,user_id userId,thread_id threadId,item_id itemId,source_kind sourceKind,source_id sourceId,goal,status,       created_at createdAt,updated_at updatedAt f |
| src/situations/awareness.ts:27 | situationOwnerMoves | 动态 | select m.id,json_extract(m.meta,'$.externalId') ext,m.text,m.created_at,c.title,m.conversation_id,       exists(select 1 from item_materials where item_id=? and kind='conversation' |
| src/situations/chat.ts:43 | situationQuestionOfRun | 动态 | select json_extract(m.meta,'$.situationQuestion.messageId') messageId,     json_extract(m.meta,'$.situationQuestion.senderId') senderId,json_extract(m.meta,'$.situationQuestion.top |
| src/situations/marks.ts:24 | situationMarks | 动态 | select seq,instance_id instanceId,context_id contextId,kind,at,data,run_id runId from situation_marks      where context_id=? ${…} ${…} order by at desc,seq desc limit 1000 |
| src/sources/catalog.ts:429 | treeChildren | 动态 | select n.source_id, count(*) n from source_notes n join sources s on s.id = n.source_id     where s.space_id = ? and s.deleted_at is null and ${…} group by 1 |
| src/sources/chat-brief.ts:127 | organizedChats | 动态 | select s.id from sources s where s.kind = 'chat' and s.deleted_at is null and s.space_id in (select value from json_each(?))        and exists (select 1 from source_findings f wher |
| src/sources/chat-brief.ts:131 | organizedChats | 动态 | select count(*) n from sources s where s.kind = 'chat' and s.deleted_at is null and s.space_id in (select value from json_each(?))        and not exists (select 1 from source_findi |
| src/sources/cite-anchors.ts:456 | anchorSummary | 动态 | select holder, state, count(*) as n from cite_anchors where holder in (${…}) and state in ('moved', 'changed', 'gone')${…} group by holder, state |
| src/sources/code-index.ts:207 | delegationOver | 动态 | select count(*) n from runs where status in ('queued','running') and parent_id in (${…}) |
| src/sources/duplicates.ts:49 | findDuplicateDocs | 动态 | select id, space_id, uri, title, json_extract(meta, '$.documentId') document_id, json_extract(meta, '$.token') token, json_extract(meta, '$.wikiNodeToken') node      from sources w |
| src/sources/duplicates.ts:123 | mergePair | 动态 | update or ignore ${…} set source_id = ? where source_id = ? |
| src/sources/duplicates.ts:124 | mergePair | 动态 | delete from ${…} where source_id = ? |
| src/sources/duplicates.ts:136 | mergePair | 动态 | delete from ${…} where source_id = ? |
| src/sources/findings.ts:281 | listFindings | 动态 | select * from source_findings where ${…}${…} order by created_at desc, id desc limit ? |
| src/sources/ingest-homing.ts:190 | named | 动态 | select id, json_extract(meta, '$.chatId') chat from sources where kind = 'chat' and id in (${…}) |
| src/sources/kb-home.ts:142 | rows | 动态 | select s.id, s.space_id, s.uri, s.title, json_extract(s.meta, '$.wikiSpaceId') kb, json_extract(s.meta, '$.wikiNodeToken') node,             json_extract(s.meta, '$.wikiParentNodeT |
| src/sources/profile-coverage.ts:34 | profileCoverage | 动态 | select subject, aspect, updated_at, stale_at, ${…} from profile_facts where superseded_at is null and retracted = 0 |
| src/sources/store.ts:344 | listSources | 动态 | select ${…}, length(text) - length(replace(text, char(10), '')) + 1 as line_count     from sources ${…} order by ${…} limit ? offset ? |
| src/sources/store.ts:345 | listSources | 动态 | select count(*) n from sources ${…} |
| src/sources/store.ts:364 | listSourcePaths | 动态 | select id, kind, uri, title, updated_at as updatedAt from sources where ${…} order by uri limit 200000 |
| src/studies/fixes.ts:46 | fixMinutes | 动态 | with recursive owned(id) as (     select id from runs where id in (${…}) union select r.id from runs r join owned o on r.parent_id=o.id   ) select started_at,finished_at from runs  |
| src/web/research.ts:44 | researchTasks | 动态 | select * from web_research_tasks where user_id=? and created_at<?     ${…} order by created_at desc limit ? |
| src/wiki/checks.ts:87 | sameElsewhere | 动态 | select id, space_id from sources where space_id in (${…}) and hash = ? and deleted_at is null |
| src/wiki/checks.ts:88 | sameElsewhere | 动态 | select id, space_id from sources where space_id in (${…}) and uri = ? and deleted_at is null |
| src/wiki/checks.ts:89 | sameElsewhere | 动态 | select id, space_id from sources where space_id in (${…}) and title = ? and deleted_at is null |
| src/wiki/checks.ts:161 | codeRefIssues | 动态 | select id, uri from sources where space_id in (${…}) and deleted_at is null and (uri = ? or uri like ?) limit 3 |
| src/wiki/checks.ts:171 | codeRefIssues | 动态 | select distinct y.source_id, y.line_start, y.line_end, s.uri from symbols y join sources s on s.id = y.source_id where y.space_id in (${…}) and y.name = ? and s.deleted_at is null  |
| src/wiki/coverage.ts:23 | coverage | 动态 | select count(*) total, coalesce(sum(case when ${…} then 0 else 1 end), 0) covered from sources s where ${…} |
| src/wiki/coverage.ts:36 | uncovered | 动态 | select s.id, s.title, s.uri, s.meta, s.updated_at, s.attention, s.attention_by, s.node_level, s.node_level_by      from sources s where ${…} and ${…} and not exists      (select 1  |
| src/wiki/distill.ts:90 | existingWrites | 动态 | select id from sources where kind = 'work' and deleted_at is null and (json_extract(meta, '$.runId') in (select value from json_each(?))     ${…}) order by updated_at desc limit 12 |
| src/wiki/distill.ts:288 | nominate | 动态 | ${…} and target = ? |
| src/wiki/distill.ts:289 | nominate | 动态 | ${…} and target is null and space_id = ? and lower(object) = lower(?) |
| src/wiki/distill.ts:290 | nominate | 动态 | ${…} and ((? is not null and task_id = ?) or (? is not null and item_id = ?)) |
| src/wiki/distill.ts:384 | n | 动态 | ${…} |
| src/wiki/questions.ts:69 | addQuestions | 动态 | select id from wiki_questions where space_id = ? and page = ? and question = ? and status in (${…}) |
| src/wiki/questions.ts:85 | getQuestion | 动态 | select q.*, ${…} reads30 from wiki_questions q where id = ? |
| src/wiki/questions.ts:99 | listQuestions | 动态 | select q.*, ${…} reads30 from wiki_questions q where ${…} order by importance desc, created_at limit ? |
| src/wiki/questions.ts:127 | nightlyQuestionCandidates | 动态 | select * from (select q.*, ${…} reads30 from wiki_questions q where q.status in ('open','needs-owner')     ${…})     where status = 'open' or (updated_at < ? and reads30 > 0)     o |
| src/wiki/questions.ts:142 | questionCounts | 动态 | select page, count(*) n from wiki_questions where space_id = ? and status in (${…}) group by page |
| src/wiki/store.ts:581 | movePages | 动态 | select distinct from_id from page_links where to_id in (${…}) |
| src/wiki/store.ts:734 | staleDetail | 动态 | select distinct c.page_id, c.source_id, s.uri, s.title, s.kind, s.updated_at, s.deleted_at from page_cites c join sources s on s.id = c.source_id      join pages p on p.id = c.page |
| src/wiki/upkeep.ts:53 | pagesToCheck | 动态 | select slug, kind, updated_at from pages where space_id = ? and kind in (${…}) |
| src/wiki/verify.ts:433 | generationQuestions | 动态 | select id from wiki_questions where space_id = ? and run_id in (${…}) |
| src/agents/session-cleanup.ts:173 | perform | 静态片段 | app_id = ? |
| src/agents/tools.ts:1209 | handler | 静态片段 | name |
| src/agents/tools.ts:1209 | handler | 静态片段 | qname |
