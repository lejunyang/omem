# 浏览器扩展：下一批六项能力

2026-11-29。Chrome 扩展（`chrome/`）现在做三件事：DevTools 里的调试工具、在页面上「选择」内容发给 omem、把本人的操作录给助手。它只往 omem 送材料。这一批要让它成为助手在本人浏览器里的眼睛和手：页面报错了能回头看、录制能看清接口、助手能在本人的浏览器里操作、能盯住页面的变化、浏览时能看到 omem 里和这一页有关的东西。

入口都在侧边栏。侧边栏是一个壳加若干页面（`chrome/src/sidepanel/`，现有「选择」「录制」两页），下面每一项加一页或一个条目。

## 总览

| 期 | 做什么 | 扩展里（`chrome/src/`） | omem 里 |
| --- | --- | --- | --- |
| 一 | 报错后不开 F12 也能交给助手诊断 | `inject/runtime-buffer.ts`、`background/diagnostic-service.ts`、侧边栏「诊断」页 | `POST /api/clips` 加 `diagnostic` 字段，`src/sources/clip-diagnostic.ts` |
| 二 | 录制不开 DevTools 也有响应体，接口和操作对得上 | `inject/page-hook.ts` 加响应体采集、`recording-service.ts` 合并 | `src/remote/correlate.ts`，`read_recording` 和 `save_skill` 用它 |
| 三 | 助手在本人的浏览器里操作，侧边栏里看得见、停得下 | `background/bridge-service.ts`、`background/actuator-service.ts`、`inject/dom-actuator.ts`、侧边栏「操作」页 | `src/remote/browser-bridge.ts`、工具分组 `browser` |
| 四 | 本人不在电脑前，助手借这台浏览器的登录查东西，不打断正在看的页面 | `bridge-service.ts` 的同源请求和后台标签页、借用设置 | 操作规则的 `source: browser`，审批卡片 |
| 五 | 选一块内容，写一句“变成什么样叫我” | `background/watch-service.ts`、`shared/watch-task.ts`、侧边栏「盯住」页 | 表 `browser_watches`，omem 事件 `browser.watch.changed` 触发规则 |
| 六 | 浏览时看到 omem 里和这一页有关的原件、Wiki、技能 | `background/context-service.ts`、侧边栏顶部的「这一页」 | `POST /api/browser/context`（只检索，不调模型） |

一、二互不依赖，先做。三是四的前提（四用三的通道和执行器）。五的“变化了怎么处理”走规则，不依赖三。六独立，接口可以先做。

## 现有的底座

写这份方案时核对过的代码，各期都从这里接：

- **连接和令牌**：`shared/connections.ts`、`shared/omem-client.ts`。凭据是 `omem login` 换来的 Bearer `om_`，请求带 `x-omem-client: chrome-extension`、`credentials: "omit"`。这个令牌等于用户本人的身份，没有更窄的范围。
- **页面钩子**：`inject/page-hook.ts` 在页面 MAIN world 里改写 `fetch` 和 `XMLHttpRequest`（给 Mock 和调用栈用），`inject/page-bridge.ts` 在 ISOLATED world 里和它传 JSON 字符串。两者由 `background/page-hook-registration.ts` 只对已授权站点注册，CDP 开启时撤掉钩子。
- **录制**：`background/recording-service.ts` 用 `chrome.webRequest` 只观察请求，事件直接写 IndexedDB `omem-record`；遮盖在 `shared/recording.ts`（`redactUrl`、`redactHeaders`、`redactBody`），omem 收到后用 `src/remote/redact.ts` 再遮一次。上传走 `POST /api/remote/recordings/import`，`network[]` 里已有 `responseBody` 字段。
- **发给 omem**：`POST /api/clips`（`src/sources/clips.ts`）。`mode` 是 `ask` 或 `source`，`turn: false` 时只记进对话不起一轮；没有区分内容种类的字段。
- **同一个标签页的操作排队**：`background/tab-operation-queue.ts`。
- **CDP**：默认不连，`attachDebugger` 是唯一入口（`chrome/AGENTS.md`）。这一批的默认路径都不用 CDP。

