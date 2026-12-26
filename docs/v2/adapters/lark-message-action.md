# 飞书快捷操作

消息菜单、聊天框加号和机器人私聊共用 `/lark/`。消息菜单和加号共用原来的侧边栏链接。后两个入口不依赖选中的消息。工作台打开应用仍进主站。2026-12-20 已用模拟飞书客户端和浏览器验证，真机待验。

## 1. 飞书提供什么（按开放平台文档核对过）

| 项 | 内容 |
| --- | --- |
| **聊天框加号** | [getTriggerContext](https://open.feishu.cn/document/web-app/gadget-api/open-ability/chat/gettriggercontext) 返回 `openChatId` 和 `bizType`。按会话 ID 查 `chat_mode`，不从 `bizType` 猜私聊或群聊。 |
| **机器人私聊快捷操作** | 不依赖触发码。按登录账号打开建群页。 |
| **消息快捷操作** | 消息右键或长按 → 操作菜单里出现应用；可一次选多条，最多 20 条。 |
| **支持的消息** | 文本、富文本、图片、文件、视频、卡片。其他类型也会传过来，但只给一句“该消息类型暂不支持”，`support: false`。 |
| **开发者后台配置** | 网页应用能力页 → 添加场景“消息快捷操作”，填承接页的 AppLink。桌面端必须是侧边栏：`https://applink.feishu.cn/client/web_app/open?appId=<appId>&mode=sidebar`。发布新版本后，在应用可用范围内的人才看得到。 |
| **怎么认出是从快捷操作打开的** | 桌面端 URL 带 `from=message_action`，移动端带 `required_launch_ability=message_action`；两端都带 `bdp_launch_query`，是一段 JSON，其中 `__trigger_id__` 就是 triggerCode。 |
| **取消息** | 前端调 `tt.getBlockActionSourceDetail({ triggerCode })`。返回 `content.actionTime` 和 `content.messages[]`：`messageType`、`sender { name, open_id }`、`createTime`（秒）、`support`、`content`（JSON 字符串，格式同消息接口）、`status`、`openChatId`、`openMessageId`（后两个要飞书 3.40 以上）。 |
| **鉴权** | 这个 JSAPI 要先 `h5sdk.config` 鉴权（`requestAccess` 不用）。服务端用 tenant_access_token 调 `POST /open-apis/jssdk/ticket/get` 拿 jsapi_ticket（有效 7200 秒，文档要求全局缓存，频繁取会被限流），再按 `jsapi_ticket=…&noncestr=…&timestamp=…&url=…` 的顺序拼串做 SHA-1。`url` 是页面地址去掉 `#` 之后的部分，**要带 `?` 后面的参数**；签名 10 分钟有效、不能重复用。页面域名要在 H5 可信域名里（现有的网页应用配置已经要求加）。 |
| **图片、文件、视频** | `content` 里给的是 `https://open.feishu.cn/open-apis/im/v1/images/<key>` 这类地址，用**同一个应用**的 tenant_access_token 下载。 |
| **错误码** | 42301 triggerCode 为空、42302 不合法、42303 未登录、42304 取消息失败（服务台匿名用户必定失败）、42305 服务不可用。 |

文档里没写、要真机确认的：

- 后台填的是不带 `lk_target_url` 的 AppLink 时打开的是网页应用主页 `/lark/`；飞书把 `from`、`bdp_launch_query` 加在 `?` 里，`#` 路由不受影响。真机检查加号菜单在桌面和手机上能否带回触发码。
- `openChatId` 是否就是机器人和 lark-cli 用的 `chat_id`（按飞书 ID 说明，chat_id 在租户内跨应用一致，应该是）。
- 桌面端侧边栏里 `h5sdk.config` 的签名是否认 `?from=…&bdp_launch_query=…` 这一整串。

## 2. 在 omem 里怎么接

### 2.1 页面

[聊天框加号](https://open.feishu.cn/document/ukTMukTMukTM/ukDN1YjL5QTN24SO0UjN)在桌面端带 `from=plus_menu_p2p` 或 `from=plus_menu_group`，移动端带 `required_launch_ability=chat_action`。加号和消息菜单都可能带 `bdp_launch_query`，`shortcut.ts` 先认场景，再从里面取 `__trigger_id__` 或 `trigger_id`。只带触发参数时保留消息菜单的旧行为。

页面仍识别 `shortcut=chat` 和 `shortcut=create`。普通授权回跳时 `LarkApp.vue` 保留入口参数。超出回跳长度上限的参数暂存本标签页，回跳后取回并清除。

加号菜单调用 `getTriggerContext` 后，页面展示群名或私聊对方，提交按钮写明是否邀请机器人。没认出会话就提示重试，也可以写明联系人另建群。机器人私聊入口直接填建群要求。

消息快捷操作页从上到下：

1. **选中的消息**：发送人、时间、正文（`messageText` 同一套解析，富文本和卡片转成文字），图片和文件显示成附件行；`support: false` 的那条标明“飞书没给内容”。
2. **要做什么**：一个输入框，下面几个常用做法当快捷词（整理成事项、查清楚原因、起草回复、记下来），点了填进输入框，不直接提交。
3. **结果发到哪**（分段控件）：
   - **机器人私聊**（默认）：交给本人和机器人的私聊会话，和在私聊里发消息一样排队、回复。
   - **当前群聊**（消息来自群时才有）：页面拿到消息后 `POST /api/lark/message-action/source { chatId }`（`chatSource`）问这个会话是群还是单聊、机器人在不在：先用机器人的 `is_in_chat` 和 `chat.get`；机器人不在时用**发起这次操作的人自己的飞书登录**只读 `im chats get` 和 `is_in_chat`（本人用 lark-cli 的登录，成员用他在 omem 里连的飞书，`asLarkUser`，不借本人的）：发起人一定在消息所在的会话里，本人却不一定在。omem 采集过的会话名和类型只用于本人。机器人在群里，或提交的人在群里并且能拉人（本人；成员要在飞书连接里授权了“拉人进群”），才给这一项。回答作为对选中的**最后一条**消息（按时间，撤回的不算）的回复发在原群里，没有“收到”卡片，思考气泡挂在那条消息上；提示词里写明群里的人都看得到、本人那句要求他们看不到。机器人不在时用提交的人自己的身份把 omem 自己的机器人拉进来（本人用 lark-cli 的登录，成员用他的连接，`asLarkUser` + `inviteOwnBot`；写 `audit_events` 的 `lark.invite-own-bot`，actor 是提交的人，`via: message-action`）：在页面上选“当前群聊”就是他的同意。成员用时，机器人在群里就由机器人核对他在群成员里（不在的连群名也不返回）；机器人不在时按他自己的登录认会话和是否在群里，没连飞书或没授权“拉人进群”时页面说明原因并给授权链接（`authorize`，登录页带 `features=chat-invite`，授权的是 omem 自己应用的用户身份）；要引用的消息机器人读得到时还要核对它在这个群里，防止拿别的群的消息 id 让机器人回到别处。这一轮的空间按群的采集空间（`captureSpace`）。“起草回复”这个快捷词在这一档换成“回复这条消息…”。
   - **新建跟踪群**：机器人建一个群（`createChatAsBot`，群名默认“跟进：<要做什么>”，可改），群主是提交的人；提交人可勾选把消息的发送人一起拉进来（用主应用的 open_id）。这件事在这个群里处理和回复，之后在群里接着说。
4. **交出去**：提交后页面显示“已交给助手”，带一个按钮打开对应的私聊或群（`https://applink.feishu.cn/client/chat/open?openChatId=…`），侧边栏可以直接关。

### 2.2 服务端

**识别和撤回**

- `POST /api/lark/message-action/source` 接收 `chatId`、可选的 `messageIds` 或 `chatShortcut`。群聊核对机器人和提交人能否操作。加号打开私聊时，用提交人的 `im +chat-list --types p2p` 在最近 300 个私聊中按会话 ID 查找对方，只认用户。
- 实例主人和获授 `lark.recall` 的成员可以撤回。成员先用当前应用的身份核对群成员名单，私聊用自己的飞书连接核对最近 300 个单聊。预览和提交都要核实。
- 选中的消息及其直接回复的原消息由主机器人读取。仅返回同会话、未删除且发送应用 ID 属于主机器人的撤回目标。确认后 `POST /api/lark/message-action/recall` 再查一次，撤回目标并写 `lark.recall`。飞书的撤回时限仍然生效。

**没有选中消息**

- `POST /api/lark/chat-action` 要求 `ask.send`。传 `action=here`、`chatId`、`instruction` 时复用 `ensureBotHere`，提交人才会邀请机器人。群里不发收件卡，不引用消息。邀请被拒或等待群管理员批准时不启动处理。邀请记 `lark.invite-own-bot`，来源为 `chat-action`。
- `action=create` 在机器人私聊启动一轮。传了私聊 ID 就重新查对方，查不到不提交。工具根据这次运行的 `larkQuickCreate` 加入核实的对方，接受空的补充名单。成员用自己的连接查人，不和本人的个人登录混用 open_id。AI 负责查拼音、核对候选和拟群名。
- `postAnswer` 的请求独立排队，不并入另一轮或长任务。建群和群操作的权限见 [渠道身份](channel-identity.md)。

**选中消息**

- **签名接口** `POST /api/lark/jsapi-sign { url }` → `{ appId, timestamp, nonceStr, signature }`。只给已登录的会话（`self`），要求 `lark.webApp` 打开；`url` 的来源必须是设置里的网页地址（`webUrl`），防止拿去给别的页面签名。jsapi_ticket 用主机器人的应用身份取（`/open-apis/jssdk/ticket/get`），按到期时间缓存在内存，提前五分钟换。
- **提交接口** `POST /api/lark/message-action { messages, instruction, deliver: "dm" | "group" | "here", groupName?, inviteSenders? }`（权限同 `POST /api/ask`）：
  - 消息内容来自前端（飞书只把它交给页面），宿主只当材料：正文按外来内容检查（`guard.ts`）提示，指令只认本人在输入框里写的那句。
  - 拼成一轮交给 `receive()`：`text` 是本人写的指令；`context` 是选中的消息（同合并转发的写法：`- 发送人 时间: 正文`），加上“来自 chat_id=…，消息 id …；要看前后文用 lark_read 按时间读这个会话”。`contextLabel` 写“快捷操作选中的消息”。
  - 选私聊或新建跟踪群时，先由机器人在目标会话发一张“收到，正在处理”卡片（要做什么、几条、来自哪个群），这一轮以它为 `externalMessageId`，回答引用它，卡片下面有思考气泡。私聊的会话 id：本人用记下的 `lark_owner_chat`；没有记下的（成员、本人从没私聊过）按 open_id 发卡片，飞书回的 `chat_id` 就是私聊（`sendLark` 现在带回 `chatId`）。
  - `deliver: dm` 时地址是和机器人的私聊会话（和私聊发消息同一个线程）；`group` 时先建群，再以该群为地址 `receive()`。
  - 没人在渠道里等这一轮的回答，所以这一轮带 `postAnswer`（`inbox.ts`）：回答由宿主用 `deliverToThread` 发进会话（`jobs.ts`，和卡片操作、交办结果同一条路），失败时也发一句。
  - 建群走 `createChatAsBot` 原有的审计（`lark.chat-create`）。
- **看前后文**：机器人多半不在原来的群里，读前后文靠本人身份的 `lark_read`（lark-cli，只读）。成员用这个功能时按他自己的飞书连接读，没有连接就只有选中的这几条，回复里说明。不新增任何以本人身份写飞书的路径。
- **图片、文件、视频**：提交时服务端用主应用的身份按 `content` 里的地址下载（只认 `open.feishu.cn` 等飞书域名下 `/open-apis/im/v1/` 的地址），存成这一轮的附件（`agents/attachments.ts`，和网页对话里贴的文件一样，正文里写 `[图片N]` / `[文件N]`）；地址下载不了时按消息 id 和资源 key 再用本人身份或机器人读一次（`messageResourceFile`）；都不行或超过 50 MB 的写明没取到。富文本里的图片同样处理。

### 2.3 设置

设置 → 渠道 → 飞书机器人 → 飞书网页应用提供三个入口。消息快捷操作和聊天框加号都填 `https://applink.feishu.cn/client/web_app/open?appId=<主机器人 appId>&mode=sidebar`。仅机器人私聊快捷操作加上 `reload=true` 和 `lk_target_url`，目标为编码后的 `<网页地址>/lark/?shortcut=create`。在开发者后台分别填写并发布。

### 2.4 签名建群

签名里放的是 `/lark/r/<随机码>`，跳到 `/lark/#/reception/<随机码>`（以前发出去的这种地址照样能用），直接打开 `Reception.vue`，跳过工作台、飞书 JSSDK 和 omem 登录。访客不需要账号。页面不提交点击者信息，也没有指定群主、群名或其他成员的参数。

| 接口 | 约束 |
| --- | --- |
| `GET`、`PUT /api/lark/reception` | 只读写当前账号的设置，需 `lark.reception`。生成时绑定主应用、创建人的飞书身份、群名模板、自动改名开关和显示的文字。停用会删除旧码。 |
| `POST /api/lark/reception/preview` | 传签名随机码，返回群主显示名和 10 分钟内有效的确认码。标签页刷新可以带回原确认码。打开页面不会创建群。 |
| `POST /api/lark/reception/create` | 两个码要匹配。重新检查权限和绑定，机器人建群，核实内部群和群主后获取[群分享链接](https://open.feishu.cn/document/server-docs/group/chat/link)。 |

群名由服务端展开 `{姓名}`、`{日期}`、`{时间}`、`{序号}`，最长 60 字。序号按链接分配，保存模板不重置，建群失败可能跳号。重复提交共用一次请求，飞书按同一 UUID 去重。建群成功但取链接失败时只重试取链接。

**自动改群名**（`bot/reception-name.ts`，链接上的 `rename`，默认开）。建群时在 `kv` 记一条 `lark.reception.chat.<chat_id>`：给谁建的、哪个应用、模板拼出来的名字。主机器人收到群里的话以后，静一分钟（一直有人说最多等五分钟）取开头 20 条消息，用 `lark-group-name` 任务问一次模型，24 个字以内；看不出是什么事就等下一条消息，最多看 5 次、7 天。改之前核对现在的群名还是模板拼的那个，问模型前后各核对一次，有人改过就不动。用机器人的身份改，审计记 `lark.reception.named`。停用链接、关掉开关、收回权限或换了应用以后，还没改的不再改。

**链接显示的文字**用飞书的[链接预览](https://open.feishu.cn/document/development-link-preview/link-preview-development-guide)：应用登记网址规则，飞书展示链接时发 `url.preview.get` 来取标题，三秒内答。主机器人的长连接回 `{ inline: { title } }`，只认还有效的签名链接，别的地址回空，飞书照旧显示网址。限制：规则只能是域名，不能是 IP；应用要发布过；只有可用范围里的人看得到。登记没有开放接口，卡片上写步骤，飞书来取过一次就在 `lark.reception.preview.seen` 记下日期，页面写“已经生效”。飞书的文档只写了消息和群置顶两种场景，个人签名是它在社区文章里介绍的用法，真机还没验过。

每个服务进程按来源 IP 限制 10 分钟 5 次，按群主限制每小时 20 次。确认码和短期计数存在进程内存中。停用签名不撤销已给出的飞书入群链接。飞书入群链接有效期选 7 天，最终由飞书校验能否加入。

## 3. 和现有做法的关系

| | 合并转发给机器人 | 消息快捷操作 |
| --- | --- | --- |
| 步骤 | 选消息 → 转发 → 选机器人 → 再发一句要做什么 | 选消息 → 更多 → omem → 写一句 → 交出 |
| 来源会话 | 拿不到（合并转发里没有原群） | 有 `openChatId`，能按时间读前后文 |
| 多少条 | 不限 | 最多 20 条 |
| 结果 | 回在私聊 | 机器人私聊、当前群聊或新建跟踪群 |
| 手机 | 可用 | 可用（全屏打开） |

转发照常能用，两者进同一个 `receive()`。

## 4. 定下来的（本人 2026-12-06）

1. 结果默认发到机器人私聊，建跟踪群是选项。
2. 建群时默认不拉发送人，可以勾选（成员也可以，勾选就是他的同意，由机器人拉）。机器人自己发的消息不算发送人。
3. 跟踪群第一期是普通群会话，不绑“持续跟进”。
4. 图片、文件、视频第一期就带上（本人：“将消息原样给 AI 处理”）。
5. 消息在群里时多一项“当前群聊”：机器人不在就直接拉进来，引用那条消息回复（本人 2026-12-07）。
6. 成员和本人一样：机器人不在时用成员自己的身份拉，也能勾选拉发送人（本人 2026-12-07：“机器人需要有跟我操作同等的权限，也能代表同事做同样的操作”）。

## 5. 验收

- 从私聊加号建群时核对对方，另外指定重名的人时先问。机器人私聊入口允许只写主题。群聊加号直接在群里处理。
- 选中直接回复机器人消息的那条回复，撤回后只剩回复。对其他应用消息、其他人消息和已撤回消息不提供撤回。

- 后台配好场景并发版后，桌面端在一条群消息上点“更多 → omem”，侧边栏打开，看到这条消息；写“整理成事项”交出，机器人私聊里出现回复。
- 一次选 3 条，选“新建跟踪群”，机器人建群并在群里先发卡片，回复也在群里。
- 在机器人不在的群里选一条消息，选“当前群聊”交出：机器人被拉进群，回答引用那条消息回在群里。
- 机器人不在的群里选消息，回复里引用了前后文（来自本人的 lark_read）。
- 从工作台直接打开应用，仍然登录后进主站首页。
- 签名接口拒绝别的域名的 `url`。
