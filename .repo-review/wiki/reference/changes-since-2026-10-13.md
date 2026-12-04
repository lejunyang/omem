---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-05
---

## 记忆查询按最终返回补齐检索记录（2026-12-05）

- **记录时机**：`recall(query)` 完成权限、回放视图、目录、标签、主题、档案过滤和截断后写一行 `search_log`，仅保留实际返回前十条及原命中的分数和途径。筛完为空也记一行，无查询的目录浏览不计检索。
- **使用统计**：先记命中再记打开，记忆归到这次召回；只用 recall 的回答进入记忆漏斗和首次命中表，旧记忆不再被列成从没搜到。查询使用 recall 的规范化结果，空间沿用该次查询范围。
- **从哪读起**：`src/agents/tools.ts` 的 recall；`test/search-log-recall.test.ts` 覆盖最终筛选、成员权限、前十排名、打开归属、空结果和失败隔离，假 ACP/MCP 覆盖引用回填与漏斗。

## 检索记录跟随调用者最终可见结果（2026-12-05）

- **记录时机**：从 `src/search/search.ts` 出口移到 `src/agents/tools.ts` 的 `search` 工具最终列表。成员能力过滤和 reader 补检索合并后，一次工具调用只记一行，隐藏的页面和记忆不进入 `search_log` 或 `search_seen`。
- **空间与排序**：记录实际返回前十条的顺序，空间数取主检索与 reader 补检索范围的并集。底层检索的运行诊断仍照常记录。
- **验证入口**：`test/search-log-members.test.ts` 覆盖权限过滤、reader 合并、返回条数限制和打开归属；`test/search-log.test.ts` 覆盖假 ACP/MCP 与记录失败隔离。

## 原件打开记录统一入口（2026-12-05）

- **打开归属**：`src/agents/tools.ts` 的 `read_source` 先生成借用群身份可见的正文，再经过唯一的 `recordSearchOpen` 调用。普通阅读记录；借用群身份仅在限定历史且请求区间返回了可见行时记录。
- **沿用的边界**：借用群身份的 `lines=null`（可读全部历史）、请求区间全被历史起点挡住、借用文档身份、重答和影子运行都不记录。
- **验证入口**：`test/search-log-source-read.test.ts` 通过成员上下文验证四种借用身份阅读；`test/search-log.test.ts` 覆盖普通原件、页面、记忆打开与引用回填。

## 回答类检索记录、知识使用漏斗与未打开候选（2026-12-05）

- **记录**：`search_log` 记回答类检索前十结果、打开和引用，按运行内存归属；失败只警告，小时清理30天前明细。`search_seen` 保留各引用的首次命中，两张表为本机表；页面补首次写成时间，旧页以迁移时更新时间起算。
- **统计**：`GET /api/insights/search-funnel` 按可见空间返回页面、有效记忆、口径工作文件的漏斗与最多50条旧知识清单；成员期间使用只计自己的检索。本人专用 `search-misses` 返回未打开次数、占比、整轮数和候选，结果经 `reply_outcomes.task_id` 对上回扫任务；`reply_tasks.run_id` 是回扫运行。
- **摘要与界面**：早上“学到了什么”加配置时区的昨日未打开占比和旧页面未搜到数量，缺数据省略。数据页已有字段保留，新增漏斗和指标；旧知识清单与候选界面待接。
- **从哪读起**：`src/search/search-log.ts`；检索出口 `src/search/search.ts`，打开 `src/agents/tools.ts`，回答提取 `src/sources/cites.ts` / `src/agents/threads.ts`，收尾 `src/agents/runs.ts`，统计 `src/insights/search-funnel.ts`，摘要 `src/insights/learning-digest.ts`。做法和返回结构见 `docs/v2/learning-loop.md` 的 B。
- **验证**：`test/search-log.test.ts` 用假的 ACP/MCP 跑搜索、打开和引用；`test/search-log-insights.test.ts` 验口径、权限、六万次检索的耗时；`test/search-log-digest.test.ts` 验本地昨日边界。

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

## 谁有上下文谁提名，提名带草稿；口径线索先核查（2026-12-04）

- **现象**：12-03 一天进来 670 条数据口径提名：回扫记下的每条查数记录、整理读到的每条定义都被宿主自动变成一条提名，只有一句话，写作角色得从头调查，否掉的近一半。回扫提的案例、经验也只有一句结论加几条运行，写作要重读对话。
- **提名带草稿**：`nominate_distill` 多了 `target`（要改的工作文件、页面、记忆或技能，宿主核对存在、可读，提名写进它所在的空间）和必填的 `detail`（草稿），多一类 `file`（工作文件）。已有口径条目的对象不填 `target` 会被拒，返回那份条目的 `src:`。同一份东西已有待写提名时，后来的草稿和依据并进去。
- **谁都能提**：主助手的工具多了 `group:distill`。回答时用到的页面、条目、工作文件、记忆或技能缺了东西或过时了，就提名（来源 `run`，一次运行最多 5 条），说明在 `_common.md` 的“发现缺的或过时的就提名”（回扫和核查不带这一节）。回扫只在一件确认或纠正了条目里没有的口径时才提 data，`queries` 只是记录。
- **口径线索核查**：整理的 `definition` 结果、改动前回扫记下的查数记录写进新表 `distill_leads`，由新角色 `distill-scout`（运行 `distill-scout`，归“日常整理”类，AI 单独设）每批 12 条、每天最多 16 批核查：对照已有条目，读那次运行和原文深查，值得写的带草稿提名（`leads`），其余用新工具 `settle_leads` 交 covered / not_definition / unclear。没给结论的再等一次，两次都没有就放下。第一次巡检时，宿主以前逐条做的、还没进批的数据提名删掉，退回线索。
- **写作复核**：写作任务里每条提名带“要改的”和“提名的一方写的草稿”，说明改成复核草稿、对照依据和目标现在的内容定稿，不从头调查。多一个“工作文件”批次。
- **看得到**：“学到了什么”多一行核查了多少条线索、各是什么结论、还剩多少；存量“以前的查数记录”开始后显示的是待核查的线索数。
- **测试**：`test/distill.test.ts` 的“查数记录和整理读到的定义先进核查线索…”“核查没给结论的线索再等一次…”“日常运行发现缺的或过时的就提名”；`test/prompt-budget.test.ts` 重测了主助手、回扫和新角色。

## 原件目录树按目录列出工作文件（2026-12-04）

- **现象**：`work/数据/口径/<系统>/<对象>.md`、`work/数据/查数/…`、`work/weekly/…` 这些放在目录里的工作文件，在原件页左侧目录树里只挂在“工作文件 → 某月”下，找不到“数据 → 口径”这样的目录；只有 `work/关注/…` 有自己的目录链。
- **改法**：`src/sources/catalog.ts` 里路径带目录的工作文件挂成 `kind:work` → `work-dir:<a>` → `work-dir:<a/b>` → 文件；目录排在月份前面，目录里的文件按文件名排。直接在 `work/` 下的仍按月份放；`work/关注/…` 照旧是顶层的 `work-dir:关注`。目录节点和别的目录一样能设关注程度、计数。
- **过程记录**：`数据/查数/` 等过程记录定为“忽略”，网页的目录树把它们收在“已忽略”里，那里按同样的目录层级排；给 Agent 的目录树（`list_sources`）照常列出。
- **旧的目录定级**：以前设在 `kind:work:<月>` 上的关注程度不再管到已移进目录的文件。
- **测试**：`test/source-catalog.test.ts` 的 “files work files by their folders under 工作文件…”。

## 确认交办时推送不再卡住服务（2026-12-04）

- **现象**：确认编码交办（`POST /api/runs/:id/apply`）时，日志里事件循环卡了 22 秒：`git fetch` 11.6 秒、`git push` 10.6 秒，期间别的请求、工具调用和定时任务都在等。
- **改法**：`code-branch.ts` 的 `pushWorkBranch` 改用 `fetchBranchAsync` 和 `gitAsync`（push 超时 5 分钟），中间的本地检查照旧同步。`confirmBranchRun`、`deliverBranchWork`、`applyCodeRun` 随之变成异步，调用处（HTTP、`apply_code_run` 等工具、CI 修好后自动确认、评审链自动确认、续一轮前先应用）都改成等待。
- **并发**：同一个交办同一时间只允许一次确认或推送（`onePush`），第二次得到 409“正在推送”；确认在推送完之后、交还工作区之前再看一次，有一轮编码在推送期间排上或开始了，就报已推送的分支、先不确认。
- **测试**：`test/code-confirm-some.test.ts` 的 “refuses a second confirmation while the first is still pushing”，相关测试改成等待结果。

## 连接平台时网络失败：重试一次、说清原因、回到账号页；账号页平台一栏默认收起（2026-12-04）

- **现象**：成员在账号页连 GitHub，授权完回到 omem 显示 `fetch failed`，而且跳到了登录页。日志只有 `登录失败（connect-github）：fetch failed`；事后从这台机器连 github.com，TLS 握手要 2–4 秒，换 token 的请求能通。
- **重试**：`authFetch`（`src/auth/providers.ts`，换 token、续期、连接的 API 调用都走它）遇到连接没建起来的失败（`ECONNREFUSED`、`UND_ERR_CONNECT_TIMEOUT`、`ENOTFOUND`、`EAI_AGAIN`、主机或网络不可达），且请求体能重发（空、字符串、`URLSearchParams`），隔一秒重发一次；请求已发出去的失败不重发，POST 也不会发两遍。
- **报错**：网络失败改成“连不上 <主机>（<错误码> <原因>）……”，不再是 undici 的 `fetch failed`。
- **回到哪**：回调先按 `auth_states.purpose` 看是谁发起的，`connect`、`bind` 失败回 `/account?error=`，登录失败仍回 `/login`。
- **账号页**：“已连接的应用”每个平台一栏默认收起（`provOpen`，飞书缺权限跳来时自动展开），标题旁标“未连接 / 已连接 / 需要重新授权”，收起时一行写“已打开 M / N 项权限 · 定时同步 K 项”和最近一次错误；收起时点“连接”：没选过功能或要填 key 的先展开，选过的直接去授权。
- **测试**：`test/connections.test.ts` 的 “connects a feature…”：第一次连接失败、第二次成功仍连上，假接口调了两次；一直连不上时回 `#/account?error=连不上 …（ECONNREFUSED…`。

## 插件重新加载不再卡住服务 20 秒（2026-12-04）

