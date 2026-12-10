---
title: 2026-12-09 前半的变化
summary: 从最近变化页移出的记录，正文保持原样。
kind: reference
updated: 2026-12-10
---

## 2026-12-09：跨标签页任务结束时恢复各页的文件选择框

`chrome/src/background/actuator-service.ts` 在实际页面步骤调用前，把标签页记进任务的 `watchedTabs`。任务正常结束、失败或取消时，finally 逐个发送 clear，恢复之前切走页面上的 click / showPicker。重复进入同页只登记一次；已关闭或离开站点名单的页面沿用原注入边界跳过，单页清理失败不影响其余页。

service / replay 定向测试覆盖切页、注入失败、取消、清理失败与名单边界。`chrome/e2e/actuator-upload.e2e.test.ts` 经假服务派任务给真实扩展，在实际 Chromium 页面核对包装恢复和用户点击后的原生文件选择框。检查命令与回执见 `chrome/docs/changes/bridge/validation.md` 的 T17 章节。

## 2026-12-09：沙箱 iframe 不再阻止普通步骤和选择框续传

sandbox 禁用页面脚本时，MAIN world 的 null 回包视为没有选择框，隔离执行器仍能填写和按 locator 上传。无定位上传扫描跳过失败帧，其他文档捕获的选择框继续可用；真正需要 MAIN world 交文件时说明脚本被禁用。

从 `chrome/src/background/actuator-chooser.ts` 及 actuator-page.ts 的上传扫描读起。真实 sandbox 框架回归在 `chrome/e2e/actuator-upload-command.ts`，文件来源与请求闸使用测试替身。

## 2026-12-09：坐标能进入 srcdoc 和无 src 的 iframe

空白及 srcdoc 文档按浏览器枚举的父框架链继承站点名单，页面执行仍核对自身实际地址。坐标回包的地址为空或不可解析时，只进入当前父框架下唯一的空白 / srcdoc 文档；多个候选时说明改用元素定位。

从 `chrome/src/background/actuator-page.ts` 的 frameScope / resolvePoint 和 `chrome/src/inject/dom-actuator.ts` 的地址检查读起。名单外父框架的空白后代不注入。

## 2026-12-09：iframe 重定向后仍能按坐标操作

坐标命中同源 iframe 时，页面侧读取实际文档地址；跨域读取被拒时回退 src。后台按父框架和地址核对文档，零匹配说明文档已变化，多个匹配说明歧义。

从 `chrome/src/inject/actuator-actions.ts` 的 pointTarget 和 `chrome/src/background/actuator-page.ts` 的 resolvePoint 读起。验收包含同源内部路由变化后点击框架按钮。

## 2026-12-09：坏 iframe 不再阻止整页浏览器操作

框架加载失败、被拒绝嵌入或注入前被移除时，执行器跳过该子框架，其他框架继续定位、读取和截图。回包 message 保留遮盖后的框架地址与失败原因；主框架注入失败仍中止整页。

从 `chrome/src/background/actuator-page.ts` 的 frameDocuments 读起；单测在 actuator-page.test.ts，真实扩展回归在 `chrome/e2e/actuator-reach-command.ts` 的拒绝嵌入页面。

## 2026-12-09：合并执行器那一批（找元素会等、Shadow DOM 和 iframe、新动作、上传的页面一侧），接上文件来源和 CDP 可信输入

- **执行器**（ljy1 交办 `feat/bridge-act-reach`，合并提交在 main）：定位缺失或禁用时在单步时限内重找；定位、读取、登录检测进 open / closed shadow root，`>>>` 写法；名单内框架都注入（`webNavigation.getAllFrames`，新权限 `webNavigation`），候选带 `frame`；新动作 hover、double_click、right_click、scroll、`point` 坐标、drag（pointer / html5）、upload（输入框、拖放区、任务内文件选择框 `inject/file-chooser.ts`）；截图带 `viewport`。从 `chrome/src/background/actuator-page.ts`、`inject/dom-actuator.ts`、`inject/actuator-actions.ts` 读起，验收在 `chrome/docs/changes/bridge/validation.md`。
- **合并时我做的**：`background.ts` 把 `upload-source.ts` 作为 `UploadFileSource` 传入；上传合计上限统一为 20 MB（`src/remote/browser-files.ts`，和执行器交进页面的上限一致）；`browser_replay` 的上传步骤同样换成一次性地址；可信输入接线（step 命令带 `aim`、`TrustedDispatch`、`performAim`、`Page.setInterceptFileChooserDialog` 和 `Page.fileChooserOpened`）；被挡的跳转在新的框架枚举下报“主框架注入失败（框架加载失败）”时同样重试转成站点提问。
- **测试**：e2e `bridge.e2e.test.ts` 加了上传全链路（票据 → 带令牌取 → 放进文件输入框，第二次取失败）和 CDP 下点击、填写 isTrusted 为真；执行器那一批自己的 `actuator-reach`、`actuator-upload` e2e 照过。

