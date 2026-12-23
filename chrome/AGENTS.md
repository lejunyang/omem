# AGENTS.md

## 项目目标

- omem 仓库里的 Chrome 扩展（pnpm workspace 包 `omem-chrome`，目录 `chrome/`）。仓库根目录的 AGENTS.md 同样适用（公开仓库、不写真实信息、提交约定）；这里只写扩展自己的约定。
- 核心能力：popup（这一页的状态和几个开关，不放编辑表单）、DevTools 的「omem」面板（左栏导航：网络——请求观测、高级筛选、筛选方案、响应搜索、Initiator、Network 控制项；Mock；登录态；设备模拟；资源搜索），以及 omem 的侧边栏：「选择」页（在页面上选元素看样式、量间距、截图，代码里叫 `pick`；顶上的分段「走查」按设计规范查这一页、点问题在页面上框出元素，`sidepanel/walk/WalkPanel.vue`、`sidepanel/walk/use-walk.ts`，纯函数 `shared/pick/walk.ts`，页面上的框 `inject/walk-marks.ts`，接口 omem 的 `POST /api/uidesign/walk`，结果只在侧边栏内存里，不存 storage）、「录制」页（把本人的操作、请求和截图交给 omem 整理成技能；设计在仓库 `docs/v2/adapters/remote.md`「在自己的 Chrome 里录」）、「观察」页（观察页面上的一块，变了交给 omem 的规则；入口是「选择」工具条上的「观察这里」，页面上的标记由后台 `background/watch/watch-marks.ts` 画；约定在 `docs/changes/watch/design.md`）、「操作」页（助手在这台浏览器里做的事：在不在场、任务步骤、等批准的写请求、等登录、最近的记录；代码里叫 `act`，`sidepanel/act/ActPanel.vue`，状态全读后台的 `omem-bridge:` 消息，约定在 `docs/changes/bridge/design.md`「界面接线」）、「Mock」页（这个标签页的场景、维度、开关和流程，命中记录，存成场景，和助手说要什么数据；编辑在 DevTools 的 Mock 页）、「标签页」页（整理开着的标签页：三条本地规则和「让助手整理」出方案，本人勾选、改名后点「应用」才动；收起来的和最近关掉的；代码里叫 `tabs`，`sidepanel/tabs/TabsPanel.vue`，全经 `omem-tabs:` 消息，约定在 `docs/changes/tab-tidy/design.md`「界面」）和顶部的「演示」（进行中时在页面上选的内容和录制都记进 omem 的一次演示；状态只在 omem 那边，扩展不存，`src/shared/demo.ts`；设计在 `docs/v2/adapters/remote.md`「演示」）。
- 网页诊断在已授权的主文档保留最近的异常，后台按标签页保留 fetch、XHR 和其他失败请求。侧边栏经 `omem-diag:` 取摘要和快照，协议见 `docs/changes/diagnostics/design.md`。提问和追问共用 `src/sidepanel/conversation/`。
- 界面上的名字：扩展叫「omem 助手」，DevTools 面板和侧边栏都叫 omem；指侧边栏时用 Chrome 自己的叫法「侧边栏」。以前的“用户状态”界面上叫「登录态」（代码标识符、消息前缀、storage 键里的 `user-state` 不改）。「选择」是功能名，单独出现、可能被读成普通动词时加「」。不再用「拾取」「拾取篮」和扩展最早的旧名。
- 需求、设计、任务和验证记录维护在 `docs/` 下；「不用 CDP 的默认模式」和「选择」（pick）的设计在 `docs/changes/no-cdp-and-pick/`。

## 开发命令

在仓库根目录执行（一份 `pnpm-lock.yaml`，不在 `chrome/` 里单独装依赖）：

