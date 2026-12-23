# 怎么写插件

插件是一个带 `plugin.yaml` 的目录。只放档案、技能和规则时不用写代码；要加工具、页面、连接外部平台时，再加一个 `server.ts` 和一个 `web/` 目录。写好后用 `omem plugin link` 链接到 omem，改了就自动重新加载。

<Shot src="plugin-default" caption="没有自己页面的插件用 omem 的默认页：会话、回复和通用的表单、图表块" />

## 1. 目录和清单

```text
my-plugin/
  plugin.yaml           清单（必须有）
  agents/<名>.md        Agent 档案，对外名字是 <插件 id>-<名>
  skills/<名>/SKILL.md  技能
  rules/<名>.yaml       规则（导入后默认停用，由你打开）
  flows/<id>.yaml       事项流程
  server.ts             服务端代码：工具、内容块、连接器……（可选）
  web/                  插件自己的页面（可选）
```

最小的清单只要 `id` 和 `name`。下面是一个带页面、档案和设置的例子：

```yaml
id: journal
name: 每日复盘
description: 每晚问三个问题，整理成一页复盘
icon: book                     # 菜单图标名，或 web/ 里的一个 .svg
agents: [coach]                # agents/coach.md → journal-coach
skills: [journal-writing]
tools: [recall, remember]      # 插件档案还能用的 omem 工具
page: { title: 每日复盘 }       # 出现在侧栏；没有 web/ 时用默认页
settings:
  - { key: hour, label: 几点提醒, type: number, min: 18, max: 23, default: "21" }
  - { key: token, label: 接口密钥, type: text, secret: true }
```

- **名字带前缀**：档案、工具都以插件 id 开头（`journal-coach`、`journal_save`），避免和内置角色或别的插件撞名。
- **设置**：`settings` 由 omem 统一画成表单，在 **设置 → 插件** 卡片上的“设置”里改；`secret: true` 的值单独加密保管，接口和页面只看到“已填 / 未填”。
- **空间、MCP、规则**：清单还能声明要建的空间（`spaces`）、MCP 服务（`mcp`，只写密钥的名字，值由你在 Agent 页填）、规则和流程。

## 2. 服务端代码

`server.ts`（或构建好的 `server.js` / `server.mjs`）默认导出一个 `register(api)`：

```js
// server.mjs
export default function register(api) {
  api.tool({
    name: "journal_save",
    description: "把今晚的复盘存成一条记录",
    write: true,
    schema: api.z.object({ text: api.z.string().max(4000) }),
    async handler(ctx, { text }) {
      await ctx.store.put("entries", new Date().toISOString().slice(0, 10), { text });
      return "已保存";
    },
  });
}
```

| 接口 | 做什么 |
| --- | --- |
| `api.tool` | 注册工具。`write: true` 标出会写入；`writes: { kind, label, field, target }` 说明哪个参数是写给人看的文字，写出去前会按回答方式查一遍；`approval: true` 每次调用都先等你批准；`page: true` 让插件页面也能调 |
| `api.block` | 注册一种内容块（题目、表单），Agent 交出这种块，你在页面上作答，插件判分 |
| `api.connector` / `api.platform` | 加一个能连接的外部平台，以及把平台内容读成材料的读取器 |
| `api.hook` | 外部平台有变化时回调 omem，不用一直轮询 |
| `api.materialFilter` | 材料存下来之前、移到团队空间之前看一遍：不收、打码、改给谁看、贴标签 |
| `api.telemetry` | 订阅运行数据和错误，上报到自己的监控（见下方“插件上报”） |
| `api.service(name)` | 启动清单里声明的常驻服务，页面经 omem 和它通信 |

