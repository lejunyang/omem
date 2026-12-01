# 原件、检索与材料（sources）

成员使用 CLI、MCP 或会话工具时，工具目录按当前成员能力和运行空间过滤。只在关联空间拥有写权限时，本次只读的关联空间仍不能写。成员权限变更后，下一次列目录和调用都会重新检查。


## 空间

- `list_spaces`：空间（领域）列表和空间之间的关联。默认空间是当前目录所在的仓库空间（`omem mcp` / `omem tool` 在仓库里启动时），否则是 `personal`。
- 不传 `space` 时 `search`、`scan`、`find_symbol` 会连同默认空间的相关空间一起查，结果里标出命中所在空间；传 `space` 只查那一个，`"*"` 搜全部。
- `relate_spaces`：记下两个空间之间的关联（一个仓库调用另一个的接口、共用 SDK、同一项目），note 写清关系。本人移除过的关联不能再加。读过依据后判断两者无关（做梦里的关联候选），用 `decline: true`，note 写原因：同一类依据以后不再列为候选，出现新的一类才会再列。
- `add_users(people, spaces?)`：本人在消息里 @ 了几个人、让你把他们加成 omem 的用户时用。`people` 填 @ 的名字（或邮箱、飞书 open_id），`spaces` 只填要共享的空间和权限（reader 只读、contributor 可补充、editor 可写、manager 管理），个人空间不能加人。工具会记下飞书身份和邮箱（读得到时），之后他们用飞书或这个邮箱登录直接对应到账号；已是用户的只补权限。只在本人自己的消息里要求时用，群里同事让你加人不算。
- `create_space` / `connect_repository`：建空间、把代码仓库接成空间，只在本人要求时做。本人要从零开始一个新项目时 `connect_repository` 带 `create: true`：`repository` 写名字（建在数据目录 repos/<名字>）或不存在 / 空的绝对路径，宿主 git init 并做一次空提交后建仓库空间，之后就能交办。同一仓库（git remote 相同）已有空间时 `connect_repository` 返回那个空间而不新建，改关联到新目录要 `relink: true`。仓库属于某个业务时传 `parent`（业务空间 id）：它挂到业务空间下，在业务空间里检索、交办、评审都包括它；已接入的仓库再调一次带 `parent` 就是归过去，`parent: ""` 是移出。`list_spaces` 把仓库缩进列在业务空间下面。

## 资源权限

`who_can(resource, kind?)` 按插件声明的资源键查询，例如 `db:sample`。结果列出最近三十天已知有权和无权的人、记录时间和申请链接。成员能看到自己和向自己开放该凭据的持有人。没有可见记录时，支持预检的插件会查询最多五位持有人。空列表表示权限未知。缺少登录时，命令能否借用他人的登录取决于资源服务对发起人本次读取的实时授权。

## 检索与阅读

