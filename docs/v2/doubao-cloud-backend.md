# 豆包 OpenAPI 做完整后端（设计稿，2026-12-05）

豆包命令行在本机跑，常见“Local wait timed out”，只敢给小活。豆包 OpenAPI 的 Agent 跑在豆包云端，更稳，但现在的接法（`src/agents/doubao.ts`）只能回答：没有 omem 工具，不指定模型，不能写代码。这份设计把它分成几级，探测通过一级就开放一级，到最高一级时能像本机后端一样做调查、编码和评审。

## 1. 现状

| 项 | 豆包命令行（`doubao-cli`） | 豆包 OpenAPI（`doubao`） |
| --- | --- | --- |
| 在哪跑 | 本机，命令在本机执行 | 豆包云端沙箱，命令在沙箱里执行 |
| omem 工具 | 有（shell-bridge：每轮提示里带一条绑定运行令牌的私有命令；新版走 ACP + MCP） | 默认没有；`agents.cloudTools` 探测通过后可经 HTTP 调 10 个读和交结果的工具 |
| 模型 | 命令行参数 | 没传，用会话默认 |
| 稳定性 | 常超时 | 云端，流断了只补读一次消息 |
| 写代码 | 在本机工作区里 | 做不了：仓库在 ljy1 上，沙箱拿不到 |

另外已经验证过（本人的账号）：云端沙箱里有组织给的登录态，数据目录里的私有插件用 `api.authenticator` 认它，沙箱里执行 `omem tool --url … `（`OMEM_AUTH_CMD` 从环境取凭据）被认成本人。沙箱能访问公司内网地址（11-22 实测，`agents.cloudTools.privateAddress`）。

## 2. 官方接口能用上的（12-05 读的文档）

接口都在 `https://open.doubao.com/open-apis/agent/v1`，只认 user_access_token，每个接口 100 次/秒。

| 接口 | 要点 | 现在用了没有 |
| --- | --- | --- |
| `GET /models`（`doubao:model:read`） | 当前用户在这个应用下能选的模型：`id`（端点 ID，不是展示名）、`name`、`reasoning_efforts`、`default_reasoning_effort` | 没用 |
| `POST /sessions` | `uuid`、`name`（≤60 字）、`initial_events`（最多一条 `user.message`）、`project_id`、`agent_config` | 用了，没传 `name`、`project_id`、`agent_config` |
| `agent_config` | `model_config: {model, reasoning_effort}` 保存到会话，之后的消息沿用；`skill_selections`、`plugin_selections`（可指定版本）、`workmate_selections` 只管这一轮 | 没用 |
| `POST /sessions/:id/events` | 只有 `user.message` 和 `user.interrupt`；会话正在回答时再发消息返回 409；`uuid` 幂等 | 用了 |
| 消息内容 | `text`（≤65,535 字，多个 text 只有最后一个生效）和 `file`（`uri` + `name`） | 只用 text，长提示会被截 |
| `POST /files`（multipart） | 图片 png/jpg/webp/gif，文件按扩展名白名单（pdf、docx、xlsx、pptx、csv、txt、md、json…），返回 `uri` | 没用 |
| 单请求回复流 | SSE，`id` 是 `消息id:seq`，断线带 `Last-Event-ID` 从断点补发；预览帧不补发 | 断了只读一次消息 |
| 消息 `get` / `list` | 轮询用；内容块只有 text、reasoning、artifact | 用了 get |
| `projects` | 建、列、改、删项目，会话可以放进项目 | 没用 |
| `skills`、`plugins`、`workmates` | 列出本人能用的云端技能、插件、工作伙伴 | 没用 |

几处要注意的：

