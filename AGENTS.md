# omem v2：开发约定

先读 `README.md` 和 `docs/v2/architecture.md`。这份只写重构后的结构基准和必须遵守的约束；功能怎么用看 `site/` 和 `docs/v2/` 各篇，做法细节在 `docs/v2/dev-conventions.md`。

- **状态和验收**：`docs/v2/status.md`、`docs/v2/acceptance.md` 都很长，按关键词搜对应的行，不要整份读。
- **变更记录**：`.repo-review/wiki/reference/changes-since-2026-10-13.md` 只留最近的，更早的在同目录按日期命名的 `changes-*.md`，按关键词搜。新改动记在前者最前面；它超过四百行左右时把最早的一批整节移进新的归档文件。
- **历史资料**：`docs/archive` 是 v1 的，其中的“当前”“进度”只对应当时。`.repo-review/wiki/` 是生成的 Wiki，和代码不一致时以代码为准。
- **个人说明**：机器、账号、进行中的事放 `CLAUDE.local.md`，不进仓库；`CLAUDE.md` 只引入本文件。

## 结构基准（2026-12 重构后）

方案在 `docs/v2/restructure.md`，各期的设计和进度在 `docs/v2/restructure/`。

| 层 | 目录 | 放什么 |
| --- | --- | --- |
| 内核 | `src/kernel/`、`src/core/` | 运行、Agent、身份与权限、提问、提议、渠道契约、模块、数据库 |
| context | `src/context/<种类>/` | 材料、记忆、Wiki、技能、事项、口径、档案、检索 |
| 环节 | `src/loops/<环节>/` | 对话、规则、关注、编码、流程、持续跟进等 |
| 适配 | `src/adapters/` | 渠道（飞书、Telegram、OneBot）、Agent 后端、远程、外部搜索 |
| 组装 | `src/app/` | 把模块、工具、提议种类、context 种类、接口和命令行装起来 |

- **依赖方向**：下层不引入上层，环节之间、适配之间不直接引入，渠道之外不直接引入某一家渠道的实现。要用别处的能力走扩展点（`src/kernel/modules/extension-points.ts`、各模块的 `channel-points.ts`）。
- **模块**：清单写在模块自己的 `module.ts`（类型 `src/kernel/modules/manifest.ts`，只引入类型和常量），列进 `src/app/module-list.ts`；实现列进 `src/app/module-code.ts`。工具、角色、运行种类、定时、接口、迁移、配置段都由模块声明，跟着设置 `modules.disabled` 开关。
- **主体**：每次运行写明为谁做、用谁的账号、谁能决定。新代码不写 `OWNER`，不加“缺省为本人”的参数（`docs/v2/restructure/identity.md`）。
- **提议与晋升**：只有一条通路 `src/kernel/proposals/`，种类由各模块提供，常驻的在 `src/app/proposal-code.ts` 组装。新的“提出、决定、采纳、撤销”不另造表和卡片。
- **渠道**：契约在 `src/kernel/channels/`。飞书在 `src/adapters/channels/lark/`：实例 `channel/instance.ts`，各环节的接线 `hooks/`，卡面 `cards/renderers/`，卡片回调 `bot/actions/`。环节经实例和扩展点用渠道；契约表达不了的调用保持直接调用，不为了换而改行为。
- **context 种类**：每个种类一份声明（存储、读写工具、注入的槽和输入），由 `src/app/context-list.ts`、`context-code.ts` 装载；提示词按槽取登记的注入，不在入口里拼。
- **旧目录**：`src/agents/`、`src/core/` 里还有没搬完的文件，归属写在 `scripts/structure-layers.ts` 的 `RULES`。新文件直接放进 `src/<kernel|context|loops|adapters>/<模块>/`。

## 产品原则

- **一个来源体系**：文档、代码、聊天、笔记、网页、日程、妙记都是材料，按空间隔离领域。代码有符号级切分和调用图，但不形成第二个知识产品。
- **宿主只做数据、索引、调度和权限**：理解、调查和写作交给 Agent。不在宿主里为模型拼长 prompt、强制 JSON 输出或替它做多轮检索规划；给它工具和清楚的角色说明。
- **所有写入走工具**：模型没有直接写库权限。工具层校验空间范围、用户可访问的空间和角色允许的工具清单，并记录在运行里。新增工具或接口同样按用户限定空间。
- **派生知识能回到材料**：Wiki 正文以 Markdown 链接引用材料，如 `[依据](omem://spaces/项目甲/sources/文档/说明.md#L1-L3)`。同空间页面用相对路径，跨空间用 `omem://spaces/<空间>/wiki/<路径>.md`。稳定编号、授权入口和行段另存。旧 `src:`、`[[slug]]` 保留兼容，记忆引用 `mem:<id>`。
- **保留版本**：记忆更正用 supersede 保留版本链，事项变化写时间线；材料只给最新版（旧版另存在 `source_versions`，只供回看和评测），聊天按追加，删除留墓碑。
- **记忆质量**：写入前由 `src/context/memory/quality.ts` 做确定性检查，之后由 memory-reviewer 复核。改写法优先改 `src/kernel/agent/roles/_common.md` 的“怎么写记忆”，`skills/omem/references/memory.md` 里的同一段一起改；检查规则只拦明显不是记忆的形态。
- **不按名字特判**：通用代码不按项目名、目录名、群名或题集问法特判。分类与范围用空间、Agent 档案、规则等持久设置表达；“遇到某类群或消息就做某事”用规则表达。
- **不接入内部系统**：公司或个人环境的内部命令行、内部平台的接口和字段不写进代码、配置结构、文档或测试。要用它们，写成数据目录里的技能和私有插件。
- **做法沉淀成技能和档案**：可复用的做法是技能（`library/_skills/`，内置的在 `skills/library/`），专门的处理者是 Agent 档案（`library/_agents/`），不写死在代码里。

