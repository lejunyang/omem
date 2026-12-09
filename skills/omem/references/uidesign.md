# 界面设计

空间的设计规范（token、组件对照、页面模式、规则和例外）放在数据目录的 `library/_uidesign/<规范名>/`，空间设置 `uidesign.spec` 指定用哪份。下面的工具都按这份规范工作；空间没有规范时它们会直接说明。

## 源码检查：`uidesign_lint`

写代码时按规范查样式，不起浏览器，几秒出结果。只在带工作区的运行里能用（交办编码、评审、原型），只读工作区里的文件，不改代码。

| 参数 | 作用 |
| --- | --- |
| `paths` | 只查这些文件或目录（工作区里的相对路径）；不给时查全部改动的文件 |
| `base` | 和哪个提交或分支比；不给时用这次交办的基线 |
| `all` | `true` 时 `paths` 里的文件整份查，不只改动的行 |
| `save` | `true` 时把结果存成一次检查（`uidesign_findings` 能读、改状态）；同一次交办再存时，忽略过的问题仍是忽略 |

默认只报改动的行，老代码里已有的问题不算这次的；没被 Git 跟踪的新文件整份查。

查的内容：

- **读哪些文件**：CSS、Less、SCSS，Vue 单文件的 `<style>`、模板里的 `style="…"` 和 `:style`，JSX / TSX 的 `style={{…}}`、`sx={{…}}`，名字里带 style 或 css 的样式对象，`css\`…\`` 和 `styled.x\`…\``。只看字面量：`var(--x)`、`$x`、`@x`、插值和变量引用都不算。
- **`token-color`**：颜色（hex、rgb、hsl、命名色）不在 token 里。差一点的给出该用的 token，差得远的给最近的，由你确认用哪个。
- **`spacing-scale`**：margin、padding、gap、top / left 一类的 px 值不在间距档位里（0、百分比、`auto`、`calc()` 不查）。
- **`font-scale`**：字号、字重、行高不在档位里。
- **`component-override`**：选择器里有组件库的类名前缀，改的属性和值又不在那个组件的 `overrides` 里。规范列出的覆盖不报。
- **`raw-control`**：手写了组件的 `insteadOf` 列的东西。现在认得出的写法：原生 `button`、`input`、`select`、`textarea`（含 checkbox、radio），带点击处理的 `div`、`span`。别的写法不查，结果末尾会列出来。

结果按文件分组，一行一条：行号、级别（错 / 提醒）、规则、实际写的值 → 建议的改法。同一条规则在一个文件里超过 5 处时折成“另有 N 处”。

做法：

1. 改了界面文件，交之前调一次。
2. 按建议改：颜色换成 token 变量，间距和字号换成档位里的值，该用组件的地方换成组件。
3. 确实要保留的（时间轴刻度这类），在说明里写清理由，交给人在规范里记成例外或允许的覆盖。不要为了过检查把值改成变量又不对应 token。

**交付时宿主也查**：按修改项推进的交办里，`finish_task` 时这一项改了界面文件（按上面“读哪些文件”的扩展名，含 `.ts` / `.js`）、仓库所在空间又有规范，宿主查这一项提交里改的行，结果存成一次检查：

| 结果 | 这一项 |
| --- | --- |
| 有错误级的问题 | 不算完成，`finish_task` 返回问题清单；改好、提交后再交 |
| 只有提醒 | 照常完成，提醒附在这一项上 |
| 连续三次有错误 | 第四次放行，这一项标“界面规范检查未过”，交给评审 |
| 规范读不了 | 不挡，这一项上写明没查 |

本人在设置里关掉 `uidesign.lintOnFinish` 时不查；空间没有规范时不查，也不多花时间。

## 检查记录和问题清单：`uidesign_check`、`uidesign_findings`

每次检查（交付时的源码检查、`uidesign_lint(save: true)`、页面检查）都存一条记录，问题逐条带状态：`open`（待处理）、`fixed`（改好了）、`ignored`（不用改）。同一个对象再查时，忽略过的问题仍是忽略（按问题 id，行号挪了按规则、文件和值认），不用重复处理。

- `uidesign_check(probe)`：对一个页面快照跑页面检查，存成一次检查，返回问题清单和检查 id。`probe` 是页面快照的句柄。`target`、`baseline` 是对照检查用的（对着 Figma 节点或确认过的原型版本），还没有做，给了只跑页面检查。
- `uidesign_findings`：
  - 不带参数：这次交办的检查（不在交办里时是当前空间的），每条写种类、对象、哪一项（`T<n>`）、结果和数目；`space` 看别的空间。
  - `check`：那次检查的问题，每条前面方括号里是问题 id；`status` 只看某种状态（默认 `open`）。
  - `update`：批量改状态，`[{id, status, note?, exception?}]`。`ignored` 加 `exception: true` 时同时向规范提议一条例外（规则、文件或页面和选择器、理由取 `note`，必填），等有“改设计规范”权限的人接受，规范不会直接改。只要能看那个空间就能改状态；评审运行里只能读。

