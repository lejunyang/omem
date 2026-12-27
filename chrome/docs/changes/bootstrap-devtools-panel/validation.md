# 验证记录

## 2026-12-27 长录制分段保存

- `recording.test.ts` 核对 899、900、1000、1001 和多段边界，同毫秒、跨标签页的点击或回车与提交，请求归属和回执隔离。512 份中文响应和 80 张截图合计超过 50 MiB，提前分段后全部保留。单步本身超限时列出省略项。
- `record.e2e.test.ts` 在隔离 Chromium 和本机假服务上核对控制条与侧栏提醒、单份保存、分段预览、失败重试和续录，还覆盖切换账号、迟到回执、删除步骤、缺图取消确认和演示。录制与浮层两份浏览器测试共 4 项通过。
- 宿主的导入、演示、表单提交与固定步骤 53 项测试通过。同段并发重试只写一份，演示只记一次。成员上传仍返回 403。没有连接真实账号或调用真实模型。
- 扩展 `npm run check` 通过类型检查、965 项单测和构建。`chrome/scripts/shots.mjs --only=side-record-long` 检查浅深两色的控制条、临近上限、分段预览、失败和成功。旧数据没有顺序号时，不能可靠还原同一毫秒内的先后。

## 2026-12-27 写截图时删除步骤或放弃录制

- `recording-service.test.ts` 用假时钟延迟写图回执，分别删除步骤、放弃整段录制，确认回执到了也不会恢复步骤。用四种随机顺序运行该文件，9 项均通过。
- 另在临时 Chromium 里用扩展的存储代码做对照。在 `images.put` 发出时，立即排入删除步骤或清空录制的 IndexedDB 事务，各试三次。修前六次都剩下一步，引用的截图已经删掉。修后步骤和截图都清空。
- `record.e2e.test.ts` 从侧边栏删掉一个带截图的点击，检查步骤和图片都已删除。录制与浮层的 3 项浏览器测试、驱动类型检查及 `pnpm --filter omem-chrome run check`（类型、957 项单测和构建）均通过。

## 2026-12-27 停录时取消未执行的截图和换页记录

- `recording-service.test.ts` 用假时钟检查两次点击等截图配额时停录，以及点击、换页后立刻停止又接着录。已排队的截图和换页不再执行。截图失败时后台也会通知页面恢复浮层。
- `record-overlay.e2e.test.ts` 在无头 Chromium 里等页面藏好浮层，暂缓回执。停录后才让后台收到回执，确认没有调用 `captureVisibleTab`。同一用例还核对正常录制的截图不含控制条和红框。
- `pnpm --filter omem-chrome run check` 通过类型检查、124 个文件的 955 项单测和构建。录制、浮层两份浏览器测试共 3 项通过，浮层测试驱动另过 TypeScript 检查。

## 2026-12-27 接着录时只合并本段请求

- `recording-network.test.ts` 覆盖停录后迟到的 webRequest、DevTools HAR 和页面钩子记录，以及前后两段相隔不到三秒、请求地址相同的情况。接着录的第一毫秒发起的请求也应保留。
- `pnpm --filter omem-chrome run check` 通过类型检查、124 个文件的 953 项单测和构建。录制的浏览器测试驱动另外通过 TypeScript 检查。
- `pnpm --filter omem-chrome run test:e2e -- e2e/record.e2e.test.ts` 两项通过。无头 Chromium 运行本地测试页和真实扩展，在接着录后模拟一条迟到的 HAR 消息，核对 IndexedDB 没有保存这条请求。未手动打开 DevTools。

## 2026-12-19 网页诊断、侧边栏对话和 JSON 响应

- 扩展类型检查、950 项单测和构建通过。Chromium 全套 136 项首轮通过 134 项，连接切换和标签页恢复各失败一项。包含这两项的 9 个文件单独复测，26 项均通过。切页收起对话的键盘操作也已单独验证。
- `diagnostic-panel.e2e.test.ts` 用真实扩展、本机测试服务和假 Agent 核对 HTTP 200 的业务错误、请求头、响应头、请求体、XHR 大响应、整批提问和单条摘要。去掉的请求和凭据不能出现在材料里。
- 收到长回答后在原对话追问、重开侧栏。核对追问只有新文字，回答保留 Markdown 排版，危险链接和外部图片不进入对话。单元测试另覆盖账号切换、任务失败、重试和收起时仍在途的追问。
- `panel-network.e2e.test.ts` 检查 JSON 响应自动展开、切回原文、普通文本回退和下一条 JSON 重新展开。网络面板使用 DevTools 测试替身。
- `scripts/shots.mjs` 的 `side-diag`、`side-chat`、`panel-network` 用虚构订单检查窄屏排版。跨站权限弹窗、真实远程账号和有界面的 DevTools 仍需在对应环境核对。

## 2026-12-09 跨标签页任务的文件选择框清理（T17）

- **Chrome API**：执行器按任务登记实际开始过文件选择框监视的标签页，收尾对每页调用 clear；关闭或离开名单的页按现有注入边界跳过。
- **扩展包检查**：`pnpm --filter omem-chrome run check`：类型、113 文件 / 882 项单元测试及构建通过，0 失败、0 跳过，退出码 0。
- **定向回归**：`pnpm --filter omem-chrome exec vitest run src/background/actuator-replay.test.ts src/background/actuator-page.test.ts src/background/actuator-scene.test.ts --maxWorkers=2`：3 文件、36 项通过，0 失败、0 跳过。
- **浏览器**：`pnpm --filter omem-chrome run test:e2e -- actuator-upload.e2e.test.ts`：9 项通过，0 失败、0 跳过。隔离 Chromium 经假服务派单给真实扩展，act / replay 各覆盖切页、开新页、失败和停下，收尾后可信点击再次打开各页的原生选择框。完整回执及未覆盖范围见 `../bridge/validation.md` 的 T17 章节。

## 2026-12-09 执行器跳过加载失败的子框架

- **Chrome API**：getAllFrames 的 errorOccurred 和逐帧 executeScript 拒绝只隔离该子框架，主框架失败保留地址及原因。
- **验证**：actuator-page.test.ts 六项通过，类型检查通过；浏览器故障框架用例及后续回执见 `../bridge/validation.md`。权限无变化。

## 2026-12-05 大组恢复等流式标题

- **Chrome API**：打开超过十页的收起组和撤销时，地址提交后继续等加载完成或标题不再是网址。地址和标题共用每页五秒期限；标题超时但地址已提交时照常休眠，地址未提交时继续加载。
- **验证**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、100 文件 / 779 项单元、构建通过。`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts`：11 项通过。均为 0 失败、0 跳过。
- **标题验证**：假页面先发首段，150ms 后才发 `<title>`。十二页无分组、有分组恢复和撤销后，十一页休眠仍有页面标题；不激活就再次收起，存储标题与完整地址保留。命令、报告和未验范围见 `../tab-tidy/validation.md`。

## 2026-12-05 分组指定目标窗口

- **Chrome API**：应用按最后核对的 windowId 分批，tabs.group 显式指定 createProperties.windowId。恢复分组使用首个新标签页锁定的窗口，避免 Chrome 把其他窗口的页面搬到当前窗口。
- **验证**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：100 文件、774 项单元通过，类型和构建通过。`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/标签页端到端-最终.json"`：9 项通过。均为 0 失败、0 跳过。
- **窗口验证**：两个窗口各两页，分组后逐页核对窗口不变；十二页恢复过程中创建另一个有焦点的窗口，核对原恢复窗口、分组名、组所属窗口和完整地址。无头窗口焦点与测试校正记录见 `../tab-tidy/validation.md`。日常 Chrome 界面和 Windows 真机未验。

## 2026-12-05 大组恢复先等地址提交

- **Chrome API**：恢复超过十页的收起组和撤销，先等地址提交再 discard，最多等 5 秒；超时继续加载。分组使用 discard 返回的新 id，避免无地址的休眠页和失效的分组 id。
- **验证**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：100 文件、771 项单元通过，类型和构建通过。`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/标签页端到端.json"`：7 项通过；十二页慢响应恢复和撤销后逐页激活，完整地址保留。均为 0 失败、0 跳过。
- **边界**：隔离无头 Chromium 复验，日常 Chrome 界面和 Windows 真机未验。完整记录见 `../tab-tidy/validation.md`。

## 2026-12-05 整理标签页后台

- **后台**：新增 `omem-tabs:` 消息、普通窗口清单、三条本地规则、归档后应用和恢复、每日收起、助手提案。完整地址只在扩展本地和 session 中。所有存储经过 `extension-storage.ts`，Chrome 读回时重排对象键也能正确核对。
- **权限**：发布 manifest 只新增可选 `tabGroups`；未授权可创建无名组，组名和颜色由本人点击授权后使用。
- **每日调度**：启用时核对已有 alarm 的周期，正确则保留执行时间。后台重启和普通设置保存不再重新等待一天，缺失或周期变化时补建，关闭时清除。
- **验证**：扩展 check 类型、100 文件 / 769 项单测及构建通过。每日调度回归覆盖原截止时间收起，详情在 `../tab-tidy/validation.md`。

## 操作截图的任务卡定位（2026-12-02）

- **原因**：刚结束的任务卡继续展示 30 秒，脚本点第一个“停下”可能点旧卡。按 taskId 找当前卡，并等该任务交回结果后再排下一项。
- **假服务**：补明确的 ack、presence 和完成后的待批清理；空闲等待只数活动任务。回归在 `test/browser-shots-act.test.ts`；截图入口 `pnpm --filter omem-chrome run shots` 和 `shots:store`。

## 登录态部分设定（2026-12-02）

- **消息边界**：扩展编辑支持省略 keep、keep:null 和 identity:null；助手提议仍必带 keep。两处旧本地保存调用在共享层转成 configure。
- **回归**：`user-state-assistant.test.ts`、`user-state-service.test.ts`、`use-user-state-context.test.ts` 覆盖快照保留、数字键旧档案、空字段不覆盖与接管类别转换。

## 观察发送的基线与变化文字（2026-12-01）

- **发送边界**：`watch-omem.ts` 的登记和变化上报直接复用 `shared/page-redaction.ts`。页面 URL、Bearer、敏感键值和完整 JSON 的敏感值只在发送副本中遮盖。本地归一化原文、全文指纹、待发变化保持不变。
- **相关单测**：`pnpm --filter omem-chrome exec vitest run background/watch-omem.test.ts background/watch-service.test.ts shared/watch-text.test.ts`，3 文件、40 项通过，0 失败、0 跳过。覆盖安全文字、JSON 格式保留、旧任务补登记、密钥值变化、离线序列化恢复和安全补发。
- **扩展检查**：`pnpm --filter omem-chrome run check`，类型检查、89 文件 653 项单测和构建通过，0 失败、0 跳过。
- **整套浏览器回归**：`node chrome/scripts/run-e2e.mjs`，35 文件、105 项通过，0 失败、0 跳过。无头 Chromium 加载真实扩展，使用本地假服务和假 ACP；核对登记基线、新旧文字均已遮盖，密钥值单独变化仍会上报，worker 恢复后原文基线保留。「选择」的来源地址、发送内容及材料元数据链接也通过完整回归。
- **未验范围**：真实账号、真实站点，以及真实 omem 规则执行后的通知。遮盖按现有模式识别，不能识别所有密钥；本地存储仍保留原文。

## 选择发送的页面地址（2026-12-01）

