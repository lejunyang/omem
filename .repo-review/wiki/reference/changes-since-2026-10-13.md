---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-06
---

## 2026-12-06：PostgreSQL 密码文件读取前校验类型和权限

`src/core/sql-driver/config.ts` 的密码文件读取入口用 `lstatSync` 拒绝目录、符号链接（含悬空链接）等非普通文件。POSIX 下要求组和其他用户权限位全为 0，权限过宽时提示 `chmod 600 secrets/postgres.json`；错误不包含密码和连接串。Windows 跳过 mode 位判断，文件类型仍校验。密码环境变量优先，保存仍设置 `0600`。

从 `src/core/sql-driver/config.ts` 和 `test/sql-driver-dependencies.test.ts` 读起。回归覆盖 `0644` 拒绝、`0600` 读取、目录和符号链接拒绝，以及环境变量优先；契约同步到 `docs/v2/postgres-driver.md`、`external-services.md`、状态表和验收。PostgreSQL 仍在开发，服务继续使用 SQLite。

## 2026-12-06：PostgreSQL 驱动的可选依赖与配置

`drivers/postgres/` 保存独立清单、公开源锁和正式基线的检测清单，不是 pnpm workspace。选择 PostgreSQL 后，依赖才安装到数据目录；缺包、版本漂移和清单/锁变化都可离线检测。安装走 osdk 的独立目录 exec，失败退回 npm，两条都不执行包脚本。读 `src/core/sql-driver/dependencies.ts` 和 `config.ts`。

数据库选择在 `config.json` 的 `database`，默认 SQLite。密码走环境变量或私有密钥文件，配置里不保存带密码的 URL。PostgreSQL 还在开发，服务不会用它。细节见 `docs/v2/external-services.md` 的“同步驱动怎么选”。

同步传输与门面从 `src/core/sql-driver/index.ts`、`postgres.ts` 和 `bridge.ts` 读起：常驻线程单连接，256 行游标、零行列描述、事务状态、SQLSTATE/值归一与超时退役。直接 JSON/json_each 输出通过已有类型元数据恢复。内部插入行号隐藏，写契约通过 `MetadataProvider` 对齐。新测试验证大结果、约束、保存点与断线，25 条代表语句做同数据差分。接口与剩余边界见 `docs/v2/postgres-driver.md`。

网络 EPIPE/ETIMEDOUT 与 SQLSTATE 分开归类。服务端明确拒绝提交时保留错误类别与健康连接；提交期间断线或同步期限到达时记为结果未知。INSERT SELECT 输入的 JSON 元数据不改变 RETURNING 的目标列类型。

`omem setup database` 新增数据库选择、依赖安装确认和连接/基线检查，支持 `--backend`、`--install-driver`、`--check`；`scripts/upgrade.ts` 只对 PostgreSQL 选择检测重装。启动只查本地依赖，缺失记录事故并在服务状态提醒，服务仍用 SQLite。读 `src/core/sql-driver/setup.ts`、`src/setup.ts` 和 `src/core/health.ts`。

`scripts/bench-sql-driver.ts` 的小查询命中/未命中 p50 为 0.0678/0.2826 ms，10,000 行 all/iterate 为 11.77/16.39 ms；原型与门面对照见 `docs/v2/sql-driver-comparison.md`。测试使用新实例与临时驱动，原型安装版本未进入根应用依赖。

## 2026-12-06：跟进角色不再落到后端的计划模式

- `roles/supervisor.md` 的 `modes` 原是 `[read-only, plan]`，后端（traex）没有只读模式时 `pickMode` 选了 `plan`：跟进在计划模式里先交 `supervise_report`，之后的 `continue_code_run`、`settle_code_task` 都被“已交本轮报告”拒掉，交办停着。改成和其他只读角色一样的 `[read-only, default]`。

## 2026-12-06：浏览器资料能删、能改名、能设临时；残留锁自动清，运行结束关浏览器

- **为什么**：常驻服务器上助手开的资料越来越多、很多是一次性的；远程页打开资料几乎总报 aad 的“owner cannot be verified”。实测两种来源：被直接杀掉的 Chromium 留下 `SingletonLock` 和 `/tmp` 里没人听的套接字文件（aad 见套接字文件在就不敢清），沙箱运行随沙箱被杀，锁里是沙箱自己的 PID，在宿主上正好是内核线程。另外不在沙箱的运行用 `browser.mjs` 起的 Chromium 运行结束后一直开着。
- **资料管理**（`src/remote/profiles.ts`，网页 `web/src/components/RemoteProfiles.vue`，远程页“管理资料”）：`GET /api/remote/profiles`、`DELETE …/:name`、`PATCH …/:name {name?, keepDays?}`。改名留别名（根目录 `.omem-aliases.json`，`profileDir` 和 `browser.mjs` 都按它找），返回还写着旧名的技能、档案和记忆；临时资料记在 `<资料>/.omem-profile.json` 的 `expiresAt`，每小时 `sweepExpired` 删过期又没人用的。新建时 `keepDays`（网页“保留多久”）或 `browser.mjs open <名> --temp <天>`。
- **残留锁**：`clearStaleLock` 按 Chromium 自己的规则判断（本机、没有进程用这个目录、锁里 PID 现在不是浏览器、套接字连不上），打开、删除、改名前先清。aad 的同样修改在 aad 仓库另开 PR，发版后 `--kill-browser` 也能处理这两种锁。
- **释放和接管**：登记过的助手浏览器在运行令牌撤销时 `Browser.close`（对话里令牌跟着 Agent 会话走，最后一次回复后 `sessions.liveMinutes` 才撤销；有人在看就等最后一个查看连接断开 5 分钟后）；沙箱执行器结束前经 worker 的 `/close-browsers` 正常关浏览器，之后再清一遍锁。远程页打开一份资料时，已开着的会话直接返回，有浏览器在跑的接过来开新标签页（`adoptBrowser`），不再报占用。
- 技能 `desktop-control` 写了临时资料、改名和运行结束会关浏览器。测试 `test/remote-profiles.test.ts`（残留锁三条只在 Linux 跑）。

## 2026-12-06：“原件”改叫“材料”，插件页挪到“系统”下并整理卡片

- **用词**：面向用户和模型的文字里“原件”一律改成“材料”，“读者”改成“用户”（网页、文档站、README、角色说明、技能、工具说明、宿主拼的提示词和测试；`docs/archive` 和本目录的历史变更记录不动）。代码标识符、表名、`src:` 引用格式不变。“没找到”的判定 `NOT_FOUND`（`src/memory/gaps.ts`）两种说法都认。原来同句里“原件”和事项“材料”并列的几处改写过。
- **插件页**：设置里“插件”从“AI”组挪到“系统”组；“怎么写插件”链到文档站的新页 `site/features/plugin-dev.md`（目录、清单、服务端代码、页面、开发与发布）。卡片：没有详情内容的插件不再显示“详情”开关（`hasDetail`）；卡片正文整体对齐到名字和说明那一列（手机宽度不缩进）；上报一行去掉重复的图标，“插件申请：…”单独一行、字号一致；上报设置框里第一项上面不再有横线，各项左右留白统一。
- **内置插件**：去掉 Notion、Slack、Linear、Atlassian（Jira / Confluence）四个平台包，以后要用再加；这几个平台仍能经“连接平台”插件连接并用 `connect_request` 读。“运行数据导出”改名“运行数据上报”。

## 2026-12-06：引用锚第 5 期，回答和事项时间线

助手的回答和事项时间线的每一条也是记录类材料，现在同样建锚、存引用时的原文。holder 是 `msg:<消息 id>` 和 `item-event:<sync_key>`（时间线条目的整数 id 只在本机有效，所以用 `sync_key`），在 `src/sources/cite-anchors.ts` 的 `HOLDERS` 里，写入点用 `anchorAnswer`、`anchorItemEvent`。