## 2026-12-09：CDP 开着时助手也能操作浏览器，写请求多一道网络层的闸

- **起因**：本人问“为什么 CDP 开启时不允许操作”。原来是保守做法：写请求判定只在页面钩子上验过，CDP 开着就整个拒绝任务。
- **现在**：任务照常执行；页面钩子照旧判定（hook-state 带 `cdp: true`）；任务标签页由 `chrome/src/background.ts` 的 `taskTabs` 连调试器、`Fetch.enable` 请求阶段，`handleFetchPaused` 在 Mock 之前调 `bridge-gate.ts` 的 `networkAllows`：钩子批准过的同一笔放一次，钩子挂不住的写（beacon、同步 XHR、Worker）在这里判定，名单外的拦下记进 `blocked`，被拒的 `Fetch.failRequest`。钩子在 `cdp` 时不再拒 beacon 和同步 XHR。
- **停下的情况**：任务中途开关 CDP（“CDP 开关变了”，`bridge-client.ts`）；调试连接被断开（`networkLost`）。任务结束按 Mock、模拟器的需要恢复 Fetch 或断开（`configureMockDebugger`、`maybeDetachDebugger` 认 `taskTabs`）。
- **没做**：用 CDP 发可信的鼠标、键盘输入（等执行器的新动作合并后接）。
- **测试**：`bridge-gate.test.ts`（网络层的四种情况）、`bridge-client.test.ts` / `bridge-service.test.ts` 改成新语义；e2e `bridge.e2e.test.ts`（CDP 下点击写请求只判定一次、beacon 在网络层判定后发出；换令牌同时开 CDP 后任务照常执行），Mock、模拟器、bridge 其余 e2e 照过。

## 2026-12-09：助手操作浏览器时页面发起的上传不再被拒；上传文件从 omem 到扩展的通道

- **起因**：本人问“触发了上传文件会怎样”。原来任务里带文件的表单、用过 XHR upload 的请求在发送前就被拒（“需要 CDP 增强”），fetch 的 FormData 虽然能发但判定看不到传了什么。
- **页面钩子**（`chrome/src/shared/upload-summary.ts`、`inject/hook-gate.ts` 的 `gateBody`、`inject/gate-form.ts`、`inject/gate-bridge.ts`、`inject/hook-xhr.ts`）：带文件的 FormData、Blob、二进制交给判定时只给摘要（字段照写，文件写名字、字节、类型），标 `bodyTruncated`；带文件的原生表单等审批后原生提交；XHR upload 照常代发并补发 upload 进度事件。
- **文件通道**（`src/remote/browser-files.ts`、`browser-bridge-http.ts` 的 `GET /api/browser/bridge/files/:token`、`browser-tools.ts`、扩展 `background/upload-source.ts`）：`browser_act` 里上传步骤的 `files[].ref` 按 `runSendFile` 解析（本轮运行看得到的文件），换成绑定浏览器、10 分钟、取一次作废的地址；单个和一次合计都最多 20 MB。扩展启动处把 `upload-source.ts` 作为执行器的 `UploadFileSource` 传入（合并执行器那一批时接上）。
- **测试**：`test/browser-files.test.ts`、扩展 `upload-summary.test.ts`、`upload-source.test.ts`、e2e `bridge-xhr.e2e.test.ts` 的 upload（三种发法都到服务端、判定只见摘要）。

