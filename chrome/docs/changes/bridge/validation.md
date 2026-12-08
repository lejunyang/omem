# 验证记录

## 2026-12-09 跨标签页任务的文件选择框清理（T17）

任务在实际页面步骤调用前登记监视过的标签页，finally 逐个清理。切页、开新页、失败或取消后，原页面立即恢复 click / showPicker；重复进入同页只登记一次。已关闭或离开名单的页按原注入边界跳过，一页清理失败仍继续处理其余页。

| 检查 | 命令与结果 |
| --- | --- |
| 扩展包检查 | `pnpm --filter omem-chrome run check`：类型、113 文件 / 882 项单元测试、Vite 与注入脚本构建通过，0 失败、0 跳过，退出码 0。 |
| service / replay 定向回归 | `pnpm --filter omem-chrome exec vitest run src/background/actuator-replay.test.ts src/background/actuator-page.test.ts src/background/actuator-scene.test.ts --maxWorkers=2`：3 文件、36 项通过，0 失败、0 跳过，退出码 0。新增用例覆盖切页去重、注入失败、取消、单页清理失败、关闭与名单边界及未监视的只读任务。 |
| 真实 Chromium 页面回归 | `pnpm --filter omem-chrome run test:e2e -- actuator-upload.e2e.test.ts`：1 文件、9 项通过，0 失败、0 跳过，退出码 0。act / replay 各覆盖 step.tab 切页、open_tab、失败、停下；逐页核对原型恢复，再以可信点击打开原生选择框。原有上传接收用例也通过。 |
| 修复前复现 | `pnpm --filter omem-chrome exec vitest run src/background/actuator-replay.test.ts --maxWorkers=2`：25 通过、6 失败，退出码 1；多页任务只收到最后一页的 clear。`pnpm --filter omem-chrome run test:e2e -- actuator-upload.e2e.test.ts -t '多标签页任务收尾'`：act / replay 均失败，1 项因名称过滤跳过，退出码 1；原页 click / showPicker 仍是包装函数。 |

浏览器用例使用隔离 profile 和假 HTTP 派单服务，运行真实扩展的领取、执行与收尾链路，文件选择框由实际 Chromium 打开。原有文件接收用例使用假 UploadFileSource。真实 omem 工具入口、真实网站与日常浏览器未覆盖；根全量检查按本项分工未跑。日志按 T17 归档。

## 2026-12-09 沙箱框架选择框与上传（T16）

`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test src/background/actuator-chooser.test.ts src/background/actuator-page.test.ts src/background/actuator-inherited-frame.test.ts src/inject/file-chooser.test.ts`：4 文件、26 项通过，0 失败、0 跳过。chooser 新增用例覆盖 MAIN null、畸形回包、适配器缺失和单帧扫描拒绝；修改前七项中六项失败。

`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e actuator-upload.e2e.test.ts`：1 项通过，0 失败、0 跳过，退出码 0。真实 sandbox 未开 allow-scripts，先核对 MAIN 回包确为 null，再核对隔离填写、input.files 的文件名 / 大小，以及主页面选择框无定位 upload 的 FileReader 结果。文件来源与请求闸为测试替身。恢复旧 chooserCommand 时用例停在 sandbox-fill，恢复修复后通过。

收尾检查：`pnpm --config.verify-deps-before-run=false --filter omem-chrome run check`：类型、116 文件 / 896 项单元测试、构建通过，0 失败、0 跳过，退出码 0。`npm run typecheck` 通过，退出码 0。根定向回归使用下列命令：9 文件、204 项通过，0 失败、0 跳过，退出码 0；前序旧上传夹具导致的超时已由 T18 修正。根全量测试按交办要求不跑。

```bash
npx vitest run test/browser-act-steps.test.ts test/browser-bridge-tools.test.ts test/browser-replay-steps.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2
```

## 2026-12-09 空白与 srcdoc 框架坐标（T15）

命令：`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test src/background/actuator-inherited-frame.test.ts src/background/actuator-page.test.ts src/inject/actuator-actions.test.ts`：3 文件、17 项通过，0 失败、0 跳过。T15 六项覆盖空 / 非法地址、about:blank / srcdoc、同父唯一匹配、歧义和名单外父框架后代。修改前新增六项中五项失败。扩展 typecheck 通过。

`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e actuator-reach.e2e.test.ts`：1 项通过，0 失败、0 跳过，退出码 0。真实任务分别按主视口坐标点击 srcdoc 与无 src 框架按钮，页面 output 改变；随后读取和截图成功。单测还覆盖嵌套父链和无法唯一匹配的错误提示。

## 2026-12-09 工具入口适配上传票据（T18）

`browser-bridge-tools.test.ts` 使用临时 sample.csv 文件，经真实 browser_act 工具入口生成绑定浏览器的一次性票据。断言保留 ref 和指定名字，新增 type / size / 下载地址，同时核对其余动作原样到达假扩展。

`npx vitest run test/browser-bridge-tools.test.ts --maxWorkers=2`：9 项通过，0 失败、0 跳过，退出码 0。修改前该文件单独复验为 8 项通过、1 项 20 秒超时：不存在的旧 ref 在文件解析阶段返回，测试继续等未派发的任务。本项只修夹具与断言。

## 2026-12-09 重定向框架坐标路由（T14）

命令：`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test src/inject/actuator-actions.test.ts src/background/actuator-page.test.ts`。2 文件、11 项通过，0 失败、0 跳过。新增单测覆盖同源实际地址、跨域 SecurityError 回退 src，以及零匹配、唯一匹配、多匹配；修改前同源实际地址断言失败。

真实扩展 `actuator-reach.e2e.test.ts` 将同源 iframe 的 src 保留初始地址，内部 history 路由变化后按主视口坐标点击按钮；`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e actuator-reach.e2e.test.ts`：1 项通过，0 失败、0 跳过，退出码 0。恢复旧 pointTarget 时，真实任务停在 frame-point，恢复修复后通过。两次 302 route 夹具尝试因后续请求落到真实域名而失败，改用内部 history 导航复现相同地址差异。

## 2026-12-09 子框架注入失败隔离（T13）

`actuator-page.test.ts` 对子框架 executeScript 拒绝、errorOccurred 和主框架失败覆盖：6 项通过，0 失败、0 跳过。临时恢复待修基线时，新增的 3 项均失败；恢复修复后通过。扩展类型检查通过。

命令：`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test src/background/actuator-page.test.ts`；`pnpm --config.verify-deps-before-run=false --filter omem-chrome run typecheck`。单测使用 Chrome API 替身；`actuator-reach.e2e.test.ts` 增加被 X-Frame-Options: DENY 拒绝的名单内子框架，从任务入口验证主页面步骤、读取和截图：`pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e actuator-reach.e2e.test.ts`，1 项通过，0 失败、0 跳过，退出码 0。首个后台 attempt 随启动 shell 结束，未返回退出码，不计结果；复验取得完整退出回执。

## 2026-12-09 omem 步骤 Schema 同步（T6）

`skills/omem/references/browser-steps.schema.json` 由 `z.toJSONSchema(browserStepsSchema, { reused: "ref" })` 生成，补齐六种新动作和 point、to、mode、files。保留现有一致性检查，动作与字段规则继续使用 `src/remote/browser-steps.ts`。

```bash
npx vitest run test/browser-act-steps.test.ts test/browser-bridge-tools.test.ts test/browser-replay-steps.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2
```

结果：9 个文件、204 项通过，0 失败、0 跳过。工具入口测试使用假扩展领取任务，验证合法参数完整送达及非法参数在派发前被拒绝；没有启动真实 Agent。

`npm run typecheck` 通过，退出码 0。日志与测试结果按 T6 归档。

本项更新生成文件与配套文档，扩展 check 和浏览器 e2e 本轮未重跑；页面执行器的浏览器验收沿用前序记录。本项结果用于步骤协议校验。

## 2026-12-09 新执行器验收与定向回归

新执行器覆盖等待定位、Shadow DOM、名单内 iframe、完整指针事件、坐标、拖拽和页面接收文件。以下为验收清单；2026-12-09 的检查与定向回归结果登记在后面的回执表。历史章节的数字对应各自版本。

执行器源码来自 `b1c40657a`。T11 补齐权限与回执文档，并为 HTTP 回归用例的主页面触发按钮设置独立 id，适配跨框架候选汇总。根类型与宿主 Vitest 复用本轮 T10 回执；HTTP 复验后重跑扩展 check，通过数字与首轮一致。

