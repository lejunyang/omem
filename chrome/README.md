# omem 助手（Chrome 扩展）

omem 仓库里的浏览器扩展（workspace 包 `omem-chrome`）。三处界面：点工具栏图标弹出的 popup（这一页的状态和几个开关）、DevTools 里的「omem」面板（网络、Mock、登录态、设备模拟、资源搜索），以及一个 omem 的侧边栏：在页面上选元素、截图做 UI 走查的「选择」，把一件事做给 omem 的助手看的「录制」和「演示」，交给助手的「诊断」，看着助手在这台浏览器里做事、批准写请求的「操作」，观察页面上一块内容的「观察」，切场景、和助手说要什么数据的「Mock」。

## 安装

```bash
pnpm install --filter omem-chrome
pnpm --filter omem-chrome run build
```

在 `chrome://extensions` 打开开发者模式，「加载已解压的扩展程序」选 `chrome/dist`。改了代码重新 build 后点扩展卡片上的刷新。

## 助手操作这台浏览器

在管理页连接 omem，再把允许使用的主机加进“允许助手使用的站点”，功能就会开启。名单为空时不登记、不轮询。站点还需有 Chrome 授予的访问权限；CDP 增强保持关闭。

- **读取**：助手可读页面、提取内容，或借同源页面的登录发请求。没有该站点的标签页时后台临时打开，用完关闭。
- **回放**：技能附了固定浏览器步骤后可直接回放，每步核对成功标志。页面对不上或要求登录就交回现场，助手处理后从指定步骤继续。
- **写入**：正常写请求先问 omem。默认本人在场放行，不在场要批准；已有放行规则可免问，拒绝规则和“在场也要问”仍生效。在场要同时满足一分钟内有活动、任务页在聚焦窗口前台、该窗口侧边栏开着。
- **看着、停下**：侧边栏「操作」页列出在不在场（三条依据各自打勾）、助手正在做的任务和每一步、等你批准的写请求（批准、拒绝、批准以后不再问，和飞书卡片是同一个提问，别处先答了这里跟着消失）、等你登录的页面（「我处理好了，继续」）和最近 50 条记录；随时暂停、继续、停下。被操作的标签页顶上有一个胶囊写第几步，也能暂停、停下；popup 和侧边栏别的页上有提醒。清空名单或切换连接也会停止当前任务。
- **管理页**：「允许助手使用的站点」写着现在是关着、已登记还是连不上 omem，每个站点最近用过几次；这台浏览器在 omem 里的名字可以改。
- **边界**：任务运行及结束后的 2.5 秒内，该页请求视为助手引起。登录接管时暂停拦截。开启 CDP 后助手任务会被明确拒绝。回放中后台重启会停止并交回中断位置；内容脚本无法操作的文件选择等会说明需要 CDP 增强。
- **请求限制**：任务中的同步 XHR、上传事件、XML 文档及显式请求凭据等无法可靠接管的请求会在发送前拒绝，详情见实现说明。

新增 `idle` 权限用于判断本人是否在场。消息接线、任务恢复和写请求限制见 [实现说明](docs/changes/bridge/design.md)。

## 默认不连调试接口（CDP）

扩展一调用 `chrome.debugger`，Chrome 就会在所有窗口顶部显示「已开始调试此浏览器」。这条提示扩展自己去不掉，唯一的办法是启动 Chrome 时加 `--silent-debugger-extension-api`。所以默认**不连接调试接口**，需要时在 popup 或 DevTools 面板左下角打开「CDP 增强」。关掉时立刻断开。

| 功能 | 不开 CDP（默认） | 开 CDP |
| --- | --- | --- |
| 请求列表、详情、HAR、响应体 | 可用 | 可用 |
| 调用栈 | 只有 fetch / XHR 的（页面钩子记录） | 所有请求 |
| Mock | 页面钩子改 fetch / XHR 的结果；补丁、脚本、流程和采样需要授权站点 | 所有请求类型（Fetch 域执行同一份集） |
| 禁用缓存、网络限速 | 不可用（用 DevTools 自带 Network 面板的同名开关） | 可用 |
| 原页面设备模拟 | 不可用 | 可用 |
| 居中模拟器 | 可用；授权站点后内页拿到模拟的 UA、屏幕和触摸 | 可用 |
| 资源搜索 | DevTools 能读到的资源 | 全部脚本和样式表 |
| 「选择」的整页截图 | 逐屏滚动拼接 | 一次截完 |

