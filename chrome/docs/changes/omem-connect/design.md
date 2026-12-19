# 连接 omem 与把页面上选中的内容发给 omem

日期：2026-11-10。接着 [不用 CDP 的默认模式与「选择」](../no-cdp-and-pick/design.md)：扩展能存多条 omem 连接并切换，侧边栏「选择」页里记下的内容可以「问 omem」或「存为材料」，带上页面和元素的上下文。

## 1. 连接

三种，都存在 `chrome.storage.local` 的 `omem.connections`，当前用哪条在 `omem.connection.active`（`src/shared/connections.ts`）：

| 方式 | 地址 | 凭据 |
| --- | --- | --- |
| 本机 | 默认 `http://127.0.0.1:4317`，可改端口 | 登录换来的 `om_` 令牌 |
| 远程地址 | 任意 omem 网页地址（局域网、服务器） | 同上 |
| 配对的设备 | 经一条本机或远程连接的 `/api/peers/<设备>/…` 转发 | 用那条连接的令牌，不单独登录 |

### 能不能直接用浏览器里已登录的 cookie

读可以，写不行：扩展对已授权的主机发请求时浏览器会带上 cookie，`GET /api/me` 能认出是谁；但 omem 对带 cookie 的写请求要求 Origin 和自己同源（防 CSRF，`src/auth/http.ts` 的 `resolveAuth`），扩展的 Origin 是 `chrome-extension://…`，提问和存材料都会被拒绝。为扩展放开这条检查，等于让任何拿到主机权限的扩展都能借用户的登录态写 omem，不放开。

所以用 omem 已有的命令行登录（`omem login`，docs/v2/app/remote-clients.md §4.2）换一个只给扩展用的 `om_` 令牌：

1. 扩展 `POST /api/auth/cli/start`（客户端名「omem 浏览器扩展（Chrome）」），打开返回的确认页。
2. 浏览器里已经登录了这个 omem：确认页直接显示「允许它使用 omem？」，点「允许」就行；cookie 只用来在扩展里提示「浏览器里已登录为 X」。没登录：先照常登录（飞书等），再允许。本机的 omem（没开多人登录）把本机网页当本人，同样一键允许。
3. 扩展每 2 秒 `POST /api/auth/cli/poll`，拿到令牌和用户存进这条连接。令牌在 账号 → 命令行与 MCP 里可以逐个撤销。

令牌只存在扩展自己的 storage 里；401 时连接显示「登录已失效」，点「登录」重来一遍。

### 状态与空间

切换连接或登录后读 `/api/me` 和 `/api/spaces`，侧栏顶部显示连上的是谁、发到哪个空间（只列可写的，默认个人空间；按连接记住上次选的）。没有令牌的直连一律显示「还没有登录」：本机的 omem 会把扩展不带 Origin 的读请求当成本机网页放行，读得到不代表写得进去。

配对的设备没有可以直接打开的网页地址（转发路径下的页面请求会落到中转的 omem 上），所以「在 omem 中查看」只对本机和远程连接显示；问答的回答在侧栏里显示。

## 2. 发什么

「选择」时按「记下」，在页面里多取一份上下文（`src/inject/dom-context.ts`、`src/shared/element-context.ts`），元素可能很大，每一项都有上限：

| 项 | 怎么取 | 上限 |
| --- | --- | --- |
| 位置 | CSS 路径：id、`data-testid`、稳定的类名（去掉 `css-1x2y3z` 这类构建生成的）、同类序号；自己有 id 也往上带几层，看得出在哪一块 | 7 层，更深的写 `… >` |
| 属性 | id、class、`data-*`、`aria-*`、role、href、src、alt、title、placeholder 等；去掉事件处理器和 style；密码框不记值，名字像 token / secret 的不记 | 30 个，值 160 字，data: URI 只留类型 |
| 文字 | innerText，空白合并 | 600 字，超出留头尾并写明总字数 |
| HTML | 精简的 outerHTML：展开 3 层、每层 6 个子节点、文本 80 字，去掉 script / style，svg 只留开头标签 | 3000 字 |
| 子元素 | 直接子元素数、后代数、按「标签.类名」计数（`li.item ×24`） | 列 8 种，后代数到 5000 |
| 所在区块 | 元素前面最近的 h1–h4 | 80 字 |
| 页面 | 地址、标题、描述、语言、视口和 DPR、滚动位置、当时选中的文字 | 描述 200 字、选中 400 字 |