### 新增验收用例

| 用例 | 操作与预期 |
| --- | --- |
| 等待出现 | 按钮 1 秒后出现，click 在单步时限内等到并只点击一次；fill、select_option、press_key 和新增定位动作复用等待入口。 |
| 等待可用 | 按钮先 disabled，0.5 秒后可用；可用后执行一次。持续缺失与持续 disabled 分别报告等待秒数和不可操作原因。 |
| 等待中控制 | 重找期间暂停、继续、停下、取消或改变有效站点范围；每次经 invoke 重新检查，停止后零后续动作。 |
| 即时歧义 | 同 root 或不同框架有两个匹配元素，立即交回 ambiguous 和有界候选，不等定位超时。 |
| Shadow 定位 | open、closed 及嵌套 shadow root 的按钮都能点击；候选 `>>>` 路径可再次定位。Chrome 访问 closed root 的能力不可用时按 open-only 边界处理。 |
| Shadow 读取与遮盖 | root 内正文和 extract 可读，登录框能检测；凭据对象、数组和敏感文本在读取及实际截图中遮盖，普通字段保留，截完恢复节点。 |
| 遍历预算 | 多个 shadow root 共用 10,000 元素上限，候选仍最多 20 项。 |
| iframe 输入 | 名单内同源、跨域 iframe 的输入框均填入指定值；动作回复核对目标 documentId，旧文档回包不执行后续步骤。 |
| iframe 读取 | 子框架正文按 `[iframe 〈origin〉]` 标记接在主正文后，遮盖后按整体分页，连续读取得到完整结果。 |
| iframe 名单 | 名单外框架不注入；定位受阻报告“元素在名单外的框架里”和主机。子框架候选 frame 地址遮盖，主框架省略 frame。 |
| 点击事件与默认行为 | 只听 mousedown / pointerdown 的下拉框能打开；链接导航、勾选框切换和表单提交各执行一次，事件坐标和按钮字段正确。 |
| 悬停菜单 | hover 后菜单出现且不立即离开，再点击菜单项。 |
| 双击与右键 | 两次完整点击的 detail 为 1、2，随后 dblclick；右键 button=2 并派 contextmenu。 |
| 滚动 | 页面、主滚动容器及 locator 目标分别测试 up / down、top / bottom、`x,y`；不可滚动目标滚进视野，结果包含实际位置。 |
| 坐标命中 | 截图结果有 viewport 尺寸和 devicePixelRatio；按视口 CSS 坐标命中普通元素和 shadow 内元素，返回命中候选，视口外坐标报错。 |
| iframe 坐标 | 主视口点落在名单内 iframe，换算后命中框架内元素；名单外 iframe 不执行动作，结果说明主机。 |
| pointer 拖拽 | 同框架起终点间分 10–20 段移动，页面收到 down / move / up，终点结果符合页面逻辑。 |
| html5 拖拽 | 同一 DataTransfer 贯穿 dragstart、沿途事件、drop、dragend；页面实际收到 drop 数据。 |
| 拖拽模式与边界 | auto 对 draggable 自身和祖先选 html5，其余选 pointer；终点 locator / point / offset 按协议校验，跨框架终点明确拒绝。 |
| 文件输入框 | 假 UploadFileSource 提供虚构文件，upload 赋给 input.files 并派 input / change；页面用 FileReader 显示文件名、大小和前几个字节，读取结果与源字节一致。 |
| 文件拖放区 | upload 派 dragenter / dragover / drop；页面从 dataTransfer.files 实际读出文件名、大小和字节。 |
| 文件选择框续传 | 按钮调用 file input 的 click / showPicker，触发步骤返回 fileChooser 和后续 upload 提示；不带 locator 的 upload 使用当前任务最近的选择框。另验未挂进 DOM 的 input 经 MAIN world 接到文件。 |
| 文件来源缺失 | 不提供 UploadFileSource，upload 返回“上传还没接通”，文件不交给页面。 |
| 步骤协议 | 校验所有新动作的必填字段、locator / point 二选一、drag 的 to / mode，以及 1–10 项 files、1–500 字 ref 和可选 name；旧技能步骤继续有效。 |
| 既有保护 | act 与 replay 都走同一执行器；写请求先判定再 Mock / 发送，登录接管、取消和 worker 中断保持既有规则。CDP 开启继续拒绝任务。 |

纯函数单测需覆盖 root 遍历、`>>>` 解析、坐标换算、拖拽路径与 mode 判断。浏览器用例加载真实扩展构建，沿用虚构站点的 route 和隔离 Chromium profile。文件来源使用替身，文件在页面中的接收与 FileReader 读取使用真实浏览器行为。

### 检查与回执（2026-12-09）

| 检查 | 命令与结果登记 |
| --- | --- |
| 扩展类型、单元测试、构建 | `pnpm --config.verify-deps-before-run=false --filter omem-chrome run check`；类型与构建通过，109 个测试文件、859 项通过，0 失败、0 跳过，退出码 0。 |
| 根类型检查 | `npm run typecheck`；通过，退出码 0。 |
| 宿主相关 Vitest | 下列定向命令；9 个文件、204 项通过，0 失败、0 跳过，退出码 0。 |
| 新增执行器 e2e 与既有通道回归 | 四文件 17 项通过回执沿用首轮，HTTP 单文件复验 4 项通过，0 失败、0 跳过，退出码 0。首轮五文件命令为 20 项通过、1 项失败，0 跳过，退出码 1；HTTP 主、子文档同名按钮导致 ambiguous，修正后复验。 |

```bash
npx vitest run test/browser-act-steps.test.ts test/browser-bridge-tools.test.ts \
  test/browser-replay-steps.test.ts test/esm.test.ts test/tool-help.test.ts \
  test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts \
  test/config-merge.test.ts --maxWorkers=2

pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e -- \
  e2e/actuator-reach.e2e.test.ts e2e/actuator-upload.e2e.test.ts \
  e2e/bridge.e2e.test.ts e2e/bridge-replay.e2e.test.ts \
  e2e/bridge-http.e2e.test.ts --reporter=default --reporter=json \
  --outputFile="$OMEM_ARTIFACTS/T11/执行器相关浏览器验收.json"
```

首轮 e2e 的文件与覆盖范围：

| 文件 | 实际覆盖与结果 |
| --- | --- |
| actuator-reach.e2e.test.ts | 1 项通过：延迟 / disabled 按钮、open / closed shadow 定位与正文遮盖、同源 / 跨域 iframe 输入与坐标、跨框架歧义、悬停、mousedown、双击、右键、滚动和两种拖拽。真实扩展经假服务领取 act / read 任务。 |
| actuator-upload.e2e.test.ts | 1 项通过：文件输入框、拖放区、click / showPicker 触发的未挂 DOM 选择框与无定位 upload 续传。测试入口注入假 UploadFileSource 并调用真实 createActuatorService；页面用 FileReader 核对名称、大小及前几个字节，覆盖页面收文件。 |
| bridge.e2e.test.ts | 2 项通过：基础通道、名单、步骤、写请求判定、连接变化及 CDP 拒绝。 |
| bridge-replay.e2e.test.ts | 13 项通过：回放完成、预期、缺失、歧义、页面错误、登录、审批、名单、暂停、停止、恢复和超时。 |
| bridge-http.e2e.test.ts | 首轮 3 项通过（配置读取、选择器与截图遮盖），子文档内部错误用例因跨框架 #allow 歧义失败。独立定位后复验 4 项通过，0 失败、0 跳过。 |

首轮报告为 `T11/执行器相关浏览器验收.json`。HTTP 用例复验使用：

```bash
pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e -- \
  e2e/bridge-http.e2e.test.ts --reporter=default --reporter=json \
  --outputFile="$OMEM_ARTIFACTS/T11/HTTP回归复验.json"
```

复验结果：1 个文件、4 项通过，0 失败、0 跳过，退出码 0。报告为 `T11/HTTP回归复验.json`；首轮的失败记录保留。

本轮检查使用已有依赖。pnpm 11.18.0 默认在运行前检查依赖并尝试安装，普通命令因无交互终端而中止（退出码 1，尚未执行检查）。设置 `--config.verify-deps-before-run=false` 后执行项目原有检查脚本；未重装依赖或修改仓库配置。

构建与 e2e 串行运行。回执记录实际提交、原样命令、通过 / 失败 / 跳过数量和报告位置；未运行的用例写明原因。预计超过几分钟的检查在后台运行并保留日志，不运行根目录全量测试。

