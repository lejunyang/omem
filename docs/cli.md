# omem 命令行

`omem` 是同一套个人库的命令行入口。Web、CLI 和飞书机器人共享服务、材料、记忆与事项。CLI 不建立另一份数据库，也不要求用户克隆源码。

## 安装与第一次使用

发布后的安装命令（需要 Node.js 24+）：

```bash
npm install -g omem
omem setup
omem open
```

`setup` 在交互终端显示可选能力：方向键移动，空格多选，回车进入子选项。文档解析可选择 DOCX 环境或连同 PDF 模型；中文向量和决策模型可选安装后启用，也可仅准备资源。最终汇总支持返回调整或退出，确认后才安装；全部准备成功后保存所选设置并初始化缺失配置，最后可选择启动或重启服务。跳过可选能力仍可只初始化基础配置。已有配置的其他设置保留，安装期间配置被别人修改则拒绝覆盖。

`open` 显示网页地址；默认 http://127.0.0.1:4317。向导中的启动或重启，以及独立的 `service start`，都使用包内 PM2 管理进程；关闭终端后仍运行，进程异常退出会重启。**未安装系统开机自启动，电脑休眠期间也无法拉取消息。** 已有 systemd、容器或其他管理器时按原方式读取新配置，不再套一层 PM2。

基础保存、全文搜索和 Web 不需要 Bun、osdk、Python 或本地模型；原有 `init`、`service start` 仍可使用。向导选择解析或本地模型前，按[依赖与模型](../skills/omem-cli/references/dependencies.md)准备服务机器上的 osdk。AI 需要另行安装并登录 Agent CLI，默认配置为 Traex ACP / example-model-a。setup 只下载本人选中的资源；消息采集和机器人绑定不会随初始化开启。`omem agent probe` 读取 ACP 的可选模型与思考强度；实际调用权限需使用 `agent check --test` 或网页的调用检查。

npm 安装会取得生产依赖，包含官方 lark-cli、PM2 和本地向量推理库；本人登录仍需 `omem lark login`。Docling 和模型权重按需准备，具体安装、下载体积、存储和升级见[依赖与模型](../skills/omem-cli/references/dependencies.md)。

发布包只包含运行代码、网页、角色资源、配置模板和使用技能；不包含本仓库的 `.repo-review`、个人配置、数据库、消息、原件、密钥与模型权重。许可证为 Apache-2.0。是否已实际发布、当前验收结果见[实施进度](reader-first/progress.md)；打包成功不代表 npm 已发布。

## 帮助、目录和连接

```bash
omem --help
omem import --help
omem messages watch --help
omem --version
omem config path
omem config show
omem config validate
omem doctor
omem doctor --local --verify-models --json
omem status --json
```

| 设置                           | 已安装版本默认值         | 用途                                                       |
| ------------------------------ | ------------------------ | ---------------------------------------------------------- |
| `--data-dir` / `OMEM_DATA_DIR` | `~/.omem`                | 数据库、原件、运行轨迹、PM2 状态和日志                     |
| `--config` / `OMEM_CONFIG`     | 个人库中的 `config.json` | Agent、学习处理、模型和机器人配置                          |
| `--port` / `OMEM_PORT`         | `4317`                   | 本地监听端口及默认连接端口                                 |
| `--url` / `OMEM_URL`           | `http://127.0.0.1:4317`  | CLI 连接现有服务，适合远程部署                             |
| `OMEM_TOKEN`                   | 无                       | 已有服务器访问令牌；CLI 放入 Authorization，不作为模型输入 |
| `OMEM_HOST`                    | `127.0.0.1`              | 服务监听地址；对外部署仍需自行配置网络和访问控制           |

全局选项可放在子命令后，例如 `omem service status --json`。`init` 遇到已有配置会保留它，指定不存在的 `--config` 不会静默换成另一份配置。改变配置后用相同目录、配置、端口运行 `omem service restart`。`service` 管理本机实例，`--url` 只改变 API 连接目标，不能用它控制远程 PM2。

源码开发继续使用 `osdk run dev`，默认数据仍在仓库 `.omem`；开发配置仍为 `omem.local.json`，不迁移、不覆盖已有库。安装版从任意目录运行都使用固定的个人目录。想连接已有开发服务可显式指定 `omem --url http://127.0.0.1:65091 ...`；该端口以开发终端显示为准。

