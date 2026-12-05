---
title: 2026-12-05 前半日的变化
summary: 从最近变更页归档的完整条目。
kind: reference
updated: 2026-12-05
---

## 整理标签页复用通用的受限运行参数（2026-12-05）

- **运行**：`src/remote/browser-tabs-plan.ts` 的 `runTabPlan` 用 `investigationTools: ["submit_tab_plan"]` 限定工具。`src/agents/runner.ts` 删除按整理角色名清空工具的分支，通用入口同时按只读处理，禁用浏览器资料目录、桌面工具和完全访问。
- **MCP**：保留整理角色不挂额外 MCP 的条件；本人给这个角色配置只读 MCP 时仍不挂载。必交工具沿用角色声明，方案接口、通道和共用契约不变。
- **验证入口**：`test/browser-tabs-plan.test.ts` 覆盖追加工具、完全访问和只读 MCP 配置下的限制，并用假 ACP 交方案；`test/prompt-budget.test.ts` 传相同的受限工具清单。

## 整理标签页：omem 这边的角色、接口和两个工具（2026-12-05）

- **做了什么**：`docs/v2/browser-extension.md` 第十节的第一步。扩展把全部标签页的清单交给 omem 出方案，或助手在对话里看清单、把方案放进侧边栏；只有本人在扩展里点应用才动标签页。扩展后台和界面还没做。
- **接口**：`POST /api/browser/tabs/plan`、`GET /api/browser/tabs/plan/:runId`，只给本人（`src/remote/browser-tabs-plan.ts`）。运行类型 `tab-plan`，排在 `tab-plan:<本人>` 队列，新请求取消旧的；审计 `browser.tabs.plan` 只记数量。
- **角色**：`tab-organizer`（`roles/tab-organizer.md`，“对话与代答”一组，用 `quickRoleAI` 选的便宜 AI），工具只有 `submit_tab_plan`、不挂额外 MCP。宿主把本人最近活动的 20 条进行中事项标题放进任务；方案由 `tabPlanProblems` 核对，两次不过以失败结束。
- **通道和工具**：能力 `bridge-v1:tabs`，任务 `tabs-overview`（结果上限 4 MB）和 `tabs-propose`（150 秒）。工具 `browser_tabs_overview` / `browser_tabs_propose`（分组 `browser`，`src/remote/browser-tabs-tools.ts`）只给本人对话里的主助手，配对设备不给；提议前要本轮看过同一台浏览器的清单，审计 `browser.tabs.propose` 只记数量。
- **测试**：`test/browser-tabs-plan.test.ts`、`test/browser-tabs-tools.test.ts`；`test/prompt-budget.test.ts` 加了新角色。

## 插件上报补齐指标敏感键与错误代码的回归（2026-12-05）

- **覆盖**：三级遮盖用例在 metrics 中加入带标记的 token、错误 code 和数值指标。所有级别都检查无密钥标记，错误事件的 code 原样保留；内容级工具参数中的 code 和 otp 继续遮盖。
- **从哪读**：`test/plugin-telemetry.test.ts` 的 `clips and redacts` 参数化用例，验收见 `docs/v2/acceptance.md` 的“字段与密钥”。

## 插件上报复用密钥集合与遮盖正则（2026-12-05）

- **变化**：开启上报后不再每条事件读 secrets 目录、解密全部连接。密钥集合与正则按 App 缓存 5 秒，事件仍逐条清洗；已知密钥按长度优先合成正则，一次匹配完成遮盖。
- **更新**：连接保存、刷新、删除和配置写盘使对应数据目录的缓存失效。直接改文件或环境变量由 TTL 更新，无额外定时器。
- **从哪读**：`src/plugins/telemetry-redact.ts`、`src/core/secret-revision.ts`、`src/auth/vault.ts`、`src/core/config.ts`。回归在 `test/plugin-telemetry-cache.test.ts`，用 100 个连接与 8 个文件验证连续 500 条事件只扫描一次，并覆盖到期和写入失效。

