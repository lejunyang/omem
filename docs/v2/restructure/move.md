# 第 2 期怎么搬一个模块

每一批只改位置和引用。源码放进 `src/<层>/<模块>/`，网页放进 `web/src/modules/<模块>/`，测试放进 `test/<层>/<模块>/`。一批一个提交，方便在途分支按同一份清单重跑。

## 已搬的范围

[搬迁清单](../../../scripts/restructure/batches.ts) 汇总了 29 个批次。后端、测试、网页、扩展和文档的长清单分在同目录的 `source-files.ts`、`test-files.ts`、`web-files.ts`、`chrome-batches.ts` 和 `design-docs.ts`。

| 批次 | 新位置 | 包含 |
| --- | --- | --- |
| `roles` | `src/<层>/<模块>/roles/` | 59 个内置角色和内核的 `_common.md`，常驻角色顺序由 `src/kernel/agent/role-catalog.ts` 指定 |
| `http-server` | `src/app/http/server.ts` | 服务入口。各组路由由入口按原顺序加载，调用方按新路径引入 |
| `memory` | `src/context/memory/` | 记忆、存量整理和做梦时的记忆合并 |
| `skills` | `src/context/skills/` | Agent 技能目录、个人技能、规则包、分享和晋升 |
| `profiles` | `src/context/profiles/` | Agent 档案及后台任务 |
| `studies` | `src/loops/studies/` | 研究、试验、研究简报和共用测试夹具 |
| `designs` | `src/loops/designs/` | 技术方案，原 `server/design-http.ts` 一起移到这里的 `http.ts` |
| `learn` | `src/loops/learn/` | 学习卡片和目标 |
| `insights` | `src/loops/insights/` | 运行统计、检索分析和报表类型 |
| `mocks` | `src/loops/mocks/` | Mock 集、站点、工具和模块清单 |
| `uidesign` | `src/loops/uidesign/` | 界面设计、Figma 画布、原型、设计检查和 19 个测试文件。`plugin/` 含插件清单、3 份档案和 5 个技能 |
| `flows` | `src/loops/flows/` | 流程、阶段通知、跟进、插件和 20 个测试文件及共用夹具 |
| `pair` | `src/loops/chat/pair/` | Pair 帮查、检查、盯进展和双答，共 13 个源码文件和 12 个测试文件 |
| `uidesign-web` | `web/src/modules/uidesign/` | 4 个页面、12 个组件、前端库和网页测试 |
| `flows-web` | `web/src/modules/flows/` | 2 个页面、8 个组件、3 个前端库文件和阶段钩子测试 |
| `pair-web` | `web/src/modules/chat/` | 7 个 Pair 组件、配对设置库和网页测试 |
| `test-suites` | `test/<层>/<模块>/` | 按场景拆开的编码、凭据、评测、提及和会议测试 |
| `chrome` | `chrome/src/` | 后台、注入脚本、侧栏和共享代码按功能归组 |
| `web-files` | `web/src/modules/`、`web/src/ui/` | 其余模块页面、组件、样式和前端库，通用控件进入 ui |
| `knowledge` | `src/context/` | 材料、检索、Wiki、事项、工作线与指标 |
| `loop-sources` | `src/loops/` | 对话、编码、规则、跟进、提及与复盘 |
| `agent-runtime` | `src/kernel/agent/` 等 | 账号、协议、会话、命令审批、沙箱和 Agent 运行 |
| `foundation` | `src/kernel/` | 身份、调度、设备、存储、插件宿主和公共服务 |
| `platforms` | `src/adapters/` | 消息平台、远程浏览器、IDE 和联网检索 |
| `cli-support` | `src/app/` | 子命令、轻量客户端共用代码、旧库导入与外部钩子 |
| `channel-clients` | 飞书适配层和各调用模块 | 登录、机器人上下文、关注、通知、提及和引用 |
| `db-driver` | `src/kernel/db/` | SQL 方言、PostgreSQL 驱动、文件引用索引和 Worker |
| `test-files` | `test/<层>/<模块>/` | 702 份测试相关文件及一份挂载快照 |
| `design-docs` | `docs/v2/<层>/` | 71 份设计和验证文档，数据库和编码各有子目录 |

搬迁脚本改路径，无法把在途分支新添的路由、命令或任务自动分到拆出的函数。合并时，在新目录按路由地址、命令名称或运行类型查找对应实现，核对调用者和权限。

这些批次只调整已有文件。模块能否关闭仍以 `src/app/module-list.ts` 为准。工具上下文独立移到 `src/kernel/tools/context.ts`，浏览器和回放在各自的实现处补充可选字段。原先从 `src/agents/tools.ts` 取类型的代码仍可用。

## 在途分支怎么对齐

在仓库根目录操作。先提交手上的改动，确保要搬的文件和调用方已纳入 Git。分支上还没引入脚本时，先从搬迁分支取完整的 `scripts/restructure/` 目录，清单与脚本要用同一版本。

```sh
node scripts/restructure/move-module.ts --all --dry
node scripts/restructure/move-module.ts --all
node scripts/restructure/move-module.ts --all --check
```

