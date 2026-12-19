# 模块接口：接缝清单和草案（重构第 1 期的设计准备）

这份文档给第 1 期（[restructure.md](../restructure.md) 第 4、11 节）拆交办用：先写清每种注册项现在怎么实现，再列出 `src/uidesign` 和核心之间的每一处接缝，然后给出模块清单的类型草案，最后拆成可以并行的编码交办。

- **依据**：2026-12-12 的 `docs/restructure-modules` 分支（基于 `9783a07d7`）。行号是大致位置，文件会变；函数名和常量名照实写。
- **分层**：每个文件归哪层按 `scripts/structure-layers.ts` 的 `RULES`（第 0 期，已合进本分支）；逆向和跨模块引入的计数按 `scripts/structure-layers-baseline.json`。


## 和当前实现的对照（2026-12-12）

下面的正文是设计准备阶段的盘点和草案，写在宿主骨架落地之前。总体设计已采纳：静态模块表、启动时按开关撤掉、扩展点、模块各自的迁移链、`requires` 加 `api.ts`。落地时有几处和正文不同，以这一节为准。

| 正文写的 | 当前实现 |
| --- | --- |
| `src/core/modules.ts` | `src/kernel/modules/`：`manifest.ts`（清单类型）、`host.ts`（排序、`syncModules`、`extensions`、`onModuleSync`）、`switch.ts`（`modules.disabled`、`moduleEnabled`） |
| `src/module-list.ts` | `src/app/module-list.ts`（组装层；内核只有 `host.ts` 引入它） |
| `src/core/extension-points.ts` 集中写全部登记点 | `src/kernel/modules/extension-points.ts` 只有空的 `ExtensionPoints` 接口；每个登记点在走它的核心路径旁边用 `declare module` 给接口加成员，几件并行的活不改同一个文件 |
| `src/agents/tool-context.ts` | `src/kernel/tools/` 下的 `registry.ts` 管工具登记，`scope.ts` 管空间范围，`context.ts` 声明 `ToolContext`。浏览器和回放分别补充 `browser` 和 `view` 两个可选字段。 |
| 工具写进清单的 `tools`，宿主 `registerTool` | 工具文件自己用 `moduleDef("<模块>")` 登记，`src/app/module-code.ts` 引入模块的 `tools/index.ts`，常驻工具在 `src/app/agent-tools.ts` 组装；清单里只有分组（`toolGroups`，带工具名）和标记（`toolMarks`） |
| 宿主直接改各张表 | 内核不引入内核之外的表：`tool-help.ts` 这类文件用 `onModuleSync` 登记“按启用集合重算自己”；`syncModules` 在构造 `App` 时调（正文 3.1 的做法） |
| 扩展点的处理者都写在清单的 `extends` 里 | 清单的 `extends` 只放调用时才加载实现的处理者；要同步回答的由实现文件自己 `extend(模块, 登记点, 处理者)`（`src/kernel/modules/extension-points.ts`），和工具一样随模块的 `tools/index.ts` 加载 |
| 各张表从宿主引入登记函数和模块表 | 各张表和核心路径不引入宿主，只引入 `src/kernel/modules/sync.ts`（模块表、`onModuleSync`）和 `extension-points.ts`（`extensions`、`extend`）；宿主只由组装处加载，模块表加载完后通知宿主（`announceModules`） |
| 清单部件可以在“核心路径同步问”时静态引入实现 | 不可以：清单只引入类型。同步要用的实现在 `src/loops/uidesign/module/bind.ts` 里绑定到 `bound.ts`，随 `src/app/module-code.ts` 加载（打开数据目录时一定带上） |
| 清单拆成 `module/` 下 8 个部件 | 7 个：`owned.ts`（运行标记和卡片）、`tools.ts`、`http.ts`、`access.ts`、`data.ts`、`hooks.ts`（扩展点和空间设置）、`start.ts` |

### 第 1 期验收入口

| 检查项 | 实现与测试 |
| --- | --- |
| 启动和权限 | 模块的权限、路由、迁移、拉取、配置、命令行和扩展点见 `test/kernel/`。旧地址由清单逐条声明，不能覆盖已有规则。 |
| 角色和后台工作 | 角色由 `src/kernel/agent/role-catalog.ts` 按启用集合重建。运行种类和输入标记由 `src/kernel/runs/handlers.ts` 识别，旧卡由 `src/kernel/asks/handlers.ts` 识别。见 `module-roles.test.ts`。 |
| 网页 | `web/src/modules/` 声明路由、导航、设置分区和页面插入位置。开关由 `/api/me` 给出。 |
| 关着启动 | `test/kernel/module-off.test.ts` 覆盖停用、恢复、旧卡、队列、插件档案、Mock 接口、CLI 和 MCP。 |

## 第一部分：每种注册项现在怎么实现

每项回答五件事：定义写在哪、在哪被收集、在哪被消费、插件现在能不能贡献、关掉一个功能时它会不会消失。

### 1. 工具

| 问题 | 现状 |
| --- | --- |
| 定义 | 274 个 `def({...})` 全写在 `src/agents/tools.ts`（10,961 行）。`def`（约 276 行）把工具对象推进模块内的数组 `const tools: Tool[]`（约 275 行）。工具对象是 `{ name, description, schema(zod), write?, available?(app,userId), handler(ctx, args) }`。没有拆到别的文件的一方工具，只有处理函数会 `await import(...)` 别的文件（如 `figma_canvas_*` 调 `uidesign/figma-plugin/tools.ts`）。 |
| 收集 | 同一个 `tools` 数组。插件经 `registerTool(t, { approval })`（约 10356 行）追加，`unregisterTools(names)` 删除；调用方只有 `src/plugins/registry.ts`（`api.tool`、`api.block`）和 `src/plugins/sandbox.ts`。 |
| 按角色筛选 | 角色或档案的 `tools:` 经 `expandTools`（`tool-help.ts` 约 150 行）展开 `group:<id>` 和 `-<名>`；`prepareRun`（`runner.ts`）在此基础上按运行裁剪：评审只留 `REVIEW_TOOLS`（约 700 行）、访客去掉网页工具、`dropUnavailable`、最后删掉没注册的名字（约 722–725 行：“插件关着时没有这个工具”）。 |
| 按人和运行筛选 | `contextToolNames(ctx)`（约 10384 行）：`toolList(ctx.tools)` → `trimTools`（`auth/tools.ts` 约 151 行，按权限项和空间）→ `dropUnavailable`。权限项来自 `toolCapability(name)`（`auth/tools.ts` 约 87 行）：先查表 `toolCapabilities`，再查插件工具，最后取所在 `TOOL_GROUPS` 分组的 `capability`。 |
| 分组和直接列出 | `tool-help.ts`：`TOOL_GROUPS`（约 67 行，静态数组，插件运行时往里 push 或改 `tools`）；`CORE_TOOLS`（约 15 行，总直接列出的）；`ROLE_TOOLS`（约 35 行，角色交结果用、不随分组授出，同时加进 `CORE_TOOLS`）；`CODE_STARTERS`（约 29 行，会开编码轮的工具）；`DIRECT_ALL = 30`（约 57 行，运行可用工具不超过 30 个时全部直接列出）。`splitDirect` 按这几条分成直接列出和经 `omem_call` 的两份。 |
| 插件工具怎么并进来 | `registry.ts` 的 `api.tool`（约 356 行）：名字必须以 `<插件id>_` 开头、`checkToolGroup` 检查分组名、`registerTool` 进全局数组；`groupTools(p)`（约 486 行）把插件工具放进它自己的分组（没有就新建 `TOOL_GROUPS` 项）并调 `setPluginToolCapabilities`；`unloadCode` / `releaseGroups` 撤掉。 |
| `omem_call` 和 MCP 桥 | `mcpTools(filter)`（约 10400 行）= `splitDirect(toolSchemas(filter))` 的直接部分 + `metaSchemas(rest)`（`omem_help` / `omem_call` 两个元工具）。HTTP 的 `GET /api/tools`（`http.ts` 约 422 行）和 stdio 桥 `src/mcp-bridge.ts`（转发到 `/api/tools`）、`omem tool`（`cli-main.ts` 约 2018 行）都走它。`callTool`（约 10518 行）对 `omem_call` 解包后按同一套 `contextToolNames` 判定。 |
| 插件能不能贡献 | 能：工具、所在分组、审批档位（`rung`）、`approval`、`members`。不能：进 `CORE_TOOLS` / `ROLE_TOOLS` / `CODE_STARTERS`（只有 `api.block` 生成的交块工具会进 `CORE_TOOLS`）。 |
| 关掉会不会消失 | 插件停用会（`unloadCode`）。一方功能没有开关：`tools.ts` 顶层 `import` 了它的参数文件，`def` 在模块加载时执行，工具总在。 |

### 2. 角色

| 问题 | 现状 |
| --- | --- |
| 定义 | `roles/<名>.md`（frontmatter：`description`、`tools`、`writes`、`modes`、`skills`；正文按小节写）。共同部分 `roles/_common.md`。 |
| 清单 | `config.ts` 的 `roleNames`（约 260 行，`as const`，60 个）→ `RoleName` 类型；`roleGroups`（约 326 行，Agent 页分组，`test/role-groups.test.ts` 要求每个角色恰在一组）；`upkeepRoles`（约 345 行，整理类角色，影响记忆用量统计和是否自动带记忆）。 |
| 加载 | `loadRole(name, app)`（`runner.ts` 约 125 行）：本人的自定义副本（`library/_roles/<名>.md`，`builtin-roles.ts` 的 `roleOverrideText`）优先，否则读包里的文件；叠加设置（`.overlay.yaml`，`roleOverlay`）加减技能和工具。`parseRole` 解析 frontmatter，`tools` 经 `expandTools`。`isBuiltinRole` 按 `roleNames` 判断。 |
| `<!-- tools: -->` `<!-- when: -->` | `toolSections`（`agents/instruction-sections.ts` 约 16 行）：按 `## ` 切小节，小节标题下的注释行决定去留。`tools:` 任一工具在本次运行里就留；`when:` 的词必须在已知集合里（`chat`、`background`、`memory-write`、`awareness`、`situation`、`data` 和全部 `runKinds`），否则抛 `UnknownScene`；`needs:` 看本地工具或有无工具。正文里出现本次不可用的工具名的小节也会去掉（`unavailable`）。 |
| `builtin-roles.ts` | 管内置角色的自定义副本、叠加设置、合并源码新版、历史（`roleTools`、`setRoleTools`、`mergeRole`、`resetRole`）。`setRoleTools` 拒绝不认识的分组、拒绝去掉 `ROLE_TOOLS` 里的交结果工具。 |
| 插件的 Agent 档案和角色 | 不是一回事。插件的 `agents/<名>.md` 是 **Agent 档案**（格式同 `library/_agents`，对外名 `<插件id>-<名>`，`registry.ts` 的 `readSpecs`），经 `run_agent`、`/as`、规则、评审项调用；能用的工具 = 清单 `tools` + 插件自己的工具 + 通用插件工具（plugins.md“清单”）。**角色**只有 `roleNames` 里的 60 个，由宿主任务按 `RoleName` 直接调（`jobs.ts` 的 `agent(ctx, role, …)`）。插件不能新增角色。 |
| 插件能不能贡献 | 只能贡献档案，不能贡献角色。 |
| 关掉会不会消失 | 插件停用后档案不出现（`setPluginEnabled` 里 `p.specs = readSpecs(p)`）。内置角色没有开关；角色写了不存在的工具名不报错，`prepareRun` 删掉它，对应小节随之去掉。 |

### 3. 表和迁移

| 问题 | 现状 |
| --- | --- |
| 定义 | `db.ts` 的 `export const migrations: readonly string[]`（约 114 行起，现在 279 项），每项是一段 SQL；一些长的拆成常量（`FILL_WIKI_NODES`、`METRIC_ORIGIN_MIGRATION`……）再放进数组。 |
| 执行和版本 | `openDb(path)`（约 3681 行）：读 `pragma user_version`，从它开始逐项在事务里执行，每项后写 `pragma user_version = i+1`。有三处对历史分支的特殊补救（`FILE_REFS_MIGRATION`、`CHANGE_LEDGER_MIGRATION`、`MEMBER_CAPABILITIES_MIGRATION`）。最后跑 `migrateItemProviders`。 |
| PostgreSQL 基线 | `scripts/sql-pg-schema.ts` 的 `inspectSchema`：开一个全新 SQLite 文件跑完全部迁移，按 `sqlite_schema` 和 `pragma` 自省，翻译成 `schema/postgres/baseline.sql`，头部写“SQLite 最终结构版本 N”（`sql-driver/schema.ts` 的 `baselineVersion` 读它）。 |
| PostgreSQL 升级 | `node scripts/sql-pg-migration.ts <版本>`：比较迁移到 `版本-1` 和 `版本` 的两个全新 SQLite 文件生成 `schema/postgres/migrations/<NNNN>.sql`（文件名是版本号 = 数组下标 + 1；现有 0265–0279）。`omem setup database --migrate` → `migrateSchema`（`sql-driver/schema.ts` 约 176 行）按版本逐个执行，版本记在原生表 `omem_schema_version`（单行）和 `omem_schema_migrations`（每版一行）。服务启动只读版本，`checkSchemaVersion` 要求等于 `migrations.length`。`POSTGRES_FIRST_VERSION = 264`。 |
| 拉取清单 | `src/core/pull-data.ts` 的 `pullTables`（约 11 行起）：`{ name, key, newer?, integer?, natural?, local? }`；`newer` 用的时间列名必须在 `src/core/pull.ts` 约 372 行的正则里。`test/pull-complete.test.ts` 的 “accounts for every business table explicitly”（约 51 行）要求每张业务表要么在 `pullTables`，要么在测试里的 `derived` / `device` 等清单里。 |
| 插件能不能贡献 | 不能建表。插件数据只进 `plugin_records`（`(plugin, user_id, collection, key)`）和 `plugin_blocks`，参与多设备合并（plugins.md“存储”）。 |
| 关掉会不会消失 | 不会。表一直在；插件停用也不删它的记录。 |

### 4. 配置

| 问题 | 现状 |
| --- | --- |
| 总结构 | `config.ts` 的 `configSchema = z.object({...})`（约 636–2050 行，一个对象装下全部功能的设置），`Config = z.infer<typeof configSchema>`。每段自带 `.default(...)`，缺省值就是 zod 的默认值。 |
| 读 | `loadConfig(home)`（约 2072 行）：读 `config.json` → `moveOldSettings`（搬旧位置的键）→ `configSchema.parse`（不认识的键被丢掉）→ 记进 `loadedAs` 作为三方合并的基准。 |
| 写和合并 | `saveConfig` / `prepareConfigSave`（约 2164 行）：`mergeConfig(base, ours, theirs)`（约 2143 行）三方合并，只把本进程改过的键写到文件当前内容上，对象按键递归、数组整体替换（`test/config-merge.test.ts`）。注意：因为基准里也没有被丢掉的键，文件里本版本不认识的顶层键在保存时会原样保留。 |
| 设置接口的局部 PUT | `PUT /api/settings`（`http.ts` 约 4607 行）→ `settingsPatch(config, body)`（`auth/settings-sections.ts` 约 257 行）：只收 `settingSections` 里的顶层键；一部分键（`splitRoots`、`node`、`pairing`、`ai.providers`……）做一层浅合并，其余整段替换 → `configSchema.safeParse` → `changedSettings` 按区域查权限（`ownerControls` 只给本人）。`settingSections`（约 11 行）用 `satisfies Record<keyof Config, Section>` 保证每个顶层键都归到七个区域之一。 |
| 空间设置 | 存在 `spaces.settings`（JSON 列），没有总的 schema。`updateSpace`（`core/spaces.ts` 约 124 行）对几个子键逐一校验：`sites`（`mocks/site-settings.ts` 的 `browserSitesSchema`），`uidesign.repoProto` / `.playground` / `.fixPaths` / `.specs`（`uidesign/repo-proto.ts`、`spec-scope.ts` 的 `check*`），`uidesign.previewMock`（`spaces.ts` 自己的 `previewMockSettingsSchema`）。 |
| 插件的设置 | 清单 `settings` 是平铺字段（`select` / `number` / `text` / `boolean` / `source-spaces`，`plugins/settings.ts`），**按人**存在 `plugin_records` 的保留集合 `_settings`，`GET`/`PUT /api/plugins/:id/settings` 读写。和 `config.json` 的实例级配置是两种范围。 |
| 关掉会不会消失 | 插件停用后设置页不显示它的字段，值留着。一方功能的配置段总被解析、总在设置页（`web/src/views/Settings.vue` 的 `TAB_KEYS` 写死键名）。 |

