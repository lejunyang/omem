---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-11-30
---

## 遮盖字段所在父对象也转单次审批（2026-11-30）

HTTP 字段规则读取包含遮盖字段的父对象时，按信息缺失转单次审批。遮盖字段的子路径同样处理；数组其他元素、同级普通字段和名字相似的字段继续正常匹配。

从 `src/agents/operation-policy.ts` 的字段规则判定读起。`test/operation-policy.test.ts` 覆盖父子路径、数组与同级字段，`test/browser-bridge-gate.test.ts` 检查在场也转单次审批。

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
## 角色整个交给一个 AI 组，组里可以“额度充足才用”和“挑空位多的”（2026-11-30）

从 `src/agents/ai-policy.ts` 的 `profilesFor` 和 `roleGroupProfiles` 读起。`agents.roleGroups`（`src/core/config.ts`）把内置角色对到一个 AI 组：`runner.ts` 的 `resolveRunProfile` 在运行没点名 AI 时取组里现在第一个能用的（模型、强度按组里写的，不再套 `roleModels`），`failoverProfiles` 把组里其余能用的排在角色原来的备选前面；都用不了时照旧用角色自己的后端。组项新加 `quota: ok`（`src/core/ai-policy-schema.ts`）：只在 `quotaPressure` 读到额度且没有压力时可用，可用时排在其他项前面；组新加 `spread`：同样能用的几项按空位数（`limitOf - usedOf`）从多到少排。类别规则（`scopedProfiles`）和运行前选型（`choose-ai.ts`）也按组的 `spread` 排。测试在 `test/ai-policy.test.ts`。

## 启动时写强度的后端：检测结果里没列强度的模型照样可以指定强度（2026-11-30）

Codex 的适配器模型目录旧时，会列出新模型却不带思考强度（例如 OpenAI key 生成的 `codex@<编号>` 上的新模型）。原来交办校验（`src/agents/execution.ts` 的 `validateExecution`）把这种空列表当“这个模型没有强度”拒掉 `high`，运行时（`src/agents/acp.ts` 的 `openAcpOnce`）也不把强度写进启动配置，悄悄按默认强度跑。现在目录条目带 `launchConfig.effort` 的后端，空列表算“不知道”：校验放行，启动时照样写进去；列表里有别的强度而没有这一档时仍然拒绝。测试在 `test/execution.test.ts`。

## 停用后端，API key 的接入点逐个检查和指派角色（2026-11-30）

从 `src/agents/capacity.ts` 的 `disabledReason` 读起：`agents.disabled` 按来源（`codex` 含它的命令行后备，`key:<编号>`、`peer:<设备>:<agent>`）记本人停用的后端，可带 `until` 到时自动恢复；它进 `excluded` / `excludedReason`，自动选型、兜底链、角色默认和对话都跳过它，成员自己登录的同一后端不受影响。设置页在 `web/src/components/AiBackend.vue` 的“停用”小节，卡片头显示“已停用”。

API key 的“检查”（`src/server/http.ts` 的 `POST /api/ai/providers/:id/test`）改成试全部已填的模型 / 接入点，可带 `models` 只查几个（页面添加后立即查这一个），返回 `models[]` 逐个结果；`src/core/ai-keys.ts` 的 `noteModelAccess` 对列表里没有的模型也记下调用返回的名字。`web/src/components/AiModels.vue` 把接入点改成一行一个：能否调用、失败原因、单独检查，以及“用在哪些角色”。

## 工单跟进宿主边界与影子完整复查（2026-11-30）

从 `src/situations/escalations.ts` 的 executeStep、tickEscalations 和 `marks.ts` 的 readSituationReview 读起。升级外发前保存收件名单和等待期限，按已知跨应用身份匹配真人，避免同名误认；定时恢复查已采集的名单消息，接手人的非 @ 消息送回协助会话。安静检查排队后重读 quietUntil，避免同时有真人发言却提前收尾。

影子收尾先给 20 条材料，余下用处理运行独有的 read_situation_review 分页读全（每页最多 50，真人按时间和消息游标），保存原始引用。回归涵盖邀请返回前入群、重启消息补查、协助回流、安静期限竞态及超过 1000 条的影子材料。回复锚点限制在当轮接管消息，多条合并仍可各自回复。本机表隔离用完整和精简快照验证。接口与字段说明同步到 `docs/v2/situations.md`、`ticket-follow.md` 和工具说明；网页控件及真实群指令仍单独接入验收。

## 持续跟进影子回复和按单记录（2026-11-29）

从 `src/situations/marks.ts` 读起。reply=shadow 不发处理回复和首轮快速回复，保存内容、依据、时间和运行；收尾带影子和真人后答，用 mark_situation 判 correct/wrong/should-not-answer。宿主另记首次响应、升级步骤及结果、协助转换；处理者记业务归属和结局。

`GET /api/situations/:contextId/marks?from&to` 只有本人可读，最多 1000 条，按规则和时间索引读取。marks、升级等待和访客限额是本机表，快照不携带。回归在 `test/situation-marks.test.ts`，网页和统计页后续接入。

## 持续跟进按场景升级并转协助（2026-11-29）