- **只对齐一批**时，把 `--all` 换成批次名。脚本用 `git mv` 移动已跟踪文件，目标已有文件时会先报错。调用方的修改保留在工作区，检查 `git diff HEAD` 时能同时看到移动和改写。
- **复查**时，`--check` 不写文件。还有待移动的文件或待更新的路径时，它返回非零退出码。已经搬过的模块重新运行也会检查新加的调用方。
- **相对路径**包括字面量导入、测试里的模块模拟和相对 `import.meta.url` 的资源。模板 URL 只改首个插值前的完整目录。用 `node:path` 具名导出的 `join` 或 `resolve` 拼路径时，脚本能改 `import.meta.dirname` 后紧跟的字符串。
- **手动核对**运行时算出的路径和随模块一起移动的资源目录。按路径取数的清单见 `move-module.ts` 的 `inventories`。拆分文件或增删导入行后，对照原函数和表达式检查 `scripts/owner-inventory.ts` 里的复核行列。
- **网页**按模块分到 `views/`、`components/` 和 `lib/`。脚本会改 Vue 脚本块、`<style src>`、网页测试的 `/// <reference path="...">` 与分段拼接的导入。模板里拼出的地址和 CSS 里的 `url()` 需要另查。
- **文档**随 `design-docs` 搬迁时会更新相对链接，保留锚点和外部地址。正文里写出的路径、命令行参数与测试筛选器也要核对。

## 大目录怎么分

同一批里，单文件规则优先于目录规则。在途分支新增的文件仍跟着原目录走。重跑后检查下面几个入口。

| 目标 | 怎么拆 | 重点检查 |
| --- | --- | --- |
| `loops/uidesign` | HTTP 入口、探针、原型分别进 `http/`、`probe/`、`protos/`。原来的 `http.ts` 和 `protos.ts` 分别改为 `http/spec.ts` 和 `protos/index.ts`，顶层剩 25 个文件 | 模块开关、原型转正。用源码和构建产物分别确认技能文件的位置 |
| `loops/flows` | 跟进、插件、阶段通知分别进 `follow/`、`plugins/`、`stages/`。原来的 `follow.ts` 改为 `follow/index.ts`，顶层剩 24 个文件 | 流程、研究、PostgreSQL 索引和 SQL 来源。`engine.ts`、`follow/index.ts` 都在 800 行以内 |
| `loops/chat/pair` | 只搬 `src/agents/` 下的 `pair-*` 和直接对应的测试 | 会话测试仍在 `test/threads.test.ts`，统计测试在 `test/loops/insights/`，网页配对测试在 `test/loops/chat/pair/web-pairing.test.ts` |

## 把工具移出总表

常驻工具由 `src/app/agent-tools.ts` 按原顺序登记。它先加载 `module-code.ts`，等各模块的参数定义初始化完，再调用 `registerBuiltInTools()`。`src/agents/tools.ts` 负责调用、权限检查和兼容导出。

常驻角色的名称和目录在 `src/kernel/agent/role-catalog.ts`，按角色名定位模块下的 `roles/`。共用说明在 `src/kernel/agent/roles/_common.md`。构建后检查 `dist/src/` 下同一路径的文件。

已有工具要保持登记顺序时，给 `move-tools.ts` 传 `--register`。每段连续的工具对应一个函数名。脚本把定义搬到目标文件，在原处调用登记函数。先加 `--dry` 检查匹配范围。

例如，三个学习工具之间还登记了图片和二维码工具，需要分两段登记。共用的来源参数先移到 `src/kernel/tools/refs.ts`，让两边都能引入。下面的命令用于仍在旧位置登记的分支。

```sh
node scripts/restructure/move-tools.ts --from src/agents/tools.ts --to src/loops/learn/tools/index.ts --match "^(create_card|set_learning_goal|learning_progress)$" --with learningGoal --register registerLearningTools,registerLearningProgress --dry
```

学习和进化提议沿用常驻登记。需要跟随模块开关的工具用 `--module <模块名>`，并核对清单和启停测试。

## 新增一批

1. 按 `scripts/structure-layers.ts` 核对归属，把移动规则加到 `batches.ts`。目录的两端都带尾斜杠。若目标目录会超过 25 个文件，先按职责分子目录。改注册方式和业务逻辑另提提交。
2. 先用批次名预览，再执行。查 `git diff HEAD`，确认测试夹具、原生 Node 入口、网页类型引用和 SQL 清单都已指向新位置。整目录搬完后，删掉对应的旧分层规则。
3. 运行 `node scripts/structure-layers.ts` 和 `node scripts/structure-inventory.ts`。核实下降项，再用对应脚本的 `--update-baseline` 下调。对照 SQL 计数，若行号或顺序变化，用 `node scripts/sql-pg-schema.ts` 重建并核对来源。
4. 跑模块测试、`test/structure/`、`test/esm.test.ts` 和 `pnpm run check`。检查暂存区后提交。同步现行文档里的路径，保留历史盘点当时的文件名和行号。