### 5. 权限项和接口

| 问题 | 现状 |
| --- | --- |
| 权限项 | `auth/capabilities.ts` 的 `const definitions = {...}`（约 13 行）：键 → `[范围 "global"/"space", 名字, 说明]`，`Capability = keyof typeof definitions`（静态类型）。默认谁有由 `presetGrants`（约 67 行）按角色算；成员页的覆盖存在 `member_capability_overrides`，保存时 `isCapability` 拒绝不认识的键（`auth/http.ts` 约 147 行）；`can()` 遇到不认识的键返回 false（`permissions.ts` 约 138 行）。 |
| 规则表 | `auth/routes.ts` 的 `ROUTE_RULES: Record<string, RouteRule>`（约 42 行起，约 650 条），键是注册时的路由 `GET /api/...`，值是 `public` / `self` / `owner` / `handler` / `{g}` / `{cap, at}` / `{member}` / `{run}` 等。`checkRoute`（约 870 行）在 `preHandler` 钩子里查（`http.ts` 约 285 行）；本人直接放行，没登记的路由只给本人。 |
| 对应关系 | 只靠键名字符串对应。`http.ts` 的 `onRoute` 钩子（约 223 行）把每条 `/api/` 路由记进 `registeredRoutes`；`test/permissions.test.ts` 的 “knows what every API route needs”（约 450 行）要求两边**完全相等**：注册了的都要有规则，有规则的都要注册了。 |
| 登录检查的例外 | `onRequest`（`http.ts` 约 250 行）里逐条写死跳过登录的路由：运行的 git、`/api/hooks/`、`isFigmaPluginChannel(route)`、工具接口、分享链接……规则表里写 `public` 本身不会让路由跳过登录。 |
| 拆到功能目录的接口 | `http.ts` 有 531 个内联处理函数，另有 32 个 `register*Routes(server, app, who)`：19 个顶部静态引入后调用，13 个在 `startServer` 中途 `(await import("…-http.ts")).registerXRoutes(server, app, who)`。规则仍全在 `routes.ts`。 |
| 最好的一种挂法 | `src/uidesign/*-http.ts` 这一类：功能目录里一个 `registerXRoutes(server, app, who)`，`http.ts` 里一行懒加载调用，处理函数自己用 `who(req)` 限定空间。缺的是规则：要跟着路由写在同一个文件里，由宿主合进规则表。 |
| 插件能不能贡献 | 插件没有自己的路由：页面和工具走通用的 `/api/plugins/:id/...`（plugins.md“插件接口”），回调走 `/api/hooks/:plugin/:name`。不能新增权限项。 |
| 关掉会不会消失 | 一方接口没有开关。插件停用后通用路由本身还在，停用的插件仍在 `registry.ts` 的表里（`enabled=false`），各路由按 `getPlugin` / `codeRuns` 自己判断（没逐条确认返回什么）。 |

### 6. 后台任务

| 问题 | 现状 |
| --- | --- |
| 运行种类 | `agents/run-kinds.ts` 的 `runKinds`（`as const`，85 种）→ `RunKind`。它同时是 `<!-- when: -->` 的合法场景词。 |
| 处理函数 | `registerHandler(kind, handler)`（`agents/runs.ts` 约 537 行），77 处调用：`jobs.ts` 38 处，其余散在 `wiki/distill.ts`、`flows/engine.ts`、`evals/run.ts`、`agents/replay.ts` 等约 30 个文件，都在模块顶层执行（被引入即登记）。一种 `kind` 一个处理函数；同一 `kind` 下的变体靠 `run.input` 里的标记分流，如 `jobs.ts` 约 391 行 `agent` 处理函数先看 `input.uidesignProto`、再看 `input.mention`。 |
| 定时 | `core/scheduler.ts`：`DEFAULTS`（约 24 行，37 个默认定时：`id`、`kind`、`cron`、`enabled`、`label`），`ensureDefaultSchedules` 写进 `schedules` 表；`registerScheduleKind(kind, runner)`（约 102 行）37 处全在 `main.ts`，1 处在 `core/holidays.ts`；`restartScheduler` 建 croner 定时器，`fire` 记 `last_run_at` 后调 runner。 |
| 另类后台循环 | `main.ts` 里直接 `setInterval` / `setTimeout` 的十几个循环（持续跟进 15 秒、规则快速检查、会议、私聊指令、附件压缩、向量化……），不经 scheduler。 |
| `*-job.ts` | 如 `agents/work-state-job.ts`：顶层 `registerHandler`，靠被某处引入才登记。 |
| 插件能不能贡献 | 不能注册运行种类和定时。只有 `api.object` 的 `poll`、平台包的 `syncMinutes` 这类由宿主统一轮询的声明。 |
| 关掉会不会消失 | 处理函数没有开关。定时任务可以在设置页逐个停用（`schedules.enabled`），但 `registerScheduleKind` 总在。 |

### 7. 事件

现在有三条事件通路，加上一批“直接依次调用”的地方。

| 通路 | 定义 | 订阅方式 |
| --- | --- | --- |
| 进程内事件总线 | `core/app.ts` 的 `AppEvent` 联合类型（`run`、`run-event`、`changed`、`ask`、`plugin`、`omem`……），`app.emit` → `app.events`（`EventEmitter`） | `app.events.on("event", fn)`，约 30 处（`uidesign/promote.ts`、`fix.ts`、`preview-mock.ts`、`flows/engine.ts`、`wiki/upkeep.ts`、`rules/omem-events.ts`……），各自过滤 `type` |
| 规则事件 | `rules/omem-events.ts` 的 `emitOmem`（`OmemFacts`） | 规则引擎 |
| 插件订阅 | `packages/plugin-sdk/server.ts` 的 `EventType`（`item.status`、`item.created`、`review.finished`、`finding.*`），`enqueuePluginEvent` 入队，`plugins/event-delivery.ts` 投递 | `api.subscribe({ events, handle })` |

“某事发生后依次调各功能”的调用点：

| 时机 | 调用点 | 依次调了谁 |
| --- | --- | --- |
| 材料入库 | `sources/store.ts` 的 `upsertSource`（约 126 行） | `watchCatalog` → `prepareArchive` / `moveSource` → 写索引 → `relocateNotes` / `relocateAnchors` → `applyAttentionRules` → `finishArchive` → `app.emit(changed source)`。后续功能（Wiki 维护 `wiki/upkeep.ts`、目录 `sources/catalog.ts`）经总线订阅。 |
| 飞书群消息到达 | `channels/lark-bot.ts` 的消息处理（约 995–1050 行、1314–1350 行） | 存附件 `saveResource` → **原型批注拦截**（`uidesign/comments.ts` 的 `versionOfLarkMessage`，命中就记批注并 `return`，约 1320 行）→ `captureGroup` → 会议 `lark-meetings.ts` → `situations/instances.ts` 的 `endSituationSignal` → `situations/chat.ts` 的 `claimSituationQuestion`（命中就 `return`）→ `dispatchToRules`（`rules/engine.ts`）→ `routeWatchedMessages`。注意：顺序和“谁先认领谁返回”是写死在这个函数里的。 |
| 运行结束 | `agents/runs.ts` 约 805–865 行 | 写状态 → `quiet-followup.ts` → `trySettleCodeChain`（`code`、`review`）→ `settleWorkRound`（`agent-work.ts`）→ `settleWikiWrite`（`wiki/distill.ts`、`wiki/verify.ts`）→ `app.emit({type:"run"})` → `finishSearchLog` → `finishCodeAssistantTurn` → `code-confirm-hold.ts` → `kick` → `asks.ts` 的 `settleAsks`。`uidesign` 的 `watchPromotions`、`watchFixes` 经总线听 `run` 事件。 |
| 事项变化 | `items/store.ts` 的 `upsertItem`（约 183 行） | `itemFact` → `enqueuePluginEvent`（插件订阅）→ `app.emit(changed item)` → `noteAutoOutcome` → `emitOmem(item.status)` → `statusHooks`（`onItemStatus` 登记：`items/providers.ts`、`items/lifecycle.ts`）→ 关闭时 `code-branch.ts` 的 `releaseItemWorkspaces` 和 `lapseItemAsks`。`onItemStatus` 是现成的“登记式钩子”先例。 |

另有几处登记式扩展点已经存在，可以直接当模块接口用：`registerPreviewRequestHook` / html 钩子（`agents/preview-hooks.ts`）、`onItemStatus`、`registerHandler`、`registerScheduleKind`。

### 8. 网页

| 问题 | 现状 |
| --- | --- |
| 路由表 | `web/src/main.ts` 的 `routes: RouteRecordRaw[]`（约 14 行起），用 `view(pattern, loader, key)` 懒加载页面。`/uidesign/*` 四条和一条重定向在约 45–50 行；`/plugin/:id` 约 55 行。 |
| 侧栏导航 | `web/src/App.vue` 的 `nav = ref<NavEntry[]>([...])`（约 48 行），`NavEntry` 带可见条件（`member`、`cap`、`space`、`perm`……）。`/uidesign` 一项在约 62 行，`member: true`。插件页由 `addPluginPages`（约 76 行）读 `GET /api/plugins`，有 `page` 的插到“学习”后面。 |
| 设置页分栏 | `web/src/views/Settings.vue` 的 `NAV`（约 25 行，五组分栏）和 `TAB_KEYS`（约 38 行，每栏读写哪些配置键；`advance` 写死了 `uidesign`）。卡片在 `views/settings/*.vue`（`Advance.vue` 约 135 行有 `uidesign` 的卡）。空间设置页 `views/settings/Spaces.vue` 约 513 行直接放 `UiDesignSpaceSettings`。 |
| 其他页面里的卡片 | `views/Account.vue` 约 493 行 `FigmaPluginPairing`；`views/Insights.vue` 约 404 行 `UiDesignInsights`。 |
| 插件页面和卡槽 | 插件页面是沙箱 iframe（`#/plugin/<id>` 载入 `/plugins/<id>/`，`views/Plugin.vue`）；卡槽是 `api.slot`（`item.panel`、`flow.stage`、`today`），网页 `components/PluginSlots.vue` 按接口返回画内容块。 |
| 关掉就不显示靠什么 | 插件：靠 `/api/plugins` 只返回已加载的。一方页面：没有机制，路由和导航项写死，只按权限项隐藏。 |

### 9. 命令行

`src/cli-main.ts`（2,250 行）用 commander：`const program = new Command()`（约 35 行），子命令在模块顶层直接 `program.command(...)` 链式登记（129 处 `.command(`），最后 `program.parseAsync()`（约 2250 行）。已经有一种拆法：`cli-decision.ts` 的 `decisionCommands(program, open)`、`cli-asks.ts`、`cli-memories.ts`、`remote-commands.ts` 的 `addRemoteCommands(program)`，各自导出一个“往 program 上挂命令”的函数，`cli-main.ts` 调一次。`uidesign lint` 在约 1343 行，动作里懒加载 `uidesign/lint-cli.ts`。插件不能加命令行子命令（只有 `omem plugin …` 管插件本身）。

### 10. 启动

`main.ts` 的 `boot`（约 133 行）顺序和依赖：

| 步骤 | 做什么 | 先后依赖 |
| --- | --- | --- |
| 1 | `App.open`：`loadConfig` → `openDatabase`（跑迁移）→ `new App` | 一切的前提；配置和库在任何模块代码之前就绪 |
| 2 | 个人空间、默认定时、内置角色副本整理、各空间 Wiki 同步、技能 / 规则 / 流程播种、`attachFlows`、几项数据迁移、`attachOmemEvents`、`attachRuleReturns` | 播种要在插件加载前（插件的技能按同名补缺） |
| 3 | `loadPlugins(app)` → `startNotifierOutlets` | 插件工具要在服务开始接请求、运行开始跑之前注册 |
| 4 | `startServer(app, opts)`：注册全部路由（含 13 个懒加载的功能路由；`uidesign` 的几个 `register*Routes` 里同时启动了 `watchFixes`、`watchPromotions`、`registerPreviewCommentHooks`）；有预览端口时注册 `registerPreviewMock`（约 4915 行） | 路由只能在 listen 之前注册，Fastify 不支持运行中删路由 |
| 5 | 一批启动清理（归属判断、旧卡片、提问过期、技能草稿……） | 依赖库和服务 |
| 6 | `startWorker(app)`：开始跑队列里的运行 | 必须在全部 `registerHandler` 之后（被引入即登记，所以只要引入过就行） |
| 7 | 后台（`opts.background !== false`）：内存和 WAL、`setSceneCapture`（`uidesign/protos.ts` ← `probe-server.ts`，约 272 行）、`restartScheduler`、额度、多设备、插件目录监视、账号刷新、CI、Wiki 维护、各种 `setInterval`、Telegram / OneBot / 飞书机器人 | 仅备份模式（`backupOnly`）在 `startMesh` 之后提前返回 |

## 第二部分：`uidesign` 的接缝

`src/uidesign` 有 12,338 行（含 `check/`、`probe/`、`figma-plugin/` 三个子目录）。它没有自己的内置角色、运行种类和定时任务：

- **“角色”是插件档案**：设计助理、界面规范检查、原型处理者是内置插件 `src/loops/uidesign/plugin/` 的三个档案（`agents/assistant.md`、`checker.md`、`prototyper.md`），另带 5 个技能。这个插件没有服务端代码，清单 `tools:` 列了 29 个宿主工具名，其中 10 个是 `uidesign_*`。
- **运行**：原型处理者跑 `kind: "agent"`、`input.uidesignProto`（`uidesign/protos.ts` 约 412 行）；只改样式的交办跑 `kind: "code"`、`input.uidesignFix`；界面规范检查是评审项（档案 frontmatter 里条件 `change.uiSpec`）。

### 2.1 认识它的地方（`src/uidesign` 之外）

“种类”指第一部分的哪种注册项；“扩展点”指本文第三部分 3.4 新设的登记式接口。

