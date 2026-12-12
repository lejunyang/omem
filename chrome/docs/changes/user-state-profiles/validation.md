# 用户状态管理验证记录

## 2026-07-04 设计验证

- 已完成 Chrome 官方文档调研：
  - `chrome.cookies` 可用于 Cookie 读写与监听。
  - `chrome.permissions` 可用于运行时动态请求 host 权限。
  - `chrome.scripting` 可用于向匹配页面注入 content bridge 和 MAIN world hook。
  - `chrome.storage.onChanged` 只能监听插件自身存储，不能监听网页 WebStorage。
  - `window.storage` 事件不会在发起修改的当前窗口触发，不能单独作为 WebStorage 实时同步方案。
  - MV3 普通扩展不适合依赖 `webRequestBlocking` 作为 Cookie/WebStorage 管理主路径。
- 已确认首版范围：
  - Cookie + localStorage + sessionStorage。
  - Cookie 新建配置默认开启。
  - Storage 新建配置默认关闭。
  - Storage 勾选后采用注入脚本拦截 WebStorage 操作，不采用快照式作为主路径。
  - 域名匹配支持通配符规则。
  - 同一时间只允许一套用户配置开启。
  - 切换配置时应用到所有匹配标签页。
  - Cookie 模型需要保留 `partitionKey`，按 `storeId + partitionKey + name + domain + path` 唯一定位分区和未分区 Cookie。
  - WebStorage 模型使用 `storageScopeKey`，首版默认处理顶层 frame；第三方 iframe storage partition 只能在 frame 实际存在且可注入时处理。
- 已将防循环要求纳入设计：
  - 插件主动覆盖 Cookie/WebStorage 时必须携带 `operationId`。
  - Cookie 监听和 WebStorage 消息处理必须识别并忽略插件自身写入。
  - 写入 profile 的同步事件必须区分 `browser` 与 `extension` 来源。

## 待实现后验证

- 2026-07-04 首版实现已完成：
  - popup 新增 `Mock` / `用户状态` tab。
  - 用户状态支持创建、编辑、删除、开启、停用和捕获配置。
  - 新建配置默认接管 Cookie，不默认接管 Storage。
  - manifest 新增 `cookies`、`scripting`、`tabs` 权限和 `http/https` 可选 host 权限。
  - background 新增用户状态服务，支持应用配置到所有匹配标签页。
  - Cookie 同步保留 `partitionKey`，并按 `storeId + partitionKey + name + domain + path` 唯一定位。
  - Storage 勾选后注入 isolated bridge 与 MAIN world hook，拦截 `localStorage/sessionStorage` 的 `setItem/removeItem/clear`。
  - 覆盖 Cookie/WebStorage 时使用 `operationId` 与 runtime guard，避免插件自身写入触发回写循环。
  - WebStorage 使用 `storageScopeKey` 保存 scope，避免 storage partitioning 下合并不同 top-level site。
- `npm run typecheck`：通过。
- `npm run test`：通过，11 个测试文件、65 个用例。
- `npm run build`：通过。
- 浏览器加载 `dist/` 后验证动态权限申请。
- 使用本地测试页验证 Cookie 切换、Storage 注入、Storage 操作拦截和防循环。
- 验证 partitioned cookie 的保存、回放和删除不会与未分区 Cookie 混淆。
- 验证不同 top-level site 下的 WebStorage 分区不会被合并到同一个 scope。

## 2026-07-04 真实浏览器验证

- 已通过 Microsoft Edge 真实扩展页面验证：
  - 工具栏中可打开「高级网络」扩展 popup。
  - popup 可作为独立扩展页面打开：`chrome-extension://boeoplehlfmfhicianpjnbkplgdlenmg/popup.html`。
  - popup 展示 `Mock` / `用户状态` tab，且可切换到「用户状态」。
  - 「新建配置」可创建用户配置。
  - 新建配置默认勾选「接管 Cookie」。
  - 新建配置默认不勾选「接管 Storage」，并可手动勾选。
