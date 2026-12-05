# PostgreSQL 动态 SQL 录制覆盖与缺口

动态执行点已录到完整 SQL 的 462/573，覆盖率 80.6%。其中 444 个由调用位置或入口确认，18 个为骨架估计。剩余 111 个动态点和 3 个静态片段逐点列出初始分类与原因。

检查日期：2026-12-06（Asia/Shanghai）。SQL 原件基于独立工作区的 `e419afe41717d15ee0c6fa89a31e4a3ecd8ee789`。合并其它修改项后，重录受影响模块的测试，再计算位置与覆盖；SQL 文字变化的原因要重新核对。

| 口径 | 数量 |
| --- | ---: |
| 非 SQLite 专用动态执行点（含历史初始化） | 573 |
| 调用位置／入口确认 | 444（77.5%） |
| 同文件骨架估计 | 18 |
| 动态缺口 | 111（含 23 个历史初始化） |
| SQLite 专用动态点，单列于分母外 | 55 |
| 静态片段已对应完整 SQL | 23/26 |
| 有生产调用栈、静态完整 SQL 集合之外的 SQL 文本 | 1882 |
| 仅有测试夹具调用、没有生产调用栈的 SQL 文本 | 806 |

2026-12-05 的旧报告记录 202/573（35.3%）。本表使用当前录制与匹配规则：首次直接调用位置优先，数据库包装只按对应入口确认，完整模板的骨架估计要求同文件调用栈。公共 CTE 包装的转发模板还要求生成点行号在调用栈内；完全未知模板仍只按直接位置识别。

录制保留入口收到的完整 SQL 与调用栈，绑定值不入文件。覆盖按执行点计数，参数组合与 PostgreSQL 预编译结果由最终 SQL 检查验证。静态片段与动态点可能属于同一条链，分别计数。

## 验证与分批录制

最新结果：98 个测试文件，974 个用例通过，0 个失败，0 个跳过。六批所有尝试合计用时 1664.102 秒（27.7 分钟），每批 `--maxWorkers=2`，批间留出间隔。

| 批次 | 文件 | 通过 | 失败 | 跳过 | 用时（秒） |
| --- | ---: | ---: | ---: | ---: | ---: |
| batch1 | 22 | 294 | 0 | 0 | 456.382 |
| batch2 | 25 | 222 | 0 | 0 | 354.277 |
| batch3 | 22 | 206 | 1 | 0 | 392.043 |
| batch4 | 24 | 166 | 1 | 0 | 277.805 |
| batch5 | 9 | 100 | 0 | 0 | 143.061 |
| batch6 | 6 | 35 | 0 | 0 | 40.534 |

第三批的成员采集读请求少了 `settings.knowledge.view` 夹具权限，第四批复验通过。第四批的导航夹具重复插入了原件自动索引的符号，改为使用已有索引后，第五、六批复验通过。原始失败报告一并保留。

分批候选由 `scripts/sql-record-coverage.ts --plan` 沿静态导入和 re-export 排序，再核对运行边界。外部能力使用既有假 ACP、假飞书客户端、假 CLI／桌面程序或插件桩。检索小测试将只读 SQL 在临时 SQLite 执行，保存生成端位置；检索进程行为由既有测试负责。

`pnpm exec tsc --noEmit -p tsconfig.json`：通过，覆盖脚本、后端和测试的类型检查。`pnpm run check`：未跑，按本项分批相关测试和 40 分钟预算执行，合并后的总检查由负责人运行。

以下是同参数复跑命令，绝对输出路径改为工作区相对路径。原样命令、耗时及用例结果保留在交付的 `batches.json` 和各批测试 JSON 中。

<details><summary>batch1：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/work-lines.test.ts test/plugin-embeddings.test.ts test/item-gate.test.ts test/progress.test.ts test/designs.test.ts test/work-lifecycle.test.ts test/member-progress.test.ts test/flows.test.ts test/wiki-questions.test.ts test/owner-now.test.ts test/insights.test.ts test/insights-breakdown.test.ts test/source-catalog.test.ts test/source-findings.test.ts test/source-governance.test.ts test/wiki-coverage.test.ts test/search-present.test.ts test/credential-access.test.ts test/long-tasks.test.ts test/memory-folders.test.ts test/asks-search.test.ts test/sql-source-equivalence.test.ts --maxWorkers=2 --reporter=json --outputFile=.scratch/sql-t2/batch1-tests.json
```

</details>

<details><summary>batch2：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/reply-learn.test.ts test/session-cleanup.test.ts test/pending.test.ts test/homing.test.ts test/source-duplicates.test.ts test/embeddings.test.ts test/spaces.test.ts test/runs-index.test.ts test/runs-recent-docs.test.ts test/handling.test.ts test/requirements.test.ts test/metrics.test.ts test/ask-expiry.test.ts test/situation-instances.test.ts test/cite-anchors.test.ts test/item-follow-places.test.ts test/flow-follow.test.ts test/evolution.test.ts test/lark-knowledge.test.ts test/review-sync.test.ts test/review-fix.test.ts test/wiki-checks.test.ts test/sql-dynamic-coverage.test.ts test/sql-record-check.test.ts test/sql-record-coverage.test.ts --maxWorkers=2 --reporter=json --outputFile=.scratch/sql-t2/batch2-tests.json
```