- 安装依赖：`pnpm install --filter omem-chrome`
- 类型、单元测试、构建：`pnpm --filter omem-chrome run check`
- e2e 测试：`pnpm --filter omem-chrome run test:e2e`（无头 Chromium 加载真实构建；首次 `test:e2e:install-browser`）。DevTools 面板的网络页用 `e2e/panel-network-harness.html`（假的 DevTools API 和 storage）；其余几页用 `e2e/panel-page.ts` 的 `openExtensionPanel` 在真实扩展里打开 `panel.html`（补一个 `chrome.devtools` 替身）
- 截图和溢出检查：`pnpm --filter omem-chrome run build && node chrome/scripts/shots.mjs <目录> [--dark] [--only=名字前缀]`：侧边栏 320 / 400 宽的各个状态（「操作」页的几张在 `scripts/shots-act.mjs`：通道照后台 e2e 的假服务搭，在场的键鼠和窗口焦点在 service worker 里换成可拨的值）、popup 360 宽、DevTools 面板 1280×600 的各页和 560 宽、页面浮层（`overlay-*`，在 `src/overlay-demo.html` 上真的选择和录制，浅色、深色网页各一张）、居中模拟器、组件一览（`src/ui-gallery.html`，不打进扩展），有超出视口、伸出自己的框、被裁掉又不是省略号的元素就失败；`--report-only` 或 `OVERFLOW_REPORT_ONLY=1` 只报告。Mock 的几张（`side-mock-*`、`panel-mock-*`、`popup-mock`、`admin-mocks-*`）在 `scripts/shots-mock.mjs`，假网站 `shop.example.test` 用 route 接住；登录态两样设定的几张（`panel-login-who`、`panel-login-settings*`、`panel-login-pick`、`panel-login-switched`）在 `scripts/shots-login.mjs`
- 本地测试页：`pnpm --filter omem-chrome run preview:test` 后打开 `http://127.0.0.1:5173/test-page.html`

## 代码组织规则

- `src/panel/App.vue` 只负责组合页面、绑定顶层状态和协调子模块，不允许继续把新功能完整堆进单文件。面板的导航在 `components/PanelNav.vue`（页面 id 是 e2e 的 `panel-tab-<id>`），每一页是独立组件；网络页的记录在 `usePanelContext`，放在 App 里，切到别的页也一直在记。
- popup（`src/popup/`）只放状态和开关（设计说明第 2 节）：编辑表单一律放 DevTools 面板或管理页。popup 读的东西不触发查询（报错数问后台已攒下的摘要，「这一页」只读后台写的缓存），连接状态沿用 `sidepanel/use-omem.ts`，不另写一套；打开侧边栏直接调 `background/sidepanel-service.ts` 的 `openSidepanel`（popup 里有用户手势）。
- 管理页（`src/options/`，manifest 的 `options_page`）：一类设置一个组件（连接、站点、这一页和诊断、其他），`OptionsApp.vue` 只管分类和 `#` 路由；设置行用 `shared/ui/UiSetRow.vue`（`bare` 不留图标格、`wrap` 说明换行写全）。存进 storage 的模型放 `shared/`。不放没有后台的分类。
- 侧边栏（`src/sidepanel/`）：`SidepanelApp.vue` 只是壳（连接行、演示横幅、「这一页」、导航 `SideNav.vue`（等分的格子，现在七页）、放页面的位置），每一页是独立组件，在 `pages.ts` 注册（id、标题、图标、组件、是否常驻）；不放点不开的占位页。「这一页」的查询在后台 `background/context-service.ts`（侧边栏经 `omem-here:side` 长连接告诉它窗口和连接。关闭后是否继续查询由 `omem.here.settings` 的 `background` 控制），纯函数在 `shared/here/page-context.ts`。新页面不要写进壳里；跨页的状态（omem 连接、演示）由壳传给各页。打开侧边栏走 `omem-side:open`（`src/shared/sidepanel.ts`），可带 `view` 指定页面，不要在别的服务里各自调 `chrome.sidePanel.open`（popup 里有用户手势，可以直接调）。
- 新增功能优先拆分到独立文件：
  - 可复用业务模型放入 `src/shared/`。
  - 面板状态和副作用放入 `src/panel/` 的 composable 或服务模块。
  - 纯 UI 区块优先拆成 Vue 组件。
  - Chrome API 兼容层、storage 适配层、CDP 消息封装必须与 UI 解耦。
