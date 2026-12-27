# 渠道与分享

渠道是你在 omem 网页之外和助手说话的地方：飞书、Telegram、QQ / 微信，以及插件加的聊天平台。这一页讲怎么接入、后台要开什么权限、每个开关管什么，最后是分享链接的设置。

对应网页的 **设置 → 渠道与协作 → 渠道** 和 **设置 → 渠道与协作 → 分享**。飞书能做什么见[飞书](../features/lark)。

## 装好后通常要设的

1. 在运行 omem 的机器上运行 `omem setup`，选 **渠道**，勾上要接的平台，照提示走完。
2. 接飞书的话，回到网页 **设置 → 渠道 → 机器人权限与事件** 点一次 **检查**。
3. 在 **设置 → 设备 → 网页地址** 填一个你在手机和飞书里能打开的地址。没有它，卡片上的网页链接和只读分享都不会出现。

不接任何渠道也能用，直接在网页里对话。

## 接入飞书

飞书分两部分，可以只接一个：

| 部分 | 用来做什么 | 用谁的身份 |
| --- | --- | --- |
| **飞书机器人** | 私聊和群里回答你、发卡片和通知、进会记录 | 应用自己的身份 |
| **个人采集** | 读你能看到的消息、文档、知识库、日程和妙记 | 你本人，用自带的 `lark-cli` 登录，默认只读 |

### 准备

- omem 已经装好并能启动，见[安装与第一次使用](../guide/getting-started)。`lark-cli` 随 omem 一起装，不用另装。
- 你的飞书账号能在企业里创建自建应用。没有这个权限时，请管理员建好应用，把 App ID 给你绑定。
- 不需要公网地址。机器人用长连接收事件，机器能访问外网就行。

### 第 1 步：绑定机器人

运行 `omem setup` → **渠道**，勾上 **飞书机器人（私聊指挥、群聊/话题会话、通知）**，接着选用哪个应用：

