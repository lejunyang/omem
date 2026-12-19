# 渠道配置：逐处清点、契约和 L1 拆分计划

这份清点以 `scripts/structure-inventory.ts` 的 `channelConfig` 判定为准：渠道适配目录之外，只要成员访问名为 `lark`，接收者是 `config` 或某对象的 `.config`，文件就进清单。当前基线是 30 个文件；源码有 55 个直接命中行，另有 3 个同文件内的别名读写位置。

目标是把渠道外读取降到 0，再把飞书 schema 移进模块。`config.lark` 在飞书适配内部会改成 `moduleConfig(app, "lark", larkConfigSchema)`；适配内部读取不属于这条守卫，但属于最后移 schema 的前置工作。

## 一、现状

### 1.1 分类和缺省语义

| 类别 | 含义 | 迁移原则 |
| --- | --- | --- |
| A | 只判断飞书有没有打开、有没有主应用 | 用 `moduleEnabled("lark")` 和 `channelOf(app, "lark")`；需要发给某人时直接用 `reach` |
| B | 飞书行为开关被业务层读取 | 逻辑属于环节的，扩展环节契约；逻辑属于飞书的，搬进适配 |
| C | 主体、凭据、代发标记、审批或安全边界 | 单独交给 Claude Opus；业务层只取语义结果，不暴露原配置值 |
| D | 机器人目录、应用身份比较、深链等其它飞书数据 | 优先由渠道实例或已有环节扩展点回答；设置和安装仍由组装层调用模块配置 |

今天关闭 `lark` 模块不会改变配置解析。没有写 `lark` 段时，核心 schema 仍补出 `enabled=false`、`webApp=false`、`appId=undefined`、`bots=[]`、`watchPrefilter=true`、`capture.mode="subscribed"`、`capture.space="personal"`、`guests.fullAccess=false` 和命令代发的缺省署名。显式配置过的值在模块关闭后也仍会被下表的业务代码读到。

### 1.2 逐处清单

“关闭后”指改成契约且 `lark` 模块关闭后的推荐结果。标为“变化”的项目在 1.4 节集中说明。

| # | 文件、函数和大致行 | 读取的键和当前用途 | 类 | 去处；关闭后 |
| ---: | --- | --- | :---: | --- |
| 1 | `src/adapters/backends/doubao/doubao-auth.ts` `doubaoTokenSource` 约 9–24 行 | `appId`：把成员的飞书连接限制到主机器人应用；缺省无应用时不选连接 | C | B14 提供“这个连接能否给豆包用”的语义接口；关闭后不选飞书连接 |
| 2 | `src/adapters/channels/lark/messages/doubao-send.ts` `doubaoSelfTest` 约 200–207 行 | `commands.signature`：测试代发消息末尾加署名；缺省为 schema 的代发说明 | C | 文件已在飞书适配内；L1c-3 改用 `larkConfig`。关闭后没有这项自测 |
| 3 | `src/adapters/backends/doubao/doubao.ts` `doubaoApps` 约 772–779 行 | `appId`、`appSecretEnv`：把主机器人应用和凭据列成可授权的豆包应用；两者缺一就只列密钥文件中的其它应用 | C | B14 让飞书提供可授权应用，豆包不接收整个 `Config`；关闭后不提供飞书应用 |
| 4 | `src/app/http/runs.ts` `registerRunRoutes` 的 `/api/assistants` 约 29–33 行 | `enabled`：返回 `larkEnabled`；缺省 `false` | A | `channelOf(app, "lark") !== null`，或由助手目录返回 `available`；关闭后 `false` |
| 5 | `src/app/http/settings.ts` `registerSettingsRoutes` 约 109、192–207 行 | 109 行的启动项比较读 `enabled/appId/appSecretEnv/bots`，决定保存后是否提示重启；`/api/commands` 读 `commands.enabled/ai/group` 给本人显示私聊指令设置 | A/B/C/D | 都归 L1b-9：启动项由飞书模块报告，命令设置搬进模块接口。关闭后核心接口不返回 `privateChat`，**变化** |
| 6 | `src/app/setup/channels.ts` `setupLarkBot` 约 26–81 行 | 先取整个 `lark`；实际读写 `appId`、`appSecretEnv`、`ownerOpenId`，绑定主机器人和主体 | C/D | 安装向导在确认模块启用后用 `moduleConfig`；关闭时不进入飞书向导 |
| 7 | 同文件 `setupMoreLarkBots` 约 86–110 行 | 先取整个 `lark`；读写 `bots`，保存额外机器人应用、回答者和主体 | C/D | 同上；机器人目录由飞书模块配置拥有 |
| 8 | 同文件 `setupChannelsSection` 约 114–166 行 | 119 行读 `appId/appSecretEnv` 显示绑定状态；123、128、131 行读写 `enabled`；146 行起读写整个 `capture` | A/B/C | 组装层只列启用的模块；飞书子向导拿模块配置。关闭时不显示、不解析该段，**变化** |
| 9 | 同文件 `ensurePersonalLogin` 约 181–210 行 | 188–189 行读 `appId/appSecretEnv` 给个人登录复用应用；207 行读写 `appId/ownerOpenId` 补主体 | C | 仍在飞书子向导，经模块配置；关闭时不执行 |
| 10 | `src/context/items/pending.ts` `pendingView` 约 177–193 行 | `appId`：有主应用时把草稿入口做成飞书机器人深链，否则回网页 | D | 飞书主实例的 `botLink()`；没有主实例或不能生成时回 `#/work`。模块关闭后的变化见 1.4 |
| 11 | `src/context/sources/people-work.ts` `ownerSubject` 约 44–50 行 | `ownerOpenId`：夜间记录还没写 `profile_owner_id` 时兜底认主人；缺省返回 `null` | C | `kv` 仍优先，缺少时取 `StoredChannelSemantics.ownerIds(app, OWNER).primary`；没有主应用主体就返回 `null`，不拿额外机器人主体替代 |
| 12 | `src/context/sources/profiles.ts` `batchPeople` 约 493–501 行 | `ownerOpenId`：整理消息时排除主人；缺省只信 `sender_kind='owner'` | C | 用 `StoredChannelSemantics.ownerIds(app, OWNER).primary` 和本批消息的 `sender_kind='owner'` 去重；模块关闭后仍从原始段取得主应用主体 |
| 13 | `src/core/users.ts` `configuredOwner` 约 198–208 行、`larkOpenIdOf` 约 243–250 行 | `ownerOpenId`：`resolveIdentity` 在查身份表前把配置主体认成本人；`appId`：只取能在主机器人应用下使用的别名，缺省接受 `app_id is null` 的旧别名 | C | L1b-10 先把配置主体补进 `identities`，删除 `configuredOwner` 的飞书分支；再删除或收窄 `larkOpenIdOf`。业务用 `reach`，飞书内部用自己的身份解析 |
| 14 | `src/kernel/agent/run/own-run.ts` `planRun` 约 145–149 行 | `appSecretEnv`：从 Agent 沙箱环境删除机器人密钥；缺省删除 `OMEM_LARK_APP_SECRET` | C | 模块配置声明敏感环境变量字段，宿主即使关闭模块也按原始字符串屏蔽；关闭后安全语义不变 |
| 15 | `src/kernel/agent/session/sessions.ts` `runConversationSession` 约 139–152 行 | `guests.fullAccess`：访客轮是否跳过命令审批和沙箱；缺省 `false` | B | `GuestPolicy.fullAccess(app)`；没处理者固定 `false`。显式为 `true` 后关模块会**变化** |
| 16 | `src/kernel/asks/asks.ts` `larkAppLink` 约 299–313 行 | `appId`、`webApp`：把网页表单改成飞书侧栏 AppLink；任一缺失就用普通网页链接 | B/D | 内核 `uiLink` 只生成普通网页链接；飞书卡片和文本出口在渲染或发送时经 `ChannelInstance.workLink(path)` 转成 AppLink。B15 的 `appLogin` 只提供登录应用 id；关闭后普通网页链接 |
| 17 | `src/kernel/asks/decision-log.ts` `labelTriageIgnore` 约 165–175 行 | `commands.signature`：排除 AI 代发，判断主人是否自己回复；缺省过滤缺省署名 | C | 经“历史消息是否为本人手写”的渠道语义判断；关闭后仍解释历史数据，不能用空署名 |
| 18 | `src/kernel/asks/notify-outcome.ts` `labelOutcomes` 约 26–51 行 | `commands.signature`：同上，用于通知后是否行动 | C | 同上；关闭后语义不变 |
| 19 | `src/kernel/asks/notify-read.ts` `syncNotificationReads` 约 39–50 行 | `enabled`：开着才用个人登录补查卡片已读；缺省只认表情和引用回复 | A | L1b-8 改查 `channelOf(app, "lark")`；实例存在才调用 `ownerReadsOf("lark").readIds`。模块关闭或机器人未启用时没有实例，不补查平台 |
| 20 | `src/kernel/asks/owner-notification-knowledge.ts` `ownerMessages` 约 33–50 行 | `commands.signature`：排除 AI 代发，提取主人对通知的自然反馈 | C | 同第 17 项；关闭后仍解释历史数据 |
| 21 | `src/kernel/channels/citations.ts` `prefetchLarkPositions` 约 172–200 行 | `capture.mode`：为 `off` 时不调个人登录补消息位置；缺省 `subscribed` 会尝试 | B | B13b 让 `CitationPositions.fetch` 自己决定是否可读；模块关闭没有处理者，不补位置，**变化** |
| 22 | `src/kernel/identity/capture-space.ts` `ownerCaptureSpaces` 约 26–42 行 | `capture.space`：批量采集没有绑定时的落点；缺省或空间不存在时 `personal` | B | 新的 `CaptureRouting.defaultSpace(app,userId)`；无处理者回个人空间。显式其它空间后关模块会**变化** |
| 23 | 同文件 `captureSpace` 约 51–60 行 | `capture.space`：单个会话同样取默认落点；成员始终进自己的个人空间 | B | 同上；关闭后的变化同第 22 项 |
| 24 | `src/kernel/identity/visibility.ts` `feishuBase` 约 31–32 行 | `appId`：从主应用密钥记录判断国际版或国内版 API 域名；缺省用国内版 | D | B13b 把品牌和文档权限判断一起搬进飞书平台实现；模块关闭时不做平台权限请求 |
| 25 | `src/kernel/modules/plugins/services/notifier.ts` `larkReachable` 约 96–99 行 | `ownerOpenId`：主人有配置主体或旧私聊记录即认为可达；成员走 `larkOpenIdOf` | C | L1b-8 改用 `reach(app,userId,"lark")`；B13a 已合并且没有修改此文件。关闭后不可达，**变化** |
| 26 | `src/loops/chat/assistants.ts` 全文件，约 39、66–179 行 | 66–68 行读 `appId/enabled/bots` 列目录；76、83、98、109、119 行按 `bots` 找归属、额度、占用；`save` 在 90 行写 `next.lark.bots`，146、169、179 行只是调用点；147、170 行按 `enabled` 决定立即启动 | A/C/D | 扩充 `AssistantChannel` 的目录和保存能力；对话环节保留归属、额度和决策。关闭后目录接口不再列飞书助手，**变化** |
| 27 | `src/loops/chat/front-desk.ts` 前台运行约 290–322 行 | `guests.fullAccess`：前台替访客回应时的执行权限；缺省 `false` | B | 同第 15 项；关闭后固定 `false`，显式开启时会**变化** |
| 28 | `src/loops/flows/blocker-facts.ts` `chatFacts` 约 101–116 行 | `ownerOpenId`、每个 `bots[].ownerOpenId/userId`：识别事项所属用户在关联群里的发言 | C | 合并 `identitiesOf(app, item.userId)` 与 `StoredChannelSemantics.ownerIds(app, item.userId)` 的 `primary`、`extra`；额外机器人主体继续按事项用户归属，模块关闭后仍可读 |
| 29 | `src/loops/intake/listen-problems.ts` `followProblemMessages` 约 224–236 行 | `appId`：把主应用机器人发言排除在新消息之外；缺省只能排除调用方传入的 `botOpenId` | D | `ChannelInstance.isOwnApp(senderId)`，或由飞书在入站时把 `sender.kind` 标成 bot；关闭后处理存量时仍按事件标记排除 |
| 30 | `src/loops/intake/listen-triage.ts` `screened` 约 108–110 行 | `watchPrefilter`：关注没有自己的 `knobs.prefilter` 时取全局缺省；缺省 `true` | B | 分诊时经 `WatchChannel.defaultPrefilter(app)` 读取；飞书批处理从同一模块配置取值。没有处理者回 `true`，显式 `false` 后关模块会**变化** |
| 31 | `src/loops/rules/engine.ts` `judge` 约 271–283 行 | `appId`：条件读取器把主机器人应用识别成“自己的机器人”；缺省不认 | D | 给 `RuleContextChannel` 新增 `isOwnApp?(app, externalId)`，飞书在 `hooks/rules-context.ts` 实现；关闭后没有处理者，只用事件的 `via === "bot"` |
| 32 | `src/loops/rules/store.ts` `checkMeetingRule` 约 140–155 行 | `bots[].id`：校验入会机器人名；缺省只允许 `main` | D | 助手目录提供可选机器人 id；关闭后保存规则时仍可校验存量目录，执行时再报渠道不可用 |
| 33 | `src/loops/situations/chat.ts` `allowSituationInvite` 约 67–75 行 | `appId`：只允许邀请 `self` 或主应用 id；缺省只允许 `self` | D | `ChannelInstance.isOwnApp`；模块关闭时没有可邀请实例，只保留语法校验，执行时报未连接 |
| 34 | `src/loops/situations/instances.ts` `endSituationSignal` 约 290–304 行 | `appId`：结束条件读取器识别自己的机器人；缺省不认 | D | 共用 `RuleContextChannel.isOwnApp` 和飞书 `hooks/rules-context.ts`；关闭后没有处理者，只用事件的 `via === "bot"` |
| 35 | `src/main.ts` `boot` 约 124–133 行 | `enabled`：不开飞书时立即退役旧 Wiki 卡；开着时等机器人启动结果 | A | 保留 `opts.background === false` 的立即退役，加上 `backupOnly(app)` 和模块关闭；只有后台、非备份且模块启用才等 `LARK_BOT_SETTLED`。飞书模块在非后台或备份节点的合并早退路径发一次完成事件，机器人未启用时由 `else` 发一次；机器人启用时仍在启动 `.finally` 发 |