退出码：0 成功；1 执行失败或服务不健康；2 参数错误/未知命令；130 用户中断。普通数据命令支持 `--json`，stdout 为结果，stderr 为错误或进度。交互 `setup --json` 在终端完成选择后返回设置摘要；选择和安装进度写 stderr。脚本或 Agent 没有交互终端时须指定组件，例如 `omem setup embedding --json`；显式组件形式只准备资源，不改变功能开关。`serve` 和交互登录直接显示运行输出，不作为 JSON 数据命令。`doctor` 不启动服务、不调用模型、不下载依赖；默认检查安装和文件元数据，`--local` 跳过 HTTP 服务检查，`--verify-models` 才完整读取已下载权重校验摘要，功能启用、安装与校验状态分别显示。

## 保存、搜索和提问

首次启动网页提示设置主助手与工作 Agent。打开 `/#/settings`，检测服务机器可见的 Traex、Codex ACP、Claude ACP，选择实际支持的模型；切换模型后重新读取思考强度。可共用或分别选择主助手、材料与文章整理、记忆整理、编码和代码评审，保存后新任务立即使用，已排队编码保留原配置。设置不会开启采集或学习。`omem agent discover/settings/check/setup` 提供相同的检测和配置入口；命令可用、ACP 连接和模型实际调用分别显示，完整步骤及 JSON 示例见[Agent 设置](../skills/omem-cli/references/agents.md)。

新增 `omem data info/backup/restore/migrate/archive/prune` 管理本机个人库。`archive/prune` 默认预览，`--apply` 才执行；备份/归档前停止服务及前台开发进程。指定新目录恢复，不覆盖原库。冷存储保留固定 ID，消息游标和去重状态仍在热库。完整目录、保留内容及命令见[个人库与冷存储](reader-first/data-lifecycle.md)。

```bash
omem import file ./会议记录.md
omem import git ./project src/main.ts --ref HEAD
omem import lark https://example.feishu.cn/docx/TOKEN
omem import text '周五前补充上线方案' --title '项目安排' --source-id project-note
omem sources list --json
omem search '上线之前要完成什么'
omem search '入口函数' --purpose implementation
omem ask '项目的发布流程是什么？'
omem ask '需要谁确认？' --conversation 上次返回的会话ID
omem ask '解释实现过程' --research
```

问答返修会逐条记录独立复核意见对应的最终段落和原文依据，未解决的问题在回答里说明。记录修改不代表内容已被独立确认；有新疑问时只补查对应段落。旧意见不会因启动另一轮补查而消失。

文件/Git 从运行 CLI 的机器读取，再上传到服务；飞书链接由服务机器的官方 lark-cli 登录身份读取。PDF/DOCX 上传到服务端解析，因此解析器应在服务所在机器准备。输入路径是明确授权的单个文件，不递归扫描全部目录。同一个 `--source-id` 的文字记录可追加版本；未指定时每次新建来源。

`search` 直接返回检索结果，不调用生成式模型；目的支持 balanced、concept、implementation、background、follow-up。已准备并启用的本地 Decision 模型可对前排候选判断相关性和证据作用，默认最多增加八秒等待，retrieval.decisionBudgetMs:0 可显式等待全部候选；0.8B 或同批切换模型修订时只附评分建议（assessment.advisoryOnly），保留原顺序和全部候选，单一较大模型可调整阅读顺序；模型未就绪或不可用时保留原排序，首次可后台预热，运行不下载。精确名称与显式代码导航直接定位。评分依据见 JSON 结果的 assessment，分数尚未校准。命令行检索等待不设固定总时限，评分预算由服务配置决定；Ctrl+C 断开本次请求并返回退出码 130，服务停止后续评分，正在执行的本地批次须先返回。`ask` 让 Agent 自主检索和补读，普通模式可沿现有流程提出事项变更，`--research` 只调查作答。返回会话 ID 可继续追问。Ctrl+C 尝试取消本轮服务端调用；无法送达时明确提示，不能假装已停止。CLI 等待问答不设固定总时限，实际 Agent 由活动超时管理。

已启用中文向量检索后，后台还会为材料中正式保存的范围概念建立语义索引，用于连接不同措辞与代码名称，无需下载新模型或重新导入未变原件。检索健康状态的 `semantic.concepts.pending` 非零表示这部分仍在补建；全文与已有正文向量继续可用。JSON 命中的 `semantic-concept` 表示这条召回路线，仍须阅读原文核对。未安装或未启用向量模型时沿用词面检索。

助手会围绕问题自主补查，仍有重要推断或适用条件不确定时可请求独立复核。复核从问题、草稿与同版引用原文开始，仍能补读获准材料；发现问题后作者修改答案并保留已确认的前提。复核完成不代表答案一定正确，也不应用个人记忆或事项。