</details>

<details><summary>batch3：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/learn.test.ts test/listen-items.test.ts test/listen-assist.test.ts test/assigned-sweep.test.ts test/search-log-insights.test.ts test/distill.test.ts test/distill-limits.test.ts test/chat-brief.test.ts test/rule-confirmation.test.ts test/mocks-store.test.ts test/mocks-proposals.test.ts test/heartbeat-gate.test.ts test/work-board.test.ts test/flow-reconcile.test.ts test/attention.test.ts test/artifacts.test.ts test/item-takeover.test.ts test/code-lessons.test.ts test/today.test.ts test/behavior-changes.test.ts test/quiet-followup.test.ts test/sql-dynamic-read-lists.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/sql-t2/batch3-tests.json
```

</details>

<details><summary>batch4：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/db-entry.test.ts test/library.test.ts test/listen.test.ts test/remote-grants.test.ts test/notify-read.test.ts test/notify-later.test.ts test/learning-digest.test.ts test/conversation-review.test.ts test/listen-meetings.test.ts test/member-lines.test.ts test/lark-people.test.ts test/health.test.ts test/command-learning.test.ts test/search-providers.test.ts test/embeddings-worktree.test.ts test/asks-backfill.test.ts test/search-log-members.test.ts test/stored-file-access.test.ts test/proactive-material.test.ts test/code-index.test.ts test/sql-dynamic-navigation.test.ts test/sql-dynamic-read-lists.test.ts test/sql-record-coverage.test.ts test/sql-record-check.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/sql-t2/batch4-tests.json
```

</details>

