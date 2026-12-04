# 插件上报：运行数据和错误交给插件

插件可以订阅 omem 的运行数据（运行的开始和结束、工具调用、用量、排队和换后端、服务状态、各类错误），自己发到外部的监控或日志系统。数据分三个级别，带会话内容的一级要插件在清单里声明、本人在插件页单独打开才会给。

这份是设计，各期做到哪一步看 `docs/v2/status.md` 里“插件上报”一行。

## 现状和缺口

- 插件现在只有一条观察途径：`api.subscribe`，六种事项和评审事件（`docs/v2/plugins.md`“订阅事项与评审事件”）。它有持久队列、按实体保序、失败重试，这套底座可以直接用。
- 运行、工具调用、用量、换后端、排队只在进程内的 `app.events` 和库里（`runs`、`run_events`），插件拿不到。
- 错误散在各处，形状不一：服务状态的提醒（`src/core/health.ts`）、omem 自己的工具异常（`src/core/tool-bugs.ts`，只在内存）、运行里的沙箱和权限问题（`src/agents/run-trouble.ts`，只变成通知）、后端额度和故障（`src/agents/capacity.ts`）、飞书长连接断开、定时任务失败、备份失败（多数只有 `console.warn`）。进程级的未捕获异常没有统一入口。
- 事件必须带空间，服务级的事件（没有空间）在入队时就丢了；授权空间只能改宿主配置，插件页上看不到插件订了什么。

## 一、事件怎么命名、长什么样

名字是 `域.对象.动作` 或 `域.动作`，小写、点分。订阅时可以写整域的通配（`run.*`）。

| 域 | 事件 | 说明 |
| --- | --- | --- |
| `run` | `run.started`、`run.finished`、`run.queued`、`run.failover` | 一次运行的生命周期。`finished` 带状态、用时、排队时长、用量合计、工具调用次数、失败的分类 |
| `tool` | `tool.called` | 一次工具调用结束：工具名、成功与否、用时、错误分类 |
| `usage` | `usage.recorded` | 一次运行的用量（输入、输出、缓存），带后端和模型 |
| `error` | `error.host`、`error.run`、`error.tool`、`error.backend`、`error.sandbox`、`error.command`、`error.channel`、`error.scheduler`、`error.sync`、`error.plugin`、`error.search` | 统一的错误记录，见第三节 |
| `health` | `health.sample`、`health.alert.opened`、`health.alert.closed` | 服务状态的定时采样（主线程延迟、内存、检索耗时、排队）和提醒的开合 |
| `audit` | `audit.recorded` | 审计记录：动作、操作者、对象 |
| `notify` | `notify.sent`、`ask.opened`、`ask.answered` | 通知和向本人的提问（只有类别和时间，级别高了才有标题） |
| `content` | `content.prompt`、`content.text`、`content.thought`、`content.tool`、`content.message` | 会话内容：提示词、模型输出、思考、工具的参数和结果、会话里的消息。只有内容级别才有 |

原有的六种事项和评审事件照旧，归在 `item`、`review`、`finding` 三个域里，声明和授权方式不变。

每条事件是同一个信封（在现有 `PluginEventV1` 上加字段，旧字段不变）：

```ts
type TelemetryEventV1 = {
  v: 1;
  id: string;              // 稳定的 id，重投时不变，可当幂等键
  type: string;            // 如 "run.finished"
  at: string;              // ISO 时间
  level: "metrics" | "meta" | "content";
  node: string;            // 这台设备的名字
  spaceId: string | null;  // 服务级的事件为 null
  trace?: { traceId: string; spanId: string; parentId?: string };
  entity?: { kind: string; id: string };
  actor?: { kind: "owner" | "member" | "guest" | "system"; id?: string };
  data: Record<string, unknown>;
};
```

`trace` 用来接外部的链路系统：`traceId` 是这一串运行的根运行 id，`spanId` 是这次运行或这次工具调用的 id，`parentId` 是上一层。插件照这三个字段就能把一次交办的多轮运行和其中的工具调用拼成一棵树。

