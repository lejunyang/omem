# omem

**住在飞书里、凡事有出处的个人与团队助理**：把散落在各处的聊天消息、云文档、会议妙记和代码仓库收进同一个本地知识库。它不自带也不绑定大模型，直接调度你已安装的 Claude Code、Codex、Gemini CLI、豆包等 25+ 种 Agent——每句回答都能点回原文行，记住约定并在被纠正时保留版本链，围绕工作线持续把事项推进到收尾，交办编码则由六个维度的独立评审交叉把关。

**文档站**：<https://lejunyang.github.io/omem/>（完整功能介绍、安装与日常指南，源码位于 [site/](site/)）

![工作页：本月推进的工作线、截至今天的现状、关键变化点线与下一步](site/public/screens/work-overview.png)

## 重点功能与差异化特色

| 特色能力 | 它解决什么问题、怎么做到 | 详细文档 |
| --- | --- | --- |
| **1. 文档、群聊、代码同一上下文，行级精确溯源** | 真实工作里的口径往往分散在最初的需求文档、群里后来的改口和实际代码分支里。omem 把它们统一存为只读**材料**，按**空间**隔离项目；代码按 AST 符号切分并建调用图。每次回答、每页 Wiki、每条记忆都贴着 `src:<id>#L起-L止` 行号引用，点击直接在侧栏高亮原话或代码行；发到飞书的内部引用自动生成免登录、只暴露被引用几行的**只读分享快照**。 | [材料与空间](site/features/sources.md) · [问答](site/features/ask.md) |
| **2. 工作线与事项流程闭环推进** | 不只是被动问答。几周推进的大事建成**工作线**，一屏看清“截至今天”的现状、最近关键变化点线（改期、决定、风险、结果，各带出处）和建议的下一步；**“需求到交付”**四栏把需求点、研究发现、技术方案与编码交办/PR 联动对齐。事项可按**流程阶段**推进——你在群里拍了板或推了代码，助手核实依据后自动过关；每天早上一张**“今天”**卡片集中处理待办与提议，上线观察期满自动写小结收尾。 | [工作线](site/features/work-lines.md) · [事项与流程](site/features/items.md) |
| **3. 飞书双身份原生协同** | 用**你本人的身份**（`lark-cli`）默认只读采集群聊、私聊、云文档（含内嵌图片、画板、表格本地化）、知识库目录树、日程与妙记；用**机器人的身份**展示原生思考气泡，发提问、表单、图表、方案确认与评审卡片。内置**“有人找你”**（先免费过滤、小模型分诊、主助手查清背景并附回复草稿）、**按问题盯群（关注）**、**会议旁听与实时查库**，以及未登记同事 `@` 时的**访客把关模式**。 | [飞书概览](site/features/lark.md) · [群里的协作](site/features/lark-groups.md) · [会议](site/features/lark-meetings.md) |
| **4. 云端交办编码，六维独立评审** | 把编码交给常驻机器上的独立 Git worktree 工作区池（保留 `node_modules` 免重复装依赖）：先查影响面与可复用实现、大改动先确认结构化**技术方案**，再拆成**修改项（`T1`、`T2`…）**逐项提交并收集截图/报告产物。写完由**功能、精简、业务、架构、历史、规范**六个角色（默认尽量换别家模型）独立审查，谁提的问题谁验收，改坏自动回退。评审自动把需求拆成**变更点**高亮跳转代码；浏览器一键打开**网页版 VS Code** 或按原端口号转发本地预览。 | [云端编码](site/features/coding.md) · [交办与评审](site/features/review.md) · [VS Code 与预览](site/features/ide.md) |
| **5. 活的 Git Wiki 与版本化自检记忆** | **Wiki** 按用户问题先规划目录再跨代码与文档写作，整个知识库是 Git 仓库；写完必须过 `wiki-checker` 逐条核对才发布，材料变了自动巡检更新，你指出一处错误会顺手排查近 90 天同类页面。**记忆**按三层目录归档，被纠正时用 `supersede` 保留版本演变链（过去和现在都能答）；写入前过确定性规则拦截、写入后每小时由独立模型盲评复核，夜里通过**“做梦”**和 **A/B 回放盲评（`replay-judge`）**自动淘洗记忆、提炼技能（保存即生效、可撤回）。 | [Wiki](site/features/wiki.md) · [记忆](site/features/memory.md) · [学习与进步](site/features/learning.md) |
| **6. 开放 Agent 调度、一句话规则与插件生态** | 宿主不绑模型，内置约 **30 个专职角色**，支持按任务类别设 AI 规则、实时监控多账号套餐额度自动避让、绑定 TUN/代理网络出口、配置命令/HTTP 操作审批与 Linux `bubblewrap` 沙箱。用一句话写**规则**（配合只读预查脚本与 90 秒快模型快速通道）；用浏览器扩展或远程桌面**做一遍操作就能录成技能**；支持零代码**插件**、一键分享**场景包**（内置[英语练习](site/features/english.md)与 500+ 平台连接器），以及多设备配对组网与团队多人隔离协作。 | [Agent 与技能](site/features/agents.md) · [规则](site/features/rules.md) · [插件](site/features/plugins.md) · [多设备与多人](site/features/devices.md) |