表里有 35 行。`src/app/setup/channels.ts` 和 `src/kernel/identity/capture-space.ts` 按函数拆开，第 2 项已经位于飞书适配内。排除这一项后按文件去重是 30 个，与 `scripts/structure-baseline.json` 的 `channelConfig` 逐项相同；源码直接命中 55 行，别名读写另有 `settings.ts:109`、`users.ts:204`、`assistants.ts:90` 三处。当前工作区缺少 `typescript`，运行守卫得到 `ERR_MODULE_NOT_FOUND`；这些数字由当前基线和源码检索复核，正式拆 L1 前仍要在依赖完整的环境重跑守卫。

### 1.3 已有能力覆盖

| 需要 | 已有能力 | 结论 |
| --- | --- | --- |
| 模块和实例是否可用 | `moduleEnabled`、`channelOf` | A 类直接复用；不要再把 `enabled` 当运行时连接状态 |
| 私聊可达、主人外部 id | `reach`、`ChannelInstance.direct`、`ChannelInstance.owner` | 活跃实例直接复用；历史数据和模块关闭语义另见契约草案 |
| 已读、表情、群信息 | `ChannelInstance.readState`、`reactionsBy`、`chat` | B13a 已提供 `ownerReadsOf`；L1b-8 复用它，不再新建读取扩展点 |
| 引用位置 | `citationPositions` | L1b 暂按 B13b 会让飞书处理者连同 `capture.mode` 判断来规划；合并后复核 |
| 访客空间和问答策略 | `GuestPolicy` | 缺 `fullAccess`，需要一个只返回布尔值的方法 |
| 助手应用 | `AssistantChannel` | 已有校验、存密钥、启动和扫码注册；缺目录读取、配置保存和可用状态 |
| 关注 | `WatchChannel` | 已有群和采集能力；缺关注全局预筛缺省 |
| 规则 | `RuleContextChannel` | B1b 已提供 `chatBots`，没有自有应用判断；L1b-6 再补最小的 `isOwnApp` |
| 持续跟进 | `SituationChats` | 只有读群；机器人身份复用实例或规则上下文，不再加飞书字段 |
| 网页应用登录 | `LoginProvider` | B15 已提供通用 `appLogin`，复用它，不新建飞书内核接口 |

### 1.4 模块开关和全开部署下会变的行为

