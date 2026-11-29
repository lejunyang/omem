---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-11-29
---

## Chrome 扩展的页面浮层、录制控制条和居中模拟器（2026-11-29）

- **浮层小库**：`chrome/src/inject/overlay-kit.ts`，注入网页的界面都用它：`omem-` 开头的宿主（行内 `all: initial`）加 open 的 Shadow DOM（e2e 能找到里面的按钮，按钮只认 `isTrusted` 的点击）；token 构建时从 `shared/ui/tokens.css` 以 `?raw` 读进来、`:root` 换成 `:host`（`overlay-tokens.ts`），深浅跟着系统；`hideForCapture` 截图前把同一页上所有浮层的 `data-capture="hide"` 藏起来、`data-capture="mark"` 按需留下；`isOverlayNode` 让录制和「选择」认出浮层，点在上面的不记、不拦；`follow`、`highlightElement`（高亮一个元素配一句话）、`markRegion`（虚线框加小胶囊）给以后的“助手在操作”“盯住”用；摆放的纯函数 `overlay-place.ts`（单元测试）。演示页 `chrome/src/overlay-demo.html`（假的商家后台，`?bg=dark`、`?agent=1`），不打进扩展。
- **「选择」的浮层**：照稿子 overlay-pick 重画（`pick-overlay.ts`、`pick-overlay-style.ts`）：工具条（方式分段、自己画的「标注」勾选、「记下 Enter」、侧边栏、×）、底部按状态换的快捷键提示、选中元素的蓝框和等宽标签、加选的虚线框和序号、红色虚线和“N px”、样式卡和“已记下 #N”。键盘和功能不变。
- **录制时的浮层**：`recorder.ts`、`recorder-style.ts`：网页右下角的控制条（计时、步数、「加标记」「停止」）和四周 1.5px 的红框；控制条上加标记是就地指元素、弹小框写说明，直接发 `omem-record:mark`（侧边栏发起的仍转给侧边栏）；停止后一句“录制已停止 · 去侧边栏整理”。步骤序号气泡不做。设置 `omem.record.overlay`（`chrome/src/shared/record-overlay.ts`，管理页「其他」两个开关）。
- **后台只加不改**（`chrome/src/background/recording-service.ts`）：`omem-record:page-state`（在不在录、开始时间、几步）；录制状态变了把同样的东西推给被录的标签页（`omem-record:page-state-changed`，和通知侧边栏同一个 300 毫秒合并）；`shoot()` 截图前后发 `omem-record:capture` 让页面藏好控制条和红框（页面等两帧才回，丢了 2 秒后自己放回）。
- **收尾**：居中模拟器（`chrome/src/simulator/`）换成新组件、不再引 `panel.css`；侧边栏「选择」页的删除和清空、「录制」页的删步骤和放弃改成 `confirmDialog`；`UiInput` 的 class 和 style 落在外层的 span（筛选方案的 `net-preset-query` 在窄面板里的跨列以前没生效，现在生效）。`formatElapsed` 侧边栏和控制条共用。
- **测试和截图**：e2e `chrome/e2e/record-overlay.e2e.test.ts`（控制条、计时、在扩展页里解开步骤截图量像素、点控制条不算一步、加标记、停止、开关关掉）；`pick-and-hook` 多查浮层的 token 和底部提示；`admin` 多查 `omem.record.overlay`；`device-simulator` 方向改点分段。`chrome/scripts/shots.mjs` 加 `overlay-*`（浅色、深色网页各一组）、`simulator`、`side-pick-*-confirm`。

## 「盯住」读页满载时也补发离线报告（2026-11-29）

- 每轮最多读取三项任务。补发待发的状态和变化独立于读页名额，失效或暂停的任务也会补发。
- 从 `chrome/src/background/watch-checks.ts` 的 `selectWatchBatch` 读起。满载恢复连接的回归用例在 `watch-service.test.ts`。

## Chrome 扩展可定时检查选中的区域（2026-11-29）

- 扩展后台保存「盯住」任务并定时检查。页面关闭后可跳过或后台打开，变化交给 omem 的规则。每项离线保留最新变化；连续三次定位不到后停止检查。
- 从 `chrome/src/background/watch-service.ts` 读起。HTTP 契约在 `watch-omem.ts`，界面协议在 `chrome/src/shared/watch-messages.ts`，浏览器验收见 `chrome/e2e/watch.e2e.test.ts`。侧边栏、选择入口和常驻标记待接。

## 规则合并触发保留网页变化全文（2026-11-29）

- **材料保存**：从 `src/rules/actions.ts` 的触发登记读起。触发记录保留最多 600 字符的展示摘要，同时保存与新建助手任务相同的事件材料；网页变化的新旧文字各最多 8000 字符，包含外来材料标记和原文换行。
- **统一读取**：`src/agents/steer.ts` 的 `triggerNote` 同时供 `jobs.ts` 的排队启动和当前运行的追加读取使用，合并回复与分别回复都能拿到后续变化正文。升级前的旧排队记录继续读已有摘要。
- **回归**：`test/browser-watches.test.ts` 用模型、运行桩覆盖排队合并、分别回复及运行中接收多次追加，检查长正文末尾；接口和事件字段沿用原约定。

## 浏览器盯住区域的登记、变化事件与规则（2026-11-29）

- **登记与权限**：从 `src/browser/watches.ts`、`src/browser/http.ts` 读起。六个接口只给本人，按用户和空间登记，每人最多 50 条；同 id 更新，URL 经 `redactUrl` 遮盖，列表仅取基线前 200 字符。迁移追加在 `src/core/db.ts` 末尾；登记属于设备连接，列入本机表清单。
- **规则与事件**：创建时用 `saveRule` 直接建启用的 `code+ai` 规则，`omem.watchId equals` 先筛，再沿用默认 `judgeWith` 判断。`src/rules/types.ts`、`conditions.ts` 增加字段，`omem-events.ts` 按新文字哈希去重；`compile.ts` 将新旧文字标成外来材料，模型和助手可读全文，通知和日志截短。改任务保留本人改的规则动作与启停，删任务连同规则；独立停用或删除规则时任务显示“规则已停”。
- **页面上下文**：`src/search/browser-context.ts` 在 GET 与原 POST 的最后追加 `watches` 组，最多五条，含标签、状态、暂停、上次变化、空间和规则 id；只给本人，不把基线或条件带进上下文。查询走用户与地址索引，列表联查规则状态，不逐行查规则。
- **对接**：接口、状态、ISO 时间、完整事件字段见 `docs/v2/browser-extension.md` 第五节；回归在 `test/browser-watches.test.ts`，模型用桩。

## 名单内的飞书网页按通用写请求规则审批（2026-11-29）

从 `src/remote/browser-bridge-gate.ts` 的 `judgeBrowser` 读起。本人将飞书主机加入扩展名单后，可以用网页登录操作。宿主按通用规则处理写请求，主机设为“在场也要问”时也会向在场的本人发审批卡片。扩展从 watch 读取操作规则和写方法。

## 保存其他操作规则时保留在场审批（2026-11-29）

从 `src/server/http.ts` 的操作规则 PUT 接口读起。旧客户端保存整份规则时，已有 HTTP 规则保留“在场也要问”。客户端可显式传 `whenPresent: "default"` 恢复默认。

## 提问标签页导航后的默认目标（2026-11-29）

从 `src/remote/browser-tools.ts` 的 `perform` 读起。助手省略地址时，宿主按提问的浏览器和标签页编号查当前站点；跳到另一允许站点后可以直接继续读页或发同源请求。

## 浏览器审批后的执行结果（2026-11-29）

从 `src/remote/browser-bridge.ts` 的 `hold` 和 `wait` 读起。首次挂起交回审批号与任务号。扩展执行后，同一轮助手用任务号领取最终响应、后续步骤或失败原因；结束运行时清理。
## Chrome 扩展的「诊断」页和管理页（2026-11-29）

- **诊断页**：侧边栏第三页（id `diagnostic`，`chrome/src/sidepanel/DiagnosticPanel.vue`、`use-diagnostic.ts`）跟着当前标签页，导航角标是这一页攒的条数；同一处报错合成一条带 ×N，点开看调用栈和出错处前后几行，条目可去掉、撤销，发送时重取快照（含截图）再剔掉去掉的。纯函数在 `chrome/src/shared/diagnostic-view.ts`。后台补了两处：摘要带 `siteGranted`，`omem-diag:snapshot` 可带 `screenshot: false`（列条目时不占截图配额）。
- **发送共用**：「选择」「诊断」两页的发送和发送后的显示抽成 `chrome/src/sidepanel/use-clip-send.ts`、`SendResult.vue`。
- **管理页**：`chrome/src/options/`（manifest 的 `options_page`）：omem 连接（从侧边栏搬来，侧边栏只留快速切换 `ConnectionMenu.vue` 和齿轮）、允许助手使用的站点（`omem.assistant.sites`，主机模式，校验在 `chrome/src/shared/host-patterns.ts`；助手操作浏览器上线前没有功能读它）、这一页和诊断（`omem.here.settings`：侧边栏关着也查并在图标上按标签页标数、排除的站点、搜索结果页不查，后台 `context-service.ts` 读；console 采集）、其他（CDP 增强、快捷键、版本）。
- **合 main 之后**：管理页的设置行换成 `chrome/src/shared/ui/UiSetRow.vue`（加了 `bare`、`wrap` 两个默认关的选项）；诊断的失败请求不记浏览器自己的 `/favicon.ico`，每条带发生时的页面地址 `page`（发给 omem 前去掉），同标签页同源换页后上一页的折成一组；“侧边栏关着也查”在录制中不标数（REC 优先）。popup 和 DevTools 面板的「管理页」入口、报错胶囊在 `admin.e2e.test.ts` 里点过。
- **测试和截图**：e2e `chrome/e2e/diagnostic-panel.e2e.test.ts`、`admin.e2e.test.ts` 起真实 omem；原来经侧边栏连接 omem 的用例改经管理页（`e2e/admin-browser-commands.ts` 的 `connectViaAdmin`）。`chrome/scripts/shots.mjs` 加诊断页三种状态和管理页各类。和稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 11 节。

