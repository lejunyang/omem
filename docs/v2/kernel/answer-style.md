# 回答方式：给谁看、消息模板

同一件事，研发要看接口和错误码，产品要看影响谁、要不要处理。这两项决定一次回答怎么写：

| | 是谁的属性 | 决定什么 | 内置 |
| --- | --- | --- | --- |
| **给谁看** | 人和群 | 用什么词、哪些细节折叠 | 研发、产品运营、测试、管理者 |
| **消息模板** | 一项任务 | 先说什么、什么顺序、多长 | 问答、报警通报、上线监控、调查结论 |

代码在 `src/kernel/agent/answer/`。代码里用 `audience` 和 `template`，界面和文档只写中文名。

## 1. 文件

- 内置的在 `src/kernel/agent/answer/builtin/{audiences,templates}/<id>.md`，跟着版本走。
- 知识库里同名的文件盖过内置的：`library/_answers/{audiences,templates}/<id>.md`，进 Git，有历史。删掉它就回到内置的。
- 新增的只在知识库里。`id` 是小写字母、数字和连字符；名字用中文，写在 `name`。
- 保存时检查字段，写了不认识的字段会报错，正文最多 6000 字。手改坏的文件会跳过并在日志里写一行，有内置的先用内置的。

消息模板按 `for` 分两种：`message`（默认）管回答和消息，`document` 管写出来的文档（飞书文档、工作文件、知识库页面），叫“文档模板”。字段一样，内置的四份都是 `message`。

给谁看：

```markdown
---
name: 产品运营
description: 关心影响和结论，不读代码
roles: [产品, 运营]        # 共享画像里的角色带这些词就算这一种
plain: 1                   # 越小越不懂技术；群里有几种人时，开头按最小的写
plainFirst: true           # 第一句不能带代码名、接口名和错误码
checks:                    # 写给这种人的内容都要答的问题，写法和消息模板的一样
  - ask: 不读代码的人读得懂全文吗
    yes: 讲的是用户遇到了什么、谁去处理
    no: 充满接口、错误码、统计口径、日志这类排查细节
---
（怎么写、不写什么、两三组改写前后）
```

消息模板：

```markdown
---
name: 报警通报
description: 报警群里的排查结论
first: 谁受影响、现在好了没有、要不要人处理
fold: [时间窗和失败数, 接口和错误码, 日志链接]
limits: { first: 40, body: 200 }
avoid: [本轮核验, 不代表]    # 不能出现的话
checks:
  - 要人处理的，写了找谁、做什么吗
  - ask: 只看第一句，知道要不要处理吗
    yes: 第一句写明了要处理、不用处理或者已经恢复
    no: 第一句只描述了现象或数据
check: revise              # 发出前查不查：off（默认）| note | revise
---
（结构、两三组改写前后）
```

`checks` 写进提示词，让 Agent 发出前自己对一遍；写清了两种样子的，输出检查还会交给决策模型判（[output-check.md](output-check.md)）。

## 2. 怎么选

选择都在 `choose.ts` 的 `chooseAnswer`，`runs.ts` 从各类运行里取出提问人、群和选了模板的地方交给它。选了哪两份、为什么，写进运行的状态事件，运行页能看到。

**消息模板**：规则动作、关注、持续跟进上选的 > Agent 档案上选的 > 对话默认的“问答”。唤醒沿用它所在会话的那一份；规则的 Agent 设的唤醒，醒来还按那条规则选的。

**文档模板**：优先级一样，没有内置的默认，哪里都没选就是没有。选了的，状态事件里多一句“写文档按……”。

四处（规则的 agent 动作、档案的 frontmatter、关注和持续跟进的 `knobs`）的字段都叫 `template` 和 `docTemplate`。新选的那一份要存在，并且 `template` 只收 `for: message` 的、`docTemplate` 只收 `for: document` 的，否则保存报错并列出能选的。存好以后模板被删掉，运行时往下一级退，状态事件里写明；这时改规则或档案的别的地方不受影响。

**给谁看**，有人提问时跟着提问的人：

1. 他在账号页选的
2. 群设置里选的（只有一种时）
3. 共享画像 `role` 里带的词，对上 `roles`。带了几种词时，先出现的算数，同一处取长的：“测试开发”算测试，“产品研发负责人”算产品
4. 实例的主人按“研发”，其他人按设置 `answers.defaultAudience`，默认“产品运营”

同一会话里换了人提问，那一轮就换。唤醒和后台任务的结果回到会话里时，按会话里上一个提问的人。画像按这次运行能读的范围取，访客的一轮不读个人空间里的画像。

没有人提问、主动发到群里的（报警、上线、周报）：开头按群里 `plain` 最小的那种写，其余的各折叠成一段，最多两段，只写有内容的。群里有哪几种人，群设置选了就按它；没选时看近 14 天在群里说话的人，认不出是哪种的不算，一个都认不出就按 `answers.defaultAudience`。不发到群里、只告诉本人的，按运行为谁做来选。

**哪些运行用**：回答或消息会给人看的——对话、规则触发的 Agent、关注、持续跟进、它们的唤醒。访客提问也用。写代码、写 Wiki、整理记忆这类后台运行不带。助手用 `run_agent` 交办出去的运行不带：报告是给助手看的材料。“有人找你”的草稿、前台的临时回应、每日简报和夜间复盘也不带。

## 3. 放进提示词的位置

