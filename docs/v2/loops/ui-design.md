# 界面设计协作：设计助理、原型、检查与走查

状态：2026-12-10 设计第三版。第一批五包已实现：Figma 读写工具和连接共享（A1，见 9.1、9.2）、设计规范库（A2，见 4.1）、设计助理（A3，见 5.1、5.2）、预览对成员和访客开放（A4，见 6.4）、源码检查（A5，见 8.2）。第二批已实现：页面规则检查器（B1a，见 8.3）、页面快照的两个来源（B1b，见 8.3）、检查结果的存取和接进编码流程、评审（B1c，见 8.1、8.5）、仓库里的原型（B2，见 6.1）、独立页面（B3，见 6.2）。第三批里对照检查的比较引擎（C2a，见 8.4）和它的接线（C2b，见 8.4、8.5）、确认的原型转成正式代码（C3，见 6.5）、原型的批注和成批修改（C1a，见 7.1）、预览转发层的 Mock（C4，见 6.1）、样式补丁和只改样式的交办（C1b，见 7.2）已实现。网页的设计页（规范、简报、原型、检查，见第 15 节）已实现。扩展侧边栏的“走查这一页”（X1，见 8.6）已实现。Figma 插件（D1，见 9.3）已实现，还没在真实 Figma 里跑过。用户文档在文档站 `site/features/uidesign.md`。第 12 节是可以并行交办的分包，第 13 节是已经定的和还要核实的。

名字：这件事在代码里叫 `uidesign`。`design` 已经指“技术方案”（`src/loops/designs/`、`read_design`、`submit_design`、角色 `tech-designer`），不再混用。

## 1. 要解决的

设计同学、产品、前端之间有三类反复花时间的事：

| 事 | 现在怎么做 | 花时间的地方 |
| --- | --- | --- |
| 临时的小需求要设计确认（加个弹窗、改个文案位置） | 产品在群里问，设计来回了解背景后答 | 背景和前后链路没说清，设计判断会偏；稿子本身很简单 |
| 出页面的设计，开发照着还原 | 设计在 Figma 出稿，或产品在业务仓库里直接做可点的原型，开发再接成正式代码 | 稿子到代码细节还原不到位；原型到正式代码要拆掉演示用的东西、补真实逻辑 |
| 检查界面对不对 | 设计对着页面一处处找、截图、标记；写代码时没人查规范 | 发现和标记全靠人；问题留到走查才暴露，改完还要再等一轮 |

目标是三件：

1. **设计助理**：在群里认出和设计有关的提问，先向提问的人问清楚，再告诉设计同学要拍板的是哪一点。规范已经覆盖的直接给做法。
2. **原型**：在业务仓库的真实页面上直接改出可点的原型（带仓库级的 Mock 场景），或做一个独立页面，或在 Figma 里画。产品和设计在页面上、飞书里提修改，确认的那一版是开发和走查的基准。
3. **检查与走查**：写代码时就按界面规范查，交任务和评审时再查一遍；有设计稿或确认过的原型时逐层对比。问题成批交给人确认，选中就能改，改完马上看到。

## 2. 现状和缺口

| 已有的 | 能直接用上的 | 缺口 |
| --- | --- | --- |
| 持续跟进的规则（[situations.md](situations.md)） | 认出一类事、开一次跟进、机器人在群里问答、草稿档、每次的小结和经验 | 成员不能自己建这类规则；要由本人建、设“为成员做”（`runAsFor: member`） |
| Agent 档案、技能、插件自带档案（`plugins/<id>/agents`） | 几个处理者都能做成档案 | 仓库没有内置档案的播种，只有插件能带 |
| 交办工作区的预览（[preview.md](coding/preview.md)） | 起开发服务、认端口、空闲回收 | 只对本人开放、只能挂在交办编码的运行上、要用 `omem peer open` 的本机转发；成员和没有账号的人打不开 |
| 交办编码（[coding-loop.md](coding/coding-loop.md)） | 工作区池、依赖常装、编码会话跨轮沿用 | 发起交办只限本人；每轮带检查和评审，改一处样式也要等一整轮 |
| 浏览器扩展的“选择”和 Mock 集 | 选元素、看样式、量间距、截图、备注；Mock 集有接口、变体和场景 | 选中的内容只能开一轮助手对话，不能直接变成修改；读页面没有计算样式；Mock 只在装了扩展的浏览器里生效 |
| 界面块（[interactive-ui.md](../kernel/interactive-ui.md)） | 带图片的选项、表单，网页和飞书卡片都能答；`ask_user` 的 `to` 可以问成员 | `ui_page` 是单个 HTML、只有创建者能开 |
| 运行产物（[artifacts.md](coding/artifacts.md)） | 截图、报告按运行存，带 key 的地址不登录也能看 | 插件工具存不了图片和二进制 |
| 评审的检查项 | 加一个检查项只要一个档案和 `review.checks` 里一条配置 | 没有界面规范这一项；编码过程中也没有 |
| Figma 平台包 | 读文件大纲和评论；`connect_request` 能读任何 GET 接口 | 节点属性、渲染图、变量没有整理成工具；没有写 |

两件外部事实：

- **Figma**（按官方文档，2026-12）：REST 能写的只有评论、开发资源、变量（仅企业版）和 webhook，改不了图层。改图层要么用官方远程 MCP 的写画布工具，要么自己做 Figma 插件。官方 MCP 不用：它走浏览器 OAuth，回调落在跑后端的那台机器上，常驻服务器上的成员完成不了登录；它还只放行名单里的客户端。
- **有的团队已经在业务仓库里做原型**：仓库里有自己的原型运行时，用需求清单、开关、地址参数和 Mock 场景，在真实页面上展示候选方案，模拟不同身份、权限和数据状态；评审确认后再把原型代码迁成正式代码，拆掉演示依赖、接真实接口。这条路已经跑通过，问题集中在两头：原型只有装了环境的人能做和看，迁成正式代码时交互、加载、接口约定会暴露一批问题。

## 3. 总体做法

### 三条出稿的路

走哪条按情况分，不交给模型判断：

| 情况 | 路 | 数据 |
| --- | --- | --- |
| 在现有页面上改、加入口、涉及多种身份和状态 | **仓库里的原型**：在业务仓库的分支上直接改代码，真实页面里看 | 仓库级的 Mock 场景 |
| 全新的、和现有代码没关系的页面，或只是示意 | **独立页面**：原型工作区里的一个页面 | 写死在页面里，不需要 Mock |
| 新的视觉、要推敲形态、最后要交 Figma 稿 | **Figma**：设计同学主导，助手读稿、查规范、走查；AI 在画布上画要等 Figma 插件（最后一批） | 无 |

三条路的产出都是“原型的版本”，批注、确认、检查和后面的走查是同一套。要快的时候走前两条：Figma 这条路每次都要人打开 Figma 和插件，做不到随叫随出。

### 能用组件就用组件，用不上的自己画

真实的界面做不到全用组件库：组件的样式常被项目覆盖，有些块是设计同学自己画的，没有对应组件。所以无论写代码还是画 Figma，都不限制“只许用组件”：

- **优先用组件**，变体对得上就不手写。
- **覆盖组件样式**是允许的，项目里常见的覆盖记在规范里，检查时算预期内。
- **自己画**的部分只受 token 和规则约束（颜色、间距、字号在档位里，文字不被裁掉，对比度够），并且登记成“项目自有的块”，下次能认出来、能对照。

质量靠检查，不靠限制手段。检查用程序做（计算样式、是不是 token、组件有没有被替代），所以结果不取决于用了哪个模型；模型弱的时候收窄它的自由度（只做填空），模型强的时候放开。

### 对象

```text
设计规范（每个空间一份，可继承）
   │ 约束                 │ 检查
   ▼                      ▼
简报 ──▶ 原型（仓库分支 / 独立页面 / Figma 画稿）──▶ 版本 ──▶ 确认的版本 ──▶ 转成正式代码 ──▶ 走查
 ▲           ▲ 批注（预览页、扩展、飞书、Figma 评论）          │ 基准                          │
 │           └─────────── 快改 ◀────── 问题清单 ◀─────────────┴──────────────────────────────┘
群里的提问
```

每个原型和每次走查都记下走的哪条路、几轮、问题数和耗时，数据页按路统计，用来回答“哪种更省”。

## 4. 设计规范库

一份规范是数据目录里的一个目录 `library/_uidesign/<规范名>/`，随 library 的 Git 留版本。规范内容属于各团队，不进仓库；仓库只带格式、检查器和一份用公开组件库写的示例。

| 文件 | 内容 | 谁用 |
| --- | --- | --- |
| `tokens.json` | 颜色（按主题）、间距档、圆角、字号字重行高、阴影 | 检查器、出原型的 Agent |
| `components.yaml` | 组件对照：Figma 组件、代码组件、变体怎么对应，什么时候用；允许的样式覆盖；项目自有的块 | 检查器、出原型、Figma 绘制 |
| `patterns/<id>.md` | 页面模式：什么时候用、由哪些组件和自有块组成、有哪些状态、关键尺寸；带一个样板的页面快照 | 设计助理（判断规范是否覆盖）、出原型、走查 |
| `rules.yaml` | 硬规则的开关和参数，例外清单 | 检查器 |
| `README.md` | 给 Agent 和人看的总说明：范围、主题、和上一级规范的差别，软规则 | 所有处理者 |

```yaml
# components.yaml
- name: Button
  figma: { key: "<组件集 key>", names: [Button, 按钮] }
  code: { import: "@acme/ui", component: Button, classPrefix: acme-btn }
  variants:
    Type: { Primary: { prop: type, value: primary, class: acme-btn-primary } }
  use: 一个区域里主操作最多一个 Primary
  insteadOf: [原生 button, 带点击的 div]     # 这些情况应该用它
  overrides:                                  # 项目里允许的覆盖，检查时算预期内
    - { where: ".refund-toolbar", props: { height: 28, fontSize: 12 }, reason: 工具条里用紧凑尺寸 }
- name: 数据卡片
  kind: custom                                # 项目自有的块，没有组件库组件
  code: { path: "src/blocks/StatCard" }
  key: { radius: 8, pad: [16, 16, 16, 16], titleSize: 14, valueSize: 24 }
  sample: patterns/samples/stat-card.json
```

```yaml
# rules.yaml
extends: base                 # 继承另一份规范，本文件只写差别
rules:
  - { id: token-color, level: error }          # 颜色必须是 token
  - { id: spacing-scale, level: error, allow: [1] }
  - { id: font-scale, level: error }           # 字号、字重、行高在档位里
  - { id: raw-control, level: warn }           # 手写了 insteadOf 里列的东西
  - { id: component-override, level: warn }    # 覆盖了组件内部样式，又不在 overrides 里
  - { id: text-overflow, level: error }        # 文字被裁掉又没有省略号
  - { id: contrast, level: warn, min: 4.5 }
  - { id: pattern-consistency, level: warn }   # 同一页面模式、同一种自有块的关键尺寸和样板不一致
exceptions:
  - { rule: spacing-scale, page: "/refund/*", selector: ".timeline", reason: 时间轴刻度, by: u_lin, at: 2026-12-10 }
libraryClasses: [acme-]       # 组件库的类名前缀：带这些类的页面元素是组件库自己的
```

- **四层**：token、组件和自有块、页面模式、项目覆盖。项目覆盖就是另一份 `extends` 上一级的规范。空间用哪份由空间设置 `uidesign.spec` 指定，仓库空间不设时跟所属空间；一个仓库两端都有时用 `uidesign.specs` 按目录和页面另配几份（4.2）。
- **交互**：页面模式里的“状态”一栏列出空、加载、出错、超长、无权限、不同身份等。原型要逐个状态能切到，检查逐个状态查。
- **从哪来**：token 从 Figma 变量和样式导入（`figma_tokens`），和组件库主题对一遍；组件对照由 Agent 读 Figma 组件库和仓库的代码索引起草，人确认；页面模式和自有块的样板用扩展在线上页面采快照。
- **怎么改**：Agent 只能提议（`uidesign_spec_propose`），有 `uidesign.spec.edit` 的人在规范页接受或改。检查里被忽略的问题可以一键记成例外或“允许的覆盖”，带范围、理由和人。反复出现的自绘块，检查器提议登记成自有块。
- **软规则**（层级、密度、文案语气）写在 `README.md` 和页面模式的正文里，由模型看截图判断，拿不准的列给设计同学，不由模型自己放行。

### 4.1 已实现的部分（A2，2026-12-10）

代码在 `src/loops/uidesign/spec.ts`（读、校验、继承、空间用哪份、写文件）、`spec-proposals.ts`（提议）、`spec-text.ts`（工具输出）、`http.ts`（接口）。示例规范在 `test/fixtures/uidesign/example-spec/`。

| 项 | 实际做法 |
| --- | --- |
| 缺文件 | 按空处理，只有 `tokens.json` 也是一份规范；`tokens.json` 里的各项都可省（继承时只写差别） |
| 校验 | zod，未知字段也报；`SpecError` 带文件和字段，YAML 写法错给行列；另查组件重名、规则 id 重复、主题不在 `modes` 里、页面模式 frontmatter 的 `id` 和文件名不一致 |
| 页面模式 | `patterns/<id>.md`，开头必须有 frontmatter（至少 `title`）；`patterns/samples/<名>.json` 是样板，只校验是 JSON |
| 继承 | token：颜色、阴影、行高按名字逐个覆盖，`space`、`radius`、字号、字重、`modes` 给了就整组替换；组件按 `name`，子规范的字段盖在上一级的条目上、`overrides` 追加（所以只写 `name` 和 `overrides` 就是给继承来的组件加覆盖）；页面模式按 `id` 整篇替换；规则按 `id`，字段盖在上一级的规则上；例外追加；容差逐键，没写的用默认值；README 上一级的在前，本规范的接在“规范 X 在 Y 之上”下面 |
| 空间用哪份 | 空间设置 `settings.uidesign.spec`；没有时仓库空间看所属业务空间，分支和交办索引看它的仓库。按目录和页面另配的见 4.2 |
| `loadSpec` | 没指定、或指定的规范不在知识库里，返回 null；规范读不了时抛 `SpecError`（检查器应把它报给人，而不是当作没有规范）。按每个文件和目录的 stat 缓存，两秒内改过的不缓存；omem 写完清缓存 |
| 写文件 | 先把这份规范和所有继承它的规范按新内容读一遍，都能读才落盘并提交知识库（只提交 `_uidesign/<名>`）。写一整份 tokens 有单独的入口，给 `figma_tokens` 的结果用 |
| 提议 | 表 `uidesign_spec_proposals`，一条提议一项改动：`component`、`custom-block`、`override`、`exception`、`pattern`、`rule`、`token`（`path` 是 `color.<名>`、`shadow.<名>`、`font.lineHeight.<名>` 或整组的 `space` 等），带 `reason` 和 `evidence`。提议时就校验；默认改空间直接用的那份，`spec` 可指继承链上的上一级。接受时那一项在提议后被改过返回 409。YAML 文件按文档改，原有注释保留 |
| 权限 | `uidesign.spec.edit` 是全局能力，默认谁都没有。读：能读的空间用到的规范和它们继承的；写和接受还要求那份规范对他可见（新建的规范除外），接受时提议来自的空间他也要能读 |

接口：

| 接口 | 做什么 | 权限 |
| --- | --- | --- |
| `GET /api/uidesign/specs` | 列出能看的规范：继承谁、哪些空间直接用、组件和模式数，读不了的带 `error`（文件、字段） | 登录 |
| `GET /api/uidesign/specs/:name` | `chain`（继承链）、`own`（本规范自己的文件内容）、`merged`（合并后）、`files`（原文）、`error` | 登录，按空间可见 |
| `PUT /api/uidesign/specs/:name/files/*` | `{content}` 写一个文件 | `uidesign.spec.edit` |
| `PUT /api/uidesign/specs/:name/tokens` | `{tokens}` 写一整份 `tokens.json` | `uidesign.spec.edit` |
| `GET /api/uidesign/specs/:name/proposals?status=` | 提议列表（默认 pending，只列能读的空间来的） | 登录，按空间可见 |
| `POST /api/uidesign/specs/:name/proposals/:pid/accept`、`/reject` | `{note?}` 接受（落盘、提交）或拒绝 | `uidesign.spec.edit` |

### 4.2 一个空间按目录和页面用几份规范（已实现，F2，2026-12-11）

真实的仓库常常两端都有：`apps/**` 是 PC 端（一套 PC 组件库、字号 12/14/16/18），`wap/**` 是移动端 H5（另一套移动组件库、字号 10–20 共八档）。只能配一份时，要么二选一，要么并成一份（移动端的字号在 PC 代码里也算合规）。平台不同就是不同的规范，公共部分靠 `extends` 共享；一份规范里不分平台。