发送时（`src/shared/pick-clip.ts`）：输入框的正文在前（引用写成 `[#3 标题]`），后面「引用的记录」逐条列页面、说明、截图占位 `{{image:r3}}`、主元素和次元素的上述上下文、样式、间距。截图超过 6 MB 时转 WebP，仍然太大就缩小（`src/sidepanel/image-data.ts`）。

## 3. omem 这边：`POST /api/clips`

`src/sources/clips.ts`，权限是目标空间的 `source.write`：

- 每张截图校验是 PNG / JPEG / WebP、不超过 15 MB，存进 `files/`，建成图片材料（`kind: image`、`meta.original`、`meta.pageUrl`）。Agent 用 read_source 读到的是图片路径，能用自己的图片工具看；之后也能 describe_source 补描述、被检索和引用。
- 正文里的 `{{image:key}}` 换成 `![标题](omem-file:<文件>)` 和「截图材料 src:<id>」；网页照常把它显示成图片。
- `mode: "source"`：存成一篇笔记材料（`uri: clip/<id>`），和截图一起排进整理。
- `mode: "ask"` 走问答入口，取得对话编号后打开侧边栏对话。
- `mode: "ask"` 带 `conversationId` 和 `turn: false`：只记进那个对话（必须是发的人自己的），不起一轮，回答 `mode: "note"`。扩展只在演示中这样发（`src/shared/demo.ts` 的 `clipForDemo`，发到演示的对话、截图存进演示所在的空间），演示结束时 omem 把它和录制、本人的飞书消息一起交给助手（仓库 `docs/v2/adapters/remote.md`「演示」）。

## 4. 在侧边栏读对话和追问

「选择」和「诊断」提问后直接打开 `src/sidepanel/conversation/ConversationSheet.vue`。演示和录制交给助手整理也会打开。关掉后点连接行的对话按钮，回到这个账号最近的对话。

- 从 `GET /api/conversations/:id` 读消息。只折叠问题附带的长材料。助手回答按 Markdown 排版，经 DOMPurify 清理，只保留文字格式和 HTTP(S) 链接。
- 等待回答时每两秒刷新，上一轮回答和过程消息不算本轮完成。必要时查运行状态。读取失败自动重试两次，也可点「刷新」。关掉或切账号时取消读取。
- 追问只向 `POST /api/ask` 传原对话编号和新文字。重新从「选择」「诊断」带新材料提问会开新对话。演示中的剪藏按原约定记进演示。
- `chrome.storage.session` 按连接编号和用户编号记最近的对话编号。内容和追问草稿只放在侧栏内存。配对设备也能读和追问，网页链接只在本机和远程连接上显示。

### 仍未支持

- 配对设备的网页链接、跨 iframe 的元素、页面框架（React / Vue）的组件名。

## 5. 验证

- 演示（`src/shared/demo.ts`）：状态规范化、整理方式、在页面上选中的内容和录制改发到演示的规则有单元测试 `demo.test.ts`；接口一侧（`turn: false`、`demoId`、结束时收飞书消息）在仓库 `test/demos.test.ts`。侧边栏的横幅和「记进演示」还没有 e2e：`omem-send.e2e.test.ts` 起的真实 omem 能开始演示，补一条“开始演示 → 选中元素 → 记进演示 → 对话里多一条选中的内容”即可，风险在演示状态的轮询（15 秒）和别处结束演示时侧边栏的切换，目前靠单元测试和手动检查。
