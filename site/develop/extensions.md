# 扩展点逐个写法

这一页按用途列出每个扩展点：什么时候用、清单声明什么、实现什么接口、超时和失败时会怎样。工具和 `ctx` 见[服务端接口](./server-api)，回调、订阅和上报见[事件](./events)，内容块和插槽见[页面](./page)。

## 先选对扩展点

| 想做的事 | 用哪个 |
| --- | --- |
| 让 Agent 能查、能操作某个系统 | [`api.tool`](./server-api#工具-api-tool) |
| 工单、发布单挂到事项上，状态自己更新 | [对象](#带状态的对象-object) |
| 把外部待办整批同步成事项 | [事项来源](#事项来源-itemprovider) |
| 流程等一个外部条件 | [完成信号](#完成信号-flowsignal) |
| 流程里跑一段固定的自动化 | [阶段执行](#阶段执行-stagerunner) |
| 阶段做完前核对是否合格 | [完成前检查](#完成前检查-stagegate) |
| 新平台的授权登录 | [连接器](#连接器-connector)，再加[平台包](#平台包-platform)读内容 |
| 公司账号登录一次，供给命令行和 AI | [统一凭据](#统一凭据-credential) |
| 打码、过滤进入 omem 的内容 | [处理材料](#处理材料-materialfilter) |
| 专有文件格式变成可搜索的材料 | [材料解析](#材料解析-sourceparser) |
| 通知发到另一个工具 | [通知出口](#通知出口-notifier) |
| 在另一个聊天工具里和 omem 说话 | [聊天渠道](#聊天渠道-channel) |

## 共同的规则

- **id**：各扩展点的 `id` 用小写字母开头，后接小写字母、数字、连字符。公开名字由 omem 加上插件 id，写成 `<插件 id>:<id>`，流程、设置和命令行里都用这个全名。
- **空间范围**：清单声明了空间时，扩展点只在那些空间里生效；一个都没声明就对所有空间生效。
- **时限**：到时间后 `signal` 中止，这次按失败处理。请求都要带上 `signal`。
- **返回值会校验**：多余的条目、越界的位置、超长的文字都会让这次结果作废，原因写在日志或对应的设置页里。
- **停用即撤销**：插件停用、撤销信任或重新加载时，它登记的扩展全部撤下。

---

## 带状态的对象 object

**什么时候用**：外部系统里有“一张单子”，它有标题、状态和链接，希望能挂到[事项](../features/items)上、状态变了自动更新、能在事项页直接操作。

**清单**：不用声明权限。读取要用连接时，在 `connectors` 里列出平台。

```js
api.object({
  kind: "ticket",
  label: "工单",
  match(url) {
    return /^https:\/\/desk\.example\.com\/t\/(\d+)/.exec(url)?.[1] ?? null;
  },
  async read(ctx, key) {
    const desk = await ctx.connection("desk-cloud");
    if (!desk) throw new Error("请先在账号页连接示例工单");
    const response = await desk.fetch(`/api/tickets/${key}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const t = await response.json();
    return {
      title: t.title,
      status: t.state,
      link: `https://desk.example.com/t/${key}`,
      fields: [{ label: "优先级", value: t.priority }],
      revision: t.updatedAt,
    };
  },
  statuses: { open: "处理中", waiting: "等回复", closed: "已关闭" },
  final: ["closed"],
  poll: { minutes: 15 },
  actions: [{ id: "close", label: "关闭工单", tool: "desk_close", statuses: ["open", "waiting"], confirm: "关闭后提单人会收到通知。" }],
});
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kind`、`label` | 是 | 类型和显示名。流程、规则里写 `<插件 id>:<kind>` |
| `match(url)` | 是 | 认得这个链接就返回对象的键，否则 `null`。同步执行，不要发请求 |
| `read(ctx, key)` | 是 | 读一次现在的状态，15 秒内返回 |
| `statuses` | 是 | 状态到中文名。不能用 `updated`，它是保留字 |
| `final` | 是 | 哪些状态算结束，到了就不再轮询 |
| `poll.minutes` | 否 | 多久看一次，默认 15，最短 1。omem 每 5 分钟检查一次哪些到期，所以实际间隔不会短于 5 分钟 |
| `readMany(ctx, keys)` | 否 | 一次读最多 50 个，60 秒内返回 `[{ key, state? , error? }]`。对象多时写上能省很多请求 |
| `actions` | 否 | 事项页对象卡上的按钮，每个对应本插件的一个工具 |
| `workflow`、`signals`、`assess`、`follows` | 否 | 走多阶段流程的单子用，见下 |
| `create`、`shipped` | 否 | 让 omem 替人建单，见下 |

`read` 返回的字段：`title`、`status`、`link` 必填；`fields` 是要展示的键值；`revision` 是自己定的变化标记（例如头提交加评论数），状态没变而它变了，omem 记一次“有更新”；`note` 用一行说明这次变了什么；`facts` 见下。

**读取失败**：保留上次的状态，按 5、15、60 分钟退避重试，连续两次失败后页面显示“读不到”。对象没有挂在进行中的事项上时不轮询。想更及时，让平台用[回调](./events#接收外部回调)通知。

**按钮和工具是同一条路**：`tool` 必须是本插件的工具，对象的键放进参数 `arg`（默认 `key`）。Agent 调用它时默认每次先问；使用者自己点按钮直接执行，执行后立刻重读一次。`to` 写执行后会到的状态；上线、发布、合并类动作写 `ships: true`，omem 不会主动提议，也不会问“以后自动吗”。

### 走流程的单子：workflow 与 facts

需求单、发布单这类对象有自己的阶段、负责人和截止时间。交出来以后，[团队跟踪](../features/collaboration)能展示它们并据此提醒。

```js
workflow: async (ctx, key) => ({
  id: "web", label: "网页需求",
  stages: [
    { id: "dev", label: "开发", group: "研发" },
    { id: "qa", label: "测试", group: "测试" },
  ],
}),
read: async (ctx, key) => ({
  title: "列表页导出", status: "open", link: `https://desk.example.com/t/${key}`,
  facts: {
    stages: [{ id: "dev", since: "2026-12-10", owners: [{ id: "xiaolin", name: "小林", email: "lin@example.com" }], due: "2026-12-28" }],
    people: [{ id: "xiaowang", name: "小王", role: "提需求的人" }],
    dueAt: "2026-12-30",
    blockers: [{ reason: "等接口文档", waitingOn: "小王" }],
    links: [{ kind: "release", key: "R-1", title: "一月第一版" }],
  },
}),
```

| `facts` 字段 | 内容 |
| --- | --- |
| `stages` | 现在在哪几个阶段，可以同时有多个。`id` 对应 `workflow` 里的 |
| `people` | 相关的人，每人写 `role`。omem 按 `email` 对应到成员 |
| `dueAt`、`releaseAt` | 截止和上线时间 |
| `blockers` | 平台上登记的卡点 |
| `chats` | 绑定的群，`{ id, name? }` |
| `links` | 相关的别的单子。每次给全；没有写 `[]`；这次没查到就不写这个字段，保留上次的。`waits: true` 表示要等那张做完 |

时间用 ISO 日期或带时区的日期时间。

- **`follows`**：列出 `links` 里哪几种属于它下面的单子，例如需求单写 `["story-dev", "release"]`。团队空间的事项挂上需求单后，这些自动跟着挂上并读取，最多向下两层、20 个。只往下写，别互相指。
- **`signals` 加 `assess(ctx, facts)`**：由插件判断要不要提醒。`signals` 是 `{ id: 名字 }`，团队可以逐项关掉；`assess` 返回 `[{ id, label?, detail?, people?, since?, evidence?, tone? }]`。`facts` 里除了刚读到的状态，还有今天的日期、各阶段停了几个工作日（`stayedDays`）、同一件事项上别的单子、编码进展和记下的卡点。状态有变化或过了一天会问一次，5 秒内返回；失败时保留上次的提醒。

### 替人建单：create

写了 `create`，omem 就能在受理需求或流程走到“建单”时，列出要填的内容请这个人点头，再用他自己的登录建单。

```js
shipped: ["closed"],
create: {
  tool: "desk_create",
  fields: [
    { id: "title", label: "标题", type: "text", required: true, from: "title" },
    { id: "owner", label: "负责人", type: "text", required: true, from: "owner" },
    { id: "priority", label: "优先级", type: "choice", options: [{ value: "P1", label: "高" }, { value: "P2", label: "普通" }], default: "P2" },
  ],
  find: async (ctx, key) => findTicketByRequestKey(ctx, key),
},
```

| `from` | 值从哪来 |
| --- | --- |
| `title`、`detail`、`done`、`due` | 需求的标题、做什么、怎么算做完、截止日期 |
| `owner`、`requester` | 做的人、提的人在这个系统里的账号 |
| `branch`、`repo` | 事项的编码分支、仓库地址。有了才会建 |
| `object:<类型>` | 事项上另一种单子的键。有了才会建 |
| 不写 | 用 `default`，也没有就请人在卡片上填 |

- **工具要求**：`tool` 标 `write: true`；想让成员也能建，再标 `members: true`。参数是各字段的 `id`，外加一个 `idempotency_key`。同一件事项的同一种单子，这个键始终一样。
- **返回**：文字里要带新单子的链接，而且 `match` 认得。
- **`find(ctx, key)`**：按 `idempotency_key` 查有没有建过，返回链接或 `null`。写了它，连接中断后也不会重复建；不写时，断在半路就请人先去看一眼，不自动重试。
- **`shipped`**：`final` 里哪些表示已经上线。到了这些状态，omem 告诉提需求的人。
- **字段**：1–20 个，`type` 可选 `text`、`textarea`、`number`、`date`、`choice`（2–12 个选项）。

可参考内置的 GitHub 平台包，对象写法在 [`plugins/github`](https://github.com/lejunyang/omem/tree/main/plugins/github)。

---

## 完成信号 flowSignal

**什么时候用**：流程的某一段要等外部条件，例如“发布单通过”“文件到了”。

**清单**：`permissions: { flow: { signal: true } }`

```js
api.flowSignal({
  id: "published",
  name: "文章已发布",
  describe: "内容系统里的文章变成已发布就算完成",
  params: { type: "object", properties: { article: { type: "string" } }, required: ["article"], additionalProperties: false },
  async check(ctx, signal) {
    const response = await api.fetch(`https://cms.example.com/api/articles/${ctx.with.article}`, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { state, url } = await response.json();
    return state === "published"
      ? { done: true, evidence: [{ text: "已发布", link: url }] }
      : { done: false, waitingOn: `文章现在是 ${state}`, recheckAfterSec: 120 };
  },
});
```

流程里这样用：

```yaml
stages:
  - id: publish
    name: 等发布
    by: wait
    done: { signal: "cms:published", with: { article: a-42 } }
```

| 参数 | 内容 |
| --- | --- |
| `ctx.item` | `{ id, title, spaceId }` |
| `ctx.stage` | `{ id, name, since }` |
| `ctx.with` | 流程里写的参数，已按 `params`（JSON Schema）校验 |
| `ctx.materials` | 事项上挂的材料，`[{ kind, ref }]` |

| 返回 | 限制 |
| --- | --- |
| `done` | 必填 |
| `evidence` | 最多 30 条，`text` 最多 2000 字符，`link` 可以是网址、omem 页内链接或 `src:` 引用 |
| `waitingOn` | 在等什么，最多 1000 字符，显示在阶段上 |
| `recheckAfterSec` | 多久再问，10–3600 秒，默认 60 |

**时限和失败**：每次 5 秒。报错或超时后，30 秒起逐次加倍重试，最长隔 1 小时，阶段上显示“问不到”和原因。失败不会让阶段完成，也不会让它失败。

示例：[`examples/plugins/stagekit`](https://github.com/lejunyang/omem/tree/main/examples/plugins/stagekit)。

## 阶段执行 stageRunner

**什么时候用**：流程里有一段是固定步骤，不需要 AI 判断，例如触发构建、生成报表。

**清单**：`permissions: { flow: { run: true } }`

```js
api.stageRunner({
  id: "build",
  name: "触发构建",
  describe: "按事项触发一次构建并等它结束",
  params: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
  async start(ctx, signal) {
    const response = await api.fetch("https://ci.example.com/api/builds", {
      method: "POST", signal,
      headers: { "content-type": "application/json", "idempotency-key": ctx.idempotencyKey },
      body: JSON.stringify({ job: ctx.with.job }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { ref: String((await response.json()).id), status: "running" };
  },
  async check(ref, signal) {
    const build = await (await api.fetch(`https://ci.example.com/api/builds/${ref}`, { signal })).json();
    const status = { queued: "running", running: "running", passed: "done" }[build.state] ?? "failed";
    return { ref, status, summary: build.message, evidence: [{ text: "构建记录", link: build.url }] };
  },
  async cancel(ref, signal) {
    await api.fetch(`https://ci.example.com/api/builds/${ref}`, { method: "DELETE", signal });
  },
});
```

```yaml
  - id: build
    name: 构建
    by: { runner: "ci:build", with: { job: web } }
    budget: { minutes: 30 }
```

- **`start` 的 `ctx`** 比信号多三项：`attempt` 第几次、`idempotencyKey`、`settings` 插件设置。
- **同一个 `idempotencyKey` 必须返回同一个任务**。omem 重启后会用原来的键再调一次 `start`。
- **返回** `{ ref, status, summary?, evidence? }`。`status` 是 `running`、`done` 或 `failed`；`ref` 最多 1024 字符；`summary` 最多 4000 字符。
- **时限**：每个回调 5 秒，长任务返回 `running`，omem 每 30 秒用 `check` 看一次。总时长由流程的 `budget.minutes` 限制。
- **要使用者点头**：带运行器的流程，每个新版本保存时都会列出运行器和用途，使用者点“启用”后才能跑。

## 完成前检查 stageGate

**什么时候用**：阶段要标记完成时，再核对一遍结果，例如“说明里有没有测试结论”。

**清单**：`permissions: { flow: { gate: true } }`

```js
api.stageGate({
  id: "tested",
  name: "有测试结论",
  describe: "结果里必须写明测试结论",
  applies: { stages: ["code", "fix"] },        // 可选：只适合哪些流程、阶段
  async review(ctx, signal) {
    return ctx.result.summary.includes("测试")
      ? { ok: true }
      : { ok: false, reason: "结果里没有写测试结论", evidence: [{ text: "补上测试方式和结果再提交" }] };
  },
});
```

`ctx` 里有 `item`、`stage`、`result: { summary, evidence }` 和 `by`（谁提交的结果）。

- **默认不生效**：使用者在流程定义里逐个打开，选定用于哪些阶段，以及检查出错时是否停住。
- **没通过**：阶段停在“卡住”，展示 `reason`（最多 2000 字符）和证据。补好后重新提交，或由主人点“仍然通过”。
- **时限**：每个检查 2 秒，一次完成的所有检查合计 8 秒。超时或报错时，标了“必须”的停住，其余记日志后放行。
- **别做慢事**：需要长时间检查的，写成单独一个阶段用[阶段执行](#阶段执行-stagerunner)。

<Shot src="flow-plugin-checks" caption="使用者在流程定义里打开插件的完成前检查，选阶段和出错时是否停住" />

## 需求定级 requestTiers

**什么时候用**：团队在受理需求时要按你们平台上的字段分档，不同档位走不同流程。

**清单**：不用声明权限。

```js
api.requestTiers({
  id: "level",
  label: "需求级别",
  tiers: [
    { id: "small", label: "小改动", hint: "半天内能做完，不影响别的模块", flow: "quick-fix", split: "none", create: ["ticket"], confirm: "requester", follow: "light" },
    { id: "large", label: "完整需求", hint: "跨模块，或需要设计和测试配合", flow: "feature", split: "stages", create: ["ticket"], confirm: "both", follow: "full" },
  ],
  async classify(ctx, request) {
    const level = request.ticket?.fields.find((f) => f.label === "级别")?.value;
    return level === "S" ? "small" : level === "L" ? "large" : null;
  },
});
```

| 档位字段 | 说明 |
| --- | --- |
| `id`、`label` | 标识和名字（名字最多 40 字符） |
| `hint` | 这一档长什么样，最多 500 字符。`classify` 说不准时，决策模型按它判断 |
| `flow` | 走哪条流程 |
| `split` | `none` 不拆、`stages` 按阶段拆、`line` 开一条工作线 |
| `create` | 替人建哪几种单子，最多 10 种。自己的类型不写前缀 |
| `confirm` | 谁来确认：`requester` 提需求的人、`owner` 负责人、`both` 都要 |
| `follow` | 跟进力度：`light`、`normal`、`full` |

一套 2–6 档。`classify` 可选，收到 `{ title, detail, source, repos, ticket }`，返回档位 id。返回 `null`、不认识的 id 或报错时，按团队自己的条件和决策模型来。使用者在团队跟踪的设置里选用哪一套。

---

## 事项来源 itemProvider

**什么时候用**：某个平台上的待办要整批同步成 omem 的事项。

**清单**：`permissions: { itemProvider: true }`，并在 `connectors` 里列出平台。

```js
api.itemProvider({
  id: "tasks",
  label: "示例待办",
  statuses: { todo: "active", doing: "active", done: "done", dropped: "cancelled" },
  targetHint: "项目编号，例如 P-12",
  async pull(ctx, { target, cursor }) {
    const board = await ctx.connection("board-cloud");
    if (!board) throw new Error("请先在账号页连接示例看板");
    const response = await board.fetch(`/projects/${target}/tasks?after=${encodeURIComponent(cursor ?? "")}`, { signal: ctx.signal });
    const page = await response.json();
    return {
      items: page.tasks.map((t) => ({
        key: t.id, url: t.url, title: t.title, status: t.state,
        updatedAt: t.updatedAt, revision: t.version,
        assignee: { id: t.owner.id, name: t.owner.name, email: t.owner.email },
      })),
      cursor: page.next ?? cursor,
      done: !page.next,
    };
  },
  async setStatus(ctx, { key, status, expectedRevision }) {
    const board = await ctx.connection("board-cloud");
    const response = await board.fetch(`/tasks/${key}/state`, {
      method: "PUT", signal: ctx.signal,
      headers: { "content-type": "application/json", "idempotency-key": ctx.idempotencyKey, "if-match": expectedRevision ?? "*" },
      body: JSON.stringify({ state: status }),
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return { status, revision: response.headers.get("etag") ?? undefined };
  },
});
```

- **订阅**：使用者在 设置 → 助手 → 推进工作 → 事项同步 里填 `target`，选同步到哪个空间。`targetHint` 显示在输入框旁。
- **分页**：`done: false` 时必须返回一个和上次不同的 `cursor`。一次同步最多读 10 页，剩下的下次接着读；`done: true` 时返回的游标用于下次增量。
- **条目字段**：`key`、`url`、`title`、`status`、`updatedAt` 必填；`kind` 是 `todo` 或 `watch`；`parentKey` 建上下级；`summary` 是说明；`assignee` 带上邮箱才能对应到成员。
- **`object`**：条目同时也是你的某种对象时写上类型，`key` 就是对象的键，同步来的事项会跟着对象更新。
- **`tiers: false`**：条目不是需求（例如发布单）时写上，团队不给它们定级。
- **回写**：不写 `setStatus` 就是只读同步。回写可能等使用者确认，抛出的错误带 `status: 409` 或 `412` 时按版本冲突处理，请人核对。
- **时限**：一次同步或回写 30 秒。

## 评审同步 reviewProvider

**什么时候用**：[代码评审](../features/review)发现的问题要发到平台的合并请求上，并把回复读回来。

**清单**：`permissions: { reviewProvider: true }`。插件要先有合并请求这种对象，每种对象只能有一个评审同步。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `publish(ctx, req)` | `{ objectKey, findingId, anchor, body }` | `{ id, url, revision? }` |
| `readThread(ctx, ref)` | `publish` 的返回 | `{ state, reply? }`，`state` 是 `open`、`replied`、`resolved`、`outdated` |
| `resolve?(ctx, ref, note?)` | 同上 | 结束讨论后的实际状态 |

```js
api.reviewProvider({
  id: "comments",
  label: "示例代码平台",
  objectKind: "merge-request",
  async publish(ctx, { objectKey, findingId, anchor, body }) {
    const code = await ctx.connection("code-cloud");
    const response = await code.fetch(`/merge-requests/${objectKey}/comments`, {
      method: "POST", signal: ctx.signal,
      headers: { "content-type": "application/json", "idempotency-key": ctx.idempotencyKey },
      body: JSON.stringify({ path: anchor.path, line: anchor.line, side: anchor.side, commit: anchor.head, body }),
    });
    if (response.status === 422) throw Object.assign(new Error("代码位置已经变了"), { code: "REVIEW_ANCHOR_OUTDATED" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const comment = await response.json();
    return { id: comment.id, url: comment.url };
  },
  async readThread(ctx, ref) {
    const code = await ctx.connection("code-cloud");
    const thread = await (await code.fetch(`/comments/${ref.id}`, { signal: ctx.signal })).json();
    const last = thread.replies.at(-1);
    return {
      state: thread.resolved ? "resolved" : last ? "replied" : "open",
      ...(last && { reply: { author: last.author, at: last.createdAt, summary: last.text.slice(0, 1000) } }),
    };
  },
});
```

- **`anchor`**：`path`、`line`（末行）、`startLine?`、`side`（`LEFT` 旧代码、`RIGHT` 新代码）、`head`（受评的提交）。
- **位置失效**时抛出带 `code: "REVIEW_ANCHOR_OUTDATED"` 的错误，omem 把这条标成要重新定位。其他失败可以逐条重试。
- **发布前使用者确认**，请求用他自己的连接。必须按 `idempotencyKey` 认出已发过的评论。
- **时限** 15 秒。

## 指标来源 metricProvider

**什么时候用**：业务系统里的数字要按天、按周进[工作线](../features/work-lines)的指标。仅进程内。

**清单**：`permissions: { metricProvider: true }`

```js
api.metricProvider({
  id: "orders",
  label: "示例商城订单",
  querySchema: api.z.object({ region: api.z.string() }),
  async collect(ctx, { metrics, from, to }) {
    const shop = await ctx.connection("shop-cloud");
    const points = [];
    for (const { id, query } of metrics) {
      const response = await shop.fetch(`/orders/count?region=${query.region}&from=${from}&to=${to}`, { signal: ctx.signal });
      const { count } = await response.json();
      points.push({ metricId: id, at: to, value: count, source: "示例商城订单报表" });
    }
    return points;
  },
});
```

- 同一个人、同一个空间、同一个来源的指标合成一批，`metrics` 里是 `{ id, query }`，`query` 已按 `querySchema` 校验。
- `from`、`to` 是 ISO 时间，`from` 取这批里最早的上次采集时间。
- 返回最多 10,000 个点。`at` 是日期或带时区的时间，`value` 是有限数字，`dims` 可带分组，`source` 说明来源。只能返回本批里的 `metricId`，没有新数据就不返回。
- 时限 15 秒。失败时这批指标记下原因并通知负责人，下次照常采集。

## CI 结果 ciProvider

**什么时候用**：omem 推送工作分支后，要等你们的 CI 平台出结果，失败了接着修。仅进程内。

**清单**：`permissions: { ciProvider: true }`

| 方法 | 说明 |
| --- | --- |
| `match(remoteUrl)` | 这个 git 远端归你管时返回仓库键，否则 `null` |
| `status(ctx, { repo, sha, branch? })` | 返回 `{ state, checks, url?, failure? }` |

```js
api.ciProvider({
  id: "pipelines",
  label: "示例流水线",
  match: (remote) => /code\.example\.com[:/](.+?)(?:\.git)?$/.exec(remote)?.[1] ?? null,
  async status(ctx, { repo, sha }) {
    const ci = await ctx.connection("ci-cloud");
    if (!ci) throw Object.assign(new Error("没有连接流水线"), { code: "CI_NOT_CONNECTED" });
    const run = await (await ci.fetch(`/repos/${repo}/runs/${sha}`, { signal: ctx.signal })).json();
    if (!run.jobs?.length) return { state: "none", checks: [] };
    const failed = run.jobs.filter((job) => job.state === "failure");
    return {
      state: run.state,
      url: run.url,
      checks: run.jobs.map((job) => ({ name: job.name, state: job.state, url: job.url })),
      ...(failed.length && { failure: { summary: failed.map((job) => job.log).join("\n"), signature: failed.map((job) => job.name).join(","), cause: "code" } }),
    };
  },
});
```

- `state`：`none`（还没有任何检查）、`pending`、`success`、`failure`；单项还可以是 `skipped`。
- `failure.summary` 只放出错附近的日志，超过约 12,000 字符会截断；`signature` 是稳定的失败位置（任务名加步骤名，不含时间和编号），用来认出同一处又失败了；`cause` 为 `infra` 表示不像代码问题，例如没有机器、拉依赖超时。
- 时限 30 秒，失败后退避重试。怎么开启见[编码设置](../settings/coding)。

## 设备来源 deviceProvider

**什么时候用**：把公司的手机池接到[远程设备](../features/devices)页，占用后直接看和操作。

**清单**：`permissions: { deviceProvider: true }`

| 方法 | 说明 |
| --- | --- |
| `list(ctx)` | 能占用或已占用的设备：`{ key, label, detail?, held?, expiresAt? }` |
| `acquire(ctx, { key?, minutes? })` | 占用一台，返回 `{ key, label, adb, expiresAt?, held? }`。`adb` 填 `host:port` 或已连接设备的序列号 |
| `release(ctx, { key })` | 归还。关闭会话、设备掉线、启动失败都会调用 |
| `renew?(ctx, { key, minutes })` | 续期，返回 `{ expiresAt? }` |

```js
api.deviceProvider({
  id: "pool",
  label: "示例设备池",
  access: "members",
  async list(ctx) {
    const response = await api.fetch(`https://pool.example.com/devices?user=${encodeURIComponent(ctx.userId)}`, { signal: ctx.signal });
    return (await response.json()).map((d) => ({ key: d.id, label: d.model, detail: d.os, held: d.heldByMe, expiresAt: d.until }));
  },
  async acquire(ctx, { key, minutes = 15 }) {
    const response = await api.fetch("https://pool.example.com/leases", {
      method: "POST", signal: ctx.signal,
      headers: { "content-type": "application/json", "idempotency-key": ctx.idempotencyKey },
      body: JSON.stringify({ device: key, user: ctx.userId, minutes }),
    });
    if (!response.ok) throw new Error("这台设备刚被占用");
    const lease = await response.json();
    return { key: lease.device, label: lease.model, adb: lease.address, expiresAt: lease.until };
  },
  async release(ctx, { key }) {
    await api.fetch(`https://pool.example.com/leases/${key}`, { method: "DELETE", signal: ctx.signal });
  },
});
```

- **谁能用**：`access` 默认 `owner`。写 `members` 时，有远程设备权限、能访问插件空间的成员也能选机。每次都按 `ctx.userId` 核对设备池里的权限。
- **要个人登录**（仅进程内）：写 `memberCredential: "<凭据 id>"`，成员调用时 `ctx.login` 是他自己的登录。登录过期时抛出带 `code: "DEVICE_LOGIN_REQUIRED"` 的错误，页面会给他“连接账号”。
- **调用前已经占着的设备**返回 `held: true`，关会话时不会替他归还。
- **续期**：有人在看而且知道到期时间时，到期前 1 分钟续 15 分钟。设备池自己也要到期回收，防止 omem 异常退出后一直占着。
- **时限** 30 秒。

---

## 连接器 connector

**什么时候用**：内置“连接平台”插件里没有你要的平台，需要自己定义授权方式。仅进程内。

**清单**：`permissions: { connectors: [desk-cloud] }`，id 以 `<插件 id>-` 开头。本插件的工具要用它时，再在顶层 `connectors` 里列一遍。

用 OAuth 授权的平台：

```js
const site = () => "https://desk.example.com";
const form = (values) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) });
const tokens = async (response) => {
  const t = await response.json();
  if (t.error === "invalid_grant") throw Object.assign(new Error("授权已失效"), { grantRejected: true });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresIn: t.expires_in, scope: t.scope };
};

api.connector({
  id: "desk-cloud",
  label: "示例工单",
  channel: "desk-cloud",
  identity: false,
  group: "项目与工单",
  docs: "https://desk.example.com/docs/api",
  appFields: [
    { key: "clientId", label: "Client ID" },
    { key: "clientSecret", label: "Client Secret", secret: true },
  ],
  features: [{ id: "read", label: "读工单", description: "读你能看到的工单（只读）", scopes: ["tickets:read"] }],
  apiBase: site(),
  unavailable: () => (api.appConfig("desk-cloud").clientId ? null : "还没有填 Client ID"),
  authorizeUrl(app, { state, challenge, redirectUri, scopes }) {
    const query = new URLSearchParams({
      client_id: api.appConfig("desk-cloud").clientId, redirect_uri: redirectUri, response_type: "code",
      state, scope: scopes.join(" "), code_challenge: challenge, code_challenge_method: "S256",
    });
    return `${site()}/oauth/authorize?${query}`;
  },
  async exchange(app, { code, verifier, redirectUri }) {
    const { clientId, clientSecret } = api.appConfig("desk-cloud");
    return tokens(await api.fetch(`${site()}/oauth/token`, form({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret })));
  },
  async refresh(app, refreshToken) {
    const { clientId, clientSecret } = api.appConfig("desk-cloud");
    return tokens(await api.fetch(`${site()}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret })));
  },
  async whoami(app, { accessToken }) {
    const me = await (await api.fetch(`${site()}/api/me`, { headers: { authorization: `Bearer ${accessToken}` } })).json();
    return { externalId: String(me.id), name: me.name };
  },
});
```

用 API Key 的平台，把 `authorizeUrl`、`exchange` 换成 `credentials`：

```js
credentials: {
  fields: [{ key: "apiKey", label: "API Key", secret: true }],
  async verify(app, { apiKey }) {
    const response = await api.fetch("https://desk.example.com/api/me", { headers: { "x-api-key": apiKey } });
    if (!response.ok) throw new Error("这个 API Key 不能用");
    const me = await response.json();
    return { accountId: String(me.id), accountName: me.name };
  },
},
sign(app, { headers }, secret) {
  headers.set("x-api-key", JSON.parse(secret).apiKey);
},
```

| 字段 | 说明 |
| --- | --- |
| `identity` | `false` 表示只用来取数据，不能登录 omem。平台能可靠确认身份时才省略它 |
| `channel` | 能登录时身份记在哪个渠道下，一般和 `id` 相同 |
| `group`、`docs` | 在平台列表里的分类、接口文档链接 |
| `appFields` | 主人在 设置 → 知识 → 采集 → 其他平台 填一次的应用信息，`optional`、`hint` 可选 |
| `unavailable(app)` | 现在不能用的原因，能用时返回 `null` |
| `apiBase` | 令牌只会发到这个地址下。可以是函数 |
| `sign` | 令牌怎么放进请求。不写就是 `Authorization: Bearer <令牌>` |
| `features` | 能分别打开的能力，各自列出要的权限 |
| `refresh` | 续期。平台明确说授权作废时，抛出带 `grantRejected: true` 的错误，这个人才会被要求重新授权；临时故障照常抛错 |

## 平台包 platform

平台连上以后，平台包可以把内容读成材料，或盯着某处自动同步。已有的连接器和自己写的连接器都能用。每个平台只能登记一个包。

只写平台包时可以隔离运行。同一个插件还要登记连接器时，需在 omem 进程里运行。

**清单**：`permissions: { platforms: [desk-cloud] }`

```js
api.platform({
  provider: "desk-cloud",
  syncMinutes: 30,
  guide: "ticket 写工单编号；project 写项目编号，盯着它会同步改过的工单",
  readers: [
    {
      kind: "ticket", label: "工单", id: "工单编号，例如 1024",
      async read(c, id) {
        const t = await (await c.fetch(`/api/tickets/${id}`)).json();
        return { id: String(t.id), title: t.title, text: api.text.html(t.html), url: t.url, updatedAt: t.updatedAt };
      },
    },
    {
      kind: "project", label: "项目里的工单", id: "项目编号，例如 P-12",
      async changes(c, id, cursor) {
        const list = await (await c.fetch(`/api/projects/${id}/tickets?since=${encodeURIComponent(cursor ?? "")}&sort=updated`)).json();
        return {
          items: list.map((t) => ({ kind: "ticket", id: String(t.id), cursor: t.updatedAt })),
          cursor: list.at(-1)?.updatedAt ?? cursor,
        };
      },
    },
  ],
});
```

- **`read`** 读一份内容，返回 `{ title, text, url?, updatedAt?, kind?, id? }`，没有内容时返回 `null`。`id` 填平台自己的编号，同一份内容换个链接也只存一份。
- **`changes`** 列出上次 `cursor` 之后变化的内容，旧的在前。`gone` 列出已经移走的内容，宿主会删除对应的材料。读取失败时保留上次成功的进度。
- 要**分批同步**，请给每条结果带上 `cursor`。宿主一轮最多处理 50 条。多条结果共用同一个更新时间时，用稳定的 `kind` 和 `id` 标识每一条，宿主会跳过上轮已读的。只给整批提供游标时，宿主会一次读完整批。
- **`features`** 会替换连接器原来的能力；**`shareable: true`** 允许使用者把连接共享给成员；**`guide`** 是写给 Agent 看的：编号去哪找、各种读取器给什么。

使用者对助手说“盯着这个项目”，就会用 `changes` 定时同步。

## 统一凭据 credential

**什么时候用**：公司有一套统一登录，同时管着内部命令行工具、AI 后端或私有依赖源。每个人登录一次，omem 负责保管、续期和供给。仅进程内。

**清单**：`permissions: { credential: true }`

```js
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const loginFile = (ctx) => join(ctx.home, ".acme", "auth.json");

export default function register(api) {
  api.credential({
    id: "corp",
    name: "示例公司账号",
    describe: "登录后可以用 acme 命令行查工单和部署",
    required: true,
    async login(ctx, show) {
      const device = await (await fetch("https://sso.example.com/device", { method: "POST", signal: ctx.signal })).json();
      show({ url: device.url, code: device.code });
      const token = await waitForToken(device, ctx.signal);
      await ctx.secret.set(token.refresh);
      return { user: token.user, expiresAt: token.expiresAt };
    },
    async refresh(ctx) {
      const next = await renew(await ctx.secret.get(), ctx.signal);
      if (next.rejected) return null;
      await ctx.secret.set(next.refresh);
      return { expiresAt: next.expiresAt };
    },
    async provide(ctx) {
      await mkdir(dirname(loginFile(ctx)), { recursive: true });
      await writeFile(loginFile(ctx), JSON.stringify(await exchange(await ctx.secret.get(), ctx.signal)), { mode: 0o600 });
    },
    async logout(ctx) { await rm(loginFile(ctx), { force: true }); },
    provides: {
      commands: [{
        name: "acme",
        install: ["~/.local/share/acme"],
        stateFiles: [".acme/auth.json"],
        ...(api.supportsCommandLead && { lead: ["--site=", "--json"] }),
        readOnly: [{ subcommand: ["ticket", "show"] }, { subcommand: ["whoami"] }],
        outcome(call) {
          if (call.code === 0) return { reason: "ok" };
          if (call.output.includes("AUTH_REQUIRED")) return { reason: "unauthenticated" };
          return null;
        },
      }],
    },
  });
}
```

`waitForToken`、`renew`、`exchange` 由插件按自己的登录系统实现。

### 登录与续期

| 回调 | 什么时候调用 | 返回 |
| --- | --- | --- |
| `login(ctx, show)` | 成员在 账号 → 凭据 点登录 | `{ user, expiresAt? }`，`expiresAt` 是毫秒时间戳 |
| `ownerLogin?(ctx, show)` | 主人在本机登录。不写时主人自己在机器上登录，omem 只检查 | 同上 |
| `refresh?(ctx)` | 到期前 30 分钟起 | `{ expiresAt? }`。确实要重新登录才返回 `null`，临时故障请抛错，omem 会重试 |
| `provide?(ctx)` | 登录或续期之后 | 把凭据写到工具会读的位置 |
| `check?(ctx)` | 检查现在能不能用，只读 | `{ state: "ok" \| "expired" \| "missing", user?, expiresAt? }` |
| `logout?(ctx)` | 退出登录 | 之后 omem 删掉保管的密钥和状态目录 |

`ctx` 里有 `userId`、`home`（这个人的账号目录，主人是本机主目录）、`env`、`secret.get() / set()`（omem 替你加密保管一份）、`settings`（主人的设置）、`userSettings`（这个人自己的设置）和 `signal`。登录 11 分钟超时。

`show(step)` 把下一步要做的事显示在这个人的页面上，并在飞书私聊提醒他：

- **`{ url, code, expiresInSec }`**：打开授权链接，填验证码。`expiresInSec` 是官方链接能用多少秒，不写按 11 分钟说；过期以后他能在飞书卡片上重新获取。
- **`{ text }`**：要复制的内容，例如公钥，最多 4000 字符。不要放密钥。
- **`{ input }`**：请他填写或选择，`show` 返回他填的值。`input` 可写 `label`、`hint`、`placeholder`、`secret`、`choices`（1–8 项）。只能在他自己的网页上填，不会进聊天、日志和数据库。

### 给成员的专用浏览器提供登录

受信任的进程内插件先检查 `api.supportsBrowserLogin`，再在 `provides.browser` 中声明固定的 HTTPS 登录源 `origin` 和下面的回调。浏览器权限由成员单独决定，凭据的出借范围对专用资料无效。

| 回调 | 约定 |
| --- | --- |
| `session(ctx)` | 在成员同意后核实当前登录。返回稳定的账号标识 `subject`、登录所需的最少一组 `cookies` 和可选的 `expiresAt`（毫秒时间戳）。登录缺失或已失效返回 `null`，核验出错则抛错 |
| `prepareLogin?(ctx)` | 没有可用登录时，可为私聊卡片预先生成官方 HTTPS 链接。返回 `{ url, expiresInSec, complete }`，已有登录返回 `null`。此时只生成链接，不完成登录 |
| `complete(ctx)` | 成员明确同意后，宿主用新的上下文调用。等官方登录完成，返回和 `login` 一样的结果。把完成登录所需的秘密留在闭包里 |

每个 Cookie 只可包含 `name`、`value` 和可选的 `path`、`sameSite`、`expiresAt`。宿主强制使用 Secure 和 HttpOnly，限定到登录主机。登录材料不能出现在日志、错误或工具返回里。

### 供给命令行：provides.commands

Agent 运行登记过的命令时，omem 认出它属于哪份凭据，用对应的人的登录在沙箱里执行。

| 字段 | 说明 |
| --- | --- |
| `name`、`subcommand` | 命令名。两份凭据共用一个程序时，用子命令前缀区分，长的优先 |
| `lead` | 宿主支持 `api.supportsCommandLead` 时声明全局选项。例子里的 `--site=` 带值，`--json` 是开关。带点的选项名（如 `--output.format=`）还需 `api.supportsDottedCommandLead` |
| `install` | 安装目录，只读挂进成员沙箱 |
| `state`、`stateFiles` | 它会写的目录和文件，相对主目录。登录文件写在 `stateFiles` |
| `loginEnv` | 登录用的环境变量名 |
| `memberCommandEnv`、`ownerCommandEnv` | 执行这一条命令时才提供上面这些变量的值，Agent 看不到 |
| `requiresTool(argv)` | 只读查询需要辅助程序时，返回同一插件的凭据编号和可选的登录文件名，见下文 |
| `memberInstallView` | 每条命令把共享安装内容挂到成员的状态目录 |
| `hosts` | 只用于 `git`：这份登录管哪些代码托管主机。写了它，没登录的成员从这些主机拉代码时才能用主人的登录 |
| `queries` | 列出有查询的子命令组，给使用者选访客能跑哪些 |

插件自己要运行命令行时，用 `api.resolveCommand(name)` 找它：返回 `{ path, real, roots }`，分别是运行用的路径、真实文件和它依赖的安装目录。PATH 上是版本管理器的转发程序时，omem 会问管理器真实位置，插件不用认各家的目录。找不到时抛错。

### 判断一条命令：只读、要不要审批、为什么失败

调用 `describe`、`readOnlyCall` 和 `judge` 前，omem 最多等 20 秒读取设置。每个回调从拿到设置后开始计时。设置读取失败、判定超时或结果无效时，`judge` 交给人审批。

| 字段 | 时限 | 说明 |
| --- | --- | --- |
| `readOnly` | — | 固定的只读命令，按 `subcommand`、`args` 或 `options` 匹配 |
| `readOnlyCall(call, ctx)` | 3 秒 | 旧版只读检查。未命中 `readOnly` 且没有有效描述时可用。拿不准返回 `false` |
| `describe(call, ctx)` | 3 秒 | 说明这条命令是什么操作：`{ op, effect, dynamic?, resource?, requires?, group?, lendable?, label?, why? }`，`effect` 是 `read`、`write` 或 `unknown` |
| `strictDescribe` | — | `describe` 出错时拦下，而不是当普通命令 |
| `judge(call, ctx)` | 3 秒 | 决定 `allow`、`approve`、`deny` 或 `log`，可带标题、理由和由谁审批 |
| `inputs(argv)` | — | 命令行里点名的输入文件，最多 4 个、合计 1 MiB。omem 读出内容放进 `call.inputs`，审批和内容绑定 |
| `resource` | — | 从参数取出资源名，例如 `{ match: { subcommand: ["show"] }, key: "project:{option.project}" }` |
| `outcome(call, ctx)` | 3 秒 | 命令结束后说明结果：`ok`、`unauthenticated`、`expired`、`denied`、`failed`。`ok` 也可以表示非零退出但查询成功，终端仍收到真实退出码。`denied` 可带 `applyUrl` 和 `resource` |
| `outcomes` | — | 只看几个 JSON 字段时的简写，`outcome` 没意见时才用 |
| `replay` | — | [评测](../features/learning)重放录像时忽略哪些选项、哪些查询可以重查 |

`call` 里有 `command`、`argv`、`cwd`、`member`、`runId`、`inputs`；`outcome` 还有 `code`、`output`（输出末尾）、`holder`（用谁的登录跑的）和 `reported`（Agent 自己报告的原因）。

同一条只读声明可以覆盖 `--site cn --json ticket show` 和 `--site=cn ticket show`。不确定选项是否带值时，只有所有拆法都匹配才算命中子命令。也可用完整的 `args` 或由 `describe` 判断。需要精确匹配的选项或资源名出现两个不同的值时，不能只看最后一个。

普通命令先看本人对操作的认定。没有认定时，`describe` 明确判写就不能靠只读前缀自动借用。比如 `show` 通常只读，`show --apply` 会写入，就对后者返回 `write`。未定性的调用仍能沿用静态只读声明。动态命令每次单独判断。若本次只读调用不能借用其他账号，请明确返回 `lendable: false`。本人已向成员共享登录并开启直接出借和兜底时，带 `resource` 的动态只读调用即使预检结果未知也可能用这份登录执行。

业务群里另一位成员批准了卡片上的命令，omem 用他的登录执行前，最后一次 `describe` 会收到 `call.approvedBy`（批准人的用户 ID）。`member` 仍是发起人。自动借用登录时没有这个字段。插件可以据此逐条核对参数，仍不允许的调用返回 `lendable: false`。

`outcome` 和 `outcomes` 都没给结论时，omem 再检查命令的通用报错。退出码为 0 时，单条响应中的失败状态和错误字段可说明本次调用失败。同样的内容夹在多条任务记录里，不能单独据此判断无权。标准输出和错误输出各有完整响应，一路明确成功、另一路明确失败时，通用判断保留原始输出，不改权限记录，也不换登录。

### 声明借用权限点

只需要按命令参数里的关键词审批时，直接在[插件设置](../features/plugins#访客查某张表时先审批)里配。要把同一条命令的不同查询分别授权，在 `plugin.yaml` 顶层声明权限点。ID 在本插件内唯一。

```yaml
loanCapabilities:
  - { id: report.read, label: 查看报表 }
  - { id: report.detail, label: 查看明细 }
```

凭据命令用 `describe` 的 `op` 对应权限点。一个查询需要多个权限点或资源时，先检查 `api.supportsLoanCapabilities`，再返回 `requires`。下面是一次查询两份报表的描述。

```ts
return {
  op: "report.batch", effect: "read", dynamic: true,
  resource: "report-batch:sample",
  requires: [{ capability: "report.read", resources: ["prod.report.orders", "prod.report.refunds"] }],
}
```

- `resource` 仍给凭据预检用。`requires` 里的资源由宿主逐项核对，无需把表结构写进宿主。省略 `requires` 时沿用 `op` 和该命令原有的资源名。
- 声明权限点后，给要借用的查询都配好对应关系。未声明的权限点和不完整的描述不会借出。成员自己的登录不检查借用权限。
- 只读工具声明 `loan: "report.read"`，调用 `ctx.connection` 借用连接时，宿主按这个权限点和连接器 ID 检查。进程内和隔离运行都支持。

### 其他供给

- **`provides.backends`**：这份登录同时供给哪些 AI 后端，写全名。
- **`provides.commandTool`**。先检查 `api.supportsCommandTool`。给辅助程序单独登记一份凭据，声明 `{ name, version, install }`。安装回调和项目工具相同，版本由插件固定。查询命令的 `requiresTool(argv)` 返回 `{ id: "helper" }` 指向这份凭据，其他调用和帮助返回 `null`。问答和账号页共用一份安装。首次使用由主人批准，安装完成后自动继续当前查询或登录。
- **`provides.commandRuntimes`**。先检查 `api.supportsCommandRuntimes`。命令会调用其他程序时，在所属凭据里登记 `{ name, version, pathEnv, uses, install }` 列表。只读调用的 `requiresTool` 按需返回 `{ runtime: "sample" }`。如果显示帮助也需要子程序，把这类调用一起登记。顶层帮助等无需加载子程序的调用仍返回 `null`。
- **指定可执行文件**。安装器把入口放在 `bin/<name>`，配套文件放在同一安装目录，不能含登录文件或链接。宿主只读挂载整个版本目录。变量名用大写字母开头，以 `_CLI_PATH`、`_TOOL_PATH`、`_PACK_PATH` 或对应的 `_BINARY` 结尾，例如 `SAMPLE_CLI_PATH`。变量值只能是宿主给出的程序路径。需要按人授权时，在 `commandTool` 上声明 `pathEnv`，登录文件仍由宿主单独挂载。
- **`provides.commandModules`**。先检查 `api.supportsCommandModules`。在命令所属的凭据中登记模块列表，每项写 `{ name, version, uses, install }`。`uses` 可省略，列出的命令路径与本次操作一致时，安装申请会显示该路径。只读查询需要模块时，`requiresTool(argv)` 返回 `{ nodeModule: "sample-render" }`，其他模式和帮助返回 `null`。
- **安装模块**。回调 `install({ directory, version, signal })` 将包和依赖装入 `directory/node_modules`。固定依赖版本并核对来源，禁用安装脚本和链接。宿主检查 `node_modules/<name>/package.json` 的名称和版本，拒绝链接和特殊文件。批准后，只有选中该模块的隔离进程会通过 `NODE_PATH` 只读加载这批依赖。
- **说明个人授权的用途**。名称写授权工具，描述写它用于哪些操作。宿主支持 `api.supportsCommandToolUses` 时，用 `provides.commandTool.uses` 列出命令路径，例如 `["sample report get"]`。账号页在“供给”里展示这份清单。它不注册命令，也不授予调用权限。
- **辅助程序的个人授权**。返回值带 `loginFile: "sample-login"` 时，宿主先让发起人完成这份凭据的授权。插件从 `ctx.commandTool.executable` 启动程序，在 `ctx.commandTool.directory` 下写入名为 `session` 的个人登录文件，退出时清除。执行器单独挂载程序和只读的 `/tmp/sample-login`。不要把账号数据写进安装目录。
- **`provides.codingTools`**。宿主支持 `api.supportsCodingTools` 时，可为项目专用工具登记安装器。每项写 `name` 和 `install({ directory, version, signal })`。仅在主人允许后调用，输出目录中的 `bin` 只放所声明的可执行文件。工具要支持 `--version`。不写登录信息，不用链接，收到取消信号就退出。插件停用后不可再加载此工具。
- **`provides.downloads`**：私有依赖源。写 `origin`、`env`（`{url}` 换成本机地址）、`accepts(path)` 和 `authorization(ctx)`，成员在沙箱里用包管理器时由 omem 代为鉴权，令牌不进沙箱。索引里有绝对链接时加 `index`。
- **`precheck(ctx, req)`**：查某个人对某份资源有没有权限，返回 `{ allowed: true | false | null, verifiedRead?, missing?, applyUrl? }`。只在确认 `req.user` 能读取完整结果、`req.command` 的全部参数只读取指定资源时，同时返回 `allowed: true` 和 `verifiedRead: true`。单独的 `allowed: true` 只能作提示。查不出写 `allowed: null`。
- **`modelSource`**：每个人用自己的账号调模型。写 `id`、`name`、`runtimes`、`catalog(ctx)` 和 `forward(ctx, request)`，后端用 `memberModelSource` 指过来。登录失效时抛出带 `code: "MODEL_LOGIN_REQUIRED"` 的错误。

::: warning 改了代码要重新信任
带凭据的插件每次改代码都要使用者重新确认，用 `link` 开发时也一样。
:::

出借、兜底和审批由使用者在[安全设置](../settings/security)里定，插件不用处理。

示例：[`examples/plugins/acmeauth`](https://github.com/lejunyang/omem/tree/main/examples/plugins/acmeauth)，带一个假的命令行和 AI 后端，不需要任何外部账号。

## AI 后端登录 agentLogin

**什么时候用**：只想给某个 AI 后端多一种登录方式，不涉及别的命令行。仅进程内。

**清单**：`permissions: { agentLogin: [codex] }`

```js
api.agentLogin({
  backend: "codex",
  id: "company",
  label: "用示例公司账号登录",
  async login(ctx) {
    const device = await startDevice(ctx.signal);
    ctx.show({ url: device.url, code: device.code });
    const token = await waitForToken(device, ctx.signal);
    await ctx.secret.set(token.refresh);
    await writeBackendLogin(ctx.env, token);
    return { user: token.user, expiresAt: token.expiresAt };
  },
  async refresh(ctx) {
    const next = await renew(await ctx.secret.get(), ctx.signal);
    return next ? { expiresAt: next.expiresAt } : null;
  },
  async logout(ctx) { await revoke(await ctx.secret.get()); },
});
```

- `ctx.env` 里是这个后端的账号目录变量，凭据写到它指的位置。
- 60 秒内没有调用 `show` 会取消，整个登录 11 分钟超时。
- 到期前 10 分钟调用 `refresh`，返回 `null` 就请他重新登录。

## 令牌识别 authenticator

**什么时候用**：别的系统已经给人签发了令牌（例如公司的 JWT），希望它能直接访问 omem。仅进程内。

**清单**：`permissions: { authenticators: [corp-jwt] }`，id 以 `<插件 id>-` 开头。

```js
api.authenticator({
  id: "corp-jwt",
  label: "示例公司令牌",
  claims: (token) => token.startsWith("corp."),
  async verify(token) {
    const response = await api.fetch("https://sso.example.com/introspect", { method: "POST", body: token });
    if (!response.ok) return null;
    const who = await response.json();
    return { externalId: who.sub, name: who.name, email: who.email, emailVerified: true, expiresAt: who.exp * 1000 };
  },
});
```

`claims` 只看形状，不发请求。`verify` 必须真的核对签名和有效期，无效时返回 `null`，抛错也算无效。结果最多缓存 10 分钟。`emailVerified` 只在邮箱确实验证过时写 `true`，它会用来对应已有的账号。

---

## 材料解析 sourceParser

**什么时候用**：某种文件格式或网址 omem 读不了，或读出来不好用。

**清单**：`permissions: { sourceParser: true }`

```js
api.sourceParser({
  id: "ledger",
  label: "示例账本",
  match: { extensions: [".ledger"], mimeTypes: ["application/x-ledger"], urlPatterns: ["https://ledger.example.com/export/*"] },
  async parse(ctx, { name, bytes }) {
    const lines = new TextDecoder().decode(bytes).trim().split(/\r?\n/);
    return {
      title: name,
      text: lines.join("\n"),
      display: { kind: "table", columns: lines[0].split("\t"), rowLines: lines.slice(1).map((_, i) => [i + 2, i + 2]) },
    };
  },
});
```

- **`match`** 至少写一种。网址里 `*` 匹配任意内容。
- **参数** `{ name, url?, mimeType?, bytes }`，最大 200 MiB。
- **返回** `text`（1 到 800 万字符）必填；`title` 最多 512 字符；`meta` 最多 32 项，键 64、值 512 字符以内。
- **`display`** 决定材料页怎么显示。`table` 是表格：`columns` 最多 128 列，`rowLines` 指出每行对应正文的第几行到第几行；`records` 是条目：`items: [{ title, lines }]`。两种都最多 20,000 项，每一项都能单独引用。行号从 1 开始。
- **内置格式优先**：omem 本来就能读的格式，要在配置文件 `documents.parserOrder` 里把你的写到前面才会用，例如 `["ledger:ledger"]`。
- **时限** 15 秒。失败时保留材料的旧版本。

<Shot src="source-table" caption="解析成表格的材料：每一行都能单独引用" />

示例：[`examples/plugins/formats`](https://github.com/lejunyang/omem/tree/main/examples/plugins/formats)。

## 处理材料 materialFilter

**什么时候用**：内容存进 omem 之前、从个人空间移到团队空间之前，先过滤、打码或贴标签。

**清单**：三项都要写，代码里的声明不能超出它。

```yaml
permissions:
  material:
    kinds: [chat, doc, web, note]
    moments: [collect, share]
    can: [skip, redact, tags]
```

```js
api.materialFilter({
  id: "payroll",
  label: "薪酬信息",
  kinds: ["chat", "doc", "web", "note"],
  moments: ["collect", "share"],
  can: ["skip", "redact", "tags"],
  onError: "hold",
  check(ctx, batch) {
    return batch.items.map((item) => {
      if (item.text.includes("请勿留存")) return { id: item.id, keep: "skip", reason: "写着请勿留存" };
      const redact = [...item.text.matchAll(/月薪\s*(\d[\d.]*\s*万?)/g)].map((m) => {
        const start = m.index + m[0].length - m[1].length;
        return { start, end: start + m[1].length, label: "薪资" };
      });
      return redact.length ? { id: item.id, redact, tags: ["提到薪资"], reason: "提到薪资" } : { id: item.id };
    });
  },
});
```

`batch` 里有 `moment`、`kind`、`from`（`lark`、`web`、`upload` 等）、`team`（是不是进团队空间）、`title`、`url?` 和 `items`（`{ id, text, sender?, at? }`）。

| 返回字段 | 需要的 `can` | 说明 |
| --- | --- | --- |
| `keep: "skip"` | `skip` | 不收 |
| `keep: "store"` | `store` | 存下、能搜到，不整理进知识库 |
| `scope` | `scope` | `private`、`mine` 或 `team`，只能收窄给谁看 |
| `redact` | `redact` | 要遮住的位置，omem 写成“［已隐去：薪资］” |
| `text` | `text` | 整段换掉。不能和 `redact` 一起用 |
| `tags` | `tags` | 最多 10 个，每个 20 字以内 |
| `reason` | — | 给内容主人看的理由，最多 60 字。写原因，别复述内容 |

- **每一条都要有结果**，`redact` 的位置不能越界或重叠，否则整批按没响应处理。
- **时限** 每批 5 秒，一批最多 100 条、20 万字符。只做本地判断，不要逐条调远程服务。
- **没响应时**：`onError` 为 `hold` 时先停住不收，恢复后补上；`pass` 是先收下，恢复后补处理。不写时，只贴标签的默认 `pass`，其余默认 `hold`。使用者可以改。
- **默认不生效**：使用者在插件卡片的“处理材料”里打开，并选对哪些空间生效。

使用者看到的效果见[收进来之前先处理一遍](../features/lark-capture#保存之前先处理一遍)，示例：[`examples/plugins/guardkit`](https://github.com/lejunyang/omem/tree/main/examples/plugins/guardkit)。

## Wiki 页面类型 wikiPageKind

**什么时候用**：[Wiki](../features/wiki) 里有一类页面要按固定结构写，例如接口说明、故障复盘。

**清单**：`permissions: { wikiPageKind: true }`

```js
api.wikiPageKind({
  kind: "postmortem",
  label: "故障复盘",
  describe: "一次故障的经过、原因和改进",
  template: "## 影响\n\n## 经过\n\n## 原因\n\n## 改进\n",
  upkeep: { everyDays: 90, onSourcesChanged: true },
  async check(ctx, { body }) {
    return ["影响", "经过", "原因", "改进"]
      .filter((name) => !body.includes(`## ${name}`))
      .map((name) => ({ message: `缺少小节：${name}` }));
  },
});
```

- `kind` 在整个 omem 里唯一，不能用内置类型的名字（`page`、`index`、`guide`、`concept`、`howto`、`reference`、`topic`、`person`、`project`、`log`、`case`）。
- `describe` 最多 1024 字符，`template` 最多 16,000 字符。
- `check` 返回 `[{ line?, message }]`，最多 100 条，写页面的 Agent 会照着改。15 秒没返回或报错时只记日志，页面照常保存。
- `upkeep` 决定多久复核一次（`everyDays` 1–3650）、引用的材料变了要不要复核。

---

## 检索召回 retriever

**什么时候用**：你有一套外部搜索，希望它找到的内容也进入 omem 的[检索](../features/memory)结果。

**清单**：`permissions: { retriever: true }`

```js
api.retriever({
  id: "lookup",
  label: "示例搜索服务",
  async search(ctx, { query, spaces, kinds, limit }) {
    const response = await api.fetch("https://search.example.com/query", {
      method: "POST", signal: ctx.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, spaces, kinds, limit }),
    });
    return (await response.json()).hits.map((hit) => ({ type: "source", id: hit.sourceId, score: hit.score }));
  },
});
```

- **只返回 omem 里已有内容的 id**：`type` 是 `chunk`、`page`、`memory` 或 `source`；页面的 id 写成 `空间/slug`。不存在或这个人不能看的会被去掉。所以外部索引要按 omem 的 id 建。
- **使用者要打开它**：设置 → 知识 → 检索与记忆 → 插件参与召回，按空间选。每次默认等 400 毫秒、取 20 条。
- **失败或超时** 只少这一路结果，其余召回不受影响，次数和用时显示在同一处。

<Shot src="search-providers" caption="使用者按空间打开插件召回，能看到用时和错误" />

## 重排 reranker

**什么时候用**：想用自己的模型给检索候选排序。

**清单**：`permissions: { reranker: true }`

```js
api.reranker({
  id: "rank",
  label: "示例重排服务",
  async score(ctx, { query, candidates }) {
    const response = await api.fetch("https://rank.example.com/score", {
      method: "POST", signal: ctx.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, texts: candidates.map((c) => c.text) }),
    });
    return (await response.json()).scores;
  },
});
```

返回的分数个数和顺序要和 `candidates` 一致，越大越相关。`query` 最多 1000 字符，每个候选最多 4000 字符。使用者在 设置 → 知识 → 检索与记忆 里把重排选成它，配置里写作 `plugin:<插件 id>:<id>`。失败或来不及时改用本机重排。

## 向量计算 embedder

**什么时候用**：用公司内部或自建的向量模型。

**清单**：`permissions: { embedder: true }`。它会收到授权空间里的正文，信任确认框会说明。

```js
api.embedder({
  id: "small",
  name: "示例向量模型",
  model: "demo-embed-v1",
  dimensions: 1024,
  maxBatch: 32,
  async embed(texts, kind, signal) {
    const response = await api.fetch("https://embed.example.com/v1/embeddings", {
      method: "POST", signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: texts, type: kind }),
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return (await response.json()).data.map((item) => item.embedding);
  },
});
```

- `kind` 是 `query` 或 `passage`，有的模型要区别对待。
- 返回的向量条数和维度必须对得上。`dimensions` 1–65536，`maxBatch` 1–256，`maxChars` 可限制单条长度。
- 抛出的错误带 `status: 429` 或 `5xx` 时会重试，其他错误不重试。
- **改 `model` 或 `dimensions` 等于换模型**：要重建整个向量库，omem 会停下来等使用者确认。

---

## 通知出口 notifier

**什么时候用**：把 omem 的提醒、提问和审批发到另一个工具，还能在那边直接回答。

**清单**：`permissions: { notify: { deliver: true, ask: true } }`。不写 `ask` 就只收通知。

```js
api.notifier({
  id: "push",
  name: "示例推送",
  async resolve(user) {
    const found = user.identities.find((i) => i.provider === "push-app");
    return found ? { ok: true } : { ok: false, hint: "先在账号页绑定示例推送的账号" };
  },
  async deliver(n, signal) {
    const ref = await push({ title: n.title, body: n.body, link: n.link, to: n.user, key: n.dedupKey }, signal);
    return { ref };
  },
  async update(ref, n, signal) { await edit(ref, { title: n.title, body: n.body }, signal); },
  async ask(a, signal) {
    const ref = await push({ title: a.title, body: a.body, buttons: a.options.map((o) => o.label), key: a.dedupKey }, signal);
    return { ref };
  },
  async retract(ref, signal) { await edit(ref, { buttons: [], body: "已处理" }, signal); },
});
```

| 参数字段 | 内容 |
| --- | --- |
| `user` | `{ id, identities: [{ provider, subject }] }`，发给谁 |
| `title`、`body`、`link` | 标题、正文、打开的网页链接（可能是 `null`） |
| `about` | 关于哪件事项，`{ title, link }`，可能没有 |
| `urgency` | `urgent`、`normal`、`later`、`silent` |
| `dedupKey` | 同一条通知始终一样，重发时按它去重 |
| 提问另有 | `kind`、`options`、`fields`（表单）、`requiresApproval`、`allowText`、`expiresAt` |

- **返回 `ref`**：你那边的消息编号，最多 500 字符。之后更新、撤回和回答都靠它；不返回就不能更新。
- **时限** 15 秒。失败后隔 2、4、8… 秒重试，共 6 次。

### 把回答交回来

收到平台上的点击后，**先确认点击的人是谁**（验签或查平台接口），再调用：

```js
await api.answerAsk({
  notifier: "push",
  ref: event.messageId,
  user: { provider: "push-app", subject: event.verifiedUserId },
  choice: event.buttonIndex,            // 从 0 开始；也可以给 text 或 values（表单）
});
```

审批类提问必须写明 `approved: true` 或 `false`。omem 会核对：这条提问确实发给了这个身份、还没结束、这个出口允许回答这类提问。对不上就抛错。

使用者在 设置 → 助手 → 通知与打扰 → 通知出口 打开它，选从哪个紧急程度开始发、能收哪些提问，也能在那里试发一条。普通提问和建议可以直接开；审批等其他类型要主人授权。

示例：[`examples/plugins/localnotice`](https://github.com/lejunyang/omem/tree/main/examples/plugins/localnotice)，把通知写成本机文件。

## 聊天渠道 channel

**什么时候用**：在 omem 还不支持的聊天工具里和它对话。仅进程内。

**清单**：不用声明权限。设置里通常要有机器人令牌和主人的账号。

```yaml
settings:
  - { key: token, label: 机器人令牌, type: text, secret: true }
  - { key: ownerId, label: 主人在这个平台上的 id, type: text }
```

```js
export default function register(api) {
  let timer;
  const channel = api.channel({
    id: "chat",
    label: "示例聊天",
    maxLength: 4000,
    owner: (settings) => settings.ownerId,
    async send({ chatId, topicId }, text) {
      const response = await api.fetch("https://chat.example.com/api/send", {
        method: "POST",
        headers: { authorization: `Bearer ${api.settings().token}`, "content-type": "application/json" },
        body: JSON.stringify({ chat: chatId, thread: topicId, text }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
    close() { clearInterval(timer); },
  });
  timer = setInterval(async () => {
    const response = await api.fetch("https://chat.example.com/api/updates", { headers: { authorization: `Bearer ${api.settings().token}` } }).catch(() => null);
    if (!response?.ok) return;
    for (const m of await response.json()) {
      await channel.receive({ chatId: m.chat, isGroup: m.group, senderId: m.from, text: m.text, messageId: m.id, addressed: m.mentionsBot });
    }
  }, 3000);
}
```

- **`receive`** 把消息交给 omem，身份、会话、权限和记录都由它处理。`senderId` 必须是平台确认过的发送者。
- **群消息** 只有 `addressed: true`（@ 了机器人）才回答。
- **`maxLength`** 是单条消息上限，超长的回答由 omem 拆开发。
- **主人是谁**：`owner` 从设置里取。没填时，第一个发消息的人会收到提示，上面有他在这个平台上的 id，填进去即可。
- **`close`** 里关掉定时器和连接，否则重新加载后会收两遍消息。
- 渠道的公开名字是 `<插件 id>-<id>`，运行状态和最近一次错误在[渠道设置](../settings/channels)里看。