- **写入点**：`addMessage`（只给助手的回答）、`addItemEvent`，以及直接插消息或时间线的几处（编码交办的结果和问题、方案写好的通知、评审意见“不改”的决定、别的空间记下的进展、复核过的更新提案和关联修复）。没引用原件的不读不写。
- **Agent 读回**：`read_conversation`、`read_source msg:`、`read_item` 输出前翻译行号、标“原件已改 / 原件已删”；时间线有标记的条目带 `asCited`，返回里多一句 `citeNote`。`read_source` 的 `as_cited` 接受这两种 holder。
- **网页**：对话页和远程页的回答、事项详情时间线（正文和每条自己的引用链接）打开抽屉时带 holder，抽屉显示状态行和“引用时 / 现在”。事项接口的时间线多了 `syncKey`。
- **补建**：`cite-backfill.ts` 的种类末尾加了 `msg`、`item-event`，状态多了 `covered` / `extended`；第 4 期已经跑完的服务器启动时只补走这两类，别的种类的报告留着。回答的失效引用按写它的运行的工具结果补，时间线按条目的 `run_id` 或事项最近的运行。
- 设计见 `docs/v2/cite-anchors.md` 第 15 节，测试 `test/cite-answers.test.ts`。

## 2026-12-06：检索结果和提示词里的记忆按锚翻译；“引用已变”点开看是哪几处

- **记忆的引用**：`search` 结果里的记忆、任务和对话开头带上的偏好与经验（`runner.ts` 的 `lessonSet`）、被动回忆的记忆块（`memory/passive.ts` 的 `passiveBlock`，传 `app` 时）输出前过 `citeText`：挪了位置的引用换成现在的行号，改了或删了的注明“原件已改 / 原件已删”。`search` 在有标出的引用且留着引用时的内容时，末尾说一次怎么用 `as_cited` 读（`citedFooter`；按材料返回是否标出的是 `citeTranslate`）。回放照旧不翻译。
- **哪几处变了**：`GET /api/cite-anchors?holder=`（`holderCiteList`，权限同 summary）列出一份材料里 moved / changed / gone 的引用和原件标题、原行号、现在的行号、是否留着内容。网页 `CiteMark` 带 `holder` 时点开是浮层（`lib/cite-state.ts` 的 `citeRow`、`citeRowOrder`），每行打开带 holder 的引用抽屉；`openLabel` 在浮层头部留原来的去处（记忆卡片“看这条记忆”、评审意见“展开这条意见”）；方案详情的标记改为可点。见 `docs/v2/cite-anchors.md` 第 14 节。

## 2026-12-06：豆包 OpenAPI 读不了模型列表时用本机豆包命令行的

飞书应用申请不到 `doubao:model:read` 时，`GET /v1/models` 回 99991679，Agent 页的豆包 OpenAPI 没有模型可选。实测命令行 `doubao model list --json` 的长数字 ID 和 `5101`、`seed-lite-7b` 能直接当 `model_config.model` 用，强度表也一致；`9`（Auto）、`5`、`4` 和展示名不行（`3440001`）。

- **做法**：`doubaoModels` 多一个 `cli` 参数（`doubaoCliModelSource(app)`，找本机自己登录、有 `model list` 的 `doubao-cli` 档案）。缺权限或接口拒绝时取命令行的列表，每个 ID 建一个不带 `initial_events` 的空会话试，接受的留下、马上删会话，结果缓存 6 小时；说明写“列表取自本机的豆包命令行”。运行和探测（`probe.ts`）都走这里。
- `modelList` 现在也返回带 `id` 和 `defaultEffort` 的 `entries`。
- **import 环**：`DOUBAO_SCOPES` / `DOUBAO_REQUIRED` 挪到 `src/agents/doubao-scopes.ts`。原来 `doubao.ts` → … → `lark-setup` → `features` → `doubao.ts` 成环，先加载 `doubao.ts` 的入口会崩。`permissionError` 认 99991679。
- 实测记录和被拒的 ID 见 `docs/v2/doubao-cloud-backend.md` 4.1，测试在 `test/doubao.test.ts`。

## 2026-12-06：机器人检查加“豆包云端 AI”，云端探测给 5 分钟并说清卡在哪，出网代理的运行列表不再溢出

- **机器人检查**：设置 → 飞书 → 机器人权限与事件，每个机器人多一行“豆包云端 AI”：缺的必需和可选用户权限、一次申请的链接、本人是否经这个应用授权过（`omem doubao auth`，主机器人也认账号页的连接）。数据在 `src/channels/lark-bot-check.ts` 的 `doubaoScopes`，按已开通的权限算，不多调接口。
- **云端探测**：探测会话原来只给 90 秒，豆包要先起沙箱、再 npx 拉命令行，常常没跑完就报“探测会话失败：CANCELLED”。现在给 5 分钟（`cloud-probe.ts` 的 `PROBE_TURN_MS`，Git 往返同样），没跑完时写“云端会话 5 分钟内没跑完（宿主这边：…）”，括号里是宿主当时收到了什么，比如“没有收到探测请求”就是云端连不上回调地址。
- **出网代理**：设置 → 安全 → 出网代理的“最近的运行连了哪些主机”，运行标题是没有空格的长网址时撑破了卡片：列表项是 grid 的子项，缺 `min-width: 0`。

## 2026-12-06：WITH INSERT 的返回 rowid 纳入写差分

写差分从深度 0 的操作类型识别 INSERT，WITH/递归 CTE、块注释和行注释开头的 run 插入都比较 lastInsertRowid。PG 提前消耗序列后，影响行相同而返回 rowid 不同的调用归为 different。先读 `scripts/sql-pg-diff.ts` 的 `mainTable` 与 `diffWriteSegments`；真实双库回归在 `test/sql-pg-diff-write.test.ts`，实测口径见 `docs/v2/sql-pg-diff-report.md`。

## 2026-12-06：扩大 PostgreSQL 读写差分与同步驱动选型

- **实测范围**：五批 17 文件、216 段，每批最多两个 worker，523.1 秒。读 19,519 次：18,895 一致、597 类型差异、3 次目录范围差异、24 次动态类型/递归错误；三类列形状与原 JSON 三处差异均为 0。先读 `docs/v2/sql-pg-diff-report.md` 的对照、规则覆盖与写操作节。
- **写回放**：SQLite 用段前快照副本，与 PG 按同一参数顺序执行，保留事务、失败调用、约束类别与 RETURNING。4,957 次写候选中 3,771 一致、177 不同、7 次 PG 错误、1,002 次范围外；碰过的主表与级联表单列，序列实际分配下一值。同步默认列和触发器/FTS 边界显式保留。代码从 `scripts/sql-pg-diff-batches.ts`、`sql-pg-diff.ts`、`sql-pg-diff-capture.ts` 读起。
- **修复与选型**：JSON 负数比较、限定关键字列短名与 UTC 日期补了断言及双库用例，回放 JSON 包装保留驼峰，子进程不继承私有录制路径。推荐 pg + synckit，pg-cursor 分批读；本地带参查询 p50 0.0559 ms，驱动估 6–10 工程日，正式初始化另 4–7 日。详情、返回约定和剩余工作在 `docs/v2/external-services.md`、`sql-driver-comparison.md`。服务执行路径和仓库依赖保持现状。

## 2026-12-06：PostgreSQL 输出列与 JSON 边界

星号按最终 SQLite 表和视图的原列清单展开，避免补出的行号混入结果。表达式默认名称、CTE/子查询/RETURNING 别名和派生引用保留大小写；未知星号来源明确拒绝。JSON 数值文本比较、聚合空集和标量类型使用兼容规则，DISTINCT 保持首次出现顺序。先读 `src/core/sql-dialect/shape.ts`、`schema/postgres/columns.json` 和 `docs/v2/external-services.md` 的第四轮及返回约定；回归在 `test/sql-shape.test.ts`，全静态清单 PG 错误为 0。第四轮扩大读写差分和驱动调查已交付，结果与边界见上节。

## 2026-12-06：豆包云端级别、模型负载和云端运行的网页

