# 任务

- [x] 确认官方 DevTools/Network/Debugger/DNR 文档。
- [x] 更新能力调研文档。
- [x] 编写 proposal。
- [x] 编写 design。
- [x] 初始化 TypeScript + Vite 扩展工程。
- [x] 创建 Manifest V3 配置。
- [x] 创建 DevTools 页面并注册「omem」面板。
- [x] 实现 panel UI。
- [x] 实现 HAR 初始化和请求完成监听。
- [x] 实现请求列表、基础筛选和清空。
- [x] 实现请求详情和响应体按需读取。
- [x] 创建本地测试页面。
- [x] 运行类型检查和构建。
- [x] 记录验证结果。
- [x] 「选择」发送前遮盖来源地址、每条引用记录的页面地址和问答附带的当前标签页地址，保留选择内容。
- [x] 「观察」登记基线和上报新旧文字前复用页面遮盖规则，本地原文指纹、离线待发文字保持不变。

## 后续任务

- [x] 加载 `dist` 到 Chrome，人工或授权后验证 DevTools 面板真实可见。
- [x] 验证 `Request.getContent()` 在真实 DevTools 面板内的返回结构。
- [x] 修复 callback / Promise DevTools API 兼容问题。
- [x] 修复 Payload 展示仅覆盖 postData 的问题。
- [x] 实现 Network 对齐首批功能：录制开关、类型筛选、状态筛选、详情页签、可见响应读取和 HAR 导出。
- [x] 为首批 Network 对齐能力补充单元测试并完成构建验证。
- [x] 启动 `advanced-filter-dsl` 变更，完成首版字段条件、负向条件和 `has:` 条件。
- [x] 追加响应体大小限制和二进制识别。
- [x] 为高级筛选增加 UI 帮助。
- [x] 升级筛选方案保存，支持保存 DSL 文本、类型筛选和状态筛选，并兼容旧数据。
- [x] 为高级筛选增加校验提示和复杂条件分组。
- [x] 在筛选帮助面板中增加可视化条件构建器。
- [x] 增加筛选方案删除、上移、下移能力。
- [x] 优化筛选方案下拉展示：仅显示名称，悬浮展示完整条件。
- [x] 将筛选方案排序/删除收拢到「管理筛选」，将 HAR/清空等低频操作收拢到「更多」。
- [x] 请求项右键菜单：复制 URL、复制为 cURL、复制请求/响应头、复制响应、复制 HAR 条目。
- [x] 为高级筛选增加嵌套分组、比较表达式和更完整的错误恢复。
- [x] 高级 Mock 能力设计与首版实现：Mock 规则存储、当前域名/全部管理、从请求生成响应头/响应体规则、JS 脚本字段。
- [x] 高级 Mock 真实拦截实现：接入 `chrome.debugger` / CDP `Fetch`，按规则改写响应头和 JSON 响应体。
- [x] 请求调用堆栈展示，对齐 Chrome Network Initiator/Stack 信息。
- [x] 修复请求右键菜单在 DevTools 高度不足时超出屏幕的问题。
- [x] Mock JS 脚本运行器：基于 sandbox/offscreen document 安全执行用户脚本，支持读取并修改原始响应头和响应体。
- [x] 对齐 Chrome Network 控制项：保留日志、禁用缓存、网络限速/离线模拟。
- [x] omem 面板重新显示时重新同步 Network 控制状态，降低与原生 Network 面板互相覆盖后的状态偏差。
- [x] 增加 debugger 可用性检测：使用 CDP/debugger 功能失败时提示不可用原因和重新开启方式。
- [x] 优化 Mock 管理：按 Mock 方式切换 JSON/JS 编辑器，并支持规则折叠。
- [x] 限制 Mock 管理面板宽度，长 URL/规则摘要省略显示并支持悬浮查看完整内容。
- [x] Mock 管理面板宽度改为随 DevTools 宽度自适应，不保留固定窄宽导致的空白。
- [x] Initiator/Call Stack 源文件位置支持点击并通过 DevTools `openResource` 打开 Sources。
- [x] 被 Mock 的请求在请求列表中增加 Mock 标记和特定行样式。
- [x] 右键添加 Mock 改为草稿确认流，确认后才保存并启用规则。
- [x] 增加 Mock 组，组条件按页面 URL 包含文本匹配。
- [x] 删除独立筛选帮助按钮，将筛选帮助和可视化构建器迁移到「管理筛选」面板。
- [x] 删除「Mock 当前域名」入口，保留「全部 Mock」统一管理入口。
- [x] 修复 Mock 草稿标题行和匹配条件输入框布局。
- [x] 验证并增强 FormData Payload 解析，文件/二进制字段展示为 `<二进制>`。
- [x] 右键创建 Mock 草稿或确认保存后，自动滚动「全部 Mock」面板到顶部展示最新草稿/规则。
- [x] 筛选方案、Mock 规则、Mock 组和 Network 控制状态在读取后回写规范化结果，确保持久化数据结构落到 `chrome.storage.local`。
- [x] 修复 `chrome.storage.local` 中数字键对象被误判为空数组的问题，避免重开 DevTools 后清空筛选方案和 Mock 数据。
- [x] 抽离扩展 storage 适配层和面板持久化状态模块，减少 `App.vue` 对 Chrome storage 的直接依赖。
- [x] 「全部 Mock」按钮支持与「管理筛选」一致的点击切换开关。
- [x] 新增 `AGENTS.md`，记录项目开发、验证、持久化和 App 模块化规则。
- [x] 拆分 `App.vue`：抽离工具栏、筛选管理、Mock 管理、请求列表、请求详情、右键菜单等组件，并抽离筛选方案 composable、格式化工具和静态选项。
- [x] 修复「读取响应并搜索」在 `response:` 等筛选下列表为空导致无目标读取的问题。
- [x] 改造筛选管理：移除筛选方案下拉，保存筛选移动到输入框旁，全部筛选面板列出所有规则并支持启用、编辑、排序、删除。
- [x] 支持多个已启用筛选规则按 AND 生效，并在工具栏展示启用规则合并结果。
- [x] 高级筛选可视化构建器增加对比方式，支持包含、等于、数值比较和字段正则匹配/不匹配。
- [x] 调整高级筛选默认语义：裸文本和裸正则默认匹配 URL，显式 `keyword:` / `keyword~/.../` 才执行全局关键字搜索。
- [x] 筛选输入框增加连接式语法帮助和条件构建按钮，将高级筛选语法与可视化构建器迁移到独立弹窗。
- [x] 「全部筛选」和「全部 Mock」改为数字浮标展示当前启用规则数，不再使用蓝色高亮表示生效。
- [x] 微调筛选弹窗交互：高级语法弹窗提示优先使用可视化构建，条件构建器「否定」移动到「对比方式」标题右侧。
- [x] 再次重构 `App.vue`：新增面板 context hook，集中管理响应式状态、初始化和操作函数，子组件通过 inject context 获取状态和动作。
- [x] 修复筛选输入框连接按钮 hover 边框、条件构建器标题高度，并让请求列表 Mock 列仅在存在启用 Mock 规则时展示。
- [x] 完善 Mock 替换响应头 UI：支持在草稿和已保存规则中新增、编辑、删除响应头。
- [x] 后台和面板可通过 `background/mock-sync-service.ts` 按站点读取集、管理版本和提议、查询归属及订阅事件。离线读取当前连接的缓存，本地集可独立编辑和发布。
- [x] Mock 组支持主动新增 Mock 规则，不再只能通过请求右键创建草稿。
- [x] 新增浏览器右上角扩展 popup 页面，首版复用 Mock 管理功能，并与 DevTools 面板通过 storage 变更监听保持一致。
- [x] 优化 Mock 管理面板为左侧组导航、右侧当前组详情和规则列表，窄宽度下收起为组头像并支持展开完整组菜单。
- [x] 微调 Mock 组导航：排序/删除改为图标按钮，窄宽度下组头像缩小并通过左右箭头在左侧栏内展开/折叠。
- [x] 修复 popup 面板高度变化后底部提示条与内容之间出现空白间距的问题。
- [x] 修复 Mock 组导航在宽度不足时删除图标按钮被挤压或换行显示异常的问题。
- [x] 新增 Chrome 插件图标：灰色表示无规则生效，蓝色表示存在启用筛选或 Mock 规则，并支持运行时动态切换。
- [x] 补充 Vitest Browser Mode + Playwright provider e2e harness，覆盖 popup Mock 组和规则创建、确认保存与重载持久化。
- [x] 扩展 popup Mock e2e 覆盖替换响应头、替换 JSON 响应体和 JS 修改响应三种 Mock 方式的持久化。
- [x] 扩展 popup Mock e2e 覆盖取消草稿不应写入 Mock 规则。
- [x] 扩展 e2e 覆盖 CDP Mock 对测试页请求的真实响应改写。
- [x] Mock JS 脚本接口改为 `{ request, response }` 入参和 `{ status, headers, body }` 返回对象，并在规则面板提供说明弹窗。
- [x] `pnpm test:e2e` 临时 patch `dist/manifest.json` 后自动还原 manifest。
- [x] Payload 和 Response 支持 JSON 树与原文切换。Response 默认按 JSON 展开，切请求后重新判断，解析失败保留原文。
- [x] 修复 Network 工具栏“更多”面板顺序，确保其始终展示在全部筛选等业务展开面板上方。
- [x] 修复保存筛选确认路径，确认保存成功后弹窗关闭，并补充 e2e 覆盖。