omem 这边能直接用的：

- **操作规则和审批**：`src/agents/operation-policy.ts`、`http-gate.ts`、`command-gate.ts` 的 `gateOperation`。HTTP 规则已有 `source: agent | executor | browser`，要批准的发审批卡片（[command-gate.md](command-gate.md)）。现在的判定接口只认本机回环上带运行令牌的调用方，扩展的 `om_` 令牌调不了。
- **规则**：触发类型 `omem`（`src/rules/omem-events.ts`），进程里发一个 omem 事件就能触发规则（[rules.md](rules.md)「omem 里发生的事」）。
- **不调模型的检索**：`search()`（`src/search/search.ts`，全文、向量、符号融合后可选重排），`sources.uri` 有索引，`resolveSourceUris` 按地址找原件，`page_cites` 记着 Wiki 页引用了哪些原件。
- **技能**：只有 Markdown 正文和文件，没有结构化的步骤，也没有站点字段。录出来的技能在 `remote_recordings.skill` 和 `target`（起始地址）上能对回站点。

## 一、报错诊断

页面出了错，本人常常没开 DevTools，刷新一遍又不一定复现。扩展在已授权的站点上一直留着最近的报错和失败请求；本人打开侧边栏的「诊断」页，看到这一页攒下了什么，写一句话，点「问 omem」。

### 记什么

| 来源 | 在哪里记 | 留多少 |
| --- | --- | --- |
| 未捕获的异常、未处理的 Promise 拒绝、脚本和图片加载失败 | `inject/runtime-buffer.ts`，MAIN world，`document_start` | 最近 20 条：信息、文件、行列、调用栈 |
| `console.error`、`console.warn` | 同上 | 最近 50 条：参数的摘要（每条 2K 字以内）、调用栈 |
| 失败的请求（状态码 400 以上，或 `onErrorOccurred`） | `background/diagnostic-service.ts`，`chrome.webRequest` | 每个标签页最近 30 条：方法、地址、状态或错误、耗时、类型 |

- **注册**：`runtime-buffer` 作为单独的内容脚本加进 `page-hook-registration.ts`，CDP 开不开都注册，只对已授权站点。没授权的站点，本人点「诊断」时借 `activeTab` 现注入，只能记到之后的报错，页面上说明这一点。
- **取快照**：后台用 `chrome.scripting.executeScript` 调页面里的 `__omemRuntimeBuffer.dump()`，返回 JSON 字符串。页面能伪造这份数据，后台只按形状和长度校验，当材料用。
- **失败请求存哪**：service worker 随时被回收，环形缓冲放 `chrome.storage.session`（按标签页一个键，写入合并到 1 秒一次），标签页关闭时删。监听沿用录制的做法，在 service worker 启动时同步注册。
- **出错处的代码**：调用栈指到同源脚本时，在页面里 `fetch(文件, { cache: "force-cache" })` 取那一行前后各 15 行；压缩过的单行只取列号前后 300 字。有 source map 时的还原放到第二步。

