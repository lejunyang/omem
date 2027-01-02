# 开发细则

`AGENTS.md` 里各条约束背后的做法细节：文件放哪、工具怎么分组、会话和界面怎么验。约束本身以 `AGENTS.md` 为准。

## 1. 仓库里的几类说明

- `src/<层>/<模块>/roles/*.md`：omem 自己调用 Agent 时各角色的工作说明（`src/kernel/agent/roles/_common.md` 是共同部分，含“怎么写记忆”；小节标题下写 `<!-- tools: a b -->` 的只给有其中某个工具的运行，运行场景用 `<!-- when: chat !awareness -->`，词可以是 chat、background、runs.kind 的值、memory-write、awareness、help（能用 `omem_help` 按需读做法）。! 取反，同一行全满足，多行 when 满足任一行，同时仍须满足 tools 和 needs 条件；未知场景词会报错；一行末尾也能带 `<!-- tools: … -->`，只管这一行）；常驻角色在 `src/kernel/agent/role-catalog.ts` 的 `coreRoles` 里登记名称和所属目录，再填分组表，模块角色在模块清单的 `roles` 里登记文件和分组（Agent 页按这个分组列出）。
- `skills/omem/`：omem 工具的使用说明，外部 Agent（`omem mcp` 或 `omem tool`）和 omem 自己的 Agent 共用。`SKILL.md` 只写概览和接入，各类工具的做法在 `references/<说明页>.md`，按 `## ` 小节给出（`src/kernel/tools/help-pages.ts`）：角色说明用节名指过去，节名在所有说明页里不能重复；标题下写 `<!-- groups: a b -->` 的只在这几个分组的说明里出现（`none` 表示只能按节名读），写 `<!-- tools: x -->` 的在看这个工具的参数时一起给（超过 1,600 字的只给节名）。只在少数情形才用到的做法写进说明页，角色说明里留一句“什么时候读哪一节”。工具按用途分组（`src/agents/tool-help.ts` 的 `TOOL_GROUPS`：`read` / `collect` / `curate`、`lark-msg` / `lark-docs` / `lark-capture`……，每组带 `doc` 指向说明页，几组可共用一页）。新工具写在它所属模块自己的 `tools/` 目录里（用 `src/kernel/tools/registry.ts` 的 `moduleDef("<模块>")` 登记，模块的清单写在自己的 `module.ts`（类型 `src/kernel/modules/manifest.ts`）并列进 `src/app/module-list.ts`（清单只引入类型和常量，不静态引入实现），模块的 `tools/index.ts` 列进 `src/app/module-code.ts`，这样工具跟着设置 `modules.disabled` 开关；内核自己的工具用 `def`，空间范围用 `src/kernel/tools/scope.ts`，常驻工具的登记函数按顺序列在 `src/app/agent-tools.ts`，`src/agents/tools.ts` 负责调用和权限检查；`src/loops/uidesign/tools/` 是样例），不要再往 `src/agents/tools.ts` 里加；把旧工具搬出去用 `node scripts/restructure/move-tools.ts`。新增工具必须放进它用途的那一组，没有合适的就新建一组（同时在 `skills/omem/SKILL.md` 的分组表加一行），不要塞进不相干的组；`test/kernel/tools/tool-help.test.ts` 检查每个工具恰好在一组、每组不超过 15 个工具。分组改名或拆分时，同步改内置角色和本人自定义过的角色、档案里的 `group:<旧名>`（保存时不认识的分组会被拒绝）。在对应 reference 里写要点。角色的 `tools:` 可以写 `group:<分组>`（`-<工具>` 排除一个），主助手就是这样写的：放进分组的新工具对它自动可用，本人自定义过的角色也不用再合并工具清单；后台角色仍写精确清单，只给某个角色交结果用的工具放 `ROLE_TOOLS`，不随分组授出；只有几乎每次都用、或某个角色专门用来交结果的工具才加进 `CORE_TOOLS`（直接列出），其余经 `omem_call` 使用，不占上下文；工具不超过 `DIRECT_ALL`（30）个的运行全部直接列出。直接列出的工具里，参数结构特别长又很少用到的在 `brief` 里写要点（`show` 的组件、`ask_user` 的表单），清单上只出现要点，完整写法在 `omem_help(工具名)` 里，参数照常按完整结构检查。后台角色只给它真会用到的工具：调整前可在常驻服务器上按运行类型统计各工具的调用次数（`run_events` 里 `type='tool'`），常年不用的去掉。工具的名字、参数或写入规则变了要同步对应的 reference。
- `skills/library/*`：内置技能（`SKILL.md`，可带 `references/`），启动时播种到数据目录的 `library/_skills`：按技能名补缺的（新版新增的会补进已有数据目录）；已有的按文件跟新版：一个文件还是 omem 写进去的样子（按数据目录的 Git 记录，或等于仓库历史里发过的某一版）就换成新版，改过的文件把新版合进来、保留改动，同一处两边都改了就不动；开发时不要经编辑接口把仓库新版同步进数据目录（会记成本人改的），重启后自然跟上；技能页给改过的内置技能标“内置·已改过”，可点“换成内置新版”。`desktop-control` 教用 ai-auto-desktop（`aad`）操作桌面和浏览器；`aad` 的安装与查找在 `src/core/tools.ts`、`omem setup desktop`。
- `.agents/skills/*`：在本仓库开发时用的技能（`omem-design` 网页约定、`osdk-guide`、`lieflat-less-ai-tone` 中文表达检查）。网页约定变了更新 `omem-design`。
- `CLAUDE.md` 只引入本文件；个人的说明（机器、账号、进行中的事）放 `CLAUDE.local.md`，不进仓库。
- `docs/v2/`：架构（`architecture.md`）、实现状态表（`status.md`）、验收、评测；`.repo-review/wiki/`：本仓库 Wiki（生成内容，新改动先记在 `reference/changes-since-2026-10-13.md` 的最前面；它超过四百行左右时把最早的一批整节移到同目录按时间段命名的归档文件里）。