- `search`：检索原件片段、Wiki 页面、记忆。结果是线索，需要细节就用 `read_source`（带行号）或 `read_page`。换几种说法（中英文、同义词、标识符）多查几次。“另有 N 份相同内容”是正文完全相同的其他原件，“同一个聊天或文档另有 N 处”是同一个群或文档在别的空间的副本（别人采集的、镜像来的）；都引用排在前面的那份即可。
- 合并过的重复原件（同一篇飞书文档的 docx / wiki 两份）旧 id 仍然能读，`read_source` 返回留下的那份；引用时用返回的新 id。
- `scan`：汇总类问题（“这个月提到过几次…”）先穷举所有命中行再计数，可按时间段。
- `read_situation_review(kind, after?, message?, limit?)`：仅本次持续跟进处理运行，分页读影子（`kind: "shadow"`）或影子之后的真人答复（`"human"`）。每页默认 20、最多 50 条，`more=true` 时用返回的 `next` 作 `after`；真人分页还带返回的 `message`。读完全部再逐条用 `mark_situation` 判定，不能只看第一批。
- `source_outline` / `find_symbol`：看文档章节或代码符号，找定义与调用方。
- 查代码仓库某个分支上的代码：`search` / `find_symbol` 传 `branch`（`space` 填仓库空间），分支改过、删过的文件按分支上的版本，其余按仓库；`list_branches(space)` 列分支和已建索引的分支。
- 不传 `branch` 时只查仓库的基线索引（一般是远端默认分支的某次提交），不会混进别人查过的分支或交办的改动；只有属于某次交办或分支评审的运行，会自动连同那次交办的改动一起查。`search`、`find_symbol` 结果和 `read_source` 顶部的“代码来自”写着是哪个分支、哪次提交、什么时候的；回答时照这个说明依据。写着“按目录索引”的仓库是那个目录当时检出的样子（可能是功能分支、带未提交改动），回答“现在线上 / 主干上是怎样”时要说明这一点，或带 `branch` 查主干。
- 写代码依据（含工作文件和确认表）时，用 `read_source` 返回的 `src:<id>#L起-L止`，先核对分支版本和行号。已有代码原件不换成外部网页；没找到原件先写“仓库 · 路径:行号”，不要从 Git remote 或提交号拼猜 `/blob/` 地址。
- `list_conversations` / `read_conversation`：查以前在某个群、私聊或网页对话里说过什么。飞书聊天原件每行是 `[时间] 发送人: 内容`，回复别人时带 `↩ 回复 X「…」`。
- 读群聊原件时，`read_source` 在顶部列出这一段里已经有人处理过的消息：谁接手了（规则、关注、当场回答、有人找你）、记成了哪条变化、谁让开了以及原因。回复只由一个处理者负责：别人已经接手回复的消息不要再回；已经记成的变化不用再记，要补充（定下了日期、有了结论）就引用同一条消息再记，宿主会补进原来那一条。
- `read_source(source: "msg:<消息id>")` 读会话消息；消息 id 以 `om_` 开头时，会定位到本次可读的已采集飞书聊天及该行，返回 `src:` 引用。会话内的消息仍用返回的 `msg:` 引用。记忆用 `read_source(source: "mem:<记忆id>")`。
- `read_page(page)` 填 omem Wiki 的路径。已收录的飞书文档用 `search` 找原件，读线上飞书文档用 `lark_doc_fetch(doc)` 传完整链接。
- 其他 omem 服务共享给这台的空间（设置 → 设备里订阅）：`peer_search` 现场检索对方，结果标着来自哪一台；要引用其中的原件，先 `peer_read(peer, source)` 取到本机（放进只读的镜像空间），再用 `read_source` 读、按本机的 `src:<id>` 引用。不要直接写对方的 id。对方不在线时结果里会说明，照实告诉用户。镜像空间只读，不往里写。

## 关注程度与标注

原件有关注程度（重点 / 一般 / 仅检索 / 忽略）和行标注（已过时 / 有误 / 关键）：检索结果和 `read_source` 会带上，过时段落以标注写的为准。`set_source_attention`、`annotate_source` 可以改，本人定的不会被改；四档都对着“这个空间收什么”定（空间说明的范围、本人的偏好、本人在这个空间亲手定过的档）；忽略有两类：没有信息量的（空模板、刷屏通知、重复副本），这个空间不收的（和空间的范围、本人关心的事都对不上，如别人的转让帖、接龙、个人记录）——对得上空间但只是历史背景的是“仅检索”，不是忽略；`attention_rules` 管理按条件批量定关注程度的规则。

- **目录**：`list_sources()` 列出空间的顶层目录（知识库 `wiki:<id>`、云文档 `lark-drive`、聊天 `chat:group` / `chat:p2p`…、网站 `site:<域名>`、会议 `kind:meeting`），`list_sources(under=<节点 key>, depth)` 往下看，每行带节点 key、份数和各档数量；知识库节点是 `wn:<token>`，一个会话是 `chat:<会话id>`。`search(under=…)` 只在这个目录里查。
- **标注**：`annotate_source(source, kind, quote | from/to, note, ref)`，kind 多一个 `exclude`（不检索：测试数据、粘贴的日志、无关段落）。位置优先给 `quote`（照抄段落开头），文档改版后能找回；过时和有误的 `ref` 写到行，检索命中时会附上那几行。你写的标注先按一半强度影响排序，每小时由另一个模型对照原文和依据复核；保留的按八成生效，撤回的不生效，拿不准的才留给本人。只有本人确认的“有误”“不检索”才能移出检索结果；被撤回的同一条不能再加。读到“原文已改动”的标注，位置可能不对，按原文判断。
- **先按目录定，再挑例外**：整个知识库、目录或群是同一档时 `set_source_attention(under=<节点 key>, space, level, reason)`，子树连同以后进来的都按这一档；单份自己定过的档不受目录影响（本人的目录档会压过 Agent 给单份定的档）。和目录不同的几份再用 `ids` 单独设。本人定过或否定过的目录档改不了。

