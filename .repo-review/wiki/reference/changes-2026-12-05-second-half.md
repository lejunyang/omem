---
title: 2026-12-05 的较早变化（续）
summary: 从最近变化页移出的 12 月 5 日记录，正文保持原样。
kind: reference
updated: 2026-12-06
---

## 数据库通用化先清点 SQL，数量只减不增（2026-12-05）

- **改了什么**：新增 TypeScript AST 清点工具，汇总 5,332 个 SQL 调用点、任务对象或迁移项（静态 4,743、动态 589），支持逐条 JSON 导出。SQL 参数沿转发函数追到调用方，含快照的嵌入脚本；共 10 处连接，`db.ts` 外直接 prepare 154、exec 43。
- **基线**：连接、直接调用、动态 SQL 和每种 SQLite 写法分别限量；增长报类别和新增文件，减少只提示下调，`--update-baseline` 可更新。业务 SQL、数据库运行方式和网页保持原行为。
- **从哪读起**：`docs/v2/sql-inventory.md` 的口径和汇总，`scripts/sql-inventory.ts` 的识别常量及 AST 入口，`scripts/sql-baseline.json` 和 `test/sql-inventory.test.ts`。后续入口收拢及方言层的估计更新在 `docs/v2/external-services.md`。

## 换 AI 的命令不再把链接和任务当成模型名；设置里加了命令页（2026-12-05）

- **改了什么**：`/agy neon <链接> 任务` 以前把“neon <链接>”整段当模型名，回“找不到模型”；`/gemini-4-neon …` 被当成 `/gemini` 加模型“-4-neon …”。现在只有第一行里中文和链接之前的词能当模型，取其中能对上模型的最长一段，强度可以跟在后面，剩下的是任务；都对不上时照旧报“找不到模型”（英文任务照旧写在下一行）。后端名后面紧跟 `-`、`_`、`.` 时不算这个后端；整串模型 id、显示名或换了顺序的词（`gemini-neon-4`、`neon 4`）都能找到模型和它的后端；字母和数字连写时拆成两个词（`/neon4`、`/4neon`）。
- **命令页**：设置 → 系统 → 命令（`GET /api/commands`，谁都能看）列出内置命令、各后端的命令名、别名和模型、AI 组、私聊指令；可加删后端别名。新增“我的命令” `commands.shortcuts`（`{ name, text, description? }`，设置区域 ai）：`/名字 后面的话` 在 `receive` 里先换成 `text 后面的话`，只展开一次，访客、旁听、卡片回答和材料不展开；保存时 `validateCommandNames` 和命令、后端、组名查重。
- **匹配方式可调**：`commands.match.bareModel`（off / exact / words / prefix，默认 prefix）管只写模型名时认得多宽，words 及以上要求每个纯字母的词至少 3 个字母（`/g1` 不认，`/agy g1` 照常）；`commands.match.typo` 关掉拼写纠正；`commands.prefer` 给几个后端同认的命令名或模型指定后端（排在自动顺序之前，选了就不再提示“还有…”），保存时检查后端存在。`commandConflicts` 算出这些词给命令页，同一程序的 ACP 和命令行版算一个。
- **从哪读起**：`src/agents/ai-spec.ts` 的 `argumentsOf`、`modelOwner`、`sameWords`、`commandConflicts`；`src/agents/commands.ts` 的 `expandShortcut`、`builtinCommands`；`web/src/views/settings/Commands.vue`；`test/ai-spec.test.ts`。

## Pair 第一期：帮查遗漏的材料（2026-12-05）

- **行为**：默认关闭。普通回答旁并行运行只读帮查，继承工作轮身份和范围，提醒经现有递话通道送达。先发后补档有变化才补一句；查完再发档在时限内核对，失败仍发原回答。
- **记录与展示**：本机 `pair_notes` 留九十天，回填打开、引用和改答；回答 meta 与飞书末尾小字带提醒数。本人统计接口 `/api/insights/pairing` 汇总状态占比、采纳率、等待时间与用量。网页设置卡和数据区待接入。
- **从哪读起**：`docs/v2/pairing.md`、`src/agents/pair-scout.ts`、`pair-notes.ts`、`src/insights/pairing.ts`。`test/pair-scout*.test.ts` 使用假 ACP 验证并发、身份、两种发法和统计；真实模型验收办法写在设计文档。

