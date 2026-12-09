---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-09
---

## 2026-12-09：主线程卡顿修复（同步 git、全文扫描、目录树、fork、检查点）

常驻服务一天记了 4858 条“事件循环卡了”，合计约 7800 秒。profile 里的大头有五类：整点 repo-sync 里的同步 git（110 秒里占 28 秒）；`scan` 全文扫描每次 10–25 秒，一天约 190 次；目录树一天整棵重建约 1600 次，每次 0.5–1.8 秒；fork 的耗时随进程内存涨（52 MB 时 1.3 ms，1.7 GB 时 51 ms，4.2 GB 时 119 ms），抓飞书时每分钟要起 375–557 个 lark-cli；每次远程升级前服务冻住 57 秒。下面按来源分条。

- **仓库同步和后台清理的 git 改成异步**：`refreshRepoSpaces`、`refreshBranchIndexes` / `indexBranch`、`recordCodeActivity`、过期清退的合并检查和后台各处 `worktree remove` 不再在主线程等 git。同一个共享仓库一轮只跑一次 `for-each-ref`（`src/core/git.ts` 的 `repoRefsAsync`），分支文件先查大小、每批最多读 100 个对象。过期清退待核对的分支记在原空间的 settings 里，中途重启接着核对。交互里的丢弃、工作区准备和基线内容读取仍用同步 git。远程命令（`peer-exec.ts` 的 `sh`，含升级）改用 `spawn`，超时、输出上限和截断不变。测试 `test/git-refs.test.ts`、`test/peer-sh.test.ts`。
- **大查询挪进只读子进程**：`scan` 的材料查询和逐行匹配都在检索读进程里做（`src/search/scan-lines.ts`），只带回命中行和上下文，十几 MB 的群聊全文不再传回主线程；回放按时间截断的聊天仍整份带回，由主线程先藏掉截断后的行。预算 60 秒，超时时提示缩小空间、时间段或换更具体的词。`read_source` 等按地址找材料时先按 URI 精确查（走索引），查不到才在子进程里做后缀匹配，方案的 URL 别名同样处理。空间详情的各表计数在子进程里一次算完，删空间先用 `limit 1` 看有没有内容。飞书阅读范围同步（`syncDocPublic`、`syncMemberDocAccess`）的候选查询也挪过去，新增 `sources_doc_token` 部分索引（第 265 版迁移，PostgreSQL 一起加）。测试 `test/stall-queries.test.ts`。
- **技能读盘缓存，定时任务错开整点**：`src/agents/specs.ts` 的 `readSkill` / `listSkills` 按 SKILL.md 和技能目录的 stat 缓存解析结果，两秒内改过的不缓存；omem 自己写技能后调 `forgetSkillCache()`，外面手改的下次读时按 stat 发现。`*/5` 到 `*/30` 的任务和每小时的 repo-sync 原来都在整点一起跑，现在默认从每小时第 1 到第 22 分错开起跑，repo-sync 改到第 5 分；库里还是旧默认值的行自动换成新值，本人改过的不动。设置页认得 `a-59/n`，照旧显示“每 N 分钟”。测试 `test/skill-cache.test.ts`、`test/schedule-stagger.test.ts`。
- **短命令交给常驻的小进程起**：`src/core/spawner.ts` 第一次用时 fork 一个小 Node 进程，之后 lark-cli、`gitAsync` 和 `git cat-file --batch`、ffprobe 和截图压缩的 ffmpeg、沙箱清理的 `du`、文档转换命令都由它起，主线程只发一条 IPC，结果和报错与 `promisify(execFile)` 一致。辅助进程退出或卡住不回 ping 时，在等的命令报错、不重发，下一次调用自动重启；5 分钟内退出 3 次，之后 10 分钟由主进程自己起。实测 RSS 4.2 GB 时起一个进程，主线程阻塞从 109.5 ms 降到 0.19 ms。飞书文档的图片下载全局同时最多 4 个。`omem diag` 的内存一节有 `spawner`。mock `node:child_process` 的测试用 `setSpawnerDirectForTests` 在本进程里跑命令。同步的 `git()`（`spawnSync`）没改。测试 `test/spawner.test.ts`、`test/spawner-wedge.test.ts`。
- **目录树增量维护**：材料变化时不再丢掉整个空间的树，`src/sources/catalog.ts` 的 `catalogSourceChanged` 在缓存的树上删掉旧节点、按顺序插入新节点，结果和 `buildCatalog` 整棵重建一样；知识库文档、被别的文档链接、聊天类型变了、同级排序键和标题都相同时才整棵重建。目录定级只给位置变了的那一条重算，`wiki_nodes` 在进程内缓存。绕过 `upsertSource` 改 meta、uri 或删除材料的地方（飞书文档、purge、合并重复、拉取）现在要显式通知目录树。`/api/diag` 的 `eventLoop.catalog` 记重建、补丁和回退次数，卡顿日志里整棵重建叫“目录树：整棵重建”。测试 `test/catalog-incremental.test.ts`。
- **群聊来新消息只重写尾部切块**：`upsertSource` 对聊天走 `patchChatIndex`（`src/sources/store.ts`），窗口位置和行都没变的切块连同向量、全文索引行原样保留，其余重写，结果与整段重切一致，对不上就退回整段重建。`persistChatMessages` 查材料不再 `select *`，每个材料只读一次文本，追加时不再整段 split，行号先用 `lark_messages` 记的。测试 `test/chat-index.test.ts`。大群按月留作历史档的做法另在分支上，没有合进来。
- **SQLite 检查点交给后台线程**：`src/core/wal-checkpoint.ts` 起一个 worker 线程，用自己的连接每 5 秒做一次 PASSIVE 检查点（WAL 超过 16 MB 时每秒一次，超过 64 MB 时每 10 分钟最多一次 TRUNCATE）。主连接改为 `synchronous = NORMAL`，`wal_autocheckpoint = 10000` 只作兜底，`journal_size_limit = 64 MB`。线程退出后自动重启，连续 5 次退出就只靠兜底。超过 200 ms 的写入和提交在卡顿日志里带 WAL 大小，`/api/health` 多了 `wal` 字段。PostgreSQL 不变。SQL 基线的 `pragma` 加一。测试 `test/wal-checkpoint.test.ts`。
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

## 2026-12-09：跨标签页任务结束时恢复各页的文件选择框

`chrome/src/background/actuator-service.ts` 在实际页面步骤调用前，把标签页记进任务的 `watchedTabs`。任务正常结束、失败或取消时，finally 逐个发送 clear，恢复之前切走页面上的 click / showPicker。重复进入同页只登记一次；已关闭或离开站点名单的页面沿用原注入边界跳过，单页清理失败不影响其余页。

service / replay 定向测试覆盖切页、注入失败、取消、清理失败与名单边界。`chrome/e2e/actuator-upload.e2e.test.ts` 经假服务派任务给真实扩展，在实际 Chromium 页面核对包装恢复和用户点击后的原生文件选择框。检查命令与回执见 `chrome/docs/changes/bridge/validation.md` 的 T17 章节。

## 2026-12-09：沙箱 iframe 不再阻止普通步骤和选择框续传

sandbox 禁用页面脚本时，MAIN world 的 null 回包视为没有选择框，隔离执行器仍能填写和按 locator 上传。无定位上传扫描跳过失败帧，其他文档捕获的选择框继续可用；真正需要 MAIN world 交文件时说明脚本被禁用。

从 `chrome/src/background/actuator-chooser.ts` 及 actuator-page.ts 的上传扫描读起。真实 sandbox 框架回归在 `chrome/e2e/actuator-upload-command.ts`，文件来源与请求闸使用测试替身。

## 2026-12-09：坐标能进入 srcdoc 和无 src 的 iframe

空白及 srcdoc 文档按浏览器枚举的父框架链继承站点名单，页面执行仍核对自身实际地址。坐标回包的地址为空或不可解析时，只进入当前父框架下唯一的空白 / srcdoc 文档；多个候选时说明改用元素定位。

从 `chrome/src/background/actuator-page.ts` 的 frameScope / resolvePoint 和 `chrome/src/inject/dom-actuator.ts` 的地址检查读起。名单外父框架的空白后代不注入。

## 2026-12-09：iframe 重定向后仍能按坐标操作

坐标命中同源 iframe 时，页面侧读取实际文档地址；跨域读取被拒时回退 src。后台按父框架和地址核对文档，零匹配说明文档已变化，多个匹配说明歧义。

从 `chrome/src/inject/actuator-actions.ts` 的 pointTarget 和 `chrome/src/background/actuator-page.ts` 的 resolvePoint 读起。验收包含同源内部路由变化后点击框架按钮。

## 2026-12-09：坏 iframe 不再阻止整页浏览器操作

框架加载失败、被拒绝嵌入或注入前被移除时，执行器跳过该子框架，其他框架继续定位、读取和截图。回包 message 保留遮盖后的框架地址与失败原因；主框架注入失败仍中止整页。