不开 CDP 时 Mock 靠页面钩子：给站点授权后（侧边栏 Mock 页或网络页里「授权这个站点」），钩子在页面最开始注入，不打开 DevTools 也生效；没授权的站点用不了 Mock 集（页面钩子没有和后台说话的桥）。设计和取舍见 [docs/changes/no-cdp-and-pick/design.md](docs/changes/no-cdp-and-pick/design.md)。

## popup

点工具栏上的扩展图标弹出，宽 360，只有状态和开关，不放编辑表单（设计在 [docs/changes/surfaces/design.md](docs/changes/surfaces/design.md) 第 2 节）：

- **头部**：连没连上 omem（和侧边栏同一份连接，`src/sidepanel/use-omem.ts`）；没连上时「连接」打开侧边栏去连。
- **这一页**：标题和地址；有报错时一个红色角标（点了打开侧边栏的「诊断」），「这一页」查过时写“omem 里有 N 项”（只读后台的缓存，不替侧边栏去查）。
- **选择和录制**：选元素、框区域、可视区、整页四个按钮；「开始录制」打开侧边栏的录制页，录制中显示计时和「停止」。
- **四个开关**：Mock（这个标签页的总开关和场景下拉，只切换不新建；这一页没有 Mock 集时给“去侧边栏”）、登录态（这个站点的档案里切换或停用，切换后提示已打开的页面要刷新）、设备模拟（在原页面模拟要开 CDP 增强，不开时给居中模拟器）、CDP 增强。
- **底部**：「打开侧边栏」和它的快捷键。

代码在 `src/popup/`；e2e `e2e/popup.e2e.test.ts`。

## DevTools 面板

DevTools 里的「omem」面板，左边一列导航，底部是 CDP 增强开关（管理页做好以后这里也有入口）：

| 页 | 有什么 |
| --- | --- |
| 网络 | 请求表和详情；工具条留记录中、清空、筛选、筛选方案、类型、状态码、保留日志，读取响应、禁用缓存、限速、HAR、筛选语法收在「更多」里 |
| Mock | Mock 集的编辑：接口 → 变体 → 变体编辑三列（固定返回、透传后改带差异预览、脚本），维度、开关和流程，场景，历史；草稿保存成新版本。网络页右键一条请求“加到 Mock 集” |
| 登录态 | 左边按站点列档案，右边改名字、用在哪些站点、接管 cookie 和存储、应用时只覆盖还是先清空；“存了什么”只显示键名和值的长度 |
| 设备模拟 | 设备列表和尺寸、触摸、UA、CDP 高级参数；打开居中模拟器，或开着 CDP 增强时在原页面启用 |
| 资源搜索 | 搜这个标签页的脚本、样式和 Source Map 里的原始源码 |

代码在 `src/panel/`（`App.vue` 组合各页，导航 `components/PanelNav.vue`）；e2e 的网络页用 `e2e/panel-network-harness.html` 模拟 DevTools API，其余几页用 `e2e/panel-page.ts` 在真实扩展里打开 `panel.html`。

## 接口 Mock

一个接口可以准备好几种返回（有数据、空列表、500、慢 3 秒、断网），叫变体；维度是一根互斥的轴（账号类型：商家 / 代理商），开关是可以叠加的注入，流程让某个接口返回以后别的接口换变体，场景把这些选择存成一组。集存在 omem 的空间里（也可以先只存在这台浏览器），执行在页面钩子或 CDP 的 Fetch 域。

| 地方 | 做什么 |
| --- | --- |
| 侧边栏「Mock」页 | 这个标签页的总开关、用哪个集、复制复现链接；场景、维度、开关、流程、临时覆盖；命中记录；“把这一页现在的接口存成一个场景”；底部和助手说要什么数据，助手交回的改动先在这个标签页试，再存下来；「新对话」让下一句另起一段；场景或维度取值要用某份登录态时提示并给「切过去」 |
| DevTools「Mock」页 | 接口和变体的编辑（三列）、维度表（每个取值可选登录态档案）、开关、流程（状态可起名字）、场景、历史和回退；草稿保存成新版本，别人先存了时“重新套一次” |
| popup | 总开关和场景下拉 |
| 管理页「Mock 集」 | 能读到的全部集；本地集存到 omem；导入、导出 JSON；删除 |

