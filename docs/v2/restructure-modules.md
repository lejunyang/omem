# 模块接口：接缝清单和草案（重构第 1 期的设计准备）

这份文档给第 1 期（[restructure.md](restructure.md) 第 4、11 节）拆交办用：先写清每种注册项现在怎么实现，再列出 `src/uidesign` 和核心之间的每一处接缝，然后给出模块清单的类型草案，最后拆成可以并行的编码交办。

- **依据**：2026-12-12 的 `docs/restructure-modules` 分支（基于 `9783a07d7`）。行号是大致位置，文件会变；函数名和常量名照实写。
- **分层**：`scripts/structure-layers.ts`（任务里说的“每个文件归哪层”）在仓库和在途分支里都还不存在，第 0 期还没交。本文按 restructure.md 第 9 节的目录推断层次，推断的地方写明。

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
| 规则表 | `auth/routes.ts` 的 `ROUTE_RULES: Record<string, RouteRule>`（约 42 行起，667 条），键是注册时的路由 `GET /api/...`，值是 `public` / `self` / `owner` / `handler` / `{g}` / `{cap, at}` / `{member}` / `{run}` 等。`checkRoute`（约 870 行）在 `preHandler` 钩子里查（`http.ts` 约 285 行）；本人直接放行，没登记的路由只给本人。 |
| 对应关系 | 只靠键名字符串对应。`http.ts` 的 `onRoute` 钩子（约 223 行）把每条 `/api/` 路由记进 `registeredRoutes`；`test/permissions.test.ts` 的 “knows what every API route needs”（约 450 行）要求两边**完全相等**：注册了的都要有规则，有规则的都要注册了。 |
| 登录检查的例外 | `onRequest`（`http.ts` 约 250 行）里逐条写死跳过登录的路由：运行的 git、`/api/hooks/`、`isFigmaPluginChannel(route)`、工具接口、分享链接……规则表里写 `public` 本身不会让路由跳过登录。 |
| 拆到功能目录的接口 | `http.ts` 有 531 个内联处理函数，另有 32 个 `register*Routes(server, app, who)`：19 个顶部静态引入后调用，13 个在 `startServer` 中途 `(await import("…-http.ts")).registerXRoutes(server, app, who)`。规则仍全在 `routes.ts`。 |
| 最好的一种挂法 | `src/uidesign/*-http.ts` 这一类：功能目录里一个 `registerXRoutes(server, app, who)`，`http.ts` 里一行懒加载调用，处理函数自己用 `who(req)` 限定空间。缺的是规则：要跟着路由写在同一个文件里，由宿主合进规则表。 |
| 插件能不能贡献 | 插件没有自己的路由：页面和工具走通用的 `/api/plugins/:id/...`（plugins.md“插件接口”），回调走 `/api/hooks/:plugin/:name`。不能新增权限项。 |
| 关掉会不会消失 | 一方接口没有开关。插件停用后它的通用路由返回“插件不存在或已停用”一类错误（路由本身还在）。 |

### 6. 后台任务

| 问题 | 现状 |
| --- | --- |
| 运行种类 | `agents/run-kinds.ts` 的 `runKinds`（`as const`，约 80 种）→ `RunKind`。它同时是 `<!-- when: -->` 的合法场景词。 |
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

