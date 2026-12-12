# 观察页面上的一块

扩展读取本人选中的元素，用同一浏览器里的页面状态做比对。omem 登记任务、接收变化和检查状态，由规则决定是否通知。

## 任务与检查

| 情况 | 扩展行为 |
| --- | --- |
| 新建 | 用「选择」提供的元素上下文定位到原页，读取初始基线，等 omem 登记成功后写入 `omem.watch.tasks` |
| 到期 | 一个每分钟的闹钟挑最早到期的三项，其余下次再挑。间隔默认 20 分钟，可设 5–1440 分钟 |
| 已开页面 | 按「这一页」的地址规则比对，忽略普通片段和追踪参数，保留 `#/…` 路由；后台导航保留原路径的斜杠；跳过无痕标签页 |
| 已关页面 | `skip` 跳过；`open_background` 同时只开一个非活动标签页，等加载完成和目标出现，总共最多等 15 秒，随后关闭 |
| 缺站点权限 | 显示「没权限」，等本人主动授权，不累计找不到的次数。启动检查和高亮都沿用原有站点权限 |
| 找不到 | 显示「找不到」及原因。跳到另一主机也计一次，提示可能需要登录。连续三次失效，需重新选择 |
| 暂停 | 定时跳过；可用「立刻查一次」显式读取。已存待发报告仍可补发 |
| omem 不可达 | 初次登记失败直接给界面错误。已有任务继续更新本地基线，每项保留最新的一条待报变化，连接恢复后补发 |
| 有待发报告 | 每轮尝试补发当前连接的待发状态和变化，补发独立于三项读页名额。omem 确认收到后清除对应的待发记录 |
| 重新启动或切连接 | 用 GET 对账。清理服务端已删的已登记本地任务，补建没有登记凭据的旧任务；其他浏览器的任务由原浏览器检查，这台浏览器只列出来（见“别的浏览器建的”） |
| 处理结果出来了 | omem 发 `browser-watch` 的变化事件。侧边栏或 DevTools 开着时，扩展页面那条事件订阅（和 Mock 共用的 `GET /api/events`）把它转成 `omem-watch:sync`，后台重新对账、读回每项的 `lastResult`；订阅（重）连上时也对一次账。都关着时等下一次对账 |

单个浏览器最多保存 20 项。连接地址、经由的设备和账号用来判断本地任务归属。切回原连接后继续检查并补发此前的变化。后台只处理和列出当前连接的本地任务。规则停用或删除由 omem 回传，界面可显示「规则已停」并保留本地定位状态。

## 文字和定位

沿用「选择」的 CSS 路径、名字和所在标题，有可用角色时带上角色。CSS 只剩一条时，允许正文改变；角色、显式名称和标题用来发现路径指向了别处。CSS 找不到或命中多项时，再按角色、名字和标题收窄。仍有多个候选就记为找不到。

目前单项定位锚点指向一个元素，包含以元素表示的容器区域。只含截图坐标的矩形框选没有元素上下文，传不出定位锚点。

| 规则 | 跳过示例 |
| --- | --- |
| 时分、时分秒 | `09:30`、`23:59:59`、`3:15pm` |
| 日期和带时区的日期时间 | `2026/11/29`、`2026-11-29T14:30:40.123+08:00` |
| 中文日期 | `2026 年 11 月 29 日` |
| 中英文相对时间 | `3 分钟前`、`刚刚`、`2 hours ago`、`just now` |
| 空白 | 换行、制表符、连续空格合并成一个空格，再去掉首尾空白 |

归一化后的全文用 SHA-256 前 32 个十六进制字符比对。注入脚本只返回 8000 字符以内的文字、指纹和截断标记。超出 8000 字符的变化也会发 `changed`，相同截断文本可能在 omem 的规则去重窗口内合并。

本地基线、指纹和待发变化保留归一化原文。HTTP 适配层 `watch-omem.ts` 在登记基线和上报新旧文字时调用 `shared/page-redaction.ts` 的页面遮盖规则，再用 `clipWatchText` 将发送副本截到 8000 字符。短密钥值替换后即使扩长，也能满足 omem 的长度上限。密钥值变化仍按原文指纹触发上报，离线补发沿用同一个发送入口；重新选择、接手和旧任务补登记也通过登记入口遮盖基线。

## 侧边栏消息

消息类型放在 `src/shared/watch-messages.ts`。调用来自扩展自己的页面。当页面只负责呈现时，收到 `omem-watch:changed` 就用原筛选条件重新列出。

