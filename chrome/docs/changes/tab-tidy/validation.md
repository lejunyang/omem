# 验证记录

## 2026-12-27 站点名单为空时的标签页权限

- `tab-tidy.e2e.test.ts` 的通道提案用例在真实扩展上打开「允许助手查看全部标签页」，本地假服务收到空站点名单的登记。管理页会说明助手能看清单、提整理方案。关掉开关后提示随之更新。没有点击「应用」时，网页数量不变。
- `pnpm --filter omem-chrome run check` 的类型、124 个文件的 955 项单测和构建通过。浏览器测试驱动另过 TypeScript 检查。
- `scripts/shots.mjs --only=admin-sites` 检查有站点时的管理页，另用独立资料检查空名单下标签页权限开、关两种状态。1440 和 390 宽、浅色和深色共 12 张截图逐张查看，均无溢出。

## 2026-12-05 T20 界面

- **单元**：新增 `src/sidepanel/tabs-view.test.ts`（快捷按钮的数、三块的行、默认不勾、摘要、selection、失败原因、日期、闲置天数输入）和 `use-tabs.test.ts`（规则方案应用只发勾中的、没权限先在点击里请求且拒绝后照样应用、助手方案带 proposalId 和不用了、发问失败原因与取消）：2 文件 17 项通过。
- **扩展检查**：`vue-tsc --noEmit`、`vitest run`（104 文件 / 828 项）、`vite build` + `build-inject.mjs` 通过（这台机器的 pnpm 垫片拒绝未信任的 osdk.toml，命令按 `check` 脚本的三步分别跑）。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tabs-ui.e2e.test.ts e2e/tab-tidy.e2e.test.ts`：2 文件、15 项通过。`tabs-ui` 在真实扩展上点：「重复的」出方案、取消勾选时摘要全 0 且「应用」不能点、应用后真的关掉一页并记进最近关掉的、撤销打开回来、「让助手整理」带附话且导航角标 1、popup 那一行的蓝点、「不用了」后角标消失、管理页开关写进后台设置；除了应用和撤销，各步标签页数不变。
- **整套 e2e**：`node chrome/scripts/run-e2e.mjs`：40 文件、123 项，第一遍 8 项失败。其中 7 项（admin、bridge-real、diagnostic-panel、mock-sets ×2、omem-demo、omem-send）都卡在真实 omem 的登录确认页找不到「允许」：worktree 里没有 `web/dist`；给它接上主检出的 `web/dist` 后这 7 个文件重跑，6 个通过。剩下 `mock-ui` 的侧边栏用例在等 409 冲突提示时超时，单独连跑：失败 2 次后通过 3 次，改动前的提交上跑 1 次通过；按偶发记，没改它。
- **截图**：`scripts/shots-tabs.mjs`（`shots.mjs --only=side-tabs,popup-tabs,admin-tabs`，浅色、深色各一遍）：侧边栏 320 / 400 宽的空的、重复的、等助手、助手的方案（顶部、底部）、应用结果、两个列表，popup 入口，管理页 1440 / 390，溢出检查严格，全部通过。
- **没验的**：真实的「标签页分组」权限弹窗（e2e 和截图都预先给了权限）；日常 Chrome 的侧边栏面板里（e2e 和截图都把 `sidepanel.html` 当普通标签页打开）；助手在对话里提方案后侧边栏自己切到「标签页」页；真实 omem 的 `tab-organizer` 出方案。

## 2026-12-05 T19 撤销只恢复剩余记录

- **行为**：关闭页保存独立记录，收起页只记真正关闭成功的组内位置。整组、单页打开和删除都消费对应资格；keep 保留列表副本也消费，改名保留。撤销只恢复尚在列表且仍有资格的项，同址条目各自计数。
- **相关单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts src/background/tab-tidy-history.test.ts src/background/tab-tidy-service.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T19/撤销消费单元.json"`：3 文件、66 项通过，0 失败、0 跳过。覆盖整组、单页、keep、删除、混合动作、位置移动、改名、旧形状、归档后关闭失败，以及删除和打开后的列表写失败。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check > "$OMEM_ARTIFACTS/T19/扩展检查.log" 2>&1`：类型、102 文件 / 811 项单元、构建通过，0 失败、0 跳过。
- **根类型**：`npm run typecheck`：通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T19/根目录指定回归.json"`：6 文件、77 项通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T19/标签页端到端.json" > "$OMEM_ARTIFACTS/T19/标签页端到端.log" 2>&1`：1 文件、14 项通过，0 失败、0 跳过，91.32 秒。单独运行；默认整组打开后再撤销，标签页编号保持原值；keep 整组打开后撤销打开数为零，列表仍保留三页副本，原分组名和颜色恢复。
- **存储与界面**：仅修改 session 的 lastApply 私有形状，新增 closedTabs 与 stashedTabs 引用，原 tabs 混合记录在读取时归一化，不写回。消息、原因码、共用契约和发布权限沿用原值；界面继续用 stash:open/remove 与 undo。完整表在 design.md。
- **验证范围**：整套 e2e、根全量测试、日常 Chrome 界面和 Windows 真机未跑，按修改项验证相关文件。T16 恢复途中关页的行为保持原状态。旧 session 记录没有升级前 keep 打开的消费历史，无法补认该历史。