| 场景 | 今天 | 改后 | 推荐 |
| --- | --- | --- | --- |
| 设置和安装 | 仍解析并展示 `lark` 缺省段；显式设置也可读 | 模块设置路由不可用，安装向导不进入飞书段 | 接受变化；这是模块关闭的产品语义 |
| 备份节点退役旧 Wiki 卡 | 飞书已启用时 `main.ts` 等机器人完成事件，`startLark` 因 `backupOnly(app)` 早退且不发事件，旧卡不会退役 | `main.ts` 在备份节点立即退役；`startLark` 早退前仍发一次完成事件 | 接受变化；备份节点不启动渠道，旧问题留在 Wiki 页面，旧卡应关闭。新增后台备份节点回归 |
| 访客 `fullAccess=true` | 已排队的访客轮仍拿完全访问 | 没有 `GuestPolicy` 时固定 `false` | 接受收紧；新增关闭模块回归，由 Claude Opus 复核 |
| `watchPrefilter=false` | 没有单独设置的存量关注，每次分诊和批处理都跟随全局开关 | 模块开着时仍逐次读取；模块关闭且没有处理者时回 `true` | 保持全开部署行为，不把缺省固化进 `knobs.prefilter`。只接受关闭模块后的回退变化 |
| `capture.space` 指向项目空间 | 历史飞书会话仍以它作无绑定落点 | 没有处理者时回用户个人空间 | 接受变化；模块关着不产生新采集。已有绑定和已有副本仍优先，历史材料位置不变 |
| `capture.mode` 不是 `off` | 引用补位置仍可能调个人登录 | 没有 `citationPositions` 处理者，不补 | 接受变化；关闭模块不得发平台请求 |
| 飞书可达性 | `enabled`、主体配置和旧私聊记录仍可能让核心判断为可达 | `reach`/通知扩展点返回不可达 | 接受变化；保留待发通知，不误记已送达 |
| 网页应用入口 | 会话接口仍返回应用 id | `appLogin` 没有 `lark` 项，普通网页链接继续可用 | 接受变化；与 B15 的模块关闭验收一致 |
| 待处理草稿入口 | 配置 `appId` 后总是生成 `client/bot/open` 机器人深链，不看 `webApp` 和 `webUrl` | 主实例用 `botLink()` 生成同一种深链；没有实例时回 `#/work` | 全开部署行为不变。新增 `appId` 已配置、`webApp=false` 的回归；接受模块关闭或机器人未启用后回网页 |
| 全开部署的通用网页链接 | `uiLink` 会返回飞书 AppLink；Telegram 等共享 `askText` 的文本出口也拿到该链接 | `uiLink`、`askText` 和 `viewText` 后的文本回退先生成普通网页链接；飞书适配的共享入口再把 ask/view 按钮、线程文本、私聊回退及行为变更回答前后的卡面转成 AppLink | 接受渠道外出口改用普通网页链接。网页应用配置齐备时，飞书所有真实入口保持 AppLink；网页从结构化 `change` 渲染行为变更，不消费飞书卡面正文 |
| 助手目录 | 仍从 `lark.bots` 列出保存过的助手 | 没有 `AssistantChannel` 时不列飞书助手，CRUD 不可用 | 接受变化；规则保留已存的机器人 id，重新启用模块后恢复目录 |
| 配置主体识别 | `configuredOwner` 每次直接比较 `ownerOpenId`，活跃渠道实例还会先命中 `channelOwners` | `resolveIdentity` 在 `configuredOwner` 提前返回前补进 `identities`；模块关闭仍读原始段做这次无网络补录 | 行为不变；`core/users.ts` 先查询活跃主人用户，停用时返回 `null`，不调用会抛 403 的 `hostAccount` |
| 历史材料里的配置主体 | `ownerSubject`、`batchPeople`、`chatFacts` 直接读主应用和额外机器人配置，不要求主人先发消息 | 三处经 `StoredChannelSemantics.ownerIds` 读取原始段；`chatFacts` 再合并已有身份，仍不依赖懒补录 | 行为不变。模块关闭、身份表为空或升级后尚无主人入站时也保留原识别结果；额外机器人只归自己的用户 |
| 规则和持续跟进识别自己的机器人 | `engine.ts`、`instances.ts` 直接传主应用 id；事件由机器人送达时也认作自己的机器人 | 模块开着时经 `RuleContextChannel.isOwnApp` 判断；模块关闭时只认事件的 `via === "bot"` | 全开部署行为不变；接受关闭模块后不再按旧配置识别群里的主机器人 |
| 代发署名过滤 | 核心直接读署名，关模块仍能解释历史消息 | 若只用启用模块扩展点，会把旧代发误认成本人回复 | 不接受。历史语义处理者用“已登记但可关闭”的只读入口，且不得启动渠道或访问网络 |
| 敏感环境变量 | 关模块仍按 `appSecretEnv` 从沙箱删除 | 若只看启用模块，会遗漏自定义变量名 | 不接受。模块配置声明敏感字段路径；宿主从原始设置做浅层字符串读取，不解析已关闭模块 schema |
| embeddings 密钥 | `own-run.ts` 比较 `provider === "openai"`，schema 已把该输入归一为 `api`，所以实际不过滤 `apiKeyEnv` | 解析后的 provider 为 `api` 时删除 `apiKeyEnv`；`none` 和 `local` 时保持不过滤 | 接受修正。只在 API embeddings 启用时屏蔽它的密钥，不让默认 `OPENAI_API_KEY` 影响未启用或本地 embeddings |

## 二、契约草案

### 2.1 活跃渠道能力

已有 `ChannelInstance` 足够表达 A 类。只补三个提供语义结果的可选方法，不把 `appId` 暴露给业务判断：

```ts
// src/kernel/channels/contract.ts
export type ChannelInstance = {
  // 已有成员略
  /** 外部发送者或应用是不是这个实例自己的机器人。 */
  isOwnApp?(externalId: string): boolean;
  /** 打开这个机器人；没有机器人深链时返回 null。 */
  botLink?(): string | null;
  /** 渠道内打开 omem 网页；没有网页应用入口时返回 null。 */
  workLink?(path: string): string | null;
};
```

L1b-1 同时把 `isOwnApp`、`botLink` 和 `workLink` 加进 `ChannelInstance` 契约和飞书实例。主实例比较主应用 `appId`，额外实例比较自己的 `appId`；各实例的 `botLink()` 用自己的 `appId` 生成 `client/bot/open`，不读取 `webApp` 或 `webUrl`。`pendingView` 只取主实例的 `botLink()`，没有主实例或返回 `null` 时回 `#/work`。`listen-problems.ts` 和 `situations/chat.ts` 在 L1b-6 只查 `channelOf(app, "lark")`，不遍历额外实例，保留旧代码只认主应用的范围。规则条件优先用 B1b 的 `RuleContextChannel`，不跨环节调用实例细节。

`workLink(path)` 只覆盖飞书卡片和文本出口里的网页 AppLink。`path` 以飞书网页应用的 `/lark/` 入口为基准，例如 `#/ui/ask1` 映射成 `<webUrl>/lark/#/ui/ask1`；飞书实例不接收带 `/lark/` 的路径。实例仅在 `webApp`、`appId` 和 `webUrl` 都可用时生成 `client/web_app/open`，否则返回 `null`；通用内容保留普通网页链接。B15 仍按既有设计提供 `appLogin?(app): string | null`，只返回网页登录应用 id。

飞书适配新增一个共享的 UI 链接入口，卡片和文本发送共同使用：

```ts
// src/adapters/channels/lark/ui-link.ts
export type LarkUiLink = { web: string; target: string };
export function larkUiLink(app: App, id: string): LarkUiLink;
```

`web` 是通用 `uiLink(app, id)`。`target` 用同一套 `encodeURIComponent(id)` 生成 `#/ui/<id>`，交给主实例 `channelOf(app, "lark")?.workLink(...)`；`workLink` 统一补 `/lark/` 入口，`larkUiLink` 不再补。实例或能力缺失时回 `web`。入口不读飞书配置，也不让内核认识飞书。

`src/adapters/channels/lark/cards/lark-asks.ts` 的 `askCard` 交互页按钮、表单各分支的网页按钮和 `viewCard` 网页按钮直接使用 `target`，是否显示仍取决于它是不是绝对地址。行为变更只把 `web` 的完整地址精确换成 `target`：待回答的 `questionBlocks` 处理 `ui.body`，回答后的 `answeredCard` 同时处理带标题时的问句折叠和无标题时的直接正文。其它链接不改；`web` 不是绝对地址时仍不生成“看完整对照”。

`src/adapters/channels/lark/bot/replies.ts` 的线程发送入口用 `meta.ask` 或 `meta.view` 取 id，按同一对 `web`、`target` 精确替换正文。转换在调用 `postToThread` 前完成；原群或话题失效时改发主机器人和会话所属的人的私聊（本人的会话先用 `lark_owner_chat`，再用 `ownerOpenId`；成员的会话用他在主机器人下的 open_id），复用转换后的正文；找不到时保留记录，不改投。通用 `messages/lark-send.ts` 不承担 UI 语义。

`src/loops/improve/behavior-changes.ts` 改为把普通绝对地址存进渠道无关的 `ui.body`。当前在 `webApp` 开启且应用 id、网页地址齐备时存的是 AppLink；L1b-8 后新记录才存普通地址。旧卡不迁移，已经存下的 AppLink 按原值渲染。网页不读取这份卡面正文：`GET /api/ui/:id` 用 `behaviorChangeView` 返回结构化 `change`，完整网页转到进化页，飞书网页应用在 `UiItem.vue` 渲染 `BehaviorChange`。

### 2.2 环节行为

```ts
// src/kernel/channels/points.ts
export type GuestPolicy = {
  // 已有成员略
  fullAccess(app: App): boolean;
};

export type CaptureRouting = {
  channel: string;
  defaultSpace(app: App, userId: string): string;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { captureRouting?: CaptureRouting }
}

export const captureRoutingOf = (channel: string): CaptureRouting | null;

// src/loops/intake/channel-points.ts
export type WatchChannel = {
  // 已有成员略
  defaultPrefilter(app: App): boolean;
};

// src/loops/rules/channel-points.ts
export type RuleContextChannel = {
  // 已有成员略
  isOwnApp?(app: App, externalId: string): boolean;
};
```

`captureRoutingOf` 从 `extensions("captureRouting")` 按 `channel` 查找，飞书在现有 `hooks/kernel.ts` 登记。`capture-space.ts` 找不到处理者时回用户个人空间。

这份契约在 L1b-4 只搬 `capture.space` 的默认落点，不覆盖按会话绑定。`capture-space.ts` 仍会读 `chat_settings` 的 `lark`/`lark-watch`、`lark_subscriptions`、`larkGroups` 和 `lark:<chatId>`；`captureSpace(app, chatId, userId)` 也没有 `channel` 参数。因此 L1b-4 只完成配置读取清零，不宣称采集路由已经去飞书化。

完整迁移另开结构交办：给 `captureSpace`、`hostCaptureSpace`、`ownerCaptureSpaces` 和 `chatBinding` 显式增加 `channel`，把会话绑定与批量查询加入 `CaptureRouting`，再修改规则、关注、会话和飞书采集的全部调用方。飞书 hook 拥有现有表和设置名；`capture-space.ts` 最终只做通用的空间存在性、`capture.route` 权限、已有副本和个人空间回退。

`GuestPolicy.fullAccess` 没有处理者时固定 `false`。关注显式设置了 `knobs.prefilter` 就直接使用；没有设置时，分诊和批处理每次经 `WatchChannel.defaultPrefilter(app)` 取当前全局值。飞书模块关闭且没有处理者时回 `true`。这里不迁移存量，也不把缺省写进记录，保证全开部署修改全局开关仍立即影响存量关注。

B1b 已合并 `chatBots`，但没有自有应用判断。L1b-6 在同一个规则上下文补 `isOwnApp`，飞书 `hooks/rules-context.ts` 负责实现；`engine.ts` 和 `instances.ts` 把它交给条件读取器。`ruleContext` 只从启用模块的 `extensions` 查找，模块关闭时没有处理者，`chat.hasOwnBot` 仍先认事件自带的 `via === "bot"`。自有机器人判断只由活跃的 `ChannelInstance` 或 `RuleContextChannel` 提供；历史语义契约不重复声明。