已提前准备并显式配置 `retrieval.reranker` 的 cross-encoder 也能重排词面候选，向量模型关闭或暂未就绪时仍可使用。加载失败保留原检索，资源恢复后可重试，运行不下载。JSON 的 reranking 记录实际模型、相关分与重排前检索分；相关分不是答案正确概率。默认配置没有开启重排器，setup 向导也没有重排器选项。

完整 Capture 可用 `omem import capture input.json` 或 stdin，最小示例：

```json
{
  "source": "file",
  "externalId": "notes:release",
  "title": "发布记录",
  "parts": [{ "type": "text", "text": "发布前由负责人确认回滚方案。" }]
}
```

`omem sources revision <revision-id>` 读取仍可用的固定原件；`omem sources history <source-id>` 查询来源历史身份。已回收的旧原件会提示原因，不自动改读新版。来源、版本 ID 用于连接，不用文件名猜测。

代码和文档现在只保存同一来源的最新版原件。旧引用保留定位和摘要，并提示原件已替换；聊天和反馈保留事件原文。PDF/DOCX 先保存原文件再后台解析，失败后也能下载和重试。`omem imports list/show` 查询导入状态，`omem materials list/show` 查询当前原件。

重新处理使用 `omem reprocess run <对象> <ID> --action <方式> --replace --wait`。方式分为解析原件、重新理解、重写用途、读取远端新版和重新写作；省略 `--replace` 保留处理中的旧成果。`reprocess delete` 删除派生成果，保留原件，已人工调整的事项也保留。`list/show/retry` 跟踪或重试实际处理阶段，排队不代表完成。步骤与失败语义见[原件与重新处理](../skills/omem-cli/references/reprocessing.md)。

保留既有记忆并按新版重核验时，启用学习 Agent，使用 `omem reprocess run source SOURCE_ID --action refresh --wait`，省略 `--replace`；网页需要取消默认勾选的删除旧成果选项。学习关闭时读取新版只更新原文。重新处理作业完成与记忆刷新 `applied` 分开核对，当前刷新记录通过 `GET /api/memory-refreshes` 查询；操作前提与失败处理见同一使用指引。

日志默认 `info`，可用 `omem config logging debug` 调整，重启服务后生效；`OMEM_LOG_LEVEL` 优先。`omem service logs --lines 100 --level warn --job JOB_ID` 按等级和任务查询脱敏记录，也支持 `--source` 与 `--message`。后台 PM2 日志按大小和日期轮换，默认每文件 10 MiB、保留 7 份归档，详见[日志设置](../skills/omem-cli/references/logging.md)。

## 写作、记忆与事项

```bash
omem knowledge list --json
omem knowledge show 'guide:release'
omem knowledge write page.json
omem memories list
omem tasks list
omem jobs list
omem jobs show JOB_ID
omem jobs retry JOB_ID
omem jobs cancel JOB_ID
```

`knowledge write` 复用网页的页面计划、原始快照调查、写作与独立补查流程。先从 `knowledge list` 的 materials 获取当前 revisionId，填入计划文件：

```json
{
  "brief": {
    "key": "guide:release",
    "title": "第一次发布项目",
    "order": 0,
    "kind": "tutorial",
    "reader": "第一次负责发布的同事",
    "goal": "能准备、执行并验证一次发布",
    "scenario": "准备将一个小改动发布到生产环境",
    "questions": ["发布前要准备什么？", "失败后如何回滚？"],
    "entryPaths": [],
    "topicPath": ["项目指南"]
  },
  "revisionIds": ["替换为实际的当前版本ID"]
}
```

成功响应表示写作已排队；用 `knowledge list` 查看 pages 的 maintenance 状态，失败不冒充已发布。记忆纠正继续使用 Web。CLI 不绕开 MemoryService 直接改事实。