## 2026-12-09：助手操作浏览器时，名单外的站点先问本人，第三方请求不再停任务

- **起因**：本人反馈点一下按钮、页面去别的域名加载个脚本，任务就停了；名单外的站点直接失败，不给加名单的机会。查下来是三处：DNR 对名单外主机的所有资源类型都 BLOCK，`onErrorOccurred` 见到被挡就设 `lease.error`；页面钩子把名单外的读请求也送去判定，判定一拒就停；beacon 被当成“需要 CDP”停任务。
- **网络闸**（`chrome/src/background/bridge-network-guard.ts`）：只挡名单外的 `main_frame` 和写方法；名单外的 GET / HEAD 子资源放行。启动保护不变。
- **请求闸**（`bridge-gate.ts`、`inject/hook-gate.ts`、`inject/gate-bridge.ts`）：钩子只把写方法送判定；名单外的写由判定拒掉（`OffListWrite`，回复带 `quiet`，钩子不报回失败），和 beacon、被 DNR 挡下的名单外写一起记进结果的 `blocked`（`gate.blocked(taskId)`，最多 50 条，地址遮盖），不停任务；名单内被挡（启动保护）照旧停。
- **名单外站点**（`actuator-service.ts` 的 `allow` / `waitSite`、`task-sites.ts`、`bridge-client.ts` 的 `answerSite` 和 `grewOnly`、`bridge-service.ts` 的 `omem-bridge:site`）：任务进 `phase: "site"` 等本人回答；once 记任务级临时名单，always 写进 `omem.assistant.sites`，deny 以 `reason: "site"` 失败；名单只增不减时重新登记但不停任务；放行后 `sitesChanged` 重装 DNR、重开被挡的跳转；等待时间加回单步时限。
- **界面**：侧边栏「操作」页的暖色卡（`ActPanel.vue` 的 `act-site`）、横幅和导航计数（`shared/bridge-view.ts`）、页面顶部胶囊的 site 状态和「去侧边栏」（`inject/agent-capsule-view.ts`）。
- **说明**：`skills/omem/references/browser.md` 写了 `site` 和 `blocked`；文档站 `site/features/chrome.md` 第 7 节补充说明。

## 2026-12-09：登记浏览器 iframe 权限与执行器验证结果

扩展新增的 webNavigation 权限只用于 getAllFrames 枚举框架，再按站点名单过滤，不监听导航事件。用途已写进设计文档的 iframe 段，验证文档以实际登记替换权限待办。

扩展类型、109 文件 859 项单测及构建通过，根类型与 9 文件 204 项定向回归通过。浏览器首轮五文件 20 项通过、1 项失败：HTTP 用例的主、子文档共用 #allow 导致歧义。主触发按钮改用独立 id 后，该文件 4 项复验通过；其余四文件的 17 项通过回执沿用首轮。

从 `chrome/docs/changes/bridge/design.md` 的「步骤执行与读取」和 `validation.md` 的新执行器回执读起。上传用例使用假 UploadFileSource 与真实页面 FileReader，覆盖文件到达页面；主干已提供真实文件来源与上传发送；执行器启动处的文件来源依赖、完整链路验收与 fileChooser 任务卡呈现仍待接通。HTTP 夹具从 `chrome/e2e/bridge-http-command.ts` 读起。

## 2026-12-09：浏览器工具说明补齐等待、文件选择框续传与框架候选

`skills/omem/references/browser.md` 的动作表后补齐三条使用约定：

- **等待定位**：missing / disabled 在默认 15 秒或 timeoutMs 指定时限内每约 200 毫秒重找，歧义立即交候选。
- **文件选择框**：fileChooser 返回后用无 locator / point 的 upload 向本任务最近的选择框交 files。
- **框架候选**：子框架候选的 frame 为遮盖后的地址，主框架省略。

从该说明页的动作表读起。行为实现分别在 `chrome/src/background/actuator-service.ts` 的 runSteps 和 `chrome/src/background/actuator-page.ts`，状态与验收对应条目已同步。

## 2026-12-09：浏览器步骤 JSON Schema 同步新动作和字段