| `omem-watch:` 后缀 | 请求字段 | `ok: true` 时的结果 |
| --- | --- | --- |
| `list` | 可带 `tabId`，带时只列该标签页地址上的任务 | `tasks: WatchTask[]`，另有 `elsewhere: ElsewhereWatch[]`（omem 上有、这台浏览器没有的，带 `tabId` 时同样只给这个地址的） |
| `create` | `input: WatchCreateInput`，含 `url`、`element`、`condition`、`whenClosed`，可带 `tabId`、`label`、`intervalMinutes`、`space` | `task: WatchTask` |
| `update` | `id`、`patch: WatchPatch`，可改标签、条件、间隔、关页行为、暂停状态 | `task: WatchTask` |
| `pause` | `id`、`paused`，`false` 表示继续 | `task: WatchTask` |
| `delete` | `id` | `id` |
| `check` | `id` | `task`、`outcome`（读过、跳过、没权限、顺延或失效） |
| `highlight` | `id`，可带目标 `tabId` | `highlighted: true`。只在已打开的匹配标签页上闪现，供本人确认区域 |
| `locate` | `tabId`、`url`、`locator`（不经过本地任务） | `highlighted: true`，找不到时 error 为“这一页上找不到这一块”。给别的浏览器建的任务和「这一页」的观察项用，定位来自 omem，见下文“按 omem 的定位标出来” |
| `adopt` | `id`（别处的任务）、`tabId`（已打开的原页面） | `task: WatchTask`。按 omem 登记的定位读一次基线，用同一 id 重新登记（规则、暂停不变），存成本地任务并补报一次 `ok`；页面里找不到唯一的那一块、omem 没给定位时报错，界面转成「重新选一块」 |
| `sync` | 无 | `synced: true`。重新对账（事件订阅收到 `browser-watch` 时发） |

失败统一返回 `{ ok: false, error: string }`。任务的 `paused`、`ruleStopped` 分开显示。`lastResult` 是 omem 对最近一次变化的处理结果（`eventId`、`changedAt`、`at`、`status`、`matched`、`reason`、`notified`、`handedToAssistant`，时间换成毫秒），`lastChange.eventId` 是上报这次变化时 omem 给的事件 id：两者对上才算这次变化的结果（旧数据没有 id 时按上报时间对），对不上界面写“还在判断”。新的变化出来时后台清掉旧的 `lastResult`。`state` 取 `ok`、`missing`、`invalid`、`no_permission`、`offline`；`stateReason` 是可以直接展示的说明。时间字段是毫秒时间戳，`lastChange` 提供最近的变化前后，`baselineTruncated` 表明当前基线已截断。用 `ruleId` 可以链接到 omem 的规则页。

## 页面里发来的消息（界面那一批加的）

「选择」的「观察这里」、「重新选一块」和页面上的标记是内容脚本，发不了上面那组（后台只认扩展页面）。另加一组只认扩展自己的内容脚本的消息（同样在 `watch-messages.ts`）：地址和标签页一律取 `sender.tab`，不信消息里带的；无痕窗口不认。读写任务的和上面那组进同一个队列。

| `omem-watch:` 后缀 | 请求字段 | 结果 |
| --- | --- | --- |
| `prepare` | `element`（同 `create`）、`rawLength`（元素归一化前的可见字数） | `prepare: { count, max, blocked?, weak?, preview? }`。`blocked` 按 `offline` → `full` → `no_permission` → `unstable` 的顺序只报第一个；`weak` 是 `short`（归一化后不到 4 个字）或 `time`（原文有字、去掉时间后几乎没剩），用后台 `fingerprintWatchText` 的结果判断（`watch-view.ts` 的 `watchWeakness`）；`preview` 是归一化文字的前 120 字 |
| `create-here` | `input`：`create` 的字段去掉 `url`、`tabId` | `task`；失败时带 `blocked`，页面按原因给出路 |
| `relocate` | `id`、`element` | `task`。只认原页面（规范化地址相同）；换定位、重读基线，用同一 id 重新登记（规则不变），状态回到 `ok`、找不到的次数清零，立即补报一次 `ok` |
| `open-side` | 可带 `focus`（任务 id）、`grant` | `opened`。打开侧边栏的「观察」页；`focus` 定位到那一条，`grant` 让侧边栏给“授权这个站点”（页面里调不了 `permissions.request`）。请求写在 `chrome.storage.session` 的 `omem.watch.request`（`{ focus?, grantOrigin?, windowId, at }`，15 秒内有效） |
| `open-admin` | 无 | `opened`。没连 omem 时从表单打开管理页 |

另外 `omem-pick:start` 可带 `relocate: { id, label }`：进入「选择」后工具条上的按钮变成「换成这一块」，选好以后发 `relocate`。

## 别的浏览器建的

