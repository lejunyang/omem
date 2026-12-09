# 界面设计

空间的设计规范（token、组件对照、页面模式、规则和例外）放在数据目录的 `library/_uidesign/<规范名>/`，空间设置 `uidesign.spec` 指定用哪份。下面的工具都按这份规范工作；空间没有规范时它们会直接说明。

## 源码检查：`uidesign_lint`

写代码时按规范查样式，不起浏览器，几秒出结果。只在带工作区的运行里能用（交办编码、评审、原型），只读工作区里的文件，不改代码。

| 参数 | 作用 |
| --- | --- |
| `paths` | 只查这些文件或目录（工作区里的相对路径）；不给时查全部改动的文件 |
| `base` | 和哪个提交或分支比；不给时用这次交办的基线 |
| `all` | `true` 时 `paths` 里的文件整份查，不只改动的行 |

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