- **云端级别**：`components/CloudLevelPanel.vue` 显示一个后端对一个人的生效级别（L0–L3）和最近一次探测（时间、身份来源、有效期、环境、Git 往返、原因），带“探测”“确认”；L2 及以上确认前用 `confirmDialog` 显示服务端 `confirmation` 原文（`lib/cloud-tools.ts` 的 `confirmCloudProbe`）。用在 设置 → 安全 → 云端后端调工具（`CloudToolsSettings`）、后端与模型的豆包一块（`DoubaoCloudPart`）和成员账号页（`MyCloudLevels`，走 `/api/me/cloud-tools`）。`cloudBackendStatus` 多返回一个 `name`，给看不了设置的成员显示后端名。
- **任务类别与命令行**：豆包一块编辑档案的 `allowClasses`（“按级别默认”或自己选，默认时显示 `/api/ai/policy` 算好的类别）和 `cloudCommands` 开关，和这一块别的改动一样整份保存 `agents.profiles`；保存档案后重读 AI 规则。
- **负载与软额度**：`components/QuotaLoad.vue`（`lib/quota-load.ts`）在后端额度下和成员自己的账号额度下显示“额度用完·仍可用”、各模型负载与读取时间，过期读数不显示数值；后端标题行加默认模型的负载徽标。
- **云端运行**：`components/RunCloudInfo.vue`（`lib/run-cloud.ts`）在运行页和编码交办页显示 `output.cloudExecution` 的提示、`output.gitExchange` 的交换仓库状态和导回结果（保留时写原因和 `omem-cloud/<运行>`），以及 `cloudArtifacts` 的链接（只链 http/https）。
- **演示数据**：`scripts/doc-screens.ts` 加了一轮在云端跑的运行和内置豆包档案的探测记录（本人 L2 生效、L3 等确认，小林 L2 等确认），`settings-cloud-tools` 的模拟数据换成带级别的新形状。回归在 `test/web-cloud-levels.test.ts`。

## 2026-12-06：差分报告的完整错误保持表格单行并脱敏

差分报告的原因表和例子统一将错误中的换行转为 `<br>`，绝对路径替换为测试路径占位符，并转义表格分隔符。完整错误内容仍保留，导入失败的范围分类不变。先读 `scripts/sql-pg-diff.ts` 的报告渲染；`test/sql-pg-diff.test.ts` 用导入失败桩验证多行错误、临时批处理路径和分隔符，不依赖 PostgreSQL。

## 2026-12-06：只读差分区分非基线夹具与执行错误

测试自建表未导入 PostgreSQL 时，回放的 missing-table（42P01）改为范围外，保留具体表名；其他执行错误继续计为 PG 报错。快照缺基线表等导入失败保留完整原始错误。先读 `scripts/sql-pg-diff.ts` 的 `diffSnapshots` 和 `test/sql-pg-diff.test.ts` 的两条夹具回归；测试用 SQLite 临时库及 PostgreSQL 返回桩，覆盖自建表、同名 CTE、缺列错误和缺基线表的快照。

## 2026-12-06：第三轮实测对照与后续接入判断

动态覆盖合并复验达到 466/577（80.8%），剩余点均有原因。当前 itemRuns 直接读测试替换合并前的旧 SQL 记录；扩大录制后新暴露 38 条编译缺口，静态错误为 0。只读差分回放 1,378 次，量出返回列形状 557 次和 JSON 实际值 3 次差异。先读 `docs/v2/sql-pg-report.md`、`sql-pg-diff-report.md`、`sql-pg-uncovered.md` 和 `external-services.md`；写差分按用例分段，同步驱动先量工作线程等待，MySQL 独立检查。验证命令及结果见差分报告的验收记录。

## 2026-12-06：同数据只读差分回归首版

测试可另外记录参数和结果摘要，默认关闭；同一份测试终态 SQLite 快照导入临时 PostgreSQL，批量回放翻译后的 SELECT/CTE。结果按一致、类型表示不同、不同、PG 错误和范围外分别统计。rowid 混入 SELECT *、输出列名和 JSON 动态类型成为接入前必须处理的边界。先读 `scripts/sql-pg-diff.ts`、`src/core/sql-values.ts`、`docs/v2/sql-pg-diff-report.md`；纯逻辑与实际 PG 导入在 `test/sql-pg-diff.test.ts`，JSON 边界在 `test/sql-pg-diff-cases.test.ts`。写差分仍按用例分段设计，尚未回放。

## 2026-12-06：PostgreSQL 编译收尾与应用 SQL 函数

裸数值条件在翻译层比较非零，typeof 按 PG 列类型返回 SQLite 类型名。查询形状函数提供真实 SQL 实现，Unicode 类展开保留应用契约；URL 两个函数依赖 WHATWG URL，列为应用/驱动能力。miss 分组补空间与用户，itemRuns 聚合 via 明确 item 优先。先读 `src/core/sql-dialect/index.ts`、`compat.sql` 和 `docs/v2/external-services.md` 第三轮编译收尾；SQLite 等价与真实 PG 函数测试在 `test/sql-source-equivalence.test.ts`、`test/sql-pg-check.test.ts`。

## 2026-12-06：豆包 L3 按角色和工作区授予 Git 权限

- **只读阶段**：设计、编码前检查和评审只拿 clone/fetch 票，推送被拒绝。coder 或允许写入的编码角色才拿写票，连接提示按本轮角色的工具交结果。
- **工作区条件**：本轮恰好绑定一个仓库工作区才开交换仓库。无工作区的拆需求、方案评估只用云端工具；需要本机目录却未绑定工作区时留在本机。派活、开仓库和重启清理共用工作区解析。
- **读代码**：从 `src/agents/runner.ts` 的 `cloudWorkspace` 和 `cloudGit` 读起，再看 `run-git.ts` 的 `runGitWorktrees`、`cloud-tools.ts` 的连接提示；回归在 `test/doubao-cloud-p3.test.ts`。

## 2026-12-06：豆包 L3 接编码和评审，导回与重启接续

- **运行**：单仓库编码用写票，评审用只读票。连接提示提供版本固定的凭据助手与独立身份头。L3 默认类别增加编码和评审，显式类别优先；Git 关闭和多仓库交办留在本机。
- **交付**：调用 `finish_task` 前先 push，工具桥导回后再归属提交和验证。轮次结束也导回；工作区脏、分叉或切分支时将提交保存在 `omem-cloud/<运行>`，报告原因。沙箱测试标为参考，宿主继续跑检查、交评审，origin 推送仍由本人确认。
- **接续**：保存原票哈希与作用域，重启时保留交换仓库。按原会话与回复 ID 接续，总时限不重置；并行评审共用仓库直到各轮都结束。未保存工具票的旧轮次直接续读，之后开启云端工具也不为旧回复补发票。
- **读代码**：从 `src/agents/runner.ts` 的资格过滤和 `cloudGit` 读起，再看 `cloud-tools.ts` 的 `cloudTurn`、`run-git.ts` 的导回和关闭、`dispatch.ts` 的原回复接续。`test/doubao-cloud-p3.test.ts` 覆盖角色选型、假 OpenAPI、Git 和工具交结果。

## 2026-12-06：豆包 OpenAPI L3 环境与 Git 往返探测

- **升级判定**：L2 后核对 npx、公开 npm CLI 的输出，再用短时写票和插件身份访问独立临时交换仓库。宿主核对新增提交、一次性文件内容和作者，成功记 L3，确认后生效。
- **清理与边界**：探测不使用真实仓库，成功和失败都撤票、删除临时仓库。L3 沿用 L2 的角色工具和独立身份校验，确认说明写明代码进入云端、推回后宿主检查评审、origin 仍由本人确认。
- **读代码**：从 `src/agents/cloud-probe.ts` 的 `probeCloud` 开始，再看 `cloud-tools.ts` 的探测票与 `run-git.ts` 的临时仓库；用例在 `test/doubao-cloud-p3.test.ts`。

## 2026-12-06：评审换“不同家”模型时不带它不支持的思考强度

评审为了和编码错开模型族，会从轮换或候选里挑另一个模型（`review-chain.ts` 的 `crossFamilyExecution`）。原来照搬那一项写的思考强度，换到的模型检测结果里没有这一档时，运行在开始前就被拒（“思考强度 high 不适用于该模型”），评审项自动重试一次仍失败。现在按这个模型检测到的档位核对：没有这一档、或检测到它一档都没有时用模型默认。没检测过的照旧。回归在 `test/review-cross-family.test.ts`。

## 2026-12-06：Pair 四种的网页（设置、回答小字、运行页、数据页）

