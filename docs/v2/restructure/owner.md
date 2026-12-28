# “本人”的用法与专属接口盘点

盘点日期：2026-12-12。代码来自 `feat/restructure-owner-inventory`，运行代码的快照为 `d31d4d100a6149edf263653266bb0912ef289655`。替换方向按 `docs/v2/restructure.md` 第 6 节；本文记录第 0 期的基线，代码片段均为第 3 期的示意。

## 1. 总数

`src/**/*.ts` 有 959 个文件，其中 281 个文件引用 `OWNER`，共 2162 处标识符。文本搜索得到 2163 次，多出 `src/channels/listen.ts:223` 的一处注释。AST 不计注释和字符串，计入导入、类型及常量声明。

缺省身份是最需要先清除的一类。大量工具把缺失的调用者回退成本人；后台整理又会直接以本人读取私人上下文。把这些位置换成管理员，会继续混淆受益人、连接身份和付费人。

| 类别 | 含义 | 机械分类 / 处 | 复核后 / 处 | 复核后 / 文件 |
| --- | --- | --- | --- | --- |
| `default` | 缺省用户 | 558 | 558 | 113 |
| `literal` | 直接传本人 | 343 | 344 | 127 |
| `gate` | 决定权与实例权限 | 423 | 365 | 112 |
| `owner-of` | 资源的主人或使用身份 | 35 | 348 | 101 |
| `recipient` | 收件人与受益人 | 26 | 96 | 44 |
| `payer` | 账号及额度 | 17 | 36 | 13 |
| `other` | 导入、类型、映射、展示 | 351 | 414 | 281 |
| `pending` | 待看 | 409 | 1 | 1 |

`gate` 的 365 处分为：**实例管理 242 处，决定权 123 处**。同一文件可以落入多个类别，文件数不能相加。一般的全库读取特权也计入实例管理；按个人资源筛选、选择个人连接的比较计入 `owner-of`。

脚本先识别语法，再应用 `scripts/owner-inventory.ts` 的 `REVIEWED` / `OVERRIDES`。覆盖表按文件、行和列定位，保留判断理由；未覆盖的位置走机械规则。`default` 与导入、类型等 `other` 不被覆盖。将来代码移动后，要重读这些位置并更新表，不能把本表当作新的代码的授权结论。

语法优先级是：导入 / 类型 / 声明 → 缺省与回退 → 展示 → 通知 → 账号额度 → 资源比较 → 决定或管理比较 → 直接实参 / 对象用户 → 待看。直接实参只是初分，人工复核会把确实用于连接、通知或账号的引用归回相应语义。

复跑命令：

```bash
node scripts/owner-inventory.ts
node scripts/owner-inventory.ts --json
```

### 按 src 下一级目录的分布

表中列出命中目录；`(根文件)` 指直接放在 `src/` 下的文件。

| 目录 | default | literal | gate | owner-of | recipient | payer | other | pending |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `(根文件)` | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 0 |
| `agents` | 431 | 136 | 135 | 149 | 36 | 30 | 166 | 1 |
| `auth` | 1 | 3 | 18 | 16 | 0 | 1 | 15 | 0 |
| `browser` | 0 | 2 | 1 | 0 | 0 | 0 | 2 | 0 |
| `channels` | 15 | 36 | 12 | 46 | 29 | 0 | 37 | 0 |
| `core` | 12 | 14 | 9 | 4 | 3 | 0 | 24 | 0 |
| `data` | 3 | 2 | 1 | 0 | 0 | 0 | 2 | 0 |
| `designs` | 0 | 0 | 1 | 0 | 0 | 0 | 1 | 0 |
| `evals` | 7 | 2 | 2 | 0 | 0 | 0 | 4 | 0 |
| `flows` | 7 | 7 | 5 | 2 | 0 | 0 | 15 | 0 |
| `insights` | 0 | 0 | 6 | 8 | 0 | 0 | 1 | 0 |
| `items` | 14 | 27 | 20 | 36 | 7 | 2 | 20 | 0 |
| `mentions` | 0 | 12 | 2 | 0 | 1 | 0 | 5 | 0 |
| `mocks` | 1 | 1 | 5 | 1 | 1 | 0 | 2 | 0 |
| `plugins` | 11 | 13 | 8 | 1 | 1 | 0 | 12 | 0 |
| `quality` | 0 | 2 | 0 | 0 | 0 | 0 | 2 | 0 |
| `remote` | 8 | 12 | 14 | 18 | 3 | 0 | 18 | 0 |
| `rules` | 2 | 21 | 11 | 6 | 7 | 0 | 12 | 0 |
| `search` | 3 | 0 | 0 | 2 | 0 | 0 | 3 | 0 |
| `server` | 5 | 3 | 84 | 25 | 0 | 2 | 15 | 0 |
| `situations` | 4 | 36 | 8 | 19 | 4 | 0 | 9 | 0 |
| `sources` | 20 | 6 | 3 | 10 | 1 | 0 | 17 | 0 |
| `studies` | 0 | 0 | 4 | 0 | 0 | 0 | 3 | 0 |
| `uidesign` | 2 | 1 | 14 | 5 | 3 | 0 | 21 | 0 |
| `web` | 2 | 0 | 2 | 0 | 0 | 0 | 2 | 0 |
| `wiki` | 10 | 7 | 0 | 0 | 0 | 1 | 5 | 0 |

### 量最大的文件

| 类别 | 文件 | 处 |
| --- | --- | --- |
| `default` | `src/agents/tools.ts` | 276 |
| `default` | `src/agents/credential-execution.ts` | 27 |
| `default` | `src/agents/commands.ts` | 25 |
| `literal` | `src/agents/credential-execution.ts` | 15 |
| `literal` | `src/situations/teaching.ts` | 11 |
| `literal` | `src/items/assigned-sweep.ts` | 10 |
| `gate` | `src/server/http.ts` | 76 |
| `gate` | `src/agents/command-gate.ts` | 31 |
| `gate` | `src/agents/tools.ts` | 28 |
| `owner-of` | `src/agents/credentials.ts` | 24 |
| `owner-of` | `src/agents/tools.ts` | 24 |
| `owner-of` | `src/agents/credential-execution.ts` | 23 |
| `recipient` | `src/agents/jobs.ts` | 8 |
| `recipient` | `src/agents/tools.ts` | 8 |
| `recipient` | `src/channels/watch-trial.ts` | 6 |
| `payer` | `src/agents/accounts.ts` | 10 |
| `payer` | `src/agents/ai-command.ts` | 6 |
| `payer` | `src/agents/ai-spec.ts` | 5 |

## 2. 两类高风险位置

### 2.1 全部 default

每行是一处 `OWNER`，同一行多处用列号区分。**漏传估算**只针对直接缺省形参：扫描 `src` 里的具名调用，按实参数量计数；括号和 `void 0` / `undefined` 单列。重名函数、展开实参、解构缺省和函数内部回退写“没数”。

这个估算不包含 `test`、CLI 插件包、函数别名或动态调用。表里的 0 是本口径下没找到漏传，不等于所有调用都传了用户。回退位置没有一个可直接对应的形参，要从表中函数沿输入向上追。

直接缺省形参 60 处；其余 498 处是解构、`??` / `||` 或缺省身份解析函数。`backendAvailable`、`backendCapabilities`、`listAgentProfiles` 和 `captureSpace` 已有多处漏传；权限入口 `accessibleSpaces` 在具名调用口径下漏传为 0，仍应去掉其缺省。

### default · agents（1）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `memberAccountPlan` | `src/agents/accounts.ts:485:109` | `selectedCredential(profile)?.holder ?? (entry ? accountOf(profile)?.userId : undefined) ?? OWNER` | 没数 |
| `aiCommand` | `src/agents/ai-command.ts:133:49` | `inb.userId ?? OWNER` | 没数 |
| `parseAiSpec` | `src/agents/ai-spec.ts:198:64` | `userId = OWNER` | 没数 |
| `approvalStreak` | `src/agents/approval-ladder.ts:50:65` | `userId = OWNER` | 2；显式 undefined / void 0 |
| `reportDone` | `src/agents/approval-ladder.ts:101:28` | `by.userId ?? OWNER` | 没数 |
| `createAsk` | `src/agents/asks.ts:192:21` | `input.userId ?? OWNER` | 没数 |
| `ownerOf` | `src/agents/assistants.ts:38:41` | `b.userId ?? OWNER` | 没数 |
| `saveAttachment` | `src/agents/attachments.ts:22:93` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `checkAttachments` | `src/agents/attachments.ts:37:73` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `backendAvailable` | `src/agents/availability.ts:17:91` | `userId = OWNER` | 26；显式 undefined / void 0 |
| `ownerMoves` | `src/agents/awareness.ts:111:118` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", runId)?.user_id ?? OWNER` | 没数 |
| `afterToolCall` | `src/agents/awareness.ts:327:70` | `userId ?? OWNER` | 没数 |
| `takeOverRun` | `src/agents/awareness.ts:345:31` | `by.userId ?? OWNER` | 没数 |
| `takeOverRun` | `src/agents/awareness.ts:346:105` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", id)?.user_id ?? OWNER` | 没数 |
| `backendAllowedClasses` | `src/agents/backend-eligibility.ts:14:82` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `backendEligibilityReason` | `src/agents/backend-eligibility.ts:22:89` | `o.userId ?? OWNER` | 没数 |
| `backendEligibilityReason` | `src/agents/backend-eligibility.ts:22:177` | `o.userId ?? OWNER` | 没数 |
| `backendEligibilityReason` | `src/agents/backend-eligibility.ts:26:53` | `o.userId ?? OWNER` | 没数 |
| `ownerTurn` | `src/agents/behavior-changes.ts:120:61` | `input.userId ?? OWNER` | 没数 |
| `backendCloudLevel` | `src/agents/capabilities.ts:12:77` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `backendCapabilities` | `src/agents/capabilities.ts:38:123` | `userId = OWNER` | 21；显式 undefined / void 0 |
| `runsProtectedCommands` | `src/agents/capabilities.ts:51:125` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `protectedFirst` | `src/agents/capabilities.ts:73:87` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `lastProbe` | `src/agents/cloud-probe.ts:123:58` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `cloudBackendStatus` | `src/agents/cloud-probe.ts:127:55` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `probeCloud` | `src/agents/cloud-probe.ts:199:99` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `confirmProbe` | `src/agents/cloud-probe.ts:301:78` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `cloudAccess` | `src/agents/cloud-probe.ts:312:87` | `userId = OWNER` | 2；显式 undefined / void 0 |
| `cloudLevel` | `src/agents/cloud-probe.ts:337:64` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `revoke` | `src/agents/cloud-tools.ts:56:36` | `g.ctx.userId ?? OWNER` | 没数 |
| `revokeCloud` | `src/agents/cloud-tools.ts:72:36` | `value.ctx.userId ?? OWNER` | 没数 |
| `issueCloudCredential` | `src/agents/cloud-tools.ts:96:63` | `ctx.userId ?? OWNER` | 没数 |
| `issueCloudCredential` | `src/agents/cloud-tools.ts:97:69` | `ctx.userId ?? OWNER` | 没数 |
| `issue` | `src/agents/cloud-tools.ts:132:28` | `ctx.userId ?? OWNER` | 没数 |
| `validateCloudGitIdentity` | `src/agents/cloud-tools.ts:179:88` | `g.ctx.userId ?? OWNER` | 没数 |
| `validateCloudGitIdentity` | `src/agents/cloud-tools.ts:181:34` | `g.ctx.userId ?? OWNER` | 没数 |
| `authorizeCloudGit` | `src/agents/cloud-tools.ts:202:54` | `g.ctx.userId ?? OWNER` | 没数 |
| `cloudTurn` | `src/agents/cloud-tools.ts:219:69` | `ctx.userId ?? OWNER` | 没数 |
| `cloudTurn` | `src/agents/cloud-tools.ts:223:46` | `ctx.userId ?? OWNER` | 没数 |
| `cloudTurn` | `src/agents/cloud-tools.ts:230:58` | `ctx.userId ?? OWNER` | 没数 |
| `cloudTurn` | `src/agents/cloud-tools.ts:290:52` | `ctx.userId ?? OWNER` | 没数 |
| `current` | `src/agents/cloud-tools.ts:322:93` | `g.ctx.userId ?? OWNER` | 没数 |
| `cloudRequest` | `src/agents/cloud-tools.ts:349:54` | `g.ctx.userId ?? OWNER` | 没数 |
| `cloudRequest` | `src/agents/cloud-tools.ts:365:32` | `g.ctx.userId ?? OWNER` | 没数 |
| `ownerOnly` | `src/agents/code-branch.ts:862:18` | `userId ?? OWNER` | 没数 |
| `workPatches` | `src/agents/code-tasks.ts:837:87` | `sel.userId ?? OWNER` | 没数 |
| `createBranchReview` | `src/agents/code.ts:224:107` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `queueMoveToTarget` | `src/agents/code.ts:1718:75` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `queueSyncRound` | `src/agents/code.ts:1728:122` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `requestCodeSync` | `src/agents/code.ts:1732:91` | `userId = OWNER` | 0；显式 undefined / void 0 |


