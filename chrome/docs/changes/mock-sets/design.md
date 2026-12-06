# 扩展怎样执行一个 Mock 集

一个接口可以有多种响应。集保存接口、变体和场景，标签页保存这一次选择。切换场景后，新请求立即采用新的组合。材料出处跟着接口、变体、维度取值和场景一起保存。

## 怎么选响应

先按用户选集的逆序查找，再按集内接口声明顺序查找。同一请求只执行第一项匹配。不同集可以使用相同的接口 id；维度、开关、流程和覆盖只在所属集内查找。没有变体的接口跳过，未登记的请求正常发送。

| 优先级，从低到高 | 用哪个变体 |
| --- | --- |
| 默认 | 接口的第一个变体 |
| 维度 | 选中值给该接口指定的变体 |
| 开关 | 开启的开关给该接口指定的变体 |
| 流程 | 当前状态绑定的变体。初始为各流程自己的 initial |
| 临时覆盖 | 标签页选中的变体，或在标签页试用的响应草稿 |

同层有多项指定同一接口时，集内声明靠后的生效。切场景会整组替换维度取值和开关，保留流程和临时覆盖。编译结果附接口 id、变体和选择原因，供命中列表和编辑器使用。

方法和路径必须同时匹配。`:id` 匹配一个非空路径段。主机按 hostname 精确比对，查询按键值比对。JSON 请求体字段按 JSONPath 取出后做结构相等比较。GraphQL POST 读请求体的 operationName，GET 读同名查询参数。

## 请求经过哪里

- **页面钩子**在已授权站点接管 fetch 和异步 XHR。固定响应和模拟断网在发真实请求前完成。补丁和脚本需要真实响应。脚本在既有离屏沙箱里运行，桥只接受有界的 JSON，后台按当前接口和变体找到脚本。
- **CDP** 开启后由 Fetch 域接管。请求阶段决定是否返回、断网或等待上游。响应阶段通过 getResponseBody 取正文，用 fulfillRequest 交付改写结果。页面钩子此时仍可采样，两条路径共用匹配器和响应计算。
- **补丁**按 RFC 7396 合并。对象成员为 null 时删除该键，数组或标量整体替换。真实正文解析失败时，页面拿到原响应。真实网络请求失败时，页面看到原来的失败。两者都在命中记录上标出 patchMiss。
- **流程**在匹配的接口返回指定变体后，按当前状态下首个匹配的 on 流转。remember 的路径从请求 JSON 的根开始。响应体和补丁内的 `{{order}}` 取已记住的值，整个字符串只有占位符时保留 JSON 类型。等待延迟、读取上游响应或等待异步脚本时取消，页面收到取消结果，流程与记值保持原状。已发给沙箱的脚本可以继续执行，页面钩子忽略它的迟到回包。页面钩子在交付响应时报告结果，CDP 等浏览器确认响应命令成功；下一次匹配会等这次流转完成。
- **旧的组与规则**已随新界面删掉（2026-11-29）：后台的 `omem-mock:sync-rules`、`omem-mock:disable` 消息和 CDP 里的旧执行分支、面板的旧编辑器都没有了，`omem.mockRules`、`omem.mockGroups` 在安装或更新时删掉，旧数据不迁移。页面钩子和桥（`inject/page-hook.ts`、`hook-xhr.ts`、`page-bridge.ts`）里读这两个键、按旧规则改写响应的分支，连同 `shared/mock-rules.ts`、`mock-response.ts`，随后也删了；桥只把 Mock 集的编译结果交给钩子。

## 运行状态与采样

刷新保留标签页状态，关闭清除。同一连接、同一页面 origin 的新标签页默认继承上次手动选择；可用 inherit 关闭。新站点初始未选集。请求里记住的值、临时响应草稿和试用中的提议只在本标签页使用。

试用提议时，`state.sets` 展示提议里的场景概要，`get` 返回同一内容的详情。已有集按 id 替换，预留集临时加入列表，revision 为 0。用 `change` 可直接选提议新增的场景或变体。刷新保留试用；`endTrial` 恢复试用前的组合，预留集从列表移除。

复现链接的 `__omem_mock` 参数含服务器地址、集 id 和选择项。打开链接后，桥清理地址栏，后台核对当前服务器和可读集。失败原因在 state.notice。复现使用共享集的当前版本；草稿和提议要先保存。请求值和凭据不会写进链接。

命中记录最多 200 条。打开采样后，每个标签页保留最近 60 个“方法＋路径模式”样本。数字、哈希和含数字的长标识符归为 `:id`。响应体与请求文本经录制规则遮盖，各自最多 32K。录制保留页面实际看到的响应及 Mock 标志；生成“真实”变体时排除模拟的响应。截断或不透明的正文作线索，对应变体用透传。

项目运行时可在 document 上发送 `mock-control:ready`。detail 是 JSON 字符串，含 protocol、runtime、version 三个短字符串和布尔 enabled。桥安装时发 `mock-control:hello`。扩展只展示这份状态。