从 `chrome/src/background/actuator-page.ts` 的 frameDocuments 读起；单测在 actuator-page.test.ts，真实扩展回归在 `chrome/e2e/actuator-reach-command.ts` 的拒绝嵌入页面。

## 2026-12-09：合并执行器那一批（找元素会等、Shadow DOM 和 iframe、新动作、上传的页面一侧），接上文件来源和 CDP 可信输入

- **执行器**（ljy1 交办 `feat/bridge-act-reach`，合并提交在 main）：定位缺失或禁用时在单步时限内重找；定位、读取、登录检测进 open / closed shadow root，`>>>` 写法；名单内框架都注入（`webNavigation.getAllFrames`，新权限 `webNavigation`），候选带 `frame`；新动作 hover、double_click、right_click、scroll、`point` 坐标、drag（pointer / html5）、upload（输入框、拖放区、任务内文件选择框 `inject/file-chooser.ts`）；截图带 `viewport`。从 `chrome/src/background/actuator-page.ts`、`inject/dom-actuator.ts`、`inject/actuator-actions.ts` 读起，验收在 `chrome/docs/changes/bridge/validation.md`。
- **合并时我做的**：`background.ts` 把 `upload-source.ts` 作为 `UploadFileSource` 传入；上传合计上限统一为 20 MB（`src/remote/browser-files.ts`，和执行器交进页面的上限一致）；`browser_replay` 的上传步骤同样换成一次性地址；可信输入接线（step 命令带 `aim`、`TrustedDispatch`、`performAim`、`Page.setInterceptFileChooserDialog` 和 `Page.fileChooserOpened`）；被挡的跳转在新的框架枚举下报“主框架注入失败（框架加载失败）”时同样重试转成站点提问。
- **测试**：e2e `bridge.e2e.test.ts` 加了上传全链路（票据 → 带令牌取 → 放进文件输入框，第二次取失败）和 CDP 下点击、填写 isTrusted 为真；执行器那一批自己的 `actuator-reach`、`actuator-upload` e2e 照过。

## 2026-12-09：CDP 开着时助手也能操作浏览器，写请求多一道网络层的闸

- **起因**：本人问“为什么 CDP 开启时不允许操作”。原来是保守做法：写请求判定只在页面钩子上验过，CDP 开着就整个拒绝任务。
- **现在**：任务照常执行；页面钩子照旧判定（hook-state 带 `cdp: true`）；任务标签页由 `chrome/src/background.ts` 的 `taskTabs` 连调试器、`Fetch.enable` 请求阶段，`handleFetchPaused` 在 Mock 之前调 `bridge-gate.ts` 的 `networkAllows`：钩子批准过的同一笔放一次，钩子挂不住的写（beacon、同步 XHR、Worker）在这里判定，名单外的拦下记进 `blocked`，被拒的 `Fetch.failRequest`。钩子在 `cdp` 时不再拒 beacon 和同步 XHR。
- **停下的情况**：任务中途开关 CDP（“CDP 开关变了”，`bridge-client.ts`）；调试连接被断开（`networkLost`）。任务结束按 Mock、模拟器的需要恢复 Fetch 或断开（`configureMockDebugger`、`maybeDetachDebugger` 认 `taskTabs`）。
- **没做**：用 CDP 发可信的鼠标、键盘输入（等执行器的新动作合并后接）。
- **测试**：`bridge-gate.test.ts`（网络层的四种情况）、`bridge-client.test.ts` / `bridge-service.test.ts` 改成新语义；e2e `bridge.e2e.test.ts`（CDP 下点击写请求只判定一次、beacon 在网络层判定后发出；换令牌同时开 CDP 后任务照常执行），Mock、模拟器、bridge 其余 e2e 照过。

## 2026-12-09：助手操作浏览器时页面发起的上传不再被拒；上传文件从 omem 到扩展的通道

- **起因**：本人问“触发了上传文件会怎样”。原来任务里带文件的表单、用过 XHR upload 的请求在发送前就被拒（“需要 CDP 增强”），fetch 的 FormData 虽然能发但判定看不到传了什么。
- **页面钩子**（`chrome/src/shared/upload-summary.ts`、`inject/hook-gate.ts` 的 `gateBody`、`inject/gate-form.ts`、`inject/gate-bridge.ts`、`inject/hook-xhr.ts`）：带文件的 FormData、Blob、二进制交给判定时只给摘要（字段照写，文件写名字、字节、类型），标 `bodyTruncated`；带文件的原生表单等审批后原生提交；XHR upload 照常代发并补发 upload 进度事件。
- **文件通道**（`src/remote/browser-files.ts`、`browser-bridge-http.ts` 的 `GET /api/browser/bridge/files/:token`、`browser-tools.ts`、扩展 `background/upload-source.ts`）：`browser_act` 里上传步骤的 `files[].ref` 按 `runSendFile` 解析（本轮运行看得到的文件），换成绑定浏览器、10 分钟、取一次作废的地址；单个和一次合计都最多 20 MB。扩展启动处把 `upload-source.ts` 作为执行器的 `UploadFileSource` 传入（合并执行器那一批时接上）。
- **测试**：`test/browser-files.test.ts`、扩展 `upload-summary.test.ts`、`upload-source.test.ts`、e2e `bridge-xhr.e2e.test.ts` 的 upload（三种发法都到服务端、判定只见摘要）。

## 2026-12-09：助手操作浏览器时，名单外的站点先问本人，第三方请求不再停任务

- **起因**：本人反馈点一下按钮、页面去别的域名加载个脚本，任务就停了；名单外的站点直接失败，不给加名单的机会。查下来是三处：DNR 对名单外主机的所有资源类型都 BLOCK，`onErrorOccurred` 见到被挡就设 `lease.error`；页面钩子把名单外的读请求也送去判定，判定一拒就停；beacon 被当成“需要 CDP”停任务。
- **网络闸**（`chrome/src/background/bridge-network-guard.ts`）：只挡名单外的 `main_frame` 和写方法；名单外的 GET / HEAD 子资源放行。启动保护不变。
- **请求闸**（`bridge-gate.ts`、`inject/hook-gate.ts`、`inject/gate-bridge.ts`）：钩子只把写方法送判定；名单外的写由判定拒掉（`OffListWrite`，回复带 `quiet`，钩子不报回失败），和 beacon、被 DNR 挡下的名单外写一起记进结果的 `blocked`（`gate.blocked(taskId)`，最多 50 条，地址遮盖），不停任务；名单内被挡（启动保护）照旧停。
- **名单外站点**（`actuator-service.ts` 的 `allow` / `waitSite`、`task-sites.ts`、`bridge-client.ts` 的 `answerSite` 和 `grewOnly`、`bridge-service.ts` 的 `omem-bridge:site`）：任务进 `phase: "site"` 等本人回答；once 记任务级临时名单，always 写进 `omem.assistant.sites`，deny 以 `reason: "site"` 失败；名单只增不减时重新登记但不停任务；放行后 `sitesChanged` 重装 DNR、重开被挡的跳转；等待时间加回单步时限。
- **界面**：侧边栏「操作」页的暖色卡（`ActPanel.vue` 的 `act-site`）、横幅和导航计数（`shared/bridge-view.ts`）、页面顶部胶囊的 site 状态和「去侧边栏」（`inject/agent-capsule-view.ts`）。
- **说明**：`skills/omem/references/browser.md` 写了 `site` 和 `blocked`；文档站 `site/features/chrome.md` 第 7 节补充说明。

## 2026-12-09：登记浏览器 iframe 权限与执行器验证结果

扩展新增的 webNavigation 权限只用于 getAllFrames 枚举框架，再按站点名单过滤，不监听导航事件。用途已写进设计文档的 iframe 段，验证文档以实际登记替换权限待办。

扩展类型、109 文件 859 项单测及构建通过，根类型与 9 文件 204 项定向回归通过。浏览器首轮五文件 20 项通过、1 项失败：HTTP 用例的主、子文档共用 #allow 导致歧义。主触发按钮改用独立 id 后，该文件 4 项复验通过；其余四文件的 17 项通过回执沿用首轮。

从 `chrome/docs/changes/bridge/design.md` 的「步骤执行与读取」和 `validation.md` 的新执行器回执读起。上传用例使用假 UploadFileSource 与真实页面 FileReader，覆盖文件到达页面；主干已提供真实文件来源与上传发送；执行器启动处的文件来源依赖、完整链路验收与 fileChooser 任务卡呈现仍待接通。HTTP 夹具从 `chrome/e2e/bridge-http-command.ts` 读起。

## 2026-12-09：浏览器工具说明补齐等待、文件选择框续传与框架候选

`skills/omem/references/browser.md` 的动作表后补齐三条使用约定：

- **等待定位**：missing / disabled 在默认 15 秒或 timeoutMs 指定时限内每约 200 毫秒重找，歧义立即交候选。
- **文件选择框**：fileChooser 返回后用无 locator / point 的 upload 向本任务最近的选择框交 files。
- **框架候选**：子框架候选的 frame 为遮盖后的地址，主框架省略。

