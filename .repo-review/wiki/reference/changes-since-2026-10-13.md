---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-11-30
---

## 带行号的配置截图保留完整凭据遮盖（2026-11-30）

截图按原 DOM 节点合并正文与实际渲染两路识别出的遮盖范围。高亮 JSON 的可见 aria-hidden 行号混入截图文本时，正文视图仍提供跨行凭据父值的结构；凭据对象和数组的子值继续隐藏。属性隐藏但实际渲染的独立配置仍由截图视图遮盖，普通配置与金额保持可见，截图后恢复原节点。

从 `chrome/src/inject/actuator-view.ts` 读起。`chrome/e2e/bridge-config-command.ts` 与 `bridge-http.e2e.test.ts` 补带行号场景，核对实际 browser_read PNG 的敏感值区域、普通字段像素及整页恢复。验证记录见 `chrome/docs/changes/bridge/validation.md`。

源码 `aff98f1c` 的完整扩展 e2e 连续三遍通过，每遍 35 文件、104 项，零失败、零跳过。宿主相关回归 19 文件、268 项及扩展 627 项单测通过；命令、耗时和像素核对结果见上述验证记录。

## 截图按实际渲染遮盖属性隐藏的配置（2026-11-30）

正文继续过滤 hidden、aria-hidden 属性下的内容。截图单独按实际渲染建立遮盖视图，再复用完整 JSON 遮盖和节点映射。CSS 覆盖 hidden 或 aria-hidden 内容仍显示时，其中的凭据对象和数组也会在截图中隐藏。普通配置保持可见，截图后恢复原节点。

从 `chrome/src/inject/actuator-view.ts` 和 `dom-actuator.ts` 读起。`chrome/e2e/bridge-config-command.ts` 解码实际 browser_read 返回的 PNG，核对敏感值区域无文字像素、普通配置像素不变及截图后整页恢复。

源码 `2ae04341` 的完整扩展 e2e 连续三遍通过，每遍 35 文件、103 项，零失败、零跳过。命令和耗时在 `chrome/docs/changes/bridge/validation.md`；宿主相关回归 19 文件、268 项及扩展 627 项单测也通过。

## 遮盖路径先匹配完整结构，再归并旧别名（2026-11-30）

宿主先有界收集正文节点的完整路径与旧格式别名，再解析上报的遮盖标记。完整路径优先匹配，字面键的同名旧别名不会抢走嵌套 URL 的标记；只有完整路径未命中时才尝试旧别名。旧别名有歧义时，全部候选保留为未知；无法还原或超限时，整个正文按未知处理。

两种键顺序及在场、离场均要求单次批准，不提供记住选项。批准仅供原 requestId 使用一次，普通字段继续按规则匹配。

从 `src/remote/browser-bridge-redact.ts` 读起，路径比较仍复用 `src/agents/operation-policy.ts` 的现有分段。`test/browser-bridge-gate.test.ts` 覆盖实际审批与原请求授权，`test/browser-bridge-redact.test.ts` 覆盖完整路径优先、歧义候选及扫描上限。

## 配置读取与截图共用保留节点的遮盖视图（2026-11-30）

网页 JSON 只替换敏感值的原文范围，保留缩进与普通字段。正文、选择器和截图复用结构化遮盖和节点对应关系；命中凭据对象或数组内的子节点时，仍按敏感父值隐藏。普通文本跨节点的键值也遮盖，之后才分页和截断。

共享视图保留没有布局盒的 `display: contents` 容器，可见后代仍参与完整 JSON 遮盖，块内选择器沿用节点映射。正文过滤 `display: none`、隐藏可见性和隐藏属性的内容；截图按实际渲染过滤，属性隐藏但仍显示的配置也参与遮盖。

截图按实际遮盖范围隐藏原节点，普通缩进配置保持可见；截图后恢复原节点。读取过程不修改原页面。

从 `chrome/src/shared/page-redaction.ts`、`chrome/src/inject/actuator-view.ts` 和 `dom-actuator.ts` 读起。`chrome/e2e/bridge-config-command.ts` 核对隔离执行器输出、实际 browser_read 截图、普通配置像素和 extract 结果。

## 遮盖路径在生成时保留字面对象键边界（2026-11-30）

扩展与宿主对含点号、括号、空格或引号的对象键使用 JSON 引号下标。`$.items[0]["amount.secret"]` 与嵌套路径 `$.items[0].amount.secret` 分开匹配；`.0` 和 `[0]` 仍读取同一成员。宿主按正文实际结构转换旧扩展的未转义标记，无法还原时按字段未知审批。

从 `chrome/src/shared/bridge-redaction.ts`、`src/remote/browser-bridge-redact.ts` 和 `src/agents/operation-policy.ts` 读起。宿主回归验证两种数组写法的普通字段放行、零待批，并保留八组单次审批与原请求授权断言；隔离桥单测和通道 e2e 核对引号路径传递、判定正文遮盖与实际发送保留原正文。

## 遮盖路径保留对象键中的空格和后缀（2026-11-30）

操作规则路径先统一数组下标，再按完整路径分段。遮盖路径不丢弃对象键中的空格和后缀，`amount secret` 与同级普通字段 `amount` 分开匹配；普通字段放行规则仍可生效。被遮盖字段及其父子路径继续单次审批，`.0` 和 `[0]` 等价。

从 `src/agents/operation-policy.ts` 读起。`test/browser-bridge-gate.test.ts` 覆盖同一数组元素中普通字段和带空格敏感键并存，并保留八组在场、离场、字段及元素父路径的单次审批断言。

## 网页 JSON 配置先按结构遮盖再分页（2026-11-30）

网页读取对完整 JSON 正文和可见的独立配置块复用录制的结构化遮盖。敏感键对应对象或数组时隐藏整个值，普通字段保留。配置与标题并列或被高亮标签拆开时，先处理完整块，再合并正文、处理普通文本、分页及选择器截断；原页面保持原样。

从 `chrome/src/shared/bridge-results.ts` 和 `chrome/src/inject/actuator-dom.ts` 读起。`chrome/e2e/bridge-http-command.ts` 用非安全 HTTP 配置页核对隔离执行器输出、短页续读和选择器结果。

## 遮盖数组路径与规则字段读取统一分段（2026-11-30）

操作规则的 `.0` 与 `[0]` 都按成员键 `0` 读取和比较。被遮盖数组字段、其子路径和数组元素父路径在本人在场或离场时都转单次审批，不提供记住选项；批准只供原请求使用一次，同级普通字段继续按规则匹配。

从 `src/agents/operation-policy.ts` 读起。`test/browser-bridge-gate.test.ts` 覆盖两种写法、数组元素父路径、在场与离场，以及原请求批准的消费与隔离。

## 浏览器回归等待异步条件的实际真值（2026-11-30）

连接切换用例的异步运行态和结果等待提前结束，任务没有被取消而等到步骤超时。Playwright 的 waitForFunction 将 Promise 视为真值；等待 Chrome 消息、storage 或 fetch 的结果时，改用共享的 waitCondition，实际为 true 才继续。

最终源码 `9cffe940` 的完整扩展 e2e 连续三次通过，每遍 35 文件 101 项，零失败、零跳过。时长和完整命令见 `chrome/docs/changes/bridge/validation.md`。

从 `chrome/e2e/wait-condition.ts`、`bridge-browser-commands.ts` 读起。HTTP、真实宿主与 popup 响应检查沿用同一等待；`test/browser-e2e-wait.test.ts` 覆盖异步 false 不提前继续、持续 false 按期限失败。

## 生效连接变化才停止浏览器任务（2026-11-30）

通道比较当前连接的归属、实际地址、令牌、浏览器身份、站点集合和 CDP 能力。无关连接增改删、连接显示名与默认空间变化保留原任务和审批，名单换序及重复项也不触发重连。开启 CDP 时先返回 CDP 拒绝，再检查任务代次。

从 `chrome/src/background/bridge-client.ts`、`bridge-service.ts` 及 `bridge-service.test.ts` 读起。通道 e2e 经 `chrome/e2e/bridge-isolation.ts` 分别使用临时资料目录，先等待后台注册完成，结束后整体关闭；覆盖无关配置变化保持单次发送、有效连接切换停止和 CDP 同时切换的原因。

## 遮盖字段所在父对象也转单次审批（2026-11-30）

HTTP 字段规则读取包含遮盖字段的父对象时，按信息缺失转单次审批。遮盖字段的子路径同样处理；数组其他元素、同级普通字段和名字相似的字段继续正常匹配。

从 `src/agents/operation-policy.ts` 的字段规则判定读起。`test/operation-policy.test.ts` 覆盖父子路径、数组与同级字段，`test/browser-bridge-gate.test.ts` 检查在场也转单次审批。

## 浏览器回归的连接、注册和预期等待边界（2026-11-30）