- 真实交互中发现并修复：
  - 「配置名称」和「域名通配符规则」原先使用 `change` 保存，若未触发 blur 就发生其他响应式重渲染，输入可能被旧 storage 值覆盖。
  - 已改为 `input` 实时保存，降低重渲染导致输入丢失的风险。
- 当前验证限制：
  - Computer Use 后台键盘事件对 Edge 内嵌 Web textarea 的 `cmd+a` 全选不稳定，AX `set_value` 也未可靠触发页面 DOM 输入。
  - 因上述工具限制，本轮尚未完成 `http://127.0.0.1:5173/test-page.html` 下的 Cookie/Storage 全链路覆盖验证。
  - 后续应优先补充可重复运行的浏览器 e2e harness，减少对人工 UI/系统辅助功能输入的依赖。
- 修复后验证命令：
  - `npm run test`：通过，11 个测试文件、65 个用例。
  - `npm run typecheck`：通过。
  - `npm run build`：通过。
  - `git diff --check`：通过。

## 2026-07-04 e2e 验证

- 已改造为 Vitest Browser Mode + Playwright provider e2e harness：
  - `pnpm test:e2e` 会先执行 `vite build`，再通过 Vitest Browser Mode 的 `chromium` browser project 运行 e2e。
  - Browser Mode provider 使用持久化浏览器 profile，并通过 `--load-extension` 加载 `dist` 扩展。
  - 扩展 popup 操作通过 Vitest Browser Mode `browser.commands` 在 Playwright provider context 中执行，会从 background service worker URL 解析真实 extension id，并打开 `chrome-extension://<id>/popup.html`。
  - 浏览器不在配置文件中固定本机路径；本机可在不提交的 `.env.local` 中通过 `E2E_BROWSER_EXECUTABLE_PATH` 或 `E2E_BROWSER_CHANNEL` 指定浏览器。
  - 未指定本机浏览器时使用 Playwright/Vitest 的 Chromium；缺少浏览器二进制时运行 `pnpm test:e2e:install-browser` 安装。
- 已新增用户状态 popup e2e：
  - 清空 `chrome.storage.local` 后打开 popup。
  - 切换到「用户状态」tab。
  - 新建配置并验证 Cookie 默认勾选、Storage 默认不勾选。
  - 编辑配置名称、域名规则并勾选 Storage。
  - 断言 `advancedNetwork.userStateProfiles` 写入成功，刷新 popup 后配置仍可恢复。
  - 删除用户状态配置后，断言 storage 中不残留 profile，并回到空状态 UI。
- e2e 发现并修复：
  - `matchPatterns` 在真实 `chrome.storage.local` 中也可能表现为 `{ "0": "pattern" }` 数字键对象；已让 `normalizeMatchPatterns()` 复用 `normalizeStoredList()`。
  - popup 自身写入 `chrome.storage.local` 时会触发 `chrome.storage.onChanged`，可能把较旧的写入回灌到本地状态；已为用户状态 popup 写入增加串行队列和自身写入忽略保护。
- 验证命令：
  - `pnpm test:e2e`：通过，6 个 e2e 用例。
  - `pnpm test`：通过，11 个测试文件、65 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过。

## 2026-07-04 防循环单测与测试页全链路 e2e

- 已新增 background 用户状态服务单元测试：
  - 覆盖应用 profile 后由插件自身 `chrome.cookies.set()` 触发的 Cookie change 会被 guard 忽略，不会再次回写 profile。
  - 覆盖 WebStorage `source: "extension"` 消息会被忽略，不会把插件自身覆盖操作写回 profile。
  - 覆盖 WebStorage `source: "browser"` 消息仍会写入 active profile 的 `storageByScope`，避免防循环逻辑误杀真实页面操作。
