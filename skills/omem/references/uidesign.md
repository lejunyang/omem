# 界面设计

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