## 2026-10-13 功能检查、UI 整理与居中模拟器

- [x] 检查原设备模式的失败记录、现有生命周期和自动化基线。
- [x] 查验 Mobile FIRST 公开安装包的 iframe/属性模拟路线，修正“无法居中”的笼统结论。
- [x] 增加独立居中模拟器：真实网页、自定义尺寸、方向、缩放、UA、DPR 属性和单指 touch 开关。
- [x] 限定嵌入策略修改作用域，处理 OOPIF 首次文档初始化和子 session 请求。
- [x] 修复设备切换不生效、在途重放复活、并发 attach、关闭 tab 遗留状态、无效轮询。
- [x] 修复用户状态和设备配置的初始化读取竞态，并增加可控时序测试。
- [x] 重构功能导航和设备实验参数组件；整理 popup、表单、空状态与窄窗口布局。
- [x] 增加真实浏览器画布交互、参数切换、拖动滚动、CSP 保留和 UI 无异常回归。
- [x] 明确原页面原生模拟与画布属性/事件模拟的差异，见 mobile-simulator-review.md。

## 2026-11-20 录制

- [x] 侧栏「录制」页：目标、选标签页、开始 / 停止 / 接着录、加标记（可在页面上指出元素）、删步骤、整理成技能 / 只保存，可选关注或事项。
- [x] 第 900 步提示，超过 1000 步预览分段。按请求和截图的大小提前切分，逐段存回执。原件留在本地，可续录、重试或明确清除。
- [x] 后台录制服务：注入记录脚本、输入合并、换页、新标签页跟随、截图节流、REC 角标；`chrome.webRequest` 观察请求（manifest 加 `webRequest`）。
- [x] DevTools 页面补请求体和响应体，与 webRequest 的记录合并。
- [x] 遮盖和敏感输入框规则（同 omem 的 `src/remote/redact.ts`），IndexedDB `omem-record`。
- [x] 单元测试 `src/shared/recording.test.ts`，e2e `e2e/record.e2e.test.ts`。
- [ ] 有界面的真实 Chrome 上验：授权弹窗、指出元素、DevTools 开着时的响应体、上传后助手整理。

