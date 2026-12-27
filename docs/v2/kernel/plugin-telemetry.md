# 插件上报：运行数据和错误交给插件

插件可以订阅 omem 的运行数据（运行的开始和结束、工具调用、用量、排队和换后端、服务状态、各类错误），自己发到外部的监控或日志系统。数据分三个级别，带会话内容的一级要插件在清单里声明，再由本人单独授权。宿主接口和网页都已实现。

2026-12-05 已实现第一期、第二期的内容事件、成员运行和 `toOtlp`，以及第三期的网页。下文记录实际协议；内置的 `telemetryexport` 已实现本地 JSON Lines 和远端 JSONL / OTLP 导出。

## 接入方式

- **原有订阅**：`api.subscribe` 继续接收六种事项和评审事件，仍用 `plugins.eventSpaces` 授权。
- **运行上报**：`api.telemetry` 接收本文的事件，独立使用 `plugins.telemetry` 授权，不迁移旧配置。
- **错误记录**：错误入口先写本机 `incidents` 表，再按授权发送 `error.*`。原有日志、通知和服务状态提醒保留。

## 一、事件怎么命名、长什么样

名字是 `域.对象.动作` 或 `域.动作`，小写、点分。订阅时可以写整域的通配（`run.*`）。

| 域 | 事件 | 说明 |
| --- | --- | --- |
| `run` | `run.started`、`run.finished`、`run.queued`、`run.failover` | 一次运行的生命周期。`finished` 带状态、用时、排队时长、上下文占用快照、工具调用次数、失败的分类 |
| `tool` | `tool.called` | 一次工具调用结束：工具类别、成功与否、用时、错误分类 |
| `usage` | `usage.recorded` | 上下文占用快照（`contextUsed` / `contextSize`），带后端和模型；当前 Agent 协议没有输入、输出、缓存的计费用量 |
| `error` | `error.host`、`error.run`、`error.tool`、`error.backend`、`error.sandbox`、`error.command`、`error.channel`、`error.scheduler`、`error.sync`、`error.plugin`、`error.search` | 统一的错误记录，见第三节 |
| `health` | `health.sample`、`health.alert.opened`、`health.alert.closed` | 服务状态的定时采样（主线程延迟、内存、检索耗时、排队）和提醒的开合 |
| `audit` | `audit.recorded` | 审计记录：动作、操作者、对象 |
| `notify` | `notify.sent`、`ask.opened`、`ask.answered` | 通知和向本人的提问（只有类别和时间，级别高了才有标题） |
| `content` | `content.prompt`、`content.text`、`content.thought`、`content.tool`、`content.message` | 会话内容：提示词、模型输出、思考、工具的参数和结果、会话里的消息。只有内容级别才有 |

原有的六种事项和评审事件照旧，归在 `item`、`review`、`finding` 三个域里，声明和授权方式不变。

新事件使用独立的 `TelemetryEventV1` 信封；原有 `PluginEventV1` 保持不变。类型从 `@omem-ai/plugin-sdk/server` 导出：

