# 清单字段参考

`plugin.yaml` 放在插件目录的根上，写明插件是谁、带了哪些东西、代码会做什么。omem 不运行代码就能读它：设置页、信任确认框里显示的内容都来自这份清单。

第一次写插件先看[快速开始](../features/plugin-dev)，这一页当字典查。

## 一份覆盖常用字段的清单

```yaml
# ~/code/habits/plugin.yaml
id: habits
name: 习惯打卡
description: 每天记一笔，周末出一张趋势图
version: "1.0.0"
icon: checkbox
agents: [coach]                       # agents/coach.md → 对外名字 habits-coach
skills: [habits-review]               # skills/habits-review/SKILL.md
rules: [weekly]                       # rules/weekly.yaml，导入后停用
tools: [recall, remember]             # 本插件的档案还能用的 omem 工具
page: { title: 习惯打卡 }
space:
  id: habits
  name: 习惯
  kind: topic
  description: 习惯打卡的记录和复盘
settings:
  - { key: goal, label: 每周目标次数, type: number, min: 1, max: 14, default: 5 }
  - { key: tone, label: 语气, type: select, options: [温和, 直接], default: 温和 }
permissions:
  write: true
```

## 总则

- **路径**：清单里出现的文件都写相对路径，不能用 `..` 跳出插件目录。
- **前缀**：档案、工具、MCP 服务、后端、连接器的公开名字都带插件 id。清单里写短名，omem 自动加上（工具名除外，代码里要自己写全）。
- **不认识的顶层字段会被忽略**，拼错字段名不会报错。改完用 `omem plugin list` 和插件卡片核对一遍。`mcp`、`backends`、`scenario`、`cloudIdentity` 和权限里标了“严格”的对象里，多写字段会报错。
- **加载失败只影响这一个插件**：格式不对、引用的文件不存在时，服务日志写 `[omem] 跳过插件 …` 和原因，其余插件照常。