| 位置 | 是什么 | 种类 | 搬的时候怎么处理 |
| --- | --- | --- | --- |
| `agents/tools.ts` 约 14–16、79、88–90 行 | 顶层引入 `spec-proposals`、`spec`、`spec-text`、`fix-runs`、`briefs`、`proto-args`、`figma-plugin/args` | 工具 | 随工具定义一起移走，`tools.ts` 不再引入 `uidesign/` |
| `agents/tools.ts` 约 2046–2110、6682–6840、9452–9800 行 | 21 个工具：`uidesign_spec`、`_spec_propose`、`_brief`、`_proto_start` / `_continue` / `_snapshot` / `_handoff` / `_comments` / `_status` / `_promote`、`_fix`、`_lint`、`_check`、`_probe`、`_findings`、`figma_canvas_status` / `_selection` / `_draw` / `_annotate` / `_from_proto`；还有私有辅助函数 `protoSceneAddress` | 工具 | 搬进 `src/uidesign/tools/*.ts`，由模块清单 `tools` 注册。处理函数用到的 `tools.ts` 私有辅助函数 `space`、`canRead`、`runThread` 要先导出（见第四部分 A1） |
| `agents/tools.ts` 约 9384 行（`finish_task`） | 交修改项时调 `uidesign/finish-lint.ts` 的 `lintFinishedTask` 查界面规范 | 扩展点 | `finish_task` 改为依次调登记的“交付前检查”（`finishChecks`），`uidesign` 登记 `lintFinishedTask` |
| `agents/tools.ts` 约 10386、10584 行 | `contextToolNames`、`callTool` 用 `fixRunTool` 给成员的只改样式交办保留交结果工具 | 扩展点 | 改为查登记的“运行额外工具”（`runToolGrants`），和 `runner.ts` 同一处 |
| `agents/tool-help.ts` 约 29 行 | `CODE_STARTERS` 里的 `uidesign_proto_promote`、`uidesign_fix` | 工具 | 工具声明上的标记 `startsCode: true`，宿主合进 `CODE_STARTERS` |
| `agents/tool-help.ts` 约 46–51 行 | `uidesign_brief`、`uidesign_proto_snapshot`、`uidesign_proto_handoff` 进 `ROLE_TOOLS` 和 `CORE_TOOLS` | 工具 | 工具声明上的标记 `handIn: true`（等于进两张表） |
| `agents/tool-help.ts` 约 86–89、121–122 行 | 分组 `uidesign`、`uidesign-proto`、`uidesign-fix`（权限项 `uidesign.fix`）、`figma-canvas` | 工具分组 | 由模块清单 `toolGroups` 声明。`figma`、`figma-write` 两个空分组（约 119–120 行）是内置插件 `plugins/figma` 的保留分组，`doc` 指向 `uidesign` 说明页，不随模块走 |
| `auth/routes.ts` 约 45–90、249–254 行等 | 41 条 `/api/uidesign/*` 规则：29 条 `self`、6 条 `public`（Figma 插件通道）、5 条 `cap("uidesign.spec.edit")`、1 条 `CODE` | 接口规则 | 和路由写在同一个模块文件里，宿主在注册模块路由时合进 `ROUTE_RULES` |
| `auth/capabilities.ts` 约 43–45 行 | 权限项 `uidesign.spec.edit`（全局）、`uidesign.proto`、`uidesign.fix`（空间） | 权限项 | 模块清单 `capabilities`，同样的三元组形状；默认只有本人有（`presetGrants` 里没有它们的规则） |
| `core/db.ts` 第 266–277 版（数组下标 265–276） | 9 张表：`uidesign_spec_proposals`、`_briefs`、`_checks`、`_findings`、`_protos`、`_proto_versions`、`_comments`、`_pairs`、`_figma_plugins` | 表和迁移 | **不动**（restructure.md 第 12 节第 2 条）。之后的结构变化进模块自己的迁移（3.5） |
| `server/http.ts` 约 66–67、2586、2603–2620 行 | `registerUiDesignSpecRoutes`、8 个懒加载的 `register*Routes`、`registerFigmaPluginRoutes` | 接口 | 模块清单 `routes.register`；`http.ts` 只剩一行“注册已启用模块的路由” |
| `server/http.ts` 约 255 行 | `onRequest` 里 `isFigmaPluginChannel(route)` 跳过登录检查 | 接口 | 模块规则写 `public` 的路由由宿主统一跳过登录检查（3.3 的约定），`http.ts` 不再认识 Figma 插件 |
| `server/http.ts` 约 4915 行 | 有预览端口时 `registerPreviewMock(app)`，关闭时撤掉 | 启动 | 进模块 `serve`（`registerPreviewRequestHook` 本身是登记式的），条件照旧：配置了 `preview.port` 或 `preview.ports`。没有转发层时登记它只多一次 `listSpaces` 和一个 `changed` 事件监听，钩子不会被调到（`uidesign/preview-mock.ts` 约 104–125 行） |
| `core/pull-data.ts` 约 113–124 行 | 7 张表的拉取规则（`_briefs`、`_checks`、`_findings`、`_protos`（带 `local`）、`_proto_versions`、`_comments`、`_pairs`） | 拉取 | 模块清单 `pull.tables`，同一个 `Table` 形状 |
| `test/pull-complete.test.ts` 约 58 行 | `device` 清单里的 `uidesign_spec_proposals`、`uidesign_figma_plugins` | 拉取 | 模块清单 `pull.device`；测试从宿主取合并后的清单 |
| `core/spaces.ts` 约 5–6、117–121、131–188 行 | `updateSpace` 校验 `uidesign.repoProto` / `.playground` / `.fixPaths` / `.specs` / `.previewMock`；`previewMockSettingsSchema` 定义在 `spaces.ts` | 配置（空间） | 模块清单 `spaceSettings.normalize`（键就是模块 id），`updateSpace` 对每个启用模块的键调一次；`previewMockSettingsSchema` 随 `preview-mock.ts` 走 |
| `core/config.ts` 约 1135–1144 行 | `uidesign: { lintOnFinish, compareOnMigrated }` | 配置 | 模块清单 `config`。只有两处读它（`finish-lint.ts` 约 82 行、`compare-migrated.ts` 约 155 行） |
| `auth/settings-sections.ts` 约 24 行 | `uidesign: "assistant"` | 配置 | 模块清单 `config.section` |
| `agents/code.ts` 约 12、1218 行 | `hasSpaceSpec` 算评审事实 `change.uiSpec`（检查档案的触发条件） | 扩展点 | 编码环节开“评审事实”登记（`reviewFacts`），`uidesign` 登记 `change.uiSpec` |
| `agents/code.ts` 约 496、903–950 行 | `input.uidesignFix` 时每轮懒加载 `uidesign/fix.ts`，查改动有没有出 `fixPaths`、记违规 | 扩展点 | 编码环节开“编码轮守卫”登记（`codeTurnGuards`），按 `run.input` 的标记匹配 |
| `agents/review.ts` 约 22、47、57、76 行 | `REVIEW_TOOLS` 里 5 个 `uidesign_*`；`change.uiSpec` 的名字、说明和 `ReviewMetrics` 字段 | 工具、扩展点 | `REVIEW_TOOLS` 改由工具标记 `review: true` 合并；`change.uiSpec` 的说明随 `reviewFacts` 登记 |
| `agents/runner.ts` 约 85、747 行 | `FIX_RUN_TOOLS` / `fixRunTool` 给成员的只改样式交办保留交结果工具 | 扩展点 | `runToolGrants`（同 `tools.ts`） |
| `agents/jobs.ts` 约 391 行 | `agent` 处理函数先看 `input.uidesignProto`，转给 `runProtoTurn` | 后台任务 | 运行变体登记（`agentTurns`：输入标记 → 处理函数）。已有运行的 `input` 不变，所以不能改成新的运行种类。清单 `runInputKeys` 声明 `uidesignProto`、`uidesignFix`，关着时 worker 不跑 |
| `agents/asks.ts` 的 `askHandlers`（约 498–506 行） | `uidesign/briefs.ts` 约 312 行登记 `uidesign-brief`（约 163 行），`protos.ts` 约 1088 行登记 `uidesign-proto-confirm`（约 907 行），都在被引入时执行 | 提问处理者 | 登记位置不动；清单 `askHandlers` 声明这两个名字，`answerAsk` 按声明判断开关 |
| `agents/code-branch.ts` 约 184 行 | 直接查 `uidesign_protos` 判断工作区是否被原型占着 | 扩展点 | “工作区占用”登记（`workspaceHolders`） |
| `channels/lark-bot.ts` 约 1264、1320 行 | 回复在原型版本消息下的群消息记成批注并 `return`，不交给助手 | 事件（可认领） | 渠道收到“回复某条消息”时依次问登记的认领者（`replyClaims`），认领了就停 |
| `plugins/types.ts` 约 85–89 行 | `PluginContext.saveProbe?` 和它的参数类型 `uidesign/types.ts` 的 `Probe` | 插件上下文 | `Probe` / `ProbeNode` / `Tokens` 类型移到 `packages/plugin-sdk`（插件 `plugins/figma` 已经类型引入它们）；`saveProbe` 的实现由模块登记，模块关着时字段不给（`plugins/figma/read-tools.ts` 约 99 行已经处理没有它的情况） |
| `plugins/blocks.ts` 约 155、`plugins/sandbox.ts` 约 174 行 | 两处 `saveProbe` 的实现懒加载 `uidesign/probe-store.ts` | 插件上下文 | 同上 |
| `plugins/registry.ts` 约 503、632 行 | `groupTools`、`unloadCode` 里为“插件和宿主分组同名（内置插件 `uidesign`）”留的特例 | 工具分组 | 模块和它的插件合并后，分组归模块，插件不再碰；特例保留但说明改写（逻辑本身是通用的同名保护） |
| `core/app.ts` 约 23 行 | `AppEvent` 的 `changed` 里 `uidesign-spec` / `-spec-proposal` / `-check` | 事件 | 类型扩展：内核开 `interface ModuleChangedEntities`，模块用 `declare module` 补名字（只有类型，可擦除） |
| `main.ts` 约 272 行 | 后台启动时 `setSceneCapture(sceneCaptureFor(app))` 接起原型和页面快照 | 启动 | 进模块 `background` |
| `cli-main.ts` 约 1343 行 | `omem uidesign lint` | 命令行 | 模块清单 `cli(program, helpers)`，照 `decisionCommands(program, open)` 的写法 |
| `remote/browser-bridge.ts` 约 48 行 | 只是注释（快照大小） | 无 | 不动 |
| `roles/coder.md` 第 3、33 行 | `tools:` 写了 `uidesign_lint`、`uidesign_spec`；“界面规范”一节带 `<!-- tools: uidesign_lint -->` | 角色 | 不用改：模块关着时 `prepareRun` 删掉没注册的工具名，这一节随之去掉（`runner.ts` 约 722 行）。注意：这是核心角色写着模块工具名，第 2 期考虑改成模块向角色“追加工具”的声明 |
| `roles/assistant.md` 第 4 行 | 主助手的 `tools:` 写了 `group:figma-canvas`、`group:uidesign`、`group:uidesign-proto`、`group:uidesign-fix` | 角色 | 不改文件。跑的时候 `parseRole`（`runner.ts` 约 99–109 行）经 `expandTools` 展开，组不在就展开为空（`tool-help.ts` 约 150–160 行），再开就回来。注意：Agent 页和派活走的是另一条解析：`parseRoleText`（`builtin-roles.ts` 约 153 行）用 `roleMetaSchema`，它的 `tools` 对不认识的组报错（约 31–34 行）。组被撤掉后 `roleTools(app, "assistant")`（约 202 行）、`delegatableRole("assistant")`（约 66 行，`jobs.ts` 约 433 行和 `run_agent` 都调）、`listRoleStates` 读到主助手都会抛错。所以 `unknownGroups`（`tool-help.ts` 约 163 行）要把模块声明过的分组当成认识的，开关只影响展开结果 |
| `src/loops/uidesign/plugin/` | 三个档案、五个技能，清单列宿主工具名 | 角色（档案） | 模块清单 `plugin: "uidesign"`：模块关着时这个插件不加载（`loadPlugins` 已有 `include` 参数）。只排除加载不够：本人自定义过的副本在 `library/_agents`，见 3.5“档案和技能”。第 2 期把目录并进模块 |
| `agents/specs.ts` 约 122–164、167、205 行 | `listAgentSpecs`、`findAgentSpec`、`readAgentSpec` 先读 `library/_agents` 的同名文件，不看它的 `plugin` 字段（约 79 行）所属的插件还在不在 | 角色（档案） | 三个读法按 `spec.plugin` 判断开关（3.5），`saveAgentSpec`、`deleteAgentSpec` 拒绝改被藏起来的档案 |
| `plugins/figma/read-tools.ts`、`probe.ts`、`tokens.ts` | 类型引入 `src/uidesign/types.ts` | 插件上下文 | 类型移到 `packages/plugin-sdk` 后改引入 |
| `skills/omem/SKILL.md` 约 94–95、120–123 行，`references/uidesign.md`、`references/code.md` 约 218 行 | 分组表四行和说明页 | 说明 | 不动。`test/tool-help.test.ts` 只检查“存在的分组都有说明行”，分组不在时多出的说明行不报错 |
| `web/src/main.ts` 约 45–50、102 行 | 四条路由、重定向、空闲预加载列表里的 `/uidesign` | 网页 | 进 `web/src/modules/uidesign/`，按启用的模块注册（3.3）。网页由别人整理中，单列交办 |
| `web/src/App.vue` 约 35、61–62 行 | 换空间时的跳转、导航项 | 网页 | 导航项带 `module: "uidesign"`，按启用的模块过滤 |
| `web/src/views/Settings.vue` 约 46、100 行，`settings/Advance.vue` 约 135 行 | `advance` 栏的 `uidesign` 键和卡片 | 网页 | 按模块贡献卡片；第 1 期至少按启用的模块隐藏 |
| `web/src/views/settings/Spaces.vue` 约 16、513 行，`Account.vue` 约 9、493 行，`Insights.vue` 约 23、404 行 | 空间设置、Figma 插件配对、数据页的设计统计 | 网页 | 同上，模块关着时不画 |
| `web/src/views/UiDesign*.vue`（4 个）、`components/UiDesign*.vue`（10 个）、`FigmaPluginPairing.vue`、`lib/uidesign.ts` | 页面和组件，合计 4,352 行 | 网页 | 第 2 期整体移到 `web/src/modules/uidesign/` |
| `chrome/src`（`walk.ts`、`ui-probe.ts`、`pick-proto.ts`、侧栏 `WalkPanel.vue`……）、`packages/figma-plugin/src` | 调 `/api/uidesign/walk`、`/protos/…`、`/comment-target`、`/figma-plugin/*` | 外部客户端 | 接口不变。模块关着时这些请求得到 404，没确认扩展和 Figma 插件怎么提示 |
| `test/` | 27 个 `uidesign-*` / `figma-*` 测试和 2 个夹具目录；`pull-complete.test.ts`；`fake-acp-agent.ts` 的 `FAKE_MODE=uidesign` / `uidesign-fix`；`preview-direct.test.ts` 引入 `sceneLink`；`prompt-budget.test.ts` 只是注释 | 测试 | 第 1 期不改（验收要求原有测试不改就过）；新增一个“关着启动”的测试 |
| `scripts/doc-screens.ts` 约 73、2556 行，`doc-screens-uidesign.ts` | 文档截图的演示数据 | 脚本 | 不动；模块默认开着 |
| `site/features/uidesign.md` 等、`docs/v2/loops/ui-design.md` | 用户文档、设计文档 | 文档 | 不动 |

### 2.2 它向外依赖了谁

按引入的目标文件统计（`src/uidesign` 下全部 `import` 和 `await import`，括号里是处数）。层次按 `structure-layers.ts` 的 `RULES`，`uidesign/` 是 `loops:uidesign`。“基线”是 `structure-layers-baseline.json` 里这一对模块的引入处数。