助手目录继续由对话环节决定归属、额度和绑定权限。飞书模块只提供配置存取和连接状态：

```ts
// src/loops/chat/channel-points.ts
export type AssistantBinding = {
  id: string; appId: string; agent: string; enabled: boolean;
  ownerOpenId?: string; userId?: string; name?: string;
  description?: string; dailyRuns?: number;
};

export type AssistantChannel = {
  // 已有成员略
  enabled(app: App): boolean;
  main(app: App): { appId: string; enabled: boolean } | null;
  bindings(app: App): AssistantBinding[];
  saveBindings(app: App, next: AssistantBinding[]): void;
};
```

模块关闭时，`assistantChannel("lark")` 不存在，`listAssistants` 不列飞书助手。已有规则的数据不改；模块重新启用后，目录和校验恢复。创建、修改和启动都要求活跃的 `AssistantChannel`。

### 2.3 历史数据和主体

历史材料在模块关闭后仍要读。它与发送能力分开，处理者只做确定性判断，不访问网络：

```ts
// src/kernel/channels/stored-semantics.ts
export type StoredChannelSemantics = {
  channel: string;
  ownerIds(app: App, userId: string): { primary: string | null; extra: string[] };
  isSyntheticOwnerMessage(app: App, input: { text: string; markAt?: "anywhere" | "end" }): boolean;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { storedChannelSemantics?: StoredChannelSemantics }
}

export const storedChannelSemantics = (channel: string): StoredChannelSemantics | null;

// src/kernel/modules/config.ts
export function rawModuleSection(
  app: Pick<App, "config">,
  id: string,
): unknown;

// src/core/users.ts
export function ensureConfiguredIdentity(
  app: App,
  input: { channel: string; externalId: string; ownerUserId: string },
): void;

// src/kernel/identity/channel-points.ts
export type ConfiguredChannelIdentity = {
  channel: string;
  resolve(
    app: App,
    externalId: string,
    ownerUserId: string,
  ): { userId: string; appId?: string | null } | null;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { configuredChannelIdentity?: ConfiguredChannelIdentity }
}

export const configuredChannelIdentityOf = (
  channel: string,
): ConfiguredChannelIdentity | null;
```

`storedChannelSemantics` 和 `configuredChannelIdentityOf` 都从 `registeredExtensions` 取处理者，再按 `channel` 查找；不能用会按模块开关过滤的 `extensions`。`rawModuleSection` 只返回原始对象，不解析 schema、不启动模块、不访问网络。飞书实现从原始段手工校验 `commands.signature` 是字符串，否则用 `module/config.ts` 导出的 `DEFAULT_SIGNATURE`；`markAt` 保留两处原有的匹配（决策记录和通知结果看“包含署名”，本人通知知识看“以署名结尾”）。实现时没加“先看 `lark_sent`”：它会给决策记录和通知结果加上原来没有的排除，本人通知知识自己的 SQL 已经排除了 `lark_sent`。

飞书的 `ownerIds` 也手工校验原始段。`primary` 只在 `userId === "owner"` 且主应用 `ownerOpenId` 是字符串时返回；`extra` 收集 `(bot.userId ?? "owner") === userId` 且 `bot.ownerOpenId` 是字符串的额外机器人主体。两类分开返回，调用方不会拿额外机器人主体冒充主应用主体。

`ownerSubject` 先读 `profile_owner_id`，没有才用 `ownerIds(app, OWNER).primary`，两者都没有就返回 `null`。`batchPeople` 用同一个 `primary`，再合并本批标成 `sender_kind='owner'` 的发送者。`chatFacts` 保留 `identitiesOf(app, item.userId)` 和消息标记逻辑，并合并该用户的 `primary`、`extra`。这三条历史读取不依赖 `identities` 是否已有记录，也不等待 L1b-10 的入站懒补录。

配置主体归 L1b-10 懒补录，不新增启动或助手保存调用点。`resolveIdentity` 收到渠道外部 id 后，直接用同文件已有的 `findUser` 和 `activeUser` 取得主体：`const owner = findUser(app, OWNER); const ownerUserId = activeUser(owner) ? owner.id : null;`。有 id 时先调用 `ensureConfiguredIdentity(app, { channel, externalId, ownerUserId })`，再走 `configuredOwner` 快速返回和 `identities` 查询。主人未激活或已停用时返回 `null`，不调用 `hostAccount`，也不增加只包两行查询的 helper。

`registerChannelOwner` 和 `channelOwners` 保留为活跃渠道实例的快速识别路径，飞书实例继续登记；它不再代替身份落库。`configuredOwner` 删除直接读取 `app.config.lark` 的分支，并且只在上述补录完成后执行，所以主机器人命中快速路径前已有对应的 `identities` 行。`ensureConfiguredIdentity` 只问 `configuredChannelIdentityOf(channel)`，不认识飞书字段。

飞书的 `ConfiguredChannelIdentity` 处理者经 `rawModuleSection` 手工校验主应用和额外机器人的最小字段。外部 id 命中主应用 `ownerOpenId` 时返回 `ownerUserId`；命中机器人 `ownerOpenId` 时返回它明确配置的 `userId`，缺省才用传入的 `ownerUserId`，同时返回对应 `appId`。（实现时没做额外机器人这一半：现在 `resolveIdentity` 不认额外机器人的 `ownerOpenId`，认了会多认一批 id，配错的机器人条目还会在主机器人上把人认成本人；`botSender` 照旧直接返回配置的用户。）核心只补当前命中的一条，重复调用幂等；配置删除不删历史身份。存量部署在升级后第一次经过 `resolveIdentity` 时补录，模块关闭仍能完成。额外机器人的 `botSender` 命中配置主体后直接返回用户，不经过 `resolveIdentity`，因此历史读取仍以 `ownerIds` 为准，不假定这条路径会写 `identities`。

C 类实现和回归交给 Claude Opus。这里不复用 `approvalOwnerId`：它只服务命令审批，拿它判断材料作者会把审批约定变成通用身份来源。

### 2.4 配置和安全

模块配置已经有 `moduleConfig`。L1b-5 先让核心 schema 的三处缺省共用一个常量，飞书配置入口从核心导入。L1d 再把 schema 和常量一起移进模块：

```ts
// src/kernel/config/channels.ts；仅 L1b-5 过渡期
export const DEFAULT_SIGNATURE = "（此消息由 AI 代发）";

// src/adapters/channels/lark/module/config.ts
import { DEFAULT_SIGNATURE } from "../../../../kernel/config/channels.ts";
export { DEFAULT_SIGNATURE };
export const larkConfigSchema = z.object({ /* 从 channelsFields.lark 原样搬来 */ });
export type LarkConfig = z.infer<typeof larkConfigSchema>;
export const larkConfig = (app: Pick<App, "config">): LarkConfig =>
  moduleConfig(app, "lark", larkConfigSchema);
```

L1b-5 在 `src/kernel/config/channels.ts` 定义并导出 `DEFAULT_SIGNATURE`。`commands.signature` 字段缺省、整个 `commands` 缺省和整个 `lark` 缺省三处都引用它；飞书 `module/config.ts` 只导入并重导出，L1b-3 的历史语义 hook 从模块入口消费。不再用 `channelsFields.lark.parse({})` 做等价断言，因为该路径不会经过整个 `lark` 的第三处缺省。

L1d 搬 schema 时把 `DEFAULT_SIGNATURE` 的定义和三处引用一起移进 `module/config.ts`，删除核心导出和过渡导入。常量只保留一个定义。

敏感环境变量分成两类，最后合并成同一份沙箱过滤清单：

| 来源 | 承接方式 | 是否受模块开关影响 |
| --- | --- | --- |
| 模块密钥 | `ModuleConfig.secretEnvKeys` 从原始模块段取变量名，`secretEnvLiterals` 声明固定变量名 | 否；从 `src/kernel/modules/sync.ts` 的 `modules()` 全量汇总 |
| 核心保留密钥 | `own-run.ts` 显式读取核心顶层配置；当前只有 `embeddings.apiKeyEnv` | 否；不挂到模块 manifest |

模块密钥给通用 `ModuleConfig` 分别声明“从配置字段取环境变量名”和“固定环境变量名”；前者只从原始对象读取字符串，后者不读配置：

```ts
// src/kernel/modules/manifest.ts
export type ModuleConfig<S extends z.ZodObject = z.ZodObject> = {
  schema: S;
  section: Section;
  fields?: Record<string, {
    section?: Section;
    owner?: boolean;
    public?: boolean;
  }>;
  secretEnvKeys?: readonly string[];
  secretEnvLiterals?: readonly string[];
};

export type ModuleManifest = {
  // 已有成员略
  config?: ModuleConfig;
};
```

L1b-5 先把 `ModuleManifest.config` 现有的内联 `{ schema; section }` 形状提成 `ModuleConfig`，把成员改为 `config?: ModuleConfig`，再在同一类型上增加 `secretEnvKeys` 和 `secretEnvLiterals`。L1d 随后只给这个类型增加 `fields`，不保留第二份内联形状。

`fields` 的键是模块段内的相对路径。飞书逐项声明现有分区和权限：

| 相对路径 | 分区 | owner | 非 owner 可见 |
| --- | --- | :---: | :---: |
| `appId`、`appSecretEnv`、`ownerOpenId`、`bots` | 渠道与协作 | 是 | 否 |
| `capture`、`knowledge` | 知识 | 是 | 否 |
| `commands`、`guests`、`invite` | 助手 | 是 | 是 |
| `defaultSpace` | 渠道与协作 | 是 | 是 |

