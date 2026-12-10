---
title: 2026-12-09 后半的变化
summary: 从最近变化页移出的记录，正文保持原样。
kind: reference
updated: 2026-12-10
---

## 2026-12-09：写方案的角色改名 `tech-designer`，Figma 平台包补全读权限

- **角色改名**：内置角色 `designer`（写技术方案、评估别人的方案）改叫 `tech-designer`，把 “designer” 留给以后和视觉设计有关的角色。只换名字，说明和工具没变。
- **不兼容旧名**：流程文件或设置里还写 `designer` 的要手动改成新名；`agents.roles` / `roleModels` / `roleGroups` 里记在旧名下的 AI 选择、`library/_roles/designer.*` 的自定义和叠加设置不会自动跟过来。
- **旧角色名的迁移一并去掉**：12-03 `item-keeper` 并入 `item-follow` 时加的 `RETIRED_ROLES`、`currentRoleName`、加载时搬设置（`moveRetiredRoles`）、启动时并 overlay 和挪副本（`retireRoles`）都删了。旧名不再认：流程阶段或设备调用写 `item-keeper` 会报没有这个角色，按 `item-follow` 筛运行时看不到 12-03 以前记在旧名下的那些。
- **Figma 授权失败**：平台包的“读项目和团队的文件列表”申请的是 `projects:read`，Figma 已弃用，新建的应用勾不了，授权页直接报 “invalid scope for this app”。改成 `folders:read`。
- **Figma 多了四项功能**：读版本历史（`file_versions:read`）、读组件库（`library_content:read`、`library_assets:read`、`team_library_content:read`）、读变量（`file_variables:read`，仅企业版）、读开发资源（`file_dev_resources:read`）。官方文档里的 `selections:read` 在应用后台勾不到，没有加。都只读，各自在账号页打开；读成材料的仍是文字大纲和评论，这些接口由助手用 `connect_request` 读（平台包的说明里写了路径）。写权限没有申请，现在没有能写 Figma 的工具。
- **已连接后也能批量授权**：账号页里没打开的功能都是勾选框，下面一个“授权选中的 N 项”和“全选”，不用一项一项跳去平台；没连接时还是“连接”。
- **再打开一项功能时带上已有的 scope**：飞书的新令牌带着以前授过的，别的平台新授权会顶掉旧的，只申请新功能的 scope 会让已打开的功能失效。现在连接时把这条连接已有、且仍有功能在用的 scope 一起申请（`src/auth/connections.ts` 的 `scopesToKeep`）。
- **告诉主人要开通哪些 scope**：设置里平台应用的“额外的权限”一栏下面，列出这个平台各项功能会申请的 scope（`src/auth/apps.ts` 的 `appView`）。平台应用后台没开通的 scope 一旦出现在授权链接里，整次授权都会被拒。
- 测试 `test/platform-packs.test.ts`。

## 2026-12-09：主线程卡顿修复（同步 git、全文扫描、目录树、fork、检查点）

常驻服务一天记了 4858 条“事件循环卡了”，合计约 7800 秒。profile 里的大头有五类：整点 repo-sync 里的同步 git（110 秒里占 28 秒）；`scan` 全文扫描每次 10–25 秒，一天约 190 次；目录树一天整棵重建约 1600 次，每次 0.5–1.8 秒；fork 的耗时随进程内存涨（52 MB 时 1.3 ms，1.7 GB 时 51 ms，4.2 GB 时 119 ms），抓飞书时每分钟要起 375–557 个 lark-cli；每次远程升级前服务冻住 57 秒。下面按来源分条。