| 目标 | 文件 | 层 | 是否允许 |
| --- | --- | --- | --- |
| `core` | `app`（35）、`util`（31）、`users`（24）、`db`（14）、`spaces`（13）、`git`（6）、`notify`（3）、`health`（2）、`tools`（1） | 内核 | 允许 |
| `auth` | `permissions`（6）、`connection-sharing`（1） | 内核 | 允许 |
| `items` | `store`（7）、`access`（2）、`materials`（2） | context | 允许 |
| `agents`（运行时） | `runs`（7）、`artifacts`（5）、`sandbox`（3）、`asks`（2）、`ui-blocks`（2）、`specs`（2）、`inbox`（2）、`tools`（2，只引入 `ToolContext` 类型）、`threads`（1）、`runner`（1）、`types`（1） | `kernel:agent`、`kernel:asks`、`kernel:tools` | 允许 |
| `agents`（编码） | `code`（4）、`code-works`（3）、`code-delegate`（2）、`code-tasks`（2）、`code-check-state`（1）、`code-branch`（1）、`review`（1）、`review-fix`（1）、`workspaces`（3）、`worktree-index`（3） | `loops:coding` | **不允许**（基线 19） |
| `agents`（预览） | `previews`（10）、`preview-access`（6）、`preview-hooks`（2） | `kernel:preview`（`agents/previews.ts agents/preview-*`） | 允许 |
| `mocks` | `preview-mock.ts` 引 `match`、`schema`、`store`；`walk.ts` 引 `sites` | `loops:mocks` | **不允许**（基线 4） |
| `situations` | `briefs.ts` 引 `chat`（`situationOfRun`）、`instances`（`deliverSituation`） | `loops:situations` | **不允许**（基线 2） |
| `channels/listen` | `briefs.ts` 引 `getContext` | `loops:intake` | **不允许**（基线 1） |
| `remote` | `probe-browser.ts` 引 `browser-bridge`、`browser-tools`；`probe-server.ts` 引 `aad` | `adapters:remote` | **不允许**（环节只能引入内核和 context，基线 3） |
| 仓库根的 `plugins/figma` | `figma-probe.ts` 引 `api.ts`（`figmaJson` 等）、`probe.ts`（`figmaToProbe`）；`figma-plugin/tools.ts` 引 `probe.ts` | 不在 `src/` 下，分层测试不管 | **不该有**（宿主代码运行时引入插件代码，而插件又类型引入宿主） |

不允许的几类，建议的解法：

| 依赖 | 建议 | 理由 |
| --- | --- | --- |
| 编码（`code*`、`review*`、`workspaces`、`worktree-index`） | **承认依赖**：第 1 期把这些引入写进依赖方向测试的基线（编码还不是模块，不能写进 `requires`）；第 2 期编码变成模块后改成 `requires: ["coding"]`，只允许引入它的 `api.ts`（3.7）。反方向（`code.ts`、`code-branch.ts` 认识 `uidesign`）全部改成编码环节开的扩展点：`reviewFacts`、`codeTurnGuards`、`workspaceHolders` | 原型转正、只改样式的交办本来就是“发起一次交办”，经事件绕一圈只会更难懂。单向依赖加显式声明，比“L2 之间一律不引入”更符合实际 |
| `mocks` 的 `match` / `schema` / `store` | `preview-mock.ts` 不引入 `uidesign` 的任何东西，它是 Mock 功能放错了目录：搬到 `mocks`，由 Mock 模块登记预览钩子。它读的空间设置键 `uidesign.previewMock` 是数据路径，保持不变 | 关掉界面设计时，预览的 Mock 不该跟着没了 |
| `mocks/sites` 的 `resolveBrowserSite` | “按网址认空间”上移到内核的空间（和 `site-settings.ts` 一起）。`core/spaces.ts` 现在就引入 `mocks/site-settings.ts`，本身也是内核引入环节 | 认站点被 `tools.ts`、`http.ts`、`spaces.ts`、`walk.ts` 共用，属于空间的设置。没确认：`sites.ts` 里“问本人这是哪个空间”的提问卡部分是否一起上移 |
| `situations`、`channels/listen`、`inbox`（`briefs.ts` 把设计同学的回答投回提问的会话） | 经内核接口：内核提供“把一段话投回某个会话”（`deliverToConversation`），持续跟进在内核登记“这个会话归我投递”的处理者；`situationOfRun` 改成同一处的查询 | 投递回会话是内核（提问与通知）的事；`briefs.ts` 不该知道会话背后是持续跟进还是普通对话 |
| `remote`（浏览器桥、桌面控制） | **承认依赖**，留在基线里（`loops:uidesign>adapters:remote` 3 处）；以后由内核开“浏览器和桌面”的接口，`remote` 作为它的实现，和第 8 节渠道契约同一个思路 | 页面快照本来就要开浏览器和桌面；第 1 期验收不需要先拆这层 |
| `plugins/figma` | 第 1 期：类型（`Probe`、`ProbeNode`、`Tokens`）移到 `packages/plugin-sdk`，消掉插件 → 宿主的引入；`figma-probe.ts` 对 `plugins/figma/api.ts`、`probe.ts` 的运行时引入进依赖方向测试的基线，写明“依赖内置插件的库代码”（3.7）。第 2 期再看能不能改成经 Figma 插件注册的读取器 | 两边都是仓库内代码，先把方向理成单向 |

## 第三部分：模块接口草案

### 3.1 要点

- **一个模块 = 一份 TS 清单 + 一份网页清单 + 一个可选的内置插件**。清单管插件做不了的：用宿主完整上下文的工具、内置角色、运行种类、定时任务、表、接口、实例级配置段、权限项、扩展点、命令行；网页清单（`web/src/modules/<id>/index.ts`）管原生页面、导航项、设置卡。插件已经能声明的（档案、技能、规则、对象、平台包、渠道、订阅……）由模块随带的内置插件声明，不在模块清单里重复一套（`plugin` 字段）。
- **清单只是声明**：全部模块列在一个文件 `src/module-list.ts` 里，进程一引入就知道所有模块。工具表、分组、权限项、接口规则这些进程级的表各自向内核登记一个“同步函数”，按**启用集合**算出自己的有效内容。
- **启用集合在 `App` 构造时定**：`new App(...)` 里调 `syncModules(config)`，读 `config.modules.disabled`，再让每张表同步一次。`App.open`（服务、全部本地命令、脚本、`testApp`）、导入工作线程、SQLite 导入器都经过这个构造函数（`core/app.ts` 约 47–77 行；`sources/import-worker.ts` 约 32 行；`sql-driver/import-sqlite.ts` 约 700 行），所以 `omem tool`、`omem mcp` 这类不经 `boot` 的入口也拿到同一个启用集合。构造函数里已经有同类的进程级登记 `registerCommandHost(this)`（约 61 行）。原因见 3.3。
- **开关改了要重启**：Fastify 在 listen 之后不能删路由；工具、权限项也只在打开数据目录时同步一次，免得一个进程里一半生效一半不生效。

### 3.2 类型草案

放在 `src/core/modules.ts`（第 2 期随内核目录移到 `src/kernel/modules/`）。`uidesign` 用不到的三项（`roles`、`runKinds`、`schedules`）也在第 1 期定下形状和宿主语义，用测试里的假模块验收（第四部分 A5）；第二个模块来时不用再改核心的角色清单、运行种类表和调度表。

```ts
import type { z } from "zod";
import type { Command } from "commander";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "./app.ts";
import type { Table } from "./pull-data.ts";
import type { RouteRule } from "../auth/routes.ts";
import type { Section } from "../auth/settings-sections.ts";
import type { PluginTool } from "../plugins/types.ts";
import type { ToolContext } from "../agents/tool-context.ts"; // 从 tools.ts 拆出的上下文和辅助函数（第四部分 A1）
import type { ImageToolOutput } from "../agents/mcp-server.ts";
import type { ToolCapability } from "../agents/tool-help.ts";
import type { ExtensionPoints } from "./extension-points.ts";
import type { RunContext } from "../agents/runs.ts";
import type { Schedule } from "./scheduler.ts";

type Awaitable<T> = T | Promise<T>;
type Stop = () => void;

export type ModuleManifest = {
  /** 规则同插件 id（小写字母开头，`registry.ts` 的 ID）；配置键、权限项前缀、接口前缀 `/api/<id>/` 都用它。 */
  id: string;
  label: string;
  /** 依赖的其他一方模块。被依赖的关着，它也不启用。还不是模块的环节（编码、Mock）不写在这里，进分层测试的基线。 */
  requires?: string[];
  /** 随模块带的内置插件 id（plugins/<id>）：档案、技能等。模块关着时这个插件不加载。 */
  plugin?: string;
  /** 模块登记的提问处理者名字（registerAskHandler 的第一个参数）。关着时这些卡片不能再回答（3.5）。 */
  askHandlers?: string[];
  /** 模块的运行在 run.input 里带的标记。关着时 worker 不跑带这些标记的运行（3.5）。 */
  runInputKeys?: string[];

  tools?: ModuleTool[];
  toolGroups?: ModuleToolGroup[];
  /**
   * 内置角色。写法同 roles/*.md（frontmatter、<!-- tools: --> <!-- when: --> 小节），文件随模块放在 <模块>/roles/。
   * 名字以 `<id>-` 开头；group 是 config.ts roleGroups 里一组的 id；upkeep 进 upkeepRoles。
   */
  roles?: { name: string; file: URL; group: string; upkeep?: boolean }[];
  /** 新的运行种类：名字以 `<id>-` 开头，handler 同 registerHandler 的处理函数（实现 await import）。 */
  runKinds?: { kind: string; handler: (ctx: RunContext) => Promise<unknown> }[];
  /** 默认定时任务：同 scheduler.ts 的 DEFAULTS 一项（约 24 行），加上 registerScheduleKind 的 runner。 */
  schedules?: { id: string; kind: string; cron: string; enabled: boolean; label: string; run(app: App, s: Schedule): unknown }[];
  /** 键必须以 `<id>.` 开头；值同 capabilities.ts 的 definitions。 */
  capabilities?: Record<string, readonly ["global" | "space", string, string]>;
  routes?: ModuleRoutes;
  config?: ModuleConfig;
  spaceSettings?: ModuleSpaceSettings;
  /** 模块自己的迁移，第 1 版起，只在末尾追加（3.6）。 */
  migrations?: readonly string[];
  /** 同 pull-data.ts 的 Table；device：只属于这台设备、不拉取的表（pull-complete 测试用）。 */
  pull?: { tables?: Table[]; device?: string[] };
  /** 往核心路径的登记点里加处理者（3.4）。 */
  extends?: { [K in keyof ExtensionPoints]?: ExtensionPoints[K][] };
  /**
   * 服务初始化：startServer 注册完模块路由、listen 之前 await 它。每个 App 只调一次（宿主记着，再调直接返回），
   * 所以 boot 和直接调 startServer 的测试都会走到。挂预览钩子、听运行结束这类“服务在就要在”的事放这里。
   * previews：配置了 preview.port 或 preview.ports。返回的函数在 server 关闭时调。
   */
  serve?(ctx: { app: App; previews: boolean }): Awaitable<Stop | void>;
  /** 只在后台启动时调（boot 且 background !== false），startWorker 之前 await。返回的函数在退出时调。 */
  background?(ctx: { app: App }): Awaitable<Stop | void>;
  /** 往 omem 命令行上挂子命令（写法同 cli-decision.ts 的 decisionCommands）。 */
  cli?(program: Command, open: () => App): void;
};

/**
 * 和插件的 PluginTool 同名同义：name、description、schema、write、group。
 * 不同处：handler 拿宿主的 ToolContext（进程内、受信任），不是 PluginContext；名字不强制 `<id>_` 前缀
 * （`figma_canvas_*` 就不是），重名由 registerTool 拒绝；group 必填。
 */
export type ModuleTool<S extends z.ZodObject = z.ZodObject> = Pick<PluginTool<S>, "name" | "description" | "schema" | "write"> & {
  group: string;
  /** 角色交结果用：进 ROLE_TOOLS 和 CORE_TOOLS，不随分组授出。 */
  handIn?: boolean;
  /** 会开编码或评审轮：进 CODE_STARTERS。 */
  startsCode?: boolean;
  /** 评审项能用：进 REVIEW_TOOLS。 */
  review?: boolean;
  handler: (ctx: ToolContext, args: z.infer<S>) => Promise<string | ImageToolOutput> | string;
};

/** 同 TOOL_GROUPS 的一项（少了 tools：由工具的 group 反推）。doc 是 skills/omem/references/<doc>.md。 */
export type ModuleToolGroup = { id: string; label: string; capability: ToolCapability; doc: string };

export type ModuleRoutes = {
  /** 键同 ROUTE_RULES（注册时的路由，必须在 /api/<id>/ 下），值同 RouteRule。写 "public" 的由宿主跳过登录检查，处理函数自己认凭据。 */
  rules: Record<string, RouteRule>;
  register(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string): void | Promise<void>;
};

/** 实例级配置（config.json 的顶层键 = 模块 id）。和插件的 settings（按人存在 plugin_records）是两种范围。 */
export type ModuleConfig<S extends z.ZodObject = z.ZodObject> = { schema: S; section: Section };

/** spaces.settings 里的一个键（= 模块 id）。值变了时调用，返回清理后的值，抛 HttpError(400) 拒绝。 */
export type ModuleSpaceSettings = { normalize(next: unknown, prev: unknown): unknown };
```

宿主对外的读法（同一个文件）：

```ts
export function modules(): readonly ModuleManifest[];            // 全部声明，按依赖排序，不分开关
export function moduleEnabled(id: string): boolean;               // 进程级；还没有 App 时全部算开着
export function moduleConfig<S extends z.ZodObject>(app: App, id: string, schema: S): z.infer<S>;
export function extensions<K extends keyof ExtensionPoints>(point: K): ExtensionPoints[K][]; // 只含启用的模块
/** App 构造函数调：按 config.modules.disabled 算启用集合（被依赖的关了，依赖方一起关），再调每个同步函数。幂等，可逆。 */
export function syncModules(config: Config): void;
/** 进程级的表在被引入时登记；登记时立刻按当前启用集合同步一次。 */
export function onModuleSwitch(sync: (enabled: ReadonlySet<string>) => void): void;
```

类型上的扩展（只有类型，可擦除）：

```ts
// src/auth/capabilities.ts
export interface ModuleCapabilities {}
export type Capability = keyof typeof definitions | keyof ModuleCapabilities;
// src/core/app.ts
export interface ModuleChangedEntities {}
// AppEvent 里加一项：{ type: "changed"; entity: keyof ModuleChangedEntities; id: string; spaceId?: string }

// src/uidesign/module/access.ts（权限项）、module/extends.ts（事件实体）；接口要先在内核里存在，扩展才能编译
declare module "../auth/capabilities.ts" {
  interface ModuleCapabilities { "uidesign.spec.edit": true; "uidesign.proto": true; "uidesign.fix": true }
}
declare module "../core/app.ts" {
  interface ModuleChangedEntities { "uidesign-spec": true; "uidesign-spec-proposal": true; "uidesign-check": true }
}
```

角色名和运行种类用同样的办法扩展类型：`config.ts` 的 `RoleName`（约 320 行）改成 `(typeof roleNames)[number] | keyof ModuleRoles`，`run-kinds.ts` 的 `RunKind`（约 13 行）改成 `(typeof runKinds)[number] | keyof ModuleRunKinds`，模块用 `declare module` 补自己的名字。

