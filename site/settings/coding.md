# 编码、评审、预览与远程

这一页管代码交办怎么自动往前走、每个仓库怎么装依赖和跑检查、请谁来评审、怎么打开页面和编辑器，以及远程浏览器、桌面和手机。

用法见功能页：[编码](../features/coding)、[交办与评审](../features/review)、[工作分支与同步](../features/git)、[VS Code 与预览](../features/ide)、[引用与修改点](../features/quotes)、[界面设计协作](../features/uidesign)、[浏览器扩展](../features/chrome)、[远程操作](../features/remote)。

这些设置分在五个地方：

| 在哪改 | 管什么 |
| --- | --- |
| **设置 → 助手 → 推进工作** | 自动改到第几轮、额度用完怎么办、方案先行、盯 CI、查界面规范 |
| **设置 → 知识 → 空间**，选中仓库空间 | 这个仓库的目录、检查命令、预览命令、学到的约定、界面设计 |
| **Agent → 评审** | 有哪些评审项、什么级别的问题要再改、换不换模型复审 |
| **设置 → 渠道与协作 → 设备** | 安装桌面和 Android 控制、把预览给别人看 |
| **`~/.omem/config.json`** | 界面上没有的上限和开关，见[深度定制](#深度定制) |

## 装好后通常要设的

仓库挂上空间就能交办，准备依赖和评审都有默认做法。建议先补这几项：

| 设置 | 在哪改 | 为什么 |
| --- | --- | --- |
| **检查命令** | 仓库空间 → 检查命令 | 默认是空的。不填时没有宿主跑的检查，评审只能看编码 Agent 自己写的验证 |
| **预览命令** | 仓库空间 → 预览命令 | 不填就没有命令可起，交办页打不开预览 |
| **编码和评审用哪个 AI** | Agent 页的“编码与评审”一组 | 编码给强模型；评审尽量用另一家的 |
| **GitHub 连接** | 账号 → 已连接的应用 | 盯 CI、把评审意见发到合并请求都要它 |

## 每个仓库自己的设置

位置：**设置 → 知识 → 空间**，选中一个代码仓库空间。空间本身怎么建、代码索引怎么更新见[知识设置](./knowledge)。

### 目录和命令

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **仓库目录** | 点 **换目录** 填同一个仓库的另一份克隆 | 想改用你平时开发、已经装好依赖的那份 |
| **检出的分支** | 点 **切换** 选分支 | 改仓库目录现在停在哪条分支。目录有没提交的改动时不切 |
| **检查命令**<br>`checkCommand` | 一条命令，**默认空** | 每轮编码后由宿主运行，结果交给评审 |
| **准备命令**<br>`setupCommand` | **按锁文件自动选** / 自己写 / `none` 不准备 | 装依赖要额外步骤，或者仓库不需要装 |
| **预览命令**<br>`previewCommands` | 一行一条，**默认空** | 有页面要看的仓库都值得填 |
| **设备的外部 Agent 可以运行的命令**<br>`peerCommands` | 一行一条 `名字: 命令`，**默认空** | 别的设备上的 Agent 用 `--peer` 来这里编码时，除了检查和准备命令还要跑别的 |

- **换目录的条件**：两份克隆的 `git remote` 要相同。这个仓库还有没确认的交办时，先处理或丢弃再换。
- **检查命令里能用的变量**：`OMEM_BASE` 是这次改动的起点，适合只查改过的文件，例如 `git diff --name-only $OMEM_BASE`。往 `$OMEM_ARTIFACTS` 目录里写的截图、报告会附到交办上。运行环境带 `CI=1`。
- **自动选的准备命令**：

  | 锁文件 | 运行 |
  | --- | --- |
  | pnpm | `pnpm install --frozen-lockfile --prefer-offline` |
  | yarn | `yarn install --frozen-lockfile` |
  | bun | `bun install --frozen-lockfile` |
  | npm | `npm ci` |

  锁文件和命令都没变时跳过，不重装。

### 四种命令怎么写

一个前后端分目录的仓库可以这样填：

| 设置 | 示例 |
| --- | --- |
| **检查命令** | `pnpm typecheck && pnpm test` |
| **准备命令** | `pnpm install --frozen-lockfile && pnpm run codegen` |

检查命令只有一行，几步用 `&&` 连起来，任何一步退出码不是 0 都算没过。只想测改到的文件时用 `OMEM_BASE`：

```bash
npx vitest related --run $(git diff --name-only --diff-filter=d $OMEM_BASE -- '*.ts')
```

设备的外部 Agent 可以运行的命令一行一条，名字在前：

```text
test: npx vitest run
lint: npx eslint src
```

名字用字母、数字、下划线和连字符。它只能按名字跑这里列出的，后面可以加文件路径、选项这类参数，不能自己拼命令。

预览命令看下一节。

### 预览命令怎么写

填平时启动开发服务的命令，一般不用管端口，omem 会自己找它监听了哪些：

```text
主站: pnpm --dir apps/main dev & pnpm --dir apps/sub dev & wait
商家后台@5173: pnpm --dir apps/admin dev:all
# 井号开头的行忽略
H5: pnpm --dir wap/h5 dev
```

同一个仓库同时只开一个预览。

- **名字**：写在第一个冒号前面。只有一条命令时可以不写。
- **主端口**：一条命令起了几个服务时，写成 `名字@主端口: 命令`，点预览就打开那个端口。
- **命令里能用的变量**：

  | 变量 | 内容 |
  | --- | --- |
  | `OMEM_PREVIEW` | 固定是 `1`，脚本里可以据此判断自己在预览 |
  | `OMEM_PREVIEW_ID` | 这次预览的编号 |
  | `OMEM_PREVIEW_BASE` | 页面的基础路径：经预览端口打开时是 `/pv/<编号>/`，否则是 `/` |
  | `OMEM_PREVIEW_PORT`、`OMEM_PREVIEW_URL` | 浏览器从哪个端口、哪个地址访问。只有经预览端口打开时才有，给需要指定端口的热更新客户端用 |

要经预览端口给别人看时，让开发服务用 `OMEM_PREVIEW_BASE` 作基础路径，例如 Vite 项目：

```text
主站: pnpm vite --host 127.0.0.1 --base "$OMEM_PREVIEW_BASE"
```

不能设基础路径的项目不用改命令，开[直通端口](#把预览给别人看)就行。

### 方案、提交和学到的约定

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **这个仓库的交办总是先写方案**<br>`design` | 开 / **关** | 核心仓库，想每次都先看方案 |
| **本人直接提交后，把提交挂到在办事项**<br>`commitClaim` | **开** / 关 | 你的提交常被挂错事项 |
| **学到的约定** | 逐条添加、启用、关闭、编辑、删除 | 把“新接口必须带超时”这类规矩交给评审守着 |

一条约定包括：

- **约定**：10 到 200 字，写给编码和评审看。
- **模式**（可不填）：一个 JavaScript 正则。填了以后宿主每轮直接扫新增的代码行，不靠模型记得。
- **适用路径**（可不填）：逗号分隔的相对路径，例如 `src/api/**, src/server/**`。

omem 自己发现的约定来自评审：同类问题在两次不同的交办里都改过，就自动启用一条。每条写着命中几次、来自哪次交办，不合适就关掉。

### 工作区

不需要设置。每个仓库最多 4 个工作区，放在数据目录的 `workspaces/<空间>/` 下，仓库空间里能看到每个是空闲、借出还是不可用。四个都占着时，omem 先收回闲着的，仍然没有就给这次交办临时建一个。

## 编码自动推进

自动改到第几轮、额度用完怎么办、先出方案还是直接改、推送后盯 CI、交任务时查界面规范，都在
**设置 → 助手 → 推进工作**，和事项、流程的自动推进放在一页：[推进工作与自检](./advance#推进工作)。

### 成员同时能交办几件

**设置 → AI → 后端与模型 → 并行** 的“每位成员交办的编码同时最多”（`agents.capacity.codePerMember`），1–16，默认 **2**。你自己不受限。其余并行上限见 [AI 设置](./ai)。

## 评审

位置：**Agent → 评审**，这些不在设置页里。改动立即用于下一轮评审。

### 有哪些评审项

每一项是一个 Agent 档案加上面这几个字段：

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **简称** | 最多 12 个字 | 概览页和卡片上显示的名字 |
| **什么时候提醒负责人考虑它** | 条件，**空着就由负责人自己判断** | 某类改动希望负责人每次都想到它 |
| **给负责人的一句话** | 最多 2000 字 | 说清它擅长看什么、什么时候不用请 |
| **什么级别的问题要求再改一轮** | 阻断 / **严重及以上** / 一般及以上 | 想更松或更严 |
| **用哪个 AI** | 在它的档案页里选 | 编码和评审想用不同厂商的模型 |

内置的六项是功能（`reviewer`）、业务（`review-business`）、架构（`review-arch`）、规范（`review-style`）、历史（`review-history`）和精简（`review-simplify`）。

**加一项自己的**：

1. 在 Agent 页建一个档案，写清它查什么、怎样算问题，做法见 [Agent 档案与技能](./agents)。
2. 回到 **Agent → 评审**，点 **加专项评审**，选这个档案、起简称。
3. 设条件，例如“改动路径 包含 `auth`”。评审只有只读工具，不会改代码。

不要了点 **不再用作评审项**，档案还在。插件带的评审项会自己出现，例如界面规范（`uidesign-checker`）。

条件里能用的字段：

| 字段 | 比较方式 |
| --- | --- |
| 改动行数、有效代码改动行数、改动文件数、改动仓库数 | 大于等于、小于等于、等于 |
| 改动路径、任务文字 | 包含、开头是、结尾是等 |
| 仓库检查通过了没有、仓库有没有界面设计规范 | 是 / 否 |

条件可以用“全部满足”“任一满足”“不满足”嵌套。它只是提醒，请不请由评审负责人看改动决定；你在交办里点名的一定会请。

### 几个会话一起看

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **几个会话**<br>`review.sessions` | **合在一起看**（`auto`）/ 两个会话同时看（`two`）/ 每项各开一个（`separate`） | 想让两台机器一起评审，选“两个会话同时看” |

- **合在一起看**：内置的几项由一个会话看完，代码只读一遍，每一项照样各交一份结论。改动很大或风险高时，评审负责人会分一部分给第二个会话。
- **两台机器一起评审**：选“两个会话同时看”，再把另一台设备的后端放进下面的“复审用的模型列表”。那台机器不用检出代码，经 omem 读这台机器上的；它跑不了测试。它关着时，这几项由本机的 AI 补上。
- **总是单独看的**：你自己加的专项评审，和你点名了 AI 的评审项。

### 多久全部重审一次

**每隔几轮全部评审项重审一次**（`review.rereviewAllEvery`），1–10，默认 **2**。其余轮次只重审和修改有关的评审项。调大省额度，调小更稳。

### 换模型复审

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **编码和评审同一家模型时**<br>`review.crossFamily` | 不管（`off`）/ **尽量换成别家的模型**（`prefer`）/ 换不了就标出来（`require`） | 只有一家模型可用，选“不管” |
| **复审用的模型列表**<br>`review.rotation` | 最多 12 个，**默认空** | 想让后面几轮、或同时看的第二个会话换个模型。空着就不复看、不换 |
| **编码评审排除的模型**<br>`review.excludedModels` | 每行一个名称片段，**默认空** | 某个模型最近评得不好，写它名字的一段就整个跳过 |

单次想换，在交办页的 **之后的评审** 里选，或直接对助手说“后面的评审换个模型”。

### 评审意见发到代码平台

没有单独的开关。事项上挂着合并请求、启用了能评审它的插件（内置 GitHub）、你在账号页连接过，概览页就会出现发布按钮。只有主人能发，每次都要在确认卡上逐条选。讨论每 5 分钟读回一次。

## 预览和编辑器

### 把预览给别人看

位置：**设置 → 渠道与协作 → 设备 → 把预览给别人看**，配置键在 `preview` 下，只有主人能改。两种端口都不开时，预览只有你自己打得开。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **预览端口**<br>`port` | 一个端口，例如 4320，**默认不开** | 开发服务能设基础路径，预览命令里用了 `OMEM_PREVIEW_BASE` |
| **直通端口**<br>`ports` | 一段端口，例如 `4400-4419`，1024–65535 之间最多 1000 个，**默认不开** | 资源地址写死了 `localhost:端口`、路由基础路径改不了、微前端按端口取子应用 |
| **链接里的主机名**<br>`host` | **打开 omem 网页时用的主机名** / 自己填 | 别人访问这台机器用的是另一个名字 |

改两种端口都要重启服务，并在防火墙放开。直通端口每个预览占一个，按同时要给几个人看几个预览来估。

### 用哪个编辑器打开

位置：交办页 **在 … 中打开** 旁边的齿轮。前两项存在当前浏览器里，换浏览器要重新选。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **编辑器** | **VS Code** / VS Code Insiders / Cursor / 网页版 VS Code | 没装桌面编辑器时选网页版 |
| **SSH 主机名** | 你电脑上 `~/.ssh/config` 里的 Host | omem 在另一台机器上，要用 Remote-SSH 打开 |
| **VS Code 命令行**<br>`ide.web.command` | **自动找 `code-tunnel` 或 `code`** / 自己填 | 网页版提示找不到 VS Code |

### omem 的 VS Code 插件

在 VS Code 设置里搜 `omem`，或运行命令 **omem：连接 omem…**，把 `omem link`、`omem peer invite` 打印的内容或 `omem user token` 的令牌粘进去。令牌存在系统钥匙串里。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| `omem.connection` | **`local`** 这台机器 / `direct` 直接连另一台 / `peer` 本机配对的设备 | omem 不在你这台电脑上 |
| `omem.port` | **4317** | 本机 omem 改过端口 |
| `omem.url` | 地址 | `direct` 时填 |
| `omem.peer` | 设备 | `peer` 时填 |
| `omem.home` | 数据目录 | 本机数据目录不在 `~/.omem` |
| `omem.sshHost` | SSH 主机名 | 要从插件里用 Remote-SSH 打开工作区 |

快捷键 <kbd>Ctrl+Alt+A</kbd>（Mac 是 <kbd>Cmd+Alt+A</kbd>）在 VS Code 的键盘快捷方式里改。网页版里插件自动装好、自动连上，不用设。

## 浏览器扩展

扩展的设置存在浏览器里，和 omem 的设置页无关。从侧边栏右上角的齿轮、弹出小窗或 DevTools 面板底部的 **管理页** 打开。

### 连接和助手

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **omem 连接** | 本机 / 远程地址 / 经已连接的那台中继的配对设备，可以存多条 | 换一台 omem，或改默认发到哪个空间 |
| **允许助手使用的站点** | 按主机写，例如 `*.example.test`，**默认空** | 想让助手借你的登录操作网页。空着时这个功能关着 |
| **这台浏览器的名字** | 文字 | 几台浏览器同时在线，要分得清 |

哪些写请求要先问你，在 **设置 → 系统 → 安全 → 操作规则** 里写，见[安全设置](./security)。

### 这一页、诊断和观察

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **侧边栏关着也查** | 开 / **关** | 想在工具栏图标上看到这一页有几条相关内容。开了以后，同意过的站点每次打开都会把地址发给 omem |
| **搜索结果页不查** | **开** / 关 | 搜索词也想拿去查 |
| **所有网站都查** | 开 / **关** | 不想每个站点都被问一次 |
| **同意过的站点、排除的站点** | 名单 | 改之前的选择。排除的优先 |
| **也记下 console.warn 和 console.error** | 开 / **关** | 排查只在控制台报错的问题 |
| **侧边栏关着时也显示观察的标记** | 开 / **关** | 想一直看到哪块在被观察 |

### 标签页、Mock 集和其他

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **多久算没看** | 天数，**7** | 影响“N 天没看的”按钮和自动收起 |
| **每天自动收起** | 开 / **关** | 标签页总是越开越多。只收起，不关掉 |
| **发给助手的地址** | **遮盖后的完整地址** / 只发站点 | 地址里的路径也不想发 |
| **允许助手查看全部标签页** | 开 / **关** | 想在对话里说“帮我理一下标签页” |
| **Mock 集** | 导入 JSON、导出、存到 omem、删除 | 和别人共用一份 Mock |
| **录制时的控制条、红框** | **开** / 关，两项分开 | 嫌挡视线 |
| **CDP 增强** | 开 / **关** | 要禁用缓存、网络限速、在原页面模拟设备。开着时 Chrome 顶上会有调试提示条 |

快捷键在 `chrome://extensions/shortcuts` 改：<kbd>Alt+Shift+X</kbd> 选择页面元素，<kbd>Alt+Shift+S</kbd> 打开侧边栏。

## 远程浏览器、桌面和手机

### 安装

位置：**设置 → 渠道与协作 → 设备**，也可以在运行 omem 的机器上执行命令。只装要用的那种。

| 要用什么 | 程序 | 命令 |
| --- | --- | --- |
| 远程浏览器和桌面，卡片“桌面与浏览器控制” | [ai-auto-desktop](https://github.com/lejunyang/ai-auto-desktop)（`aad`） | `omem setup desktop` |
| Android 手机，卡片“Android 设备” | [ai-auto-android](https://github.com/lejunyang/ai-auto-android)（`aactl`，自带 adb） | `omem setup device` |
| Android 模拟器，只能用命令装 | WasmDroid | `omem setup emulator` |

模拟器的页面和系统镜像一共约 952 MiB，存在数据目录的 `remote/wasmdroid/` 下。

- **已经有发布文件**：`omem setup emulator --from ./local-data` 从本机目录导入，不下载。
- **检查装得对不对**：`omem setup emulator --check`，不用联网。

模拟器用到两个环境变量，在启动 omem 时设置：

| 环境变量 | 什么时候设 |
| --- | --- |
| `OMEM_EMULATOR_CHROME` | 在服务端运行模拟器，但 omem 找不到 Chrome 或 Chromium，填它的路径 |
| `OMEM_EMULATOR_FAKE_IP_DOMAINS` | 服务端的 DNS 代理返回 `198.18.*` 地址，模拟器连不上网。填可信的域名，逗号分隔，每项包含子域名 |

```bash
OMEM_EMULATOR_FAKE_IP_DOMAINS=example.org,connectivitycheck.gstatic.com,www.google.com omem serve
```

### 画面设置

位置：**远程** 页右上角的 **画面设置**。每个人存自己的一份，可以应用到正开着的会话。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **格式** | **自动** / 只传变化的部分 / 视频 H.264、VP9、AV1 / 整张图片 WebP、JPEG | 自动不流畅时再试别的。用不了的视频格式选不了 |
| **画质** | 省流量 / **标准** / 清晰 / 无损 | 网络慢选省流量，看设计稿选清晰 |
| **最高帧率** | **自动** / 10 / 15 / 30 / 60 | 看视频或动画 |
| **最大宽度** | 1280 / **1600** / 1920 / 2560 / 不缩小 | 字看不清就调大 |
| **新开浏览器用** | **自动**（依次找 Chrome、Edge、Brave）/ 指定一个 | 站点只认某个浏览器 |
| **显示远程的鼠标指针** | **开** / 关 | 桌面画面上有两个指针，看着乱 |
| **剪贴板互通** | **开** / 关 | 不想两边的复制内容互相带 |
| **文件一次最多** | 不传文件 / 20 MB / **100 MB** / 500 MB / 2 GB | 要传大文件 |

手机画面只用到格式、画质、帧率和最大宽度，最大宽度按长边算。剪贴板互通需要 `aad` 0.0.9 或更新。

### 谁能用远程

成员能不能看、操作别人交给他的会话，能不能开自己的浏览器、模拟器和设备池里的手机，都在 **设置 → 渠道与协作 → 成员** 里按人给，默认都没有。见[成员与设备](./team)。

## 界面设计

### 空间用哪份规范

位置：**设置 → 知识 → 空间**，选中空间后的“界面设计”一组。

| 设置 | 能选什么（默认加粗） | 什么时候改 |
| --- | --- | --- |
| **设计规范**<br>`uidesign.spec` | 一份规范，**仓库空间不选时跟所属业务空间** | 开始用界面规范检查 |
| **按目录或页面用别的规范**<br>`uidesign.specs` | 最多 20 行，**默认空** | 一个仓库里 PC 和移动端用不同的规范 |
| **只改样式的交办可以改的路径**<br>`uidesign.fixPaths` | 最多 40 个路径模式，**默认空** | 要用检查页的“交给修复”。不填就交不出去 |
| **预览用的 Mock 集**<br>`uidesign.previewMock` | 一个 Mock 集，场景参数名默认 `__mock` | 仓库自己没有 Mock，但原型要切不同状态 |

“按目录或页面用别的规范”每行选一份规范，再写目录（如 `wap/**`）、页面地址（如 `/m/**`）、视口宽度上限中的至少一项。从上往下，先对上的那行算数。

### 仓库里做原型的约定

仓库空间，`uidesign.repoProto`：

| 字段 | 填什么 |
| --- | --- |
| **预览命令**（`command`） | [预览命令](#预览命令怎么写)里带 Mock 的那一条的名字 |
| **场景参数**（`sceneParam`） | 地址里怎么选场景，要带 `{scene}`，例如 `__mock=preset:{scene}`。以 `/` 开头时放在路径前面 |
| **场景文件**（`scenes`） | 场景定义写在哪些文件里 |
| **可以改的目录**（`paths`） | 原型只能动这些目录，越界的那一版不收 |
| **快速检查**（`quickCheck`） | 每出一版都跑的命令，最长 10 分钟 |
| **原型技能**（`skill`） | 仓库自己的原型做法，写成技能后填名字 |
| **转正时的技能和检查**（`promote.skill`、`promote.check`） | 转成正式代码时额外带的技能、要跑的命令 |

业务空间里还有 **独立页面的原型工作区**（`uidesign.playground`）：放原型的仓库空间（`space`）、预览命令（`command`，默认第一条）、切状态的地址参数（`stateParam`，默认 `state`）和快速检查命令（`quickCheck`）。

### 检查规则

写在规范目录 `library/_uidesign/<规范名>/rules.yaml` 里，在 **设计 → 规范** 的“原文件”中编辑。没写进 `rules` 的规则不检查。

| 规则 | 查什么 |
| --- | --- |
| `token-color` | 颜色不在规范的 token 里 |
| `spacing-scale` | 间距不在档位里。`allow` 列出另外放行的数值 |
| `font-scale` | 字号、字重、行高不在档位里 |
| `raw-control` | 该用组件的地方手写了原生控件 |
| `component-override` | 覆盖了组件样式，又不在组件允许的 `overrides` 里 |
| `text-overflow` | 文字被裁掉 |
| `contrast` | 文字和背景的对比度。`min` 是下限，默认 4.5 |
| `pattern-consistency` | 和页面模式、自有块的关键尺寸不一致 |

每条的 `level` 选 `error`（挡住交付）、`warn`（只提醒）或 `off`。`component-override` 只在源码检查里查，`text-overflow`、`contrast`、`pattern-consistency` 只在页面检查里查。

一份完整的 `rules.yaml`：

```yaml
extends: team-base            # 继承另一份规范，只写差别
rules:
  - { id: token-color, level: error }
  - { id: spacing-scale, level: error, allow: [1] }
  - { id: font-scale, level: error }
  - { id: raw-control, level: warn }
  - { id: component-override, level: warn }
  - { id: text-overflow, level: error }
  - { id: contrast, level: warn, min: 4.5 }
  - { id: pattern-consistency, level: warn }
exceptions:
  - rule: spacing-scale       # 哪条规则
    page: "/refund/*"         # 页面、选择器、源码文件，写用得上的
    selector: ".timeline"
    reason: 时间轴刻度         # 必填
tolerance:                    # 差多少以内算一致，下面是默认值
  length: 2
  fontSize: 1
  lineHeight: 2
  color: 4
  radius: 2
libraryClasses: [acme-]       # 组件库的类名前缀，带这些类的元素不查颜色、间距和字号
```

同目录的 `tokens.json` 给出规则要比对的值：

```json
{
  "version": 1,
  "modes": ["light", "dark"],
  "color": {
    "primary": { "light": "#1F6FEB", "dark": "#4C8DFF" },
    "text": { "light": "#1F2328", "dark": "#E6EDF3" }
  },
  "space": [0, 4, 8, 12, 16, 24, 32, 48],
  "radius": [0, 4, 8, 12],
  "font": {
    "size": [12, 14, 16, 20, 24],
    "weight": [400, 500, 600],
    "lineHeight": { "body": 22, "title": 28 }
  },
  "shadow": { "card": "0 1px 3px rgba(31, 35, 40, 0.12)" }
}
```

`components.yaml` 写组件对照，每个组件一段：

```yaml
- name: Button
  figma: { names: [Button, 按钮] }
  code: { import: "@acme/ui", component: Button, classPrefix: acme-btn }
  use: 一个区域里主操作最多一个
  insteadOf: [原生 button, 带点击的 div]
  overrides:
    - { where: ".refund-toolbar", props: { height: 28, fontSize: 12 }, reason: 工具条里用紧凑尺寸 }

- name: 数据卡片
  kind: custom                # 项目自己画的块
  code: { path: "src/blocks/StatCard" }
  use: 列表页顶部的汇总数字
  key: { radius: 8, pad: [16, 16, 16, 16] }
```

### 界面设计的权限

默认谁都没有，主人在 **设置 → 渠道与协作 → 成员** 里给。

| 权限 | 范围 | 能做什么 |
| --- | --- | --- |
| **改设计规范**（`uidesign.spec.edit`） | 全局 | 改规范文件、接受或拒绝修改提议 |
| **发起原型**（`uidesign.proto`） | 按仓库空间 | 发起原型、让处理者接着改、确认版本。只能改约定里的目录 |
| **只改样式的交办**（`uidesign.fix`） | 按仓库空间 | 把检查出的问题交给修复。只能改 `uidesign.fixPaths` 里的路径 |

成员发起的原型和修复都在沙箱里跑。看规范、简报、原型和检查，提批注、改问题状态，只要能看那个空间就行。

整套界面设计用不上时，运行 `omem modules disable uidesign` 关掉。

## 深度定制

下面这些只能改 `~/.omem/config.json`，改完重启服务。

| 键 | 范围和默认 | 作用 |
| --- | --- | --- |
| `review.lessons.auto` | **`true`** | 自动从评审里提炼仓库约定 |
| `review.lessons.max` | 1–100，**30** | 每个仓库最多带几条约定给编码和评审 |
| `uidesign.compareOnMigrated` | **`true`** | 原型转成正式代码后，自动和确认过的版本对照一次 |
| `preview.idleMinutes` | 1–1440，**30** | 预览多久没人看就停 |
| `preview.url` | 不填 | 预览端口前面有反向代理时的整段 https 地址。对直通端口不适用 |
| `ide.web.omemExtension` | **`true`** | 网页版 VS Code 自动装 omem 插件 |
| `ide.web.reuseSettings` | **`true`** | 第一次打开时沿用这台机器上桌面版或 Remote-SSH 的设置 |
| `ide.web.reuseExtensions` | **`false`** | 同时沿用已装的扩展 |
| `ide.web.trustCodeFolders` | **`true`** | 交办目录直接按已信任打开 |
| `ide.web.updateUrl` | 官方更新源 | 从哪里下载网页版服务端。填 `"off"` 交给 VS Code 自己下载 |
| `remoteGrants.defaultHours` | **2** | 把远程会话交给成员时，没指定时长按几小时 |
| `remoteGrants.maxHours` | 最大 8760，**24** | 一次最多交多久 |
| `browserBridge.timeoutSeconds` | 1–600，**120** | 助手经浏览器扩展做一步，最多等多久 |

一份改了常见项的例子，只写要改的键：

```json
{
  "review": {
    "rereviewAllEvery": 3,
    "crossFamily": "require",
    "excludedModels": ["mini"]
  },
  "preview": { "ports": "4400-4419", "host": "dev.example.test", "idleMinutes": 60 },
  "ide": { "web": { "reuseExtensions": true } }
}
```

评审项也存在这个文件里，键是档案名。平时在 **Agent → 评审** 里改，需要批量复制到另一台机器时可以直接写：

```json
{
  "review": {
    "checks": {
      "security-review": {
        "label": "安全",
        "blocks": "major",
        "when": {
          "any": [
            { "field": "change.paths", "op": "contains", "value": "auth" },
            { "field": "change.codeLines", "op": "gte", "value": 500 }
          ]
        },
        "guide": "动了登录、鉴权或权限判断时请它，只改文案不用。"
      }
    }
  }
}
```

条件字段在文件里的写法：`change.lines`、`change.codeLines`、`change.files`、`change.repos`、`change.paths`、`change.checksPassed`、`change.uiSpec`、`task.text`。

## 相关功能

- [编码](../features/coding)：一次交办从头到尾怎么走
- [Agent 档案与技能](./agents)：给编码、评审的每个角色选 AI、改说明
- [推进工作与自检](./advance)：事项、流程的自动推进
- [安全](./security)：沙箱、命令和写请求的审批