| 选项 | 适合 | 权限和事件 |
| --- | --- | --- |
| **创建新的机器人：扫码** | 第一次接入，推荐 | 扫码确认后自动开好 |
| **绑定列出来的应用** | 这台机器上用过的应用 | 缺权限时提示你再扫一次补齐 |
| **绑定其他已有应用：输入 App ID 后扫码** | 管理员替你建好的应用 | 扫码确认后自动补齐 |
| **手动填 App Secret（不推荐）** | 扫不了码 | 要自己在开发者后台配，见[手动配置应用](#手动配置应用) |

扫码后在飞书里确认应用和权限，终端会自动继续。扫码的人登记为 omem 的主人，只有主人和 omem 成员能指挥机器人。密钥存在数据目录的 `secrets/lark.json`，`config.json` 里只记 App ID。

接着会问要不要添加更多机器人，每个由一个 Agent 档案回答。暂时用不上就选否，以后也能在网页里加。

### 第 2 步：登录个人采集

同一个向导会接着问 **读取你自己的飞书**：

| 选项 | 读什么 |
| --- | --- |
| **所有有新消息的会话** | 群和私聊都读，按会话类型决定存不存 |
| **只读订阅的会话 + @我 的消息**（默认） | 之后在 **设置 → 采集 → 消息采集** 里挑会话 |
| **不读** | 只用机器人 |

再依次选读不读日程、妙记，下不下载图片和文件，跟不跟消息里的文档链接。然后用 `lark-cli` 扫码登录你的飞书，最后确认 **开启定时采集（每 10 分钟）**。

::: warning 企业审批
有的企业要管理员审批新权限，批下来之前相关功能用不了。审批通过后，如果应用还显示有未发布的改动，到开发者后台发布一个新版本。
:::

### 第 3 步：启动并验证

运行 `omem service restart` 让机器人连上，再逐项试：

1. 在飞书里搜到机器人，私聊它一句。能收到回答，说明应用、密钥和主人都对了。
2. 把机器人拉进一个群，`@` 它提问。
3. 打开 **设置 → 渠道**，“飞书机器人”右上角应该写着 **已绑定 · 本人已确认**。
4. 在 **机器人权限与事件** 点 **检查**，看有没有缺的。

机器人回“还没有绑定主人”时，把它回的那串 open_id 填进 **设置 → 渠道 → 飞书机器人 → 本人 open_id**，再重启服务。

### 第 4 步：填网页地址

在 **设置 → 设备 → 网页地址** 填一个在飞书里能打开的地址，局域网 IP、VPN 地址或域名都行。之后卡片上的“打开链接”、回答里的只读分享、交互页面才有地址可用，见[成员与多台设备](./team)。

### 常见问题

| 现象 | 怎么办 |
| --- | --- |
| 机器人完全不回 | 确认 **启用飞书机器人** 是开的，服务在运行，改过应用以后重启过 |
| 私聊能回，群里 `@` 不回 | 点 **检查**，看是不是缺群消息权限或“收消息”事件，补齐后发布新版本 |
| 点卡片按钮没反应 | **检查** 里看“卡片回调”，要订阅 `card.action.trigger` |
| 同事 `@` 机器人没反应 | 默认只答成员。把他加成[成员](./team)，或打开[访客提问](./reply#访客提问) |
| 检查显示“已订阅但线上版本还没有” | 到开发者后台发布一个新版本 |
| 消息一直没采集进来 | 看 **设置 → 定时任务** 里飞书采集开没开，再看采集范围是不是“只读订阅的” |
| 提示 lark-cli 登录失效 | 重新运行 `omem setup` → **渠道**，按提示登录 |

## 权限清单

### 怎么检查和补齐

**设置 → 渠道 → 机器人权限与事件** 点 **检查**，会按应用列出缺的权限、事件和卡片回调。

- **扫码更新**：把权限、事件和回调一次补齐。主机器人由实例主人扫，成员的助手由成员在 **账号 → 我的助手** 里扫。
- **命令行**：`omem lark bot-permissions` 列出主机器人缺的权限和申请链接，加 `--scan` 直接扫码补齐。
- **个人登录**：`omem lark user-permissions` 检查读知识库和写文档的授权，加 `--grant` 发起授权。

新权限可能要管理员审批，新事件要发布新版本才生效。

### 机器人的权限（应用身份）

| 用途 | 权限 |
| --- | --- |
| **收发消息** | `im:message`、`im:message:send_as_bot`、`im:message:update`、`im:message:readonly`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message.group_at_msg.include_bot:readonly`、`im:message.group_msg`、`im:resource` |
| **表情、Pin、撤回、加急** | `im:message.reactions:read`、`im:message.reactions:write_only`、`im:message.pins:read`、`im:message.pins:write_only`、`im:message:recall`、`im:message.urgent` |
| **建群、改群名、拉人** | `im:chat:read`、`im:chat.members:read`、`im:chat:create`、`im:chat:update`、`im:chat.members:write_only` |
| **认人** | `contact:user.base:readonly`、`contact:contact.base:readonly`、`contact:user.employee_id:readonly`、`contact:user.email:readonly`、`contact:user.id:readonly` |
| **卡片和应用信息** | `application:bot.basic_info:read`、`cardkit:card:read`、`cardkit:card:write` |
| **文档和知识库** | `docx:document:readonly`、`docx:document:create`、`docx:document:write_only`、`docs:permission.setting:write_only`、`docs:permission.member:create`、`docs:document.content:read`、`docs:document.comment:read`、`docs:document.comment:create`、`drive:drive.metadata:readonly`、`drive:file:download`、`drive:file:upload`、`wiki:wiki:readonly`、`wiki:node:read`、`sheets:spreadsheet:read` |
| **日程和任务** | `calendar:calendar:read`、`calendar:calendar.event:read`、`calendar:calendar.event:create`、`calendar:calendar.event:update`、`calendar:calendar.free_busy:read`、`task:task:read`、`task:task:write`、`task:tasklist:read` |
| **进会** | `vc:meeting.meetingevent:read`、`vc:meeting.bot.join:write`、`vc:meeting.message:write` |
| **文档变化的规则** | `docs:event:subscribe`、`docs:event.document_edited:read`、`base:record:read`、`base:field:read` |

“群里有人发起会议时”的规则另外要 `vc:meeting.meetingid:read` 或 `vc:meeting:readonly`，开通一项就行。扫码不带这一项，规则页的检查会给出申请链接。

### 你本人的权限（用户身份）

扫码时会一起申请。只有成员在账号页用这个应用连接飞书，或者 `lark-cli` 也用这个应用时才用得到。

| 用途 | 权限 |
| --- | --- |
| **后台保持登录** | `offline_access` |
| **读消息** | `im:chat:read`、`im:message:readonly`、`im:message.group_msg:get_as_user`、`im:message.p2p_msg:get_as_user`、`im:resource`、`search:message`、`contact:user.base:readonly` |
| **拉人进群** | `im:chat.members:write_only` |
| **读文档和知识库** | `docx:document:readonly`、`docs:document.content:read`、`docs:document.media:download`、`docs:document.comment:read`、`docs:permission.member:auth`、`board:whiteboard:node:read`、`drive:file:download`、`drive:drive.metadata:readonly`、`search:docs:read`、`space:document:retrieve`、`wiki:wiki:readonly`、`wiki:node:read`、`wiki:node:retrieve`、`wiki:space:read`、`wiki:space:retrieve` |
| **写文档和评论** | `docx:document:create`、`docx:document:write_only`、`docs:document.media:upload`、`docs:document.comment:create`、`docs:document.comment:update`、`wiki:node:create`、`wiki:node:move`、`wiki:node:copy`、`space:document:move` |
| **读表格** | `sheets:spreadsheet:read`、`sheets:spreadsheet.meta:read`、`base:app:read`、`base:table:read`、`base:field:read`、`base:record:read`、`base:view:read` |
| **写表格** | `sheets:spreadsheet:create`、`sheets:spreadsheet:write_only`、`sheets:spreadsheet.meta:write_only`、`base:app:create`、`base:app:update`、`base:table:create`、`base:table:update`、`base:field:create`、`base:field:update`、`base:record:create`、`base:record:update`、`base:view:write_only` |
| **日程、妙记、会议** | `calendar:calendar:read`、`calendar:calendar.event:read`、`minutes:minutes:readonly`、`minutes:minutes.search:read`、`minutes:minutes.artifacts:read`、`vc:note:read`、`vc:meeting.meetingevent:read` |
| **订阅文档变化** | `docs:event:subscribe` |
| **豆包云端 AI** | 必需：`doubao:session:write`、`doubao:session.event:write`、`doubao:session.message.stream:read`。可选：`doubao:session:read`、`doubao:session:list`、`doubao:session.event:read`、`doubao:session.message:read`、`doubao:session.artifact:read`、`doubao:file:write`、`doubao:model:read`、`doubao:project:read`、`doubao:project:write` |

让成员用飞书登录 omem 网页时，还要加 `contact:user.email:readonly`（用户身份），并在开发者后台的安全设置里，把 `<网页地址>/api/auth/lark/callback` 加进重定向 URL。登录设置见[成员与多台设备](./team)。

### 事件和回调

接收方式都选**长连接**。

| 名称 | 用来做什么 | 必需 |
| --- | --- | --- |
| `im.message.receive_v1` | 收私聊和群消息 | 是 |
| `im.message.recalled_v1` | 撤回提问就停止任务 | 是 |
| `im.message.reaction.created_v1`、`im.message.reaction.deleted_v1` | 表情反馈 | 是 |
| `card.action.trigger`（卡片回调） | 卡片按钮和表单 | 是 |
| `im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1` | 机器人进群、被移出群 | 建议 |
| `im.chat.member.user.added_v1`、`im.chat.updated_v1`、`im.chat.disbanded_v1` | 有人进群、群名变化、群解散，持续跟进和交接规则要用 | 按需 |
| `drive.file.edit_v1`、`drive.file.bitable_record_changed_v1`、`drive.file.bitable_field_changed_v1`、`drive.notice.comment_add_v1` | 文档变化的规则 | 按需 |
| `vc.bot.meeting_invited_v1` | 在会议里直接邀请机器人 | 按需，扫码不带，要自己订阅 |

想在你入会时立刻收到消息，还要给 `lark-cli` 用的应用订阅 `vc.meeting.participant_meeting_joined_v1` 和 `vc.meeting.participant_meeting_ended_v1`（用户身份事件）。不订阅也能用，omem 每分钟查一次你在哪场会里，最多晚一分钟。

### 手动配置应用

扫不了码时，在飞书开发者后台按这个顺序做：

1. 创建企业自建应用，在“应用能力”里添加 **机器人**。
2. 在“权限管理”里开通上面两张表里需要的权限。
3. 在“事件与回调”里，把事件和回调的订阅方式都设成长连接，再添加上表的事件和 `card.action.trigger`。
4. 要让机器人进会，在“权限管理”的数据范围里选“按条件筛选”，条件设成“会议的归属者 包含 与应用的可用范围一致”。
5. 把可用范围设成要用它的人，发布版本，等管理员通过。
6. 回到终端运行 `omem setup` → **渠道**，选 **手动填 App Secret**，填 App ID 和 App Secret。

飞书要应用已经连上，才让保存“长连接”方式。第 3 步保存不了时，先做第 6 步、把服务启动起来，再回来保存。

## 常用调整

### 飞书机器人

配置键在 `lark` 下，只有实例主人能改。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **启用飞书机器人**<br>`enabled` | 开 / **关**，绑定时打开 | 临时停用，要重启 |
| **本人 open_id**<br>`ownerOpenId` | 扫码时自动填 | 换过应用后要重填，每个应用里的 open_id 不同 |
| **默认空间**<br>`defaultSpace` | 空间，**个人空间** | 你私聊机器人时默认在哪个空间里问答 |
| **飞书网页应用**<br>`webApp` | 开 / **关** | 想在飞书侧边栏里免登录打开表单、交互页和快捷操作 |

### 飞书网页应用

打开前先在开发者后台给**主机器人**的应用做这几步，`<网页地址>` 换成你在设备页填的地址：

1. 添加“网页应用”能力，桌面端和移动端主页都填 `<网页地址>/lark/`。
2. 安全设置的重定向 URL 加上 `<网页地址>/lark/`。
3. H5 可信域名加上网页地址的域名。
4. 发布新版本，再回来打开这个开关。

手机和电脑都要能访问这个地址。打开后，下面会出现三条快捷操作链接，填到开发者后台对应的入口：

| 入口 | 填哪条 |
| --- | --- |
| **消息快捷操作** | 以 `&mode=sidebar` 结尾的那条 |
| **聊天框 + 号** | 同一条 |
| **机器人私聊快捷操作** | 单独的那条 |

填完再发布一次版本。用法见[在飞书里用快捷操作](../features/lark-bot#_6-在飞书里用快捷操作)。

### 助手（多个机器人）

每个助手是一个飞书机器人，属于建它的人，用这个人的身份读资料。在 **助手** 卡片点 **新建助手**，选 **用飞书创建机器人** 或 **已有飞书应用**。成员在 **账号 → 我的助手** 建自己的。

| 设置 | 能选什么（默认加粗） | 说明 |
| --- | --- | --- |
| **做什么** | 一句话，最多 200 字 | 别的助手靠它知道什么事该转过来 |
| **回答者** | **主助手角色** / 某个 Agent 档案 | 让它专门做一类事 |
| **每天最多** | 次数，**不限** | 只有实例主人能设 |
| **建它的人在这个应用里的 open_id** | 扫码时自动填 | 机器人说不认识主人时填 |
| **启用** | **开** / 关 | 停用或移除后，重启才停止回答 |

采集、通知和规则始终由主机器人负责，别的助手只管自己的对话。

### 机器人在群里

| 设置 | 能选什么（默认加粗） | 说明 |
| --- | --- | --- |
| **机器人之间连续转交最多**<br>`lark.botRelay` | 0 / 1 / 2 / **4** / 6 / 10 次 | 到上限后等有人发话再继续 |
| **盯着的群，每批消息先筛一遍**<br>`lark.watchPrefilter` | **开** / 关 | 闲聊和进度播报不交给助手。`@` 你或机器人的不筛 |

### Telegram

1. 在 Telegram 里找 `@BotFather`，发 `/newbot` 建机器人，拿到 token。
2. 把 token 放进运行 omem 的环境变量 `OMEM_TELEGRAM_TOKEN`。用系统服务运行时，要让服务也读得到这个变量。
3. 在 **设置 → 渠道 → Telegram 机器人** 打开 **启用**，重启服务。
4. 私聊机器人一句，它会回你的 id。填进 **本人 chat id**，再重启一次。

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| **启用**<br>`telegram.enabled` | 关 | |
| **本人 chat id**<br>`telegram.ownerChatId` | 空 | 只有这个账号按你的身份说话 |
| `telegram.tokenEnv` | `OMEM_TELEGRAM_TOKEN` | 换一个环境变量名，只能改 `config.json` |
| `telegram.defaultSpace` | `personal` | 你的私聊和所有群默认在哪个空间，只能改 `config.json` |

- **群里**：`@` 机器人、回复它的消息或发斜杠命令才会回答，没点到它的消息不读也不存。
- **论坛话题**：每个话题是一个独立会话。
- **提问和审批**：对话里的选择题和批准会变成按钮，点一下就回答。要填表单的发文字和网页链接。
- **通知**发到私聊。静默更新按顺序改原消息，途中换绑就会停下。原消息放不下时，看末条消息的提示。
  - 你有权查看网页的 **通知**，而且页面上还有这条通知的全文时，末条会提示你去看。**设置 → 设备 → 网页地址** 里的地址可用时，点提示就能打开通知页。
  - 网页只列出汇总条目，或你已看不到原文时，末条只提示“内容过长，只显示了前一部分”。

### QQ / 微信

omem 通过 OneBot v11 协议接入。你需要自己先运行一个兼容的桥，例如 NapCat、LLOneBot 或 Lagrange，并在里面打开**正向 WebSocket**。

1. 在桥里打开正向 WebSocket，记下地址和访问令牌（如果设了）。
2. 在 **设置 → 渠道 → QQ / 微信机器人** 填 **WebSocket 地址**，打开 **启用**，重启服务。
3. 私聊机器人一句，它会回你的账号 id。填进 **本人账号**，再重启一次。

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| **启用**<br>`onebot.enabled` | 关 | |
| **WebSocket 地址**<br>`onebot.url` | 空 | 例如 `ws://127.0.0.1:3001` |
| **显示名**<br>`onebot.name` | `QQ` | 材料标题里用的名字 |
| **本人账号**<br>`onebot.ownerUserId` | 空 | QQ 号或微信 id |
| `onebot.tokenEnv` | 空 | 桥设了访问令牌时，写存放令牌的环境变量名，只能改 `config.json` |
| `onebot.defaultSpace` | `personal` | 私聊和没单独指定的群放在哪个空间，只能改 `config.json` |
| `onebot.groupSpaces` | 空 | 按群号指定空间，只能改 `config.json` |

- **群消息会全部保存**成材料并交给整理，和 Telegram 不同。不想放进个人空间的群，用 `groupSpaces` 分开。
- **只在 `@` 机器人时回答**，会带上最近 15 行群聊当背景。
- 连接断开后每 10 秒自动重连。

### 插件渠道

安装带渠道的插件、信任并启用后，**插件渠道** 卡片会显示它在运行、已停止还是发送失败。绑定本人账号这类设置在插件自己的设置页，见[插件](../features/plugins)。

### 分享链接

飞书回答里的引用优先链接到原文。没有直接链接时，omem 可以把允许分享的内容复制成只读副本。同一条回答的几处引用共用一份副本，打开其中一处也能看到其他几处。代码评审里的 **分享结论** 也会生成只读链接。

拿到链接的人不用登录，看到的是分享当时的内容。后来改了原文或收紧了权限，副本还在。要让链接失效，进 **账号 → 空间与分享 → 我的分享链接**，点 **查看和撤销**。

- 每个人只能管理自己的分享。列表按月排列，默认只看有效的链接，每条都写着打开过几次。
- 可以按标题、来源或引用筛选。先查最近 200 条，找不到时点 **加载更早的分享**，保留筛选条件继续找。
- 点 **撤销** 并确认后，原链接立刻失效，分享的副本也会删除。

<Shot src="account-shares" caption="在账号页查看自己分享过的引用和评审结论" />

实例主人先在 **设置 → 渠道与协作 → 设备** 填好网页地址，才能生成分享链接。在 **设置 → 渠道与协作 → 分享** 可以改新链接的有效期。

| 设置 | 能选什么（默认加粗） | 说明 |
| --- | --- | --- |
| **新分享的有效期**<br>`shares.expiryDays` | **长期有效** / 7 天 / 30 天 / 90 天 / 一年 | 只影响之后新建的，只有实例主人能改 |

## 深度定制

写进数据目录（默认 `~/.omem`）的 `config.json`，再运行 `omem service restart`。

### 完整示例

```json
{
  "lark": {
    "enabled": true,
    "appId": "cli_xxxxxxxx",
    "ownerOpenId": "ou_xxxxxxxx",
    "defaultSpace": "personal",
    "botRelay": 4,
    "bots": [
      {
        "id": "duty",
        "appId": "cli_yyyyyyyy",
        "agent": "duty-helper",
        "enabled": true,
        "name": "值班助手",
        "description": "查报警、日志和发布记录",
        "dailyRuns": 100
      }
    ]
  },
  "telegram": { "enabled": true, "ownerChatId": "123456789", "defaultSpace": "personal" },
  "onebot": {
    "enabled": true,
    "name": "QQ",
    "url": "ws://127.0.0.1:3001",
    "tokenEnv": "OMEM_ONEBOT_TOKEN",
    "ownerUserId": "10001",
    "groupSpaces": { "123456": "project-a" }
  },
  "shares": { "expiryDays": 30 }
}
```

### 密钥放哪

| 密钥 | 读取顺序 |
| --- | --- |
| **主机器人的 App Secret** | 先看环境变量 `OMEM_LARK_APP_SECRET`（变量名可用 `lark.appSecretEnv` 换），没有再读 `secrets/lark.json` |
| **其他助手的 App Secret** | 先看 `OMEM_LARK_APP_SECRET_<id>`，id 转成大写、连字符换成下划线，没有再读 `secrets/lark.json` |
| **Telegram、OneBot 的令牌** | 只从环境变量读 |

不要把密钥写进 `config.json`。

### 哪些改动要重启

飞书机器人的开关、应用和助手列表，以及 Telegram、OneBot 的所有设置，改完要 `omem service restart`。在网页保存时会提示。其余的在网页保存后马上生效。

### 登记别的平台上的成员

Telegram 和 QQ / 微信上的同事要用助手，先登记成 omem 用户并绑定他在那个平台的 id：

```bash
omem user add 小王 --telegram 123456789 --space project-a
omem user link <用户 id> onebot 10002
```

第一条新建用户并给他读空间的权限，第二条给已有用户加一个身份。没登记的人不会得到回答。

## 相关功能

- [飞书](../features/lark)：两种身份各做什么，什么时候会用你的身份写
- [代你回复、通知与打扰](./reply)：有人找你、访客、私聊指令、拉人进群
- [知识](./knowledge)：采集范围、按会话类型处理、飞书知识库的节奏
- [成员与多台设备](./team)：网页地址、成员登录和授权