- 当单文件超过约 400 行，继续新增功能前应优先评估拆分；复杂逻辑必须配套测试。
- 代码应尽量添加中文注释，说明“为什么这样做”和“边界是什么”，不要只重复代码表面行为。
- 每个函数应尽量使用中文注释说明用途；简单 getter、测试内联回调、Vue 事件透传等自解释函数可不强制。
- 修复问题时，应在关键判断或兼容层旁补充中文注释，说明问题背景、触发条件和修复方法。
- 复杂逻辑、Chrome/DevTools API 兼容、storage 迁移、CDP/debugger 行为、跨页面同步和异步竞态必须有中文注释说明边界。
- 不要写“赋值给变量”“返回结果”“调用函数”这类低价值注释。

## 样式规则

- 页面 HTML 要有 `<!doctype html>`：没有就是 quirks 模式，`body.clientWidth` 变成视口宽，布局和溢出检查都会出错（popup.html 以前就是这样，溢出检查一条都没报）。
- `UiInput` 的 class 和 style 落在外层的 span 上（定宽度、在 grid 里占几列直接写在组件上），别的属性（placeholder、aria-label、data-testid、type、事件）落在里面的 `<input>` 上。`UiSelect` 默认铺满一行，放在一排按钮里时给它 `width: auto`。
- DevTools 面板的旧样式在 `src/panel/panel.css`，只剩三块（资源搜索借用的几个小标题、资源搜索布局、请求表和详情），各自标了谁在用；Mock 页的编辑器版式在 `src/panel/mock-editor.css`；居中模拟器（`src/simulator/`）已换成新组件，不再引它；新页面的版式写 `panel-pages.css` 或组件自己的 `<style>`，不往 `panel.css` 里加。
- 新界面和动到的界面一律用 `src/shared/ui/` 的组件和 token（设计在 `docs/changes/surfaces/design.md`）：不用浏览器原生的 select、checkbox、radio、`window.confirm` / `prompt`（用 `UiSelect`、`UiCheckbox`、`UiSegmented`、`UiChips`、`confirmDialog`）。token 只在 `shared/ui/tokens.css` 一处，和 omem 网页 `web/src/styles.css` 同名同值（`tokens.test.ts` 比对）；不要再起 `--border`、`--text-muted` 这类别名，`panel.css` 里旧的别名在动到的文件里换掉。组件样式写在各自的 `.vue` 里，类名带 `ui-` 前缀。
- **页面浮层**（注入网页的界面：「选择」的工具条和样式卡、录制的控制条和红框、「观察这里」的表单和观察的标记、「助手在操作」的高亮和页面顶部的胶囊）不能用 Vue 和 `shared/ui` 的组件，一律用 `src/inject/overlay/overlay-kit.ts`，不要各写一套：
  - 宿主用 `createOverlay`（标签名以 `omem-` 开头，行内 `all: initial`，Shadow DOM 是 open 的），版式写在同目录的 `*-style.ts`，颜色只用 token（`inject/overlay/overlay-tokens.ts` 构建时从 `tokens.css` 换来，不手抄颜色）；按钮只认 `isTrustedClick`。
  - 截图时隐藏：工具条、卡片、提示、控制条这类标 `data-capture="hide"`，高亮和距离线这类标 `data-capture="mark"`；截图前调 `hideForCapture`（它藏的是同一页上所有浮层），截完恢复。后台主动截的（录制每步的截图）先发消息让页面藏好再截。
  - 不被记成操作：录制脚本和「选择」按事件路径上有没有 `omem-` 宿主（`isOverlayNode`）认出浮层，点在上面的不记、不拦。
  - 摆放的纯函数在 `inject/overlay/overlay-place.ts`（单元测试）；跟着元素走用 `follow`；高亮一个元素配一句话用 `highlightElement`，虚线框加小胶囊用 `markRegion`。看样子用 `src/overlay-demo.html`（`scripts/shots.mjs` 的 `overlay-*`）。