### 接入边界

- **文件来源**：`UploadFileSource=(task: BrowserTask, step: ActuatorStep)=>Promise<{name:string;type:string;bytes:ArrayBuffer}[]>`。替身只验证页面接收，真实 ref 解析与获取文件待文件来源实现接通。
- **上传发送**：FormData 和 XHR upload 的写请求判定由请求层接入，文件到达页面不作为服务器收件回执。
- **框架与事件**：跨框架 drag 明确拒绝；closed root 依赖 Chrome 提供的访问能力；合成事件的 isTrusted 为 false。CDP 开启继续拒绝助手任务。
- **新增权限**：manifest 新增 `webNavigation`，只用于 `getAllFrames` 枚举框架，再按站点名单过滤，不监听导航事件。用户更新扩展时会看到新的权限提示。
- **界面与真机**：fileChooser 的任务卡呈现待界面接线；真实账号、日常 Chrome、Windows 真机与真实文件来源尚未验收。

## 2026-12-02 通道测试的领取和等待

- **假服务**：任务在 poll 中保留到 ack 或 result；在场变化取消回包时仍能重发。取消包只交一次，结果等待按原 taskId 的事件完成。
- **状态等待**：审批按原 taskId 找；重启前等本任务的原生写请求与下一步，避免之前任务留下的 writes 让等待提前结束。
- **XHR 超时**：先等 hello 和页面钩子安装；假服务收到原生写请求后保持响应未完成，验证 timeout 事件和任务失败。超时窗口从 100 ms 调到 2 秒，为判定和发送握手留时间，仍要求原生接口恰好收到一次。

## 带行号的高亮 JSON 截图（2026-11-30）

- **修复**：截图按原 DOM 节点合并正文及实际渲染两路遮盖范围。正文提供排除行号后的跨行凭据父值结构；截图视图继续覆盖属性隐藏但实际显示的配置。行间纯空白只参与文本替换，不隐藏整个父容器，普通字段保持可见。
- **修复前回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts -t '带行号' --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/行号截图-修复前.json"`：1 项失败、3 项按筛选跳过。实际 browser_read PNG 中，凭据用户值区域仍有 682 个文字像素。
- **HTTP 回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/行号截图-HTTP最终回归.json"`：1 文件、4 项通过，零失败、零跳过，56.16 秒。跨行凭据用户值、对象值、数组值区域的文字像素分别从 682、759、724 降为 0；普通金额仍有 61 个文字像素，区域哈希保持一致，普通配置像素与整页恢复也通过。
- **宿主类型**：`npm run typecheck` 通过。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、84 文件／627 项单测及构建通过，零失败、零跳过。
- **宿主相关回归**：`npx vitest run test/browser-bridge*.test.ts test/browser-replay*.test.ts test/operation-policy.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/行号截图-宿主相关回归.json"`：19 文件、268 项通过，零失败、零跳过，164.69 秒。

- **连续完整回归**：源码 `aff98f1c` 连续执行三遍完整扩展 e2e，每遍 35 文件、104 项通过，零失败、零跳过。命令为 `pnpm --filter omem-chrome run test:e2e --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/行号截图-完整扩展回归-1.json"`，第二、三遍只将输出序号改为 2、3。三份报告、日志、汇总和前后截图均交 T7。

| 次数 | Vitest 测试耗时 | 含构建的命令耗时 | 结果 |
| --- | --- | --- | --- |
| 1 | 683.62 秒 | 691.10 秒 | 35 文件、104 项通过 |
| 2 | 684.61 秒 | 696.20 秒 | 35 文件、104 项通过 |
| 3 | 682.21 秒 | 690.86 秒 | 35 文件、104 项通过 |

- **范围**：根目录全量测试按要求未跑；真实账号、日常 Chrome 与 Windows 真机未验。本轮沿用现有字段和扩展权限，界面无需配合。

## 截图遮盖属性隐藏但实际显示的配置（2026-11-30）

- **修复**：正文和选择器继续过滤 hidden、aria-hidden 属性下的内容。截图按实际渲染建立视图，再复用整块 JSON 遮盖和原节点映射；属性隐藏但仍显示的凭据对象和数组也遮盖，普通配置保持可见。
- **修复前回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts -t 'display: contents' --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/属性过滤截图-修复前.json"`：1 项失败、2 项按筛选跳过。实际 browser_read 返回的 PNG 中，hidden 容器的凭据区域仍有 992 个文字像素。
- **HTTP 回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/属性过滤截图-HTTP回归.json"`：1 文件、3 项通过，零失败、零跳过，46.12 秒。常规和嵌套 display: contents 布局均核对 PNG 中凭据对象与数组原值区域无文字像素，普通配置像素不变，截图后整页恢复；正文和块内选择的既有断言保留。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、84 文件／627 项单测及构建通过，零失败、零跳过。
- **宿主类型**：`npm run typecheck` 通过。
- **宿主相关回归**：`npx vitest run test/browser-bridge*.test.ts test/browser-replay*.test.ts test/operation-policy.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/宿主相关回归.json"`：19 文件、268 项通过，零失败、零跳过，130.30 秒。
- **连续整套回归**：源码 `2ae04341` 连续执行三遍，均为 35 文件、103 项通过，零失败、零跳过。命令为 `pnpm --filter omem-chrome run test:e2e --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/完整扩展回归-1.json"`，第二、三遍只将输出文件序号换成 2、3。构建和浏览器验证串行；三份报告、日志和汇总已交 T7。

| 次数 | Vitest 测试耗时 | 含构建的命令耗时 | 结果 |
| --- | --- | --- | --- |
| 1 | 661.41 秒 | 670.99 秒 | 35 文件、103 项通过 |
| 2 | 687.80 秒 | 695.37 秒 | 35 文件、103 项通过 |
| 3 | 672.50 秒 | 680.74 秒 | 35 文件、103 项通过 |

- **范围**：根目录全量测试按交办要求未跑。真实账号、日常 Chrome 和 Windows 真机未验。本轮沿用原有接口字段和扩展权限，界面无需配合。

## 完整遮盖路径优先与旧别名歧义（2026-11-30）

- **回归先复现**：`npx vitest run test/browser-bridge-gate.test.ts test/browser-bridge-redact.test.ts --maxWorkers=2`：修复前 2 文件、38 项中 7 项失败、31 项通过。完整嵌套 URL 标记被扁平键消费，歧义旧别名只保留一个候选；在场直接放行，离场进入普通审批。更早的一版测试使用了配置不接受的引号规则路径，修正为现有合法的父对象规则后得到上述结果。
- **定向回归**：`npx vitest run test/browser-bridge-gate.test.ts test/browser-bridge-redact.test.ts test/operation-policy.test.ts --maxWorkers=2`：3 文件、74 项通过，零失败、零跳过。两种键顺序及在场、离场均 pending、remember=false；批准只供原 requestId 一次使用。保留八组数组单次审批、普通字段放行及零待批断言，节点数、路径数和总长度超限仍将整个正文标为未知。
- **宿主类型**：`npm run typecheck` 通过。
- **宿主相关回归**：`npx vitest run test/browser-bridge*.test.ts test/browser-replay*.test.ts test/operation-policy.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T6/宿主路径归并与审批回归.json"`：19 文件、268 项通过，零失败、零跳过。报告已交 T6。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、84 文件／627 项单测及构建通过，零失败、零跳过。
- **待验范围**：T7 的布局修复由独立助手交付，宿主在本轮结束后合入。合齐后的三次整套扩展 e2e 尚未运行，不能沿用旧提交的三次结果。根目录全量测试按交办要求未跑；真实账号、日常 Chrome 与 Windows 真机未验。

## 配置读取、块内选择与截图遮盖（2026-11-30）

- **display: contents 回归**：共享视图保留无布局盒容器及可见后代，块内选择继续继承凭据父值的遮盖。常规布局和嵌套 contents 布局均检查普通配置选择器、实际 browser_read 截图、截图后恢复，以及 display:none、visibility:hidden、hidden、aria-hidden 内容的正文过滤。
- **修复前**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts -t 'display: contents' --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/display-contents-修复前失败回归.json"`：1 失败、2 筛选跳过。普通配置选择器返回空文本，JSON 解析失败。
- **修复后扩展检查**：`pnpm --filter omem-chrome run check`：类型、84 文件／627 项单测和构建通过，零失败、零跳过。日志为 `$OMEM_ARTIFACTS/T7/扩展检查.log`。
- **修复后 HTTP 回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/display-contents-HTTP回归通过.json"`：1 文件、3 项通过，零失败、零跳过，46.65 秒。常规与 contents 布局的读取截图、普通配置截图前像素和报告交到 T7。根目录全量检查及整套 e2e 三遍由最终合齐后统一验证，本项未运行。