开工时先验一件事，包装 `console` 以后 DevTools 的 Console 里消息的来源行会不会变成扩展脚本。会的话把 console 那一项做成默认关的开关。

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
  failedRequests: Array<{ at: number; method: string; url: string; type: string; status?: number; error?: string; durationMs?: number }>;
  storageKeys: { local: string[]; session: string[] };
}
```

- **截图**：当前可视区一张，放进现有的 `images`。
- **遮盖两次**：扩展用 `shared/recording.ts` 的规则遮地址和消息里的密钥，omem 收到后用 `src/remote/redact.ts` 再遮一次。存储只带键名，不带值。
- **变成什么**：`src/sources/clip-diagnostic.ts` 把它写成一段 Markdown 接在本人的话后面（报错按时间排，失败请求一张表，代码片段用围栏），之后和别的 clip 一样：`ask` 起一轮，`source` 存成笔记，演示中 `turn: false` 记进演示。原件的 `meta.clip.kind` 记 `diagnostic`。
- **要不要改代码由助手定**：没有“诊断直接变交办”的路径。本人写“帮我修”，助手照常用它的工具判断是哪个仓库、要不要交办。

### 侧边栏

「诊断」页：这一页现在攒了几条报错、几条失败请求（标签上带数字），列表可展开看调用栈，可以去掉不相干的条目；下面是输入框和「问 omem」「存为原件」（演示中是「记进演示」）。切换标签页时跟着换。

## 二、录制：不开 DevTools 也有响应体，接口和操作对得上

现在录制的响应体只有 DevTools 开着才有。没有响应体，助手从录制里写技能时看不出页面上的数字来自哪个接口，只能写成点哪里、填什么。

### 响应体

页面钩子已经包着 `fetch` 和 XHR，采集并进它里面，不另包一层。

- **开关**：正在录的标签页，`page-bridge` 下发给钩子的内容多一个 `tapBodies: true`；没在录时钩子不读任何响应。
- **读什么**：响应的 `Content-Type` 是 JSON、文本类或 GraphQL 时 `clone()` 一份，最多读 512K 就停，按 `BODY_LIMIT`（32K）截断。`text/event-stream` 和没有结束的流不读。
- **怎么送**：钩子发 `omem:hook-body` 事件（方法、地址、状态、类型、正文、时间），桥转给后台，`recording-service` 遮盖后用现有的 `findPartner`、`mergeRequests` 并进 webRequest 记的那一条，`source` 多一个 `hook`。
- **不信页面**：页面能伪造这个事件。桥只收固定形状、限长的 JSON，后台只在这个标签页正在录时才收。

CDP 开启时钩子不在页面里，这时保持现状（靠 DevTools 送来的 HAR）。上传的字段不用改。

### 对应关系

放在 omem 里算（`src/remote/correlate.ts`），导入时对遮盖后的数据算一次。扩展录的和远程页录的都能用，改算法不用重新发布扩展。

| 关系 | 怎么认 | 例子 |
| --- | --- | --- |
| 这一步引起了哪些请求 | 已有：请求按时间归到同一个标签页里之前最近的一步（`step_id`）。再加一条上限，步骤之后 2.5 秒内发起的才算它引起的 | 点「查询」后 300 毫秒发的 `GET /orders` |
| 页面上看的内容来自哪个响应字段 | 标记步骤和点击步骤的元素文字，在之前收到的 JSON 响应里按值找，给出字段路径 | 标记“这里看的是状态” → `data.list[0].status` |
| 请求的参数从哪来 | 请求的查询参数、JSON 正文字段，等于之前某一步填的值、之前某个响应里的字段、或页面地址里的参数 | `orderId` 来自上一个响应的 `data.list[0].id` |

- **只认可靠的值**：长度不到 3 的值、布尔、`0`、`1` 这类到处都是的不拿来匹配；同一个值对上多个字段时都列出，标“不唯一”。被遮盖的值（`[REDACTED]`）不参与，所以令牌的来源对不出来。
- **给助手看**：`read_recording(part="requests")` 的每个接口带上“哪一步引起的”“参数来源”“页面上用到的字段”；`save_skill` 的 `from_recording` 把它们写进 `recording/requests.md`。
- **技能怎么写**：内置技能 `skill-from-recording` 加一段，接口的参数来源都对得上时优先写成调接口，对不上的步骤仍写页面操作。它只多了材料，写不写、怎么写仍是助手的事。

## 三、助手在本人的浏览器里操作

现在助手要操作网页，用的是它自己开的浏览器（`desktop-control` 技能，经 aad）。本人日常登录着的页面都在自己的 Chrome 里。这一期让助手能在本人的 Chrome 里读页面、点、填，本人在侧边栏里看着，随时能停。

### 通道

扩展主动连 omem，omem 不需要能连到这台电脑。

- **登记**：`POST /api/browser/bridge/hello`，带浏览器 id（扩展首次生成后存着）、名字、扩展版本、允许操作的站点模式。不上报 cookie，不上报全部标签页。
- **领任务**：`GET /api/browser/bridge/poll?browser=<id>`，omem 最多挂 25 秒，有任务就返回。service worker 靠 `chrome.alarms` 每 30 秒叫醒续上；侧边栏开着时由侧边栏页面保持轮询。
- **交结果**：`POST /api/browser/bridge/result`。
- **权限**：三个接口先只给本人。omem 这边在 `src/remote/browser-bridge.ts`，内存里记在线的浏览器和排队的任务，任务带运行 id，运行结束时没领走的作废。

### 工具

新分组 `browser`（`src/agents/tool-help.ts`，说明页 `skills/omem/references/browser.md`），主助手经分组拿到，后台角色不给。

| 工具 | 做什么 |
| --- | --- |
| `browser_tabs` | 列在线的浏览器，和其中允许站点上开着的标签页（标题、地址） |
| `browser_read` | 读一个标签页：正文文字、按选择器取的结构化数据、可选的可视区截图 |
| `browser_act` | 在一个标签页里执行一串步骤（见下） |
| `browser_fetch` | 在某个站点的页面里发一个同源请求，带着页面的登录（第四期） |

步骤是工具和扩展之间的约定：

```ts
type ActuatorAction = "navigate" | "open_tab" | "close_tab" | "click" | "fill" | "press_key" | "select_option" | "wait_for" | "extract";