本地 Mock 集测试隔离扩展里共享的连接：旧假连接没有 Mock 接口时，标签页先加载远端列表会得到 404。用例明确复现这个错误，建集、选集和清理期间切为本地，结束后恢复。观察入口测试先等内容脚本注册队列完成，再移除自动脚本；CDP 状态回复也等待这条队列，迟到的注册不会覆盖测试前提。

审批超时用例先等原任务的 pending，再让假服务将审批过期。回放动作完成后，预期探测跨过截止时间归为 expectation；动作执行超时仍为 timeout。

从 `chrome/e2e/mock-local-set.ts`、`pick-browser-commands.ts`、`bridge-observer-command.ts`、`bridge-browser-commands.ts` 和 `chrome/src/background/actuator-service.ts` 读起。`actuator-replay.test.ts` 用慢响应分别检查两个阶段的分类。

## 操作状态补齐来源、失败现场和审批依据（2026-11-30）

任务状态提供歧义候选、运行标题、发起人及会话来源，结束状态保留 30 秒。记录提供在场、规则、技能、批准和默认依据；待批请求带有界的遮盖后正文、原因和能否记住批准。

写请求地址与正文在离开扩展前遮盖。规则要读取的 JSON 路径被遮盖，或要匹配的父对象包含遮盖字段时，转为单次批准，其他字段沿用规则匹配。原请求 id 区分遮盖后相同的请求；响应和页面内容沿用通用遮盖边界。页面正文、提取值与错误文字复用录制的完整敏感键判定，pwd、ticket、credential 和回跳字段也遮盖。

从 `chrome/src/shared/bridge-messages.ts`、`bridge-protocol.ts`、`bridge-redaction.ts` 和 `src/remote/browser-bridge-gate.ts`、`src/agents/operation-policy.ts`、`command-gate.ts` 读起。发起信息从运行和会话主键查询，不扫描运行事件。

## 浏览器任务确认领取后才结束重发（2026-11-30）

宿主在 poll 响应后继续保留未确认任务，再次轮询按原 id 重发。扩展先存领取账本再确认；运行中不重复执行，已完成的任务重交原结果。焦点、在场和侧边栏变化使用独立上报，不打断携带任务的响应。

从 `src/remote/browser-bridge.ts` 的 acknowledge、`browser-bridge-http.ts` 的 ack / presence 和 `chrome/src/background/bridge-client.ts`、`bridge-service.ts` 读起。两端单测覆盖响应被对端中止、持久幂等与在场上报。

## HTTP 页写请求异常回传步骤失败（2026-11-30）

注入脚本共用可在非安全上下文使用的消息 id。请求在登记前读取正文或准备判定时出错，也将当前文档与任务范围内的失败材料交给后台。普通操作和回放都在请求核对完成后记录步骤成功；末步保留请求收尾窗口。所有完成握手的文档都能回传内部错误，解除启动保护只认主文档。

从 `chrome/src/inject/request-id.ts`、`hook-gate.ts`、`gate-bridge.ts` 和 `chrome/src/background/bridge-gate.ts`、`actuator-service.ts` 读起。`chrome/e2e/bridge-http.e2e.test.ts` 用非回环 HTTP 测试页覆盖规则拒绝及登记前内部错误；执行器单测覆盖写请求失败不记点击成功。

## 关注程度对着“这个空间收什么”定；存量整理不再一次只跑一批（2026-11-30）

- **原来**：当天早些时候给“忽略”加的一类写的是“和本人不相干的别人的私事”，例子和措辞都按工作场景写（“以后工作里不会去查它”）。omem 也用在学习和生活上，一个空间收什么各不相同。存量整理（`digest`、`triage`）在 `runs.ts` 里固定一个槽，十个空间的分级任务只能一批一批排着跑，模型的并发名额和角色的其他后端都用不上。
- **判断标准**：`roles/triager.md` 的四档改成对着“这个空间收什么、本人拿它做什么”定，同一份材料在不同空间可以不同档。依据的顺序：任务里的“本人要的”、“本人在这个空间定过的档”、环境里的空间说明（SPACE.md 的范围）和本人的偏好，都没有时看空间名字、类型和已有材料。流水账式的记录留不留看本人对这个空间怎么说，没说过不自己定成忽略。`roles/ingest.md`、`roles/distiller.md`、`set_source_attention` 的描述和 `skills/omem/references/sources.md` 同步成“这个空间不收的”。
- **本人定过的档当例子**：`ownerChoices`（`src/agents/digest.ts`）列出本人在这个空间亲手定的原件（每档最近 8 份）、本人定的目录档和本人否定过的 Agent 目录档（最近 12 个），写进分级任务的“本人在这个空间定过的档”。Agent 定的不算例子。
- **并发**：`bulkSlots(app)` = 后台并发数的三分之一、至少 1 个，替换原来的常量 `BULK_SLOTS = 1`。存量整理仍是单独一类，不占后台槽；每批用哪个账号由 `capacity.ts` 的模型槽决定（角色默认的满了用 `roleModels` 里配的其他后端）。各任务每批结束才排下一批，所以几个空间自然轮着跑。
- **测试**：`test/attention.test.ts`（`ownerChoices`、`broughtBy`）、`test/run-bulk-share.test.ts`（并发 6 时同时两批）、`test/prompt-budget.test.ts` 的 triager / ingest 基准按实测更新。

## 原件目录树收起零散文档和已忽略的；“忽略”包括和本人不相干的（2026-11-30）

- **原来**：采集不看内容，定级靠新材料整理（`ingest`）和手动发起的分级任务（`triager`），两处的“忽略”都只写了“没有信息量的”（空模板、刷屏通知）。别人的二手转让帖、接龙这类写得很完整但和本人不相干的文档一直留在“一般”。目录树里每个知识库是一个顶层目录，别人分享的单篇文档各占一个（常驻服务器的个人空间顶层 303 个节点，288 个是知识库，其中 181 个只有一篇）；忽略的原件仍留在原目录。
- **判断标准**：`roles/triager.md`、`roles/ingest.md`、`roles/distiller.md` 和 `set_source_attention` 的描述里，忽略分两类：没有信息量的；和本人不相干的别人的私事和个人记录。看讲的是谁的事、本人有没有份，不看写得认不认真；别的团队的业务资料是“仅检索”。本人自己写的、点名本人的不忽略。
- **旁证**：`broughtBy`（`src/agents/digest.ts`）按 `meta.parentUrl` 给出“跟着《…》里的链接带进来的”，写进分级、精读和新材料整理任务里每份材料的那一行。
- **目录树折叠**：`treeChildren` 的 `fold`（只有 `GET /api/sources/tree?fold=1` 用，Agent 的 `list_sources` 不变）。没有级别和关键词筛选时，忽略的原件不计入各节点，只剩忽略原件的节点不显示，返回里多 `ignored`；总数仍含忽略的。顶层的知识库节点若只显示一篇文档、往下是一条没有旁支的链，收进虚拟节点 `~loose`（“零散的知识库文档”，不是目录节点，不能设档），里面直接列那篇文档的节点（键不变，`from` 是知识库名）；这样的知识库少于 3 个时不收，知识库或途中节点设过档、指定过空间（`wiki_node_homes`）的保留原目录。
- **网页**：`SourceTree.vue` 请求都带 `fold=1`；根上有 `ignored` 时在最下面加“已忽略”，它下面是同一棵树按 `level=ignore` 读的结果，键加 `~ig~` 前缀（`locate` 负责还原）；“零散的知识库文档”“已忽略”“仓库”这三个收纳目录没有设档菜单。
- **测试**：`test/source-catalog.test.ts`（折叠前后顶层、`~loose` 的内容、忽略计数、设过档的知识库保留、关键词筛选时忽略的照常出现）。

## 同一个会话里每个人有自己的 Agent 会话（2026-11-30）