- **发送边界**：来源地址、引用记录正文里的页面地址及问答附带的当前标签页地址复用录制的 URL 遮盖规则。保留路径、普通查询参数及前端路由，去掉认证信息和密钥值。用户选择的正文、元素属性、HTML 和截图保持原内容。
- **相关单测**：`pnpm --filter omem-chrome exec vitest run sidepanel/use-clip-send.test.ts shared/omem-send.test.ts`，2 文件、17 项通过，0 失败、0 跳过。覆盖问答、存材料、演示、多条引用记录、安全地址和空来源。
- **扩展检查**：`pnpm --filter omem-chrome run check`，类型检查、88 文件 648 项单测和构建通过，0 失败、0 跳过。
- **浏览器验证**：`pnpm exec vite build --config web/vite.config.ts` 构建测试网页后，`node chrome/scripts/run-e2e.mjs e2e/omem-send.e2e.test.ts` 通过 1 文件、1 项，0 失败、0 跳过。无头 Chromium 加载真实扩展，临时 omem 使用假 ACP；核对发出请求中的安全地址、选择内容和截图，并从材料元数据读回来源地址、实际打开成功。
- **未验范围**：真实账号、真实站点及 Chrome 原生侧边栏容器内的人工复验；浏览器上下文地址的凭据遮盖由发送入口单测覆盖。

## 回放通道（2026-11-30）

`pnpm --filter omem-chrome run check` 的类型、78 文件 562 项单测和构建通过；`pnpm --filter omem-chrome run test:e2e --` 完整回归 32 文件 97 项通过。回放继续使用同一个执行器、站点名单、storage 适配和审批通道，CDP 默认关闭，权限没有新增。详细命令与恢复边界见 `../bridge/validation.md` 和 `../bridge/design.md`。

连接 storage 监听只在生效配置改变时停止任务，无关连接增改删保留任务；CDP 开启优先报告 CDP 拒绝。通道用例各用独立临时浏览器资料目录。`npm --prefix chrome run check` 的类型、84 文件 619 项单测和构建通过，配置监听相关单测 45 项及真实通道主文件 2 项通过；命令和隔离方式见 `../bridge/validation.md` 的“连接变更与通道用例隔离”。

## 环境

- 日期：2026-07-02
- Chrome 版本：待验证
- Node 版本：随本机 `npm` 环境执行
- 扩展版本：0.1.0
- 前端栈：Vue 3 + Vite 8

## 计划

- 运行 `npm run typecheck`，使用 `vue-tsc --noEmit` 检查 TypeScript 与 Vue SFC。
- 运行 `npm run build`。
- 使用 `dist` 目录加载未打包扩展。
- 打开测试页并打开 DevTools。
- 确认出现「高级网络」面板。
- 点击测试页按钮触发请求。
- 确认请求列表、详情和响应体展示正常。

## 结果

- `npm install`：通过，安装 15 个包，0 个漏洞。
- `npm install -D vite@latest @vitejs/plugin-vue@latest && npm install vue@latest`：通过，当前解析版本为 `vite@8.1.3`、`@vitejs/plugin-vue@6.0.7`、`vue@3.5.39`。
- `npm install -D vue-tsc@latest`：通过。
- `npm run typecheck`：通过，使用 `vue-tsc --noEmit`。
- `npm run build`：通过，Vite 8 成功构建 Vue 面板。
- 构建产物：`dist/manifest.json`、`dist/devtools.html`、`dist/panel.html`、`dist/test-page.html` 均已生成。
- 本地测试服务器：`http://127.0.0.1:5173/` 可启动。
- `curl http://127.0.0.1:5173/test-page.html`：可返回测试页 HTML。
- `curl http://127.0.0.1:5173/fixtures/users.json`：可返回测试 JSON。
- `agent-browser`：当前环境未安装，无法使用该 CLI 做浏览器自动化。
- Computer Use MCP：观察 Chrome 窗口时用户授权弹窗超时，未继续重试。
- 2026-07-02 追加验证：用户授权后，Computer Use MCP 可操作 Chrome，测试页可打开，DevTools 可通过 `cmd+alt+i` 打开。
- 追加验证中未看到「高级网络」Tab：`--load-extension=~/chrome-plugin/dist` 被已有 Chrome 单例接管，实际 DevTools 显示的是当前主 Chrome 已加载扩展集合。
- 使用 `open -na "Google Chrome" --args --user-data-dir=/tmp/advanced-network-profile-2 ...` 仍进入同一 Chrome 进程，未隔离出加载 `dist` 的独立实例。
- 已检查 `/Applications` 和 `$HOME` 下未发现 `Chromium.app`、`Google Chrome for Testing.app` 或 `Google Chrome Canary.app`。
- 2026-07-03 追加验证：用户关闭 Chrome 后，使用独立 `--user-data-dir` 启动 Chrome，确认进程命令行包含 `--load-extension=~/chrome-plugin/dist`，测试页和 DevTools 均可打开。
- 2026-07-03 发现构建产物中的 `devtools.html` / `panel.html` 使用 `/assets/...` 绝对路径，已将 Vite `base` 改为 `./`，重构建后资源路径变为 `./assets/...`。
- 2026-07-03 相对路径修复后再次验证，DevTools 仍未出现「高级网络」Tab；检查临时 profile 的 `Default/Preferences`，`extensions.settings` 仍为 0，说明 Chrome 未登记该命令行扩展。
- 2026-07-03 检查 Chrome 管理策略，存在 `ExtensionInstallBlocklist`，但不包含通配 `*`；暂未确认是否仍有策略或运行环境限制影响 `--load-extension`。
- 2026-07-03 尝试加入 `--remote-debugging-port=9222` 通过 CDP 查询 target，但 Chrome 在当前沙箱环境报 `Failed to initialize sandbox` / GPU process fatal 后退出，无法继续 CDP 验证。
- 2026-07-03 用户手动加载扩展后确认「高级网络」Tab 可显示，但发现 `getHAR()` 和 `Request.getContent()` 在当前 Chrome 运行时使用回调式 API，直接 `await` 会得到 `undefined`。
- 2026-07-03 已新增 DevTools API 适配层，兼容 callback / Promise 两种 API 形态，并将空 HAR 兜底为 `{ entries: [] }`。
- 2026-07-03 已补充 Payload 格式化：展示 Query String Parameters、Request Payload 和 Form Data。
- 2026-07-03 新增 Vitest 单元测试：2 个测试文件，11 个用例，覆盖 HAR/content 兼容、空内容兜底、query/post payload 格式化和搜索匹配。
- 2026-07-03 `npm run test`、`npm run typecheck`、`npm run build` 均通过。
- 2026-07-03 已实现首批原生 Network 对齐能力：录制开关、Fetch/XHR/文档/CSS/JS/图片/媒体/字体/WS/其他类型筛选、状态筛选、Headers/Payload/Response/Timing 详情页签、可见响应批量读取和 HAR 导出。
- 2026-07-03 已抽离 `network-filters` 规则并新增测试，当前 Vitest 为 3 个测试文件、15 个用例，覆盖类型筛选、状态筛选、HAR/content 兼容和 Payload 格式化。
- 2026-07-03 首批 Network 对齐后 `npm run test`、`npm run typecheck`、`npm run build` 均通过。
- 2026-07-03 已接入高级筛选 DSL 首版，支持普通关键字、`method:`、`status:`、`type:`、`domain:`、`url:`、`name:`、`mime:`、`payload:`、`response:`、`header:`、`has:` 和 `-` 负向条件。
- 2026-07-03 高级筛选 DSL 首版验证通过：`npm run test` 为 3 个测试文件、17 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已追加响应体读取护栏：超过 1MB 的响应体会跳过读取，图片/媒体/字体等非文本 MIME 会跳过读取并在 Response 中展示原因。
- 2026-07-03 已增加高级筛选帮助入口，面板内可展开查看字段条件、负向条件和 `has:` 示例。
- 2026-07-03 响应体读取护栏与筛选帮助验证通过：`npm run test` 为 3 个测试文件、20 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已升级筛选方案保存结构：新方案保存 DSL 文本、类型筛选和状态筛选；旧方案会自动补齐默认 `all` 类型/状态。
- 2026-07-03 筛选方案升级验证通过：`npm run test` 为 4 个测试文件、23 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已升级高级筛选 DSL：支持 OR 分组，例如 `(method:GET status:2xx) OR (method:POST status:4xx)`；组内条件为 AND。
- 2026-07-03 已增加筛选校验提示：可提示未知字段、非法 `status`、非法 `type`、非法 `has`、未闭合括号、未闭合引号和错误 OR 位置。
- 2026-07-03 已在筛选帮助面板加入可视化条件构建器：支持字段下拉、取反、值输入、AND 追加、OR 分组追加和示例一键填入。
- 2026-07-03 高级筛选分组与可视化构建器验证通过：`npm run test` 为 4 个测试文件、27 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已完善筛选方案管理：下拉选项仅展示名称，`title` 悬浮展示完整筛选条件；支持删除、上移、下移并持久化顺序。
- 2026-07-03 筛选方案管理验证通过：`npm run test` 为 4 个测试文件、30 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已收敛工具栏：筛选方案上移/下移/删除移动到「管理筛选」展开区；导出 HAR、刷新 HAR、清空移动到「更多」展开区。
- 2026-07-03 工具栏收敛验证通过：`npm run test` 为 4 个测试文件、30 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已将「高级 Mock 能力设计与首版实现」加入后续任务。
- 2026-07-03 已实现请求项右键菜单首版：复制 URL、复制为 cURL、复制请求头、复制响应头、复制响应、复制 HAR 条目。
- 2026-07-03 已实现高级 Mock 数据首版：支持当前域名/全部 Mock 管理；可从请求右键生成替换响应头/替换响应体规则；规则包含 matcherQuery、JSON 响应体、响应头和可编辑 JS 脚本字段。
- 2026-07-03 右键复制与 Mock 数据首版验证通过：`npm run test` 为 6 个测试文件、37 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已升级高级筛选 DSL：支持嵌套括号、隐式 AND、OR 优先级，以及 `status>=400`、`duration>500`、`size<=1mb` 等比较表达式；可视化构建器支持耗时和大小字段。
- 2026-07-03 已实现 CDP Mock 拦截首版：Manifest 增加 `debugger` 权限和 background service worker；面板同步启用规则到后台；后台通过 `Fetch.requestPaused`、`Fetch.getResponseBody`、`Fetch.fulfillRequest` 改写响应头和 JSON 响应体。
- 2026-07-03 已实现 Initiator/Stack 展示：面板支持 `Initiator` 详情页签；优先展示 HAR/DevTools request 中的 initiator，后台同时通过 CDP `Network.requestWillBeSent` 采集并按 method+url 回填调用堆栈。
- 2026-07-03 剩余任务验证通过：`npm run test` 为 6 个测试文件、41 个用例；`npm run typecheck` 与 `npm run build` 均通过，`dist/assets/background.js` 已生成。
- 2026-07-03 已修复请求右键菜单越界：菜单坐标会按 DevTools 面板视口夹紧，并通过 `max-height` + 内部滚动保证低高度下仍可点击全部菜单项。
- 2026-07-03 已实现 Mock JS 运行器首版：Manifest 增加 `offscreen` 权限和 sandbox page；background 通过 offscreen document 转发到 sandbox iframe 执行用户脚本，支持读取并返回修改后的 headers/body。
- 2026-07-03 Mock 管理 UI 已支持切换 Mock 动作，右键请求菜单新增“Mock：JS 修改响应”。
- 2026-07-03 Mock JS 运行器验证通过：`npm run test` 为 7 个测试文件、44 个用例；`npm run typecheck` 与 `npm run build` 均通过，构建产物包含 `mock-offscreen.html`、`mock-sandbox.html`、`assets/mockOffscreen.js`、`assets/mockSandbox.js`。
- 2026-07-03 已实现 Network 控制项：保留日志、禁用缓存、网络限速/离线模拟；保留日志由面板本地控制，禁用缓存和限速通过 CDP `Network.setCacheDisabled` / `Network.emulateNetworkConditions` 下发到当前 inspected tab。
- 2026-07-03 已增加状态重同步：面板初始化、重新显示、窗口聚焦和 `pageshow` 时会重新下发当前「高级网络」控制状态，降低与 Chrome 原生 Network 面板互相覆盖后的回显偏差。
- 2026-07-03 Network 控制项验证通过：`npm run test` 为 8 个测试文件、46 个用例；`npm run typecheck` 与 `npm run build` 均通过，构建产物包含 `assets/network-controls.js`。
- 2026-07-07 已修复网络面板记录误清空和过滤范围不一致问题：
  - 空 HAR 快照不再覆盖已有请求列表，避免 `getHAR()` 短暂返回空 entries 时把页面请求清空。
  - 未开启保留日志时，仅在确认主文档导航时清空旧请求；缺少主文档元数据的 HTML/document 类请求不再触发自动清空，避免 iframe 或延迟 HTML 子请求误清空。
  - 请求列表筛选与“读取响应并搜索”共用同一过滤函数，统一应用临时 DSL、类型、状态和启用的保存规则。
  - 已用现有 Edge 观察当前前台窗口，未直接改动用户当前页面。
  - `pnpm exec vitest run src/panel/network-records.test.ts src/shared/filter-presets.test.ts`：通过，2 个测试文件、14 个用例。
  - `pnpm test`：通过，17 个测试文件、108 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过；Vite 对测试页 public fixture 的普通脚本和 CSS 路径提示为构建提示，不影响产物复制和运行时加载。