- **看不到沙箱里的步骤**：回复里只有正文、思考摘要和产物。豆包自己执行了哪些命令，接入方看不到；`subagent.*` 和会话级事件流“暂未开放”。
- **没有回传工具结果的事件**：会话状态里有 `requires_action`（“需要用户审批或客户端工具授权”），但没有对应的输入事件，现在接不了客户端工具。
- **本人看得见**：建的会话出现在本人的豆包工作列表里，每次回复完本人会收到通知。后台跑的活会很吵。
- **豆包插件**（企业自建）可以带远程 MCP 服务（`mcp.json`，`streamable-http` 或 `sse`，必须是 HTTPS 绝对地址、不能是回环地址），鉴权可以不要、用 MCP OAuth（必须支持动态注册 DCR），或者企业自建插件用静态 Bearer（用户在豆包里填，豆包注入请求头）。一个插件里 MCP 和 CLI 连接器合计最多 5 个。CLI 连接器的命令在 PC 客户端本地执行，云端会话用不上。

## 3. 分级与晋升

| 级别 | 能做什么 | 怎么判定 |
| --- | --- | --- |
| **L0 只答** | 现在的样子：材料由宿主放进提示，回答和写作 | 授权可用 |
| **L1 云端工具** | 现有的 `cloudTools`：经 HTTP 调少数读工具和交结果的工具 | 现有探测（`header` / `url`）通过并由本人确认 |
| **L2 认得出人** | 角色的全部工具（按角色清单和空间），经沙箱里的 omem 命令行调用，记在这次运行里 | L1 + 身份探测：沙箱里拿到的凭据被认成**同一个人** |
| **L3 完整后端** | L2 + 拉代码、改代码、跑测试、推回 omem，能接编码和评审 | L2 + 环境探测（git、node、包源）+ Git 端点往返一次 |

后端档案只记“探测到哪一级、哪天、凭什么”，调度按级别决定这个后端能接哪些角色。没探测过的一律按 L0。

### 3.0 用谁的豆包

豆包 OpenAPI 只认 user_access_token：用谁的令牌，云端就以谁的身份跑。所以它天然能给不同的人用，前提是这个人授权过。

- **授权**：飞书连接（账号页，`src/auth/features.ts`）加一项功能“豆包云端 AI”，申请 `doubao:*` 的几项权限。成员用飞书登录 omem 后在账号页打开这一项，授权一次就行；omem 的飞书应用要先在开发者后台开通这些权限。本人现有的 `secrets/doubao.json`（`omem doubao auth`）继续可用，算本人的。
- **跑的时候用谁的**：用这次运行的身份（`userId`，规则里 `act_as` 换成成员并设了“为成员做”时就是那个成员）对应的令牌。这个人没授权，豆包 OpenAPI 就不在这次的候选里，按换后端的顺序用下一个。
- **访客**（不是 omem 用户的人）没有自己的令牌，不用别人的令牌替他跑。
- 探测按人做：每个人的级别、身份来源分别记，A 探测通过不代表 B 也通过。

### 3.1 认人：身份从哪里来

宿主代码不认识任何公司的登录体系。身份来源有三种，都走现有的 `api.authenticator`：

1. **插件声明的云端身份**：插件清单里加一项 `cloudIdentity`，写明在云端沙箱里怎么取凭据（一条命令，比如读某个环境变量）和由哪个 authenticator 认。组织的私有插件声明自己的；公开仓库里只有这个字段和测试用插件。
2. **豆包插件带的 omem 令牌**：本人在豆包里装 omem 的企业自建插件，填自己的 omem API 令牌（静态 Bearer）。不依赖组织的登录体系，任何部署都能用。代价是要上传插件，地址必须是 HTTPS。
3. **MCP OAuth（以后）**：omem 实现带 DCR 的授权服务器，本人在豆包里点一次授权。最干净，工作量最大。

### 3.2 探测怎么做

沿用 `cloud-probe.ts` 的做法：开一个临时会话，给一段固定脚本让它执行。**以宿主收到的请求为准，模型自己的汇报只用来排错。**