从 `src/situations/escalations.ts` 读起。规则 knobs.escalations 定义场景、原因、角色、固定步骤和等待分钟数，处理者用 escalate_situation 交场景 id 和卡点。机器人按 command、invite、mention 顺序尝试，持久步骤和期限由既有检查接续，重启不重发结果不明的步骤。

找到接手对象后实例 mode 转 assist，之后的说明要求跟着对方查询，不主动下结论；update_situation 可恢复 lead。列表内邀请用机器人身份，列表外保留原批准路径。`test/situation-escalations.test.ts` 覆盖顺序、重启、失败通知和协助。

## 持续跟进接管绑定群的提问（2026-11-29）

从 `src/situations/chat.ts` 的 claimSituationQuestion 读起。本人建的规则打开 claimChat 后，绑定群内真人 @ 都进本人的实例会话，沿用档案和空间；本人是指令，其他人是材料。非成员和普通访客合用小时限额，超限静默，关闭后照旧。

回复锚点存在当轮消息上，lark_send 固定回复到该消息并 @ 提问人，不允许改发其他群或私聊。`test/situation-claim.test.ts` 覆盖入口、身份、限额和发送；新限额记录属于本机表。

## 持续跟进结束条件与安静期限（2026-11-29）

从 `src/situations/instances.ts` 的 endSituationSignal、queueClose 和 closeDueSituations 读起。绑定群的结束条件在规则开始判断前处理，不受开始条件约束，不交普通处理。endWhen 复用规则条件树；chat.event 提供 updated/disbanded，机器人订阅群变化入口。

quietDays 以群里最后真人说话续期，quiet_until 存在实例上，消息入库触发器和实时信号维护它；定时收尾用部分索引按到期取最多 30 条，机器人不续期。原窗口到期仍走相同收尾。回归在 `test/situation-instances.test.ts`。

## 持续跟进按规则配置容量和按群分次（2026-11-29）

从 `src/situations/instances.ts` 的 `makeInstance` 和 `routeSituation` 读起。每条规则在 knobs 里设 maxActive、maxPerDay、windowMinutes，默认沿用 3 / 12 / 240 分钟，宿主硬顶并发 50、每日 100。新信号按规则时长续窗；每日查询有条数上限。

instanceKey 设 chat 时，用 situation_active_chat 部分索引找绑定群的进行中实例，不走决策模型，没有就新建并自动绑定。未设保持原行为。保存接口在 `src/channels/listen-http.ts`，回归在 `test/situation-instances.test.ts`，网页待接入。

## 工作时间口径、公开节假日与用时接口（2026-11-29）

从 `src/core/config.ts` 的 workHours 设置、`src/core/work-hours.ts` 的 workedMs / breakdown 读起。默认值班和自然时间，多个工作时段扣掉休息，手动放假和调休覆盖订阅；时区与夏令时按实际 UTC 时段算。节假日按口径和年缓存，设置或刷新后作废，单次跨度最多 400 天。

`src/core/holidays.ts` 解析 holiday-cn、list、全天 ICS 和 Nager.Date，当年、下一年每日刷新到本机 holiday_days / holiday_fetches。请求复用 `src/agents/network-request.ts` 的 HTTP(S) 代理与 CONNECT，每次 15 秒、2 MB 上限，失败留上次结果和错误。

`src/core/work-hours-http.ts` 登记五个接口：口径与刷新状态、整份保存、手动刷新、预览和年度明细。读取及只读预览用助手设置读取能力，保存和刷新仅本人，普通设置保存同样不能绕过。字段和边界见 `docs/v2/ticket-follow.md` 第三节 8；`test/work-hours.test.ts` 用桩覆盖。数据库迁移保留 main 的节假日版本位置，跟进迁移接在其后；已有跟进分支库先补节假日表，再续迁移，`test/pull-complete.test.ts` 覆盖两边旧库和数据保留。网页、统计调用方和离线规则库在后续交办接入。

## 固定步骤回放恢复宿主实现范围（2026-11-29）

从 `src/agents/command-gate.ts` 的 `browserDecision` 读起。在场审批条件限定为 `action: approve` 且 `whenPresent: ask`；`log` 保持记录，在场默认放行，离场仍按默认审批。自动技能放行晚于普通规则的优先级保持。

撤除回放交办新增的网页开关、类型和保存字段，以及专用页面脚本；现有 scope 保存逻辑保留。回放交办只实现宿主能力，扩展与网页沿用各自交办的实现。`test/browser-replay-presence.test.ts` 经假扩展领取宿主任务后验证通用拒绝及在场 approve/log 行为。

## 通知撤回固定步骤升级可恢复普通历史附件（2026-11-29）

从 `src/agents/behavior-changes.ts` 的文件恢复读起。撤回文件包含 `browser/steps.json` 时，恢复后的有效步骤同步写接口授权；恢复的是普通历史附件时按无有效清单清理授权和未回答卡片，原文件字节完整保留，通知正常报告撤回成功。只撤回正文仍保留接口确认和授权。

回归在 `test/browser-replay-undo.test.ts`，覆盖普通 JSON、非 JSON 和非 UTF-8 历史附件升级、批准、撤回后的文件、授权、卡片与通知结果。

## 自动技能放行晚于普通操作规则（2026-11-29）

