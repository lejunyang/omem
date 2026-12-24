# 文档怎么写

写给用户的内容和各份文档的分工、排版、同步更新的细则。必须遵守的几条和脱敏红线在 `AGENTS.md`。

## 1. 各文档的定位与分工（严禁变成流水账堆砌）

- **`README.md`（仓库门面，保持克制精炼）**：
  - 定位是“适合工作场景和复杂个人事务的全面个人助理”。飞书只是接入的渠道之一，不拿它当定位。
  - 内容是：定位、亮点表、适合什么场景、很短的工作方式、快速开始与目录结构。
  - **亮点只挑用户能感受到的**：表格里每格分点写（`<ul><li>`），不写实现与原理，不写算法、分数、库名。
  - **不堆细枝末节**：配置步骤、开关、接口字段、命令全集放进 `site/` 或 `docs/v2/`，README 用链接指过去。
- **`site/`（VitePress 用户文档站）**分三块，各有自己的侧栏：

  | 分块 | 目录 | 放什么 |
  | --- | --- | --- |
  | 功能 | `guide/`、`features/` | 解决什么、怎么用、主路径、边界行为。页末用 `## 相关设置` 链过去 |
  | 设置 | `settings/` | 能设什么、默认值、什么时候改、在哪改。每页按“装好后通常要设的 / 常用调整 / 深度定制”排 |
  | 开发插件 | `features/plugin-dev.md`、`develop/` | 接入方照着就能写出插件；不用链到源码或 `docs/v2` 代替说明 |

  - **首页（`site/index.md`）与介绍页（`guide/what-is-omem.md`）**：按场景讲能帮什么，分点写，不写实现。
  - **功能页**：开篇两句话说清解决什么，紧跟代表性的 `<Shot>`，再按主次用编号二级标题展开。
  - **加设置项**时，在 `settings/` 对应页的表里加一行，功能页只在行为变了时改。
- **`docs/v2/*.md` 与 `.repo-review/wiki/`（内部设计与开发验收文档）**：
  - 数据库表结构、HTTP 接口请求体/响应体细节、分期实施过程、内部状态机边界与验收用例写在 `docs/v2/`（如 `architecture.md`、`status.md`、`acceptance.md`）和 `.repo-review/wiki/reference/changes-since-*.md` 中，不要原样照搬到面向普通用户的 `README.md` 和 `site/` 里。

## 2. 排版、结构与语言表达规范

- **拒绝大段文字堆砌**：
  - **单段不超过 4–5 行**：禁止写出十几行不换行的巨型自然段。一个段落只讲一件事，包含多个并列机制、档位或步骤时，果断拆成**短列表（Bullet List）**或**对比表格（Markdown Table）**。
  - **列表项加粗核心短语**：列表项开头用 `**加粗核心词**：具体说明` 的结构，让用户扫一眼就能抓住重点。
  - **有对比、分档或映射关系时优先用表格**：例如不同身份的职责对比、配置项的可选档位与默认行为、命令与作用对照等，一律用紧凑的表格呈现。
- **直白、自然、少 AI 腔的中文表达**：
  - 文档和生成内容用中文，直接、具体、口语化但准确，直接说“谁在什么时候做什么、结果是什么”，避免空洞的套话与抽象黑话。
  - 成稿符合 `.agents/skills/lieflat-less-ai-tone/SKILL.md` 的要求：不用“不是 A，而是 B”式假翻案腔，不用“一句话总结：”“核心在于：”等提示语冒号，不用超过十五字的长前置定语，不硬套宏大比喻。
- **截图组件统一规范**：
  - 文档站 `site/` 中插入 `site/public/screens/*.png` 下的截图时，统一使用 `<Shot src="截图名" caption="说明文字" />` 组件（VitePress 会自动带上 `base` 路径、边框阴影与点击放大），不要在 `site/` 中混用裸 `![](/screens/xxx.png)` 语法（在 GitHub Pages 非根路径部署下裸绝对路径会裂图）。
- **增量更新文档时的“融会贯通”原则**：
  - 当功能发生变化需要同步文档时，**找到该功能在对应页面中所属的逻辑小节或表格，将其自然融入现有结构**（或归入页面末尾的“补充说明”），**严禁把每次 commit 的改动说明像贴膏药一样一段段追加在文章开头或段落末尾**。
  - README 和文档站只介绍对用户可见的功能与使用方法，**不罗列普通 bug 修复**。仅恢复既有预期行为的修复记在开发文档、验收项或变更记录中。

## 3. 同步更新、配套包与截图

- **同名提交同步**：功能或使用方式实际变化时，在同一个提交里同步更新：`site/features/*.md` 或 `site/guide/*.md` 对应章节（只有大板块级变化才需动 `README.md`）、`docs/v2/status.md` 的实现状态表、`acceptance.md` 的验收项、`.repo-review/wiki/reference/changes-since-2026-10-13.md`；动了 omem 工具还要同步 `skills/omem/references/` 里对应的分组，动了网页设计约定同步 `.agents/skills/omem-design`。
- **Wiki 生成质量**：Wiki 按用户问题组织，不按文件逐个生成。写作要求在 `src/context/wiki/roles/wiki-writer.md`、`src/context/wiki/roles/distiller.md`，页面写法在内置技能 `skills/library/wiki-writing`；改写作质量优先改角色说明和这个技能，其次才改代码。
- **配套子包文档**：
  - VS Code 插件在 `vscode/`（`pnpm install && pnpm --filter omem-vscode run build`；`node test/run.mjs` 在真实 VS Code 里测）。它只调 HTTP API，宿主改了运行、评审、问答、交办的接口要一起看它；设计在 `docs/v2/adapters/ide.md`。
  - Chrome 扩展在 `chrome/`（`omem-chrome`，`pnpm --filter omem-chrome run check`，e2e 用 `run test:e2e`）：默认不连 `chrome.debugger`，扩展约定在 `chrome/AGENTS.md`。
  - 文档站在 `site/`（VitePress，`omem-docs`，`pnpm --filter omem-docs run dev`；推到 main 后由 `.github/workflows/docs.yml` 发布到 GitHub Pages）。主题沿用 `web/src/styles.css` 的 token（`site/.vitepress/theme/custom.css`）。
- **截图生成与更新**：`site/public/screens/*.png` 按功能命名，文档站和 README 共用。界面变了就重画对应的：`pnpm run build && node scripts/doc-screens.ts --only=<截图名,截图名>`。
  - **只改样式也算界面变了**：修了某页的布局或改了公共样式，同一个提交里重画用到它的截图，并打开图逐张看。修好了代码、图还是旧的，读者看到的仍是坏的。
  - 改了公共样式（`web/src/styles.css`、`web/src/ui/`）时整套重画。
  - 脚本使用虚构的演示数据（示例商城 · 退款改造），严禁换成本机或常驻服务器的真实数据截图。