### default · agents（2）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `collectedExecution` | `src/agents/command-executor.ts:253:30` | `ctx.userId ?? OWNER` | 没数 |
| `sameCommandIdentity` | `src/agents/command-executor.ts:273:70` | `ctx.userId ?? OWNER` | 没数 |
| `executionPermit` | `src/agents/command-executor.ts:293:30` | `ctx.userId ?? OWNER` | 没数 |
| `rememberJudged` | `src/agents/command-gate.ts:1459:80` | `c.member ?? OWNER` | 没数 |
| `tellRun` | `src/agents/command-gate.ts:1589:74` | `r?.user_id ?? OWNER` | 没数 |
| `registerAskHandler(command-gate)` | `src/agents/command-gate.ts:1615:34` | `ask.answeredBy ?? OWNER` | 没数 |
| `commandFailed` | `src/agents/command-trouble.ts:70:41` | `ctx.commandHomeUser ?? OWNER` | 没数 |
| `watchSuccess` | `src/agents/command-trouble.ts:92:61` | `ctx.commandHomeUser ?? OWNER` | 没数 |
| `blockedPath` | `src/agents/command-trouble.ts:302:45` | `ctx.userId ?? OWNER` | 没数 |
| `blockedPath` | `src/agents/command-trouble.ts:315:33` | `ctx.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:115:190` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:132:66` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:135:154` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:137:83` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:170:140` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:183:123` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:247:59` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:267:36` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:286:36` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:383:36` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:498:162` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:508:59` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:510:75` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:526:50` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:558:26` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:590:62` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:592:127` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:604:28` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:619:302` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:629:73` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:637:32` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:650:55` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:663:26` | `inb.userId ?? OWNER` | 没数 |
| `run` | `src/agents/commands.ts:686:26` | `inb.userId ?? OWNER` | 没数 |
| `runChain` | `src/agents/commands.ts:845:32` | `inb.userId ?? OWNER` | 没数 |
| `reviewTurns` | `src/agents/conversation-review.ts:46:88` | `r.user_id ?? OWNER` | 没数 |
| `inRunExecutor` | `src/agents/credential-execution.ts:113:36` | `ctx.userId ?? OWNER` | 没数 |
| `start` | `src/agents/credential-execution.ts:133:78` | `ctx.userId ?? OWNER` | 没数 |
| `start` | `src/agents/credential-execution.ts:135:35` | `ctx.userId ?? OWNER` | 没数 |
| `start` | `src/agents/credential-execution.ts:138:51` | `ctx.userId ?? OWNER` | 没数 |
| `runWith` | `src/agents/credential-execution.ts:167:35` | `ctx.userId ?? OWNER` | 没数 |
| `ownerFallback` | `src/agents/credential-execution.ts:235:35` | `ctx.userId ?? OWNER` | 没数 |
| `ownerEligible` | `src/agents/credential-execution.ts:271:36` | `userId: requester = OWNER` | 没数 |
| `retryUnrecognized` | `src/agents/credential-execution.ts:280:39` | `ctx.userId ?? OWNER` | 没数 |
| `unknownOwnerRun` | `src/agents/credential-execution.ts:302:43` | `userId: requester = OWNER` | 没数 |
| `fallbackExecution` | `src/agents/credential-execution.ts:352:57` | `ctx.userId ?? OWNER` | 没数 |
| `ownerRun` | `src/agents/credential-execution.ts:406:57` | `ctx.userId ?? OWNER` | 没数 |
| `ownerLendLine` | `src/agents/credential-execution.ts:439:35` | `ctx.userId ?? OWNER` | 没数 |
| `ownerWriteExecution` | `src/agents/credential-execution.ts:449:57` | `ctx.userId ?? OWNER` | 没数 |
| `approvedExecution` | `src/agents/credential-execution.ts:485:33` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（3）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `approvedExecution` | `src/agents/credential-execution.ts:486:118` | `ctx.userId ?? OWNER` | 没数 |
| `requesterExecution` | `src/agents/credential-execution.ts:509:57` | `ctx.userId ?? OWNER` | 没数 |
| `askForLogin` | `src/agents/credential-execution.ts:532:57` | `ctx.userId ?? OWNER` | 没数 |
| `readOnlyCall` | `src/agents/credential-execution.ts:586:162` | `ctx.userId ?? OWNER` | 没数 |
| `readOnlyCall` | `src/agents/credential-execution.ts:587:86` | `ctx.userId ?? OWNER` | 没数 |
| `reportedFailure` | `src/agents/credential-execution.ts:603:57` | `ctx.userId ?? OWNER` | 没数 |
| `collectCredentialFacts` | `src/agents/credential-execution.ts:632:43` | `userId: requester = OWNER` | 没数 |
| `credentialExecution` | `src/agents/credential-execution.ts:652:57` | `ctx.userId ?? OWNER` | 没数 |
| `inviteMissingLogin` | `src/agents/credential-execution.ts:717:45` | `userId = OWNER` | 没数 |
| `rememberMissingLogin` | `src/agents/credential-execution.ts:724:47` | `userId = OWNER` | 没数 |
| `lendExecution` | `src/agents/credential-execution.ts:742:57` | `ctx.userId ?? OWNER` | 没数 |
| `holderCanRead` | `src/agents/credential-execution.ts:774:57` | `ctx.userId ?? OWNER` | 没数 |
| `lendOnce` | `src/agents/credential-execution.ts:790:57` | `ctx.userId ?? OWNER` | 没数 |
| `reportable` | `src/agents/credential-outcome.ts:21:29` | `ctx.commandHomeUser ?? OWNER` | 没数 |
| `reportable` | `src/agents/credential-outcome.ts:21:55` | `ctx.userId ?? OWNER` | 没数 |
| `guestCredential` | `src/agents/credential-outcome.ts:31:22` | `ctx.userId ?? OWNER` | 没数 |
| `borrowedAiLogin` | `src/agents/credential-outcome.ts:42:35` | `ctx.userId ?? OWNER` | 没数 |
| `reportCredentialTrouble` | `src/agents/credential-report.ts:59:35` | `ctx.userId ?? OWNER` | 没数 |
| `openDesktop` | `src/agents/desktop-executor.ts:37:32` | `ctx.userId ?? OWNER` | 没数 |
| `launchRun` | `src/agents/egress-run.ts:101:116` | `account?.userId ?? OWNER` | 没数 |
| `reviseProposal` | `src/agents/evolution.ts:371:22` | `ctx.userId ?? OWNER` | 没数 |
| `frontToolRun` | `src/agents/front-desk.ts:155:97` | `ctx.userId ?? OWNER` | 没数 |
| `newChatLines` | `src/agents/heartbeat-material.ts:25:82` | `userId = OWNER` | 2；显式 undefined / void 0 |
| `improveDelegation` | `src/agents/improve.ts:48:45` | `ctx.userId ?? OWNER` | 没数 |
| `startImprove` | `src/agents/improve.ts:136:304` | `ctx.userId ?? OWNER` | 没数 |
| `receive` | `src/agents/inbox.ts:90:32` | `inb.userId ?? OWNER` | 没数 |
| `queuedIngest` | `src/agents/jobs.ts:791:23` | `user ?? OWNER` | 没数 |
| `registerHandler(wiki-plan)` | `src/agents/jobs.ts:1568:127` | `one<{ user_id: string \| null }>(ctx.app.db, "select user_id from runs where id = ?", ctx.run.id)?.user_id ?? OWNER` | 没数 |
| `registerHandler(dream)` | `src/agents/jobs.ts:1925:126` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", ctx.run.id)?.user_id ?? OWNER` | 没数 |
| `operationWho` | `src/agents/operation-policy.ts:24:52` | `actingFor(ctx) ?? ctx.userId ?? OWNER` | 没数 |
| `pairToolRecord` | `src/agents/pair-notes.ts:66:180` | `ctx.userId ?? OWNER` | 没数 |
| `peerToolContext` | `src/agents/peer-agent.ts:97:34` | `scope.userId ?? OWNER` | 没数 |
| `sessionRun` | `src/agents/peer-agent.ts:145:34` | `scope.userId ?? OWNER` | 没数 |
| `peerToolCall` | `src/agents/peer-agent.ts:202:80` | `scope.userId ?? OWNER` | 没数 |
| `probeProfile` | `src/agents/probe.ts:251:79` | `userId = OWNER` | 6；显式 undefined / void 0 |
| `probeOn` | `src/agents/probe.ts:257:89` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `runProtectedCommand` | `src/agents/protected-run.ts:60:68` | `ctx.userId ?? OWNER` | 没数 |
| `runAccount` | `src/agents/run-account.ts:21:78` | `userId: string = OWNER` | 0；显式 undefined / void 0 |
| `runAccount` | `src/agents/run-account.ts:33:66` | `use?.holder ?? own?.userId ?? choice?.holder ?? OWNER` | 没数 |
| `listAgentProfiles` | `src/agents/runner.ts:161:54` | `userId = OWNER` | 14；显式 undefined / void 0 |
| `lessonsOfTask` | `src/agents/runner.ts:330:115` | `input.userId ?? OWNER` | 没数 |
| `accountProfile` | `src/agents/runner.ts:573:43` | `input.userId ?? OWNER` | 没数 |
| `prepareRun` | `src/agents/runner.ts:909:129` | `account?.userId ?? OWNER` | 没数 |
| `overHttp` | `src/agents/runner.ts:1289:63` | `input.userId ?? OWNER` | 没数 |
| `cloudWorkspace` | `src/agents/runner.ts:1296:113` | `input.userId ?? OWNER` | 没数 |
| `supports` | `src/agents/runner.ts:1299:121` | `input.userId ?? OWNER` | 没数 |
| `runRoleOnce` | `src/agents/runner.ts:1416:110` | `input.userId ?? OWNER` | 没数 |
| `runRoleOnce` | `src/agents/runner.ts:1468:109` | `input.userId ?? OWNER` | 没数 |
| `reorder` | `src/agents/runner.ts:1514:110` | `input.userId ?? OWNER` | 没数 |
| `runRoleOnce` | `src/agents/runner.ts:1619:105` | `input.userId ?? OWNER` | 没数 |


