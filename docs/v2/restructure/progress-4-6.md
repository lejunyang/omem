# 第 4、5、6 期的进展（2026-12-13）

三期的设计在同目录的 `proposals.md`（提议与晋升）、`channels.md`（渠道）、`context.md`（context 契约）。这一页只记：哪些交办已经在 main 上、各自落在哪、合并时偏离设计的地方、接下来卡在什么上。总方案和各期的进度表在 `../restructure.md` 第 14 节。

三期到现在都只做了“契约、登记、适配、守卫”这一层。全开状态下对用户可见的变化只有 Telegram 的提问（见第 2 节）；其余都是行为不变的搬迁和新增的登记点。

## 1. 第 4 期：提议与晋升

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| P1 | 统一的提议记录、种类登记表、新存储（只给新的晋升记录用，旧表由各自的适配读） | `src/kernel/proposals/{types,registry,repository}.ts`，迁移第 282 版 `proposals` 表 |
| P2 | 技能分享的实现从内核搬回技能 | `src/context/skills/share/{schema,review,apply}.ts` |
| P5 | 档案改动提议和复盘学习的实现搬回各自的层，内核里的 `proposals.ts` 删掉 | `src/context/profiles/proposals/{store,apply,provider}.ts`、`src/loops/improve/proposals/{expiry,learning}.ts` |
| P4 | 技能分享接到统一契约；空间里的技能可以提到全库 | `src/context/skills/proposals/{provider,promotion}.ts` |
| P6 | Mock 改动、设计规范两种提议接到统一契约，由各自的模块登记，模块关着时不列 | `src/loops/mocks/proposal-provider.ts`、`src/loops/uidesign/module/proposal-provider.ts` |
| P7 | 事项更新提议、沉淀提名接到统一契约 | `src/context/items/changes/proposal-provider.ts`、`src/context/wiki/distill/proposal-provider.ts` |

- **现在有六种提议的适配**：技能分享、档案改动、Mock 改动、设计规范、事项更新、沉淀提名。前四种里 Mock 和设计规范已经登记；其余四种只导出，等组装那一件（P3b）统一接上。
- **和设计不同的地方**：
  - 各适配的 `decision` 现在都返回 `null`，谁能采纳仍由原来的能力检查拦。统一的“按能力找决定人”“资源主人决定”在通用决定那一件（P3a）里加。
  - 通知里的链接没有改：统一详情的网页还没有，改了会指向不存在的页面。
  - P7 验收里“扩大读者必须经材料主人确认”依赖通用流程，这一期没测。
- **还没做**：P3a 通用决定、P3b 接口和工具及组装、P8 AI 规则与历史来源，三件都要改主体那一期（第 3 期）正在动的文件，等它合进 main；P9 起（记忆晋升、Wiki、口径、材料入口、宿主候选、全库落点、检索与引用、网页、端到端验收）依赖 P3。

## 2. 第 5 期：渠道

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| C1 | 渠道实例的契约和注册表：一个实例登记一次，注册表替它接上会话投递、通知、提问、展示块和认人 | `src/kernel/channels/{contract,registry}.ts` |
| D1 | 三项新的结构守卫（渠道外直接查渠道的表、读渠道的配置、本人身份的写命令字面量）和按文件的引入符号清单 | `scripts/structure-inventory.ts`（`--channel-symbols`） |
| C2 | 插件渠道和 OneBot 改成渠道实例，收发、通知、认人、未绑主人的提示不变 | `src/kernel/modules/plugins/catalog/channels.ts`、`src/adapters/channels/onebot/onebot.ts` |
| C3 | Telegram 改成渠道实例，补上提问卡、改卡、话题 | `src/adapters/channels/telegram/{api,bot,asks,refs,telegram}.ts` |
| E0 | 模块接管核心的旧角色名、运行种类名、定时名（清单的 `adopts`）；和第 6 期共用，代替设计里的 N1（`legacyNames`） | `src/kernel/agent/role-catalog.ts`、`src/kernel/runs/{handlers,scheduler}.ts` |

