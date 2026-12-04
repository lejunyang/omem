# 验证记录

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