从 `src/agents/operation-policy.ts` 的 `decide` 读起。自动生成的 `browser-skill/` 放行规则最后参与判定，普通规则之间保留保存顺序。先批准技能、后加到列表末尾的通用拒绝和“在场也要问”仍生效。

回归在 `test/browser-replay-rule-order.test.ts`，经过批准技能、设置整表保存及请求判定。

## 通知撤回技能后同步接口授权（2026-11-29）

从 `src/agents/behavior-changes.ts` 的文件恢复读起。通知里撤回技能改动时，恢复全部文件；撤回清单包含 browser/steps.json 时调用浏览器授权同步，按恢复后的 writes 撤销移除的接口，保留有效授权。技能或步骤附件消失时清理规则和待确认卡；恢复未批准的接口重新确认。只撤回正文不重发清单，也不改变授权。

`test/browser-replay-undo.test.ts` 用同一录制和假扩展验证：旧步骤发 POST、更新加入清单并批准、通知撤回、新开同名回放返回 pending。也覆盖撤回创建、旧清单授权保留和过期卡取消。

## 技能编辑保留仍被清单覆盖的具体路径授权（2026-11-29）

从 `src/remote/browser-skill-rules.ts` 的授权清理读起。清单确认的接口模式与逐次审批记住的具体路径分开核对。具体路径仍被同方法、同主机的 writes 模式覆盖时保留；只改步骤说明不会撤销同一订单的授权。移除接口或收窄到不再覆盖该路径时清理。

`test/browser-replay-rules.test.ts` 覆盖真实逐次审批、修改说明、移除接口及含正则特殊字符的路径。接口模式不按具体路径解释。

## 旧设置草稿保持浏览器授权撤销结果（2026-11-29）

从 `src/server/http.ts` 的操作规则整表保存入口读起。宿主签发的 `browser-skill/`、`browser/` 授权 ID 在当前规则里已不存在时，从提交列表中跳过；仍存在的规则继续保留旧页面省略的技能范围。

`test/browser-replay-rules.test.ts` 覆盖先读取规则、再删除技能或步骤文件或清空 writes、最后保存旧负载。无关规则正常保存，临场和原技能的离场请求继续审批。

## 表单提交草稿关联实际动作（2026-11-29）

从 `src/remote/recording-submissions.ts` 和 `recording-worker.ts` 读起。宿主把同页同框架、一秒内且 CSS 可确认同一表单的 submit 关联到提交按钮点击或回车。草稿移除重复 submit，保留真实按钮或回车动作；保存时提交请求认可这个动作的 sourceStep。

无法可靠关联的 submit 列为未转换，不生成点击表单。回归在 `test/browser-replay-submissions.test.ts`，覆盖草稿、删冗余步骤后保存、虚构写接口及无法关联的记录。

## 固定浏览器技能步骤与回放范围（2026-11-29）

从 `src/remote/browser-steps.ts`、`browser-replay.ts` 和 `browser-skill-rules.ts` 读起。固定流程可以带 `browser/steps.json`，最多 200 步、256K 字符。扩展录制的 replay 读法返回草稿和变量线索。save_skill 核对步骤编号、定位、受保护输入与写接口出处。其余技能继续按 Markdown 做法由助手操作。

`browser_replay` 替换输入、按步骤 id 续放，派独立 replay 任务。回放协议要求扩展逐步核对预期，停下时返回页面文字、原因和候选。宿主补步骤信息和接手提示。未批准写请求仍走审批及 browser_wait，原任务不因审批暂停而结束。

技能写接口经本人确认后生成 scope.skill 范围的放行规则。判定从宿主已领取任务取技能名，browser_act、其他技能和扩展谎报的名字不命中。删技能或步骤文件清理授权，变更 writes 保留仍有效的接口并重新确认新增项。旧设置页省略技能范围时，宿主保存接口保留已有范围。

扩展任务、逐步结果和停止现场协议在 `docs/v2/browser-extension.md` 第三节。自动验证使用 `test/browser-replay*.test.ts` 的假扩展，扩展回放任务类型与侧栏待接。

## 成员借用本人登录时的命令和登录引导（2026-11-29）

- **沙箱里借用本人 AI 登录的成员运行**：后端不能按成员隔离（这一轮借本人的 AI 登录、在本人沙箱里跑）时，带登录的命令只能经执行器，执行器要求命令身份和运行身份一致，声明为只读的命令一直被拒（d42 起）。现在打开“本人的登录兜底”时，宿主用本人的登录跑完再交回（`credentialExecution` 的 `executor` 参数，即垫片要了执行器流）；其余命令的拒绝原因说清是“借的只是 AI 登录”（`command-executor.ts`）。
- **本人的登录也没权限**：兜底跑出来是 denied 时，把申请链接发给发起人（`inviteCredential` 的 `ownerDenied`，他没登录时说明登录链接另发），运行事件里的说明告诉 Agent 要把没查到的和要申请什么告诉对方。
- **提醒成员登录自己的 AI 账号**：`recordIsolation` 遇到成员借用本人登录的后端时调 `remindOwnAiLogin`（每人每个后端每天一次）：插件凭据供给这个后端的，直接发起那份凭据的登录；否则通知指到 账号 → 我的 AI 账号（kv 键 `ai-login-reminded:<成员>:<后端>`）。
- **测试**：`credential-execution.test.ts` 两条（沙箱运行兜底、本人也没权限），`agent-accounts.test.ts` 一条（提醒每天一次、本人和已登录的不提醒）。