- **一张设置卡**：设置 → 自检与复盘 的 Pair 卡（`set-pairing`）先选关 / 省 / 稳 / 自定义，再列帮查、交卷检查、盯着、双答各一行开关，细项折在每行下面。固定档时帮查和检查的开关只显示由档决定，盯着和双答不在任何档里，只在自定义可开。前三种链到 Agent 页的 `pair-scout` / `pair-checker` / `pair-watcher`，双答的第二答 AI 在细项里选（自动、AI 组、指定一个）。
- **保存**：每次带整个 `pairing` 和明确的 `preset`（`web/src/lib/pairing.ts` 的 `pairingChange`）；`test/web-pairing.test.ts` 把请求过一遍 `settingsPatch` 和配置校验，核对档位与开关。
- **回答小字**：用消息 `meta.pairing.line`（服务端 `pairingLine` 拼的），旧消息网页照同样规则拼，测试逐例比对。只有一种出声时链到那个 Pair 运行，几种同时出声链到主轮；任一 Pair 子运行结束时问答页重读消息。补答消息标“Pair 之后补的”或“Pair 复核后的更正”。
- **运行页**：`PairCheckSummary`（五项、缺口、依据、要紧程度、补答结果）、`PairWatchSummary`（第几次、信号、结论、建议、送达、本人选择）、`PairDoubleSummary`（结果、五个数、第二答 AI、等待，主轮 / 第二答 / 合成互链）；“后续任务”里每种 Pair 子运行写中文名，合成写“Pair 双答合成”。
- **数据页**：`PairingInsights` 改成“Pair”一块，帮查、交卷检查、盯着、双答各一部分，用量缺报单列。
- **名称**：网页从 `/api/pairing/display` 取名称，取不到用同一套默认值（测试核对与 `PAIR_LABELS` 一致）。演示数据（`scripts/doc-screens.ts`）加了检查、盯着、双答的对话和月度统计，新截图 `runs-pair-check`、`runs-pair-watch`、`runs-pair-double`。

较早记录续见 [[reference/changes-2026-12-05-second-half]]。

## 2026-12-06：交付窗口的八个运行固定按首次推送代表截断

- **改了什么**：补十个运行、每运行两条推送且首次/末次 id 顺序相反的回归，固定按窗口内首次推送代表 id 倒序列出八个运行。文档说明旧 DISTINCT 代表行依赖执行计划，超过八个运行时成员可能不同；确定语义只影响对账报告的截断展示。
- **从哪读起**：`test/sql-source-equivalence.test.ts` 的 delivery 边界用例、`docs/v2/external-services.md` 的源语句表；查询在 `src/flows/delivery.ts`。

## 2026-12-06：SQL 录制复用清单分类

- **改了什么**：recordedEntry 共用 sql-inventory 的 kindOf，识别 WITH 外层 DML 和 pragma。18 条录制 WITH 进入候选，排除范围外后的录制候选分母 304 → 322；输出 SQL 与检查类别相同。合并后的清单为 5,580，基线重生成至结构版本 258，690 个对象安装成功。
- **从哪读起**：`scripts/sql-inventory.ts`、`scripts/sql-record-check.ts`、`test/sql-record-check.test.ts`；分母对照在 `docs/v2/external-services.md`，全量结果在 `sql-pg-report.md`。

## 2026-12-06：数据库通用化第二轮实测与接入设计

- **结果**：正式基线 686 个对象安装零错误。5,536 执行点中静态编译通过 4,485，剩 1 条应用函数缺失；历史迁移 267、脚本实执行 2。三批测试 227 用例通过，动态覆盖 202/573，新完整 SQL 范围内通过 300/320，剩整数条件、附件类型与动态分组 20 条。
- **从哪读起**：`docs/v2/sql-pg-report.md` 与 `sql-pg-uncovered.md`；表结构选择、差分执行通道/种子/比较方式和 MySQL 后续在 external-services.md。服务继续只用 SQLite。

## 2026-12-06：SQL 录制与动态语句检查

- **改了什么**：数据库入口增加默认关闭的 OMEM_SQL_RECORD，只写去重 SQL 文本和仓库内调用位置；检查器接受 --record，增量检查完整 SQL，区分位置确认/骨架估计，输出全部未覆盖点。
- **从哪读起**：`src/core/sql-record.ts`、`scripts/sql-record-check.ts`、`scripts/sql-pg-check.ts`；用法与误差在 external-services.md，回归在 `test/db-entry.test.ts`、`test/sql-record-check.test.ts`。

## 2026-12-06：PostgreSQL 静态 SQL 类型与脚本检查

- **改了什么**：JSON 数值、绑定值编码、动态路径、布尔聚合、NULL 传播和目录查询补规则；历史迁移由基线替代，运行脚本在隔离 schema 实执行。14 处源语句补 SQLite 改前/改后对照。
- **从哪读起**：`src/core/sql-dialect/index.ts`、`compat.sql`、`scripts/sql-pg-check.ts`；源语句逐项清单和参数约定在 external-services.md 第 2 步第二轮，回归在 `test/sql-source-equivalence.test.ts`。

## 2026-12-06：PostgreSQL 普通表正式基线

- **改了什么**：从完整迁移库元数据生成 schema/postgres 的建表、兼容函数和延后对象清单。JSON/时间保持 text，整数与整数布尔保持 bigint，隐含 rowid 带唯一索引；随机默认值使用 122 位熵的 UUID。80 个触发器和 4 张 FTS 定义注明职责和模块。
- **从哪读起**：`scripts/sql-pg-schema.ts`、`schema/postgres/`；取舍和启动版本核对设计在 `docs/v2/external-services.md` 第 3 步。测试逐字节重生成，有 PG 时从空库安装。

## 2026-12-06：Pair 云端第二答按目录校验严格模型与强度

- **请求前校验**：豆包 OpenAPI 构造请求前检查 `strictSelection`。严格模型不存在或目录不支持指定强度时直接报错，普通调用仍省略不支持的强度。
- **回退第一答**：云端第二答无法满足强度时记 `second-failed`，不创建合成运行，只发第一答并带回退小字。具体错误进入第二答运行和双答记录的 `detail`。
- **从哪里读**：请求校验在 `src/agents/doubao.ts`；回退沿用 `pair-double.ts`。`test/doubao.test.ts` 覆盖创建和续接边界、正常严格调用与非严格兼容，`test/pair-double.test.ts` 用 OpenAPI 假客户端核对完整双答回退。

## 2026-12-06：Pair 第二答锁定模型，合成按实际厂商核对

- **指定模型不可用时退回第一答**：第二答在 `runRole` 请求生成边界传入模型和思考强度约束。后端只提供同一家模型时按第二答失败处理，回答下说明回退原因。
- **实际模型进入记录**：后台运行与普通回答将后端确认的模型回填到运行 AI；第二答成功后同步 `pair_doubles.second_ai` 和摘要。合成前按两边实际模型核对厂商，同一家或厂商未知时只发第一答。会话状态保存确认的模型，输入名称和后端 id 不同也能续用原会话。
- **从哪里读**：请求与回填在 `src/agents/runner.ts`、`sessions.ts`；第二答约束、记录和合成核对在 `pair-double.ts`。回归见 `test/pair-double.test.ts`、`test/backend-fallback.test.ts`，覆盖 config options、旧式模型目录、强度不可用及实际模型 id。

## 2026-12-06：Pair 点名双答后核对分歧，合成一条回答

- **点名与选型**：新增默认关闭的 `pairing.double`，直接问或留下一问；固定预设不含双答。第二答严格来自另一家，自动按同档选，沿用账号、规则、名额和额度判断。
- **时序与权限**：第二答沿用主答角色和技能，在独立会话里只读同一范围、同一提问与历史。主答结束后继续其会话合成；不再起交卷检查，帮查和盯着只跟第一答。失败或超时保留第一答并说明，新轮及 stop 共用取消入口。
- **记录与接口**：本机 `pair_doubles` 留九十天；`pair_merge` 仅给合成轮交摘要，主轮及消息增加 `pairing.double`，显示小字沿用 `pair-labels.ts`。本人统计接口增加 doubles，分别列第二答和合成的用量及缺报，查询在子进程按索引聚合。
- **从哪里读**：起停与发答在 `src/agents/pair-scout.ts`、`pair-double.ts`；点名在 `pair-double-request.ts` 和 `commands.ts`；选型在 `pair-double-ai.ts`；记录在 `pair-doubles.ts`；统计在 `src/insights/pairing.ts`。实际配置、时序、运行和网页字段见 `docs/v2/pairing.md`，验证见 `test/pair-double*.test.ts`。网页和真实模型待验，评测仍为 off/scout。

