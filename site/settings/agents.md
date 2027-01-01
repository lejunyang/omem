# 深度定制：Agent 档案与技能

这一页讲怎么自己定义一个专门的处理者（Agent 档案）、怎么把做法存成技能，以及怎么调整 omem 内置的角色。它们各自解决什么问题、怎么用，见 [Agent 与技能](../features/agents)。

三样东西都在网页的 **Agent** 页改，也都是知识库里的文件。知识库是 Git 仓库，每次改动都有历史。

| 东西 | 文件 | 什么时候用 |
| --- | --- | --- |
| **Agent 档案** | `library/_agents/<名称>.md` | 一类事要固定的身份、工具和 AI |
| **技能** | `library/_skills/<名称>/SKILL.md` | 一套做法要给几个 Agent 反复用 |
| **内置角色的改动** | `library/_roles/` | omem 自带的角色不太合你的习惯 |

Agent 页顶上有五个标签：**Agent 档案**、**技能**、**回答方式**、**MCP**、**评审**。回答方式见[输出与模板](./output)，评审见[编码与评审](./coding)。

## 装好后通常要设的

默认就能用，不建任何档案，主助手和内置角色也会照常工作。出现下面的情况再动：

- 某类任务总要交代同样的背景和要求：建一个[档案](#agent-档案)。
- 同一套步骤第二次用到：存成[技能](#技能)，对助手说“把刚才的做法记成技能”就行。
- 某个内置角色跑得太多太贵，或答得不够好：给它[换模型](#给内置角色换模型)。

## 常用调整

### 新建一个档案

在 Agent 页点“新建”，或对助手说“建一个负责值班排查的 Agent，用 codex，只读”。只有**名称**、**用途**、**提示词**必填。建好以后：

| 怎么用它 | 怎么做 |
| --- | --- |
| 在聊天里交给它一件事 | `/as oncall-helper 看一下这条报警` |
| 让它接管这个会话 | `/as oncall-helper`，发 `/as off` 退出 |
| 让主助手自己挑 | 把“用途”写清楚，助手按这句话选人 |
| 某类消息来了就交给它 | 在[规则](./rules)里选它 |
| 某个群的消息都给它 | 在群里发 `/watch oncall-helper mention` |

助手自己觉得该建的档案会先存成草稿，你点“启用”或发 `/approve agent <名称>` 才生效。

### 给内置角色换模型

点开任意内置角色，“默认 AI”里选后端、模型、思考强度，留空就跟随全局。它对应 `agents.roles` 和 `agents.roleModels`：

```json
{
  "agents": {
    "roles": { "ingest": "gemini", "review-lead": "claude" },
    "roleModels": {
      "review-lead": { "claude": { "model": "opus", "effort": "high" } }
    }
  }
}
```

- **优先顺序**：这次点名的 AI，其次是角色绑定的组，再是角色自己的默认，最后是全局默认。
- **受类别规则约束**：任务类别排除了的 AI，角色设了也不会用，页面上会标出冲突。
- **一次改几个角色**：在 API key 那一页的模型旁选“用在哪些角色”。
- **整个角色用一个组**：只能改文件，写 `agents.roleGroups`，见 [AI 设置](./ai#在文件里写-ai-组)。

花钱的分配可以这样想：次数多、要求不高的（整理、分诊、摘要、巡检）用便宜快的；写 Wiki、方案、编码、评审负责人用强的；盲评（`replay-judge`、`eval-judge`）用和主助手不同家族的。

### 内置角色加减工具和技能

在角色页的“omem 工具”里勾选，点“保存工具”；技能在“挂载技能”里加。加减的部分单独记在 `library/_roles/<角色>.overlay.yaml`，不复制正文，所以 omem 更新角色后它照常跟新版，你的加减继续生效。

角色用来交结果的工具去不掉。`guest` 和 `gatekeeper` 的工具范围固定，也不能开完全访问或带 MCP 服务。

### 改写内置角色的说明

1. 点“自定义”，源码版本会复制到 `library/_roles/<角色>.md`，之后的运行用你的版本。
2. 改完点“保存”，“对比源码”能看差在哪。
3. omem 更新了这个角色时，列表里标“源码有更新”，有三种处理：

| 按钮 | 效果 | 命令行 |
| --- | --- | --- |
| **合并源码更新** | 你的改动和新版三方合并，有冲突交给模型 | `omem roles merge <角色>` |
| **正文跟随源码** | 正文回到源码版本，你加的技能和工具留着 | 无 |
| **恢复源码版本** | 去掉你的正文改动 | `omem roles reset <角色>` |

`omem roles` 列出全部角色和状态，`omem roles customize <角色>` 等于点“自定义”。有冲突的合并要“档案复盘”模块开着。

### 按分组选工具

工具按用途分组。勾分组名是整组都给，以后加进这一组的新工具自动带上；展开后去掉某个工具就是排除它。在文件里写成：

```yaml
tools: [group:read, group:wiki, -write_page, notify]
```

不填就用默认的 15 个只读工具：检索、读材料、读页面、读记忆、事项、会话和技能。写了不存在的分组会保存失败。

| 用途 | 分组 |
| --- | --- |
| **查资料** | `read` 查找与阅读材料；`web` 外部搜索；`queries` 共享查询；`usage` 运行用量；`connect` 已连接的平台 |
| **写知识** | `collect` 收进材料；`curate` 空间与材料治理；`memory` 记忆；`wiki` Wiki；`distill` 提名和核查；`learning` 学习 |
| **推进事情** | `track` 事项与需求；`flow` 流程；`lines` 共同的线；`supervise` 长任务；`study` 研究；`data` 指标；`notifications` 事项通知排查 |
| **找人和提醒** | `ask` 问人和通知；`wake` 唤醒与规则；`mentions` 有人找你；`personal-rules` 自己的提醒规则；`proposals` 提议 |
| **交给别人做** | `delegate` 交办与看运行；`skills` 技能与档案；`improve` 改进循环；`evals` 评测集 |
| **代码** | `coding` 编码交办；`git` 仓库；`design` 方案；`code-results` 截图和测试结果 |
| **飞书** | `lark-msg` 消息和卡片；`lark-docs` 文档；`lark-owner` 以本人身份读写表格任务；`lark-capture` 采集设置 |
| **浏览器和设备** | `browser` 本人的浏览器；`remote` 录制；`mock` 浏览器 Mock；`emulator` Android 模拟器；`commands` 受保护的命令 |
| **插件** | `plugins`、`github`、`github-write`、`github-ci`、`figma`、`figma-write`、`object-actions` 等，插件启用后才有内容 |
| **画图** | `media` 图片和二维码，要先配[图片模型](./ai#图片生成) |

模块关掉后，它的分组不带任何工具，档案照常能存。在 Agent 页的“按分组选择”里能看到每个工具的说明。

### MCP 服务

在 **Agent → MCP** 点“添加”，配一次，再到档案或内置角色里勾选。

| 设置 | 说明 |
| --- | --- |
| 名称 | 小写字母开头，可用数字和连字符，如 `docs-search` |
| 连接方式 | 命令（启动命令加参数）或网址 |
| 环境变量 / 请求头 | 值按密钥保存，之后不再显示；`config.json` 的 `mcp.servers` 里只有名字 |
| 只读 | 只查不写的打开它；夜间回放只会用标了只读的 |

如果提示服务已在别处修改，先核对 `config.json` 里 `mcp.servers` 对应的命令或网址。重启服务、刷新网页后再填密钥。

点“检测”能看到它带来哪些工具。只有你自己的运行会带上这些服务，访客、其他成员的运行和评审项不带。

### 完全访问

档案和内置角色都有“完全访问：命令不进沙箱、不经审批”，默认关。它放开的是后端自己的沙箱和审批，只对你自己的运行生效，只有本人能开。助手改档案时动不了这一项。整体的开关见[安全](./security)。

## 深度定制

### Agent 档案

文件是 YAML 头加正文，正文就是提示词。下面这份能直接放进 `library/_agents/oncall-helper.md`：

```markdown
---
description: 排查示例商城的线上报警，给出影响范围、原因和下一步；报警群里的消息和“看一下这个错误”交给它
group: 值班
template: alert
class: alerts
ai:
  use: [strong, "ai:codex"]
  deny: ["model:qwen"]
  strict: true
tools: [group:read, recall, remember, run_protected_command, notify, -list_conversations]
skills: [demo-shop-alerts]
space: demo-shop
spaces: [infra]
---

你负责排查示例商城的线上报警。

- 先确认影响：哪个接口、从什么时候开始、影响多少用户。
- 每个结论都带依据：查到的数、日志原文，或材料的行号。
- 查不清就写清楚还缺什么，不猜原因。
- 不自己重启服务、不改配置，需要时写明该找谁。
```

正文只写稳定的职责和工作原则，几百字以内。步骤写成技能，偏好和经验让它记成专属记忆。助手写的正文超过 4,000 字会被拒绝，你在网页上改不受限。

#### 按场景写小节

在档案正文、工作约定或自定义角色说明里，把条件紧贴在二级标题下。例如，平时回答来问的人，后台复查时只报告变化，可以共用一份档案。

```markdown
## 有人等回答
<!-- when: chat -->
先说结论，再列依据。

## 后台复查
<!-- when: background -->
和上次结果对照，只列有变化的地方。
```

没写条件的小节每次都带上。同一行的条件都要满足，分成几行 `when:` 就是任选一行。比如 `chat !awareness` 表示有人等回答，而且这一轮没带会话背景说明。

场景词写错时，保存会指出出错的小节和词，保留原文。用档案表单或原文编辑器保存，都会检查工具分组和 AI 组是否存在。

#### 每个字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 文件名 | 必填 | 小写字母、数字、连字符，最多 48 个字符；不能和内置角色重名 |
| `description` | 必填 | 做什么、什么时候交给它。助手按这句挑人 |
| `status` | `active` | `draft` 是草稿，不会被用到 |
| `group` | 无 | Agent 页列表里的分组，最多 24 个字，只影响排列 |
| `template` | 问答 | 结论按哪份消息模板写，如 `alert`、`investigation`、`release-watch` |
| `docTemplate` | 不指定 | 写飞书文档、工作文件时按哪份文档模板 |
| `agent`、`model`、`effort` | 跟主助手 | 页面上的“先用”。用不了时按类别规则换 |
| `ai.use` | 不限 | 能用的组或 AI，按先后。写法同 [AI 规则](./ai#在文件里写类别规则) |
| `ai.deny` | 无 | 不用的后端、你自己登录的账号、模型系列、key 或具体 AI |
| `ai.strict` | `false` | “只用这些”：用不了时只在 `use` 里换，都不行就排队等 |
| `class` | 跟随任务来源 | 可填内置或自定义的[任务类别](./ai#任务类别)编号。规则里单独选的类别优先，档案改回自动时删去这一行 |
| `tools` | 默认只读工具 | 工具名、`group:<分组>`、`-<工具名>` |
| `writes` | `false` | 可以改工作目录里的文件 |
| `fullAccess` | `false` | 完全访问，只有本人在网页或文件里能改 |
| `space` | 无 | 它主要在哪个空间工作 |
| `spaces` | 无 | 还能读哪些空间，`["*"]` 是全部 |
| `cwd` | 空间关联的目录 | 工作目录 |
| `skills` | 无 | 常用技能，排在技能目录最前并带说明 |
| `mcpServers` | 无 | Agent → MCP 里配过的服务名 |
| `mcp` | 无 | 直接写在档案里的 MCP 服务，见下面的例子 |
| `instructions` | 无 | 工作约定，AGENTS.md 式的补充说明 |
| `cloud` | 不限 | `false` 时不派给云端后端 |
| `traits` | 无 | 目前只有 `research` 有作用：夜间回放把“查本库以外的资料”交给它 |
| `review` | 无 | 让这个档案成为一个评审项 |
| `guest` | 无 | 访客档案，见[访客档案](#访客档案) |
| `plugin` | 无 | 来自哪个插件，不用自己写 |

一个档案能用的工具和空间，还要受这次运行是为谁做的限制：为某个成员跑时，读不到这个成员没有权限的空间。

#### 写在档案里的 MCP

密钥不要写在这里，用 Agent → MCP 配。只有不带密钥的服务适合直接写：

```yaml
mcp:
  docs-search:
    command: npx
    args: ["-y", "@example/docs-mcp"]
    readOnly: true
  api-docs:
    url: https://example.com/mcp
    readOnly: true
```

#### 做成评审项

写了 `review`，它就出现在评审项里。`blocks` 是哪一级问题会拦住：`blocker`、`major`（默认）、`minor`。`when` 是给评审负责人的参考条件，不写就每次都考虑。

```yaml
review:
  label: 接口兼容
  blocks: major
  when:
    any:
      - { field: change.paths, op: contains, value: api/ }
      - { field: change.codeLines, op: gte, value: 300 }
  guide: 只看对外接口有没有不兼容的改动，内部重构不管。
```

能用的事实有 `change.lines`、`change.codeLines`、`change.files`、`change.repos`、`change.paths`、`change.checksPassed`、`task.text`，用 `all`、`any`、`not` 组合。你在评审设置里单独存过的，以那边为准。

### 访客档案

访客档案在飞书群里回答不是 omem 用户的人，能看什么、能跑什么命令、一天答几次都由它定。

<Shot src="agent-guest" caption="访客模式：声明、可用指令、提问上限、能跑的命令和谁能批准" />

```markdown
---
description: 在商家答疑群里回答不是 omem 用户的人
group: 值班
agent: codex
space: demo-shop
tools: [search, scan, read_source, list_pages, read_page, run_protected_command, list_skills, read_skill]
skills: [demo-shop-alerts]
guest:
  notice: 当前是访客模式。我会根据项目资料回答，请勿发送个人信息。
  noticeEvery: topic
  commands: [help, stop]
  perDay: 20
  perChatDay: 100
  minutes: 5
  whenMemberPresent: guest
---

你在商家答疑群里回答问题。

- 只根据能读到的资料和查到的数据回答，没有就说没有。
- 不讨论别的群、别的客户和内部人员。
- 涉及改数据的请求，说明要找值班同事处理。
```

`guest` 段每个字段的默认值，以及能跑的命令（`allow`）、查数的小助手（`lookup`）怎么写，见[访客专用档案](./reply#访客专用档案)。

- **必须遵守**：`fullAccess` 要关着，`tools` 要明确列出。浏览器、外部搜索、交办、写记忆和页面、发消息这类工具访客不能用，写了会保存失败。所以别直接写 `group:read`，它带着读会话的工具。
- **跑命令**：`tools` 里要列上 `run_protected_command`，再在 `allow` 里写放行哪些。这份名单只有本人能改。
- **让哪个群用它**：在飞书群里发 `/guest <名称>`，发 `/guest off` 清除。按群名等条件自动选，用[规则](./rules)。
- **没绑档案的群**：按[访客提问](./reply#访客提问)的默认设置回答。

### 技能

一个技能是一个目录，`SKILL.md` 必须有，其他文件可选：

```text
library/_skills/demo-shop-alerts/
├── SKILL.md
├── references/
│   └── error-codes.md
├── scripts/
│   └── check.mjs
└── browser/
    └── steps.json
```

```markdown
---
name: demo-shop-alerts
description: 排查示例商城报警的步骤。收到支付、下单接口的报警，或有人说“下不了单”时先读
---

## 先看影响

1. 确认接口、开始时间和错误码，错误码的含义见 references/error-codes.md。
2. 查同一时间有没有发布。

## 再找原因

- 支付回调失败：把这笔订单的回调都列出来，不要只看最后一次。
- 下单超时：先看库存服务的响应时间。

## 写结论

第一句写谁受影响、现在好了没有。查不到就写还没查清什么。
```

| 字段 | 说明 |
| --- | --- |
| `name` | 和目录名一样，小写字母、数字、连字符 |
| `description` | 必填。写清做什么、什么时候用，Agent 靠这句决定读不读 |
| `status` | `draft` 是停用，不出现在任何 Agent 的技能里 |
| `requires` | 要先配好的模型：`ai:image`、`ai:voice`、`ai:decision`。没配时这个技能不出现 |

从别处来的技能带着的其他字段会原样保留。附带文件在网页上能看和改的，是 2 MB 以内的 UTF-8 文本。`browser/steps.json` 是录制生成的浏览器步骤，见[浏览器扩展](../features/chrome)。

#### 谁能看到一个技能

| 做法 | 效果 |
| --- | --- |
| 什么都不设 | 所有运行的技能目录里都有 |
| 档案的 `skills`、角色的“挂载技能” | 它排在前面并带说明 |
| **设置 → 知识 → 空间** 里“这个空间的技能” | 在这个空间里的运行、改到这个仓库的编码和评审先看到它，别的空间不提供 |
| 放进分组 | 目录里只剩分组一个入口，Agent 按用途往下找 |
| 停用技能或整组 | 不再随运行提供。你仍能在技能页找到并重新启用 |

技能说明默认按相近程度带：只列名字，和当前消息相近的才附说明，要有向量模型。门槛和每次几个在 **设置 → 知识 → 检索与记忆 → 每次运行带上的经验和技能**，见[知识设置](./knowledge)。

#### 分组和用途

分组记在 `library/skill-groups.json`，不写进 `SKILL.md`。在技能页打开一个分组，能改标题、说明、开关，也能把技能移到别的分组或用途。分组的说明写成“做哪类事时该读这一组”，Agent 平时只看得到这一句。

你移动过的技能、改过的说明，后台整理不会再动。

#### 接管别的 Agent 自带的技能

在技能页的“Agent 自带的技能”里：

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 接管<br>`agentSkills.takeOver` | **关** | 把 Codex、Claude Code 等技能目录里的技能收进库，原目录只留总入口 |
| 自动整理分组<br>`agentSkills.autoOrganize` | **开** | 新来的、说明变了的，或没分组的攒到 8 个以上时，由后台角色放进分组 |
| 多久收一次<br>`agentSkills.everyMinutes` | **10** 分钟 | 只能改文件，1–1440 |
| 额外的目录<br>`agentSkills.extraDirs` | **无** | 只能改文件，最多 20 个；只从里面收，不写入 |

先点“看看会收哪些”，再开。收错了点“撤销最近一次”。命令行是 `omem skills take-over --dry-run`、`omem skills take-over --on` 和 `omem skills restore`。

#### 内置技能怎么跟新版

| 技能 | 做什么 |
| --- | --- |
| `research` | 调研：拆问题、库里和外部各查一遍、互相核对 |
| `wiki-writing` | 写 Wiki、飞书文档、报告的写法 |
| `data-sources` | 维护数据源和口径 |
| `observation-plan` | 给需求写观测计划和指标 |
| `item-follow`、`item-watch` | 精读时记下事项的变化、判断有没有新回音 |
| `assigned-sweep` | 清点指派给你、有时限的外部对象，要先启用对应的规则 |
| `conversation-review` | 回看几轮问答，找出哪里查偏了 |
| `improve-loop` | 围绕一个量得出来的目标一轮轮改 |
| `lark-messaging`、`lark-docs`、`lark-suite` | 飞书消息卡片、云文档、表格与日历等 |
| `meeting-assist` | 旁听会议时查证会上提到的点 |
| `desktop-control` | 操作桌面程序和浏览器 |
| `report-charts` | 给回答和报告配图表，标出事件和阶段 |
| `image-generation` | 画图，配了图片模型才出现 |
| `skill-from-demo`、`skill-from-recording` | 把演示或录制整理成技能 |
| `study-map`、`study-plan`、`study-trial`、`study-summary` | 研究的四个步骤 |

它们第一次启动时复制到技能库，之后按文件跟新版：

- **没人动过的文件**：直接换成新版。
- **你或助手改过的文件**：把新版合进来，保留改动；同一处两边都改了就先不动。
- **想要原样的新版**：改过的技能标着“内置·已改过”，点“换成内置新版”，旧内容留在 Git 历史里。
- **删掉的附带文件**不会再补回来。整个技能删掉，下次启动会重新放一份，不想用就停用。

#### 个人技能和提给团队

| 设置 | 默认 | 在哪改 |
| --- | --- | --- |
| 成员能不能建自己的技能<br>`members.assist` | **关** | 设置 → 渠道与协作 → 成员 → 成员的助手，可以只给某几个人开 |
| 提示该提给团队的个人技能<br>`agents.skillPromote.enabled` | **开** | 设置 → 知识 → 检索与记忆 → 每次运行带上的经验和技能 |
| 用了几次算多<br>`usedRuns` | **5** | 同上 |
| 看最近几天<br>`usedDays` | **14** | 同上 |
| 个人技能的相似度门槛<br>`alike` | **0.86** | 同上 |

成员的个人技能最多 30 个，正文 20 KB 以内，参考资料合计 200 KB 以内，只能带 `references/` 下的 Markdown。和团队技能同名时，运行用团队那份。怎么提、谁来采纳见[每个人自己的技能](../features/agents#每个人自己的技能-和它怎么变成团队的)。

### 内置角色清单

分组和 Agent 页左侧一致。某个模块关掉时，它的角色不出现。

**调研**

| 角色 | 做什么 |
| --- | --- |
| `researcher` | 调研公开资料与库内背景，写出有来源的结论和报告；`/调研` 用的就是它 |

**对话与代答**

| 角色 | 做什么 |
| --- | --- |
| `assistant` | 主助手：回答、记约定、管事项、交办 |
| `front-desk` | 助手还在忙时先回应你，把话转给正在做的那一轮 |
| `pair-scout`、`pair-checker`、`pair-watcher` | Pair 的帮查、交卷检查、盯长对话的进展 |
| `gatekeeper` | 不是 omem 用户的人 @ 机器人时，判断回答、拒绝还是不理 |
| `guest` | 在受限范围里回答访客 |
| `first-look` | 快速通道第一层，几步内给结论 |
| `mention-triage` | 有人找你时判断不用管、提醒，还是先查 |
| `listen-triage` | 一个群在几个人的关注里时，一次替他们分好 |
| `summarizer` | 会话的滚动摘要 |
| `tab-organizer` | 整理浏览器标签页 |

**事项与流程**

| 角色 | 做什么 |
| --- | --- |
| `heartbeat` | 定时巡检关注的事项和到期提醒 |
| `brief` | 简报和周报 |
| `item-follow` | 事项有新动静时记下变化，判断办完没有 |
| `flow-reconcile` | 核对流程和真实进展 |
| `commit-claim` | 把你直接做的提交挂到对应的事项上 |
| `supervisor` | 长任务跟进：派活、核验、纠偏、汇报 |
| `work-state` | 每晚整理工作近况和人物卡 |

**编码与评审**

| 角色 | 做什么 |
| --- | --- |
| `req-splitter` | 把需求拆成需求点和测试点 |
| `business-analyst` | 编码前检查：会碰到什么、以前出过什么问题 |
| `tech-designer` | 写方案，也评估别人的方案 |
| `coder` | 在独立工作区实现 |
| `coding-tour` | 写代码导读，讲清每段代码做什么、为什么 |
| `reviewer` | 功能评审 |
| `review-lead` | 评审负责人：选评审项、汇总裁决 |
| `review-business`、`review-arch`、`review-history`、`review-simplify`、`review-style` | 业务、架构、历史、精简、规范五个评审项 |

**采集与归档**

| 角色 | 做什么 |
| --- | --- |
| `ingest` | 读新材料，更新记忆、事项和页面 |
| `archivist` | 判断材料归哪个空间 |
| `archive-rule-writer` | 把你对归属的要求写成规则草稿 |
| `triager` | 给材料定关注程度 |
| `curator` | 挑出值得关注的飞书群 |
| `kb-scout` | 给飞书知识库提归属建议 |
| `note-reviewer` | 复核材料上的标注 |

**Wiki**

| 角色 | 做什么 |
| --- | --- |
| `wiki-planner`、`wiki-writer`、`wiki-organizer` | 规划目录、写页面、整理目录 |
| `wiki-gate` | 判断一页该不该单独成页 |
| `wiki-checker`、`wiki-linter` | 发布前核对、材料变了以后修正页面 |
| `distiller` | 精读材料，提炼成知识页和案例页 |
| `distill-scout`、`file-scout`、`miss-scout` | 核查口径线索、以前的工作文件、没搜到的问题 |
| `asks-writer` | 给旧页面和记忆补检索问法 |
| `tutor` | 从学习材料生成复习卡片 |

**记忆与技能**

| 角色 | 做什么 |
| --- | --- |
| `dreamer` | 夜间整理：合并记忆、处理冲突、提建议 |
| `memory-reviewer`、`memory-organizer` | 复核新记忆、整理记忆目录 |
| `skill-organizer` | 给技能分组和用途 |

**复盘与改进**

| 角色 | 做什么 |
| --- | --- |
| `coach` | 复盘档案和角色最近的工作 |
| `listen-coach` | 从关注的案例里总结经验 |
| `outcome-reviewer` | 回扫回答，判断有没有解决问题 |
| `replay-judge`、`eval-judge` | 夜间回放和评测集的盲评 |
| `eval-author` | 为[知识候选](../features/learning#固定一组题-检查知识还能不能找到)独立查证、交草稿。单独选模型后才运行，需开启评测集收题。每 24 小时最多排 3 次 |
| `ai-policy-writer` | 起草 AI 规则 |

内置插件还会带来档案，列在“来自插件”下。改插件的档案会在库里存一份你的版本，删掉就回到插件的。

## 相关功能

- [Agent 与技能](../features/agents)、[学习与进步](../features/learning)
- [AI：后端与模型](./ai)：任务类别、AI 组和限额
- [规则与判断方案](./rules)：什么消息交给哪个档案
- [回答方式与 Wiki 提纲](./output)：模板怎么写
