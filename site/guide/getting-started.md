# 安装与第一次使用

先看 omem 跑在哪台机器上。只用现成服务的同事可以直接打开网页登录，按[第一次提问](#first-question)试一遍。

## 1. 准备环境

| 你想怎么用 | 这台机器要准备什么 |
| --- | --- |
| 在自己的电脑或服务器上运行 omem | Node.js 22.18 以上（推荐 24），按下文安装完整版。要保留知识库的修改历史或交办编码，还要装 Git |
| 在终端或编辑器里连接已有的 omem | 服务的网页地址、自己的登录账号和 Node.js 20 以上。跳到[轻量客户端](#remote-client) |

两个包提供的命令都叫 `omem`，在同一台机器上选一个就好。完整版也能连接远程服务。

### 给完整版选一个 AI

问答和整理材料都要用 AI。已经在用 Codex、Claude Code 等 Agent 时，可以继续用原来的账号。还没装 Agent，可以在第 3 步的设置向导里选一个，或按下面的说明在服务机上安装。

::: details 手动安装常用的 Agent（括号里是配置 ID）

- **Codex**（`codex`）运行 `npm i -g @agentclientprotocol/codex-acp`，用 Codex 登录。
- **Claude Code**（`claude`）运行 `npm i -g @agentclientprotocol/claude-agent-acp`，用 Claude Code 登录。
- **Gemini CLI**（`gemini`）运行 `npm i -g @google/gemini-cli`。
- **Antigravity CLI**（`antigravity`）按[官方说明](https://antigravity.google/docs/getting-started?tab=cli)安装 `agy`，再运行 `agy acp --login`。
- **GitHub Copilot CLI**（`copilot`）运行 `npm i -g @github/copilot`。
- **Qwen Code**（`qwen`）运行 `npm i -g @qwen-code/qwen-code`。
- **OpenCode**（`opencode`）安装 `opencode`，也可以从 ACP 注册表下载。
- **豆包 CLI**（`doubao-cli`）运行 `npm i -g @bytedance/doubao-cli`，再运行 `doubao login`。

:::

装好完整版后，运行 `omem agents --all` 看它认得哪些命令、哪些还没装。omem 会在服务的 `PATH` 里找这些命令。Codex、Claude Code 和 TraeX 除了 [ACP](https://agentclientprotocol.com) 版，还可以用原生 CLI。

- **找不到你用的 Agent？** 支持 ACP 的可以在[添加 Agent](../settings/ai#添加-agent)里浏览注册表，或填启动命令和参数。
- **打算用 API key？** 先装好对应的 Agent 程序。启动服务后，在 **设置 → AI → 后端与模型 → API key** 添加密钥，勾选“同时生成后端”。[提供方与后端对照表](../settings/ai#api-key)列出了哪些密钥能用于问答。
- **想在云端运行？** [豆包 OpenAPI](../settings/ai#豆包-openapi) 需要飞书应用授权。能用哪些工具取决于你确认的云端级别。

## 2. 安装 omem

### 从 npm 安装完整版

```bash
npm install -g @omem-ai/app
```

装好后直接[运行设置向导](#setup)。

### 从源码构建完整版

```bash
git clone https://github.com/lejunyang/omem.git
cd omem
pnpm install
pnpm run build
npm install -g .          # 可选，把全局 omem 命令链接到当前仓库
```

没装全局命令时，在仓库目录用 `node dist/src/cli.js` 代替下面的 `omem`，例如 `node dist/src/cli.js setup`。

开发时也可以让 `osdk` 管理 Node、pnpm 和本地模型。

```bash
osdk install && osdk deps --frozen
osdk run dev              # API 端口 4317，网页端口 5173，数据在 ./.omem
```

### 安装轻量客户端 {#remote-client}

把示例地址换成你的 omem 网页地址。在浏览器里确认登录，再回到终端查看能访问的空间。

```bash
npm install -g @omem-ai/cli
omem login https://omem.example.com
omem tool list_spaces
```

第一次登录会把这个地址记为默认地址。已有多个地址时，用 `omem remote list` 查看，运行 `omem tool --remote <名字> list_spaces` 指定要连的服务。

看到空间列表就连上了。可以用 `omem open /ask` [打开问答](#first-question)，或[把工具接给外部 Agent](#mcp)。轻量客户端没有 `setup` 和 `serve`，跳过第 3 节。

## 3. 配置并启动服务 {#setup}

在装了完整版的机器上运行一次向导。

```bash
omem setup
```

1. 用空格勾选 **Agent 后端与模型**，回车确认，选一个默认 Agent。向导会列出本机装好的程序，也能添加其他 Agent。
2. 第一次只想存笔记和提问，可以取消勾选“向量检索模型”，先用全文搜索。[向量检索和重排](../settings/knowledge#向量检索)、文档解析和[消息渠道](../settings/channels)都能以后再配。
3. 最后选 **启动**，按需要开启登录后自启。选了“稍后”可以用 `omem service start` 在后台启动，或用 `omem serve` 在前台运行。两种方式选一种。

`omem service status` 查看后台服务状态，`omem service logs` 看日志。以后想打开或取消自启，用 `omem service enable` 或 `omem service disable`。macOS 用 LaunchAgent，Linux 用 systemd 用户服务，Windows 用启动文件夹。

## 4. 存一条笔记再提问 {#first-question}

在运行服务的机器上打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。用远程服务时，打开那台机器的[网页地址](../settings/team#网页地址)。

自己装的服务，先到 **设置 → AI → 后端与模型 → 通用** 检查默认 Agent。

- **用本机账号**，安装后还要登录。展开后端，按“这台机器的登录”里的提示完成验证。需要在终端登录时，用运行服务的系统账号操作。
- **用 API key**，到“API key”一栏点“检查”，再到“通用”选刚生成的后端作为默认 Agent。
- **用团队的服务**，先看[成员的 AI 账号](../settings/team#成员的-ai-账号)，确认用谁的账号和额度。

1. **选空间**。先用个人空间，或在 **设置 → 知识 → 空间** 新建项目空间。下面几步都留在同一个有写入权限的空间。
2. **存一条笔记**。点“保存材料”或按 <kbd>Ctrl J</kbd>，粘贴“项目 A 的样品周四送到，周五验收”，点“保存”。
3. **找原文**。点“搜索或提问”或按 <kbd>Ctrl K</kbd>，搜“样品”，点开结果核对原文。Mac 上也能用 <kbd>⌘ J</kbd> 和 <kbd>⌘ K</kbd>。
4. **核对回答**。打开 **问答**，发“按刚才存的笔记，项目 A 哪天验收？请给出原文出处。”核对答案是不是周五，再点引用看对应的句子。
5. **试试待办**（可选）。开了事项模块时，在对话里说“帮我建个待办，验收前准备好样品清单”。到[事项](../features/items)查看这条待办。

能搜到原文，助手却没找到？搜索框默认查全部可见空间，助手通常先查当前空间和相关空间。核对笔记存在哪个空间，在问题里点名它。回答失败时，到 **运行** 打开这次问答看报错。

想用自己的资料接着试，可以[关联代码仓库](../settings/knowledge#空间)、[起草 Wiki](../features/wiki) 或[按任务找功能](./what-is-omem)。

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

### 外部 Agent 接入 MCP {#mcp}

在 Claude Code、Codex 等客户端里添加一个 stdio MCP 服务，启动命令填 `omem`，参数填 `mcp`。只想让它查资料时，再加 `--read-only`。

```bash
omem mcp --read-only      # 只开放读取类工具
```

想在终端直接查资料，可以用 `omem tool`。

```bash
omem tool help memory                # 查看某个分组的工具用法说明
omem tool search query="退款 幂等"     # 直接调用工具（传 键=值 或 JSON）
```

用 `omem login` 设过默认远程地址后，两个命令都会优先连接远程服务。要在多个服务之间切换，给命令加 `--remote <名字>`。

可用工具取决于权限和启用的模块。本次能用的工具不超过 30 个时，MCP 会全部列出。超过 30 个时，只直接列出常用工具，以及本次获准用的交结果工具。其余工具用 `omem_help` 查参数，用 `omem_call` 调用。终端里运行 `omem tool help` 可以看当前清单。

### 升级版本

如果 SQLite 数据库的结构版本低于 296，先用提交 `dbece9793` 对应的 omem 打开一次，把数据库升到第 296 版，再升级到最新版。

从源码安装时，先备份数据目录，再在仓库目录运行下面的命令，拉取新代码，更新依赖后构建并重启服务。

服务重启后，先保存网页中还没提交的修改，再刷新已经打开的标签页。从飞书打开时，也可以关闭网页应用后重新进入。

如果旧服务仍在运行，新构建的导入进程遇到数据库版本不一致会停止本次同步。确认备份后启动新版服务，再重试同步。

```bash
osdk run upgrade --restart    # 或 node scripts/upgrade.ts --restart
```

Linux 上构建前会先跑一遍沙箱检查。新版本有原来没有的失败时停下，服务不受影响。确认要更新就加 `--no-sandbox-check`。
