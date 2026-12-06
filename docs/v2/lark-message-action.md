# 飞书消息快捷操作：在消息上直接交给助手

状态：调研和方案（2026-12-06），还没实现。

本人在飞书里看到一条或几条消息要处理时，现在的做法是合并转发给机器人，再补一句要做什么。消息快捷操作让这一步变成：在消息上点“更多 → omem”，右侧边栏打开 omem 的一页，里面已经带着选中的消息，写一句要做什么就交出去。转发丢掉的东西（消息在哪个群、原消息 id、前后文）这条路都拿得到。

## 1. 飞书提供什么（按开放平台文档核对过）

| 项 | 内容 |
| --- | --- |
| **入口** | 消息右键或长按 → 操作菜单里出现应用；可一次选多条，最多 20 条。 |
| **支持的消息** | 文本、富文本、图片、文件、视频、卡片。其他类型也会传过来，但只给一句“该消息类型暂不支持”，`support: false`。 |
| **开发者后台配置** | 网页应用能力页 → 添加场景“消息快捷操作”，填承接页的 AppLink。桌面端必须是侧边栏：`https://applink.feishu.cn/client/web_app/open?appId=<appId>&mode=sidebar`。发布新版本后，在应用可用范围内的人才看得到。 |
| **怎么认出是从快捷操作打开的** | 桌面端 URL 带 `from=message_action`，移动端带 `required_launch_ability=message_action`；两端都带 `bdp_launch_query`，是一段 JSON，其中 `__trigger_id__` 就是 triggerCode。 |
| **取消息** | 前端调 `tt.getBlockActionSourceDetail({ triggerCode })`。返回 `content.actionTime` 和 `content.messages[]`：`messageType`、`sender { name, open_id }`、`createTime`（秒）、`support`、`content`（JSON 字符串，格式同消息接口）、`status`、`openChatId`、`openMessageId`（后两个要飞书 3.40 以上）。 |
| **鉴权** | 这个 JSAPI 要先 `h5sdk.config` 鉴权（`requestAccess` 不用）。服务端用 tenant_access_token 调 `POST /open-apis/jssdk/ticket/get` 拿 jsapi_ticket（有效 7200 秒，文档要求全局缓存，频繁取会被限流），再按 `jsapi_ticket=…&noncestr=…&timestamp=…&url=…` 的顺序拼串做 SHA-1。`url` 是页面地址去掉 `#` 之后的部分，**要带 `?` 后面的参数**；签名 10 分钟有效、不能重复用。页面域名要在 H5 可信域名里（现有的网页应用配置已经要求加）。 |
| **图片、文件、视频** | `content` 里给的是 `https://open.feishu.cn/open-apis/im/v1/images/<key>` 这类地址，用**同一个应用**的 tenant_access_token 下载。 |
| **错误码** | 42301 triggerCode 为空、42302 不合法、42303 未登录、42304 取消息失败（服务台匿名用户必定失败）、42305 服务不可用。 |

文档里没写、要真机确认的：

- 后台填的是不带 `lk_target_url` 的 AppLink 时打开的是网页应用主页 `/lark/`；飞书把 `from`、`bdp_launch_query` 加在 `?` 里，`#` 路由不受影响。带 `lk_target_url` 指到 `/lark/#/…` 时参数加在哪里文档没说，所以方案里只用主页地址，靠参数分流。
- `openChatId` 是否就是机器人和 lark-cli 用的 `chat_id`（按飞书 ID 说明，chat_id 在租户内跨应用一致，应该是）。
- 桌面端侧边栏里 `h5sdk.config` 的签名是否认 `?from=…&bdp_launch_query=…` 这一整串。

## 2. 在 omem 里怎么接

### 2.1 页面

`/lark/` 已经是网页应用主页（本次改动后，不带路径打开时登录完直接去主站首页）。快捷操作打开的也是这个地址，`LarkHome` 在跳首页之前先看 URL：带 `bdp_launch_query`（或 `from` / `required_launch_ability` 为 `message_action`）就改为显示“处理这几条消息”页，不跳。

这一页从上到下：

1. **选中的消息**：发送人、时间、正文（`messageText` 同一套解析，富文本和卡片转成文字），图片和文件显示成附件行；`support: false` 的那条标明“飞书没给内容”。
2. **要做什么**：一个输入框，下面几个常用做法当快捷词（整理成事项、查清楚原因、起草回复、记下来），点了填进输入框，不直接提交。
3. **结果发到哪**（分段控件）：
   - **机器人私聊**（默认）：交给本人和机器人的私聊会话，和在私聊里发消息一样排队、回复。
   - **新建跟踪群**：机器人建一个群（`createChatAsBot`，群名“跟进：<要做什么的前十几个字>”），成员默认只有本人，可勾选把消息的发送人一起拉进来；这件事在这个群里处理和回复，之后在群里接着说。