- **“角色”是插件档案**：设计助理、界面规范检查、原型处理者是内置插件 `plugins/uidesign` 的三个档案（`agents/assistant.md`、`checker.md`、`prototyper.md`），另带 5 个技能。这个插件没有服务端代码，清单 `tools:` 列了 29 个宿主工具名，其中 10 个是 `uidesign_*`。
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
| `server/http.ts` 约 4915 行 | 有预览端口时 `registerPreviewMock(app)`，关闭时撤掉 | 启动 | 进模块 `start`（`registerPreviewRequestHook` 本身是登记式的）。没确认：没有预览端口时登记它有没有副作用，搬的交办要核对 |
| `core/pull-data.ts` 约 113–124 行 | 7 张表的拉取规则（`_briefs`、`_checks`、`_findings`、`_protos`（带 `local`）、`_proto_versions`、`_comments`、`_pairs`） | 拉取 | 模块清单 `pull.tables`，同一个 `Table` 形状 |
| `test/pull-complete.test.ts` 约 58 行 | `device` 清单里的 `uidesign_spec_proposals`、`uidesign_figma_plugins` | 拉取 | 模块清单 `pull.device`；测试从宿主取合并后的清单 |
| `core/spaces.ts` 约 5–6、117–121、131–188 行 | `updateSpace` 校验 `uidesign.repoProto` / `.playground` / `.fixPaths` / `.specs` / `.previewMock`；`previewMockSettingsSchema` 定义在 `spaces.ts` | 配置（空间） | 模块清单 `spaceSettings: { key: "uidesign", normalize }`，`updateSpace` 对每个登记的键调一次；`previewMockSettingsSchema` 随 `preview-mock.ts` 走 |
| `core/config.ts` 约 1135–1144 行 | `uidesign: { lintOnFinish, compareOnMigrated }` | 配置 | 模块清单 `config`。只有两处读它（`finish-lint.ts` 约 82 行、`compare-migrated.ts` 约 155 行） |
| `auth/settings-sections.ts` 约 24 行 | `uidesign: "assistant"` | 配置 | 模块清单 `config.section` |
| `agents/code.ts` 约 12、1218 行 | `hasSpaceSpec` 算评审事实 `change.uiSpec`（检查档案的触发条件） | 扩展点 | 编码环节开“评审事实”登记（`reviewFacts`），`uidesign` 登记 `change.uiSpec` |
| `agents/code.ts` 约 496、903–950 行 | `input.uidesignFix` 时每轮懒加载 `uidesign/fix.ts`，查改动有没有出 `fixPaths`、记违规 | 扩展点 | 编码环节开“编码轮守卫”登记（`codeTurnGuards`），按 `run.input` 的标记匹配 |
| `agents/review.ts` 约 22、47、57、76 行 | `REVIEW_TOOLS` 里 5 个 `uidesign_*`；`change.uiSpec` 的名字、说明和 `ReviewMetrics` 字段 | 工具、扩展点 | `REVIEW_TOOLS` 改由工具标记 `review: true` 合并；`change.uiSpec` 的说明随 `reviewFacts` 登记 |
| `agents/runner.ts` 约 85、747 行 | `FIX_RUN_TOOLS` / `fixRunTool` 给成员的只改样式交办保留交结果工具 | 扩展点 | `runToolGrants`（同 `tools.ts`） |
| `agents/jobs.ts` 约 391 行 | `agent` 处理函数先看 `input.uidesignProto`，转给 `runProtoTurn` | 后台任务 | 运行变体登记（`agentTurns`：输入标记 → 处理函数）。已有运行的 `input` 不变，所以不能改成新的运行种类 |
| `agents/code-branch.ts` 约 184 行 | 直接查 `uidesign_protos` 判断工作区是否被原型占着 | 扩展点 | “工作区占用”登记（`workspaceHolders`） |
| `channels/lark-bot.ts` 约 1264、1320 行 | 回复在原型版本消息下的群消息记成批注并 `return`，不交给助手 | 事件（可认领） | 渠道收到“回复某条消息”时依次问登记的认领者（`replyClaims`），认领了就停 |
| `plugins/types.ts` 约 85–89 行 | `PluginContext.saveProbe?` 和它的参数类型 `uidesign/types.ts` 的 `Probe` | 插件上下文 | `Probe` / `ProbeNode` / `Tokens` 类型移到 `packages/plugin-sdk`（插件 `plugins/figma` 已经类型引入它们）；`saveProbe` 的实现由模块登记，模块关着时字段不给（`plugins/figma/read-tools.ts` 约 99 行已经处理没有它的情况） |
| `plugins/blocks.ts` 约 155、`plugins/sandbox.ts` 约 174 行 | 两处 `saveProbe` 的实现懒加载 `uidesign/probe-store.ts` | 插件上下文 | 同上 |
| `plugins/registry.ts` 约 503、632 行 | `groupTools`、`unloadCode` 里为“插件和宿主分组同名（内置插件 `uidesign`）”留的特例 | 工具分组 | 模块和它的插件合并后，分组归模块，插件不再碰；特例保留但说明改写（逻辑本身是通用的同名保护） |
| `core/app.ts` 约 23 行 | `AppEvent` 的 `changed` 里 `uidesign-spec` / `-spec-proposal` / `-check` | 事件 | 类型扩展：内核开 `interface ModuleChangedEntities`，模块用 `declare module` 补名字（只有类型，可擦除） |
| `main.ts` 约 272 行 | 后台启动时 `setSceneCapture(sceneCaptureFor(app))` 接起原型和页面快照 | 启动 | 进模块 `start` |
| `cli-main.ts` 约 1343 行 | `omem uidesign lint` | 命令行 | 模块清单 `cli(program, helpers)`，照 `decisionCommands(program, open)` 的写法 |
| `remote/browser-bridge.ts` 约 48 行 | 只是注释（快照大小） | 无 | 不动 |
| `roles/coder.md` 第 3、33 行 | `tools:` 写了 `uidesign_lint`、`uidesign_spec`；“界面规范”一节带 `<!-- tools: uidesign_lint -->` | 角色 | 不用改：模块关着时 `prepareRun` 删掉没注册的工具名，这一节随之去掉（`runner.ts` 约 722 行）。注意：这是核心角色写着模块工具名，第 2 期考虑改成模块向角色“追加工具”的声明 |
| `plugins/uidesign/` | 三个档案、五个技能，清单列宿主工具名 | 角色（档案） | 模块清单 `plugin: "uidesign"`：模块关着时这个插件不加载（`loadPlugins` 已有 `include` 参数）。第 2 期把目录并进模块 |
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
| `site/features/uidesign.md` 等、`docs/v2/ui-design.md` | 用户文档、设计文档 | 文档 | 不动 |