从该说明页的动作表读起。行为实现分别在 `chrome/src/background/actuator-service.ts` 的 runSteps 和 `chrome/src/background/actuator-page.ts`，状态与验收对应条目已同步。

## 2026-12-09：浏览器步骤 JSON Schema 同步新动作和字段

发布的 `skills/omem/references/browser-steps.schema.json` 从现有 Zod 定义重新生成，补齐 hover、double_click、right_click、scroll、drag、upload，以及 point、to、mode、files。步骤字段与扩展协议一致；定位互斥、拖拽终点和上传文件的约束继续由现有校验入口检查。

从 `src/remote/browser-steps.ts` 读起。`test/browser-replay-steps.test.ts` 保留生成结果的一致性检查；新动作与非法参数用例在 `test/browser-act-steps.test.ts`，工具入口用例在 `test/browser-bridge-tools.test.ts`。

## 2026-12-09：浏览器执行器等待元素、进入 Shadow DOM 与 iframe，增加指针动作和页面收文件

新执行器让晚渲染或暂时 disabled 的控件在单步时限内等待，支持名单内的 Shadow DOM 与同源、跨域 iframe，并增加悬停、滚动、双击、右键、坐标、同框架拖拽和页面接收文件。行为约定、验收清单与定向检查回执已同步，实测文件和接入边界见扩展 `validation.md`。

- **定位与读取**：missing / disabled 每 150–250 毫秒经原 invoke 入口重找，歧义立即交候选。Shadow CSS 路径用 `>>>`，closed root 依赖 Chrome 的访问能力；定位、登录检测、extract、正文和截图遮盖一起遍历。名单内子框架汇总候选并核对目标 documentId，候选带遮盖后的 frame；子正文加 `[iframe 〈origin〉]`，按整体分页。
- **指针与坐标**：click 派完整指针、鼠标与点击事件并保留默认行为；hover、double_click、right_click、scroll 使用同一执行入口。point 与 locator 二选一，按视口 CSS 像素命中，进入 iframe 时换算坐标；截图附 viewport。drag 支持 auto / pointer / html5 和 to，跨框架终点明确拒绝，事件仍为合成事件。
- **页面收文件**：upload 用 `UploadFileSource=(task:BrowserTask,step:ActuatorStep)=>Promise<{name:string;type:string;bytes:ArrayBuffer}[]>` 取得文件，未接入时报“上传还没接通”。文件可交给 input 或拖放区；fileChooser 提示后续 upload，可续传到未挂进 DOM 的 input。验收以假来源和真实页面 FileReader 核对文件名、大小及字节；主干已提供真实文件来源与 FormData / XHR upload 的请求发送，执行器启动处的文件来源依赖与完整链路验收仍待接通。
- **边界与验收**：名单外框架不注入，受阻定位报告主机；CDP 开启时任务照常执行，写请求多一道网络层的闸，见上面的 CDP 条目。设计从 `chrome/docs/changes/bridge/design.md` 的「步骤执行与读取」读起；检查和用例见同目录 `validation.md`、`docs/v2/acceptance.md`，状态见 `docs/v2/status.md` 的新执行器条目。

## 2026-12-09：扩展的「盯住」改叫「观察」

- **起因**：本人觉得“盯住”这个说法别扭。
- **改了什么**：扩展里这个功能的叫法全部换成「观察」：侧边栏的页名、「选择」工具条上的「观察这里」、就地表单、页面上的标记、popup、管理页、后台报错；omem 这边新建的规则名和说明（`src/browser/watches.ts`，`观察：〈标签〉`）、规则字段说明、文档站、设计和验收文档。代码标识符、消息前缀 `omem-watch:`、storage 键不变。
- **没改的**：已经建好的规则名还是“盯住：…”（存在库里，不迁移）；历史变更记录不改；飞书持续跟进里的“盯群”“盯着”和 Pair 的 `/pair 盯着` 是别的功能，不动。

## 2026-12-09：值班持续跟进影子档也告诉本人要定的事；有人找你等它、让它；审批卡兼借账号卡；会后只交列出的事项

- **起因**：一个值班工单群里有人 @ 本人，“值班工单”持续跟进认领了这条消息、首轮快速通道判成“要本人定”，但它在影子档，`deliverFirst` 影子档对所有结论都不发；“有人找你”不看持续跟进（`ruleClaim` 排除 situation），于是由它补发了一张私聊卡。
- **影子档**（`src/rules/first-look.ts`）：结论是 `owner` 的照常走 `resolveDest`（只给本人：群里只有本人看得到的卡片或私聊），不记影子；`answered` / `escalate` 仍只记影子、不发。
- **有人找你**（`src/mentions/mentions.ts`）：`toldOwner` 看处理记录，关注或持续跟进的“帮你回复”已经 `replied` / `drafted` 的消息不再分诊（规则只是认领的 `taken` 不算，规则失败后交回照常处理）；`followLooking` 发现持续跟进认领了这条、首轮还在跑时，等待类型 `follow`，最多 5 分钟。
- **审批卡兼借账号卡**（`command-gate.ts`、`credential-execution.ts ownerLendLine`、`credential-outcome.ts noteOwnerLent / takeOwnerLent`）：成员的写命令自己的登录被拒过、又要本人审批时，这张审批卡开头写“批准就用你的…执行这一次”，选项只有“只这一次”；本人批了，按运行和参数摘要记在内存里（30 分钟、一次），`ownerWriteExecution` 不再发借账号卡。第一次执行前不知道会被拒，那一张审批卡照旧。
- **会后整理**（`meeting-outcomes.ts`）：`meeting_outcomes` 只收任务里列出的事项（已确认关联的，或候选里的），别的直接报错、不问本人。
- **测试**：`situation-marks`、`lark-mentions`（已告诉本人的让开、持续跟进在看时等）、`credential-execution`（审批卡写明借出、批了不再另问）、`meeting-outcomes`（没列出的不交）。

## 2026-12-09：长任务跟进不再被后端会话清理叫醒空转

- **现象**：研究的编码早已停下（一个等本人发版，一个用完预算），跟进仍每 40–80 分钟醒一轮，每轮两三分钟、什么也不做，两天里两个跟进共醒了一百多轮。
- **原因**：定时检查（`checkSupervisorTimer`）在工作停下时，用 `supervisorFacts` 的 `lastProgress` 判断有没有新进展，它取的是每个运行最后一条运行事件的时间。后端会话清理（`session-cleanup.ts`、`acp.ts`）会在早已结束的运行上补写“已清理后端会话…”“后端子会话清理失败，稍后重试…”，清理一直失败时每次重试都写，于是每次检查都像有新进展。
- **改法**：结束了的运行只算到它结束的时间（`runs.finished_at`），还在跑或排队的仍看最后一条事件。
- **测试**：`supervisor.test.ts`“工作早已结束时，后端会话清理写到旧运行上的状态行不算进展”。

## 2026-12-09：几张不好用的卡片：本人要做的一步不再单发、编码停下能重试、有人找你发回原群、借账号只一张卡

- **事项跟进里“等本人做”的一步**（`src/flows/takeover.ts` `ownerStep`）：原意是不单独发卡、只进待处理和早上的“今天”，但建 ask 时用的 `afterReply`，跟进那一轮结束后 `settleAsks` 的兜底计时器照样把它推成一张卡（只有动作、做到什么算完和裸 `src:` 引用，按钮“已处理 / 不用处理”）。改成 `context.noCard`：`createAsk` 不显示，`showSuggestions` 跳过，`today.ts` 的 `ownStepsPart` 认它。正文加“起因”（那条变化的 summary）和“出处：[原文1](src:…)”。`roles/item-follow.md`：等本人在已经发出的审批卡上点一下的、材料里本人已经批过的，不交 `owner` 步骤。
- **编码出错停下**（`src/agents/code-stops.ts`，`cause = other`）：通知挂一个 `notificationOnly` 的 ask（`code-stop-retry`），按钮“重试 / 先不管”，链接“看运行记录”。点重试走 `retryRun`（和运行页同一个），只有交办的人或本人能点，这一轮还没完全停下时提示稍等；结果写回卡片。
- **有人找你**：本人用消息快捷操作把那几条消息交给助手时（`lark-message-action.ts` `handOver`），记 `markAddressed` 和一条 `direct / taken` 的处理记录，之后的分诊把它当已接手。新设置 `mentions.to`（默认 `ephemeral`）：群里的提醒用只有本人看得到的卡片发回那个群（`lark-bot.ts` `mentionInGroup`，带按钮的用 `postEphemeralAsk`）；本人或主机器人不在群里、飞书拒绝时改发私聊；附了回复草稿的提醒仍走私聊。设置在 设置 → 代你回复 → 有人找你。
- **会议机器人没能入会**：入会规则多一个 `notifyJoinFail`（不写时为开），规则页“机器人没能入会时通知我”；关掉后失败和之后的“已入会”都不发通知。
- **成员借本人账号执行写操作**：`askedBy` 的提问先交给渠道发卡，发出了就不再另发一条“X 的助手请你回答”（原来同一个提问在飞书里是两条消息）；借账号卡有自己的标题“用你的…替…执行一条写操作？”，去掉“回答会交给 ta”那行。
- **会后“记到这件事”**：卡片写明两个按钮各做什么（挂纪要、记决定和待办进时间线、以后不再问；不建子事项、不派活），第一个按钮改叫“有关，记进去”。
- **测试**：`item-takeover`、`code-stops`、`notification-card`（群里只本人可见、被拒改私聊、设成私聊）、`lark-message-action`、`meeting-outcomes`。