- 消息模板一次会话里不变，放在系统提示的环境里。
- 选了文档模板的，在消息模板后面接一段“## 文档模板：<名>”，开头写明只在写文档时按它。没选时提示词和原来一字不差。会话中途换了或取消了，下一轮在消息前面说一次。
- 给谁看随提问的人变，放在每一轮的消息前面，和“在场的人”同一处。同一会话里和上一轮相同就只写名字，不重复正文。
- 规则触发的 Agent 和访客提问没有“这一轮的消息”，给谁看接在任务后面，每次都是全文。
- 会话开着时改了模板的内容，或者换了一份，下一轮在消息前面给一次新的全文。
- 访客也带，只是文字，不涉及权限。

折叠里怎么排是各份模板共用的几条，写在 `injection.ts` 的 `FOLD_LAYOUT`，模板的 `fold` 有内容时跟着给：一类一个小标题，代码按调用先后一条一行，记录和成组的值用表格，日志和入参用代码块。模板的 `fold` 只列放哪几类，每一项就是一个小标题。

它是一种 context（`answers`，`src/kernel/agent/answer/context.ts`），两段注入是 `answers.template` 和 `answers.audience`。在 `context.disabled` 里关掉它，回答就不带这两段，选过的都还在。

## 4. 代码依据

| 情况 | 正文 |
| --- | --- |
| 依据是主分支最新的代码 | 不提分支。末尾一行小字“依据：最新代码（12-20）” |
| 依据是别的分支 | 写明分支名 |
| 索引落后于主分支 | 宿主先同步；同步不了写“依据：12-12 的代码，还没更新到最新” |
| 提交号 | 不写，对方问了才给 |

是不是最新由宿主判断，写在检索和读材料结果的“代码来自”里（“依据写法：…”），Agent 照着写。末尾那一行是普通文字，不另加样式。各种情况怎么写见 [code-index.md](../context/code-index.md) 第 6 节。

## 5. 配置在哪

| 做什么 | 在哪 | 谁能改 | 存在哪 |
| --- | --- | --- | --- |
| 改两张清单的内容 | Agent 页“回答方式” | 能管 Agent 的人 | `library/_answers/` |
| 选自己属于哪种，补几句个人要求 | 账号页“助手怎么回我” | 每个人自己 | 用户设置 `answers` |
| 定群里有哪几种人 | 飞书群的页面“群里有哪几种人” | 能改设置的人 | 群设置 `audiences`，几个机器人共用 |
| 选消息模板、文档模板 | 规则编辑页、Agent 档案、关注和持续跟进的设置 | 能改它的人 | 各自的 `template`、`docTemplate` |
| 认不出角色时按哪一种 | Agent 页“回答方式”，“给谁看”清单上方 | 能改设置的人，别人只看 | `config.json` 的 `answers.defaultAudience` |
| 哪条途径查不查、没选模板时用哪份 | 设置 → 自检与复盘的“发出前检查” | 能改设置的人 | `config.json` 的 `answers.outputs`（[output-check.md](output-check.md)） |

界面在 `web/src/modules/agent/components/answer/`：`AnswersPage` 是整页，消息模板和文档模板分两组列，发出前会查的标着“会查”；`AnswerEditor` 是编辑页（“用在哪”定 `for`），里面的 `AnswerChecks` 是问题清单，`AnswerTry` 是“试一试”；`TemplateSelect` 是各处共用的下拉，`use` 属性区分“消息模板”和“文档模板”，各只列自己那一种。

消息模板下拉的第一项“按默认”写明会是哪一份：处理它的档案选了就写档案选的，没选写“问答”。文档模板的第一项是“不指定”，档案选了时下面写明按档案的。档案选了哪份从 `GET /api/agents` 的 `template`、`docTemplate` 读，读不到（没有看 Agent 的权限）时不写名字。

接口在 `src/kernel/agent/http/answers.ts`，群的在 `src/adapters/channels/lark/http/capture.ts`：

| 接口 | 做什么 | 权限 |
| --- | --- | --- |
| `GET /api/answers` | 两张清单（带正文），和都没选时用的 `defaultAudience`、`defaultTemplate` | 登录 |
| `GET /api/answers/outputs`、`POST /api/answers/check` | 输出检查的途径和“试一试”，见 [output-check.md](output-check.md) 第 7 节 | `agents.manage` |
| `GET /api/answers/:kind/:id` | 读一份；`kind` 是 `audiences` 或 `templates` | 登录 |
| `PUT /api/answers/:kind/:id` | 存一份：frontmatter 的字段加 `body` | `agents.manage` |
| `DELETE /api/answers/:kind/:id` | 删掉知识库里的那份，返回恢复成的内置 `restored`，自己新增的是 `null` | `agents.manage` |
| `GET /api/answers/:kind/:id/history` | Git 历史 | `agents.manage` |
| `GET`、`PUT /api/me/answers` | 自己选的 `audience` 和 `extra`；`effective` 是现在按哪一种、为什么 | 登录 |
| `GET`、`PUT /api/lark/chats/:id/answers` | 群里选的 `audiences`；`effective` 是现在按哪几种、凭什么 | `settings.manage` |

每份文件的 `origin` 说明来历：`builtin` 是内置原文，`edited` 是改过的内置，`own` 是自己新增的。

场景包可以带 `answers/audiences/`、`answers/templates/`，装上后进知识库，不盖掉知识库里已有的同名文件；和内置同名的盖过内置。卸载时拿掉没改过的（[plugins.md](../plugins.md) 的场景包一节）。