空间设置在 `uidesign.spec` 旁边加 `uidesign.specs`：

```yaml
uidesign:
  spec: example-shop-pc          # 默认的那份
  specs:
    - spec: example-shop-mobile
      label: 移动端 H5            # 给人看的名字，可不写
      paths: ["wap/**", "libs/h5_lib"]        # 仓库里的相对路径，glob 或目录名
      pages: ["/m/**", "*.m.example.com/**"]  # 路径 glob，或 主机/路径 glob；可不写
      maxWidth: 500              # 视口宽度不超过它的页面算这一份；可不写
```

| 项 | 实际做法 |
| --- | --- |
| 匹配顺序 | 数组里靠前的先中；都不中用 `uidesign.spec`；它也没有时这个位置“没有规范” |
| 一行怎么算中 | 文件只看 `paths`（`posix.matchesGlob`，写目录名或 `dir/**` 时目录本身和下面的文件都算）；页面先看 `pages`，不中再看 `maxWidth`（视口宽度 ≤ 它）。`/` 开头的页面写法和地址的路径比，不带 `/` 的（`*.m.example.com/**`）和“主机/路径”比，只给路径的页面只认前一种；omem 预览（`/pv/<预览>/…`）按里面的页面路径算 |
| 继承 | 第一个有 `spec` 或 `specs` 的空间说了算（交办索引 → 仓库 → 业务空间）；有其中一项就整个用自己的，不和上一级混合 |
| 校验 | 保存空间设置时（`src/core/spaces.ts`，同 `fixPaths` 的做法）：规范名的格式、glob 非空且是相对路径不含 `..`、`maxWidth` 正整数、一行至少写目录、页面、宽度中的一项、最多 20 行；指到规范库里还没有的规范不拦 |
| 入口 | `src/loops/uidesign/spec-scope.ts`（格式和匹配，不读库）；`spec.ts` 的 `specNameFor` / `loadSpec(app, space, where?)`，`where = { file?, page?, width? }`，不给时和原来一样是默认那份；`spaceSpecs`（这个空间能用的全部，范围的在前、默认的最后）、`pickSpaceSpec`（指定的名字必须在里面，否则 400 并列出可选的）、`hasSpaceSpec`；`specSpaces`、`visibleSpecs` 把按范围用的也算上 |

各处怎么取：

| 场景 | 做法 |
| --- | --- |
| 源码检查（`uidesign_lint`、交任务时的检查、`omem uidesign lint --space`） | 空间有按范围的规范时，每个文件按它在仓库里的路径取，分组各查各的，文字按规范分段；哪份都不中的文件不查，末尾写“另有 N 个文件没有对应的设计规范”。检查记录的 `spec` 列存用到的几份，逗号连接（交任务时的检查跨几个仓库时本来就是这样存的，不加列）。空间只有默认那份时走原来的路径，文字不变 |
| `omem uidesign lint --spec <名>` | 不变，整批用这一份 |
| 页面快照和页面检查（`uidesign_probe`、`uidesign_check`） | 按快照的页面地址和视口宽度取（`uidesign_probe` 走本人浏览器时只按地址，采之前不知道宽度）；工具加 `spec` 参数盖过自动选择；`uidesign_check` 在空间有几份时第一行写“用的是默认的 / 按页面地址和视口宽度选的（移动端 H5）/ 指定的规范 X” |
| 对照检查 | 用同一次 `uidesign_check` 选出的那份 |
| 原型（版本的场景检查、场景快照认组件、转正后的对照、预览页调样式面板的 token） | `protos.ts` 的 `protoSpecChoice`：先按场景的页面和视口；没中按原型约定的 `paths`（独立页面是 `protos/<id>/`）里第一个被某行 `paths` 盖住的；再没有用默认 |
| 扩展走查（`POST /api/uidesign/walk`） | 按页面地址（原型预览按里面的路径）和视口取：第一步用请求里的 `width`，第二步用快照自带的视口；请求可带 `spec` 指定。返回里 `spec` 是用的那份，`specs` 是这个空间的可选清单 |
| `uidesign_spec` | 几份时不带参数的 summary 先列出它们和范围，再给默认那份；`spec`（名字）或 `for`（文件路径或页面地址）选一份 |
| `uidesign_spec_propose` | `spec` 可以是这个空间能用的任意一份或它们继承链上的；不给时例外按它的 `file` / `page` 取，其余用默认那份；只有按范围的规范、又定不下来时报错让指定 |
| 检查页的“记成例外”、只改样式的交办 | 落到那条问题所属检查用的规范上（检查只用了一份时用它；用了几份时按问题的文件取） |
| `code.ts` 的 `change.uiSpec` | 有任意一份就算有 |

接口：`GET /api/uidesign/specs` 每份规范的 `spaces` 里每项带 `default`（是不是默认那份），按范围用的还带 `label`、`paths`、`pages`、`maxWidth`；同一空间既默认又按范围用同一份时列两项。空间设置的读写沿用现有接口。

