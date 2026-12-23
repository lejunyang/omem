# 助手操作这台浏览器

扩展主动向本人连接的 omem 登记并领取任务。管理页的站点名单是本地硬闸；名单为空时不登记、不轮询。

## 通道和恢复

- **登记**：稳定 ID 和名字存在 `omem.bridge.identity`（local）。默认名字为“系统名 上的 Chrome”。只在当前生效的连接归属、实际地址与令牌、浏览器身份、站点集合或 CDP 能力变化时重新登记。无关连接、连接显示名及默认空间变化不停止任务，名单换序与重复项也不影响任务。
- **轮询**：同一时刻只有一个 poll，宿主最长挂 25 秒，客户端 28 秒超时。失败按 1、2、4、8、16、30 秒退避；`omem.bridge.poll` alarm 每 30 秒续接。
- **侧边栏**：`connectBridgeSide(windowId, changed)` 返回清理函数。它用 `omem-bridge:side` 长连接每 20 秒发消息；已有「这一页」长连接也可提供侧边栏打开的依据。
- **在场**：idle 为 active、被操作页是聚焦窗口前台页、该窗口侧边栏打开，三项同时成立。每次 poll 和 judge 重新查。
- **恢复**：领取先存 `omem.bridge.session`（session），然后执行。后台重启后正在执行的任务上交中断结果，已完成的只重传结果；同一任务 ID 不再执行。任务结果和判定合计留最近 50 条历史。

## 固定技能步骤回放

回放任务的 `kind` 为 replay，技能名只取任务顶层的 `skill`。宿主已经替换输入，并把 `steps` 切成 `from` 开始的后半段；扩展直接调用同一个步骤执行器，不重新读取技能文件或解释正文。

| 字段 | 执行与结果 |
| --- | --- |
| from、startStep、totalSteps | from 包含当前步骤；startStep 从 1 起，totalSteps 为完整技能的总步数。扩展只执行下发的 steps。 |
| steps[].expect | URL 和请求地址按宿主技能文件的正则核对；元素出现仍用同一个定位器。普通 act 的地址预期保留星号通配。 |
| 结果 steps[].actionDone | 动作已完成为 true。动作完成、预期失败时本行仍为 ok=false，便于助手核对后决定续放位置。 |
| stoppedAt、reason、text | 定位失败、歧义、预期失败、页面错误或登录立即停止。text 为遮盖后的当前页面摘要，最多 4,000 个 UTF-16 单位。读不到页面时为空串。 |
| candidates | 歧义使用 `{locator:{role?,name?,text?,css?},description?}`，最多 20 项、合计 20,000 字节；空定位字段省略。 |
| 数据预算 | 提取值逐行压缩，全部步骤共用 60,000 字节预算，保留连续步骤账本。截图可选，本版停止现场只交文字与候选。 |

回放的写请求仍先问 judge 再进 Mock 和网络。judge 携带后台持有的 taskId、runId 和 `progress:{steps,stoppedAt,text}`；扩展不自报技能名。pending 把原任务和请求挂住，继续轮询；批准后带原 askId 复判，被拒后当前步骤失败，后续步骤不执行。

步骤核对 expect 时，pending 沿用请求闸等待审批，等待时间不计入单步 timeoutMs。批准并完成请求收尾后，从当前时间重新计算该步的预期截止时间；默认再等 15 秒，最长到任务 expiresAt。拒绝或任务到期仍停在当前步骤，动作不重放。

登录框出现时，回放交回 login 现场并解除任务范围，由助手或本人处理后新建带 from 的回放。普通 act 的登录接管仍等待 resume。暂停、继续、停下沿用原控制消息，任务期限不延长。

worker 被回收时，执行器及在途请求的状态已经丢失。恢复后只补读当前页面，交回“在第 N 步之后中断”，不自动重放。若最后一步已做完但请求收尾尚未确认，仍交该步 actionDone=true、ok=false，请助手先核对结果。已在 outbox 的最终结果保持原样重传。

宿主的 reason 枚举没有名单拒绝、取消和后台中断，扩展统一用 page_error，具体原因写在 error；本地 scene 另带 interruptedAfter。宿主生成 step、stepNumber、skill 和 hint。宿主当前的回放归一化会省略额外的 requests，因此回放工具结果里的请求明细以 expect 和失败说明为准。

真实 omem 联调用 HTTPS 的虚构测试域名。当前宿主 webUrl 校验拒绝 localhost 和 IPv4 地址；页面注入标识已支持非安全上下文，普通 HTTP 域名可发起判定；登记前内部错误会回传步骤失败。

## 给界面的约定

类型从 `src/shared/bridge-messages.ts` 读起；宿主任务协议在 `bridge-protocol.ts`。