- 品牌标记（深色圆角方块 + 白色圆环）在 Vue 界面里用 `shared/ui/icons/UiBrand.vue`，页面浮层里用 `shared/brand.ts` 的 `brandSvg()`，不要再在小方块里写文字 “o”。扩展图标由 `scripts/make-icons.mjs` 从 `public/icons/icon.svg` 生成，工具栏图标固定一个，不随状态换色（状态用角标）。
- 组件要有键盘和读屏的基本支持：焦点可见、`aria-*`、Esc 关闭并把焦点还回去。有逻辑的部分（键盘移动、弹层位置、选择规则）放纯函数（`shared/ui/keys.ts`、`code.ts`、`dialog.ts`）配单元测试。
- 除非明确允许或按钮文本过多，否则按钮宽度不得被压缩；普通文本按钮应保持完整可读，图标按钮需显式使用对应的紧凑样式。

## CDP（chrome.debugger）

- 默认不连接：一连接 Chrome 就在所有窗口顶部显示调试提示条，扩展无法隐藏。开关是 `omem.cdpMode`（`src/shared/network/cdp-mode.ts`），默认 `off`。
- `background.ts` 的 `attachDebugger` 是唯一的连接入口，关闭时抛 `CdpDisabledError`，回复带 `cdpDisabled: true`；界面据此显示「需要开启 CDP 增强」，不当成故障、不弹调试器警告。不要绕过它直接调 `chrome.debugger.attach`。
- 新功能先想不用 CDP 怎么做：页面里的事交给页面钩子（`src/inject/page-hook.ts`）或内容脚本，请求头交给 declarativeNetRequest，资源读 `chrome.devtools.inspectedWindow`；确实只能靠 CDP 的，关闭时置灰并说明，CDP 开启后才可用。
- 开启时也要用完就断：没有功能需要时由 `maybeDetachDebugger` 断开；DevTools 关闭（面板 port 断开）时停掉调用栈观察。
- 注入页面的脚本放 `src/inject/`，由 `scripts/build-inject.mjs` 各自打包成 IIFE；钩子和桥之间只传 JSON 字符串，桥只转发规则 id，不信任页面传来的脚本内容。

## 连接 omem

- 连接存在 `omem.connections`（`src/shared/connections.ts`），令牌只放扩展 storage。后台每次启动把 `chrome.storage.local` 设成只对扩展自己的页面开放（`background/storage-access.ts` 的 `setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })`，Chrome 140 起 local 才支持，老版本照常运行、维持默认），注入网页的内容脚本读不到令牌。凭据一律是 Bearer `om_`（`omem login` 的确认页换来），不靠 cookie：omem 对带 cookie 的写请求要求同源，不要为扩展放开。
- 没有令牌的直连一律当作未登录：本机 omem 会把扩展不带 Origin 的读请求当成本机网页放行，读得到不代表写得进去。
- 发给 omem 走 `POST /api/clips`（仓库的 `src/context/sources/intake/clips.ts`）；改发送内容的格式先改 `src/shared/pick/pick-clip.ts` 和它的单元测试，元素上下文的上限在 `src/shared/pick/element-context.ts`。e2e `e2e/omem-send.e2e.test.ts` 会起一个真实 omem（需要先构建 omem 的网页 `web/dist`）。

## Chrome Extension 约束