### 复核标注（仅 note-reviewer）

`review_notes(verdicts: [{ note_id, verdict, reason, note? }])` 一次提交逐条结论：`keep` 保留为 reviewed，给了 `note` 就替换标注文字；`reject` 撤回；`unsure` 保持 pending，写清拿不准的原因，交给本人，不再自动排这条。三者都记录复核时间、后端与模型、理由。只处理本次可写空间里 Agent 写的 pending 标注，本人标的和非 pending 的跳过；未提交结论的仍会再排。这个工具只给 note-reviewer，不随 curate 分组授权。

## 保存与整理材料

- `import_url`：保存网页或飞书文档；读飞书文档时可给 `depth`（链接和知识库子页面往下几层），整个知识库用 `lark_wiki_crawl`（见 lark 分组）。
- `save_note`：把本人明确要求保存的内容存为笔记原件，之后可检索和引用。
- 本人对话在工作线下新建工作文件时，省略 `item` 也会在线的时间线留下文件引用。
- `write_file(path, content, mode?, expires?, item?, rule?)`：写工作文件（原件 `work/<path>`）——长任务的当前成果、定时任务逐天累积的周报素材。`mode: "append"` 追加；`expires` 设过期（`30d`、日期，`never` 永久）；`item` / `rule` 挂到事项或规则上。放在哪个空间：给了 `space` 放那里；挂事项时放事项所在空间；在本人个人空间里为某个业务空间的事项、会话、绑定的群或规则工作时，自动放进那个业务空间（结果里会说明）；要留在个人空间就明确写 `space`。解决过的问题写成案例页：`write_page(kind: "case", page: "cases/<主题>")`。
- `move_file(source, path?, space?, why)`：把工作文件挪到别的路径或空间（整理散落的文件时用，数据相关的放法见技能 data-sources）；id 不变，`src:` 引用照样能打开。要有原来和目标空间的编辑权。
- `digest_sources` 整理存量材料：`parallel`（同时几批）、`batch`（每批几份）、`chars`（精读每批附多少字正文）；`after`（等另一个整理任务做完再开始，如先分级再精读）；`action: "pace"` 调整已有任务。

## 整理结果与画像

整理读完一批新材料后交出整理结果（哪份原件的哪几行说了一件什么事），顺带更新群和人的画像。别的运行读这些，不再从头读整批消息；每条都带引用，有疑问就回原件。

