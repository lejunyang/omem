# Pair：一轮对话里两个 Agent 一起跑

这个功能对人显示的名字是 Pair，会话命令是 `/pair`。配置键 `pairing`、表名和角色名（`pair-scout`、`pair-checker`、`pair-watcher`）保持稳定。显示用的名字和子命令别名都在 `src/loops/chat/pair/pair-labels.ts`。

一个 Agent 干活的时候，另一个可以在旁边做四件事：替它查遗漏、交卷前检查、盯着进展、独立再答一次。第五种“改稿”不另起 Agent，由干活的自己把没写好的回答再写一遍。这份文档把它们拆开，各自说明要多强的模型、花多少、怎么接进现有代码。全部是可选的，默认不开，现有的前台和跟进不变。

第一期帮查已实现（2026-12-05）：支持会话命令、两种发法、提醒记录和统计接口，网页的设置卡、回答下的小字、运行页和数据页都已接上。第二期清单检查、预设档和检查统计也已实现（2026-12-05），沿用第一期发答时序。第三期的盯着也已实现（2026-12-05）：仅跟长的普通回答，按内存信号触发，只读看进展，建议经 steering 送达。双答已实现（2026-12-06）：点名后独立答两遍，再由主助手核对和合成，最后发一条回答；默认关。检查、盯着和双答的网页也已接上（2026-12-06）：一张设置卡管各种和预设档，回答小字、运行页摘要和数据页各有对应部分，见各节的“网页接入”表。改稿已实现（2026-12-24），默认关。

## 现有的两样和它们够不到的地方

| | 前台（`src/loops/chat/front-desk.ts`） | 跟进（`src/loops/supervise/supervisor.ts`） |
| --- | --- | --- |
| 什么时候有 | 一轮跑了 3 分钟以上又来了新消息，或来的是别人的话 | 长的编码交办、课题、多 Agent 工作 |
| 看得到什么 | 这一轮的计划、最近 10 次工具调用、最后 500 字输出 | 任务书、每轮的事件、分支上的改动、等本人的方案和交付 |
| 能做什么 | 把本人的话转给干活的、停掉这一轮、另开话题 | 停、续、答干活的问题、派修复 |
| 用什么模型 | 便宜的一组，低强度 | 强的一组，固定 |
| 够不到的 | 不能给干活的留自己的话；不查资料；不评质量 | 不跟普通的对话；按事件攒批，不是实时 |

两样都不做的：没有人在一轮**对话**进行中替干活的查它没看到的记忆和经验，也没有人在回答发出前看一眼质量。干活的查过什么、试过什么，旁边的 Agent 也看不到一份整理好的清单。

另外，往正在跑的一轮里递话的通道已经有了：干活的下一次调用 omem 工具时，宿主把新消息附在工具结果后面（`src/loops/chat/steer.ts`）；支持的后端（codex）可以立即送达。Pair 的留言走同一条路，不用新造。

## 五种 Pair

| Pair | 做什么 | 要多强 | 多花多少 | 价值在哪 |
| --- | --- | --- | --- | --- |
| **帮查** | 干活的一开始，它并行地换几种说法搜记忆、经验、口径、以前的类似问题；盯着干活的查过什么，专找它没查到的；有相关的就留一条“你可能没看到”带出处 | 便宜到中等。检索加判断相不相关，比解题容易 | 每轮一次短运行，约为干活的一到两成 | 直接补“库里有但没搜到”。和 [learning-loop.md](learning-loop.md) 的缺口是同一个问题的当场版 |
| **交卷检查** | 回答生成后读一遍问题、回答、用到的证据，按清单查：问的每一点都答了吗、结论有出处吗、数字的口径核过吗、有没有该试没试的方向。有缺就让干活的补一轮 | 弱模型按清单查；强模型或另一家的模型可以开放地挑问题 | 每轮多一次读，输出很短；打回时多一轮 | 拦住“答了一半”“没核口径”。一个月里 28% 的事没做完、被更正的多半属于这类 |
| **盯着** | 长的一轮里隔一段看一次进展：是不是在同一个地方打转、是不是偏题了，必要时递一句“换个方向”或停下来问本人 | 要强，至少不弱于干活的，否则是在添乱 | 明显。每次看都要读一遍进展 | 只对长任务划算。编码和课题已有跟进，这里是把它扩到长对话 |
| **双答** | 两个不同家的模型各答一遍，第三步合并或把分歧摆给本人 | 两个都要能独立答 | 两倍以上 | 只给本人或已获开关授权的成员点名的重要问题 |
| **改稿** | 回答写完以后对照这一轮的消息模板和“给谁看”查写法，没做到就让干活的再写一版。只看写法，不查对错 | 查：程序加决策模型。写：干活的自己 | 每轮多一次短的判断，最多 8 秒；没过的多写一遍 | 结论没放在第一句、带了对方看不懂的代码名，写的时候提醒过也常常照样写 |

前台不算在内，继续管“接话”。上面几种可以和它叠加：有 Pair 在跑时，前台回答“进展怎么样”可以直接读 Pair 留下的记录。

### 强弱怎么配

常规回答要控制强模型并发。双答只在点名的重要问题里承担额外开销；其他场合有几种省的配法：

- **强的干活，便宜的帮查**：最划算的一种。帮查不需要聪明，需要勤快。
- **强的干活，弱的按清单检查**：弱模型做开放的评价容易挑错，做清单核对还可以。它的意见只作提醒，干活的可以不采纳但要说理由；最多打回一次。
- **便宜的干活，强的只看结论**：强模型只读一遍问题和回答，花得很少。它判“不行”时再由强模型接手重答。这种配法是省钱的，适合量大的简单问题。
- **不同家的比更强的有用**：挑错靠的是视角不同。评审已经在按“和编码的不是一家”选模型（`src/kernel/agent/backends/families.ts`），Pair 沿用。

弱模型当“监工”不成立：它判断不了强模型走得对不对，只会制造打断。所以“盯着”这一种只在有强模型额度时开，其他时候用“帮查 + 清单检查”代替。

## 怎么接

### 一块共用的记录

第一期每个回答轮一份记录，由宿主订阅这一轮的检索和进展。后续检查、盯着等角色可以继续使用这个入口。