- **仓库同步和后台清理的 git 改成异步**：`refreshRepoSpaces`、`refreshBranchIndexes` / `indexBranch`、`recordCodeActivity`、过期清退的合并检查和后台各处 `worktree remove` 不再在主线程等 git。同一个共享仓库一轮只跑一次 `for-each-ref`（`src/core/git.ts` 的 `repoRefsAsync`），分支文件先查大小、每批最多读 100 个对象。过期清退待核对的分支记在原空间的 settings 里，中途重启接着核对。交互里的丢弃、工作区准备和基线内容读取仍用同步 git。远程命令（`peer-exec.ts` 的 `sh`，含升级）改用 `spawn`，超时、输出上限和截断不变。测试 `test/git-refs.test.ts`、`test/peer-sh.test.ts`。
- **大查询挪进只读子进程**：`scan` 的材料查询和逐行匹配都在检索读进程里做（`src/search/scan-lines.ts`），只带回命中行和上下文，十几 MB 的群聊全文不再传回主线程；回放按时间截断的聊天仍整份带回，由主线程先藏掉截断后的行。预算 60 秒，超时时提示缩小空间、时间段或换更具体的词。`read_source` 等按地址找材料时先按 URI 精确查（走索引），查不到才在子进程里做后缀匹配，方案的 URL 别名同样处理。空间详情的各表计数在子进程里一次算完，删空间先用 `limit 1` 看有没有内容。飞书阅读范围同步（`syncDocPublic`、`syncMemberDocAccess`）的候选查询也挪过去，新增 `sources_doc_token` 部分索引（第 265 版迁移，PostgreSQL 一起加）。测试 `test/stall-queries.test.ts`。
- **技能读盘缓存，定时任务错开整点**：`src/agents/specs.ts` 的 `readSkill` / `listSkills` 按 SKILL.md 和技能目录的 stat 缓存解析结果，两秒内改过的不缓存；omem 自己写技能后调 `forgetSkillCache()`，外面手改的下次读时按 stat 发现。`*/5` 到 `*/30` 的任务和每小时的 repo-sync 原来都在整点一起跑，现在默认从每小时第 1 到第 22 分错开起跑，repo-sync 改到第 5 分；库里还是旧默认值的行自动换成新值，本人改过的不动。设置页认得 `a-59/n`，照旧显示“每 N 分钟”。测试 `test/skill-cache.test.ts`、`test/schedule-stagger.test.ts`。
- **短命令交给常驻的小进程起**：`src/core/spawner.ts` 第一次用时 fork 一个小 Node 进程，之后 lark-cli、`gitAsync` 和 `git cat-file --batch`、ffprobe 和截图压缩的 ffmpeg、沙箱清理的 `du`、文档转换命令都由它起，主线程只发一条 IPC，结果和报错与 `promisify(execFile)` 一致。辅助进程退出或卡住不回 ping 时，在等的命令报错、不重发，下一次调用自动重启；5 分钟内退出 3 次，之后 10 分钟由主进程自己起。实测 RSS 4.2 GB 时起一个进程，主线程阻塞从 109.5 ms 降到 0.19 ms。飞书文档的图片下载全局同时最多 4 个。`omem diag` 的内存一节有 `spawner`。mock `node:child_process` 的测试用 `setSpawnerDirectForTests` 在本进程里跑命令。同步的 `git()`（`spawnSync`）没改。测试 `test/spawner.test.ts`、`test/spawner-wedge.test.ts`。
- **目录树增量维护**：材料变化时不再丢掉整个空间的树，`src/sources/catalog.ts` 的 `catalogSourceChanged` 在缓存的树上删掉旧节点、按顺序插入新节点，结果和 `buildCatalog` 整棵重建一样；知识库文档、被别的文档链接、聊天类型变了、同级排序键和标题都相同时才整棵重建。目录定级只给位置变了的那一条重算，`wiki_nodes` 在进程内缓存。绕过 `upsertSource` 改 meta、uri 或删除材料的地方（飞书文档、purge、合并重复、拉取）现在要显式通知目录树。`/api/diag` 的 `eventLoop.catalog` 记重建、补丁和回退次数，卡顿日志里整棵重建叫“目录树：整棵重建”。测试 `test/catalog-incremental.test.ts`。
- **群聊来新消息只重写尾部切块**：`upsertSource` 对聊天走 `patchChatIndex`（`src/sources/store.ts`），窗口位置和行都没变的切块连同向量、全文索引行原样保留，其余重写，结果与整段重切一致，对不上就退回整段重建。`persistChatMessages` 查材料不再 `select *`，每个材料只读一次文本，追加时不再整段 split，行号先用 `lark_messages` 记的。测试 `test/chat-index.test.ts`。
- **大群按月留作历史档**（2026-12-10 合入）：活群聊材料到 2000 行以上、来了新月份的消息时，原材料的 id、文本、行号、切块都不动，只把地址改成 `lark:<群>@<最新月份>`（同月已有历史档时加 `~2`），新消息记到一份继承空间、归档判断、关注级别、可见性和查看者的新活材料；启动 5 分钟后分批处理现有大群（`src/channels/lark-chat-roll.ts`，进度在 kv `chat_roll_migration`）。目录里跨月整份留下的显示“起始月 至 最新月”。读群聊的几处跟着改：挂着旧材料的事项同时挂上新材料；判断本人回过没有时，活材料晚于查询时刻才开始就连上一份历史档一起读；机器人补历史时每行标出它所在的材料；从地址取群 id 统一走 `src/channels/chat-uri.ts` 的 `chatOfUri`。测试 `test/chat-roll.test.ts`。
- **SQLite 检查点交给后台线程**：`src/core/wal-checkpoint.ts` 起一个 worker 线程，用自己的连接每 5 秒做一次 PASSIVE 检查点（WAL 在用超过 16 MB 时每秒一次，文件超过 64 MB 时每 10 分钟最多一次 TRUNCATE）。主连接改为 `synchronous = NORMAL`，`wal_autocheckpoint = 10000` 只作兜底，`journal_size_limit = 64 MB`。线程退出后自动重启，连续 5 次退出就只靠兜底。超过 200 ms 的写入和提交在卡顿日志里带 WAL 的用量（“WAL 已用 x MB、未写回 y MB（n 秒前），文件 z MB”），`/api/health` 多了 `wal` 字段。2026-12-10 补：WAL 文件在两次重置之间保持大小，忙时一直是 64 MB，所以用量改按检查点返回的 `log` / `checkpointed` 帧数乘帧大小（页大小从 WAL 文件头读，`walFrameBytes`）算，`wal` 多了 `usedMb`、`pendingMb`，没写回的超过 256 MB 也提醒；每秒一次的快档也改看在用的量，不再因为文件停在 64 MB 一直每秒跑。PostgreSQL 不变。SQL 基线的 `pragma` 加一。测试 `test/wal-checkpoint.test.ts`。
- **引用锚补建先让一轮**：`src/sources/cite-backfill.ts` 在第一片之前先让出一次事件循环，启动它的请求先回“running”。