网页：空间设置的“界面设计”一块在“设计规范”下加“按目录或页面用别的规范”，一行一份（规范、名字、目录、页面地址、视口宽度上限），没选规范的行只留在页面上不保存；设计 → 规范的列表写“用在 示例商城 · 移动端 H5：wap/**、/m/**、视口 ≤500px”，当前空间按范围用的标“当前空间按范围用”。

## 5. 设计助理

处理者是档案 `uidesign-assistant`，做法写在技能 `uidesign-intake` 里。它跑在本人建的一条持续跟进规则上，规则设“为成员做”，对象是设计同学：提醒、卡片和草稿确认都发给他。

一次跟进的过程：

1. **认出**：规则的 `recognize` 写“有人问界面怎么做、要设计确认样式或交互、提了会改界面的需求”。按群分次（`instanceKey: chat`）。
2. **问清楚**：按清单看缺什么就问什么，一次问完，以机器人身份发在群里。清单是：用在哪个页面的哪一步、什么操作触发、有哪些状态和文案、数据从哪来、有没有类似的现成做法、什么时候要。
3. **对照规范**：读这个空间的规范和页面模式，判断这件事规范是否已经覆盖。
4. **交简报**（`uidesign_brief`）：

| 判断 | 助手做什么 | 设计同学看到什么 |
| --- | --- | --- |
| 规范覆盖，没有要选的 | 在群里给出做法（用哪个模式、哪些组件），可以附一个原型链接 | 一条知会，带“不对，我来看”的按钮 |
| 规范覆盖，但有两三种合理做法 | 各出一个原型或示意，交给设计同学选 | 带图的选项卡片，选完助手回到群里答复 |
| 规范没覆盖，或涉及新组件、新视觉 | 只整理背景，不给做法 | 简报：背景、链路、提问人、要定的那一点 |

5. **收尾**：设计同学定了以后，助手在群里回复结论，记进事项时间线。同类决定出现第二次时，助手提议把它写进页面模式。

回复档先用草稿（每条群里的话先给设计同学确认），照发够次数后宿主问一次要不要改成自动，沿用现有的回复阶梯。

```ts
// uidesign_brief 的参数
{ title: string, askedBy: string, chat?: string, item_id?: string,
  background: string,            // 用在哪、为什么要
  flow: string,                  // 前后链路
  states: string[],              // 涉及的状态
  covered: "yes" | "choice" | "no",
  pattern?: string,              // 规范里对应的页面模式
  decide?: string,               // 要设计同学定的那一点，一句话
  options?: { label: string, note?: string, proto?: string, image?: string }[] }
```

### 5.1 实际做法（已实现，2026-12-10）

| 部分 | 做成了什么 |
| --- | --- |
| 档案和技能 | 内置插件 `src/loops/uidesign/plugin/`：档案 `uidesign-assistant`（`agents/assistant.md`），技能 `uidesign-intake`（追问清单、怎么判断规范是否覆盖、三种简报的写法、不该自己答的）。没有服务端代码 |
| 工具 | `uidesign_brief`，分组 `uidesign`，放进 `ROLE_TOOLS`（只给点名它的档案，不随分组授出）。参数照上面的片段，另加 `answer`：`covered=yes` 时必填，是助手会在群里答的那段。`choice` 要 2–4 个选项，`no` 和 `choice` 要 `decide`；选项的链接只收看的人打得开的 http(s) 地址 |
| 表 | `uidesign_briefs`：空间、发起的运行、会话、群、提问的人、事项、设计同学（`designer`）、运行的主人（`requester`）、`covered`、模式、要定的点、正文（背景、链路、状态、选项、答复）、状态、卡片（`ask_id`）、是否被推翻、设计同学的决定、提问时刻、从提问到简报的毫秒数。进拉取同步 |
| 卡片 | 一张普通的提问（`asks`），带宿主处理器 `uidesign-brief`：私聊发给设计同学，网页也能答，只有他能答。设计同学不是运行的主人时按 `ask_user` 的 `to` 那样记 `askedBy`。`yes` 是带“不对，我来看”的知会，`choice` 是选项按钮加说明、原型链接和示意图，`no` 是背景、链路、状态加文字回复 |
| 回答怎么回来 | 处理器先改简报状态，再把 `[设计同学] …选了 / 的决定 / 点了“不对，我来看”` 作为一条新消息送回这次跟进的会话（持续跟进走 `deliverSituation`，不被预筛掉），助手接着回群里。没有会话的运行只通知运行的主人 |
| 状态 | `answered`（规范覆盖，知会还开着）、`waiting`（等设计同学）、`decided`、`overturned`（点了“不对，我来看”）、`replaced`（同一会话同一标题又交了一份，旧卡片收回） |
| 接口 | `GET /api/uidesign/briefs?space=&status=&limit=`、`GET /api/uidesign/briefs/:id`，路由 `self`，按看的人能读的空间筛（读不到的空间 403，读不到的那一份 404） |
| 统计字段 | `covered`、`lead_ms`、`overturned` 都在表里，数据页之后接 |

**几种做法并排做成原型（已实现，2026-12-11）。** `uidesign_brief` 的 `covered=choice` 可带 `prototype_in`（业务仓库的空间 id，工具按这次运行的空间范围核对）。宿主在交简报的同一次调用里发起原型（`startProto`，发起人是这次运行的人，不挂会话），简报的选项成为原型要并排做的做法；发起不成（没配原型约定、没有权限）时简报照常交，原因写在工具结果里。之后三步都在 `src/loops/uidesign/briefs.ts`：

- **换卡片**（`protoOptionsReady`）：原型交了带几种做法的版本后，每个选项记上它第一个打得开的场景链接和一张截图，旧卡片收回、发一张新的；同时往这一轮的会话送一条 `[原型]` 开头的消息（`tellRound`，和设计同学的回答走同一条路），助手可以在群里说原型做好了。
- **选定后收敛**（`narrowProto`）：设计同学选了以后，宿主用 `continueProto` 让同一个处理者只留那一种、补全状态；处理者还在忙时不排队，回到会话的话里写明要人在原型页再说一次。
- **不做的**：`covered=no` 不带原型（没有做法可并排）；不自动给没有账号的人发钥匙链接，群里的链接要登录 omem 才打得开。

**和方案不同的一处：持续跟进原来不能“为成员做”。** `runAsFor: member` 只在普通规则的 Agent 动作上有，持续跟进的动作由宿主固定为 `context`，没有 `runAs`。这一包补了一个持续跟进的设置 `knobs.forMember`（成员的 id），做法和 `runAsAnyone` 的同意一样：

- 保存时宿主在私聊里问这位成员一次（`rule_run_as`，规则 id 是 `situation:<id>`），他同意前每一次仍为本人做；他可以在账号页撤回。换人或取消时，旧的同意卡收回、记录删掉。
- 他同意以后，每一次跟进的每一轮开始时宿主把这一轮换成为他做（`setActing(runId, 成员, forMember)`），和规则里 `act_as` 换人之后一样：草稿确认、`notify`、`uidesign_brief` 的卡片发给他，读写的空间按他的权限算。所以这条持续跟进的空间要选他能读、能改事项的空间。
- 换人后 `update_situation` 改现状、标题、小结照常；绑定群（`chat`）要用本人的登录核对本人在不在群里，仍然拒绝，所以这类规则用 `instanceKey: chat` 按群自动绑定。
- 提示词里写明为谁做、他同意了没有。

**草稿确认发给谁（核实结果）**：原来持续跟进和规则的“先给我看”草稿卡一律发给本人（`larkPost` 用的是 `lark.ownerOpenId`）。现在换成为成员做时发到这位成员的私聊，`allowed` 只有他，本人点不了；卡片上的“（X 确认，草稿已发出）”写点的人。没换人时照旧发给本人。持续跟进的草稿不走回复阶梯：“照发够次数问要不要改成自动”只有关注（`watch-trial.ts`）有，持续跟进的回复档由本人在规则页改。

### 5.2 怎么建这条规则（已实现，2026-12-10）

没有“规则模板”的机制，这里只写做法。本人在自己的对话里对助手说，例如：

> 帮我建一条持续跟进：示例商城的几个需求群里，有人问界面怎么做、要设计确认样式或交互、提了会改界面的需求，就交给设计助理处理，为小林做，群里的回复先给小林看。

助手调 `save_situation`（本人明确要求时带 `owner_requested=true`）：

```json
{
  "name": "设计提问",
  "recognize": "群里有人问界面怎么做、要设计确认样式或交互、提了会改界面的需求",
  "note": "按技能 uidesign-intake 问清楚后交简报；规范覆盖的直接答，有几种做法或没覆盖的交给设计同学。设计同学定了以后回群里答复提问的人。",
  "spec": "uidesign-assistant",
  "space": "shop",
  "reply": "draft",
  "for_member": "小林",
  "owner_requested": true
}
```

`save_situation` 还不收按群分次、窗口这些设置，建好后本人在规则页（或 `PUT /api/listen/<id>`）补上：

```json
{ "knobs": { "instanceKey": "chat", "windowMinutes": 1440, "maxActive": 10, "reply": "draft", "forMember": "u_lin" } }
```

- **回复档先用 `draft`**：每条群里的话先给小林确认。
- **空间**：选小林能读、能改事项的空间（这里是 `shop`），不然换成他以后读不到材料、写不了这一次的事项。
- **小林要先同意**：保存后机器人私聊问他一次，他同意前这条规则仍为本人做，卡片和草稿发给本人。
- **规范**：没有规范库（A2）时助手一律按“没覆盖”交简报。

## 6. 原型

### 6.1 仓库里的原型（主要方式）

原型直接写在业务仓库里：从最新的主干开一个分支 `proto/<原型 id>`，在真实页面上改，产品和设计打开的就是真实应用里的那个页面。这样身份、权限、导航、已有的组件和样式都是真的，确认后的代码也不用重写一遍。

出原型的是档案 `uidesign-prototyper`，在租来的工作区里写代码（沿用交办的工作区池，依赖常装，会话不关）。它可以自由写：加页面、改组件、覆盖样式、自己画新的块，范围限在空间设置列出的前端目录里。每一版不走交办的检查和评审，只过四样：仓库的快速检查命令（类型、构建）、每个场景能打开、每个场景的规则检查没有 error、每个场景一张截图。

**仓库要提供的约定**写在仓库空间的设置 `uidesign.repoProto` 里。omem 不规定仓库用什么 Mock 方案，只要说清这几项：

| 项 | 含义 | 例 |
| --- | --- | --- |
| `command` | 带 Mock 起开发服务的预览命令（预览命令里的一条） | `原型: pnpm dev:mock` |
| `sceneParam` | 地址里选场景的参数写法 | `__mock=preset:{scene}` |
| `scenes` | 场景清单或场景文件在哪，Agent 加场景时改这里 | `mock/scenes/**/*.ts` |
| `paths` | 原型可以改的目录 | `apps/web/src/**`、`mock/**` |
| `quickCheck` | 每版都跑的快速检查命令 | `pnpm typecheck` |
| `skill` | 仓库自己的原型做法（技能名，挂在这个空间上） | 怎么声明开关、演示代码放哪、不进线上包 |
| `promote` | 转成正式代码时用的技能和检查命令（6.5） | |

**Mock 放在哪一层**，看仓库有什么：

| 层 | 什么时候用 | 场景存在哪 |
| --- | --- | --- |
| 仓库自己的 Mock 运行时 | 仓库已经有（上表配置齐） | 仓库里的代码，跟着分支走，之后能给测试用 |
| omem 预览转发层的 Mock | 仓库没有 Mock 运行时，页面的请求和页面同源 | omem 的 Mock 集（接口、变体、场景），转发时按地址参数里的场景直接回 |
| 浏览器扩展的 Mock | 页面在真实环境上，请求跨域，或不想动代码 | omem 的 Mock 集，只在装了扩展的浏览器里生效 |

三层用同一种场景描述（一个场景是若干接口各取哪个变体，加身份和开关），Agent 能把扩展录下的真实请求转成前两层的场景。只有用到接口和业务状态的原型才需要 Mock。

一个版本里记着它的场景清单，每个场景有稳定的地址。评审、批注、检查、之后的走查都按“版本 + 场景”定位，所有人打开的是同一个状态。

#### 已实现的部分（B2，2026-12-10）

代码在 `src/loops/uidesign/protos/index.ts`（发起、每一轮、交版本、确认、交付包、放弃）、`repo-proto.ts`（约定的格式、目录核对、场景地址）、`proto-args.ts`、`protos-http.ts`；档案 `src/loops/uidesign/plugin/agents/prototyper.md`（`uidesign-prototyper`），技能 `uidesign-prototype`。

| 项 | 实际做法 |
| --- | --- |
| 约定 | 仓库空间设置 `uidesign.repoProto`：`command`（预览命令的名字）、`sceneParam`（要含 `{scene}`；以 `/` 开头时放在页面路径前面，否则当查询参数）、`scenes`、`paths`（glob 或目录名）、`quickCheck`、`skill`、`promote`（转正时用，见 6.5）。保存空间设置时校验（`updateSpace`）。发起时缺 `command` 或 `paths`、`command` 不在预览命令里、空间不是关联了目录的仓库，都列出来报错 |
| 一个原型 | 表 `uidesign_protos` 一行：所属空间（仓库所属的业务空间，没有就是仓库自己）、仓库、标题、要求、发起人、会话、事项、简报、设计同学、载体（`repo`，或独立页面 `page`，见 6.2）、分支 `proto/<id>`、基线、状态、当前版本、确认的版本、预览 id、持有工作区的运行、最近一轮的运行和会话、交付说明 |
| 每一轮 | 一个 `agent` 运行，输入带 `uidesignProto`，`agents/jobs.ts` 交给 `runProtoTurn`。第一轮租工作区（交办的工作区池）、从 `from_branch`（默认主干）开分支，成为工作区的持有者；预览记在持有者名下、id 固定，重起后链接不变。之后每一轮沿用同一个 Agent 会话（`persistSession`、续不上时新开），工作区和开发服务都不关。持有者的工作区被交办收回时，下一轮重新租并切回原型分支 |
| 成员 | 有 `uidesign.proto`（空间能力，默认关，本人按人按仓库打开）才能发起；这台机器不能把成员的运行放进沙箱（`sandboxSupport`）时发起就拒绝；运行时这一轮没进沙箱（omem 的沙箱或他的账号环境都没有）时，在后端启动前失败（`runRole` 的 `requireSandbox`）。运行算发起人的 |
| 交版本 | `uidesign_proto_snapshot(note, scenes)`：先核对相对基线改过的文件（含没跟踪的）都在 `paths` 里，越界的整版不收并列出文件；然后宿主提交（处理者不提交），分支跟到这个提交；跑 `quickCheck`（同交办检查命令的跑法，10 分钟上限）；按场景拼地址，在本机向开发服务逐个请求，4xx/5xx 和连不上记成打不开（预览还在起时最多等 2 分钟）；源码检查（`lintWorkspaces`，和基线比的改动行）；有 `setSceneCapture` 注册的实现时逐个场景截图（存成运行产物）并对页面树调 `checkProbe`。快速检查没过、源码或页面检查有 error、场景打不开，都标“有没过的检查”，版本照样存，结果原样回给处理者 |
| 版本消息 | 发到发起时的会话（`deliverToThread`，网页和飞书都在），没有会话时通知发起人：标题、版本、说明、场景和链接、检查摘要、最多三张截图。场景链接是预览端口上的 `/pv/<id>/…`（预览命令用了 `OMEM_PREVIEW_BASE` 时），或预览自己的直通端口上的 `/…`（命令没用它、开了 `preview.ports` 时，见 6.4），带场景参数，登录且能看仓库空间的人打得开；两种都给不了时版本消息写明原因；钥匙链接由发起人经 `uidesign_proto_status(key_link=true)` 要 |
| 确认 | 每个版本给发起人（和简报里的设计同学，不是同一人时）各一张“确认这一版”的卡片（处理器 `uidesign-proto-confirm`，只有收到卡片的人能点）；接口 `POST …/confirm` 发起人、设计同学或本人能用，只能确认最新一版。确认后原型 `confirmed`，记确认人；再交版本回到 `review`，旧卡片收回 |
| 交付包 | 处理者用 `uidesign_proto_snapshot` 存下最后一版，再用 `uidesign_proto_handoff` 交说明。确认时，宿主把需求、交付说明、场景和地址、检查摘要、改动文件存成 Markdown 产物。保存失败仍等确认，可以重试。有关联事项时，全文和产物链接也记进事项时间线 |
| 放弃 | `POST …/drop`（发起人或本人）：收回卡片、停在跑的一轮和预览、工作区还给池子 |
| 工作区占用 | 在做和等确认的原型，工作区不会被交办收回（`code-branch.ts` 的 idle）；确认过的可以被收回，之后再改时重新租 |
| 截图和页面快照 | `setSceneCapture(fn)` 的实现由 B1b 在服务启动时注册（8.3 的“页面快照的两个来源”）：每个场景经宿主的无界面浏览器截图、读页面树；没有注册（测试、没起后台）时版本照存，写“这台机器上还没有页面快照，没有截图和页面检查”；这台机器没装 aad 时每个场景记“截图或页面快照失败”和原因 |
| 场景的快照和检查记录（C2b） | 采到页面树时存成页面快照（`saveProbe`，空间是仓库空间），句柄记在版本场景的 `probe` 上（`uidesign_proto_versions.scenes` 的 JSON，没加列），确认后它就是对照检查的基准（8.4）。有规范时页面检查经 `recordCheck` 存成一次 `page` 检查，对象 `proto:<原型 id>#scene=<场景>`，所以上一版被忽略的问题这一版仍是忽略；场景的 `page` 记还开着的错误和提醒数和检查 id（`check`），“有没过的检查”只看还开着的错误。版本仍然照存 |
| 批注 | C1a 接上了（7.1）：`uidesign_proto_comments(proto, version?, status?, update?)`；交版本时结算这一批批注，版本消息末尾列出改了哪些、没改哪些 |

工具（分组 `uidesign-proto`，C2b 从 `uidesign` 拆出来）：主助手用 `uidesign_proto_start`、`uidesign_proto_continue`（方案没写，后续要求交给同一个会话用它）、`uidesign_proto_status`、`uidesign_proto_comments`；处理者用 `uidesign_proto_snapshot`、`uidesign_proto_handoff`（`ROLE_TOOLS`，只给点名的档案）。`brief` 参数可以是一段要求，也可以是设计助理的简报 id（背景、链路、状态、设计同学的决定都从简报取，设计同学从简报来）。

接口：`GET /api/uidesign/protos?space=&status=&limit=`、`GET /api/uidesign/protos/:id`（含版本）、`POST /api/uidesign/protos/:id/confirm {version?}`、`POST /api/uidesign/protos/:id/drop {reason?}`，都是 `self`，按能读的空间筛。

还没做：确认的版本另存一份静态构建；推送原型分支；同一仓库同时只能开一个预览（两个原型会互相停掉对方的开发服务）。

### 6.2 独立页面

和现有代码没关系的页面放在原型工作区（空间设置 `uidesign.playground` 指向的仓库空间）：预装组件库、路由和各页面模式的模板，一个原型是 `protos/<原型 id>/` 下的一个页面。数据和状态流转直接写在页面里，不接 Mock。要不同状态时用地址参数切。

仓库的内容由团队自己维护，omem 仓库只带一份用公开组件库的示例模板。处理者、版本、检查和 6.1 相同。

#### 已实现的部分（B3，2026-12-10）

代码在 `src/loops/uidesign/protos/playground.ts`（找工作区、缺什么、拼约定）和 `protos.ts`（`protoConventions`、独立页面的任务）。和仓库原型走同一套代码：版本、截图和检查的接入点、确认、交付包、批注都一样，差别只有下表这些。

| 项 | 实际做法 |
| --- | --- |
| 设置 | 空间设置 `uidesign.playground`：`space`（原型工作区的仓库空间，只写这一项时可以直接写空间 id）、`command`（工作区的预览命令名，默认第一条）、`stateParam`（切状态的地址参数，默认 `state`）、`quickCheck`。保存空间设置时校验。发起时先看请求的空间，再看它的上级空间 |
| 发起 | `uidesign_proto_start` 加 `carrier: "repo" \| "page"`。`page` 时 `repo_space` 写设了 `uidesign.playground` 的空间；不需要 `repoProto`。工作区不是关联了目录的仓库、没有预览命令、`command` 不在预览命令里，都列出来报错。原型属于设了这项的业务空间，工作区仓库记在 `repo_space_id`；发起权限 `uidesign.proto` 按工作区仓库算 |
| 约定 | 宿主拼出来，不读 `repoProto`：改动范围固定 `protos/<原型 id>/**`，场景参数 `<stateParam>={scene}`（拼成 `/protos/<id>/?state=empty`），预览命令取工作区的 |
| 任务 | 处理者的第一轮任务换成独立页面的版本：只改自己的目录，照工作区的 README 和模板建页面，数据和状态写死在页面里、不接 Mock，每个状态一个地址参数值；技能 `uidesign-prototype` 补了“独立页面”一节 |
| 转正 | `uidesign_proto_promote` 不收独立页面（不在业务仓库里），要转正时用 `delegate_code` 附上交付包 |

**团队怎么建自己的原型工作区**：照 omem 仓库里的示例 `test/fixtures/uidesign/playground/`（Vite + Vue + Element Plus 的最小骨架，没有装依赖）建一个仓库：

1. 换成自己的组件库和主题，`protos/_example/` 换成各页面模式的样板（列表、详情、表单、弹窗……），每个样板都用地址参数切状态。
2. 开发服务按 `OMEM_PREVIEW_BASE` 设基础路径（示例的 `vite.config.js`），`protos/*/index.html` 各是一个入口。
3. 在 omem 里把它登记成仓库空间，预览命令写一条（如 `原型: pnpm dev`），依赖常装。
4. 业务空间的设置里加 `{"uidesign": {"playground": {"space": "<工作区空间 id>", "command": "原型", "quickCheck": "pnpm build"}}}`。
5. 本人按人、按工作区仓库给成员打开“发起原型”（`uidesign.proto`）。

### 6.3 Figma 里的画稿

见第 9 节。现在 Figma 里的稿子不记成原型的版本（发起原型只有仓库和独立页面两种载体）：助手读稿、渲染、留评论，稿子的节点可以直接作对照检查的基准。原先设想的“版本指向 Figma 文件的版本号和画稿所在的页面”没做；Figma 插件（D1）也不把稿子记成版本，只负责读选中、画图和标注。

### 6.4 预览对成员和访客开放（A4 已实现，2026-12-10）

本人可以把预览转发到本机。要给设计、产品看，可以开预览端口，让他们点链接访问，见 [preview.md](coding/preview.md) 的“给别人看”。

- 宿主在 `/pv/<预览 id>/*` 把请求转给开发服务的端口，HTTP 和 WebSocket 都转，热更新照常。几个端口时 `/pv/<id>/` 是主端口（第一个回网页的），`/pv/<id>/~<端口>/` 是别的。
- 预览页里跑的是 Agent 写的代码，不能让它拿到看的人的 omem 登录：转发放在单独的预览端口上（`preview.port`，可另配 `preview.host`、反向代理时配 `preview.url`；不配就关着），那个端口只有 `/pv/*`，没有 omem 的接口；转给开发服务前去掉 omem 的 cookie 和授权头，开发服务的 cookie 限定在预览路径。主站不把预览端口的来源算作同源，预览端口开着时同站点的非跳转请求不认登录。几个预览共用一个源这件事没解决，建议预览用和 omem 不同站点的域名。
- 预览命令里用环境变量 `OMEM_PREVIEW_BASE`（例如 `/pv/pv3f9a…/`），开发服务按它设基础路径；命令文字里没用到它的预览不提供路径转发。
- 开发服务认不了基础路径的仓库（资源地址写死 `localhost:端口`、路由基础路径写死、微前端，2026-12-11 实现）：开 `preview.ports` 后每个预览分一个**直通端口**，根路径转给主端口、`/~<端口>/` 转给别的端口，文本回复里这个预览的本机地址换成直通地址；鉴权、挂钩（批注浮层、转发层 Mock）、访问时拉起和预览端口相同，场景链接和钥匙链接跟着用直通地址，这类仓库不用再退回静态构建。细节在 coding/preview.md 的“怎么开直通端口”。
- 谁能开：登录的人且能看那个空间（还没有单独的 `uidesign.view`），从 omem 拿一张 60 秒、只能用一次的票。没有账号的人用带 key 的链接，key 只对这一个预览有效，能看的人生成，生成者或本人作废。
- 因空闲或 omem 停止而关闭的预览，有人访问时会重启，启动期间显示等待页。手动关闭的预览不会自动重启。场景链接打开的是当前开发服务，回看旧版请看那一版的截图和提交。
- 预览转发层通过 `src/kernel/preview/preview-hooks.ts` 接入批注和 Mock。设计模块往原型页里插入批注脚本，Mock 模块按场景响应同源接口请求。
- 预览除了交办编码，也能挂在 `output.worktrees` 里记了工作区的运行上（B2 的原型工作区用）。

### 6.1.1 几种做法并排做（已实现，2026-12-11）

一个仓库同时只能开一个预览（开发服务的端口是固定的），所以几种做法不各开一个原型，做在同一个原型里：

| 部分 | 做法 |
| --- | --- |
| 发起 | `startProto` 的 `options`（两到四种，名字不重复），或 `brief` 是一份还在等选择的 `choice` 简报时用它的选项。做法写进原型的 `request`（“并排做出这几种做法”一节），不另存列 |
| 处理者 | 用一个地址参数切做法，每种做法先做一两个状态；技能 `uidesign-prototype` 的“并排做几种做法” |
| 场景 | `uidesign_proto_snapshot` 的场景多两个字段：`option`（演示哪一种，写了就每个场景都要写；简报发起的只认简报里的名字）、`value`（放进地址的场景值，和 `name` 不同时写：几种做法共用一个 Mock 场景）。拼地址的五处都用 `sceneValue` |
| 版本 | 场景里有两种以上 `option` 的版本（`versionOptions`）按做法列场景和截图，不发确认卡，`confirmProto` 拒绝；网页的原型页不显示确认按钮，写一句先选一种 |
| 收敛 | 选定后处理者删掉其余做法和切做法的参数，场景不再写 `option`，那一版照常确认。简报带出来的由宿主自动交给处理者（第 5.1 节），自己发起的用 `uidesign_proto_continue` |

### 6.5 版本、确认、转成正式代码

每个版本有提交、场景清单、截图、检查结果和一条飞书消息（发在提需求的群或私聊里，带链接和缩略图）。有“确认”权的人（发起人、设计同学）点确认后，这一版锁定，成为开发和走查的基准，挂在事项上。之后再改就是新版本，要重新确认。

确认时宿主整理一份**交付包**挂在事项上：做了什么和没做什么、场景清单、原型假设的接口（请求和返回的样子）、和原始需求不一致的决定、改动的文件清单。

仓库里的原型确认后，**转成正式代码**是一次普通的交办（走完整的检查和评审），任务书由交付包生成：

1. 从最新主干新开分支，只迁这件需求的业务代码，不带原型运行时和无关改动。
2. 拆掉演示依赖（开关、演示参数、写死的数据），接真实接口、权限和埋点。
3. 视觉和各状态以确认的版本为准，迁移不重新设计。
4. Mock 和演示代码不进线上产物，用仓库的检查命令验证。
5. 按清单过一遍原型代码常见的问题：切换时状态丢失和重挂载、各模块独立加载和占位、上传和预览、依赖版本一致、请求参数和真实接口对齐。

完成度分四档记在事项上，不混着说：原型确认、前端迁移完成、真实接口接入完成、上线检查通过。走查在第二档之后就可以对着确认的版本做。

#### 已实现的部分（C3，2026-12-10）

代码在 `src/loops/uidesign/protos/promote.ts`；检查表是插件技能 `uidesign-promote`（`src/loops/uidesign/plugin/skills/`）。

**四档完成度**记在原型上（表 `uidesign_protos` 加 `stage`、`stages`、`promote`、`promote_run_id`，第 271 版迁移），每一档一条记录：哪一档、谁（人，或 `host`）、怎么来的（`person` / `host`）、时间、依据（版本和提交、交办的运行、检查命令和结果、说明）。有事项时每一档在事项时间线上记一条。

| 档 | 谁记 | 依据 |
| --- | --- | --- |
| `confirmed` 原型确认 | 确认版本时宿主记，人是点确认的那位 | 版本、提交。确认新版后另记一条，之前的版本保留各自的记录 |
| `migrated` 前端迁移完成 | 当前确认版本的转正交办评审通过或已推送时，宿主记下这一档 | 交办最后一轮的运行。配了转正检查时带上它的结果 |
| `integrated` 真实接口接入完成 | 人确认，带一句说明；宿主只能凭一条通过的检查命令记（现在还没有这样的检查） | 说明 |
| `gated` 上线检查通过 | 只能人确认，带一句说明 | 说明；转正检查的结果作为依据显示 |

同一版只能记下一档。Agent 一档都不能记。人要能读这个原型，并且是本人、发起人、设计同学、本版转正交办的发起人，或在这个仓库有交办权和写权限的人。

新版未确认时，仍按上次确认的版本记录。确认新版时，在同一个事务里保存交付包和新版首档。旧版交办后来通过评审，只补旧版的迁移记录，不推进新版，也不触发新版走查。旧档缺版本时沿用同组里明确记录的版号。旧交办缺版号时核对原运行里的 `uidesignPromote`，或同一运行的迁移记录。仍无依据就保留未标版本的入口。

**发起转正**用 `uidesign_proto_promote(proto, version?, branch?, note?)` 或 `POST /api/uidesign/protos/:id/promote`。工具在 `uidesign-proto` 组，受 `CODE_STARTERS` 限制。只收载体为 `repo`、最新版已确认的原型。发起人需要仓库的写权限和 `code.delegate`（本人免查后者）。

- 按 `codeWork.stage.group` 判断原交办是否结束。评审通过后等人确认、失败后等重试都在原交办处理。
- 原交办结束后可转正新版。同版只有原交办明确丢弃，且没有应用、推送、被接替时可以重做。原单和各档依据随 `promote.previous` 保存，新尝试从确认档开始。
- 在同一事务中核对版本和上一张交办，调用 `queueCodeWork`，写入 `promote` 和 `promote_run_id`。失败时一起回滚。

交办沿用通常的编码流程。

- 从仓库的主干（`defaultBaseRef`，本地看到的最新提交）新开分支（`startCommits`），`branch` 给了就用它的名字。
- 检查命令：仓库空间的 `checkCommand` 和 `repoProto.promote.check` 用 `&&` 连成一条，作为这次交办这个仓库的检查。
- 事项：原型的事项在发起的人能写时挂上（和 `delegate_code` 一样，改的仓库不在事项以前的交办里时只作背景）。
- 任务书：说明这是“原型转正”（评审也读得到）；发起人的补充；确认的版本（提交、分支、场景）；五条硬要求；检查命令和转正检查的意义；`promote.skill` 的全文（找不到时说明）；交付包全文；检查表 `uidesign-promote` 的全文；最后的说明要写什么。技能全文直接放进任务书，因为编码和评审角色没有 `read_skill`。

**进到 `migrated`**：宿主听运行结束的事件（编码轮和评审），按交办的根找到原型；读原型的接口和 `uidesign_proto_status` 也会补查一次。最后一轮评审通过（或被推送）就记 `migrated`，从检查依据（按修改项推进的交办）或各轮的 `repos[].check`（按轮推进的）里取转正检查的结果存进 `promote.gateCheck`，在原型的会话里说一声。

**接口和旧客户端**

- `GET /api/uidesign/protos/:id` 的 `progress` 带 `current`、`next`、`steps`、`promote`、`history`、`canStart` 和 `attempt`。历史按版本分组。交办链接和检查命令按该交办的可读范围返回。
- `POST …/promote` 可带 `branch` 和 `note`。`POST …/stage` 由人提交 `stage` 和 `note`。网页两处都带弹窗打开时的 `version` 和累计交办次数 `attempt`，能读交办时还带 `promoteRunId`。版本或交办变化返回 409。
- 旧请求可省略这些核对字段，仍按当前权限和交办状态校验。旧客户端无法识别过期弹窗，升级后刷新网页再操作。

**给走查（C2）留的接入点**：`onProtoStage(fn)`，每记一档调一次（`migrated` 时可以开始对着确认的版本走查）。C2b 接在这里：进到 `migrated` 后自动对照一次，见 8.4 的“转正后自动对照”。

和方案不同的地方：独立页面的原型不走这个工具；没有单独“评审项”，评审靠任务书和检查表；`integrated` 还没有宿主能跑的检查，实际都由人确认。

## 7. 批注与快改

批注有四个入口，落到同一张表：

| 入口 | 怎么提 | 带什么 |
| --- | --- | --- |
| 预览页上 | 转发层插的脚本：点元素、写一句话；能看到别人的批注、切版本和场景 | 选择器、位置、元素截图、场景 |
| 浏览器扩展 | “选择”里多一个“提给原型 / 提给这次走查” | 另带计算样式、间距、带得出时的源码位置 |
| 飞书 | 在版本消息下回复，可以贴图 | 文字和图，没有定位 |
| Figma | 画稿上的评论（平台包已经在读） | 节点 |

快改分两种：

- **先改后写**：扩展或预览页的面板里直接调值，页面马上变。候选先给 token（间距档、颜色、字号），也可以填任意值，填了档位外的值会提示。这批改动记成样式补丁，之后由 Agent 写回源码，写不回的（要动结构的）退回成普通批注。
- **成批修改**：攒下的批注交给同一个处理者的同一个会话，工作区和开发服务不关，改完热更新。一批结束才出新版本、跑检查。

开发分支上的样式修改（走查后的修复）走“只改样式的交办”：不做编码前检查、不写方案，评审一批只过一次；改动限定在空间设置 `uidesign.fixPaths` 列的路径里，超出的那一轮作废；结果推到分支，不直接进主干。成员有 `uidesign.fix` 才能发起（第 10 节）。

### 7.1 已实现的部分（C1a，2026-12-10）

代码在 `src/loops/uidesign/comments.ts`（表、权限、成批交出和结算、飞书回复）、`comments-preview.ts`（预览端口的两个挂钩）、`comment-overlay.ts`（页面上的浮层脚本）、`comments-http.ts`（接口）；扩展在 `chrome/src/shared/pick/pick-proto.ts` 和「选择」页。

| 项 | 实际做法 |
| --- | --- |
| 表 | `uidesign_comments`：原型、原型内的编号、提的时候是第几版、场景、选择器、定位 `anchor`（元素文字的开头、页面坐标里的位置和尺寸、视口、页面路径）、元素截图的产物 id、正文、图片、提的人（用户 id；钥匙访客记钥匙 id 和他填的名字；飞书里不是用户的人记名字）、来源、状态、这一批的运行、在哪一版改掉、处理者的回话。按原型和状态建索引，进拉取 |
| 预览页 | 只对属于原型的预览：HTML 挂钩在页面里插 `<script src="/pv/<id>/__omem/comments.js">`，请求挂钩在 `/pv/<id>/__omem/` 下回脚本和三个接口（读状态、提、改），开发服务收不到这些请求。按预览 cookie 认人：登录的人记用户 id，钥匙访客第一次提时填名字（存在浏览器本地）。所有预览共用一个源，所以接口只认带 `x-omem-comments` 头、来源页面（有 Referer 时）在这个预览下的请求 |
| 浮层 | 原生 JS，不引库，Shadow DOM 里画（约 30 KB）。右下角“批注 N”，展开是侧栏：版本、场景（点了跳到那个场景的地址）、“在页面上点选元素提批注”和“不指元素，直接提”、这一版这个场景的批注（谁、说了什么、状态、处理者的回话）。点选模式下悬停高亮、点击弹输入框，Esc 退出。批注在元素右上角留编号标记，只在记下时的那个页面上显示；路由变了（`pushState`、`replaceState`、`popstate`、`hashchange`）重读并重摆，页面变化时跟着挪 |
| 选择器 | 先 id（看着像生成的不用）和 `data-testid` 一类，唯一就用；否则从元素往上拼“标签 + 稳定类名 + 必要时 `nth-of-type`”，一唯一就停，遇到有 id 的祖先停。同时存元素文字的开头和位置：选择器找到的元素文字对不上时按文字找同标签的元素，都找不到时标记放在记录的位置（宽度不同按比例），侧栏写“元素找不到了” |
| 版本 | 开发服务跑的总是最新一版的代码。切到旧版本只是列那一版时提的批注，侧栏说明页面上是第几版。最新一版的清单还带着之前没改完的和这一版改掉的 |
| 扩展 | 当前标签页的地址是 `/pv/<id>/…`、omem 认出是本人能看的原型（`GET /api/uidesign/comment-target`）时，「选择」底部多一行“提给原型”：输入框的话加引用的记录，第一条在这个预览页面上的元素作定位，计算样式和间距写进附注（放在正文后面），那条记录的截图存成产物 |
| 飞书 | 版本消息经会话发到飞书后，宿主从这条消息的 `larkMessageId` 记下对应关系（kv）。在它下面回复（parent 或 root 是它）、不 @ 机器人的，文字和图片记成那一版的 `lark` 批注并加一个“完成”表情，不再交给助手；@ 了机器人的照常交给助手。几个机器人都听到时只记一次 |
| 网页 | `GET/POST /api/uidesign/protos/:id/comments`、`POST /api/uidesign/comments/:id`（改状态或正文）、`POST /api/uidesign/protos/:id/comments/hand-off`（按批注改），都按能读的空间；网页提的没有定位 |
| 按批注改 | `uidesign_proto_continue(comments=true)` 或 hand-off 接口：待改的（最多 50 条）作为一批经 `continueProto` 交给同一个会话（谁能交、处理者忙时被拒都照旧），标 `doing`。处理者用 `uidesign_proto_comments(update=[{comment, status: done 或 ask, note}])` 逐条交代；交版本时标了 `done` 的记在这一版（`fixed_in`），这一批里没标的退回 `open`，版本消息和回给处理者的结果都列出改了哪些、没改哪些和理由。一轮没交版本就结束时，下一次交批注先把在改的收回来 |
| 权限 | 能看原型所在空间的人和持这个预览有效钥匙的访客能看和提；改状态（改好、关掉、重新打开）要是提的人、原型的发起人或本人；访客只能改自己写的字 |

和方案不同的地方：预览页上提的批注没有元素截图（页面里截图要引库，留给扩展）；Figma 评论进批注没做；调值面板、样式补丁和只改样式的交办在 C1b（7.2）。

### 7.2 已实现的部分（C1b，2026-12-10）

**先改后写**。代码在 `src/loops/uidesign/patches.ts`（补丁的格式、校验、给人看的那句话、给处理者的结构化文字、给浮层的 token）、`tweak-overlay.ts`（面板的纯函数：候选和档位判断）、`comment-overlay.ts`（面板本身）、`comments.ts` 和 `comments-preview.ts`（存取、交出、写不回）。

| 项 | 实际做法 |
| --- | --- |
| 面板 | 浮层里选中元素、在批注弹框点“调样式”。属性：四边内边距、四边外边距、`gap`、字号、字重、行高、文字颜色、背景色、圆角、宽、高，每行显示计算值，点开一行是输入框加候选。原生 JS，和批注浮层同一段脚本，加上面板后约 47 KB（原来约 30 KB）。在 Playwright 里对静态页按 1440 和 390 宽度看过：面板不超出窗口，长的 token 名换行，列表滚动时正在改的那一行留在视野里 |
| 候选 | 状态接口 `api/state` 多带 `tokens`（空间的规范：间距档、圆角档、字号档、字重档、带名字的行高、颜色取第一个主题的值），读不了规范时 `tokens` 为空并带 `tokensNote`，面板只收任意值。间距、圆角、字号给离现值最近的 8 档；颜色列全部 token，带色块；宽高没有候选 |
| 档位判断 | 填的值是不是 token：长度按 px（`rem` 按 16px）比，行高分 px 和比例，字重认 `normal` / `bold`，颜色按页面算出的颜色比（`#59636E` 和 `rgb(89, 99, 110)` 相同）。不是 token 又有档位的，旁边写“不在档位里”，补丁里标 `offScale` |
| 生效和撤销 | 改动以 `!important` 的内联样式立刻作用在元素上，记住原来的内联值；可以逐项撤销、全部撤销，取消或 Esc 都恢复原样。元素的选择器配得上同类元素（标签加稳定类名）且不止一个时，顶上可选“只改这一个 / 改这一类（N 个）” |
| 存成补丁 | `api/comments` 多收 `patch`：`selector`（“改这一类”时是标签加类名）、`tag`、`text`、`scope`、`count`、`src`（元素或祖先上的 `data-insp-path` / `data-source` / `data-loc`，去掉列号）、`changes`（每项 `prop`、`from`、`to`、`token`、`offScale`）。宿主校验：只收上面那些属性，值不能带 `url()`、分号、括号块、`@`、反斜杠，同一属性不能写两次。批注的正文是生成的一句话（“撤回按钮：上内边距 12 → 8（space.8），文字颜色换成 text-secondary”），补充的话接在后面。访客和提批注一样能存 |
| 存在哪 | 方案说的“批注加一列”：`uidesign_comments.patch`（JSON，第 273 版迁移，PostgreSQL 升级脚本 `schema/postgres/migrations/0273.sql`）。来源仍是 `preview` |
| 页面上 | 侧栏里补丁的那条列出每个属性的原值和新值。这一版提的、还没写回（待改、在改）的补丁，打开页面时自动套上；旧版本的、写不回的不自动套，点“再套上看看”才套；改好了（写回了）和关掉的不再套，已经套上的也撤掉；“撤掉看原样”可以临时拿掉一条 |
| 交给处理者 | 按批注改时补丁的那条除了正文，再列“样式补丁（只改这一个元素 / 改这一类；选择器；元素的文字；源码位置）”和每个属性的原值 → 新值（token、档位外的标注）；这一批有补丁时交出的话里多一段写回的做法（`PATCH_HINT`），技能 `uidesign-prototype` 加了“样式补丁怎么写回” |
| 写不回 | `uidesign_proto_comments(update)` 多一种 `status: "cannot"`，只用于补丁：批注退回 `open`、离开这一批、回话写原因，补丁里记 `writeback`（原因、哪一轮、时间）。之后它是一条普通批注，再按批注改时照普通批注交出（带着补丁内容和写不回的原因），不再要求写回。版本消息列出“样式补丁写不回 N 条” |

**只改样式的交办**。代码在 `src/loops/uidesign/fix.ts`（发起、任务书、每轮的范围核对和回退、做完的重查和通知）、`fix-runs.ts`（成员这次交办里交结果的工具）、`fix-http.ts`（接口）；交办主流程只在 `src/loops/coding/code.ts` 加了三处，都只对带 `uidesignFix` 的交办生效。

| 项 | 实际做法 |
| --- | --- |
| 能力和设置 | 能力 `uidesign.fix`（空间，默认谁都没有，本人按人、按仓库打开）。仓库空间设置 `uidesign.fixPaths`：glob 或目录（一个字符串或数组），保存空间设置时校验，写法同 `repoProto.paths` |
| 发起 | 工具 `uidesign_fix(repo_space, branch, request?, findings?, item_id?)`，分组 `uidesign-fix`（`doc: "uidesign"`，能力 `uidesign.fix`），也算进 `CODE_STARTERS`；接口 `POST /api/uidesign/fix`（同参数，路由 `self`）。条件：本人或在这个仓库有 `uidesign.fix`；仓库配了 `fixPaths`；分支存在；成员发起时这台机器能把成员的运行放进沙箱。`findings` 是 `uidesign_findings` 的行 id，读不到的报出来 |
| 分支 | 宿主在 `branch` 的最新提交上建 `fix/<分支名最后一段>-<短 id>`，交办以它为 `fromBranches` 接着做，所以每轮的提交都在它上面，不进 `branch`，也不进主干；推送照交办确认的做法 |
| 交办的开关 | 用现有参数：`taskMode: false`（不拆修改项，按轮推进）、`preCheck: false`、`design: "never"`。宿主不问评审负责人，评审计划只有功能评审（和本人点名的），`maxRounds` 设成 1：评审要改时停下等人，不自动续轮 |
| 任务书 | 只改样式和组件外观属性的五条硬要求、允许的路径和越界的后果、新分支、`request` 原文、问题清单（`[id] 级别 规则 文件:行：现在的值，期望，建议`）、最后的说明要写什么 |
| 范围核对 | 编码 Agent 每次交回（`code.ts` 的 `code()` 里，评审和检查之前），宿主比较这一轮开始时的提交和未跟踪文件，算出这一轮改过的文件（提交的、暂存的、工作区的、新加的）。有不在 `fixPaths` 里的：`git reset --hard` 回到这一轮开始的提交、删掉这一轮新加的文件，计一次（记在交办的 `fixStrikes`），把越界的文件和“再越界就停下”告诉编码 Agent，在同一个会话里重做。一次没越界就清零。连续两次越界：回退后这一轮抛错失败，停下的卡片（带“重试”）发给发起的人，交办记 `fixStopped` |
| 成员 | 运行算发起人的（先用他自己的 AI 账号，照成员运行的现有规则）；没有全局 `code.delegate` 的全程在沙箱里（[交办在哪跑](../kernel/multi-user.md#交办在哪跑)）；有的，编码那一步仍要求进沙箱（`runRole` 的 `requireSandbox`），没进就在写文件前失败。他没有 `code.delegate` 时，这次交办的编码和评审运行仍能用交结果的工具（`sync_branch`、`attach_artifact`、`report_tests`、`submit_design`、`submit_review`、`submit_change_points`、`rule_review`、`plan_review`），只在这次交办里、且他仍有 `uidesign.fix` 时 |
| 做完 | 宿主听交办的编码轮和评审结束：最后一轮评审通过（或被推送）时，带来的问题在交办工作区里按文件整份重查（`lintWorkspaces`，行号会变，按规则、文件和现值认），没再出现的标 `fixed`（`status_by` 是 `host`，备注写交办 id）；没有文件位置的（页面检查的问题）不动。然后通知发起的人：分支名、改了哪些文件（diffstat）、重查结果、编码 Agent 的说明。只做一次 |

和方案不同的地方：扩展里的调值没做（先只做预览页浮层）；检查页的入口是“交给修复…”（U2，见第 15 节）；补丁的源码位置只认页面上的属性，不像扩展那样另读；“只过一次”的评审在评审要改时等人，不会自动开第二轮；越界后的重做在同一轮里接着做，不另开一轮。

## 8. 检查与走查

### 8.1 三个时机

| 时机 | 查什么 | 谁触发 |
| --- | --- | --- |
| **写代码时** | 源码检查：改过的样式文件和内联样式里的值是不是 token、有没有手写该用组件的东西、有没有不在清单里的组件覆盖 | 编码 Agent 和原型 Agent 随时调 `uidesign_lint`；它们的说明里写明“动了界面文件，交之前先查” |
| **交任务、出版本时** | 源码检查 + 页面检查（对预览里受影响的页面和场景） | 宿主自动跑：编码任务 `finish_task` 时改了界面文件就查，结果回给编码 Agent，有 error 的不算完成；原型每出一版都查 |
| **评审、走查时** | 页面检查 + 对照检查（有基准时） | 评审多一个检查项“界面规范”（档案 `uidesign-checker`，只在改了界面文件时进评审）；设计同学在对话里给地址、在扩展里点“走查这一页”；挂了确认版本或 Figma 稿的事项，交办做完自动对照一次 |

写代码时就查，是为了不把“间距不在档位里”这类问题留到走查。走查留给程序判断不了的东西和对照。

**已实现（2026-12-10，B1c）**：前两个时机的源码检查和评审项。

| 项 | 实际做法 |
| --- | --- |
| 写代码时 | `coder` 角色有 `uidesign_lint`、`uidesign_spec` 和一节“界面规范”：动了样式或组件，交之前先跑，按建议换成 token 和组件，要保留的在 `finish_task` 里写理由 |
| 交任务时 | `finish_task` 时，这一项的提交（`Omem-Task: T<n>`，从工作区起点算）改了 `fileKind` 认得的文件、仓库空间有规范，宿主用 `uidesign_lint` 的同一套代码查这一项改的行（基线是这一项第一个提交的父提交；几个提交不相连时，中间别的项在同一文件里改的行也会算进来）。有错误：工具报错、带问题清单，这一项仍在编码中；只有提醒：完成，提醒作为宿主的说明附在这一项上；连续三次被挡：第四次放行，这一项上写“界面规范检查未过”；规范读不了（`SpecError`）：不挡，写明没查。代码 `src/loops/uidesign/finish-lint.ts` |
| 开关 | 设置 `uidesign.lintOnFinish`（默认开，“助手”区域）。没有规范的空间先按设置判断，不跑 Git |
| `fileKind` 含 `.ts` / `.js` | 只改了逻辑的 `.ts` 文件也会查（多半没有问题），这是方案定的判断；评审项的加入条件另外排除了它们 |
| 原型出版本时 | 不在这一包，B2 自己调 |
| 评审时 | 档案 `uidesign-checker`（`src/loops/uidesign/plugin/agents/checker.md`）和技能 `uidesign-check`：读宿主存下的检查（`uidesign_findings`）、规范的软规则，必要时自己 `uidesign_lint`，分成要改、规范该更新、可以记成例外，用 `submit_review` 交 |

**评审项怎么启用**：不用本人手配。Agent 档案的 frontmatter 可以写 `review`（`label`、`blocks`、`when`），本人没在 `review.checks` 里配这个档案时，它就是一个评审项（`src/loops/coding/review/review.ts` 的 `offeredChecks`）。`uidesign-checker` 写的条件是：

```yaml
review:
  label: 界面规范
  blocks: major
  when:
    all:
      - { field: change.uiSpec, op: is, value: true }   # 新的评审条件字段：有改动的仓库所在空间有规范
      - { field: change.paths, op: endsWith, value: [".css", ".pcss", ".less", ".scss", ".vue", ".jsx", ".tsx", ".html"] }
```

- 不按修改项推进的交办：条件满足时自动加进评审计划（和本人配了 `when` 的评审项一样）。
- 按修改项推进的交办：评审负责人决定看什么，说明里会列出“改动满足加入条件的评审项”，要它除非明显无关都选上；它仍可以不选，并写理由。
- 本人想改标签、阻断级别或条件，在评审设置里给 `uidesign-checker` 加一条，以本人的为准；不想要它就停用插件 `uidesign`，或给它配一个永远不满足的条件。

### 8.2 源码检查

不起浏览器，只读改动的文件，几秒出结果：

- 解析样式文件（CSS、Less、SCSS）和组件文件里的内联样式、样式对象，取出颜色、间距、字号、圆角、阴影的字面量，和 token 比。命中的提示用哪个 token，差一点的给最近的档位。
- 选择器里出现组件库的类名前缀、又不在 `overrides` 里的，报 `component-override`。
- 模板里出现 `insteadOf` 列的写法的，报 `raw-control`。
- 只报改动的行，老代码里已有的问题不算这次的。

它是纯函数（文件内容和规范进，问题出），可以作为工具、交办的检查命令和仓库 CI 里的命令（`omem tool uidesign_lint`）用。

**已实现（2026-12-10，A5）**，和上面不同或方案没写到的地方：

| 项 | 实际做法 |
| --- | --- |
| 代码 | `src/loops/uidesign/check/scan.ts`（取声明和标签）、`values.ts`（颜色、长度、档位）、`source-lint.ts`（规则和文字版）；工具的取文件和改动行在 `src/loops/uidesign/lint.ts` |
| 读哪些 | CSS、Less、SCSS、Vue 的 `<style>` 和模板里的 `style` / `:style`、JSX 的 `style={{}}` / `sx={{}}`、名字带 style 或 css 的样式对象、`css` / `styled.x` 模板；HTML 的 `<style>` 和 `style`。缩进语法的 Sass 不读 |
| 不算字面量 | `var()`、`env()`、`url()`、字符串、`$x`、`@x`、插值；`calc()` 里的长度不按档位查；CSS 自定义属性的定义（`--x: #fff`）不查 |
| 圆角、阴影 | 圆角没有单独的规则，没查；阴影里的颜色按 `token-color` 查，整串等于某个阴影 token 时不报 |
| 规则没列 | `rules.yaml` 里没列的规则不查（等同 `off`） |
| 组件覆盖 | 只看样式表选择器里的类名前缀；`overrides` 列过的声明（位置、属性、值都对上）哪条规则都不报。内联样式写在组件标签上（`<Button style>`）不报覆盖 |
| `insteadOf` | 认得原生 button / input / select / textarea、checkbox / radio、带点击的 div / span；别的短语（如“像按钮的链接”）不查，结果末尾列出 |
| 例外 | 按 `rule` 加 `file`（glob）和 / 或 `selector`；只写 `page` 的例外不用于源码检查 |
| 工具参数 | `paths`、`base`、`all`（整份查）；不给 `base` 时用交办的基线（`changeBase`），没跟踪的新文件整份查；路径按真实路径限定在工作区里 |
| 在哪能用 | 只在带工作区的运行里（交办编码、评审、原型）；`omem tool uidesign_lint` 在运行外和设备的外部 Agent（`code_workspace`）都还用不了；运行外和仓库 CI 用命令行 `omem uidesign lint`（不起 Agent，按规范名或空间查检出目录） |
| 输出 | `Finding` 的 `id` 是 `src:<文件>:<行>:<规则>:<序号>`；文字版每个文件里同一规则超过 5 处折成“另有 N 处” |

### 8.3 页面检查

规则检查器已实现（`src/loops/uidesign/check/page-rules.ts` 的 `checkProbe`，2026-12-10）；页面快照的两个来源（扩展、宿主的无界面浏览器）和工具 `uidesign_probe` 已实现（B1b，2026-12-10，见本节末尾）。

先把页面读成一棵带计算样式的树，之后的检查都是对这棵树的纯函数：

```ts
type ProbeNode = {
  id: string; sel: string; tag: string; text?: string;
  comp?: { name: string; variants?: Record<string, string>; custom?: boolean };  // 按 components.yaml 认组件和自有块
  box: [x: number, y: number, w: number, h: number];              // 相对父节点内容区
  style: { color?: string; bg?: string; fontSize?: number; fontWeight?: number; lineHeight?: number;
           radius?: number; border?: string; shadow?: string; opacity?: number;
           dir?: "row" | "column"; gap?: number; pad?: [number, number, number, number]; align?: string; justify?: string };
  src?: string;                                                   // 文件:行，页面带得出时
  children: ProbeNode[];
};
type Probe = { url: string; viewport: [number, number]; dpr: number; scene?: string; at: string; root: ProbeNode; shot: string };
```

树有三个来源，结构相同：设计同学自己浏览器里的扩展（登录态和真实数据都在）、宿主用无界面浏览器打开预览地址（没有人在场时）、Figma 的节点树（查画稿）。规则检查对三种来源是同一套代码。

页面检查查 `rules.yaml` 的硬规则，再和同一页面模式、同一种自有块的样板比关键尺寸。组件上的样式和组件默认值不同、又在 `overrides` 里的不报；自己画的块只按 token 和档位查。

**组件库自己的元素不查颜色、间距和字号**（2026-12-11）。组件库内部有自己的取值（弹出层内边距 6、单选按钮内边距 5 这类），页面改不了；第一次在真实页面上跑时，每个场景三十多条提醒全是这一类。判断办法：元素自己的类（选择器最后一段里的）以规范 `rules.yaml` 的 `libraryClasses` 或某个组件的 `code.classPrefix` 开头。`acme-` 这样以连字符结尾的前缀管所有以它开头的类，`acme-button` 这样的只管它自己和后面接 `-`、`_` 的（`acme-button__text`）。它里面由页面放进去的元素照常查；文字被裁、对比度、原生控件三条规则不受影响。覆盖组件库内部样式由源码检查的 `component-override` 报。检查结果带跳过了多少个（`library`）。选择器里一段最多带三个类，组件库的类排在后面时认不出，照常查。

**页面快照的两个来源（已实现，2026-12-10，B1b）**：

| 项 | 实际做法 |
| --- | --- |
| 采集脚本 | `src/loops/uidesign/probe/collect.ts` 的 `collectProbe`，纯 DOM 代码，一份两处用：扩展把它打包成注入脚本 `chrome/src/inject/ui-probe.ts`；宿主把它连同几个纯函数（`PROBE_PARTS`）拼成一段源码文本（`probeExpression`）在无界面浏览器里执行。所以它和这些纯函数只能用自己的参数和页面的全局对象，测试在一个假页面里执行这段文本来守着 |
| 节点 | 从根元素（选择器，默认 `body`）往下走。`sel`：唯一的 id、`data-testid` 是锚点，否则从锚点或 `body` 起按“标签 + 最多三个稳定类名（去掉 CSS Modules、CSS-in-JS 生成的哈希类）+ 必要时 `:nth-of-type`”拼，用 `>` 连；跨 Shadow DOM 和同源 iframe 用 ` >>> ` 分段。`box` 相对父节点内容区，根节点按页面坐标（滚动不影响）。`style` 只留有意义的值：颜色（有文字或和父元素不同时）、不透明的背景、有文字时的字号字重行高、左上圆角、第一条有效描边、阴影、小于 1 的透明度、flex / grid 的方向间距对齐、非零内边距 |
| 跳过和折叠 | `display: none`、透明度 0、尺寸为 0（`overflow: visible` 的零尺寸盒子和 `display: contents`、`visibility: hidden` 只让子元素接到上一层）、`aria-hidden` 且看不见的跳过；`script`、`style` 等和扩展自己的浮层（`omem-*`）跳过。只有一个子元素、自己没样式文字组件源码位置的包装元素（`div`、`span` 这类和自定义元素）折掉 |
| `clipped` | 有文字、不是行内元素，滚动尺寸超过可见尺寸且溢出被藏（`hidden` / `clip`），横向没有 `text-overflow: ellipsis`、纵向没有 `-webkit-line-clamp`。溢出但可见（`visible`）不算 |
| `comp` | 宿主从规范算出识别规则（`compMatchers`）传进脚本：组件库组件认 `code.classPrefix` 这个类名本身（前缀开头的子部件类名不算，免得表格的每个单元格都认成表格），变体认 `variants` 里的 `class`；自有块认 `code.path` 文件名的几种写法（`stat-card`、`StatCard`、`statCard`）作类名，或 `data-comp` / `data-component` / `data-block` 等于块名。组件库组件里面的原生控件算组件自己的部件（带同名 `comp`，免得 `raw-control` 误报） |
| `src` | 默认认 `data-insp-path`、`data-source`、`data-loc`（可配置），`文件:行:列` 去掉列号 |
| 限制 | 最多 5000 个元素、60 层，超了截断，节点上 `more` 是略去的子元素数；`Probe` 加了可选字段 `note` 说明截断和跨域 iframe（跨域 iframe 只留占位节点，`name` 写明没读） |
| 扩展 | 助手通道的 `read` 任务带 `probe`（采集选项）时，在任务标签页主框架注入 `inject/ui-probe.js` 采集，节点文字按“读页面”的规则遮盖，交回整段 JSON（通道里单独 3 MB 的预算，超了记成截断而不是截半段）和可见区域截图；扩展登记时多声明能力 `uidesign-probe-v1`。站点名单、任务租约和截图都沿用 `read` 的现有做法，侧边栏的“走查这一页”见 8.6 |
| 宿主 | `src/loops/uidesign/probe/server.ts` 的 `captureUrl(app, url, { selector, viewport, scene, spec })`：`aad mcp --allow-input` 的 `browser_open` 开一个无界面、临时资料的浏览器（不发任何输入），经调试端口设视口（默认 1440×900）、打开地址、等 load 后再等 0.8 秒、执行采集、截可见区域，最后 `browser_close`。地址只允许预览（`/pv/<预览>/…`，直接转到预览自己的开发服务）和本机回环地址（预览的端口；本人和宿主自己还可以开别的本机开发服务，omem 自己的端口不行）；成员只能开自己看得到的预览。打开返回 4xx/5xx、导航失败、脚本出错、超时（默认 45 秒）各有原因 |
| 没装 aad | 报“这台机器上还没有页面快照……”，服务状态提醒（种类 `page-probe`）开一次、不重复，之后能采了就收回 |
| 原型 | 服务启动时 `setSceneCapture(sceneCaptureFor(app))`：原型每个场景经 `captureUrl` 采，认组件用仓库空间的规范 |
| 工具 | `uidesign_probe(target, selector?, via?, viewport?, tab?, browser?, space?)`（分组 `uidesign`）。不给 `via` 时本人在场且扩展能采就用 `browser`，否则 `server`；默认走 `browser` 而本人浏览器里没开着这一页时改由宿主打开。快照经 `saveProbe` 存成句柄（空间：预览所在的空间，或当前空间），截图存成运行产物，返回节点数、认出的组件、截图地址和句柄。`target` 也可以给原型（C2b）：`<原型 id>[:<版本>][:<场景>]`，宿主拼出这个场景在原型预览上的地址（`sceneAddress`），由宿主打开（`via=browser` 时拒绝），快照带场景名；不写场景取那一版的第一个，给了旧版本时说明预览跑的是最新一版的代码 |

### 8.4 对照检查

基准是 Figma 节点或确认过的原型版本，分四层比：组件（是不是那个组件和变体）、样式（文字、字号字重行高、颜色、圆角、描边、阴影）、布局关系（方向、间距、内边距、对齐）、尺寸（固定、撑满、随内容）。不比像素。

两棵树的节点要先配上：

- 区域的根由人配一次：扩展选页面元素，Figma 那边读当前选中的节点或贴节点链接。配好的对应关系存下来，下次不用再配。基准是原型版本时，两边选择器多半相同，自动配。
- 子节点自动配：同一个组件或自有块、相同的静态文字、位置接近，三项加权，低于阈值的不配，报成“基准里有、页面里没找到”。
- 数据文字不比内容，只比样式；多出来的包装元素忽略。

容差写在规范里（长度 2px、字号 1、颜色每通道 4），可以按规范调。

**已实现（2026-12-10）**：比较引擎（C2a，`src/loops/uidesign/check/compare.ts` 的 `compareProbes` / `compareText`，纯函数）和接线（C2b，`src/loops/uidesign/compare-check.ts`、`compare-migrated.ts`、`figma-probe.ts`、`compare-http.ts`）。

| 项 | 实际做法 |
| --- | --- |
| 入口 | `uidesign_check(probe, target?, baseline?, pairs?, rules?)`：给了 `baseline` 就把 `probe`（页面）和基准对照，存成一次 `compare` 检查，返回 `compareText` 的摘要和检查文字版；`rules` 默认 true，同时跑页面规则检查、另存一次 `page` 检查（两种分开存，各自沿用状态），false 只做对照 |
| 基准 | 三种写法：页面快照句柄 `prb…`；`figma:<文件 key>:<节点 id>` 或带 `node-id` 的 Figma 链接，宿主以调用者的 Figma 连接（或共享给他的）读节点、用插件的 `figmaToProbe` 转成树（深度 6）并存成快照；`proto:<原型 id>[:<版本>]:<场景>`，读那一版场景存下的快照，不写版本用确认的那一版。读不到时各有原因：没连 Figma、没开“读设计稿”、原型没确认过、没有这个场景（列出有哪些）、那一版没存快照 |
| 组件名 | Figma 的组件名是组件集的名字，页面上是规范里的名字：Figma 这边按规范 `components.yaml` 的 `figma.names`（和名字本身，不分大小写）换成规范里的名字再比 |
| `figma_node(save)` | 插件上下文加了 `saveProbe`（进程内和隔离插件的 rpc 都有，5 MB 上限），`figma_node` 的 `save: true` 把每个节点整棵（按 `depth`，不受 `max_chars` 截断）存成快照，返回句柄 |
| 对象 | `target` 给了就用它（再查同一个对象时按它沿用状态）；不给时页面检查是地址加场景，对照检查是“地址加场景 对照 基准”。检查表加了 `baseline`（`probe:<id>`、`figma:<文件>:<节点>`、`proto:<原型>:<版本>:<场景>`）和 `baseline_probe_id`（第 273 版迁移） |
| 配对 | 人给的 `pairs`（`{expected, actual}`，节点 id 或选择器）先在两棵树里找到，找不到的列出来报错；找到后按选择器存进表 `uidesign_pairs`，键是空间、基准（原型不带版本）、页面（路径去掉 `/pv/<预览>`，有场景时加 `#scene=`）、根选择器。没给时用存下的那组（这次找不到的几处跳过并说明）。都没有、两边都是页面树（不是 Figma）时，两边各只出现一次的选择器自动配成对（连同两个根）：只靠打分时，没有文字、没有组件的同类 `div` 得分到不了门槛，原型版本对正式页面这种结构相同的情况会整块配不上 |
| 配不上的提示 | 基准里有节点没配上时，结果末尾列出前几个（名字和选择器），说明可以给 `pairs`，一般给区域的根就够，存下后下次自动用上 |
| 没有规范 | 按默认容差比，组件覆盖都不算预期内，结果里说明；规范读不了（`SpecError`）时记一次 `unchecked` 并说明，不比 |
| 接口 | `GET /api/uidesign/pairs?space=&baseline=&page=&limit=`、`GET /api/uidesign/pairs/:id`、`PUT /api/uidesign/pairs {space, baseline, page, root?, pairs}`（整组替换，空列表就是删）、`DELETE /api/uidesign/pairs/:id`，都是 `self`，按能读的空间。表进拉取 |
| 档案 | `uidesign-checker`、`uidesign-prototyper` 和插件清单加了 `uidesign_probe`、`uidesign_check`；评审运行可用的工具（`REVIEW_TOOLS`）也加了这两个，评审项能自己采页面对照；技能 `uidesign-check`、`uidesign-prototype` 各补了什么时候对照 |

**转正后自动对照**（`compare-migrated.ts`）：服务启动时注册 `onProtoStage`，原型进到 `migrated` 时：

1. 确认的那一版没有存快照的场景，或这台机器没有页面快照（没注册 `setSceneCapture`），只在原型的会话里说明，不对照。
2. 用仓库原型约定的预览命令（`repoProto.command`）起转正交办的工作区（`startPreview`，同一仓库同时只能开一个预览，原型自己的预览会被停掉），最多等 3 分钟。起不来也只说明。
3. 逐个有快照的场景，按同样的场景地址（`sceneAddress`）采正式代码的页面，和确认版本的快照对照，存成 `compare` 检查（对象 `proto:<原型 id>#scene=<场景>@code`，运行和交办记转正交办），用存下的对应关系或相同选择器配对。
4. 停掉这次起的预览，在原型的会话里说一声：每个场景几个错误、几个提醒、检查 id，怎么看。

设置 `uidesign.compareOnMigrated`（默认开，“助手”区域）。哪一步失败都只说明、记日志，不影响转正本身和 `migrated` 这一档。

### 8.5 问题清单

```ts
type Finding = {
  id: string; check: string;
  rule: string;                       // token-color，或 compare.style.fontSize
  layer: "source" | "rule" | "component" | "style" | "relation" | "size";
  level: "error" | "warn" | "design"; // design：页面可能是对的，设计稿或规范要更新
  node?: string; file?: string; line?: number;
  expected?: string; actual?: string; delta?: number; fix?: string;   // fix：建议的改法，如换成哪个 token
  shot?: string;
  status: "open" | "fixed" | "ignored";
  note?: string;
};
```

清单按严重程度排，同一条规则的问题折在一起。给编码 Agent 的是紧凑的文字版（文件、行、建议改法）。给人的是带截图的页面，批量处理：确认（进修改）、忽略（可顺手记成例外或允许的覆盖）、标成“规范要改”。确认的那些可以直接发起快改，改完对同一批节点重查。

**已实现（2026-12-10，B1c）**，代码在 `src/loops/uidesign/checks.ts`：

| 项 | 实际做法 |
| --- | --- |
| 表 | `uidesign_checks`：空间、运行、交办（`work_id`）、修改项（`task_seq`）、种类 `source` / `page` / `compare`、对象 `target`、场景、规范名、页面快照、结果（`clean` / `warned` / `errors` / `blocked` / `released` / `unchecked`）、摘要（还开着的错误、提醒、规范要改数，忽略数，文件数或节点数，备注）、谁、时间。`uidesign_findings`：`Finding` 的字段（问题自己的 id 存在 `finding_id`），加所属检查、空间、状态、备注、改状态的人和时间。索引按检查、按空间和状态、按对象、按交办。都进拉取同步。一次检查最多存 2000 条问题 |
| 对象 | 交付时的源码检查 `task:<交办>:T<n>`；`uidesign_lint(save)` 是 `work:<交办>`（不在交办里时 `run:<运行>`，几个仓库时后面加 `@<空间>`）；页面检查是地址，有场景时加 `#scene=<场景>` |
| 沿用状态 | 同一对象、同一种类的上一次检查里，被忽略的问题在这一次仍是忽略（备注跟着）。先按问题 id 认，认不出再按规则、文件或节点、实际值、期望值认（源码问题的 id 带行号，代码上面加了行就变了）。改成“已改”的再出现时是开着的 |
| `Finding` | 没改字段。存下的问题 `id` 是行自己的 id（改状态用它），问题原来的 id 在 `findingId`，所属检查在 `check` |
| 改状态 | 能看那个空间就能改（不另要能力）。`ignored` 加 `exception: true`（要写备注）时，调 `proposeSpecChange` 提一条 `exception`：规则、文件（源码）或页面路径和节点的选择器（页面检查，从快照里找）、理由、人、日期；对照检查的规则（`compare.*`）记不成例外。规范本身不变，等有 `uidesign.spec.edit` 的人接受 |
| 页面快照 | `src/loops/uidesign/probe/store.ts`：`saveProbe(app, runId, probe, space) → id`、`readProbe(app, id)`、`probeInfo(app, id)`，存在数据目录的 `uidesign/probes/<id>.json`，带空间；B1b 合并时对齐 |

工具：`uidesign_check(probe)` 对一个页面快照跑页面检查（`checkProbe`）并存成一次检查，返回清单和检查 id；给了 `baseline` 时另做一次对照检查（C2b，见 8.4），`target` 给检查的对象起名。`uidesign_findings` 不带参数列这次交办（或空间）的检查，`check` 读一次检查的问题，`update` 批量改状态；评审运行里只读。`uidesign_lint` 加 `save`。

接口（路由 `self`，处理函数里按能读的空间筛）：

| 接口 | 做什么 |
| --- | --- |
| `GET /api/uidesign/checks?space=&work=&run=&target=&kind=&limit=` | 检查列表，新的在前；指定读不到的空间 403 |
| `GET /api/uidesign/checks/:id?status=` | 一次检查和它的问题（错误在前）；读不到 404 |
| `GET /api/uidesign/findings?space=&status=&limit=` | 按空间和状态（默认 open）列问题，最近改过的在前 |
| `POST /api/uidesign/findings/status` | `{updates: [{id, status, note?, exception?}]}` 批量改，逐条返回结果、提议 id 或没改的原因 |

### 8.6 扩展里走查这一页（已实现，X1，2026-12-10）

设计同学打开一个页面，在扩展侧边栏点一下“走查这一页”，就看到哪里不合规范，点一条问题，页面上把那个元素框出来。宿主代码在 `src/loops/uidesign/walk.ts`、`walk-http.ts`，扩展在 `chrome/src/sidepanel/walk/WalkPanel.vue`、`use-walk.ts`、`shared/walk.ts`、`inject/walk-marks.ts`。

**入口放在「选择」页顶上的分段（选择 / 走查）**，没有另占导航的一格：

- 走查也是对着这一页、在页面上框元素，和「选择」同一类事（浏览器扩展方案第七节：侧边栏管和这一页有关的事）。
- 侧边栏导航已经七格，`pages.ts` 写明八格以上要换做法。
- 走查第一次点开才创建，切回「选择」时撤掉页面上的框，切走再回来结果还在。

接口 `POST /api/uidesign/walk`（路由 `self`），一个接口两步：

| 步 | 请求 | 回答 |
| --- | --- | --- |
| 先问 | `{url, space?}` | `ready`：空间、规范名、场景、检查对象，`collect`（认组件的规则，扩展采集时带上）；原型预览页另有 `proto`（确认的版本、场景、能不能对照） |
| 走查 | `{url, space?, baseline?, probe}`，`probe` 是扩展采集结果的 JSON 文本 | `done`：页面检查（和对照检查）的 id、结果和摘要，全部问题（带选择器、元素标签和文字开头、组件名、源码位置），快照截断的说明 |

两步都可能回：`choose-space`（页面没对应上空间，或对应好几个，列出能选的）、`no-spec`（空间没有设计规范）、`bad-spec`（规范读不了，写明文件和字段）。

| 项 | 实际做法 |
| --- | --- |
| 找空间 | 给了 `space` 就用它（要能读，否则 403）；原型的预览页（`/pv/<预览>/…`）用原型的仓库空间（读不了时用业务空间），本人看不了这个原型时 404；其他页面按空间设置里的站点（`resolveBrowserSite`，看的人能读的空间），对上一个仓库就用仓库空间。没对上时列出看的人能读、有规范的空间（最多 50 个）让他选 |
| 场景 | 按仓库的 `repoProto.sceneParam` 从地址里取（预览页按预览底下的路径），没有约定时没有场景 |
| 检查对象 | `页面地址（不含查询参数和 hash）#scene=<场景>`，所以同一页换了查询参数再查，仍沿用上次忽略的问题；对照检查是“对象 对照 基准” |
| 快照 | 按不可信输入查：JSON、最多 3 MB（超了 413，和助手通道里快照的预算一样）、节点要有 `id` / `sel` / `tag` / `box` / `style` / `children`、最多 2 万个节点 200 层；采集脚本自己报的错（找不到根元素）回 422。存成快照（`saveProbe`），来源 `browser` |
| 对照 | 给了 `baseline`（扩展只给 `proto:<原型>:<场景>`，即确认的那一版）时另做对照检查；基准读不了（没有这个场景、那一版没存快照）时页面检查照存，回答里 `compareError` 写原因 |
| 存成谁的 | 检查的 `created_by` 是走查的人，没有运行 |

扩展这一边：

| 项 | 实际做法 |
| --- | --- |
| 采集 | 侧边栏直接注入 `inject/ui-probe.js`（`background/ui-probe-page.ts` 的 `pageProbe`，和助手通道的采集同一套，节点文字同样先遮盖），不经助手和后台。要这个站点的权限：没有时提示，本人点“授权这个站点”当场申请（`optional_host_permissions`），不看助手的站点名单（这是本人自己点的、只发到 omem） |
| 进度和出错 | 三步（找规范、读页面、检查）各有状态；出错说原因：没连 omem、站点没授权、页面读不了（浏览器内置页面、没加载完）、页面里的采集失败、快照超过 3 MB、空间没有规范或规范读不了、页面没对应上空间（就地选一个） |
| 结果 | 顶上摘要（几个错误、提醒、规范要改，查了多少元素，哪份规范和空间），“在 omem 里打开”链到 `#/uidesign/checks/<id>`；问题按规则分组（错误的组在前），每条是元素（选择器最后一段、组件名、文字开头）、期望 → 实际、建议；“要处理 / 已忽略”两栏 |
| 页面上框元素 | 点一条：`inject/walk-marks.js` 按选择器找回元素（` >>> ` 逐段进开着的 Shadow root 和同源 iframe），滚到可见，用 overlay-kit 的 `highlightElement` 框出来配一句话；悬停时临时框一下。找不到时在那一条下面说明。元素在 iframe 里时框 iframe。页面上按 Esc、侧边栏关了（页面脚本连的端口断开）都撤 |
| 每条能做的 | 忽略（`POST /api/uidesign/findings/status`，可勾“记成例外”，这时理由必填）；提给原型（原型预览页，和「选择」的提给原型同一个接口，选择器、文字和页面上量到的位置作定位，规则和建议进附注）；复制（规则、完整选择器、期望、实际、建议、源码位置） |
| 对照的开关 | 切到原型的预览页时先问一次（不带快照），确认的版本有这个场景的快照才显示“和确认的第 N 版对照”，否则写为什么不能。其他页面只在本人点走查时才把地址发给 omem |
| 状态 | 每个标签页上一次的结果留在侧边栏（内存里，侧边栏关了就没了，不存 storage）；地址变了（含 hash）或页面又加载过一次，提示“页面变了，重新走查”，悬停不再框元素 |

和方案、简报不同的地方：

- 场景由宿主按仓库约定从地址里取，扩展不自己解析：场景参数的写法每个仓库不同，只有宿主知道。
- 扩展的状态只在内存里：留住它要再加一个 storage 键和迁移，现在“切走再回来还在”已经够用。
- 没做调值面板、Figma 基准的入口。

## 9. Figma

### 9.1 读（已实现，2026-12-10）

工具放在 `plugins/figma`（`read-tools.ts`），分组 `figma`，连了 Figma（自己的或共享给他的）才有：

| 工具 | 做什么 |
| --- | --- |
| `figma_node` | 读一个或几个节点（最多 10 个），整理成 `ProbeNode` 树，每个节点一份 `Probe`（`source: "figma"`）。`box` 相对父节点内容区（去掉内边距）；自动布局 → `dir` / `gap` / `pad` / `align` / `justify`；第一个可见的纯色填充 → `bg`（文字是 `color`）；文字样式、圆角、描边、阴影、透明度；组件实例 → `comp`（组件集名和变体值）；绑定的变量 → `vars`（按样式键记变量名，变量接口读不到时是 id）。深度默认 4、最多 8；结果超过 `max_chars`（默认 4 万字符）时从最深一层往上截，被截的节点写 `more` |
| `figma_render` | `/v1/images` 拿签名地址后下载，用 `ctx.saveArtifact` 存成运行产物（没有运行时存成调用者的文件）；一次最多 6 个，png / jpg / svg，scale 0.5–4 |
| `figma_tokens` | 变量整理成 `Tokens`：颜色按模式（各模式值相同时只写一个），间距、圆角、字号、字重取档位去重排序，别名解到最终值（按同名模式，否则目标集合的默认模式），可按集合名筛。数值变量先看 Figma 里设的用途（scopes），没设时看名字。变量接口回 403 时读 `/styles` 加样式所在的节点，说明“只读了样式” |
| `figma_components` | 文件（`/components`、`/component_sets`）或团队库（`/v1/teams/:id/…`，最多 5 页）的组件集和变体取值、单独的组件，每项带 `figma.key` 和名字 |

转换是导出的纯函数（`probe.ts` 的 `figmaToProbe` / `fitProbes`，`tokens.ts` 的 `variablesToTokens` / `stylesToTokens`，`components.ts` 的 `componentCatalog`），对照检查和 Figma 插件复用。`ProbeNode` 为此加了三个可选字段：`name`（图层名）、`vars`、`more`。

规范文件的文字作为材料长期查（已实现，2026-12-11）：同一个平台包的 `file` 读取器盯着时按页面存，每页一份 `figma:page/<key>:<页面 id>`，画框分节、文字按阅读顺序、带超链接和评论；读一页用 `page` 读取器。做法和上限见 docs/v2/adapters/connectors.md“Figma 按页面”。材料只有文字、链接和评论，尺寸颜色仍走 `figma_node`。

插件上下文的 `ctx.saveArtifact({ name, data, caption })`（`src/kernel/modules/plugins/artifacts.ts`）：有运行时存成这次运行的产物（`src/kernel/agent/run/artifacts.ts` 的 `attachBytes`，带 key 的地址），没有运行时（插件页、外部 Agent）存成调用者的存储文件（`/api/files/<名字>`，和对话里的附件同一处）。单个 20 MB，隔离运行的插件经 rpc 同样能用。

### 9.2 写评论和开发资源（已实现，2026-12-10）

`figma_comment` 在节点上发评论、回复评论（或对整个文件），`figma_dev_resource` 把原型或分支链接挂到节点上。分组 `figma-write`。

- **身份**：以对话里这个人的 Figma 连接写。他自己没连、但有人把连接共享给他时，用共享的那条。用共享的连接发的评论，在 Figma 里显示的是连接主人的名字，正文末尾写“（由某某经 omem 发出）”。
- **不用批准**：评论和开发资源直接写。每次写一条 `audit_events`（`plugin.tool.write`，用共享连接时 `connectionOwner` 记连接的主人，actor 是调用的人）和一条运行状态事件。要拦的话由本人写操作规则。
- **授权**：账号页多两项功能“写评论”（`comments-write`，`file_comments:write`）、“写开发资源”（`dev-write`，`file_dev_resources:write`）。连接缺这项或 Figma 回 403 时工具报错，有对话时给这个人发授权链接。
- **共享**（`src/kernel/identity/connections/connection-sharing.ts`）：照凭据的出借设置做。平台包声明 `shareable: true` 的平台（现在只有 Figma）才能共享，飞书这类能以本人身份写别处的连接不能。连接的主人在账号页选只给自己 / 指定成员 / 所有成员，存在用户设置 `connectionSharing`（`PUT /api/auth/connections/:provider/sharing`）。成员自己没有这个平台的连接时，`ctx.connection()` 返回共享给他的那条（本人的优先，其余按连接的先后），带 `shared`；他自己有连接（哪怕过期）时不借用。`whenConnected` 的工具对能用共享连接的人开放。

这是一条新的以本人或成员身份写的路径，AGENTS.md 的清单在合并时加上。变量的写入（`file_variables:write`，仅企业版）这一轮不做。`connect_request` 仍只读。

### 9.3 在画布上画：omem 的 Figma 插件（已实现，D1，2026-12-11）

REST 改不了图层，画图靠 omem 自己的 Figma 插件（包 `packages/figma-plugin`）。每次都要设计同学打开 Figma、从菜单启动插件，开着的时候才接任务，所以它不是出原型的快路，用处在于把结果送进 Figma 和把 Figma 里的选择带出来。

| 能力 | 工具（分组 `figma-canvas`） | 用在哪 |
| --- | --- | --- |
| 看插件开没开 | `figma_canvas_status` | 开着哪个文件、哪一页、选中了什么，是不是在等确认 |
| 读当前选中 | `figma_canvas_selection` | 选中的图层经 `exportAsync({ format: "JSON_REST_V1" })` 导出成和 REST 同形的 JSON，宿主用 `figmaToProbe` 转成页面快照（`source: "figma"`）存下，句柄直接交给 `uidesign_check`；可选导出 PNG 存成运行产物。不占 REST 的限额 |
| 按图层描述画 | `figma_canvas_draw` | 声明式的节点树（下面），默认画在“AI 草稿”页（没有就建），一次是一步撤销；画不成的节点记原因、其余照画；返回新图层的链接和读回的快照句柄 |
| 改已有图层 | `figma_canvas_draw` 的 `changes` | 插件界面先列出会动哪些图层（名字、所在页面、改什么、理由），设计同学点“执行”才改；“不执行”或五分钟没人点就返回“没有执行”。插件报告改了却没带确认时宿主不认 |
| 把问题标到画布上 | `figma_canvas_annotate` | 给检查 id（Figma 稿的检查）或问题清单；优先写 Figma 的标注（annotations），节点不支持时画成带编号的小标签，放在页面上名为“omem 标注”的分组里；插件和工具都能一键清掉 |
| 按原型生成图层 | `figma_canvas_from_proto` | 确认版本某个场景的快照经纯函数 `probeToLayers`（`src/loops/uidesign/probe/to-layers.ts`）转成图层描述：规范里有 `figma.key` 的组件换成实例（带变体值），自有块和其余节点按样式画，颜色、间距、圆角、字号对上令牌且规范记了变量 key 的绑变量，其余写死；再走 `figma_canvas_draw` |

**不下发脚本**（第 13 节的退路）。图层描述是一棵 JSON 树（`src/loops/uidesign/canvas-layers.ts`）：`frame`（可带自动布局 `layout`）、`text`、`rect`、`ellipse`、`instance`（组件或组件集的 key、变体、属性）、`svg`（用 `createNodeFromSvg`）；颜色和数值写死，或写 `{var: <变量 key>, value}` 绑变量（导入不了时用 `value`）。一次最多 2000 个图层。变量 key 记在规范 `tokens.json` 的新字段 `figmaVars`（`color.<名>`、`space.<数>`、`radius.<数>`、`fontSize.<数>` → 变量 key），`figma_tokens` 从变量接口读出时顺带填上。

画完的稿子用读回的快照跑规则检查（8.3），有 error 的由 Agent 改，最多三轮（技能 `uidesign-figma-canvas`）。

**通道**（`src/loops/uidesign/figma-plugin/`）：照浏览器扩展的做法，插件轮询取任务、回结果，omem 不主动连它，插件不能在后台运行。

| 部分 | 做法 |
| --- | --- |
| 配对 | 账号页“已连接的应用”下面的“Figma 插件”生成配对码（8 位，十分钟内有效，只能用一次；全站一分钟内错 20 次就先拒一分钟），粘进插件换成插件令牌 `ofp_…`；表 `uidesign_figma_plugins` 只存码和令牌的哈希，记最近一次连上的时间、文件、页面和插件版本。每个人配自己的（成员也能），可以在账号页作废，令牌当场失效；停用的人的令牌也失效 |
| 接口 | 插件用 `POST /api/uidesign/figma-plugin/pair`、`hello`、`GET …/poll`（长轮询 25 秒）、`POST …/presence`（页面、选中、是否在等确认）、`POST …/result`。只认插件令牌：不认登录会话、API 令牌，也不因为是本机来源就放行。插件界面的 iframe 来源是 `null`，只有这几个接口回 `Access-Control-Allow-Origin: *`（不带凭据），`OPTIONS` 预检也只在这里；别的接口照旧不回跨域头。账号页用 `POST …/codes`、`GET …/pairings`、`DELETE …/pairings/:id`，只管自己的 |
| 任务 | 放在内存里，和等它的工具调用同生共死：重启后调用失败，插件那边的任务在下一次轮询时作废。插件没开时工具立刻说“某某的 Figma 插件没开着”；读和标注 60 秒、画 120 秒、要确认的 300 秒没有回音就算失败并通知插件丢弃；运行结束时取消它的任务 |
| 谁的画布 | 任务只发给调用者（`ctx.userId`）自己的插件，结果只有接到任务的插件能交；一个人开在几个文件里时默认最近在用的那个，工具可用 `file` 选。没有共享，本人也不能经工具往成员的画布上画 |
| 审计 | 画、改、标注每次写一条 `audit_events`（`figma.canvas.draw` / `figma.canvas.annotate`，actor 是调用的人，带文件 key、页面、新建 / 改动 / 失败的数量，改已有图层没执行的也记）和一条运行状态事件 |

工具放在宿主（`src/loops/uidesign/figma-plugin/tools.ts`），没放平台包 `plugins/figma`：要知道对话者是谁、他配对的插件开没开，这些只在宿主的通道里；平台包的工具以 Figma 连接调 REST，和插件令牌无关。

**插件怎么打包和发布**（`packages/figma-plugin/README.md`）：

- 打包出来是三个文件：`manifest.json`、主线程脚本 `code.js`（在 Figma 的沙箱里跑，能碰图层，碰不到浏览器接口）、界面 `ui.html`（脚本和样式内联，在 iframe 里跑，能发网络请求，碰不到图层）。两边靠 `postMessage` 互通。构建用仓库根上的 vite，不加依赖；Plugin API 的类型是按官方文档手写的子集（`src/figma-api.d.ts`）。
- omem 的地址是构建参数：`OMEM_URL=https://omem.example.com pnpm --filter omem-figma-plugin run build`，写进 `networkAccess.allowedDomains` 和界面的默认地址；只接受 https，本机调试的 `http://localhost:<端口>` 进 `devAllowedDomains`。仓库里不写真实地址。manifest 用 `documentAccess: "dynamic-page"`，开 `enablePrivatePluginApi`（组织内发布的插件才拿得到文件 key）。
- 发布有三种：开发时在 Figma 桌面端从本地 manifest 导入（只有桌面端能导）；发布到组织内（组织版和企业版，不经 Figma 审核，只有组织成员能装，在桌面端 Plugins → Manage plugins → Publish 里把发布对象选成组织）；公开发布到社区（要过 Figma 审核）。我们用第二种。
- 界面约 320×480：没配对时粘配对码；配对后显示连着哪个 omem、以谁的身份、当前状态（等任务 / 正在做 / 等你确认 / 连不上几秒后重连）、最近的任务和结果、要确认的改动和“执行 / 不执行”、“清掉 omem 的标注”和“断开”（只清本机的令牌）。令牌存 `figma.clientStorage`，颜色沿用 `web/src/styles.css` 的 token，深浅跟 Figma 的主题。

没在真实 Figma 里跑过：上面这些 Plugin API 的用法都按官方文档写、只对着假的 `figma` 对象测过，拿不准的几处列在插件包 README 的“没在真实 Figma 里跑过的”。

## 10. 权限与身份

| 能力 | 默认 | 说明 |
| --- | --- | --- |
| `uidesign.view` | 能看空间的人都有 | 看原型、版本、检查结果，批注 |
| `uidesign.proto` | 关，本人按人、按仓库空间打开 | 发起原型、让助手改、确认版本。运行算他的，用他自己的 AI 账号在先 |
| `uidesign.fix` | 关，本人按人、按仓库空间打开 | 发起只改样式的交办 |
| `uidesign.spec.edit` | 关 | 接受规范的提议、改规范、记例外 |

- 成员发起的原型和样式修改都在沙箱里跑，只能改设置里列的目录，只推到自己的分支。没进沙箱的成员运行不给工作区。
- 没有账号的人只能经带 key 的链接看和批注，批注署名取飞书身份（从飞书里打开时）或他自己填的名字，不能确认版本。
- 群里说话的始终是机器人。Figma 的评论和画稿以对话者的连接（或共享给他的连接）写。

## 11. 实现放在哪

| 部分 | 位置 |
| --- | --- |
| 表、接口、工具（分组 `uidesign`） | 宿主 `src/loops/uidesign/`；接口 `/api/uidesign/*` |
| 检查器（源码检查、规则检查、对照检查、节点配对） | `src/loops/uidesign/check/`，纯函数，不碰数据库 |
| 档案和技能 | 内置插件 `src/loops/uidesign/plugin/`（只有清单、`agents/`、`skills/`） |
| Figma 工具 | `plugins/figma/` |
| 预览的路径转发、批注脚本、转发层 Mock | `src/kernel/preview/preview-http.ts`、`src/kernel/preview/previews.ts` |
| 扩展 | `chrome/`：页面快照、提给原型或走查、调值面板 |
| Figma 插件 | 新包 `packages/figma-plugin`；宿主的配对、通道和工具在 `src/loops/uidesign/figma-plugin/` |
| 网页 | `web/src/modules/uidesign/views/UiDesign*.vue`：规范、原型、检查三页 |

表：`uidesign_spec_proposals`（规范的提议，A2 已建）、`uidesign_briefs`、`uidesign_protos`、`uidesign_proto_versions`、`uidesign_comments`、`uidesign_checks`、`uidesign_findings`、`uidesign_pairs`（节点对应关系）。都按空间限定，新表加进 `pull-data.ts`。

工具（分组 `uidesign`：规范、检查与对照、简报；`uidesign-proto`：原型的发起、继续、批注、交版本、转正；说明页共用 `skills/omem/references/uidesign.md`）：

| 工具 | 谁用 |
| --- | --- |
| `uidesign_spec`（读）、`uidesign_spec_propose` | 各档案、主助手、编码 Agent |
| `uidesign_brief` | 设计助理交结果 |
| `uidesign_proto_start`、`uidesign_proto_snapshot`、`uidesign_proto_comments` | 主助手发起；原型档案交版本、读批注 |
| `uidesign_lint` | 编码 Agent、原型档案 |
| `uidesign_probe`、`uidesign_check`、`uidesign_findings` | 走查档案、原型档案、主助手；评审项 `uidesign-checker` 读 `uidesign_findings` |

## 12. 分包

每一包是一个可以单独交办、单独合并的切片。界面（网页、扩展的面板、卡片版式）单列，不和后端混在一包里。

| 包 | 内容 | 依赖 | 完成标准 |
| --- | --- | --- | --- |
| **A1 Figma 读写工具**（已实现，见 9.1、9.2） | `figma_node`、`figma_render`、`figma_tokens`、`figma_components`、`figma_comment`、`figma_dev_resource`；两项写功能；连接共享给成员；插件上下文加 `saveArtifact`；AGENTS.md 的清单 | 无 | 假客户端测试覆盖六个工具；节点树有大小上限；非企业版的变量走样式回退；写入记审计，共享连接发的评论带署名 |
| **A2 设计规范库**（已实现，见 4.1） | `library/_uidesign` 的读写和继承、格式校验（含 `overrides`、自有块）、`uidesign_spec` / `_propose`、接口、空间设置 `uidesign.spec`、示例规范 | 无 | 继承合并、校验报错、提议接受后进 Git；工具按空间限定 |
| **A3 设计助理**（已实现，见 5.1） | 表 `uidesign_briefs`、`uidesign_brief` 工具和三种卡片、档案 `uidesign-assistant`、技能 `uidesign-intake`、规则的建法（没有模板机制，只写文档）；持续跟进的“为成员做”（`knobs.forMember`），为成员做时草稿确认发给成员 | 无（规范不存在时按“没覆盖”走） | 假 Agent 走通三种判断；真实模型跑两个提问（还没跑） |
| **A4 预览对成员和访客开放**（已实现，见 6.4） | `/pv/<id>/` 路径转发（含 WebSocket）、`OMEM_PREVIEW_BASE`、登录和 key 两种鉴权、访问时拉起、HTML 注入的挂钩 | 无 | 成员能开、无权的人 403、key 只在本路径有效；热更新在转发下可用 |
| **A5 源码检查**（已实现） | 样式文件和内联样式的解析、对 token 和 `components.yaml` 的规则、只报改动行、`uidesign_lint`、紧凑文字输出 | A2 的格式（按第 4 节约定可先做） | 每条规则有正反用例；三种样式语法；一万行的改动在几秒内 |
| **B1 页面检查，接进编码流程**（B1a 规则检查器、B1b 页面快照的两个来源、B1c 检查结果的存取、`finish_task`、评审项已实现，见 8.1、8.3、8.5） | `ProbeNode`、扩展的快照任务、宿主无界面快照、规则检查器、表 `uidesign_checks` / `_findings`、`uidesign_probe` / `_check` / `_findings`、档案 `uidesign-checker`；`finish_task` 时自动查、编码和原型角色的说明、评审检查项 | A2、A5 | 每条硬规则有正反用例；两种页面来源的快照结构一致；改了界面文件的任务带着 error 交不了 |
| **B2 仓库里的原型**（已实现，见 6.1） | `uidesign.repoProto` 约定、原型分支和工作区、档案 `uidesign-prototyper` 和技能、表 `uidesign_protos` / `_versions`、`uidesign_proto_*`、按场景截图和检查、版本消息、确认、交付包 | A4；B1 的检查接口（可先桩住） | 假 Agent 在示例仓库出一版并确认；成员在沙箱里跑通；真实模型在一个真实页面上加一个带三个状态的弹窗 |
| **B3 独立页面**（已实现，见 6.2） | 原型工作区、示例模板仓库、`uidesign.playground` | B2 | 真实模型出一个列表页，数据写死，三个状态可切 |
| **C1 批注和快改**（批注和成批修改 C1a、样式补丁和只改样式的交办 C1b 已实现，见 7.1、7.2） | 表 `uidesign_comments`、预览页注入脚本、扩展“提给原型 / 走查”、飞书回复和 Figma 评论进批注、成批修改、样式补丁写回、只改样式的交办和 `uidesign.fix` | A4、B2 | 四个入口落同一张表；补丁写回失败退成批注；越界改动作废 |
| **C2 对照检查**（C2a 比较引擎、C2b 接线已实现，见 8.4） | Figma 节点和确认版本编译成基准树、节点配对、四层比较、表 `uidesign_pairs`；挂了基准的事项交办后自动对照（实际做成：原型转正后对着确认的版本自动对照一次；事项上挂 Figma 稿的自动对照没做） | A1、B1 | 配对和四层各有用例；`overrides` 里的差异不报 |
| **C3 转成正式代码**（已实现，见 6.5） | 由交付包生成任务书、迁移清单、四档完成度记在事项上、原型代码常见问题的检查清单（技能） | B2 | 示例仓库里把一个确认的原型迁成不带演示依赖的分支，线上构建里没有 Mock |
| **C4 转发层 Mock** | 预览转发按场景参数回 Mock 集里的变体；扩展录的请求转成场景 | A4 | 同源请求命中场景；没配场景的请求照常透传 |
| **D1 Figma 插件**（已实现，见 9.3） | `packages/figma-plugin` 包、配对和任务通道、声明式的图层描述（不执行脚本）、读选中、标问题、按原型生成图层、画稿读回做规则检查；构建参数里的 omem 地址 | C2 | 改已有图层前要确认；生成的图层用组件实例和变量；组织内发布走通（还没在真实 Figma 里走过） |
| **U1–U3 界面**（网页四页已实现，见第 15 节） | U1 规范页和助理的简报列表；U2 原型页（版本、场景、批注、确认）和扩展面板；U3 检查页（清单、批量处理）和数据页统计 | 各自的后端 | 按 `omem-design`；1440 和 390 截图无溢出 |

并行安排：

- **第一批**：A1、A2、A3、A4、A5 互不依赖，同时做。
- **第二批**：B1、B2。B3 跟在 B2 后面。
- **第三批**：C1、C2、C3、C4。
- **第四批**：D1。它的用处比前面几批小，前三批稳定以后再做。
- 界面跟着对应的后端走，接口定了就能开始。

会动同一处的地方，合并时留意：`src/agents/tools.ts` 和 `tool-help.ts`（A2、A3、A5、B1、B2 都加工具）、`db.ts` 末尾的迁移（按合并顺序排）、`plugins/figma/server.ts`（A1、C2）、`preview-http.ts`（A4、C1、C4）、`src/loops/coding/roles/coder.md`（B1）。

## 13. 已经定的和还要核实的

本人 2026-12-10 定的：

| 事 | 结论 |
| --- | --- |
| Figma 评论和开发资源以对话者的连接写 | 做。不用逐次批准，记审计；连接的读写都可以共享给成员 |
| 预览的打开方式 | 路径转发为主；开发服务改不了基础路径的仓库用每个预览一个直通端口（`preview.ports`，2026-12-11 实现，原来定的是静态构建） |
| 成员发起只改样式的交办、发起原型 | 开，按人按仓库授权，限目录、只推分支 |
| 没有账号的人批注 | 能看能批注，不能确认版本 |
| 改图层 | 只做自研 Figma 插件，放在 `packages/figma-plugin`，排在最后；不用官方 MCP |
| 原型工作区的模板仓库 | 团队自己建，omem 只带公开组件库的示例 |
| 无界面快照 | 用 `aad`，宿主直接调；没装时只支持扩展来源，并在服务状态里提醒 |
| 预览的隔离 | 预览页不会做什么破坏，和 omem 同一个域名也可以，不用为它另配域名；几个预览共用一个源、同站点能写同名 cookie 这两点接受 |
| 不限制只用组件 | 允许覆盖组件样式和自己画，靠检查保证质量；Figma 和网页原型都要能自由画 |
| 原型的主要方式 | 在业务仓库里改，Mock 在仓库这一层；独立页面写死数据 |
| 检查的时机 | 写代码时、交任务时、评审和走查时都查 |

还要核实的（做到对应的包时先验证，不行就按“退路”做）：

| 事 | 在哪一包 | 退路 |
| --- | --- | --- |
| Figma 插件的沙箱能不能执行下发的脚本 | D1 | 已定（D1）：不执行下发的脚本，用声明式的图层描述（节点树 JSON 加 SVG），见 9.3 |
| Figma 插件的界面在 https 页面里，omem 的地址是不是必须 https；跨域头要放开到什么程度 | D1 | 已按退路做（D1）：插件只连 https 的 omem 地址（本机调试例外）；通道接口只认插件令牌、不认 cookie，只有这几个接口回 `Access-Control-Allow-Origin: *`。真实 Figma 里还没验 |
| 仓库现有的原型运行时能不能给出场景清单和带 Mock 的启动命令 | B2 | 约定里缺的项由仓库的技能说明，Agent 按技能做 |
| “为成员做”的规则里，草稿确认卡是不是发给成员 | A3 | 已核实：原来发给本人，已改成发给成员（5.1）；持续跟进原来不能为成员做，补了 `knobs.forMember` |

## 14. 这一轮不做的

- 像素对比。文字和数据一变就全红，字体不同也红。
- 移动端真机预览。
- 动效和手势的检查，只查静态的各个状态。
- 设计规范的自动生成。规范的条目由人确认，Agent 只起草和提议。
- 写 Figma 变量。

## 15. 网页（已实现，U，2026-12-10）

侧栏“设计”（在“编码”下面，谁都有，内容按看的人能读的空间由服务端筛），列表列顶上四个标签，顺序跟着事情走：规范、简报、原型、检查。地址 `#/uidesign/<分栏>/<对象>`，换当前空间时列表跟着换，打开的那一个回到列表。页面在 `web/src/modules/uidesign/views/UiDesign*.vue`，详情和小块在 `web/src/modules/uidesign/components/UiDesign*.vue`，纯逻辑在 `web/src/modules/uidesign/lib/uidesign.ts`（`test/loops/uidesign/web-uidesign.test.ts`）。

| 页 | 做成了什么 | 用的接口 |
| --- | --- | --- |
| 规范 | 列能看的规范，当前空间用的排第一并默认打开。详情分六栏：Token（颜色按主题列色块，档位一行一组，阴影画出来）、组件（表格，点一行展开整条）、页面模式（卡片，点开是抽屉）、规则（级别和参数、例外、容差，README 折起来）、提议、原文件。每一项写来自哪份规范：页面另读继承链上每份规范的 `own`，在前端判断（`originOf`）。读不了时顶上写文件和字段，默认落在原文件 | `GET /api/uidesign/specs`、`/specs/:name`（继承链上每一份各读一次）、`/specs/:name/proposals`、`…/accept`、`…/reject`、`PUT` / `DELETE …/files/*` |
| 简报 | 当前空间（和它的仓库）的简报：覆盖判断、状态、提问的人、用时；详情是要定的那一点、设计同学的决定、背景、链路、状态、几种做法 | `GET /api/uidesign/briefs?space=`、`/briefs/:id` |
| 原型 | 列表：状态、载体、第几版、完成度、发起人、事项。详情：四档完成度的细条；版本从新到旧，选一版一个场景看截图、页面检查摘要，“打开预览”先拿一次性的票再把 `t` 加到场景地址上，“复制给没有账号的人的链接”新建一把钥匙再把 `k` 加到场景地址上；这一版的检查四行，按这一版的运行能找到的检查记录链到检查页；批注；确认、放弃、转正、确认下一档；确认后显示交付包 | `GET /api/uidesign/protos?space=`、`/protos/:id`、`POST …/confirm`、`…/drop`、`…/promote`、`…/stage`、`GET/POST …/comments`、`POST /api/uidesign/comments/:id`、`POST …/comments/hand-off`、`POST /api/previews/:id/ticket`、`POST /api/previews/:id/keys`、`GET /api/uidesign/checks?run=` |
| 检查 | 列表：种类、对象、结果、错误和提醒数、场景、规范。详情：按规则分组、组内按严重程度和位置排（`VirtualList`），源码问题能复制 `文件:行`，页面问题显示选择器；筛选状态、级别、规则；多选后标成已改、忽略（可勾“记成例外”，要写理由）、重新打开 | `GET /api/uidesign/checks?space=`、`/checks/:id`、`POST /api/uidesign/findings/status` |

设置：空间设置里加一组“界面设计”（`web/src/modules/uidesign/components/UiDesignSpaceSettings.vue`）：设计规范；仓库空间的原型约定（预览命令从这个空间的预览命令里选，名字照服务端的读法 `previewNames`）和预览转发层的 Mock 集；业务空间的原型工作区。清空的项不存（`setUd`），随空间一起保存、由服务端校验。推进工作加卡片“交任务时查界面规范”（`uidesign.lintOnFinish`，`#/settings?card=uidesign-lint`）。

为页面补的字段（只加字段，不改行为）：

| 接口 | 加的字段 |
| --- | --- |
| `GET /api/uidesign/protos`、`/protos/:id` 和几个改原型的接口的返回 | `createdByName`、`designerName`、`itemTitle`（看的人能读那个空间时）、`busy`（处理者的运行在排队或在跑）、`can`（`confirm`、`drop`、`promote`、`stage`、`continue`，规则和按下去时服务端的判断相同）；详情另有完成度记录的 `byName` 和确认版本的交付包 `packageText`（`deliveryPackage` 的原文） |
| `GET /api/uidesign/briefs`、`/briefs/:id` | `designerName`、`itemTitle` |
| `GET /api/uidesign/specs/:name/proposals` | `createdByName` |

和方案不同、或这一轮没做的：

- 简报单独一个标签，没放进原型页的分段：它在原型之前，没有原型的简报也要能找到。
- 提议分栏列出这份规范和它继承的规范上的提议（`spec` 不同的写“改的是上一级 X”），因为改团队规范也改这一份。
- 原型交版本时不存检查记录（只存在版本里），所以原型页的检查主要读版本里的摘要；按运行找得到的检查记录才链到检查页。
- 对照检查、只改样式的交办、样式补丁的入口和数据页的统计在 U2 补上（下面一节）。
- 扩展里的面板、文档站的说明和截图都不在这一轮。

### 15.1 对照、修复、样式补丁的入口，数据页的统计（已实现，U2，2026-12-10）

| 页 | 做成了什么 | 用的接口 |
| --- | --- | --- |
| 检查 · 对照检查 | 标题区写“对照的基准”：原型写成哪一版哪个场景并链过去（看不了那个原型时只写 id），Figma 节点链到 figma.com，页面快照写路径。问题按六块分：基准里有、页面里没找到；页面里多出来的；组件；样式；布局关系；尺寸，后四块里按属性分组（`compareRuleText`），一块的头能整块勾选 | `GET /api/uidesign/checks/:id`（`compare.baseline`） |
| 检查 · 对应关系 | 默认收起，展开时才取 `?pairs=1`：人给的配对（两边的名字和选择器，这次的快照里找不到的划掉），每对能删；“加一对”两边各填 id 或选择器（`pairsWith`：一对一，重复的基准或页面节点换成新的）；“这次用上的 N 对”按人给的、按相同选择器、按组件文字和位置（带把握和分数）列出，最多 300 对。“没找到”的问题上“指给它”：展开、滚到这一块，基准一边填那个节点的选择器。存下后提示在对话里让助手再对照一次 | `GET /api/uidesign/checks/:id?pairs=1`、`PUT /api/uidesign/pairs` |
| 检查 · 交给修复 | 多选后批量栏多“交给修复…”，和“忽略…”一样在下面展开：仓库空间（默认这次检查所在的）、要修的分支（默认检查对象所在交办在这个仓库的工作分支）、补一句。只交有文件位置的问题，其余写明不交。不能交时（服务端说的原因：没有 `uidesign.fix`、没配 `fixPaths`、成员这台机器进不了沙箱、没有关联 Git 目录；或选中的都没有文件位置）按钮不可点，批量栏下面写原因。发起后显示新分支和“看交办” | `GET /api/uidesign/checks/:id`（`fix`）、`POST /api/uidesign/fix` |
| 原型 · 批注 | 样式补丁的那条带“样式补丁”标记，正文下面一块：只改这一个元素或改这一类（几个）、源码位置、每个属性“原值 → 新值”和 token（档位外的写“不在档位里”）；改好的状态写“已写回”；写不回的多一个“写不回”标记，原因写在补丁下面 | `GET /api/uidesign/protos/:id/comments`（`patch`） |
| 原型 · 场景和转正后 | 场景的“页面检查”链到那次检查（`page.check`）；有快照时写“有页面快照”和它会作对照基准。完成度到 `migrated` 后，完成度下面一块“转正后的对照”：按本次交办和对象 `proto:<id>#scene=<场景>@code` 取最新一次对照检查，基准版本与确认版本一致时显示结果、错误和提醒数并链接过去 | `GET /api/uidesign/checks?work=…&target=…&kind=compare&limit=1` |
| 数据页 | 数据 → omem 自己 → 编码与流程 下面一块“界面设计”（`modules/uidesign/components/UiDesignInsights.vue`）：简报、原型、检查三排数，三份以上的简报画三种判断的占比；哪一部分这段时间没有就写一句，什么都没有时写“还没有界面设计的数据”。跟页面的时间段和空间筛选走 | `GET /api/uidesign/stats` |
| 空间设置 | 仓库空间的“界面设计”一组加“只改样式的交办可以改的路径”（`uidesign.fixPaths`） | 随空间保存 |

为页面补的接口（只读）：

| 接口 | 加的 |
| --- | --- |
| `GET /api/uidesign/checks/:id` | `fix`：`space`（检查所在的仓库空间）、`branch`（检查的 `workId` 那次交办在这个仓库的工作分支）、`spaces`（看的人能读的仓库空间，最多 50 个，每个 `ok` 和不能交的 `reason`，判断和 `startFix` 相同）。对照检查另有 `compare`：`baseline`（解析后的基准，原型带标题）、`key`（对应关系存在哪：空间、基准去掉版本、页面路径、根选择器，`PUT /api/uidesign/pairs` 原样用） |
| `GET /api/uidesign/checks/:id?pairs=1` | `compare.kept`（存下的配对，两边在这次的快照里找不找得到）、`compare.used`（按两份快照和现在存下的对应关系重新配一遍：先存下的，再相同选择器，再打分，分别计数，列最多 300 对）、`compare.missing`（每条“没找到”的问题对应的基准节点 id、选择器和名字） |
| `GET /api/uidesign/stats?space=&days=`（或 `from` / `to`，`YYYY-MM-DD`） | 新接口（`src/loops/uidesign/stats.ts`）：简报的份数、三种判断、提问到简报的中位用时、规范覆盖里被推翻的比例；原型按载体的个数、放弃的、到确认平均几版（第一次确认的那一版）、发起到第一次确认的中位用时、到各档的个数；源码检查挡住和放行的次数、页面和对照检查的问题数、这段时间忽略的问题和从检查记成例外的提议。业务空间连同它的仓库算，不给空间时数看的人能读的全部空间；每个空间每类按空间索引读、最多 2000 条，超了标 `capped`；日子按 UTC 切 |

和方案不同、或这一轮没做的：

- 页面上没有“重新检查”：后端没有重跑一次对照的接口（对照要采页面，由助手的 `uidesign_check` 做），存下对应关系后提示人在对话里让助手再对照。
- “这次用上的配对”是看的时候按两份快照和现在存下的对应关系重配的，检查当时用的配对没有存；改过对应关系后两者会不同，页面上写明了。
- 交给修复不放在原型页：原型自己的修改走“按批注改”。
- 数据页的统计只数，不画走势；“被推翻的比例”只算规范覆盖的简报（只有它能被推翻）。