- **原来**：一个会话只有一个后端 Agent 会话（`conversations.agent_session` 等列），会话键里带发起人和账号，换人说话就对不上。群里 A、B、A 轮流问时每次换人都新开会话，只带摘要和最近 12 条消息，A 原来的会话被覆盖丢掉；成员每次换人还重新选 AI（`otherSender`），后端跟着来回换。
- **现在**：新表 `conversation_sessions`（迁移追加在 `src/core/db.ts` 末尾），会话 × 人一条：会话键、后端会话 id、工作目录、轮数、`state`（上次给的场景、焦点、这个人这一轮所在的空间、上一轮最后一条消息时间）、最近使用时间。人是本人、成员 id，或 `guest:<飞书 id>`（几个同事一起、认不出是谁时不留会话）。`threadTurn`（`src/agents/sessions.ts`）只找自己那条：键、工作目录相同、没满 `maxTurns`、空间没变才恢复；满轮数、换了 AI 或账号时新开并删掉自己的旧会话。会话的 `agent_*` 列是最近使用那条的副本（`/status`、拉取和旧代码照旧读）；只有这几列的旧会话第一次读时按会话键认人（`personOfKey`）补成一条。
- **中间的话**：接着自己的会话（在线或恢复）前，若上一轮之后有别人说过话，提示词前加“你上一轮之后会话里的其他消息”（`sinceLastTurn`）：从第一条别人的消息开始，含对他们的回复，最多 16 条、8000 字，更早的提示用 `read_conversation`。没人插话时不加。
- **AI 跟人走**：重新选 AI 的条件从“没有会话或换了发起人”改成“这个人没有能接着用的会话、满轮数、或这一轮类型变了”；选中的照旧记在 `memberAuto[人]` / `auto`。换成别的时写状态“X 在本会话用的 AI 从 A 换成 B（原因，重新选择）”；规则不允许原来的 AI 时写“这一轮不能用（原因），改用 …”。额度、限流、故障时的换用仍由原来的回退链处理并写状态。
- **上限与清理**：每个会话最多 3 人（`MAX_PEOPLE`），保存时把最久没用的挤出去，并立即删除它的后端会话（`retireSession`）。`resetAgentSession`（`/compact`、`/space`、`/link`）和 `updateThread({ agentSession: null })` 清空所有人的条目；删除会话（`DELETE /api/conversations/:id`）删掉条目；停用或删除的成员在读取时和清理循环里（`pruneUnusableSessions`）去掉。清理循环原来只保留被 `conversations.agent_session` 引用的对话会话，现在也保留被任何条目引用的，其余交给后端删除。拉取覆盖数据库时（`src/core/pull.ts` 的 `localize`）清空这张表，它不随拉取同步。在线进程每个会话仍只有一个（`Live.person`），换人时释放，记住的“已经给过的记忆和技能”也按人分开。
- **测试**：`test/person-sessions.test.ts`（假 ACP：A、B、A 恢复 A 的会话并带上 B 的问答、没人插话不加；本人和成员的键与会话互不串；第 4 人挤掉最久没用的并删除其后端会话、他再来时冷启动；停用的成员被去掉并由清理循环删除；`/compact` 清空所有人、清理循环删除；旧会话按键认人后恢复）；`test/threads.test.ts` 不变通过。

## 凭据插件可以在调用时判定只读，兜底不再只认事先列出的子命令（2026-11-30）

- **原来**：成员没有可用登录、靠“本人的登录兜底”或出借跑命令时，只认插件 `readOnly` 里事先列出的子命令（每条命令最多 256 条）。按方法名判断的通用 RPC、一条 SQL、上千个查询子命令都列不进去，成员在这些查询上一律被拒。
- **现在**：`CredentialCommand` 多了可选的 `readOnlyCall(call, ctx)`（`packages/plugin-sdk/credential.ts`，登记校验在 `src/agents/credential-registry.ts`）。`credentialExecution` 没命中 `readOnly` 时问它一次（`readOnlyCredentialCall`，`src/agents/credentials.ts`）：上下文用本人的（借出去的是本人的登录，成员自己的插件设置不参与），3 秒超时，出错或不是 true 都算否；true 等同命中 `readOnly`，走兜底和出借，不参与资源预检。本人自己的运行不问。
- **测试**：`test/credential-execution.test.ts`（判定为只读时走兜底、上下文是本人的、判否和出错都不借）。

## 对话里 CLI 后端起不来时换下一个；豆包 CLI 在本人沙箱里能拿到运行锁（2026-11-30）

- **对话不换后端**：对话的第一个后端不是 ACP（豆包 CLI、claude-cli、codex-cli）时，`threadTurn` 只在额度、排队和沙箱起不来时换下一个，进程启动即退出、连接断开这类故障直接让这一轮失败，后备清单形同虚设（例：豆包 CLI 报“无法开始运行”，一轮 5 秒就失败）。现在和 ACP 一样：`isRetryableAgentError` 或 `isBackendDown` 时记下故障（`noteBreakdown`）换下一个，状态写“<后端> 出错（原因），改用 …”；这一次已经写过东西时，把写过的告诉接手的后端（`partialAttemptNote`）。豆包自己报的“Local wait timed out … Remote task completion is not confirmed”不算故障，仍让这一轮失败（远端可能还在做，换后端可能做两遍）。
- **豆包 CLI 在沙箱里起不来**：豆包 CLI 每次启动都要写 `doubao_cli/app/runtime.lock`。本人沙箱把成员账号用的安装挂载（`account.mounts`，即整个 `doubao_cli/app`）当运行时只读挂上，盖住了可写的状态目录，锁打不开（`file_error=-5`），沙箱里的豆包运行从没成功过。现在落在后端可写状态目录里的这类挂载不再只读，可执行文件所在的 `app/current` 仍只读（`ownMounts` 按 `installRoot` 处理）。
- **测试**：`test/choose-ai.test.ts`（对话的 CLI 后端启动即退出时改用后备）、`test/own-run.test.ts`（沙箱里 `doubao_cli/app` 可写、`app/current` 只读）。

## 成员 AI 顺序用完后改用本人的其他 AI；失败原因不再贴到群里（2026-11-30）

- **顺序用完就失败**：`selectMemberRunAccount` 按 `agents.members.order` 逐项试，都不行就抛错，本人另有额度充足的 AI（不在顺序里）也不用。现在顺序用完后，按这一轮的 failover 列表（`failoverProfiles`，含这一轮原本的 AI）再试，借本人登录仍要额度已知且充足；都不行才失败。运行状态写明改用了哪个。
- **失败原因贴到群里**：`answerFromChannel` 把 `处理失败：<错误>` 原样发回会话，错误里是选账号的过程（谁没登录、本人哪个模型额度用完）。现在只有本人在自己读的会话里才看原文；群里或成员看到一句“这次没处理成，已经告诉…”，原因带运行 id 私下通知本人（`failureReply`）。
- **测试**：`test/member-ai.test.ts`（顺序用完改用本人的 AI，全无空位才失败）、`test/channel-failure.test.ts`。

## 成员借用本人的 AI 登录时，命令仍用他自己的登录（2026-11-30）

- **原来**：成员的一轮借用本人的 AI 登录（`commandHomeUser` 是本人、`userId` 是成员）时，凭据插件登记的命令一律被执行器以“命令的登录不跟着借”拒掉，只有登记为只读、且打开了“本人的登录兜底”的子命令能跑。成员自己登录了某个公司 CLI，提交、部署这类写命令照样跑不了，Agent 还会让他去接自己的 AI 账号。没隔离的这类运行里，命令则直接用本人环境里的登录。
- **现在**：用哪份登录只看发起人。`borrowedAiLogin(ctx)`（`src/agents/credential-outcome.ts`）认出这类运行，命令拦截（`src/server/http.ts`）把插件登记的命令全部交给 `credentialExecution`，读写都算。他有可用登录时：沙箱运行照常经这一轮的执行器流式执行，`executionPermit` 以发起人身份放行（`asRequester`），`executorMounts` 用他的账号 HOME，登录变量取 `credentialMemberEnv`（不取本人的 AI 账号），工作区和 stdin 照旧，垫片回报的结局经 `/api/credentials/outcome` 记到他名下；没隔离的运行由 `requesterExecution` 经 `runWith` 在他的账号沙箱里跑（空工作目录、没有 stdin），结局（`credentialOutcome`）同样按他记。没有时：只读命令先按出借（`lendExecution`，从原函数拆出）和兜底处理，和他用自己的 AI 时一样；其余由 `askForLogin` 替他发起登录，对话等授权完接着做，没有对话的运行只提醒（`inviteCredential`），命令不执行。这类运行里没执行的命令一律拒绝，不再落到本人环境的登录上；兜底让命令在本人环境里跑的那一支用 `ownerHome` 标出。
- **审批**：`runWith` 原来要求持有人的操作规则是放行，用发起人自己的登录时，命令拦截已经批准过的“需审批”也放行。
- **拒绝说明**：执行器只会因为标准登录（git、npm、gh 等）和本人登记的受保护命令拒绝这类运行，说明改成“凭据插件登记的命令会改用发起人自己的登录运行，X 不是这类命令……请接入自己的 AI 账号”（`src/agents/command-executor.ts`）。成员运行的常驻说明（`commandLoginNote`）列出全部登记的命令，写明和这一轮的 AI 用谁的登录无关。
- **测试**：`test/credential-execution.test.ts`（借用时已登录读写都用他的登录、审批后执行；未登录时不执行、不用本人登录、提醒授权或对话等待；兜底旧行为；新拒绝说明）、`test/command-executor.test.ts`（本人沙箱里的成员运行经执行器拿到他的 HOME、登录变量、工作区文件和 stdin，结局记他名下，没登录时拒绝）。

## 群里截图读得到了：只知道 key 的图片存成图片原件，复制到本轮能打开的地方（2026-11-30）