## 2. Agent 与会话

- 后端优先走 ACP（src/kernel/agent/acp/acp.ts）。各家 Agent 的启动命令在 `src/kernel/agent/backends/catalog.ts`；新增 Agent 只加目录条目，不在运行时按 Agent 名特判。差异按能力处理：session config options 与旧式 `session.models`、resume / load、HTTP 或 stdio MCP、权限模式别名（`pickMode`）。
- `claude-cli` / `codex-cli` 是无 ACP 时的后备，能力是子集。
- 会话（`src/kernel/agent/session/` 的 threads.ts、sessions.ts 和 inbox.ts）：每会话串行、会话间并行；对话与后台任务分开的并发槽；斜杠命令（`src/loops/chat/commands.ts`）不经过模型。改这里要保持 test/threads.test.ts 通过。
- 工具写清楚改不改东西：会写的 `write: true`；只读的 `write: false`，Codex 和 Claude Code 据此把一次回答里的几个查询同时跑；提问、交结果这类两样都不是的不写。直接给主助手哪些、在目录里写出哪些的参数，见 `docs/v2/context/recall.md` 第 6 节。
- 搭档帮查（`src/loops/chat/pair/pair-scout.ts`）默认关，给普通回答补遗漏出处。前台继续接中途的话，跟进继续管长任务，彼此独立。配置、会话命令和两种发法见 `docs/v2/loops/pairing.md`。

## 3. 界面

- Vue 3 + TypeScript，在 `web/`。公共样式与 token 在 `web/src/styles.css`（浅色/深色），公共组件在 `web/src/ui/`。各模块把页面、专用组件和前端库放在 `web/src/modules/<模块>/{views,components,lib}/`，设计约定见 `.agents/skills/omem-design`。
- 阅读优先：正文限宽、标题衬线、引用贴近论断。引用统一走 CitationDrawer（逐层返回，Esc 退一层，关闭归还焦点）。
- 采集来的内容一律经 DOMPurify；不直接 v-html 原始 HTML。
- 列表和长文本可能很大：超过几百行的用 `ui/VirtualList`（动态行高，跟随最近的滚动容器）；加载中用 `ui/Skeleton`，不要让“加载中”看起来像“没有数据”。
- 不用原生 select / checkbox / radio / datetime-local / confirm / prompt：用 `ui/UiSelect`、`UiCheckbox`（含 switch）、`UiSegmented`、`UiDateTime` 和 `lib/dialog` 的 `confirmDialog` / `promptDialog`。
- 改界面后用 `node scripts/screens.ts <url> <dir>` 截 1440 与 390 宽度检查（对着 `node scripts/doc-screens.ts --serve` 的演示数据，`ROUTES` 指定页面）：它会列出超出视口、伸出自己的框、被裁掉又不是省略号的元素（选择器路径和像素），有就失败；`OVERFLOW_REPORT_ONLY=1` 只报告。长内容按 `omem-design` 的三种办法处理：换行、折叠、省略。
- 改飞书卡片（`buildCard`、`lark-ui.ts`、`lark-asks.ts` 的版式）后用 `node scripts/card-preview.ts [目录]` 看（图表要联网取一次 VChart）：用真实的卡片代码生成样例，按电脑和手机宽度截图（open-feishu-card 画，和客户端的差别写在脚本开头）；文档站的卡片截图（`lark-card-*`）用 `--site` 重画。