| 类型 | 界面用途 |
| --- | --- |
| BridgeState、BridgeIdentity、BridgePresence | 通道状态、名字、在场及三项依据 |
| BridgeTaskState、ActuatorStep、StepResult | 运行、标签页、阶段、步骤说明、当前位置和每步结果 |
| BridgePending | 等审批请求的方法、主机、路径、askId、runId 与规则名 |
| BridgeRecord | 最近 50 条任务和判定记录 |
| BridgeMessage、BridgeReply、BridgeSideMessage | 命令、回复和长连接心跳 |

既有消息的含义和请求参数不变，只扩展状态字段：

| 字段 | 界面呈现 |
| --- | --- |
| BridgeTaskState.kind、skill | replay 显示“照技能〈skill〉回放”；act 显示“助手临场操作”。skill 为宿主登记的技能名。 |
| startStep、totalSteps、index、steps | index 保留本次步骤数组的下标。完整技能步号为 startStep + index；步骤说明读 description，省略时显示 action。 |
| actionDone、scene | 正在审批时显示 scene.reason=pending 与遮盖摘要；actionDone 说明动作完成情况，不作为网络发送或成功依据。 |
| BridgeRecord.taskKind、skill、scene | 任务结束后从 recent 中 kind=task 的记录读取现场。scene 包含 stoppedAt、reason、text、stepNumber、step、actionDone 和可选 candidates / interruptedAfter。 |

`tasks` 仍只列正在执行的任务，`recent` 仍是最近 50 条任务与判定记录。失败原因读任务记录的 outcome；不要把同一 taskId 的 judgment 记录当成停止结果。

| 消息 | 请求 | 回复 |
| --- | --- | --- |
| `omem-bridge:state` | 无 | `{ok,state}`：开关、连接、浏览器身份、在场及三项依据、任务、待审批、最近记录 |
| `omem-bridge:rename` | `name` | 更新身份并重新登记后的状态 |
| `omem-bridge:control` | `taskId,action`（pause / resume / stop） | 更新后的状态；登录处理完也发 resume |
| `omem-bridge:site` | `taskId,host,choice`（once / always / deny） | 更新后的状态；只认任务停在 site 阶段、host 等于 `state.site.host` 的那一条 |
| `omem-bridge:answer` | `askId,approved,choice?` | 调宿主现有审批；choice 为 0 批一次，1 对应卡片提供的以后不再审批 |
| `omem-bridge:context` | `windowId` | 名单内前台页的 `browser:{id,tabId,url,title}` |
| `omem-bridge:changed` | 后台广播 | `state` 与主动查询相同 |

命令仅接受扩展页面。页面桥只提交有界材料，不能控制任务、回答审批或改变名单。
页面挂载时先查询 state，再用 `connectBridgeSide(windowId, changed)` 接广播和保持连接；卸载时调用返回的清理函数。

## 接口适配

管理页接受带端口的主机，宿主 hello 只接受主机名。登记时移除端口，本地执行仍使用管理页原名单逐次核对端口。IPv6 主机暂时无法向宿主登记（hello 校验不接受方括号）；本地不会因此扩大名单。

后台启动时同步注册通道、执行器与判定监听。

## 界面接线

界面只读上面的消息，不改后台。纯函数在 `shared/bridge-view.ts`（单元测试 `bridge-view.test.ts`），状态读法在 `shared/use-bridge-state.ts`。

| 地方 | 读什么 | 发什么 |
| --- | --- | --- |
| 侧边栏「操作」页（`sidepanel/ActPanel.vue` 和 `Act*.vue`） | state：在场三条、任务步骤、pending、最近 50 条 | control（暂停、继续、停下）、answer（批准 choice 0、“以后不再问” choice 1、拒绝） |
| 侧边栏的壳（`SidepanelApp.vue`、`ActBanner.vue`） | 同一份 state：等批准 + 等登录的数 | 只切页 |
| popup | state（不连长连接，popup 开着不算侧边栏开着） | 无，点胶囊打开侧边栏的 `act` 页 |
| 管理页「允许助手使用的站点」 | enabled、connected、error、browser、recent | rename |
| 页面顶部的胶囊（`background/agent-capsule-service.ts`、`inject/agent-capsule.ts`） | 后台里 `snapshot().tasks`，听 `omem.bridge.session` 的变化重画 | `omem-act:capsule`（pause / resume / stop），后台核对发消息的标签页就是任务的标签页再调 `client.control` |

- **一条长连接**：侧边栏的壳里 `provideBridge` 连一次 `connectBridgeSide`，横幅和「操作」页共用。长连接只在侧边栏建（它就是“侧边栏开着”这条依据）。
- **页面状态**：名单为空是功能关着；有任务或待批准就画任务；通道连上是空闲；没连上时看侧边栏自己的 omem 连接，没有能用的连接写“没连 omem”，有连接且后台给了 error 写“在重连”。
- **胶囊**：只画在任务的 tabId 上，而且那一页要在名单里（登录跳到名单外时不画）；任务离开进行中列表就撤；页面跳转后 `tabs.onUpdated` 完成时重画。胶囊整块 `data-capture="hide"`，选择、录制和助手自己的截图都不带；按钮只认 isTrusted 的点击，只能暂停、继续、停下，不能批准写请求。