| 内容 | 来源与存放 |
| --- | --- |
| 最近十条检索、已打开与引用的出处 | `search-log.ts` 的内存订阅，帮查本身不记回答类检索日志 |
| 最近计划、十个工具标题和状态 | `live-progress.ts` 的实时投影，不扫描 `run_events` |
| 出处、相关原因、送达和采纳 | 本机表 `pair_notes`，按回答运行归集，保留 90 天 |
| 角色读取入口 | `pair_progress`，只给当前帮查、检查和盯着角色；工作轮通过递话接收提醒 |

`opened`、`cited` 在现有检索记录回填的位置更新。`changed` 表示收到晚到提醒后，补答轮替换了回答或发了补充；没有要求助手逐条解释未采纳原因。

### 什么时候起、怎么递话

- **帮查**在普通回答轮开始时起，每轮一次。晚到提醒按下面的两种发法处理；按漏查信号再次启动留给后续设计。
- **交卷检查**在回答生成后、发出前。两种处理方式由设置选：**先拦**（查完再发，慢半分钟到一分钟，飞书上显示“在复核”）或**先发后补**（照常发出，检查发现要紧的问题再补一条更正）。
- **盯着**只跟普通 `ask`，按时间、工具调用门槛或进展信号起短的只读运行，和编码、课题的跟进独立。
- **双答**只在本人或已获开关授权的成员点名时起；不按问题类型自动触发。

### 帮查怎么做（第一期）

`src/loops/chat/pair/pair-scout.ts` 管起停和发答时序，`pair-notes.ts` 管提醒记录。前台继续接中途的新消息，跟进继续管长任务，两者的行为不变。

- **起跑条件**：普通 `ask` 回答、至少六个字符、非斜杠命令。唤醒、协调、交办回报、访客、代回复和有人找你都不跟。默认只跟本人的网页和飞书私聊。
- **身份与范围**：从工作轮已签发的工具上下文取得 `userId` 和可读空间，再作为帮查的上限；成员沿用成员 AI 登录规则。带材料特定范围、回放视图或跨设备上下文时跳过。
- **独立运行**：类型 `pair-scout`、类别 `pair`、lane `pair:<会话 id>`，`parent_id` 指向工作轮。默认省组、低强度，角色指定和 AI 规则优先。只读工具固定为查资料和两个交结果工具，不加载额外 MCP。
- **任务与提醒**：带提问原文和最近十二条消息中同一提问人的对话，最多四千字历史。先看工作进展，再换说法搜索。每条提醒写相关原因并带出处；已打开或引用的记 `seen`，超限记 `dropped` 并拒绝。
- **及时送达**：工作轮还在跑时走现有 steering。支持的后端立即递送，否则随下一次 omem 工具结果送出；确认送达才记 `delivered_at`。文字标明“Pair 查到可能相关的”。
- **停止**：同一会话只留一个帮查。新轮开始停旧帮查；发起人或本人 `/stop` 一起停。主轮结束后，先发后补档继续查到自己的时限。

| 发法 | 时序 | 失败处理 |
| --- | --- | --- |
| `followup`（先发后补） | 工作轮答完 → 原回答发出（飞书等发送回执） → 帮查结束 → 有晚到提醒才排一轮 `pair-followup` → 有变化发“补充：”，否则 `stay_quiet` | 原回答保留，记录 `pair-failed` |
| `hold`（查完再发） | 工作轮答完 → 显示“在补查” → 帮查结束 → 有晚到提醒才补一轮 → 发改好的完整回答或原回答 | 帮查或补答失败、到等待上限，发原回答并记录 `pair-failed` |

补答属于 `chat` 类别，沿用工作轮的 AI 和会话；它不插入用户消息、不经过前台，也不会再起帮查。最多补一次。`holdSeconds` 限制等待加补答的总时间；到点取消剩余工作，`0` 表示不留额外等待时间。

配置位于助手设置分区，网页在 设置 → 自检与复盘 的 Pair 卡（`#/settings?card=pairing`，五种合在一张）的“帮查”一行和它的细项：

```yaml
pairing:
  scout:
    enabled: false
    deliver: followup
    budgetSeconds: 60
    holdSeconds: 30
    maxNotes: 3
    channels: [web, lark-p2p]
    members: false
```

`budgetSeconds` 为 10–600；`holdSeconds` 为 0–`budgetSeconds`；`maxNotes` 为 1–8。渠道还可选 `lark-group`。成员自己的提问需要 `members: true`。

会话设置为 `pairing.scout: { enabled, deliver? }`。`/pair 帮查` 开启，`/pair 查完再发` 和 `/pair 先发后补` 开启并选发法，`/pair 关` 关闭，`/pair` 查询状态。会话开关优先于总开关，渠道与成员过滤继续生效。

默认关闭且会话未覆盖时，只做同步的配置与内存判断。不会启动 Promise、计时器或运行，不增加查库与等待；检索回填只检查是否有内存订阅。

#### 记录、接口与展示

`pair_notes` 列为 `id, at, run_id, scout_run_id, conversation_id, ref, why, state, delivered_at, opened, cited, changed`。同一工作轮同一 `ref` 唯一。状态为 `delivered / late / seen / dropped`；`late` 表示原回答生成后补答才接到，`dropped` 也包含停止或等待超时前未送出的提醒。摘句 `quote` 只随当场递话发送，不单独存列。

回答消息的 `meta.pairing` 和主轮 `output.pairing` 都有 `scoutRunId, notes, beforeAnswer, deliver, holdMs`。`beforeAnswer` 统计原回答生成前送到的条数。帮查输出的 `pairing` 另有各状态计数 `states` 与 `elapsedMs`，帮查结束后回填原回答的计数。

飞书沿用回答底部小字：“Pair 提醒 N 条，回答前送到 M 条”，显示发出时的计数。先发后补档的旧卡片不会重画；晚到提醒的最终计数保存在回答 meta、帮查输出和统计接口里，有补充消息时也带在补充的小字里。

`GET /api/insights/pairing?from=YYYY-MM-DD&to=YYYY-MM-DD` 只给本人，沿用数据页的时区与日期范围，默认最近三十天，最多一百八十天。SQL 聚合在只读子进程执行，按时间索引选普通回答轮，按帮查索引取提醒，按现有用量索引取最近一次完整 token 记录。