- 针对性验证：
  - `pnpm exec vitest run src/background/user-state-service.test.ts`：通过，3 个用例。
  - `pnpm exec tsc --noEmit --pretty false --target ESNext --lib ESNext,DOM,DOM.Iterable --module ESNext --moduleResolution Bundler --types vite/client,node,chrome --skipLibCheck vitest.e2e.config.ts e2e/browser-commands.ts e2e/popup-user-state.e2e.test.ts e2e/popup-mock.e2e.test.ts`：通过。
- 最终验证：
  - `pnpm test`：通过，12 个测试文件、68 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过。
  - `pnpm test:e2e`：通过，2 个 e2e 文件、7 个用例。
  - `git diff --check`：通过。

## 2026-07-04 e2e host 权限与测试页状态同步

- 已新增 e2e 专用构建后处理脚本：
  - `pnpm test:e2e` 执行 `node scripts/run-e2e.mjs`，脚本构建扩展后保存原始 `dist/manifest.json`。
  - 脚本只临时 patch `dist/manifest.json`，为 e2e 加入 `host_permissions`：`http://127.0.0.1/*`、`http://localhost/*`。
  - 无论 Vitest e2e 成功或失败，脚本都会在 `finally` 中还原原始 `dist/manifest.json`。
  - 源码 `public/manifest.json` 不增加默认 host 权限，正式扩展仍通过 `optional_host_permissions` 和运行时权限申请控制授权范围。
- 已恢复并通过测试页 Cookie/Storage 全链路 e2e：
  - Cookie-only profile：开启只接管 Cookie 的用户配置，测试页写入 `document.cookie` 后，background `cookies.onChanged` 将 Cookie 同步进 profile。
  - Storage profile：开启显式接管 Storage 的用户配置，background 注入 isolated bridge 与 MAIN world hook，测试页 `localStorage.setItem()` 会同步到 profile 的 `storageByScope`。
  - 切换配置覆盖多标签页：构造带 `localStorage` 数据的 profile 并应用，断言两个匹配测试页 tab 的 `localStorage` 都被覆盖为 profile 值。
- e2e 发现并修复：
  - `applyWebStorageState` 作为 `chrome.scripting.executeScript({ func })` 注入 MAIN world 时不能引用外层 helper；打包后外层 helper 在页面环境中不可见，会触发 `ReferenceError` 并导致 Storage 覆盖不生效。
  - 已将注入函数改为自包含实现，避免依赖 Rollup/Vite 打包后的闭包符号。
- 验证命令：
  - `pnpm test:e2e`：通过，2 个 e2e 文件、8 个用例。
  - `pnpm test`：通过，12 个测试文件、68 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过。

## 2026-07-04 多域名用户配置

- 已将用户状态新建入口从单个域名输入增强为 tag 输入：
  - 支持在新建配置时添加多个域名规则，例如 `sso.example.com` 与 `app.example.com` 共用同一套用户配置。
  - 创建 profile 时会把所有 tag 和当前输入框值一起归一化到 `matchPatterns`。
  - 详情页保留多行 textarea，可继续直接编辑完整规则列表。
- 已扩展 popup 用户状态 e2e：
  - 创建配置时先添加 `http://127.0.0.1:*/*` tag，再输入 `https://sso.example.com/*` 并创建同一 profile。
  - 验证持久化 profile 的 `matchPatterns` 同时包含两个域名规则。
- 最终验证：
  - `pnpm test`：通过，12 个测试文件、69 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过。
  - `pnpm test:e2e`：通过，2 个 e2e 文件、8 个用例。
  - e2e 后 `dist/manifest.json` 已还原为仅包含 `optional_host_permissions`。

## 2026-07-05 DevTools 用户状态面板

- 已将用户状态管理组件和 context 从 popup 目录抽到 `src/shared/`，由 popup 与 DevTools 面板复用同一套业务逻辑和 UI。
- DevTools 面板新增左侧垂直功能导航：
  - `网络` 保持原有高级网络请求、筛选、Mock 和 Network 控制能力。
  - `用户状态` 展示用户状态管理面板，支持复用现有配置创建、编辑、开启、停用、捕获和删除能力。