- **读取结果**：JSON 只替换敏感值范围，保留未遮盖字段的字面写法。正文、选择器和截图共用保留节点的遮盖视图；凭据对象或数组内的子节点继承父字段遮盖，普通字段与跨节点的普通文本仍按各自规则处理。隔离执行器与最终结果都不包含凭据子值。
- **截图**：实际 browser_read 截图期间，敏感节点隐藏，普通缩进配置与截图前的像素一致，普通 amount 仍可见；截图后敏感节点恢复。产物已交 T7。
- **宿主类型**：`npm run typecheck` 通过。
- **宿主定向回归**：`npx vitest run test/browser-bridge*.test.ts test/browser-replay*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：18 文件、220 项通过，零失败、零跳过。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、84 文件／627 项单测和构建通过，零失败、零跳过。
- **端到端回归**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts e2e/bridge.e2e.test.ts e2e/bridge-replay.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/配置读取截图与通道回放回归.json"`：3 文件、17 项通过，零失败、零跳过，173.22 秒。包含整块配置、短分页、块内子节点、extract、实际读取截图、通道与回放。
- **首轮结果**：只跑 HTTP 文件时为 1 项通过、1 项失败。新用例使用 credential 作为结果键，被通用结果边界按既有规则整体遮盖；改用普通结果键后，实际子节点内容断言通过。构建与 e2e 始终串行。
- **待验范围**：本项未重跑根目录全量和已完成的整套 e2e 三遍；真实账号、日常 Chrome 与 Windows 真机未验。

## 连接变更与通道用例隔离（2026-11-30）

- **配置边界**：storage 通知先比较当前连接归属、实际地址和令牌、浏览器身份、站点集合及 CDP 能力。无关连接增改删、连接显示名和默认空间变化不重新登记、不中止任务；名单换序和重复项也不影响任务。直连与 peer 的地址、令牌、登录用户变化，以及有效连接切换仍停止任务。
- **CDP 原因**：开启 CDP 时先报明确的 CDP 拒绝，再检查任务代次。领取落盘与配置切换交错、同时清空名单或删除连接也保留 CDP 原因。关闭 CDP 后恢复正常领取。
- **用例隔离**：所有通道 browser command 使用独立的临时 Chromium profile，共用现有启动参数和构建产物。首次启动先经 `omem-net:get-cdp-status` 等后台注册队列完成，再创建测试页。每条结束后关闭浏览器并删除临时资料目录；连接、session 账本和 IndexedDB 不继承其他用例。假服务仍使用随机端口。构建与浏览器验证串行。
- **相关单测**：`npm --prefix chrome run test -- src/background/bridge-client.test.ts src/background/bridge-service.test.ts src/background/bridge-gate.test.ts src/background/bridge-judgment.test.ts src/background/actuator-replay.test.ts`：5 文件 45 项通过，零失败、零跳过。包含原任务重发幂等与独立在场上报。
- **扩展检查**：`npm --prefix chrome run check`：类型、84 文件 619 项单测、构建通过，零失败、零跳过。pnpm 在符号链接 node_modules 下报 `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`，因此使用 npm 调用同一组项目脚本。
- **真实配置入口**：`npm --prefix chrome run test:e2e -- bridge.e2e.test.ts --reporter=default`：1 文件 2 项通过，零失败、零跳过。待批任务经无关连接增改删后批准，只发一次；有效连接切换停止，CDP 与令牌同时改变时拒绝，关闭后恢复读取。
- **首次注册**：独立 profile 未等待内容脚本注册时，通道整组 49 项通过、3 项 XHR 失败。XHR 实例在钩子注册前创建会撞上启动保护或按手动请求执行。增加注册完成确认后，`npm --prefix chrome run test:e2e -- bridge-xhr.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T5/XHR注册完成后回归.json"`：1 文件 4 项通过，零失败、零跳过。首次失败报告保留为 `T5/首次独立资料目录回归.json`。
- **最终通道回归**：`npm --prefix chrome run test:e2e -- bridge --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T5/通道端到端回归.json"`：10 文件 52 项通过，零失败、零跳过，耗时 391 秒。包括延迟 308 的 fetch / XHR / Mock 透传、CDP 边界、有效连接切换、回放、真实 omem 联调、请求撤销、跨文档和观察入口。
- **完整验收**：合入工作分支并修正异步真值等待后，完整 e2e 在 9cffe940 上连续三遍通过，每遍 35 文件 101 项，零失败、零跳过。具体时长见下节；本项按分工不运行根目录全量检查。

## HTTP、任务重发和回归等待边界（2026-11-30）

- **宿主检查**：`npm run typecheck` 通过。`npx vitest run test/browser-bridge*.test.ts test/browser-replay*.test.ts test/command-gate.test.ts test/http-gate.test.ts test/operation-policy.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：20 文件、250 项通过，零失败、零跳过，140.49 秒。
- **扩展检查**：最终 `pnpm --filter omem-chrome run check`：类型、84 文件 619 项单测及构建通过，零失败、零跳过。构建与浏览器测试串行，避免同时改动 dist。
- **HTTP 与失败回传**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts e2e/bridge-initialize.e2e.test.ts`：2 文件 7 项通过。非回环 HTTP 页实际缺少 randomUUID，判定拒绝和登记前内部错误均停下当前步骤；子文档错误也保留。读取与 fetch 的敏感值按录制规则遮盖。
- **同步后定向浏览器**：`pnpm --filter omem-chrome run test:e2e e2e/bridge-http.e2e.test.ts e2e/bridge-observer.e2e.test.ts e2e/pick-and-hook.e2e.test.ts e2e/record.e2e.test.ts`：4 文件 7 项通过，零失败、零跳过，35.05 秒。覆盖 Mock 列表 404 的明确复现、隔离后的本地集、录制正文与恢复，以及观察钩子的先注册后升级。
- **任务与字段**：假客户端覆盖 poll 回复发出后被对端中止，确认前按原 id 重发；扩展单测覆盖运行中去重、已完成结果重交和独立在场上报。任务候选、发起来源与 30 秒结束现场可读；被遮盖的字段、其子路径和包含它的父对象转单次审批，数组其他元素与普通字段仍按规则匹配。
- **异步等待复验**：`npx vitest run test/browser-e2e-wait.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：7 文件 78 项通过，零失败、零跳过，52.83 秒。`pnpm --filter omem-chrome run test:e2e e2e/bridge.e2e.test.ts -t '无关连接变化'`：此前失败的连接用例通过，另一项按筛选跳过。
- **异步等待相关浏览器**：`pnpm --filter omem-chrome run test:e2e e2e/bridge.e2e.test.ts e2e/bridge-real.e2e.test.ts e2e/bridge-http.e2e.test.ts e2e/popup.e2e.test.ts`：4 文件 7 项通过，零失败、零跳过，125.69 秒。包括原主通道与新增连接边界、真实宿主回放、HTTP 和 popup 的响应真值。
- **异步状态屏障**：连接切换回归曾期望连接错误却得到步骤超时。运行态与 journal 结果的等待把异步函数传给 waitForFunction，Promise 为真值时提前返回；现有 Chromium 实测 false 条件在 21 毫秒内返回。连接、任务结果、HTTP、真实宿主及 popup 响应检查改用 wait-condition.ts，明确等待实际结果为真；根目录两项回归覆盖 false 等待与期限超时。
- **等待边界**：审批超时先等原任务 pending，再让假服务令审批过期；观察入口先等注册完成。Mock 本地集用例先复现残留假连接的列表 404，建集和使用期间隔离连接，结束恢复。回放动作完成后的预期截止归 expectation；动作执行超时仍归 timeout，两种超时由单测分别验证。
- **最终整套**：`pnpm --filter omem-chrome run test:e2e` 在同一提交 `9cffe940` 连续执行三次，每次 35 文件、101 项通过，零失败、零跳过。源码包含 T5 的连接边界、独立资料目录与异步真值等待修正。此前中断和修正前失败的运行不计入这三次。

| 次数 | Vitest 测试耗时 | 含构建的命令耗时 | 结果 |
| --- | --- | --- | --- |
| 1 | 607.77 秒 | 615.16 秒 | 35 文件、101 项通过 |
| 2 | 601.42 秒 | 608.76 秒 | 35 文件、101 项通过 |
| 3 | 604.33 秒 | 611.68 秒 | 35 文件、101 项通过 |

- **范围**：真实账号、日常 Chrome、Windows 真机未验；根目录全量测试按交办要求未跑。新增的浏览器 HTTP 端点只给本人，扩展权限没有变化。

## 回放等待审批与单步期限（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、78 文件 566 项单测及构建通过，零失败、零跳过。
- **延迟审批**：`pnpm --filter omem-chrome exec vitest run src/background/actuator-replay.test.ts --maxWorkers=2`：12 项通过，零失败、零跳过。元素预期使用默认 15 秒，请求预期使用 1.5 秒；20 秒后批准均成功，动作与写请求各一次。晚拒绝和任务总期限到期均停在当前步骤，后一步不执行。
- **宿主类型**：`npm run typecheck` 通过。
- **宿主回归**：`npx vitest run test/browser-replay-extension.test.ts test/browser-replay.test.ts test/browser-replay-presence.test.ts test/browser-replay-rule-order.test.ts test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/宿主相关回归.json"`：12 文件 134 项通过，零失败、零跳过。
- **完整浏览器**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/扩展完整回归.json"`：32 文件 97 项一次通过，耗时 523 秒，零失败、零跳过。回放 pending-allow 在待审批 20 秒后才答，批准前原任务保持 pending、零发送和零最终结果；批准后只发送一次，元素与请求预期均通过，后续步骤成功。真实 omem 的技能批准、逐次审批、临场接手与 from 续放保持通过。
- **边界**：审批等待仍受任务 expiresAt 约束；消息、扩展权限与 worker 恢复约定沿用原实现。根目录全量测试按交办要求未跑；真实账号、日常 Chrome 和 Windows 真机未验。

