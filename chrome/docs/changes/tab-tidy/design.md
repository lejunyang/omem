# 整理标签页：扩展后台

本人可用三条本地规则生成方案，也可把清单交给 omem。方案先展示，本人在扩展里勾选、改名后点应用。分组、收起、关掉都由扩展执行；自动收起是本人另行打开的每日设置。

共用契约在 `src/remote/browser-tabs-contract.ts`，产品设计见 `docs/v2/adapters/browser-extension.md` 第十节。后台服务和共享消息先交付，界面（侧边栏「标签页」页、popup 入口、管理页设置）随后接上，见「界面」一节。

## 模块

| 模块 | 职责 |
| --- | --- |
| `shared/tab-tidy.ts` | 设置、归一化、恢复记录、三条本地规则、选择和进度类型 |
| `shared/tab-tidy-store.ts` | 所有存储读写，缺键不回写，收起写后核对，过期关闭记录清理 |
| `shared/tab-tidy-messages.ts` | 扩展页面消息的参数校验、返回类型和广播 |
| `background/tab-tidy-snapshot.ts` | 普通窗口清单、地址遮盖、最近访问排序和私有地址对照 |
| `background/tab-tidy-apply.ts` | 逐项复查、先存后关、窗口保留、应用结果和撤销 |
| `background/tab-tidy-history.ts` | 关闭记录与收起引用分开保存，打开和删除消费撤销资格，旧记录归一化 |
| `background/tab-tidy-library.ts` | 收起库和最近关闭库的增删、恢复顺序和分组 |
| `background/tab-tidy-restore.ts` | 有期限的后台休眠准备、保存标题作为等待依据 |
| `shared/tab-tidy-restored.ts` | 休眠页的 session 标题元数据，供再次收起或关闭时使用 |
| `background/tab-tidy-auto.ts` | 每日 alarm、自动收起过滤和上次数量 |
| `background/tab-tidy-assistant.ts` | 当前连接凭据、发问、轮询、取消及方案校验 |
| `background/tab-tidy-service.ts` | 统一队列、清单与唯一提案、消息处理、通道等待和广播 |

通道在 `background.ts` 路由到服务；`bridge-client.ts` 声明 `TABS_CAPABILITY`。两种无页面动作的任务独立等待，使新方案能替换旧方案。其他任务沿用原队列。标签页独立开关打开时，空站点名单也可登记通道；页面读取和操作仍受原站点名单约束。

## 清单和规则

- **范围**：只取普通窗口。跳过无痕及非 HTTP(S) 页面，计数放在可选 `snapshot.skipped`。最多 300 个，按最近访问截断，`omitted` 表示超额数量。
- **地址**：默认用现有 `redactUrl` 遮盖；`origin` 档只留协议、主机和端口。重复用完整地址去掉片段后比较，代表是最近访问的页。完整地址对照表只在扩展 session 中。
- **重复的**：保留代表页，其余 `close`，理由「和另一个标签页重复」。受保护的页仍需本人明确勾选。
- **很久没看的**：超过 `idleDays × 1440` 分钟且不固定、不出声、不是当前页，放进「YYYY-MM-DD 收起的」。未知访问时间不算闲置。
- **按站点分组**：去掉 `www.` 的主机，至少两页才建组，已有分组不动；无元数据权限时用扩展私有的 `groupedIds` 跳过。组名用这个主机，不猜公共后缀；一份方案最多 40 个组。

## 存储

所有读写经过 `extension-storage.ts`。缺键、坏数据和数字键对象读取不回写默认值；最近关闭的合法过期记录在读取时清理。