发布的 `skills/omem/references/browser-steps.schema.json` 从现有 Zod 定义重新生成，补齐 hover、double_click、right_click、scroll、drag、upload，以及 point、to、mode、files。步骤字段与扩展协议一致；定位互斥、拖拽终点和上传文件的约束继续由现有校验入口检查。

从 `src/remote/browser-steps.ts` 读起。`test/browser-replay-steps.test.ts` 保留生成结果的一致性检查；新动作与非法参数用例在 `test/browser-act-steps.test.ts`，工具入口用例在 `test/browser-bridge-tools.test.ts`。

## 2026-12-09：浏览器执行器等待元素、进入 Shadow DOM 与 iframe，增加指针动作和页面收文件

新执行器让晚渲染或暂时 disabled 的控件在单步时限内等待，支持名单内的 Shadow DOM 与同源、跨域 iframe，并增加悬停、滚动、双击、右键、坐标、同框架拖拽和页面接收文件。行为约定、验收清单与定向检查回执已同步，实测文件和接入边界见扩展 `validation.md`。

- **定位与读取**：missing / disabled 每 150–250 毫秒经原 invoke 入口重找，歧义立即交候选。Shadow CSS 路径用 `>>>`，closed root 依赖 Chrome 的访问能力；定位、登录检测、extract、正文和截图遮盖一起遍历。名单内子框架汇总候选并核对目标 documentId，候选带遮盖后的 frame；子正文加 `[iframe 〈origin〉]`，按整体分页。
- **指针与坐标**：click 派完整指针、鼠标与点击事件并保留默认行为；hover、double_click、right_click、scroll 使用同一执行入口。point 与 locator 二选一，按视口 CSS 像素命中，进入 iframe 时换算坐标；截图附 viewport。drag 支持 auto / pointer / html5 和 to，跨框架终点明确拒绝，事件仍为合成事件。
- **页面收文件**：upload 用 `UploadFileSource=(task:BrowserTask,step:ActuatorStep)=>Promise<{name:string;type:string;bytes:ArrayBuffer}[]>` 取得文件，未接入时报“上传还没接通”。文件可交给 input 或拖放区；fileChooser 提示后续 upload，可续传到未挂进 DOM 的 input。验收以假来源和真实页面 FileReader 核对文件名、大小及字节；主干已提供真实文件来源与 FormData / XHR upload 的请求发送，执行器启动处的文件来源依赖与完整链路验收仍待接通。
- **边界与验收**：名单外框架不注入，受阻定位报告主机；CDP 开启时任务照常执行，写请求多一道网络层的闸，见上面的 CDP 条目。设计从 `chrome/docs/changes/bridge/design.md` 的「步骤执行与读取」读起；检查和用例见同目录 `validation.md`、`docs/v2/acceptance.md`，状态见 `docs/v2/status.md` 的新执行器条目。

## 2026-12-09：扩展的「盯住」改叫「观察」

- **起因**：本人觉得“盯住”这个说法别扭。
- **改了什么**：扩展里这个功能的叫法全部换成「观察」：侧边栏的页名、「选择」工具条上的「观察这里」、就地表单、页面上的标记、popup、管理页、后台报错；omem 这边新建的规则名和说明（`src/browser/watches.ts`，`观察：〈标签〉`）、规则字段说明、文档站、设计和验收文档。代码标识符、消息前缀 `omem-watch:`、storage 键不变。
- **没改的**：已经建好的规则名还是“盯住：…”（存在库里，不迁移）；历史变更记录不改；飞书持续跟进里的“盯群”“盯着”和 Pair 的 `/pair 盯着` 是别的功能，不动。

## 2026-12-09：值班持续跟进影子档也告诉本人要定的事；有人找你等它、让它；审批卡兼借账号卡；会后只交列出的事项

