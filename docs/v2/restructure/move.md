# 第 2 期怎么搬一个模块

每一批只改位置和引用。源码放进 `src/<层>/<模块>/`，测试放进 `test/<层>/<模块>/`。一批一个提交，方便在途分支按同一份清单重跑。

## 已搬的范围

[搬迁清单](../../../scripts/restructure/batches.ts) 列出旧路径、目标路径和随模块走的测试。目录按前缀匹配，散在其他目录的文件单独列。

| 批次 | 新位置 | 包含 |
| --- | --- | --- |
| `memory` | `src/context/memory/` | 记忆、存量整理和做梦时的记忆合并 |
| `skills` | `src/context/skills/` | Agent 技能目录、个人技能、规则包、分享和晋升 |
| `profiles` | `src/context/profiles/` | Agent 档案及后台任务 |
| `studies` | `src/loops/studies/` | 研究、试验、研究简报和共用测试夹具 |
| `designs` | `src/loops/designs/` | 技术方案，原 `server/design-http.ts` 一起移到这里的 `http.ts` |
| `learn` | `src/loops/learn/` | 学习卡片和目标 |
| `insights` | `src/loops/insights/` | 运行统计、检索分析和报表类型 |
| `mocks` | `src/loops/mocks/` | Mock 集、站点、工具和模块清单 |

这些批次只调整已有文件。模块能否关闭仍以 `src/app/module-list.ts` 为准。工具上下文独立移到 `src/kernel/tools/context.ts`，浏览器和回放在各自的实现处补充可选字段。原先从 `src/agents/tools.ts` 取类型的代码仍可用。

## 在途分支怎么对齐

在仓库根目录操作。先提交手上的改动，确保要搬的文件和调用方已纳入 Git。分支上还没引入脚本时，先从搬迁分支取 `scripts/restructure/` 下的 `batches.ts`、`move-module.ts`、`rewrite-imports.ts`。

```sh
node scripts/restructure/move-module.ts --all --dry
node scripts/restructure/move-module.ts --all
node scripts/restructure/move-module.ts --all --check
```

- **只对齐一批**时，把 `--all` 换成批次名。脚本用 `git mv` 移动已跟踪文件，目标已有文件时会先报错。调用方的修改保留在工作区，检查 `git diff HEAD` 时能同时看到移动和改写。
- **复查**时，`--check` 不写文件。还有待移动的文件或待更新的路径时，它返回非零退出码。已经搬过的模块重新运行也会检查新加的调用方。
- **检查动态路径**时，留意运行时拼出的文件名、从当前目录读的资源和硬编码的路径表。脚本能改字面量导入、测试里的模块模拟和相对 `import.meta.url` 的资源。其他按路径取数的清单见 `move-module.ts` 的 `inventories`。

## 新增一批

1. 按 `scripts/structure-layers.ts` 核对归属，把移动规则加到 `batches.ts`。目录的两端都带尾斜杠。若目标目录会超过 25 个文件，先按职责分子目录。改注册方式和业务逻辑另提提交。
2. 先用批次名预览，再执行。查 `git diff HEAD`，确认测试夹具、原生 Node 入口、网页类型引用和 SQL 清单都已指向新位置。整目录搬完后，删掉对应的旧分层规则。
3. 运行 `node scripts/structure-layers.ts` 和 `node scripts/structure-inventory.ts`。核实下降项，再用对应脚本的 `--update-baseline` 下调。对照 SQL 计数，若行号或顺序变化，用 `node scripts/sql-pg-schema.ts` 重建并核对来源。
4. 跑模块测试、`test/structure/`、`test/esm.test.ts` 和 `pnpm run check`。检查暂存区后提交。同步现行文档里的路径，保留历史盘点当时的文件名和行号。