## 扩展技能回放的接线（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、78 文件 562 项单测及构建通过，零失败、零跳过。覆盖回放解析、from、失败现场、步骤账本、旧日志与数字键日志、后台中断与结果重传；现场读取在注入前拒绝名单外页面，恢复摘要也按不可信回包遮盖并限长。
- **宿主协议**：`npx vitest run test/browser-replay-extension.test.ts --maxWorkers=2`：12 项通过。直接用宿主的结果校验核对扩展产出的停止现场、审批进度、中断与大提取结果，包括成功账本与下标的恢复时差、需转义的长数据与候选的合计预算。
- **宿主类型**：`npm run typecheck` 通过。协议测试引用扩展的纯函数时，将依赖里的旧无后缀 import 补为 `.ts`。
- **宿主回归**：`npx vitest run test/browser-replay-extension.test.ts test/browser-replay.test.ts test/browser-replay-presence.test.ts test/browser-replay-rule-order.test.ts test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：12 文件 132 项通过，零失败、零跳过。根目录全量测试按交办要求未跑。

## 回放端到端验收（2026-11-30）

- **定向浏览器**：`pnpm --filter omem-chrome run test:e2e -- bridge-replay.e2e.test.ts bridge-real.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T2/回放最终定向验证.json"`：2 文件 15 项通过，零失败、零跳过。包含整份执行、from、全部停止原因、暂停 / 继续 / 停下、worker 恢复、审批原请求复判、拒绝零发送与名单拒绝。
- **真实宿主**：临时真实 omem HTTP 服务保存 browser/steps.json，手动创建测试运行和工具令牌，直接调 browser_replay / browser_act / browser_wait，不启动 Agent。已批准技能离场放行，未批准技能离场等待；拒绝零收件，批一次只收一次。虚构 HTTPS 域名由浏览器路由转到本地假网站。
- **完整浏览器**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T2/扩展完整回归.json"`：32 文件 97 项通过，零失败、零跳过，耗时 503 秒，一次通过。涵盖既有通道、Mock、录制、观察、诊断、登录态、真实 omem 接口与回放。
- **最终构建复验**：`pnpm --filter omem-chrome run test:e2e -- bridge-replay.e2e.test.ts bridge-real.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T2/最终构建回放验证.json"`：2 文件 15 项通过，零失败、零跳过。完整回归后的恢复账本及结构预算补充用最终构建复验；回放后页面和预期失败现场的截图附在交办产物。
- **联调修正**：初跑修正了测试按 taskId 取错判定历史、假页面重复插入提示、读取审批列表中未公开字段的问题。一轮构建与浏览器测试重叠，使注入产物暂时被清理；后续构建和测试串行。localhost / IPv4 被宿主 URL 校验拒绝，普通 HTTP 域名缺 crypto.randomUUID，改用虚构 HTTPS 域名后验证；这两项既有边界保留。
- **未验范围**：真实账号、日常 Chrome、真实模型、Windows 真机与侧边栏「操作」页未验。回放停止结果只交文字与候选，截图为可选字段，本版未返回；页面截图留在交办产物。

## 任务异步 XHR 的重定向与响应语义（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、75 文件 534 项单测、构建通过，零失败、零跳过。首跑在移除原生分支中已不可能存在的许可调用后通过；发送入口六项单测覆盖发送确认期间撤销、四种写方法的跳转与无任务参数保留。
- **定向浏览器**：`pnpm --filter omem-chrome run test:e2e -- bridge-redirect.e2e.test.ts bridge-xhr.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/XHR重定向与语义.json"`：2 文件 16 项通过，零失败、零跳过。fetch、普通 XHR 与 Mock 透传 XHR 分别测试立即及延迟 4 秒的 307 / 308，原地址一次、新地址零收件、原任务失败；无任务仍正常跟随。文本 / JSON / ArrayBuffer / Blob、响应头、下载事件、页面凭据、请求头、实例复用、timeout、abort 与五种不支持语义的发送前拒绝通过。完整回归另检查 Mock 的实际命中记录。
- **完整浏览器**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/扩展完整回归.json"`：31 文件 83 项通过，零失败、零跳过，耗时 462 秒。包括原有 71 项、新增 XHR 重定向与语义，以及合并后 fetch / XHR 六种撤销零收件、同址并发换页、单笔换页、Mock / 录制 / 判定共存、真实 omem 接口和 worker 恢复。
- **独立拒绝条件**：`pnpm --filter omem-chrome run test:e2e -- bridge-xhr.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/XHR独立拒绝条件回归.json"`：1 文件 4 项通过，零失败、零跳过。五种拒绝项各用新实例，避免前一个 upload 标记掩盖其余条件；响应类型仍复用实例核对清理。
- **宿主检查**：`npm run typecheck` 通过；`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 90 项通过，零失败、零跳过。
- **边界**：任务内使用过 upload API 的 XHR 实例、open 显式凭据、overrideMimeType、文档响应和 XML 文档正文直接拒绝；页面普通异步 XHR 及 Mock 透传共享取消和重定向保护。操作窗口仍为任务全程加最后一步后的 2.5 秒，CDP 开启拒绝任务。没有新增权限、消息或 storage 键；真实账号、日常浏览器和 Windows 未验，根目录全量测试按交办要求未跑。

## 同址歧义请求保留完成错误（2026-11-30）

- **失败复现**：`pnpm --filter omem-chrome exec vitest run src/background/bridge-requests.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/歧义完成错误修复前.json"`：11 通过、2 失败。旧页错误早于、晚于 documentLeft 都提前清空两笔歧义记录。
- **生命周期单测**：`pnpm --filter omem-chrome exec vitest run src/background/bridge-requests.test.ts src/inject/hook-gate.test.ts src/inject/gate-bridge.test.ts src/shared/bridge-hook.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/生命周期回归.json"`：4 文件 33 项通过，零失败、零跳过。包含原有 31 项和新增两种错误顺序。
- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、74 文件 528 项单测、构建通过，零失败、零跳过。
- **保护回归**：`pnpm --filter omem-chrome run test:e2e -- bridge-document.e2e.test.ts bridge-delayed-write.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/同步后保护回归.json"`：10 通过、1 失败，单笔无响应用例等待超时。随后 `pnpm --filter omem-chrome run test:e2e -- bridge-document.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/换页保护重跑.json"` 原样重跑，3 项通过。六种取消 / CDP / 到期均零收件，同址 Mock 中备注未发出、单笔换页成功与未知均通过。未为超时调整代码或用例。
- **既有完整回归**：上一轮 30 文件 71 项结果仍见下节 T12 记录；本项未重跑扩展全套，完整回归在 XHR 重定向修改完成后执行。