## Chrome 扩展的 Mock 新界面（2026-11-29）

- **侧边栏「Mock」页**（`chrome/src/sidepanel/MockPanel.vue`，页面 id `mock`）：这个标签页的总开关、用哪个集、复制复现链接；场景卡（场景、维度胶囊、开关胶囊、流程小段、临时覆盖）、命中记录、“把这一页现在的接口存成一个场景”（`MockSampleCard.vue`，存进当前集或新建集）；底部“和助手说”（`use-mock-assist.ts`：按集分对话，提议经后台转来的 `omem-mock:changed` 事件认出，改动卡的试试 / 存下来 / 不要，409 让助手在新版本上重交）。页面看得见时开采样。
- **DevTools「Mock」页**（`chrome/src/panel/components/mock/`、`use-mock-editor.ts`）替掉旧的 `MockManagerPanel`：接口 → 变体 → 变体编辑三列（固定返回、透传后改带真实响应的差异预览、脚本）、维度表、开关、流程、场景、历史；草稿按集留在面板里，保存带 baseRevision，409 后 `rebaseDraft` 重新套。网络页右键“加到 Mock 集”。
- **popup** 的 Mock 一行加场景下拉；**管理页**加「Mock 集」（`options/MockSetsSection.vue`，导入校验、导出、删除、本地集存到 omem），后台新消息 `omem-mock:library`（`background/mock-library-service.ts`，`MockSync.listAll`、`MockCache.all`）。
- **共用**：`chrome/src/shared/use-mock-tab.ts`（三处读同一份标签页状态）、`shared/mock-view.ts`（纯函数，测试 `mock-view.test.ts`）；`shared/mock-connection.ts` 的 `mockEventBus` 让扩展页面收到 run 事件。
- **删掉的**：旧编辑器和 `use-mock-context.ts`、面板上下文里的旧规则、后台的 `omem-mock:sync-rules` / `omem-mock:disable` 和 CDP 里的旧分支、`omem.mockRules` / `omem.mockGroups`（安装或更新时删）；随后也删了页面钩子和桥里读旧键的分支（`inject/page-hook.ts`、`hook-xhr.ts`、`hook-request.ts`、`page-bridge.ts`）和 `shared/mock-rules.ts`、`mock-response.ts`。
- **测试和截图**：e2e `mock-ui.e2e.test.ts`（侧边栏连真实 omem，提议经 `propose_mock_change` 工具接口交；管理页导入导出）、`panel-mock.e2e.test.ts`（编辑、保存、冲突、回退）、`popup.e2e.test.ts`（场景下拉）；「选择」和录制的 e2e 改用本地集做固定响应（`e2e/mock-local-set.ts`）。截图在 `chrome/scripts/shots-mock.mjs`，溢出检查严格。设计说明 `chrome/docs/changes/surfaces/design.md` 第 11.10 节。

## Chrome 扩展「盯住」的界面（2026-11-29）

- **入口**：「选择」工具条上「记下」前面的「盯住这里」（`chrome/src/inject/pick-overlay.ts`）：选中一个元素，或框了一块且能落到包住它、又不比它大太多的元素上（`overlay-place.ts` 的 `pickRegionCandidate`）。点了在样式卡的位置出表单（`inject/watch-form.ts`、`watch-form-style.ts`）：要盯的是什么（元素名字，太长用所在标题）、变成什么样叫我（必填，三个例子）、间隔（5 / 20 / 60 / 自定）、没开着时（后台打开 / 跳过）。打开前问后台 `omem-watch:prepare`：没连 omem、满 20 个、站点没授权、定位不唯一时直接说并给出路（打开管理页、去侧边栏授权或管理）；归一化后字太少、全是时间时提醒（`shared/watch-view.ts` 的 `watchWeakness`）。表单开着时「选择」的悬停和快捷键停掉，Esc 收起表单；`onKey` 改成看 `composedPath()[0]`，Shadow DOM 里的输入框打字不再触发快捷键。
- **后台加的消息**（`shared/watch-messages.ts`、`background/watch-service.ts`）：内容脚本发的 `omem-watch:prepare`、`create-here`（地址和标签页取 `sender.tab`）、`relocate`（失效后换定位、重读基线、同一 id 重新登记、补报 `ok`，只认原页面）、`open-side`（打开侧边栏「盯住」页，`focus` 定位一条、`grant` 请侧边栏授权站点，写 session 的 `omem.watch.request`）、`open-admin`。`omem-pick:start` 可带 `relocate: { id, label }`，工具条上的按钮变成「换成这一块」。原有消息的语义没改。
- **侧边栏「盯住」页**：`sidepanel/WatchPanel.vue`、`WatchItem.vue`、`use-watch.ts`，页面 id `watch`（常驻，排在「诊断」之后）。这一页上的 / 别的页面；立刻看一次、暂停继续、就地改、删（`confirmDialog`）、在页面上看（别的页面先打开）、「规则」链到 `#/rules?id=`；变化按词比对一行摘要，展开 `UiDiff`；失效的虚线框和「重新选一块」，没权限的「授权这个站点」；导航角标：失效、没权限的提醒色数字，否则这一页上有任务时一个蓝点。
- **页面上的标记**：`background/watch-marks.ts` + `inject/watch-marks.ts`（宿主 `omem-watch-marks`），侧边栏的「盯住」页经 `omem-watch:marks` 端口报窗口，后台在那个窗口当前网页上用 `markRegion` 画虚线框和胶囊（标签 + 状态点，`markRegion` 加了 `dot`、`onClick`、`title` 选项）；端口断了就撤。管理页「这一页、诊断和盯住」（原「这一页和诊断」）的 `omem.watch.overlay` 打开后侧边栏关着也画。标记 `data-capture="hide"`，任何截图都不带。
- **「这一页」和 popup**：`shared/page-context.ts` 认得 `watches` 组（`type: "watch"`，链到规则页），但不算进原件 / Wiki / 技能的计数；那一行另写“N 盯住”、单子最后一组可暂停和跳转（`sidepanel/use-here-watches.ts`）；popup 的“盯住 N”（`popup/use-popup-page.ts`），“omem 里有 N 项”不再算盯住组。数以本地为准，omem 返回的本地没有的再加上（`hereWatchCount`）。
- **验证**：e2e `chrome/e2e/watch-ui.e2e.test.ts`（假 omem），单元测试 `watch-view.test.ts`、`watch-service.test.ts`、`page-context.test.ts`、`overlay-place.test.ts`；`here.e2e.test.ts` 的期望改成认得盯住组。截图 `overlay-watch-*`、`side-watch-*`、`side-here-watch-*`。