## 2026-12-09：主进程堆采样（`diag.heapSampling`）

- **起因**：主进程的 V8 堆几天里有三次在 6–9 小时里从约 1 GB 涨到 3.5–4 GB，12-08 撞到 4.2 GB 上限崩了一次；其中一次没重启也降了回来，不像永久泄漏，现有指标对不出是哪类活动。整堆快照要停服务一分钟，所以改用采样。
- **做法**：开关打开后，服务启动时经 `node:inspector` 在进程内开 V8 采样堆分析（32 KB 间隔，只算存活对象，不开调试端口），每分钟看一次堆。
- **存什么**：堆超过 2048 MB 后每再涨 512 MB、以及到上限的 85% 时各存一份到 `cache/heap-sampling/abnormal/`，不自动删（每个进程最多 10 份）；每 2 小时一份到 `routine/`，留最近 12 份。文件名带时间、进程号和堆大小，旁边的 `.txt` 按文件和分配位置汇总存活内存和最常见的调用方。
- 代码在 `src/core/heap-sampling.ts`，配置 `diag.heapSampling`（默认关，归在“系统”），测试 `test/heap-sampling.test.ts`。

## 2026-12-09：附件压缩按内存排队，视频最大 4K

- **起因**：自动压缩同时开 8 个 ffmpeg 把一批 8K 短视频转 AV1，每个占 15–22 GB，247 GB 内存用完；机器没有 swap，内核一直回收页缓存，没触发 OOM，卡死约 40 分钟后重启。SVT-AV1 不认 ffmpeg 的 `-threads`，按全部核数开线程和帧缓冲：同一个 8K 文件实测 24 GB、近 1,900 个线程。
- **视频最大 4K**：长边上限是“保持原尺寸”或大于 3840 时，视频也缩到 3840（`VIDEO_MAX_SIDE`）；图片不受影响。
- **限线程**：ffmpeg 支持 `-svtav1-params` 时（5.1 起）加 `lp=min(核数÷并发, 6)`。8K 缩到 4K、lp=6 实测 5.5 GB，1080p 1.2 GB。
- **按内存排队**：每个文件先用 ffprobe 读尺寸，估算峰值（解码每像素约 64 字节、编码每输出像素约 600 字节，另加 512 MB）。可用内存减去预留（总量 15%，1–8 GB）和在跑的还要涨的部分，放得下才开始，否则进度里显示“等内存”；大于 2560×1440 的视频同时只跑一个。没有别的在跑、又等了 10 分钟还不够时，记为失败。
- **看门狗**：有 ffmpeg 在跑时每 2 秒看一次，可用内存低于总量 5%（512 MB–4 GB）就停下占得最多的那个，记为失败（“压缩时可用内存只剩 …”），其他文件继续。
- **中断后接着做**：中断时正在压的文件排到最后、单独压；同一个文件第二次在压时中断，记为失败、不再自动压，避免开机又卡死。计数存在作业的 `interrupted`。
- 代码在 `src/core/media.ts`，测试 `test/media.test.ts`；设置 → 占用 → 压缩附件的说明改了，正在处理的文件会显示“等内存”。

