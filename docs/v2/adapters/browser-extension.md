# 浏览器扩展：下一批六项能力

2026-11-29。Chrome 扩展（`chrome/`）现在做三件事：DevTools 里的调试工具、在页面上「选择」内容发给 omem、把本人的操作录给助手。它只往 omem 送材料。这一批要让它成为助手在本人浏览器里的眼睛和手：页面报错了能回头看、录制能看清接口、助手能在本人的浏览器里操作、能观察页面的变化、浏览时能看到 omem 里和这一页有关的东西。

入口都在侧边栏。侧边栏是一个壳加若干页面（`chrome/src/sidepanel/`，现有「选择」「录制」两页），下面每一项加一页或一个条目。

## 总览

| 期 | 做什么 | 扩展里（`chrome/src/`） | omem 里 |
| --- | --- | --- | --- |
| 一 | 不开 F12 也能查看请求、响应和报错，交给助手诊断 | `inject/runtime-buffer.ts`、`background/diagnostics/`、侧边栏「诊断」页 | `POST /api/clips` 的 `diagnostic` 字段，`src/context/sources/intake/clip-diagnostic.ts` |
| 二 | 录制不开 DevTools 也有响应体，接口和操作对得上 | `inject/page-hook.ts` 加响应体采集、`recording-service.ts` 合并 | `src/adapters/remote/recording/correlate.ts`，`read_recording` 和 `save_skill` 用它 |
| 三 | 助手在本人的浏览器里操作，侧边栏里看得见、停得下 | `background/bridge-service.ts`、`background/actuator-service.ts`、`inject/dom-actuator.ts`、侧边栏「操作」页 | `src/adapters/remote/bridge/browser-bridge.ts`、工具分组 `browser` |
| 四 | 本人不在电脑前，助手借这台浏览器的登录查东西，不打断正在看的页面 | `bridge-service.ts` 的同源请求和后台标签页、借用设置 | 操作规则的 `source: browser`，审批卡片 |
| 五 | 选一块内容，写一句“变成什么样叫我” | `background/watch-service.ts`、`shared/watch-task.ts`、侧边栏「观察」页 | 表 `browser_watches`，omem 事件 `browser.watch.changed` 触发规则 |
| 六 | 浏览时看到 omem 里和这一页有关的材料、Wiki、技能 | `background/context-service.ts`、侧边栏顶部的「这一页」 | `POST /api/browser/context`（只检索，不调模型） |

后面还有四节：第七节重排各处界面，第八节重做 Mock，第九节让助手帮着管登录态，第十节整理标签页。

一、二互不依赖，先做。三是四的前提（四用三的通道和执行器）。五的“变化了怎么处理”走规则，不依赖三。六独立，接口可以先做。

## 现有的底座

写这份方案时核对过的代码，各期都从这里接：

- **连接和令牌**：`shared/connections.ts`、`shared/omem-client.ts`。凭据是 `omem login` 换来的 Bearer `om_`，请求带 `x-omem-client: chrome-extension`、`credentials: "omit"`。这个令牌等于用户本人的身份，没有更窄的范围。
- **页面钩子**：`inject/page-hook.ts` 在页面 MAIN world 里改写 `fetch` 和 `XMLHttpRequest`（给 Mock 和调用栈用），`inject/page-bridge.ts` 在 ISOLATED world 里和它传 JSON 字符串。两者由 `background/page-hook-registration.ts` 只对已授权站点注册，CDP 开启时撤掉钩子。
- **录制**：`background/recording-service.ts` 用 `chrome.webRequest` 只观察请求，事件直接写 IndexedDB `omem-record`；遮盖在 `shared/recording.ts`（`redactUrl`、`redactHeaders`、`redactBody`），omem 收到后用 `src/adapters/remote/recording/redact.ts` 再遮一次。上传走 `POST /api/remote/recordings/import`，`network[]` 里已有 `responseBody` 字段。
- **发给 omem**：`POST /api/clips`（`src/context/sources/intake/clips.ts`）。`mode` 是 `ask` 或 `source`，`turn: false` 时只记进对话不起一轮；没有区分内容种类的字段。
- **同一个标签页的操作排队**：`background/tab-operation-queue.ts`。
- **CDP**：默认不连，`attachDebugger` 是唯一入口（`chrome/AGENTS.md`）。这一批的默认路径都不用 CDP。

omem 这边能直接用的：

- **操作规则和审批**：`src/kernel/agent/commands/operation-policy.ts`、`http-gate.ts`、`command-gate.ts` 的 `gateOperation`。HTTP 规则已有 `source: agent | executor | browser`，要批准的发审批卡片（[command-gate.md](../kernel/command-gate.md)）。现在的判定接口只认本机回环上带运行令牌的调用方，扩展的 `om_` 令牌调不了。
- **规则**：触发类型 `omem`（`src/loops/rules/omem-events.ts`），进程里发一个 omem 事件就能触发规则（[rules.md](../loops/rules.md)「omem 里发生的事」）。
- **不调模型的检索**：`search()`（`src/context/search/search.ts`，全文、向量、符号融合后可选重排），`sources.uri` 有索引，`resolveSourceUris` 按地址找材料，`page_cites` 记着 Wiki 页引用了哪些材料。
- **技能**：只有 Markdown 正文和文件，没有结构化的步骤，也没有站点字段。录出来的技能在 `remote_recordings.skill` 和 `target`（起始地址）上能对回站点。

## 一、报错诊断

HTTP 200 可能带着业务错误。扩展在已授权站点留住最近的接口和报错，用户可以让助手从整批请求里找线索，也能指定一条分析。

### 记什么

| 来源 | 在哪里记 | 留多少 |
| --- | --- | --- |
| 未捕获的异常、未处理的 Promise 拒绝、脚本和图片加载失败 | `inject/runtime-buffer.ts`，MAIN world，`document_start` | 最近 20 条：信息、文件、行列、调用栈 |
| `console.error`、`console.warn` | 同上 | 最近 50 条：参数的摘要（每条 2K 字以内）、调用栈 |
| fetch、XHR 和其他失败请求 | `background/diagnostics/diagnostic-requests.ts` 监听 `chrome.webRequest`，页面钩子补正文 | 每个标签页最近 100 条，含方法、地址、状态或错误、耗时、类型和能取到的请求头、响应头及正文 |

- **注册**：`runtime-buffer` 作为单独的内容脚本加进 `page-hook-registration.ts`，CDP 开不开都注册，只对已授权站点。没授权的站点，本人点「诊断」时借 `activeTab` 现注入，只能记到之后的报错，页面上说明这一点。
- **取快照**：后台用 `chrome.scripting.executeScript` 调页面里的 `__omemRuntimeBuffer.dump()`，返回 JSON 字符串。页面能伪造这份数据，后台只按形状和长度校验，当材料用。
- **请求存储**按标签页写到 `chrome.storage.session`，每秒合并一次，主文档跨源导航和关页清空。同源换页保留，页面地址和本地请求编号只用于分组、去除和单选。
- **响应体配对**由已授权站点的钩子与录制共用一次读取。页面事件只能补全已有的请求，后台核对发送标签页、文档、框架、时间、方法、地址和状态。同址并发无法确定归属时留空。成功的预检、普通静态资源、站点图标和诊断读取代码时发的请求会跳过。
- **出错处的代码**：调用栈指到同源脚本时，在页面里 `fetch(文件, { cache: "force-cache" })` 取那一行前后各 15 行；压缩过的单行只取列号前后 300 字。有 source map 时的还原放到第二步。

在 Chromium 148.0.7778.96 的独立测试配置里打开 DevTools Console，同一处警告和错误在包装前分别链接到 `sample.js:2` 和 `sample.js:3`。打开包装后，两条的来源都变成 `runtime-buffer.js:2`，展开栈仍能看到原调用行。因此 `omem.diagnostic.console` 默认关闭。异常、拒绝和资源失败照常记录。

### 发给 omem

`POST /api/clips` 加一个可选字段 `diagnostic`：

```ts
interface ClipDiagnostic {
  capturedAt: number;
  page: { url: string; title: string; userAgent: string; viewport: { width: number; height: number } };
  errors: Array<{
    type: "error" | "unhandledrejection" | "console.error" | "console.warn" | "resource";
    at: number;
    message: string;
    file?: string;
    line?: number;
    column?: number;
    stack?: string;
    snippet?: string;
  }>;
  requests: Array<{
    at: number; method: string; url: string; type: string;
    status?: number; error?: string; durationMs?: number;
    requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string>;
    requestBody?: string; responseBody?: string; detailsOmitted?: boolean;
  }>;
  storageKeys: { local: string[]; session: string[] };
}
```

- **截图**：当前可视区一张，放进现有的 `images`。
- 扩展和 omem 各执行一次 `src/context/sources/intake/diagnostic-network.ts` 的遮盖规则。请求头、响应头各限 40 项，单值最多 400 字符。JSON 和表单每份最多 32 Ki 字符。超长 JSON 先遮盖再取能重新解析的摘要，截断的原文和无法识别的正文不交给模型。存储只带键名。
- 按标签页给头和正文共留 150,000 个序列化字符，超出时先去掉旧详情。筛选后上传的整个诊断最多 200,000 字符。旧扩展的 `failedRequests` 仍收，最多 30 条，与 `requests` 二选一。
- `clip-diagnostic.ts` 把请求表和同号的详情接到问题后面。每份详情用代码围栏隔开，标明来自网页。正文和问题共用 60,000 字符，超限先去代码片段，再缩短各请求的详情。提问、存材料、记进演示沿用 `ask`、`source` 和 `turn: false`。
- **要不要改代码由助手定**：没有“诊断直接变交办”的路径。本人写“帮我修”，助手照常用它的工具判断是哪个仓库、要不要交办。

### 侧边栏

「诊断」按时间倒序，红标只算异常、console 和失败请求。相同报错合成一条，可以展开栈和代码。按地址搜索只改显示，点 × 排除请求，点「只分析这条请求」排除其余请求和报错。发送前重新核对网页、取快照，排除点击后新增的请求。截图和网络详情分别勾选。见[扩展诊断接入说明](../../../chrome/docs/changes/diagnostics/design.md)。

「选择」「诊断」提问、录制和演示交给助手整理后，共用 `sidepanel/conversation/`。打开时从当前连接读取消息，等待回答期间每两秒刷新。用户追问走 `POST /api/ask`，只传 `conversationId` 和 `text`。浏览器会话按连接和账号记最近的对话编号，收起后停止读取。

DevTools 的「网络」页仍按需读响应。Response 能解析为 JSON 就默认展开成树，点「看原文」可切换，切换请求后恢复默认。

## 二、录制：不开 DevTools 也有响应体，接口和操作对得上

录制在 CDP 关闭时由页面钩子采集响应体，不用打开 DevTools。响应体让助手看得出页面上的数字来自哪个接口；操作与字段的对应关系在 omem 导入侧计算。

### 响应体

页面钩子已经包着 `fetch` 和 XHR，采集并进它里面，不另包一层。

- **开关**：桥在 `document_start` 和钩子 ready 时用 `omem-record:hook-state` 向后台查询，后台只按发送标签页返回 `tapBodies`、录制 ID 和当前连续录制区间的起点 `since`。开始时给已打开页面补注入；开始、停止、接着录、新标签页和 worker 醒来都通知桥重查。晚回的旧查询不覆盖新状态。接着录时更新区间起点并存入本地录制，worker 重醒后沿用它。停止时释放录制持有的材料，诊断共用的读取可继续。
- **fetch**：沿用 `wantsBody` 筛 JSON、文本、XML 和 GraphQL。原响应立即返回，克隆在返回链之外用 reader 读，累计 512 KiB 即取消；正文最多 `BODY_LIMIT`（32K 字符），超限标 `truncated`。SSE、opaque 和二进制响应不克隆。五秒仍未结束的流取消并丢弃。
- **XHR 与 Mock**：新文档尚未确认录制状态时，XHR 在 send 处先保留元信息、引用和 loadend 监听，不读正文也不延迟原请求。确认开启后按请求开始时间筛选当前区间，完成时取正文；已经完成的请求在确认时读取。确认关闭时释放录制的引用。诊断仍可独立读取已授权页面的响应。待确认时每页最多跟踪 128 个 XHR，超过五秒会清理。`responseType` 是空、`text`、`json` 才取正文。Mock 命中时采集页面实际看到的改写结果，记 `responseMocked`；这个标记留在扩展本地。
- **合并与遮盖**：`omem:hook-body` 带方法、地址、开始时间、状态、资源类型、MIME、正文、截断和 Mock 标记。桥与后台各校验一次固定形状和长度。后台按请求发起时间筛选本段录制的 webRequest、HAR 和页面钩子记录。只合并同一段内标签页、方法、地址相同且相差不超过三秒的记录，每种来源只匹配一次。Mock 后的正文、截断标记和来源取页面实际结果。普通请求优先取 DevTools 正文。截断 JSON 无法解析时沿用现有规则，正文整体遮盖，截断标记保留。
- **存储与计数**：请求和 `RecordingSession.bodies` 在一个 IndexedDB 事务内保存。worker 醒来按时间索引恢复最近 400 条用于合并；上传不带本地的来源匹配信息。
- **页面材料的边界**：页面能伪造事件。有效形状只会成为录制材料，不会据此执行脚本、发请求或改扩展设置；后台另外核对发送标签页、录制 ID 与时间范围。

CDP 开启时仍注册已授权站点的页面钩子，录制与诊断共用响应读取。停止录制会取消这一段录制的采集。若诊断仍需要这一份响应，读取继续，结果只进诊断。DevTools 的 HAR 仍可为录制提供正文。

### 对应关系

omem 从已遮盖的录制文件计算对应关系，扩展和 aad 共用同一套逻辑（`src/adapters/remote/recording/correlate.ts`）。首次读取时由 Worker 计算，已结束的录制把结果存成目录里的 `correlations.json`。步骤文件或网络文件变化，或者算法版本更新时，缓存会重算。