## T12 分开任务握手与 DevTools 观察入口（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、74 文件 526 项单测、构建通过，0 失败、0 跳过。观察模式不建立等待；升级收紧模式，同时使尚未发送的旧观察请求范围失效。任务握手、超时和文档变化的测试保留。
- **定向浏览器命令**：`pnpm --filter omem-chrome run test:e2e -- bridge-observer.e2e.test.ts bridge-initialize.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/双入口握手回归通过.json"`：2 文件 7 项通过，0 失败、0 跳过。手动 fetch、异步和同步 XHR POST 在五秒内正常收件，零 judge，调用栈仍可读；同一文档接入任务后先 judge 再发送。原有两种状态 / Mock 配置顺序下的导航、新开页及手动初始化均通过。
- **完整浏览器命令**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/扩展完整回归.json"`：30 文件 71 项通过，0 失败、0 跳过；用时 378 秒。包括 Mock / 录制 / 判定共存、真实 omem 接口、worker 恢复、T10 逐笔发送与撤销、T12 初始化与观察入口。
- **宿主检查**：`npm run typecheck` 通过；`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 88 项通过，0 失败、0 跳过。宿主代码在两项修改期间保持相同，未重复全量测试。
- **测试环境**：无头 Chromium 加载真实 panel.html；仅 inspectedWindow API 用 Playwright 转发作为替身。启动器的截图权限覆盖全部站点，因此测试移除 MAIN / ISOLATED 自动注册脚本，复现未授权站点只有面板补注入的入口；用完恢复注册。没有改扩展的正式权限或注册逻辑。
- **首跑失败**：6 项通过、1 项失败。三种手动 POST 都正常，后续任务未给步骤说明，触发既有高亮入口的 replace 错误；补齐测试任务的步骤说明后，原样重跑 7 项通过。

## T10 逐笔发送与响应归属（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、74 文件 525 项单测、构建通过，0 失败、0 跳过。
- **浏览器命令**：`pnpm --filter omem-chrome run test:e2e -- bridge-document.e2e.test.ts bridge-delayed-write.e2e.test.ts bridge-redirect.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/逐笔发送与撤销回归通过.json"`：3 文件 15 项通过，0 失败、0 跳过。两笔同址按 GraphQL 操作名选不同透传后改延迟，双方都获批后订单实际送达、页面换到列表。6.5 秒后收件仍只有订单；回包订单为 webRequest / response / 200，备注为 gate / not_sent。单笔换页成功与未知、六种撤销零收件、单步延迟保存和四种重定向均通过。
- **首跑失败**：同一命令首次 11 通过、4 失败。新增假服务收件记录只解析 JSON，使重定向后的普通表单正文返回 500；改为网站写入口同时接受 JSON 和文本后，原样重跑全部通过。任务的判定和发送逻辑没有为该失败另加分支。
- **宿主检查**：`npm run typecheck` 通过；`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 88 项通过，0 失败、0 跳过。
- **范围**：假服务、真实扩展构建和隔离的无头 Chromium。根目录全量测试、真实账号、日常浏览器与锁屏未运行。

## 保存后换文档的原请求结果（2026-11-30）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、74 文件 521 项单测、构建通过，0 失败、0 跳过。含原文档与网络编号匹配、未知结果、同址并发歧义、HTTP 错误、旧页先报 fetch 错误及 pagehide 撤销许可。
- **换文档浏览器**：`pnpm --filter omem-chrome run test:e2e -- bridge-document.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/保存后换文档回归.json"`：1 文件 2 项通过。站点先记录 POST 收件，页面在响应头返回前跳回列表；可核对 200 时继续读取列表，6 秒后才返回响应头时约 3 秒交回“已发出、结果未知”，后续提取没有执行。
- **首次失败及修正**：首跑两项均在旧页面先报 `Failed to fetch` 后提前结束。保留该请求并按浏览器结果核对后，原样重跑两项通过；没有延长等待时限。
- **原保护回归**：`pnpm --filter omem-chrome run test:e2e -- bridge-delayed-write.e2e.test.ts bridge-redirect.e2e.test.ts bridge.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/保存与撤销重定向回归.json"`：3 文件 13 项通过，0 失败、0 跳过。六种撤销仍零收件，fetch / XHR 单步 4 秒保存成功；立即与慢返回 307/308 仍交回原任务错误。
- **完整浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/换文档后完整浏览器回归.json"`：29 文件 69 项通过，0 失败、0 跳过。包含共用钩子的 Mock、录制和登录态，真实 omem 的审批及 worker 恢复；对话使用假 ACP，浏览器为隔离的无头 Chromium。
- **宿主检查**：`npm run typecheck` 通过。`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 88 项通过，0 失败、0 跳过。
- **结果边界**：换文档后只核对响应头，旧页面收到正文和 Mock 后处理的结果不可取得。无法唯一关联、网络失败或离开后 2.5 秒内无响应头时交回未知。Windows、真实站点和 BFCache 的浏览器恢复未跑；BFCache 许可撤销有单测。T12 仅补注入 MAIN 的评审问题按要求留到下一轮回退重做。

## 慢返回重定向与请求完成回归（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check`：74 文件 513 项单测、类型和构建通过，0 失败、0 跳过。
- **全套浏览器**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T11/完整浏览器回归.json"`：28 文件 67 项通过，0 失败、0 跳过。包括单步保存、立即及延迟 4 秒的 307/308、表单、XHR、Mock 与录制、真实 omem 的审批及 worker 恢复。
- **慢返回断言**：保存只有一个点击，无请求预期。响应头返回前原任务没有结果；随后任务返回重定向错误，新地址零收件。同文档任务结束后手动请求正常跟随，judge 不增加。
- **待后续验证**：评审新增的“未授权站点经 DevTools 仅补注入 MAIN 钩子”场景未包含在本轮测试中；T12 按要求下一轮先回退再重做。

## 正常收尾等待保存请求完成（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check`：74 文件 512 项单测、类型和构建通过。随后补入完成事件形状校验，`pnpm --filter omem-chrome exec vitest run src/shared/bridge-hook.test.ts --maxWorkers=2`：1 文件 3 项通过。
- **生命周期单测**：`pnpm --filter omem-chrome exec vitest run src/background/bridge-requests.test.ts src/inject/hook-gate.test.ts src/inject/gate-bridge.test.ts src/shared/bridge-hook.test.ts --maxWorkers=2`：4 文件 17 项通过，覆盖许可与完成分开、原文档匹配、错误结果、取消与迟到完成。
- **浏览器**：`pnpm --filter omem-chrome run test:e2e -- bridge-delayed-write.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T10/请求完成与撤销回归.json"`：1 文件 8 项通过，0 失败、0 跳过。单步保存的 fetch / XHR 均使用 4 秒延迟的透传后改，网站收件先于任务成功；取消、CDP、到期的六项仍无写入。
- **宿主检查**：`npm run typecheck` 通过。`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 88 项通过，0 失败、0 跳过。

## 本轮扩展整体回归（2026-11-29）

- **全套 e2e**：`pnpm --filter omem-chrome run test:e2e -- --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/扩展全套浏览器回归.json"`：28 文件 63 项通过，0 失败、0 跳过。报告交作运行产物。
- **覆盖**：通道、初始化写请求、延迟透传、站内重定向，及 Mock、录制、侧边栏、DevTools、popup、登录态和真实 omem 接口。真实 omem 对话使用假 ACP，浏览器为隔离的无头测试 Chromium。
- **最后两处检查的补验**：全套后补上后台确认失败校验和表单等待期间的范围校验。`pnpm --filter omem-chrome exec vitest run src/inject/hook-gate.test.ts src/inject/gate-bridge.test.ts src/inject/page-bridge.test.ts --maxWorkers=2`：3 文件 13 项通过；`pnpm --filter omem-chrome run check`：73 文件 509 项单测、类型与构建通过。
- **最终相关 e2e**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts bridge-initialize.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/最终相关浏览器回归.json"`：初始化 6 项通过，通道 1 项失败。
- **导航恢复用例**：通道单独重跑仍在名单外登录接管时遇到导航中断，测试需等 Chromium 的失败导航提交与加载完成后再返回页面。修正等待条件后，`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/通道导航修正回归.json"`：1 文件 1 项通过。站点拦截与恢复断言保留。

## 无任务页面的握手与保存（2026-12-05）