## 2026-12-05 T18 恢复时保护当前页

- **当前页保护**：等待的每次读取和调用休眠前都检查 active；用户点开新页后保持加载。休眠调用被 Chrome 拒绝时沿用原 id，继续打开后续页及恢复分组；成功时使用返回 id。
- **相关单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts src/shared/tab-tidy-restored.test.ts --maxWorkers=2`：2 文件、38 项通过，0 失败、0 跳过。新增等待中激活、休眠前激活、休眠拒绝仍继续恢复分组三项。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、101 文件 / 792 项单元、构建通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts`：1 文件、14 项通过，0 失败、0 跳过。新增场景在第二页地址已提交、标题尚未到时激活，完成恢复后该页仍为当前、加载完成且未休眠，其余十张后台页休眠，十二张页的组名恢复。T17 编码地址恢复和撤销回归同样通过。
- **根类型**：`npm run typecheck`：通过。根目录指定六文件回归由同轮 T17 验证，77 项通过；T18 只改扩展恢复、相关用例和开发记录，根目录源码沿用原值。
- **复现**：修复前 `pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts -t '恢复时在|休眠被拒绝' --maxWorkers=2`：3 项失败，29 项未选中。日志与 JSON 留在 T18 产物，最终相关文件全量重跑通过。
- **交付资料**：T18 产物包含最终日志与 JSON、修复前复现，以及消息、存储和原因码的完整接口说明。
- **验证范围**：隔离无头 Chromium、假 omem、本地流式网页。整套 e2e、根全量测试、日常 Chrome 界面和 Windows 真机未跑；按交办只跑相关 e2e。没有扩大恢复途中关页与重试的处理。

## 2026-12-05 T17 编码地址与标题记录

- **恢复行为**：地址已提交，且加载完成或标题等于保存的标题时提前休眠；否则共用每页五秒期限。期限到但地址未提交时继续加载。加载中的标题不按网址格式判断。
- **记录保底**：休眠页的标题元数据留在 `omem.tabs.restoredTitles`，只在扩展 session 内。再次收起或关闭同址休眠页时保留记录标题，已唤醒或换地址时用当前标题。这不设置 Chrome 标签栏标题。
- **相关单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts src/shared/tab-tidy-restored.test.ts --maxWorkers=2`：2 文件、35 项通过，0 失败、0 跳过。包含中文查询、中文路径、空格、共用期限、超时后再收起，以及新键坏值不回写和数字键迁移。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、101 文件 / 789 项单元、构建通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts`：1 文件、13 项通过，0 失败、0 跳过。新增编码中文查询、中文路径和空格的流式标题恢复及撤销；直接核对十一张休眠页的 Chrome 标题，再不激活就重新收起，核对标题、地址和分组。
- **根类型**：`npm run typecheck`：通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2`：6 文件、77 项通过，0 失败、0 跳过。与 e2e 分开运行。
- **产物**：上述命令的日志与单元、根回归、端到端 JSON 报告在交单中按 T17 保存。
- **验证范围**：隔离无头 Chromium、假 omem 和本地流式网页。整套 e2e、根目录全量测试、日常 Chrome 界面和 Windows 真机未跑；本项按交办只跑相关 e2e 文件。公开契约、界面消息、原因码和权限沿用原值。

## 2026-12-05 T15 流式标题保留

- **恢复行为**：超过十页时，地址提交后继续等页面加载完成或标题不再是网址。地址和标题共用每页五秒期限；标题超时但地址已提交时休眠，地址尚未提交时继续加载。打开收起组和撤销共用此入口。
- **单元覆盖**：应用恢复文件 25 项通过，包含完整网址、省略协议的网址、空标题、加载完成四种情况，以及地址在第 4.5 秒提交后仍在第 5 秒休眠。由下面的扩展检查验证。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check > "$OMEM_ARTIFACTS/T15/扩展检查.log" 2>&1`：类型、100 文件 / 779 项单元、构建通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T15/标签页端到端.json" > "$OMEM_ARTIFACTS/T15/标签页端到端.log" 2>&1`：1 文件、11 项通过，0 失败、0 跳过。先发页面首段、150ms 后发标题；覆盖十二页无分组、有分组恢复和撤销，十一页休眠后的标题正确。不激活就再次收起，标题、完整地址和已有组名颜色保留。
- **根类型**：`npm run typecheck > "$OMEM_ARTIFACTS/T15/根目录类型检查.log" 2>&1`：通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T15/根目录指定回归.json" > "$OMEM_ARTIFACTS/T15/根目录指定回归.log" 2>&1`：6 文件、77 项通过，0 失败、0 跳过。与 e2e 分开运行。
- **复现与初验**：修复前新增五项单元全部失败（其余 20 项未选中），两项流式标题 e2e 全部失败（其余 9 项未选中），断言记录了休眠页的网址标题。修复后的单元初验 24 项通过、1 项失败：断言取到夹具里原有的同地址页，限定休眠页后由扩展检查全部通过。原始日志与报告随 T15 留档。
- **验证范围**：使用隔离的无头 Chromium 和假 omem；日常 Chrome 界面、Windows 真机、根目录全量测试及整套 e2e 本轮未跑。按任务只跑相关 e2e 文件。消息、存储、原因码、共用契约和发布权限形状沿用原值，无需界面适配。