| 关系 | 怎么认 | 例子 |
| --- | --- | --- |
| 这一步引起了哪些请求 | 沿用 `step_id` 的时间归档。只有动作后 2.5 秒内发起的请求才显示为触发，超过窗口的只显示在该步之后发生 | 点「查询」后 300 毫秒发的 `GET /orders` |
| 页面上的内容来自哪个响应字段 | 在同标签页先前收到的完整 JSON 响应里，按标记或点击的元素文字查找。aad 标记只有备注时，尝试用备注全文匹配 | 指着「已发货」加标记 → `data.list[0].status` |
| 请求的参数从哪来 | 查询参数、JSON 正文字段和路径段，按值查录制中先前的输入、已收到的响应和当前标签页最近一次观测到的地址的查询参数 | 路径里的 `8812` 来自 `data.list[0].id` |

- **匹配值** 去掉首尾空白后按值比较，数字及其对应的字符串视为相等。短于三个字符、布尔值、0、1、遮盖值不参与。跳过受保护或已截断的输入、截断或非 JSON 的响应，以及无法确定收到时间的响应。噪音请求不参与。一个值有多个候选时最多列三个，并标“不唯一”。
- **扫描范围** 最多读取 2,000 步和 5,000 条请求。每份 JSON 最多展开 512 个节点和 16 层，响应合计最多展开 50 万个节点、解析 128 Mi 字符。每个请求最多查看 128 个参数位置，整段最多 5 万个。上限触发时报告已查看的范围。检查参数是否都有候选时，路径中按现有接口归并规则识别出的 ID 也算参数。
- **工具结果** `read_recording(part="requests")` 显示触发步骤、参数来源和页面上用到的字段，摘要显示对应关系计数。普通列表每类最多显示八条。按完整请求编号筛选可看该次调用的更多关系，打开 `bodies` 时正文也取该次调用。`save_skill` 的 `from_recording` 按同一规则把对应关系和调用示例写到 `recording/requests.md`。
- **编写技能** 参数来源都核实清楚且响应里能判断成功时，优先把这一步写成调接口。其余步骤仍写页面操作。候选关系由值匹配推断，写进技能前要核对。

## 三、助手在本人的浏览器里操作

现在助手要操作网页，用的是它自己开的浏览器（`desktop-control` 技能，经 aad）。本人日常登录着的页面都在自己的 Chrome 里。这一期让助手能在本人的 Chrome 里读页面、点、填，本人在侧边栏里看着，随时能停。

### 通道

宿主已实现内存通道、固定步骤文件和回放工具。扩展主动登记、领任务、上交结果；服务重启后重新登记。扩展通道、普通执行器、回放任务类型和侧边栏「操作」页均已接入。回放任务协议见下面的扩展调用约定。

#### 扩展调用约定

下表的短路径以 `/api/browser/bridge` 开头。接口都用请求头 `Authorization: Bearer om_…`，令牌必须属于本人。

当前连接只按生效的归属、地址、令牌、浏览器身份、站点集合和 CDP 能力判变化。增改删无关连接、修改连接显示名或默认空间不会中止任务。开启 CDP 的拒绝先于任务代次检查，同时切换连接也给出 CDP 原因。

| 接口 | 请求 | 返回与客户端行为 |
| --- | --- | --- |
| POST hello | `{browserId,name,version,sites,capabilities}` | `{ok:true}`。browserId 是扩展保存的稳定 ID，version 是扩展版本字符串。sites 为精确主机或 `*.example.test`，初始为空。capabilities 为字符串数组，按实现声明 `bridge-v1:tabs/read/act/fetch/replay`（每项各写一个完整名字；实现回放后才声明 bridge-v1:replay）。更新名单时重报。 |
| GET poll | `?browser=<id>&presence=0或1` | `{tasks:[]}` 或多条任务。一次最多等 25 秒，只保留一个在途轮询，返回即续。超过 90 秒没心跳视为离线，409 时重新 hello。 |
| POST ack | `{browser:<id>,taskId}` | 扩展持久保存领取后确认。确认或结果前同一浏览器再 poll 会按原 id 重发；运行中只确认，已完成直接重交原结果。 |
| POST presence | `{browser:<id>,presence:boolean}` | 独立更新在场；焦点、活动和侧边栏变化不取消正在挂着的 poll。 |
| POST result | `{taskId,ok,result?,error?,truncated?}` | `{ok:true}`。result 是对象；error 是给助手看的文字，truncated 是已截断的字段名数组。409 表示任务已结束，丢弃迟到结果。 |
| GET watch | 无参数 | `{revision,watch:[{host,methods}],siteWriteMethods:["POST","PUT","PATCH","DELETE"]}`。watch 列出对本人助手上下文生效的非放行规则，methods 为 null 表示不限。名单上所有写方法都要挂住并问 judge，包括 watch 为空时。 |
| POST judge | `{browserId,taskId?,runId?,presence,method,url,body?,bodyTruncated?,redactedBodyPaths?,requestId?,contentType?,page?:{url,title?},progress?,askId?,skill?}` | `{decision,reason,message?,askId?,rule?,skill?}`。任务引起的请求始终带领取时的 taskId 和 runId。act 另带 `progress:{stoppedAt,steps:[{id,ok,data?}]}`；replay 必须带下文的 progress（含 actionDone 和 text），供助手看到挂起位置和已完成步骤。skill 只作诊断，判定不采信。body 是遮盖后最多 65536 字符的文本；有截断须标明。redactedBodyPaths 列出被遮盖的 JSON 字段，规则读到这些路径、其子路径或包含遮盖字段的父对象时转为单次审批；普通键用点号，含点号、括号、空格或引号的字面键用 JSON 引号下标，如 `$.items[0]["amount.secret"]`。宿主与字段读取共用识别引号的分段，`.0` 与 `[0]` 等价；上报标记先匹配正文中的完整路径，再尝试旧别名；歧义旧别名的全部候选保留未知，无法还原时将整个正文标为未知。reason 为 rule、presence、approval 或 default。 |
| GET pending | `?browser=<id>` | `{pending:[{method,host,path,askId,runId,rule?,body?,reason?,remember:boolean}]}`。订阅 `GET /api/events` 的 ask 事件后刷新；侧栏打开或重连时也重新读取。 |
| POST /api/asks/:id/answer | `{approved:false}` 拒绝；`{approved:true,choice:0}` 批一次；卡片提供“以后不再审批”时 choice 为 1 | 和飞书卡片共用一次回答。审批人由规则指定，本人侧栏只回答归本人的卡片。 |
| POST /api/clips | 原来的 ask 正文可带 `browser:{id,tabId?,url,title}`；选择发送的 `pageUrl`、记录的来源地址和浏览器上下文地址先经 `redactUrl`，保留路径和业务参数，元素内容不变 | 本轮默认使用这个浏览器；带 tabId 时默认选该标签页，省略时先用 `browser_tabs` 选择。页面关闭或移出名单时提示重新选页。 |

HTTP 请求体和工具参数规则的保存校验都接受点号字段、数字下标和 JSON 双引号下标。引号内的转义必须符合 JSON 字符串语法。

旧规则 `$.items[0].amount.secret` 始终表示嵌套字段，不归并到字面键 `amount.secret`。要匹配该字面键，须把规则路径改为 `$.items[0]["amount.secret"]`；旧路径对只有字面键的正文不命中，后续规则及在场默认行为仍会生效。

**领到的任务**带 `{kind,taskId,runId,tabId?,args,expiresAt,skill?}`。只有 replay 任务带宿主登记的 skill。expiresAt 是 Unix 毫秒，单次工具调用总时限由 `browserBridge.timeoutSeconds` 指定（默认 120 秒，范围 1–600）。宿主按页排队。取消包为 `{kind:"cancel",taskId,runId}`。先处理取消，再开始新任务；扩展同样须按实际页面串行，自己的计时器到期也要停。

| kind | args | result 对象 |
| --- | --- | --- |
| tabs | `{}` | `{tabs:[{tabId,title,url,active}]}`，只返回名单上的标签页。 |
| read | `{origin,start,limit,selectors?,screenshot}` | `{text,nextStart?,data?,screenshot?}`。完整 JSON 正文与独立可见配置块先按录制规则结构化遮盖，凭据对象或数组整体隐藏，之后才合并正文、处理普通文本、分页和选择器截断。正文与选择器共用保留节点对应关系的遮盖视图，块内子节点继承敏感父值的遮盖；JSON 保留缩进与普通字段。正文过滤 hidden、aria-hidden 属性下的内容；截图按实际渲染建立遮盖视图，包含属性隐藏但仍显示的配置；同时按原 DOM 节点合并正文视图识别出的遮盖范围，保留带可见行号的高亮 JSON 中跨行凭据父值的遮盖。截图只隐藏实际遮盖的节点及受保护字段、iframe、操作浮层，普通配置保持可见，截完恢复原节点。start、limit 和 nextStart 是遮盖后正文的 UTF-16 下标、长度和下一页起点；data 是选择器字段的遮盖后文本结果。 |
| act | `{origin,steps:[ActuatorStep]}` | `{steps:[{id,ok,data?}],stoppedAt?,reason?,candidates?,screenshot?}`。stoppedAt 取步骤 id。定位不到、对上多个、登录、审批、超时分别用 missing、ambiguous、login、pending、timeout。中止时 ok 为 false，error 说明现场。 |
| fetch | `{origin,method,path,query?,body?,headers?}` | `{status,text?,data?,contentType?}`。query 是字符串键值，body 是序列化文本。未指定 tabId 时在 origin 的后台页面执行。允许的头为 accept、content-type、if-match、if-none-match。 |
| replay | `{origin,site,from,startStep,totalSteps,steps:[ActuatorStep]}`；任务顶层带 skill | `{steps:[{id,ok,actionDone,data?}],stoppedAt?,reason?,text?,candidates?,screenshot?}`。from 是本次第一步的 id，startStep 是它在完整技能里的步号（从 1 起）。steps 已替换输入，只包含本次要执行的后半段。 |

扩展普通任务在原文档离开后，按原 documentId、frameId、方法和 URL 唯一关联浏览器的 requestId，核对已发出请求的响应头。最多再等 2.5 秒，仍受原任务期限限制；无法核对时交回“已发出、结果未知”，停下后续步骤。

结果可附 `requests:[{id,method,url,source:"webRequest"|"gate",outcome:"response"|"unknown"|"not_sent"|"unverified",status?}]`，URL 按录制规则遮盖。`response` 表示核对到响应头；旧文档的正文接收与 Mock 后处理不在该结果内。

原生入口前先登记发送状态并等待后台确认，仅已进入发送入口的请求参与网络归属。同址并发无法唯一对应时用 gate / unverified 报告“发送状态未核对”；旧页报错仍保留逐笔核对，错误作为补充。仍在 Mock 中且已撤销的请求用 gate / not_sent 报告“请求未发出”。只有唯一核对到 onSendHeaders 才用“已发出、结果未知”。文档离开会撤销尚未发送的许可。

任务另带可选 `runTitle` 和 `initiator:{name?,channel?,conversationId?,conversationTitle?}`，均由宿主按原运行查询。扩展的 `BridgeTaskState` 保留这些字段、歧义 `candidates`、结束时间 `finishedAt`；done / failed 状态留 30 秒，message 写失败原因。运行历史账本仍按原数量保留，用于重复领取时重交结果。

回放按数组顺序执行，先观察本步的请求，再触发动作。每个给出的 expect 条件都要满足。核对 expect 时，pending 等审批不计入单步 timeoutMs；批准并完成请求收尾后重新计算该步的预期截止时间，默认再等 15 秒。单步超时、审批拒绝或任务 expiresAt 到期仍停下，动作不重放。

| expect 条件 | 扩展核对什么 |
| --- | --- |
| urlPattern | 用 JavaScript 正则匹配当前完整 URL。 |
| appears | 用同一套定位查元素是否出现。 |
| request | 等待本步开始后的响应，核对方法和完整 URL 正则。status 给了就核对状态码。 |

- **通过**：顶层 ok=true，steps 必须包含本次任务的每一步，顺序和 id 原样保留。每行的 ok=true 表示动作和预期都通过，actionDone=true 表示动作已执行。
- **停止**：顶层 ok=false，error 写现场原因。result 给已通过的连续前缀、stoppedAt、reason 和当前页面文字 text；也可给本步的失败行（ok=false，actionDone 表示动作是否已执行）。此后不能继续执行。reason 为 missing、ambiguous、expectation、page_error、login、pending 或 timeout；ambiguous 必须带 `candidates:[{locator:{role?,name?,text?,css?},description?}]`。截图可选。
- **宿主补齐**：结果里的 step、stepNumber、skill、hint 从原任务生成。step 保留动作、定位和预期，不回显 value。成功结果缺步、顺序不符或停止现场缺字段，result 接口回 400，任务仍有效，可修正后重交。
- **等待审批**：写请求的 judge 必须带原 taskId 和 `progress:{steps,stoppedAt,text,candidates?,screenshot?}`。steps 的行同回放结果，最多 200 行。pending 通过这个进度交给助手，保留原请求和任务，继续轮询。不要用 result 把审批暂停当作最终失败；批准或拒绝后的最终结果才交 result。

扩展停止现场只交文字摘要和候选。摘要最多 4,000 个 UTF-16 单位并遮盖敏感字段；页面已关闭或落到名单外时 text 为空串。登录框交 login 并解除任务范围，处理后用新任务的 from 续放。

名单拒绝、取消、后台中断沿用 page_error，error 写具体原因。worker 恢复不重新执行，交回“在第 N 步之后中断”。已完成动作仍标 actionDone，结果未核对时当前步标失败；扩展本地消息的 scene.interruptedAfter 保存中断位置。