## 设计规范

每个空间可以有一份界面设计规范，放在知识库的 `library/_uidesign/<规范名>/`，随知识库的 Git 留版本。空间设置 `uidesign.spec` 指定用哪份；仓库空间没设时用它所属业务空间的那份。

| 文件 | 内容 |
| --- | --- |
| `tokens.json` | 颜色（可按主题）、间距档、圆角、字号字重行高、阴影 |
| `components.yaml` | 组件对照（Figma、代码、变体、什么时候用、`insteadOf`）、允许的样式覆盖 `overrides`、项目自有的块（`kind: custom`） |
| `patterns/<id>.md` | 页面模式：frontmatter 写 `title`、`when`、`components`、`states`、`key`，正文写做法和软规则 |
| `rules.yaml` | `extends`（继承另一份）、`rules`（开关和参数）、`exceptions`（例外）、`tolerance`（对照容差） |
| `README.md` | 范围、主题、和上一级的差别、软规则 |

**读**：先 `uidesign_spec`（默认 summary：token 档位、组件和自有块的名字、页面模式和状态、开着的规则），再按需读一部分：`part=tokens`、`part=components`（`name` 按组件名或 Figma 名筛）、`part=pattern:<id>`、`part=rules`、`part=readme`。读到的是合并过继承的结果。空间没有规范时工具会直说，这时按“规范没覆盖”处理，不要自己编规范。

**改**：不能直接改，只能用 `uidesign_spec_propose` 提议，一次一项：

| `change.kind` | 改什么 | 要带的 |
| --- | --- | --- |
| `component` | 加或替换一条组件对照（同名替换） | `value`：整条组件 |
| `custom-block` | 加或替换项目自有的块 | `value`：名字、`code.path`、`key`（关键尺寸）、`sample` |
| `override` | 给某组件加一条允许的覆盖 | `component`、`value: {where, props, reason}` |
| `exception` | 加一条例外 | `value: {rule, page?, selector?, file?, reason, by?, at?}` |
| `pattern` | 加或替换一个页面模式 | `value: {id, title, when?, components?, states?, key?, body}` |
| `rule` | 改一条规则的开关或参数 | `value: {id, level, allow?, min?}` |
| `token` | 改一个 token | `path`：`color.<名>`、`shadow.<名>`、`font.lineHeight.<名>` 改一项，`space`、`radius`、`font.size`、`font.weight`、`modes` 整组替换；`value` 为 null 时删掉 |

- 每条都写 `reason`，`evidence` 放材料引用（`src:<材料id>#L起-L止`、`mem:<id>`、设计稿或消息链接）。
- 默认改空间直接用的那份；要改它继承的上一级，传 `spec`（必须在继承链上）。
- 提议当时就会校验，改完读不了的（字段写错、组件重名）直接报错，带文件和字段。
- 有“改设计规范”权限的人接受后才写进文件并提交。接受前那一项被别人改过时，这条提议作废，要按新内容重新提。
- 同类决定第二次出现、检查里反复忽略同一个问题、反复出现同样的自绘块时，提议记进规范。

## 设计助理交简报：`uidesign_brief`

只给设计助理的档案（`uidesign-assistant`）用。它在群里把一个界面问题问清楚、对照规范以后交一次，宿主记下简报，并给设计同学一张卡片。

- **设计同学是谁**：这次运行为谁做的那个人。持续跟进的规则设了“为成员做”时是那位成员（他同意后），没设时是本人。卡片私聊发给他，网页上也能答。
- **三种判断**：

| `covered` | 什么时候 | 必填 | 设计同学看到 | 你接着做 |
| --- | --- | --- | --- | --- |
| `yes` | 规范覆盖，没有要选的 | `answer`（照规范的做法） | 一条知会，带“不对，我来看” | 可以按 `answer` 在群里答 |
| `choice` | 规范覆盖，但有两三种合理做法 | `decide`、`options`（2–4 个，推荐的放第一个） | 带选项的卡片，选项可带说明、原型链接、示意图 | 等他选，结果回到会话后再回群里 |
| `no` | 规范没覆盖，或涉及新组件、新视觉 | `decide` | 简报：背景、链路、状态、提问人、要定的那一点 | 只告诉提问人已经交给设计同学，等他回复 |

