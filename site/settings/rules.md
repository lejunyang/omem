# 深度定制：规则与判断方案

两种办法让 omem 按你的意思办事：

- **规则**：遇到什么情况就做什么，由你写清触发、条件和动作。
- **判断方案**：助手每次先答几道“是 / 否”题，再定要不要来问你、要不要读、要不要提醒。你可以加题、改问法。

规则能做哪些事、每一步看到什么，见[规则](../features/rules)。这一页写全部字段、完整例子和怎么验证。成员[给自己写的规则](../features/rules#成员给自己写规则)字段相同，能用的触发和动作少一些。

## 装好后通常要设的

不设也能用。第一次用规则，按这个顺序最省事：

1. 对助手说一句话，例如“值班群里我被 `@` 就把机器人拉进去”。它起草好，发卡片让你核对。
2. 在 **规则** 页打开这条，点 **用最近的消息试一试**，看哪些消息会命中。
3. 确认没有误伤，再打开启用开关。

规则的两个次数上限在[代你回复](./reply#快速通道和规则次数)里改：每条规则每天最多“帮你回复” 30 次，每小时最多请模型判断 60 次。

## 常用调整

### 规则由哪几部分组成

| 部分 | 填什么 |
| --- | --- |
| **规则原话** | 一句话说明。条件和动作可以从它重新生成，请模型判断时也按它判 |
| **所属空间** | 规则放在哪个空间，默认全局 |
| **什么时候看** | 触发方式，见[下面](#什么时候触发) |
| **满足什么** | 条件，以及由代码还是模型判断 |
| **做什么** | 一到八个动作，按顺序执行 |

条件由谁判断，有三种：

| 选项 | 怎么判 | 适合 |
| --- | --- | --- |
| **按条件**（`code`，默认） | 只比对字段，不用模型 | 说得清的：群名、发送人、关键词 |
| 条件 + AI 确认（`code+ai`） | 条件先过一遍，命中的再问模型 | 关键词能圈个大概，但会误伤 |
| 交给 AI 判断（`ai`） | 模型照规则原话判 | 写不成条件的 |

后两种还能选用哪个模型：**决策模型优先**（`decision`，默认）又快又省，没配时改用通用模型。**通用模型**（`general`）会读完整的规则和讨论，并写出理由。

### 什么时候触发

| 触发 | 键 | 要填的 |
| --- | --- | --- |
| **新消息** | `message` | 每条消息，或每个群只一次 |
| **第一次看到的群** | `chat-new` | |
| **有人进群** | `member-added` | 页面上没有，见[下面](#只能对助手说的两种)。只看绑了访客档案，或近 7 天有访客档案答过的群 |
| **定时** | `schedule` | 五段 cron |
| **会议** | `meeting` | 我入会时 / 群里有人发起时 / 两种都算 |
| **文档变化** | `doc` | 文档链接，一行一个，最多 200 个。不填看机器人订阅的全部文档 |
| **对象状态变化** | `object` | 哪种对象、哪些变化、变成什么状态。要有提供对象的插件 |
| **omem 里发生的事** | `omem` | 至少选一种，见[下面](#omem-自己的事) |

#### 等一等、有人回了就不做

只有新消息触发的规则能设：

- **命中后等几分钟再处理**：0–1440。用来做“十分钟没人理才处理”。
- **我已在这段讨论里就跳过**：你在话题里，或半小时内在群里说过话。
- **已有人回复就跳过**。
- **快速检查（每分钟）**：每分钟用你的身份搜一次 `@` 你的消息和私聊，不等平常每 10 分钟一次的采集。

#### 按时间触发

cron 依次是分、时、日、月、周，按[时区设置](./schedules#时区)算。`0 9 * * 1-5` 是工作日早上 9 点，`0 16 * * 5` 是每周五 16 点。定时规则没有消息可看，不能填条件里的消息字段，也不能用转发、拉机器人进群这类要有群的动作。

#### omem 自己的事

| 键 | 什么时候 | 键 | 什么时候 |
| --- | --- | --- | --- |
| `run.done` | 运行结束 | `ask.expired` | 提问失效 |
| `run.failed` | 运行失败 | `item.created` | 新事项 |
| `review.done` | 评审结束 | `item.status` | 事项状态变了 |
| `code.applied` | 编码交办已应用 | `flow.stage` | 流程阶段变了 |
| `code.discarded` | 编码交办已丢弃 | `plugin.signal` | 插件发了信号 |
| `ask.answered` | 提问被回答 | `browser.watch.changed` | 盯的网页变了 |
| `metric.crossed` | 工作指标越过门槛 | `metric.back` | 工作指标回到门槛内 |

这类规则自己起的运行，不会再叫醒这类规则。

### 条件

页面上一行一个条件，选字段、比法和值，可以选“都满足”“满足一个”或“不满足”。每种触发只能用自己的字段。

| 比法 | 键 | 值 |
| --- | --- | --- |
| 是 | `equals` | 文字 |
| 包含 | `contains` | 文字 |
| 开头是、结尾是 | `startsWith`、`endsWith` | 文字 |
| 匹配正则 | `matches` | 正则表达式 |
| 是其中之一 | `in` | 几个值 |
| 为 | `is` | `true` 或 `false` |
| ≥、≤ | `gte`、`lte` | 数字，写成文字，如 `"3"` |

都不区分大小写。

::: details 消息、进群和会议的字段
| 字段 | 是什么 |
| --- | --- |
| `chat.id`、`chat.name` | 会话 id、群名 |
| `chat.kind` | `group` 群 / `p2p` 私聊 |
| `chat.event` | 群变化：`updated` / `disbanded` / `member-added` |
| `chat.bots`、`chat.hasOwnBot` | 群里的机器人名字；有没有 omem 自己的机器人 |
| `chat.users` | 群里有几个 omem 用户，含你。数不出来时不命中 |
| `sender.name`、`sender.email` | 发送人 |
| `sender.kind` | `owner` 你 / `user` 其他人 / `bot` 机器人 |
| `sender.guest` | 发送人是访客 |
| `member.name`、`member.kind` | 进群的人；`owner` / `user` 成员 / `guest` 访客。只有“有人进群”能用 |
| `message.text`、`message.type` | 内容；`text` / `post` / `interactive` 卡片 / `image` / `file` |
| `message.mentionsOwner`、`message.mentionsBot` | `@` 了你、`@` 了机器人 |
| `message.inTopic` | 在话题里 |
| `message.cardTitle`、`message.labels` | 卡片标题、消息上的标签 |
| `meeting.title`、`meeting.no` | 会议标题、9 位会议号 |
| `meeting.participants`、`meeting.participantCount` | 会里的人、人数（不算机器人） |
| `meeting.invitedCount`、`meeting.host` | 邀请了几人、主持人 |
| `meeting.chat`、`meeting.startedBy` | 在哪个群发起、谁发起的 |
| `meeting.ownerIn` | 你在会上 |
:::

::: details 文档和对象的字段
| 字段 | 是什么 |
| --- | --- |
| `doc.title`、`doc.url` | 标题、链接 |
| `doc.type` | `docx` 文档 / `sheet` 电子表格 / `bitable` 多维表格 |
| `doc.location`、`doc.space` | 在哪个目录、存在 omem 的哪个空间 |
| `change.kind` | `edit` 编辑 / `comment` 评论 / `record` 记录 / `field` 字段 |
| `change.text`、`change.added` | 变化的内容、新增的文字 |
| `change.sheet`、`change.row` | 工作表名、行号，表头是第 1 行 |
| `change.tableId`、`change.recordId` | 多维表格的数据表、记录 |
| `change.action` | `added` 新增 / `edited` 修改 / `deleted` 删除，电子表格只有前两种 |
| `change.editor`、`change.editorEmail`、`change.editorId` | 谁改的 |
| `change.byOwner` | 是你改的 |
| `change.mentions`、`change.mentionsOwner`、`change.mentionsBot` | 这次变化 `@` 了谁 |
| `object.kind`、`object.title`、`object.link` | 对象类型，例如 `github:pull-request`；标题、链接 |
| `object.status`、`object.from` | 新状态、原来的状态 |
| `object.change`、`object.note` | `status` / `updated` / `new`；插件给的一句说明 |
| `object.items` | 关联的事项标题 |
:::

::: details omem 事件的字段
| 字段 | 是什么 |
| --- | --- |
| `omem.type`、`omem.title`、`omem.text` | 哪种事、标题、内容 |
| `omem.kind`、`omem.profile` | 运行或事项的类型、用的 Agent 档案 |
| `omem.space`、`omem.via` | 空间、怎么来的（`chat` / `rule` / `schedule` / `flow`…） |
| `omem.status`、`omem.from` | 新状态、原来的状态 |
| `omem.item`、`omem.flow`、`omem.stage` | 事项标题、流程 id、阶段 id |
| `omem.repo`、`omem.branch`、`omem.plugin` | 仓库、分支、插件 id |
| `omem.newFindings`、`omem.fixed`、`omem.still` | 评审的新问题、已修、仍在的条数 |
| `omem.side`、`omem.value`、`omem.usual` | 工作指标用的：偏高 `up` 还是偏低 `down`、现在的数、平时的数。变差还是向好在 `omem.kind`（`worse` / `better`） |
| `omem.change`、`omem.dims`、`omem.day` | 比平时差百分之几（`30` 就是 30%）、按什么拆开的哪一份（如 `平台=新`）、哪天的数 |
| `omem.watchId`、`omem.label`、`omem.url`、`omem.condition`、`omem.oldText`、`omem.newText` | 盯网页用的：任务、标签、地址、你写的条件、变化前后的文字 |
:::

### 动作

| 动作 | 键 | 做什么 |
| --- | --- | --- |
| **交给 Agent** | `agent` | 让一个档案去查、去回，细项见[下一节](#交给-agent-的细项) |
| **交给访客档案** | `guest` | 访客的提问由这份档案答。页面上没有，见[下面](#只能对助手说的两种) |
| **交给关注** | `context` | 交给一个已有的关注。`adopt` 让这个群临时加入关注 |
| **持续监听这个群** | `watch` | 之后的消息也看：全部、只看 `@`，或含关键词的 |
| **建一件事项** | `create-item` | 直接建，不用模型。标题空着用触发的标题 |
| **开始流程** | `start-flow` | 按一份[流程](./flows)开始 |
| **通知我** | `notify` | 勾“紧急”夜里也推 |
| **拉机器人进群** | `invite-bot` | 只加机器人，不发消息 |
| **优先采集这个群** | `capture` | 立刻读一次，之后每次都读并整理 |
| **转发到** | `forward` | 转到指定的群、某个人，或回到触发的会话 |
| **等某个会话的新消息** | `wait-message` | 每 10 秒看一次，最多等 1–30 分钟，默认 5 |
| **延时** | `delay` | 过多久再做后面的动作，最长 7 天 |
| **模型判断** | `check` | 问一个是非题，答“否”就不做后面的 |
| **预查** | `probe` | 跑一个[预查脚本](#预查脚本)，输出交给后面的动作 |
| **执行脚本** | `script` | 跑一段你写的 Node、Python 或 Bash |
| **拉机器人入会** | `meeting-bot` | 只用于会议触发，见[会议](../features/lark-meetings#建一条会议规则) |

搭配上的限制，保存时会提醒：

- **延时和模型判断**后面必须还有动作。
- **转发、等消息、快速检查**只用于新消息。
- **文档、对象和 omem 事件**触发的规则，能用交给 Agent、交给关注、建事项、开始流程、通知、延时、模型判断、预查和脚本。
- **定时规则要把结果发出去**时，先选“发到”哪个会话。
- **只有实例主人能保存**：执行脚本、预查脚本、完全访问、转发目标和“以谁的身份运行”。
- **成员建的规则**先停用，等主人确认。

执行脚本之前谁批准：**本人**（默认）、指定的人、由模型从事件里找人，或不批准直接跑。脚本默认最长 60 秒，3 天内没人批就作废。

在[运行的沙箱](./security)里选“不能用就不启动”后，你本人在本机执行的脚本和预查也按任务清单进沙箱。无法隔离就停。定时唤醒中的预查按唤醒任务筛选。“能用就用”和“关”不改变脚本的执行方式。

### 交给 Agent 的细项

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **交给谁**<br>`spec` | **主助手**（`assistant`）或任一[档案](./agents) | |
| **在哪个空间里查资料**<br>`space` | **默认空间** / 指定一个 | 消息所在的群没归到对的空间 |
| **回复方式**<br>`reply` | **只告诉我**（`none`）/ 先给我看（`draft`）/ 直接回复（`auto`）/ 静默排查（`silent`） | 静默排查是查清了才说话 |
| **在消息下开话题**<br>`ownTopic` | 开 / **关** | 不想刷屏 |
| **隐藏思考气泡**<br>`hideThinking` | 开 / **关** | |
| **处理中再次触发时并入同一会话**<br>`merge` | **开** / 关 | 每次触发互不相干就关 |
| **连续触发怎么回**<br>`mergeReply` | **合并回复**（`combined`）/ 分别回复（`separate`） | |
| **失败时**<br>`failureTo` | **通知本人**（`owner`）/ 发到群聊（`chat`） | |
| **允许加急、允许只给部分人看**<br>`allowUrgent`、`allowPrivate` | 开 / **关** | 什么时候用，写在要求里 |
| **消息模板、文档模板**<br>`template`、`docTemplate` | **按档案的** / 指定一份 | 见[回答方式](./output) |
| **先看栏目**<br>`section` | **不指定** / Wiki 的一个栏目 | 它开头列出的材料先从这一栏里挑，最多占一半，别处的照样有 |
| **任务类别**<br>`category` | **自动** / [任务类别](./ai#任务类别) | 本人可在规则页单独指定。自动时先看档案，再按触发方式归类 |
| **指定 AI**<br>`ai` | **自动选择** / 后端、模型、思考强度 | 换类别不用指定模型。只写在要求里不会生效 |
| **完全访问**<br>`fullAccess` | 开 / **关** | 命令不进沙箱、不经审批。只给你信得过的触发 |
| **以谁的身份运行**<br>`runAs`、`runAsAnyone` | **本人** / 几位成员 / 任何同意过的成员 | 要用成员各自的登录。每人先收到卡片，同意才用 |
| **为这位成员做**<br>`runAsFor` | **关**（`owner`）/ 开（`member`） | 默认只借登录。打开后只查你和成员都能看的本地资料，命令审批和通知给成员 |
| **帮你回复**<br>`firstLook`、`probes`、`firstTo` | 开 / **关** | 先跑预查，再由快模型 90 秒内看一眼 |
| **接手访客会话**<br>`handover` | 新开会话 / 接着原会话 | 只用于成员进群的交接，页面上没有 |
| **交给它的要求**<br>`task` | 文字 | 触发的消息会自动附上，不用抄 |

#### 只能对助手说的两种

网页的规则表单里没有“有人进群”和“交给访客档案”。对助手说，或写进[文件](#把规则写成文件)：

```yaml
name: 成员进群就交接
description: 访客档案答过的群里进来了成员，把问过的和答过的交给主助手接着处理
trigger:
  event: member-added
conditions:
  all:
    - { field: member.kind, op: in, value: [owner, user] }
    - { field: chat.name, op: contains, value: 示例商城答疑 }
judge: code
actions:
  - type: agent
    spec: assistant
    handover: { thread: new }
    reply: draft
```

`handover` 写 `true` 或 `{ thread: new }` 是新开会话，`{ thread: continue }` 是接着访客那段会话。不写 `reply` 时先给你看。给一批群选访客档案的例子见[用规则选群](../features/lark-groups#用规则选群)。

### 预查脚本

位置：**规则 → 预查**。预查是只读的小脚本，几秒内查到事实，交给快模型或后面的动作。只有实例主人能保存，助手可以把写好的代码发卡片给你。只在当前会话[临时观测](../features/collaboration#用脚本盯着一个数)的脚本不进预查库，无需确认保存。

| 填什么 | 限制 |
| --- | --- |
| **名字** | 40 字，文字、数字、`_`、`.`、`-` |
| **说明** | 200 字。写查什么、输出什么，快模型靠它看懂结果 |
| **什么消息才跑** | 正则，500 字，默认不区分大小写。不填就每条都跑 |
| **代码** | Node、Python 或 Bash，5 万字以内 |
| **最长** | 1–120 秒，默认 **20** |
| **输出直接发出，不过模型** | 默认关。只给输出本身就是答案的打开 |

把“预查”放在“交给 Agent”前面，消息正文匹配时先查，查完或超时后再交给助手。多条消息一起处理时，每条都带上自己的结果。以后修改库里的同名脚本，规则会用新版。

脚本能读到：

| 从哪读 | 内容 |
| --- | --- |
| 标准输入、`OMEM_EVENT` | 触发的事件，JSON |
| `OMEM_CAPTURES` | 正则捕获到的，JSON。`"0"` 是整段，`"1"` 起是分组，命名组按名字 |
| `OMEM_PROBE` | 这个预查的名字 |

例子：从消息里取订单号，查一个本机接口。正则写 `订单号[:：]?\s*(\d{8,})`，语言选 Node：

```js
const captures = JSON.parse(process.env.OMEM_CAPTURES ?? "{}");
const id = captures["1"];
const res = await fetch(`http://localhost:8080/orders/${encodeURIComponent(id)}`);
if (!res.ok) {
  console.error(`查询失败：HTTP ${res.status}`);
  process.exit(1);
}
const order = await res.json();
console.log(`订单 ${id}：${order.status}，最后更新 ${order.updatedAt}`);
```

- **打印的就是结果**，交给后面时截到 4000 字。退出码不是 0 算失败，失败和超时都不挡后面的步骤。
- **拿不到 omem 的密钥**。在沙箱里，脚本也不带主目录的历史改动和另批的目录。要用登录，请调用已登记的命令。
- **存之前先试跑**：编辑页下面贴一条示例消息点“试跑”，会真的在这台机器上执行一次。

<Shot src="probes" caption="预查库：左边是清单，右边写正则和代码，下面贴一条消息就能试跑" />

### 试一试和新旧对比

- **用最近的消息试一试**：拿最近三天采集到的消息判一遍，只看不做。用模型判断的规则，勾“请模型判断”会抽 5 条。
- **和已保存的版本对比**：改了一条已保存的新消息规则后出现。它列出只有旧版命中、只有新版命中、都命中但原因或动作变了、没判出来的。勾“抽几条请模型判断”，最多抽 5 条消息、判断 10 次。

两样都不发消息、不建事项，也不通知人。

### 先试试只记不发

想看“它会怎么回”，又不想真的发出去，用 **持续跟进** 的规则。在规则页点 **新建持续跟进的规则**，把“这一次的群里”选成 **只记不发**。

它照常调查，把想回的话记下来。这一次结束后和真人的答复对照，标出答对、答错还是不该答。看着放心了，再换成“先给我看”或“直接发”。

| 设置 | 能选什么（默认加粗） |
| --- | --- |
| **这一次的群里** | **不发** / 只记不发 / 先给我看 / 直接发 |
| **同时进行** | 1–50 回，**3** |
| **每天新开** | 1–100 回，**12** |
| **每一回先盯** | 最多 30 天，**240 分钟**。每来一条相关信号就顺延 |

<Shot src="situation-rule" caption="持续跟进的规则：写清在意什么，再选群里怎么回和各种上限" />

普通规则没有“只记不发”，可以先把回复方式设成“先给我看”。

## 判断方案

位置：**设置 → AI → 后端与模型 → 决策 → 判断方案**。成员在自己的 **账号页 → 判断方案** 里改自己的。要先[配好决策模型](./ai#决策模型)。

### 能改哪几处

| 判断 | 几种结论 | 能按谁改 |
| --- | --- | --- |
| **下一步要不要来问你** | 只记着 / 发卡问你 | 全局、成员 |
| **要不要替你建事项** | 不建 / 助手先自己跟着 / 直接建 | 全局、成员 |
| **事项有新动静要不要跟进** | 不跟进 / 跟进 | 全局、成员 |
| **会议结果要不要记到事项上** | 留在纪要里 / 记到事项上 | 全局、成员 |
| **后台通知要不要推给你** | 只留在网页 / 推给你 | 只有全局 |
| **有人找你时怎么处理** | 不用管 / 简短提醒 / 先查再告诉你 | 全局、某个群、成员 |
| **群里的新消息要不要细读** | 只存着 / 细读 | 全局、某个群、成员 |
| **要细读的这批主要说什么** | 闲聊或已知的 / 新事实 / 决定或进展 / 要办的事 / 更正 | 全局、某个群、成员 |
| **要不要起一次巡检** | 不巡检 / 巡检一次 | 全局、某个群、成员 |
| **文档要不要移到团队空间** | 留在个人空间 / 移过去 | 全局、某个空间、成员 |

几层叠着用：先是全局的，再加上这个群或空间的，最后是成员自己的。

### 加一道题

1. 选一处判断，再选改全局、某个群、某个空间，还是自己的。
2. 点 **加一道题**，写一个能用“是 / 否”回答的问句，最多 400 字。
3. 选 **答是就** 怎么办。“文档要不要移到团队空间”不用选，答“是”就留在个人空间。
4. 写 **为什么改**，必填。
5. 点 **先看影响**，它拿最近 7 天的真实判断重算，说出多少件会从哪种变成哪种。满意再保存，立刻生效。文档那一处没有这一步。

问题写得具体，判得就准：

| 写得不好 | 写得好 |
| --- | --- |
| 这件事重要吗？ | 对方是不是在等本人今天给答复？ |
| 是不是噪音？ | 新内容是不是只有机器人的构建通知？ |
| 要不要打扰我？ | 是不是在问要不要改本人的汇报文档？ |

不想自己写，就跟助手说“以后别再问我要不要改汇报文档”，它会替你加题。

### 还能改什么

| 能改的 | 怎么改 |
| --- | --- |
| **改问法** | 点题目上的“改”。加的题最多 400 字，主问题最多 2000 字。主问题的几种结论，名字和先后固定，说明可以改 |
| **停用、恢复** | 内置题和加的题都能停用，至少留一道，最多 8 道。主问题不能停用 |
| **锁住** | 主人锁住的题，成员不能停用或改 |
| **怎么合起来算** | 只有“要不要细读”和“要不要巡检”能改，见下表 |
| **门槛** | 同上。文档那一处的门槛只能在全局改。有主问题的几处，到[决策门槛](./ai#决策门槛)里改；成员能给自己另定，见下一节 |
| **权重** | 只有按权重计分时有，不填是 1 |
| **给模型的背景** | “要不要细读”和“要不要巡检”能改每块最多带几个字，合计不超过 4000。写着“不限”的整块都给 |

三种合法：

| 选项 | 键 | 什么时候算“是” |
| --- | --- | --- |
| **任一题为是就做** | `any` | 有一道答“是”就算。拿不准的也算“是” |
| **每题都是才做** | `all` | 每道都有把握答“是” |
| **按权重计分** | `score` | 每题答“是”的概率乘权重，加起来到门槛 |

有主问题的几处，先由主问题定结论，再看你加的题。加的题有把握答“是”，就按它选的结论办。几道题都答“是”又不一样，取更不容易漏的那种。

成员能加题、改和停用没锁的题，不能改合法和背景字数。

### 成员给自己定门槛

每个人想被打扰的程度不一样。成员在 **账号页 → 判断方案** 里打开一处判断，能看到一行“把握”：有多大把握才照做，写着默认是多少。填 0.5–0.99 的数，立刻生效，只影响替他做的判断；点 **恢复默认** 就继续跟着全局走。

<Shot src="account-thresholds" caption="小林的账号页：有人找他时，有多大把握不用管才不提醒，旁边是按他自己的记录算的建议" />

- **能定的有六处**：有人找你时怎么处理、能不能直接答复、事项有新动静要不要跟进、下一步要不要来问你、要不要替你建事项、你盯着的群要不要看。
- **没在替他判的不列**：“有人找你”没打开、或者主人收回了，就没有那一行，以前设过的数也不起作用。盯着的群自己选过“挑的门槛”的，按那个关注的来。
- **建议只看他自己的记录**：“有人找你”这一处，最近 30 天有 20 条以上看得出对错的，才给一个建议数；不够时写还差几条。别处事后看不出对错，没有建议。

主人改了全局的门槛，没自己设过的成员跟着变，设过的不变。

### 改错了怎么办

页面最下面的 **修改记录** 留着最近 20 版，写着谁改的、改了什么、为什么。当前这一版在 7 天内可以点 **撤回**。停用的题点 **恢复** 就回来。

它没有对应的配置文件，在网页改，或让助手改。

## 深度定制

### 把规则写成文件

规则平时在网页上改，没有单独的 YAML 编辑器。要用文件管理，或发给同事，就把它放进一个场景包：

```text
my-rules/
├── plugin.yaml
└── rules/
    └── night-alert.yaml
```

`plugin.yaml` 列出要带哪几条，写文件名，不带后缀：

```yaml
id: myrules
name: 值班规则
description: 夜里的报警先查再说
rules: [night-alert]
```

装上：

```bash
omem plugin install ./my-rules
```

重启后规则出现在规则页，**停用着**，等你核对后打开。几点要知道：

- **只导入一次**。之后改文件不会改到已经导入的规则，在网页上改。
- **带脚本或转发的规则装不上**，这两种只能在网页上存。
- **这几项会去掉**：指定的 AI、完全访问、发到哪个会话，和对方没有的空间。定时规则的“直接回复”和“先给我看”改成“只告诉我”。
- 已经在网页上调好的规则，用 **设置 → 系统 → 插件 → 打成场景包** 导出，不用手写。

### 例一：报警来了先查，查清了再说

```yaml
name: 报警先查再说
description: 值班群里报警机器人发了带“严重”的卡片时，先查原因，查清了在话题里说，没查清就不出声
trigger:
  event: message
  waitMinutes: 5
  unless: [owner-engaged, answered]
conditions:
  all:
    - { field: chat.name, op: contains, value: 示例商城值班 }
    - { field: sender.kind, op: equals, value: bot }
    - any:
        - { field: message.cardTitle, op: contains, value: 严重 }
        - { field: message.text, op: matches, value: 'P[01]\b' }
    - not: { field: message.text, op: contains, value: 已恢复 }
judge: code
actions:
  - type: agent
    spec: assistant
    reply: silent
    ownTopic: true
    template: alert
    merge: true
    mergeReply: combined
    task: 查这个报警影响了谁、现在好了没有、要不要人处理。最近一小时发过同样的，就说明是第几次。
```

命中后等 5 分钟，你或别人已经在处理就跳过。一阵报警连着来，合到同一次调查里回一条。

### 例二：每周五汇总

```yaml
name: 周五汇总项目 A
description: 每周五下午四点汇总项目 A 这周的变化和下周要做的
trigger:
  event: schedule
  cron: '0 16 * * 5'
judge: code
actions:
  - type: agent
    spec: assistant
    reply: none
    hideThinking: true
    task: 汇总项目 A 这周的变化、没定的问题和下周到期的事，每条附来源。没有变化就只说没有变化。
```

要发到群里，导入后在网页上选“直接回复”，再选发到哪个会话。

### 例三：表格新增一行就建事项

```yaml
name: 缺陷表新增一行
description: 缺陷登记表里别人新增了一行，且这次变化提到我时，建一件事项
trigger:
  event: doc
  docs:
    - https://tenant.larkoffice.com/sheets/shtcnExample
  pollMinutes: 30
conditions:
  all:
    - { field: change.action, op: equals, value: added }
    - { field: change.byOwner, op: is, value: false }
    - { field: change.sheet, op: equals, value: 缺陷 }
judge: code+ai
judgeWith: decision
actions:
  - type: create-item
    title: ''
  - type: notify
    urgent: false
```

机器人订阅不了这篇文档时，每 30 分钟用你的登录查一次。

### 例四：合并请求被关掉

```yaml
name: 合并请求被关掉
description: 事项上挂的 GitHub 合并请求没合并就被关掉时通知我
trigger:
  event: object
  objectKind: github:pull-request
  objectStatuses: [closed]
judge: code
actions:
  - type: notify
```

要先启用提供这种对象的插件。

### 全部字段

| 字段 | 填什么 |
| --- | --- |
| `name` | 60 字以内 |
| `description` | 规则原话，2000 字以内，必填 |
| `spaceId` | 所属空间，不写是全局 |
| `trigger.event` | [触发方式](#什么时候触发)的键，默认 `message` |
| `trigger.once` | **`event`** 每条消息 / `chat` 每个群一次 |
| `trigger.waitMinutes` | 0–1440，默认 0 |
| `trigger.unless` | `owner-engaged`、`answered` |
| `trigger.fast` | 每分钟检查 |
| `trigger.cron` | 定时表达式 |
| `trigger.meetingFrom` | **`joined`** / `group` / `both` |
| `trigger.docs`、`pollMinutes` | 文档链接；订阅不了时隔几分钟查，5–1440 |
| `trigger.objectKind`、`objectStatuses`、`objectChanges` | 对象类型；变成哪些状态；`status`（默认）/ `updated` / `new` |
| `trigger.omemTypes` | [omem 自己的事](#omem-自己的事)的键 |
| `conditions` | 一个条件，或 `all`、`any`、`not` 套起来 |
| `judge`、`judgeWith` | **`code`** / `ai` / `code+ai`；**`decision`** / `general` |
| `actions` | 1–8 个，每个写 `type` 和它的细项 |

各个动作除 `type` 以外能写的：

| 动作 | 字段 |
| --- | --- |
| `guest` | `spec` |
| `context` | `context`（关注的 id）、`adopt` |
| `watch` | `spec`、`on: all / mention / keyword`、`pattern`、`reply: none / draft / auto` |
| `create-item` | `title`、`owner` |
| `start-flow` | `flow` |
| `notify` | `urgent` |
| `wait-message` | `chatId`、`minutes`、`contains`、`matches`、`onTimeout: notify / none` |
| `delay` | `minutes` |
| `check` | `question`，2000 字以内 |
| `probe` | `name` |

### 规则包

名字像，管的是另一件事：**规则包**是一组操作审批规则，定命令、网络请求、文件和工具调用要不要拦，和这一页的规则无关。写法见[自己写规则包](./security#自己写规则包)。

### 整个关掉

规则模块可以关：`omem modules disable rules`，或在 **设置 → 系统 → 预设与模块** 里关。关掉后任务规则都不跑，操作审批和通知过滤不受影响。

## 相关功能

- [规则](../features/rules)：能做什么、怎么避免打扰人
- [群里的协作](../features/lark-groups)：关注、持续跟进、访客档案
- [定时任务](./schedules)：定时规则也列在那里
- [决策模型](./ai#决策模型)：判断方案用哪个模型、门槛多少
- [事项流程](./flows)：一类事要走几个阶段时用它
