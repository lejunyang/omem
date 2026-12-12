---
title: 2026-10-13 之后的变化
summary: 本 Wiki 生成之后加进 omem 的功能和修正，这里只留最近的；更早的按时间段放在同目录的归档文件里。读其他页面时遇到对不上的地方，先看这里。
kind: reference
updated: 2026-12-13
---

## 2026-12-13　谁能撤销分享？

消息发出的引用快照归运行受益人。规则只借成员登录时，仍由本人撤销。评审链接归发起分享的人。引用只取原运行范围与当前权限的交集，补授权不会扩大旧运行的范围。见 `test/kernel/identity/shares.test.ts`。

## 2026-12-13：谁的通知反馈会影响下一次提醒？

后台任务查本次服务对象的通知和反馈。列通知、标已读、查连续批准次数也要传具体账号。附件、会话和提议的调用者漏传账号时，类型检查会报错。

## 2026-12-13：怎么防止新任务又默认归本人？

`createRun` 在写库前拒绝空用户。旧版子运行仍按当初的父运行找回账号，名额和检索记录算给发起人。

结构测试检查每处 `createRun` 的用户参数，写死本人、在空值时退回本人或漏传都会报出调用位置。`src/kernel/identity/` 以外的 `OWNER` 引用也有独立的上限。

## 2026-12-13：另一台 omem 请教 Agent，接收方记在谁名下？

接收方把运行记在对端服务账号下，本机提供模型。每次请教只读当时共享的空间，撤掉 Agent 或空间授权后，旧请求取不到答案。配对设备直接调工具时，记录认证调用者。

## 2026-12-13：谁能确认一句话起草的 AI 规则？

有权查看和编辑 AI 设置的成员可以从设置页或对话发起。预览只发给发起人，改稿沿用他的账号。收回编辑权限后，旧卡不能再改设置。只有查看权限的成员可以看规则，不能起草。

## 2026-12-13：同一空间里两个人的指标会交给谁？

Agent 按账号和空间分开采集。成员改查法后用自己的账号取数，单改门槛不换人。收回写权限后，已经排队的也不能再取。插件仍按绑定的连接取数。

## 2026-12-13：哪些任务还要核对本机账号？

设备接活要有仍有效的配对。Git 认领会带上本机账号的在办事项，任务范围缩小后不再沿用原来的候选。持续跟进只从本人办完的事项学习，发提议前核对收尾运行。见[运行归属](../../../docs/v2/restructure/identity.md)。

## 2026-12-13：谁来归档材料、核查线索和写 Wiki？

成员个人空间里的材料归档、补写问法、线索核查和提名写作都归成员。写页只读这批提名能用的依据。跨空间迁移旧页面和回扫回答仍由本机账号统一办理。

## 2026-12-13：点了卡片，后续任务算谁的？

点击人只负责给出选择。会话和后台任务沿用原账号。成员接手的任务不带本人的规则原话或上一轮临时借用的工具。借用登录时发的卡不能接着办，排队后撤权也会停。见 [第三期运行归属](../../../docs/v2/restructure/identity.md)。

## 2026-12-12：远程页可以打开 Android 设备

**怎么用**？本人在远程页新建会话时多一种“设备”：列出连在 omem 所在机器 adb 上的手机，或按 `host:port` 连一台开了无线调试的，打开后看实时画面、点按、滑动、按导航键、输入文字。画面和操作由 ai-auto-android 的 `aactl assist` 提供（启动约定和 `aad assist` 相同，宿主照旧转发到 `/remote/<id>/`），程序在 设置 → 设备 → Android 设备 或 `omem setup device` 经 osdk 安装，安装包自带 adb。设备会话只有本人能开，可以像浏览器会话一样交给成员只看或操作，没有录制、网址导航和剪贴板同步。机器只装了 `aactl` 时，页面跳过浏览器资料和桌面编码检测。本人能打开手机、调画质，获授权的成员只看到交给自己的设备会话。

**设备池怎么接**？插件声明 `permissions.deviceProvider` 并用 `api.deviceProvider` 注册 `list` / `acquire` / `release` / 可选的 `renew`（`packages/plugin-sdk/server.ts`，进程内和隔离运行都支持）。打开时宿主以开会话的人占用一台（默认 15 分钟）、连上 ADB 再起画面；有人看时提前续期。到期还没续上就断开画面。关会话、设备掉线、占用后启动失败或正常停用插件时，归还本次占用的设备。占用和归还记 `audit_events`。来源说这台设备本来就由这个人占着（`held`）时，关会话不归还；打开前已经连着的 ADB 端点关会话时不断开。

**代码在哪**？`src/adapters/remote/devices/`（`aactl.ts` 调命令，`leases.ts` 管占用）、`src/adapters/remote/sessions.ts` 的 `openDevice` / `openProviderDevice`、`src/core/tools.ts` 的 `deviceControl`；前端 `web/src/modules/remote/components/RemoteDevices.vue`（设备选择）、`RemoteViewerSettings.vue`（画面设置，从 `web/src/modules/remote/views/Remote.vue` 拆出）、`web/src/modules/remote/lib/devices.ts`。接口和清理规则见 `docs/v2/adapters/remote.md` 的“设备接口与设备来源”，回归在 `test/adapters/remote/devices/remote-device.test.ts`、`test/adapters/remote/devices/web-remote-devices.test.ts`。Agent 现在没有操作设备的工具。

## 2026-12-12：Windows 上成员的 API key 后端配置存在哪里？

Codex 和 Claude Code 按成员写到 `agents/keyed-users/<成员>/`。`keyedHome` 现在按系统路径分隔符识别这个目录，避免在 Windows 上误用本人的 `agents/keyed/`。

## 2026-12-12：重构方案和结构守卫

**第二期搬了哪些文件**？29 批已经归组。运行时在 `src/kernel/agent/`，材料、检索、Wiki、记忆和事项在 `src/context/`，业务环节在 `src/loops/`，渠道在 `src/adapters/channels/`。测试按同样的层和模块找。目录和文件都已达标，25 个文件、800 行的上限不变。

**网页从哪里看**？各模块的页面、组件和前端库在 `web/src/modules/`，公共控件在 `web/src/ui/`。页面地址和模块开关不变。代码索引设置里的基线分支标签在窄屏上也能完整显示。

**工具和角色从哪里加载**？`src/app/agent-tools.ts` 依次登记常驻工具，`src/app/module-code.ts` 加载随开关启停的模块。调用和权限检查仍经 `src/agents/tools.ts`。角色目录由 `src/kernel/agent/role-catalog.ts` 登记，共用说明在内核的 `roles/` 下。

**发布包带了哪些文件**？构建后用 `npm pack --dry-run --json | node scripts/restructure/check-package.ts` 核对。设计插件的清单、3 份档案和 5 个技能都在模块的 `plugin/` 下。构建版从 `dist/plugins/` 载入独立插件的代码，英语插件带上默认关闭的每日学习规则。升级脚本从 `dist/src/kernel/db/sql-driver/` 加载 PostgreSQL 驱动。

**在途分支怎么合**？先按 `docs/v2/restructure/move.md` 预览并重跑搬迁脚本，再用 `node scripts/restructure/move-module.ts --all --check` 检查有无遗漏。SQL 覆盖率脚本会递归查找各模块的测试。

**迁移后怎么复验**？按 `docs/v2/acceptance.md` 的“模块搬迁”检查工具表、路由和打包内容。Figma 测试入口会检查有没有选中测试，全文检索评测会检查排序参数是否接入，安装包从根目录读取 StartLux 工程。

- **关闭内置模块后发生什么**：重启后，网页按模块隐藏入口和设置，随带插件和改过的档案暂停使用。工作进程取消排队的原型和修复任务，旧卡失效。重新打开保留数据和档案。Mock 的接口、拉取条目和预览钩子归自己的清单管理。验收从 `test/kernel/module-off.test.ts` 和 `module-roles.test.ts` 开始。

- **M4 关闭设计模块后仍可交付任务**：交付检查和原型转正监听先读模块开关，关闭时不读取模块配置、不查界面规范、不做自动对照。单项交付继续标成完成，原型阶段正常记录且不再产生模块关闭的挂钩警告。读实现从 `src/loops/uidesign/finish-lint.ts`、`compare-migrated.ts` 开始；假 ACP 交付及阶段回归见 `test/kernel/module-config.test.ts`。

- **M4 保存其他设置时保留模块配置**：公共 `configSchema` 改为保留顶层扩展键，`Config` 继续按核心严格结构推导。成员助手等保存入口再次解析配置时，设计模块的关闭选项及其他模块值不再被删除。读实现从 `src/core/config.ts` 开始；回归见 `test/kernel/module-config.test.ts` 的公共解析和成员设置 HTTP 用例。

- **M4 模块配置和命令行**：实例配置的模块顶层键在解析和三方保存时保留，核心类型保持严格结构。模块用自己的 schema 读取缺省值，设置分区按清单和启用集合重算；关闭时不返回模块配置、拒绝修改，文件原值保留。设计模块的配置和 `uidesign lint` 移到 `src/loops/uidesign/module/data.ts`，CLI 执行时由宿主统一检查开关。读实现从 `src/kernel/modules/config.ts`、`src/auth/settings-sections.ts` 和 `module/data.ts` 开始；验收见 `test/kernel/module-config.test.ts`。`setSceneCapture` 待 M1 合并后在 `module/start.ts` 补一行。