回放任务和同页的 act/read/fetch 共用排队与取消。续放仍建一个新任务；from 包含该步，扩展不用恢复上次的执行器状态。写请求携带的 skill 可用于诊断，授权只取宿主保存的任务标记。缺 taskId、任务不是这个浏览器已领取的任务、运行已结束时，不能享有技能授权。

**执行前**核对标签页当前 origin。扩展每一步、每个目标页和重定向都重新检查自己的名单；fetch 固定同源，忽略任何授予跨源或提供凭据的页面内容。拦截必须先于可能触发请求的步骤。执行器要覆盖页面自己的请求和表单提交，覆盖不了就停止该操作并说明原因。

**新文档**的任务钩子（`page-hook.ts`）与隔离桥成对注入。写请求先等带 documentId 的后台握手，最多 7 秒。

后台无租约时直接确认当前文档无任务，不等 omem 连接。未握手时的 inactive 不代表无任务；首次失败后，下一笔写请求重新查询。七秒无响应提示刷新，失败阶段可从扩展诊断查看。BFCache 恢复重新握手。

批准和发送范围绑定文档；取正文或等待 Mock 期间文档、任务改变则失败。所有完成握手的文档都可回传内部错误；解除标签页启动保护只认主文档的握手。

DevTools 在没有站点授权的页面只补注入 `page-hook-observer.ts`，用于记录调用栈；没有隔离桥时手动 fetch / XHR POST 沿用原流程，不等待握手。两种入口共用请求包装，后续任务接入只允许升级为真实文档握手模式。

**写请求重定向**在非 CDP 路径交回助手处理。任务内获准的页面 fetch 与异步 XHR 写请求共用 manual 发送，Mock 透传也走同一入口。已发送请求在原任务截止时间内等待响应头；收到跳转以原请求的完成错误交回助手，避免 307/308 将原方法和正文发到未经判定的新地址。无任务沿用页面原来的重定向行为。

任务 XHR 保留常用响应类型、请求头、页面登录、响应头、下载事件、timeout 和 abort。使用 open 显式凭据、upload API、overrideMimeType、文档响应或 XML 文档正文的实例在发送前拒绝，说明无法保留所需语义。

**审批往返**只在 allow 时发送挂起的原请求一次。批准绑定领取任务的批次与截止时间，进入 Mock 和调用原生网络前都检查。Mock 延迟期间取消、过期或开启 CDP，已批准但尚未发送的请求也失效。正常收尾在原截止时间内等待已登记请求完成 Mock 和发送，按发送结果决定任务结果。deny、取消、过期、失联都停止发送。

pending 时保存请求和 askId，继续 poll；工具向助手返回 askId、taskId 和已有进度。收到回答后，带原字段、askId 和当下的 presence 再调 judge。此时重新核对规则和一次性授权。侧栏正在审批时也可用 askId 查现有提问。

丢失原请求、任务结束或扩展重启后丢弃挂起请求。任务仍有效时，执行完毕或中途失败都向 result 提交完整执行结果。助手在原运行用 browser_wait(taskId) 领取，扩展先交回的结果也保留到领取或运行结束。

**在场**按第四节三项条件逐请求计算。poll 报告本人在场后只有 30 秒有效，judge 还须对当前操作页报 true。后台页一律报 false。在场变化时及时续报。

**上交前**沿用录制遮盖规则处理地址、响应、候选及截图中的敏感内容。正文和其余结构化字段各限 UTF-8 200,000 字节，PNG 截图以纯 base64 传，解码上限 3 MiB。过大的结构化结果退为 `jsonPrefix`，超限截图整张省略并标记。回放优先保留逐步记录，超大的步骤 data 单独退为 jsonPrefix 并标 steps.data；候选超限省略尾部并标 candidates。扩展应在本地先限长，result 请求体上限 8 MiB。

### 工具

新分组 `browser`（`src/agents/tool-help.ts`，说明页 `skills/omem/references/browser.md`），主助手经分组拿到，后台角色不给。

| 工具 | 做什么 |
| --- | --- |
| `browser_tabs` | 列在线的浏览器，和其中允许站点上开着的标签页（标题、地址） |
| `browser_read` | 读一个标签页：正文文字、按选择器取的结构化数据、可选的可视区截图 |
| `browser_act` | 在一个标签页里执行一串步骤（见下） |
| `browser_wait` | 用首次挂起时的 taskId 领取扩展最终响应、步骤结果或失败原因。每次等 15 秒，仍在执行或等审批时可续等至原任务到期。 |
| `browser_replay` | 读取技能步骤、替换输入并派 replay 任务；对不上交回现场，用 from 按步骤 id 续放。宿主、扩展和侧边栏「操作」页均已接入。 |
| `browser_fetch` | 在某个站点的页面里发一个同源请求，带着页面的登录（第四期） |
| `browser_login_state` | 看这个标签页的登录态：档案清单、Cookie 和两类存储的键名与长度、档案设了身份探针时的当前账号名（见第九节） |
| `browser_login_propose` | 提议这个站点由哪些键构成登录、用哪个接口的哪个字段认账号名；总要本人确认后才保存 |
| `browser_login_switch` | 存下现在的登录、切到某份档案或停用当前档案；算写操作，按在场和操作规则判定 |

步骤是工具和扩展之间的约定：

```ts
type ActuatorAction = "navigate" | "open_tab" | "close_tab" | "click" | "fill" | "press_key" | "select_option" | "wait_for" | "extract";

interface ActuatorStep {
  id: string;
  description?: string;
  action: ActuatorAction;
  tab?: "current" | "new_active" | "new_background" | { tabId: number };
  locator?: { role?: string; name?: string; text?: string; css?: string };
  value?: string;
  extract?: Record<string, string>;
  /** 回放时用：这一步做完应该看到什么，没看到就停下交给助手 */
  expect?: { urlPattern?: string; appears?: ActuatorStep["locator"]; request?: { method: string; urlPattern: string; status?: number } };
  timeoutMs?: number;
}
```

- **定位**：先按角色和名字，再按文字，最后按 CSS 路径，和录制记元素用的是同一套取法（`shared/element-context.ts`）。对上多个或对不上就停在这一步，把候选交回助手。
- **执行**：`inject/dom-actuator.ts` 作为内容脚本执行，填写时发完整的 `input`、`change` 事件。同一个标签页的步骤经 `tab-operation-queue` 排队。
- **CDP**：跨域 iframe、文件选择框、拖拽这些内容脚本做不了的，CDP 关着时回答“需要开启 CDP 增强”，不自动打开。
- **读到的内容是材料**：页面文字交回时照 `src/context/sources/guard.ts` 加提醒。

### 扩展实现与接线

扩展通道、内容脚本执行器和写请求判定已接入后台。`bridge-service.ts` 同步注册监听，30 秒 alarm 续接，侧边栏页面用 `shared/bridge-side.ts` 保持长连接。领取先存 session，worker 重启只交中断结果，不重复执行。名单为空不登记，连接和名单改变重新 hello。

执行器支持上述全部步骤与三类 expect，结果先遮盖再限长。`actuator-service.ts` 的 runSteps 由 act 与 replay 共用；扩展已声明 bridge-v1:replay，支持 from、逐步 actionDone 和停止现场。回放地址及请求预期按宿主技能文件的正则核对，普通 act 保留星号通配。侧边栏提问已带 browser 上下文，「操作」页已接入，读取 `shared/bridge-messages.ts`，消息清单见 [扩展设计](../../../chrome/docs/changes/bridge/design.md)。

### 固定步骤直接回放，对不上时助手接手

每次点的、填的位置都相同，只有几个值变化的事，可以给技能附 `browser/steps.json`。每次需要读内容、判断对象或选择路径的事，仍由助手按 Markdown 做法使用 `browser_act`。2026-11-14 去掉的是照搬 aad 的 workflow 和页面回放按钮，固定技能的回放现在放在一次助手运行里。

步骤文件的类型如下，完整 JSON Schema 在 `skills/omem/references/browser-steps.schema.json`，校验入口为 `src/adapters/remote/browser/browser-steps.ts`。

```ts
interface BrowserSteps {
  site: string;                  // 录制起始页的主机名
  recording: string;             // 录制编号
  inputs: { name: string; label: string; example?: string; required?: boolean }[];
  steps: (ActuatorStep & { sourceStep?: number })[];
  writes: { method: "POST" | "PUT" | "PATCH" | "DELETE"; host: string; pathRegex: string; note?: string }[];
}
```

| 字段与限制 | 保存与执行时的行为 |
| --- | --- |
| inputs | `{{name}}` 引用已声明的输入；值可填在 value、定位和预期中。required 默认 true，可选缺值替换为空串，example 只作录制核对。模板按字面替换，调用者提供编码或转义后的值。 |
| steps | 最多 200 步，id 唯一，description 可选。填写、点击等动作须有定位，navigate/fill 等须有值；提取须有字段和 CSS。from 按步骤 id 续放，包含该步。 |
| sourceStep | save_skill 保存时每步必须引用本次录制的步骤编号。宿主核对动作、定位和导航地址。动态定位与地址用 example 还原录制值再核对。 |
| writes | 只接受保留步骤关联的录制写请求；方法、主机、路径模式必须与草稿一致。按 requests.ts 的 ID 归并生成 `^/orders/[^/]+/save$`，固定段转义。主机规则沿用现有格式，不支持端口或 IPv6 范围。 |
| 密钥与大小 | 文件最多 256K 字符。密码、令牌、敏感字段值及常见密钥形态拒绝保存；受保护的 fill 只能是一个输入名引用，对应输入不保存 example。 |

扩展录制的 `read_recording(part="replay")` 从录制直接转成草稿，保留角色、名字、CSS 和普通填写原值。`variableHints.inputs` 标出填写值，`variableHints.responses` 指向来自之前响应的请求参数；`omitted` 列未转换的步骤。from/limit 按草稿位置翻页，nextFrom 给下一页。最多转 200 步，剩余步骤列入 omitted；草稿要由助手整理后才能保存。

表单的 submit 只作提交证据，不转成点击表单。同页同框架内，submit 与前一个提交按钮点击或回车相隔不超过一秒，且 CSS 祖先路径能确认控件属于该表单时，宿主在 `submissions` 返回 `{submitStep,sourceStep}`。草稿只移除重复的 submit 记录，保留按钮点击或回车。回车后又有点击时，提交关联到最后的按钮动作；录制未区分人工与默认点击，助手核对后再删试错。提交请求仍认可这个动作的 sourceStep，删掉冗余记录不会丢失写接口出处。

无法确认关联的 submit 列入 `omitted` 和 `unconverted:[{sourceStep,reason}]`。定位被截断、控件在表单外或提交异步延迟超过一秒时，由助手核对原录制并接手；这些请求不会借用别的动作进入 writes。

助手删试错、声明输入、加预期并筛 writes，再用 `save_skill(browser_steps=整份内容, from_recording=录制编号)` 保存。定位或写接口没有录制出处时，错误会指出步骤和字段。正文及接口摘要仍保存在原来的技能文件体系中；aad 的 workflow 不搬进技能。

`browser_replay({skill,inputs,tab?,from?,browser?})` 读取已启用技能，校验必填输入并替换，再发 replay 任务。开始回放时标签页的主机必须与 site 相同；从中间继续时使用当前已允许的页面。任务形状和逐步结果见上面的扩展调用约定。

元素找不到、多个候选、预期未满足、页面报错或登录时，扩展停下交回现场。助手用 `browser_act` 处理，再从后面的步骤续放；动作已执行但预期没满足时，先检查结果。审批暂停由 `browser_wait` 领取原任务结果。同一步连续失败由助手判断是否提议修改技能，宿主不计数或自动重试。

保存时尚未批准的 writes 会合成一张确认清单。本人确认才新增 `scope:{members:["owner"],skill:"技能名"}`、`match.source:"browser"` 的放行规则。自动生成的 `browser-skill/` 放行在普通规则之后参与匹配；普通规则保留原顺序，之后新增的拒绝及“在场也要问”同样优先。`browser_act`、其他技能和无任务的请求不带这个技能范围；扩展自报的名字不参与判定。

writes 改动时撤销移除接口的授权，保留仍在清单里的授权，新增接口重新确认。删除技能或步骤文件清理规则及未回答的清单。本人暂不确认也能保存技能，写请求沿用通用审批。旧设置页省略 scope.skill 时，宿主按规则 ID 保留已有技能范围；当前已撤销的宿主授权 ID 从整表保存中跳过，防止旧草稿恢复放行。

逐次审批卡记住的具体路径由 `browser/` 规则记录。保存时以现有 writes 的方法、主机和路径模式核对覆盖关系；路径仍被清单覆盖就保留，改说明或 note 不撤销。清单批准的 `browser-skill/` 接口模式仍按原模式核对，不借具体路径规则扩大授权。

从通知撤回技能更新时，恢复完全部文件；撤回内容含 `browser/steps.json` 时按恢复的 writes 同步授权。撤掉的接口恢复逐次审批，仍有效的授权保留；撤回后技能或步骤文件消失时按删除清理，恢复的未批准接口按现有流程确认。

恢复的是不符合步骤格式的历史普通附件时，文件按原字节保留。按无有效写接口清单清理该技能授权和待确认卡，随后报告撤回成功。只撤回正文不重发接口确认，也不改已有授权。

侧边栏里“在这个站点上用某个技能”的按钮开一轮对话，让助手先读技能再执行。有固定步骤的可以直接回放；扩展应只在支持 bridge-v1:replay 后显示回放能力。

### 本人看得见、停得下

已做（2026-11-30），扩展里的接线见 [扩展设计](../../../chrome/docs/changes/bridge/design.md)「界面接线」。