## 2026-12-09：成员个人空间里的后台任务先用那个成员自己的 AI 账号

- **起因**：沉淀、写作、复核这类任务记在发起它的空间里，常在成员的个人空间；运行都是本人的，全用本人的账号和豆包授权。
- **现在**：`src/agents/space-payer.ts`。本人的、`isInteractiveKind` 以外的运行，空间是某个在用成员的个人空间，且 `readableSpaces`（和 `prepareRun` 同一算法）全在他能看的空间里：候选先换成他自己的登录（`memberAccountPlan(..., "own")`）和他的豆包授权，再接本人的。本人的只在两种情况下留下：这次运行指定了 AI（`execution`、调用方给的后端或模型、角色的 `roles` / `roleModels` / `roleGroups`），或本人这个后端各额度窗口里最高的用到 `agents.members.spaceWork.ownerBelow`（默认 70）以下；读不到额度的去掉；没有按人登录的后端（API key、豆包 OpenAPI）留下。一个都不剩时运行失败并写明原因。豆包按 profile 上选中的人取令牌（`dispatch.ts`），`runAccount` 给豆包也记下是谁的。设置 → 成员 → 成员空间里的后台任务（`agents.members.spaceWork.own` / `ownerBelow`）。成员 AI 顺序的专用接口 `PUT /api/agent-accounts/members` 没带 `spaceWork` 时保留原值。
- **没做的**：运行身份、工具范围和权限不变（仍是本人的）；成员自己的运行、例行推进照旧走 `member-run-ai.ts`。
- **测试**：`test/space-payer.test.ts`（登录和额度是模拟的）。

## 2026-12-09：豆包 OpenAPI 重启后接回的一轮不再干等到总时限

- **起因**：重启后按保存的回复 ID 轮询，回复一直不变成完成（12-08 有三个写作在核对的 AI 交了结论后卡住），轮询不看会话状态，只能等满每轮 2 小时。
- **现在**：轮询时把回复内容和这次运行的事件（云端调 omem 工具会记事件）当进展。`idleTimeoutMs`（至少 2 分钟）没进展就查会话：已停则按已有内容结束；没内容时报错，按空闲失败处理，可换后端。还在跑且两倍时长没进展时，打断它并按已有内容结束；交结论的工具调用已经记下的，核对照常往下走。读取失败的状态事件带上原因。
- **测试**：`test/doubao.test.ts` 的两条“resumed reply …”。

## 2026-12-09：豆包等后端的模型 ID 显示成名字，旧记录补上名字

- **起因**：豆包 OpenAPI 只认数字模型 ID，运行记录、“使用 AI：”“已连接”里只有 `9249040386` 这样的数字；探测结果里本来有名字。
- **现在**：探测到的 ID→名字记在 `ai-keys.ts`（`rememberModelNames`），`modelDisplayName` 先查 key 的列表、再查这里；启动时读全部探测缓存。新运行在 `runs.ai` 里多记 `modelName`；旧运行在启动一分钟后、以及探测到新名字时补写（`nameRunModels`，按 ID 不分后端，只改 `ai`，时间字段不动，`pull-data` 按时间取，配对设备的备份不会重拉这些行）。补过的 ID 和名字记在 kv `run-model-names`。豆包档案没指定模型时仍显示“默认模型”。
- **测试**：`test/run-model-names.test.ts`。

## 2026-12-09：Wiki 页面右栏不再裁掉长文字

- **起因**：右栏是没定列宽的 grid，一条很长的材料地址（不换行）把列撑到 500 多像素，右栏只有 240 像素又 `overflow-x: hidden`，于是目录标题、未决问题和地址本身超出的部分都看不到。
- **现在**：`Wiki.vue` 的 `.rail` 定 `grid-template-columns: minmax(0, 1fr)`，地址显示省略号（悬停看全文），目录和未决问题换行。

## 2026-12-09：后端配置改过之后，旧会话照样清理

- **起因**：会话清理按创建时配置的指纹找后端，指纹包括启动参数和全部环境变量。本人给 traex 档案加了一个 `-c` 参数之后，之前留下的几百个待清理会话都对不上，每个重试 12 次后放弃；成员用本人 API key 跑 Codex 时会话放在他自己的目录（`CODEX_HOME` 指向 `agents/keyed-users/<成员>/…`），每个成员一个指纹，清理时按本人的配置找不到，这些会话也从来清不掉。运行里因此一直出现“后端会话清理失败：创建时使用的后端配置已变更或移除”。
- **现在**：清理时先按会话主人套上成员自己的目录（`withKeyedUser`）；指纹还对不上时，用同一个后端（同 ID、同连接方式）现在的配置清理，只要启动的还是同一个程序；清理记录新加 `command` 列记下这个程序，换了程序仍按原来的规矩不动（`session-cleanup.ts` 的 `recordedProfile`）。会话 ID 不重复，存放位置真变了也只会得到“没有这个会话”。迁移把因为这个原因放弃的记录放回队列。
- **测试**：`test/session-cleanup.test.ts` 的“still cleans a session after the same program's other settings changed”。

## 2026-12-09：API key 限额排队：大请求不再一次就放弃，后台多等、给回答让路

- **起因**：常驻服务器上方舟两个接入点配了 TPM 100K，Codex 每一步都带着整段上下文（80–106K）。估算超过 100K 的请求，omem 不排队直接发，上游拒一次就判定“等多久都发不出去”，12-08 有 15 个运行这样失败；但同一接入点几秒前刚放过 103K、104K、106K 三个请求，方舟的限流不是单个请求超过就拒。
- **现在**：超过 TPM 的请求按整分钟算，等窗口空了再发，被拒和别的请求一样等一分钟重试（`ai-rate-limit.ts`、`ai-request.ts`）。后台请求（没人在等回答）排队加重试最多 `limits.backgroundWaitMinutes` 分钟，默认 30，API key 页可改，每分钟往运行里写一条“还在排队或重试”；对话仍是 90 秒。后台请求被上游拒绝只暂停后台，有人在等的回答照样先试（`MinuteQueue.defer` 按优先级）。
- **没改的**：omem 的窗口仍按返回的 `total_tokens` 计数，缓存命中的输入也算进去；方舟的 TPM 是否计缓存没有查到说明，没动。Codex 的上下文窗口也没按 TPM 压小。
- **测试**：`test/ai-rate-limit.test.ts`、`test/ai-relay.test.ts`。

## 2026-12-09：借本人登录的成员运行里，Codex 系后端能在只读工作目录里建挂载点

- **起因**：成员的整理和提问借本人的 TraeX 登录时走本人的沙箱，HOME 有身份层；12-02 给只读工作目录挂的一次性可写层只在 HOME 没有身份层时才挂，可工作目录在身份层上仍是只读绑定。traex / codex 每条命令前要在工作目录建 `.git`、`.codex` 挂载点，于是连读文件都报 `bwrap: Can't mkdir …/library/personal-<成员>/.git: Read-only file system`（常驻服务器上 12-02 到 12-08 反复出现）。
- **现在**：只读工作目录有没有 HOME 身份层都挂这一层（`own-run.ts`、`sandbox.ts` 的 `workLayer`），写进去的东西不落盘。
- **测试**：`test/sandbox-home.test.ts` 的“HOME 有身份层时……”（只在 Linux 上跑）。

## 2026-12-08：实时推送不再为慢连接一直积压

网页不再读取事件时，`/api/events` 会在单条连接即将超过 256 KiB 缓冲，或连续 20 秒未排空时断开该订阅。其他页面照常接收，断开的页面重连后重新取数。服务日志记断开原因和待发送字节数。

## 2026-12-08：受管命令的登录令牌不进录像

命令插件可用 `acceptsCommandLoginEnv` 检查宿主是否支持某个登录变量名。带独立 `JWT` 字段的变量可登记为命令凭据，不从宿主继承到成员沙箱，也不进入受管 Agent 的环境。

命令参数、输出或输出文件含 JWT 时，录像只留调用记录，不参与重放；运行里的工具和状态事件也遮住 JWT 和截短的预览。命令本身收到的原始输出不变。

## 2026-12-08：网页版 VS Code 的 serve-web 活过 omem 的重启