## 2026-12-09：第二次 PostgreSQL 全量后剩下的 26 条

- **第二次全量**：78 失败，减掉同一批文件在 SQLite 上也失败的（本机 Windows 的 EPERM、EFTYPE 等），只在 PostgreSQL 上的剩 26 条（第一次 315 条）。修掉 20 条，4 条单独跑能过，2 条没过（检索统计的 1 秒线、检索读进程）；明细在 `docs/v2/pg-suite-report.md` 第 8 节。
- **compat 与驱动**：`json_each` 改成可内联的 SQL 函数（60 万个元素 4.9 秒到 1.3 秒）；`json(x)` 换成 `omem_compat.json`，保持成员顺序并去空白，完全访问规则清单在 PostgreSQL 上找得到了；`json_compare` 补实数、整数版；explain 后面的递归 CTE 照常改写，驱动对 explain 不套输出约定；`group by` json_each 的值时一起分它的类型；表或列不存在时错误文字带上名字（只从服务端英文报错的固定格式里取）。
- **产品**：Pair 统计的时长先转 numeric 再排序取最大；整理批次和飞书历史补全排序；判断同一个 AI 或规则动作时不看 JSON 键的顺序（`sameJson`）；节点写入授权在代码里比范围，不再拿 JSON 文本在 SQL 里比；探测票据的类型转换不再依赖条件的求值顺序。
- **开着、要定的**：检索读进程在 PostgreSQL 上不是只读会话；研究“改后重跑”时修改队列先把发现标成已改好（两种库都有）；检索统计在 PostgreSQL 上 5.5–7.3 秒（文本存的 JSON 解析太慢，要过得改 jsonb 列或换统计来源）。

## 2026-12-09：只在 PostgreSQL 上失败的测试，按类修了四批