**网页清单**（`web/src/modules/types.ts`；`web/src/modules/index.ts` 是静态列表，和服务端的 `src/module-list.ts` 一一对应）：

```ts
import type { Component } from "vue";
import type { RouteLocationNormalized, RouteRecordRaw } from "vue-router";

/** 外壳里留给模块放东西的位置：设置页每一栏、空间设置、账号页、数据页。 */
export type ModulePlace = `settings:${SettingsTab}` | "space-settings" | "account" | "insights";

export type WebModule = {
  id: string;                                   // 和服务端清单的 id 相同
  routes?: RouteRecordRaw[];                    // 用 main.ts 的 view(...) 写法；外壳给每条加 meta.module
  nav?: (NavEntry & { after: string })[];       // NavEntry 同 App.vue 约 42 行；after：插在哪一项（to）后面
  preload?: string[];                           // 空闲时预加载的路径（main.ts 约 102 行）
  settingKeys?: { tab: SettingsTab; keys: string[] }[]; // 并进 Settings.vue 的 TAB_KEYS
  slots?: { place: ModulePlace; component: () => Promise<Component> }[];
  /** 换空间时这个模块的页面跳到哪（App.vue 约 35 行现在写死的那句）；null 表示不管。 */
  spaceChange?(route: RouteLocationNormalized): string | null;
};
```

外壳只认这张表：`main.ts` 把全部模块的路由加进路由表，守卫遇到 `meta.module` 关着的跳回首页；`App.vue` 按启用的模块拼导航；`Settings.vue` 按启用的模块并 `TAB_KEYS`；放模块内容的地方写 `<ModuleSlot place="…" />`（新组件 `components/ModuleSlot.vue`）。启用的模块从 `GET /api/modules` 读，存在 `store.ts`。外壳的这些文件里不再出现 `uidesign`。

**清单字段和第一部分的对应**

| 第一部分 | 清单字段 |
| --- | --- |
| 1 工具 | `tools`、`toolGroups`（三个标记在工具上） |
| 2 角色 | `roles`（内置角色）；`plugin`（档案，随带插件） |
| 3 表和迁移 | `migrations`、`pull` |
| 4 配置 | `config`、`spaceSettings` |
| 5 权限项和接口 | `capabilities`、`routes` |
| 6 后台任务 | `runKinds`、`schedules`；借用 `agent` / `code` 的变体用扩展点 `agentTurns`、`codeTurnGuards`，关着时靠 `runInputKeys` 拦 |
| 7 事件 | `serve` 里订阅 `app.events`；能认领、有返回值的走 `extends`（3.4）；提问处理者 `askHandlers` |
| 8 网页 | 网页清单 `WebModule` |
| 9 命令行 | `cli` |
| 10 启动 | `serve`、`background` |

**和插件接口的对照**

| 清单项 | 插件里对应的 | 复用到什么程度 |
| --- | --- | --- |
| `tools` | `api.tool(PluginTool)` | 同名字段照用；处理函数的上下文不同，加三个只有核心才有的标记 |
| `toolGroups` | `PluginTool.group` + `groupTools` 自动建组 | 模块要声明 `doc` 和 `capability`，插件的组没有说明页、权限固定 `owner` |
| `config` | 清单 `settings`（平铺、按人） | 不复用：范围不同。`uidesign.lintOnFinish` 是实例级的本人选择 |
| `pull` | 无（`plugin_records` 已在拉取里） | 用核心的 `Table` 形状 |
| `serve` 里订阅事件 | `api.subscribe`（插件事件 V1） | 模块直接用 `app.events`；插件事件只覆盖事项和评审，不够 |
| 档案、技能、对象、平台包…… | 清单和 `api.*` | 完全复用：放进随带的内置插件 |

**只给仓库内模块的能力**

| 能力 | 原因 |
| --- | --- |
| 建表和迁移 | 迁移在 SQLite 和 PostgreSQL 两边都要有基线和升级脚本，要和仓库一起发版、一起评审；进程外插件的代码随时可变，插件数据进 `plugin_records` 就够 |
| 原生页面和导航 | 原生页面拿得到本人的登录和全部接口；进程外插件的页面在沙箱 iframe 里，只能经外壳转发到自己的 `/api/plugins/<id>/…`（plugins.md“页面”） |
| 工具拿 `ToolContext` | 等于进程内的全部权限；插件只拿限定在本插件、本用户的 `PluginContext` |
| 权限项、接口规则、扩展点 | 决定谁能做什么、改核心路径的走向，只能由和核心一起评审的代码声明 |

### 3.3 装载流程

| 时机 | 做什么 | 关着的模块 |
| --- | --- | --- |
| 引入 `tools.ts` / `tool-help.ts` / `capabilities.ts` / `routes.ts` | 各自在文件末尾 `onModuleSwitch(...)` 登记同步函数：按启用集合把模块的工具（`registerTool` / `unregisterTools`）、分组和三个标记、权限项、接口规则加进或撤出自己的表。还没有 App 时全部算开着，和今天一样 | 这时还不知道配置，先当开着 |
| 引入 `pull-data.ts` | 合进全部模块的拉取规则 | 也合进来（数据随设备走，3.6） |
| 引入 `builtin-roles.ts` / `runs.ts` / `scheduler.ts` | 同样登记同步函数：启用模块的角色追加进 `roleGroups` 对应的组和 `upkeepRoles`；启用模块的运行种类 `registerHandler`；启用模块的定时 `registerScheduleKind`。`instruction-sections.ts` 的场景词并进**全部**模块的运行种类 | 角色和处理函数不登记；场景词照样认（否则角色正文里写了它的 `<!-- when: -->` 会抛 `UnknownScene`） |
| `App.open` → `loadConfig` | 核心配置按严格结构校验；模块的顶层键原样留在对象里（解析时用 `.loose()`，`Config` 类型仍取严格结构） | 原样留着 |
| `App.open` → `openDb` | 核心迁移链跑完后，按模块顺序跑每个模块的迁移（3.6） | 照跑：表总是在 |
| `new App(...)` 末尾：`syncModules(app.config)` | 算出启用集合，调全部同步函数。服务、本地 `omem tool` / `omem mcp`、`omem uidesign lint`、脚本、测试都经过这里 | 从各张表撤掉；再开（同一进程里用开着的配置再构造一个 App）就加回来 |
| `boot` 第 2 步 `ensureDefaultSchedules` | 核心的 `DEFAULTS` 加上全部模块的 `schedules` 写进 `schedules` 表 | 也写（本人改过的时间和开关存在行里，再开时还在） |
| `loadPlugins(app, undefined, include)` | `include` 排除关着的模块随带的插件 | 插件不加载，档案和技能不出现 |
| `startServer` | 核心路由之后，依次 `routes.register(...)`；规则为 `public` 的路由加进登录检查的跳过集合；新增 `GET /api/modules`（启用的模块 id 和名字，给网页）；然后 `await serveModules(app, server)`，完成后才 `listen`。`onClose` 里调各模块返回的停止函数 | 不注册，不调 `serve` |
| `boot` 后台段、`startWorker` 之前 | `await backgroundModules(app)`：依次调 `background({ app })` | 不调 |
| 命令行 | `cli-main.ts` 对全部模块调 `cli(program, open)`（commander 在解析前登记，这时还没读配置）。传给模块的 `open` 由宿主包一层：打开 App（这一步定了启用集合）后查 `moduleEnabled`，关着就说“模块 uidesign 已关闭”并以 1 退出，模块自己不用写这个判断 | 命令在，执行时拒绝 |

**为什么开关放在 App 构造函数**：只放在 `boot` 里不够。本地的 `omem tool`、不带远程地址的 `omem mcp` 经 `cli-main.ts` 的 `open()`（约 44 行）直接 `App.open`，再由 `externalToolContext`（约 1945 行）从全局工具表取可用清单，从不经过 `boot`（`omem mcp` 约 2017 行，`omem tool` 约 2048 行）。构造函数是这些入口唯一共同经过的地方。另一方面，25 个 `uidesign` / `figma` 测试里至少 6 个只用 `testApp()`、不经 `boot` 就 `callTool("uidesign_lint", …)` 这样调工具（`test/uidesign-lint.test.ts`、`uidesign-spec-scopes.test.ts`、`uidesign-probe.test.ts`、`uidesign-compare-wire.test.ts`、`figma-tools.test.ts`、`figma-pages.test.ts`）；`test/tool-help.test.ts` 在引入时就读分组。`testApp()` 也经过构造函数，默认配置下全部开着，这些测试不用改。

各入口拿到开关的方式：

| 入口 | 经过 | 关着时 |
| --- | --- | --- |
| `omem serve`（`boot`） | `App.open` | 工具、路由、规则都没有 |
| 本地 `omem tool help` / `omem tool <名>` | `open()` → `App.open` → `externalToolContext` 读同步后的工具表 | 不列；调用报“omem 没有这个工具”，退出码 1 |
| 本地 `omem mcp` | 同上，`mcpTools(contextToolNames(ctx))` | `tools/list` 不含模块工具 |
| `omem tool` / `omem mcp` 带 `--url`、`--remote`、`--peer` | 对方服务自己的进程 | 按对方的配置 |
| `src/mcp-bridge.ts`（运行里的 Agent） | 转发到本机服务的 `/api/tools` | 按服务的配置 |
| `omem uidesign lint` | 宿主包过的 `open` | 说“模块 uidesign 已关闭”，退出码 1 |
| `scripts/*.ts`、`testApp()` | `App.open` | 按那个数据目录的配置 |

注意：启用集合是进程级的，同一进程里以最后构造的 App 为准。现在同一进程开两个数据目录的只有 `cli-main.ts` 约 324 行的拉取（`App.open(to)` 打开目标目录），只搬数据、不用工具，不受影响。

**为什么用一张静态表**：`App.open` / `loadConfig` 有约 20 个调用方（`main.ts`、`cli-main.ts`、`core/service.ts`、`core/pull.ts`、`plugins/http.ts`、十几个 `scripts/*.ts`）。迁移和配置都要在 `App.open` 里知道模块，若靠各入口先登记模块，漏一个就会少跑迁移。一张由内核读的静态表是唯一不靠入口自觉的办法。

**为什么分 `serve` 和 `background` 两段**：`uidesign` 现在的三个监听都挂在路由注册函数里，直接调 `startServer` 就有。`registerUiDesignCommentRoutes` 开头就 `registerPreviewCommentHooks(app)`（`uidesign/comments-http.ts` 约 16–17 行），`fix-http.ts` 约 14 行 `watchFixes`，`protos-http.ts` 约 22 行 `watchPromotions`；预览 Mock 在 `startServer` 里登记（`http.ts` 约 4915 行）。`test/uidesign-comments.test.ts`（约 180–194 行）和 `test/uidesign-preview-mock.test.ts`（约 86–109 行）只调 `startServer`，不经 `boot`，随后断言预览页带批注脚本、预览请求被 Mock 接管。所以这些必须挂在 `startServer` 必经的一段上。只有 `setSceneCapture`（`main.ts` 约 272 行，原来就只在后台段）放 `background`。

`serveModules` 用一个 `WeakSet<App>` 保证每个 App 只调一次，和 `watchFixes` 现在的写法一样（`uidesign/fix.ts` 约 354 行）。两段都允许返回 Promise：清单要“薄”，实现要 `await import`，宿主等它完成再 listen 或开始跑运行。和现在比的差别：预览 Mock 从 listen 之后挪到 listen 之前登记，条件从“转发层真的起来了”改成“配置了预览端口”。只在 `preview.port` 等于 omem 自己端口的错配置下多登记一份不会被调到的钩子。

**清单要“薄”**：`src/module-list.ts` 被内核引入，模块的 `module.ts` 只能引入参数 schema、常量和类型，实现一律在处理函数里 `await import`（`tools.ts` 里已经大量这样写）。加一条测试：单独引入 `src/module-list.ts` 不得引入 `core/db.ts` 以外的运行时模块（具体清单在 A0 定）。没确认：现在 `tools.ts` 顶层引入的 `uidesign/briefs.ts`（为了 `briefArgs`）本身引入了 `agents/asks.ts`、`situations` 等，搬的时候要把 `briefArgs` 拆到单独的参数文件。

### 3.4 扩展点

核心路径里“直接调 uidesign”的 8 处改成登记点。登记点的类型集中在 `src/core/extension-points.ts`（只有类型），处理者由模块清单 `extends` 提供，调用方用 `extensions(name)` 遍历。

```ts
export interface ExtensionPoints {
  /**
   * finish_task 交一项之前。形状同 uidesign/finish-lint.ts 的 FinishLint（约 33–39 行）少了 check：
   * hold 时 text 退回给编码 Agent；放行时 note 记进这一项的时间线，reply 拼进工具的回答。
   */
  finishChecks: (app: App, at: { rootId: string; runId: string; seq: number; worktrees: WorktreeRef[]; userId?: string | null }) =>
    Promise<{ hold: true; text: string } | { hold: false; note: string | null; reply: string | null }>;
  /** 这次运行额外留下的工具（成员的只改样式交办留交结果工具）。 */
  runToolGrants: (app: App, userId: string, runId: string | null | undefined, tool: string) => boolean;
  /** kind = "agent" 的运行按 input 里的标记分给模块。 */
  agentTurns: { inputKey: string; run(ctx: RunContext): Promise<unknown> };
  /** 编码轮守卫：input 里有 inputKey 时，每轮开始记下 start，结束后检查。 */
  codeTurnGuards: { inputKey: string; start(worktrees: WorktreeRef[]): unknown; after(app: App, rootRunId: string, start: unknown): { retry?: string; stop?: string; status?: string } | null };
  /** 评审事实：评审项的触发条件能用的键。 */
  reviewFacts: { key: string; label: string; describe: string; compute(app: App, changed: { space: string }[]): unknown };
  /** 工作区是否被模块占着（不回收）。 */
  workspaceHolders: (app: App, runId: string) => boolean;
  /** 渠道里一条“回复某条消息”的消息：返回 true 表示认领了，不再交给助手和规则。 */
  replyClaims: (app: App, msg: { channel: string; chatId: string; messageId: string; parentId: string; rootId?: string; senderId: string; chatType: "p2p" | "group"; raw: unknown }) => Promise<boolean>;
  /** 插件上下文的 saveProbe。没有处理者时 ctx.saveProbe 不给。 */
  pluginProbe: { save(app: App, at: { runId: string | null; spaceId: string }, probe: Probe): Promise<{ id: string; space: string }> };
}
```

| 登记点 | 调用方（改哪里） | `uidesign` 登记的 |
| --- | --- | --- |
| `finishChecks` | `tools.ts` 的 `finish_task`（约 9384–9407 行）：依次调，第一个 `hold` 就抛 409 带它的 `text`；全部放行后每个 `note` 各记一条时间线，`reply` 用“；”连起来，放在现在 `ui.reply` 的位置（约 9407 行）。只有一个处理者时，回答和今天逐字相同 | `finish-lint.ts` 的 `lintFinishedTask`，返回值原样交出（去掉 `check`） |
| `runToolGrants` | `tools.ts` 的 `contextToolNames`、`callTool`，`runner.ts` 约 747 行 | `fix-runs.ts` 的 `fixRunTool` |
| `agentTurns` | `jobs.ts` 约 391 行 | `{ inputKey: "uidesignProto", run: runProtoTurn }` |
| `codeTurnGuards` | `code.ts` 约 496、903–950 行 | `fix.ts` 的 `turnStart` / `outsidePaths` / `strikeTurn` / `clearStrikes` 包一层 |
| `reviewFacts` | `code.ts` 约 1218 行、`review.ts` 约 47、57、76 行 | `change.uiSpec`（`spec.ts` 的 `hasSpaceSpec`） |
| `workspaceHolders` | `code-branch.ts` 约 184 行 | 查 `uidesign_protos` 的那句 SQL 搬进 `protos.ts` |
| `replyClaims` | `lark-bot.ts` 约 1320 行 | `comments.ts` 的 `versionOfLarkMessage` + 记批注 |
| `pluginProbe` | `plugins/blocks.ts` 约 155、`plugins/sandbox.ts` 约 174 行 | `probe-store.ts` 的 `savePluginProbe` |