- **现象**：开发中的插件带几百个技能时，每次改动重新加载，服务的事件循环卡 17–21 秒，日志里是一串 `git log _skills/<名>/…`。
- **原因**：`seedSkills` 对资料库里和插件不一样的技能，逐个文件查 Git 历史，看是不是 omem 当初写进去的样子（`canUpdateSeededSkill`）；几十个改过的技能、几千个文件，每次重载都全查一遍。
- **改法**：查下来不能刷新的技能按两边文件内容的摘要记在 `kv` 的 `plugin_skills_kept:<插件>`；下次重载两边都没变就跳过，任何一边的文件变了才再查 Git。判定结果不变：改过的副本照旧保留，改回 omem 写的样子后照旧跟上插件新版。
- **账号页**：凭据“供给 N 项”展开后，命令带上子命令（`git push`），不再把只登记 git 远端子命令的登录显示成五个 `git`。
- **测试**：`test/plugins.test.ts` 的 “refreshes seeded tutor skills…”，`test/credential-git.test.ts`。

## 旧规则卡片续办按现行 AI 选择（2026-12-04）

- **现象**：规则发出的旧卡片被点击后，续办复制旧运行的模型和强度。规则已经取消 AI 指定、后端也移除旧模型时，运行在启动校验时报错。
- **AI 选择**：`resumeAgentFromCard` 按规则当前的同档案、同静默方式动作取 `ruleAI` 的 execution；交接按原档案匹配。规则删除、动作不再匹配或没有 ai 时不带旧 execution。完全访问只收不放：旧运行带了、现行动作也打开时才保留，本人在规则里关掉或删掉规则后，旧卡续办不再带完全访问；现行动作新开的完全访问不追加到旧运行上。
- **失效模型**：`resumeExecution` 与 `validateExecution` 共用检测结果和模型匹配。续办发现模型已移除时去掉 model 和 effort，保留后端并写一条 status 原因。可用的本人指定原样保留，其他入口仍严格校验。
- **任务原话**：现行规则 description 与动作 task 放在前面，历史任务保留为事件和办理背景，明确旧规则要求及 AI 指定作废。原来的回复方式和草稿沿用，卡片选择与 read_run 续接提示保留；没有现行动作时保留原任务。
- **验证**：`test/card-agent-resume.test.ts` 覆盖上述路径、当前 AI 字段顺序、删除规则、静默交接与完全访问的收回。真实旧卡需要合入重启后点击验证。回答提问、自设唤醒和长任务续轮仍使用各自的旧输入复制路径。

## 凭据登录可以在账号页问人；插件可以给成员的 git 登录代码主机（2026-12-04）

- **来由**：成员的 git 要用自己的身份推送公司代码主机。那边的 SSH 公钥只能在网页上添加，原来的 `show({ url, code })` 只能给链接，没法在页面上给成员一段公钥让他复制、再等他确认。同日稍晚：那台代码主机收紧了个人访问令牌，插件只留 SSH 密钥一种方式；宿主的填写框（含密码框）作为通用能力保留。
- **SDK**：`show(step)` 加 `text`（公钥这类要复制的内容）和 `input`（`CredentialPrompt`：一行文字、密码框或 1–8 个选项）。带 `input` 时 `show` 返回 `Promise<string>`；不带时和以前一样，旧插件不用改。
- **宿主**：
  - **谁能答**：答案经 `POST /api/credentials/:kind/login/input` 提交，只认这个人自己的网页会话（`auth.via` 为 session 或 local），每题只收一次。登录结束（11 分钟、取消、退出）或下一步替换时失效。
  - **存在哪**：答案只交给插件的 `show`，不写库、日志、审计、运行事件、`asks` 和飞书。
  - **飞书**：带 `text` 或 `input` 的步骤，私聊只发账号页链接。
  - **账号页**：`CredentialList.vue` 在登录中的那一行显示要复制的文字、选项按钮或输入框。
- **git**：`command-gate.ts` 加 `remoteOnlyGit`。插件只登记 git 的远端子命令（clone、fetch、pull、push、ls-remote，不带 judge）时，垫片里本地 git 照旧当场运行；登记整个 git 或带 judge 时仍全部经宿主。远端调用照旧走执行器（只读挂 git 登录文件，本人的照样有 git-ssh-proxy）和操作规则，不加审批。
- **测试**：`test/credential-input.test.ts`、`test/credential-git.test.ts`。

## 成员运行里 aad 报“no backend provides”；read_item 太长读不进来（2026-12-04）

- **来由**：成员用自己的 TraeX 账号让助手登测试账号复现，`aad probe` 和 `aad omem-browser open` 的远程登记都报 `osdk-shim: no backend provides aad`，助手回答“需要恢复桌面与浏览器控制”；本人追问时用的是本人自己的运行，所以显得又正常了。12-03 之前成员的 aad 能用。
- **原因**：沙箱里的 aad 经桌面执行器运行，`command-executor.ts` 的 `program("aad")` 在 `toolCommand("aad")` 返回裸名 `aad` 时按服务的 PATH 找，先找到 `~/.local/share/osdk/shims/aad`（链到 osdk-shim）。shim 在宿主上能用（所以 `pathWorks` 为真），在执行器里看不到 osdk 的状态，只会报 no backend provides。
- **改法**：`core/tools.ts` 新增 `isOsdkShim`、`toolFile`（裸名时沿 PATH 跳过 shim，找不到再用 osdk 安装目录）；`program()` 对 aad 用 `toolFile`，其他命令沿 PATH 找时同样跳过 shim。
- **read_item**：一件事项有 118 条时间线、28 条流程日志，结果 9.6 万字，Claude Code 拒收（超出单次工具结果上限）。时间线只给最近 40 条，多的给 `earlierEvents: { count, before }`，用 `events_before` 往前翻；流程日志只给最近 15 条（`earlierLog` 是没列出的条数）。`skills/omem/references/items.md`、`flows.md` 同步。
- 测试：`test/tool-file.test.ts`、`test/read-item-timeline.test.ts`。

## 每天早上一条“学到了什么”；写作批次各类轮流排（2026-12-04）

- **来由**：本人想每天知道 omem 自己学到了什么、改了什么。技能、规则这类改动原本各有一条通知，回扫写成的、记忆、Wiki、评测题没有。用线上数据预览时还看到：过去一天写成的 105 条全是数据口径，知识点、经验、案例从 12-03 早上起一批都没排上。
- **汇总**（`src/insights/learning-digest.ts`，定时任务 `learning-digest`，每天 09:20）：从上一条（kv `learning_digest_at`）以来的回扫、补扫、提名和写成（查法、经验、案例、知识点列几条带结果链接，数据口径只给条数），还在等写的各类数量，行为改动（取 `behavior-change` 询问的标题和最后一句“以前 → 现在”，链到 `#/ui/<id>`），新写和被替换的记忆、业务空间里新的经验，新写和改过的 Wiki 页，新收的评测题，等本人决定的提名。每段最多几行，后面链到进化页、数据页、Wiki、评测集。没有变化不发，`plain`，普通优先级。
- **轮流排**（`src/wiki/distill.ts` 的 `nextBatch`）：原来每次挑提名最多的一类，数据口径一天新增两三百条，每天 8 批全给了它。现在先排同一空间里最久没写过的那一类，同样久的再看多少。
- 测试：`test/learning-digest.test.ts`、`test/distill.test.ts`。

## 补提名不再被回扫挤掉；重新补扫的件只补没提过的类别（2026-12-04）

- **来由**：本人 12-03 开了“以前回扫过的件补提名”，到 12-04 一批都没排。补提名只在回扫没有回答要扫时才排，而回扫在跑一个从 11-08 起的大任务，每天又有几百条新回答进来，总有回答在等。
- **改法**（`src/agents/outcome-review.ts`）：上一批是回扫时，补提名在当天份额（6 批）内先排一批，两者轮流；当天回扫额度用完后也照排补提名。
- **只补没提过的类别**（`src/wiki/distill.ts`）：查法这一类是后加的，已提名过的件放回补扫后，补扫说明里写出这件以前提名过哪几类；`nominate` 对补扫来源拒绝同一件、同一类、别的运行提过的提名（409），同一次运行里仍可替换自己刚提的。
- 测试：`test/distill.test.ts`。

## 收题默认只收这件事的几轮；查法提名不再因来自私聊留给本人；复盘知道哪些已收（2026-12-04）

- **来由**：把一段四轮排查收成题时，同一个群两个半小时后问的另一件事也被划进来，默认收出 6 轮。复盘时 Agent 也把后两轮算进去，最后还建议收一道已经收过的题。
- **默认范围**（`src/evals/turns.ts`）：可选范围仍是 6 小时内的同一段；不传起止时只取选中这轮前后停顿不超过 1 小时的连续几轮。预览列出可选范围的全部轮次，多给 `suggested`（默认的起止）；收题弹窗的第一个选项改叫“这件事 N 轮”，范围外的标“不收”，“选起止”从默认范围开始。复盘对话不传起止时同样只取这几轮。
- **`collect_eval_case`** 加 `from` / `to`（运行 id），复盘里也能改范围。复盘的上下文多一节“已在评测集里”，列出含这些轮次的题。
- **查法提名**（`src/wiki/distill.ts`）：去掉“来自个人空间、私聊或有成员读不到的空间就留给本人”的判断，查法直接进写作批次。技能里只写入口、参数和要看的信号，不抄原始输出、凭据或私人标识（`roles/wiki-writer.md` 原有要求）。
- 测试：`test/evals.test.ts`、`test/conversation-review.test.ts`、`test/distill.test.ts`。

## 收题和重答时，提问之后改过的 Wiki 页面按当时的版本给（2026-12-04）

- **来由**：把一段四轮的排查收成整段题时，其中一页案例在第 4 轮之后刚并入这次的结论。收题冻结的是现在的版本，只记了一条“提问之后改过”；重答时直接读这页，拿到的也是最新版（带一句“可能包含提问之后的信息”）。两条路都等于把答案给了重答的 Agent。
- **改法**：`wiki/store.ts` 新增 `pageAsOf`，从数据目录的 Git 历史里取提问时刻之前最后一次提交的版本。`evals/cases.ts` 的 `freezePage` 遇到提问之后改过的页面先取这个版本（`hash` 记 `git:<提交>`，不再记“材料不全”），历史里没有的才照旧冻结现在的版本；`read_page` 在重答里遇到同样的页面也先给提问时的版本。
- 测试：`test/wiki-page-asof.test.ts`。

## 多轮问答查得不好时：整段收题、复盘对话、查法进技能、命令录全（2026-12-04）

