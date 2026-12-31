# 服务端接口与 ctx

插件的服务端是一个文件（`server.ts`、`server.js` 或 `server.mjs`），默认导出 `register(api)`。omem 加载插件时调用它一次，插件在里面登记工具、对象、回调和各种扩展。之后每次有人用到，omem 再调用登记的函数，并传入带着“谁、在哪个空间、哪次运行”的 `ctx`。

```js
// server.mjs
export default function register(api) {
  api.tool({
    name: "habits_log",
    description: "记一次打卡。使用者说做完了某个习惯时调用",
    write: true,
    schema: api.z.object({
      habit: api.z.string().max(40).describe("习惯名，例如 跑步"),
      minutes: api.z.number().int().min(0).max(600).optional(),
    }),
    async handler(ctx, { habit, minutes }) {
      await ctx.store.put("log", null, { habit, minutes: minutes ?? null });
      return `已记下：${habit}`;
    },
  });
}
```

## 写代码前要知道的

- **TypeScript 直接运行**：不用构建，但只能用可擦除的语法（不能用 `enum`、`namespace`、参数属性），引入本地文件要写 `.ts` 后缀。发布到 npm 时请编译成 JS，Node 不对 `node_modules` 里的 `.ts` 做转换。
- **类型**：从 `@omem-ai/plugin-sdk/server` 用 `import type` 引入，运行时不需要这个包。
- **第三方依赖**：手工放进数据目录的插件要自己带 `node_modules`，或把依赖打进一个文件。用 `omem plugin install` 安装的，会按 `package.json` 装好生产依赖。
- **校验库不用装**：`api.z` 就是 omem 用的 zod。
- **`register` 可以是异步的**，隔离运行时要在 30 秒内完成。不要在里面做网络请求，外部服务慢会拖住加载。
- **定时器和连接要自己收拾**：渠道用 `close` 回调关闭自己开的监听；其他扩展点都会收到 `AbortSignal`，请求要传进去。

## 两种运行方式

使用者信任插件时选一种，默认隔离运行。

| | 隔离运行 | 在 omem 里运行 |
| --- | --- | --- |
| **进程** | 单独的 Node 进程 | 和 omem 同一个进程 |
| **能读的文件** | 插件目录、omem 程序目录、自己的数据目录 | 和 omem 一样 |
| **能写的文件** | 只有自己的数据目录 | 和 omem 一样 |
| **启动子进程** | 不能（用清单的 `services`） | 能 |
| **环境变量** | 没有 omem 的环境变量 | 能看到 |
| **网络** | 不限制 | 不限制 |
| **工具调用时限** | 5 分钟 | 不另设 |

下表标了“仅进程内”的，隔离运行时调用会报“隔离运行的插件不能用…”。能不用就不用，使用者更容易放心信任。

## register(api) 上的全部方法

### 基础