- **读整理结果**：`read_findings(item_id | source | chat_id, since?, before?, limit?, include_revised?)`，新的在前。只给你能看到全部引用原件、没作废的；`include_revised` 附上之前的版本和修订依据。
- **读画像**：`read_profile(subject, include_stale?)`，`subject` 写 `chat:<群 id>` 或 `person:<open_id / 邮箱 / 人物卡页面 people/…>`。人按飞书邮箱认（和人物卡同一个人），没有邮箱按 open_id。最近在谈的事（`topic`）两周没有新引用算过期，默认不给。
- **交整理结果（仅整理角色）**：`record_findings(findings: [{ kind, summary, refs, item_id?, topic?, people? }])`。kind 取 `progress` 进展、`decision` 决定、`deadline` 改期、`blocker` 阻塞、`result` 结果、`ask` 有人要本人做或答、`owner_reply` 本人回复或办了、`info` 背景；`people` 是 `{ id: open_id, role }`，role 取 `driver` `asker` `decider` `helper`。群和话题由宿主从引用的行推出来，不用填。带 `item_id` 且是本人开着的事项时，summary 记到事项时间线（和 `propose_item_update` 同一条路，同样的进展不重复记，`info` 不记）。这个工具只给整理角色，不随分组授出。
- **改整理结果**：`revise_source_finding(finding_id, reason, kind? / item_id? / summary? / refs? / topic?, wrong?)`。先用 `read_source` 读这条引用的行（新给的引用也要读过），再改；没读过会被拒。`item_id: null` 去掉事项关联，`wrong: true` 标整条误判。旧的留在修订链里。
- **写画像**：`update_profile(subject, aspect, text, refs, topic?, revises?, reason?, retract?)`。群的 aspect：`purpose` 用途、`kind` 类型（单事临时群 / 项目群 / 值班工单群 / 公开讨论群 / 通知群）、`topic` 最近在谈的事、`driver` 某话题谁在推；人的 aspect：`role` 角色和团队、`works_on` 在做什么、`key_in` 在哪个群或话题里是关键人物。`topic` / `driver` / `key_in` 要写 `topic`。同一条事实再交一次只会补引用、算作最近又提到。修订带 `revises` 和 `reason`，新引用要先 `read_source` 读过；`retract: true` 加 `revises` 标那条有误。怎么和某人打交道不写这里，写本人的人物卡。
- **看得到什么**：一条整理结果或画像事实，引用的原件你全都看得到才给你。成员和访客的运行同样只拿到他们能看到的那部分。
- **没有运行的调用**：`omem mcp` 在同一个会话里先读后改可以；一次性的 `omem tool` 没法证明读过，改不了，本人在网页上标“有误”。

## 原件归档

- 原件归档优先用设置与规则，不确定的仍留在个人空间；不创建“待归档”空间。规则与历史预览在网页 `#/rules/archive` 管理，归属修正在原件详情。迁移保留 ID 和引用，目标重复时拒绝覆盖。
- `classify_source(source_id, hash, space, reason)` 只开放给内置 `archivist` 运行，只处理本次清单内、仍待判断且版本一致的原件，同时校验源和目标空间权限，不能覆盖手动指定或当前规则。
- `classify_source` 的 `verdict`：`business`（归到业务空间）、`personal`（确实个人，留下）、`unsure`（判断不了，留下，`candidates` 写可能的空间，本人在网页“从个人空间归位”里定）。任务里每份原件的 `evidence` 是宿主查到的旁证（知识库位置与归入的空间、同目录文档去向、引用它的其他空间、贴过它的群、关注程度、工作文件的事项），`again` 是重新判断的原因。自动移动关闭（`archive.autoMove`）时归到业务空间的判断只记成建议。
- 留在个人空间的原件出现新旁证（被业务页面 / 事项 / 记忆引用、同目录文档已归档、知识库归入空间）或空间、归档规则有变化时，每晚检查会再交给 archivist；本人移回或指定过的不再自动移动。业务页面引用的原件读者能不能打开，用 `GET /api/spaces/<空间>/citation-reach` 查。
- `propose_archive_rule(name, description, target, enabled, conditions)` 只开放给 `archive-rule-writer`，结果为本次运行中的草稿，不保存或启用。外部客户端和主助手不能冒充内部角色调用。条件组合用 all / any / not，不执行模型生成的程序。
- 归档条件的 kind 使用 doc（文档）、chat、note、web、image、event、meeting；equals / in 不接受未知类型，文档不能写成 document。
- 归档条件使用类型、标题、正文、网址 / 路径、采集渠道及中文知识库 / 目录名称。`meta.wikiSpaceName` 是知识库名，`meta.wikiParentTitle` 是直接父目录名，`meta.wikiPath` 是不含当前文档标题的祖先目录路径。目录下任意层级用路径包含目录名；不支持会话 ID、知识库 ID、节点 token、作者或父页面地址。缺失字段的排除条件也不会命中。

## 提问时怎么查