- **来由**：一段四轮的排查（问某个功能按钮为什么不能点），第一轮把查询超时当成没有日志、回头要时间；第二轮查到权限过滤就建议转交；第三轮只说“被权限系统拒绝”；以前查同一机制的记忆放在个人空间、按另一个症状写，没被找到。本人在最后一轮点“收进评测集”只收了这一轮；第三轮真正查到封禁的命令一条也没录下（`bash -lc` 重读 `~/.profile`，osdk 把真实目录插到垫片前面）。
- **整段收题**（`src/evals/turns.ts`、`cases.ts`、`run.ts`）：从任一结束的轮次向两边找同段问答（同一会话、本人的、同空间，相邻间隔不超过 6 小时；唤醒、协调、前台回应、被并进别轮的跳过不断开），`scope: session | turn` 和 `from` / `to`；每轮存提问人、原话、原回答全文、反馈、用时，`questionOf` 不再把同事标成“本人”、前文不再截到 1500 字。重答按轮喂原话，每轮后 `eval-judge` 判是否已得出参考结论（`已查到` / `未查到`），到了就停；`eval_results` 加 `turns`、`resolved_at`、`resolution_checked`，汇总有查到率和平均第几轮。收题时带参考答案会判一次原问答第几轮查到（`original.resolvedAt`）。
- **命令录全**：`command-gate-watch.ts` 比对 `execute` 工具事件和拦截请求，发现绕过记运行状态、同原因每天提醒一次（`command-gate-bypass`），`omem diag` 用 bash、zsh 的 `-lc` 检查解析；新命令 `omem setup shell-gate`（`src/agents/shell-gate.ts`）在 bash 实际读的登录文件、`.bashrc`、`.zlogin`、`.zshrc` 末尾写带标记的一段，只在设了 `OMEM_COMMAND_GATE` 时把垫片放到 PATH 最前，重复运行原地更新，`--check` / `--remove`。命令写出的文件随录像保存（`tape-files.ts`），重答还原到本配置的临时目录。
- **插件声明重放**（`packages/plugin-sdk/credential.ts` 的 `replay`）：`ignoreOptions` 只用于和录像比对；`live: [{ match, days }]` 让命中 `readOnly` 的命令在提问后若干天内实时重查（`src/evals/live-command.ts`，一次评测内同参数共用结果，不借登录、不用已有审批、不发卡），结果标“实时查询”。具体命令的规则写在私有插件里。
- **查法提名**（`src/wiki/distill.ts`）：`kind: method`，`refs` 必须带可读的 `run:`；查法单独成批，`wiki-writer` 只在这批拿到 `save_skill`（不能改挂载、录制），补进领域技能的“现象 → 怎么查”表，结果 `skill:<名>`。查法不论来自哪个空间或私聊都直接进写作批次：技能里只写入口、参数和要看的信号，不抄原始输出、凭据或私人标识（`roles/wiki-writer.md`）。
- **按调用写案例**：`read_run` 本人可见编号调用目录（`src/agents/run-calls.ts`：录像在前，录像没看到的事件调用排在后面并标“记录的输出”），`calls_from` 续列、`call` + `call_offset` 读全文，参数名 `run`（旧 `run_id` 仍可用）。规划和写作角色都拿到它；`wiki-writing` 的案例模板改成每步写入口和要看的值，“交给谁”只在写明排除了什么之后写；`_common.md` 和 `memory.md` 的经验写法改成按机制写、放业务空间、不以“交给某某值班”收尾。
- **复盘这段对话**（`src/agents/conversation-review.ts`）：`POST /api/conversations/:id/review`（只给本人）或飞书 `/复盘` 开一段复盘会话，划段和收题共用 `caseQuestions`；每轮上下文附原问答的调用、被拒、召回、建议的技能和当时已有却没用上的知识（上限约 24000 字，超了给目录）；内置技能 `conversation-review` 写做法；新工具 `collect_eval_case`；复盘会话可用 `nominate_distill`（来源 review，引用 `conv:`）。
- 测试：`test/evals.test.ts`、`test/command-replay.test.ts`、`test/shell-gate.test.ts`、`test/distill.test.ts`、`test/read-run-steps.test.ts`、`test/conversation-review.test.ts`；`test/prompt-budget.test.ts` 按合并后重量了 assistant、coder、eval-judge、ingest、triager。

## 编码排队太久时换模型接着做，别的后端上的同名模型算同一档（2026-12-04）

- **来由**：一轮编码指定 traex · example-model-a · high，排队第 190 位等了 300 秒，换后端链里没有别的，这一轮停下，提示“不会降档去用更弱的模型”。档位组里 traex 的成员没写模型（落到 profile 默认的 example-model-a），example-model-a 不在任何档位，`codingCandidateFloor` 的最低档是 -1，除了原模型什么都不算“确认不低于”；档位以下的候选（`spare`）又只在额度用完时放进链。
- **同名模型**：`code-recovery.ts` 的 `sameModel` 在后端不同时按模型名比（小写，去掉空格、下划线、连字符），`codingTierRank` 和 `codingCandidateFloor` 都用它。“GPT 6.1 Sol”和“example-model-a”同档；Codex 上的 example-model-a 接得住 TraeX 上的 example-model-a，不算降档。
- **排队太久也换**：`runner.ts` 链里最后一个因 `isRetryableAgentError`（排队、限流）离开时，`codeOnQuota = switch` 同样 `takeSpare("busy")`；`failover.belowFloor` 从布尔改成 `"quota" | "busy"`，`code.ts` 据此让 `noteCodeSwitched` 写“AI 后端排不上，已换成 X 接着做”（`busy:switched` 一组）。`wait` / `stop` 时排队太久仍停下，`why("busy")` 按设置说明。
- 设置项标签改为“编码时 AI 额度用完或排不上”，各档提示写明排队时的做法。
- 测试：`test/code-quota-resume.test.ts` 加两例；`test/queue-policy.test.ts` 的 cheap 假后端改用自己的模型名（原来与 standard 里的 shallow 同名 m1，现在会被认成同一模型）。

## 飞书里转个不停的思考气泡、编码卡片和进度卡片的写法（2026-12-04）

- **来由**：一个群里出现几个一直显示“Working”的思考气泡；一次只读分支评审的卡片标题是“编码交办”，被当成直接改代码；多 Agent 工作话题里的“进度 ·”卡片写着“第 6 轮 assistant：失败”。
- **撤回的气泡**：一轮以 `stay_quiet` 结束时 `lark-cot.ts` 只 DELETE 消息，飞书仍把没结束的气泡显示成进行中。现在先 `message_cot/complete`（reason error）再撤回。
- **重启留下的气泡**：气泡状态只在内存里，重启后没人结束它（12-03 有 15 个）。已发出未结束的记在 `kv.lark_cot_open`（`rememberOpen` / `forgetOpen`），`lark-bot.ts` 启动时 `closeStaleBubbles` 逐个 complete。
- **交办后的主助手一轮**：`lark-agent-cot.ts` 对 `handoff.kind = code-tasks` 的 ask（编码 Agent 有提问、修改项等助手处理）和唤醒一样 `defer`，结束有话说才整段发；气泡标题分别写“回答编码 Agent 的提问”“处理编码交办里的修改项”“看编码交办的结果”。
- **编码卡片**（`lark-code-progress.ts` 的 `snapshot`）：标题 `编码 · <根运行标题>` / `分支评审 · …`；首行粗体状态，推送、应用、放弃后用 `landedText`（读根运行的 `appliedAt`、`pushed`、`discardedAt`、`settled`），`checkpointOf` 带上它，ROWS 多查 `landed`，推送后卡片会更新（以前停在“完成，等你确认推送”）；`checkLines` 改成一行“检查通过，用时… · 改了 N 个文件，+x −y”，命令不再贴出；运行 id 和“最多自动推进到第 N 轮”去掉，页脚是网页链接和交办标识（找回丢失卡片靠它）；别人分支的评审结束写“评审完成：意见给作者”，不出“编码说明”，评审结论译成中文。
- **多 Agent 进度卡**（`lark-work-progress.ts`）：各次分派按任务首行列出（`assistant` 不再显示），状态分完成、已停、被服务重启打断、失败；最后一次因重启失败时不说“主助手的说明在下面”。
- **编码助手停在“是否按这个规划执行”**：12-03 一个助手只写了计划就结束，0 个提交，T14、T20 拖到下一轮（多花约 40 分钟）。`code-helpers.ts` 的 `runHelper` 留住会话（`persistSession`），自己的项还在 `coding` 时在同一会话再给最多两轮（每轮要有进展），结束后清理会话；`HELPER_BRIEF` 写明没人回答确认。
- **复看选到停用的后端**：`reviewPickAllowed` 现在排除 `excluded` 的后端（本人停用、额度用完等）。12-03 两次复看都因为记下的 codex（已停用）报“模型不在检测结果中”没做成。
- 测试：`test/lark-cot.test.ts`、`test/lark-code-progress.test.ts`、`test/code-loop.test.ts`（`FAKE_HELPER_ASKS`）。

## 命令失败的原因：从证实过的报告里学，攒够了提议改插件的规则（2026-12-04）

- 新模块 `src/agents/command-learning.ts`，三张新表：`command_trouble_reports`（待证实，一天）、`learned_command_troubles`（例子，`unique(plugin, program, kind, pattern)`，带 hits / misses / disabled / covered_at / proposal_id）、`command_trouble_proposals`。
- 记：`reportCredentialTrouble` 在插件没意见时、`hostLogin` 对没登录 / 过期，调 `rememberReport`；关键输出取 `why` 里原样出现在输出中的片段（`decisiveExcerpt`），`normalizeOutput` 把链接、数字、hex id、UUID、带数字或路径符号的引号值换成占位；去掉占位和通用词后不到 12 个字（汉字算 2）的不记。
- 证实：`credentialOutcome` 成功时 `commandSucceeded`（没权限：另一份登录，或同一份登录十分钟后；没登录 / 过期：同一份登录可用、隔一分钟以上）；失败时 `commandFailedElsewhere` 作废别的登录同样失败的没权限报告。不归插件的命令由垫片在 `watchOk` 时连成功也上报（`/api/command-gate` 回 `watchOk`，`commandFailed` 改成 async，退出码 0 只用来证实）。访客的运行（`runs.kind = 'guest'`）不算。
- 用：`credentialOutcome` 在插件 `outcome` 没意见后、声明的 outcomes 前 `learnedTrouble`（只看退出码非 0）；`commandFailed` 失败时也查，命中走 `hostLogin(..., learned)`。命中写运行事件“按学到的例子认出：…”，`[omem]` 一行告诉 Agent 不用报告，申请链接按 `apply_prefix` 取新输出里的。学到的没权限三十分钟内在别的登录上也认出两次 → 停用。
- 本人：`GET /api/command-troubles/learned?plugin=|host=1`、`DELETE /api/command-troubles/learned/:id`（owner）；网页 `LearnedTroubles.vue` 放在插件卡片详情和 设置 → 安全（`?card=learned-troubles`）。删除是墓碑，一天后新证据才能重学。
- 提议：同一插件三个以上没停用、插件代码还认不出、没被提议过的例子 → 一个 ask（`command-trouble-learned`）；插件目录在不是数据目录的 Git 仓库里时同意就 `queueCodeWork`（没有对应空间时建 `plugin-<id>` 仓库空间），否则回答里给例子的文字。
- 测试：`test/command-learning.test.ts`，`test/command-trouble.test.ts` 加一例。

## 工具出错进服务状态提醒，参数名写错时给出正确名字（2026-12-04）