## Chrome 扩展的页面浮层、录制控制条和居中模拟器（2026-11-29）

- **浮层小库**：`chrome/src/inject/overlay-kit.ts`，注入网页的界面都用它：`omem-` 开头的宿主（行内 `all: initial`）加 open 的 Shadow DOM（e2e 能找到里面的按钮，按钮只认 `isTrusted` 的点击）；token 构建时从 `shared/ui/tokens.css` 以 `?raw` 读进来、`:root` 换成 `:host`（`overlay-tokens.ts`），深浅跟着系统；`hideForCapture` 截图前把同一页上所有浮层的 `data-capture="hide"` 藏起来、`data-capture="mark"` 按需留下；`isOverlayNode` 让录制和「选择」认出浮层，点在上面的不记、不拦；`follow`、`highlightElement`（高亮一个元素配一句话）、`markRegion`（虚线框加小胶囊）给以后的“助手在操作”“盯住”用；摆放的纯函数 `overlay-place.ts`（单元测试）。演示页 `chrome/src/overlay-demo.html`（假的商家后台，`?bg=dark`、`?agent=1`），不打进扩展。
- **「选择」的浮层**：照稿子 overlay-pick 重画（`pick-overlay.ts`、`pick-overlay-style.ts`）：工具条（方式分段、自己画的「标注」勾选、「记下 Enter」、侧边栏、×）、底部按状态换的快捷键提示、选中元素的蓝框和等宽标签、加选的虚线框和序号、红色虚线和“N px”、样式卡和“已记下 #N”。键盘和功能不变。
- **录制时的浮层**：`recorder.ts`、`recorder-style.ts`：网页右下角的控制条（计时、步数、「加标记」「停止」）和四周 1.5px 的红框；控制条上加标记是就地指元素、弹小框写说明，直接发 `omem-record:mark`（侧边栏发起的仍转给侧边栏）；停止后一句“录制已停止 · 去侧边栏整理”。步骤序号气泡不做。设置 `omem.record.overlay`（`chrome/src/shared/record-overlay.ts`，管理页「其他」两个开关）。
- **后台只加不改**（`chrome/src/background/recording-service.ts`）：`omem-record:page-state`（在不在录、开始时间、几步）；录制状态变了把同样的东西推给被录的标签页（`omem-record:page-state-changed`，和通知侧边栏同一个 300 毫秒合并）；`shoot()` 截图前后发 `omem-record:capture` 让页面藏好控制条和红框（页面等两帧才回，丢了 2 秒后自己放回）。
- **收尾**：居中模拟器（`chrome/src/simulator/`）换成新组件、不再引 `panel.css`；侧边栏「选择」页的删除和清空、「录制」页的删步骤和放弃改成 `confirmDialog`；`UiInput` 的 class 和 style 落在外层的 span（筛选方案的 `net-preset-query` 在窄面板里的跨列以前没生效，现在生效）。`formatElapsed` 侧边栏和控制条共用。
- **测试和截图**：e2e `chrome/e2e/record-overlay.e2e.test.ts`（控制条、计时、在扩展页里解开步骤截图量像素、点控制条不算一步、加标记、停止、开关关掉）；`pick-and-hook` 多查浮层的 token 和底部提示；`admin` 多查 `omem.record.overlay`；`device-simulator` 方向改点分段。`chrome/scripts/shots.mjs` 加 `overlay-*`（浅色、深色网页各一组）、`simulator`、`side-pick-*-confirm`。

## 「盯住」读页满载时也补发离线报告（2026-11-29）

- 每轮最多读取三项任务。补发待发的状态和变化独立于读页名额，失效或暂停的任务也会补发。
- 从 `chrome/src/background/watch-checks.ts` 的 `selectWatchBatch` 读起。满载恢复连接的回归用例在 `watch-service.test.ts`。