页面桥首次同步失败后吞掉错误，后续保存只等 MAIN 的七秒超时，没有重新查询后台。单测以首次 `hook-state` 返回 `ok:false`、随后返回当前文档无任务复现：修复前第二次查询断言失败，修复后保存恢复。

后台无租约分支原本就不访问 omem。自动注入依据是 Chrome 的站点授权；录制与采样可补注入，DevTools 单独补注入是观察模式。

原现场还缺首次失败时的站点权限、后台回包和 worker 状态，旧实现未记录错误。首次失败属于哪种原因仍需新诊断核对。新实现记录状态查询、文档编号、启动确认与超时阶段，console 关闭或报错缓冲晚安装时也可读取。

### 握手专项与扩展检查

握手专项 6 文件、38 项通过，0 失败、0 跳过。覆盖七秒无响应、新提示、失败后重查、worker 重建时通知旧文档并撤销旧等待、BFCache 恢复与迟到回包、未握手旧请求离开即失败、坏诊断事件丢弃。

```bash
pnpm --config.verify-deps-before-run=false --filter omem-chrome exec vitest run \
  src/inject/gate-bridge.test.ts src/background/bridge-gate.test.ts \
  src/inject/hook-gate.test.ts src/inject/page-bridge.test.ts \
  src/inject/diagnostic/buffer.test.ts src/shared/bridge-hook.test.ts \
  --maxWorkers=2 --reporter=default --reporter=json \
  --outputFile="$OMEM_ARTIFACTS/T2/握手专项单测.json"
```

最终扩展检查：类型、104 文件 839 项单测和构建通过，0 失败、0 跳过。

```bash
pnpm --config.verify-deps-before-run=false --filter omem-chrome run check
```

### 无头浏览器回归

8 文件、37 项通过，0 失败、0 跳过。无任务 PUT 在未连接和连接离线两种配置均实际收到，judge 为零。任务判定、初始化导航、原文档请求归属、延迟透传、XHR 和重定向保护通过。

```bash
pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e \
  e2e/bridge-handshake.e2e.test.ts e2e/bridge.e2e.test.ts \
  e2e/bridge-initialize.e2e.test.ts e2e/bridge-document.e2e.test.ts \
  e2e/bridge-observer.e2e.test.ts e2e/bridge-delayed-write.e2e.test.ts \
  e2e/bridge-xhr.e2e.test.ts e2e/bridge-redirect.e2e.test.ts \
  --reporter=default --reporter=json \
  --outputFile="$OMEM_ARTIFACTS/T2/握手及任务保护回归.json"
```

最终代码在文档离开时立即撤销仍等握手的旧写请求，完成构建后再次跑文档相关用例：3 文件、10 项通过，0 失败、0 跳过。

```bash
pnpm --config.verify-deps-before-run=false --filter omem-chrome run test:e2e \
  e2e/bridge-handshake.e2e.test.ts e2e/bridge-initialize.e2e.test.ts \
  e2e/bridge-document.e2e.test.ts --reporter=default --reporter=json \
  --outputFile="$OMEM_ARTIFACTS/T2/最终文档握手回归.json"
```

### 宿主通用检查

`npm run typecheck` 通过。六个通用测试文件首轮 76 项通过、3 项拉取用例触及原有 20 秒上限。

```bash
npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts \
  test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts \
  --maxWorkers=2
```

三项单独复验全部通过，17 项因筛选未运行；未改用例或超时上限。

```bash
npx vitest run test/pull-complete.test.ts --maxWorkers=1 \
  -t 'restores branches|preserves local repository changes|已有本地工作区时'
```

### 运行环境与界面接线

复用主目录依赖，不安装。项目 osdk 配置经审阅后由 `OSDK_TRUSTED_CONFIG_PATHS` 在本轮命令内信任。

pnpm 11 要求任务状态的父目录为真实目录，因此工作区根 `node_modules` 使用真实目录、各依赖条目链接主目录。`verify-deps-before-run=false` 避免运行前触发安装。

侧边栏现有诊断即可显示错误：`omem-diag:summary` 返回 `summary.errorCount`，`omem-diag:snapshot` 返回 `snapshot.diagnostic.errors`。新增记录的 `type` 为 `error`，`message` 带失败阶段和具体原因。权限、连接协议和数据库结构没有变化。

## 新文档的初始化写请求（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、73 文件 509 项单测、构建通过，0 失败、0 跳过。
- **握手单测**：`pnpm --filter omem-chrome exec vitest run src/inject/hook-gate.test.ts src/inject/gate-bridge.test.ts src/inject/page-bridge.test.ts --maxWorkers=2`：3 文件 13 项通过。覆盖默认 inactive 不解锁、握手超时与取消、文档切换使旧许可和旧范围失效、后台确认后才下发 MAIN 状态，确认失败不下发可发送状态。
- **浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- bridge-initialize.e2e.test.ts`：1 文件 6 项通过。页面在头部立即发普通 POST，延迟交付真实的状态与 Mock 消息，分别控制谁先返回；导航和新开页的服务器事件均为 judge → write，无任务初始化只有 write。
- **接口变化**：仅扩展内部 hook-state / hook-ready 增加 documentId；来自 Chrome sender，和任务批次一起核对。没有新增权限或 storage 键。初始握手等待最多 7 秒，同步 XHR 无法等待时明确失败。

## 页面写请求重定向（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、72 文件 503 项单测、构建通过，0 失败、0 跳过。
- **浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- bridge-redirect.e2e.test.ts`：1 文件 2 项通过。307 / 308 分别只发送到获准入口，交回重定向错误；同文档任务结束后手动 POST 正常跟随，新地址收到请求且 judge 不增加。
- **实现边界**：获准 fetch 写请求的所有重定向都停止。浏览器 manual 返回的 opaqueredirect 不暴露 Location，助手需按页面现场另发请求；无任务保留原参数。

## 延迟透传的批准范围（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、72 文件 502 项单测、构建通过。追加原截止时间用例后，`pnpm --filter omem-chrome exec vitest run src/inject/hook-gate.test.ts --maxWorkers=2`：1 文件 6 项通过。
- **浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- bridge-delayed-write.e2e.test.ts`：1 文件 6 项通过，0 失败、0 跳过。fetch 与 XHR 获批后分别取消、开启 CDP、等到期；4 秒延迟结束后站点均未收到写请求。
- **宿主检查**：`npm run typecheck` 通过。`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：8 文件 88 项通过，0 失败、0 跳过。
- **修正的测试数据**：首次六项均在点击前失败，步骤缺少 description；补齐测试步骤后六项通过。未按偶发超时处理。

## 2026-11-29

- **扩展检查**：`pnpm --filter omem-chrome run check`：类型、70 个单测文件 462 项、构建通过。
- **判定与恢复定向单测**：`pnpm --filter omem-chrome exec vitest run src/shared/bridge-state.test.ts src/shared/bridge-hook.test.ts src/background/bridge-client.test.ts src/background/bridge-judgment.test.ts src/inject/hook-gate.test.ts src/inject/page-bridge.test.ts --maxWorkers=2`：6 文件 19 项通过。
- **新增浏览器集成**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts bridge-real.e2e.test.ts`：2 文件 2 项通过。一个假服务场景覆盖通道、名单、执行、审批、恢复和共存；另一个起真实 omem 验证登记、待审批、批准与原请求复判，固定使用 fake ACP。
- **全套扩展 e2e**：`pnpm --filter omem-chrome run test:e2e`：23 文件 50 项通过，0 失败、0 跳过。涵盖原有 21 文件及新增 2 文件。
- **写路径补验**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts`：1 文件 1 项通过。全套通过后补入 XHR 拒绝、表单 pending 后批准 / 拒绝、超时与断线，以及 browser_fetch pending 后批准，再运行完整通道场景验证。
- **正文分页**：`pnpm --filter omem-chrome exec vitest run src/shared/actuator.test.ts` 通过 11 项。长中文和 emoji 的分页结果经回包解析与通用限长后可拼回全文。`pnpm --filter omem-chrome run typecheck` 通过，`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts` 构建并通过 1 项。
- **根目录类型**：`npm run typecheck` 通过。
- **宿主回归**：`npx vitest run test/browser-bridge.test.ts test/browser-bridge-gate.test.ts test/browser-bridge-http.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：实际存在的 8 文件 88 项通过。当前没有独立的 browser-bridge-http.test.ts，HTTP 验证在 browser-bridge.test.ts 中。未运行根目录全量测试。

## 新标签页上的动作（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check` 通过；类型、72 个单测文件 493 项、构建通过，0 失败、0 跳过。
- **浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T5/浏览器回归.json"`：1 文件 1 项通过，0 失败、0 跳过。假服务与隔离无头 Chromium 加载真实扩展。
- **实际断言**：新后台页填写后 input 值为“订单 A”，受控输出的提取数据也是“订单 A”；单独在新后台页提取返回标题与列表文字；新前台页点击后提取到展开的详情。原有 open_tab / close_tab、写请求判定与新 Mock 共存用例继续通过。
- **验证范围**：按修改项跑扩展检查与相关 e2e；根目录全量 `pnpm run check`、真实账号和日常浏览器未跑。