`secretEnvKeys` 是模块段内的相对字段名，字段值才是要过滤的环境变量名。飞书声明 `["appSecretEnv"]`，Telegram 和 OneBot 都声明 `["tokenEnv"]`。`secretEnvLiterals` 直接列环境变量名，飞书声明 `["LARKSUITE_CLI_APP_SECRET"]`。`bots` 整段 owner-only，因此其中的 `ownerOpenId` 和 `userId` 不会单独暴露。

`onModuleSync` 每次按启用集合清掉上轮模块贡献，再把 `fields` 展开成 `<module>.<field>`，重算 `sectionByPath`、`ownerSettings`、`publicOwnerFields` 和 `splitRoots`。关闭模块不会留下旧权限路径。

模块密钥从 `src/kernel/modules/sync.ts` 的 `modules()` 返回值汇总。这个入口在宿主加载后返回全部已知模块，不受启用集合裁剪。`own-run.ts` 复用现有入口，不改 `sync.ts`，也不引入 `src/app/module-list.ts`。宿主从原始模块段读取 `secretEnvKeys` 指向的字符串，再并入 `secretEnvLiterals`；不解析关闭模块的 schema，也不启动模块代码。飞书、Telegram、OneBot 开关不影响各自密钥进入过滤清单。

（实现补记：豆包拿飞书应用经新扩展点 `doubaoAppSources`，`src/adapters/backends/doubao/app-points.ts`；飞书模块挂上 `config` 之后，`settings-sections.ts` 暂时让它留在按字段保存的核心路径上，L1d 给模块加 `fields` 时去掉。）

`embeddings` 是核心顶层配置，没有模块 id 或 manifest。L1b-5 保留 `own-run.ts` 的显式核心入口：配置输入 `openai` 经 schema 归一为 `api`，只在解析后的 `provider === "api"` 时读取 `config.embeddings.apiKeyEnv`。这项不放进 `ModuleConfig`，也不要求新增 embeddings 模块。

`own-run.ts` 把模块密钥和核心保留密钥合并、去重后交给沙箱。模块开、关两种状态都会删除各渠道的自定义密钥名和 `LARKSUITE_CLI_APP_SECRET`。解析后的 embeddings provider 为 `api` 时再删除 `apiKeyEnv`；`none` 和 `local` 时不因 embeddings 过滤该变量。默认的 `OMEM_*` 全局过滤继续保留。

### 2.5 宿主流程

1. `syncModules` 先算启用集合。活跃扩展点仍由 `extensions()` 按集合重算；设置分区、owner 字段、公开 owner 字段和拆分根也由 `onModuleSync` 按同一集合重算。
2. 设置和安装只在模块启用时调用 `moduleConfig`。关闭模块时保留 `config.json` 原值，不解析该 schema。
3. 渠道模块实现加载时绑定同步能力，照 `loops/uidesign/module/{hooks,bound,bind}.ts`；清单只引入类型、schema 和常量。
4. 历史语义使用 `registeredExtensions`，仅限无网络、无写入的确定性解释器；它经 `rawModuleSection` 读取旧配置并自行校验需要的字段。模块密钥从原始段读取，核心保留密钥从顶层核心配置读取；两类都不随模块关闭而失效。
5. 最后才从核心 `configSchema` 删除 `lark`。此前所有飞书适配调用都已改走 `larkConfig`，渠道外守卫已为 0。

插件的 `PluginChannel` 不需要新增字段。上面的能力是内置渠道和核心路径之间的契约；插件若以后需要同类能力，再按真实消费者扩展，当前不预留字段。

## 三、拆分计划

### 3.1 顺序和第一波

当前能直接开工的第一波是 **L1b-1、L1b-2、L1b-7**，三批的“只动”互不重叠。B5b、S2、B6b 和 B2b 已合并，原来的热点等待已经解除。L1b-6、L1b-8 依赖 L1b-1；L1b-4 仍等 B13b，L1b-5 仍等 B4c。C 类批次 **L1b-3**、**L1b-5**、**L1b-10** 使用 Claude Opus。

除 1.4 节明确列出的变化外，每件默认要求全开部署行为不变，现有测试不改就过。新测试同时覆盖模块关闭；明确变化的旧断言随交办修改。下面的“只动”是排他归属；确需分阶段改同一热点的，只能按 3.6 节登记的先后串行。

### 3.2 渠道外 30 个文件