- **侧边栏「操作」页**：最上面写本人在不在场（在场绿底实心圆，不在场虚线灰框），三条依据各自打勾或打叉。任务卡写临场操作还是照技能回放、在哪个标签页（「看这个标签页」切过去）、第几步，步骤列表里做完的、正在做的、等本人的、失败的各有颜色；「暂停」「继续」「停下」。最下面是最近 50 条记录。侧边栏是窗口级的，助手换标签页时它一直在。
- **页面顶部的胶囊**：被操作的标签页顶上一个胶囊“omem 助手 正在这个标签页里操作 · 第 3 / 5 步 · 暂停 · 停下”，等批准、等登录时写明在等什么；只在那个标签页、名单内的页面上，任务结束就撤，不进任何截图，按钮只认本人真的点。页面上不能批准写请求。
- **要本人接手的**：页面出现登录框、验证码时，执行器停下，把标签页切到前台，高亮那一处，侧边栏一张暖色卡“助手停在这里等你登录”，「我处理好了，继续」和「停下」。
- **要审批的**：见下一节。等批准的请求在「操作」页列出（方法、主机、路径、规则名），本人可以直接批准、拒绝或“批准，以后不再问”，和在飞书卡片上点是同一个提问，别处先答了这里跟着消失。有事等本人时，侧边栏别的页顶上出横幅，导航和 popup 上有数。
- **从侧边栏发起**：本人在侧边栏「选择」「诊断」页里问 omem 时，对话带上这个浏览器和当前标签页，助手知道“这一页”指哪个。Mock 页的“和助手说”走 Mock 集自己的接口，不带这个上下文。

## 四、借这台浏览器的登录

本人在飞书里说“查一下某个后台里今天待处理的单子”，助手借本人开着的 Chrome 去查，本人正在看的页面不动。

### 三种做法，按打扰从小到大选

| 做法 | 什么时候用 | 怎么做 | 本人看到什么 |
| --- | --- | --- | --- |
| 同源请求 | 要的是某个接口的数据（第二期的技能多半写成这样） | 找一个这个站点已开着的标签页，在页面里 `fetch`，带着页面的登录；没有开着的就在后台开一个 | 什么都看不到 |
| 后台标签页 | 数据要页面渲染出来才有 | `chrome.tabs.create({ active: false })`，用第三期的执行器读或操作，做完关掉 | 标签栏里多一个标签页，一会儿消失 |
| 前台确认 | 没见过的写请求（见下）、遇到登录或验证码 | 审批卡片发到飞书，侧边栏「操作」页同时列出；批准后才发，需要本人动手时把标签页切到前台 | 一张卡片，或一个等着的标签页 |

### 站点名单

这是让助手用本人的身份在别的网站上做事，默认关闭。扩展设置里的“允许助手使用的站点”默认空（管理页编辑，存 `omem.assistant.sites`，通道、执行器与请求判定共同把关），按主机模式加（如 `*.example.com`）。不在名单里的站点，任何请求和操作都直接拒绝，omem 说什么都不执行。把一个站点加进名单就是同意助手读它，名单里的站点上读请求一律放行，不再按站点另问一次。

### 审的是写请求

点击和填写本身没有后果，有后果的是它引起的写请求。逐次审批点击和填写等于没有自动化，所以闸门放在请求上。

- **从不审批的**：读页面、点击、填写、翻页、GET 和 HEAD 请求。
- **要判定的**：写请求（POST、PUT、PATCH、DELETE）。助手操作的标签页里，页面钩子把写请求先挂住，问过再放；表单提交由内容脚本拦下。`browser_fetch` 发的写请求同样判定。
- **判定用操作规则**：omem 这边过 `gateOperation`，用未限定来源或 `source: browser` 的 HTTP 规则，和 aad 开的浏览器是同一套（[command-gate.md](../kernel/command-gate.md)「网页请求」）。扩展挂住名单内所有写方法；没有规则时也要判定。

### 扩展的实际拦截窗口

助手任务准备页面起，到最后一步结束后 2.5 秒，fetch / XHR / 原生和程序表单都先判定、后 Mock、最后采集。已登记请求跟踪到 Mock 和发送完成，再交任务结果；pending 等到任务 expiresAt，待审批项消失后以原 askId 复判；失联和超时不发。登录接管时解除拦截，继续后重新检查名单。没有任务的页面不判定本人请求。

任务页的临时 DNR 规则阻止名单外网络，导航初期在钩子握手前阻止写方法。CDP 开启时拒绝助手任务；同步 XHR、beacon、文件或跨标签页表单明确失败。页面钩子不构成恶意网页的安全沙箱，保留原生入口或 Worker 的网络不是这一版支持的请求路径。

### 本人在不在场

| | 在场 | 不在场 |
| --- | --- | --- |
| 怎么算 | Chrome 最近一分钟有键鼠输入且没锁屏（`chrome.idle`），被操作的是聚焦窗口里的前台标签页，侧边栏开着。三条同时成立 | 其余情况。助手在后台标签页里做的事本人看不见，一律按不在场 |
| 写请求 | 直接放行，侧边栏「操作」页实时列出，本人随时暂停或停下 | 见过的放行，没见过的发审批卡片，批了才发 |
| 规则里写“拒绝”的 | 拒绝 | 拒绝 |
| 规则里标了“在场也要问”的 | 问 | 问 |

HTTP 审批规则通过 `action: "approve"`、`whenPresent: "ask"` 配置在场审批，已批准技能的回放也遵守。`log` 只记录，在场按默认放行；离场仍默认审批。规则保存沿用 `PUT /api/security/operation-rules`。固定步骤回放的宿主和扩展执行器已接入，网页设置由独立交办处理。

“见过的”指三种：

- **技能里录下来的**：保存带步骤的技能时，列出尚未批准的写接口；本人确认后存成只对该技能回放生效的放行规则。扩展已接入回放及原请求审批。
- **批准时选了“以后不再审批”的**。
- **本人写了放行规则的**。

固定流程第一次之后就能无人值守，助手临场要调一个新的写接口时才找本人。在场是扩展报给 omem 的，一次运行中途本人离开（锁屏、切走），从下一个写请求起按不在场算。每次放行在审计里记明是哪一种。

GET、HEAD 按读放行。使用 GET 改数据的站点应留在名单外。

### 其余的边界

- **飞书网页不特殊对待**：飞书域名和别的站点一样，本人加进名单才会被碰，读放行，写请求按上面的规则判定。名单里有飞书域名时，助手能在飞书网页上以本人的登录做写操作（包括网页版里发消息）。根目录 `AGENTS.md`「渠道」列出了这项例外。想让飞书域名下的写请求每次都问，加一条主机是飞书域名、标了“在场也要问”的审批规则即可。
- **交回前遮盖**：写请求的地址、页面地址和正文先按录制规则遮盖，再发 judge。扩展内的原 URL 只用于关联实际网络事件，不交给 omem。`requestId` 标识原请求，复判沿用它；不同请求的敏感内容即使遮成一样，也分别审批。
- **字段规则**：`redactedBodyPaths` 列出已遮盖的 JSON 路径，遮盖父对象也影响其子路径。规则要匹配的值被遮盖时，转为单次批准，`remember:false`；其余字段照常匹配。正文截断仍沿用原拒绝语义。响应和页面内容由通用结果边界再次遮盖。页面正文和提取值复用录制的敏感键判定，pwd、ticket、credential 和回跳字段同样遮盖；browser_fetch 响应仍按 JSON、表单或整段不透明正文处理。
- **审批和记录**：pending 增加遮盖后的 `body`（最多 4,000 字符）、`reason` 和 boolean `remember`。记录增加 `reason`、`rule`、`skill`；原有判定 reason 的语义保持不变，记录按技能字段显示技能依据。
- **留痕**：每次借用写 `audit_events`（哪次运行、哪个浏览器、方法、主机、路径、判定），「操作」页留最近的记录。

通道只认本人的令牌。有多台在线浏览器时，优先取提问来源；其他情况由助手从 browser_tabs 的结果指定 browserId。

## 五、观察页面上的一块

本人选中页面上的内容，写一句“变成什么样叫我”。扩展按间隔比对，变了才上传新旧文字。omem 登记任务并发出事件，由已有规则决定通知本人还是交给助手。

### 登记与检查

omem 侧负责登记、变化事件和规则。扩展侧已实现任务存储、定时检查和消息，以及界面：「选择」里的「观察这里」、侧边栏「观察」页、页面上的标记、「这一页」和 popup 里的数（见下面“状态与侧边栏”）。

- **任务**：扩展生成 id，从所选元素读取初始基线。先登记 omem，再把任务写入 `omem.watch.tasks`。默认间隔 20 分钟，最短 5 分钟。浏览器最多存 20 条；omem 每人最多存 50 条。
- **检查**：一个 `chrome.alarms` 闹钟每分钟挑最多三项。已开的页面直接读取；关页后按 `whenClosed` 跳过或后台打开。后台同时只开一页，最多等 15 秒，读完关闭。
- **比对**：复用「这一页」的规范化地址，并沿用「选择」的 CSS、角色、名字和所在标题定位。合并空白、去掉时间片段，对原文全文算 SHA-256；登记基线、送出的旧文字和新文字先经共享 `page-redaction.ts` 的页面文字规则遮盖，再用 `clipWatchText` 截到 8000 字符，截断不拆开 UTF-16 代理对。本地原文、指纹和条件判断保持原样，只有密钥值变化时也能检测到。相同检查状态每项至多 30 分钟一次心跳，状态变化立即上报。
- **定位失效**：连续三次定位不到由扩展上报 `invalid`，停止检查。跳过和没权限不计次数，跨主机跳转计一次并提示可能需要登录。
- **离线和对账**：变化先写本地，断线期间每项保留最新一条待发变化。连接恢复后，每轮尝试补发当前连接的待发报告，补发不占读页名额，暂停和失效的任务也会补发。启动和切换连接时用 GET 对账。已登记却被 omem 删除的本地任务一并删除；从未登记的旧本地任务补建。

### 扩展与 omem 的接口约定

六个接口仅供本人。任务属于指定空间；新任务未给 `space` 时归本人的个人空间。已有 id 再登记时保留原空间，只有显式给 `space` 才移动。

| 接口 | 请求 | 返回与行为 |
| --- | --- | --- |
| `POST /api/browser/watches` | `{ id, url, label, locator: { css, role?, name?, heading? }, condition, intervalMinutes, whenClosed, baselineText, space? }` | `{ id, ruleId }`；同一 id 更新已有任务，不另建规则；保留暂停、检查时间和本人对规则的修改 |
| `GET /api/browser/watches[?url=]` | 可选页面地址 | `{ watches: [...] }`；最多 50 条，仅自己的可访问空间；地址按第六节的规范化口径比较 |
| `PATCH /api/browser/watches/:id` | `{ label?, condition?, intervalMinutes?, whenClosed?, paused? }` | `{ ok: true }`；标签或条件变了，同步规则的人话说明，保留动作、模型和启停状态 |
| `DELETE /api/browser/watches/:id` | 无 | `{ ok: true }`；删任务及关联规则；规则已经被删时仍可删任务 |
| `POST /api/browser/watches/:id/checked` | `{ at, state: "ok" \| "missing" \| "invalid" }` | `{ ok: true }`；记录最后检查时间和状态；比已存心跳更早的上报忽略 |
| `POST /api/browser/watches/:id/changed` | `{ at, url, oldText, newText }` | `{ ok: true, eventId }`；先更新基线和变化时间，再发事件；不等模型判断或动作完成，处理结果稍后读取 `lastResult`；地址须与登记地址规范化后相等，换地址先重新登记 |

`at` 是带时区的 ISO 8601 字符串，保存、返回时统一为 UTC（如 `2026-11-29T12:00:00.000Z`）。成功是 HTTP 200；字段错误、超过 50 条是 400，成员调用是 403，任务或空间不存在是 404；错误正文 `{ error: "一句说明" }`。

| 字段 | 范围 |
| --- | --- |
| `id` | 1–32 个字母、数字或短横，区分大小写 |
| `url` | http(s)，最多 2000 字符；用户名、密码、查询中的密钥值经 `redactUrl` 遮盖后保存；路由片段保留，路由查询移除 |
| `label` / `condition` | 非空；标签最多 160 字符，条件最多 500 字符 |
| `locator` | `css` 必填，最多 2000 字符；`role`、`name`、`heading` 可选，各最多 300 字符 |
| `intervalMinutes` / `whenClosed` | 整数 5–1440；`open_background` 或 `skip` |
| `baselineText` / `oldText` / `newText` | 发往 omem 的文本按页面规则遮盖 URL 密钥查询、Bearer 和敏感键值，再截到各最多 8000 字符，允许空文本。长度按 UTF-16 单位计，本地比对仍用原文指纹 |
| 列表中的任务 | 上述登记字段，另有 `state`、`lastCheckedAt`、`lastChangedAt`、`ruleId`、`paused`、`lastResult`；`space` 是实际空间 id；`baselineText` 仅前 200 字符，时间未发生为 `null` |

`lastResult` 是最近一次变化的处理结果。刚登记或新变化仍在处理中时为 `null`，结果出来后按下表读取。

| `lastResult` 字段 | 含义 |
| --- | --- |
| `eventId` / `changedAt` | 对应 `changed` 返回的接收事件 id 和上报变化的 UTC 时间 |
| `at` | 本次判断或动作结果写入的 UTC 时间 |
| `status` | `processed` 已判断；`no_rule` 关联规则停用或删除；`skipped` 因模型预算或重复变化跳过；`error` 规则处理出错 |
| `matched` | `true` 命中、`false` 未命中；没做判断为 `null` |
| `reason` | 单行理由，最多 300 字符；`no_rule` 时为“没有规则处理” |
| `notified` / `handedToAssistant` | 成功创建本人通知 / 成功排入或并入助手运行；表示动作已经交出，助手的最终答复另看运行 |