## 记忆也记团队的经验（2026-12-05）

- **改了什么**：“怎么写记忆”的第一问从“这和本人有关吗”改成“这对本人或这个团队以后有用吗”。本人的事照旧；群里同事之间问出来、查出来的结论（原因和机制、系统的行为与限制、谁负责什么、踩过的坑怎么绕），和本人无关也记，记在材料所在的空间。公共通知、一次性的进度、某一张工单的经过、闲聊仍然不记。
- **从哪读起**：`roles/_common.md` 的“怎么写记忆”（`skills/omem/references/memory.md` 里是同一段），`roles/ingest.md` 第 2 步，`roles/memory-reviewer.md`（“和本人无关”不再是撤回的理由）。写入前的确定性检查 `src/memory/quality.ts` 没动。
- **没验**：没有用真实模型跑过；上线后看团队空间里新记忆的数量和复核的撤回比例。

## 跟进说“等本人决定”却没带问题的报告拒收（2026-12-05）

- **出过的事**：一件研究的跟进在报告的 decisions 里写“已请本人选择”，状态写 `needs-owner`，`askOwner` 却是空的。交办里那一项一直停在等跟进，本人没有收到任何问题卡，后面几轮报告还写着“等本人答复”。
- **改了什么**：`submitSupervisorReport` 收到 `needs-owner` 且 `askOwner` 为空的报告时，查这件长任务各交办里还在等跟进的修改项问题（`code_tasks.state='assistant'`，`supervisor.ts` 的 `waitingTaskQuestions`）；有既没在本人的问题卡上、这一轮也没答的，就拒收，报错里列出编号和 `questionId`，说明要本人定的写进 `askOwner`、能答的写 `answers`、只是等已发出的卡时状态不要写 `needs-owner`。角色说明加了一句“本人只看得到 askOwner 里的问题”。
- **没管的**：报告带着别的问题、却漏了这一个的情况不拦（跟进可以有意先压着一个下游问题）。
- **从哪读起**：`src/agents/supervisor-report.ts` 的 `submitSupervisorReport`，`roles/supervisor.md`，`test/supervisor-code.test.ts`。

## GitHub 失败日志的摘要不再花在运行器的输出上（2026-12-05）

- **改了什么**：`github_run logs="failed"` 和推送后盯 CI 的失败摘要，原来有一半以上是步骤开头的 `env:` 变量表和出错之后的收尾清理（恢复缓存、清 git 配置）。现在 `env:` 块收成一行“env: …（N 个变量）”，最后一个 `##[error]` 之后从“Post job cleanup.”起的内容不要；收尾步骤自己失败时它的报错在后面，照常保留。
- **从哪读起**：`plugins/github/ci.ts` 的 `dropRunnerNoise`（`logExcerpt` 和 `actions.ts` 的 `cutLog` 都先过它），`test/github-ci-provider.test.ts`。

## 连平台的请求在网络不稳时多试两次（2026-12-05）

- **改了什么**：`authFetch`（登录换令牌、刷新、连接的 API 调用、插件的 `api.fetch` 都走它）原来只对“连接没建立”的几种错误重试一次。现在最多再试两次（隔 0.5 秒、1.5 秒）：TLS 握手完成前被重置的请求什么都没发出去，写请求也重发；读请求（GET / HEAD、没有请求体）在中途断开时重发；中途断开的写请求仍然不重发。调用方自己的超时不重试。
- **为什么**：GitHub 插件第一次连真实账号时，常驻服务器到 `api.github.com` 和日志存储的连接隔几次就在握手前被重置，`github_runs` 偶尔失败，`github_run logs="failed"` 的日志取不到。
- **从哪读起**：`src/auth/providers.ts` 的 `authFetch`，`test/auth-fetch.test.ts`。