## 元素预期歧义（2026-11-29）

- **扩展检查**：`pnpm --filter omem-chrome run check` 通过；类型、72 个单测文件 493 项、构建通过，0 失败、0 跳过。
- **浏览器回归**：`pnpm --filter omem-chrome run test:e2e -- bridge.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T7/浏览器回归.json"`：1 文件 1 项通过，0 失败、0 跳过。假服务与隔离无头 Chromium 加载真实扩展。
- **实际断言**：元素预期超时设为 15 秒，歧义在 5 秒内返回；reason 为 ambiguous，错误说明和两个完整候选与点击歧义一致；已完成的提取结果保留，停止位置为预期所在步骤，后续填写不执行。原有 missing 超时、新页动作与新 Mock 共存用例继续通过。
- **验证范围**：按修改项跑扩展检查与相关 e2e；根目录全量 `pnpm run check`、真实账号和日常浏览器未跑。

## 场景与边界

- **纯函数**：在场三项、锁屏和后台页；管理页名单与默认端口、通配主机；定位优先级与歧义；密码 / OTP / 验证码 / 登录主机规则表；watch 范围；allow / deny / pending / 超时 / 断线 / 取消；队列、恢复；UTF-8 截断和遮盖；伪造页面材料剔除额外字段。
- **无头浏览器**：空名单、登记和拒绝名单外目标；正文分页、选择器、截图；受控输入框；元素和请求 expect、失败现场与候选；后台开关页；fetch / XHR 允许与拒绝；fetch 失联、等待后批准与超时；原生表单允许、拒绝、审批后批准 / 拒绝、超时和失联；同源写请求与审批；无同源页的临时页；登录处理与名单外登录跳转的阻止和恢复、暂停、继续、停下和取消；worker 重启及去重；Mock 与录制、判定三者同时开启。
- **尚待真机**：浏览器真实锁屏与侧边栏关闭时的在场变化、系统休眠后 alarm 恢复、真实站点的 React / Vue 版本差异、跨域 iframe 和文件选择。测试浏览器覆盖受控输入的原生 setter 语义，没有引入实际 React / Vue 网页依赖。
- **界面**：未实现侧边栏「操作」页；消息、类型和长连接辅助函数已可使用。本轮只给已有提问加 browser 字段。

浏览器首次缺少项目指定的 Chromium，使用项目的 `test:e2e:install-browser` 下载后验证，未装系统依赖。开发中的测试失败已修复：测试按钮误用了 document.write 名字、空页导航检查过早、扩展页面作为标签页时被拒绝、假 poll 未处理断开、Mock 测试的路径占位符写法。一次检查与 e2e 构建同时操作 dist 导致注入文件暂缺，改为串行构建后通过。

首次全套 e2e 为 22 文件通过、1 文件失败：CDP 模式移除共用页面钩子后，既有 Mock 采样收不到正文。保留原有采集钩子、保持助手任务入口拒绝 CDP 后，先定向重跑 `mock-sets.e2e.test.ts bridge.e2e.test.ts bridge-real.e2e.test.ts`（3 文件 4 项通过），再跑上述全套（全部通过）。这次失败有明确原因，未归为偶发超时。

## 名单外的子资源、上报和站点提问（2026-12-09）

- **e2e**：`e2e/bridge.e2e.test.ts`（`bridge-extra-scenarios.ts` 的 `offListScenarios`）：
  - 点击后页面去名单外拉脚本、往名单外 fetch POST、发 beacon：任务照常完成，结果的 `blocked` 有 off-list 和 beacon 两条，假服务没收到这两笔写。
  - navigate 到名单外：任务进 site 阶段，`state.site.host` 是带端口的主机；回答 once 后接着填表，名单不变。
  - 点了去名单外的链接：网络闸挡下跳转、转成提问；回答 always 后名单多一项，被挡的跳转重开并接着填表。
  - 回答 deny：任务以 `reason: "site"` 失败。
- **回放**：`e2e/bridge-replay.e2e.test.ts` 的 site 场景改成先等 site 阶段、错的主机回答被拒、再 deny；宿主归一化仍为 page_error。
- **单元**：`bridge-network-guard.test.ts`（规则形状）、`task-sites.test.ts`、`bridge-gate.test.ts`（off-list 写 / beacon / ping 只记录，main_frame 转提问，`sitesChanged` 重装和重开，名单内被挡仍停）、`bridge-client.test.ts`（名单只增不停任务、缩小仍停、answerSite）、`bridge-view.test.ts`、`actuator-replay.test.ts`。
- **截图**：`scripts/shots-act.mjs` 加 `side-act-{320,400}-site`，浅色深色溢出检查通过。
- **没验的**：真实站点上第三方脚本很多的页面；跨域 iframe 里的名单外写（DNR 兜底挡住，记录类型为 sub_frame 内的请求类型）。

## 页面发起的上传（2026-12-09）

- **e2e**：`e2e/bridge-xhr.e2e.test.ts` 的 upload：XHR 用 FormData 带一个文件（补发的 upload 事件依次是 loadstart、progress、load、loadend，progress 的 loaded 等于 total）、fetch FormData、带文件的原生表单 `requestSubmit`，三种都经判定后发出，服务端收到文件内容，判定拿到的正文只有“[文件 a.txt · 5 字节 · text/plain]”且 `bodyTruncated`。“XHR 无法保留的语义”用例去掉了 upload。
- **单元**：`upload-summary.test.ts`（摘要、`gateBody`、总量估算）、`upload-source.test.ts`（地址只认 `/api/browser/bridge/files/`、令牌、大小核对、取过 / 过期）；omem `test/browser-files.test.ts`（一次性、绑定浏览器、过期、上限、路由鉴权）。
- **没验的**：执行器的上传步骤（另一批）接上之后的整条链路；大文件（接近 20 MB）经 poll 外的下载在真实网络上的耗时。

## CDP 开着时的助手任务（2026-12-09）

- **e2e**：`e2e/bridge.e2e.test.ts`：CDP 开着点 `#allow`，判定记录里 `/write/allow` 只有一条、站点只收到一次；点了发 beacon 的按钮，判定记录里有 `/write/beacon-cdp`、站点收到、`blocked` 为空；同时换令牌和开 CDP 后 read 任务成功。`bridge-delayed-write` 的 cdp 场景（审批后、透传前开 CDP）照旧停下且没有写入。Mock（`mock-*`、`panel-mock`）和模拟器 e2e 在改了 Fetch 拦截的恢复逻辑后照过。
- **单元**：`bridge-gate.test.ts` 的网络层（无任务放行、钩子批准过的放一次、beacon 判定、名单外拦下记 blocked、被拒让任务停、`networkLost`、结束时 unwatch）。
- **没验的**：真机上在调试提示条点“取消”；DevTools 开着时和扩展同时连同一个标签页；跨进程 iframe（OOPIF）里的写只在模拟器开着时有子 session，平时不经网络层（仍有页面钩子）。

## 合并执行器后：上传全链路和 CDP 可信输入（2026-12-09）

- **e2e**：`e2e/bridge.e2e.test.ts`：假 omem 按 `browser-files.ts` 的样子发一次性地址，上传步骤带通道令牌和浏览器 id 取到文件、放进 `input[type=file]`，页面读到文件名和内容；同一地址再用报“已经取过或过期”。CDP 开着时点击和填写在页面上的事件 isTrusted 为真，填写的值正确。点了去名单外站点的链接仍转成站点提问（新的框架枚举报“主框架注入失败（框架加载失败）”时同样重试）。
- **单元**：`cdp-input.test.ts`（事件顺序、路径、按键解析）；扩展全量单元 907 条通过。
- **没验的**：可信拖拽在真实拖放组件上的效果；可信点击直接点中文件输入框时 `Page.fileChooserOpened` 的提示；子框架里仍是合成事件。