| 交办 | 目标与估算 | 只动 | 不要动 | 验收和依赖 |
| --- | --- | --- | --- | --- |
| **L1b-1 活跃状态、页面入口和实例身份** | A 类改成实例状态；待处理页使用机器人深链；`ChannelInstance` 增加 `botLink`、`workLink` 和 `isOwnApp`。飞书主实例比较主应用 `appId`，额外实例比较自己的 `appId`。约 430 行 | `src/context/items/pending.ts`、`src/main.ts`、`src/kernel/channels/contract.ts`、飞书 `channel/instance.ts` 和 `module/bind.ts`；对应测试 | `app/http/runs.ts`、`asks.ts`、身份登录、设置、schema | `pending.test.ts`、`lark-instance.test.ts`、`module-off.test.ts`；`appId` 已配置且 `webApp=false` 时，草稿入口仍是主实例的 `client/bot/open` 深链。没有主实例、模块关闭或实例不能生成深链时回 `#/work`；另覆盖主实例和额外实例各自的应用 id。`workLink` 在 `webApp`、`appId`、`webUrl` 任一缺失时返回 `null`；三项齐备时返回 `client/web_app/open`，其中 `lk_target_url` 是 `<webUrl>/lark/<path>`。`main.ts` 在 `opts.background === false`、`backupOnly(app)` 或模块关闭时立即退役，只有后台、非备份且模块启用才等事件。`module/bind.ts` 在 `!background || backupOnly(app)` 早退前发一次 `LARK_BOT_SETTLED`；机器人未启用时走 `else` 再发一次；启用路径继续由启动 Promise 的 `.finally` 发，并留在机器人启用分支内。回归分别覆盖 `background: false`、后台备份节点和机器人未启用，并保留 `convert`、`client`、`connect`、`settled` 的现有顺序断言。B5b、S2 已合并，现在可开；L1c-1 随后再迁移实例内部的配置读取，L1c-3 再迁移 `module/bind.ts` 的配置读取 |
| **L1b-2 访客、关注缺省和采集落点契约** | 增加 `GuestPolicy.fullAccess`、`WatchChannel.defaultPrefilter`、`CaptureRouting`；未单独设置的关注在每次分诊和批处理读取全局缺省。约 570 行 | `src/kernel/agent/session/sessions.ts`、`src/loops/chat/front-desk.ts`、`src/loops/intake/listen-triage.ts`、`src/adapters/channels/lark/messages/lark-watch.ts` 的 `prefilterBatch`、`src/kernel/channels/points.ts`、`src/loops/intake/channel-points.ts`、飞书访客和关注 hooks；相关测试 | `capture-space.ts`、飞书采集 hook、助手目录、schema | `front-desk.test.ts`、`lark-guest.test.ts`、`watch-prefilter.test.ts`；用测试内假处理者验证 `captureRoutingOf` 的查找和无处理者回退，真实飞书登记留给 L1b-4。分诊和 `prefilterBatch` 都经飞书 `WatchChannel` 处理者的同一个 `defaultPrefilter` 取全局值；另测全开时修改全局预筛立即影响两条路径的存量关注、模块关闭都回 `true`。B5b、B6b 已合并，现在可开 |
| **L1b-3 主体和历史消息语义（Opus）** | 配置主体经关闭模块仍可用的只读语义解释；代发判断使用同一类历史语义。约 750 行 | `src/context/sources/people-work.ts`、`profiles.ts`、`src/loops/flows/blocker-facts.ts`、`src/kernel/asks/decision-log.ts`、`notify-outcome.ts`、`owner-notification-knowledge.ts`、新建 `src/kernel/channels/stored-semantics.ts`、飞书新 hook；相关测试 | `kernel/channels/points.ts`、`own-run.ts`、`notifier.ts`、`core/users.ts`、schema | `profiles.test.ts`、`flow-blocker-review.test.ts`、三组 asks 测试；飞书 hook 直接引用 L1b-5 的 `DEFAULT_SIGNATURE`。新增模块关闭后 `storedChannelSemantics` 仍从 `registeredExtensions` 找到处理者，并覆盖原始段缺少、写错和配置非默认署名三种旧消息过滤。没有 `identities` 行且尚无主人入站时，`ownerSubject`、`batchPeople`、`chatFacts` 仍认主应用配置主体；额外机器人的 `ownerOpenId` 在所属用户的 `chatFacts` 中仍算本人，不归到其他用户；缺少主应用主体时，`ownerSubject` 不拿额外机器人主体替代。B13a 已合并；仍等 L1b-5 提供 `rawModuleSection` 和缺省常量，并等 B13b 后登记新 hook |
| **L1b-4 采集缺省和引用位置** | 引用处理者封装 `capture.mode`；飞书登记 `CaptureRouting`，只替换 `capture.space` 默认落点。约 450 行 | `src/kernel/channels/citations.ts`、`src/kernel/identity/capture-space.ts`、飞书 `hooks/kernel.ts` 及采集 hook；相关测试 | `src/kernel/channels/points.ts`、`visibility.ts`、设置、schema、`captureSpace`/`chatBinding` 的签名和调用方 | citations 全目录、`archive.test.ts`、连接测试；新增模块关闭不发平台请求、没有路由处理者回个人空间、已有绑定仍优先。按会话绑定继续走现有飞书路径，不把本批验收写成“内核不认识渠道”。依赖 L1b-2 的契约；等 **B13b**，`capture-space.ts` 也与第 3 期身份收尾重叠，排在其后 |
| **L1b-5 豆包凭据和沙箱密钥（Opus）** | 豆包不接收 `Config.lark`；模块密钥由配置元数据汇总，核心保留密钥显式并入。约 700 行 | `src/adapters/backends/doubao/doubao-auth.ts`、`doubao.ts`、`src/kernel/agent/run/own-run.ts`、`src/kernel/modules/manifest.ts`（提取 `ModuleConfig`、替换内联成员并加 `secretEnvKeys`、`secretEnvLiterals`）、`src/kernel/modules/config.ts`、`src/kernel/config/channels.ts`（只提取 `DEFAULT_SIGNATURE` 并替换三处字面量）、飞书 `module/config.ts` 和配置声明、Telegram 与 OneBot 的 `module.ts`；相关测试 | `ModuleConfig.fields`、助手目录、登录、schema 实体搬迁 | 豆包测试、`test/kernel/agent/sandbox/own-run.test.ts`、`test/kernel/module-config.test.ts`；确认核心 schema 的字段、`commands` 和 `lark` 三层缺省都引用同一个 `DEFAULT_SIGNATURE`，飞书 `module/config.ts` 从核心导入并重导出，不增加 `parse({})` 等价测试。回归模块开、关两种状态：飞书固定字面量、自定义飞书密钥、非 `OMEM_` 前缀的 Telegram 和 OneBot token 都不进入沙箱环境。另用 `provider: "openai"` 和 `provider: "api"` 输入配自定义 `apiKeyEnv`，断言解析后的 provider 为 `api` 时在飞书模块开、关两种状态下都删除该变量；用缺省 `provider: "none"` 断言 `OPENAI_API_KEY` 仍在沙箱环境，再用 `local` 覆盖同一保留语义。核心读取留在 `own-run.ts`，不挂模块 manifest。B14 已合并；仍等 **B4c**，先核对它对安全和命令沙箱的最终修改 |
| **L1b-6 自有机器人语义** | 规则、关注和持续跟进不读主应用 id。约 500 行 | `src/loops/intake/listen-problems.ts`、`src/loops/rules/channel-points.ts`、`src/loops/rules/conditions.ts`、`src/loops/rules/engine.ts`、`src/loops/situations/chat.ts`、`src/loops/situations/instances.ts`、`src/adapters/channels/lark/hooks/rules-context.ts`；相关测试 | `src/kernel/channels/contract.ts`、飞书 `channel/instance.ts`、助手目录、`src/loops/rules/store.ts`、schema、`src/kernel/channels/stored-semantics.ts` | `listen-problems.test.ts`、规则 channel tests、situations 全目录；新增额外机器人和模块关闭。先等 L1b-1 提供实例方法；本批的 `listen-problems.ts` 和 `situations/chat.ts` 只消费主实例，不改契约或实例，额外实例不扩大邀请范围，没有主实例时保留 `botOpenId` 和 `self` 回退。B1b、B9b 已合并，本批另在规则上下文补 `isOwnApp`，不改 B9b 的 `situations/channel-points.ts`；关闭模块时断言 `via === "bot"` 仍为真，只有群机器人列表命中主应用时不再为真 |
| **L1b-7 助手目录和规则机器人校验** | 扩充 `AssistantChannel`，配置 CRUD 留在飞书，归属和额度留在对话环节。约 750 行 | `src/loops/chat/assistants.ts`、`src/loops/rules/store.ts`、`src/app/http/runs.ts`、`src/loops/chat/channel-points.ts`、飞书 `hooks/chat.ts`；相关测试 | `app/setup/channels.ts`、设置、身份登录、schema | `assistants.test.ts`、助手 channel-points 测试、`meeting-rules.test.ts`；新增模块关闭目录为空、CRUD 503，并删除 `assistants.ts` 的 `type Bot = App["config"]["lark"]["bots"][number]` 别名，不把下标类型访问留给 L1d。B2b 已合并且没有修改本批热点，现在可开 |
| **L1b-8 网页应用和通知可达性** | 身份接口复用 B15 的字符串 `appLogin`；内核 asks 和行为变更正文只产普通网页链接，飞书出口经共享的 `larkUiLink` 转 AppLink；通知出口不读配置。约 650 行 | `src/kernel/asks/asks.ts` 中删除 `larkAppLink`，并修改 `uiLink`、`askText` 和 `deliverViews` 的 `viewText` 文本回退；`src/kernel/asks/notify-read.ts`，`src/loops/improve/behavior-changes.ts`，新建 `src/adapters/channels/lark/ui-link.ts`，修改 `cards/lark-asks.ts`、`bot/replies.ts` 的 `registerThreadSender`/`postToThread` 前置文本转换及配置参数收窄，`src/kernel/identity/http.ts`、`login/login.ts`、`src/kernel/modules/plugins/services/notifier.ts`；相关测试 | `src/kernel/channels/contract.ts`、飞书 `channel/instance.ts`、`messages/lark-send.ts`、`visibility.ts`、`web/src/modules/asks/views/UiItem.vue`、设置、schema | `larkAppLink` 从 `asks.ts` 删除，URL 拼接只保留在飞书实例的 `workLink`；用 `rg "config\.lark" src/kernel/asks/asks.ts` 确认没有残留。`notify-read.ts` 把 `config.lark.enabled` 闸门换成 `channelOf(app, "lark")`。实例存在时才调用 `ownerReadsOf("lark").readIds`；模块关闭、没有处理者或模块开着但机器人未启用时都不访问平台。`registerBotReplies` 的 `cfg` 收窄成 `{ ownerOpenId?: string }`，现有调用形状不变。修改 `test/adapters/channels/lark/lark-webapp.test.ts`：`uiLink` 断言普通网页链接，并验证 `larkUiLink` 在网页应用配置齐备时生成 ask/view 的 `web_app` 目标；ask 的 `target` 必须包含 `lk_target_url=https://omem.example.test/lark/#/ui/ask1` 的编码值，不能只断言 `client/web_app/open`。未配置时回普通链接。`test/kernel/asks/ui-pages.test.ts` 和 `ui-blocks.test.ts` 经真实 `askCard`/`viewCard` 覆盖交互页、表单和 view 按钮；待回答和已回答的行为变更卡都只把“看完整对照”的完整普通地址换成 AppLink，带标题的折叠与无标题的直接正文各覆盖一次，其它链接不改，普通地址不是绝对地址时仍省略该链接。`test/adapters/channels/lark/cards/ask-delivery-points.test.ts` 用现有发送桩走真实线程文字与主人私聊回退，覆盖 `meta.ask`、`meta.view` 和能力缺失回普通链接；非飞书渠道仍收到普通链接。`test/loops/improve/behavior-changes.test.ts` 在 `webApp: true` 时新建行为变更并断言 `ui.body` 存普通地址；已有 AppLink 的旧卡按原值渲染。另断言 `GET /api/ui/:id` 的网页数据仍从结构化 `change` 生成。`test/kernel/asks/notify/owner-reads.test.ts` 保留机器人未启用时不调用读取器的守卫，并覆盖活跃实例补查和模块关闭不补查。模块关闭回普通链接、通知保留待发。B13a、B15、L2 已合并，且 B13a 没有修改 `notifier.ts`；只等 **L1b-1** 提供 `ChannelInstance.workLink`。本批统一认领 `ui-link.ts`、`lark-asks.ts` 和 `replies.ts` 的 UI 链接转换；通用 `lark-send.ts` 仍归 L1c-3 |
| **L1b-9 设置和安装组装** | 设置接口移入飞书模块；安装向导只在模块启用时调用模块配置。约 600 行 | `src/app/http/settings.ts`、`src/app/setup/channels.ts`、飞书 `module/http.ts`、`module/cli.ts` 和配置入口；相关测试 | 其它业务消费者、schema 实体搬迁 | `app/setup.test.ts`、settings sections/web settings 测试；关闭模块不探测安装与登录，不返回私聊命令设置；保留重启标签和原授权。L1b-9 已合入，核心仍解析 schema，留 L1d 收尾 |
| **L1b-10 配置主体懒补录和核心用户去飞书化（Opus）** | `resolveIdentity` 在 `configuredOwner` 前按当前外部 id 幂等补录配置主体；`configuredOwner` 删除飞书配置分支但保留 `channelOwners` 快速路径；删除或收窄 `larkOpenIdOf`。约 800 行 | `src/core/users.ts`、新建 `src/kernel/identity/channel-points.ts`、飞书身份 hook；L1b-8 完成后剩余的 `larkOpenIdOf` 渠道外调用方；飞书内部新 helper 和调用方；相关测试 | `src/main.ts`、`src/loops/chat/assistants.ts`、`src/kernel/modules/plugins/services/notifier.ts`、`space-jobs.ts`、schema、助手配置 CRUD | `test/kernel/identity/users.test.ts` 新增模块开着和关着各解析一次主人 `ownerOpenId`，两次都先写入对应 `identities` 行；另测主人停用时返回 `null` 且不抛错、重复解析和删配置不删历史身份。额外机器人的真实 `botSender` 路径直接返回配置的用户，并断言它不调用补录处理者、不写 `identities`；历史主体由 L1b-3 的 `ownerIds` 回归覆盖。测试直接断言 `resolveIdentity` 的返回行为，以及传给配置主体补录处理者的 `ownerUserId` 等于 `findUser(app, OWNER)` 找到的活跃用户 id；不为这两行组合新增 helper 单测。新增配置身份处理者的登记、关闭模块经 `registeredExtensions` 查找和最小字段校验测试。`test/loops/rules/rule-run-as*.test.ts`、`test/kernel/identity/member-assist.test.ts`、`test/context/items/lines/member-lines.test.ts`、`test/loops/supervise/today.test.ts`、命令审批和飞书卡片测试不改就过。B2b、B13a 已合并；仍依赖 L1b-5 的 `rawModuleSection`、**L1b-8** 和 B4c。完成后用 `rg larkOpenIdOf` 复核剩余调用方。此批与第 3 期身份收尾重叠，排后 |