回放字段已接入：`BridgeTaskState.kind: "replay"`、`skill`、`startStep`、`totalSteps` 与界面读法一致。任务卡显示宿主登记的技能名，步号从 startStep 起，总数为 totalSteps。

### 操作页的后台字段

后台通过原 state 消息提供以下字段；发起来源字段的界面呈现由任务卡接线：

| 类型 | 字段 | 界面怎么用 |
| --- | --- | --- |
| BridgeTaskState | `candidates`（同 act 结果的候选） | 停在“对上多个元素”时在任务卡里列出 |
| BridgeTaskState | 结束后留一会儿（phase done / failed、message） | 完成和失败状态保留 30 秒，message 写原因 |
| BridgeRecord | `reason`（presence / rule / approval / default）、`rule`、`skill` | 记录后面的依据：你在场、规则〈名字〉、你批准的、技能〈名字〉、默认 |
| BridgePending | `body`（遮盖后的请求内容摘要）、`reason`、`remember` | 展开看请求内容；没有规则名时的原因；卡片没有“以后不再审批”时藏掉那个链接 |
| BridgeTaskState | `runTitle`、`initiator:{name?,channel?,conversationId?,conversationTitle?}` | 运行标题及发起人、渠道和会话；字段取宿主原运行，不采信页面 |

任务持久登记后发 `POST /api/browser/bridge/ack {browser,taskId}`。宿主收到确认或结果前重发同一任务 id；扩展正在执行的只重确认，已经完成的重交原结果。`POST /api/browser/bridge/presence {browser,presence}` 单独更新在场，保留正在挂着的 poll。

判定请求在离开扩展前按 `redactUrl` / `redactBody` 遮盖。原 URL 仅留在本地请求跟踪里用于核对 webRequest；JSON `redactedBodyPaths` 标出遮盖的位置，字段规则读取这些位置、其子路径或包含遮盖字段的父对象时只允许单次批准。普通键沿用点号形式，特殊键使用 JSON 引号下标，例如 `$.items[0]["amount.secret"]`；嵌套字段仍为 `$.items[0].amount.secret`。宿主与字段读取共用识别引号的路径分段，先有界收集正文的完整路径与旧别名候选，再归并上报标记。完整路径优先于同名旧别名；没有完整路径时才转换旧别名，有歧义就把全部候选保留为未知，无法还原时将整个正文标为未知。`.0` 与 `[0]` 等价，敏感字段在场也不跳过审批或提供记住选项。`requestId` 保持原请求身份，遮盖后相同的正文不会合并审批。pending 的 body 限 4,000 字符，remember 来自实际卡片的 ownerChoices；未知字段审批为 false。记录保留 reason、rule、skill。

HTTP 请求体和工具参数规则共用的保存校验接受点号字段、数字下标与 JSON 双引号下标，只接受合法 JSON 字符串转义。旧规则 `$.items[0].amount.secret` 继续表示嵌套字段，不映射到字面键；字面键须改存 `$.items[0]["amount.secret"]`。只有字面键的正文不会命中旧路径，后续规则及在场默认行为仍会生效。

注入脚本共用 HTTP 上可用的消息 id；登记前内部错误也回传失败材料。主文档和子文档的握手都登记在原任务里；只有主文档能解除启动保护，子文档的失败不能被漏掉。普通步骤和回放都在请求核对后才记成功，末步保留 2.5 秒收尾窗口。

## 步骤执行与读取

`background/actuator-service.ts` 的 `runSteps` 执行一组步骤，通道的 act 与 replay 都调它。每一步先检查名单和暂停状态，再核对元素与预期。默认每步 15 秒，同时受宿主任务的 expiresAt 约束。以下为新执行器的行为约定，合并后的实测结果见 `validation.md`。