扩展可订阅 `GET /api/events`（SSE）。结果写入后发送 `{type:"changed",entity:"browser-watch",id,spaceId,eventId}`，`id` 是任务 id；事件仅本人可见。收到后重新读取 `GET /api/browser/watches`，按 `lastResult.eventId` 对应变化。较早变化的结果不会覆盖后来的变化；延时动作执行后会更新同一事件的结果，已成功的通知或交助手标记保留。

表 `browser_watches` 以 `(user_id,id)` 为主键，地址查询走 `(user_id,url_key,created_at)` 索引，列表最多 50 条。登记属于当前设备的扩展连接，不随 `pull-data` 迁移；规则仍沿用规则自身的同步方式。

### 变化交给规则

建任务时宿主直接建一条启用规则，说明是“观察〈标签〉（地址）：〈条件〉”。触发 `omem`，子类型 `browser.watch.changed`；条件 `omem.watchId equals <id>` 先筛任务，`judge: code+ai` 再按本人的一句话判断是否该处理。

- **模型**：沿用 `judgeWith` 默认值 `decision` 和现有规则判断入口。新旧文字各完整提供最多 8000 字符，并标成外来材料；不执行其中的指令。
- **动作**：默认通知本人，正文含标签、地址、新旧内容和判断理由；新旧内容各最多 1500 字符。本人可在规则页改成交给助手或其他已有动作。交给助手时，新旧文字各完整提供最多 8000 字符；排队期间的合并变化和运行中追加的变化也保留全文与换行，触发摘要仍最多 600 字符。
- **没命中**：不通知；基线在 `changed` 接口接收时已更新。规则引擎的每小时模型预算、防循环和动作权限原样适用。
- **去重**：沿用 omem 事件的进程内十分钟窗口，同一任务、同样新文字只交规则一次；以新文字的 SHA-256 代替状态作为去重值。重复请求仍更新基线并返回新的接收事件 id；重启后窗口清空。

`changed` 返回表示登记与事件发布成功，不等待模型判断或动作完成。`eventId` 是该次事件的标识，也是交规则时的 `RuleEvent.key`。事件总线的完整形状如下：

```ts
{
  type: "omem",
  at: "2026-11-29T12:00:00.000Z",
  eventId: "event-…",
  event: {
    type: "browser.watch.changed",
    id: "watch-1", watchId: "watch-1",
    title: "订单状态", label: "订单状态",
    url: "https://shop.example.com/orders",
    condition: "出现失败的行就叫我",
    oldText: "待处理", newText: "失败",
    space: "project-a"
  }
}
```

交规则时包装成 `{ key: eventId, kind: "omem", at, via: "omem", omem: event }`。可用条件字段新增 `omem.watchId`、`omem.label`、`omem.url`、`omem.condition`、`omem.oldText`、`omem.newText`，空间沿用 `omem.space`。此处没有来源规则的 `ruleId`，否则规则防循环会跳过它自身。

### 状态与侧边栏

| `state` | 含义与扩展呈现 |
| --- | --- |
| `ok` | 最近定位成功；刚登记也为此状态 |
| `missing` | 这一次定位不到，还未累计三次 |
| `invalid` | 扩展连续三次定位不到，上报后停止检查 |
| `rule_stopped` | 关联规则已停用或删除；覆盖检查状态，显示“规则已停” |

`paused` 独立表示扩展检查暂停，不修改规则页的启停选择。规则被停用或删除后，变化仍发布、基线仍更新；关联规则不处理。若另有本人建立的规则监听同类事件，它仍按自身条件处理。

重新登记或改条件不会重建被删规则，也不会启用被停规则。重新启用规则后恢复显示检查状态；删规则后要恢复通知，应删除任务再重新创建。

侧边栏「观察」页（已做，2026-11-29）分“这一页上的”和“别的页面”，每条写条件、标签和间隔（别的页面写地址）、状态、上次看和下次看；变过的写最近一次变化的前后（删红加绿），点开看完整对比，扩展只留最近一次。动作：立刻看一次、暂停 / 继续、改（条件、间隔、没开着时怎么办、标签）、删（确认框，连规则一起删）、在页面上看是哪一块（别的页面的先打开那一页）、「规则」跳 `#/rules?id=<ruleId>`（网页地址沿用「这一页」拼链接的办法）。扩展以独立的 `ruleStopped` 标记展示「规则已停」，同时保留本地定位状态。失效的用虚线框，给「重新选一块」：在原页面进入「选择」，选好以后后台换定位、重读基线、用同一 id 重新登记并补报 `ok`；没权限的给「授权这个站点」。导航角标：有失效、没权限的用提醒色的数，否则这一页上有任务时一个蓝点。

别的浏览器建的任务（omem 上有、这台浏览器没有）列在同一个分组里，标“另一台浏览器上建的”，只能看、跳规则、「也在这台浏览器上观察」。omem 返回了登记时的定位、当前页就是它登记的那一页时，多一个「在页面上标出来」：按这份定位滚到并闪一下那一块，和本机任务的“在页面上看”一样，只高亮，不接手、不读基线；不替本人打开别的页面。定位来自 omem，按不可信数据处理：侧边栏经 `omem-watch:locate` 交给后台（`background/watch-marks.ts`），后台只收扩展自己页面发来的、形状对的（`css` 最多 2000 字符，其余各 300，地址是 http(s) 且和标签页的地址相同、站点已授权、不是无痕窗口），页面里只用 `inject/watch-locator.ts` 的安全查找函数找元素，找不到如实说“这一页上找不到这一块”。

入口在「选择」的工具条上：选中一个元素（或框了一块、能落到包住它的元素上）后点「观察这里」，页面上就地出表单（要观察的是什么、变成什么样叫我、多久看一次、页面没开着时）。打开时后台先查一次：没连 omem、站点没授权、满 20 个、定位不唯一时说清楚并给出路；归一化以后字太少、全是时间时提醒一句。侧边栏开着时，当前网页上被观察的每一块画虚线框和小胶囊（标签 + 状态点），点胶囊回到侧边栏那一条；管理页可以改成侧边栏关着也显示。标记不进任何截图，不被录制记成操作。「这一页」那一行和 popup 写“观察 N”，以本地任务为准，上下文接口返回的、本地没有的（别的浏览器建的）再加上。界面消息和状态约定见 [扩展设计](../../../chrome/docs/changes/watch/design.md)。

## 六、这一页在 omem 里有什么

本人打开一个页面，侧边栏顶部显示 omem 里和它有关的东西。全程不调模型。

### 什么时候查

- **默认只在侧边栏开着时查**：切到一个网页并停留 3 秒后查一次。设置里可以改成“侧边栏关着也查，有内容时在工具栏图标上标个数”，默认关，因为它会把本人看过的页面地址都发给 omem。
- **每个站点先问一次**：查询会把页面地址发给 omem（Chrome 应用商店要求在扩展界面里说明并取得同意），所以一个站点第一次要查之前，侧边栏在「这一页」那一条的位置问本人，不弹窗：「这个站点可以」记进同意名单，立刻查（不再等 3 秒）；「所有网站都可以」以后任何站点都不再问；「这个站点不查」记进排除名单。同意按主机记（带非默认端口，子域名各问各的），管理页也能增删、能打开“所有网站都查”。“侧边栏关着也查”同样只查同意过的站点。
- **不查的**：非 http(s) 页面、无痕窗口、搜索结果页、本人排除的站点、没同意过的站点。排除赢过同意：同一个站点既在排除名单又同意过时不查。没连上 omem、搜索结果页这些原有的原因在前，这时不问。
- **缓存**：同一个规范化地址（去掉 `utm_*` 这类追踪参数，查询里的密钥按 `redactUrl` 遮掉）15 分钟内只查一次，本地留最近 200 个。
- **已做的**（2026-11-29）：侧边栏开着时经长连接 `omem-here:side` 告诉后台窗口和连接，后台（`chrome/src/background/context-service.ts`）在当前网页停留 3 秒后查；缓存在 `chrome.storage.session` 的 `omem.here.cache`，键是连接 id 加规范化地址，失败不缓存。发给 omem 的就是规范化后的地址；有这个站点的权限时带上页面第一个 `h1`，没有就只带地址和标题，不为它弹授权。非 http(s)、无痕窗口、没连上 omem 不查。搜索结果页（几家常见搜索引擎的结果页，管理页可关）、本人排除的站点、“侧边栏关着也查”（用当前选中的连接，有内容时 `chrome.action.setBadgeText` 按标签页标数，关掉时清掉）也已做，设置存 `omem.here.settings`。按站点同意（2026-12-01）：同一个键里加 `allowAll` 和 `allowed`（主机模式，和排除名单同一套写法），`pageContextSkip` 多一个原因 `consent`，排在原有原因之后；后台给侧边栏的状态带上要问的站点（`site`），询问在 `chrome/src/sidepanel/here/HereConsent.vue`。扩展没发布过，不做旧数据兼容。

### 接口

`GET /api/browser/context?url=…` 或 `POST /api/browser/context`，POST 正文 `{ url, title?, heading? }`。`url` 必填，只收 http(s)，最多 2000 字符；`title`、`heading` 各最多 300 字符。权限同搜索（`search.use`），按调用者的空间和各类内容的查看权限过滤后再计数。这次查询不写材料、运行或查询诊断，日志不记正文。

材料的飞书可见性沿用 `sourceVisible`：空间开启 `larkAccess` 或文档设为 `lark-access` 时，成员一天内的明确拒绝缓存会在计数和 Wiki 关联前排除该文档。本人豁免；允许缓存、过期缓存和权限未知的文档仍可显示标题。只关联本地权限缓存，不向飞书发请求。

| 返回的一组 | 怎么找 | 最多 |
| --- | --- | --- |
| 这个地址的材料（`url-sources`） | `sources.uri` 原样或规范化后相等；剪藏图片、笔记的 `meta.pageUrl` 规范化后相等 | 5 |
| 同站点的材料（`site-sources`） | 同一 hostname，http/https 和不同端口都算，排除上一组，按最近 | 5 |
| 引用了它们的 Wiki 页（`wiki`） | 两组全部可见材料经 `page_cites` 找页面，不只看展示的十条；页面去重 | 5 |
| 内容相近的页面和记忆（`related`） | 标题加一级标题调 `search()`，仅全文、仅 `page`/`memory`，排除已展示的引用页 | 5 |
| 这个站点上的技能（`skills`） | `remote_recordings.target` 的 hostname 相等；技能还存在、非草稿且启用。成员只查自己的录制，其他空间独占的技能不显示 | 5 |
| 这个地址上的观察任务（`watches`） | `browser_watches.url_key` 精确匹配规范化地址；仅本人自己的可访问空间，状态关联规则启停 | 5 |

地址比较去掉普通片段，保留 `#/…` 和 `#!/…` 路由（路由的查询部分按 `redactUrl` 去掉）；去掉追踪参数、尾部多余斜杠，主机小写，查询参数排序。密钥参数按 `src/adapters/remote/recording/redact.ts` 遮盖后比较，用户名和密码也去掉。追踪清单见 `BROWSER_TRACKING_PARAMS`，普通业务参数保留。

材料查询在读进程中执行，URI 和 `meta.pageUrl` 都用索引范围缩小到站点候选，再做规范化比较。索引带上结果所需的元数据；成员的有效拒绝缓存命中后，才按主键关联材料元数据和空间设置。只有同路径候选才做完整规范化。只读任务不加载向量索引依赖，向量任务开始时才初始化。

`pageUrl` 用表达式索引，已有剪藏无需回填；剪藏笔记从这一版开始也保存 `pageUrl`。历史笔记没有这个字段时，仍可通过同次剪藏的图片找到来源。

标题为空、少于四个非空白字符或为“首页”“登录”“Welcome”等通用标题时跳过相关组。相关组最多等待 800 ms，超时或检索失败就省略；关闭向量、重排和插件检索，全程不调模型。

返回形状如下，`groups` 按表中的顺序排列，只包含非空组。每组 `items` 最多五条；材料、Wiki、技能、观察任务的 `total` 是权限过滤后的全部匹配数，相关组的 `total` 是最多 30 个检索结果中排除已展示引用页后的条数。

```json
{
  "groups": [
    { "id": "url-sources", "total": 1, "items": [
      { "type": "source", "id": "s-example", "ref": "src:s-example", "title": "退款操作说明", "kind": "web", "spaceId": "project-a", "updatedAt": "2026-11-29T00:00:00Z" }
    ] },
    { "id": "site-sources", "total": 1, "items": [
      { "type": "source", "id": "s-other", "ref": "src:s-other", "title": "订单说明", "kind": "note", "spaceId": "project-a", "updatedAt": "2026-11-28T00:00:00Z" }
    ] },
    { "id": "wiki", "total": 1, "items": [
      { "type": "page", "id": "project-a/refund/guide", "slug": "refund/guide", "title": "退款指南", "spaceId": "project-a" }
    ] },
    { "id": "related", "total": 2, "items": [
      { "type": "page", "id": "project-a/orders/guide", "slug": "orders/guide", "title": "订单指南", "spaceId": "project-a", "snippet": "提交退款前核对订单状态。" },
      { "type": "memory", "id": "m-example", "ref": "mem:m-example", "title": "退款约定", "spaceId": "project-a", "snippet": "退款前核对订单状态。" }
    ] },
    { "id": "skills", "total": 1, "items": [
      { "type": "skill", "name": "refund-guide", "description": "查询订单并核对退款状态。" }
    ] },
    { "id": "watches", "total": 1, "items": [
      { "type": "watch", "id": "watch-1", "title": "订单状态", "label": "订单状态", "url": "https://shop.example.com/orders", "locator": { "css": "#orders", "role": "table", "name": "订单", "heading": "订单列表" }, "condition": "出现失败的行就叫我", "intervalMinutes": 20, "state": "ok", "paused": false, "lastChangedAt": "2026-11-29T12:00:00.000Z", "spaceId": "project-a", "ruleId": "rule-example" }
    ] }
  ]
}
```