关注和规则用到的扩展点（L4）

| 登记点 | 谁登记 | 调用方和用途 |
| --- | --- | --- |
| `watchContexts` | 关注的 `watch-contexts.ts` | 飞书分发群消息、显示关注目的和列表、补历史消息、设置关注和发言。“有人找你”据此让出回复。会话检查旧批次，规则交接消息，巡检查哪些群有人在看。 |
| `meetingBrief` | 关注的 `watch-contexts.ts` 登记 `listenMeetingHead` | 飞书对带 `contextId` 的计划按此处理会中答复、分段旁听、总结和补妙记。旁听任务从这里取关注说明。 |
| `memberAddedEvents` | 规则的 `channel-events.ts` 登记 `emitChannelEvents` | 飞书先去重、记录进群成员。有接收方时再查群名、记审计、发事件。 |
| `taskRuleSeeds` | 规则清单 `module.ts` | 技能播种按清单指定的目录读取任务规则。插件导入规则时用同一个解析方法。 |

事件不另设字段：模块在 `serve` 里用 `app.events.on("event", …)`，返回的停止函数里 `off`。`uidesign` 现在的三个监听（`watchFixes`、`watchPromotions`、`registerPreviewCommentHooks`）藏在路由注册函数里，搬进 `serve`。“材料入库”“事项变化”的订阅同样走总线；需要“认领”或“返回值”的（消息到达、交付检查）才用登记点。

### 3.5 开关语义

| 项 | 开着 | 关着 | 已有数据 |
| --- | --- | --- | --- |
| 工具 | 注册、按分组授出 | 不在 `toolList()`，`omem_help` 不列，`omem_call` 报“omem 没有这个工具”；本地 `omem tool`、`omem mcp` 同样（3.3 的入口表）；角色里写的名字被 `prepareRun` 删掉，对应小节一起去掉 | — |
| 工具分组和标记 | 在 `TOOL_GROUPS`、`CORE_TOOLS`、`ROLE_TOOLS`、`CODE_STARTERS`、`REVIEW_TOOLS` | 都不在 `TOOL_GROUPS` 里，但仍算“认识的分组”：`unknownGroups` 同时查全部模块声明的分组，所以 `roles/assistant.md` 和本人自定义的角色、档案里写的 `group:uidesign` 照样能解析和保存（`roleMetaSchema`、`setRoleTools`、`saveAgentSpec` 都经它），只是展开为空 | 角色叠加设置原样留着 |
| 权限项 | 成员页列出、可授 | 不列；`can()` 返回 false；改覆盖时 `isCapability` 拒绝 | `member_capability_overrides` 里的行留着，再开就生效 |
| 接口 | 注册，规则合进 `ROUTE_RULES` | 不注册，Fastify 返回 404；规则也不在，`test/permissions.test.ts` 的“两边相等”照样成立 | — |
| 网页 | `GET /api/modules` 列出，网页清单的路由、导航、设置键、卡槽都生效 | 外壳按启用集合过滤网页清单：导航项、设置卡、空间设置、账号页和数据页的卡不画；直接打开 `#/uidesign` 跳回首页 | — |
| 内置角色 | 在 Agent 页、`roleGroups`、`listRoleStates` 里，宿主和 `run_agent` 能调 | 不列；`loadRole`、`jobs.ts` 的 `agent()` 拒绝并说“模块 X 已关闭”；`isBuiltinRole` 仍认得这个名字，所以不能建同名档案 | `library/_roles` 里的自定义副本、叠加设置、按角色记的记忆都留着 |
| 运行种类 | 处理函数登记 | 处理函数不登记；worker 取到这类运行时标 `cancelled`、写“模块 X 已关闭”（和 `runInputKeys` 同一步，A4），不走现在“没有处理器”的失败 | 运行记录留着 |
| 定时任务 | `registerScheduleKind`，设置页列出 | 不登记，`restartScheduler` 本来就跳过没有 runner 的种类（`scheduler.ts` 约 136–138 行）；`listSchedules` 不返回，设置页不列 | `schedules` 表里的行留着 |
| 档案和技能（随带插件） | 加载 | 插件不加载，档案不出现，自定义过的副本也不出现（下面）；技能已播种在 `library/_skills`，留着 | 自定义副本、技能文件都不删，再开就回来 |
| 配置段 | `moduleConfig` 读 | 不读；`config.json` 里原样留着，保存其他设置时不丢（三方合并保留未改的键）；设置页不显示，`PUT /api/settings` 改这个键返回 400“模块已关闭” | 留着 |
| 空间设置 | `normalize` 校验 | 这个键的值变了就拒绝（400），没变照存（网页保存空间时会把整个 `settings` 发回来） | 留着 |
| 表 | 照用 | 不动：迁移照跑，表照建，拉取照带 | 全部留着 |
| 扩展点 | 处理者生效 | `extensions()` 不含它，核心路径按“没有处理者”走：`finish_task` 不查界面规范；带 `uidesignProto` 的运行不会走到 `agent` 处理函数，在 worker 处就取消（下一行）；`workspaceHolders` 没了，原型占着的交办工作区会按普通规则回收 | 原型的分支和版本记录留着；工作区回收后再开模块要重新起预览（没确认 `protos.ts` 能否自己恢复） |
| `serve`、`background` | 调 | 不调：不监听运行结束、不注册预览钩子、不接快照 | — |
| 模块的运行 | 照跑 | worker 取到 `input` 带关着模块 `runInputKeys` 的运行时，标成 `cancelled`，错误写“模块 uidesign 已关闭”，不调处理函数 | 运行记录留着 |
| 模块的提问卡 | 照常回答 | 回答时拒绝，卡片转成失效记录，写“模块已关闭”；启动时把还开着的一并转成失效 | 卡片和设计记录留着，能查 |
| 命令行 | 能用 | 子命令还在，执行时拒绝 | — |

**自定义过的插件档案，在档案的读法里拦**：`loadPlugins` 的 `include` 只决定扫插件目录时调不调 `register`（`plugins/registry.ts` 约 859–883 行），管不到资料库里的文件。本人在 Agent 页自定义插件档案时，编辑器从 `specRaw` 起头，保留 `plugin` 字段（约 715–724 行），`saveAgentSpec` 把副本写进 `library/_agents`（`specs.ts` 约 167–202 行）。`listAgentSpecs`、`findAgentSpec`、`readAgentSpec` 都先读这个目录（约 132–164 行），所以关掉模块后自定义过的 `uidesign-*` 档案还会列出、还能按名字发起运行。

做法：

- **一个判断，三个读法都用**：`specs.ts` 加 `pluginOff(spec)`：`spec.plugin` 是关着模块的 `plugin`（按静态声明和 `moduleEnabled`，不依赖这个进程有没有加载插件），或者是已加载但停用的插件（`SpecSource` 加一个 `off(id)`，由 `registry.ts` 约 730 行的 `setPluginSpecSource` 提供）。`listAgentSpecs` 跳过这些，`findAgentSpec` 返回 null，`readAgentSpec` 抛 404“档案 X 所属的模块 uidesign 已关闭”。
- **启动入口不用另改**：真正跑档案的地方都经 `readAgentSpec`：`jobs.ts` 约 435 行的 `agent()`、`run_agent`（`tools.ts` 约 1742、1864 行）。其余 80 多处调用经 `findAgentSpec` / `listAgentSpecs`。排队中的运行到了 `agent()` 会因 404 失败，错误里写明模块已关闭。
- **不让藏起来的副本被覆盖**：`findAgentSpec` 返回 null 之后，`saveAgentSpec` 会当成新建、覆盖那个文件。所以 `saveAgentSpec` 和 `deleteAgentSpec`（约 205 行）遇到同名文件属于关着的模块时拒绝，提示“先打开模块 uidesign”。
- **顺带**：普通插件在插件页停用后，自定义副本现在也还会出现，同一个判断一起修掉。

**关着时的模块运行，在 worker 处拦**：`kind="agent"` 带 `input.uidesignProto` 的运行没有了 `agentTurns` 处理者，会被当普通助手轮跑；带 `input.uidesignFix` 的编码轮没有了 `codeTurnGuards`，会不受 `fixPaths` 限制。只在启动时扫一遍不够：启动之后还会有新排进来的（下面的提问卡就是一条路）。所以判断放在 worker 取运行的地方：`runs.ts` 的 `kick`（约 754–766 行）已经有“没有处理器就标失败”的一步，在它旁边加一步：`input` 带关着模块的 `runInputKeys` 就标 `cancelled`、写错误“模块 uidesign 已关闭”、发 `run` 事件。重启后进行中的运行也要重新经过 `kick`，同样被拦下。这一步只看取到的那一条，不用扫 `runs` 表。

**关着时的提问卡，在回答时拦**：`briefs.ts`、`protos.ts` 在被引入时就 `registerAskHandler`，清单为了参数 schema 会引入它们。`answerAsk` 按处理者名字从全局表取处理者，存下回答后直接执行（`asks.ts` 约 589–597 行）。所以关着时，接收人在旧卡片上选一种做法，`uidesign-brief` 的处理者照样更新 `uidesign_briefs`、调 `narrowProto`（`briefs.ts` 约 312–322 行），等待选择的原型再经 `continueProto` 新建一条带 `uidesignProto` 的运行（`briefs.ts` 约 286–297 行，`protos.ts` 约 401–417 行）。

做法：

- **回答边界**：`answerAsk`（约 521 行）取到提问后、执行 `scope` 和存回答之前，查 `context.handler` 是不是关着模块声明的 `askHandlers`。是就调现成的 `lapseAsk(app, id, "模块 uidesign 已关闭", "模块已关闭")`（约 404–414 行），再抛 409“模块 uidesign 已关闭，这张卡不能再回答”。`lapseAsk` 会让网页不再列它、飞书卡片变成没有按钮的失效记录。判断看的是清单里的静态声明，处理者有没有被引入都一样，本地命令行回答（`cli-asks.ts`）也经过这里。
- **启动时一并转失效**：`ask-expiry.ts` 的 `sweepStaleAsks`（`main.ts` 约 222 行启动时调）加一类“模块已关闭”：`select id from asks where status='pending' and json_extract(context,'$.handler') in (...)`，先按 `asks_pending(status, created_at)` 索引缩到还开着的卡（`db.ts` 约 724 行），再逐张 `lapseAsk`。
- **再开模块**：已经转失效的卡不恢复，设计记录和原型都在，可以从原型页重新发起。

### 3.6 迁移兼容

**推荐：模块各自一条迁移链，版本记在 `omem_module_versions`**

- **已有的不动**：第 266–277 版的 `uidesign` 迁移留在核心链里。核心仍用 `pragma user_version` 和 PostgreSQL 的 `omem_schema_version`。
- **模块的链**：清单 `migrations` 从第 1 版开始，只在末尾追加。版本记在新表 `omem_module_versions(module text primary key, version integer not null, updated_at text not null)`，表名作为常量 `MODULE_VERSIONS_TABLE` 从 `sql-driver/schema.ts` 导出（和 `SCHEMA_TABLE` 放一起），下面几处都用它。SQLite 上由 `openDb` 在核心链跑完后 `create table if not exists`（不进核心迁移链，免得核心版本因模块的事变化）。PostgreSQL 上是和 `omem_schema_version` 同类的原生表，不进基线正文。
- **结构表不是数据**：`omem_module_versions` 记的是“这个库的结构到了哪一版”，在哪个库里就由那个库自己的初始化和升级写。多设备拉取、SQLite 导入 PostgreSQL 都不搬它。
- **执行**：`openDb` 跑完核心链后，按 `modules()` 的顺序，对每个模块从记下的版本跑到 `migrations.length`，每版一个事务。不管模块开没开都跑（第 12 节第 9 条：表留着不影响使用）。
- **PostgreSQL 基线**：`scripts/sql-pg-schema.ts` 的 `inspectSchema` 用的就是“全新 SQLite 跑完全部迁移”，模块迁移自然包含在内。要改两处：自省时跳过 `omem_module_versions`；头部在“SQLite 最终结构版本 N”（约 184 行）后面加一行“模块结构版本 a=1,b=2”。
- **`--init`**：`initSchema`（`sql-driver/schema.ts` 约 99–126 行）像检查 `baselineVersion` 一样，把头部的模块版本和各模块的 `migrations.length` 比，对不上就拒绝（安装包不完整）。然后在建 `omem_schema_version` 的同一个事务里建 `omem_module_versions`，按头部写入每个模块的版本行。
- **服务启动**：`checkSchemaVersion`（约 76 行）增加一条：每个模块的版本等于它的 `migrations.length`。表不存在或某个模块没有行，都按第 0 版算；只有某个模块要求的版本大于库里的才报错，提示运行 `--migrate`。第 1 期没有模块迁移，已有的 PostgreSQL 库不用先升级就能启动。
- **PostgreSQL 升级脚本**：`schema/postgres/modules/<模块>/<NNNN>.sql`，由 `node scripts/sql-pg-migration.ts --module <模块> <版本>` 生成（比较“核心全部 + 该模块到版本-1”和“到版本”的两个全新 SQLite）。`migrateSchema`（约 176 行）在核心脚本之后按模块执行，和核心一样每版一个事务、先拿写锁（`WRITER_LOCK_KEY`）、`for update` 读当前版本再改 `omem_module_versions`。
- **旧的 PostgreSQL 库第一次 `--migrate`**：在跑模块脚本之前，同样在写锁事务里 `create table if not exists omem_module_versions`。没有行的模块从第 0 版开始，逐版跑到要求的版本。这样是对的：模块的链和这张表在同一个版本里出现，旧库不可能已经跑过某个模块的迁移。
- **SQLite 导入 PostgreSQL**（`omem setup database --import-sqlite`，`sql-driver/import-sqlite.ts`）：
  - **不复制**：`readStructure`（约 250–266 行）枚举源表时跳过 `omem_module_versions`，理由写“结构版本，目标库 `--init` 时按自己的结构写好”；`targetShape`（约 407 行）像跳过 `IMPORT_PROGRESS_TABLE` 一样跳过它。这样 `startImport`（约 571–578 行）检查“目标表必须为空”时不会碰到 `--init` 写下的模块版本行，`INIT_SEED` 不用改。
  - **先比版本**：现在导入前要求源文件的 `user_version` 等于 `migrations.length`（约 459–463 行）。照这条加一条：源文件里每个模块的版本（没有这张表或没有行算第 0 版）等于它的 `migrations.length`。源比要求旧时用同一句提示：先用这一版 omem 打开一次 SQLite，`openDb` 会把模块的链补齐，再搬。源比要求新时提示先升级 omem。
  - **目标版本不动**：导入只搬业务数据，目标库的 `omem_module_versions` 保持 `--init` 时写下的值。