| 键 | 位置 | 最终形状与保留 |
| --- | --- | --- |
| `omem.tabs.settings` | local | `{ idleDays: 7, autoStash: false, urls: "redacted" \| "origin", allowAssistant: false }`。闲置天数 1–3650 |
| `omem.tabs.stash` | local | `[{ id, name, createdAt, source: "manual" \| "plan" \| "auto", tabs: [{ url, title, favIconUrl?, pinned, group?: { title, color } }] }]`。地址完整。新增最多 200 组，每组 300；超额拒绝，不丢旧组 |
| `omem.tabs.closed` | local | `[{ id, closedAt, url, title, favIconUrl?, reason? }]`。7 天、最多 500，超额删最旧的 |
| `omem.tabs.proposal` | session | `{ id, plan, snapshotAt, from: "assistant" \| "ask", taskId? } \| null`。只留一份，重启浏览器清空 |
| `omem.tabs.snapshots` | session | `[{ snapshot, urls: { [tabId]: 完整地址 }, groupedIds: number[], assistant?: true }]`。最近八份，加待处理方案及最近助手清单，最多十份；浏览器重启清空 |
| `omem.tabs.lastApply` | session | `{ result: TabApplyResult, closedTabs: StoredTab[], stashIds: string[], stashedTabs: [{ stashId, tabIndex }] } \| null`。关闭页保存完整记录，收起页只记尚未消费的组内位置；只记录真正关闭成功的页 |
| `omem.tabs.restoredTitles` | session | `[{ tabId, url, title }]`。已恢复休眠页的完整地址与记录标题；恢复时清理已关闭的编号，浏览器重启清空 |
| `omem.tabs.auto` | local | `{ at, count }`，最近一次自动收起的时间和数量 |

完整地址只用于扩展的归档、恢复和应用前核对，不发给 omem。列表消息仅供扩展页面读取。

## 消息表

类型在 `shared/tab-tidy-messages.ts`。成功返回 `{ ok: true, ...下表字段 }`；失败返回 `{ ok: false, reason, error, problems? }`。所有命令只接受扩展页面的 sender。

| 消息（前缀 `omem-tabs:`） | 参数 | 返回字段 |
| --- | --- | --- |
| `snapshot` | 无 | `snapshot: TabSnapshot` |
| `rule` | `rule: "duplicates" \| "idle" \| "site"`, `snapshotAt?`；不带时取新清单 | `plan: TabPlan`, `snapshot` |
| `ask` | `instruction?`（最多 2000 字符） | `proposal`, `snapshot`；等待方案完成 |
| `ask:cancel` | 无 | `cancelled: boolean`；方案已取回、正在提交时为 false |
| `proposal:get` | 无 | `proposal \| null`, `snapshot?`, `pendingCount: 0 \| 1`, `lastApply \| null`, `auto \| null` |
| `proposal:dismiss` | `id`（方案 id） | `pendingCount: 0` |
| `apply` | `plan`, `snapshotAt`, `selection`, `proposalId?` | `result: TabApplyResult` |
| `undo` | 无 | `opened`, `groupMetadata?` |
| `stash:list` | 无 | `stash: TabStash[]` |
| `stash:rename` | `id`, `name`（1–60 字符） | `stash` |
| `stash:remove` | `id`, `tabIndex?`；无索引删整组，并消费相应撤销资格 | `stash` |
| `stash:open` | `id`, `tabIndex?`, `newWindow?`, `keep?`（默认 false）；打开后消费相应撤销资格，keep 只保留列表副本 | `stash`, `opened`, `groupMetadata` |
| `closed:list` | 无 | `closed: ClosedTab[]` |
| `closed:open` | `id` | `closed`；打开单个，历史保留到过期或清空 |
| `closed:clear` | 无 | `closed: []` |
| `settings:get` | 无 | `settings: TabSettings` |
| `settings:set` | `settings: Partial<TabSettings>` | 合并后的 `settings` |
| `permission:state` | 无 | `tabGroups: boolean`, 未授权时 `reason: "tab_groups_permission_required"` |
| `changed`（广播） | 后台发送 | `what: "proposal" \| "stash" \| "closed" \| "settings" \| "auto" \| "result"`, `pendingCount` |
| `progress`（广播） | 后台发送 | `progress: { phase: "group" \| "stash" \| "close" \| "done", done, total }` |