## 网页诊断和侧边栏对话

- [x] 授权页面保留异常，按标签页保留最近 100 条 fetch、XHR 和其他失败请求。网络头和正文经扩展、服务端两次遮盖。
- [x] 列表支持按地址查找、去掉与撤销、只分析一条、只发摘要，角标只统计报错和失败请求。
- [x] 提问及录制、演示交给助手整理后，在侧边栏读完整回答、重开最近的对话、沿原会话追问。
- [x] 测试覆盖 HTTP 200、超长 JSON、头和正文遮盖、上版数据、同址并发、账号隔离与追问。

## 2026-11-29 管理页

- [x] `options_page`：omem 连接（从侧边栏搬来）、允许助手使用的站点（`omem.assistant.sites`）、这一页和诊断（`omem.here.settings`、console 采集）、其他（CDP、快捷键、版本）。
- [x] 后台「这一页」读设置：侧边栏关着也查并在图标上标数、排除的站点、搜索结果页不查（单元测试 `context-service.test.ts`、`page-context.test.ts`）。
- [x] 「这一页」按站点同意（上架要求）：`allowAll` / `allowed`，没同意的站点在侧边栏原位问，管理页可改；连接表单上写明会发给 omem 什么（`options/ConnectionDisclosure.vue`、`shared/data-disclosure.ts`）。
- [x] 单元测试 `host-patterns.test.ts`（主机模式、两份设置的数字键对象和空 key 不覆盖），e2e `admin.e2e.test.ts`。
- [ ] 有界面的真实 Chrome 上验：真正的侧边栏面板、「授权这个站点」的弹窗、`openOptionsPage`、工具栏图标上的数。