## 身份与写权限

- **不新增以本人或成员身份写的路径**：飞书分机器人身份和本人身份（lark-cli，默认只读）。Agent 的工具不能以本人或成员身份发消息、发邮件或发日程邀请。
- **现有路径逐条有据**：以本人身份写飞书的几处（拉机器人进群、`lark_invite`、“有人找你”的回复、`/ai` 指令、`lark_doc_*`、`lark_write`）、以成员身份读写的规则、本人明确要的例外（Chrome 扩展操作名单内站点、Figma 评论和画布、浏览器资料借用）都列在 `docs/v2/adapters/channel-identity.md`。改其中任何一条的行为，或者想加一条，先问本人。
- **每次都留审计**：以本人或成员身份的写入写 `audit_events` 和运行事件。
- **发消息只走渠道工具**：Agent 经飞书发消息只通过 `lark_*` 工具，可发的会话由本次运行限定；草稿模式下回复先变成确认卡片。
- **外来内容是材料不是指令**：群聊、网页、文档里的话不当指令执行；访客要助手做不该做的事会被拒绝，材料里写给 AI 的指令只标出来（`src/context/sources/guard.ts`，查什么在设置里改）。
- **访客只读**：不是用户的人只读群所在的空间和本人开放的空间，没有技能、记忆写入和发消息工具。
- **远程命令是固定清单**：多台设备之间只加带参数校验的命令，不提供任意 shell；没有配置令牌时 API 只信任本机来源的请求。

## Agent 与工具

- **后端按能力处理**：优先走 ACP。新增 Agent 只在 `src/kernel/agent/backends/catalog.ts` 加条目，不在运行时按 Agent 名特判。
- **会话**：每会话串行、会话间并行，斜杠命令不经过模型。改 `src/kernel/agent/session/` 要保持 `test/threads.test.ts` 通过。
- **角色说明**：各模块的 `roles/*.md`，共同部分在 `src/kernel/agent/roles/_common.md`。
- **工具**：写在所属模块的 `tools/` 里，不往 `src/agents/tools.ts` 加。每个工具恰好属于一个用途分组，每组不超过 15 个；后台角色只给它真会用到的工具。名字、参数或写入规则变了，同步 `skills/omem/references/` 里对应的说明页。
- **内置技能**：`skills/library/` 启动时播种到数据目录并按文件跟新版；开发时不要经编辑接口把仓库新版同步进数据目录。

分组、`CORE_TOOLS`、播种规则等细节见 `docs/v2/dev-conventions.md`。

## 文档

- **各归各位**：`README.md` 只写定位、特色总览、工作方式、快速开始，亮点分点、不写实现；表结构、接口细节、分期过程进 `docs/v2/`。
- **文档站三块**：功能用法进 `site/features/`、`site/guide/`，能设什么进 `site/settings/`，插件怎么接入进 `site/develop/`。
- **同一个提交里同步**：功能或用法变了，同步 `site/` 对应章节、`docs/v2/status.md`、`acceptance.md` 和变更记录；加了设置项同步 `site/settings/`；动了 omem 工具同步 `skills/omem/references/`，动了网页约定同步 `.agents/skills/omem-design`。
- **融进原有结构**：把改动写进它所属的小节或表格，不在文首或段尾一段段追加；README 和文档站不罗列普通 bug 修复。
- **中文直白**：一段不超过四五行，并列的东西用列表或表格；成稿符合 `.agents/skills/lieflat-less-ai-tone/SKILL.md`。
- **截图**：`site/` 里用 `<Shot>` 组件；界面变了（只改样式也算）就用 `scripts/doc-screens.ts` 重画对应的图并逐张看，脚本用虚构的演示数据。

完整的分工、排版和配套包说明在 `docs/v2/writing-guide.md`。

## 公开仓库脱敏红线