![交办概览：结论、各评审维度的结果与所用模型、修改项进度及待处理问题](site/public/screens/review-overview.png)

![Wiki：一页同时引用需求文档、技术方案、讨论群与代码，点击引用在右侧高亮原文行](site/public/screens/wiki-citations.png)

## 基本原理

omem 的核心设计原则是：**宿主只做数据、索引、调度和权限边界；理解、调查和写作交给你已安装的强 Agent。**

```mermaid
flowchart LR
  subgraph 输入与只读采集
    A[文件 / 目录 / Git 代码仓库] --> S
    B[网页 / 飞书文档与知识库 / 500+ 平台] --> S
    C[飞书群聊与私聊 / 会议转写与妙记] --> S
    D[日常对话与截图附件] --> S
  end
  S[(材料 + 混合索引<br/>FTS5 / 向量 / AST 符号)] --> T{{omem 工具层<br/>MCP / CLI 权限校验}}
  M[(记忆<br/>三层目录 · 版本链 · 双层质检)] --> T
  I[(工作线与事项<br/>流程关卡 · 幂等变化台账)] --> T
  W[(Wiki 知识库<br/>Markdown + Git + 发布核对)] --> T
  T <--> AG[25+ 外部 Agent<br/>Codex / Claude Code / Gemini / 豆包 …]
  AG --> O[带行号出处的回答 · Wiki 页面 · 记忆 · 事项推进 · 代码改动与评审]
```

1. **统一材料与空间隔离**：文档、代码、聊天、网页、日程、妙记全部作为只读**材料（Sources）**入库，文档与代码只保留最新版（代码默认按远端基线分支建索引，分支与交办工作区按需建叠加索引），聊天按追加保存。不同领域通过**空间（Spaces）**隔离，业务空间可挂载多个代码仓库，关联的**相关空间**在检索时自动联查。
2. **三路混合检索 + 交叉编码器重排**：检索同时融合 **SQLite FTS5 全文**（中文双字分词 + 代码驼峰/下划线标识符拆分）、**向量语义**（本地 `bge` `int8` 量化矩阵或云端/插件向量接口）与**代码符号精确匹配**，经 RRF 融合后可选由本地 `bge-reranker-v2-m3`（或云端重排）对前 20 条候选对读打分（在 T2Retrieval 中文集上将 `nDCG@10` 从 `86.6` 提升至 `91.6`）。材料支持四档**关注程度**与**行级段落标注**（过时/有误/关键），标注经独立模型复核后按重叠比例动态调整检索权重。
3. **派生知识全部指回材料，幂等台账防重复**：
   - **Wiki** 存在 `library/` Git 仓库中，所有事实均以 `[文字](src:<材料id>#L起-L止)` 锚定材料行；材料变更稳定 30 分钟后自动触发 `wiki-linter` 巡检更新。
   - **记忆** 存储在 SQLite 中，带有 `valid_from / valid_to / superseded_by` 版本链；开启向量与重排后，每轮对话和任务启动前自动挂载最相关的最多 5 条记忆及角色专属经验。
   - **工作线与事项** 通过底层的**幂等变化台账（`item_changes`）**汇总来自采集、规则、有人找你、群关注和会议的多路信号——同一变化只记一次，回复责任按“当场 `@` → 规则 → 关注 → 有人找你”有序礼让，后台多路运行通过**态势感知（Awareness）**互知进展，你一旦亲自插手发言，后台运行在发出前会自动复核或静默让开。