## 2026-11-29 录制响应体

- [x] 共用页面钩子采 fetch / XHR，录制开关同步，限量读取与停止取消。
- [x] 三来源合并、Mock 取页面可见正文，普通请求优先取 DevTools 正文，页面事件双重校验，IndexedDB 计数和最近请求恢复。
- [x] 单元测试覆盖采集类型、截断、流、伪造事件、合并与生命周期。
- [x] 无 DevTools 的录制 e2e 覆盖 JSON fetch / XHR、SSE、大响应、诊断与录制共用一次 clone、停止、接着录、导航首批请求、子标签页和 worker 重醒。

## Mock 集

- [x] 页面的 fetch / 异步 XHR 与 CDP Fetch 共用接口匹配、变体选择和响应计算。
- [x] 按标签页切换场景、推进流程、覆盖变体、采样、查看命中和复现组合。
- [x] 同步 omem 的集、版本和提议，离线读缓存，本地集可存入空间。
- [x] 验证实际页面响应、录制正文和原有 popup 操作。新界面对接见 [Mock 集设计](../mock-sets/design.md)。
## 2026-11-29 观察页面上的一块

- 已接通本地任务存储、定时检查、omem 对账和变化上报，侧边栏协议见 [扩展设计](../watch/design.md)。
- 「选择」入口、侧边栏「观察」页和常驻页面标记待接。
## 2026-11-29 页面浮层（第三批）

- [x] 浮层小库 `src/inject/overlay-kit.ts`（宿主和 Shadow DOM、token、截图时隐藏、认出浮层、跟随元素、`highlightElement` / `markRegion`），摆放纯函数单元测试 `overlay-place.test.ts`、token 换法 `overlay-tokens.test.ts`。
- [x] 「选择」的浮层照稿子重画，功能和键盘不变。
- [x] 录制时的控制条和细红框（不进截图、不算一步、就地加标记、停止），管理页开关 `omem.record.overlay`，e2e `record-overlay.e2e.test.ts`。
- [x] 居中模拟器换组件；侧边栏的删除、清空、放弃改 `confirmDialog`；`UiInput` 的 class 和 style 落外层。
- [ ] 有界面的真实 Chrome 上看浮层；助手在操作、观察两种浮层的界面等各自那一期。

## 2026-12-01 图标和品牌标记

- [x] 图标换成 omem 的标志（深色圆角方块 + 白色圆环），`scripts/make-icons.mjs` 生成满幅 16 / 32 / 48 / 128 和商店版式的 128；去掉“有启用的筛选方案就换蓝色图标”（旧的第 81 条作废），DevTools 面板图标同一个。
- [x] 界面和页面浮层里的品牌标记改成画的（`UiBrand`、`brandSvg()`），不再写文字 “o”；单元测试 `brand.test.ts`。
- [ ] 有界面的真实 Chrome 上看工具栏图标（浅色、深色主题）。

## 2026-12-02 接上 omem 的三处接口

- [x] Mock「和助手说」带上这台浏览器（`assist.browser`），omem 不认时对话里一行说明。
- [x] Mock 对话从 omem 读（`history`），本地 `omem.mock.conversations` 只当缓存；离线标一句；换资料目录也看得到（e2e `mock-history`）。
- [x] 「观察」页别的浏览器建的任务、「这一页」的观察项，按 omem 给的定位在页面上标出来（`omem-watch:locate`）。
- [ ] 真实 Chrome 的侧边栏面板里过一遍。

## 2026-12-10 「选择」页的「走查」

- [x] 「选择」页顶上的分段“选择 / 走查”；走查这一页：侧边栏直接注入 `inject/ui-probe.js` 采快照，交给 omem 的 `POST /api/uidesign/walk`，按规则分组显示问题（`shared/walk.ts`，单元测试 `walk.test.ts`）。
- [x] 点一条在页面上框出元素并滚到可见、悬停临时框（`inject/walk-marks.ts`，overlay-kit 的 `highlightElement`；选择器跨 Shadow DOM 和同源 iframe 找回 `walk-locate.ts`）；忽略（可记成例外）、提给原型、复制；页面变了提示重新走查。e2e `walk.e2e.test.ts`，截图 `side-walk-*`、`overlay-walk`。
- [ ] 真实 Chrome 和真实 omem 上走一遍（站点绑到有规范的空间）。
