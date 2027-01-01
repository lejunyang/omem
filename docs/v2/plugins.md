# 插件：带页面、档案和工具的一整套能力

有些场景要的不是一问一答，而是一组题、一张表、一块屏幕：出一批题、本人一次提交、AI 看结果再出下一批，过程里记下水平和薄弱点。机器人只适合一条一条地说，这类强交互放在网页里做，由插件提供。

插件把一个场景需要的东西打成一个包：空间结构、Agent 档案、技能、规则、MCP 服务、工具、数据和独立页面，也可以接入聊天渠道。宿主负责加载、权限、存储和转发；理解和出题交给插件里的档案。第一个内置插件是英语学习（`plugins/english`）。

## 目录

```
plugins/<id>/
  plugin.yaml          清单
  agents/<名>.md        Agent 档案（格式同 library/_agents），对外名字是 <id>-<名>
  skills/<名>/SKILL.md  技能，启动时补进 library/_skills；内置或已信任插件刷新自己播种、没被改过的副本
  rules/<名>.yaml       任务规则（首次启用时导入，默认停用）
  server.ts            服务端代码：工具、内容块、判分（数据目录里也可以是 server.js / server.mjs，或清单 server 指定的构建产物）
  web/                 页面：内置插件放源码，构建到 web/dist/plugins/<id>/；数据目录里的插件放构建好的文件（或手写的 HTML）
  其他文件              服务的程序（清单 services 里的命令在插件目录里运行）
```

插件 SDK 不在 `plugins/` 里，它不是插件：`packages/plugin-sdk`（`@omem-ai/plugin-sdk`，pnpm workspace 里的一个包）。`client.ts` 是页面和外壳之间的桥，`blocks.ts` 画表单和图表，`service.mjs` 是服务端的 HTTP / WebSocket 帮助模块。内置插件的页面 `import { connect } from "@omem-ai/plugin-sdk"`（仓库里是指向源码的 Vite 别名；npm 上发布同名的包，带构建好的 `dist/` 和类型，给在 omem 仓库之外写插件页面的人用），数据目录里手写 HTML 的页面用构建好的 `/plugins/_sdk/omem.js`。

独立的内置插件放在仓库的 `plugins/`。模块自带的档案和技能也可以放在模块的 `plugin/`，由清单的 `plugin` 和 `pluginDir` 指定名称和目录。本人自己的插件（包括接内部系统的）放数据目录 `<数据目录>/plugins/<id>/`，不进仓库。没有自己页面的插件用外壳的默认页（会话、回复、通用内容块）。和内置插件同 id 的不加载。

### 信任

数据目录里的插件带代码（`server.*` 或 `services`）或命令 MCP 时，代码以本人的身份运行，所以**本人确认之前一行都不运行**：清单、档案、技能和页面照常可用，工具、内容块和服务不注册、不启动。设置 → 插件的卡片正面只有图标、名字、一句说明、来源（内置 / 开发中 / npm · 版本）、启用开关和一行“带来什么”的计数，要本人处理的事（等信任、代码改过、回调还没有密钥、最近一次投递失败、MCP 还要填的值）放在一块醒目的提示里并带按钮；工具（标出会写入的）、它的 Agent 还能用的宿主工具、权限、档案、技能、目录、服务的命令和回调收在“详情”里。“信任并运行”后立即加载，不用重启。

确认的是代码此刻的样子：清单加上插件目录里除 `web/`、`agents/`、`skills/`、`node_modules/` 以外的所有文件的哈希（超过 50 MB 的文件按大小和修改时间算），存在本机的 `secrets/plugin-trust.json`（不随多设备同步，每台机器各自确认）。代码改过，状态变成“代码改过，需要重新确认”，重启后不再加载。撤销信任时它的工具马上注销、服务停止。`omem plugin link` 链接的开发目录例外：信任按目录记，见“开发中的插件”。本人可以对已信任的插件打开**永久信任**（设置 → 插件 卡片上的开关，或 `POST /api/plugins/:id/trust` 带 `permanent: true`）：之后它的代码、凭据声明、后端和权限声明怎么变都直接按信任时选的方式运行，不再确认；链接的插件只认信任时的目录；再次信任（比如换运行方式）不丢这个选择；开关和关掉都写 `audit_events`。只对本人自己维护的插件这样做。

数据目录里的代码用 `api.z`（宿主的 zod），服务用 `OMEM_SERVICE_SDK` 指向的帮助模块。装进来的插件可以带自己的依赖（安装时装进它目录的 `node_modules`），本人手放的插件不能 `import` 宿主没有的包。

### 插件登记凭据

`api.credential`（SDK `credential.ts`）用 `login(ctx, show)` 登记一种授权，声明 `provides.backends`、命令行安装和状态目录，以及第二期才使用的只读、资源和失败匹配。清单要写 `permissions.credential: true`，选择“在 omem 里运行”。可运行的离线示例见 [acmeauth](../../examples/plugins/acmeauth/README.md)。一种凭据供给多个后端，旧 `api.agentLogin` 保持原样。

登录及续签成功后宿主调用 `provide`，秘密按人存入密钥库，不进持有表和返回值。成员在后端账号页检查供给的登录时，宿主读取这份持有，有 `check` 就执行。单个后端的退出请求返回 409 并列出供给范围。退出整份凭据后，宿主清理它独占的供给文件。本人只调用 `check`，HOME 是本机的主目录；成员 HOME 是他的账号目录。安装目录只读，状态目录相对 HOME，路径受现有沙箱限制。命令的登录目录写在 `state`，登录文件（如 `.acme/auth.json`）写在 `stateFiles`：宿主在成员账号目录里预建 `state` 的目录，对 `stateFiles` 只建它所在的目录，文件由工具或插件的 `provide` 写出，存在后才挂进成员的命令。两者都算这份登录的路径，一样遮住、出借和清理。2026-12-10 之前文件也被建成了空目录，宿主准备账号目录时会删掉声明为文件、实际是空目录的位置。凭据插件链接开发目录也校验代码指纹，改声明或回调需重新确认。详见 [凭据](kernel/credentials.md)。

`check` 返回 `missing` 时停止使用这份登录，但保留供给文件的归属。成员或本人代办退出整份凭据时，即使插件已停用或撤销信任，宿主也按保存的声明清理本地文件和秘密，不再运行该插件的回调。

用 `provides.commands[].describe(call, ctx)` 声明稳定的操作键和远端影响。返回 `{ op, effect: "read" | "write" | "unknown", lendable?, label?, why? }` 或 `null`。回调在 omem 进程中使用本人的只读凭据上下文，超时为 3 秒。宿主把本人的认定与插件描述合并为 `call.described`，供 `judge`、`readOnlyCall` 和 `outcome` 读取。只有有效描述才会附上这个字段。