1. **环境**：脚本执行 `git --version`、`node -v`、`npx -y @omem-ai/cli@<版本> --version`，把输出 POST 到这次探测的回调地址。宿主收到的就是沙箱的真实情况；没收到说明回调不通或沙箱没有这些命令。
2. **身份**：对每个候选来源执行一次 `omem whoami --url <webUrl>`，带上这次探测的一次性 ID。宿主记下是哪个 authenticator 认的、认成谁、凭据什么时候过期。
3. **对人**：认出来的人必须是这个豆包令牌的主人（豆包令牌对应一个飞书用户，omem 账号绑着飞书 open_id 或邮箱）。对不上就不通过，并写明原因。这一步挡住“沙箱里留着别人的登录态”。
4. **Git 往返**（L3）：从探测专用的空仓库 clone、提交一个文件、push 到允许的分支，宿主核对收到的提交。
5. **本人确认**：结果显示在 Agent 页这个后端下（级别、身份来源、凭据有效期、环境），本人点确认才生效。和现有 `cloudTools` 一样，`webUrl`、授权应用、插件、身份来源变了就要重新探测。

### 3.3 降级

- 运行中身份或运行绑定失败：这一轮按现有的“回调不可用”处理，退回只用已有材料，并记一次失败。
- 连续 3 次失败，或凭据在探测记录的有效期后一直拿不到新的：自动降到 L1（L1 也失败就到 L0），通知本人一次。
- 每周自动重探一次。会话失败或没有拿到所需回调时保留原来的已确认记录，通知这次没跑成，下一小时再试。得到的级别、身份或环境变了时，结果存为待确认，通知当前仍生效的级别；本人或该成员确认后切换，降级结果也一样。
- 结果未变时保留已确认记录的 id 和失败计数，不使运行中的票失效。探测完成后重读已确认记录；期间有身份续期、失败计数或降级等变化时不写回旧结果。

## 4. 一轮怎么跑（L2 / L3）

### 4.1 模型和会话

- **模型**：Agent 页的模型列表从 `GET /models` 取，存端点 `id`；运行时把档案的模型和强度写进 `agent_config.model_config`。档案指定模型时，创建与续接均传；强度只传该模型支持的值。未指定模型时沿用会话默认。
- **项目**：omem 在本人豆包里建一个项目（名字可设，默认“omem”），会话都放进去，`name` 用运行标题。跑完按现有规则删会话。
- **长提示**：超过约 60,000 字时，正文上传成 `.md` 文件，用 `file` 内容项引用，text 里只留一句说明。图片同样先上传再引用；第 1 期的 `AgentRequest` 只有文本入口，图片上传留到图片请求入口接入时实现。

### 4.2 工具怎么调：运行票 + 身份

每轮宿主发一张**运行票**（沿用 `cloud-tools.ts` 的凭据：绑定运行、角色工具、空间，到轮次结束作废），放进提示的“本轮连接”一节。沙箱里用 omem 命令行调工具：

```sh
OMEM_URL=<webUrl> OMEM_RUN_TICKET=<票> OMEM_AUTH_CMD=<身份来源的命令> npx -y @omem-ai/cli@<版本> tool <工具> '<参数>'
```

L2 起宿主要求**两样都有、而且是同一个人**：

- 只有票：会话在本人的豆包历史里看得见，票可能被看到或留在沙箱文件里。没有身份就不认，轮次结束也会作废。
- 只有身份：这是本人在云端用 omem 命令行，按现有规则记成本人的 `peer-agent` 运行，拿不到这次运行的角色工具。

L2 起工具清单按角色给（和本机后端一样，经 `omem_call` 用的那些也能用），不再限于 `cloudToolNames`。每次调用照常记运行事件，提示里的票照现有方式在回复和日志里打码。

以后有了豆包插件（3.1 第 2、3 种），同样的工具改走 MCP：本轮 `plugin_selections` 选上 omem 插件，模型第一次调用 `omem_bind(票)` 把这个 MCP 会话绑到运行上，之后是原生工具调用，不用再拼命令。

### 4.3 长时间运行

编码一轮可能几十分钟，期间可能一直在跑命令、流上什么都没有。