- **起因**：一个值班工单群里有人 @ 本人，“值班工单”持续跟进认领了这条消息、首轮快速通道判成“要本人定”，但它在影子档，`deliverFirst` 影子档对所有结论都不发；“有人找你”不看持续跟进（`ruleClaim` 排除 situation），于是由它补发了一张私聊卡。
- **影子档**（`src/rules/first-look.ts`）：结论是 `owner` 的照常走 `resolveDest`（只给本人：群里只有本人看得到的卡片或私聊），不记影子；`answered` / `escalate` 仍只记影子、不发。
- **有人找你**（`src/mentions/mentions.ts`）：`toldOwner` 看处理记录，关注或持续跟进的“帮你回复”已经 `replied` / `drafted` 的消息不再分诊（规则只是认领的 `taken` 不算，规则失败后交回照常处理）；`followLooking` 发现持续跟进认领了这条、首轮还在跑时，等待类型 `follow`，最多 5 分钟。
- **审批卡兼借账号卡**（`command-gate.ts`、`credential-execution.ts ownerLendLine`、`credential-outcome.ts noteOwnerLent / takeOwnerLent`）：成员的写命令自己的登录被拒过、又要本人审批时，这张审批卡开头写“批准就用你的…执行这一次”，选项只有“只这一次”；本人批了，按运行和参数摘要记在内存里（30 分钟、一次），`ownerWriteExecution` 不再发借账号卡。第一次执行前不知道会被拒，那一张审批卡照旧。
- **会后整理**（`meeting-outcomes.ts`）：`meeting_outcomes` 只收任务里列出的事项（已确认关联的，或候选里的），别的直接报错、不问本人。
- **测试**：`situation-marks`、`lark-mentions`（已告诉本人的让开、持续跟进在看时等）、`credential-execution`（审批卡写明借出、批了不再另问）、`meeting-outcomes`（没列出的不交）。

## 2026-12-09：长任务跟进不再被后端会话清理叫醒空转

- **现象**：研究的编码早已停下（一个等本人发版，一个用完预算），跟进仍每 40–80 分钟醒一轮，每轮两三分钟、什么也不做，两天里两个跟进共醒了一百多轮。
- **原因**：定时检查（`checkSupervisorTimer`）在工作停下时，用 `supervisorFacts` 的 `lastProgress` 判断有没有新进展，它取的是每个运行最后一条运行事件的时间。后端会话清理（`session-cleanup.ts`、`acp.ts`）会在早已结束的运行上补写“已清理后端会话…”“后端子会话清理失败，稍后重试…”，清理一直失败时每次重试都写，于是每次检查都像有新进展。
- **改法**：结束了的运行只算到它结束的时间（`runs.finished_at`），还在跑或排队的仍看最后一条事件。
- **测试**：`supervisor.test.ts`“工作早已结束时，后端会话清理写到旧运行上的状态行不算进展”。

## 2026-12-09：几张不好用的卡片：本人要做的一步不再单发、编码停下能重试、有人找你发回原群、借账号只一张卡

- **事项跟进里“等本人做”的一步**（`src/flows/takeover.ts` `ownerStep`）：原意是不单独发卡、只进待处理和早上的“今天”，但建 ask 时用的 `afterReply`，跟进那一轮结束后 `settleAsks` 的兜底计时器照样把它推成一张卡（只有动作、做到什么算完和裸 `src:` 引用，按钮“已处理 / 不用处理”）。改成 `context.noCard`：`createAsk` 不显示，`showSuggestions` 跳过，`today.ts` 的 `ownStepsPart` 认它。正文加“起因”（那条变化的 summary）和“出处：[原文1](src:…)”。`roles/item-follow.md`：等本人在已经发出的审批卡上点一下的、材料里本人已经批过的，不交 `owner` 步骤。
- **编码出错停下**（`src/agents/code-stops.ts`，`cause = other`）：通知挂一个 `notificationOnly` 的 ask（`code-stop-retry`），按钮“重试 / 先不管”，链接“看运行记录”。点重试走 `retryRun`（和运行页同一个），只有交办的人或本人能点，这一轮还没完全停下时提示稍等；结果写回卡片。
- **有人找你**：本人用消息快捷操作把那几条消息交给助手时（`lark-message-action.ts` `handOver`），记 `markAddressed` 和一条 `direct / taken` 的处理记录，之后的分诊把它当已接手。新设置 `mentions.to`（默认 `ephemeral`）：群里的提醒用只有本人看得到的卡片发回那个群（`lark-bot.ts` `mentionInGroup`，带按钮的用 `postEphemeralAsk`）；本人或主机器人不在群里、飞书拒绝时改发私聊；附了回复草稿的提醒仍走私聊。设置在 设置 → 代你回复 → 有人找你。
- **会议机器人没能入会**：入会规则多一个 `notifyJoinFail`（不写时为开），规则页“机器人没能入会时通知我”；关掉后失败和之后的“已入会”都不发通知。
- **成员借本人账号执行写操作**：`askedBy` 的提问先交给渠道发卡，发出了就不再另发一条“X 的助手请你回答”（原来同一个提问在飞书里是两条消息）；借账号卡有自己的标题“用你的…替…执行一条写操作？”，去掉“回答会交给 ta”那行。
- **会后“记到这件事”**：卡片写明两个按钮各做什么（挂纪要、记决定和待办进时间线、以后不再问；不建子事项、不派活），第一个按钮改叫“有关，记进去”。
- **测试**：`item-takeover`、`code-stops`、`notification-card`（群里只本人可见、被拒改私聊、设成私聊）、`lark-message-action`、`meeting-outcomes`。

