# 页面、SDK、内容块与插槽

插件的界面有四种做法，从省事到自由：

| 做法 | 要写什么 | 适合 |
| --- | --- | --- |
| **默认页** | 清单里一行 `page: { title }` | 和插件的 Agent 对话，由它发表单、画图表 |
| **自定义内容块** | 服务端的 `api.block` | 题目、问卷这类要判分或校验的作答 |
| **界面插槽** | `api.block` 加 `api.slot` | 在事项页、流程阶段、今日页放一张摘要 |
| **自己的页面** | `web/` 目录 | 完全自定义的布局和交互 |

## 默认页

清单写了 `page`、目录里又没有 `web/index.html` 时，侧栏出现这一项，点开是一个会话页。插件的 Agent 在里面回复，用 `ask_user` 发表单，用 `show` 展示图表、表格和指标，这些都不用写前端。

<Shot src="plugin-default" caption="没有自己页面的插件：会话、表单和图表都由 omem 画" />

## 自己的页面

把页面放在 `web/`，入口是 `web/index.html`。omem 原样提供这个目录，不替你构建。

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="/plugins/_sdk/omem.css" />
    <title>习惯打卡</title>
  </head>
  <body>
    <main style="padding: 16px; display: grid; gap: 12px">
      <div class="card pad" id="week">加载中…</div>
      <button class="btn primary" id="log">记一次跑步</button>
    </main>
    <script type="module">
      import { connect } from "/plugins/_sdk/omem.js";
      const omem = await connect();
      const box = document.getElementById("week");
      async function load() {
        const { text } = await omem.post("call/habits_week", {});
        const { goal, count } = JSON.parse(text);
        const total = Object.values(count).reduce((a, b) => a + b, 0);
        box.textContent = `这周 ${total} 次，目标 ${goal} 次`;
      }
      document.getElementById("log").onclick = async () => {
        await omem.post("call/habits_log", { habit: "跑步" });
        await load();
      };
      omem.on((event) => { if (event.type === "plugin") load(); });
      await load();
    </script>
  </body>
</html>
```

页面要调的工具必须标 `page: true`，例子里的 `habits_log` 和 `habits_week` 都要。

### 用 Vite 等工具开发

```ts
// vite.config.ts
import { defineConfig } from "vite";
export default defineConfig({
  root: "web-src",
  base: "./",                                  // 资源用相对路径
  build: { outDir: "../web", emptyOutDir: true },
});
```

```bash
npm install @omem-ai/plugin-sdk
```

```ts
import { connect, renderBlock } from "@omem-ai/plugin-sdk";
```

- **`base` 必须是相对路径**，页面的地址是 `/plugins/<id>/`。
- **`assets/` 目录会被长期缓存**，文件名要带内容哈希（Vite 默认如此）；其他文件每次都重新检查。
- 改 `web/` 不会重新加载插件，也不影响信任，刷新页面就看到新的。

### 页面能做和不能做的

页面运行在隔离的 iframe 里（`sandbox="allow-scripts allow-forms allow-popups"`），没有 omem 的登录状态。

| 能 | 不能 |
| --- | --- |
| 运行脚本、提交表单、打开新窗口 | 读 Cookie、`localStorage`、`IndexedDB` |
| 经 SDK 请求本插件的接口 | 直接请求 omem 的 `/api/…` |
| 请求允许跨域的外部网站 | 读 omem 页面或别的插件 |
| 经 SDK 使用语音和实时流 | 直接用麦克风和摄像头 |

需要保存状态时，用工具写进 `ctx.store`。

## SDK：@omem-ai/plugin-sdk

| 入口 | 用在哪 | 导出 |
| --- | --- | --- |
| `@omem-ai/plugin-sdk` | 页面 | `connect`、`renderBlock`、`renderView`、`GENERIC_KINDS`、`toOtlp`、`OTLP_ATTRIBUTES`，以及服务端对象、回调、凭据等类型 |
| `@omem-ai/plugin-sdk/server` | 服务端 | 各扩展点的类型，`toOtlp`、`OTLP_ATTRIBUTES` |
| `@omem-ai/plugin-sdk/blocks` | 页面 | 只要表单和图表时：`renderBlock`、`renderView`、`GENERIC_KINDS`、`fieldVisible`、`initialValues` 和组件类型 |
| `@omem-ai/plugin-sdk/charts` | 页面 | 单独画图表和指标 |
| `@omem-ai/plugin-sdk/service` | 常驻服务 | `serve` |

不想装包时，页面直接用 `/plugins/_sdk/omem.js`（同主入口），服务用环境变量 `OMEM_SERVICE_SDK` 指的模块。

包里没有完整的 `PluginApi` 类型。写 TypeScript 时按需引入各部分：

```ts
import type { PluginObject, PluginObjectApi } from "@omem-ai/plugin-sdk";
import type { ProcessApi } from "@omem-ai/plugin-sdk/server";