- **等待定位**：角色与名字、文字、CSS 依次尝试。click、fill、select_option、press_key 及新增的定位动作遇到 missing 或 disabled，在单步时限内每 150–250 毫秒重找一次。每次重找仍经 `invoke` 检查名单和暂停状态；超时分别说明“等了 N 秒还没出现”或“一直不可操作”。某一级匹配多个立即停，最多返回 20 个候选；不降级到下一种定位来掩盖歧义。
- **Shadow DOM**：定位、可见性、登录检测、extract、正文读取和截图遮盖都遍历 shadow root。open root 直接读取，closed root 由内容脚本的 `chrome.dom.openOrClosedShadowRoot` 读取；该能力不可用时只支持 open root。CSS 在各 root 内匹配，候选路径用 `宿主路径 >>> 内部路径`，支持多层并可用于再次定位。全部 root 共用 10,000 个元素上限。
- **iframe**：只向名单内的框架注入，汇总其候选并在目标元素所在框架执行动作。同源与跨域框架使用同一规则，跨框架对上多个仍立即返回 ambiguous。坐标命中同源 iframe 时读取其当前文档地址，跨域读取被拒时回退 src；无匹配报告文档变化，多匹配报告歧义。about:blank / srcdoc 文档按浏览器父框架链继承站点范围，继续核对实际文档地址；无可解析地址时只匹配当前父框架下唯一的空白或 srcdoc 文档，不唯一则提示改用元素定位。子框架候选增加遮盖后的 `frame` 地址，主框架省略；执行回复按目标框架的 documentId 核对。子框架加载失败或注入被拒时跳过，回包 message 记录遮盖后的地址与原因；只有主框架注入失败中止整页，并说明框架地址。名单外框架不注入，受阻定位说明“元素在名单外的框架里”并给出主机。
  新增的 `webNavigation` 权限只用于 `getAllFrames` 枚举框架，再按站点名单过滤；不监听导航事件。用户更新扩展时会看到新的权限提示。
- **输入**：原生 setter 后发送 input、change；支持原生输入、文本域和 contenteditable。press_key 发送键盘事件，并实现 Enter 提交、Tab 焦点切换、选中和删除的常用默认行为。
- **页面**：打开页面前登记任务范围；只关闭 `omem.bridge.ownedTabs`（session）中助手创建的标签页。未给 tabId 时优先借同源已开页面，没有才在后台临时开页，用完关闭。
- **预期**：地址用 `*` 通配、元素出现、请求方法 / 地址 / 状态全部满足才继续。预期失败交回已做步骤、停止位置和页面正文片段。
- **读取**：页面正文、提取值和错误文字复用录制的 sensitiveKey 判定，包括 pwd、ticket、credential 和回跳字段。完整 JSON 正文及可见的独立 JSON 配置块先按结构遮盖，凭据对象或数组整体隐藏；配置与标题并列或带语法高亮子节点时仍按完整块处理。普通文本继续遮盖敏感键、Bearer 和 URL；全部在分页及选择器截断前完成，fetch 响应按 redactBody 遮盖。遮盖后的正文每页最多 `limit` 个 UTF-16 单位和 200,000 个 UTF-8 字节。`nextStart` 指向实际返回正文的末尾，续读时照传。分页保留完整代理对；页首字符占两个单位且 `limit` 为 1 时，提示用同一 `start` 和更大的 `limit` 重读。通用结果限长仍作为最后一道保护。
- **选择器和截图**：正文和选择器共用保留节点对应关系的遮盖视图。选择器返回文本数组；命中配置块内子节点时继承敏感父值的遮盖，普通子字段仍可读。JSON 只替换敏感值范围，保留缩进。没有布局盒的 display: contents 容器保留可见后代及节点映射。正文过滤 hidden、aria-hidden 属性下的内容；截图按实际渲染建立视图，包含 CSS 覆盖 hidden 或 aria-hidden 仍显示的配置。正文与截图两路识别出的遮盖范围按原 DOM 节点取并集：可见行号混入截图文本时，正文视图识别出的跨行凭据对象和数组仍被遮盖。截图按实际遮盖范围隐藏有敏感文字的原节点，纯空白范围不隐藏父容器，普通配置保持可见；受保护字段、iframe 和操作浮层同样隐藏，截完恢复。截图沿用扩展统一节流。
- **同源请求**：MAIN world fetch 使用页面登录，只接受四种允许的请求头。禁止自动跟随请求重定向，避免在其他站点发送原请求。

名单内子框架的遮盖后正文接在主框架之后，每段前标 `[iframe 〈origin〉]`。分页和字节预算按拼接后的整体计算。Shadow DOM 内的敏感字段同样先遮盖再分页；截图遮盖遍历 shadow root，保留截图后恢复节点的行为。截图结果带 `viewport: { width, height, devicePixelRatio }`，用于把图片位置换算为视口 CSS 像素。

### 点击、悬停和滚动

这些动作经同一个定位、名单和暂停检查入口执行。页面收到的是合成事件，要求 `isTrusted` 的组件仍需用户处理。