- **来由**：TraeX 自己的记忆里攒了一批“omem 工具的坑”。查运行记录：`stay_quiet` 报 SQLite 错 73 次（已另修），`read_run` 同样的错 46 次（11-25 至 11-28，之后没再出现），`lark_read` 带 `--help` 报 `Unexpected token` 43 次。这些错都只回给了 Agent，本人一次也没收到。
- **工具出错**：`runTool` 的 catch 用 `isHostBug`（`src/core/tool-bugs.ts`）认出宿主自己的异常（非 `HttpError` 的 TypeError、RangeError、ReferenceError、SyntaxError、SQLite 错误），按工具记 `omem.health.tools`，调用栈每种每小时写一次错误日志；`health.ts` 的 `judgeTools` 每分钟看最近一小时，同一种 3 次起发“omem 的工具在出错”（提醒类型 `tool`）。
- **参数名**：`src/agents/tool-args.ts`。`callToolNow` 先比对工具 schema 的参数名：写错且认得出本意（规范化后相同、互相包含，或长名字拼写差一两个字母）就拒绝并给出正确名字；认不出的照常执行，结果末尾说明忽略了哪个。zod 默认的英文报错改成中文（缺少必填参数、太长最多几个字、只能是哪几个值）；工具自己写的报错不动。调用不存在的工具时给出名字相近的那个。
- **read_item**：没有进行中的流程时，`flow` 原来带上所有适用流程的完整定义（一件事项 19KB 里占 6.7KB），现在只列 id 和名字，详情用 `list_flows(item)`。
- **lark_read**：带 `--help` / `-h` 时按指南处理，原样返回帮助文本。它自己的报错本来就叫 Agent 用 `--help` 看命令，以前这一步必定失败。
- **命令执行器**：“沙箱命令执行结束”事件加 `stdoutHead`（标准输出前 200 字节）。有一次成员登录下 `acme-cli … | jq` 失败，标准输出开头不是 JSON，但运行记录里没留下开头，看不到是什么。
- 测试：`test/tool-args.test.ts`。

## 持续跟进的一轮用 stay_quiet 不再报 SQLite 错（2026-12-04）

- **现象**：11-21 到 12-03 有 73 次 `stay_quiet` 失败，报 “Provided value cannot be bound to SQLite parameter 1”，Agent 只好留一句话收尾，或者改报规则失败。
- **原因**：`noteQuiet`（`src/channels/watch-trial.ts`）把这一轮的消息存成“看过不回”的样例时，持续跟进的会话没有绑群，唤醒消息又是宿主写的（speaker 为“持续跟进”，没有 chatId），群 id 是 undefined，查群名时传给 SQLite 就抛错。
- **改法**：只把群里真人的消息（带 externalId）算作样例；找不到群就不记。测试：`test/watch-trial.test.ts`。

## omem 启动的 TraeX、Claude Code 不再用它们自带的记忆（2026-12-04）