- **存不成图片**：上下文里的图片没有采集名，`messageFile` 用 file_key（`img_v3_…`，没有扩展名）当文件名导入，`importFile` 认不出是图片、当二进制丢掉，只回“已下载到 …，omem 读不了它的正文”。现在名字没有扩展名时补上下载文件的扩展名。
- **沙箱里看不到**：成员沙箱里 omem 的文件只经启动时固定的数据视图露出，中途下载的文件不在里面。`lark_message_file` 给的图片和读不了的附件、`read_source` 给的图片原始文件，都复制一份到本轮的 `runs/<id>/scratch/files` 再给路径（复制不链接，Agent 能写那里）。
- **不知道用哪个工具**：群里上下文行只有 `![Image](img_…)` 和行末的消息 id，Agent 去试了公司 CLI 的飞书子命令。上下文带图片或文件时，这一轮后附一句用 `lark_message_file` 读。
- **测试**：`test/lark-message-files.test.ts`（只知道 key 的图片存成图片原件、路径在本轮 scratch 里）。

## 一轮开始后第一个超时点不再误杀正在干活的 Agent；成员命令被拒的说明写准（2026-11-30）

- **误杀**：`idleWatchdog` 的 `close()` 只清掉定时器，之后再 `touch()` 会重新开一个。会话建好（setup 计时关掉）到第一轮开始之间，Agent 发来的更新（命令列表、配置变化）会碰到 setup 计时，把它重新打开；之后没人再碰它，一个超时长度后它照样触发，把正在干活的第一轮当作“超过 N 秒没有任何活动”停掉。一周内报这个错的 8 次运行里有 5 次是这样：这一轮开始后正好 601 秒被停，停之前几秒到一分多钟还有工具调用。现在关掉的计时器不会再被碰开（`src/agents/spawn.ts`），setup 结束后 `touch` 也先换成空操作（`src/agents/acp.ts`）。
- **成员命令被拒的说明**：成员的一轮借用本人的 AI 登录时，命令的登录不跟着借，只有凭据插件登记为只读的子命令能用本人的登录兜底。兜底已经打开时，原来的拒绝仍写“只读命令在打开‘本人的登录兜底’后用本人的登录”，像是让人去打开开关。现在兜底打开时写明这条子命令没有登记为只读（`src/agents/command-executor.ts`）。
- **测试**：`test/stall.test.ts`（关掉的计时器不再触发）、`test/credential-execution.test.ts`（两种拒绝说明）。

## 点名 AI 的提示不再进回答，重启时被取消的对话轮次不再发空回答（2026-11-30）

- **同名后备不算另一个选择**：`/claude` 同时对得上 `claude`（ACP）和它的后备 `claude-cli`，原来每次都提示“还有 /claude-cli，可用对应命令或设备名选”。现在选中 ACP 后端时不再列同一程序的 CLI 后备（`src/agents/ai-spec.ts`），别的设备、带密钥的后端照旧提示，`/claude-cli` 仍能点名。
- **提示不进回答**：点名时的提示原来拼在这一轮回答的最前面，发进群里。现在记成运行的一步（`status` 事件，`src/agents/jobs.ts`）。
- **重启时的对话轮次**：对话轮次不经 Agent 宿主，重启时 Agent 和 omem 一起收到停止信号。Claude 的 ACP 会把进行中的一轮按 `cancelled` 正常结束，omem 当成正常回答，群里出现“（Agent 没有给出文字回答）”。现在 omem 没要求取消而 Agent 以 `cancelled` 结束的一轮按失败处理（`src/agents/acp.ts`）：关停期间运行留在“运行中”，重启后在同一会话里接着做；不在关停时报失败，不发半截回答。
- **测试**：`test/ai-spec.test.ts`（不提同名后备）、`test/stall.test.ts`（替身自己按 cancelled 结束时报失败）。

## 豆包 CLI 的说明列出这一轮的 omem 工具名（2026-11-30）

- **现象**：11-29 起后台角色（笔记复核、质量巡检、评审负责人、评审项）开始落到豆包 CLI 上，这几类运行大多一次 omem 工具也没调到。评审负责人没登记计划，退回按条件选档。
- **原因**：豆包把 ACP 传入的每个 MCP 服务都改名成 `acp_<十六进制>`（叫 `omem` 时也一样，11-26 起的记录都是），工具不直接列出，要先 `tool_search`。它的搜索不保证确切工具名排第一，搜 `submit_review` 曾返回内置的 `submit_plan`。工具不超过 30 个的运行没有 `omem_help` / `omem_call`，模型却按说明去搜这两个名字，或按 “omem” 搜，搜不到就认定没有 omem 工具；`DOUBAO_ACP_NOTE` 里“名字以 omem_ 开头”也是错的。
- **改法**：`doubaoAcpNote(工具名)`（`src/agents/doubao-cli.ts`）替代固定的说明，`dispatch.ts` 按运行令牌取这一轮 MCP 列出的工具名（`doubaoToolNames`）写进去：说明服务在豆包里的名字、按工具名搜、搜不准就按用途搜，没有 `omem_help` 时说明列出的就是全部。豆包这边的三点（服务名丢失、MCP 工具一律延迟加载、确切名字不优先）已整理给豆包团队。
- **测试**：`doubao-cli.test.ts` 两条（说明列出工具名、取到的就是本轮 MCP 的工具）。

## 豆包启动即退出不再空等，带密钥的 Codex 能在沙箱里跑（2026-11-30）

- **豆包外壳**：豆包 CLI 原来经 `sh -c 'cat | doubao acp serve'` 启动。CLI 一启动就退出时（例如打不开运行锁文件），`cat` 还在等 omem 的标准输入，也占着标准输出，omem 看不到进程退出，要等空闲超时（可以设到 30 分钟）才结束。现在 `cat` 把消息转进命名管道，外壳等 CLI 退出后停掉 `cat`、带着 CLI 的退出码退出（`DOUBAO_STDIN_SHELL`，`src/agents/doubao-cli.ts`）。
- **带密钥的 Codex / Claude Code**：它们的配置目录在数据目录的 `agents/keyed/<后端>` 里，是启动时才设的环境变量，沙箱不知道，进沙箱的一轮报 `CODEX_HOME … does not exist`。现在沙箱把这个目录当作后端状态开成可写（`keyedHome`，`src/agents/own-run.ts`）。成员的运行改用各自的 `agents/keyed-users/<成员>/<后端>`（`withKeyedUser`，`src/core/ai-keys.ts`），看不到本人和别的成员在这个后端上的会话记录。沙箱也不再删掉启动时给的 `OMEM_AI_KEY` / `OMEM_AI_BASE_URL`（`ownSandboxEnv`），原来进沙箱的一轮能启动却报 `Missing environment variable: OMEM_AI_KEY`。
- **测试**：`test/doubao-cli.test.ts`（CLI 启动即退出时外壳立刻带回退出码）、`test/own-run.test.ts`、`test/ai-keys.test.ts`（本人与成员各自的配置目录）。

## 给成员的登录提醒写主人的名字，远程页的对话跟得上（2026-11-30）

- **主人的名字**：给成员看的提醒（借用主人登录、命令兜底、规则想用成员身份）原来写“本人”，成员看不懂。现在用 `nameForOthers`：主人在 omem 里设过名字就用它，没设时用飞书登录的名字（启动时由 lark-cli 读到，存在 kv 的 `owner_lark_name`），都没有才写“主人”。
- **账号页在哪**：账号页不在菜单里，只有左下角的人员图标。提醒里统一写成 `MY_AI_ACCOUNTS`（`src/agents/accounts.ts`）。
- **远程页的对话**：页面隐藏一阵后事件连接会断，回来时只有运行步骤重读，对话和等回答的卡片不重读。现在 `RemoteChat` 回来时重读，运行结束（`RunActivity` 的 `done`）也重读。等回答的卡片挪进对话的滚动区，太长时不再盖住下面的录制列表、也不把消息挤没。选项按钮（表单里的单选、多选和卡片自带的选项）是整句话时在卡片里换行，不再伸出卡片（`UiFields.vue` 的 `.opt`、`AskCard.vue` 的 `.choice`）。
- **测试**：`test/agent-accounts.test.ts`（提醒写主人的飞书名字和左下角的人员图标）。

## 助手先接手编码提问和 Git 同步冲突（2026-11-30）

从对话发起的编码交办，`ask_user` 先交回发起助手；正在编码时叫醒助手，停下时把未答的问题放进结果里。助手能直接答，也能改写成给本人的简短问题；本人回答后仍回到原提问。需要撤回时，本交办各轮的提问和同步卡片都能关掉。

同步停在冲突时，接手记录列仓库、同步步骤和冲突文件，不先发卡片。助手用 `settle_code_task` 放弃同步、写清做法再试或转交本人；续轮仍用原预算，处理后旧卡片失效。网页直接发起的交办和长任务沿用原路径。