- **起因**：每次部署（`peer call <设备> update`）omem 退出时一起结束 serve-web（退出钩子、fastify `onClose`，PM2 重启时也会结束整棵进程树），下次用到 `/ide` 时起一个新的，connection token 重新随机。开着的窗口重连时服务端回 `Unauthorized client refused: auth mismatch`（token 一样也会回 `Unknown reconnection token`），VS Code 当成永久失败，弹“无法重新连接。请重新加载窗口。”。经中间设备实测两次部署都是这样；没有部署时同一条连接撑了 33 分钟。
- **现在**：`src/server/ide-process.ts` 经启动器 `ide-launch.ts`（马上退出，和 Agent 宿主同一个做法）启动 serve-web，它不在 omem 的进程树里；进程号、端口、token、提交、CLI 和环境摘要记在 `ide/serve-web.json`（0600）。omem 启动后第一次用到 `/ide` 时，进程还在、命令行是那个端口上的 serve-web、端口能连上、提交 / CLI / 环境都没变就接着用，否则结束它再起新的。omem 关闭只放手（`detachIdeWeb`），`omem service stop` 才结束它（`stopIdeProcess`）。`ide` 远程命令的报告里 `running.pidFile` 换成 `running.recorded`（不含 token）。
- **没改的**：部署时 `update` 仍在主线程里同步构建，这一分钟里 omem 什么都不转发，窗口会先显示“正在尝试重新连接”，omem 回来后接上。
- **测试**：`test/ide-web.test.ts` 的 “serve-web across omem restarts”：重启后同一进程、端口和 token，不是 omem 的子进程，记录文件 0600；进程没了重起；换 CLI、换服务端版本重起并结束旧的；service stop 结束它；记录的进程号被别的程序占用时不动它。

## 2026-12-08：没进沙箱的成员运行不给浏览器和桌面

- **起因**：成员运行没进沙箱时，Agent 以 omem 服务的系统身份运行，`browser.mjs` 或 `aad mcp` 可以指向任何人的资料目录；`browser.mjs` 在没有 `OMEM_BROWSER_PROFILES` 时还会退回本人的资料目录。原来这类运行带 `OMEM_BROWSER_PROXY` 经本机地址守卫开浏览器，守卫只管网络。
- **做法**：`runner.ts` 在算出沙箱之后才给资料目录，`unisolatedMember`（不是本人、没有本人沙箱也没有成员账号）不设 `OMEM_BROWSER_PROFILES`、设 `OMEM_DESKTOP_TOOLS=off`，提示词写明请本人来做；运行不再带 `OMEM_BROWSER_PROXY`（`browser-guard.ts` 的 `guardUrlNow` 删了，守卫只给远程页的浏览器用）。`browser.mjs` 遇到 `OMEM_DESKTOP_TOOLS=off` 直接拒绝。`agent-browser.ts` 登记成员的浏览器时必须来自执行器（有 viewer）。
- **没挡住的**：没进沙箱的 Agent 自己读文件仍不受限；要彻底挡住得让成员的运行都进沙箱（`agents.accountIsolation: require` 或打开本人沙箱）。

## 2026-12-08：经中间设备转发的上传不再报“不是 multipart”

- **起因**：本机连不到的设备经另一台设备转发（`via`）时，中间设备的 `/api/peers/:id/*` 把所有请求体按 JSON 重编码、固定成 `application/json`，所以 `omem peer open` 打开这类设备的网页后，上传附件、上传材料都报 “the request is not multipart”。
- **现在**：这条路由放进单独的作用域，去掉 multipart 的默认解析，其余类型按原始字节读完（上限是附件的 50MB 加 1MB 表单余量，超了 413），连同原来的 `content-type`（含 boundary）交给 `peerFetch`。JSON 和 `text/plain` 仍解析后按 JSON 发、没有请求体的 POST 仍发 `{}`，和原来一样。中间设备要更新到这一版才生效。
- **测试**：`test/peers.test.ts` 的 “uploads through a middle node”：两跳和经 `omem peer open` 三跳上传附件，文件逐字节不变；JSON 请求照旧。

## 2026-12-08：成员运行里的浏览器照常打开公司内网站点

- **策略**：`egress-policy.ts` 的 `judge` 原来只给本人的执行器开远端内网的默认出网策略，成员的执行器一律按“内网地址需要显式放行”拒绝，成员用自己的浏览器资料打开公司站点也被拦（浏览器只显示 `ERR_TUNNEL_CONNECTION_FAILED`）。桌面执行器只挂这一轮那个人自己的资料目录（`runBrowserProfilesRoot`），成员本来就碰不到别人的资料和登录，所以现在执行器来源的远端内网对本人和成员一样按默认策略。运行 omem 的这台机器上的地址、链路本地地址和 Agent 直连的内网仍要显式放行。
- **说法**：`browserRefusalText` 去掉了“omem 不让成员运行里的浏览器访问内网站点”那一句；本机地址的拒绝改成“浏览器不能访问运行 omem 的这台机器上的地址，没有设置能放开”。`report_command_trouble` 对没被拒绝过的远端内网主机答“这一轮的代理没有拒绝过”。

## 2026-12-08：Agent 说登录过期时先让插件查一次；后端在两轮之间自己跑的命令不叫人登录

- **先查再标过期**：`credential-report.ts` 在插件的 `outcome` 没意见、Agent 报告没登录或登录过期时，先跑插件的 `check`。起因：一个工具自己缓存的令牌失效，Agent 报成账号登录过期，omem 把本人有效的登录标成过期、发了“登录过期了”的卡片。检查说有效时不标、不发、不记进学到的失败。
- **两轮之间的命令**：TraeX 启动时会自己跑 `git ls-remote` 看插件源，走到命令入口后被当成这一轮的命令，失败了就叫人登录。现在 ACP 会话给令牌标 `commandTurns`，没有 `commandTurn` 时的登记命令被拒、结果不判。

## 2026-12-08：模型没有的思考强度换成最近的一档；卡片选项开始的一轮在话题里说进展

- **思考强度**：`probe.ts` 的 `fitEffort` 把模型没有的强度换成高一档里最近的。起因：团队接入点的 deepseek flash 只有 none / low / high / max，组里配的是 medium，运行按后端默认强度跑，真正处理任务的轮次显示 medium。启动时和列候选时都换，严格强度不换。
- **话题里的进展卡**：从卡片选项开始的一轮没有触发它的飞书消息，`postToThread` 原来把“处理中”的进展卡发到群的顶层，答完也不更新；现在用会话记下的最后一条消息回复到话题里。

## 2026-12-08：豆包云端只探测一次；本人可以请成员授权豆包

- **不再定时重探**：去掉了 `main.ts` 每小时的 `reprobeCloudDue`。探测时存下的身份是两小时的样本，原来按它的到期时间重探，等于每一两个小时开一次豆包云端会话，没跑成还“下一小时再试”。现在探测只在本人或成员点“探测”时跑；`cloudFailure` 也不再因为样本过期就把 L2 直接降到 L1，只按连续三轮失败降一级，通知里写明去哪里重新探测。
- **请成员授权**：`src/agents/doubao-members.ts` 列出成员的豆包授权情况，`askDoubaoMembers` 给没授权、一周内没问过的成员发一条机器人通知（链接是 omem 的飞书登录，没在网页上登录过的人也能用）（授权链接和账号页探测的说明），写审计。接口 `GET /api/cloud-tools/members`、`POST /api/cloud-tools/members/ask`，网页在 设置 → 安全 → 云端后端调工具。

## 2026-12-08：按有没有人在等分对话槽和后台槽

起因：常驻服务器上本人发的消息常排在唤醒、持续跟进这些后台轮次后面，它们都是 `ask`，原来按类型全算对话槽。

- **怎么算有人在等**：`runs.ts` 的 `isAnswer` / `answerSql`：`front`、`tab-plan` 总算；`ask`、`agent`、`first-look` 看 `input.answer`。`inbox.ts` 的 `queueTurn` 在人发的消息起一轮或并进排着的一轮时写上（`Inbound.answer`，不填时没有 `speaker` 就算）；前台交给下一轮、另起话题时也写；`ask_agent` 的子运行随父运行。唤醒、持续跟进的例行信号、有人找你、规则与会议、任务板分块都不算。
- **排队**：`classOf` 按行判断；只有在等的回答占对话槽和每人的名额（`runningFor`、`nextRunnable`、`queueReason`）；其余 ask / agent / first-look 进后台槽，在后台里排在整理这类之前（`rankSql`）。卡住看门狗、中断补发、安静判断仍按类型。`health.ts` 的排队等待按同一规则分对话和后台。默认 `concurrency: 2` 没改，新装的实例上这些轮次和整理共用两个位置。
- **API key 队列**：`MinuteQueue.acquire` 带 `priority`，插到第一个低优先级等待者前面，同级先来先到。中转客户端登记时带 `RelayOptions`（`maxWaitMs`、`priority` 都是取值函数，`answerRelay`），按当前用那个进程的运行算，所以同一个 ACP 进程里后台的一轮不插队、也不受 90 秒上限；`sessions.ts` 的 `Live.turn` 记当前运行。决策、检索调用经 `setDefaultAiPriority` 按 `searchRun` 里的当前运行取优先级。原来按场景含 chat 带 90 秒上限，改成按是否在等；`guest`、`lark-command` 仍在后台槽，但照旧带上限和优先级。
- **前台**：`frontWork` 把没人在等的进行中一轮当成已经够久，新消息马上交给前台；点名 AI 的消息（`turnAi`）在这种时候也走前台，前台交出去的那一轮带着 `turnAi` 和 `commandNotes`（`carried`）；正在跑的是在等的回答时照旧另排一轮。
- **持续跟进**：`deliverSituation` 只给开始、本人发言、提问、本人在别处的动作、收尾和 `attended` 的消息标 `addressed`，例行信号照关注的每天上限和预筛走；提问那一轮 `answer: true`。
- **网页与设置**：两项改叫“每人的对话（有人在等的回答）同时最多”“后台任务（含唤醒、持续跟进、有人找你、规则与会议）同时最多”。测试 `test/run-queue-answers.test.ts`，另扩了 `ai-rate-limit`、`ai-relay`、`front-desk`、`situation-signals`。