已配置 ACP 主助手并接通材料库时，`ask` 直接在获准原件快照中自主查读，不要求先 `search`，也不固定等待开场检索或评分。搜索、语义召回和代码导航按需调用；可用 `read_materials` 批量补读已知范围，减少逐窗口往返。独立复核用具体疑点限定补查，操作步骤核对所需设置及对象 ID 的真实获取入口；发布文章、记忆应用与编码评审保留既有要求。连接失败仍返回失败或待重试状态，不能把跳过开场检索当成可以无依据回答。详见[问答工作流](../skills/omem-cli/references/workflows.md#记录找回追问)。

普通 `ask` 的事项交办与状态变更采用独立语义判断，核对完整请求及实际对象，随后由 MemoryService 应用；普通查询和 `--research` 不执行事项操作。沿用已配置的主助手，不要求本地决策模型。连接失败、对象含糊或版本变化时保留具体原因，实际完成情况以回执及 `tasks list --json` 为准。持续对话、取消和当前识别限制见[随包事项指引](../skills/omem-cli/references/task-requests.md)。

检索给模型评分前按原问题及各变体的召回路线轮流覆盖候选，评分前只按候选身份去重，原件阅读配额留到判断后。交叉编码器先给各候选一个窗口，再补读其余窗口；长范围按原文连续分窗，先安排命中位置，不再固定抽掉中间代码。每个窗口携带声明或章节名称，已保存且范围相交的概念只作检索提示；按实际 tokenizer 的 query/passage 合计 512 token 分窗，推理禁止静默截断。默认推理预算 20 秒，可用 retrieval.rerankBudgetMs 设置正整数毫秒，0 等待全部评分窗口，预算在模型加载后开始；正在执行的小批次无法即时中断。rankingStatus 记录未评分原因及 evaluatedWindows / plannedWindows，计划覆盖不代表实际读完。完整评分按相关分排序，部分评分只在已评分位置间调整，未评分候选保留；模型分不与检索用途权重混算，低分不直接删除。原始材料的 text / snippet 优先返回完整检索结构，最多 6000 字符；超长结构返回命中附近的连续原文，readingRange 标明实际行号及 complete=false。matchedRanges 仍记录实际匹配或最高分窗口，不能当作返回正文范围。sourceTarget 保留结构原件的固定身份、行范围与全部片段，单个 fragmentId 只作旧接口入口。

Decision 默认用独立八秒预算，可用 retrieval.decisionBudgetMs 设置正整数毫秒，0 等待全部候选并允许冷加载；无时限模式也关闭单次判断的内部时限。Decision 读取完整的函数或章节，展示摘录不再用作判断输入。判断需要背景时，在预算内补读一次同一固定 revision 的最小父结构；补读范围须全部可见，不扩读整个文件或其他来源，原件已移除则不补读。assessment.input 记录实际判断的文本摘要、字符数与固定定位，contextRead 说明补读成功、不可用或预算用尽。成功补读且实际判断输入与宿主原件摘要一致时，返回正文和 sourceTarget 同步采用该父结构；超长正文仍标明部分阅读范围。2B / 4B 的答案选项概率 ≥.9 且明确或条件性支持概率合计 ≥.9 时，可优先于未判断候选；其他判断只在已判断位置间排序。低答案概率不能单独排除背景、冲突或缺条件的材料；省略仍要求无关 ≥.98、无覆盖 ≥.95、无支持 ≥.95，并保留不确定及待补读项。0.8B、同批切换模型或修订只附建议，不重排或省略。概率尚未在本任务校准，.9 不能读成九成正确；模型未就绪或失败沿原检索继续，未判断项保留给 Agent。

独立复核若确认正文和阅读目的，只需修正已有材料引用或背景依赖的行范围，会直接提供准确范围，由服务修改行号和原文摘录，再启动新独立会话补查相关段落。其余获准原件仍可补读；需要修改正文或发现实质问题时回到写作与全文复核。这个分支不新增 CLI 参数，不要求用户手工修引用。

处理中原件换版或移除会停止旧输入，并提示 `KNOWLEDGE_INPUT_CHANGED`。先查看当前材料，再重新发起写作或重试重新处理请求；普通整理保留已发表旧文，`--replace` 已删除旧文的请求则不会恢复它。重启可从持久父复核记录恢复匹配的完整草稿，随后按普通返修和全文复核继续，不沿用上轮接受结论。详细行为见[文章持续维护](reader-first/publication-lifecycle.md)与[重新处理](../skills/omem-cli/references/reprocessing.md)。

需要先规划目录再生成多篇文章，用 `omem knowledge outline`。Web 的知识库也提供同一草案流程；保存草案不启动写作，提议可由已配置 Agent 调查材料，确认后才应用正式页面计划。完整 JSON 与命令步骤见[随包目录草案指引](../skills/omem-cli/references/knowledge-outlines.md)，实现与范围说明见[知识目录草案](reader-first/knowledge-outlines.md)。

```bash
omem knowledge outline list --json
omem knowledge outline create outline.json --json
omem knowledge outline show OUTLINE_ID --json
omem knowledge outline propose OUTLINE_ID --version VERSION --json
omem knowledge outline save OUTLINE_ID edited-outline.json --json
omem knowledge outline apply OUTLINE_ID --version VERSION --json
omem knowledge outline delete OUTLINE_ID --version VERSION --json
```

create 文件是 `{title,reader,goal,topicPath,materialKeys,contextIds,pages}`；pages 可为空，后续让 Agent 拟目录。save 文件是 `{version,draft}`，draft 使用同一完整结构。来源 key 从 `knowledge list` 获取，项目/主题 ID 从 `contexts list` 获取；不要把 revisionId 填成 materialKey。propose 和 apply 是后台排队，随后读取 show 的 state、error 与 pageStatuses；ready 只代表草案可编辑，正文是否已发表要逐页检查。版本冲突后读取现状再合并修改。

若希望每份新材料自动整理记忆，将配置 `learning.enabled` 改为 true，确认 `learning.profileId` 后重启。这会使用 Agent；仅安装或 `init` 不默认启动这类调用。主动整理文章是单独的显式请求。

## 个人飞书消息和机器人

需求跟进可用 `contexts create/assign` 明确项目范围，然后 `requirements track '名称' --goal '交付目标' --context PROJECT_ID --watch`。`requirements list/show` 查看状态和正文，`handoff KEY --to NEW_DIRECTORY` 导出实现交接。`requirements board/follow/unfollow` 将明确行动关联到个人待办。`develop prepare/refresh/repository` 准备远端仓库并查询固定版本；`develop inspect/read/configure` 让 Agent 从项目原文补齐开发配置；`develop register/start/show/resume/diff/apply` 提供独立副本中的编码、项目规则、实际检查及独立评审；应用补丁不自动提交或发布。用法和当前限制见[需求跟进](reader-first/requirement-followup.md)。

只需持续理解项目安排与变化时，使用 `contexts view start PROJECT_ID`，再用 `contexts view show PROJECT_ID` 查看同一文章和处理状态。`list` 查看所有范围，`refresh` 重试，`pause/resume` 控制自动维护。需要已归属材料和可用 Agent；新增材料进入同一范围后自动更新，失败保留旧文。`current=false` 须补读原文；不新增采集、待办或通知。操作和限制见[项目视图](../skills/omem-cli/references/context-views.md)。

```bash
omem lark login
omem lark status
omem messages discover --json
omem messages chats '会话名称' --json
omem messages watch CHAT_ID
omem messages status
omem messages enable
omem messages sync
omem messages inbox --json
omem messages pause
omem messages unwatch CHAT_ID
omem messages exclude CHAT_ID
omem messages configure messages.json
omem messages auto-watch status --json
omem messages auto-watch configure auto-watch.json --json
omem messages auto-watch run --json
omem bot setup
omem bot status
```

登录和采集需在服务所在机器完成；使用随包锁定的官方 lark-cli，不要求手动寻找 node_modules。discover 刷新最多300个最近活跃会话，不自动订阅；chats 按名称查询本地候选，同名群先消歧。watch 选择会话，enable 开启采集，pause 停止个人采集与自动发现并保留订阅和历史。unwatch 停止普通订阅，提及例外仍按原设置处理；exclude 明确排除的会话也不会被提及例外重新纳入。免打扰默认过滤；@自己/所有人由独立提及来源处理，实际限制仍见[个人消息](reader-first/personal-messages.md)。

`messages.json` 示例：

```json
{
  "enabled": false,
  "intervalMinutes": 10,
  "historyHours": 24,
  "mentionExceptions": true,
  "resources": true
}
```

采集只读消息和资源，不改变未读状态，不发送、回复或删除消息。文档、图片与附件的读取/理解状态在 inbox 中区分，排队不代表已经理解。决策模型是可选分流，复杂理解仍交给 Agent。

本人可直接要求主助手「每半小时关注我参与的需求群，忽略推广群」，无需逐个指定 ID 或拉机器人进群。自动关注由 `auto-watch configure` 保存本人政策，未修改字段保留；自动关注和采集开关需同时开启。默认每30分钟查看最近100个候选、自动关注最多20个群。先排除人工设置和免打扰，再抽最近24小时最多6条文字，缓存30分钟，按快速模型的六个维度判断。模型不可用或含糊就待判断，来源、理由和是否模型判断都可查询；自动订阅从当前时刻增量读取。focus/ignore 变化先暂停旧自动群并重评，人工订阅优先；暂停自动发现仅停止新选择。字段范围与完整配置见随包的[会话关注与定时简报](../skills/omem-cli/references/schedules.md)。

机器人通知复用已有绑定、投递与重试流程；与个人登录是两套独立授权。首次接入按[机器人创建与绑定](../skills/omem-cli/references/lark-bot.md)操作。安装版 `omem bot setup --start` 准备个人配置、启用连接，并启动或重启服务。加密密钥自动保存在个人数据目录的 `secrets/master.key` 并复用；若设置了 `OMEM_SECRET_KEY` 则沿用环境密钥。已有凭据不能用新密钥替换，备份含本机文件密钥，需私密保管。

`bot setup` 不带 `--start` 时只准备本机配置并显示入口；连接 `--url` 远端时只显示入口，不改配置。`bot create/authorize/connect` 返回可恢复的 `setupUrl`；`pending/show/pair/confirm/cancel` 可继续同一次接入。`connect <json-file>` 接受 `{appId,source,clientSecret?,config}`，source 为 manual 时需 clientSecret，botmux 时由服务机器读取已有密钥。网页刷新后保留授权或配对；服务重启后的未完成平台授权需重新发起，已保存配对可继续。源码独立前端用 `--web-url` 指定网页地址。个人只读采集不因此获得消息写权限。

随包 skill 的读取与复制：

```bash
omem skills path
omem skills show
omem skills install /absolute/agent-skills
```

install 会复制 `omem-cli` 及其 references 到指定目录，不安装全局 hooks；目标已存在时拒绝覆盖。升级 omem 会更新包内 skill，但之前复制给其他 Agent 的副本不会自动同步。先比较定制内容，再安装到新目录或合并需要的更新。

## 定时任务与简报

网页「定时任务」与 `schedules` 共用保存的设置和运行记录。本人也可通过普通 ask 或机器人私聊要求「工作日九点整理等待回复和今天要做的事」，主助手先查同用途任务，再用 work_action 保存或调整。默认「发现飞书会话」和「每日简报」模板均暂停，不开启私人采集。

```bash
omem schedules list --json
omem schedules show TASK_ID --json
omem schedules configure TASK_ID brief.json --json
omem schedules add new-brief.json --json
omem schedules pause TASK_ID --json
omem schedules resume TASK_ID --json
omem schedules run TASK_ID --json
omem schedules delete TASK_ID --json
```

configure 的文件包含 kind、name、instruction、contextIds、enabled、timing 和 show 返回的实际 `expectedVersion`；add 用于没有对应任务的新用途，不需要版本。kind 为 `daily_brief` 或唯一的 `lark_discovery`。间隔格式为 `{"type":"interval","everyMinutes":30}`；简报还支持五字段 Cron，例如 `{"type":"cron","expression":"0 9 * * 1-5","timezone":"Asia/Shanghai"}`。自动发现仅支持间隔，其启停和频率同步到 autoWatch 政策。

简报用主助手 research 模式读取实际事项、跟进需求、编码状态与已采集材料，不能修改事项或发起编码。同一天且状态未变保留旧结果，不重复通知；跨日可生成当天简报，未绑定机器人时保留站内结果。run 只安排一次执行，不改变周期或启用状态；暂停的简报可手动执行，自动发现仍须两个授权开关开启。queued 或通知入队不代表已生成或送达，show 返回实际结果、失败原因和通知状态。

服务停止、关机或休眠期间不运行；启动最多补一次到期任务，不补跑全部遗漏时段。暂停或删除停止旧执行，删除的模板不因重启恢复。完整文件示例、授权和恢复步骤见[随包指引](../skills/omem-cli/references/schedules.md)。

## 外部工具与技能装配

`omem capabilities` 登记已有的只读 CLI、MCP 和技能，不安装依赖或自动登录。它们保存在服务机器的个人目录，主助手按需发现和补读；编码任务固定选择，独立评审可读相同工具回执。

```bash
omem capabilities add ./capability.json
omem capabilities list --json
omem capabilities check CAPABILITY_ID --json
omem capabilities attach PROJECT_ALIAS CAPABILITY_ID
omem capabilities disable CAPABILITY_ID
```

实际任务仍由用户自然语言交办，命令供 Agent 配置与排障使用。使用与服务相同的 `--data-dir`；此组暂不支持 `--url` 操作远端配置。完整 JSON、MCP 连接类型、凭据引用和调用方式见随包的[能力装配技能](../skills/omem-cli/references/capabilities.md)。主助手可将选中的正文和图片保存为统一材料，当轮引用、后续找回；直接 CLI 读取后可用 `omem capabilities capture CAPABILITY_ID RECORD_ID --title "材料标题"` 保存。保存原件不等于已生成文章或应用记忆。真实 Figma、远程私有 Git 与 Claude 编码仍需分别验收。

## 可选本地能力

先按 [one-sdk 官方安装说明](https://github.com/lejunyang/one-sdk#install) 安装 osdk，用 `osdk --version` 确认当前账户能找到命令。相应 setup 会准备 Python / uv，无需自行安装。以下命令在服务机器执行，`--url` 不支持远程准备：

```bash
omem setup documents
omem setup document-models
omem setup embedding
omem setup decisions
# 可选；默认只下载 2B
omem setup decisions --model 4b
omem setup decisions --model 9b
omem setup decisions --model both
omem setup decisions --model all
```

- documents 安装锁定的 Docling Python 环境；document-models 下载锁定的 PDF 布局和表格模型。
- embedding 下载中文向量模型，之后设置 `retrieval.enabled:true` 并重启。
- decisions 默认下载 StartLux 2B 并准备 MLX 环境，`--model 0.8b|2b|4b|9b|both|all` 可选择；both 为 2B+4B，all 为四种。当前需要 Apple Silicon Mac。之后设置 `decisions.mode:"auto"`、`"0.8b"`、`"2b"`、`"4b"` 或 `"9b"` 并重启；auto 只在已安装 0.8B/2B/4B 中按内存和负载选择，不动态下载或自动加载 9B。9B 尚未实际推理验收。

可选运行环境与模型声明在个人库 `optional/`，模型字节由 osdk 的用户级数据与缓存目录保存，`--data-dir` 不自动迁移共享权重。普通服务启动不会隐式下载。重新 setup 更新未定制的包内资源，保留用户修改并说明冲突；不会自动开启功能。Windows Python 路径已适配，跨平台完整安装验收仍以 progress.md 为准；PDF OCR 尚未开启。下载来源、体积、诊断与升级操作见[依赖和模型](../skills/omem-cli/references/dependencies.md)。

## Agent 超时

编码和评审可通过 `development.codingProfileId` / `reviewProfileId` 分别选择；已交办任务保留原配置。提供方支持状态、探测与示例见 [Agent 提供方](reader-first/agent-providers.md)。发现模型列表不等于认证或编码已验证。

过去 `timeoutMs:480000` 是从启动开始计算的八分钟总时限，长调查即使持续调用工具也会被打断。现在：

```json
{ "idleTimeoutMs": 480000 }
```

八分钟内有 ACP 初始化响应、有效会话更新、工具进展或模型输出就续期；思考片段只更新活动时间，不保存其内容。stderr 日志和宿主自己的轮询不会续期。完全静默八分钟才结束进程。工具正在执行但没有任何进展通知时同样可能超时，可按实际工具耗时提高 idleTimeoutMs。一般没有总时长上限；确实要限制成本时显式加入 `maxDurationMs`。

旧配置 `timeoutMs` 继续被接受，但语义改为无活动时限；同时填写时 idleTimeoutMs 优先。助手外层、独立复核及旧代码理解入口也接收活动续期。HTTP 单次非流式模型因为没有中途活动，仍按无响应等待限制处理。用户取消保持有效，不需要等超时。

## 让其他 Agent 使用

仓库根 `skills/omem-cli` 随 npm 包分发，内容包括如何挑选命令、材料/会话处理和诊断。查看或复制到用户指定的位置：

```bash
omem skills show
omem skills path
omem skills install ./my-agent-skills
```

不会擅自修改全局 Agent 配置。目标存在时拒绝覆盖，以保留定制。使用 Agent 自己支持的 skills 配置加载复制后的目录。

## 开发与发布

阅读对照的工具条件要求模型实际使用原文工具；没有使用的条件不纳入工具效果结论。额外回显的 JSON Schema 描述由宿主机械移除，原始输出保留，正文和引用不改写。入口修复后可用 `--data <固定验收备份目录> --frozen-report <旧报告>` 续跑；必须是相同题目与原件摘要，只复用完成的直接阅读答案，不重新捕获当前工作区。运行结束会释放数据库，备份需在此之前显式保留，重放完成再释放，完整方法见随包[开发指引](../skills/omem-cli/references/development.md#同模型阅读对照)。

源码环境可运行同模型阅读对照，安装版没有这个命令。先准备 osdk、锁定依赖、已登录的 ACP Agent，以及 `.repo-review/runtime/data` 仓库验收库；实际模型和思考强度取自 `config/review-code-model.json`。在不进入捕获范围的 `.repo-review/runtime/questions.json` 保存 `[{"id":"case-id","question":"实际问题"}]`，再运行：

```bash
osdk run assistant:reading-compare --questions .repo-review/runtime/questions.json --output .repo-review/runtime/reading-compare/new-run --budget 600
```

任务只更新验收库的独立副本，固定当前仓库原件与相对路径；直接阅读组用原生文件工具，自主工具组额外提供原文检索和代码导航，复核组继续检查同一份自主工具草稿。每组总预算包含准备时间，复核与返修共享原草稿剩余预算；这只是实验条件，不改变助手默认超时。输出目录必须为空或不存在，失败保留记录，不重试格式错误冒充成功。`report.json` 保存答案、实际模型、耗时和引用定位检查，工具调用另存记录；结束释放数据库副本。题目和评分标准不得进入原件，不根据这批问题调权重。定位检查不判断事实正确，需要逐项对照原件评阅答案；这个对照也不包含生产助手的事项写入和个人记忆流程。

开发工具仍由 osdk 统一管理，用户安装包只需要 Node。正式发布前：

```bash
osdk deps --frozen
osdk run check
osdk run package
osdk run package:verify
```

package 输出到 Git 忽略的 `.release/`，先构建再打包；package:verify 在临时目录用 npm 正式安装依赖、运行包内 omem，检查帮助、初始化、服务、导入、搜索及技能资源。测试包不能借用源码 node_modules。加 `osdk run package:verify --agent` 会进一步调用已登录的 Traex/Sol 验证安装版问答，实际消耗模型调用。

核对 `.release/manifest.json` 中的包清单和 README 后，拥有 npm 包发布权限的账号执行 `npm publish .release/omem-0.1.0.tgz --access public`。发布是公开不可随意回收的版本操作，仓库任务不会自动发布。`omem` 名称当前查询未发现已发布版本，不等于已获得发布权限。

同一次知识整理的调查、写作、返修与独立复核共用固定资料底本，各模型会话使用独立只读副本。重叠的相同构建请求可以共用一次构建，按材料、文章、可见范围及 SQLite 状态代次区分；每个请求取得自己的克隆，全部请求取得副本后释放构建底本，不缓存已结束任务的快照。材料换版阻止旧结果发布，重启从当前获准材料重建并重新复核。底本在独立线程用固定 SQLite 读事务构建，同一进程最多一项重建以限制内存；排队异步等待，原文分批异步导出，独立克隆和模型启动不等待无关准备。总等待、底本排队、构建和克隆分别记录，线程隔离不代表总生成耗时已下降。流程结束释放临时底本，个人库保留。

局部范围复核会预载相关固定原文，只导出涉及的材料和引用文章，工具限定为读取与提交；不搜索整库或重复全文试读。发现事实错误或范围外的决定性前提时，撤销局部资格，回到正常返修与全文复核。它继承宿主保留的全文检查，不能当作重新全文验收；模型补查耗时仍需实测。

原件小改后的文章维护可保留已经通过的正文。新发表成果保存小型语法及引用上下文指纹；来源身份一致，代码语法和完整引用上下文均未变且可唯一定位时，宿主提出明确绑定到新版本的新稿，新独立会话核查受影响论断和前提。旧稿的引用仍固定到旧版本，不恢复已移除原件。缺指纹、改动实现、改变读者目标或无法确认背景时，按正常调查和全文返修继续；旧正文仍可作为维护草稿。这个分支没有新增命令或开关，普通整理保留旧文，删除替换请求无法恢复旧文。


源码开发可运行 osdk run benchmark:cosqa，先确认所选 relevance-zh / relevance-zh-v2 资源已按本节准备；运行不下载模型。任务会下载并核对固定版本的公开 CosQA 数据，在隔离临时库使用完整语料，默认按 query ID 的 SHA256 顺序跳过前 50 题、登记接下来的 50 题，再比较词法与所选重排器。--offset / --count 调整登记集合，--budget-ms 设置暖机后单题预算，默认 0 完成所有评分窗口；--budgets-ms 6000,0 在同一预热模型和同一问题上交替比较六秒与无时限。取消仍有效，正在执行的本地推理批次须先返回。--models 指定已安装模型。--register-only 只核对数据和登记，不推理；仅在单个正数预算下可用 --baseline 指定 Git 提交，只回放该版本的返回与宿主排序，其余召回和推理模块共用当前实现，不能称为完整旧程序。输出目录是位置参数，已有结果需 --reset 才覆盖；登记题集变化应换目录。报告分开记录召回、成功评分输入、模型内排名和宿主最终排名，结束释放临时库。这里是检索文档标注评测，不生成答案，也不代表完整公开榜单；npm 安装目录不提供此源码任务。