- 2026-07-07 已修复未开启保留日志时刷新页面仍保留旧请求的问题：
  - 面板现在监听 `chrome.devtools.network.onNavigated` 作为页面刷新/导航的权威信号；未开启“保留日志”且已有请求时立即清空请求列表和选中项。
  - 保留上一次的主文档请求兜底判断，避免缺少导航事件时无法清空；缺少主文档元数据的 HTML/document 子请求仍不会触发清空。
  - 已补充 `shouldClearRecordsOnNavigation` 单元测试，覆盖未保留日志清空、保留日志不清空、空列表不重复清空。
  - `pnpm exec vitest run src/panel/network-records.test.ts`：通过，1 个测试文件、7 个用例。
  - `pnpm test`：通过，17 个测试文件、109 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm build`：通过；Vite 对测试页 public fixture 的普通脚本和 CSS 路径提示为构建提示，不影响产物复制和运行时加载。
- 2026-07-07 已补充注释与 e2e 测试规则：
  - `AGENTS.md` 已明确代码应尽量添加中文注释，每个函数应尽量说明用途；修复问题时应补充背景、触发条件和修复方法。
  - `AGENTS.md` 已明确新增功能或修复问题时优先评估 e2e；涉及 Chrome API、DevTools API、Mock、storage、用户状态、popup/devtools UI、跨页面同步或真实浏览器行为时，应尽量新增或更新 e2e。
  - 已为 Network 记录清空、DevTools API callback/Promise 兼容、storage 持久化修复策略、Mock 规则/脚本、用户状态 cookie/storage 身份、资源搜索和资源树构建补充中文注释。
  - 已新增 `e2e/panel-network-harness.html` 和 `e2e/panel-network.e2e.test.ts`，通过模拟 `chrome.devtools.network.onRequestFinished` 与 `onNavigated` 覆盖未开启“保留日志”刷新清空、开启“保留日志”刷新保留的面板行为。
  - `vitest.e2e.config.ts` 已补充 Vue 插件，使 e2e harness 可直接加载真实 `src/panel/panel.ts` 和 Vue SFC。
  - `pnpm test:e2e -- e2e/panel-network.e2e.test.ts`：通过，1 个 e2e 测试文件、1 个用例。
  - `pnpm test`：通过，17 个测试文件、109 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm test:e2e`：通过，3 个 e2e 测试文件、9 个用例。
  - `pnpm build`：通过；Vite 对测试页 public fixture 的普通脚本和 CSS 路径提示为构建提示，不影响产物复制和运行时加载。
- 2026-07-07 已为请求详情 Payload 和 Response 增加 JSON 树视图：
  - 新增 `src/shared/json-viewer.ts`，集中处理 JSON 字符串解析、详情面板 `Request Payload\n{...}` 展示格式兼容、树节点建模和基础类型格式化。
  - 新增 `JsonTreeView` 递归组件，支持对象和数组逐层展开；详情面板在 JSON 可解析时显示“查看 JSON 视图”，点击后原位切换为树结构，再次点击可回到原文。
  - Payload 和 Response 的 JSON 视图状态互相独立；切换请求时自动回到原文，避免上一条请求的视图状态污染新请求。
  - 已扩展 panel e2e harness，模拟带 JSON request payload 和 JSON response body 的请求，覆盖 Payload/Response JSON 视图按钮和嵌套数组展开。
  - `pnpm exec vitest run src/shared/json-viewer.test.ts`：通过，1 个测试文件、6 个用例。
  - `pnpm test:e2e -- e2e/panel-network.e2e.test.ts`：通过，1 个 e2e 测试文件、2 个用例。
  - `pnpm test`：通过，18 个测试文件、115 个用例。
  - `pnpm typecheck`：通过。
  - `pnpm test:e2e`：通过，3 个 e2e 测试文件、10 个用例。
  - `pnpm build`：通过；Vite 对测试页 public fixture 的普通脚本和 CSS 路径提示为构建提示，不影响产物复制和运行时加载。
- 2026-07-07 已修复 Network 工具栏展开面板顺序和保存筛选弹窗关闭问题：
  - `MoreActionsPanel` 已移动到 `PanelToolbar` 后方，位于 `DebuggerWarning`、`FilterManagerPanel`、Mock 面板等业务展开面板之前；模板注释明确后续新增面板不得插到“更多”前方。
  - 保存筛选弹窗确认按钮改为显式 async handler，成功持久化后由 filter manager 关闭弹窗；已补充稳定 `data-testid` 供 e2e 覆盖真实点击路径。
  - 已扩展 panel e2e：同时打开“全部筛选”和“更多”时断言“更多操作”在“全部筛选”之前；保存筛选后断言弹窗被移除且启用规则浮标变为 `1`。
  - `pnpm typecheck`：通过。
  - `pnpm test:e2e -- e2e/panel-network.e2e.test.ts`：通过，1 个 e2e 测试文件、3 个用例。
  - `pnpm test`：通过，18 个测试文件、115 个用例。
  - `pnpm test:e2e`：通过，3 个 e2e 测试文件、11 个用例。
  - `pnpm build`：通过；Vite 对测试页 public fixture 的普通脚本和 CSS 路径提示为构建提示，不影响产物复制和运行时加载。