运行状态（选了哪个集和场景、流程走到哪、临时覆盖）属于标签页，不存进集；三处读的是同一份（`src/shared/mock/panel/use-mock-tab.ts`，后台 `omem-mock:command`）。代码：侧边栏 `src/sidepanel/mock/MockPanel.vue` 和 `src/sidepanel/mock/use-mock-assist.ts`，DevTools `src/panel/components/mock/` 和 `use-mock-editor.ts`，popup `src/popup/use-mock-switch.ts`，管理页 `src/options/MockSetsSection.vue`，界面共用的纯函数 `src/shared/mock/panel/mock-view.ts`。执行、同步、消息和边界见 [docs/changes/mock-sets/design.md](docs/changes/mock-sets/design.md)；e2e `e2e/mock-ui.e2e.test.ts`、`e2e/panel-mock.e2e.test.ts`、`e2e/mock-sets.e2e.test.ts`。

旧的“组 + 规则”已经没有界面：存着的两个键（`omem.mockRules`、`omem.mockGroups`）在扩展安装或更新时删掉，不迁移。

## 侧边栏

omem 的侧边栏是一个壳：从上到下是连接行（连哪个 omem、发到哪个空间、「演示」、齿轮打开管理页）、演示中的横幅、「这一页」、六格导航，再下面是当前页，现在有「选择」「录制」「诊断」「操作」「观察」「Mock」六页。「操作」页列出助手在这台浏览器里做的事（在不在场、做到第几步、等你批准的写请求、等你登录的页面、最近的记录），随时暂停或停下；有要你批准的事时，别的页顶上也出一条横幅。

- **打开**：popup 顶部的「打开侧边栏」、`Alt+Shift+S`，或页面里「选择」工具条上的「侧边栏」（落在「选择」页）。快捷键可在 `chrome://extensions/shortcuts` 改。
- **连接行**：点连接名弹出快速切换（几条连接和「管理连接」）；连接的添加、登录、改名、删除在管理页。还没有连接时点它直接打开管理页。
- **停在哪一页**：记住上次停的那一页（`chrome.storage.local` 的 `omem.sidepanel.view`）；正在录制时打开先显示「录制」；从页面工具条打开时显示「选择」。
- **这一页**：当前网页停留 3 秒后查 omem 里和它有关的材料、Wiki、技能、相近的页面和记忆（`POST /api/browser/context`，不调模型），顶部一条写“4 材料 1 Wiki 2 技能”，点开是一张单子，每项链到 omem 网页。只在侧边栏开着、连上了 omem 时查（管理页可以改成“侧边栏关着也查”，有内容时在工具栏图标上按标签页标个数；录制中不标，REC 优先）；非 http(s) 页面、无痕窗口、搜索结果页（可关）和管理页里排除的站点不查（`chrome.storage.local` 的 `omem.here.settings`，`src/shared/here/here-settings.ts`）；没同意过的站点也不查，「这一页」那一条换成询问（「这个站点可以」「所有网站都可以」「这个站点不查」，`src/sidepanel/here/HereConsent.vue`），排除赢过同意；同一个规范化地址 15 分钟内只查一次（`chrome.storage.session` 的 `omem.here.cache`，最多 200 个）。有这个站点的权限时顺带页面的第一个 `h1`，没有就只带地址和标题，不为它弹授权。代码：`src/background/context-service.ts`、`src/shared/here/page-context.ts`（规范化、该不该查、缓存、计数，单元测试 `src/shared/here/page-context.test.ts`）、`src/sidepanel/here/HereRow.vue`、`src/sidepanel/here/HereSheet.vue`；e2e `e2e/here.e2e.test.ts`。
- **加一页**：`src/sidepanel/pages.ts` 加一个条目（id、标题、图标、组件、要不要常驻），写一个页面组件；需要导航上的数量或状态点就 `emit("status", …)`。导航是六格等分（图标在上、字在下），不到六页时按六格的宽度靠左排；不要放点不开的占位页。打开侧边栏的消息是 `omem-side:open`（可带 `view`），代码在 `src/shared/sidepanel.ts`、`src/background/sidepanel-service.ts`。