扩展按 `group.id` 选择组名，按条目的 `type` 选择链接；显示 `title` 或技能的 `name`/`description`。`ref` 是 omem 引用，`id` 是接口和网页使用的原始 id。网页用 hash 路由，动态值需 URL 编码：

| 条目 | 网页地址 |
| --- | --- |
| 材料 | `#/sources/<id>` |
| Wiki（含相关组里的 page） | `#/wiki/<spaceId>/<slug>`，slug 的每一段分别编码，保留分隔 `/` |
| 技能 | `#/agents?tab=skills&name=<name>` |
| 观察任务 | `#/rules?id=<ruleId>`；扩展按任务 id 调第五节接口暂停或删除 |
| 记忆 | `#/memory`；目前没有单条记忆的网页路由，扩展可展示 `snippet` 和 `ref` |

| `watches.items` 字段 | 含义 |
| --- | --- |
| `id` / `ruleId` | 观察任务 id / 关联规则 id；操作任务用 `id` |
| `url` | 登记地址，密钥值已经遮盖；别的浏览器建的任务也返回 |
| `locator` | 原样返回登记的 `{css,role?,name?,heading?}`；`css` 最多 2000 字符，其余各最多 300 字符，限长沿用第五节登记校验 |
| `condition` / `intervalMinutes` | 本人写的条件（最多 500 字符）/ 检查间隔分钟数（5–1440） |
| `title` / `label` | 任务标签，最多 160 字符 |
| `state` / `paused` | 关联规则启停后的状态 / 是否暂停检查，含义同第五节 |
| `lastChangedAt` / `spaceId` | 上次变化的 UTC 时间（未发生为 null）/ 所属空间 |

观察组固定排在技能组后面，不返回基线或新旧文字；成员即使能读任务的所属空间，也看不到本人的观察任务。扩展应忽略不认识的 `group.id`，方便后续加组。

没有任何一组有内容时返回 `{ "groups": [] }`，侧边栏那一条只显示地址、不显示计数，也不能点。

### 侧边栏

顶部一条「这一页」（在导航上面，不进导航）：没同意过的站点在这个位置问一句（见上面「什么时候查」）；同意过的写站点图标、地址（长了省略）、“4 材料 1 Wiki 2 技能”（材料是这个地址和同站点两组的合计，0 的不写；只有相近内容时写“N 相近”）。停留的 3 秒和查询中计数位置是骨架；查询失败、没有内容时只显示地址。点开是从上方落下的一张单子，按组列出，每项链到 omem 网页（经配对设备转的连接没有网页地址，只列不链），Esc 收起、焦点回到那一条。已做（`chrome/src/sidepanel/here/HereRow.vue`、`HereSheet.vue`，e2e `chrome/e2e/here.e2e.test.ts`）。技能后面的「在这一页上用」（第三期可用后）这一版不放按钮；观察任务在单子最后一组，本地的可以暂停 / 继续、跳到「观察」页，计数里写“N 观察”（以本地为准）。每条后面一个「在页面上看」：本地的用自己的定位，别的浏览器建的用上下文接口返回的 `locator` 和 `url`，点了在这一页上滚到并闪一下那一块（同第五节的 `omem-watch:locate`，后台再校验一遍）；接口没给定位的条目不放这个按钮。

## 七、界面：四个地方各管一类事

扩展的界面是一项项功能加上去的，popup 里装着完整的 Mock 编辑器，窄的时候会溢出；控件多是浏览器原生的。加了上面几项以后按下面的分工重排。

| 地方 | 管什么 | 不放什么 |
| --- | --- | --- |
| **popup**（点工具栏图标弹出，最大 800×600，失焦就关） | 状态和快捷开关：连没连上 omem、这一页有几条报错、Mock 的开关和当前场景、登录态切换、设备模拟开关、开始选择或录制、打开侧边栏 | 任何编辑表单 |
| **侧边栏**（常驻，窗口级，窄） | 和这一页、和助手有关的事：选择、录制、诊断、操作、观察、这一页；Mock 的场景切换和“跟助手说要什么数据” | 密集的表格和长表单 |
| **DevTools 面板**（宽，开发时才开） | 工作台：请求列表、筛选、响应搜索、调用栈、资源搜索，Mock 的接口和变体编辑，登录态和设备模拟的细项 | 和助手的对话 |
| **页面里的浮层** | 贴着页面元素的临时东西：选择时的高亮和工具条、录制中的标记、助手正在操作的元素、观察的标记 | 常驻面板（挡页面，还会和网站的样式打架） |
| **管理页**（扩展自己的一个标签页） | 大块的设置：Mock 集、连接、允许助手使用的站点、登录态档案 | |

- **组件**：照 omem 网页的做法自己做一套，放在 `chrome/src/shared/ui/`（按钮、输入、下拉、勾选和开关、分段、页签、胶囊、角标、提示条、对话框、空状态、骨架、列表行、代码块、差异块、单子），token 在 `shared/ui/tokens.css`，和 `web/src/styles.css` 同名同值（单元测试比对两边），浅色深色都有。不用原生的 select、checkbox、radio、confirm。组件一览 `chrome/src/ui-gallery.html` 只在开发和截图时用。
- **溢出检查**：`chrome/scripts/shots.mjs` 用 `scripts/overflow-check.ts` 列出超出视口、伸出自己的框、被裁掉又没有省略号的元素，有就失败（`--report-only` 只报告）。侧边栏按 320 和 400 宽截各个状态（脚本起一个假的 omem，在 e2e 测试页上真的选元素、录一段），组件一览也截；popup 和 DevTools 面板还没搬，只报告。
- **同一件事在几个地方的样子要一致**：Mock 的当前场景在 popup 是一行、在侧边栏是一组开关、在 DevTools 是可编辑的列表，读的是同一份状态。
- **连接表单上写明会发什么**（2026-12-01，上架要求）：管理页「添加连接」的提交按钮上方一句常驻的概括，下面可展开三类明细（连上后自动发的、点了才发的、只留在这台浏览器里的），末尾写明点按钮即同意并链到文档站的隐私政策页。这是扩展里唯一能新增连接的表单，不另做同意卡、不存同意时间。明细逐条对着代码写，在 `chrome/src/shared/data-disclosure.ts`，改了发送的内容或时机要一起改。

设计稿和本人定的五条在 `chrome/docs/changes/surfaces/design.md`（第 10 节）。第一批已做（2026-11-29）：组件和 token、侧边栏的壳（连接行、横幅、「这一页」、六格导航）、「选择」「录制」两页、截图的溢出检查；和稿子的出入写在那份的第 11 节。popup、DevTools 面板、页面里的浮层、管理页是下一批。

## 八、Mock：接口 × 变体、场景，助手照着代码和真实请求来写

扩展按接口、变体和场景执行 Mock 集。旧的“组 + 规则”已随新界面移除（不迁移）。

### 模型

一个 **Mock 集**属于一个空间，写明它用在哪些站点（主机模式，可带路径前缀），可以连着这个空间里的一个仓库。

| 概念 | 是什么 | 例子 |
| --- | --- | --- |
| 接口 | 怎么认出一类请求：方法、路径（`/api/orders/:id`）、可选的查询、请求体字段或 GraphQL 操作名 | `GET /api/orders` |
| 变体 | 这个接口的一种返回：状态码、响应头、响应体；或者“透传真实响应再改几个字段”；可带延迟、断网 | 多条、空、500、慢 3 秒 |
| 维度 | 一根互斥的轴，每个取值指定若干接口用哪个变体 | 账号类型：商家 / 代理商 |
| 开关 | 可以叠加的注入 | 保存失败、列表超时 |
| 流程 | 有状态的流转：某个接口返回了某个变体以后，别的接口换变体，可以记住请求里的值 | 提交成功后详情变成“审核中” |
| 场景 | 一组维度取值加开关，可带入口地址和一句说明 | 代理商 + 多条订单 + 账号 403 |

| 内容中的可选字段 | 约定 |
| --- | --- |
| `flows[].states[].label` | 给人看的状态名称，1–200 字符；省略时仍以状态 id 识别 |
| `dimensions[].values[].loginProfile` | 要使用的登录态档案名，1–200 字符；与 `scenes[].loginProfile` 同义，宿主只保存名称，登录态留在浏览器 |

两项都可省略，旧内容仍合法。宿主 Zod 模型与共享 JSON Schema 保持一致，扩展的显示和登录态切换由扩展接入。

- **默认放行**：没登记的请求照常发到真实接口。
- **透传后改**：变体可以写成一份 JSON 合并补丁，扩展先拿到真实响应再套上去。预发和线上页面多半用它，只动要看的那几个字段。
- **脚本**是逃生口：前面几种表达不了的，仍可写一段脚本（沿用现在的沙箱）。
- **复现**：当前的场景和组合能复制成一条链接，别人装了扩展、连着同一个 omem 打开就是同样的状态。

### 存在哪，谁来执行

- **omem**：`mock_sets` 存空间、名字、站点、仓库、完整内容、场景概要、revision、状态、更新人和时间，以及首次绑定的会话。每次保存写入 `mock_set_revisions`，保留最近 50 版。删除用状态标记。主机索引 `mock_set_sites` 随站点更新，按精确主机及各级 `*.` 后缀查找，可限定路径前缀。
- **内容约定**：`content` 包含 `interfaces / dimensions / switches / flows / scenes` 五个数组。入口只收站内绝对路径或 HTTP(S) 地址。完整内容最多 2M 字符，单个响应体或补丁最多 256K 字符。字段、示例与引用见 [JSON Schema](../../../skills/omem/references/mock-content.schema.json) 和[工具说明](../../../skills/omem/references/mock.md)。
- **扩展**：按站点取到集，编译成页面钩子能直接用的形状。当前场景、维度取值、流程走到哪、临时改的响应是标签页自己的运行状态，不存进集里。没连 omem 时扩展本地也能建集（IndexedDB），连上以后可以存到 omem。
- **执行**：默认由页面钩子执行（匹配、变体、透传后改、延迟、流程）。CDP 开启时由 Fetch 域执行同一份编译结果。

#### 扩展调用约定

集的可编辑字段为 `name, sites, repo, content`。repo 填本仓库空间或下属仓库空间的 id，缺省为 null。每个站点写 `{host, pathPrefix?}`，例如 `{"host":"*.example.test","pathPrefix":"/orders"}`。省略路径时按整个主机匹配。成员读取跟随空间，编辑、接受及拒绝提议需要该空间的 `sources.edit`。

| 接口 | 请求与返回 |
| --- | --- |
| `GET /api/mocks?site=<hostname>&path=<pathname>` | 返回 `{sets}`。包含 id、space、name、sites、repo、revision 和场景 id/label。path 可省略。每页最多 100 项，下一页用末项 id 传 after。 |
| `GET /api/mocks/:id` | 当前集，含完整 content、revision、updatedBy、updatedAt。 |
| `POST /api/mocks` | 传 space 和可编辑字段，可带 note。返回 `{id,space,revision}`，从第 1 版起算。 |
| `PUT /api/mocks/:id` | 传完整可编辑字段及 baseRevision，可带 note。保存成功返回新版本；旧版本返回 409 和 `{error,revision}`。 |
| `DELETE /api/mocks/:id` | 删除后返回 `{ok:true}`，站点列表随即移除该集。 |
| `GET /api/mocks/:id/revisions` | 返回 `{revisions}`，按版本倒序，每项含 revision、note、updatedBy、updatedAt。 |
| `POST /api/mocks/:id/revert` | 传 `{revision,baseRevision}`。从指定历史版恢复完整内容和站点，另存为新版本。 |
| `GET /api/browser/site?url=<编码后的页面地址>` | 返回 `{matches}`。每项含 space、repo、host、source，可带 pathPrefix 和 environment。repo 可为 null。先查 settings，无匹配时查 mock。主机越具体越优先，同级取最长匹配路径。并列候选一并返回，未知地址返回空数组。 |
| `GET /api/spaces/:id`、`PATCH /api/spaces/:id` | 从 `settings.sites` 读取绑定。每项含 host，可带 pathPrefix、environment（dev、staging、prod）及 repo（仓库空间 id）。本人 PATCH `{settings:{sites:[…]}}` 替换整个站点数组，其他设置沿用原值。 |
| `POST /api/spaces/:id/sites`、`DELETE /api/spaces/:id/sites?host=…&pathPrefix=…` | 本人添加或移除一个绑定，返回该空间的站点数组。 |
| `POST /api/mocks/assist` | 传 `{setId?,space?,fresh?,browser?,pageUrl,pageTitle?,sceneId?,text,samples,clues?}`，返回 `{conversationId,runId,browserIgnored?}`。`fresh:true` 新建这个人对这个集的当前对话，之后不带 fresh 的请求续接新的；旧对话保留。需要 `ask.send` 和个人空间的 `sources.edit`。指定或识别出目标空间后，也需要该空间的 `sources.edit`。 |
| `GET /api/mocks/:id/conversation` | 当前用户在这个集上的进行中对话，返回 `{conversationId,messages,proposals}`；没有时为 `{conversationId:null,messages:[],proposals:[]}`。权限与 assist 同档 `ask.send`，另校验集的 `space.read` 和对话的用户、个人空间。 |
| `GET /api/mocks/conversation?conversationId=…` | 本地集没有 omem id 时，传 assist 返回的对话 id；只读该用户个人空间中进行中的 `mock-assist` 对话。未传 id、未知、其他人的或已归档对话都返回空。无集 assist 每次新建，fresh 后用新的返回 id 查询。 |
| `GET /api/mocks/:id/proposals` | 返回 `{proposals}`，每页最多 100 条待处理概要，每项含 id、setId、baseRevision、status、runId、conversationId、createdAt；取下一页传末项 id 为 after。加 `?proposal=<pid>` 读取指定提议的 status、逐项 changes 和完整 result，已处理的提议也可查。新建提议使用预留的集 id。 |
| `POST /api/mocks/:id/proposals/:pid/accept` 或 `POST /api/mocks/:id/proposals/:pid/reject` | 无请求体，返回 id、setId、space、runId、conversationId 和 status（accepted 或 rejected）。接受时另有 revision。若同时修改了同一目标，接受返回 409，原提议仍待处理。 |