- 2026-07-03 已增加 debugger 可用性检测：background 将 attach/sendCommand 失败分类为 `debuggerUnavailable`，面板会展示顶部错误提示和重新开启方式。
- 2026-07-03 已优化 Mock 管理面板：Mock 方式是唯一生效入口，替换 JSON 响应体时只展示 JSON 编辑器，JS 修改响应时只展示 JS 编辑器，替换响应头时不展示 JSON/JS 编辑区；规则卡片支持折叠。
- 2026-07-03 Mock 面板优化验证通过：`npm run test` 为 8 个测试文件、46 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已限制 Mock 管理面板宽度：长域名、同步消息、规则名称、规则摘要和匹配条件支持省略展示并通过悬浮 title 查看完整内容；匹配条件输入框增加最大宽度。
- 2026-07-03 已完成 Mock 管理增强：面板宽度改为随 DevTools 自适应；右键添加 Mock 先生成草稿，确认后才保存；新增 Mock 组并按页面 URL 包含文本匹配；被 Mock 请求会在列表中展示 Mock 标记；删除「Mock 当前域名」入口。
- 2026-07-03 已完成筛选帮助迁移：删除独立「筛选帮助」按钮，将语法说明、示例和可视化构建器放入「管理筛选」面板。
- 2026-07-03 已完成调用栈源文件跳转：Initiator Source 和 Call Stack 帧通过 `chrome.devtools.panels.openResource` 打开 DevTools Sources 对应文件位置。
- 2026-07-03 Mock 组和交互增强验证通过：`npm run test` 为 8 个测试文件、47 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已修复 Mock 管理布局：草稿标题行居左，Mock 匹配条件输入框最大宽度为 100%，Mock 组页面 URL 条件输入框更宽。
- 2026-07-03 已验证并增强 FormData Payload：`multipart/form-data` / `x-www-form-urlencoded` 优先结构化展示 Form Data；包含文件或二进制字段时值展示为 `<二进制>`。
- 2026-07-03 FormData 和布局调整验证通过：`npm run test` 为 8 个测试文件、48 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已增强 Mock 面板定位：右键创建 Mock 草稿、确认保存 Mock 规则后，面板会在 `nextTick` 后滚动到顶部，确保最新草稿或最新保存规则优先可见。
- 2026-07-03 已增强持久化可靠性：筛选方案使用 `advancedNetwork.filterPresets`，Mock 规则使用 `advancedNetwork.mockRules`，Mock 组使用 `advancedNetwork.mockGroups`，Network 控制状态使用 `advancedNetwork.networkControls`；面板加载后只会在读取到旧数据且需要修复结构时回写到 `chrome.storage.local`。
- 2026-07-03 Mock 滚动和持久化回写验证通过：`npm run test` 为 8 个测试文件、48 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 复现并修复持久化清空问题：`chrome.storage.local` 中列表数据可能在 DevTools/扩展存储视图里表现为 `{ "0": item }` 数字键对象，旧 normalizer 只接受数组，会在面板初始化时误归一化为空并回写，导致重开 DevTools 后清空筛选方案。
- 2026-07-03 已新增 `stored-list`、`extension-storage` 和 `persistent-state` 测试，覆盖数字键对象读取、缺失 key 不回写空数组、callback/Promise storage API 兼容和 `chrome.runtime.lastError`。
- 2026-07-03 已调整持久化策略：读取缺失 key 时不主动回写空列表；只有读取到旧数据且需要结构修复时才回写；写入后会读回校验 key 存在。
- 2026-07-03 已新增 `AGENTS.md`，明确后续不能继续把功能堆入 `App.vue`，Chrome storage 读写必须走统一适配层并配套回归测试。
- 2026-07-03 已完成 `App.vue` 首轮模块化拆分：新增 `PanelToolbar`、`FilterManagerPanel`、`MockManagerPanel`、`MoreActionsPanel`、`RequestTable`、`RequestDetail`、`RequestContextMenu`、`DebuggerWarning` 等组件，并抽离 `use-filter-manager`、`panel-options`、`panel-types`、`formatters`。
- 2026-07-03 App 拆分验证通过：`App.vue` 从 1466 行降至 828 行；`npm run test` 为 10 个测试文件、55 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-03 已修复「读取响应并搜索」：按钮不再依赖临时文本筛选后的可见列表，而是读取当前类型、状态和已启用筛选规则范围内尚未加载的响应体，避免输入 `response:` 后列表为空导致无目标读取。
- 2026-07-03 已完成筛选管理改造：移除工具栏筛选方案下拉，保存筛选移动到输入框旁并改为自定义弹窗；全部筛选面板展示所有规则，支持启用、编辑名称/DSL/类型/状态、上移、下移和删除；多条启用规则按 AND 生效并在工具栏展示合并结果。
- 2026-07-03 已扩展高级筛选 DSL 和可视化构建器：字段支持 `field~/pattern/i` 正则匹配和 `field!~/pattern/i` 正则不匹配；对比方式按字段动态限制，`keyword` 暂仅支持包含，数值字段支持等于和大小比较。
- 2026-07-03 筛选管理改造验证通过：`npm run test` 为 10 个测试文件、57 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-04 已调整高级筛选默认语义：裸文本等价于 `url:文本`，裸正则等价于 `url~/pattern/i`；全局关键字搜索改为显式 `keyword:文本`，并支持 `keyword~/pattern/i` 与 `keyword!~/pattern/i`。
- 2026-07-04 URL 默认筛选和显式 keyword 验证通过：`npm run test` 为 10 个测试文件、58 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-04 已调整筛选工具栏：输入框右侧新增连接式 `?` 语法帮助按钮和 `+` 条件构建按钮；高级筛选语法迁移到独立弹窗，条件构建器迁移到独立弹窗并将「排除」改为「否定」。
- 2026-07-04 已调整规则生效提示：「全部筛选」显示启用筛选规则数量浮标，「全部 Mock」显示启用 Mock 规则数量浮标，数量为 0 时不展示浮标且不再使用蓝色高亮。
- 2026-07-04 筛选弹窗和浮标 UI 验证通过：`npm run test` 为 10 个测试文件、58 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-04 已完成筛选 UI 微调：条件构建器「否定」放到「对比方式」标题右侧；语法弹窗补充建议优先点击 `+` 可视化添加筛选条件；输入框右侧按钮保持连接式圆角。
- 2026-07-04 已完成面板 context 重构：新增 `use-panel-context` 集中管理状态、computed、初始化流程和操作函数，`App.vue` 只负责 provide context 和组合页面，子组件改为通过 inject context 获取状态与动作。
- 2026-07-04 面板 context 重构验证通过：`npm run test` 为 10 个测试文件、58 个用例；`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-04 已修正筛选工具栏按钮圆角优先级和条件构建器空位：`?` 按钮强制无圆角，`+` 仅保留右侧圆角；「对比方式」移除旧包装占位并压缩列宽。`npm run test`、`npm run typecheck`、`npm run build` 均通过。
- 2026-07-04 已继续修复筛选工具栏和构建器布局：连接按钮改为叠边保留左边框，hover 时边框高亮完整；可视化构建器标题行统一高度，避免「否定」checkbox 撑高单列。
- 2026-07-04 已完善 Mock 展示和替换响应头能力：请求列表仅在存在启用 Mock 规则时显示 Mock 列；替换响应头模式支持在草稿和已保存规则中编辑 `responseHeaders`，后台仍保留原响应体并合并响应头。`npm run test`、`npm run typecheck`、`npm run build` 均通过。
- 2026-07-04 已修复筛选输入框连接按钮 hover 相邻边框遮挡：连接组外框统一负责整体边框，内部按钮只绘制分隔线，悬浮按钮会联动高亮相邻分隔线。
- 2026-07-04 已新增浏览器右上角 popup Mock 管理页：`manifest.json` 增加 `action.default_popup`，Vite 多入口新增 `popup.html`，popup 与 DevTools 均监听 `chrome.storage.onChanged` 以同步 Mock 规则和 Mock 组。
- 2026-07-04 已支持 Mock 组内主动新增规则：新增空白 Mock 规则构造函数，默认启用并使用“替换响应头”模式；`npm run test` 为 10 个测试文件、59 个用例，`npm run typecheck` 与 `npm run build` 均通过。
- 2026-07-04 已修复 popup Mock 管理页布局：popup 作用域内取消 Mock 面板撑满高度，内容靠上自然排列，底部同步状态仅在有消息时展示；`npm run test`、`npm run typecheck`、`npm run build` 均通过。
- 2026-07-04 已优化 Mock 管理面板：左侧改为 Mock 组导航和新增入口，右侧展示当前组启用状态、组名称、页面 URL 条件和组内规则；宽度充足时组列表展示排序/删除，宽度不足时收起为首字头像和启用状态点，并可通过顶部按钮展开完整组菜单。`npm run typecheck`、`npm run test`（10 个测试文件、59 个用例）和 `npm run build` 均通过。
- 2026-07-04 已微调 Mock 组导航：组排序和删除按钮从“上/下/删”改为 `↑`、`↓`、`×` 图标并保留 title/aria-label；窄宽度下 Mock 组头像缩小，顶部按钮改为 `←` / `→`，点击后在左侧栏内展开或折叠完整组列表，不再使用悬浮面板。`npm run typecheck`、`npm run test`（10 个测试文件、59 个用例）和 `npm run build` 均通过。
- 2026-07-04 已修复 popup 底部提示条间距：popup 根布局从固定最小高度的三行 grid 改为内容自然排列的 flex 布局，Mock 面板不再通过 `1fr` 撑开 footer 前的空白，底部提示条在高度变化后仍紧跟内容。`npm run typecheck`、`npm run test`（10 个测试文件、59 个用例）和 `npm run build` 均通过。
- 2026-07-04 已修复 Mock 组导航窄宽度删除按钮显示异常：组行禁止换行，组行内图标按钮固定为 28px 方形并居中显示，避免 `×` 被压缩或换到下一行。`npm run typecheck`、`npm run test`（10 个测试文件、59 个用例）和 `npm run build` 均通过。
- 2026-07-04 已新增 Chrome 插件图标：生成灰色未生效和蓝色生效两套圆形网络 + `+` 图标，包含 `16/32/48/128` PNG 和 SVG 源图；`manifest.json` 默认引用灰色图标，background 会监听 `advancedNetwork.filterPresets`、`advancedNetwork.mockRules`、`advancedNetwork.mockGroups` 并在存在启用筛选规则或启用 Mock 规则且所属组启用时通过 `chrome.action.setIcon()` 切换为蓝色。`npm run typecheck`、`npm run test`（10 个测试文件、59 个用例）和 `npm run build` 均通过，`dist/icons` 已包含全部图标资源。
- 2026-07-04 已改造为 Vitest Browser Mode + Playwright provider e2e harness：`pnpm test:e2e` 会构建扩展，通过 Browser Mode 的 `chromium` browser project 启动持久化浏览器 profile，加载 `dist` 扩展，并通过 `browser.commands` 打开真实 `chrome-extension://<id>/popup.html`。
- 2026-07-04 e2e 浏览器选择已改为环境配置：仓库配置不再固定本机 Edge 路径；本机可在不提交的 `.env.local` 中配置 `E2E_BROWSER_EXECUTABLE_PATH` 或 `E2E_BROWSER_CHANNEL`，未指定时使用 Playwright/Vitest Chromium，缺少浏览器二进制时运行 `pnpm test:e2e:install-browser` 安装。
- 2026-07-04 已新增 popup Mock e2e：清空 `chrome.storage.local` 后创建 Mock 组、编辑组名称和页面 URL 条件、新建 Mock 规则草稿、编辑规则名称和匹配条件、确认保存，并验证 `advancedNetwork.mockGroups` / `advancedNetwork.mockRules` 在刷新后仍可恢复。
- 2026-07-04 已扩展 popup Mock e2e 覆盖三种 Mock 方式持久化：默认替换响应头、替换 JSON 响应体、JS 修改响应。
- 2026-07-04 已扩展 popup Mock e2e 覆盖取消草稿不应写入 Mock 规则。`pnpm test:e2e` 通过，6 个 e2e 用例。
- 2026-07-04 e2e 过程中已为 popup Mock 自身写入增加串行队列和忽略自身 `chrome.storage.onChanged` 回调保护，避免本页保存后被旧 storage 变更回灌打断当前选中组或草稿流程。
- 2026-07-04 已修复 `vitest.e2e.config.ts` env 类型问题：配置文件阶段使用 Vite `loadEnv(mode, root, "E2E_")` 读取 `.env.local`，同时合并可选 `import.meta.env`；仓库仍不固定本机浏览器路径，可通过未提交的 `E2E_BROWSER_EXECUTABLE_PATH` / `E2E_BROWSER_CHANNEL` 配置。
- 2026-07-04 已扩展 e2e 覆盖 CDP Mock 真实响应改写：Browser Mode command 打开真实测试页，向 background 发送 `advanced-network:sync-mock-rules`，触发 `/fixtures/users.json` fetch，并断言页面输出被 `Fetch.fulfillRequest` 替换为 `{ "e2eMocked": true }`。
- 2026-07-04 针对性验证：`pnpm exec vitest list --config vitest.e2e.config.ts` 通过，收集 7 个 e2e 用例；`pnpm exec tsc --noEmit --pretty false --target ESNext --lib ESNext,DOM,DOM.Iterable --module ESNext --moduleResolution Bundler --types vite/client,node,chrome --skipLibCheck vitest.e2e.config.ts e2e/browser-commands.ts e2e/popup-mock.e2e.test.ts` 通过。
- 2026-07-04 最终验证：`pnpm test` 通过，12 个测试文件、68 个用例；`pnpm typecheck` 通过；`pnpm build` 通过；`pnpm test:e2e` 通过，2 个 e2e 文件、7 个用例；`git diff --check` 通过。
- 2026-07-04 已新增 e2e 专用 manifest patch：`pnpm test:e2e` 在构建后临时给 `dist/manifest.json` 注入测试页 `host_permissions`，用于自动验证需要 host 权限的 Cookie、Storage、scripting 流程；源码 `public/manifest.json` 不增加默认 host 权限。
- 2026-07-04 e2e 扩展后验证：`pnpm test:e2e` 通过，2 个 e2e 文件、8 个用例。
- 2026-07-04 已将 e2e manifest patch 改为可还原流程：`pnpm test:e2e` 执行 `node scripts/run-e2e.mjs`，脚本先构建扩展，保存原始 `dist/manifest.json`，临时注入测试页 `host_permissions`，并在 Vitest 成功或失败后通过 `finally` 写回原始 manifest。
- 2026-07-04 已破坏性升级 Mock JS 脚本接口：脚本入参改为 `{ request, response }`，其中 `request` 包含请求方法、URL 拆解、query、请求头和请求体，`response` 包含原响应 `status`、`headers`、`body`；返回对象改为 `{ status, headers, body }`，CDP `Fetch.fulfillRequest` 会使用脚本返回的 status。
- 2026-07-04 已在 Mock 规则面板 “JS 脚本” 标题旁新增问号说明弹窗，解释入参、返回对象和示例脚本；`pnpm exec vitest run src/shared/mock-script.test.ts src/shared/mock-rules.test.ts` 通过，覆盖 query/header/status 归一化。
- 2026-07-04 最终验证：`pnpm test` 通过，12 个测试文件、69 个用例；`pnpm typecheck` 通过；`pnpm build` 通过；`pnpm test:e2e` 通过，2 个 e2e 文件、8 个用例；`dist/manifest.json` 在 e2e 后已还原为仅包含 `optional_host_permissions`；`git diff --check` 通过。