- **T5 三条路径的编码限制**：“有人找你”的处理、`run_agent` 借工具和规则交办在调用时读取最新的编码启动与角色工具标记。设计模块开启、关闭、重开后，`uidesign_fix` 和 `uidesign_proto_promote` 均不能从这些路径启动编码轮。入口在 `src/mentions/mentions.ts`、`src/agents/tools.ts`，运行桩回归在 `test/kernel/module-code-boundaries.test.ts`；模块宿主初始化顺序保持。
- **M1 关闭模块时仍可管理权限**：角色和成员覆盖按全部模块声明校验名称、全局与空间作用域。关闭模块后仍可保存原权限，权限目录和实际授权继续按启用集合生效。从 `src/auth/capabilities.ts` 的 `declaredCapability`、`src/auth/permissions.ts`、`src/auth/http.ts` 读起；回归在 `test/kernel/module-routes.test.ts`。
- **M1 设计模块迁移**：设计模块的十组路由、41 条规则和三项权限搬到 `src/loops/uidesign/module/http.ts`、`module/access.ts`；修复与转正监听、预览批注和 Mock 钩子搬到 `module/start.ts`。这些部件在调用时动态加载实现，核心三个文件不再引用设计模块。主程序在 worker 前等待模块启动；独立服务器使用同一个启动部件，预览行为保持。清单的 `start` 返回类型支持异步停止函数。
- **M1 宿主接通模块声明**：权限项、接口规则按启用集合重算，权限关闭后对所有人失效而原授权保留；接口在核心路由之后登记，公开规则跳过登录。`GET /api/modules` 向登录用户返回启用模块。`finish_task` 和运行工具权限遍历模块声明的两个扩展点，设计模块登记原处理者。从 `src/auth/capabilities.ts`、`src/auth/routes.ts`、`src/kernel/tools/module-hooks.ts` 读起；关闭和恢复的入口测试在 `test/kernel/module-routes.test.ts`。

方案在 `docs/v2/restructure.md`：代码分成内核、context 种类、环节、适配四层，“本人”改成按人和空间的主体，提议与晋升并成一条通路，分七期做。第 0 期先加守卫，不改任何运行行为。

- **模块自己的迁移链和拉取清单（M2）**：从 `src/kernel/modules/migrations.ts` 读起，SQLite 在核心链后逐版事务升级，版本单独记录，关闭仍升级。PostgreSQL 的初始化、检查和升级在 `src/core/sql-driver/schema.ts`，生成器支持模块版本。`src/core/pull-data.ts` 合入全部模块的表；设计的七项拉取规则与两张本机表归到 `src/loops/uidesign/module/data.ts`，结构版本表不拉取。

- **依赖方向**（`scripts/structure-layers.ts`、`test/structure/layers.test.ts`）：`RULES` 给 `src` 下每个文件定层和模块；下层引入上层、环节之间或适配之间直接引入，按模块对计数，只减不增。新文件直接放进 `src/<kernel|context|loops|adapters>/<模块>/`，没有归属的文件报错。
- **体量和写死的东西**（`scripts/structure-inventory.ts`、`test/structure/inventory.test.ts`）：目录直接文件数上限 25、源文件上限 800 行、`OWNER` 标识符总数、渠道之外引入渠道实现的文件清单，都带基线。
- **要涨时**：两个脚本各有 `--update-baseline`，提交说明里写原因；`--report` 打印现状。基线数字记在方案第 14 节。
- **为谁做、用谁的登录和 AI 账号？** 第 280 版用 `runs.beneficiary_id`、`identity_id`、`payer_id` 分开记，原用户仍在 `user_id`。换人须有本轮授权，重启不会恢复旧授权。付费人跟随主模型账号，远端代跑留空。升级与重排见 `test/kernel/run-subjects.test.ts`。
- **等消息的规则算谁的？** 本机账号负责等消息、延时和等群里回应。规则换空间后旧等待停止。成员自己的关注调用预查时，命令也按这位成员的权限检查。
- **规则转交的工作算谁的？** 替成员做时，档案、编码和评审归成员。只借登录时归本人。转交档案时不把本人的原任务、完全访问权限和临时指定的 AI 交给成员。验收见 `test/kernel/delegated-identities.test.ts`。
- **谁能决定是否继续评审或应用？** 交办用户仍须能访问相关空间。普通交办查编码权限，只改样式的交办查原仓库的样式授权。原任务和新任务分属两个人时，编码报告留在交办用户的会话。见 `test/kernel/decisions.test.ts` 和 `test/kernel/code-identities.test.ts`。
- **谁能批准这次交办？** 规则替成员交办，成员在本次授权期间能批准。换过身份再换回来，旧卡也已失效。多人提问保存发卡时的名单，网页答卡和延迟执行时再查权限。多位管理者共用一条提问，其他收件人从第 281 版起按用户建索引（`src/kernel/asks/recipients.ts`）。
- **成员发起的运行归谁？** 单页写作、手动巡检、整理记忆和同步目录按请求人归属。切分支和换目录会先检查能否编辑材料，同步后的巡检另查 Wiki 写入权（`test/kernel/space-sync-identities.test.ts`）。`/as` 单次交办看谁发了消息，摘要看会话归谁。记忆和 Wiki 目录的下一批沿用当前运行的用户，按当时的授权重算范围。验收见 `test/kernel/run-identities.test.ts`。
- **同一群有几份副本，附件写到哪里？** 写回采集时的那一份。本人采集不会把成员的个人副本搬进团队。私聊指令还要核对原登录，访客只读仍然开放的空间，知识库建议由本人的全库任务提交。
- **谁接着处理群里的问题？** “有人找你”按收件人回查。成员自己关注的群由成员的会话接着看，撤权后不能再跟进。整理经验只用本人的关注，提交前重查当前空间。
- **成员写的页面由谁抽检？** 全库抽检和改写用本机账号，记录保留原作者。核对中途有人改页或换了定级，旧结论不会覆盖新版本。见 `test/kernel/identity/quality-audit.test.ts`。
- **同一个项目里，谁的交办会进我的周报？** 近况和周报按受益人挑编码交办，流程看事项归属。巡检和夜间整理也只带自己的提醒和发言。见 `test/kernel/identity/personal-schedules.test.ts`。
- **整理旧材料时谁能接着做？** 只有发起人能查看、调速、暂停或继续任务。每批重新核对空间和材料权限，补读和失败提醒仍归发起人。见 `test/kernel/digest-identities.test.ts`。
- **成员的标注和记忆谁来维护？** 定时任务按空间主人排队，手动整理目录用发起人的权限。标注送审后收回材料权限，原结论不能再写入。见 `test/kernel/maintenance-identities.test.ts`。
- **另一台设备拉到多人提问后还能答吗？** 只带回提问历史和收件人索引。待处理的副本仍会取消，原设备答完后再拉能看到结果，撤权后不再列出。见 `test/kernel/peers/pull-complete.test.ts`。
- **本机命令和另一台设备派来的试验归谁？** 本机直接操作数据目录的命令明确记录本人。试验只接受本人的认证，启动、取结果、取消都要核对归属。令牌客户端仍按登录者处理。
- **管理员离线，谁能采纳成员的技能？** 空间管理者从通知或待办打开提议，按成员确认的团队版决定。全库交给有 Agent 管理权的人。采纳时复查权限、引用和个人副本的版本。见 `test/kernel/skill-share-review.test.ts`。
- **本机安装的技能由谁整理？** 手动发起、定时整理和续轮都核对本机账号。团队技能的管理员不能代管本机目录。见 `test/context/skills/organizer-user.test.ts`。
- **谁能点选复盘题？** 有 Agent 管理权的人可以启动常规批次，点选问题和处理建议只给本人。收题、重答和采纳都检查归属，混合会话遇到成员的轮次就停。见 `test/kernel/study-identities.test.ts`。
- **成员的 Wiki 谁来维护？** 个人空间的巡检、目录整理和夜间查证用成员的账号。写作和核对都受排队时的范围和当前授权限制，巡检也会过滤受限材料。核对结束前撤权就不发布。见 `test/kernel/wiki-identities.test.ts`。
- **谁能把角色和档案交给模型？** 合并内置角色和复盘档案都会读到私有内容。只有本人能发起，执行前还要核对运行归属。命令行和网页共用合并任务，通知带运行 ID。验收见 `test/context/profiles/private-jobs.test.ts`。
- **共享会话里的唤醒归谁？** 只借登录时归本人，为成员做时归设定当时的成员。名额和去重分人算，只有同一用户在同一空间的普通轮次能接收补充消息。换档案不借之前的会话或渠道权限，回传前再查发言权限。验收见 `test/kernel/wake-identities.test.ts`。
- **谁可以接着原来的工作重试？** 网页重试和编码卡片都以原运行为准。本人代成员点重试，下一轮仍归成员。编码续轮核对原交办和长任务的用户，停用后不能重试。验收见 `test/kernel/retry-identities.test.ts`。
- **拆批后还归原来的人吗？** 整理按用户和空间合并，超过 40 份后续批和对比任务都保留原用户。事项收尾的进展和到期检查按事项主人排队。验收见 `test/context/sources/import/ingest-queue.test.ts` 和 `test/context/items/item-expiry.test.ts`。
- **“本人”的盘点** 见 `docs/v2/restructure/owner.md`，包括显式 `OWNER` 的分类和只给本人的 262 条接口规则。搬迁后用 `node scripts/restructure/identity-inventory.ts` 按语句匹配原复核记录，同时查找 SQL、权限函数、个人空间和运行参数里的隐式身份。结果和待复核项见 `docs/v2/restructure/identity.md`。 用 `node scripts/restructure/run-identity-guard.ts` 检查有没有漏传用户的新调用，修复后用 `--update-baseline` 收紧清单。
- **工具可以写在模块里了**：登记表在 `src/kernel/tools/registry.ts`（`def`、`tools`、`Tool`），空间范围函数在 `src/kernel/tools/scope.ts`；设计模块的 `uidesign_*`、`figma_canvas_*` 共 20 个工具搬到 `src/uidesign/tools/`，行为不变。新工具写在所属模块的 `tools/` 下；旧工具用 `scripts/restructure/move-tools.ts` 搬。`OWNER` 的守卫改成只数使用处，拆文件不影响它。
- **内置模块能关**：设置 `modules.disabled`（如 `["uidesign"]`）关掉一个内置模块，重启后它的工具不在登记表里（打开数据目录时按启用集合同步，命令行入口也一样），依赖它的模块一起关。模块清单的类型在 `src/kernel/modules/manifest.ts`，全部模块列在 `src/app/module-list.ts`，宿主在 `src/kernel/modules/host.ts`（排序、成环检查、`syncModules`、`extensions`）；工具文件用 `moduleDef("<模块>")`（`src/kernel/tools/registry.ts`）。模块的工具分组和标记写在清单的 `toolGroups`、`toolMarks` 里（`src/uidesign/module.ts`），`src/agents/tool-help.ts` 里不再有设计模块的条目。现在接了设计（`uidesign`）和 Mock（`mocks`，`src/mocks/module.ts`、`src/mocks/tools/`）两个模块，撤的是工具、分组和标记；命令行 `omem modules`、`omem modules disable <id>` / `enable <id>`（`src/app/cli-modules.ts`）；`GET /api/me` 带 `modulesOff`，网页据此隐藏关着的模块的导航项和页面（`web/src/lib/caps.ts` 的 `moduleOn`），没有设置界面。
- **核心路径改成登记点**：`jobs.ts`、`code.ts`、`code-branch.ts`、`review.ts`、`lark-bot.ts`、`plugins/blocks.ts`、`plugins/sandbox.ts`、`core/spaces.ts` 不再引入设计模块，改为遍历 `extensions(point)`：`agentTurns`、`codeTurnGuards`、`reviewFacts`、`workspaceHolders`、`replyClaims`、`pluginProbe`，空间设置走清单的 `spaceSettings.normalize`（模块关着时改它的键返回 400）。设计模块的处理者在 `src/uidesign/module/hooks.ts`；登记点的类型用 `declare module` 写在走它的路径旁边（`src/loops/coding/extension-points.ts` 等）。`Probe`、`ProbeNode`、`Tokens` 移到 `packages/plugin-sdk/probe.ts`。模块开着时行为不变；从 `hooks.ts` 和 `test/kernel/extension-points.test.ts` 读起。
- **度量**（`docs/v2/restructure/measure.md`）：按词比对的重复度 `src` 0.87%、网页 1.74%、测试 2.99%；Knip 报的没人用的文件核对后是 0，导出候选 1,425 条多数只是 `export` 可以收窄；五个专项的注册、提议、卡片各写了几遍的对照表。只有报告。
- **模块和核心之间谁引入谁**：各张表和核心路径只引入 `src/kernel/modules/sync.ts`、`extension-points.ts`；宿主 `host.ts` 只由组装处加载；模块表 `src/app/module-list.ts` 加载完通知宿主；模块的实现列在 `src/app/module-code.ts`（`core/app.ts` 和 `agents/tools.ts` 引入）。清单只引入类型，同步要用的实现由 `src/uidesign/module/bind.ts` 绑定。加新模块时两个文件都要加一行。
- 从哪读起：方案第 3、9 节，再看两个脚本开头的注释。