## 2026-12-06：重探沿用授权 id，保留期间的运行状态

重探结果未变化时沿用已确认记录的 id 和失败计数，运行中的票继续有效。拿到结果后重新读取已确认记录；探测期间身份续期、失败计数或降级等状态已变化时，只保留这次探测记录，不覆盖当前授权。回归覆盖运行跨重探继续调工具，以及重探等待中一次失败和三次失败降级。

## 2026-12-06：重探失败保留授权，变化结果待确认

探测会话失败或缺少所需回调时，保留已确认记录，只保存这次探测并通知下一小时重试。得到的变化结果（包括降级）先待确认；通知说明当前仍生效的级别，确认后再切换。运行中的连续失败与身份到期降级规则沿用原约定。

## 2026-12-06：L1 保留运行票 HTTP 协议

L1 只凭本轮运行票调用配置与角色共有的工具，确认说明沿用“配置内的云端工具”。L2 继续要求独立身份和运行票同人。HTTP 回归里的假模型只用宿主给出的连接，覆盖带头、一次性 URL 和安全凭据通道；不再替模型补身份。

## 2026-12-06：L2 运行票、角色工具和云端只读命令

- **连接和工具**：云端工具和 Git 身份接入点同时校验运行票与独立身份。L2 在提示里给出轻量 CLI 的本轮连接，授予角色工具，间接工具经 omem_call；票在回复与运行事件中打码。身份失败中止工具连接，本轮回到已有材料；同一运行票的失败重试只计一次，其他并发运行的失败不影响去重。
- **派活和记录**：默认类别随用户级别变化，cloudCommands 只把已探测命令计入只读候选。需要命令审批的写操作、编码和评审排除豆包，运行的 output.cloudExecution 供界面显示云端执行说明。
- **接口与验证**：Agent 页的身份确认、环境和运行页标记字段写在 `docs/v2/external-access.md`，设计稿第 8 节已标记第 2 期完成。CLI 回归隔离外部运行连接，缺创建者授权按现有清理队列验证。从 `src/agents/cloud-tools.ts`、`capabilities.ts`、`backend-eligibility.ts` 和 `dispatch.ts` 读起。

## 2026-12-06：豆包按人分级探测

环境和工具连通性以宿主收到的回调为准；环境中的命令名按本次插件声明校验。每个插件身份用一次性 whoami ID，与豆包令牌实际主人核对。探测结果和已确认结果分别按后端、用户保存；记录来源、凭据到期、环境与失败原因。本人或成员自己确认后生效，三轮绑定失败或过期降一级，每周重探只在变化时通知。成员接口为 `/api/me/cloud-tools` 及其 probe、probe/confirm；本人管理接口可带 userId。从 `src/agents/cloud-probe.ts` 读起。

## 2026-12-06：云端身份声明与 whoami

插件用 `cloudIdentity` 声明沙箱凭据命令、authenticator 和待探测命令名。完整和轻量 CLI 共用 `omem whoami`，宿主返回并审计用户、来源与到期时间，一次性 ID 仅用于对应探测。运行票由 CLI 的 `x-omem-run-ticket` 单独携带。从 `src/auth/cloud-identity.ts`、`src/remote-commands.ts` 与 `src/plugins/registry.ts` 读起。

## 2026-12-06：引用锚第 4 期，补建已有材料的锚

第 1 期以前写下的材料没有锚，失效的评审意见和方案引用点开就是“原件不存在”。新的后台任务 `src/sources/cite-backfill.ts` 按评审意见、方案各版、记忆、画像、整理结果、页面的顺序逐条补：已有锚的跳过，每条和进度（`kv` 的 `cite_anchors_backfill`）同一个事务，按约 150 ms 一片让出主线程，重启接着走。服务启动一分钟后，从没跑完就自动开始或继续；本人用 `GET` / `POST /api/cite-anchors/backfill` 看报告、再跑。

- **代码引用按当时的提交**：仓库自己的文件，取材料写下时主干第一父历史上最后一个提交，读那时的被引行建锚，再在现在的文件里定位；行号移位和段落改动第一次有了实际统计（报告里的 `drift`）。读不到就按现在的文本建。非代码原件按现在的段落建，`same`。
- **补回失效引用**：评审意见和方案引用的副本已不在时，从墓碑、运行记录里 `read_source` 的标题行和检索结果、或评审意见的 `file_path` 找到路径和仓库，从运行记录印的分支索引提交、`reviewed_head`、交办的 `reviewHeads` 读回原文，建 `gone` 锚。补不回的连原因列在报告里（前 200 处）。
- **新列** `cite_anchors.origin`：`backfill` / `git-backfill` / `git-repair`，保存时建的为空。`addAnchor` 多了按旧提交建锚的选项，`backfillHolder`、`addRepairedAnchor` 是补建用的入口。
- 补建出的 `changed` 现状类锚会让页面过期、记忆排进复核、画像记 `stale_at`，第一次跑完后这几类会多一批。设计和报告字段见 `docs/v2/cite-anchors.md` 第 13 节，测试 `test/cite-backfill.test.ts`。

## 2026-12-06：豆包兜底回复按原阶段接回

非 ACP 主后端失败后，备用后端沿用主回答、发出前复核或退回重写的槽，发出前保存实际后端的会话归属。豆包接手后重启，即使主后端恢复或兜底配置变化，也按保存的回复 ID 续读；续聊会话归豆包。

从 `src/agents/sessions.ts` 的非 ACP 兜底调用读起。`test/doubao-restart.test.ts` 用两个 App 覆盖三个槽，检查消息只发一次、原回复续读及会话归属。

## 2026-12-06：引用锚第 3 期，网页上看到原件变了

从材料里打开一处引用时，抽屉把材料带上（`CitationTarget` 的 `holder`：Wiki 页面 `page:<空间>/<路径>`、记忆 `mem:`、方案 `design:<id>@<版本>`、评审意见 `finding:<sync_key>`、整理结果 `sf:`、画像 `pf:`），先按引用的原行号问 `GET /api/sources/:id?holder=` 要 `cite`，再在现在的位置附近读原件。顶部一行状态：挪了位置的说原行号和现在的行号并高亮现在的；记录类改了的默认显示引用时的内容，可切到“现在”；现状类改了的显示现在的内容和引用时的段落开头；删了的显示引用时的内容。原件已被清掉时只显示存下的那段。`Markdown`、`RichText`、`MemoryText` 多了 `holder` 属性，`refAction` 多了第三个参数。记忆列表、方案列表和详情、评审意见上，有引用改了或删了的条目带“引用已变”（`CiteMark`，数据来自新接口 `GET /api/cite-anchors/summary?holders=`，只数本人能读原件的空间，一次一条查询）。设置 → 检索与记忆 多了“引用”卡，选代码引用存原文还是记 Git 引用。从 `web/src/lib/cite-state.ts`、`web/src/lib/cite-marks.ts` 读起。

## 2026-12-06：引用锚第 2 期，页面、记忆、画像跟着被引段落复查

- **Wiki 过期看被引的那几行**：以前页面引用的原件整份哈希一变就过期，大文件、大文档随便改一处，引用它的页面全要巡检。现在有锚的引用只在被引段落改了（`changed`）或原件删了（`gone`）时才算，只挪了位置不算；没有锚的引用（整篇引用、旧页面）仍比哈希。巡检任务里每个过期页面下列出变了的引用：引用时的段落和现在这几行。`confirm_page` 和重写页面会对改过的段落重新建锚。判断写在 `wiki/store.ts` 的 `citeStale`，`listPages`、`pageContext`、`staleDetail` 和 `jobs.ts` 的 `stalePages` 共用。
- **记忆复查**：复核过的有效记忆，引用的代码或文档段落后来改了或删了，由每小时的 memory-review 调度排进复核（`citedForReview`），24 小时最多 `memory.review.citedPerDay` 条（默认 20），挑中的 id 记在运行的 `input.cited`。复核员看到引用时和现在的内容，照旧 keep / rewrite / retract；keep 后重新建锚，rewrite 走 supersede。
- **画像**：锚变成 `changed` / `gone` 的画像事实当场记 `stale_at`，`read_profile` 默认不给；同一条再交一次时清掉并重新建锚。
- 设计和出入见 `docs/v2/cite-anchors.md` 第 11 节，测试 `test/cite-followups.test.ts`。

