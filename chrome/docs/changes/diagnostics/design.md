# 网页报错诊断

扩展把主文档最近的报错和当前标签页的失败请求留在浏览器里。本人取快照后，侧边栏可以让本人删去无关条目，选「问 omem」「存为原件」或记进当前演示。侧边栏页面待接。

## 采集和权限

| 材料 | 采集时机和保留范围 |
| --- | --- |
| 异常、未处理拒绝、资源加载失败 | 已授权的 HTTP(S) 站点从主文档启动时记录，共 20 条。没有预装缓冲时，打开诊断可借 activeTab 现注入，之后的摘要带 `late: true` |
| console.warn / console.error | 默认关。`omem.diagnostic.console` 为布尔值，开启后另存最近 50 条。Chromium 148 的 Console 来源链接会指向包装脚本 |
| HTTP 失败和网络错误 | `webRequest` 独立监听，按标签页留 30 条，约一秒合并写入 `chrome.storage.session`。同源换页保留，跨源换页和关闭标签页时清除。浏览器关闭后清空 |
| 截图 | 本人取快照时截当前可视区，与选择、录制共用每秒最多两次的配额。需要 activeTab 或所有网站权限，无法截图时省略 |
| 页面和存储 | 取快照时读标题、地址、UA、视口和两类存储的键名，各最多 200 个。存储值不参与采集 |

扩展沿用已有的可选站点授权。只给当前标签页临时访问权时，摘要会提示授权站点以持续观察失败请求。跨站请求的可见范围还取决于请求目标的授权。

## 侧边栏消息

入口和类型在 `src/shared/diagnostic-messages.ts`。省略 `tabId` 时取最近聚焦窗口的活动标签页。成功响应有 `ok: true`，失败响应有 `ok: false` 和 `error`。

| 消息 | 侧边栏怎样使用 |
| --- | --- |
| `omem-diag:summary { tabId? }` | 从 `summary` 读 `tabId`、`errorCount`、`failedRequestCount`、`late` 和 `missingPermissions: string[]`。两个计数包括当前可见的所有条目 |
| `omem-diag:snapshot { tabId? }` | 同时返回 `summary` 和 `snapshot: DiagnosticSnapshot`。快照中 `diagnostic: ClipDiagnostic` 是可筛选的材料，`screenshot?: string` 是可视区的 data URL |
| `omem-diag:changed { tabId }` | 扩展广播变化通知，300 毫秒内合并。收到当前标签页的通知后重读摘要，切换标签页时重新查询 |

把筛选后的快照和 `{ mode, space, text, demo? }` 交给 `buildDiagnosticClip`。截图进入 `images`。本人留空时使用「帮我看看这一页的报错」。演示复用 `clipForDemo` 指定的会话、空间和 `turn: false`。

## 代码片段和上限

后台只采用有界的页面 JSON。第一帧在同源时，到当前文档的隔离世界中读取源码，只取文档本身或有脚本资源加载记录的地址。最多取五个不同文件，同一文件只读一次。读取使用 `force-cache`，拒绝重定向，单文件超过 4 MiB 或三秒未完成时略过。

片段包括出错行和前后各十五行，用 `>` 标出出错行。超长行按列截取。诊断保留浏览器报告的位置，不还原 source map。页面刷新会重建报错缓冲，worker 被强制终止时最近一秒尚未写入的失败请求可能丢失。

扩展在返回快照前遮盖文本，服务端再次遮盖。结构化诊断上限为 200,000 个 JSON 字符。服务端按时间渲染报错，按表格渲染失败请求。正文超过 60,000 字符时先省略代码片段，再省略最早的 console 记录，末尾写出数量。仍然超限时返回 413，侧边栏可保留草稿供本人删减。