```ts
type TelemetryEventV1 = {
  v: 1;
  id: string;              // 稳定的 id，重投时不变，可当幂等键
  type: TelemetryType | "telemetry.dropped";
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

`trace` 用来接外部的链路系统：`traceId` 是这一串运行的根运行 id，`spanId` 是这次运行或这次工具调用的 id，`parentId` 是上一层。运行通过 `parent_id` 和编码续轮的 `continueFrom` 找根，最多沿主键读 64 层。工具 span 由运行 id、阶段与检查项的哈希、工具调用 id 组成，避免并行检查的调用号重复。找不到上级就用自己。

## 二、三个级别

同一个事件按订阅者的级别给不同的字段，低级别拿到的是高级别去掉字段后的样子。

| 级别 | 有什么 | 没有什么 |
| --- | --- | --- |
| `metrics`（度量） | 类型、时间、id、状态、用时、次数、用量、运行类型、角色名、后端和模型、工具类别、错误的分类和代码 | 标题、任何文字、人名、空间名、路径 |
| `meta`（概况） | 上面的全部，加运行、通知与提问的标题、操作者 id、错误信息（去掉路径、令牌和长串编号之后）、审计的对象 | 提示词、模型输出、工具的参数和结果、消息正文 |
| `content`（内容） | 上面的全部，加 `content.*` 事件 | 密钥：已知密钥值和敏感键遮盖；识别到凭据文件读取时整段输出遮盖 |

错误信息在 `meta` 级别先过一遍清洗（沿用 `run-trouble.ts` 里取特征的做法：去掉主目录路径、令牌形状的串、长数字和十六进制串）。`content` 级别的文字过一遍密钥遮盖（`src/adapters/remote/recording/redact.ts` 的键名规则，加上本机已知的密钥值）。

## 三、错误统一成一种记录

宿主统一调用 `recordIncident(app, input)`。它只记库和发事件，原有 `console.warn`、服务状态提醒和通知继续执行。记录失败只写 `console.error`，不向调用方抛错。

| 字段 | 说明 |
| --- | --- |
| `area` | `host`、`run`、`tool`、`backend`、`sandbox`、`command`、`channel`、`scheduler`、`sync`、`plugin`、`search` |
| `code` | 这一类里稳定的短代码，如 `uncaught`、`quota-exhausted`、`ws-disconnected`、`job-failed`、`backup-failed`、`delivery-paused` |
| `severity` | `info`、`warn`、`error`、`fatal` |
| `message` | 给人看的一句话（存原文，交给插件时按级别清洗） |
| `fingerprint` | 同一个问题的特征，用来合并 |
| `runId`、`spaceId`、`userId` | 有就带 |
| `count`、`firstAt`、`lastAt` | 同一运行、空间和用户下，窗口内相同特征合并计数 |

- **错误记录**写入 `incidents`。只有运行、空间、用户和 `area + code + fingerprint` 都相同，且距上次出现不超过 10 分钟，才合并计数。未传特征时对清洗后的消息计算 SHA-256。保留 90 天、最多 20,000 行，过期清理由既有服务状态清理调用。它是本机表，不进设备间同步，覆盖导入也保留本机记录。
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
    sendsTo: ["setting:url"]                     # 引用本插件的非密钥字符串设置，也可写静态地址
```

- `events` 里没有的域，订阅时直接拒绝。`content` 域必须 `level: content` 且列出要哪几类。
- `sendsTo` 可引用 `setting:<键名>`，插件视图解析本人在本插件的非密钥字符串设置，未填显示“还没填地址”，`sendsToDeclared` 保留原条目。信任比较看清单原文。隔离运行的插件可以联网，宿主无法核实实际发送地址。
- 在插件设置里更改地址时，宿主先撤回已打开的内容授权，保存成功后才更换地址并通知本人。其他上报级别沿用原授权。每次更换地址都写审计。
- **设备拉取**：合并和整库替换都从内置、数据和链接目录只解析本机清单，不加载插件代码或播种技能、空间。合并在事务提交后比较本人的接收地址；`--overwrite` 在替换成功后，用备份库和新库的本人设置分别解析地址，沿用同一套审计、内容授权撤回和通知。引用的设置按记录主键读取，缺项沿用清单默认值；地址不变、成员设置变化、预演及回滚不触发撤回。合并保留较新的记录，整库替换不比较记录时间。
- **运行中的服务**：`omem peer pull` 合并后调用本人专用的 `POST /api/plugins/telemetry/reload`，让同一数据目录的服务读入已保存的上报授权，随后才报告合并完成。刷新失败会报错；后续事件和排队批次都按刷新后的授权裁剪。整库替换要求先停服务，撤回写入本机配置，重启服务时即生效。
- 声明变宽（多了域、级别升高、多了内容类别、`members` 从否到是）算一次权限变化，要本人重新确认；`sendsTo` 改变也算权限变化。永久信任继续有效，但声明变宽会关闭该插件的上报授权，并通知本人重新查看声明。

## 五、本人怎么授权

声明说明插件可申请的范围；宿主配置决定实际给什么。网页（设置 → 插件 的卡片，`web/src/modules/plugins/components/PluginTelemetry.vue`）经下述 HTTP 接口修改，呈现以下内容。

- **总开关**：每个声明了上报的插件有一个“允许上报”开关，默认关。
- **范围**：服务级的事件（没有空间）单独一项；带空间的事件按空间勾选；旧六种事件仍只看 `plugins.eventSpaces`，新域只看 `plugins.telemetry`。
- **内容级别单独确认**：打开内容级别时弹确认，写明“这个插件会收到提示词、模型输出、工具参数和结果”，列出声明的类别和 `sendsTo`。
- **成员的运行**：`members: true` 且本人打开后才给。成员在自己的账号页能看到“这些插件会收到你的运行数据”和级别。
- **看得见**：插件卡片上常显一行“上报：概况 · 运行、工具、错误 · 3 个空间”，内容级别用醒目的标记；旁边有最近 24 小时的条数、失败数、丢弃数。