## Chrome popup 可暂停当前标签页的 Mock（2026-11-29）

`chrome/src/popup/use-mock-switch.ts` 经 `omem-mock:command` 读写标签页总开关。关闭时暂停 Mock 集和旧规则，打开后继续使用已有规则和场景。新标签页沿用引擎的同站点继承设置。

## Mock 异步脚本回包前可以取消请求（2026-11-29）

从 `chrome/src/inject/hook-mock-engine.ts` 读响应处理的取消边界。页面钩子解除脚本回调和超时定时器，fetch 随即以调用方的原因拒绝。沙箱稍后交回的结果不参与命中和流程流转。

## 取消或超时的延迟 Mock 保持原流程状态（2026-11-29）

从 `chrome/src/inject/hook-mock-engine.ts` 和 `chrome/src/background/mock-cdp.ts` 读命中上报。fetch 取消和 XHR 终止或超时都保留已有流程及记值，成功交付的响应才触发流转。

## DevTools 和录制同时开启时保留补丁响应（2026-11-29）

`chrome/src/shared/recording.ts` 合并同一请求时优先保留页面收到的 Mock 正文、来源和截断标记。普通请求仍优先采用 HAR 正文。

## Chrome 扩展可在保存前试用提议新增的场景和变体（2026-11-29）

从 `chrome/src/background/mock-tab-service.ts` 读本标签页的集。试用时，场景列表、详情、选择校验和请求编译都读取提议内容。预留集可以直接试，结束后恢复原组合。两条执行路径见 `chrome/e2e/mock-trial.e2e.test.ts`。

## Chrome 扩展执行 omem 的 Mock 集（2026-11-29）

扩展按接口选择变体，授权站点用页面钩子执行，开启 CDP 后改由 Fetch 域接管。同一标签页可切换场景、推进流程、试用提议和采样。复现链接按页面主机与当前连接校验集的可读性。

从 `chrome/src/shared/mock-messages.ts` 读界面契约，`mock-compile.ts` 读选择顺序，`chrome/src/background/mock-sync-service.ts` 读版本和缓存。两条路径及旧规则共存的验证见 `chrome/docs/changes/mock-sets/design.md` 和 `chrome/e2e/mock-sets.e2e.test.ts`。

## Chrome 扩展的 popup 重写、DevTools 面板的新外壳（2026-11-29）

- **popup**：`chrome/src/popup/` 重写，宽 360，只有状态和开关：连接（沿用侧边栏的 `use-omem.ts`）、这一页的报错数（`omem-diag:summary`，点了经 `omem-side:open` 打开侧边栏的 `diagnostic` 页）和“omem 里有 N 项”（只读 `chrome.storage.session` 的「这一页」缓存，不触发查询）、选择四种方式、录制（录制中显示计时和停止）、Mock 总开关、登录态切换（`PopupLoginState.vue`，切换后提示刷新）、设备模拟、CDP 增强。不再引 `panel.css`；`popup.html` 补了 doctype。
- **DevTools 面板**：左栏导航 `panel/components/PanelNav.vue`（网络、Mock、登录态、设备模拟、资源搜索，底部 CDP 增强，manifest 有 options 页时显示管理页入口）；网络页拆成 `NetworkPage.vue`，工具条收进“更多”，详情节标题改中文，删除筛选方案用 `confirmDialog`；登录态（`UserStatePanel.vue`，纯函数 `panel/login-state-view.ts`）和设备模拟从 `shared/components/` 挪到 `panel/components/` 并换新组件。Mock 页是原来的 `MockManagerPanel` 原样放进来（`canCloseMockManager` 改 false）。
- **样式**：面板先引 `shared/ui/base.css`，版式在 `panel/panel-pages.css`；`panel.css` 去掉 `:root` 别名和不再用的规则，剩下的分四块标明谁在用（Mock 页、居中模拟器、资源搜索布局、请求表和详情）。居中模拟器也改为先引 `base.css`。
- **检查**：`scripts/overflow-check.ts` 修了漏报：没有 doctype 的页面在 quirks 模式下 `body.clientWidth` 是视口宽，比视口宽的 body 看起来像在视口边上裁掉，什么都不报。`chrome/scripts/shots.mjs` 加 popup（在线、切换登录态、没连上且在录）和面板各页，溢出检查改严格，只有 Mock 页只报告。e2e 新增 `popup.e2e.test.ts`，`e2e/panel-page.ts` 给真实扩展里的 `panel.html` 补 `chrome.devtools` 替身；原来三个 popup 的 e2e 改名为 `panel-mock`、`panel-user-state`、`panel-device-emulation`。设计与稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 11 节。

## Chrome 扩展的组件、侧边栏的新壳和「这一页」（2026-11-29）

- **组件**：`chrome/src/shared/ui/` 一套组件（按钮、输入、下拉、勾选和开关、分段、页签、胶囊、角标、提示条、对话框、空状态、骨架、列表行、代码块、差异块、单子），token 在 `tokens.css`，和 `web/src/styles.css` 同名同值，`tokens.test.ts` 比对两边。有逻辑的部分（键盘移动、弹层位置、胶囊规则、JSON 着色、差异折叠、对话框还焦点）是纯函数，配单元测试。组件一览 `chrome/src/ui-gallery.html` 不打进扩展。
- **侧边栏**：不再引 `panel.css`。壳从上到下是连接行（空间是行内下拉，「演示」按钮挪到这里）、演示横幅、「这一页」、六格导航（`SideNav.vue`，不到六页按六格宽度靠左排）、当前页；「选择」「录制」两页和连接管理换成新组件，原生控件清零，输入框和按钮固定在底部。
- **这一页**：侧边栏开着时经长连接 `omem-here:side` 告诉后台窗口和连接，`background/context-service.ts` 在当前网页停留 3 秒后查 `POST /api/browser/context`，规范化地址 15 分钟缓存在 `chrome.storage.session`。纯函数在 `shared/page-context.ts`；e2e `chrome/e2e/here.e2e.test.ts` 用假 omem。
- **截图**：`chrome/scripts/shots.mjs` 起假 omem、在 e2e 测试页上真的选元素和录制，截侧边栏 320 / 400 宽各状态和组件一览，用 `scripts/overflow-check.ts` 检查溢出，有就失败（`--report-only` 只报告）。设计和与稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 10、11 节。

## 本人浏览器的服务端通道与审批（2026-11-29）

- **运行与工具**：从 `src/remote/browser-bridge.ts` 看轮询、按页排队与运行取消。`browser-tools.ts` 将本轮提问的标签页作为默认目标。
- **写请求**：从 `browser-bridge-gate.ts` 看在场心跳和审计。审批使用原有操作规则与卡片，按 askId 核销。扩展所需字段在 `docs/v2/browser-extension.md` 第三节。

## Chrome 录制补采状态回包前的首屏 fetch（2026-11-29）

- **修复**：fetch 在新文档状态待确认时也保留正文。fetch / XHR 共用握手队列和录制区间筛选，确认开启才上报，关闭、超时和停止统一清理。
- **上限**：队列合计最多 128 项、等待五秒。fetch 每份预留现有 512 KiB 读取上限，预算合计 4 MiB，最多八份；立即限量读克隆并暂存最多 32K 字符，避免未读 tee 随原响应消费持续积压。XHR 只保留引用和监听。确认关闭后不再 clone。
- **入口**：从 `chrome/src/inject/hook-bodies.ts` 的共用队列读起，边界测试在 `hook-bodies.test.ts`。已开页面的开始消息等桥同步完成；新标签页首屏走同一握手；worker 先恢复持久状态再处理第一条请求。浏览器回归记录见 `chrome/docs/changes/bootstrap-devtools-panel/validation.md`。
- **验证**：无头 Chromium 录制文件连续十次通过，每次 2 项；共用钩子和登录态五文件 17 项通过。驱动等待关闭回包、请求合并和 worker 状态事件；worker 恢复由第一条页面请求触发。驱动在 `chrome/e2e/record-body-browser-commands.ts`，`chrome/scripts/run-e2e.mjs` 支持从仓库根调用。

## Chrome 录制补采开关回包前发出的首屏 XHR（2026-11-29）

- **行为**：区分新文档的状态待确认与后台已确认关闭。XHR 在状态待确认时保留有界元信息及完成监听，确认开启后只采当前连续录制区间内的请求，确认关闭或停止时清理；明确未录时不安装监听。待确认时每页最多跟踪 128 个 XHR，超过五秒清理，不延迟页面请求。
- **区间**：`omem-record:hook-state` 增加 `since`，接着录时更新起点，存入本地录制的 `bodyStartedAt`，worker 重醒后恢复；旧录制沿用 `startedAt`。
- **入口**：从 `chrome/src/inject/hook-bodies.ts` 读起，再看 `page-bridge.ts`、`shared/page-hook-protocol.ts`、`background/recording-service.ts`。单元测试覆盖回包在 send 之后、loadend 前后，以及关闭、区间筛选、数量上限、超时和停止清理；`chrome/e2e/record.e2e.test.ts` 覆盖导航和子标签页解析 HTML 时立即发出的 XHR。

## Chrome 录制在 CDP 关闭时由页面钩子补响应体（2026-11-29）