## 2026-12-06：`omem doubao login` 改名 `omem doubao auth`

这条命令经飞书机器人应用（默认主机器人，`--app` 换别的）拿本人的用户令牌，让豆包 OpenAPI 以本人身份跑，和豆包命令行自己的 `doubao login` 无关。旧名不保留。提示文字、文档和测试一起改了；`src/agents/doubao-cli.ts` 里的 `doubao login` 是豆包命令行自己的命令，没动。

## 2026-12-06：引用锚，原件变了以后引用跟着走

材料里的 `src:<id>#L起-L止` 以前只按写下时的行号存，原件前面加几行就指错地方，交办工作区索引一删评审意见的引用就打不开。现在页面、记忆、画像、方案各版、评审意见、整理结果保存时，宿主把每处带行号的引用记进 `cite_anchors`：段落开头和哈希、代码来自哪次提交；记录类（方案、评审意见、整理结果）还存引用时的原文（每处最多 8 KB），或在本人选了 `citations.codeSnapshot = "git"` 时记 `git:<提交>:<路径>` 并在仓库建 `refs/omem/cited/<提交>`（核对不上就退回存原文）。原件更新时只对有锚的原件重新定位，删除标 gone，重复合并时锚跟到留下的那份。材料正文不改：`read_page`、`read_design`、`read_findings`、`read_profile`、`recall` 和评审意见进提示词时把引用换成现在的行号，标“原件已改 / 原件已删”；`read_source` 的 `as_cited` 读引用时的内容；`GET /api/sources/:id?holder=` 返回 `cite`。聊天类原件不建锚。从 `src/sources/cite-anchors.ts` 读起，设计和本人的决定在 `docs/v2/cite-anchors.md`，回归在 `test/cite-anchors.test.ts`。

## 2026-12-06：评审可以只放进本人沙箱；评审能写被 Git 忽略的文件；卡在工具调用上不算后端故障

起因：评审阶段的后端没有完全访问，在自己的沙箱里跑 vitest 时写不了 `node_modules/.vite-temp`（只读文件系统），于是申请跳出沙箱。有的后端先把这类申请交给本机用户配置的 hook（桌面上的审批面板），omem 收不到，没人点就一直等，直到 600 秒空闲时限把它停掉，还把这个后端记成“刚出故障”，15 分钟内别的运行都绕开它。改了三处：

- 沙箱按运行类型放行时，交办的评审项和评审负责人算 `review`（`runner.ts` 的 `sandboxKind`），`agents.ownSandbox.includeKinds` 里只放 `review` 就能让评审进沙箱、编码留在外面；配合 `agents.fullAccess = "sandboxed"`，评审在沙箱里用后端的完全访问，不再申请跳出沙箱。后端自己的 hook 不动。
- 评审在沙箱里只读挂载工作树时，被 Git 忽略的目录挂成可写（`workspaces.ts` 的 `ignoredDirs` 用 `git ls-files --others --ignored --directory` 列出，链接进来的按它指向的目录；`own-sandbox.ts` 的 `ownMounts` 让它们越过“只读优先”，但不会是 HOME、数据目录、`/` 或隐藏目录）。没有这一条，HOME 没有写时复制层的机器上，链到主检出的 `node_modules` 在沙箱里仍然只读，vitest 一样写不了 `.vite-temp`。
- 不能改工作区的运行经 ACP 申请改被 Git 忽略的文件时放行（`acp-permission.ts` 的 `ignoredByGit`：从最近的现有目录找仓库，跨过链接进来的目录，按第一个被忽略的目录算；被跟踪的文件即使匹配忽略规则也不算）。评审说明改成“被 Git 跟踪的不改，被忽略的可以写”（`review-chain.ts`）。
- ACP 会话停在一个开始了、没结束的工具调用里超过空闲时限时，报错写出调用名（`acp.ts` 的 `inTool`），`noteBreakdown` 照样换后端，但不记“刚出故障”。回归在 `test/stall.test.ts`、`test/acp-permission.test.ts`、`test/own-run.test.ts`。

## 2026-12-06：豆包权限缺哪几项、一次申请的链接

- **命令行**：`checkDoubaoApp` 除了必需的三项（`missing`），还列出应用没开通的可选豆包权限（`optional`：读模型、项目、附件、会话列表等），有缺的就给 `applyLink`：开发者后台一次申请全部缺项（用户身份，`larkScopeLink(..., "user")`）。`omem doubao status` 和 `omem doubao login` 把它们打出来。
- **设置页**：设置 → 飞书 → 机器人权限与事件，“成员连接飞书”一行缺权限时，显示接口早就返回的 `members.link`（“在开发者后台申请这些权限”）。豆包云端 AI 是成员可开的功能，它的权限在这一行里一起算。
- **从哪读起**：`src/agents/doubao.ts` 的 `checkDoubaoApp`、`src/cli-main.ts` 的 `doubao status`、`web/src/views/settings/Lark.vue`；测试在 `test/doubao.test.ts` 的“reports which app has the doubao user scopes”。

## 2026-12-06：分支合进基线后，分支索引里的副本变成仓库文件的别名

方案、记忆、评审意见可能引用分支索引（`br-…`）里的文件。以前分支合并后，刷新时这些文件和基线没有差别，副本被直接删掉，引用就成了“原件不存在”。现在分支的提交已在基线上时，刷新和删除索引都改由 `retireCopies` 把副本并进仓库同路径的文件（`mergeSources`）：指向它的行和标注移过去，旧 id 记成别名（`reason = 'branch-merged'`，`detail` 带副本读自的提交）。没合并的分支、交办工作区索引照旧直接删。从 `src/agents/worktree-index.ts` 的 `retireCopies`、`mergedRepo` 读起，设计在 `docs/v2/code-index.md` 第 5 节，回归在 `test/branch-review.test.ts`。

## 2026-12-06：结束长任务后的新调研正常交回，满 30 轮的报告交给跟进助手

报告交回只在目标为 Agent 续轮、发起运行带 longTaskId 时检查该长任务。旧任务结束或完成后，同话题里的普通提问和新交办仍沿自己的目标交回，不再通过会话或父运行误认旧任务。旧任务原先等待的报告仍作废交回并保留。

工作满 30 轮或其他续轮错误时，先回滚本次续轮，再将报告链接和停止原因交给跟进助手；没有跟进长任务时交回工作发起会话。交付成功后退出交回队列，其他交付异常沿用逐条隔离与 60 秒重试。

从 `src/web/research.ts` 的 wakeResult 与 pollWebResearch 读起；回归在 `test/researcher.test.ts`，包含真实结束接口、同话题新问答与新交办、实际 30 轮和失败续轮回滚。接口字段沿用现有任务列表与详情，见 `docs/v2/web-research.md` 的“网页接入清单”。

## 2026-12-06：交办活动页不再列“0 步”的会话

宿主给选 AI、等模型空位、已连接这类准备行打了会话的标签，所以会话卡在调用第一个工具之前时（豆包超时、排队时被取消、角色文件出错、重启），活动页会多出一行“0 步”。现在这样的行写“准备中”（这一段还在跑）、“没调用工具”（交了结论或写了文字）或“没开始干活”，后面跟它最后一条准备行，清理后端会话的行不算在内。宿主记录 omem 工具调用的 `tool-call` 事件也带 `phase`（start / end），之前被当成两行没有名字的会话，现在不算会话；需求拆分会话显示中文名。改动在 `web/src/components/RoundPhases.vue` 和 `web/src/lib/round-phases.ts` 的 `sessionOf`，回归在 `test/web-code-work.test.ts`。

## 2026-12-06：`web_read` 的宿主抓取只读公网地址