## 2026-12-08：对话的请求在 API key 的分钟队列里最多等 90 秒

转发客户端登记时可带 `maxWaitMs`（`ai-relay-addr.ts` 的 `CONVERSATION_RELAY_WAIT_MS`），会话里的回合和场景含 chat 的运行都带上。请求在 key 的分钟队列里预计要等更久时，`ai-relay.ts` 立即返回 429（`omem_relay_wait`）并按限流记一次，这一轮换下一个 AI；后台运行照旧排队。起因：一次对话换到每分钟 100K tokens 的接入点后，每步排队 4–9 分钟，空等了两个半小时。

## 2026-12-08：`lark_write` 能写文档里的画板

`whiteboard` 加进可写的域。`target` 填画板所在文档的链接，按文档判断归属和批准；`boardTarget` 用 `docs +fetch` 读出这篇文档里的画板 token，命令里的 `--whiteboard-token` 必须是其中之一。`whiteboard` 命令归「文档与知识库」/「让助手写文档」功能。不能写的域的报错不再说“不能以本人身份写”（成员用的是他自己的身份），改为列出能写的种类。

## 2026-12-08：命令垫片等待、本地 git 误报、后端开场提示、子会话清理记录

- **垫片不再 5 秒放弃**：`/api/command-gate` 认过令牌就先回 102（`http.ts` 的 `gateCommand`），之后的规则、插件判定和审批等多久都不算超时（垫片收到 102 就换成长等待）。垫片在沙箱和重答里本来就没有离线放行可退，没有规则的命令也按长等待（`command-gate.ts` 的 `quick`），主线程忙一阵不再报“连不上 omem：omem 请求超时”。
- **本地 git 不算绕过**：`command-gate-watch.ts` 的 `namesIn` 对 `git` 只数 `remoteGit` 认为连远端的调用。沙箱里垫片自己跑本地 git、不问 omem，之前每条 `git status` 都被算成没经过拦截，服务状态因此一直报 `command-gate-bypass`。
- **后端开场提示不当回答**：`acp.ts` 的 `splitNotices` 把一块消息开头的提示段落（提示行、下面缩进的几行、后面的空行）拆成状态事件，正文留下。原来固定几句的 `AGENT_NOTICE` 在任何块开头都认；`Config warning:` / `Warning:` 开头的只在会话开始时或一轮里模型说话前认。之前 TraeX 的“忽略了几项配置”“插件市场更新失败”“无法访问 Git 仓库”都进了回答正文，别的 Agent 用 `read_run` 读到后以为 git 坏了。
- **子会话清理不刷屏**：`session-cleanup.ts` 恢复清理里保留会话的子会话仍每分钟试一次，失败只在第一次、原因变了或过了一小时才往运行里记一条（`childFailures`，按会话），恢复正常时记一条；会话不再保留时丢掉记录。之前一个会话一分钟一条，一天写了几万条状态。

## 2026-12-08：成员运行里浏览器打不开内网站点时先说清原因

- **打开前判定**：桌面执行器总在本轮出网代理后面（来源 `executor`），成员运行的浏览器访问没有规则放行的内网地址会被内置规则“内网地址需要显式放行”拒绝，浏览器只显示 `ERR_TUNNEL_CONNECTION_FAILED`。现在成员运行带 `--url` 调 `aad omem-browser open` / `browser-record start` 时，`desktop-executor.ts` 的 `runDesktop` 先解析主机，用 `egress-policy.ts` 的 `egressVerdict`（从 `check` 抽出的同一套判定，不发审批、不记审计）和 `refusedBrowserUrl` 判定；确定拒绝的不启动浏览器，退出码 126，stderr 一行 `[omem]`（`browserRefusalText`：替谁运行、规则名、请本人自己发起或在操作规则里放行这个主机）。策略没变。
- **后来的拒绝**：`egress-proxy.ts` 的 `refuse()` 把原因和规则名记进 `HostUsage.error` / `rule`，经新的 `onRefused` 交给 `egress-run.ts`；每个主机第一次被拒绝时写运行事件 `egressDenied`，`runDenials` 从开着的代理和这些事件读回。`runDesktop` 在调用期间有主机被拒绝时，在退出码那行之前补一行 `[omem]`（同一主机五分钟一次）。
- **诊断**：`command-trouble.ts` 对 `aad` 的 `sandbox` 报告按执行器代理实际拒绝的主机回答，`chrome-error://` 对到最近被拒绝的主机；回环地址报 EPERM / EACCES（垫片“连不上 omem”，后端自己的命令沙箱在 omem 沙箱里照旧生效）答成后端沙箱，让 Agent 为这条命令申请提权后原样重试。两种都不再答“omem 的沙箱不挡任何地址”。
- **环境变量**：`runner.ts` 只在浏览器开在宿主上（没有 `commandSandbox`）时给成员运行设 `OMEM_BROWSER_PROXY`；执行器里的浏览器用 `desktop-worker.ts` 设的本轮代理。`browser-guard.ts` 注释、`docs/v2/remote.md`、`docs/v2/command-gate.md`、`desktop-control` 技能、`skills/omem/references/commands.md` 同步改了说法；技能加了一条：遇到这种 `[omem]` 拒绝不重试、不绕开，告诉对方该找谁。

## 2026-12-07：成员的短期命令凭据仅在执行时供给

受信任的凭据插件可用 `memberCommandEnv` 给已登记的命令供给持有人当前的登录变量。宿主仅在放行后调用，值只交给命令子进程；回调失败就不执行。

## 2026-12-07：登录续跑后原命令仍报未认证时停止

凭据就绪只给同一请求一次自动续跑。回执并进原回合也算一次，取消的运行不再唤醒。已结束的历史运行可用 `omem run <id> --cancel-login-wait` 单独撤销等待。

## 2026-12-07：团队协作第 3b 期，共同的线、跟进人、按人分发