对账时 GET 列表里本地没有的任务（多半是别的浏览器建的）存在 `chrome.storage.session` 的 `omem.watch.elsewhere`（`{ owner, tasks }`，只认同一个连接，最多 50 条，GET 成功才整份重写），`list` 一起返回。它们只读：没有新旧文字和基线，状态、检查时间、`lastResult` 都是那边报给 omem 的；定位锚点取 omem 登记的，坏了就没有。界面上能看条件和状态、跳到规则、「也在这台浏览器上观察」（`adopt`）；在原页面上「重新选一块」（`relocate`）对还没接手的任务也有效，新选的那一块就是接手用的定位。接手以后两台浏览器各自按间隔看，变化都交给同一条规则。

### 按 omem 的定位标出来

别处建的任务（和「这一页」单子里的观察项）有 omem 返回的登记定位时，可以在当前页上标出来，不接手。消息 `omem-watch:locate` 由 `background/watch-marks.ts` 处理（不进 `watch-service.ts` 那组，`isWatchMessage` 不认它）：只认扩展自己页面发来的；`shared/watch-messages.ts` 的 `normalizeWatchLocate` 只收固定形状（`tabId` 是非负整数，`url` 是 http(s)、最多 4096 字符，按 `watchAddress` 遮盖；`locator` 按登记的上限，`css` 最多 2000，其余截到 300，多余字段丢掉），形状不对回“定位不对，没有标出来”。`watch-page.ts` 的 `highlightLocator` 再查站点权限、标签页的地址和 `url` 相同、不是无痕窗口，然后只跑 `inject/watch.js` 的 `highlight`（`locateWatchElement` 找唯一的元素，滚过去闪 1.6 秒虚线框）；不读文字、不改任何状态。侧边栏只在当前页就是登记的那一页时给按钮，不替本人开页面。

## 页面上的标记

`src/background/watch-marks.ts` 决定在哪画：侧边栏的「观察」页（常驻）连 `omem-watch:marks` 端口、发 `{ type: "omem-watch:marks-window", windowId }`，后台在这个窗口当前的网页上画；端口断了（侧边栏关了）就撤。管理页打开“侧边栏关着时也显示”（`omem.watch.overlay` 的 `always`，`shared/watch-overlay.ts`）后每个窗口当前的网页都画。只画有站点权限的网页、当前连接的任务，状态是没权限的不画；任务、连接、设置、站点权限变了，切了标签页、页面加载完都重画。页面脚本 `inject/watch-marks.js` 用 `markRegion` 画虚线框加胶囊（标签 + 状态点），元素找不到就不画、页面有变化时再找，不计入找不到的次数。标记标 `data-capture="hide"`，任何截图都不带；点胶囊发 `open-side` 带 `focus`。

## 界面

侧边栏「观察」页（`sidepanel/WatchPanel.vue`、`WatchItem.vue`、`use-watch.ts`）用 `list`（全部、带 `tabId` 各一次）分出“这一页上的”“别的页面”（别处建的按地址一样分组，标“另一台浏览器上建的”），收到 `omem-watch:changed` 重读；变化那一块的标题后面写 omem 的处理结果（`watch-view.ts` 的 `watchVerdict`：命中，已通知你 / 命中，已交给助手 / 没命中：理由 / 跳过了 / 处理出错 / 没有规则处理（规则已停）/ 还在判断），展开对比时整句理由写在下面；立刻看一次、暂停、改、删、高亮都走上面那组消息。“在页面上看”对别的页面的任务先开一个标签页、等加载完再 `highlight`。「这一页」（`use-here-watches.ts`）和 popup 用带 `tabId` 的 `list` 数本地任务，omem 的上下文接口返回的 `watches` 组里本地没有的再加上（`watch-view.ts` 的 `hereWatchCount`）；「这一页」的单子里每条写条件那句话，别处建的标出来、链到规则页；有定位的每条后面一个「在页面上看」（`locate`）。「观察」页里别处建的那条在当前页上时多一个「在页面上标出来」（同样是 `locate`）。显示用的纯函数（状态、间隔、时间、按词比对、分组、角标）都在 `shared/watch-view.ts`。

## omem 对接

`src/background/watch-omem.ts` 使用现有 Bearer 连接。它负责登记和对账、转换 ISO 8601 时间、解析列表的 `{ watches }`。检查状态 `ok`、`missing`、`invalid` 才上报。不变的内容只更新本地，每项相同状态的心跳 30 分钟至多一次；检查状态变化立即上报。完整 HTTP 约定见 [方案第五节](../../../../docs/v2/adapters/browser-extension.md#五观察页面上的一块)。