| 动作 | 页面行为 |
| --- | --- |
| click | 在元素中心依次派发 pointerover、pointerenter、mouseover、pointerdown、mousedown、focus、pointerup、mouseup、click。事件带 clientX/Y、button、buttons、pointerId、isPrimary；链接、勾选框和表单保留点击默认行为。只监听 mousedown / pointerdown 的组件也能收到事件。 |
| hover | 派发 pointerover、pointerenter、pointermove、mouseover、mouseenter、mousemove；保持悬停，不立即派 leave，直到下一个动作。 |
| double_click | 两次完整点击，再派 dblclick；两次点击的 detail 分别为 1、2。 |
| right_click | 派发 button=2 的 pointerdown、mousedown、pointerup、mouseup，再派 contextmenu。 |
| scroll | 有 locator 时滚动可滚动元素，否则把元素滚进视野；没有 locator 时滚动页面或最近的主滚动容器。value 为 up / down（一屏的 80%）、top / bottom 或 `x,y` 像素增量；返回滚动后的位置。 |

### 坐标与拖拽

click、double_click、right_click、hover、drag 可用 `point: { x, y }` 代替 locator，两者二选一。坐标以主页面视口左上角为原点，单位为 CSS 像素；视口外坐标直接报错。先用 elementFromPoint 命中元素，遇到 shadow 宿主继续向 root 内查找；遇到名单内 iframe 换算为框架内部坐标后交给该框架。坐标结果带命中元素的 role、name、text、css 候选，子框架还带 frame。

drag 的起点为 locator 或 point，终点为 `to: { locator?, point?, offset?: { x, y } }`。起终点必须在同一框架，终点在别的框架时明确报告不支持跨框架拖拽。

| mode | 拖拽方式 |
| --- | --- |
| auto（默认） | 起点自身 draggable 或位于 draggable 祖先内时选 html5，其余选 pointer。 |
| pointer | 起点 pointerdown / mousedown，沿直线分 10–20 段派 pointermove / mousemove，每段约 16 毫秒，到终点 pointerup / mouseup。 |
| html5 | 起点 dragstart，同一个 DataTransfer 贯穿沿途 drag / dragenter / dragover、终点 drop 和起点 dragend。 |

### 上传文件到页面

upload 步骤为 `{ action: "upload", locator?, files: [{ ref: string, name?: string }] }`。files 为 1–10 项，ref 为 1–500 字的字符串；ref 的解析与文件获取由文件来源实现负责。扩展的 `shared/upload-files.ts` 定义以下接口，`createActuatorService` 接受可选依赖；未接入时 upload 报“上传还没接通”。

```ts
type UploadFileSource = (
  task: BrowserTask,
  step: ActuatorStep,
) => Promise<{ name: string; type: string; bytes: ArrayBuffer }[]>;
```

| 上传目标 | 页面行为 |
| --- | --- |
| input[type=file] | 用 DataTransfer 组装文件，赋给 files，再派 input、change。 |
| 其他定位元素 | 当成拖放区，派 dragenter、dragover、drop；dataTransfer.files 携带文件。 |
| 没有 locator | 使用这个任务最近一次捕获的文件选择框，支持尚未挂进 DOM 的 input。 |

任务期间，独立的 MAIN world 文件选择框模块包装 `HTMLInputElement.prototype.click` 和 `showPicker`，记录 type=file 的输入框并保留引用。触发步骤仍算动作成功，结果带 `fileChooser: { id, multiple, accept }`，同时说明“页面想打开文件选择框，用 upload 步骤交文件”。这个结果表示需要后续 upload，不表示文件已交给页面。

未挂进 DOM 的 input 在 MAIN world 组装文件，文件内容经扩展既有页面通道传入。网页可见这条通道，传入的文件就是用户指定交给该页面的内容。sandbox 未开 allow-scripts 时，MAIN world 的 null 回包表示没有选择框，隔离世界里的点击、填写与定位 upload 照常执行。无定位 upload 扫描容忍单帧注入失败，继续用其他文档已捕获的选择框；目标确需 MAIN world 交文件而脚本被禁用时说明原因。文件选择框记录只供当前任务续用；任务卡如何展示 fileChooser 由界面接线处理。

上传验收用假的 UploadFileSource，核对页面通过 FileReader 读到文件名、大小和前几个字节。主干已提供 `background/upload-source.ts` 和 FormData / XHR upload 的请求发送；`background.ts` 的执行器创建处仍需传入文件来源。文件到达页面与服务器收到上传是两个验收点，完整文件来源链路仍需联验。

### 等本人处理

| 规则 | 条件 | 动作 |
| --- | --- | --- |
| password | 可见的密码输入框 | 高亮、切前台、等继续 |
| otp | 可见的 one-time-code 输入框 | 高亮、切前台、等继续 |
| captcha | 可见的 captcha 标识容器、data-sitekey 或验证码 iframe | 高亮、切前台、等继续 |
| 登录跳转 | 名单外主机含 login / signin / sso / auth / accounts 独立段 | 先阻止导航、切前台让本人处理，不在名单外执行步骤 |
| 名单外站点 | 步骤要打开名单外的地址（navigate、open_tab、任务起始页、`tab` 指向的页），或页面跳转被网络闸挡下（`main_frame`），且不属于登录跳转 | 任务进 `phase: "site"`，`site: {host,url}`（url 遮盖）；不切前台；侧边栏 `omem-bridge:site` 回答 |