- **行为**：采集并入现有 fetch / XHR 包装。桥查询被录标签页的开关，开始给已打开页面补注入，停止取消在读正文。fetch 只克隆符合类型的响应，最多读 512 KiB，正文限 32K 字符；SSE、opaque、二进制和五秒未结束流跳过。XHR 在 loadend 采文本 / JSON，Mock 取改写结果。
- **合并**：`source` 增加 `hook`，三来源先后均可合并，DevTools 正文优先；`responseMocked` 留在扩展本地。请求和正文计数同事务保存，worker 醒来按时间索引恢复最近 400 条。桥与后台各校验固定形状、限长 JSON，页面事件只当材料。
- **从这里读**：`chrome/src/inject/page-hook.ts` → `hook-bodies.ts`、`page-bridge.ts` → `chrome/src/background/recording-service.ts`、`recording-network.ts` → `chrome/src/shared/recording.ts`、`recording-store.ts`。omem 只改 `src/remote/import.ts` 的来源枚举，测试 `test/remote-import.test.ts`。
- **验证入口**：新增 hook-bodies、page-bridge、page-hook-protocol、recording-network、recording-service 单元测试；无头 Chromium 的录制、popup-mock、panel-network、pick-and-hook 共 13 项通过；包括解析 HTML 时的首批请求、worker 停止再唤醒、未录零 clone、Mock 和 Initiator。浏览器样本和边界见 `chrome/docs/changes/bootstrap-devtools-panel/validation.md`。

## Chrome 扩展的报错诊断后台和 clips 接口（2026-11-29）

- **页面材料**从 `chrome/src/background/diagnostic-service.ts` 读起。授权页保留最近的异常，失败请求按标签页写 session。侧边栏通过 `omem-diag:` 取数。
- **存成诊断**从 `src/sources/clip-diagnostic.ts` 读起。clips 接口校验并再次遮盖材料，按时间、请求表和出错行渲染，沿用提问、保存原件和演示三种去向；侧边栏页面待接。

## 浏览器 Mock 集由 omem 保存、提议和回退（2026-11-29）

从 `src/mocks/schema.ts` 读模型，从 `src/mocks/http.ts` 和 `docs/v2/browser-extension.md` 第八节看扩展接口。集按空间授权，按站点索引查询。助手的修改先生成可预览的提议，接受后增加一个版本。

页面归属由空间站点和集上的站点确定，首次绑定由本人确认。采样材料重新遮盖后进发起人的空间，助手在该成员自己的对话里接着处理。

## 同一仓库并发取分支避免引用撞锁（2026-11-29）

- **修复**：多个交办同时从同一仓库取分支时，`fetchBranchAsync` 按共享 Git 目录排队。键取 `git rev-parse --git-common-dir`，解析成绝对路径并消除目录别名；读取失败时用仓库目录。主目录和 worktree 共用队列，不同仓库各自执行。
- **超时与重试**：每次 fetch 沿用原超时，失败或超时后后续请求继续。同步和异步 fetch 遇到 `cannot lock ref` 都只重试一次；第二次失败或其他错误按原方式返回。
- **入口与验证**：从 `src/core/git.ts` 的 fetch 函数读起。`test/git-fetch.test.ts` 用本地裸仓库覆盖十次并发、不同克隆隔离、超时恢复、worktree 与目录别名、共享目录读取失败和撞锁重试。

## Chrome 扩展用本地登录站复验用户状态（2026-11-29）

- **捕获和切换**。停用档案可以直接捕获顶层 Web Storage。应用按来源取 `localStorage`，按标签页取 `sessionStorage`。切换成功才写启用标记，刷新或重启后给匹配新文档重装监听。入口 `chrome/src/background/user-state-service.ts`。
- **Cookie 和规则**。保留 host-only、路径和第一方分区。清空按完整身份删除多余项。父域 Cookie 需授权父域。标签页规则保留端口和路径大小写，Cookie 仍由浏览器跨同主机端口共享。从 `chrome/src/background/user-state-cookies.ts` 和 `chrome/src/shared/user-state-profiles.ts` 读起。
- **验证**。本地登录 e2e 核对 A/B 服务端身份、刷新前后账号、两种覆盖方式、同源 iframe、停用和浏览器重启。限制及界面待办见 `chrome/docs/changes/user-state-profiles/validation.md`。

## 浏览器上下文：飞书拒绝缓存参与原件计数和 Wiki 关联（2026-11-29）

- **修复**：成员浏览同地址或同站点时，空间开启 `larkAccess` 或文档设为 `lark-access`，一天内的拒绝缓存会在原件计数和 Wiki 关联前排除该文档。仅引用它的 Wiki 不再由它引出。本人仍可见；允许缓存、过期缓存和权限未知沿用搜索的标题可见行为。
- **查询**：候选按 `(source_id,user_id)` 联合主键关联 `source_access`，命中有效拒绝才按主键读取原件元数据和空间设置；原有 URI、`pageUrl` 和引用索引保持使用。不逐条调用权限工具，不在线请求飞书。
- **从哪里读**：`src/search/browser-context-query.ts` 的候选分类过滤；规则对照 `src/auth/visibility.ts` 的 `sourceVisible`。`test/browser-context.test.ts` 覆盖成员、空间管理者、本人、各类缓存、`pageUrl`、计数、Wiki 关联和索引计划。

## 浏览器上下文：只检索的接口（2026-11-29）

- **行为**：`POST /api/browser/context` 接收页面地址、可选标题和一级标题，返回同地址原件、同站点原件、引用它们的 Wiki、相关页面和记忆、本站录制的启用技能。每组最多五条并带总数；空组省略。接口已做，扩展侧边栏未接，盯住任务暂不返回。
- **权限与隐私**：沿用 `search.use`，再按各类内容的查看权限裁剪；原件受限可见性和成员录制的归属也参与过滤。查询不保存原件、运行或查询诊断。标题检索只走全文，不调模型或插件，超过 800 ms 省略相关组。
- **查询**：地址先遮盖密钥、去追踪参数和普通片段，保留前端路由。URI 和剪藏 `pageUrl` 在读进程里按索引范围找候选；迁移追加 URI 大小写兼容索引、`pageUrl` 表达式索引和录制 target 索引。剪藏笔记现在也保存 `pageUrl`。
- **性能与验证**：真实库只读快照包含 115,382 份原件、1,679,701 个分块。9,213 份原件的最大站点，后续 20 次完整 HTTP 热查询中位数 77.34 ms、P95 78.50 ms；首次启动读进程 265.34 ms，首批热查询中位数 121.87 ms，仍超过 100 ms 目标。类型检查通过，11 个测试文件的 124 个用例通过。测量口径见 `docs/v2/acceptance.md` 的浏览器上下文小节。
- **从哪里读**：`src/search/browser-context.ts` 是调用者权限与超时入口，`browser-context-query.ts` 是原件、Wiki 和技能查询，`browser-context-worker.ts` 核对技能清单，`browser-url.ts` 是纯规范化函数；HTTP 和权限登记在 `src/server/http.ts`、`src/auth/routes.ts`。返回 JSON、字段和网页链接见 `docs/v2/browser-extension.md` 第六期，测试在 `test/browser-context.test.ts`。

## 按完整请求编号读取成功重试的正文（2026-11-29）

- 从 `src/remote/recordings.ts` 的请求选择读起。`read_recording` 和技能的 `recording/requests.md` 都从指定调用取状态、查询参数、正文和对应关系。Worker 在缓存里为每次调用保留限长正文。

## 浏览器录制可以查看参数来源和页面用到的响应字段（2026-11-29）

- **关系计算** 从 `src/remote/correlate.ts` 读起。按原有步骤编号和 2.5 秒窗口识别触发请求。用同页先前收到的 JSON 响应匹配标记和点击文字，用输入、响应和页面地址匹配请求参数。多个候选标“不唯一”。
- **读取和保存** `src/remote/recording-worker.ts` 在首次读取时计算，把结果缓存在已结束录制的 `correlations.json`。`read_recording` 的摘要和请求列表、`save_skill(from_recording)` 的接口附件都从这里取数据。内置 `skill-from-recording` 按参数来源和响应中的成功标志决定如何写步骤。

## Chrome 扩展：omem 的侧边栏拆成壳和页面，「拾取」改叫「选择」，扩展的旧名统一改成 omem（2026-11-29）

- **起因**：本人说「拾取篮」「拾取」太抽象，侧边栏也不该只用来放选中的内容，之后还要加别的页（诊断当前页、回放技能、远程借用的确认、盯住页面、当前页相关的原件和技能）。扩展里还留着最早的名字（DevTools 面板、页面标题、storage 键、消息类型）。
- **壳和页面**：`chrome/src/sidepanel/SidepanelApp.vue` 只管 omem 连接、演示横幅、页面导航和放页面的位置；各页在 `pages.ts` 注册（id、标题、组件、`persistent`、`preferWhenLive`），「选择」页是新的 `PickPanel.vue`（原来堆在壳里），「录制」页 `RecordPanel.vue` 改成 `emit("status", { live })`。导航单独一行，页面多了横向滚动，标签不压窄。上次停的页存 `chrome.storage.local` 的 `omem.sidepanel.view`；打开时的优先级：要求的页 > 正在录制 > 上次停的 > 第一页。
- **打开侧边栏**：消息 `omem-pick:open-basket` 换成 `omem-side:open`（可带 `view`，`src/shared/sidepanel.ts`，后台 `src/background/sidepanel-service.ts`）；要求的页先写进 `chrome.storage.session` 的 `omem.sidepanel.pendingView`（带窗口和时间，15 秒内有效），侧边栏加载时读一次、开着时从 `onChanged` 收到。快捷键命令 `open-pick-basket` 改成 `open-sidepanel`；popup 顶部加「打开侧边栏」，页面工具条的按钮叫「侧边栏」，“已记下”提示里是「去侧边栏看」，都落在「选择」页。
- **改名**：界面、注释和文档里「拾取」改叫「选择」（代码标识符 `pick`、消息前缀 `omem-pick:`、IndexedDB `omem-pick` 不变）；演示对话里的文字从“我指给你看（拾取，…）”改成“我指给你看（页面上选中的内容，…）”，时间线一行是“选中的内容：…”（`src/remote/demos.ts`、`skill-from-demo`）。DevTools 面板、各页面标题、提示文字里扩展最早的名字统一改叫 omem。
- **存储键和消息换名**：`chrome.storage.local` 的键统一是 `omem.<名>`（`omem.mockRules`、`omem.mockGroups`、`omem.filterPresets`、`omem.networkControls`、`omem.cdpMode`、`omem.deviceProfiles`、`omem.userStateProfiles`、`omem.activeUserStateProfileId`、`omem.resourceSearchIgnoredResources` 等）；消息按模块分前缀 `omem-net:`、`omem-mock:`、`omem-resources:`、`omem-user-state:`、`omem-device:`。不迁移：升级后以前存的 Mock 规则、筛选方案、用户状态、设备配置等不会带过来（本人定的，旧数据基本没用）。
- **没验的**：`chrome.sidePanel.open` 要用户手势，从页面工具条和快捷键真正打开侧边栏只能在真实 Chrome 里看。