### 2.2 它向外依赖了谁

按引入的目标文件统计（`src/uidesign` 下全部 `import` 和 `await import`，括号里是处数）。层次按 restructure.md 第 9 节推断。

| 目标 | 文件 | 推断的层 | 是否允许 |
| --- | --- | --- | --- |
| `core` | `app`（35）、`util`（31）、`users`（24）、`db`（14）、`spaces`（13）、`git`（6）、`notify`（3）、`health`（2）、`tools`（1） | 内核 | 允许 |
| `auth` | `permissions`（6）、`connection-sharing`（1） | 内核 | 允许 |
| `items` | `store`（7）、`access`（2）、`materials`（2） | context | 允许 |
| `agents`（运行时） | `runs`（7）、`artifacts`（5）、`sandbox`（3）、`asks`（2）、`ui-blocks`（2）、`specs`（2）、`inbox`（2）、`tools`（2，只引入 `ToolContext` 类型）、`threads`（1）、`runner`（1）、`types`（1） | 内核（agent、asks、tools） | 允许 |
| `agents`（编码） | `code`（4）、`code-works`（3）、`code-delegate`（2）、`code-tasks`（2）、`code-check-state`（1）、`code-branch`（1）、`review`（1）、`review-fix`（1）、`workspaces`（3）、`worktree-index`（3） | 环节 `loops/coding` | **不允许** |
| `agents`（预览） | `previews`（10）、`preview-access`（6）、`preview-hooks`（2） | 环节 `loops/coding/preview` | **不允许**（`preview-hooks` 本身是登记接口） |
| `mocks` | `preview-mock.ts` 引 `match`、`schema`、`store`；`walk.ts` 引 `sites` | 环节 `loops/mocks` | **不允许** |
| `situations` | `briefs.ts` 引 `chat`（`situationOfRun`）、`instances`（`deliverSituation`） | 环节 | **不允许** |
| `channels/listen` | `briefs.ts` 引 `getContext` | 环节（采集与观察）；没确认 | **不允许** |
| `remote` | `probe-browser.ts` 引 `browser-bridge`、`browser-tools`；`probe-server.ts` 引 `aad` | 第 9 节没写 `remote` 归哪层 | 没确认 |
| 仓库根的 `plugins/figma` | `figma-probe.ts` 引 `api.ts`（`figmaJson` 等）、`probe.ts`（`figmaToProbe`）；`figma-plugin/tools.ts` 引 `probe.ts` | 内置插件的代码 | **不允许**（宿主代码运行时引入插件代码，而插件又类型引入宿主） |