授权存在宿主配置的 `plugins.telemetry[<插件 id>]`：`{ enabled, service, spaces, level, content, members }`。实际级别取声明和授权里较低的，内容类别取交集。带空间的事件只看空间授权，无空间事件只看 `service`。成员事件要求声明与授权的 `members` 都为真；否则只给本人和系统事件。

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
| 尽力 | `tool.called`、`usage.recorded`、`run.queued`、`health.sample`、`notify.sent`、`content.*` | 进程内的有界缓冲，攒批交给插件；插件处理慢或缓冲满时丢最旧的，回调失败时丢掉本批，丢了多少在下一批里用一条 `telemetry.dropped` 告诉插件，也记在插件页 |

- 尽力投递的事件不写库：运行事件一天上百万条，再存一份没有必要，要补历史的插件自己从 `run.finished` 的汇总里取。
- **缓冲与批量**：每个订阅最多缓冲 5,000 条。`maxItems` 默认 200、范围 1–1,000，`maxWaitMs` 默认 5,000、最小 500。丢弃后下一批首条是 `telemetry.dropped`，`data` 为 `{ count, since }`，它也占批大小。
- **超时与并发**：回调时限 15 秒，超时算失败。持久与尽力投递共用订阅锁；回调忽略中止信号时，要等它实际返回才能再调。隔离进程通过 IPC 收同样的批。
- **授权变更**：入队和投递前都检查，降级时再次裁剪。撤回授权的排队事件跳过；停用或卸载插件则清空尽力缓冲、保留持久进度，仍受 14 天保留期限制。不补发首次启用前的历史。
- **统计**：每个订阅在内存里累计交出、失败和丢弃条数，接口按插件求和。取当前小时和前 23 个小时桶，重启清零；失败数包含重试，交出数包含丢弃提示。
- 给插件的 `ctx` 只有 `signal`、`settings`、`store`，不带用户身份：上报不代表任何人做事。