## 后台任务攒批：复核、聊天整理和做梦不再为零星变化起运行（2026-11-29）

- **起因**：复核新记忆、复核原件标注每小时只要有 1 条就起一次，每次冷启动、重发整份说明；订阅群里隔几分钟一句“收到”，每句跨过 30 秒防抖就整理一次；做梦即使当天什么都没发生，也会因为存量轮查找到相近的老记忆而每晚起一次。
- **改了**：`jobs.ts` 的 `reviewDue`：整点触发时一个空间攒够 `memory.review.minBatch` / `notes.review.minBatch`（默认 10）条，或距上次完成的复核（没有就按最早一条）满 `maxWaitHours`（24）才建运行；“立即运行”不经过定时器（`run-trigger.ts` 的 `firedBySchedule`），不等。两种复核传 `reuseSession`，`agent()` 的复用名单加上 memory-reviewer、note-reviewer、memory-organizer。`scheduleIngest`：追加型聊天从这批最早要读的行算起，不到 `ingest.chatLines`（15）行且不到 `chatChars`（500）字时新建的整理排在 `chatWaitMinutes`（15）分钟后，并入已排队的不提前；攒够了或同批进了别的原件时提前到 30 秒；新参数 `soon` 给规则“优先采集”用。没有按 `note` 判断：各采集路径都带固定的说明文字。dream：先看有没有新记忆、事项、本人发言、不足信号、待合并经验、待提炼目录，都没有就结束，不调 `dreamStockBatch`、不写 `dream_at`；定时触发时还要过 `dream.gate`（10 条记忆或 15 句话，有后三项之一或距上次满 7 天也行）。关注、规则、指标的材料只跟着整理一起看。`dream_at` 改为在确定要整理后写开始时刻。
- **网页**：设置 → 定时任务 展开“复核新记忆”“复核原件标注”“整理记忆与页面”各有门槛；同页新卡“聊天新消息攒一批再整理”。新顶层配置 `ingest` 归“知识”区。
- **测试**：`test/background-gates.test.ts`；`proactive-material` 里“关注有新案例就整理”改为单独有它不整理。

## 没有 origin 的仓库确认交办：落地不了时先同步，接着做的交办沿用落地分支（2026-11-29）

- **起因**：没有 origin 的仓库确认时把工作分支快进合进它切出的分支（`landLocally`）。那个分支先有了别人的提交时，确认照样标成已确认、归还工作区，改动留在工作分支上，提示“合并后再确认”却再也确认不了。另起一次交办接着这条分支做，它没有 `cutFrom`，确认时只说“只在本地”，main 一直不动。
- **改了**：`code-branch.ts` 的 `landingBranch`：没有 `cutFrom` 的已有分支，找本空间里切出这条分支的交办（`newBranch` + `cutFrom`）用它的。`behindLanding` 列出没有 origin、落地分支上有工作分支没有的提交的仓库；`confirmBranchRun` 遇到时 409，不压缩、不推送、不归还。确认卡（`review-chain.ts` 的 `onDoneAnswer`）上点确认时改成对这些仓库 `requestCodeSync`（合并到落地分支），通知“先同步再确认”；同步轮没冲突、检查通过由 `confirmAfterSync` 重出确认卡。
- **测试**：`test/code-land-carry-on.test.ts`。

## 成员的文档移进团队空间不再核对各人的飞书权限；文档自己的“按飞书权限显示”（2026-11-29）

- **起因**：上一节的做法在移之前要每个能读空间的人都用自己的飞书连接核对过能看，团队空间里只读成员多、不少没连飞书，文档几乎移不过去。本人定了：移进空间就是给空间里的人看的。
- **改了**：去掉 `teamMayView` 和 `feishuMayView`，`classify_source` 对成员的文档只查“目标是成员能采集进去的空间”，然后直接移。
- **新增**：`sources.visibility` 第三个值 `lark-access`，文档自己的属性，和空间的 `larkAccess` 用同一套核对（`visibility.ts` 的 `feishuDecides`；`readableSourceIds`、`keptHereIds`、`sandbox-data.ts`、`data/http.ts`、`reach.ts` 几处都认它）。`PUT /api/sources/:id/visibility` 接受它，只对飞书文档；原件页“谁能看”多一项“按飞书权限”。
- **成员的开关**：`settings.larkDocs.teamHomingByAccess`（默认关，账号页“移过去后只给飞书里有权限的人看”，`PUT /api/lark/doc-capture` 的 `teamHomingByAccess`，`GET` 的 `teamHoming.byAccess`）。开着时移过去的文档写 `visibility = 'lark-access'`，`source_moves.detail.byAccess`；只管之后移的。
- **注意**：设了“按飞书权限”的管理者自己也要过核对，没权限就读不到这篇，只有本人不受限；它写出的 Wiki 页跟空间走。
- **没验的**：同上一节。

## 成员的飞书文档归入团队空间（2026-11-29）

- **起因**：成员个人空间里的原件一进来就记成“采集入口指定空间”，不进归属判断；每晚的归位只看本人的个人空间。成员读到的团队文档到不了团队空间，团队用不上。
- **做法**：`src/sources/member-homing.ts`。`prepareArchive` 对成员个人空间里的飞书文档（`promotable`：有 `documentId`、不是 `perReader` 副本），在 `memberHomingOn` 时记 `fallback` + 待判并排进 `archive` 运行；候选带 `member` / `stay` / `allowed`。`classify_source` 改成异步：成员的原件目标是个人空间时当成留下，目标不在成员 `capture.route` 的空间里拒绝，移之前过 `teamMayView`。本人的归档规则不对成员的空间生效。
- **权限核对（当天去掉了，见上一节）**：`visibility.ts` 加 `feishuMayView`（不看空间设置，直接问飞书这个人能不能看，结果留一天；问不了返回 null）。目标空间开了 `larkAccess` 不用核对；没开时每个能读空间的人都要核对通过，否则不移并记原因。
- **开关**：`archive.members`（默认开，规则 → 归档规则 → 从个人空间归位）；成员自己的 `settings.larkDocs.teamHoming`（默认开，账号页，`PUT /api/lark/doc-capture` 的 `teamHoming`，`GET` 在成员有可写团队空间时返回 `teamHoming: { on, active, spaces }`）。
- **以前的文档**：`sweepMemberHoming` 跟在每晚的归位任务后面，把成员空间里没判断过的飞书文档按 `archive.nightly` 交一批。
- **没验的**：真实飞书上的权限核对；真实 archivist 对成员文档的判断。

## 做完的交办同步到目标分支后能再确认（2026-11-29）

- 按修改项推进的交办在工作分支上做完、确认卡已经发出后，本人再让它同步到目标分支（`POST /api/runs/:id/sync` 或“移到目标分支最新提交”）：排上这一轮会撤回原确认卡，而只做 Git 的一轮以“同步完成”结束，不跑检查也不发新卡，确认时又因“当前提交还没有完整的仓库检查依据”被拒，交办卡在那里。没有 origin 的仓库只能快进落地，别的交办先落地时一定会碰上。
- 现在 `code.ts` 的这一轮交给 `code-loop.ts` 的 `confirmAfterSync`：修改项都完成或不做、没有暂停和待处理的补充时，没有冲突就对合并后的提交跑全量检查（`runStageChecks`），通过后沿用上一轮评审、重发“交办完成”确认卡；检查没通过、检查跑不了或同步时解决了冲突（解决没评审过）不发卡，通知里说明怎样接着做。交办没做完时照旧。测试 `test/code-delivery-checks.test.ts`。

## 跟进按干活的时间算预算，停下来也会被叫醒，能判定研究的发现、交给改，等推送的交付合成一问（2026-11-29）