| 返回字段 | 口径 |
| --- | --- |
| `rounds.withPair / withoutPair` | 同期普通回答轮中实际起过帮查 / 没起帮查的数量 |
| `notes.total / accepted / adopted / adoptionRate` | 提交总数 / 接收数 / 被打开、引用或促成改答的去重数 / 采纳数除以接收数 |
| `notes.states.<状态>.count / share` | 各状态条数及占全部提交的比例 |
| `hold.rounds / medianMs / maxMs` | 已记录等待时间的 hold 轮数、中位数和最大值 |
| `usage.input / output / cached / reported / missing` | 帮查的 token 用量、报出完整用量的轮数与缺报轮数；缺报不当作零消耗 |
| `from / to / retentionDays / note` | 实际查询时间边界、提醒保留天数及口径；不作因果结论 |

网页接了四处：

| 位置 | 显示什么 | 组件 |
| --- | --- | --- |
| 设置 → 自检与复盘 | Pair 卡的“帮查”一行：开关（固定档时显示由档决定）、细项里的发法、两个时限、每轮条数、渠道、成员；只读的人同一张卡；用哪个 AI 链到 Agent 页的 `pair-scout` | `web/src/modules/chat/components/PairSettings.vue` |
| 回答下面 | 消息 `meta.pairing` 有提醒时显示服务端拼好的 `line`（旧消息没有 `line` 时网页按 `pairingLine` 同样拼，`test/loops/chat/pair/web-pairing.test.ts` 核对两边一致），查完再发还写多等了多久；只有帮查出声时链到帮查运行；`meta.pairFollowup` 的消息标“Pair 之后补的”或“Pair 复核后的更正” | `PairNoteLine.vue`、`web/src/modules/chat/lib/pairing.ts`、`views/Ask.vue` |
| 运行页 | 帮查运行按 `output.pairing.states` 列四种去向；父轮“后续任务”里每种 Pair 子运行写中文名 | `PairScoutSummary.vue`、`views/Runs.vue` |
| 数据 → omem 自己 → 回答 | Pair 块的帮查部分：统计接口的数、去向构成、hold 等待和用量，缺报单列；只给本人 | `PairingInsights.vue` |

逐条提醒（出处、原因、状态）只在本机表和 `pair_progress` 里，没有给网页的接口，所以页面上只有计数，点不开具体是哪几条。

#### 实际模型验收

自动化使用假 ACP 与假 MCP 对话，没有运行真实模型。在一个网页或飞书私聊发 `/pair 帮查`，问“项目 A 的退款要多久，哪些情况需要人工处理？”（先在该空间准备有别名或旧案例的材料）。从主轮的子运行打开 `pair-scout`，核对 `pair_progress`、`pair_note` 与输出计数，再看 `pair_notes` 的 `opened/cited/changed` 和统计接口。切到 `/pair 查完再发` 重问，核对等待状态与最终回答；最后 `/pair 关`。

### 交卷检查（第二期）

`src/loops/chat/roles/pair-checker.md` 只做五项固定清单：问的每一点、关键结论与原文、数字时间范围的口径、明确的形式限制、明显该查的方向。每项交 yes/no/na，否必须有一句缺口、依据和 must/minor。没有否为通过；minor 单独不触发补答。

检查在主回答生成后起，使用主轮签发身份与范围，共享 `pair-notes.ts` 的检索和进展订阅。类型 `pair-check`、角色 `pair-checker` 同属 `pair`，默认省组低强度，角色指定和 AI 规则优先；只读，不加载额外 MCP。主动不回或回答短于 `minAnswerChars` 时跳过。

| 帮查发法 | 检查发法 | 实际时序 |
| --- | --- | --- |
| 关 | `followup` | 原回答照常发 → 检查结束 → 有 must 才补一次，有变化发更正或补充 |
| 关 | `hold` | 生成回答 → 显示“在复核” → 检查及必要的一次补答 → 发完整回答；失败或到点发原回答 |
| `followup` | `followup` | 原回答发出 → 两者结束 → 晚到提醒与 must 合成一次补答 |
| 任一 `hold` | 另一种开着 | 生成回答 → 等两者及一次补答 → 发完整回答；总等待取两者 `holdSeconds` 较大值，不相加 |

先发后补的等待取两者 `budgetSeconds` 较大值，检查与帮查各自受自己的时限约束。补答沿用第一期 `pair-followup`，使用同一 AI 和会话，不插用户消息、不再起 Pair。干活的可不采纳；每条 must 在补答运行中说明理由，全部不采纳时说明后 `stay_quiet`。宿主只记回答有没有变。新轮或 `/stop` 同时停两者及已排的补答。

`pair_checks` 是本机表，保留 90 天：`id, at, run_id, check_run_id, conversation_id, item, result, gap, basis, severity, state, delivered_at, changed`。每次交齐五项，`item` 为 1–5。状态为 delivered（补答接到）、late（还未递入）、dropped（没送出）、passed（该项通过或不适用）。`changed` 为 null（未完成补答）、0（没改）、1（有改）。

主轮 `output.pairing` 与回答 `meta.pairing` 在原有帮查字段旁增加 `checkRunId, checked, gaps, must, checkChanged, checkRevised, checkDeliver, checkHoldMs, items`。检查子运行另有 `checkElapsedMs`。`line` 是宿主拼好的回答小字；通过时写“复核：通过”，改答时写“复核出 N 处，已补”。轻微缺口或未采纳只写缺口数。飞书先发后补的原卡片仍不重画，最终计数回填消息记录，有补充时放在新消息小字。

#### 实际模型验收

自动化只跑假 ACP，没有运行真实模型。准备项目 A 的退款规则与一份旧规则，在网页或飞书私聊发 `/pair 检查 先发后补`，问“退款要多久，哪些订单需要人工处理？请分别给出处”。看 `pair-check` 子运行是否点开关键原文、交齐五项；出现 must 后只起一个 `pair-followup`，原回答先到，变更以更正或补充发出。再用 `/pair 检查 先拦` 检查等待状态与完整回答，用 `/pair 稳` 确认两种 Pair 只合成一次补答，最后 `/pair 关`。

### 检查设置和预设档（第二期）

检查配置位于助手设置分区。与帮查一样，默认只跟本人的普通网页与飞书私聊提问；渠道与成员限制逐种生效。

| `pairing.check` 字段 | 默认 | 范围与作用 |
| --- | --- | --- |
| `enabled` | false | 由预设或会话开关决定是否开 |
| `deliver` | followup | followup 先发后补；hold 先拦 |
| `budgetSeconds` | 45 | 10–600 秒，检查自己的时限 |
| `holdSeconds` | 45 | 0–budgetSeconds，先拦的等待加补答上限 |
| `minAnswerChars` | 80 | 0–10000，Unicode 字符数，短于下限跳过 |
| `channels` | web、lark-p2p | 也可选 lark-group |
| `members` | false | 成员自己的提问要单独开 |