### default · agents（4）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `probeContext` | `src/agents/sandbox-conformance.ts:440:42` | `userId = OWNER` | 2；显式 undefined / void 0 |
| `spaceWorkPayer` | `src/agents/space-payer.ts:26:22` | `run.userId ?? OWNER` | 没数 |
| `claimSteering` | `src/agents/steer.ts:99:36` | `input.userId ?? OWNER` | 没数 |
| `claimSteering` | `src/agents/steer.ts:99:97` | `(next.input.userId as string \| undefined) ?? OWNER` | 没数 |
| `supervisorCommand` | `src/agents/supervisor-command.ts:29:32` | `inb.userId ?? OWNER` | 没数 |
| `inScope` | `src/agents/tools.ts:326:35` | `ctx.userId ?? OWNER` | 没数 |
| `codeSpace` | `src/agents/tools.ts:346:124` | `ctx.userId ?? OWNER` | 没数 |
| `asCitedText` | `src/agents/tools.ts:391:52` | `ctx.userId ?? OWNER` | 没数 |
| `asCitedText` | `src/agents/tools.ts:397:60` | `ctx.userId ?? OWNER` | 没数 |
| `larkMessageSource` | `src/agents/tools.ts:421:75` | `ctx.userId ?? OWNER` | 没数 |
| `resolveSource` | `src/agents/tools.ts:466:81` | `ctx.userId ?? OWNER` | 没数 |
| `viewSearch` | `src/agents/tools.ts:523:52` | `ctx.userId ?? OWNER` | 没数 |
| `viewSearch` | `src/agents/tools.ts:524:56` | `ctx.userId ?? OWNER` | 没数 |
| `viewSearch` | `src/agents/tools.ts:524:125` | `ctx.userId ?? OWNER` | 没数 |
| `viewSearch` | `src/agents/tools.ts:526:64` | `ctx.userId ?? OWNER` | 没数 |
| `viewSearch` | `src/agents/tools.ts:528:45` | `ctx.userId ?? OWNER` | 没数 |
| `relinkSpace` | `src/agents/tools.ts:539:81` | `ctx.userId ?? OWNER` | 没数 |
| `manageSpaces` | `src/agents/tools.ts:544:48` | `ctx.userId ?? OWNER` | 没数 |
| `connect_repository.handler` | `src/agents/tools.ts:618:87` | `ctx.userId ?? OWNER` | 没数 |
| `who_can.handler` | `src/agents/tools.ts:634:125` | `ctx.userId ?? OWNER` | 没数 |
| `noteRead` | `src/agents/tools.ts:808:49` | `ctx.userId ?? OWNER` | 没数 |
| `read_source.handler` | `src/agents/tools.ts:844:102` | `ctx.userId ?? OWNER` | 没数 |
| `source_outline.handler` | `src/agents/tools.ts:945:50` | `ctx.userId ?? OWNER` | 没数 |
| `scan.handler` | `src/agents/tools.ts:969:34` | `ctx.userId ?? OWNER` | 没数 |
| `list_sources.handler` | `src/agents/tools.ts:1063:180` | `ctx.userId ?? OWNER` | 没数 |
| `set_source_attention.handler` | `src/agents/tools.ts:1113:24` | `ctx.userId ?? OWNER` | 没数 |
| `annotate_source.handler` | `src/agents/tools.ts:1154:50` | `ctx.userId ?? OWNER` | 没数 |
| `propose_ai_policy.handler` | `src/agents/tools.ts:1402:24` | `ctx.userId ?? OWNER` | 没数 |
| `list_ai_backends.handler` | `src/agents/tools.ts:1458:91` | `ctx.userId ?? OWNER` | 没数 |
| `assistantTaskScope` | `src/agents/tools.ts:1475:27` | `ctx.userId ?? OWNER` | 没数 |
| `authorizedWork` | `src/agents/tools.ts:1618:75` | `ctx.userId ?? OWNER` | 没数 |
| `authorizedWork` | `src/agents/tools.ts:1623:100` | `ctx.userId ?? OWNER` | 没数 |
| `authorizedWork` | `src/agents/tools.ts:1629:143` | `ctx.userId ?? OWNER` | 没数 |
| `dispatch_work.handler` | `src/agents/tools.ts:1655:70` | `ctx.userId ?? OWNER` | 没数 |
| `dispatch_work.handler` | `src/agents/tools.ts:1656:78` | `ctx.userId ?? OWNER` | 没数 |
| `dispatch_work.handler` | `src/agents/tools.ts:1666:78` | `ctx.userId ?? OWNER` | 没数 |
| `work_status.handler` | `src/agents/tools.ts:1676:42` | `ctx.userId ?? OWNER` | 没数 |
| `work_review.handler` | `src/agents/tools.ts:1699:98` | `ctx.userId ?? OWNER` | 没数 |
| `work_review.handler` | `src/agents/tools.ts:1708:75` | `ctx.userId ?? OWNER` | 没数 |
| `requireWorkOperator` | `src/agents/tools.ts:1795:30` | `ctx.userId ?? OWNER` | 没数 |
| `ask_agent.handler` | `src/agents/tools.ts:1854:26` | `ctx.userId ?? OWNER` | 没数 |
| `personalSkillUser` | `src/agents/tools.ts:1882:30` | `ctx.userId ?? OWNER` | 没数 |
| `hiddenSkills` | `src/agents/tools.ts:1890:33` | `ctx.userId ?? OWNER` | 没数 |
| `list_recordings.handler` | `src/agents/tools.ts:1980:56` | `ctx.userId ?? OWNER` | 没数 |
| `read_recording.handler` | `src/agents/tools.ts:1999:115` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_spec_propose.handler` | `src/agents/tools.ts:2085:113` | `ctx.userId ?? OWNER` | 没数 |
| `propose_operation_rule.handler` | `src/agents/tools.ts:2108:24` | `ctx.userId ?? OWNER` | 没数 |
| `read_change.handler` | `src/agents/tools.ts:2150:24` | `ctx.userId ?? OWNER` | 没数 |
| `savePersonalFromTool` | `src/agents/tools.ts:2183:28` | `ctx.userId ?? OWNER` | 没数 |
| `save_skill.handler` | `src/agents/tools.ts:2221:48` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（5）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `save_skill.handler` | `src/agents/tools.ts:2229:32` | `ctx.userId ?? OWNER` | 没数 |
| `save_skill.handler` | `src/agents/tools.ts:2249:96` | `ctx.userId ?? OWNER` | 没数 |
| `save_skill.handler` | `src/agents/tools.ts:2254:80` | `ctx.userId ?? OWNER` | 没数 |
| `list_items.handler` | `src/agents/tools.ts:2501:56` | `ctx.userId ?? OWNER` | 没数 |
| `list_items.handler` | `src/agents/tools.ts:2504:132` | `ctx.userId ?? OWNER` | 没数 |
| `list_items.handler` | `src/agents/tools.ts:2510:299` | `ctx.userId ?? OWNER` | 没数 |
| `toolRunAudience` | `src/agents/tools.ts:2519:30` | `ctx.userId ?? OWNER` | 没数 |
| `list_runs.handler` | `src/agents/tools.ts:2529:64` | `ctx.userId ?? OWNER` | 没数 |
| `read_run.handler` | `src/agents/tools.ts:2590:53` | `ctx.userId ?? OWNER` | 没数 |
| `read_run.handler` | `src/agents/tools.ts:2592:32` | `ctx.userId ?? OWNER` | 没数 |
| `revise_reply_outcome.handler` | `src/agents/tools.ts:2757:53` | `ctx.userId ?? OWNER` | 没数 |
| `revise_reply_outcome.handler` | `src/agents/tools.ts:2759:24` | `ctx.userId ?? OWNER` | 没数 |
| `collect_eval_case.handler` | `src/agents/tools.ts:2819:38` | `ctx.userId ?? OWNER` | 没数 |
| `nominate_distill.handler` | `src/agents/tools.ts:2867:26` | `ctx.userId ?? OWNER` | 没数 |
| `take_over_run.handler` | `src/agents/tools.ts:2931:53` | `ctx.userId ?? OWNER` | 没数 |
| `take_over_run.handler` | `src/agents/tools.ts:2933:114` | `ctx.userId ?? OWNER` | 没数 |
| `write_page.handler` | `src/agents/tools.ts:3010:71` | `ctx.userId ?? OWNER` | 没数 |
| `answer_wiki_question.handler` | `src/agents/tools.ts:3075:103` | `ctx.userId ?? OWNER` | 没数 |
| `remember.handler` | `src/agents/tools.ts:3190:61` | `ctx.userId ?? OWNER` | 没数 |
| `remember.handler` | `src/agents/tools.ts:3223:109` | `ctx.userId ?? OWNER` | 没数 |
| `flowItem` | `src/agents/tools.ts:3452:55` | `ctx.userId ?? OWNER` | 没数 |
| `flowItem` | `src/agents/tools.ts:3453:52` | `ctx.userId ?? OWNER` | 没数 |
| `flowItem` | `src/agents/tools.ts:3454:51` | `ctx.userId ?? OWNER` | 没数 |
| `flowItem` | `src/agents/tools.ts:3455:38` | `ctx.userId ?? OWNER` | 没数 |
| `flowActor` | `src/agents/tools.ts:3459:148` | `ctx.userId ?? OWNER` | 没数 |
| `heldStage` | `src/agents/tools.ts:3465:32` | `ctx.userId ?? OWNER` | 没数 |
| `attach_object.handler` | `src/agents/tools.ts:3478:129` | `ctx.userId ?? OWNER` | 没数 |
| `study_push.handler` | `src/agents/tools.ts:3506:178` | `ctx.userId ?? OWNER` | 没数 |
| `revise_study_finding.handler` | `src/agents/tools.ts:3566:54` | `ctx.userId ?? OWNER` | 没数 |
| `queue_study_fixes.handler` | `src/agents/tools.ts:3580:151` | `ctx.userId ?? OWNER` | 没数 |
| `queue_study_fixes.handler` | `src/agents/tools.ts:3582:81` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3608:51` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3612:160` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3616:54` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3617:52` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3629:39` | `ctx.userId ?? OWNER` | 没数 |
| `flowRefs` | `src/agents/tools.ts:3636:53` | `ctx.userId ?? OWNER` | 没数 |
| `save_flow.handler` | `src/agents/tools.ts:3653:24` | `ctx.userId ?? OWNER` | 没数 |
| `claim_commits.handler` | `src/agents/tools.ts:3662:69` | `ctx.userId ?? OWNER` | 没数 |
| `meeting_outcomes.handler` | `src/agents/tools.ts:3694:180` | `ctx.userId ?? OWNER` | 没数 |
| `line_people.handler` | `src/agents/tools.ts:3723:33` | `ctx.userId ?? OWNER` | 没数 |
| `propose_lines.handler` | `src/agents/tools.ts:3759:67` | `ctx.userId ?? OWNER` | 没数 |
| `read_flow_reviews.handler` | `src/agents/tools.ts:3826:66` | `ctx.userId ?? OWNER` | 没数 |
| `notOwnersBusiness` | `src/agents/tools.ts:3855:29` | `ctx.userId ?? OWNER` | 没数 |
| `forGroupMember` | `src/agents/tools.ts:3882:31` | `ctx.userId ?? OWNER` | 没数 |
| `turnLine` | `src/agents/tools.ts:3895:111` | `ctx.userId ?? OWNER` | 没数 |
| `turnLine` | `src/agents/tools.ts:3897:92` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:3979:66` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:3980:105` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:3983:46` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（6）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `upsert_item.handler` | `src/agents/tools.ts:3986:34` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:3991:103` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4012:39` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4024:68` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4025:61` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4029:282` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4082:107` | `ctx.userId ?? OWNER` | 没数 |
| `upsert_item.handler` | `src/agents/tools.ts:4083:112` | `ctx.userId ?? OWNER` | 没数 |
| `settle_items.handler` | `src/agents/tools.ts:4116:68` | `ctx.userId ?? OWNER` | 没数 |
| `settle_items.handler` | `src/agents/tools.ts:4118:44` | `ctx.userId ?? OWNER` | 没数 |
| `settle_items.handler` | `src/agents/tools.ts:4124:59` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4181:64` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4182:55` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4185:99` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4187:76` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4190:52` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4190:104` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4191:59` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4191:97` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4197:49` | `ctx.userId ?? OWNER` | 没数 |
| `read_item.handler` | `src/agents/tools.ts:4198:208` | `ctx.userId ?? OWNER` | 没数 |
| `inspect_item_notification.handler` | `src/agents/tools.ts:4208:131` | `ctx.userId ?? OWNER` | 没数 |
| `read_item_repair.handler` | `src/agents/tools.ts:4221:117` | `ctx.userId ?? OWNER` | 没数 |
| `refresh_item_notification.handler` | `src/agents/tools.ts:4240:44` | `ctx.userId ?? OWNER` | 没数 |
| `refresh_item_notification.handler` | `src/agents/tools.ts:4243:71` | `ctx.userId ?? OWNER` | 没数 |
| `refresh_item_notification.handler` | `src/agents/tools.ts:4248:135` | `ctx.userId ?? OWNER` | 没数 |
| `routeItemProgress` | `src/agents/tools.ts:4270:59` | `ctx.userId ?? OWNER` | 没数 |
| `routeItemProgress` | `src/agents/tools.ts:4271:53` | `ctx.userId ?? OWNER` | 没数 |
| `routeItemProgress` | `src/agents/tools.ts:4272:88` | `ctx.userId ?? OWNER` | 没数 |
| `routeItemProgress` | `src/agents/tools.ts:4274:49` | `ctx.userId ?? OWNER` | 没数 |
| `routeItemProgress` | `src/agents/tools.ts:4276:88` | `ctx.userId ?? OWNER` | 没数 |
| `findingWriter` | `src/agents/tools.ts:4297:32` | `ctx.userId ?? OWNER` | 没数 |
| `wholeChatToItem` | `src/agents/tools.ts:4322:32` | `ctx.userId ?? OWNER` | 没数 |
| `read_findings.handler` | `src/agents/tools.ts:4374:34` | `ctx.userId ?? OWNER` | 没数 |
| `read_profile.handler` | `src/agents/tools.ts:4448:50` | `ctx.userId ?? OWNER` | 没数 |
| `list_item_proposals.handler` | `src/agents/tools.ts:4460:54` | `ctx.userId ?? OWNER` | 没数 |
| `list_item_proposals.handler` | `src/agents/tools.ts:4461:194` | `ctx.userId ?? OWNER` | 没数 |
| `resolve_item_proposal.handler` | `src/agents/tools.ts:4474:44` | `ctx.userId ?? OWNER` | 没数 |
| `resolve_item_proposal.handler` | `src/agents/tools.ts:4486:182` | `ctx.userId ?? OWNER` | 没数 |
| `repair_item_association.handler` | `src/agents/tools.ts:4508:90` | `ctx.userId ?? OWNER` | 没数 |
| `repair_item_association.handler` | `src/agents/tools.ts:4560:137` | `ctx.userId ?? OWNER` | 没数 |
| `learningGoal` | `src/agents/tools.ts:4578:38` | `ctx.userId ?? OWNER` | 没数 |
| `make_qr.handler` | `src/agents/tools.ts:4675:42` | `ctx.userId ?? OWNER` | 没数 |
| `learning_progress.handler` | `src/agents/tools.ts:4691:101` | `ctx.userId ?? OWNER` | 没数 |
| `larkPost` | `src/agents/tools.ts:4795:98` | `ctx.userId ?? OWNER` | 没数 |
| `larkPost` | `src/agents/tools.ts:4869:38` | `ctx.userId ?? OWNER` | 没数 |
| `larkPost` | `src/agents/tools.ts:4876:70` | `ctx.userId ?? OWNER` | 没数 |
| `lark_send.handler` | `src/agents/tools.ts:4936:61` | `ctx.userId ?? OWNER` | 没数 |
| `runSendFile` | `src/agents/tools.ts:5120:30` | `ctx.userId ?? OWNER` | 没数 |
| `metric_define.handler` | `src/agents/tools.ts:5348:63` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（7）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `metric_define.handler` | `src/agents/tools.ts:5352:26` | `ctx.userId ?? OWNER` | 没数 |
| `metric_define.handler` | `src/agents/tools.ts:5370:54` | `ctx.userId ?? OWNER` | 没数 |
| `lark_invite.handler` | `src/agents/tools.ts:5481:37` | `ctx.userId ?? OWNER` | 没数 |
| `lark_invite.handler` | `src/agents/tools.ts:5483:84` | `ctx.userId ?? OWNER` | 没数 |
| `lark_invite.handler` | `src/agents/tools.ts:5497:60` | `ctx.userId ?? OWNER` | 没数 |
| `lark_invite.handler` | `src/agents/tools.ts:5515:204` | `ctx.userId ?? OWNER` | 没数 |
| `inviteHere` | `src/agents/tools.ts:5551:147` | `ctx.userId ?? OWNER` | 没数 |
| `lark_chat_create.handler` | `src/agents/tools.ts:5680:37` | `ctx.userId ?? OWNER` | 没数 |
| `ask_member_progress.handler` | `src/agents/tools.ts:5733:24` | `ctx.userId ?? OWNER` | 没数 |
| `ownTurn` | `src/agents/tools.ts:5790:30` | `ctx.userId ?? OWNER` | 没数 |
| `fileInto` | `src/agents/tools.ts:5870:30` | `ctx.userId ?? OWNER` | 没数 |
| `read_situation_review.handler` | `src/agents/tools.ts:5920:64` | `ctx.userId ?? OWNER` | 没数 |
| `mark_situation.handler` | `src/agents/tools.ts:5928:64` | `ctx.userId ?? OWNER` | 没数 |
| `ruleSpace` | `src/agents/tools.ts:5952:31` | `ctx.userId ?? OWNER` | 没数 |
| `save_rule.handler` | `src/agents/tools.ts:5984:40` | `ctx.userId ?? OWNER` | 没数 |
| `save_rule.handler` | `src/agents/tools.ts:5996:34` | `ctx.userId ?? OWNER` | 没数 |
| `save_rule.handler` | `src/agents/tools.ts:6028:31` | `ctx.userId ?? OWNER` | 没数 |
| `ask_user.handler` | `src/agents/tools.ts:6109:30` | `ctx.userId ?? OWNER` | 没数 |
| `wait_answer.handler` | `src/agents/tools.ts:6151:39` | `ctx.userId ?? OWNER` | 没数 |
| `wait_answer.handler` | `src/agents/tools.ts:6151:80` | `ctx.userId ?? OWNER` | 没数 |
| `wait_answer.handler` | `src/agents/tools.ts:6158:109` | `ctx.userId ?? OWNER` | 没数 |
| `withdraw_ask.handler` | `src/agents/tools.ts:6175:30` | `ctx.userId ?? OWNER` | 没数 |
| `suggest_next.handler` | `src/agents/tools.ts:6216:78` | `ctx.userId ?? OWNER` | 没数 |
| `show.handler` | `src/agents/tools.ts:6238:175` | `ctx.userId ?? OWNER` | 没数 |
| `fillPages` | `src/agents/tools.ts:6248:95` | `ctx.userId ?? OWNER` | 没数 |
| `fillImages` | `src/agents/tools.ts:6299:158` | `ctx.userId ?? OWNER` | 没数 |
| `ui_page.handler` | `src/agents/tools.ts:6335:175` | `ctx.userId ?? OWNER` | 没数 |
| `propose_probe.handler` | `src/agents/tools.ts:6381:24` | `ctx.userId ?? OWNER` | 没数 |
| `wakeOnMessageRule` | `src/agents/tools.ts:6462:22` | `ctx.userId ?? OWNER` | 没数 |
| `wake.handler` | `src/agents/tools.ts:6519:46` | `ctx.userId ?? OWNER` | 没数 |
| `notify.handler` | `src/agents/tools.ts:6602:48` | `actingFor(ctx) ?? ctx.userId ?? OWNER` | 没数 |
| `uidesign_brief.handler` | `src/agents/tools.ts:6690:66` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_brief.handler` | `src/agents/tools.ts:6694:37` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_start.handler` | `src/agents/tools.ts:6718:66` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_start.handler` | `src/agents/tools.ts:6720:80` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_continue.handler` | `src/agents/tools.ts:6736:56` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_continue.handler` | `src/agents/tools.ts:6741:67` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_comments.handler` | `src/agents/tools.ts:6789:57` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_status.handler` | `src/agents/tools.ts:6798:51` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_proto_promote.handler` | `src/agents/tools.ts:6812:32` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_fix.handler` | `src/agents/tools.ts:6834:32` | `ctx.userId ?? OWNER` | 没数 |
| `describe_source.handler` | `src/agents/tools.ts:6849:50` | `ctx.userId ?? OWNER` | 没数 |
| `write_file.handler` | `src/agents/tools.ts:6888:70` | `ctx.userId ?? OWNER` | 没数 |
| `write_file.handler` | `src/agents/tools.ts:6892:42` | `ctx.userId ?? OWNER` | 没数 |
| `import_url.handler` | `src/agents/tools.ts:6955:127` | `ctx.userId ?? OWNER` | 没数 |
| `report_rule_failure.handler` | `src/agents/tools.ts:7060:56` | `ctx.userId ?? OWNER` | 没数 |
| `act_as.handler` | `src/agents/tools.ts:7071:65` | `ctx.userId ?? OWNER` | 没数 |
| `featureGate` | `src/agents/tools.ts:7099:48` | `ctx.larkUserId ?? ctx.userId ?? OWNER` | 没数 |
| `ownerOnly` | `src/agents/tools.ts:7105:48` | `ctx.larkUserId ?? ctx.userId ?? OWNER` | 没数 |
| `ownerOnly` | `src/agents/tools.ts:7108:47` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（8）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `ownerDocGate` | `src/agents/tools.ts:7123:48` | `ctx.larkUserId ?? ctx.userId ?? OWNER` | 没数 |
| `ownerDocGate` | `src/agents/tools.ts:7124:45` | `ctx.userId ?? OWNER` | 没数 |
| `lark_doc_authorize.handler` | `src/agents/tools.ts:7154:50` | `ctx.larkUserId ?? ctx.userId ?? OWNER` | 没数 |
| `lark_doc_authorize.handler` | `src/agents/tools.ts:7155:33` | `ctx.userId ?? OWNER` | 没数 |
| `botForRequester` | `src/agents/tools.ts:7221:22` | `ctx.userId ?? OWNER` | 没数 |
| `ownerDenied` | `src/agents/tools.ts:7242:40` | `ctx.larkUserId ?? ctx.userId ?? OWNER` | 没数 |
| `messageFileText` | `src/agents/tools.ts:7484:52` | `ctx.userId ?? OWNER` | 没数 |
| `lark_chat_history.handler` | `src/agents/tools.ts:7513:35` | `ctx.userId ?? OWNER` | 没数 |
| `sync_branch.handler` | `src/agents/tools.ts:7641:94` | `ctx.userId ?? OWNER` | 没数 |
| `delegate_code.handler` | `src/agents/tools.ts:7713:159` | `ctx.userId ?? OWNER` | 没数 |
| `delegate_code.handler` | `src/agents/tools.ts:7726:75` | `ctx.userId ?? OWNER` | 没数 |
| `delegate_code.handler` | `src/agents/tools.ts:7746:29` | `ctx.userId ?? OWNER` | 没数 |
| `delegate_code.handler` | `src/agents/tools.ts:7754:97` | `ctx.userId ?? OWNER` | 没数 |
| `itemFor` | `src/agents/tools.ts:7770:55` | `ctx.userId ?? OWNER` | 没数 |
| `itemFor` | `src/agents/tools.ts:7772:38` | `ctx.userId ?? OWNER` | 没数 |
| `share_review.handler` | `src/agents/tools.ts:7791:32` | `ctx.userId ?? OWNER` | 没数 |
| `review_branch.handler` | `src/agents/tools.ts:7841:24` | `ctx.userId ?? OWNER` | 没数 |
| `review_branch.handler` | `src/agents/tools.ts:7862:33` | `ctx.userId ?? OWNER` | 没数 |
| `supervisorTask` | `src/agents/tools.ts:7911:30` | `ctx.userId ?? OWNER` | 没数 |
| `web_research.handler` | `src/agents/tools.ts:7948:123` | `ctx.userId ?? OWNER` | 没数 |
| `web_research_status.handler` | `src/agents/tools.ts:7958:126` | `ctx.userId ?? OWNER` | 没数 |
| `start_long_task.handler` | `src/agents/tools.ts:7971:77` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8061:73` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8087:107` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8105:83` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8133:116` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8138:50` | `ctx.userId ?? OWNER` | 没数 |
| `continue_code_run.handler` | `src/agents/tools.ts:8159:234` | `ctx.userId ?? OWNER` | 没数 |
| `fixFindings` | `src/agents/tools.ts:8180:186` | `ctx.userId ?? OWNER` | 没数 |
| `steerable` | `src/agents/tools.ts:8188:49` | `ctx.userId ?? OWNER` | 没数 |
| `messageRound` | `src/agents/tools.ts:8212:73` | `ctx.userId ?? OWNER` | 没数 |
| `resplit_change_points.handler` | `src/agents/tools.ts:8324:108` | `ctx.userId ?? OWNER` | 没数 |
| `retry_code_progress.handler` | `src/agents/tools.ts:8341:43` | `ctx.userId ?? OWNER` | 没数 |
| `add_users.handler` | `src/agents/tools.ts:8452:24` | `ctx.userId ?? OWNER` | 没数 |
| `visible` | `src/agents/tools.ts:8540:163` | `ctx.userId ?? OWNER` | 没数 |
| `apply_code_run.handler` | `src/agents/tools.ts:8728:24` | `ctx.userId ?? OWNER` | 没数 |
| `name_work_branch.handler` | `src/agents/tools.ts:8759:94` | `ctx.userId ?? OWNER` | 没数 |
| `code_branch.handler` | `src/agents/tools.ts:8779:24` | `ctx.userId ?? OWNER` | 没数 |
| `code_git_status.handler` | `src/agents/tools.ts:8849:24` | `ctx.userId ?? OWNER` | 没数 |
| `code_git_status.handler` | `src/agents/tools.ts:8850:43` | `ctx.userId ?? OWNER` | 没数 |
| `code_git_action.handler` | `src/agents/tools.ts:8861:24` | `ctx.userId ?? OWNER` | 没数 |
| `code_ci.handler` | `src/agents/tools.ts:8880:32` | `ctx.userId ?? OWNER` | 没数 |
| `split_requirements.handler` | `src/agents/tools.ts:8967:108` | `ctx.userId ?? OWNER` | 没数 |
| `propose_repo_lesson.handler` | `src/agents/tools.ts:9071:53` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_lint.handler` | `src/agents/tools.ts:9472:54` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_lint.handler` | `src/agents/tools.ts:9496:117` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_check.handler` | `src/agents/tools.ts:9540:147` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_check.handler` | `src/agents/tools.ts:9569:53` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_check.handler` | `src/agents/tools.ts:9570:79` | `ctx.userId ?? OWNER` | 没数 |
| `protoSceneAddress` | `src/agents/tools.ts:9624:46` | `ctx.userId ?? OWNER` | 没数 |


### default · agents（9）

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `uidesign_probe.handler` | `src/agents/tools.ts:9670:34` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_findings.handler` | `src/agents/tools.ts:9758:51` | `ctx.userId ?? OWNER` | 没数 |
| `uidesign_findings.handler` | `src/agents/tools.ts:9763:74` | `ctx.userId ?? OWNER` | 没数 |
| `designOfRunId` | `src/agents/tools.ts:9887:42` | `ctx.userId ?? OWNER` | 没数 |
| `read_design.handler` | `src/agents/tools.ts:9946:66` | `ctx.userId ?? OWNER` | 没数 |
| `read_design.handler` | `src/agents/tools.ts:9947:73` | `ctx.userId ?? OWNER` | 没数 |
| `assess_design.handler` | `src/agents/tools.ts:9978:95` | `ctx.userId ?? OWNER` | 没数 |
| `assess_design.handler` | `src/agents/tools.ts:9981:78` | `ctx.userId ?? OWNER` | 没数 |
| `settle_design.handler` | `src/agents/tools.ts:10006:49` | `ctx.userId ?? OWNER` | 没数 |
| `settle_code_task.handler` | `src/agents/tools.ts:10113:36` | `ctx.userId ?? OWNER` | 没数 |
| `settle_code_task.handler` | `src/agents/tools.ts:10140:57` | `ctx.userId ?? OWNER` | 没数 |
| `plugin_query.handler` | `src/agents/tools.ts:10301:69` | `ctx.userId ?? OWNER` | 没数 |
| `plugin_put.handler` | `src/agents/tools.ts:10318:67` | `ctx.userId ?? OWNER` | 没数 |
| `saveSourceFor` | `src/agents/tools.ts:10333:240` | `ctx.userId ?? OWNER` | 没数 |
| `watchesFor` | `src/agents/tools.ts:10342:32` | `ctx.userId ?? OWNER` | 没数 |
| `contextToolNames` | `src/agents/tools.ts:10388:36` | `ctx.userId ?? OWNER` | 没数 |
| `contextToolNames` | `src/agents/tools.ts:10390:42` | `ctx.userId ?? OWNER` | 没数 |
| `forReader` | `src/agents/tools.ts:10540:63` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10563:76` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10580:32` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10591:68` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10621:65` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10622:70` | `ctx.userId ?? OWNER` | 没数 |
| `callToolNow` | `src/agents/tools.ts:10629:75` | `acting ?? ctx.userId ?? OWNER` | 没数 |
| `followFrom` | `src/agents/tools.ts:10680:70` | `ctx.userId ?? OWNER` | 没数 |
| `mine` | `src/agents/tools.ts:10697:158` | `ctx.userId ?? OWNER` | 没数 |
| `runTool` | `src/agents/tools.ts:10717:74` | `ctx.userId ?? OWNER` | 没数 |
| `runWithLarkIdentity` | `src/agents/tools.ts:10737:31` | `ctx.userId ?? OWNER` | 没数 |
| `held` | `src/agents/tools.ts:10798:35` | `ctx.userId ?? OWNER` | 没数 |
| `held` | `src/agents/tools.ts:10811:136` | `ctx.userId ?? OWNER` | 没数 |
| `<module>` | `src/agents/tools.ts:10819:30` | `s.userId ?? OWNER` | 没数 |

### default · auth

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `toolAllowed` | `src/auth/tools.ts:148:66` | `userId ?? OWNER` | 没数 |

### default · channels

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `failureReply` | `src/channels/common.ts:63:34` | `input.userId ?? OWNER` | 没数 |
| `botSender` | `src/channels/lark-bots.ts:125:83` | `bot.userId ?? OWNER` | 没数 |
| `importLarkDocument` | `src/channels/lark-docs.ts:806:56` | `acting?.userId ?? OWNER` | 没数 |
| `withLarkDocReader` | `src/channels/lark-docs.ts:1008:37` | `meta.capturedBy ?? OWNER` | 没数 |
| `continueRefresh` | `src/channels/lark-docs.ts:1172:39` | `meta.capturedBy ?? OWNER` | 没数 |
| `checkLarkDocs` | `src/channels/lark-docs.ts:1314:52` | `r.m.capturedBy ?? OWNER` | 没数 |
| `runInvites` | `src/channels/lark-invite.ts:322:27` | `opts.as ?? OWNER` | 没数 |
| `captureRecentDocs` | `src/channels/lark-personal.ts:699:47` | `who?.userId ?? OWNER` | 没数 |
| `memoriesFor` | `src/channels/lark-watch.ts:315:79` | `userId = OWNER` | 没数 |
| `view` | `src/channels/listen-http.ts:84:52` | `viewer = OWNER` | 没数 |
| `memoriesFrom` | `src/channels/listen-http.ts:116:59` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `server.put(/api/cases/:id)` | `src/channels/listen-http.ts:347:24` | `of?.userId ?? OWNER` | 没数 |
| `saveContext` | `src/channels/listen.ts:365:166` | `one<{ u: string }>(app.db, "select coalesce(user_id, 'owner') u from items where id = ?", itemId)?.u ?? prev?.userId ?? OWNER` | 没数 |
| `saveContext` | `src/channels/listen.ts:365:206` | `prev?.userId ?? input.userId ?? OWNER` | 没数 |
| `ownerFollowUp` | `src/channels/notify-gate.ts:189:85` | `userId: string = OWNER` | 0；显式 undefined / void 0 |

### default · core

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `captureSpace` | `src/core/capture-space.ts:49:74` | `userId: string = OWNER` | 16；显式 undefined / void 0 |
| `lookupId` | `src/core/lookup.ts:30:58` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `forwardToHome` | `src/core/mesh-write.ts:90:22` | `ctx.userId ?? OWNER` | 没数 |
| `serveAcp` | `src/core/peer-acp.ts:106:82` | `url.searchParams.get("member") \|\| OWNER` | 没数 |
| `invite` | `src/core/peers.ts:126:52` | `opts.userId ?? OWNER` | 没数 |
| `userBy` | `src/core/run-trigger.ts:36:24` | `userId ?? OWNER` | 没数 |
| `shareScope` | `src/core/shares.ts:58:45` | `r.user_id ?? OWNER` | 没数 |
| `save` | `src/core/shares.ts:191:42` | `input.userId ?? OWNER` | 没数 |
| `shareReview` | `src/core/shares.ts:211:69` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `listShares` | `src/core/shares.ts:317:47` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `revokeShare` | `src/core/shares.ts:335:60` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `accessibleSpaces` | `src/core/users.ts:154:61` | `userId: string = OWNER` | 0；显式 undefined / void 0 |

### default · data

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `defineMetric` | `src/data/metrics.ts:189:49` | `by.userId ?? OWNER` | 没数 |
| `defineMetric` | `src/data/metrics.ts:207:48` | `by.userId ?? OWNER` | 没数 |
| `defineMetric` | `src/data/metrics.ts:238:105` | `by.userId ?? OWNER` | 没数 |

### default · evals

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `evalRetrieval` | `src/evals/retrieval.ts:35:33` | `opts.userId ?? OWNER` | 没数 |
| `startEval` | `src/evals/run.ts:641:34` | `input.userId ?? OWNER` | 没数 |
| `listEvals` | `src/evals/run.ts:730:124` | `opts.userId ?? OWNER` | 没数 |
| `getEval` | `src/evals/run.ts:737:56` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `compareConfigs` | `src/evals/run.ts:770:85` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `caseQuestions` | `src/evals/turns.ts:46:84` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `caseQuestions` | `src/evals/turns.ts:70:27` | `row.user_id ?? OWNER` | 没数 |

### default · flows

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `chatFacts` | `src/flows/blocker-facts.ts:106:62` | `bot.userId ?? OWNER` | 没数 |
| `readable` | `src/flows/commits.ts:35:51` | `user = OWNER` | 没数 |
| `itemsFollowing` | `src/flows/follow.ts:121:35` | `item.user_id ?? OWNER` | 没数 |
| `actionTarget` | `src/flows/object-actions.ts:51:45` | `ctx.userId ?? OWNER` | 没数 |
| `afterAction` | `src/flows/object-actions.ts:75:45` | `ctx.userId ?? OWNER` | 没数 |
| `personStagesFor` | `src/flows/people.ts:119:41` | `r.owner ?? OWNER` | 没数 |
| `holdsStage` | `src/flows/people.ts:143:42` | `row?.owner ?? OWNER` | 没数 |

### default · items

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `syncAssigned` | `src/items/assigned-sweep.ts:37:54` | `ctx.userId ?? OWNER` | 没数 |
| `runUser` | `src/items/lines.ts:83:148` | `one<{ u: string }>(app.db, "select coalesce(user_id, 'owner') u from runs where id = ?", runId)?.u ?? OWNER` | 没数 |
| `newNextSteps` | `src/items/lines.ts:198:49` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `markNextShown` | `src/items/lines.ts:205:67` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `lineNextDue` | `src/items/lines.ts:213:65` | `userId = OWNER` | 1；显式 undefined / void 0 |
| `openLines` | `src/items/lines.ts:377:46` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `intoLine` | `src/items/lines.ts:389:109` | `it.user_id ?? OWNER` | 没数 |
| `askMemberProgress` | `src/items/member-progress.ts:73:74` | `input.by ?? OWNER` | 没数 |
| `askMemberProgress` | `src/items/member-progress.ts:85:89` | `input.by ?? OWNER` | 没数 |
| `askMemberProgress` | `src/items/member-progress.ts:88:26` | `input.by ?? OWNER` | 没数 |
| `linePeople` | `src/items/people.ts:103:120` | `one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId)?.u ?? OWNER` | 没数 |
| `personOn` | `src/items/people.ts:109:130` | `one<{ u: string }>(app.db, "select coalesce(user_id,'owner') u from items where id = ?", lineId)?.u ?? OWNER` | 没数 |
| `buildToday` | `src/items/today.ts:252:70` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `sendToday` | `src/items/today.ts:369:69` | `userId = OWNER` | 0；显式 undefined / void 0 |

### default · mocks

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `link_site.handler` | `src/mocks/sites.ts:96:24` | `ctx.userId ?? OWNER` | 没数 |

### default · plugins

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `handler` | `src/plugins/blocks.ts:173:36` | `ctx.userId ?? OWNER` | 没数 |
| `auditedCall` | `src/plugins/objects.ts:116:34` | `ctx.userId ?? OWNER` | 没数 |
| `asPlugin` | `src/plugins/registry.ts:237:32` | `ctx.userId ?? OWNER` | 没数 |
| `credential` | `src/plugins/registry.ts:365:121` | `asActing(ctx).userId ?? OWNER` | 没数 |
| `answer` | `src/plugins/sandbox.ts:143:126` | `need().userId ?? OWNER` | 没数 |
| `answer` | `src/plugins/sandbox.ts:151:63` | `x.userId ?? OWNER` | 没数 |
| `answer` | `src/plugins/sandbox.ts:157:51` | `need().userId ?? OWNER` | 没数 |
| `answer` | `src/plugins/sandbox.ts:170:62` | `x.userId ?? OWNER` | 没数 |
| `startSandbox` | `src/plugins/sandbox.ts:320:174` | `ctx.userId ?? OWNER` | 没数 |
| `startSandbox` | `src/plugins/sandbox.ts:320:299` | `ctx.userId ?? OWNER` | 没数 |
| `emitTelemetry` | `src/plugins/telemetry.ts:123:90` | `fact.userId ?? OWNER` | 没数 |

### default · remote

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `registerAskHandler(browser-login-propose)` | `src/remote/browser-login-tools.ts:162:32` | `ask.answeredBy ?? OWNER` | 没数 |
| `target` | `src/remote/browser-tabs-tools.ts:17:22` | `ctx.userId ?? OWNER` | 没数 |
| `currentDemo` | `src/remote/demos.ts:106:48` | `userId = OWNER` | 2；显式 undefined / void 0 |
| `getDemo` | `src/remote/demos.ts:112:56` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `attachRecording` | `src/remote/demos.ts:159:111` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `borrowProfile` | `src/remote/lending.ts:258:34` | `ctx.userId ?? OWNER` | 没数 |
| `profilesRoot` | `src/remote/profiles.ts:25:57` | `userId: string = OWNER` | 2；显式 undefined / void 0 |
| `profileDir` | `src/remote/sessions.ts:200:69` | `userId: string = OWNER` | 0；显式 undefined / void 0 |

### default · rules

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `ownersAgent` | `src/rules/acting.ts:14:114` | `ctx.userId ?? OWNER` | 没数 |
| `runOne` | `src/rules/probes.ts:154:25` | `o.userId ?? OWNER` | 没数 |

### default · search

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `pluginHitFilter` | `src/search/providers.ts:51:81` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `retrieve` | `src/search/providers.ts:65:33` | `opts.userId ?? OWNER` | 没数 |
| `rerankScores` | `src/search/rerank.ts:106:25` | `userId = OWNER` | 没数 |

### default · server

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `who` | `src/server/http.ts:290:96` | `(req as FastifyRequest & { userId?: string }).userId ?? OWNER` | 没数 |
| `gateCommand` | `src/server/http.ts:583:44` | `ctx.userId ?? OWNER` | 没数 |
| `server.post(/api/credentials/outcome)` | `src/server/http.ts:624:72` | `ctx.userId ?? OWNER` | 没数 |
| `server.get(/api/requirements/:id)` | `src/server/http.ts:2308:71` | `i.user_id ?? OWNER` | 没数 |
| `server.server.on(upgrade)` | `src/server/http.ts:2641:60` | `user ?? OWNER` | 没数 |

### default · situations

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `ownerConversation` | `src/situations/tools.ts:34:157` | `ctx.userId ?? OWNER` | 没数 |
| `updateFromTurn` | `src/situations/tools.ts:80:62` | `ctx.userId ?? OWNER` | 没数 |
| `escalateFromTurn` | `src/situations/tools.ts:109:62` | `ctx.userId ?? OWNER` | 没数 |
| `proposeFromSettle` | `src/situations/tools.ts:116:36` | `ctx.userId ?? OWNER` | 没数 |

### default · sources

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `ingestJudges` | `src/sources/archive.ts:210:58` | `memberOfSpace(app, spaceId) ?? OWNER` | 没数 |
| `chatBrief` | `src/sources/chat-brief.ts:99:40` | `reader.userId ?? OWNER` | 没数 |
| `chatFacts` | `src/sources/chat-brief.ts:151:57` | `reader.userId ?? OWNER` | 没数 |
| `copiesOf` | `src/sources/chat-copies.ts:69:143` | `r.owner_id ?? OWNER` | 没数 |
| `importFile` | `src/sources/import.ts:124:80` | `options.user ?? OWNER` | 没数 |
| `syncDirectorySpace` | `src/sources/import.ts:203:128` | `user = OWNER` | 3；显式 undefined / void 0 |
| `importDirectory` | `src/sources/import.ts:274:86` | `user = OWNER` | 1；显式 undefined / void 0 |
| `importUrl` | `src/sources/import.ts:329:58` | `opts.user ?? OWNER` | 没数 |
| `ingestChatContext` | `src/sources/ingest-context.ts:48:33` | `opts.userId ?? OWNER` | 没数 |
| `userOf` | `src/sources/people-work.ts:25:43` | `r.userId ?? OWNER` | 没数 |
| `subjectName` | `src/sources/profiles.ts:191:73` | `userId: string = OWNER` | 1；显式 undefined / void 0 |
| `profileMistakes` | `src/sources/profiles.ts:428:80` | `userId: string = OWNER` | 0；显式 undefined / void 0 |
| `chatProfile` | `src/sources/profiles.ts:458:72` | `userId: string = OWNER` | 1；显式 undefined / void 0 |
| `speakerProfiles` | `src/sources/profiles.ts:463:79` | `userId: string = OWNER` | 0；显式 undefined / void 0 |
| `batchPeople` | `src/sources/profiles.ts:494:35` | `reader.userId ?? OWNER` | 没数 |
| `chatOpenItems` | `src/sources/profiles.ts:528:74` | `userId: string = OWNER` | 0；显式 undefined / void 0 |
| `chatOpenItems` | `src/sources/profiles.ts:540:59` | `item.userId ?? OWNER` | 没数 |
| `lastFindings` | `src/sources/profiles.ts:548:100` | `userId: string = OWNER` | 0；显式 undefined / void 0 |
| `citationReach` | `src/sources/reach.ts:39:81` | `viewer: string = OWNER` | 1；显式 undefined / void 0 |
| `linesSection` | `src/sources/run-context.ts:153:33` | `root.userId ?? OWNER` | 没数 |

### default · uidesign

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `who` | `src/uidesign/figma-plugin/tools.ts:25:49` | `ctx.userId ?? OWNER` | 没数 |
| `lintFinishedTask` | `src/uidesign/finish-lint.ts:128:29` | `opts.userId ?? OWNER` | 没数 |

### default · web

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `researchStatus` | `src/web/research.ts:36:63` | `userId = OWNER` | 0；显式 undefined / void 0 |
| `registerWebRoutes` | `src/web/routes.ts:13:115` | `() => OWNER` | 没数 |

### default · wiki

| 函数 / 回调 | 位置 | 缺省或回退 | 漏传估算 / 处 |
| --- | --- | --- | --- |
| `createCorrection` | `src/wiki/corrections.ts:33:33` | `opts.userId ?? OWNER` | 没数 |
| `runCoverage` | `src/wiki/coverage.ts:86:87` | `opts.userId ?? OWNER` | 没数 |
| `nominate` | `src/wiki/distill.ts:234:32` | `input.userId ?? OWNER` | 没数 |
| `nominate` | `src/wiki/distill.ts:250:109` | `item?.user_id ?? self?.user_id ?? OWNER` | 没数 |
| `generateWiki` | `src/wiki/generate.ts:31:34` | `input.userId ?? OWNER` | 没数 |
| `writeAndVerify` | `src/wiki/verify.ts:271:123` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", ctx.run.id)?.user_id ?? OWNER` | 没数 |
| `startGeneration` | `src/wiki/verify.ts:422:104` | `input.userId ?? OWNER` | 没数 |
| `settleWikiRun` | `src/wiki/verify.ts:449:152` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", r.id)?.user_id ?? OWNER` | 没数 |
| `queueResolve` | `src/wiki/verify.ts:641:218` | `opts.userId ?? OWNER` | 没数 |
| `registerHandler(wiki-resolve)` | `src/wiki/verify.ts:685:123` | `one<{ user_id: string \| null }>(app.db, "select user_id from runs where id = ?", ctx.run.id)?.user_id ?? OWNER` | 没数 |