- **起因**：研究的跟进开起来当天就停了。跟进的 8 小时预算是从开跟进起的墙上时间（`workBudgetStop`、研究关卡 `checkStudyGate`），过了以后跟进只能选“这一轮不跑”，研究里修复交办的新一轮被拦“需要本人加预算”；活都停了以后定时检查只看在跑的活，不再叫醒它。评审通过、等本人推送的交付不在跟进的材料里，“交办完成”卡一挂好几天没人提。认不认一条发现、挑哪些去改只有本人能做，跟进没有这两个工具，待判定的发现越攒越多。
- **预算**：`supervisor.ts` 加 `supervisorHours`：跟进自己各轮和它跟的交办、评审、工作运行的运行时长之和，从跟进开始算，研究的试验不算。工作集（`workers`）多认一类：研究里跟进开始以后发起的修复交办（`study_findings.work_id`），从第一轮起算轮数、时长和进展。进度卡写“工作用时”。
- **叫醒**：`supervisorFacts` 分出 `lastProgress`（运行事件、修改项、检查点、研究的试验和发现），`lastChange` 再加流程自己的记账。有活在跑时照旧比上次叫醒；活都停了时比跟进上次交报告（状态里的 `reportedAt`），跟进自己那一轮做的不算，流程记账不算。
- **交付**：`supervisor-report.ts` 的 `deliveriesForOwner` 列本任务的 `review-done` 卡，进跟进的提示和进度卡。askOwner 的问题可以带 `deliveries`（只能是这些卡），第一个选项是确认推送；本人选它时 `confirmDeliveries` 逐个答“确认并推送”，已经单独处理过的跳过，结果写进本人补充。
- **发现**：跟进多了 `read_ledger`、`revise_study_finding`、`queue_study_fixes`、`list_ai_backends`。宿主每轮列研究里待判定、已认可没交给改、排队等改的数。跟进只能动自己跟进的研究、推进中、本轮没交报告；判定只改状态（confirmed / rejected / later）、reason 必填，记成“跟进判定：…”；交给改要跟进的预算没用完。`queue_study_fixes` 加 `ai: { coder?, reviewer? }`，换研究范围的 fixAI（之后的修复都用它）。角色说明加了这几件事和“交办停在轮数预算时授权内用 continue_code_run 续上”。
- **验证**：`test/supervisor-deliveries.test.ts`（交付合成一问、选别的不推、停下来后有进展才叫醒）、`test/supervisor-code.test.ts`（两天没人干活照样能派、并行的各算各的）、`test/studies.test.ts`（跟进只判自己研究的状态、要依据、预算用完不交给改）。没用真实模型跑过跟进的新做法。`test/study-fix.test.ts` 的三条“改后重跑的实际运行配置”在改前的提交上同样失败，不是这次带来的。

## 飞书知识库：读取和整理分开、全天持续读、没读到的页面能看原因和重试；Wiki 目录名用中文（2026-11-29）

- **起因**：常驻服务器上 30 个已归入的知识库读了 2,740 篇、失败 2,410 篇。失败的绝大多数是早先登录失效时逐页记成失败并移出了队列（后来才改成暂停），只留下计数和前 50 条报错，看不到原因也没法重试；读取又被“前面读的还没整理完”卡住，一晚只读得动几个库。
- **读取和整理分开**：`lark-wiki.ts` 的 `handOver` 对整库爬取不再直接 `scheduleIngest`，改调 `deferDigest` 记进 `lark_kb_pending`。`lark-knowledge.ts`：`digestPending`（每晚按 `digestDocs` 分给各库，前一批还在排队的空间不交；本人要的全部交）、`knowledgeNightly`（定时任务 `lark-kb-read` 现在调它：先读一批、再交一批）、`tickKnowledgePace` / `pickForPace`（`readMode: steady`，每分钟的节拍里按间隔读几篇，分给最近一天按权重读得最少的库，固定份额是一天的上限）。读取不再看整理的积压。
- **失败逐篇记**：表 `lark_kb_failures`（空间 + 链接 + 页面 / 子页面列表为键，原因分类 `failureKind`、原文、试过几次、重新排队的时间），读到、已有或不是文档时清掉。`requeueCrawl` 把页面放回队首（读完的爬取重新变成暂停；正在读的拒绝），`retryFailures` 按知识库或全部重试，默认不重试旧版文档和已删除的。`backfillFailures` 启动时给没有 `tracked` 标记的旧爬取补记：走过（seen）、不在队列里、空间里还没有的文档页，原因取爬取自己留下的报错，取不到记“当时没记下原因”。
- **接口和界面**：`POST /api/lark/kb/digest`、`GET /api/lark/kb/:id/failures`、`POST /api/lark/kb/retry`，`PUT /api/lark/kb/settings` 多了 `readMode` / `steady` / `digestDocs`；远程命令 `lark-kb-digest`、`lark-kb-failures`，命令行 `omem lark kb digest` / `failures`。设置从知识库页搬到 设置 → 采集 → 飞书知识库（卡片 `lark-kb`）；知识库页首改成 发现 / 读取 / 整理 / 没读到 四行，各库显示待整理篇数、停住的原因、没读到的清单。两张新表都是本机的，不随拉取走。
- **Wiki 目录**：英文目录名来自角色说明里“目录用英文短横线”的要求，不是代码里的分类。`wiki-planner`、`wiki-organizer`、`ingest` 改成目录名用页面标题的语言、知识库文档写成的页面参照知识库的层级；ingest 任务里知识库文档带上“在知识库《…》的目录：A / B”（原件 meta 的 `wikiPath`）。`organizeNeeds` 多一类 `unnamed`：名字没有中文、下面的页面多数是中文标题、又没有 index 页的目录，整理运行（手动点的，或因散落、太挤自动起的）顺带让 `wiki-organizer` 改名或写 index，单为改名不自动起运行；`buildNav` 给固定路径 `cases` / `people` / `state` 显示中文名（`FOLDER_NAMES`）。
- **没验的**：真实飞书上的全天持续读和重试；真实模型按新说明给目录改名的效果。

## 删交办索引不再卡住主线程；备份失败经别的设备发到飞书（2026-11-29）

- **起因**：常驻服务器的服务日志里，确认交办（`POST /api/asks/:id/answer`）时“事件循环卡了”187 秒、97 秒，清理过期索引时 112 秒，每条 `delete from chunks where source_id = ?` 0.4 秒。是 `dropWorktreeSpace` 在一个调用里逐个 `purgeSource` 整个 `wt-` / `br-` 空间（插件仓库的交办几千个文件）。那台库大、有向量，页面不在缓存里时每份原件的删除都要读盘；本机 SSD 上同样的删除 30 份只要 19 毫秒，所以只改成批量语句不够。
- **改法**：`store.ts` 加 `purgeSources(app, ids, budgetMs)`（一个事务删到时间用完）。`dropWorktreeSpace` 返回 Promise、不会 reject：清掉成员和关联，设置换成 `{ repo, base, dropping }`，当场删 150 毫秒，没删完的每 10 毫秒再来一批，删完删空间；同一个空间再调用拿到同一个 Promise。`expireOverlays` 把带 `dropping` 的当作要删（重启后接着删），`sweepWorktreeSpaces` 跳过它，`codeIndexView` 不列它；`indexBranch` 重建同一分支时设置被覆盖，删除随之停下。`indexFiles` 的写入和删旧也每 150 毫秒让一次。调用处都是 `void`，命令行 `--drop` 等它删完。测试钩子 `setIndexSliceForTests`。
- **备份通知**：`notify.ts` 加 `setPushChannel(app, name, live)` / `pushesToOwner(app)`，主飞书机器人登记 `lark`。备份通知在这台推不出去时 `tellElsewhere` 依次问被备份的设备（连不上时跳过）和其他配对设备的远程命令 `backup-alert`（`from`、`title`、`body`，只通知本人，返回 `pushed`）。
- **没改**：日志里另外几处长卡顿不是这件事：更新命令前后约 50 秒（`POST /api/peer/exec`，接着就重启）、确认推送时同步的 `git fetch` / `git push` 约 18 秒、`scan` 的一条查询约 19 秒。

## 没有会话的提问变成通知时，点开就是能回答的页面（2026-11-29）

- 命令审批这类没有会话的提问，宿主发成通知，原来正文是给聊天渠道写的“回复‘批准’或‘拒绝 + 理由’”，链接却是首页（只有带表单的才去 `#/ui/<id>`），网页通知里既没按钮也没输入框。现在 `asks.ts` 的通知一律链到 `#/ui/<id>`（那里用 AskCard 回答，审批可写理由），正文用新的 `askNotice`：问题、选项和“打开这条通知……”，不再叫人回复。测试 `test/asks.test.ts`。

## GitHub 的日常开发工具、插件工具分组和补授权（2026-11-29）

- **工具**：`plugins/github/` 拆成 `api.ts`（调用、错误、`issueRef` / `repoRef`、功能表）、`access.ts`（`accessProblem`）、`checks.ts`（`commitChecks`、`verdictOf`，PR 对象的“检查”也用它）、`actions.ts`（`failedRunSummary`、日志的 302 和裁剪）、`read-tools.ts` / `write-tools.ts` / `ci-tools.ts`；`server.ts` 只做登记。共 25 个 `github_*` 工具，分进 `github`、`github-write`、`github-ci` 三组（`TOOL_GROUPS` 里先留空的静态条目，`doc: "github"`），合并仍在 `object-actions`，多了 `title` / `message` / `sha` / `delete_branch`。主助手 `tools:` 加了三组。说明页 `skills/omem/references/github.md`。
- **插件工具的 `group` 和 `rung`**（`src/plugins/types.ts`）：`group` 是插件 id 或 `<id>-<用途>`，不能占已经有别的工具的组；`registry.ts` 的 `groupTools` 按组填、记在 `LoadedPlugin.groups`，`releaseGroups` 卸载时清空（有 `doc` 的留空条目）或移除；隔离进程的工具声明同样带这两项。`rung` 由 `seedActionRungs(app, plugin, declared)` 种一次，和对象动作共用 kv `object_action_rung:<工具>`。GitHub 的合并、关闭、删分支、发布、删发布、手动触发、提交评审是 ask，取消运行是 report。
- **审计**：`withObjectActions` 多一个参数，内置插件的 `write` 工具（不是对象动作的）每次调用写 `plugin.tool.write`（`auditArgs` 只留短参数，正文记长度）。
- **补授权**：`connect-wait.ts` 的 `needConnection` 带 `provider`（默认飞书，飞书的文字和测试不变），等待记录按 provider 分；`connectionGranted` 对非飞书的 provider 也让本人接着做；新增 `needOutsideAccess`（只发平台页面，不登记）。插件上下文 `ctx.needAccess`（`registry.ts` 的 `asPlugin`，校验 provider 存在、link 是 https）。登录页对只能连接的平台（`connect-github`）从 `/api/auth/connections` 取功能，补授权的勾选照样出现。
- GitHub 平台包的功能改成：读公开仓库、读私有仓库、写：PR、issue、合并和 Actions（id 仍是 `merge`）、改工作流文件（`workflow`）、组织和团队（`read:org`）。补授权的链接带上已经有的功能。
## 推送后盯 CI，没过交回同一次交办接着修（2026-11-29）

