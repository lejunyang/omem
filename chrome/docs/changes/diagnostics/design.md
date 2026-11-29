# 网页报错诊断

扩展把主文档最近的报错和当前标签页的失败请求留在浏览器里。本人在侧边栏的「诊断」页看到这一页攒下的条目，去掉无关的，选「问 omem」「存为原件」或记进当前演示。

## 采集和权限

| 材料 | 采集时机和保留范围 |
| --- | --- |
| 异常、未处理拒绝、资源加载失败 | 已授权的 HTTP(S) 站点从主文档启动时记录，共 20 条。没有预装缓冲时，打开诊断可借 activeTab 现注入，之后的摘要带 `late: true` |
| console.warn / console.error | 默认关。`omem.diagnostic.console` 为布尔值，开启后另存最近 50 条。Chromium 148 的 Console 来源链接会指向包装脚本 |
| HTTP 失败和网络错误 | `webRequest` 独立监听，按标签页留 30 条，约一秒合并写入 `chrome.storage.session`。同源换页保留，跨源换页和关闭标签页时清除。浏览器关闭后清空。每条带发生时的页面地址 `page`（遮盖后，只在扩展里用，发给 omem 前去掉）；浏览器自己拿根路径 `/favicon.ico` 失败不记 |
| 截图 | 本人取快照时截当前可视区，与选择、录制共用每秒最多两次的配额。需要 activeTab 或所有网站权限，无法截图时省略 |
| 页面和存储 | 取快照时读标题、地址、UA、视口和两类存储的键名，各最多 200 个。存储值不参与采集 |

扩展沿用已有的可选站点授权。只给当前标签页临时访问权时，摘要会提示授权站点以持续观察失败请求。跨站请求的可见范围还取决于请求目标的授权。

## 侧边栏消息

入口和类型在 `src/shared/diagnostic-messages.ts`。省略 `tabId` 时取最近聚焦窗口的活动标签页。成功响应有 `ok: true`，失败响应有 `ok: false` 和 `error`。

| 消息 | 侧边栏怎样使用 |
| --- | --- |
| `omem-diag:summary { tabId? }` | 从 `summary` 读 `tabId`、`errorCount`、`failedRequestCount`、`late`、`siteGranted` 和 `missingPermissions: string[]`。两个计数包括当前可见的所有条目；`siteGranted` 是这个站点有没有持续授权（界面据此显示「授权这个站点」） |
| `omem-diag:snapshot { tabId?, screenshot? }` | 同时返回 `summary` 和 `snapshot: DiagnosticSnapshot`。快照中 `diagnostic: ClipDiagnostic` 是可筛选的材料，`screenshot?: string` 是可视区的 data URL。`screenshot: false` 时不截图（侧边栏列条目时用，截图占每秒两次的配额） |
| `omem-diag:changed { tabId }` | 扩展广播变化通知，300 毫秒内合并。收到当前标签页的通知后重读摘要，切换标签页时重新查询 |

把筛选后的快照和 `{ mode, space, text, demo? }` 交给 `buildDiagnosticClip`。截图进入 `images`。本人留空时使用「帮我看看这一页的报错」。演示复用 `clipForDemo` 指定的会话、空间和 `turn: false`。

## 侧边栏「诊断」页

`src/sidepanel/DiagnosticPanel.vue`，数据在 `use-diagnostic.ts`，纯函数在 `src/shared/diagnostic-view.ts`。

- **跟着哪个标签页**：侧边栏所在窗口的当前标签页；当前标签页是扩展自己的页面（侧边栏被当成标签页打开，开发、截图、测试）时用这个窗口里最近看过的网页。切标签页、当前页换了地址、收到这个标签页的 `omem-diag:changed`、权限变了时重读；连续的变化合并成一次（400 毫秒）。
- **读什么**：摘要一直读（导航角标）；这一页看得见（IntersectionObserver）时读不截图的快照列条目。条目：同一处报错（种类、信息、文件、行列一样）合成一条带次数，失败请求逐条，按时间倒序；分段 全部 / 报错 / 请求 / console 的数按次数算，和角标同一个口径。一屏先列 20 条，更早的折成“还有 N 条更早的 · 展开”。
- **上一页的**：同一个标签页里同源换页后，`page` 和当前地址对不上的失败请求折到“上一页的 N 条”一组，默认收起（`isPreviousPage`）。报错不分组：页面缓冲随文档重建。
- **去掉和撤销**：按 key 记在页面里（报错是种类、信息和位置，请求是时间、方法和地址），换了页（源或路径变了）清空；撤销撤最后一次。发送时重新取一次快照（勾了「带上截图」才截），用 `withoutRemoved` 剔掉去掉的，再交给 `buildDiagnosticClip`。
- **缺什么说清楚**：`siteGranted` 为假时顶上一条“没授权给扩展：收不到失败的请求，报错只能记到你打开诊断以后的”和「授权这个站点」（`chrome.permissions.request`，侧边栏的点击算用户手势）；连快照都取不到时写“还读不到这一页的报错”。`omem.diagnostic.console` 关着时，列表下面一个开关和一句“开了以后 DevTools 的 Console 里这些消息的来源行会显示成扩展脚本”。
- **发送**：和「选择」页共用 `use-clip-send.ts`、`SendResult.vue`（问 omem 后轮询回答，存为原件给链接，演示中记进演示）。

## 代码片段和上限

后台只采用有界的页面 JSON。第一帧在同源时，到当前文档的隔离世界中读取源码，只取文档本身或有脚本资源加载记录的地址。最多取五个不同文件，同一文件只读一次。读取使用 `force-cache`，拒绝重定向，单文件超过 4 MiB 或三秒未完成时略过。

片段包括出错行和前后各十五行，用 `>` 标出出错行。超长行按列截取。诊断保留浏览器报告的位置，不还原 source map。页面刷新会重建报错缓冲，worker 被强制终止时最近一秒尚未写入的失败请求可能丢失。

扩展在返回快照前遮盖文本，服务端再次遮盖。结构化诊断上限为 200,000 个 JSON 字符。服务端按时间渲染报错，按表格渲染失败请求。正文超过 60,000 字符时先省略代码片段，再省略最早的 console 记录，末尾写出数量。仍然超限时返回 413，侧边栏可保留草稿供本人删减。