`judge` 返回 `action: "approve", askEffect: true` 时，只在本人的审批卡上询问有效操作键的未知性质。认定对所有调用者共用，审批授权按人和操作规则生效，原有 `remember` 仍写入被判定人的插件设置。键名、长度和回退顺序见[命令判定](kernel/command-gate.md#凭据插件的命令判定)。

凭据声明存在 `credential_kinds` 里。插件的凭据这一刻没有登记上（新代码加载失败、改动后等待重新信任、插件停用）时，宿主仍按存下的声明把它的 `state` 和 `stateFiles` 对所有沙箱遮住：闸门随插件一起没了，不能让本人的登录直接露给每一轮。只有本人删掉插件（`omem plugin remove`、取消链接、插件页删除）才放开（`kv` 里记 `credential-retired:<插件>`）；插件再登记凭据时撤掉这条记录。

插件自带后端的登录目录只需在后端的 `account.owns` 中声明，不必再写进命令的 `state`。宿主在成员登录和续签时累计保存后端 ID、命令名和路径。重新登记同一种凭据会更新供给声明；成员在新范围内成功供给后才能使用新增后端。其他持有共用的目录留到最后一份退出。即使插件已经卸载，宿主也能按持有记录清理独占路径。

### 隔离运行

信任时选运行方式，默认**隔离运行**（`src/kernel/modules/plugins/services/sandbox.ts`、`sandbox-runner.ts`）：

- **进程与权限**：插件代码在单独的 Node 进程里运行，启用 Node 的权限模型。它只能读自己的目录和 omem 的包、读写 `<数据目录>/plugin-data/<id>/`，读不到 `secrets/`、配置、数据库和本人的其他文件，也不能启动子进程。网络不受限制，进程的环境变量里也没有 omem 的令牌和密钥。
- **工具与平台包**：它的工具和平台包的读取器在 omem 里注册成代理，调用时转给它的进程。参数由插件自己的 zod 定义检查，宿主列工具时用它给出的 JSON Schema。
- **宿主代办的事**：要读平台（`ctx.connection(...).fetch`）、读写插件记录（`ctx.store`）、存材料（`ctx.saveSource`）、设盯着（`ctx.watches`）、启动服务时，进程向 omem 发请求。omem 按**正在进行的那次调用**的人和空间回答，不认插件自己报的身份。令牌由 omem 加在请求上，插件拿不到。
- 调用 `ctx.store`、`ctx.watches` 的方法以及 `ctx.saveSource` 时要写 `await`，在 omem 进程里运行时也一样。`ctx.settings()` 仍当场返回。打开了处理材料的插件以后，`ctx.saveSource` 被别的插件拦下时会抛错。
- `ctx.materialSources`、`ctx.block`、`ctx.setBlockResult`、`ctx.present`、`ctx.needAccess` 只在 omem 进程里可用。2026-12-26 以前直接取返回值的插件升级前要补上 `await`。`ctx.credential(id)` 也只在进程内可用，仍当场返回。
- **不能做的**：内容块（`api.block`）和放块的插槽（`api.slot`）、新的连接器（`api.connector`、`api.appConfig`）、鉴权方式（`api.authenticator`）、AI 账号的登录方式（`api.agentLogin`）、凭据（`api.credential`，需要读写成员账号目录）、聊天渠道（`api.channel`）都需要代码在 omem 里运行。用到它们的插件在设置页选“在 omem 里运行…”，确认框会说明后果。

**在 omem 里运行**：代码以 omem 的全部权限运行，只适合你自己写的或逐行看过的插件。运行方式记在 `secrets/plugin-trust.json` 的 `mode` 里；以前信任过的插件按原来的方式在 omem 里运行。代码注册了清单没声明的东西，或者没能启动，信任会被撤回。

### 启用与停用

在 设置 → 插件 里切换“启用”立即生效，内置插件也能关。命令行 `omem plugin enable|disable <id>` 只改配置 `plugins.disabled`，运行中的 omem 要重启才生效。

- 停用后注销工具、内容块、连接器和平台包，停止运行中和正在启动的服务，收起档案、页面和侧栏入口。停用前若保存设置或归还设备失败，插件保持启用，可以重试。
- 重新启用或隔离进程退出后自动重启时，按原有信任方式重新检查代码。需要重新确认的插件只加载静态内容。
- 从设置页启用失败，插件仍保持停用。宿主撤回这次登记的扩展，停掉隔离进程。修好问题后可以再次启用。

### 第三方插件

**来源**：

- npm 包：`npm:包名@版本`，或直接写包名。npm 包有版本号和完整性校验，也能带依赖，是推荐的发布方式。
- 本地目录：`omem plugin install ./plugins-out/example`，安装时复制整个目录，不建立链接；带符号链接的本地包会被拒绝。
- GitHub：`github:owner/repo#tag`，也可以写提交 hash。必须指定 tag 或提交，因为分支会在信任之后改变。

在设置 → 插件 → 安装插件里填写，或者用命令行 `omem plugin install <来源>`。安装器（`src/kernel/modules/plugins/install.ts`）的做法：

1. 下载并解包，npm 包用 `npm pack`，GitHub 来源从 codeload 下载 tar.gz。
2. 检查包里的 `plugin.yaml`。
3. 拒绝和内置插件重名的 id；数据目录里有同名的、你自己放的插件，或这个 id 正链接着开发目录（见下一节）时，也拒绝，不覆盖。
4. 包是源码时先构建，见下面的“从源码构建”。
5. 有依赖、但包里没带 `node_modules` 时，执行 `npm install --omit=dev --ignore-scripts`。
6. 放进 `<数据目录>/plugins/<id>/`，来源和版本记在 `.omem-install.json`。

**安全**：没有本人确认，安装过程不运行包里的任何脚本。装好后，带代码的插件和手放的一样，要本人确认信任才运行。

**从源码构建**（2026-11-16）：包的 `package.json` 有 `build` 脚本，而清单指向的入口文件还不存在时，算作源码。入口文件包括清单的 `server`（例如 `server: dist/server.js`，构建产物不在顶层时用它指定服务端文件）和服务命令里的脚本（`args` 里第一个 `.js` / `.mjs` / `.cjs` / `.ts` 相对路径）。安装器先不运行任何东西，只列出要运行的命令：

- 有 `dependencies` 或 `devDependencies`、包里没带 `node_modules` 时装依赖：有 `package-lock.json` 用 `npm ci --ignore-scripts --no-audit --no-fund`，没有用 `npm install --ignore-scripts --no-audit --no-fund --no-package-lock`。依赖自己的安装脚本不运行。
- `npm run build`，同时列出它会运行的包脚本（`prebuild`、`build`、`postbuild` 的原文）。

命令行 `omem plugin install` 打出这些命令，在终端里问“运行这些命令并安装？”，默认否；没有终端时不运行也不安装。设置页的安装和更新先收到 `{ build: 计划 }`，弹窗列出同样的内容，本人点“构建并安装”后带上计划的 `key` 再请求一次。`key` 由来源、命令和 `package.json` 原文算出：包在两次请求之间变了（比如 npm 上出了新版本、脚本改了），`key` 对不上，要重新确认。

确认后，命令在解开的临时目录里逐条运行（不是本人的源码目录）：独立的子进程，工作目录就是这个临时目录，环境变量去掉 omem 的令牌、密钥和 `OMEM_` 开头的变量，全部命令共十分钟，超时连同子进程一起停掉。输出写进 `<数据目录>/logs/plugin-builds/<id>.log`（每次覆盖），失败时报出退出码、最后几行和日志位置，什么都不装。构建完再检查入口文件，还缺就报错。之后照常放进 `plugins/<id>/`，带代码的等本人在设置 → 插件里信任；开发依赖留在它的 `node_modules` 里（信任的哈希不算 `node_modules`）。

### 开发中的插件（plugin link）

写插件时用 `omem plugin link <目录>`（`src/kernel/modules/plugins/catalog/links.ts`）：omem 直接读这个目录，不复制。

- **只链接本机目录**：只有命令行能链接，没有链接的 HTTP 接口；网络共享路径（`\\服务器\…`、`//服务器/…`）和网址拒绝；目录里要有 `plugin.yaml`。和内置插件、数据目录 `plugins/` 里已有的插件同 id 时拒绝；同一个 id 改链到另一个目录时，旧目录的信任作废。
- **信任按目录记**：带代码的照样要在设置 → 插件里信任一次，`secrets/plugin-trust.json` 里记的是这个目录（`dir`），不是代码哈希，所以之后改代码不用再确认。换了目录或复制到别处的同样代码不算已信任。
- **改了就生效**：运行中的服务盯着链接的目录（`links.ts` 的 `watchTree`：Linux 上每个子目录一个 `fs.watch`，新建的随时补上，因为 Node 在 Linux 上的递归监听在机器忙时会漏掉改动；其他系统用系统自带的递归监听；系统给不了监听时，比如 inotify 实例被别的程序用完，改为每秒看一遍文件的大小和修改时间），文件变了停 0.3 秒再按已安装插件更新时的方式重新加载：卸下旧的工具、块、插槽和服务，重新读清单、档案和代码，发一个 `plugin` 事件让页面刷新插槽。`web/`、`node_modules/`、`.git/` 的变化不触发（页面每次请求都从目录里读）。技能和其他插件一样：缺的补上，信任着的时候自己播种、没被改过的副本跟着新版刷新。在 omem 里运行时，入口文件和它从插件目录里引用的文件（直接或间接，`node_modules/` 除外）一起按新的版本号重新导入（`src/kernel/modules/plugins/fresh-import.ts`，Node 的同线程解析钩子），所以改了 `src/` 下的文件也不用重启 omem；插件目录里 `node_modules/` 的依赖保持原来的，换了依赖要重启。隔离运行每次是新进程。给成员登记凭据的插件（`permissions.credential`）即使是链接的目录，代码每改一次也要本人重新确认信任。
- **链接和取消**：服务也盯着链接清单（`<数据目录>/plugins/.links.json`），命令行的 `link` / `unlink` 不用重启就生效；服务没在运行时下次启动加载。`omem plugin unlink <id>`、`omem plugin remove <id>` 或设置页的“去掉链接”只去掉链接和对应的信任，不动目录里的文件。设置页给链接的插件标“开发中”，目录写在详情的“来源”里。
- **不随设备同步**：链接清单在本机的 `plugins/` 下，信任在 `secrets/` 下。拉取只替换数据库、知识库、附件、运行记录和代码仓库，不带走也不覆盖这两处，所以别的设备看不到这台的链接，拉取别的设备的数据也不会去掉这台的链接。插件自己的记录（`plugin_records` 等）和其他插件一样随数据同步。

**更新和删除**：“更新”对 npm 来源取最新版本；GitHub 来源要填新的 tag。代码变了就要重新信任。“删除”只删安装器放进来的目录，插件存下的材料、记忆和插件记录都保留。

**对第三方插件的要求**：

- 包根目录有 `plugin.yaml`，`id` 不和内置插件重名。版本取 `package.json` 的 `version`，没有就取清单的 `version`。
- 带代码的发布编译好的 JS（`server.js` / `server.mjs`），类型只从 `@omem-ai/plugin-sdk` 引入，不 import omem 的源码。
- 在清单的 `permissions` 里声明代码会做的事，信任之前设置页只能显示这些：
  - `write: true`：有会写入的工具；
  - `connectors: [...]`：注册的连接器 id；
  - `platforms: [...]`：平台包挂在哪些连接器上。

  这些声明对数据目录里的插件是强制的：代码注册了没声明的东西，加载时报错，不运行。

```yaml
id: notes
name: 笔记平台
version: 1.0.0
permissions: { write: true, connectors: [notes-api], platforms: [notes-api] }
```

## 清单

```yaml
id: english
name: 英语学习
description: 按场景出题、批量提交、AI 点评，记录水平和薄弱点
space: { id: english, name: 英语学习, kind: learning }   # 不存在就建
spaces:                                                # 可带多个空间，与旧 space 合并
  - { id: english-notes, name: 学习笔记, kind: topic, description: 练习后的笔记, skills: [english-item-writing] }
icon: languages                                         # 导航图标：图标名（web/src/lib/icons.ts），或页面目录里的 .svg
agents: [tutor]                                         # → english-tutor
skills: [english-item-writing]
rules: [oncall-first-look]                              # rules/oncall-first-look.yaml
mcp:
  web-search:
    description: 通用网页搜索
    url: https://search.example/mcp
    headers: [Authorization]                            # 只声明名字；本人在 Agent 页填值
    readOnly: true
  local-tool:
    description: 本机的一个命令
    command: npx
    args: ["-y", "some-mcp-server"]
    env: [API_KEY]
tools: [recall, remember, supersede, notify, create_card, learning_progress]   # 插件档案可用的宿主工具
page: { title: 英语练习 }                                # 出现在导航；没有 web/ 时用默认页
voice: true                                             # 页面可以开语音对话（见“语音”）
settings:                                               # 本人的设置，外壳统一渲染
  - { key: quizSize, label: 每组题数, type: select, options: ["6", "8", "10", "12"], default: "8" }
  - { key: dailyGoal, label: 每天目标题数, type: number, min: 5, max: 300, default: 30 }
  - { key: authValue, label: 鉴权值, type: text, secret: true }
```

字符串设置可标 `secret: true`（默认值须为空）。

- **本机保管**：密钥按插件和用户保存在 `secrets/plugin-settings.json`，沿用 API key 文件的目录权限 0700、文件权限 0600。不进入配置、普通设置记录或场景包，写入立即使已知密钥遮盖缓存失效。
- **接口与插件**：`GET` / `PUT /api/plugins/:id/settings` 的 `values` 对密钥只返回 `{ set: true/false }`。保存时不传表示不变，空串表示清除；插件的 `api.settings()` / `ctx.settings()` 和隔离进程仍读取真实值。
- **密码表单**：已填时提示“已填，留空不改”，清除按钮发送空串。

- `spaces` 每项含 `id`、`name`、`kind`、`description`，`kind` 可用 `project` / `learning` / `topic`（默认 `topic`），`description` 默认空。可选 `skills` 指向本包 `skills` 列出的技能，挂载在空间的 `settings.skills`。原有 `space` 仍可用，也计入本包；它仍是档案没有写 `space` 时的默认空间，`spaces` 列表不隐式指定默认空间。
- 两种空间声明共用 id 检查：须是规范化后的 id（最长 80 字符，不以下划线开头、不用路径）；重复 id、包外技能都在读清单时拒绝。空间声明与相邻的清单对象一样忽略未知字段，未声明字段不会参与创建。启用时按清单顺序创建（旧 `space` 在 `spaces` 列表之前），按 id 判断是否已存在；已有空间的全部字段均不改动，详情显示“已有同名空间，没有改动”，新建的显示“已创建”。空间本身没有插件来源字段，创建结果保存在插件的安装记录中；停用和卸载都不删除空间。
- 插件档案能用的工具 = 清单 `tools` + 插件自己注册的工具 + 通用插件工具（`plugin_query`、`plugin_put`，以及提问和展示用的 `ask_user`、`wait_answer`、`show`）。档案 frontmatter 里写的 `tools` 只能在这个范围内选，超出的忽略并警告。
- 插件档案和普通档案一样出现在 Agent 页，可以 `/as english-tutor`、`run_agent`、挂技能、有专属记忆、由 coach 复盘。本人在 Agent 页改它，就在 `library/_agents/` 存一份自定义版本（带 `plugin` 字段）；删掉自定义版本回到插件自带的版本。
- 导航图标：`icon` 写图标名（`web/src/lib/icons.ts`，设置 → 插件的图标选择里列出的那些），或页面目录里的一个 `.svg`（内置插件放 `web/public/`，数据目录插件放 `web/`），按当前文字颜色画出。本人可以在设置 → 插件里点图标换一个，存在配置的 `plugins.icons`，“用插件自己的图标”恢复。
- 名字带插件前缀：档案 `english-tutor`，工具 `english_quiz`，避免与内置角色、本人的档案和别的插件撞名。宿主不按插件名特判任何逻辑。
- `server`（可选）：数据目录里的服务端文件不在顶层（`server.ts` / `server.js` / `server.mjs`）时写它的相对路径，例如构建产物 `dist/server.js`；写了就算带代码，要信任。不能放在 `web/`、`agents/`、`skills/`、`node_modules/` 里（信任的哈希不算这些目录，改了会看不出来）。从源码安装时据它判断要不要先构建。

## 借用权限

插件清单可选 `loanCapabilities: [{ id, label }]`。凭据命令由 `describe` 返回 `op` 或 `requires: [{ capability, resources? }]`。一个只读工具可声明 `loan`，借用平台连接时检查该项，资源名用连接器 ID。用自己的登录执行时不增加检查。已登记的普通命令无需改插件就能按参数里的关键词匹配。

本人在插件设置里编辑 `plugins.loans[插件 ID]`，保存后生效。普通插件设置仍按人保存，插件拿不到借用规则。规则只收紧现有登录出借、命令允许范围和平台预检。

| 接口 | 用途 |
| --- | --- |
| `GET /api/plugins/:id/loans` | 返回当前策略、命令、只读工具、权限点、角色、可选成员、空间和访客档案 |
| `PUT /api/plugins/:id/loans` | 严格校验策略和引用，整份替换该插件的策略 |
| `POST /api/plugins/:id/loans/preview` | 用草稿、示例文字和模拟资源试算，只返回命中的规则编号、决定和原因 |

`loans/policy.ts` 对每个权限点和资源分别判断。有一项拒绝就不借，其余情况下有一项要求审批就逐次审批。都没命中时按 `fallback` 处理。无策略的旧插件维持原逻辑，声明权限点的插件默认拒绝借用。

成员规则按当前有效身份匹配，空间角色只看指定空间内的成员关系。访客只匹配访客规则。访客档案的查询审批走原来的命令审批，成员的借用审批问登录持有人，每次只批当前调用。执行前再核对现行规则。没有可用的审批入口时不借。

借用检查记入 `plugins.loan.check` 和运行事件，记录匹配的规则序号，不附加参数正文。关键词按各个命令参数、插件声明且宿主实际读到的输入文件、工具参数文本匹配。没有 SQL 解析，也不处理结果的二次传播。

## 规则与 MCP 服务

`rules` 列出的每个文件按 `src/loops/rules/types.ts` 的规则格式保存，例如：

```yaml
# rules/oncall-first-look.yaml
name: 项目 A 初看
description: 项目 A 有需要关注的新消息时通知本人
judge: ai
trigger: { event: message }
actions: [{ type: notify }]
```

- 插件启用时，每个文件只导入一次，始终**停用**，由本人持有；规则页显示“来自插件 <名字>，还没启用”。本人看过条件和动作后再打开。规则动作引用本插件的档案时可以用短名，导入时加插件前缀。
- 已导入的文件名记在插件自己的保留状态中。本人删掉规则后，重启、停用再启用或卸载重装都不重建。同一插件新增的规则文件仍会导入。
- 停用、撤销信任或删除插件都保留规则和来源；本人可在规则页删除。规则已经启用时，停用插件也不会替本人关闭它。

清单的 `flows: [<id>]` 带流程定义（`flows/<id>.yaml`，id 和文件名相同，写法见 docs/v2/loops/flows.md）：

- 启用时每份补进本人的流程清单（`library/_flows`），按普通流程校验。本人已有同 id 的不覆盖，插件详情写“已有同名流程，没有覆盖”；加过的记在插件的保留状态里，本人删掉后不再加回来，同一插件新增的流程仍会加。
- 交给本包档案的阶段（`by: { run: { agent: helper } }`）加上插件前缀，和规则一样。
- 用到的对象类型（如 `github:pull-request`）所在的插件还没启用时先不加，原因写在插件详情；之后任何插件启用或被信任时再试一次（规则同样）。为此插件加载时先跑完所有插件的代码，再补各插件带来的技能、空间、规则和流程。
- 例子：仓库的 `examples/plugins/ghdelivery`（GitHub 需求交付：流程、三个技能、一条对象状态变化规则），`omem plugin install <仓库>/examples/plugins/ghdelivery` 安装，要先启用 GitHub 平台包。

`mcp` 的值只含传输定义和密钥名：网址用 `headers`，命令用 `env`，两者都是字符串列表，不能填写值。启用后通过宿主的 MCP 保存接口加入本人的列表，名字是 `<插件 id>-<短名>`；同名服务已存在时不覆盖。档案 frontmatter 的 `mcpServers: [web-search]` 会解析成带前缀的名字。

**带 `command` 的项必须先信任插件**：即使没有 `server.*`，设置 → 插件 也会要求确认，确认框列出全部 MCP 命令。信任只把定义加入列表，实际启动由使用它的 Agent 后端负责；插件代码选了隔离运行，也不把外部 MCP 命令放进插件沙箱。网址 MCP 不需要代码信任。初次加入的密钥值全空，Agent 页列出每项未填的名字，运行时不传未填的变量或请求头。

插件卡片列出它的档案、技能、规则状态和 MCP 服务；规则链接到规则页，MCP 链接到 Agent 页，并提示“还要填：<名字>”。删除插件会保留 MCP 服务，它们可能已有本人填的密钥。

## 场景包：不带代码的插件

场景包把一类工作的空间结构、档案、技能、规则、流程、MCP 定义、回答方式和目录提纲交给另一个人。设置 → 插件 → **打成场景包**，勾选对象并填 id、名字和说明，完成后显示服务器上写到的目录和遗漏依赖提醒。命令行等价：

```bash
omem plugin pack --id projecta --name "项目 A" --description "项目 A 的处理做法" --space project-a --space project-notes --agents helper --skills project-guide --rules <规则id> --mcp web-search --answers templates/weekly --outlines project-a
omem plugin pack --id projecta --name "项目 A" --skills project-guide --out ./projecta-pack
omem plugin install ./projecta-pack
```

- 默认写到 `<数据目录>/plugins-out/<id>/`，`--out` 可改；拒绝已有目录，不能写进仓库或正在使用的 `<数据目录>/plugins/`，经过目录链接也一样。
- `--space <id>` 可重复；网页用同一打包表单勾选空间。只导出 id、名称、类型、说明、同时选中的技能挂载；不导出空间设置的其他字段、材料、页面、记忆、成员、仓库路径或会话 id，也不读取空间正文。个人、代码仓库和临时工作区不能打包。未选中的挂载技能，以及规则或档案引用的未选空间，逐项提示名称和 id，方便补选。
- 档案写到 `agents/<名>.md`，技能复制完整目录（包括 `references/`、脚本和其他资源），规则写到 `rules/` 并列进清单，导出时也停用；流程（`--flows`）原样写到 `flows/`，阶段用到的技能、档案没打包和用到插件对象类型时逐项提醒。档案引用的技能和 MCP 未被选中时逐项提醒。
- 回答方式和目录提纲按目录认，不写进清单：
  - `--answers audiences/<id>,templates/<id>` 只能选知识库里改过或新增的那份，原样写到 `answers/`。装上时逐份写进知识库，同名文件已经在的保留原来的；和内置同名的会盖过内置。
  - `--outlines <空间id>` 把空间现在的栏目写成 `outlines/<空间名>/`，不带样张。能选的空间和 `--space` 一样。启用后可在“从模板添加栏目”中与其他模板混选。每个选项有来源键和修订。重名时名字后面带场景包 id。
  - 本人删掉的回答方式不再补回来，更新场景包不覆盖已经写进知识库的。卸载时拿掉没改过的那些，提纲选项消失，已经套用到空间的栏目不动。停用插件只收起提纲选项。
  - 格式不对的文件在安装结果和插件详情里写明原因，不写入、不列出。
- MCP **始终不导出变量或请求头的值**。旧档案内嵌的 MCP 会转成清单项，密钥只留名字，命令同样等待信任；档案原有的 `plugin` 归属去掉，由安装后的新包决定。
- 写入前扫描全部复制的文本：本人的已存密钥（包括 MCP 密钥映射中的值）和 macOS、Linux、Windows 用户目录绝对路径，命中按文件和行报告，整个包不写入。CLI 可重复 `--allow <包内相对文件>` 逐文件放行用户目录路径；已存密钥不能放行，要先从文件里拿掉；不会把密钥值印在报告里。命令帮助说明同样的限制。含会话或人员的 id、邮箱的文件照常打包，但在提醒里列出，分享前自己核对。
- 规则打包和导入都经过 `contributions.ts` 的 `portableRule`：带脚本或转发的规则不打包、导入时也不创建（插件详情里写明原因，其余规则照常导入）；完全访问、发到的会话、指定的 AI 去掉，定时规则原本回复到那个会话的改成只告诉本人。规则的 `spaceId` 和 Agent 动作的 `space` 在打包时仅保留本包带的空间，导入时仅保留接收方已有的空间（含本次先创建的），因此规则和空间一起打包后，停用着导入到原来的空间。未带走的空间有名称提醒，装上后可在规则页重新选。
- 插件的档案只能用插件自己带来的 MCP 服务（清单 `mcp` 里的，名字加插件前缀）；写了别的名字会被忽略，本人已有的服务和上面的凭据不会因为装了一个包就被它用上。插件技能目录里的符号链接不复制。
- 为保留 `<id>-<名>` 的约定，档案加前缀后最多 48 字符、MCP 服务最多 40 字符；超长时拒绝写包，需要缩短名字或 id。包不包含后端安装、本人密钥和现有插件的代码，引用这些本机配置的档案需要接收者自行补齐。

`POST /api/plugins/pack` 接受 `id`、`name`、`description`、`spaces`（空间 id 数组）、`agents`、`skills`、`rules`、`flows`、`mcp`、`answers`、`outlines`、`out`、`allow`，列表字段用数组，返回 `{ dir, warnings }`。`GET /api/plugins/pack` 给表单列选择项（含可打包的 `spaces`）。两个接口都只给本人，网页与 CLI 共用打包检查。装到别处后，场景包无代码时不需要信任；带命令 MCP 时仍需先看命令、确认信任。


场景包也可以声明内置预设和接收方需要的能力：

```bash
omem plugin pack --id projecta --name "项目 A" --preset team-development --requires-modules flows,coding --requires-context pages,items
```

- `--preset <id>` 是可选的内置预设 ID；不写时也可单列依赖。两个 `--requires-*` 用逗号分隔并去重。API 对应可选 `presetId`、`requireModules`、`requireContext`。仅接受本版本识别的 ID，不从当前实例复制配置。
- 清单的 `scenario.preset` 只能引用包根下固定的普通文件 `preset.json`，其中只有 `schemaVersion: 1` 和 `presetId`。依赖写在 `scenario.requires.modules`、`scenario.requires.context`。这些新增信息不携带用户、连接、机器路径、设置或密钥；上文档案、技能等旧附件的脱敏规则不变。
- 安装时只报告缺少或未启用的依赖，及可选的内置预设。未知依赖不拦安装；格式非法的场景声明会被拒绝。安装、更新或重启不会应用预设、开启依赖、改变权限或连接。需要应用时，由本人另行走实例的预设预览和确认；没有 `scenario` 的旧包照常安装。

## 服务端代码

`server.ts` 默认导出 `register(api)`：

```ts
export default function register(api: PluginApi) {
  api.tool({ name: "english_snapshot", description, schema, handler: (ctx, args) => … });
  api.block({ kind: "quiz", description, schema, prepare, publicView, grade });
}
```

- `api.tool`：注册工具，名字必须以 `<id>_` 开头；`page: true` 的工具页面也能调。`ctx` 里有本次运行的用户、空间、运行 id，限定在本插件、本用户的存储 `ctx.store`，本人的设置 `ctx.settings()` 和 `ctx.saveSettings(patch)`（保存这次调用的人的几项设置，校验同 设置 → 插件，`null` 恢复默认，返回保存后的值；适合本人在对话里说“把这个加进名单”这类工具，隔离运行的插件同样能用），以及 `ctx.present(kind, data, 会话)`：不经 Agent 直接往本人的某个插件会话里放一个块（题库出题就是这样）。
- `api.block`：注册一种内容块，宿主自动生成同名工具 `<id>_<kind>` 让 Agent 交出这种块（见下）。`display: true` 的块只展示、不用提交；否则要有 `grade`。
- `api.tool` 的 `approval: true`：Agent 每次调用都先等本人批准（问本人的卡片 / 今天页，和 `approvals.tools` 同一套），用于点击、输入这类在机器上动手的工具。
- `api.tool` 的 `writes: { kind, label, field, target? }`：这个工具写出给人看的文字，写之前按回答方式的模板查一遍（[输出检查](kernel/output-check.md)）。`kind` 是 `message`（评论、消息，跟着这次运行选的模板）或 `document`，`field` 是正文的参数名，`target` 是写到哪里的参数名。要同时声明 `write: true`；隔离运行的插件同样能用。
- `api.service(name).ensure()`：启动（如果没在运行）清单里声明的服务，返回 `{ url, token }`；请求带 `authorization: Bearer <token>`。
- `api.object`：平台上带状态的东西（合并请求），可以挂到事项上、被流程阶段等待；`actions` 把本插件的工具声明成对象卡上的按钮，本人点了直接执行，Agent 调同一个工具走审批档位，默认每次先问。单子走哪套流程、现在在哪几个阶段见下文“外部系统的单子”。写法和约束见 docs/v2/loops/flows.md 第 8 节和文末，SDK 类型见 `packages/plugin-sdk/README.md`。
- `api.hook({ name, label?, handle(ctx, req) })`：外部平台有变化时主动叫醒 omem，不用一直轮询，见下文“回调”。
- 内置插件的 `server.ts` 随 `tsc` 编译到 `dist/plugins/<id>/server.js`，类型只从 `src/kernel/modules/plugins/types.ts` 引入。

### 连接器：以用的人的身份调一个平台

插件可以带一个让人连接的平台（docs/v2/kernel/multi-user.md 的“插件扩展”）。公司内部系统的连接器只能这样放在数据目录的插件里，不进仓库。

```ts
api.connector({
  id: "notes-api", label: "笔记平台", channel: "notes", apiBase: "https://api.notes.example/v1",
  unavailable: (app) => null,                       // 不能用时返回原因（没配应用、缺密钥）
  authorizeUrl: (app, { state, challenge, redirectUri, scopes }) => "https://…/authorize?…",
  exchange: async (app, { code, verifier, redirectUri }) => ({ accessToken, refreshToken, expiresIn, scope }),
  whoami: async (app, tokens) => ({ externalId, name }), // 服务端拿令牌查，不信浏览器
  refresh: async (app, refreshToken) => ({ accessToken, refreshToken, expiresIn }),
  features: [{ id: "read", label: "读笔记", description: "读你的笔记", scopes: ["notes.read"] }],
});
api.tool({ name: "notes_recent", description, schema, handler: async (ctx) => {
  const c = await ctx.connection("notes-api");     // 这次用的人自己的连接；没连接时是 null
  if (!c) return "请先在 omem 的账号页连接笔记平台";
  return await (await c.fetch("/notes?limit=10")).text();
} });
```

- 连接器 id 要以 `<插件 id>-` 开头；插件的代码卸载（撤销信任）时一起注销。
- 账号页“已连接的应用”列出它，按功能一项项授权；令牌由宿主保管（`secrets/vault.db`），快过期时刷新。
- `refresh` 在平台拒绝刷新令牌（吊销、过期、用过）时抛一个带 `grantRejected: true` 的错误，宿主才把连接标为“需要重新授权”并通知那个人；别的失败（网络、平台出错）当作暂时的，下次用到时再刷新。
- `ctx.connection(provider).fetch` 只能请求 `apiBase` 下的地址，宿主带上令牌，插件拿不到令牌本身。
- 清单里写 `connectors: [{ provider: notes-api, features: [read] }]`，没连接或缺功能时插件页顶上提示去账号页连接。
- 想让人用它登录，把它的 id 加进 `auth.providers`（设置 → 成员）。
- 只用来读的平台写 `identity: false`：只存令牌，不登录、不绑定、不记身份。用 key 或账号密码连接的写 `credentials: { fields, verify }`，不用授权流程的三个函数。

### 鉴权方式：认组织自己的凭据

命令行和 MCP 连远程 omem 时（docs/v2/app/remote-clients.md），除了 omem 发的 API 令牌，还可以带组织自己的凭据（比如内部登录体系签发的 JWT，用 `OMEM_AUTH_CMD` 从内部命令行取）。认它的办法写在数据目录的插件里，不进仓库：

```ts
api.authenticator({
  id: "acme-sso", label: "公司统一登录",              // id 以 <插件 id>- 开头，也是 identities 的 channel
  claims: (token) => token.startsWith("eyJ"),        // 只看形状，不发请求
  verify: async (token) => {                          // 验签名和有效期；不是有效凭据返回 null
    const c = await checkWithOrgKeys(token);          // 插件自己的验证
    return c ? { externalId: c.sub, name: c.name, email: c.email, emailVerified: true, expiresAt: c.exp * 1000 } : null;
  },
});
```

- 清单里声明 `permissions: { authenticators: [acme-sso] }`；只能在 omem 进程里运行（设置 → 插件 选“在 omem 里运行”）。
- 宿主只认 `Authorization: Bearer`，按凭据的哈希记住结果到 `expiresAt`（最多 10 分钟），不保存凭据本身。
- 认出的身份先按 `identities` 找账号，再按 `emailVerified` 的邮箱认领预建账号，都没有时按 `auth.signup[<id>]` 处理（默认等批准，命令行会收到“等 omem 的主人批准”）。

### AI 账号的登录方式：让成员用组织的身份登录某个后端

成员用自己的 AI 账号（[agent-accounts.md](kernel/agent-accounts.md)）时，有的后端在公司环境里不走它自己的登录，而是用组织统一身份换来的凭据。插件给这个后端注册一个登录方式，凭据怎么换、写成什么格式由插件决定：

```ts
import type { AgentLoginDef } from "@omem-ai/plugin-sdk";   // 只有类型；数据目录里的插件不用装

const login: AgentLoginDef = {
  backend: "traex", id: "sso", label: "用示例公司账号登录",       // id 在插件内唯一，全名 <插件 id>:<id>
  async login(ctx) {                                            // ctx: userId、home、env、secret、settings、signal、show
    const device = await startDeviceFlow(ctx.signal);           // 插件自己的授权（设备码或网页）
    ctx.show({ url: device.url, code: device.code });           // 宿主显示在页面上，也用机器人发到他的飞书私聊
    const t = await waitForTokens(device, ctx.signal);
    await writeCredentials(ctx.env.TRAE_HOME, t);               // 写到 env 指的位置（他的账号目录里）
    await ctx.secret.set(t.refreshToken);                       // 宿主按人保存的一份秘密，不进账号目录
    return { user: t.user, expiresAt: t.expiresAt };
  },
  async refresh(ctx) {                                          // 可选：到期前 10 分钟调用，也可以由“检查”触发
    const t = await renew(await ctx.secret.get(), ctx.signal);
    if (!t) return null;                                        // null：续不了，这个人要重新登录
    await writeCredentials(ctx.env.TRAE_HOME, t);
    return { expiresAt: t.expiresAt };
  },
  async logout(ctx) { await revoke(await ctx.secret.get()); },  // 可选：退出时清理；之后宿主删目录
};
api.agentLogin(login);
```

- 清单里声明 `permissions: { agentLogin: [traex] }`（它要往成员的账号目录写凭据，设置 → 插件 的权限说明里会列出）；后端必须是能按人登录的（Agent 目录里带 `account` 的，或本人自己写了 `account` 的后端）。
- 只能在 omem 进程里运行：隔离运行的插件调用 `api.agentLogin` 会出错，撤销信任或停用时登录方式一起消失。`login`、`refresh`、`logout` 都在 omem 进程里调用，不进沙箱。
- `ctx.env` 是 Agent 目录里 `account.env` 按这个人的账号目录展开后的变量；`ctx.home` 是账号目录本身。`ctx.secret` 存在 `secrets/vault.db`（提供方 `agent:<后端>:<插件 id>:<id>`），不在“已连接的应用”里出现，这个人退出或被停用时删除。
- 登录 11 分钟没完成、60 秒内没调用 `show` 也没完成时，宿主取消（`ctx.signal`）。`show` 只接受 http(s) 链接。
- 续签：按 `expiresAt` 提前 10 分钟（最短 1 分钟一次）调用 `refresh`，时间记在库里，重启后照常；返回 null 或抛错时登录态改成“登录过期”并通知这个人，账号目录留着。没有 `refresh` 时到 `expiresAt` 直接算过期。
- “我的 AI 账号”里一个后端同时列出它自己的登录方式和插件提供的，成员选一个；登录态记下是用哪种方式登录的。
- 插件自己的配置（应用标识、站点、接口地址这类）写成清单的 `settings`，本人在 设置 → 插件 里填；`login`、`refresh`、`logout` 从 `ctx.settings` 读到本人填的值。登录方式以外的代码（鉴权方式的 `verify` 等）用 `api.settings()` 读，每次用时读，改了不用重新加载；只有在 omem 里运行的插件有 `api.settings()`，隔离运行的在工具的 `ctx.settings()` 里读。
- 主人要填的应用配置写 `appFields`（client id、secret、站点），在设置 → 采集 → 其他平台里填，存在 `secrets/connector-apps.json`，插件用 `api.appConfig(id)` 读；接口地址依赖它时 `apiBase` 写成函数。令牌不是 Bearer 时用 `sign(app, { url, headers }, secret)` 放进请求头或 query。插件自己发的请求（换令牌、查账号）用 `api.fetch`。
- 工具写 `whenConnected: true`：只在这次运行的人连了本插件的某个连接器（`<插件 id>-…`）时给出。
- 工具写 `members: true`：数据目录插件的工具默认只给本人；标了它的成员也能调，按调用者运行（他的设置、存储和连接），插件自己保证只动调用者的东西（比如成员在对话里改自己的设置）。
- 工具写 `group: "<插件 id>-<用途>"`：进这个分组，不写就进和插件同名的组。角色用 `group:<id>` 按用途拿工具；分组不能占已经有别的工具的组。
- 工具写 `rung: "ask"` 或 `"report"`：第一次见到时放到这一档（每次问 / 做完告诉），只种一次，之后以本人在 设置 → 安全 → 工具审批 改的为准。
- 工具里权限不够时调 `ctx.needAccess({ provider, features?, scopes?, reason, link? })`，把返回的话当错误交给模型：宿主给这个人发补授权的通知，授权回来后原会话接着做；`link` 是平台自己的页面（组织审批之类），只发通知不等。隔离进程里没有它。
- `ctx.runAs()`：在本人的、能以成员身份运行的规则运行里，返回能换成谁（列过或问过的人、各自状态、`act_as` 认不认、主机器人应用下的飞书 open_id）、现在换成了谁、是不是为成员做（`forMember`）；其他调用返回 null。为成员做的规则 `act_as` 之后，工具看到的 `ctx.userId` 就是那位成员。
- 工具里 `ctx.saveSource({ uri, title, text, space? })` 存材料：`uri` 写 `平台:编号`，同一个 uri 再存是更新，也作 origin_key。
- 工具里 `ctx.saveArtifact({ name, data, caption? })` 存图片或二进制（`data` 是 `Uint8Array`，单个 20 MB）：这次调用属于一次运行时存成运行产物（返回 `af…` 和带 key 的地址），没有运行时存成调用者的存储文件（`file:<名字>`、`/api/files/<名字>`）；`path` 是本机路径，给能读图的 Agent。Figma 的 `figma_render` 是例子。
- `ctx.connection(provider)` 返回的连接带 `shared` 时，是别人共享给调用者的（平台包声明了 `shareable`，见 docs/v2/adapters/connectors.md“共享给成员”）：平台上显示的是连接主人的名字，代他写的内容要注明是谁让写的。
- 内置的 `connect` 插件就是这样接入几百个平台的，见 docs/v2/adapters/connectors.md。

### 平台包：给已连接的平台加读取能力

```ts
api.platform({
  provider: "connect-figma",                     // 在哪个连接器上（目录里的或别的插件的）
  features: [{ id: "design", label: "读设计稿", description, scopes: ["file_content:read"] }],
  syncMinutes: 120,
  guide: "file 的 id 是文件链接里 /design/ 后面那段",
  readers: [
    { kind: "file", label: "设计文件", id: "文件 key", read: async (c, id) => ({ id, title, text, url, updatedAt }) },
    { kind: "project", label: "项目", id: "项目 id", changes: async (c, id, cursor) => ({ items: [{ kind: "file", id, cursor }], cursor }) },
  ],
});
```

- `features` 替换连接器原来的功能，各自申请自己的 scope。
- `read` 把一项读成 Markdown。`changes` 列出容器里 `cursor` 之后改过的东西，按时间从旧到新，每项最好带上自己的位置；可以带 `gone`（容器不再装着的东西，框架把盯着的空间里对应的材料标成删除）。交出的一项本身是容器时，框架按它现在装着的逐项读。`c` 是这次用的人的连接（`ctx.connection` 的同一个对象）。
- 用户通过 `connect_read`、`connect_watch` 使用这些读取器，宿主负责定时同步和写材料（docs/v2/adapters/connectors.md）。
- `api.text.html(html)` 把 HTML 转成 Markdown。

### 外部系统的单子：流程、事实、成批读

需求系统、发布系统这类单子，`api.object` 除了状态还能交五样（类型在 `packages/plugin-sdk/objects.ts`，团队怎么用见 docs/v2/loops/team-tracking.md）：

| 声明 | 给什么 | 宿主怎么用 |
| --- | --- | --- |
| `workflow(ctx, key)` | 这张单子走的流程：`{ id, label, stages: [{ id, label, group? }] }`，每张可以不同 | 原样存、原样显示；`group` 是看板默认的分列 |
| `read` 返回值里的 `facts` | `stages`（现在在哪几个阶段，**可以同时几个**，各带 `since`、`owners`、`due`）、`people`、`dueAt`、`releaseAt`、`blockers`、`chats`、`links` | 原样存；阶段、负责人、截止变了写进事项和它上级线的时间线，算作进展。`links` 每次给全：写了 `waits: true` 的，是这张要等它先做完，两张都订阅进来时照着连成先后关系；种类没有插件登记的（合并请求），用 `label` 写它叫什么，没给就显示“关联” |
| `follows` | 关联的单子里往下跟哪几种：`["build", "release"]`，别的插件的写全名 `github:pull-request` | 团队空间里，`links` 中这几种自动挂到同一件事项上去读，见下 |
| `assess(ctx, facts)` 和 `signals` | 这张单子现在要提醒什么。`signals` 先声明会给哪几种（`{ late: "延期" }`），`assess` 返回现在有的：`[{ id, label?, detail?, people?, since?, evidence?, tone? }]`，空数组就是没有 | 显示在需求上，写明是哪个插件给的；团队能按 `id` 关掉某一种 |
| `readMany(ctx, keys)` | 一批 `{ key, state }` 或 `{ key, error }`，一次最多 50 个、60 秒 | 轮询时用它，没声明就逐个 `read` |

- **宿主不解释这些内容**，只认 `final`：结束了没有。没给 `workflow` 就按状态文字显示。时间写 ISO 日期，或带时区的日期时间。
- **`workflow` 每次读完都会问一遍**，插件按流程种类自己缓存，不要按单子查。
- **多久读一次**：定时 `object-poll` 每 5 分钟一次，挑各种对象到了自己间隔的（`poll.minutes`，不写是 15 分钟）。一个空间一轮最多 200 个，互不等待；到 `final` 的不读。
- **读不到**：失败按 5、15、60 分钟退避，状态不动。连着两次失败，或者用来读的登录断了，对象标“读不到”，并留着最后读到的时间。
- **用谁的登录**：默认是事项主人的。团队订阅导入来的那张单子，和它自己在 `facts.links` 里关联的单子，用订阅上写明的那个人的（见“把平台条目同步成事项”）；成员手动挂上的别的单子仍用事项主人的。跟着 `follows` 自动挂上的，和带它来的那张用同一个人的。`ctx.connection(provider)` 取平台连接，`ctx.credential(id)` 取本插件用 `api.credential` 登记的登录（只读，只在 omem 进程里运行时有），取不到就抛错说明。

`follows` 只写往下的方向：需求单写开发单和发布单，开发单写发布单，发布单里列着的需求单不写。写反了，挂着这张发布单的事项会把它带的需求单全挂上。宿主最多往下跟两层、一件事项最多 20 张，走过的种类不回头。不写就只显示、不跟。

- `links` 每次读都要给全。少给一张就当作不再关联，会把它撤下；一张都没有给空数组。这次没查到的，不要写 `links`，宿主留着上次的，单子别的内容照常更新。
- 跟着来的单子让每轮要读的多几倍，种类多半要写 `readMany`。
- 两种单子都会报同一种提醒时用同一个 `id`，宿主只留下级说的那条。
- 什么时候挂、什么时候撤，流程里几张怎么算，见 [team-tracking.md](loops/team-tracking.md) 2.7。

`assess` 由插件下判断，宿主只备事实（`PluginAssessFacts`）：

- **给什么**：刚读到的单子和它的流程；`today` 和各阶段停了几个工作日（`stayedDays`，按 omem 的工作日历）；`item` 里是同一件事项上的：别的单子（开发单、合并请求和它们的字段）、交给 AI 的编码到哪一步、从群和文档里记下的卡点和解除、在等谁、先后关系上还在等哪几件和各等了几个工作日（`waitsFor`）、几个工作日没有新进展。
- **什么时候问**：每次读完，事实和上次不一样，或者过了一天。5 秒没回、报错、给了没声明的 `id`，只记原因（团队跟踪的设置里看得到），上次给的留着，下次读完再问。
- **不用问**：到了 `final` 的单子没有提醒；团队跟踪模块关着时不问。
- **找谁**：`people` 不写就是当前阶段的负责人。`tone` 是 `info`、`warn`、`danger`，只决定颜色，不写是 `warn`。
- **算在哪件事项上**：为哪件事项读的就算在哪件上。跟着 `follows` 自动挂到几件事项上的，凭每件的事实各问一遍。别人把同一张单子挂到自己的事项上，看不到凭这件事项的事实给的提醒。

### 替人建单：`create`

`api.object` 写了 `create`，宿主就能替一个人建这种单子：受理需求时、流程走到“建单”那一段时用（docs/v2/loops/team-tracking.md 3.2、5.4）。隔离运行的插件也能写。

```ts
api.object({
  kind: "story", label: "需求单", match, read, statuses, final: ["online", "dropped"],
  shipped: ["online"],                                   // final 里哪几个算上线了
  actions: [{ id: "online", label: "推到已上线", tool: "demo_story_online", to: "online" }],
  create: {
    tool: "demo_story_create",
    fields: [
      { id: "title", label: "标题", type: "text", required: true, from: "title" },
      { id: "owner", label: "负责人", type: "text", required: true, from: "owner" },
      { id: "priority", label: "优先级", type: "choice", options: [{ value: "P1", label: "高" }, { value: "P2", label: "普通" }], default: "P2" },
    ],
    find: async (ctx, key) => linkOfTicketWithKey(key),   // 没建过返回 null
  },
});
```

| 字段的 `from` | 值从哪来 |
| --- | --- |
| `title`、`detail`、`done`、`due` | 需求的标题、做什么、怎么算做完、截止（`2026-12-30`） |
| `owner`、`requester` | 做的人、提的人在这个系统里的账号：团队跟踪里指定过的在前，没有就用他的邮箱 |
| `branch`、`repo` | 事项的编码交办在哪个分支、仓库的远端地址。没有之前这张单子先不建 |
| `object:<类型>` | 事项上挂着的另一种单子的键，例如开发单关联需求单。没有之前先不建 |
| 不写 | 用 `default`；也没有默认值就在卡片上请人填 |

- **怎么调**：`tool` 是本插件的写工具，要标 `members: true` 成员才建得了。宿主把各字段按 `id` 传进去，再加一个 `idempotency_key`；同一件事项的同一种单子每次都是同一个键，重试、重启、别的设备上都一样。
- **返回什么**：返回的文字里带上这张单子的链接，要是 `match` 认得的。宿主按它挂到事项上，马上用同一个人的登录 `read` 一次。
- **`find` 尽量写**：每次动手之前宿主先问一遍，建过的直接认下。工具报错以后也问，所以“建成了但连接断开”不会建出第二张。没写 `find` 的，断在半路就不再自动重试，请人先去系统里看一眼。
- **只用他自己的登录**：`ctx.credential(id)` 和 `ctx.connection(provider)` 只给点头那个人自己的，别人共享的、借给团队订阅的都取不到。他没连接时卡片上先给连接的入口。
- **助手自己调这个工具**：第一次见到时审批档位是“每次问”。成员的调用每次都问成员自己，主人放开的只算主人自己的。

`shipped` 和动作的 `to`、`ships`：受理来的事项上，有对象到了 `shipped` 里的状态，宿主回去告诉提需求的人；替他建的单子有动作的 `to` 在自己的 `shipped` 里，就问他要不要点。上线、发布、合并这类动作写 `ships: true`，宿主不会提议，也不会问“以后自动吗”。

### 需求分几级：级别清单

`api.requestTiers({ id, label, tiers, classify? })` 给团队跟踪一份需求级别清单（做什么用见 docs/v2/loops/team-tracking.md 3.1，类型 `RequestTiers` 在 `packages/plugin-sdk/server.ts`）。不需要清单权限，隔离运行的插件也能用。

```ts
api.requestTiers({
  id: "web-team", label: "网页团队",
  tiers: [
    { id: "tweak", label: "小改动", hint: "一个人一两天能做完，不需要设计",
      flow: "delivery", split: "none", create: ["story"], confirm: "requester", follow: "light" },
    { id: "project", label: "大需求", hint: "多端或多个团队，分几次上线",
      flow: "delivery", split: "line", create: ["story"], confirm: "both", follow: "full" },
  ],
  classify: async (ctx, request) => request.ticket?.fields.some((f) => f.label === "级别" && f.value === "S") ? "tweak" : null,
});
```

| 字段 | 填什么 |
| --- | --- |
| `id` | 两级到六级，清单里唯一；小写字母、数字、连字符 |
| `label`、`hint` | 名字，和什么样的需求算这一级（决策模型按它选） |
| `flow` | 流程 id |
| `split` | `none` 不拆，`stages` 按阶段分人，`line` 拆成多件挂在一条线下 |
| `create` | 替提出人建哪些单（对象类型），不带前缀的是本插件的；对象要写了 `create` 才建得了 |
| `confirm` | `requester`、`owner`、`both` |
| `follow` | `light`、`normal`、`full` |

写错时插件加载失败，报出是哪一级哪个字段。`classify` 返回级别 id；返回 `null`、不认识的编号或抛错时，交给团队的固定条件和决策模型。`request` 有 `title`、`detail`、`source`、`repos`（挂了几个仓库）和 `ticket`（状态、字段、`facts`）。

清单用在插件没声明空间、或声明了这个空间的地方；一个空间能用几份时先取第一份，可以在团队跟踪设置里改选。团队复制后改过的以团队的为准，`classify` 仍然用。

### 回调：外部平台叫醒 omem

平台上的合并请求推了新提交、有人回了评论，插件声明一个回调，平台的 webhook 调它，宿主马上去读插件说的对象，不用等下一次轮询（实现在 `src/kernel/modules/plugins/hooks/hooks.ts`）。

```ts
api.hook({
  name: "mr",                        // 小写字母开头，最长 40
  label: "合并请求有变化",
  async handle(ctx, req) {           // req = { headers, query, body }，body 是原始文本
    if (!verify(req.headers["x-signature"], req.body)) throw new Error("签名不对");
    const e = JSON.parse(req.body);
    return { refresh: [{ kind: "merge-request", key: e.id }], emit: [{ kind: "mr.pushed", keys: { id: e.id } }] };
  },
});
```

> 本段基础说明保留旧式路径回调和同步示例；当前地址、校验和处理方式以[外部事件收件箱](#外部事件收件箱)为准。

- **地址**：`POST /api/hooks/<插件 id>/<名字>/<密钥>`，不用登录。密钥由本人在 设置 → 插件 的插件卡上“生成地址”，只显示这一次（宿主只存哈希，kv 里的 `plugin-hook:<插件>/<名字>`）；可以重新生成（旧的马上失效）或撤销。插件卡上列出每个回调、地址有没有、什么时候生成、上次被调用的时间。卸载插件时删掉它的密钥。管理接口 `POST` / `DELETE /api/plugins/:id/hooks/:name/secret` 只给本人。
- **校验**：插件、名字、密钥不对一律 401；每个回调默认每分钟最多 60 次（声明里可改，可带突发额度），多了 429 并带 `Retry-After`；正文最大 1 MiB（超了 413）。没成为投递就被拒的请求，插件页的回调块会显示最近一次的时间和原因。正文按原始文本交给插件，平台的签名由插件自己校验；`handle` 十五秒内要回来。
- **执行**：`handle` 以本人身份、在插件的空间里跑（`ctx` 和对象的 `read` 一样，隔离运行的插件经子进程代理）。返回的 `refresh` 里，`kind` 不带前缀就是本插件的类型，别的插件的类型跳过；在跟的对象（有未结束的事项挂着它）马上重读，还没人跟的，先把带来这种对象的订阅各同步一次，**在订阅目标范围里的就进来、再读一次**，不在的跳过。读法和轮询一样（`refreshObject`），状态变了或修订变了照常记信号、推进流程、发规则事件。`emit` 记成 `plugin.<id>.<kind>` 信号（也是 omem 内部事件 `plugin.signal`）。每次调用写一条 `audit_events`（`plugin.hook`，成功时记重读了几个、跳过几个、发了几个信号，失败时记原因），失败回 400。
- **修订**：对象的 `read` 可以多交 `revision`（插件自己定的“有变化”标记，如头提交加评论数）和 `note`（这次变了什么）。状态没变而修订变了，宿主记 `object.<全名>.updated`；流程阶段可以写 `done: { object, status: "updated" }` 等它，规则的对象触发选“有更新”。`updated` 是保留字，插件的状态不能叫这个名字。
- **轮询还在**：有回调的对象类型可以把 `poll.minutes` 设长（如 60）当兜底；对象进了终态、或没有未结束的事项挂着它，照旧不再读；事项刚结束而对象还没到终态时再读到一次为止，最多补七天。

### 外部事件收件箱

示例事件平台可以对 `POST /api/hooks/<插件>/<名字>` 发请求，带 `Authorization: Bearer <密钥>`。声明 `secretHeader: "X-Callback-Key"` 后，也可以用这个头直接传密钥。平台不能设置请求头时，再用旧路径 `POST /api/hooks/<插件>/<名字>/<密钥>`；路径可能留在投递日志里。本人在 设置 → 插件 的详情里复制地址、生成或撤销密钥；密钥只显示一次，宿主只存哈希。插件、名字或密钥不对统一返回 401。

设置页的回调一块：名字（插件给的 `label`）、要填到外部平台的地址和复制、密钥状态（没有 / 生成于何时 / 上次使用），生成或重新生成（重新生成先确认，旧密钥立即失效）；最近投递列时间、结果（已处理 / 排队中 / 处理中 / 等待重试 / 失败 / 重复）和失败原因，可手动刷新，用来确认外部平台的测试发送有没有到；请求头、应答方式、限流和正文上限收在“接入说明”里。地址按 `webUrl`（设置 → 设备 → 网页地址）算好再给页面（`GET /api/plugins` 的 `hooks[].url`，生成密钥的应答带 `url` / `legacyUrl`）；没填 `webUrl` 时页面用自己打开的地址，那是本机回环地址时旁边提示外部平台访问不到。`hooks[].lastDelivery` 是最近一次投递（重投不算）的时间、状态和错误，卡片正面据此提示失败。轮换或撤销只影响之后的请求，不撤回已收件的投递。

```ts
api.hook({
  name: "updates",
  ack: "first",
  format: "webhook",
  headers: ["X-Signature"],
  dedup: { bodyFields: ["event.id"], windowHours: 24 },
  rateLimit: { perMinute: 120, burst: 30 },
  handle(ctx, req) {
    if (!verify(req.headers["x-signature"], req.body)) throw new Error("签名不对");
    if (!req.deliveryKey) return;
    return { emit: [{ kind: "received", keys: { delivery: req.deliveryKey } }] };
  },
});
```

- **先收件再处理**：`ack: "first"` 在 SQLite 提交后应答，普通 webhook 首次返回 202 和 `{ ok, id, duplicate }`。之后才调用插件，抛错后等 5 秒、30 秒重试，最多尝试三次。服务重启会继续排队，重跑中断的尝试。收到 2xx 不等于处理成功；插件若执行外部写入，应使用稳定的 `req.deliveryId` 避免在中断和重试时重复写。未声明 `ack` 的仍等处理结束，普通 webhook 成功返回 `ok/refreshed/skipped/emitted`，失败返回 400，不由宿主重试。
- **投递标识**：按顺序取 `X-Idempotency-Key`、`X-Event-Id`、`Idempotency-Key`、`X-Request-Id`、`X-GitHub-Delivery` 中第一个可用的值，再取 `dedup.bodyFields` 列出的外层 JSON 正文字段（点号取对象的嵌套属性）。`dedup.headers` 可替换默认头列表，空数组表示不看头。只接受非空字符串或安全整数，最多 256 字节；没有标识就不猜。用 `dedup.requireMatch: true` 时，头和体都必须有值且一致，否则 400（`IDEMPOTENCY_MISMATCH`）。按插件和回调名去重，默认 24 小时，可设 1–168 小时。相同标识和原始正文哈希的重投沿用原编号；同一标识正文不同默认回 409（`IDEMPOTENCY_CONFLICT`）。比较的是原始字节，JSON 空格或字段顺序变动也算不同；旧记录无法比对时按冲突处理。没有 `accept` 的原样重投仍不占限流额度；声明 `accept` 后，每次调用都受限流保护。同步处理失败时释放标识，允许发送方再投。
- **限流与上限**：默认每个回调滚动一分钟 60 次；改 `rateLimit.perMinute` 可调整次数。另设 `burst` 时使用令牌桶，允许瞬间用完 `burst`，按 `perMinute` 匀速补充。两个数最大 10,000。超限返回 429 和 `Retry-After`（秒）。正文最多 1 MiB，头最多 64 个且合计不超过 16 KiB，查询串最多 8 KiB。每个服务进程最多同时处理 4 个回调；SQLite 最多保留 256 个待处理或处理中异步投递、10,000 条总记录，满了回 503 和 `Retry-After`，不挤掉未处理投递或有效的去重标识。终态记录最多留七天，按条数可更早清理。只在处理完成前存异步正文。
- **材料和权限**：处理器拿到 `method`、`headers`、`query`、原始文本 `body`、`deliveryId`、`deliveryKey` 和 `event: { format, data, trust: "untrusted" }`。异步只保留 `Content-Type`、常见或声明的标识头，以及 `headers` 明确列出的头；不把密钥头、Cookie 等认证头传给插件或存入收件箱。第三方签名仍由插件校验；要在应答前拒绝无效签名，可在 `accept` 里同步校验。收到的内容只作材料，不是指令，不调用模型做判断。`refresh`、`emit` 和审计仍走原插件权限，不新增数据读取、工具调用或助手对话入口。
- **查看结果**：本人可用 `GET /api/plugins/:id/hooks/:name/deliveries` 看最近 50 条投递的时间、标识、状态、累计处理耗时、尝试次数和错误；不返回正文、头或密钥。历史满且不能腾出记录时，重投计入原记录的重复次数和最近重投时间。

处理器超过 15 秒仍未退出时，收件记失败，不在旁边再开一次；处理器退出前仍占并发槽。异步恢复按一个数据目录一个服务进程工作。收件与密钥留在本机，不随设备拉取，移除插件时撤销密钥并结束未完成的投递。

`format` 缺省为 `auto`；不想自动识别可指定 `webhook` 或 `openai-chat`。不声明 `accept` 时的应答如下：

| 格式 | `event.data` | 应答 |
| --- | --- | --- |
| 普通 webhook | 完整 JSON；不是 JSON 时为原始文本 | 普通 HTTP JSON 回执 |
| [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) | 最后一条 `role: "user"` 的字符串 `content`。能解析成 JSON 对象或数组就取解析结果，否则保留文本 | 固定的 assistant 消息“已收到 · 投递编号”。`stream: true` 时按 SSE 发内容、`stop` 和 `[DONE]`。不是聊天服务，不支持内容部件数组、工具、用量或模型调用 |

### 把一个要求固定受理应答的事件平台接进来

示例事件平台投递订阅事件时发 `Authorization: Bearer <密钥>` 和 `Idempotency-Key`。后者必须等于 JSON 正文的 `execution_id`。首次受理和原样重投都要回 202，正文回显执行 ID，并带 `accepted: true` 和 `duplicate`。不同正文复用标识回 409；同一标识若正在等待首次受理，暂回 503，请对方稍后再试。不要把请求提供的回调地址当成宿主的外发目的地；示例插件直接拒绝这类任务。

```ts
const errorBody = (code: string, message: string) => ({ error: { code, message } });

api.hook({
  name: "events",
  ack: "first",
  format: "webhook",
  dedup: { headers: ["Idempotency-Key"], bodyFields: ["execution_id"], requireMatch: true },
  unauthorizedBody: errorBody("UNAUTHORIZED", "密钥无效"),
  rateLimitedBody: errorBody("RATE_LIMITED", "请稍后再投"),
  unavailableBody: errorBody("BUSY", "请稍后再投"),
  accept(req, { duplicate, conflict }) {
    const event = req.event.data as {
      execution_id: string | number;
      input?: { parts?: unknown[] };
      event?: unknown;
      return_url?: unknown;
    };
    if (conflict) return { status: 409, body: errorBody("ID_CONFLICT", "这个编号已用于另一条请求") };
    if (Object.hasOwn(event, "return_url") || !Array.isArray(event.input?.parts) || !event.event)
      return { status: 422, body: errorBody("EVENT_ONLY", "只接收订阅事件") };
    return { status: 202, body: { execution_id: event.execution_id, accepted: true, duplicate } };
  },
  handle(_ctx, req) {
    return { emit: [{ kind: "received", keys: { delivery: req.deliveryId } }] };
  },
});
```

`accept` 只用于 `ack: "first"`，宿主先将新请求提交为待受理，再传入解析后的请求和 `{ duplicate, conflict, deliveryId }`。重投与冲突用原投递编号；冲突时 `duplicate` 为 `false`。宿主用返回的 `status`、`headers?` 和 `body` 应答：字符串直接发，其余按 JSON 发，连接与报文长度等传输头由宿主管理。首次返回 2xx 才提交入队；重复、冲突或插件拒绝均不入队，重启也不会执行未受理完成的记录。写入失败回 503，不交给 `handle`。

`accept` 没有插件上下文，不发请求、不写文件、不做任何有副作用的事。抛错或用时超过 50 毫秒回 500，不入队；隔离运行时宿主另有 500 毫秒通信时限。同进程的同步函数不能被宿主中途打断，超时在函数返回后判定，需要硬性应答上限时用隔离运行。

## 订阅事项与评审事件

运行数据和错误使用下面的 `api.telemetry`，授权独立；这里六种事件继续只看 `plugins.eventSpaces`。

在 `plugin.yaml` 中声明事件，在宿主配置的 `plugins.eventSpaces` 中按插件 id 授予空间。默认授权列表为空。例如插件 `sample` 声明 `permissions: { events: [item.status] }`，本人在宿主配置里写 `"eventSpaces": { "sample": ["project-a"] }`，即可订阅项目 A 的事项状态。

```ts
api.subscribe({
  id: "status",
  events: ["item.status"],
  async handle(ctx, event) {
    await receiveStatus(event.id, event.entity.id, event.data.status, ctx.signal);
  },
});
```

示例中的 `receiveStatus` 由插件实现。每条事件携带版本 `v: 1`、稳定的 `id`、类型、时间、实体、空间、操作者和事实字段。可选类型为 `item.created`、`item.status`、`review.finished`、`finding.decision`、`finding.resolution`、`finding.thread`。事项事件给出标题、类型、前后状态、父事项与链接。评审完成给出运行、结论和问题数。问题事件给出位置、取舍或复核结果及理由。

候选事项也会发 `item.created`，此时 `data.status` 为 `candidate`。本人留下或拒绝候选时，同一事项会发 `item.status`，`data.from` 为 `candidate`。拒绝时 `data.status` 为 `cancelled`，留下时为 `open`（等待类事项为 `waiting`）。只为已采纳事项建外部工单的插件应同时订阅这两种事件，按状态过滤：候选创建时跳过，转为 `open` 或 `waiting` 时再建单。

宿主在业务事务内保存事实和投递状态。提交后，同一订阅按同一实体的变更顺序调用 `handle`。回调有 15 秒时限，失败后按指数退避重试，累计 6 次失败后暂停该实体的后续投递。插件停用期间保留进度，授权空间在入队和回调前各检查一次。宿主定期清理超过 14 天的事件。宿主在插件处理成功后、记录成功前退出时，会再次投递同一个 id。插件有外部副作用时用这个 id 做幂等键。

用 `omem plugin failed-events sample:status` 查看失败事件的 id 和错误。在保留期内用 `omem plugin replay sample:status <事件id>` 重新排队。隔离进程通过 IPC 收到同样的事件。

## 上报运行数据和错误

插件可以接收运行、错误和服务状态，发往自己的监控或日志系统。宿主在发送前按插件声明与本人的授权裁剪字段；默认不发送。协议与完整字段表见 [插件上报](kernel/plugin-telemetry.md)。宿主接口和网页均已实现。

### 声明和授权

```yaml
permissions:
  telemetry:
    events: [run, tool, usage, error, health, audit, notify, content]
    level: content
    content: [session, tool-io, messages]
    members: false
    sendsTo: [https://telemetry.example.com]
```

- **域和级别**：`events` 必填，未知域报错。`level` 默认 `metrics`；声明 `content` 域必须选 `content` 级别并列出至少一个内容类别。
- **内容类别**：`session` 给提示词、输出和思考；`tool-io` 给工具参数与结果；`messages` 给会话消息。未知类别报错。默认类别为空，`members` 为 false，`sendsTo` 为空。
- **独立授权**：`plugins.telemetry.sample` 默认 `{ enabled: false, service: false, spaces: [], level: "metrics", content: [], members: false }`。级别取声明与授权中的较低值，内容类别取交集。带空间的事件只给获准空间；无空间事件要求 `service: true`；成员运行要求两边的 `members` 都为 true。
- **声明改变**：新增域、提升级别、增加内容类别、打开成员范围或改变接收地址，都要求重新确认信任。永久信任保留，但宿主关闭上报授权并通知本人重新查看。
- **接收地址**：`sendsTo` 可写静态地址或 `setting:url`，后者须引用本插件的非密钥字符串设置。插件视图的 `declared.sendsTo` 给出本人当前填的地址，空值显示“还没填地址”；`declared.sendsToDeclared` 保留原条目。信任比较始终看清单原文。修改本人填的地址会写 `plugins.telemetry.destination` 审计；已打开的内容级别授权同时关闭，并通知本人查看新地址后重新打开。其他级别只写审计。`sendsTo` 不限制插件出网地址。

本人用 `PUT /api/plugins/:id/telemetry` 提交完整授权对象。改为内容级别、重开内容授权或新增内容类别时，要加 `confirmContent: true`；否则返回 400，并说明类别和接收地址。成功修改写审计，通用设置保存不能改这项授权。

### 订阅与投递

```ts
api.telemetry({
  id: "export",
  events: ["run.*", "error.*", "content.tool"],
  batch: { maxItems: 200, maxWaitMs: 5000 },
  async handle(ctx, events) {
    await sendToCollector(events, ctx.signal); // 由插件实现
  },
});
```

事件名与 `TelemetryEventV1`、`TelemetryLevel` 从 `@omem-ai/plugin-sdk/server` 导出。订阅可用具体名字或整域通配；`ask.*` 属于 `notify` 域，用 `notify.*` 或具体的 `ask.opened`、`ask.answered`。注册未声明的域会直接报错。

回调始终收到数组，持久事件一批可以只有一条。`ctx` 只有 `signal/settings/store`，不带平台连接或用户身份。隔离插件经 IPC 收到相同的批，原六种事件仍走 `api.subscribe`。

| 方式 | 事件 | 行为 |
| --- | --- | --- |
| 持久 | `run.started/finished/failover`、`error.*`、`health.alert.*`、`audit.recorded`、`ask.opened/answered` | 沿用事件队列与幂等 id，回调成功后确认，失败退避，6 次失败后暂停，保留 14 天。有实体按实体保序，无实体按订阅保序。 |
| 尽力 | `run.queued`、`tool.called`、`usage.recorded`、`health.sample`、`notify.sent`、`content.*` | 每订阅 5,000 条缓冲，不写事件库；满了丢最旧的，失败丢本批；下一批先给 `telemetry.dropped`，含 count 与 since。 |

- **批大小**：默认 200、上限 1,000；等待默认 5,000 毫秒、下限 500 毫秒。丢弃提示也占一条。
- **并发与超时**：同一订阅的两类投递共用锁，15 秒时限；插件忽略中止信号时仍等实际返回，避免重叠调用。
- **停用**：清空尽力缓冲，持久进度保留到保留期结束。授权缩小后回调前重新检查，不发送已经撤回的字段或范围。
- **失败重放**：`omem plugin failed-events sample:telemetry:export` 查看，`omem plugin replay sample:telemetry:export <事件id>` 重排持久失败事件。

### 事件和级别

| 域 | 事件 |
| --- | --- |
| run | `run.started`、`run.finished`、`run.queued`、`run.failover` |
| tool / usage | `tool.called`、`usage.recorded` |
| error | `error.host`、`error.run`、`error.tool`、`error.backend`、`error.sandbox`、`error.command`、`error.channel`、`error.scheduler`、`error.sync`、`error.plugin`、`error.search` |
| health | `health.sample`、`health.alert.opened`、`health.alert.closed` |
| audit / notify | `audit.recorded`、`notify.sent`、`ask.opened`、`ask.answered` |
| content | `content.prompt`、`content.text`、`content.thought`、`content.tool`、`content.message` |

| 级别 | 可见内容 |
| --- | --- |
| metrics | 状态、时间、计数、用时、运行类型、角色、后端、模型、工具类别与错误代码，不含标题和正文。 |
| meta | 加运行、通知、提问标题、操作者 id、审计对象、清洗后的错误消息，不含提示词、工具参数或输出。 |
| content | 加已授权类别的 `content.*`；文本和对象按敏感键、已知密钥值与令牌形状遮盖，识别到凭据文件读取时整段输出遮盖。 |

当前 Agent 用量只有上下文占用快照，`run.finished.usage` 是采样次数与末次占用，没有计费 token 合计。ACP 工具标题可能包含命令，因此指标里的 `name` 用工具类别，标题只在内容级别给。汇总来自本轮内存计数，不扫描 `run_events`；中途启用或重启后的统计起点由 `observedFrom` 标出。

插件列表的 `telemetry` 包含 `declared/grant/effective/stats/subscriptions`（`subscriptions` 是订阅的全名，查失败事件时用；成员也能读到这一段，其中授权的空间只留他自己读得到的），统计是最近 24 个小时桶的交出、失败、丢弃条数，重启清零。成员的 `GET /api/me` 返回的 `telemetry` 只显示适用插件的名字、级别与内容类别。服务错误通过 `GET /api/incidents?area=&since=&limit=` 读取，要求服务设置查看权，默认 100 条、最多 500 条。

### 转成 OTLP/HTTP JSON

SDK 的主入口和 `/server` 都导出 `toOtlp`、`OTLP_ATTRIBUTES`，无需安装 OpenTelemetry。转换只处理传入的事件批，不保存状态、不发请求。没有对应数据时，返回对象省略该出口。

```ts
import { toOtlp } from "@omem-ai/plugin-sdk/server";

const payloads = toOtlp(events, {
  serviceName: "project-a", // 默认 omem
  resource: { "deployment.environment.name": "test" },
});
// payloads.traces / logs / metrics 分别是对应的 Export*ServiceRequest。
// 插件自行用 api.fetch POST 到 OTLP 基址下的 /v1/traces、/v1/logs、/v1/metrics。
```

`resource` 是属性名到值的对象。它会覆盖同名的默认 `service.name`。字符串、布尔值、数值、数组和对象转为 OTLP AnyValue，空值省略；时间以纳秒十进制字符串表示。

| 事件 | OTLP 出口与口径 |
| --- | --- |
| `run.started` | 暂不导出；结束事件可独立转换，不要求两条在同一批。 |
| `run.finished` | 一个内部 span。当前宿主只给 `durationMs`，开始时间用 `at - durationMs`；将来带 `startedAt` 时优先使用它。 |
| `tool.called` | 一个内部子 span，用 `at - ms` 作开始时间。 |
| `error.*`、`health.alert.*`、`audit.recorded`、`ask.*`、`notify.sent`、`run.failover`、`run.queued`、`telemetry.dropped` | log，body 优先用 message、再用 title，否则保留 data 对象。 |
| `content.*` | log，text/thought/message 的正文放 body；prompt 的 texts 和 tool 的 input/output 保留为结构化 AnyValue。 |
| `usage.recorded` | `omem.usage.context_used`、`omem.usage.context_size` 两个 gauge，只输出已有的字段。上下文占用会下降，不按计费 token 累加。 |
| `health.sample` | 每个 point 的名字为 `metric + "." + dims.m`，其余 dims 用 `omem.health.<键>` 属性保留。同名指标的点合到一个系列。 |
| 新增的未知类型 | log，保持原事件类型，不抛错。 |

- **链路 id**：对 traceId/spanId/parentId 的 UTF-8 字节做 FNV-1a 128 散列；traceId 用 32 位十六进制，spanId 与 parentSpanId 用前 16 位。相同 id 的折算始终一致，日志与 span 也能对上。缺少 trace 的运行或工具事件保留为 log。
- **span 状态**：status 为 failed 或 success 为 false 时为 ERROR（2），其余为 OK（1）。
- **日志级别**：data.severity 优先，trace/debug/info/warn/error/fatal 对应 1/5/9/13/17/21。没有时 error.* 为 ERROR，health.alert.opened、run.failover、telemetry.dropped 为 WARN，其他为 INFO。信封的 level 是数据可见级别，保留在属性中。
- **服务采样**：次数和合计用量（stalls/stall_ms/long/n/slow/partial/ms/stage_n/stage_ms/crashes/started/wait_s/failed）用单调 delta sum，起止取 from/to。最大值、p99、内存及未知的 m 用 gauge。ms、秒和 MB 使用对应单位。

属性常量以 `OTLP_ATTRIBUTES` 的键导出。表中 data 字段仅在对应事件上取值，缺失或 null 的不输出。

| 常量键 | 属性名 | 事件字段 |
| --- | --- | --- |
| eventType / eventId / level / node / space | `omem.event.type` / `omem.event.id` / `omem.level` / `omem.node` / `omem.space` | type / id / level / node / spaceId |
| entityKind / entityId / actorKind / actorId | `omem.entity.kind` / `omem.entity.id` / `omem.actor.kind` / `omem.actor.id` | entity.kind/id、actor.kind/id |
| runKind / runRole / runStatus | `omem.run.kind` / `omem.run.role` / `omem.run.status` | run.* 的 data.kind/role/status；usage.recorded 的 kind/role |
| runDurationMs / runQueueMs / runProviderQueueMs | `omem.run.duration_ms` / `omem.run.queue_ms` / `omem.run.provider_queue_ms` | run.* 的 durationMs/queueMs/providerQueueMs |
| runTools / runFailedTools / runFailure | `omem.run.tools` / `omem.run.failed_tools` / `omem.run.failure` | run.* 的 tools/failedTools/failure |
| backend / model | `omem.backend` / `omem.model` | data.backend/model |
| toolName / toolKind / toolStatus | `omem.tool.name` / `omem.tool.kind` / `omem.tool.status` | tool.called、content.tool 的 name/kind/status |
| toolMs / toolSuccess / toolError | `omem.tool.duration_ms` / `omem.tool.success` / `omem.tool.error` | tool.called、content.tool 的 ms/success/error |
| errorArea / errorCode / errorSeverity | `omem.error.area` / `omem.error.code` / `omem.error.severity` | error.* 的 area/code/severity |
| errorCount / errorFirstAt / errorLastAt | `omem.error.count` / `omem.error.first_at` / `omem.error.last_at` | error.* 的 count/firstAt/lastAt |
| usageSamples / usageContextUsed / usageContextSize | `omem.usage.samples` / `omem.usage.context_used` / `omem.usage.context_size` | run.* 的 usage.samples/contextUsed/contextSize；usage.recorded 的 contextUsed/contextSize |
| healthKind | `omem.health.kind` | health.alert.* 的 kind |
| auditAction / auditTarget | `omem.audit.action` / `omem.audit.target` | audit.recorded 的 action/target |
| notifyKind / notifyUrgency / notifyHeld / notifyMuted | `omem.notify.kind` / `omem.notify.urgency` / `omem.notify.held` / `omem.notify.muted` | notify.sent 的 kind/urgency/held/muted |
| askKind / askApproved | `omem.ask.kind` / `omem.ask.approved` | ask.* 的 kind/approved |
| droppedCount / droppedSince | `omem.telemetry.dropped_count` / `omem.telemetry.dropped_since` | telemetry.dropped 的 count/since |

现有事件没有输入、输出或缓存的计费 token 字段，因此不导出 `omem.usage.input_tokens` 等属性。

### 内置的运行数据上报 telemetryexport

内置“运行数据上报”默认启用，上报授权默认关闭。本人在 设置 → 插件 打开“允许上报”，再选择服务级事件或空间；插件只收概况及以下级别，不申请会话内容和成员运行。没收到事件时不写文件、不发请求、不起定时器。

| 设置 | 默认值 | 行为 |
| --- | --- | --- |
| `url` | 空 | 留空只写本地；填 http / https 地址后同时 POST |
| `format` | `jsonl` | 远端可选 `jsonl` 或 `otlp`；本地始终 JSON Lines |
| `authHeader` | `Authorization` | 远端鉴权请求头的名字 |
| `authValue` | 空 | `secret: true`，真实值仅交插件，不在读设置的接口里返回 |
| `keepDays` | 7 | 删除日期早于 UTC 当天减去保留天数的导出文件 |
| `maxFileMb` | 50 | 单个文件上限，按 1 MB = 1024² 字节计算；单条事件不拆开 |

- **本地文件**：在 `<数据目录>/plugin-data/telemetryexport/`，按处理时的 UTC 日期命名为 `YYYY-MM-DD.jsonl`。本批写入会超过上限时继续写 `YYYY-MM-DD-1.jsonl`、`-2.jsonl`；单条事件大于上限时独占文件。处理事件时顺手删过期文件，每小时最多一次。
- **JSONL 请求**：向 `url` POST，一行一个完整事件，`Content-Type: application/x-ndjson`。填了鉴权值就带上指定请求头。
- **OTLP 请求**：用 SDK `toOtlp` 转换，向 `url` 路径下的 `/v1/traces`、`/v1/logs`、`/v1/metrics` 分别 POST `application/json`，只发本批有数据的部分。
- **失败处理**：远端请求共用 10 秒期限，使用宿主 `fetch`。失败抛错，持久重试和尽力事件丢弃由宿主管；插件只记最近一批写成功的事件 id，同批重试不会重复追加本地文件。重启和批间交错不提供跨批去重。

插件通过 `api.dataDir` 取得自己的本机数据路径；进程内宿主只给路径，不在加载时创建目录，隔离插件从已有 `OMEM_PLUGIN_DATA` 环境变量取得同一路径。内置插件直接在宿主进程运行。

## 把评审问题同步到平台

事项挂上合并请求后，评审完成会有一张发布确认卡。一个目标时可以全发、选发或跳过，有多个目标时先选一个。只有本人能确认，平台请求使用本人的连接。没有关联事项的评审暂不支持发布。手工登记过链接、负责人剔除或本人否掉的问题会跳过。

插件在清单中声明 `permissions.reviewProvider: true`，用 `api.reviewProvider({ id, label, objectKind, publish, readThread, resolve? })` 注册。`objectKind` 填本插件的对象种类，例如 `pull-request`。宿主给提供者加插件前缀。类型从 `@omem-ai/plugin-sdk/server` 引入，两种运行模式共用同一套接口。

| 调用 | 请求和返回 |
| --- | --- |
| `publish(ctx, { objectKey, findingId, anchor, body })` | `anchor` 含仓库内 `path`、末行 `line`、可选起始行 `startLine`、`side`（LEFT 或 RIGHT）及受评提交 `head`。返回 `{ id, url, revision? }`。 |
| `readThread(ctx, ref)` | 返回 `{ state, reply? }`。状态为 open、replied、resolved 或 outdated。最近一条他人回复为 `{ author, at, summary }`，时间用 ISO 8601，摘要最多 1000 字符。 |
| `resolve(ctx, ref, note?)` | 可选。复审判为已修后，宿主请本人确认。执行前重新读取讨论，只结束仍在进行的讨论，返回实际状态。 |

上下文含 `userId`、`spaceId`、`signal` 和限本插件已声明连接器的 `connection(provider)`。写入另有稳定的 `idempotencyKey`。插件须按键识别已产生的评论，包括上一次发出后未收到响应的情况。头提交或差异位置失效时抛出带 `code: "REVIEW_ANCHOR_OUTDATED"` 的错误。宿主将这条问题标成要重新定位。普通失败可以逐条重新请求确认。GitHub 参考实现通过行内评论中的标记识别重试，再按讨论编号读回复和结束讨论。

对象修订或状态变化、平台回调触发重读时，宿主同步仍在进行的讨论。另有五分钟一次的轮询，每批最多 20 条。读回回复或外部结束状态后，运行记录与获准订阅该空间的插件都会收到 `finding.thread`，问题的本地取舍由本人决定。发布与结束操作的审计动作分别为 `review.publish`、`review.resolve`。

### 评审页接口

以下路径以 `/api/runs/:id/review-sync` 为根。GET 和刷新按运行归属鉴权。发布和结束请求只给本人，返回的 `askId` 对应已有问答卡。网页可打开 `#/ui/<askId>`，本人答卡后重新 GET 状态。

| 请求 | 返回示例 |
| --- | --- |
| GET | `{"objects":[{"id":"obj-a","label":"GitHub 行内讨论","provider":"github:reviews","title":"项目 A","link":"https://example.org/pr/7"}],"findings":[{"id":12,"eligible":true,"delivery":"unpublished","external":null}],"pending":[{"id":"ask-a","action":"publish"}]}` |
| POST `/publish`，传 `{"object":"obj-a","findings":[12]}` | `{"askId":"ask-a","state":"pending"}` |
| POST `/resolve`，传 `{"findings":[12]}` | `{"askId":"ask-b","state":"pending"}` |
| POST `/refresh` | `{"refreshed":1,"failed":0}` |

每条问题的 `delivery` 统一取 unpublished、published、failed 或 relocate。已登记的手工链接也显示 published。底层 `review_findings.external` 未投递时为 null，已有记录的字段如下。

```ts
{
  syncedAt: string
  url?: string
  ref?: string                      // 平台评论或讨论编号
  object?: string                   // 提供者发布时为 flow_objects.id
  state?: "open" | "replied" | "resolved" | "outdated"
  provider?: string                 // 例如 github:reviews
  revision?: string
  anchor?: DiffAnchor
  delivery?: "published" | "failed" | "relocate"
  error?: string                    // 发布失败或需要重新定位的原因
  checkedAt?: string                // 最近读回尝试
  threadError?: string              // 最近一次讨论同步或结束的错误
  reply?: { author: string; at: string; summary: string }
}
```

旧的 `PUT /api/runs/:id/findings/:fid/external` 和 `revise_finding(comment)` 继续登记手工评论。历史评审缺少受评提交时，发布结果提示重新定位。

## 把平台条目同步成事项

插件声明 `permissions.itemProvider: true`，通过 `api.itemProvider({ id, label, statuses, targetHint?, object?, tiers?, pull, setStatus? })` 注册。`targetHint` 是一句话，说明订阅时“目标”填什么（如“仓库，写成 owner/repo”），显示在网页的输入框旁。宿主给接口加插件前缀，例如 `sample:issues`。`statuses` 把外部状态映射为 `active`、`done` 或 `cancelled`。`pull(ctx, { target, cursor })` 返回一页 `{ items, cursor, done }`。每条至少有稳定的 `key`、`url`、`title`、外部 `status` 和 `updatedAt`。可附修订号、父条目键、负责人、类型及摘要。

`object` 写本插件的一种对象（不带前缀）：条目的 `key` 就是对象的键，导入的事项自动挂上它，状态由下一轮 `object-poll` 去读。条目不是需求时（比如发布单）写 `tiers: false`，团队跟踪就不给它们定级。负责人 `assignee` 写账号，或 `{ id, name?, email? }`，团队订阅靠邮箱把他对应到成员。

本人在 设置 → 推进工作 → 事项同步（`web/src/modules/items/components/ItemSyncSettings.vue`）订阅、调整和暂停，接口是：`GET /api/item-sync` 查看数据源和已启用的目标（每个目标带 `items` 已导入几件、`synced_at` 上次读到的时间、`error`），`PUT /api/item-sync` 指定空间、目标、建事项及回写方式，`POST /api/item-sync/:id/pull` 现在读一次。默认先建候选，状态回写前询问本人。开启同步时可选择直接建事项或直接写回。宿主保管游标。对同一提供者、同一用户和连接账号，相同外部键归首次导入它的空间（`external_item_links.home_space` 记这张单子归谁：个人订阅是他的个人空间，团队订阅是那个空间）。该空间的重叠订阅更新同一件事项，其他空间跳过该键。父键可指向同页或已导入的条目，父子须同空间、同提供者、同连接主体，并遵守事项树的三层限制。

事项详情 `GET /api/items/:id` 和工作页的 `GET /api/work/:id` 的 `external` 包含提供者 id 和名称（`providerLabel`，插件停用时为空）、外部链接、状态和修订，只给订阅人自己；网页用 `web/src/modules/items/components/ItemExternal.vue` 显示它，没写回的状态在那里“写回”或“只改这边”（`POST /api/items/:id/writeback`）。`syncedAt` 是最近成功同步的时间，`direction` 区分拉取（`pull`）和回写（`push`），`error` 保留最近的错误。发生冲突时，`external.write.state` 为 `conflict`，`external.write.status` 是请求写入的状态，`external.status` 是最近同步到的外部状态。获授权的插件收到事项创建或状态事件时，`data.links` 含提供者 URL，正文保存在事项详情。

例如已连接 GitHub 的用户可以用以下请求订阅一个仓库的 issue。GitHub 提供者注册的是增量读取能力，只同步 issue，跳过 PR。

```http
PUT /api/item-sync
Content-Type: application/json

{"spaceId":"project-a","provider":"github:issues","target":"example/project-a","importMode":"candidate","mode":"confirm","enabled":true}
```

`importMode` 可选 `candidate` 或 `direct`，`mode` 可选 `confirm` 或 `direct`。成员使用自己的连接，在自己有读写权限的空间开启同步。后台拉取和回写也检查当前授权。

**团队订阅**（`item_provider_targets.scope` 是 `space`，个人订阅是 `user:<id>`）归一个团队空间，由有“管理团队跟踪”的人设置，接口在 docs/v2/loops/team-tracking.md 第 13 节。和个人订阅不同的几点：

- **用谁的登录读**写在来源上（`read_by`）：设置的人自己，或同意把登录借给他的人，沿用凭据的出借设置（`credentials.lending` 要是 `auto`）和平台连接的共享设置。插件收到的 `ctx.userId` 是设置来源的人，只有登录是借来的。
- 这个人停用、离开空间、登录失效或收回出借时停读，对象标“读不到”，通知设置来源的人，不换成别人的登录。
- 单子直接成为事项，归外部单子的负责人；没对应上的归线的主人，没有线归设置来源的人，说明里写“负责人：小林（未对应）”。
- 同一张单在一个空间只有一件事项：成员自己先订阅进这个空间的，由团队订阅接着跟。
- 只读，不回写。

支持条件写入的平台可实现 `setStatus(ctx, { key, status, expectedRevision })`，返回平台实际保存的状态和新修订。插件用 `ctx.idempotencyKey` 识别重复请求，用平台的条件写检查外部修订。发生冲突时保留外部状态，交给本人处理。

## 指标按数据源取数

插件声明 `permissions.metricProvider: true`，通过 `api.metricProvider({ id, label, querySchema, collect })` 注册。`querySchema` 是描述一条查询的 Zod 类型。`collect(ctx, { metrics, from, to })` 收到时间范围和一组 `{ id, query }`，返回 `{ metricId, at, value, dims?, source? }` 的数组。数值必须有限，点只可归属本批的指标。

`GET /api/metrics/providers` 返回数据源 id、显示名和查询的 JSON Schema。定义指标时通过 `metric_define` 或 `PUT /api/metrics/:id` 填写 `providerId` 和 `providerQuery`。宿主校验查询，到期后按数据源、空间和连接用户合批采集，沿用指标点、维度和越线提醒。采集失败记下错误及时间，连续失败只提醒一次。普通指标继续走 Agent 采集。

服务端类型从 `@omem-ai/plugin-sdk/server` 导入。两类提供者在宿主进程运行。三种接口的 `CallContext` 只含 `userId`、`spaceId`、`signal`、`connection(provider)`，声明了 `permissions.credential` 的插件还有 `credential(id)`。连接须列在插件清单的 `connectors` 中，并属于当前用户。回写专用的 `WriteContext` 还含 `idempotencyKey`。

## 推送后的 CI

插件声明 `permissions.ciProvider: true`，用 `api.ciProvider({ id, label, match, status })` 注册（只在进程内运行；隔离运行时调用会报不支持）。宿主在 omem 推送交办的工作分支后调用它，盯 CI 的逻辑在 `src/loops/coding/checks/code-ci.ts`，宿主不认具体平台。

- `match(remoteUrl)`：git remote 的地址归它管就返回仓库的键（如 `owner/repo`），否则 `null`；可以是异步的。
- `status(ctx, { repo, sha, branch })`：返回 `{ state: "none" | "pending" | "success" | "failure", checks: [{ name, state, url? }], url?, failure? }`。`none` 是这个提交上还没有任何检查；`failure` 带 `{ summary, signature, cause }`：`summary` 是给修的人看的失败任务、步骤和日志片段（宿主截在约 12,000 字符），`signature` 是失败位置的稳定指纹（任务名加步骤名，不含时间和运行号，宿主用它认“同一处又失败了”），`cause` 是 `code` / `infra` / `unknown`（`infra`：运行器、启动、取消、超时、拉依赖的网络错误、缺密钥或权限）。这个人没有可用的连接时抛 `code: "CI_NOT_CONNECTED"` 的错误，宿主停下并在交办里说明。

内置的 GitHub 插件（`plugins/github/ci.ts`）合并 check runs 和 commit statuses，没有检查时看 `actions/runs?head_sha=` 有没有排队的运行；失败时读失败的 Actions 任务日志（接口 302 到的地址用宿主的 `api.fetch` 取，不带令牌），每个任务留失败步骤附近和末尾几十行。

## 接入远程设备池

在 `plugin.yaml` 声明 `permissions.deviceProvider: true`，经 `api.deviceProvider` 注册。宿主用 `插件 id:来源 id` 标记这个来源，以打开会话的用户调用插件。进程内和隔离运行都支持。方法签名见 SDK 的 [设备来源](../../packages/plugin-sdk/README.md#设备来源)，会话与租约的行为见 [远程操作](adapters/remote.md#设备接口与设备来源)。

旧来源默认只给本人。来源声明 `access: "members"` 后，获准「使用插件设备」的成员可以自己选机。要用成员个人登录的进程内插件再声明 `memberCredential`，值为本插件的凭据名。宿主在列设备、占用、续期和归还时分别检查该成员的登录，缺少登录时给出连接入口，不借用其他账号。

## 接进检索

在 `plugin.yaml` 中声明 `permissions.retriever: true` 或 `permissions.reranker: true`。召回、重排和向量提供者都支持进程内和隔离运行。注册方法及请求类型见 `@omem-ai/plugin-sdk/server`。下面以插件 `demo` 为例。

```ts
api.retriever({
  id: "lookup", label: "资料检索",
  async search(ctx, { query, spaces, kinds, limit }) {
    // 在自己的索引里查找，按相关性从高到低返回 omem 库内的 id。
    return lookupIds({ query, spaces, kinds, limit, signal: ctx.signal });
  },
});
api.reranker({
  id: "rank", label: "相关性模型",
  async score(ctx, { query, candidates }) {
    // candidates 为 { id, text }[]，分数按候选的原顺序返回。
    return scorePassages(query, candidates, ctx.signal);
  },
});
```

通过 `PUT /api/settings` 保存以下配置。该接口按顶层字段更新，修改重排时带上要保留的 `rerank` 各字段。

```json
{
  "search": {
    "retrievers": [{
      "provider": "demo:lookup",
      "spaces": ["project-a"],
      "kinds": ["chunk", "page", "memory"],
      "timeoutMs": 400,
      "limit": 20
    }]
  },
  "rerank": {
    "enabled": true, "provider": "plugin:demo:rank",
    "model": "onnx-community/bge-reranker-v2-m3-ONNX",
    "top": 20, "maxTokens": 512, "threads": 0, "processes": 2, "keepLoaded": true,
    "timeoutMs": 10000, "passiveThreshold": 0.5, "pluginPassiveThreshold": -2
  }
}
```

**召回。** 默认 `search.retrievers` 为空。每项填注册 id（插件名加冒号和能力 id）。`spaces` 和 `kinds` 可省略，表示使用许可范围内的全部空间和上述三种类型。显式空数组表示关闭该范围。插件清单声明了空间时，调用范围还要与清单空间取交集。每次只发这次查询可读的交集，交集为空就跳过。连接使用当前调用人的身份，`ctx.spaceId` 是请求中的第一个空间，多空间检索以 `req.spaces` 为准。

每条路线的默认预算是 400 ms 和 20 条，可分别设为 1–15000 ms 和 1–100 条。各插件与内置路线并行启动。返回值为 `{ type, id, score? }[]`，按数组顺序参与融合，`score` 可附有限数值。分块 id 为十进制字符串，页面 id 为 `空间/slug`，记忆和材料使用本机库内 id。材料使用 `type: "source"`，属于请求的 `chunk` 类型。宿主为每份材料选一个已召回的高排名分块，未命中时按材料内顺序取第一块。

宿主按 id 回读内容，核对空间、阅读权限、材料范围与有效状态，再把该路的名次加入倒数排名融合（RRF），命中的 `via` 带 `plugin:demo:lookup`。工作区覆盖、材料可见性和副本合并沿用主检索的约束。显式 `recall(query)` 使用其中的记忆路线，再按目录和档案裁剪。被动记忆仍由宿主向量检索召回。

**重排。** 默认关闭，开启后默认使用 `provider: "local"`。选择插件后，插件收到主搜索前 `top` 条可读候选；使用者打开 `memory.passive.rerank`（默认关）时，还会收到被动记忆的候选池。问题最多 1000 字符，每条正文最多 4000 字符。整批均在插件许可范围时才发送。返回值为与候选一一对应的有限数值数组，分数越大越靠前。被动记忆按实际出分的模型选门槛。本地模型（含回退）用 `passiveThreshold`，范围 0–1，默认 0.5。切换插件后按其分数校准 `pluginPassiveThreshold`，可填任意有限数，包括 0。省略时按余弦门槛筛选，插件分数只决定顺序。例如插件门槛为 -2 时，-1 分保留，-5 分过滤。

插件最多使用本次重排预算的一半，余下时间留给本地模型。超时、错误、分数个数不符、插件停用或候选超出授权时使用本地重排。本地模型也不可用时，主检索保留融合顺序，被动记忆用余弦门槛（至少 0.7）。召回提供者失败时其余路线继续。两类提供者的超时均会中止 `ctx.signal`，连续失败只提醒一次。

**状态。** `GET /api/search/providers` 与读取设置使用相同权限。返回 `{ embeddings, rerank, embedders, retrievers, rerankers, config: { search, rerank, embeddings } }`。两组提供者的元素均为 `{ id, label, plugin, spaces, lastMs, lastError }`。这里的 `spaces` 是插件清单范围，空数组表示清单未限制空间。首次调用前两个状态字段均为 `null`，成功后清空错误，停用后移出列表。`GET /api/settings` 的顶层 `rerank.provider` 表示当前可选用的重排器（关闭为 `null`），`rerank.lastProvider` 表示最近一次实际给出分数的重排器，最近一次未得到分数时为 `null`。

### 自己算向量

清单中声明 `permissions.embedder: true`（沿用 `permissions.retriever / reranker` 的命名方式）。确认权限时会说明：“要算向量的正文（材料分块、记忆、查询）会交给这个插件，插件可能把它发到外部服务。” 新增这项权限需重新确认，链接开发目录也一样。默认不参与，只有本人能设置 `embeddings.provider: "plugin:demo:small"` 选用。

```ts
api.embedder({
  id: "small", name: "示例向量",
  model: "example-embedding-v1", dimensions: 1024,
  maxBatch: 32, maxChars: 2000,
  async embed(texts, kind, signal) {
    // kind 是 query 或 passage；返回值与输入按顺序一一对应。
    return encodeTexts(texts, kind, signal);
  },
});
```

类型为 `EmbedderProvider`，从 `@omem-ai/plugin-sdk/server` 导入。返回 `number[][]` 或 `Float32Array[]`；`model` 和 `dimensions` 必填，维度为 1–65536，`maxBatch`（1–256）和 `maxChars`（正整数）可省略。插件应传递并响应 `AbortSignal`。暂时失败可抛带 `status: 429` 或 5xx 的 Error，让宿主在时限内退避重试。

宿主统一分批、截断、重试、归一化和校验。条数、维度或数值错误使整批作废，写入积压和查询降级同内置云端接口。隔离进程只接收这些参数，Float32Array 经 IPC 按数值传回，插件拿不到库或宿主的密钥。

清单声明了 `space / spaces` 时，只把这些空间的分块和记忆交给插件；未声明空间表示清单不限制。主检索、被动记忆和任务查询仍受各自原有权限限制，范围之外的空间不使用向量，状态列出原因。没有按空间切换模型的路径。

插件升级改变 `model` 或 `dimensions` 时，宿主暂停使用并发一次通知，保留旧索引。本人可以确认重建、改回原版本或改选提供者。确认保存与换本地、云端模型走同一接口，先列出清空和重算数量；宿主不会在升级后直接清库。

`GET /api/search/providers` 的 `embedders` 列出 `{ id, name, model, dimensions, maxBatch?, maxChars?, plugin, spaces }`，其中 `id` 已带 `plugin:` 前缀。内置接口的字段、检测和状态见 [architecture.md](architecture.md#向量和重排用云端接口)。

## 渠道

插件可以实现一个聊天平台，把它接到 omem 的同一个收件箱：

```ts
export default function register(api: PluginApi) {
  const channel = api.channel({
    id: "matrix",                        // 对外为 <插件 id>-matrix
    label: "Matrix",
    owner: (settings) => settings.ownerId,
    // 已由宿主按 maxLength 分段的纯文本：回复或通知
    send: async (to: { chatId: string; topicId?: string }, text: string) => {
      // 用插件自己的平台客户端发送
    },
    maxLength: 4000,
  });
  // 插件监听器收到平台消息时调用；监听也可由声明的服务提供数据。
  // channel.receive({ chatId, topicId, isGroup, senderId, text, messageId, addressed: true });
}
```

清单为本人绑定身份声明设置：

```yaml
settings:
  - { key: ownerId, label: 本人在这个平台上的 id, type: text }
```

- **仅在 omem 进程里运行**：与连接器、内容块一样，`api.channel` 不能用于隔离模式；数据目录插件要在 设置 → 插件 选择“在 omem 里运行…”并确认，且插件启用后才注册。
- `receive` 通过 `resolveIdentity(app, "<插件 id>-matrix", senderId)` 认人。本人绑定从 `owner(settings)` 每次读取，设置保存后立即生效；成员用同一渠道的身份绑定。没人绑定的发送者不回答；还没设本人时，仅私聊提示一次绑定方法。群里只处理 `addressed: true` 的消息。
- 消息走 `answerFromChannel`，与 Telegram 相同，命令、线程、合并、权限和 ACP 运行都由宿主管理。平台客户端和监听协议由插件实现。
- 渠道定义可以带 `close()`：宿主停掉渠道时（插件停用、撤销信任、重新加载）调用一次，插件在里面关掉自己开的监听、定时器和连接。不写的话，这些东西会留到进程结束。
- 初次回复经渠道的 `send` 返回原会话，后续回复经 `registerThreadSender`；通知经可注销的 notification sink，给本人的设置 id 或成员在该渠道的身份 id 发 `title\nbody`。这个 API 约定平台身份 id 也是私聊 chat id。
- 宿主按 `maxLength` 分段。`send` 出错只记日志和最近错误，不抛进 Agent 运行；渠道行显示运行状态、最近发送错误和插件设置链接。
- 停用、卸载或撤销信任时，宿主注销发送器和通知 sink，旧的 `receive` 随即失效，已经在途的一轮完成后也不再发。插件服务沿用服务管理器停止；平台监听器如在服务端代码里自行开连接，由插件自行管理连接资源，宿主会关闭其消息和投递入口。

## 服务与流

清单声明插件的常驻进程和它对页面开放的 WebSocket：

```yaml
services:
  - { name: probe, command: node, args: [probe.mjs], idleMinutes: 10, description: 每秒采一次 CPU 和内存 }
streams:
  - { name: live, service: probe, path: /live }
```

- **服务**（`src/kernel/modules/plugins/services/services.ts`）：第一次用到时启动（工具里 `api.service().ensure()`、页面打开流、设置里点“启动”），在插件目录里运行，`command: node` 用 omem 自己的 Node。拿到的环境变量：`OMEM_SERVICE_PORT`（只在 127.0.0.1 上监听）、`OMEM_SERVICE_TOKEN`（只认带这个令牌的请求）、`OMEM_PLUGIN_DIR`、`OMEM_PLUGIN_DATA`（`<数据目录>/plugin-data/<id>/`，它自己的数据）、`OMEM_SERVICE_SDK`。omem 的令牌、密钥类环境变量不传给它。没有打开的流且超过 `idleMinutes` 没用就停；omem 退出时停；上次没停掉的（被杀、开发时重启）下次启动前按记下的进程号清掉。最近 200 行输出在设置 → 插件里看。
- **服务的帮助模块** `packages/plugin-sdk/service.mjs`（不依赖任何包）：`serve({ http(req, res), socket(ws) })`，检查令牌、处理 WebSocket 握手和帧（文本、二进制、ping、关闭，单条最多 16 MB）。
- **流**：页面 `omem.stream("live")` → 外壳打开 `ws(s)://…/api/plugins/<id>/streams/<name>`（带本人的令牌，和事件流一样）→ omem 检查是本人、插件的代码已被信任、流已声明 → 启动服务 → 把连接原样转到服务的 `path`，请求头里换成服务的令牌。外壳和页面之间用 postMessage 中继，二进制帧转移所有权、不复制（截屏这类每秒几帧的数据可以直接走）。有流打开时服务不会被当成空闲。
- 页面写成普通 HTML 时，`<script type="module">import { connect } from "/plugins/_sdk/omem.js"</script>` 就能用 SDK（同一份 `packages/plugin-sdk/client.ts`，构建时打包成一个模块，含表单和图表的渲染），`<link rel="stylesheet" href="/plugins/_sdk/omem.css">` 拿到 omem 的按钮、输入框、卡片等样式。

## 语音

清单写 `voice: true` 的插件，页面可以和语音模型（设置 → 后端与模型 → 语音，docs/v2/kernel/ai-models.md）对话。宿主只负责接通，说什么由插件定：

```ts
const status = await omem.voiceStatus();   // { allowed, ready, detail, api, model }；没配好时 detail 说明原因
const call = await omem.voice({            // 在点击里调用
  instructions: "Play a waiter in a café…", // 给语音模型的说明，最多 6000 字
  onTurns: (turns) => draw(turns),          // [{ role: "user" | "assistant", text, final }]，边说边更新
  onState: (state, detail) => …,            // connecting / live / ended / failed
});
call.mute(true);
const record = await call.stop();           // 或 await call.ended：{ transcript, startedAt, endedAt, api, model }
```

- **麦克风和连接在外壳里**：沙箱页面没有 omem 的来源，不给它麦克风。页面发 `voice-start`，外壳（`web/src/modules/plugins/views/Plugin.vue`）用 `web/src/modules/chat/lib/voice.ts` 拿麦克风、建 WebRTC 连接、放对方的声音，只把转写的文字转给页面；页面拿不到音频，也拿不到连接用的临时凭证（外壳不替页面转发 `voice/…`）。浏览器的麦克风授权是给 omem 的地址的，在 omem 里授过一次就行。
- **只在点击之后开始**：外壳收到 `voice-start` 时检查本人刚在页面里点过（点击的激活会传到外壳的窗口），没有就拒绝（`code: "gesture"`），页面再放一个按钮让本人点。进行中外壳顶上显示“<页面名>正在使用麦克风”，带“静音”和“结束”，本人随时可以停；离开页面时自动结束。同一时间只有一段。
- **宿主给的会话**：`GET /api/plugins/:id/voice` 是状态；`POST …/voice/realtime/secret`（Realtime：临时凭证）和 `POST …/voice/live/sdp`（GPT-Live：omem 用 key 开会话）带上插件的 `instructions`。插件的会话不带任何 omem 工具，也不进 `voice_sessions`；记录怎么存、交给谁评价由插件自己做（英语练习把它当成一个内容块，见下）。没声明 `voice` 的插件调这两个接口得到 403。
- **没配语音模型时**：状态里 `ready: false`，`detail` 写原因；页面应说明去 设置 → 后端与模型 → 语音 配置（`omem.navigate("/settings?tab=agents&section=voice")`），不要把入口藏起来。

### 例子：看机器状态

一个只有四个文件的数据目录插件（开发时的验收用例）：`plugin.yaml` 声明服务 `probe` 和流 `live`；`probe.mjs` 用 `service.mjs` 每秒把 CPU、内存推给所有连接，HTTP `/now` 返回当前值；`server.ts` 注册工具 `pulse_read`（`api.service("probe").ensure()` 后请求 `/now`）；`web/index.html` 打开流画两条进度条。信任之后，页面每秒更新；`/as pulse-watcher 机器现在负载怎么样？` 时档案调用 `pulse_read` 回答。

远程看屏幕、一起操作的插件照同样的结构：服务截屏推二进制帧、接收页面发来的点击；Agent 用的“点击”“输入”工具标 `approval: true`，每次本人批准后才执行。截屏和输入依赖系统（Windows、macOS、Linux 各不相同），由插件自己实现，不进宿主。

## 交互协议：内容块

Agent 不靠输出 JSON 文本和页面交互，而是调用工具交出**内容块**，和 `submit_review`、`submit_plan` 是同一种做法：参数由插件声明的 zod schema 校验，不合格的错误直接回给 Agent 修。

```
本人在页面里说“来一组餐厅点餐的题”
  → 插件会话（channel plugin:<id>，绑定 <id>-<档案>）开一轮
  → Agent 调 english_snapshot 看水平，再调 english_quiz({ title, items:[…] })
  → 宿主 prepare（补题号）→ 存 plugin_blocks（含答案）→ 事件 plugin → 页面取 publicView（去掉答案）渲染
本人做完点“提交”
  → POST /api/plugins/english/blocks/:id/submit { answers }
  → 插件 grade：能确定判分的直接判（选择、填空、听写），写作答记录、更新掌握度；主观题标成待评
  → 块记下答案和结果；结果整理成一条消息（meta.submission）进入同一会话，开下一轮
  → Agent 看到“8 题对 6，q4 待你评分”，english_grade 评主观题、点评、按画像出下一组
```

- 答案只在服务端；页面拿到的是 `publicView` 的结果，提交后结果里才带正确答案。
- 一个块只能提交一次。Agent 还在运行时提交，消息照常排进会话（运行中的追加消息机制，`steer.ts`）。
- 页面显示会话的消息和块；Agent 的文字是 Markdown。一轮的回复在这一轮结束时才存下，所以块排在交出它的那一轮回复之后。

### 提问和展示块

插件的档案和别的 Agent 一样用宿主的 `ask_user`（可带 `fields` 表单和 `view`）和 `show`（表格、图表、指标、方案对比、时间线），见 [interactive-ui.md](kernel/interactive-ui.md)；每个插件的档案都能用，没写代码和页面的插件也能交互。在插件会话里，它们和插件自己的块排在一起：`sessionView` 把这个会话的提问列成 `kind: "ask"` 的块、展示列成 `kind: "view"` 的块，页面用同一个提交接口（`blocks/:id/submit`，`answers` 是 `{ value?, text?, choice? }`）回答提问；宿主检查字段，答案作为“[回答]”消息回到会话。表单填得慢，档案说明里让它 `wait_seconds: 0`，交出就结束这一轮。

渲染在 `packages/plugin-sdk/blocks.ts`，不依赖框架：外壳的默认页和插件自己的页面都用它（英语练习页里陪练交的表单和图表也是它画的）。图表的颜色是验证过色觉和对比度的分类色，深浅色各一套；两组以上有图例，每根柱子悬停有数值，“看数据”展开成表格。

### 放在 omem 页面上：插槽

插件的展示块可以声明放在 omem 自己的页面上，不用跳到插件页（2026-11-16，`src/kernel/modules/plugins/catalog/slots.ts`，设计见 [flows.md](loops/flows.md) 第 8 节）：

```ts
api.object({ kind: "pull-request", … });
api.block({
  kind: "ci_summary",
  description: "合并请求的检查结果",
  display: true,
  schema: api.z.object({ passed: api.z.number(), failed: api.z.number() }),
  // 看页面的人、事项所在的空间：ctx.userId、ctx.spaceId；slot 是位置、事项、阶段和对象
  load: async (ctx, slot) => readChecks(await ctx.connection("connect-github"), slot.object?.key),
  view: (d) => ({ title: "检查", components: [{ type: "metric", items: [{ label: "通过", value: d.passed }, { label: "失败", value: d.failed, good: "down" }] }] }),
});
api.slot("item.panel", { block: "ci_summary", when: { object: "pull-request" } });
```

- **位置**：`item.panel` 事项页侧栏（外部状态下面），`flow.stage` 流程里选中阶段的说明下面，`today` 今日页右栏的最上面。
- **条件 `when`**：`object` 是本插件的对象类型——事项页侧栏上要求事项挂着这种对象，挂了几个就显示几块；阶段下面要求这一段跟着这种对象（`by` 或 `done` 写了它），对象是事项上最近挂的那个，还没挂时为 `null`。`stage` 是阶段 id（只用于 `flow.stage`），`flow` 是流程 id，`space` 是事项所在的空间，都可以写一个或一组。今日页没有事项，不能写条件。不满足就不显示。
- **声明时检查**：位置只有这三种；块要先用 `api.block` 声明、`display: true` 并带 `load` 和 `view`；`when.object` 要是本插件已注册的对象类型；同一个块在同一位置只能放一次；条件和位置不配（`stage` 用在别处、今日页写条件）也拒绝。声明错了，插件的代码加载失败，信任撤回。
- **取数**：网页先 `GET /api/slots?at=&item=&stage=` 拿到这一页要画的块，再逐块 `GET /api/slots/<插件>/<块>?at=&item=&stage=&object=`。宿主核对事项对这个人可读（不可读 404）、条件仍然满足、对象确实挂在这个事项上，然后按看页面的人和事项的空间构造 `PluginContext`（今日页用插件自己的空间），十五秒内调 `load`，结果按块的 `schema` 校验，再把 `view` 的结果按展示组件（[interactive-ui.md](kernel/interactive-ui.md)）校验，交互页 `page` 不能放。插件读不到、交回的内容不合 schema、画错都只是这一块报 502，网页在那一块里写原因和“重试”，别的块和页面照常。
- **画法**：网页用 `UiView` 画（和 `show` 交出的展示是同一个渲染器，Markdown 经 DOMPurify）。每块上面一行小字写插件名和对象标题；一块渲染出错由它自己的错误边界接住。
- **什么时候消失**：插槽在插件的代码加载时登记、卸下时清掉，所以插件停用、撤销信任、卸载或重新加载时插槽跟着消失，接口不再列出它，直接取数返回 404。只有在 omem 里运行的代码能声明插槽（隔离运行不能声明内容块）。设置 → 插件的卡片上写“放在页面上：事项页侧栏（ci_summary）”。

### 不在插件页里的时候

插件档案在别的会话里（比如飞书里 `/as english-tutor`）交出内容块时，宿主替本人新开一个这个插件的会话，把块放进去，工具结果里给 Agent 一个链接 `#/plugin/<id>?session=<会话>`，让它发给本人。配置了网页地址（`config.webUrl`，设置 → 设备 → 网页地址）时链接是完整地址，飞书里能直接打开；页面打开时停在那个会话上。同一个地址也让通知卡片里的页面链接能从飞书打开。

## 存储

表 `plugin_records`：`(plugin, user_id, collection, key)` 唯一，`data` 是 JSON，带 `space_id`、创建和更新时间，参与多设备合并。插件的服务端代码用 `ctx.store`，Agent 用 `plugin_query` / `plugin_put`（只能读写本次运行所属插件的数据）。不需要为插件写迁移。

成员只能在启用的插件档案对应的任务里用这两个工具。数据目录里的插件还要通过信任检查，并有该档案可用、声明了 `members: true` 的工具。工具按当前空间和运行人限定单条、列表和写入。其他空间已有同名键时要换一个键，不能覆盖。插件代码自己的 `ctx.store` 仍按插件和用户隔离。

表 `plugin_blocks`：插件自己的内容块（含答案）、提交的答案、判分结果、状态（open / submitted / shown）。提问和展示在 `asks` 和 `ui_views`。

设置按人存（每人改的只是自己的值，`PUT /api/plugins/:id/settings` 谁都能改自己的），存在插件记录的保留集合 `_settings` 里，按清单 `settings` 校验（单选只能是列出的值，数字在范围内），插件代码用 `ctx.settings()` 读、工具用 `ctx.saveSettings()` 改，Agent 和 `plugin_query` 读写不到这个集合。

插件升级或重新加载时，宿主刷新仍与最初播种或上次更新一致的技能（每个文件都还是插件那次放进去的样子，按技能库的 Git 记录判断），本人编辑过的继续用本人的版本。刷新只对内置插件和信任状态是“已信任”的插件（含永久信任、按目录信任的链接插件）：代码改了还没重新确认的插件、不带代码的场景包只补缺。技能库里同名但不是这个插件播种的副本（比如以前手动放进去的）不会被刷新，要让它跟随插件，先把整个目录移出，再重新加载插件让它补进来。

清单可以声明一个材料范围设置（如 `{ key: materialSpaces, label: 材料来自哪些空间, type: source-spaces, default: [] }`）。设置接口的 `fields[].options` 是当前用户可选的 `{ value: 空间id, label: 名称 }` 列表，保存值为 id 数组。留空时，三个材料工具 `search`、`list_sources`、`read_source` 沿用档案原有的只读范围。选择材料空间后，这三个工具可读所选空间和插件自己的空间，仍受用户权限及本轮授权约束。取消材料授权当场生效，清空选择后恢复档案范围。外壳的多选控件待接入。

进程内插件用 `ctx.materialSources(ids)` 批量核对当前可读材料的标题和行数。内容块的 `prepare(data, ctx, warnings)` 可以规范引用并向调用者报告被去掉的出处。需要一起提交的多条插件记录可放在 `ctx.store.transaction(async () => …)` 的回调里，里面只读写存储，不等网络。

逐题的作答、统计这类数据放插件存储，不写进记忆；偏好（“想多练听力”“喜欢商务场景”）由档案写成专属记忆。

## 页面

插件页面放在 `#/plugin/<id>`，外壳用 iframe 载入 `/plugins/<id>/`：

- iframe 带 `sandbox="allow-scripts allow-forms allow-popups"`、不给同源，页面拿不到本人的 Cookie、令牌和 localStorage，也不能直接调 `/api`。
- 页面经 `packages/plugin-sdk/client.ts`（postMessage）请求外壳，外壳只转发到 `/api/plugins/<id>/…`，其他路径拒绝。
- 外壳把主题 token（`--bg`、`--ink`、`--accent`……）和深浅色发给页面，主题切换时再发一次；页面字体、颜色与主站一致。
- 页面用 omem 自己的样式和组件，不另做一套：内置插件的页面直接引入 `web/src/styles.css`（`.btn`、`.btn.primary`、`.input`、`.textarea`、`.card`、`.badge`……）和 `web/src/ui` 里不依赖主站状态的组件（`UiSegmented`、`UiCheckbox`、`UiSelect`、`Skeleton`、`Icon`）；普通 HTML 页面引入 `/plugins/_sdk/omem.css`（构建时从 `styles.css` 复制）。SDK 画的表单和图表也用这些类，只补自己的布局。
- 外壳把服务端事件里和本插件有关的（`plugin`、`run`）转给页面，页面据此刷新；初始化时还带上路由的查询参数（`params.session` 指定打开哪个会话）。
- 页面调 `openSettings()` 让外壳打开设置弹窗；保存后页面收到 `settings: true` 的事件。
- 插件页面的静态文件带 `access-control-allow-origin: *`（沙箱里的 module script 要求跨源许可），只是公开的构建产物。`omem peer open` 的本机代理对 `Origin: null` 的请求只放行这些文件（`/plugins/<id>/…`、`/plugins/_sdk/…`，不含 `..` 和 `%`），并自己补上这个头，所以经过的中间设备是旧版本（2026-11-07 之前转发时会丢掉它）也能加载；页面的流在本机代理上走原始隧道。
- `pnpm run build` 最后运行 `scripts/build-plugins.ts`，用 Vite 把每个 `plugins/<id>/web/index.html` 构建到 `web/dist/plugins/<id>/`，再打包 SDK（`/plugins/_sdk/omem.js`、`omem.css`）。npm 发布包只带构建结果。宿主按构建目录里的 `index.html` 识别自带页面。
- `pnpm run dev` 由 Vite 在 `/plugins/<id>/` 直接提供源码（`web/vite-plugin-pages.ts`）。页面、SDK 和宿主的样式、组件都支持热更新。仅页面源码、SDK、`web/src`、依赖和 Vite 客户端允许跨源加载。数据目录里的插件页面仍由 API 提供。

### 插件接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/plugins` | 已加载的插件（导航用），含带来的规则、MCP 和渠道状态 |
| `GET` / `POST /api/plugins/pack` | 本人列出可打包对象 / 写出场景包 |
| `GET /api/plugins/:id/sessions` | 本人在这个插件里的会话 |
| `POST /api/plugins/:id/sessions` | 新会话（可指定插件里的档案，默认第一个） |
| `GET /api/plugins/:id/sessions/:cid` | 会话的消息、内容块（publicView + 结果）、是否在运行 |
| `POST /api/plugins/:id/sessions/:cid/messages` | 本人说一句话 |
| `POST /api/plugins/:id/blocks/:bid/submit` | 提交一个块 |
| `GET /api/plugins/:id/data/:collection` | 页面读插件存储（只读） |
| `POST /api/plugins/:id/call/:tool` | 页面调用插件自己的工具（以本人身份，限本插件标了 `page` 的工具） |
| `GET` / `PUT /api/plugins/:id/settings` | 设置项和当前值；保存一项或几项 |
| `POST` / `DELETE /api/plugins/:id/trust` | 信任数据目录插件的代码 / 撤销 |
| `GET /api/plugins/:id/services`、`POST …/services/:name/start`、`…/stop` | 服务状态与最近输出；启动、停止（代码未被信任时拒绝） |
| `POST` / `DELETE /api/plugins/:id/hooks/:name/secret` | 本人生成（返回只显示一次的密钥和地址）/ 撤销回调的密钥 |
| `POST /api/hooks/:plugin/:name/:secret` | 外部平台调回调（不用登录，见“回调”） |
| `POST /api/hooks/:plugin/:name` | 用 Bearer 或声明的请求头验证外部投递 |
| `GET /api/plugins/:id/hooks/:name/deliveries` | 本人查看最近的收件和处理结果，不返回正文或请求头 |
| `GET /api/plugins/:id/streams/:name`（WebSocket） | 流，只给本人，转到插件的服务 |
| `GET /api/plugins/:id/voice` | 语音能不能用（清单声明了没有、语音模型配好了没有） |
| `POST /api/plugins/:id/voice/realtime/secret`、`POST …/voice/live/sdp` | 外壳为页面开语音会话，带插件的说明、不带工具；外壳不替页面转发 |

## 英语学习插件

档案 `english-tutor` 按学习者画像出题、看提交结果点评、调整下一组。

### 材料出处和今日学习

- 题目、口语块、口语记录和评价可带 `material: { ref, title, summary }`。ref 保存为 `src:<id>#L起-L止`。从设备快照拉取的单行简写（如 `#L8`）核对后写作 `#L8-L8`。title 取自材料，summary 是陪练改写的中文简述。语音说明只采用简述。材料题的 `expression: { zh, en }` 随作答计入第一个知识点；口语评分按各 point 的 expression 记录。画像里 weak / due 的 expression 还含 material。
- `english_snapshot({ format: "json" })` 提供 `settings.materialSpaces`、`recentMaterials: [{ sourceId, ref, title, summary, lastUsedAt }]`、最近课程场景 recentScenes，以及 `todayLesson: { date, ready, theme?, link }`。题组提交、入题库、编课或安排口语时更新使用记录，同一材料取最新一次，最多 60 份。
- 规则“英语 · 今日学习”首次导入后停用，默认本人时区 08:00。启用后陪练先用 `list_sources(space, recent_days: 2)` 找近期材料，按行阅读，在 `english_lesson` 交课成功后用 `notify` 发送链接 `#/plugin/english?lesson=YYYY-MM-DD`。
- 页面用页面工具 `english_lesson_get({ date? })` 读某天的课程（不填是今天）：`{ today, lesson: { date, theme, expressions: [{ zh, en, material? }], speaking: { scene, goal?, material? }, items, updatedAt } | null }`，只给题数不给题目和答案。“做这组题”调 `english_next({ session_id, lessonDate })` 打开隐藏答案的题组，“练口语”调 `english_speaking_start({ session_id, ...speaking })`。通知链接 `#/plugin/english?lesson=<日期>` 打开那天的课程卡（`web/LessonCard.vue`）；题目、口语和说法上的“出自”（`web/MaterialLink.vue`）经外壳 `navigate` 打开 `#/sources/<id>?from=&to=`。`source-spaces` 设置在外壳的插件设置里是多选。
- 集合 lessons 每天一份；同日重生成同时替换当天的题库条目（bank 条目的 lessonDate 为日期）。满库时，旧课程题仍可从对应日期练习；优先腾出旧课程在题库里的位置。普通备题占满 300 条时，另保留当天这一组（最多 20 题）。

**题型**（`english_quiz` 的 `items[].type`）：

| 类型 | 页面 | 判分 |
| --- | --- | --- |
| `choice`：中选英、英选中、听音选意 | 单选，可带 `audio` | 宿主 |
| `cloze`：句子填空 | 输入，可多个可接受答案 | 宿主（忽略大小写、首尾标点、多余空格） |
| `dictation`：听写 | 播放 `audio` 后输入 | 宿主：按词比对，正确率 ≥ 0.9 算对 |
| `translate`：中译英、英译中 | 多行输入 | Agent（`english_grade`，0–1 分 + 点评 + 错误类型） |

每题带 `skill`（vocab / grammar / listening / translation / reading）、`level`（A1–C2）和 `points`（考的知识点，如 `word:bill`、`phrase:to-go`、`grammar:present-perfect`）。

**口语对话**（页面上“新练习”里和做题并列的一种方式）：选场景（可写这次想刻意练的说法），和语音模型把场景演一遍。

- 一次口语练习是一个内容块 `speaking`（`{ scene, goal?, material? }`）：页面用 `english_speaking_start` 放进会话（会话标题以“口语 · ”开头），陪练也可以用 `english_speaking` 交出一个。
- 开始时页面调 `english_speaking_brief` 取给语音模型的说明：扮演场景里的另一个人、按本人的口语等级说话（还没有就用练得最多的那项技能的等级）、把薄弱的单词和短语自然地带进对话、口音跟设置走、本人用中文问时简短用中文答再回到英文、中途不逐句纠错。然后 `omem.voice()`。
- 结束后对话记录作为这个块的答案提交：插件存进 `speaking` 记录，消息“【口语练习】……对话记录……”交给陪练；一句没说的不交，块留着可以再开始。
- 陪练按技能 `english-speaking` 评价，用 `english_speaking_grade` 交：CEFR 等级、四项 1–5 分（流利度、语法、词汇、得体，看不出的写 null）、给本人看的评价、涉及的知识点。等级把画像里的“口语”分数拉向它（第一次直接定，之后每次走 40%）；知识点按对错进画像，薄弱的之后会出现在题里。同一次再交一遍是更正，不重复计入。
- `english_snapshot` 多了口语的次数、近 7 天分钟数和最近一次评价。

**听力**用浏览器的 `speechSynthesis` 朗读，页面需要拿到朗读的原文，所以听写的原文会到达页面（不显示）；以后接服务端语音合成后可以只给音频。

**学习者画像**（宿主确定性维护，Agent 只读）：

- 作答记录 `attempts`：题目、类型、技能、等级、知识点、本人答案、对错、得分、错误类型、时间。
- 技能水平 `skills`：每项一个类 Elo 分（初始 1000）。题目等级换成难度（A1=700 … C2=1450），`期望 = 1 / (1 + 10^((难度 − 分数)/400))`，`分数 += 32 × (得分 − 期望)`；分数折算回 CEFR 等级。
- 知识点 `points`：见过几次、答对几次、连对次数、上次得分、上次对错和时间、错误类型计数。对错按题目自己的标准（听写 ≥ 0.9，其余 ≥ 0.7）。
- `english_snapshot` 汇总：各技能分数与等级、近 7 天与之前的正确率、薄弱知识点（见过 ≥ 2 次且正确率 < 60% 或最近一次答错）、该复习的知识点（上次答对、连对 n 次后超过 2^(n−1) 天没见，最多 30 天）、常见错误类型、最近 14 天每天的题数和正确率（页面画学习曲线也用它）。

出题方向由 Agent 决定（场景、题型比例、难度略高于当前水平、薄弱点占一部分），宿主只给数据。

**出题方式**（设置“出题方式”，默认题库）：

- **题库**：陪练用 `english_bank_add` 提前往题库（插件记录 `bank`，普通备题最多 300 题）里补题，标好场景、技能、等级和知识点。本人点“下一组”时，页面调 `english_next`，宿主当场按画像挑题放进会话，不用等模型：薄弱知识点 +3、该复习的 +2、同场景 +2、等级与本人相同或高一级 +1、低于本人 −1；同一类题不超过一半（翻译不超过四分之一，它要等陪练评分），同一知识点尽量不重复；挑走的题从题库删掉。题库里这个场景的题不到半组、或总数不够一组时不出，页面改请陪练现出。提交后的消息告诉陪练“不要出下一组，题库剩多少，补到约三组的量”，陪练这一轮只点评和补题。选了“侧重”的新练习也交给陪练现出。
- **陪练现出**：每组由陪练用 `english_quiz` 出，最贴合刚才的结果，但每组要等一两分钟。

其余设置：每组题数、朗读口音（美式 / 英式）和语速、每天目标题数（学习情况里显示今天完成了多少）。

## 分期

1. **第一期**（2026-10-28）：清单与加载、插件档案进 Agent 列表、插件存储、内容块协议、插件页 iframe 与 SDK、英语插件（四种题型、宿主判分、Agent 评翻译、画像与学习曲线）。
2. **第二期**（2026-10-28）：插件设置；宿主通用块（当时的 `plugin_form`、`plugin_chart`，2026-11-08 起由 `ask_user` 的表单和 `show` 代替）和默认插件页；数据目录里的声明式插件；英语题库（陪练补题、宿主按画像选题）；插件会话链接与网页地址（飞书里交出的块转成练习页链接）。
   还没做：内容块在问答页和运行详情里显示、“每日练习”规则模板、服务端语音合成（听写原文就不用发到页面）。
3. **第三期**（2026-10-28）：数据目录里带代码的插件与信任确认（代码哈希，改了重新确认，撤销立即卸载）；`services`（按需启动、空闲停止、清理遗留进程、输出可看）与 `streams`（本人鉴权后转发 WebSocket，外壳中继给沙箱页面）；`approval: true` 的插件工具每次等本人批准；`packages/plugin-sdk/service.mjs` 和 `/plugins/_sdk/omem.js` 让数据目录插件不装包也能写服务和页面；设置 → 插件。
   还没做：服务作为 MCP 服务器直接给 Agent 提供工具（现在经 `server.ts` 的工具转一层）；截屏、输入这类系统相关的现成插件。
4. **语音**（2026-11-11）：清单 `voice: true`，SDK 的 `omem.voice()` / `voiceStatus()`，外壳拿麦克风和连接、只给页面转写；英语练习的“口语对话”（`speaking` 块、陪练按 `english-speaking` 评价、口语进画像），代替原来网页上单独的“口语”页和 `speaking-coach` 角色。`omem peer open` 下插件页面的文件和流（本机代理放行沙箱的跨域请求并补上跨域头）。
5. **插槽和开发**（2026-11-16）：`api.slot` 把展示块放到事项页侧栏、流程阶段下面和今日页；`omem plugin link` / `unlink`（不复制、按目录信任、改了自动重新加载、不随设备同步）；从源码安装时先列出命令、本人确认后在隔离的子进程里装依赖并构建；清单 `server` 指定服务端文件。
   还没做：内置的 GitHub 插件没有放插槽。

## 读一种新格式

在清单声明 `permissions.sourceParser: true`，在服务端用 `api.sourceParser({ id, label, match, parse })` 注册。上传按扩展名或随请求传来的 MIME 类型匹配，磁盘文件按扩展名匹配。URL 用 `match.urlPatterns` 匹配完整地址，`*` 可跨路径。每个插件只在其声明的空间内生效；没有指定空间时可用于各空间。

多个插件匹配时先看 `documents.parserOrder`，例如 `["formats:jsonl"]`，其余按注册先后。接管已知文档、图片、代码和配置文件，或 HTML 网页和飞书文档，要把解析器的全名列入这个配置。未知扩展名的文本仍有内置纯文本兜底。

`parse(ctx, { name, url?, mimeType?, bytes })` 返回 Markdown 正文 `text`，可附 `title` 和最多 32 个展示字段 `meta`（键最多 64 字符、值最多 512 字符）。每次输入最多 200 MiB，正文最多 800 万个 UTF-16 码元，调用时限 15 秒。单文件上传、CLI 文件和目录导入、`import_url` 共用这套规则。目录子进程按清单选择解析器，经同一 IPC 通道送出命中的文件。隔离插件在已启动的插件进程里解析整批文件。

`GET /api/sources/parsers` 返回当前用户可见的解析器，加 `?space=personal` 只看指定空间。示例条目如下。

```json
{"id":"formats:jsonl","label":"逐行 JSON 记录","plugin":"formats","version":"1","match":{"extensions":[".jsonl"],"mimeTypes":["application/x-ndjson"],"urlPatterns":["https://*/*.jsonl"]},"lastError":null}
```

打开 `GET /api/sources/:id`，从 `source.meta` 取解析器版本、展示字段和行号。版本优先用安装版本，再用清单版本；两者都没有时记插件代码哈希。例如，两条记录各占两行时，返回的元数据包含以下字段。

```json
{"parser":{"id":"formats:jsonl","version":"1"},"display":{"kind":"records","items":[{"title":"订单","lines":[1,2]},{"title":"退款","lines":[3,4]}]}}
```

表格使用 `{"kind":"table","columns":["名称"],"rowLines":[[1,2],[3,4]]}`。行号从 1 起，包含两端，最多 2 万条。记录的展示顺序可以和正文顺序不同。检索、引用、注入检测都读同一份正文。重新建索引时按保存的行范围切分。停用插件后，已有材料仍可读；再次导入原文件时按当时启用的解析器和内置规则重新解析。返回越界行号或抛错会保留上一版材料。

## 处理材料

`api.materialFilter` 让插件在材料存下来之前、移到团队空间之前看一遍：不收、只收下不整理、改给谁看、打码、改写正文、贴标签。设计和宿主那边的细节在[采集与隐私](context/capture-privacy.md)第 5、12 节，完整例子是 [guardkit](../../examples/plugins/guardkit/README.md)。进程内和隔离运行都能用。

清单里写它看什么、能做什么，本人信任时看到的就是这几行：

```yaml
permissions:
  material:
    kinds: [chat, doc]          # chat doc web event meeting note
    moments: [collect, share]   # collect 存下来之前；share 移到团队空间之前
    can: [redact, tags]         # skip store scope redact text tags
```

```js
api.materialFilter({
  id: "payroll", label: "薪酬信息",
  kinds: ["chat", "doc"], moments: ["collect", "share"], can: ["redact", "tags"],
  onError: "hold",
  async check(ctx, batch) {
    return batch.items.map((it) => ({ id: it.id, redact: findSalary(it.text), tags: ["提到薪资"], reason: "提到薪资" }));
  },
});
```

**拿到什么**：`batch` 只有这一批的内容（一次最多 100 条或 20 万字），和 `kind`、`moment`、`from`（飞书、网页、上传、剪藏……）、`team`（是不是放进团队空间）、`title`、`url`。没有别的材料，也没有是谁的。`ctx` 有 `signal` 和本人给这个插件填的 `settings`。

**要还什么**：每条一个结果，用 `id` 对上。

| 字段 | 作用 | 要声明 |
| --- | --- | --- |
| `keep: "skip"` | 不收，不落库 | `skip` |
| `keep: "store"` | 收下能搜到，不整理 | `store` |
| `scope` | `private` 仅私下、`mine` 跟着我、`team` 可以共享。聊天按整个会话算 | `scope` |
| `redact: [{ start, end, label }]` | 只给位置，宿主写成“［已隐去：薪资］” | `redact` |
| `text` | 改写正文，和 `redact` 只能给一样 | `text` |
| `tags` | 标签，每条最多 10 个 | `tags` |
| `reason` | 给材料的主人看的原因，截到 60 字。写为什么，不要把内容写进去 | 不用 |

少一条、多一条、位置越界或重叠、用了没声明的结果，这一整批都不算，按没响应处理。

**没响应时**：每批最多 5 秒。隔离运行的进程退出了会自动重启一次（一分钟内不再重启第二次）。还不行就看 `onError`，本人能改：

- `hold` 停住等：不收，也不往前读，恢复后补上；半小时没好就通知本人和受影响的成员。只贴标签的之外默认这样。
- `pass` 先收下，恢复后补处理。只贴标签的默认这样。

装好、信任以后它还什么都看不到，要本人在插件卡的“处理材料”里打开。打开时把当时的声明一起记下：代码没加载成功、改动后还没重新信任时，宿主照这份声明停住等，不会当成没有这个插件。停用或卸载插件才算不再经过它。

从设置页移除插件时先停止代码，清理采集规则后才删除安装目录或链接。采集规则保存失败时恢复原插件，修好配置后可再次移除。

## 加一种 Wiki 页面类型

清单声明 `permissions.wikiPageKind: true`。在服务端注册 `api.wikiPageKind({ kind, label, describe, template, check?, upkeep? })`。类型名全局唯一。规划角色会看到各类型及其用途，写作角色还能看到选中类型的 Markdown 模板。模板用来指导写作，宿主按通常的方式校验引用并保存草稿。

`check(ctx, { slug, title, body })` 返回 `[{ line?, message }]`。返回的问题随宿主检查一起交回写作者修改。检查抛错或超过 15 秒时记录错误，写作继续。`upkeep.everyDays` 指定距离最近更新或核对多久安排检查，`onSourcesChanged: false` 关闭按引用变化触发的维护，未指定时沿用原有规则。类型注销后，已有页面仍可按原类型编辑。

`GET /api/wiki/kinds` 同时返回内置类型与用户可见的插件类型，加 `?space=personal` 可限定空间，示例条目如下。

```json
{"kind":"api-reference","label":"接口说明","describe":"说明调用一个接口需要哪些参数，以及调用后会收到什么。","plugin":"formats","hasTemplate":true,"upkeep":{"everyDays":30,"onSourcesChanged":true}}
```

仓库示例可用 `omem plugin install examples/plugins/formats` 安装。信任后上传包含 `{"title":"订单","body":"已创建"}` 的 JSONL 文件，或让写作角色按“接口说明”写一页。示例代码见 [formats/server.mjs](../../examples/plugins/formats/server.mjs)。

## 加一个通知出口

宿主决定收件人和投递时间。插件通过 `api.notifier` 登记出口，本人信任插件后，成员还要为自己的账号打开出口。清单在 `permissions.notify` 下分别声明 `deliver: true` 和 `ask: true`。只声明前一项可以发送普通通知。已信任的开发目录增加通知权限也需要重新确认。

`resolve(user, signal)` 收到成员 id 和绑定身份的 provider、subject，返回 `{ ok, hint? }`。宿主只向启用的出口投递符合最低紧急程度的通知。静默通知留在网页，普通通知在免打扰结束后补送，延后汇总的通知在宿主释放时进入队列。发送时宿主再次核对设置和可达性。

`deliver(n, signal)` 收到标题、Markdown 正文、链接、收件人、紧急程度和稳定的 `dedupKey`。有关联事项时，`about` 给出事项标题和网页链接。返回的 `ref` 是平台消息标识。通知的新状态调用 `update(ref, n, signal)`；省略更新方法或回执时，新状态保留在网页。宿主按出口保存投递结果，成功后网页将通知记为已推送。回调超时为 15 秒，失败后按退避时间重试，最多尝试六次。平台可能在宿主超时前已经收下消息，插件应使用去重键避免重复创建。

`ask(a, signal)` 额外收到提问种类、选项标签、表单字段、是否允许文字、是否要求批准和有效期。回答入口先在外部平台验证操作人，再传回其绑定身份。例如：

```ts
await api.answerAsk({
  notifier: "file", ref: platformMessageId,
  user: { provider: "local-demo", subject: authenticatedSubject },
  choice: 0
});
```

选项从 0 开始，表单用 `values`，文字用 `text`。审批必须明确传 `approved`。宿主按插件、出口、回执及成员找到投递记录，核对投递当时与现在的身份绑定、白名单和提问状态，然后走网页的回答路径。收件人身份来自平台认证的事件。收到的 HTTP 请求自行填写的 subject 不能当作这个身份。提问被回答、过期或撤回后，宿主用 `retract(ref, signal)` 关闭外部消息。插件暂时停用时保留撤回请求，重新启用后继续关闭旧卡。

每个出口的 `askKinds` 默认只有 `question`，包含普通选择、确认和表单。建议使用 `suggestion`，工具审批使用 `approval`，宿主处理的决定按处理器单独列出，如 `handler:command-gate` 和 `handler:flow-stage`。成员可以传空数组只收通知。工具审批和带处理器的提问由本人逐成员、逐出口授权。本人通过设置接口指定成员和种类，成员可以在获准范围内调整偏好。宿主在投递和回答时都会复核授权。设置接口只返回该成员已选择且当前获准的提问种类。旧设置里未经授权的审批偏好会在下次保存时清除。

### 用文件试发和试答

将 `examples/plugins/localnotice` 复制到数据目录的 `plugins/`，在插件设置中信任并以隔离模式运行。用 `omem user link owner local-demo operator` 绑定这个示例的本机使用者。在已登录的账号下调用：

| 请求 | 用法 |
| --- | --- |
| `GET /api/notify/outlets` | 查看内置网页、飞书和已注册的插件出口。每行有可达性和原因、是否支持提问、个人设置、最近推送时间。插件出口另提供最近错误和试发，内置出口试发返回 404。 |
| `PUT /api/notify/outlets` | 传 `{"outlets":[{"id":"localnotice:file","minUrgency":"normal","askKinds":["question"]}]}` 替换自己的插件出口列表。最低紧急程度可选 later、normal、urgent。移除一行即关闭。本人可另传成员的 userId。 |
| `POST /api/notify/outlets/localnotice:file/test` | 用当前账号试发。查看数据目录 `plugin-data/localnotice/<回执>.json`，同一条通知的更新写回同一个文件。 |
| `POST /api/plugins/localnotice/call/localnotice_answer` | 本人手动传 `{"ref":"提问回执","choice":0}` 模拟点击。回答后文件变为 `{"closed":true}`。示例只模拟选项。 |

## 流程的完成信号

清单声明 `permissions.flow.signal: true`，注册 `api.flowSignal({ id, name, describe, params?, check })`。流程写 `by: wait` 或 `by: owner`，完成条件写 `done: { signal: "stagekit:mark", with: { file: ready.txt } }`。保存和校验只检查新增或改过参数的能力；与已保存版本同阶段引用及有效 with 参数一致的能力原样保留。校验结果的 unavailableReferences 单独提示停用的运行器和信号，不算错误。事项本人可手动完成。

待启用的流程草稿按结构读取，插件停用后仍在 `GET /api/flows` 的 `drafts` 中展示。含运行器的定义改名后仍须本人确认；启用时重新按已保存定义校验引用，新增或改参的停用能力会被拒绝。

`check(ctx, signal)` 收到事项的 id、标题、空间，阶段 id、名称和开始时间，with 参数，以及事项本人可读、属于同一空间的材料引用。返回 `{ done, evidence?, waitingOn?, recheckAfterSec? }`。证据是 `{ text, link? }[]`，链接支持 HTTP、HTTPS、网页内路径和材料引用。宿主落库、写日志与审计，经过原有完成和关卡路径推进。

信号和 Git 共用巡检入口，阶段进入时也检查。Git 核对独立返回。插件信号同时最多问三段，每批轮转最多 32 段，一批最多 7.5 秒：前 2.5 秒里开始的才问（给每次询问留足五秒），没轮到的下一批接着问。同一阶段不并发问，每次最多五秒；默认一分钟再问，插件建议间隔限定在 10–3600 秒。失败从三十秒起指数退避，最多一小时，显示“问不到”。停用后显示“等的信号现在没人能判断”。Git 的两个信号保持原有提交核对方式。

## 插件承担一个阶段

清单声明 `permissions.flow.run: true`，注册 `api.stageRunner({ id, name, describe, params?, start, check?, cancel? })`。流程写 `by: { runner: "stagekit:write", with: {} }`，budget.minutes 是从阶段开始计算的时限。只有本人可通过 `PUT /api/flows/:id` 提交共享流程定义，也可以让自己的助手用 `save_flow` 提交。每个带运行器的新版本都先生成确认卡，逐段列出阶段名、运行器全名和插件声明的用途。本人点「启用」后才保存该版本并授权运行。

`start(ctx, signal)` 除信号上下文外收到 attempt、idempotencyKey 和插件自己的 settings，返回 `{ ref, status, summary?, evidence? }`，status 为 running、done 或 failed。同一键重复调用必须返回同一作业，包括外部写成功、宿主还没拿到回执就重启的情况。插件负责动作幂等；宿主保存同一条 flow-runner 运行和回执，恢复时用原键，有回执后优先调用 check(ref, signal)。

长作业每三十秒检查，等待期间释放运行槽。每个回调最多五秒；期限到了用 cancel(ref, signal) 取消已知作业，取消最多五秒。失败写运行错误，阶段卡住；完成经 reportStage 交付，保留运行链接与证据，照常经过本人确认和结果检查。运行器没有模型和 omem 工具令牌，凭据放插件自己的设置。

## 阶段完成前的检查

清单声明 `permissions.flow.gate: true`，注册 `api.stageGate({ id, name, describe, applies?, review })`。applies.flows 和 applies.stages 限定适用范围。默认没有检查，本人用 `PUT /api/flows/:id/checks` 保存启用列表：

```json
[{"id":"stagekit:word","stages":["write"],"mandatory":true}]
```

stages 省略时，检查覆盖插件声明范围内的全部阶段。每次成功加载插件后，宿主保存该检查最近声明的流程、阶段和空间。停用期间沿用这份范围。旧配置先沿用已保存的范围；若从未记录范围且插件已停用，宿主先排除本人未选的阶段及清单范围外的空间。其余阶段遇到历史强制项时等待本人处理，流程设置的 `pendingCheckScopes` 和阶段卡片都说明原因。本人可重新加载插件以恢复范围，或调整启用配置后重新交结果。mandatory 是本人启用时选的强制性，默认 false；空数组关闭检查。新增或改过 stages、mandatory 的检查校验流程、阶段、注册能力及适用范围；原样检查保留，校验结果与流程列表的 unavailableChecks 列出停用项。最多三十条且不重复。

宿主完成规则和签字先通过，再按能力全名排序检查。review(ctx, signal) 收到事项、阶段、结果的 summary 和 evidence、承担者 by。返回 `{ ok: true }` 或 `{ ok: false, reason, evidence? }`。每条最多两秒，整条链最多八秒。否决使阶段卡住，原因和证据给本人及承担者看；强制检查出错、超时或插件停用时暂停，非强制错误记日志后放行。插件不能放宽宿主拒绝、验收或签字。

拦下后给本人“仍然通过 / 等处理”卡片。仍然通过只处理这一次保存的完成结果，记录被越过的检查与审计；下一件事或重开的尝试重新检查。阶段结果变了，旧卡片失效。

## 声明式 ACP 后端

在 plugin.yaml 的 backends 中声明后端。即使没有 server 文件，启动命令也是代码，信任后才能选择。

```yaml
backends:
  - id: helper
    name: 本机助手
    command: demo-acp
    args: [serve]
    env: [DEMO_API_KEY]
    install: 安装 demo-acp 命令行
    launchConfig: { env: DEMO_CONFIG, model: model, effort: effort }
    egressHosts: [api.example.org]
```

id 自动变成 `<插件>:<id>`，与内置后端进入同一个目录。还可声明 archiveArgs、sessionHistory、npm、model、effort、skills 和 account。sessionHistory 沿用 codex-rollout 格式；account 沿用账号目录、登录、状态、退出及 tokenEnv 契约。env 只写变量名，值使用运行环境和账号设置，不写清单。

后端可加 `quota: { command, args, mapping? }`，由受信任的只读命令读取额度，不启动模型回合。省略 mapping 时 stdout 输出 `{ windows: QuotaWindow[] }`；每个窗口有 name、usedPercent，可带 model、models、windowMinutes、resetsAt（ISO）。mapping 提供 items、model、usedPercent、resetsAt 的字符串路径数组，以及 windowMinutes 和 resetUnit（seconds / milliseconds / iso）；items 指向模型数组，其余路径相对每个模型，缺少用量的模型跳过。命令继承所用账号的环境、沙箱和网络策略，20 秒超时、最多 1 MiB 输出；后台沿用额度缓存，不把诊断输出当额度。后端专属接口与字段路径保存在插件清单中。

完整声明进入信任指纹，按目录信任的开发插件修改后端声明也要重新确认。卸载、停用或撤销信任立即移出目录，已保存配置保留来源，走后端不可用路径；旧命令不能继续启动。差异由目录字段和 ACP 能力表达。

`GET /api/settings?section=ai` 的 agents 与 `GET /api/profile-options` 的 backends 条目含 `pluginBackend: { plugin, name, available, reason? }`。`GET /api/plugins` 列出后端和启动命令供信任页核对。`GET /api/flows` 返回 signals、runners、gates，流程行含 checks；阶段详情含 pluginEvidence、gateReview、waitingSignal 与运行链接。网页（流程定义页、事项的流程、设置 → AI）按这些字段显示：流程定义页的停用标记来自校验的 unavailableReferences 和列表的 unavailableChecks，信号名称来自 stageSummaries；事项的运行器和信号名称来自 carrier.runner、waitingSignal；被拦下阶段的“还在等 / 选了什么、什么时候”来自 gateReview.ask；后端的停用来自 unavailableBackends。只有运行器的用途和检查的名称仍从 `GET /api/flows` 的 runners、gates 读（事项阶段只带 id）。

最小文件示例见 [stagekit](../../examples/plugins/stagekit/README.md)。选择隔离模式，按示例先启用检查，再写 ready 标记。运行器参数 verified 为 false 时写“待复核”，本人可在否决卡上越过这一次；省略参数时写“已验证”。

流程接口直接携带能力标识：定义的 stageSummaries 含 runner / signal 的 id、name 和 params，事项阶段的 carrier.runner 与 waitingSignal 含 id、name。停用时保留 id，name 回退到 id。

检查拦下的阶段通过 gateReview.ask 提供卡片状态、override（仍然通过）或 hold（等处理）和 answeredAt；事项查看者能读，只有本人能答。越过检查后保留结果供查看，重开后清除。

`GET /api/settings` 的 AI 或助手区域增加 `unavailableBackends: [{ id, name, pluginBackend: { plugin, name, available: false, reason } }]`。默认后端、角色、档位、档案、fallback、任务选型候选、角色模型和评审轮换引用的停用插件后端均保留来源与原因；重新启用后移出不可用清单。

向量状态 `GET /api/search/providers` 的 embeddings 增加 `embedded: { chunks, memories, total }`：库内非工作区分块和 active 记忆已有的向量数量，提供者关闭或停用时仍显示留存数量。pending 保持当前提供者范围的待算数量，`queues` 按类拆开：`[{ id, label, pending, refused?, reason? }]`，`refused` 是服务不收、等着再试的条数，`reason` 是最近一次的理由。两种已有数量分别读取 chunks_vector_space、memories_embedded 部分索引，不读取向量内容。`recut` 是还在用旧的分法、等着后台重新分段的群聊数，和选没选提供者无关。

`POST /api/search/rerank/test`：给 api 时整份使用请求的 api，不继承已保存 api 的字段；字段为 null 时清掉，之后应用字段默认值。api 整体为 null 时清掉检测配置。省略 api 才使用已保存值；检测不写设置。改用环境变量可传 `{ api: { model: "rank", url: "https://example.org/v1", keyRef: null, apiKeyEnv: "DEMO_RANK_KEY" } }`。

知识设置查看成员也能读取 settings 的后端摘要、插件来源与 unavailableBackends，命令、参数、环境变量、路径及密钥仅本人可见。后端 probe 的普通成员请求只读缓存，没有缓存返回空能力列表；refresh=true 仍只给本人。检索提供者状态 GET /api/search/providers 原本已有知识查看权限，继续返回裁剪后的列表。