`selection` 是 `{ tabIds: number[], explicitTabIds: number[], groupTitles?: { [组序号]: 名字 }, stashNames?: { [收起组序号]: 名字 } }`。`tabIds` 是勾中的项，`explicitTabIds` 只记本人亲自勾过的保护项。默认勾选先用 `tabNeedsExplicitChoice` 排除固定、出声、当前的。

## 应用与恢复

每个命令和自动收起共用一条串行队列。应用前按 `snapshotAt` 找私有对照表；提案带 `proposalId`，旧提案被替换后拒绝应用。

| 情况 | 结果 |
| --- | --- |
| 标签页已不在 | `gone` |
| 完整地址去掉片段后变了 | `navigated` |
| 本人没勾 | `unchecked` |
| 现在已是保护项、没有明确勾选 | `protected` |
| Chrome API 或归档写入失败 | `failed` |
| 无 `tabGroups` 权限 | 仍可创建无名分组；`warnings` 含 `tab_groups_permission_required`，界面提供本人点击授权 |
| 同一组跨窗口 | 按最终核对的窗口分别建组，显式指定 createProperties.windowId；有权限时各自写组名和颜色 |
| 收起 | 先整组保存并读回确认，再逐项复查和关闭；写失败整组不关闭 |
| 关掉 | 先写最近关闭记录，再复查和关闭 |
| 某窗口全部要离开 | 关闭前先在那个窗口开替代页 |
| 撤销 | 关闭页按最近一次记录恢复；收起页只恢复对应组中尚未打开或删除的项，分组操作不撤销 |

一组按原标签页顺序恢复，有权限时恢复组名和颜色。首个标签页打开后锁定窗口，后续打开和建组均显式指定它，避免用户切窗口时搬走标签页。

打开超过十个，除第一个外先轮询到地址提交，再等页面加载完成或标题等于保存的标题，随后 `discard`。地址与标题共用每页 5 秒的期限；超时后仅对地址已提交且仍非当前的页尝试休眠，尚未提交则继续正常加载。加载中的其他标题不会提前结束等待，不判断临时网址标题的显示格式。

休眠时保留已加载的标题；期限到时标题还没到，用保存的标题作为记录元数据。再次收起或关闭同址休眠页时用这份标题；已唤醒或换地址的页用当前标题。这不设置 Chrome 标签栏标题。

等待每次读到当前页就取消这一页的休眠，调用 `discard` 前也重读当前状态。休眠可能替换 tab id，后续分组用返回的新 id；Chrome 拒绝休眠时保留原 id，后续打开和分组照常继续。撤销复用同一恢复入口。

整组或单个打开默认移除对应收起记录；`keep: true` 保留列表副本。两种打开都消费对应撤销资格，删除也消费，改名保留资格。单项删除后，剩余引用跟随组内位置移动，同址条目各自计数。撤销后仅移除实际恢复的列表项，已打开的 keep 副本仍保留。

列表删除写失败时保留资格。页面打开成功后先消费资格，列表写成功后再移动其余引用；列表写失败时仍避免重复打开。旧版混合 `tabs` 记录按旧执行顺序与结果计数拆分，收起部分逐条对应仍在库内的完整记录，读取不写回。

兼容边界：旧版记录没有消费历史，升级前用 keep 打开过的副本无法与未打开的记录区分。新应用使用分开的记录，之后所有打开和删除都会消费对应资格。

自动收起先从全部普通窗口筛出闲置且未受保护、未分组的页，再生成最多 300 页的清单；超出的页留到后续每日收起。启用时复用周期为 1440 分钟的已有 alarm，后台重启和普通设置保存保留其执行时间；缺失或周期变化时才重建，关闭时清除。自动收起不弹窗口或图标通知，只记录数量。