export default function register(api: ProcessApi & PluginObjectApi) { /* … */ }
```

### connect() 返回什么

| 成员 | 说明 |
| --- | --- |
| `plugin` | 插件 id |
| `params` | 地址里的参数。`#/plugin/habits?week=12` 得到 `{ week: "12" }` |
| `get(path)`、`post(path, body?)` | 请求本插件的接口，见下表。失败时抛错，`message` 就是原因 |
| `on(fn)` | 听事件，返回取消函数 |
| `navigate(to)` | 打开 omem 的页面，写以 `/` 开头的路径，例如 `/items` |
| `openSettings()` | 打开本插件的设置窗口 |
| `stream(name)` | 连一个实时流 |
| `voice(options)`、`voiceStatus()` | 语音对话 |

`connect()` 还会把 omem 的配色和深浅色写进页面，切换主题时自动更新。

`on` 收到两种事件：

- `{ type: "plugin", plugin, conversationId, blockId?, settings? }`：会话或内容块有变化；`settings: true` 表示使用者改了设置。
- `{ type: "run", runId, status }`：一次运行的状态变了。

### 页面能请求的接口

路径都相对于 `/api/plugins/<插件 id>/`。

| 请求 | 做什么 |
| --- | --- |
| `post("call/<工具名>", 参数)` | 调用标了 `page: true` 的工具，返回 `{ text }` |
| `get("data/<集合>?key=&limit=")` | 读这个人的记录，最多 1000 条 |
| `get("sessions")` | 这个人和插件的会话列表 |
| `post("sessions", { agent?, title? })` | 新开一个会话，标题最多 80 字符 |
| `get("sessions/<会话>")` | 消息、内容块和是否正在回复（`busy`） |
| `post("sessions/<会话>/messages", { text })` | 给插件的 Agent 发一条消息，最多 20,000 字符 |
| `post("blocks/<块>/submit", { answers })` | 交一个内容块的作答 |
| `get("settings")` | 设置的当前值，密钥只有“已填 / 未填” |
| `get("services")`、`post("services/<名>/start")`、`post("services/<名>/stop")` | 常驻服务的状态、启动、停止 |

### 画表单和图表

Agent 交出的提问和图表，用 `renderBlock` 画出来就和会话里一样：

```js
import { connect, renderBlock, GENERIC_KINDS } from "/plugins/_sdk/omem.js";

const omem = await connect();
const { blocks } = await omem.get(`sessions/${id}`);
for (const block of blocks) {
  if (!GENERIC_KINDS.includes(block.kind)) continue;      // 自己的内容块自己画
  const el = document.createElement("div");
  document.body.append(el);
  renderBlock(el, block, { submit: (answers) => omem.post(`blocks/${block.id}/submit`, { answers }) });
}
```

`renderView(el, components, options?)` 直接画一组展示组件：

```js
renderView(el, [
  { type: "metric", items: [{ label: "本周", value: 5, unit: "次", change: "+2", good: "up", spark: [2, 3, 3, 5] }] },
  { type: "chart", title: "最近四周", kind: "bar", labels: ["第 1 周", "第 2 周", "第 3 周", "第 4 周"], series: [{ name: "次数", values: [2, 3, 3, 5] }], goal: 5 },
  { type: "callout", tone: "success", title: "达标了", text: "连续两周完成目标。" },
]);
```

文字按纯文本放进页面。想渲染 Markdown，在 `options.markdown` 里传 `(el, source) => void`，并自己做好清洗。

