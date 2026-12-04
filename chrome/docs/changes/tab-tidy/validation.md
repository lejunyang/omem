# 验证记录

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