没有正文提供方时 `web_read` 由宿主直接抓取，成员默认也能用。现在先解析域名，解析到本机、内网、云元数据等保留地址就拒绝，重定向改为逐跳跟随并重新检查，避免借它读到本机的 omem 接口或局域网服务。内网页面照旧用 `import_url` 或浏览器工具（`import_url` 的抓取没有加这道检查）。从 `src/web/http.ts` 的 `publicFetch` 读起，回归在 `test/web-search.test.ts`。

## 2026-12-06：结束调研长任务后作废报告交回，其他报告继续交付

结果交回入口先检查接收长任务。已结束或完成时，记录作废时间与原因，保留报告，不再排工作续轮或唤醒跟进助手，也不再计入长任务的在做项。其他交回异常按记录隔离，回滚本条唤醒，登记错误与 60 秒后的重试时间；旧记录等待重试期间，后面的报告继续交回。

从 `src/web/research.ts`、`src/core/db.ts` 的最后一条迁移和 `src/agents/supervisor.ts` 的在做项查询读起。任务列表与详情接口新增 `deliveryCancelledAt`、`deliveryError`、`nextDeliveryAt`，含义见 `docs/v2/web-research.md`。回归在 `test/researcher.test.ts` 使用真实结束接口，在 `test/web-research.test.ts` 覆盖四条交回失败、重启恢复与重试。

## 2026-12-05：收尾提交保留编码 Agent 的新测试

从 `src/agents/code-branch.ts` 的 `roundCommitFiles` 和 `src/agents/code.ts` 的检查前路径快照读起。检查前已存在的未跟踪文件纳入本轮提交，包含编码 Agent 新写但未暂存的测试。`.review-tmp/` 始终排除，检查后出现的文件即使已暂存也留在工作区，状态列出留下的路径。

`test/review-restart.test.ts` 验证新测试进入提交、检查前后的临时目录都排除，以及检查后已暂存的临时测试撤出暂存区并留在工作区。

## 2026-12-05：恢复查询使用普通 SQL 候选

从 `src/agents/code-helpers.ts`、`code-overlap.ts`、`jobs.ts`、`session-cleanup.ts` 读起。助手、未完成复看、Wiki 写作查重及豆包待完成会话保护先查有上限的候选，再在 JavaScript 中比对 JSON。移除重启功能新增的四处 `json_extract` 和一处 `json_each`，保留 SQL 清单基线；助手恢复直接读取运行列表，避免逐条查库。

`test/sql-inventory.test.ts` 检查 SQLite 写法计数；`test/doubao-restart.test.ts` 用两个 App 验证待完成会话保留、已完成及无关会话清理，运行结束后释放原会话。

## 2026-12-05：写作、抽检和对话保留完成阶段

从 `src/agents/stage-results.ts`、`jobs.ts`、`src/wiki/verify.ts` 读起。通用角色批次、初稿、每轮核对及修改保存结果；逐页核查使用独立槽。Wiki 计划和沉淀批次按子运行查重，抽检保存样本、逐页结论和修改批次。梦中整理、工作近况与档案复盘保留准备材料，避免游标推进后跳过原批次。

对话保存回答及最终投递结果，发出前复核保存待完成的提示，回复校验被重启打断时继续该轮；每个阶段用独立槽。流程阶段及试验已经在宿主或云端执行时保留准入。测试从 `test/wiki-restart.test.ts`、`test/answer-restart.test.ts`、`test/agent-host.test.ts` 读起。`docs/v2/restart-hold.md` 的恢复表覆盖 `run-classes.ts` 全部类型，列出脚本、同步请教、搭档和内部评测仍需补的交接协议。

## 2026-12-05：编码评审保留完成的阶段，接回不提交临时文件

从 `src/agents/code-loop.ts` 的 `stageReview`、`review-chain.ts` 的 `reviewRound` 读起。计划按检查点和全部仓库提交保存，同轮已交结论与需求拆分沿用；汇总单独接回，状态写出保留与重跑的检查。提交变化时重新评审，明确重跑某项后重新汇总。

`code.ts` 在检查前捕获待提交路径，`code-branch.ts` 收尾排除 `.review-tmp/` 与未归属的新测试；已经写完代码的恢复不自动提交剩余改动。`code-helpers.ts` 保存助手的上下文与工作树，父轮按子运行接回助手和交付状态。两个 App 的阶段恢复、暂存临时文件及助手原进程接回分别在 `test/review-restart.test.ts`、`test/helper-restart.test.ts`。

## 2026-12-05：接回运行保留原 AI，出网代理和会话接入宿主

从 `src/agents/runner.ts` 的 `runRoleOnce`、`hosted.ts` 读起。选 AI 前按运行和槽查存活宿主，接回原后端、模型和强度，额度、规则及角色设置只影响新轮次。前台对话使用 `conversation` 槽，后台复用会话每轮更新宿主归属。出网代理移到 `agent-host.ts`，网络连接由宿保持有，判定和审批仍交给 omem；断开期间的新判定等待接回。

API key 后端经宿主代理调用中转，接回时校验并恢复原客户端令牌。豆包 OpenAPI 在 `dispatch.ts` 保存会话、请求及回复 ID，恢复时续读原回复；`doubao.ts` 的 `resumeDoubaoReply` 留给流与轮询改造接入。具体范围及仍需补的 CLI、云端工具授权见 `docs/v2/restart-hold.md`。测试从 `test/agent-host.test.ts`、`test/host-network.test.ts`、`test/doubao-restart.test.ts` 读起。

## 2026-12-05：调研角色与长任务入口

researcher 按 research 技能调查，run_agent 可直接交办这个内置角色，工具与空间继承调用者的范围。/调研 创建长任务和首个调研轮，由既有跟进助手接手；最终报告只交回发起会话一次。异步服务交回时续原角色，保留权限范围，创建续轮才登记工作轮数。工作轮数或时长耗尽时，报告链接和停止原因持久交给跟进助手，由它汇总结果或申请预算；暂停期间保留结果。外部任务交回后退出在做项统计。报告链接使用网页的 hash 路由。

从 `roles/researcher.md`、`src/web/command.ts`、`src/agents/jobs.ts` 读起；最终交回在 `src/agents/supervisor-report.ts`。网页设置、用量、任务详情与运行事件的字段在 `docs/v2/web-research.md` 的“网页接入清单”。回归见 `test/researcher.test.ts`、`test/web-research.test.ts` 和指令预算测试。

## 2026-12-05：异步深度调研与恢复轮询

web_research 接入四家提供方，任务编号与预算预留先落本机表。按索引每批最多 4 条轮询，重启后接着查；报告按固定 work/research 路径写原件，完成、失败、超时都交回发起会话或运行。工作空间与发起会话可不同：分别核验报告编辑权限、原运行和原会话的用户及访问范围。结果交回与标记在事务中登记，失败可重试。Gemini 复用 AI 提供方里的 Google 密钥。

先读 `src/web/research.ts`，官方契约在 `src/web/providers/`，预算和接口见 `docs/v2/web-research.md`。Exa 用当前 Agent Runs 与固定 effort；Tavily 用最高 credits 预留。Gemini 按 $5 估算，实际账单可能更高。测试从 `test/web-research-providers.test.ts`、`test/web-research.test.ts` 读起。

## 2026-12-05：外部搜索与读取第 1 期

新增六个公开提供方适配器和 web_search / web_read。搜索按用途顺序选择，网络、限流、额度错误换下一个；明确指定时只调用它。拦词先拒绝，访客拿不到工具，成员按设置裁剪。正文上限 60,000 字符，没有正文提供方时复用 HTML 提取，不入库。

设置与密钥 API 只给本人，密钥存 secrets；用量按 UTC 预留，本机次数和估算花费记录在 web_usage，运行记录增加 web 事件。先读 `src/web/service.ts`、`src/web/providers/`、`src/web/routes.ts`，接口与边界见 `docs/v2/web-research.md`。测试从 `test/web-providers.test.ts`、`test/web-search.test.ts` 读起。

## 清理豆包选型计数临时测试（2026-12-06）

- **测试清理**：删除 `test/tmp-eligibility-count.test.ts`，移除重复场景和调试输出。
- **从哪读起**：`test/choose-ai.test.ts`；常设用例覆盖未授权豆包被跳过后，本机候选顺序与授权提示保持正确。