## 4. 运行与依赖

- Node 22.18+ 直接运行 TypeScript（类型擦除），import 写 `.ts` 后缀，只用可擦除语法（不用参数属性、enum、namespace）。构建由 tsc 改写后缀到 dist/。
- 仓库是 pnpm workspace（根是应用，另有 `packages/plugin-sdk`、`vscode`、`site`），一份 `pnpm-lock.yaml`；服务器上只装应用（`pnpm install --filter @omem-ai/app`，写在 `osdk.toml` 的 `[deps.pnpm]`）。`scripts/upgrade.ts` 有 osdk 时用 `osdk trust`、`osdk install --no-deps`（工具，失败只提示）、`osdk deps`（依赖）、`osdk run build`（构建），npm 包一律从 `osdk.toml` 的 `[registries.npm]` 指定的公开源装（`[settings.precedence] npm = "osdk"`，不受各台机器 `.npmrc` 的影响），之后还原本机改写的 `osdk.lock`；没有 osdk 时退回直接用 pnpm。插件 SDK 在 `packages/plugin-sdk`（`@omem-ai/plugin-sdk`），不在 `plugins/` 里。
- osdk 管理工具链、依赖和可选模型（`osdk run dev/check`）；不强制本地大模型。向量模型可选，换模型会清空旧向量。交互式配置统一放在 `omem setup`（src/setup.ts）。
- 个人配置、数据库、材料、密钥、模型权重、下载的 Agent 程序不进 Git。
- 多台设备（`src/kernel/peers/peers.ts`、`peer-exec.ts`）：远程命令只加进 `peerCommands` 的固定清单并带参数校验，不提供任意 shell；飞书相关的远程命令同样只读。没有配置令牌时 API 只信任本机来源的请求。`scripts/relay.mjs` 的白名单同理，只放检查与更新类命令。

## 5. 验证与交付