- DevTools 用户状态页补齐独立样式，右侧内容区域内部滚动，不影响左侧功能导航固定展示。
- 最终验证：
  - `pnpm test`：通过，12 个测试文件、69 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过。
  - `pnpm test:e2e`：通过，2 个 e2e 文件、8 个用例。

## 2026-11-29 本地登录验证清单

| 操作 | 验证前代码里的行为 |
| --- | --- |
| 捕获当前登录 | 从获授权的 Cookie 中按规则筛选。已打开的匹配页注入顶层 Storage 钩子，快照走页面变更消息。 |
| 开启或切换 | 整个扩展只启用一份档案。写入 Cookie，向已打开的匹配页写入 Storage，不主动刷新页面。 |
| `clear-then-apply` | 先删规则匹配的 Cookie，清空目标页的 Web Storage，再写入档案值。 |
| `patch-only` | 写档案里的 Cookie 和 Web Storage 键，保留其余键。 |
| 域名规则 | 支持多个规则、HTTP/HTTPS、通配域名和 URL 路径。原解析会丢弃端口，并将路径转成小写。 |
| 启用时同步 | Cookie 变更监听在后台注册，Web Storage 监听绑定到注入过的页面。 |
| 停用 | 清除启用标记，浏览器保留已经写入的值。 |
| 重启与 iframe | 扩展持久化档案和启用标记。Web Storage 注入只处理顶层，同源 iframe 由浏览器共享相应存储。 |

复验夹具使用绑定在 `127.0.0.1` 的两个随机端口，以不同主机名隔开 Cookie。页面点击登录 A/B 后，服务端下发会话 Cookie 和几种作用域的 Cookie，页面再写入令牌和标签页标记。账号以 `/whoami` 的 Cookie 校验为准。

## 2026-11-29 Chromium 本地登录复验

两个站用不同主机名和回环端口。主站由服务器校验会话 Cookie，页面在加载后请求 `/whoami` 显示账号。测试使用 Playwright 无头 Chromium 148，并加载构建后的扩展。

| 验证项 | 结果 |
| --- | --- |
| 捕获 A、退出、登录 B、捕获 B | 能用。两份停用档案分别保存 Cookie、`localStorage` 令牌和当前标签页的 `sessionStorage` 标记。 |
| 开启、A/B 往返切换 | 能用。只有一份启用档案。每次切换后 `/whoami` 都识别目标账号，页面刷新后显示同一账号，令牌和原标签页标记随之切换。 |
| 清空后覆盖／只覆盖档案键 | 能用。清空模式删掉多余的普通 Cookie、分区 Cookie 和两类存储键。只覆盖模式保留额外的 Cookie 和键。 |
| 域名规则 | 能用。不同主机的站点不受影响；指定端口会筛选标签页和 Web Storage。同主机的 Cookie 共享到其他端口，父域 Cookie 也会共享给其子域。 |
| 已打开的标签页 | 有限制。立即更换浏览器里的数据；已经渲染的账号要手动刷新。popup 只提示应用了几个匹配标签页。 |
| 停用 | 能用。停止回写档案，保留浏览器当前账号和已写入的值。 |
| 重启 Chromium | 有限制。关闭进程，用同一个隔离浏览器目录重开，启用标记仍在，新页面会重新装 Storage 监听。夹具会话 Cookie 带有效期，重开后仍有效；会话型 Cookie 和新标签页的 `sessionStorage` 由浏览器管理。 |
| 同源 iframe | 能用。它读到与顶层相同的 Cookie 和 Web Storage。扩展只对顶层执行捕获、覆盖和 Storage 方法监听。 |
| 跨站 iframe | 有限制。实测另一顶层站点的 CHIPS 分区继续可读，主站档案切换不会修改它。扩展未捕获或覆盖该 iframe 的 Web Storage。 |