### 按站点同步 Mock 集

- **浏览器存储**。在 Chromium 中运行 `pnpm --filter omem-chrome run test:e2e -- e2e/mock-sync.e2e.test.ts`，7 项通过。用真实 IndexedDB 和 Web Locks 验证连接、转发设备和登录凭据隔离，以及本地并发保存和发布。
- **请求与订阅**。浏览器用例用可控的 HTTP 应答复现断网、403、409 和提议处理。`pnpm --filter omem-chrome run check` 的 261 项单测通过，涵盖 SSE 鉴权、分块和取消。宿主的 `test/mocks-*.test.ts` 共 47 项通过。

### 按场景在页面钩子与 CDP 执行 Mock 集

- **真实页面**。无头测试 Chromium 使用独立配置，连接本地 omem 和回环测试站。两条路径均验证切场景、透传补丁、补丁失败、脚本、延迟、断网、流程记值、标签页覆盖、复现链接和关闭总开关。录制读到页面实际看到的正文。补交同请求的原始 HAR 后，仍保留页面收到的补丁正文和 Mock 标记。
- **取消请求**。分别用 Request 自带的信号、已取消的信号、XHR abort 和 timeout 访问会记住请求值的延迟接口。页面钩子的异步脚本用例记录 fetch 拒绝和沙箱回包的先后，核对原取消原因及迟到回包后的命中。后台保留原流程状态，后续完成的提交才推进流程。
- **提议试用**。`e2e/mock-trial.e2e.test.ts` 通过扩展消息分别试用已有集和预留集。在页面钩子和 CDP 下检查列表、详情和页面响应，刷新后结束试用并核对原组合。
- **回归命令**。`pnpm --filter omem-chrome run test:e2e e2e/mock-sets.e2e.test.ts e2e/mock-sync.e2e.test.ts e2e/popup-mock.e2e.test.ts e2e/record.e2e.test.ts e2e/pick-and-hook.e2e.test.ts e2e/panel-network.e2e.test.ts e2e/user-state-login.e2e.test.ts`，7 文件 25 项通过。测试只使用缓存的 Playwright Chromium 和假 ACP。
- **单元与构建**。`pnpm --filter omem-chrome run check`，40 文件 291 项通过，扩展类型和构建通过。运行 `npm run typecheck` 及宿主的 Mock 契约、schema 和六个共用测试文件，8 文件 102 项通过。
- **界面边界**。现有 popup 的手工规则仍由旧路径匹配。新的侧边栏、面板编辑器和 popup 开关另行接入。复现链接和版本冲突的处理见[执行与对接说明](../mock-sets/design.md)。

## 发现问题

- `@types/chrome` 中 `chrome.devtools.network.getHAR()` 仍表现为旧回调签名，官方文档已显示 Promise 形式；当前实现使用局部类型适配。
- Vite 默认多页面输出会保留 `src/` 路径，已通过配置 `root: "src"` 和 `outDir: "../dist"` 修正，确保 `manifest.json` 能找到 `devtools.html`。
- 当前验证尚未覆盖真实 Chrome DevTools 面板加载和 `Request.getContent()` 运行时返回结构。
- 当前机器已有 Chrome 进程会拦截新的 `--load-extension` 启动参数；在不关闭主 Chrome 的情况下，无法确认 `dist` 扩展被真实加载。
- 当前机器在 Chrome 关闭后可启动独立 profile，但 `--load-extension` 未写入 profile 扩展设置，真实 DevTools 面板仍不可见；需要下一步手动在 `chrome://extensions` 加载未打包扩展或使用 Chrome for Testing/Chromium 复验。
- 当前 Chrome DevTools API 类型定义和运行时行为存在差异，面板必须使用兼容层而不能直接假设 Promise API。
- Response 正文读取仍需要按需触发；当前已具备大小和 MIME 护栏，后续需要继续细化加载失败原因和可配置阈值。
- Mock JS 脚本运行器已接入 sandbox/offscreen，但仍需要用户重新加载扩展后在真实 Chrome DevTools 面板内复验；新权限包括 `debugger` 和 `offscreen`。
- CDP Mock、JS Mock、Initiator、禁用缓存和网络限速需要用户重新加载扩展并接受 `debugger` 权限提示后，在真实 Chrome DevTools 面板内复验。
- 如果用户关闭/拒绝 `debugger` 权限提示，面板可继续展示 HAR 请求和本地筛选，但依赖 CDP 的功能会不可用；当前实现会在 footer 和顶部警告区展示 `调用堆栈观察启动失败`、`Network 控制不可用` 或 `Mock 同步失败`，并提示重新加载扩展、刷新页面、重新打开 DevTools 后在 Chrome 提示中选择「允许」。
- Chrome 扩展无法可靠读取原生 Network 面板的 Preserve log / Disable cache 勾选状态；高级网络继续保存自己的控制状态，并在面板重新显示时按自身状态重新下发。
- Mock 组的页面 URL 条件当前按“包含文本”匹配；面板同步 Mock 规则时会通过 `chrome.devtools.inspectedWindow.eval("location.href")` 把当前页面 URL 传给 background，后续主文档导航也会通过 CDP Network 事件刷新页面 URL。
- 筛选方案和 Mock 数据持久化依赖当前 Chrome profile 下的扩展 `chrome.storage.local`；关闭 DevTools、关闭页面或关闭浏览器不会清除，卸载扩展、切换扩展 ID/profile 或清除扩展数据会导致数据不可用。
- 已知修复点：如果 `chrome.storage.local.get(null)` 看到 `advancedNetwork.filterPresets`、`advancedNetwork.mockRules` 或 `advancedNetwork.mockGroups` 是 `{ "0": ... }` 形态，面板必须正常恢复为列表，不能在初始化时写回空对象或空数组。
- 当前 e2e 已覆盖 popup Mock 管理持久化和 CDP Fetch 拦截后的真实网络响应改写；后续仍可继续补充 JS Mock 真实执行、替换响应头真实响应和 debugger 拒绝场景。

## 后续动作

- 加载 `dist` 为未打包扩展。
- 打开 `http://127.0.0.1:5173/test-page.html`。
- 打开 DevTools 并确认「高级网络」Tab 可见。
- 点击 `Run all`，确认请求列表和详情展示正常。
- 点击 JSON 请求，确认 Response 可读取并可被筛选命中。
- 如果要全自动验证扩展加载，建议安装 Chrome for Testing/Chromium，或允许临时关闭当前 Chrome 后用独立 `--user-data-dir` 启动。
- 如果命令行加载继续失效，改走 `chrome://extensions` 手动加载未打包扩展，并检查扩展错误详情。

## 2026-10-13：功能检查、UI 与独立居中模拟器

详细设计和发现清单见 [mobile-simulator-review.md](mobile-simulator-review.md)。

### 自动化范围

- 单元测试：23 文件、132 条。新增：tab 操作队列的重放/关闭竞态、失败后的继续执行、嵌入策略按 tab/frame/resource type 隔离、URL 协议限制、CSP 指令保留、两个配置 context 的过期初始化读取。
- 类型检查：`pnpm typecheck`。
- 生产构建：`pnpm build` 通过，`git diff --check` 通过。构建仍有两条既有测试 fixture 路径警告，对应 js/css 均存在于 dist，真实资源测试继续通过。没有新增依赖或权限；最低 Chrome 版本调整为 125。
- 浏览器：Chrome for Testing **149.0.7827.55**，完整 **5 文件 / 15 条**通过；Edge **155.0.4283.45** 的完整 **5 文件 / 15 条**也通过。真实加载构建扩展与 MV3 worker；使用独立 profile、无头模式，没有操作用户已打开的浏览器。
- 原 DevTools 面板由 API harness 驱动；popup、后台消息、storage、CDP、真实网页和 iframe 是实际浏览器路径。不能把 harness 等同于手动停靠 DevTools 的验收。

### 新模拟器的实际断言

1. HTTP 测试服务器返回 `X-Frame-Options: DENY` 和 `frame-ancestors 'none'`，页面仍能在指定业务 iframe 中加载。
2. 其他 CSP 保留：测试页的无 nonce 内联脚本被浏览器拒绝，同源外部脚本可以执行。
3. 业务页面首次脚本读取的 DPR 标识为 3；真实 iframe CSS 视口是 393 × 852；UA 含 iPhone、maxTouchPoints 为 5。
4. 原生输入框可输入中英文；实际鼠标点击生成单指 touch，明确断言 `isTrusted === false`；拖动能滚动超过 100px。
5. 页面内链接可导航。切换横屏并关闭 touch 后，宽高为 852 × 393、maxTouchPoints 为 0、鼠标点击不再生成 touch 事件。
6. 原标签页的宽度、DPR、UA、touch 点数不变。
7. 画布水平居中；暗色 640px 窗口仍在可用区域内；560px 面板无横向整体溢出；760 × 600 popup 高度不超出原生上限。
8. 新 UI 路径不能出现 pageerror。原面板测试桩缺少 runtime.connect 的异常已修复。
9. 原页面模式增加并发 refresh/disable 路径，等待旧计时器后状态仍为关闭。

截图位于自动化输出 `e2e/__screenshots__/`：`simulator-desktop.png`、`simulator-dark-narrow.png`、`panel-network.png`、`panel-device-narrow.png`、`popup-device.png`。已逐张检查；截图需等待原生浏览器窗口 resize 稳定，立即截取会捕获过渡合成帧。截图目录按现有规则忽略，不提交临时产物。

### 证据边界

- 居中画布的 DPR / screen / orientation 是 JS 属性模拟；浏览器 CSS resolution、pointer/hover 媒体查询、引擎和真实硬件保持原值。测试也明确断言 coarse=false，不能称作原生 mobile 模式等价实现。
- 未完成所有真实业务站点、支付/登录流程、所有最低支持版本、长期运行、多点触控或真机对照验收。
- 本轮没有宣称此前原页面缩放/DevTools dock 问题全部消失；新画布避免依赖该缩放路线，原模式边界仍保留。
- 初次全量回归曾出现“storage 已创建配置，UI 删除按钮消失”的时序失败；新增延迟读取测试并修复 stale read，不能用一次重跑通过掩盖竞态。

## 2026-11-20 录制

- 单元测试 `src/shared/recording.test.ts`（15 项）：敏感输入框、地址 / 请求头 / 请求体的遮盖（再遮一次不变、先遮后截断）、webRequest 和 DevTools 类型、两边记录的合并（哪边先到都一样）、HAR 转换、输入合并、步骤说法、上传内容的截图和请求上限。
- e2e `e2e/record.e2e.test.ts`：真实 Chromium 加载构建，开始录制后 REC 角标出现；填写三个输入框（密码、验证码只记“受保护”）、点击（有截图）、标记、点链接换页，步骤依次写进 `omem-record`；webRequest 记下 POST，地址里的 `access_token` 和请求体里的密码换成占位，请求头的 authorization 遮掉，整份数据里找不到原值；停止后角标消失；侧栏录制页列出 7 步，点两次 ✕ 后剩 6 步。侧栏改成两页后 pick 的 e2e 照常通过。
- 侧栏录制页的浅色和深色截图看过（未开始、录制中带标记输入框、已停止），400 宽没有横向溢出。
- 没自动化的：`chrome.permissions.request` 的授权弹窗（e2e 的 manifest 直接带 `<all_urls>`）、在页面上指出元素（e2e 只发了不带元素的标记）、DevTools 开着时 `onRequestFinished` 补响应体（自动化里打不开 DevTools 页面，只有 HAR 转换和合并的单元测试）、service worker 被回收后接着录。风险：回收后合并用的最近记录只在内存里，同一个请求可能记两条。替代验证：在真实 Chrome 里录一段，在 `chrome://serviceworker-internals` 停掉 worker 后接着操作，看步骤和请求是否接着记。