## Chrome 扩展可定时检查选中的区域（2026-11-29）

- 扩展后台保存「盯住」任务并定时检查。页面关闭后可跳过或后台打开，变化交给 omem 的规则。每项离线保留最新变化；连续三次定位不到后停止检查。
- 从 `chrome/src/background/watch-service.ts` 读起。HTTP 契约在 `watch-omem.ts`，界面协议在 `chrome/src/shared/watch-messages.ts`，浏览器验收见 `chrome/e2e/watch.e2e.test.ts`。侧边栏、选择入口和常驻标记待接。

## 规则合并触发保留网页变化全文（2026-11-29）

- **材料保存**：从 `src/rules/actions.ts` 的触发登记读起。触发记录保留最多 600 字符的展示摘要，同时保存与新建助手任务相同的事件材料；网页变化的新旧文字各最多 8000 字符，包含外来材料标记和原文换行。
- **统一读取**：`src/agents/steer.ts` 的 `triggerNote` 同时供 `jobs.ts` 的排队启动和当前运行的追加读取使用，合并回复与分别回复都能拿到后续变化正文。升级前的旧排队记录继续读已有摘要。
- **回归**：`test/browser-watches.test.ts` 用模型、运行桩覆盖排队合并、分别回复及运行中接收多次追加，检查长正文末尾；接口和事件字段沿用原约定。

## 浏览器盯住区域的登记、变化事件与规则（2026-11-29）

- **登记与权限**：从 `src/browser/watches.ts`、`src/browser/http.ts` 读起。六个接口只给本人，按用户和空间登记，每人最多 50 条；同 id 更新，URL 经 `redactUrl` 遮盖，列表仅取基线前 200 字符。迁移追加在 `src/core/db.ts` 末尾；登记属于设备连接，列入本机表清单。
- **规则与事件**：创建时用 `saveRule` 直接建启用的 `code+ai` 规则，`omem.watchId equals` 先筛，再沿用默认 `judgeWith` 判断。`src/rules/types.ts`、`conditions.ts` 增加字段，`omem-events.ts` 按新文字哈希去重；`compile.ts` 将新旧文字标成外来材料，模型和助手可读全文，通知和日志截短。改任务保留本人改的规则动作与启停，删任务连同规则；独立停用或删除规则时任务显示“规则已停”。
- **页面上下文**：`src/search/browser-context.ts` 在 GET 与原 POST 的最后追加 `watches` 组，最多五条，含标签、状态、暂停、上次变化、空间和规则 id；只给本人，不把基线或条件带进上下文。查询走用户与地址索引，列表联查规则状态，不逐行查规则。
- **对接**：接口、状态、ISO 时间、完整事件字段见 `docs/v2/browser-extension.md` 第五节；回归在 `test/browser-watches.test.ts`，模型用桩。

## 名单内的飞书网页按通用写请求规则审批（2026-11-29）

从 `src/remote/browser-bridge-gate.ts` 的 `judgeBrowser` 读起。本人将飞书主机加入扩展名单后，可以用网页登录操作。宿主按通用规则处理写请求，主机设为“在场也要问”时也会向在场的本人发审批卡片。扩展从 watch 读取操作规则和写方法。

## 保存其他操作规则时保留在场审批（2026-11-29）

从 `src/server/http.ts` 的操作规则 PUT 接口读起。旧客户端保存整份规则时，已有 HTTP 规则保留“在场也要问”。客户端可显式传 `whenPresent: "default"` 恢复默认。

## 提问标签页导航后的默认目标（2026-11-29）

从 `src/remote/browser-tools.ts` 的 `perform` 读起。助手省略地址时，宿主按提问的浏览器和标签页编号查当前站点；跳到另一允许站点后可以直接继续读页或发同源请求。

## 浏览器审批后的执行结果（2026-11-29）

从 `src/remote/browser-bridge.ts` 的 `hold` 和 `wait` 读起。首次挂起交回审批号与任务号。扩展执行后，同一轮助手用任务号领取最终响应、后续步骤或失败原因；结束运行时清理。
## Chrome 扩展的「诊断」页和管理页（2026-11-29）