### 发现的问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 捕获停用档案后缺少令牌和标签页标记 | 快照发给了只接收启用档案的变更监听 | 捕获时直接读匹配顶层标签页的隔离 world，等待快照落盘再返回 |
| 应用带 `__Host-` 的档案时 Chromium 拒绝恢复会话 | 写入时为 host-only Cookie 补了 `Domain` | 写入时按原身份保留域、路径和分区，host-only 省略 `Domain` |
| 同名 Cookie 串到另一个路径或分区；清空后可能残留分区 Cookie | 默认枚举只见普通 Cookie，按 URL 和名称删除无法指定完整身份 | 显式读取分区键；按存储区、域、路径、分区分别写入，用相同身份写到期值清掉多余 Cookie |
| 用带端口或大写路径的规则时匹配偏离预期 | 原解析丢掉端口，整条规则转了小写 | 标签页匹配使用端口和原路径大小写。Cookie 按浏览器的域与路径范围匹配 |
| 启用前捕获可能缺权限，单协议授权只读到一部分 Cookie | 捕获没申请权限，Chromium 按 Cookie 的 Secure 属性检查 HTTPS／HTTP 授权 | 捕获和开启都从点击申请权限；接管 Cookie 时申请规则内主机的两个协议，页面匹配仍按规则中的协议 |
| 两个标签页收到同一个 `sessionStorage`；刷新后 Storage 不再回写 | 应用取任意一份标签页快照，原监听只装在被应用的文档 | 按标签页取快照。刷新、新开页及重启后在加载完成时给匹配页装监听 |
| 切换过程中快照可能回灌，失败时 popup 仍显示已开启 | 旧桥接固定了首份档案，页面写入监听可能收到扩展覆盖；popup 先写启用标记 | 覆盖在隔离 world 执行；后台串行处理切换、捕获和回写，应用成功才持久化启用标记 |
| 账号文字仍是旧值，停用后仍留在目标账号 | 页面缓存了上次渲染，停用只取消接管 | 交给界面补刷新提示和停用说明。当前可用 `omem-user-state:apply-profile` 的 `ok`、`matchedTabs`，以及 `disable-profile` 的 `ok` |

### 浏览器边界

- **父域授权**。只授权具体子域时，Chromium 不会向扩展返回父域 Cookie。需要保存父域 Cookie 时，把父域或覆盖它的通配规则加进档案。
- **分区 Cookie**。回环 HTTP 上的 Chromium 148 接受 `Secure; SameSite=None; Partitioned`，同名未分区、分区和不同路径的 Cookie 可以共存，已核实第一方分区可捕获、恢复和清理。普通 HTTP 站点的 Secure Cookie 行为不能由回环试验外推。
- **Web Storage**。应用只写当时已打开且匹配的顶层标签页。新开页面加载完成后开始监听，加载完成前和子 frame 的写入不在此监听范围。新标签页没有对应的 `sessionStorage` 快照。禁用或退出站点是否让服务器会话失效取决于站点，夹具的退出只让浏览器丢弃 Cookie。
- **权限覆盖**。实验包括全部测试 host 权限和仅当前主机双协议授权。原生权限弹窗、生产站点、旧版 Chromium、同站跨源 iframe 的 Web Storage 留待实机覆盖。

验证文件为 `e2e/user-state-login.e2e.test.ts` 和 `e2e/popup-user-state.e2e.test.ts`。前者在匹配页、不同主机和同主机不同端口上分别检查，也关闭并重开了隔离的 Chromium 进程。

- `pnpm --filter omem-chrome run check` 通过。29 个单元测试文件、205 个用例，扩展类型和构建通过。
- `pnpm --filter omem-chrome run test:e2e e2e/user-state-login.e2e.test.ts e2e/popup-user-state.e2e.test.ts` 通过。2 个文件、6 个用例。运行时用 `E2E_BROWSER_EXECUTABLE_PATH` 选择本机已有的 Playwright Chromium 148。
- 根目录 `npm run typecheck` 通过。指定的 6 个根仓库 Vitest 文件共 71 个用例通过。