interface ActuatorStep {
  id: string;
  description: string;
  action: ActuatorAction;
  tab?: "current" | "new_active" | "new_background" | { tabId: number };
  locator?: { role?: string; name?: string; text?: string; css?: string };
  value?: string;
  extract?: Record<string, string>;
  timeoutMs?: number;
}
```

- **定位**：先按角色和名字，再按文字，最后按 CSS 路径，和录制记元素用的是同一套取法（`shared/element-context.ts`）。对上多个或对不上就停在这一步，把候选交回助手。
- **执行**：`inject/dom-actuator.ts` 作为内容脚本执行，填写时发完整的 `input`、`change` 事件。同一个标签页的步骤经 `tab-operation-queue` 排队。
- **CDP**：跨域 iframe、文件选择框、拖拽这些内容脚本做不了的，CDP 关着时回答“需要开启 CDP 增强”，不自动打开。
- **读到的内容是材料**：页面文字交回时照 `src/sources/guard.ts` 加注入标记。

### 不做照搬步骤的回放

2026-11-14 去掉过回放（[remote.md](remote.md)「回放」）：录的多是每次内容不同的操作。这里不恢复它。技能仍是 Markdown，助手读了技能以后自己决定每一步发什么，页面变了能当场调整。侧边栏里“在这个站点上用某个技能”的按钮，做的是开一轮对话，让助手照这个技能在当前页上做。

### 本人看得见、停得下

- **侧边栏「操作」页**：正在操作哪个标签页、做到第几步、每步一句说明，「暂停」「停下」。侧边栏是窗口级的，助手换标签页时它一直在。
- **要本人接手的**：页面出现登录框、验证码时，执行器停下，把标签页切到前台，高亮那一处，侧边栏显示「我处理好了，继续」和「停下」。
- **要审批的**：见下一节。等批准的请求在「操作」页列出，本人可以直接在侧边栏批准或拒绝，和在飞书卡片上点是同一个提问。
- **从侧边栏发起**：本人在侧边栏里问 omem 时，对话带上这个浏览器和当前标签页，助手知道“这一页”指哪个。

## 四、借这台浏览器的登录

本人在飞书里说“查一下某个后台里今天待处理的单子”，助手借本人开着的 Chrome 去查，本人正在看的页面不动。

### 三种做法，按打扰从小到大选

| 做法 | 什么时候用 | 怎么做 | 本人看到什么 |
| --- | --- | --- | --- |
| 同源请求 | 要的是某个接口的数据（第二期的技能多半写成这样） | 找一个这个站点已开着的标签页，在页面里 `fetch`，带着页面的登录；没有开着的就在后台开一个 | 什么都看不到 |
| 后台标签页 | 数据要页面渲染出来才有 | `chrome.tabs.create({ active: false })`，用第三期的执行器读或操作，做完关掉 | 标签栏里多一个标签页，一会儿消失 |
| 前台确认 | 写操作、遇到登录或验证码 | 审批卡片发到飞书，侧边栏「操作」页同时列出；批准后才发，需要本人动手时把标签页切到前台 | 一张卡片，或一个等着的标签页 |

### 两道闸

这是让助手用本人的身份在别的网站上做事，默认关闭，两边都要放行才执行。

- **扩展这边（本人在这台浏览器上定的）**：设置里的“允许助手使用的站点”，默认空，按主机模式加（如 `*.example.com`）。不在名单里的站点，任何请求和操作都直接拒绝，omem 说什么都不执行。另有一个开关“写请求先问我”，默认开：开着时非 GET 的请求和 `browser_act` 的点击、填写都要本人在侧边栏点过才执行。
- **omem 这边（规则）**：`browser_fetch` 和 `browser_act` 发出前过 `gateOperation`，按操作规则里未限定来源或 `source: browser` 的 HTTP 规则判定，命中“要批准”的发审批卡片，命中“拒绝”的不发。没有规则命中时，GET 放行，其余要批准。判定在 omem 进程里做，不新开对外的判定接口。
- **飞书网页不在范围里**：租户的飞书域名在 omem 这边固定拒绝写请求和操作，本人加进名单也一样。以本人身份发消息、发邮件、发日程邀请的路径不因为这一期变多（根目录 `AGENTS.md`「渠道」）。
- **交回前遮盖**：响应和页面内容在扩展里按录制的规则遮一遍再交给 omem，cookie、令牌不出浏览器。
- **留痕**：每次借用写 `audit_events`（哪次运行、哪个浏览器、方法、主机、路径、判定），「操作」页留最近的记录。

成员的浏览器、多台浏览器之间怎么选，放到这一期做完以后再定。上线时在根目录 `AGENTS.md` 的「渠道」后面补一段，写明这条路径的范围和两道闸。

## 五、盯住页面上的一块

本人在页面上选一块内容，写一句“出现状态是失败的行就叫我，顺便说说原因”。扩展按间隔自己看，内容没变就什么都不做；变了才告诉 omem，由规则决定怎么处理。

### 建一个

「选择」里选中元素或区域以后，除了记下，多一个「盯住这里」：填条件（一句话）和间隔（最短 5 分钟，默认 20 分钟）。记下的东西：

```ts
interface WatchTask {
  id: string;
  url: string;
  label: string;
  locator: { css: string; role?: string; name?: string; heading?: string };
  condition: string;
  intervalMinutes: number;
  whenClosed: "open_background" | "skip";
  baselineText: string;
  baselineHash: string;
  lastCheckedAt?: number;
  lastChangedAt?: number;
  paused?: boolean;
}
```

任务存扩展的 `chrome.storage.local`（走 `shared/extension-storage.ts`），同时登记到 omem（`POST /api/browser/watches`，表 `browser_watches`：谁的、哪个空间、地址、条件、最近一次变化），这样网页上和助手都知道有哪些在盯。

### 怎么看

- **定时**：`chrome.alarms`（manifest 加 `alarms` 权限），一个闹钟轮着查到期的任务。
- **取内容**：这个地址有开着的标签页就直接读；没有时按任务的 `whenClosed`，后台开一个标签页等内容出现（最多 15 秒）读完关掉，或跳过这次。
- **比对**：文字去掉空白差异和时间样子的片段后算哈希，和上次一样就结束，不联系 omem。
- **找不到了**：连续三次定位不到元素，任务标成“失效”，侧边栏和 omem 上都显示，不再检查。

### 变了以后

扩展发 `POST /api/browser/watches/:id/changed`，带旧文字、新文字（各 8K 以内）和地址。omem 更新这一行，发一个 omem 事件 `browser.watch.changed`（带任务 id、条件、新旧文字，作为外部材料）。

处理它的是规则。建任务时 omem 同时起草一条规则：触发 `omem`、子类型 `browser.watch.changed`、条件是这个任务 id，判断方式 `ai`，判断依据是本人写的那句条件，动作是通知本人或交给助手。规则和别的规则一样在规则页能看、能改、能停。没命中条件的变化只更新基线。

不为“盯网页”另写一条判断流程，轻模型判断、通知、交给助手都用规则已有的。

### 侧边栏

「盯住」页：列出任务、上次看的时间、上次变化，暂停、删除、立刻看一次。

## 六、这一页在 omem 里有什么

本人打开一个页面，侧边栏顶部显示 omem 里和它有关的东西。全程不调模型。

### 什么时候查

- **默认只在侧边栏开着时查**：切到一个网页并停留 3 秒后查一次。设置里可以改成“侧边栏关着也查，有内容时在工具栏图标上标个数”，默认关，因为它会把本人看过的页面地址都发给 omem。
- **不查的**：非 http(s) 页面、无痕窗口、搜索结果页、本人排除的站点。
- **缓存**：同一个规范化地址（去掉 `utm_*` 这类追踪参数，查询里的密钥按 `redactUrl` 遮掉）15 分钟内只查一次，本地留最近 200 个。

### 接口

`POST /api/browser/context`，正文 `{ url, title?, heading? }`。`url` 必填，只收 http(s)，最多 2000 字符；`title`、`heading` 各最多 300 字符。权限同搜索（`search.use`），按调用者的空间和各类内容的查看权限过滤后再计数。这次查询不写原件、运行或查询诊断，日志不记正文。

| 返回的一组 | 怎么找 | 最多 |
| --- | --- | --- |
| 这个地址的原件（`url-sources`） | `sources.uri` 原样或规范化后相等；剪藏图片、笔记的 `meta.pageUrl` 规范化后相等 | 5 |
| 同站点的原件（`site-sources`） | 同一 hostname，http/https 和不同端口都算，排除上一组，按最近 | 5 |
| 引用了它们的 Wiki 页（`wiki`） | 两组全部可见原件经 `page_cites` 找页面，不只看展示的十条；页面去重 | 5 |
| 内容相近的页面和记忆（`related`） | 标题加一级标题调 `search()`，仅全文、仅 `page`/`memory`，排除已展示的引用页 | 5 |
| 这个站点上的技能（`skills`） | `remote_recordings.target` 的 hostname 相等；技能还存在、非草稿且启用。成员只查自己的录制，其他空间独占的技能不显示 | 5 |

地址比较去掉普通片段，保留 `#/…` 和 `#!/…` 路由（路由的查询部分按 `redactUrl` 去掉）；去掉追踪参数、尾部多余斜杠，主机小写，查询参数排序。密钥参数按 `src/remote/redact.ts` 遮盖后比较，用户名和密码也去掉。追踪清单见 `BROWSER_TRACKING_PARAMS`，普通业务参数保留。