| `pairing.preset` | 帮查 | 检查 | 盯着 | 双答 |
| --- | --- | --- | --- | --- |
| `off` | 关 | 关 | 关 | 关 |
| `frugal` | 开 | 关 | 关 | 关 |
| `steady` | 开 | 开 | 关 | 关 |
| `custom` | 按 `scout.enabled` | 按 `check.enabled` | 按 `watch.enabled` | 按 `double.enabled`，仍需点名 |

没有预设的旧配置按帮查与检查开关推导等价档；单独开启盯着或双答推导为 custom。保存时明确提交 `custom` 始终保留自定义档，四个开关分别生效；改变固定预设的请求优先。只提交开关，或旧客户端回传未变的固定预设同时改开关时，重新推导等价档。细项保留，只改细项不改变预设。

`/pair 检查` 开检查并保留发法，`/pair 检查 先拦`、`/pair 检查 先发后补` 同时选发法；`/pair 稳` 两个都开，`/pair 省` 只帮查，`/pair 关` 全部关，`/pair` 报帮查、检查、盯着、改稿及待用双答状态。原有帮查命令只设置帮查。

宿主的展示名称和命令别名集中在 `src/loops/chat/pair/pair-labels.ts`，改功能名只改 `PAIR_NAME`。`GET /api/pairing/display` 返回 `{labels, commands}`，给有对话查看权限的人，不含数据。配置键、表名、角色名保持稳定。网页后续使用这个接口替换第一期的名称常量。

#### 检查统计接口

`GET /api/insights/pairing?from=YYYY-MM-DD&to=YYYY-MM-DD` 增加 `checks`，仍只给本人。查询沿用最近三十天、最多一百八十天的日期范围，按主轮开始日计。SQL 在只读子进程聚合，以运行时间、父轮、检查运行和完整用量的索引取数。

| `checks` 字段 | 口径 |
| --- | --- |
| `rounds / completed / passed / passRate` | 实际起检查的轮数（含失败） / 成功结束且留有五项清单的检查数 / 其中全部通过或不适用数 / passed ÷ completed |
| `gaps / must / mustShare` | 留存清单里的缺口数 / 要紧缺口数 / must ÷ gaps |
| `byItem.<1..5>.count / share` | 各清单项的缺口数及占比 |
| `revised / changed / changeRate` | 完成补答的检查轮数 / 改答轮数 / changed ÷ revised |
| `hold.rounds / medianMs / maxMs` | 实际先拦轮数、等待中位数和最大值；联合先拦也计入 |
| `usage.input / output / cached / reported / missing` | 检查用量、完整报数的运行数与缺报数；缺报不当零消耗 |

无分母时比例为 null。仅 status=done 且留有五项完整清单的运行进入 completed/passed；失败、取消、仍在运行或清单缺项均排除，即使已交出五项通过。rounds 与用量仍包含失败运行。清单留 90 天，较早窗口仍能看到起过检查的轮数及用量；通过率和缺口只统计留存记录。

#### 按问题类型自动开：暂缓

类型存储在 `reply_tasks.type_id`，由 `outcome-review.ts` 的回扫结果写入，再经 `reply_outcomes.task_id` 关联过去的回答。普通提问的 `ask` 输入、会话设置与事项目前没有这个类型的绑定。回扫读取同会话之前三件事仍要由模型判断是否继续同一件事；上一件的类型不能直接当成这一问的类型。

本期不加提问前的模型调用，也不加 `autoTypes` 或类型挑选接口。建议后续先让提问明确绑定已有回扫任务或会话类型，再按绑定类型触发；名单由本人选择，宿主不自动改。

#### 网页接入（本期后端已备好）

| 位置 | 需要呈现 | 接口与字段 |
| --- | --- | --- |
| 设置卡 | 关/省/稳/自定义预设；两种 Pair 的开关与细项。前三档显示预设控制的开关，自定义可分别改；用哪个 AI 链到相应角色 | `GET /api/settings?section=assistant` 的 `config.pairing`，`PUT /api/settings` 部分保存；名称取 `/api/pairing/display` |
| 回答小字 | 宿主的提醒与复核结论，检查运行链接，先拦等待；补答标更正或补充 | `GET /api/conversations/:id` 的消息 `meta.pairing.line / checkRunId / checkHoldMs` 与 `meta.pairFollowup`；检查子运行 done 时重读消息以取得回填 |
| 运行页 | 五项结果、缺口依据与严重程度，是否补答、是否有改，以及检查耗时；父轮显示检查子运行 | `GET /api/runs/:id` 的 `kind=pair-check`、`output.pairing.items / checked / gaps / must / checkRevised / checkChanged / checkElapsedMs / checkHoldMs` |
| 数据页 | 检查轮数与通过率、五项缺口分布、must 占比、改答比例、等待、用量与缺报 | `/api/insights/pairing` 的 `checks`；只给本人 |

网页已按上表接入（2026-12-06）：设置卡同一张管预设和四种，固定档时帮查与检查的开关只显示“某档开着 / 关着”，自定义才能单独拨；保存总是带整个 `pairing` 和明确的 `preset`（`web/src/modules/chat/lib/pairing.ts` 的 `pairingChange`）。名称取 `/api/pairing/display`，取不到时用同一套默认值（测试核对与 `PAIR_LABELS` 一致）。检查子运行结束时，问答页重读消息拿回填后的小字。运行页 `PairCheckSummary.vue` 列五项、缺口、依据和要紧程度。

### 盯着（第三期，已实现）

长的一轮回答中，Pair 隔一段看一次进展。大多数时候只记“正常”；有把握才建议换一步做法，允许时请本人定方向。主回答结束就停，不参加第二期的发答等待或补答。

