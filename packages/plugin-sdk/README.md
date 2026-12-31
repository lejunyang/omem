# @omem-ai/plugin-sdk

The SDK for [omem](https://github.com/lejunyang/omem) plugins. A plugin's page runs in a sandboxed
iframe inside omem; this is how it talks to omem.

```ts
import { connect } from "@omem-ai/plugin-sdk";

const omem = await connect();             // waits for the shell: theme, route params
const sessions = await omem.get("sessions");
omem.on((event) => { /* this plugin's server events */ });
const live = omem.stream("live");         // a WebSocket to the plugin's service, through omem
// In a click handler, with `voice: true` in plugin.yaml: a conversation with omem's voice model.
const call = await omem.voice({ instructions: "Play a waiter…", onTurns: (turns) => draw(turns) });
const { transcript } = await call.stop();
```

- `@omem-ai/plugin-sdk`: `connect()` → `get` / `post` (only `/api/plugins/<this plugin>/…`), `on`,
  `navigate`, `openSettings`, `stream`, `voice` / `voiceStatus` (omem holds the microphone and the
  connection; the page gets the transcript only), and `renderBlock` / `renderView` for the agent's questions (forms) and views (metrics, callouts, tables, charts, comparisons) in a session.
- `@omem-ai/plugin-sdk/blocks`: `renderBlock` and `renderView` alone, without a framework.
- `@omem-ai/plugin-sdk/charts`: the charts and figures those blocks draw (`mountChart`, `metricsElement`, `sparkline`), for a page that wants them without a block. Colours come from omem's `--chart-*` tokens (`/plugins/_sdk/omem.css`). A chart draws itself in once when first seen; `setChartMotion(false)`, `data-chart-still` on an ancestor or `prefers-reduced-motion` turn that off.
- `@omem-ai/plugin-sdk/service`: for a plugin's service (Node): `serve({ http, socket })` on
  `127.0.0.1:OMEM_SERVICE_PORT`, refusing requests without omem's token.

omem's styles (buttons, inputs, cards, theme tokens) are at `/plugins/_sdk/omem.css` on the omem
server. Plugins in omem's data directory need not install this package: omem serves the same SDK at
`/plugins/_sdk/omem.js` and passes the service helper's path in `OMEM_SERVICE_SDK`.

The plugin format: [docs/v2/plugins.md](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md).

## 写给人看的内容

工具会写评论、消息或文档时，登记哪个参数是正文，omem 在写出去之前按这次运行选的模板查一遍（第一句说没说结论、对方看不看得懂），没过就请 Agent 改一次再写：

```ts
api.tool({ name: "shop_comment", description: "评论一张工单", write: true,
  schema: api.z.object({ ticket: api.z.string(), comment: api.z.string() }),
  writes: { kind: "message", label: "工单评论", field: "comment", target: "ticket" },
  handler: async (ctx, a) => { /* 照常写，不用自己检查 */ return "已评论"; } });
```

- `kind`：`message` 跟着这次运行选的消息模板；`document` 只在选了文档模板、或设置里给这条途径指定了模板时查。
- `label` 不超过 20 字，给设置和记录用。`field`、`target` 是 `schema` 里的参数名；`target` 说明写到哪里，改好以后的那一次按它认，不写就当都写到一处。
- 途径的 id 是 `<插件 id>:<工具名>`，在设置 `answers.outputs` 里能单独关掉。隔离运行和进程内运行都支持。

## 设备来源

设备池可以接到 omem 的远程页。在 `plugin.yaml` 声明 `permissions: { deviceProvider: true }`，再在服务端调用 `api.deviceProvider(def)`。`DeviceProvider`、`DeviceOffer` 和 `DeviceLease` 从 `@omem-ai/plugin-sdk/server` 导入类型。隔离运行和进程内运行都支持。

- `access` 省略或填 `"owner"` 时只有实例本人能选机。填 `"members"` 时，还允许有 `remote.devices` 权限并能访问插件空间的成员自行选机。每次占用都要用 `ctx.userId` 检查设备池里的操作权限。
- 需要个人账号的进程内插件可以声明 `memberCredential: "account"`。同时声明 `permissions.credential: true`，用 `api.credential` 注册本插件的 `account`。成员调用时，宿主提供这个人自己的只读 `ctx.login`。本人登录沿用插件原有的处理方式。
- 缺登录时页面展示「连接账号」。上游报告登录过期时，插件可抛出带 `code: "DEVICE_LOGIN_REQUIRED"` 的错误。成员登录失效后，旧会话不能改用其他人的账号续期或归还。设备池需支持到期回收。

| 方法 | 约定 |
| --- | --- |
| `list(ctx)` | 返回当前用户可占用或已持有的设备。每项有 `key`、`label`，可带 `detail`、`held` 和 `expiresAt`。 |
| `acquire(ctx, { key?, minutes? })` | 占用指定的一台，省略 `key` 时由来源选择。返回 `{ key, label, adb, expiresAt? }`。`adb` 可填无线调试的 `host:port`，也可填已连接设备的序列号。这台设备在调用前就由这个人占着时带上 `held: true`，宿主关会话时不会调 `release`。 |
| `release(ctx, { key })` | 归还租约。会话关闭、设备掉线，或占用后启动失败时都会调用。 |
| `renew(ctx, { key, minutes })` | 可选。续期后返回 `{ expiresAt? }`。有观众且已知到期时间时，宿主在到期前 1 分钟开始尝试续期，每次续 15 分钟。 |

上下文带开会话的人和 `AbortSignal`。宿主最多等待 30 秒。写方法还带 `idempotencyKey`，可传给设备池的幂等接口。占用默认请求 15 分钟。时间用带时区的 ISO 8601 字符串。有租期的来源应在池里设好到期回收，覆盖宿主异常退出的情况。

## 上报事件转成 OTLP

`toOtlp` 把事件批转成 OTLP/HTTP JSON，插件可以直接发给自己的监控。它不发请求、不保存状态，也不依赖 OpenTelemetry。

```ts
import { toOtlp, OTLP_ATTRIBUTES } from "@omem-ai/plugin-sdk/server";

const { traces, logs, metrics } = toOtlp(events, {
  serviceName: "project-a",
  resource: { "deployment.environment.name": "test" },
});
```

- **出口**：运行结束和工具调用转成 span；错误、通知、审计和正文转成 log；上下文占用与服务采样转成 metric。没有对应数据时省略该出口。未知事件转成 log。
- **链路**：宿主 id 经稳定散列转成 32/16 位十六进制；父子 span 和日志的关联保持一致。只收到 run.started 时不导出 span。
- **属性**：`OTLP_ATTRIBUTES` 提供统一名字，事件没有的字段不补造。完整的字段表与采样口径见 [映射说明](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md#转成-otlphttp-json)。主入口也导出同样的转换函数和类型。

## 带状态的对象与信号

服务端由宿主传入的 `api` 支持 `api.object`，本包从主入口导出 `PluginObject / PluginObjectState / PluginObjectFacts / PluginWorkflow / PluginObjectRead / PluginObjectSignal / PluginAssessFacts / PluginPerson / PluginObjectContext / PluginObjectApi / PluginSignal / PluginConnection / PluginHook / PluginHookRequest / PluginHookResult` 类型；沿用页面 SDK 的类型导出和声明构建方式，不把宿主的 App 和完整 PluginApi 带进页面包。

```ts
import type { PluginObject } from "@omem-ai/plugin-sdk";

const object: PluginObject = {
  kind: "pull-request",
  label: "合并请求",
  match: (url) => url === "https://github.com/example/shop/pull/7" ? "example/shop#7" : null,
  read: async (ctx, key) => {
    const connection = await ctx.connection("connect-github");
    if (!connection) throw new Error("请先连接 GitHub");
    const response = await connection.fetch("/repos/example/shop/pulls/7");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const pr = await response.json();
    return { title: pr.title, status: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open", link: pr.html_url };
  },
  statuses: { open: "进行中", merged: "已合并", closed: "已关闭" },
  final: ["merged", "closed"],
  poll: { minutes: 5 },
};
// register(api) 中调用 api.object(object)。
```

完整的链接匹配、读取及字段例子在 `plugins/github/server.ts`。宿主全名为 `<插件 id>:<kind>`；kind 用小写字母开头，后接小写字母、数字或短横线。statuses 非空，final 必须是已声明状态；poll 默认 15 分钟，最短 1 分钟，宿主每 5 分钟看一次哪些到期。对象只有事项关联且事项未结束、对象未到终态时才轮询，用事项主人的登录（团队订阅带来的，用订阅上写明的那个人的），按插件既有的进程内或隔离方式执行。插件停用或卸载后保留最后状态并标记来源已停用，不再轮询。

`await ctx.emit({ kind: "received", keys: { object: "example/shop#7" }, payload: { note: "状态已读取" } })` 记录 `plugin.<插件 id>.received`，并发出可触发规则的 `plugin.signal` 事件。`keys` 与 `payload` 序列化后各不超过 4000 字符。对象状态变化由宿主另记 `object.<全名>.<状态>` 并推进关联事项。给对象加按钮见[动作](#动作)。

`read` 可以多交 `revision`（你自己定的变化标记，比如头提交加评论数）和 `note`（这次变了什么）：状态没变而修订变了，宿主记 `object.<全名>.updated`，流程可以写 `done: { object, status: "updated" }`，规则的对象触发可选“有更新”。`updated` 是保留字，不能当状态名。

需求单、发布单这类走流程的单子，再交流程和事实，类型是 `PluginWorkflow`、`PluginObjectFacts`、`PluginPerson`：

```ts
const story: PluginObject = {
  ...object, kind: "story", label: "需求单",
  // 这张单子走的流程，用平台自己的名字和先后；每次读完都会问，按流程种类缓存
  workflow: async (ctx, key) => ({ id: "web", label: "网页需求", stages: [
    { id: "fe", label: "前端开发", group: "研发" }, { id: "be", label: "后端开发", group: "研发" }, { id: "qa", label: "提测", group: "测试" },
  ] }),
  read: async (ctx, key) => ({ title: "列表页导出", status: "open", link: "https://demo.example/stories/7", facts: {
    stages: [                                       // 可以同时在几个阶段上
      { id: "fe", since: "2026-12-10", owners: [{ id: "xiaolin", name: "小林", email: "lin@example.com" }] },
      { id: "be", due: "2026-12-28" },
    ],
    dueAt: "2026-12-30", links: [                   // 有关系的单子，每次给全
      { kind: "build", key: "D-7", title: "导出接口" }, { kind: "release", key: "R-1", title: "一月第一版" },
      { kind: "merge-request", key: "!12", label: "合并请求", title: "导出接口" },   // 没有插件声明的类型，写 label
    ],
  } }),
  // 可选：links 里这几种是它下面的，自动挂到同一件事项上去读；只写往下的，发布单不要写需求单
  follows: ["build", "release"],
  // 可选：轮询时一次读一批（最多 50 个），读不出来的写 error
  readMany: async (ctx, keys) => keys.map((key) => ({ key, error: "没有权限" })),
};
```

单子要不要提醒由你判断。`signals` 声明会给哪几种，`assess` 返回现在有的，类型是 `PluginObjectSignal`、`PluginAssessFacts`：

```ts
const watched: PluginObject = {
  ...story,
  signals: { late: "延期", unmerged: "开发单没合并" },   // id → 名字，团队能逐种关掉
  assess: async (ctx, facts) => {
    const late = facts.facts.stages?.find((s) => s.due && s.due < facts.today);
    const open = facts.item.objects.filter((o) => o.kind === "demo:build" && !o.final);
    return [
      // people 不写就找当前阶段的负责人；tone 只决定颜色
      ...(late ? [{ id: "late", detail: `计划 ${late.due} 完成`, people: late.owners, tone: "danger" as const }] : []),
      ...(open.length ? [{ id: "unmerged", label: `还有 ${open.length} 张没合并`, evidence: open.map((o) => ({ text: o.title, url: o.link })) }] : []),
    ];
  },
};
```

读完单子、事实变了或者过了一天时问一次，5 秒内要回；隔离运行的插件也能用。

宿主不解释这些内容，只按 `final` 判断结束没有。`ctx.credential("<id>")` 取本插件自己登记的登录，和 `ctx.connection` 一样取不到就抛错；它只在 omem 进程里运行时有。`api.itemProvider` 声明 `object: "story"` 后，导入的事项自动挂上键相同的这种对象。

平台能发 webhook 时声明回调（`PluginHook`），宿主马上重读你说的对象，不用等轮询；还没人跟的对象，在某个订阅的目标范围里就导入进来：

```ts
api.hook({ name: "mr", label: "合并请求有变化", handle(ctx, req) {
  // req.body 是原始文本，平台的签名自己校验
  const e = JSON.parse(req.body);
  return { refresh: [{ kind: "pull-request", key: e.key }] };
} });
```

地址是 `POST /api/hooks/<插件 id>/mr/<密钥>`，密钥由本人在 设置 → 插件 生成；每分钟最多 60 次，正文最大 1 MB，每次写审计。

平台能配置请求头时，优先用不带密钥的 `POST /api/hooks/<插件 id>/mr`，设置 `Authorization: Bearer <密钥>`，或按 `secretHeader` 声明的名字直接传密钥。旧路径仍可用。

`PluginHookOptions` 可声明 `ack: "first"`：宿主先持久化、再应答，之后调用 `handle`，失败有限重试，重启继续。不声明就同步处理。`dedup.headers` 可替换常见投递标识头，`dedup.bodyFields` 可取 JSON 正文的点号路径，`dedup.requireMatch` 要求两处都提供并一致，否则 400。`dedup.windowHours` 默认 24；同一标识下用原始正文哈希区分重复和冲突。额外签名头填进 `headers`，认证头不下传；`rateLimit` 可设 `perMinute` 和 `burst`。

`req.event` 提供 `format`、`data` 和 `trust: "untrusted"`。原始文本仍在 `req.body`，`req.deliveryId` 是处理重试和发送方重投共用的收件编号，`req.deliveryKey` 是发送方的标识（没提供就是 `null`）。支持 `webhook` 和 `openai-chat`（最后一条用户文本），默认自动识别。异步模式的 2xx 只表示收件。

异步回调可用 `accept(req, { duplicate, conflict, deliveryId })` 同步返回 `{ status, headers?, body }`，不做 I/O，不拿插件上下文。只有首次投递返回 2xx 才执行 `handle`；重复和冲突都不执行。默认冲突回 409，抛错或超时回 500。可用 `unauthorizedBody`、`rateLimitedBody`、`unavailableBody` 自定 401、429、503 的 JSON 体。完整示例见 `docs/v2/plugins.md`。

### 动作

对象可以声明按钮（`PluginObjectAction`）。每个动作是本插件自己的一个工具，宿主把对象的键放进 `arg`（默认 `key`）调用它：

```ts
api.tool({ name: "shop_merge", description: "合并一个合并请求", schema: api.z.object({ pr: api.z.string() }), write: true,
  handler: async (ctx, a) => { const c = await ctx.connection("connect-github"); /* 用 c.fetch 调平台，令牌由宿主代加 */ return "已合并"; } });
api.object({ ...object, actions: [{ id: "merge", label: "合并", tool: "shop_merge", arg: "pr", statuses: ["open"], confirm: "检查没过时平台会拒绝。" }] });
```

- `id` 小写字母开头；`label` 不超过 20 字；`tool` 必须以 `<插件 id>_` 开头；`statuses` 必须是已声明的状态，不写是任何状态都显示；`confirm` 是确认框里多说的一句。
- 事项页对象卡上按当前状态出按钮。本人点了确认后直接执行（不出审批卡片）；Agent 调用同一个工具时走它的审批档位，第一次见到时是“每次问”。每次执行写审计，执行完宿主马上重读一次对象。
- 动作工具放在 `object-actions` 分组，主助手可以用。插件拿不到令牌：工具里照常用 `ctx.connection(...).fetch` 代发；隔离运行的插件同样可以声明动作。GitHub 的“合并”（`github_merge_pull_request`）是完整例子。

- `to` 写做完以后的状态。是 `shipped` 里的，上线以后宿主会问建单的人要不要点它；上线、发布、合并这类动作写 `ships: true`，宿主不提议、也不问要不要以后自动。

### 替人建单

对象写了 `create`（`PluginObjectCreate`、`PluginCreateField`），宿主就能替点过头的人建一张：

```ts
api.tool({ name: "shop_ticket_new", description: "建一张工单", write: true, members: true,
  schema: api.z.object({ title: api.z.string(), idempotency_key: api.z.string() }),
  handler: async (ctx, a) => { /* 用 ctx.connection(...) 建，带上 a.idempotency_key */ return "建好了 https://demo.example/t/7"; } });
api.object({ ...ticket, create: {
  tool: "shop_ticket_new",
  fields: [{ id: "title", label: "标题", type: "text", required: true, from: "title" }],
  find: async (ctx, key) => null,   // 这个键建过就返回它的链接
} });
```

`fields` 的 `type` 是 `text`、`textarea`、`number`、`date`、`choice`（带 2 到 12 个 `options`），值按 `from`、`default`、请人在卡片上填的先后取。工具返回的文字里要有 `match` 认得的链接。建单只用那个人自己的登录，写了 `find` 才会在断开以后自动接着来。`from` 的取值和完整规则见 docs/v2/plugins.md 的“替人建单”。

### 存图片和二进制

工具里用 `ctx.saveArtifact({ name, data, caption })` 存一张图或一个导出文件（`data` 是 `Uint8Array`，最多 20 MB，`name` 带扩展名）。返回 `PluginArtifact`：

| 情况 | 存在哪 | `id` | `url` |
| --- | --- | --- | --- |
| 这次调用属于一次运行 | 运行的产物，运行页能看到 | `af…` | 带 key 的地址，不登录也能打开 |
| 没有运行（本人在页面上调、外部 Agent 调） | 调用者的存储文件 | `file:<名字>` | `/api/files/<名字>`，调用者自己能打开 |

`path` 是文件在 omem 机器上的位置，给能读图片的 Agent。Figma 的 `figma_render` 是完整例子。

## 处理材料

`MaterialFilter`、`MaterialBatch`、`MaterialVerdict` 是 `api.materialFilter` 的类型，从 `@omem-ai/plugin-sdk/server` 引入。材料存下来之前、移到团队空间之前交给 `check(ctx, batch)`，每条还一个结果。

```ts
import type { MaterialFilter } from "@omem-ai/plugin-sdk/server";

const payroll: MaterialFilter = {
  id: "payroll", label: "薪酬信息",
  kinds: ["chat", "doc"], moments: ["share"], can: ["redact"],
  check: (_ctx, batch) => batch.items.map((it) => ({
    id: it.id,
    redact: [...it.text.matchAll(/月薪\s*(\d+)/g)].map((m) => ({ start: m.index + m[0].length - m[1].length, end: m.index + m[0].length, label: "薪资" })),
  })),
};
```

- `start`、`end` 是 JavaScript 字符串下标。不能越界、不能重叠；打成什么样由 omem 写。
- 条数和 `id` 要和给的对得上，用到的结果都要在 `can` 和清单的 `permissions.material` 里。不对的话整批作废。
- 每批最多 5 秒。`reason` 会给材料的主人看，不要把内容写进去。

规则、失败时怎么办和设置见仓库的 `docs/v2/plugins.md`“处理材料”，例子是 `examples/plugins/guardkit`。

## 需求级别清单

`api.requestTiers({ id, label, tiers, classify? })` 声明这个团队的需求分几级（两到六级）。类型 `RequestTiers / RequestTier / TierRequest` 从主入口导出，字段见 docs/v2/plugins.md 的“需求分几级”。

## 界面插槽

服务端的 `api.slot(at, { block, when })` 把一个只展示的内容块放到 omem 自己的页面上：`item.panel`（事项页侧栏）、`flow.stage`（流程阶段下面）、`today`（今日页）。本包从主入口导出 `PluginSlot / PluginSlotWhen / PluginSlotPlace / PluginSlotContext / PluginSlotView / PluginSlotBlock / PluginSlotApi` 类型（`slots.ts`）。

```ts
import type { PluginSlotBlock } from "@omem-ai/plugin-sdk";

type Checks = { passed: number; failed: number };
const checks: PluginSlotBlock<Checks> = {
  // ctx：看页面的人（ctx.userId）、事项所在的空间（ctx.spaceId）；slot：位置、事项、阶段和对象（键、标题、状态、链接）
  load: async (ctx, slot) => {
    const c = await ctx.connection("connect-github");
    if (!c || !slot.object) return { passed: 0, failed: 0 };
    return countChecks(await (await c.fetch(`/repos/example/shop/commits/main/check-runs`)).json());
  },
  view: (d) => ({ title: "检查", components: [{ type: "metric", items: [{ label: "通过", value: d.passed }, { label: "失败", value: d.failed, good: "down" }] }] }),
};
// register(api) 里，先声明对象和块，再放插槽：
// api.block({ kind: "ci_summary", description: "合并请求的检查结果", display: true, schema, ...checks });
// api.slot("item.panel", { block: "ci_summary", when: { object: "pull-request" } });
```

- `when.object` 是本插件的对象类型：事项页侧栏上要求事项挂着这种对象（一个对象一块），阶段下面要求这一段跟着这种对象；`when.stage`（只用于 `flow.stage`）、`when.flow`、`when.space` 可写一个或一组。今日页不能写条件。
- `load` 的结果按块的 `schema` 校验，`view` 的结果按展示组件校验（`renderView` 画的那些，不能放交互页 `page`）；任何一步出错只是这一块显示错误。15 秒没结果算失败。
- 声明错了（位置、块、条件、对象类型不对，或块不是 `display: true`、缺 `load` / `view`），插件代码加载失败。只有在 omem 里运行的代码能声明插槽；插件停用或撤销信任时插槽消失。

开发插件时可以 `omem plugin link <目录>`：不复制，改了自动重新加载，信任按目录记。包里有 `build` 脚本、清单的 `server`（例如 `dist/server.js`）或服务脚本还没构建时，`omem plugin install` 先列出装依赖和构建的命令，确认后才运行。

## AI 账号的登录方式

成员用自己的 AI 账号时，插件可以给某个后端提供登录方式：`api.agentLogin(def)`，主入口导出 `AgentLoginDef / AgentLoginContext / AgentLoginResult / AgentLoginApi` 类型。`login(ctx)` 调 `ctx.show({ url, code })` 让 omem 把链接和验证码给这个人（网页上和飞书私聊里），把凭据写到 `ctx.env` 指的位置（他的账号目录里），需要时用 `ctx.secret.set()` 存一份按人保存的秘密，返回 `{ user, expiresAt }`；可选的 `refresh(ctx)` 在到期前 10 分钟被调用，返回新的 `{ expiresAt }` 或 `null`（要重新登录）；可选的 `logout(ctx)` 在他退出时清理。清单声明 `permissions.agentLogin: [<后端>]`，只在 omem 进程里运行。完整说明见 [plugins.md](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md) 的“AI 账号的登录方式”。

## 凭据：一次登录供给命令行和 AI 后端

`api.credential(def)` 登记一种凭据（`@omem-ai/plugin-sdk/server` 导出 `CredentialDef / CredentialContext / CredentialCommand / CommandDescription / CommandOutcomeCall / CommandOutcomeVerdict` 等类型），清单声明 `permissions.credential: true`，只在 omem 进程里运行。`provides.commands` 列出它供给的命令行；每条命令可以带：

- **描述性质**。`describe(call, ctx)` 返回 `{ op, effect, lendable?, label?, why? }`，其中 `op` 是稳定的单行键（1–300 字、无控制字符），`effect` 为 `read`、`write` 或 `unknown`。`label` 最多 120 字，`why` 最多 200 字。读取本地输入、换端点或换身份时可返回 `lendable: false`。本地输出文件不计入远端影响。上下文属于本人，回调超时为 3 秒。返回 `null`、无效结果或执行出错时保留旧规则。
- **批准人自己的登录**。业务群里的审批卡由另一位成员批准时，宿主核对命令、参数和卡片指定的目录，用掉一次授权，再在执行前的 `describe` 里传 `call.approvedBy`（批准人的用户 ID）。`call.member` 仍是发起人。自动借用、访客调用和旧版宿主都没有这个字段。插件只对核验过的调用允许使用批准人的登录，其他调用仍可返回 `lendable: false`。
- **按实际参数判定的命令**。先检测 `api.supportsDynamicCommandDescription`；在命令上声明 `strictDescribe: true`，对这类调用返回 `dynamic: true`。宿主不采纳过去按操作名保存的性质、命令前缀的放行、整轮批准或插件记忆；保留明确的拒绝和审批。写只可批准当前完整参数及目录一次，未知默认也是。动态读取可提供不含命令原文或秘密的单行 `resource`（1–1024 字），用来预检真正执行这条调用的账号；不能借用时设 `lendable: false`。严格模式下，显式返回 `null` 仍是普通命令，但异常、超时或无效描述会拒绝，不退回命令规则。
- **一次批准一类**。宿主有 `api.supportsDynamicGroup` 时，动态描述的 `effect` 为 `unknown` 可以带单行的 `group`（1–200 字）。卡片多一个“这一轮的同类查询都通过”，选了以后本轮 `group` 相同的调用不再问，已经弹出的同类卡也一起放行。只给内容已经看全、没发现写入、只是有别的选项没核对过的调用；会改变含义的选项和它的值要算进 `group`。写和只读带 `group` 会被拒绝。
- **参数写在文件里**。宿主有 `api.supportsCommandInputs` 时，命令可以声明同步回调 `inputs(argv)`，返回这次调用要读的文件（最多 4 个，照参数里的原样写）。宿主按这一轮看到的目录去读，把正文放进 `describe` 和 `judge` 的 `call.inputs`（`[{ path, text }]`）。读不到的不在里面：路径不存在或这一轮看不见、不是 UTF-8 文本、文件合计超过 1 MiB 的部分。审批绑定读到的内容，批准之后文件变了就不执行。文件正文不存入审批记录。发给调用者的飞书私聊卡可显示遮盖部分值的 SQL 预览。
- **全局选项**。宿主支持 `api.supportsCommandLead` 时，凭据的命令可以声明 `lead: ["--site=", "--json"]`。`--site` 后需要值，`--json` 后直接跟子命令。宿主同时提供 `api.supportsDottedCommandLead` 时还可以声明 `--output.format=` 这类带点的选项。未声明且有歧义时，单靠只读前缀不能自动借用。可用完整的 `args` 或 `describe` 确认读取。资源名有歧义时，先补全声明。重复选项需要匹配具体值时，所有值都应相同。
- **借用时分开授权**。已有命令可直接在插件设置中按关键词限制借用。要按权限点授权，在 `plugin.yaml` 声明 `loanCapabilities`，用 `describe` 的 `op` 指定。宿主有 `api.supportsLoanCapabilities` 时，可返回 `requires: [{ capability: "report.read", resources: ["prod.report.daily"] }]`。只检查借用，不改变 `resource` 的预检含义。
- **列出能查什么**。宿主有 `api.supportsCommandQueries` 时，`queries()` 返回 `[{ subcommand, label?, count? }]`，本人在访客档案的“能跑的命令”里从中选。它只提供选项，15 秒内返回；每次调用仍按 `readOnly` 和 `describe` 判定。
- **决定是否执行**。`judge(call, ctx)` 返回放行、审批或拒绝。因性质待定而要求审批时，可以返回 `action: "approve", askEffect: true`。审批人是本人且有待认定的键，才提供读写认定选项。读认定可免这类审批，写认定仅放行当前一次。
- **读取宿主认定**。`judge` 和 `outcome` 的调用数据可带 `described: { op, effect, source: "owner" | "plugin" }`。本人认定由所有人共用，授权的作用范围仍按人和规则确定。普通调用先看本人认定。没有认定时，`describe` 明确返回 `write` 就不能靠 `readOnly` 自动借登录。描述为 `unknown` 时，原有的静态只读声明仍有效。
- **兼容旧版只读检查**。既没有命中静态声明又没有有效描述时，已有的 `readOnlyCall` 仍可确认只读。它本身不能证明读取权限。命令被拒后，单凭这个回调不能按资源另找出借人。重试已向成员共享的本人登录时，若有明确资源和 `precheck`，仍需核实完整调用。
- `outcome(call, ctx)`：每次执行结束后判断它为什么失败，返回 `{ reason: "denied" | "expired" | "unauthenticated" | "failed" | "ok", applyUrl?, resource?, why? }`，或 `null` 表示没意见。输出是纯文字、跨行 JSON 还是链接放在自定义字段里，都由你的代码读。助手报告这条命令为什么失败时会再调一次，`call.reported` 里是助手的说法：可以确认、改判、换链接，或返回 `failed` 说明其他原因。首次判断就返回 `failed` 和 `why` 时，omem 会把说明附在用自己账号执行的命令输出后。只写安全的处理建议，不带凭据或原始输出。
- **问答查询依赖的工具**。支持 `api.supportsCommandTool` 时，命令的 `requiresTool(argv)` 返回 `null` 或同一插件的 `{ id, loginFile? }`。对应凭据在 `provides.commandTool` 声明固定的 `name`、数字版本 `version` 和 `install({ directory, version, signal })`，只在 `bin/<name>` 提供一个独立的可执行文件。主人批准后供查询共用。传了 `loginFile` 时，在个人登录回调里用 `ctx.commandTool.executable` 完成授权，在 `ctx.commandTool.directory` 里写入 `session`，退出时删除。仅当前查询的独立执行器能在 `/tmp/<loginFile>` 读取它。
- **带配套文件的子程序**。检查 `api.supportsCommandRuntimes` 后，在命令所属凭据的 `provides.commandRuntimes` 里登记 `{ name, version, pathEnv, uses?, install }`。只读调用返回 `{ runtime: "sample" }`。宿主只读挂载这版程序和配套文件，将沙箱内的 `bin/sample` 路径交给 `pathEnv` 指定的变量。需要个人授权的子程序可在 `provides.commandTool` 声明 `pathEnv`，仍由同插件的 `{ id, loginFile }` 选择。
- **查询用的 Node.js 模块**。检查 `api.supportsCommandModules` 后，在命令所属凭据的 `provides.commandModules` 里登记 `{ name, version, uses?, install }`。只对需要这个模块的只读调用返回 `{ nodeModule: "sample-render" }`。安装器将锁定版本的包和依赖放入 `directory/node_modules`，禁用安装脚本和链接。宿主核对包名、版本与文件后，只在该命令的隔离环境中设置 `NODE_PATH`。模块不需要登录。
- **账号页授权**。命令的辅助程序可以在登录时安装，主人确认后继续。这类凭据如果没有提供其他命令或后端，仅限本人使用。宿主支持 `api.supportsCommandToolUses` 时，在 `provides.commandTool.uses` 中列出使用它的命令路径。只用于展示，实际范围由 `requiresTool` 和命令权限决定。
- **共享安装内容，不共享账号**。检查 `api.supportsMemberInstallView` 后，命令可声明同步回调 `memberInstallView({ cacheDir, memberHome, argv })`。返回至多 32 对 `{ source, target }`：来源相对于本插件专用缓存，只放管理员发布的不可变程序和清单；目标相对于本次实际用的成员 HOME，必须在该命令声明的 `state` 目录内，不能覆盖整个目录。一次返回同一版本的一组挂载，返回空数组保持原样。不要从成员提供的路径选程序，更不能把登录文件放进缓存。本人执行不调用它。
- `memberCommandEnv(ctx, argv)` 在命令获准后为选中的成员提供登录变量。只返回 `loginEnv` 声明的键；值只给执行进程。先检查 `api.supportsMemberCommandEnv`；如果变量名是新版才支持的，用 `api.acceptsCommandLoginEnv?.(key)` 确认宿主能登记它（如 `ACME_USER_JWT`）。给短期令牌时按完整参数限制用途，避免工具读取任意配置或把令牌发往别的地址。
- 宿主声明 `api.supportsOwnerCommandEnv` 时，可以给需要本机登录的查询另写 `ownerCommandEnv(ctx, argv)`。本人自己查询或宿主按出借规则选中本人时才取值。和成员回调一样，先核对完整参数，只返回 `loginEnv` 声明的键。不要在成员回调里自行切换到本机账号。
- `outcomes`：旧的快捷写法，几条 JSON 字段匹配；没有 `outcome` 或它返回 `null` 时才看。`outcomes.applyHosts` 可以写申请链接允许的域名（`example.com`、`*.example.com`）：从命令输出、助手报告里读到的其他域名的链接不会给人看；`outcome` 自己返回的链接不受限。
- `replay`：可选，告诉评测怎么比对命令录像、什么时候可以重查。

**给成员的专用浏览器提供登录**。宿主支持 `api.supportsBrowserLogin` 时，受信任的进程内插件可声明 `provides.browser: CredentialBrowser`。指定固定 HTTPS 源 `origin`，在 `session(ctx)` 里核实成员自己的登录，只返回稳定的 `subject` 和登录所需的 Cookie。登录缺失或已过期返回 `null`，无法核验则抛错。时间戳用毫秒。

需要在飞书卡片里直接打开官方登录页时，提供 `prepareLogin(ctx)`，只签发短时链接。成员同意后，宿主用新上下文调用返回的 `complete(ctx)`。不要在准备链接时完成登录、轮询或交出会话。授权和出借分开，详见 `site/develop/extensions.md`。

**给交办提供专用工具**。宿主支持 `api.supportsCodingTools` 时，私有凭据插件可在 `provides.codingTools` 中登记 `{ name, install }`。来源标识为 `插件名:凭据名`。主人批准后，`install({ directory, version, signal })` 把指定版本的可执行文件放到 `directory/bin/<name>`，用 `--version` 能查到版本。只写本次工具的文件，不创建链接，不复制登录状态。停用插件会中止安装，旧产物也不再加载。

**给成员提供下载源**。在 `api.supportsDownloads` 为真时，凭据可在 `provides.downloads` 里登记多个 `CredentialDownload`。下面的例子只允许读取一个包的索引和安装包，登录过程已经把这名成员的令牌存入 `ctx.secret`。

```ts
const source: CredentialDownload = {
  origin: "https://packages.example.test",
  env: { PIP_INDEX_URL: "{url}simple/" },
  accepts: path => path === "simple/sample/" || path === "files/sample-1.0.0-py3-none-any.whl",
  async authorization(ctx) {
    const token = await ctx.secret.get()
    if (!token) throw new Error("请先登录")
    return "Bearer " + token
  },
}
```

- `origin` 只能是固定的 HTTPS 源，不带路径、账号或查询参数。`accepts` 同步检查解码一次的相对路径，只有返回 `true` 才能发出 GET。宿主先拒绝路径穿越、查询参数和有歧义的转义。
- `env` 只放公开配置。宿主把 `{url}` 换成本次运行中这个源独有的回环地址，末尾带 `/`。支持 `GOPROXY`、`NPM_CONFIG_REGISTRY`、`PIP_INDEX_URL`、`UV_INDEX_URL` 和以 `_INDEX_URL`、`_REGISTRY_URL`、`_DOWNLOAD_URL` 结尾的客户端变量。两个源不能占用同一个变量。
- `authorization(ctx)` 从成员本人的只读凭据上下文取得完整的 Authorization 值。宿主只把它发给通过出网检查的固定源。插件不能通过这条通路给沙箱设置登录变量。
- 索引含绝对链接时，可用 `index.accepts(path)` 选出要改写的 UTF-8 JSON 或 HTML，`index.rewrite(body, urlFor)` 返回改写后的文本。先核对原链接的来源，再把相对路径传给 `urlFor`，它只为同一下载源允许的路径生成临时链接。索引最多 8 MiB，包文件默认直接传输。不要把临时链接写进锁文件或分享给别人。

`login(ctx, show)` 的每一步调 `show(step)`（类型 `CredentialStep / CredentialPrompt / CredentialShow`）：
- **链接和验证码**：`{ url, code?, expiresInSec? }`。`expiresInSec` 是官方链接能用多少秒，不写按 11 分钟说；宿主有 `api.resolveCommand` 时才能写。
- **要复制的内容**：`text`，比如一段公钥；不能放秘密。
- **问这个人**：`input: { label, hint?, placeholder?, secret?, choices? }`，在账号页填一行或选一项，`show` 返回 `Promise<string>`。只有他自己的网页会话能答，每个问题只收一次。答案只交给这次登录，omem 不存、不记、不发飞书。登录结束或下一次 `show` 时，这个 `Promise` 被拒绝。
- **飞书私聊**：带 `text` 或 `input` 的步骤，私聊里只发账号页的链接。

给 git 登录某个代码平台时，在每条 git 声明上写 `hosts: ["git.example.com"]`（先看 `api.supportsGitHosts`）。成员推送别的主机上的仓库时，omem 就不会叫他来登录这一份；写了 `hosts`，没登录的成员从这些主机拉代码时才能用本人的登录。登录只认 SSH 或只认 HTTPS 时，在他账号目录的 `.gitconfig` 里写好 `url.<登录认的地址>.insteadOf`，omem 给的是仓库登记的原样地址。

插件要自己启动命令行时用 `api.resolveCommand(name)` 找它，返回 `{ path, real, roots }`；版本管理器的转发程序由 omem 换成真实程序，找不到时抛错。

凭据插件也可以用 `api.tool` 登记自己的工具（比如提交权限申请），规则和其他插件工具一样；工具里 `ctx.credential(<凭据 id>)` 返回调用者自己那份登录的上下文（秘密只读），没登录时是 `null`。离线示例在仓库的 `examples/plugins/acmeauth`，完整说明见 [credentials.md](https://github.com/lejunyang/omem/blob/main/docs/v2/kernel/credentials.md)。

### 声明评测重放规则

在 `provides.commands` 里加声明，不用写回调。例如 `demo-cli logs get` 保留最近三天的日志：

```ts
{
  name: "demo-cli",
  readOnly: [{ subcommand: ["logs", "get"] }],
  replay: {
    ignoreOptions: ["--limit", "--format", "--output-file"],
    live: [{ match: { subcommand: ["logs", "get"] }, days: 3 }],
  },
}
```

- **`ignoreOptions`**：只列不改变查询对象或条件的选项。长短写法分别列（如 `--format`、`-o`）。比对会跳过选项及其值；无值开关尽量放末尾或其他选项前，避免其后的操作数被当成值。返回和输出文件沿用录像，不重新格式化或更名。
- **`live`**：只有录像没对上，原始参数同时命中 `readOnly` 和这一条的 `match`，且提问距今不超过 `days`，才用本人的登录查询。`readOnlyCall` 不算声明命中。确保匹配到的完整调用不会改外部数据；有改变操作性质的选项时要在匹配中排除。遇到拒绝或要审批的命令都不执行。
- **本地文件**：实时查询在临时工作目录启动。可用相对路径写输出文件，不接收绝对路径或跳出临时目录的参数。同一次评测会复用同命令、同参数的查询结果；结果会标“实时查询”，可能包含提问之后的数据。

## 场景包与聊天渠道

插件清单支持 `rules: [名称]`（`rules/<名>.yaml`，首次导入且停用）、`flows: [id]`（`flows/<id>.yaml`，流程定义，启用时补进流程清单，本人已有同 id 的不覆盖，删掉的不再加回来）和 `mcp`（命令 / 网址、变量 / 请求头名字列表，密钥值由本人在 Agent 页填）。`omem plugin pack` 可导出现有档案、完整技能目录、规则、流程和 MCP；默认写到数据目录 `plugins-out/`，拒绝文本中的已存密钥和用户目录绝对路径。安装接受本地目录并复制，命令 MCP 要先信任插件。完整的场景包例子（流程 + 技能 + 对象状态变化规则）在仓库的 `examples/plugins/ghdelivery`。

服务端的 `register(api)` 可以调用 `api.channel`，它由 omem 宿主提供；本包当前导出页面 SDK、内容块和服务帮助模块，不单独导出宿主的 `PluginApi` 类型。完整接口见 [plugins.md 的渠道](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md#渠道)：

```ts
export default function register(api) {
  const channel = api.channel({
    id: "matrix",
    label: "Matrix",
    owner: (settings) => settings.ownerId,
    maxLength: 4000,
    send: async ({ chatId, topicId }, text) => {
      // text 已按 maxLength 分段，用平台客户端发送。
    },
    // 渠道被停掉时调用一次：关掉自己开的监听、定时器和连接。
    close: () => client.stop(),
  });
  // 平台监听器收到消息时：
  // await channel.receive({ chatId, topicId, isGroup, senderId, text, messageId, addressed: true });
}
```

清单加 `settings: [{ key: ownerId, label: 本人在这个平台上的 id, type: text }]`。渠道只能在 omem 进程里运行，信任并启用后才注册；不支持隔离模式。宿主管身份和会话，群里只回答 `addressed` 的消息；通知给平台身份 id 对应的私聊。停用或撤销信任后宿主注销发送器和通知 sink，旧 `receive` 失效，发送错误只记录。

## 云端身份声明

插件清单可声明 `cloudIdentity: { command, authenticator, commands? }`。`command` 是在云端沙箱输出凭据的一行命令；`authenticator` 必须属于本插件且列入 `permissions.authenticators`。`commands` 是探测时查找的命令名，最多 50 个。宿主不执行凭据命令，也不保存凭据。SDK 的 `CloudIdentity` 类型从 `@omem-ai/plugin-sdk/server` 导出。