## 2026-12-05 T14 提交消息脱敏

- **消息修正**：T12 改为 `0e6940ddc`，T13 改为 `074c2d2fa`；只删除内部自动署名，保留原来的 `Omem-Task: T12`、`Omem-Task: T13`。随后合并提交改为 `264ff419d`，第二父提交保持原值。
- **内容核对**：`git diff --exit-code 924a85064 264ff419d` 通过；逐个对比三个新旧提交的文件树、头部和消息，只有两行署名与后续父指针变化。其他可达提交和 `origin/main` 引用保持原值。
- **提交检查**：提交前检查 `git diff --cached`；提交和重写提交后，逐个运行 `git show -s --format=%B <提交>` 与 `git show -s --format='%(trailers)' <提交>`。发现内部自动署名时先清理，再重复核对，保留任务标记。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、100 文件 / 774 项单元、构建通过，0 失败、0 跳过。
- **根类型**：`npm run typecheck` 通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T14/根目录指定回归.json"`：6 文件、77 项通过，0 失败、0 跳过。
- **验证范围**：本项只修正提交消息并补齐交付检查约定，浏览器运行行为沿用 T12、T13；e2e 未重跑，行为验证见对应记录。已有主干提交的署名保留，历史清理由维护者决定。

## 2026-12-05 T13 分组保留窗口归属

- **应用**：候选标签页最终核对后按最新 windowId 分批，tabs.group 显式传 createProperties.windowId。页面拖到另一个窗口后按新窗口建组；无元数据权限时的无名组同样指定窗口。
- **恢复**：首个新标签页打开后锁定窗口，后续打开和恢复分组都指定它。地址、分组和窗口不随当前窗口变化而搬走。
- **相关单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts src/background/tab-tidy-auto.test.ts src/background/tab-tidy-service.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/标签页相关单元.json" > "$OMEM_ARTIFACTS/T13/标签页相关单元.log" 2>&1`：3 文件、39 项通过，0 失败、0 跳过。含跨窗口参数、最终核对时移动页面、原窗口和新窗口恢复，以及 T12 地址提交回归。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、100 文件 / 774 项单元、构建通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/标签页端到端-最终.json" > "$OMEM_ARTIFACTS/T13/标签页端到端-最终.log" 2>&1`：1 文件、9 项通过，0 失败、0 跳过。两个普通窗口各两页，按站点分组后每页窗口保持原值，各有一组；十二页恢复途中新建有焦点的窗口，全部地址和分组仍留在首个新页锁定的窗口。T12 无分组、有分组恢复和撤销的逐页唤醒回归也通过。
- **测试校正**：初次完整文件为 8 通过、1 失败；随后三次 `-t '恢复途中切换窗口'` 专项各 1 失败、8 未选中。测试应以首个新页的窗口为准；无头 Chromium 用新建有焦点的窗口模拟切换，窗口用例只核对地址和归属，逐页唤醒由独立恢复用例覆盖。校正后完整文件 9 项通过。四次历史失败日志和 JSON 随 T13 留档。
- **根类型**：`npm run typecheck > "$OMEM_ARTIFACTS/T13/根目录类型检查.log" 2>&1`：通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T13/根目录指定回归.json" > "$OMEM_ARTIFACTS/T13/根目录指定回归.log" 2>&1`：6 文件、77 项通过，0 失败、0 跳过。与 e2e 分开运行。
- **验证范围**：本轮按任务只跑相关 e2e 文件，整套 e2e 和根目录全量测试未跑。日常 Chrome 界面和 Windows 真机未验；隔离无头 Chromium 使用假 omem。消息、存储、原因码、共用契约和发布权限均沿用原值。