| 成员 | 签名 | 说明 |
| --- | --- | --- |
| `api.id` | `string` | 插件 id |
| `api.dataDir` | `string` | 插件自己的文件目录 `~/.omem/plugin-data/<id>`。进程内运行时目录可能还不存在，写之前先 `mkdir(…, { recursive: true })` |
| `api.z` | zod | 写 `schema` 用 |
| `api.fetch` | `typeof fetch` | 和全局 `fetch` 一样，换成它便于测试时替换 |
| `api.text.html` | `(html) => string` | 网页或邮件的 HTML 转成 Markdown |
| `api.settings` | `() => 设置` | 仅进程内。主人填的设置。要用时再读，改了设置就能立即生效 |
| `api.appConfig` | `(provider) => Record<string, string>` | 仅进程内。使用者给本插件某个连接器填的应用信息（`appFields`） |
| `api.service` | `(name) => { ensure() }` | 启动清单里的一个服务，见[常驻服务](#常驻服务) |
| `api.platforms` | `() => 平台包[]` | 进程内返回当前登记的平台包。隔离运行时只返回进程启动时已有的平台包信息，不含读取函数 |

### 工具、对象和界面

| 方法 | 做什么 | 仅进程内 | 写法 |
| --- | --- | --- | --- |
| `api.tool` | 给 Agent 一个工具 | | [工具](#工具-api-tool) |
| `api.object` | 带状态的外部对象：工单、合并请求、发布单 | | [带状态的对象](./extensions#带状态的对象-object) |
| `api.block` | 一种内容块：题目、表单、摘要卡 | 是 | [自定义内容块](./page#自定义内容块) |
| `api.slot` | 把内容块放到事项页和今日页 | 是 | [界面插槽](./page#界面插槽) |

### 接收和发出

| 方法 | 做什么 | 仅进程内 | 写法 |
| --- | --- | --- | --- |
| `api.hook` | 接外部系统的回调 | | [回调](./events#接收外部回调) |
| `api.subscribe` | 订阅事项和评审事件 | | [订阅](./events#订阅事项与评审事件) |
| `api.telemetry` | 收运行数据和错误 | | [运行数据上报](./events#运行数据上报) |
| `api.notifier` | 新的通知出口 | | [通知出口](./extensions#通知出口-notifier) |
| `api.answerAsk` | 把出口里的点选交回 omem | | [通知出口](./extensions#通知出口-notifier) |
| `api.channel` | 新的聊天渠道 | 是 | [聊天渠道](./extensions#聊天渠道-channel) |

### 平台和登录

| 方法 | 做什么 | 仅进程内 | 写法 |
| --- | --- | --- | --- |
| `api.connector` | 加一个能连接的平台 | 是 | [连接器](./extensions#连接器-connector) |
| `api.platform` | 把平台内容读成材料、定时同步 | | [平台包](./extensions#平台包-platform) |
| `api.credential` | 一次登录供给多个命令行和 AI 后端 | 是 | [统一凭据](./extensions#统一凭据-credential) |
| `api.agentLogin` | 给 AI 后端加一种登录方式 | 是 | [AI 后端登录](./extensions#ai-后端登录-agentlogin) |
| `api.authenticator` | 认出别处签发的登录令牌 | 是 | [令牌识别](./extensions#令牌识别-authenticator) |

### 流程、材料和检索

| 方法 | 做什么 | 仅进程内 | 写法 |
| --- | --- | --- | --- |
| `api.flowSignal` | 判断流程的某个阶段完成没有 | | [完成信号](./extensions#完成信号-flowsignal) |
| `api.stageRunner` | 替流程执行一个确定性的阶段 | | [阶段执行](./extensions#阶段执行-stagerunner) |
| `api.stageGate` | 阶段完成前检查一遍 | | [完成前检查](./extensions#完成前检查-stagegate) |
| `api.requestTiers` | 给需求定级的一套档位 | | [需求定级](./extensions#需求定级-requesttiers) |
| `api.sourceParser` | 解析新的文件格式或网址 | | [材料解析](./extensions#材料解析-sourceparser) |
| `api.materialFilter` | 材料存下来之前处理一遍 | | [处理材料](./extensions#处理材料-materialfilter) |
| `api.wikiPageKind` | 新的 Wiki 页面类型 | | [Wiki 页面类型](./extensions#wiki-页面类型-wikipagekind) |
| `api.retriever` | 多一路检索召回 | | [检索召回](./extensions#检索召回-retriever) |
| `api.reranker` | 换掉重排模型 | | [重排](./extensions#重排-reranker) |
| `api.embedder` | 换掉向量模型 | | [向量计算](./extensions#向量计算-embedder) |

### 外部系统同步

| 方法 | 做什么 | 仅进程内 | 写法 |
| --- | --- | --- | --- |
| `api.itemProvider` | 把外部待办同步成事项 | | [事项来源](./extensions#事项来源-itemprovider) |
| `api.reviewProvider` | 把评审问题发到平台上 | | [评审同步](./extensions#评审同步-reviewprovider) |
| `api.metricProvider` | 按计划取业务指标 | 是 | [指标来源](./extensions#指标来源-metricprovider) |
| `api.ciProvider` | 读推送后的 CI 结果 | 是 | [CI 结果](./extensions#ci-结果-ciprovider) |
| `api.deviceProvider` | 把设备池接到远程页 | | [设备来源](./extensions#设备来源-deviceprovider) |

### 能力标记

凭据插件要兼容旧版 omem 时，先检查对应的 `api.supports…`。支持时值为 `true`，缺少标记时不要传新字段，旧版会拒绝不认识的字段。

| 想声明的内容 | 在 `api` 上检查的标记 |
| --- | --- |
| 命令环境、模型来源和安装信息 | `supportsMemberCommandEnv`、`supportsOwnerCommandEnv`、`supportsMemberModelSources`、`supportsMemberInstallView`、`supportsCommandTool`、`supportsCommandToolUses`、`supportsCommandModules`、`supportsCommandRuntimes` |
| 命令描述、分组、参数和查询 | `supportsDynamicCommandDescription`、`supportsDynamicGroup`、`supportsCommandInputs`、`supportsCommandDescribe`、`supportsCommandQueries`、`supportsCommandLead`、`supportsDottedCommandLead` |
| 交办工具、下载、执行结果、浏览器登录和 Git 主机 | `supportsCodingTools`、`supportsDownloads`、`supportsOutcomeCredential`、`supportsBrowserLogin`、`supportsGitHosts` |

`api.acceptsCommandLoginEnv(key)` 检查某个环境变量能否用于命令登录。宿主提供 `api.resolveCommand` 时，`show` 可以写 `expiresInSec`。

## 工具 api.tool

```ts
api.tool({
  name, description, schema, handler,
  write?, writes?, page?, approval?, rung?, members?, whenConnected?, group?,
});
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | 文本 | 必须以 `<插件 id>_` 开头 |
| `description` | 文本 | Agent 靠它决定什么时候用。写清做什么、什么时候该用、返回什么 |
| `schema` | `api.z.object({...})` | 参数。每个参数用 `.describe()` 说明 |
| `handler` | `(ctx, args) => string` | 可以异步。返回的文字就是 Agent 看到的结果；抛出的错误信息也会给它看 |
| `write` | 布尔 | 会改动数据。清单要写 `permissions.write: true` |
| `writes` | 对象 | 写给人看的正文是哪个参数，见下 |
| `page` | 布尔 | 插件自己的页面也能调 |
| `approval` | 布尔 | Agent 每次调用都等使用者批准。会在机器上点击、输入、执行的工具一定要标 |
| `rung` | `"ask"` 或 `"report"` | 第一次出现时的审批档位：每次先问，或做完告诉。只种一次，之后以使用者改的为准 |
| `members` | 布尔 | 成员也能用。数据目录里的插件默认只给主人用 |
| `loan` | 文本 | 只读工具借用共享连接时检查的[权限点](./extensions#声明借用权限点)。自己已连接时不检查 |
| `whenConnected` | 布尔 | 这个人连了本插件的某个连接器以后才出现 |
| `group` | 文本 | 归到哪一组：`<插件 id>` 或 `<插件 id>-<用途>`。工具多时按用途分开，角色按组拿 |

**标了 `members` 的工具以调用者的身份运行**：设置、记录和连接都是他自己的，只能碰他自己的东西。

### 写给人看的正文

工具会发评论、消息或文档时登记 `writes`，omem 在写出去之前按这次运行选的模板检查一遍，没过就请 Agent 改一次再写。

```js
api.tool({
  name: "habits_share",
  description: "把一段复盘发到习惯小组的留言板",
  write: true,
  rung: "ask",
  writes: { kind: "message", label: "小组留言", field: "text", target: "board" },
  schema: api.z.object({ board: api.z.string(), text: api.z.string().max(4000) }),
  async handler(ctx, { board, text }) {
    const { url } = ctx.settings();
    const response = await api.fetch(`${url}/boards/${encodeURIComponent(board)}`, { method: "POST", body: text });
    if (!response.ok) throw new Error(`留言没有发出去：HTTP ${response.status}`);
    return "已发出";
  },
});
```

- `kind`：`message` 用消息模板查，`document` 用文档模板查。
- `label`：不超过 20 个字，显示在设置和记录里。
- `field`、`target`：`schema` 里的参数名。`target` 说明写到哪里，可以不写。

检查的开关和模板见[回答方式与输出检查](../settings/output)。

### 返回什么比较好用

- **返回结论和下一步**：Agent 只能看到文字。写入成功时带上对象的链接或编号，后面才接得上。
- **失败要说清原因**：没登录、没权限、参数不对分开写，Agent 会照着处理或告诉使用者。
- **内容多就分页**：加 `cursor` 或 `limit` 参数，返回里写明还有没有下一页。

## ctx 的全部成员

工具、对象、回调、内容块都收到同一种 `ctx`。带“仅工具调用”的只在 `api.tool` 的 `handler` 里有。

### 这次调用是谁的

| 成员 | 类型 | 说明 |
| --- | --- | --- |
| `ctx.plugin` | `string` | 插件 id |
| `ctx.userId` | `string` | 为谁做 |
| `ctx.spaceId` | `string` | 在哪个空间 |
| `ctx.runId` | `string \| null` | 哪一次 Agent 运行。页面上点的没有 |
| `ctx.conversationId` | `string \| null` | 属于哪个插件会话。隔离运行时总是 `null` |
| `ctx.actor` | `"agent" \| "user"` | Agent 调的，还是人在页面上点的 |

### 存储

`ctx.store` 是只属于“这个插件 + 这个人”的记录，按集合存放。

| 方法 | 说明 |
| --- | --- |
| `get(collection, key)` | 直接返回写入的 `data`，没有时是 `null` |
| `put(collection, key, data)` | 写一条，返回键。`key` 传 `null` 时自动生成 |
| `delete(collection, key)` | 删一条 |
| `list(collection, { limit, since })` | 按创建时间倒序。`limit` 默认 100，最多 5000。`since` 是起始时间，包含该时刻 |

- `list` 返回的数组里，每条记录是 `{ key, data, spaceId, createdAt, updatedAt }`。
- 集合名用小写字母开头，后接小写字母、数字、`_`、`-`，最多 40 个字符。键最多 200 个字符。单条记录要求 `JSON.stringify(data ?? {}).length <= 200_000`。
- **一律写 `await`**：这几个方法都返回 Promise，进程内也是。漏写时拿到的是还没好的结果，写入也可能排到后面去。
- 进程内另有 `count(collection)` 和 `transaction(fn)`。`fn` 可以是异步函数，里面只读写存储，不要等网络。

```js
api.tool({
  name: "habits_week",
  description: "看最近 7 天每个习惯做了几次",
  page: true,
  schema: api.z.object({}),
  async handler(ctx) {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rows = await ctx.store.list("log", { limit: 1000, since });
    const count = {};
    for (const { data } of rows) count[data.habit] = (count[data.habit] ?? 0) + 1;
    const { goal } = ctx.settings();
    return JSON.stringify({ goal, count });
  },
});
```

插件的档案不写代码也能读写这些记录，用的是 `plugin_query` 和 `plugin_put` 两个工具。页面可以用 `omem.get("data/<集合>")` 读。

### 设置

| 方法 | 说明 |
| --- | --- |
| `ctx.settings()` | 这个人在清单 `settings` 里填的值，没填的是默认值 |
| `ctx.saveSettings(patch)` | 改其中几项，按清单校验；某项传 `null` 恢复默认。返回改后的全部设置 |

```js
await ctx.saveSettings({ goal: 7, tone: null });
```

### 外部平台的连接

`await ctx.connection(provider)` 取这个人能用的平台连接，没连时是 `null`。

| 成员 | 说明 |
| --- | --- |
| `account` | 平台上的账号 |
| `scopes` | 授权了哪些权限 |
| `features` | 进程内可选，列出打开的能力。隔离运行时没有这个字段 |
| `base` | 接口的基址，还没配置时是 `null` |
| `fetch(path, init)` | 带上他的令牌发请求，只能发到 `base` 下面。插件拿不到令牌本身 |
| `shared` | 这是别人共享给他的连接时才有：`{ owner, ownerName, for, forName }`。替他写东西时应写明是谁要求的 |

```js
api.tool({
  name: "habits_issues",
  description: "列出某个仓库里打了 habit 标签的 issue",
  schema: api.z.object({ repo: api.z.string().describe("owner/repo") }),
  async handler(ctx, { repo }) {
    const github = await ctx.connection("connect-github");
    if (!github) return "还没有连接 GitHub，请先在 账号 → 已连接的应用 里连接。";
    const response = await github.fetch(`/repos/${repo}/issues?labels=habit`);
    if (response.status === 403 && ctx.needAccess) {
      return await ctx.needAccess({ provider: "connect-github", scopes: ["repo"], reason: "读这个仓库的 issue" });
    }
    if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);
    return (await response.json()).map((issue) => `#${issue.number} ${issue.title}`).join("\n") || "没有";
  },
});
```

`ctx.needAccess({ provider, features?, scopes?, reason, link? })`（仅工具调用、仅进程内）给这个人发一条补授权的通知，返回一段给 Agent 的说明，直接当工具结果返回即可。授权回来以后，原来的对话自动接着做。重新授权解决不了的（比如组织限制了应用），用 `link` 给出平台上申请的 https 页面。

### 存成材料和文件

| 方法 | 说明 |
| --- | --- |
| `ctx.saveSource({ uri, title, text, space?, kind?, meta? })` | 仅工具调用。存成一份材料，之后能搜到、能引用。同一个 `uri` 再存就是更新 |
| `ctx.saveArtifact({ name, data, caption? })` | 仅工具调用。存一张图或一个文件，`data` 是字节，最多 20 MB。返回 `{ id, kind, name, mime, size, url, path? }` |
| `ctx.saveProbe(probe)` | 仅工具调用。存一份页面元素树，供[界面设计协作](../features/uidesign)检查。最多 5 MB，那个模块关着时没有这个方法 |
| `ctx.materialSources(ids)` | 仅进程内，返回 Promise。查几份材料的标题和行数，只给这个人允许插件读的空间 |

```js
const saved = await ctx.saveSource({
  uri: `habits:report/${week}`,
  title: `第 ${week} 周打卡`,
  text: markdown,
  kind: "note",
});
return saved.changed ? `已存成材料 ${saved.id}` : "和上次一样，没有新内容";
```

`kind` 是 `doc`、`chat`、`web` 或 `note`。处理材料的插件可能不让存，这时会抛错。

### 定时同步的订阅

`ctx.watches`（仅工具调用）管理这个人盯着的平台内容。能盯哪些，由[平台包](./extensions#平台包-platform)决定。

```js
await ctx.watches.add({ provider: "connect-github", kind: "repo", target: "example/shop" });
const mine = await ctx.watches.list("connect-github");
await ctx.watches.remove(mine[0].id);
```

### 内容块

仅进程内，配合[自定义内容块](./page#自定义内容块)使用。三个都返回 Promise，要写 `await`。

| 方法 | 说明 |
| --- | --- |
| `ctx.present(kind, data, conversationId)` | 不经过 Agent，直接往会话里放一个内容块，返回块的 id |
| `ctx.block(id)` | 读一个内容块的数据、作答和结果，不是这个人的返回 `null` |
| `ctx.setBlockResult(id, result)` | 换掉结果，页面自动刷新 |

### 其他

| 成员 | 说明 |
| --- | --- |
| `await ctx.emit({ kind, keys, payload? })` | 记录 `plugin.<插件 id>.<kind>`，并发出可触发规则的 `plugin.signal` 事件。`kind` 用小写字母开头，后接小写字母、数字、`.`、`-`。`keys` 和 `payload` 序列化后各不超过 4000 字符 |
| `ctx.credential(id)` | 仅进程内的凭据插件。取调用者自己对本插件某份凭据的登录，只读；没有可用登录时是 `null` |
| `await ctx.runAs()` | 规则可以[以成员身份运行](../features/rules)时，返回能代表哪些人、当前代表谁。其他情况是 `null` |
| `ctx.app` | 仅进程内。omem 的内部对象，没有稳定承诺，升级可能变 |

## 扩展点回调里的 ctx

解析器、检索、事项来源、评审同步、事件订阅等回调收到的是一个更小的 `ctx`：

| 成员 | 说明 |
| --- | --- |
| `userId`、`spaceId` | 为谁、在哪个空间 |
| `signal` | 到了时限或插件被停用时中止。发请求时务必传进去 |
| `connection(provider)` | 同上，但只认清单 `connectors` 里列出的平台 |
| `credential(id)` | 仅进程内的凭据插件 |
| `idempotencyKey` | 只在会写外部系统的回调里有。重试时键不变，按它认出已经做过的 |

流程、通知、上报、材料处理几类的参数各不相同，见[扩展点](./extensions)和[回调、订阅与上报](./events)里各自的说明。

## 常驻服务

清单里声明 `services` 后，用 `api.service(name).ensure()` 启动它并拿到地址和令牌。已经在运行时直接返回。

```js
api.tool({
  name: "habits_render",
  description: "画一张打卡海报",
  schema: api.z.object({ title: api.z.string() }),
  async handler(ctx, { title }) {
    const { url, token } = await api.service("board").ensure();
    const response = await fetch(`${url}/render?title=${encodeURIComponent(title)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const image = new Uint8Array(await response.arrayBuffer());
    const file = await ctx.saveArtifact({ name: "poster.png", data: image });
    return `画好了：${file.url}`;
  },
});
```

服务是一个普通程序，监听本机的指定端口。用 SDK 的 `serve` 最省事：它已经校验令牌，并带 WebSocket 支持。

```js
// service.mjs
const { serve } = await import(process.env.OMEM_SERVICE_SDK);

serve({
  http(req, res) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  },
  socket(ws) {
    ws.on("message", (data, binary) => ws.send(data));
    ws.on("close", () => {});
  },
});
```

| 环境变量 | 内容 |
| --- | --- |
| `OMEM_SERVICE_PORT` | 要监听的端口，地址固定用 `127.0.0.1` |
| `OMEM_SERVICE_TOKEN` | 请求必须带的 `Authorization: Bearer` 令牌 |
| `OMEM_SERVICE_SDK` | 帮助模块的路径，不用装包就能 `import` |
| `OMEM_PLUGIN_DIR` | 插件目录 |
| `OMEM_PLUGIN_DATA` | 插件的数据目录 |

- **看起来像密钥的环境变量会被去掉**，服务需要的密钥由插件代码在请求里传给它。
- **WebSocket 单条消息最多 16 MB**。页面怎么连见[实时流](./page#实时流)。
- **输出在插件详情里看**：设置 → 系统 → 插件 → 详情 → 服务 → 输出，保留最近 200 行。
- 不用 `serve` 时，自己监听 `OMEM_SERVICE_PORT`，并检查每个请求的令牌。
