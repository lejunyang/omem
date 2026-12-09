# 界面设计协作（uidesign）

## Figma（figma、figma-write）

内置的 Figma 平台包给的工具，以调用者的 Figma 连接调接口（成员用自己的连接），宿主带上令牌，你拿不到令牌。连了 Figma 才有这些工具。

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

没打开对应功能时 Figma 回 403：工具会给这个人发授权链接，你把链接转给他，授权后会接着做。