不允许的几类，建议的解法：

| 依赖 | 建议 | 理由 |
| --- | --- | --- |
| 编码（`code*`、`review*`、`workspaces`、`worktree-index`） | **承认依赖**：清单写 `requires: ["coding"]`，只允许引入编码环节对外的入口（第 1 期先把这些文件列为“编码的对外面”写进依赖清单测试的基线，第 2 期编码变成模块时收成一个 `api.ts`）。反方向（`code.ts`、`code-branch.ts` 认识 `uidesign`）全部改成编码环节开的扩展点：`reviewFacts`、`codeTurnGuards`、`workspaceHolders` | 原型转正、只改样式的交办本来就是“发起一次交办”，经事件绕一圈只会更难懂。单向依赖加显式声明，比“L2 之间一律不引入”更符合实际 |
| 预览（`previews`、`preview-access`） | 同上，算在 `coding` 依赖里（第 9 节把预览放在 `loops/coding/preview`） | 原型的预览就是交办的预览 |
| `mocks` 的 `match` / `schema` / `store` | `preview-mock.ts` 不引入 `uidesign` 的任何东西，它是 Mock 功能放错了目录：搬到 `mocks`，由 Mock 模块登记预览钩子。它读的空间设置键 `uidesign.previewMock` 是数据路径，保持不变 | 关掉界面设计时，预览的 Mock 不该跟着没了 |
| `mocks/sites` 的 `resolveBrowserSite` | “按网址认空间”上移到内核的空间（和 `site-settings.ts` 一起）。`core/spaces.ts` 现在就引入 `mocks/site-settings.ts`，本身也是内核引入环节 | 认站点被 `tools.ts`、`http.ts`、`spaces.ts`、`walk.ts` 共用，属于空间的设置。没确认：`sites.ts` 里“问本人这是哪个空间”的提问卡部分是否一起上移 |
| `situations`、`channels/listen`、`inbox`（`briefs.ts` 把设计同学的回答投回提问的会话） | 经内核接口：内核提供“把一段话投回某个会话”（`deliverToConversation`），持续跟进在内核登记“这个会话归我投递”的处理者；`situationOfRun` 改成同一处的查询 | 投递回会话是内核（提问与通知）的事；`briefs.ts` 不该知道会话背后是持续跟进还是普通对话 |
| `remote` | 等第 0 期的分层清单定归属。若归内核（浏览器桥和桌面控制是宿主能力），则允许 | 没确认 |
| `plugins/figma` | 第 1 期：类型（`Probe`、`ProbeNode`、`Tokens`）移到 `packages/plugin-sdk`，消掉插件 → 宿主的引入；`figma-probe.ts` 对 `plugins/figma/api.ts`、`probe.ts` 的运行时引入在清单里声明为对内置插件代码的依赖（`requires: ["plugin:figma"]` 一类写法，见 3.2）。第 2 期再看能不能改成经 Figma 插件注册的读取器 | 两边都是仓库内代码，先把方向理成单向 |