4. **工具层硬权限隔离**：omem 通过 ACP（Agent Client Protocol）或命令行启动 Agent，将约 100 个工具按分组封装为 MCP 服务（常驻仅暴露约 20 个核心工具，其余经 `omem_help` / `omem_call` 按需展开，不挤占上下文）。**模型没有直接写数据库的权限**——每次读写都由工具层严格校验当前用户、可访问空间与角色权限，并完整记录在运行（`Run`）与安全审计日志中。

> 架构演进与设计细节见 [docs/v2/architecture.md](docs/v2/architecture.md)，检索与记忆评测见 [docs/v2/evaluation.md](docs/v2/evaluation.md)，实现状态与验收见 [docs/v2/status.md](docs/v2/status.md) 与 [docs/v2/acceptance.md](docs/v2/acceptance.md)。

## 快速开始

需要 **Node.js 22.18+**（推荐 24），以及至少一个已安装并登录的 ACP / CLI Agent（如 Codex、Claude Code、Gemini CLI、Antigravity、Copilot、Qwen、OpenCode、Cursor、豆包 CLI 等，详见 [安装指南](site/guide/getting-started.md)），或者在网页中配置 OpenAI / Anthropic / 火山方舟等 API Key。

```bash
# 方式 1：从 npm 安装发布版（推荐）
npm install -g @omem-ai/app

# 方式 2：从源码运行（pnpm workspace 或 osdk）
pnpm install && pnpm run build
npm install -g .                  # 可选：链接全局 omem 命令
# 若使用 osdk 管理工具链与本地模型：osdk install && osdk deps --frozen && osdk run dev

# 方式 3：仅连接远程 omem 服务的轻量客户端（单文件、零依赖）
npm install -g @omem-ai/cli
```

首次使用运行交互式设置向导，随后启动后台常驻服务：

```bash
omem setup                        # 交互式配置 Agent、可选向量/重排模型、文档解析、飞书渠道与定时任务
omem service start                # 后台常驻运行（自带独立 PM2，崩溃自动重启）；前台调试用 omem serve
omem service enable               # 设置开机自启
```

浏览器打开 `http://127.0.0.1:4317` 后：
1. 在 **设置 → 后端与模型** 确认 Agent 已就绪（也可添加 API Key 或配置 AI 组与选型规则）。
2. 在问答里说“创建一个项目空间”或“关联这个本地仓库 / Git 链接”（或在 **设置 → 空间** 新建）。
3. 在 **Wiki** 页点“开始起草”，先定这个空间收哪几类内容再写；或在 **工作 / 问答** 页直接提问、交代待办、交办编码任务。
4. 按 <kbd>Ctrl K</kbd> 全局搜索或提问，按 <kbd>Ctrl J</kbd> 保存材料；运行 `omem mcp` 可将个人知识库作为 MCP 服务接入你终端里的 Claude Code 或 Codex。

完整的命令行清单请参考 [命令行文档](site/guide/cli.md)。

## 代码结构与开发

```bash
pnpm run dev                      # 开发模式：node --watch 运行 API (:4317)，Vite 运行网页 (:5173)
pnpm run check                    # 类型检查 + 测试 + 构建
pnpm --filter omem-docs run dev   # 启动 VitePress 文档站
```

```text
src/core/       应用、配置、数据库、用户和空间的公共入口
src/kernel/     Agent 运行、会话、调度、权限、数据库驱动和模块管理
src/context/    材料、检索、Wiki、记忆、事项、工作线、技能和档案
src/loops/      对话、关注、编码与评审、规则、跟进、研究和复盘
src/adapters/   消息渠道、模型后端、联网检索与远程浏览器
src/app/        启动组装、HTTP 路由、命令行、安装向导和工具登记
src/agents/     工具调用、权限检查和分组说明
src/**/roles/   各模块的角色说明，共同约定在 src/kernel/agent/roles/_common.md
skills/         omem 工具分组说明 (skills/omem/) 与首次启动播种的内置技能库 (skills/library/)
plugins/        内置插件（english 英语练习与口语陪练、connect 500+ 平台连接器及 Figma、GitHub、Google 三个平台包）
packages/       @omem-ai/cli 轻量远程命令行客户端、@omem-ai/plugin-sdk 插件开发 SDK
vscode/         VS Code 插件（omem-vscode，代码行内处理评审、按修改项与方案决定看 diff）
chrome/         Chrome 扩展（omem-chrome，在页面上选元素做 UI 走查、网页操作录制与演示、免 CDP 提示条的网络调试与 Mock）
web/src/        Vue 3 网页，各功能在 modules/，公共组件在 ui/
site/           VitePress 文档站
```