**名单外站点的回答**（`background/task-sites.ts`、`bridge-service.ts`、`bridge-gate.ts` 的 `sitesChanged`）：

- **once**：主机记进这个任务的临时名单（只在内存，任务结束清掉）。执行器、页面钩子的 state、判定的页面检查和 DNR 的 ALLOW 都认它；写请求照常问 omem 判定。
- **always**：主机写进 `omem.assistant.sites`。名单只增不减时 `bridge-client.configure` 原地换 `sites`、重新登记，不换代次、不停在跑的任务；名单缩小仍按换连接处理。
- **deny**：任务以 `ActuatorError("site", "本人没有允许 〈主机〉")` 结束。
- 放行后请求闸给这个任务的标签页重装 DNR、通知钩子重读，被挡的那次跳转重新打开；执行器在 `tab()` 里等它加载完再继续。等回答的时间加回单步时限（navigate、open_tab、`invoke`、`waitLoaded`）。任务总时限不延长，到期报“等本人允许 〈主机〉 超时”。
- 只认扩展页面发来的消息；页面顶部的胶囊只有「去侧边栏」（`omem-side:open` 到 `act` 页），不能回答。

普通 act 接管期间暂停任务的请求拦截，让本人正常登录。名单外登录导航已被阻止，本人可手动刷新登录页；回到名单内页面后点继续。继续时重新检查页面与名单，仍有登录框就再次等待。回放交回 login 结果，由新任务的 from 续放。任务总时限不会延长。

名单内跨域 iframe、同框架拖拽和文件选择框续传按上面的执行器约定处理。要求可信键盘或指针事件的网站仍需用户接手。

CDP 开着时任务照常执行，写请求多一道网络层的闸（见下面「CDP」）。

**可信输入**（`background/cdp-input.ts`）：CDP 开着、任务标签页连着调试器时，顶层框架里的 click、double_click、right_click、hover、drag、fill 和认得出键名的 press_key 走 `Input.*`，页面收到 isTrusted 为真的事件。做法是 step 命令带 `aim`：页面照常定位、滚进视野、高亮，指针类只回坐标，填写先聚焦并选中旧内容、按键只聚焦（`dom-actuator.ts` 的 `aimAt`）；`actuator-page.ts` 的 `callFrame` 收到坐标后调 `TrustedDispatch`（`performAim`）发事件，再照常核对文件选择框。子框架、滚动、上传、下拉框仍派合成事件（子框架的坐标要叠加各层父框架的偏移，这一版没做）。任务期间 `Page.setInterceptFileChooserDialog` 拦下系统的文件对话框；可信点击直接点中文件输入框时由 `Page.fileChooserOpened` 认出，结果写“用带 locator 的 upload 步骤”。

## 写请求的执行顺序

`bridge-gate.ts` 是唯一判定入口。每个任务关联实际标签页，页面只提交有界的方法、URL、正文、类型；运行和任务编号由后台补齐。所有 POST、PUT、PATCH、DELETE 都问 judge；watch 的 revision 改变后更新页面范围，空 watch 也不会放行写方法。

1. **先判定**：fetch / XHR 在 MAIN world 挂起；原生 submit 事件在隔离世界拦下，程序直接调用 form.submit 也进入判定。每次判定重查名单、CDP、任务期限和当前在场。
2. **后 Mock**：allow 后才取 Mock 候选并执行；批准绑定任务批次和原截止时间，进入 Mock 与原生发送前重查。延迟透传期间取消、到期、登录接管或开启 CDP 会撤销尚未发送的许可；deny、断线、判定超时使 fetch reject / XHR error，原生表单不导航。被拒的请求不会进入 Mock。
3. **最后采集**：录制与采样看到页面实际收到的响应，包括 Mock 后的正文。后台 webRequest 观察请求 expect，并在原文档离开后核对已发出的请求；不连接 debugger。

任务内获准的 fetch 与异步 XHR 写请求都经 `hook-send.ts` 发送，Mock 透传也复用该入口。发送前登记并核对许可，网络使用 manual；收到重定向以原请求 id 和 epoch 报告完成错误，后台核对原文档后交任务结果。无任务保留页面原来的跳转行为。

任务 XHR 用 fetch 发送后仍提供文本、JSON、ArrayBuffer、Blob、响应头和地址、2 → 3 → 4 状态与下载事件，保留 timeout、abort、withCredentials 和请求头。`open` 的显式用户名 / 密码、overrideMimeType、文档响应或 XML 文档正文无法可靠复现，批准后在进入 Mock 或网络前拒绝；本人手动请求不受该限制。用过 upload API 的实例照常代发，按顺序补发 upload 的 loadstart、progress、load、loadend（拿到响应头时算发完，总量按正文估算）。