## 2026-12-09：成员个人空间里的后台任务先用那个成员自己的 AI 账号

- **起因**：沉淀、写作、复核这类任务记在发起它的空间里，常在成员的个人空间；运行都是本人的，全用本人的账号和豆包授权。
- **现在**：`src/agents/space-payer.ts`。本人的、`isInteractiveKind` 以外的运行，空间是某个在用成员的个人空间，且 `readableSpaces`（和 `prepareRun` 同一算法）全在他能看的空间里：候选先换成他自己的登录（`memberAccountPlan(..., "own")`）和他的豆包授权，再接本人的。本人的只在两种情况下留下：这次运行指定了 AI（`execution`、调用方给的后端或模型、角色的 `roles` / `roleModels` / `roleGroups`），或本人这个后端各额度窗口里最高的用到 `agents.members.spaceWork.ownerBelow`（默认 70）以下；读不到额度的去掉；没有按人登录的后端（API key、豆包 OpenAPI）留下。一个都不剩时运行失败并写明原因。豆包按 profile 上选中的人取令牌（`dispatch.ts`），`runAccount` 给豆包也记下是谁的。设置 → 成员 → 成员空间里的后台任务（`agents.members.spaceWork.own` / `ownerBelow`）。成员 AI 顺序的专用接口 `PUT /api/agent-accounts/members` 没带 `spaceWork` 时保留原值。
- **没做的**：运行身份、工具范围和权限不变（仍是本人的）；成员自己的运行、例行推进照旧走 `member-run-ai.ts`。
- **测试**：`test/space-payer.test.ts`（登录和额度是模拟的）。

## 2026-12-09：豆包 OpenAPI 重启后接回的一轮不再干等到总时限

- **起因**：重启后按保存的回复 ID 轮询，回复一直不变成完成（12-08 有三个写作在核对的 AI 交了结论后卡住），轮询不看会话状态，只能等满每轮 2 小时。
- **现在**：轮询时把回复内容和这次运行的事件（云端调 omem 工具会记事件）当进展。`idleTimeoutMs`（至少 2 分钟）没进展就查会话：已停则按已有内容结束；没内容时报错，按空闲失败处理，可换后端。还在跑且两倍时长没进展时，打断它并按已有内容结束；交结论的工具调用已经记下的，核对照常往下走。读取失败的状态事件带上原因。
- **测试**：`test/doubao.test.ts` 的两条“resumed reply …”。

## 2026-12-09：豆包等后端的模型 ID 显示成名字，旧记录补上名字

- **起因**：豆包 OpenAPI 只认数字模型 ID，运行记录、“使用 AI：”“已连接”里只有 `9249040386` 这样的数字；探测结果里本来有名字。
- **现在**：探测到的 ID→名字记在 `ai-keys.ts`（`rememberModelNames`），`modelDisplayName` 先查 key 的列表、再查这里；启动时读全部探测缓存。新运行在 `runs.ai` 里多记 `modelName`；旧运行在启动一分钟后、以及探测到新名字时补写（`nameRunModels`，按 ID 不分后端，只改 `ai`，时间字段不动，`pull-data` 按时间取，配对设备的备份不会重拉这些行）。补过的 ID 和名字记在 kv `run-model-names`。豆包档案没指定模型时仍显示“默认模型”。
- **测试**：`test/run-model-names.test.ts`。