- Manifest V3 配置位于 `public/manifest.json`，构建产物加载目录是 `dist/`。
- DevTools 面板通过 `devtools_page` 和 `chrome.devtools.panels.create` 注册。
- DevTools API 在运行时可能仍是 callback 风格，不要直接假设 Promise；必须使用兼容封装。
- `debugger`、`offscreen` 等权限变更后，需要重新加载扩展，并在 Chrome 权限提示中允许。
- 依赖 CDP 的 Mock、Initiator、禁用缓存和限速功能，都必须处理 debugger 不可用和 CDP 未开启两种回复。
- 「选择」的截图走 `chrome.tabs.captureVisibleTab`（只认 activeTab 或 `<all_urls>`，单个站点权限不够；每秒最多 2 次），记录存 IndexedDB `omem-pick`（`src/shared/pick/pick-store.ts`），不放 `chrome.storage.local`。
- 诊断的页面缓冲按不可信 JSON 校验并限长，存储只读键名；console 包装会改变 DevTools 来源行，默认关闭。
- 录制的请求只用 `chrome.webRequest` 观察（不拦截、不连调试器），监听在 service worker 启动时同步注册（`background/recording/recording-service.ts` 的 `install`），读回当前录制之前到的事件先排队；录制数据存 IndexedDB `omem-record`（`src/shared/recording/recording-store.ts`），每个事件直接写库，不依赖 service worker 的内存。遮盖规则改了要和仓库的 `src/adapters/remote/recording/redact.ts` 一起改。

## 助手浏览器通道

- `background/bridge/bridge-service.ts` 在启动时同步安装消息、alarm、连接与在场监听；页面开着用 `shared/bridge/bridge-side.ts` 保持长连接。站点名单为空、也没打开“允许助手查看全部标签页”时不登记、不 poll。标签页开关只启用独立的清单和提案能力，页面操作仍按站点名单检查。
- `background/actuator/actuator-service.ts` 的 runSteps 是步骤执行入口，回放复用它。只关闭自己开的标签页；任务恢复只交中断结果，不重放。
- 页面钩子固定按“写请求判定 → Mock → 录制和采样”执行。批准保留到真实发送入口，进入 Mock 和调用原生网络前重查任务范围与截止时间。正常收尾等已登记请求完成 Mock 和发送，再释放任务范围；页面以原请求 id 和 epoch 交完成结果，后台按原文档核对。原文档离开时撤销未发送许可；
- 原生发送入口先经 `omem:gate-sending` / `omem-bridge:request-sending` 登记并等确认；Mock 中的批准不参与网络归属。已发送请求按 documentId、frameId、方法、URL 唯一关联 webRequest 的 requestId，最多再等 2.5 秒核对响应头，无法核对就报告“已发出、结果未知”，不继续下一步。同址无法唯一对应报告“发送状态未核对”，未到发送入口且已撤销报告“请求未发出”。
- 新请求入口不得跳过 `background/bridge/bridge-gate.ts`；没有任务时不启动判定。操作窗口为整个任务加最后一步后的 2.5 秒，登录接管暂停拦截。
- 任务 fetch 与异步 XHR 的原生发送统一走 `inject/hook/hook-send.ts`，Mock 透传也用它；许可重查后 manual 发送，重定向通过原请求完成错误报告。XHR 的下载状态 / 事件在 `inject/hook/hook-xhr-response.ts`；不能可靠保留的上传、显式凭据及 XML 专有语义在发送前拒绝，手动请求保留原路径。
- `page-hook.ts` 与隔离桥成对注册，`page-hook-observer.ts` 只供 DevTools 调用栈补注入，两者共用 `inject/hook/hook-install.ts`。观察入口不等待不存在的文档握手；任务入口可升级已有钩子，不能降级。
- 新文档写请求先等 documentId 握手（最多 7 秒）。后台无租约时直接返回当前文档无任务，不依赖 omem 连接；只有这份明确回包可放行手动请求，默认 inactive 不代表无任务。首次握手失败后，下一笔写请求重新查询后台。许可及发送范围仍绑定该文档，hook-ready 携带后台返回的 documentId，后台与 sender.documentId 核对后才解除任务启动阻断。
- 握手失败与恢复：后台七秒不响应时提示“omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面”（从 `dist/` 加载的扩展重新构建后没重新加载，页面脚本是新的、后台是旧的，只刷新页面没用）；状态查询、文档编号、启动确认和超时的失败进入现有诊断报错缓冲。BFCache 恢复重新握手，旧许可不复活。
- CDP 开着时助手任务照常执行：页面钩子照旧判定，任务标签页另由 `background/bridge/bridge-gate.ts` 的 `networkAllows` 在 `Fetch.requestPaused` 请求阶段（Mock 之前）兜住钩子挂不住的写；钩子批准过的同一笔只放一次。任务中途开关 CDP 会停下进行中的任务。后台临时 DNR 规则只用 1600000–1699999 号段，只挡名单外的 `main_frame` 跳转和写方法，名单外的读和子资源不挡。
- 名单外站点不直接失败：任务进 `phase: "site"` 等本人在侧边栏回答（`omem-bridge:site`，只认扩展页面）；“只这一次”的放行在 `background/bridge/task-sites.ts`，任务结束清掉。页面往名单外的写、beacon 不发、记进结果的 `blocked`、不停任务。
- 界面只读 `omem-bridge:` 消息（纯函数 `shared/bridge/bridge-view.ts`，状态 `shared/bridge/use-bridge-state.ts`），不改上面三个后台文件；侧边栏的长连接只在壳里连一次（`sidepanel/act/use-bridge.ts` 的 `provideBridge`），popup 和管理页不连（它们开着不算侧边栏开着）。后台还没给的字段（回放、记录的依据、待批准的请求内容）界面按“有就显示”读，字段名写在设计文档里。
- 页面顶部的胶囊：`background/actuator/agent-capsule-service.ts` 听 `omem.bridge.session` 的变化，只在任务的标签页、名单内的页面上注入 `inject/agent-capsule.js`；胶囊上的按钮发 `omem-act:capsule`（只认任务自己的标签页，只能暂停、继续、停下）。
- 页面快照（omem 的 `uidesign_probe`）：`read` 任务带 `probe` 时由 `background/ui-probe-page.ts` 在主框架注入 `inject/ui-probe.js` 采节点树（采集代码在仓库 `src/loops/uidesign/probe/collect.ts`，和宿主的无界面浏览器共用，只能用自己的参数和页面全局），参数按不可信输入校验（`shared/pick/ui-probe.ts`），节点文字遮盖后整段交回；结果里的 `probe` 在 `shared/bridge/bridge-results.ts` 单独计 3 MB 预算。登记时声明 `uidesign-probe-v1`。侧边栏的「走查」直接调 `pageProbe`（不经通道和任务，要这个站点的主机权限），快照 3 MB 的上限相同。
- 接口、规则表、消息与限制见 `docs/changes/bridge/design.md`。