- **拉取**：模块的 `pull.tables` 合进 `pullTables`，不分开关（数据随设备走）；`newer` 用的列名照旧要在 `pull.ts` 的正则里。`omem_module_versions` 是结构信息，不拉取，进 `test/pull-complete.test.ts` 的派生表清单。`pull.device` 由宿主并进测试读的清单；测试里现有的字面量（含两张 `uidesign` 表）先不删，重复无害，第 2 期再清。
- **SQL 清单测试**：模块迁移里的 SQL 同样算进 `test/sql-inventory.test.ts`，SQLite 特有写法的计数照旧管着。

**放弃的备选**

| 做法 | 不选的原因 |
| --- | --- |
| 模块迁移仍追加在核心 `migrations` 末尾，清单只登记“第几版归我” | 最省事，PostgreSQL 什么都不用改；但核心文件 `db.ts` 要引入模块的 SQL（内核认识专项），而且每个模块的改动都抢同一条版本线，两个交办同时加迁移必然冲突 |
| 把已有的 `uidesign_*` 迁移挪出核心链，改由模块从第 1 版重放 | 违反第 12 节第 2 条；已有库的 `user_version` 已经算过它们，挪走要写一次性的版本换算，PostgreSQL 的 0266–0277 脚本也要重做 |
| 模块关着时不跑它的迁移 | 第 12 节第 9 条已经定了先不做；而且会让 PostgreSQL 基线随开关变成多份 |

第 1 期 `uidesign` 没有新迁移，这套机制用一个只在测试里登记的假模块验证（建一张表、加一列，SQLite 和 PostgreSQL 各跑一遍）。验收场景：

| 场景 | 期望 |
| --- | --- |
| 新 SQLite 库 | 两版都跑，`omem_module_versions` 里是 2 |
| 已有 SQLite 库，模块在第 1 版 | 只跑第 2 版 |
| 新 PostgreSQL 库 `--init` | 版本行按基线头部写成 2，服务能启动 |
| 旧 PostgreSQL 库（没有 `omem_module_versions`）`--migrate` | 先建表，再跑模块第 1、2 版 |
| `--init` 之后 `--import-sqlite` 一个已升级的 SQLite 文件 | 导入成功；目标的模块版本行还是 `--init` 写的值；报告里不把这张表算作“PostgreSQL 里没有”或“SQLite 里没有” |
| 源 SQLite 的模块版本较旧（1），目标结构较新（2） | 复制前就拒绝，提示先用这一版 omem 打开一次 SQLite；打开后再导入成功，目标版本仍是 2 |

### 3.7 依赖和防止互相引入

- **声明**：`requires` 只写别的一方模块。宿主按它排序（有环就启动失败），被依赖的关着时依赖方一起关，`syncModules` 的日志里写明“uidesign 因为依赖的 X 关着而关闭”。
- **还不是模块的环节**：`uidesign` 对编码、预览、Mock、持续跟进、仓库根 `plugins/figma` 的引入（2.2）不写进 `requires`，进第 0 期依赖方向测试的基线，每条带一句理由；只减不增。编码变成模块后改成 `requires: ["coding"]`，并只允许引入它的 `api.ts`。
- **怎么防**：第 0 期的依赖方向测试按目录判断层，再加一条模块规则：`src/<模块>/` 下的文件只能引入内核、context 层、自己目录、以及 `requires` 里模块的 `api.ts`；内核里只有 `src/core/modules.ts` 可以引入 `src/module-list.ts`。反方向（核心认识模块）用同一个测试拦：内核、context 和其他环节的文件引入 `src/<模块>/` 一律算违规。现在的基线是 `kernel:tools` 23、`kernel:http` 11、`kernel:modules`（`src/plugins`）3、`kernel:identity` 2、`kernel:agent` 2、`loops:coding` 2、`adapters:channels/lark` 1，B、A3 交办之后应清零，每个交办合进去时用 `--update-baseline` 降下来。

## 第四部分：第 1 期怎么拆

### 4.1 顺序

```text
A0 宿主骨架 ──┬── A1 工具和接口的登记 ──┬── B1 搬工具
              │                        └── B2 搬接口、权限项、预览钩子
              ├── A2 迁移、PostgreSQL、拉取 ─── B3 搬配置、拉取、启动、命令行
              ├── A3 扩展点和空间设置（核心路径改成登记点）
              ├── A4 关着时的边界（运行、提问卡、档案）
              └──────────────── C 网页清单（等 A1 的 GET /api/modules）
A1 + A3 + A4 ── A5 角色、运行种类、定时任务的登记（和 B 同一波）
B1 + B2 + B3 + A3 + A4 + A5 ── E 关着启动的验收测试
```

- **A0 必须先合**，只有半天到一天的改动，动的热点文件只有 `config.ts`、`core/app.ts`、`main.ts`、`cli-main.ts`、`settings-sections.ts` 的几行。
- **A1、A2、A3、A4 并行**：四者改的文件不重叠（见 4.3）。
- **B1、B2、B3、C、A5 并行**：A5 改的是 A1、A3、A4 在第二波动过的 `runner.ts`、`jobs.ts`、`runs.ts`，所以放第三波；它和 B 不碰同一个文件。B 只做“搬”和“删”，`tools.ts`、`http.ts`、`routes.ts` 这三个最大的冲突源各只被一个 B 碰一次。
- **冲突窗口**：从 A1 开始到 B1、B2 合进去，`tools.ts`、`http.ts`、`routes.ts`、`tool-help.ts`、`capabilities.ts` 不派别的交办（restructure.md 第 13 节“搬迁窗口里不派大的交办”）。A1 合进去后立刻派 B1、B2，两者都是机械搬移，预计一两天。

### 4.2 每个交办

**A0 宿主骨架**（约 400–500 行，依赖：无）

- **目标**：模块清单的类型、静态表、开关、配置段机制和命令行开关，就位但不接任何注册项。开关在 App 构造函数里定（3.3），不依赖各入口调 `boot`。
- **动的文件**：新建 `src/core/modules.ts`（3.2 的类型和读法；`syncModules`、`onModuleSwitch`：算启用集合、依赖排序和环检查，调同步函数）、`src/core/extension-points.ts`（只有类型）、`src/module-list.ts`（列 `uidesign`）、`src/uidesign/module.ts`（清单，引入 `module/` 下 10 个暂时为空的部件文件：`tools.ts`、`tool-hooks.ts`、`http.ts`、`access.ts`、`serve.ts`、`background.ts`、`data.ts`、`extends.ts`、`space-settings.ts`、`owned.ts`；之后每个交办只填自己那几个，不再改 `module.ts`）、`src/cli-modules.ts`（`omem module list|enable|disable`，改配置，提示重启）；改 `config.ts`（加 `modules.disabled`；`roleGroups`、`upkeepRoles` 的类型从只读改成可追加，`RoleName` 加 `keyof ModuleRoles`，免得 A5 再改这个文件；`loadConfig` / `prepareConfigSave` 改用 `.loose()` 解析保留模块键；`moduleConfig` 读法）、`auth/settings-sections.ts`（`modules: "system"`；`sectionOf`、`settingsPatch`、`settingsView` 认模块的配置键，关着的模块的键拒绝修改）、`core/app.ts`（构造函数末尾一行 `syncModules(config)`）、`main.ts`（`loadPlugins` 带 `include`）、`cli-main.ts`（一行挂 `cli-modules.ts`；对全部模块调 `cli(program, open)`，`open` 包一层查开关）；`docs/v2/plugins.md` 加“一方模块”一节，`restructure.md` 第 14 节记进度。
- **验收**：`npm run typecheck`；新测试 `test/modules.test.ts`（清单校验：id、权限项前缀、接口前缀、依赖环；`modules.disabled` 读写；用两份配置先后构造 App，`moduleEnabled` 和登记的假同步函数跟着变，不经 `boot`；模块配置键在保存其他设置时不丢）；加上 `test/config-merge.test.ts`、`test/esm.test.ts`。

**A1 工具和接口的登记**（约 450–600 行，依赖：A0）

- **目标**：工具、分组、标记、权限项、接口规则、路由从清单进宿主，关着时撤掉；`tools.ts` 的私有辅助函数可被模块使用。
- **动的文件**：新建 `src/agents/tool-context.ts`（`ToolContext` 类型和 `space`、`canRead`、`readerOf`、`writeSpace`、`inScope`、`runThread` 等辅助函数，从 `tools.ts` 移出，`tools.ts` 改为引入）；改 `tools.ts`（末尾从 `modules()` 注册工具；`finish_task` 改遍历 `finishChecks`；`contextToolNames`、`callTool` 改查 `runToolGrants`；`uidesign` 的工具这一步还留在原处）、`agents/runner.ts`（约 747 行同样改查 `runToolGrants`）、填 `src/uidesign/module/tool-hooks.ts`（登记 `lintFinishedTask` 和 `fixRunTool`：改调用点和登记放在同一个交办里，中间不会有一段时间丢掉界面规范检查）、`tool-help.ts`（末尾合并模块分组和 `handIn` / `startsCode` 标记；`unknownGroups` 把全部模块声明的分组当成认识的，不分开关）、`auth/capabilities.ts`（合并模块权限项，`ModuleCapabilities`）、`auth/routes.ts`（合并模块规则，导出 `public` 跳过集合）、`server/http.ts`（注册启用模块的路由、登录检查跳过模块的 `public` 路由、`GET /api/modules` 及其规则 `self`；listen 之前 `await serveModules(app, server)`，`onClose` 调停止函数）、`core/modules.ts`（`serveModules`、`backgroundModules`）、`main.ts`（后台段 `startWorker` 之前一行 `await backgroundModules(app)`）、`tools.ts`、`tool-help.ts`、`capabilities.ts`、`routes.ts` 各在末尾登记 `onModuleSwitch` 同步函数（加进启用的、撤掉关着的，可逆）。
- **验收**：typecheck；`test/tool-help.test.ts`、`test/role-tools.test.ts`、`test/permissions.test.ts`、`test/uidesign-checks.test.ts` 不改通过（后者断言只有提醒时 `finish_task` 的回答含“界面规范检查有 1 条提醒”，约 102–109 行）；`git grep finish-lint src/agents/tools.ts` 为空，证明这条断言是经 `finishChecks` 走通的；新测试里假模块登记一个只返回 `reply` 的 `finishChecks`，`finish_task` 的回答含这段话、时间线有它的 `note`，返回 `hold` 时任务不算完成；假模块的 `serve` 在只调 `startServer`、不经 `boot` 时被调且只调一次，`background` 不被调；新测试：一个测试用的假模块（工具、分组、权限项、一条接口），用开着的配置构造 App 时能用；用关着的配置构造 App 后，引用它分组的角色仍能 `parseRoleText`、`roleTools`、`delegatableRole`，`setRoleTools` 写 `group:<假模块分组>` 不报错；`toolList()`、`mcpTools(contextToolNames(ctx))`、`callTool`（含经 `omem_call`）、`TOOL_GROUPS`、`can()`、`ROUTE_RULES` 里都没有它；再用开着的配置构造一次又都回来。真实命令行入口的验收放在 E（假模块进不了子进程）。

**A2 迁移、PostgreSQL 和拉取**（约 450–650 行，依赖：A0，与 A1、A3 并行）

- **目标**：3.6 的模块迁移链在 SQLite 和 PostgreSQL 上都能跑；拉取清单合并模块表。
- **动的文件**：`core/db.ts`（`openDb` 末尾跑模块迁移、建 `omem_module_versions`）、`core/sql-driver/schema.ts`（`initSchema` 写模块版本、`checkSchemaVersion` 查模块版本、`migrateSchema` 跑模块脚本）、`scripts/sql-pg-schema.ts`（跳过版本表、基线写模块版本）、`scripts/sql-pg-migration.ts`（`--module`）、`core/sql-driver/import-sqlite.ts`（源和目标都跳过 `omem_module_versions`；导入前比较源文件的模块版本）、`core/pull-data.ts`（合并 `pull.tables`，导出合并后的 device 清单）、`test/pull-complete.test.ts`（只在 device 判断处并上宿主导出的清单，不删现有字面量）。
- **验收**：typecheck；`test/pull-complete.test.ts`、`test/sql-inventory.test.ts`、`test/postgres-import.test.ts` 不改通过，PostgreSQL 的结构版本测试（按仓库现有的 PG 测试方式）；新测试 `test/module-migrations.test.ts` 覆盖 3.6 末尾那张表的六个场景，PostgreSQL 的四个照 `test/postgres-import.test.ts` 的方式只在有 PostgreSQL 时跑。

**A3 扩展点**（约 450–600 行，依赖：A0，与 A1、A2 并行）

- **目标**：3.4 里除 `finishChecks`、`runToolGrants`（归 A1）以外的 6 处核心路径改成遍历登记点，同一个交办里由 `uidesign` 的 `module/extends.ts` 登记原来的函数，行为不变。
- **动的文件**：`agents/code.ts`（`codeTurnGuards`、`reviewFacts`）、`agents/review.ts`（`change.uiSpec` 的名字和说明改由 `reviewFacts` 提供；`REVIEW_TOOLS` 合并工具的 `review` 标记）、`agents/code-branch.ts`（`workspaceHolders`）、`agents/jobs.ts`（`agentTurns`）、`channels/lark-bot.ts`（`replyClaims`）、`plugins/types.ts`、`plugins/blocks.ts`、`plugins/sandbox.ts`（`pluginProbe`）、`packages/plugin-sdk`（`Probe`、`ProbeNode`、`Tokens` 类型移入）、`plugins/figma/*.ts`（改类型引入）、`core/app.ts`（`ModuleChangedEntities`）、`core/spaces.ts`（`updateSpace` 遍历模块的 `spaceSettings`，`uidesign` 的五个校验原样搬进 `src/uidesign/module/space-settings.ts`）、填 `src/uidesign/module/extends.ts`。
- **验收**：typecheck；`test/uidesign-fix.test.ts`、`uidesign-protos.test.ts`、`uidesign-comments.test.ts`、`uidesign-promote.test.ts`、`uidesign-spec-scopes.test.ts`、`uidesign-playground.test.ts`、`uidesign-probe.test.ts`、`figma-tools.test.ts` 不改通过，加上任务列的常用几个。
- **注意**：`spaces.ts` 只有 A3 动（B3 不再碰），所以空间设置的搬移放在这里。

**A4 关着时的边界**（约 250–400 行，依赖：A0，与 A1、A2、A3 并行）

- **目标**：模块关着时，它留下的持久对象不再能把它“叫醒”：排队的运行、开着的提问卡、自定义过的插件档案（3.5）。
- **动的文件**：`agents/runs.ts`（`kick` 里按 `runInputKeys` 和关着模块声明的 `runKinds` 取消）、`agents/asks.ts`（`answerAsk` 开头的判断）、`agents/ask-expiry.ts`（`sweepStaleAsks` 加“模块已关闭”一类）、`agents/specs.ts`（`pluginOff` 和三个读法、保存删除的拒绝）、`plugins/registry.ts`（`setPluginSpecSource` 加 `off`）、填 `src/uidesign/module/owned.ts`（`askHandlers: ["uidesign-brief", "uidesign-proto-confirm"]`、`runInputKeys: ["uidesignProto", "uidesignFix"]`）。
- **验收**：typecheck；`test/uidesign-briefs.test.ts`、`uidesign-protos.test.ts`、`uidesign-fix.test.ts` 不改通过；新测试用假模块：开着时登记的提问能回答、带标记的运行照跑；用关着的配置构造 App 后，回答返回 409、提问变成失效（`context.lapsedAs` 是“模块已关闭”）、处理者没有被调用，排队的带标记运行被取消且处理函数没有被调用，`sweepStaleAsks` 把剩下开着的卡转成失效；假模块随带的插件档案先自定义一份，关着时 `listAgentSpecs` 不含、`findAgentSpec` 为 null、`readAgentSpec` 和 `agent()` 报模块已关闭、`saveAgentSpec` 同名拒绝，再开后副本原样回来；`test/agent.test.ts`、`test/plugins.test.ts` 不改通过。