## 2026-12-11：PostgreSQL 能从已有的 SQLite 库搬入；JSON 列改用 jsonb

- **搬家**：`omem setup database --import-sqlite` 把已有的 SQLite 库按批搬进刚 `--init` 的 PostgreSQL 库：派生触发器不重复写，中断后再运行接着搬，搬完推序列、比行数、抽查逐列核对，通过才写回版本，`--switch` 才改配置。说明在 `docs/v2/postgres-import.md`。常驻服务器那份 18 GB 的备份在本机搬到核对通过约 11 分钟。
- **jsonb**：PostgreSQL 上 173 个 JSON 列改成原生 jsonb（`runs.output`、`run_events.data` 留 text）：翻译层按位置保持 jsonb 或转成紧凑文本，写入去掉 jsonb 不收的 `\u0000` 和落单代理项，兼容函数直接读 jsonb 并可内联；已有库由升级脚本 0279 转换。检索漏斗 5.2 → 1.5 秒，按种类展开的统计 8.7 → 0.8 秒。
- **键顺序**：jsonb 会重排对象键，代码里比较、哈希读回的 JSON 改用 `sameJson` / `stableJson`（检查点、事项、规则和持续跟进的版本、接手批准的原操作、材料格式判断等十几处），旧的版本哈希照认。
- **bm25 长词**：PostgreSQL 的 bm25 全文索引里词最长 200 个字符；真实数据里几千字符连在一起的字母数字串曾让建索引卡在同一个片段上反复失败（SQLSTATE 54000）。

## 2026-12-11：预览命令能写明主端口

一条预览命令同时起主应用和子应用的仓库，omem 把“第一个回网页的端口”当主端口。子应用先编译好时，预览（和原型的直通端口）就转到了子应用，子应用单独打开会报错。

- **写法**（`src/agents/previews.ts` 的 `previewCommands`）：名字后面加 `@端口`，如 `主站@5555: pnpm --dir apps/main dev & pnpm --dir apps/sub dev & wait`。名字仍是“主站”，原型约定等按名字引用的地方不用改。
- **行为**（`previewRoute`）：写了的预览以它为主端口；它还没监听时预览算“还在起”，不转给别的端口。别的端口照旧经 `/~<端口>/` 打开。没写的照旧。预览的状态里多一项 `mainPort`。
- **网页**：空间设置里预览命令的说明和示例加了这个写法；设计设置里按名字选预览命令的地方认得带 `@端口` 的行。
- 测试：`test/preview.test.ts`（写法）、`test/preview-direct.test.ts`（子应用先起来时不转过去、起来后是主应用；不写时照旧）。

## 2026-12-11：助手能把链接做成二维码图

助手要把一个测试环境的页面地址发给人在手机上打开时，只能发文字。

- **编码器**（`src/core/qr.ts`，不加依赖）：`encodeQr` 按 ISO/IEC 18004 的字节模式（UTF-8）编码，版本 1–40 取装得下的最小版本，纠错 L / M / Q / H（默认 M），Reed–Solomon 在 GF(256)（0x11D）上算，分块交织、格式信息和版本信息的 BCH、定位 / 对齐 / 时序图形、八种掩码按四条罚分选最优；容量、分块、对齐位置都是常量表。装不下时报“内容有 N 字节，超过二维码的容量：纠错等级 X 最多 M 字节”。`qrPng` 画 1 位灰度 PNG（`node:zlib` 压 IDAT，自己算 CRC32，默认每模块 8 像素、静区 4 模块），`qrSvg` 出 SVG。
- **工具 `make_qr`**（分组 `media`，能力 `ask.send`，成员的助手也能用；同组的 `generate_image` 仍只给本人）：参数 `text`（≤2,000 字符）、`caption`、`level`。图存成这次运行的产物（`attachBytes`，宽至少约 340 像素），返回地址和三种用法；超过约 1,000 字节提醒码很密；只在运行里可用。
- **产物地址能直接发和显示**（`tools.ts` 的 `runArtifactFile`）：`lark_send_file` 的 `path` 和 `show` / `ask_user` 的 image 块 `path` 认 `/api/artifacts/<id>.<key>/<文件>`，只限这次运行（或同一次交办）自己的产物，别的运行的即使带着钥匙也拒绝。网页回答里直接写 `![说明](地址)`（网页的 Markdown 本来就认这类地址）。
- 测试：`test/qr.test.ts`（规范附录 I 和教程的 RS 样例、格式 / 版本信息表、40 × 4 的字节容量表、对齐位置与公式对照；测试里独立写的解码器把 160 种“版本 × 等级”各装满一次后读回，校验每块 RS 校验子全为零、八种掩码都走到；PNG 的 CRC 用 zlib 的 crc32 对照、解压后逐像素比对）。真机扫码没验。