`ctx` 里有这次调用的用户、空间和运行，`ctx.store` 是只属于这个插件、这个用户的存储，`ctx.settings()` 读设置。隔离运行时 `ctx.store` 返回 Promise，所以要写 `await`。页面和服务的帮助函数、对象和上报事件的类型在 [`@omem-ai/plugin-sdk`](https://www.npmjs.com/package/@omem-ai/plugin-sdk)。

清单里要声明代码会做的事，信任之前设置页只能显示这些：

```yaml
permissions:
  write: true                 # 有会写入的工具
  connectors: [notes-api]     # 注册的连接器
  platforms: [notes-api]      # 平台读取器挂在哪些连接器上
```

代码注册了没声明的东西，加载时直接报错。

### 例子：把薪资数字打码

```yaml
permissions:
  material:
    kinds: [chat, doc, web, note]   # 看哪几类
    moments: [collect, share]       # 存下来之前、移到团队空间之前
    can: [redact, tags]             # 结果里能用什么
```

```js
api.materialFilter({
  id: "payroll", label: "薪酬信息",
  kinds: ["chat", "doc", "web", "note"], moments: ["collect", "share"], can: ["redact", "tags"],
  check(ctx, batch) {
    return batch.items.map((item) => {
      const redact = findSalary(item.text);   // [{ start, end, label: "薪资" }]
      return redact.length ? { id: item.id, redact, tags: ["提到薪资"], reason: "提到薪资" } : { id: item.id };
    });
  },
});
```

插件只给位置，omem 写成“［已隐去：薪资］”。每条都要还一个结果，位置不能越界或重叠，每批最多 5 秒；不对或超时，这一批都按没响应处理。能直接装的例子在仓库的 [`examples/plugins/guardkit`](https://github.com/lejunyang/omem/tree/main/examples/plugins/guardkit)，全部字段见 [插件文档](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md)。

## 3. 插件页面

`web/` 里放构建好的页面（或手写的 HTML）。页面运行在隔离的 iframe 里，用 SDK 和 omem 通信：

```ts
import { connect } from "@omem-ai/plugin-sdk";

const omem = await connect();                    // 拿到主题和路由参数
const entries = await omem.get("entries");       // 只能请求 /api/plugins/<本插件>/…
omem.on((event) => { /* 插件服务端发来的事件 */ });
```

- **样式**：引入 `/plugins/_sdk/omem.css` 就能用 omem 的按钮、输入框、卡片和深浅色主题。
- **不装包也行**：数据目录里手写 HTML 的页面直接用 `/plugins/_sdk/omem.js`。
- **表单和图表**：`renderBlock` / `renderView` 画 Agent 交出的提问和图表，和会话里的样子一致。

## 4. 开发、安装和发布

```bash
omem plugin link ~/code/journal     # 开发时：直接读这个目录，改了自动重新加载
omem plugin list                    # 看来源、版本、是否启用、代码是否已信任
omem plugin unlink journal          # 去掉链接，目录不动
```

1. **链接开发目录**：带代码的插件第一次要在 **设置 → 插件** 点“信任并运行”。链接的目录按目录信任，之后改代码不用再确认。
2. **选运行方式**：默认**隔离运行**，代码在单独的进程里，读不到 omem 的配置、数据库和密钥。内容块、连接器、聊天渠道这类要在 omem 里运行，信任时选“在 omem 里运行…”。
3. **发布**：推荐发成 npm 包（包根目录放 `plugin.yaml`，发编译好的 JS）。别人用 `npm:包名@版本` 或 `github:owner/repo#tag` 安装；安装时不运行包里的脚本，源码包先列出构建命令、确认后才构建。

## 补充说明与进阶设置

- **不写代码的插件**：只有档案、技能、规则时不需要信任，装上就能用。已经配好的空间、档案和技能可以在 **设置 → 插件 → 打成场景包** 直接导出，见 [插件与场景包](./plugins)。
- **插件上报**：清单写 `permissions.telemetry`（要哪几类事件、什么级别、发到哪里），代码用 `api.telemetry` 订阅。授权默认关闭，由你在插件卡片上打开；事件字段和投递方式见 [插件上报协议](https://github.com/lejunyang/omem/blob/main/docs/v2/kernel/plugin-telemetry.md)。
- **公司内部系统**：内部平台的连接器、命令和技能写成数据目录里的私有插件（`~/.omem/plugins/<id>/`），不要放进公开仓库。
- **可运行的例子**：仓库的 [`examples/plugins`](https://github.com/lejunyang/omem/tree/main/examples/plugins) 有流程插件、凭据插件、文件格式和通知出口的例子；全部字段和边界见 [插件设计文档](https://github.com/lejunyang/omem/blob/main/docs/v2/plugins.md)。