- 流断了：带 `Last-Event-ID` 重连；重连失败改为每 15 秒轮询 `GET /messages/:id`，直到终态。重连和轮询前刷新临近过期的令牌，仍使用创建者的应用与身份。
- 不靠流上有没有输出判断卡死：没有输出时查询会话状态，`in_progress` 就重连继续等。总时限沿用运行的取消信号，并支持后端档案 `runTimeoutMs`，未设置时为 2 小时。
- 取消发 `user.interrupt`（现在已有）；发消息遇到 409，先查是不是自己上一轮没结束，再决定等还是打断。
- 看不到沙箱里的步骤：提示里要求它在关键节点在正文里写一句做到哪了（流上的预览会实时显示）；思考摘要照现在一样显示成思考；经 omem 调的工具照常记运行事件。

### 4.4 产物

回复里的 artifact（豆包创建的文档、文件、链接）保留在正文里，每个产物写一条 `doubao.artifact` 审计，记录运行、类型、名称和链接。`GET /api/runs/:id` 的 `cloudArtifacts` 返回这些元数据，最多 200 条，界面展示另行实现。

## 5. 编码与评审

### 5.1 代码怎么进沙箱、怎么回来

Git 端点与交换仓库已实现（2026-12-05，`src/agents/run-git.ts`）。每次运行显式调用 `openRunGit(app, runId)`，从运行的 `output.worktrees` 取工作区；续轮沿用交办根运行的工作区。一条运行绑定一个仓库，多仓库交办须先由后续集成拆成各仓库运行。

- **分支**：沿用交办分支名；基线快照固定为只读的 `omem-exchange-base`。裸仓库在 `<home>/git-exchange/<运行id>.git`，只放这两条分支，不复制其他分支、标签、远端引用或 origin 凭据。
- **限制**：`agents.cloudTools.git` 默认关闭；`gitMaxInputMB` 默认 50，范围 1–1024 MB，对应 `receive.maxInputSize`。同时禁止删除和非快进。Node 推送钩子只接受工作分支，逐个检查新增提交，拒收 `.review-tmp/` 文件和含 `Co-authored-by` 的提交信息。
- **导回**：从交换仓库 fetch 工作分支，只做快进；工作区有未提交改动、已切到其他分支或历史分叉时保留工作区，并记运行事件。工作区池的 detached HEAD 可以快进。

`<webUrl>/api/runs/<运行>/git` 提供 `info/refs`、`git-upload-pack` 和 `git-receive-pack`。`src/agents/run-git-http.ts` 按 CGI 调用当前 Git 安装里的 `git-http-backend`，请求体与响应流式转发，gzip 请求体保持原样。只缓冲至多 16 KB 的 CGI 头，不把 Git 包读进主线程内存。

凭据沿用 `cloud-tools.ts` 的 `oct_` 运行票，新增 `git: none | read | write`，默认 `none`。后端集成显式调用 `issueCloudCredential(..., {git: "read" | "write"})`；本期不向豆包提示注入 Git 信息，不改变调度。

| 请求 | 校验与结果 |
| --- | --- |
| clone / fetch | Basic 密码或 Bearer 为运行票；`read` / `write` 均可读 |
| push | 只有 `write`，且只能更新交办分支 |
| 缺票 / 旧票 | 401，带 `WWW-Authenticate: Basic realm="omem"`；旧票提示来自之前一次运行 |
| 错误运行 / 身份变化 / 空间越界 | 403；`validateCloudGitIdentity` 是第 2 期独立云端身份接入点，目前核对运行用户、账号状态和可访问空间 |
| 开关关闭 / 尚未开放仓库 | 404 |

每次 Git 数据请求记 `via: git-http` 运行事件，不记录票。工作区脏或不能快进时，交换分支保留收到的提交，并记录未导回原因。成功、失败、取消后撤销票并删除仓库；服务启动异步清理超过一天的残留，仅遍历交换目录。

推到 origin 仍由宿主按现有的确认推送流程执行，交换仓库不带 origin 凭据。