## 2026-12-11：开直通端口之前建的预览，从页面上也能打开

本人开了 `preview.ports` 后在原型页点“打开预览”，被拒：“这个预览是在开直通端口之前开的，重新开一次就能经链接打开”。原型的预览一直用同一个 id，它的记录上没有端口；而“重新开一次”要让处理者再跑一轮。

- **当场补分端口**（`src/agents/previews.ts` 的 `adoptDirectPort`）：取票、建钥匙链接（`preview-http.ts` 的 `openBase`）和读原型详情时，没有端口的预览从端口段里分一个记到 `preview_records.direct_port`。还开着的预览马上能经它打开；因闲置或 omem 重启停掉的，点开链接时照旧由 `resumePreview` 重新起来。被人停掉、被顶掉、按路径打开的不补。
- **场景链接按现在算**（`src/uidesign/protos.ts` 的 `withSceneLinks`）：版本里存的场景链接是交版本那天的（当时没有端口就是空的）。原型详情接口和 `uidesign_proto_status` 改成读的时候按预览现在的地址重算，地址用访问者进来的主机名。
- 测试：`test/preview-direct.test.ts`。

## 2026-12-11：每次推送都跑测试（CI），顺带修掉三处机器忙时才出现的问题

新增 `.github/workflows/ci.yml`：每次推送和 PR 都跑类型检查、分四组的 vitest 和 Chrome 扩展检查，`publish.yml` 先跑它再发布。CI 固定在 ubuntu-24.04（26.04 没有 python3-fuse，数据视图起不来），装 python3-fuse，从源码装 bubblewrap 0.11（24.04 自带的 0.9 没有 `--overlay`，HOME 的可写层起不来），并放开 AppArmor 对非特权用户命名空间的限制。Node 用 `osdk.toml` 锁的版本。

在 GitHub 的机器上跑出三处产品问题：

- **挂载计划遇到读不了的目录**（`src/agents/mount-plan.ts`）：要快照的上级目录（比如属主 root、权限 0700 的 `/run/podman`）打不开时整个沙箱起不来。现在跳过读不了的目录，配置和遮蔽路径的 `stat` 同样。
- **插件运行器到时限没取消外部作业**（`src/flows/plugin-runner.ts`）：按时限设的定时器可能比 `Date.now()` 早一毫秒到，处理器当成别的超时，阶段停下但外部作业没取消，备注是原样的 `TimeoutError`。现在时限定时器到了就算到时限。
- **接收成员沙箱的提交偶尔失败**（`src/agents/member-git.ts` 的 `importPack`）：`git index-pack` 读到包尾校验和就退出，不等输入结束；线程池忙时文件流还没读到结尾，复制就报 “Premature close”，有效的提交被拒。现在以 index-pack 的退出码为准，复制的错误只在它也失败时才算。

其余失败都是测试本身的问题（依赖本机环境、同一毫秒的先后、过期的夹具、没断开的连接），只改了测试；检索统计六万次查询的门槛从 1 秒放宽到 2 秒。

## 2026-12-11：斜杠命令可以连着写几个

本人在飞书发 `/opus5.5 /topic`（用这个 AI、新开话题）时只有开头的一个命令生效，`/topic` 被当成给模型的话。

- **能连的命令**（`src/agents/commands.ts` 的 `Command.chain`）：`opens`（`/new`、`/topic`）开新会话或话题，`sets`（`/ai`、`/model`、`/agent`、`/as`、`/mode`、`/space`）改这个会话怎么答；按后端、模型或组名选 AI 的命令也算 `sets`。没写 `chain` 的（`/status`、`/search`、`/remember`……以及以后新加的）只能单独用，后面的 `/词` 是它的文字。
- **切分**（`parseCommandChain`）：只看消息开头连着的命令。第一个命令之后，下一个 `/词` 是能连的命令或认得出的 AI 名才算新命令，否则（路径 `/tmp/a.txt`、`/status`、不认识的词）归前一个命令；`/new`、`/topic` 自己带了文字、AI 名后面跟了问题时，连写到此为止，剩下的整段是问题。所以 `/opus5.5 讲一下 /topic 命令怎么用` 只认开头一个，`/new /status 是什么意思？` 的问题仍是 `/status 是什么意思？`。
- **执行**（`runChain`）：先全部解析，核对 AI（不认识的模型、对得上几个模型、不可用、规则不许）后才动手；`/new` 或 `/topic` 先执行，其余按写的顺序作用在开出的会话上，所以写的顺序不影响结果；问题交给最后那个会话，带 AI 时这一轮也带 `turnAi`。两个开会话的命令写在一起时都不执行。
- **回执**：没有问题时几条回执合成一条回复；有问题时和单个命令一样记进这一轮的步骤。中途某个命令没生效（设置类命令的失败改成内部的 `refuse`，单独用时回复的话不变）就停下，回执写明哪些已经生效、哪个没生效、后面哪些没执行、问题没交给 AI；已经开出的会话或话题留着，回执发在那里。
- **其他**：`/topic` 在连写里可以不带任务，开出话题后回“已开新话题”；`/model` 在连写里不弹模型卡片。快捷命令仍只展开开头的那一个，展开出来的文字里有几个命令同样连着生效。访客和别人的补充：连写里有选 AI、`/ai`、`/agent`、`/model`、`/topic` 任何一个时整条当普通文字。
- 测试：`test/command-chain.test.ts`。
## 2026-12-11：建规则时能指定空间，成员也能让助手建规则

本人在私聊里让助手建规则，规则只能落在个人空间：`save_rule` 没有空间参数，要放到业务空间得本人去规则页挪。

- **`space` 参数**（`src/agents/tools.ts` 的 `save_rule`、`ruleSpace`）：给了就用它，`rule.spaceId` 也认，参数优先；新建不给时用本会话的空间，改规则不给时沿用原空间（本人改全局规则仍是全局，以前会被挪进本会话的空间）；给了别的空间就是挪过去，原空间和新空间都要能放规则。写不了的空间报错里列出这次能放规则的空间；回执写明建在 / 挪到哪个空间。
- **成员**：原来有“改规则”的成员就能用 `save_rule`，只是规则只能落在会话所在的空间；默认的成员预设没有“改规则”，工具不在他的运行里。现在他能把规则放进这次能访问的任一空间。新建和停用的规则仍保持停用、确认卡片只给系统主人；投递会话、转发目标、以谁的身份运行、完全访问、脚本的限制都不变。
- **挪走已启用的规则要重新确认**（`src/rules/store.ts` 的 `persistRule`）：不是主人的人把已启用的规则换了空间，规则变回停用并发确认卡片给系统主人；网页保存同样。
- **报错说清去哪开**（`src/auth/tools.ts`）：按人给的能力（“改规则”这类）不够时，报错写着要主人在 设置 → 成员 打开哪一项。
- **`list_rules` 能列别的空间**（`space`：空间 id 或 `all`）：原来只列当前空间和全局的，本人在私聊里想挪业务空间的规则时拿不到 id。每条带所在空间；不是主人的人（包括有“改规则”的）只看得到他能访问的空间里、条件没指向别处的规则。“看规则”和“改规则”是两项权限，只开后一项列不了。
- **网页保存也查空间**（`src/server/http.ts` 的 `saveWebRule`）：成员经 `POST/PUT /api/rules` 不能把规则放进他不在的空间（403），也改不了他看不到的规则（404）。原来这里不查。
- 文档：`docs/v2/rules.md`“助理也能建规则”一节、`skills/omem/references/owner.md`、`site/features/rules.md` 补充说明。
- 测试：`test/rule-space.test.ts`（本人指定空间、挪空间、全局规则不动、越界被拒；成员建成待确认、越界被拒、没权限的报错、投递会话 / 转发 / 以谁的身份运行被拒、挪走已启用的规则要重新确认），`test/situations-chat.test.ts`（本人用 `save_situation` 的 `space`）。

## 2026-12-11：简报的几种做法并排做成原型，设计同学看着页面选

设计助理交 `choice` 简报时只有文字选项，设计同学要自己想象差别；要看页面得有人另外发起原型，而一个仓库同时只能开一个预览，几种做法各开一个原型也比不了。

- **简报带原型**（`src/uidesign/briefs.ts`）：`uidesign_brief` 的 `choice` 可带 `prototype_in`（业务仓库空间）。宿主当场发起一个原型，简报的选项就是要并排做的做法；发起不成时简报照常交，结果里写原因。
- **一个原型里并排做**（`src/uidesign/protos.ts`）：做法写进原型的任务，处理者用地址参数切。场景多 `option`（演示哪一种）和 `value`（放进地址的场景值，几种做法共用一个 Mock 场景时和 `name` 不同）。带两种以上做法的版本按做法列场景，不发确认卡，也不能确认。`uidesign_proto_start` 也能直接给 `options`。
- **换卡片、收敛**：版本交了以后每个选项记上链接和截图，设计同学的卡片换新，这一轮的会话收到 `[原型]` 消息（`protoOptionsReady`）；他选定后宿主让同一个处理者只留那一种（`narrowProto`），那一版照常确认。
- **网页**：原型页的场景标上做法，并排的一版不显示确认按钮；简报页能显示宿主存的截图。
- 档案 `uidesign-assistant`、技能 `uidesign-intake` 和 `uidesign-prototype`、`skills/omem/references/uidesign.md` 一起改了。没用真实模型跑过。
- 测试：`test/uidesign-protos.test.ts`（并排的版本、名字对不上被拒、换卡片、选定后收敛）。