| 展示组件 | 字段 |
| --- | --- |
| `markdown`、`heading` | `text` |
| `table` | `columns`、`rows`，可选 `title`、`note` |
| `chart` | `title`、`kind`（`bar`、`line`、`area`、`hbar`、`pie`）、`labels`、`series: [{ name, values }]`，可选 `stack`、`goal`、`unit`、`note`、`highlight` |
| `metric` | `items: [{ label, value, unit?, change?, trend?, good?, note?, spark? }]`，可选 `title`、`note` |
| `callout` | `tone`（`info`、`success`、`warning`、`danger`、`neutral`）、`text`，可选 `title` |
| `compare` | `items: [{ id, title, summary?, pros?, cons? }]` |
| `timeline` | `items: [{ time, title, text? }]` |
| `list` | `items: [{ title, text?, tag?, tone?, url? }]` |
| `fields` | `items: [{ label, value }]` |
| `fold` | `title`、`text`，可选 `open` |
| `image` | `url`，可选 `alt`、`caption` |

表单（`ask` 块）的字段类型有 `text`、`textarea`、`number`、`choice`、`multi`、`scale`、`date`、`datetime`、`toggle`、`pick`、`checklist`、`rank`、`table`。每个字段有 `id`、`label`，可选 `help`、`required`、`show_if`、`group`。自己画表单时，`initialValues(fields)` 给出初始值，`fieldVisible(field, values)` 判断该不该显示。

### 单独画图表

```js
import { mountChart, metricsElement, sparkline } from "@omem-ai/plugin-sdk/charts";

const stop = mountChart(el, { title: "每周次数", kind: "line", labels: ["一", "二", "三"], series: [{ name: "次数", values: [2, 5, 3] }] });
box.append(metricsElement(document, { items: [{ label: "本周", value: 5 }] }));
box.append(sparkline(document, [2, 3, 5], "最近三周"));
stop();                                        // 移除图表时调用
```

- 颜色来自 `omem.css` 里的 `--chart-*` 变量，页面要引入这份样式。
- 图表第一次出现时有一次动画。`setChartMotion(false)`、祖先元素加 `data-chart-still`，或系统设置了减少动态效果，都会关掉。
- 其他导出：`trendOf` 从变化量判断涨跌，`full`、`compact`、`withUnit` 格式化数字，`seriesColor` 取第几个系列的颜色。`rungUnit`、`dialTicks`、`curve` 是画刻度和曲线用的小函数，`ensureChartStyle` 提前插入图表样式。

### 样式

`/plugins/_sdk/omem.css` 带来 omem 的按钮、输入框、卡片和颜色变量：

| 用途 | 写法 |
| --- | --- |
| 按钮 | `class="btn"`，加 `primary`、`ghost`、`danger`、`sm` |
| 输入 | `class="input"`、`class="textarea"` |
| 卡片 | `class="card pad"` |
| 标签 | `class="badge"`，加 `warn` |
| 次要文字 | `class="muted small"` |
| 颜色 | `var(--bg)`、`var(--panel)`、`var(--ink)`、`var(--muted)`、`var(--line)`、`var(--accent)`、`var(--ok)`、`var(--warn)`、`var(--danger)` |

用这些变量写自己的样式，深色和浅色都会跟着变。

## 实时流

