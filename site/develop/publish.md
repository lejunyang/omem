# 调试、安装、发布、信任与隔离

这一页是插件从写好到交到别人手里的全过程。命令都是 `omem plugin <子命令>`。

## 命令一览

| 命令 | 做什么 | 运行中的 omem |
| --- | --- | --- |
| `link <目录>` | 直接用本机的开发目录，不复制 | 自动加载，之后改了自动重新加载 |
| `unlink <id>` | 去掉链接，目录不动 | 马上卸下 |
| `list` | 列出插件：启用状态、来源、版本、信任状态 | — |
| `install <来源>` | 从本地目录、npm 或 GitHub 安装 | 要重启 |
| `remove <id>` | 删除装进来的插件；链接的只去掉链接 | 要重启 |
| `enable <id>`、`disable <id>` | 启用、停用 | 要重启 |
| `pack …` | 把现有配置导出成场景包 | — |
| `failed-events <订阅>` | 列出最近 100 条失败的事件 | — |
| `replay <订阅> <事件id>` | 重新投递一条失败的事件 | 马上生效 |

安装、更新、删除和启停也可以在 设置 → 系统 → 插件 里点，不用重启。

## 本地开发

```bash
omem plugin link ~/code/habits
omem plugin list
```

- **带代码的插件先信任一次**：在 设置 → 系统 → 插件 点“信任并运行”。链接的插件按目录信任，之后改代码不用再确认。
- **改了就重新加载**：保存后不到一秒生效，包括改 `plugin.yaml`、档案和技能。`web/`、`node_modules/` 和 `.git/` 的变化不触发，页面刷新即可；换了依赖要重启 omem。
- **少数改动要重新确认**：新增或修改 AI 后端、新增向量服务、通知、流程权限、改了材料处理的声明、上报要得更多，以及凭据插件改任何代码。
- **只在这台设备有效**，不会同步到其他设备。
- **链接目录时检查 id**，不能和内置插件或数据目录里的插件重名。要链接已安装的插件，先卸载它。同一个 id 可以改为链接另一个目录，换目录后要重新信任。

## 调试

### 插件没加载

先看 `omem plugin list`。列表里没有它，说明清单读不了；有它但信任状态不对，去设置页看卡片。原因写在服务日志里：

```bash
omem service logs
```

找 `[omem] 跳过插件` 开头的行。前台运行 omem 时直接看终端。

| 现象 | 常见原因 |
| --- | --- |
| 列表里没有 | `plugin.yaml` 格式不对，引用的档案或技能文件不存在，目录名和 `id` 不一致 |
| “缺少 permissions.xxx” | 代码用了没在清单里声明的扩展点。补上声明，重新信任 |
| “隔离运行的插件不能用…” | 用了仅进程内的接口。换写法，或请使用者选“在 omem 里运行…” |
| 找不到模块 | 没带依赖，或本地文件的 `import` 没写后缀 |
| TypeScript 语法报错 | 用了 `enum`、参数属性等不能直接擦除的语法 |
| 信任状态是 `changed` | 信任之后文件变了，去设置页重新确认 |

信任状态有五种：`builtin` 内置、`none` 没有代码不需要、`required` 还没确认、`trusted` 已信任、`changed` 变了要重新确认。

### 看输出