## 2026-12-11：后端的模型改了名照样能用，列不出指定模型时先重新检测；评审重试过的交办能确认推送

TraeX 升到 0.221 后模型 ID 改成了显示名（`Doubao-Seed-Evolving` → `Seed-Evolving`），设置里还写旧 ID 的评审项每次都报“这次不可用，上次检测时有它”，等满四次重开会话后整轮评审失败；本人点了“重试评审”、评审通过后确认推送，又报“只能确认已完成的交办”。

- **改名照用**（`src/agents/probe.ts` 的 `renamedModel`，`acp.ts` 的 `pickModel`，`execution.ts`）：会话里没有指定的 ID 时，看上次检测时它的显示名、检测记下的改名（`ProbeInfo.renamed`）和运行记过的名字（kv `run-model-names`），新列表里有这个名字就按新 ID 用，运行里写一句“现在把模型 X 叫作 Y”。`saveProbe` 拿新旧两次检测比，旧 ID 不在了而它的显示名是新 ID 的，记进 `renamed`，之后的检测保留到新 ID 也不在为止。
- **先重新检测**（`acp.ts` 的 `redetectModels`）：会话没列出指定模型时，不再直接按“目录没取全”等着重开，先检测一次这个后端：列出了或认出改名就马上重开；列表和上次差不多长、确实没有这个模型时直接失败（不换别的后端，`other`），报错写“刚重新检测过……最接近的是 Y，在 设置 → AI 里换成它”（`models.ts` 的 `similarModels`）；列表明显比上次短（同样没取全）时不保存，照旧等着重开。同一后端同时缺模型的运行共用一次检测，保存了的十分钟内复用。
- **评审重试后能确认**（`runs.ts` 的 `reviveReviewedRun`）：评审项全部没跑成时编码轮记为失败（“评审没有完成”）；重试的评审跑完后把它改回完成。确认推送时遇到已经评审过、只因这个原因失败的轮次也先改回（`code-branch.ts`），修之前卡住的那些能直接确认。
- 测试：`test/models.test.ts`（相近名字、改名的记录与保留）、`test/execution.test.ts`（真实 ACP 下按旧 ID 跑到新 ID、缺模型时立即重新检测并失败）、`test/stall.test.ts`（目录没取全时照旧等）、`test/review.test.ts`（只改回评审失败的轮次）。

## 2026-12-11：PostgreSQL 上检索读进程改成只读连接

- **只读**：读进程连 PostgreSQL 时带启动参数 `default_transaction_read_only=on`（重连也保留），经它发的写语句会被拒绝；全文检索要拿索引状态的 `FOR SHARE` 行锁、状态表可能要建，只有这一步单开 `set transaction read write` 的事务（`src/core/sql-driver/open.ts` 的 `readWrite`）。
- **超时**：服务给每个读任务带上截止时间，读进程开始前设 `statement_timeout`（剩余时间加 1 秒，至少 1 秒），服务超时杀掉读进程后服务端的查询也会停；读进程先收到 57014 时报回检索超时。
- **测试**：`search-process` 在 PostgreSQL 上验证写语句被拒、被杀的慢查询在服务端也停了。`db-entry-postgres` 的“缺少升级脚本”改用空的脚本目录（仓库已带真实升级脚本到 0278）；安装检查的表清单补了 `uidesign_figma_plugins`。

## 2026-12-11：借凭据不再拉人进群，确认卡上加“进入群聊”；机器人申请加人权限

借凭据的确认卡发出时，宿主会让机器人把不在来源群里的持有人拉进群，好在群里给他一张临时卡。机器人应用没开通 `im:chat.members:write_only`，飞书回 400（99991672），运行事件只写了“Request failed with status code 400”。`lark-setup.ts` 的权限清单里注释写着机器人不往已有群加人，可 `lark_invite` 先由机器人拉、持续跟进的升级拉人都靠它：前者失败时不留记录直接改用本人身份，后者整步失败。

- **不自动拉人**（`src/channels/lark-credential-confirm.ts` 的 `remindHolderInGroup`）：只有持有人已在来源群时才发群内临时卡。
- **“进入群聊”**（`joinCredentialChat`，`src/agents/credential-confirm.ts` 在来自飞书群的请求上加 `ui.actions` 的 `credential:join`，`src/channels/lark-actions.ts` 处理）：只有持有人能点，问题还开着时有效，点了不算回答；机器人拉不进且开了 `credentials.confirm.inviteAsOwner` 才用本人身份，同时通知本人。写 `credentials.confirm.join` 审计和运行事件。`hasUi` 把只有 `actions` 的 `ui` 也算上（原来会被丢掉）。
- **权限和错误说明**：机器人权限清单加 `im:chat.members:write_only`；`src/channels/lark-send.ts` 的 `botAddFailure` 把飞书错误码写成人话（99991672 点名缺的权限），借凭据、`lark_invite`（写进错误日志）和升级拉人（`src/situations/escalations.ts`）都用它。
- 测试：`test/lark-credential-confirm.test.ts`（在群、不在群、网页、私聊四种卡片；进入群聊的机器人拉进、缺权限、本人身份接手）。

## 2026-12-11：借登录只问确认有权限的人，同一资源一轮只借一次

一位成员查一个网关 PSM 的日志没权限，本人的登录预检也说没有，宿主随后给两位从没开放过凭据的同事各发了一张“想借用你的凭据”卡片：候选人只是最近用过同一种凭据的人，卡片先发、同意后才预检（同意的那位预检出也没权限）；助手并行发的几条查询各自找人，45 秒内问了两个人；其中一条看到已有卡在等，返回的却是“持有人没同意”。

- **发卡前先预检**（`src/agents/credential-execution.ts` 的 `holderCanRead`）：发起人没权限时，要发卡的持有人没有近期有权记录就先用发起人自己的登录、或开放给他的本人登录预检他（`checkAccess` 的持有人和查询对象分开），只有 `allowed: true` 才发卡；未知按没有处理。一次借用最多这样预检四位（`CARD_PRECHECKS`），被跳过的不占“一次最多试两位”的名额，说明里写跳过了几位。缺登录的出借路径不变。
- **一轮同一资源只借一次**（`lendExecution` 包住原来的 `lendOnce`）：按运行、发起人、凭据种类、资源去重；后来的调用等第一条，第一条借到了再各自走（任务内同意不再发卡），没借到就直接返回“这一轮刚为同一资源找过人借登录”，附申请链接。
- **说明写对**（`src/agents/credential-confirm.ts` 的 `confirmCredential` 返回 `"pending"`）：同一任务、持有人、资源已有卡在等时写“已有一张借用卡在等某某答复”。
- 测试：`test/credential-execution.test.ts`（预检后发卡、预检没有或未知时不发卡、并行两条只发一张卡）。

## 2026-12-11：豆包 OpenAPI 在设置里列出可选模型

宿主早已能给豆包 OpenAPI 列模型（应用读不了 `/v1/models` 时取本机豆包命令行的 `model list`，逐个建空会话核对，`src/agents/doubao.ts` 的 `doubaoModels`），但网页判断“哪些后端报得出模型”只认 ACP 和豆包 CLI，豆包 OpenAPI 的默认模型、按角色和按任务类别选模型的下拉只有“跟随默认”。

- **一处判定**（`web/src/lib/probes.ts` 的 `reportsModels`）：ACP、豆包 CLI、豆包 OpenAPI；`AiBackend.vue`、`AiPickRow.vue`、`views/settings/ctx.ts` 都用它。豆包 OpenAPI 和豆包 CLI 是两组，默认模型各存各的（OpenAPI 存模型 id）。

## 2026-12-11：帮你回复没查到东西就不发卡片，快模型超时由更强的模型接着查

一周 152 次帮你回复里，29 次快模型 90 秒没看完，本人仍收到一张只写“快模型没看完 / 还在查”的卡片；47 次“要接着查”里不少只是“我继续核”“有结果回你”这类许诺；确认和闲聊也被判成要接着查。

