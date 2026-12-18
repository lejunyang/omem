# 第 4–6 期交接（2026-12-18）

接手的人先读这一页，再按需要查同目录的 [进展](progress-4-6.md)。进展页记每件交办落在哪、和设计哪里不同；这一页只写现在停在哪、接下来按什么顺序做、合并时要注意什么。

以下以 `164f7ed4f` 为复核基线。成员模型、飞书卡片修复和方舟接入已经合入，但不是第 5、6 期的结构收尾。这里记录代码与验收范围，不拿源码进度代替某台服务的部署状态。

## 1. 现在停在哪

| 期 | 状态 | 剩下的 |
| --- | --- | --- |
| 4 提议与晋升 | 主链做完了 | P16 用测试模型通过浏览器八步；真实渠道、成员实际计费及部分旧卡/引用收尾另列，不计作通过。 |
| 5 渠道 | L1c 三批和 L1b-9 已合入；核心不再直接读飞书配置；L1d-0 已收口测试夹具 | L1d、Z1；飞书目录里还有约 20 处直接读 `app.config.lark`（见第 2 节） |
| 6 context 契约 | 2a、2b（N6–N12、A0、B0）和 R2 已合入；`context.disabled` 进了设置 | 2c 的七个环节模块和 R3；最后一波的 Q0、Q1、U0、Z0 |

12-18 这一天合进 main 的：

| 提交 | 内容 |
| --- | --- |
| `7e44c82f5`、`98dc7a796` | P5b：档案改动提议发给有 `profiles.proposals.decide` 的人 |
| `973b02cc0` | S2b、B4c、P14b-3、B13b |
| `fb508d03d` | N8b、P13c、N10a、L1b-4 |
| `3ff908254` | L1b-10、L1b-5、N10b（`b53c976c4` 只带了 L1b-10 的文档，代码在这一个里） |
| `b83a071c2` | 采集按会话绑定改经渠道 |
| `a61ba6c07`、`b82f5c7c7` | L1b-3、L1c-1、L1c-2、L1c-3 |
| `0fc96e29e` | B0 |
| `a1dffe3a0` | `larkConfig` 直接返回已解析的段，修 L1c 带来的三条红 |
| `492f51dc9` | 两份模块关闭测试的“今晚”固定成一个时刻 |
| `e829253d3` | R2、P16 |

## 2. 接下来的顺序

先推进第 5 期 L1b-9 与第 6 期 2c 第一批。不碰主动策略的触发和提示词。R3 统一合并共用登记，验收关闭、清空旧队列/明确保留项和重新打开，然后再做 Q0、Q1、U0、Z0。Z1 在 L1d 后独立验收。没有浏览器、没有当前构建、没装真实渠道的验收分别写明，不用一次测试替代另一项。

### 第 6 期 2c：七个环节做成可关模块

设计在 [context 种类](context.md) 3.3 节 N13–N19 和 R3 那几行，以及表后面两段（N18、N14 各自拥有后续注入；mentions 的两个文件只归 N18）。派单计划已经对照 `e829253d3` 的代码写好，每件一份说明，还没派。N14、N18 超过 800 行，各拆开：

| 批 | 件 | 分支 | 建议谁做 | 预计行数 |
| --- | --- | --- | --- | --- |
| 第一批 | N13 流程模块（已合入；周期调度拆分留 R3） | `feat/n13-flows-module` | 子代理 | 已验 |
| 第一批 | N14a 编码模块：清单和入口判断 | `feat/module-coding` | 本机 Opus 子代理 | 600–800 |
| 第一批 | N18a 关注模块：清单和入口判断 | `feat/module-intake` | 本机 Opus 子代理 | 600–800 |
| 第一批 | N14c `repo.lessons` 的 task 注入 | `feat/repo-lessons-injection` | 编码 Agent | 250–350 |
| 第一批 | N15 规则模块（已合入；旧登记留 R3） | `feat/module-rules` | 子代理 | 已验 |
| 第一批 | N16 持续跟进模块（已合入；停用期间积压的处理留 R3） | `feat/module-situations` | 子代理 | 已验 |
| 第一批 | N17 有人找你模块（已合入；共享登记留 R3） | `feat/n17-mentions-module` | 子代理 | 已验 |
| 第二批 | N14b 编码的接口（四十多条逐条搬权限） | `feat/module-coding-routes` | 编码 Agent | 350–450，等 N14a |
| 第二批 | N18b `cases.near`、`cases.playbook` 注入 | `feat/cases-injections` | 本机 Opus 子代理 | 350–500，等 N18a |
| 第二批 | N19 简报、周报、长任务 | `feat/module-supervise` | 编码 Agent | 450–600，等 N13、N14a |
| 之后 | R3 2c 集成 | 集成测试用 `feat/context-off-2c` | 本机 Opus 子代理 | 等上面全部 |