- **现象**：TraeX 的 `memories` 默认开着，omem 交给它的运行在本人的 `~/.trae/cli/memories` 攒了几十组任务记忆（含成员个人空间和各个群的事），每轮先查它自己的 `MEMORY.md` 再用 omem 的工具；同一台机器上为不同的人、不同空间跑的运行读同一份。Claude Code 的自动记忆按工作目录各存一份，也不分人。
- **改法**：目录条目新增 `ownMemoryOff`（`src/agents/catalog.ts`），启动时加上：TraeX `-c features.memories=false`，Claude Code `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。ACP 的 `openAcpOnce`、`withAcpConnection` 和命令行兜底的 `codexArgs`、`runCli` 都经 `ownMemoryOff(profile)`，按 `entryForProfile` 找条目，所以 `traex-cli`、`claude-cli` 和成员账号的运行也关；档案自己的 env 能覆盖。Codex 默认关，不设。
- **已有内容**：TraeX 记忆里本人纠正过、omem 还没有的几条偏好已写进 omem 记忆（带原话的 `msg:` 来源）；原文件不删。
- 测试：`test/catalog.test.ts`、`test/cli-args.test.ts`。

## 命令失败的原因：扩到所有经 omem 运行的命令，凭据插件可以用代码判断（2026-12-04）

- `report_command_trouble` 的 `kind` 增加 `sandbox`（`target` 写路径 / 网络地址 / 程序，路径带 `access`）和 `missing_tool`；`[omem]` 提示改成通用的一行，每轮每个程序一次（`command-record.ts` 的 `failureHint`）。
- 执行记录移到 `src/agents/command-record.ts`，多记 cwd、是否在沙箱、归哪个插件；不归凭据插件、被垫片接管的命令失败时由垫片 `POST /api/command-gate/failed` 上报（门控决定里的 `watch`，只在这一轮有这个工具时接管输出）。omem 没看到的执行，报登录或权限问题时回答“omem 没看到这条命令的执行”。
- 分流在 `src/agents/command-trouble.ts`：凭据命令照旧（`credential-report.ts`）；本人的 lark-cli 走 `ownerLoginGone()` 重发授权；其他登录、权限问题记成运行问题（`run-trouble.ts` 新增 `login` / `denied` / `missing-tool`）；沙箱按本轮计划回答（`src/agents/sandbox-access.ts` 的 `sandboxView` / `pathAccess`），本人沙箱里 HOME 内的只读路径和被默认出网策略拒绝的主机问本人（ask handler `command-trouble-setting`，写 `agents.ownSandbox.writable` 或追加一条 `egress-allow/<主机>` 规则）；`missing_tool` 查本轮 PATH。
- 凭据命令新增可选 `outcome(call, ctx)`：每次执行结束和 Agent 报告（`call.reported`）时调用，3 秒、出错算没意见；和 `outcomes` 都有答案时以它为准，对报告说 `failed` / `ok` 时宿主不按报告处理。插件工具的 ctx 多 `credential(id)`。示例 acmeauth 改用 `outcome` 并带一个演示工具。
- 工具只给 omem 看得到命令的运行：有凭据命令、启用的命令规则、受保护命令、账号沙箱或本人沙箱打开（`runner.ts`）。

## 命令失败的原因由 Agent 判断，插件认不出的没权限、没登录也能处理（2026-12-03）

- 新工具 `report_command_trouble`（新分组 `commands`，说明页 `skills/omem/references/commands.md`）：凭据插件的命令失败、插件 outcomes 和通用拒绝检查都没认出原因时，交回的输出带一行 `[omem]` 提示，Agent 读输出后报告没登录 / 过期 / 没权限，可带输出里的申请链接。
- 宿主只核对事实：`credentialOutcome` 每次结束时按运行在内存里记最近 8 条执行（持有人、参数哈希、退出码、输出末尾，半小时）；报告必须对上一条失败、未被插件认出、未报告过的执行，申请链接必须原样在输出里。
- 之后复用原路径（`credential-execution.ts` `reportedFailure`）：`credentialOutcome` 新增 `verdict` 参数；成员只读命令按兜底（`fallbackExecution` 新增 `prior`，不再用他的登录重跑）或借用（`retryDenied`）马上重查，结果放进工具返回；写命令沿用“原样再跑请本人批准”；别人登录的输出只接受 `denied`。
- 插件 outcomes 改为可选的快路径，`docs/v2/credentials.md` 的“命令结果识别”已改写；`run-trouble.ts` 给本人的“插件没认出这是没权限”提醒改了说明。
- 测试：`test/credential-report.test.ts`。

## 飞书登录的“文档与知识库”含读评论，“让助手写文档”含写评论（2026-12-03）

- **现象**：成员授权了「文档与知识库」，让助手“看一下评论”时仍被拦下，收到一个只申请 `docs:document.comment:read` 的授权链接；发评论、回复评论也要再补一次授权。
- **改法**：`src/auth/features.ts` 的 `docs` 加 `docs:document.comment:read`，`doc-write` 加 `docs:document.comment:create` 和 `docs:document.comment:update`（lark-cli 的发评论、回复和解决评论各自认这两项；删除是高风险写，本来就不执行）。两项功能的 `requiredScopes` 固定为原来的权限，之前授权的连接仍算已授权，缺评论权限时照旧按需补。`larkCommandFeatures` 把除列出以外的评论命令算作写文档，还没连飞书的人跑这类命令时申请「让助手写文档」。应用后台已开通这几项用户权限（`/api/auth/lark/start` 的检查通过）。
- **机器人**：应用的机器人身份本来就有读评论和发评论权限，但只用来读 @ 它的评论（文档变化规则）；没有以机器人身份写评论的工具，写评论只走 `lark_write` 的本人身份。

## 成员账号的沙箱看得到本轮收到的附件（2026-12-03）

- **现象**：成员用自己的 TraeX 账号在群里 @ 机器人贴图提问，`lark_message_file` 把图片存成原件并复制到 `runs/<id>/scratch/files`，让 Agent 用图片工具打开；Agent 在沙箱里 `ls` 这个路径报不存在，只好用 `ask_user` 问图里写了什么。
- **原因**：本人的运行走 `own-sandbox.ts`，挂了本轮的 `runDir`；成员自己账号（含借用登录）的运行走 `sandbox.ts` 的 `sandboxCommand`，它遮住整个数据目录，只另挂 `OMEM_ARTIFACTS`，没有挂 scratch。
- **改法**：`runner.ts` 给按账号跑的运行传 `OMEM_RUN_DIR`（`runs/<id>/scratch`），`sandboxCommand` 启动前建好它并可写挂进沙箱；别的运行的目录仍看不到。测试 `test/member-run-dir.test.ts`。

## 命令审批合成一张群里的卡片（2026-12-03）

- **现象**：规则在群里处理“改员工号”这类申请时，助手自己发一张带批准按钮的卡片给值班的人，值班的人点了之后，执行写命令时命令拦截又给本人私聊发一张审批卡片。每条申请批两次，第一次批准宿主并不认：卡片和按钮是助手自己做的，点击没有绑定到具体命令。
- **改法**：新工具 `request_command_approval`（`src/agents/command-gate.ts` `requestCommandApproval`）。宿主逐条按命令规则核对，再在业务话题里发它自己的审批卡片，只有列出的 omem 成员点得了。一张卡片可列 1–5 条命令（`commands`，单条时仍可传 `command` / `args` / `cwd`）：有一条规则不允许就报错、整张不发，不用审批的不上卡片并在回执里列出，都不用就不发。卡片存在 ask 的 `context.pre.commands`，每条带程序名、参数 hash、目录（`null` 为不限）和自己的 `used` / `wrapperTurn` / `outcome`。执行时（`latestPre` 在运行链里找列了这条调用、还没用过的卡片，`usePreRequest`）：批准人就是规则要的审批人，直接放行；别的成员有这类命令的登录，用他的登录执行（`approvedExecution`），不再找本人；他没有登录，本人照旧收到卡片，卡片上写他已经批准。每条命令按下标单独预留和用掉（`usePreCommand`），一次批准每条只放行一次，没列上的命令不算，群里拒绝的命令被拒。旧卡片（没有 `commands`）按一条处理。
- **目录**：`cwd` 可以不写。脚本从目录 X 启动时子进程的 `process.cwd()` 也是 X，命令拦截看到的就是 X；但被卡片唤醒的那次运行不一定还在请求时的目录，所以由脚本执行的命令不绑目录，只绑程序名和参数。
- **角色和说明**：`roles/_common.md` 的“群里批命令”、`skills/omem/references/lark.md`。线上的规则说明要改成用这个工具（规则在数据目录里，不进仓库）。

## 只读命令没权限、没登录时也能借有权限的人的登录（2026-12-03）

- **现象**：成员或本人自己的登录查某个资源被拒（没权限），只会拿到申请链接；逐命令借用只在发起人完全没有登录时才会发生，三十天内已知无权的资源也一直在本地跑。发起人没登录时，借用和发登录链接二选一；已知有权的持有人登录过期了，也不会被问到。
- **改法**：`credential-execution.ts` 的 `lendExecution` 改成按 `denied` 和缺登录两种情形共用：候选由 `credential-access.ts` 的 `lendingHolders` 给出（已知有权、本人、最近使用，跳过发起人和已知无权的人，最多两位），缺权限时预检出借人、缺登录时预检发起人。成员的垫片在只读命令报 `denied` 时先扣住输出，`/api/credentials/outcome` 回 `retryDenied` 后经 `/api/command-gate` 带 `retryDenied` 重查一次，借到就换成借来的结果（`command-gate.ts`）；本人的输出照常交回并提示原样重跑，第二次命中无权记录直接借。缺登录时 `inviteMissingLogin` 与借用同时发起（本人也会收到登录链接）。`credential-confirm.ts` 的 `confirmCredential` 对登录不可用的持有人先发起他的登录，把官方链接放进确认卡，`credential-wait.ts` 的 `waitUntilCredentialReady` 等登录恢复，十分钟内两件都完成才执行；同一任务里拒绝过或正在等的不重复发卡。本人兜底的登录也被拒或登录失效时继续试下一位。

## 流程卡住时本人能直接选做法，卡片不再重复标题（2026-12-03）

- **现象**：一个流程阶段卡住，助手的 note 自带 **现在**、**做法**（三个选项）、**依据**，`waiting_on` 又写“你选一个做法：A / B / C”。卡片上“现在”“依据”各出现两次，“卡点”把三个选项又列一遍，“建议的做法”显示阶段定义里早已做完的原话；按钮只有固定的“让助手接着做 / 我已处理，继续 / 先不处理”，点“让助手接着做”重跑后助手又卡在同一个问题上，只有在文字框里写字才能把决定带过去。
- **改法**：`stage_report` 加 `choices`（只随 blocked，2–4 个，`label` ≤16 字，`detail`、最多一个 `recommended`），存在阶段的 `control.choices`，离开 blocked 时清掉（`src/flows/store.ts` `changeStage`）。卡住卡片的按钮换成这些做法加“我已处理，继续”“先不处理”，不给“让助手接着做”；“卡点”只写“选一个做法”和每个做法的一行说明（`src/flows/engine.ts` `blockerCard`、`blockerOptions`）。点做法由 `answerBlockerNow` 带“本人选了「…」：…”续这一段，记成本人的回答。`src/flows/stage-card.ts` 的 `distinctLabels` 让每个标签只出现一次：正文自带小标题时不套“现在”，和正文小标题撞名的宿主标签换说法（依据→原文与运行），生成和显示（飞书、网页、文本）都用。阶段定义的说明只在助手没写现状时显示为“建议的做法”。`answerText` 按字面匹配按钮名。角色说明和 `skills/omem/references/flows.md` 让助手要本人选做法时用 `choices`，不在 note 里列。

## 成员在群里提问时读得到被回复的消息和群里更早的消息；豆包的引用标记显示成链接（2026-12-03）

- **现象一**：同事在群里回复一条用户报障，再 @ 机器人“看下这个问题”，助手只看到“看下这个问题”这几个字。被回复的那条只在发问的是本人时才去取（`lark-bot.ts` 的 `fetchQuote`）。让它“翻群聊”，`lark_chat_history` 又报“本次任务不能访问空间 personal”：群记在本人的个人空间，成员的一轮读不了那个空间就整个拒绝。11-27 以来 9 次。
- **现象二**：本人的运行读一个机器人不在的群，飞书回 400（230002），SDK 抛出的只有“Request failed with status code 400”，今天 15 次，助手不知道原因。
- **现象三**：豆包 CLI 后端的回答把引用写成 `<RichMediaReference>["链接"]</RichMediaReference>`，原样进了群消息和通知卡片。
- **改法**：有人 @ 机器人（或私聊里的用户）回复某条消息时都取被回复的那条，放进这一轮的上下文。`lark_chat_history` 读这一轮所在的群时不再要求能读群记录所在的空间，读不了时返回不带行号的原话；读别的群仍要求。`readChatHistory`（`src/channels/lark-bot-history.ts`）从 SDK 的异常里取飞书自己的错误码，230002 说“机器人不在这个群里”，指向 `lark_read`。`src/core/agent-markup.ts` 把这个标签转成普通 Markdown 链接，在 `callTool`（所有工具参数）、`addMessage`（助手的回答）和 `notify` 三处统一处理，不按后端特判。

## 群里的图片和文件按群成员读，只存一份（2026-12-04）

- **现象**：成员在群里 @ 机器人、同一条里贴图（富文本消息），助手用 `lark_message_file` 读图总是报“附件尚未存为原件，本次运行不能在消息所在空间保存附件”（11-27 以来 11 次，全是成员的一轮）。12-03 的改法把附件另存进成员自己的个人空间，一天里散出 8 份，同群的其他人看不到，别人读时还会再存一份。
- **原因**：12-02 的“按飞书权限放开”只覆盖群聊记录（`lark:chat:<群>`），群里的附件存成原件后不在其中；`messageFile` 又把补存附件当成调用者往群所在空间写，要求运行能写那个空间。另外机器人收消息时只保存单独发的图片和文件，富文本里的图要等读的时候才下载。
- **改法**：
  - `src/channels/lark-message-files.ts`：附件一律存进群所在的空间（撤掉 12-03 的另存）。运行就在这个群里，或飞书成员名单里有它的用户（`reader`，按他能看的历史起点），就能补存；只读运行（`writable` 为空，跨设备任务板）仍只给已存的。`tools.ts` 的 `messageFileText` 读这份原件时认同一套条件，受限原件不放开。
  - `src/auth/chat-readers.ts` 的 `chatAttachments`：地址为 `lark:<群>/…` 的非聊天原件（归档到别处也算）和群聊记录一样按成员名单可读，只从某条消息起能看的人只给那之后消息里的。检索、`read_source`、网页原件页都经 `readerAccess` 生效。
  - `src/channels/lark-bot.ts` 的 `saveResource`：机器人收到保留记录的群里的富文本消息时，保存里面的图片，地址与 `lark_message_file` 相同（`lark:<群>/<消息>/<key>/<key>`），之后读时直接用这份。
  - 12-03 另存的 8 份里，6 份所在的群本来就归成员自己的空间，原地不动；另 2 份移回了群所在的空间（本人的个人空间）。
- 测试：`test/lark-message-files.test.ts`、`test/lark-answers.test.ts`。

## TraeX 已归档的会话不再被当成清理失败（2026-12-03）

- **现象**：TraeX 的清理记录有 77 条停在“会话归档命令退出码 1”，还有一批在重试。查下来一半已经在 `~/.trae/cli/archived_sessions` 里，另一半从没存下会话历史：第一次归档常因 5 秒时限被判超时、其实做完了，之后每次重试 `traex archive` 都说 “no rollout found for thread id …” 并以 1 退出；没跑过一轮的会话同样这么说。
- **改法**（`src/agents/session-archive.ts`）：归档命令的输出里说会话已不在（“no rollout found” 等）就算清理完成；时限放到 30 秒。输出只用来判断，不写进运行记录。
- **排队**：重新排队后 TraeX 的 88 条一直没动：恢复清理原来所有后端排成一队、一次一个，豆包 CLI 删一个要一两分钟，排在前面就把 TraeX 不到一秒的归档全挡住了。`recoverSessionCleanup`（`src/agents/session-cleanup.ts`）改成按后端各排一队、几队同时跑，每队仍一次一个、每轮最多 20 个。

## 豆包 CLI 的临时会话又能删掉了，没收尾的交办一周后放掉会话（2026-12-03）

- **现象**：豆包账号里 omem 留下的会话越积越多。清理记录里豆包 CLI 的待删会话几乎每次都失败在“会话清理超时”，重试 12 次后放弃。删除 ACP 会话要先把会话 ID 换成会话编号，这一步启动 `doubao acp serve`（光初始化约 25 秒）再翻 `session/list`，整体只有 30 秒。另有一批编码交办的会话一直标着保留：交办取消、失败或做完没人确认，会话就永远不放，各后端合计有几百个。
- **改法**：`deleteDoubaoCliSession`（`src/agents/doubao-cli.ts`）先读豆包登录目录 `db_storage.json` 里它自己记的 `acp:session:<ID>` → 会话编号（`localConversationOf`，成员的账号读他账号目录下的；2.38.2 写的值是 JSON 文本又编码了一层，要解两次，一轮结束几分钟后才写进去），查到就直接 `doubao delete`；查不到再走原来的查法，时限放到 150 秒（`findAcpSession` 加了时限参数，`src/agents/acp.ts`）。`releaseRetainedSessions`（`src/agents/session-cleanup.ts`）对没确认也没丢弃的交办，整条交办（各轮、评审、复看）一周没有新运行就放掉会话，之后再续轮会开新会话。

## 持续跟进的信号不再重复和刷屏，“有人找你”不再每分钟空等（2026-12-03）

- **现象**：持续跟进绑定的值班群里，同事 @ 机器人的消息机器人当场答了一遍，又作为规则信号在持续跟进的会话里开了一轮去查同一件事。群里闲聊时每条消息都建一个运行、再并进正在跑的一轮，40 分钟留下约 30 条“已取消”运行，那一轮被拉长到 19 分钟；每条信号还带一段“预查：消息不匹配它的条件，没有执行”。“有人找你”等整理时每分钟新建一个运行，6 小时 40 个运行里只有 7 个真正分诊。
- **信号**（`src/situations/instances.ts` `yieldsToGroupQuestion`）：真人 @ 机器人、机器人会当场回答或绑定群的提问路径接手的消息，持续跟进让开并记台账。采集先到时，`capturedRuleMessage`（`src/channels/lark-personal.ts`）用 `capturedBotMention`（`src/channels/lark-bots.ts`）认出 @ 的是不是自己的机器人、机器人会不会答。例行信号带 `situationRoutine`，不插进正在跑的一轮（`inbox.ts`、`steer.ts`），合批窗口按设置最多两分钟；本人发言和提问不等。`probeMaterial` 去掉没命中条件的预查。
- **有人找你**（`src/mentions/mentions.ts`）：等待改成 `ResumeRunAt` 带等待条件，同一个运行回到队列；整理运行结束、规则判断完（`rules-judged` 事件）、读群交给规则时由 `wakeWaitingMentions` 提前。截止从第一次等算起：读群 4 分钟、规则 8 分钟、整理 3 分钟。机器人收到 @ 本人的群消息时先标“规则在判断”，避免搜到的提醒抢在规则前面。

## 开网页和看板截图用这台机器上的 aad（2026-12-03）

- **现象**：规则交给自带浏览器和电脑操作工具的后端时，它用自己的工具开风神看板截图；这些工具跑在别的设备上，没有本人的登录，截图失败，周报停在一半。以前同一条规则用 desktop-control 技能在本机用 aad 截图，一直正常。
- **改法**（`roles/assistant.md` 新增“开网页、截图和操作桌面”，只给能在本机跑命令的运行）：开网页、截图、操作桌面都在本机命令行按 desktop-control 用 aad，不拿 Agent 自带的浏览器或电脑操作工具代替。

## 机器人收消息晚了会留下记录（2026-12-03）

- **现象**：常驻服务上有一段时间，群里 @ 机器人的消息都晚了约 5 分钟才开始处理，日志里什么也没有：飞书 SDK 的长连接只在 debug 级别记断线和重连，服务开的是 warn。
- **改法**（`src/channels/lark-bot.ts`）：长连接断开、重连（带断开了多少秒）、出错都写一行警告；收到的消息比发出时间晚 60 秒以上时，写一行“收到的消息晚了 N 秒”。只加记录，不改处理。

## 开发中的插件改了代码，服务又会自己重新加载（2026-12-03）

- **现象**：链接进来的插件改了 `src/` 里的代码，常驻服务没有重新加载，要重启才生效。`watchDirs` 最多看 400 个目录，原来按深度优先加：插件里排在 `src` 前面的 `skills/` 有两千多个子目录，400 个名额在它里面用完，`src` 一个监听都没有。轮询的后备（`treeStamp`，5000 个文件）也是同样的问题。
- **改法**（`src/plugins/links.ts`）：两处都改成一层一层地加，名额不够时丢掉的是最深的目录，顶层的代码目录总在。测试在 `test/plugin-dev.test.ts`。

## 成员的一轮正在跑时，本人说“用我的权限”当场生效（2026-12-03）

- **现象**：成员的一轮进行中，本人在群里补一句“用我的权限吧”，要等那一轮结束才开始一个本人自己的新轮次。原因是两处规则对不上：`isTurnAuthor` 把本人算作每一轮的发起人，所以前台不接本人的话；`mayJoinTurn` 又不让本人的话并进成员的轮次。替同事回答的一轮在开始 3 分钟内也是这样。
- **前台**（`src/agents/front-desk.ts` `frontWork`）：正在跑的一轮不是本人自己的，本人的话就先到前台。`use_owner_login` 也给成员的一轮用（`memberTurn`）：在那一轮的 `output.ownerLogin` 记下，写 `credentials.owner-login` 审计和运行事件。
- **命令**（`src/agents/credential-execution.ts` `ownerSaid`）：带 `ownerLogin` 的成员运行，只读命令不先试成员自己的登录，直接用本人的，不看兜底和出借开关，也不提醒成员授权；本人的登录没有权限时照旧把申请链接发给成员。写操作不变。共用的执行部分拆成 `ownerRun`。测试在 `test/front-owner-login.test.ts`、`test/credential-execution.test.ts`。

## 不在机器人通讯录范围的成员也能认出来（2026-12-03）

- **现象**：按邮箱建好的成员在群里 @ 机器人，一直被当成访客，运行算在本人名下，他要查的命令都发卡片给本人批（“替不是 omem 用户的同事运行 …”）。机器人应用读这个人的通讯录返回 41050（不在应用的通讯录范围，因群聊才能用），按邮箱反查 user_id 也是空的，名字只给没填邮箱的账号用；这次没对上又按“账号不变”缓存，之后再也不查。
- **改法**（`src/channels/lark-identity.ts` `claimLarkSender`）：机器人读不到邮箱时，用本人的 lark-cli 按消息 id 读同一条消息（`im +messages-mget`），同一个群、发送人是人时，拿到他在本人这边的 open_id，再按本人的通讯录查邮箱去对账号；两边的 open_id 在 `lark_people` 合成一行。审计里的 `by` 记 `message`。没对上的缓存一天后过期（原来账号不变就一直不查）。`lark-bot.ts` 把消息 id 和群传进来。测试在 `test/lark-identity.test.ts`。

## 旧的找群留下的行清掉（2026-12-03）

- **现象**：宿主自己找群的做法 12-02 删掉了，它留下的东西还在：每个看过的候选群在 `item_chat_follow` 里有一行 `active`（和真在跟的群同一个状态，一个事项可以有一百多行），`subjectsOfItems` 把它们当成事项在跟的群放进运行的“涉及的群和人”；它挂过、后来被本人移掉的群，时间线上还留着“开始跟进会话「…」”。
- **升级时清一次**（`src/core/db.ts` 最后一条迁移）：`active` 而群不在这个事项材料里的行删掉；“开始 / 重新跟进会话”的时间线记录，群已经不在事项上的删掉（`removed` 的行留着，整理不会把它挂回）。事项的事件记录不动。
- **以后**：本人把群从事项材料里移掉时，这个群的“开始跟进会话”同时从时间线拿掉（`dropFollowLines`，`src/items/chat-follow-state.ts`）。测试在 `test/item-follow-places.test.ts`。

## 临时目录不再留下来（2026-12-03）

- **现象**：系统临时目录里攒了四十多万个 `omem-*` 目录（测试的数据目录、仓库、快照），另有一百多个没关的测试小服务；都来自测试，每跑一遍全量留下几百个。
- **测试**：`test/global-setup.ts` 给每次测试运行建一个临时根目录（`omem-tests-*`）并把 `TMPDIR` 指过去，结束时整个删掉；被杀掉的运行留下的根目录，下一次运行开始时删（六小时没人往里放东西的）。测试里取临时目录一律用 `tmpdir()`，不写死路径。
- **没关的进程**：`test/preview.test.ts` 的端口扫描用例只停了启动器，它起的服务留了下来；现在启动器自成进程组，收尾时整组停掉。
- **服务自己的**：各处用完都会删自己的临时目录，只有重启或被杀时会留下（建到一半的快照可以有几个 GB）。服务启动时清一遍一天没动过的 `omem-<用途>-<六位>` 目录（`src/core/temp-sweep.ts`，异步，只删本用户的目录）。

## 主线程卡顿修掉；服务状态记下来、看得见、会提醒（2026-12-03）

- **原因**：编码进度卡片的恢复定时器（`src/channels/lark-code-progress.ts`）每 3 秒对所有交办链重算卡片（一串同步 git）并重试收尾，几条早已无事可做的旧链每轮占主线程 0.5–2 秒。单条 git 不到 100 ms，日志里只写“没有计时的同步步骤”。
- **编码进度卡片**：`deliverAs` 先判断上限、重试时间、租约和节流，要发才算卡片；卡片只读一次库里的任务（`recordedTasks`），不跑 git。定时器只看进行中、等重试和有事件的交办，全部交办 5 分钟读一次（一条 SQL）；终态的收尾成功一次就记下，失败的退避，最多 12 次；节流期间最后一次变化由尾随定时器发出。
- **别的定时器**：`pollBoardPeers` 没到期就不开写事务；定时器和事件入口带名字（`timed` / `mark`），`tx()` 记下等写锁和提交两步，以后卡在哪日志里有名字。
- **服务状态**（`src/core/health.ts`）：卡顿（次数、时长、来源、p99）、慢检索（各阶段）、内存、运行排队和失败按小时、按天记进 `metric_points`（`omem.health.*`），小时点留 14 天。宿主按代码里的常量判断：连续 3 小时是过去一周同一时段的 3 倍以上（同一时段记录不满 3 天时不比），或一小时冻住 5 分钟以上、延迟 p99 超过 1 秒；检索进程反复崩溃、内存快满另判。只给本人发一条，持续时 `replaces` 同一条，恢复后说一声。
- **看得见**：`GET /api/health`（只给本人）；数据页“omem 自己”新增“服务状态”（`web/src/components/ServiceHealth.vue`），正常时一行，展开看 24 小时和 14 天走势、卡在哪、检索各阶段和内存；`omem service status` 打印同样几行。
- **诊断**：`/api/diag` 各部分并行、各有时限，拿不到的写“没拿到”，工具耗时缓存 10 分钟；`/api/peer/snapshot`（整库快照）在调用方断开时停掉复制。
- **本地模型线程**：重排和本地向量模型的 onnx 线程数默认取一半的逻辑核、最多 16（`onnxThreads`）。64 核机器上三个检索进程同时重排 20 段，每次从 5.5–11.7 秒降到 1.6–1.8 秒；不超过 32 核的机器不变。
- **目录定级的整棵重建**（上线后对着采样又找到的两处）：有目录定级的空间里，每条原件变化、每次读到知识库节点都会让这个空间重建整棵目录树再下发定级，几千份原件的空间一次约一秒。现在只在原件在树里的位置变了（新来的、换了群或节点、换了空间）或知识库节点是新的、挪了位置时才做（`src/sources/attention.ts` `scheduleNodeLevels` 的 `sourceId`、`src/channels/lark-wiki.ts` `recordWikiNodes`）；节点只改了标题、或第一次见到一个没有副本也没有下级的节点时只丢缓存，后者十分钟后统一补一遍。一次要过几个空间时一个空间一拍，不再连着占住主线程。
- **自动压缩只看新存的文件**：`media.auto` 每分钟的检查原来只要有新文件就把 `files/` 整个目录和 `file_variants` 整张表读一遍（十几万个文件时半秒多）。现在存文件时记下名字（`src/core/stored-files.ts`），检查只看这些；启动后第一次和名字太多时才读整个目录。
- **读写页面不再跑 git log**：`pageContext` 的版本历史只有页面详情接口要（`{ history: true }`），`read_page` / `write_page` 不再每次同步查一遍。
- 测试：`test/lark-code-progress-poll.test.ts`、`test/health.test.ts`、`test/pull-snapshot-abort.test.ts`、`test/loop-monitor.test.ts`、`test/node-levels-pass.test.ts`。

## 回扫只提名、写作交给 Wiki 角色；口径条目；工作文件分成果和过程记录（2026-12-03）

- **提名**：回扫（outcome-reviewer）判完一件、事项收尾关掉一件时，用 `nominate_distill` 提名值得留下的：case 排查案例 / knowledge 知识点 / experience 经验 / data 数据口径，只写一句结论和依据，不写正文。查数记录（`data_queries`）和整理的 `definition` 类结果自动成为数据提名。提名在 `distill_nominations`，状态是待写、已写、并进已有、否了、要主人看。个人空间或私聊的材料要放到会让更多人读到的空间时，直接留给本人看。
- **写作**：新运行类型 `distill`（`src/wiki/distill.ts`）。同一空间同一类的提名攒成一批（满 3 条或等了两天，每天最多 8 批，wiki-writer 的 AI 不可用时不排）。页面由 `wiki-planner` 用 `settle_nominations` 和 `submit_plan` 决定写进哪页，再走常规的 wiki-write 和核对；经验由 `wiki-writer` 记成 experience 记忆；数据由 `wiki-writer` 写口径条目。没给结论的再等一次，第二次仍没有就交给本人。
- **被纠正过的件**：当时答题运行写的记忆退回 memory-reviewer，页面安排一次带核对的重写，各只一次（`distill_rechecks`）。
- **口径条目**：`数据/口径/<系统>/<对象>.md`（`src/data/definitions.ts`），一个对象一份，大小写、库名前缀、别名都算同一个；条目和数据源目录不能追加。场景词 `data`（空间里有查数记录、目录或条目时才为真）控制 `_common.md` 的“查数前看口径”和 `ingest.md` 的“数据口径”。内置技能 data-sources 重写。工作数据页按系统列出条目，带最近确认日期和引用次数。
- **工作文件**：`write_file` 加 `process`；不传时 `数据/查数/`、`数据/采集/` 和按日期命名的大文件算过程记录，写入时定为 ignore（设置者是 rule，本人或成员定的不动）。过程记录能按 id 和路径打开、能被引用，不进检索，最后一次写入 30 天后过期，被引用或挂在开着的事项上的不过期。
- **存量等本人点头**（`startBacklog`，`GET|POST /api/distill/backlog`）：上线前就有的查数记录（`lookups`）、以前回扫过的件（`tasks`，回扫空闲时补提名，每批 15 件、每天 6 批）、已有工作文件的归类（`files`，改动记在 `work_record_changes`，`POST /api/work-files/records {action:"undo"}` 整批退回）三部分各自开始；没开始前只处理上线之后新产生的。`GET` 给出每部分的数量。
- **数据页**：“知识”一章加“留下了什么”：提名、写成（按类别）、否了、要主人看、复核后改了的、写成后被用的次数、补提名进度。
- **接口**：`GET /api/distill/nominations`、`POST /api/distill/nominations/:id`、`GET|POST /api/distill/backlog`、`GET|POST /api/work-files/records`（都只给本人）。
- 测试：`test/distill.test.ts`。

## 归属判断运行攒批再开始（2026-12-03）

- 整理不读的材料（仅检索、忽略、关了自动整理的空间）原来每采到一份就排一个“判断材料归属”运行并立刻开始，一天四十来个。现在新开的运行等 10 分钟（`src/sources/archive.ts` `ARCHIVE_WAIT_MS`），期间同一空间来的都并进去，满 40 份立刻开始。
- 不等的几种：本人在归档规则页要的判断（`queueArchive(…, { soon: true })`）、整理交回来或判断完要接着整理的（`starts` / `source_routes.ingest`）、本来就成批排的（每晚重判、成员以前的文档、`adoptPending`）。已经在等的运行里有这类材料加入时提前到现在。
- 测试：`test/archive.test.ts`。

## 画像写准：人物画像写得出来，一个人一份，过时的退下来（2026-12-03）

- 整理任务列出这批里的人（`batchPeople`：发言的和被 @ 的，同一个人归并，带写画像用的 `subject` 和 open_id，没画像的也列，不列本人和机器人，最多 8 人），群缺用途或类型时点明，附这个群和这些人以前被记错过的（最多 3 条）。之前只列已有画像的人，聊天行里又不带 open_id，人物画像一条都写不出来。
- `update_profile` 写入检查：人要是采集到的飞书数据认得的（id、邮箱、通讯录里唯一的名字）；引用至少一行有这个人（他说的、@ 他、点到他名字、和他的私聊、文档里点到他名字），群的事实至少一行是这个群的；同一方面已有一条（群的用途和类型、人的角色、同一话题、同一事项）时不收并排的第二条，报出那条让它修订。`works_on` 可带 `item_id`（本人开着的事项或工作线）。
- 一个人只有一份画像：没有邮箱时按通讯录那一行的 lark-cli id 认；读的时候把同一个人各个 id 下的事实一起读。
- 过时：`works_on` 三周、`key_in` / `driver` 一个月没有新引用，或 `works_on` 指向的事项结束，就不再给运行（网页上标过期）。`profile_facts` 加 `item_id` 列。
- 每晚的近况整理写同一套事实：任务里每人带 `subject`、共享画像和记错过的；卡里以前写的角色、在做的事照原句带原引用迁成共享画像，卡里只留本人私有的部分；记本人自己的 role 和每条线的 works_on（本人的 id 记在 kv `profile_owner_id`）；每晚补最多 6 个最近活跃、缺用途或类型的群。work-state 多了 `read_profile`、`read_findings`。
- 给读的一方的函数在 `src/sources/people-work.ts`：`personWork`、`peopleOnItem`、`personItems`、`ownerSubject`。
- 自查：`node scripts/profile-coverage.ts [omem.db]`，只读、只输出数字。
- 文件：`src/sources/profiles.ts`、`src/sources/ingest-context.ts`、`src/sources/people-work.ts`（新）、`src/sources/profile-coverage.ts`（新）、`scripts/profile-coverage.ts`（新）、`src/agents/work-state-job.ts`、`src/agents/tools.ts`、`src/core/db.ts`、`roles/ingest.md`（第 4 步）、`roles/work-state.md`；测试 `test/profile-quality.test.ts`（新）、`test/ingest-findings-context.test.ts`、`test/source-findings.test.ts`、`test/work-state.test.ts`、`test/prompt-budget.test.ts`、`test/fake-acp-agent.ts`（work-state 模式会迁卡、补群）。

## 事项收尾并进事项跟进；所有运行用同一份“涉及的群和人”；巡检只读新行（2026-12-03）

- 内置角色 `item-keeper` 并进 `item-follow`（`roles/item-follow.md`），runs.kind 不变：`item-follow` 运行只带“有新动静”一节和 `note_item_change`，`item-settle` 运行只带“收尾”“到期前看一眼”和 `settle_items`（`src/items/item-role.ts`）。旧名的配置（`agents.roles` / `roleModels` / `roleGroups`、操作规则的角色范围）加载时搬到新名，库里的旧 overlay 并进新角色，本人改过的旧副本移到 `_roles/.retired/`（`builtin-roles.ts` `retireRoles`）；按旧名找角色、按 `role:item-follow` 筛运行都兼容。Agent 页少一行。
- `src/sources/run-context.ts` `peopleChatsContext`：一次运行涉及的群（画像、关联的未结事项）、人（本人的运行带人物卡和 omem 同事在推的线，其他读者只给可见的共享画像）、读者这几周在推的线和这件事属于哪条线，带引用、有上限、按读者过滤（访客不读个人空间，成员看不到本人的线、事项和人物卡，过期和撤回的事实不给）。事项跟进、收尾、到期前看一眼、到期前查一查、巡检、快速通道、会话摘要、有人找你的分诊和处理都带上；群对话、写 Wiki 改用同一写法；整理的详细版经 `ingestContext` 调原来的 `ingestChatContext`。
- 巡检的任务给每个聊天写明新内容在哪几行、整理读过其中哪几行，并附这些群上次巡检以来的整理结果（`src/agents/heartbeat-material.ts`）；`roles/heartbeat.md` 要它只读这些行。原来不带 `from` 的 `read_source` 从第 1 行读，一天里巡检读的聊天行九成以上是旧行。
- 事项角色和巡检的说明加了“对着本人和团队在做的事判断”。

## 新材料的归属由整理在读它时一起判断（2026-12-03）

- **现象**：规则定不了空间的新材料先排“判断材料归属”（archivist 读一遍），判完再交给整理（ingest 再读一遍）。一天一百多个这样的运行，判完八成留在原处。
- **改法**：整理会读、且这个空间的整理能判断（`ingestJudges`）的待判原件不再排 `archive` 运行，随批次进整理。整理开始时（`src/sources/ingest-homing.ts` `startJudging`）先按设置和规则再算一次，其余列为“归属待判断”，任务里带 hash 和旁证（`archiveEvidenceFor`，去掉群画像、每类最多 3 条），名单记在运行输入的 `judge`。有待判断的原件时运行才带 `classify_source`、`list_spaces`，共同说明“判断材料归哪个空间”和 ingest 的“归属待判断的原件”随之出现。
- **宿主保证**：`judgingGate`（tools.ts `callToolNow`）拒绝整理为还没判断或已判走的原件写入（`src:` 引用、原件 id、`chat_id`）；判走的（`source_moves.detail.judgedIn = "ingest"`）交给目标空间的整理，从本次起始行读，note 带判断理由；没判断的在运行结束时（成功、失败、取消）交给 `archive` 运行，判完按同一行交回整理；判走的和没判的不记 `ingest_read`。`archive` 运行跳过正被整理判断的原件；没人排整理的待判原件由 `adoptPending` 兜底（启动、每晚检查后、采集后约 16 分钟）。
- **archivist 收窄**：只处理整理不读的（仅检索、忽略、关了自动整理、仓库）、群副本由别人读的、重新判断、本人请求、成员以前的文档和整理交回来的。判断标准移进 `roles/_common.md`，两个角色共用。自定义过 ingest 角色且没有 `classify_source` 的退回旧路。
- `classify_source` 能力改为 `sources.edit`（成员个人空间的整理以成员身份跑），运行仍限 archivist / ingest；成员文档仍只进 `teamSpacesFor`。
- 界面：从个人空间归位的“自动移走”里，整理时判的标“AI 判断（整理时）”。
- **测试**：`test/ingest-homing.test.ts`（不起归属判断运行、旁证、写入前检查、留下照常写、判走后拒写并交给目标空间从同一行读、规则在开始时生效、失败后只判一次再按同一行整理、成员只进允许的空间、整理不读的仍判）；`test/homing-agent.test.ts` 新增假 Agent 走真实 ACP + MCP 的整理时判断；`archive` / `homing` / `member-homing` 按新流程改；`prompt-budget` 重新实测。

## 助手可以新建飞书群拉人，成员也能用（2026-12-03）

- 新工具 `lark_chat_create(name, people, reason, bots?, description?, message?)`（`lark-msg` 分组，`src/channels/lark-invite.ts` 的 `resolveNewChat` / `createChatAsBot`）：用 omem 的机器人建私有群，人在建群那一次调用里带上，群主是提出的人（本人或成员），机器人设为管理员；建好后读成员列表报告谁没进，`message` 由机器人发第一条，新群加进本次运行可发的会话。以前只能用 `lark_invite` 往本人已在的群里拉人。
- 不用本人身份，所以成员也能用（`src/auth/tools.ts` 能力 `ask.send`）；成员建的群里没有本人。提出的人这一轮亲口要的直接建，规则、唤醒、后台任务里先发卡片给提出的人自己批准（审批卡发到私聊，同 `lark_invite`）。同一轮同样的参数带同一个 `uuid`，重试不会建第二个群。每次写 `audit_events`（`lark.chat-create`）。
- 机器人权限加 `im:chat:create`（`LARK_BOT_ADDONS`），仍不要成员写权限；已有的应用要在 设置 → 渠道 → 飞书机器人 扫码补权限。不让借出（`LEND_DENIED`）、外部设备不给（`PEER_DENY`），“有人找你”、线的下一步、关注协助、指标代办这些后台场景照 `lark_invite` 一样禁用。
- 测试：`test/lark-invite.test.ts`。

## 事项提醒推不推飞书按人设；成员事项也收尾和预查；几人共采的群只整理一遍（2026-12-03）

- 设置 → 通知与打扰 → 事项提醒推到飞书（`notify.itemPush`，`src/core/item-push.ts`，只有本人能改）：本人默认推、成员默认不推、可按人设。不推的照样进网页通知列表和事项时间线，不算未读；临期预查卡只留在网页待处理。
- 成员的整理、事项收尾（`item-settle`）、临期预查以成员身份跑，先用成员自己的 AI 登录，没有再借本人的，不等登录、不提醒登录（`member-run-ai.ts` `QUIET_MEMBER_KINDS`）。收尾按人各排一个运行。
- 同一个群在团队空间、本人、成员的空间各有一份时，每条消息按 message_id 只由一次整理读（`src/sources/chat-copies.ts`，表 `chat_reads`），其余副本跳过并推进游标；读的整理可用 `upsert_item(for_user)` 把点名给其他 omem 用户的事建在他们名下。单聊不合并。

## 成员个人空间的整理归成员；整理新材料每个空间只排一个（2026-12-03）

- **现象一**：成员接入自己的飞书个人采集后，群里有人 @ 他，主人收到“@了你”的提醒。整理他个人空间的运行没有记用户，`runUser` 缺省成主人，事项和提醒都落在主人名下；`notify`、`stay_quiet` 是主人专属能力，成员的运行本来也发不了提醒。
- **改法一**：`scheduleIngest` 按 `memberOfSpace` 认出成员的个人空间，运行带上他的 `userId`（以前排下、`user_id` 为空的，开始时补上）。处理器里“以往提醒的反应”“自动建事项的取舍”“整理结果”“已读记录”都按这次运行的用户取；成员的批次不带“有人找你”和“本人不在这些群里”两段。任务里写明这次替谁整理、@ 别人不算找他。`notify`、`stay_quiet` 改成 `ask.send` 能力：处理器只通知运行服务的那个人、只能是他自己的事项，成员事项的 `item-follow` 也因此能提醒到成员。成员采集写进团队空间时，“（本人）”标主人而不是成员自己。共享空间的整理仍归主人。
- **现象二**：忙的时候同一空间排着好几个“整理新材料”：每批满 40 份就另排一个；重启把被打断的运行放回队列，和期间新排的那个并排等。
- **改法二**：每个空间（同一归属用户）只有一个排队运行，排队期间的材料全并进去、没有上限。开始时只读前 40 份（`INGEST_BATCH`），剩下的放回这个空间的排队运行，排在后到的材料前面。重启后（`registerRequeueHook` → `foldQueuedIngest`）、或者运行回到队列等 AI 时，多出来的排队运行并进最早的那个，被并掉的记成 `cancelled`、`quiet`、`mergedInto`。
- **测试**：`test/ingest-owner.test.ts`（成员空间的运行、事项、通知归成员；团队空间归主人；旧运行开始时补归属；提醒反应和事项取舍不串人）；`test/ingest-queue.test.ts`（100 份只排一个、开始后分批且仍只排一个、每份恰好读一次；运行中新来的接在剩余之后；重启合并，成员空间和主人空间互不串）；`test/connections.test.ts`（成员采集进团队空间时“（本人）”标主人）。

## 沙箱与成员运行的权限：执行器共用本轮 /tmp、代跑命令完整输出、成员交付工具、几处误判（2026-12-03）

- 执行器重新和 Agent 共用本轮 /tmp（906bf2acf 起丢了）：受保护命令从 /tmp/<目录> 启动就在那里跑，写出的文件 Agent 读得到；cwd 不在本轮 /tmp 或工作区时退回执行器自己的临时目录并在 stderr 说明（command-executor.ts executorCwd）。
- 宿主代跑的凭据命令（credential-execution.ts runWith）交回完整输出，每路最多 32 MB（COMMAND_FULL_OUTPUT_LIMIT），超过时丢前面、stderr 写一行 [omem]；发起人自己的登录在本轮执行器里跑（inRunExecutor / collectedExecution），/tmp 和 cwd 与执行器那条路一致；本人兜底和出借仍在一次性目录，stderr 说明要用重定向。
- 成员可用 lark_write（connector.use，只用他自己的飞书连接，别人的文件由他自己批准）；assistant 后台任务（when: agent）说明里写明做出的文件自己用 lark_send_file 发。
- lark_send_file 的 path 按“这次运行看得到的文件”解析（tools.ts runSendFile）：沙箱里或成员的运行只能发本轮 /tmp（映射到 privateTmp）、工作区、$OMEM_ARTIFACTS 和能读的 /api/files 文件，先 realpath；本人不在沙箱里的运行照旧。
- ACP 权限请求只带 id 时，用这个 tool call 先前报过的路径补全再判断（acp-permission.ts withKnownCall），改本轮 /tmp 的请求不再被拒。
- 垫片连 omem 遇到 EPERM / EACCES 时说明是命令沙箱不让联网，让 Agent 申请联网后重试。
- 凭据结局识别：退出码非 0、报错 JSON 的错误说明写着 permission denied 等时认成没权限（credential-outcome.ts genericDenial），只读命令用本人的登录兜底。
- sandbox-home 测试同时覆盖 .git 和 .codex 挂载点。

## 事项通知只推要你定、要你做的（2026-12-03）

- **现象**：一天 17 条事项通知，没有一条被处理或反馈。整理把群消息转述一遍就推，“截止时间变了”“持续跟进开始了一回”也推；同一件事“有人找你”在处理，巡检又推一张；卡片只有“已处理 / 忽略”，引用是 (1)(2) 和“原话：”。
- **改法**：
  - `notify` 加 `need`（decide / act / result / fyi）、`ask`、`did`、`options`，后台角色必须交。宿主按它决定：decide / act 推卡片，result 进汇总，fyi 只记在事项时间线和通知列表。
  - 同一件事 12 小时内还有没处理的卡片，就改那张，不另发。“有人找你”或持续跟进在处理时，后台的提醒被拒绝，改记到事项上。
  - 整理的 decide / act 交给“有人找你”，先分诊、查清再发卡片。
  - 截止时间改早而且一天内到期才推；持续跟进开始只记在通知列表。
  - 卡片改成：结论 + 要你做（按钮是动作，点了助手接着做，结果推回来）+ 助手已经做了 + 具名引用 + 一行链接 + 反馈下拉（有用 / 已经知道 / 这类不用提醒 / 结论不对 / 办完了 / 不用再跟）。反馈当场记成通知的结果，整理和巡检会参考。旧卡片的已处理 / 忽略照常可用。
- **位置**：`src/core/notify.ts`、`src/items/notice.ts`、`src/items/notice-actions.ts`、`src/channels/item-notification.ts`、`src/mentions/mentions.ts`（`handFound`）、`src/agents/tools.ts`（`notify`）、`src/items/change-deadline.ts`、`src/situations/instances.ts`；说明在 `docs/v2/item-maintenance.md`“事项通知”。

## 有人找你：自己回了就不用点，不发的原因改成下拉，连续没用上先停拟（2026-12-03）

- **自己回了就不用点**：处理结束、发提醒之前再读一次原会话（`reply-learn.ts ownerAnswered`，经 `MentionChannel.ownerSaid`）：本人在对方那条之后已经在那里说过话，草稿作废，样本记 `preempted`，查到的提醒按 `later` 进汇总、不带草稿，没查到就安静结束；帮你回复（`settleMentionLook`）同样处理。卡片发出以后，采集读到本人在这个会话的消息（`queueMention` 入口），`mention-reply.ts settleAnsweredDrafts` 关掉还开着的草稿交互（`handled_by = owner-answered`），卡片改成灰色、标“你已经自己回了”，留本人那句开头，样本记 `dropped / self` 带原话；改不动卡片不另发消息。
- **不发的原因**：草稿卡改成一个表单（可改的回复、原因下拉、一句哪里不对），提交按钮“发送”“不发”（`lark-send.ts` 表单的 `also`）。原因是不用回、我自己回、结论不对、内容不合适、没有结论、其他，下拉不选算不用回；那句存 `reply_samples.note`。旧卡片的 `drop:<原因>` 照旧，旧值 `verbose` 照旧认。`reason` 里的 `wrong`、`useless` 另有来源：关注试运行（`source='watch'`）。
- **点了起作用、看得到**：卡片点完写一句“记下了：……”。草稿档下同一类会话（群 / 私聊）连续 5 次没用上（不用回、我自己回、草稿到之前就自己回了），这一类 7 天不拟回复（`reply-ladder.ts` 的 `REST_AFTER`、`REST_DAYS`，kv `reply_rest:*`，审计 `mention-reply.rest`），处理任务写“这次不拟回复”；开始停的卡片带“还是继续拟”（`mention-reply-rest` 交互），设置页那一行也显示并可撤回（`POST /api/mentions/reply-rest/end`，审计 `mention-reply.rest-end`）。结论不对不停拟，这一类之后 30 天的处理任务最前面列最近 3 条（本人那句和实际回的话，`wrongDrafts`）。
- **分诊材料**：“本人在这个会话里”一天内的带“N 分钟前”，私聊也给；`mention-triage` 写明一小时内在这里说过话的不选 handle。
- **草稿写法**：`roles/_common.md` 新增“有人找你：替本人拟的回复”（只给有 `reply_to_asker` 的运行）：短、像聊天，不带路径、提交号和各种编号，修不修、排期不替本人说，结论只是推测时不拟；`first-look.md` 同步。
- **测试**：`test/reply-learn.test.ts`、`test/reply-ladder.test.ts`、`test/lark-mentions.test.ts`（表单回调和旧按钮、卡片等着时本人回了并连续 5 次停拟和撤回、处理结束前本人回了）。