| 触发 | 实际规则 |
| --- | --- |
| **常规门槛** | 开始后 `afterMinutes` 分钟或达到 `afterToolCalls` 次工具调用，任一满足就看 |
| **提前信号** | 相同工具与参数连续至少 3 次；最近 15 次调用没有打开新出处；反复换检索说法却没打开结果；已有计划 5 分钟未更新。首次可提前，最早在第 2 分钟 |
| **再次看** | 上次起看后隔 `everyMinutes`，后续工具或计划事件只重排到这个时间；首次门槛与提前信号只用于第一次。不并行起两次看；最多 `maxLooks` 个检查点，因 AI 或额度跳过也占一个检查点 |
| **成本** | 信号只读内存投影；`omem_call` 包装先归一成实际工具名和内层参数，再按键序、大小写与空白留指纹。ACP 与 MCP 对同一次调用的重叠报告只合并一次，保留调用 id；更新状态或参数晚到不再加次数。包装参数尚未到时沿用进展展示的包装对应关系；不扫描 `run_events` |

`pair-watcher` 与另外两个 Pair 角色同组，运行类型 `pair-watch`、类别 `pair`、父轮与签发范围沿用工作轮。角色指定和 AI 规则优先；其余按工作轮当前 AI 找同档或更强的候选，优先不同厂商。同模型核对 effort，不同模型按已配置的强/标准/省档判断；档位不明时只认能确认的同模型。

起之前先按成员账号规则取得身份，再查工具能力、并行名额和额度。没有合适 AI 记 `no-ai`，名额满记 `capacity`，额度不足、紧张或规则要求的额度报数缺失记 `quota`，不排队。运行器再次取得空位时仍采用“不等”模式，并固定已经检查过的 AI 与账号。

它拿到提问原文、同提问人的最近对话（沿用十二条消息、四千字截法）、已用时长、工具次数、宿主信号和此前几次看的结论。`pair_progress` 继续提供计划、近期工具和检索、打开与引用的出处，并增加盯着记录。

| `pair_look` 结论 | 处理 |
| --- | --- |
| **ok** | `text` 一句话解释正常，只记录 |
| **nudge** | `text` 指哪一步，`suggestion` 写具体换法，`basis` 给依据。经 steering 递给干活的，可以不采纳；确认送达才记 `delivered_at` |
| **ask-owner** | 同样写建议与依据，`options` 带两三个 `{label,effect}` 方案。`askOwner` 关闭只记录，开启时只通知本轮发起人，一轮最多问一次 |

一轮最多自动递两条建议，两个递话检查点之间必须另有一次实际的看；排入 steering 的建议也占名额。发起人在通知中选“继续”维持当前做法，“照建议改”把建议递进原工作轮，不受自动建议的节奏与条数限制，“停下这一轮”才会停止。

网页和飞书私聊使用通知卡，经 `/api/asks/:id/answer` 回答。不选就继续工作。发卡和回答时都核对 `runs.operate`。成员发起的一轮只给该成员发卡，系统主人即使能查看运行也不能替他选。

主轮结束、新轮开始、`/stop` 会取消未完成的看、未送出的建议和待选问题。旧按钮不能改变后来的轮次。角色只有只读工具和 `pair_look`，没有停止、派活或写知识库的工具。

| `pairing.watch` 字段 | 默认 | 范围与作用 |
| --- | --- | --- |
| `enabled` | false | 可用会话开关覆盖 |
| `afterMinutes / afterToolCalls` | 5 / 40 | 2–60 分钟 / 1–1000 次 |
| `everyMinutes / maxLooks` | 5 / 4 | 2–60 分钟 / 1–8 个检查点 |
| `budgetSeconds` | 60 | 10–600 秒，每次看自己的时限 |
| `askOwner` | false | 是否允许问本人，不暂停干活的 |
| `channels / members` | web、lark-p2p / false | 与前两种相同，也可选 lark-group；成员需单独开 |

`off / frugal / steady` 都关闭盯着。单独保存 `watch.enabled: true` 推导为 `custom`；显式保存 custom 保留三种独立开关，变更固定预设优先，旧客户端回传未变预设时仍沿用第二期的保存规则。`/pair 盯着` 打开，`/pair 盯着 关` 只关这一种，`/pair 关` 全关；`/pair` 报帮查、检查、盯着及待用双答状态。

`pair_looks` 是本机表，与提醒、清单一起保留 90 天。每个检查点记 `id, at, run_id, look_no, watch_run_id, conversation_id, elapsed_ms, tool_calls, signals, verdict, text, suggestion, basis, options, state, delivered_at, ask_id, owner_choice, skip_reason, skip_detail`。跳过没有子运行与结论；看失败或取消可以没有结论。`state` 为 recorded/queued/delivered，`owner_choice` 为 continue/suggestion/stop。

主轮 `output.pairing` 和回答 `meta.pairing` 增加 `looks, nudges, askedOwner, watchRunIds, lookSkipped`，分别表示实际起看的次数、送达建议数、是否问过本人、看的子运行及跳过数。只看正常时小字不显示；出手时由 `pair-labels.ts` 拼“看了 N 次进展，提醒 M 条”。前两种的字段并列保留。

子运行 `output.pairing.look` 是这一次的记录，`watchElapsedMs` 是看的耗时。建议登记 steering 后立即通过同一摘要入口回填 `state=queued`；确认送达再回填 `state=delivered` 和 `delivered_at`。看运行结束后本人选“照建议改”也按这两个状态更新，等待下一次工具返回时即可看到排队状态。

#### 盯着统计、前台与网页接入

`GET /api/insights/pairing?from=YYYY-MM-DD&to=YYYY-MM-DD` 增加 `looks`，仍只给本人，默认近三十天、最多一百八十天。沿用只读子进程聚合，按主轮开始日、父轮索引、记录的运行索引和完整用量索引取数。

| `looks` 字段 | 口径 |
| --- | --- |
| `rounds / total / averagePerRound` | 实际起过看的主轮数 / 看运行数（含失败、取消与未交结论） / total ÷ rounds |
| `verdicts.<ok\|nudge\|ask-owner>.count / share` | 留存结论的数与占比，分母为有结论的看 |
| `nudges / askedOwner` | 确认送达的建议数（含本人选择照建议改） / 发过方向通知的次数 |
| `ownerChoices.<continue\|suggestion\|stop\|unanswered>.count / share` | 本人的选择或未选择；占全部方向通知的比例 |
| `skipped.noAI / capacity / quota` | 没有合适 AI、名额满、额度不足或规则要求的额度报数缺失时跳过的检查点数 |
| `usage.input / output / cached / reported / missing` | 看运行的最后完整 token 用量与缺报；失败、取消也计，缺报不当零消耗 |