页面要和[常驻服务](./server-api#常驻服务)双向通信时，在清单声明 `streams`，再连接：

```js
const live = omem.stream("live");
live.onopen = () => live.send("hello");
live.onmessage = (data) => { /* 文字是字符串，二进制是 ArrayBuffer */ };
live.onclose = (reason) => { /* 断开的原因 */ };
live.close();
```

连接由 omem 打开并转发，服务没启动时会先启动。目前只有主人能用。

## 语音对话

清单写 `voice: true`，页面就能用使用者在 设置 → AI → 后端与模型 里配好的语音模型对话。

```js
const status = await omem.voiceStatus();        // { allowed, ready, detail, api, model }
button.disabled = !status.ready;
button.onclick = async () => {
  const call = await omem.voice({
    instructions: "你是一位咖啡店店员，用简单的英语和顾客对话，每次只说一两句。",
    onTurns: (turns) => draw(turns),            // [{ role, text, final }]
    onState: (state) => show(state),            // connecting / live / ended / failed
  });
  stop.onclick = () => call.stop();
  const { transcript, startedAt, endedAt } = await call.ended;
  await omem.post("call/habits_talk", { transcript, startedAt, endedAt });
};
```

- **必须在点击里调用**，否则抛出 `code: "gesture"` 的错误。
- **页面只拿到文字**，拿不到声音。麦克风由 omem 管理，对话时页面上方有提示条，使用者随时能静音或结束。
- `instructions` 最多 6000 个字符，语音模型没有工具。同一时间只能有一段对话。
- `call.mute(true)` 静音；`call.ended` 在任何方式结束时都会完成。

## 自定义内容块

Agent 交出一组数据，使用者在页面上作答，插件判分。例如练习题、问卷。仅进程内运行可用。

```js
api.block({
  kind: "quiz",
  description: "一组单选题，使用者答完一次交卷",
  schema: api.z.object({
    questions: api.z.array(api.z.object({
      id: api.z.string(), text: api.z.string(), options: api.z.array(api.z.string()).min(2), answer: api.z.number().int(),
    })).min(1).max(20),
  }),
  publicView: (data) => ({ questions: data.questions.map(({ answer, ...rest }) => rest) }),
  async grade(ctx, data, answers) {
    const wrong = data.questions.filter((q) => answers[q.id] !== q.answer);
    await ctx.store.put("scores", ctx.blockId, { total: data.questions.length, wrong: wrong.length });
    return {
      result: { wrong: wrong.map((q) => q.id), answers: Object.fromEntries(data.questions.map((q) => [q.id, q.answer])) },
      message: `答对 ${data.questions.length - wrong.length} / ${data.questions.length}。错的题：${wrong.map((q) => q.text).join("；") || "无"}`,
    };
  },
});
```

登记后 Agent 自动多一个工具 `<插件 id>_quiz`，参数就是 `schema`。

| 字段 | 说明 |
| --- | --- |
| `kind` | 小写字母开头，后接小写字母、数字、下划线，最多 24 个字符 |
| `description`、`schema` | 给 Agent 看的说明和参数 |
| `prepare(data, ctx, warnings)` | 存之前整理数据，例如补 id。抛错会把原因告诉 Agent |
| `publicView(data)` | 交卷前页面能看到什么。答案一定要在这里去掉 |
| `grade(ctx, data, answers)` | 判分。`result` 给页面看，`message` 作为下一条消息发给 Agent（最多 20,000 字符） |
| `display: true` | 只展示、不用交。和 `grade` 至少写一个 |
| `presented(data, id)` | 存好以后工具返回给 Agent 的话 |
| `load`、`view` | 放进插槽时才用，见下 |

- 每个块只能交一次，重复提交返回 409。`grade` 抛错时块重新打开，可以再交。
- 内容块要自己画：默认页只会画 `ask` 和 `view` 两种通用块，有自定义块的插件通常也有自己的页面。
- Agent 在插件会话之外用这个工具时，omem 会新开一个插件会话，并返回打开它的链接。

内置的英语练习就是这样做的，效果见[英语练习](../features/english)。

## 界面插槽

把一张展示卡放到 omem 自己的页面上，使用者不用打开插件页就能看到。仅进程内运行可用。

```js
api.block({
  kind: "ticket_card",
  description: "工单摘要",
  display: true,
  schema: api.z.object({ owner: api.z.string(), waiting: api.z.string() }),
  async load(ctx, slot) {
    const desk = await ctx.connection("desk-cloud");
    if (!desk) throw new Error("连接示例工单后才能看");
    return (await desk.fetch(`/api/tickets/${slot.object.key}/summary`)).json();
  },
  view: (data) => ({
    title: "工单",
    components: [{ type: "fields", items: [{ label: "负责人", value: data.owner }, { label: "在等", value: data.waiting }] }],
  }),
});
api.slot("item.panel", { block: "ticket_card", when: { object: "ticket" } });
```

| 位置 | 显示在 |
| --- | --- |
| `item.panel` | 事项详情的侧栏 |
| `flow.stage` | 流程的某个阶段下面 |
| `today` | 工作页的“今日” |

| `when` | 说明 |
| --- | --- |
| `object` | 事项上挂了你的这种[对象](./extensions#带状态的对象-object)才显示，每个对象一张，最多 5 个 |
| `stage` | 只在这些阶段，仅 `flow.stage` 可用 |
| `flow` | 只在这些流程 |
| `space` | 只在这些空间 |

- **先登记块和对象，再登记插槽**。块要有 `display: true`、`load` 和 `view`，同一个块在一个位置只放一次。`today` 不能写 `when`。
- **`load` 以看页面的人的身份运行**，用他自己的连接；`slot` 里有 `at`、`item`、`stage` 和 `object`。返回值要符合 `schema`。
- **`view`** 返回 `{ title?, components }`，标题最多 80 字符，组件就是上面表里的展示组件。
- **15 秒没返回或报错** 只影响这一张卡，上面有“重试”。