## 2026-11-29 侧边栏的壳和改名

- 改动：侧边栏拆成壳（`SidepanelApp.vue`）和页面（`pages.ts` 注册，「选择」页 `PickPanel.vue`、「录制」页 `RecordPanel.vue`）；打开侧边栏改成通用消息 `omem-side:open`（`src/shared/sidepanel.ts`、`src/background/sidepanel-service.ts`），快捷键命令 `open-pick-basket` 改为 `open-sidepanel`；新增 storage 键 `omem.sidepanel.view`（local，上次停的页）和 `omem.sidepanel.pendingView`（session，打开时要求的页）。界面上「拾取」「拾取篮」改叫「选择」和 omem 的侧边栏，扩展最早的名字统一改叫 omem。storage 键统一换成 `omem.<名>`，消息换成 `omem-net:` / `omem-mock:` / `omem-resources:` / `omem-user-state:` / `omem-device:`，不迁移：升级后以前存的 Mock 规则、筛选方案、用户状态、设备配置不会带过来。
- 单元测试 `src/shared/sidepanel.test.ts`：只认注册过的页面 id；读回上次停的页；旧版本存的、数字键对象、没有这个 key 都当没存过且读时不回写；要求的页面过期、给别的窗口、页面不认识都不算。
- e2e `e2e/pick-and-hook.e2e.test.ts`「侧边栏」：点录制后 `omem.sidepanel.view` 为 record，重开仍在录制；侧边栏开着时往 session 写要求的页面会切到「选择」（onChanged），加载时读到要求的页面优先于上次停的页，过期的要求不生效。其余 e2e（选择、录制、连接 omem 发送、演示）全部通过。
- 截图：浅色、深色下侧边栏 320 和 400 宽（选择页带两条记录、录制页）、popup、页面工具条和「已记下」提示看过；在导航里临时加到六个标签，320 宽时横向滚动，标签不被压窄。
- 没自动化的：`chrome.sidePanel.open` 要用户手势，e2e 里没有手势，没测从页面工具条的「侧边栏」按钮和快捷键真正打开侧边栏；那条路只测了打开之后“显示哪一页”的部分。替代验证：在真实 Chrome 里选一个元素，点工具条的「侧边栏」和提示里的「去侧边栏看」，看侧边栏打开并停在「选择」页；先切到「录制」再点一次，看是否切回「选择」。

## 2026-11-29 网页报错诊断

`e2e/diagnostic.e2e.test.ts` 验证消息、同源出错行、可视区截图，以及 worker 停止并重启后的失败请求。`e2e/diagnostic-buffer.e2e.test.ts` 验证授权注册、两类缓冲和 console 开关。协议与边界见[诊断设计](../diagnostics/design.md)。

## 2026-11-29 用户状态本地登录复验