## 二、三个级别

同一个事件按订阅者的级别给不同的字段，低级别拿到的是高级别去掉字段后的样子。

| 级别 | 有什么 | 没有什么 |
| --- | --- | --- |
| `metrics`（度量） | 类型、时间、id、状态、用时、次数、用量、运行类型、角色名、后端和模型、工具名、错误的分类和代码 | 标题、任何文字、人名、空间名、路径 |
| `meta`（概况） | 上面的全部，加运行和事项的标题、空间、发起人、错误信息（去掉路径、令牌和长串编号之后）、审计的对象 | 提示词、模型输出、工具的参数和结果、消息正文 |
| `content`（内容） | 上面的全部，加 `content.*` 事件 | 密钥：已知的密钥值、凭据文件内容始终遮掉，哪一级都不给 |

错误信息在 `meta` 级别先过一遍清洗（沿用 `run-trouble.ts` 里取特征的做法：去掉主目录路径、令牌形状的串、长数字和十六进制串）。`content` 级别的文字过一遍密钥遮盖（`src/remote/redact.ts` 的键名规则，加上本机已知的密钥值）。

## 三、错误统一成一种记录

宿主加一个入口 `recordIncident()`，所有“出了问题”的地方都调它，不再各写各的 `console.warn`。

| 字段 | 说明 |
| --- | --- |
| `area` | `host`、`run`、`tool`、`backend`、`sandbox`、`command`、`channel`、`scheduler`、`sync`、`plugin`、`search` |
| `code` | 这一类里稳定的短代码，如 `uncaught`、`quota-exhausted`、`ws-disconnected`、`job-failed`、`backup-failed`、`delivery-paused` |
| `severity` | `info`、`warn`、`error`、`fatal` |
| `message` | 给人看的一句话（存原文，交给插件时按级别清洗） |
| `fingerprint` | 同一个问题的特征，用来合并 |
| `runId`、`spaceId`、`userId` | 有就带 |
| `count`、`firstAt`、`lastAt` | 同一特征在窗口内只记一行，累加次数 |

- **存哪**：新表 `incidents`，按特征合并，保留 30 天，条数有上限。它是本机表，不进设备间同步。
- **谁来调**：进程级的未捕获异常和未处理的拒绝（新增处理，记一条后保持原来的退出行为）、`tool-bugs`、`run-trouble`、后端额度用完和故障、服务状态提醒、飞书长连接断开和重连、定时任务失败、备份和设备间同步失败、插件事件投递暂停、检索阶段失败。
- **和现有的关系**：服务状态的提醒、给本人的通知照旧，只是多走一步记录。`recordIncident()` 自己不发通知。
- 每条记录同时发成 `error.<area>` 事件。

## 四、插件怎么声明

```yaml
# plugin.yaml
permissions:
  telemetry:
    events: [run, tool, usage, error, health]   # 要哪些域
    level: meta                                  # metrics | meta | content，不写是 metrics
    content: [session, messages]                 # level 为 content 时必填：session（提示词、输出、思考）、tool-io（工具参数和结果）、messages（会话消息）
    members: false                               # 要不要成员的运行，不写是只要本人的和服务级的
    sendsTo: ["https://telemetry.example.com"]   # 数据发去哪，给本人看的说明
```

- `events` 里没有的域，订阅时直接拒绝。`content` 域必须 `level: content` 且列出要哪几类。
- `sendsTo` 现在只用于展示：隔离运行的插件网络不受限，宿主核对不了它实际发去哪，插件页上会写明这一点。
- 声明变宽（多了域、级别升高、多了内容类别、`members` 从否到是）算一次权限变化，要本人重新确认；永久信任的插件也一样，因为下面的授权开关默认是关的。

## 五、本人怎么授权

声明只说明插件“可以要什么”，给不给由本人在插件页定。