- **不发空卡片**（`src/rules/first-look.ts` 的 `withholdFirst`）：快模型超时、出错、没交，或交了 `escalate` 但 `text` 为空时，第一条不发（`delivered.withheld`），深查的结论就是本人看到的第一条。关注这一批的结论照样送回本人（`deliverDeep` 认 `withheld`）。
- **更强的模型接手**（`partialWork`、`unfinishedText`）：超时、出错时从这次运行的事件里取快模型完成的工具调用、返回和最后的想法，放进深查（规则的 Agent、关注这一批、有人找你的处理、持续跟进的首轮）的任务，写明接着往下查、查过的不重查。
- **角色说明**（`roles/first-look.md`）：确认、闲聊、说给别人的算 `quiet`；给配置、给权限这类只能本人做的算 `owner`，说明里写了怎么处理的不再问“接不接”；`escalate` 的 `text` 只写查实的，没有就留空，`first_look_outcome` 允许它留空，其他结果仍要有字。
- 测试：`test/first-look.test.ts`、`test/situations.test.ts`（假 Agent 的 `[slow]` 停下前先说一句，检查深查任务里带上了）。角色说明用 Haiku 在五条真实消息上重放过。

## 2026-12-11：帮你回复的卡片能写方向接着查，@ 机器人时带上之前查到的

本人反馈帮你回复的卡片只能点按钮，没法说往哪查；在话题里手动 @ 机器人，它又从头查一遍。

- **卡片带输入框**（`src/rules/first-look.ts`）：只给本人的卡片（第一条和深查结论）底部是输入框和“接着查”。没在查时起一轮深查，任务里是帮你回复查到的、上一轮深查的结论和本人写的方向（`continuedMaterial`）；“要接着查”那种卡片按钮叫“补充给它”，写的话经 `queueRunSteering` 送进正在跑的那一轮，它没读到就结束的，发完结论再带着这些话起一轮（`output.directions`）。原来一张卡片只能接着查一次、只有答完和要本人定的才有，现在都能，次数受原来的每日上限管。
- **表单提交**（`src/channels/lark-actions.ts`）：`first-look` 卡片的表单提交按 `continue` 处理，`direction` 是写的方向。
- **@ 机器人时的上下文**（`src/agents/sessions.ts`、`src/rules/first-look-material.ts` 的 `earlierLooksContext`）：群里 @ 机器人的这一轮，说的是帮你回复看过的消息（话题根消息、话题里的消息、引用的那条）时，带上这个人最近一周的帮你回复结论、依据、待查点、预查输出和深查结论，最多三次；访客和替同事答的轮次不带。
- 卡片样例加进 `scripts/card-preview.ts`（`first-look-escalate`、`first-look-answered`）。测试：`test/first-look-card.test.ts`。没在飞书上点过。

## 2026-12-11：关注接着查的结果回到本人的卡片

值班群里有人 @ 本人问一个页面为什么少了一个标签页，帮你回复在只有本人看得到的卡片上写“还在查：……我继续核”，交给关注的这一批。之后卡片再没有动静：

- **结论只送回点了“接着查”的**：`deliverRequestedLooks` 只认 `firstLookRequested`，帮你回复自己判成 `escalate` 交出的（消息上只有 `firstLook`）结束时没人管，卡片一直停在“还在查”。现在两种都送：这一批的结论按第一条的去处补一张“深查结论”；这一批自己在飞书发过话（`lark_sent`）、发过卡片（`card_interactions`）或调过 `notify` / `ask_user` 的，只收起第一条的按钮，不重复发（`src/channels/listen-first-look.ts`、`src/agents/jobs.ts`）。
- **豆包云端把整段提示当成材料**：那一批换到豆包云端开了新会话，提示七万多字超过六万字的上限，原来整段（工作说明加这一轮的任务）都放进附件“完整提示.md”，消息里只有“请先读它”。模型读完写了一份“我接手时看到的现状”，最后问本人先做哪件，两分钟就结束，什么也没查。现在超长时只把工作说明放进附件“工作说明.md”，这一轮的任务留在消息正文里，并写明附件是说明、读完直接做；任务本身就超长时才整段放附件，提示同样写明最后是要做的事（`src/agents/doubao.ts` 的 `messageContents`）。
- 测试：`test/first-look-card.test.ts`、`test/doubao.test.ts`。没在飞书上重放这一幕。

## 2026-12-11：长路径不再把空间设置的“代码”一节撑出卡片

仓库目录很深时，空间设置里“代码”一节的每一行都伸到卡片右边外面（截图里多出四百多像素）。原因是 `.field` 是不写列的 `display: grid`，默认的 `auto` 列按里面最长、不能断开的一串（`MonoLine` 里的路径）定宽。

- **`web/src/styles.css`**：`.field`、`.stack` 写明 `grid-template-columns: minmax(0, 1fr)` 和 `min-width: 0`，用这两个类的表单都不会再被长值撑宽；路径照旧单行省略，悬停或“复制”看全。
- **检查能看到这类问题**：演示数据里的“退款前端”仓库改成很深的目录（`scripts/doc-screens.ts`），`scripts/screens.ts` 的默认 `ROUTES` 加上它的空间设置；`scripts/overflow-check.ts` 不再把读屏用的隐藏文字（骨架屏的“加载中”）报成被裁掉。
- `omem-design` 写明自己写的单列网格要带上同样的列宽，新页面在演示数据里放一个真会出现的长值。

## 2026-12-11：Claude Code 不再结束一轮去等后台命令

一次查数里，宿主每分钟注入的“中途说一声”提醒到达时，Claude Code 为了让模型收到它，把正在轮询查询结果的命令挪到了后台；模型随后结束这一轮等后台通知，omem 把它最后那句英文（“Still queued; I'll wait…”）当成回答发进了群，后台命令在两轮之间接着跑、没有登录。