## 2026-12-01 助手看、提议和切换

在本地登录站（`e2e/fixtures/user-state-login.ts`）上连一个假 omem（`e2e/bridge-fixture.ts`），扩展按 `login-state` 任务走一遍：inspect 只看键名和长度；configure 是本人确认过的设定；capture 存下 A 的登录；页面换成 B 后 apply 切回 A，扩展自己刷新那一页；最后再 inspect 一次，身份探针交回 `{ label: "A" }`。全程结果里没有 Cookie 和存储的值，断言序列化后的结果不含 `token-A`。

| 检查 | 结果 |
| --- | --- |
| `pnpm --filter omem-chrome run check`（类型、单元测试、构建） | 通过；`login-state-task.test.ts` 3 例（看和保存不判定、存切先判定、判定拒绝和换站不执行、摘要只有键名） |
| `pnpm --filter omem-chrome run test:e2e e2e/user-state-assistant.e2e.test.ts e2e/user-state-login.e2e.test.ts` | 通过；新增的 `assistant` 场景与原来的切换、标签页、重启三例都通过 |
| `pnpm --filter omem-chrome run test:e2e`（整套） | 通过；36 个文件、106 个用例，Chromium 156（无头） |
| `npm run typecheck`（omem 根目录） | 通过 |
| `npx vitest run test/browser-bridge-login.test.ts test/browser-bridge-tools.test.ts test/browser-bridge-gate.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/peer-tools.test.ts test/esm.test.ts test/config-merge.test.ts` | 通过；登录态工具 6 例，浏览器工具原有 4 例保持通过 |

## 2026-12-02 DevTools 登录态页的两样设定和“现在是谁”

`user-state-panel-settings.e2e.test.ts`（`runLoginScenario("panel")`）在本地登录站上，把 DevTools 面板以扩展页打开、被检查的是登录站的真实标签页（`panel-page.ts` 的替身可以传 `{ tabId, url }`，刷新会真的刷新那一页）：勾三个键保存，`keep` 就是这三项；Cookie 一组回车加 `variant`；把站点从助手名单里拿掉再改选，退回档案里已有的键并说明原因；身份探针填别的主机时在表单旁说要同源，填同源接口和 `account` 后「试一下」显示“取到了：A”，存下的路径是 `$.account`；存下的 Cookie 只有清单里的两个名字；换成 B 登录后在面板上应用，列表上方出“已切到「测试账号 A」”、列表写“在用 · 现在是 A”，页面上仍是 B，点「刷新当前页」后是 A、提示收起。

| 检查 | 结果 |
| --- | --- |
| `npx vue-tsc --noEmit`、`npx vitest run`（`chrome/`） | 通过；95 个文件、703 例，新增 `login-settings-view.test.ts` 15 例、`login-pending.test.ts` 4 例 |
| `node chrome/scripts/run-e2e.mjs`（整套） | 38 个文件、108 例里 `bridge.e2e`（等浏览器条件超时）和 `bridge-xhr.e2e`（XHR timeout 事件）各挂一次；这两个文件连同 `panel-user-state`、`user-state-login` 单独再跑一遍，4 个文件 12 例都过。两处都在通道和执行器，这次没改 |
| `scripts/shots.mjs`（登录态 6 张、「操作」页登录态 2 张，浅色和深色） | 溢出检查通过 |

已知：`shots-act.mjs` 里“不在场：点「批量通过」等批准”（`side-act-*-away`）在 HEAD 上同样超时（停下前一个任务后拿不到结果），这次把登录态那两张放到它前面截；没有查原因。


## 2026-12-02 登录态后台与通道收尾