## 基本信息

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | 文本 | 是 | — | 2–24 个小写字母或数字，字母开头。放在数据目录时，目录名要和它一样 |
| `name` | 文本 | 是 | — | 显示给人看的名字 |
| `description` | 文本 | 否 | 空 | 插件卡片上的一句说明 |
| `version` | 文本 | 否 | 无 | 从包安装的，以包的 `package.json` 版本为准 |
| `icon` | 文本 | 否 | `box` | omem 的图标名（小写字母、数字、连字符），或页面目录里的一个 `.svg` 相对路径。使用者可以在卡片上换掉 |
| `server` | 相对路径 | 否 | 自动找 | 服务端入口，`.ts`、`.js` 或 `.mjs`。不写时依次找 `server.ts`、`server.js`、`server.mjs` |
| `page` | 对象 | 否 | 无 | `{ title }`。写了就在侧栏出现一项；目录里没有 `web/index.html` 时用 omem 的默认页 |
| `voice` | 布尔 | 否 | `false` | 页面要不要用语音对话，见[语音](./page#语音对话) |

`server` 指到 `dist/` 这类构建产物时，不能放在 `web/`、`agents/`、`skills/`、`node_modules/`、`.git/` 里。改动这几个目录不会让代码重新确认信任，所以代码不能藏在里面。

```yaml
server: dist/server.js     # 用 TypeScript 写、发布编译结果时
icon: logo.svg             # web/logo.svg
```

## 带来的内容

这些都不需要写代码。同名的东西已经存在时，一律保留使用者自己的。

### agents：Agent 档案

`agents: [coach]` 对应 `agents/coach.md`。短名用小写字母、数字和连字符，加上前缀后最多 48 个字符。文件缺失时整个插件加载失败。

```md
---
description: 陪使用者坚持习惯，出打卡表单、看趋势
tools: [habits_log, habits_week]
skills: [habits-review]
---
你帮使用者坚持每天的小习惯。开头先调 `habits_week` 看这周的记录，再决定问什么。
```

| 常用字段 | 说明 |
| --- | --- |
| `description` | 必填。做什么、什么时候该用它，别的 Agent 按这句话决定要不要交给它 |
| `tools` | 在清单给的范围里再收窄。不写就是清单允许的全部 |
| `skills` | 它常用的技能 |
| `mcpServers` | 只认本插件清单 `mcp` 里的短名，写别的会被忽略 |
| `space`、`spaces` | 默认在哪个空间干活、还能读哪些空间。不写 `space` 时用清单的 `space` |
| `agent`、`model`、`effort` | 指定后端、模型和思考档位。一般不写，由使用者在 Agent 页选 |
| `writes` | 能不能改它工作目录里的文件，默认 `false` |

使用者可以在 Agent 页调整它，改动存成他自己的一份。档案的全部字段见[Agent 档案与技能](../settings/agents)。

### skills：技能

`skills: [habits-review]` 对应 `skills/habits-review/SKILL.md`，同目录的 `references/`、脚本和其他资源一起带上，符号链接不复制。插件加载后技能进入使用者的技能库；使用者没改过的，插件更新后跟着更新，改过的不动。

### rules：规则

`rules: [weekly]` 对应 `rules/weekly.yaml`，格式和[规则](../settings/rules)页里导出的一样。

- **只导入一次，而且默认停用**，由使用者看过再打开。他删掉以后不会再补。
- **不能带脚本和转发动作**，带了就不导入，原因写在插件详情里。
- **完全访问、发到某个会话、指定某个 AI** 这几项在导入时去掉：这些只能由使用者自己定。

### flows：事项流程

`flows: [release]` 对应 `flows/release.yaml`。流程 id 用小写字母、数字和连字符，最多 48 个字符。已有同名流程时不覆盖。流程里用到别的插件的对象类型、而那个插件还没启用时先不加入，等它启用后自动再试。阶段里的 `by.run.agent` 写短名即可。流程怎么写见[事项流程与场景包](../settings/flows)。

### space 与 spaces：空间

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | 文本 | 是 | — | 空间 id，不能以 `_` 开头 |
| `name` | 文本 | 是 | — | 空间名 |
| `kind` | `learning` / `topic` / `project` | 否 | `topic` | 空间类型 |
| `description` | 文本 | 否 | 空 | 空间说明 |
| `skills` | 文本列表 | 否 | 无 | 挂到空间上的技能，必须在清单 `skills` 里 |

- **`space` 是插件的主空间**：没写空间的档案、插件自己的存储、回调和页面里的工具调用都落在这里。没有 `space` 时落在个人空间。
- **`spaces` 是另外要建的空间**，`id` 不能和 `space` 重复。
- **声明了空间就限定了范围**：解析器、检索、向量、流程检查、事项来源等扩展点只在这些空间里生效。一个空间都没声明时对所有空间生效。

### mcp：MCP 服务

键是短名，加上前缀后最多 40 个字符。`command` 和 `url` 二选一。

```yaml
mcp:
  board:
    description: 示例看板的只读接口
    url: https://mcp.example.com/board
    headers: [Authorization]        # 只写名字，值由使用者填
    readOnly: true
  notes:
    description: 本地笔记
    command: npx
    args: ["-y", "@example/notes-mcp"]
    env: [NOTES_TOKEN]
```

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `description` | 文本 | 空 | 这个服务做什么 |
| `command` + `args` | 文本 + 文本列表 | — | 启动本机命令。需要使用者确认信任 |
| `url` | 网址 | — | 远程 MCP 服务，不需要信任 |
| `env` | 变量名列表 | 空 | 只能和 `command` 一起用 |
| `headers` | 请求头名列表 | 空 | 只能和 `url` 一起用 |
| `readOnly` | 布尔 | `false` | 声明它只读 |

清单里**永远不写密钥的值**。使用者在 Agent 页的 MCP 里填，没填的变量不会传给服务。已有同名服务时不覆盖；卸载插件后服务仍保留，因为里面可能有他填的密钥。

### 回答方式和目录提纲

`answers/audiences/`、`answers/templates/` 和 `outlines/<名字>/` 两类目录按位置识别，不写进清单。它们通常由[打成场景包](./publish#打成场景包)生成。

每个栏目放在 `outlines/<模板名>/<栏目编号>.md`，写法见[示例](../settings/output#示例-一个栏目)。一套可以只提供一个栏目，插件可以提供多套。编号用小写字母、数字和连字符。为便于和其他模板组合，取有辨识度的编号和目录。

栏目可以带自己的字段、现查的内容和查法，写法见[目录提纲的设置](../settings/output#示例-一个栏目)。数据分析栏目写 `contents: [{ kind: definitions }]`，允许该空间收录数据口径。协作栏目写 `contents: [{ kind: people }, { kind: lines }]`，把画像和工作线列在它下面。以前的 `definitions: true`、`views` 和 `mappings` 在场景包里不会自动换，要自己改成新写法。不同栏目使用不同目录。子栏目可用 `cases/support` 这样的相对路径。空间已经复制的栏目由空间独立维护。

在 `collect` 和 `skip` 里写哪些事实值得收、哪些要排除。`when` 写用户常用的问法。需要定期核对时设 `recheck`，例如值班案例每 30 天核对一次。模板不能授权读取某个群，指定群的采集和触发条件由安装者按空间配置。

仓库的 `examples/plugins/wikisupport` 是可安装的示例。它有“值班问答”和“报警排查”两个案例栏目，分别约定 30 天、14 天复查一次。确认修复时应立即订正原案例。周期只是兜底。

### 操作规则包

插件目录里放一个 `operation-rules.yaml`，就能带一组操作审批规则，也不用写进清单。装上只会列出来，由使用者选范围启用。写法和字段见[自己写规则包](../settings/security#自己写规则包)。

## tools：档案能用的 omem 工具

`tools` 列出本插件的档案除了插件自己的工具之外，还能用哪些 omem 工具。可以写工具名，也可以写 `group:<分组>` 拿一整组。

```yaml
tools: [search, read_source, recall, remember, "group:github"]
```

插件自己注册的工具不用列，以下几个也总是可用：`plugin_query`、`plugin_put`（读写插件的记录）、`ask_user`、`wait_answer`（提问和等回答）、`show`（展示图表和表格）。

设置页会把 `tools` 原样列给使用者看，只写真正用得到的。

## loanCapabilities：借用权限点

需要把一个命令里的不同查询分开授权时，声明 `loanCapabilities`，每项填写插件内唯一的 `id` 和界面显示的 `label`。可以声明 1–128 项。成员用自己的登录时不受影响。只需要按参数关键词审批时可以省略。见[声明借用权限点](./extensions#声明借用权限点)。

## settings：给使用者填的设置

omem 按这里的声明画出设置表单，插件不用自己做设置页。每个人各存一份。

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `key` | 文本 | 是 | — | 字母开头，字母、数字、下划线，最多 40 个字符 |
| `label` | 文本 | 是 | — | 表单上的名字 |
| `description` | 文本 | 否 | 空 | 名字下面的说明 |
| `type` | 见下表 | 是 | — | 控件和取值类型 |
| `options` | 列表 | `select` 必填 | 空 | `值` 或 `{ value, label }` |
| `min`、`max` | 数字 | 否 | 无 | 只用于 `number` |
| `default` | 对应类型 | 否 | `""` | 没填时的值 |
| `secret` | 布尔 | 否 | `false` | 加密保管，接口和页面只显示“已填 / 未填”。只能用于 `text` 和 `select`，且不能有默认值 |

| `type` | 代码里拿到什么 |
| --- | --- |
| `text` | 字符串，最多 2000 个字符 |
| `select` | 选中的 `value` |
| `number` | 数字 |
| `boolean` | `true` / `false` |
| `source-spaces` | 空间 id 数组，最多 100 个。表示使用者允许插件读哪些空间的材料 |

```yaml
settings:
  - { key: url, label: 服务地址, type: text }
  - { key: token, label: 接口密钥, type: text, secret: true }
  - key: level
    label: 提醒力度
    type: select
    options: [{ value: soft, label: 温和 }, { value: hard, label: 直接 }]
    default: soft
```

代码里用 `ctx.settings()` 读，见[服务端接口](./server-api#设置)。

## services 与 streams：常驻服务

插件需要一个长时间运行的进程（浏览器、模型、编译器）时声明 `services`。omem 在第一次用到时启动它，空闲一段时间后停掉。

| `services` 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | 文本 | 是 | — | 小写字母开头，最多 24 个字符 |
| `description` | 文本 | 否 | 空 | 显示在插件详情的“服务”里 |
| `command` | 文本 | 是 | — | 启动命令。写 `node` 时用 omem 自己的 Node |
| `args` | 文本列表 | 否 | 空 | 参数，工作目录是插件目录 |
| `env` | 键值 | 否 | 空 | 额外的环境变量，不要放密钥 |
| `idleMinutes` | 1–1440 | 否 | `10` | 空闲多久停掉 |
| `startTimeoutSeconds` | 1–300 | 否 | `20` | 启动后多久没应答算失败 |

| `streams` 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | 文本 | 是 | — | 页面里 `omem.stream(name)` 用的名字 |
| `description` | 文本 | 否 | 空 | 说明 |
| `service` | 文本 | 是 | — | 接到哪个服务，必须在 `services` 里 |
| `path` | 文本 | 否 | `/` | 服务上的 WebSocket 路径 |

```yaml
services:
  - { name: board, description: 白板服务, command: node, args: [service.mjs], idleMinutes: 5 }
streams:
  - { name: live, service: board, path: /live }
```

服务怎么写见[常驻服务](./server-api#常驻服务)。

## connectors：用到哪些平台的连接

插件的工具要以使用者的身份访问某个平台时，把平台写在这里。

```yaml
connectors:
  - { provider: connect-github, features: [issues] }
```

- **没列的平台取不到连接**：`ctx.connection()` 在扩展点的回调里只认这里列出的，否则报“连接未获授权”。
- **页面会提示去连接**：打开插件页的人没连这个平台，或缺少 `features` 里的能力时，页面上方出现去账号页连接的提示。
- **平台 id**：内置“连接平台”插件提供的平台写成 `connect-<平台>`；自己注册的写连接器的 id。

这一项和权限里的 `permissions.connectors` 不同：后者声明的是插件**自己注册**了哪些连接器。

## backends：AI 后端

把一个支持 ACP 的命令行程序加到 omem 的 AI 后端列表里。最多 20 个，公开名字是 `<插件 id>:<id>`。需要使用者确认信任。

```yaml
backends:
  - id: echo
    name: 示例回声后端
    command: echo-agent
    args: [acp]
    env: [ECHO_TOKEN]              # 只写变量名
    egressHosts: [api.example.com]
    account:
      owns: [.echo-agent/auth.json]
      login: { args: [login], url: "https://\\S+" }
      status: { args: [whoami] }
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id`、`name`、`command` | 是 | 短名（小写字母、数字、连字符，最多 48 字符）、显示名、启动命令 |
| `args` | 否 | 启动参数 |
| `env` | 否 | 要传给它的环境变量名 |
| `npm`、`install` | 否 | 从哪个 npm 包装、装不上时给人看的安装说明 |
| `model`、`effort` | 否 | 默认模型和思考档位 |
| `archiveArgs` | 否 | 归档会话时用的参数 |
| `sessionHistory` | 否 | `{ format: codex-rollout, root, env? }`，会话历史在哪，供 omem 读用量 |
| `launchConfig` | 否 | `{ env, model?, effort? }`，启动时经一个环境变量传入模型配置 |
| `skills` | 否 | `{ read: [目录], write: 目录 }`，它从哪些目录读技能、omem 往哪写 |
| `egressHosts` | 否 | 沙箱里要放行的域名 |
| `memberModelSource` | 否 | 成员的模型来自哪个凭据的 `modelSource`，见[统一凭据](./extensions#统一凭据-credential) |
| `quota` | 否 | 怎么查额度，见下 |
| `account` | 否 | 成员各自登录时怎么隔离账号，见下 |

### 查额度：quota

`quota` 是一条命令，20 秒内在标准输出打印 JSON，最多 1 MiB：

```json
{ "plan": "pro", "windows": [{ "name": "5 小时", "usedPercent": 42, "windowMinutes": 300, "resetsAt": "2026-12-25T18:00:00Z" }] }
```

| 字段 | 说明 |
| --- | --- |
| `command`、`args` | 要运行的命令 |
| `soft` | 只当参考，用满了也继续派活 |
| `skipLoadAbove` | 负载超过它就跳过这个模型，不到时照常用 |
| `mapping` | 命令打印的是别的结构时，用路径数组指出各值在哪：`items`、`model`、`usedPercent`、`resetsAt`，以及 `resetUnit`（`seconds` 默认、`milliseconds`、`iso`）、`windowMinutes`、`loadPercent`、`queueSize`、`outQpm`、`totalQpm`。不报额度的后端可以只写负载：`items`、`model`、`loadPercent` |

### 成员账号：account

| 字段 | 说明 |
| --- | --- |
| `owns` | 必填，1–20 项。属于账号的文件，相对用户主目录 |
| `env` | 指向账号目录的环境变量，每人展开成自己的 |
| `dirs`、`mounts` | 启动前要建的目录、要只读挂入沙箱的目录 |
| `cli` | 登录和查状态用的命令，不写用 `command` |
| `login` | `{ args, url, code?, input?, qrArgs?, timeoutMs? }`。`url`、`code` 是正则，从输出里找授权链接和验证码 |
| `status`、`logout` | `{ args, user? }` 和 `{ args }` |
| `tokenEnv` | 用令牌登录时放进哪个环境变量 |

`memberBackends` 和 `backends` 写法一样，但每项必须写 `memberModelSource`，用于只给成员用的后端。

## cloudIdentity：云端机器上的登录

让云端环境里的命令行能认出“是谁在用”。字段：`command`（一行，最多 2000 字符，打印短期令牌）、`authenticator`（以 `<插件 id>-` 开头，并列在 `permissions.authenticators` 里）、`commands`（可选，最多 50 个允许的命令）。

## scenario：场景包依赖

```yaml
scenario:
  preset: preset.json                 # 只能是包根的这个文件
  requires:
    modules: [flows, coding]
    context: [pages, items]
```

`preset.json` 的内容固定为 `{ "schemaVersion": 1, "presetId": "<内置预设 id>" }`。安装时只提示缺什么、建议哪个预设，不会替使用者打开功能或应用预设。

## permissions：代码会做的事

使用者在点“信任并运行”之前，看到的就是这一段。代码注册了没声明的东西时，加载直接失败，数据目录里的插件还会同时失去信任。

### 基本权限

| 字段 | 类型 | 声明什么 | 对应的代码 |
| --- | --- | --- | --- |
| `write` | 布尔 | 有会写入的工具 | `api.tool({ write: true })` |
| `connectors` | id 列表 | 自己注册的连接器 | `api.connector` |
| `platforms` | id 列表 | 给哪些连接器加平台包 | `api.platform` |
| `authenticators` | id 列表 | 自己注册的令牌识别 | `api.authenticator` |
| `agentLogin` | 后端 id 列表 | 给哪些 AI 后端加登录方式 | `api.agentLogin` |
| `credential` | 布尔 | 管理每个人的统一凭据 | `api.credential` |

### 扩展点权限

| 字段 | 类型 | 对应的代码 |
| --- | --- | --- |
| `sourceParser` | 布尔 | `api.sourceParser` |
| `wikiPageKind` | 布尔 | `api.wikiPageKind` |
| `retriever`、`reranker`、`embedder` | 布尔 | 同名方法。向量服务会收到材料正文 |
| `itemProvider`、`reviewProvider` | 布尔 | 同名方法 |
| `metricProvider`、`ciProvider`、`deviceProvider` | 布尔 | 同名方法 |
| `flow` | `{ signal?, run?, gate? }`，严格 | `api.flowSignal`、`api.stageRunner`、`api.stageGate` |
| `notify` | `{ deliver, ask }`，默认都关 | `api.notifier`。没有 `ask` 时只收通知，收不到提问和审批 |

### 数据权限

**`events`**：要订阅的事件列表，可选 `item.status`、`item.created`、`review.finished`、`finding.decision`、`finding.resolution`、`finding.thread`。使用者还要给空间授权，见[订阅事项与评审事件](./events#订阅事项与评审事件)。

**`material`**（严格）：处理进入 omem 的材料，三项都至少写一个。

| 字段 | 可选值 |
| --- | --- |
| `kinds` | `chat` 聊天、`doc` 文档、`web` 网页、`event` 日程、`meeting` 会议、`note` 笔记 |
| `moments` | `collect` 存下来之前、`share` 移到团队空间之前 |
| `can` | `skip` 不收、`store` 只存不整理、`scope` 改给谁看、`redact` 打码、`text` 换掉正文、`tags` 贴标签 |

**`telemetry`**（严格）：收取运行数据。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `events` | 必填 | `run`、`tool`、`usage`、`error`、`health`、`audit`、`notify`、`content`，至少一个 |
| `level` | `metrics` | 最高到哪一级：`metrics`、`meta`、`content` |
| `content` | 空 | `session`、`tool-io`、`messages`。要内容时 `level` 必须是 `content`，并至少写一类 |
| `members` | `false` | 要不要成员的运行 |
| `sendsTo` | 空 | 数据发到哪：`http(s)` 地址，或 `setting:<设置键>` 指向一个非密钥的文本设置 |

```yaml
settings:
  - { key: url, label: 接收地址, type: text }
permissions:
  write: true
  connectors: [habits-cloud]
  sourceParser: true
  flow: { signal: true, gate: true }
  notify: { deliver: true, ask: false }
  events: [item.status]
  telemetry:
    events: [run, error]
    level: meta
    sendsTo: ["setting:url"]
```

### 不需要声明的

工具（只读）、对象、回调、内容块、插槽、常驻服务、聊天渠道和需求定级不用在 `permissions` 里写。它们会在代码运行后出现在插件详情里。

## 什么情况需要使用者信任

清单里出现下面任何一项，或目录里有 `server.ts` / `server.js` / `server.mjs`，就要先点“信任并运行”：

- `server`
- `services`
- `backends`、`memberBackends`
- 带 `command` 的 `mcp`

信任之前，档案、技能、页面这些静态内容已经可用，代码和命令不会执行。详见[信任与隔离](./publish#信任)。
