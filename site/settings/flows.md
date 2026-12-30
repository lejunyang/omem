# 深度定制：事项流程与场景包

把一类事固定成几个阶段：每段谁来做、开始前要不要问你、做到什么算完。写好以后，还能连同规则、技能和档案打成一包给同事。

流程怎么往前走、怎么用在事项上，见[事项与流程](../features/items)。这一页写流程定义的全部字段、检查和场景包。

## 装好后通常要设的

可以直接选用内置流程。

| 流程 | id | 用在 |
| --- | --- | --- |
| **需求交付** | `delivery` | 澄清、需要时先出方案、编码与评审、你推送、上线确认 |
| **本地交付与独立验收** | `local-delivery` | 记录交付结果，另指定一位成员核对本次版本，不含发布步骤 |
| **研究** | `study` | 给一个项目一轮轮找问题和改进点 |

想改成自己的做法，不用从头写 YAML：

1. 打开 **工作 → 按阶段 → 流程定义**。
2. 讲讲这类事分几步、每步谁做、哪里要你拍板、做到什么算完，点 **交给助理起草**。
3. 助理问清楚后把草稿发给你，左边也会出现。看过“它会怎么走”，点 **启用**。

## 常用调整

### 在网页上改一份

选中一份流程，左边用大白话写着每一段怎么走。

- **改一段**：点“改谁来做、怎么算完、哪几级才有”，不用碰 YAML。
- **看原文**：点“查看定义（YAML）”，右边直接改，左边跟着变，写错了会说错在哪。
- **给团队一份**：点“复制一份给团队”，两份以后各改各的。
- **归哪里管**：选一个空间后，有“改流程”权限的人能改，只用在它和它下面的仓库。不选是通用流程，需要“改通用流程”权限。
- **每段一般花多久**：页面下方列着各段几个工作日、哪段最常停住。

已经在走的事项不受影响，继续按开始时的定义走。

### 关卡自动放行