- **对用户可见的变化（Telegram）**：
  - 会话在 Telegram 上的提问从“带编号的文本”变成按钮卡，回答或失效后卡片跟着改；回编号作答的旧办法仍然有效。
  - 带 `handler` 的宿主提问（评审计划、确认推送这一类）、问别人的、带表单的不画按钮卡，照旧退成文本。
  - 通知的新状态改原来那条消息，不再另发一条；超过一条消息长度的通知按分片改、补发、删掉多余的。
- **和设计不同的地方**：
  - 同一进程里两个 App 登记同名的渠道 id 时不隔离（底层两张按渠道 id 全局登记的表没动），注册表的注释里写明了；生产上一个进程只有一个 App。
  - 契约比草案多四个可选项：`emptyAnswer`、`onTurnError`、`onSendError`、`allowEmptyText`，是把插件渠道和 OneBot 搬过来时为保住旧行为补的，不声明的实例行为不变。
- **现在的基线**（之后每一批以它为准，只减不增）：渠道之外直接引入飞书实现的文件 64 个，直接查飞书表的 83 个，读飞书配置的 43 个；本人身份的写命令字面量 2 处，都在飞书目录里。
- **没验的**：Telegram 没连过真实的机器人；它把消息引用记在通知和提问的 `context` 里，用的 `json_set` 没在 PostgreSQL 上跑过。
- **还没做**：第二波（飞书模块清单和工具、渠道事件、飞书实例、内核和环节用的扩展点、提问的投递地址和渲染表……）要搬的文件和主体那一期没合进来的改动重叠，等它合进 main 再开。

## 3. 第 6 期：context 契约

| 交办 | 内容 | 落点 |
| --- | --- | --- |
| C0 及增量 | 种类和消费者的声明类型、登记表；注入按槽声明、按（ID，槽）绑定、全部加载完统一校验 | `src/kernel/modules/{context-types,context-registry}.ts` |
| G0 | 二十个分支的 system 和每轮 message 按字节对照的基准 | `test/kernel/agent/context-prompt-equivalence.test.ts` 和同目录的回执 |
| F0、S0、H0 | 18 个种类的声明 | 各目录的 `context.ts`（流程的在 `src/loops/flows/context/declarations.ts`） |
| L0 | 15 个环节和 9 个 context 目录的消费者读写矩阵 | 各目录的 `consumers.ts`（流程和设计模块的在子目录里） |
| D0 | 角色说明小节的条件注释和注入的条件用同一套解析和判定 | `src/kernel/modules/context-conditions.ts` |
| E0 | 见第 2 节 | |

- **18 个种类**：材料、聊天、页面、口径、人物、记忆、指标、检索；事项、工作线、工作近况、待决、流程、需求；技能、Agent 档案、案例、仓库经验。材料、检索、待决不可关。
- **和设计不同的地方**：
  - 两个目录到了 25 个文件的上限，声明文件放进了子目录（流程、设计模块），装载那一件要按这两个例外路径找。
  - 已提交的声明还是第一版的“一条声明一个槽”，新形状和它暂时并存；声明迁移做完后删掉旧形状。
- **全开状态下没有行为变化**：声明和登记表现在没有读取方，提示词仍由原来的入口拼，字节对照没有变过。
- **在做**：声明迁到新形状并定下每个槽的输入名；读写的静态扫描和守卫。
- **还没做**：记忆、技能与档案目录、工作近况与人物与焦点三组的注入实现（要动主体那一期在改的 `lessons.ts`、`specs.ts`、`turn-focus.ts`，等它合进 main）；装载和校验；运行入口切到声明；之后才是按目录做成可关的模块、网页、预设和验收。

## 4. 合并时固定跑的检查

每件合进 main 前在合并用的检出里跑：类型检查；`test/structure/`、`test/esm.test.ts` 和这一件点名的测试；带 SQL 的再加 `test/kernel/db/dialect/sql-inventory.test.ts`；两个结构基线重新生成。全量测试、构建和 PostgreSQL 上的用例没有在本机跑（PostgreSQL 的由交办在它的环境里跑）。

主线的流水线从主体那一期的一个提交起有五条用例失败（借用登录、单次交办的归属、规则转发、表格行事件），这三期合并前后失败的是同样这几条。