### 2.2 后台与定时任务的 literal

后台文件按 `jobs.ts`、`*-job.ts`、`*-jobs.ts`、`scheduler.ts`、`schedules.ts`、`cron.ts` 及 `*-schedule.ts` 识别。下表列出复核后仍属 `literal` 的全部位置；导入、缺省、收件人和资源比较已在对应分类内。

运行创建时仍可能完全省略 `userId`，这种写法没有 `OWNER` 标识符，见第 6 节。迁移这些任务时，应同时补齐创建入口的三个人。

| 函数 / 任务 | 位置 | 现在做什么 | 按 6.2 应该是谁 |
| --- | --- | --- | --- |
| `sweepItems` | `src/agents/jobs.ts:1435:134` | sweepItems：查询某人的事项清点是否已在运行；SQL 将旧记录的空 user_id 当成本人 | 受益人；旧记录归属由迁移边界解释，不能继续用空值代表管理员 |
| `registerHandler(item-settle)` | `src/agents/jobs.ts:1467:60` | item-settle 的持续跟进教学分支，读取已结束事项的上下文 | 受益人（事项 / 跟进发起人）；读取外部材料另用身份 |
| `sendItemDigests` | `src/agents/jobs.ts:1514:17` | sendItemDigests：决定是否把夜间复盘放进此人的摘要 | 受益人；复盘也要按此人隔离 |
| `sharedFactLines` | `src/agents/work-state-job.ts:24:28` | sharedFactLines：读取人物的画像事实，作为私人工作近况的材料 | 受益人；读取可见的画像，外部采集用身份 |
| `workFacts` | `src/agents/work-state-job.ts:96:60` | workFacts：列出本人的活跃事项 | 受益人（近况页的主人） |
| `workStateTask` | `src/agents/work-state-job.ts:266:55` | workStateTask：读取近况页主人的共享画像 | 受益人；不能借用付费人的私人上下文 |
| `workStateTask` | `src/agents/work-state-job.ts:291:59` | workStateTask：为人物卡读取历史画像纠错 | 受益人；画像可见范围随他 |
| `registerHandler(work-state)` | `src/agents/work-state-job.ts:318:268` | work-state：执行近况整理角色 | 受益人、身份、付费人分别取任务记录；当前 userId 一个字段不足以表达 |

