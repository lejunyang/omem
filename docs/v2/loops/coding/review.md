# 分档、多角度的评审方案（设计稿，未实现）

> 2026-10-31：档位、计划确认和按轮续改将由 [coding-loop.md](coding-loop.md)（以修改项推进、AI 决定评审范围）取代，评审项、结构化结论和需求拆分保留。
>
> 2026-12-14：档位（`review.tiers`）、编码前判档、编码后判档和计划确认都已去掉，两种交办都由评审负责人定评审项，见文末“2026-12-14：去掉评审档位”。下文讲档位的部分只是历史。

状态：2026-10-24 初稿，同日修订；第一、二阶段已实现（见 8 节和 4.4），其余仍是设计。实现前先按本文核对，有变化改本文。现有实现是交办编码链：worktree → 检查 → 单个 `reviewer` → 自动续轮（最多 3 轮），见 ../../architecture.md 第 5 节和 `src/loops/coding/tasks/code-chain.ts`；本文是它在中大型改动上的扩展，不替换小改动的链路。

可点击原型：`docs/v2/design/review-prototype.html`（直接用 `web/src/styles.css`，和网页同一套样式；1440 / 390 截图在 `design/screens/`）。

## 0. 修订要点（相对初稿）

初稿把档位阈值、每档跑哪些赛道写在 `config.review` 的 JSON 里，五个赛道是写死的五个角色文件，界面是一套独立的三栏页面。修订后：

1. **档位和评审项都是用户能改的数据。** 档位是一张有序清单（默认“轻 / 标准 / 完整”三档），每档的触发条件、做哪些评审、最多几轮、要不要先给本人看计划都能在网页上改，也能加档、删档。评审项（初稿叫“赛道”）就是 Agent 档案：内置五项是内置角色，可以像其他内置角色一样自定义；“安全评审”“性能评审”这类专项新建一个档案、勾上“用作评审项”即可。
2. **设置放在 Agent 页。** 列表顶部在“Agent 档案 / 技能”之外加“评审”标签：上半是档位，下半是评审项。评审项同时出现在 Agent 档案列表里（带“评审”徽标），提示词、默认 AI、技能、记忆都走档案原有的编辑和学习机制，不另建一套。
3. **触发条件复用规则的条件编辑器。** 档位“什么时候用”和专项“额外在什么时候加上”都用 `RuleConditions`，字段是宿主算好的改动指标（改动行数、文件数、仓库数、改动路径、检查是否通过、事项标签……）。初稿的 `sensitivePaths` 清单变成档位条件里的“改动路径包含”，不再是单独的配置项。
4. **工作集并入事项。** omem 已经用事项表示“一件事”（有时间线、关注、提醒、引用）。初稿另建 `worksets` 容器，用户要分清两个几乎一样的东西。改为给事项加“材料清单”（文档、群、会话、仓库 + 分支），业务简报和变更视图都挂在事项上。
5. **界面回到现有风格。** 不再做带独立侧栏的三栏页面。评审结果放在运行详情（编码交办）里，分“概览 / 变更 / 评审 / 活动”四个标签；讲解和就地提问用右侧抽屉（和引用抽屉同一交互），代码区不被常驻第三栏挤窄。去掉首次进入的三步引导和行内气泡，用行号旁的变更点标记加一行图例代替。
6. **落地顺序调整。** 先做“可配置的多评审项 + 结构化结论”（马上能用，不依赖简报），再做 review-lead 协调，再做事项材料与业务简报，最后做变更视图。

## 1. 要解决的问题

现有一个内置评审角色能审功能是否实现、正确性、破坏性和多余改动，对小改动够用。中大型改动的缺口：

1. **评审角度互相干扰。** 功能正确性、风格规范、架构取舍、业务理解、历史问题回扫要查的材料和判断标准不同；塞在一个会话里，上下文互相挤占，结论还会互相覆盖。
2. **评审角度固定。** 不同仓库、不同团队要的专项不一样（安全、性能、数据迁移、接口兼容……），现在只能改 reviewer 的提示词，改了又影响所有改动。
3. **缺少项目上下文。** 一个需求要同时对照需求文档、讨论群、设计稿、各仓库的目标分支才能评审；事项现在只有扁平的 `source_refs`，登记不了仓库和分支。
4. **业务理解没有基线。** “代码实现的业务和需求约定的是否一致”需要先有一份需求业务语义的基线，否则只能让评审现场通读文档，结论随发挥漂移。
5. **没有成本分级和协调者。** 每个改动都跑全部评审项是浪费；意见互相矛盾、评审和编码来回修改时，没有负责人判断哪些意见成立、是否该回到方案层。
6. **人看不懂。** 运行页能看到 diff 和评审原文，但“需求 → 变更点 → 哪些代码 → 为什么这么写”没有视图。

## 2. 全貌

四个部件：

1. **评审设置**：档位清单 + 评审项（Agent 档案），本人在 Agent 页维护。
2. **评审负责人 `review-lead`**：编码前后各判一次档，按档启动评审项；多项并行时汇总去重、裁决、安排修改轮和复审，带上限和“回到方案”升级。
3. **事项材料与业务简报**：事项的材料清单 + `business-analyst` 写的简报（业务规则、编号变更点），作为业务评审的基线。
4. **评审结果与变更视图**：运行详情里的“本次评审”摘要和“变更”标签（变更点 ↔ 代码双向定位、分轮查看、就地提问）。

### 2.1 端到端流程

```mermaid
flowchart TD
  A[事项与材料] --> B[编码前判档<br/>宿主算指标 + review-lead]
  B -->|单项档| L[现有链路：coder + reviewer]
  B -->|多项档| P[业务简报（档位要求时）<br/>本人确认或 lead 采信]
  P --> C[coder 在 worktree 实现]
  C --> B2[编码后复核档位<br/>改动比预估大就升档]
  B2 --> D[各评审项并行，独立会话]
  D --> E[review-lead 汇总：去重、定级、裁决]
  E -->|通过| S[等待本人应用]
  E -->|要改| F[合并修改单 → coder 续轮 → 只复审受影响的项]
  F --> D
  E -->|到上限 / 不收敛 / 方案分歧| H[停下来问本人]
  H -->|改方案| B
```

只含一个评审项且不开协调的档位，行为完全等于今天的链路；默认的“轻”档就是这样，是兜底档。

## 3. 评审设置：档位与评审项

### 3.1 评审项 = Agent 档案

评审项不新增实体：内置的是内置角色，专项是普通档案。实现时评审项的设置（简称、阻塞级别、额外加入的条件和说明）统一放在 `config.review.checks`，内置和专项一样处理，不写进档案 frontmatter；下面是最初设想的写法，作用相同：