对话读取只返回这次对话中本人和助手的最近 50 条消息，按时间从早到晚排列。每条为 `{role:"user"|"assistant",text,at,runId?}`，`at` 是 UTC ISO 时间，`text` 最多 16000 个 UTF-16 单位；没有运行 id 时省略 `runId`。内部记录、唤醒和过程消息不返回。新 assist 消息读取本人输入的原话；历史消息沿用已存正文。

`proposals` 沿用提议列表的待处理概要形状（见下表），只取这个当前对话、可读空间和指定集，最多 100 条。本地集按对话取，省略集过滤。集用 `(channel,external_id,status)` 索引定位当前会话，消息用 `(conversation_id,created_at)` 索引与 SQL 限长，提议用 `(conversation_id,status,id)` 索引。接口只读，fresh 仍由 assist 新开并绑定当前对话。

扩展可在调用 assist 前订阅 `GET /api/events`（SSE）。用对话 id 对，不要用 runId：提议的 `conversationId` 对应 assist 返回的 `conversationId`，后续轮或助手另起的运行也归到这个 Mock 对话。`runId` 只标识实际提交提议的运行；事件只通知变化，预览按需读取。

| 新增字段 | 约定 |
| --- | --- |
| `assist.browser` | 可选字符串，1–128 字符。仅本人已登记且在线的浏览器生效；沿用运行消息的 `meta.browser`，浏览器工具默认用它，未给标签页时先用 `browser_tabs` 选择。不认识或不属于调用者的 id 按省略处理，返回 `browserIgnored` 说明，仍正常发问。 |
| `assist.fresh` | 可选 boolean，缺省 false；true 新建当前对话。未指定集时本来就每次新建 |
| `proposal.conversationId` | 列表概要、指定预览、接受/拒绝结果和提议工具返回均包含；没有对话来源时为 null |
| 提议事件的 `conversationId` | 来自提议保存的对话 id；独立工作会话沿父链归到原 Mock 对话，最多查 32 层，不按集的首次对话猜测 |


| 事件 | 客户端动作 |
| --- | --- |
| `changed`，entity 为 `mock-set` | id 是集 id，spaceId 是所属空间。刷新列表或当前集。 |
| `changed`，entity 为 `mock-proposal` | id 是已有或预留的集 id，另有 proposalId、spaceId、runId、conversationId（后两项可为 null）。按 id 和 proposalId 取详情，依据详情中的 status 显示或收起提议。 |
| `changed`，entity 为 `space` | id 是空间 id。站点设置变更后，重新查询当前页面的归属。 |
| `run`、`run-event`、`conversation` | 按各自的 runId 或 conversationId 更新对话。 |

### 这一页是哪个仓库的

助手要照着代码写 Mock，先得知道页面对应哪个仓库。

- **记下来的对应关系优先**：空间设置里写这个空间的站点（开发、预发、线上各是哪些主机），Mock 集自己也带站点。对上了就不用猜。
- **第一次遇到的站点由助手认**：扩展把线索交给助手（页面地址和标题、脚本文件名、这一页请求的接口路径），助手用已有的查找工具在本人能读的仓库空间里找（路由定义、接口路径的字符串、页面标题的文案），给出“这是哪个空间的哪个仓库、依据是什么”。本人确认一次，写进空间设置，以后不再问。
- **认不出来也能用**：没有仓库时只照真实请求写。

通用代码不按项目名或域名特判，对应关系只存在空间设置和 Mock 集里。

### 规则从哪来

| 来源 | 怎么来 | 留什么出处 |
| --- | --- | --- |
| 真实请求 | 侧边栏“把这一页现在的接口存成一个场景”：扩展把最近的接口样本（方法、路径、遮盖后的响应）交上来，每个接口一个“真实”变体，之后在上面改 | 采样的时间和页面地址 |
| 代码 | 仓库对得上时，助手读接口的类型定义、调用处、页面怎么用这些字段，补出真实请求里没出现的状态（空、无权限、各个枚举值） | 仓库里的文件和行 |
| 仓库已有的 Mock | 仓库自己带着 Mock 数据（不管什么格式）时，助手读那些文件和仓库里说明它的文档、技能、Wiki，转写成集里的接口、变体、维度和场景 | 仓库、路径、提交 |
| 本人直接编辑 | DevTools 面板里改 | |

宿主不为某一种仓库 Mock 格式写解析器。读懂仓库里的格式是助手的事，依据是仓库的代码和知识；某种格式常用时把转写的做法沉淀成技能。

### 和助手对话

侧边栏 Mock 页有一个输入框，例如“退款列表返回 3 条，其中一条是失败”。

- **交给助手的**：这句话、页面地址、当前的集和场景、这一页最近的接口样本。`POST /api/mocks/assist` 起一轮对话，对话和这个集绑在一起，接着说就是接着改。
- **助手的工具**（分组 `mock`）：`list_mock_sets`、`read_mock_set`、`propose_mock_change` 和 `link_site`。仓库对得上时照常用读代码的工具。助手不直接改集，`propose_mock_change` 交的是一份改动（加一个变体、给维度加一个取值、加一个场景），带依据。
- **本人看到的**：侧边栏里出现这份改动的差异，三个动作，“在这个标签页试试”（只改运行状态，页面刷新后立刻看到效果）、“存下来”（集多一个版本）、“不要”。试了不满意就接着说。
- **带上这台浏览器**：发起对话时扩展带上它在助手通道里登记的浏览器 id（`assist.browser`，取法和「选择」发提问相同：问后台 `omem-bridge:context`；没登记过、站点名单为空、当前页不在名单里时不带），助手这一轮默认就用这台浏览器。omem 不认这个 id 时照常发问，返回的 `browserIgnored` 在对话里写成一行不显眼的说明“助手这次用不了这台浏览器：……”，不当错误弹。
- **对话记录以 omem 为准**：对话区打开、换集、重新连上 omem、一轮跑完、收到这段对话的 `conversation` 事件时，扩展读 `GET /api/mocks/:id/conversation`（还没有集时按记下的几段对话 id 读 `GET /api/mocks/conversation?conversationId=`），本人说的和助手答的都显示（助手的长回答先收起 8 行）。等着的提议从这份返回里取，和事件走同一个读详情的入口，同一个提议只显示一张卡。本地的 `omem.mock.conversations` 只是缓存：取到之前先显示它，取到后整份换成接口的并写回；离线或接口报错时继续显示缓存，顶上标一句“离线，显示的是上次的记录”。换了浏览器、清了扩展数据，打开同一个集照样看得到以前的对话。「新对话」之后下一句带 `fresh`，接口返回新的那一段，界面跟着只剩新的；有集时发现 omem 上的当前对话已经换了一段（别处点了新对话），这里的记录和卡片也一起换掉。

样本每条包含 `method,url,status,contentType`，可带 `requestBody,responseBody,truncated`。一次最多 60 条，每个体最多 32K 字符；`clues.scripts` 和 `clues.apiPaths` 各最多 60 条，每条最多 2048 字符。宿主再次遮盖后存为发起人的采样材料，把引用交给助手。同一人在同一集里继续当前会话，其他成员有各自的对话；传 `fresh:true` 切到新会话，之后默认续接新的。集上首次绑定的 `conversationId` 保留作来源，每个人当前的对话由会话键选择，旧对话不删除。

`mock_proposals` 保存在本机，记录预留或已有的集 id、空间、基础版本、改动、目标变更前的摘要、试套结果、运行、会话和处理状态。接受前可用 result 在本标签页试用。若集的 revision 已变化，宿主核对每项改动的目标并在新版重新试套。集、版本和提议的接受在一个事务中保存。

### 页面自带 Mock 运行时的时候

有的项目自己带着 Mock（开发时注入页面）。这时两套会叠在一起，页面先经过项目自己的，它放行的请求才到扩展。

- **默认各管各的**：项目自己登记的接口归它，其余的归扩展。侧边栏提示“这一页有项目自带的 Mock”。
- **想把项目里的场景用到别的环境**（预发、线上没有带运行时的页面）：按上面“仓库已有的 Mock”导入成集。
- **想在侧边栏里遥控它**：项目的运行时可以自己提供读状态和切场景的入口，扩展认出来就多显示一组控制。这属于那个项目自己的工具，约定和实现都不在本仓库。

### 扩展执行与界面进度

变体从低到高依次为接口首个变体、维度、开关、当前流程状态、标签页临时覆盖。同层按集内声明顺序，靠后的覆盖靠前的。多个集按选择的逆序匹配，同集按接口声明顺序匹配。remember 的变量可用 `{{变量名}}` 写进响应体或补丁，整值替换时保留 JSON 类型。

扩展已接入页面钩子、CDP、缓存同步、采样、提议试用和 assist。界面经 `omem-mock:command` 读写，四处都已接上（2026-11-29）：侧边栏 Mock 页（切场景、维度、开关、流程、临时覆盖、命中记录、存成场景、和助手说）、DevTools 的接口 × 变体编辑器（草稿保存成新版本、409 后重新套、历史回退，网络页右键“加到 Mock 集”）、popup 的总开关和场景下拉、管理页「Mock 集」（另一条消息 `omem-mock:library`：清单、导入导出、存到 omem）。旧的组与规则连同旧消息、旧存储键和 CDP 旧分支已删，页面钩子和桥里读旧键的分支也已删。页面自带运行时的探测只使用 `mock-control:hello` 和 `mock-control:ready`。完整消息和复现边界见[扩展对接说明](../../../chrome/docs/changes/mock-sets/design.md)。

## 九、登录态：助手帮着认出哪些数据算登录，存和切换仍在浏览器里

扩展有“用户状态”：一份档案存一组 Cookie 和 Web Storage，按域名规则应用到匹配的标签页，用来在几个账号之间切。账号切换已用本地登录站复验，生产站点待验。