完整与轻量 CLI 共用 `omem git-credential`，`get` 输出用户名 `omem` 和环境变量 `OMEM_RUN_TICKET` 的票；`store` / `erase` 不保存任何信息。连接时用 `git -c credential.helper='!omem git-credential' clone <本轮Git地址>`，未安装时可用 `!npx -y @omem-ai/cli git-credential`。

推上来以后照现有交办流程走：宿主在工作区里运行相关检查，再交评审。沙箱自报的测试结果只作参考。

### 5.2 评审

评审角色拿只读的票：能 fetch 交办分支，不能 push；结论照现有的评审工具（`submit_review` 等）交。评审用哪个后端和模型仍按现有的评审设置选，豆包 OpenAPI 到 L3 后只是多一个可选项；编码和评审都落在它上面时，建议在模型上错开。

### 5.3 内部命令行和派什么活

云端沙箱自带不少命令行（组织的内部命令行、各种取数工具），带着这个人的组织登录态，很多查数、看日志的事它自己就能做，不必经 omem 转。但 omem 的命令审批（`security.protectedCommands`）管不到沙箱：它执行什么、写不写，宿主看不到也拦不住。

所以管的办法是**控制派给它什么活**，而不是管它执行哪条命令：

- **按任务类别放行**：后端档案加 `allowClasses`（任务类别见 [ai-policy.md](ai-policy.md) 2.1）。选 AI 时这是硬约束：不在名单里的类别，豆包 OpenAPI 不进候选。默认值按级别给：L0 / L1 是 `chat`、`writing`、`lint`、`routine`；L2 加 `watch`、`agents`；L3 加 `coding`、`review`。本人在 Agent 页改。
- **Agent 档案和规则可以再收紧**：档案里写 `cloud: false`，或者规则的动作里点名后端，就不派到云端。
- **内部命令行要不要算能力**：调度里“这次需要内部命令行”（`prefersProtectedCommands`）现在只认本机后端。对豆包 OpenAPI 加一个能力 `cloudCommands`（探测时记下沙箱里有哪些命令，由插件声明要找的命令名），本人打开后，**只读的**巡检、分诊、取数可以派给它；仍需审批的写操作只派给本机后端。
- 云端执行的命令不会出现在运行事件里，运行页给这类运行标“在豆包云端执行，命令未经 omem 审批”。

## 6. 安全边界

- **豆包以本人身份操作飞书**：云端 Agent 是本人的豆包，本来就能以本人身份建文档、发消息（`doubao-send.ts` 用的就是这个能力）。AGENTS.md 规定 Agent 不能有以本人身份发消息的工具；这条在豆包云端只能靠提示约束，宿主拦不住。所以：
  - 晋升到 L2 及以上时，确认页明确写出这一点，由这个人自己确认；
  - 派什么活由 `allowClasses` 控制（5.3），访客的运行没有令牌、不会派过去；
  - 运行里出现的飞书产物都记审计，提醒令牌的主人。
- **成员**：成员用自己的豆包授权（3.0），探测和对人都按成员做；没授权的成员不能用。
- **凭据**：票只在内存里，按运行作废；沙箱里留下的旧票照现有规则拒收并提示（`retired`）。

## 7. 要改的地方

| 位置 | 改什么 |
| --- | --- |
| `src/agents/doubao.ts` | 补权限（`doubao:model:read`、`doubao:project:read/write`、`doubao:session:list` 等，改了要本人重新授权，飞书后台也要开）；`agent_config.model_config`；项目；长提示和图片走文件；流重连和轮询；409；产物 |
| `src/agents/models.ts`、Agent 页 | 豆包 OpenAPI 的模型列表从接口取 |
| `src/agents/cloud-probe.ts` | 环境、身份、对人、Git 往返四步；记级别和凭据 |
| `src/agents/capabilities.ts` | `doubao` 的能力按探测级别算：L1 `http`，L2/L3 新增 `cloud-cli`；L3 加“能用 Git 端点的工作区” |
| `src/agents/cloud-tools.ts`、`src/auth/` | 票 + 身份双重校验；L2 起按角色清单给工具 |
| `src/remote-client.ts`、CLI | `OMEM_RUN_TICKET`；`omem whoami`；`omem git-credential` |
| 新文件 Git 端点 | `git http-backend` + 推送前检查；经 peer 转发 |
| 插件 SDK | 清单的 `cloudIdentity` |
| 调度（`dispatch.ts`、选 AI） | `allowClasses` 硬约束；按运行身份取豆包令牌，没授权就不进候选；豆包命令行失败时可退到同模型族的 OpenAPI |
| `src/auth/features.ts`、连接 | 飞书连接加“豆包云端 AI”功能；`doubao.ts` 先找运行身份的连接令牌，本人再退回 `secrets/doubao.json` |
| 文档 | `status.md`、`acceptance.md`、`external-access.md`、文档站对应页、变更记录 |