无分母时比例为 null。90 天前的明细清理后，实际运行次数与用量仍保留，结论、建议、选择和跳过只统计留存记录。普通前台能看本轮进展时，快照加最近一次有结论的看及建议（一两行）；没有盯着计数时不查新表。前台仍负责接话。

| 界面位置 | 要呈现什么 | 接口与字段 |
| --- | --- | --- |
| **设置卡** | 盯着开关、首次分钟/工具数、间隔、检查点上限、每次时限、允许问本人、渠道与成员；固定预设不带出盯着，用哪个 AI 链到 pair-watcher | `GET /api/settings?section=assistant` 的 `config.pairing.watch`，`PUT /api/settings` 部分保存；`GET /api/pairing/display` 的 `labels.watch / watchSettingsTitle / watchVerdicts / watchSkipped / watchChoices` 与 `commands.actions` |
| **回答小字** | 只在有送达建议或问过本人时显示；与帮查、检查的小字并列，可链到看的运行 | `GET /api/conversations/:id` 消息 `meta.pairing.line / looks / nudges / askedOwner / watchRunIds / lookSkipped`；主轮 `output.pairing` 同字段 |
| **运行页** | 看第几次、主轮当时用时与工具数、信号、结论、具体建议和依据、送达与本人选择、看自身耗时；父轮挂所有看运行 | `GET /api/runs/:id` 的 `kind=pair-watch`，`input.lookNo / elapsedMs / toolCalls / signals`，`output.pairing.look / watchElapsedMs`；`look` 的其余字段沿用表列名，`signals` 与 `options` 已解为数组 |
| **数据页** | 轮数、平均次数、结论比例、建议与本人选择、跳过原因、用量与缺报 | `/api/insights/pairing` 的 `looks`；只给本人 |

网页已按上表接入（2026-12-06）：设置卡里盯着只在自定义档可开；回答小字只在有送达建议或问过本人时出现；`pair-watch` 运行页由 `PairWatchSummary.vue` 显示一次看的全部字段；数据页盯着块列结论构成、建议、本人选择、跳过原因和用量。方向通知仍用现有通知与问题卡。

### 双答（第三期，已实现）

重要问题点名双答后，两个不同厂商的模型独立作答，再由主助手回到出处核对分歧，输出一份完整回答。只发最终回答，等待时显示“在双答”。

#### 点名与设置

| 命令 | 行为 |
| --- | --- |
| `/pair 双答 <问题>` | 直接问这一题，标记跟着问题进入主轮 |
| `/pair 双答` | 为发命令的人保留下一问；收到下一条合格问题时消费一次 |
| `/pair 双答 关` | 取消待用的一次；不停止已经开始的双答，停止用 `/stop` |
| `/pair` | 报有没有待用双答；`/pair 关`、省、稳都会清掉待用的一次 |

`pairing.double.enabled` 关闭时，点名命令只提示如何开启。成员要单独开 `members`，渠道过滤继续生效。直接点名也会消费此前待用的一次。访客、唤醒、代回复和交办回报不参加；没有按问题类型自动触发。

| `pairing.double` 字段 | 默认 | 范围与作用 |
| --- | --- | --- |
| `enabled` | false | 总开关，开启后仍须逐问点名 |
| `ai` | 空字符串 | 空值自动选；字符串为 AI 组 id；对象为 `{profile, model?, effort?}`，指定后端和模型 |
| `timeoutSeconds` | 300 | 10–600 秒，从第二答起跑计，含主答尚未结束的时间和第三步 |
| `channels` | web、lark-p2p | 可选 lark-group，空数组表示所有渠道都不参加 |
| `members` | false | 是否允许成员点名自己的提问 |

固定预设 off/frugal/steady 不包含双答。单独保存 `double.enabled: true` 会推导为 custom；细项部分保存保留其他设置。

当前可用 `PUT /api/settings` 部分保存，下面的请求体打开双答并自动选另一家。随后在会话里点名；保存设置本身不会起第二答。

```json
{ "pairing": { "double": { "enabled": true, "ai": "" } } }
```

第二答用指定后端时，将 `ai` 改成 `{ "profile": "other", "model": "claude-opus" }`，示例值替换成已配置的后端和模型。选 AI 组时填组 id。设置卡的选项沿用现有清单：

| 选项 | 接口与字段 |
| --- | --- |
| 后端 | `GET /api/settings?section=assistant` 的 `agents[].id / name` |
| 模型与思考强度 | 同一响应的 `agents[].probe.models / effortsByModel` |
| AI 组 | `GET /api/ai/policy` 的 `groups` |

#### 独立作答与发答时序

第二答为 `pair-second`，类别为 pair，父轮指向主答。角色和技能沿用主助手的角色或档案，只在工具准备入口收窄为只读。不给写知识、发消息、运行命令、浏览器动作和审批工具，也不加载额外 MCP。工具中没有本轮进展和运行读取入口。

两边使用同一提问与同一段最近历史，沿用十二条消息、四千字截法，只包含同一提问人的对话。实际起第二答时，主答从这段历史开始新的后端会话；合成继续这个主答会话和 AI。无另一家可用模型时沿用原主答会话。第二答始终 `reuseSession: false`，不进入主答后端会话，也不占会话串行槽。

自动选型按主答在已配置强/标准/省组中的档位，严格选同档且厂商不同的候选。厂商未知、档位不明或只有同一家时退回第一答。显式后端或 AI 组也必须来自另一家。选型沿用账号、AI 规则、时间段、名额和额度判断；起跑时再次检查名额，不排队。

第二答在 `runRole` 的请求边界通过 `strictSelection` 锁定已经选定的模型和思考强度。后端无法满足时按第二答失败处理，发第一答并说明。

豆包 OpenAPI 在构造请求前按已拉取的模型目录校验：模型不存在或 `reasoning_efforts` 不支持所选强度时直接报错，不创建或续接云端会话。普通非严格调用仍省略不支持的强度。

后端确认的实际模型回填到运行 `ai.model`；合成前用主答和第二答的实际模型再次核对厂商，同一家或厂商未知时退回第一答。

会话的 `state.model` 保存后端确认的模型，原选择名继续作为会话标识的一部分。续轮指定确认后的模型 id 时仍能匹配原会话，其余身份、工具、账号和强度条件照常核对。

