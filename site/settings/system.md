# 系统

这一页讲 omem 服务本身的设置：监听地址和 HTTPS、配置文件和数据目录、预设与模块、插件、聊天里的命令，以及数据库和诊断。

页面入口在 **设置 → 系统**，有“预设与模块”“插件”“命令”“外观与说明”几项；服务地址和数据库只能写在配置文件里。“命令”和“外观与说明”谁都能打开，其他的要有系统设置的权限。安全单独一页，见[安全](./security)。

## 装好后通常要设的

本机打开 `http://127.0.0.1:4317`，数据默认放在 `~/.omem`。新实例默认启用全部内置模块。飞书等渠道还需要单独接入，向量检索和重排默认关闭。

- **只在这台电脑上用**：把 `host` 改成 `localhost`，见[服务与网络](#服务与网络)。
- **要用手机、别的电脑打开，或让成员登录**：填[网页地址](./team#网页地址)。
- **功能太多，用不上**：选一个[预设](#启动预设)，或单独关掉[模块](#模块)。
- **某个后端或命令天天用**：给它起个短名，见[我的命令](#我的命令)。

## 常用调整

### 启动预设

在 **设置 → 系统 → 预设与模块** 里选。预设一次改好一批模块和定时任务，只有实例主人能用。

| 预设 | 适合 | 留下什么 |
| --- | --- | --- |
| **个人笔记** | 一个人存资料、查资料 | 记忆和 Wiki，不跑业务定时任务，不用向量和重排 |
| **团队研发** | 有代码仓库、要交办编码的团队 | 研发模块和专题 |
| **值班** | 群里常有人找你 | 工作类模块、专题、有人找你和指标 |

团队研发和值班预设包含[专题核对](../features/topics.md)。只会检查自己已开启的订阅。切到个人笔记会停用专题，已有记录保留。

1. 点 **预览差异**，看哪些模块、知识种类、设置和定时任务会变。标了“覆盖已有设置”的会替换你改过的值，有冲突要先处理。
2. 点 **保存预设**。定时任务的开关立刻生效，你手动改过的定时任务不动。
3. 重启服务，模块的变化才生效。

预设不会帮你接飞书，也不会自动重启。命令行是 `omem presets list`、`omem presets preview <id>` 和 `omem presets apply <id> --revision <预览给的编号>`。

### 模块

模块是一组功能。关掉以后，它的工具、定时任务和页面都不再出现，数据和设置留着；依赖它的模块会一起关，保存前会列出来。重启后生效。

存在 `modules.disabled`，命令行是 `omem modules`、`omem modules disable <id>` 和 `omem modules enable <id>`。

| 模块 | 管什么 | 依赖 |
| --- | --- | --- |
| **卡片操作** `actions` | 发卡前核对能做的操作，按你选定的内容执行一次 | |
| **记忆** `memory` | 记、改、召回、复核和整理长期记忆 | |
| **Wiki** `wiki` | 知识页的写作、核对、巡检和整理 | |
| **工作近况** `work` | 每晚整理你的近况和人物卡，在对话里带上 | `wiki` |
| **技能** `skills` | 技能目录、个人技能和分组整理 | |
| **档案复盘** `profiles` | 按运行和你的纠正复盘档案。关掉后档案照常用 | |
| **评测与复盘** `improve` | 评测集和夜间复盘 | |
| **洞察** `insights` | 数据页里 omem 自己的统计、每天“学到了什么” | |
| **学习** `learn` | 学习目标、每日出卡和间隔重复 | |
| **事项** `items` | 事项的提醒、摘要、外部同步和事项页 | |
| **工作线** `lines` | 工作线的现状、下一步和收尾 | `items` |
| **团队跟踪** `tracking` | 订阅需求系统、发布系统里的单子 | `items` |
| **流程** `flows` | 流程模板、阶段和关卡 | `items` |
| **编码与评审** `coding` | 编码交办、评审、工作区和 CI | |
| **方案** `designs` | 编码前写方案，评估别人的技术方案 | `coding` |
| **界面设计** `uidesign` | 设计规范、原型、走查和 Figma 画布 | `coding` |
| **研究** `studies` | 按方向逐个试验、归并发现 | `flows`、`coding` |
| **简报与长任务** `supervise` | 工作日简报、周报和长任务跟进 | |
| **规则** `rules` | 遇到某类消息或事件就自动做事 | |
| **有人找你** `mentions` | 分诊找你的消息，拟回复 | |
| **持续跟进** `situations` | 盯着一件事直到收尾 | `rules`、`intake` |
| **关注** `intake` | 群聊关注、问题回查和回复经验 | |
| **指标** `metrics` | 业务指标的定义、取数和提醒 | |
| **共享查询** `queries` | 用已验证的浏览器登录跑指定的只读查询 | |
| **浏览器 Mock** `mocks` | Mock 集和改动提议 | |
| **Android 模拟器** `emulator` | 网页里的 Android 模拟器 | |
| **渠道** `lark`、`telegram`、`onebot` | 飞书、Telegram、QQ / 微信 | |

### 知识种类

知识种类是模块提供的一类知识，可以在模块开着时单独关一种。关掉后不再检索、不带进对话、也不读写。存在 `context.disabled`，重启后生效。

- **能关的**：聊天、人物与群画像、页面、记忆、口径、指标、事项和时间线、工作线、需求、工作近况、技能、档案与内置角色、回答方式、排查与回复案例、仓库经验、流程阶段。
- **不能关的**：材料、检索支撑、待决。

列表里分“当前”“设置”和“重启后”三列。打开后仍显示关，多半是它依赖的模块还关着。命令行是 `omem context` 和 `omem context disable <id>`。

### 插件

在 **设置 → 系统 → 插件** 里装、开关和更新插件。插件能做什么见[插件](../features/plugins)，自己写见[开发插件](../features/plugin-dev)。

**安装** 有三种来源：

| 来源 | 写法 |
| --- | --- |
| 这台机器上的目录 | `~/code/habits` |
| npm | `npm:包名@版本` |
| GitHub | `github:owner/repo#v1.0.0`，必须带 tag 或提交 |

安装时不会执行包里的安装脚本。每个插件一张卡片，上面能做这些事：

| 操作 | 说明 |
| --- | --- |
| **启用 / 停用**<br>`plugins.disabled` | 停用后页面、工具和服务都收起，数据留着 |
| **信任并运行** | 带代码的插件，你确认前不会执行。默认隔离运行；“在 omem 里运行”有 omem 的全部权限，只给自己写的或看过代码的插件 |
| **设置** | 插件自己声明的选项 |
| **菜单图标**<br>`plugins.icons` | 有页面的插件在左侧菜单里用哪个图标 |
| **详情** | 它带来的工具、权限、页面、档案、技能、规则、MCP 和运行记录 |
| **服务** | 常驻服务的启动、停止和输出 |
| **回调** | 外部系统推送用的地址和密钥，最近收到的请求 |
| **更新 / 删除** | 代码变了要重新确认。可以勾“以后更新不再确认” |

有些插件还会多出下面两组设置：

- **处理材料**：插件在材料入库时先看一遍。能定让它看哪些内容或空间、成员能不能关、存下来之前还是之后处理；插件没响应时，是停住等还是先收下。
- **上报**：把运行数据发到外部系统，默认关，只有实例主人能开。能定级别、发哪些空间的、含不含成员的运行、会话内容发哪几类。存在 `plugins.telemetry`。

**打成场景包** 会把你的档案、技能、规则和流程收成一个插件目录，放在 `~/.omem/plugins-out/`，可以发给别人装。怎么发布见[打包与发布](../develop/publish)。

### 命令总览

在 **设置 → 系统 → 命令** 里能看到全部命令，也能加自己的。命令以 `/` 开头，网页和聊天里都能用，不经过模型。

同一个词的查找顺序是：内置命令和你自己加的，然后是后端名和 AI 组名，最后是模型名。

| 类别 | 命令 |
| --- | --- |
| **会话** | `/new`、`/topic`、`/status`、`/stop`、`/sessions`、`/resume`、`/link`、`/summary`、`/compact`、`/context`、`/idle` |
| **选 AI 和处理者** | `/ai`、`/model`、`/agent`、`/as`、`/guest`、`/agents`、`/skills`、`/approve`、`/space`、`/mode`、`/watch` |
| **快捷** | `/remember`、`/todo`、`/search`、`/review`、`/复盘`、`/跟进`、`/演示`、`/演示结束`、`/runs`、`/whoami`、`/login`、`/help` |
| **其他** | `/pair`、`/调研` |

几条带参数的写法：

| 写法 | 效果 |
| --- | --- |
| `/topic [后端 模型 强度] <任务>` | 另开一个话题做这件事 |
| `/resume <会话id>` | 接着以前的会话 |
| `/link <会话id>` | 参考另一个会话，前面加 `-` 是取消 |
| `/idle <小时>` | 闲置多久后开新会话，`0` 是不自动 |
| `/model [模型名] [effort=low\|medium\|high]` | 换模型，`off` 恢复，`save` 记住 |
| `/as <档案名> [任务]` | 换一个 Agent 档案来处理，`off` 恢复 |
| `/context 群共用` | 群里的会话怎么分，还可以写 `按话题`、`话题独立` |
| `/watch <档案> [all\|mention\|keyword:<正则>] [none\|draft\|auto]` | 让某个档案关注这个群，`off` 取消 |
| `/login` | 给一个 5 分钟内有效的一次性登录链接 |

### 换 AI 的命令和别名

每个后端的名字就是一条命令：`/后端名 [模型] [强度] [任务]`，比如 `/codex high 看一下这个报错`。`/ai off` 回到默认。AI 组的名字也能当命令用。

在这张卡上可以给后端加 **别名**，存在 `agents.profiles[].aliases`。给 Codex 加了 `cx` 以后，`/cx` 和 `/codex` 效果一样。

### 我的命令

一个名字代表一条命令或一段话，存在 `commands.shortcuts`。比如：

| 名字 | 内容 | 用起来 |
| --- | --- | --- |
| `neon` | `/agy gemini-4-neon` | 发 `/neon 帮我看这张图`，就是换到这个后端和模型来做 |
| `周报` | `按上周的事项和提交写一份周报，分项目列` | 发 `/周报` |

- 名字最多 40 个字，不能有空格和 `/`；内容最多 4000 字；最多 200 条。
- 和内置命令、后端名、别名或 AI 组重名时不能保存。
- 只展开一次，自己的命令里不能再套自己的命令。

### 怎么认命令

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **只写模型名时**<br>`commands.match.bareModel` | 不当命令 / 完整名字 / 名字里的词，顺序随意 / **词的开头也认** | 打的字常被误当成换模型 |
| **后端名拼错一个字母时纠正**<br>`commands.match.typo` | **开** / 关 | 不想让它猜。只纠正 5 个字母以上、只有一个候选的名字 |
| **同一个词对着几个后端时**<br>`commands.prefer` | **自动** / 指定一个 | 几个后端都有同名模型，想固定用其中一个 |

以模型 `gemini-4-neon` 为例，四档分别认这些写法：

| 档位 | 认哪些 |
| --- | --- |
| 不当命令 | 都不认，要带后端：`/agy gemini-4-neon` |
| 完整名字 | `/gemini-4-neon` |
| 名字里的词，顺序随意 | 再加 `/neon4`、`/gemini-neon-4` |
| 词的开头也认 | 再加 `/gemini` 这类只写一个词的，最省事，也最容易和别的写法撞上 |

“自动”先选已经登录的后端，再按设置里的排列顺序。

### 外观与语言

**设置 → 系统 → 外观与说明** 里能选主题：**跟随系统**、浅色或深色，只对当前浏览器有效。常用快捷键是 <kbd>Ctrl K</kbd> 搜索或提问、<kbd>Ctrl J</kbd> 保存材料、<kbd>Esc</kbd> 关闭。

配置文件里的 `language` 默认是 `zh-CN`。目前改它不会切换网页语言或指定助手用哪种语言回答。想让这次回答用英文，直接在提问里写明。

## 深度定制

### 配置文件和数据目录

实例设置默认写在 `~/.omem/config.json`，没写的键用默认值。密钥另存，定时任务在数据库里。

- 在终端和网页改了不同的键，保存时会合并。同一项以本次修改为准，列表整份替换。
- 如果保存过程中又有人改了文件，omem 会提示重新读取。核对最新内容后再保存。
- JSON 没写完，或合并后的设置没通过校验，omem 会保留原文件。改好文件后再保存。
- **要重启的**：`host`、`port`、`https`、`database`、渠道、模块、知识种类、设备用途和预览端口。网页上改这些会提示重启；改 `https` 和 `database` 没有提示，记得自己重启。

换数据目录用 `omem --home <目录>` 或环境变量 `OMEM_HOME`。目录里有这些：

| 路径 | 内容 |
| --- | --- |
| `config.json` | 设置 |
| `omem.db` | SQLite 数据库：材料、索引、记忆、事项和运行记录 |
| `library/` | 知识库的 Git 仓库：Wiki 页面、Agent 档案（`_agents/`）、技能（`_skills/`） |
| `files/` | 导入和采集的附件 |
| `repos/` | 克隆的代码仓库 |
| `runs/`、`workspaces/` | 编码交办的记录和工作区 |
| `artifacts/` | 助手产出的文件 |
| `plugins/`、`plugin-data/` | 你装的插件和它们的数据 |
| `accounts/` | 成员各自的 AI 登录 |
| `secrets/` | 密钥和令牌，只有你能读 |
| `service/` | 后台服务的进程数据和日志 |
| `cache/`、`tls/`、`sandbox/` | 缓存、自签证书、沙箱的主目录改动 |

磁盘占用和旧版材料留多久，在 **设置 → 知识 → 占用** 里看，见[知识](./knowledge#占用)。

### 服务与网络

```json
{
  "host": "0.0.0.0",
  "port": 4317,
  "webUrl": "https://omem.example.com",
  "https": { "port": 4443, "selfSigned": true, "hosts": ["omem.example.com"] }
}
```

| 键 | 默认 | 什么时候改 |
| --- | --- | --- |
| `host` | **`0.0.0.0`** | 只在本机用时写 `localhost`。不要写 `127.0.0.1`：它是旧版的默认值，会被当成没设 |
| `port` | **4317** | 端口被占。也可以用 `omem serve -p <端口>` 或 `OMEM_PORT` |
| `webUrl` | 空 | 别的设备怎么打开 omem，网页上在 **设置 → 渠道与协作 → 设备** 填 |
| `token` | 空 | 想让本机访问也要带令牌。填了以后本机浏览器也不能直接打开 |
| `https.port` | **4443** | 另开的 HTTPS 端口，原来的端口照常 |
| `https.cert`、`https.key` | 空 | 有正式证书时填。相对路径从数据目录算起 |
| `https.selfSigned` | **`false`** | 没有证书时自动签一张，要装 openssl |
| `https.hosts` | **`[]`** | 自签证书里多写几个域名或地址 |

- **谁能直接打开**：本机浏览器不用登录，按你本人算。别的设备要用 `omem link` 生成的链接、配对或登录。经反向代理进来的请求也要登录。
- **为什么开 HTTPS**：同时开很多标签页时，浏览器对同一个 HTTP 地址只给 6 条连接，HTTPS 走 HTTP/2，没有这个限制。
- **自签证书**：有效期 825 天，快到期或地址变了会自动换。浏览器在你信任它之前会有警告。

### 数据库

默认用 SQLite，不用管。资料很多、已有 PostgreSQL 时可以换过去。只有实例主人能改。

用 SQLite 时，`omem db` 看数据库状态，`omem db vacuum` 收回删掉内容占的空间，收之前要停服务。

#### PostgreSQL

```json
{
  "database": {
    "backend": "postgres",
    "postgres": {
      "host": "db.example.com",
      "port": 5432,
      "database": "omem",
      "user": "omem",
      "ssl": true
    }
  }
}
```

密码不写在这里。放进环境变量 `OMEM_POSTGRES_PASSWORD`，或写进 `~/.omem/secrets/postgres.json`（内容是 `{"password":"…"}`，权限设成 `600`）。

从 SQLite 搬过去，先停服务、写好上面的配置，再依次运行：

```bash
omem service stop
omem setup database --install-driver           # 装 PostgreSQL 驱动
omem setup database --check                    # 检查连接
omem setup database --init                     # 在空库里建表
omem setup database --import-sqlite            # 搬数据并核对，原来的 omem.db 不动
omem service start
```

- **想退回去**：把 `database.backend` 改回 `sqlite`，切换之后新增的内容不会带回来。
- **中断了**：再运行一次接着搬；加 `--restart` 从头来。
- **升级后**：`omem setup database --migrate` 升级表结构。
- **全文排序**：`postgres.textRanking` 默认 **`auto`**，也可以指定 `ts_rank`、`bm25` 或 `pg_textsearch`。
- **超时**：连接 `connectionTimeoutMillis` 默认 **5000**，单次操作 `deadlineMillis` 默认 **30000**，单位毫秒。

#### MySQL

MySQL 支持全文和向量检索。配置了向量模型就能按语义搜索和找相似内容。没有模型时只查全文。

准备一个 MySQL 8.0.31 或更新版的空库，运行 `omem setup database` 选择 MySQL，或在配置里填写以下内容。

```json
{
  "database": {
    "backend": "mysql",
    "mysql": {
      "host": "db.example.com",
      "port": 3306,
      "database": "omem",
      "user": "omem",
      "ssl": true,
      "connectionTimeoutMillis": 5000,
      "deadlineMillis": 30000
    }
  }
}
```

密码放进 `OMEM_MYSQL_PASSWORD`，或写进 `~/.omem/secrets/mysql.json`，内容为 `{"password":"…"}`，权限设为 `600`。`passwordEnv` 可以改密码变量名。连接串可放在 `OMEM_MYSQL_URL`，写进配置的 `connectionString` 必须去掉密码。

`ssl` 打开 TLS，也可填写含 `ca`、`cert`、`key` 的对象。连接和单次查询的期限都按毫秒算，上例填的是默认值。

```bash
omem setup database --install-driver  # 把 mysql2 装到数据目录
omem setup database --check           # 查看版本和权限，空库会提示初始化
omem setup database --init            # 在空库建表
omem setup database --check           # 确认结构完整
```

- 安装账号需要建表、建索引、建视图、建函数和触发器的权限。开启二进制日志时，按检查结果请管理员设置 `log_bin_trust_function_creators`。
- 初始化中断后再运行 `--init`。程序先检查库里有哪些对象，发现外来表就停下，其余情况清理上次登记的对象后重建。
- 升级前先备份，运行 `omem setup database --migrate`。这个命令也会升级模块。即使主库已经是最新版，专题等模块也可能还有脚本要执行。中断后再运行一次，从上次记录的语句之后继续。服务启动时只核对版本。

##### 从 SQLite 搬到 MySQL

先停服务，保存 `database.mysql` 的连接参数并安装驱动。目标可以是空库，也可以是刚运行过 `--init` 的空库。要等搬完再切换，先让 `database.backend` 保持 `sqlite`。

```bash
omem setup database --backend mysql --import-sqlite --switch
```

默认读取数据目录的 `omem.db`。要搬别的数据库，把文件名放在 `--import-sqlite` 后面。程序先列出超长、编码错误或 JSON 格式错误的值，修好源数据后再运行。搬完核对行数、抽查内容、检查外键，建好全文索引后才切换。MySQL 的全文索引约是 SQLite 的 13 倍大，30 万个片段约 12 GB，请先留够磁盘。报告在数据目录的 `mysql-import-report.json`。

中断后用原命令继续。要清掉上次没搬完的数据从头搬，加 `--restart`。原 SQLite 文件保留。

### 诊断

| 做什么 | 命令 |
| --- | --- |
| 看版本、定时任务和最近的失败 | `omem diag`，后面加设备名看另一台 |
| 看后台服务和日志 | `omem service status`、`omem service logs -n 200` |
| 重启 | `omem service restart` |

服务内存一直涨时，在配置里打开堆采样，一分钟内生效，不用重启：

```json
{ "diag": { "heapSampling": true } }
```

采样文件写到 `~/.omem/cache/heap-sampling/`，内存超过 2 GB 时多记一份。它会多用百分之几的 CPU，查完关掉。

### 备份

在 **设置 → 渠道与协作 → 设备 → 自动备份** 里设，见[成员与多台设备](./team#自动备份)。

### 工作时间

`workHours` 定哪几天、几点算上班，网页上没有入口，只能改配置文件或走接口。写法见[代你回复](./reply#工作时间)。

### 插件能收到哪些空间的事件

插件订阅事项和评审事件时，用 `plugins.eventSpaces` 写明给它哪些空间，默认一个都不给。网页上没有入口：

```json
{ "plugins": { "eventSpaces": { "habits": ["personal", "shop"] } } }
```

插件怎么订阅见[订阅事项与评审事件](../develop/events#订阅事项与评审事件)。

## 相关功能

- [安装与第一次使用](../guide/getting-started)：装好、启动和升级
- [命令行](../guide/cli)：全部 `omem` 命令
- [插件](../features/plugins)：内置插件和安装
- [AI](./ai)：后端、模型和网络条件
- [成员与多台设备](./team)：网页地址、设备和备份