**上传**（`shared/upload-summary.ts`）：正文是带文件的 FormData、Blob、二进制时，交给判定的只有摘要：字段照写，文件写成“[文件 名字 · 字节 · 类型]”，一律标 `bodyTruncated`（字段规则读不到文件内容，只给单次批准）。带文件的原生表单同样等审批，批准后原样原生提交；提交到别的窗口的表单仍停下。文件本身由执行器的上传步骤放进页面：omem 派任务时把 `files[].ref`（本轮运行看得到的文件，口径同 `lark_send_file`）换成一次性地址 `/api/browser/bridge/files/<token>`（绑定浏览器、10 分钟、取一次作废，单个和一次合计都最多 20 MB），扩展 `background/upload-source.ts` 带通道令牌去取。

MAIN 经 `omem:gate-complete` 报告原请求的完成结果，隔离桥转为 `omem-bridge:request-complete`。后台核对请求 id、epoch、sender.documentId 和 frameId 后结束等待；判定回复不清除这份请求记录。

原文档离开时，页面的 `pagehide` 撤销尚未发送的许可。已发送的 keepalive 请求可继续由浏览器完成。旧页报错时，已关联网络或同址归属不明的请求都保留到核对结束；归属不明逐笔返回 gate / unverified，页面错误作为补充。

原生入口前通过 `omem:gate-sending` → `omem-bridge:request-sending` 登记原请求，收到后台确认后重查许可再调用网络。仅登记发送入口的请求参与归属，仍在 Mock 中的批准不参与。后台用原 documentId、frameId、方法、URL 唯一关联 `onSendHeaders` 的 requestId，再按该编号核对响应头。

| 原文档离开后的结果 | 任务处理 |
| --- | --- |
| 唯一关联，收到成功响应头 | 交回网络状态，继续下一步 |
| 响应头为重定向或 HTTP 错误 | 交回原请求的失败，停下 |
| 唯一关联但网络错误或 2.5 秒内未收到响应头 | 报告“已发出、结果未知”，停下 |
| 已登记发送入口，但同址并发无法唯一对应或没有发送回执 | 报告“发送状态未核对”，停下 |
| 尚在 Mock 中，未登记发送入口 | 文档离开撤销许可，报告“请求未发出”，停下 |

这 2.5 秒仍受原任务期限限制。成功与失败回包都可附 `result.requests`，每条为 `{id,method,url,source:"webRequest"|"gate",outcome:"response"|"unknown"|"not_sent"|"unverified",status?}`，URL 遮盖后返回。`response` 只核对响应头，不代表旧文档收到正文或完成了 Mock 后处理。

pending 挂到宿主任务 expiresAt（默认 120 秒，宿主可设至 600 秒）。每 400 毫秒读取待审批；该项消失后携原 askId 和原请求复判，只有 allow 才发。侧边栏回答走现有 asks/answer，不另建审批。

### 两种页面钩子入口

`page-hook.ts` 是已授权站点的 MAIN 入口，与 `page-bridge.ts` 成对注入。`page-hook-observer.ts` 供 DevTools 在没有站点授权时经 inspectedWindow.eval 补注入。两者共用 `hook-install.ts` 的请求包装、Mock 与采集，不复制实现。

| 入口 | 写请求握手 | 作用 |
| --- | --- | --- |
| 已授权站点的任务入口 | 后台按本地租约和真实 documentId 握手，无租约不等 omem；首次失败后下一笔写请求重查；七秒无响应提示重新加载扩展并刷新 | 初始化 POST 也先判定；当前文档明确确认无任务后走原流程，BFCache 恢复重新握手 |
| DevTools 调用栈观察入口 | 无隔离桥，不建立握手等待 | 手动 fetch、异步和同步 XHR POST 正常送达，零 judge |
| 观察入口后续接入任务 | 先升级为握手模式，再同步真实文档 | 已有请求包装复用；面板重复注入只补 ready，不能解除握手 |

`PageHookApi.requireBridge()` 只能收紧模式，不接受任务身份或站点范围。角色、名单、期限和批准仍由隔离桥向后台查询。收到真实文档状态同样会收紧模式。

### 操作窗口与恢复