- 新代码不要再加直接开数据库连接的地方；SQL 一律经 `src/core/db.ts` 的入口函数，不直接 `prepare` / `exec`。新的 SQL 尽量用标准写法；SQLite 特有写法的数量由 `test/kernel/db/dialect/sql-inventory.test.ts` 管着，原因见 `docs/v2/kernel/db/external-services.md`。
- 查库都是异步的，服务里跑在别的线程上，每等一条查询别人都可能插进来。写法和原因见[数据库查询不在主线程上](kernel/db/async-db.md#4-写代码时要守的)，常碰到的几条：
  - 会写库的一段从头就要占住“这一轮”（`dbTurn`）。写接口、带 `write` 的工具、定时和运行已经替你占了；自己起的后台任务、定时器、进程和连接的事件要写明：等它就 `dbTurn`，不等它用 `dbLater`，以后才轮到的用 `dbAfter`、`dbEvent`。
  - 只拿来看的接口用 `dbRead`，不占也不等。中途写了库会占上一轮从头再来，所以先问外部、再记答案的，那一条写自己包一层 `dbTurn`。
  - 内存里的表和变量：看一眼、等一条查询、再改它，中间可能已经变了。先占位再等，或者等完再核对一次。
  - 建一次由自己接着跑、不进队列的运行，`createRun` 带 `taken: true`，不然排队的会先把它领走。
  - `pnpm run check:db-async`（在 `typecheck` 里）查漏等、拿 promise 当结果、不占一轮就写库这几样；看过确实没事的，在那一行上面写 `// db-async: 原因`。
- 改了大表查询或索引时，按需运行 `pnpm run check:sql-plans`。专项用例放在 `test/sql-plans/*.plan.ts`，由 `vitest.sql-plans.config.ts` 单独收集。`pnpm test`、`pnpm run check` 和日常 CI 都跳过这些用例。
  - 只查静态 SQL 用 `node scripts/sql-plan-guard.ts`。脚本在 SQLite 内存库里运行 `EXPLAIN QUERY PLAN`。新增全表或整索引扫描、附件只按来源查、材料只按可见性找、生成计划失败时会报出位置和 SQL。
  - 先看索引实际用了哪几列。例如，按材料取附件要用到 `target`，只用 `origin` 也会显示 `SEARCH`。按编号取材料又带着 `visibility = 'space'` 时，SQLite 会去翻所有空间可见的材料，几千份要一秒多：写成 `+visibility = 'space'`，它就只按编号取，翻译到另外两种数据库时加号会去掉。确实要遍历全库时，说明为什么、怎样避免阻塞主线程，再用 `node scripts/sql-plan-guard.ts --update-baseline` 更新基线，逐条检查差异并在提交里写明原因。
  - 慢查询不再让服务停下，但占一个读线程；在“这一轮”里跑的，别的写都要等它。没人当场等的整表查询用 `backgroundRows`（`src/context/search/read-process.ts`）放到读进程，写明等不到时怎么办；它只看得到已提交的数据，不要在事务里用。必须当场返回的，从行数少的那张表查起，或补能覆盖查询的索引。`sources` 的正文排在 `visibility`、`deleted_at` 前面，不走覆盖索引时，每读一行这两列都要先读过正文。
  - 动态拼出的 SQL 用虚构数据录制。在改动前后各用一个新文件跑 `OMEM_SQL_RECORD=<临时文件> pnpm exec vitest run <测试路径>`，再跑 `node scripts/sql-plan-guard.ts --record <改后文件> --before <改前文件>`。两份记录都用当前结构生成计划。省略 `--before` 可查看这一轮的全部风险。录制文件留在仓库外。
  - 对频繁执行的查询，在专项用例里用 `sqlitePlan` 和 `postgresPlan` 核对过滤列，增加行数后检查 SQL 调用次数。规模压测另行运行，例如 `node scripts/bench-scale.ts --sandbox-data`。分别增加无关数据和可见数据，对比首轮、热态 p95 和主线程定时器最大间隔。
- SQLite 的核心迁移从第 296 版[基线](kernel/db/external-services.md#sqlite-基线与升级)接着编号。每版新建一个文件，如 `src/kernel/db/migrations/0297.ts`；一个目录最多 25 个文件，第 322 版起放 `migrations/0322-0346/`，满了再开下一个。只在 `src/core/db.ts` 的 `migrations` 末尾追加。当前结构版本 `SCHEMA_VERSION` 等于 `BASELINE_VERSION + migrations.length`。
  - 每版都要配一份 [PostgreSQL 升级脚本](kernel/db/postgres-driver.md#升级)。先跑 `node scripts/sql-pg-migration.ts 297`，补齐脚本里的手写部分，再跑 `node scripts/sql-pg-schema.ts` 更新 PostgreSQL 基线。
  - 合并多版迁移时才运行 `node scripts/sqlite-baseline.ts` 更新 SQLite 基线。模块迁移按各自的版本单独登记。
- 重构期间的结构守卫（`docs/v2/restructure.md`），都是带基线的只减不增：
  - **依赖方向**（`test/structure/layers.test.ts`）：`src` 下每个文件属于内核、context、环节、适配、组装里的一层和一个模块，下层不引入上层，环节之间、适配之间不直接引入。新文件直接放进 `src/<kernel|context|loops|adapters>/<模块>/`；旧目录里的文件归属写在 `scripts/structure-layers.ts` 的 `RULES`。
  - **体量和写死的东西**（`test/structure/inventory.test.ts`）：一个目录直接放的源文件不超过 25 个，一个源文件不超过 800 行，`OWNER` 的引用数不增加（新代码写明为谁做、用谁的账号、谁能决定），渠道之外不直接引入某一家渠道的实现。
  - 确实要涨时用 `node scripts/structure-layers.ts --update-baseline` 或 `node scripts/structure-inventory.ts --update-baseline`，在提交说明里写原因；降了也顺手更新。
  - **提示词对照**（`test/kernel/agent/context-prompt-equivalence.test.ts`）：二十个分支的 system 和每轮 message 按字节和 `context-prompt-fixtures/` 里的回执比，给之后“按 context 种类声明生成提示词”做基准。有意改了提示词的拼接、角色正文或共同说明后它会失败：用 `UPDATE_PROMPT_FIXTURES=1 npx vitest run test/kernel/agent/context-prompt-equivalence.test.ts` 重新生成，把回执的差异一起提交并在提交说明里写改了哪一段。
- `pnpm run check`（类型、测试、构建）必须通过。单跑类型检查用 `pnpm run typecheck`。根目录的 `tsc` 要一起检查源码和测试，可能用完 Node 默认的堆，脚本已按 CI 的设置把老生代上限调到 8 GiB。
  - `test/fake-acp-agent.ts` 走真实的 ACP + MCP 桥接路径（`FAKE_MODE=thread` 测会话，`FAKE_LEGACY=1` 测旧式模型接口），改 Agent 运行时后要保持它通过。飞书相关测试用假客户端和 `setLarkCliForTests`，不连真实账号。
  - **浏览器测试**需要 Chromium。默认的 `pnpm run check` 会跳过标有 `OMEM_TEST_BUILT_WEB` 的测试。要在本次构建的网页上验证，先运行 `pnpm run build`，再设环境变量 `OMEM_TEST_BUILT_WEB=1`，运行 `pnpm exec vitest run test/web/browser`。
- 测试的耗时：本地 Vitest 默认最多同时跑 16 个测试进程。CI 把 `test/` 分成八片，每台机器 4 个并发，总时长由最慢的一片决定。
  - **中断测试**：Vitest 主进程退出后，测试进程会在 IPC 断开时退出。`test/worker-parent.ts` 要在 Vitest 接管 `process.exit` 前加载，不能移到 `setupFiles` 里。
  - **建库**：`testApp()`、`sqliteTestApp()`、`openHome()`、`testHome()`、`readyHome()` 都从一份模板拷贝，模板每次运行建一次。空目录上直接 `App.open` 会重建约 350 张表，慢好几倍，只在测试建库本身时用。
  - **子进程的启动**：测试的公共准备打开了 Node 的编译缓存，子进程继承 `NODE_COMPILE_CACHE` 就行；自己拼环境变量时带上它。检索进程就绪后，没写期限的查询线上等 5 秒，到点就少一路结果；测试里用 `OMEM_READ_WAIT_MS` 放宽到 15 秒。启动另外最多等 15 秒。
  - **真实进程**：起服务、命令行子进程、整轮编码或沙箱，一次要几秒到几十秒。同一套启动能验的断言放在一条用例里；“模块关掉以后”这类对照，合在一个文件里共用启动。
  - **等待**：等条件成立，不写固定的长等待；重试间隔用测试专用的入口调短。
  - **看哪里慢**：`gh run view --log --job <编号>` 里每个文件后面有毫秒数，排一下就知道。2026-12-25 时最慢的 50 个文件占测试时间的三成。
- 改检索后用 `scripts/eval-retrieval.ts` 在公开数据（如 T2Retrieval 子集）上对比 nDCG@10，报告实际数字和对照组，不要用少量自选问题代替；规模相关改动用 `scripts/bench-scale.ts`。
- 改角色说明或工具后，用真实 Agent（Codex gpt-6.1-sol/luna 低 effort，或 Claude Code）跑一两个真实问题检查行为；不要为了验证批量生成知识。
- 每个完整功能切片通过检查后提交；不 push，除非用户要求。
- npm 上的包是 `@omem-ai/app`（根目录）、`@omem-ai/plugin-sdk` 和 `@omem-ai/cli`（`packages/cli`，只连远程的轻量命令行）。提交信息带 `[publish]` 推到 main 时由 `.github/workflows/publish.yml` 发布版本号没发过的包。不要自己加 `[publish]` 或改版本号，除非用户要求。
  - 改了 `package.json` 的 `files` 后，在对应包里构建，再用 `npm pack --dry-run` 核对文件。主应用可用 `npm pack --dry-run --json | node scripts/restructure/check-package.ts` 查缺项，包括网页入口、插件资源、角色说明和数据库基线。