原件查询在读进程中执行，URI 和 `meta.pageUrl` 都用索引范围缩小到站点候选，再做规范化比较。索引带上结果所需的元数据，避免逐条回读原件大行；只有同路径候选才做完整规范化。只读任务不加载向量索引依赖，向量任务开始时才初始化。

`pageUrl` 用表达式索引，已有剪藏无需回填；剪藏笔记从这一版开始也保存 `pageUrl`。历史笔记没有这个字段时，仍可通过同次剪藏的图片找到来源。

标题为空、少于四个非空白字符或为“首页”“登录”“Welcome”等通用标题时跳过相关组。相关组最多等待 800 ms，超时或检索失败就省略；关闭向量、重排和插件检索，全程不调模型。

返回形状如下，`groups` 按表中的顺序排列，只包含非空组。每组 `items` 最多五条；原件、Wiki、技能的 `total` 是权限过滤后的全部匹配数，相关组的 `total` 是最多 30 个检索结果中排除已展示引用页后的条数。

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
    ] }
  ]
}
```

扩展按 `group.id` 选择组名，按条目的 `type` 选择链接；显示 `title` 或技能的 `name`/`description`。`ref` 是 omem 引用，`id` 是接口和网页使用的原始 id。网页用 hash 路由，动态值需 URL 编码：

| 条目 | 网页地址 |
| --- | --- |
| 原件 | `#/sources/<id>` |
| Wiki（含相关组里的 page） | `#/wiki/<spaceId>/<slug>`，slug 的每一段分别编码，保留分隔 `/` |
| 技能 | `#/agents?tab=skills&name=<name>` |
| 记忆 | `#/memory`；目前没有单条记忆的网页路由，扩展可展示 `snippet` 和 `ref` |