## 2026-12-05 T12 大组恢复保留完整地址

- **恢复行为**：超过十页时，除第一个外轮询地址提交后才休眠；每页最多等待 5 秒，超时继续正常加载。分组使用 discard 返回的新 id；收起打开和撤销共用此入口。
- **单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-apply.test.ts --maxWorkers=2`：1 文件、17 项通过，0 失败、0 跳过。假 discard 替换 id，并丢弃未提交导航；覆盖延迟提交、超时不休眠、返回空值兼容和十二页撤销。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、100 文件 / 771 项单元、构建通过，0 失败、0 跳过。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T12/标签页端到端.json" > "$OMEM_ARTIFACTS/T12/标签页端到端.log" 2>&1`：1 文件、7 项通过，0 失败、0 跳过。用延迟 300ms 的本地网页分别恢复十二页无分组、有分组的收起组，并撤销十二页收起；逐页核对地址、休眠状态和激活后原地址。有分组的同时核对组名恢复。
- **验证边界**：本项使用隔离的无头 Chromium 和假 omem。日常 Chrome 界面、Windows 真机及整套 e2e 本轮未验。消息、存储、共用契约和权限形状均沿用原值。

## 2026-12-05 模型与清单

- **规则和迁移**：`cd chrome && node node_modules/vitest/vitest.mjs run src/shared/tab-tidy.test.ts --maxWorkers=2`：1 文件、7 项通过，0 失败、0 跳过。
- **完整检查**：`cd chrome && npm run check`：类型、97 文件 / 731 项单测、构建通过，0 失败、0 跳过。
- **命令差异**：pnpm 11 拒绝把软链接的 `node_modules` 当任务状态目录。依赖沿用主目录软链接，检查先用同一 package script 的 npm 入口运行。

## 2026-12-05 应用与恢复

- **应用和恢复**：`cd chrome && node node_modules/vitest/vitest.mjs run src/background/tab-tidy-apply.test.ts --maxWorkers=2`：1 文件、13 项通过，0 失败、0 跳过。覆盖四种跳过、API 失败、写入顺序、写失败不关闭、空窗口保留、跨窗口分组、撤销、组管理、上限和自动收起。
- **类型**：`cd chrome && npm run typecheck` 通过。

- **执行前复查**：`cd chrome && node node_modules/vitest/vitest.mjs run src/background/tab-tidy-apply.test.ts --maxWorkers=2`：1 文件、14 项通过，0 失败、0 跳过。导航尚在 pendingUrl 时跳过；自动收起在执行前再次排除新分组。

## 2026-12-05 通道、消息和权限

- **相关单元**：`cd chrome && node node_modules/vitest/vitest.mjs run src/background/tab-tidy-service.test.ts src/background/tab-tidy-apply.test.ts src/shared/tab-tidy.test.ts --maxWorkers=2`：3 文件、34 项通过，0 失败、0 跳过。含开关拒绝、CDP 拒绝、只提方案、pending、替换、本人应用、消息来源限制、侧边栏只换页、发问原因码及键序兼容。
- **扩展完整检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、99 文件 / 759 项单测、构建通过，0 失败、0 跳过。
- **依赖复用**：工作区依赖逐项软链接到主目录，node_modules 容器目录留在本地，供 pnpm 11 写任务状态。verify-deps-before-run=false 避免脚本前重装共享依赖，源码和项目配置不变。
- **契约**：共用文件只追加可选 skipped 和 warnings。发布 manifest 必需权限不变；tabGroups 只列 optional_permissions。

## 2026-12-05 交付前检查