- **翻译层与 compat**（`src/core/sql-dialect/`、`compat.sql`）：条件位置的 `json_extract` 按 SQLite 真值转 boolean（`omem_compat.truth`）；UNION 同一列混着比较和其他值时比较转整数；sum/avg 里的 JSON 文本和类型看不出的列先转数值（`omem_compat.num`）；带位数的 `round` 走 numeric；coalesce 里有数值列时 JSON 分支取数值；`json_compare` 可以和文本比；JSON 路径支持带引号的键。strftime 格式里的字母文本加 to_char 引号：原来 `%dT%H` 的 `TH` 被当成序数后缀，`'%Y-%m-%dT%H:%M:%fZ'` 在 PostgreSQL 上全错，事项到期和临期查询因此失效。
- **驱动值形状**（`src/core/sql-driver/`）：numeric 结果（sum、avg、numeric 字面量、`json_numeric`）按 SQLite 读成整数或浮点，超出安全整数报 `range`；不带 AS 的 `json_extract` 投影、只投影一个 `json_extract` 的标量子查询、逗号连接的 `json_each` 值都按 JSON 类型返回。迭代器开着时同一连接上跑别的语句，先把剩下的行读进内存（每次 1,024 行）再执行，嵌套迭代也行。JSON 写入、构造和聚合输出和 SQLite 一样的紧凑文本（`omem_compat.json_minify`），对象成员顺序仍按 jsonb。约定写在 `docs/v2/postgres-driver.md`“值与错误”。
- **产品代码**：浏览器站点查询的宽松 GROUP BY 换成窗口函数每组取一行；记忆查重、运行故障指纹、近况消息查询不再用 NUL 当哨兵或分隔符；“有人找你”整理上下文时没有消息就不查（`Math.min()` 的 Infinity 绑不到 bigint）；记忆按最近召回排序写明 `nulls last`（PostgreSQL 的 desc 把 NULL 排前面）。翻译层加 `substr-negative`：`substr(x, -n)` 走 `omem_compat.substr`，负起点按 SQLite 从末尾数（前台找群里正在跑的规则就靠它，原来在 PostgreSQL 上永远找不到）。
- **兼容函数随升级更新**：`omem_compat` 不算进结构版本，`--migrate` 先在一个事务里把 `compat.sql` 按 `create or replace` 重放，再跑升级脚本；`--check` 报缺函数时提示 `--migrate`。函数体有变化时，同一个事务里重建所有用到 `omem_compat` 函数的表达式索引（PostgreSQL 不会自己重算，按索引查会漏行）。守卫 `test/pg-json-indexes.test.ts`：基线的每个 JSON 表达式索引配一条产品代码里的代表查询，要求在 PostgreSQL 上按条件用上；外键两边逐条对照。
- **测试写法**（`test/db-backends.ts`）：`sqlitePlan` / `postgresPlan` / `usesIndex` / `queryPlan`（PostgreSQL 上问“这个索引能不能按条件用上”：回滚的事务里删掉同表别的索引、把统计改成真实规模、关掉顺序扫描）；`failWrites` / `dropFailure`（SQLite 建触发器、PostgreSQL 建触发器函数，失败按 `sqlState` 加约束名比对）；测试自己建的目录用 `openHome` / `testHome` / `readyHome` 也分到自己的库（74 个 `boot(临时目录)` 的文件都改了），改写 `config.json` 的用 `writeHomeConfig` 保留 `database` 一节。只测旧版 SQLite 文件迁移和存 NUL 的标 `sqliteOnly`。
- **各批在 PostgreSQL 下的数字**（各自那一类的文件，改前 → 改后失败数）：翻译层 18 个文件 65 → 14、驱动 27 个文件 77 → 23、测试写法 45 个文件 87 → 36；剩下的分属别的类。

## 2026-12-09：现有测试整套能在 PostgreSQL 上跑（夹具和第一次全量归类）