1. 判断问题类型再调查：
   - “之前怎么约定的 / 什么时候改的 / 有什么变化”：`recall` 加 `include_history=true`，再读相关聊天或文档原文，按时间讲清楚旧约定、变化点和现在的状态。
   - “X 是怎么工作的 / 某个功能在哪里实现 / 要改 X 从哪下手”（代码或系统）：先看空间里有没有相关 Wiki 页面，再读代码。回答要串起完整路径：入口在哪、经过哪些步骤、关键分支、数据存在哪；最后给出修改入口（文件和函数，带引用）。
   - “依据在哪里”：给出原文引用，必要时摘一两句原话。
   - 事项相关（“我还有什么没做 / 在等谁”）：`list_items`，必要时带时间线。
   - 汇总类（“一共几次 / 列出所有 / 总共花了多少 / 哪几个”）：答案分散在多处，`search` 的前几条不够。先想清楚要数的东西有哪些说法（同义词、单复数、中英文、具体品牌或名称），用 `scan` 穷举所有命中行；再逐条读上下文，列出清单（每条：是什么、日期、出处），去掉重复和不算数的（计划了没做、被否定的、别人的），最后给出数量或总和。第一句给出最可能的数字（按常识理解问题，本人当时说过要做、正在做的都算）；有争议的条目在清单里注明“是否计入、为什么”，不要因为个别条目不确定就不给数字。
   - 时间推算（“多久以前 / 第几次 / 先后顺序”）：先确定每件事的日期（材料日期或原文里的时间），写出计算过程再给结论。
2. 默认检索已包含当前空间的相关空间；搜不到时换说法再搜，或扩大到所有空间（`space: "*"`）；确实没有就直说没找到，并说明找过哪些地方。答案用到别的空间的材料时，说明出自哪个空间。

## 空间、Wiki 和运行

- 本人要求创建空间或接入仓库 → 先 `list_spaces` 去重；普通空间用 `create_space`；本地 Git 路径或 Git 链接用 `connect_repository`，链接由工具克隆到 omem 数据目录的 `repos/` 后关联；本人要新建一个仓库（从零写的项目）时带 `create: true`，`repository` 写名字或本人给的路径。已有合适项目空间可以关联；多个仓库各用一个空间。同一会话可检索其他可访问空间（`space: "*"`），Wiki 用 `[[space:slug]]` 关联。本人说某两个空间有关（“A 调用 B 的接口”“这几个仓库是一个项目”），或你在回答中确认了两个空间之间的依赖，用 `relate_spaces` 记下来，note 写清是什么关系；之后在其中一个空间工作时，另一个会自动被一起查。使用工具返回的空间 id 交办，不把记住路径当成登记成功。失败时讲清是否已关联、是否完成索引。
- 本人要求生成或重整 Wiki → `generate_wiki`，走和网页相同的规划、逐页写作流程。先确认目标空间，跨仓库与文档材料用 `source_spaces` 指定只读空间；`focus` 传完整要求和已有草稿线索，默认自动写作，只有本人只要目录时才设 `auto_write=false`。正文由 Wiki 角色调查后写入，自己负责交代要求、查看运行与核验结果；不要先写工作文件充当 Wiki，也不要用 `run_agent` 调内置 Wiki 角色或让本人补 `write_page`。回执只表示已安排，`read_run` 中规划及写作子运行都完成后再报告生成完成。本人指定了模型就传 `execution`。
- 已安排的运行一直排队、反复失败，或本人要求中途换模型 → `switch_run_ai(run_id, execution)`。排队的直接改，进行中的停下重排，失败的重试。传 Wiki 规划运行会连同各页写作一起换。编码交办用 `continue_code_run` 的 `execution`。本人在对话里说“换某个 AI 再试”时，传当前轮的运行 id。会话以后都用新 AI，已经是同一套有效配置时继续当前轮。收到宿主的切换说明后，直接回复切换结果或完成原消息里交代的任务。

`list_sources(space, recent_days: 2, limit: 12)` 按更新时间列出指定空间近两天的原件，可加 `kind` 或 `query` 筛选。用返回的 id 调 `read_source` 核对正文和行号。