## 2026-12-09：Wiki 页面右栏不再裁掉长文字

- **起因**：右栏是没定列宽的 grid，一条很长的材料地址（不换行）把列撑到 500 多像素，右栏只有 240 像素又 `overflow-x: hidden`，于是目录标题、未决问题和地址本身超出的部分都看不到。
- **现在**：`Wiki.vue` 的 `.rail` 定 `grid-template-columns: minmax(0, 1fr)`，地址显示省略号（悬停看全文），目录和未决问题换行。

## 2026-12-09：后端配置改过之后，旧会话照样清理

- **起因**：会话清理按创建时配置的指纹找后端，指纹包括启动参数和全部环境变量。本人给 traex 档案加了一个 `-c` 参数之后，之前留下的几百个待清理会话都对不上，每个重试 12 次后放弃；成员用本人 API key 跑 Codex 时会话放在他自己的目录（`CODEX_HOME` 指向 `agents/keyed-users/<成员>/…`），每个成员一个指纹，清理时按本人的配置找不到，这些会话也从来清不掉。运行里因此一直出现“后端会话清理失败：创建时使用的后端配置已变更或移除”。
- **现在**：清理时先按会话主人套上成员自己的目录（`withKeyedUser`）；指纹还对不上时，用同一个后端（同 ID、同连接方式）现在的配置清理，只要启动的还是同一个程序；清理记录新加 `command` 列记下这个程序，换了程序仍按原来的规矩不动（`session-cleanup.ts` 的 `recordedProfile`）。会话 ID 不重复，存放位置真变了也只会得到“没有这个会话”。迁移把因为这个原因放弃的记录放回队列。
- **测试**：`test/session-cleanup.test.ts` 的“still cleans a session after the same program's other settings changed”。

## 2026-12-09：API key 限额排队：大请求不再一次就放弃，后台多等、给回答让路

- **起因**：常驻服务器上方舟两个接入点配了 TPM 100K，Codex 每一步都带着整段上下文（80–106K）。估算超过 100K 的请求，omem 不排队直接发，上游拒一次就判定“等多久都发不出去”，12-08 有 15 个运行这样失败；但同一接入点几秒前刚放过 103K、104K、106K 三个请求，方舟的限流不是单个请求超过就拒。
- **现在**：超过 TPM 的请求按整分钟算，等窗口空了再发，被拒和别的请求一样等一分钟重试（`ai-rate-limit.ts`、`ai-request.ts`）。后台请求（没人在等回答）排队加重试最多 `limits.backgroundWaitMinutes` 分钟，默认 30，API key 页可改，每分钟往运行里写一条“还在排队或重试”；对话仍是 90 秒。后台请求被上游拒绝只暂停后台，有人在等的回答照样先试（`MinuteQueue.defer` 按优先级）。
- **没改的**：omem 的窗口仍按返回的 `total_tokens` 计数，缓存命中的输入也算进去；方舟的 TPM 是否计缓存没有查到说明，没动。Codex 的上下文窗口也没按 TPM 压小。
- **测试**：`test/ai-rate-limit.test.ts`、`test/ai-relay.test.ts`。

## 2026-12-09：借本人登录的成员运行里，Codex 系后端能在只读工作目录里建挂载点

- **起因**：成员的整理和提问借本人的 TraeX 登录时走本人的沙箱，HOME 有身份层；12-02 给只读工作目录挂的一次性可写层只在 HOME 没有身份层时才挂，可工作目录在身份层上仍是只读绑定。traex / codex 每条命令前要在工作目录建 `.git`、`.codex` 挂载点，于是连读文件都报 `bwrap: Can't mkdir …/library/personal-<成员>/.git: Read-only file system`（常驻服务器上 12-02 到 12-08 反复出现）。
- **现在**：只读工作目录有没有 HOME 身份层都挂这一层（`own-run.ts`、`sandbox.ts` 的 `workLayer`），写进去的东西不落盘。
- **测试**：`test/sandbox-home.test.ts` 的“HOME 有身份层时……”（只在 Linux 上跑）。