| 看什么 | 在哪 |
| --- | --- |
| 插件里的 `console.log` | omem 的服务日志，隔离运行的也在这里 |
| 常驻服务的输出 | 插件详情 → 服务 → 输出，最近 200 行 |
| 回调的投递和失败原因 | 插件详情 → 回调 → 最近投递 |
| 工具调用的参数和结果 | 那次运行的运行页 |
| 事件订阅的失败 | `omem plugin failed-events`，见[重放](./events#失败事件重放) |
| 从源码构建的输出 | `~/.omem/logs/plugin-builds/<id>.log` |

### 不启动 omem 也能测

`register` 只依赖传进来的 `api`，写一个小替身就能用 Node 自带的测试跑：

```js
// habits.test.mjs，运行：node --test
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import register from "./server.mjs";

test("记一次打卡", async () => {
  const tools = new Map(), rows = [];
  await register({ id: "habits", z, tool: (t) => tools.set(t.name, t) });
  const ctx = {
    settings: () => ({ goal: 5 }),
    store: {
      put: async (collection, key, data) => { rows.push({ key, data }); return String(rows.length); },
      list: async () => rows,
    },
  };
  await tools.get("habits_log").handler(ctx, { habit: "跑步" });
  const text = await tools.get("habits_week").handler(ctx, {});
  assert.equal(JSON.parse(text).count["跑步"], 1);
});
```

这样测到的是插件自己的逻辑。权限声明、参数校验和时限由 omem 执行，发布前请用 `link` 在真实的 omem 里走一遍：隔离运行能加载、工具能被调用、没登录和断网时的提示说得清楚。

## 信任

带代码的插件，在使用者点“信任并运行”之前一行都不执行。确认框列出清单里声明的权限、要运行的命令和会用到的 omem 工具，所以[清单](./manifest#permissions-代码会做的事)写得越准，别人越敢装。

| 插件从哪来 | 什么时候要重新确认 |
| --- | --- |
| `link` 的目录 | 只有上面列的少数改动 |
| 安装的、手工放进 `~/.omem/plugins/` 的 | 任何文件变了，除了 `web/`、`agents/`、`skills/`、`node_modules/` 和 `.git/` |

- **以后更新不再确认**：使用者可以在插件详情里打开。内容上报的范围变宽时，上报授权仍会关掉，要另外打开。
- **信任只记在这台设备上**，换设备要重新确认。
- **撤销信任** 立即卸下代码。档案、技能和页面这些静态内容还在。
- **没有代码、也没有要运行的命令** 的插件不需要信任。

## 隔离运行

默认的运行方式。插件代码在单独的进程里：

| 能 | 不能 |
| --- | --- |
| 读自己的目录和 omem 的程序文件 | 读 omem 的配置、数据库、密钥和使用者的其他文件 |
| 读写自己的数据目录 `api.dataDir` | 写其他任何地方，包括插件目录 |
| 访问网络 | 启动子进程 |
| 经 `ctx` 使用存储、设置、连接和材料 | 看到 omem 的环境变量 |

需要长期运行的程序写成清单里的 `services`，由 omem 启动。

平台包可以隔离运行。内容块、插槽、连接器、凭据、AI 登录、令牌识别、聊天渠道、指标来源和 CI 结果只能在 omem 里运行。使用者选“在 omem 里运行…”就等于给了插件 omem 的全部权限，插件说明里请写清为什么需要。功能允许时，把这部分拆成另一个插件，其余保持隔离运行。

隔离只限制文件和进程，**网络没有限制**。处理敏感内容的插件要在说明里写清数据发到哪。

## 发布到 npm

推荐的方式：有版本号，能一键更新，不用在对方机器上构建。

```text
omem-plugin-habits/
  package.json
  plugin.yaml          在包的根目录
  agents/  skills/  rules/  flows/
  dist/server.js       编译后的服务端
  web/                 构建好的页面
```

```json
{
  "name": "omem-plugin-habits",
  "version": "1.0.0",
  "type": "module",
  "files": ["plugin.yaml", "agents", "skills", "rules", "flows", "dist", "web"],
  "scripts": { "build": "tsc -p tsconfig.json && vite build", "prepublishOnly": "npm run build" },
  "devDependencies": { "@omem-ai/plugin-sdk": "^0.0.3", "typescript": "^5.9.0", "vite": "^7.0.0" }
}
```

```yaml
# plugin.yaml
server: dist/server.js
```

发布前核对：

1. `npm pack --dry-run` 列出的文件里有 `plugin.yaml`、编译后的服务端和 `web/index.html`。
2. 服务端是 JS，不是 `.ts`。
3. 运行时用到的包在 `dependencies` 里。安装时**不运行任何安装脚本**，依赖 `postinstall` 的包用不了。
4. 用 `omem plugin install ./` 在本机装一次，走一遍主要功能。
5. 包里没有密钥、个人路径和公司内部地址。

别人安装：

```bash
omem plugin install npm:omem-plugin-habits@1.0.0
omem plugin install omem-plugin-habits          # 不写版本就是最新版
```

## 从 GitHub 安装

```bash
omem plugin install github:example/omem-plugin-habits#v1.0.0
```

- **必须写 tag 或提交**。分支会在信任之后继续变，所以不接受。
- **仓库根目录要有 `plugin.yaml`**。
- **仓库里只有源码时**：`package.json` 有 `build` 脚本、而清单要的入口文件还不存在，omem 先列出要运行的命令和脚本内容，对方确认后才在临时目录里构建，最多 10 分钟。命令行安装必须在终端里确认，脚本里跑会直接拒绝。
- 想免去这一步，把构建结果提交到发布用的 tag 上。

本地目录也能装：`omem plugin install ./habits`。它会复制一份，不能含符号链接。

## 更新

| 来源 | 使用者怎么更新 |
| --- | --- |
| npm | 设置 → 系统 → 插件 → 详情 → 更新，取最新版 |
| GitHub | 同一个按钮，填新的 tag 或提交 |
| 本地目录 | 再运行一次 `install` |

更新后要重新信任，除非打开了“以后更新不再确认”。请注意：

- **工具名、设置的 `key`、集合名、对象类型不要改**。使用者的审批档位、填过的设置、存过的记录、写好的流程都靠它们对上。
- **规则和流程不会被新版覆盖**，已经导入的保持使用者那一份。
- **存储格式变了要自己兼容**：读到旧记录时在代码里转换。

删除插件时，它存下的材料、记忆、记录和 MCP 服务都保留，重新装上能接着用。

## 打成场景包

没有代码的插件叫场景包：把已经调好的空间结构、档案、技能、规则、流程、MCP 定义、回答方式和目录提纲导出成目录。在 设置 → 系统 → 插件 → 打成场景包 里勾选，或用命令：

```bash
omem plugin pack --id projecta --name "项目 A" \
  --description "项目 A 的处理做法" \
  --space project-a --agents helper --skills project-guide \
  --flows delivery --answers templates/weekly --outlines project-a \
  --out ./projecta-pack
```

| 选项 | 带上什么 |
| --- | --- |
| `--id`、`--name` | 必填 |
| `--description` | 说明 |
| `--agents`、`--skills`、`--rules`、`--flows`、`--mcp` | 用逗号分开的名字或 id |
| `--space <id>` | 空间的名称、类型、说明和技能挂载，可重复。不带任何内容；个人空间和代码仓库空间不能带 |
| `--answers` | 改过或新增的回答方式，写 `audiences/<id>` 或 `templates/<id>` |
| `--outlines` | 把这些空间的目录提纲各打成一套 |
| `--preset` | 建议对方用哪个内置预设，只提示 |
| `--requires-modules`、`--requires-context` | 需要哪些模块和知识种类，缺了只提示 |
| `--out` | 输出目录，默认 `~/.omem/plugins-out/<id>/`。目录已存在时拒绝写入 |
| `--allow <文件>` | 允许某个文件里出现用户目录路径，可重复 |

打包时的保护：

- **密钥**：MCP 的密钥值从不导出。文件里发现你保存过的密钥就拒绝打包，这一项不能放行。
- **个人路径**：发现用户主目录的绝对路径也会拒绝，并指出文件和行号；确认没问题时用 `--allow` 放行。
- **会话和人员编号、邮箱**：照常打包，列在提醒里，分享前自己看一遍。
- **漏带的依赖**：档案引用了没选中的技能、流程用到别的插件的对象，都会逐条提醒。

在包里再加 `server.mjs` 或 `web/`，它就成了普通插件，可以按上面的方式发布。

对方用 `omem plugin install ./projecta-pack` 安装。已有的同名内容都保留对方自己的，规则默认停用，等他看过再打开。

示例：[`examples/plugins/ghdelivery`](https://github.com/lejunyang/omem/tree/main/examples/plugins/ghdelivery)，一套 GitHub 需求交付的流程和技能。

## 只给公司内部用

对接内部系统的插件放在 `~/.omem/plugins/<id>/`，或者放进内部 Git 仓库再 `link`。内部地址和字段留在插件里；账号和密钥声明成 `secret: true` 的设置，由使用者填写，不要写进文件。

## 示例插件

| 目录 | 演示什么 |
| --- | --- |
| [`stagekit`](https://github.com/lejunyang/omem/tree/main/examples/plugins/stagekit) | 完成信号、阶段执行、完成前检查 |
| [`formats`](https://github.com/lejunyang/omem/tree/main/examples/plugins/formats) | 解析文件格式、Wiki 页面类型 |
| [`guardkit`](https://github.com/lejunyang/omem/tree/main/examples/plugins/guardkit) | 处理材料：过滤、打码、贴标签 |
| [`localnotice`](https://github.com/lejunyang/omem/tree/main/examples/plugins/localnotice) | 通知出口、把回答交回来 |
| [`acmeauth`](https://github.com/lejunyang/omem/tree/main/examples/plugins/acmeauth) | 统一凭据，供给命令行和 AI 后端 |
| [`ghdelivery`](https://github.com/lejunyang/omem/tree/main/examples/plugins/ghdelivery) | 不带代码的场景包 |

它们都能直接装，例如 `omem plugin install examples/plugins/stagekit`（在 omem 仓库目录里运行）。