- 扩展从授权主机捕获普通及第一方分区 Cookie，把标签页的 Web Storage 快照一并写进档案。Chrome 的三条用户操作消息继续可从 popup 和 DevTools 面板发出。
- 本地登录 e2e 覆盖 A/B 往返、两种覆盖方式、不同主机、同主机不同端口、同源 iframe、停用和浏览器重启。完整结果见[用户状态验证记录](../user-state-profiles/validation.md#2026-11-29-chromium-本地登录复验)。

## 2026-11-29 页面钩子录制响应体

- **实现检查**：`npm run typecheck` 通过。`npx vitest run test/remote-import.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：7 文件、76 项通过，0 失败、0 跳过。
- **扩展检查**：`npm --prefix chrome run check`：类型检查通过，34 文件、236 单测通过，构建通过。`pnpm --filter omem-chrome run check` 被 pnpm 11 的 `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH` 拒绝（依赖目录是复用主仓库的软链接）；npm 跑的是同一条包脚本。
- **已覆盖的边界**：512 KiB 读取上限、32K 字符截断、UTF-8 分块、五秒流超时、SSE / opaque / 二进制排除、XHR responseType、未录零 clone、停止取消、桥查询竞态、坏形状与超长事件、三来源六种先后、DevTools 优先、Mock 标记、worker 恢复和计数。
- **性能**：没在录的 fetch 不增加采集 clone。录制中符合类型的 fetch 增加一个 clone、reader 和五秒定时器；读取最多 512 KiB，保留字符串最多 32K。XHR 使用已收到的响应，不增加请求。每份正文过一次 JSON 事件和扩展消息，后台校验、遮盖并与请求一起写 IndexedDB。
- **浏览器验证**：设置 `E2E_BROWSER_EXECUTABLE_PATH` 为已有的 Playwright 测试 Chromium 后，`npm --prefix chrome run test:e2e -- e2e/record.e2e.test.ts e2e/popup-mock.e2e.test.ts e2e/panel-network.e2e.test.ts e2e/pick-and-hook.e2e.test.ts`：4 文件、13 项通过，0 失败、0 跳过。默认 Playwright 对应的新 Chromium 未下载，使用缓存中的无头测试 Chromium 和独立资料目录。
- **录制样本**：JSON fetch / XHR 有正文、敏感字段遮盖，SSE 无正文，1 MiB JSON 的原响应完整（1,048,612 字符），录制正文有截断标记；导航和子标签页在解析 HTML 时立即发出的请求有正文。未录和停止后的采集 clone 增量均为 0；Mock 两种请求拿到的和录下的都是改写后的正文，扩展无 debugger 连接，fetch / XHR 的 Initiator 仍有调用栈。带正文计数为 11。
- **worker 恢复**：测试驱动用 ServiceWorker 域停止扩展 worker，等 `stopped` 事件后以消息重新唤醒，收到 `running` 后原页面继续录；IndexedDB 请求和计数保留。
- **产物**：`T2/录制响应体样本.json`、`e2e-results.json`、`e2e.log`、`unit-results.json`、`unit.log` 和 `chrome-check.log`，随交办交付。新 e2e 驱动另外用 `node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution Bundler --allowImportingTsExtensions --types chrome,node e2e/record-body-browser-commands.ts`（在 `chrome/` 下）类型检查通过。
- **待人工复验与取舍**：真实站点和打开 DevTools 的 HAR 客户端交付路径待验，三来源优先级已做单元验证。五秒上限也会跳过耗时更长的有限响应；文本或截断后无法解析的 JSON 沿用现有整体遮盖规则。未做性能压测。

## 2026-11-29 首屏 XHR 的录制状态握手

- **采集时序**：新文档的状态待确认时先保留 XHR 元信息和完成监听，最多 128 个、等待五秒。回包在 send 后、loadend 前后均可采当前区间的正文。确认关闭、请求早于区间、握手超时及停止均不补采；已确认录制的 XHR 不受握手数量上限限制。
- **区间恢复**：`omem-record:hook-state` 返回当前连续录制的 `since`，接着录时更新本地 `bodyStartedAt`；worker 重醒后恢复它，旧记录沿用 `startedAt`。原始录制开始时间保持不变。
- **检查**：`npm run typecheck` 通过。`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：6 文件、71 项通过，0 失败、0 跳过。`npm --prefix chrome run check`：类型、34 文件 245 单测、构建通过，0 失败、0 跳过。要求的 `pnpm --filter omem-chrome run check` 仍因依赖软链接触发 `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`，npm 执行同一包检查脚本。
- **浏览器用例**：`npm --prefix chrome run test:e2e -- e2e/record.e2e.test.ts e2e/popup-mock.e2e.test.ts e2e/panel-network.e2e.test.ts e2e/pick-and-hook.e2e.test.ts`，通过 `E2E_BROWSER_EXECUTABLE_PATH` 指定缓存中的无头测试 Chromium：4 文件、13 项通过，0 失败、0 跳过。导航和子标签页在解析 HTML 时立即发 XHR，分别覆盖 json 和默认 responseType，正文采集并遮盖，样本带正文计数为 13。
- **驱动类型**：在 `chrome/` 下运行 `node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution Bundler --allowImportingTsExtensions --types chrome,node e2e/record-body-browser-commands.ts e2e/record-browser-commands.ts`，通过。
- **步骤用例的时间次序**：点击触发输入框失焦时，填写与点击可能使用相同的毫秒时间戳，按时间排序后顺序受 UUID 影响。驱动先让验证码输入框失焦，再按实际落库结果等待三个填写步骤，之后点击；七步内容、遮盖、截图和删除断言保留。失败样本和最终样本随 T3 交付。
- **性能与边界**：状态待确认的 XHR 多保留一个引用、元信息、loadend 监听及五秒定时器，不增加网络请求，不延迟页面 send，也不提前读正文。确认关闭及停止会清理监听。超过握手数量或等待上限的请求跳过；真实站点与高并发性能压测仍待验，正文协议上限的统一留待后续修改项。

## 2026-11-29 首屏 fetch 的录制状态握手

- **原因**：旧 fetch 只在状态已确认开启时 clone。新文档的首屏响应早于回包会漏正文，XHR 已有待确认监听；两个路径现已共用一个队列。
- **预算**：fetch / XHR 合计最多 128 项、等待五秒，沿用首屏 XHR 的数量和时限。fetch 每份预留 512 KiB 读取上限，总预算 4 MiB（最多八份）；立即限量读克隆，暂存最多 32K 字符，确认开启才上报。完全搁置未读 clone 会让 tee 随页面消费持续缓冲。XHR 只保留引用和监听，不提前复制正文。关闭、超时和停止统一释放；确认关闭后零采集 clone。
- **时序核对**：已打开页面的开始 / 接着录消息等待桥同步完成，区间起点筛掉早于开始的请求；新标签页与导航文档共用待确认队列；worker 的监听同步注册，首条事件等待持久状态恢复，现有页面保持钩子状态。自动化继续覆盖这三条路径。
- **实现检查**：`npm run typecheck` 通过。`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：6 文件、71 项通过，0 失败、0 跳过。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、34 文件 258 单测、构建通过，0 失败、0 跳过。单测含首屏 fetch 在确认开启、关闭、超时下的行为，以及混合数量上限、字节预算、释放、原响应完整性和 XHR 原有边界。

- **连续十次**：本机 Linux，Chrome for Testing 148.0.7778.96，无头、独立 profile。设置 `E2E_BROWSER_EXECUTABLE_PATH` 为已缓存的测试 Chromium，在仓库根目录执行 `node chrome/scripts/run-e2e.mjs e2e/record.e2e.test.ts` 十次。第 1–10 次均为 2 通过、0 失败、0 跳过；累计 20 通过。每次导航与子标签页的首屏 fetch / XHR 均有正文，带正文计数 13，确认未录及停止后的采集 clone 增量均为 0。
- **事件等待**：驱动在未录 clone 断言前等待关闭状态回包；首屏 fetch / XHR 立即响应，去掉服务端 200 ms 延迟；读取录制结果时等待正文和 webRequest 合并完成，SSE 也等待请求入库。worker 版本发现、停止和重启都等实际事件，第一条页面请求直接唤醒 worker。运行脚本固定扩展工作目录，从仓库根或扩展目录调用均可。
- **共用钩子回归**：同一浏览器执行 `node chrome/scripts/run-e2e.mjs e2e/popup-mock.e2e.test.ts e2e/panel-network.e2e.test.ts e2e/pick-and-hook.e2e.test.ts e2e/user-state-login.e2e.test.ts e2e/popup-user-state.e2e.test.ts` 一次：5 文件、17 项通过，0 失败、0 跳过；各文件依次为 5、3、3、3、3 项。
- **驱动类型检查**：在 `chrome/` 下执行 `node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution Bundler --allowImportingTsExtensions --types chrome,node e2e/record-body-browser-commands.ts e2e/record-browser-commands.ts`，通过。
- **产物与边界**：每次报告和日志在 `T2/record-01` 至 `record-10`（`.json` / `.log`），另有连续十次汇总、录制响应体样本、共用钩子报告与最终扩展检查日志。Windows、真实站点和高并发性能压测未跑。4 MiB 是采集读取的预留预算；XHR 不额外复制正文，浏览器自身响应缓冲及单个流 chunk 的分配由浏览器管理。

## 2026-11-29 popup 重写、DevTools 面板的新外壳

- 改动：popup 只剩状态和开关；Mock 的编辑、登录态档案、设备模拟的细项都在 DevTools 面板（左栏导航）。popup 的 Mock 总开关通过 `omem-mock:command` 读写当前标签页状态，沿用引擎的同站点继承。popup 只读「这一页」的缓存 `omem.here.cache`（session），不写。
- e2e：`popup.e2e.test.ts`（总开关关闭时收到真实响应，开启后恢复原规则的 Mock 响应，规则组和规则保存内容一致；登录态切换后的刷新提示、popup 和面板换过组件的几页没有原生控件）；原来三个 popup 的 e2e 改到 DevTools 面板上（`panel-mock`、`panel-user-state`、`panel-device-emulation`），用 `e2e/panel-page.ts` 在真实扩展里打开 `panel.html` 并补一个 `chrome.devtools` 替身，storage、后台消息、权限都是真的；`user-state-login` 的 tabs 场景改在面板上点「用现在的登录更新」「应用到这个标签页」。
- 边界：面板 e2e 不是真实停靠的 DevTools 窗口（被检查页面是替身里的 `https://example.com/`），popup 也是在普通标签页里打开、截图脚本和 e2e 把“当前标签页”指到测试页上。真实 DevTools 和真实 popup 弹窗待真机看。

## 2026-11-29 观察页面上的一块

- `src/background/watch-service.test.ts` 和 `watch-page.test.ts` 覆盖到期调度、并发、后台开页关闭、三次失效、权限分支、离线补发和对账。定位、文字指纹与存储迁移另有单元测试。
- `e2e/watch.e2e.test.ts` 用实际构建加载扩展、用本地假 omem 核对上报，执行后台开关页及 worker 停止和恢复。实际侧边栏接入与真实 omem 联调待验。
- 「观察」分支合并前跑过 `pnpm --filter omem-chrome run check`，53 个单测文件、360 项通过。用无头 Chromium 148 跑 `pnpm --filter omem-chrome run test:e2e`，15 个文件、32 项通过。
- 离线补发回归用虚拟时钟推进多轮，覆盖 19 项五分钟任务占满读页名额时的两种积压：失效状态、暂停任务的变化。`pnpm --filter omem-chrome run check` 的类型检查和构建通过，56 个单测文件、391 项通过。`pnpm --filter omem-chrome run test:e2e e2e/watch.e2e.test.ts` 用无头 Chromium 和假 omem 通过 1 项。

## 2026-11-29 侧边栏「诊断」页和管理页

- **storage**：新键 `omem.assistant.sites`（主机模式数组）、`omem.here.settings`（`{ background, excluded, skipSearch }`；2026-12-01 加 `allowAll`、`allowed`，没存过是 false 和空名单，不做旧数据兼容，单元测试 `here-settings.test.ts` 覆盖询问上的三个动作，e2e `here.e2e.test.ts` 走问、同意、不查）。没存过读出默认值、不回写；数字键对象（`{ "0": … }`）读成列表；写入时整份写、先过 normalizer。单元测试 `src/shared/host-patterns.test.ts`。`omem.diagnostic.console` 沿用，诊断页和管理页是同一个开关。
- **Chrome API**：`options_page` + `chrome.runtime.openOptionsPage()`；`chrome.action.setBadgeText` / `setBadgeBackgroundColor` 带 `tabId`（“侧边栏关着也查”开着时才标；录制中全局角标有字（REC）时不标、已标的清掉，录完标回来，`chrome.action.getBadgeText({})` 判断，不读录制服务的状态）；诊断页「授权这个站点」用 `chrome.permissions.request`（侧边栏里的点击算用户手势）；快捷键用 `chrome.commands.getAll()` 只读。
- **e2e**：`e2e/diagnostic-panel.e2e.test.ts`、`e2e/admin.e2e.test.ts`（真实 omem）；原来经侧边栏连接的 `omem-send`、`omem-demo` 改经管理页。没授权的站点在 e2e 里做不出来（e2e 给了 `<all_urls>`），由 `scripts/shots.mjs` 另起一个只给 omem 地址授权的浏览器截图核对。
- **失败请求**：浏览器自己拿根路径的 `/favicon.ico`（类型图片或其他）失败不记（`shared/diagnostic-data.ts` 的 `isBrowserIconRequest`）。每条记着发生时的页面地址 `page`（遮盖后），同标签页同源换页（含单页应用改地址）时更新；发给 omem 前去掉（omem 的接口严格校验，不收这个字段）。单元测试 `diagnostic-requests.test.ts`、`diagnostic-data.test.ts`、`diagnostic-clip.test.ts`，e2e 里同源换页后上一页的折成一组。
- **入口**：popup 头部的齿轮、DevTools 面板导航底部的「管理页」都打开管理页，popup 的报错胶囊要求侧边栏落到 `diagnostic`（`admin.e2e.test.ts` 核对）；popup 读的 `omem.here.cache` 键和形状没变（键是连接 id 加规范化地址，侧边栏关着时也用当前选中的连接）。
- **没验的**：真正的侧边栏面板（e2e 和截图里侧边栏都是普通标签页，截图要让网页在前台，e2e 发送前把测试页切到前台）、授权弹窗、工具栏图标上的数。

## 2026-11-29 页面浮层（选择、录制）和居中模拟器

- **storage**：新键 `omem.record.overlay`（local，`{ bar, frame }`，`src/shared/record-overlay.ts`）：没存过两样都开、不回写；也认一个布尔（两样一起）；数字键对象和类型不对的按没存过处理；写入时整份写、先过 normalizer。单元测试 `record-overlay.test.ts`；管理页「其他」两个开关，录制脚本经 `storage.onChanged` 立刻跟着变。
- **Chrome API 和消息**：后台 → 页面用 `chrome.tabs.sendMessage`：`omem-record:page-state-changed`（录制状态和步数，和通知侧边栏同一次合并）、`omem-record:capture`（截一步的图之前藏起控制条和红框，页面等两帧才回；放回的消息丢了页面 2 秒后自己放回）；页面 → 后台 `omem-record:page-state`（只答被录标签页的顶层页面）。录制服务只加了这几处，别的行没动。
- **隔离**：浮层的 Shadow DOM 从 closed 改成 open（Playwright 只穿透 open 的，e2e 要点里面的按钮）；按钮只认 `isTrusted` 的点击。网页的脚本读得到浮层里的字（它自己元素的选择器、样式、计时），没有别的页面的内容和令牌。
- **e2e**：`record-overlay.e2e.test.ts`：控制条出现、计时在走、步数跟着变；在扩展页里解开步骤截图，量控制条“停止”按钮和左边红框的位置是页面的浅色底（同一位置在页面上是深色和红色）；控制条上加标记（指元素、写说明、回车）记成一条带选择器的标记；点控制条的几下都不算一步；点停止能停、出提示；开关关掉不出现，打开立刻出现。`pick-and-hook` 多查浮层带上 token（工具条白底、勾选框蓝底）和底部提示；`admin` 多查 `omem.record.overlay`；`device-simulator` 的方向改点分段。
- **没验的**：真实 Chrome 窗口里的浮层（e2e 和截图是无头 Chromium）；网页自己用 `<dialog>` 一类进了 top layer 的弹层会盖住浮层（以前就这样）；“去侧边栏整理”打开侧边栏要用户手势，经消息转到后台后可能不算数。


## 助手通道共用页面钩子（2026-11-29）

- **新标签页执行**：`chrome.tabs.create` / `update` 完成后继续派发动作。`bridge.e2e.test.ts` 覆盖后台页填写、提取和前台页点击，核对实际 DOM 和任务返回数据；使用假服务和隔离的无头 Chromium。

保存换页的逐笔归属另测两笔同址 GraphQL 请求：订单送达后换页，Mock 中备注被撤销；服务端只收订单，回包分别为 200 与未发出。原生入口登记是网络归属的候选条件，同址仍有歧义时报告发送状态未核对。

保存后换文档另核对 keepalive POST：可取得的响应头按原请求编号归属，成功后继续读取列表；无法核对时及时交回“已发出、结果未知”，不继续下一步。正常收尾另核对单步 fetch / XHR 保存：4 秒透传后改完成、网站收件后才交成功。延迟透传回归另覆盖 fetch / XHR 获批后取消、开启 CDP 和到期，网站收到的写请求均为零。初始化页面另检查状态与 Mock 配置的两种返回顺序：任务先判定再发送，无任务正常初始化。页面写重定向另检查 fetch、普通异步 XHR 和 Mock 透传 XHR 的立即及延迟 4 秒 307 / 308：原任务等响应头并拿到重定向错误，只发获准入口一次，无任务正常跟随。新增 bridge 的 e2e 检查“判定 → Mock → 录制”顺序，以及没有任务时手动提交不判定。CDP 模式继续由 Fetch 域负责 Mock；助手任务在 CDP 开启时拒绝。验证命令、数量与未覆盖边界见 [bridge 验证记录](../bridge/validation.md)。

2026-11-30 的 HTTP 与任务交付补验覆盖非安全上下文、登记前错误及子文档错误回传、领取确认前重发和扩展去重；地址、正文及读取结果沿用录制遮盖规则，遮盖字段涉及的 JSON 规则转单次审批。审批超时按 pending 事件触发，观察入口等待注册完成，本地 Mock 集用例隔离连接。命令、实际数量与整套待验范围见 [bridge 验证记录](../bridge/validation.md)。

2026-11-30 的 DevTools 调用栈补注入另用 `bridge-observer.e2e.test.ts` 验证：没有隔离桥时，手动 fetch / 异步和同步 XHR POST 正常收件、零判定；后续同文档任务升级后先判定。真实面板加载构建的观察入口，只有 inspectedWindow API 为替身。

## 2026-11-29 Mock 的新界面

- **改动**：侧边栏「Mock」页、DevTools 的 Mock 编辑器（替掉 `MockManagerPanel`）、popup 的场景下拉、管理页「Mock 集」；三处经 `omem-mock:command` 读同一份标签页状态（`shared/use-mock-tab.ts`），管理页的清单走新消息 `omem-mock:library`。
- **删掉的 Chrome API 和消息**：后台的 `omem-mock:sync-rules`、`omem-mock:disable`，CDP 的 `Fetch.requestPaused` 里按旧规则改写的分支，`runHookScript` 里按旧规则找脚本的退路，工具栏图标按旧规则变色；面板不再经 `inspectedWindow.eval` 给页面钩子下发旧规则。`omem-mock:get-status`（这一条是不是 Mock）留着，Mock 集也在用。随后（合 main 以后）也删了页面钩子和桥里读旧键、按旧规则改写响应的分支（fetch 拿到真实响应后的旧改写、XHR 的 `takeOver`、桥的 `loadRules` 和对两个键的监听），`shared/mock-rules.ts`、`mock-response.ts` 整个删掉；桥交给钩子的配置只剩 `engine`，钩子等配置最多 300 毫秒的做法不变，`pick-and-hook`、`record`、`mock-sets`、`mock-trial` 的 e2e 照过。
- **storage**：`omem.mockRules`、`omem.mockGroups` 在 `runtime.onInstalled` 时删掉，不迁移（本人说过旧规则不用兼容）。新集的存储不变（IndexedDB `omem-mock`，加了一个只读的 `MockCache.all()` 给管理页列本地集）。
- **e2e**：`mock-ui.e2e.test.ts`（侧边栏连真实 omem：选集、切场景、维度、开关、临时覆盖、命中、存成场景、和助手说到存下来、409；管理页导入导出删除）、`panel-mock.e2e.test.ts`（从请求里加接口、新变体、补丁预览、校验报错、保存、冲突后重新套、回退）、`popup.e2e.test.ts`（场景下拉、总开关）。旧的四个 DevTools Mock 用例和后台 CDP 旧规则改写用例删了：编辑由新的用例覆盖，CDP 改写由 `mock-sets.e2e`（CDP 开）覆盖；`pick-and-hook`、`record` 里原来靠旧规则造的固定响应改成本地 Mock 集（`e2e/mock-local-set.ts`）。
- **没验的**：真实的侧边栏面板和停靠的 DevTools 窗口（e2e 和截图都是当成普通标签页打开的）；真实 Agent 交提议（e2e 直接调 `propose_mock_change` 工具接口）。

## 2026-11-30 观察的处理结果、别的浏览器建的任务，Mock 的新对话和按对话认提议

- **改动**：观察任务存 omem 给的处理结果（`lastResult`）和变化的事件 id（`lastChange.eventId`）；对账时把 omem 上有、本地没有的任务写进 `chrome.storage.session` 的 `omem.watch.elsewhere`；新消息 `omem-watch:adopt`（接手）、`omem-watch:sync`（重新对账）。扩展页面那条 `GET /api/events` 订阅（和 Mock 共用，不另开）收到 `browser-watch` 时发 `omem-watch:sync`。Mock 的 `assist` 带 `fresh`，后台把每个集的当前对话记在 `chrome.storage.local` 的 `omem.mock.conversations`，新命令 `conversation`；侧边栏的提议按 `conversationId` 认，旧的“按 runId 或集 id 也认”删了。
- **storage**：新字段和两个新键都只加不改：旧任务没有 `lastResult`、`eventId` 照样读；两个新键读空不回写，也认数字键对象（`watch-task.test.ts`、`mock-conversations.test.ts`）。
- **e2e**：新增 `watch-result.e2e.test.ts`（假 omem 带事件流：别处的任务和它的判断、「这一页」单子写条件、还在判断 → 事件到了换成结果、没命中和理由、规则停了、接手）；`mock-ui.e2e.test.ts` 的助手那段改成由假 ACP 在运行里交提议（`FAKE_MOCK_PROPOSE`，提议带对话 id），加了不是这段对话的提议不显示、同一张卡只出现一次、新对话（提示、撤销、omem 里多一段对话、再打开只认新的那段）；`panel-mock.e2e.test.ts` 加了流程状态起名字、维度取值选登录态档案、保存后侧边栏显示。
- **没验的**：真实 Chrome 的侧边栏面板；真实 omem 的规则真的跑完以后发 `browser-watch` 事件（e2e 用假服务发）；两台真实浏览器之间接手；「切过去」登录态后页面上的账号真的换了（e2e 只看按钮在）。

## 2026-12-01 图标统一成 omem 的标志，界面里的品牌标记改成画的

- **改动**：`public/icons/` 换成 omem 标志（深色圆角方块 + 白色圆环）的一套：`icon.svg`、满幅的 `icon-16/32/48/128.png`（工具栏 `action.default_icon` 和 manifest `icons` 的 16 / 32 / 48）、`icon-store-128.png`（manifest `icons.128`，图案 96×96 居中、四周 16 像素透明），由 `scripts/make-icons.mjs` 生成；16 像素单独把环宽调到 2 像素。旧的蓝 / 灰两套和 DevTools 面板的 `panel.svg` 删了，面板图标改用 `icons/icon.svg`。
- **删掉的 Chrome API 用法**：后台 `updateActionIconFromStorage` 和它的三处监听（启动、`onInstalled`、`onStartup`、`omem.filterPresets` 变化时 `chrome.action.setIcon` 换蓝 / 灰）。工具栏图标固定一个；角标（录制的 REC、「这一页」的个数）照旧。storage 没动：`omem.filterPresets` 照旧由面板读写，只是不再影响图标。
- **品牌标记**：侧边栏、popup、管理页、DevTools 导航、居中模拟器、组件一览换成 `shared/ui/UiBrand.vue`；「选择」工具条、录制控制条（新加在最前面）、页面顶部胶囊（新加在“omem 助手”前，状态点挪到说明那一句前面）用 `shared/brand.ts` 的 `brandSvg()`。单元测试 `brand.test.ts`（几何居中、外沿和 logo 一致、图标 SVG 和 logo 同一个图形）。
- **e2e**：没有新增：图标和品牌标记没有交互，e2e 不断言它们；整套照跑一遍确认没被牵连。截图 `scripts/shots.mjs` 浅色、深色各拍了带标记的几处，放大看过环在方块正中。
- **没验的**：真实 Chrome 的工具栏（浅色、深色主题）上 16 / 32 像素图标的样子；用 `make-icons.mjs` 的无头 Chromium 生成的预览在 Chrome 深色工具栏的颜色 #35363a 上方块还认得出，#202124 上方块几乎融进去，只剩白环。

## 2026-12-02 Mock 对话从 omem 读、带上这台浏览器，按 omem 的定位标出观察的一块

- **改动**：Mock 的命令 `conversation` 换成 `history`（读 omem 的对话接口，失败退回缓存）；`assist` 多带 `browser`，回 `browserIgnored`。新消息 `omem-watch:locate`（`background/watch-marks.ts`），在一个标签页上按给定的定位闪一下那一块，只用 `chrome.scripting.executeScript` 跑已有的 `inject/watch.js`，先查 `chrome.permissions.contains` 和标签页地址。
- **storage**：`omem.mock.conversations` 的条目多了可选的 `conversationIds`、`messages`（上次从 omem 读到的消息，缓存），键也可以是 `site:<origin>`。旧结构（只有对话 id）照常读、当没有缓存；数字键对象照认；读空不回写；最近 20 条才带消息，每段 30 条、每条 4000 字符（`mock-conversations.test.ts`）。
- **e2e**：新增 `mock-history.e2e.test.ts`（假 omem：发问请求带浏览器 id、助手回答从接口读回、omem 不认浏览器时的说明、接口坏了显示缓存并标离线、另起一个干净的资料目录连同一个假 omem 看到同样的对话、新对话后只剩新的一段）；`watch-result.e2e.test.ts` 加了「这一页」单子里本地和别处的观察项闪一下、「观察」页别处的那条在页面上标出来、找不到和形状不对的回答。
- **没验的**：真实 Chrome 的侧边栏面板；真实 omem 上用登记过、在线的浏览器发问后助手真的用这台浏览器（e2e 用假服务核对请求体）；两台真实电脑之间接着看同一段对话（e2e 用两个资料目录）。

## 2026-12-10 「选择」页的「走查」

- **Chrome API**：侧边栏（扩展页面）直接调 `chrome.scripting.executeScript` 注入 `inject/ui-probe.js` 和 `inject/walk-marks.js`，要这个站点的主机权限；没有时由本人在侧边栏点“授权这个站点”，`chrome.permissions.request` 是那次点击里的第一个 await。浏览器内置页面、扩展商店读不了，说明原因。
- **页面上的框什么时候撤**：`walk-marks.js` 画的时候 `chrome.runtime.connect` 一个 `omem-walk-marks` 端口，侧边栏的走查页在 `runtime.onConnect` 里接住；侧边栏关了端口断开，框就撤。页面上按 Esc、切回「选择」也撤。
- **storage**：没有新键。每个标签页上一次的结果只在侧边栏内存里（`use-walk.ts`），侧边栏关了就没了；页面变没变按地址和 `tabs.onUpdated` 的 `loading` 次数判断。
- **e2e**：`walk.e2e.test.ts` 在测试页上真的采快照，假 omem 从采集结果里挑标题出一条问题，验证先问再交快照、页面上的框和元素位置对得上、忽略的请求、刷新后提示页面变了。
- **没验的**：真实 Chrome 的侧边栏面板、真实 omem 和规范；关着的 Shadow root 和跨域 iframe 里的元素（找不到，清单里说明）；iframe 里的元素框的是 iframe 本身。

## 2026-12-11 storage.local 只对扩展自己的页面开放

- **为什么**：om_ 令牌存在 `chrome.storage.local` 的 `omem.connections`。local 默认对内容脚本开放，网页一旦借浏览器漏洞拿下渲染进程，就能顺着内容脚本读到令牌。
- **Chrome API**：后台 service worker 每次启动在顶层调 `chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })`（`background/storage-access.ts`）。local 的 `setAccessLevel` 从 Chrome 140 起才有，manifest 最低版本仍是 125：没有这个方法或调用失败时只在后台控制台记一条警告，扩展照常运行、维持默认。这个设置是否跨浏览器重启保留，文档没写，所以每次启动都设；浏览器刚启动、后台还没醒时已注册的内容脚本可能先跑，它们已经不读 storage。
- **改成问后台的三处内容脚本**：`inject/diagnostic-bridge.ts`（诊断 console 开关：启动时发 `omem-diag:console` 问，管理页改了后台听 `storage.onChanged` 再向各标签页主文档发 `omem-diag:console-changed`）；`inject/recorder.ts`（控制条和红框开关：放进 `RecordPageState.overlay`，开始录、页面重新加载时随状态给，改了后台重推）；`inject/page-bridge.ts`（以前听 CDP 开关的变化重新问录制状态，现在由录制服务在开关变化时给被录的标签页发 `HOOK_RECORDING_SYNC`；只有被录的标签页会拿到要交正文，所以只发给它们）。构建后 `dist/inject/*.js` 里已没有 `chrome.storage` 的调用。
- **storage**：没有新键、没改结构，不涉及迁移。
- **单元测试**：`storage-access.test.ts`（支持时设成 TRUSTED_CONTEXTS、没有方法和调用失败都不抛）；`diagnostic-service.test.ts`（网页里的桥能问到开关，改了推给每个标签页的主文档，别的键和别的区域不推）；`recording-service.test.ts`（页面状态带浮层开关，改了重推，CDP 开关变了给被录页面发同步，别的键不发）。
- **e2e**：没有新增，现有的 `record-overlay`、`diagnostic-*`、`record` e2e 都是在扩展页面里改 storage、看页面上的反应，正好走新的路径，应当照过。这次的环境里下载不了 Chromium，e2e 没有跑。
- **没验的**：真实 Chrome 140 以上内容脚本读 local 确实被拒（`Access to storage is not allowed from this context`）、`storage.onChanged` 不再送到内容脚本；Chrome 125–139 上照常运行。