| 情况 | 发答 |
| --- | --- |
| **两边完成** | 主助手续一轮 `pair-followup`（`input.pairMerge=true`），核对并合成；发完整最终回答 |
| **无另一家、名额或额度不足** | 发第一答，小字说明为何只答一遍 |
| **第二答失败或总时限到点** | 停掉剩余 Pair 工作，发第一答，小字说明没等到 |
| **合成失败** | 发第一答，小字说明合成失败；第二答保存在运行页 |
| **新轮开始或 `/stop`** | 通过共用取消入口停止第二答、合成、帮查和盯着 |

帮查只跟第一答，合成开始前已到的晚到提醒一并交进去；这一轮不起交卷检查，也不再排普通帮查补答。盯着在第一答结束时停掉。合成不插用户消息，不再起任何 Pair。

合成任务要求对照一致、只一边有、矛盾三类要点。关键的单边结论和矛盾必须回到出处核对；能定的写清采信哪边及依据。定不了的单列“两个回答不一致的地方”，逐条保留两边说法、依据和还缺的材料。

#### 记录与摘要

`pair_merge({agreed, oneSided, conflicts, resolved, unresolved})` 只临时给本轮合成。五个数分别为一致、只有一边有、矛盾、已核对、留给本人；后两项不能超过不一致要点总数。每轮只收一份。没交摘要仍发最终回答，记为没有摘要。

本机表 `pair_doubles` 与另外三张 Pair 表一起保留 90 天。列为 `run_id, at, conversation_id, second_run_id, second_ai, merge_run_id, result, reason, detail, agreed, one_sided, conflicts, resolved, unresolved, wait_ms`。`run_id` 主键，每轮一条；时间、第二答和合成列有索引。

`second_ai` 起跑时记录选择的 AI，第二答成功返回后更新为后端确认的实际模型。消息与运行摘要里的 `secondAI` 读取这份记录。合成前厂商核对失败记 `no-ai`；指定模型或强度不可用记 `second-failed`，具体原因保存在 `detail` 和第二答运行的错误里。

`result` 为 running/merged/first/cancelled；回退原因 `reason` 为 no-ai/capacity/quota/second-failed/timeout/merge-failed，停止记 cancelled。`wait_ms` 从第二答起跑计到合成或回退；起跑前跳过为空。

主轮 `output.pairing.double`、回答消息 `meta.pairing.double` 都有 `secondRunId, secondAI, mergeRunId, result, reason, waitMs, summary`。摘要为五个数或 null。与前三种字段并列，`pairing.line` 由 `pair-labels.ts` 拼好；第二答和合成输出也保存同样的双答摘要，第二答有 `secondElapsedMs`。

#### 统计与网页接入

`GET /api/insights/pairing?from=&to=` 增加 doubles，仍只给本人。日期范围默认三十天、最多一百八十天；沿用时间、父轮和最后完整用量索引，在只读子进程聚合。主轮摘要保留后，明细过九十天清理仍能查到同期计数。

| `doubles` 字段 | 口径 |
| --- | --- |
| `rounds / merged / mergeRate` | 点名且通过范围过滤的轮数 / 合成成功轮数 / merged ÷ rounds，含回退与取消 |
| `summarized / missingSummary` | 合成成功且有摘要的轮数 / 合成成功但没交摘要的轮数 |
| `conflicted / conflictRate` | 有矛盾的合成轮数 / conflicted ÷ summarized |
| `unresolved` | 成功合成摘要中留给本人的要点条数 |
| `fallbacks / reasons` | 退回第一答轮数及按 reason 分布 |
| `wait.medianMs / maxMs` | 实际有等待记录的中位数与最大值 |
| `usage.second / usage.merge` | 各自的 input/output/cached/reported/missing；失败、取消也计，缺报单列 |

无分母的比例为 null。未起第二答的跳过不算缺报运行。

| 界面位置 | 要呈现什么 | 接口与字段 |
| --- | --- | --- |
| **设置卡** | 总开关、第二答 AI、总时限、渠道、成员；固定预设不带双答，开启仍要点名 | `GET /api/settings?section=assistant` 的 `config.pairing.double`、`PUT /api/settings`；名称来自 `/api/pairing/display` 的 `labels.double / doubling / doubleSettingsTitle`，命令来自 `commands.actions`；后端及模型取设置响应的 `agents`，AI 组取 `/api/ai/policy.groups` |
| **回答小字** | 一致、分歧与核对数、待本人条数或回退原因；等待显示“在双答” | `GET /api/conversations/:id` 消息 `meta.pairing.line / double`；`/api/events` 的主轮 status/thought-delta |
| **运行页** | 主轮下面挂第二答和合成，可打开各自回答、AI 与用量；合成失败仍可打开第二答 | `GET /api/runs/:id` 的 `children`，子运行 `run.kind=pair-second` 或 `pair-followup` 且 `run.input.pairMerge=true`；`run.output.answer / pairing.double / secondElapsedMs` |
| **数据页** | 轮数、合成和矛盾比例、留给本人条数、回退原因、等待与两段用量及缺报 | `/api/insights/pairing` 的 doubles，只给本人 |

网页已按上表接入（2026-12-06）：设置卡的第二答 AI 分自动、AI 组、指定一个三种（`AiPickRow`）；主轮、第二答和合成的运行页由 `PairDoubleSummary.vue` 显示结果、五个数、第二答 AI、等待并互相链接；数据页双答块分列两段用量。“在双答”的等待状态沿用运行活动里的 status 事件，没有另做。自动化使用假 ACP 和真实 MCP 桥接；真实模型的判断、引用和飞书呈现待验。评测维度仍为 off/scout，双答接入还要扩展评测配置、让两边独立使用冻结材料和录像、接合成摘要，并把第二答和合成的调用及用量计入评测预算。

### 改稿（第五种）

起停在 `pair-scout.ts`，查、核对和记录在 `pair-rewrite.ts`，用的是输出检查那一套（[output-check.md](../kernel/output-check.md) 第 4 到 7 节）。

#### 设置与命令

| 字段（`pairing.rewrite`） | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `false` | 只在自定义里开，不在任何一档里 |
| `show` | `both` | `both` 两版都发，`final` 只发最终那一版 |
| `waitSeconds` | `45` | 重写最多等多久，10–600 秒，到点用原回答 |
| `channels` | `["web", "lark-p2p"]` | 可选 `web`、`lark-p2p`、`lark-group` |
| `members` | `false` | 成员自己的提问也查 |

`/pair 改稿` 只给这个会话开，`/pair 改稿 关` 关上；`/pair 关`、`省`、`稳` 都会关掉它。哪些提问跟、哪些不跟，和帮查是同一个门槛。双答这一问不跟，它的回答是合成出来的。