从 `src/agents/code-chain.ts`、`code-questions.ts` 和 `code.ts` 的 `settleCodeSync` 读起。`test/code-chain.test.ts` 检查提问、合并接手轮和会话边界；`test/code-sync.test.ts` 用临时 Git 仓库验证冲突、续轮、撤回和手动交办。

## 只写了说明的评审档位不再接住所有改动（2026-11-30）

评审设置里，档位可以“只写说明、不设条件”，意思是编码后请模型对照说明判断要不要升到这一档。但按条件选档时（`planReview`），没有条件的档位一律算命中，从上往下第一个就是它，于是改了 10 行的交办也走了六项“完整”评审。评审负责人自己定好了计划时用不到这一步，它没能登记计划（例如后端里没接上 omem 工具）时才退回按条件选档，问题就在这时出现。

- **现在**：没有条件、有说明的档位只经 `refineReviewPlan` 由模型升档；条件和说明都没有的才是兜底。编码前的预估提示里，这种档位写成“只按说明判断”，不再写“兜底档”。
- **测试**：`test/review.test.ts`（只有说明的档位不按条件命中，模型可以升到它）。

## 关注的批次：系统消息有发言人，无人值守的轮次按“巡检与分诊”选 AI（2026-11-30）

- **系统消息不再被当成本人说的话**：飞书自己发的行（群改名、置顶、进退群）没有发送人，进关注会话时 `speaker` 是空的，这条消息就被当成本人在会话里说的。一批里只要混进一条，预筛整批跳过（`jobs.ts` 只筛“每条都有发言人”的批次）、处理者调 `stay_quiet` 被拒（“这一轮在回答别人的消息”）、渲染成“本人：…”。现在没有发送人的行记成“系统消息”（`src/channels/lark-watch.ts` 的 `SYSTEM_SPEAKER`），快速通道同样。
- **无人值守的轮次归“巡检与分诊”**：关注和持续跟进的会话是 `ask` 运行，原来一律按“对话”选 AI，“巡检与分诊”里写的不用哪些后端管不到它。现在一轮里只有群里别人的话、宿主的信号或唤醒时按“巡检与分诊”（`actorScope` 的 `declared`），会话记下 AI 是按哪一类选的（`settings.autoClass`）。
- **有人介入后重新选**：本人在会话里说话、本人或成员在绑定群里 @ 机器人提问（`situations/chat.ts`）、本人在这一次的群里发言（`situations/instances.ts`）带 `attended`，这一轮按“对话”；会话是无人值守时开始的就重新选一次，之后的批次沿用到这个会话结束。会话指定了 AI（`/model`）时不改类别。
- **测试**：`test/watch-prefilter.test.ts`（系统消息有发言人、整批可以不出声）、`test/listen-ai-class.test.ts`（无人值守、本人介入、介入后沿用）。

## 接入点在各处显示成它背后的模型（2026-11-30）

后端的模型检测结果缓存在 kv 里，接入点 ID 背后是什么模型是检测那一刻从 key 的列表算出来的；之后才在 API key 页“检查”出来的接入点，别处还显示 `ep-…`，思考强度也是空的。现在读缓存时按 key 当前的列表补上名字、强度和能看的内容（`src/agents/probe.ts` 的 `withKeyListing`，`cachedProbe` 和 `cachedProbeViews` 都经过它）。网页上几处自己拼“后端 · 模型 · 强度”的地方（角色的默认 AI、评审设置、修改项、流程阶段、首轮查看、运行列表）改用 `web/src/lib/model-names.ts` 的 `modelLabel`，名字来自新接口 `GET /api/ai/model-names`，在 API key 页检查后刷新。

同一页“后端用的接入点”每行：选了几个角色后，角色选择框按选中文字撑宽，名字被挤成一列一个字。原来给角色框写的 `width: 220px` 是 class，落不到 UiSelect 上（它有按钮和 Teleport 两个根）；现在用它的 `width` 属性固定 220px，名字至少留 14em（`AiModels.vue` 的 `.mrow`）。

## 每轮开始前的同步合 origin 上的来源分支（2026-11-30）

omem 切的工作分支每轮开始前会合进它切出来的那个分支的新提交。原来按 `freshest` 取：本地分支和 origin 分叉时取本地的，于是本地 `release` 上一次旧交办直接提交、从没推送的几十个提交被合进了无关的交办，冲突全在那批文件上，两轮都卡在同步。现在 origin 有这个分支时合 `origin/<分支>`，只有 origin 没有时才用本地的（没有 origin 的仓库照旧）。本人明确要求“合并 main”这类同步不受影响。

从 `src/agents/code-sync.ts` 的 `implicitBase` 和 `code.ts` 的 `syncPhase` 读起；`test/code-sync.test.ts` 的 “takes in origin's copy …” 覆盖。

## 监工和没有专门规则的保留会话会被放掉（2026-11-30）

保留的后端会话按它的用途释放（对话、交办、交给 Agent 的工作、规则批次），不看是哪个后端，所以新接一个 Agent 不用动这里。长任务的监工（`supervise`）以前没有规则，会话一直留在 codex / 豆包的历史里：现在只留任务在草稿或进行中、且是 `long_tasks.state.session` 记着的那个，暂停、结束、完成的任务和中途断掉没记下的那一轮都放掉。别的用途没有专门规则的保留会话（以后新加的运行类型、私聊指令、会议……）在最后一轮结束一周后放掉；之后想接着用的那一轮续不上时 ACP 会新开会话。对话挂着的会话、未收尾交办的会话照旧保留。

从 `src/agents/session-cleanup.ts` 的 `releaseRetainedSessions` 末尾两段读起；`test/session-cleanup.test.ts` 的 “keeps a supervisor's session …” 覆盖。

## HOME 下有别的挂载点时身份层退回只读（2026-11-30）

远程桌面（xrdp）连着时会在 `~/thinclient_drives` 挂一个 FUSE。沙箱的用户命名空间里它是锁定的子挂载，内核拒绝拿带这种子挂载的目录做 overlay 底层（`Invalid argument`），于是用到身份层的运行全在 bwrap 启动时退出（“Agent 进程退出（1）”），故障转移把 traex、codex、豆包 CLI 依次试一遍后都失败。现在每轮都读 `/proc/self/mountinfo`：HOME 下有挂载点时这一轮的 HOME 只读，状态写明是哪个挂载点；没有了就回到身份层。

从 `src/agents/sandbox-home.ts` 的 `homeSubmounts`（`overlaySupport` 每轮检查，`openHomeLayer` 启动前再查一次）读起；`test/sandbox-home.test.ts` 用假的 mountinfo 覆盖。

## 扩展接上盯住的处理结果、别的浏览器建的任务和 Mock 的新对话（2026-11-30）

盯住：从 `chrome/src/background/watch-omem.ts`（对账读 `lastResult`、`changed` 返回的事件 id）和 `shared/watch-view.ts` 的 `watchVerdict` 读起。每条变化在侧边栏写 omem 的处理结果（命中，已通知你 / 已交给助手 / 没命中：理由 / 还在判断 / 没有规则处理），按 `lastChange.eventId` 对上这次变化。`browser-watch` 事件走扩展页面已有的那条 `GET /api/events` 订阅（`shared/mock-connection.ts`），转成 `omem-watch:sync` 让后台重新对账，不另开连接。omem 上有、本地没有的任务存 `chrome.storage.session` 的 `omem.watch.elsewhere`，「盯住」页标“另一台浏览器上建的”，`omem-watch:adopt` 按登记的定位接手，找不到就转成重新选一块；「这一页」的单子写条件。

Mock：`shared/mock-conversations.ts` 记每个集的当前对话（`omem.mock.conversations`），`sidepanel/use-mock-assist.ts` 的提议只认 `conversationId` 对得上的，「新对话」让下一句带 `fresh`。流程状态的 `label` 和维度取值的 `loginProfile` 在侧边栏和 DevTools 编辑器里接上，登录态只提示并给「切过去」，不自动切。`assist` 没有 `browser` 字段，没带。

测试：`chrome/e2e/watch-result.e2e.test.ts`；`mock-ui.e2e.test.ts` 的提议改由假 ACP 在运行里交（`test/fake-acp-agent.ts` 的 `FAKE_MOCK_PROPOSE`）；`panel-mock.e2e.test.ts` 加状态名字和登录态档案。
## 模型目录补入会话确认的新 ID（2026-11-30）

会话确认的新模型 ID 补进实际账号已有的缓存目录，保留原检测时间、显示名和其他模型。列表及候选用完整 ID 查询可用性，大小写和分隔符匹配先于宽松匹配，目录中的 preview 停用不会影响新模型；真实别名继续命中对应模型的停用。恢复计数和重启服务保留目录中的实际 ID，其他账号的目录保持原样。