截图超时出在脚本。结束任务卡保留 30 秒，旧脚本点第一个“停下”会点旧卡。按 taskId 等到当前任务第 4 步再点“停下”，等它交回结果后才排下一项。假服务明确处理领取确认、重发和完成后的待批清理。

### 接口与行为

| 位置 | 原来 | 现在 |
| --- | --- | --- |
| `login-state-task.ts` | 判定带原页面地址 | 与普通写请求共用 redactUrl，敏感查询参数和非路由片段先遮盖 |
| `user-state-service.ts` 的 configure | keep 必填，每次重算接管项并裁快照 | 扩展编辑消息支持省略 keep 或 keep:null；只改探针保留快照、清单和接管项；传清单才裁值，类别有键/无键翻转才联动接管 |
| `user-state-inspect.ts` | 只试已存探针 | 草稿与已存探针共用同源、名单、GET、字段路径和限长校验，只试不存 |
| `browser-bridge-gate.ts` | 无效 URL 构造抛异常，接口返回 500 | schema 拒绝无法解析的地址，接口返回 400 |
| `bridge-fixture.ts` 与通道用例 | poll 就删任务；重启可能拿旧写记录；XHR 100 ms 包括判定握手 | 等 ack 后移出队列；结果、审批和重启等原任务事件；XHR 先确认原生请求到达，保持响应未完成，验证 timeout 和失败 |
| `shots-act.mjs` | 点第一张任务卡、吞结果超时；等旧卡消失才继续 | 按 taskId 点当前第 4 步任务；结果超时报错；空闲只看活动任务；假服务明确处理 ack、presence 和待批清理 |

扩展编辑的 `omem-user-state:configure` 参数是 `{ settings: { profile?, name?, sites, keep?: { cookies, localStorage, sessionStorage } | null, identity?: { url, path, label? } | null } }`。省略 keep / identity 保留原值，null 清掉；新档案要给 name。新建存整份档案仍默认接管 Cookie，Storage 默认关。助手的 `LoginSettings` 和 `browser_login_propose` 仍必带 keep。

`omem-user-state:identity` 参数是 `{ profileId, tabId, identity?: { url, path, label? } }`。带 identity 用草稿，否则用已存探针；返回 `{ ok, identity?: { label }, error? }`，不保存、不交出其他响应字段。

### 组件接线（2026-12-02 已接）

`LoginIdentityEditor.vue` 的「试一下」先用 identityProblem 检查草稿，再调用 `probeIdentity(profile.id, tabId, 草稿)`，显示试取结果，不触发保存或 saved 事件；按钮文案统一“试一下”，有没保存的修改时结果后跟“· 还没保存”。有清单的档案清除探针时显式传 identity:null；没有清单的档案仍经共享层的 `updateProfile({ identity })` 转成 configure。`user-state-panel-settings.e2e.test.ts` 覆盖：试草稿后档案里仍没有探针；保存后改路径不存再试，刷新面板后探针还是旧的。

两处旧本地保存调用已在 `shared/use-user-state-context.ts` 转到 configure。`LoginKeepEditor.vue` 可进一步直接用 configureProfile 传 keep:null，并显示后台保存错误；当前仍经共享兼容入口保存。