## Storage 规则

- 持久化数据使用 `chrome.storage.local`，不要使用 `window.localStorage`。
- 扩展自己的 key 都以 `omem.` 开头；消息类型按模块分前缀：`omem-net:`（面板网络、CDP）、`omem-mock:`、`omem-resources:`、`omem-user-state:`、`omem-device:`（设备模拟和模拟器）、`omem-pick:`、`omem-record:`、`omem-side:`（打开侧边栏）、`omem-here:`（侧边栏的「这一页」）、`omem-diag:`（诊断）、`omem-tabs:`（整理标签页的清单、规则、方案、应用、恢复、设置与广播，类型在 `shared/tabs/tab-tidy-messages.ts`）、`omem-watch:`（「观察」的管理、检查、高亮和状态广播，见 `docs/changes/watch/design.md`）。`omem-bridge:`（助手通道、任务控制、审批、上下文和状态广播，类型在 `shared/bridge/bridge-messages.ts`）、`omem-act:`（页面顶部胶囊上的暂停、继续、停下）。新模块用新前缀，不要和已有的撞。
- 重要 key：
  - `omem.bridge.identity`（local，稳定浏览器 id / 名字）；`omem.bridge.session`（session，任务领取、结果待发和最近 50 条记录）；`omem.bridge.ownedTabs`（session，助手开的标签页）；`omem.bridge.leases`（session，操作窗口的标签页 id）
  - `omem.tabs.settings`（local：`{ idleDays: 7, autoStash: false, urls: "redacted", allowAssistant: false }`）、`omem.tabs.stash`（local：完整地址、标题、固定状态及分组的收起记录；200 组 / 每组 300）、`omem.tabs.closed`（local：最近关掉的，7 天 / 500 条）、`omem.tabs.auto`（local：`{ at, count }`，最近自动收起数量）
  - `omem.tabs.proposal`（session：`{ id, plan, snapshotAt, from, taskId? }`，唯一待处理方案）、`omem.tabs.snapshots`（session：最近清单与 `tabId → 完整地址`，只在扩展内核对）
  - `omem.tabs.lastApply`（session：`{ result, closedTabs, stashIds, stashedTabs: [{ stashId, tabIndex }] }`；关闭页存完整记录，收起页只记剩余位置，均不发给 omem）。收起项打开和删除后消费撤销资格，keep 只保留列表副本；位置随单页删除更新，改名不消费。旧形状只在读时归一化。
  - `omem.tabs.restoredTitles`（session：`[{ tabId, url, title }]`，恢复休眠页的标题元数据，完整地址只在扩展里）
  - `omem.filterPresets`
  - Mock 集的界面通过 `omem-mock:command` 调后台（按标签页；界面里用 `src/shared/mock/panel/use-mock-tab.ts`，popup、侧边栏、DevTools 读的是同一份），监听 `omem-mock:changed`；管理页的集清单（不跟标签页）走 `omem-mock:library`（`background/mock/mock-library-service.ts`）。类型在 `src/shared/mock/mock-messages.ts`，三处界面共用的纯函数在 `shared/mock/panel/mock-view.ts`。页面桥使用单独的只读配置查询和有界的材料事件。
  - `omem.mock.tab.<tabId>`（session，标签页组合、流程、草稿和采样开关）、`omem.mock.site.<连接与站点>`（session，同站点继承）、`omem.mock.hits.<tabId>`（session，最近 200 条）
  - `omem.mock.conversations`（local：每个集“和助手说”的当前对话 id 和上次从 omem 读到的消息，按连接和集记（没有集时按站点 `site:<origin>`），最多 100 条，`shared/mock/panel/mock-conversations.ts`；后台在 assist 成功、读到 omem 的对话后写。对话以 omem 为准，这里只是先显示和离线时用的缓存）
  - IndexedDB `omem-mock` 存 summaries、details、history、locations 和 samples。集缓存和历史按连接隔离，真实样本按标签页和采样会话隔离，关闭标签页清除。
  - `omem.mockRules`、`omem.mockGroups`：旧的“组 + 规则”，已经没有界面，安装或更新时删掉（页面钩子和桥里读它们的旧分支也删了）
  - `omem.networkControls`
  - `omem.sidepanel.view`（侧边栏上次停的页面；打开时要求的页面在 `chrome.storage.session` 的 `omem.sidepanel.pendingView`）
  - `omem.here.cache`（`chrome.storage.session`：「这一页」查过的结果，15 分钟、最多 200 个地址，只后台写；popup 只读它来显示“omem 里有 N 项”）
  - `omem.here.settings`（「这一页」的设置：`{ background, excluded, skipSearch, allowAll, allowed }`，`shared/here/here-settings.ts`；没存过按默认：侧边栏关着不查、不排除、搜索结果页不查、没同意过任何站点。没同意过的站点不查，侧边栏在「这一页」的位置问（`sidepanel/here/HereConsent.vue`），排除赢过同意）
  - `omem.assistant.sites`（允许助手使用的站点，主机模式数组，`shared/bridge/assistant-sites.ts`；管理页编辑，通道、执行器和写请求判定共用硬闸）
  - `omem.diagnostic.requests.<tabId>`（session，最近 100 条请求，按来源清理，旧版只有失败请求）
  - `omem.sidepanel.conversation.<账号>`（session，连接和用户两个编号组成 JSON 数组作为后缀，只存最近的对话编号）
  - `omem.diagnostic.console`（诊断要不要包装 console，布尔，默认关）
  - `omem.watch.tasks`（后台写入的任务、定位锚点、检查进度和每项最新待发变化，浏览器最多 20 项）
  - `omem.watch.overlay`（观察的标记侧边栏关着时要不要也显示：`{ always }`，`shared/watch/watch-overlay.ts`；没存过只在侧边栏开着时显示，管理页「这一页、诊断和观察」改）
  - `omem.watch.elsewhere`（`chrome.storage.session`：omem 上有、这台浏览器没有的观察任务（别的浏览器建的），`{ owner, tasks }`，对账时整份重写，只读）
  - `omem.watch.request`（`chrome.storage.session`：页面上点了标记的胶囊、「观察这里」时站点没授权，后台写、侧边栏「观察」页读，15 秒内有效）
  - `omem.record.overlay`（录制时网页上的控制条和红框：`{ bar, frame }`，`shared/recording/record-overlay.ts`；没存过两样都开，管理页「其他」改；录制脚本不读，后台放进 `RecordPageState.overlay` 给它，改了重推）