从 `src/agents/probe.ts` 的 recordModelId、`acp.ts` 的模型选择完成处和 `models.ts` 的 resolveModelOption 读起。`test/queue-policy.test.ts` 在 preview 仍停用时检查 m1 模型行和候选，覆盖别名停用、恢复后的候选，以及账号目录隔离和重启；`test/models.test.ts` 覆盖目录顺序与别名匹配。

## 会话确认的模型 ID 保留原值（2026-11-30）

旧式 ACP 的当前值先与完整模型目录匹配，带斜杠的 ID 保留原样；完整值不在目录且后缀是已确认的强度时才拆分。缓存的别名解析只用于会话确认前，确认后的排队阈值、每日避让、记账、额度窗口与成功清除直接使用实际 ID，旧目录不会把新模型归到 preview。

从 `src/agents/acp.ts` 的当前值解析和 prompt 前置检查、`capacity.ts` 的 queueProfileOf / queuePolicyOf / noteQueueAbandoned / clearDown 读起。`test/queue-policy.test.ts` 覆盖带斜杠的旧式默认模型、旧目录下两种接口的新实际 ID、额度重置与两种恢复；启动时强度后缀兼容见 `test/stall.test.ts`。

## 排队冷却与共享故障独立存放（2026-11-30）

排队冷却独立存放，继续用完整账号、来源和模型键写入、查询与清除。自定义来源带 `queue:` 前缀时，另一后端的共享上游故障与排队冷却互不覆盖，成功和手动恢复也不会串删。后端崩溃与上游失败保留原来的共享范围。

从 `src/agents/capacity.ts` 的冷却存储、markDown / downReason / clearDown / clearOutOfQuota 读起。`test/queue-policy.test.ts` 经假 ACP 与 runner 触发排队，核对带前缀来源仍能接手、自动选型和 AI 列表可用，并覆盖两类冷却共存、成功清除与恢复接口。

## 每日停用拦截保持恢复时间，ACP 探测保存显示名（2026-11-30）

默认模型在打开会话后才确认已停用时，前置拦截继续交给备选链，不增加排队次数或重新写入短时冷却。已有的每日恢复时间保持原值。ACP 配置项和旧式模型接口的探测均保存显示名，选型前的显示名查询和实际模型 ID 共用排队记录。

从 `src/agents/acp.ts` 的 prompt 前置检查与探测输出、`probe.ts` 的探测保存和 `runner.ts` 的可重试错误分类读起。`test/queue-policy.test.ts` 通过探测接口核对显示名，并覆盖默认模型在恢复前 2 分钟被拦截、备选接手和到期恢复。

## 手动恢复按完整账号模型键清除排队冷却（2026-11-30）

恢复接口直接删除传入键对应的排队冷却，保留显式 source 和成员账号前缀。已确定的来源不再按内置后端编号重新解释，其他来源、账号和模型的排队记录保持原样；共享故障沿用按来源和模型清除的逻辑。

从 `src/agents/capacity.ts` 的 clearOutOfQuota / clearSharedDown 读起。`test/queue-policy.test.ts` 通过恢复接口覆盖显式来源与内置编号同名、成员账号前缀、另一模型，以及共享故障的清除范围。

## 排队按后端实际模型 ID 记账（2026-11-30）

点名的模型别名按探测目录和 ACP 一致的匹配方式解析。会话报告当前模型或确认切换后，按实际 ID 查询排队阈值、记次数和匹配每日重置时间；发提示前再次检查每日避让。标准写法、别名和已报告的默认模型共用记录，恢复按钮按实际 ID 清除。

从 `src/agents/models.ts` 的 resolveModelChoice、`capacity.ts` 的队列模型解析和 `acp.ts` 的选择结果读起。队列错误和成功结果携带模型 ID，runner 与 sessions 按它清除对应冷却。`test/queue-policy.test.ts` 覆盖两种 ACP 模型接口、重复发起与恢复，以及未报告 ID 的空键。

## 后端完全访问与角色模式选择分开（2026-11-30）

只有命中后端完全访问名单的可写运行，才从权限配置项选择完全访问。只读、访客、名单外运行和旧的角色完全访问设置沿用原来的 session.modes 路径；配置项缺少完全访问别名时也回到这条路径。

从 `src/agents/runner.ts` 的 backendFull 和 `acp.ts` 的模式选择读起；`sessions.ts` 与 `background-sessions.ts` 按两种设置分别保留会话。`test/full-access.test.ts` 覆盖仅配置项、两套字段共存和配置项缺少完全访问的能力组合。

## 排队短时冷却按实际账号隔离（2026-11-30）

排队超限后的 15 分钟冷却按实际登录账号和模型区分，成员自有账号与本人的账号互不影响。成功运行和按模型手动恢复只清除对应账号的排队冷却；后端故障和上游错误保留原来的共享范围。

从 `src/agents/capacity.ts` 的 queueDownKey、noteFailure、downReason 和 clearDown 读起；`test/queue-policy.test.ts` 经过假 ACP 和 runner 的真实队列错误处理，核对另一账号仍能运行以及按账号清除。

## 编码排队超限直接换备选（2026-11-30）

编码恢复只在后端故障或原会话丢失时先重试原选择。排队、限流和额度不可用直接沿既有备选链接手，避免状态已显示换备选却又给原模型发一次提示。

从 `src/agents/runner.ts` 的编码恢复判断读起；`test/queue-policy.test.ts` 核对首次排队超限仅有一次原模型提示和一次放弃计数，`test/code-delivery-checks.test.ts` 保留后端故障恢复的回归。

## 编码续轮保留同组所有模型的档位身份（2026-11-30）

编码的最低档位从各组完整配置成员判断，原模型进入每日排队避让后仍保留其档位。续轮可用同档备选接手，思考强度、类别范围和排除规则继续校验；低档或强度不足的模型不接手。

从 `src/agents/ai-policy.ts` 的 groupProfiles、`code-recovery.ts` 的 codingCandidateFloor 和 `runner.ts` 的编码续轮选型读起。`test/queue-policy.test.ts` 用假 ACP 覆盖两个后端与同一后端的两个模型，并核对无合格备选时没有新提示。

## 无备选时保留模型的每日排队避让（2026-11-30）

到每日排队放弃阈值的模型，在没有可用备选时仍跳过。后台容量分配返回明确的暂不可用错误，对话结束该轮并说明恢复时间；两条路径都不再向避让中的模型发提示。手动清除和重置到期后恢复，短时故障沿用原来的排序。

从 `src/agents/capacity.ts` 的 queueUnavailableReason / acquire 读起；`sessions.ts` 在逐个尝试时保持每日避让，`runner.ts` 的编码续轮可接着尝试备选。`test/queue-policy.test.ts` 用假 ACP 的提示日志覆盖无备选、清除与到期恢复，读数和接口继续见 `docs/v2/ai-models.md`。

## 按后端配置自身完全访问（2026-11-30）

`agents.backendFullAccess` 列出 source，只有本人和成员的可写 ACP 运行跟随；访客、影子、复盘与只读检查保持原模式。此设置由本人管理，不改变 omem 的命令审批、操作规则、工具权限或沙箱挂载。状态沿用“完全访问”。

从 `src/agents/runner.ts` 的后端模式选择读起；`src/agents/acp.ts` 优先选择 category=mode 配置，旧后端用 session modes，统一经 pickMode 别名匹配。边界矩阵和假 ACP 在 `test/full-access.test.ts`，设置权限在 `test/settings-sections.test.ts`。`docs/v2/ai-models.md` 写明字段、接口及 TraeX 实机权限核对。

## 按模型限制排队和每日避让（2026-11-30）

`agents.queue` 按 profile/source 与可选 model 设置等待秒数、位置阈值和当天放弃次数。位置或时间超限用 queue 错误交给既有备选链；次数与单模型停用写入 kv，成员自有账号分开计数，按本人时区或提供方的每日重置时间恢复。负载接口和 AI 列表返回次数及恢复时间，原额度清除接口可按模型恢复。设置保存整个数组。

从 `src/agents/acp.ts` 的 prompt 队列处理、`capacity.ts` 的 queuePolicyOf / noteQueueAbandoned / queueReport 读起。`quota-command.ts` 提供目录声明的只读额度命令及字段映射，TraeX 每日窗口与插件均接入既有 quotaAvoid。实机队列字段、额度读取和界面读数契约见 `docs/v2/ai-models.md`。测试在 `test/queue-policy.test.ts`、`test/quota-command.test.ts`。

## 回放等审批不占单步预期时间（2026-11-30）

从 `chrome/src/background/actuator-service.ts` 的预期检查读起。写请求进入 pending 后，沿用请求闸等待审批；批准并完成请求收尾后，重新计算单步预期期限，任务总期限不延长。本人在默认 15 秒之后才批准时，原请求仍只发送一次，随后核对 expect 并继续回放。拒绝或任务到期仍交回当前步骤失败。