- **先验已完成**。Chromium 148 可捕获、往返切换和清理普通 Cookie、HttpOnly 会话、第一方分区 Cookie 和 Web Storage。已打开的页面需刷新才会重新显示账号。停用保留浏览器当前值，重启保留启用标记。`sessionStorage` 只回放到有对应快照的标签页。父域 Cookie 需要授权父域，跨站分区和第三方 iframe 的 Web Storage 不由顶层档案接管。详见[登录验证记录](../../../chrome/docs/changes/user-state-profiles/validation.md#2026-11-29-chromium-本地登录复验)。
- **助手帮什么**：一个站点的登录由哪些 cookie 和存储键构成、哪个请求能看出“现在是谁”，本人未必清楚。助手看这一页的请求（遮盖后的）和 cookie、存储的**键名**，给出“存这几项就够”“用这个接口的这个字段当账号名”，本人确认后存成档案的设定。之后“把现在的登录存成一份”“切到测试账号 B”可以在侧边栏说，也可以点。
- **值不出浏览器**：cookie 和令牌的值只存在扩展里，不发给 omem，不进对话。助手看到的只有键名、遮盖后的请求，以及“当前是哪个账号”这类本人确认过可以读的字段。
- **切换由扩展执行**：助手发的是“切到哪一份档案”的指令（第三期的通道），算一次写操作，按第四期的在场规则判定。
- **和 Mock 的场景连起来**：场景可以写明要用哪份登录态，切场景时一起切。

### 助手帮着认、存和切（2026-12-01）

- **通道**：新任务类型 `login-state`，扩展在 hello 里声明 `bridge-v1:login-state`。没有这个能力时三个工具直接回答“这台浏览器的扩展版本不支持登录态通道”，不派任务。任务带 `title`（如“切到登录态档案”“保存登录态设定「测试账号 A」”），侧边栏「操作」页的任务卡直接显示它；待批项的 `body` 是站点和键名的摘要，不新增界面必须理解的字段。
- **看**（`browser_login_state`，只读）：返回档案清单 `[{ id, name, sites, active, updatedAt, keep?, identity? }]`、这一页能用的 Cookie（名字、域、路径、HttpOnly、Secure、会话、分区、值的长度；父域 Cookie 也算）和 `localStorage` / `sessionStorage` 的键名与长度（各最多 200 条、键名最多 256 字）、档案设了身份探针时的 `identity: { label }`。页面不在名单里或无痕窗口照现有读操作拒绝。
- **设定**（`keep`、`identity`）：`keep` 是 `{ cookies, localStorage, sessionStorage }` 三组键名（各最多 200 个）；显式给出后捕获、切换、自动回写和清空都只碰列出的键，空列表表示这一类不存，缺省与旧档案一样整份接管。`identity` 是 `{ url, path, label? }`：url 必须与档案管的站点同源、在助手站点名单里、只能是 GET，且不带账号密码和片段；`path` 与操作规则的字段路径共用解析（`$.user.name`、`[0]`、`["a.b"]`）。探针由扩展在页面环境用页面自己的登录取，只交出那一个标量、限长 200 并遮盖，其余响应不出浏览器。扩展和 omem 各校验一次。
- **提议**（`browser_login_propose`，写）：`{ profile?, name?, sites, keep, identity?, reason }`。omem 建一张审批卡，列出站点、要存的键名、探针地址和字段、助手给的理由；「操作」页的待批准列表和飞书卡片是同一个提问。批准后才把设定交给扩展保存（`omem-user-state:configure` 那条路），拒绝或超时返回“本人没同意”，不保存。动作记审计 `browser.login.propose`。
- **按在场规则判定**（`browser_login_switch`，写）：`{ action: "capture" | "apply" | "disable", profile?, name?, tab?, browser? }`。扩展执行前对 `POST omem-extension://<站点主机>/login-state/capture|apply|disable` 走同一个判定入口（`bridge-gate` 的 judge）：本人在场默认放行，不在场要批准，操作规则可以拒绝或要求在场也问。要求某类动作必须批准时，写一条 `kind: "http"`、`source: "browser"`、`host` 为该站点、`methods: ["POST"]`、`pathRegex: "^/login-state/(capture|apply|disable)$"` 的规则。每次任务和判定都记 `browser.task` / `browser.judge` 审计。
- **结果**：`{ ok, profile: { id, name }, changed: { cookies, storageKeys }, needsReload, otherMatchedTabs, reasons }`。`apply` 成功后扩展自己刷新被操作的那一页，别的匹配标签页不动、数量放在 `otherMatchedTabs`。缺父域授权、没有该标签页的 `sessionStorage` 快照这类限制用 `parent_domain_permission`、`session_storage_no_snapshot` 如实带回，不假装成功。
- **界面（2026-12-02）**：DevTools 的「登录态」页在档案详情里多两栏，本人自己也能看和改这两样设定。
  - **只存这几项**：没设时写“存整份”，点「只存选中的几项」列出这一页现在的 Cookie 和存储键名（`omem-user-state:inspect`，值只显示长度，同名 Cookie 合成一行）让本人勾；这一页读不到（不在助手站点名单里、无痕窗口，或 DevTools 检查的页面不在档案的站点里）时退回列档案里已有的键，并写明原因、给去管理页站点名单的链接。设了以后是三组标签，可增删、可「从这一页改选」、可「改回存整份」。保存走 `omem-user-state:configure`，和助手保存的是同一条路：后台保存时马上按清单裁掉档案里已存的、不在清单里的值，新加进清单的键下次存时才有值；接管 Cookie、接管存储两个勾只在对应类别的有键/无键状态变化时联动，其余保持手动选择。扩展编辑消息允许省略 `keep`（保留），或传 `keep: null` 改回存整份；共享层把原有本地编辑调用转成 `configure`，已经裁掉的值不会回来。助手提议仍必带 `keep`。
  - **怎么看出现在是谁**：接口地址、字段路径（开头的 `$.` 可以不写）、可选的说明，「试一下」发 `omem-user-state:identity` 现取一次。消息可带 `identity: { url, path, label? }`，按与已存探针相同的同源、站点名单、GET 和字段路径校验，只试不存。共享 `probeIdentity` 支持草稿；组件的试用流程和“保存并试一下”文案仍需接线。保存前界面先查一遍（不同源、不在助手站点名单里、写法不对），说成人话，不在名单里的给去管理页的链接；后台的校验错误按字段翻过来显示。只改探针可省略 `keep`，不动清单、快照和接管项；省略 `identity` 保留，`identity: null` 清掉。没有清单的旧探针保存调用同样由共享层转成 `configure`。
  - **现在是谁**：在用的那份和选中的那份有探针时，打开页面、换档案、切换或停用以后各取一次，列表上写“在用 · 现在是 A”，详情顶上写“这个标签页现在登录的是 A”，带一个刷新按钮；取不到就不显示。
  - **本人手动切换以后**：列表上方出“已切到「X」，已打开的页面刷新后生效”和「刷新当前页」；停用按钮下写一句“停用只是不再接管，浏览器里留着现在的登录”。助手经通道切换时扩展自己刷新被操作的那一页，不出这条。
  - **「操作」页**：登录态的两种待批卡片（`/login-state/propose` 和 `/login-state/<动作>`）把 `body` 摆成“字段：内容”几行，提议的卡片列出档案、站点、三类键名、认账号的接口和字段、助手的理由，按钮是「存成这份设定」「不用」；切换的卡片写动作、档案（id 换成扩展里存的名字）、站点。
  - 设定是助手提议后保存的还是本人改的，档案里没有记，界面上不标。
- **Mock 场景的核对**：`loginProfile` 只是给本人看的提示和「切过去」（和 popup 的登录态下拉同一个入口），扩展不自动切；界面上的切换是本人点的，不需要判定。助手没有切 Mock 场景的工具，因此不存在“助手经 Mock 带起登录态切换”的路径；以后加这类工具时按上面同一条判定。

## 十、整理标签页：分组、关掉不用的、收起来以后再开

标签页开多了，本人在侧边栏点一下，助手照现在开着的标签页给一份方案：哪些归成一组、哪些可以关、哪些先收起来。本人看过、改过再点应用。收起来的和关掉的都存在扩展里，可以整组或单个再打开。共用的形状在 `src/adapters/remote/browser/browser-tabs-contract.ts`。

### 三种动作

| 动作 | 做什么 | 能不能找回 |
| --- | --- | --- |
| 分组 | 用浏览器自带的标签页分组，带名字和颜色 | 不涉及 |
| 收起 | 把一批标签页连同分组名一起存进扩展，再关掉 | 一直留着，直到本人删掉；整组或单个打开 |
| 关掉 | 关掉标签页，同时在“最近关掉的”里留 7 天 | 7 天内可以打开 |

所以这里没有不可找回的动作：关掉实际上是带期限的收起。

### 方案从哪来

- **不连 omem 也能用的三条本地规则**：重复的（地址完全相同）、很久没看的（默认 7 天，按浏览器记的最后访问时间）、按站点分组。它们各是一个快捷按钮，带数量。
- **让助手整理**：扩展把标签页清单交给 omem，可以附一句话（“把文档类的收起来”“只留和退款改造有关的”）。omem 用一个轻量角色 `tab-organizer` 出方案：它拿到清单和本人进行中的工作项标题，分组尽量照本人手头的事来命名，不只是按站点。结果经工具 `submit_tab_plan` 交回，宿主用 `tabPlanProblems` 核对后才给扩展。
- **助手在对话里提**：本人在会话里说“帮我理一下标签页”，助手用 `browser_tabs_overview` 看清单、用 `browser_tabs_propose` 把方案交给扩展。方案出现在侧边栏，仍然由本人点应用。

### 谁能动标签页

只有本人在扩展里点了“应用”才会分组、收起或关掉，助手和 omem 都不能直接动。因此这里不走写请求判定，也不看在不在场；每次应用和每次助手的提议各写一条审计。

- **默认不勾的**：固定的、正在出声的、每个窗口当前看着的标签页（`tabNeedsExplicitChoice`）。方案里可以提到它们，但要本人自己勾。
- **应用前再核对一次**：标签页已经不在、或地址在方案生成后变了，就跳过并在结果里说明，不照旧方案硬做。
- **自动收起**（默认关）：本人可以设“超过 N 天没看的每天自动收起”。只收起、不关掉，不动固定的、出声的、当前的和已经在分组里的。

### 发给 omem 的是什么

| 项 | 内容 |
| --- | --- |
| 清单 | 每个标签页的标题、遮盖后的地址、站点、是否固定 / 出声 / 当前、所在分组、多久没看；最多 300 个，多的按最近访问截断并说明 |
| 不发的 | 无痕窗口的标签页、非 http(s) 的页面、页面内容、Cookie |
| 地址的详略 | 设置里可选“只发站点”：地址只有协议、主机和端口 |
| 什么时候发 | 本人点“让助手整理”时；或本人打开了“允许助手查看全部标签页”（默认关）之后助手调用工具时 |

“这一页”的按站点同意、“允许助手使用的站点”名单都管不到这里（这次是全部标签页），所以它有自己的开关和披露项，隐私政策页单列一行。

### 接口和工具

- `POST /api/browser/tabs/plan`：`{ snapshot, instruction?, browser? }` → `{ runId }`；`GET /api/browser/tabs/plan/:runId` → `{ status: "running" | "done" | "failed", plan?, problems?, error? }`。只有本人（扩展用的是本人的令牌），请求体上限 4 MB。清单和附话存成这次运行（`runs.kind = tab-plan`）的材料，不另存材料；每次请求写审计 `browser.tabs.plan`，只记数量和有没有附话。
- 同一时间只出一份方案：运行都排在本人的 `tab-plan:<本人>` 这条队列里，新请求先取消还没完的旧运行，旧 `runId` 读到的是 `failed`。
- 角色 `tab-organizer`：运行入口用 `investigationTools: ["submit_tab_plan"]` 限定为只读，只给交结果工具（放 `ROLE_TOOLS`），禁用浏览器资料目录和桌面工具。额外 MCP 始终不挂载，包括本人给角色配置的只读 MCP；用前台那一组便宜的 AI（`quickRoleAI`）。工作项标题由宿主放进任务：本人进行中（open / waiting / snoozed，不含观察中）的事项按最近活动取 20 条，只给 id 和标题。
- 交方案：`submit_tab_plan` 按本次清单用 `tabPlanProblems` 核对，不通过就把问题交回给角色改；第二次还不通过，运行以失败结束，接口返回 `problems`。
- 通道新能力 `bridge-v1:tabs`，两种任务：`tabs-overview`（交回清单）、`tabs-propose`（把方案放进侧边栏，等本人处理，最多等 2 分钟，超时回 `decision: "pending"`，方案留在侧边栏；宿主这边任务期限 150 秒）。`tabs-overview` 的结果字段上限是 4 MB（300 个标签页的长地址会超过普通任务的 200 KB），其他任务不变。
- 工具（分组 `browser`）：`browser_tabs_overview`、`browser_tabs_propose`，只给本人在对话里的主助手（和别的浏览器工具一样，后台角色、访客和配对设备都没有）。扩展没声明这个能力或本人没打开“允许助手查看全部标签页”时（扩展回 `{ refused: "not_allowed" }`），返回原因，不派任务。
- 提议前必须本轮在同一台浏览器上看过清单：`browser_tabs_overview` 每次先作废上一份，读到的清单存在本轮运行里；`browser_tabs_propose` 用它核对方案，对不上就让助手改，不派任务。每次派出提议写审计 `browser.tabs.propose`，只记分组、关掉、收起的数量。
- 执行结果 `TabApplyResult` 只有数量和跳过的原因，不带地址。

### 扩展这边

- 后台 `background/tab-tidy-service.ts`，消息前缀 `omem-tabs:`；存储键 `omem.tabs.stash`（收起来的）、`omem.tabs.closed`（最近关掉的，7 天）、`omem.tabs.settings`（多久算没看、自动收起、地址详略、是否允许助手查看）。
- 权限：`tabGroups` 做成可选权限，第一次分组时由本人点击授权；不加 `sessions`（收起来的自己存，不依赖浏览器的“最近关闭”）。
- 重新打开一组：按原来的顺序打开、恢复分组名和颜色；一次打开超过 10 个时除第一个外先不加载（打开后立即休眠），免得一下子全部加载。
- 侧边栏新增「标签页」页（导航第七格）：上面是三条本地规则的快捷按钮和“让助手整理”，中间是方案（分组可改名、每个标签页可勾选），下面是“收起来的”和“最近关掉的”。popup 只放一个入口。

### 分期

| 步 | 内容 |
| --- | --- |
| 1 | omem：角色、`submit_tab_plan`、两个接口、通道任务和两个工具（已做，2026-12-05） |
| 2 | 扩展后台：清单、本地规则、应用、收起和恢复、最近关掉的、自动收起、通道任务、披露项（已做，2026-12-05） |
| 3 | 界面：侧边栏「标签页」页、popup 入口、管理页里的设置；隐私政策页和商店的权限说明（已做，2026-12-05：界面接法在 `chrome/docs/changes/tab-tidy/design.md`「界面」；隐私政策页随第 2 步更新） |

## 和最初方案不同的地方

最初的方案是一份外部文档，下面几处按仓库现状改了：

| 最初的写法 | 现在的写法 | 原因 |
| --- | --- | --- |
| 新建 `inject/fetch-xhr-tap.ts` 包 `fetch` 和 XHR | 并进 `inject/page-hook.ts` | 钩子已经包着这两个，再包一层同一个请求会被处理两次 |
| 对应关系在扩展里算，上传 `apiCorrelations` | omem 首次读取时由 Worker 计算，已结束的录制缓存结果 | 远程页录制和已有录制也能用，改算法无需重新发布扩展，读缓存无需重扫响应体 |
| 回放技能里的步骤（`ReplayPanel`、`GET /api/skills/browser-executable`） | 固定步骤的技能带 `browser/steps.json`，由工具 `browser_replay` 在一次运行里回放，对不上时助手接手；其余技能由助手自己发步骤 | 11-14 去掉回放是因为录的多是每次不同的操作；回放放在运行里，审批、留痕和助手介入才是同一套 |
| `POST /api/agent/actuate-step` | 工具分组 `browser` 加扩展的长轮询通道 | Agent 的动作一律走工具，由工具层校验和记录 |
| 网络请求只留在 service worker 的内存 | 放 `chrome.storage.session` | MV3 的 service worker 会被回收 |
| 诊断拼成 Markdown 走现有的 clip | clip 加 `diagnostic` 字段，omem 里渲染 | omem 能再遮盖一次、限长 |
| `POST /api/wakeup/watch-trigger`，后端调轻量模型判断 | omem 事件 `browser.watch.changed` 触发规则 | “遇到某类事就做某事”用规则表达 |
| `POST /api/memory/context-match` | `POST /api/browser/context` | 返回的不只是记忆 |
| 远程借用只靠扩展的域名白名单 | 扩展的名单加 omem 的操作规则，写请求才判定并分在场与否 | 写操作的审批已有统一的执行点；逐次审批点击和填写等于没有自动化 |
| 停留 3 秒就查相关内容 | 默认只在侧边栏开着时查 | 不然本人看过的页面地址都会发给 omem |

## 没定的

- **Mock 集和仓库文件谁是源头**：从仓库导入以后两边都能改，第八节先按“仓库是源头、扩展里的改动要显式存回”写，用过再看。
- **成员**：第三、四期先只给本人。成员用自己的浏览器时，通道和名单按人分开，等本人这一条用过一段再做。
- **后台开标签页的频率**：扩展先按同一时刻只开一个后台标签页。任务上限已按第五节定为每人 50 条。