- **目录条目 `inTurnOnly`**（`src/agents/catalog.ts`，和 `ownMemoryOff` 一起由 `launchSwitches` 用在 ACP 与命令行兜底的每次启动）：Claude Code 带 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`，既不能主动放后台，也不会因注入的消息把命令挪到后台。
- **提醒避开命令**：`AcpHandle.runningCommand()` 报告这一轮有没有在跑的 `execute` 调用；`nudgeLiveTurns` 遇到时不注入，命令结束后的下一分钟或下一次 omem 工具结果再提醒。
- **角色说明**：`roles/_common.md` 的“等一会再接着做”写明后台命令随本轮结束失效、长查询也用 `wake` 等。
- 测试：`test/catalog.test.ts`、`test/say.test.ts`（fake 的 `FAKE_THREAD_COMMAND`）。没在真实 Claude Code 上重放过这一幕。

## 2026-12-11：运行记录里的工具参数不再是 {}

Claude 的 ACP 适配器先报一个 `rawInput: {}` 的工具调用，参数在后面的 `tool_call_update` 里补上。`src/agents/acp.ts` 原来只给命令（`kind=execute`）在结束事件里带参数，其余工具（omem 的 MCP 工具、读写文件、ToolSearch……）的参数一直没进 `run_events`，网页运行页每一步都显示 `{}`，经 `omem_call` 的调用也认不出调的是哪个工具。现在结束事件对所有工具都带参数（`keptInput`：超过 2000 字的字符串截断，空对象不记）。测试在 `test/stall.test.ts`（`FAKE_STALL=late-input`）。

## 2026-12-11：个人技能，和它怎么变成团队技能

方案和各处的实际做法在 `docs/v2/personal-skills.md`。

- **个人层**（`src/agents/personal-skills.ts`）：每个人的技能放在 `library/_users/<用户>/skills/<名>/`，只进他自己的运行。成员要有本人给的“建自己的技能”（能力 `skills.own`，存在 `members.assist` 的 `skills` 里），只能放 SKILL.md 和 `references/` 下的 Markdown，每人 30 个。个人技能不能和团队技能同名；之后出现同名的以团队为准。本人也有一层，团队技能可以收回成个人的（`POST /api/skills/:name/take-back`）。
- **运行和工具**：运行开头多一节“自己的技能”。`list_skills`、`read_skill` 按调用者带上个人的；`save_skill` 加了 `scope`，没有管理权限的人默认存个人的，只在他自己的对话里存，存了通知他。他删掉的助手写的技能，一个月内助手不再自己存。
- **提给团队**（`src/agents/skill-share.ts`，工具 `share_skill`，`POST /api/my/skills/:name/share`）：留成一条 `share` 提议，落点是某个空间或全库，正文引用的材料必须是落点读得到的。采纳时可以改名、改正文、改落点；采纳后个人副本删掉，采不采纳都通知提的人。自己能管技能的人提的直接生效。
- **成员改团队技能**：没有管理权限的人 `save_skill(scope="team")` 改已有的团队技能时留成提议，不直接写。
- **空间挂载的读过滤**：挂在空间上的技能，成员只在读得到那个空间时能列能读（工具和 `GET /api/skills`）。原来只对借设备和派单的运行这样做。
- **发现该晋升的**（`src/agents/skill-promote.ts`，设置 `agents.skillPromote`）：`read_skill` 读到个人技能时在 `kv` 里记用量；每晚提示用得多的（问他本人）、几个人写了相近的（告诉本人）、团队里已有相近的（告诉他），每条只说一次。统计接口 `GET /api/skills/personal-stats`。
- **进化页和提议**：`profile_proposals` 多一种 `share`；`apply` 可以带改动，`reject` 可以带一句原因。技能提议的内容多了 `from` 和 `attach`。
- **Agent 档案没有个人版**：个人化靠共用档案、按人的记忆和个人技能。
- 没用真实模型跑过；设备之间拉取合并的是整个 library，`_users/` 跟着走，没在两台真实设备之间试过。

## 2026-12-11：预览的直通端口，不认基础路径的项目也能给别人看

给成员和访客看预览原来只有预览端口的 `/pv/<id>/`，要求开发服务认 `OMEM_PREVIEW_BASE`。资源地址写死 `localhost:端口`、路由基础路径写死、微前端按端口取子应用的项目用不了，设计同学只能看截图。

- **新设置** `preview.ports`（一段端口，如 `4400-4419`，启动时读；设置 → 设备 → 把预览给别人看，同一张卡也能改 `preview.port`、`preview.host`）。不设时一切照旧。
- **每个预览一个端口**：命令没走路径转发的预览开起来时分一个（`preview_records.direct_port`，迁移第 277 版），同一 id 重起沿用；都占了收回停得最久、没有有效钥匙的那个；还是没有就写明原因。`src/server/preview-direct.ts` 跟着记录开关监听。
- **转发**：`/` 给主端口，`/~<端口>/` 给别的端口；HTML、JS、CSS、JSON、`text/plain` 里这个预览的本机地址换成直通地址（`src/server/preview-rewrite.ts`，流式、跨分块安全）。鉴权、cookie 隔离、跳转、WebSocket、访问时拉起和挂钩与预览端口共用 `src/server/preview-open.ts`（`Mount`）。
- **主站**：整段直通端口都当预览来源，写请求拒、同站点的非跳转请求不认登录。
- **跟着走的链接**：交办视图“复制给别人的链接”、钥匙和票的地址（接口多 `via`）、原型的场景链接和版本消息、`uidesign_proto_status`；页面快照认直通地址；批注浮层和转发层 Mock 在直通端口上照常（挂钩请求多 `base`、`direct`）。
- 文档：`docs/v2/preview.md` 的“给别人看”改成两种方式的对照表；文档站 `site/features/ide.md` 加第 4 节、`site/features/uidesign.md` 的设置表。

## 2026-12-11：页面检查不查组件库自己的元素

原型功能第一次在真实业务仓库里跑通后，页面检查每个场景报三十多条提醒，全落在组件库内部元素、应用壳子和开发工具的徽标上，没有一条来自那次改动。

- **规范多一项** `rules.yaml` 的 `libraryClasses`（组件库的类名前缀，继承时合并；`Spec.libraryClasses`）。
- **页面检查**（`check/page-rules.ts`、`values.ts` 的 `libraryOwner`）：元素自己的类以 `libraryClasses` 或某个组件库组件的 `code.classPrefix` 开头时，不查 `token-color`、`spacing-scale`、`font-scale`；它里面由页面放进去的元素照常查，别的规则不变。结果多一个 `library`（跳过了多少个），文字摘要里会说。
- 规范页在容差下面显示这些前缀。覆盖组件库内部样式仍由源码检查的 `component-override` 报。

## 2026-12-11：omem 的 Figma 插件，助手能读选中、在画布上画图和标问题

Figma 的 REST 改不了图层。新包 `packages/figma-plugin` 是 omem 自己的 Figma 插件：设计同学从菜单启动，开着的时候接任务，插件轮询 omem 取任务、交回结果（做法同浏览器扩展）。

- **配对**：账号页“Figma 插件”生成配对码（十分钟、一次），粘进插件换成插件令牌；表 `uidesign_figma_plugins` 只存哈希，账号页能看最近一次连上的时间和开着的文件、能作废。每人配自己的，不能共享。
- **通道**：`/api/uidesign/figma-plugin/{pair,hello,poll,presence,result}` 只认插件令牌，不认登录会话、API 令牌和本机来源；插件界面的来源是 `null`，只有这几个接口回 `Access-Control-Allow-Origin: *`。任务在内存里，只发给调用者自己的插件。
- **工具**（分组 `figma-canvas`，主助手已带上）：`figma_canvas_status`、`figma_canvas_selection`（选中的图层存成 Figma 来源的页面快照，交给 `uidesign_check`）、`figma_canvas_draw`（声明式的图层描述，默认画在“AI 草稿”页、一步撤销，改已有图层要设计同学在插件里点“执行”）、`figma_canvas_annotate`（Figma 标注，不支持时退回“omem 标注”分组里的编号标签）、`figma_canvas_from_proto`（原型快照转图层：有 Figma key 的组件换实例，令牌有变量 key 的绑变量）。画和标注写审计和运行事件。
- **规范**：`tokens.json` 加可选的 `figmaVars`（令牌 → Figma 变量 key），`figma_tokens` 从变量接口读出时顺带填上。
- 不执行下发的脚本，不写变量。还没在真实 Figma 里跑过，验收见 docs/v2/acceptance.md“D1”。

## 2026-12-11：操作认定、挂载授权和兼容矩阵在网页上能看能改，网页的命令审批画出卡片上的选项

上一批只做了宿主一侧，这一批补网页。

- **操作认定**（设置 → 安全 → 操作认定，`components/OperationFacts.vue`）：列出凭据插件描述过的操作和本人的认定，待认定的排最前，可按状态、插件筛选和搜索，逐条认定为只读、写操作或撤销。操作键里有常见写操作动词时，认定为只读前先确认。
- **挂载授权**（运行的沙箱 → 挂载授权，`SandboxGrants.vue`）：列出本人在“沙箱挡住了路径”的卡片上同意过的目录，写明给谁、只读还是读写、挂过几次，可撤销，最近撤销的折叠在下面。
- **兼容矩阵**（运行的沙箱 → 兼容矩阵，`SandboxConformance.vue`）：摘要、逐计划逐项的结果，没通过的排前面并展开，可手动重新检查。服务端在结果里给每个检查项带上名字和归类（`sandbox-conformance.ts` 的 `namedReport`）。
- **网页上的命令审批**（`AskCard.vue`）：命令审批带选项时按卡片顺序画成批准按钮，和飞书卡片一致；回执（比如把带写动词的键认定为只读后的提醒）以提示显示。

## 2026-12-11：兼容矩阵走真实运行的启动链，不带工具的本人沙箱启动不再被浏览器资料目录挡住

常驻服务器上第一次真跑矩阵，除成员账号沙箱外的计划都报 `error`。三个原因，都在测试里用“HOME 是符号链接、数据目录用了很久”的夹具复现后修掉：

- **临时目录和产物目录没有取规范路径**：HOME 是符号链接时，矩阵拼出的工作目录、`artifacts/inbox/<运行>` 和挂载计划里的规范路径对不上，bwrap 建不了挂载点，执行器报“运行目录挂载已改变”。矩阵里自己拼的宿主路径现在都取规范路径。
- **矩阵自己搭的启动和真实运行不一样**：`ownBox` 给 box 额外设了 `guarded`，真实的带工具运行不设（命令垫片目录经 `agentToolEnv` 进启动环境）。现在本人和后端计划走 `agentToolEnv` 与 `launchRun → launch`，执行器走 `ownCommandWorkspace`（从 `runner.ts` 抽出，行为不变）、`executorMounts` 和 `launchExecutor`，矩阵不再自己写一份 bwrap 启动。
- **`spawn.ts` 的真实缺陷**：`guarded` 的启动会遮住桌面相关目录，其中有数据目录下的 `remote/profiles`；数据目录换成只读视图后，视图里没有给它留挂载点，bwrap 退出 1。不带工具的模型调用（`launchRun` 没有 context 和 MCP 时自动加 `guarded`）在有浏览器资料的机器上会撞上。现在这批遮罩路径也进视图的挂载点清单。

另外，计划没能跑起来（`error`）和检查没通过（`fail`）在通知里分开说：前者写“矩阵有几个计划没能跑起来”并列原因，同一组内容仍只说一次。准备抛错、计划不可用、执行结束都清理临时目录。真实沙箱的测试要求 omem 自己的四个计划必须是 `done`，检查项除列明的机器原因外不许 `fail`。

## 2026-12-11：用谁的登录跑一条命令收成一张判定表，借登录跑的命令把文件交回来

- **判定表**（`src/agents/credential-route.ts`）：`credentialExecution` 里那串依赖顺序的条件改成纯函数 `routeCredentialCall`：输入是一组事实，输出是一条出路（不处理、本人批准的写、按已知没权限借用、本人兜底、用自己的登录、缺登录时借用、提醒登录、拒绝、认不出失败后的重查）。行为和原来一样，表写在 docs/v2/credentials.md，测试枚举四千多种组合检查几条安全性质。以后加一种情况是改表和表的测试。
- **交回文件**（`lent-output.ts`）：用别人的登录跑的命令在一次性目录里执行，以前它自己写出的文件随目录删掉。现在命令结束后把新写的普通文件限量复制到本轮的 `/tmp/lent-output/<随机名>/`，输出末尾列出路径。
- **补上的一处**：插件标了“这次不能借登录”的调用如果同时命中静态只读声明，成员失败原因认不出时以前仍会用本人登录重跑，现在不会。

## 2026-12-11：本人、成员账号和命令执行器的沙箱共用一套挂载规划

同一条规矩（哪些登录位置要遮、数据目录怎么只读开放、本轮目录、授权挂载、先绑定后遮蔽的顺序）以前在 `own-sandbox.ts`、`sandbox.ts`、`command-executor.ts` 各写一遍，改一处容易漏两处。现在收进 `src/agents/mount-plan.ts`，三处调用它，有意的差别（成员的登录清单、数据视图只在本人入口、各自的 TMPDIR 和最小根）保留成参数。重构前后五组输入的 bubblewrap 参数逐项相同。

顺带补上兼容矩阵查出的一处：受保护命令的执行器现在绑定本轮的草稿和产物目录并带 `OMEM_RUN_DIR`、`OMEM_ARTIFACTS`，路径和同一轮的 Agent 一样；借别人登录的一次性执行不带。

## 2026-12-11：飞书文档素材读得慢时看得出来

常驻服务上出现过知识库读取近两小时没有进展：一篇带 62 张图的文档从取到正文到存下来用了 54 分钟，期间别的知识库都排在它后面，`lark-kb-read` 只回“正在读”，日志里也没有任何一行。手动跑同样的下载不到 1 秒，慢在哪一步当时看不出来。

- **每篇文档的素材耗时**（`src/channels/lark-docs.ts`）：读一篇文档时记下素材个数、失败数、等下载空位的合计时间、下载的合计时间和最慢的一个。素材那一段超过 30 秒的文档写一行日志（“飞书文档的素材读得慢：…”），并留在最近 30 条里。
- **现在在下什么**：`mediaDownloadState()` 给出 4 个下载空位上各自在下哪篇文档的哪个素材、处在直接下载还是预览、已经多久，以及有多少个在排队、最久的等了多久。素材 token 只留头尾几位。
- **知识库读到哪了**（`lark-knowledge.ts` 的 `readingNow`、`lark-wiki.ts` 的 `crawlPage`）：正在读的是哪个知识库、读了多久、停在哪一页多久。
- **在哪看**：`diag` 的“飞书”一节多了 `media` 和 `kbReading`；知识库总览接口的 `reading` 多了 `now`。

只加了记录，读取的行为没变。测试 `test/lark-media-cost.test.ts`。

## 2026-12-11：命令是读还是写由本人认定并记住，沙箱放行存成数据，认不出的失败用本人登录重跑，沙箱兼容矩阵

沙箱和权限上的问题以前每遇到一类就改一次代码或插件。这一批把四处改成“判断留成数据”。

- **操作认定**（`src/agents/operation-facts.ts`，表 `operation_facts`）：可信插件的 `describe` 给每次调用一个稳定的操作键和远端影响（`read` / `write` / `unknown`），可用 `lendable: false` 标这次调用不能借登录。插件不知道读写时，本人的审批卡多出“只读，以后这类直接跑”和“会改东西，这次可以”；选了就记下来，所有调用者共用。只读的判定顺序是本人的认定、命令声明的 `readOnly`、`describe`、旧的 `readOnlyCall`。认定只回答“这是读还是写”，按人授权、凭据分享和资源预检不变。`judge` 可返回 `askEffect` 让自己的审批卡也带这两个选项，`judge`、`readOnlyCall`、`outcome` 的入参带 `described`。接口 `GET/PUT /api/security/operation-facts` 只有本人能用。插件看 `api.supportsCommandDescribe` 决定注册不注册新字段。
- **认不出的失败**（`credential-execution.ts`、`command-learning.ts`）：成员的只读命令非零退出、插件和已有例子都没认出原因时，用本人开放的可用登录原样重跑一次（同一次运行同一组参数一次，最多五条不同命令，像用法错误的不跑）。本人成功就是证据：交回结果，用插件的 `check` 核查成员登录后直接把这种输出学成 denied / expired / unauthenticated。攒够例子后提议改插件代码的流程停用。
- **沙箱挂载授权**（`src/agents/sandbox-grants.ts`，表 `sandbox_grants`）：运行报告路径被沙箱挡住时，本人沙箱 HOME 里的目录仍发原来的“加进可写目录”卡；其余能放开的路径（成员账号沙箱里的、本人沙箱 HOME 外的）发授权卡，本人选只读或读写、给这个人还是这个空间，下一轮起挂载。`canGrantPath` 统一判断能不能授权（登录和凭据位置及其上下级、隐藏目录、数据目录、HOME 根、系统目录、主机 `/tmp` 不行），每轮挂载前再判一遍。本人沙箱、成员账号沙箱、受保护命令的执行器都带上；访客轮次、影子运行、借别人登录的一次性运行不带。`GET /api/security/sandbox/grants` 列出，`DELETE …/:id` 撤销。表只留在本机。
- **沙箱兼容矩阵**（`sandbox-conformance.ts`）：一组固定的检查在本人沙箱、成员账号沙箱、命令执行器和每个已装后端的真实挂载计划里各跑一遍，不调用模型。指纹（版本、沙箱和出网设置、插件声明的登录路径）变了才重跑，结果在 `GET /api/security/sandbox` 的 `conformance` 和 `omem diag` 里，有失败时告诉本人一次。矩阵查出执行器的环境不带 `$OMEM_RUN_DIR` 和 `$OMEM_ARTIFACTS`，这次没有改，标成 `skipped`。

网页上的认定管理页、授权列表和矩阵逐项结果还没做，命令审批卡在网页上只画“批准 / 拒绝”，新选项目前只在飞书卡片上。
## 2026-12-11：Figma 设计文件按页面读成材料

Figma 平台包以前把一个文件整份拉下来（`GET /v1/files/<key>`）读成一份材料：几十个页面的规范文件 JSON 很大，在主进程里一次解析；检索和引用落不到具体那一页；文字按图层顺序列、还去重，表格的对应关系被打散；字号、超链接、画框 id 都丢了。现在按页面读（`plugins/figma/pages.ts`，说明在 `docs/v2/connectors.md`“Figma 按页面”）。

- **两个读取器**：`file` 成了容器，`changes` 只取 `depth=1` 的页面清单和评论，文件或评论变了才把每个可见页面交成 `page` 项；`page` 用 `nodes?ids=` 只读那一页，流式累计字节，超过 32 MB 放弃并在材料里写明。`connect_read` 读整个 `file` 时逐页拼成一份，最多 20 万字符。
- **正文**：顶层画框一节，带回到画框的链接；文字按位置分行、同一行竖线相连、不去重；字号分档成小标题；整段和局部超链接；评论归到所在页面。分隔页和没有文字的页不存。
- **框架**（`src/plugins/platforms.ts`）：`changes` 可带 `gone`，盯着的空间里对应的材料标成删除留墓碑，以前整份存的 `figma:file/<key>` 就这样去掉；容器交出的项本身是容器时按它装着的逐项读，所以项目、团队里改过的文件也按页面存。
- **测试**：`test/figma-pages.test.ts`；`test/platform-packs.test.ts` 的 Figma 用例改成按页面的接口。

## 2026-12-11：一个空间按目录和页面用几份设计规范

一个仓库里常常 PC 端和移动端 H5 都有，两端的组件库、字号档、类名前缀不一样。以前一个空间只能用一份规范，二选一或者并成一份（移动端的字号在 PC 代码里也算合规）。现在空间设置在 `uidesign.spec` 旁边加 `uidesign.specs`，按目录和页面另配几份。

- **设置**（`src/uidesign/spec-scope.ts`，保存时在 `src/core/spaces.ts` 校验）：每行 `spec`、`label`、`paths`（仓库里的 glob 或目录名）、`pages`（路径 glob，或“主机/路径” glob）、`maxWidth`；靠前的先中，都不中用 `uidesign.spec`。仓库空间没有自己的 `spec` 和 `specs` 时整个沿用业务空间的，有其中一项就不混合。指到还没建的规范照样能存。
- **取规范**（`src/uidesign/spec.ts`）：`specNameFor` / `loadSpec` 加可选位置 `{file, page, width}`，不给时和原来一样；新增 `spaceSpecs`、`pickSpaceSpec`、`hasSpaceSpec`、`loadSpecNamed`；`specSpaces`、`visibleSpecs` 算上按范围用的。
- **各处**：源码检查（`uidesign_lint`、交任务时、`omem uidesign lint --space`）每个文件按路径用各自的规范、分段写结果，没对应规范的文件不查并写明，检查记录的 `spec` 逗号连接用到的几份；`uidesign_probe`、`uidesign_check` 按页面地址和视口宽度选，加 `spec` 参数；原型（`protos.ts` 的 `protoSpecChoice`）先按场景页面，再按原型可以改的目录；走查请求可带 `spec`、`width`，返回 `spec` 和 `specs`；`uidesign_spec` 加 `spec`、`for`；提议和“记成例外”落到对应的那份；`change.uiSpec` 有任意一份就算。
- **网页**：空间设置“界面设计”里加“按目录或页面用别的规范”；设计 → 规范的列表和详情写出“示例商城 · 移动端 H5：wap/**、/m/**”。演示数据加了 `shop-h5`。
- **测试**：`test/uidesign-spec-scopes.test.ts`，示例规范 `test/fixtures/uidesign/example-spec-mobile`。