- **表**：`item_people(item_id, user_id, role, focus, added_by, added_at, muted, part, part_at, part_run, updated_at)`，一人一行；`line_joins`（谁的哪件、`hung` / `moved` / `linked`、原来的空间和上层、依据、`undone_at`）。两张都随 `pull` 同步（`pull-data.ts`）。取舍新增一种 `line-join`（目标“线:事项”）。
- **判定**（`items/people.ts`）：共享空间（不是个人空间、不是工作树）里的顶层 `kind=line`，`item_people` 有人时是共同的线（`sharedLine` / `isShared`）；加第一个人时主人自动在上面，`kv` 记 `line_people_told:<线>` 的起点。`mayFollow`：在用的人（本人总可以）并且有线的空间的 `work.view`。`managesLine`：线的主人和本人。`setLineOwner` 同时改 `listen_contexts.user_id`。
- **挂上去**（`items/shared-lines.ts` 的 `joinLine`）：`parent.ts` 的 `setParent` 在目标是共同的线、事项是别人的或在别的空间时改走它；`tree.ts` 的 `checkParent`、`access.ts` 的 `writableParents`、`read-for.ts` 的 `mayHangFor` / `theirItems` 都放开到共同的线。个人空间的事项：引用和材料在线的空间都有副本（`copyIn`，聊天按 `message_id` 换行号）且他能在那里记事项时 `moved`（`moveInto` 改空间、引用和材料），否则 `linked`（只在两边时间线记一笔）。`undoJoin` 放回、记取舍、他没别的东西在线上时把他移出。
- **心跳**（`jobs.ts` 每 15 分钟，`sharedLinesDue`）：`autoJoin` 取线和线下事项的材料 `origin_key`、需求点、流程对象和关注读的群，在可能相关的人的个人空间里找开着的顶层事项；文档 / 需求点 / 对象优先，只按群时要唯一。`tellLineChanges` 按游标取新变化，按人筛（不含自己事项的、`visibleTree` 看不到的；主人不按 `focusMatches` 筛；`muted` 不发），每人每线一条 `entity: "item"`、`later` 的通知；`notify.ts` 现在没有 `entityId` 也保留 `entity`，好让 `item-push.ts` 按推送设置管。
- **看线**（`listen-assist.ts` 的 `lineStateTask`）：共同的线只取线空间里的后代、变化（`lineTimeline` 的 `spaces`）和材料（`materialsBrief` 的 `spaces`），不带 `lineEndCases`，加“跟进人”一节（`peopleTask`）。`lines.ts` 的 `submitLineState`：共同的线的依据只能在线的空间；`for_people`（`line-schemas.ts`，最多 12 个）经 `setPart` 变了才存，`proposeFocus` 只填没设过的；运行输出 `lineState.parts`。
- **整理**：`jobs.ts` 加 `sharedLinesTask`（每份材料上已有的共同的线、跟进人、线下事项；共享空间里有几位用户又没有线时可以建一条）。`upsert_item` 在整理里新建共享空间的 `kind: line` 时（`startsShared`）要 `why`、同空间同名开着的线拒绝、不过事项闸门，建成暂定的线并把主人加为第一个人。
- **可见性**（`member-work.ts`）：`seesItem` / `seesLine` 加 `shared` 参数，共同的线下别人的事项按本人事项的规则（要 `items.view`、不含私有状态）；`memberOverview` 列出他跟进的共同的线；`memberDetail` / `workDetail` 在顶层线上加 `linePeopleView`（“和你有关的”只给本人自己和本人看，`linked` 的标题只给它的主人和本人）；线卡片加 `sharedView`（`shared`、`people`、`you`）。`childrenOf` 的每项多了 `userId`。
- **每天的卡**（`today.ts` 的 `sharedPart`）：他跟进、别人是主人的线，`part_at` 晚于上张卡时列“共同的线里和你有关的”。
- **工具与接口**：`line_people`（新分组 `lines`，主助手 `group:lines`，`skills/omem/references/items.md` 加“共同的线”一段）；`POST/PATCH/DELETE /api/work/:id/people`、`PUT /api/work/:id/owner`（本人）、`POST /api/line-joins/:id/undo`（`routes.ts` 已登记）。`roles/ingest.md` 加一条。
- **网页**：`web/src/components/LinePeople.vue`（跟进的人、改角色和关注点、关通知、退出、设为主人、挂上来的事项和“不是同一件事”），`WorkDetail.vue` 的“人和群”和工作项，`WorkLine.vue` 的“共同的线 · N 人”和“你的部分”。
- **成员新建关注时的提示**（合并后补上）：`GET /api/listen/shared-lines?chats=…`（`items/shared-lines.ts` 的 `sharedLinesForChats`：读着这些群、他能跟进的共同的线，以及是否已在跟）；`ListenNewDialog.vue` 选好群后提示“加入这条线”（`POST /api/work/:id/people`），只提示不拦。设计和差异在 `docs/v2/team-work.md` 文末“第 3b 期实现记录”。

## 2026-12-07：团队协作第 2 期，成员能盯自己的群；同一个群只分诊一次

- **一项能力，一处设置**：能力目录加了 `listen.own`（“观察自己的群”），它不进任何预设，读写的就是 `members.assist` 的 `listen`（第 1 期那张“成员的助手”卡）：能力表上改它等于改那张卡，两处永远一致，`member_capability_overrides` 里的同名覆盖忽略；和 `settings.members.edit` 一样只有本人能给（`src/auth/capabilities.ts` 的 `LISTEN_OWN`、`src/auth/member-management.ts`）。
- **成员自己的关注页**：侧边栏多出“关注”（`web/src/views/Listens.vue`，按能力显示），他能建、改、停、删自己的“地方”关注。能选的群是他自己采集到 omem 的群，加机器人也在、他也在的群（`GET /api/listen/chats`，按飞书最近一次列出的群成员；私聊不行）。不开持续跟进、Agent 档案、直接回群、进会，空间只能选他读得到的（`src/channels/listen-member.ts`、`listen-http.ts` 的 `memberInput`）。
- **关注接口改成按人**：`GET /api/listen`、`GET|POST|PUT|DELETE /api/listen/:id`、`PUT /api/cases/:id` 的路由权限从 `owner` 换成 `self`，处理函数判断谁的：本人看自己的（事情型仍含成员线的），成员只看得到自己的（别人的 404）。本人另有只读的 `GET /api/members/:id/listen`（设置 → 成员 的详情里列出他的关注、状态、群和最近一次没跑的原因，`web/src/components/MembersSettings.vue`）；`POST /api/listen/:id/start`、`/coach`、`/learn` 仍只给本人，且拒绝成员的关注。
- **以他的身份跑**：消息按 `receive(userId)` 进他的会话，运行带第 1 期的 `routine` 和 `accountUses`，用他能读的空间和本人给他的账号来源顺序，算进他每天的上限；不能跑的原因（没有能用的账号、到上限、已经不在那个群里）记在 kv 的 `listen_skip:<userId>`，他的关注页和 设置 → 成员 都显示。提醒只给他、受他的推送开关管（`assistantItemNotice` 把带 `routine` 的运行也算成助手自己发起的）。
- **回群里只出草稿**：`larkScopeOf` 对成员的关注一律 `draft`，宿主只给这一轮放 `lark_send` 和 `track_problem`（`LarkAccess.ownWatch` + `callTool` 的 `OWN_WATCH_TOOLS` 例外），`lark_send` 变成私聊给他的草稿卡，他点发送后由机器人发出；不新增以成员身份发消息的路径。提示词里“本人”换成他的名字，节奏那一条改成由他在页面上调（`set_chat_watch` 仍是本人的工具）。
- **同一个群只分诊一次**：一个群上的关注属于几个人时，这批消息仍存进每个人的会话，但只排一轮联合分诊（运行类型 `listen-triage`、角色 `roles/listen-triage.md`、交结果的工具 `listen_triage`、通道 `listen-triage:<群>`，`src/channels/listen-triage.ts`）：只给它每个关注的目的、说明和这批消息，判断哪几个关注接、各接哪几条，然后只在该接的会话里开一轮。没选上的留一条“分诊跳过”，选上的打 `triaged`、处理那一轮不再预筛。谁来跑：团队空间的关注优先，其次本人，再按成员顺序。@ 了某个关注的人、“每批都看”、分诊失败或没交结果都由宿主兜底照常处理；一个人的关注独占这个群时不走分诊。
- **成员采集进来的消息也进关注**：`lark-member-capture.ts` 读到群里的新消息时按本人采集的做法交给读这个群的关注，`handled_messages` 仍是一条消息只处理一次。
- 测试 `test/listen-member.test.ts`；界面和文档：`web/src/views/Listens.vue`（新）、`ListenDetail.vue` 的只读视图、`site/features/lark-groups.md` 第 2 节末尾两小节。方案和与方案的出入见 `docs/v2/team-work.md` 的“第 2 期实现记录”。

## 2026-12-07：团队协作第 3a 期，一份材料为几个人整理

- **群**：整理读一个群时，只要群里还有别的 omem 用户（飞书成员名单或各人的副本，只有一人采集也算），`jobs.ts` 的 `readOnce` 就把他们放进 `groupUsers`（`groupReadFor`），任务由 `items/read-for.ts` 的 `readForTask` 列出他们和他们跟这份材料有关的开着的事项和所在的线（`theirItems`，按 `item_materials` 和 `source_refs` 对所有副本）。
- **`for_user`**：`forGroupMember` 返回人和引用的材料；`upsert_item` 带 `id` 时更新他已有的那件（不走 `propose_item_update`），`parent` 只能是他自己开着的线（`mayHangFor`，3b 的共同的线从这里接）；新事项进材料所在的共享空间（他能在那里写事项时）或他的个人空间（`forUserPlace`）；工具上下文换成他再走后面的检查。时间线写“（由整理《…》时记下）”（`readForVia`）；`recordReadFor` 在运行事件里记替谁建了 / 更新了哪件、引用了哪几行，并攒进 `output.readFor`；整理结束时 `tellReadFor` 每人发一条通知（`readForTold` 防重复），推不推飞书由 `core/item-push.ts` 定。
- **文档**：新表 `source_reads(origin_key, version, source_id, run_id, at)`（本机表，`test/pull-complete.test.ts` 已列）。`sources/doc-copies.ts`：`readOnceKey`（不含聊天、会话、活动、工作、代码和 `#<reader>` 副本）、`planDocRead`（同一版本第一份在手且在整理的副本读，`scheduleIngest` 跳过其余副本并前移游标，`readOnce` 认领时写 `run_id`）、`docPeople`（副本主人、`source_viewers`、`source_access` allowed）。`chat-copies.ts` 的副本排序抽成 `copiesOf(originKey, kind?)`，版本是 `meta.revision`（`revisionOf`）或正文哈希。替别人写时，文档引用由 `refsFor` 换成他自己同一版本的那份。
- **事项跟进按群合并**（`flows/follow.ts`）：`groupFollowers` 找跟着这个群的所有事项（`followingIds` 与 `itemsFollowing` 共用），`groupPlan` 按副本顺序挑带头的那件（本人或开了例行推进的成员，限 `knownGroup`）。其余事项在 `collect` 里不读带头者开始读（`leadFrom`）之后的行；带头那件的 `matesFor` 把它们放进 `input.mates`，整理已读过、只给它们看的行作为 `mates` 部分进批次，不在巡检时提前提交。`note_item_change` 对列出的同群事项放行（`mateOf`、`mateRefs`：只能引用这批里那个群的行、它的主人读得到），工具层对它们不再要求运行者能写。`finishFollow` 先收带头那件，再逐件 `finishMate`：按各自的锚点问卡片、`advanceMate` 按消息时间前移游标、`flow_signals` 记“和同群的事项一起看”；并进流程只对本人和开了例行推进的成员做。`tellHolders`：变化落在别人持有的阶段上时通知持有人。
- **角色**：`roles/ingest.md` 加“这次整理也替下面这些人读”的做法，`roles/item-follow.md` 加同群事项一节；`skills/omem/references/items.md`、`flows.md` 同步。设计和与方案的出入在 `docs/v2/team-work.md` 第 3a 期实现记录。