`/api/assistants` 只归 L1b-7。L1b-1 只处理启动和待处理页，助手目录的返回结构一次改完。

### 3.3 飞书适配内部配置

渠道外清单为 0 后，飞书适配里仍有 49 个文件、137 个命中行。它们必须先改用 `larkConfig`，否则删除 `Config.lark` 会直接类型失败。按目录分三批，全部等 B12–B15、B1b、B2b、B4c、B5b、B6b、B9b、S2 合并，避免重复改热点。

| 交办 | 只动 | 估算和验收 |
| --- | --- | --- |
| **L1c-1 飞书启动、机器人和渠道实例** | `auth/lark-readers-sync.ts`、`auth/lark-user.ts`、`auth/lark.ts`、`bot/lark-bot-check.ts`、`lark-bot-history.ts`、`lark-bot.ts`、`lark-bots.ts`、`lark-commands.ts`、`lark-guest.ts`、`lark-host.ts`、`lark-message-action.ts`、`bot/notifications.ts`、`bot/resources.ts`、`channel/instance.ts` | 约 470 行；`botResources` 的 `cfg` 收窄成 `{ defaultSpace: string }`，`extra` 只要求 `id: string` 且仍允许 `null`，现有调用形状不变；飞书 instance、guest、command、bot 启动测试不改就过；模块关闭不调用 `larkConfig` |
| **L1c-2 文档、身份和个人读取** | `docs/import.ts`、`lark-doc-filter.ts`、`lark-doc-write.ts`、`lark-docs.ts`、`lark-knowledge.ts`、`lark-wiki.ts`、`identity/forward-group.ts`、`lark-identity.ts`、`lark-invite.ts`、`rule-permissions.ts`、`knowledge/bases.ts`、`knowledge/reading.ts`、`lark-meetings.ts`、`lark-member-capture.ts`、`lark-personal.ts`、`personal/chats.ts`、`personal/messages.ts` | 约 500 行；文档、知识库、身份、会议和采集测试不改就过 |
| **L1c-3 消息、hooks、模块和工具** | `messages/doubao-send.ts`、`lark-history.ts`、`lark-mentions.ts`、`lark-send.ts`、`lark-watch.ts`、`mention-reply.ts`、`rule-context.ts`、`hooks/rules-context.ts`、`hooks/command-cards.ts`、`hooks/intake-meetings.ts`、`http/capture.ts`、`module/bind.ts`、`module/start.ts`、`tools/administration.ts`、`documents.ts`、`invite.ts`、`invites.ts`、`sending.ts` | 约 500 行；`doubao-send.ts` 的自测署名和其它消息配置一起迁到模块入口。`lark-watch.ts` 只迁剩余配置读取，`prefilterBatch` 已由 L1b-2 改调 `WatchChannel.defaultPrefilter`。消息、关注、模块 off、工具和 HTTP 测试不改就过。`module/cli.ts`、`module/http.ts` 已由 L1b-9 改完，不再重复 |

`doubaoApps(app.home, app.config)` 这一类调用不会被 `channelConfig` 守卫识别，因为成员读取发生在被调用函数里。L1b-5 要同时改 `src/adapters/backends/doubao/cli/doubao.ts`、`src/kernel/peers/peer-exec.ts`、`src/kernel/agent/session/session-cleanup.ts`、`run/dispatch.ts` 等调用方的参数；这些文件只做签名跟随，不再归其它 L1 批次。

### 3.4 schema 前的测试迁移

`test/` 当前有 116 个文件、288 处 `config.lark` 文本命中。数字会随在途交办合并变化；L1d-0 开工时以 `grep -rl "config\.lark" test` 的文件清单为准。结构守卫用的字符串夹具可以保留，其余类型访问必须在删除 `Config.lark` 前收口。B1b 新增的 `test/loops/rules/channel-context/engine.test.ts` 也在迁移范围内。

**L1d-0 测试配置入口**，约 750 行，只动 `test/helpers.ts` 和开工时上述命令列出的测试文件。先在 helper 提供一个读写原始模块段的入口：

```ts
type TestLarkConfig = z.infer<typeof channelsFields.lark>;
const testLarkConfigs = new WeakMap<App, TestLarkConfig>();
export function testLarkConfig(app: App): TestLarkConfig; // 直接 parse 原始段，写回并缓存同一对象
```

`testLarkConfig` 用 schema 直接解析 `(app.config as Record<string, unknown>).lark ?? {}`，不调用关闭模块时会抛错的 `moduleConfig`。第一次解析后把结果写回原始模块段并按 `app` 缓存；后续返回同一个可写对象，所以测试原有的字段赋值仍会进入配置。当前没有整段替换 `app.config.lark` 的测试，不增加第二个入口；将来出现真实调用点时再补。

测试里读取或修改 `app.config.lark` 的代码统一改用 `testLarkConfig(app)`；故意验证守卫的源码字符串不改。此批不要改 `src/**`、schema、模块开关或测试行为。等 B12–B15、B1b、B2b、B4c、B5b、B6b、B9b、S2、L2 以及 **L1b-1 至 L1b-10** 全部合并，先让各 L1b 批次完成自己的测试改动，再统一迁移 helper 和命令列出的全部文件。

验收：`Config` 仍有 `lark` 时 `pnpm run check` 通过；命令列出的文件里不再有会参与类型检查的 `config.lark` 成员访问；现有断言不变。新增关闭飞书模块的 helper 测试，断言 schema 缺省仍补齐、两次读取返回同一对象，字段就地修改后再次读取仍可见。

### 3.5 最后一批：schema 移入模块

**L1d schema 归模块**，约 800 行。它最后开工，只动：

- `src/kernel/config/channels.ts`、`src/core/config.ts`；把 `DEFAULT_SIGNATURE` 定义随飞书 schema 移走并删掉核心导出，`moveOldSettings` 暂时保留 `lark.mentions` 到顶层 `mentions` 的旧配置迁移；
- `src/kernel/modules/manifest.ts`、`src/kernel/identity/settings-sections.ts`；
- `src/adapters/channels/lark/module/config.ts`、`module.ts`，包括 `fields` 元数据；
- Telegram、OneBot 的模块配置声明；
- `test/helpers.ts` 把 schema 与类型来源换成模块的 `larkConfigSchema`/`LarkConfig`，保持直接解析原始段、写回和按 `app` 缓存的实现；`test/kernel/module-config.test.ts`、`test/kernel/config/` 下直接断言顶层渠道 schema 的测试；
- `scripts/doc-screens.ts` 改用飞书模块的配置入口设置演示 `appId` 和 `appSecretEnv`；
- `scripts/structure-baseline.json` 只在守卫实跑确认 0 后更新。

这批不要再批量修改其它测试、业务文件、设置路由、安装向导、飞书 hooks 或身份逻辑。验收：`Config` 类型没有 `lark`；`DEFAULT_SIGNATURE` 只在飞书模块定义，字段、`commands` 和 `lark` 三层缺省继续引用它；关闭模块时畸形的 `lark` 原值不解析，保存别的设置后仍原样保留，但旧字段 `lark.mentions` 仍按既有迁移移到顶层 `mentions`；启用模块时由 `moduleConfig` 校验；`channelConfig` 为 0；`rg 'App\["config"\]\["lark"\]|config\.lark' src/adapters scripts --glob '!scripts/structure-inventory.ts'` 无命中，守卫自己的诊断文字除外；`pnpm run check` 通过。

设置权限另做回归：非 owner 即使有 `settings.channels.edit`，修改 `lark.ownerOpenId`、`lark.capture` 或 `lark.knowledge` 仍返回 403；设置视图不出现 `ownerOpenId`、`appSecretEnv`、`bots`、`capture`、`knowledge`，`lark.commands` 仍显示在“助手”。模块关闭再同步后，飞书贡献的分区和权限路径全部移除。

### 3.6 热点文件归属

