# 助手操作这台浏览器

扩展主动向本人连接的 omem 登记并领取任务。管理页的站点名单是本地硬闸；名单为空时不登记、不轮询。

## 通道和恢复

- **登记**：稳定 ID 和名字存在 `omem.bridge.identity`（local）。默认名字为“系统名 上的 Chrome”。连接、名单或名字变化后重新登记。
- **轮询**：同一时刻只有一个 poll，宿主最长挂 25 秒，客户端 28 秒超时。失败按 1、2、4、8、16、30 秒退避；`omem.bridge.poll` alarm 每 30 秒续接。
- **侧边栏**：`connectBridgeSide(windowId, changed)` 返回清理函数。它用 `omem-bridge:side` 长连接每 20 秒发消息；已有「这一页」长连接也可提供侧边栏打开的依据。
- **在场**：idle 为 active、被操作页是聚焦窗口前台页、该窗口侧边栏打开，三项同时成立。每次 poll 和 judge 重新查。
- **恢复**：领取先存 `omem.bridge.session`（session），然后执行。后台重启后正在执行的任务上交中断结果，已完成的只重传结果；同一任务 ID 不再执行。任务结果和判定合计留最近 50 条历史。

## 给界面的约定

类型从 `src/shared/bridge-messages.ts` 读起；宿主任务协议在 `bridge-protocol.ts`。

| 消息 | 请求 | 回复 |
| --- | --- | --- |
| `omem-bridge:state` | 无 | `{ok,state}`：开关、连接、浏览器身份、在场及三项依据、任务、待审批、最近记录 |
| `omem-bridge:rename` | `name` | 更新身份并重新登记后的状态 |
| `omem-bridge:control` | `taskId,action`（pause / resume / stop） | 更新后的状态；登录处理完也发 resume |
| `omem-bridge:answer` | `askId,approved,choice?` | 调宿主现有审批；choice 为 0 批一次，1 对应卡片提供的以后不再审批 |
| `omem-bridge:context` | `windowId` | 名单内前台页的 `browser:{id,tabId,url,title}` |
| `omem-bridge:changed` | 后台广播 | `state` 与主动查询相同 |

命令仅接受扩展页面。页面桥只提交有界材料，不能控制任务、回答审批或改变名单。

## 接口适配

管理页接受带端口的主机，宿主 hello 只接受主机名。登记时移除端口，本地执行仍使用管理页原名单逐次核对端口。IPv6 主机暂时无法向宿主登记（hello 校验不接受方括号）；本地不会因此扩大名单。

执行器和写请求判定接入后才在后台启动通道。侧边栏「操作」页由独立界面任务接入上述消息。