**起因**：交办确认推送后就结束了，没有人看这个提交的 CI。GitHub 上的仓库推上去以后，CI 没过要本人自己发现再交办一次。

**改了什么**：

- **通用的 CI 提供者**：SDK 加 `CiProvider`（`match(remoteUrl)` 返回仓库键，`status(ctx, { repo, sha, branch })` 返回总状态、各项检查和失败摘要 `{ summary, signature, cause }`），`api.ciProvider`、清单 `permissions.ciProvider`；只在进程内运行。GitHub 插件的实现在 `plugins/github/ci.ts`：认 https、scp 式和 `ssh://` 三种远端，check runs 和 commit statuses 合起来判断（全是 skipped / neutral 算通过，没有检查时看排队的工作流），失败时读失败的 Actions 任务日志（302 的地址用宿主 fetch、不带令牌），去掉时间戳和颜色，每个任务留失败步骤附近和末尾，总长约 12,000 字符；取消、超时、起不来、网络错误、缺密钥算 `infra`。
- **宿主盯**（`src/agents/code-ci.ts`，表 `ci_watches`，不进同步）：确认推送、先推送验证、研究推送、接收目录手动推送之后建 watch；同一提交不重复，同一交办同一仓库同一分支是一条线（`lineage`），新推送取代旧的。每 30 秒看到点的四个，退避到 5 分钟，出错指数退避到 15 分钟；没检查 10 分钟记“没有 CI”，三小时没结果放弃并通知；重启后表里的接着盯。结果写进那一轮的运行事件和交办根运行的 `output.ci`。
- **没过怎么办**（`agents.codeCi`）：交办开着就加修改项（`ownerNote`，`by: "supervisor"`），已确认就在同一分支发起“修 CI：原标题”（`ciOf`、`ciLineage`，沿用 AI 和评审档位，该分支已有开着的交办时加到它上面）；像环境问题、同一签名修过还失败、到了 `maxFixRounds` 时出卡片“再修一轮 / 我自己处理”。手动推送的只通知。`redeliver: auto` 在交办完成出确认卡后，对 CI 修复的接续交办自动确认推送、对本人推送过的开着的交办自动再推送，失败留卡片。发起修复、自动推送、放弃都记审计。
- **入口**：工具 `code_ci`（status / recheck / stop / fix，`git` 组，受限运行的禁用清单里都加了）、`GET/POST /api/runs/:id/ci`、运行页分支栏的 CI 一行和“重新检查”、设置 → 推进工作 → 推送后盯 CI。

**没验**：没连真实 GitHub 仓库、没用真实交办跑过；自动再推送只测了条件和失败的路，没测成功推送。

## 托管运行的视图不放在 HOME 里（2026-11-29）

- 合并“沙箱运行跨重启”后，托管运行的沙箱目录（层的 pid 链接、两个 FUSE 视图）放在 `<数据目录>/agent-hosts/<id>.sandbox`。数据目录在 HOME 里时，HOME 下就挂着 FUSE；沙箱在无特权用户命名空间里把 HOME 挂成 overlay，内核拒绝下层里带挂载点的目录（`Can't make overlay mount … Invalid argument`），所有进沙箱的运行都起不来。`hosted.ts` 新增 `hostedSandboxRoot`：数据目录在 HOME 里时放到 `/tmp/omem-hosts-<uid>/<数据目录摘要>/`（本账号私有，不是就报错），否则仍在 `agent-hosts/`；`sweepAgentHosts` 两处都扫。`test/hosted-sandbox.test.ts` 加了数据目录在 HOME 里的一例，并在视图挂着时另起一个沙箱运行。

## 命令审批卡片显示完整调用，插件判定可选“以后不再审批”（2026-11-29）

- 原来插件判定（`judge`）的命令，卡片上的命令行用的是规则匹配到的子命令，判定类规则没有子命令，于是只剩程序名和参数摘要，审批人看不到在调什么。现在 `gateOperation` 把 `shownArgv(op.argv)`（`src/agents/command-args.ts`：沿用 `remote/redact.ts` 的敏感名，再加 jwt、accesskey 等；参数、请求头、赋值、JSON、地址、JWT、像密钥的长串）放进授权上下文的 `shown`，网页问题、飞书卡片、`command.ask` / `command.approve` 运行事件和唤醒提示都用它；有 `shown` 时不再显示参数摘要。
- 判定新增 `remember: { setting, value, label? }`（`credentials.ts` 的 schema、SDK 的 `CommandVerdict`）。卡片在“只这一次”“本轮对同一对象放行”之后加“以后不再审批”，`rememberChoice` 记它的序号，飞书按钮的值按序号对应 approve / run / always。选它：本次按 once 放行，`rememberJudged` 用 `withEntry` 把 value 加进被判定者的插件文字设置（`savePluginSettings`），写审计 `operation.remember`；失败只记运行事件。审批人或本人才能选。

## 规则以成员身份运行：任何同意过的成员、为成员做（2026-11-29）

- **不用列名**：Agent 动作的 `runAsAnyone`（只有本人能打开）不预先问人；运行第一次 `act_as` 某人（id、飞书 open_id 或唯一的名字）时私聊发同意卡片并跳过他，问过的人进规则页名单。`src/rules/run-as.ts` 的 `switchIdentity`、`runAsOf`、`syncRunAs`。
- **为谁做**：`runAsFor: member` 时换成谁就为谁做：工具调用的空间按他收窄（`callTool`），`operationWho` 的调用者是他（命令规则和 `approver: caller`），`notify` 发给他，插件工具看到的调用者是他（`asActing`）。默认仍是借登录给本人汇总，原有用法不变。换人状态放到 `src/rules/acting.ts`（`actingMember` 只管登录，`actingFor` 管为谁做）。
- **插件和静默动作**：插件 `ctx.runAs()` 返回名单、状态、`usable` 和主机器人下的 open_id（隔离插件经 `runAs` 调用）；工具可标 `members: true` 给成员用；`PUT /api/plugins/:id/settings` 改为人人改自己的值。静默排查的 Agent 动作也带上 `runAs`、`runAsAnyone`、`runAsFor` 和说明。规则页加了两个勾选项。凭据的 `ctx.userSettings` 是这个人自己的插件设置值（命令判定时就是调用者的），`ctx.settings` 仍是本人的全局配置。`test/rule-run-as-member.test.ts`。[以成员的身份运行](../../../docs/v2/rules.md)

## Linux 本人沙箱随托管轮次接回（2026-11-29）