## 插件接收运行数据、内容和统一错误（2026-12-05）

- **能力**：新增 `api.telemetry`，按指标、概况、内容三级裁剪。运行状态、工具、上下文用量、排队、切换、错误、服务状态、审计、通知和提问都有统一入口；内容和成员运行也已接入。
- **授权**：`permissions.telemetry` 声明，`plugins.telemetry` 独立授权；旧六种事件继续用 `eventSpaces`。内容升级或扩类要确认，声明变宽要求信任复核；永久信任保留，但关闭上报授权并提醒。
- **投递**：持久事件沿用现有队列，支持无空间、无实体；尽力事件每订阅缓冲 5,000 条，批量投递、超时不并发，丢弃用下一批首条报告。隔离插件通过 IPC 收同一批。
- **错误**：本机 `incidents` 按 10 分钟窗口合并，保留 30 天、最多 20,000 行；保留原日志和通知，默认进程退出行为不变。服务设置查看者可读错误列表。
- **接口与口径**：插件列表给声明、授权、有效范围和内存计数；本人 PUT 独立授权，成员账号接口只给名字、级别、类别。上下文快照不冒充计费用量；工具标题只在内容级给。网页、OTLP 转换和示例插件另做。
- **从哪读**：`docs/v2/plugin-telemetry.md` 有最终字段表和边界；代码从 `src/core/incidents.ts`、`src/plugins/telemetry.ts`、`telemetry-runs.ts`、`telemetry-schema.ts`、`src/plugins/http.ts` 和 `packages/plugin-sdk/telemetry.ts` 读起。测试为 `test/plugin-telemetry*.test.ts`、`test/incidents.test.ts`，并回归原插件事件。

## 登录检查要求先验证账号时给出链接（2026-12-05）

- **现象**：在设置里重新登录 Antigravity 后仍显示没登录，下面只有半截 JSON 和一段链接。登录其实成功了，是 Google 的使用资格检查要求先在浏览器里验证账号，`agy -p /usage` 一直失败；原来只截输出最后 300 字，把原因截掉了。
- **现在**：`checkFailure`（`src/agents/accounts.ts`）取 JSON 回复的 `error` 字段，输出里的 https 链接单独存为 `verifyUrl`。“这台机器的登录”和“我的 AI 账号”显示提示、原因和可点的完整链接，处理完点“检查”；登录结束后的检查第一次发现时发通知（成员的发到他私聊）。成员卡片没登录时也能点“检查”。
- **测试**：`test/machine-login.test.ts` 的“a check that wants a link opened first”。

## 以前写的工作文件也核查一遍；核查批次放大、可以并排跑（2026-12-05）

- **工作文件**：上线时已有的工作文件每份一条线索（`distill_leads.kind = file`，kv `distill_file_leads_at` 记一次），新角色 `file-scout`（运行 `file-scout`）逐份对照现在的材料看过时没有、里面该留到口径条目、页面、记忆、技能的留了没有，带草稿提名，一份可以提几条；没什么要留的交 `settle_leads` 的新结论 `nothing`。之后新写的工作文件由写它的运行负责，不再排。
- **批次**：两种核查写在 `SCOUTS`：口径线索每批 20 条、工作文件每批 8 份，各每天最多 60 批，同时最多 3 个（AI 没有名额时不排）。
- **失败重来**：运行失败或取消时线索回到队列，不算“没结论”（新列 `failures`），失败 5 次才放下；运行完了却没给结论的仍是两次放下。给常报错但额度足的 AI 用。
- **整理能提名**：ingest 的工具去掉一个月只调用过一次的 `forget`，加上 `nominate_distill`，工具数仍在 30 个以内，全部直接列出。
- **测试**：`test/distill.test.ts` 的“核查以前写的工作文件”；`test/prompt-budget.test.ts` 重测了 ingest 和新角色。