- **夹具**（`test/global-postgres.ts`、`test/postgres-test-db.ts`）：`OMEM_TEST_DATABASE=postgres` 时 vitest 整个运行共用一个临时集群（`scripts/sql-pg-check.ts` 拆出的 `startPostgres`，Windows 上照样有看守进程），模板库按 `--init` 装好；`testApp()` 给每个 home 一个库，同一 home 再打开连同一个库。复制模板在 Windows 上要几秒，所以库放进池子：测试进程用 advisory 锁占住，进程结束后下一个进程经 `omem_test.reset()` 清掉插入过行的表、恢复种子和序列，结构被改过就重新复制。不设变量时一切照旧。
- **测试侧**：拿 SQLite 当对照的用 `sqliteTestApp()`；只测 SQLite 文件功能的（设备间拉取、占用扫描、旧版文件迁移、WAL）标 `sqliteOnly("原因")`。`OMEM_TEST_PG_DEBUG` / `OMEM_TEST_PG_LOG` 留失败 SQL 和服务端日志供排错。
- **第一次全量**（Windows 本机）：SQLite 56 失败；PostgreSQL 369 失败，其中 315 条只在 PostgreSQL 上。归类和分派建议在 `docs/v2/pg-suite-report.md`：测试侧 88 条已处理，其余主要是翻译层的布尔上下文和类型统一、数字取回成文本、NUL 字符、查询计划和触发器注入这类测试写法。

## 2026-12-09：选了 PostgreSQL 时服务真正用它；写契约收尾；真实 PG 测试能在 Windows 上跑

- **服务入口**（`src/core/database.ts`、`app.ts`）：`config.json` 的 `database.backend = "postgres"`（或 `OMEM_DATABASE_BACKEND`）时 `App.open` 打开 PostgreSQL 门面，检索读进程、导入进程、附件引用线程各开自己的连接。驱动没装、连不上、空库、没有版本记录或版本不符时服务不启动、也不退回 SQLite，错误里写原因和要跑的命令。去掉了“PostgreSQL 还在开发，服务不会用它”和启动时的 `setup-sql-driver` 事故。
- **初始化与升级**：`omem setup database --init` 只在空库上装 compat、基线、触发器和全文 DDL，写版本表 `omem_schema_version`；`--migrate` 按 `schema/postgres/migrations/<版本>.sql` 逐版执行，`scripts/upgrade.ts` 选了 PG 时自动跑；脚本由 `node scripts/sql-pg-migration.ts <版本>` 生成。守卫测试：`migrations` 超过 PG 基线版本而缺脚本时失败。现在基线等于 264，不需要脚本。
- **单写者**：`tx` 的 immediate 在 PG 上 BEGIN 后取事务级 advisory 锁，deferred 不取；`lock_timeout` 不配时默认 5 秒，同 SQLite 的 busy_timeout。
- **SQLite 专用的地方**：浏览器站点匹配两种后端都在应用层做；`miss_knowledge_query` 在 PG 上用 compat 里的同名函数；设备间拉取、`omem db`、占用扫描在 PG 上明确拒绝（`SqliteOnlyError`，HTTP 409）。去向表在 `docs/v2/postgres-driver.md`“服务入口”。
- **写契约**（`src/core/sql-driver/metadata.ts`、`sql-dialect`）：显式写了行号后经 `omem_compat.advance_identity` 推进序列；REPLACE 按 SQLite 语义（只有一个冲突键、没有触发器和指向它的外键时保留 DO UPDATE，否则删冲突行再插入），`columns.json` 加 `triggers` 和 `referencedBy`；REPLACE 两个分支都记插入历史；`exec` 脚本里的 INSERT 也更新 `lastInsertRowid`。修了 `credential_run_grants` 的 REPLACE 在行已存在时 changes 为 0（`credential-confirm.ts` 会误判授权没写进去）。
- **Windows 上的临时 PostgreSQL**（`scripts/sql-pg-check.ts` 的 `withPostgres`）：只听 127.0.0.1、随机端口和密码，复制一份模板集群加快启动，脱离进程树的看守进程在测试进程消失后停库删目录。`OMEM_PG_BIN` 要指向 PostgreSQL 真正的 bin 目录（osdk 的垫片 Node 起不了）。`installDriver` 不再对盘符根目录 mkdir。
- **测试**：`db-entry-postgres`、`sql-pg-write-contracts`（新）；本机 Windows 上 61 个相关文件 775 过、30 跳过；`sql-pg-diff-write` 的“段前快照缺少应用同步表”在 Windows 上超时，改动前同样超时。