## 界面组件和截图检查

新界面一律用 `src/shared/ui/` 的组件（按钮、输入、下拉、勾选和开关、分段、页签、胶囊、角标、提示条、对话框、空状态、骨架、列表行、代码块、差异块、单子），不用浏览器原生的 select、checkbox、radio 和 `window.confirm`。token 在 `src/shared/ui/tokens.css`，和 omem 网页 `web/src/styles.css` 同名同值（`tokens.test.ts` 比对两边）。页面先引入 `shared/ui/base.css`，最外层放一个 `UiDialogHost`。设计在 [docs/changes/surfaces/design.md](docs/changes/surfaces/design.md)。

- **组件一览**：`pnpm --filter omem-chrome run preview:test` 后打开 `http://127.0.0.1:5173/ui-gallery.html`（`?theme=dark` 看深色），不打进扩展。
- **页面浮层**：注入网页的界面（「选择」的工具条和样式卡、录制的控制条和红框）不能用 Vue 组件，一律用 `src/inject/overlay/overlay-kit.ts`：它建一个 `omem-` 开头的宿主和 Shadow DOM，把 `tokens.css` 构建时换到 `:host` 上（颜色和其余界面一样，深浅跟着系统），带按钮、分段、勾选、标签、框这些样式，截图前 `hideForCapture` 藏起同一页上所有浮层的工具条一类，`highlightElement`（高亮一个元素并配一句话）和 `markRegion`（虚线框加小胶囊）两个现成画法（「观察」的标记用的是后者，「助手在操作」的高亮用前者）；助手正在操作的标签页顶上另有一个胶囊（`src/inject/actuator/agent-capsule-view.ts`：第几步、暂停、停下，后台 `src/background/actuator/agent-capsule-service.ts` 按任务状态画和撤）。演示页 `http://127.0.0.1:5173/overlay-demo.html?agent=1`（`?bg=dark` 换深色网页）。
- **截图和溢出检查**：`pnpm --filter omem-chrome run build && node chrome/scripts/shots.mjs <目录> [--dark] [--only=side-pick,popup,panel]`。侧边栏按 320 和 400 宽截各个状态（数据来自脚本里起的假 omem 和 e2e 测试页），popup 按 360 宽截在线、切换登录态、没连上且正在录制三种，DevTools 面板按 1280×600 截各页、再按 560 宽截两页，页面浮层在一张假的商家后台（`src/overlay-demo.html`，浅色、深色网页各一组）上真的选择、真的录制，居中模拟器按 1280 和 640 宽，最后截组件一览；列出超出视口、伸出自己的框、被裁掉又不是省略号的元素，有就退出码 1。`--report-only`（或 `OVERFLOW_REPORT_ONLY=1`）只报告。Mock 的几张（侧边栏 `side-mock-*`、DevTools `panel-mock-*`、`popup-mock`、`admin-mocks-*`）在 `scripts/shots-mock.mjs`：假 omem 上一个演示集，一个用 route 接住的假网站 `shop.example.test`。

## 选择

在页面上选元素看样式、量间距，或者框区域、截可视区和整页，「记下」后在侧边栏的「选择」页里引用、补充说明、整理成 Markdown，发给 omem。代码里这一块叫 `pick`。

- 开始：popup 的「选择」一栏（元素 / 区域 / 可视区 / 整页），侧边栏「选择」页顶部的同一组按钮，或 `Alt+Shift+X`（选择页面元素）。
- 元素：悬停看盒模型，单击选中主元素，右侧显示文本、盒子、背景与效果的样式；`Shift` + 单击加次元素，显示和主元素的距离；按住 `Alt` 可以操作页面本身（比如先展开菜单）。
- `Enter` 记下（截图默认带高亮和距离线，工具条上的「标注」关掉就不带），`Esc` 先清选中、再退出。快捷键：`E` 元素、`R` 区域、`V` 可视区、`P` 整页，页面底部的提示条随时写着现在能按什么。
- 侧边栏「选择」页里删除一条、清空，都先弹扩展自己的确认框。
- 侧边栏「选择」页：点卡片看大图、样式、间距、写说明；「引用」或在输入框里输入 `#` 把记下的内容插进去，前后写描述；「复制为 Markdown」，或「问 omem」「存为材料」（见下）。