### 已运行的检查

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npx vitest run test/browser-bridge*.test.ts test/browser-e2e-wait.test.ts test/browser-shots-act.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2` | 14 文件、156 用例通过，0 失败、0 跳过 |
| `pnpm --filter omem-chrome run check` | 类型、96 个单元文件的 721 用例和构建通过，0 失败、0 跳过 |
| `pnpm --filter omem-chrome exec vitest run src/background/user-state-assistant.test.ts src/background/user-state-service.test.ts src/shared/use-user-state-context.test.ts` | 3 文件、32 用例通过，0 失败、0 跳过 |
| 原 main 的 shots.mjs / shots-act.mjs，筛选 side-act（只报告溢出） | 复现任务 t-5 拿不到结果，随后 act-pending 等待 20 秒超时；退出 1 |

| `pnpm --filter omem-chrome run shots <目录>` | 完整流程通过，165 张浅色截图，溢出检查通过；涵盖 shots.mjs、shots-act.mjs、shots-mock.mjs |
| `pnpm --filter omem-chrome run shots <目录> --dark` | 完整流程通过，深色截图和溢出检查通过；当前任务等到第 4 步后停下，待批、登录接管均走完 |
| `pnpm --filter omem-chrome run shots:store <目录>` | shots-store.mjs 完整通过，5 张功能合成图及宣传图、打包产物生成 |


### 三次完整 e2e

三次串行使用 `node chrome/scripts/run-e2e.mjs --reporter=default --reporter=json --outputFile=node_modules/.cache/login-followups/e2e-round-<轮次>.json`，输出记录到对应的日志。浏览器是无头 Chromium 156，使用隔离资料目录。

| 轮次 | 整套结果 | bridge.e2e | bridge-xhr.e2e | 耗时 |
| --- | --- | --- | --- | --- |
| 1 | 38 文件、108 用例通过，0 失败、0 跳过 | 2 项通过 | 4 项通过 | 702.30 秒 |
| 2 | 38 文件、108 用例通过，0 失败、0 跳过 | 2 项通过 | 4 项通过 | 717.11 秒 |
| 3 | 38 文件、108 用例通过，0 失败、0 跳过 | 2 项通过 | 4 项通过 | 686.72 秒 |

旧的两次整套失败在本轮基线复跑时通过。查到的确定问题是测试夹具和等待：poll 返回即移除任务，会让被取消的回包丢任务；重启用例用之前任务留下的写记录提前继续；XHR 的 100 ms 超时包含了判定和发送握手。修订后等待领取确认和原任务事件，三次整套都通过。

只改身份的单元用例同时保留 Cookie、localStorage 和 sessionStorage 中已存的清单外值；再次显式提交清单时才裁掉这些值。


### 修改文件

**设计、状态、验收和使用说明**

- `.repo-review/wiki/reference/changes-since-2026-10-13.md`
- `chrome/docs/changes/bootstrap-devtools-panel/validation.md`
- `chrome/docs/changes/bridge/validation.md`
- `chrome/docs/changes/user-state-profiles/design.md`
- `chrome/docs/changes/user-state-profiles/tasks.md`
- `chrome/docs/changes/user-state-profiles/validation.md`
- `docs/v2/acceptance.md`
- `docs/v2/adapters/browser-extension.md`
- `docs/v2/status.md`
- `site/chrome-privacy.md`
- `skills/omem/references/browser.md`

**浏览器用例和夹具**

- `chrome/e2e/bridge-browser-commands.ts`
- `chrome/e2e/bridge-extra-scenarios.ts`
- `chrome/e2e/bridge-fixture.ts`
- `chrome/e2e/bridge-xhr-command.ts`
- `chrome/e2e/user-state-browser-commands.ts`

**截图脚本和命令**

- `chrome/package.json`
- `chrome/scripts/shots-act.mjs`

**扩展后台**

- `chrome/src/background/login-state-task.test.ts`
- `chrome/src/background/login-state-task.ts`
- `chrome/src/background/user-state-assistant.test.ts`
- `chrome/src/background/user-state-inspect.ts`
- `chrome/src/background/user-state-service.ts`

**扩展共享层**

- `chrome/src/shared/use-user-state-context.test.ts`
- `chrome/src/shared/use-user-state-context.ts`
- `chrome/src/shared/user-state-messages.ts`
- `chrome/src/shared/user-state-settings.ts`

**omem 判定和单元用例**

- `src/remote/browser-bridge-gate.ts`
- `test/browser-bridge-fixture.test.ts`
- `test/browser-bridge-login.test.ts`
- `test/browser-shots-act.test.ts`