- **扩展**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、99 文件 / 760 项单测、构建通过，0 失败、0 跳过。
- **根类型**：`npm run typecheck` 通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/根目录指定回归.json"`：6 文件、77 项通过，0 失败、0 跳过。
- **整理 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts`：1 文件、4 项通过，0 失败、0 跳过。本地重复关闭与找回、整组收起恢复名称和颜色、假 omem 的方案应用、通道提案不执行及 pending。
- **真实边界**：日常有界面的 Chrome、可选权限弹窗、Windows 真机、真实 omem 的新接口联调未验；e2e 用隔离的无头 Chromium、虚构网页、假 omem 和 fake ACP。

## 2026-12-05 最终边界与测试隔离

- **相关单元**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/shared/tab-tidy.test.ts src/background/tab-tidy-apply.test.ts src/background/tab-tidy-service.test.ts src/background/bridge-client.test.ts src/background/bridge-service.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/标签页与通道单元.json"`：5 文件、66 项通过，0 失败、0 跳过。
- **完整检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、99 文件 / 765 项单测、构建通过，0 失败、0 跳过。
- **自动收起**：先从全部普通窗口筛出闲置且未受保护、未分组的页，再应用 300 页上限，避免新近访问的页挤掉真正闲置的页；超额留在浏览器等待后续每日收起。
- **取消**：读取清单期间取消，在交回前再次检查；发问的网络阶段结束后，取消返回 false，方案继续通过串行队列提交。
- **隔离修正前**：整套 e2e 39 文件，108 项通过、4 项失败、0 跳过。四项 Mock 试用的无写入断言收到 `/api/browser/bridge/hello`；用例共用了浏览器资料目录，继承了其他用例的通道授权。
- **相关 e2e**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts e2e/mock-trial.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/标签页和试用端到端.json"`：2 文件、8 项通过，0 失败、0 跳过。Mock 试用改用现有独立资料目录入口，保留原有无写入断言。

## 2026-12-05 完整回归结果

- **完整 e2e**：`node chrome/scripts/run-e2e.mjs --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T4/扩展完整端到端-最终.json" > "$OMEM_ARTIFACTS/T4/扩展完整端到端-最终.log" 2>&1`：39 文件、112 项通过，0 失败、0 跳过，695.51 秒。单独运行，没有与其他测试并发。
- **标签页用例**：完整回归中四项均通过：重复关闭和找回、整组恢复名称和颜色、假 omem 方案核对后由 UI 消息应用、通道方案不执行且回 pending。
- **发布权限**：测试结束后 manifest 已还原；必需权限保持原值，只有可选 `tabGroups`。
- **范围**：按本项限定更新 `chrome/` 内的设计、任务和验收记录，以及指定隐私页；根状态表、验收和 Wiki 由合并后的整项整理同步。

## 2026-12-05 T11 保留每日执行时间

- **调度**：启用时先读同名 alarm，周期为 1440 分钟则保留原 scheduledTime；缺失或周期变化才创建，关闭时清除。安装和设置保存继续共用 configure。
- **调度回归**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false exec vitest run src/background/tab-tidy-auto.test.ts src/background/tab-tidy-apply.test.ts src/background/tab-tidy-service.test.ts --maxWorkers=2`：3 文件、34 项通过，0 失败、0 跳过。新增四项用假时钟和跨后台保留的 alarm，六小时后重新安装后台或保存地址详略，原截止时间不变且到时真实执行归档；另覆盖缺失、周期变化和关闭。
- **扩展检查**：`pnpm --filter omem-chrome --config.verify-deps-before-run=false run check`：类型、100 文件 / 769 项单测、构建通过，0 失败、0 跳过。
- **根类型**：`npm run typecheck` 通过。
- **根指定回归**：`npx vitest run test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T11/根指定回归.json"`：6 文件、77 项通过，0 失败、0 跳过。
- **浏览器回归**：`node chrome/scripts/run-e2e.mjs e2e/tab-tidy.e2e.test.ts --reporter=default --reporter=json --outputFile="$OMEM_ARTIFACTS/T11/标签页调度端到端.json"`：1 文件、5 项通过，0 失败、0 跳过。单独运行，新增用例用真实 Chrome alarms API 预置已有执行时间，保存普通设置后保持不变，缺失时补建、关闭后清除。
- **验证范围**：实际跨天关闭并重开浏览器未实测；跨后台重启和到期执行由假时钟覆盖。按修改项只跑相关浏览器文件，未重跑整套 e2e 和根全量测试。
