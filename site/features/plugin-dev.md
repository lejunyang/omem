# 开发插件

插件是一个带 `plugin.yaml` 的目录。只放档案和技能时不用写代码，加一个 `server.mjs` 就能给 Agent 新工具、对接外部系统，加一个 `web/` 就有自己的页面。

这一页带你从空目录做出一个能用的插件，再说明每一类能力去哪一页查。只想安装和使用插件，看[插件与场景包](./plugins)。

## 能做什么

| 想做的事 | 怎么做 | 要写代码 | 要在 omem 里运行 |
| --- | --- | --- | --- |
| 一个专门的 Agent，带自己的页面 | [清单](../develop/manifest)里写 `agents` 和 `page` | | |
| 打包技能、规则、流程、空间、MCP | [清单](../develop/manifest#带来的内容)，或直接[打成场景包](../develop/publish#打成场景包) | | |
| 让使用者填的设置 | [`settings`](../develop/manifest#settings-给使用者填的设置) | | |
| 加一个 AI 后端 | [`backends`](../develop/manifest#backends-ai-后端) | | |
| 给 Agent 新工具 | [`api.tool`](../develop/server-api#工具-api-tool) | 是 | |
| 工单、发布单挂到事项上 | [对象](../develop/extensions#带状态的对象-object) | 是 | |
| 外部待办同步成事项 | [事项来源](../develop/extensions#事项来源-itemprovider) | 是 | |
| 参与事项流程 | [信号、执行、检查](../develop/extensions#完成信号-flowsignal) | 是 | |
| 接收外部系统的回调 | [`api.hook`](../develop/events#接收外部回调) | 是 | |
| 事项或评审有变化时做点什么 | [`api.subscribe`](../develop/events#订阅事项与评审事件) | 是 | |
| 把运行数据发到监控 | [`api.telemetry`](../develop/events#运行数据上报) | 是 | |
| 读新的文件格式、过滤内容 | [解析](../develop/extensions#材料解析-sourceparser)、[处理材料](../develop/extensions#处理材料-materialfilter) | 是 | |
| 接自己的检索、重排、向量服务 | [检索扩展](../develop/extensions#检索召回-retriever) | 是 | |
| 新的通知出口 | [通知出口](../develop/extensions#通知出口-notifier) | 是 | |
| 完全自定义的页面 | [页面与 SDK](../develop/page) | 是 | |
| 题目、问卷这类要判分的内容 | [自定义内容块](../develop/page#自定义内容块) | 是 | 是 |
| 在事项页、今日页放一张卡 | [界面插槽](../develop/page#界面插槽) | 是 | 是 |
| 给新平台加登录方式 | [连接器](../develop/extensions#连接器-connector) | 是 | 是 |
| 读取、同步已连接平台的内容 | [平台包](../develop/extensions#平台包-platform) | 是 | |
| 公司统一登录、内部命令行 | [统一凭据](../develop/extensions#统一凭据-credential) | 是 | 是 |
| 新的聊天渠道 | [聊天渠道](../develop/extensions#聊天渠道-channel) | 是 | 是 |

“要在 omem 里运行”的插件拥有 omem 的全部权限；其余可以隔离运行，读不到 omem 的配置和密钥，别人更容易放心安装。

## 目录结构

```text
habits/
  plugin.yaml            清单，必须有
  agents/<名>.md         Agent 档案
  skills/<名>/SKILL.md   技能
  rules/<名>.yaml        规则，导入后默认停用
  flows/<id>.yaml        事项流程
  server.mjs             服务端代码，也可以是 server.ts 或 server.js
  web/index.html         自己的页面
```

除了 `plugin.yaml` 都是可选的。

## 快速开始：做一个习惯打卡插件

需要一个已经装好并在运行的 omem，见[快速开始](../guide/getting-started)。

### 第 1 步：不写代码，先跑起来

新建目录和两个文件：

```bash
mkdir -p ~/code/habits/agents
```

```yaml
# ~/code/habits/plugin.yaml
id: habits
name: 习惯打卡
description: 记下每天的小习惯，看一周做得怎么样
icon: target
agents: [coach]
page: { title: 习惯打卡 }
settings:
  - { key: goal, label: 每周目标次数, type: number, min: 1, max: 50, default: 5 }
```

```md
---
description: 帮使用者坚持每天的小习惯，记打卡、看趋势
---
你帮使用者坚持每天的小习惯。

- 他说做了什么，就记一次。
- 他问做得怎么样，先看记录，再用图表展示，最后说一句具体的建议。
- 不说教，回答控制在三句话以内。
```

第二段内容存成 `~/code/habits/agents/coach.md`。然后链接到 omem：

```bash
omem plugin link ~/code/habits
omem plugin list
```

刷新网页，侧栏出现“习惯打卡”。点进去和它说“今天跑了 3 公里”，它能把记录写进插件自己的存储，也能发表单、画图表：每个插件的 Agent 都自带读写记录、提问和展示的工具。

<Shot src="plugin-default" caption="只有清单和一个档案，就已经有能发表单、画图表的页面" />

### 第 2 步：加两个工具

让 Agent 自己决定怎么存，数据格式会慢慢变乱。把读写固定成工具：

```js
// ~/code/habits/server.mjs
export default function register(api) {
  const { z } = api;

  api.tool({
    name: "habits_log",
    description: "记一次打卡。使用者说做完了某个习惯时调用，一次记一个习惯",
    write: true,
    page: true,
    schema: z.object({
      habit: z.string().trim().min(1).max(40).describe("习惯名，用两三个字，例如 跑步"),
      minutes: z.number().int().min(0).max(600).optional().describe("用了多少分钟，没说就不填"),
    }),
    async handler(ctx, { habit, minutes }) {
      await ctx.store.put("log", null, { habit, minutes: minutes ?? null });
      return `已记下：${habit}`;
    },
  });

  api.tool({
    name: "habits_week",
    description: "看最近 7 天每个习惯做了几次，以及每周目标",
    page: true,
    schema: z.object({}),
    async handler(ctx) {
      const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const rows = await ctx.store.list("log", { limit: 1000, since });
      const count = {};
      for (const { data } of rows) count[data.habit] = (count[data.habit] ?? 0) + 1;
      return JSON.stringify({ goal: ctx.settings().goal, count });
    },
  });
}
```

有工具会写入，在 `plugin.yaml` 末尾声明：

```yaml
permissions:
  write: true
```

保存后打开 设置 → 系统 → 插件，“习惯打卡”的卡片上提示需要确认。点“信任并运行”，再和 Agent 说一次“今天跑了 3 公里”，它会调用 `habits_log`。以后改代码保存即生效，不用再确认。

出错时看[调试](../develop/publish#调试)。最常见的是忘了写 `permissions`，或工具名没有以 `habits_` 开头。

### 第 3 步：换成自己的页面

加一个 `web/index.html`，侧栏入口就从默认页变成它：

```html
<!-- ~/code/habits/web/index.html -->
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="/plugins/_sdk/omem.css" />
    <title>习惯打卡</title>
  </head>
  <body>
    <main style="padding: 16px; display: grid; gap: 12px; max-width: 560px">
      <div class="card pad" id="week"></div>
      <form class="card pad" id="form" style="display: flex; gap: 8px">
        <input class="input" name="habit" placeholder="做了什么" required maxlength="40" />
        <button class="btn primary">记一次</button>
      </form>
      <p class="muted small" id="error"></p>
    </main>
    <script type="module">
      import { connect, renderView } from "/plugins/_sdk/omem.js";

      const omem = await connect();
      const week = document.getElementById("week");
      const form = document.getElementById("form");
      const error = document.getElementById("error");

      async function load() {
        const { goal, count } = JSON.parse((await omem.post("call/habits_week", {})).text);
        const names = Object.keys(count);
        const total = names.reduce((sum, name) => sum + count[name], 0);
        renderView(week, [
          { type: "metric", items: [{ label: "最近 7 天", value: total, unit: "次", note: `目标 ${goal} 次` }] },
          ...(names.length ? [{ type: "chart", title: "每个习惯", kind: "hbar", labels: names, series: [{ name: "次数", values: names.map((name) => count[name]) }] }] : []),
        ]);
      }

      form.onsubmit = async (event) => {
        event.preventDefault();
        error.textContent = "";
        try {
          await omem.post("call/habits_log", { habit: form.habit.value });
          form.reset();
          await load();
        } catch (e) {
          error.textContent = e.message;
        }
      };

      omem.on((event) => { if (event.type === "plugin" && event.settings) load(); });
      await load();
    </script>
  </body>
</html>
```

保存后刷新网页。页面里的按钮和 Agent 用的是同一个工具，记录也是同一份。配色跟着 omem 的深浅色走。

### 第 4 步：对接外部系统

到这里骨架已经完整。接下来按需要加：

1. **接口要密钥**：在 `settings` 加一项 `type: text, secret: true`，代码里用 `ctx.settings()` 读，请求用 `api.fetch`。
2. **要用每个人自己的账号**：先看内置“连接平台”有没有这个平台，有就用 [`ctx.connection()`](../develop/server-api#外部平台的连接)，令牌由 omem 保管。
3. **希望状态自动更新**：登记成[对象](../develop/extensions#带状态的对象-object)，再加一个[回调](../develop/events#接收外部回调)。

### 第 5 步：交给别人

加上 `package.json` 发到 npm，或者推到 GitHub 打一个 tag：

```bash
omem plugin install npm:omem-plugin-habits@1.0.0
omem plugin install github:example/omem-plugin-habits#v1.0.0
```

发布前的核对清单见[发布](../develop/publish#发布到-npm)。

## 去哪页看细节

| 页面 | 内容 |
| --- | --- |
| [清单字段参考](../develop/manifest) | `plugin.yaml` 的每个字段和每项权限 |
| [服务端接口与 ctx](../develop/server-api) | `register(api)` 的全部方法、`ctx` 的全部成员、常驻服务 |
| [扩展点逐个写法](../develop/extensions) | 对象、流程、平台、凭据、材料、检索、通知、渠道 |
| [回调、订阅与上报](../develop/events) | 外部回调、事项和评审事件、运行数据 |
| [页面与 SDK](../develop/page) | iframe 限制、SDK、图表、内容块、插槽、语音 |
| [调试、安装与发布](../develop/publish) | 命令、信任、隔离、npm 和 GitHub、场景包 |

## 写好一个插件的几条经验

- **先用默认页**：多数需求一份清单加几个工具就够了，页面最后再做。
- **工具少而清楚**：说明里写明什么时候该用、什么时候别用。两个工具容易混淆时合并成一个。
- **优先隔离运行**：不得不在 omem 里运行时，在说明里写清原因。
- **失败要说人话**：返回“还没有连接 GitHub，请先在账号页连接”，比抛一个 `401` 有用。Agent 会照着这句话处理。
- **会改外部系统的工具标 `rung: "ask"`**：第一次用时先问使用者，他放心了自己会调。
- **外来内容不可信**：网页、工单、回调里的文字当数据处理，不要拿来拼命令或决定权限。
- **内部系统的插件别公开**：地址、字段和账号留在私有仓库或数据目录里。