```yaml
---
name: security-review
description: 只看鉴权、注入、密钥和越权
tools: [search, scan, read_source, find_symbol, read_page, recall]
review:
  label: 安全          # 列表和结论里显示的短名
  blocks: major        # 这一级及以上的问题挡住应用：blocker | major | minor
  when:                # 可选：任何档位下满足就额外加上
    any:
      - { field: change.paths, op: contains, value: auth }
      - { field: change.paths, op: contains, value: permission }
---
（提示词：审什么、不审什么、依据从哪找）
```

- **内置六项**是内置角色：`reviewer`（功能）、`review-style`（规范）、`review-arch`（架构）、`review-business`（业务）、`review-history`（历史问题回扫）、`review-simplify`（精简）。它们走现有的“自定义 / 恢复源码版 / 三方合并”，默认 AI 在档案页设置。内置项的 `review` 段写在角色文件的 frontmatter 里，本人改的是自定义后的副本。
- **专项**是普通档案勾上“用作评审项”。保存时宿主强制：`writes: false`，工具清单只能是只读工具加 `submit_review`，不能发消息、不能交办、不能写库——和内置评审项同一条边界，不因为档案是本人写的就放宽。
- 评审项照常积累档案记忆、参加复盘（coach），“这个评审老报误报”之类的改进走档案的改进提案，不另建评审知识库。

各项审什么：

| 评审项 | 审什么 | 主要材料 |
| --- | --- | --- |
| 功能（`reviewer`） | 需求是否真正实现、边界 / 错误处理 / 并发泄漏 / 安全、测试覆盖、多余改动 | diff、检查输出、需求 |
| 规范（`review-style`） | 只报违反项目明确约定的问题：AGENTS.md、lint / 类型约定、命名、测试与文档约定；没有明确依据不报 | 仓库约定文件、diff |
| 架构（`review-arch`） | 模块边界、依赖方向、抽象取舍、和既有架构（Wiki）是否冲突、跨仓库接口是否对上 | Wiki 架构页、调用图、相关空间 |
| 业务（`review-business`） | 业务规则和变更点是否被正确实现、有没有需求外行为、边界案例是否符合约定 | 业务简报、事项材料、diff |
| 历史（`review-history`） | 类似改动以前踩过的坑：案例页、经验记忆、被更正的旧约定、过去的评审结论 | recall（含历史）、cases、过去 run、git 历史 |
| 精简（`review-simplify`） | 功能不变的前提下哪些代码能删、合并、内联或改用仓库已有实现：过度封装、层层传参、重复实现、绕远路、多余的参数和开关、同类文件不在一处；迁移时顺带报搬漏和行为变化。默认在“完整”档 | diff、相邻文件、仓库里的公共实现 |

### 3.2 档位

档位存在 `config.review.tiers`，有序，从上往下第一个条件命中的档生效，最后一档条件为空（兜底）：