- **做法照 2b**：清单写在环节自己的 `module.ts`，列进 `src/app/module-list.ts`；角色、运行种类、定时 id 不改名，定时用 `adopts` 接管旧行。`main.ts`、`kernel/agent/jobs.ts`、`kernel/agent/jobs/periodic.ts` 归 R3，N 项一行不改；关着必须停的在被调函数入口判断，R2 已经用 `consumerActive` 拦过的不重复判断。
- **合并时的重叠**：都在共用的登记文件上，几件各删各的，或在同一行删不同的名字。最挤的是 `src/kernel/agent/role-catalog.ts` 的 chat、work 两组，`src/kernel/agent/run/run-kinds.ts` 三行，`src/app/agent-tools.ts` 117–135 行（四件挨着），`src/kernel/identity/routes.ts` 同一个数组，`test/context/declarations/guides.test.ts` 69 行（N14c、N18b 改同一行）。编码的 `code.ts` 现在 779 行，N14a、N14c 合完不能超过 800。
- **计划里先定下的**：N14c、N18b 各在 `src/app/context-code.ts` 的 seal 之前加一行引入、一行调用（设计说这个文件归 R3，但不加过不了 seal），R3 再正式化；规则和关注的接口只把规则键放进清单，登记留在 `server.ts`（实现文件引入别的环节，挪进模块会涨分层基线）；成员查看和收回“以我身份跑”的同意在规则关着时照常可用。
- **R3 要做的**：删掉三个核心文件里已由清单接管的登记；`flowReminders` 拆成事项和阶段两次调用；决定模块之间的 `requires`；`curate`、`kb-scout` 挪到飞书模块；补一份 2c 模块一起关、两两关、再开的集成测试；工具分组和拉取清单里只剩模块工具的名字收拾一遍。

### 第 6 期最后一波

- Q0（预设、`omem context enable/disable`、`/api/context`）等 R3；Q1（场景包带预设）等 Q0。
- U0 是网页的模块和种类开关，等 Q0 的接口，由本人或本机 Opus 子代理做，不交给编码 Agent。
- Z0 三套预设的真实启动验收最后做。

### 第 5 期收尾

- **L1b-9 已合入**：飞书模块接管安装向导、重启提示和仅实例主人可见的私聊命令设置。模块关闭时不探测飞书登录、不进设置向导，核心命令接口不返回 `privateChat`。原字段权限和现有配置格式不变。
- **剩下的直接读取**：`hooks/{chat,doubao,intake-chats,kernel,sessions}.ts`、`module/{cli,http}.ts`、`docs/doc-access.ts`、`tools/administration.ts` 里约 20 处还读 `app.config.lark`，不在 L1c 的三批里。L1d 搬 schema 之前要一起改成 `larkConfig`。
- **L1d-0 已合入**：测试夹具统一经 `testLarkConfig` 获取可写的模块段。核心旧 schema 的形状断言和故意构造的原始异常输入不改，由 L1d 单独迁移或保留。
- **L1d**：飞书 schema 和 `DEFAULT_SIGNATURE` 搬进 `src/adapters/channels/lark/module/config.ts`。到那时 `larkConfig` 改成模块加载时解析一次；现在它直接返回核心解析的段（`a1dffe3a0`）。
- **Z1**：关飞书、开 Telegram 的端到端。等 L1 收尾。

### 不做的

N10c（需求做成模块）：本人 12-18 定了需求留在核心，以核心登记。

## 3. 合并时要注意

做法和固定要跑的检查见进展页第 4 节。这几天新踩到的：

- **按交办报的分支名合**，不要合子代理工作区自己的 `worktree-agent-…` 分支；合完看 `git diff --stat HEAD~1` 不为空。`b53c976c4` 就是这样成了空合并。
- **测试要带够目录**：
  - 动飞书的，加 `test/kernel/channels`、`test/kernel/tools`、`test/kernel/config`。L1c 那次只跑了飞书目录，三条红到流水线上才发现。
  - 模块化的，加 `test/context/declarations/`、`test/kernel/extension-points.test.ts`、各 `module-*-off` 测试。
  - 场景 B 端到端（`test/e2e/proposals-team.test.ts`）要先构建，本机有 chromium 才跑，约 80 秒。本机缺浏览器或构建时可跳过并写回执；独立 `team-browser` CI job 安装 Chromium、全新构建，缺前置即失败。严格模式隔离验证通过，远程 CI 待触发。
