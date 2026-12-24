# 安装与第一次使用

只要 **5 分钟**，你就可以在本机或常驻服务器上跑起 omem：装好一个 Agent、运行一次交互式向导 `omem setup`、打开网页或连上飞书即可开始。

## 1. 准备环境

你需要两样东西：
1. **Node.js 22.18 以上**（推荐 Node 24）。
2. **至少一个可用的 AI Agent**（或者一个 OpenAI / Anthropic / 火山方舟等兼容的 API Key）。

任何支持 [Agent Client Protocol (ACP)](https://agentclientprotocol.com) 的 Agent 装在 `PATH` 里都会被自动识别：

| Agent | 安装命令 | 配置 ID |
| --- | --- | --- |
| **Codex** | `npm i -g @agentclientprotocol/codex-acp` | `codex` |
| **Claude Code** | `npm i -g @agentclientprotocol/claude-agent-acp` | `claude` |
| **Gemini CLI** | `npm i -g @google/gemini-cli` | `gemini` |
| **Antigravity CLI** | 按[官方说明](https://antigravity.google/docs/getting-started?tab=cli)安装 `agy`，再 `agy acp --login` | `antigravity` |
| **GitHub Copilot CLI** | `npm i -g @github/copilot` | `copilot` |
| **Qwen Code / OpenCode** | `npm i -g @qwen-code/qwen-code` / `npm i -g opencode-ai` | `qwen` / `opencode` |
| **豆包 CLI** | `npm i -g @bytedance/doubao-cli`，再 `doubao login` | `doubao-cli` |
| **其他 20+ 种 Agent** | Cursor、Kimi、goose、Cline、TraeX 等，运行 `omem agents --all` 查看 | 同名 |
| **原生 CLI 兜底** | `claude`、`codex` 或 `traex` 在 PATH 中（无 ACP 时的后备） | `claude-cli` / `codex-cli` / `traex-cli` |

> **登录提示**：每个 Agent 第一次使用前需要登录一次。Codex、Claude Code、TraeX、Copilot、豆包 CLI 和 Antigravity 都支持直接在 omem 网页的 **设置 → AI → 后端与模型** 里点“登录”（通过链接+验证码或粘贴授权码完成，不用登到服务器终端）。登录后账号提供方如果还要求先验证账号（比如 Google 确认 Antigravity 的使用资格），卡片上会给出那个链接并通知你，打开处理完点“检查”即可；也可以直接在 **设置 → AI → 后端与模型 → API key** 里填 API Key 生成按量计费的后端。

## 2. 安装 omem

按你的使用场景选择一种安装方式：

### 方式 A：从 npm 安装发布版（推荐日常使用）

```bash
npm install -g @omem-ai/app
```

### 方式 B：从源码构建运行

```bash
git clone https://github.com/lejunyang/omem.git
cd omem
pnpm install
pnpm run build
npm install -g .          # 可选：把全局 omem 命令链接到当前仓库
```

如果机器上装了 `osdk`，也可以让 `osdk` 统一管理 Node、pnpm 和本地模型：

```bash
osdk install && osdk deps --frozen
osdk run dev              # 开发模式：API :4317 + 网页 :5173，数据在 ./.omem
```

### 方式 C：只连别人的或常驻服务器的 omem（轻量客户端）

如果服务端跑在另一台机器上，本机只需要用命令行或给本机 Claude Code / Codex 接 MCP，装单文件、零依赖的轻量包即可（命令同样是 `omem`）：

```bash
npm install -g @omem-ai/cli
```

## 3. 运行设置向导与启动

第一次使用时运行交互式向导：

```bash
omem setup
```

向导会先检测本机已安装的工具、说明各选项的资源开销，再带你一步步选好：
- **Agent 后端与默认模型**
- **向量检索与重排模型**（可选，经 `osdk` 下载锁定，也可在网页里配云端 API）
- **文档解析**（PDF / DOCX 解析器 Docling）与 **桌面/浏览器控制**（可选，`ai-auto-desktop`）
- **飞书 / Telegram / QQ·微信渠道**（飞书支持扫码一步创建机器人应用并开启个人只读采集）
- **定时任务与后台服务**

设置完成后可以直接在向导末尾启动服务，或随时用命令管理：

```bash
omem serve                # 前台启动，默认打开 http://127.0.0.1:4317
omem service start        # 后台常驻运行（自带独立 PM2，崩溃自动重启）
omem service enable       # 设置开机自启（macOS LaunchAgent / Linux systemd / Windows 启动项，无需管理员权限）
```

## 4. 打开网页后的前五步

浏览器打开 `http://127.0.0.1:4317`：

1. **确认后端可用**：在 **设置 → AI → 后端与模型** 确认至少一个后端显示“已安装”。在 **Agent → 档案** 里可以为不同内置角色（如主助手、编码、评审、把关）选不同的模型与思考强度。
2. **创建空间或接入代码仓库**：在问答里对助手说“创建一个项目空间”或“关联这个本地仓库 / Git 链接”，或在 **设置 → 知识 → 空间** 新建。输入框会自动识别本地绝对路径和 `HTTP(S) / SSH` Git 地址。
3. **生成第一套 Wiki**：进 **Wiki** 点“开始起草”，助理先交一份收录提纲给你定，采纳后写几页样张，你看过再写其余的（[每一步怎么走](../features/wiki)）。也可以直接对助手说“结合代码和文档生成 Wiki”。
4. **开始交代工作**：在 **工作 / 问答** 页直接提问或交代事情——“记住：周四下午三点和小王同步项目 A”“不对，预算改成 120 了”“帮我盯着项目 A 群里的需求变化”。
5. **随时检索与保存**：在任何页面按 <kbd>Ctrl K</kbd> 搜索或提问，按 <kbd>Ctrl J</kbd> 保存材料（粘贴文本、网址、飞书文档链接或拖入文件）。

用起来以后想调整行为，先看[设置总览](../settings/)的“第一次用，建议看这几处”。

## 补充说明与日常维护

### 装好以后常改的几处

| 想做什么 | 去哪里 |
| --- | --- |
| 只用一部分功能 | **设置 → 系统 → 预设与模块**，选“个人笔记”“团队研发”或“值班”，见[预设和模块](../settings/system#启动预设) |
| 用手机或别的电脑打开 | **设置 → 渠道与协作 → 设备** 填[网页地址](../settings/team#网页地址)，或运行 `omem link` 拿一个带令牌的链接 |
| 只允许本机打开、开启 HTTPS | 改配置文件，见[服务与网络](../settings/system#服务与网络) |
| 改时区 | **设置 → 助手 → 定时任务**，见[定时任务](../settings/schedules#时区) |
| 少收通知 | **设置 → 助手 → 通知与打扰**，见[通知时间](../settings/reply#通知时间) |
| 某个工具每次先问我 | **设置 → 系统 → 安全 → 工具审批**，见[安全](../settings/security#工具审批) |

全部设置从[设置总览](../settings/)找。

### 数据存在哪里

默认在 `~/.omem`，用 `--home` 或环境变量 `OMEM_HOME` 换地方。配置是里面的 `config.json`，数据库是 `omem.db`，Wiki、档案和技能在 `library/`，附件在 `files/`。每个目录放什么见[配置文件和数据目录](../settings/system#配置文件和数据目录)。

磁盘占用、压缩附件和旧版材料留多久，在 **设置 → 知识 → 占用** 里看，见[占用](../settings/knowledge#占用)。

### 把 omem 作为 MCP 服务给外部 Agent 用

你可以让你平时在终端或 IDE 里直接使用的 Claude Code、Codex 接入 omem 的知识库：

```bash
omem mcp                  # 作为 stdio MCP 服务启动（只读模式加 --read-only）
```

能跑 Shell 的 Agent 也可以不配 MCP，直接调用命令行：

```bash
omem tool help memory                # 查看某个分组的工具用法说明
omem tool search query="退款 幂等"     # 直接调用工具（传 键=值 或 JSON）
```

omem 共有约 100 个工具；为了不挤占上下文，MCP 默认只直接列出最常用的 20 来个核心工具，其余通过 `omem_help` 和 `omem_call` 按需调用。

### 升级版本

如果 SQLite 数据库的结构版本低于 296，先用提交 `dbece9793` 对应的 omem 打开一次，把数据库升到第 296 版，再升级到最新版。

源码安装的用户在仓库目录下运行一条命令即可拉取最新代码、安装依赖、构建并重启服务：

```bash
osdk run upgrade --restart    # 或 node scripts/upgrade.ts --restart
```

Linux 上构建前会先跑一遍沙箱检查。新版本有原来没有的失败时停下，服务不受影响；确认要更新就加 `--no-sandbox-check`。