截图和记录存在扩展自己的 IndexedDB，发给 omem 之前不出浏览器。

## 诊断

已授权的网页会保留最近 20 条异常、Promise 拒绝或资源失败，以及标签页最近 30 条失败请求。console 采集默认关闭，打开后另留 50 条警告和错误。取快照时可带上报错位置的同源代码、可视区截图和存储键名。

侧边栏的「诊断」页跟着当前标签页：导航上的红色数字是这一页攒了几条（切标签页、出新的错时更新），列表按时间倒序，同一处异常合成一条带 ×N，点开看调用栈（自己的代码在前，依赖库折成一行）和出错处前后几行；不想带上的点 × 去掉，可以撤销；超过 20 条的更早的折起来；同一个标签页里同源换页后，上一页的失败请求折到“上一页的”一组（默认收起）；浏览器自己拿 `/favicon.ico` 失败不算。底部写一句话（可以不写）、「带上截图」，「问 omem」「存为材料」，演示中是「记进演示」；发送时重新取一次快照（含截图），剔掉去掉的条目。站点没授权时顶上一条说明和「授权这个站点」，console 没开时列表下面有开关。popup 的报错胶囊用 `omem-side:open` 带 `view: "diagnostic"` 落到这一页。

代码：`src/sidepanel/diagnostics/DiagnosticPanel.vue`、`src/sidepanel/diagnostics/use-diagnostic.ts`（跟着标签页、合并刷新、去掉和撤销）、`src/shared/diagnostics/diagnostic-view.ts`（列表、合并、剔除、栈和片段，单元测试 `src/shared/diagnostics/diagnostic-view.test.ts`）；发送和「选择」页共用 `src/sidepanel/pick/use-clip-send.ts`、`SendResult.vue`。e2e `e2e/diagnostic-panel.e2e.test.ts`（真实 omem）。消息、返回类型和权限提示见[诊断接入说明](docs/changes/diagnostics/design.md)。

## 管理页

扩展自己的一个标签页（manifest 的 `options_page`，`chrome.runtime.openOptionsPage()` 打开；侧边栏连接行的齿轮和「管理连接」都到这里）。左边分类、右边卡片，窄屏时分类变成一行横向滚动；分类记在地址的 `#` 里。

| 分类 | 内容 |
| --- | --- |
| omem 连接 | 连接列表（用这条、重新登录、改名、删除）、默认发到的空间、添加连接（本机 / 远程地址 / 配对的设备） |
| 允许助手使用的站点 | 主机模式名单（`*.example.test`、`localhost:5173`，不收协议和路径），`chrome.storage.local` 的 `omem.assistant.sites`。通道、执行器和请求判定共用硬闸；名单为空时不登记、不轮询 |
| 这一页、诊断和观察 | 「这一页」侧边栏关着也查、所有网站都查、同意过的站点、搜索结果页不查、排除的站点（`omem.here.settings`）；诊断的 console 采集（`omem.diagnostic.console`，和诊断页里的开关同一个）；侧边栏关着时也显示观察的标记（`omem.watch.overlay`） |
| Mock 集 | 本人能读到的集（omem 上的、只在这台浏览器的），本地集“存到 omem”（选空间）、导出 JSON、删除；导入 JSON 先校验，过了建成本地集。后台 `omem-mock:library`（`src/background/mock/mock-library-service.ts`） |
| 其他 | 录制时网页上的控制条和红框（`omem.record.overlay`）、CDP 增强开关、快捷键（只读，去 `chrome://extensions/shortcuts` 改）、版本 |

代码在 `src/options/`；主机模式的校验和匹配 `src/shared/host-patterns.ts`，名单和设置的模型 `src/shared/bridge/assistant-sites.ts`、`src/shared/here/here-settings.ts`、`src/shared/recording/record-overlay.ts`、`src/shared/watch/watch-overlay.ts`（单元测试 `host-patterns.test.ts`、`src/shared/recording/record-overlay.test.ts`、`src/shared/watch/watch-view.test.ts`）。e2e `e2e/admin.e2e.test.ts`。

## 观察

「观察」按间隔比较所选元素的文字，变了就交给 omem 的规则。一个浏览器最多保存 20 项，默认每 20 分钟检查一次，最短可设 5 分钟。