这些位置都服务于某人的工作或事项，没有一处需要把受益人固定为实例管理员。`work-state` 还有固定的个人页路径、按 `sender_kind` 取发言和全库编码汇总，替换一个参数不足以把它变成多人任务。

## 3. 每类的替换办法

### default：在入口写清三个人

去掉内核函数的缺省用户。前台用已认证调用者，后台用任务创建时记录的受益人；连接和账号相关函数分别接身份、付费人。历史空 `user_id` 在一次迁移边界解释，不继续让每个函数自己回退。

```ts
// 前
function accessibleSpaces(app: App, userId = OWNER) { /* … */ }
// 后（示意）
function accessibleSpaces(app: App, userId: string) { /* … */ }
accessibleSpaces(app, run.beneficiary);
```

### literal：按这一实参在做什么拆开

直接传本人要先确定它在读取谁的上下文、借谁的连接、用谁的额度。个人近况和事项清点取受益人；外部平台读写取身份；AI 账号选取付费人。整机维护任务可以由管理员发起，任务记录仍需写明这三个人。

```ts
// 前
runRole(app, { role: "work-state", userId: OWNER });
// 后（示意）
runRole(app, { role: "work-state",
  beneficiary: task.beneficiary, identity: task.identity, payer: task.payer });
```

### gate：把实例管理与决定权分开

实例管理改用动作对应的全局权限项，权限项要显式授予，不能仅凭角色名字 `admin`。决定权走 6.3 的资源 → 空间 → 实例路由；提问记录可回答名单，答题时核对名单，不只判断当前用户是不是本人。

```ts
// 前
if (user !== OWNER) throw new HttpError(403, "仅本人");
// 后（示意）：实例管理
requirePerm(app, user, "settings.security.edit");
// 后（示意）：确认某项变更
const deciders = decisionRoute(app, action, resource);
requireDecider(user, deciders);
```

### owner-of：资源归属先于管理员例外

从资源记录取得主人，个人空间、连接、浏览器资料、令牌都按同一规则处理。某些操作可以另外授予管理员代管权限；借用连接和浏览器的同意仍由资源主人给出，不能把管理员权限当作他的同意。

```ts
// 前
const profileRoot = user === OWNER ? sharedRoot : memberRoot(user);
// 后（示意）
const profileRoot = profilesRoot(app, resource.ownerId);
requireResourceAction(app, user, resource, "manage");
```

### recipient：结果发给受益人

日常摘要、提醒和草稿确认发给运行的受益人，订阅类通知按订阅人展开。需要另一个人决定时，由决定权路由生成问题的收件人和可回答名单；通知收件人和审批人分别记录。

```ts
// 前
notify(app, { userId: OWNER, title, body });
// 后（示意）
notify(app, { userId: run.beneficiary, title, body });
```

### payer：选账号时取付费人

AI 额度、候选账号和回退账号由付费人及空间的付费策略决定。使用付费人的 AI 账号，不改变受益人的私人上下文或外部系统连接身份；现有 `space-payer`、`accountsDefault` 统一为运行的付费人入口。

```ts
// 前
selectAccount(app, OWNER, backend);
// 后（示意）
selectAccount(app, run.payer, backend);
const connection = connectionFor(app, run.identity, provider);
```

### other 与待看：身份边界保留，展示按读者转换

常量声明和从旧令牌、旧配置认出本人账号的入口需要保留迁移兼容。导入随运行引用减少，展示名字改用明确的读者和资源主人。第 6 节的待看项需要先明确维护对象，再选替换字段。

```ts
// 前
const label = user === OWNER ? "本人" : userName(app, user);
// 后（示意）
const label = user === reader ? "你" : userName(app, user);
```

## 4. 只给本人的 HTTP 接口