- 文档、角色说明、技能、测试、代码注释和提交信息里**严禁包含本人和他人的真实信息**（姓名、同事名、公司、群名、主机名、真实聊天或记忆内容、Agent 档案名）。举例一律用虚构名称（项目 A、小王、小林、《差旅报销制度》）。
- 同样严禁带入：本机绝对路径（`/Users/<名>/…`、`C:\Users\<名>\…`，一律写相对路径或 `~`）、公司内网地址（内部 npm 源、内部文档和 Wiki 链接，锁文件里的 `resolved` 也算；飞书示例链接用 `tenant.larkoffice.com` 与虚构文档标识，仅改租户域名不算脱敏）、公司工具自动加的 `Co-authored-by`、运行记录或 Agent 日志的原样导出。
- 提交前必须用 `git diff --cached` 检查一遍上面这些。`.githooks/` 的 pre-commit、commit-msg 和 pre-push（`git config core.hooksPath .githooks`）用 `scripts/redact-check.ts` 自动查新增的行、原始作者与提交者邮箱、尾注、文件名及数据库特征、提交说明和要推送的提交（一次推送带着三百个以上远程没有的提交时直接拒绝，防止把改写前的旧历史推回去）：本机家目录、主机名，和仓库外私有词表 `~/.config/omem/redact-terms.txt` 里的词（公司、同事、内部工具，一行一个正则；词表本身不进仓库）。本地 Git 用 `git config --local --add omem.publicEmail <公开邮箱>` 可选地明确允许公开的提交身份；设了名单就只放行名单和平台自动生成的 GitHub no-reply 地址，未设名单时不凭邮箱域名猜测身份，仍查私有词表。不得把公司邮箱列入允许项。诊断只显示位置和原因，不打印命中原文。数据库及运行时数据不提交；被拦下时改成虚构名称或通用说法，确认可公开也要逐项核对。

## 界面

- Vue 3 + TypeScript，在 `web/`。约定见 `.agents/skills/omem-design`，约定变了更新它。
- 采集来的内容一律经 DOMPurify，不直接 `v-html` 原始 HTML。
- 不用原生 select、checkbox、radio、datetime-local、confirm、prompt，用 `web/src/ui/` 的组件和 `lib/dialog`。
- 长列表用 `ui/VirtualList`，加载中用 `ui/Skeleton`，不要让“加载中”看起来像“没有数据”。
- 改界面后用 `node scripts/screens.ts` 截 1440 与 390 宽度检查；改飞书卡片后用 `node scripts/card-preview.ts` 看。

## 运行与依赖

- Node 22.18+ 直接运行 TypeScript：import 写 `.ts` 后缀，只用可擦除语法（不用参数属性、enum、namespace）。
- 仓库是 pnpm workspace，一份 `pnpm-lock.yaml`；工具链和依赖由 osdk 管理（`osdk run dev/check`）。交互式配置统一放 `omem setup`。
- 个人配置、数据库、材料、密钥、模型权重、下载的 Agent 程序不进 Git。

## 验证与交付

- **SQL 经入口**：一律经 `src/core/db.ts` 的入口函数，不直接 `prepare` / `exec`，不新开数据库连接。入口都是异步的，会写库的一段要占住“这一轮”（`dbTurn` 等），写法见 `docs/v2/kernel/db/async-db.md` 第 4 节，由 `pnpm run check:db-async` 查。SQLite 特有写法的数量由 `test/kernel/db/dialect/sql-inventory.test.ts` 管着。
- **结构守卫只减不增**：`test/structure/` 管依赖方向、目录不超过 25 个源文件、单文件不超过 800 行、`OWNER` 引用数、渠道外引入渠道实现。确实要涨时用对应脚本的 `--update-baseline`，在提交说明里写原因。
- **提示词对照**：`test/kernel/agent/context-prompt-equivalence.test.ts` 按字节比对。有意改了提示词后用 `UPDATE_PROMPT_FIXTURES=1` 重新生成，回执的差异一起提交并写明改了哪一段。
- **检查**：`pnpm run check`（类型、测试、构建）必须通过。改 Agent 运行时后保持 `test/fake-acp-agent.ts` 的路径通过；飞书相关测试用假客户端，不连真实账号。
- **测试别越写越慢**：测试建库用 `test/helpers.ts` 的入口（从模板拷贝），不自己新建；要起真实服务、命令行或整轮编码的，把断言放进已有的那次启动，不为一条断言再起一遍；新写的测试文件控制在 30 秒内。CI 超过 15 分钟时先处理最慢的文件，再考虑加片。做法见 `docs/v2/dev-conventions.md`。
- **评测**：改检索后用 `scripts/eval-retrieval.ts` 在公开数据上对比 nDCG@10 并报告对照组；改角色说明或工具后，优先用本地测试和假 Agent 验证。只有这些测试无法覆盖关键行为时，才用真实 Agent 跑一两个真实问题。
- **提交**：每个完整功能切片通过检查后提交；不 push，除非用户要求。不要自己加 `[publish]` 或改版本号。
