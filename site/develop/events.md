# 回调、订阅与运行数据上报

三个方向的事件，用三个接口：

| 方向 | 接口 | 例子 |
| --- | --- | --- |
| 外部系统 → 插件 | [`api.hook`](#接收外部回调) | 工单状态变了，平台通知 omem 重读 |
| omem 的事项、评审 → 插件 | [`api.subscribe`](#订阅事项与评审事件) | 事项完成后关掉外部工单 |
| omem 的运行数据、错误 → 插件 | [`api.telemetry`](#运行数据上报) | 把失败和用时发到团队的监控 |

三个都能在隔离运行时使用。

## 接收外部回调

### 最小写法

```js
api.hook({
  name: "tickets",
  label: "工单变化",
  ack: "first",
  handle(ctx, req) {
    const { ticketId, state } = req.event.data;
    if (!ticketId) return;
    return {
      refresh: [{ kind: "ticket", key: String(ticketId) }],
      emit: [{ kind: "ticket.changed", keys: { ticket: ticketId, state } }],
    };
  },
});
```

回调不用在清单里声明权限。使用者在 设置 → 系统 → 插件 → 详情 → 回调 点“生成密钥”，把地址和请求头填到外部平台：

```text
POST https://omem.example.com/api/hooks/desk/tickets
Authorization: Bearer omk_…
```

密钥只显示一次，丢了就重新生成，旧的立即失效。平台不能加请求头时，那里还给一个带密钥的地址，代价是密钥会留在对方的投递日志里。

`handle` 的返回值可以没有，也可以带两样东西：

- **`refresh`**：请 omem 马上重读这些[对象](./extensions#带状态的对象-object)，最多 50 个。自己的类型不写前缀。还没挂到任何事项上的对象，如果某个[事项来源](./extensions#事项来源-itemprovider)的 `object` 是这种类型，omem 会顺带同步那些订阅。
- **`emit`**：留下记录，最多 20 条，和 `ctx.emit` 一样。

::: tip 只把回调当提醒
回调内容来自外部，omem 标为不可信。推荐只取编号，再由 `refresh` 用使用者自己的连接去平台读真实状态。
:::

### 全部选项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `name` | 必填 | 地址的最后一段。小写字母开头，最多 40 个字符 |
| `label` | 用 `name` | 设置页上的名字，最多 40 个字符 |
| `ack` | 处理完再应答 | 写 `"first"` 就先收下、立即应答，之后再处理 |
| `format` | `auto` | `webhook` 或 `openai-chat`，不写自动识别 |
| `secretHeader` | `Authorization: Bearer` | 平台只能用固定请求头传密钥时，写那个头的名字 |
| `headers` | 空 | `ack: "first"` 时还要保留哪些请求头，最多 16 个 |
| `dedup` | 见下 | 怎么认出重复投递 |
| `rateLimit` | `{ perMinute: 60 }` | `perMinute` 最多 10,000，`burst` 是允许的瞬时数量 |
| `accept` | 无 | 自己决定应答内容 |
| `unauthorizedBody`、`rateLimitedBody`、`unavailableBody` | omem 的默认 JSON | 平台要求固定的错误格式时替换 |

### 先应答还是处理完再应答

| | 不写 `ack` | `ack: "first"` |
| --- | --- | --- |
| **成功应答** | 200，处理完才返回 | 202，马上返回 |
| **处理失败** | 返回 400，由平台自己重投 | omem 重试两次（5 秒、30 秒后），共三次 |
| **omem 重启** | 处理中的会丢 | 已收下的继续处理 |
| **适合** | 平台会看应答结果 | 平台要求几秒内应答，或处理较慢 |

两种方式下 `handle` 每次最多 15 秒。

### 请求里有什么

| 字段 | 内容 |
| --- | --- |
| `req.event.data` | 解析后的正文。JSON 就是对象，否则是原文 |
| `req.event.format` | `webhook` 或 `openai-chat` |
| `req.event.trust` | 固定为 `"untrusted"` |
| `req.body` | 原始正文，验签用它 |
| `req.headers`、`req.query` | 请求头和查询参数。`ack: "first"` 时只留 `Content-Type`、投递编号和 `headers` 里点名的；鉴权和 Cookie 从不传给插件 |
| `req.deliveryId` | omem 给这次投递的编号 |
| `req.deliveryKey` | 平台自己的投递编号，没有时是 `null` |

平台另有签名时，把签名头写进 `headers`，用原始正文核对：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

api.hook({
  name: "tickets", ack: "first", headers: ["X-Desk-Signature"],
  handle(ctx, req) {
    const expected = createHmac("sha256", ctx.settings().signKey).update(req.body).digest();
    const received = Buffer.from(req.headers["x-desk-signature"] ?? "", "hex");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error("签名不对");
    return { refresh: [{ kind: "ticket", key: String(req.event.data.ticketId) }] };
  },
});
```

`handle` 以主人的身份运行，空间是插件的主空间。

### 去重

omem 默认按这些请求头认投递编号：`X-Idempotency-Key`、`X-Event-Id`、`Idempotency-Key`、`X-Request-Id`、`X-GitHub-Delivery`。平台用别的，就写进 `dedup`：

```js
dedup: { headers: ["X-Desk-Event"], bodyFields: ["event.id"], requireMatch: true, windowHours: 72 }
```

- `bodyFields` 是正文里的路径，用点分开。
- `requireMatch: true` 要求请求头和正文里的编号都有且一致，否则返回 400。
- `windowHours` 是记多久，1–168 小时，默认 24。
- 同一个编号、同样的正文算重复，不再处理；正文不同返回 409。

### 平台要求固定的应答

有的平台要求回显编号，或约定了错误格式。这时写 `accept`，它必须和 `ack: "first"` 一起用：

```js
const problem = (code, message) => ({ error: { code, message } });

api.hook({
  name: "events",
  ack: "first",
  format: "webhook",
  dedup: { headers: ["Idempotency-Key"], bodyFields: ["execution_id"], requireMatch: true },
  unauthorizedBody: problem("UNAUTHORIZED", "密钥无效"),
  rateLimitedBody: problem("RATE_LIMITED", "请稍后再投"),
  unavailableBody: problem("BUSY", "请稍后再投"),
  accept(req, { duplicate, conflict }) {
    const event = req.event.data;
    if (conflict) return { status: 409, body: problem("ID_CONFLICT", "这个编号已用于另一条请求") };
    if (!event.type) return { status: 422, body: problem("BAD_EVENT", "缺少事件类型") };
    return { status: 202, body: { execution_id: event.execution_id, accepted: true, duplicate } };
  },
  handle(ctx, req) {
    return { emit: [{ kind: "received", keys: { delivery: req.deliveryId } }] };
  },
});
```

`accept` 是同步函数，50 毫秒内返回，不能发请求或写数据。返回 2xx 才会进入处理；重复、冲突和被你拒绝的都不进。抛错或超时返回 500。

### 应答码和上限

| 状态码 | 原因 |
| --- | --- |
| 401 | 密钥不对、已撤销，或插件没在运行 |
| 400 | 编号不一致，或同步处理失败 |
| 409 | 同一编号、正文不同 |
| 414、431 | 查询参数超过 8 KiB；请求头超过 64 个或 16 KiB |
| 429 | 超过频率，带 `Retry-After` |
| 503 | 排队已满或暂时收不下，稍后再投 |

正文最多 1 MiB。同时处理 4 条，最多排 256 条。投递记录保留 7 天、最多 10,000 条。

最近的投递在插件详情的“回调”里看，包括失败原因和最近一次没收下的原因。

## 订阅事项与评审事件

清单声明要哪些事件：

```yaml
permissions:
  events: [item.created, item.status, review.finished]
```

```js
api.subscribe({
  id: "sync",
  events: ["item.status"],
  async handle(ctx, event) {
    if (event.data.status !== "done") return;
    const response = await api.fetch("https://desk.example.com/api/done", {
      method: "POST", signal: ctx.signal,
      headers: { "content-type": "application/json", "idempotency-key": event.id },
      body: JSON.stringify({ item: event.entity.id, title: event.data.title }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  },
});
```

### 授权空间

声明之后，使用者还要写明哪些空间的事件给它，默认一个都不给。目前只能在配置文件 `~/.omem/config.json` 里写：

```json
{ "plugins": { "eventSpaces": { "desk": ["project-a"] } } }
```

### 事件内容

每条事件都有 `v`（固定 1）、`id`、`type`、`at`、`entity: { kind, id }`、`spaceId`、`actor: { kind, id? }` 和 `data`。`actor.kind` 是 `user`、`agent` 或 `host`（omem 自己）。

| 事件 | 什么时候 | `data` |
| --- | --- | --- |
| `item.created` | 新建事项 | `title`、`kind`、`from`（`null`）、`status`、`parentId`、`links` |
| `item.status` | 事项状态变化 | 同上，`from` 是原来的状态 |
| `review.finished` | 一次评审结束 | `runId`、`verdict`、`findingCount` |
| `finding.decision` | 有人对一个评审问题做了取舍 | `runId`、`file`、`line`、`decision`、`reason` |
| `finding.resolution` | 复审判断一个问题修没修 | 同上 |
| `finding.thread` | 平台上的讨论有回复或已结束 | `runId`、`finding`、`object`、`url`、`state`、`reply` |

omem 自己提出、还没被采纳的事项也会发 `item.created`，状态是 `candidate`。采纳后发 `item.status`，变成 `open` 或 `waiting`；不要则变成 `cancelled`。要按事项建外部工单，请跳过 `candidate`，等它变成 `open` 或 `waiting`。

### 投递保证

- **至少一次**：处理成功但 omem 恰好退出时会再投一次。对外写入用 `event.id` 做幂等键。
- **同一个对象按顺序**：前一条没处理完，后一条不会来。
- **时限 15 秒**，失败后按 2、4、8、16、32 秒重试，共 6 次。都失败就暂停这个对象后面的事件，等你[重放](#失败事件重放)。
- **保留 14 天**。插件停用期间的事件会留着，重新启用后继续。

## 运行数据上报

把 omem 的运行情况、错误和服务状态发到你们的监控或日志系统。使用者不想写代码时，内置的“运行数据上报”插件已经能写本地文件或发到 HTTP 地址，见[插件](../features/plugins#内置插件)。

### 声明

```yaml
settings:
  - { key: url, label: 接收地址, type: text }
permissions:
  telemetry:
    events: [run, tool, error]
    level: meta
    sendsTo: ["setting:url"]
```

字段含义见[清单](./manifest#数据权限)。授权默认关闭，使用者在插件卡片的“上报设置”里打开，并选级别、空间、要不要服务级事件。

- **实际级别取两边较低的**，内容类别取交集。
- **没选空间，也没开服务级事件，就什么都收不到。** 不属于任何空间的事件（服务状态、定时任务失败）归服务级。
- **以后多要东西会关掉授权**：新增事件类别、提高级别、多要内容、要成员的运行或换接收地址，使用者都要重新打开。

### 订阅

```js
import { toOtlp } from "@omem-ai/plugin-sdk/server";

api.telemetry({
  id: "export",
  events: ["run.finished", "error.*"],
  batch: { maxItems: 200, maxWaitMs: 5000 },
  async handle(ctx, events) {
    const { traces, logs, metrics } = toOtlp(events, { serviceName: "omem" });
    for (const [path, body] of [["traces", traces], ["logs", logs], ["metrics", metrics]]) {
      if (!body) continue;
      const response = await api.fetch(`${ctx.settings.url}/v1/${path}`, {
        method: "POST", signal: ctx.signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }
  },
});
```

`events` 写具体事件，或用 `run.*` 收一整类。`ctx` 只有 `signal`、`settings` 和 `store`（`get`、`put`、`delete`），不代表任何人。`batch` 的 `maxItems` 为 1–1000，`maxWaitMs` 最少 500。

### 每条事件的外层

```ts
type TelemetryEventV1 = {
  v: 1;
  id: string;                 // 重投时不变，可当幂等键
  type: string;
  at: string;                 // ISO 时间
  level: "metrics" | "meta" | "content";
  node: string;               // 这台设备的名字
  spaceId: string | null;     // 服务级事件是 null
  trace?: { traceId: string; spanId: string; parentId?: string };
  entity?: { kind: string; id: string };
  actor?: { kind: "owner" | "member" | "guest" | "system"; id?: string };   // id 从 meta 起才有
  data: Record<string, unknown>;
};
```

`trace` 把一串运行和其中的工具调用连成一条链路。

### 两种投递

| 方式 | 哪些事件 | 保证 |
| --- | --- | --- |
| **持久** | `run.started`、`run.finished`、`run.failover`、`error.*`、`health.alert.*`、`audit.recorded`、`ask.*` | 至少一次，失败重试 6 次，能重放。每次调用只带一条 |
| **尽力** | `run.queued`、`tool.called`、`usage.recorded`、`health.sample`、`notify.sent`、`content.*` | 按 `batch` 攒批。处理失败的那批丢掉；最多缓冲 5000 条，满了丢最旧的 |

丢过的，下一批第一条是 `telemetry.dropped`，写明 `count` 和 `since`。每次回调最多 15 秒，同一个订阅一次只调用一个。首次授权之前的历史不会补发。

### 字段表

`meta` 列是在“度量”之上多出的字段。“身份字段”指 `kind`、`role`、`backend`、`model`。

| 事件 | 度量（`metrics`） | 概况（`meta`）多出 |
| --- | --- | --- |
| `run.started` | 身份字段、`status` | `title` |
| `run.finished` | 身份字段、`status`、`durationMs`、`queueMs`、`providerQueueMs`、`observedFrom`、`tools`、`failedTools`、`usage`、`failure` | `title`、`message` |
| `run.queued` | 身份字段、`status`、`queued`、`source`；后端排队是 `queued`、`position`、`source` | `message` |
| `run.failover` | `inScope`、`pinned`、`belowFloor` | `from`、`to`、`message`、`orderBy` |
| `tool.called` | `name`、`kind`、`status`、`ms`、`success`、`error` | — |
| `usage.recorded` | 身份字段、`contextUsed`、`contextSize` | — |
| `error.*` | `area`、`code`、`severity`、`count`、`firstAt`、`lastAt` | `message`、`fingerprint` |
| `health.sample` | `from`、`to`、`points` | — |
| `health.alert.opened` | `kind` | `title`、`message` |
| `health.alert.closed` | `kind`、`durationMs` | `title` |
| `audit.recorded` | `action` | `target` |
| `notify.sent` | `kind`、`urgency`、`held`、`muted` | `title` |
| `ask.opened` | `kind` | `title` |
| `ask.answered` | `kind`、`approved` | `title` |

`error.*` 包括 `host`、`run`、`tool`、`backend`、`sandbox`、`command`、`channel`、`scheduler`、`sync`、`plugin`、`search`。

`content.*` 只在内容级别才有：

| 事件 | 类别 | 正文字段 | 其他字段 |
| --- | --- | --- | --- |
| `content.prompt` | `session` | `texts`（`system?`、`message`） | `via`、`systemSent`、`instructions`、`messageChars` |
| `content.text`、`content.thought` | `session` | `text` | `chars` |
| `content.tool` | `tool-io` | `title`、`input`、`output` | `name`、`kind`、`status`、`ms` |
| `content.message` | `messages` | `text` | `role` |

看数据时要知道的几点：

- **`usage` 是上下文占用**：`{ samples, contextUsed?, contextSize? }`，不是计费的 token 数。
- **工具的 `name` 是类别**，完整标题可能带命令，只在内容级别给。`output` 只有结果的末尾一段。
- **`notify.sent` 不代表已送达**，只说明通知已进入 omem 的通知。`held` 表示稍后补发，`muted` 表示静默。
- **`observedFrom`** 是这次运行开始统计的时间。运行中途才打开上报或重启过，之前的不算。
- **密钥会遮住**：已知密钥、令牌形状的文字、读凭据文件的输出都会遮掉，但无法保证认出所有自定义的秘密。

### 转成 OTLP

`toOtlp(events, { serviceName?, resource? })` 把一批事件转成 OTLP/HTTP JSON，返回 `{ traces?, logs?, metrics? }`，没有数据的不出现。它不发请求，也不依赖 OpenTelemetry 的包。`serviceName` 默认 `omem`，`resource` 是要附加的资源属性。

| 事件 | 转成 |
| --- | --- |
| `run.finished`、`tool.called` | span。工具是运行的子 span；失败的状态为错误 |
| `usage.recorded` | `omem.usage.context_used`、`omem.usage.context_size` 两个 gauge |
| `health.sample` | 指标，名字是采样的指标名加统计口径，次数类为 sum，其余为 gauge |
| `run.started` | 不导出，结束事件已经包含起止时间 |
| 其他 | log，正文优先用 `message`，再用 `title` |

属性统一以 `omem.` 开头，例如 `omem.run.status`、`omem.tool.name`、`omem.error.code`。代码里用 `OTLP_ATTRIBUTES` 引用，避免写错：

```js
import { OTLP_ATTRIBUTES } from "@omem-ai/plugin-sdk/server";
OTLP_ATTRIBUTES.runStatus;   // "omem.run.status"
```

| 常量 | 属性名 |
| --- | --- |
| `eventType`、`eventId`、`level`、`node`、`space` | `omem.event.type`、`omem.event.id`、`omem.level`、`omem.node`、`omem.space` |
| `entityKind`、`entityId`、`actorKind`、`actorId` | `omem.entity.kind`、`omem.entity.id`、`omem.actor.kind`、`omem.actor.id` |
| `runKind`、`runRole`、`runStatus` | `omem.run.kind`、`omem.run.role`、`omem.run.status` |
| `runDurationMs`、`runQueueMs`、`runProviderQueueMs` | `omem.run.duration_ms`、`omem.run.queue_ms`、`omem.run.provider_queue_ms` |
| `runTools`、`runFailedTools`、`runFailure` | `omem.run.tools`、`omem.run.failed_tools`、`omem.run.failure` |
| `backend`、`model` | `omem.backend`、`omem.model` |
| `toolName`、`toolKind`、`toolStatus`、`toolMs`、`toolSuccess`、`toolError` | `omem.tool.name`、`.kind`、`.status`、`.duration_ms`、`.success`、`.error` |
| `errorArea`、`errorCode`、`errorSeverity`、`errorCount`、`errorFirstAt`、`errorLastAt` | `omem.error.area`、`.code`、`.severity`、`.count`、`.first_at`、`.last_at` |
| `usageSamples`、`usageContextUsed`、`usageContextSize` | `omem.usage.samples`、`.context_used`、`.context_size` |
| `healthKind`、`auditAction`、`auditTarget` | `omem.health.kind`、`omem.audit.action`、`omem.audit.target` |
| `notifyKind`、`notifyUrgency`、`notifyHeld`、`notifyMuted` | `omem.notify.kind`、`.urgency`、`.held`、`.muted` |
| `askKind`、`askApproved` | `omem.ask.kind`、`omem.ask.approved` |
| `droppedCount`、`droppedSince` | `omem.telemetry.dropped_count`、`omem.telemetry.dropped_since` |

运行时用到 `toOtlp` 的插件要带上 `@omem-ai/plugin-sdk` 这个依赖，或打包进自己的文件。

## 失败事件重放

`api.subscribe` 的事件和持久投递的上报事件，6 次失败后停下来等处理：

```bash
omem plugin failed-events desk:sync              # 事件订阅：<插件>:<订阅>
omem plugin failed-events monitor:telemetry:export   # 上报：<插件>:telemetry:<订阅>
omem plugin replay desk:sync <事件id>            # 修好以后重新排队
```

第一条命令列出最近 100 条失败的编号、时间、次数和错误。重放后，同一个对象后面排着的事件也会接着投递。事件超过 14 天就清理，不能再重放。