## 助手和通道

本人发问用当前连接的地址、Bearer 令牌和浏览器 id。`POST /api/browser/tabs/plan` 发送 `{ snapshot, instruction?, browser? }`，收到 `{ runId }` 后每 1.5 秒读 `GET /api/browser/tabs/plan/:runId`，最长 120 秒。拿到方案再次核对清单，存成 `from: "ask"`。

| 通道任务 | 行为 |
| --- | --- |
| `tabs-overview` | `allowAssistant` 关着回 `{ refused: "not_allowed" }`；打开后返回清单，留下独立的地址对照 |
| `tabs-propose` | 同样检查开关，按最近助手清单核对 `{ plan }`，存 `from: "assistant"`。已开侧边栏收到 `omem-side:open { view: "tabs", onlyIfOpen: true }`，只换页；没开只加角标 |
| 本人应用 | 回 `decision: "applied"` 或 `"edited"`，带数量和跳过原因 |
| 本人关闭、或新方案替换 | 回 `decision: "dismissed"` |
| 期限前五秒还未处理 | 回 `decision: "pending"`，保留方案；最多等待 115 秒 |

CDP 开着时沿用通道拒绝规则。通道任务不调用应用，不发写请求审批；实际动作只由 UI 的 `apply` 或本人打开的每日自动收起触发。

## 原因码

| 范围 | 原因码 |
| --- | --- |
| 消息和清单 | `invalid_message`, `invalid_plan`, `stale_snapshot`, `proposal_changed`, `not_found` |
| 发问 | `not_connected`, `old_version`（404）, `timeout`, `failed`, `invalid_plan`, `cancelled` |
| 容量与写入 | `stash_full`, `stash_group_full`, `storage_failed`；应用通过 `warnings` 和逐项 `failed` 报告 |
| 可选权限 | `tab_groups_permission_required` |
| 通道开关 | `not_allowed`（`refused`），CDP 为现有 `cdp` 错误 |
| 逐项跳过 | `gone`, `navigated`, `unchecked`, `protected`, `failed` |

## 界面接入

- **上块**：打开时 `snapshot`、`settings:get` 和 `proposal:get`。三个按钮发 `rule`；「让助手整理」发 `ask`，等待时提供 `ask:cancel`。规则和发问返回各自的清单时间，勿拿另一份清单应用。
- **中块**：用 `proposal:get` 或本地规则返回的 `plan` 展示分组、收起、关掉。组名可改、逐页可勾，保护项默认不勾。本人点击应用时发 `apply`；提案必须带 `proposalId`。关闭提案发 `proposal:dismiss`。监听 `progress` 显示进度，`lastApply` 显示最近结果并提供 `undo`。页面导航角标直接用 `pendingCount`。
- **下块**：`stash:list` 和 `closed:list`。收起组改名、删除、打开使用对应消息，单项用当前列表的 `tabIndex`；最近关闭提供单个打开和清空。`proposal:get.auto` 显示最近自动收起数量。
- **权限与设置**：分组前读 `permission:state`。授权请求必须在本人点击时调用 `chrome.permissions.request({ permissions: ["tabGroups"] })`；后台不请求。设置用 `settings:get|set`，助手开关默认关，并显示披露文字。

## 界面（已做，2026-12-05）

三处界面只经上面的消息读写，不碰存储、不改后台。