`chrome/src/background/actuator-replay.test.ts` 覆盖元素、请求预期的延迟批准、晚拒绝和总期限。`chrome/e2e/bridge-replay-command.ts` 在假服务上延后 20 秒批准，核对 pending 现场、零提前发送及最终成功。消息、权限和恢复协议沿用现有约定。

## Chrome 扩展接入技能回放（2026-11-30）

从 `chrome/src/shared/bridge-replay.ts`、`background/actuator-service.ts` 和 `background/bridge-gate.ts` 读起。扩展声明 bridge-v1:replay，复用步骤执行器执行宿主下发的后半段。逐步结果带 actionDone，预期按宿主正则核对。定位失败、歧义、登录和预期失败交回停止位置与遮盖的页面摘要。

回放写请求带原 taskId、runId 和含页面摘要的 progress，审批沿用原闸门。worker 恢复只交中断现场，不重新执行。界面消息增加技能、完整步号与现场字段，侧边栏「操作」页已接入，按 kind、skill、startStep、totalSteps 显示技能名和完整步号。扩展单测及宿主协议核对见 `bridge-replay.test.ts`、`actuator-replay.test.ts` 和 `test/browser-replay-extension.test.ts`。端到端从 `chrome/e2e/bridge-replay.e2e.test.ts` 和 `bridge-real.e2e.test.ts` 读起：真实宿主直接调用工具接口，核对技能批准、逐次审批、临场接手和续放，不启动 Agent。

## 扩展侧边栏的「操作」页：看着助手在本人的浏览器里做事（2026-11-30）

- **行为**：侧边栏多了「操作」页（在诊断和盯住之间）：在不在场和三条依据、任务的步骤和进度、暂停 / 继续 / 停下、等批准的写请求（批准、拒绝、以后不再问，和飞书卡片同一个提问）、登录接管的继续、最近 50 条记录；功能没开、没连 omem、在重连、空闲各有样子。有事等本人时别的页顶上出横幅、导航和 popup 上有数；被操作的标签页顶上一个胶囊写第几步，可暂停、停下，不进截图。管理页「允许助手使用的站点」写真实状态、每个站点最近用过几次，能改这台浏览器的名字。
- **入口**：从 `chrome/src/sidepanel/ActPanel.vue` 和 `shared/bridge-view.ts` 读起；壳的长连接在 `sidepanel/use-bridge.ts`；页面胶囊是 `background/agent-capsule-service.ts` 加 `inject/agent-capsule.ts`（消息 `omem-act:capsule`）。回放的 kind、skill、startStep、totalSteps 已由后台提供；界面在用、后台还没给的字段（记录的依据、待批准的请求内容）列在 `chrome/docs/changes/bridge/design.md`「界面接线」。
- **回归**：`chrome/e2e/act-ui.e2e.test.ts`（假 omem 驱动真实通道）、`bridge-view.test.ts`；截图在 `chrome/scripts/shots-act.mjs`。

## 成员贴码登录的文档区分（2026-11-30）

从 `docs/v2/agent-accounts.md` 第 3 节和 `site/features/devices.md` 的成员 AI 小节读起。两处说明补齐贴码登录的提示方式：需要贴回授权码时不发授权卡，直接通知成员到「账号 → 我的 AI 账号」完成。后台模式仍先用下一项，等待模式仍保留原运行。

## 成员后台授权与等待共用登录发起逻辑（2026-11-30）

从 `src/agents/member-run-ai.ts` 的 beginBackendLogin 读起。后台授权提醒与等待授权共用凭据、插件和原生登录的选择、发卡判断及超时配置。需要贴回授权码的原生登录统一引导到账号页，meanwhile 继续尝试下一项，并沿用每天一次的提醒；wait 保留原运行等待。`test/member-ai.test.ts` 覆盖两种模式下不启动贴码登录、不发卡和账号页通知。

## 成员 AI 顺序与后台授权（2026-11-30）

从 `src/agents/member-run-ai.ts` 的 memberRunOrder / selectMemberRunAccount 读起。agents.members.order 逐项配置 own、owner、shared 及模型、强度；运行和对话共用实际账号的可用性检查。成员个人选择、明确指定、编码评审及本人选型沿用原规则。故障切换保持成员配置顺序。

login 默认 meanwhile，缺登录时后台发起现有授权卡并继续下一项；kv 按成员、后端和本人时区日期去重，无飞书或发卡失败用账号页通知。授权只影响后续运行；wait 保留原轮等待和恢复。accounts.ts 的 owner 项只借已知且充足的本人额度，最近读取失败即使保留旧窗口也跳过，并遵守账号策略、隔离和凭据出借限制。test/member-ai.test.ts 用假 ACP、登录插件桩和假飞书覆盖。

本人通过 GET/PUT /api/agent-accounts/members 完整读写 order / login，整页设置也返回并保存同一配置。src/auth/settings-sections.ts 的 ownerControls 统一登记权限；成员获授设置编辑权也不能改。list_ai_backends 的 memberAccount 标出成员自己的登录状态和顺序里的借用方式。接口从 src/server/agent-accounts-http.ts 读起；设置页需要接排序清单、模型强度、用途备注和登录策略，测试在 test/member-ai-settings.test.ts。

## Mock 内容增加状态名称和维度登录态档案（2026-11-30）

从 `src/mocks/schema.ts` 和 `skills/omem/references/mock-content.schema.json` 读起。流程每个状态可带 `label`，维度每个取值可带 `loginProfile`，均为可选的 1–200 字符名称；后者与场景的同名字段同义。旧内容仍合法，宿主只保存登录态档案名。第八节与 Mock 工具说明同步；schema 一致性和现有扩展编译兼容见 `test/mocks-schema.test.ts`、`test/mocks-chrome-contract.test.ts`。


## Mock 助手切换新对话，提议按对话关联（2026-11-30）

从 `src/mocks/assist.ts` 和 `proposals.ts` 读起。`POST /api/mocks/assist` 支持 `fresh:true` 新建个人当前对话，默认续接新的；旧对话保留，其他成员不受影响。提议的 `conversationId` 返回到列表、预览、接受/拒绝结果、工具返回和 `changed/mock-proposal` 事件；独立工作会话按最多 32 层父链归到原 Mock 对话。扩展用对话 id 对，不要用实际提议运行的 `runId`。

第八节列出接口与事件约定，`test/mocks-assist.test.ts`、`test/mocks-proposals.test.ts` 用桩及工具接口验证。


## 页面上下文的盯住组返回任务配置（2026-11-30）

从 `src/search/browser-context.ts` 和 `browser-context-query.ts` 读起。`watches.items` 增加已遮盖的 `url`、完整 `condition` 和 `intervalMinutes`，保留任务 `id`、`paused`、状态、上次变化和规则链接。每组最多五条，计数和字段仍只返回本人的可访问空间；成员即使能读所属空间也看不到任务。接口约定见 `docs/v2/browser-extension.md` 第六节。


## 浏览器盯住任务返回异步规则处理结果（2026-11-30）

从 `src/browser/watches.ts` 的 `lastResult` 读起，再看 `src/rules/engine.ts` 和 `omem-events.ts`。每次变化记录命中、单行理由（最多 300 字符）、通知和交助手动作以及时间；规则停用或删除记“没有规则处理”。`changed` 立即返回，结果写入后发仅本人可见的 `changed/browser-watch` 事件。事件 id 防止旧判断覆盖新变化，延时动作保留已完成的动作标记。

接口字段见 `docs/v2/browser-extension.md` 第五节，模型桩与事件回归见 `test/browser-watches.test.ts`。


## 任务 XHR 与 fetch 共用禁止重定向的发送入口（2026-11-30）

从 `chrome/src/inject/hook-send.ts` 和 `hook-xhr.ts` 读起。获准的任务 fetch、异步 XHR 与 Mock 透传统一在发送前登记、核对许可，再以 manual 发原地址。307 / 308 通过原请求的完成错误报告，不向新地址发送。无任务保留原来的跟随行为。

`hook-xhr-response.ts` 保留常用响应类型、响应头、下载状态和事件。无法保留上传、显式凭据、XML 或 MIME 覆写语义时，任务在发送前明确拒绝。`bridge-redirect.e2e.test.ts` 覆盖普通及 Mock 透传 XHR，`bridge-xhr.e2e.test.ts` 核对响应类型、页面凭据、实例复用、超时、取消和拒绝。

## 同址写请求归属不明时保留旧页错误与逐笔状态（2026-11-30）

从 `chrome/src/background/bridge-requests.ts` 读起。两笔同址请求都到发送入口后，旧页完成错误也保留核对，不提前清除歧义记录。核对结束仍无法区分时逐笔返回 gate / unverified，报告发送状态未核对，并附页面错误。许可撤销和唯一网络归属规则沿用原实现。