<details><summary>batch5：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/sql-dynamic-read-gaps.test.ts test/sql-dynamic-navigation.test.ts test/command-preapproval.test.ts test/first-look.test.ts test/flow-blocker-review.test.ts test/work-files.test.ts test/deadline-check.test.ts test/item-expiry.test.ts test/supervisor.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/sql-t2/batch5-tests.json
```

</details>

<details><summary>batch6：已跑测试文件及命令</summary>

```bash
OMEM_SQL_RECORD="$PWD/.scratch/sql-t2/recording.jsonl" pnpm exec vitest run test/sql-dynamic-read-gaps.test.ts test/sql-dynamic-navigation.test.ts test/sql-dynamic-read-lists.test.ts test/sql-dynamic-coverage.test.ts test/sql-record-check.test.ts test/sql-record-coverage.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile=.scratch/sql-t2/batch6-tests.json
```

</details>

## 未覆盖点

“初始分类”保留录制开始前静态清单的分类。历史初始化、数据库转发包装和跨进程栈的原因按现有接口核对；其它点写出缺少的数据状态或测试入口。表中位置采用当前源码行号。

| 代码位置 | 函数 | 初始分类 | 剩余原因 | SQL 骨架 |
| --- | --- | --- | --- | --- |
| omem · `src/agents/artifacts.ts:483` | deleteArtifacts | 读查询 | 按 workId 删除整次交办产物的分支；现有产物用例走按运行或 id 删除，缺少整次交办清理的状态桩。 | `select id from run_artifacts where work_id = ?` |
| omem · `src/agents/code-branch.ts:580` | landingBranch | 读查询 | 分支回溯 cutFrom 或结束交办的清理流程；缺少既无 cutFrom/newBranch 又有历史同分支交办，以及已停下各轮、仍有评审子运行的夹具。 | `select json_extract(w.value, '$.cutFrom') cut from runs r, json_each(r.output, '$.worktrees') w where r.kind = 'code' and r.space_id in (${…}) and r.i` |
| omem · `src/agents/code-branch.ts:755` | settleCodeWorks | 读查询 | 分支回溯 cutFrom 或结束交办的清理流程；缺少既无 cutFrom/newBranch 又有历史同分支交办，以及已停下各轮、仍有评审子运行的夹具。 | `select 1 from runs where kind = 'review' and status in ('queued', 'running') and parent_id in (${…})` |
| omem · `src/agents/code-chain.ts:351` | pendingCodeQuestions | 读查询 | 交办问题交还负责人及事后消息回溯；缺少待交还问题卡、messageIds 和已完成 handoff 同时存在的历史链。 | `select id from asks where status='pending' and json_extract(context,'$.codeQuestionWorkId')=? ${…} and not exists (select 1 from asks owner where owne` |
| omem · `src/agents/code-chain.ts:541` | reportedSince | 读查询 | 交办问题交还负责人及事后消息回溯；缺少待交还问题卡、messageIds 和已完成 handoff 同时存在的历史链。 | `select text from messages where id in (${…})` |
| omem · `src/agents/code-ci.ts:113` | update | 写入分支 | CI 监控状态字段组合 UPDATE；需要监控提供方的状态迁移桩，只读补测没有触发此写入口。 | `update ci_watches set ${…}, updated_at = ? where id = ?` |
| omem · `src/agents/code-works.ts:368` | featurePoints | 读查询 | 需求树下 feature 节点的递归投影；现有工作记录夹具没有挂带 feature 子节点的需求根。 | `with recursive sub(id) as (select id from req_nodes where id in (${…}) union select n.id from req_nodes n join sub on n.parent_id = sub.id where n.sta` |
| omem · `src/agents/command-gate.ts:979` | usePreCommand | 写入分支 | 预审批命令尚未使用时，为下一轮预留 wrapperTurn 的 UPDATE；既有预审批用例覆盖立即使用，缺少 reserveForTurn 的单独状态。 | `update asks set context=json_set(context,'${…}.wrapperTurn',?) where id=? and json_extract(context,'${…}.wrapperTurn') is null and coalesce(json_extra` |
| omem · `src/agents/credentials.ts:136` | selectCredential | 读查询 | 凭据自动借用与定时刷新查询；缺少同时注册凭据方法、允许自动出借或到期刷新、有效持有者状态的桩。 | `select * from credential_holds where kind in (${…}) and (state='logged-in' or user_id=?) order by (user_id=?) desc,last_used_at desc,user_id,kind` |
| omem · `src/agents/credentials.ts:652` | tickCredentialRefreshes | 读查询 | 凭据自动借用与定时刷新查询；缺少同时注册凭据方法、允许自动出借或到期刷新、有效持有者状态的桩。 | `select h.* from credential_holds h indexed by credential_refresh_due join users u on u.id=h.user_id where h.state='logged-in' and h.refresh_at<=? and ` |
| omem · `src/agents/pair-notes.ts:89` | checkedRef | 读查询 | 帮查提交 src 引用时的空间查找；缺少引用已归档原件的 PairRecord 提交用例。 | `select space_id from sources where id=? and deleted_at is null` |
| omem · `src/agents/peer-agent.ts:148` | sessionRun | 读查询 | 远端工具会话复用；缺少同一 caller/session 的 peer-agent 会话，以及 omem_help 复用该会话的调用。 | `select id, status from runs where kind = 'peer-agent' and coalesce(user_id, 'owner') = ? and json_extract(input, '$.caller') = ? and json_extract(inpu` |
| omem · `src/agents/peer-agent.ts:202` | peerToolCall | 读查询 | 远端工具会话复用；缺少同一 caller/session 的 peer-agent 会话，以及 omem_help 复用该会话的调用。 | `select id, status from runs where kind = 'peer-agent' and coalesce(user_id, 'owner') = ? and json_extract(input, '$.caller') = ? and json_extract(inpu` |
| omem · `src/agents/replay.ts:289` | levelOf | 读查询 | 重放读取原件有效等级；现有素材读取小测试没有走重放运行的 levelOf 筛选。 | `select ${…} level from sources s where s.id = ?` |
| omem · `src/agents/rereview.ts:145` | settleRereview | 读查询 | 结束复审时查询未触及问题并汇总当前裁决；小测试验证 openPrior/judgedIn，只读范围未进入会更新问题状态的 settleRereview。 | `select f.id,f.file_path,f.line from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${…}) and f.state not in ('rejected` |
| omem · `src/agents/rereview.ts:154` | settleRereview | 读查询 | 结束复审时查询未触及问题并汇总当前裁决；小测试验证 openPrior/judgedIn，只读范围未进入会更新问题状态的 settleRereview。 | `select f.id, f.title, f.resolution, f.external, f.severity, f.decision from review_findings f join reviews r on r.id = f.review_id where r.code_run_id` |
| omem · `src/agents/review-fix.ts:38` | findingOf | 读查询 | 修复处理时按 finding id 和交办轮次查问题；现有 review-fix 用例缺少进入该处理入口的有效问题链。 | `select f.*, r.check_name, r.round, r.code_run_id from review_findings f join reviews r on r.id = f.review_id where f.id = ? and r.code_run_id in (${…}` |
| omem · `src/agents/review-sync.ts:229` | reviewResolutionChanged | 读查询 | 复审裁决变化后按 checked_run 查平台评论并撤销旧确认；现有同步桩没有该裁决触发状态。 | `select f.*,r.code_run_id origin,coalesce(u.user_id,'owner') runUser,u.space_id space,o.kind,i.space_id itemSpace,i.user_id itemUser from review_findin` |
| omem · `src/agents/sandbox-data.ts:35` | sandboxData | 读查询 | 成员沙箱的产物和原件文件授权查询；缺少成员可读空间、stored_file_refs 和文件变体一起存在的沙箱数据夹具。 | `select id, space_id, run_id from run_artifacts${…}` |
| omem · `src/agents/sandbox-data.ts:50` | sandboxData | 读查询 | 成员沙箱的产物和原件文件授权查询；缺少成员可读空间、stored_file_refs 和文件变体一起存在的沙箱数据夹具。 | `select distinct f.name, v.file variant from stored_file_refs f join sources on sources.id=f.target join spaces s on s.id=sources.space_id left join fi` |
| omem · `src/agents/supervisor.ts:140` | waitingTaskQuestions | 读查询 | 递归 workers 视图下的任务问题和轮数入口；已跑 supervisor 用例录到 facts/usage 等查询，未调用这两个递归读入口。 | `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as ( select id from runs where lane` |
| omem · `src/agents/supervisor.ts:150` | supervisorRounds | 读查询 | 递归 workers 视图下的任务问题和轮数入口；已跑 supervisor 用例录到 facts/usage 等查询，未调用这两个递归读入口。 | `with recursive task as (select id,source_kind,source_id,status,created_at from long_tasks where id=?), related(id) as ( select id from runs where lane` |
| omem · `src/agents/tools.ts:943` | handler | 读查询 | scan 原件内容扫描；现有检索用例走 search/read_source，没有用 scan 的关键词和日期范围读取原件。 | `select id, uri, title, text, kind, captured_at, updated_at, ${…} level, coalesce(json_extract(meta,'$.date'), captured_at) as date from sources where ` |
| omem · `src/agents/tools.ts:974` | handler | 读查询 | scan 的记忆扫描分支；缺少 scan 关键词与回放 memoryWhere/空间裁剪的组合。 | `select m.id, m.kind, m.subject, m.content, m.valid_from from memories m where ${…} ${…} and (${…}) limit 60` |
| omem · `src/agents/tools.ts:4467` | larkPost | 读查询 | 群中动作卡的批准人身份校验；缺少 allowed 名单、群卡且不显式 mentions/user_id 的发送桩。 | `select 1 from lark_people where ${…}user_id = ?` |
| omem · `src/agents/tools.ts:4469` | nameOf | 读查询 | 群中动作卡按批准人 id 补姓名；与批准人身份校验一样，缺少自动生成 mentions 的群卡状态。 | `select name from lark_people where ${…}user_id = ? limit 1` |
| omem · `src/agents/tools.ts:6524` | requesterOf | 读查询 | 交办回溯请求者；缺少 runs.input 关联原始成员消息及 askerId/asker 元数据的交办。 | `select json_extract(meta, '$.askerId') id, json_extract(meta, '$.asker') name from messages where id in (${…}) and role = 'user' and json_extract(meta` |
| omem · `src/agents/tools.ts:7735` | handler | 读查询 | 关联多条消息读取 asker；缺少有 messageIds 且消息 meta 带 asker 的工具入口。 | `select json_extract(meta, '$.asker') asker from messages where id in (${…}) and role = 'user'` |
| omem · `src/agents/work-board.ts:222` | current | 读查询 | 当前任务尝试的状态校验；缺少经 current(id,runId) 读取处于可交付状态的同一尝试。 | `select * from agent_work_tasks where id=? and run_id=? and status in ${…}` |
| omem · `src/agents/work-state.ts:84` | mergePersonCards | 读查询 | 人物卡合并时按姓名及可选邮箱读取 CLI 身份；缺少有旧人物卡与对应身份的合并预览夹具。 | `select cli_open_id from lark_people where name = ? and cli_open_id is not null${…}` |
| omem · `src/auth/audit-view.ts:182` | auditRows | 读查询 | 审计明细按分组和 before 游标查询；既有测试没有读这个审计列表入口。 | `select id, at, actor, action, target, detail from audit_events where ${…} order by id desc limit ?` |
| omem · `src/auth/permissions.ts:150` | can | 读查询 | 对象权限通过动态表名查所属空间；现有夹具多传空间或事项对象，缺少其它 {kind,id} 目标的查表用例。 | `select space_id from ${…} where id=?` |
| omem · `src/browser/watch-results.ts:21` | recordBrowserWatchResult | 写入分支 | 浏览器关注结果合并 notified/handedToAssistant 标记的 UPDATE；需要关注事件和已执行动作的结果桩。 | `update browser_watches set last_result=json_set(?, '$.notified',json(case when ? or json_extract(last_result,'$.notified') then 'true' else 'false' en` |
| omem · `src/channels/lark-bot-history.ts:82` | readChatHistory | 读查询 | 机器人采集消息后批量取行号；缺少机器人消息历史客户端和持久化消息行的配套桩。 | `select message_id, line, source_id from lark_message_lines where message_id in (${…})` |
| omem · `src/channels/lark-knowledge.ts:352` | scoutTask | 动态拼接或管理语句 | 知识库映射提议的素材拼接；缺少 discovered_at 已设置且状态 mapped 的知识库条目。 | `${…} where discovered_at is not null and status = 'mapped'` |
| omem · `src/channels/lark-mentions.ts:85` | talkAround | 读查询 | 正式分诊读取触发消息前后窗口；初筛桩未进入带群/话题历史的 talkAround 深分诊路径。 | `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${…} and create_ms <= ? order by create_` |
| omem · `src/channels/lark-mentions.ts:86` | talkAround | 读查询 | 正式分诊读取触发消息前后窗口；初筛桩未进入带群/话题历史的 talkAround 深分诊路径。 | `select message_id, sender_name, sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${…} and create_ms > ? order by create_m` |
| omem · `src/channels/listen-problems.ts:199` | newLines | 读查询 | 关注问题增量读取；缺少问题游标、群/话题消息及已被分诊取走的消息组合。 | `select m.message_id, m.sender_name, m.sender_kind, m.content, m.create_ms from lark_messages m where m.chat_id = ? and m.create_ms > ? and m.sender_ki` |
| omem · `src/channels/owner-notification-knowledge.ts:39` | ownerMessages | 读查询 | 从本人对话汇总与通知关联的知识；缺少有通知回查时间窗和本人会话消息的关联入口。 | `select m.id, json_extract(m.meta,'$.externalId') ext, m.conversation_id, m.text, m.created_at from messages m join conversations c on c.id=m.conversat` |
| omem · `src/core/db.ts:809` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `${…} create table pull_aliases(table_name text not null, remote_key text not null, local_key text not null, primary key(table_name, remote_key));` |
| omem · `src/core/db.ts:964` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table sources add column node_level text; alter table sources add column node_level_by text; create table source_node_levels ( space_id text not` |
| omem · `src/core/db.ts:2319` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table metrics add column why text not null default ''; alter table metrics add column plan_ref text; alter table metrics add column defined_by t` |
| omem · `src/core/db.ts:2340` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create table stored_file_refs(origin text not null, ref text not null, name text not null, target text not null, primary key(origin,ref,name,target)) ` |
| omem · `src/core/db.ts:2341` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `drop view file_refs_sources; create view file_refs_sources as ${…}; insert or replace into stored_file_backfill select 'sources',0,max(rowid) from sou` |
| omem · `src/core/db.ts:2342` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create index if not exists notifications_pushed_message on notifications(json_extract(context,'$.pushed.messageId')); create index if not exists notif` |
| omem · `src/core/db.ts:2343` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create index if not exists metric_points_series_at on metric_points(metric_id,dims,at);` |
| omem · `src/core/db.ts:2348` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `${…} create index if not exists asks_deferred on asks(json_extract(context,'$.deferredUntil')) where status='pending' and json_extract(context,'$.defe` |
| omem · `src/core/db.ts:2363` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create table member_capability_overrides ( user_id text not null references users(id), capability text not null, scope_kind text not null check(scope_` |
| omem · `src/core/db.ts:2378` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table item_changes add column source_key text; alter table item_changes add column sources text; alter table item_changes add column added text;` |
| omem · `src/core/db.ts:2427` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create index flow_signal_stage on flow_signals(item_id,stage_id,type,id desc); create index flow_signal_age on flow_signals(at); create index doing_fl` |
| omem · `src/core/db.ts:2500` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table listen_contexts add column user_id text not null default 'owner'; create table situation_instances ( id text primary key, context_id text ` |
| omem · `src/core/db.ts:2509` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table situation_instances add column chat_id text;` |
| omem · `src/core/db.ts:2510` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `update rules set name = substr(name, 4) where json_extract(origin,'$.kind') = 'situation' and name like '情境：%' and length(name) > 3;` |
| omem · `src/core/db.ts:2511` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create table plugin_hook_deliveries ( id text primary key, plugin text not null, name text not null, key text, key_until integer, received_at integer ` |
| omem · `src/core/db.ts:2512` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table plugin_hook_deliveries add column body_hash text;` |
| omem · `src/core/db.ts:2513` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `update runs set trigger = json_set(trigger,'$.by.key','name:持续跟进','$.by.name','持续跟进'), trigger_by = 'name:持续跟进' where trigger_by = 'name:情境'; update m` |
| omem · `src/core/db.ts:2606` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create table pulled_repositories ( space_id text not null references spaces(id) on delete cascade, checkout text not null, primary key(space_id, check` |
| omem · `src/core/db.ts:2635` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create index sources_uri_browser on sources(uri collate nocase, id, title, kind, space_id, updated_at, visibility) where deleted_at is null; create in` |
| omem · `src/core/db.ts:2831` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `alter table situation_instances add column watch text not null default '[]';` |
| omem · `src/core/db.ts:3098` | 初始化／匿名 | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `drop trigger asks_${…}_${…}; create trigger asks_${…}_${…} after ${…} on ${…} begin delete from ask_vectors where target_type='${…}' and target_id=new` |
| omem · `src/core/db.ts:3237` | openDb | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `create index if not exists metric_points_series_at on metric_points(metric_id,dims,at);` |
| omem · `src/core/db.ts:3239` | openDb | 历史初始化 | 历史升级/初始化拼接由正式 PostgreSQL 基线承接；普通临时库走新建库路径，缺少各旧 schema 的升级回放。 | `pragma user_version = ${…}` |
| omem · `src/core/db.ts:3259` | tx | 转发或完整模板待定 | tx 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/db.ts:3339` | iterate | 转发或完整模板待定 | iterate 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/db.ts:3351` | sqliteAll | 转发或完整模板待定 | sqliteAll 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/db.ts:3354` | sqliteOne | 转发或完整模板待定 | sqliteOne 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/db.ts:3357` | sqliteRun | 转发或完整模板待定 | sqliteRun 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/db.ts:3359` | sqliteExec | 转发或完整模板待定 | sqliteExec 是数据库内部转发包装；DB 栈被过滤，录制入口是 exec/stmt/all/one/run，不能按入口名反推此包装。定义仍保留在原分母。 | `${…}` |
| omem · `src/core/mesh-write.ts:124` | flushOutbox | 读查询 | 联邦待发送队列按 peer 筛选；需要等待中的 outbox 与远端响应桩，纯读补测未运行发送流程。 | `select id, peer, space, tool, args from fed_outbox where status = 'waiting' ${…} order by created_at limit 200` |
| omem · `src/core/notify.ts:640` | takeDeferred | 写入分支 | 清除 deferred 标记的批量写分支；现有延后通知用例没有 context.deferred=1 的待投递行。 | `update notifications set context = json_remove(context, '$.deferred') where id in (${…})` |
| omem · `src/core/peer-exec.ts:767` | run | 转发或完整模板待定 | 只读远端 SQL 查询经 sqliteReadOnlyQuery 转发；模板完全未知，文件驱动栈不能反推这一转发点。 | `${…}` |
| omem · `src/core/shares.ts:223` | shareReview | 读查询 | 分享已有结论的评审时读取各轮问题；缺少结束评审、review ids 和可分享问题同时存在的分享夹具。 | `select severity, title, detail, suggestion, file_path, line, state, merged_into, decision, decision_note, resolution from review_findings where review` |
| omem · `src/data/http.ts:118` | registerMetricRoutes | 读查询 | /api/distill/nominations 按 status 查询；没有对这个只读路由的请求，缺少提名状态筛选的 HTTP 用例。 | `select * from distill_nominations ${…} order by updated_at desc limit ?` |
| omem · `src/evals/cases.ts:474` | updateCase | 写入分支 | 评测用例字段组合 UPDATE；新增用例只验证 listCases 的读取筛选，未覆盖修改用例入口。 | `update eval_cases set ${…}, updated_at = ? where id = ?` |
| omem · `src/flows/engine.ts:1473` | 初始化／匿名 | 读查询 | 确认结果时校验上游重开日志；缺少 upstream 非空、结果卡 logId 和后续 reopen 日志的流程状态。 | `select 1 from item_stage_log where item_id=? and at>=? and id>? and event='reopen' and stage_id in (${…}) limit 1` |
| omem · `src/insights/insights.ts:700` | insightBreakdown | 读查询 | 明细维度里补读缓存之外的运行；已跑统计用例没有 missing run ids 的缓存补读状态。 | `select ${…} from runs where id in (${…})` |
| omem · `src/insights/pairing.ts:134` | pairingInsights | 读查询 | 搭档统计 SQL 在只读进程执行；录制只保留 worker 入口，跨进程栈没有 pairingInsights 位置。 | `with turns as materialized ( select id,json_extract(output,'$.pairing.double') double_info from runs indexed by runs_insights where created_at>=? and ` |
| omem · `src/items/auto.ts:49` | citesOwner | 读查询 | 候选依据中引用本人消息的校验；缺少以 msg 引用进入 citesOwner、并检查 speaker/asker/wake/userId 的材料。 | `select 1 from messages where id = ? and role = 'user' and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null and json_e` |
| omem · `src/items/lines.ts:288` | decideNext | 读查询 | 逐条处理下一步后取消当天卡；缺少 line-next 卡关联的全部 item_next 已结束的状态。 | `select 1 from item_next where status = 'open' and id in (${…})` |
| omem · `src/items/notice.ts:84` | busyElsewhere | 读查询 | 尚无 scope 行的 queued mention 去重；缺少消息引用与待分诊运行 input.messageIds 的组合。 | `select r.id from runs r where r.status = 'queued' and r.kind = 'mention' and r.id != ? and exists (select 1 from json_each(r.input, '$.messageIds') j ` |
| omem · `src/items/requirements.ts:293` | saveReqs | 读查询 | 需求节点换父级时查询新同级 seq；既有需求测试没有进入改变 parentId 的组合。 | `select max(seq) m from req_nodes where space_id = ? and parent_id ${…}` |
| omem · `src/memory/passive.ts:49` | nearMemories | 读查询 | 本地记忆向量候选读取；现有被动召回用例主要走插件评分，缺少带本地 embedding 的筛选分支。 | `select id, embedding from memories where ${…}` |
| omem · `src/mentions/mentions.ts:216` | ingestPending | 读查询 | 深处理等待采集及同发送者历史运行去重；初筛用例缺少 sourceIds/by 采集运行或同群同话题历史处理链。 | `select 1 from runs where kind = 'ingest' and status in ('queued','running') and created_at <= ? and exists (select 1 from json_each(runs.input, '$.sou` |
| omem · `src/mentions/mentions.ts:346` | recentOfSender | 读查询 | 深处理等待采集及同发送者历史运行去重；初筛用例缺少 sourceIds/by 采集运行或同群同话题历史处理链。 | `select id, status from runs where kind = 'agent' and json_extract(input, '$.mention.chatId') = ? and coalesce(json_extract(input, '$.mention.topicId')` |
| omem · `src/mentions/triage.ts:88` | itemLines | 读查询 | 正式分诊关联事项列表；缺少进入该入口的本人事项、消息原件和词匹配组合。 | `select id, title, kind, status, detail, source_refs, space_id, updated_at from items where user_id = ? and status in ('open','waiting','snoozed')${…} ` |
| omem · `src/mocks/sites.ts:43` | lookup | 读查询 | 站点归属候选 CTE；缺少空间 sites 配置、Mock host/path 与仓库映射同时存在的查询夹具。 | `with candidates as (${…}), ranked as ( select c.space,r.id repo,c.host,c.pathPrefix,c.environment, dense_rank() over (order by h.key,length(rtrim(coal` |
| omem · `src/plugins/hook-inbox.ts:36` | makeRoom | 写入分支 | 历史容量超限后的终态清理 DELETE；缺少超过 HOOK_HISTORY_MAX 且 key_until 已过期的队列。 | `delete from plugin_hook_deliveries where rowid in ( select rowid from plugin_hook_deliveries where status in ${…} and coalesce(key_until,0)<=? order b` |
| omem · `src/plugins/settings.ts:53` | spaceOptions | 读查询 | 插件设置中的空间选项按 ids/成员范围查询；缺少注册这类设置组件的插件桩。 | `select id as value, name as label from spaces where kind != 'worktree' ${…} ${…} order by name, id` |
| omem · `src/plugins/store.ts:62` | list | 读查询 | 插件记录按 collection/since 列表查询；缺少调用此 list 方法的存储插件桩。 | `select key, data, space_id, created_at, updated_at from plugin_records where ${…} order by created_at desc, key desc limit ?` |
| omem · `src/remote/demos.ts:212` | ownerLarkMessages | 读查询 | 操作示范素材按群批量读取本人消息；缺少带已采集聊天的示范素材汇总场景。 | `select message_id, chat_id, thread_id, content, create_ms from lark_messages where chat_id in (${…}) and create_ms >= ? and create_ms <= ? and sender_` |
| omem · `src/remote/recordings.ts:68` | updateRecording | 写入分支 | 录制属性组合 UPDATE；本次只补查询，缺少录制结束/重放/关联会话的状态迁移桩。 | `update remote_recordings set ${…} where id = ?` |
| omem · `src/rules/engine.ts:353` | testRule | 读查询 | 规则预览按时间/群读取历史消息；已跑确认与初筛用例未调用 testRule 的消息预览查询。 | `select message_id, chat_id, thread_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions from lark_messages where create_ms ` |
| omem · `src/search/browser-context-query.ts:93` | queryBrowserSources | 转发或完整模板待定 | 浏览器上下文查询通过 query.sql 转发；没有对应的上下文 SQLite 边界桩，未知模板按直接位置保留缺口。 | `${…}` |
| omem · `src/search/browser-context-worker.ts:13` | queryBrowserContext | 转发或完整模板待定 | 浏览器上下文技能查询通过 query.sql 转发；缺少 job.skills 与符合站点的技能候选组合。 | `${…}` |
| omem · `src/search/read-process.ts:159` | searchRows | 转发或完整模板待定 | SQL 经 readProcess.request 跨进程执行；DB 录制栈只有 worker，完全未知模板不从祖先栈反推。 | `${…}` |
| omem · `src/search/search.ts:256` | hydrateRoute | 转发或完整模板待定 | 插件/向量候选的 hydrate 分支；已跑插件用例走读进程，生成端栈被切断；主进程 SQLite 桩只补了全文路径。 | `select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, ${…} attention, s.hash from ch` |
| omem · `src/search/search.ts:270` | hydrateRoute | 转发或完整模板待定 | 插件/向量候选的 hydrate 分支；已跑插件用例走读进程，生成端栈被切断；主进程 SQLite 桩只补了全文路径。 | `select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${…}` |
| omem · `src/search/search.ts:437` | searchInner | 转发或完整模板待定 | 插件/向量候选的 hydrate 分支；已跑插件用例走读进程，生成端栈被切断；主进程 SQLite 桩只补了全文路径。 | `select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, s.deleted_at, ${…} attention, ` |
| omem · `src/search/search.ts:471` | searchInner | 转发或完整模板待定 | 插件/向量候选的 hydrate 分支；已跑插件用例走读进程，生成端栈被切断；主进程 SQLite 桩只补了全文路径。 | `select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${…}` |
| omem · `src/search/vectors.ts:152` | patch | 读查询 | 索引 patch 重新读取一批带 embedding 的 chunk ids；缺少增量 patch 与已加载向量矩阵同时存在的状态。 | `select id, embedding from chunks where space_id = ? and embedding is not null and id in (${…})` |
| omem · `src/server/http.ts:872` | startServer | 读查询 | 剩余路由需要非空历史关联：仓库约定引用运行、问题 fixed_by，或问答 messageIds；现有只读 HTTP 夹具没有这些关联。 | `select id,title from runs where id in (${…}) limit 100` |
| omem · `src/server/http.ts:2826` | startServer | 读查询 | 剩余路由需要非空历史关联：仓库约定引用运行、问题 fixed_by，或问答 messageIds；现有只读 HTTP 夹具没有这些关联。 | `select distinct f.fixed_by b from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${…}) and f.fixed_by is not null` |
| omem · `src/server/http.ts:4762` | runContext | 读查询 | 剩余路由需要非空历史关联：仓库约定引用运行、问题 fixed_by，或问答 messageIds；现有只读 HTTP 夹具没有这些关联。 | `select text from messages where conversation_id = ? and role = 'user' and id in (${…}) order by created_at` |
| omem · `src/situations/awareness.ts:27` | situationOwnerMoves | 读查询 | 持续跟进汇总本人跨会话的新动作；缺少关联事项材料和本人会话消息的实例夹具。 | `select m.id,json_extract(m.meta,'$.externalId') ext,m.text,m.created_at,c.title,m.conversation_id, exists(select 1 from item_materials where item_id=?` |
| omem · `src/situations/marks.ts:24` | situationMarks | 读查询 | 按 from/to 时间读取持续跟进记录；缺少已登记跟进上下文的记录读用例。 | `select seq,instance_id instanceId,context_id contextId,kind,at,data,run_id runId from situation_marks where context_id=? ${…} ${…} order by at desc,se` |
| omem · `src/sources/code-index.ts:207` | delegationOver | 读查询 | 结束交办后检查仍在执行的子运行；现有索引用例没有各轮已停、仍有关联子运行的清理状态。 | `select count(*) n from runs where status in ('queued','running') and parent_id in (${…})` |
| omem · `src/sources/ingest-homing.ts:190` | named | 读查询 | 采集归位从工具参数里识别命名聊天；缺少 judge source ids 与 meta.chatId 配套的工具写入材料。 | `select id, json_extract(meta, '$.chatId') chat from sources where kind = 'chat' and id in (${…})` |
| omem · `src/sources/kb-home.ts:142` | rows | 读查询 | 知识库目录归属读取；缺少 wikiSpaceId、节点/父节点及目录归属记录组合。 | `select s.id, s.space_id, s.uri, s.title, json_extract(s.meta, '$.wikiSpaceId') kb, json_extract(s.meta, '$.wikiNodeToken') node, json_extract(s.meta, ` |
| omem · `src/studies/fixes.ts:46` | fixMinutes | 读查询 | 修复耗时递归汇总 owned 运行；缺少 fixIds 对应交办/试验以及它们的子运行时间。 | `with recursive owned(id) as ( select id from runs where id in (${…}) union select r.id from runs r join owned o on r.parent_id=o.id ) select started_a` |
| omem · `src/wiki/store.ts:734` | staleDetail | 读查询 | 陈旧引用明细使用 citeStale 条件；已跑 Wiki 用例没有调用 staleDetail 的明细查询入口。 | `select distinct c.page_id, c.source_id, s.uri, s.title, s.kind, s.updated_at, s.deleted_at from page_cites c join sources s on s.id = c.source_id join` |
| omem · `src/wiki/upkeep.ts:53` | pagesToCheck | 读查询 | 自定义页面类型的周期巡检查询；缺少注册 upkeep 策略且有相应 kind 页面的插件夹具。 | `select slug, kind, updated_at from pages where space_id = ? and kind in (${…})` |
| omem · `src/agents/session-cleanup.ts:173` | perform | 静态拼接片段 | 旧云端会话缺少 app_id 时，从创建者凭据补填的片段；现有清理桩没有缺 app_id 又能取到凭据的组合。 | `app_id = ?` |
| omem · `src/agents/tools.ts:1209` | handler | 静态拼接片段 | 单独的 name/qname 标识符片段只有一个词；完整 lookup SQL 已录到，三词最低锚点规则保留这两个片段。 | `name` |
| omem · `src/agents/tools.ts:1209` | handler | 静态拼接片段 | 单独的 name/qname 标识符片段只有一个词；完整 lookup SQL 已录到，三词最低锚点规则保留这两个片段。 | `qname` |

## 交付与合并后复算

`recording.jsonl`、每批快照、测试 JSON／日志、`initial.json`、`final-coverage.json`、`notes.json` 和复算脚本保存在工作区 `.scratch/sql-t2/`，并作为 T2 验证附件交付。录制文件供负责人最终 PostgreSQL 检查读取。

原录制的行号对应上述基线。合并后按导入关系重录受影响模块，用新录制计算调用位置；原文件继续供 SQL 文本预编译核对。最终 SQL 检查当前会重写待补清单，所以逐点原因表最后恢复。

```bash
node scripts/sql-record-coverage.ts --record .scratch/sql-t2/recording.jsonl --plan --json .scratch/sql-t2/final-coverage.json
python3 .scratch/sql-t2/render-report.py
```

原因按文件、函数和 SQL 文字匹配，使用新录制后按新代码定位。合并后出现新增或改写 SQL 时，复算脚本会指出需要补核的原因。作为后续报告使用时，同步更新页头基线和测试批次。