- **写测试别依赖当天日期**：“今晚”这样的时刻在文件里只算一次。每次调用都重算的话，测试跨过 UTC 零点会出错（`492f51dc9`）。
- **流水线偶发**：`test/kernel/peers/peer-sh.test.ts` 一条 20 秒超时；V8 自己崩（`Check failed: jit_page.has_value()`）。重跑就过，和改动无关。
- **只在 Windows 本机红的**（流水线上过）：`redact-check` 2、`item-takeover` 3、`command-trouble` 4、`command-learning` 1、`credential-report` 1、`listen-ai-class` 1、`lark-send-file-path` 3、`lark-wiki` 1、`vectors` 2、`module-memory-off` 1、`restart-kill` 2、`own-run` 1、`mount-plan-golden` 7、`sandbox-conformance` 2，以及 `acp-permission`、`choose-ai`、`spawner*`、`code-round-sync`。拿不准就撤掉改动对照跑一次。

## 4. 留下的口子

第 5 期和 R2 留下的按项写在进展页（第 2 节“留给本人看的”、第 3 节“R2 留下的”）。另外几件：

- `src/kernel/channels/citation-readers.ts` 旁边的 `citationPositions.fetch` 扩展点现在没人用，之后删掉或改定义（用它会新开 lark-cli 上下文，丢掉成员同意的检查）。
- 设置页的搜索索引里没有 `members.librarySpace`（全库空间）。
- `test/kernel/modules/context-module-integration.test.ts` 里定时器有先后竞争，偶尔会慢；没修。
- 场景 B 的 CI job 强制构建本次检出，不复用旧产物。本机单独执行前也要重新构建，否则测试仍可能指向旧产物。
- 通知链接仍指 `#/ui/<askId>`，由网页桥接到统一详情（P4 当时有意没改）。

## 5. 要本人做或定的

- **部署和验收分开记**：标明实际构建提交、重启及健康验证、未验证的外部场景。大批切换前留回退产物；重启后检查未接回的运行，只重试确认未完成且可安全重试的任务。
- **真实环境没走过的**：真实飞书上的命令审批卡、有人找你的提醒和草稿、会议卡、材料分享到团队空间再收回；Telegram 的按钮卡；场景 B 用真实模型跑一次；成员用自己的账号付费（Linux 沙箱里）。
- **设计偏离要看一眼的**：进展页各节的“和设计不同的地方”“留给本人看的”。
- **2c 开工前最好定的**（都有推荐，不定也不挡第一批，按推荐做）：

| 问题 | 推荐 |
| --- | --- |
| 流程关着时事项跟进停不停 | R3 拆开 `flowReminders` 后照常跟进；在那之前和今天一样跟着停 |
| 哪些规则算业务规则（规则模块关着时停） | 只留 Agent 的临时叫醒；持续跟进、插件、网页观察、内置巡检的规则都停 |
| 模块之间的 `requires` | 持续跟进依赖规则和关注；研究依赖流程；方案、研究、界面设计依赖编码 |
| N14c、N18b 动 `context-code.ts` | 各加两行，R3 正式化 |
| 关注关着时 `expireContexts` 等数据维护 | 照跑，事项和持续跟进的关注也靠它们 |
| 有人找你关着时的草稿卡 | 失效，再开后不补 |
| 编码关着时设置里的评审检查 | 跟着模块不可用；若设置页因此打不开，改成留核心 |

## 6. 这一轮替本人定的

都是按“不等价就不换、只加可选项、不改现有行为”判断的；要改哪条直接说。

- `larkConfig` 不再重新校验整段，也不按模块开关拦。原来直接读 `app.config.lark` 不校验，正在设置的绑定会出现重复的机器人 id；成员的飞书连接在模块关着时也要读。
- 沙箱密钥：模块清单还没加载时拒绝算要挡的密钥（L1b-5），免得清单为空时一个都不挡。
- 额外机器人的 `ownerOpenId` 不在 `resolveIdentity` 里认人（L1b-10）。
- 采集路由：`between` 范围照旧按 `oc_` 会话 id；飞书关着时没有会话绑定和副本，照模块关闭的定义。
- R2：`context.disabled` 的用法这次没写进文档站。文档站本来就没写 `modules.disabled`，等 U0 网页开关做完一起写。
- P16：没有构建产物时和没有浏览器一样跳过。`check` 先跑测试再构建，装了浏览器的新检出原来会在这里失败。