- **诊断页**：侧边栏第三页（id `diagnostic`，`chrome/src/sidepanel/DiagnosticPanel.vue`、`use-diagnostic.ts`）跟着当前标签页，导航角标是这一页攒的条数；同一处报错合成一条带 ×N，点开看调用栈和出错处前后几行，条目可去掉、撤销，发送时重取快照（含截图）再剔掉去掉的。纯函数在 `chrome/src/shared/diagnostic-view.ts`。后台补了两处：摘要带 `siteGranted`，`omem-diag:snapshot` 可带 `screenshot: false`（列条目时不占截图配额）。
- **发送共用**：「选择」「诊断」两页的发送和发送后的显示抽成 `chrome/src/sidepanel/use-clip-send.ts`、`SendResult.vue`。
- **管理页**：`chrome/src/options/`（manifest 的 `options_page`）：omem 连接（从侧边栏搬来，侧边栏只留快速切换 `ConnectionMenu.vue` 和齿轮）、允许助手使用的站点（`omem.assistant.sites`，主机模式，校验在 `chrome/src/shared/host-patterns.ts`；助手操作浏览器上线前没有功能读它）、这一页和诊断（`omem.here.settings`：侧边栏关着也查并在图标上按标签页标数、排除的站点、搜索结果页不查，后台 `context-service.ts` 读；console 采集）、其他（CDP 增强、快捷键、版本）。
- **合 main 之后**：管理页的设置行换成 `chrome/src/shared/ui/UiSetRow.vue`（加了 `bare`、`wrap` 两个默认关的选项）；诊断的失败请求不记浏览器自己的 `/favicon.ico`，每条带发生时的页面地址 `page`（发给 omem 前去掉），同标签页同源换页后上一页的折成一组；“侧边栏关着也查”在录制中不标数（REC 优先）。popup 和 DevTools 面板的「管理页」入口、报错胶囊在 `admin.e2e.test.ts` 里点过。
- **测试和截图**：e2e `chrome/e2e/diagnostic-panel.e2e.test.ts`、`admin.e2e.test.ts` 起真实 omem；原来经侧边栏连接 omem 的用例改经管理页（`e2e/admin-browser-commands.ts` 的 `connectViaAdmin`）。`chrome/scripts/shots.mjs` 加诊断页三种状态和管理页各类。和稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 11 节。

## Chrome popup 可暂停当前标签页的 Mock（2026-11-29）

`chrome/src/popup/use-mock-switch.ts` 经 `omem-mock:command` 读写标签页总开关。关闭时暂停 Mock 集和旧规则，打开后继续使用已有规则和场景。新标签页沿用引擎的同站点继承设置。

## Mock 异步脚本回包前可以取消请求（2026-11-29）

从 `chrome/src/inject/hook-mock-engine.ts` 读响应处理的取消边界。页面钩子解除脚本回调和超时定时器，fetch 随即以调用方的原因拒绝。沙箱稍后交回的结果不参与命中和流程流转。

## 取消或超时的延迟 Mock 保持原流程状态（2026-11-29）

从 `chrome/src/inject/hook-mock-engine.ts` 和 `chrome/src/background/mock-cdp.ts` 读命中上报。fetch 取消和 XHR 终止或超时都保留已有流程及记值，成功交付的响应才触发流转。

## DevTools 和录制同时开启时保留补丁响应（2026-11-29）

`chrome/src/shared/recording.ts` 合并同一请求时优先保留页面收到的 Mock 正文、来源和截断标记。普通请求仍优先采用 HAR 正文。

## Chrome 扩展可在保存前试用提议新增的场景和变体（2026-11-29）

从 `chrome/src/background/mock-tab-service.ts` 读本标签页的集。试用时，场景列表、详情、选择校验和请求编译都读取提议内容。预留集可以直接试，结束后恢复原组合。两条执行路径见 `chrome/e2e/mock-trial.e2e.test.ts`。

## Chrome 扩展执行 omem 的 Mock 集（2026-11-29）

扩展按接口选择变体，授权站点用页面钩子执行，开启 CDP 后改由 Fetch 域接管。同一标签页可切换场景、推进流程、试用提议和采样。复现链接按页面主机与当前连接校验集的可读性。

从 `chrome/src/shared/mock-messages.ts` 读界面契约，`mock-compile.ts` 读选择顺序，`chrome/src/background/mock-sync-service.ts` 读版本和缓存。两条路径及旧规则共存的验证见 `chrome/docs/changes/mock-sets/design.md` 和 `chrome/e2e/mock-sets.e2e.test.ts`。

## Chrome 扩展的 popup 重写、DevTools 面板的新外壳（2026-11-29）

- **popup**：`chrome/src/popup/` 重写，宽 360，只有状态和开关：连接（沿用侧边栏的 `use-omem.ts`）、这一页的报错数（`omem-diag:summary`，点了经 `omem-side:open` 打开侧边栏的 `diagnostic` 页）和“omem 里有 N 项”（只读 `chrome.storage.session` 的「这一页」缓存，不触发查询）、选择四种方式、录制（录制中显示计时和停止）、Mock 总开关、登录态切换（`PopupLoginState.vue`，切换后提示刷新）、设备模拟、CDP 增强。不再引 `panel.css`；`popup.html` 补了 doctype。
- **DevTools 面板**：左栏导航 `panel/components/PanelNav.vue`（网络、Mock、登录态、设备模拟、资源搜索，底部 CDP 增强，manifest 有 options 页时显示管理页入口）；网络页拆成 `NetworkPage.vue`，工具条收进“更多”，详情节标题改中文，删除筛选方案用 `confirmDialog`；登录态（`UserStatePanel.vue`，纯函数 `panel/login-state-view.ts`）和设备模拟从 `shared/components/` 挪到 `panel/components/` 并换新组件。Mock 页是原来的 `MockManagerPanel` 原样放进来（`canCloseMockManager` 改 false）。
- **样式**：面板先引 `shared/ui/base.css`，版式在 `panel/panel-pages.css`；`panel.css` 去掉 `:root` 别名和不再用的规则，剩下的分四块标明谁在用（Mock 页、居中模拟器、资源搜索布局、请求表和详情）。居中模拟器也改为先引 `base.css`。
- **检查**：`scripts/overflow-check.ts` 修了漏报：没有 doctype 的页面在 quirks 模式下 `body.clientWidth` 是视口宽，比视口宽的 body 看起来像在视口边上裁掉，什么都不报。`chrome/scripts/shots.mjs` 加 popup（在线、切换登录态、没连上且在录）和面板各页，溢出检查改严格，只有 Mock 页只报告。e2e 新增 `popup.e2e.test.ts`，`e2e/panel-page.ts` 给真实扩展里的 `panel.html` 补 `chrome.devtools` 替身；原来三个 popup 的 e2e 改名为 `panel-mock`、`panel-user-state`、`panel-device-emulation`。设计与稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 11 节。

