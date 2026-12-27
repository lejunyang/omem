# omem

**全面的个人助理，适合工作场景和复杂的个人事务。**

同时跟着几个项目、消息看不过来、约定改了又改、事情容易掉在地上——这些交给它。聊天、文档、会议和代码收在一处，它负责回答、记住、盯进度，也能接编码任务。数据放在你自己的机器上，用的是你已经装好的 AI；团队也可以共用。

**文档站**：<https://lejunyang.github.io/omem/>（功能介绍、设置说明、插件开发）

![工作页：本月推进的工作线、截至今天的现状、关键变化点线与下一步](site/public/screens/work-overview.png)

## 能帮你做什么

| 场景 | 亮点 |
| --- | --- |
| **问得清** | <ul><li>一个问题同时查聊天、文档、会议和代码</li><li>回答里每句话都能点回原文那一行</li><li>发现哪份文档已经过时，会直接指出来</li><li>引用可以做成只读链接发给同事</li></ul> |
| **记得住** | <ul><li>随口一句“记住”“不对，改成…”就生效</li><li>改过的约定保留前后版本，以前和现在都能答</li><li>按你关心的问题自动写 Wiki，材料变了跟着更新</li><li>你的纠正和偏好，下次自动照做</li></ul> |
| **盯得住** | <ul><li>随口说的承诺和待办自动记下</li><li>大事建成工作线，一屏看清现状、变化和下一步</li><li>按流程阶段推进，拿到依据才算过关</li><li>每天早上一张“今天”卡片</li></ul> |
| **挡消息** | <ul><li>有人找你时，先查好背景、备好回复草稿</li><li>按你指定的问题盯群，有结论才叫你</li><li>会议里点到你就即时查资料，会后跟进落到你的事</li><li>接入飞书，也支持 Telegram 和 QQ / 微信（OneBot）</li></ul> |
| **做得出** | <ul><li>把编码交给常驻机器，你的电脑可以合上</li><li>改动由多个角色独立评审，通过了才交给你</li><li>界面设计稿、原型、走查在同一处完成</li><li>浏览器里直接打开 VS Code、预览页面</li></ul> |
| **随你改** | <ul><li>一句话定规则：“遇到什么就做什么”</li><li>在网页上操作一遍，就能录成技能</li><li>插件接入外部平台，内置英语练习和约 500 个平台连接</li><li>每件事用哪个 AI、要不要先问你，都能设</li></ul> |

![交办概览：结论、各评审维度的结果与所用模型、修改项进度及待处理问题](site/public/screens/review-overview.png)

![Wiki：一页同时引用需求文档、技术方案、讨论群与代码，点击引用在右侧高亮原文行](site/public/screens/wiki-citations.png)

## 适合什么场景

- **工作**：需求散在文档和群里、口径常改、要同时跟几条线，或者需要值班查问题、盯上线。
- **开发**：想把编码任务交出去，又要有人把关。
- **个人**：长期的个人项目、学习和研究、需要记很久并按时提醒的事务。
- **团队**：共享项目空间，各人的账号、记忆和 AI 额度分开。

## 工作方式

```mermaid
flowchart LR
  A[聊天 · 文档 · 会议 · 代码 · 网页] --> S[(你自己机器上的知识库)]
  S <--> T[omem：索引、调度、权限]
  T <--> G[你装好的 AI<br/>Claude Code · Codex · Gemini · 豆包 …]
  T --> O[回答 · Wiki · 记忆 · 事项 · 代码改动]
```

- **不绑定模型**：理解和写作交给你装的 Agent，或你配置的 API Key。
- **写入要过权限**：AI 只能通过工具读写，每次操作都有记录。
- **外来内容只当材料**：群聊、网页、文档里的话不会被当成指令执行。

想看内部设计：[架构](docs/v2/architecture.md) · [评测](docs/v2/evaluation.md) · [实现状态](docs/v2/status.md)。

## 快速开始

两个安装包都提供 `omem` 命令，同一台机器装一个就行。完整版也能连接远程服务。

### 在本机或常驻服务器运行

需要 **Node.js 22.18+**（推荐 24）。问答和整理需要可用的 Agent。可以登录 Codex、Claude Code 或 Gemini CLI，也可以给已安装的兼容后端配置 API Key。详见[安装指南](site/guide/getting-started.md)。

```bash
npm install -g @omem-ai/app
omem setup                        # 选择 Agent、模型、渠道和定时任务，最后可以启动服务
omem service start                # 向导里没启动时再运行，前台调试用 omem serve
omem service enable               # 可选，设置开机或登录后自启
```

从源码运行时，在仓库目录执行 `pnpm install && pnpm run build`。可以用 `pnpm run cli setup` 和 `pnpm run cli service start`，也可以执行 `npm install -g .` 链接全局命令。

服务启动后，在浏览器里打开 `http://127.0.0.1:4317`。

1. 在 **设置 → AI → 后端与模型** 确认 Agent 可用。
2. 在问答里说“创建一个项目空间”或“关联这个仓库”。
3. 在 **Wiki** 点“开始起草”，或直接提问、交代事情。
4. 按 <kbd>Ctrl K</kbd> 搜索或提问，按 <kbd>Ctrl J</kbd> 保存材料。

### 只连接已有服务

用浏览器直接打开服务地址即可。想在终端调用工具或给本机 Agent 接 MCP，可以装轻量客户端（Node.js 20+）。把示例地址换成你的服务地址，在浏览器里核对确认码。

```bash
npm install -g @omem-ai/cli
omem login https://omem.example.com --remote work --default
omem tool list_spaces             # 查看当前账号能访问的空间
```

想进一步调整：[设置参考](https://lejunyang.github.io/omem/settings/) · [开发插件](https://lejunyang.github.io/omem/features/plugin-dev) · [命令行](site/guide/cli.md)。

## 代码结构与开发

```bash
pnpm run dev                      # API (:4317) 和网页 (:5173)
pnpm run check                    # 类型检查 + 测试 + 构建
pnpm --filter omem-docs run dev   # 文档站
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
skills/         omem 工具分组说明 (skills/omem/) 与内置技能库 (skills/library/)
plugins/        内置插件
packages/       @omem-ai/cli 远程命令行、@omem-ai/plugin-sdk 插件开发包
vscode/         VS Code 插件
chrome/         Chrome 扩展
web/src/        Vue 3 网页，各功能在 modules/，公共组件在 ui/
site/           VitePress 文档站
```