#### 时序

回答过了回复校验、发出去之前查一遍，最多等 8 秒；到点就只用程序筛出来的结果。模板自己写了 `check: revise` 的，改稿开着时由改稿处理，只查一次、改一次。

| 查的结果 | `show: both` | `show: final` |
| --- | --- | --- |
| 过了 | 照常发，什么都不加，只留一条记录 | 同左 |
| 没过 | 原回答照常发，下面一行“触发了改写：…”；同一个会话重写一遍，作为新消息发出来，引用原回答，下面两个按钮 | 先不发，改完只发最终那一版，下面一行“改过写法：…” |
| 改后不能用 | 不发新版，那一行换成“没改成，用原回答” | 发原回答，写“触发了改写，没改成，用原回答” |

- **不能用的几种**：多出了原来没有、也没查到过的数字或链接；到点没写完；两版都发时和原来几乎一样。和检查查出的缺口一起改时，新数字只记下来，不然要补的内容会一起丢掉。
- **查什么**：这一轮的消息模板和“给谁看”。内置的“问答”查正文有没有超长、有没有讲自己怎么查的；写给产品运营和管理者时再查第一句的代码名和全文读不读得懂。想查别的，在模板里加问题。
- **和帮查、检查一起开**：补答只起一次，要补的内容和写法的问题写在同一份要求里。检查“先拦”且有要紧缺口时，两样一起改，只发改好的一版；没有缺口就先发原回答，再单独改写法。`final` 到点而检查还没查完，先发原回答，查出来的缺口照先发后补的办法补。
- **停**：`/stop` 停掉重写。提问的人又说了新的话，也停下来先答新的，不再发新版。
- **飞书**：新版引用原回答那张卡片。没改成时原卡片下面那行就地换掉；换不了只在运行里记一条。太长、改用文件或纯文本发的回答没有按钮，在网页上选。

#### 两版算一次回答

消息 `meta.replacedBy` 指着作数的那一条，新版另有 `meta.pairRewrite: { checkId, of, preferred? }`。给模型看的历史里，换下的那条只留一行“这一版不算数，以 msg:… 那一版为准”。默认新版作数；选了“原来的更好”就反过来，之后的对话以原来的为准。

选哪版记在 `output_checks.preferred`，可以改选，只有提问的人能选：网页走 `POST /api/pairing/rewrites/:id/preferred`（`{ preferred: "revised" | "original" }`），飞书是卡片按钮（用途 `pair-rewrite`），渠道经扩展点 `answerVersions` 交回来。

#### 统计与网页

`GET /api/insights/pairing` 的 `rewrites`：`checked` 查了多少，`triggered` 触发多少，`revised` 改成多少，`preferred.revised` 和 `preferred.original` 各选了多少，`checkMs` 是过了的回答平均多等多久，`rewriteMs` 是没过的从开始查到新版发出去平均多久。数据来自 `output_checks`，按查的时间计，留 90 天。

| 界面位置 | 呈现 | 代码 |
| --- | --- | --- |
| **设置卡** | 改稿一行和细项：没做到时怎么发、重写最多等多久、渠道、成员 | `PairSettings.vue` |
| **回答下面** | 原回答的一行小字，点开是这一轮的运行；新版上面写引用了哪一条，下面两个按钮 | `PairNoteLine.vue`、`PairRewriteChoice.vue` |
| **数据页** | Pair 那一块的“改稿” | `PairingInsights.vue` |

自动化使用假 ACP 和飞书假客户端；真实模型和真实飞书待验。

### 后续的开关和定制（其余未实现）

- **自定义**是一张表，每行一个 Pair：用哪个角色、哪一组 AI（可以要求“和干活的不是一家”）、什么时候起（一开始、跑过几分钟、哪些信号、哪几类问题）、能做什么（只留言、可以打回一次、可以停）、每轮和每天的上限。
- **按范围**：可以只对某些空间、某些 Agent 档案、某些渠道（网页、飞书私聊、群）开；群里别人问的默认不开。
- **按数据触发**：先有当前提问的可靠类型绑定，再提供近三十天类型统计让本人选名单。自动改名单不在计划内。
- Pair 的角色说明放 `roles/`，本人可以像别的角色一样自定义；也可以把 Pair 指到一份自己的 Agent 档案上。

### 看得见

- 回答下面一行小字：“Pair 提醒了 2 条，用了 1 条”，点开看是哪两条。飞书上放在卡片的折叠区。
- 运行页里 Pair 的运行挂在这一轮下面，用量单列。
- 数据页加一块：开了 Pair 的和没开的，同一类问题的没做完率、被更正率、平均用量各是多少。

## 怎么知道值不值

弱模型当 Pair 到底是帮忙还是添乱，靠猜没用，要量：

- **采纳率**：每条提醒被用了、看了没用、没看的比例。帮查的采纳率长期很低就说明它查的不准，或者干活的本来就查到了。
- **结果对比**：回扫的结果（做完、没做完、被更正）按“有没有 Pair”分开看。
- **题库对照**：评测已支持“Pair 配置”这一维，同一批题分别用 `off`（关闭）和 `scout`（帮查）重答，对比分数和用量。帮查可以另选 AI，用量单列并计入配置总量，见[配置与用量口径](evals.md#对比独立帮查)。帮查加检查和双答还没接进这一维。

## 分期

| 期 | 内容 | 说明 |
| --- | --- | --- |
| 一 | Pair 记录、帮查、采纳率统计 | 已实现并通过定向测试；配置、会话命令和网页展示可用，逐条提醒还没有网页接口 |
| 二 | 交卷检查（清单版，两种发法）、预设档、检查记录与统计 | 已实现并通过假 ACP 定向测试；默认关、先发后补，网页已接。按类型自动开暂缓，缺当前提问的可靠类型绑定 |
| 三 | 评测加 Pair 维度、长对话的盯着、双答 | 评测的 off / scout 已实现，帮查加检查还没接进这一维；盯着已实现并通过假 ACP 测试，默认关、网页已接；双答已实现并通过假 ACP 测试，默认关、只点名、网页已接 |
| 四 | 改稿 | 已实现并通过假 ACP 和飞书假客户端测试；默认关，默认只有本人能用 |

## 后续待定

1. 前台是否继续独立，或作为一种 Pair 统一配置。