4. **交出去**：提交后页面显示“已交给助手”，带一个按钮打开对应的私聊或群（`https://applink.feishu.cn/client/chat/open?openChatId=…`），侧边栏可以直接关。

### 2.2 服务端

- **签名接口** `POST /api/lark/jsapi-sign { url }` → `{ appId, timestamp, nonceStr, signature }`。只给已登录的会话；`url` 的来源必须是本机的网页地址（`webUrl`），防止拿去给别的页面签名。jsapi_ticket 按到期时间缓存在内存，提前五分钟换。权限在 `src/auth/routes.ts` 登记。
- **提交接口** `POST /api/lark/message-action { messages, instruction, deliver: "dm" | "group", invite?: string[] }`：
  - 消息内容来自前端（飞书只把它交给页面），宿主只当材料：正文按注入标记（`guard.ts`）提示，指令只认本人在输入框里写的那句。
  - 拼成一轮交给 `receive()`：`text` 是本人写的指令；`context` 是选中的消息（同合并转发的写法：`- 发送人 时间: 正文`），加上“来自 chat_id=…，消息 id …；要看前后文用 lark_read 按时间读这个会话”。`contextLabel` 写“快捷操作选中的消息”。
  - `deliver: dm` 时地址是本人和机器人的私聊会话（和私聊发消息同一个线程）；`group` 时先建群，再以该群为地址 `receive()`，并在群里先发一张卡片，列出选中的消息和要做什么，作为这件事的开头。
  - 每次提交写运行事件；建群走 `createChatAsBot` 原有的审计。
- **看前后文**：机器人多半不在原来的群里，读前后文靠本人身份的 `lark_read`（lark-cli，只读）。成员用这个功能时按他自己的飞书连接读，没有连接就只有选中的这几条，回复里说明。不新增任何以本人身份写飞书的路径。
- **图片和文件**：服务端用主应用的 tenant_access_token 按 `content` 里的地址下载，作为这一轮的附件（复用 `lark-message-files.ts` 的存放方式）；超过大小上限的只留文件名。第一期可以先只给文字，附件写明“有 N 张图片未读取”。

### 2.3 设置

设置 → 渠道 → 飞书机器人 的“飞书网页应用”说明里加一行：开发者后台 → 网页应用 → 添加“消息快捷操作”，链接填（可复制）

```
https://applink.feishu.cn/client/web_app/open?appId=<主机器人 appId>&mode=sidebar
```

不另设开关：网页应用打开、后台配了这个场景就能用。

## 3. 和现有做法的关系

| | 合并转发给机器人 | 消息快捷操作 |
| --- | --- | --- |
| 步骤 | 选消息 → 转发 → 选机器人 → 再发一句要做什么 | 选消息 → 更多 → omem → 写一句 → 交出 |
| 来源会话 | 拿不到（合并转发里没有原群） | 有 `openChatId`，能按时间读前后文 |
| 多少条 | 不限 | 最多 20 条 |
| 结果 | 回在私聊 | 私聊，或新建一个群专门跟这件事 |
| 手机 | 可用 | 可用（全屏打开） |

转发照常能用，两者进同一个 `receive()`。

## 4. 要定的

1. 结果默认发到私聊，还是默认新建跟踪群？（方案按私聊，建群是选项。）
2. 新建跟踪群时要不要默认把消息的发送人也拉进来？（方案默认不拉，可勾选；拉人按现有 `lark_invite` 的规则，有人时由本人在卡片上批准。）
3. 跟踪群要不要绑成“持续跟进”（`claimChat`，群里真人 @ 机器人都归这件事）？（方案第一期不绑，只是普通群会话。）
4. 第一期带不带图片和文件。

## 5. 验收（实现后）

- 后台配好场景并发版后，桌面端在一条群消息上点“更多 → omem”，侧边栏打开，看到这条消息；写“整理成事项”交出，机器人私聊里出现回复。
- 一次选 3 条，选“新建跟踪群”，机器人建群并在群里先发卡片，回复也在群里。
- 机器人不在的群里选消息，回复里引用了前后文（来自本人的 lark_read）。
- 从工作台直接打开应用，仍然登录后进主站首页。
- 签名接口拒绝别的域名的 `url`。