| 热点 | 唯一归属 | 先后和在途重叠 |
| --- | --- | --- |
| `src/kernel/channels/contract.ts` | L1b-1 | B5b、S2 已合并；同批新增 `botLink`、`workLink` 和 `isOwnApp`，L1b-6、L1b-8 只消费，不再改契约 |
| `src/kernel/channels/points.ts` | L1b-2 | B5b 已合并；同批补 `CaptureRouting`，L1b-4 只消费并登记实现。历史语义另建 `stored-semantics.ts` |
| `src/kernel/config/channels.ts` | L1b-5、随后 L1d | L1b-5 只提取 `DEFAULT_SIGNATURE` 并让三处缺省引用它，不搬 schema；L1d 把定义和 schema 一起移进飞书模块，删除核心导出 |
| `src/kernel/modules/manifest.ts` | L1b-5、随后 L1d | L1b-5 提取 `ModuleConfig`、让 `ModuleManifest.config` 使用它并加 `secretEnvKeys`、`secretEnvLiterals`；L1d 在同一类型上加 `fields`，严格串行 |
| `src/kernel/modules/config.ts` | L1b-5 | 同批提供 `rawModuleSection`；L1b-3 只调用，不再修改这个热点 |
| `src/adapters/channels/telegram/module.ts`、`onebot/module.ts` | L1b-5 | 两个模块各给现有 `tokenEnv` 增加 `secretEnvKeys` 声明；不改启动行为和 schema |
| `src/kernel/agent/run/own-run.ts` | L1b-5 | 模块密钥和核心保留密钥在这里合并去重；OpenAI embeddings 读取解析后的 `provider === "api"` 和核心 `apiKeyEnv`，不要求模块声明 |
| `src/loops/chat/channel-points.ts` | S2（已合并）、随后 L1b-7 | S2 已补 `chatContext`；B2b 已合并且没有修改此文件。L1b-7 扩充现有 `AssistantChannel`，不重写 S2 的能力 |
| `src/loops/intake/channel-points.ts` | L1b-2 | B6b 已合并；本批新增 `WatchChannel.defaultPrefilter` 和 `CaptureRouting` |
| `src/adapters/channels/lark/messages/lark-watch.ts` | B6b（已合并）、随后 L1b-2、最后 L1c-3 | L1b-2 只让 `prefilterBatch` 改调飞书 `WatchChannel.defaultPrefilter`；L1c-3 再迁剩余适配内配置读取，严格串行 |
| `src/loops/rules/channel-points.ts` | B1b（已合并）、随后 L1b-6 | L1b-6 只补 `isOwnApp`，不改 B1b 已有的 `chatBots` 和其它规则上下文方法 |
| `src/loops/situations/channel-points.ts` | B9b（已合并） | L1b-6 不改它 |
| `src/adapters/channels/lark/channel/instance.ts` | L1b-1、随后 L1c-1 | L1b-1 实现 `botLink`、`workLink` 和 `isOwnApp`；L1c-1 只把实例内部的配置读取换到模块入口，严格串行 |
| `src/adapters/channels/lark/module/bind.ts` | L1b-1、随后 L1c-3 | L1b-1 在非后台或备份节点早退前发一次 `LARK_BOT_SETTLED`，机器人未启用时由 `else` 发一次，启用路径保留 `.finally`；L1c-3 只迁移适配内部的配置读取 |
| `src/adapters/channels/lark/hooks/rules-context.ts` | B1b（已合并）、随后 L1b-6、最后 L1c-3 | L1b-6 登记 `isOwnApp`；L1c-3 只把适配内部的配置读取换到模块入口 |
| `src/adapters/channels/lark/hooks/kernel.ts` | B13a（已合并）、随后 B13b，最后 L1b-4 | 严格串行；L1b-4 只补配置语义，不重写前两批登记 |
| `src/adapters/channels/lark/module/http.ts` | B15（已合并）、随后 L1b-9 | 串行 |
| `src/kernel/asks/asks.ts` | L2（已合并）、随后 L1b-8 | L2 只删旧审批守卫，L1b-8 只改链接函数 |
| `src/kernel/asks/notify-read.ts` | B13a（已合并）、随后 L1b-8 | B13a 已提供 `ownerReadsOf`；L1b-8 把最后的 `config.lark.enabled` 闸门换成实例存在判断，模块关闭或机器人未启用时都不补查 |
| `src/adapters/channels/lark/ui-link.ts`、`cards/lark-asks.ts` | L1b-8 | 新建共享的 ask/view 链接入口；卡片按钮及行为变更回答前后的卡面统一消费，不把 AppLink 写回通用存储 |
| `src/adapters/channels/lark/bot/replies.ts` | L1b-8 | 配置参数收窄成只含 `ownerOpenId`；线程发送入口按 `meta.ask`/`meta.view` 调共享链接入口，普通发送和主人私聊回退共用转换后的正文，不下沉到 `lark-send.ts` |
| `src/adapters/channels/lark/messages/doubao-send.ts` | L1c-3 | B14 已把自测移入飞书适配；本批迁移剩余的 `commands.signature` 读取 |
| `src/adapters/channels/lark/messages/lark-send.ts` | L1c-3 | L1b-8 不改通用发送封装，避免与适配内部配置迁移重叠 |
| `src/kernel/modules/plugins/services/notifier.ts` | L1b-8 | B13a 已合并且没有修改此文件；L1b-10 只处理本批合并后剩余的调用方，不再改此文件 |
| `src/core/users.ts` | L1b-10 | B13a 已合并；仍等第 3 期身份收尾和 B4c |
| `src/app/http/runs.ts` | L1b-7 | L1b-1 不碰该路由 |
| `src/app/http/settings.ts`、`src/app/setup/channels.ts` | L1b-9 | L1b-9 已完成；L1d 不再碰功能逻辑 |
| `src/adapters/channels/lark/module/config.ts` | L1b-5 先建入口，L1d 搬 schema | 两批改同一文件，明确串行；L1c 只调用入口 |
| `src/adapters/channels/lark/hooks/index.ts` | L1b-3、随后 L1b-4、最后 L1b-10 | 三批各自只加本批 hook 的 import，严格串行 |
| `src/adapters/channels/lark/module.ts` | L1b-5、随后 L1d | L1b-5 先挂配置声明，L1d 再换成模块内 schema 和字段元数据 |
| `test/helpers.ts` 和 `grep -rl "config\.lark" test` 列出的测试文件 | L1d-0、随后 L1d | 当前是 116 个，包含 `test/loops/rules/channel-context/engine.test.ts`；L1d-0 等 L1b 全部合并后重跑命令并迁移全部访问，L1d 只更新 helper 的 schema 与类型来源，不再批量改测试 |

B12、B2b、B4c、B5b、S2 当前没有和 30 个清单文件完全相同的稳定业务文件，重叠集中在 hooks、契约或 `larkOpenIdOf` 的调用方。B13a、B13b、B14、B15、B1b、B6b、L2 的直接重叠已在表中点名。B9b 与 L1b-6 共用持续跟进契约热点，业务文件按上表分开。

## 四、没确认的地方

1. **关闭模块后如何解释历史数据。** 推荐保留 `StoredChannelSemantics`，从 `registeredExtensions` 取无网络、无写入的解释器。若模块关闭必须连解释器也完全不可见，就要把代发标记和所有主体先迁成通用消息元数据与 `identities`，工作量会超过一件 800 行交办。

2. **助手目录关闭模块后是否还展示。** 推荐不展示飞书助手，并禁止增删改；已有规则仍显示自己保存的机器人 id，重新启用模块后恢复目录。若要在关闭时继续展示，就需要一个能读取关闭模块原始设置的通用只读契约，当前 `moduleConfig` 不提供这种语义。

3. **预筛缺省不固化。** 未设置 `knobs.prefilter` 时，每次经 `WatchChannel.defaultPrefilter(app)` 读取；不做存量迁移。这样保留全开部署修改全局开关立即影响存量关注的行为，模块关闭时才回 `true`。

4. **敏感环境变量的关闭语义。** 模块密钥由 `ModuleConfig.secretEnvKeys` 和 `secretEnvLiterals` 声明，飞书、Telegram、OneBot 从全部模块清单汇总。核心保留密钥不挂 manifest；embeddings 继续由 `own-run.ts` 读取顶层 `apiKeyEnv`。两类合并去重，避免关闭任一渠道模块后遗漏仍留在进程环境里的密钥。

5. **B4c 的精确文件表没在当前分支或设计文档中查到。** 当前能确认 B4 主批覆盖命令和凭据，可能与 `own-run.ts` 的安全处理或 `larkOpenIdOf` 调用方相邻。拆 L1b-5、L1b-10 前要以 B4c 最终提交再做一次 `git diff --name-only`；推荐让 B4c 先合。

6. **`restructure.md` 和 `channels.md` 的数字已失效。** 2.8 节写 43 个渠道外文件，当前守卫基线是 30。原 L1 只列 7 个文件也不成立：这 30 个文件清零后，还有 49 个飞书适配文件和若干“传整个 Config”的间接调用方。推荐评审本稿后再改总设计数字，不在本交办顺手更新旧文档。

7. **原方案把 schema 搬迁估成一件约 600 行。** 只有在 L1b、L1c 和 L1d-0 先完成后，最后一批才能收在约 800 行。这个估算包含 schema、字段级设置元数据和直接断言配置形状的测试；不要把 49 个适配文件塞进最后一批。

8. **设置页和安装向导不应作为永久例外。** 它们位于组装层，可以知道模块 id，但只能在模块启用时经 `moduleConfig` 读写。`core/users.ts` 也不是例外：核心最终不保留 `larkOpenIdOf` 这种渠道专用名字。

9. **`lark.mentions` 是原值保留的临时例外。** `core/config.ts` 的 `moveOldSettings` 已把它迁到顶层 `mentions`，L1d 保留这条兼容逻辑。因此“关闭模块时原样保留”不包含这个旧字段；过完兼容窗口后再单独删除迁移。

10. **B13b 的接口形状还没确认。** B1b 的 `chatBots` 已合并（`src/loops/rules/channel-points.ts:38`），B13a 的 `ownerReadsOf` 也已合并；B13b 的引用判断仍未确认。L1b-4 开工前要对 B13b 的合并提交运行 `git diff --name-only` 并读实际接口；能力没有按本文假设提供时，先改契约和热点归属再编码。

11. **B15 的 `appLogin` 保持字符串形状。** 它只承载客户端免跳转登录用的应用 id，不扩成带 `link` 的对象。L1b-1 先在渠道契约和飞书实例提供 `workLink(path)`；L1b-8 随后让飞书卡片消费它，内核 `asks.ts` 只保留普通网页链接。因此不用修改 `channels.md` 的 B15 和会话字段设计。

12. **采集按会话绑定仍是飞书专用内核代码。**（已拆出单做，2026-12-18：四个函数带 `channel`，绑定和副本 URI 归飞书 `captureRouting`。） L1b-4 不改 `captureSpace` 的签名，也不搬 `chatBinding`、批量绑定和 `lark:` 材料 URI，所以本稿只能验收“渠道配置读取为 0”。推荐随后单独拆一件采集路由结构交办，改完全部调用方后再验收“内核不认识渠道”。

第 5 期最终可以保留的例外只有两类：飞书适配内部经 `larkConfig` 读取本模块配置；组装层按模块 id 决定是否显示设置和向导。两类都不允许再出现 `app.config.lark`，也不计入渠道外业务读取。第 12 项是待清理的结构债，不是永久例外。
