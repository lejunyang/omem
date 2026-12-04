# 验证记录

## 2026-12-05 模型与清单

- **规则和迁移**：`cd chrome && node node_modules/vitest/vitest.mjs run src/shared/tab-tidy.test.ts --maxWorkers=2`：1 文件、7 项通过，0 失败、0 跳过。
- **完整检查**：`cd chrome && npm run check`：类型、97 文件 / 731 项单测、构建通过，0 失败、0 跳过。
- **命令差异**：pnpm 11 拒绝把软链接的 `node_modules` 当任务状态目录。依赖沿用主目录软链接，检查先用同一 package script 的 npm 入口运行。

## 2026-12-05 应用与恢复

- **应用和恢复**：`cd chrome && node node_modules/vitest/vitest.mjs run src/background/tab-tidy-apply.test.ts --maxWorkers=2`：1 文件、13 项通过，0 失败、0 跳过。覆盖四种跳过、API 失败、写入顺序、写失败不关闭、空窗口保留、跨窗口分组、撤销、组管理、上限和自动收起。
- **类型**：`cd chrome && npm run typecheck` 通过。

- **执行前复查**：`cd chrome && node node_modules/vitest/vitest.mjs run src/background/tab-tidy-apply.test.ts --maxWorkers=2`：1 文件、14 项通过，0 失败、0 跳过。导航尚在 pendingUrl 时跳过；自动收起在执行前再次排除新分组。