SDK 已提供 `toOtlp(events, { serviceName?, resource? })`，从主入口与 `/server` 导出。运行结束和工具调用成 span，错误与其他消息成 log，采样成 metric；未知事件也成 log。它是纯函数，不保留 started 事件，不发送请求。映射口径与导出的 `OTLP_ATTRIBUTES` 对照表见 [插件开发说明](../plugins.md#转成-otlphttp-json)。

## 七、内置的例子

内置“运行数据上报” `telemetryexport` 把获准事件写到 `<数据目录>/plugin-data/telemetryexport/` 的 JSON Lines 文件。文件按 UTC 日期分组、按大小续序号，默认单文件 50 MB，保留 7 天。设置里填了 http / https 地址就同时 POST；远端格式可选 JSONL 或 SDK 转换的 OTLP。请求超时 10 秒，失败交宿主重试，同批重试不重复写本地。

插件默认启用，独立上报授权默认关闭；没有收到事件时不写文件、不发请求、不起定时器。它声明 `level: meta`，只申请 run / tool / usage / error / health / audit / notify，不申请 content 和成员运行。鉴权值用 `secret: true` 保存，地址声明为 `setting:url`。完整设置表和文件命名见 [运行数据上报](../plugins.md#内置的运行数据上报-telemetryexport)。

## 分期

| 期 | 内容 | 状态 |
| --- | --- | --- |
| 一 | 信封和级别、`incidents` 表和 `recordIncident()`、把散落的错误接进来、`api.telemetry` 和两种投递、清单声明和授权的配置、服务级事件、`run` / `tool` / `usage` / `error` / `health` / `audit` / `notify` 各域 | 已实现 |
| 二 | `content` 域（声明、内容确认、遮盖）、成员的运行、`toOtlp` 和内置的 `telemetryexport` | 已实现（2026-12-05），包括内置导出、密钥设置与动态接收地址 |
| 三 | 网页：插件卡片上的上报一行、授权开关和空间选择、内容级别的确认、成员账号页的提示、服务状态页的错误记录列表 | 已实现（2026-12-05）：卡片常显一行（级别、域、范围、24 小时交出 / 失败 / 丢弃，内容级别带“含会话内容”标记），“上报设置”展开开关、级别（限声明）、内容类别、服务级、空间多选、成员、`sendsTo` 与核对不了的说明；升到内容级或多勾类别先弹确认再带 `confirmContent`；信任弹窗列出声明；成员账号页列出插件、级别和类别；数据页“服务状态”下列最近的错误（按来源筛选、链到运行）。非本人拿不到 `telemetry` 字段，只读状态目前看不到 |

## 实际字段表

每条事件都有 `v/id/type/at/level/node/spaceId`，以及有来源时的 `entity/trace/actor`。`actor.kind` 在所有级别可见，`actor.id` 从 `meta` 起可见。标识和分类是稳定字段，不附带空间名或人员姓名。

表中 `meta` 是在指标上新增的字段；`content` 继承指标和概况，只有 `content.*` 再带正文。内容事件在低级别完全不发送。`I` 表示 `kind/role/backend/model`。

| 事件 | `metrics` 的 data | `meta` 新增 | `content` 新增 |
| --- | --- | --- | --- |
| `run.started` | I、status | title | — |
| `run.finished` | I、status、durationMs、queueMs、providerQueueMs、observedFrom、tools、failedTools、usage、failure | title、message | — |
| `run.queued` | 宿主排队：I、status、queued、source；后端排队：queued、position、source | 后端排队的 message | — |
| `run.failover` | inScope、pinned、belowFloor（布尔值） | from、to、message、orderBy | — |
| `tool.called` | name、kind、status、ms、success、error | — | — |
| `usage.recorded` | I、contextUsed、contextSize | — | — |
| `error.host/run/tool/backend/sandbox/command/channel/scheduler/sync/plugin/search` | area、code、severity、count、firstAt、lastAt | message、fingerprint | — |
| `health.sample` | from、to、points（既有指标点，去掉含文字标签的 loop_source、tools） | — | — |
| `health.alert.opened` | kind | title、message | — |
| `health.alert.closed` | kind、durationMs | title | — |
| `audit.recorded` | action | target | — |
| `notify.sent` | kind、urgency、held、muted | title | — |
| `ask.opened` | kind | title | — |
| `ask.answered` | kind、approved | title | — |
| `content.prompt` | via、systemSent、instructions、messageChars | — | texts（system?、message） |
| `content.text`、`content.thought` | chars | — | text |
| `content.tool` | name、kind、status、ms | — | title、input、output |
| `content.message` | role | — | text |
| `telemetry.dropped` | count、since | — | — |

- **运行汇总**：`durationMs` 从运行表起止时间算，`queueMs` 从创建或可运行时间到开始算；`providerQueueMs` 累计各阶段后端排队。工具次数、失败次数和用量来自内存，结束后释放，不扫描 `run_events`。重启或运行中途启用订阅时只统计 `observedFrom` 以后的事件。
- **用量口径**：现有 `AgentEvent.usage` 只有上下文占用 `used/size`，`usage` 汇总为 `{ samples, contextUsed?, contextSize? }`（采样次数和末次快照）。输入、输出、缓存的计费合计等上游提供字段后再加。
- **工具名称**：现有 ACP 只有可能包含命令的显示标题。`name` 用 `kind`，缺省为 `tool`；完整标题只在内容级别给。`output` 是适配器已有的结果尾段，协议没有的完整输出不会补造。
- **通知口径**：`notify.sent` 表示通知已存入统一入口，`held/muted` 表示待补送或静默，不能当作渠道已送达回执。`ask.answered` 在答案写入成功后发，不带答案正文。
- **遮盖**：错误消息复用 `troubleSignature` 清洗，自定义 fingerprint 导出前再哈希，避免特征里夹带原文。按键名、已知值和令牌形状逐条遮盖，事件对象不复用。凭据文件路径命中 `.env`、auth/credentials/secrets/tokens 配置、PEM 或私钥时，工具输出整段遮盖。任意外部文件采用什么名字保存密钥，宿主无法完全识别。
- **密钥缓存**：每个 App 用 WeakMap 缓存排好序的密钥集合和编译后的匹配正则，TTL 为 5 秒。连接保存、刷新、删除和配置成功写盘后递增该数据目录的密钥版本，下次使用即重建；直接改密钥文件或环境变量最迟在缓存满 5 秒后的首条事件生效。不启定时器，缓存命中不读目录、不查保险箱。
- **热路径**：没有对应订阅时，`addRunEvent` 只多一次函数调用、事件类型表查询和最多三次内存 Set 判断。不会查运行链、读取密钥、创建信封或清洗文本。有订阅时运行链按主键最多读 64 层并缓存；遮盖器先做时间与版本检查，命中后只逐条清洗。密钥扫描和解密限于缓存首次构造、到期或写入失效之后。

## 宿主接口

```json
{
  "plugins": {
    "telemetry": {
      "sample": {
        "enabled": false,
        "service": false,
        "spaces": [],
        "level": "metrics",
        "content": [],
        "members": false
      }
    }
  }
}
```

| 接口 | 权限与返回 |
| --- | --- |
| `GET /api/plugins`（及单个插件接口） | 插件视图新增 `telemetry: { declared, grant, effective: { level, content, events }, stats: { delivered, failed, dropped } }`；未声明返回 null。成员的插件列表沿用权限视图裁剪。 |
| `PUT /api/plugins/:id/telemetry` | 只有本人可改，提交完整授权对象，省略字段取默认值。升为内容级、重开内容授权或增加内容类别时带 `confirmContent: true`；缺少时返回 400，说明类别和 `sendsTo`。每次成功修改写 `plugins.telemetry` 审计。通用设置保存不能绕过这个接口。 |
| `POST /api/plugins/telemetry/reload` | 只有本人可用，供本机 CLI 合并后同步服务。只从服务自己的配置文件重读 `plugins.telemetry`，不接受授权值或文件路径，返回 `{ ok: true }`。 |
| `GET /api/me` | `telemetry` 数组只含适用于该账号的插件 `{ name, level, content }`，不暴露地址、配置和其他人的范围。 |
| `GET /api/incidents?area=&since=&limit=` | 需要 `settings.system.view`。先按调用人能看的运行和空间筛选，再按 lastAt 倒序取记录。area 为错误域，since 为带时区的 ISO 时间。默认取 100 条，最多 500 条。返回错误字段、计数与首末时间。detail 是存储的 JSON 字符串或 null。 |

## 错误接入位置与边界

| 入口 | 记录 |
| --- | --- |
| `src/kernel/base/diagnostics/incidents.ts`、`src/main.ts` | `uncaughtExceptionMonitor` 观察异常及 Node 默认 fatal rejection；分别记 host/uncaught（fatal）和 host/unhandled-rejection（error），不接管异常、不改退出码。测试进程不安装。 |
| `src/kernel/modules/plugins/telemetry/telemetry-runs.ts`、`src/core/app.ts` | 运行状态 failed 且有错误时记 run/failed；运行事件从 `src/kernel/agent/run/runs.ts` 汇入。 |
| `src/kernel/base/diagnostics/tool-bugs.ts` | 宿主工具实现异常：tool/host-bug。 |
| `src/kernel/runs/run-setup.ts`、`src/kernel/agent/run/runner.ts` | 运行在 Agent 启动前因配置失败：run/setup-missing-tools、run/setup-no-backend，按角色、运行类型和原因归并。 |
| `src/kernel/agent/run/run-trouble.ts` | 现有每轮去重后记 sandbox 或 command，保留原通知。 |
| `src/kernel/agent/backends/capacity.ts` | 后端故障与 quota-exhausted；使用成员自己的账号时带成员归属。 |
| `src/kernel/base/diagnostics/health.ts` | 服务状态警报、采样失败；提醒打开、关闭及五分钟采样另发 health 事件。 |
| `src/adapters/channels/lark/bot/lark-bot.ts` | 长连接断开、重连成功、错误。 |
| `src/kernel/runs/scheduler.ts`、`src/main.ts` | 调度同步异常、返回 Promise 的拒绝，以及已有异步任务 catch 中的失败。 |
| `src/kernel/peers/peer-backup.ts` | 设备不可达、备份返回失败及抛错。 |
| `src/kernel/peers/pull-transfer.ts`、`src/kernel/peers/pull.ts`、`src/kernel/peers/federation.ts` | 拉取失败、合并失败、共享空间订阅同步失败。 |
| `src/kernel/modules/plugins/hooks/event-delivery.ts` | 第六次投递失败、实体队列暂停。 |
| `src/context/search/trace.ts` | 检索阶段失败或超时，含 worker 阶段结果。 |

独立的覆盖导入命令还没有可用的 App 实例，其回滚异常沿用命令行错误；共享写入 outbox 的逐条失败继续由已有重试记录负责。进程处理验证的是 Node 默认拒绝模式；显式改为 `--unhandled-rejections=warn/none` 的部署不经 fatal monitor，不在当前进程错误记录范围。

## 没定的

- `sendsTo` 要不要强制：隔离运行的插件要限制出网得走出网代理（`docs/v2/kernel/sandbox-everyday.md`），现在只对 Agent 运行生效。
- 采样：`tool.called` 量大时要不要按比例采样，还是只靠丢弃。先只做丢弃和计数，看真实的量再定。
- 历史回放：插件第一次启用时要不要补发最近若干小时的持久事件。先不补。