- 读写 `chrome.storage.local` 必须走 `src/shared/extension-storage.ts`，不得在 UI 逻辑中裸调。
- 注入网页的脚本（`src/inject/` 里的内容脚本、`executeScript` 的 `func`）不读 `chrome.storage`，也不听 `storage.onChanged`：local 只对扩展自己的页面开放（令牌在里面），这些调用在页面里会报错或收不到。要的设置经消息问后台，变化由后台听了再发给标签页（诊断 console 开关：`omem-diag:console` / `omem-diag:console-changed`；录制浮层开关：随 `RecordPageState` 给；CDP 开关变了由录制服务给被录页面发 `HOOK_RECORDING_SYNC`）。
- 初始化读取时不得把缺失 key 无条件回写为空数组或空对象，避免关闭并重开 DevTools 后清空用户数据。
- Chrome storage 或 DevTools 展示中可能出现 `{ "0": item }` 这种数字键对象，列表 normalizer 必须兼容。
- 每次修改 storage 结构，必须新增或更新单元测试，覆盖旧结构迁移、数字键对象、空 key 不覆盖三类场景。

## 验证规则

- 每次代码变更后至少运行 `pnpm --filter omem-chrome run check`；动了界面用 `scripts/shots.mjs` 截浅色和深色看一遍，溢出检查要过。
- 新增功能或修复问题时，必须优先评估是否能补 e2e；涉及 Chrome API、DevTools API、Mock、storage、用户状态、popup/devtools UI、跨页面同步或真实浏览器行为时，应尽量新增或更新 e2e。
- 单元测试用于覆盖纯函数、normalizer、解析器和边界算法；不能用单元测试替代可以稳定自动化的关键用户路径。
- 无法新增 e2e 时，需要在 `validation.md` 说明原因、风险和替代验证方式。
- 修改 Chrome API、DevTools API、Mock 或 storage 行为时，还要更新 `docs/changes/bootstrap-devtools-panel/validation.md`。
- 浏览器验证建议：
  - 在 `chrome://extensions` 加载或重新加载 `dist/`。
  - 打开测试页并打开 DevTools。
  - 进入「omem」面板复验 UI、storage、CDP 开关和请求列表；默认（CDP 关闭）时 Chrome 顶部不应出现调试提示条。
- 查看扩展 storage：
  - 打开 `chrome://extensions`。
  - 找到「omem 助手」扩展，点击 Service Worker 或扩展页面的“检查视图”。
  - 在扩展上下文 Console 执行 `await chrome.storage.local.get(null)`。

## Git 和文档

- 按仓库根目录的约定：功能切片检查通过后在本地提交，不 push。
- 提交前先运行验证命令，并用 `git status --short` 确认只提交本轮相关文件。
- 提交和重写提交后，用 `git show -s --format=%B <提交>` 和 `git show -s --format='%(trailers)' <提交>` 逐一检查待交付提交；清除工具自动附加的内部署名，保留 `Omem-Task` 标记，再交付。
- 不要回滚用户未授权的变更；遇到非本轮意外改动必须先询问。
- 文档与代码同改：新增能力要更新 `tasks.md`，重要验证和已知边界要更新 `validation.md`。