## 2026-12-07：只做备份的设备

- **设置**：`node.mode`（`full` / `backup`，不设即完整），设置 → 设备 → 这台的用途（`web/src/components/NodeModeSettings.vue`）。判定在 `src/core/node-mode.ts`（`backupOnly`、`scheduleHeld`、`BACKUP_SCHEDULES` 只有 `peer-backup`）。
- **马上生效的**：`scheduler.ts` 的 `fire` 和 `catchUpSchedules` 跳过被挡住的定时任务，`nextRuns` 给它们空；`runs.ts` 的 `nextRunnable` 在仅备份时只开 interactive 一类，后台和批量的留在队列。
- **重启生效的**：`main.ts` 的 `boot` 开完调度器、额度检查、名片和反向连接后直接返回，渠道、插件事件投递、调研轮询和各种定时检查都不开；`PUT /api/settings` 的 `restart` 多一项。测试 `test/node-mode.test.ts`。

## 2026-12-07：机器人代成员做和本人一样的拉人操作

- **新功能项**：飞书连接多了“拉人进群”（`chat-invite`，`im:chat.members:write_only`），`larkCommandFeatures` 把 `im chat.members create` 归到它。
- **`lark_invite`**：成员要拉进的群都是他自己在的（`memberInGroups`，用他的登录查 `is_in_chat`）时走 `memberInviteAsMember`：在 `asLarkUser(成员)` 里认人，卡片给他自己（`held` 默认审批人），批准后 `runInvites(..., { as })` 先机器人、再他的身份；审计 actor 是他，回执写“已用某某的身份”。有他不在的群照旧发本人的卡；混在一起时要求分两次。规则里以成员身份执行时 `lark_invite` 仍要先换回本人（`LARK_TOOL_IDENTITIES` 没改）。
- **快捷操作**：成员也能勾“把发送人也拉进群”；“当前群聊”在机器人不在时用提交的人自己的身份拉机器人（`asLarkUser` + `inviteOwnBot`），成员要授权了“拉人进群”（`mayInvite`），没授权时 `chatSource` 带 `authorize` 链接；工具里成员的授权缺这一项时 `runInvites` 经 `asOwner(..., { feature: "chat-invite" })` 给他发补授权的卡。
- `lark_send` 跳过不在群里的 @ 对象时，提示用 `lark_invite` 拉进来的那句也给成员的运行。测试 `test/lark-invite.test.ts`、`test/lark-message-action.test.ts`。

## 2026-12-07：消息快捷操作可以回在原来的群里；运行页筛选显示接入点的模型名

- **当前群聊**：`MessageActionInput.deliver` 多了 `here`。页面拿到消息后调 `POST /api/lark/message-action/source`（`chatSource`：机器人 `is_in_chat` + `chat.get`，机器人不在时用发起人自己的飞书登录只读 `im chats get` 和 `is_in_chat`，成员用他自己的连接 `asLarkUser`；采集过的会话信息只给本人），是群、且机器人在或提交的是本人时给这一项。`answerInPlace`：机器人不在时 `inviteOwnBot`（审计 `lark.invite-own-bot`），以选中的最后一条消息为 `externalMessageId`，不发“收到”卡片，空间取 `captureSpace`。成员要已在群里（`memberIn` 用机器人读成员名单），引用的消息要在这个群里（`im.message.get`）。
- **页面样式**：输入框和文本框加上公共的 `input` / `textarea` 类，快捷词改成普通小按钮；“把发送人也拉进群”去掉了机器人自己（`source` 返回 `botOpenId`，服务端建群时同样跳过）。
- **运行页**：“后端或模型”筛选的模型行用 `modelLabel`，方舟接入点 `ep-…` 显示背后的模型名，接入点 id 留在提示里（`web/src/views/Runs.vue`）。

## 2026-12-07：Agent 跑命令没有输出时，看它的进程在不在干活

- 编码 Agent 前台跑完整构建、装工具链这类命令时常常十几分钟不输出，之前一到 `idleTimeoutMs`（默认 600 秒）就以“卡在工具调用…”停掉，osdk 的交办连着丢了几轮。
- `src/agents/acp.ts`：正在进行的工具调用是 `execute` 时，超过 `idleTimeoutMs` 后去看这条命令起的子进程（`src/agents/command-activity.ts`：从 Agent 进程 `child.pid` 往下找、只算工具调用开始之后起的进程，排除 Agent 自己、沙箱包装和更早起的 MCP 服务；看 `/proc` 的 CPU 时间和 `rchar` / `wchar`，出现新进程也算），每分钟一次：在干活就接着等，最多 `commandIdleTimeoutMs`（后端档案的新字段，默认 2 小时）；没有动静（命令卡住，或 Agent 在等自己的审批）就停，比原来只多等一分钟。读不到进程信息的平台（非 Linux）固定等到 30 分钟。中间有任何活动就回到普通的空闲预算。其他工具调用不变。测试 `test/stall.test.ts`（假 Agent 加了 `FAKE_STALL=slow-command`，探测可注入）、`test/command-activity.test.ts`（假的 `/proc`）。

## 2026-12-07：PostgreSQL 全文三排序、自动选择和切换

- **共用读路径**：三种后端共用 owners、可见性过滤和投影；pg_textsearch 从片段实验转为四类材料的独立实现，DDL 不并入基线。扩展默认用单字段 BM25，显式字段权重按字段分数加权。入口从 `src/search/postgres-pg-textsearch-index.ts`、`postgres-text-read.ts` 读起。
- **慢题与并发**：原六个慢题是缺主表统计导致主键逐条取文打分；重建后刷新统计，恢复 Top-K。SQL BM25 的 N/长度和 df 一起分16片；四写者31.0→52.1篇/秒，锁等待采样下降约91%。完整结果见 `docs/v2/text-index-postgres-report.md` 末节。
- **排序选择**：`database.postgres.textRanking` 默认auto：PG17+可用扩展优先，否则按实际向量提供者选择ts_rank或SQL BM25。强制失效回退并记事故；setup --check与服务状态只读显示选择。选择入口 `postgres-text-ranking.ts`，配置在 `src/core/sql-driver/config.ts`。
- **重建恢复**：`text_index_state` 保存当前、目标和游标；后台批次同事务双写，旧索引继续查询，真实PG重启后恢复，完成后切换并删旧表。入口 `postgres-text.ts`、`postgres-text-switch.ts`。SQLite服务入口和PG基线保持现状。

## 2026-12-07：流程阶段交给指定的人（by: person、gate: person）

- **定义和开始**：从 `src/flows/people.ts` 读起。`by: { person }` / `gate: { person }` 的值是用户 id、唯一的名字、`owner` 或 `item-owner`；`parseFlowForSave` 保存时认人（不存在、停用、观察者拒绝），`startFlow`（一次性清单也走它）开始时再查这人读不读得到事项（`checkPeopleForItem`）。阶段的 `by` 存成 `person:<id>`。
- **谁在等**：`item_stages` 新列 `assignee`（索引 `person_stages`，迁移追加在 `db.ts` 末尾），`changeStage` 换状态时清掉，`held()` 判断“交给某人且不是等本人”。卡片发给他（`question(..., to)`，`personAnswer` 处理做完了 / 做不了 / 开始 / 先别做），事项主人收不急的通知；`pendingView` 给他“等我的”；`personStagesFor(app, userId)` 给每日卡片用，还没接进 `today.ts`。
- **权限**：`src/auth/routes.ts` 的 `STAGE_HOLDER` 让承担人只能对自己那一段 confirm / hold / done / record（`holdsStage`），跳过、重开、停流程仍要 `flows.operate`；事项主人和本人代点时记录写“本人代小林同意开始”这类。
- **助手和网页**：`stage_report`、`flow_start`、`save_flow` 认人，`ask_member_progress` 不写 `member` 时问当前承担人。网页看 `heldBy` / `heldByMe`（`web/src/lib/flow.ts`）：别人读到“等 小王 / 小林确认”和“替小王点…”，他自己读到“等你”和只属于他的按钮；看板行的 `waiting` 多了 `you` / `person` 和 `waitingOn`。测试 `test/flow-person.test.ts`、`test/flow-web.test.ts`。