- **窗口**：任务开始准备页面时起，到最后一步完成后 2,500 毫秒。窗口内已登记的请求在判定后继续跟踪到 Mock 和发送完成，受整个任务期限约束。失败、取消、本人停下立即撤掉未发送的请求。窗口结束后不再拦本人手动请求。
- **本地网络闸**：任务标签页临时 DNR session 规则只挡名单外主机的 `main_frame` 跳转（转成站点提问）和写方法（钩子挡不住的通道的兜底）；名单外的 GET / HEAD 子资源照常加载。被挡的名单外写记进任务结果的 `blocked`，不停任务；名单内的写被挡只可能是启动保护，照旧停下。页面钩子只把写方法送去判定，名单外的写由判定拒掉（回复带 `quiet`，钩子不再报回失败），也记进 `blocked`；beacon 同样不发、记一笔、不停任务。导航初期先挡写方法，后台以 sender.documentId 绑定具体文档的握手后解除启动保护。MAIN 写请求等待该状态最多 7 秒；默认 inactive 不解除等待。进入 Mock 和原生发送前检查同一文档及任务，范围变化失败；被挡的请求会使任务停止并报告。没有任务的标签页不装这些规则。握手的状态查询、文档编号、启动确认和超时失败进入现有页面报错缓冲，`omem-diag:summary` 和 `omem-diag:snapshot` 可读取。
- **接管**：登录或验证码期间移除该任务的钩子范围和临时网络规则，本人可以登录。继续时重新准备。暂停仍保留范围并挂住新请求；停下拒绝未发请求。
- **重启**：session 的 lease 在 worker 恢复时撤销，遗留 DNR 规则清除；运行中的任务回报中断，避免再次点击或提交。
- **CDP**：开着时任务照常执行，写请求有两道闸，都在 Mock 之前：
  - **页面钩子**：和不开 CDP 一样判定 fetch、XHR、表单；hook-state 多带 `cdp: true`。
  - **网络层**：请求闸给任务标签页连调试器、`Fetch.enable` 请求阶段（`background.ts` 的 `taskTabs`，`bridge-gate.ts` 的 `networkAllows`，在 `handleFetchPaused` 里先于 Mock 调用）。钩子批准过的同一笔（方法 + 去掉 # 的地址，30 秒内）放过一次；钩子挂不住的写（beacon、同步 XHR、Worker 里的请求）在这里判定，名单外的拦下记进 `blocked`，被拒用 `Fetch.failRequest` 拦下并让任务停下。
  - 钩子见到 `cdp: true` 时不再拒 beacon 和同步 XHR，交给原生发送由网络层判定。提交到别的窗口的表单照旧停下（新窗口不在任务里）。
  - 任务中途开关 CDP 停下进行中的任务（“CDP 开关变了”），按新方式重派；调试连接被断开（本人在提示条上取消）时任务停下。不自动开启 CDP；任务结束后按 Mock、模拟器的需要恢复 Fetch 的拦截或断开调试器。

### 已知边界

- **内容脚本能力**：CDP 关闭时同步 XHR 停止并报告，beacon 不发出、记进 `blocked`、任务继续；CDP 开启时这两种请求交给网络层判定。提交到别的窗口的表单仍停止并报告。含文件的表单和 XHR upload 已走上传摘要与请求判定。合成点击、输入、键盘及拖拽事件的 isTrusted 为 false，要求可信事件的站点需要用户处理。
- **框架与 Shadow DOM**：名单外 iframe 不注入，定位受阻时报告主机；拖拽起终点跨框架时明确拒绝。Chrome 无法提供 closed shadow root 访问能力时，只支持 open root。
- **上传接入**：UploadFileSource 未提供时报告“上传还没接通”。真实 ref 解析、文件获取和 FormData / XHR upload 的网络发送已由主干提供；执行器启动处的文件来源依赖、fileChooser 任务卡呈现及完整链路验收仍待接通。页面文件验收只核对实际交付到 DOM 的内容。
- **页面可信度**：页面可见的钩子不是隔离恶意页面的安全沙箱。网页可自带 Worker、保存原生请求入口或伪造 MAIN 事件。扩展只把这些事件当有界材料；名单外网络由独立 DNR 闸住。本版针对正常页面的 fetch / XHR / 表单路径，不承诺拦截页面内任意脚本的所有网络通道。
- **界面接线**：见上面「界面接线」。「操作」页和回放均已接入；回放的技能名与完整步号读 kind、skill、startStep、totalSteps。
- **http 站点（待修）**：`inject/hook-gate.ts` 和 `gate-bridge.ts` 给写请求编号用 `crypto.randomUUID()`，它只在安全上下文里有。名单里的站点是 http 而且不是本机（例如内网的 `http://admin.example.test`）时，任务里的写请求在判定前就报 “crypto.randomUUID is not a function”、不发出，页面自己的 fetch 收到这个错误；点击那一步照样算成功，任务交回成功，助手不知道请求没发。界面那一批截图时发现，截图改用 https 的假站点；`hook-mock-engine.ts` 已有退路写法可照抄。
- **权限变化**：新增 idle，用于一分钟内的活动状态；alarms 已有。升级扩展时 Chrome 可能提示新增权限。