| 地方 | 文件 | 内容 |
| --- | --- | --- |
| 侧边栏「标签页」页 | `sidepanel/TabsPanel.vue`（页面 id `tabs`，导航第七格，常驻） | 打开侧边栏就读一次 `proposal:get`，导航角标是 `pendingCount`；`snapshot`、`settings:get`、两个列表等这一页第一次看得见时才读（IntersectionObserver），之后只在点刷新、应用、撤销后重取清单，不轮询 |
| 方案 | `TabsPlan.vue`、`TabsRow.vue` | 来源标签（本地规则 · 名字 / 你让助手整理的 / 助手在对话里提的）、`plan.note`；分组（组名就地改、Chrome 分组色的点）、收起（名字可改、整组理由）、关掉三块，每块一个整块勾选（保护项不跟着全勾）；摘要“分组 N · 关掉 N · 收起 N”按勾中的标签页数；「应用」「不用了」贴在方案卡底部 |
| 结果 | `TabsOutcome.vue` | 刚应用完用这次的清单写出跳过的每一页和原因；没勾的只数一下；`warnings` 换成大白话；关掉侧边栏再打开时用 `proposal:get.lastApply` 显示“上一次整理”和按原因的数；「撤销上一次」 |
| 两个列表 | `TabsLibrary.vue` | 收起来的：名字、个数、日期、来源（手动 / 方案 / 自动），展开看每一页（点了单个打开、× 删掉），「全部打开」带“在新窗口打开”“打开后列表里留一份”两个选项，改名用 `promptDialog`，删整组和清空最近关掉的用 `confirmDialog`；最近关掉的按时间倒序，一次显示 50 条；`proposal:get.auto` 显示最近一次自动收起 |
| 数据和动作 | `use-tabs.ts`、纯函数 `tabs-view.ts` | 广播 `changed` 按 `what` 重读对应的一份，`progress` 只在应用中显示；本地规则的方案正在看时来了助手的方案，不替换，先出一条“看看”的提示 |
| popup | `popup/PopupTabs.vue` | 开关区最后一行“标签页 · N 个开着”（`chrome.tabs.query` 普通窗口的数），有待处理方案时蓝点和一句话，「整理」经 `openSidepanel(windowId, "tabs")` 打开 |
| 管理页 | `options/TabsSection.vue`（分类 `#tabs`，在“助手”组） | 多久算没看（1–3650 的整数，回车或离开时存）、每天自动收起、发给助手的地址（分段）、允许助手查看全部标签页，每项改了就 `settings:set` |

- **权限**：`permission:state` 在打开时读，并跟着 `chrome.permissions.onAdded / onRemoved` 更新。勾中的里有分组、又没权限时，「应用」的点击处理第一步就调 `chrome.permissions.request({ permissions: ["tabGroups"] })`（之前不能有别的 await，否则丢了用户手势）；本人不给也照样发 `apply`，结果里写“分组没有名字和颜色”。方案底部在应用前就有一句说明。
- **selection**：`tabIds` 是勾中的；`explicitTabIds` 是勾中的里 `tabNeedsExplicitChoice` 为真的（默认不勾，勾上一定是本人点的）；组名、收起名只带改过的、去掉首尾空白后 1–60 字的，键是序号字符串。`plan` 原样发回，助手方案带 `proposalId`。
- **「让助手整理」**：没有连接时按钮置灰；连接在、`/api/me` 暂时失败时仍能点，后台回什么原因就照 `failureText` 说。等待时每秒更新已等几秒，「取消」发 `ask:cancel`，取消不当成错误。
- **截图**：`scripts/shots-tabs.mjs`（由 `shots.mjs` 调，名字 `side-tabs-*`、`popup-tabs`、`admin-tabs-*`）另起一个浏览器，manifest 预授 `tabGroups`，虚构的 `*.example.test` 网页用 route 接住，多久没看在 service worker 里按地址补 `lastAccessed`。

## 共用契约追加

仅追加两个可选字段：`TabSnapshot.skipped?: { incognito, nonHttp }` 和 `TabApplyResult.warnings?: ("tab_groups_permission_required" | "stash_full" | "stash_group_full" | "storage_failed")[]`。既有字段与校验函数保留。

发布 manifest 只新增 `optional_permissions: ["tabGroups"]`，必需权限不变。e2e 临时 manifest 预授予它，测试结束还原。