- **其余参数**：`title`、`askedBy`（提问的人）、`background`、`flow`、`states`；`pattern` 写规范里对应的页面模式；`chat`、`item_id` 在持续跟进里不用填（用这一次的群和事项）。链接只能是看的人打得开的 http(s) 地址。
- **回答怎么回来**：设计同学选了、回复了或点了“不对，我来看”，宿主把结果作为一条新消息送回这次跟进的会话，开头是 `[设计同学]`。点了“不对，我来看”时，规范的答复先不要发。
- **改了再交**：同一件事用同样的 `title` 再交一次，旧的那张卡片会收回，旧简报记成“已替换”。
- **不该自己答的**：涉及新组件、新视觉、改规范的，交 `no`；拿不准规范是否覆盖时也按 `no`。还没有 `uidesign_spec`（规范库）或空间没有规范时，一律按没覆盖处理。

## 仓库里的原型

在业务仓库的真实页面上做可点的原型：宿主从主干开分支 `proto/<原型 id>`，租工作区，用仓库的预览命令带 Mock 起开发服务，交给原型处理者（档案 `uidesign-prototyper`）改。仓库空间要先在设置里写好原型约定 `uidesign.repoProto`：

| 项 | 含义 |
| --- | --- |
| `command` | “预览命令”里带 Mock 起开发服务的那一条的名字（必填） |
| `paths` | 原型可以改的目录（glob 或目录名，必填） |
| `sceneParam` | 地址里选场景的写法，含 `{scene}`，如 `__mock=preset:{scene}`；以 `/` 开头时放在页面路径前面 |
| `scenes` | 场景清单或场景文件在哪 |
| `quickCheck` | 每版都跑的快速检查命令 |
| `skill` | 仓库自己的原型做法（技能名） |
| `promote` | 转成正式代码时用的 `skill`（技能名）和 `check`（检查命令，如“线上产物里没有 Mock”） |

和现有代码没关系的页面做成**独立页面**（`carrier: "page"`）：业务空间（或它的仓库）的设置 `uidesign.playground` 指向团队的原型工作区仓库空间，原型是那里 `protos/<原型 id>/` 下的一个页面，数据写死在页面里，状态用地址参数切（默认 `state`）。不需要 `repoProto`；改动范围固定是这个目录，预览命令取工作区的（`command` 不写取第一条）。

| `uidesign.playground` 的项 | 含义 |
| --- | --- |
| `space` | 原型工作区的仓库空间（只写这一项时可以直接写空间 id） |
| `command` | 工作区的预览命令名，默认第一条 |
| `stateParam` | 切状态的地址参数名，默认 `state` |
| `quickCheck` | 每版都跑的快速检查命令 |

### 发起和接着改（主助手）

- `uidesign_proto_start(repo_space, title, brief?, item_id?, from_branch?, carrier?)`：`brief` 写要做的内容，或设计助理交的简报 id（`udb…`），背景、状态和设计同学的决定从简报取，简报里的设计同学也能确认版本。约定缺项时会列出缺什么。成员要有“发起原型”的权限（按仓库），且运行要能进沙箱。`carrier: "page"` 时 `repo_space` 写设了 `uidesign.playground` 的空间。
- `uidesign_proto_continue(proto, request)`：后面的修改要求交给同一个处理者的同一个会话，工作区和开发服务不关。处理者还在做上一个要求时会被拒。
- `uidesign_proto_status(proto, key_link?)`：状态、每一版的说明、场景链接、检查摘要和截图，能看空间的人都能读。`key_link=true`（只有发起人）另给一个没有账号的人也能开的钥匙链接。
- `uidesign_proto_comments(proto, version?)`：读批注。批注功能还没做，现在会直说。

每交一版，宿主在发起的会话里发一条消息（场景链接、检查摘要、截图），并给发起人（和简报里的设计同学）各一张“确认这一版”的卡片。确认后它就是开发和走查的基准，交付包挂在事项上（没有事项时存成运行产物）；之后再交版本要重新确认。

### 交版本（处理者）

- `uidesign_proto_snapshot(note, scenes)`：`scenes` 每项是 `name`（放进地址的场景值）、`title`（给人看的名字）、`path`（页面在应用里的路径，不含预览的基础路径）。宿主依次做：
  1. 核对相对基线改过的文件都在 `paths` 里，有越界的整版不收，列出文件；
  2. 提交（你不用提交）；
  3. 跑 `quickCheck`；
  4. 按场景拼地址，向开发服务逐个请求，打不开的记下状态码；
  5. 源码检查（同 `uidesign_lint`）；
  6. 这台机器有页面快照时截图、做页面检查。
- 检查没过的版本照样存下，标“有没过的检查”，结果原样回给你，改不改你定（技能里约定自己最多改三轮）。
- `uidesign_proto_handoff(done, not_done?, apis?, deviations?, note?)`：确认前交一次交付说明。`apis` 写原型假设的接口（`method`、`path`、`request`、`response` 的样子），`deviations` 写和原始需求不一致的决定和原因。之后又改了再交。