- **建**：进入「选择」，选中一块（或框一块、能落到一个元素上），工具条上点「观察这里」，就地出一张小表单：要观察的是什么（自动填）、变成什么样叫我（一句话，必填）、多久看一次、页面没开着时后台打开看一眼还是跳过。没连 omem、站点没授权、满了 20 个、选的这块找不到唯一位置时表单直接说清楚并给出路。
- **管**：侧边栏的「观察」页分“这一页上的”“别的页面”，每条能立刻看一次、暂停 / 继续、改、删、在页面上看是哪一块、去 omem 的规则页改怎么通知；变过的写变化前后和 omem 后来怎么处理的（命中，已通知你 / 已交给助手 / 没命中和理由 / 还在判断 / 规则停了没人处理），点开看完整对比和判断的理由（只留最近一次）。别的浏览器建的任务也列出来，标“另一台浏览器上建的”，可以「也在这台浏览器上观察」。导航上有失效、没权限的显示提醒色的数，这一页上有任务时一个蓝点。
- **页面上的标记**：侧边栏开着时，被观察的那一块画虚线框和小胶囊（标签和状态点），点胶囊回到侧边栏那一条；管理页可以改成侧边栏关着也显示。标记不进任何截图，也不会被录制记成操作。「这一页」那一行和 popup 也写“观察 N”。
- **检查**：页面关掉后可以跳过，也可以用一个后台标签页加载，最多等 15 秒，读完关闭。没有站点权限时等你授权；跳过和没权限都不计次数。连续三次找不到元素就标为失效，「重新选一块」在原页面上换一块、恢复检查。断线期间保留每项最新一次变化，连接恢复后补报。

代码：后台 `src/background/watch-*.ts`，表单 `src/inject/overlay/watch-form.ts`，标记 `src/inject/watch-marks.ts`、`src/background/watch/watch-marks.ts`，侧边栏 `src/sidepanel/watch/WatchPanel.vue`；约定在 `docs/changes/watch/design.md`。e2e `e2e/watch.e2e.test.ts`（后台）、`e2e/watch-ui.e2e.test.ts`（界面）、`e2e/watch-result.e2e.test.ts`（处理结果和别的浏览器建的）。

## 录制

侧边栏切到「录制」：写一句要教助手什么，选标签页，「开始录制」，照平常做一遍，「停止」后删掉多余的步骤，点「整理成技能」（交给 omem 的助手整理）或「只保存」。录制中工具栏图标显示 REC。

- 记下打开的页面、点击、填写、提交、Enter（元素的名字、角色、CSS 路径、所在标题），点击和换页后截可视区；从被录页打开的新标签页一起录。「加标记」写一句“这里看的是……”，可先在页面上指一个元素。
- 录制中网页右下角有一条控制条（计时、记了几步、「加标记」「停止」），网页四周一圈细红框；在控制条上加标记是就地指元素、弹一个小框写说明。两样都不进步骤截图（后台截图前让页面藏起来），点它们也不算一步；管理页「其他」里可以分别关掉（`omem.record.overlay`，`src/shared/recording/record-overlay.ts`）。代码 `src/inject/recorder.ts`、`src/inject/overlay/recorder-style.ts`；e2e `e2e/record-overlay.e2e.test.ts`。
- 密码、验证码、卡号一类的输入框只记“填了”。请求用 `chrome.webRequest` 只观察（不连调试器）：方法、地址、状态、耗时、请求头和请求体；CDP 关闭时，页面钩子在录制期间补上 fetch / XHR 的文字响应体，不用开 DevTools；CDP 开启时仍靠 DevTools 补响应体。两边都有时优先保留 DevTools 的一份。SSE、二进制和五秒未结束的流跳过，大正文限量读取并标出截断。cookie、令牌、密码在扩展里就换成占位，规则同 omem 远程录制（aad 的 `redact_network`）。
- 录制中的数据在 IndexedDB `omem-record`，上传成功或放弃后清空。上传接口 `POST /api/remote/recordings/import`（只有 omem 的本人），omem 写成和远程页浏览器录制一样的文件。设计和边界见仓库的 `docs/v2/adapters/remote.md`「在自己的 Chrome 里录」。

## 演示