盯住任务留到第五期表存在后再增加组；这版不建表、不返回该组。扩展应忽略不认识的 `group.id`，方便后续加组。

没有任何一组有内容时返回 `{ "groups": [] }`，侧边栏不显示这一条。接口已做，扩展侧边栏未接。

### 侧边栏

顶部一条「这一页」：有几篇原件、几页 Wiki、几个技能，点开是列表，每项链到 omem 网页上对应的地方。技能后面有「在这一页上用」（第三期可用后），盯住任务后面有暂停。

## 和最初方案不同的地方

最初的方案是一份外部文档，下面几处按仓库现状改了：

| 最初的写法 | 现在的写法 | 原因 |
| --- | --- | --- |
| 新建 `inject/fetch-xhr-tap.ts` 包 `fetch` 和 XHR | 并进 `inject/page-hook.ts` | 钩子已经包着这两个，再包一层同一个请求会被处理两次 |
| 对应关系在扩展里算，上传 `apiCorrelations` | 在 omem 导入时算 | 远程页的录制也能用；数据在 omem 里是全的；改算法不用发扩展 |
| 回放技能里的步骤（`ReplayPanel`、`GET /api/skills/browser-executable`） | 助手读技能后自己发步骤 | 技能没有结构化步骤，回放在 11-14 特意去掉过 |
| `POST /api/agent/actuate-step` | 工具分组 `browser` 加扩展的长轮询通道 | Agent 的动作一律走工具，由工具层校验和记录 |
| 失败请求放 service worker 的内存 | 放 `chrome.storage.session` | MV3 的 service worker 会被回收 |
| 诊断拼成 Markdown 走现有的 clip | clip 加 `diagnostic` 字段，omem 里渲染 | omem 能再遮盖一次、限长 |
| `POST /api/wakeup/watch-trigger`，后端调轻量模型判断 | omem 事件 `browser.watch.changed` 触发规则 | “遇到某类事就做某事”用规则表达 |
| `POST /api/memory/context-match` | `POST /api/browser/context` | 返回的不只是记忆 |
| 远程借用只靠扩展的域名白名单 | 扩展的名单加 omem 的操作规则，飞书网页固定排除 | 写操作的审批已有统一的执行点；不新增以本人身份发消息的路径 |
| 停留 3 秒就查相关内容 | 默认只在侧边栏开着时查 | 不然本人看过的页面地址都会发给 omem |

## 没定的

- **console 的包装**对 DevTools 里来源行的影响（第一期开工时先验）。
- **第四期的默认判定**：没有规则命中时 GET 放行、其余要批准，是否够严；要不要对读请求也按站点先问一次。
- **成员**：第三、四期先只给本人。成员用自己的浏览器时，通道和名单按人分开，等本人这一条用过一段再做。
- **盯住任务的上限**和后台开标签页的频率，先定每个浏览器 20 个、同一时刻只开一个后台标签页。