## AI 组选型保留豆包授权提示（2026-12-05）

- **资格检查**：组成员先经过统一资格判断，再过滤可用性；豆包未授权或关闭功能时，选型记录的 `excluded` 保留授权原因。旧候选列表的预过滤原因也写入同一记录。
- **候选顺序**：可用后端沿用组内原有排序。
- **从哪读起**：`src/agents/choose-ai.ts`；常设回归在 `test/choose-ai.test.ts`，覆盖写作组无令牌、功能关闭和旧候选预过滤。

## 选型记录保留候选跳过的实际原因（2026-12-05）

- **原因**：类别限制、豆包未授权和策略限制沿用资格判断的说明，只有工具约束失败时写“本次任务需要 omem 工具”。当前后端也用同一判断记录原因。
- **预过滤**：没有豆包授权的候选在可用性过滤时留下授权原因，选型记录的 `left` 可以看到。
- **从哪读起**：`src/agents/choose-ai.ts`；回归在 `test/choose-ai.test.ts`。

## 豆包资格断言归入常设测试（2026-12-05）

- **策略范围**：`replay-arm`、`eval-arm` 不带策略范围的断言归入 `test/policy-routing.test.ts`。
- **类别资格**：默认类别拦下豆包、对话类别放行的断言归入 `test/doubao-auth.test.ts` 的类别用例。断言内容沿用原值，删除临时测试文件。

## 豆包 OpenAPI 长运行恢复与产物元数据（2026-12-05）

- **恢复**：回复流按最后 SSE ID 重连，最多五次，失败后每十五秒读取消息。无帧时先查会话状态，仍在生成则继续；后端档案的 `runTimeoutMs` 未设置时为两小时。
- **冲突**：409 先核对清理账本里的上一轮回复和运行身份；本运行的旧回复先等待，十分钟后中断再发，其他运行的冲突作为可重试错误。
- **产物**：正文保留链接，审计写入 `doubao.artifact` 元数据，运行详情 `cloudArtifacts` 按索引返回最多 200 条。界面展示另行实现。
- **从哪读起**：`src/agents/doubao.ts`、`src/server/http.ts`；测试 `test/doubao.test.ts`。一期实现见 `docs/v2/doubao-cloud-backend.md` 第 8 节。

## 豆包云端按人授权和按类别派活（2026-12-05）

- **授权**：账号页新增豆包云端 AI，申请对应权限。运行使用记录里的用户身份；成员只用自己的连接，本人优先独立豆包令牌。访客和无授权者跳过豆包。清理账本保存用户，恢复删除也按创建者令牌执行。
- **派活**：后端 `allowClasses` 校验已知类别，豆包默认对话、写作、Wiki 巡检、日常整理。自动候选、点名和后备共用硬约束；档案 `cloud: false` 排除云端。角色 AI 组按运行用户检查可用性，成员的云端授权不要求本机沙箱。策略接口带有效类别和默认标记。
- **从哪读起**：`src/agents/doubao-auth.ts`、`backend-eligibility.ts`；路由在 `choose-ai.ts`、`runner.ts`、`sessions.ts`。

## 豆包 OpenAPI 可选模型、项目和提示附件（2026-12-05）

- **模型**：后端探测返回模型 ID、名称和各模型的思考强度，按令牌主人与应用缓存十分钟。新建与续接传指定模型，强度只传接口列出的值。
- **会话**：标题截到 60 字，默认放进 omem 项目；`agents.doubao.project` 为空时不放项目。项目 ID 保存在本机文件。长提示上传 Markdown，消息仅留附件和一句阅读说明。
- **从哪读起**：`src/agents/doubao.ts`、`src/agents/probe.ts`；回归在 `test/doubao.test.ts`。

## 2026-12-06：Pair 建议排队时同步看运行摘要

- **状态回填**：看运行结束后本人选“照建议改”，建议登记 steering 时立即回填子运行摘要为 queued；确认送达再写 delivered 与送达时间。两个状态沿用同一摘要入口，等待下一次工具返回时摘要与表记录一致。
- **验证与入口**：从 `src/agents/pair-watch.ts` 的 `nudge` 与 `saveLook` 读起。`test/pair-watch.test.ts` 用假 ACP 禁用即时 steering，覆盖看先结束、本人再选择，核对工具调用前后两处状态与送达结果。

## 2026-12-06：Pair 按实际工具归一包装调用

- **调用计数与信号**：`omem_call` 的 ACP 包装事件和宿主实际工具事件在内存入口统一身份与内层参数，再合并成一次调用。调用 id 和晚到参数更新继续保留，连续四次同工具同参数可产生重复信号。
- **验证与入口**：从 `src/agents/pair-signals.ts` 的 `toolInput` 与事件合并读起。`test/pair-watch-signals.test.ts` 覆盖两路开始和完成顺序、直接与 MCP 包装参数、参数晚到；实时投影不查历史、不起计时器、不保留参数原值。

## 2026-12-06：Pair 第一次看完后按后续间隔调度

- **调度**：第一次看完后，工作轮继续调用工具或更新计划，下次定时只排到上次起看加 `everyMinutes`。首次门槛和提前信号仅参与第一次调度，避免重排到已经过去的首次时间。
- **验证与入口**：`test/pair-watch.test.ts` 用假 ACP 覆盖工具开始、结束和计划更新后的间隔；手动时钟持续执行到期回调并识别同一时间的重复重排。从 `src/agents/pair-watch.ts` 的 `tick` 读起。

## 2026-12-05：Pair 在长的普通回答里看进展

- **触发与出手**：默认关。时间、工具数或内存信号起短的只读 `pair-watch`，提前信号最早 2 分钟；正常只记录，具体建议经 steering 送达，一轮最多两条自动建议且中间另看一次。允许问本人时通知选继续、照建议改或停下，结束会取消看与旧按钮。
- **模型与记录**：角色与 AI 规则优先，否则找确认同档或更强、优先不同厂商的 AI；名额和额度不足跳过，不排队。本机表 `pair_looks` 保留 90 天，和前两种一起清理。固定预设都关盯着，单独开启用 custom 或 `/pair 盯着`。
- **接口与前台**：`/api/insights/pairing` 的 `looks` 只给本人，按时间、父轮、记录与用量索引在子进程聚合；缺报单列。前台只加最近一次有结论的看，没盯着计数时不查新表。设置、回答小字、看运行摘要和数据页需网页接字段。
- **从哪里读**：起停在 `src/agents/pair-scout.ts`、`pair-watch.ts`；信号在 `live-progress.ts`、`pair-signals.ts`；AI 与账号在 `pair-watch-ai.ts`；记录在 `pair-looks.ts`，角色在 `roles/pair-watcher.md`。实际配置、命令、时序与界面字段见 `docs/v2/pairing.md`。

## 2026-12-06：rowid 规则说明与直接改写实现一致

- **改了什么**：规则表和报告统一写明“普通表补同名 identity 列；整数主键别名由翻译层改写”，和检查结构中的主键记录及翻译层的读别名改写一致。
- **实测**：合并后的 5,442 个执行点中，PostgreSQL 16.16 预编译通过 4,265，含 899 条语义提醒；无方言候选排除专用操作后通过 3,245/3,267。JSONB 对照仍少通过 47 条，报告日期明确标注 UTC。
- **从哪读起**：`src/core/sql-dialect/index.ts` 的 rowid 项、`docs/v2/sql-pg-report.md` 的规则表；检查由 `scripts/sql-pg-check.ts` 重新生成。

## 2026-12-06：方言测试校验每条规则的目标 SQL

- **改了什么**：42 条逐规则用例增加完整目标 SQL 的记号断言，仅忽略排版空白，保留字符串内容。索引提示的移除同时校验原提示与索引名已消失，注释仍须保留。
- **真实数据库覆盖**：PostgreSQL 集成用例增加 unixepoch、date、json_insert、json_object、json_group_object，分别验证 PREPARE 成功及语义提醒分类。
- **从哪读起**：`test/sql-dialect.test.ts` 的期望 SQL 表与逐规则循环；`test/sql-pg-check.test.ts` 的 additionalRules 样例。