### 转成正式代码

- `uidesign_proto_promote(proto, branch?, note?)`：对一个最新一版已确认的仓库原型发起一次普通的编码交办（完整的检查和评审）。要有交办编码的权限（同 `delegate_code`），只在本人或发起人明确要转正式代码时用。任务书由宿主拼：交付包、确认的版本和场景、做法的硬要求（从最新主干新开分支、拆掉演示依赖、接真实接口和权限、没确认的接口保留标明的 Mock 并列为“未接入”、视觉以确认的版本为准、Mock 不进线上产物）、仓库 `promote` 里的技能，以及转正检查表（技能 `uidesign-promote`）。`promote.check` 并进这次交办的检查命令。独立页面的原型不能用它转正，用 `delegate_code` 并附上交付包。
- 完成度分四档，记在原型上，有事项时也记进事项时间线：原型确认 → 前端迁移完成 → 真实接口接入完成 → 上线检查通过。只能一档一档往前走。前两档由宿主记（确认版本时、转正交办评审通过时）；后两档由人在网页或接口上确认并写一句说明，`promote.check` 通过的结果只作“上线检查通过”的依据。你不能宣布任何一档，`uidesign_proto_status` 能看到现状。

## Figma（figma、figma-write）

内置的 Figma 平台包给的工具，以调用者的 Figma 连接调接口（成员用自己的连接），宿主带上令牌，你拿不到令牌。连了 Figma 才有这些工具。成员没连、但有人把 Figma 连接共享给他时，用共享的那条：工具的回复会写“用某某共享的连接”，发的评论末尾自动注明是谁让发的，你不用自己再写。

写法：`file` 写文件 key 或文件链接（`figma.com/design/<key>/…`，分支链接也认）；`nodes` 写节点 id `1:2`，或带 `node-id=1-2` 的链接，可以几个。`file` 本身是带 `node-id` 的链接时可以不写 `nodes`。

### 读（figma）

- `figma_node`：读一个或几个节点（最多 10 个），返回一行说明加 JSON。`probes` 里每项是一棵节点树（和网页检查同一种 `ProbeNode`）：
  - `box`：相对父节点内容区（去掉内边距）的 x、y、宽、高。
  - `style`：自动布局是 `dir`（row / column）、`gap`、`pad`（上右下左）、`align`、`justify`；填充是 `bg`，文字的填充是 `color`；`fontSize`、`fontWeight`、`lineHeight`；`radius`、`border`、`shadow`、`opacity`。
  - `comp`：组件实例的组件名和变体值；`vars`：绑定了变量的属性写变量名（读不到名字时是变量 id，说明行会讲）；`name` 是图层名。
  - `depth` 默认 4、最多 8；结果超过 `max_chars`（默认 4 万字符）时从最深一层往上截，被截掉的节点写 `more`（下面还有几个）。要更深就对子节点单独读。
- `figma_render`：把节点渲染成图（png、jpg、svg，`scale` 0.5–4），一次最多 6 个。在运行里存成这次运行的产物，返回能打开的地址、产物 id 和本机路径（能读图就直接看）；没有运行时存成调用者的文件。
- `figma_tokens`：变量整理成设计规范 `tokens.json` 的结构：颜色按模式，间距、圆角、字号、字重取档位去重排序，别名解到最终值，`collections` 只要某几个集合。变量接口只对企业版开放，回 403 时改读发布的样式（颜色、文字、阴影），说明行写“只读了样式”，这时 `space`、`radius` 是空的。数值变量看用途（Figma 里设的 scopes），没设用途时看名字，两样都看不出的不收，说明行会写几个。
- `figma_components`：文件（`file`）或团队库（`team`，地址里 `/team/<id>`）发布的组件。组件集带变体属性和取值，每项给 `figma.key` 和名字，照着写 `components.yaml` 的 `figma` 一栏。`query` 按名字筛。

### 写（figma-write）

Figma 的接口只能写评论和开发资源，改不了图层。两个工具都以调用者的连接直接写，不经本人批准，每次记审计和运行事件。只在本人或提问的人要你发的时候用，不要自己决定去评论别人的稿子。

- `figma_comment`：给 `node` 就钉在那个节点上；给 `reply_to`（评论 id，只能回复顶层评论）就是回复；都不给是对整个文件的评论。在 Figma 里显示的是连接主人的名字。
- `figma_dev_resource`：把一个链接（原型预览、代码分支、需求文档）挂到节点上，`name` 是 Figma 里显示的名字，开发模式里选中节点能看到。

要在账号页给 Figma 打开“写评论”“写开发资源”。没打开时工具报错并给这个人发授权链接，你把链接转给他。变量不能写。

没打开对应功能时 Figma 回 403：工具会给这个人发授权链接，你把链接转给他，授权后会接着做。