这份清单保留第 0 期的判定。查现行规则和下表三处待看项的结论，见[第三期接口复核](identity.md#8-哪些接口还只给本人用)。

`src/auth/routes.ts` 直接写有 153 条 `"owner"` 条目。展开 `src/auth/settings-sections.ts` 的 `ownerControls` 并按对象最终值去重后，实际生效的 `owner` 规则为 **262 条**。以下按处理函数所在目录分表，四条 `*` 规则各代表一个通配入口，不展开成无限条请求路径。

**管理员**是建议用指定权限项控制的实例操作，不表示当前内置 `admin` 已拥有该权限。**资源主人**需要从目标资源判断调用者。**可放开**表示已有空间权限或能力可以表达授权，同时必须给当前未过滤的查询补过滤；不是只把路由规则改成 `self`。

现有权限来自 `src/auth/permissions.ts:16` 的全局 / 空间权限与 `src/auth/capabilities.ts:13` 的能力目录。`settings.<区域>.view/edit` 按设置区域控制；需要新的权限项的条目明确写“要新增”。

长表中的位置是当前分支源码锚点。正文写处理函数的实际动作，不以 URL 名字代替判断。

| 建议类别 | 接口规则 |
| --- | --- |
| 资源主人 | 72 |
| 管理员 | 165 |
| 可放开 | 22 |
| 待看 | 3 |

### 接口 · auth

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/auth/providers/:id/app` | 修改供全体用户登录的 OAuth 应用配置（`manager`、`setAppConfig`、`loginProvider`）；`src/auth/http.ts:677` | 管理员 | settings.members.edit |

### 接口 · browser

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/browser/watches` | 列出当前人的网页观察（`listBrowserWatches`、`parseWatch`）；`src/browser/http.ts:8` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `POST /api/browser/watches` | 创建当前人的网页观察（`saveBrowserWatch`）；`src/browser/http.ts:7` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `PATCH /api/browser/watches/:id` | 修改网页观察（`patchBrowserWatch`）；`src/browser/http.ts:9` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `DELETE /api/browser/watches/:id` | 删除网页观察（`deleteBrowserWatch`）；`src/browser/http.ts:10` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `POST /api/browser/watches/:id/checked` | 记录网页核查结果（`checkedBrowserWatch`）；`src/browser/http.ts:11` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `POST /api/browser/watches/:id/changed` | 记录网页变化（`changedBrowserWatch`）；`src/browser/http.ts:12` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |

### 接口 · channels

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/members/:id/listen` | 读取指定成员的个人技能或关注（`mayListen`、`lastSkip`、`listContexts`）；`src/channels/listen-http.ts:231` | 资源主人 | 目标成员；管理员代管应另设明确权限和可读字段 |

### 接口 · core

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/work-hours` | 设置全局工作时间或刷新节假日日历（`invalidateHolidays`、`view`）；`src/core/work-hours-http.ts:20` | 管理员 | settings.assistant.edit |
| `POST /api/work-hours/refresh` | 设置全局工作时间或刷新节假日日历（`refreshHolidays`）；`src/core/work-hours-http.ts:28` | 管理员 | settings.assistant.edit |
| `GET /api/peer/outbox` | 列出镜像写入队列；`src/core/federation-http.ts:70` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/outbox/flush` | 立即刷新镜像写入队列；`src/core/federation-http.ts:71` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peer/outbox/:id` | 删除镜像写入队列的一项；`src/core/federation-http.ts:72` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/shares` | 创建共享账号与一次性邀请（`shareInvite`）；`src/core/federation-http.ts:75` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `PUT /api/peer/shares/:user` | 更改指定共享账号的空间授权（`setShares`）；`src/core/federation-http.ts:80` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peer/shares/:user` | 撤销共享账号（`revokeShareAccount`）；`src/core/federation-http.ts:85` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/subscriptions` | 订阅远端空间并创建本地镜像（`subscribe`、`ensureSyncSchedule`）；`src/core/federation-http.ts:94` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peer/subscriptions/:id` | 取消远端空间订阅（`unsubscribe`）；`src/core/federation-http.ts:100` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/subscriptions/:id/sync` | 立即同步一个订阅（`syncSubscription`）；`src/core/federation-http.ts:104` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/shares` | 列出共享账号与额度授权（`listShareAccounts`、`grantsFor`）；`src/core/federation-http.ts:45` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `PUT /api/peer/grants/:user` | 更改共享账号的 Agent / AI / 卡片额度（`setGrants`）；`src/core/federation-http.ts:46` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/cards` | 列出或刷新远端能力卡片（`refreshCards`、`knownCards`）；`src/core/federation-http.ts:74` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/subscriptions` | 列出空间订阅（`listSubscriptions`）；`src/core/federation-http.ts:91` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/offers/:peer` | 查询指定远端的共享空间（`peerJson`）；`src/core/federation-http.ts:93` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/backups` | 列出远端备份设置；`src/core/federation-http.ts:51` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `PUT /api/peer/backups` | 设置远端备份及本地落盘目录（`m.setBackup`、`m.listBackups`）；`src/core/federation-http.ts:52` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peer/backups/:peer` | 删除远端备份设置（`m.removeBackup`、`m.listBackups`）；`src/core/federation-http.ts:58` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/backups/:peer/run` | 立即启动一个远端备份（`m.runBackup`、`console.warn`）；`src/core/federation-http.ts:64` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |

### 接口 · data

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/work-files/records` | 全库工作文件的记录迁移、执行和撤销；`src/data/http.ts:106` | 管理员 | settings.knowledge.view / edit |
| `POST /api/work-files/records` | 全库工作文件的记录迁移、执行和撤销（`work.fileWorkRecords`、`work.undoWorkRecords`）；`src/data/http.ts:107` | 管理员 | settings.knowledge.view / edit |
| `GET /api/distill/nominations` | 读取知识更新建议和进度（`backfillProgress`）；`src/data/http.ts:115` | 可放开 | wiki.view；提名按空间，关联运行按 runs.view |
| `GET /api/distill/backlog` | 估计 / 启动全库存量沉淀；`src/data/http.ts:122` | 管理员 | settings.knowledge.view / edit |
| `POST /api/distill/backlog` | 估计 / 启动全库存量沉淀（`startBacklog`、`backlogEstimate`）；`src/data/http.ts:123` | 管理员 | settings.knowledge.view / edit |
| `POST /api/distill/nominations/:id` | 采纳或拒绝知识更新建议，调整写入空间（`tx`）；`src/data/http.ts:129` | 可放开 | space.manage + wiki.write；换空间检查新旧两边 |

### 接口 · flows

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/flows/:id/checks` | 保存全库流程检查、校验 / 保存 / 删除共享流程定义（`saveGateChecks`）；`src/flows/http.ts:100` | 管理员 | agents.manage；执行器授权仍走决定权路由 |
| `POST /api/flows/validate` | 保存全库流程检查、校验 / 保存 / 删除共享流程定义（`parseFlowForSave`、`unavailableFlowReferences`、`gateSettingsForFlow`）；`src/flows/http.ts:109` | 管理员 | agents.manage；执行器授权仍走决定权路由 |
| `PUT /api/flows/:id` | 保存全库流程检查、校验 / 保存 / 删除共享流程定义（`parseFlowForSave`、`hasRunner`、`runnerApproved`）；`src/flows/http.ts:116` | 管理员 | agents.manage；执行器授权仍走决定权路由 |
| `DELETE /api/flows/:id` | 保存全库流程检查、校验 / 保存 / 删除共享流程定义（`removeFlow`）；`src/flows/http.ts:123` | 管理员 | agents.manage；执行器授权仍走决定权路由 |

### 接口 · items

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/work/:id/owner` | 更换工作线的主人（`setLineOwner`）；`src/items/work-http.ts:406` | 可放开 | space.manage + 工作线资源权限；接收人须能使用空间 |
| `PUT /api/work/routine` | 为目标成员开启 / 关闭例行推进（`setLineRoutine`）；`src/items/work-http.ts:303` | 管理员 | settings.members |
| `GET /api/members/assist` | 读取全体成员助手能力设置（`membersAssist`）；`src/items/work-http.ts:313` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `PUT /api/members/assist` | 修改成员能力默认值和逐人覆盖（`setAssist`、`membersAssist`）；`src/items/work-http.ts:314` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `GET /api/members/:id/assist` | 读取某成员的助手能力及默认值（`assistView`、`todayAtFor`）；`src/items/work-http.ts:320` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |

### 接口 · mocks

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `POST /api/spaces/:id/sites` | 增加 / 删除空间里的站点绑定元数据（`addBinding`、`parseMock`、`configured`）；`src/mocks/sites.ts:122` | 可放开 | space.manage；站点外部操作继续走操作规则 |
| `DELETE /api/spaces/:id/sites` | 增加 / 删除空间里的站点绑定元数据（`parseMock`、`configured`、`siteKey`）；`src/mocks/sites.ts:128` | 可放开 | space.manage；站点外部操作继续走操作规则 |

### 接口 · plugins

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/plugins/pack` | 列出并打包全库技能、规则、档案和场景对象（`packChoices`）；`src/plugins/http.ts:81` | 管理员 | agents.manage；导出还检查各对象 / 空间的可读范围 |
| `POST /api/plugins/pack` | 列出并打包全库技能、规则、档案和场景对象（`packPlugin`）；`src/plugins/http.ts:82` | 管理员 | agents.manage；导出还检查各对象 / 空间的可读范围 |
| `GET /api/plugins/:id/hooks/:name/deliveries` | 读取插件回调最近投递与拒收状态（`recentHookDeliveries`）；`src/plugins/http.ts:127` | 管理员 | settings.ai.view；不返回投递正文或密钥 |
| `GET /api/plugins/:id/hooks/:name/refused` | 读取插件回调最近投递与拒收状态（`describeHooks`）；`src/plugins/http.ts:122` | 管理员 | settings.ai.view；不返回投递正文或密钥 |
| `PUT /api/plugins/:id/telemetry` | 改变 / 重载实例插件的遥测内容授权（`describeTelemetry`）；`src/plugins/http.ts:88` | 管理员 | settings.security.edit；跨空间内容还需相应管理者同意 |
| `POST /api/plugins/install` | 安装插件并处理构建确认（`install`）；`src/plugins/http.ts:227` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `POST /api/plugins/:id/update` | 按来源更新插件（`installInfo`、`info.source.startsWith`、`install`）；`src/plugins/http.ts:231` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `DELETE /api/plugins/:id` | 移除安装的插件或解除开发目录链接（`forgetPlugin`、`unlinkPlugin`、`removeInstalled`）；`src/plugins/http.ts:240` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `POST /api/plugins/:id/trust` | 信任插件及选择隔离 / 进程内模式（`trustPlugin`）；`src/plugins/http.ts:209` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `DELETE /api/plugins/:id/trust` | 撤销插件代码信任（`untrustPlugin`）；`src/plugins/http.ts:253` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `PUT /api/plugins/:id/enabled` | 启用或关闭插件（`setPluginEnabled`）；`src/plugins/http.ts:214` | 管理员 | settings.ai.edit；安装、信任和进程模式另查 settings.security.edit |
| `POST /api/plugins/:id/hooks/:name/secret` | 生成 / 撤销插件回调的实例密钥（`hookOf`、`createHookSecret`、`hookPath`）；`src/plugins/http.ts:110` | 管理员 | settings.security.edit |
| `DELETE /api/plugins/:id/hooks/:name/secret` | 生成 / 撤销插件回调的实例密钥（`hookOf`、`revokeHookSecret`）；`src/plugins/http.ts:117` | 管理员 | settings.security.edit |
| `POST /api/plugins/:id/services/:name/start` | 启动或停止实例插件的共享服务（`service`、`ensureService`、`serviceStatus`）；`src/plugins/http.ts:268` | 管理员 | settings.ai.edit；任意进程启动由安全规则约束 |
| `POST /api/plugins/:id/services/:name/stop` | 启动或停止实例插件的共享服务（`service`、`stopService`、`serviceStatus`）；`src/plugins/http.ts:273` | 管理员 | settings.ai.edit；任意进程启动由安全规则约束 |
| `POST /api/plugins/telemetry/reload` | 改变 / 重载实例插件的遥测内容授权；`src/plugins/http.ts:84` | 管理员 | settings.security.edit；跨空间内容还需相应管理者同意 |

### 接口 · remote

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `POST /api/browser/tabs/plan` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`runsInLane`、`stopRun`、`createRun`）；`src/remote/browser-tabs-plan.ts:29` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `GET /api/browser/tabs/plan/:runId` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`stopRequested`）；`src/remote/browser-tabs-plan.ts:45` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `GET /api/browser/bridge/watch` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`bridgeWatch`）；`src/remote/browser-bridge-http.ts:24` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/browser/bridge/judge` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`judgeBrowser`）；`src/remote/browser-bridge-http.ts:25` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `GET /api/browser/bridge/pending` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`browserPending`）；`src/remote/browser-bridge-http.ts:26` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/browser/bridge/hello` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`bridge.hello`）；`src/remote/browser-bridge-http.ts:27` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `GET /api/browser/bridge/poll` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`controller.abort`、`reply.raw.once`、`bridge.poll`）；`src/remote/browser-bridge-http.ts:28` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/browser/bridge/ack` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`bridge.acknowledge`）；`src/remote/browser-bridge-http.ts:44` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `GET /api/browser/bridge/files/:token` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`takeUploadFile`、`encodeURIComponent`、`uploadFileStream`）；`src/remote/browser-bridge-http.ts:37` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/browser/bridge/presence` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`bridge.presence`）；`src/remote/browser-bridge-http.ts:48` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/browser/bridge/result` | 整理当前浏览器标签，读写扩展桥接的待办、结果和文件（`bridge.result`）；`src/remote/browser-bridge-http.ts:52` | 资源主人 | 浏览器 / 扩展令牌的主人；桥接状态要按人分区 |
| `POST /api/remote/recordings/import` | 导入个人录制，读写网页观察或开始 / 结束个人演示（`requireDemo`、`importRecording`、`attachRecording`）；`src/remote/http.ts:191` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `GET /api/demos` | 列出当前人的演示（`listDemos`）；`src/remote/http.ts:209` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `POST /api/demos` | 开始一段演示（`startDemo`）；`src/remote/http.ts:210` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `GET /api/demos/:id` | 读取指定演示（`getDemo`）；`src/remote/http.ts:214` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |
| `POST /api/demos/:id/stop` | 结束演示并选择整理结果（`stopDemo`）；`src/remote/http.ts:215` | 资源主人 | 录制 / 网页观察 / 演示的主人；外部操作沿身份规则 |

### 接口 · rules

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/probes/:name` | 读写和试跑在宿主机执行的预查脚本（`requireProbe`）；`src/rules/probes-http.ts:41` | 管理员 | 要新增 probes.manage（含源码查看与试跑）；安全设置批准代码执行 |
| `PUT /api/probes/:name` | 读写和试跑在宿主机执行的预查脚本（`saveProbe`）；`src/rules/probes-http.ts:46` | 管理员 | 要新增 probes.manage（含源码查看与试跑）；安全设置批准代码执行 |
| `DELETE /api/probes/:name` | 读写和试跑在宿主机执行的预查脚本（`deleteProbe`）；`src/rules/probes-http.ts:53` | 管理员 | 要新增 probes.manage（含源码查看与试跑）；安全设置批准代码执行 |
| `POST /api/probes/try` | 读写和试跑在宿主机执行的预查脚本（`sampleEvent`、`tryProbe`）；`src/rules/probes-http.ts:68` | 管理员 | 要新增 probes.manage（含源码查看与试跑）；安全设置批准代码执行 |
| `POST /api/probes/:name/try` | 读写和试跑在宿主机执行的预查脚本（`requireProbe`、`sampleEvent`、`tryProbe`）；`src/rules/probes-http.ts:60` | 管理员 | 要新增 probes.manage（含源码查看与试跑）；安全设置批准代码执行 |

### 接口 · server（1）

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/agents/session-cleanup/failures` | 整机 Agent 会话清理失败记录及重试（`failedSessionCleanups`）；`src/server/http.ts:1100` | 管理员 | settings.system.view / edit |
| `POST /api/agents/session-cleanup/retry` | 整机 Agent 会话清理失败记录及重试（`retryFailedSessionCleanup`）；`src/server/http.ts:1104` | 管理员 | settings.system.view / edit |
| `POST /api/ai/policy/propose` | 全局 AI 选型规则的起草和分诊报告（`startPolicyDraft`）；`src/server/http.ts:4805` | 管理员 | settings.ai.edit / view |
| `GET /api/ai/decision/report` | 全局 AI 选型规则的起草和分诊报告；`src/server/http.ts:4800` | 管理员 | settings.ai.edit / view |
| `DELETE /api/security/sandbox/layers/:identity` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`clearHomeLayer`、`homeStore`、`canonical`）；`src/server/http.ts:697` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/operation-facts` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`operationEffectSchema.or`、`listOperationFacts`）；`src/server/http.ts:788` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/operation-facts` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`tx`、`clearOperationFact`、`setOperationFact`）；`src/server/http.ts:793` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `POST /api/security/sandbox/conformance` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`runConformance`、`namedReport`）；`src/server/http.ts:680` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/sandbox/grants` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`listGrants`）；`src/server/http.ts:687` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `DELETE /api/security/sandbox/grants/:id` | 整机沙箱、命令认定、出网策略、挂载授权与操作规则（`revokeGrant`）；`src/server/http.ts:691` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/quality` | 读取全库材料和知识页的质量汇总（`qualityOverview`、`a.target.startsWith`、`catalog`）；`src/server/http.ts:4528` | 可放开 | sources.view / wiki.view；按空间过滤 recent 和汇总 |
| `GET /api/insights/pairing` | 读取搭档检查的全局统计（`normalizeFilters`、`pairingInsights`）；`src/server/http.ts:4482` | 管理员 | settings.assistant.view |
| `GET /api/insights/search-misses` | 汇总检索遗漏及对应运行（`normalizeFilters`、`searchMisses`）；`src/server/http.ts:4496` | 可放开 | sources.view / runs.view；按可见运行与空间过滤 |
| `GET /api/insights/knowledge-gaps` | 读取知识缺口线索（`normalizeFilters`、`knowledgeGaps`）；`src/server/http.ts:4503` | 可放开 | wiki.view / sources.view；检查目标空间 |
| `POST /api/quality/audit` | 排队全库质量审计任务（`scheduleAudit`）；`src/server/http.ts:4534` | 管理员 | settings.knowledge.edit |
| `PUT /api/roles/:name/tools` | 修改共享角色可用的工具清单（`setRoleTools`）；`src/server/http.ts:1557` | 管理员 | agents.manage |
| `GET /api/command-troubles/learned` | 读取 / 删除宿主或插件的命令学习样例；`src/server/agent-accounts-http.ts:41` | 管理员 | settings.security.view / edit |
| `DELETE /api/command-troubles/learned/:id` | 读取 / 删除宿主或插件的命令学习样例；`src/server/agent-accounts-http.ts:46` | 管理员 | settings.security.view / edit |
| `GET /api/spaces/:id/lessons` | 列出仓库经验并补齐证据运行标题（`listLessons`）；`src/server/http.ts:957` | 可放开 | space.read + code.review.view；证据按运行可见性裁剪 |
| `POST /api/spaces/:id/lessons` | 保存 / 移除仓库经验或删除空间（`saveLesson`）；`src/server/http.ts:968` | 可放开 | space.manage；个人空间另查资源主人 |
| `PUT /api/spaces/:id/lessons/:lesson` | 保存 / 移除仓库经验或删除空间（`saveLesson`）；`src/server/http.ts:969` | 可放开 | space.manage；个人空间另查资源主人 |
| `DELETE /api/spaces/:id/lessons/:lesson` | 保存 / 移除仓库经验或删除空间（`removeLesson`）；`src/server/http.ts:974` | 可放开 | space.manage；个人空间另查资源主人 |
| `DELETE /api/spaces/:id` | 保存 / 移除仓库经验或删除空间（`deleteSpace`）；`src/server/http.ts:942` | 可放开 | space.manage；个人空间另查资源主人 |
| `GET /api/cite-anchors/backfill` | 读取 / 启动全库引用锚回填；`src/server/http.ts:1217` | 管理员 | settings.knowledge.view / edit |
| `POST /api/cite-anchors/backfill` | 读取 / 启动全库引用锚回填（`m.startCiteBackfill`、`m.citeBackfillReport`）；`src/server/http.ts:1218` | 管理员 | settings.knowledge.view / edit |
| `POST /api/sources/attention` | 批量设置材料关注程度或目录等级（`selectSources`、`setAttention`）；`src/server/http.ts:1021` | 可放开 | sources.edit；批量选取按空间和材料可见性过滤 |
| `POST /api/sources/node-level/review` | 确认 / 拒绝目录等级和材料等级审计（`reviewNodeLevel`）；`src/server/http.ts:1053` | 可放开 | space.manage；由空间管理者采纳目录 / 等级提议 |
| `POST /api/sources/level-audit/review` | 确认 / 拒绝目录等级和材料等级审计（`reviewLevelAudit`）；`src/server/http.ts:1047` | 可放开 | space.manage；由空间管理者采纳目录 / 等级提议 |
| `PUT /api/sources/node-level` | 批量设置材料关注程度或目录等级（`setNodeLevel`）；`src/server/http.ts:1166` | 可放开 | sources.edit；批量选取按空间和材料可见性过滤 |
| `POST /api/conversations/:id/review` | 按对话及可选运行范围发起复盘（`startConversationReview`）；`src/server/http.ts:1831` | 资源主人 | 原对话主人；运行使用他的身份与付费策略 |
| `GET /api/notifications/outcomes` | 查看通知反馈、添加私人忽略规则、读取审批阶梯（`outcomeBreakdown`）；`src/server/http.ts:3357` | 资源主人 | 通知受益人 / 操作授权人；统计和个人规则按人隔离 |
| `POST /api/notifications/outcomes/ignore` | 查看通知反馈、添加私人忽略规则、读取审批阶梯（`addIgnoreRule`）；`src/server/http.ts:3361` | 资源主人 | 通知受益人 / 操作授权人；统计和个人规则按人隔离 |
| `GET /api/approvals/ladder` | 查看通知反馈、添加私人忽略规则、读取审批阶梯（`toolAlwaysApproves`、`rungOf`、`approvalStreak`）；`src/server/http.ts:3342` | 资源主人 | 通知受益人 / 操作授权人；统计和个人规则按人隔离 |
| `GET /api/health` | 读取整机健康报告；`src/server/http.ts:4142` | 管理员 | settings.system.view |
| `POST /api/runs/:id/reply-outcome` | 重新认定某次回复结果；`src/server/http.ts:2487` | 资源主人 | 运行受益人；另查 runs.operate |
| `GET /api/replies/sweep` | 全库回复结果清点及任务、数据查询记录；`src/server/http.ts:2494` | 管理员 | settings.assistant.view / edit；停止用 edit |
| `POST /api/replies/sweep` | 全库回复结果清点及任务、数据查询记录；`src/server/http.ts:2495` | 管理员 | settings.assistant.view / edit；停止用 edit |
| `DELETE /api/replies/sweep` | 全库回复结果清点及任务、数据查询记录；`src/server/http.ts:2499` | 管理员 | settings.assistant.view / edit；停止用 edit |
| `GET /api/reply-tasks` | 全库回复结果清点及任务、数据查询记录；`src/server/http.ts:2501` | 管理员 | settings.assistant.view / edit；停止用 edit |
| `GET /api/data-queries` | 全库回复结果清点及任务、数据查询记录；`src/server/http.ts:2505` | 管理员 | settings.assistant.view / edit；停止用 edit |
| `POST /api/task-types` | 修改全库任务类型及合并关系；`src/server/http.ts:2514` | 管理员 | agents.manage |
| `PUT /api/task-types/:id` | 修改全库任务类型及合并关系；`src/server/http.ts:2518` | 管理员 | agents.manage |
| `GET /api/runs/:id/previews` | 列出指定 / 全部预览或停止预览（`isLocal`、`previewTargets`、`listPreviews`）；`src/server/preview-http.ts:49` | 资源主人 | 预览的运行主人；列表按运行隔离，停止查 runs.operate |
| `GET /api/previews` | 列出指定 / 全部预览或停止预览（`isLocal`、`listPreviews`）；`src/server/preview-http.ts:54` | 资源主人 | 预览的运行主人；列表按运行隔离，停止查 runs.operate |
| `POST /api/previews` | 在仓库工作区启动设置的预览命令，并替换同仓库旧预览（`startPreview`）；`src/server/preview-http.ts:58` | 管理员 | code.delegate；将来个人沙箱预览应另走资源授权 |
| `DELETE /api/previews/:id` | 列出指定 / 全部预览或停止预览（`stopPreview`）；`src/server/preview-http.ts:98` | 资源主人 | 预览的运行主人；列表按运行隔离，停止查 runs.operate |
| `GET /api/cards` | 读取或导出学习卡片（`dueCards`、`listCards`、`studyStats`）；`src/server/http.ts:3201` | 可放开 | space.read；可选 space 不能代表任意空间 |
| `POST /api/cards` | 创建 / 导入学习卡片（`createCard`）；`src/server/http.ts:3205` | 可放开 | memory.write；检查导入空间 |
| `POST /api/cards/:id/review` | 评分复习或修改卡片、暂停复习（`reviewCard`）；`src/server/http.ts:3209` | 资源主人 | 卡片 / 复习状态主人；需按学习者分开调度状态 |
| `PATCH /api/cards/:id` | 评分复习或修改卡片、暂停复习（`updateCard`）；`src/server/http.ts:3213` | 资源主人 | 卡片 / 复习状态主人；需按学习者分开调度状态 |


### 接口 · server（2）

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/cards/export.txt` | 读取或导出学习卡片（`listCards`、`clean`）；`src/server/http.ts:3218` | 可放开 | space.read；可选 space 不能代表任意空间 |
| `POST /api/cards/import` | 创建 / 导入学习卡片（`/\t/.test`、`line.startsWith`、`createCard`）；`src/server/http.ts:3224` | 可放开 | memory.write；检查导入空间 |
| `GET /api/learn/goals` | 列出 / 编辑个人学习目标，发起出卡运行（`listGoals`、`goalSummary`）；`src/server/http.ts:3237` | 资源主人 | 学习目标主人；生成查目标空间写权限并记录三个人 |
| `POST /api/learn/goals` | 列出 / 编辑个人学习目标，发起出卡运行（`upsertGoal`）；`src/server/http.ts:3238` | 资源主人 | 学习目标主人；生成查目标空间写权限并记录三个人 |
| `POST /api/learn/generate` | 列出 / 编辑个人学习目标，发起出卡运行（`createRun`）；`src/server/http.ts:3243` | 资源主人 | 学习目标主人；生成查目标空间写权限并记录三个人 |
| `GET /api/home` | 聚合首页事项、学习、通知和运行（`listItems`、`listRuns`、`studyStats`）；`src/server/http.ts:3658` | 资源主人 | 首页受益人；通知、事项、运行和最近材料分别过滤 |
| `PUT /api/skill-groups` | 整理共享技能分组或读取全库进化记录（`ownerSkills`）；`src/server/http.ts:1721` | 管理员 | agents.manage；读取进化记录还查引用运行可见性 |
| `PUT /api/skill-groups/:id` | 整理共享技能分组或读取全库进化记录（`ownerSkills`）；`src/server/http.ts:1716` | 管理员 | agents.manage；读取进化记录还查引用运行可见性 |
| `GET /api/evolution` | 整理共享技能分组或读取全库进化记录；`src/server/http.ts:1632` | 管理员 | agents.manage；读取进化记录还查引用运行可见性 |
| `GET /api/evolution/:id` | 整理共享技能分组或读取全库进化记录；`src/server/http.ts:1636` | 管理员 | agents.manage；读取进化记录还查引用运行可见性 |
| `GET /api/evals/status` | 读取全局评测和收集状态（`evalStatus`、`collectStatus`）；`src/server/http.ts:3853` | 管理员 | settings.ai.view |
| `GET /api/evals/options` | 提供评测可选后端、角色版本和技能（`resolveRunProfile`、`allProfiles`、`backendAvailable`）；`src/server/http.ts:3857` | 可放开 | agents.view + settings.ai.view；角色历史、技能按授权裁剪 |
| `GET /api/evals/cases` | 列出当前人的评测用例（`listCases`）；`src/server/http.ts:3869` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `POST /api/evals/cases` | 从运行采集个人评测用例（`collectCase`）；`src/server/http.ts:3879` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/cases/preview` | 预览运行范围对应的评测输入；`src/server/http.ts:3875` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/cases/:id` | 读取个人用例的完整材料；`src/server/http.ts:3889` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/cases/:id/frozen` | 读取个人用例的冻结材料；`src/server/http.ts:3890` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `PATCH /api/evals/cases/:id` | 修改个人用例的参考答案、标签和状态；`src/server/http.ts:3894` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `DELETE /api/evals/cases/:id` | 删除个人评测用例；`src/server/http.ts:3898` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/runs` | 列出个人评测运行；`src/server/http.ts:3902` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `POST /api/evals/runs` | 启动个人评测运行；`src/server/http.ts:3903` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/runs/:id` | 读取个人评测运行结果；`src/server/http.ts:3907` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `GET /api/evals/runs/:id/compare` | 对比个人评测运行内的配置；`src/server/http.ts:3908` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `POST /api/evals/retrieval` | 执行个人用例的检索评测；`src/server/http.ts:3912` | 资源主人 | 评测用例 / 运行主人；底层已传 who(req)，继续检查引用材料 |
| `PUT /api/agent-skills/settings` | 接管、扫描、恢复、整理本机 Agent 技能目录（`ownerSkills`、`m.tickAgentSkills`、`m.takeOverStatus`）；`src/server/http.ts:1726` | 管理员 | agents.manage；本机目录改写另需 settings.security.edit |
| `POST /api/agent-skills/sweep` | 接管、扫描、恢复、整理本机 Agent 技能目录（`ownerSkills`）；`src/server/http.ts:1737` | 管理员 | agents.manage；本机目录改写另需 settings.security.edit |
| `POST /api/agent-skills/restore` | 接管、扫描、恢复、整理本机 Agent 技能目录（`ownerSkills`）；`src/server/http.ts:1749` | 管理员 | agents.manage；本机目录改写另需 settings.security.edit |
| `POST /api/agent-skills/organize` | 接管、扫描、恢复、整理本机 Agent 技能目录（`ownerSkills`）；`src/server/http.ts:1743` | 管理员 | agents.manage；本机目录改写另需 settings.security.edit |
| `GET /api/skills/personal-stats` | 汇总成员个人技能和晋升线索（`m.personalSkillStats`、`m.promoteHints`）；`src/server/http.ts:1812` | 管理员 | settings.members.view；私人技能及提议统计限定可见范围 |
| `GET /api/members/:id/skills` | 读取指定成员的个人技能或关注（`personalSkillSummaries`）；`src/server/http.ts:1818` | 资源主人 | 目标成员；管理员代管应另设明确权限和可读字段 |
| `GET /api/members/:id/skills/:name` | 读取指定成员的个人技能或关注（`readPersonalSkill`）；`src/server/http.ts:1819` | 资源主人 | 目标成员；管理员代管应另设明确权限和可读字段 |
| `GET /api/lark/doubao-send` | 读取私人发送状态、给自己试发或补齐连接授权；`src/server/http.ts:3805` | 资源主人 | 外部平台连接主人；试发与补授权需他的同意 |
| `POST /api/lark/doubao-send/test` | 读取私人发送状态、给自己试发或补齐连接授权；`src/server/http.ts:3809` | 资源主人 | 外部平台连接主人；试发与补授权需他的同意 |
| `GET /api/security/protected-commands` | 读取受保护命令声明（`requireProtectedCommandOwner`）；`src/server/http.ts:740` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/protected-commands` | 保存受保护命令并校验可挂载目录（`requireProtectedCommandOwner`、`declaredPaths`、`commandGateDir`）；`src/server/http.ts:744` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/egress` | 读取整机出网状态；`src/server/http.ts:757` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/egress` | 保存整机出网策略；`src/server/http.ts:758` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/operation-rules` | 读取操作规则（`rulesView`）；`src/server/http.ts:770` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/rule-packs` | 列出操作规则包（`listRulePacks`）；`src/server/http.ts:663` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `POST /api/security/rule-packs/:id/enable` | 确认并启用操作规则包（`enableRulePack`）；`src/server/http.ts:664` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `POST /api/security/rule-packs/:id/disable` | 禁用操作规则包（`disableRulePack`）；`src/server/http.ts:671` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/operation-rules` | 保存操作规则并保留已授权字段（`currentRules`、`saveOperationRules`、`commandGateDir`）；`src/server/http.ts:771` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/security/command-rules` | 读取旧命令规则与审批候选（`approverChoices`）；`src/server/http.ts:806` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/command-rules` | 迁移并保存旧命令规则（`migrateCommands`、`currentRules`、`legacyCommand`）；`src/server/http.ts:810` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `GET /api/agent-accounts` | 列出所有 AI 账号（`allAccounts`）；`src/server/agent-accounts-http.ts:113` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `PUT /api/agent-accounts/:backend/policy` | 设置一个后端的借用账号策略（`backendOf`、`structuredClone`）；`src/server/agent-accounts-http.ts:128` | 管理员 | settings.members.edit |
| `DELETE /api/agent-accounts/:user/:backend` | 移除指定成员的 AI 账号（`removeAccount`、`backendId`）；`src/server/agent-accounts-http.ts:138` | 资源主人 | 账号 / 凭据主人；管理员注销别人的登录另设代管动作 |
| `GET /api/credentials/all` | 列出全部凭据状态（`allCredentials`）；`src/server/agent-accounts-http.ts:39` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `DELETE /api/credentials/:user/:kind` | 注销指定成员的连接凭据（`logoutCredential`）；`src/server/agent-accounts-http.ts:48` | 资源主人 | 账号 / 凭据主人；管理员注销别人的登录另设代管动作 |
| `GET /api/agent-accounts/members` | 读取成员 AI 选型与登录顺序；`src/server/agent-accounts-http.ts:114` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |


### 接口 · server（3）

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/agent-accounts/members` | 保存成员 AI 选型与后台空间策略（`configSchema.shape.agents.unwrap`、`structuredClone`）；`src/server/agent-accounts-http.ts:116` | 管理员 | settings.members.edit |
| `GET /api/agents/network-policies` | 读取全局后端网络条件与状态（`networkPoliciesView`、`networkInterfacesView`）；`src/server/http.ts:1113` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/agents/network-policies` | 保存后端网络条件并触发检测（`pollNetworkPolicies`、`networkPoliciesView`、`networkInterfacesView`）；`src/server/http.ts:1117` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `POST /api/agents/network-policies/:id/check` | 立即检测指定后端网络条件（`refreshNetworkPolicies`）；`src/server/http.ts:1127` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `POST /api/agent-registry/:id` | 安装注册表 Agent、更新适配器或安装后端（`fetchRegistry`、`structuredClone`、`addRegistryAgent`）；`src/server/http.ts:4118` | 管理员 | settings.ai.edit；构建或启动命令另查 settings.security.edit |
| `POST /api/agents/:id/adapter/upgrade` | 安装注册表 Agent、更新适配器或安装后端（`upgradeBackend`）；`src/server/http.ts:4051` | 管理员 | settings.ai.edit；构建或启动命令另查 settings.security.edit |
| `POST /api/agents/:id/install` | 安装注册表 Agent、更新适配器或安装后端（`installAdapter`）；`src/server/http.ts:4072` | 管理员 | settings.ai.edit；构建或启动命令另查 settings.security.edit |
| `POST /api/cloud-tools/revoke` | 撤销云端工具的全局访问凭证（`revokeCloud`）；`src/server/http.ts:345` | 管理员 | settings.security.edit |
| `GET /api/cloud-tools` | 读取云端工具地址、使用量和后端状态（`cloudAddress`、`cloudAddressHint`、`checkCloudAddress`）；`src/server/http.ts:338` | 管理员 | settings.ai.view / edit；确认是全局探测决定 |
| `POST /api/cloud-tools/probe` | 启动云端环境能力探测（`probeCloud`）；`src/server/http.ts:352` | 管理员 | settings.ai.view / edit；确认是全局探测决定 |
| `POST /api/cloud-tools/probe/confirm` | 确认并保存全局云端环境能力（`confirmProbe`）；`src/server/http.ts:356` | 管理员 | settings.ai.view / edit；确认是全局探测决定 |
| `GET /api/cloud-tools/members` | 列出成员云端授权状态；`src/server/http.ts:347` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `POST /api/cloud-tools/members/ask` | 向指定成员请求云端授权；`src/server/http.ts:348` | 管理员 | settings.members.view；修改 / 要求成员授权用 settings.members |
| `GET /api/security/sandbox` | 读取整机沙箱状态及兼容矩阵；`src/server/http.ts:678` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/security/sandbox` | 保存沙箱设置并更新兼容矩阵（`normalizeSandbox`、`homedir`、`statSync`）；`src/server/http.ts:705` | 管理员 | settings.security.view / edit（按读写）；一致性探测用 edit |
| `PUT /api/ai/keys/:id` | 修改全局 AI 提供方密钥及验证模型（`setKey`、`freshModels`、`aiView`）；`src/server/http.ts:4765` | 管理员 | settings.ai.edit |
| `POST /api/ai/providers/:id/test` | 修改全局 AI 提供方密钥及验证模型（`keyOf`、`testProvider`、`clearOutOfQuota`）；`src/server/http.ts:4836` | 管理员 | settings.ai.edit |
| `POST /api/lark/user-permissions` | 读取私人发送状态、给自己试发或补齐连接授权（`missingUserScopes`、`requestUserScopes`）；`src/server/http.ts:3786` | 资源主人 | 外部平台连接主人；试发与补授权需他的同意 |
| `GET /api/diag` | 返回整机、私有运行与设备连接诊断；`src/server/http.ts:4136` | 管理员 | settings.system.view |
| `GET /api/peer/commands` | 列出远程命令固定清单；`src/server/http.ts:4226` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/exec` | 在当前设备执行已登记的远程命令（`runPeerCommand`）；`src/server/http.ts:4230` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/tools` | 列出设备可借出的工具（`peerTools`）；`src/server/http.ts:4246` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/tool` | 以设备工具上下文执行一个调用（`peerToolCall`）；`src/server/http.ts:4252` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/snapshot` | 生成并流式下载全库快照（`parseParts`、`reply.raw.once`、`gone.abort`）；`src/server/http.ts:4264` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/snapshot` | 生成并暂存全库快照（`parseParts`、`holdSnapshot`）；`src/server/http.ts:4279` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/snapshot/:id` | 查看已暂存快照的生成状态（`heldSnapshot`）；`src/server/http.ts:4288` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/snapshot/:id/data` | 按字节范围下载已暂存快照（`heldSnapshot`、`byteRange`、`createReadStream`）；`src/server/http.ts:4295` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peer/snapshot/:id` | 删除暂存快照；`src/server/http.ts:4307` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/files` | 列出存储附件的文件名（`existsSync`、`readdirSync`、`FILE_NAME.test`）；`src/server/http.ts:4311` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/files` | 打包下载指定附件（`Array.isArray`、`filesStream`）；`src/server/http.ts:4316` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/agents` | 将远端 Agent 加入本机配置（`findPeer`、`dropPeerAgents`、`peerView`）；`src/server/http.ts:4399` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/unpair` | 自解除配对或撤销指定配对令牌（`/^om_/.test`、`revokeTokenValue`）；`src/server/http.ts:4416` | 资源主人 | 配对令牌主人；只撤销自己持有或创建的令牌 |
| `DELETE /api/peer/paired/:id` | 自解除配对或撤销指定配对令牌（`revokePairedToken`、`peerView`）；`src/server/http.ts:4421` | 资源主人 | 配对令牌主人；只撤销自己持有或创建的令牌 |
| `GET /api/peers` | 列出设备与配对令牌（`peerView`）；`src/server/http.ts:4339` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/invite` | 生成本机设备配对邀请（`invite`）；`src/server/http.ts:4340` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peer/add` | 添加配对设备并检查连通性（`addPeer`、`peerJson`、`peerView`）；`src/server/http.ts:4345` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `PATCH /api/peers/:id` | 修改配对设备地址（`setPeerUrl`、`peerView`）；`src/server/http.ts:4357` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/peers/:id/back` | 切换设备回连设置（`setServeBack`、`peerView`）；`src/server/http.ts:4368` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `DELETE /api/peers/:id` | 删除配对设备并清理关联（`removePeer`、`peerView`）；`src/server/http.ts:4378` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peers/:id/status` | 查询远端设备状态和 Agent 清单（`peerJson`）；`src/server/http.ts:4384` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peers/:id/api/ide/open` | 转发远端 IDE 开启请求；`src/server/http.ts:2573` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `* /api/peers/:id/*` | 以设备令牌转发任意已认证接口请求；`src/server/http.ts:4437` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `* /api/peers/:id/ide` | 转发远端 IDE 根路径；`src/server/http.ts:2570` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `* /api/peers/:id/ide/*` | 转发远端 IDE 的子路径；`src/server/http.ts:2571` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `* /api/peers/:id/remote/*` | 转发远端远程操作页面；`src/server/http.ts:2572` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `POST /api/search/embeddings/test` | 按配置草稿试用向量 / 重排服务（`settingsPatch`、`testEmbedding`）；`src/server/http.ts:4549` | 管理员 | settings.knowledge.edit |
| `POST /api/search/rerank/test` | 按配置草稿试用向量 / 重排服务（`testReranker`）；`src/server/http.ts:4555` | 管理员 | settings.knowledge.edit |
| `GET /api/library-files/agent/:name` | 读取共享 Agent 档案原文；`src/server/http.ts:1665` | 管理员 | agents.manage；原文含连接命令与环境，另查 settings.security.view / edit |
| `PUT /api/library-files/agent/:name` | 保存共享 Agent 档案并校验 MCP；`src/server/http.ts:1666` | 管理员 | agents.manage；原文含连接命令与环境，另查 settings.security.view / edit |
| `GET /api/mcp` | 列出 MCP 及角色、档案引用（`listAgentSpecs`、`listRoleStates`、`listMcpServers`）；`src/server/http.ts:1539` | 管理员 | settings.ai.view / edit；启动命令和密钥另查 settings.security.view / edit |


### 接口 · server（4）

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `PUT /api/mcp/:name` | 保存 MCP 启动方式、地址与秘密（`saveMcpServer`）；`src/server/http.ts:1547` | 管理员 | settings.ai.view / edit；启动命令和密钥另查 settings.security.view / edit |
| `DELETE /api/mcp/:name` | 删除 MCP 配置（`deleteMcpServer`）；`src/server/http.ts:1549` | 管理员 | settings.ai.view / edit；启动命令和密钥另查 settings.security.view / edit |
| `POST /api/mcp/:name/test` | 试用已配置 MCP（`testMcpServer`）；`src/server/http.ts:1553` | 管理员 | settings.ai.view / edit；启动命令和密钥另查 settings.security.view / edit |
| `PUT /api/roles/:name/mcp` | 修改角色的 MCP 绑定（`setRoleMcp`）；`src/server/http.ts:1554` | 管理员 | settings.ai.view / edit；启动命令和密钥另查 settings.security.view / edit |
| `GET /api/agents/:id/machine-login` | 查看或检查本机 AI 登录（`m.checkMachineLogin`、`m.machineLogin`）；`src/server/http.ts:4058` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `POST /api/agents/:id/machine-login` | 启动本机 AI 登录；`src/server/http.ts:4063` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `POST /api/agents/:id/machine-login/input` | 向本机登录程序输入回复；`src/server/http.ts:4064` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `DELETE /api/agents/:id/machine-login` | 取消本机登录；`src/server/http.ts:4068` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `POST /api/agents/:id/logins` | 增加当前人的 AI 登录槽；`src/server/http.ts:4070` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `DELETE /api/agents/:id/logins` | 移除当前人的 AI 登录槽；`src/server/http.ts:4071` | 资源主人 | 本机登录 / 登录槽的账号主人；目录与槽要记录身份 |
| `POST /api/mentions/reply-rest/end` | 恢复暂时停止的私人代回复；`src/server/http.ts:3512` | 资源主人 | 私人回复连接的主人 |
| `PUT /api/sources/wiki-space-name` | 修改采集知识库的全局名称并刷新目录（`catalogChanged`）；`src/server/http.ts:1173` | 管理员 | settings.knowledge.edit |

### 接口 · situations

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/situations/:contextId/marks` | 读取记录、开始 / 结束自己的持续跟进（`situationMarks`）；`src/situations/http.ts:22` | 资源主人 | 跟进 / 规则的主人；读取还查 space.read，更新查空间写权限 |
| `POST /api/listen/:id/start` | 读取记录、开始 / 结束自己的持续跟进（`startSituation`）；`src/situations/http.ts:35` | 资源主人 | 跟进 / 规则的主人；读取还查 space.read，更新查空间写权限 |
| `GET /api/situation-instances` | 读取记录、开始 / 结束自己的持续跟进（`listSituations`）；`src/situations/http.ts:27` | 资源主人 | 跟进 / 规则的主人；读取还查 space.read，更新查空间写权限 |
| `GET /api/situation-instances/:id` | 读取记录、开始 / 结束自己的持续跟进（`requireInstance`、`findItem`、`itemEvents`）；`src/situations/http.ts:31` | 资源主人 | 跟进 / 规则的主人；读取还查 space.read，更新查空间写权限 |
| `POST /api/situation-instances/:id/end` | 读取记录、开始 / 结束自己的持续跟进（`finishSituation`）；`src/situations/http.ts:40` | 资源主人 | 跟进 / 规则的主人；读取还查 space.read，更新查空间写权限 |

### 接口 · sources

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/code-index/hook` | 管理代码索引外部回调的全局密钥（`hookTokenInfo`）；`src/sources/code-index-http.ts:53` | 管理员 | settings.security.view / edit |
| `POST /api/code-index/hook` | 管理代码索引外部回调的全局密钥（`createHookToken`）；`src/sources/code-index-http.ts:54` | 管理员 | settings.security.view / edit |
| `DELETE /api/code-index/hook` | 管理代码索引外部回调的全局密钥（`revokeHookToken`）；`src/sources/code-index-http.ts:55` | 管理员 | settings.security.view / edit |

### 接口 · studies

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `POST /api/peer/trial` | 接受远端发来的研究试验（`acceptPeerTrial`）；`src/studies/remote-host.ts:235` | 管理员 | peers.manage；全库快照和文件读取另需 settings.security.view |
| `GET /api/peer/trial/:id` | 读取或取消特定远端试验（`peerTrialResult`）；`src/studies/remote-host.ts:243` | 资源主人 | 远端试验发起人 / 配对映射身份；结果按运行授权 |
| `POST /api/peer/trial/:id/cancel` | 读取或取消特定远端试验（`cancelPeerTrialRun`）；`src/studies/remote-host.ts:244` | 资源主人 | 远端试验发起人 / 配对映射身份；结果按运行授权 |

### 接口 · web

| 接口 | 现有处理与依据 | 类别 | 第 3 期的权限 / 判定 |
| --- | --- | --- | --- |
| `GET /api/web/settings` | 全局网页检索设置、密钥及提供方试用（`webSettings`）；`src/web/routes.ts:19` | 管理员 | settings.knowledge.view / edit（密钥和试用用 edit） |
| `PUT /api/web/settings` | 全局网页检索设置、密钥及提供方试用（`webSettings`）；`src/web/routes.ts:20` | 管理员 | settings.knowledge.view / edit（密钥和试用用 edit） |
| `PUT /api/web/providers/:id/key` | 全局网页检索设置、密钥及提供方试用（`setWebKey`、`webSettings`）；`src/web/routes.ts:28` | 管理员 | settings.knowledge.view / edit（密钥和试用用 edit） |
| `POST /api/web/providers/:id/test` | 全局网页检索设置、密钥及提供方试用（`testWebProvider`）；`src/web/routes.ts:36` | 管理员 | settings.knowledge.view / edit（密钥和试用用 edit） |

### 拿不准的接口

| 接口 | 现有处理与依据 | 类别 | 卡点 |
| --- | --- | --- | --- |
| `POST /api/evolution/:id/:action` | 撤销 / 采纳 / 拒绝不同来源的进化记录；`src/server/http.ts:1637` | 待看 | 按 entry.source 拆决定权；变更、提议、仓库经验、忽略规则归属不同 |
| `POST /api/skills/:name/take-back` | 把未挂载的共享技能搬回本人的个人技能目录（`takeBackSkill`）；`src/server/http.ts:1817` | 待看 | 共享技能管理者与个人目标主人两边都要授权 |
| `POST /api/lark/bot-check/:ref/scan` | 扫码更新 :ref 对应机器人的设置；`src/server/http.ts:3800` | 待看 | 主机器人是实例配置；成员自己的助手应按资源主人 |

## 5. 插件接口里只给本人的

`plugins.md:954` 的接口表仍把会话、说话、页面工具调用写成本人专用。当前 `src/plugins/http.ts:132` 起已经把 `who(req)` 传给会话、内容块、存储和页面工具，`src/auth/routes.ts:743` 起也是 `self`。这部分应沿当前实现保留按人隔离，再修正文档措辞。

真正仅本人使用的普通 HTTP 管理接口都已列入第 4 节。WebSocket 的 `streams` 不经过 Fastify 的路由权限表，另由 `streamAllowed` 检查本人令牌、本人会话或可信本机来源；这是路由清单以外的一条独立入口。

| 接口 | 类别 | 现状与替换 | 依据 |
| --- | --- | --- | --- |
| `GET /api/plugins` | 可放开 | 已是 self；pluginView 对成员裁剪；settings.ai.view 管理状态 | `src/plugins/http.ts:72` |
| `GET /api/plugins/pack` | 管理员 | agents.manage；可打包对象按空间和对象授权 | `src/plugins/http.ts:81` |
| `POST /api/plugins/pack` | 管理员 | agents.manage；导出前校验所有选中对象 | `src/plugins/http.ts:82` |
| `GET /api/plugins/:id/sessions` | 资源主人 | 已按 who(req) 列本人的会话，继续按会话主人 | `src/plugins/http.ts:132` |
| `POST /api/plugins/:id/sessions` | 可放开 | 已是 self；用调用者创建，space 权限和 AI 账号按三个人 | `src/plugins/http.ts:133` |
| `GET /api/plugins/:id/sessions/:cid` | 资源主人 | sessionView 校验会话属于谁 | `src/plugins/http.ts:140` |
| `POST /api/plugins/:id/sessions/:cid/messages` | 资源主人 | sendMessage 接收当前调用者，不再沿文档称固定本人 | `src/plugins/http.ts:144` |
| `POST /api/plugins/:id/blocks/:bid/submit` | 资源主人 | submitBlock 按提交者检查块和会话 | `src/plugins/http.ts:148` |
| `GET /api/plugins/:id/data/:collection` | 资源主人 | pluginStore 已接 who(req)；共享存储另按插件空间授权 | `src/plugins/http.ts:163` |
| `POST /api/plugins/:id/call/:tool` | 可放开 | 已是 self；只调用本插件标 page 的工具，callTool 接当前用户 | `src/plugins/http.ts:171` |
| `GET /api/plugins/:id/settings` | 资源主人 | 按当前人读设置和公开字段 | `src/plugins/http.ts:153` |
| `PUT /api/plugins/:id/settings` | 资源主人 | 个人设置按当前人保存；共享配置必须检查声明范围 | `src/plugins/http.ts:157` |
| `POST /api/plugins/:id/trust` | 管理员 | settings.security.edit；信任的是实例执行插件代码 | `src/plugins/http.ts:209` |
| `DELETE /api/plugins/:id/trust` | 管理员 | settings.security.edit；撤销全局代码信任 | `src/plugins/http.ts:253` |
| `GET /api/plugins/:id/services` | 管理员 | settings.ai.view；目前 SETTINGS，列共享进程状态 | `src/plugins/http.ts:264` |
| `POST /api/plugins/:id/services/:name/start` | 管理员 | settings.ai.edit；启动共享进程，先检查代码信任 | `src/plugins/http.ts:268` |
| `POST /api/plugins/:id/services/:name/stop` | 管理员 | settings.ai.edit；停止实例共享服务 | `src/plugins/http.ts:273` |
| `POST /api/plugins/:id/hooks/:name/secret` | 管理员 | settings.security.edit；hookOf 另做本人检查 | `src/plugins/http.ts:110` |
| `DELETE /api/plugins/:id/hooks/:name/secret` | 管理员 | settings.security.edit；hookOf 另做本人检查 | `src/plugins/http.ts:117` |
| `GET /api/plugins/:id/hooks/:name/deliveries` | 管理员 | settings.ai.view；处理函数还有本人检查 | `src/plugins/http.ts:127` |
| `GET /api/plugins/:id/hooks/:name/refused` | 管理员 | settings.ai.view；处理函数还有本人检查，原文档表未列 | `src/plugins/http.ts:122` |
| `GET /api/plugins/:id/streams/:name [WebSocket]` | 管理员 | 要新增 plugins.stream.use；共享实例服务无会话归属，授权插件 / 服务并传调用身份 | `src/plugins/http.ts:315` |
| `GET /api/plugins/:id/voice` | 可放开 | 已是 self；返回插件语音状态 | `src/plugins/http.ts:190` |
| `POST /api/plugins/:id/voice/realtime/secret` | 可放开 | 已是 self；要明确付费人，外壳持有秘密 | `src/plugins/http.ts:195` |
| `POST /api/plugins/:id/voice/live/sdp` | 可放开 | 已是 self；语音模型的付费人随运行，秘密不交页面 | `src/plugins/http.ts:200` |

插件接口表中的两条外部回调 `POST /api/hooks/:plugin/:name/:secret` 与 `POST /api/hooks/:plugin/:name` 按回调密钥验证，归 `public`，不属于“只给本人”。不得把管理员的网页登录当成外部投递认证。实现入口在 `src/plugins/hook-http.ts`。

`pluginView` 在 `src/plugins/http.ts:59` 以本人身份决定是否返回全部管理字段；改普通路由权限后也要改这里和 `hookOf` 的局部检查。`attachPluginStreams` 在 `src/plugins/http.ts:335` 会自动启动共享服务，并把实例服务令牌发给上游，所以不能仅把 `streamAllowed` 改为“任何已登录用户”。

## 6. 没查的和拿不准的

**待看引用**只有 `src/agents/behavior-changes.ts:120:72` 的 `ownerTurn`：它筛选本人的对话行为并生成维护线索。第 3 期需明确这些线索是每个受益人的私人维护，还是全库统一的维护；前者用受益人，后者需实例管理权限。此处保留 `pending`，没有强行计入 gate。

**接口卡点**有三项：进化记录的来源跨个人问题、团队提议、仓库经验及私人忽略规则；技能收回会从共享目录搬入固定本人的私有目录；扫码机器人配置同时有实例主机器人与个人助手。它们分别需要按来源拆决定权、检查共享与个人两边、区分机器人资源归属，详见第 4 节的待看表。

**估算范围**仅扫描当前分支的 `src/**/*.ts`。未分析测试、`web`、VS Code / Chrome / CLI 包、私有插件及实际数据库里的规则、角色、任务配置。具名静态调用估算未解析跨文件别名和动态分派；重名或展开调用记“没数”。

**未纳入标识符统计的隐式身份**包括 SQL 字符串里的 `'owner'`、固定个人空间名、`isOwner` 和 `ownerOnly` helper 的调用、完全省略用户的运行创建。这些入口会影响第 3 期完整迁移；`work-state-job.ts` 已展示固定近况页和全库取数的问题。当前盘点提供显式 OWNER 基线，不能当作所有隐式身份已经清零。

**验证**：`npm run typecheck` 通过，退出码 0。`npx vitest run test/owner-inventory.test.ts --maxWorkers=2` 通过，1 个测试文件、25 个用例，失败 0、跳过 0。默认 Markdown 与 `--json` 都运行成功。文档的 558 行缺省清单、262 行接口清单与统计一致，单张表最多 50 行。

测试使用 AST 夹具，不对整个仓库断言固定数字。按本任务要求只跑上述检查，其他测试没跑。真实 Agent、浏览器和线上接口没运行，这些不属于文档盘点的验证。