开始前先问你的阶段，你连着同意 5 次后，助手会问以后要不要直接开始。同意过的可以在流程页点 **改回每次问我**。次数在[推进工作](./advance#总是同意的关卡)里改。

### 完成前的检查

插件可以在一段交结果之前再看一遍，例如检查文档有没有写全。装了带检查的插件后，在流程页的 **完成前的检查** 里给这份流程打开。只有实例主人能改。

| 设置 | 怎么选 |
| --- | --- |
| **打开检查** | 一条一个开关 |
| **看哪些阶段** | 默认全部，可以只选几段 |
| **检查出错或超时时停下等我** | 默认关：照常放行，只记一笔。重要的检查才勾 |

- **检查只能多拦**，不能放宽原来的完成条件，也不能替你签字。
- **被拦下时**，阶段上写着原因和依据，你可以对这一次仍然通过。
- **勾了“停下等我”的插件停用后**，相关阶段交不了结果。重新加载插件，或在这里关掉那条检查。

<Shot src="flow-plugin-checks" caption="完成前的检查：给这份流程打开插件的检查，选看哪几段、出错时要不要停下" />

### 需求受理

在 **团队跟踪 → 设置 → 需求受理** 中选择模式。只有能管理这个空间团队跟踪的人能改。原有订阅、手工建事项和按级别自动启动流程各自独立。

| 模式 | 可以做什么 |
| --- | --- |
| 关闭（默认） | 照常看进展、办普通任务，助手没有受理入口 |
| 观察 | 可以查看已有工作和分级依据，不发受理卡，不建单 |
| 协助 | 对明确交办准备受理卡，相关人员确认后才建事项。需要外部单据时还要单独打开建单选项 |

<Shot src="team-tracking-requests" caption="在目标空间选择协助。先限定一个交付话题，保留外部建单关闭，再保存设置。" />

不选会话时，助手可以在本空间受理，也能接收私聊里明确指向这个空间的交办。添加会话后，只在所选会话或话题里受理。群里需要直接 @ 助手。

更改模式、范围或建单选项会让原来的待确认卡失效，已排队但尚未开始的受理动作也会停止。重新开启不会恢复它们。已建事项和已开始的独立流程保留。换设备时先在原设备关闭，再到新设备保存，复制设置不会带上执行授权。

### 单独指定验收人

团队需要区分“做完了”和“验收通过”时，在级别设置里选**本地交付与独立验收**。已有流程可以增加下面这一步。轮到验收时，事项主人在卡上指定验收人、交付版本和核对依据。角色可省略，填了只会预填当班候选，仍需本次确认。

```yaml
- id: acceptance
  name: 业务验收
  by: wait
  acceptance: { independent: true, role: reviewer }
```

验收人必须有权查看事项和流程，不能是事项主人或已记录的上游工作承担人。这个阶段不支持自动跳过、代点、补录和模型汇报。要换人、改版本或未通过后再交，重开验收阶段。流程没有单独的发布记录时，回执只说明验收结果。

### 流程里的角色现在是谁

流程里写角色不写人名，换人只改一处。在 **团队跟踪 → 设置 → 流程** 里选一个人，或按星期轮。同一页还能打开“定级以后自己按那一级的流程开始”。见[团队跟踪](../features/work-lines#团队跟踪-外部系统里的单子现在到哪)。

### 相关的几个数

自动推几段、停几天提醒、跟进群的节奏，都在[推进工作](./advance)里。

## 深度定制

### 流程定义

一份流程是一个 YAML 文件，存在 `~/.omem/library/_flows/<id>.yaml`，文件名和里面的 `id` 要一样。推荐在网页的编辑框里改，保存时会检查。

先看一份完整的，用到了大部分字段：

```yaml
id: team-delivery
name: 示例商城需求交付
description: 从说清楚到上线确认。小改动跳过方案，大需求多一段联调
for: { kinds: [todo] }
stages:
  - id: clarify
    name: 澄清
    note: 读材料和相关的群，把要做什么写成需求点，列出没定的问题。拿不准的问，不要自己定。
    by: { run: { agent: assistant } }
    ai: standard
    escalate: { to: strong, max: 1 }
    done: confirm

  - id: design
    name: 方案
    when: 改动跨模块、要动数据结构或对外接口
    note: 写一份方案，写清取舍和怎么回退。
    by: { object: design }
    tiers: [normal, project]

  - id: code
    name: 编码
    note: 按确认过的需求点做，评审通过算完成。
    by: { object: code-work }

  - id: test
    name: 验证
    note: 按需求点逐条去试，每条写结果并附截图。
    by: { run: { agent: assistant } }
    needs: [code]
    budget: { minutes: 120 }
    together: push
    done: confirm

  - id: copy-check
    name: 核对文案
    note: 对照需求文档核对页面上的文案，列出不一致的。
    by: { run: {} }
    needs: [code]
    ai: cheap

  - id: joint
    name: 联调
    note: 和对接方走一遍主流程。
    by: { role: qa }
    needs: [test, copy-check]
    tiers: [project]

  - id: push
    name: 推送
    note: 看过改动后自己推送，推上去这一段自动完成。
    by: owner
    done: { signal: git.pushed }
    fixed: true

  - id: observe
    name: 上线观察
    note: 看报错和用户反馈，有异常马上说。
    by: { run: { agent: assistant } }
    gate: confirm
    at: "10:00"
    done: 上线满一天，没有新增报错，也没有人反馈问题
```

“验证”和“核对文案”都只等编码做完，所以同时进行。

#### 最外层

| 字段 | 填什么 |
| --- | --- |
| `id` | 小写字母、数字、连字符，48 字以内，建好后不能改 |
| `name`、`description` | 200 字以内、2000 字以内 |
| `space` | 归哪个空间，写空间 id。不写是通用流程 |
| `for.kinds` | 用在哪类事项：`todo` 待办 / `waiting` 等待 / `watch` 关注 / `decision` 待决定 |
| `for.spaces` | 只用在这几个空间 |
| `repeat` | 做完再来一轮，见[下面](#一轮一轮转的流程) |
| `stages` | 1–20 段 |
| `from` | 从哪份复制来的，点“复制”时自动写，不用手写 |

#### 每一段

| 字段 | 填什么 |
| --- | --- |
| `id`、`name` | 必填，`id` 在这份流程里不能重复 |
| `note` | 这一段做什么，写给做的人看，1000 字以内 |
| `by` | **必填**，谁来做，见下表 |
| `needs` | 等哪几段做完，写更早的阶段 id。不写就等上一段，`[]` 是不用等 |
| `when` | 一句话，什么情况下才需要这一段。不符合就跳过 |
| `gate` | 开始前问谁：**`auto`** 不问 / `confirm` 问你 / `{ person: 小林 }` / `{ role: qa }` |
| `done` | 做到什么算完，见[下面](#做到什么算完) |
| `fixed` | `true` 是必须有的一段：改单件事项的步骤时，只有空间管理者能去掉，关卡也不会变成自动放行 |
| `tiers` | 哪几级的需求才有这一段，写级别编号。至少留一段不写 |
| `ai` | 用哪档模型：`strong` / `standard` / `cheap`，或 AI 组的 id，或 `{ profile, model, effort }` |
| `escalate` | `{ to: strong, max: 2 }`：交不出结果或拿不准时换那一档重做，每轮最多几次。要先写 `ai` |
| `at` | `"10:00"`：这一轮里不早于这个时刻开始 |
| `window` | `"01:00-06:00"`：只在这段时间里开始，可以跨午夜 |
| `budget` | `minutes` 最多跑多久，到了停下等你；`trials` 最多试几个；`fixes` 最多改几条，0–20 |
| `together` | `push`：同一次推送的几件事项合起来做这一段 |
| `confirm` | `supervisor`：由跟进的助手代你确认结果。只用于 `done: confirm` 的运行 |
| `tools` | 研究流程用的额外工具，最多 6 个 |

`ai`、`escalate`、`tools` 只用在由助手跑的阶段，`together` 只用在 `by: { run: … }`。

#### 谁来做

| 写法 | 谁做 | 不写 `done` 时怎么算完 |
| --- | --- | --- |
| `owner` | 你 | 助手从你的发言和材料里核实后记下 |
| `{ person: 小王 }` | 这位成员。写名字或 id，`item-owner` 是事项的主人 | 他点“做完了” |
| `{ role: qa }` | 团队跟踪里的这个角色现在是谁就给谁 | 他点“做完了” |
| `wait` | 没人做，只等进展 | 助手核实到了 |
| `{ run: { agent: assistant, skill: 名字 } }` | 助手或某个档案跑一次，`skill` 可以不写 | 交了结果 |
| `{ object: code-work }` | 跟着编码交办走 | 交办完成 |
| `{ object: design }` | 跟着方案走 | 方案确认 |
| `{ object: "github:pull-request" }` | 跟着插件的对象走 | 对象到了完成状态 |
| `{ object: "插件:类型", create: true }` | 还没挂上时替你建一张，建之前给你看 | 同上。插件要支持新建 |
| `{ object: trials }`、`{ object: fixes }` | 研究用：逐个去试、逐条去改 | 队列做完，或预算用完 |
| `{ runner: "插件:编号", with: {…} }` | 插件自己执行 | 插件交了结果 |

- **把发起和等待分开。** 比如第一段让助手发起评审，交回这次交办的运行记录就算做完。下一段用 `{ object: code-work }` 等结论。中途要装工具或重试评审，流程页会显示原申请。批准安装后还会等评审结果。
- **`run` 里加 `local: true`** 表示这一段要用本机的工作区或命令。
- **写到的人**要能用 omem，也要能读那件事项，读不到的流程开始不了，助手会告诉你缺谁。
- **带 `runner` 的流程**，有权限的人可以提交。插件在本机执行，须由本机账号持有人看过运行器和动作再确认。提交人被撤权后，旧草稿不能启用。

#### 做到什么算完

| 写法 | 意思 | 用在 |
| --- | --- | --- |
| `confirm` | 要你点头 | 都行 |
| 一句话，300 字以内 | 助手照这句话核实 | 都行 |
| `{ signal: git.pushed }` | 改动推到远端 | 由人做，或 `wait` |
| `{ signal: git.merged }` | 改动合进目标分支 | 同上 |
| `{ signal: "插件:编号", with: {…} }` | 插件说到了 | 同上 |
| `{ object: "github:pull-request", status: merged }` | 挂着的对象到了这个状态。可以写几个 `[open, merged]`，`updated` 是有更新 | 都行 |

能写成信号或状态的，就不要写成一句话，前两种不用模型判断。

#### 一轮一轮转的流程

`repeat` 让流程做完后从某一段再来：

```yaml
id: weekly-check
name: 每周巡检示例商城
for: { kinds: [watch] }
repeat: { from: look, every: [tue, fri] }
stages:
  - id: scope
    name: 定范围
    note: 和我确认要看哪些页面，写成清单。
    by: { run: {} }
    done: confirm
  - id: look
    name: 逐页看
    note: 按清单打开每个页面，记下报错、错位和失效的链接。
    by: { run: {} }
    window: "01:00-06:00"
    ai: cheap
  - id: report
    name: 小结
    note: 和上一轮比，只写新出现的和已经好了的。
    by: { run: {} }
```

| `every` | 什么时候开始下一轮 |
| --- | --- |
| **`manual`** | 你点了才开始 |
| `done` | 做完接着来 |
| `day` | 每天 |
| `[tue, fri]` | 每周这几天：`mon` `tue` `wed` `thu` `fri` `sat` `sun` |

`from` 指定下一轮从哪一段开始。上面的“定范围”只做一次。上一轮没做完，不会开新的一轮。

- 默认**按阶段数算**，连续自动做了 3 段，开始下一轮前先问你。次数在[推进工作](./advance)里改，那里也能设研究连续几轮没有新发现就暂停。
- 想**按轮数算**，在 `repeat` 里加 `auto`，可以填 0 到 50。写 `auto: 2`，这份流程就改成连着自动开 2 轮后再问你。填 0 则每次开新一轮前都问。`every: manual` 不能加 `auto`。

等你同意开新一轮时，并行的阶段也会等。第一段如果指定了由谁确认开始，还会等那个人点头。

研究类的流程照着内置的 `study` 改最快：`propose_directions` 提方向，`trials` 逐个试，`record_finding` 归并发现，`fixes` 逐条改。

#### 写完先看这几处

保存时会检查，常见的报错：

| 报错说的 | 怎么改 |
| --- | --- |
| 前提必须是更早的阶段 | `needs` 只能写排在前面的 `id` |
| 没有这种对象 | 先装并启用提供它的插件 |
| 至少有一段不写 `tiers` | 没定级的事也要有事可做 |
| 字段类型不对，或包含不支持的字段 | 多半是字段名写错，或缩进错了一层 |
| 定义 id 必须与文件名相同 | 直接改文件时才会遇到，两处改成一样 |

### 场景包

场景包是**不带代码的插件**：一个目录，把流程、规则、技能和档案放在一起。对方装上就能用，不用信任代码。

#### 从现有的导出

位置：**设置 → 系统 → 插件 → 打成场景包**。填 id、名字和说明，勾要带的，点 **写入场景包**。包写到 `~/.omem/plugins-out/<id>/`。

也可以用命令，效果一样：

```bash
omem plugin pack \
  --id shopkit \
  --name "示例商城工作包" \
  --flows team-delivery \
  --skills release-check \
  --agents helper \
  --answers templates/weekly
```

| 选项 | 带什么 |
| --- | --- |
| `--flows`、`--rules`、`--skills`、`--agents`、`--mcp` | 各写 id 或名字，逗号分开 |
| `--answers` | `audiences/<id>` 或 `templates/<id>`，只限你改过或新建的 |
| `--outlines` | 空间 id，把这些空间的 Wiki 收录提纲各打成一套 |
| `--space` | 空间 id，可以写几次。只带名称、类型、说明和技能挂载，不带内容。个人空间和代码仓库空间不能打 |
| `--description`、`--out` | 说明；输出目录 |
| `--preset`、`--requires-modules`、`--requires-context` | 建议用哪个预设、要哪些模块和知识种类。对方装的时候只提示，不会自动打开 |
| `--allow <文件>` | 放行一个写着用户目录路径的文件 |

打包时会扫一遍内容。发现已存的密钥，或你电脑的用户目录路径，就拒绝写入并指出是哪个文件。MCP 只带定义，不带密钥。带脚本或转发的规则打不进去。

#### 自己写一个

目录里放这些，用不到的不放：

```text
shopkit/
├── plugin.yaml
├── flows/team-delivery.yaml
├── rules/pr-closed.yaml
├── skills/release-check/SKILL.md
├── agents/helper.md
├── answers/templates/weekly.md
├── outlines/<套名>/
└── operation-rules.yaml
```

`plugin.yaml` 列出要带的，写文件名，不带后缀：

```yaml
id: shopkit
name: 示例商城工作包
description: 需求从说清楚到上线确认，带上线检查的技能和一条提醒规则
version: 1.0.0
icon: branch
flows: [team-delivery]
rules: [pr-closed]
skills: [release-check]
agents: [helper]
```

`id` 用小写字母开头，只含小写字母和数字，2–24 个字符。`answers/`、`outlines/` 和 `operation-rules.yaml` 放进目录就认，不用列。

各种文件的写法：

- 流程：就是上面的[流程定义](#流程定义)
- 规则：见[把规则写成文件](./rules#把规则写成文件)，操作审批见[规则包](./security#规则包)
- 技能和档案：见 [Agent 档案与技能](./agents)
- 回答方式和提纲：见[回答方式与 Wiki 提纲](./output)

仓库里的 `examples/plugins/ghdelivery` 是一个能直接装的例子：一条接到 GitHub 合并请求的流程、三个技能和一条规则。它的流程里，最后三段是这样接上 GitHub 的：

```yaml
  - id: open-pr
    name: 建合并请求
    by: { run: { agent: assistant, skill: github-open-pr } }
    done: { object: "github:pull-request", status: [open, merged] }
  - id: checks
    name: 等检查
    by: { run: { agent: assistant, skill: github-wait-checks } }
    done: confirm
  - id: merge
    name: 合并
    by: { run: { agent: assistant, skill: github-merge } }
    done: { object: "github:pull-request", status: merged }
```

#### 安装

在 **设置 → 系统 → 插件** 的“安装插件”里填来源，或用命令：

```bash
omem plugin install ./shopkit
omem plugin install npm:<包名>@1.0.0
omem plugin install github:<owner>/<repo>#v1.0.0
```

装好后重启 omem 才看得到。装上以后每样东西怎么进来：

| 内容 | 怎么进来 | 以后包更新了 |
| --- | --- | --- |
| **流程** | 你没有同名 id 时加进来，有就保留你的 | 不会改你手上的，删掉也不会再加回来 |
| **规则** | 加进来但停用，你核对后打开 | 同上 |
| **回答方式** | 没有同名的才加 | 同上。卸载时，没改过的一起去掉 |
| **档案** | 名字前加包的 id，例如 `shopkit-helper` | 跟着包更新 |
| **技能** | 跟着包提供 | 跟着包更新 |
| **MCP 服务** | 加进来，密钥要自己填。会在本机启动命令的，要先信任这个包 | 不会改你手上的 |
| **规则包** | 只列出来，要你选范围启用 | 先给你看差别 |

流程里用到的对象要靠别的插件提供时，先装那个插件。没装时这份流程先不加，插件详情里写着原因，启用那个插件后会自动再试。

卸载用 `omem plugin remove <id>`。

<Shot src="flow-stage-blocked" caption="流程走到一半被检查拦下：写着哪一条没过、依据是什么，可以补好重交，也可以这一次仍然通过" />

## 相关功能

- [事项与流程](../features/items)：流程在事项上怎么走、怎么只改这一件的步骤
- [插件与场景包](../features/plugins)：装别人的包、平台插件
- [开发插件](../features/plugin-dev)：用代码写检查、信号和执行器
- [规则](./rules)：来了一张新单子就自动开始流程