`bridge-requests.test.ts` 覆盖错误早于、晚于文档离开两种顺序；原有 Mock 中请求未发出、单笔换页、取消、到期和 CDP 回归保留。

## DevTools 观察钩子与助手任务钩子分开注入（2026-11-30）

- **行为**：DevTools 在未授权页面只记录调用栈，手动 fetch / XHR POST 不等待不存在的握手。助手任务注入继续等真实 documentId；后续任务可升级观察钩子，面板重复补注入不能解除要求。
- **入口**：从 `chrome/src/inject/page-hook.ts` 和 `page-hook-observer.ts` 读注入模式，包装共用 `hook-install.ts`。`panel/page-hook-client.ts` 只取观察脚本，构建脚本把两种入口分别打包。
- **回归**：`chrome/e2e/bridge-observer.e2e.test.ts` 验证真实面板补注入后的三种手动写请求和同文档升级；保留 `bridge-initialize.e2e.test.ts` 的两种初始化返回顺序。


## 保存换页逐笔核对发送状态（2026-11-30）

- **行为**：批准后仍在 Mock 中的请求不再参与网络归属。原生入口先登记并等后台确认，再重查任务范围和截止时间。换页时未到发送入口的请求报告未发出；同址无法区分的发送报告发送状态未核对；唯一核对发送回执后才报告已发出、结果未知。
- **入口**：从 `chrome/src/background/bridge-requests.ts` 的发送生命周期读起，再看 `bridge-gate.ts`、`inject/hook-gate.ts` 和 `gate-bridge.ts`。fetch / XHR 的原生入口沿用同一许可。
- **回归**：`chrome/e2e/bridge-document.e2e.test.ts` 覆盖两笔同址获批、不同 Mock 延迟、服务端只收到订单的换页场景；保留单笔换页和取消、CDP、到期零收件回归。


## 豆包 CLI 的会话各用自己名字的 omem 工具服务（2026-11-30）

- **现象**：两个用豆包 CLI（ACP）的编码交办同时跑时，后开的那个会话调 omem 工具用的是先开那个运行的令牌：修改项登记到了别人的交办里，宿主又让那个交办去做，兜底提交也用错了标题。豆包 CLI 的各个 `acp serve` 共用一个后台服务，推测它按名字复用工具服务，而 omem 给每个会话的服务都叫 `omem`。
- **改法**：`McpAccess.name`（`src/agents/types.ts`）可以给会话里的 omem 服务另起名字，`acp.ts` 建会话时照用；`dispatch.ts` 的豆包 CLI ACP 路径按运行令牌起名（`doubaoMcpName`：`omem_` 加令牌哈希的前 8 位）。别的后端仍叫 `omem`。
- **终端不带令牌**：常驻服务器上两个同时的豆包提问里，MCP 调用各落在自己的运行，但终端里的 `omem tool` 报“无效的工具令牌”：豆包的终端命令在共用的后台服务里执行，环境是先启动它的那个进程的（过期了就 401，还活着就会落到别人的运行；命令拦截的垫片也读这个令牌）。现在豆包进程的环境里不放 `OMEM_TOKEN`（`withoutRunToken`，ACP 和 `-p` 两条路都是），ACP 会话的说明里加一段（`DOUBAO_ACP_NOTE`）：omem 工具只用 MCP，受保护的命令行在豆包里不执行。
- **测试**：`acp-cleanup.test.ts` 一条（假 ACP 的 `FAKE_MODE=mcp-names` 回报收到的服务名）、`doubao-cli.test.ts` 一条（环境去掉令牌）。

## 保存后换文档按原请求核对网络结果（2026-11-30）

从 `chrome/src/background/bridge-requests.ts` 与 `bridge-gate.ts` 读起。获准的 keepalive 保存发出后换到同源列表，后台按原 documentId、frameId、方法和 URL 唯一关联浏览器 requestId。旧页先抛 fetch 错误仍保留请求；原文档离开后最多再等 2.5 秒核对响应头，受原任务期限限制。

可核对成功时继续下一步；无法核对时交回“已发出、结果未知”，不继续操作。回包附遮盖后的原请求网络状态。页面离开也撤销尚未发送的许可，取消、到期、CDP 和登录接管仍保留撤销保护。`bridge-document.e2e.test.ts` 覆盖站点已收件后换文档的成功与未知路径。

## 慢返回的写重定向交回原任务（2026-11-29）

从 `chrome/src/inject/page-hook.ts` 的原生发送入口与 `background/bridge-requests.ts` 读起。获准 fetch 在原任务期限内等到响应头，重定向以原请求 id、epoch 和文档关联的完成错误交回助手；不再通过当前页面任务状态报告。manual 不跟随新地址，也不暴露 Location。

`bridge-redirect.e2e.test.ts` 覆盖立即及延迟 4 秒的 307/308：响应头返回前没有任务成功结果，原任务收到重定向错误，新地址零收件，无任务仍正常跟随。

## 获批请求完成后再结束助手任务（2026-11-29）

从 `chrome/src/background/bridge-requests.ts` 与 `bridge-gate.ts` 的收尾读起。判定后继续跟踪原请求，直到页面完成 Mock 和实际发送，再决定任务结果；正常收尾不会提前撤销许可。请求完成按原 id、任务 epoch 和 Chrome 文档核对，取消和原任务到期仍结束等待并撤销未发送请求。

`bridge-delayed-write.e2e.test.ts` 补入只有保存点击的 fetch / XHR 正向用例：透传后改延迟 4 秒，网站收件先于任务成功。原取消、CDP 和到期用例保留。

## 新文档初始化写请求先完成握手（2026-11-29）

从 `chrome/src/inject/gate-bridge.ts` 与 `hook-gate.ts` 读起。后台用 sender.documentId 绑定握手，MAIN 在收到该文档的状态前等待写请求，最多 7 秒；初始 inactive 不作无任务放行。批准和等待 Mock 的请求范围绑定原文档与任务，变化后不发送。同步 XHR 无法等待握手时明确失败。

`bridge-initialize.e2e.test.ts` 控制状态和 Mock 配置的返回顺序，用普通初始化 POST 验证导航、新开页先判定再收件；无任务页面仍正常发送且没有判定。单测覆盖握手超时、取消及文档变化。

## 任务写请求的重定向停止后交回助手（2026-11-29）

从 `chrome/src/inject/page-hook.ts` 的原生发送入口读起。任务内获准的 fetch 写请求改用 manual；收到跳转即失败并通过桥报告任务，307/308 的新地址不会收到原方法和正文。无任务仍保留网页的重定向参数。

`bridge-redirect.e2e.test.ts` 分别检查 307、308 的首次判定、入口收件、新地址零收件及无任务时的正常跟随。

## 延迟透传中的写请求批准随任务失效（2026-11-29）

从 `chrome/src/inject/hook-gate.ts` 读起。批准绑定任务批次与原截止时间，保留到 fetch / XHR 的真实发送入口。进入 Mock 和发送前重查范围；取消、登录接管、开启 CDP 或任务到期后，尚未发送的许可失效。

`bridge-delayed-write.e2e.test.ts` 使用 4 秒透传延迟，分别验证取消、CDP 和到期，覆盖 fetch 与 XHR，断言网站没有收到写请求。

## Chrome 扩展的助手通道与写请求判定（2026-11-29）

- **从这里读起**：`chrome/docs/changes/bridge/design.md`；通道在 `background/bridge-service.ts`，步骤循环在 `actuator-service.ts`，唯一判定入口在 `bridge-gate.ts`。
- **行为**：管理页名单非空且连上 omem 才登记和轮询。名单逐任务、逐请求检查；内容脚本执行点击、填写、预期和提取，MAIN fetch 借同源登录。领取和结果存在 session，worker 重启回报中断，不重做已执行步骤。
- **新标签页动作**：`runSteps` 创建目标页后继续执行原动作；只有 `open_tab` 只开页。`bridge-browser-commands.ts` 用真实扩展检查新后台页的输入值与提取数据、新前台页的点击结果。
- **元素预期失败**：`expect.appears` 保留执行器完整回复，只在 `missing` 时重试；歧义等明确错误经 `requireSuccess` 返回原因和候选，停止后续步骤。检查使用当前步骤的截止时间。
- **写请求**：任务运行及最后一步后的 2.5 秒内先 judge，再 Mock，最后录制和采样。pending 结束后带原 askId 复判；失联不发。登录接管期间本人可以操作；CDP 开启拒绝助手任务。
- **界面配合**：`shared/bridge-messages.ts` 给出状态、改名、任务控制、审批、提问上下文与广播。侧边栏提问已带 browser；「操作」页与管理页旧提示待界面任务接入。新增 idle 权限，alarms 原有。
- **正文续读**：每页同时受 `limit`（UTF-16 单位）和 200,000 个 UTF-8 字节的限制。扩展按实际返回的正文生成 `nextStart`，分页边界保留完整代理对。