- **总开关**：每个声明了上报的插件有一个“允许上报”开关，默认关。
- **范围**：服务级的事件（没有空间）单独一项；带空间的事件按空间勾选（取代只能改配置的 `plugins.eventSpaces`，旧配置读进来当初始值）。
- **内容级别单独确认**：打开内容级别时弹确认，写明“这个插件会收到提示词、模型输出、工具参数和结果”，列出声明的类别和 `sendsTo`。
- **成员的运行**：`members: true` 且本人打开后才给。成员在自己的账号页能看到“这些插件会收到你的运行数据”和级别。
- **看得见**：插件卡片上常显一行“上报：概况 · 运行、工具、错误 · 3 个空间”，内容级别用醒目的标记；旁边有最近 24 小时的条数、失败数、丢弃数。

授权存在宿主配置的 `plugins.telemetry[<插件 id>]`：`{ enabled, service, spaces, level, content, members }`。实际给的级别是声明和授权里较低的那个。

## 六、插件怎么收

```ts
api.telemetry({
  id: "export",
  events: ["run.*", "tool.called", "error.*"],
  batch: { maxItems: 200, maxWaitMs: 5000 },
  async handle(ctx, events) {
    await send(events, ctx.signal);   // send 由插件实现
  },
});
```

事件分两种投递方式，宿主按类型定，插件不用选：

| 方式 | 哪些事件 | 保证 |
| --- | --- | --- |
| 持久 | `run.started/finished/failover`、`error.*`、`health.alert.*`、`audit.recorded`、`ask.*`，以及原有的事项和评审事件 | 走现有的 `plugin_events` 队列：至少一次、失败重试、可用 `omem plugin replay` 重放 |
| 尽力 | `tool.called`、`usage.recorded`、`run.queued`、`health.sample`、`notify.sent`、`content.*` | 进程内的有界缓冲，攒批交给插件；插件处理慢或失败时丢最旧的，丢了多少在下一批里用一条 `telemetry.dropped` 告诉插件，也记在插件页 |

- 尽力投递的事件不写库：运行事件一天上百万条，再存一份没有必要，要补历史的插件自己从 `run.finished` 的汇总里取。
- 批回调的时限 15 秒，超时算失败。隔离运行的插件经 IPC 收到同样的批。
- 给插件的 `ctx` 只有 `signal`、`settings`、`store`，不带用户身份：上报不代表任何人做事。

SDK 里带一个把事件批转成 OTLP/HTTP JSON 的函数（`toOtlp(events)`：运行和工具调用成 span，错误成 log，采样成 metric），和一份属性名对照表（`omem.run.kind`、`omem.run.role`、`omem.backend`、`omem.model`、`omem.tool.name`、`omem.error.area`、`omem.error.code`……），插件不用各自发明字段名。

## 七、内置的例子

内置一个最小的上报插件 `telemetry-http`：把事件按 JSON Lines 写到自己的数据目录（按天分文件、限大小），设置里填了地址就同时 POST 过去（可选 OTLP 格式）。它声明 `level: meta`，默认不启用。用途有两个：本人不写插件也能把数据接出去；测试和文档有一个真实的例子。

## 分期

| 期 | 内容 |
| --- | --- |
| 一 | 信封和级别、`incidents` 表和 `recordIncident()`、把散落的错误接进来、`api.telemetry` 和两种投递、清单声明和授权的配置、服务级事件、`run` / `tool` / `usage` / `error` / `health` / `audit` / `notify` 各域 |
| 二 | `content` 域（声明、内容确认、遮盖）、成员的运行、`toOtlp` 和内置的 `telemetry-http` |
| 三 | 网页：插件卡片上的上报一行、授权开关和空间选择、内容级别的确认、成员账号页的提示、服务状态页的错误记录列表 |

## 没定的

- `sendsTo` 要不要强制：隔离运行的插件要限制出网得走出网代理（`docs/v2/sandbox-everyday.md`），现在只对 Agent 运行生效。
- 采样：`tool.called` 量大时要不要按比例采样，还是只靠丢弃。先只做丢弃和计数，看真实的量再定。
- 历史回放：插件第一次启用时要不要补发最近若干小时的持久事件。先不补。