## 同步、编辑和冲突

后台按主机和路径分页取概要，按所选集的 revision 复用详情。IndexedDB 库 `omem-mock` 按连接、目标地址及凭据摘要隔离缓存。本地集使用单独的键范围。网络中断时使用缓存；鉴权失败会清除此连接的缓存。打开侧边栏或 DevTools 面板时由扩展页面订阅 SSE，断线后重新订阅。切回标签页也会核对版本。

编辑和回退需要 baseRevision。冲突返回 409 和可读取的当前集，界面保留编辑稿供本人比较。删除前也核对版本并提交 baseRevision；现有宿主 DELETE 未在删除事务里检查该字段，其他编辑者恰在核对后保存时仍有竞态。新建从第 1 版开始；接受提议由宿主对提议的基础版本和目标执行冲突检查。

## 界面消息

从 `chrome/src/shared/mock-messages.ts` 导入 `mockCommand(tabId, op, args)`、`MockCommands`、`MockReply` 和 `MockMutation`。传输消息是 `omem-mock:command`。成功时取 value；失败时取 error、status，409 时另取 current。收到 `omem-mock:changed` 后按 tabId 重读，提议事件的 event 里有集、提议、运行和对话 id（conversationId）。

| op | 发送什么 | 界面读什么 |
| --- | --- | --- |
| state / get / site | 空参数 / 集 id / 空参数 | 集概要、运行状态、编译表、离线标志和样本数 / 完整集 / 空间与仓库候选 |
| change | mutation.kind 选 enabled、inherit、sets、scene、dimension、switch、flow、override 或 draft | 更新后的 MockPageView。选择现有变体用 override，直接改响应内容用 draft |
| link / hits | 空参数 | 复现地址 / 最近命中，含时间、接口、变体、原因和 patchMiss |
| create / save / publish | 空间和快照（本地用 null） / id、快照和 baseRevision / 本地 id 和目标空间 | id、space、revision |
| delete / revisions / revert | id、baseRevision / id / id、目标 revision、baseRevision | 完成 / 倒序版本列表 / 新版本 |
| proposals / proposal / try / endTrial | 集 id / 集和提议 id / 同前 / 空参数 | 列表 / 含 changes、result 的详情 / 试用状态 / 结束试用的状态 |
| accept / reject | 集和提议 id | 决定结果及相关运行 |
| sampling / samples / sampleScene | enabled / 空参数 / 空参数 | 样本数 / 脱敏样本 / 含“真实”变体与场景的 MockContent 草稿 |
| assist | text，可带 setId、space、fresh（另起一段新对话）、browser（这台浏览器在助手通道里登记的 id，1–128 字符） | conversationId、runId，omem 不认这台浏览器时另有 browserIgnored（一句说明）。后台补当前页面、场景、样本、脚本名和接口路径；把返回的 conversationId 记成这个集（没有集时是这个站点）的当前对话 |
| history | 可带集 id；cached 为 true 时只读本地缓存 | `{conversationId,conversationIds,messages,proposals,source}`：这段对话里本人和助手的话、等着的提议。source 是 cache（只读缓存）、omem（从接口读到，已写回缓存）或 offline（读不到接口，退回缓存）。有集时读 `GET /api/mocks/:id/conversation`；omem 上还没有但缓存记着一段时按对话 id 补读；没有集时按这个站点记下的几段对话 id 逐段读 `GET /api/mocks/conversation?conversationId=`，按时间合成一列 |

`omem-mock:changed` 带的 event 只有 changed 一类（经后台按标签页转来）。run、conversation 这类事件不经后台，订阅它的扩展页面在自己页面里收：`shared/mock-connection.ts` 的 `mockEventBus`（侧边栏用它知道助手这一轮跑完了却没交提议，收到这段对话的 conversation 事件就再读一次 history）。

管理页的集清单不跟标签页，走另一条消息 `omem-mock:library`（`mockLibrary(op, args)`，后台 `background/mock-library-service.ts`，只收扩展自己页面发的）：

| op | 发送什么 | 界面读什么 |
| --- | --- | --- |
| list | 空参数 | 当前连接上能读的全部集（不按站点，`GET /api/mocks` 不带 site）加本地集、离线标志、连接地址 |
| get / create / publish / delete | 同 `omem-mock:command` 的同名操作 | 同上；写完让各标签页重读 |

侧边栏进入 Mock 页时开启 sampling，离开或切换标签页时关闭旧页的采样。sampleScene 也会开启采样。此前未开启时需要在页面触发请求，拿到样本后再生成草稿。确认场景名称和目标空间后用 create 保存，编辑已有集用 save。读提议的新建集可以使用 SSE 给出的预留集 id。

## 边界

页面钩子沿用同步 XHR 的原生行为。跨源 iframe 不接收顶层页面所选集的内容。未授权站点通过 DevTools eval 注入的旧钩子缺少消息桥；新集的流程、脚本和采样需要站点授权。页面启动时钩子最多等 300 毫秒接收配置，超时的首个请求放行。网络流、二进制及五秒仍未结束的响应不作采样正文。