## Chrome 扩展的组件、侧边栏的新壳和「这一页」（2026-11-29）

- **组件**：`chrome/src/shared/ui/` 一套组件（按钮、输入、下拉、勾选和开关、分段、页签、胶囊、角标、提示条、对话框、空状态、骨架、列表行、代码块、差异块、单子），token 在 `tokens.css`，和 `web/src/styles.css` 同名同值，`tokens.test.ts` 比对两边。有逻辑的部分（键盘移动、弹层位置、胶囊规则、JSON 着色、差异折叠、对话框还焦点）是纯函数，配单元测试。组件一览 `chrome/src/ui-gallery.html` 不打进扩展。
- **侧边栏**：不再引 `panel.css`。壳从上到下是连接行（空间是行内下拉，「演示」按钮挪到这里）、演示横幅、「这一页」、六格导航（`SideNav.vue`，不到六页按六格宽度靠左排）、当前页；「选择」「录制」两页和连接管理换成新组件，原生控件清零，输入框和按钮固定在底部。
- **这一页**：侧边栏开着时经长连接 `omem-here:side` 告诉后台窗口和连接，`background/context-service.ts` 在当前网页停留 3 秒后查 `POST /api/browser/context`，规范化地址 15 分钟缓存在 `chrome.storage.session`。纯函数在 `shared/page-context.ts`；e2e `chrome/e2e/here.e2e.test.ts` 用假 omem。
- **截图**：`chrome/scripts/shots.mjs` 起假 omem、在 e2e 测试页上真的选元素和录制，截侧边栏 320 / 400 宽各状态和组件一览，用 `scripts/overflow-check.ts` 检查溢出，有就失败（`--report-only` 只报告）。设计和与稿子的出入见 `chrome/docs/changes/surfaces/design.md` 第 10、11 节。

## 本人浏览器的服务端通道与审批（2026-11-29）

- **运行与工具**：从 `src/remote/browser-bridge.ts` 看轮询、按页排队与运行取消。`browser-tools.ts` 将本轮提问的标签页作为默认目标。
- **写请求**：从 `browser-bridge-gate.ts` 看在场心跳和审计。审批使用原有操作规则与卡片，按 askId 核销。扩展所需字段在 `docs/v2/browser-extension.md` 第三节。

## Chrome 录制补采状态回包前的首屏 fetch（2026-11-29）

- **修复**：fetch 在新文档状态待确认时也保留正文。fetch / XHR 共用握手队列和录制区间筛选，确认开启才上报，关闭、超时和停止统一清理。
- **上限**：队列合计最多 128 项、等待五秒。fetch 每份预留现有 512 KiB 读取上限，预算合计 4 MiB，最多八份；立即限量读克隆并暂存最多 32K 字符，避免未读 tee 随原响应消费持续积压。XHR 只保留引用和监听。确认关闭后不再 clone。
- **入口**：从 `chrome/src/inject/hook-bodies.ts` 的共用队列读起，边界测试在 `hook-bodies.test.ts`。已开页面的开始消息等桥同步完成；新标签页首屏走同一握手；worker 先恢复持久状态再处理第一条请求。浏览器回归记录见 `chrome/docs/changes/bootstrap-devtools-panel/validation.md`。
- **验证**：无头 Chromium 录制文件连续十次通过，每次 2 项；共用钩子和登录态五文件 17 项通过。驱动等待关闭回包、请求合并和 worker 状态事件；worker 恢复由第一条页面请求触发。驱动在 `chrome/e2e/record-body-browser-commands.ts`，`chrome/scripts/run-e2e.mjs` 支持从仓库根调用。

## Chrome 录制补采开关回包前发出的首屏 XHR（2026-11-29）

- **行为**：区分新文档的状态待确认与后台已确认关闭。XHR 在状态待确认时保留有界元信息及完成监听，确认开启后只采当前连续录制区间内的请求，确认关闭或停止时清理；明确未录时不安装监听。待确认时每页最多跟踪 128 个 XHR，超过五秒清理，不延迟页面请求。
- **区间**：`omem-record:hook-state` 增加 `since`，接着录时更新起点，存入本地录制的 `bodyStartedAt`，worker 重醒后恢复；旧录制沿用 `startedAt`。
- **入口**：从 `chrome/src/inject/hook-bodies.ts` 读起，再看 `page-bridge.ts`、`shared/page-hook-protocol.ts`、`background/recording-service.ts`。单元测试覆盖回包在 send 之后、loadend 前后，以及关闭、区间筛选、数量上限、超时和停止清理；`chrome/e2e/record.e2e.test.ts` 覆盖导航和子标签页解析 HTML 时立即发出的 XHR。