## 8. 分期

| 期 | 内容 | 依赖 |
| --- | --- | --- |
| 1（已做，2026-12-05） | 指定模型、模型列表、项目、长提示走文件、流重连和轮询；按人用豆包令牌（飞书连接的“豆包云端 AI”）；`allowClasses` | 飞书后台开通新权限，各人重新授权；假接口回归已通过，真实账号验证见第 9 节 |
| 2（已做，2026-12-06） | 身份探测、按人分级、票 + 身份、沙箱里用 omem 命令行（L2）；`cloudCommands` | 1；组织插件声明 `cloudIdentity` |
| 3 | Git 端点已实现（2026-12-05）；编码和评审上云（L3）待接入 | 2（Git 端点本身可以和 1 并行做，鉴权先用现有的云端运行凭据） |
| 4 | omem 的豆包插件（MCP、静态 Bearer，之后 OAuth DCR） | 暂不做（本人 12-05） |

第 2 期落地说明：

- **记录和确认**：用现有 `kv` 按后端、用户保存最近探测和已确认结果，升级需本人或该成员确认；地址、授权应用、插件或身份来源变化使原确认失效。
- **身份核对**：用官方 `authen/v1/user_info` 查豆包令牌的实际主人，再按已绑定的飞书身份或邮箱对应 omem 用户。插件身份必须认成同一用户。
- **运行连接**：L2 使用 `cloud-cli`，票在 `X-Omem-Run-Ticket`，身份在 Authorization；L1 保留原 HTTP 协议，只凭运行票调用配置与角色共有的工具。L2 不受 `cloudTools.tools` 的旧清单限制，仍按角色、成员、空间裁剪。
- **到期处理**：每小时用索引检查最多 200 份记录并轮转游标；满一周重探。L2 身份到期时先尝试重探；重探失败保留授权并在下一小时重试，变化结果待确认。运行请求拿不到有效身份时按运行失败降级；成功运行清零连续失败，失败按运行去重。
- **派活**：L2 默认加 `watch`、`agents`。需要命令行时，只有开启 `cloudCommands` 且探测到命令的云端后端进只读候选；需审批的命令写操作只派本机。运行记录提供 `output.cloudExecution`。编码、评审和 Git 往返探测仍属第 3 期。

界面由后续网页改动接入。接口与展示字段见 [云端后端调工具](external-access.md#豆包按人探测和运行票)。真实沙箱验证需要先发布含 `whoami` 的配套 CLI；本期验证使用假 OpenAPI 和测试插件。

第 1 期做完，不用工具的角色（写作、总结、复核）就可以从豆包命令行换到 OpenAPI。

## 9. 要先用真实账号验证的

- `GET /models` 在本人的应用下返回哪些模型；续接会话时 `model_config` 是否照常生效。
- 沙箱：有没有 git、node、npx，能不能访问公开 npm 源；文件在会话之间留多久；单轮能跑多久；同一个人能同时开几个会话在跑。
- 长会话里沙箱的登录态环境变量会不会更新（实测约 2 小时过期、不续）。
- 回复完成的通知能不能关；放进项目后是否还通知。
- 企业自建豆包插件怎么上传、谁审批，MCP 地址能不能是内网 HTTPS。