站点范围、选择优先级和执行路径见 `mock-tab-service.ts`、`mock-compile.ts`、`hook-mock-engine.ts` 和 `mock-cdp.ts`。对接真实服务的验收用例在 `chrome/e2e/mock-sets.e2e.test.ts`。

## 界面

2026-11-29 接上了四处界面，读写都经上面的消息，设计说明在 [surfaces/design.md](../surfaces/design.md) 第 11.10 节。

- **共用**：`shared/use-mock-tab.ts` 按 tabId 读 state、发 change，收到 `omem-mock:changed` 合并 150 毫秒后重读；失败抛 `MockCommandError`（带 status 和 409 时的 current）。纯函数在 `shared/mock-view.ts`（变体的种类、命中原因、出处、接口分组、流程顺序、逐行差异、补丁预览、提议画成改动卡、草稿改了几处、409 后重新套、采样场景并进已有的集、从一条请求建接口、导入校验），单元测试 `mock-view.test.ts`。
- **侧边栏**（`sidepanel/MockPanel.vue`）：跟着本窗口当前的网页（`use-web-tab.ts`）；页面看得见时开采样，切走或换标签页时关旧页的；“和助手说”在 `use-mock-assist.ts`：按集分对话（没有集时按站点），提议只认这段对话的（提议和事件的 `conversationId` 对上当前对话；`runId` 只标交提议的那次运行，不用它认，同一个集上别人的、本人以前的对话交的都不显示），试用用 try / endTrial，存下来用 accept，409 时让助手在新版本上重交一份。「新对话」清掉侧边栏里的记录和卡片，下一句带 `fresh`（输入框上方一行“下一句会开一个新对话”，发出前可撤销）。对话记录以 omem 为准：打开、换集、重新连上 omem、一轮跑完、收到这段对话的 conversation 事件时读一次 `history`（先 cached 再接口），本人说的和助手的回答都显示（助手的长回答先收起 8 行），等着的提议从 history 的返回里取、和事件走同一个读详情的入口，同一张卡只留一张（合并规则在 `shared/mock-history.ts`，单元测试 `mock-history.test.ts`）。读不到接口时显示缓存，顶上一句“离线，显示的是上次的记录”。发问时带上这台浏览器（`bridgeBrowserId`，问后台 `omem-bridge:context`，同「选择」发提问），omem 回 browserIgnored 时对话里一行不显眼的“助手这次用不了这台浏览器：……”。场景或选中的维度取值带登录态档案时，场景卡里一行“要用登录态「X」”，本机有这份档案的给「切过去」（`use-user-state-context` 的 `applyProfile`，同 popup 的登录态下拉），不自动切；流程的小段写状态的 `label`。
- **当前对话和缓存记在哪**：`chrome.storage.local` 的 `omem.mock.conversations`（`shared/mock-conversations.ts`）：`[{ scope, setId, conversationId, at, conversationIds?, messages? }]`，scope 是连接的缓存归属（换了 omem 或账号就不算），setId 是集 id、没有集时是 `site:<页面 origin>`（一个站点最多记 5 段对话 id），同一连接同一键只留最新一条，最多 100 条。messages 是上次从 omem 读到的消息，只是缓存：最近的 20 条带，每段最多 30 条、每条 4000 字符；换了一段对话（新对话、别处 fresh）就清掉，omem 说这个集上没有进行中的对话时整条删掉。旧结构（只有对话 id）照常读，当成没有缓存的消息。助手新建的集（预留 id）被接受以后，提议所在的对话记成它的当前对话。
- **DevTools**（`panel/components/mock/`、`panel/use-mock-editor.ts`）：维度表最后一行给每个取值选登录态档案（下拉列本机的档案名，可选“不用”），流程的每个状态可以填名字（`label`，侧边栏显示它，流转仍按 id 指）；草稿按集记在面板里（深层响应式，切页不丢），保存带 baseRevision；409 后 `rebaseDraft` 以新版为底把本人改过的项搬上去，同一项两边都改了的列出来。透传后改的预览对着这个接口最近一次真实响应（网络页记下的，或后台的采样）。
- **popup**（`popup/use-mock-switch.ts`）：总开关和场景下拉，只切换不新建。
- **管理页**（`options/MockSetsSection.vue`）：走 `omem-mock:library`；导入先用 `mockContentSchema` 校验，过了建本地集。

和服务端的约定里界面发现的出入：代码出处是 omem 材料的行（`src:<id>#L起-L止`），扩展不知道文件名，只写“第 12–40 行”；早先的三条（`assist` 不收这台浏览器、对话只存在本地、新对话只能清本地记录）在 omem 加了 `browser`、对话读取接口和 `fresh` 以后已经接上（2026-12-02）；流程状态只有 id 的那条（新对话只能清本地记录、流程状态只有 id）在 omem 加了状态的 `label` 以后已经接上（2026-11-30）。