侧边栏连接行上的「演示」：写一句要教什么（可选一个关注或事项），「开始演示」后连接行下面一直有一条蓝色横幅（计时、记下了什么、结束）。演示中「选择」页只有「记进演示」（发到演示的对话、不起一轮，`POST /api/clips` 带 `turn: false`），录制停止后只有「记进演示」（上传带 `demoId`）。结束时选「整理成经验」「整理成技能」或「只结束」，omem 收进本人这段时间在飞书里发的消息，交给助手整理。演示的状态只在 omem 那边（网页和飞书命令也能开始、结束），扩展不存 storage，开着侧边栏时每 15 秒读一次 `GET /api/demos`。只有 omem 的本人能演示。设计见仓库的 `docs/v2/adapters/remote.md`「演示」；代码 `src/shared/demo.ts`（单元测试 `demo.test.ts`）、`src/sidepanel/DemoBar.vue`、`use-demo.ts`。

代码：`src/background/recording/recording-service.ts`（生命周期、步骤、截图、REC）、`src/background/recording/recording-network.ts`（webRequest 与钩子 / DevTools 合并）、`src/inject/hook/hook-bodies.ts`（响应体限量读取）、`src/inject/recorder.ts`（页面里的记录脚本和指出元素）、`src/panel/recording-bridge.ts`（DevTools 开着时补响应体）、`src/shared/recording/recording.ts`（遮盖、敏感输入框、合并、上传内容，单元测试 `src/shared/recording/recording.test.ts`）、`src/sidepanel/recording/RecordPanel.vue`；e2e `e2e/record.e2e.test.ts`。

## 连接 omem

在管理页的「omem 连接」里添加，可以存多条连接，侧边栏点连接名随时切换：

- **本机**：这台电脑上的 omem（默认 `http://127.0.0.1:4317`）。
- **远程地址**：局域网或服务器上的 omem 网页地址。
- **配对的设备**：经一条已登录的连接转到它配对的设备（omem peer），不用单独登录。

连接时扩展打开 omem 的确认页（和 `omem login` 同一套），浏览器里已经登录的话点一下「允许」，扩展就拿到一个只给它用的令牌（在 omem 的 账号 → 命令行与 MCP 里可以撤销）。为什么不直接用浏览器的登录 cookie：omem 对带 cookie 的写请求要求同源，扩展过不了这一关，放开它会让别的扩展也能借你的登录态写 omem。

连上以后选一个空间，写好描述、引用记录，点：

- **问 omem**：作为一条问题发到问答（新对话），侧边栏里显示助手的回答，也可以去 omem 里接着聊。
- **存为材料**：存成一篇笔记，omem 接着整理。

两种都会带上页面信息（地址、标题、描述、视口、选中的文字）和元素信息（CSS 路径、id / class / `data-*` / `aria-*` 等属性、文字、精简的 HTML、子元素概况、所在的标题），大元素只取头尾和前几层；截图存成图片材料，助手能直接看。细节见 [docs/changes/omem-connect/design.md](docs/changes/omem-connect/design.md)。

## 开发

```bash
pnpm --filter omem-chrome run check        # 类型检查、单元测试、构建
pnpm --filter omem-chrome run test:e2e     # 真实 Chromium 加载扩展跑 e2e（首次先 test:e2e:install-browser）
pnpm --filter omem-chrome run build && node chrome/scripts/shots.mjs <目录> [--dark]   # popup、侧边栏、面板截图
```

注入页面的脚本（`src/inject/*`）单独打包成 IIFE（`scripts/build-inject.mjs`），不能 import 扩展页面的模块闭包以外的东西。开发约定见 [AGENTS.md](AGENTS.md)，历次设计与验证记录在 `docs/changes/`。

### 居中设备模拟器

Chrome 125+。在 DevTools 面板的「设备模拟」页（或 popup 设备模拟那一行）点「打开居中模拟器」，用真实网页画布调整尺寸、横竖屏、缩放、UA、DPR 和鼠标转单指触摸，原标签页保留。DPR / screen 是页面属性模拟，触摸是合成事件，不等于原生移动 viewport；需要原生行为时开 CDP 用「在原页面启用」。登录、分区 Cookie、顶层跳转和拒绝嵌入的网站可能不兼容，见 [实现、检查与边界](docs/changes/bootstrap-devtools-panel/mobile-simulator-review.md)。