```json
{
  "review": {
    "tiers": [
      { "id": "full", "name": "完整", "when": { "any": [
          { "field": "change.repos", "op": "gte", "value": 2 },
          { "field": "change.lines", "op": "gte", "value": 600 },
          { "field": "change.paths", "op": "contains", "value": "migration" } ] },
        "checks": ["reviewer", "review-business", "review-arch", "review-history", "review-style", "review-simplify"],
        "lead": true, "maxRounds": 3, "confirmPlan": true, "brief": "wait" },
      { "id": "standard", "name": "标准", "when": { "any": [
          { "field": "change.lines", "op": "gte", "value": 80 },
          { "field": "change.files", "op": "gte", "value": 3 } ] },
        "checks": ["reviewer", "review-business", "review-style"],
        "lead": true, "maxRounds": 2, "confirmPlan": false, "brief": "optional" },
      { "id": "light", "name": "轻", "when": null,
        "checks": ["reviewer"], "lead": false, "maxRounds": 3, "confirmPlan": false, "brief": "off" }
    ],
    "rereviewAllEvery": 2
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `name` | 显示名，可改 |
| `when` | 条件，结构同规则（`all / any / not` + 叶子）；为空表示兜底 |
| `guide` | 一句话说明什么时候用（条件写不出来时），第一轮由模型对照改动判断；只能让档位变重 |
| `checks` | 这一档跑哪些评审项（档案名） |
| `lead` | 是否由 review-lead 协调；关掉时只跑第一项，等于现有链路 |
| `maxRounds` | 自动续轮上限（取代这一档的 `autoAdvance.codeRounds`） |
| `confirmPlan` | 开始评审前把计划（档位、评审项、理由）给本人看一次 |
| `brief` | 业务简报：`off` 不写 / `optional` 写但不等确认 / `wait` 等本人确认 |

规则：

- 条件字段由宿主确定性计算（见 3.3），模型不凭感觉判档。review-lead 只能在命中档的基础上升或降一档，并写明依据；本人可以在计划里直接改档。
- 专项的 `when` 命中时，不论哪一档都把它加进本次评审（例如“改到 auth 就加安全评审”）。专项也可以写 `guide`（如“改了数据库查询或循环里有 IO”），由模型判断是否加上。
- 有说明的档位和评审项在第一轮编码完成后一起问一次模型（`refineReviewPlan`），回答不了就只按条件；本人点名的档位不被说明改变。
- 编码前用预估指标判一次（来自任务和事项材料，可能为空），编码后用实际 diff 再判一次，只升不降。
- 本人在任务里点名“完整评审”“加上安全评审”时以本人为准，记入计划理由。
- 删除评审项档案时，引用它的档位标出“缺少评审项”，不静默跳过。

### 3.3 条件字段

| 字段 | 说明 |
| --- | --- |
| `change.lines` / `change.files` / `change.repos` | 增删行数、文件数、仓库数（`git diff --stat`，已有） |
| `change.codeLines` | 有效代码改动行数：只算源代码文件（`chunk.ts` 的 `isSourceFile`，按扩展名，不含文档、锁文件、JSON/YAML、样式和压缩文件）。迁移、带大量 mock 或锁文件变动的分支用它比 `change.lines` 准 |
| `change.paths` | 改动文件路径（数组，`contains` 任一命中） |
| `change.checksPassed` | 检查命令是否全部通过 |
| `item.tags` / `item.priority` | 关联事项的标签、优先级 |
| `item.repos` | 事项材料里的仓库数 |
| `task.text` | 交办任务原文（关键词） |

比较运算在现有 `equals / contains / startsWith / endsWith / in / is` 之外加 `gte / lte`（数值字段）。字段说明和选项通过 `/api/review-options` 给前端，`RuleConditions` 已支持字段说明和下拉选项。

### 3.4 设置界面（Agent 页 → 评审）

左列表：

- **档位**：按匹配顺序列出，每行“名称 · 几项评审 · 最多几轮”，选中可上移；底部“＋ 新建档位”。
- **评审项**：内置在前、专项在后，每行“短名 · 档案名 · 默认 AI”；底部“＋ 新建专项评审”（建一个带评审模板的档案）。

右侧编辑档位：

1. 名称；
2. **什么时候用**：条件编辑器，下方一行“最近 30 次编码交办里有 N 次落在这一档”帮助判断阈值；
3. **做哪些评审**：评审项勾选（卡片式，显示短名、说明、默认 AI），勾选顺序即汇总时的展示顺序；
4. **怎么推进**：由负责人协调（开关）、最多几轮（数字）、开始前给我看计划（开关）、业务简报（不写 / 写但不等 / 等我确认）；
5. 粗略成本：每轮 N 个评审运行 + 1 个协调运行。

右侧编辑评审项：短名、挡住应用的级别、额外加入条件，下方链接“编辑提示词、默认 AI 和技能 →”跳到档案。内置项显示“内置 · 已自定义 / 源码版”。

## 4. 评审负责人与结构化结论

### 4.1 review-lead

新内置角色 `review-lead`（只读 + 编排工具，不写代码、不直接改库）：

- 编码前判档：读任务、事项材料和宿主算的指标，产出评审计划；
- 编码后复核：拿实际 diff 和检查结果，必要时升档；
- 每轮汇总：去重合并、裁决、打包修改单、决定复审范围；
- 到停止条件时写“方案复核”，用 `ask_user` 给本人选项。

计划存在发起 run 的 `output.reviewPlan`：`{tier, reasons, checks, estimatedRounds, briefRunId, createdAt}`，网页和飞书卡片都能看到；`confirmPlan` 的档位等本人点“开始”或改档后开始。

编码交办的决定卡在问题下方列出“看改动”、所属事项（如果已关联）和各仓库分支名。分支交办确认推送成功后，宿主立即用流程原有的 Git 信号规则核对远端提交。

### 4.2 结构化结论

评审项第一行仍写结论，随后用新工具 `submit_review(verdict, findings[])` 提交（评审项名由运行上下文决定，不让模型自报）。`findings` 每条：

```json
{
  "severity": "blocker | major | minor | nit",
  "file": "src/refund.ts",
  "line": 88,
  "title": "一句话问题",
  "detail": "问题与依据",
  "suggestion": "建议怎么改",
  "evidence": ["src:<id>#L10-L20", "mem:<id>"],
  "change": "C2",
  "confidence": "high | medium | low"
}
```

```sql
create table reviews (
  id text primary key,
  code_run_id text not null references runs(id),
  item_id text references items(id),
  round integer not null default 1,
  check_name text not null,     -- 评审项档案名
  run_id text references runs(id),
  profile_id text, model text, effort text,
  verdict text not null,        -- approved | changes_requested | failed
  summary text not null default '',
  status text not null default 'done',  -- done | superseded
  created_at text not null
);
create table review_findings (
  id integer primary key autoincrement,
  review_id text not null references reviews(id) on delete cascade,
  severity text not null,
  file_path text, line integer,
  title text not null, detail text not null,
  suggestion text not null default '',
  evidence text not null default '[]',
  change_ref text,
  confidence text not null default 'medium',
  state text not null default 'open',  -- open | accepted | rejected | merged | fixed | stale
  merged_into integer,
  triage_note text not null default ''
);
create index review_findings_review on review_findings(review_id);
create index reviews_run on reviews(code_run_id, round);
```

单项档也写 reviews（reviewer 切到 `submit_review`，正则判结论保留作兜底），这样“本次评审”摘要对所有档位一致。

### 4.3 汇总、协调与防死循环

每轮评审结束后：

1. **去重合并**：不同评审项报的同一问题合成一条，保留来源；
2. **裁决**：逐条接受 / 驳回（写理由）；评审项之间冲突（架构要抽象、功能要最小改动）依据需求与约定裁决，拿不准就升级本人，不自己挑一个；
3. **打包**：接受的、达到该评审项 `blocks` 级别的问题合成一份带编号的修改单，coder 在原会话续轮（复用 `queueNextCodeRound`）；以下的级别列出但不阻塞；
4. **复审范围**：下一轮只重跑受影响的评审项（coder 说明改了哪些文件 / 变更点，lead 映射到评审项）；每 `rereviewAllEvery` 轮全部重跑一次。

自动停止（任一命中就不再续轮，记 `awaiting-owner` 并通知本人）：

- 到这一档的 `maxRounds`；
- 本轮接受的阻塞问题数不比上一轮少（没有收敛）；
- 同一问题连续两轮被报未修（coder 和评审僵持）；
- 根源是需求或方案分歧（业务评审说需求要 A，简报显示没定；或架构意见要求换方案）；
- 检查命令持续失败且两轮没修好。

升级时 lead 写“方案复核”：分歧点、双方依据、建议（改需求 / 改方案 / 拆小 / 接受技术债），本人选择后可以改简报重评、调整方案后重新判档，或明确接受并应用。不允许 lead 靠反复续轮把方案问题磨过去。本人仍可手动 `continue_code_run` 突破上限。

一项没完成，其他项照常提交。本机评审自动重试一次。交过结论后断线，保留已交的结论。档案失效，或既没交结论也没写旧版结论行，记为未完成。查出问题并要求修改算完成。

- 负责人选的可选项没查完，按其余项汇总，列出缺项。没有一项查完时只可重试。
- 发起人点名的项没完成，运行记为 `awaiting-review`，先不汇总、不推进检查点，也不能应用或确认推送。后续只复查一部分时，仍要补齐前轮欠下的点名项。
- 复用 `review-retry` 提问。至少有一项交卷后，仍有交办权限的发起人才能选“本轮放行未完成项”。`reviewWaiver` 记录答复人、时间、卡片、轮次、评审运行及放行的项。换轮、改动或评审结果变化后不能沿用。放行后按已有结论裁决，仍有阻塞问题就要求修改。

## 5. 事项材料与业务简报

### 5.1 材料清单（取代初稿的工作集）

```sql
create table item_materials (
  id integer primary key autoincrement,
  item_id text not null references items(id) on delete cascade,
  kind text not null,      -- source | message | conversation | repo | page
  ref text not null,       -- 材料 id / msg:<id> / 会话 id / 仓库空间 id / space:slug
  title text not null default '',
  note text not null default '',
  spec text,               -- kind=repo：{"branch":"feature/x","base":"main"}
  line_start integer, line_end integer,
  version text,            -- 简报时的快照：材料 hash、会话最新消息时间、commit
  added_by text not null default 'agent',
  created_at text not null,
  unique(item_id, kind, ref)
);
```

- 只存引用不复制正文；权限按成员所在空间解析，读不到的标“不可用”，不因为加进事项就获得权限。
- 工具：`update_item` 增加 `materials_add / materials_remove`，`read_item` 返回材料（带当前是否可读、简报后是否变化）；新增 `search_item(item_id, query)`，在挂上的材料和材料仓库空间内检索、材料优先排序。
- 建立途径：助理按本人消息建事项并加材料；事项详情“材料”区手动加（材料、会话、仓库 + 分支选择器）；材料和会话详情“加到事项”。
- 仓库分支本期只作评审上下文；编码仍从仓库当前 HEAD 建 worktree。

### 5.2 业务简报

> 2026-11-07：以“编码前检查”落地，范围改成影响面、以前的问题和回归清单，不停下来等本人确认、不出变更点，见 [pre-check.md](pre-check.md)。下面是原来的设想。

`business-analyst` 在档位要求时（`brief` 不为 `off`）编码前跑一次，用 `write_file` 写工作文件 `item/<id>/brief`，挂在事项上：

- 需求要解决的问题和适用场景；
- 业务规则：每条一个可核对的命题，带 `src:` / `msg:` / `mem:` 引用；
- 变更点（C1、C2…）：每个给出预期触及的代码区域；
- 不确定与冲突单独列，不猜；
- 可选的 Mermaid 流程图（第一版由 analyst 写）。

`brief: wait` 时用 `ask_user` 请本人确认或指出问题让 analyst 改一轮；`optional` 时 lead 记“未确认”直接开始，业务评审按“待确认”给意见。编码完成后由业务评审回填每个变更点的实际实现位置（文件 / 行段 / 置信度），作为变更视图的映射。简报是工作文件不是记忆；其中长期稳定的业务规则照常由 ingest 沉淀为记忆 / Wiki。

## 6. 评审结果与变更视图（运行详情）

编码交办的运行详情顶部：标题、档位徽标、结论徽标、轮次切换（第 1 轮 / 第 2 轮 / 最终）、“应用到仓库 / 丢弃”。下面四个标签：

- **概览**：“本次评审”卡片——总体结论；每个评审项一行（状态、短名、模型、问题数按级别着色、耗时）；待处理问题（编号、级别、评审项、`文件:行`、一句话标题、状态，展开看建议和依据，依据走 CitationDrawer）；相对上一轮新出现 / 已修复 / 仍存在的数量。
- **变更**：左侧变更点列表（编号色点、一句话、实现状态），右侧按仓库分组的文件 diff（复用 Runs 现有渲染，可切“完整文件”用 CodeView）。行号旁有变更点小标记，图例一行写在列表上方。点变更点：只高亮它的行段并滚到第一处；点标记：右侧抽屉打开讲解。映射找不到精确行时退到文件级，标“文件级”。低置信映射不在代码里画标记，只在抽屉里说明。
- **评审**：按轮 × 评审项列出每个评审运行（状态、模型、结论、问题数），点开是该运行的完整活动；lead 每轮的汇总也是一行。
- **活动**：现有运行事件流，不变。

点名的项没查完时，概览和评审都显示“等待补审”，已提交的单项结论照常可读。在概览补充要求会重试，只有单独选择“本轮放行未完成项”才会放行。外部设备的评审由原设备补交，不显示补充框。

整轮评审有结论后才能分享。分享仍沿用汇总里的缺项说明。没有完成的项不计作“没有问题”。

**讲解抽屉**：右侧滑出，和引用抽屉同一交互（Esc 逐层返回、关闭归还焦点）。内容：这条变更点 / 这段代码为什么这么写（coder 说明 + lead 汇总）、相关问题、依据引用；底部“就地提问”输入框，提问带事项 id 和锚点（`C2` 或 `仓库:文件:行`）开一个只读问答回合，回答留在事项的问答记录里。

**手机（≤760px）**：标签保留；“变更”标签里用分段控件在“变更点 / 代码”间切换；抽屉全屏。只有代码块内部允许横向滚动。

**应用之后**：worktree 删除后视图仍可打开，代码从仓库材料读，映射允许行号漂移（退到文件级）。

## 7. 配置、角色与工具清单

- 配置：`config.review.tiers`、`rereviewAllEvery`（3.2）；网页在 Agent 页“评审”标签编辑，`omem setup` 不涉及。
- 档案：`agentSpecSchema` 加可选 `review: { label, blocks, when }`；保存时对评审项强制只读工具。
- 内置角色：`review-lead`、`business-analyst`、`review-style`、`review-arch`、`review-business`、`review-history`；`roleNames` 同步加上。`reviewer` 输出切到 `submit_review`。
- 工具：`submit_review`、`read_reviews(run_id)`；`update_item` / `read_item` 的材料参数、`search_item`；`delegate_code` 加 `item_id?`、`tier?`（不传则判档）。
- 接口：`GET/PUT /api/review-settings`、`GET /api/review-options`、`GET /api/runs/:id/reviews`。
- 存储：`reviews`、`review_findings`、`item_materials` 三张表，迁移加在 db.ts 末尾；协调状态放在发起 run 的 `output.reviewChain`，重启可恢复。
- 权限：新表查询按空间和 userId 过滤；评审运行的读范围 = 事项材料所在空间 + 相关空间 + worktree 临时空间，没有写权限。

## 8. 分阶段落地

1. **可配置的多评审项（已实现，2026-10-24）。** `review` 档案字段与只读校验、`config.review.tiers`（先只有条件、评审项、轮数）、Agent 页“评审”标签、`submit_review` 与两张评审表、多评审项并行跑（宿主按“任一阻塞就要改”合并修改单，暂不去重）、运行详情“概览”标签的“本次评审”卡片。验收：本人新建“安全评审”专项并挂到“标准”档，改动命中时它和功能评审各自独立运行、结论结构化展示。
2. **review-lead 协调（已实现，2026-10-24）。** 编码前后判档、计划确认、去重裁决、增量复审、停止条件与方案复核、飞书进度卡片加评审项行。验收：四种停止条件都会停下来问本人，不自动排下一轮。
3. **事项材料与业务简报（材料已实现，2026-10-25；业务简报 2026-11-07 以编码前检查实现，见 pre-check.md）。** `item_materials`、材料工具与事项详情“材料”区、`business-analyst`、`review-business` 用简报评审。目前 `review-business` 直接从事项材料拆变更点。验收：文档 + 群 + 多仓库分支归到一个事项，简报带引用和变更点，材料变化有“依据可能过期”提示。
4. **变更视图（已实现，2026-10-25）。** “变更”标签、变更点 ↔ 代码映射、分轮查看、讲解抽屉与就地提问。变更点由和各评审项同时进行的需求拆分用 `submit_change_points` 提交（早先由业务评审在 `submit_review` 里顺带提交，常被漏掉，2026-10-27 改为单独一步）。需求大时变更点用 `parent` 成树（页面或模块 → 变更点，最多 4 层），网页按文件夹折叠；已有拆分可按本人的要求重新整理（只重做拆分，不重跑评审，原来的变更点和要求一起交给拆分者）。验收：从变更点能定位到行、从行能回到变更点，提问回答带可点开的引用；1440 / 390 无横向溢出。

每阶段一个可提交的功能切片，跑 `pnpm run check` 和真实 Agent 抽查。

## 9. 验收要点

- 默认“轻”档行为与今天一致（同一假 ACP 夹具回归）。
- 档位按顺序匹配，兜底档必在最后；删除被引用的评审项后档位显示“缺少评审项”。
- 专项评审档案即使本人勾了写权限或写类工具，作为评审项运行时也只有只读工具。
- 多评审项是独立运行，可配不同模型；任一失败不阻塞其他项。
- 问题去重、合并、驳回、复审状态流转有确定性测试。
- 到上限、不收敛、僵持、方案分歧都停下来问本人。
- 材料被删或无权限时评审报“依据不可用”，不越权读到内容。
- 新界面全部在应用外壳内，引用走 CitationDrawer，1440 与 390 截图无横向溢出。

## 10. 不做的事

- 不自动应用评审建议、不让机器人合并代码；应用补丁始终本人确认。
- 不做精确费用核算，只记录运行数、模型和耗时。
- 不自动生成流程图 / 架构图；不做语音或视频讲解。
- 不新建“评审知识库”；历史经验继续用案例页和记忆。
- 不做跨仓库目标分支的自动 checkout / 变基。
- 通用代码不按项目或仓库名特判评审项；是否启用只由档位条件、专项条件和本人指定决定。

### 4.4 第二阶段的实现要点（2026-10-24）

- （以下三条 2026-12-14 已去掉，见文末。）**编码前判档**：任一档开了负责人时，第一轮编码前用一次模型调用（`estimateReview`）按任务估一个档位，记在 `output.reviewEstimate`，在进度卡片和运行页显示；编码后它作为“可以换成的更重档位”之一交给判档。
- **编码后判档**：`refineReviewPlan` 同时权衡档位 / 评审项的说明、编码前预估；开了负责人的档位还可以降一档（要写理由）。本人点名的档位不变。
- **计划确认**：`confirmPlan` 的档位在第一轮编码后停下（`verdict: awaiting-plan`、`waitReason: plan`），用提问卡片列出“按计划开始评审 / 改用某档”，也可以回一句补充要求。答复由 `registerAskHandler` 注册的处理器接住，另开 `review` 运行在同一工作区评审，结果仍写在编码运行上。
- **裁决**：评审项都结束后，`review-lead` 只读加 `rule_review`，逐条 `accept / reject / merge`（驳回必须写理由，合并只能合到本轮另一条；按修改项推进的交办里也可以合到已有的修改项（`task: "T5"`，这条问题记到那一项上，不另开一项；已完成的项不能再合）），给出 `approve / revise / escalate`、修改单和下一轮复审的评审项。按修改项推进的交办里，负责人要本人决定的（`owner`、`escalate`、`rule_dispute` 的 owner）先交给发起交办的助手（等助手处理），助手定不了才问本人；网页上直接交办的仍直接问本人，见 coding-loop.md 3.1。负责人没提交或失败时退回第一阶段的合并规则。
- **增量复审**：下一轮的 `input.reviewOnly` 是负责人指定的评审项；每 `config.review.rereviewAllEvery` 轮全部重审。
- **停止**：`stopReason` 按顺序判断负责人 `escalate`、到轮数上限、同一问题（评审项 + 文件 + 去标点的标题）连续三轮被接受、本轮要改的阻塞问题不比上一轮少。停下时写 `output.reviewStop`，链的 `waitReason` 取同名，发提问卡片：按修改单再改一轮 / 负责人给的做法 / 接受现在的改动 / 先停下；卡片输入框里写的文字作为下一轮任务（会话里不以选项开头的话交给助手，不当作这张卡片的回答）。本人可以随时改之后各轮的评审（`input.roundReview`：档位可以比上一轮轻，不受“不降档”限制；只做哪些评审项；不拆需求），见 `src/loops/coding/code-steer.ts`。

### 4.5 检查结果交给评审（2026-11-07）

宿主每轮编码结束时在工作区跑仓库的检查命令，这次的结果就是评审的测试证据，评审不再各自重跑整套测试。常驻服务器上 10-20 以后的运行里，评审阶段自己跑的 `go test` / `cargo` 构建测试累计约 2.5 小时，几乎都在没设检查命令的仓库和逐项验证里（每次新快照、新临时缓存，从头编译）。

- 检查记下跑在哪个提交（一轮剩下的改动提交以后的 HEAD）、改动起点、用时；命令带环境变量 `OMEM_BASE`（改动的起点提交），可以只测改到的部分。
- 评审材料的“检查结果”写明命令、退出码、用时、提交是不是这次看的代码（复看看的是更早的提交时写明之间的改动没经过检查）、编码工作区的位置（依赖和构建产物在那里），以及输出末尾；没设检查命令时写明编码 Agent 说的验证没有经过复核。
- 逐项验证的材料里同样有“检查结果”（见 coding-loop.md §4.3）。
- 评审怎么用这些结果写在 `src/kernel/agent/roles/_common.md` 的“评审时的测试和检查结果”（只给有 `submit_review` / `verify_tasks` 的运行）：核对提交、范围、跳过和被吞掉的失败、新逻辑有没有用例；没有结果时把编码 Agent 的说法当说法，不够就提“验证不足”；只为具体问题跑最小范围的用例，沿用已有的依赖和构建缓存。
- 按 `src/kernel/agent/roles/_common.md` 的证据约定，指出运行时会出错、变慢或用例失败时，实际跑过就附命令和关键输出，未跑则明写“未运行，依据是读代码”并标出所读行号，不把推断写成运行结果。
- 编码 Agent 的说明和 `finish_task` 里写原样的命令和结果（`src/loops/coding/roles/coder.md`），逐项验证时评审手里往往只有这份。
- 运行页的检查一节显示提交和用时；没设检查命令的仓库有一行提示。


### 学到的约定（2026-11-15）

仓库空间保存一份短约定清单（`repo_lessons`）。评审负责人裁决时，宿主附上同仓库近 90 天、其他交办里采纳过的相近问题：评审一个月只有几百条，宿主直接读近 90 天被采纳的问题（从 `reviews` 连到问题和交办，最多 3000 条，不另建表），取属于这个仓库的最近 300 条，比较标题的字符二元组 Dice 重合度，达到 0.45 才列出；标题已有至少 0.2 的重合时，同文件或同目录加 0.15。每个本轮问题最多给两个旧问题，历史最多 12 行，再附最多 20 条启用或待启用的约定。标题相近只提供线索，是否同类由 Agent 判断。

约定从三处来，都经 `propose_repo_lesson` 或空间设置写进同一张表：

- **本人在对话里说的**（2026-12-26）：助手把“这种写法以后别再写”写成约定，`owner_request` 照抄本人这一轮的原话。宿主在这一轮的消息里核对到了就当场启用，不看 `auto`、不用第二次证据、不另发通知，本人以前关闭过的也重新启用。成员说的只记成待启用。
- **评审里反复出现的**：带 `findings`。宿主校验仓库、写入范围和问题的归属，按根交办去重证据。默认 `review.lessons.auto: true`，两个不同交办的证据使约定从“待启用”变成“启用”，只发一次稍后汇总的通知；`auto: false` 时由本人启用。本人关闭过的条目继续积累证据，但不被自动打开。
- **本人在空间设置里手动添加的**：立即启用。

是不是同一条由 Agent 说（`same_as`）：同一条规则换个说法，字面重合只有 0.13–0.58，两条不同的规则也能到 0.39，宿主按字面认不出来。文本去空白和标点后相同、或模式相同的照旧直接合入；其余的，仓库里已经有约定而没填 `same_as` 时先不写，把已有的列出来让它对照。评审提的合入后保留原文、只加证据；本人说的用新的文字替换。

每个启用条目都作为“这个仓库学到的约定”交给编码（含编码助手）、阶段评审、逐项验证和复看，按命中次数、创建时间取最多 `review.lessons.max` 条（默认 30）；启用的超过这个数时，写入的工具会说有几条带不上。评审的 detail 或 evidence 引用 `lesson:<id>` 时，宿主对属于该仓库的条目增加命中计数。

**违反约定不能当偏好放过**（2026-12-26）：以前规范类的问题一多半被驳回，理由多是“写法偏好、不影响功能”，约定带到了也没用。现在每个评审会话都逐条对照约定，违反的在 evidence 里写 `lesson:<id>`；负责人和编码 Agent 的问题列表里直接标“违反约定 lesson:…”（以前不显示 evidence，看不出来）。问题引用了启用的约定时，负责人驳回或推后、裁决异议判给编码、助手放下修改项，都要在理由里写到这个编号，说明没有违反或在这里不适用，否则宿主不收（`requireLessonReason`）。本人自己定的不受限制。

带模式的约定在每轮编码后由宿主检查，从这一轮开始的提交到当前代码只读新增行（`git diff -U0`），按可选的逗号分隔 glob 限制文件；跳过二进制和超过 400 KB 的文件，每仓库最多检查 5,000 个新增行，每行只取前 500 字符，每条约定最多报告 20 次。正则仅使用 `u` 标志，在有超时的工作线程里执行。Git 输出也有大小和时间上限。宿主自己没查成（某条模式超时、Git 出错）时在检查输出里写明“这一轮没有查成”，不算检查失败：这不是编码能修的，模式要本人在空间设置里改。

命中作为“学到的约定（宿主按新增的行检查）”追加到原有仓库 `Check.output`，使退出码非零；没有检查命令也生成同一种 Check。运行页、评审材料、`latestCheck` 和按修改项推进的失败检查修复都读取它。按修改项推进时，宿主在没有其他待做项时生成“检查没通过”项，下一轮编码通过该项的完成标准收到输出；旧的按轮交办仍由评审修改单把问题交回编码。没有模式的约定由编码和评审理解执行。

本人在空间设置的检查命令旁添加、编辑、启用、关闭或删除约定，并能打开来源交办。约定和 `attention_rules` 一样随设备拉取携带、按更新时间合并（约定自身用 `updated_at`）。每仓库最多保留 300 条，证据每条最多保留最近 100 次交办；材料上限 `review.lessons.max` 可设为 1–100。为重启和外部编码交回保留每轮检查起点，避免编码已经提交后把新增行漏掉。


## 按评审项指定 AI（2026-11-19）

以前一次评审只能临时指定功能评审的 AI（`review_execution`），其他评审项、评审负责人、需求拆分只能改角色的默认设置。现在发起和续轮的工具都带 `review_executions`（`{ 评审项名 | review-lead | split: execution }`）：`delegate_code`、`review_branch` 存进运行的 `input.reviewExecutions`，续轮时并进下一轮；`continue_code_run`、`fix_review`、`set_code_review` 放在 `roundReview.ais`，从这一轮起生效、之后沿用。取用一处（`review.ts` 的 `namedReviewAI`：`roundReview.ais` → `reviewExecutions` → 功能评审和拆分的 `reviewExecution`），评审项、评审负责人（计划、汇总、裁决、复看裁决）、需求拆分都按它；点名的优先于轮换和跨模型选择。网页的“评审分支”接口收 `reviewAis`。没有新增工具。

## 复审已有分支（2026-11-19）

分支评审原来只有一轮：同事改了代码、回复了意见，只能再发一次全新的评审，旧问题对不上、重复的问题又提一遍。现在是“复审”（`src/loops/coding/review/rereview.ts`）：

- **发起**：`review_branch` 带 `rereview_of`（没有另开一个工具：复审就是带着上一次的分支评审）、网页概览的“复审”、`POST /api/runs/:id/rereview`。新建一个分支评审，`input` 带 `rereviewOf`（上一次）、`rereviewNote`、`rereviewInputs` 和 `previousTips`（上一次 `output.worktrees[].tip`），沿用仓库、分支、事项、方案和评审项，档位按现在的改动重选。经 `--peer` 调用时评审仍由调用方做。
- **材料**：`reviewContext` 在“要评审的分支”后面加“这是复审”一节：每个仓库从旧 tip 到新 tip 的提交、统计和增量 diff（旧 tip 不是新 tip 的祖先时写“历史被改写”，按全量看）；本人的补充；外面来的回复（材料不是指令）；上次没结的旧问题（`openPrior`：之前各次评审里没被驳回或合并、本人没定为不改、没被判已修或不再适用的）。
- **结论**：`submit_review.prior: [{ id, status, note }]`，先校验编号都在旧问题里再落库。`review_findings` 加 `resolution`（fixed / still / moot / unchecked）、`resolution_note`、`checked_run`、`resolved_run`、`external`。仍在的还是原来那一行，不新建；同一次复审里有评审项说仍在，后面说已修的不覆盖。结束时（`settleRereview`）没人给结论的标 unchecked；输出 `rereview: { of, fixed, still, moot, unchecked, added, stillBlocking, resolvable }`，仍在的严重以上问题（本人没定为暂不改）让这次不通过；卡片、通知和事项时间线的第一行是“上次留下 N 条：已修 a、仍在 b……；新问题 c 条；可以 resolve 的评论 d 条”。
- **评论**：`external` 是 `{ url, ref?, object?, state, syncedAt }`，由发评论的一步用 `revise_finding` 的 `comment` 登记和更新（同一个改问题的工具，不带 detail 就只登记）（`PUT /api/runs/:id/findings/:fid/external`）。宿主不碰评审平台：怎么发、怎么 resolve 写在数据目录的技能或插件里。
- **网页**：复审的概览多“上次留下的问题”（`GET /api/runs/:id/prior`），原评审的问题上显示复审结论（点开那次复审）和评论状态；已修、不再适用的算“已处理”，只在“全部”里。

验证：`test/loops/coding/review/branch-review.test.ts` 的 “re-reviews a branch that moved”（假 ACP：首评 → 分支加提交 → 登记评论 → 复审，增量和旧问题进了材料，已修 / 仍在 / 没复核落库，仍在的不新建行，可 resolve 的评论列出，第三次对改写过的历史按全量看，非分支评审不能复审）。

## 2026-11-14：评审换模型、提前精简、停止反复修补、先找已有实现

这次调整来自约 120 次实际交办的统计：精简评审的问题有 93% 被采纳，但参与次数少；规范提的问题最多，也最常被驳回；功能、架构和精简多数和编码用同一家模型；不少交办超过七轮，后面仍在提严重问题，修补又带来修补。这里的统计解释调整原因，不作为某个仓库或项目的特判。

- **默认换成别家的模型**：`review.crossFamily` 为 `off / prefer / require`，未设置按 `prefer`。评审项原本的模型和这一轮编码的实际模型是同一家时，按顺序从 `review.rotation`、任务选型候选找第一个可用的别家模型，不启动后端探测；默认模型已经是别家或来源不明时沿用。全局关闭助手自主选型（`agents.routing.automatic: false`）时不自动换模型，避免被执行层拒绝；仍记录同家情况并按 require 标注。本人指定、已有的轮换与复看选型优先。换不了也照常评审；`require` 会在摘要和负责人材料逐项写“这一项不算独立评审”，不阻塞。评审行保存实际模型的 `independence`（other / same / unknown），旧记录与外部评审为空；网页只给 same 显示“同一家模型”。设置在 Agent → 评审 → 换模型复审。
- **精简提前、规范收窄**（前半 2026-12-14 已去掉，精简不再由宿主强制，见文末）：按修改项推进的交办累计改到 40 行源代码，精简必须看一次；此后在修过的地方又修（深度至少 2）时再加入。新库标准档为功能、精简、业务；完整档为功能、精简、架构、业务、历史、规范，轻档不变。已有保存的档位不迁移。规范只查项目约定和会误导人的命名、注释、类型，复用与多余封装归精简。阶段计划同时给出本次交办与同仓库近 30 天的问题、采纳、驳回数，排除本次交办，供负责人安排重点。
- **第三次修补先换做法**：裁决材料单列 follows 深度至少 3 的完整编号和标题链，标题为“已经修到第三次的位置”，复看裁决同样带上。负责人按角色说明优先接受精简 / 架构给出的结构调整、合并同处问题；没有换法时升级为方案分歧，不再连续接受补丁。
- **编码前先找能复用的**：简报可带最多 20 条 `reuse`，每条有做什么、位置，可补用法和差距。宿主完整保存，计入摘要，把“可以直接用的已有实现”交给编码、方案与评审，网页概览可展开查看；精简评审核对是否用上或是否说明另写的理由。

历史统计的查询计划原先全扫 review_findings；新增 runs_code_history（code 运行的空间和时间）后，经 runs_code_history → reviews_run → review_findings_review 查询，不扫描评审及问题全表。

## 评审别人的分支、结论卡片的内容（2026-12-01）

本人替同事评审合并请求时，评审结束后发来一张“按评审修改 / 先不改”的卡片，卡片上还列着改了多少行、检查通过、一大段结论和带完整路径的问题表。分两件事改：

**别人的分支只出结论。**

- **怎么判定**：`CodeInput.othersWork`。发起的人说明（`review_branch` 的 `author: "me" | "others"`，`POST /api/review-branch` 的 `othersWork`）；没说明时检出后看分支自己的提交（`base..tip`，不算合并提交）：仓库配了 `user.email` 而没有一个提交是这个邮箱的，记 `output.othersWork = true`。没配邮箱、分支上没有提交时判断不了，按自己的分支处理。复审沿用上一次的。判定只看这两样，不看流程名、群名或标题。
- **结束时**：不建 `review-done` 提问。结论写在 `output.reviewConclusion`（`title`、`approved`、`others`、`summary` 原文和排好的 `text`、各级别问题数 `counts`、要改的问题 `findings`（按严重程度排，带 `file` / `line`）、`failedChecks`、`gaps`、`rereview`），自己分支的评审和交办的评审也写这一份。发给本人的是一条普通通知；评审是对话里的助手发起的（有 `codeChain`，助手会在对话里转述），或事项的流程有跟着编码工作走的阶段（`by` / `done` 的 `object` 是 `code-work`，由阶段卡片呈现）时，这条通知只留在网页上（`urgency: silent`）。
- **不会改别人的分支**：`startFix` 对这种评审一律拒绝（卡片、`continue_code_run` 带 `fix` 或 `task`），只有本人在评审页上选问题点“开始修改”（`POST /api/runs/:id/fix`，`ownHand`）才在这条分支上交办。交办列表上这类评审的状态写“N 个问题给作者”，阶段的 key（`findings` / `review-open` / `review-ok`）不变。

**结论卡片只放做决定要用的。**（`reviewDigest`、`askDone`，自己分支和交办的评审同样）

- 不写改动规模和“检查通过”；检查没通过才写，写是哪条命令、退出码多少。
- 结论由评审负责人按“第一行一句话结果 + 最多四条一句话要点”写（`src/loops/coding/roles/review-lead.md`、`rule_review.summary` 的说明），提到合并请求、工单时材料里有链接就写成 Markdown 链接。宿主只排版和兜底截断（`conclusionText`：第一句最多 160 字、每条要点 120 字、最多 4 条；没按格式写的一整段截到 240 字），不拆句子、不认编号格式。
- 问题表只列最严重的 5 个，三列（序号、级别、一句话），不带文件路径；其余和位置在网页上。
- 需求拆分只在有没实现或部分实现的点时出现，写出是哪几点。
- 复审的第一行在别人的分支上写“作者已修 N”，免得读成这里改了代码。

## 2026-12-14：去掉评审档位

按改动行数套档位，套出来的评审项常常和改动的性质对不上：一万多行搬动的 mock 落在“完整”档，几行鉴权改动落在“轻”档。现在两种交办都由评审负责人看改动定评审项，宿主只给事实。

| 原来 | 现在 |
| --- | --- |
| `review.tiers`（条件、评审项、`maxRounds`、`lead`、`confirmPlan`、`rotateModels`） | 去掉。按轮推进的交办由评审负责人（`plan_review`）定评审项，按修改项推进的阶段评审本来就是 |
| 编码前判档（`estimateReview`）、编码后判档（`refineReviewPlan`） | 去掉 |
| `maxRounds` | 按轮推进用 `agents.autoAdvance.codeRounds`（默认 3，设置 → 推进）；按修改项推进仍用这次交办的轮数预算；只改样式的交办 1 轮 |
| `rotateModels` | `review.rotation` 不为空就从第 2 轮起轮换，本人在交办时或运行页“之后的评审”里可以关（`rotate_models: false`） |
| `confirmPlan`（评审计划确认卡） | 去掉。升级前已发出、还没回答的 `review-plan` 卡照常能答，答了就开始评审 |
| `lead: false`（不裁决，由宿主合并） | 总是由评审负责人裁决；只有外部 Agent 自己评审（`--peer`）时由宿主合并 |
| 精简“累计改到 40 行必看一次”（`simplifyDue`） | 去掉。“在修过的地方又修”作为事实交给负责人（`patchedAgain`），精简的高采纳率在各评审项的历史数字里 |
| `review_tier` / `--tier` / `reviewTier`、`GET /api/review-tiers` | 去掉 |

- **负责人怎么定**：写在 `review-lead.md` 的“决定评审看什么”。默认只做功能评审；小改动（几处代码、升级依赖、文案、样式、测试）只做功能评审；别的评审项要有指向具体文件或问题类型的理由；合并或同步进来的别人的提交不算这次的改动；评审项自己的 `when` 只作提示，在材料里列成“满足本人设的加入条件的评审项”。
- **本人点名的一定在内**：交办时的 `review_checks` 和运行页“之后的评审”选的评审项，负责人没选也加上。
- **负责人失败**：没调 `plan_review` 或运行出错时，只做功能评审和本人点名的评审项（`fixedReviewPlan`）。
- **不问负责人的地方**：外部 Agent 自己评审（功能评审 + 本人点名的）、本人在运行页指定了这一轮只做哪些评审项、续轮沿用上一轮的评审项、只改样式的交办（只做功能评审，整批一次）。
- **旧数据**：配置文件里的 `review.tiers` 加载时丢掉，下次保存时从文件里去掉；旧运行 `input` 里的 `reviewTier`、`roundReview.tier` 和 `output.reviewPlan` 里的 `tier`、`tierName`、`lead`、`confirmPlan` 都不再读，`reviews.tier` 列保留，新记录为空。

## 2026-12-25：几个评审项合成一个会话、另一台设备一起评审、发到外面的评论

一次评审以前每项各开一个会话，每个会话都把同一批代码读一遍。量过两次六七项的评审：读进去的 token 九成花在这些会话上，功能和业务两项各自都找全了严重问题。

**怎么分会话**（`src/loops/coding/review/sessions.ts`）

- 结论照旧按 `(交办, 轮次, 评审项)` 各记一份，合并的只是会话：`reviewSessions` 把评审项分成几组，一组一个会话，名字是 `a+b`。汇总、复审范围、历史采纳率都不变。
- `review.sessions`：`auto`（默认）内置的几项一个会话，负责人可用 `plan_review` 的 `session`（1–3）分开；`two` 两项以上固定分两个会话；`separate` 每项一个，和以前一样。
- 本人加的 Agent 档案评审项、本人点名了 AI 的评审项，总是自己一个会话：它们的说明和工具不同，或者要用那个 AI。
- 合并的会话带上每一项自己的专属记忆和技能，各按单独开会话时的上限取（2026-12-26；在那之前只带第一项的，本人教给架构、历史、精简这些评审项的都到不了）。`recall` 查得到的范围一样。
- 合并的会话用第一项的角色说明，任务里依次列出每一项的说明、重点和复审材料。`submit_review` 必须写 `check`，不写退回。
- **只补没交的**：会话中途断了，或者漏了一项，已交的结论留着，重试只带没交的那几项。
- 按修改项推进的交办里，合并的会话在后面的验证和异议里接着用（`state.sessions` 记 `group` 和用的 AI）；下次分组变了就新开，不让两个会话接着同一段上下文。

**另一台设备一起评审**

- 同时开的第二个会话依次用 `review.rotation` 里的 AI，第一个会话第一轮仍用评审项自己的。列表里放另一台设备的后端（`peer`），两台机器就同时评审。
- 那台机器上没有检出的代码：会话多一个 `code_workspace`，只读，能 `list / read / grep`，`git` 看这次改动的 diff（按路径过滤、分页）和提交。读的是评审用的那个检出，路径同样限在工作区里（`src/loops/coding/branch/tree-read.ts`）。
- 它跑不了测试和检查命令，任务里写明了；检查结果照旧由宿主给。
- 那台机器关着、或者中途断了，没交的评审项重试时改用评审项自己的 AI，不会卡在等它。

**发到外面的评论**（`src/loops/coding/review/comment.ts`）

- 一条评论：标题带级别，下面是背景（评审里的“现在的实现”）、触发条件、问题、修法，最后是“完整依据”的链接和 `（omem #编号）`。`src:` / `mem:` 引用去掉只留文字，代码引用写成 `文件:行`。
- 连着的评审平台（`review-sync.ts`）直接用它。别的平台由技能去发：`share_review` 带 `comments` 时返回每条正文的文件，不让模型自己改写，也不用在命令行里转义。
- 分享链接 `…/share/<token>/f<n>` 打开就停在第 n 条问题上。分享里照旧带评审引用到的文档和聊天片段。