**B1 搬工具**（约 650–800 行，几乎全是移动，依赖：A1）

- **目标**：21 个工具和 `protoSceneAddress` 移出 `tools.ts`，进 `src/uidesign/tools/{spec,brief,proto,fix,check,canvas}.ts`；`tools.ts` 不再引入 `uidesign/`。
- **动的文件**：`agents/tools.ts`（删）、`agents/tool-help.ts`（删 4 个分组和 `CODE_STARTERS`、`ROLE_TOOLS`、`CORE_TOOLS` 里的 5 个名字，改由工具标记提供；`review.ts` 的 `REVIEW_TOOLS` 字面量里的 5 个名字先不删，重复无害，E 一并清掉）、`src/uidesign/tools/*.ts`（新）、`src/uidesign/module/tools.ts`（填 `tools`、`toolGroups`）、把 `briefArgs` 从 `briefs.ts` 拆到参数文件（3.3 的“清单要薄”）。
- **验收**：typecheck；`test/tool-help.test.ts`、`test/role-tools.test.ts`、`test/uidesign-lint.test.ts`、`uidesign-spec.test.ts`、`uidesign-checks.test.ts`、`uidesign-briefs.test.ts`、`figma-canvas-tools.test.ts` 不改通过；`loadRole("assistant")` 展开后的工具含原来那些 `uidesign_*`、`figma_canvas_*`（和搬之前的集合相同）；`git grep "uidesign" src/agents/tools.ts src/agents/tool-help.ts` 为空。

**B2 搬接口、权限项和预览钩子**（约 300–400 行，依赖：A1）

- **目标**：`http.ts`、`routes.ts`、`capabilities.ts` 不再认识 `uidesign`。
- **动的文件**：`server/http.ts`（删 10 个路由注册调用、`isFigmaPluginChannel` 跳过、`registerPreviewMock`）、`auth/routes.ts`（删 41 条规则）、`auth/capabilities.ts`（删 3 项）、`src/uidesign/module/http.ts`（`routes.rules` 和 `register`，里面依次调现有的 10 个 `register*Routes`）、`src/uidesign/module/access.ts`（`capabilities`）、`src/uidesign/module/serve.ts`（`watchFixes`、`watchPromotions`、`registerPreviewCommentHooks` 从路由注册函数里挪进来，`registerPreviewMock` 从 `http.ts` 挪进来，条件是 `ctx.previews`）。
- **验收**：typecheck；`test/permissions.test.ts`、`test/uidesign-comments.test.ts`、`test/uidesign-preview-mock.test.ts`（这两个只调 `startServer`，靠 `serve` 挂上批注脚本和 Mock）、`figma-plugin-channel.test.ts`、`uidesign-walk.test.ts`、`uidesign-stats.test.ts` 不改通过；`git grep uidesign src/server/http.ts src/auth/routes.ts src/auth/capabilities.ts` 为空。
- **注意**：`serve` 由 A1 接进 `startServer`，B2 只是搬内容。`setSceneCapture` 归 B3 的 `module/background.ts`，两者不改同一个文件。

**B3 搬配置、拉取、启动和命令行**（约 250–400 行，依赖：A0、A2）

- **目标**：`config.ts`、`settings-sections.ts`、`pull-data.ts`、`main.ts`、`cli-main.ts` 不再认识 `uidesign`。
- **动的文件**：`core/config.ts`（删 `uidesign` 段，两处读改成 `moduleConfig`）、`auth/settings-sections.ts`（删 `uidesign: "assistant"`，改由清单 `config.section`）、`core/pull-data.ts`（删 7 项）、`main.ts`（删 `setSceneCapture`）、`cli-main.ts`（删 `uidesign lint`）、`src/uidesign/module/data.ts`（`config`、`pull`、`cli`）、`module/background.ts`（`setSceneCapture`）、`uidesign/finish-lint.ts`、`compare-migrated.ts`（读配置的两行）。
- **验收**：typecheck；`test/config-merge.test.ts`、`test/pull-complete.test.ts`、`test/uidesign-lint-cli.test.ts`、`uidesign-compare.test.ts`、`uidesign-protos.test.ts` 不改通过；已有 `config.json` 里的 `uidesign` 段读回来值不变。

**A5 角色、运行种类、定时任务的登记**（约 300–450 行，依赖：A1、A3、A4；和 B 同一波）

- **目标**：清单的 `roles`、`runKinds`、`schedules` 在宿主里生效，关着时按 3.5 处理。`uidesign` 三样都没有，用测试里的假模块验收。
- **动的文件**：`agents/builtin-roles.ts`（同步函数往 `roleGroups`、`upkeepRoles` 里加减模块角色；`isBuiltinRole` 认得全部声明过的模块角色，新增 `roleAvailable` 只认启用的；`roleSourceText`、`listRoleStates` 按角色找文件，模块角色读清单的 `file`）、`agents/runner.ts`（`loadRole` 约 125–140 行按同一个找文件的函数读，关着时拒绝）、`agents/jobs.ts`（`agent()` 约 433 行对关着模块的角色报“模块已关闭”）、`agents/run-kinds.ts`（`ModuleRunKinds`）、`agents/instruction-sections.ts`（场景词并进全部模块的运行种类）、`agents/runs.ts`（同步函数登记模块的处理函数）、`core/scheduler.ts`（`ensureDefaultSchedules` 并进模块的 `schedules`，同步函数登记 runner，`listSchedules` 不返回关着模块的）。
- **验收**：typecheck；`test/role-groups.test.ts`、`test/role-tools.test.ts`、`test/instructions.test.ts` 不改通过；新测试 `test/module-roles.test.ts` 用一个假模块（一个角色文件放在测试夹具目录、一个运行种类、一个定时）：开着时角色在 `listRoleStates` 和 `roleGroups` 的指定组里、`loadRole` 能读、运行种类的处理函数被调、定时被 `restartScheduler` 建起来；关着时三样都不在，排队的这类运行被取消，角色正文里写这个种类的 `<!-- when: -->` 不抛错，同名档案仍不能建；再开都回来。

**C 网页清单**（约 300–450 行，依赖：A1 的 `GET /api/modules`；与 B 并行）

- **目标**：网页按 3.2 的网页清单注册模块的路由、导航、设置键和卡；`uidesign` 的网页入口全部进 `web/src/modules/uidesign/index.ts`。关着时只过滤这张表，外壳的文件里不再识别 `uidesign`。
- **动的文件**：新建 `web/src/modules/types.ts`、`web/src/modules/index.ts`、`web/src/modules/uidesign/index.ts`（四条路由和重定向、`/uidesign` 导航项、预加载路径、`advance` 栏的 `uidesign` 键、四个卡槽：设置页 `advance` 栏的卡、空间设置的 `UiDesignSpaceSettings`、账号页的 `FigmaPluginPairing`、数据页的 `UiDesignInsights`，以及换空间的跳转）、`components/ModuleSlot.vue`；改 `web/src/main.ts`、`App.vue`、`views/Settings.vue`、`settings/Advance.vue`（卡片挪成组件）、`settings/Spaces.vue`、`Account.vue`、`Insights.vue`（各换成 `<ModuleSlot>`）、`store.ts`（存启用的模块）。
- **验收**：`test/web-uidesign.test.ts` 不改通过；`git grep -i uidesign web/src/main.ts web/src/App.vue web/src/views/Settings.vue web/src/views/settings/Advance.vue web/src/views/settings/Spaces.vue web/src/views/Account.vue web/src/views/Insights.vue` 为空；`node scripts/screens.ts` 对演示数据截 1440 / 390 两种宽度，开着和关着各一张。
- **注意**：`Settings.vue`、`Insights.vue` 在“不要动”的名单里（网页正在由别人整理）。这一项要本人和网页整理的人排期，或者等整理完再派。

**E 关着启动的验收测试**（约 150–250 行，依赖：B1、B2、B3、A3）

- **目标**：restructure.md 第 11 节第 1 期的验收写成测试。
- **动的文件**：`agents/review.ts`（删 `REVIEW_TOOLS` 里已由标记提供的 5 个名字）；新建 `test/module-off.test.ts`（单独一个文件，靠 vitest 的按文件隔离不污染别的测试）：`modules.disabled: ["uidesign"]` 启动后，没有 `uidesign_*` / `figma_canvas_*` 工具和四个分组，`CORE_TOOLS` / `ROLE_TOOLS` / `CODE_STARTERS` 里没有它们，没有 `uidesign.*` 权限项，`loadRole("assistant")` 展开后不含 `uidesign_*` / `figma_canvas_*`，Agent 页的角色列表和 `roleTools(app, "assistant")` 不报错，换回开着的配置后主助手的工具恢复，`GET /api/uidesign/briefs` 404 且 `ROUTE_RULES` 没有 `/api/uidesign/`，`registeredRoutes` 和规则表仍然相等；先留旧卡再关闭：开着时交一份带两种做法的简报、让原型交出供选择的版本（照 `test/uidesign-briefs.test.ts` 用假 Agent），换成关着的配置重启后在旧卡上选一种做法，返回 409“模块已关闭”、卡片转成失效、`uidesign_briefs` 那一行没变、没有新的带 `uidesignProto` 的运行；`uidesign-*` 档案不在（先在开着时自定义一份 `uidesign-assistant`，关着时列表、按名查找、按名发起运行都不可用，再开后副本恢复），`/api/modules` 不含它；真实命令行入口（照 `test/omem-cli.test.ts` 的写法起子进程）：在 `modules.disabled: ["uidesign"]` 的数据目录上，本地 `omem tool help` 的输出不含 `uidesign`，`omem tool uidesign_lint ...` 退出码 1 且报没有这个工具，不带 `--url` 的 `omem mcp` 用 `StdioClientTransport` 列出的工具不含 `uidesign_*` / `figma_canvas_*`，`omem uidesign lint` 退出码 1 且说模块已关闭；`docs/v2/status.md`、`acceptance.md`、Wiki 变更记录按共同要求同步。
- **验收**：新测试通过；全部 `test/uidesign-*.test.ts`、`figma-*.test.ts` 和任务列的常用几个不改通过。

### 4.3 热点文件归属

每一波里一个热点文件只归一个交办。

| 文件 | 第一波（A0） | 第二波（A1 / A2 / A3 / A4） | 第三波（B1 / B2 / B3 / C / A5） |
| --- | --- | --- | --- |
| `agents/tools.ts` | — | A1 | B1 |
| `agents/tool-help.ts` | — | A1 | B1 |
| `server/http.ts` | — | A1 | B2 |
| `auth/routes.ts` | — | A1 | B2 |
| `auth/capabilities.ts` | — | A1 | B2 |
| `core/db.ts` | — | A2 | — |
| `core/pull-data.ts` | — | A2 | B3 |
| `core/config.ts` | A0 | — | B3 |
| `auth/settings-sections.ts` | A0 | — | B3 |
| `core/app.ts` | A0（构造函数一行） | A3（`ModuleChangedEntities` 类型） | — |
| `main.ts` | A0 | A1（后台段一行） | B3 |
| `cli-main.ts` | A0 | — | B3 |
| `core/spaces.ts` | — | A3 | — |
| `agents/runner.ts` | — | A1 | A5 |
| `agents/runs.ts` | — | A4 | A5 |
| `agents/asks.ts`、`ask-expiry.ts`、`specs.ts`、`plugins/registry.ts` | — | A4 | — |
| `agents/builtin-roles.ts`、`run-kinds.ts`、`instruction-sections.ts`、`core/scheduler.ts` | — | — | A5 |
| `agents/jobs.ts` | — | A3 | A5 |
| `agents/code.ts`、`review.ts`、`code-branch.ts`、`channels/lark-bot.ts`、`plugins/*`（`registry.ts` 除外） | — | A3 | E（只删 `REVIEW_TOOLS` 里重复的名字） |
| `web/src/main.ts`、`App.vue`、`Settings.vue` 等外壳文件 | — | — | C |
| `core/modules.ts` | A0 | — | — |
| `src/uidesign/module/*` | A0 建空文件 | A1：`tool-hooks.ts`；A3：`extends.ts`、`space-settings.ts`；A4：`owned.ts` | B1：`tools.ts`；B2：`http.ts`、`access.ts`、`serve.ts`；B3：`data.ts`、`background.ts` |

`core/modules.ts` 在 A0 里写完 `syncModules` 和 `onModuleSwitch`；第二波各张表在自己的文件末尾登记同步函数，不再回头改它。

### 4.4 第 1 期不做的

| 项 | 原因 | 以后的形状 |
| --- | --- | --- |
| 模块新增设置页分栏（不只是往已有栏里加键和卡） | `uidesign` 只往“高级”栏加一段 | 网页清单加 `settingsTabs` |
| 把界面设计的插件并进模块 | 第 2 期已搬到 `src/loops/uidesign/plugin/` | 模块清单用 `pluginDir` 声明位置，插件宿主按 `plugin` 认出插件。关闭模块后仍保留这个插件名 |
| `preview-mock.ts` 搬到 Mock、认站点上移到内核、`briefs.ts` 改走 `deliverToConversation` | 第 1 期验收不需要；Mock 和持续跟进还不是模块 | 见 2.2 的建议。注意：在这之前关掉 `uidesign` 会连带关掉预览的 Mock |

## 没确认的地方，和对 restructure.md 的修改建议

**没确认**

- 清单引入链会不会形成循环：`module-list.ts` 由 `core/modules.ts` 引入，而 `tools.ts`、`capabilities.ts`、`pull-data.ts` 在引入时就读它。A0 要先用一个空清单验证引入顺序，再让 B1 把真正的工具放进去。
- 关着时扩展和 Figma 插件收到 404 怎么提示；工作区被回收后原型能不能自己恢复预览。
- 停用的插件的通用路由各返回什么，没有逐条核对。

**对 restructure.md 的修改建议**

| 位置 | 现在写的 | 建议 |
| --- | --- | --- |
| 第 3 节“L2 的模块之间不直接引入” | 一律不引入，只经内核接口和事件 | 改成“只能引入 `requires` 里声明的模块的 `api.ts`，单向”。`uidesign` 的原型转正、只改样式的交办就是发起一次交办，硬改成事件只会更绕（2.2） |
| 第 4 节“关掉一个模块：……配置段不读” | 配置段不读 | 补一句：值留在 `config.json`，设置页不显示也不能改；空间设置同理（3.5） |
| 第 4 节表格“事件：模块订阅……事件” | 新设订阅接口 | 已有 `app.events` 总线就够订阅；真正缺的是“能认领、有返回值”的登记点（3.4），这一行改成“扩展点” |
| 第 4 节模块目录形状 | `module.ts` 一个文件 | 第 1 期拆成 `module/` 下几个部件文件，为的是并行交办不改同一个文件（4.3）；第 2 期可以再合 |
| 第 11 节第 1 期验收 | 关掉后“工具、角色、路由、导航都没了” | 补一句：`uidesign` 没有内置角色、运行种类和定时任务，它的“角色”是随带插件的档案；内置角色、运行种类、定时任务的关闭语义用假模块验收（A5） |
| 第 12 节第 9 条 | 先不做“关着的模块连表都不建” | 同意，并据此定“模块迁移不分开关都跑”（3.6） |