- **断线后继续读写**：HOME 层的 `run/pid` 链到持有者文件，初值为 omem PID。宿主在起 Agent 前持锁将文件原子替换为宿主 PID。FUSE 在独立会话中运行，不监视宿主 PID，直到显式卸载。
- **正常退出与强杀**：Agent 正常退出时，宿主合回层并卸载视图。无论连接是否还在，非空收尾提示都以 JSON `{runId,text}` 写入 `agent-hosts/<id>.status`；omem 接回后处理退出或扫描时记入运行的 `status`，退出帧格式照旧。启动和每分钟扫描只回收持有者 PID 已消失的资源，卸载遗留视图并丢弃未合回的层。新开层时也会回收死 PID 的层。
- **验收与入口**：`test/hosted-sandbox.test.ts` 在本机 Linux 的临时 HOME/store 用真实挂载验证了接回后退出、断线期间退出和宿主被 `SIGKILL`。交接与回收见 `scripts/sandbox-lifecycle.py`，状态读写见 `src/agents/agent-host.ts`、`src/agents/hosted.ts`。[重启保持](../../../docs/v2/restart-hold.md) · [日常沙箱](../../../docs/v2/sandbox-everyday.md) · [三条验收用例](../../../docs/v2/acceptance.md#linux-本人沙箱)。

## 受保护的命令装在数据目录里时，沙箱运行起不来（2026-11-29）

- 数据目录在 HOME 里、本人运行进沙箱（数据只读视图）时，`commandMounts` 要把受保护命令的真实程序换成包装脚本，那个程序如果装在数据目录里（例如工具管理器装在 `<数据目录>/service/tools/…` 的桌面工具），只读视图里没有这个文件，bubblewrap 建不了挂载点，报 “Can't mkdir parents … Read-only file system”，所有后端都在开始前失败。`spawn.ts` 现在先算出命令的挂载，把落在数据目录里的目标（`command-mounts.ts` 的 `mountTargets`）一起交给 `openDataView`，视图给它们留空的挂载点（不可读）。测试：`test/sandbox-data.test.ts`“受保护的命令装在数据目录里时…”（Linux）、`test/own-sandbox.test.ts`。

## 跟进研究时补跑的试验能记进研究；方案等本人确认时进度卡写明（2026-11-29）

**起因**：一项研究的跟进在第 36 轮决定不再开新题目，转去整理结果。最后三次试验（重跑一个被挡住的样本、两个真实项目）是它用 `run_agent` 派的普通运行，不算研究的试验。跟进没有写研究记录的工具，小结只认研究自己的试验，它只好发卡请本人“恢复原小结”，这件事本人做不到。另一项研究里，两次交办写好方案、发卡等本人确认后停了五个多小时，进度卡一直写“按计划推进”。

**改了什么**：

- **`record_follow_trial`**（跟进角色专用，在 `supervise` 分组，`ROLE_TOOLS`）：把本长任务里派出、已经结束的 `agent` 运行记成研究的试验，带对象、检查、结果和摘要（摘要末尾加“跟进补跑，运行 r…”，`run_id` 指向那次运行）。试验归到研究最近的方向（先找进行中的，再找做完的，都没有就用最后一个），轮次是当前轮。这一轮的小结已经写完或跳过时，宿主以 `supervisor` 身份重开小结，原因写明补记的试验、要求只归并新的。小结正在写、但已经读过研究记录（`read_ledger` 时宿主在它的运行上记下 `ledgerReadAt`）时再记的试验，会让小结重新开始；还没读的照常等它读。没结束的运行、别的长任务的运行、已经记过的运行都拒绝。实现在 `src/studies/service.ts` 的 `recordFollowTrial`。
- **等你确认的方案**：`plansForOwner`（`src/agents/supervisor-report.ts`）找出待答的 `design-confirm` 卡里属于这件长任务的交办（按 `longTaskForRun`），进度卡多一段“等你确认的方案”，带方案链接。方案卡发出和方案被确认或退回时，`src/designs/work.ts` 当场刷新进度卡；跟进下一轮的材料里也多一段“等本人确认的方案”。
- **角色说明**：跟进研究时计划外的试验派出后，读报告核实，再用 `record_follow_trial` 记进研究。

**没验**：没用真实模型跑过；重开的小结在真实研究里是不是只归并新的试验，要看下一次。

## 拉取设备快照能断点续传，备份连续失败会提醒并拉长重试间隔（2026-11-29）

**起因**：一台 Windows 电脑每晚经中间设备备份常驻服务器，连续两周没成功，状态里先后是 `Invalid empty pathname`、“aborted due to timeout”、“terminated”。查到的是几件事叠在一起：

- **Windows 上解包失败**：`untar` 调的 `tar` 在服务进程里解析到系统自带的 bsdtar，它把没有 pax 名字的 tar 头按系统代码页读。Linux 上打的包里文件名是 UTF-8：中文名的页面在 GBK 下要么变成别的字，要么字节数凑不成合法字符，报 `Invalid empty pathname`，整次拉取失败。知识库里出现一个三个汉字的目录之后，每次传完都倒在这一步。
- **某一批附件永远拿不到**：`@fastify/compress` 会看流的前几个字节判断“是不是已经压缩过”，前两个字节像 zlib 头（RFC 1950）就原样放行，但 `Content-Encoding: gzip` 已经写上，对面按 gzip 解就报 `incorrect header check`，转发的那台再回 500。tar 流以第一个文件名开头，十六进制文件名里恰好 `80` 这一对满足条件：哪一批附件的第一个名字以 `80` 开头，这一批每次重试都失败，整次拉取跟着失败。缺的附件一多（两周攒了 3.9 万个，78 批）就容易撞上。
- **快照一次传不完就全部作废**：`GET /api/peer/snapshot` 每次请求现做一份、整份流式发出。中间设备转发一次请求总共只给 15 分钟（`/api/peers/:id/*` 的 `AbortSignal.timeout` 连响应体一起算）；常驻那台的主线程被成批的同步 SQL 卡住一两分钟时流就停住；中间设备是台空闲就睡眠的笔记本，睡着后只在收到网络包时醒十秒，中间一睡几分钟，转发的连接就断了。任何一种发生，已收到的几个 GB 全丢。
- **越失败越大**：`pull_since:<设备>` 只在成功后前移，两周的原件和运行事件攒到快照里，数据库部分从几百 MB 涨到 3.3 GB，更传不完。
- **攒大了合并时内存不够**：`prepareData` 改写引用时把每张表整张读进内存（`all`）。两周的 `run_events` 是 218 万行、1.2 GB 文本，进程涨到 2 GB 以上后崩溃，传完、解完也合不进去。
- **两份原件被认成一份**：对方把一份原件搬去别的空间后，原地址上又来了一份新的（两周里有 35 处）。`prepareData` 按“空间 + 地址”找本机对应的原件时，把新来的认成了本机还留在原地的旧的那份，旧的那份又按 id 认到自己：两份映射到同一个本机 id，`source_routes` 这种一份原件一行的表报 `UNIQUE constraint failed`。
- **合并里有一条查询每行扫一遍整张表**：2026-11-15 给合并加的“同一个 `sync_key` 本机已有就不再取”是 `not exists(select 1 from main.<表> k where k.sync_key = x.sync_key)`，而 `sync_key` 上的索引是带条件的（`where sync_key != ''`），这样写用不上它。三十万条飞书消息对十九万行，一次合并要跑一天以上。这是上次成功之后第二天加的，从那以后没有一次合并能跑完。
- **准备阶段也有一处每行扫整表**：整数主键的表（`memory_recalls`、`item_events` 等九张）逐行到本机库里找对应的行，写成一条 `sync_key = ? or sync_key = (配对过的) or 自然键` 的语句，带了 `or` 一个索引都用不上。本机 `memory_recalls` 补到十五万行后，十五万行对十五万行，一次备份光这一步就要几个小时。
- **失败后每 20 分钟重试**：每次都让对方重新生成整份快照，对方磁盘和主线程跟着变慢。
- **提醒没人看到**：三天一次的通知只进了备份那台设备自己的站内通知，那台没有推送渠道。

**改法**：

- **解包时告诉 bsdtar 文件名是 UTF-8**（`pull-transfer.ts` 的 `tarReading`）：`tar --version` 认出 bsdtar 就给列目录和解包都加 `--options hdrcharset=UTF-8`；GNU tar 不用。这一条只改拉取方，对方不用更新就生效。
- **对方把快照留在磁盘上**（`src/core/pull-held.ts`）：`POST /api/peer/snapshot` 开始生成并返回 id，`GET /api/peer/snapshot/:id` 看状态和大小，`GET /api/peer/snapshot/:id/data` 按 `Range` 取字节，`DELETE` 用完删除。文件放在数据目录的 `tmp/pull-held/<id>/`，tar 直接写文件，不经过服务进程；半小时没人问就删，最多留两份，服务启动时清掉上一个进程留下的。只有本人令牌能用，四个路由登记在 `settings-sections.ts` 的 `node` 一组。
- **拉取方分块取**（`pull-transfer.ts` 的 `fetchHeldSnapshot`）：每块 32 MB，一块中途断了从已写到的字节接着要，不从头来；等待从 5 秒翻倍到 1 分钟，连续 15 分钟一个字节都没收到才放弃（`FetchOptions.stallMs`）。对方重启丢了快照（404）就重新要一份，最多三次。对方是旧版本（`POST` 返回 404 / 405）时退回原来的整份流式下载。中间设备只转发，不用更新：它本来就透传 `Range` 和 `Content-Range`。
- **附件列表和每批附件**同样按“15 分钟内没成功才放弃”重试（`patiently`），原来是 5 秒、10 秒各试一次。
- **归档不再经过响应压缩**：`GET /api/peer/snapshot`、`GET /api/peer/snapshot/:id/data`、`POST /api/peer/files` 三个路由加 `compress: false`；转发路由（`/api/peers/:id/*`）对不是文本、JSON、脚本的响应设 `x-no-compression`，网页文件照常压缩。
- **拉取方自己也绕开**（对方和中间设备没更新时同样有效）：`fileBatches` 排每批附件时，第一个名字不取前两个字节像 zlib 头的（`readsAsZlib`），缺的全是这种名字时拿一个本机已有的文件排在最前；分块取快照时每块从已收到的、不可能是 zlib 或 gzip 头的那个字节开始要（往回退一到几个字节，重复的部分原样覆盖）。
- **合并按页读大表**（`pull-data.ts` 的 `paged`）：改写引用和评审发现编号的两处循环按 rowid 每次取两千行，读一页改一页。
- **按地址认原件时排除对方自己还留着的**（`prepareData` 的 `find`）：本机那份的 id 对方也有（在快照的 `sources` 或 `pull_source_keys` 里），它就是对方的那一份，不拿来顶替对方的另一份。`mergeLibrary` 先执行“跟着对方换空间”再写原件，旧的先腾出地址；地址上仍有本机另一份原件的，跳过这一份并在日志里说，不让整次拉取失败。
- **按 `sync_key` 去重走索引**（`pull.ts` 的 `knownBySyncKey`）：子查询里补上 `k.sync_key != ''`，查询计划从 `SCAN k` 变成 `SEARCH k USING COVERING INDEX`。
- **整数主键的表分三步找对应行**（`prepareData`）：先按 `sync_key`（带 `!= ''`，走那条带条件的索引），再按以前配对过的，最后按自然键，各是一条走索引的语句，语句每张表只准备一次。
- **备份的状态多记 `fails`**（`peer-backup.ts`）：连得上但拉取失败的连续次数。满 3 次通知一次（之前只按“3 天没成功”），之后仍是每 3 天一次；失败后的重试间隔按 20 分钟翻倍，最久 6 小时（`backupHoldOff`），手动 `--now` 不受限。只是连不上时照旧每 20 分钟看一眼。备份目录 `.pull-tmp` 里一天以前的 `omem-pull-*`（拉到一半被杀掉的进程留下的半份快照，每份几个 GB）在下一次拉取前删掉。

**没改的**：通知仍只发在备份那台设备上（`notify`）；那台没有机器人或通知出口时还是只在它的站内通知里。跨设备转发提醒会让一台设备能在另一台上给本人发消息，和 `PEER_DENY` 不让别的设备调 `notify` 的约定相冲，留给本人定。跨进程的续传（上一次进程留下的半份文件下次接着用）没做：一次拉取之内能续就够用。

测试：`test/pull-resume.test.ts`（两个节点之间放一个会掐断响应的转发器：每块传 100 KB 就断，下一块从断点开始；15 分钟换成 300 ms 验证放弃；对方丢了快照重新要；旧版本对方走整份下载；`Range` / 416 / 最多两份 / 半小时清理；`fileBatches` 的排法）、`test/peers.test.ts`（名字以 `80` 开头的附件经中间节点取回来是原样的 tar）、`test/pull-incremental.test.ts`（4500 条运行事件跨页改写引用；对方搬走一份、原地址来一份新的，两份都在各自的空间；`knownBySyncKey` 的查询计划走索引）、`test/pull-untar.test.ts`（手工拼一个只有 UTF-8 文件名的 tar 头，默认的 tar 和 Windows 自带的 tar 都要解出中文名）、`test/peer-backup.test.ts`（连续三次失败通知一次、重试间隔、成功后清零）。

## 沙箱卡片：主目录的层、登记命令，HTTP 规则的来源（2026-11-29）

- `web/src/components/SandboxSettings.vue`：新行“主目录的改动”读 `GET /api/security/sandbox` 的 `overlay` 和 `layers`，每层按人列出大小（`lib/sandbox.ts` 的 `layerRows`、`fmtBytes`，成员名字取 `/api/users`），“清空”确认后调 `DELETE /api/security/sandbox/layers/:identity`；`overlay.ok` 为假时写原因。卡片说明和 `/tmp` 那行改成写时复制、按这件事保留之后的说法。
- 新组件 `ProtectedCommands.vue`（放在同一卡片“你登记的命令”）：读写 `/api/security/protected-commands`，整份保存；表单的格式检查在 `lib/protected-commands.ts`（`parseCommand`：`~/` 去掉、拆词去重、名字和变量名格式、不收 `OMEM_`），服务端的拒绝留在表单下；403（本机直接打开、不是本人登录）只说明，不给重试。
- `OperationRulesSettings.vue`：HTTP 规则多一个“请求来自”（任何来源 / Agent 直接发的 / 执行器里的命令 / 浏览器里的），对应 `match.source`。文档截图 `settings-sandbox` 带上示例的层和登记命令。

## 已信任的插件也刷新自己播种的技能（2026-11-29）

- `src/plugins/registry.ts` 的 `seedSkills`：原来只有内置插件刷新技能库里自己播种、没被改过的副本（`canUpdateSeededSkill`，按技能库 Git 记录里 `omem: add/update skills of plugin <id>: …` 那次的内容逐文件比），数据目录和链接的插件只补缺，插件里的技能改了也到不了技能库。现在信任状态是 `trusted`（含永久信任、按目录信任的链接插件）的也刷新；`changed` / `required` 和不带代码的场景包仍只补缺（信任的代码指纹覆盖 `skills/`）。
- 技能库里同名、但不是这个插件播种的副本不刷新：要让它跟随插件，整目录移出后重新加载插件补进来。测试 `test/plugin-dev.test.ts`“技能：没信任时只补缺…”。

## 精简每次运行的说明：经验过门槛，技能说明按相关度带（2026-11-29）

起因是常驻服务器上最近 800 次运行的 `prompt` 事件：几乎每个后台角色都固定带 8 条共享经验和约 2,700 字的技能目录（会话摘要的角色说明只有 366 字），主助手的技能目录约 8,800 字，其中每行有 80 多字是技能文件的路径。

- **经验过门槛**：`runner.ts` 的 `taskLessons` 原来按余弦取前 8 条共享偏好与经验、前 12 条自身经验，只要求余弦大于 0，所以总是取满。现在还要过 `memory.lessonFloor`（默认 0.55，比被动召回的 0.60 低一档：按 `docs/v2/evaluation.md` 的校准，0.55 留下约九成相关的）。自身经验 12 条以内仍然全带；没有向量时仍取最新的。
- **经验带编号**：说明里的经验行写成 `- 经验 mem:<id>（主题）：内容`，末尾一句说明用到了照常引用、不对就用编号更正。以前这些行没有编号，召回统计里 `via = lesson` 的“用到”只能是 0。偏好不带编号。运行页“偏好与经验 N 条”改成数行，不再把目录提示算进去。
- **技能行不带路径**：`skillIndex` 每行只有“名字：说明”。技能有附带文件时，`read_skill` 的结果写出它所在的目录。
- **技能说明按相关度带**（`src/agents/skill-suggest.ts`）：每个可用技能的“名字：说明”算一次向量，按文本哈希存在 `<数据目录>/cache/skill-vectors.json`（换向量模型后重算），后台补齐。`skillSuggestReady` 为真（开关开着、有向量模型、每个技能都有向量）时，`prepareRun` 让技能目录只列名字、分组只列“组名「标题」N 个”（主助手改用角色自己挂的技能作为带说明的那几个），并在 `PreparedRun.skillSuggest` 里留下已经带了说明的技能。任务运行（`runRole`）和对话每一轮（`sessions.ts` 的 `skillsForTurn`）用任务或消息的向量取余弦过 `agents.skillSuggest.threshold`（默认 0.55）的前 `limit`（默认 4）个，作为“可能用得上的技能”附在消息后面；对话里给过的记在 `skillSeen`，不重复。复盘的回放轮次不参与。
- **还要比别的技能明显更近**：上线后看到，技能有几百个、向量模型又整体打分偏高（bge-m3）时，任何一段文字都能找到 4 个过了 0.55 的技能，每次都带满。现在除了过门槛，分数还要比全部技能对这段文字的平均分高出 `agents.skillSuggest.standout` 个标准差（默认 3.5，设置卡片里“要比别的技能明显更近”）；技能少于 30 个时没有分布可比，只看门槛。常驻服务器上 393 个技能的实测：平均分 0.44–0.49、标准差约 0.04，前几名在 0.57–0.63；按 3 个标准差时 5 次里带了 0–2 个，其中刚过线（3.0–3.4）的两个并不相关，相关的那个是 4.0。附带的每条说明截到 120 字。每次算出来的结果记成运行的 `skills` 事件（技能总数、平均分、标准差、前 6 名的分数和是否带上），用来对照和调门槛。
- **没有条件时的退路**：没有向量模型、向量还没算完、插件向量提供者不能看本人的个人空间、或 `agents.skillSuggest.enabled` 关着时，目录是原来的写法（只是没有路径）。
- **设置入口**：设置 → 检索与记忆 多一张“每次运行带上的经验和技能”卡片（`web/src/views/settings/Search.vue`，`#set-run-context`）：`memory.lessonFloor`、`agents.skillSuggest` 的开关、门槛和个数、`agents.promptLog` 的开关和天数。`agents` 下这两个子键单独提交，不带整个 `agents` 对象。
- 没验的：门槛没在真实的技能说明上校准，没用真实模型看过“只有名字时会不会漏用技能”。上线后先在“看提示词”里对照。

## 运行页能看提示词原文，Agent 页列表分组和搜索（2026-11-29）

- **看提示词**：`sessionPrompt` 发出的 `prompt` 事件带上这一轮的说明和消息原文，`addRunEvent` 落库前把原文交给 `src/agents/prompt-log.ts`：按内容的 sha256 前 32 位存成 `<数据目录>/prompt-log/<前两位>/<哈希>.gz`，事件里只留 `kept: { system, message }` 两个哈希。同一份说明（后台角色几分钟跑一次）只有一个文件，再用到时刷新修改时间；超过 `agents.promptLog.days`（默认 14）没用到的由 `main.ts` 每小时清一次；单条超过 40 万字截断。这些文件只在本机，不进拉取和备份。
- **接口和页面**：`GET /api/runs/:id/prompts/:seq` 返回 `{ via, systemSent, system, message, kept, expired, days }`，只给本人和这次运行为之工作的人（说明里带着那个人的偏好和经验）；`GET /api/runs/:id` 的 `can.prompts` 告诉页面能不能看。运行页和编码交办页“上下文”卡每个角色一行有“看提示词”（`web/src/components/PromptViewer.vue`）：说明和消息按 `#` / `##` 标题分节，列字数和占比，可搜、可看原文。接上原会话的轮次没有再发说明，存的是当时一个新会话会收到的那份，页面写明。
- **Agent 页分组**：内置角色按用途分七组，定义在 `src/core/config.ts` 的 `roleGroups`（新增角色要放进一组，`test/role-groups.test.ts` 检查每个角色恰好在一组），`GET /api/roles` 按组的顺序返回并带 `group`。档案 frontmatter 加 `group`（最多 24 字，本人自己的分组，`save_agent` 也能写），只决定列表怎么排，不进提示词、不影响选型。
- **搜索**：列表顶上的搜索框按名字、用途、分组名筛档案和内置角色，搜索时各组都展开；技能标签下按名字、说明、用途、分组名筛，结果跨分组平铺。折叠状态记在浏览器的 `localStorage`（`omem.agents.groups`）。

## 豆包 CLI 跟随角色的“完全访问”（2026-11-29）

本人自己的运行里，Agent 页给角色开了“完全访问”时，豆包 CLI 也用 `--permission-mode always_allow`。以前只有会写的角色和本人沙箱里的 `sandboxed` 轮次才这样，巡检这类不写文件的后台角色即使开了完全访问仍是 `ask_risky`，遇到风险操作会在本人的豆包客户端里弹确认。访客的轮次照旧用 `ask_risky`。`src/agents/own-sandbox.ts` 的 `runAccess`，测试 `test/full-access.test.ts`。
