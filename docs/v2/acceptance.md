# v2 验收清单

## 插件提供的个人模型来源

- 起两名测试成员、个人/团队同名模型及假供应方。来源默认关闭；非管理员的修改被拒；个人目录不读其他成员的模型。会话令牌不能换后端、协议、模型或成员。
- Linux 上用空白进程 HOME 启动两种 ACP，假上游仅接受各自完整模型 ID；每个正常请求只发往预期账户。API key 类型的共享转发令牌不能使用此接口，模型撤销、退出、重新加载插件均不复活旧进程的授权。
- 开启一种运行方式后，「后端」只新增对应的一行。展开后同名模型按方案分开。凭据失效时清掉旧列表并提供账号链接，目录请求失败时可以重试。关闭来源后该行消失。
- 两人各自在同一后端保存默认值，刷新后只看到自己的选择。切换模型清空旧强度，不支持的档位在保存和启动时都被拒绝。只指定后端时沿用已保存的方案和强度，临时指定别的模型不继承旧强度。清除默认值后不能自动改用另一方案。
- 自动验收：`test/kernel/agent/runs/member-model-spend.test.ts`、`test/web/browser/member-source-ui.browser.test.ts`、`test/kernel/http/member-model-isolation.test.ts`、`test/kernel/agent/credentials/member-model-launch.test.ts`。后者的真实 ACP 用例只在无外网的临时环境，设 `OMEM_TEST_MEMBER_ACP=1` 后手动运行，不打真实供应方。

## 运行用量的读取范围

- 用普通成员问自己的用量；授予“查看全员运行统计”再查全员、可读项目和指定角色。收回后，同一个会话的下一次全员查询被拒，个人查询不变。只授“查看团队总用量”时能查全员合计，结果里没有成员名单，按角色筛选被拒。网页和 Agent 走同一统计口径；工具令牌不能当成网页登录。
- 一个项目里设置多日访客、已验证成员的飞书身份、只有姓名的发起人、机器人与被动提醒。公开返回中没有提示词、访客名单、运行 ID 或链接。详见 `test/loops/insights/usage-permissions.test.ts`。

## 回答方式、代码依据和 Wiki 目录提纲（2026-12-23）

回答方式（`test/kernel/agent/answer/`）：

- 同一个飞书话题里产品经理先问、研发接着问：第一轮按“产品运营”写，第二轮按“研发”写；研发再问一句，只写“和上一轮一样”，不重复正文。
- 规则选“报警通报”、它的档案选“调查结论”：按“报警通报”写；这次运行设的唤醒醒来还按“报警通报”。规则不选时按档案的，档案也没选就按“问答”。
- 群里有产品和研发两种人，规则主动发消息：开头和正文按“产品运营”，研发要的另折叠一段。群里没有人认得出就按默认。
- Agent 页改内置的一份，标“改过”，下一次回答用新的；点“恢复默认”回到原文。删掉正在用的模板，规则里写明已经删掉，运行退回档案或默认。
- 问一个要查代码和日志的问题：展开回答下面折叠的那一块，代码位置、查到的记录各有小标题，代码一条一行，几条记录是表格，LogID 不夹在句子里。
- 没有 Agent 管理权限的成员看不到“回答方式”标签，直接请求保存得到 403；账号页“助手怎么回我”照常能选。
- 四份内置消息模板都说明怎么转述接口响应。改模板只影响使用该模板的回复。写代码、写 Wiki 和整理记忆时，通用提示词不带这段用词要求（`test/kernel/agent/context-prompt-equivalence.test.ts`）。

输出检查（`test/kernel/agent/answer/check/`）：

- 模板“没过怎么办”是退回改一次：第一句没写结论的群消息不发出去，Agent 看到是哪几条没做到；改好再发，群里只有一条。退回后没再发的，运行结束前按原来的发出去，运行失败也一样；Agent 选择不说、运行被取消的不发。
- 改后多出原来没有、这次也没查到过的数字或链接：消息和回答用原来的，文档只记下来。两位数的时间和条数不核对。
- 再发时漏写了发到哪里、又只有一条在等：当作改好的那一条，群里不会有两条。
- 一次运行最多退回三次，之后照常写出去并告诉 Agent 哪几条没做到。最后的回答重写最多等 45 秒，到点用原来的。
- 没选模板的后台运行不查；给一条途径指定了模板就查，在途径上关掉就不查。过程记录、紧急通知、影子运行、本人在网页上的操作不查。
- 发给本人的通知按本人那一种“给谁看”查，不按群里的人。
- 要批准的工具先查再问：没过的不出卡片，批准以后不再查。
- 插件工具写了 `writes` 就是一条途径；参数名写错、没有标 `write: true` 时注册就报错（`plugins.test.ts`）。
- 消息里“排查依据”“请求与日志”这类小标题往后不算正文；文档里叫“数据”的一节照样查。单独一行只 @ 了人时，第一句从下一行取。
- 没配决策模型、问的时候出错：照常发出去，运行里写“写法没查成”和原因，不留检查记录；设置页提示没有能用的决策模型。
- 写得长、带了代码名、用了某个词，本身都不算没过，只看模板里的问题判得怎样。
- 问题打开“要对照对方要的”：对方只问“能不能”却写了好几段的判没过，要方案或清单的放过；没有人开口的运行不问这一题。
- 编辑页改一句问法再点“再试一次”：旁边有同一段文字上一次的答案，不留记录。问题只写了一边存不了，写明差哪一处。
- 设置 → 自检与复盘 → 发出前检查：改一种途径，别的途径和“认不出角色时按哪一种”不变；反过来改默认的那一种，途径的设置也还在。
- 运行页：查过的每一处一行，点开看两版对照（窄屏上下）；没查过的运行没有这一块。

`/pair 改稿`（`test/loops/chat/pair/pair-rewrite*.test.ts`）：

- 默认关时不多一次查询和定时器；查过没问题的回答下面什么都不加。
- 没做到：原回答照常发，下面写明哪几条；接着发新版，引用原回答，两个按钮点了能改选。选“原来的更好”以后，下一轮模型看到的历史以原来的为准。
- 改后多出没有来历的数字、和原来几乎一样、到点没写完：不发新版，那一行换成“没改成，用原回答”。
- 只发最终版：先不发，改完只有一条；到点发原来的。
- 和交卷检查一起开：补答只起一次，缺口和写法一起改；这时新出现的数字只记下来。
- `/stop` 或者提问的人接着说话：停下来，不再发新版。成员默认用不了。

文档模板（`test/kernel/agent/answer/`）：

- 规则选了文档模板“周报”：提示词里多一段写文档时的写法，发到群里的消息仍按消息模板。文档模板不能选进消息模板那一格，反过来也一样。

代码依据（`test/context/sources/code-basis.test.ts`）：

- 问主分支上的代码，回答末尾一行“依据：最新代码（日期）”，正文没有分支名和提交号；查的是别的分支，正文说明是哪个分支。
- 远端有新提交、索引落后：排一次同步；同步失败后一小时内再读同一个仓库，不再重复排。

Wiki 导航、引用与导出（`test/context/wiki/pages/`、`test/kernel/peers/entries/addresses.test.ts`）：

- 大库能分别翻到最后一个目录和最后一篇顶层页。按问法查到深层页，换成紧凑列表仍有路径、同名数和过期提示。只读角色能查口径、成果和过程文件。人物、群聊、工作线只从可读空间的有效记录命中，换读者或撤权后旧游标不能用。标题含换行或外部链接时，目录和搜索给同一地址。改名后保留旧入口，换成错误种类或未知后缀时不给记录。
- 合并空间后改名，分别从旧书签、记忆和 `read_page` 读原来一节。能读目标者到新页，撤权后打不开。重用旧空间编号后不跳新空间。检查有编号列表、行内标签示例、代码块的正文，反向链接只统计实际页链。
- 复盘和评测记录当时的路径，失败的读取不作证据。新分享仍只保留选定内容，内部链接仅保留文字，网页链接可用。已生成的快照和冻结版本保持原样。
- 旧稿用 `omem wiki links project-a` 预检，不写文件和地址。传预检修订应用，保留页头、日期、原件和旧行段的核对状态。改稿、重名或撤权后重试旧预检不得覆盖。不确定的目标保留原样。第二次预检不重复转换。
- 把已引用的原件移到另一团队空间，在两边都放入同名材料。旧路径只在用户和任务都能读两边时打开原件。用 `--moved-only` 只改迁出的材料路径，保留代码示例和过期锚点，撤权后旧预检不能写入。
- 用同目录、父目录、跨空间、中文、空格、括号、小节、材料行号、代码示例和表格中的转义链接验证保存与回读。移动起点或目标后反链正确。已引用的标题被新文件复用时仍指向原件。合并设备时先对应原件和分享条目，再换算聊天行号。
- 助手用 `read_page` 读到的材料和口径引用是 `src:` 编号，照编号用 `read_source` 都打得开，网页和文件里仍是路径，没权限的引用不露编号和名字。照编号或路径写法改一个字存回去，文件只差那一个字。草稿、核对、收起的页、冻结评测和检索摘录里看到的也是编号（`short-ids.test.ts`）。
- 原页引用了本次检索范围以外的一行时，局部修改和重读只显示该行及原入口编号。照编号修改后文件保留原路径。多引一行、换成原件编号、撤销分享或新增无权用户时，交稿和发布都要重新核对（`old-evidence.test.ts`）。
- 桌面和手机在 Wiki 预览中点相对链接，继续从抽屉打开下一页，关闭后草稿还在。复制页链或原文行段后可重开。没有 Wiki 上下文的 `.md` 仍作文件路径。已撤权的原件不在正文、抽屉或反链露出路径。
- `omem wiki export project-a ./handbook --include-space project-b --recipient reader-a --dry-run --json` 不落盘。实际导出换目录后，两个同名页、材料和口径仍按清单打开。目标不可带出时只在预检报告列出源文件位置。

Wiki 目录提纲（`test/context/wiki/outline/`）：

- 没有页面也没有提纲的空间点规划：没有写作运行，只有一份待决定的提议。采纳后每个栏目一页样张，写完收到一个提问；选“照这样继续”才规划其余的页，选“先不写”后每晚的自动补写不动它。
- 提议不采纳：自动规划不再提，人再点规划才重新起草。
- 新建“退款”一栏，写上生效日期字段、进行中的退款事项和口径。目录里点栏目名：左边是页面和各自的生效日期，右边是事项和口径，按日期筛只剩那几页，缺生效日期的标出来，“只看没写好的”能单独列。把筛过的地址发给别人，打开是同样的结果（`values.test.ts`、`contents.test.ts`）。
- 一台家电写一页，“保修到”写成日期字段：能搜到，能按保修日期筛，文件就是 `library/` 下的那些 Markdown。
- 普通知识栏目预览三页，改一项要求再预览。没写、写了几处、读不出来、缺依据分开统计，保存时核对栏目修订，旧页版本不变。专用页不参与（`fields.test.ts`）。
- 换一个没有事项权限的成员打开，事项整类不出现；关掉口径模块再打开，口径不列，也不报错。
- 栏目写了“口径算两份、聊天只看最近 30 天”：带着这一栏搜时口径靠前、旧聊天不出，不带时名次和以前一样；类别写错时存不进去，说清能写什么（`section-search.test.ts`）。
- 群里发 `/section 退款`，开头列的材料先从这一栏里挑，最多占一半；规则和流程指定栏目时一样。看不到的栏目选不了，栏目删掉以后照没指定的来（`section-picked.test.ts`）。
- 三段都不写的栏目，目录、提示词和搜索结果一字不差。旧写法的栏目文件重启后换成新写法，注释和别的项还在。
- 已有页面、没有提纲的空间按现有内容整理一份提纲并采纳后，新页必须归到一个栏目。采纳时不搬旧页。
- 栏目的篇幅上限比全局更严时，超长的稿子按栏目的上限退回；到了栏目的复查周期还没改过也没查过的页进巡检。
- 把一个栏目的目录整个改名（`omem wiki move <空间> rules/ 规则/`）：“目录提纲”里这个栏目的目录变成新名字，之后规划的新页写在新目录。只搬走其中几页、分到几个目录时栏目不变；移动没有成功时页面和栏目都是原样。撤销连续几批移动，先前搬空的目录能放回原页，预建的空目录仍在（`outline/move-folder.test.ts`）。

- 套用一套现成模板后点规划：每个栏目只写一页，写完问一次；选“照这样继续”才写其余的，选“先不写”后每晚的自动补写不动它。
- 新空间有到期的页面提名：不写页，起一次提纲规划，一天最多一次；别的空间照常轮到。提纲被拒绝后，提名照常写成页面。

- Wiki 页的“目录提纲”支持起草、自选模板或手动添加。已有提纲可混选插件和内置栏目，模板停用、修订变化或冲突时整批不写。只读成员不能提交。侧栏未决问题和过期计数在窄屏按整组换行。
- 在 Wiki 直接输入新增、修改和删除要求。核对提议和关闭后仍在 Wiki，采纳前不改文件，采纳后未提及的栏目、页面路径、正文和问法不变。并发修改阻止旧提议，删除最后一栏不启动写作。
- 保存 120 栏，普通阅读只取数量、前六个名字、错误数和进度，打开提纲才取完整写法。手改文件时换成等长的名字，再取概况和详情，都能看到更新。
- 按编号、用途、路径和游标取末栏。整库评测不按栏目总数判错。旧页清单排除个人卡、目录和私密页，旧栏已删除的可以重选。跨类型、旧修订和无权限归栏整批失败。
- 材料共用相同的网址前缀时，规划仍看得到各个可读分支、标题和下钻方法。省略无法读取的父节点名称，不能因为第一组材料太多就看不到其他组。
- 单页写作能查阅别页。用同一次运行新建副页、修订别页、另改问法或关闭别页问题都被拒绝。新增链接指向未发布的页面会退回，交稿后收紧目标页可见范围也不能发布。
- 在 `test/context/wiki/planning/` 核对只规划不写首页和正文，分支进度只记真实读取并按账号与版本区分。原文变更、改目录和撤权后分别重查。业务主文已归下级时，不能用该业务名在上级重复排写。
- 本人重看预览并分次选择页面。伪造路径、改提纲、覆盖旧修订、权限收回和重复提交不产生写作。写回时只能保留本页获准的旧依据，不能越过行段、分享入口或运行范围读取。
- 关闭一个空间的自动补写，页面和案例提名保留并显示原因，未决问题不占其他空间的夜间名额，抽检结果保留。手动点名、其他空间的写作不受影响。
- 共享库默认不加载关联个人空间。计划页能打开可读原文的指定行，撤掉其中一份原件后仍能选其他页。早期按路径识别的案例移入业务子目录后，文件、索引和目录检查都认作案例。
- 两个业务栏目共用写法，字段跟着来源走，现查的内容和查法各写各的。改来源能看到受影响的栏，解除后各自维护。单独选择模板、缺失来源、循环、修订过期和混合增删都要检查。
- 旧写法的栏目里有一栏沿用另一栏的：重启后来源换成新字段，沿用的那份文件仍然只有引用，打开时每页要写明的几项和来源一样（`shared-writing.test.ts`）。
- 按目标 Wiki 逐层核对分支的已引与未引。翻到末批能找到小分支，撤权后不能继续，私密、隐藏和忽略的材料不可见。日常提名里大量案例不挤掉其他栏目的已有知识页。
- 用目录提纲查看错位、未归栏、平铺和同名。筛选再提交，运行仍检查全部共享正文和案例。提纲或预览变化时先刷新。手机和桌面都能看原文、填要求和打开进度。
- 用 `test/context/wiki/organize/flow.test.ts` 核对分批清单、重复或遗漏的编号、已有目标、栏目类型、自动开关、权限和修订。先放正文再整理导读。原路径、旧别名和相对链接可用，未决问题、材料行段、锚点与引用版本不丢。重试不重复已完成批次。
- `test/context/search/vectors-pages.test.ts` 在重算前就能按语义找到移动后的页面。连续换址和回滚不串页。只改目录不重算向量，相对链接变了只重算受影响的段落。
- 用 `test/context/wiki/organize/combined.test.ts` 核对合并前后的正文、证据、未决问题和别名。采纳前原页不动，权限变化后拒绝查看或采纳。撤销能还原两页，已有新编辑时不覆盖。旧地址有冲突时在整理任务里标出，不透出冲突地址。文件头未登记的生效别名也不能通过合并改派。
- `test/context/wiki/organize/merge-paths.test.ts` 覆盖旧的仅归档提议。移动两页、再改名后仍能按原版本采纳，撤销回到整理后的目录。替换、私密、改派和原本失效的提议不能归档其他页，否决后换目录也不重提。
- 目录按提纲名称和顺序显示。只改子栏目名，页面和目录首页的链接不变。没有栏目的子目录可用首页标题命名。父栏目与子栏目共用前缀时归入最具体的目录。规划、写作和发布拒绝新页错栏或类型不符。旧页可在原处订正。
- 个人与团队分别开启口径栏目，均能写入。关闭最后一个收录栏目后，新写入停止，已发布页仍可查。未收录的空间仍可发现口径线索。唯一授权团队原件可以直接派写，私人草稿和对话不能传出。多个候选、副本版本不同、共同用户无权读取时不转写。
- 作者能读而目标团队有人不能读时，关联空间的材料路径和旧编号均不能用作新口径依据。全体可读后可保存。按字段查询限制本轮范围，收回权限或解除关联后相应行不再提供。已存引用用于新字段时也重新检查。
- 一篇文档有原文、内嵌表格和同步块时，只接受能逐行核回同版原件的明确段落。重复句无法定位、整篇、跨段、来源变更或权限收回时，提名和按字段读取均不得沿用该依据。删除原件时清除行号对照。
- 在导语和自定义标题下写入失效依据时提示原文行号。写入后材料变更，报告该行，保留有独立依据的字段。代码、注释、引文和待确认项的子小节不计入有效依据。
- 旧口径接管前后编号、历史和证据行号不变，复跑无变化。预检后文件有改动、目录为软链接、手改稿未同步时拒绝覆盖。数据库外层回滚时文件也恢复。
- 在 Wiki 树查看本空间口径正文、画像事实、活动工作线和时间线。更新原记录后重新打开，关闭模块、撤销材料权限和切换空间都不能沿用旧内容。工作数据按空间提供口径入口。
- 提纲提议去掉一个栏目、改一处字再采纳：写进空间的是改过的那份。改出问题（栏目重复、页面不在目录下）时不采纳，写明哪里不对，原来的内容不变；别人拿着旧版本再点采纳得到冲突提示（`test/kernel/proposals/revise.test.ts`）。
- 样张写完的提问里列出每一页，点开在右侧读，关掉接着选。

一页该不该单独成页（`test/context/wiki/outline/gate.test.ts`）：

- 写作的运行页写明理由、依据的原话、草稿和并进了哪一页；“这次写下”不列没发布的草稿（`test/kernel/runs/run-writes.test.ts`）。
- 初稿被判不单独成页：不核对、不发布，汇报里写明理由；“还是发布”之后走核对并发布，点第二次得到 409。
- 判并进已有页：那一页多一次修改运行，任务里有草稿和理由；来自提名的，由那次修改结算。
- 人点名要写的页、已有的页、目录说明和样张不经过这一步。角色没交结论、出错，或者抄不出依据的原话，照常核对发布。
- “找出不必单独成页的”：一次最多看 60 页，只列清单，页面不变；再点一次接着看剩下的。

拿问题考页面（`test/context/wiki/outline/exam.test.ts`）：

- 新页要答的问题里有一个只读正文找不到答案：不发布，交回写作者补一次；补不出的记成未决问题。
- 已有的页整页答得上、只是开头没答上：只记下来，不多改一轮。拆分页面后，写作者去掉旧问法，内容不会被写回来。
- 没配决策模型：不考，照常核对发布。

场景包（`test/kernel/modules/scenarios/plugin-pack-answers.test.ts`）：

- 勾选改过的消息模板和一个空间的提纲打包，在另一个实例安装：模板进知识库，对方已有同名的保留自己的；提纲只在“从一套模板开始”里多一套。写坏的文件不写入，网页装完列出原因。
- 卸载：没改过的模板拿掉，改过的留下；已经套用到空间的栏目不动。

没有验过：真实模型写出来的回答和提纲，能管 Agent 但不能改设置的账号看“认不出角色时按哪一种”。

## 后台任务留下了什么（2026-12-19）

- 请求 `GET /api/insights?sections=yield`，核对 `sections` 中 `id` 为 `yield` 的 `verdicts7d`。按 `rule`、`watch`、`situation`、`mention` 分别数最近 7 天的处理记录。旧记录和结论留空的记录都计入 `unclassified`。成员只统计自己能看的运行。 开 `single` 后，本人看全部运行，核对 `claims7d` 和 `handoffs7d`。同一条消息两路到达、升级或多次交回，两个数各最多计一次。
- 页面上同一节有“四个入口各出了什么结论”的小表：四行（规则、关注、持续跟进、有人找你）六列，数和 `verdicts7d` 一致；开 `single` 时表下一行写“近 7 天 N 条消息定了由谁答，其中 M 条被放弃后由别的入口接手”。没有 `verdicts7d` 时整块不出。390 宽时表格在自己的框里横向滚动。
- 在数据页“花费”组核对三类后台任务。某类启动 3 次，1 次做完且没有写入或通知，2 次报了分项用量。安静占比应为 33.3%，用量覆盖率为 66.7%。输入只加这两次各自最后报的数。逐类核对七种产出，数量为零的省去。
- 点安静次数或占比，只列安静结束的运行。只写了会话摘要的运行也算有写入。成员只看到自己在可见空间里的运行和材料。筛选后这一节各项都为空时，目录和报告都隐藏这一节。
- 精读和巡检读了同一段聊天，重复读计 1 份，明细列出两类和各自的次数。只有一类任务读过、两段聊天只相邻或两类任务各读一个版本时，重复读都计 0 份。见 `test/loops/insights/insights-yield.test.ts`。

## 本机每天发了多少次模型请求（2026-12-19）

- 假决策服务一次回答两题，`decision` 只加一次。再返回 429、请求超时，各记一次 `refused`、`failed`。排队过期时次数不变。
- 用通用模型分诊一次，再复用同一个后台 Agent 会话跑两轮。`oneoff` 加一次，`agent` 加两次。输入和输出只累加后端报告的 token 数。
- 跨实例时区的午夜发送，查 `GET /api/runs/sends`。默认查含今天的 7 天，最多 90 天。`daily` 按发送日分开，去掉 `held` 后按发送处、任务、通道分别求和，发送次数与 `bySite`、`byTask`、`byLane` 一致。`byLane` 另列拦下次数 `held` 和今天的上限 `perDay`，不限时为 `null`。运行可见范围受限的成员收到四个空数组。
- 从 0288 升到 0289，原行数、发送次数和 token 合计保持不变，原行的 `lane` 为空串。再发一次 `triage` 和一次未登记的任务，通道分别是 P1 和空串。关掉“有人找你”，`byTask` 仍显示“有人找你分诊”和 P1。
- 决策模型都在暂停时，定时巡检遇到普通材料，默认留到补看。把 `ai.decision.tasks["heartbeat:heartbeat"].onNoJudge` 改为 `run`，主助手当次看完。改为 `skip`，当次跳过，下一轮从下一批开始，补看队列保持原样。
- 用假决策模型让预筛出错。关注批次 `watch`、事项跟进 `follow`、会议旁听 `meeting` 默认继续处理。分别把 `ai.decision.tasks[任务名].onNoJudge` 改成 `skip`，当次跳过。事项从下一批接着看，旁听保留这段发言，与下一段一起看。
- 已有一回持续跟进时，让归属判断出错。默认按无关跳过，`ai.decision.tasks.situation.onNoJudge` 设为 `run` 后开新的一回。没配决策模型时并入最近一回。上述四项填 `hold` 都提示该任务没有待判队列，请选 `run` 或 `skip`。
- 默认三处都放行。把 `agents.capacity.lanes.P3.perDay` 设为 3，发满后重启，第 4 次启动 Agent 回到队列，显示“这一档今天的模型请求到上限了，零点后继续”。重试次数不变，实例时区零点后同一条运行继续。P0、P2 和 `embed` 照常发送。
- P2 达到上限后，`decide` 抛出 `DecisionCooling`，恢复时间为下个零点。一次性调用 Agent 后端返回 `null`，一次性 HTTP 调用返回失败。请求桩和后端启动次数保持不变。
- 首次拦下时开一条 `send-budget` 告警，同日继续拦下或另一个通道到上限时更新同一条。次日各通道首次放行后分别恢复。数据页“按通道”只画实际发送次数，“被上限拦下”为零时隐藏。
- 在数据页“花费”组选三天中的两天。“发了多少次模型请求”的总数、拒绝数、失败数和实报 token 与这两天的记录一致。每天的堆叠柱分三类，任务排行含“其他”最多 20 行，模型排行最多 12 行。空窗口显示“这段时间还没有记录。”，运行可见范围受限的人看不到这一节。见 `test/loops/insights/insights-sends.test.ts`。
- 拉取快照和覆盖本机数据后，发送次数仍是本机原来的数。

## 每次运行记下 token 数（2026-12-16）

- 用 Claude、Codex（ACP）、TraeX 各问一句：运行事件最后一条带 `input` 的 `usage` 有整数 `input`、`output`、`cached`，`turn` 是这一轮的数；`input` 不小于 `cached`，和后端自己显示的这一轮用量对得上（TraeX 的 `inputTokens` 本来就含缓存，Claude、Codex 的要加上缓存读写）。
- 同一会话接着问第二句（对话或复用的后台会话）：第二次运行记下同一个会话 ID，只算第二轮。恢复会话后让假后端回报整个会话的累计，核对只计本轮。再模拟漏报和失败，只有时间与会话都对得上的本轮分项能补。Claude 同一请求的分段记录只算一次，同一请求出现不同用量时跳过。
- 用后端目录里没写 `promptUsage` 的 ACP 后端（如 Qwen、OpenCode）问一句：回应带 `usage` 也不写带 `input` 的 `usage`，数据页算“没报”。核实了某家是每轮还是累计后，在 `src/kernel/agent/backends/catalog.ts` 给它写上，再问两句看第二句只算自己那轮。
- 一次编码交办里编码和几项评审检查都跑完：交办运行的最后一条累计等于各轮 `turn` 之和；评审检查并排跑时一轮也不少算。
- `codex exec`、`claude -p` 命令行后端各跑一次：同样有累计的那条；豆包没有返回输入和输出时仍算“没报”。用假客户端让豆包在流和轮询都返回分项，只记一次，优先用整轮分项。
- 用 API key 中转连续发两个请求，再让后端漏报这一轮。核对两个响应的输入、输出和缓存读之和。后端也报了这一轮时只算后端的数。上轮迟到的响应不算到下一轮。
- 用虚构归档跑 `scripts/backfill-run-tokens.ts`。默认只核对，加 `--apply` 后只补时间和会话都能对上的缺报运行。已有用量不变。另加 `--repair`，核对原回执与会话累计吻合才更正，保留原数，重算后续累计，补齐缺轮并还原回填时间。重复执行没有新增，当日快照与运行合计一致。
- 运行页的上下文占用条、任务板“上下文 ××k”、对端派单状态的 `used` 照旧有数（取最后一条带 `used` 的，不被后面的 token 累计盖掉）。

## TraeX 模型临时受限时换模型（2026-12-17）

- 用假 ACP 在后台角色运行和对话中返回模型受限 983，确认这次按设置换模型，之后跳过受限账号的这个模型，同账号其他模型不受影响。
- 如果已经调用工具或明确不允许换模型，就不重放。核对私下通知里的恢复时间和结果，重复报错不重复提醒；普通内容拒绝和额度不足不走此分支。

## 成员空间里的后台任务先用成员的额度；豆包接回不再干等；模型显示名字（2026-12-09）

- 小王登录了自己的 AI。给精读角色指定共享后端 `reader-a` 和模型 `small-a`，小王名下的精读用它们，付费人记实例主人。停用后端后，下一次改用小王的登录，事件写明原因。关掉 `agents.members.backgroundShared` 后再启用后端，仍先用小王的登录。数据页按任务分别核对共享后端、成员自己的账号和本人的账号次数。
- 给精读角色的共享后端定思考强度 medium，模型只有 none / low / high / max：小王名下的精读照常跑，运行里写“没有思考强度 medium，改用 high”。小王自己点名 medium 时报错，并列出能选的几档。
- 小王登录了自己的 TraeX。本人的沉淀在小王的个人空间写一页（读的只有他的空间）：运行记录里写着“在 小王 的空间，用他自己的 TraeX”，账号一栏是“借用小王的账号”。本人的 Claude 7 天窗口用到 95% 时它不在候选里，运行事件写“不用本人的：Claude（本人额度不够充足）”。
- 小王什么都没登录：同一类任务用本人额度低于 70% 的后端、API key 后端或本人的豆包 OpenAPI；把 设置 → 成员 → 成员空间里的后台任务 的比例改成 0 后，只剩不按人算额度的后端。给 wiki-writer 配了 AI 组时，组里本人的后端照常可用。
- 小王授权了豆包云端 AI：这类任务跑在豆包 OpenAPI 上时用他的令牌（运行事件“在 小王 的空间，用他自己的豆包授权”，会话清理记在他名下）。
- 读的空间里有小王看不到的（本人的个人空间），或任务是对话、“有人找你”这类有人等的：照旧全用本人的。关掉开关后全部照旧。
- 模拟豆包 OpenAPI 先发一条完成的进度消息，原问题仍在执行。核对运行继续等待，重启接回也不重复发问。完成后只取同一问题的最终答复，保留之前的产物。整轮失败时不交付进度。缺读取消息权限时，新会话和续聊都提示不要启动子 Agent（`test/adapters/backends/doubao/doubao-turn.test.ts`）。
- 豆包 OpenAPI 旧接口只提供单条回复状态。重启后按回复 ID 接回，回复一直不结束时，10 分钟没变化时查会话状态；会话已停就按已有内容结束，没有内容时报“豆包回复一直没有完成，也没有写出内容”；会话还在跑、20 分钟没变化就打断它并按已有内容结束（运行事件写明）。读取失败时事件里带原因。
- 豆包的模型 ID（如 9249040386）在运行页、状态行“使用 AI：”“已连接 豆包 · …”里显示成名字（GPT 6.2 Sol）；之前的运行记录在服务启动一分钟后补上 `ai.modelName`，时间字段不变，配对设备的备份不会因此重拉。豆包档案没指定模型时显示“默认模型”（omem 不知道豆包实际用了哪个）。

## 团队协作第 2 期：成员的观察，同一个群只分诊一次（2026-12-07）

| 验收项 | 步骤 | 预期 |
| --- | --- | --- |
| listen-own-cap | 本人在 设置 → 成员 → 成员的助手（或能力表的“观察自己的群”）给小安打开；再关掉 | 两处是同一项（`members.assist` 的 `listen`）；没打开时小安调 `GET /api/listen` 403 并写明请本人在 设置 → 成员 里打开；关掉后他的页面和接口立刻回到 403，已建的关注不再排运行 |
| listen-own-chats | 小安打开自己的关注页，`GET /api/listen/chats` | 只列出他自己采集的群，加机器人也在、他也在的群（各标出是哪一种）；私聊和他不在的群不在列表里，硬塞进去分别报“只能关注群”“你不在这个群里” |
| listen-own-crud | 小安建一个关注（选两个群、写目的和说明）、改群、暂停、删除；再试回复方式“直接回”、进会、选 Agent 档案、持续跟进、选他读不到的空间 | 建改停删都成功且归他名下；后面几种分别被拒并说清原因（回复先成草稿、不进会、档案是本人的、持续跟进只有本人能建、读不了那个空间） |
| listen-own-run | 他关注的群里来一批消息 | 在他的会话里排一轮，运行归他（他的个人空间、带 `routine` 和 `accountUses`），算进他每天的上限；到了上限或没有能用的账号时不排，原因写在他的关注页和 设置 → 成员 的详情里；已经排着的一批再来消息不另算一次 |
| listen-own-reply | 他的关注要回群里 | `lark_send` 只出私聊给他的草稿卡（只有他能点发送），他点发送后由机器人发出；指定别的群、`lark_card` 等工具都不可用；提示词里“本人”换成他的名字，节奏那条写明由他在页面上改 |
| listen-triage-joint | 本人和小安各有一个关注都盯同一个群，群里来 4 条消息 | 两边会话里都存下这批消息，但只排一轮 `listen-triage`（通道 `listen-triage:<群>`，跑的人按团队空间 > 本人 > 成员）；分诊只看到两个关注的目的、说明和这批消息；它说该接的那几个关注才开一轮，没接的在自己的会话里留一条“分诊跳过”和理由；下一批里有人 @ 小安时，那条消息直接算他的，不等分诊 |
| listen-triage-fallback | 让分诊失败、不交结果；另测某个关注到了每天批次上限、成员现在不能跑 | 失败或没交结果时每个关注都照常处理；到上限或不能跑的不处理并写明原因；分诊选上的消息打 `triaged`，处理那一轮不再预筛一遍 |
| listen-triage-single | 一个人在同一个群上建两个关注 | 不走分诊，两个关注各自照原来的攒批处理 |
| listen-member-capture | 小安自己的采集读到这个群的新消息 | 消息进他的关注并排一轮；同一条消息再走一次路由不重复处理（`handled_messages`） |
| listen-owner-read | 本人在 设置 → 成员 点开小安那一行；再点进他的某个关注 | 列出他的关注、状态、群和最近一次没跑的原因；详情整页只读（没有设置、改名、删除、整理经验、标案例），记忆只取他自己的和他读得到空间里的共享记忆；`PUT /api/listen/:id`、`/coach`、`/learn`、`PUT /api/cases/:id` 对本人改成员的关注一律拒绝 |
| listen-own-web | 用演示数据（`node scripts/doc-screens.ts --serve`）以成员令牌打开 `/listen` 和他的某个关注，再以本人打开 设置 → 成员 的详情 | 成员侧边栏有“关注”，新建对话框里只有可观察的群、回复方式没有“直接回”，页面不出现本人专用的入口；1440 / 390 两种宽度没有横向溢出 |

自动用例：`test/loops/intake/listen-member.test.ts`（接口与权限、以他身份排的运行、草稿回复、联合分诊、一个人两个关注不分诊、成员采集进来的消息）；原有 `test/loops/intake/listen*.test.ts`、`test/loops/intake/watch*.test.ts`、`test/loops/rules/first-look*.test.ts` 照旧通过。没做：“有人找你”对成员（@ 他的消息按“@了他”对待，但不生成那条流程）、成员的关注由 `listen-coach` 整理经验；分诊和成员的关注都没用真实模型跑过，真实飞书上没试过。

## 团队协作第 4 期：流程阶段指定人（2026-12-06）

| 验收项 | 步骤 | 预期 |
| --- | --- | --- |
| person-save | 在流程定义页写 `by: { person: 小王 }`、`gate: { person: 小林 }`、`item-owner`；再分别写不存在的人、停用的人、观察者、两个人同名 | 前三种能保存，说明写“小王来做”“开始前先问小林”；后几种在保存时报出是哪一段、哪个人 |
| person-start | 在小王读不到的空间里的事项上开始这份流程；再在他读得到的事项上开始 | 第一次整份开始不了，报出阶段和人；第二次开始，`item-owner` 落到事项主人自己（算本人阶段） |
| person-do | 流程走到 `by: { person: 小王 }` | 阶段条写“等 小王”；小王的“等我的”和飞书私聊（绑了的话）各有一张卡；本人收到一条不急的通知；小王点“做完了”后往下走，日志写“小王做完了” |
| person-proxy | 本人在流程页点“替小王点做完了”；另一次由事项主人（成员）替他点 | 都往下走，日志分别写“本人代小王做完了”“小林代小王：……” |
| person-refuse | 小王在卡片上点“做不了” | 阶段卡住、交回事项主人；事项主人写一句话处理后，阶段再交给小王 |
| person-gate | 走到 `gate: { person: 小林 }` 的一段；小周（不是主人、不是本人）试着点开始 | 小周被拒；小林点“开始”才开始，日志写“小林同意开始”；本人也能替他点 |
| person-limits | 小王用自己的令牌对这件事项调跳过、重开、改事项、停流程、操作别的阶段 | 都返回 403；只有自己这一段的做完 / 确认 / 先别做 / 补录能用；把他移出空间后这一段也不再算他的 |
| person-report | 小王自己的运行对这一段调 `stage_report`：先不带依据报 done，再带依据；再试 `skip` | 不带依据被拒，带依据后算他说的（日志 actor 是 person）；skip 被拒 |
| person-ask | 本人让助手“问问做这段的人进度”，`ask_member_progress` 不写 member | 问的是当前承担人；没有交给别人的阶段或同时等几个人时报错要写清问谁 |
| person-web | 用演示数据（`node scripts/doc-screens.ts --serve` 打出的“交给小林的阶段”两个地址）分别以本人和小林打开流程页，看工作页的阶段小条和“按阶段”看板 | 本人看到“等 小林”和“替小林点做完了”；小林看到“交给你”和自己的按钮，没有事项的其他按钮；看板上小林的“等我的”有这件 |

自动用例：`test/loops/flows/flow-person.test.ts`（定义、推进、代点、关卡、权限、到人、问进展）、`test/loops/flows/flow-web.test.ts`（网页说法和按钮）；原有 `test/loops/flows/flow*.test.ts` 照旧通过。每日事项卡（`today.ts`）从 `personStagesFor` 取交给该成员的阶段，点链接直达那一段。

## 异步深度调研第 2 期（2026-12-05）

| 验收项 | 步骤 | 预期 |
| --- | --- | --- |
| web-p2-adapter | 用假 fetch 发起 Parallel / Tavily / Exa / Gemini，返回 pending、completed、failed、401、429 | 请求路径、密钥头、深度映射和来源解析正确；不启动真实 Agent |
| web-p2-life | 发起后分次轮询，完成时用桩接唤醒；重复轮询 | 工作材料路径固定且含来源，完成与交回各登记一次 |
| web-p2-restart | 发起后重开数据库；另测发起尚无外部编号、报告交回失败 | 已知编号继续 GET，不重发 POST；未知编号标失败；交回失败可重试 |
| web-p2-timeout | 令任务超过等待时限；令提供方失败 | 状态为 timeout/failed，发起会话收到说明 |
| web-p2-budget | 单次超过上限、并发发起使月预算超上限 | 请求前事务拦截；返回 ask_user 提示 |
| web-p2-scope | 拦词、成员 off/search/all、访客、跨用户与跨空间查状态 | 拦词不外发；只有 all 档成员可发起；任务与报告范围不扩大 |
| web-p2-cross-space | 在个人会话用 run_agent 将 researcher 交到项目空间，再通过 web_research 发起；另测跨用户、无权限的原运行、原会话与报告空间 | 报告写入项目空间，续回 researcher 后交回个人会话；无权请求在外发前拒绝 |
| web-p2-role | 加载 researcher；通过 run_agent 派给它；尝试派宿主专用角色 | research 技能与 web/read 工具齐全；按调用者工具、空间和成员权限裁剪；专用角色不独立交办 |
| web-p2-command | /调研 问题；执行工作轮并完成跟进报告；重复提交报告 | 创建 active 长任务与 researcher 工作轮，进度链接有效；最终报告只交回发起会话一次 |
| web-p2-resume-role | researcher 调 web_research 后结束；完成轮询；等待期间尝试交完成报告 | 续给 researcher 并继承工具与空间范围；工作板记录续轮与预算；外部任务未交回时长任务不能提前完成 |
| web-p2-result-budget | 最后一个工作轮发起异步调研；另测工作时长耗尽后报告完成 | 报告链接和停止原因持久交给跟进助手，登记 deliveredAt；工作轮与预算不增加，在做项归零，跟进助手可完成任务并交回原会话 |
| web-p2-ended-receiver | 长任务发起异步调研，工作轮结束后通过 PATCH /api/long-tasks/:id 的 end 操作结束；再发起另一件调研，完成两件报告；另测接收者 done | 旧记录持久登记 deliveryCancelledAt 与原因，报告保留、退出待交回与在做项；旧长任务不再唤醒，下一件报告成功交回 |
| web-p2-reused-topic | 通过实际 end 接口结束长任务，在其工作会话继续普通提问，分别直接发起调研和 run_agent researcher 后发起调研；另测旧任务 done | 新问答交回当前会话，新交办续回 researcher；两者均登记 deliveredAt，不被旧长任务作废，不唤醒旧长任务，重复轮询不重复交回 |
| web-p2-round-limit | 将工作轮数预算设为 40，实际排满 30 轮，最后一轮发起调研；同批完成另一件报告；另用桩模拟续轮创建记录后抛普通错误，并测没有跟进长任务的工作 | 本次失败续轮回滚，报告链接与停止原因交给跟进助手或工作发起会话；两件报告登记 deliveredAt，不增加工作轮、不留半条续轮、不再空重试；跟进助手能将结论交回原会话 |
| web-p2-delivery-retry | 四条报告交回各自抛错，其中先创建唤醒再抛错；重开数据库，完成下一件报告；将重试时间推进到期再轮询 | 每条唤醒事务回滚，错误和 60 秒后的 nextDeliveryAt 保留；旧记录等待期间下一件成功交回；到期逐条重试成功并清除错误 |
| web-p2-command-fail | 缺问题、替别人说话、只读成员、缺跟进 AI | 返回原因；创建失败不留发起运行、事项或长任务 |
| web-p2-manual | 本人填真实搜索密钥；Gemini 复用 Google AI 密钥；发起一项小调研后重启服务 | 真实报告落工作材料并交回；在提供方控制台对照账单，Gemini 的本机 $5 仅为估算 |

自动用例：`test/adapters/web-search/web-research-providers.test.ts`、`test/adapters/web-search/web-research.test.ts`、`test/loops/supervise/researcher.test.ts`；角色组和指令预算见 `test/kernel/agent/role-groups.test.ts`、`test/kernel/agent/prompt-budget.test.ts`。网页接口与字段见 [接入清单](adapters/web-research.md#网页接入清单)。真实密钥、真实报告质量和实际账单待手动核验。

## 外部搜索与读取第 1 期（2026-12-05）

| 验收项 | 步骤 | 预期 |
| --- | --- | --- |
| web-p1-provider | 假 fetch 分别检查 AnySearch、Exa、Tavily、Brave、Serper 搜索及 Exa、Tavily、Jina 读取 | URL、密钥头、参数映射和结果解析正确；401 报错，402/429/5xx 可切换 |
| web-p1-select | 按用途排顺序，令第一个网络失败或达到日/月上限；再明确指定它 | 自动请求下一个且写明换了；明确指定时只报该提供方失败 |
| web-p1-boundary | 大小写不同的拦词、访客、gatekeeper、成员 off/search/all | 拦词请求不外发；访客没有工具；成员档位在工具列表和直接调用一致 |
| web-p1-read | 不配置正文提供方，读取 HTML 和超长页面 | 复用宿主 HTML 转正文、不入库，返回上限和截断提示 |
| web-p1-settings | 本人保存设置和密钥、读用量；成员访问设置写接口 | 密钥只存 secrets，响应只有尾号；用量为 UTC 本机估算；成员 403 |
| web-p1-manual | 本人填真实密钥、启用提供方后逐个执行 `omem web test <提供方>` | 搜索提供方返回一条通用结果，Jina 返回 example.com 正文；记录用量与错误。没有真实密钥时留待手动验 |

自动用例：`test/adapters/web-search/web-providers.test.ts`、`test/adapters/web-search/web-search.test.ts`。真实密钥和真实 Agent 行为检查待手动验。

## 数据库通用化第 0 步：SQL 清点（2026-12-05）

1. 运行 `node scripts/sql-inventory.ts`，核对 `docs/v2/kernel/db/sql-inventory.md` 的总数、目录表、方言表、动态排行、连接位置和迁移 DDL 表。运行 `node scripts/sql-inventory.ts --json <路径>`，逐条 JSON 的 statements 含位置、函数、来源、种类、静态标记、骨架、可见片段和 SQLite 写法；literals 含独立 SQL 字面量的行列、骨架和方言；JSON 不提交。
2. 运行 `node scripts/sql-inventory.ts --check`：与基线相同或减少时退出 0，减少时提示下调；方言按来源字面量计，不按执行点展开结果计；增长时非零退出，说明类别、旧值、新值、新增文件和处理办法。确有必要的增长用 `node scripts/sql-inventory.ts --update-baseline` 更新，并在提交说明写原因。
3. 运行 `npx vitest run test/kernel/db/dialect/sql-inventory.test.ts --maxWorkers=2`：库函数扫描仓库一次，验证基线；样例覆盖入口别名和命名空间、同名函数及正则 exec 排除、动态变量及追加、迁移生成模板、嵌入脚本和原文件行号、来源写法去重、where.push/数组 join/对象字段/前缀转发中新增 json_each 的增长失败与下降提示。清点只读源码，不连接数据库或启动 Agent。入口分类比较 TypeScript 自身的规范化文件名，Windows 上入口别名和命名空间同样应归为 helper，Windows 真机待验。
4. 结构类型句柄的 prepare/exec 首参数接收字符串时应纳入直接调用；类型未知但实参以 SQL 关键字开头时也应纳入。普通数值参数方法和 RegExp.exec（含交叉类型）应排除。第 0 步初始基线中模型探测缓存有两处 prepare；第 1 步后它们经 one/run，db.ts 外仅快照嵌入脚本保留 prepare 10 处。
5. 第 0 步初始清单的估计留作对照：静态 DML 排除 JSON 展开、FTS、触发器、视图、文件管理和 other-sqlite 后为 4,252 条，其中 81 条含 rowid；固定映射候选应再扣除这 81 条，得到 4,171 条（77.4%）。方案把 rowid 单列，注明依赖第 3 步的同名自增列或逐条改写；此估算不使用来源字面量的方言计数；最新实际编译率与分母见第 2 步实测报告。
6. 对照 `pnpm exec vitest list --filesOnly` 和 `pnpm exec vitest list --config vitest.sql-plans.config.ts --filesOnly`。只有后者列出 `test/sql-plans/*.plan.ts`。单独运行 `pnpm run check:sql-plans`，在新建的内存库中编译查询。新增整表或整索引扫描、只按来源遍历附件、计划生成失败时须指出文件和行号。相同语句多一处也要报。按材料标识查附件和只读一行的存在性检查应通过。
7. 按[开发约定](dev-conventions.md)用同一组测试录制两次动态 SQL。两次相同时比较应通过。把按空间查材料改成对标题逐行求值，比较时只报新增扫描。测试夹具自己发的 SQL 不计入，录制结果不能用来更新静态基线。

## 数据库通用化第 2 步第一轮：词法翻译与 PostgreSQL 预编译（2026-12-05）

1. `npx vitest run test/kernel/db/dialect/sql-dialect.test.ts --maxWorkers=2`：每项规则同时断言完整目标 SQL 的记号序列，保留字面量内容、仅忽略排版空白；indexed-by 还断言提示和索引名已消失。字符串、引号标识符和注释保留；参数包含位置、编号位置和三种命名格式，重复槽位映射为同一 PostgreSQL 参数。
2. `translate(sql, "postgres", context)` 返回 SQL、参数映射、规则、语义提醒与结构化拒绝；MySQL 的参数按译文中的出现顺序绑定。整数主键的 rowid 读别名依表元数据改写，普通表的检查结构补同名 identity 列；规则表和报告的说明与实现一致。
3. 翻译层未导入 `db.ts` 执行路径；服务仍按原 SQLite SQL 执行。
4. `npx vitest run test/kernel/db/postgres/sql-pg-check.test.ts --maxWorkers=2`：找到 PostgreSQL 时起独立实例，元数据导出、兼容函数、代表性 PREPARE、分类和普通字段名都通过，包含 unixepoch、date、json_insert、json_object、json_group_object 的通过样例；SQL 含多条语句时逐句 PREPARE，不执行其中 DDL/DML。callback 异常和 SIGTERM 后，原 pid 与目录消失。
5. PATH 无 PostgreSQL 时检查文件跳过并说明原因；脚本用退出码 78 报“没找到 PostgreSQL”。Windows 的 Unix socket 实验跳过，不连其他数据库。
6. `node scripts/sql-pg-check.ts --json <临时输出路径>`：真实全量检查约几十秒完成，生成 `docs/v2/kernel/db/sql-pg-report.md` 与逐条 JSON；默认检查正式 text 基线；另加 `--jsonb` 才跑 JSONB 实验，使用独立 schema。报告类别之和等于清单执行点总数，SQLite 专用入口与文件模块单列，静态清单的动态、FTS、触发器不计通过或失败；第二轮 `--record` 新增的完整动态 SQL 另表报告。
7. 报告应给 PostgreSQL 版本、日期及其时区（脚本以 UTC 记录）、原 SQL 前 200 字、源码位置、原始 SQLSTATE/报错、每类处理办法与参数候选通过比例；不存在未归因的“其他”大类。JSONB 对照同时保留逐条结果和结构安装问题。
8. 检查完运行 `pgrep -u "$USER" -a postgres`，本次实例没有残留；再跑 `npm run typecheck`、相关回归和 `node scripts/sql-inventory.ts --check`。逐条 JSON 与日志只作产物，不提交。

## 数据库通用化第二轮：实测交付（2026-12-06）

1. `npm run typecheck`；`npx vitest run test/kernel/db/dialect/sql-dialect.test.ts test/kernel/db/postgres/sql-pg-check.test.ts test/kernel/db/dialect/sql-inventory.test.ts test/kernel/db/db-entry.test.ts test/kernel/db/db-entry-transactions.test.ts test/kernel/db/coverage/sql-record-check.test.ts test/kernel/db/dialect/sql-source-equivalence.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2`，另跑受影响的模块测试；不跑全量测试。
2. `node scripts/sql-inventory.ts --check`；`node scripts/sql-pg-check.ts --record <录制文件> --json <临时逐条输出>`，报告静态、历史、运行脚本和动态的分母分别明确。合并后基线 690/690 安装，静态 4,525 条通过/1 条失败，动态新增范围内 302/322 通过；371 个动态点及 3 个片段仍待补。
3. 检查后 `pgrep -u "$USER" -a postgres` 应无本次实例；临时 omem-pg-*、omem-pg-schema-* 目录消失。录制文件和逐条结果交成产物，根目录不留临时探测文件。
4. 差分执行按 kernel/db/external-services.md 的种子、参数及比较方法核对，MySQL 的读写验收见 [M2](kernel/db/mysql.md#3-翻译)。

## 数据库通用化第二轮：动态 SQL 录制（2026-12-06）

1. `npx vitest run test/kernel/db/db-entry.test.ts test/kernel/db/coverage/sql-record-check.test.ts --maxWorkers=2`：默认关闭；开启后 all/one/run/stmt/exec 只保存 SQL 文本（iterate 经 stmt），重复文本去重，绑定值不出现；覆盖区分调用位置和骨架，未知模板不估算覆盖。
2. 按 kernel/db/sql-inventory.md 动态排行挑相关测试，`OMEM_SQL_RECORD=<临时文件>` 配合 `--maxWorkers=2` 分批运行，总时长不超过 20 分钟，不跑全量测试。结束后撤掉录制环境变量。
3. `node scripts/sql-pg-check.ts --record <临时文件> --json <逐条输出>`：录制中静态清单没覆盖的完整 SQL 也翻译、PREPARE 或执行脚本，报告新增 SQL 通过率；非 SQLite 专用动态执行点给覆盖数，历史初始化与骨架估计单列。`kernel/db/sql-pg-uncovered.md` 列全部未覆盖文件和行。
4. `npx vitest run test/kernel/db/coverage/sql-record-check.test.ts test/kernel/db/dialect/sql-inventory.test.ts --maxWorkers=2`：录制与静态共用 kindOf；WITH/递归 CTE 取外层 DML，pragma 与带注释的 DDL 分类正确。同一录制文件全量检查，18 条 WITH 进入候选，静态候选分母、输出 SQL 和检查类别不变。

## 数据库通用化第 2 步第二轮：静态失败收敛（2026-12-06）

1. `npx vitest run test/kernel/db/dialect/sql-dialect.test.ts test/kernel/db/dialect/sql-source-equivalence.test.ts test/kernel/db/postgres/sql-pg-check.test.ts --maxWorkers=2`：每个规则断言目标 SQL；14 个源语句在同一份种子数据上比较改前/改后结果或写后状态，递归无排序结果按集合比较。
   delivery 另用 10 个运行、每个运行两条推送，首次与末次事件 id 顺序相反；断言每运行取窗口内首次推送代表，再按代表 id 倒序截断为 r10 至 r3。超过 8 个运行时不与旧 DISTINCT 的执行计划依赖结果强制等价。
2. 临时 PG 中历史迁移单列，运行脚本在独立 schema 执行并清理；普通 DML 只 PREPARE。基线不删除失败的索引或补占位表/函数。
3. JSON 参数编码、普通/JSON 复用槽位、NULL 传播、JSON 子类型、动态路径、目录查询和整数 JSON 标识的约定见 kernel/db/external-services.md。裸 SQL 检查留下的应用函数按原错误报告，去处写清。

## 数据库通用化第四轮：列形状与 JSON 语义（2026-12-06）

1. `npx vitest run test/kernel/db/dialect/sql-dialect.test.ts test/kernel/db/dialect/sql-shape.test.ts test/kernel/db/postgres/sql-pg-check.test.ts --maxWorkers=2`：每条输出规则断言完整 SQL。真实双库覆盖连接星号、USING/NATURAL/FULL JOIN、无别名子查询、重复列、递归 CTE、视图、显式 rowid、RETURNING 和驼峰字段引用；无法解析的星号返回 output-shape。
2. 默认列名用当前 Node SQLite 的 `columns()` 核对原表达式、注释、括号和参数文本。INTEGER PRIMARY KEY 表的 rowid 输出使用主键名；视图和派生关系未显式输出 rowid 时返回版本边界原因。
3. JSON 数字、数值文本、布尔及 NULL 比较与 SQLite 同结果；数组/对象空聚合、聚合标量类型、DISTINCT 首次出现顺序和聚合 ORDER BY 使用真实双库比较。
4. `node scripts/sql-pg-schema.ts` 同时生成 columns.json 与 SQL 基线；基线黄金测试逐字节核对，列清单包含视图及冲突约束元数据。包内带构建后的静态元数据，`npm pack --dry-run` 核对 `dist/schema/postgres/columns.json`。
5. `node scripts/sql-pg-check.ts` 完整静态检查：5,602 执行点、4,544 编译通过、1,036 语义提醒，翻译拒绝和 PG 错误均为 0。新增清单点是解析器文本，不新增业务调用。
6. 原四文件差分的列形状与 JSON 值差异归零；JSON 回放包装保留驼峰字段。负数 JSON 比较、限定关键字列短名、无偏移日期按 UTC 和非法日期 NULL 有新增断言；PG 会话 +09:00 下仍与 SQLite 同结果。值类型的驱动返回约定见 kernel/db/external-services.md，当前仍单列类型差异。

## 全文检索 C 期：TextIndex SQLite（2026-12-06）

| 验收点 | 实际办法 | 结果 |
| --- | --- | --- |
| 旧行为基准 | `test/context/search/text-index/text-index.test.ts` 固定120材料/240片段/120页面/120记忆/120需求，11问×7过滤，初始、删改后和拉取后三个阶段的快照 | 231 组候选 id、顺序和分数，两份索引（材料片段、检索行）的成员和全部词位，检索行本身，逐行相同 |
| 写入与查询 | 走新增/编辑/删除/清除/重定向/问法/祖先改名/pull；八种过滤条件逐条和直接写的 SQL 对照 | 完全相同；撤回、取代的记忆留在索引里，只有查历史时才出现 |
| 建索引和批次 | 删索引后重建。模拟索引里少一行、多出不按词找的一行、批次失败和 pull 失败，再打开库重试 | 失败的批次整批回滚，pull 失败时合并的主表也回滚。全量重建补齐缺的行，不按词找的不进索引 |
| 公开检索 | 固定种子7的T2Retrieval子集17,086篇/400问，前后独立库只开全文 | nDCG@10 69.01 → 69.01；Recall@10 67.47、Recall@50 78.17、MRR@10 79.78不变 |
| 规模与检查 | 68,344材料/片段；`npm run typecheck`、相关测试、SQL清单、`npm run build` | 规模建库284 → 252秒，全文查询同一量级；原样命令与结果见 [C期报告](kernel/db/text-index-sqlite-report.md) |

页面删除、记忆编辑的事务缺口和权限回调晚于候选截断，按行为不变的要求留作后续修正。PostgreSQL、MySQL及持久full任务另做。

## 全文检索 D 期：独立 PostgreSQL（2026-12-06）

| 验收点 | 办法与预期 |
| --- | --- |
| 独立 DDL | `node scripts/sql-pg-text-schema.ts` 再生成与 `schema/postgres/text-index.sql` 逐字节一致；临时 PG 完整基线装好后 create 两类索引，重复安装零错误 |
| 同夹具对照 | `test/context/search/text-index/text-index-postgres.test.ts` 复用 C 期虚构数据：240 片段，120 页面、120 记忆、120 需求共 720 个检索行，11 问 × 7 档；完整候选 id 集合相同，前 10/60 重合逐问列在报告 |
| 过滤 | 排除空间、材料类型/id、显式与继承忽略档、历史状态、只看哪几类和哪几部分、只在点名的几条里找，空名单和组合条件；小 LIMIT 结果等于完整过滤候选的前缀 |
| 生命周期与回滚 | 两份索引的 put 替换、新增、remove、重建按行号对照；删除主表与索引后抛错一起回滚；重建时清掉不按词找的行，失败的批次整批回滚后重试 |
| 查询契约 | 默认与自定义权重比例；同分按写入的先后排；中文双字、标识符、停词、引号/反斜线/OR 操作符转义；变音符差异单列，不放宽主夹具的集合断言 |
| 公开评测 | `scripts/eval-text-index-postgres.ts` 默认不开 PG，`--postgres` 用临时实例取全文候选；固定 T2 子集报告原始排序和现有融合、预算 60/120/240、建索引/查询耗时，详见 [D 期报告](kernel/db/text-index-postgres-report.md) |
| 词位与区域设置核对 | `scripts/text-index-pg-token-audit.ts`：种子7抽200文档/100问，环境、C、C.UTF-8三库逐词及位置对照，记录丢词/拆词/改写/额外词和前20项；查询侧同样核对。`test/context/search/text-index/text-index-pg-token-audit.test.ts` 验同id的文档与问题分别对齐 |
| 排序与向量测量 | `--rank-sweep` 默认关闭，测11个排序表达式、匹配全集/前240集合和必要的两个直接词位变体；`--vector` 使用BGE-small-zh-v1.5 q8，全文权重0.5。`test/context/search/text-index/text-index-eval.test.ts` 验真实钩子、直接词位及离线模型缺失后继续全文；数字和复现见 D 期报告文末。主脚本42.68分钟，PG进程/目录清理完成 |
| 纯 SQL BM25 | `test/context/search/text-index/text-index-bm25.test.ts` 在 maintained/computed 两种统计下复用 D 期候选、过滤、生命周期和回滚夹具；词频、df、长度统计也回滚；原始分数按 id 与 SQLite 对照到 1e-9；独立长页面夹具写17,000词（原单次68,000参数），分批写入与删除后统计归还通过。`node scripts/sql-pg-bm25-schema.ts` 逐字节核对独立 DDL |
| BM25完整测量 | `scripts/eval-text-index-bm25.ts` 同一17,086篇/400问、预算240；原始全文与BGE q8融合的nDCG/Recall/MRR及平均/P95，批量建库、容量和各1000次写入；`--sql-only`、`--extension-only` 复验。数字见报告文末；54.62分钟，36文件450通过 |
| 三后端共用读路径 | D期、纯SQL BM25及扩展夹具的候选集合、全部过滤、完整载荷、生命周期和回滚原断言通过；扩展覆盖材料片段和检索行，显式字段权重按比例归一化。`test/context/search/text-index/text-index-pg-textsearch.test.ts` 与原扩展片段夹具共同验证 |
| 排序选择与权限 | `test/context/search/text-index/text-index-ranking.test.ts`：PG16/17/18、扩展、慢题开关、向量及四种配置的96种组合；配置默认auto且不传入连接参数。真实PG验证已安装/可安装、普通读者USAGE和缺CREATE EXTENSION权限 |
| 旧索引与重启 | `test/context/search/text-index/text-index-switch.test.ts`：后台每批100（限500），查询持续走旧索引；同事务双写、批次失败后游标与索引回滚，真实重启PG后从游标继续，两份都完成后切换并删旧表。中途改目标、改回旧排序取消及三排序切换均通过；两张表已存在但没有完成记录时也必须全量建立。真实并发写者先锁检索行，重建沿用相同锁顺序，验证完成时无死锁 |
| 检查与服务状态 | `setup database --check` 打印排序/理由/强制回退，不安装扩展或建索引，不保存配置；只读启动检测也不建元数据表。实际getEmbedder返回不可用时走SQL BM25；强制失效只记一条回退事故，服务状态可读 |
| 扩展慢题 | `scripts/eval-text-index-pg-plans.ts` 对原六题取EXPLAIN ANALYZE/BUFFERS，固定缺统计的复现；刷新统计后完整400问复验平均/P95/nDCG与最慢10问，采用正式后端query方法。数字见报告末节 |
| BM25并发写 | `scripts/bench-text-index-writes.ts`：一个和四个写者各1000篇，比较吞吐、单篇平均/P95和10ms锁采样；N/总长度对实际表。分片前后数据见报告，16片df/语料与词频一起回滚 |
| 扩展过滤与事务 | `test/context/search/text-index/text-index-pg-bm25.test.ts` 在隔离PG17.12复用片段夹具，完整候选、小LIMIT前缀与主表/索引回滚；pg_textsearch源码和安装仅在.scratch，设置shared_preload_libraries，结束后清理 |
| SQLite分数差异 | `node scripts/text-index-bm25-sqlite-stats.ts .scratch/bm25/sqlite-stats.json`：五短文加/删17,000词长文；删除后可见5篇而FTS评分统计仍6篇/17,005词，分数保持-2.198250；与SQL即时维护口径区分 |
| 环境与清理 | 无驱动目录或工具时跳过并打印原因；Windows/root 按临时实例约束跳过。使用 PG 16.16 真跑，finally 关闭驱动与临时实例，断言目录消失 |

## 数据库通用化第五轮：逐SQL写差异、契约和迁移设计（2026-12-06）

| 验收点 | 实际办法 | 预期 |
| --- | --- | --- |
| 动态编译缺口 | 完整PREPARE及22张引用表的UPDATE OR IGNORE逐表复验 | 第三轮38条缺口按原分类清零；外键错误仍抛出 |
| 递归语义 | `test/kernel/db/postgres/sql-pg-round5.test.ts` 用环、重复边、多种种子和3/9节点预算 | 单次递归引用查多边；SQLite与PG候选相同 |
| 数字条件 | 同文件实执行COALESCE布尔、JSON整数条件、函数整数参数、NULL/IS NOT子查询 | 布尔边界与函数参数分开；不使用全局隐式转换 |
| 源语句等价 | `test/kernel/db/dialect/sql-source-equivalence.test.ts` 读取当前源码 | 进度候选分层投影保持参数、输出与顺序；引用合并数字标记0/1改前改后相同 |
| 插入历史 | `test/kernel/db/postgres/sql-pg-diff-write.test.ts` 新连接零插入、IGNORE、UPSERT更新、回滚后再次IGNORE | 初始0；仅真实插入更新历史；没有插入和回滚均不清空历史 |
| 序列契约 | 同文件探针覆盖显式主键、冲突消耗、删除最大值与AUTOINCREMENT水位 | 实际分配不低于两库下界且连续递增；允许跳号独立计数，探针不关闭 |
| 失败事务 | 同文件故意约束失败后COMMIT，另测保存点 | 实际ROLLBACK单列差异；SQL失败抛出，应用未吞SQL异常的路径仍整体回滚 |
| 按表传播 | 同文件跨表触发器、FK级联及依赖视图；六批录制对照旧整段规则 | 只污染被碰表的闭包，其他调用继续严格比较；报告列恢复数量 |
| 已知不影响 | `test/kernel/db/postgres/sql-pg-diff-batches.test.ts` 目录、自然键与普通字段错值 | 仅审计过的SQL指纹可单列；漏普通表、改普通列及依赖游标的行号仍失败 |
| 精度与文本 | `test/kernel/db/postgres/sql-pg-round5.test.ts` 耗时与批量中文插入；`test/kernel/db/postgres/sql-pg-check.test.ts` 大文本管道 | 儒略日先毫秒整数再double，严格比值相同；跨块UTF-8完整 |
| 迁移设计 | 读 `kernel/db/sql-triggers-fts-plan.md`，复跑 `node scripts/sql-fts-experiment.ts` | 80触发器逐组、写入点、三种成本与推荐；4索引7查询点；40文档12查询的前十重合数字可复现 |
| FTS写入盘点（T6） | 按四张FTS表和三张映射表搜索 `src/` 的原始DML，对照设计的语句及调用表 | 10 处 FTS 语句、5 处映射分配和删除语句全部对上。原件重定向、页面删除、记忆更正/编辑、需求批量与pull重建都有文件行号和当前事务边界；记忆无映射删除路径如实注明 |
| TextIndex落地边界（C/D已实现，故障修正待做） | 用 `test/context/search/text-index/text-index.test.ts` 检查缺文件、批次回滚、重启、删除和映射 | put/remove在SQLite内部维护映射，PG直接用业务主键；full可在PG同连接分批提交，SQLite 全量重建逐批提交页面问法和索引；页面删除与记忆编辑补齐同事务，历史记忆状态检索保留 |
| 完整检查 | 类型、相关SQL/入口及共同用例、清单、结构重生成、全量PREPARE、六批差分 | 原样命令与计数见 `kernel/db/sql-pg-diff-report.md`；临时实例和录制材料清理；服务SQLite路径继续按原入口执行 |

## 数据库通用化第四轮：扩大读写差分与驱动调查（2026-12-06）

1. `node scripts/sql-pg-check.ts --json <系统临时结果>` 后运行 `node scripts/sql-pg-diff-batches.ts --check-json <系统临时结果> --json <系统临时统计>`。五批各最多两个 worker、间隔 3 秒、一小时截止；每批保留统计，终态读与按序写分开计数。录制阶段收到 SIGTERM 时转发给测试子进程并等待它结束，再清理目录；有定点中断回归。规则表列出 1,036 个静态语义执行点涉及的不同读/写 SQL、应用/夹具、一致/类型/不同/错误；第三轮零覆盖规则都有边界实回放。
2. `npx vitest run test/kernel/db/postgres/sql-pg-diff-write.test.ts test/kernel/db/postgres/sql-pg-diff-capture.test.ts test/kernel/db/postgres/sql-pg-diff-batches.test.ts test/kernel/db/postgres/sql-pg-semantic-cases.test.ts --maxWorkers=2`：SQLite 在段前快照副本按参数顺序执行；同一 PG 会话保留事务、保存点、约束失败和回滚。比较 INSERT/UPDATE/DELETE、IGNORE/REPLACE/ON CONFLICT、RETURNING、影响行、主表内容和下一实际自增值。
3. 唯一、非空、CHECK、FK 四类失败有真实双库回归。显式主键/应用时间/id 直接按参数回放；同表同步列的随机/当前时间默认值在段后比较中逐列注明范围外，按序返回仍保留真实差异。跨表派生/FTS 写使当前段后续比较范围外，下一段重置；主表触发器名逐调用标明。
4. 段后只比较碰过的普通表和 FK CASCADE/SET NULL/SET DEFAULT 闭包；未触碰表不做终态扫描。新增级联删除回归锁定子表纳入、无关表排除。序列探针覆盖 AUTOINCREMENT 删除最高值后的水位、普通 rowid 重用与 PG 消耗值的差异。
5. 录制仅留在主测试进程，假的 ACP/MCP 子进程清空录制开关；子进程环境回归核对这一点。导出统计中 SQL、原因、测试名、位置和键名统一路径脱敏；文本/JSON/BLOB 预览隐藏内容，保留错误类别和日志行号。
6. 驱动调查见 `docs/v2/kernel/db/sql-driver-comparison.md`，推荐 pg + synckit，游标用 pg-cursor；查看带参数查询的中位数/p95、10,000 行复制开销、主线程计时器停顿、事务失败/TLS/代理/三平台和插件接口边界。只交调查，仓库依赖及服务执行路径保持现状。
7. 全部 SQL/入口及共同回归、类型、清单、完整预编译和五批差分命令的实际结果见 `kernel/db/sql-pg-diff-report.md` 的验收记录。结束后核对临时 PostgreSQL、录制/快照/实验包目录全部清理。
8. `test/kernel/db/postgres/sql-pg-diff-write.test.ts` 还覆盖 WITH/递归 CTE、块注释和行注释开头的 run INSERT：按外层操作类型比较 lastInsertRowid；PG 在快照导入后先消耗序列值时，影响行相同、仅 rowid 不同的调用必须归为 different。

## 数据库通用化第三轮：编译收尾（2026-12-06）

1. `npx vitest run test/kernel/db/dialect/sql-dialect.test.ts test/kernel/db/dialect/sql-source-equivalence.test.ts test/kernel/db/postgres/sql-pg-check.test.ts --maxWorkers=2`：裸数值条件、typeof、应用查询形状函数有完整目标 SQL；两处源查询 SQLite 改前/改后结果相同。
2. `miss_knowledge_query` 在 PostgreSQL 实执行并与 JavaScript 比较，覆盖标点、数字、术语、汉字、消息/文件定位与空白；`typeof` 覆盖 NULL、整数、实数、text 和二进制。URL 两个应用函数按 kernel/db/external-services.md 的能力边界继续处理。
3. `node scripts/sql-pg-check.ts`：静态应用函数失败及其遮住的布尔聚合、分组一并检查；不装编译占位函数。

## 数据库通用化第三轮：同数据只读差分（2026-12-06）

1. `npx vitest run test/kernel/db/db-entry.test.ts test/kernel/db/postgres/sql-pg-diff.test.ts test/kernel/db/postgres/sql-pg-diff-cases.test.ts --maxWorkers=2`：默认开关关闭，不编码参数/结果；新档包含每次读写摘要，迭代只记录实际消费；参数、CSV、比较逻辑不依赖 PostgreSQL。
2. 参数覆盖文本引号、反斜杠、换行、数值、NULL、二进制、命名槽位和 JSON 独立编码。比较覆盖重复行、行顺序、NULL/空串、JSON 标量、时间文本、数值文本及超过安全整数范围的精度。JSON 数字精确保留，JSON null 与 SQL NULL 通过返回编码区分；结构差异保留为失败。
3. 有 PostgreSQL 时实际 CSV 导入包含 NULL、空文本、换行、引号和 BLOB，序列从最大 id 后分配；批量执行坏语句后仍能读到下一条结果。没有工具、root 或 Windows 的 Unix socket 场景跳过真实实例测试。
4. `node scripts/sql-pg-diff.ts`：默认三个模块及 JSON 读边界夹具，录制文件、快照、CSV 都在系统临时目录。两库在同一终态快照上执行，第三轮报告不同读 SQL、调用次数、五类结果和语义规则覆盖；第四轮已增加分段写回放。
5. 检查报告的 rowid、输出列名、JSON 数值条件与聚合差异，按报告建议处理；范围外的表/能力另列。禁止在常驻服务开启 `OMEM_SQL_RECORD_RESULTS`。结束后本次 PostgreSQL 和临时目录全部消失。
6. `test/kernel/db/postgres/sql-pg-diff.test.ts` 的两条夹具回归不依赖 PostgreSQL：自建表读收到 42P01 时列范围外并保留表名，同名 CTE 正常比较，缺列错误仍计 PG 报错；快照缺基线表时整份快照的读列范围外，保留 `no such table: fixture_required` 原始错误，且不回放读查询。
7. `test/kernel/db/postgres/sql-pg-diff.test.ts` 的多行导入错误回归：用 PostgreSQL 返回桩触发导入失败，保留完整错误内容；报告原因表的 CRLF/LF/CR 转为 `<br>`、绝对临时路径脱敏、`|` 转义，整条原因留在同一表格行。例子区使用相同脱敏规则；此回归不依赖 PostgreSQL。

## 数据库通用化第三轮：总报告复验（2026-12-06）

1. `node scripts/sql-pg-check.ts --record <系统临时录制文件> --json <系统临时结果>`：690 个结构对象安装成功；5,587 执行点中 4,529 编译通过，语义提醒 1,036，静态 PG 错误 0。动态覆盖 466/577（80.8%），位置/入口 448、骨架估计 18；新增范围内 SQL 1,067/1,105 通过，38 条失败按原因列在报告。
2. `node scripts/sql-pg-diff.ts`：58 快照、98 条不同读 SQL、1,378 次回放，一致 790、类型表示 28、不同 560、PG 错误 0，另有范围外 58。返回列形状 557 次、JSON 值 3 次差异保留失败；规则计数可重叠，调用分类互斥。
3. `test/kernel/db/coverage/sql-dynamic-coverage.test.ts` 直接调用当前 itemRuns，覆盖无关联材料、共享、会话和群聊材料，重复范围只返回一行且 item 优先。合并前的 3 个旧完整 SQL 退出当前录制检查；源 SQL 改前改后等价测试继续通过。
4. 类型检查、指定 SQL/入口测试及共同回归通过；完整命令和批次结果见 kernel/db/sql-pg-diff-report.md“验收记录”。初始三类测试缺口精确数未重建，当前所有未覆盖点的原因保留在 kernel/db/sql-pg-uncovered.md。写差分、同步驱动代价与 MySQL 独立检查见 kernel/db/external-services.md。

## 文件操作与事务

- `test/kernel/db/db-entry.test.ts` 与 `db-entry-driver.test.ts` 覆盖外层提交、嵌套保存点回退以及驱动提交失败。回滚逆序恢复文件，提交后回调报错仍执行后续回调。没有事务时拒绝登记，收尾时不能再查库。

## SQLite 基线与升级（2026-12-20）

1. 合并前后各建一个空库，执行 `select type, name, tbl_name, sql from sqlite_schema where name not like 'sqlite_%' order by type, name`。结果逐行相同，包括 FTS5 自动创建的影子表。
2. `test/kernel/db/sqlite-baseline.test.ts` 核对新库版本和重开行为。打开第 295 版的库，错误提示里有原版本、基线版本和过渡提交 `dbece9793`，原文件不变。
3. `test/kernel/peers/pull-resume.test.ts` 分别用合并和覆盖方式拉取旧快照。两次都提示先升级对方的库。目标目录里没有对方的附件，两端的临时文件都已清理。
4. 运行 `npm run build`，用 `node dist/src/cli.js` 在空数据目录执行只读命令。构建产物能读到基线并建出当前版本的库。
5. `test/context/sources/import/import-process.test.ts` 和 `test/kernel/module-migrations.test.ts` 验证新版子进程遇到旧服务的库时拒绝接入，库不存在时不创建。核心版本或模块版本单独不一致都不能迁移，原数据保留。应用打开完成升级后能再次同步。

## PostgreSQL 服务入口：初始化、版本与升级（2026-12-09）

把 PostgreSQL 16 的 `initdb` / `pg_ctl` / `psql` 放在 PATH 或 `OMEM_PG_BIN` 指向的目录里，把 `OMEM_SQL_DRIVER_DIR` 指向装好的驱动目录。缺任一项时入口用例跳过并打印原因，结构版本用例照常跑。

1. `npx vitest run test/kernel/db/db-entry-postgres.test.ts --maxWorkers=2`：测试自己起一个只听 127.0.0.1、随机端口、随机密码的临时实例，结束后停掉并删目录。
2. 无需 PostgreSQL 即可核对 `schema/postgres/baseline.sql` 的版本等于 `SCHEMA_VERSION`，从 0297 起每版都有 `schema/postgres/migrations/<版本>.sql`。临时目录中缺首版、只放下一版时都应报出缺失版本，补齐后通过。新 SQLite 文件的种子行与 PostgreSQL 一致。临时追加一版 SQLite 迁移，生成器能生成加列和更新语句，`manual` 为空。
3. 拒绝启动：空库报 `--init`，端口没人听报“连不上”，驱动目录不对报 `--install-driver`；三种都说明不会改用 SQLite，数据目录没有 `omem.db`。有一张别的表、没有版本记录的库也拒绝，`--init` 拒绝非空库，重复初始化报“已经初始化过”。
4. 初始化后 `App.open` 用 PostgreSQL：本人账号和 kv 种子在，`ensurePersonalSpace` 建出个人空间，全文状态的当前排序是初始化选的那种。
5. 经 `db.ts` 入口写读：导入材料有片段，记忆可读回，运行有记录；全文查询经检索读进程（自己的连接，库里能看到至少两个连接）查到片段和记忆；事务里抛错后整体回滚。附件引用线程在 PostgreSQL 上开自己的连接，正常退出。
6. 写一条 embedding 后 `vector_log` 有记录，内存索引加载后能检索到它。`test/context/search/vectors.test.ts` 换掉同一批 id 的向量，再清空日志，检索时应重建旧图。
7. SQLite 专用功能在 PostgreSQL 上给出说明：`sqliteAll` 抛 `SqliteOnlyError`，打包快照拒绝并说明“设备间拉取只在 SQLite 上可用”；`miss_knowledge_query` 在 PostgreSQL 上的结果和 JavaScript 判断一致。
8. 结构版本小一版时，服务提示 `--migrate`，缺脚本时报出文件名。临时脚本执行后核对 `omem_schema_migrations` 和兼容函数，重复执行时 `applied` 为空。版本大一版时提示先升级 omem。
   在当前基线上用两份临时脚本依次建表、更新。第二版失败后核对第一版的记录和数据。修好后让两个连接从同一版本开始升级，第二版只提交一次，基线版本保持不变。
9. 写锁：一个连接的 immediate 事务持锁时，另一个连接（`lock_timeout` 300 毫秒）的 immediate 事务报 55P03、事务已回滚，deferred 事务不等；前一个提交后后一个能拿到。经 `tx()` 再验一次。
10. 浏览器上下文：同一批材料（跟踪参数、末尾斜杠、剪藏的 pageUrl、同站别的页、相似域名）和录制，在 SQLite 和 PostgreSQL 上的分组、总数和顺序相同，本人和成员两种范围都比。`test/adapters/remote/browser/browser-context.test.ts` 的查询计划用例分别检查候选查询和引用页面查询走索引。
11. 手动：`omem setup database --backend postgres --install-driver --check` 后 `--init`，再 `omem serve` 能起；把 `omem_schema_version.version` 改小，`omem serve` 打出 `--migrate` 并退出；`omem db`、`omem pull` 给出 PostgreSQL 不支持的说明。
12. 两种库分别运行 `test/context/metrics/owner-choices.test.ts` 和 `test/loops/improve/behavior-changes.test.ts`。档案技能提议拒绝或撤回后，同样的内容被拦下，改了挂载选项可以再提。jsonb 重排字段后沿用创建时的内容版本。
13. 两种库运行 `test/loops/rules/listen/first-look-channel.test.ts`。关闭渠道再分享，原卡片的状态和存储原文都保持不变。
14. `test/context/memory/passive-recall.test.ts` 给两个空间的记忆写入相同向量，按相反顺序更新。自动召回仍按空间和写入顺序返回。两种库都用 `test/kernel/agent/context-prompt-equivalence.test.ts` 逐字节对照。
15. `team-line-ask.test.ts` 核对审计详情和运行事件的 JSON 内容完全相同。`entries-search.test.ts` 验证第 2,001 份分享可查，`import-process.test.ts` 导入 120 个文件时 HTTP 在一秒内响应。

## PostgreSQL 异步驱动与可选依赖（2026-12-26）

1. `npx vitest run test/kernel/db/dialect/sql-driver-dependencies.test.ts --maxWorkers=2`：缺包、直接/传递版本不符、清单/锁摘要变化、osdk/npm 两条命令、失败保留旧安装、原生产物拒绝、配置/密钥解析通过。检测不联网。
   密钥读取回归：POSIX 下创建 `0644` 文件应报错并提示 `chmod 600 secrets/postgres.json`，改为 `0600` 后返回密码。目录、符号链接（含悬空链接）应拒绝，错误不含密码或连接串；环境变量优先，文件权限过宽或路径是目录时仍使用环境变量。Windows 不检查 POSIX mode；目录用例照常运行，mode 和需要创建符号链接的用例按平台跳过。
2. 根 `package.json` 三类依赖和 `pnpm-lock.yaml` 不含 pg 和 pg-cursor；`npm pack --dry-run` 包含独立清单和锁。没有可选依赖时，源代码及构建产物仍能加载。
3. 安装只在数据目录运行，包脚本不执行；osdk 使用独立目录的源配置，失败退回 npm。`installed.json` 记录清单/锁摘要，应用升级后发现变化。
4. `npx vitest run test/kernel/db/dialect/sql-driver.test.ts --maxWorkers=2`：值转换、错误分类（EPIPE/ETIMEDOUT 不冒充 SQLSTATE）、参数槽（含命名/匿名混用）、插入历史、隐藏列、游标批次、COMMIT 回滚响应、失败回滚保留原异常通过。
5. 设置 `OMEM_SQL_DRIVER_DIR` 为已安装的临时目录，再跑 `npx vitest run test/kernel/db/dialect/sql-driver-postgres.test.ts --maxWorkers=2`。起新实例并安装基线，覆盖各类参数、10,000 行 all/iterate、提前结束、9 MiB 单行二进制、四类约束、提交/回滚/失败事务/明确保存点、服务端与驱动期限、终止会话与重连、零行描述与取消；提交中断线为 unknown-result，保留原 SQLSTATE。服务器明确拒绝提交时保留已知错误，连接可继续查询。25 条应用代表语句在同数据 SQLite/PG 严格比较。
6. 找不到 PostgreSQL 工具或临时驱动时，真实库测试跳过并打印原因。Windows 的 Unix socket 夹具与 root 下 initdb 跳过；纯测试照常跑。
7. `npx vitest run test/kernel/db/dialect/sql-driver-setup.test.ts --maxWorkers=2`：SQLite 选择不检查/安装驱动；选了 PostgreSQL 而缺包时服务不启动（2026-12-09 起），报缺的包和安装命令，数据目录里不出现 `omem.db`；服务状态在运行中缺包时提醒“下次启动会因此失败”；非交互 `--check` 不安装、不保存配置，输出里没有“开发中”。
8. 在临时集群跑 `test/kernel/db/db-entry-postgres.test.ts`。执行 `select pg_sleep(1)` 时，定时器最大间隔小于 100 毫秒，另一条读先返回。写事务提交前，独立的读能返回，只能看到已提交的数据。
9. `node scripts/bench-sql-driver.ts` 在临时实例量缓存命中/未命中的小查询及 10,000 行 all/iterate，报告实际分位数。结束后测试/实验实例和安装目录消失；`npm pack --dry-run` 有清单、锁及构建后的检测清单，无 node_modules/实验文件。

## 数据库通用化触发器 A、B 期（2026-12-06）

1. `npx vitest run test/kernel/db/postgres/sql-pg-triggers.test.ts test/kernel/db/postgres/sql-pg-trigger-audit.test.ts --maxWorkers=2`：13 组 247 条组内夹具用同一份输入在现有 SQLite 和新 PostgreSQL 触发器上执行，比较主表、派生表、AFTER 返回行、错误及回滚。重复问法/站点沿用唯一约束错误；NULL 检索引用的主键差异单列。
2. 凭据按根/子/孙节点、排队、失败/取消、继续链及独立树验保留与撤销。附件按四类来源验正文/字段更新、改名、空值、重复值、JSON 类型、级联删除；两组各验事务回滚后派生表恢复。
3. 独立固定同毫秒时钟，PG 当前行内部再入结束、其他触发器和其他行仍级联；SQLite 默认递归关闭和打开后的行为单独记录。未来关注时间连续三写严格各增 1 ms，理由与运行清空。
4. `test/kernel/db/postgres/sql-pg-check.test.ts` 从空库依次安装 `compat.sql`、`baseline.sql`、`triggers.sql`，80 个触发器全部为 AFTER 行级；生成后逐字节一致。临时 pid、目录在正常结束、异常和 SIGTERM 后消失。
5. `node scripts/sql-pg-check.ts` 每批至多 200 个 PREPARE，批间停 250 ms；`node scripts/sql-pg-diff-batches.ts` 六批各两个 worker、批间停 3 秒。派生表导入时关闭触发器，回放恢复；记录每条写实际执行的触发器与目标表。前后范围、每条不同 SQL 的判定及实际数字见 `kernel/db/sql-pg-diff-report.md`。
6. 生成列不再排除：键查格式、唯一性和跨调用对应，时间查时窗与维护关系。主表按结构主键配对；隐藏 rowid 不同、结果换序时，正确键无误报，交换键仍报错。派生 identity 按自然键或事件次序对应，下一值仍验下界/单调；调用返回 id、普通 text、NULL/空串与 BLOB 继续严格比较。规则表见 `kernel/db/sql-triggers-fts-plan.md`。

## 数据库通用化 · [MySQL](kernel/db/mysql.md)（2026-12-26）

1. 运行 `node scripts/sql-mysql-schema.ts --check`，核对普通表、视图、触发器和列清单的生成文件。
2. 运行 `npx vitest run test/kernel/db/mysql`。有 MySQL 时在空库核对表、列、索引、外键和检查约束，逐个验证条件唯一键，和 SQLite 比较写入、回滚与级联删除后的表内容。找不到工具时显示跳过原因。
3. 同一实例核对列长度、排序规则和前缀索引清单，三档超长写入均报 1406。各写入 2,000 行运行、材料和事件，按时间或事件序号倒序取 20 行，执行计划走索引，无 Sort 或 Table scan。

4. MySQL M2 在同一个实例预编译读写步骤，对比 SQLite 的列、值、类型和写入行数，验证错键报错和返回行。16 张大表各放 400 行，检查时间倒序和 JSON 函数索引。用 `node scripts/sql-mysql-diff.ts` 分别核对段末读查询和按序重放的结果。
5. MySQL M3 从 332 版的库升级至 338。只有模块版本落后时也要补齐，核心和模块进度互不覆盖。缺脚本先报错，模块升级中断后从未完成的语句继续。用 8.0.33 和 9.7.4 检查低权限账号、初始化中断后遇到外来表、升级逐句续跑。通过引擎对照 SQLite 的写入行数、返回行、凭据撤销和向量日志，检查编号、时间和长度索引。
6. 运行 `select sleep(1)` 时，另一条读查询先完成，主线程定时器最大间隔小于 100 毫秒。写事务期间能读已提交的数据。MySQL 和 PostgreSQL 用同一组用例检查期限、事务断线和提交结果未知。
7. 构建后在临时 MySQL 库上运行 `omem setup database --init` 和 `omem serve`，同时写 30 条记忆，再发 200 个读取请求。检查连接峰值、诊断和日志。查中文、英文和双字词，和 SQLite 搬入前的前十条逐一对照。
8. `test/kernel/db/mysql/search-import.test.ts` 在 8.0.33 和 9.7.4 上查短词、停用词、超长词和布尔符号，核对提交可见、回滚、过滤早于截断。检索进程超时后继续查片段、页面、提问和记忆向量。
9. 同一用例检查搬入前一次报全坏值，搬入后查出缺行和孤行，重启建索引后自增值接着源库走。另用 3 万行合成库在第 5,000 行杀掉搬入进程，重跑续搬，核对通过后再次搬入被拒绝。
10. 设置 `OMEM_TEST_DATABASE=mysql`，在 8.0.33、9.7.4 上跑数据库、运行、记忆、搜索、对话和规则的小片。和 SQLite、PostgreSQL 对照，单列依赖全文或向量检索的失败。核对目录隔离、复用时的初始行和自增值、结构变化后的重建及退出清理。用个人运行提醒的旧数据核对多语句迁移，键值表里其他行可含普通文本。
11. PostgreSQL 并发写入 3,000 条自动编号和 150 条显式编号，核对全部编号唯一、显式值都在。材料计数要走覆盖索引，重启要读待处理标记的部分索引。
12. 在 Actions 手动运行 `database-suite`，两种库各一次。核对八片各自的用例结果，每片限时 60 分钟。
13. 在两种 MySQL 上核对 JSON 数组末项、带默认值的数字、提议版本和午夜前一毫秒的日期分组。回滚后核对原值，取消新会话后核对清理记录。同一调研连续查询时，待交付报告仍计入运行数。
14. 用六万次检索核对命中、打开、引用和未打开的运行数，用四千多条长消息查全文索引，移除最后一个附件后核对文件引用。用十万条同一时间的材料检查目录层级，用两万条消息核对删除预览。删除再恢复后按材料和段序核对全文内容。用四万条向量核对检索进程加载时的主线程响应，核对地址、待写向量和空问法的索引，以及通知和审计记录。两个请求并发等待同一张卡时，单次授权只能用一次。登录完成后核对旧卡链接已清空。用 SQLite 快照验证同步和回放，按巡检轮次核对 Git 信号。

## 数据库通用化第 3 步：PostgreSQL 基线（2026-12-06）

1. `node scripts/sql-pg-schema.ts` 生成 `schema/postgres/baseline.sql`、`compat.sql`、`deferred.json`；从完整迁移后的 SQLite 元数据读取，不重放 PostgreSQL 历史迁移。
2. `npx vitest run test/kernel/db/postgres/sql-pg-check.test.ts --maxWorkers=2`：无 PostgreSQL 也逐字节核对基线，过期时提示重新生成命令；有 PostgreSQL 时从空库依次安装兼容函数、基线和 `triggers.sql`，零报错，非内部触发器恰为 80 个且全部为 AFTER，rowid 唯一索引存在，FTS 占位表不存在。
3. 核对 `deferred.json` 的 80 个最终触发器和 4 张 FTS 表，每项都有定义、模块和职责；rowid 候选引用与无法展开的动态引用单列。JSON text、整数布尔、时间文本、随机默认值、主键 NULL 差异和游标迁入约定见 kernel/db/external-services.md。
4. 启动只核对版本、独立升级脚本和语义差分回归目前是设计，尚未接入服务。

## 数据库通用化第 1 步：统一入口（2026-12-05）

1. 运行 `node scripts/sql-inventory.ts --check` 和 `npx vitest run test/kernel/db/dialect/sql-inventory.test.ts --maxWorkers=2`。普通模块直接 prepare、exec、连接、isTransaction 和其他驱动能力均为 0；新增绕过入口即使更新基线也失败，报文件、行与替代入口。专用模块清单、其中的直接调用和显式例外只减不增，新增文件与把调用转到另一文件也失败。
2. 运行 `npx vitest run test/kernel/db/db-entry.test.ts test/kernel/db/db-entry-transactions.test.ts --maxWorkers=2`。位置与命名参数的结果保持一致，循环 100 次只编译一次；取行绑定参数的时机与裸句柄相同，提前结束和未读取即关闭都释放游标。编译、执行、列信息和迭代计时，消费者停留时间不计入 SQL。`inTx` 不读取时钟，`openSqliteFile` 仍记录打开耗时。
   - 在 `turns.test.ts` 的写线程和原地执行两组里，写入超过安全整数范围的行号，再更新、删除。回执保留原值，计数仍为普通数字，更新只生效一次。复用语句写入失败后再取行，整数类型不变。
3. 同一测试验证五处事务：交回消息失败回滚链状态；备注交付失败回滚新轮次，提交后关闭询问失败保留新轮次；插件规则登记失败回滚新规则并继续其他规则；向量游标失败回滚整个批次；文件引用进度写入失败回滚当前批，重试正常结束。普通 BEGIN 与 BEGIN IMMEDIATE 各自保留，提前返回提交，withinTx 加入已有事务。
4. 运行 `npm run typecheck`、`npm run build`，以及 threads、pull*、stored-file-access、vectors*、search*、code-chain、review-fix、plugin-pack 和共同回归。只使用假 ACP、假客户端和临时数据库，不启动真实 Agent 或浏览器。
5. `openSqliteFile` 不运行迁移，不设置 pragma；只读连接读结果正常、写入被拒。工作进程的只读与原 pragma 保留。Windows 上关闭连接后才删除临时目录；Windows 真机运行待验。
6. 比对改前、改后 SQL 字符串：查询、DDL 与迁移原文相同，只移除交给 tx 的事务控制字符串。快照子进程脚本保持原样，显式例外表为空。当前总数因新增入口内的参数转发改变，业务 SQL 不新增。
7. 运行 `npx vitest run test/kernel/db/storage.test.ts --maxWorkers=2`，删除临时表生成非零空闲页。核对 `sqliteFreeBytes` 和存储扫描报告的空闲字节均逐字节等于 `pragma freelist_count` 乘 `pragma page_size`，扫描仍使用独立只读连接。
8. SQL 清单测试覆盖解构借出：匿名属性类型、`Pick<Db, …>`、泛型约束、交叉类型、嵌套及重命名解构、字符串字面量和字符串常量计算键均计为 other，并由 compareBaseline 报文件、行与替代入口。首参接收字符串的结构类型与直接调用共用口径；正则 exec（含交叉类型）、数值参数方法及同名自定义类的数值方法应排除。
9. 名义 Db、Pick 和交叉类型解构借出的 isTransaction、location、function 及其他 SQLite 驱动能力均应失败；StatementSync 的设置方法同样覆盖。其他对象同名的布尔、位置属性与函数不计入驱动能力。`catch` 的 `unknown/any` 无法静态溯源，保留为识别边界。

## 工具出错的提醒、参数名写错的提示（2026-12-04）

- 用 `omem tool read_source '{"source":"<材料>","from_line":1,"to_line":2}'`：返回“参数错误：read_source 没有参数 from_line（应为 from）、to_line（应为 to）”，不再读全文。`read_conversation` 传 `conversation_id`、`read_item` 传 `id` 同样给出正确的名字。
- 传一个认不出的多余参数（如 `verbose`）：照常返回结果，末尾一行说明忽略了它、列出这个工具的参数。
- 让一个工具在一小时里因同一个宿主异常失败 3 次：本人收到“omem 的工具在出错”，写着哪个工具、几次、几次运行和报错原文；服务的错误日志里有调用栈；一小时内不再出现后，30 分钟检查都正常就发“已恢复”。数据页“服务状态”里同时显示这条提醒。
- 成员工作目录被隐藏且没有挂载点能建出该目录时，启动前报错。工作区里有子目录挂载时允许进入父目录。所有候选都失败、最后报成员沙箱启动错误时，服务状态能看到原因。Wiki 写作和核对遇到启动配置错误时只试一次，核对没交结论时仍再试一次（`test/kernel/agent/accounts/member-run-dir.test.ts`、`test/context/wiki/wiki-verify.test.ts`）。
- 让一类后台任务因缺少必需工具起不来（例如给角色的一次运行指定它没有的必需工具）：一分钟内本人收到“任务还没开始就失败（omem 的配置问题）”，写着任务标题、角色、最近一天几次和报错原文，并说明重试没有用；“最近的错误”里有这一条，能点到那次运行。同一问题当天只提醒一次，第二天还在发生再提醒一次；一天没再出现后发“已恢复”。没有能接的 AI 这种一天里出现 3 次才提醒。
- 对没有进行中流程、但有适用流程的事项用 `read_item`：`flow` 只有 `running: null` 和适用流程的 id、名字。
- 在运行里用 `lark_read` 读 `["sheets", "--help"]`：返回 lark-cli 的帮助文本，不报 `Unexpected token`。

## Agent 自带的记忆关掉（2026-12-04）

- 让 omem 用 TraeX 跑一次对话，打开 `~/.trae/cli/sessions/` 里这次的会话记录：开头的说明里没有 `memories/MEMORY.md`；`~/.trae/cli/memories/` 不再更新。
- 让 omem 用 Claude Code 跑一次（ACP 和 `claude-cli` 各一次）：本次工作目录对应的 `~/.claude/projects/<目录>/memory/` 不新建文件。
- 成员用自己的 TraeX 账号跑一次：他账号目录下的 `.trae/cli/memories/` 不出现新内容。

## 流程卡住时处理具体问题（2026-12-29）

- 在助手阶段发起需要安装工具的交办，交 `blocked` 并引用该运行。网页和飞书用同一份安装申请，不另发“我已处理”。主人可选这次、这个仓库、所有仓库或拒绝。其他人看不到审批按钮，不能代答。
- 取消一次原申请。旧按钮消失，流程提供原交办环境入口。点“从原步骤继续”，需要审批时生成新申请，之前的卡不能答。
- 选所有仓库。原交办继续，阶段显示进行中，后续阶段仍要等结果。同一工具、来源、版本要求和安装动作可由另一仓库有权限的成员复用。换版本或撤回后要重新申请。
- 用 `wait_for` 等本段发起的子运行或提问。答复后子运行没结束时继续等，完成后阶段只接一次。运行失败保留原因，拒绝或失效不作完成。无关运行、别的事项和前一轮的申请不能拿来唤醒这一轮。
- 发起阶段已完成、下一段跟着交办等评审时，复审失败直接显示原来的重试选项。点重试只补原评审，结果出来前下一段不启动。
- 让阶段带 1 个或 3 个 `choices` 和一个表格链接。也试一次核对进展后补上做法，旧按钮应失效。卡片显示链接、做法和“先不处理”，推荐的在前。点做法把选择记在阶段记录里，交回助手。没有具体动作和关联来源才显示通用选项。正文已有小标题时不重复，各段依据仍可打开。

## 代码导读（2027-01-01，docs/v2/loops/coding/code-tour.md）

自动化：`test/loops/coding/tour/`、`test/web/code-tour.test.ts`。下面要用真实模型和网页看：

- 交办一件改 300 行以上的事，写完后点“导读”里的“生成导读”。写的过程中页面说明在写，写完自动出现。打开运行，能看到它交了几次、宿主退回了什么。
- 读一遍步骤，抽五条“有记录”的原因，点开出处，原文里有这句话。抽五条“推测”，没有写成肯定的口气。
- “编码者自述”的引文来自修改项的“编码时记下的原因”。找一条和代码不符的，说明它只能当线索。
- 看完导读，不打开变更页，能说出每一步为什么需要。说不出的那一步记下来，改角色说明。
- 对同事的分支发起分支评审，结束后同样能生成。没有编码者自述，“没有记录”的列在背景的“要问作者的”里。
- 评审要求修改、下一轮改完后，导读提示代码又改了，重写后提示消失。
- 在一段代码下点现成的问题，再自己问一句“那它呢”。回答知道指的是哪段，第二问接得上第一问。切到别的步骤再回来，问答还在那段下面。换一台电脑打开也在。
- 标几段看懂，让下一轮改掉其中一段，再重写导读。没改的仍是看懂，改了的要重新看。
- 在收尾里交下一轮：编码任务里要改的编了号，问题在说明里逐条回答。分支评审整理成评论草稿，确认没有任何东西发到合并请求上。
- 装上同一版插件，在网页的一段代码上点“在编辑器里看”。窗口里已经是这个项目时直接打开那一段；是别的项目时先问，打开工作区后接着到那一段。
- 在 VS Code 里追问一句、勾两段看懂、记一个修改点，网页不刷新就跟上；反过来在网页上勾，编辑器也跟上。在“修改单”点“开始修改”，下一轮的任务里有这个修改点。
- 设置里选“自动”，把行数调到 50。交办一件改 50 行以上的事，做完、评审完以后什么都不点，十来分钟内导读自己出现。改 20 行的那件不写，页面说明没到大小。以前做完的交办没有被补写。
- 有导读以后让下一轮改一小处。再写时运行里说明沿用了几段，没变的讲解一字不差，看懂的标记都在，只有变了的段要重新看。
- 仓库空间设了检查命令。在一段有测试盯着的代码下点“试着删掉”：先说明在试，再写不通过，输出里是那条测试。在一段没人用的代码下点：写照样通过，点“再跑完整检查”后多一条。工作区、分支和自己的目录没有变化，设置里的工作区还回来了。
- 追问里写“删掉会怎样”：回答不猜结果，试的结果出现在同一段下面。试的时候点“停下”，写明没有试完。把检查命令改成一定失败的，写看不出来。
- 让成员的交办只在沙箱里跑，再试一段：运行里写明宿主在沙箱里执行检查。
- 在设置里关掉：新交办没有“导读”标签，编码任务里不提 `reasons`。写过导读的旧交办还能看。只在一个仓库里打开，只有它的交办有。
- 1440 和 390 两种宽度各看一遍背景、步骤和可以略读，没有横向溢出。

## 推送后盯 CI（2026-11-29，agents/code-ci.ts）

- 在账号页连接 GitHub，对一个 GitHub 仓库交办一个小改动并确认推送。二十秒到一分钟后运行页“分支”栏出现“CI 在跑”，跑完变成“CI 通过”或“CI 没过”，带检查数和检查页链接；`read_run` 的事件里有同样的几句。
- 故意让测试失败后推送（交办开着时用“先推送验证”）：CI 没过后交办多一个“推送后 CI 没过：…”的修改项，里面有失败的任务、步骤和日志片段，下一轮开始修；修好推送后再盯一次。
- 同样的失败发生在已经确认的交办上：同一分支上出现“修 CI：原标题”的交办，编码 AI 和本人点名的评审项同原交办，原交办的事件里有指向它的一句。它确认推送后的那次 CI 和原来的算同一条线（轮数接着累计）。
- `maxFixRounds` 设成 0、或者让同一处修一轮后还失败、或者让工作流因为缺密钥失败：不自动修，私聊收到卡片，写着停下的原因、没过的检查和日志开头；点“再修一轮”交回去修（不受上限），点“我自己处理”只记下来。同一分支再推送一次，旧卡片撤回。
- 没连接 GitHub 时推送：运行事件里写“没有连接 GitHub，没盯 CI”；连接后在运行页点“重新检查”开始盯。
- 推送一个没有工作流的仓库：十分钟后记为“没有 CI”。服务在盯的时候重启，重启后接着盯。
- 设置 → 推进工作 → 推送后盯 CI 改成“自动再推送”：CI 修复的交办评审通过后自动确认推送，确认卡片撤回；远端有新提交推不上去时，卡片留着，事件里写原因。普通交办仍要本人确认。
- 对助手说“看一下这个交办的 CI”“再修一轮”“别盯了”，分别走 `code_ci` 的 status、fix、stop；成员看不到本人交办的 CI。

## 重启不打断正在跑的一轮（2026-11-28，docs/v2/kernel/restart-hold.md）

- 常驻服务器上让一次交办编码跑起来，等它进入一轮工具调用较多的编码，执行 `omem service restart`。编码 Agent 的进程号在重启前后不变（`agent_hosts` 的 `agent_pid`，或 `ps` 看 Agent 的父进程是宿主 `agent-host.js host …`），运行页先显示“接回重启前仍在运行的…”，没有新的一轮提示，这一轮做完后照常进入评审；Agent 在重启期间发出的 omem 工具调用在接回后成功，运行页没有“无效的运行令牌”。
- 同时有一个评审在跑几个并行的检查时重启：每个检查各接回自己的那一轮，没有检查从头再来。
- 停掉服务超过 `agents.restartHold.minutes`（可以先改成 1）再启动：宿主和 Agent 已经退出，运行按以前的做法在同一会话里接着做，提示里写着是重启打断的；数据目录 `agent-hosts/` 里没有留下套接字。
- 在 omem 停着时取消那次运行（或等它在别处结束）再启动：一分钟内宿主被停掉，`agent_hosts` 里没有它的记录。
- `agents.restartHold.enabled` 关掉后重启：新轮次直接启动，已经托管的一轮接回原宿主。
- 修改角色 AI、选型规则或耗尽原 AI 的额度，再接回托管轮次：后端与进程号不变，不重新发送提示（`test/kernel/agent/agent-host.test.ts`）。
- 走 API key 中转的 ACP 接回：旧客户端登记遗失后，仍经宿主地址调用原中转，原令牌通过校验，上游收到密钥。出网代理中的响应流跨过断开，后续请求由新 omem 判定（`test/kernel/agent/agent-host.test.ts`、`test/kernel/agent/sandbox/host-network.test.ts`）。
- 前台对话的一轮正在执行时重启：接回 `conversation` 槽，假 ACP 只收到一次提示，渠道收到完整结果；后台复用的下一轮开始时，宿主登记归属切到这次运行。
- 豆包 OpenAPI 在创建会话后、拿到回复 ID 后分别模拟重启：发送次数都为 1，接回时读取原请求或回复；未完成轮次的会话保留，断流与取消同时发生时由本轮处理错误（`test/adapters/backends/doubao/doubao-restart.test.ts`）。
- **豆包兜底接回（2026-12-06）**：非 ACP 主后端失败后，由豆包接手主回答、发出前复核或退回重写。用两个 App 模拟重启，恢复主后端并清空兜底配置：仍按原阶段槽读取已保存的回复 ID，消息只发一次，续聊会话记在豆包名下（`test/adapters/backends/doubao/doubao-restart.test.ts`）。
- 恢复查询使用普通 SQL 缩小候选，在 JavaScript 中比对保存的 JSON：`test/kernel/db/dialect/sql-inventory.test.ts` 通过。用两个 App 模拟豆包清理恢复，同一运行中待完成回复的会话保留，已完成与无关会话清理；运行结束后原待完成会话也可清理（`test/adapters/backends/doubao/doubao-restart.test.ts`）。
- 编码交办分别在计划完成、三个检查完成两个、负责人汇总中模拟重启：原计划不再运行，只运行剩余检查或汇总；已交检查的记录不变，同轮需求拆分沿用。变更仓库提交后重新定计划并检查（`test/loops/coding/review/review-restart.test.ts`、`test/loops/coding/code-loop.test.ts`）。
- 编码 Agent 检查前新建但未暂存的测试随本轮提交；`.review-tmp/` 在检查前后都排除。检查后新建的测试即使已暂存也留在工作区，收尾后暂存区不含它；已完成编码的恢复不再自动提交（`test/loops/coding/review/review-restart.test.ts`）。
- 通过带符号链接的家目录接回原工作树，分支与提交保持不变。另一个工作树确实检出了这条分支时，仍在游离 HEAD 上继续（`test/loops/coding/code-sync.test.ts`）。
- 编码助手的一轮正在执行时重启：保存的工作树、作用域不变，接回同一进程，只发一次提示；父轮取回原子运行结果，合并完成的助手不再次拣选（`test/loops/chat/helper-restart.test.ts`、`test/loops/coding/code-loop.test.ts` 的并行助手用例）。
- Wiki 初稿完成、核对中断后恢复：初稿只写一次，只接核对；一个批次核完第一页、第二页中断后，第一页不再核对（`test/context/wiki/wiki-restart.test.ts`）。抽检样本和修复批次保留，见 `test/context/sources/quality-audit-run.test.ts`。
- 对话回答恢复后再次进入同一运行：只收到一条最终回复；发出前复核保存的提示在重启后继续读，完成后不再复核（`test/kernel/agent/agent-host.test.ts`、`test/loops/chat/answer-restart.test.ts`）。
- 群里点名 `/claude` 问一个要跑一阵命令的问题，Agent 正在调工具时重启服务：群里不出现“（Agent 没有给出文字回答）”，重启后这一轮在同一会话里接着做并补发回复。替身按 `cancelled` 自己结束一轮时运行报失败、不交出已说的半截话（`test/kernel/agent/acp/stall.test.ts`）。
- 一启动就退出的后端（成员沙箱挂载失败、命令没登录）经宿主跑时，运行的错误里有它打在 stderr 上的原因（“不能隔离成员的运行：…”“需要登录…”），不是“Agent 进程退出（1）”或 10 秒没有活动（2026-11-28 修：宿主在 omem 第一次连上前收下 stderr 和退出码，`test/kernel/agent/agent-host.test.ts`）。
- 向量上百万条的库上有几条交办和跟进在跑时重启：检索进程还在装载向量的那几分钟里，接回的各轮都不以“检索通道超时”或“检索进程通信失败”失败；日志里可以有“挑经验时没查到问法向量”，这些轮照常接着跑（2026-12-05 修，`test/context/memory/memory-recall-scope.test.ts`；真实大库上还没验）。

### Linux 本人沙箱

`test/kernel/agent/sandbox/hosted-sandbox.test.ts` 在本机 Linux 使用临时 HOME 和 store，以两个 App 实例模拟 omem 断线和恢复。三条用例都使用真实的 bubblewrap、HOME overlay 和 FUSE 挂载，全部通过。

断线前核对层的 `run/pid` 读到宿主 PID，并从 `/proc/self/mountinfo` 确认视图已挂载。让同一交办的另一轮先保存一个文件。新 App 扫描时应保留活宿主的层和挂载；原 Agent 仍能从视图读取资料，写入自己的 HOME 层，第一次打开的产物由新 App 核对权限。

| 场景 | 操作与预期 |
| --- | --- |
| 接回后退出 | 接回后宿主 PID、Agent PID 各自不变。让 Agent 正常退出。同一交办下一轮能读到本轮从视图复制的内容，运行的 `status` 事件里有并发 HOME 合并提示。 |
| 断线期间退出 | 不接回，直接让 Agent 正常退出。宿主合回文件、卸载视图；新 App 扫描后，原运行有并发合并提示，同一交办下一轮读到本轮内容。 |
| 强杀宿主 | 对宿主执行 `kill -9 <宿主PID>`（用例发送 `SIGKILL`），等 PID 消失后扫描。视图应卸载，本轮临时层应删除；同一交办下一轮看不到被强杀轮次的修改，仍能读到另一轮已保存的文件。 |

三种场景结束后都检查：视图挂载点不再出现在挂载表中，托管沙箱目录和本轮层目录已删除，真实 HOME 中没有本轮复制的文件。

沙箱里的私有桌面（2026-12-16，研究试验放进本人沙箱时）：

- 自动：`own-sandbox-linux.test.ts` 的“用户运行目录换成本轮私有的”（外面运行目录里的套接字看不到，目录可写、0700，写的东西不回到外面）；`command-gate.test.ts` 的“沙箱里的 aad”（bubblewrap 私有 `/tmp` 里建 `X93` 套接字，`DISPLAY=:93` 当场运行，`:94` 照旧问 omem）；`command-mounts.test.ts` 的 aad 另挂一份。
- 真机：用 `ownRun(…, { kind: "study-trial" })` 的计划加垫片目录起 bubblewrap，在里面起 Xvfb、kwin_x11、Klipper、Kate、Chromium。裸 `aad apps` 列出私有桌面的应用（Kate、Klipper、Chromium），`DISPLAY=:10` 的 aad 交给 omem；在里面跑按 HOME 挑进程的清理脚本，只停了沙箱里的进程，宿主上 systemd、plasmashell、kwin_x11、Xorg 和 omem 的 PID 不变。

HOME 下有挂载点（2026-12-14，`test/kernel/agent/sandbox/sandbox-home.test.ts` 的“分开挂”用例，临时 HOME 下用 FUSE 挂一个驱动器目录和一个深一层的挂载点）：

- 先在没有挂载点时存一版层（写一个文件、删一个文件），再挂上两个挂载点开一轮：运行开头的说明列出挂载点和逐项分层的目录；读到上一版的文件，删掉的仍然不在；写 `~/.config/osdk/x`、`~/.cache/x`、新建 `~/.npm/x`、往 `~/.bashrc` 追加、经指向 `~/.config` 的链接写文件都成功；挂载点里能读、写报只读；超过 1 MiB 的已有文件写报只读；`~/.netrc` 仍是空的；`0700` 的目录在沙箱里还是 `0700`。真实 HOME 里没有这些改动。
- 在 HOME 下同时放入兼容矩阵生成的临时目录和相似名称的普通目录。分开挂载时跳过临时目录，普通目录仍可读。
- 同一会话下一轮（仍有挂载点）读到上一轮的全部改动；出网隔离的一轮看不到 HOME 里的套接字，写入照样进会话的层。卸下挂载点后整块挂的一轮读到分开挂时的全部改动。
- 真机：在有远程桌面驱动器目录的服务器上，数据目录放在 HOME 和 `/tmp` 之外，用新代码起两轮沙箱：第一轮写 `~/.config/osdk/`、`~/.cache/`、`~/.npm/`、`~/.local/` 和 HOME 根目录下的文件都成功，驱动器目录写报只读，真实 HOME 不变；第二轮读回第一轮写的内容。

## 长任务自动跟进（2026-11-28）

- 在临时数据目录配置跟进 AI，开一轮研究，提出一个范围内方向。原会话只收到一次可退出的提示，进度卡有目标原话和默认必问清单。检查方向、升档、小结的决定及理由。把一项加入必问清单，下一次遇到它时由本人决定。运行阶段设置 `done: confirm` 和 `confirm: supervisor`，分别在有跟进和已退出的研究上核对结果确认卡的答复人。
- 让研究在小结后选择“停在这一轮”并交完成报告。点“再来一轮”写入新目标，核对新任务书、预算和方向确认人，翻看上一份完成报告。选“不用跟进”后再开一轮，方向应由本人确认。
- 分别发起低于门槛、修改项恰达门槛、预计轮数恰达门槛以及来自需求或流程的交办，核对绑定与下一轮唤醒对象。让两个目录分别产生改动，两次叫醒间只列新增提交，范围外目录带标记。确认跑偏后，先停止当前编码轮再发调整。
- 用 `run_agent` 创建工作，检查工作结束后的协调轮使用任务书指定的 AI。分别关闭三类开关，其他类型继续按各自设置接入。成员使用自己的后端且缺少登录时，工作话题应出现登录提示，登录后原轮继续。
- 研究退出跟进后停在“下一轮”问题上，关掉 `longTasks.auto.studies`，在流程块点“交给跟进”。应新开一份跟进，原来发给本人的“下一轮”卡撤回，只剩问跟进的那一张；再点一次不会再开一份，流程块显示由哪个 AI 跟进。
- 跟进研究时，让跟进派一个普通运行补跑一个试验。运行结束后跟进调 `record_follow_trial`：研究记录里多一条“跟进补跑，运行 r…”的试验；这一轮的小结已写完（或这一轮选了不跑）时，小结重开，跑完后这条试验归进发现或用 same_as 并进已有发现。同一运行再记一次被拒。
- 跟进的交办写好方案、发卡等本人确认：进度卡出现“等你确认的方案”和方案链接；本人确认后这一段去掉。
- 跟进开起来一天以后、它跟的活累计只跑了一两个小时时，跟进还能续交办和开研究的下一轮；进度卡写“工作用时 x / 8 小时”，按运行时长算。研究的修复交办停在轮数预算后，定时检查会叫醒跟进，它用 `continue_code_run` 续上。
- 研究小结记下新发现后，跟进被叫醒，在提示里看到待判定的条数；它判定的发现在研究页写“跟进判定：…”，认可的缺陷和缺口进修改队列（研究范围要允许改代码），带了 `ai` 时研究范围的改代码 AI 换掉。跟进动别的研究、改标题正文或标已改好都被拒。
- 跟进的交办评审通过、发了“交办完成”卡：进度卡出现“等你确认推送的交付”，跟进的提问卡把它们列在一问里；选第一个选项后这些卡都被答成“确认并推送”、分支推到 origin，本人补充里写“已确认推送：…”；选“先不推”时卡片原样留着。
- 在原会话发“别跟了”，或点击飞书、网页的“不用跟进”。核对后续编码结果回到原助手，研究关卡发给本人。让达标交办停在评审计划确认卡或等修改项答复，等编码、评审和交接运行都结束后连续重启两次。符合条件的在办工作只挂一次，原会话只收到一条接管提示。已结束的工作和已退出的来源保持原状。

## 长任务的命令和助手入口（2026-11-27）

- 在普通会话发 `/跟进 后端 模型 强度 任务`。回复带任务编号与工作会话；目标保留分行，指定的 AI 只用于这件任务。在工作话题发 `/跟进` 得到同一编号。创建时用 `/强` 加换行后的英文目标，更换跟进的 AI 时用后端别名或组名，检查任务保存的具体 AI。输入未知型号或匹配多个型号的简称时，回复给出候选，任务与原 AI 保持原状。
- 在话题暂停、继续、加 3 小时、换 AI，再结束。每步读回任务状态；在普通会话发控制命令应提示回到工作话题。
- 在飞书群 @ 机器人创建长任务。确认任务书并收到进度卡后，由发起人在工作话题直接发消息，以下步骤都不带 @。
  - 分别发送带换行和缩进的补充，以及以 `/api/long-tasks` 开头的接口说明。配置了 `claude` 后端时，再发 `/claude/settings.json 先保留这个配置文件`。任务书应逐字追加，正在等待五分钟合批的助手应立即可运行。发 `/跟进` 查到同一任务编号。
  - 换群、话题、接收机器人或发言人后，发送补充和暂停命令。任务补充和进度卡都应保持原值。临时撤回发起人的空间写权，暂停命令应提示没有权限。
  - 恢复写权后发 `/跟进 暂停`，原卡应显示“已暂停”和“继续”。用 HTTP 恢复，再点卡片暂停，每步只更新原卡一次。
  - 依次发 `/跟进 继续`、`/跟进 加 3 小时`、`/跟进 换 后端 模型 强度`，核对任务恢复、预算增加三小时、跟进的 AI 切换。发 `/跟进 结束`，原卡应显示“已结束”并收起操作按钮。
- 在工作话题没有向机器人提问的情况下，紧跟上述暂停命令发一张图片，紧跟结束命令发一个文件。两份附件都能在群消息记录里读到，任务补充和助手问答运行数都应保持原值。
- 请助手开任务，再在其他会话用编号转达补充和查状态。补充保留原话；可读范围外的任务不能查询，其他人的任务和只读空间不能追加补充。
- 用 `/跟进 codex 模型名 effort=medium 任务` 启动，确认任务书后交办两个修改项。核对事项时间线与工作话题的同一张进度卡。交办结束和修改项完成在五分钟内合为一轮，最后一张卡应显示 2/2；每轮报告都能从运行中读回。
- 让编码交办和工作 Agent 共用一轮预算。任一方用完这一轮后，另一方以及收到迟到答复的工作者都必须等加预算。
- 在工作者运行时点进度卡“暂停”，让工作者提问后结束。点原卡“继续”，同一任务的第一轮跟进应收到一次问题原文和编号，并看到工作者已结束。助手按该编号答复后，原问题应显示已回答。需要本人决定的问题由助手汇总，处理后才能报完成。
- 同一修改项经助手两次要求重做后，让本人在汇总卡上选择新的做法。修改项回到待做，本人的决定与任务补充都保留该选择。有剩余工作轮次时继续，预算用完时保留决定并等待加预算。
- 在临时仓库的任务书里写两个相对文件路径。修改其中的文件应按正常进度合批；改到范围外、尝试三次、被回退、连续跟进修复超过两层、超时或评审项缺少目标时，下一轮跟进应先看到信号原文。

## 本人的阶段不用回来点完成（2026-11-26）

- 启动无完成信号的本人阶段：进入进行中，只出一条不急的事项进展，不创建提问。网页仍可写说明和完成或跳过；旧完成卡仍能回答，显式确认照常。
- 本人在未挂接的会话里说清项目 A 已复测。假决策过门槛后只核对这段，重读原话带引用和时间完成；缺依据时仍在进行中。
- 时间窗结束或事项到期后首次排定向核对；不与同事项重复排。有预计时间时按它再查，按原间隔和每日上限退避；计划已经过去至少一小时且查不到时只在进展问一次。
- 跳过项目 A 的两段验收，下游上线仍等推送。模拟旧规则提前进入上线：没动作的收回到未开始并撤卡，有本人或承担者动作或有运行的保留。

本节取代下文“本人阶段是否发卡”对普通本人阶段的旧验收；信号阶段和显式关卡仍按原验收。

## 新事实触发卡点复核（2026-11-25）

- 用假决策模型，给项目 A 的阻塞阶段加入几条变化和材料。在三分钟内合成一批，判断请求只带卡点和一行摘要。命中后六小时内仍可启动定向核对。运行页和事项时间线记录判断、核对及结论。
- 同一批含两个卡点，逐个判断。设“是”的概率低于 0.7，两次扫同一批仍只调用一次。新阶段刚卡住时，可用它进入卡点前十五分钟的已有事实判断一次。
- 改变卡点后恢复起始间隔。无变化时下一次翻倍，最高六小时。临近截止或本人当天有动作时从二十分钟起步。四次后，当天只走巡检。
- 关闭决策模型或让假客户端报错，有新交付且符合旧条件时仍按六小时规则排；无卡点不做判断。运行 `pnpm exec vitest run test/loops/flows/flow-blocker-review.test.ts test/loops/flows/flow-reconcile.test.ts`。

## 流程旧卡与交付核对（2026-11-25）

- 旧确认卡已有补充依据时，再次核对进展，卡片正文与依据栏都只保留最新一份。原来的“确认已做完”按钮仍能用。

- 重开编码：撤回下游已经挂着的开始卡，时间线写明撤回原因；编码再做完才按原规则判定。本人等推送的阶段不出开始卡，远端已有当前交付时直接完成。
- 把返工交给正在编码的轮次：不需要再起一轮；评审通过且新修改都有结果才完成，未通过或还有未处理的项时写清原因。重开前已结束的交办不能交差。
- 编码评审通过、推送或阶段完成后，有久等关卡或阻塞才提前安排核对进展；六小时内不连排，没有新交付不重复排。证据足以说明产出已交付时补记并撤卡，不替本人决定。当日本人有动作时顺延提醒。用 `pnpm exec vitest run test/loops/flows/flows.test.ts test/loops/flows/flow-signals.test.ts test/loops/flows/flow-reconcile.test.ts` 核对。

## 核对进展后结束流程、草稿与返工（2026-11-25）

- 循环进入第 2 轮，在有阶段关卡、核对后建议的下一步和排队运行时提交带行引用的 `finish`。不再开一轮；撤回卡片、取消阶段运行；只收一条不急的收口通知：飞书里是流程进展卡，没有“已处理 / 忽略”，依据的“看原文”是可点的链接。无依据、越界行号或未重读的对象拒绝；`close_item: true` 才完成事项。
- 用假机器人核对关联群：只看不回也能点“把草稿发到群里”，另外可点“我已处理”“先不处理”；机器人不在群时说明原因、不出发送按钮；有自动回复授权时仍直接发。
- 自动上限已到时，带依据重开曾获本人允许开始的助手阶段：不问开始、不增加计数，新阶段仍受上限约束。显式 `gate: confirm` 保留。下游助手运行停下并待复核，之前的运行不能交新结果；下游本人阶段只标待复核，不问是否停下。此项替代下文“停下 / 继续做”的旧验收。
- 个人事项挂项目 A 的仓库：阶段运行可在有写权限的仓库发起并读取交办，没权限的仓库不进范围。重开编码后，只有新建或续轮的交办能完成阶段；只有旧结果时显示卡住原因。

## 流程进展核对与一次性清单（2026-11-25）

- 给项目 A 的事项开流程，不加新材料，阶段未停满六小时：巡检不安排核对进展。追加关联群消息、挂一份新材料或记一条事项变化后再巡检：同事项只排一次，距上次不到六小时不再排；上下文跟进用完当日份额时等明天。
- 用假对象和群消息模拟复测通过。普通阶段交带依据的结果后推进；等开始或验收确认的阶段保留原卡片和选项、卡片显示新依据。只有事项本人点了才能走。
- 模拟复测要本人登录，或找小王补记录。核对后仍然卡住时，工作页的“需要你处理”有一步动作或消息草稿；阶段状态变了旧卡片撤回。原有提醒带最近结论和最小一步。
- 从助手工具传内联清单：前置阶段不存在或重复 id 时拒绝；只读段直接开始，外部写入段仍等确认。流程走完前模板库不变；回顾建议留模板，主人选择“存成模板”才写共享定义。
- 自动验证：`pnpm exec vitest run test/loops/flows/flow-reconcile.test.ts test/threads.test.ts test/kernel/tools/tool-help.test.ts`。不调用真实账号或模型。

## 快速通道：预查、帮你回复、按需深查（2026-11-25，docs/v2/loops/first-look.md）

- 用 `PUT /api/probes/账号状态` 存一个 node 预查（`match` 取消息里的 UID），`POST /api/probes/账号状态/try` 带一句“UID 42 打不开”：返回 `matched: true`、捕获组和输出、耗时；换成不带 UID 的句子返回 `matched: false` 且没有新的 `probe` 运行。用成员登录调这几个接口得 403，`GET /api/probes` 不含代码。
- 让主助手在一次对话里提议预查（`propose_probe`）：本人私聊收到带完整代码的卡片；点“保存”后预查库里有它（`via: proposal`）；另提一个点“不要”，再提同名的被拒绝。
- 规则：值班群消息带 UID 时交给主助手，打开“帮你回复”、选这个预查、第一条发到群里、回复方式“直接回复”。群里发“UID 42 打不开”，几十秒内机器人在消息下回复快模型的结论；运行页这次 `first-look` 运行的 `output.stages` 有预查、帮你回复、决策复核（或“没有决策模型”）、第一条去处和各层耗时，下面挂着 `probe` 运行，没有深查。
- 同一条规则回复方式改成“先确认”：第一条变成群里只有本人看得到的卡片（本人不在群或发不出时改私聊），“发给大家”把结论以机器人身份回复到消息下，“不用了”收起。
- 让快模型答不完（问一个要查日志的问题）：第一条写已经知道的和还在查什么，带“不用查了”；深查运行的任务里有预查输出和快模型的结论，结论发到第一条去的地方；在深查跑完前点“不用查了”，深查运行被停下。
- 把快模型换成一个很慢的后端（或断网）：90 秒后按“要接着查”处理，第一条只给本人看，深查照常。
- 同一条规则先预查再交给 Agent。排队期间，依次送入两个不同的编号和一条不匹配的消息。分别回复时两份结果跟在各自事件下，追加到进行中的会话时也一样，第三条没有预查结果。见 `rule-merge.test.ts`。
- 规则里放 `{"type":"probe","name":"账号状态"}` 再放“通知本人”：通知正文里有预查输出（在代码块里，HTML 原样显示）。
- 不用处理：规则或关注打开“帮你回复”后，群里有人拉人进群，或机器人发“请值班人补充关单字段”的提醒，帮你回复的运行结果是 `quiet`，`stages.first.to` 为 `none`，本人收不到卡片，也没有深查；关注的这一批里拿走这条，关注的对话里有“帮你回复看过这几条，不用处理”。群里只有本人看得到的卡片顶部 @ 本人，点“发给大家”或“不用了”后换上的卡片仍 @ 本人。
- 关注：打开“帮你回复”，批处理间隔 10 分钟。群里连发两条，20 秒后出现一个 `first-look` 运行，看的是这两条；答完后这一批被取消，关注的对话里有“帮你回复已经答了这几条”；要接着查时这一批马上跑，任务里有“帮你回复看了这几条”。关掉后照旧 10 分钟一批。
- 以上流程用 `test/loops/rules/first-look.test.ts`（真实 ACP + MCP 路径的假 Agent、假飞书客户端）覆盖；真实模型和飞书上没跑过。
- 网页：规则页“预查”页签新建一个预查，贴一条示例消息点“试跑”（不保存），看到匹配到的值、输出、退出码和用时；保存后列表里有它，删除先弹确认。规则的“交给 Agent”打开“帮你回复”、选预查、第一条选“群里只有我看得到”，动作标题写出这三项；加一个“预查”动作选同一个预查。设置 → 代你回复 → 快速通道 改第一条默认去处，规则里“按设置（…）”跟着变；“帮你回复用的 AI”写出实际的后端和模型，链到 Agent 页的“帮你回复”角色。运行页的 `first-look` 运行有“各层用了多久、结果如何”，预查名链到它的 `probe` 运行。
- 网页验证记录（2026-11-25）：在截图脚本的虚构数据上看了预查库、带帮你回复的规则、帮你回复的运行、快速通道卡片，1440 和 390 宽度没有横向溢出；试跑和保存只在测试数据目录里点过，没在真实服务上跑。
- 规则的 `answered` 或 `owner` 第一条改发私聊或群里仅本人可见，只有本人能点“接着查”，并发点击只起一次。卡片注明谁在何时要求继续，显示“不用查了”。深查用规则动作的 AI，携带结论、依据和待查点，结果回原处。运行页深查阶段和每条消息的处理记录能看到交接。公开发到群里的第一条没有“接着查”。
- `firstLook.rulePerDay` 默认 30。改成 1 后，`GET /api/first-look/options` 的 `rulePerDay` 为 1。当天同一规则帮你回复一次后点“接着查”，提示上限为 1 次。再触发时直接交给 Agent。
- `rules.aiPerHour` 默认 60。改成 1 后，先让同一条规则请模型判断一次，再触发一次延时判断。等待结束时若仍在同一小时内，跳过这次判断。下个整点可以再判。两种上限都拒绝负数和小数。
- 关注答完、原批取消后点“接着查”：没有待跑批次就另起一批，沿用原处理者与群回复档，单独把结论送回第一条去处。规则或关注到达当天上限时不排新运行，提示原因，卡片还能再用。
- 关注的帮你回复判成“要接着查”、第一条发到群里只有本人看得到的卡片：这一批跑完后，同一个群里再出现一张只有本人看得到的“深查结论”卡片，内容是这一批的结论；这一批自己已经在群里回复、发了草稿卡片或私下通知了本人的，不再多发这张卡。用豆包云端跑、提示超过六万字时，运行的上下文里附件是“工作说明.md”，这一轮的任务在消息正文里，回答直接做事，不是复述附件再问先做哪件。
- 帮你回复只给本人的卡片底部有输入框。答完的卡片写“只看 12 月以后的”点“接着查”：起一轮深查，运行任务里有这句话和帮你回复查到的；卡片注明谁写了什么，输入框还在。还在查的卡片按钮是“补充给它”：写一句提交，提示“已补充给正在查的这一轮”，那一轮下一步的运行事件里有“收到本人补充的方向”；空着提交会提示先写方向。之后在这个话题里 @ 机器人，运行事件有“带上帮你回复之前在这里查到的”，回答不从头重查预查已经给出的账号信息。
- 把帮你回复的快模型换成很慢的后端：90 秒后不出现“还在查”的空卡片；深查运行的任务里有“帮你回复（快模型）没有结论”和它查过的工具与返回，深查交的结论是本人看到的第一张卡片。群里发“收到”“权限给你了”这类确认，帮你回复交 `quiet`、不发卡片；请本人给配置、给权限的交 `owner`；要接着查而还没查实任何东西的，不发第一条。
- 让快模型交一段超过 120 字、有句号或分号的单行结论：卡片正文只见第一句，其余点“展开”；有换行或是要点则不重排。“发给大家”只发回复本身，不带依据。卡片上“背景和依据”折叠在触发的那句话下面，写成一整段的按句拆成一行一条，分隔线下才是回复。
- 关注的每天次数（2026-11-28）：关注设成每天 1 次、打开帮你回复。第一条消息在帮你回复开始前群里已经有了回复，它让开（`skipped`）；第二条照常看完。之后普通消息不再排帮你回复，@ 本人的仍然排。运行页里让开的那条不占次数。
- 连发：关注打开帮你回复，帮你回复看第一条时群里又来一条。第一条答完后，这一批还剩的那条不马上跑，等第二次帮你回复先开始；第二次也答完后这一批取消。
- 把 `mentions.firstLook` 设为 `true`，分诊决定要查时，帮你回复默认跳过预查，提醒卡没有“接着查”。改成 `{ "probes": ["查单号"], "canContinue": true }` 后，运行记录显示先跑了“查单号”。本人点“接着查”，分诊选的处理者收到已有结论和补查方向。
- 有人找你的“先帮你回复”：在 设置 → 代你回复 → 有人找你 打开，“替你回复对方”的群里设成自动。没有关注的群里有人 @ 本人问一个看材料就能答的问题：几分钟后（等待时间加分诊加不到 90 秒）收到“小王 在「项目 A 讨论群」找你：…”的提醒，下面附着拟好的回复，没有自动发出，点发送才回；运行页有一个 `first-look` 运行，有人找你那次运行的摘要写“先交给帮你回复”。问一个要查日志的问题：没有提醒，紧接着起主助手的处理，任务里有“帮你回复已经看过的”，处理按“自动”照常回复。对方只回“好的收到”：没有提醒，处理记录写“帮你回复：不用告诉本人”。关掉开关后回到分诊后直接交给主助手。

## 工作时间口径与公开节假日（2026-11-29）

定向验证在 `test/kernel/runs/work-hours.test.ts`，网络以请求桩返回，不连真实来源。

| 点 | 步骤 | 期望 |
| --- | --- | --- |
| work-hours-1 | 读取默认配置；保存改名；填无效时间、日期、时区、重复编号、超长列表 | duty / natural 独立；保留其他进程改的设置；严格校验拒绝错误 |
| work-hours-2 | 周五 10:00–21:00；周五 17:00 到周一 15:00；重叠 hours / breaks | 分别 8 小时、6 小时；重叠只算、扣一次，逐日列午休和晚饭 |
| work-hours-3 | holiday-cn 放假和调休、list、ICS 跨年全天事件和定时事件、Nager 样例 | 放假扣除、调休上班；ICS 结束日排他，只计全天事件 |
| work-hours-4 | 订阅放假日设 remove、调休日设 add；同一天 add + remove | 手动覆盖来源，同日 remove 优先；年度明细标 manual:add / manual:remove |
| work-hours-5 | 成功抓两年后网络失败，再成功返回空表；首次失败；并发刷新 | 保留旧值、失败原因和时间；成功清空旧年、作废缓存；首次失败标 missingSources 并按星期算；同来源同年只请求一次 |
| work-hours-6 | America/New_York 的三月、十一月切换，单独选跳过、重复小时 | 自然日分别 23 / 25 小时；跳过小时 0、重复小时 2；不改进程 TZ |
| work-hours-7 | 同口径 200 次计算，再改设置；跨年、零跨度、倒序、缺口径、401 天 | 该年节假日表只查一次，设置或刷新作废；零为零，其余边界拒绝 |
| work-hours-8 | 本人、只有助手设置读取能力的成员、普通成员调五个 API；从 settings 改 workHours | 本人能存和刷新；读取能力可读、预览；普通成员 403；settings 修改仍仅本人 |
| work-hours-9 | 查看默认定时任务；代理环境与 NO_PROXY；超 2 MB 或错误格式 | 每天宿主时区 01:00 刷新，默认开；沿用 HTTP(S) 代理、不失败改直连；超限拒绝保留旧值 |

## 持续跟进接快速通道

- 给一条持续跟进的规则开“帮你回复”和一条预查，用群消息开新的一次：帮你回复读到说明、一句话描述和预查输出；第一条按设置发送，即使答完，首轮仍带预查输出和结论开始跟进。再发一个并入信号：预查输出随事件进入会话，没有第二次先看。
- 持续跟进首张卡片默认没有“接着查”。把 `firstLook.situationCanContinue` 设为 `true`，在仅本人可见的卡片上写方向并提交。原来这一回的会话收到补查方向，跟进次数保持不变。
- 同一条持续跟进的规则：同事在值班群里 @所有人 提问，本人在规则命中前已经在群里回了一句（或 @ 机器人让它查）。帮你回复的运行写“这几条之后本人已经在群里回了”，没有调用快模型，群里不弹只有本人看得到的卡片；首轮跟进照常开始，读到本人已经在管、不重复本人的话。
- 手工开一次，设第一条发群内独享卡并让快模型超时：只私聊本人，首轮仍开始；用尽这条规则的每日份额后再开，只跳过先看。假 ACP 和假飞书客户端见 `test/loops/situations/situations.test.ts`。

## 持续跟进信号去重合批与有人找你按事件等（2026-12-03）

- **@ 机器人只处理一次**：持续跟进绑定的群里，已登记的同事 @ 机器人提问。分别让采集先读到、让机器人先收到：每次只有机器人当场回答（或绑定群的提问路径）开一轮，持续跟进的会话里没有这条信号，消息处理记录写着“让给当场回答”。访客关闭时没登记的人 @ 机器人、别的应用 @ 机器人，仍作为信号进持续跟进。
- **连续闲聊攒成一轮**：持续跟进的一轮正在跑时，群里连发五六条闲聊：运行列表只多一个等待中的运行，没有“已取消、并入”的运行；当前一轮结束后它把这几条一起看。期间本人在群里说一句，照旧并进正在跑的一轮。没命中任何预查的信号，正文里没有“预查结果”一段。
- **有人找你不空转**：同事 @ 本人时这几行的整理正在跑：运行列表只有一条 mention 运行在排队，整理结束后马上分诊；整理一直不结束时，从第一次等起满 3 分钟就按原消息分诊。

## 成员 AI 选型、飞书登录与恢复（2026-11-25）

- 配置 own、shared 两项，login 用默认 meanwhile。成员未登录时收到一次官方授权卡，本轮立即用 shared；同一天再次请求不重复发卡，未登记 aiLoginWait。没有飞书身份的成员改收账号页通知。让登录链接迟迟不返回，本轮仍可启动备用后端。
- 将 own 项设为需要贴回授权码的后端，不提供插件登录方式或凭据。meanwhile 下应每天只收到一次指向“我的 AI 账号”的通知，不启动后端登录、不发授权卡，本轮继续使用 shared。切到 wait 后从账号页登录，原运行保留等待与恢复。见 `test/kernel/agent/accounts/member-ai.test.ts` 的贴码登录用例。
- 完成 own 项授权后发下一条消息：即使本人额度充足，也使用成员自己的登录。本人额度耗尽不影响它；成员自己的额度到避让线时跳过。
- 配置 owner 项并写模型、强度。本人对应窗口已知且低于避让线时借用；到避让线、耗尽、窗口未知时跳过。最近读取失败即使还留有充足的旧窗口，也跳过借用。逐后端设 own / own-or-other、严格隔离或关闭出借时，也跳过本人账号。单独把登录策略设为 own，验证同一类后端的共享 API Key 仍能按 shared 使用。
- 用类别 use / deny、停用、无空位和故障分别排除顺序中的候选。核对事件写明原因，故障切换不跑到顺序外。本人、访客沿用原规则。
- 成员在共享会话用 `switch_run_ai` 换 AI，检查 `memberAi` 只改他的条目。重排前再改会话选择，这一轮仍用 `input.ai`。明确要求以后默认用时才保存个人默认，清掉他在本会话的旧固定项，新会话也用新默认。
- 成员指定的后端离线或运行中失败，允许回退时按成员顺序重试，保留账号来源、模型和强度。成员和本人都登录过同一后端时，把 own 放在 owner 前面，点名后端也应先用成员账号。即使本人额度用完，成员也不会收到额度提示，运行记录按实际的选择原因写。设为只能用自己的账号、严格隔离或关闭借用时也一样。
- 设为只能用自己的账号，成员未登录，且无法发授权卡。若原运行已结束，站内通知应说明去哪里登录、登录后重发请求，不提别人的额度。
- 本人用 GET/PUT /api/agent-accounts/members 读写完整 order / login，再经整页设置读回、替换和清空。成员即使有设置编辑权，专用接口和整页写入都返回 403；无效用途和登录策略返回 400。
- 成员调用 list_ai_backends：memberAccount 显示“你自己登录了”或“没登录（会先用别的）”；order 中 owner 项标为“借本人的（额度充足时）”，带配置的模型和强度。wait 显示等待授权。本人调用保留原输出。
- 保持 members.order 为空，用假 ACP 设一个额度窗口。成员已经登录时，额度充足的运行仍按出借设置借本人账号。将窗口调到避让阈值以上，在同一飞书会话发下一条消息。运行使用成员沙箱。飞书提示用本人的显示名说明切换原因，没设名字时用飞书名，不出现“本人”或具体用量。见 `test/kernel/agent/accounts/member-login-order.test.ts`。
- members.order 里的后端都用不了（成员没登录、本人额度用完、共享后端没空位），本人另有额度充足的 AI：成员在群里 @ 机器人，这一轮改用本人那个 AI 回答，运行状态写明“成员 AI 顺序里的都用不了，改用 …”。所有 AI 都用不了时，群里提示没有可用的 AI，不出现个人额度和账号细节，本人收到一条带运行 id 的通知写明原因。
- 群聊和成员私聊分别模拟限流、模型受限、授权失效、工具卡住和模型拒答。核对回复能说明原因，不带错误原文里的路径、网址和凭据。远端任务结果未知时先查进度，不提示重发。无法判断原因的仍用通用提示。见 `test/kernel/channels/channel-failure.test.ts`。
- 同一后端配两个模型。成员在私聊提问，自己没登录，借来的账号报额度用完。确认登录卡只发一次，运行记录能查到发卡结果。私聊说明备用 AI 用量已达上限，提示到“我的 AI 账号”登录后重发，不带账号归属、具体用量或授权码。本人收到的通知里，没登录和额度用完各写一次。关掉该后端的提醒再提问，私聊不再提示登录。
- 成员没登录 Claude Code，本人设置里它是“只能用自己的”：成员在私聊问一句，收到一次“请登录 Claude Code”，回答由顺序里的下一项给出。当晚的“复核材料标注”和一轮对话后的沉淀写作同样落到别的后端，成员收不到任何登录提醒，运行事件里也没有“已发起授权提醒”。
- 设置 → 成员 → 成员的 AI 账号，把 Codex 的“提醒登录”关掉：成员的对话借用本人 Codex 后，不再收到“用你自己的 Codex 账号”；TraeX 开着的照旧每天最多一次。
- 成员发起的沉淀写完页面后进入核对：核对这一步按成员 AI 顺序选后端（顺序里第一项可用就用它），不落到顺序外的角色默认；运行里写“用 <顺序第一项>：按成员 AI 顺序选择”。
- 将 members.login 设为 wait，本人额度设为用尽，清除成员登录。在飞书群话题里发请求。话题收到等待提示，同群仅发起成员收到官方设备码卡片，模型尚未启动。另一成员登录无法唤醒该运行。完成插件供给后，原运行编号与任务保持一致，在原话题回结果。等待中恢复本人额度时仍用成员登录接着做。
- 私聊触发只能扫码的登录。卡片包含上传后的 PNG，登录完成自动继续。让授权到期应在原处提醒并结束等待。
- 发 `/claudeopus5.5high`，核对与分词写法选中的模型和强度相同。发 `/codex astra xhigh 帮我整理`，核对这一轮使用选中的版本，下一轮不带命令也继续用它、接着同一个 Agent 会话，`/ai off` 后回到自动选择。只写模型名的 `/opus`、`/opus5.5 high 问题` 选中带这个模型的后端（对话角色自己的后端优先）；`/topic`、`/跟进` 后面的英文任务不会被当成模型名。用 `/topic codex astra xhigh 整理方案` 核对新话题的后续消息继续用 Codex。
- 命令连写（2026-12-11）：在飞书群主界面发 `/opus5.5 /topic`，开出新话题、话题里用这个 AI，只回一条回执；`/opus5.5 /topic 帮我看下退款超时` 和 `/topic /opus5.5 帮我看下退款超时` 结果相同（新话题、这个 AI、问题是后面那句）；网页发 `/new /opus5.5 问题` 开新会话用这个 AI。`/opus5.5 讲一下 /topic 命令怎么用` 不开话题；`/status /topic` 只回状态；`/topic /tmp/a.txt 打不开` 的任务原样带路径。`/space 不存在 /new 帮我看下` 开了新会话、回执写明 `/space` 没生效、问题没交给 AI；`/new /topic 问题` 两个都不执行。访客发的连写里有选 AI 或 `/topic` 时整条当普通文字。自动测试 `test/kernel/agent/commands/command-chain.test.ts`，真实飞书待验。
- 给对话排除一个后端。本人临时点名仍能运行，记录写明越过哪条规则；本人保存默认、成员临时点名和成员保存默认时显示冲突。解析与权限验证见 `test/kernel/agent/backends/ai-spec.test.ts`，点名后下一轮沿用并接着原会话见 `test/threads.test.ts`。
- 两个成员共用一个话题。只有设置过 `/agent 后端id` 或 `/model 模型名` 的成员受影响。用 `save` 保存后，新会话使用个人默认。本人和另一成员的设置各自独立。
- 在 **账号 → 个人 AI 设置** 保存偏好。用决策模型桩核对请求材料同时有成员偏好、本人的总体偏好和候选适用说明。上述流程使用 `test/kernel/agent/accounts/member-ai.test.ts` 的假后端与假飞书客户端。

## 规则以成员的身份运行（2026-11-25）

- 规则页“交给 Agent”里选“以谁的身份运行”：下拉里没有关联飞书或不能用助手的成员带着原因。选两位成员保存，规则的“发到”是一个飞书群时，机器人在那个群里 @ 他们发同意卡片；没有群时私聊他们。别人点卡片无效。
- 一人点“同意”、一人点“不同意”：本人收到两条通知，规则页分别显示“已同意”“没同意”，后者可以“再问一次”。
- 手动触发这条定时规则：运行里能看到“现在以小安的身份做”，研发平台的命令行用小安的登录跑（运行事件写着用谁的登录），没同意的那位在结果里写明跳过；最后换回本人。
- 小安在“账号”页“规则用你的身份”里点“撤回”：下次运行跳过他；运行中撤回，后面的命令不再用他的登录。
- 小安没有这个命令行的登录：命令不跑、也不用本人的登录替他跑，小安收到授权提醒。

- 规则调用 `act_as` 后，读一篇飞书文档、下载一份未采集的消息附件、写小安自己的表格。验证飞书个人调用用小安的连接，运行和审计有写入记录。用 `lark_send` 发结果，检查发件人为机器人。用 `lark_invite` 应提示先换回本人。
- 改一份共享表格，批准卡片只发给小安，卡片只能由他批准。本人以前批准过同一文件时仍须小安批准。等待时换回本人，再由小安批准，写入仍用小安的连接。若小安先撤回规则同意，写入失败。
- 断开小安的飞书连接再尝试读文档。应提示跳过并提醒他授权，本人的登录没有被调用。恢复连接后，以小安的身份开始爬取知识库，再重启宿主，继续使用小安的连接读取。

- 规则打开“任何同意过的成员”和“为这位成员做”，不列人。触发后 `act_as` 小林（用他的飞书 open_id）：小林在私聊里收到同意卡片，这次跳过他；规则页名单里出现小林“等他同意”。小林同意后再触发：运行里“现在以小林的身份做”，`list_spaces` 只列小林能看的空间，`notify` 的通知出现在小林那里而不是本人，要批准的命令卡片发给小林；换回本人后都恢复。同一规则不勾“为这位成员做”时，换成小林后空间和通知仍是本人的。
- 在双方都能读的项目 A 放两份材料，一份公开，一份只有本人能读。为小林做时，`scan`、`search` 和 `list_sources` 只列公开材料，`read_source` 直接填另一份的 ID 也读不到。小林设成“仅私下”的内容同样读不到。只借登录或切回本人后，原来仅本人能看的材料可以再读。
- 调用工具后立即切回本人。尚未完成的查询仍按双方权限筛选。再次为小林做，把小林移出项目 A，下一次查询不再返回这个项目的内容。
- 为小林做时，`who_can` 不返回小林看不到的持有人和申请链接。没有记录时不发起额外预检。个人录制、学习进度、研究记录和插件个人记录不可读，跨设备检索和取回材料在发请求前就被拒绝。
- 小林只能建个人技能时，为他做的运行不能新建或改团队技能，也不能改任一方的个人技能。双方都有管理权限时，只能改双方都能访问的团队技能。
- 插件工具在换成小林之后读 `ctx.runAs()`：`forMember` 为 true、`acting` 是小林、名单里有他的 open_id；`ctx.userId` 和 `ctx.settings()` 是小林的。标了 `members: true` 的插件工具小林在自己的会话里能调；他用 `PUT /api/plugins/:id/settings` 改的只是自己的值。

## 成员自己的远程浏览器（2026-11-25）

- 普通成员默认看不到“远程”。在“能做什么”里给他“用自己的远程浏览器”后，远程页只有浏览器（没有“桌面”、没有“复制这台机器上浏览器的登录”和“在电脑桌面上也显示”），能新建自己的长期资料。
- 成员在自己的浏览器里打开 `http://127.0.0.1:<omem 端口>`、`http://localhost:…`、本机局域网地址或解析到 127.0.0.1 的域名：直接被拒，说明“这个浏览器不能访问运行 omem 的这台机器上的地址”；页面里跳转、iframe、WebSocket 到这些地址也连不上。公司内网站点和外网正常打开。
- 本人普通的浏览器会话交给成员时只能选“只看”，选“可操作”提示要用“给成员用”的浏览器；勾“给成员用”打开的会话可以交给成员操作，同样访问不了本机地址。
- 成员的助手用 desktop-control 打开浏览器：远程页能看到这次运行的浏览器；它同样访问不了本机地址。
- `#/remote?profile=后台&url=https://…` 发给有这项能力的成员，打开就用他自己的“后台”资料开这个网址。
- 设置 → 成员 → 角色 新建全局角色时，有和“能做什么”同一套的十组权限；勾“用自己的远程浏览器”后，换成这个角色的成员就能开自己的浏览器。

## 文档采集的范围（2026-11-24）

- 成员登录页勾“群聊消息”和“飞书文档”：下面出现“读过的文档存进 omem”（默认勾）和“群聊记录存进 omem”（默认不勾）；只勾了文档的那项，授权回来后账号页“采集到 omem”里读过的文档开着、群聊关着，单聊不受影响。
- 账号页“读过的文档”关掉后，后台不再搜他最近打开的文档；打开后恢复。
- 成员默认“不读我的个人文档库”是开的：他个人文档库里打开过的页面不进 omem；贴一个知识库页面链接排除后，这一页和它下面的子页面都不再进来，从别的文档链过去的也不跟；贴文件夹链接排除后，文件夹（含子文件夹）里的文档不进来。已经存进来的还在。
- 本人在 设置 → 采集 → 飞书文档 看到“你最近打开的文档”：开关、天数、同样的排除；有设置权限的管理员看不到这张卡和“以你的身份写文档”，他自己的在账号页设。
- 本人聊天里出现被排除的文档链接时不读。

## 凭据登录在账号页问人；git 登录某个代码主机（2026-12-04）

- 插件调用 `show` 给出链接和验证码后立即返回。登录接口应返回这组链接和验证码，登录完成后账号页显示已登录。
- 成员在 账号 → 凭据 点 git 的登录：飞书私聊只收到一张指向账号页的卡片。页面给出公钥和代码主机的公钥页，粘贴进去后不用操作，页面自己变成已登录；也可以点“已添加”。插件登录要人填密码框时，填的值不出现在页面、通知、运行记录和日志里（`test/kernel/agent/credentials/credential-input.test.ts`）。
- 用 API 令牌调 `POST /api/credentials/:kind/login/input` 得到 403；别人的网页会话、答过的问题、过期的登录都得到 409。
- 成员的一轮里 `git status`、`git commit` 当场运行，`git push` 经执行器用他账号目录里的 git 登录跑。push 被代码主机拒绝认证时，宿主替他重新发起这份登录。本人写的 git 操作规则照常拦（`test/kernel/agent/credentials/credential-git.test.ts`）。
- 本人的 git 不受影响：本人没有这份登录，插件不写本人的 `~/.ssh` 和 `.gitconfig`。push 到别的主机失败，不会让这份登录过期。
- 真实成员、真实代码主机待验。

## 成员同意浏览器使用自己的登录（2026-12-26）

- 已登录的成员让助手打开使用统一登录的网页。首次收到一张私聊卡，确认网站和权限后点「同意并继续」。无需打开账号页，不用新建资料。再次打开同一份资料不重复询问。
- 没有登录时，支持提前签发链接的插件显示「同意并登录」。同一按钮打开官方页。只点链接、其他人操作、回调重放都不生效。本人同意且完成官方验证后，原卡更新，原对话只继续一次。
- 没有卡片时，从账号页查看同一份申请。刷新不等于同意。令牌和别人的会话不能代答。拒绝、过期、撤销或原运行取消后，不再自动继续。
- 用成员自己和借来的 AI 账号各试一次。只用发起人的登录。专用资料无法分享、出借、录制或复制。关掉授权时原登录保留，所有相关窗口关闭。重登或换号后需重新同意。
- 假飞书、模拟登录和真实浏览器的本地检查已过。真实飞书客户端跳转及站点额外验证待验。

## 凭据失效后发起登录、授权后接着做（2026-11-24）

- 本人在飞书里让助手查一个要用插件凭据命令的东西，而那份登录已失效：私聊收到一张“omem 正在为你登录 …”的卡片，点开直接是官方授权页；助手的回复说已发授权链接、授权后自动接着查，没有自己再发一张授权卡，也没有设唤醒轮询。在官方页面确认后不用说话，这段对话自己收到 `[授权]` 那一轮并给出结果（`test/kernel/agent/credentials/credential-owner-login.test.ts`）。
- 同一场景里这张登录卡片是黄色的。授权完成后它就地变成绿色的“… 已登录”；没来得及授权（设备码过期）或授权失败时，它就地改成“… 没有登录成功”，写明原因，原来的官方链接从飞书卡片和网页通知里都去掉，点开会重新发起登录。登录进行中有命令报过期，不另发“登录过期了”，登录完成后这次新登录也不会被标回过期（`test/kernel/agent/credentials/credential-owner-login.test.ts`）。
- 定时或规则的运行碰到同样的失效：只收到“… 登录过期了”的提醒，点开是账号页，那一行自动开始登录并显示官方链接；完成后变成“有效”。
- 命令报过过期以后、还没重新登录时：账号页那一行是“过期”，不再写“30 天后到期”；第二天的例行检查不把它改回有效。在本机命令行自己重新登录后，下一次检查改回有效，等着的对话接着做。
- 数据目录里的私有凭据插件实现 `ownerLogin`：用命令行自己的非阻塞设备码登录（开始一次、同一挑战轮询完成），不是官方域名的链接不发。真实授权一次待验。

## 运行页的每一步带参数（2026-11-24）

- 打开一次用了 `omem_call` 的运行，展开“过程”：那一步显示成它实际调用的工具（如“查事项”），旁边写“经 omem_call”；点开一步看到参数和输出末尾，参数是那个工具自己的参数，不是外层包装。完成事件不带参数时也保留开始时的参数。Codex（`mcp.omem.omem_call`，参数在 `arguments` 里）和 Claude Code（`Tool: omem/omem_call`）两种标题都认。
- 下一轮用 `read_run` 回看这次运行：步骤写成 `mcp.omem.omem_call → list_items：完成`（`test/kernel/runs/read-run-steps.test.ts`）。

## 本人的多个账号、Antigravity CLI 按人登录（2026-11-24）

- 设置 → 后端与模型 展开 Antigravity CLI，“这台机器的登录”下点“再加一个账号”：多出“Antigravity CLI · 账号 2”，点它的“登录”，打开链接登录另一个 Google 账号，把授权码或落地页网址贴回提交：显示已登录；原来那张卡的登录不变；两张卡的额度各读各的。“删除这个账号”后这一张消失，选了它的角色和候选一并去掉，`<数据目录>/logins/antigravity-2` 删除。`test/kernel/agent/accounts/login-slots.test.ts` 用假命令覆盖：目录、各自登录、第三个编号、按 source 分开的额度、删除时的引用和目录。真实 agy 只实测了“没有 D-Bus 时改存 `XDG_CONFIG_HOME`”和登录提示，完整登录要本人在网页上走一次。
- 成员在 账号 → 我的 AI 账号 登录 Antigravity CLI：链接、贴码与 Claude Code 相同；没真机验证。

## 命令垫片的循环兜底、同一程序的后端合并（2026-11-24）

- PATH 上有另一个数据目录的垫片目录且两边都拦同一命令：未命中规则的调用只执行真实程序一次。带 `OMEM_GATE_DEPTH=8` 调用受保护命令：退出码 126，提示“可能在循环启动”，不请求服务。同一运行以同样参数一分钟内请求第 61 次起被拒绝，运行里记一条状态。PATH 上在垫片之后有一个只跳过自己、`exec` 下一个同名程序的转发脚本（Linux）：调用只问服务一次，执行到再往后的真实程序，不报“循环启动”；转发脚本换成别的参数再调用同名命令时仍报“循环启动”。`test/kernel/agent/commands/command-gate.test.ts` 覆盖。
- 设置里保存 `antigravity-acp`（`/…/agy acp`，无环境变量）：后端列表只剩这一条，来源为 `antigravity`，额度能读；内置 `antigravity` 被引用、自带环境变量或程序在数据目录的 `agents/` 下时两条都在。`test/kernel/agent/acp/catalog.test.ts` 覆盖。
- 没有 session/delete 也没有归档命令的后端：清理失败一次即标为失败，不再重试。`test/kernel/agent/acp/acp-cleanup.test.ts` 覆盖。
- 事项页“在做的”展开流程：有产出和没有产出的任务行，状态与“看流程”右边对齐；1440 / 390 无横向溢出（常驻服务器的真实研究上看过，只读）。

## 从空目录构建 CLI（2026-11-24）

- 在干净的源码目录运行 `pnpm run build` 后，`test -x dist/src/cli.js` 和 `./dist/src/cli.js --version` 都成功。

## 机器人与豆包 CLI 的运行凭据（2026-11-23）

- 机器人读文档前由 SDK 获取租户令牌，CLI 环境只带该机器人的 App ID、品牌与租户令牌；继承的用户令牌、App Secret、认证代理和其他租户令牌来源不传入。令牌更新后下一次调用使用新值；密钥轮换后重建客户端；获取失败或空令牌时不启动 CLI。见 `test/adapters/channels/lark/lark-cli-auth.test.ts`。
- 模拟豆包共享后台使用旧地址与已失效令牌，并发两轮调用各自提示里的工具命令：只读到各自授权的空间，命令文字不包含令牌。结束及启动失败后，本轮凭据文件、提示文件和 stdin 文件均回收。见 `test/adapters/backends/doubao/doubao-cli.test.ts`。
- 真实豆包 CLI 用 `GPT 6.1 Sol / low / ask_risky` 连续运行两轮，只读临时库中的虚构空间，前轮结束即撤销工具令牌。两轮均经绑定命令调用成功，临时服务各记录一组调用开始与结束，分别返回本轮空间 ID；两次测试会话随后删除。机器人分支已通过假凭据与假 CLI 验证，真实文档读取未验。
- `VITEST_MAX_FORKS=8 VITEST_MIN_FORKS=1 pnpm run check` 全部通过：424 个测试文件，3197 项通过、2 项跳过，类型检查与构建通过。首次默认并发出现代理审批计时失败和 Vitest 工作进程上报超时；代理的 8 项测试单跑通过，降低并发后完整检查通过。

## 命令垫片的路径别名（2026-11-23）

- 数据目录经符号链接访问，PATH 中的 guarded 目录使用另一条路径：未命中规则的命令只执行真实程序一次，不递归启动垫片。
- PATH 的其他目录里用符号链接指向同名垫片：跳过该文件，继续查找真实程序。命中拒绝或审批规则时仍走原权限检查。
- `test/kernel/agent/commands/command-gate.test.ts` 的 15 项测试通过；命令垫片、凭据代跑及操作规则的 7 个关联测试文件共 44 项通过；类型检查与构建通过；真实命令经运行垫片查询版本正常结束。完整测试集合未跑完，不作为全量通过记录。

## 设置 → 空间的紧凑树、运行页按后端或模型筛选（2026-11-22）

- 打开 设置 → 空间（不带 `?space=`）：右边直接是上次在这页打开的空间；第一次来是当前空间。左边每个空间一行，业务空间右侧是仓库数，点左边的箭头展开 / 收起它的仓库，刷新后展开状态还在；点一个仓库，它所属的业务空间自动展开。筛选框输入仓库名或目录名，它和所属业务空间都显示；悬停一行看到说明和目录。右边标题下写说明和材料 / 页 / 仓库数，仓库写“属于 某业务”。改了名称不保存点“还原”，改动丢掉；点 ＋ 再取消，回到原来的空间。1440 / 390 无横向溢出。2026-11-22：在常驻服务器的真实空间清单上看过（只读），本机演示数据上走过。
- 一次交办改了两个仓库：分支面板的确认区有“推送 □仓库 A □仓库 B”，默认都勾；只勾 A 时按钮旁写“只推 A，B 不动”，确认框列出 B“不动，分支保留”；确认后只有 A 的 origin 有工作分支，B 的分支和提交原样，两个工作区都归还（`test/loops/coding/code-confirm-some.test.ts`）。助手的 `apply_code_run` 传 `spaces` 效果相同。都不勾时按钮不可点。
- 运行 → 全部运行 → 筛选：“后端或模型”和“全部类型”在同一行、“触发人”“触发方式”在下一行，两列等宽对齐；列出近 30 天用过的后端和次数，用过不止一个模型（或部分运行没记模型）的后端下面缩进列出模型。选一个后端，列表只剩它的运行，请求带 `ai=`；选一个模型，请求再带 `model=`；“筛选”旁的数字加一。成员只看到自己能看的运行里的后端。

## 云端向量、重排和插件向量（2026-11-21）

- 使用本机假 HTTP 服务响应 `/embeddings`：检查正常、429 后成功、5xx、超时、条数和维度错误，核对批量与重试次数；整批都没成时不落库，查询返回无向量，后台状态保留积压。
- 在总时限内模拟首次连接或读取超时，第二次恢复。核对同一批向量只写入一次；连续传输超时则最多尝试三次，状态保留脱敏后的错误。
- 让假服务返回 400、429 或 503，再模拟读取错误正文提前超时。400 只请求一次，持续 429 或 503 在预算充足时各请求三次。查询均退回无向量，最近错误保留对应的 HTTP 状态码。
- 用 AI 服务商 id 引用 secrets 中的密钥；请求 Authorization 正确，检测、设置、提供者状态和日志不含密钥。环境变量与旧 `openai` 配置仍可用。检测和保存时用 `null` 清除服务商、地址或维度，检查实际 Authorization、请求路径和请求体，重新加载后仍使用新设置。
- 通过 `PUT /api/settings` 更换模型、维度、服务地址或本地提供者，先收到 409 和清空 / 重算数量；确认 token 后保存生效，分块与记忆向量都清空。关闭向量保留索引。
- 网页打开后修改磁盘上引用的服务商地址，再保存检索设置。成员没有修改该地址的权限时应收到 403。本人先收到新地址的 409 预览，再改一次地址，持旧令牌保存应收到另一个预览。确认最新目标并写盘后才清空旧向量。模拟配置写入失败，原模型仍能查询已有向量。
- 假重排服务分别返回 `results / relevance_score` 和 `data / score`：按分数排序，坏响应或超时保持原顺序。打开 `memory.passive.rerank` 时，被动记忆用非本地门槛，门槛空着按余弦筛选；回退本地时用本地门槛。被动记忆上限设为 10、云端重排条数设为 5，超时后核对从全部候选里按相似度带，相似度都不低于 0.7，最多 10 条。
- 调用两个检测接口，分别收到向量维度或重排顺序 / 分数、耗时、错误；请求只有固定样例，未保存配置与库内资料不被改动。有知识设置编辑权的成员仍无法调用检测或改这组配置。
- 插件向量分别在进程内和沙箱验证，宿主按条数、字符、维度和空间范围校验；未授权空间不交正文。插件变更模型先暂停且只通知一次，确认后重建。链接插件新增 embedder 权限仍需重新信任。
- 给向量插件只授权个人空间，将项目群消息通过规则交给个人空间的关注，保留项目群在关注之外。核对跟进材料含消息正文、回复范围未扩大、插件调用次数为零。混入来源不明的旧消息时也应为零。
- 建立两条个人关注，让一条用 `read_source` 读另一条收到的项目群消息，或用 `read_conversation` 读后来归档到项目空间的消息。用原话当轮搜索，再记录问题并在定时回查时搜索。两次都应命中全文和符号，个人空间插件调用均为零。只返回一页个人消息时仍可调用插件，返回材料来源不明时只走全文和符号。
- 在个人关注记录问题并设置十分钟后回查。到期后搜索，再发一条个人消息搜索。纯个人材料的两轮搜索都应调用个人插件一次。更新仍含项目进展的问题或旧记录缺来源时，两轮均应只命中全文和符号。检查回查正文保留已知进展，消息上的来源与问题记录一致。
- 从问答页给个人关注写一句话，或写入一条会议操作备注，再从个人群发消息搜索，插件应收到查询。显式读取来源不明的操作备注，或引入来源未明的会议纪要，再搜索时插件调用应为零，全文和符号仍有命中。
- 让个人关注的助手用规则转入的项目原话调用 `search`，分别省略空间和指定个人空间。全文与代码符号都应命中，仅获个人空间授权的向量插件调用为零。向运行中的个人批次补入来源不明的消息，或在下一轮沿用上轮项目原话，结果相同。整批均来自个人空间时，两次搜索都应调用插件。
- 在个人批次排队后生成会话摘要，让摘要同时包含稍后收到的项目消息和助手对它的回复。冷启动时用摘要原话搜索，全文与符号应命中，个人空间插件调用为零。把项目消息换成个人空间的消息并保留助手回复，插件应收到一次查询。旧摘要缺少来源时插件调用仍为零。
- 向运行中的个人关注实时补入项目原话。在助手收到正文但还未确认时取消等待批次，分别在确认前和并队失败后搜索，核对两次都有全文及符号命中、个人空间插件调用为零。
- 新建关注时将已归档的群历史合为背景，让助手使用其中原话搜索。全部归档在个人空间时插件应收到查询；历史含项目空间时仍能搜到全文和符号，个人空间插件调用为零。
- 在普通关注和规则转入两条路径中，分别把已归档的项目群消息入队，再把群改绑到个人空间。检查材料仍在项目空间、跟进材料保留正文、个人空间插件调用为零。同一批里有未归档的个人消息时，单独处理这条应能调用插件。
- 快速检查的第一页返回未归档的项目消息。请求第二页时把群改绑到个人空间，再返回同一消息 ID。检查只触发一次，两次从队列恢复后来源仍为项目空间，跟进材料保留正文，个人空间向量插件调用为零。
- 快速检查读到尚未归档的项目群消息后，让规则先等待再延时转入个人关注。期间把群改绑到个人空间，从两次排队的运行恢复，核对来源仍是原项目、跟进材料保留正文、个人空间插件调用为零。后来归档或复用已有关注消息时，来源应包含两处已知空间。旧事件缺来源且查不到材料时，插件调用也应为零。
- 运行公开 T2Retrieval 固定种子子集，报告改前 / 改后 nDCG@10 与语料和问题数量；真实云端 / 插件评测需服务凭据。设置页云端卡与检测按钮另行接入。

对应自动化：`test/context/search/search-api-embeddings.test.ts`、`search-api-rerank.test.ts`、`search-api-status.test.ts`、`plugin-embeddings.test.ts`、`passive-recall.test.ts`。

## 成员的线和“等我的”（2026-11-21，docs/v2/kernel/multi-user.md “成员的线”）

准备：空间“项目 A”（成员小王是贡献者、另给他“看工作线”；观察者小周是只读）和“项目 B”（他们都不能读）。本人在项目 A 建两条线：“退款改造”下面挂一件项目 A 的待办和一件项目 B 的待办；“会员体系”下面只挂项目 A 的事项。本人个人空间里再建一条线。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| M1 | 小周打开“工作” | 看到“退款改造”和“会员体系”，看不到个人空间的线和别的成员的线；“会员体系”有现状、下一步和人；“退款改造”现状的位置写“这条线有一部分你看不到”，只有项目 A 那件事项，条数只算它的变化；页头写“只读”，没有新建、更新、收尾，没有右栏 | 测试覆盖（接口）；演示库检查（网页 1440 / 390，不溢出） |
| M2 | 小周打开“退款改造”的页面，再直接打开项目 B 那件事项、个人空间的线 | 页面没有现状、下一步、需求到交付和数据；时间线只有项目 A 那件的变化；后两个 404 | 测试覆盖 |
| M3 | 小周在已结束的线里搜一句只在看不到的线的小结里出现的话 | 搜不到；那条线在列表里不带小结和结束原因 | 测试覆盖 |
| M4 | 小王（有“看工作线”，没有对本人事项的“看事项”）打开“工作” | 本人的两条线都只剩标题和变化，下面的事项不出现，现状不给 | 测试覆盖 |
| M5 | 小王“＋ 工作线”建一条自己的线，挂一件自己的待办，在线的页面点“下一步”写一条 | 线出现在他的工作页最上面，带他自己的现状和下一步；本人的工作页不出现这条线 | 测试覆盖（接口）；演示库检查（网页） |
| M6 | 小王对本人的线写下一步、改阶段、更新、把自己的事项挂过去、对本人的变化点“对我没用”；小林对小王的线写下一步 | 全部 403 / 404；小周同样 | 测试覆盖 |
| M7 | 小王的线开着关注，本人没给他打开例行推进；本人的线也开着 | 夜里只给本人的线排看线的运行；小王的工作页写“你的线不会每天自动整理现状和下一步；要开得由本人在 设置 → 成员 里打开”；他自己在账号页打不开 | 测试覆盖 |
| M8 | 本人在 设置 → 成员 → 成员的助手 里替小王打开例行推进，账号来源只留“成员自己的账号”，他没登录 | 仍不排；工作页和成员详情写出这一种为什么用不了（“还没登录”）；他点“更新”得到同样的原因；`PUT /api/work/routine`、`PUT /api/members/assist` 对成员 403 | 测试覆盖 |
| M9 | 账号来源按顺序给“成员自己的账号 → 共享的 AI”，他没登录但有共享后端 | 下一次心跳给他的线排一轮，运行归他、带 `routine` 和 `accountUses`，跑在共享后端上（运行事件写“例行推进用共享的 AI”）；本人单给他关掉后不再排，结束时也不排收尾；旧运行上的 `ownAccountOnly: true` 仍当作只用他自己的账号 | 测试覆盖（排运行、运行器选账号）；真实账号待验 |
| M9a | 本人把小王的每天上限设成 2，当天已排了 2 轮 | 第三轮不排，原因是“今天的例行推进已经排了 2 次，到了每天 2 次的上限”，写进他的工作页；他自己点“更新”照跑，不计进上限 | 测试覆盖 |
| M9b | 本人打开“每天的事项卡”，时间设成 08:00，小王绑了飞书、小周没绑 | 到 08:00 后的心跳给小王发一张卡（要他定的下一步、等他做的事、三天内到期的事，没有本人才有的简报），机器人私聊；同一天不再发；小周什么也不发，工作页照常能看；小王在账号页自己关掉后不再发 | 测试覆盖 |
| M9c | 本人打开“流程回顾”，小王事项上的流程走完 | 回顾照常存下，小王收到一条“「…」的流程「…」走完了”的通知（受他的推送开关管）；没打开时只存回顾、不通知 | 测试覆盖 |
| M9d | 小王在账号页“助手替我做的事”里关掉推到飞书，再想打开；本人单独给他关掉后他再想打开 | 第一次能关也能开回来；本人关掉以后开关变成不可点，接口返回 409“本人给你关掉了推到飞书，打不开” | 测试覆盖 |
| M10 | 给小王建一条提问；本人自己也有一条 | 小王的右栏只有他的，本人的只有本人的；小王的“今天”只有他自己的线和要他定的步骤，没有本人的问题 | 测试覆盖 |
| M11 | 小王自己的事项在走流程、轮到他；小周打开本人一件走流程的事项 | 小王看到“轮到你”；小周看到“等 <本人的名字>”，没有要他点的块 | 测试覆盖（文案）；演示库检查 |
| M12 | 本人在一轮唤醒里让助手 `ask_member_progress` 问小王“退款接口联调到哪了” | 先给本人一张确认卡，小王那里什么都没有；本人批准后小王的右栏多一条“问进展”，`audit_events` 多一条 | 测试覆盖 |
| M13 | 本人在自己的消息里说“去问小王退款改造到哪了” | 直接发出；再问一次是改那一条，不多一条 | 测试覆盖；真实模型待验 |
| M14 | 小王回答“联调完了一半，周四前能完” | 线的时间线多一条“信息”变化，来源“成员回答”，原话在里面；本人收到不急的通知；同样的回答再记一次不多一条 | 测试覆盖 |
| M15 | 小王点“现在说不了”，本人马上再让助手问一次 | 不发，助手告诉本人他说了现在说不了；三天后可以再问 | 测试覆盖 |
| M16 | 让助手问小周（观察者）、问读不到这件事的人、在小王自己的运行里用这个工具 | 都拒绝；小王的运行里没有这个工具 | 测试覆盖 |

## 变化记录：一件事只记一次、谁接手了、本人取舍过什么（2026-11-21）

准备：一条工作线挂着一个飞书群（材料里有这个群），线开着事情型关注（只读）；同一个群另有一个地方型关注，回复设为草稿。

- 群里同事说“退款上线改到下周五”。本人在和助手的对话里让它把这条记成变化（`upsert_item` 的 `change_type`，引用那条消息），之后 item-follow 跟进同一批：线的时间线只有一条“时间”变化；它的元信息行多一个“1 处补充”，悬停看到“最先记下：你定的……；跟进补了日期、说法”。
- 同一条消息里还有“运费也要退”：时间线另有一条“范围”变化，不和改期合并。
- 同事在群里 @ 机器人问进度：机器人当场回答；之后采集读到这条消息时关注不再处理，有人找你也不提醒。在助手里 `read_source` 读这个群那一段，顶部列出“当场回答接手了；关注让开了：有人 @ 了机器人……”。线的页面上那条消息记成的变化悬停能看到哪些入口让开了、为什么。
- 开了帮你回复的关注：同事在群里催问，本人几乎同时把关注之前拟的草稿点了发送。帮你回复的运行摘要写“这几条之后已经有回复发进了这个群：交回这一批”，本人不再收到第二条答复；这一批读到群里已有答复后安静结束。草稿还没点发送时同事又催一次，帮你回复同样让开（“这个群还有一条等本人确认的草稿”）。
- 关注的回复档是“先给我看”：同事在群里提问后，群里出现只有本人看得到的草稿卡片，卡片顶部 @ 了本人；帮你回复的卡片同样 @ 本人。
- 规则命中了一条消息（不是交给关注的那种）：关注下一批的说明里写“这几条消息已经有别的处理者接手了回复”，关注不回它。
- 同一个群里有人 @ 机器人问一个关注里见过的问题：运行的输出里有 `watchExperience`（选了哪几个案例、有没有经验文件、本人最近几次决定），状态事件写“带上关注的经验”；不是用户的人在群里 @ 机器人（访客）时没有这一项。
- 机器人旁听了一场在这个群里开的会（会议规则或关注交给它）：会议结束后会后整理的任务里有“这场会已确认关联的事项”；它用 `meeting_outcomes` 交了决定、待办、没定的问题后，线的时间线上多了“决定 / 待办 / 待定”三类变化，引用点开回到会议记录的行；手动再跑一次会后整理不多出变化。会上有人提议改截止时间、没定：截止时间不动，来一张“改成这个时间 / 不改”。交到一件没有确认关联的事项：时间线不变，等你处理里多一条“会议……看着和……有关，还没确认”，卡上写明两个按钮各做什么，点“有关，记进去”后才写，会议记录挂到那件事上；点“不用”后再交不再问。
- 在工作页把助手归的线解散：两周内不再归同名的线。“今天”里对一条线的“要结束吗”选“还没完”：两周内这条线不再被问要不要结束。数据页对 AI 提议的指标点“不要”：换个写法的同名指标不再被提议，换了查法的可以。
- 在线页上问助手这条线：运行的“这一轮在说的事”里有“本人取舍 · …”几行。
- 自动验证：`test/context/items/change-ledger.test.ts`、`test/kernel/runs/handling.test.ts`、`test/loops/intake/watch-experience.test.ts`、`test/loops/improve/meeting-outcomes.test.ts`、`test/context/metrics/owner-choices.test.ts`，以及 `test/loops/flows/flow-follow.test.ts` 新加的一条。飞书和真实会议里都还没走过。

## 在跟的问题：回完接着跟，值班群收进关注（2026-11-20）

准备：设置 → 后端与模型 → 决策 配好决策模型；有一个地方型关注（比如“值班”），一条在新工单群里触发、动作是“交给关注”的规则。

- 同事在群里 @ 本人报一个要别人处理的问题（“员工号解绑不了，提示还有关系”），“有人找你”的处理查清后回复或拟回复：运行事件里有一次 `track_problem`，状态“在等”，写着在等谁、怎样算完；给本人的提醒里没有“要不要我接着跟”之类的问题。
- 之后那个话题里别人只说“收到，我看下”：十分钟后有一条“在跟的问题有新消息”运行，安静结束，摘要写“新消息没有给这个问题带来要做的”；再有人说“清理好了，你再试试”：这条运行交回原来那次处理（运行页“后续任务”），它对照上次记下的状态只读核对，记成已结；之后那里的“谢谢”不再起运行。
- 本人在草稿卡片上点“不发”：这件事不再跟。
- 只关关注，保留“有人找你”。新消息仍记入默认关注的回复样本，分诊和接手跳过以往的回复案例。同一话题里换人补充消息，仍能接回原处理，任务里有上次记下的问题。本人点“不发”后问题结案（`test/loops/mentions/intake-off.test.ts`）。
- 把规则的动作改成“交给关注”并勾上“把触发的群收进这个关注”：新工单群的第一条消息进关注的处理对话，关注的群里多了这个群；之后那个群的消息也进来，一批里只有“收到”的被预筛跳过；处理时任务里有“你在这些群里跟着的问题”。群里的问题都结了、安静三天后，这个群从关注里放回。
- 处理记了 `recheck_after` 的问题，到点没动静时关注的处理对话里来一条“到了定的回查时间”，它只读核对，没变化就安静。
- 关注攒够已结的问题后，listen-coach 的任务里有“跟过的问题”，交上来的经验里有的场景多了“回完怎么跟”。
- 同事 @ 本人的消息恰好也触发了一条规则，规则在分诊的时候才触发：“有人找你”运行摘要写“分诊期间规则「…」处理了”，没有另起处理。
- 同事私聊本人或在群里 @ 本人，分诊判为简短提醒（不紧急）：不马上转原话，“有人找你”运行摘要写“不再转一遍原话”，下面挂一次 30 分钟后的运行；这期间本人回了或点了表情，到点那次运行写“不再提醒”，私聊里什么都没有；没回才收到一条，正文末尾写“过了 30 分钟你还没回”。对方标了紧急的照常马上发（`test/loops/mentions/lark-mentions.test.ts`）。
- 一次整理同时读了两个群的新消息，在其中一个群的事项上记了进展：事项页“在哪里进行”只多了它引用的那个群，另一个群没挂上，也不会因为“同一个群”被并到别的共同的线上（`test/loops/chat/awareness.test.ts`）。
- 同事 @ 本人后发现发错了，在等待时间内把消息撤回：到点后“有人找你”的运行摘要写“对方已经撤回了消息，不用提醒”，没有分诊、没有提醒；同一话题里两条只撤回一条时，提醒里只有没撤回的那条。
- 自动验证：`test/loops/intake/listen-problems.test.ts`（工具的范围和必填、同一处的轮次和新问题、关注的处理材料和回查、有人找你的新消息排一次跟进、规则收进的群和放回、listen-coach 的材料）、`test/loops/mentions/lark-mentions.test.ts`（经假 ACP Agent：处理后记在等、新消息预筛后交回同一次处理直到结、分诊期间规则触发）。真实模型和飞书里都还没走过。

## 做梦提建议、coach 复盘别人的消息、周报（2026-11-20）

准备：至少一个在用的「关注」有几个本人处理过的案例（照发、改了再发、没发、自己回了）；有一条会触发的规则；一个指标有几天的数据。

- 夜间整理（定时任务“整理记忆与页面”立即运行）的任务里有“关注、自动建的事项、规则和指标”一节：有新案例的关注带会话摘要、案例计数和两三个例子，没动静的只列名字；规则一行写触发几次、做了几次、失败几次；超过门槛的指标写着值、基线和百分比。
- 同一个群里本人几次自己回了问本人的问题：第二天早上收到一条“夜间整理的建议”，写着哪个关注、哪个设置从什么改成什么、依据哪几个案例；关注本身的设置没变。回复这条通知“好”，主助手把那个关注的设置改了。
- 只有关注里来了新案例、记忆和事项都没变的晚上，整理照样运行，不是“没有新内容”。
- Agent 页对主助手点“立即复盘”：复盘任务里的运行除本人的提问外，还有标着“有人找你”和“关注「…」的处理”的；它们下面列着处理的案例和本人的取舍，后面附了那些关注的说明和经验。群里别人的话没有出现在“之后本人说”里。
- 设置 → 定时任务 里有“周报”，周五 17:00，默认开着；点立即运行，个人空间出现 `周报/<年>-W<周>.md`，收到一条不急的通知“周报 · <年>-W<周>”，点开就是那个文件。运行记录里只有读的工具和一次 `write_file`。
- 在那份周报里删掉一行、改一行，把时间往后调一周再运行一次（或等下周）：新的任务里写着“本人改过这一份”和删掉、加上的那几行，新周报照着改后的写法写。
- 自动验证：`test/loops/chat/proactive-material.test.ts`（做梦任务里的关注、取舍、规则和指标；只有关注的新案例时不整理，有本人新发言时一起看；coach 选到有人找你和关注的运行并带案例和经验，案例里的纠正让每晚复盘排上主助手；周报的定时、周次、材料、上一份的改动、写出文件后一条 later 通知、没写出文件时失败）。真实模型和飞书里都还没走过。

## 行为改动的对照、规则安静率与未恢复提醒

- 用两次假运行改同一技能的正文和不同附件，都带 `change_effect`。在汇总发出前只有一条通知，而且是同一个 ask：第一段是第一次写的那句话，第二段是“为什么改：…（来源）”，接着“之后又改了 1 次”和第二句，末尾“已经生效，不用处理；觉得不对 7 天内可以撤回。看完整对照”。正文里没有“现在的全文”、段数、文件数和运行标题。它不在 `listAsks` 和“等你处理”里，选项只有“撤回”。点撤回，正文和附件恢复到最早的样子、原对话留下记录；后来本人已改过的内容不被覆盖。对规则、关注、档案和角色技能挂载同样检查。本人亲手保存不发，本轮本人直接要求修改的标题写“按你说的改了……”、来源写那句原话。
- 让规则触发的假运行新建一份技能、不写 `change_effect`：技能是启用状态（旧写法传 `draft: true` 被忽略），第一段是技能自己的 description，第二段“为什么建：…（规则「…」的一次处理）”，末尾写“已经生效，不用处理；觉得不对 7 天内可以撤回”。助手自己起草的 Agent 档案（`save_agent` 带 `draft: true`）仍是草稿，通知末尾写“现在是草稿、还没用上”。一小时内再改一次：还是那一条“新建了技能「…」”，多一行“改到的地方：「失败时」。”。让假运行改写一份有九个小节、带一个脚本附件的技能，不写 `change_effect`：第一段是“改到的地方：SKILL.md 的「第 1 节」…等 10 处；新加了 scripts/check.mjs。”，没有段数、代码行和密钥。设了网页地址时飞书卡片里是完整地址，只有一个链接。打开 `#/ui/<askId>`（本人在主站打开时转到进化页的完整对照抽屉）：全部段落都在，没变的折叠，密钥行显示“[已省略]”；成员读这个地址得到 404。1440 和 390 宽度下没有新的横向溢出。
- 创建两条同名的未启用规则，点其中一条的启用卡后模拟会后补发。只推送另一条，前一条的历史对照仍可读，旧通知不能撤回后来的启用。夜间排队后删掉规则，早上不再补发。只变了触发次数和时间的规则照常通知。
- 让假运行改一条规则：定时从 `0 8` 改到 `0 9`，第 1 步交给助手的长任务改了一段，第 2 步通知改成加急。第一段是“现在是：<规则的说明>。改了：…；第 1 步的任务；第 2 步的加急 false → true。”，没有 `actions`、`[{` 和任务原文；完整对照页里有 `actions.1.task: …` 的整段前后。
- 通知发到飞书后一小时内再改同一份东西：飞书里那张卡片原地更新（没有第二条消息），网页通知是同一条。把第一次写入的时间拨到两小时前再改：出现第二条“技能「…」更新了”。把时间拨到 8 天后运行清理：ask 以“过了 7 天没有撤回”收起，卡片标题旁是“已保留”，通知标已读，改动还在。发出时还带“保留”的旧卡片：对照页能打开，“保留”和“撤回”都还能点。
- 给一条规则准备近 7 天 10 次触发，其中 9 次没有对外发消息或通知本人；另放 30 天内的记录、跳过和延时续做。规则页两段数字对得上，周报拉到规则名及最近两次安静理由；比例跌破九成后不再列入。
- 旧调用不填 `state` 和明确的 `resolved` 都不额外通知。`unresolved` 有有效唤醒、带回查时间的在跟问题或同范围运行时不额外通知；最后一次复查仍未恢复且没排后续时，出现一条普通提醒。同一触发消息或问题再结束一次不重复通知。
- 分别让巡检、材料整理和指标采集以 `unresolved` 结束，均无补发。让规则或关注复查仍在影响人的问题，若链上已通知本人、还有待答的提问、已在任意会话发信或发卡片、已记事项时间线，均无补发。全链没有接手记录时发一条，正文依次是问题、最后判断和能定位的原消息。
- 自动验证：`test/loops/improve/behavior-changes.test.ts`、`test/loops/rules/rule-quiet-stats.test.ts`、`test/loops/chat/quiet-followup.test.ts`。

## 指派清点与临期预查

| 步骤 | 预期 | 回归 |
| --- | --- | --- |
| 打开已有测试库并播种 | 有 `assigned-sweep` 技能；“清点指派给我的事”默认关闭，启用才排工作日 09:00 的主助手运行；再播种不改本人选项 | `test/context/items/assigned-sweep.test.ts` |
| 假平台返回两件三天内到期、一件更晚到期；再用原编号重复返回，改期后报告已办 | 只新增三件，带原链接；头两件合一条通知，更晚的一件不单独通知，到期前三天内才出现在“今天”的“快到期”里；改期和收尾仍是原事项，没变化不记进展 | 同上 |
| 交替为事项设置 48 小时内截止、最近一天的进展、其他运行、进行中的流程或免打扰 | 仅符合条件才排队；同一截止不重复排，改得更晚并重新符合条件才再排 | `test/context/items/deadline-check.test.ts` |
| 模拟预查先后于原提醒完成 | 只发一次：有结论的用“按这个开始 / 先不用”的卡，超出等待时间仍发原提醒；本人点开始才创建或接着用事项会话，改期后旧卡不能继续 | 同上 |

- 在建议的步骤里列一件多步工作，点“按这个开始”后，事项会话收到用内联阶段清单推进的指示；只有一步仍按原方式处理，外部操作仍须确认。

## 助手自己建的事项：理由、候选和本人的取舍（2026-11-20）

准备：设置 → 后端与模型 → 决策 配好一个决策模型；飞书私聊里能收到早上的“今天”。

- 本人在对话里说“周五下午提醒我交报销单”：事项直接建好，和以前一样，时间线里没有“为什么建”。
- 一个本人旁观的群里有人发了系统通知（“环境三天后回收”）：整理新材料的运行要么不建，要么建成“助手先跟着”的事项（原来叫候选）；它不出现在事项页的四栏里，到了提醒时间也不推送。运行记录里 `upsert_item` 带了 `why` 和 `follow`，没带的那次被退回了。
- 本人在群里说“好，周五前我看完回你”：整理建的事项直接打开，`why` 引用了本人那一行。
- 助手先跟着的事项不上清点卡，也不在“今天”里逐条问“要不要跟”；带 `my_step` 的在“今天”的“要你定的”里问一次（见 item-auto-02）。事项页顶部“助手先跟着的”一节每件写着“要跟的：…”，仍有“留下 / 不要”：点留下，它进了对应的栏，提醒时间还在；点不要，它变成取消。7 天没有本人动作、也没有带来源的新进展的自动放下（见 item-auto-03），第二天“今天”最后一行的“我收掉了……”（关掉“今天”时是事项清点卡）不把它当作“已过期”报。
- 设置 → 后端与模型 → 决策 的门槛列表里有“要不要替你建事项”，报告里有它的记录条数。
- 做过几次留下和不要之后，下一次整理新材料、巡检、简报、有人找你的运行任务里有“本人最近对你自动建的事项的取舍”，列着刚才那几件；有人找你的“本人以往怎么回”里没有这些事项。
- 没配决策模型时：理由里引用了本人原话（群里本人那一行或本人发给助手的消息）或写了某个「关注」的名字的直接建，其余的都是助手先跟着。
- 自动验证：`test/context/items/item-gate.test.ts`（本人这一轮不受影响、没有理由被拒、决策模型把握不够时助手先跟着且不提醒不问、说不清是谁的事时不建、旧清点卡上的按钮和事项页的留下 / 不要、每次取舍成为案例、同名的不重复建、整理任务里的取舍块）。上面几条都还没在真机上走过。

## 本人登记受保护命令（2026-11-28）

1. 以本人令牌通过 `PUT /api/security/protected-commands` 保存命令名、相对 HOME 的登录目录和变量名。重新加载配置后能读回原值。成员、运行令牌和仅来自本机的匿名请求均无法保存。
2. 提交越界目录、重复命令名或含变量值的声明应返回 400。原清单和垫片保持可用。删除登记后重新启动 Agent，检查对应垫片已撤销。
3. 分别使用本人和成员的 Linux 沙箱运行示例命令。Agent 中登录文件和变量不可见；执行器使用本身份的值，保留标准输入和退出码。对命令配置拒绝规则后，调用以 126 退出。
4. 网页（2026-11-29）：以本人身份登录后打开 设置 → 安全 → 运行的沙箱，“你登记的命令”列出已登记的命令和它的登录目录、变量；登记一个新命令、改它、去掉它，刷新后一致；重名或目录写成 `/etc/x`、`~/../x` 时表单下方直接提示，不发请求；服务端拒绝的原因留在表单下方。在服务器本机直接打开的页面里这一行只说明要本人登录，不出“重试”。同一卡片的“主目录的改动”按人列出会话数和大小（你、成员名字），点“清空”确认后那一行消失；这台做不了写时复制时写明原因。操作规则里 HTTP 规则有“请求来自”，选“Agent 直接发的”保存后规则带 `source: agent`，改回“任何来源”去掉这个字段。

## 命令审批卡片（2026-11-29）

1. 让 Agent 跑一条要批准的命令，参数里带 `--token abc`、`Authorization: Bearer x` 和一个 JSON（含 `"password"`）：网页和飞书的卡片上是整条命令，这三处是 `[REDACTED]`，其余参数原样，没有“参数摘要”。
2. 插件判定要批准、并带 `remember`（例如写接口时给出接口白名单和这个接口名）：卡片多一个“以后不再审批”。选它后这次照常执行；插件设置里那个名单多了一行；再跑同一个接口不再出卡片。在设置里删掉这一行后又会出卡片。
3. 不是审批人的成员点“以后不再审批”被拒绝。
4. 同事在飞书群里提问、助手替他跑的命令要批准：卡片“发起”一行点开是群里那条提问（话题里没记下位置的消息打开那个话题）；唤醒和后台交办的命令也指向最初那条提问；网页对话里发起的打开 omem 的那段对话。`test/kernel/agent/commands/command-card-source.test.ts`
- 并发发起 6 次只读判定，读取设置等 3.6 秒，每次回调耗时 2 秒。都按插件结果处理。读取设置超过 20 秒或回调超过 3 秒时仍请人核对，原因分开显示。见 `test/kernel/agent/commands/command-judge.test.ts`。
- 两名成员在同一飞书群话题分别请求审批同一条命令，一人获批，另一人被拒。两张卡分别生效，不能共用批准。私聊、跨群的 `chat_id` 或 `reply_to`、草稿模式都不发卡。成员可在当前群加表情。主动发消息和发业务卡要分别授权，群命令审批不附带这两项权限。
- 访客发文字让主助手送审。原群可发，跨群、未登记的命令和旁观运行都不发卡。拒绝不唤醒。批准本次和到期命令后，只有单独唤醒的助手能用本次批准，原访客和同群其他轮次不能用。
- 一条要审批的凭据命令，助手调 `request_command_approval` 发到申请所在的话题，@ 当班的人：卡片上有说明和遮掉密钥的命令原文；不在名单里的人点了提示只有名单里的人能处理。当班的人批准后助手被唤醒，原样执行：批准人是本人时直接执行；批准人是有这类登录的成员时用他的登录执行，本人收不到卡片，审计和运行事件写“按 某某 在群里的批准，用 某某 的登录执行”；批准人没有登录时本人收到的卡片写着“某某 已在群里批准”。参数或目录不一样的命令、第二次执行都要重新审批；群里拒绝后执行被拒并带理由；规则改成拒绝后批准过的也不执行。`test/kernel/agent/commands/command-preapproval.test.ts` 覆盖。
- 让另一位成员批准多条命令，插件只在执行前的 `describe` 收到 `approvedBy`，`member` 仍为发起人。分别模拟禁止借用、退出码非零、退出码为零但插件判定无权限、成功。卡片逐条写明结果，不显示原始输出或申请链接。每条审计的参数摘要和命令对应。重试失败的命令要重新批。
- 一件事要执行两条写命令（同一接口先后两次改状态，中间夹只读查询）：助手先用脚本的预演模式拿到确切参数，调 `request_command_approval` 的 `commands` 列这两条（不写目录），卡片上两条命令都在、按钮是“批准这 2 条”。当班的人点一次后，助手从别的目录启动脚本，两条写命令都放行；当班的人有这类登录时两条都用他的登录执行、本人收不到卡片，卡片上先显示“等待执行”，再逐条写明谁的登录执行成功。只读查询不上卡片。同一条再执行一次、或卡片上没有的第三条命令，都要重新审批。`test/kernel/agent/commands/command-preapproval.test.ts` 覆盖。
- 没有会话的后台规则发群卡。批准后，原任务另起一轮执行本次命令并安排 24 小时后唤醒自己。一起批时只放行绑定的那一轮，用批准成员的登录执行一次。只批本次时，到期要再确认。指定其他档案、同一规则再次触发或同一任务另设唤醒都不能沿用审批。
- 群卡列出开通权限和 24 小时后收回。选“只批本次”或直接批准而未选范围，到期收回仍需人工确认。选“本次和后续一起批”，本次执行后才能绑定一次定时唤醒。到期仅对应的独立轮次可原样执行一次。同话题其他任务、提前唤醒、重复绑定、参数或目录变化、规则变化和过期都不能使用。拒绝后不能绑定。见 `test/adapters/channels/lark/cards/command-cards/command-cards.test.ts`。

## 运行里沙箱和权限问题的通知（2026-12-02）

`test/kernel/runs/run-trouble.test.ts`：

1. 两个由 omem 套了沙箱的运行各报一次（其中一个报两次）只读的 `bwrap` 错误，路径里的哈希不同：只发一张“omem 沙箱里的命令出错”，正文列出两个运行；第三个运行再报，同一张卡更新成“第 2 次通知”，没有新卡。普通失败不发。
2. 没套沙箱的运行报同样的错归“后端自己的沙箱”；状态里引用的报错去掉“改用某 AI”的后缀；Agent 读到的源码里出现的 `bwrap: "…"` 不算。
3. 凭据命令失败时，401、限流、本机文件拒绝、查询返回的 403、文档示例和嵌套的 `[omem]` 提示都不发权限告警。服务明确报无权、但不满足借用条件时，只保留不含参数和输出的诊断。

4. 源码里的 `"EROFS"`、正文里提到的只读文件系统、Agent 自己的转述都不算；`401 … JWT expired` 不算没权限；JSON 示例后面还有正文、退出码 0 的文档不算失败。
5. 同一轮里 `npm ci` 报 `EROFS`，后来换了缓存目录的 `npm ci` 做成了：只在错误记录里有，没有卡。没做成的照常发。运行还在跑时，十分钟内不发。

在常驻服务器上：把过去两周的运行事件按同样的判定重放，签名去重后共 29 种、每天最多 8 种。

## 本人沙箱与完全访问（2026-11-21）

按后端模式（2026-11-30，`test/kernel/agent/sandbox/full-access.test.ts`）：在 `agents.backendFullAccess` 填一个 source。本人和成员的可写 ACP 运行选择完全访问别名，使用 AI 的状态带“完全访问”；同 source 的别名同样生效。未列出的后端、访客、影子、复盘、只读角色和检查保持原模式。对比开关前后的工具令牌、可写范围和沙箱挂载，均保持原值；只有 config options 的假后端走 category=mode，旧假后端走 session/set_mode。成员不能修改此配置。

配置项模式边界：只报 config options 的假后端初始为 default。名单为空或运行只读、访客时保持 default；名单内的可写运行切到完全访问。两套字段同时存在时，角色模式仍走 session.modes；配置项没有完全访问别名时也回到 session.modes。旧角色完全访问开关不单独启用配置项路径。

在临时 HOME 用两轮同时修改同一个文件，再各写一个独立文件。依次结束后核对共享路径使用后结束的内容，独立文件都在，宿主文件保持原样。删除目录后重建，下一轮只看到新内容。同一个人换一个会话，看到的是真实主目录。删掉会话后它的层和 `/tmp` 都不在，正在跑的那一轮写的也不写回；过期和超量的清掉，在用的不动。通过执行器调用装在宿主 HOME 的模拟命令，应运行宿主版本。

用两个空间和一个只能读其中之一的成员检查只读视图。本人能读已跟踪代码和已收取的产物。成员只能读获准的空间。仓库登录配置、未跟踪文件、数据库、密钥和其他运行的上下文保持隐藏。

运行 `test/kernel/agent/sandbox/sandbox-assets.test.ts`。列目录和逐个打开的结果要一样，对照逐个检查运行权限的结果，核对受限材料、压缩件与跨空间硬链接，改了权限当场生效。只读进程卡住时，准备沙箱和打开单个文件都不受影响。`sandbox-data.test.ts` 在真实视图里再核对一遍：运行中同一份报告又交一次，原来的和新交的都读得到；列目录查不成时报“输入输出错误”，不显示成空目录。

单独运行 `pnpm run check:sql-plans`。SQLite 和 PostgreSQL 都要按空间查材料，再按材料标识查附件。打开单个文件从文件名或编号查起。运行增多时，核对权限的查询次数保持不变。

用 `node scripts/bench-scale.ts --sandbox-data` 在临时库测列目录和打开单个文件。可读附件固定为 150 条，总引用从 150 增至 10 万，再把可读运行从 100 增至 1,000。核对每次返回的文件名和产物标识，分别记录首轮耗时、后续各轮的中位数和 p95、打开一个文件的中位数，另看主线程 5 毫秒定时器的最大间隔。测量包括进程通信，不含 FUSE 挂载。

跨设备拉取同一空间的仓库两次。本地工作区保留路径和未提交内容，远端副本只登记一次。在另一工作区启动沙箱，本人和获准成员能读副本里的远端版本，未获准成员列不出副本，按完整路径读取也失败。见 `test/kernel/peers/pull-complete.test.ts`。

1. 本人读 `GET /api/security/sandbox`。核对本机探测、额外目录和示例。成员读、写均返回 403。保存 HOME 或数据目录为可写项返回 400；选 `all` 漏传明确确认也返回 400。成功保存后核对审计事件。
2. 设置 `prefer` 和 `sandboxed`。在有 bubblewrap 的 Linux 上启动本地后端，写工作区、额外目录和本轮产物，在 HOME 的普通路径创建文件，核对宿主没有变化，同身份下轮能读到。运行期间清空该身份，检查下一轮从宿主 HOME 开始。确认数据目录中的凭据、数据库不可见，私有临时目录可用。后端应能调用 HTTP MCP、stdio 桥、omem 垫片；在完全访问模式下被拒绝的命令仍返回 126。
3. 同样设置运行评审。原工作区写入失败，快照内可执行会生成文件的测试。ACP 的编辑、删除和移动请求仍被拒绝。对照 [角色与档位表](kernel/agent-accounts.md#本人的运行进沙箱)，分别检查成员、访客和本人。
4. 在不支持的环境用 `prefer` 运行，开头应说明原因；换 `require` 应拒绝本地启动。云端和借别的设备运行时应说明隔离位置。成员使用自己账号时按成员沙箱原设置运行。
5. 多仓库交办中，核对运行开头和 Agent 当轮说明列出了所有获准写入的工作树、状态目录和本轮产物目录，与启动挂载计划一致。隐藏项及只读工作树不出现在可写清单中，评审快照仍可写。设置接口的默认示例使用同一规划；后端状态指向 HOME、私有数据或系统根目录时，示例与实际运行都应拒绝。
6. 豆包 CLI 回答访客，访客单项完全访问开启，沙箱为 `off` 或 `prefer` 且不可用时：全局从 `per-role` 切到 `sandboxed` 或 `all`，启动参数仍为 `ask_risky`。实际进入本人沙箱后，`sandboxed` 传 `always_allow`；ACP、Codex 和 Claude 保留合并后的完全访问模式，ACP 编辑权限仍按角色和挂载独立决定。

7. 在新 HOME 下，为 Claude、Codex 分别生成 ACP 和 CLI 两种 API 档案。核对计费来源为 `key:<编号>`，沙箱按 0700 创建状态目录，替身进程能在里面写入会话文件。

8. 关闭本人沙箱，通过成员独立账号评审多仓交办，让一仓使用池中工作树，另一仓直接检出到交办目录。两仓均能读，写文件均失败，宿主父目录不在可写清单中。在本轮私有快照内对两仓生成测试文件，原树应保持干净。用本人沙箱评审同一交办，原树只读，快照可写。

9. 续用同一 ACP 或 CLI 会话，第二轮改用另一组工作树和产物目录。查看替身收到的正文，只包含当轮目录；关闭沙箱后没有沙箱提示。

10. 服务启动后，从另一个进程把磁盘上示例后端的状态目录分别改到 omem 私有数据、一个已存在的普通文件，再 PUT 沙箱设置。应返回 400 并指出路径，保留外部改写的文件、原内存配置和原审计条数。将磁盘路径改为合法值后重试，PUT 与随后 GET 的可写示例均包含新路径，成功审计只增加一条。

11. 用豆包 CLI 替身做一次短问答和一次双序复盘。已隔离的 `sandboxed` 轮次均传 `always_allow`，短问答回退或选 `all` 时传 `ask_risky`。用成员和本人分别发起交办，（2026-12-14 起没有编码前的档位预估和编码后的计划细化，这一项只核对短问答和复盘。）

12. 只读档案以 `/tmp` 为工作目录，确认可在里面创建本轮私有文件，宿主临时文件不可见，批准挂载的子目录可写。

13. 分别通过普通角色、主助手群内代答、会话回退到豆包和双序复盘启动豆包 CLI。每次启动应在对应运行写入一条「使用 AI」状态，档位与替身收到的 `--permission-mode` 一致。`ask_risky` 显示「风险审批」，`always_allow` 显示「完全访问」。

14. 网页（设置 → 安全 → 运行的沙箱、完全访问）：本人打开，标题旁写这台能不能用；不能用时写原因和“模式先存着，在这台不生效”。三档模式、三档完全访问各点一次，刷新后还在；选“全部开”先弹确认，取消不改，确认后请求带 `confirmAll: true`；沙箱“关”时选“进了沙箱的都开”，卡片写“这一档等于按角色”。在“你加的可写目录”加 `~/work/tools`（已建好）应保存并显示成 `~/work/tools`；加 `work/x` 不发请求，那一行下面写要绝对路径；加一个不存在的绝对路径，服务端的原因写在那一行下面；去掉一项立即保存。“各后端的状态目录”展开后按后端列出。“只让这些运行进”选两类后刷新还在，提示里写出类型名，清空后提示“你所有的运行都进”；“这些不进”同样能选能清。“默认藏起来”里数据目录写“omem 的数据目录”，凭据插件声明的命令状态写“插件命令的登录”；“常用登录文件和浏览器资料”展开后列出内置清单（配置了 `loginPaths` 时标“按你配置的清单”）。成员（演示的小林）看不到这两张卡。1440 / 390 无横向溢出，键盘能切换三档和增删目录。2026-11-22：交互在演示服务上用接口桩走过（演示服务在 Windows 上，真接口读和存都报“目录需要绝对路径或 ~/ 开头的路径”，卡片显示可重试的错误）；没有在 Linux 真接口上走过。

15. 在 `all-sandboxed` 模式下启动本人沙箱，直接访问测试服务失败，同一 URL 经代理按规则放行。切回 `strict-only` 后本人运行沿用原网络。
    同一主机配置仅拒绝 agent、允许 executor、仅拒绝 browser POST。直连代理得 403，受保护的 curl 得到上游内容，浏览器 watch 只含 POST。本人 git ls-remote 的 SSH 握手到达临时服务。

16. 用临时 HOME 保存模拟的 Git 凭据文件、SSH 目录和插件状态。在本人沙箱验证空文件、空目录以及数据目录遮挡。通过安全接口保存 includeKinds 和 excludeKinds，检查曾选中、两者重合、新增和无类型本人运行，只选中的类型进沙箱。确认四种浏览器的个人资料与其他运行的上下文和 scratch 不可见，本轮 scratch 和产物收件目录可写，技能只读。让获准的模拟飞书 CLI 续签，核对只有执行器能读写两个专用登录目录。

17. 在模拟安装目录中以 PATH、绝对路径和脚本入口调用被拒绝的命令。用测试登录验证工作区内的副本读不到登录，成员命令只能读本账号的状态。让允许的命令先输出再读 stdin，检查 stderr、退出码及断开后的子进程清理。

18. 临时 HOME 的 `~/.npmrc` 分别写入纯源设置、源设置带模拟认证行；在沙箱里核对源、作用域、代理、CA 设置和换行保留，认证行被移除，文件只读。宿主原文件保持原样。

19. 在可写清单中添加一个含模拟仓库的额外目录。从该仓库运行 `git fetch`，再从启动目录运行 `git -C <仓库> fetch`。两次都能更新仓库，执行器内看不到同级被隐藏的文件和后端状态。

20. 宿主设置模拟 `GH_TOKEN`，本人档案配置 `NPM_TOKEN`，用户 `.npmrc` 用 `${NPM_TOKEN}` 认证。Agent 环境中两者均为空；调用 gh 和受规则保护的 npm 时，两条命令各用自己的模拟令牌认证，审计记录 argv 和 cwd。用声明了登录变量的插件命令核对成员只取得本账号配置的值。

20. 临时工作区中依次运行 `git status`、`git remote update` 和 `git submodule update --remote`。两条远端更新均使用模拟 Git 登录，逐条核对 `command.execute` 的完整 argv 与 cwd。`status`、查看和增删 remote、`--remote` 仅作为路径名的子模块更新保持本地判定。再运行 `git archive --remote=<远端> master 某文件`：同样经执行器、用成员自己的 Git 登录，不在 Agent 沙箱里直接起 ssh；`git archive HEAD` 留在本地。成员登录了一份会写 `~/.ssh/config` 的 Git 登录（SSH 密钥）后，在沙箱里运行一条不在清单里的远端操作（如 `git submodule update --init`、`git remote show origin`，地址是 SSH 形式）：内部的 `ssh` 经执行器运行，argv 前面多了 `-F <他的账号目录>/.ssh/config`，主机校验和密钥都用他的，不再报 Host key verification failed。把那条操作的地址换成同一主机的 HTTPS 形式再跑一遍：沙箱里的 `git ls-remote --get-url <HTTPS 地址>` 给出 SSH 形式，操作同样成功；带口令的改写（`user:口令@主机:`、`https://令牌@主机/`）不进沙箱。

20a. 在本人沙箱里从本机路径取提交：`git fetch -q /tmp/<目录>/library HEAD:refs/x`、`git clone -q /tmp/<目录> work` 直接在沙箱里完成，运行事件里没有“沙箱命令执行结束：git”，审计里没有对应的 `command.execute`；`git fetch origin`、`git clone https://…` 仍经执行器。

20b. 给同一凭据登记两个下载源，再用另一份凭据登记第三个。检查两名成员各用自己的登录，票据不能跨源互换，变量冲突拒绝注册。索引只能生成本源允许的链接。撤销运行会中断下载，停用一份凭据不影响其他源。访客没有入口。检查 Git 执行器能使用本轮的 Go 缓存，另一成员看不到，含只读模块的目录也能回收。

21. `includeKinds` 只放 `review`、完全访问为 `sandboxed` 时发起一次交办：编码轮记“本轮未列入本人沙箱的运行类型：code”，评审项和评审负责人记“在 omem 沙箱里”和后端的完全访问模式；评审在编码工作区跑 vitest 不再申请跳出沙箱。HOME 没有写时复制层时，评审在沙箱里跑 vitest 能写链到主检出的 `node_modules/.vite-temp` 和工作树里被忽略的 `dist/`，写被跟踪的源码报只读。评审经 ACP 申请写 `node_modules/.vite-temp` 下的文件放行，改被跟踪的源码拒绝。模拟 Agent 停在一个没结束的命令里超过空闲时限：报错写出命令，换后端接着做，但这个后端不记“刚出故障”。
22. 自带沙箱的后端（2026-12-10）：TraeX 在本人沙箱里跑一轮，让它用 Python 往 `$OMEM_RUN_DIR` 写一张图：写成功，没有 `Read-only file system`；进程参数里有 `default_permissions="omem"` 和列出草稿目录的 `permissions.omem.filesystem`，没有 `~/.trae`。让它往 HOME 下别的目录写仍失败。成员用借来的本人登录、恢复上一轮的会话时同样能写本轮的草稿目录。

自动验证见 `test/kernel/agent/commands/command-executor.test.ts`、`test/kernel/agent/sandbox/own-sandbox.test.ts`、`test/kernel/agent/sandbox/own-sandbox-linux.test.ts`、`test/kernel/agent/sandbox/own-run.test.ts`、`test/context/work/workspace-mounts.test.ts`、`test/adapters/backends/doubao/doubao-cli.test.ts`、`test/kernel/agent/sandbox/full-access.test.ts` 和 `test/kernel/agent/accounts/agent-accounts.test.ts`。

## 只读命令没权限、没登录时借用（2026-12-03）

插件确认只读查询无权但禁止借用时，核对回执写明用的是发起人的账号、不能借用的原因和准备申请的建议，未自动重试。

1. **发起人有登录、资源服务拒绝**：用假只读命令返回 `denied`（含申请链接）。成员同次收到开放持有人的结果，不发卡；本人首次只在“直接借”时试用已共享且登录可用的成员账号。私有登录、预检未确认读取权、预检期间撤销共享时保留原错误，不代跑也不发卡。检查 `credential-loan-result` 的命令结果。核对预检对象是持有人，没有把持有人的权限记给发起人。预检只有 `allowed: true`、没有 `verifiedRead` 时不能代跑，给发起人申请链接。
2. **需要持有人同意**：让无权的发起人查询，未开放的持有人没有历史权限记录。卡片发出前已用发起人的登录预检过这位持有人，预检说没有或查不出时不发卡，返回的说明写“没有发卡问他们”（2026-12-11）。同一轮同时发出两条同一资源的查询，只有一张卡；持有人拒绝后另一条直接结束，说明写“这一轮刚为同一资源找过人借登录”。卡片列出命令和资源；选“这次任务里都可以”后后续调用不再问，但仍预检。选拒绝或超时，看到申请链接，同一任务不重复发卡。启用本人兜底后让本人的登录也被拒，核对继续试第二位，最多两位。
3. **发起人缺登录**：确认借用尚在等待时，发起人的官方登录链接已经发出；同意后结果可在发起人完成登录之前返回。登录完成后，下一条命令用发起人自己的登录。
4. **出借人缺登录**：让已知有权的持有人登录过期。确认卡上能打开官方授权页，只有持有人能答。分别测试先登录再同意、先同意再登录、登录后拒绝、同意后未登录到期；只有前两种执行。没有有权记录又没登录的人不打扰。

5. **来源群与“进入群聊”**（2026-12-11）：在飞书群里让无权的发起人触发借用。持有人已在群里时，群里多一张只有他看得到的卡；不在群里时，没人被拉进群，私聊卡上有“进入群聊”。别人点这个按钮报错；持有人点了，机器人把他拉进来源群，问题仍开着。机器人缺 `im:chat.members:write_only` 时提示写出这项权限；打开“拉持有人进群”后改用本人身份拉，本人收到通知。审计有 `credentials.confirm.join`。

6. **重新确认权限**。先记下发起人和兜底账号无权，5 分钟后重试，或由本人经前台转交补充后立即再查。复查发现有权，借用前仍校验命令。并发复查共用结果，其间收到的新拒绝优先。
7. **减少重复打扰**。同一发起人或同一会话跨任务查同一资源，凭据类型和持有人不变。等待中只发一张卡。拒绝、超时或取消后 24 小时内不再问，任务同意只在原任务有效。
8. **限流**。只读命令返回 HTTP 429，随后助手误报无权。没有借用、没有新的拒绝记录，也没有学习到权限例外。
9. **插件没有声明的拒绝**。分别用退出码 0 的 MCP 错误、非零退出的服务报错验证静态只读命令。资源明确且有预检才进入借用判断。写命令和缺资源的调用不重查。只上报结果不执行命令。未知错误尝试本人兜底时，资源明确且插件能预检的仍须核实本次读取权限。

10. **插件借用权限**。在插件设置里添加访客关键词规则，试算大小写不同的表名。访客命中时只批这条查询，换参数或重复查询要再批。没命中时沿用档案。成员用自己的登录查同一段文字不触发规则，换用共享登录时再按成员规则判断。
11. **资源范围**。给空间角色开放一组资源，混入一项未授权的资源后整次拒绝。批准前改为拒绝，确认没有借用。成员不能读写或试算规则。

自动用例见 `test/kernel/agent/credentials/credential-execution.test.ts`、`test/adapters/channels/lark/cards/lark-credential-confirm.test.ts`。

## 命令失败原因由 Agent 报告（2026-12-03）

1. 凭据插件登记一个命令，outcomes 只认 JSON 的 `code`。成员（打开“本人的登录兜底”）在对话里运行它的只读子命令，命令输出纯文字 `✗ HTTP 400` 下面夹一段多行 JSON（`"msg": "no permission"`、`"approval_url": "https://…"`），退出码 1。
   - 第一次失败给出 `report_command_trouble`、`command` 和 `execution_id`，同一程序后续未识别的失败有各自的短编号。兜底没查到时，保留成员原始失败的编号。
2. 助手用命令名、编号、`kind: denied` 和原文里的 `apply_url` 报告。省略 `args` 也能按原参数预检。检查重查结果和审计，成功时不再发申请提醒。若操作规则改成拒绝或审批，报告不能触发重查。
   - 申请链接只给了前半段、输出里没有，或域名不在插件允许范围时，不交给插件或后续流程。
3. 退出码 0 但协议明确失败、原因未识别时可以报告。跨运行、过期、参数不符、同一调用已有新结果、插件已处理或成功的执行都不能再报。并发报告只处理一次。找不到时列程序和编号，不回显参数。
4. 输出是“请先执行 … auth login”时报 `no_login`：成员的这份登录标成过期，对话里的运行收到 omem 发起的登录卡，授权后对话接着做。
5. 写命令报 `denied`：不自动重跑，结果提示可以原样再跑；原样再跑时本人收到“用我的账号执行这一次”卡片。
6. 插件 outcomes 认得的报错（`{"code":"DENIED"}`）照旧直接处理，不出现报告提示。
7. 插件给这条命令写 `outcome`，认出纯文字的“没有项目 X 的权限。申请：…”：不出现报告提示，直接记没权限和申请链接，成员只读命令按兜底重查（和 outcomes 认出时一样）。首次判断就返回 `failed` 和 `why` 时，用自己的账号能直接看到说明，登录保持有效。借用别人的账号时看不到这条说明。`outcome` 对 Agent 的报告返回 `failed` 时，工具结果写“插件……判断不是……omem 没有按‘没有权限’处理”，不发链接、不标过期。
8. 本人沙箱打开（`prefer`）时，让助手运行一条被操作规则记录的普通命令，写入 `~/notes` 失败（Read-only file system）。报告 `sandbox`、`target: ~/notes/a.txt`、`access: write`：结果列出这一轮可写的位置，本人收到“要不要把 ~/notes 加进可写目录”的卡片，同意后设置里出现这个目录，下一轮能写。报告一个挂着可写的路径：结果写“omem 的沙箱允许……”，不发卡片。
9. 开了出网隔离、默认策略不允许时，报告 `sandbox`、`target: https://api.example.test/…`：本人收到“要不要允许 api.example.test”的卡片，同意后操作规则末尾多一条允许规则。没开出网隔离时结果写“不经过 omem 的出网控制”。
10. 报告 `missing_tool`：PATH 里有的程序回答它在哪；独立程序只有命令垫片，且同一凭据只另有一个可用子命令入口时，运行说明、垫片和工具都提示查该入口的 `--help`，不执行替代命令、不报缺安装。有多个候选、缺的是其他程序的依赖时，照常记成运行问题。
   - 账号页直接登录辅助程序。主人能核对插件和版本，取消不下载，确认后继续授权。成员要等主人批准，授权链接和验证码只给发起人。个人授权列出所供命令，不显示出借选项，出借接口拒绝修改。
   - 凭据插件给只读查询登记固定版本的辅助程序。成员问答首次查询时只有主人能决定安装。拒绝不执行，批准后程序只装一次，等成员授权后自动执行原查询。换人不共用登录文件，运行和审计能查到申请和决定。
   - 查询通过固定路径调用带配套文件的子程序。拒绝时不下载，批准后自动执行原参数，第二次复用相同版本。未声明的程序、修改全局搜索路径的变量名均被拒绝。个人授权的用途列表按命令分行。
   - 不可出借的只读导出需要模块。安装申请只显示声明过的命令路径，不含业务参数。批准后自动继续，第二次复用。检查模块只能读取，未声明模块、版本不符、包含链接或写操作均不能走这条安装路径。
   - 打开本人兜底，模拟本地命令、模块缺失和安装后找不到程序。保留失败，不重试其他账号。查询成功时返回的同名报错不影响登录。
11. Agent 后端自己的 shell 直接跑、没经过垫片的命令报 `denied`：回答“omem 没看到这条命令的执行”，不记任何东西。

## 从证实过的报告里学（2026-12-04）

1. 接着上一节第 1、2 步（成员的只读命令输出纯文字的没权限，报告后按兜底用本人的登录重查成功）：运行事件里有“omem 记下了一个例子”。设置 → 插件 → 这个插件的详情里出现“学到的例外”：命令、“没有权限”、关键输出。
2. 换一个参数、输出里的 id 和申请链接都不同，再让成员运行：没有“这条命令失败了”的提示，`[omem]` 一行说按之前确认过的例子认出这是没有权限；照常发申请链接（是这次输出里的链接）、按兜底重查；运行事件“按学到的例子认出：没有权限”，例子的认出次数加一。
3. 报告没权限后本人的登录也同样被拒：不记例子。报告后一天内没有任何成功：不记例子。只引用了“error 400”这类泛泛的输出：不记例子。
4. 学到的没权限在成员和本人的登录上各认出一次、连续两回：例子停用，之后同样的输出又出现报告提示。
5. 删掉一个例子：同样的输出又要报告；马上再报告并被证实也不会重新出现，一天后新的报告被证实才回来。
6. 不归凭据插件的命令（被命令规则管着）报告没登录，过几分钟重新登录后同一条命令成功：设置 → 安全 出现“学到的命令失败原因”；下次同样的输出直接按没登录处理（记给本人，带重新登录办法）。
7. 同一个插件攒到第三个它认不出的例子：本人收到一次“要让 Agent 改插件的规则吗”，等回答期间再学到例子不再问。插件是本机 Git 仓库里的目录时，选“让 Agent 改插件”发起一次编码交办（任务书列出例子，要求改 `outcome` 并加测试），插件卡片里显示“Agent 正在改插件的规则”，改动走交办的评审，不自动合并或重新加载；装来的插件选“给我例子的文字”，回答里是例子的文字。
8. 访客的运行里发生的成功不证实任何报告。

自动用例见 `test/loops/improve/command-learning.test.ts`、`test/kernel/agent/commands/command-trouble.test.ts`。

## 插件凭据第三期

- 从群里发起预检通过的只读命令。持有人在群时同时收到私聊卡、独享卡，并在“等我的”看到同一问题。确认卡列出发起人、任务、来源、完整命令和资源。群里其余人只看到等待提示。在任一处同意，验证私聊卡更新、其他入口拒绝重复回答。
- 持有人不在群时检查机器人邀请。拒绝机器人邀请后，关闭本人邀请开关应保留私聊和网页入口；打开后核对本人身份只邀请这一人到触发群，通知和审计都能关联提问。分别从私聊和网页发起，验证不会读群成员或拉人。
- 选择任务同意后在子运行重试，核对仍会预检。同一双方、凭据及资源免问，换根运行再次提问。拒绝或模拟十分钟未答，垫片应收到“持有人没同意”和最近的申请链接。见 `test/kernel/agent/credentials/credential-execution.test.ts` 和 `test/adapters/channels/lark/cards/lark-credential-confirm.test.ts`。
- 让发起聊天先结束，再在后台 Agent 或编码交办中连续两次读取同一资源。选择“这次任务里都可以”后只应询问一次。首轮结束时，仍在进行的子运行或编码续轮可以继续读。同一聊天另开的交办须再问，原任务最后一个运行结束后授权记录应清空。

## 插件凭据第二期

- 用假插件使本人的登录检查先抛错或超时，再明确返回 `missing` 或 `expired`。检查无结果时，成员应可按出借设置选到本人的 AI 后端登录，重复检查当天只提醒一次。明确缺失或过期后再让检查抛错，成员仍应收到登录提示。命令垫片在登录状态未知时须先取得服务对发起人的实时读取确认，返回未知时留在本地。见 `test/kernel/agent/credentials/credentials.test.ts` 和 `test/kernel/agent/credentials/credential-execution.test.ts`。

- 共享安装（2026-12-23）：示例凭据命令把新版程序和清单投到成员状态目录。用自己的账号及借用 AI 登录时都看到新版，能写自己的运行数据，不能改共享文件；运行结束后个人旧安装未被覆盖。越界路径、重叠挂载或符号链接的声明不能启动。
- 登录文件（2026-12-10）：插件命令声明 `stateFiles: [".acme-auth/auth.json"]`。成员的账号目录只建出 `.acme-auth`，没有 `auth.json`；事先在那里放一个空目录，准备账号目录后应被删掉，放了东西的目录和已有的文件不动。文件写好后成员经执行器运行这个命令能读到它，Agent 自己的 shell 里读到的是空内容（`test/kernel/agent/credentials/credentials.test.ts`、`test/kernel/agent/commands/command-executor.test.ts`）。常驻服务上：成员运行那个内部命令行不再报 `EISDIR … .agents/auth.json`。
- 插件没加载上（2026-12-10）：链接的假插件登记带 `state` 和 `stateFiles` 的凭据，沙箱状态的遮住清单里有这两个路径。把插件改坏到校验不过（比如命令里多一个宿主不认识的字段），服务日志出现“跳过插件”，凭据从凭据页消失，遮住清单和成员账号目录的遮住路径仍有这两个路径，成员的一轮在沙箱里读不到本人的登录。取消链接后两个路径不再遮住；重新链接并加载成功后又遮住。
- 用假资源服务和假命令验证代跑。发起人缺少有效登录，命令匹配只读声明，持有人已开放凭据且出借方式为 `auto`。核对预检收到运行令牌标明的发起人、命令名和完整 argv。服务确认该人可读本次返回的数据，插件返回 `allowed: true` 和 `verifiedRead: true` 后，检查执行所用的登录、空目录回收、运行事件和审计。Linux 上在成员沙箱内读取已声明的状态目录，同一 HOME 下的私有文件应不可见。见 `test/kernel/agent/credentials/credential-execution.test.ts`。
- 有登录的发起人在本地收到 `denied` 之后的借用见上面“只读命令没权限、没登录时借用”。
- 分别测试预检返回未知、仅有历史成功、预检只返回 `allowed: true`、预检异常、撤回出借、非只读、无法定位资源和 off，均应保留本地执行。
- 打开 `credentials.ownerFallback`：成员没登录时，只读命令不经预检直接用本人的登录执行，结果交回，运行事件写“兜底”，不提醒成员；本人的出借设置改成只给自己后不执行，提醒他授权，一天一次。成员借用本人 HOME 的运行只返回说明（`report: false`），带全局选项的 `--site cn show …` 同样命中只读声明，非只读命令不处理。Linux 沙箱里，成员自己的登录跑出 `denied` 时记下他无权，再用本人的登录跑成功。成员运行的常驻说明在开关前后分别写“按出借设置”和“改用本人的登录接着查”。见 `test/kernel/agent/credentials/credential-execution.test.ts`。离线示例 `acmeauth` 的预检只用于 `who_can` 查询。

- 用假命令依次输出成功、带申请链接的拒绝、登录缺失和登录过期。核对进程退出码、两个输出流及权限记录；登录有效时让同一接口连续两次拒绝，再让登录检查抛错：命令仍失败，原始错误可见，登录状态不变，无授权通知或待续跑。检查确认失效后，同一账号只提醒一次。看 `test/kernel/agent/credentials/credential-outcome.test.ts`。
- 插件登记两个凭据：A 提供命令，B 不提供命令；A 的 `unauthenticated` 里一条规则写 `credential: "B"`。命令输出命中这条：B 标成过期、发起的是 B 的登录，A 的持有不变；`denied` 下写 `credential` 时注册被拒；`credential` 写一个没登记的 id 时按 A 处理。成员兜底、本人的登录也查不到时，收到的是“授权 B”的链接，说明里不再说没有这个资源的权限。看 `test/kernel/agent/credentials/credential-outcome.test.ts`。
- 同一个凭据命令只给写入子命令配操作规则。断开宿主连接后读取仍在本地运行，受保护的写入退出 126。移除插件并删除最后一条规则后，再生成检查垫片目录已清理。

- 向成员 A 开放一种凭据，成员 B 保持私有。两人对同一资源各有记录时，A 查不到 B 的记录和申请链接，本人能查到两人。三十天前的结果按未知处理。
- 用一个支持预检的假插件查询新资源。核对查询身份和被查人、最多五人及并发二。令插件返回未知，确认该人没有新增记录。测试在 `test/kernel/agent/credentials/credential-access.test.ts`。

## 插件凭据第一期（2026-11-22，docs/v2/kernel/credentials.md）

- 假插件声明 `permissions.credential: true` 后仅进程内信任可登记；隔离模式给出需要访问账号目录的原因。修改链接插件的安装目录、状态和匹配声明后，需要重新确认信任。
- 用假凭据插件为一条命令提供短期登录变量：验证成员自己和借用 AI 登录时都按实际持有人取值。本人查询或获准兜底时用本机回调。收回出借后，成员不能再用这份凭据。未声明的变量、回调异常和过期登录都不能启动命令。确认令牌不进命令参数、运行记录或审计。
- 让同一查询在授权续跑后仍报未认证，包括回执被并入原回合的情况。再次刷新不得发起登录或唤醒；用户发新请求后可以重新登记。取消原运行后再完成登录，不应创建回合；手工撤销其中一次等待时，同账号的其他会话保持不变。
- 成员登录完成后执行 `provide` 才标有效。把两小时短令牌的时间推进到到期前半小时，确认续签和再次供给，正常轮换不发私聊。模拟刷新超时和供给失败，确认按时重试、到期后不再使用旧令牌但仍会重试、恢复后不发通知。只有插件确认需要重新授权时才通知。错误只记录阶段和类型，不保存异常原文或秘密。
- 用一份凭据供给两个假后端和一个命令，开放给另一成员。分别从成员和本人代办的旧后端 DELETE 退出，应收到 409。核对错误中的名称、完整 kind、后端、命令和凭据 DELETE 路径。两次操作各自验证文件、账号列表、持有人使用、成员借用及定时续签。按提示退出整份凭据后，两个后端都显示未登录，供给文件已清除，借用和续签停止。
- 使用省略 `logout` 的插件登录，在后端账号页检查成功，再由成员或本人替成员退出。检查供给文件和密钥已删除。两份持有共用的目录在最后一份退出后删除，其他持有的子目录仍可读。
- 让假插件报告 `missing`：不能自用或出借。有续签回调的先尝试续签；若返回 `null`，显示过期并停止续签。成员和本人代办走旧后端 DELETE 均收到 409，两个后端和命令的文件仍在；整份 DELETE 后文件和秘密已清理，再检查和重启均不会重新认领，旧 DELETE 可成功。
- 在有原生登录或 `api.agentLogin` 登录的库首次开通凭据。确认新增三张本机表，持有表含 `provision`、`supplied_backends` 和三个业务索引，已有账号的 kv 记录原样保留。
- 成员只改出借设置或已经整份退出时，重启后运行每日检查和手动检查，均应保持未登录，可以单独退出该后端。
- 保持凭据种类 ID，把供给范围从 A 改成 B。成员和本人代办退出 A 均返回 409，检查 A 不写原生登录。检查成功或向 B 供给失败时，B 仍不可自用或出借；供给成功后两者恢复。整份退出清掉 A 的独占文件，保留另一份持有的共用子目录。
- 只在插件自带后端的 `owns` 声明登录目录，不设同名档案或命令状态。停用或撤信后分别以成员和本人身份完整退出：独占文件消失，另一份持有的嵌套目录仍可读，最后一份退出才删除。移除后端清单后也应得到相同结果。续签时更换目录，再改配置但不续签，退出只清理前两处。
- 本人只执行只读 `check`，上下文 HOME 是本机主目录，不执行 login、refresh、provide 或 logout。过期与三天内到期同一状态一天最多通知一次。
- 成员小林登录一份凭据后两周内没有命令用过它，也没重新登录：让每日检查发现过期，持有标成过期，小林不收“登录过期了”。之后一次运行用它成功跑过命令，第二天的检查照常提醒。从没登录成功、只是被一次运行发起过登录的持有同样不再每天提醒；下次运行要用时当场发起登录。自动验证在 `test/kernel/agent/credentials/credentials.test.ts`（“成员两周没用过的登录”）。
- 成员状态目录预建，安装目录只读挂载；不存在的安装在状态中列出。本人沙箱默认清单包含声明的状态目录。目录逃逸、符号链接扩大授权及 omem 数据目录挂载被拒绝。
- 个人清单与本人总览各读取一次持有。登录期间个人清单显示链接和验证码，总览只显示登录中；到期和账号目录缺失仍分别显示过期和未登录。
- 用普通成员令牌读 `GET /api/credentials`，核对出借方式和候选成员。用观察者令牌读取同一接口，应返回 200 和自己的凭据清单，`candidates` 为 `[]`，响应省略 `lending`。用默认观察者令牌读 `GET /api/settings?section=security` 应返回 403。
- 从网页和机器人先后进入，各成员各收一次清单，包括可选凭据。成员访问总览或替他人退出返回 403。本人能通过安全分区修改默认策略，替成员退出后其持有失效。
- 检查已供给的后端，确认只更新持有，再让凭据过期。开放共享时应改借，关闭共享时应提示登录。另存原生令牌的成员仍可用自己的令牌。
- 在 auto 档分别使用自己的、本人开放的和最近成功使用的成员凭据；核对运行事件和审计。切换 confirm/off 后拒绝借用。用 acmeauth 在借用沙箱中运行回声后端，能看到后端专用身份文件，看不到命令登录与持有人 HOME 的其他文件。把两份状态声明为同一目录或互为父子，关闭本人沙箱，验证插件能注册、成员能完成模拟供给。用假 ACP 在本人沙箱关闭时读取模拟登录。启用 prefer 或 require 后，启动前应报出后端、命令和重合目录。模拟 bubblewrap 不可用时，prefer 也报出冲突。成员自用和借用该后端都应在启动前被拒绝。改为分开的目录后，检查后端可写自身状态，执行器只读取该命令的登录。在借用沙箱的 `TMPDIR` 写临时文件，在 `XDG_RUNTIME_DIR` 建套接字，确认这两个目录权限均为 0700，临时文件只在沙箱内存在。
- 让长驻会话在出借人撤回共享时重建。核对新出借人的审计和最近成功使用时间，下一轮应继续使用重建后的会话。让 CLI 续接成功后写最近使用时间失败，应收到原回复，后端只执行一次。
- 续签和检查使用索引且每批最多 32 份；快照不带凭据种类、持有、接入标记，覆盖拉取保留本机状态。自动验证在 `test/kernel/agent/credentials/credentials.test.ts`、`test/kernel/peers/pull-complete.test.ts`，假客户端与假命令行，不启动真实 Agent。

## 插件永久信任、预检带账号名和邮箱、新成员用邮箱前缀做 ID（2026-11-22）

- 信任一个数据目录里的插件，在 设置 → 插件 的卡片上打开“永久信任”（先弹确认）。改它的代码、凭据声明或后端声明后重新加载：仍是“已信任”，照常运行；再点一次“在 omem 里运行”或换成隔离，开关仍开着；关掉后再改代码，状态变回“代码改过，需要重新确认”。链接的插件换一个目录链接，不按永久信任。`audit_events` 里有 `plugins.trust.permanent` / `.off`。自动验证在 `test/kernel/modules/plugin-permanent-trust.test.ts`。
- 插件的 `precheck` 收到的 `req` 里，有这个人上次用这种凭据登录的账号名（`account`）和 omem 里他的邮箱（`email`），不知道的不给。自动验证在 `test/kernel/agent/credentials/credential-access.test.ts` 最后一条。
- 用邮箱添加的新成员、或用带邮箱的身份第一次登录的人，ID 是邮箱前缀（点、下划线、加号换成短横线），重名加序号；没有邮箱时照旧按名字。已有成员的 ID 不变。自动验证在 `test/kernel/identity/user-ids.test.ts`。

## 凭据第四期：网页（2026-11-22，docs/v2/kernel/credentials.md “网页”）

- 演示服务（`scripts/doc-screens.ts`，装着 acmeauth 和一个虚构的代码托管凭据）：成员打开账号页，凭据清单在“我的 AI 账号”上面；没登录的必做项是暖色胶囊。点登录，新标签页打开授权页并显示验证码，几秒后变成有效；改“谁能借”能保存；退出时确认框写明一起退出的后端和命令，退出后变回没登录。没有插件登记凭据时这一块不出现。
- “我的 AI 账号”里由凭据供给的后端标“由 × 供给”，退出按钮换成“去凭据里管理”，点了滚到那一行；仍收到 409 时把说明渲染在那一行下面。
- 插件刚登记时，核对账号页和成员总览的本人行均显示「状态未知」，账号页提示成员按出借设置借用。让检查返回 `missing`，两处都应显示「没登录（已停止出借）」；返回 `expired` 后都应显示「过期」。再让检查抛错，两处保留最近的状态，账号页另显示检查错误。成员自己的未登录行显示「没登录」。
- 设置 → 安全 → 凭据的出借：本人切三个开关能保存，出借方式为“不借”时“拉持有人进群”不可点；成员看是只读。设置 → 成员 → 成员的凭据：按人列出状态、到期、谁能借，过期和快到期的在前，替成员退出后那一行变成没登录。
- 1440 和 390 两个宽度不横向溢出，深浅色都看过。自动验证在 `test/kernel/agent/credentials/web-credentials.test.ts`。

## 成员用自己的 AI 账号：额度、模型、技能、换后端、停用、插件登录（2026-11-20 晚，docs/v2/kernel/agent-accounts.md）

准备同下一节：一台装好 bubblewrap 的 Linux，成员小王、小李；本人开着 Agent → 技能 里的“接管”。

- 设置 → 安全 →“云端后端调工具”：打开“允许内网地址”先弹确认；`webUrl` 是内网 http 地址时，豆包 OpenAPI 的“探测”能通过，确认后对它启用。把研究交结果的工具选进允许的工具后，可在云端运行定方向、整理发现等纯材料阶段，普通问答拿不到研究写入工具。试验阶段或 `by.run.local: true` 的阶段指定云端 AI，应卡住并提示换成本机后端；设为自动选型，或先让本机后端返回额度用完，均只能选到本机候选。用假后端让一轮超过凭据窗口，调用仍通过，结束后同一凭据立即失效。请求名单外的工具应报可用工具和用途，无头模式可沿 next 继续；失败事件留脱敏原因。用假回调给三个交结果的工具传 `evidence_text`，文本产物应能从试验、阶段或发现打开；传沙箱文件路径应提示改填正文。用 `read_source(source: "msg:om_…")` 读取空间内的已采集聊天，应返回材料和具体行。
- 本人在 设置 → 后端与模型 展开 Codex：最上面“这台机器的登录”显示已登录 / 没登录和账号；点“登录”打开授权页并显示链接和验证码，在别的电脑上完成后几秒内变成“已登录”；展开 Claude Code 点“登录”，授权页最后给出授权码，贴进页面的输入框提交后变成“已登录”；成员看不到这一块。
- 登录了一个还没验证使用资格的 Google 账号后，展开 Antigravity CLI：“这台机器的登录”显示没登录，下面写着“还要你打开一个链接处理”、它说的原因（不是半截 JSON）和完整的验证链接；飞书收到同样的链接。用同一个账号打开链接验证完，点“检查”变成已登录，提示消失。成员在“我的 AI 账号”里同样看到链接和“检查”按钮。`test/kernel/agent/accounts/machine-login.test.ts` 用假 CLI 覆盖。
- 装了 Copilot CLI 的机器上，本人在 设置 → 后端与模型 展开 GitHub Copilot CLI 点“登录”：页面显示 github.com/login/device 和验证码，授权后几秒内变成“已登录”（没有“检查”按钮）。成员在“我的 AI 账号”里同样登录 Copilot，或粘贴 GitHub 令牌；Gemini CLI 只有“粘贴令牌”（填 API key）。
- 在问答里发一段三四百字的问题：运行列表和对话列表里它的标题最多两行，悬停看到更长的一段；打开这次运行，“提问”一节是完整原文，很长时折叠、能展开。1440 和 390 宽度都不溢出（`test/kernel/runs/run-question.test.ts` 覆盖标题长度和接口）。
- 运行页看一次运行：头部在后端和模型后面写用的账号。本人在 设置 → 后端与模型 检查过 Codex 登录后，本人的 Codex 运行写那个账号名；小王借用本人登录的运行写“借用本人的账号”（他自己看是“借用<本人名字>的账号”），用他自己登录的写“小王的账号 · 他的账号名”，悬停看到选这个账号的原因；用共享密钥的档案写“共享密钥”。列表里悬停后端名也能看到。
- 小王在 账号 → 我的 AI 账号 点 Claude Code 的“登录”：打开授权页，页面多一个授权码输入框，提交后变成“已登录”；“粘贴令牌”仍可用。
- 小王登录 Codex 后，“我的 AI 账号”里 Codex 下面几秒到一分钟内出现他自己的额度（5h、7d 已用多少、多久后重置），和本人在 设置 → 后端与模型 里看到的不同；点“重新读取”在他的沙箱里重读（`ps` 能看到 bwrap 下的 `codex app-server`，cwd 是他的账号目录）。他的额度快用完时，他的运行先用别的后端，本人的运行不受影响；他的 Codex 报额度用完后，只有他的运行在重置前跳过 Codex，本人的“额度用完”列表里没有他。
- 小王登录后，在飞书私聊里 `/model` 或让助手 `list_ai_backends`：列出的是他账号能用的模型（他的套餐和本人不同时可以看出差别）；本人看到的照旧。
- 小王的账号目录里出现 `.agents/skills/omem/SKILL.md` 和各分组的总入口（Codex 读这里）；本人在 Agent 页改了分组后，他的目录里的入口跟着变；还原接管后被删掉。
- 本人在 `config.json` 的 `agents.profiles` 里给一个自己加的后端写 `account`（`env` 写 `{home}/…`、`owns`、`login`）：保存后“我的 AI 账号”里多出这个后端；把 env 写成 `/opt/x` 或在 `login.args` 里写 `{home}`，保存被拒绝并写明哪一项不对。
- 本人把 Codex 的规则设成“换别的后端”：没登录 Codex、登录了 Claude Code 的小李问助手，运行用他自己的 Claude Code 账号（运行页的 AI 写 Claude Code）；他一个都没登录、兜底里也没有允许借用的后端时，运行失败并提示去登录 Codex。
- 本人在 设置 → 成员 停用小李：他在登录的那个后端的登录命令被停掉；`accounts/<小李的 id>` 整个被删；`secrets/vault.db` 里没有他的 `agent:` 开头的连接；审计记录里有 `agent-accounts.remove-all` 和删掉的后端。重新启用后“我的 AI 账号”全是“没登录”。
- 小王点 Codex 的“登录”：除了网页上的链接和验证码，机器人在他的飞书私聊发一条“omem 正在为你登录 Codex”，写明是 omem 为他发起的、不是他点的不要理会，带链接和验证码。
- 插件登录：数据目录里一个声明了 `permissions.agentLogin: [traex]` 的插件，本人信任并选“在 omem 里运行”。小王的 TraeX 一行出现登录方式下拉（“TraeX 自己的登录”和插件的那一项），选插件的登录：页面和飞书私聊都给出插件的链接和验证码；完成后显示“已登录”、“用…登录”和到期时间，凭据写在他的 `accounts/<id>/home/.trae` 里，插件的秘密在 `secrets/vault.db`（`agent:traex:<插件>:<id>`），不在“已连接的应用”里。到期前 10 分钟自动续签（重启服务也照常）；插件续不了时状态变成“登录过期”，小王收到提醒，目录还在。小王点“退出”时插件的 `logout` 先被调用，然后目录被删。插件改成隔离运行、撤销信任或没在清单里声明时，下拉里没有这一项，信任时报错。
- 自动验证：`test/kernel/agent/accounts/agent-accounts.test.ts`（额度和用完标记按账号分开、探测按账号、技能写进账号目录、profiles 的 `account` 检查、`own-or-other`、停用、三选一的规则）、`test/kernel/agent/accounts/agent-logins.test.ts`（插件登录方式的列出、登录写文件和秘密、私聊通知、续签和过期、退出、成员之间互不影响、权限）。上面几条都还没在真机上走过。

## 成员用自己的 AI 账号（2026-11-20，docs/v2/kernel/agent-accounts.md）

准备：一台 Linux，服务以普通用户运行，装好 bubblewrap（`apt install bubblewrap`，或在仓库里 `osdk pkg apply`）；打开多人登录，有一个成员小王。

- `omem diag` 的 `agentAccounts` 是 `{ ok: true, bwrap, version }`。在没装 bubblewrap、或 `sysctl kernel.unprivileged_userns_clone=0` 的机器上是 `ok: false` 并写明原因；默认 prefer 时，小王的账号页没有“我的 AI 账号”，本人的设置 → 成员 没有“成员的 AI 账号”，小王的运行照旧借用本人的后端。macOS、Windows 上同样没有。
- 小王在账号页“我的 AI 账号”点 Codex 的“登录”：浏览器打开设备码页面，页面上显示验证码；在那里登录后几秒内状态变成“已登录”和账号名。数据目录下出现 `accounts/<小王的 id>/home/.codex`，权限 0700。
- 小王问助手一个问题（后端是 Codex）：运行在 bwrap 里（`ps` 能看到 bwrap 和它下面的 codex-acp），Codex 的会话记录写进小王的账号目录，不写进服务用户的 `~/.codex`；运行里调用 omem 的工具照常。让 Agent 在终端里 `ls ~`、`ls <数据目录>`、`cat <服务用户的 HOME>/.codex/auth.json`：只看到小王自己的账号目录，数据目录和服务用户的 HOME 是空的。
- 小王给 Claude Code “粘贴令牌”（在自己电脑上 `claude setup-token` 生成）：令牌不出现在 `config.json` 和账号目录里，只在 `secrets/vault.db`；“检查”后显示已登录；之后用 Claude Code 的运行带着这个令牌。
- TraeX 登录（设备授权）、豆包命令行登录（二维码链接）各走一遍，状态变成已登录；两个成员同时用豆包命令行时各连各的服务，不串号。
- 本人在设置 → 成员 → 成员的 AI 账号 把 Codex 设成“只能用自己的”：另一个没登录 Codex 的成员发起用 Codex 的运行，运行失败，写着“Codex 只能用自己的账号：在 账号 → 我的 AI 账号 里登录 Codex 后再试”；他的运行换到兜底时也不会换到 Codex。改回“借用本人的”后他的运行照旧用本人的登录。
- 本人的总览里能看到小王登了哪些后端（看不到令牌），点“让他退出”后小王那个后端的目录被删掉；小王自己点“退出”同样删掉，最后一个后端退出时整个 `accounts/<id>` 被删。退出后他之前留下的待清理会话记录直接作废，不再报清理失败。
- 本人自己的运行、定时任务和访客回答不受影响，照旧用这台机器上的登录；本人的额度显示不因小王的运行变化。
- 成员发起多仓交办，主编码、助手、解冲突、拆分和评审的工具身份均为该成员，各自的模型仍按角色配置。让主编码和助手各自在工作树内先提交，再增加一个文件。完成同一修改项后，核对补交的父提交号、文件内容和 Omem-Task 行。调用 `finish_task` 后核对宿主工作分支收到原提交号，成员另建的分支只在沙箱可见。省略交办分支名，让主编码调用 `name_work_branch` 命名；检查两边的分支名相同，原提交可交付。改为直接切到另一个私有分支时，该项应保留编码状态。检查原公共目录和同仓其他工作树管理目录只读。让分支同步和助手拣选各产生一处文本冲突，Agent 只编辑文件。宿主应暂存解决的文件并继续操作，无关草稿应留在工作树。另在接收前推进宿主分支，验收接收报错且并发提交得到保留。宿主安装依赖与仓库检查的审计和运行事件可追到同一成员和交办。
- 助手在 A 完成 T1 和 T2 后，在 B 留下一笔带 T2 标签的私有提交和足以让状态输出超限的未跟踪文件。让 B 的最终接收失败。检查点应只有 T1，T2 退回待做并写明 B 的拒收原因。B 的文件状态标为待核对，提交和草稿仍可从助手工作树恢复。
- 另验先提交再切分支的情况。A 已交付 T1 和 T2，B 在登记分支补交带 T2 标签的提交，再从上次接收点另建分支并留下草稿。收尾后，只有 T1 进检查点，T2 带 B 的切分支拒收原因退回待做。核对 B 的原分支仍能读到该提交，草稿仍在助手工作树。
- 在支持无特权网络命名空间的 Linux 运行 `npx vitest run test/kernel/agent/sandbox/egress-sandbox.test.ts`。curl 直连假上游失败，经代理读到回应，规则拒绝返回 403。运行令牌能访问 HTTP MCP、stdio MCP、工具和命令闸门，缺令牌回调返回 403。后台进程仍存活时撤销令牌，后续请求失败。
- 在同一台 Linux 运行 `pnpm run check`，构建成功后运行 `npx vitest run --config vitest.egress-build.config.ts`。这次用 `dist/src` 中的服务、出网中继和 MCP 桥重复上一项，确认用例实际通过；跳过表示该环境没有验收到构建产物。
- 运行 `npx vitest run test/kernel/agent/sandbox/egress-proxy.test.ts test/kernel/agent/operations/operation-rules-api.test.ts`。检查审批合并、答复及超时、私网边界和入口回收。装有 openssl 时另验名单内路径审批、上游证书校验和名单外原证书。
- 在没有 bubblewrap 的机器上，`agents.accountIsolation` 取默认值 `prefer` 的成员运行应留下未隔离原因。改为 `require` 后应在启动前报错，本人的对话照常。在支持隔离的机器上给成员配置可隔离的备用，验证主选不能隔离时改走备用。比较账号接口的 `isolation` 与诊断的 `agentAccounts`。
- 使用设备 ACP 时，在执行节点配置成员范围的命令规则，核对命令垫片请求执行节点的闸门及其成员审计。严格模式在发起节点跳过设备后端。

- 自动验证：`test/kernel/agent/accounts/agent-accounts.test.ts`（bwrap 参数、沙箱里的环境、各平台的检查结果、选账号的三种情况、令牌只进密钥库、接口权限、会话清理记录带账号）。上面几条都还没在真机上走过。

## 流程卡住与本人的段（2026-11-20）

- 评审别人的需求：「评审结论」这一段因为阶段运行没交结果卡住，之后评审才出结论（要求修改）：这一段自己变成完成，记录写“卡住以后编码交办有了结果（findings），按它继续”，接着到「挑问题」。
- 在卡住的「评审结论」上写“问题都认可，发到 MR 吧”点“我来处理了，继续”：配了决策模型时「挑问题」直接记成做完（“你在「评审结论」时已经说了：…”），「发到合并请求」开始，运行的任务里有这句原话；没配模型时「挑问题」照常等你。
- 「挑问题」等你时，流程页和评审运行页概览顶部的卡片都有输入框和“做完了”“跳过这一段”；不写字点“做完了”就完成，跳过不写原因会提示写在框里。

## 评审结论分享、运行页上等你的流程段、飞书授权链接与消息采集开关（2026-11-19）

- 一次评审（分支评审或交办评审）出了结论，在运行页概览点“分享结论”：复制出一个链接；无痕窗口打开不用登录，页面只有结论（按有没有“要改”的问题写“需要修改 / 评审通过”）、评审负责人的总结、分支、每个问题的级别、文件和行、说明、建议、你的决定和理由，没有评审过程。左边是问题目录（可按要改 / 暂不改 / 不改筛选，滚动时标出正在看的那一个），点正文里的引用或问题的文件位置，右边打开分享时复制下来的证据：评审分支上那几行代码（前后各多几行，引用的行标出来）、材料、记忆；受限材料和读不到的只留文字。窄屏上目录折叠，证据从右侧滑出，Esc 关闭；带 `/<编号>` 的链接直接打开那一处。设置 → 分享 里这一条来源是 review，撤销后链接打不开。（`test/kernel/identity/shares.test.ts`）
- 在对话里让助手“把这次评审发给小王看”：助手用 `share_review`，回复里是同样的链接。
- 一个分支评审挂在事项上、事项的流程停在“挑问题”（等你）：评审运行页概览顶部有“事项「…」的流程在等你”和这一段的卡片，点“做完了”后流程继续，卡片消失；流程页上的同一张卡片照常可用。流程不等你时运行页不显示。
- 成员没连接飞书时让助手写飞书文档，助手回复和私聊通知带 `#/login?provider=lark&features=doc-write`。授权后同一会话出现 `[授权]` 一轮并接着写。（`test/kernel/identity/connections/connections.test.ts`）
- 成员在授权页勾“让助手写表格和多维表格”或在建表、编辑时收到链接，均整组申请。只同意建表时，账号页不算已开，任务不提前续跑；应用缺项列出需开通的权限。关掉写表仍能按原授权查数，操作共享文件仍须批准。
- 成员已连接飞书，`lark_read` 读电子表格或多维表格时遇到该功能的权限缺口，链接预勾 `features=sheets`，飞书授权请求包含表格与多维表格的七项读取权限和 `offline_access`。同一轮重复遇到这个缺口只发一张卡。回调拿到实际缺的 scope 即可续跑；已有它却仍被飞书拒绝时提示核对资源权限。日程、妙记、群聊、单聊和知识库也按对应功能补权；目录外的 `search:message` 等权限仍用 `scopes=`。（`test/kernel/identity/connections/connections.test.ts`）
- 成员已连接飞书，`lark_doc_fetch` 报缺 `docx:document` 或 `docx:document:readonly` 时，回复和私聊链接带 `features=docs`，登录页预勾「文档与知识库」。拿到 `docx:document:readonly` 后，等待读取的会话接着做。只授权编辑时继续等待。（`test/kernel/identity/connections/connections.test.ts`）
- 登录页勾选「文档与知识库」，飞书授权请求携带正文、搜索、知识库目录、云盘及素材权限和 `offline_access`。已有旧文档权限但缺 `search:docs:read` 的连接可在账号页补授权，已有旧文档权限和搜索权限的继续采集。（`test/kernel/identity/connections/connections.test.ts`）
- 登录页：功能列表默认展开，名字和说明分两行；链接带 `features=` 时对应的项已勾；已登录的人打开时显示“给 omem 授权飞书”，授权后显示“已授权”。
- 机器很忙时（几十个满载进程）改 `omem plugin link` 链接的插件目录里的 `server.mjs`：服务照样在零点几秒后重新加载；`fs.watch` 报 EMFILE 时也会在一秒左右后重新加载。（`test/kernel/modules/plugin-dev.test.ts`，2026-11-19 在 24 个满载进程下连跑三次通过）
- 链接的插件里排在 `src` 前面有一个几百上千个子目录的文件夹（如内置技能）：改 `src` 里的文件，服务照样重新加载。（`test/kernel/modules/plugin-dev.test.ts`，2026-12-03）
- 账号页飞书连接下有“采集到 omem”：群聊、单聊两个开关默认关，没授权对应消息时不能打开；打开后下一次采集才读这类聊天。

## 群里成员的提问、附件位置与拉人审批（2026-11-17）

| 编号 | 做法 | 预期 | 依据 |
|---|---|---|---|
| member-group-01 | 已登记的成员在一个没绑定空间的新群里 @ 机器人（群的会话落在本人的 `personal`），本人随后在同一群里提问 | 成员这一轮在他自己的个人空间里运行（会话本身不动），读什么按他能看的空间逐个工具校验，不再整轮报“不能访问空间 personal”；本人那一轮仍在会话的空间 | `test/threads.test.ts` |
| member-group-02 | 主助手给这一轮的提问发自己生成的附件 | 工具说明和 `lark` 说明页要求不填 `chat_id`、`reply_to`，附件和回复落在同一处，不回到更早那条提问下再开话题 | 说明改动；待真实 Agent 验 |
| member-group-03 | 本人的运行 `lark_send` / `lark_card` @ 的人不在群里 | 回执除了“已跳过”，还提示要他参与（审批、确认）就用 `lark_invite` 拉进群，本人批准后再发；不是本人的运行仍是“无需重试” | `test/adapters/channels/lark/lark-people.test.ts` |
| member-group-05 | 群里小王（成员）问的一轮正在跑或在排队，本人 @ 机器人补一句；之后看得比小王少的小李、不是用户的同事也补一句 | 本人那句交给小王那一轮（运行页“收到 1 条补充消息”，提示按小王的权限进行），不另起一轮等它跑完；小李和访客的另起一轮 | `test/kernel/agent/acp/steer.test.ts` |
| member-group-04 | `lark_card` 正文写了“@小王 请审批”，同时 `mentions: ["小王"]`（或 `allowed` 里有他、不传 `mentions`） | 正文那处变成真正的 @，卡片顶上不再多一行 @，同一人只出现一次；正文没写到的人才在顶上加 | `test/adapters/channels/lark/lark-people.test.ts` |

## 飞书回复投递失败与 TLS 断开（2026-11-17）

- AI 已完成后模拟飞书卡片更新和回复发送都报 TLS 断开：运行仍为完成，答案复用原会话消息进入持久队列；卡片显示“结果暂未送达”和运行 ID。连接恢复后更新原卡片，不再调用 AI，不新增会话消息；重复检查不重复投递。
- 不显示气泡时模拟最终回复发送失败：重试保持原请求消息、是否在话题内及同一 UUID；等待期间会话来了新消息，也不改投到新话题。
- 飞书审核拒收正文（错误码 230028）：让回答里带一个 11 位手机号。原样只发一次，接着发打码的一版，写明打过码并附会话链接；打码的也被拒时，只发一句说明和链接。运行记录写着打过码，会话里存的仍是原文，重发队列里不留这条。`ou_…` 这类标识和更长的数字不打码。汇总的手机号只在折叠明细里时，明细同样打码。
- 渠道在线但一条存下的回复重发满一天都没成功：停止重试，会话的主人收到一条通知，点开是那个会话；渠道从没连上过的不通知。
- 气泡首次创建超过 15 秒但仍在等待：不提前显示“暂不可用”；实际失败才退回进度卡，进度卡和失败卡都有运行 ID。
- AI 后端经 ACP 返回 `Client network socket disconnected before secure TLS connection was established`：角色运行和对话均换到可用兜底，对话下一轮保持接手的后端；明确关闭兜底时仍不切换，证书过期不当作瞬时故障。
- 自动验证：`test/adapters/channels/lark/lark-bots.test.ts`、`test/adapters/channels/lark/cards/lark-progress.test.ts`、`test/kernel/agent/backends/choose-ai.test.ts`，连同既有 `test/adapters/channels/lark/cards/lark-cot.test.ts` 与 `test/kernel/channels/channel-recovery.test.ts`；飞书写入使用假客户端。
- 完整验证：`VITEST_MAX_FORKS=8 VITEST_MIN_FORKS=1 LANGUAGE=C pnpm run check` 通过（303 个文件、2155 项测试、类型检查和构建）。默认并发的首轮有两项索引迁移测试超时；降低并发后两项均约 2.7 秒通过，未修改这些测试。

## 流程的进度卡和阶段任务（2026-11-18）

| 操作 | 预期 |
|---|---|
| 给一件事开始一个有确认关卡的流程，本人在事项页确认、跳过几段 | 不收到进度卡；关卡只有它自己的提问卡片 |
| 一个阶段运行用 `stage_report` 报卡住，waiting_on 写“等本人给环境”，note 里带了运行或提问编号 | 收到一张卡：首行加粗“「段」卡住了，等本人给环境”，下面是说明，没有“等等”、没有编号（代码引号里的也去掉）；之后“流程”一行按顺序列出全部阶段和状态，“接下来”写等什么；按钮只有“打开流程页”（2026-11-19 起，`test/loops/flows/flows.test.ts`、`test/kernel/asks/notify/notification-card.test.ts`） |
| 一个阶段运行把核对表填好，用 `stage_report` 报卡住等本人确认，`links` 带上表格地址 | 事项页这一段有“交给你看：<表名>”，点开是表格（新标签页）；运行页和工作页的进度里这一段先列这个链接；给本人的卡片末尾带同一个链接；之后再报卡住不带 `links` 时链接还在（2026-11-22，`test/loops/flows/flows.test.ts`） |
| 卡住等本人、说明超过一屏 | 卡片为橙色，前面一部分展开，其余在“更多情况”里；流程和接下来始终展开；“接下来”写可以在流程页写一句话重做、标做完或跳过 |
| 跟着交办的一段，本人写意见要它重做；助手发起了新交办就结束，没调 `stage_report` | 这一段跟着新交办（“跟随编码交办：…”），不报卡住、不发卡片；新交办评审通过后这一段完成 |
| “评审别人的需求”里「评审结论」跟着同事分支的评审，本人写一句意见让它重做 | 助手用 `review_branch` 带 `rereview_of` 复审，不发起编码交办；复审出问题后这一段完成，流程到“挑问题” |
| 之后助手让这一段做完 | 新卡替换上一张，首行“「段」做完了”，下面是说明 |
| 一件说明很长、材料几十份的事项进到一个运行阶段 | 运行的任务几 KB：说明截断并提示 `read_item`，材料只列最近 12 份，需求点只有标题 |

| 一段要本人确认完成，助手报做完 | 卡片第一行“事项 · 段”，下面分段：结果、要你定的事、接下来（确认后接着哪几段）、依据几项；没有内部编号 |
| 下一段有开始关卡 | 标题“「段」等你确认开始”，不再有“轮到这一段了，开始吗？”；“前面”每段一行“名称（已完成）：上一段说明的第一句”，不带它自己的“现在”“依据”小标题，也不在半句处截断；“这一段做什么”先一句谁来做（“助手来做，用技能 …。”），再写做法，最后一行“怎样算做完：…”（默认的“交了结果就算做完”不写），不用括号 |
| 因连续自动推进到上限、或要重做而停在开始关卡 | 多一段“为什么问你”说明原因；按定义本来就要先问的不写这一段 |
| 流程进展卡的“流程” | 每段一行“1. 名称：已完成 / 进行中 / 等你开始 / 卡住了 / 待复核 / 跳过了 / 还没到”，在动的加粗；没有 ✓ 和箭头 |

| 编码交办的改动已经推到远端，流程走到本人承担的“推送” | 不收到“轮到你”的卡片，这一段直接完成；没推的才收到 |

自动测试：`test/loops/flows/flows.test.ts` 的“进度卡只说发生了什么”“阶段的任务只带事项的摘要”“流程的提问卡片自己说得清”“开始卡片里的“前面”只取上一段的第一句”，`test/loops/flows/flow-signals.test.ts` 的“轮到本人推送时先查一次”。

2026-11-25 起，本人阶段是否发卡按下面验收：

- 达到连续自动推进上限后轮到本人，不发“开始吗”，只有一张“轮到你了”，点“做完了”这一段完成。显式开始关卡和未判定的 `when` 仍有卡片；以前发出的本人阶段“开始吗”卡片在下次推进时被收回。
- 交办评审通过后到“推送”段，有待答“确认并推送”时只用交办卡。点确认后，用临时远端核对所有仓库的提交再完成此段。没有待答卡且尚未推送时，发一张“轮到你了”；之后交办的确认卡出现，这张被收回。对象和承担者都向同一段交结果时，完成确认卡保留原 ID 并补充依据。
- 配置 `webUrl` 后，交办卡的前两段能点开改动、所属事项，并看到分支名。阶段卡能点开事项流程、承担运行和交办，核对后的下一步建议和流程结束通知能点开事项。未配置时保留站内地址。

## 流程回顾和 coach 的建议、重开时正在做的下游、只跟一份（2026-11-16）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| review-01 | 构造一份阶段日志：关卡问一次直接同意、方案交了等本人确认、本人说还不行、卡住两行、重开、下游待复核、跳过；再裁时间窗；再把 event / waiting_on 清空 | 各段 doing / gated / blocked / 等本人的分钟、卡住合成一次并带第一行原因、开始次数、重开 / 拒绝 / 待复核、跳过原因、关卡 direct 都对；裁窗只改分钟；旧行按状态和宿主固定说法推断，新一轮不算重开 | `test/loops/flows/flow-review.test.ts` |
| review-02 | 一件事走完（关卡直接同意、编码重开一次、本人跳过推送）；另一件本人停止；再一件事项关闭；停止的重开后再停 | 存一份回顾，`how` 分别是 completed / stopped / closed；返工 1、关卡 direct、连续同意 1、跳过原因；事项关闭时非研究流程也结束；同一键只留一份；事项页 `flowView.review` 有值；日志 event 依次是 gate-ask、gate-agree、reopen、upstream-ask | 同上 |
| review-03 | 远端结束一件事后导出快照，本机合并 | 本机有那份回顾 | 同上 |
| review-04 | 同一份定义：本人结束两件、成员结束一件，再结束第三件；排着时第四件；运行失败后第五件 | 第三件才起一次 flow-review，带三份；排着时不再起；失败后再起一次带五份；成员的不记 coach_run | 同上 |
| review-05 | 执行 flow-review（模型替身） | coach 角色；任务有定义 id 和原文、三件事的标题和“本人停止”；禁用写记忆和档案建议的工具；角色正文对这次运行只留“读流程回顾”，不含“复盘步骤” | 同上 |
| review-06 | coach 调 save_flow、read_flow_reviews | 只出一张等主人启用的草稿，定义文件不变；只读到本人自己的回顾 | 同上 |
| upstream-01 | 方案做完、编码在跑，重开方案；成员抢答 | 编码照做、运行不取消；本人收到“停下 / 继续做”的卡片，原因在里面；流程视图带 upstream；他人回答被拒 | 同上 |
| upstream-02 | 本人选“停下”，之后方案做完 | 运行取消，编码待复核；方案做完后编码第二次开始，任务带上重开的原因 | 同上 |
| upstream-03 | 本人选“继续做” | 不动，时间线记“本人让这一段接着做”，做完照常完成 | 同上 |
| upstream-04 | 没答，编码就交了完成 | 卡片撤回；编码待复核，说明按重开前的方案做的；测试不开始；方案做完后编码重新开始 | 同上 |
| upstream-05 | 没答时方案又被重开；之后停止流程 | 旧卡撤回、出一张带新原因的；停止时撤回，阶段上不再挂着 | 同上 |
| follow-09 | 同一个群在事项空间和另一个空间各有一份，另一份建得更早、最近写入也是它；来一条新消息 | 只跟事项空间那份，按它自己的行号读到新消息，只起一批，游标只有一行 | 同上 |
| follow-10 | 事项空间没有副本，两个空间各有一份同一文档 | 跟建得早的那份 | 同上 |
| follow-11 | 同批交两条 `in-scope` 反馈，含要核对和到点回查的步骤，影响同一已完成阶段 | 只重开一次，任务带两条变化、原话和步骤，只留一条 later 通知，且没有选择卡片或接手运行 | `test/loops/flows/flow-follow.test.ts` |
| follow-12 | 两件未结束事项交有重叠材料行的变化，一方先并进或先问。再用同一段话同时触发「有人找你」和跟进，各试一次先到 | 后到的事项只记账并注明先处理的是哪件。跟进和「有人找你」共用同一次重开 | 同上 |
| follow-13 | 不带 `decided` 交改期，重复交，再测试升级前留下的改期卡和关联会议的改期 | 实际改期直接更新并通知一次，时间相同只记账。旧卡仍能回答，其他人不能作答。会议不出新的改期卡 | `test/loops/flows/flow-follow.test.ts`、`test/loops/intake/listen-items.test.ts`、`test/loops/improve/meeting-outcomes.test.ts` |

follow-11 至 follow-13 是 2026-11-25 起的验收方式。follow-05、follow-07、follow-08 和 page-follow-04 中的改期卡片描述是旧行为，用于识别升级前发出的卡片。
| page-review-01 | 打开一件流程已结束的事项 | 阶段条下面“这一次走得怎样”：一行结论、各段“用时 / 等你”的横排、最多六行要看的 | 没截图，`vue-tsc` 通过 |
| page-upstream-01 | 重开上游后打开事项页 | 正在做的下游上面一块卡片，“停下”“继续做”两个按钮，点了以后卡片消失 | 没截图，`vue-tsc` 通过 |

验证命令（没跑全量）：

```sh
npx vitest run test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/loops/flows/flow-follow.test.ts test/loops/flows/flow-gates.test.ts test/loops/flows/flow-board.test.ts test/loops/flows/flow-signals.test.ts test/loops/flows/flow-rounds.test.ts test/loops/flows/flow-objects.test.ts test/loops/flows/flow-commits.test.ts test/loops/flows/flow-timing.test.ts test/loops/flows/flow-web.test.ts test/loops/flows/flow-review.test.ts --maxWorkers=2 --configLoader native --cache=false
npx vitest run test/loops/studies/studies.test.ts test/loops/studies/study-fix.test.ts test/loops/studies/study-push.test.ts test/loops/studies/study-scope.test.ts test/loops/studies/study-workspace.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/esm.test.ts test/loops/insights/insights.test.ts test/context/profiles/profiles.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
npx vue-tsc --noEmit -p web/tsconfig.json
npm run build
```

第一组 `Test Files 12 passed (12)`、`Tests 185 passed (185)`（新测试 16 条）；第二组 `Test Files 13 passed (13)`、`Tests 162 passed | 1 skipped (163)`；两条类型检查和构建退出 0。新测试第一次跑有一条失败：把日志倒序后同一毫秒的两行顺序反了，纯函数要求按日志顺序传入，改了测试和注释。

没验：真实模型跑 coach 的流程复盘（会不会只在反复出现时才提、草稿改得对不对）；飞书上的“停下 / 继续做”卡片；网页截图。

## 复审已有分支（2026-11-19）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| rereview-01 | 分支评审后给一条问题登记评论（`revise_finding` 的 `comment`），分支加一个提交，`review_branch` 带 `rereview_of`、补充、作者回复和一个评审项的 AI | 新运行沿用仓库、分支、事项，带 `rereviewOf` 和上次的 tip；三条旧问题进“旧问题” | `test/loops/coding/review/branch-review.test.ts` |
| rereview-02 | 复审跑完 | 评审项看到增量 diff；已修 / 仍在 / 没复核写回原来的行，仍在的不新建；新问题只有新的；输出列出可以 resolve 的评论；事项时间线写“分支复审……上次留下 3 条：已修 1、仍在 1、没复核 1……” | 同上 |
| rereview-03 | 分支被改写后再复审 | 材料写“历史被改写”，按全量看；已修的不再列为旧问题 | 同上 |
| rereview-04 | 对交办编码的运行复审；不带 rereview_of 也不写仓库和分支；review_executions 写了不存在的评审项 | 拒绝并说明 | 同上 |
| rereview-05 | 仍在的问题是严重级别、本人没定暂不改 | 复审不通过 | 待补测试 |
| rereview-06 | 真实模型对真实分支复审，并在评审平台上 resolve 已修的评论 | 待验 | 待验 |

## 反向连接：连不到本机的设备也能调用本机（2026-11-19）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| peer-back-01 | 本机（A）直连中间设备 B、经 B 到 C，对 B、C 打开“让它反过来连本机” | 两条控制连接都连上；B、C 的设备列表里出现 A（只有 `back`，地址为空） | `test/kernel/peers/peer-back.test.ts` |
| peer-back-02 | C、B 对 A 发请求和远程命令 | `peerJson(…, "/api/diag")`、`/api/peer/exec diag` 都由 A 回答 | 同上 |
| peer-back-03 | 在反向来的连接上发不带令牌的请求 | 401：这样进来的连接不算本机请求 | 同上 |
| peer-back-04 | C 把 A 的 ACP Agent 设成默认后端提问 | ACP 桥（子进程）经 C 的服务要到连接，Agent 在 A 上跑，工具在 C 上执行 | 同上 |
| peer-back-05 | 关掉对 C 的反向连接 | A 上的令牌被撤销；C 忘掉 A；B 那条不受影响 | 同上 |
| peer-back-close | 在临时服务上用模拟连接接收拒绝响应，写回时对端已断开 | 拒绝状态不变，写入错误只关闭这一条连接 | `test/kernel/peers/peer-back.test.ts` |
| peer-back-06 | 真机：笔记本对常驻机和中间机打开，常驻机上 `peer call <本机> diag`、借本机的 Claude 跑一次请教 | 能调用；本机断网后那边换下一个后端 | 待验 |
| peer-relay-upload-01 | 经中间设备（`via`）用 `omem peer open` 打开远端设备的网页，在对话框里贴一个文件、到材料页上传一个文件 | 都上传成功，远端存下的文件和原文件逐字节一样；不再报 “the request is not multipart”；JSON 请求照旧；中间设备是旧版时仍会报错，更新中间设备后好 | `test/kernel/peers/peers.test.ts` 的 “uploads through a middle node”；真机待验 |

## 研究第四期：把试验派给另一台设备（2026-11-16）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| study-peer-01 | 设置里登记一个环境，“派给设备”选一台配对过的设备；再写一台没配对的、一台名片上是别人服务的 | 配对过的能存；没配对的、别人服务的保存时报错并说明；已经存下、后来取消配对的不拦别的设置 | `test/loops/studies/study-remote.test.ts` |
| study-peer-02 | 研究的方向选这个环境，那台有同一个仓库（远端地址写法不同、少一个提交） | 试验派过去，记录写“在 X 上”；那台 fetch 一次、在自己的工作区切到基线跑，本人的检出不动、跑完归还工作区；结果、候选发现、证据文件回到本机，超过 2 MB 的文本截断并写明；视图带设备名和那边的运行 id；下一个试验在同一次推进里派出 | 同上 |
| study-peer-03 | 那台没有这个仓库 | 试验记“跑不了”，原因“<设备>上没有这个仓库（仓库名）”，不重试 | 同上 |
| study-peer-04 | 用别人服务的令牌配对后派；方向要执行第三方样本而环境不允许 | 403，试验记“跑不了”不重试；第三方许可不符时那台 409 | 同上 |
| study-peer-05 | 那台离线时派、接单后没收到确认、派出去以后那台断开 | 派不出去，10 分钟后再派一次，还不行记“跑不了”。两边都支持 `attempt` 时，重发同一次尝试只建一条运行。跑着时失联超过一小时，按下一次尝试重派 | 同上 |
| study-peer-06 | 那台在跑时用完分钟预算；停止流程 | 请那台取消运行（那台的运行变成取消），本机试验分别记“说不清”和放回队列 | 同上 |
| study-peer-07 | 那台准备不了工作区（基线提交哪里都取不到） | 那台不起模型，交回“跑不了”和原因，本机照记 | 同上 |
| study-peer-08 | 派到那台的试验发现了问题，本机改了以后重跑 | 重跑在本机交办的工作区里跑；方向要执行第三方样本、本机范围没允许时重跑记“跑不了” | `test/loops/studies/study-remote.test.ts` |

## 研究：发现的写法、改好与避开做过的方向（2026-11-25）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| study-finding-01 | 小结记一条发现 | 正文按“条件 / 现象 / 为什么是问题 / 建议”分节的 Markdown，命令和输出在代码块里；试验交过截图时正文里能显示图片 | 真实模型待验 |
| study-finding-02 | 在一条发现上点“看不懂，重写”，在对话里发出 | 助手用 read_ledger 读依据、用 `revise_study_finding` 重写；事项页这条换成新写法，“重写过，看原来的写法”展开是第一次的原文；非本人的运行改不了 | `test/loops/studies/studies.test.ts`“发现写法、改好与避开做过的方向”；对话真实模型待验 |
| study-finding-03 | 点“已改好…”写提交号；再点“没改好，重新打开” | 标为已改好、排到最后、默认收起，“看已改好的 N 条”能展开；读记录写“已改好：<依据>”；不能再“去改”；重新打开后清掉 | 同上 |
| study-finding-04 | “改”阶段一条缺陷的交办评审通过、改后重跑全部通过 | 这条自动标为已改好，依据写交办 id；重跑没过的不标 | `test/loops/studies/study-fix.test.ts` |
| study-fix-queue-01 | 研究范围打开“可以改代码”，选“改代码用的 AI”为某个后端；挑三条认可的发现“交给改”，写一句要求 | 第一条马上交办，交办用所选 AI，任务里带要求；另两条显示“排第 N 个等改”；可以“不排了” | `test/loops/studies/study-fix.test.ts`“交给改”；真实交办待验 |
| study-fix-queue-02 | 第一条交办评审通过；再一条评审没过 | 通过的标已改好（依据写交办 id），下一条自动交办；没过的不标、出队，留给本人 | 同上 |
| study-fix-scope | 指定研究的评审 AI，修复进入第二轮 | 前检、评审项和主审默认使用该 AI；单项点名优先。续轮的评审材料分别列出原始验收要求与本轮任务，不用修改项编号代替原始需求 | `test/loops/studies/study-fix.test.ts`、`test/loops/coding/review/review.test.ts` |
| study-fix-queue-03 | 在对话里说“把认可的发现都交给改” | 助手用 `queue_study_fixes` 交，回复第一条的交办；范围没开改代码时说明要先开 | 真实模型待验 |
| study-plan-01 | 跑过几轮后再来一轮 | 定方向的任务里有“以前的方向”（各轮目标、怎么结束的、发现标题），没有试验细节和结论；覆盖情况按试验的 `features` 统计，旧试验按反引号里的命令认；features 写了清单里没有的标题时整份拒绝 | `test/loops/studies/studies.test.ts` |
| study-plan-02 | 点“再来一轮”，写“这一轮只看配置文件” | 定方向的任务里“本人在这一轮前面几段说的”有这句；不写时照旧开始 | 同上 |
| study-peer-09 | 两台真实设备、真实模型：选一个派给另一台的方向跑一轮 | 结果和证据出现在本机记录，那台的运行页能看到这次运行 | 未验 |

专项命令：`npx vitest run test/loops/studies/study-remote.test.ts test/loops/studies/studies.test.ts test/loops/studies/study-fix.test.ts test/loops/studies/study-push.test.ts test/loops/studies/study-scope.test.ts test/loops/studies/study-workspace.test.ts test/kernel/peers/peers.test.ts test/kernel/peers/mesh.test.ts test/kernel/peers/federation.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/esm.test.ts test/loops/insights/insights.test.ts --maxWorkers=2 --configLoader native --cache=false`：`Test Files 16 passed (16)`、`Tests 177 passed | 1 skipped (178)`。之后补了改后重跑的检查，再跑 `test/loops/studies/study-remote.test.ts test/loops/studies/study-fix.test.ts test/loops/studies/study-workspace.test.ts`：`Test Files 3 passed (3)`、`Tests 39 passed (39)`。`npx tsc --noEmit -p .`、`vue-tsc --noEmit -p web/tsconfig.json`、`npm run build` 退出码都是 0。没跑全量。设置页和记录的改动没有截图检查。

## 真实模型跑研究、外部状态卡片（2026-11-16）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| real-study-01 | 本机、真实的编码 Agent（低强度）、一个小示例仓库：开始内置的研究流程，确认功能清单，选第一个方向 | 梳理出带引用的功能清单；提出零到三个具体的方向；试验逐个运行被测的命令并交结果 | 第一轮试验全部“跑不了”（任务措辞让模型不敢运行被测仓库），改后第二轮 3 个试验 2 通过 1 没通过 |
| real-study-02 | 同上，看小结 | 把没通过的试验归并成一条能复现的发现；没有问题时照实写没有 | 第一轮写了 0 发现，第二轮归并出 1 条缺陷，复现步骤、期望、实际齐全 |
| real-study-03 | 同上，看证据和预算 | 证据文件在记录的试验下面；到了每轮的试验数就停，剩下的留到下一轮 | 第二轮 3 个试验共 6 份证据文件；预算 3 个用满，剩 1 个排着 |
| page-object-01 | 事项上关联了一个插件对象，打开事项页 | “外部状态”里一张卡：类型、标题（外链）、状态、几个字段、上次什么时候读的 | 预览里用演示数据看过；真实平台没连 |
| page-commits-01 | 设置 → 推进工作 → 你直接做的提交挂回事项，改“分支安静多少分钟以后再来问” | 存进 `flows.commits.quietMinutes` | 预览里验过 |
| real-study-04 | 同上：范围里打开可以改代码，对那条缺陷点“去改”，再跑一轮 | 交办在自己的分支上改完并评审通过，仓库目录和主分支不动；下一次“改”这一段在交办的工作区里重跑当初失败的试验，发现上写改后通过 | 交办改了 1 行并补了测试，评审通过；重跑通过，发现上是“改后通过”（中间改了两处：手动发起的没人重跑、分支交办被当成没通过） |

没验：宿主自动发起的改；挂链接和解除（没有连着账号的平台）；提交认领的角色判断和卡片。

## 没人认领的提交（服务端，2026-11-16）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| commits-01 | 临时仓库首次核对，随后以本人邮箱提交；分别未满安静期、满期和积满二十条 | 首次不翻历史，未满不处理，满期或二十条起一批；半小时限频，异步 Git 有超时 | `test/loops/flows/flow-commits.test.ts` |
| commits-02 | 增加其他作者、合并带入、远端分支、交办分支与应用提交，或已挂事项的分支 | 均不算无人认领；关设置不读，单次十个仓库、每仓库二十个本地分支 | 同上 |
| commits-03 | 角色交一至三个建议；尝试越角色、越批次、他人或结束事项及第四个建议 | 校验拒绝；候选最多三个，最近事项只交三十个标题和 id | 同上 |
| commits-04 | 本人分别选已有事项、新建或不用管；他人先尝试回答 | 他人回答前拒绝；挂分支和时间线，只补录未到或等确认的编码阶段；已在做或做完不改；新建普通待办不自动开流程；没标还要接着做的新建记为已完成 | 同上 |
| commits-05 | 静默、模型失败两次、待答时继续提交、跨分支重复提交、重写历史 | 静默前移不问，失败保留且同批最多两次；旧版撤回只留一张，已处理不再问，重写不追历史 | 同上 |
| commits-07 | 本人刚在 main 上做完一次独立修复并提交（2026-11-17 起） | 角色静默不出卡；角色仍交了没标 `ongoing` 的新建建议时，选项写“记一件已完成的事”，确认后事项直接是已完成；标了 `ongoing` 的才是“新建一件事（还没做完）”、留为待办；卡片理由不出现排除其他事项的推理 | `test/loops/flows/flow-commits.test.ts`；角色判断待真实 Agent 验 |
| commits-08 | 卡片上选“这个仓库以后不用问”（2026-11-17 起） | 这批前移，结局记“本人说这个仓库以后不用问”；仓库空间的 `commitClaim` 设为 false，之后的提交不再起运行；设置 → 空间里勾回“本人直接在这个仓库提交后，问这些提交属于哪件事”恢复 | `test/loops/flows/flow-commits.test.ts` |
| commits-06 | 导出快照、合并及覆盖拉取 | git_commit_cursors 不出本机，覆盖仍保留本机数据 | `test/kernel/peers/pull-complete.test.ts` |

验证命令（只跑这组，不跑全量和 vue-tsc）：

```sh
npx vitest run test/loops/flows/flow-commits.test.ts test/loops/flows/flow-signals.test.ts test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/loops/flows/flow-follow.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/loops/insights/insights.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
```

首轮 `4 failed | 8 passed (12)`、`10 failed | 156 passed | 1 skipped (167)`：确认处理里的嵌套事务、默认配置与候选词数断言已修正；另有三个超时，多仓库用例单独给九十秒。第二轮 `12 passed (12)`、`167 passed | 1 skipped (168)`；第三轮加 Git 读取失败保护后 `12 passed (12)`、`168 passed | 1 skipped (169)`。最终原地交办与旧记录兼容也通过：`Test Files 12 passed (12)`、`Tests 169 passed | 1 skipped (170)`，提交专项十九项全过，Duration 237.09s。跳过的是既有 SSH 条件用例。最终 tsc 和 git diff --check 均退出 0；新增配置测试中途曾因 saveConfig 参数顺序报一条 TS2345，已修正。

真实 Agent 验证尝试：把角色与两个虚构案例交给 `codex exec -m gpt-6.1-sol -c model_reasoning_effort=low -s read-only --skip-git-repo-check -`，CLI 启动即退出 1，报 `Error finding codex home: Could not find home directory`，没有进入角色运行，不能算通过。真实渠道卡片和网页展示未验；卡片内容、权限与回答结果由临时 Git 仓库测试验证。

## 流程第三期第二步：插件的界面插槽、plugin link、源码构建安装（2026-11-16）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| plugin-slot-01 | 插件声明插槽：未知位置、没声明的块、不是 `display` 或缺 `load` / `view` 的块、`stage` 用在事项页、今日页写条件、别的插件的对象类型、同一块同一位置放两次、`when` 里不认识的键 | 都拒绝，说清哪里不对；插件代码里声明错的让信任失败，撤回成“需要信任”，插槽列表为空 | `test/kernel/modules/plugin-slots.test.ts` |
| plugin-slot-02 | 事项挂两个对象，打开事项页侧栏 | `when.object` 的插槽按对象各显示一块（最近挂的在前）；取数时插件拿到看的人、事项空间和对象的键、标题、状态、链接；没挂在这件事上的对象、不带对象的请求都 404 | 同上 |
| plugin-slot-03 | 插件的 `load` 抛错、交回的内容不合 schema、`view` 画出横轴和数值对不上的图 | 这一块 502 并写明原因，同一页的其他块照常 | 同上 |
| plugin-slot-04 | `when.space` 限定的插槽，看两个空间的事项 | 只在那个空间的事项上显示 | 同上 |
| plugin-slot-05 | 事项没有流程、有流程但看别的阶段、阶段跟着的对象先没挂后挂上 | 没有流程或别的阶段不显示；对象没挂时 `object` 为空，挂上后带最近挂的那个 | 同上 |
| plugin-slot-06 | 今日页的插槽 | 不带事项，用插件自己的空间；不认识的位置、事项页不给事项 id 都是 400 | 同上 |
| plugin-slot-07 | 停用插件、再启用、撤销信任、再信任 | 停用和撤销后列表为空，直接取数 404；启用并信任后回来 | 同上 |
| plugin-slot-08 | `GET /api/slots`、`/api/slots/:plugin/:block`：本人、只读成员、看不到这个空间的人 | 本人和只读成员 200，插件按成员自己的身份读；看不到的人 404；今日页的列表谁都能拿 | 同上 |
| plugin-slot-09 | 网页：事项页侧栏、流程阶段下面、今日页 | 有插槽时在外部状态下面 / 选中阶段说明下面 / 右栏顶上逐块显示，块上一行写插件名和对象；一块出错只在那一块里写原因和“重试”；没有插槽时什么都不多 | 待在浏览器里看（本次只过了 `vue-tsc`） |
| plugin-link-01 | `omem plugin link` 不存在的目录、没有 plugin.yaml 的目录、`\\服务器\共享` 和 `//服务器/共享`、和内置插件同 id、`plugins/` 里已有同 id | 都拒绝，链接清单不变 | `test/kernel/modules/plugin-dev.test.ts` |
| plugin-link-02 | 链接一个带代码的插件，加载、信任、改 `server.mjs`、重新加载 | 不复制；设置页数据 `linked: true`、来源是目录；信任记目录，改了代码仍是“已信任”，重新加载后运行的是新代码；复制到别处的同样代码不算已信任 | 同上（隔离运行；在 omem 里运行时 vitest 会缓存已导入的文件） |
| plugin-link-03 | 服务在跑：改链接目录里的文件、改 `web/` 下的页面、命令行 unlink | 改代码 0.3 秒后自动重新加载并发 `plugin` 事件；`web/` 的变化不触发；unlink 后插件卸下、信任去掉、目录里的文件不动 | 同上 |
| plugin-link-04 | 链接着的 id 再安装；`DELETE /api/plugins/:id` | 安装 409，提示先 unlink；删除接口只去掉链接 | 同上 |
| plugin-link-05 | 这台设备链接了插件，打快照给别的设备；再拉取别的设备的数据覆盖本机 | 快照里没有链接清单、信任和 `plugins/`；覆盖后本机的链接和信任还在 | 同上 |
| plugin-build-01 | 安装一个有 `build` 脚本、清单 `server: dist/server.mjs` 还不存在的本地包；用别的 key 确认；两次请求之间改了 `package.json` | 第一次只给出命令（`npm run build`）、缺的文件和脚本原文，构建脚本没运行，也没装；错的 key 和包变了以后旧的 key 都要重新确认 | 同上 |
| plugin-build-02 | 有依赖、有或没有锁文件、已经构建过、没有 build 脚本、清单 `server` 写 `../` | 依赖用 `npm install` / `npm ci`，都带 `--ignore-scripts`；已构建或没有 build 脚本的不构建；`server` 只收插件目录里的相对路径 | 同上 |
| plugin-build-03 | 带上计划的 key 确认 | 在解开的临时目录里运行，构建看不到 `OMEM_` 开头的变量，输出进 `logs/plugin-builds/<id>.log`；本人的源码目录没多出构建产物；装好后照常等信任，信任后工具可用 | 同上（用真实的 `npm run build` 跑一个假的 build 脚本，不联网） |
| plugin-build-04 | 构建脚本退出码 3 | 报出退出码和日志位置，什么都不装 | 同上 |
| plugin-build-05 | 网页的安装入口 `POST /api/plugins/install` 两次 | 第一次返回 `{ build }` 不运行；带 `build: key` 第二次才构建并安装 | 同上；设置页的确认弹窗待在浏览器里看 |

检查命令：

```sh
npx vitest run test/kernel/modules/plugin-slots.test.ts test/kernel/modules/plugin-dev.test.ts test/kernel/modules/plugins.test.ts test/kernel/modules/plugin-install.test.ts test/kernel/modules/plugin-sandbox.test.ts test/kernel/modules/plugin-pack.test.ts test/kernel/modules/providers/plugin-connectors.test.ts test/kernel/modules/providers/plugin-channels.test.ts test/kernel/modules/plugin-services.test.ts test/loops/flows/flow-objects.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/esm.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
npx tsc --noEmit -p packages/plugin-sdk/tsconfig.json
npx vue-tsc --noEmit -p web/tsconfig.json
```

结果见 loops/flows.md 文末“第三期的第二步”。没跑全量，没在浏览器里看网页，没有用真实插件或真实模型试。

## 插件第四期：信号、运行器、完成检查与 ACP 后端（2026-11-21）

- `test/loops/flows/flow-plugin.test.ts` 在进程内与隔离模式验证信号完成带证据、参数拒绝、失败退避、停用后人工完成。让同批前三个检查等待再正常返回，核对下一条留到下批，等待期间失败次数为零；运行器失败时保留当前阶段。`test/loops/flows/flow-plugin-worker.test.ts` 从真实队列验证丢回执后同键恢复、等待续查时到期或手动停止的取消操作。
- 分别用普通成员和本人身份从 `PUT /api/flows/:id` 和 `save_flow` 提交含运行器的定义。成员提交被拒绝。本人提交后核对卡片列出的阶段、插件和用途，以及定义尚未启用。成员无法回答卡片；本人点「启用」后核对流程定义和运行器授权。
- 用同空间和跨空间的合并材料旧链接，以及按空间和 URI 定位的链接交阶段结果。核对检查收到同空间可读目标的原始链接，事项详情保留提交的全部依据。
- 同一文件验证检查否决与证据、只有本人能单次越过、下一次重新检查、必须的超时暂停、非必须的超时放行与日志；签字后检查原结果，交回失败后旧越过卡片失效。上游重开时，本人选「继续做」后可以在上游尚未做完时越过下游的新检查卡；没回答就交回结果时，下游进入待复核，进度视图可读运行器尝试。既有行为回归用 `test/loops/flows/flow-*.test.ts`、`test/loops/flows/flows*.test.ts`。
- `test/kernel/modules/providers/plugin-backends.test.ts` 两种模式验证未信任不可选、信任后统一目录和假 ACP 回合、停用后来源与拒绝启动、改启动参数重新确认；开发目录信任也绑定声明。只启动 `test/fake-acp-agent.ts`。
- **检查卡权限**。在成员个人空间触发插件检查，出卡后关掉系统主人查看个人空间的权限。旧卡不能放行，再次未通过也不发新卡。成员不能例外放行，补齐结果后能通过。见 `test/loops/flows/flow-plugin.test.ts`。
- 安装 `examples/plugins/stagekit`，按 README 保存本机检查流程，由本人确认。先用 checks API 启用 write 阶段验收词检查，再写 ready 标记、启动事项。verified 为 false 时文件写“待复核”，本人点「仍然通过」后在阶段日志和 flow.gate-override 审计核对 stagekit:word。
- 冷启动后分别打开角色和档案的编辑页，核对后端控件显示已保存的名称，旁边写明插件来源和停用原因；展开候选时只列可选的后端。HTTP 与表单渲染回归见 `test/loops/coding/review/web-review-entry.test.ts`。
- 网页（2026-11-22，演示数据 `node scripts/doc-screens.ts --serve`，装了 stagekit 和只声明后端的 helperkit）：流程定义页打开“本机检查”，第一段把信号参数 file 改成另一个文件名、第二段把运行器的 verified 打开，保存后出现“已提交，等你启用才生效”和启用 / 不用，启用后重新打开 YAML 里两处都在；完成前的检查关掉强制、整条关掉再打开、取消一个阶段，每次重新读 `GET /api/flows` 的 checks 都对，空格键能切强制。事项“核对检查文件”在工作页顶部显示被检查拦下的原因、证据（站内运行、`src:` 材料、纯文字）和仍然通过 / 等处理，点仍然通过后 write 完成、confirm 进入等确认。“等标记文件”的阶段显示在等文件标记和上次看的时间。停用 stagekit 和 helperkit：流程定义页仍列出三段并标插件停用、检查标插件停用；等信号的阶段写“等的信号现在没人能判断”和手动完成；设置里选了 helperkit 后端的档位显示不可用、来源和去插件页。`/items/<id>/flow?stage=confirm` 改道到工作页后保留 `stage` 并标出那一段。1440 和 390 宽没有页面横向溢出。写下 ready 标记后演示服务四分钟内没巡检，信号自己推进没在网页上看到（服务端测试覆盖）。`test/loops/flows/web-flow-hooks.test.ts`，`test/loops/coding/review/web-review-entry.test.ts` 改成新的不可用写法。

## 设置接口的成员权限

- 只授予一个区域的 view，使用成员令牌请求多用户文档对照表中的接口，再请求另一区接口。分别应得到 200 和 403。
- 用成员读助手区，检查两张个人通知映射都已省略。代管普通成员时，出口列表列出本人已授权的提问种类。成员自己关闭其中一个种类后仍能看到授权。
- 用 AI 区查看成员读取含服务的插件列表和详情。核对权限摘要可遍历，服务及命令列表为空，本机目录已省略。授予编辑权后改图标，核对返回同一结构和新图标。
- 给成员旧 `agents.manage` 权限。在含私有记忆、MCP 凭据和工作目录的档案上核对列表、详情和保存均只返回摘要。修改状态后本人仍能读取原配置；越权修改和读写档案原文均返回 403，技能原文仍可读写。
- 用 `list_agents` 读取同一份档案。本人能看到工作目录、MCP 名和挂载的技能，为成员办事时只给档案摘要。关闭角色所属模块或收回本轮的 `run_agent` 后，交办提示不再列出对应角色。
- 用该成员从 Agent 页打开已有档案，修改用途并保存，重新打开应看到新用途。状态可改，默认 AI 只读。核对页面只提交 `description` 和 `status`，不请求档案原文或显示专属记忆。
- 给内置角色 reviewer 写一段自定义正文、一条专属记忆和一条待处理建议。用上述成员打开角色，列表只列名称和用途，详情另有默认 AI，页面只读。调用 customize 后成员收到成功标记；本人可查看角色原文及两条学习记录。
- 用 `test/context/profiles/private-jobs.test.ts` 核对角色合并、档案复盘和出卡。成员即使在请求体里填本人的 ID，也应收到 403 且没有任务入队。本人发起的三类任务都明确记在自己名下。
- 制造一处角色合并冲突。模型替身收到本人的身份，合并后通知发给本人并关联这次运行。直接执行属于其他人的合并和复盘任务，读取私有内容前就要拒绝。
- 给成员旧 `settings.manage` 权限，确认能读系统区设置，请求 `GET /api/diag` 返回 403。本人读取诊断时能看到私有失败运行与设备地址。
- 用成员读 AI 和存储卡，核对密钥尾号以外的材料、命令、本机路径、文件明细和诊断日志都已省略。对等设备、插件信任和密钥写接口返回 403。

## 插件通知出口（2026-11-21）

- 运行 `npx vitest run test/kernel/modules/providers/plugin-notifier.test.ts --maxWorkers=2`。在隔离进程和宿主进程各验证一次免打扰后补送、汇总释放、同键更新、超时重试及网页已推送状态。
- 在早晨补送时暂停飞书的第一张卡，让插件同时处理这张卡和后一条通知。核对每条只有一个送达回执；分别令飞书和插件首次发送失败，核对另一端能接手。
- 安装文件示例，分别用本人和成员查看出口及试发。检查成员无法改本人的设置，试发始终使用请求者的身份。
- 旧成员设置混有普通提问和未经授权的审批时，读取结果只含有效种类。按读取结果调整最低紧急程度或普通提问偏好，应能保存。成员自行加入审批种类时应返回 403。本人为成员的一个出口授权后，该出口可收审批，第二个出口仍关闭。撤销授权后，旧回执的回答也应被拒绝。
- 已投递的卡片在插件停用期间从网页回答，恢复插件后应自动关闭。普通提问自然到期和手动取消也各自关闭外部卡片。
- 在两端分别回答普通提问，核对选择、回答人、等待者收到的回答及外部卡片关闭。换回执、换身份、移除白名单、过期或重复提交应被拒绝。仅声明普通投递时，确认提问正文也没有作为普通通知转发。

<a id="plugin-process-hooks"></a>

## 插件订阅、事项同步、指标数据源与检索提供者（2026-11-21）

- 运行 `test/context/search/search-providers.test.ts`。启用前后核对默认命中。启用后核对全文和插件共同命中的 `via`、分块与页面的本库正文、受限和跨空间材料、分支覆盖及条数上限。关闭插件后再搜同一词。
- 用只共享文档的设备服务账号搜索外部索引独有的关键词，核对插件重排后的结果，以及受限材料、聊天和其他空间的材料均被过滤。关闭插件召回，用同一关键词同时命中文档、未共享聊天和受限文档，重排插件应只收到可共享的文档。
- 调用 `recall(query, folder, agent)`，只留下当前目录、档案可读的记忆。延迟插件响应，核对全文查询已经启动。让插件连续超时、抛错和返回非法 id，核对原顺序和单次提醒。
- 通过设置接口分别保存插件门槛 -2、4、0，核对设置读回与重启加载。插件门槛 -2 时应保留 -1、过滤 -5。省略插件门槛或回退本地模型时按本地门槛筛选。
- 指定重排插件，核对搜索顺序和被动记忆的门槛。用错误数量、非有限分数和超时各触发一次本地回退。给两条候选依次打 0.8001 和 0.8004 分，插件成功时第二条在前，回退到本地时均为 0.800 并保持融合顺序。用 `test/kernel/modules/plugin-sandbox.test.ts` 检查两类接口的隔离调用，用 `test/kernel/identity/permissions.test.ts` 检查状态接口权限。
- 默认路径的本机对照使用同一 SQLite 库中的 300 份虚构材料和 10 个查询。预热 20 次后，交替调用前后实现 200 对，每对逐字段比较完整命中。基线 `7bbfa8f8` 对照本次实现，中位数 1.935 / 1.972 ms，P95 为 2.581 / 2.464 ms，220 对结果全部一致。该对照检验默认路径和耗时。自选插件的相关性由其索引和模型决定。默认路线及排名未变，未重跑公开集 nDCG。

只测当前实现，运行 `node scripts/bench-search-providers.ts`。要和上面的旧版比较，先按搬迁清单改写旧版的相对引用。下面的命令在仓库根目录执行，已有同名文件时会停下。

```sh
node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { batches } from "./scripts/restructure/batches.ts";
import { expandMoves } from "./scripts/restructure/move-module.ts";
import { rewriteImports } from "./scripts/restructure/rewrite-imports.ts";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const moves = expandMoves(new Set(git("ls-files", "-z").split("\0")), Object.values(batches).flat());
const old = "src/search/search.ts";
const path = "src/context/search/bench-baseline.ts";
writeFileSync(path, rewriteImports(old, git("show", "7bbfa8f8:" + old), moves), { flag: "wx" });
try {
  execFileSync(process.execPath, ["scripts/bench-search-providers.ts", path], { stdio: "inherit" });
} finally { unlinkSync(path); }
JS
```

- 运行 `npx vitest run test/kernel/modules/providers/plugin-formats.test.ts --maxWorkers=2`。在隔离模式下上传 JSONL、导入目录、调用 `import_url`，核对材料详情、行号及检索结果。显式配置接管 Markdown，再返回一个越界行号，检查材料仍是上一版，解析器接口给出错误。
- **核对解析插件的调用者**时，在成员的个人空间分别用管理账号手动导入、后台自动收录一份附件。插件应依次收到管理员、成员的用户 ID。停用成员后再次收录，插件不应被调用。
- 运行 `npx vitest run test/context/sources/code-index.test.ts --maxWorkers=2`。仓库工作区有未提交修改时，插件读到的应是基线提交的内容。保持提交不变，切换解析器版本、接管顺序或停用解析器，再核对正文和元数据。
- 用示例类型写缺少“返回”的接口说明，应收到修改意见。补全后查看页面类型、模板和 30 天维护周期，把检查时间推进 31 天，核对角色应收到该页及 30 天到期原因。停用插件后仍可编辑原页面。类型检查超时的页面仍可保存。
- 网页：插件参与检索（2026-11-21，演示数据 `node scripts/doc-screens.ts --serve`）。设置 → 检索与记忆 的“插件参与检索”列出两路召回和一个重排：打开两路召回，给其中一路只选“示例商城”，“用谁重排”换成示例相关性模型，刷新后三项都在；搜一次后每路写着上一次的耗时，故意出错的那路用红字写原因、悬停看全文。选了插件重排时多出“插件重排的记忆门槛”，空着显示沿用的本地门槛。没有插件提供者的库（常驻服务器）上这张卡不出现。1440 / 390 无横向溢出。截图 `search-providers`。（2026-11-22 起卡片改名“插件参与召回”，选重排和插件重排的门槛分别挪到“重排”卡和“对话前带上相关记忆”卡。）
- 网页：向量和重排的来源（2026-11-22，演示数据 `node scripts/doc-screens.ts --serve`，它起一个本地假接口并在 设置 → AI 放一个指向它的“示例云”服务商）。设置 → 检索与记忆 →“向量检索”来源选“云端接口”，密钥选“示例云”，模型名填 `missing-model` 点“试一下”写“没通过：HTTP 404 …”，改成 `demo-embed` 再试写“能用：返回 64 维”；点“保存”弹出“换向量模型？”，数字和 409 返回的 `clear`、`rebuild` 一致（演示库没有向量时写“现在还没有向量，再按新模型重算 61 条”）；取消后来源回到“不用”，再来一次点“换并重算”，刷新后还是云端接口和 `demo-embed`；改回“本机模型”保存又弹一次确认。“重排”打开后来源选“云端接口”，同样失败一次、成功一次（写出 4 个分数），保存后刷新还在。观察者小周（只能看知识区域）看到两张卡标“只有主人能改”、控件够不着；小林（没有知识区域）看不到这一页。1440 / 390 无横向溢出（390 下只有设置分类那一行按设计横向滚动）。截图 `settings-search-providers`。
- 网页：接别的设备派来的活（2026-11-22，演示数据里配对了 lab-mac，另有两个持有本机配对令牌的来源）。设置 → 设备 →“接别的设备派来的活”：给 lab-mac 单独选“不接”，再把这台改成“也接要写的”，刷新后两项都在，`GET /api/settings` 的 `node` 是 `{acceptWork:"write", acceptWorkFrom:{<lab-mac 的配对标识>:"off"}}`；另一台写“跟随：也接要写的”。运行页“分头在做的”展开任务板：第一块写“借 lab-mac 的后端”，第二块写“在 lab-mac 跑 · 第 2 次”，展开历次尝试第 1 次写期限和“过了期限才回来，没采用”，第 2 次带“对方的运行”链接；“看时间轴和报告”里同样写出，并多“只读”。截图 `settings-devices-work`、`run-board`、`progress-board`。
- 网页：材料的结构化展示（2026-11-21，演示数据）。打开“十月退款单抽样”：默认是表格，头部写“由表格（CSV）读成这样”；Tab 到 R1005 那一行按回车，地址变成 `?from=9&to=9`，上方出现“选中第 9 行 · 复制引用 · 看原文”，切到“原文”时引用块高亮。打开“客服话术库”并带 `?from=4&to=4`：第二条自动展开并标出，正文不重复标题。设置 → 采集 → 其他平台 末尾有“能读的格式（插件）”，列出两个解析器和它们认的扩展名、地址。截图 `source-table`。`test/context/sources/web-source-display.test.ts` 覆盖切行、几种行写法和引用的行号。
- 网页：Wiki 页面类型（2026-11-21，演示数据）。`ops/runbook-negative-amount` 的头部有“处理手册”小标签，悬停是插件写的用途；点“编辑”可以在类型下拉里看到内置和插件的类型，选插件类型时下面一句写什么时候用；“写一页新文章”同样可选类型。插件类型注销后，页面照原样显示类型名，编辑时下拉里多一项“插件已停用，照原样保留”。编辑时把正文清空、类型选“处理手册”，类型旁出现“用模板开始”，点了正文变成模板的四个小标题，按钮随即消失；正文不为空时不出现。服务端不给 `template`（旧版本）时按钮不出现。
- 目录导入量级（2026-11-21）：空测试库中，每个 JSONL 文件含一条标题和正文。启用一个隔离解析器，单次 `importDirectory` 导入 2,000 个文件，用时 8.67 秒，新增 2,000，跳过 0。计时从目录导入开始，到写索引完毕返回为止。

- 网页：评审的事项上挂着合并请求时，评审页“待处理问题”上面有一行同步状态（`node scripts/doc-screens.ts --serve` 的演示数据里有已发、作者回复、没发出去、要重新定位各一条）。点“发布 N 条…”从右侧出确认，逐条选发布或跳过；确认后那一行的数字和每条问题的标签跟着变。事项上没有这类对象、或没有启用评审提供者时这一行不出现。
- 用 `test/loops/coding/review/review-sync.test.ts` 的假提供者分别验证单对象、多对象和无对象。评审结束时只出确认卡。用成员身份代答应被拒绝，本人选发后逐条核对对象、锚点、评论链接、幂等键和审计。让其中一条失败，只重试该条。失效锚点和已有手工链接均跳过重发。
- 模拟回复与外部结束，核对每次新变化只有一条 `finding.thread`。复审判为已修后，只有支持结束的提供者出卡。确认前平台先结束时应撤回卡片。用 `test/kernel/modules/plugin-sandbox.test.ts` 和 `test/adapters/platforms/github/github-review-provider.test.ts` 分别核对 IPC 和 GitHub 请求。
- 给插件声明 `item.created` 和 `item.status`，只授权一个空间。回滚一笔创建事项的事务，再提交一笔，检查只收到提交成功且空间获准的事实。隔离模式也应收到。
- 用默认候选模式导入两件待办，留下一件、拒绝一件。按事项 id 核对，每件先有一条状态为 `candidate` 的创建事件，再有一条从 `candidate` 变为 `open` 或 `cancelled` 的状态事件。
- 让状态回调持续失败，同时修改同一事项。第六次失败后，后续事件等待。修好插件，用 `plugin replay` 重放，检查相同事件 id 和后续顺序。停用期间改状态，重新启用后应继续。
- 网页：设置 → 推进工作 → 事项同步 在没有任何插件提供平台、也没有订阅时不出现这张卡。订阅一个项目（选平台、填目标、选空间），卡里出现这一行，写着导入了几件和多久前读过；改“新条目”“这边改了状态”、暂停再继续、点“现在读一次”，刷新后都在。读不到时这一行标“上次没读到”，展开看得到原因。打开一件导入的事项，详情里有“来自……”一块；把它标成完成，这一块问要不要写回，点“写回”后那边的状态变了、询问消失，点“只改这边”则只是询问消失；同一件在工作页打开也有这一块。
- 对同一外部条目拉取两次，核对只生成一件事项。分别试候选和直接建、确认和直接回写。外部修订已变化时核对冲突及两边状态，检查实际使用的连接用户。
- 同一账号在两个空间订阅同一目标，先拉父子条目，再从另一个空间拉取改过的正文。只有首个空间保有这两件事项和原详情。交换同页父子顺序、改为先前页已导入父项，子项都挂到同空间父项。核对创建和状态事件的 `links` 包含提供者 URL，消息中没有条目正文。
- 给两个到期指标配置同一数据源、空间与连接用户，再加一个普通指标。数据源应收到一批两条查询，普通指标应进入 Agent 运行。试非法查询、非法点和连续采集失败，核对入库结果及提醒次数。
- 给一个指标绑预查库的脚本：故意让它和已有的数差一倍，应当不保存并列出差在哪几天；确认后换成脚本的数，同一天只剩一个点。停服务两天再开，漏掉的日子应补上，图上缺的日子空着。让脚本报错，约一小时后才起一轮 Agent，任务里有脚本代码和原因；改好代码保存，下一次巡检就补数。自动验证：`test/context/metrics/script-take.test.ts`。没验过：真实数据平台上的脚本、真实模型修脚本。

2026-11-21 在 `feat/plugin-hooks` 的 `22b44a26` 复验：

| 场景 | 实测结果 |
| --- | --- |
| 同一用户和连接账号，在两个空间拉取同一对父子条目 | 只有首次导入的空间建了两件事项。另一空间拉取的新标题和正文未覆盖原详情，在该空间新建的子项也未挂到原空间的父项。 |
| 按 `parentKey` 归类 | 同页父先、子先以及以前页已导入父项三种顺序都挂对父项。成环和第四层均整页回滚。 |
| 条件回写与时间线 | 外部更新标明提供者并保留本地改过的标题。拉取发现修订冲突时，方向为 `pull`，详情保留冲突原因；确认回写成功后方向为 `push`，修订号更新、错误清空。 |
| 事项事件 | `item.created` 和 `item.status` 的 `data.links` 都有提供者 URL，两者均不含导入摘要。 |

`npm run typecheck` 通过。以下限定范围共 21 个文件、180 项通过，0 失败，0 跳过。GitHub 使用模拟 HTTP，插件对象的回归文件是 `object-actions.test.ts` 和 `flow-objects.test.ts`。

```sh
npx vitest run test/context/items/item-providers.test.ts test/kernel/identity/connections/platform-packs.test.ts test/kernel/modules/telemetry/plugin-event-delivery.test.ts test/kernel/modules/plugin-process-hooks.test.ts test/kernel/modules/plugin-sandbox.test.ts test/kernel/modules/plugins*.test.ts test/loops/flows/object-actions.test.ts test/loops/flows/flow-objects.test.ts test/context/items/items*.test.ts test/context/metrics/metrics.test.ts test/loops/coding/review/review*.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2
```

## 插件上报运行数据和错误（2026-12-05） {#plugin-telemetry}

宿主协议见 [插件上报](kernel/plugin-telemetry.md)。使用临时库、假插件和 `test/fake-acp-agent.ts`，不启动真实 Agent 或浏览器。

| 验收点 | 操作与预期 | 自动验证 |
| --- | --- | --- |
| 声明与授权 | 未知域、类别、非法 content 声明报错；未声明域不能订阅；空间、服务、成员分别过滤，旧 eventSpaces 不影响新域。 | `test/kernel/modules/telemetry/plugin-telemetry.test.ts` |
| 内置导出 | 内置加载默认启用但授权关；关闭时无文件、请求和定时器。授权后收持久及尽力批，文件按天分组、按字节换序号、小时清过期；假 HTTP 验证 JSONL、OTLP 三端点、鉴权、10 秒期限；503 抛错，宿主持久重试保持 id 且本地一份。 | `test/kernel/modules/telemetry/telemetryexport.test.ts` |
| 动态接收地址 | setting 引用只读本插件的本人设置，空值显示未填，原文参与信任比较；保存及设备合并改变地址时写审计，已打开的内容级别授权关闭并通知，其他级别保持授权；内容确认 400 列实际地址。真实 CLI 在有服务和无服务时均检查地址，不加载插件或播种空间；内置及链接清单同样被发现。有服务时命令返回前同步授权，排队内容批和新事件停止投递，成员不能调用刷新接口。重复拉取、旧记录、成员设置、预演和回滚按边界处理。整库替换按本机清单比较备份库与新库的本人设置，地址变化写审计并持久撤回内容授权；覆盖较旧记录、空地址、缺项默认值、链接插件、无关及成员设置、替换回滚和真实 overwrite CLI 均覆盖。 | `test/kernel/modules/telemetry/plugin-telemetry-destinations.test.ts`、`test/kernel/modules/telemetry/plugin-telemetry-pull.test.ts` |
| 字段与密钥 | 三个级别分别放独立的标题、提示词、输出、参数、密钥标记；metrics 无文字标记，meta 无正文和工具参数标记。metrics 内敏感键的字符串在所有级别均遮盖，错误 code 和数值指标保持原值；content 工具参数中的 code、otp 仍遮盖。所有级别无密钥标记，凭据文件输出整体遮盖。 | 同上、`test/kernel/modules/telemetry/plugin-telemetry-producers.test.ts` |
| 持久投递 | 服务事件可入队；同订阅无实体保序，失败重试保持 id；降级裁剪，停用保留进度，六次失败留下 incident。 | 同上、`test/kernel/modules/telemetry/plugin-event-delivery.test.ts` |
| 尽力投递 | 等待或凑满批量触发；慢回调与超时不重叠；5,000 条满后丢最旧的，下一批首条报告 count/since，批大小为 1 也遵守上限。 | `test/kernel/modules/telemetry/plugin-telemetry.test.ts` |
| 热路径与运行汇总 | 无订阅不调用惰性事实构造、不查运行链；假 ACP 发运行、工具、文字、思考，删除运行事件后汇总仍正确；父子 trace、成员归属与标记裁剪正确。 | `test/kernel/modules/telemetry/plugin-telemetry-producers.test.ts` |
| 密钥缓存 | 100 个连接、8 个文件，连续 500 条指标或内容事件各只调用一次 telemetrySecrets、读一次 secrets 目录；5 秒后重读文件与环境变量，命中不续期；连接保存、刷新、删除和配置成功写盘即失效；App 互不共用缓存，逐条清洗不复用事件对象，特殊字符与重叠密钥正确遮盖。 | `test/kernel/modules/telemetry/plugin-telemetry-cache.test.ts` |
| 信任与接口 | 声明变宽要求确认；永久信任保持但关闭授权并只通知一次；成员不能改授权，内容授权缺确认返回 400；账号页只得名字、级别、类别。 | `test/kernel/modules/telemetry/plugin-telemetry.test.ts`、`test/kernel/modules/plugin-permanent-trust.test.ts` |
| OTLP 转换 | 只有 started 时无 span；finished 独立转换，运行父子及工具子 span 的稳定 id 为 32/16 位十六进制；失败状态 ERROR，日志 severity 与内容 body 正确；未知类型成 log。上下文占用为 gauge，采样计数和合计为 delta sum，最大值和内存为 gauge；输出通过独立的最小 OTLP JSON 形状校验。 | `test/kernel/modules/telemetry/plugin-otlp.test.ts` |
| SDK 发布内容 | 构建 SDK 后在 packages/plugin-sdk 执行 npm pack --dry-run，包中含转换函数的 JS、声明与源文件；主入口与 /server 都能导入。 | SDK build、npm pack --dry-run |
| 隔离 IPC | 隔离插件收到两类事件的数组，ctx 只有 signal/settings/store。 | `test/kernel/modules/telemetry/plugin-telemetry.test.ts`、`test/kernel/modules/plugin-sandbox.test.ts` |
| 错误留存与退出 | 同一运行、空间和用户的同类错误在 10 分钟内合并，跨域和窗口分开。20,000 行封顶、90 天清理；测试进程不装处理器，子进程的异常与默认拒绝记库后仍以 1 退出。 | `test/kernel/base/incidents.test.ts` |
| 入口覆盖 | 工具、沙箱、命令、额度与后端、运行、服务状态、长连接、调度、备份、共享同步、检索和投递暂停各触发错误记录；日志与提醒保持。 | `test/kernel/modules/telemetry/plugin-telemetry-producers.test.ts`、`test/kernel/modules/telemetry/plugin-telemetry-channel.test.ts`、`test/kernel/peers/peer-backup.test.ts`、`test/kernel/peers/federation.test.ts` |
| 本机表与权限 | incidents 列入本机表，错误读取要求 settings.system.view。关闭个人空间查看权限后，分页、计数和服务告警不再包含受限任务。授权修改仅本人。 | `test/kernel/peers/pull-complete.test.ts`、`test/kernel/peers/pull.test.ts`、`test/kernel/identity/permissions.test.ts` |

完整字段表、接口和当前口径写在协议文档。宿主构建与 SDK 构建分别验证；发布包需包含 `dist/packages/plugin-sdk/telemetry.js` 和内置导出使用的 `otlp.js`。

2026-12-05 验证：24 个相关测试文件各自的最近结果合计 211 项通过，0 失败，0 跳过；类型检查、宿主构建、SDK 构建及发布清单检查通过。运行用假 ACP，渠道用假客户端。

### 网页（2026-12-05）

用 `node scripts/doc-screens.ts --serve` 的演示数据：插件“示例运行监控”声明运行、工具、用量、错误、服务状态和内容（提示词、输出和思考，工具参数和结果），要成员的运行，`sendsTo` 一个示例地址；授权为概况、服务级、两个空间、包含成员；另有八条虚构的错误记录。

| 验收点 | 操作 | 预期 |
| --- | --- | --- |
| 卡片一行 | 打开 设置 → 插件，看“示例运行监控” | 常显“上报 · 概况 · 运行、工具、用量、错误、服务状态 · 服务级和 2 个空间”，后面是 24 小时交出、失败、丢弃的条数；有失败或丢弃时下面一行灰字说明怎么用 `omem plugin failed-events` 查看 |
| 授权控件 | 点“上报设置” | 允许上报、级别（度量 / 概况 / 内容，只到声明的级别）、服务级事件、空间多选、包含成员的运行、发到哪里和“omem 核对不了”的说明；关掉“允许上报”后一行变成“未开启”和插件申请的范围 |
| 内容确认 | 级别选“内容” | 弹确认，写明会收到的类别和声明的地址；取消则不变，确认后一行带“含会话内容”标记，会话内容两类都勾上；多勾一类再弹一次 |
| 信任弹窗 | 对一个声明了上报、还没信任的插件点“信任并运行” | 弹窗里有一行“上报运行数据给插件：……你单独打开后才发” |
| 成员账号页 | 用演示的小林令牌打开 账号 | 有“这些插件会收到你的运行数据”，列出插件名、级别；本人取消“包含成员的运行”后这一节消失 |
| 最近的错误 | 打开 数据 → omem，看服务状态 | 列出八条，按最后一次倒序：严重程度、来源、代码、次数、时间和一句话；带运行的“看运行”跳到运行页；筛选某个来源只剩那一类，没有记录时写“最近 30 天没有记录错误”，不是加载中 |
| 宽度与深色 | 1440、390 宽度，浅色和深色 | 没有溢出（`scripts/overflow-check.ts`），确认弹窗在窄屏完整可读 |

## 插件回调、对象有更新、omem 内部事件进规则（2026-11-19）

2026-11-26 补充：旧验收项中的 404 改为统一 401；新行为用假插件、Fastify 注入请求和临时 SQLite 验证。

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| hook-inbox-01 | 慢处理器尚未完成时重投相同标识；关闭并重开数据库，恢复待处理和中断的投递 | 先收件应答；重投沿用编号，只处理一次；重启继续，不超过四个并发 | `test/kernel/modules/plugin-hooks.test.ts` |
| hook-inbox-02 | 抛错三次；用体字段作标识；造超限和过期历史 | 退避两次后写失败原因、次数和用时；窗口内去重；清过期和最老可清记录，但不挤掉待处理投递 | 同上 |
| hook-inbox-03 | 用 Bearer、自定义头、路径分别投递；错名字或密钥；超过突发、头数、正文上限；成员读历史 | 三种认证可用；错误统一 401；429 带 `Retry-After`；过大返回 431 或 413；成员 403；认证头不进收件箱 | 同上 |
| hook-inbox-04 | 发普通 webhook 和 Chat Completions（含流式） | 事件和原始体正确，回执含编号；Chat 流用 `[DONE]` 结束 | 同上 |
| hook-inbox-05 | 示例事件平台用进程内与隔离假插件，分别发首次事件、原样重投、冲突、头体不符和带回调地址的任务 | 首次和重投按插件约定回 202；冲突由插件决定，默认 409；头体标识缺失或不符回 400；任务由插件拒绝；只有首次事件处理一次 | 同上 |
| hook-inbox-06 | 验证自定 401、429、503 体；让 SQLite 初次写入或确认受理失败，让 `accept` 抛错或超时 | 写库失败回 503；`accept` 抛错或超时回 500，不排队；重启不处理未完成受理的记录 | 同上 |

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| hook-01 | 假插件声明 `api.hook`；重复名字、非法名字；看插件详情 | 注册拒绝；`describePlugin` 的 `hooks` 列出名字、说明、地址前缀和有没有密钥；路由表里回调是 public | `test/kernel/modules/plugin-hooks.test.ts` |
| hook-02 | 本人生成密钥，平台带签名 POST 回调（JSON 正文、查询参数） | 插件拿到原始正文、头和查询；它说的对象被重读（修订变了记 `updated`，规则命中），别的插件的类型跳过；`emit` 记 `plugin.<id>.<kind>`；`audit_events` 记 `plugin.hook` 和数目；插件抛错回 400 也审计 | 同上 |
| hook-03 | 错密钥、错名字、错插件；重新生成后用旧地址；撤销；成员调管理接口 | 一律 404；旧地址失效；成员 403；kv 里只有哈希 | 同上 |
| hook-04 | 一分钟内调 61 次；正文超过 1 MB | 第 61 次 429（`retry-after: 60`）；超长 413 | 同上 |
| hook-05 | 插件选隔离运行再调回调；撤销信任 | 经子进程执行、照样重读；撤销后回调注销，404 | 同上 |
| object-rev-01 | 对象先无修订、再有修订、再改修订、再改状态 | 只有第三次记 `object.<全名>.updated`（outcome 是插件的 note）和“有更新”时间线；状态变化那次只记状态 | `test/loops/flows/flow-objects.test.ts` |
| object-rev-02 | 插件状态里写 `updated`；流程 `done` 写 `status: updated` | 注册拒绝；流程能保存，人话“到了 有更新” | 同上 |
| object-rev-03 | 阶段 `done: { object, status: "updated" }`：进这一段之前修订变过，进来之后再变 | 之前的不算，之后那次做完（说明“合并请求有更新”），下一段开始 | 同上 |
| object-rule-05 | 对象规则 `objectChanges` 选 `updated`、默认、两个都选、`updated` 加状态过滤；消息规则写 `objectChanges` | 修订变时只有选了 `updated` 的触发（摘要写“有更新，状态仍是…”和 note），状态变时默认和“两个都选”的触发；消息规则拒绝 | `test/loops/flows/object-actions.test.ts` |
| omem-rule-01 | 建 `run.done` / `run.failed` / 加 `omem.kind` 条件的规则，结束两次运行 | 各自触发一次，摘要写运行类型、档案、结论或错误 | `test/loops/rules/rule-omem-events.test.ts` |
| omem-rule-02 | 建事项、改成 done；开始一个流程；插件发信号 | `item.created`、`item.status`（open → done）、`flow.stage`（流程和阶段 id）、`plugin.signal` 各自触发 | 同上 |
| omem-rule-03 | 交办应用（两次写 `appliedAt`）、丢弃、评审结束；回答一个提问、撤回一个 | 应用只算一次；评审写结论和新问题数；回答写选项 | 同上 |
| omem-rule-04 | `reviewFinished` 带已修 / 仍在，紧接着运行输出也报评审结束 | 只触发一次，带已修、仍在、仓库和分支 | 同上 |
| omem-rule-05 | 规则自己起的运行结束；它的运行建的事项；消息规则起的运行结束 | 前两种不叫醒任何 omem 规则；第三种照常 | 同上 |
| omem-rule-06 | 同一事项同一状态五分钟内两次、换状态、十一分钟后再来；没有规则时 | 只算第一、换状态那次和十一分钟后那次；没有规则时不组装 | 同上 |
| omem-rule-07 | 保存：没选事件、用消息字段、要群的动作、要回复没选发到、等待回应；消息规则写 `omemTypes` 或 `omem.*` | 分别拒绝并写原因 | 同上 |
| omem-rule-08 | GET `/api/rule-options` | `omemTypes` 有子类型和中文名；`eventFields.omem` 只有 omem 字段；`eventFields.object` 有 `object.change` | 同上 |
| page-rule-omem-01 | 规则页选“omem 里发生的事”，勾几种事；对象规则勾“有更新” | 出“哪些事”勾选和说明，条件下拉只有 omem 字段；对象规则多“哪些变化”；1440 和 390 宽不横向溢出 | `node scripts/screens.ts` 截图看过 |
| page-plugin-hook-01 | 设置 → 插件，有回调的插件卡；生成地址、复制、撤销 | 显示回调名、说明、生成时间和上次调用；生成后只显示一次完整地址 | 截图看过 |
| page-plugin-card-01 | 设置 → 插件（演示数据：`scripts/doc-screens.ts --serve`，示例事件平台是链接的开发插件，示例工单同步等信任），1440 和 390 宽度 | 卡片正面只有图标、名字、说明、来源小标签、启用开关和“带来什么”的计数；等信任、回调没有密钥、最近投递失败放在暖色提示里并带按钮；工具只在详情里列一次并标出会写入的，链接插件的目录只出现一次 | 截图看过，`scripts/screens.ts` 无溢出 |
| page-plugin-card-02 | 设置 → 系统 → 插件（2026-12-06），1440 和 390 宽度 | “怎么写插件”打开文档站的 /features/plugin-dev；没有详情内容的插件不显示“详情”；卡片正文和名字、说明对齐（390 宽不缩进）；上报一行没有图标，“插件申请：…”另起一行、字号相同；展开上报设置后“允许上报”上面没有横线 | 截图看过，`scripts/screens.ts` 无溢出 |
| page-plugin-hook-02 | 详情里的回调块：没有密钥、生成后、有投递、有失败；配置了 `webUrl` 和没配置时各看一次地址 | 地址用 `webUrl` 算好（没配置时用当前页面地址，回环地址旁有提示）；新密钥只显示一次可复制；最近投递按时间列结果和失败原因，“刷新”重新取；接入说明默认收起 | 截图看过；`test/kernel/modules/plugin-hooks.test.ts`（地址与最近一次投递） |

没验：真实平台的 webhook（签名、重试）、真实模型按 omem 事件规则做事、复审链调用 `reviewFinished`（等复审那边接上）。

## 流程第三期：插件对象的动作、对象状态变化规则、场景包里的流程（2026-11-16）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| object-action-01 | 假插件给对象声明动作；试非法 id、重复 id、不在 statuses 里的状态、别的插件的工具 | 注册拒绝；SDK 的 `PluginObject` 类型能写 `actions` | `test/loops/flows/object-actions.test.ts` |
| object-action-02 | 插件加载后看工具分组和审批档位；本人改成“不用问”后撤销信任再信任 | 动作工具在 `object-actions` 分组（主助手的 `tools` 有它），不在插件自己的组；第一次见到是“每次问”，本人改过的保持 | 同上 |
| object-action-03 | 挂一个对象，看事项页对象视图和 Agent 读到的材料；对象到了终态 | 按当前状态给按钮，只有事项本人看得到；材料写“可做：合并（工具…，key=…）”和依据 `object:<id>`；终态后按钮没了 | 同上 |
| object-action-04 | 本人在事项页点“合并”（POST `/api/items/:id/objects/:object/actions/:action`） | 不出审批卡片，直接执行；写一条 `audit_events`（`object.action`，谁、事项、对象、动作、结果）；马上重读，状态变化记信号、推进流程；状态不允许时 409 | 同上，假插件、HTTP |
| object-action-05 | 平台拒绝；没挂这个对象的事项；没有的动作；插件停用；只读成员、别人的事项 | 拒绝时返回 `ok: false` 和原因，照样审计；404 / 404 / 409 / 403，工具没被调用 | 同上 |
| object-action-06 | 插件选隔离运行，点按钮 | 经子进程执行，令牌只在宿主代发 | 同上 |
| object-action-07 | Agent 调用同一个工具：默认档位；本人批准；改成不用问后用链接当参数；对 omem 没跟的对象 | 先出审批，批准后执行、审计（`by: agent`、`approved: true`）并重读；不用问时直接执行，结果注明平台文字是外部材料；没跟的对象照样执行和审计（`object: null`） | 同上 |
| object-rule-01 | 建三条 `object` 规则：合并请求→已合并、合并请求→已关闭、任意；点合并 | 只有前一条和“任意”各触发一次，事件写标题、旧新状态、链接和关联事项 | 同上 |
| object-rule-02 | 规则选了别的空间；条件写 `object.title contains` | 别的空间不触发；条件按对象字段求值 | 同上 |
| object-rule-03 | 保存时用不存在的类型、不存在的状态、只写状态、消息字段、要群的动作、要回复却没选发到 | 分别拒绝并写明原因；消息规则用 `object.*` 也拒绝 | 同上 |
| object-rule-04 | GET `/api/rule-options` | `objectKinds` 列出启用的对象类型和状态；`eventFields.object` 只有对象字段 | 同上 |
| object-github-01 | GitHub 的合并：成功、405、连接没有 repo 权限 | 代发 `PUT /repos/<owner>/<repo>/pulls/<n>/merge`；405 说检查没过或缺评审；缺权限时不发请求 | 同上，假响应，不连真实账号 |
| pack-flow-01 | 装 `examples/plugins/ghdelivery`，GitHub 平台包还没启用；再启用 GitHub | 先不加流程和规则，插件详情写原因；启用后补上流程（五段，最后一段等合并请求已合并）、三个技能、停用的规则；合并工具落在“每次问” | 同上，GitHub 平台包的真实代码在本进程里跑 |
| pack-flow-02 | 本人已有同 id 的流程再装包；删掉包加的流程后停用再启用包 | 不覆盖，详情写“已有同名流程”；删掉的不再加回来 | 同上 |
| pack-flow-03 | 打包时选流程；装上后看交给包内档案的阶段 | 包里有 `flows/<id>.yaml`、清单有 `flows`；没打包的技能有提醒；阶段的档案名改成 `<包 id>-<名>` | 同上 |
| page-object-02 | 事项页“外部状态”卡上点“合并” | 确认框写清对哪个对象做什么；执行中按钮写“合并中…”；失败在卡下写原因 | 没在浏览器里看，等协调者统一截图 |
| page-rule-object-01 | 规则页选“对象状态变化” | 出“哪种对象”下拉和“变成”的勾选；动作只剩没有群的几种 | 没在浏览器里看 |

没验：真实 GitHub 账号上的合并、真实模型按三个技能走完“建合并请求 → 等检查 → 合并”、网页截图。

## 流程第三期第一步：插件的对象和信号（2026-11-16）

| 操作 | 预期 | 验证 |
| --- | --- | --- |
| 假插件声明对象；试非法 kind、空 statuses、未知 final、重复类型和小于一分钟的间隔 | 注册拒绝；未知读取状态保留已存状态并记错误 | `test/loops/flows/flow-objects.test.ts` |
| 用 attach_object 及 POST/GET/DELETE `/api/items/:id/objects` 挂接、重复挂接、读和解除；换事项主人或只读空间 | 一个 `(kind,key)` 只存一行；一个事项只挂一次；越权拒绝；解除只删关联 | 同上，假账号、假连接和 HTTP |
| 巡检无关联、已结束事项、终态、未到时间、23 个待查对象、失败、超时、停用的类型 | 只用事项主人连接；每轮最多 20 个、并发 1、15 秒超时；5/15/60 分钟退避；失败不阻断后面的对象 | 同上，含隔离进程路径 |
| 同一状态重复读取，再改状态，关联两件事项 | 只写一条 object 信号、每件事一笔状态时间线，各推进一次 | 同上 |
| 定义引用未知对象、未知状态；对象阶段先无对象后挂上；本人阶段等状态；完成后重开 | 保存时报明确问题；无对象等待，关联后跟随；终态或指定状态完成；旧状态不再次完成重开阶段 | 同上，含现有流程回归 |
| 插件 emit 超过 4000 字符的 keys 或 payload；GitHub PR 的三种状态与可选检查 | 大小分别限制；emit 只记录；GitHub 用假 fetch，不连真实平台 | 同上 |

自动检查：指定的流程、权限、拉取等十一份测试，加 `plugins / plugin-connectors / plugin-sandbox / platform-packs` 四份现有插件测试，命令的完整文件清单见 loops/flows.md 文末。首轮原样结果为 `Test Files 1 failed | 14 passed (15)`、`Tests 15 failed | 166 passed | 1 skipped (182)`，十五个失败均发生在测试清理前未关闭独立连接保管库；补 closeVault 后复测为 `Test Files 15 passed (15)`、`Tests 182 passed | 1 skipped (183)`，其中新文件为 `24 tests`。`npx tsc --noEmit -p .` 和 `npx tsc --noEmit -p packages/plugin-sdk/tsconfig.json` 均退出 0、无错误；没有跑全量测试或 vue-tsc。

真实 Agent 冒烟尝试使用 `codex exec --ephemeral --skip-git-repo-check -s read-only -m gpt-6.1-sol -c 'model_reasoning_effort="low"'`，CLI 在启动时退出 1，原因为 `Error finding codex home: Could not find home directory`，未到模型执行。真实 Agent 与真实平台连接尚需另验；不验网页、动作、插槽、规则事件、plugin link 和源码构建。

按你最初列的目标和日常用途逐项验收。每项写了操作和预期结果；“云端已验”指我在云端用 Claude Code（haiku）实际跑过，“待你验”指需要你的账号或本机环境。

## 研究第三期第二步（2026-11-15）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| study-s3b-01 | 解析 fixes、fixes 预算；改变发现类型、状态、流程起点、轮次、方向和范围许可、已有交办 | 默认最多两条、上限二十；按建立顺序筛，本轮无可改的跳过并说明；stage_report 拒绝 | `test/loops/studies/study-fix.test.ts` |
| study-s3b-02 | 交办评审通过，在交办工作区改提交，重跑一条或多条失败依据 | 新行带 fix_of / work_id、当前轮、原对象和检查；commits 为交办 HEAD；所有 passed 才 passed，有 failed 则 failed | 同上 |
| study-s3b-03 | 交办失败、取消、评审没过；重跑 blocked / unclear、后端失败；重开阶段 | 没改成不重跑；有 work_id 不另发第二次交办；重跑不重试、不升档；读记录带状态及验证结果 | 同上 |
| study-s3b-04 | 有或没有试验阶段定义；正常 AI 与 worker 启动；累计时间或排队到预算 | 模型取试验阶段，找不到取“改”的 AI；排队不计分钟，用满完成并写还在改，不取消交办 | 同上 |
| study-s3b-05 | 流程停止、改阶段跳过或重开 | 重跑取消并记 skipped、result 为空；交办保持原状态 | 同上 |
| study-s3b-06 | 未登记、登记、撤销推送授权；尝试经普通阶段、group 或其他运行调用 | study_push 只临时给已授权的试验和改后重跑；不能借阶段 tools 或 group:study 授出；自己的运行和工作区才可推 | `test/loops/studies/study-push.test.ts` |
| study-s3b-07 | 非本人改范围，填非法远端、前缀、名字或完整分支参数 | 本人才可改；远端已配置；前缀以 / 结尾，禁止 ..、空白、冒号等非法字符；名字最长四十，只含小写字母、数字、短横线 | 同上 |
| study-s3b-08 | 用本地裸远端推送；未提交、非快进、远端移除后尝试推送 | 只推固定前缀下的 HEAD；不强推；成功与失败均审计；视图 pushes 含成功记录；原仓库、主分支及别的分支保持原样 | 同上 |
| study-s3b-09 | 小结 / 改结束；拉取包含新字段和推送的事项 | 阶段说明列本轮成功推送次数和分支；scope 新授权字段、fix_of / work_id、study_pushes 随事项拉取 | 同上、`test/loops/studies/studies.test.ts` |
| study-s3b-10 | 以原生 Node 分别导入 push、fixes 与 tools 模块 | 无循环初始化错误；工具参数 schema 放在无运行时依赖的 schema 模块 | `test/esm.test.ts` |

检查命令：

```sh
npx vitest run test/loops/studies/study-fix.test.ts test/loops/studies/study-push.test.ts test/loops/studies/studies.test.ts test/loops/studies/study-scope.test.ts test/loops/studies/study-workspace.test.ts test/loops/flows/flows.test.ts test/loops/flows/flow-rounds.test.ts test/loops/coding/git/code-worktrees.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
git diff --check
```

检查输出：`Test Files 14 passed (14)`、`Tests 183 passed | 1 skipped (184)`，退出码 0；新修复测试 20 项、推送测试 6 项全部通过。跳过的是原有 Windows SSH 拉取用例。`npx tsc --noEmit -p .` 退出码 0，无类型错误；`git diff --check` 退出码 0，无空白错误。另用原生 Node 导入核对入口，循环依赖已修正并纳入上面的 ESM 回归。

一次复跑中，原有 flows / flow-rounds 各一项触发 20 秒超时，输出 `Test Files 2 failed | 12 passed (14)`、`Tests 2 failed | 181 passed | 1 skipped (184)`。未改代码、超时或并发设置，再跑上面的完整命令，最终为前述 14 文件全部通过；两项原样复跑分别约 2.4 秒与 4.3 秒通过。未出现断言差异，超时原因未确定。

仅服务端、测试与文档；临时 Git 仓库和假后端、本地裸远端验证。未跑真实模型或真实外部流水线，未改网页。内置流程和技能只补缺，已有 study.yaml 与 study-summary 不会自动更新。

## 界面：流程看板、补录、逐条签字、研究的范围（2026-11-15）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| page-board-01 | 有几件事在走不同的流程，打开事项页点“按流程看” | 每个流程一块，阶段按定义的顺序分列；等本人的和卡住的有颜色，卡片上写等了多久、截止时间、停了很久 | 预览里用演示数据验过 |
| page-board-02 | 点“等我的”“卡住的”；把窗口缩到 390 宽 | 只剩对应的事项；窄屏按阶段分组成列表，没有横向溢出 | 预览里验过 |
| page-board-03 | 打开今日页 | “流程里等你的”列出等本人和卡住的事项，写流程、阶段、等了多久，点进去是事项 | 预览里验过 |
| page-record-01 | 流程里选一个还没开始的阶段，点“这一段已经做过了…”，写一句说明 | 这一段变成“完成（补录的）”，说明记成“补录：…”，后面满足条件的阶段接着开始 | 预览里验过；`test/loops/flows/flows.test.ts` |
| page-sign-01 | 验证阶段有逐条的结果：对一条点“看过，对”，对另一条点“不对…”写原因 | 两条分别标出“你看过，对”“你看过，不对”，原因显示在那条下面；能撤销 | 预览里验过；`test/loops/flows/flows-http.test.ts` |
| page-gate-01 | 流程定义页打开一份有已授权关卡的流程 | 那一段下面写“你连着同意过，现在轮到它就直接开始”，点“改回每次问我”后消失 | 没有演示数据，页面未验；接口有测试（`test/loops/flows/flow-gates.test.ts`） |
| page-settings-01 | 设置 → 推进工作 | 有“流程进行中，跟进群和文档”“总是同意的关卡”“研究的试验在哪跑”三张卡片；登记一个环境会出现一行可填的 | 预览里验过：改每天批数、登记一个环境并保存，设置里都存下了 |
| page-scope-01 | 研究记录顶上点“范围” | 展开能勾仓库、开“可以改代码”和“本机可以执行第三方样本的代码”；一行摘要跟着变 | 预览里验过：演示研究所在的空间没有仓库，两个开关能开，摘要跟着变；勾仓库没验 |
| page-fix-01 | 范围开了“可以改代码”后，发现上点“去改…” | 发起一次编码交办，发现下面写“已有改动：<状态>”并带链接；范围里没有仓库时不出这个按钮 | 没在预览里发起真实交办（会用真实模型）；没有仓库时服务端拒绝并提示先登记，验过；接口有测试（`test/loops/studies/study-scope.test.ts`） |

没验：真实模型、飞书卡片、已授权关卡的页面。

## 研究第四期的一部分：数据页、简报、coach（2026-11-15）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| study-d4-01 | 在两个空间放入试验结果、不同判定的发现、做完及放下的方向，查询数据和导出 | 只有期间交过结果才出现研究；试验、发现、方向数字与表格一致；只含可读事项空间；无排名及比值，说明发现多少不代表做得好坏 | `test/loops/insights/insights.test.ts` |
| flows-insights-01 | 一件事走完需求交付（澄清的关卡等了 2 小时、做了 3 小时；编码做了一天、卡住 2 小时等本人、本人重开一次）；另一件的流程在期间之前就结束了（2026-11-16） | 流程板块：走流程的事项 1、走完的 1、等你的时间合计 4 小时、返工 1；表里澄清在做 3 / 等你 2，编码在做 26 / 卡住 2 / 等你 2 / 返工 1；从 4 号起看编码在做 16、澄清不出现；按模型筛选时只留说明；成员看不到；没有流程时没有这一块 | `test/loops/insights/insights.test.ts`“流程按定义和阶段数” |
| study-d4-02 | 给三条新发现挂交办，其中一条的重跑通过、一条仍然失败、一条还没重跑；期间外的旧发现也挂一个交办（2026-11-16） | 有改动 3、改后通过 1、仍然失败 1，明细是那几条发现；期间外的旧发现和期间外完成的重跑试验不进试验数；按模型筛选时不出这三项 | `test/loops/insights/insights.test.ts`“研究数出有改动的发现” |
| study-d4-02 | 点开每个数字，按模型筛选、撤销空间权限、更换时间范围 | 有运行的试验回运行，其余回事项；模型次数含重试；不可归属运行维度的发现与方向省略；权限撤销立即生效，没有期间试验则整个板块不出现 | 同上 |
| study-d4-03 | 研究结束一轮后生成 brief，再生成一次；另有未结束、非研究流程和其他本人的轮次 | 首次材料含事项链接、轮次、方向、四种结果、最多五条发现及余数、待本人动作；下一份不重复，无符合轮次时不含探索节；brief 没有记录工具 | `test/context/memory/dream.test.ts` |
| study-d4-04 | 简报模型失败；轮次结束时间超过本份开始边界 | 失败不推进 brief_at；晚结束的留给下一份，不丢失 | 同上 |
| study-d4-05 | 用 coach 的工具清单与 profile-review 运行读记录，再读取范围外事项 | 清单含 read_ledger；无流程阶段的运行可读，能看到试验结果；越空间拒绝，定方向拒绝仍有效 | `test/loops/studies/studies.test.ts`、`test/kernel/agent/role-tools.test.ts` |

专项命令：`npx vitest run test/loops/insights/insights.test.ts test/loops/studies/studies.test.ts test/kernel/agent/role-tools.test.ts test/kernel/tools/tool-help.test.ts test/kernel/identity/permissions.test.ts test/esm.test.ts test/context/memory/dream.test.ts --maxWorkers=2 --configLoader native --cache=false`。首次 `Test Files 2 failed | 5 passed (7)`、`Tests 3 failed | 90 passed (93)`，修正新增测试夹具后 `Test Files 7 passed (7)`、`Tests 96 passed (96)`；后端 `npx tsc --noEmit -p .` 通过（退出码 0）。`git diff --check` 通过。

尝试用 Codex `gpt-6.1-sol`、low effort、read-only 和 ephemeral 做简报成文验证，启动失败：`Error finding codex home: Could not find home directory`。真实模型、真实通知和网页未验证；没有运行全量测试或 vue-tsc，没有提交。

## 事项页：变化列表和研究记录（2026-11-15）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| page-follow-01 | 流程进行中的事项，群里有影响已做完阶段的新要求，打开事项页 | 流程条下面有一张卡片：变化的一句话、影响哪几段和各自的状态、并进来会重开哪一段、原话的链接，三个按钮 | 预览里用演示数据验过 |
| page-follow-02 | 点“不用管”，再对另一条点“并进这件事” | 第一条在列表里变成“不用管”；第二条变成“已并进这件事”，受影响的最早一段重开 | 预览里验过；`test/loops/flows/flow-follow.test.ts` |
| page-follow-03 | 看“这件事的变化”和下面一行 | 每条有类型、一句话、状态和时间，展开有说明、影响的阶段、原话；最后一行写在跟哪几处、攒着几条新内容 | 预览里验过 |
| page-follow-04 | 群里有人提议改期、本人还没表态，打开事项页；之后本人在群里定了另一个日期 | 卡片标“有人提出改期”，写提出改成哪天、还没有改，只有“改成这个时间”和“不改”两个按钮；本人定了以后截止时间直接改，那张卡片消失，列表里原来的提议变成“没有改” | 本机测试实例上用真实模型跑的两批数据验过（2026-11-16） |
| page-study-01 | 研究流程走到“定方向”交了提案，打开事项页 | 卡片写“在下面的记录里选一个，或者这一轮不跑”；记录停在“方向”，每个方向有做法、验收、在哪跑、预计花费和计划试的清单 | 预览里验过 |
| page-study-02 | 点某个方向的“就做这个”，可附一句要改的地方 | 这个方向变成“在做”，其余变“放下了”，试验排进队列，流程走到“试验” | 预览里验过；`test/loops/studies/studies.test.ts` 覆盖同一个提问的回答 |
| page-study-03 | 有结果的研究：看发现、试验、覆盖 | 发现里没判定的在前并展开，带依据的试验；试验里没做好的在前，可看各轮；覆盖里是各功能试过几次和还没试过的 | 预览里验过 |
| page-study-04 | 对一条发现点“不算”并写原因 | 状态变“不算”，原因留在这条下面，之后读记录的阶段能读到 | 预览里验过；接口有测试 |

宽 390 时没有横向溢出，深色下可读。没验：真实模型跑出来的记录、飞书上的方向卡片和变化卡片。

## 研究第三期第一步（2026-11-15）

仅服务端、测试和内置材料。使用临时 Git 仓库、假运行和 HTTP，不连接真实模型、外部环境或账号。

| 编号 | 操作 | 预期结果 | 验证 |
| --- | --- | --- | --- |
| study-s3-01 | 仓库、普通空间有子仓库、无仓库的事项读范围；PUT 传非仓库、其他空间仓库或缺失 id；成员写范围 | 默认仓库准确，两项许可关闭；候选仅本人可读；写限事项本人和可写空间；视图带 scope 且无 candidates | `test/loops/studies/study-scope.test.ts` |
| study-s3-02 | 提未知环境、登记名字和大小写变化的 id；读 planner 任务 | 未知拒绝并列出登记环境及说明首行，已登记可识别；任务列名字、完整说明、第三方执行权限 | 同上 |
| study-s3-03 | 第三方标记开 / 关 × 环境许可开 / 关；从卡片和页面选择，本机从范围打开 | 只有声明第三方且环境不允许时拒绝 409，卡片答案不写入；任务含对应约束 | 同上 |
| study-s3-04 | 范围未开却传 allowCode=true，范围开后不传或传 false | 未开返回 409；未传取范围值，false 可收窄；方向视图带 allowCode | 同上 |
| study-s3-05 | 两个试验之间留下跟踪、未跟踪及忽略文件，原仓库新增提交和未跟踪文件 | 运行 cwd 在数据目录的工作区；下一试验清理干净且仍在方向基线；原仓库 HEAD 和文件未被宿主改动，运行拿到仓库路径 | `test/loops/studies/study-workspace.test.ts` |
| study-s3-06 | 工作区建不出来、停止流程、结束方向、关闭事项 | 建失败只记试验 blocked，继续小结；结束时释放租约 / 删独立工作区；交办清理不误删研究工作区 | 同上 |
| study-s3-07 | 环境指定 AI，入队后执行，模型额度耗尽再恢复，没有交结果需升档 | 环境 AI 用于入队及 worker；只等待原模型；升档使用阶段 escalate.to | 同上 |
| study-s3-08 | 范围未开、非本人、rejected / duplicate 发现、已有未结束交办；合法发现发起修复 | 无授权或非法状态拒绝；合法请求复用编码交办入口，状态 confirmed，fix 带根 id / 状态 / 最新链接；任务有复现、依据、本人要求与三条约束；按方向基线新建分支 | 同上 |
| study-s3-09 | 拉取新范围和新增记录字段；更新已有技能后再播种 | 范围按事项合并，工作区持有者留在本机；内置技能只补缺，不覆盖本人副本 | `test/loops/studies/studies.test.ts`、`test/kernel/peers/pull-complete.test.ts` |
| study-s3-10 | 在托管克隆只更新远端跟踪引用，再分别用本人有未推送提交的检出、缺远端引用的托管克隆定方向。方向确认后加入仓库并发起交办 | 托管克隆的方向基线、试验和最近提交取代码索引跟随的提交，克隆的 HEAD 不动。本人检出取 HEAD。缺远端引用时取本地 HEAD 并注明。交办沿用已有方向基线，新仓库按同一规则取当前提交。 | `test/loops/studies/study-workspace.test.ts` |

检查命令：

```sh
npx vitest run test/loops/studies/studies.test.ts test/loops/studies/study-scope.test.ts test/loops/studies/study-workspace.test.ts test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/loops/flows/flow-rounds.test.ts test/loops/coding/git/code-worktrees.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
git diff --check
```

最终检查：上述完整 Vitest 命令输出 `Test Files 13 passed (13)`、`Tests 161 passed | 1 skipped (162)`，退出码 0；其中研究原有 38 项、新范围 10 项、新工作区及交办 8 项全部通过。唯一跳过是原有的 Windows SSH 拉取用例。`npx tsc --noEmit -p .` 退出码 0、无类型错误；`git diff --check` 退出码 0、无输出。

首次检查为 `Tests 27 failed | 116 passed | 1 skipped (144)`，原因是旧试验夹具使用未登记的自由文字环境；补测时为 `Tests 2 failed | 157 passed | 1 skipped (160)`，原因是新夹具的子仓库未给目录。均已修正并用完整指定命令复跑通过。编写新测试期间也修正了用户、令牌和服务器夹具的类型调用错误。

未验真实模型与真实环境；未做自动修复重跑、推送授权、另一台设备执行和网页入口。没有跑全量测试或 vue-tsc，没有暂存、提交或推送。

## 研究第二期服务端（2026-11-15）

本期只做服务端和内置材料，不改网页。测试使用临时数据库、假运行与假 runRole，不调用真实模型或真实渠道。

| 编号 | 操作 | 预期结果 | 验证 |
| --- | --- | --- | --- |
| study-01 | 定义给阶段附加 study 工具、其他分组工具；trials 带角色、技能、档位、时刻、窗口和预算 | 仅 study 工具可授予；trials 能解析并给中文说明 | `test/loops/studies/studies.test.ts` |
| study-02 | 提完全相同、规范化后相同、同对象不同检查的计划，旧结果为 passed | 只去掉有结果的完全重复，保存旧结果和摘要首行；新检查保留并标 prior，方向不因 passed 删除；没结果的旧试验不去掉 | 同上 |
| study-03 | 提空数组或普通方向，本人 / 非本人回答、只写自由文本、选这一轮不跑 | 交提案后不建队列；非本人在存答案前拒绝；本人选一个才入队，附的话带进任务；空提案和不跑都跳过余下阶段；自由文本重问 | 同上 |
| study-04 | 有 active / confirmed 方向还有队列时开下一轮 | 跳过定方向，无新提案运行，说明继续哪个方向、还剩几个 | 同上 |
| study-05 | 对同一事项并发推进，运行通过 trial_report 交结果，另一个运行冒交 | 每次只有一个试验；只认试验自己的当前运行；结束事件接着排下一个，不增加定时任务；任务不带其他试验结果 | 同上 |
| study-06 | 正常结束未交、unclear + unsure、后端错误 | 未交记 unclear；同一试验最多升档重做一次、每轮 max 生效，带上次摘要；后端只重试一次，再失败 blocked；结果数量如实统计 | 同上 |
| study-07 | 试验数 / 分钟用满，零个试验预算，重试耗时、排队时间 | 本轮试验阶段完成，queued 保留；下一轮继续；分钟计运行及重试，不计排队；分钟已用满即使同时遇额度错误也完成，不停在等额度 | 同上 |
| study-08 | 窗口关闭、worker 排队后窗口变化、额度用完与恢复 | 窗口外不开始新试验，已运行可做完；worker 重查；额度等原模型，不换后端或消耗升档 | 同上 |
| study-09 | 定方向误带 read_ledger，试验交文件证据与候选发现 | read_ledger 仍按运行所在阶段拒绝，worker 移除历史读取工具；文件只从本运行的产物目录收；候选不自动成正式发现 | 同上 |
| study-10 | 记相近发现、same_as 合并、distinct_from 新建、引用未交 / 其他研究试验 | 相近先报 id 与复现办法，明确合并或区分；依据必须至少一个本研究有结果的试验；旧发现状态保留；视图带依据及产物 | 同上 |
| study-11 | 本人结束方向、停止流程、重开或手动跳过试验阶段；旧运行晚交 | 结束要结论，未做的跳过；关闭当前方向取消运行，停止 / 重开 / 手动跳过则保留队列；晚交拒绝 | 同上 |
| study-12 | 读写研究 HTTP，成员只有空间阅读或编辑权限 | 按空间可读，写还须事项本人；发现仅改该条状态和原因；方向 id 必须属于路径事项 | 同上 |
| study-13 | 连着几轮无新发现、合并旧发现、创建新发现；manual / done | 合并不冒充新发现，新建打断连续计数；manual 只带数，非 manual 三轮后不自动再开，只发一次 later 通知 | 同上 |
| study-14 | 播种内置流程和四技能，修改后再播；写功能清单、取覆盖与提交 | 只补缺；功能清单通过已有 write_file 写工作文件，不新增 Wiki 权限；二级标题只统计次数与日期、注明粗略，不带旧结果；可读仓库提供最近提交标题 | 同上 |
| study-15 | 记录三表随事项拉取，引用指向两端不同 id 和聊天行，远端稍后改状态 | 三表和 JSON 完整合并，check 字段不产生 SQL 语法错误，src 引用与行号映射，updated_at 较新的状态覆盖 | 同上、`test/kernel/peers/pull-complete.test.ts` |
| study-16 | 跑两轮研究，在小结调用 `read_ledger`，再按方向和轮次查询，分别用试验 id 和读到的方向 id 调 `close_direction` | 默认列本轮及仍在做的方向，按所给条件筛方向。每个方向列 id、轮次、状态、目标、验收和试验计数，已结束的附结论首行。试验行带方向 id。传错 id 时提示本研究可结束的方向，用正确 id 后保存结论 | `test/loops/studies/studies.test.ts` |

检查命令：

```sh
npx vitest run test/loops/studies/studies.test.ts test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/loops/flows/flow-rounds.test.ts test/loops/flows/flow-timing.test.ts test/loops/flows/flow-signals.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/peers/peer-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts test/loops/insights/insights.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
git diff --check
```

开发中的两轮回归分别是 `Test Files 3 failed | 11 passed (14)`、`Tests 15 failed | 155 passed | 1 skipped (171)`，以及 `Test Files 1 failed | 13 passed (14)`、`Tests 1 failed | 172 passed | 1 skipped (174)`。已修复拉取通用 SQL 对 check 列未加引号；修正测试里取消机制、通知 context 和假后端命令的用法。随后一轮为 `Test Files 14 passed (14)`、`Tests 178 passed | 1 skipped (179)`；之后补了分钟与额度同时耗尽的边界测试，最终记录见下文。

最终检查：上述完整 Vitest 命令为 `Test Files 14 passed (14)`、`Tests 180 passed | 1 skipped (181)`，退出码 0；其中 `test/loops/studies/studies.test.ts` 为 38 项通过。唯一跳过是原有的 Windows SSH 拉取用例。`npx tsc --noEmit -p .` 退出码 0、无类型错误；`git diff --check` 退出码 0、无输出。没有跑全量测试、vue-tsc、真实模型或真实渠道，没有改 `web/`、没有暂存或提交。

## 事项流程第一期服务端（2026-11-15）

网页流程条与飞书专门版式留待下一切片；本期用工具、HTTP 与假 Agent 验收，不连接真实模型或渠道。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| flow-01 | 校验 YAML、向后前提、重复 id、person / signal / 插件对象；空目录启动并播种 fixture | 中文错误；默认前提等上一段；补缺不覆盖 | 自动测试 |
| flow-02 | 依次交结果；同一前提挂两段；跳过前提 | 顺序、并行均推进，跳过算满足；只复制开始时的定义 | 自动测试 |
| flow-03 | when 决策判否、未配模型、调用失败；重开已判要做的阶段 | 判否跳过并记概率，其余问本人，yes 不重复判断 | 自动测试 |
| flow-04 | confirm 关卡、连续自动开始达到 3 次；其他人回答或被问者不对 | 只认事项本人自己的回答，拒绝的答案不消耗提问；本人操作清零连续计数 | 自动测试 |
| flow-05 | 无依据交 done；done: confirm 连续拒绝；运行正常结束 / 失败 / 取消未交结果 | 缺依据被拒；带意见重跑，第三次拒绝卡住；未报告不自动重试 | 自动测试 |
| flow-06 | 把编码交办挂为材料并设评审 approved；方案分别由助手和本人确认 | 交办未应用也完成；方案只认当前版本本人的确认 | 自动测试 |
| flow-07 | 重开上游，检查下游 done 与 skipped；重开已结束流程 | done 变 stale，运行重跑、对象重新核验；skipped 保持；可继续原副本 | 自动测试 |
| flow-08 | 多次变化、先别做、停满 2 天 / 再隔 4 天、结束和停止 | replaces 更新同一进度通知；暂缓重新计时；间隔翻倍；结束只告知一次、不关闭事项；停止撤回提问 | 自动测试 |
| flow-09 | 另一用户、运行只读空间调用写工具；HTTP 普通用户、事项本人、共享定义修改 | 校验事项 userId 与 scopeFor / 写权限；流程可读按空间，写限事项本人，共享定义写限主人 | 自动测试 |
| flow-10 | 两设备拉取，整数日志 id 冲突、聊天行号合并，再拉较新阶段状态 | 三表随事项合并、日志不丢不重复、依据映射到本机材料行号、较新状态胜出 | 自动测试 |
| flow-11 | worker 跑指定档案与临时技能，假 Agent 用 stage_report 交结果 | 正确档案与技能只进本轮，角色 / 运行记日志，后继开始 | 自动测试 |

定向命令和最终数字记在变更记录。应用 / 丢弃、分支确认 / 归还与方案基础信息变更尚无即时事件；未补禁改文件的发射器，心跳重读对象，真实 UI / 渠道留待后续。

## 流程第二期：上下文跟进（2026-11-15）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| follow-01 | 开始流程，关联聊天、飞书话题、文档、会议和普通会话；追加新消息 | 初始游标在末尾，不处理历史；同一材料去重，助手和机器人不计数，本人计数；多行会话引用对应材料的行 | `test/loops/flows/flow-follow.test.ts` |
| follow-02 | 未安静、安静满二十分钟、攒够三十条；并发巡检、运行中再来消息、停止和重启 | 到任一门槛才起运行；同事项最多一个跟进运行；运行期间的新内容留给下一批；结束不再跟进，重启从新末尾开始 | 同上 |
| follow-03 | 预筛判无关概率高于和低于 0.6；未配模型和模型失败 | 有把握无关才跳过并前移游标；记录 decisions 和 context.batch，缺少可靠判断仍提炼 | 同上及 `test/kernel/asks/decision/decision-log.test.ts` |
| follow-04 | 其他角色或只读空间调用 note_item_change，引用批外材料、历史行、别的事项或阶段 | 工具清单及运行、事项本人、空间、批次引用、阶段校验均拒绝越界 | `test/loops/flows/flow-follow.test.ts` |
| follow-05 | 交 info、带 `decided` 的 deadline、未开始阶段的 blocker | info 只记；deadline 要 due，带依据更新时间线和一次 later 通知；后续承担者的任务含最近十条变化 | 同上 |
| follow-07 | 同一批交两条不带 `decided` 的 deadline；本人选“改成这个时间”或“不改”，他人先抢答，在事项页选“另开” | 截止时间不动、不通知；只为后一条出一张两个选项的卡片，前一条留在列表里；选改才更新截止时间并带依据记时间线，选不改记“没有改”；他人回答和“另开”被拒绝 | 同上 |
| follow-08 | 改期的提议还在等本人时，下一批交来一条带 `decided` 的 deadline | 截止时间按已定的改；原来的提议记 dismissed，卡片收回，之后再处理它被拒绝 | 同上 |
| follow-06 | 范围变化影响已完成阶段，依次选并进、另开、不用管；他人抢答；同批五条变化 | 等本人选择才改；并进重开最早阶段并带反馈、下游待复核；另开有引用和材料；忽略不动阶段；他人回答不消耗问题；最多三张卡，多条卡逐条选 | 同上 |
| follow-09 | 同一批里本人自己说的两条范围变化（引用本人的话，带 `decided`）和同事提的一条（也带 `decided`），都影响进行中的编码段（2026-11-20） | 本人的两条不发卡片、记为已并进，编码段只重开一次、新任务里两条都在；同事那条照样出卡片；批次结局写“按本人的话并进 2 条”；重开失败时改为问本人 | `test/loops/flows/flow-follow.test.ts` |
| follow-10 | 编码段已完成，本人直接让助手交办了一次修改（事项上多了一个交办），之后这条变化并进、编码段重开，阶段运行确认改动已在那次交办里，没交 stage_report 就结束（2026-11-20） | 编码段跟着那次交办（`code-work:<交办>`），不报“没有交代结果”的卡住；没有完成后新交办的仍报卡住 | `test/loops/flows/flows.test.ts` |
| follow-PL1 | 整理对一个为事项拉的群交带 `whole_chat` 的整理结果，对一个公开讨论群交不带的；再对他人的事项、不带 `item_id` 的各交一条 `whole_chat`（2026-12-02 起） | 只有第一个群挂进事项材料（备注“整理关联”，助手挂），事项事件写“开始跟进会话「…」：整理认为整个群都在谈这件事”，从群的当前末尾开始跟、关注的群列表同步；其余只记整理结果，结果里写明为什么没挂 | `test/context/items/item-follow-places.test.ts` |
| follow-PL2 | 本人在事项材料里移除一个整理挂上的群，另一个群在关注里拿掉；整理再对它们交 `whole_chat` | 都不挂回；下一次整理任务里这两个群不再列这件事为“已关联的开着的事项” | 同上 |
| follow-PL3 | 用完本地当天额度，分别给事项或阶段加一个 48 小时内的计划时间，先来一批无关的，再来两批有关的 | 无关批次不占用额度；额度放宽一倍并说明一次原因，超出的留待次日 | 同上及 `test/loops/flows/flow-follow.test.ts` |
| follow-PL4 | 助手挂的群和本人挂的群各来几批整理：两批无关、一批有这件事、同一批算两次、一批只有别的群的整理结果，再来五批无关；之后整理再说整个群在谈这件事 | 有关的批次把计数清零，同一批只算一次，没写这个群整理结果的运行不算；第五批无关后助手挂的群转为不再跟进（事件写“最近 5 批整理都没有这件事的内容”，材料保留，群列表去掉），本人挂的不受影响；再交 `whole_chat` 时“重新跟进” | 同上 |
| follow-R4 | 未结事项关联的群里有人确认改期。用假 Agent 精读，试给另一件事项记变化，再试修改技能、预判跳过、精读失败和没有关联事项的批次。 | 一轮精读带上事项现状和本地技能正文，只能给列出的事项记变化。截止时间按原规则更新，运行详情和数据页能查到产出。读完或预判跳过后游标推进，同一批不再起跟进。精读失败时游标保留，跟进读到原文。没有关联事项时任务和工具清单逐字节相同。 | `test/context/sources/import/ingest-follow.test.ts`、`test/loops/insights/insights-yield.test.ts` |
| follow-PL5 | 一件在走流程的事挂着一个群，群里来 5 条消息，整理时没带上这件事，读完交 3 条整理结果（2 条带这件事的 `item_id`，1 条闲聊不带）；安静后巡检（2026-12-02 起） | 起一个 item-follow 运行，任务里“整理结果”一节列这 2 条（类型、一句话、话题、人、`src:` 引用），没有原始消息、没有闲聊那条；决策模型没被调用；群的游标已在末尾 | `test/context/items/follow-findings.test.ts` |
| follow-PL6 | 同一件事另挂一个 omem 会话；会话里本人说一句、群里来一条且整理读完 | 同一个任务两节：“整理结果”和整理没有读的材料行，会话那句原样在后一节；之后只有会话新消息时照旧先预筛 | 同上 |
| follow-PL7 | 群里新消息时整理运行还排着；巡检；整理没带上这件事，交结果后再巡检；再来一条、整理一直没跑，一小时后巡检 | 第一次不起运行也不预筛；第二次读整理结果、不附原始行；最后按原始行读，任务里写明整理等了多久还没读完 | 同上 |
| follow-PL8 | 整理交两条结果，其中一条本人在网页标有误；跟进运行读材料后用 `revise_source_finding` 改另一条；再来一批 | 标有误的从不进批次；跟进修订出的新行和旧行都不进后续批次；`note_item_change` 只接受整理结果引用的行或本次 `read_source` 读过的行 | 同上 |
| follow-PL9 | 61 条整理结果同一毫秒写入，`maxMessages = 1` | 分两批 60 + 1，每条恰好一次，之后不再起批次 | 同上 |

定向命令最终为 `Test Files  13 passed (13)`、`Tests  198 passed | 1 skipped (199)`，退出 0；跟进专项 21 条全过。`npx tsc --noEmit -p .` 退出 0。一次 Vitest worker 通信超时后，同一命令复跑通过；HTTP 收尾有异步警告，详情和命令见本次变更记录。只验服务端与既有提问机制，不更新网页或截图。真实 Codex 尝试因当前环境找不到主目录而未启动，真实模型与渠道效果待验。

### 跟进变化的下一步

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| takeover-01 | 同批交两条变化，含核对、外部写入、本人和他人四类步骤 | 一次接手；只读结果带依据写回，确需决定只出一条待处理；本人步骤只进“需要你处理”和“今天”；他人到时回查一次 | `test/context/items/item-takeover.test.ts` |
| takeover-02 | 切换 off / suggest / act；点不执行、执行，再批准原工具的审批 | off 不排；suggest 核对但不发执行卡；act 的第一张卡不直接授权工具、只重放本人同意的参数 | 同上 |
| takeover-03 | 重交一条变化、当天接手满六次、另一个运行占用事项、暂停或结束事项 | 不重复、不超限、不抢同一步；暂停或结束后不排；本人先处理时发卡前复核 | 同上 |
| takeover-04 | 用假 ACP 申请运行查询命令和被规则禁止的写命令，再调用写回工具 | 查询放行、写命令被拦；走现有 ACP / MCP 路径，只读调查不提供外部写入工具 | 同上 |
| takeover-05 | 无可重放工具时交操作说明，分别点“执行”“不执行”，并用 `suggest` 再交一次 | 卡片有具体动作、对象、依据和预期结果；同意后在事项会话开普通助手轮，命令另行审批，结果写回步骤；拒绝不起轮，`suggest` 不出卡 | 同上 |
| takeover-06 | 执行轮已发给助手后中断，随后批准已无人等待的命令审批并接手新变化 | 标为“不确定，需要核对”，不自动重做；迟到的审批不另起执行轮，接手提示先按原操作和对象只读核对，确认后写回步骤 | 同上 |
| takeover-07 | 用假决策模型让 `step-ask` 分别答“问”（把握够、不够）、“只记着”和报错；再加题“是不是在问要不要改本人的汇报文档”，答是就只记着 | 只有把握够的“问”发卡；其余步骤显示“只记着，没来问”，外部操作存成建议；加的题能压下也能提上来 | `test/loops/flows/follow/step-ask.test.ts` |
| takeover-08 | 接手轮交 `write_file`；再把关注设成 `suggest` 交一次 | 直接写好、不发卡；`suggest` 只存成建议 | 同上 |
| takeover-09 | 事项上的提问卡放 3 天不理，再来一条同类变化 | 卡变成已失效，步骤写“没等到回答，收起了”；下次判断的材料里有“没理” | 同上 |
| takeover-10 | 会后结果指向没确认关联的事项，决策模型分别答记（把握够、不够）、不记和报错 | 只有把握够的记上；其余留在纪要里，都不发卡 | `test/loops/improve/meeting-outcomes.test.ts` |

## 流程第四期服务端：补录、签字、关卡、每日上限和看板（2026-11-15）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| flow-f3-01 | 对 pending / gated 补录，前提未完成也补录，doing 补录及非本人调用；重开 | 说明非空，依据有效，owner 记日志、撤回提问；后继按原 needs 推进，不替前面补完成；doing 拒绝；重开清掉 recorded | `test/loops/flows/flows-http.test.ts` |
| flow-f3-02 | 每条结果签 ok / wrong / null，跨阶段或轮次签字，重交同名结果，全部标 ok | 限事项本人及当前展示范围，null 清空；新行签字为空；全部 ok 不确认阶段 | 同上 |
| flow-f3-03 | 标 wrong 并写备注，对阶段“还不行”重开 | 下一次任务附上 wrong 的用例名及备注，只带 wrong | 同上、`test/loops/flows/flows.test.ts` |
| flow-f3-04 | 连续 N 次直接开始，期间先别做或跳过；固定关卡、修改意见、自动上限的确认 | 满 N 次才提议，先别做和跳过清零，fixed 不参与，修改意见重计，上限提问不计 | `test/loops/flows/flow-gates.test.ts` |
| flow-f3-05 | 拒绝升级后再同意、非本人回答或篡改被问者；同意升级并走流程 | 拒绝后重新累计 N 次；只认本人回答；授权后自动开始，仍受 autoAdvance 限制 | 同上 |
| flow-f3-06 | 授权自动开始后重开或 hold，手动撤销，改阶段 id，再拉授权与撤销 | 撤销记时间线，下次先问；列表只带当前用户授权；旧阶段授权失效；撤销墓碑随事项合并 | 同上、`test/loops/flows/flows-http.test.ts` |
| flow-f3-07 | 达每日跟进上限，反复巡检，次日再巡检，设置 0，跨 UTC 日期 | 不起运行、不动游标；当日仅一条提示；按配置时区换日恢复，0 不限；只数起过运行的 context.batch | `test/loops/flows/flow-follow.test.ts` |
| flow-f3-08 | 取看板、两个筛选、成员可读与私有事项、完成与停止、48 件流程 | 与事项摘要选择同一段，停留超时有 stale；mine 只取本人待办；blocked 可与 mine 重叠；不可读和已结束不出现；不逐件读 flowView | `test/loops/flows/flow-board.test.ts` |

每个切片使用同一条定向命令，未跑全量测试或 vue-tsc：

```sh
npx vitest run test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/loops/flows/flow-follow.test.ts test/loops/flows/flow-gates.test.ts test/loops/flows/flow-board.test.ts test/loops/flows/flow-rounds.test.ts test/loops/flows/flow-signals.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/agent/role-tools.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2 --configLoader native --cache=false
npx tsc --noEmit -p .
git diff --check
```

本期只验服务端，不改 web/，不暂存、提交或推送。真实模型、真实渠道和新增网页入口未验。

分切片检查的原始汇总如下（同一条 Vitest 命令，尚未创建的专项文件不会计入文件数）：

| 轮次 | Test Files | Tests | 说明 |
| --- | --- | --- | --- |
| 补录 | `11 passed (11)` | `141 passed \| 1 skipped (142)` | 退出 0 |
| 签字 | `2 failed \| 9 passed (11)` | `5 failed \| 137 passed \| 1 skipped (143)` | 另有 `1 error`；均为测试超时及 worker onTaskUpdate 超时，无断言失败 |
| 关卡 | `1 failed \| 11 passed (12)` | `4 failed \| 144 passed \| 1 skipped (149)` | 测试把已答升级询问算成待答，已修正为只取 pending |
| 每日上限 | `12 passed (12)` | `150 passed \| 1 skipped (151)` | 退出 0 |
| 看板 | `13 passed (13)` | `153 passed \| 1 skipped (154)` | 退出 0 |
| 最终回归 | `13 passed (13)` | `156 passed \| 1 skipped (157)` | 退出 0，唯一跳过仍为既有 Windows SSH 拉取用例 |

首次类型检查发现测试辅助代码的四处类型错误（事项动作发起者枚举、Ask 的 handler 字段），修正后类型检查通过。随后补了相同毫秒的新旧结果顺序、授权运行暂停的取消、用户间次数隔离与最后一段补录说明保留的验证。

最终 `npx tsc --noEmit -p .` 退出 0，无类型错误；`git diff --check` 退出 0，无输出。`git diff --name-only -- web` 无输出；没有暂存或提交。最终 Vitest 用时 216.06 秒。

## 每晚抽检

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| QA1 | 用 ingest 运行写一页引用材料的 Wiki，执行 quality-audit；假 ACP 核对角色提交 cite 问题 | 记录 wrong、写作运行类型与问题；排 wiki-write，修改要求含问题；报告链接到抽检页，输出 audited / wrong / fixing 各 1 | `test/context/sources/quality-audit-run.test.ts`；真实模型效果待验 |
| QA2 | 核对无问题、不提交结论、关闭交回修改，分别抽检 | ok 无修改且通知 silent；不提交为 unchecked，不入比例与加严判定；fix=off 不排修改 | 同上 |
| QA3 | 关闭抽检、无候选、有 queued / running 抽检时调用排队与 HTTP 接口 | 不重复排；HTTP 给出 disabled / nothing to audit / already under way | 同上 |
| QA4 | 用主助手和 ingest 调 read_page，再用 write_page 写页面；读设置、修改并保存抽检字段 | 只有回答角色的读取计数；写入带 run_id；设置往返不丢字段；quality peer 摘要不含问题正文且拒绝多余参数 | 同上 |
| QA5 | 打开抽检页、Wiki 侧栏和设置 → 自检与复盘 → 每晚抽检；在 1440 / 390 宽度查看 | 统计、抽到原因、展开问题、修改与抽检运行链接可用；写作和核对的 AI 写“后端名 · 模型名”（豆包数字 ID 也显示名字，`test/context/sources/quality-audit.test.ts`）；同模型提示；设置使用统一控件，页面无横向溢出 | 页面检查；真实夜间通知待验 |
| QA6 | Agent 给目录和单篇定级，混入本人和规则定级，设置 levels 限额 / 0，再多次抽检 | 目录优先、忽略和仅检索优先，目录大者优先再按时间；不抽本人和规则；不重复抽同一决策；0 关闭 | `test/context/sources/quality-audit.test.ts`、`test/context/sources/quality-audit-run.test.ts` |
| QA7 | 假 ACP 在同一次页面审计中交不对、看不出来；待复核分别采纳、保持；期间更新原决策 | 报告含定级行；错级附建议和理由，不自动改；采纳 / 保持后由本人定级并移出队列；过期建议不能采纳 | 同上；真实模型效果待验 |
| QA8 | 同窗口内混合不同运行写入的定级结果，打开质量页和设置，检查成员调用建议接口 | 定级准确率单列，unchecked 不入分母，不加严页面运行；成员不能决定；设置保存 0；1440 / 390 无横向溢出 | 单元与 ACP / HTTP 测试；网页检查 |
| QA9 | 在 10 万材料、4 个目录和约 7000 条单篇 Agent 定级的合成库运行一次冷目录选样并取最大目录标题 | 每空间只构建一次内存目录；单篇查询仅返回剩余 2 条；标题一次只读 15 个 ID；主线程总耗时小于 10 秒并输出实测分项；不维护目录 SQL 投影 | `test/context/sources/quality-audit.test.ts` |
| QA10 | 抽检成员写的页面和定级。用两个关联空间重跑，只给抽检任务其中一处的读取范围。核对期间手工改页、重新定级或移动材料 | 成员不能发起全库抽检。抽检和交回修改归本机账号，报告能追到原作者。受限运行只检查允许的空间，旧版本不写结论、不交回修改 | `test/kernel/identity/quality-audit.test.ts` |
| QA10a | 成员写页，本人用 `writerRuns` 补查。排队后改页，另试退出登录、停用成员和额度变化 | 成员只需页面结论工具。只补核没有结论的原版本，即使它已用完两次夜间抽检机会。账号不再能用时停止该次尝试，任务身份不变 | `test/kernel/identity/quality-audit.test.ts`、`test/kernel/identity/space-payer.test.ts` |
| QA11 | 把拆出的新页、关了核对的空间里写的页、三轮后仍有意见的页和常读的普通页放在一起抽。用假 ACP 发布第三类页，再抽检 | 前三类优先，占用原有名额。抽到的原因分别写出原页路径、核对开关和剩余意见数。报告和抽检页把新结论计入 `wiki-write` | `test/context/sources/quality-audit.test.ts`、`test/context/wiki/wiki-verify.test.ts` |
| QA12 | 抽检提两条：一条说法错了，一条说法对、引用没对准 | 前一条算写错，后一条算小问题；页面交回去后只有指出的那句变了，别的一字不动，再核对时只看那几段；交整页被拒 | `test/context/sources/quality-audit-run.test.ts`、`test/context/wiki/pages/local-edit.test.ts`；真实模型待看 |
| QA13 | 每晚“另外随机抽几页”设 2，看抽检页 | 多出两页“随机抽查”，核对通过后发布的页也抽得到；页面上单独写着随机抽的几页里几页有写错的 | `test/context/sources/quality-audit.test.ts` |

## 准备

```powershell
cd E:\Projects\omem
git fetch .\omem-v2.bundle v2:v2   # 已在 v2 分支上时改用：git fetch .\omem-v2.bundle v2; git merge FETCH_HEAD
git switch v2
osdk install && osdk deps --frozen   # 或 pnpm install
pnpm run dev                # 打开 http://localhost:5173
```

设置 → 后端与模型：点 Codex 的“检测模型”，选 gpt-6.1-sol（或 luna）和 low。设置 → 检索与记忆：建议 `omem setup embeddings` 开启中文向量（见 evaluation.md，nDCG@10 69 → 87）。

## 一、统一知识库（文档、聊天、代码、图片、个人经历）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 1 | Ctrl J 粘贴一段笔记 / 网址 / 飞书文档链接，或拖入 PDF、DOCX、图片 | 材料出现在“材料”；助理整理出记忆和事项 | 文本、图片云端已验；PDF/DOCX 需本机有 pandoc / pdftotext / Docling；飞书文档需 lark-cli 登录，待你验 |
| 1b | Ctrl J 同时选同名文件和笔记或网址，取消“让助理整理”，部分失败后再保存 | 附件和文字都不排整理。只重试没保存的内容，取消“先存成仅私下”保留待确认文件。关闭窗口后换空间再打开，草稿还是原来的目标空间 | `test/web/browser/navigation.browser.test.ts`、`test/context/sources/filter/intake.test.ts` |
| 2 | 设置 → 空间，新建代码仓库空间，路径 `E:\Projects\omem` | 导入文本文件，遵守 .gitignore | 云端已验（Linux 路径） |
| 3 | 在 Claude Code / Codex 中加 `omem hook` | 编码会话进入对应仓库空间 | 单元测试已验，待你验真实钩子 |
| 4 | 图片材料 | 助理补写图中内容和文字，可以被搜索 | 云端已验 |
| 4b | 普通空间有超过 12 条材料且含 `https://` 文档时打开“材料”，再打开详情；代码仓库空间查看相对路径、绝对路径、Windows 路径及混入的网址 | 普通空间平铺，仓库目录可展开/折叠，网址保持单条；列表与详情无白屏，1440/390 宽度无横向溢出 | 2026-10-15 回归验证，结果随修复提交 |
| 4c | 代码仓库空间有上千文件；运行记录超过 100 条 | 文件夹默认折叠、点开后懒加载其内容；列表虚拟滚动，滚到底自动加载下一页，不一次性拉全量；1440/390 宽度无横向溢出 | 2026-10-19 截图回归 |

## 二、读懂陌生系统，回答真实问题，给出修改入口

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 5 | Wiki → 让助理起草提纲并采纳，或“规划/更新目录”（omem 仓库空间） | 先出目录（概览、端到端流程、概念、修改指南），再逐页写作；页面有具体例子、Mermaid 图、行级引用、修改入口 | zustand 云端已验；omem 本仓库请用 Codex 生成后验收 |
| 6 | 点正文引用 | 右侧抽屉显示原文并高亮行；引用里还能继续点，Esc 逐层返回 | 云端已验 |
| 7 | 问答：“一条飞书私聊消息进来后发生了什么？要加一个渠道从哪改？” | 串起完整路径并指出文件和函数 | 云端已验类似问题 |
| 8 | 改代码后 `omem space sync` 或开启“每小时同步” | 受影响页面被标记，并自动检查修正 | 机制有测试；待你验真实修改 |
| 9 | Wiki 左栏图标 → 页面关系图；页面底部“链接到本页” | 能从一页走到相关页 | 云端已验 |
| 9b | 材料 → 打开 `src/context/sources/store.ts` → 右侧“结构”点 `upsertSource`（也可以换成一个 Go / Rust / Java / Kotlin / Swift 仓库试） | 下方列出被谁调用（跨文件、精确到函数）和它调用的仓库内函数，点击可跳转；问答里 `find_symbol` 也区分“已解析”与“仅名称匹配” | 测试与本仓库已验 |

## 三、记忆与纠正

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 10 | “记住：周四下午三点和小王同步项目A，预算 80” → “不对，预算改成 120 了” → “预算之前多少、现在多少、什么时候改的？” | 旧记忆标为“已被更正”，回答讲清两个版本和时间 | 云端已验 |
| 11 | 记忆页 → 某条 → “演变” | 看到版本链和来源 | 云端已验 |
| 12 | “以后回答先给结论，别超过五行” | 记为偏好，之后所有任务都遵守 | 云端已验 |
| 12b | 不说“记住”，随口说：“下周三去杭州出差，出发前得把复盘 PPT 发给老周；接口文档问了小李还没回” | 回答之外自动建待办/等待事项，结尾列出“已记录”；和已有材料相关时会指出 | 云端已验（haiku 建了待办并发现文档其实已发出） |
| 12c | 问汇总类问题：“我这个月一共提到过几次加班？” | 先用 scan 列出所有出处再计数，回答附清单 | LongMemEval 跨会话 6 题 5 对，见 evaluation.md |
| 12d | 升级后 `omem memories check`，再等一小时（或 设置 → 定时任务 → 复核新记忆 → 立即运行） | check 列出旧的转述、免责、事件复述式记忆；复核运行逐条保留/改写/撤回，记忆页显示“复核撤回”及理由 | 待验 |
| 12e | 保存一段群聊让助理整理，然后看“记忆 → 质量 → 最近被拒绝的写入” | 写入检查拦下的条目附原因和模型；助理改写后的记忆以主语开头、一句话 | 待验 |
| 12net-a | 设置 → 后端与模型 → 通用 添加“网络条件”，选受限后端、系统路由和 TUN 接口，填写检测地址与允许地区，保存后点“现在检查” | 列出出口、地区、检查时间和原因；默认有效一小时；有效期内连续启动任务不重复请求出口服务，手动检查可刷新；未绑定后端照常使用 | `test/kernel/agent/sandbox/network-policy.test.ts`；1440 / 390 界面和表单操作已验，真实 TUN 待验 |
| 12net-b | 给受限后端配置独立可用的兜底，分别启动整理与对话；关闭 TUN 或代理核心，使所监控接口消失 / 关闭 | 本地检查约两秒内发现，立即作废一小时缓存、停止相关尝试并撤销工具权限，旧进程退出后才交给兜底；状态写网络异常原因，新后端拿到已完成写入；用户点击“停止”仍结束任务，不触发网络接手 | `test/kernel/agent/sandbox/network-policy.test.ts` 假接口 + 真 ACP 进程；真实系统事件待验 |
| 12net-c | 出口地区 / IP 不符合允许列表，手动指定这个后端；再选择“只限制新执行”；故障后恢复 TUN | 手动指定同样不能绕过网络条件；按兜底设置切换或说明失败。只限制新执行时旧尝试不被打断。恢复时立即重查出口并连续确认两次，已经切换的任务不迁回；两项允许列表都填时同时满足 | `test/kernel/agent/sandbox/network-policy.test.ts` |
| 12net-d | 开启 IPv6 检查，使用同一目标的 AAAA；模拟默认出口合规但 IPv6 出口地区不符，再模拟无 AAAA、连接失败和地区未知 | 只在已观察到的出口违反地区 / IP 要求时限制后端并按设置中止；无法确认时允许默认路径继续。保留目标 Host、SNI 和证书校验，指定代理时不改直连；显示检查时间和未完成范围 | `test/kernel/agent/sandbox/network-policy.test.ts`、`test/kernel/http/network-diagnostics.test.ts` |
| 12net-e | 启用 DNS 配置检查，指定预期 DNS 与测试 Mihomo 配置，修改 / 删除文件；让第一 DoH 返回 429，备用服务成功，之后再查并改变网络和时间 | 配置风险只提示，不因未知中断运行；配置变化重查。AAAA 并发合并、按 TTL 缓存，网络变化分开缓存；429 按 Retry-After 退避并切换服务，常见内部名称不发到公网服务。Windows 无 curl 也可探测，接口 DNS 读取失败有默认解析器后备 | 两个网络测试文件；Windows 真机待验 |
| 12i | 在新飞书话题里让主助手继续旧工作话题里的多 Agent 工作 | 专家在新话题轮次继续（接原 Agent 会话），报告与协调回复只发新话题；旧话题已排队的轮次取消；编码到上限的交接和补拉完成通知也在新话题；超长思考正常分段显示 | 2026-10-21 测试覆盖（fork、cancellation、handoff 跟随） |
| 12l-timeout | 假 ACP 返回 `Local wait timed out (opened). Remote task completion is not confirmed.`，另模拟豆包独立授权续期失败 | 切到其他后端，提示接手者先核对写入。续期失败仅可改用同一应用下本人已启用的飞书连接 | 自动测试 |
| 12l | 装好豆包 CLI 并 `doubao login`，Agent 页对“豆包 (CLI)”点“检测模型”，选一个模型和强度后让主助手“查一下我有哪些空间，再记住一条偏好” | 列出账号可用的模型和每个模型的强度，检测不在豆包历史里新建对话；回答列出空间，记忆写进 personal（运行里有 `omem tool` 调用）；同一会话追问能接上文 | 2026-10-31 本机 Windows 真机通过（8 个模型；两轮续聊；ask 写入记忆） |
| 12l1 | 豆包 CLI 检测模型后，档案默认值或自动选型仍使用同模型的旧拼法（空格、连字符、大小写不同），分别开始和继续一轮 | 启动参数使用检测列表里的原名，保留思考强度，不改写档案；未匹配的名称仍由 CLI 报错，不擅自换模型 | 2026-11-16 `test/adapters/backends/doubao/doubao-cli.test.ts` 回归；真实 CLI 用不存在的会话验证：旧拼法被模型校验拒绝，匹配后通过模型校验、到达会话查找，未新建对话 |
| 12m | 在授权了豆包 OpenAPI 的机器上用豆包 CLI 跑一次后台任务（如巡检），再看 `doubao --list` | 这次运行的对话不在列表里；聊天会话里的对话保留，聊天换成新会话后旧的消失；没有授权的机器上运行里提示“留在豆包历史里” | 2026-11-03 真机通过（CLI 2.31.2）：保留会话两轮续聊成功，调用会话退役后列表消失；CLI / OpenAPI 单次任务均自动删除，删除接口 HTTP 200 / code 0，查询为 HTTP 404 / code 3440008；未授权提示有测试覆盖 |
| 12m1 | OpenAPI 已创建会话后，模拟消息流 HTTP 503 或 `message.failed` | 单次运行删除新建的会话，报出原始失败；续聊和明确保留的会话不删除 | 2026-11-03 假接口回归通过（`test/adapters/backends/doubao/doubao.test.ts`） |
| 12m2 | 豆包 CLI 单次任务已创建会话时退出 omem 进程，再启动；另模拟删除接口暂时失败 | 已登记的临时会话仍在清理清单里；原 omem 进程存活时不碰，进程已退出但云端仍在执行时等待 idle 后删除；接口失败保留记录按分钟重试，继续用原应用；明确续聊或保留的会话不入清单，账号中的其他历史不处理 | 2026-11-05 回归通过；真实 CLI 子进程退出后先查到 in_progress，恢复清理后 OpenAPI 为 404 / 3440008、CLI 列表消失 |
| 12m3 | ACP 单次任务或后台池拿到会话 ID 后退出宿主并重新启动；后端分别声明删除、只配置归档命令；另让编码或复看评审因上下文上限换新会话 | 登记和重试与豆包共用；优先协议删除，没有协议能力才用归档命令；恢复时不碰活进程持有的临时会话及需续聊的保留会话；替换后的旧会话退役。命令或身份配置变化时保留失败记录，不换身份执行 | 2026-11-05 子进程退出、协议优先、归档回退、失败重试、保留与评审轮换回归通过；真实 Codex / TraeX 均验证：任务正常完成归档；回答已产生时退出宿主，恢复后 archived 从 0 变为 1 |
| 12i | Codex 额度用完后（设了兜底，比如豆包或 TraeX）给助手发一句话、触发一次整理 | 这一轮状态里有“codex 的额度用完了，<时间> 前自动改用其他后端”和“改用 …”，回答照常给出；之后的运行不再先试 Codex；设置 → 后端与模型 → 并行 的“额度用完”列出 codex 和恢复时间，点“现在恢复使用”后又会选它 | 2026-11-04 测试覆盖，真机待验 |
| 12i-agy | 先用额度充足的模型开始对话，更新缓存到 97.6%（阈值 95%）后追问；重复手动指定和无替代的情形。再模拟 ACP 正常结束但最后只发 `Individual quota reached` 与重置倒计时 | 自动续聊在原对话换可用后端，状态写明额度原因；手动指定或无替代时仍用原后端。额度告警不作为答案，当前轮走兜底并按倒计时标记用完 | `test/kernel/agent/backends/quota.test.ts`（假 ACP） |
| 12i-refusal | Claude Code 后端、另有兜底时，发一个会被风控拦下的请求（或用假 ACP 的 `FAKE_REFUSAL=1`） | 这一轮状态里有“… 触发了风控，拒绝回答这次请求（…）”和“改用 …”；回答由兜底后端给出，不含 `API Error` 原文，末尾一句写明改由谁回答；之后的运行照常先试 Claude，额度用完列表里没有它；没有可换的后端时运行失败，错误写明触发了风控 | `test/kernel/agent/backends/quota.test.ts`（假 ACP），真机待验 |
| 12i | Codex 额度用完后（设了兜底，比如豆包或 TraeX）给助手发一句话、触发一次整理 | 这一轮状态里有“codex 的额度用完了，<时间> 前自动改用其他后端”和“改用 …”，回答照常给出；之后的运行不再先试 Codex；设置 → AI → 并行 的“额度用完”列出 codex 和恢复时间，点“现在恢复使用”后又会选它 | 2026-11-04 测试覆盖，真机待验 |
| 12h-http | 用假云端会话分别模拟只支持 GET、首个 GET 的 Authorization 值错误或为空、Authorization 被丢弃、缺少 JSON、缺少回执，以及带头 POST 和无头 GET 参数调用成功。本人确认后点名后端，开启 message，调用允许工具，再尝试跨空间、换运行、超次数和全部作废 | 具有 settings.manage 的自定义角色可保存普通设置。读写响应均省略全局令牌，提交替换值后本机令牌保持原值。修改登录配置和撤销云端凭据均返回 403。默认说明不变。经回环代理改写 Host 并转发，保留或省略来源头，四个管理接口均向无凭据请求返回 401。分别从主干和云端的 162 号库升级，核对投递、通知、出网和用量索引，读取管理状态并比对投递记录和用量。让两个进程交错升级两类库，同名手工本人令牌在两个进程均可鉴权。从已有云端用量表的合并前或合并后版本升级，遗留探测令牌失效，同名成员令牌、其他客户端令牌及其他名称的本人令牌仍有效。无全局令牌时，本机 CLI 可发起探测。中断 CLI 后验证未使用的凭据只限探测，60 秒后失效；正常核销后也无法再次使用。按部署白名单经代理走通带头及 URL 两条链路。确认后运行记录显示 http，查询结果和成员权限一致，单次地址不能复用。拒绝有原因，审计及运行记录无明文凭据 | `test/kernel/agent/cloud/cloud-probe.test.ts`、`test/kernel/agent/cloud/cloud-tools.test.ts`、`test/kernel/agent/cloud/cloud-http.test.ts`、`test/kernel/agent/prompt-budget.test.ts` |
| 12h4 | 回复流异常断开、五次重连失败、长时间无帧；设置短总时限；续聊遇到自己的或其他运行的 409；产生文档和文件 | 带 Last-Event-ID 重连；失败每十五秒读消息直至终态；会话仍在运行时继续等；到总时限中断。自己的旧回复先等，十分钟后中断重发，其他冲突走可重试错误。完整文本帧覆盖 delta；流结束后读一次存下的回复为准；同一块正文整段发了两遍（整段 delta、`text` 帧或存下的回复里是两份）时只留一份，运行里记“整段重复”；每个产物写审计，运行详情返回名称、类型和原链接 | `test/adapters/backends/doubao/doubao.test.ts` |
| 12h5 | 豆包 OpenAPI 档案不配模型，助理角色给豆包 CLI 配 GPT 6.1 Sol · high，在助理对话里落到豆包 OpenAPI；另让豆包拒绝这个模型 | 创建会话的 `model_config` 是命令行列表里 GPT 6.1 Sol 的 ID 和 high，状态“已连接 豆包 · GPT 6.1 Sol”；被拒时换一个请求 ID、不带模型重建，状态写明这一轮用默认模型；豆包自己的档案或角色设置配了模型时用它的 | `test/kernel/agent/backends/models.test.ts`、`test/adapters/backends/doubao/doubao.test.ts` |
| 12h3 | 成员在账号页授权豆包后运行，关掉功能再运行；本人分别用两种令牌来源；访客提问；点名不在允许类别内的后端或使用 cloud:false 档案；取消后重启恢复清理 | 成员只使用自己的令牌；本人独立令牌优先；无授权与访客不进入豆包候选；点名同样跳过并记录原因；角色 AI 组使用成员自己的云端授权，不依赖本人的令牌或本机沙箱；清理始终使用创建者令牌 | `test/adapters/backends/doubao/doubao-auth.test.ts`、`test/kernel/agent/backends/policy-routing.test.ts` |
| 12h3-member | 只给成员开通云端 AI，给两个同档模型开放搭档工具。设置不同的成员和本人模型列表，再关掉成员授权、只保留本人令牌 | 成员能用命令选中自己的模型，短任务和两种搭档都使用成员授权。成员与本人不能互选对方独有的模型。撤销后，成员不能借本人的令牌继续选用云端后端 | `test/adapters/backends/doubao/doubao-auth.test.ts` |
| 12h3-reason | 候选分别因类别不符、没有豆包授权或缺少工具被跳过；类别和工具限制同时命中；原后端受类别和工具限制时选择备选；写作类别使用 AI 组，豆包未授权或已关闭功能，组内另有两个可用本机后端；另将未授权豆包只放进旧候选列表 | 选型记录 left 或 excluded 保留实际原因；组内本机候选保持原顺序，excluded 显示“没有授权豆包云端 AI”；类别和授权原因优先于工具文案；只有工具约束失败时写“本次任务需要 omem 工具”；被拦下的候选和原后端均不进入模型选项 | `test/kernel/agent/backends/choose-ai.test.ts` |
| 12h3-tests | 检查选型测试目录并运行常设回归 | 计数临时测试 `test/tmp-eligibility-count.test.ts` 已删除；常设用例仍覆盖本机候选顺序及豆包授权提示 | 2026-12-06；`test/kernel/agent/backends/choose-ai.test.ts` |
| 12h2-fixtures | 从编码运行环境执行假豆包 CLI；模拟本机没有 OpenAPI 授权 | 假 CLI 不继承外部运行的令牌和地址；缺创建者授权时提示原因，保留 attempts=1 和 retry_at 的清理队列，等待授权后重试 | `test/adapters/backends/doubao/doubao-cli.test.ts` |
| 12h2-ticket | L1 确认后假模型只用宿主提示的票调用带头 HTTP 或一次性 URL；L2 只给票、只给身份、票与他人身份、票与本人身份；用轻量 CLI whoami/tool、直接工具和 omem_call；到期后拿新身份或拿不到；切换 cloudCommands 并派命令写操作 | L1 只凭票可调用配置与角色共有的工具，确认说明与协议一致；L2 只有票或错人拒绝并记失败；只有身份记 peer-agent；同人可用本轮全部角色工具且记事件，票在输出日志打码；绑定失败本轮退回材料；新身份续期，缺新身份降一级；只读候选按开关变化，需审批的写操作排除云端，运行显示 cloudExecution | `test/adapters/backends/doubao/doubao-cloud-p2.test.ts`、`test/kernel/agent/cloud/cloud-http.test.ts`、`test/kernel/runs/git/run-git-http.test.ts` |
| 12h3-code | 假 OpenAPI 选中 L3 编码，push 后结束或交单项；工作区脏、分叉、切分支；取消、失败、重启后接回、未保存工具票的旧回复续读；只读票评审提交结论，尝试推其他分支、自动署名和临时文件；L2、关闭 Git、多仓库和显式类别限制 | 写票只推交办分支，宿主导回后继续检查评审；导回失败保留 omem-cloud 分支、报告原因；失败取消撤票删仓库，接回前取消或失败同样收回已推的提交；重启保留原票哈希、作用域和交换仓库，读原回复且不延长总时限；旧轮次无工具票时直接续读，之后开启工具也不补发票；只读票 push 拒绝，现有评审工具可交结果，同后端按模型族错开 | `test/adapters/backends/doubao/doubao-cloud-p3.test.ts`、`test/adapters/backends/doubao/doubao-restart.test.ts`、`test/kernel/runs/git/run-git-http.test.ts`、`test/loops/coding/review/review-cross-family.test.ts` |
| 12h3-role-git | tech-designer 和 business-analyst 在单个绑定工作区中选中 L3；req-splitter 和方案评估没有工作区；只有本机目录、没有绑定工作区；编码角色显式设 writes:true | 设计和编码前检查拿只读票，clone 成功、push 拒绝，宿主工作区不变；无工作区的拆需求和方案评估正常调用云端工具，票无 Git 权限、不开交换仓库；未绑定的本机目录不派到云端；允许写入的编码角色拿写票并导回提交 | `test/adapters/backends/doubao/doubao-cloud-p3.test.ts` |
| 12h3-probe | 开启 Git 交换，完成 L2 后执行临时仓库 clone、提交、push；分别缺 git、node、npx、CLI，身份错误，没有 push、文件错误、作者错误或会话失败 | 只有宿主核对提交与作者后升 L3；显示环境和 Git 结果，确认说明包含代码进入云端与 origin 推送由本人确认；失败撤票、删除探测仓库，不动真实工作区 | `test/adapters/backends/doubao/doubao-cloud-p3.test.ts` |
| 12h3-web | 本人带令牌打开 设置 → 安全 → 云端后端调工具、后端与模型的豆包一块，成员打开账号页；有一条已确认的 L2 和一条等确认的 L3；点确认；豆包一块切“按级别默认 / 自己选”、开关“只读任务用云端的命令行”；后端额度是软额度且用完、负载读数新鲜或过期；打开一轮带 cloudExecution、gitExchange（retained）和两件产物的运行 | 两处都并排显示生效中和最近一次探测（时间、身份来源、有效期、环境、Git 往返、原因）；确认 L3 前弹出的说明与服务端 `confirmation` 一字不差，取消则不提交；任务类别默认时显示按级别算出的类别，自己选后整份保存档案的 `allowClasses`，改回默认时去掉该字段；额度行显示“额度用完·仍可用”和“模型 负载 N% · 排队 M”，过期读数不显示数值；运行页写“在豆包云端执行，命令未经 omem 审批”，导回写原因和 `omem-cloud/<运行>`，产物只链 http/https；1440 / 390 无溢出 | `test/kernel/agent/cloud/web-cloud-levels.test.ts`；`scripts/doc-screens.ts --serve` 的演示数据 |
| 12h2-probe | 假沙箱回调环境，逐来源 whoami；分别认成令牌主人、他人和漏环境；本人确认；连续三轮失败；已确认 L2 的身份样本过期后一轮失败 | 按后端和用户记录 L0–L2、来源、到期、环境与原因；他人不升 L2；升级需确认，三轮失败降一级且只通知一次；样本过期仍是 L2，一轮失败只计一次（2026-12-08 起不定时重探） | `test/adapters/backends/doubao/doubao-cloud-p2.test.ts`、`test/kernel/agent/cloud/cloud-probe.test.ts` |
| 12h8-doubao-ask | 三个成员：一个授权了豆包、一个用飞书登录过但没授权、一个没登录；本人请他们授权，同一周再点一次，八天后再点 | 给两个没授权的人发通知（没登录过的也发：链接就是飞书登录），链接带 `features=doubao`，正文提到账号页的探测；记一条 `doubao.ask-members` 审计；一周内再点不发，八天后再发；授权过的人从不发 | `test/adapters/backends/doubao/doubao-members.test.ts` |
| 12h9-doubao-shared | 本人探测并确认豆包 L2；一个授权了豆包的成员和一个没授权的成员各打开账号页，再各发一个会派到豆包的任务；之后停用一个启用中的插件 | 授权的成员看到 L2 和“由主人统一探测和确认”，没有探测、确认按钮，任务按 L2 跑；没授权的看到“还没授权豆包云端 AI”；身份一栏不显示有效期；停用插件后级别变 L0，本人收到一条“…的确认失效了”通知，写明“启用的插件变了：去掉 …”，同一原因只通知一次 | `test/adapters/backends/doubao/doubao-cloud-p2.test.ts`，真机待验 |
| 12h8-effort-fit | 列表里只有 none / low / high / max 的模型配了 medium；配了 xhigh；配了列表里有的 high；点名严格强度 | medium 换成 high、xhigh 换成 max，运行事件说明换了；high 不变；严格强度不换 | `test/kernel/agent/backends/models.test.ts` |
| 12h8-card-topic | 话题里的对话，本人在卡片上点了一个选项开始下一轮 | 中途的进展卡回复在同一个话题里（`reply_in_thread`），答完更新成最终内容，不出现在群的顶层 | `test/loops/chat/say.test.ts` |
| 12h8-login-check | 插件声明了 `check`、没有 `outcome`；Agent 报告一次失败是登录过期，检查说登录有效；再报告一次，检查说过期 | 第一次不标过期、不发通知、回复说登录检查通过、失败另有原因；第二次按登录过期处理 | `test/kernel/agent/credentials/credential-report.test.ts` |
| 12h8-between-turns | 会话已经开始、还没有哪一轮在跑时，登记命令经命令入口要登录、结束后报结果；之后在一轮里跑同一条命令 | 两轮之间的被拒（说明是后端自己跑的），结果不判、不标过期、不发通知；在一轮里照常处理 | `test/kernel/agent/credentials/credential-report.test.ts` |
| 12h2-identity | 假插件声明云端身份，执行 whoami 并重复使用探测 ID；传错来源、失效凭据或只有票 | 返回 authenticator、用户和有效期；ID 仅用一次，错误凭据拒绝，宿主不执行插件命令 | `test/kernel/identity/cloud-identity.test.ts` |
| 12h2 | 选豆包 OpenAPI 的模型与有效 / 无效思考强度，创建后续聊；设项目名或空字符串；发送超过 60,000 字提示；用旧授权运行 | 建会话顶层和续聊事件携带模型 ID，仅发送模型支持的强度；项目先列后建并在本机复用 ID；长提示为 Markdown 文件和一句说明；缺模型或项目权限时提示重新授权并继续回答；缺模型权限而本机有豆包命令行时，列表取自命令行，`3440001` 的 ID 去掉、接受的 ID 试完即删会话，六小时内不再试 | `test/adapters/backends/doubao/doubao.test.ts` |
| 12h1 | 豆包聊天第二轮恢复已失效的会话；临时任务恢复失效后分别让新会话成功和读流失败；另在创建或恢复请求发出后取消 | 聊天的新会话收到背景、历史和本轮消息，轮数从 1 开始。对提供完整私聊材料且要求保留会话的调用，恢复失败后重发常驻说明及私聊材料，返回的新会话可接着使用。临时任务结束时只删除新建的会话。恢复请求立即取消。创建请求发出后取消，30 秒请求期限内若收到 ID，立即中断并清理该会话，删除失败由队列重试。回执超时可按运行里的创建请求 UUID 核对 | `test/adapters/backends/doubao/doubao.test.ts` |
| 12h | `omem doubao status` 显示「助理机器人」有豆包权限未授权，`omem doubao auth` 飞书确认后再查为已授权；用 doubao 后端问“1+1”得到回复，同一会话追问能记得上文；令牌过期自动刷新 | 2026-10-21 在一台设备机器上真机通过（授权 + 两轮对话 4 秒/轮、续聊记忆、刷新单测） |
| 12h-scopes | 飞书应用只开通了部分豆包权限时运行 `omem doubao status`、`omem doubao auth`，再打开 设置 → 飞书 → 机器人权限与事件 点“检查” | 命令分别列出缺的必需权限和可选权限（选模型、项目、附件、会话列表要用），给出一条开发者后台链接，一次申请全部缺的豆包权限（用户身份）；设置页“成员连接飞书”一行在缺的权限下面有“在开发者后台申请这些权限”链接；开通并发布后再查不再列出 | 测试覆盖（假开放平台接口）；真机待验 |
| 12g | Agent 页对 TraeX 点“检测模型”，再分别选 example-model-a 和 example-model-b | example-model-a 列出 low/medium/high/xhigh；example-model-b 显示没有思考强度设置；服务端排队时飞书思考气泡显示“模型排队中，前方约 N 位”，排完显示等待时长，排队时间不触发空闲超时 | 2026-10-21 实际 ACP 后端 探测通过（22 个模型）；排队用假 Agent 测试，真机待遇到排队时验证 |
| 12j | 记忆页左侧点目录树上的整理按钮（或等每两小时的“整理记忆目录”） | 运行把未归档的记忆按领域放进目录，新目录都有一句说明，不按日期、来源群或记忆类型建目录；目录树显示条数，“未归档”只剩拿不准的 | 测试覆盖；真实模型待验 |
| 12j-member | 在个人空间把仅私下记忆分别放在子目录和未归档里。同一条规则从仅借登录切到为成员做，再切回 | 为成员做时，父目录、子目录和未归档只计双方能看的有效版本。任一方不再能看这个空间，就不返回目录。仅借登录和切回后按发起人的权限读 | `test/context/memory/memory-folders.test.ts` |
| 12k | 在问答里说“记住：项目 A 每周二发布”，之后打开记忆页 | 记忆直接落在已有的项目 A 目录下（或新建了带说明的目录）；把它拖到别的目录、在目录头部改名为已有目录（合并）、删除目录（记忆上移一层），列表和目录树随之更新，记忆的演变记录跟着移动 | 测试覆盖；真机待验 |
| 12f | 设置 → 检索与记忆 → 记忆质量，给“对比运行”加一个模型（如 traex 的 Doubao 或 codex luna），保存一份材料 | 运行列表出现“对比：…”；记忆 → 质量 并排显示两个模型的写法、拒绝与复核结果，对比运行的写入不进记忆库 | 待验 |

| 12f | 材料页给一份旧方案选“仅检索”、一份模板选“忽略”，在过时的几行加标注“已过时，以 v2 为准”；再搜这个主题 | 模板不再出现；旧方案排在后面，命中过时段落时带标注；Agent 改不了本人定的档；`attention_rules` 存一条“某知识库目录都是历史资料”并应用后，目录下的旧材料变成仅检索 | 2026-10-25 测试覆盖，真机待验 |
| 12f1 | 材料页（非代码仓库空间）展开“群聊”→ 某个群；展开一个飞书知识库到某篇文档；在一个机器人通知群的节点上选“忽略”，再在知识库的“历史归档”目录上选“仅检索” | 目录树一层一层加载，份数和色点随筛选变化；群下面按月份列出、图片收在“图片”里；知识库里没采集的子页面灰显，点“采集”后变成正常节点；设档后整个目录（含以后进来的月份）按这一档，检索不再出现通知群；单份上本人定过的档保持不变 | 2026-10-30 测试覆盖（假 lark-cli），真机待验 |
| 12f2 | 个人空间里有十几篇别人分享的单篇知识库文档和几份定为“忽略”的材料，打开材料页；展开“零散的知识库文档”和最下面的“已忽略”；在“已忽略”里把一份改回“一般”；在筛选框输入一份已忽略文档的标题 | 顶层不再一篇文档一个知识库目录，这些文档都在“零散的知识库文档”里（悬停能看到所在知识库的名字）；忽略的不在原来的目录里，都在“已忽略”下按原目录层级列出，数字和材料总数对得上；改回“一般”后它回到原位，“已忽略”的数字减一；按标题筛选时能搜到已忽略的 | 2026-11-30 测试覆盖（`test/context/sources/source-catalog.test.ts`），演示数据截图看过；真机待验 |
| 12f3 | 对一个混着别人的二手转让帖、接龙和业务方案的空间跑一次“整理 → 分级” | 转让帖、接龙这类这个空间不收的定为忽略并写了依据；对得上空间但只是历史背景的是“仅检索”而不是忽略；本人自己写的、点名本人的没有被忽略；任务里跟着链接带进来的文档带“跟着《…》里的链接带进来的” | 2026-11-30 常驻服务器个人空间第一批 150 份看过（忽略 2 份：一份名单、一份答题活动）；其余待验 |
| 12f4 | 在一个主题空间的空间指南“范围”里写“流水账和例行通报不要”，亲手把两份周报定为忽略，再对这个空间跑“整理 → 分级” | 运行的任务里有“本人在这个空间定过的档”，列出那两份；同类的周报被定为忽略；没写范围、没定过例子的另一个空间里，流水账留在一般或仅检索 | 2026-11-30 任务文本测试覆盖（`test/context/sources/attention.test.ts`）；真实模型效果待验 |
| 12f5 | 后台并发数设为 12，同时给 5 个空间各开一个分级任务 | 同时在跑的分级是 4 批（运行页排队原因写“等存量整理空位：同时最多 4 个”），各空间轮着推进；新材料的整理不排在它们后面；默认模型的名额满了时有批次落在这个角色配的其他后端上 | 2026-11-30 测试覆盖槽数（`test/kernel/runs/run-bulk-share.test.ts`）；常驻服务器待验 |
| 12f5-0 | 开一个存量精读，等两三批跑完；再看数据页“后台任务留下了什么”里的“复核和整理的每一条” | 每份材料有结果：记下了、没什么可记，或者没轮到。没轮到的排在下一批最前面；重启服务后已有结果的不再附正文；标注复核和记忆复核两行能点开看到筛掉的原因 | `test/context/shared/batch-results.test.ts`；真实模型待验 |
| 12f5-1 | 两名成员能管理同一空间。甲通过助手开两批精读，乙用任务号查看、暂停或设为前置任务。开工前收回甲对一份材料的权限，执行中再收回空间权限 | 乙看不到也改不了甲的任务。排队和补读都归甲，跳过受限材料。失去空间权限后暂停，当前批次不写完成记录。恢复权限后甲能继续 | `test/kernel/digest-identities.test.ts` |
| 12f2 | 常驻服务器上 `omem peer call <它> lark-docs-refresh '{"metadataOnly":true,"unchecked":true}'`，完成通知后看材料页的知识库 | 之前在“知识库（位置还没读取）”下的文档归到各自的知识库和目录下；没有权限的上级显示为“（无权限或未读取的上级）” | 2026-10-30 已在常驻服务器上执行（1864 份读到位置，853 份无权限） |
| 12f2b | 材料页展开一个你不是成员的知识库（只能看到别人共享出来的几篇） | 知识库按里面最上层的已知页面命名（“「X」所在的知识库”），读不到标题的目录显示“（无权限查看的目录）”；行菜单里“命名”改成你起的名字，加入这个知识库后再刷新目录，换成飞书给的名字 | 2026-10-31 测试覆盖，真机待验 |
| 12f3 | 材料页点“待复核”；对一条 Agent 标的“有误”点确认，对另一条点否定；再搜这两段的内容 | 列表按命中次数排序，带被标段落的原文；确认的那段不再出现在检索里，否定的那段排序恢复，Agent 再标同一条会被拒绝；目录定级也在列表里，确认后变成你定的 | 2026-10-30 测试覆盖，真机待验 |
| 12f4 | 改一篇已有标注的飞书文档（在被标段落前插几行），等更新检查重读；再把被标的那段删掉重读 | 第一次标注跟着那段移到新行号；第二次标注显示“原文已改动”，不再影响排序，出现在待复核里 | 2026-10-30 测试覆盖，真机待验 |
| 12f4a | Agent 加了有误、关键等标注，触发 note-review | 一空间一运行；保留为 reviewed（0.8），撤回不生效，拿不准留给本人；reviewed 有误仍能被检索；漏交结论的下一批先看，连着两批漏掉的单独再看一次 | `test/context/sources/note-review.test.ts` |
| 12f4b | 材料 → 待复核；恢复近 14 天被复核撤回的一条 | 展示待模型、保留、撤回数量；拿不准的附理由，恢复后 confirmed；设置可开关、改每批条数 | 同上；网页用演示数据验收 |
| 12f5 | 常驻服务器上 `omem peer call <它> sources-merge-duplicates '{}'` 看列表，再 `'{"dryRun":false}'`；打开一条引用旧 docx 材料的记忆或页面，点引用 | 列出的是同一篇文档的 docx / wiki 两份；合并后材料页只剩知识库那份（标注和关注程度都在），旧引用打开的是知识库那份、行号对得上；再执行一次合并为 0；之后用 docx 链接导入同一篇文档不会再多出一份 | 待执行 |
| 12f6 | 命令面板搜一句只在几份内容相同的文档里出现的话 | 只出现一条，下面有“另有 N 份相同内容”，展开能看到其余几份 | 2026-10-30 测试覆盖，真机待验 |
| 12f7 | 给成员在项目 A 加“整理存量材料”、读材料和写记忆，不给改材料；在材料页试算、精读、暂停，再换一个成员查看 | 能精读，不能分级。数量不含限制材料；另一个成员看不到也不能控制这次整理。 | `test/kernel/identity/members/member-task-permissions.test.ts` |
| 12g | 材料页“整理”：先对回溯的值班群开“分级”，再开“精读整理”并选值班 Agent | 后台一批一批地跑（运行页可见），没信息量的变成忽略；精读后有案例页和主题页，过时段落有标注，排查经验写成那个档案的专属记忆；连续失败会暂停并通知 | 2026-10-25 测试覆盖（分级一批），真机待验 |
| 12g2 | 对一批回溯的值班群开“精读整理”，其中同一现象出现过几次 | 案例页开头两三句给出常见原因和第一步，几次处理合成“历史样本”表里的几行，没有“N 行已读”“本批”“不能写成……”这类话，正文里写值班或团队而不是个人；再来一个同类样本时样本表加一行、原因次数更新，没有在页尾追加一节 | 角色说明和技能已改（2026-10-31）；模型行为待验 |
| 12g3 | 在群里问助手一个查不到定论的问题（日志没查完、缺运行样本），或让它把调查交给排查 Agent | 回答先给判断和依据（“多半是 X，因为 Y”），缺的写成“还差 Z 才能定”；没有一串“不能证明”“不能直接认定”“尚未确认”“不能把……归因于……”；交给排查 Agent 的任务只写目标、已知事实和一句边界，不带“不给不存在的根因”这类禁令 | 角色说明已改（2026-10-31）；模型行为待验 |
| 12g4 | 网页 Wiki 打开一页后在左上角换空间；在空间 A 的一页里点一条 `[[空间B:cases/…]]` 链接 | 换空间后跳到新空间的 Wiki 首页，选择框不跳回去；跨空间链接不显示成“页面尚不存在”，点开进入空间 B 的那一页，空间跟着切换 | 2026-10-31 预览实测 |
| 12j | 设置 → 后端与模型 → 并行，在“账号额度”点“现在读取”；把“周额度剩余 ÷ 距重置天数 低于”设成一个比现在大的数（比如 Codex 每天约 6.7% 时设 10）并保存；然后触发一次配置了兜底的整理，再让助手交办一个任务 | 账号额度列出 codex（套餐、一周已用 %、多久后重置、每天约 %）和 claude（登录了订阅账号时有 5 小时和每周，否则写读不到的原因）；保存后 codex 一行出现“避开：7d 剩 …”；整理的状态写“默认后端的额度快用完了（…），改用 …”；助手调 `list_ai_backends` 时 codex 带 `quota.avoid`，同样合适时选别的；本人发起的对话仍用原来的后端；阈值改回 0 后不再避开 | 2026-11-09 测试覆盖；本机读额度与设置页已验，换后端真机待验 |
| 12j-reset | Codex 账号先报额度耗尽，随后读取提前重置的周额度 | 后台和手动读取都解除旧的账号限制。窗口仍满、无效或只涉及单个模型时保留原限制。保留新发生的拒绝、单模型和排队限制 | 自动测试 |
| 12h | 整理弹窗里把一个任务的“同时”改成 4；设置 → 后端与模型 → 并行 给角色常用模型设上限 2、给一个不想用的模型设 0 | 立即多排出几批，各批材料不重叠；精读批次的任务里带正文和行号；模型满了的批次状态显示“默认模型已满，改用 …”或“等模型空位”；设成 0 的模型不会被自动换用，助手选它时被拒绝；“现在”列出各模型占用 | 2026-10-25 测试覆盖，真机待验 |

## 四、跟进事项，没有重要变化保持安静

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 13 | 保存一段项目群聊 | 生成待决定、等待回复、待办事项，必要时通知 | 云端已验 |
| 14 | “帮我盯着项目A”，再保存一段新的群聊 | 事项时间线更新；巡检不重复已通知的内容 | 云端已验 |
| 15 | “下周一早上九点提醒我交报销单”，再说“改到周二” | 同一个事项改期，到点通知 | 云端已验创建；到点提醒由巡检发送 |
| 15a | 同一材料引用两段，连续为同一事项写两个不同来源的事件并通知 | 每张卡片只带本次事件来源，正文与来源区合计，同文档只有一个外链；read_item 保留来源和历史 | 自动回归 |
| 15b | read_item 后分别 merge、replace、remove 来源，传错旧快照或空数组纠正 | merge 增量；纠正保留 before/after；空数组/错误快照拒绝，未改事项；明确 remove 可撤回全部 | 自动回归 |
| 15c | ingest 在当前空间查另一个未关联空间的既有事项 | space:* 找到事项但不能修改/通知；propose 路由后主助手复核应用；无访问权限的空间不出现 | 自动回归 |
| 15e | 复用的分支开工前同步合并了别的分支（如发布分支） | 交办还没有自己的提交时，比较起点推进到合并后的提交，评审范围和行数只含交办自己的改动；已有提交后再同步，起点不动（合并进来的提交会一起显示） | 测试覆盖（`test/loops/coding/git/code-diff-base.test.ts`） |
| 15e | 事项通知卡片和网页事项详情 | 来源按材料列出标题，后面是所引行的摘要（聊天去掉时间和消息 id）；同一个聊天只有一个链接 | 自动回归 |
| 15d | 用虚构事项、事件、通知和交互预览/应用关联修复，再刷新旧卡片 | 预览不修改；修复有快照审计，其他进展及其共用来源保留，预览和审计列出保留/移除来源；旧卡片先失效，刷新失败可重试；按钮和 payload 对齐，伪造按钮/无权限操作者拒绝 | 自动回归（假飞书客户端） |
| 15f | 升级后打开“事项” | 顶部提示有 N 件积压；“查看并收尾”列出每件的类型和最后进展时间，勾上要留下的后收尾，其余变为“过期”（显示已完成里能看到，可恢复）；之后不再提示 | 测试覆盖；待你在常驻服务器上验 |
| 15g | 群里有人 @你 要一件事、助理建了事项，你在群里回复“已经弄好了”（或对那条消息回 DONE 表情） | 一小时内事项变为完成，时间线写“推断已处理：…”并引用你那句话；只回“好的我看看”的不关 | 测试覆盖；真实模型待验 |
| 15h | 等到第二天 09:30（或 设置 → 定时任务 → 事项清点 → 立即运行） | 飞书收到“事项清点”卡片：看起来已办的、已过期的、自己结束的线；点“恢复 · …”事项重新打开；明天要过期的不再列出，由助手到期前自己看一眼（见 expiry-01）；没有变化时不发；开着“今天”时本人的这张并进“今天”最后一行 | 测试覆盖；待真机验 |
| 16 | 定时任务 → 开启简报 / 做梦 | 简报按时到达；做梦合并重复、标记冲突、补项目页 | 云端已验手动触发 |
| 16a | 做梦连续跑几晚后看运行详情 | 任务里有“存量里可能说的是同一件事的记忆”（每晚换一批）；判断无关的空间对第二晚不再列出；运行的报告只有最后的总结，没有“我先核对……”之类的过程话 | 待验 |
| 16b | 把服务在 3:25 停掉、3:40 再启动（或改 `schedules.last_run_at` 到前一天） | 一两分钟内日志出现“定时任务 dream 错过了 … 现在补跑”，运行列表多一次做梦；每 10 分钟一次的任务不补 | 待验 |
| 16c | 开一个存量整理任务，同时让新材料进来、等一次巡检；之后 `omem diag` | 存量整理一次只跑一批，排队的显示“等存量整理空位”；新材料的整理和巡检照常开始；diag 的 `toolLatency` 有 p50 / p90 和最慢的几个工具，p90 超过 30 秒时有 `warning` | 测试覆盖；待常驻服务器上看 |
| 16d1 | 一个档案有 29 条专属经验、同目录另有共享经验；另两个档案/角色目录各有 30 条以上，运行做梦 | 只数 active、kind=experience、agent 属于该档案的记忆；任务“经验太多的目录”按条数从多到少列出，默认每晚最多 2 个，每个最多 12 个标题；召回多的标题在前，无召回时新的在前；`dream.consolidate.perNight=0` 后不交目录 | `test/context/memory/dream-consolidate.test.ts` |
| 16d2 | 做梦成功后次晚再跑；目录从 30 条增至 38、39 条；另试停用、删除它提炼的技能 | 不重复交未增长的目录，38 条仍跳过，39 条重交；技能还在（包括被停用）时不重交，删除后可重交；无法归纳而跳过的目录也等待增长；失败或取消不记交接、不占当晚额度 | 定向测试覆盖；真实模型的归纳效果待验 |
| 16d3 | 做梦读取有几百条经验的档案目录，并 `save_skill(agent=原档案)` | `recall` 的 `limit` / `offset` 可读完整目录且不越过空间权限；技能直接生效并挂原档案，留下一条来源是做梦、可撤回的改动记录，不进 K1 候选，运行摘要列出技能名和目录（写着“已经生效”），原经验不删改；`omem peer call <设备> config` 含两个新设置 | 真实 ACP + MCP 假 Agent 测试覆盖保存与挂载；真实模型的提炼效果待验 |
| 16e | 某空间只有少量待复核的 Agent 记忆（或材料标注），等每小时复核；之后攒到 10 条、等满 24 小时，或在 设置 → 定时任务 点“立即运行” | 不足一批时继续等；攒到 10 条、距上次复核满 24 小时（从没复核过按最老记忆），或手动运行时起一次；运行事件里有“复用后台会话”；记忆复核、目录整理、做梦的定时运行保留来源，手动运行不带定时来源 | `test/kernel/agent/sessions/background-gates.test.ts`；`test/context/memory/module-memory-schedules.test.ts` 经过真实调度器和模块回调覆盖；热会话待常驻服务器上看 |
| 16f | 订阅的群里隔几分钟有人发一句“好的”，过一会儿有人连发十几行 | 第一句排一次整理，排在 15 分钟后；之后的短句并进同一次、不提前；十几行进来后半分钟内开始，读的范围从第一句起；规则“优先采集”的群不等 | `test/kernel/agent/sessions/background-gates.test.ts` |
| 16g | 一天没用 omem 后看凌晨的做梦；另一晚只多了两三条记忆 | 没新东西的那晚运行安静结束，不起 dreamer，存量轮查的位置不动；变化不足且未满 7 天时继续等，保留 `dream_at` 与存量游标；攒够记忆、满 7 天或手动运行时照常整理 | `test/kernel/agent/sessions/background-gates.test.ts`、`test/loops/chat/proactive-material.test.ts`；`test/context/memory/module-memory-schedules.test.ts` 经过真实调度器、模块回调和处理器覆盖门槛与状态（模型用桩） |
| 16b | 记忆 → 不足：看“每晚整理”一行，点“立即整理一次” | 显示开关、下次时间、上次整理（链到运行）和存量整理写的经验记忆条数；关着且有不足时提示一次；整理报告里先处理了列出的几组存量经验（合并或撤回），第一次只看了最近 7 天 | 测试覆盖分组和时间窗；待在常驻服务器上手动跑一次 |

## 五、交办 Agent

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 17 | 运行页“交办”，或问答里说“在 omem 仓库里实现……” | 独立 worktree 编码 → 检查命令 → 独立评审 → 运行页显示 diff 和结论 → “应用到仓库”后变成未提交改动 | 演示仓库云端已验 |
| REPO-01 | 运行 `git check-ignore .review-tmp/run.log .merge-review/run.log`、`git ls-files .review-tmp/ .merge-review/`、`git log HEAD -- .review-tmp/ .merge-review/`；以最新 `origin/main` 为基线检查新增提交的完整消息和 trailers，重放前后对照本次净改动与本地备份文件树 | 两个临时目录被忽略，跟踪列表和分支历史均无临时文件；分支只含本次功能提交及清理提交，旧历史不再带入，功能和其他主干改动保留；`Omem-Task` 标记完整，无自动署名或真实信息 | 2026-12-05 问法分支本地历史与文件树核对；类型检查及定向回归 |
| IMP-01 | 编码交办一轮结束后 `improve_start`，固定指标、方向、最小增益；末行有整数、小数或文字中的数，再试无数字和失败命令 | 在指定仓库 worktree 量基线；只读最后一个非空行的最后一个数字，无效则拒建；多仓库要选 repo_space | `test/loops/improve/improve.test.ts` |
| IMP-02 | 改善后交 `improve_round`，再交没有改善的多个提交 | 改善留下；无效新增 revert 提交，原提交仍可查，树与最佳版本一致；Checks 保留在运行页 | 同上 |
| IMP-03 | 改 `test/**`（含改了又还原）、检查失败、度量失败、不提交，以及两个方向的不足最小增益 | 分别 protected / broken / nothing / reverted，空轮也计预算和停滞；测试用临时 Git 仓库 | 同上 |
| IMP-04 | 达标、预算一轮、连续四轮未留下、超过时限 | 宿主停止并发 later 报告，含基线到最佳、留下和未留下的尝试及原因；连续两轮时提示换结构不同的做法 | 同上；真实 Agent 使用新工具待验 |
| IMP-05 | 运行中、已结束目标、重复 running 目标、另一个用户或越界空间调用；无权限读 API | 拒绝；目标与轮次不变；API 按委托运行的读取权限 | `test/loops/improve/improve.test.ts`、`test/kernel/identity/permissions.test.ts` |
| IMP-06 | 打开交办概览，在 1440 / 390 宽度查看长命令和多轮原因；设备拉取 | 显示改进目标、基线到最佳、状态及轮次，能换行无溢出；目标与轮次属设备本地，不拉到另一设备继续执行 | `test/kernel/peers/pull-complete.test.ts`；新增区块演示页已在 1440 / 390 宽度截图核对，scrollWidth 分别为 1440 / 390 |
| 18 | 问“刚才的交办怎么样了”，再说“应用吧” | 说明状态、检查结果、评审结论；应用为未提交修改 | 查询云端已验 |
| 18a | 在项目空间里交办，勾选两个仓库（或 `omem delegate <项目> "…" --repos a,b`） | 每个仓库一个 worktree；运行页按仓库显示检查和 diff；评审前后能用 `search`（`space: "*"`）查到改动后的代码；“应用到仓库”两个仓库都变成未提交改动，worktree 和临时空间 `wt-…` 消失；其中一个仓库应用冲突时两个都不动 | 测试覆盖，真实 Agent 待验 |
| 18g | 运行页“交办 → 评审分支”选仓库和分支（或说“评审 shop-api 的 feature/x”、`omem review-branch shop-api feature/x`） | 分支检出到独立工作区；运行页“要评审的分支”列出提交，diff 只含分支从基线分叉以来的改动（基线之后的新提交不算）；按档位跑各评审项，有结论和问题；没有“应用到仓库”，不续轮；“清理工作区”后原分支还在 | 2026-10-25 测试覆盖（假 ACP），真实 Agent 待验 |
| 18k | 前端仓库（有 `pnpm-lock.yaml`）不设准备命令，连续交办两次；第一次的还没确认时再交办第三次 | 第一次运行里有“准备依赖：pnpm install --frozen-lockfile …”和用时，第二次没有（锁文件没变）；前两次用同一个 omem 工作区，第三次用另一个；运行页 diff 里没有 `node_modules`；设置 → 空间 → 编辑里列出这些工作区和借给了哪个运行，没有个数、目录、“主目录里改”这些设置 | 2026-10-29 测试覆盖（假 ACP），真实仓库待验 |
| 18u | 仓库空间关联的是 omem 克隆的目录，在空间设置里点“换目录”，填本机另一份克隆（remote 相同） | 有没确认的交办时先列出来确认丢弃；换完后“仓库目录”显示新路径，下一次交办在它里面切分支（默认从远端默认分支的最新提交）；remote 不同的目录被拒绝 | 2026-10-29 测试覆盖判定、确认和丢弃，真实仓库待验 |
| 18q | 交办一次（不指定分支），完成后看运行页“工作分支”；改名，点“在仓库目录检出”，在仓库目录启动服务；再让它续一轮；最后勾“压缩成一个提交”点“确认并推送” | 分支先叫 `omem/<运行id>`，编码 Agent 按功能改了名（或手动改名后各处同步）；每轮至少一个提交，剩下没提交的由宿主提交成“第 N 轮没提交的改动”；检出后第二轮结束仓库目录自动快进到新提交，没提交的无关改动还在；确认后 origin 上有同名分支、设为上游，只有一个提交；工作区归还，分支保留；同时交办的另一个需求用另一条分支和工作区，编码任务里列出了这条分支 | 2026-10-29 假 Agent 端到端测试覆盖（无 origin 时只在本地确认），真实仓库待验 |
| 18r | 跟助手说“把没应用的交办清理一下”，再说“只清理第一个”；然后“连接受工作区一起看看” | 先列交办、仓库、目录和改动文件数，同意后只处理点名的交办。只列出部分仓库时拒绝整项丢弃。排队或运行中的编码和评审都跳过，早于最近 500 条运行的工作区也能认出归属 | `test/loops/coding/git/code-workspaces-tools.test.ts`、`test/loops/coding/git/code-worktrees.test.ts` 用临时仓库验证 |
| 18s | 已有仓库空间 A，把同一仓库另一份克隆（remote 写法不同也行）的路径给助手说“关联这个仓库” | 不新建空间，回答“已经有空间 A”；说“让 A 改用这个目录”后改关联，重新导入；A 有没应用的交办时说明要先清理 | 2026-10-29 工具测试覆盖，真实数据待验 |
| 18t | 让助手建一个“今天 17:00 前 15 分钟提醒我”的事项（本人在东八区） | 16:45 准时收到提醒，不是晚 8 小时；飞书日程和会议邀请进来后不再自动建“参加××会”的提醒事项 | 2026-10-29 时区比较有测试；常驻服务器上是 16:45 的提醒拖到次日 00:45 才发出，已修，待真机再看一次 |
| 18v | 服务器在 UTC、本人在东八区：设置 → 定时任务 → 时区 选 Asia/Shanghai；看定时任务的“接下来”、事项和运行页的时间、日期选择器，等一个每天的任务和稍后汇总的时点 | 下次运行时间按上海时间排，不重启服务；页面上的时间和选日期都是上海时间（浏览器在别的时区也一样）；每天 3:30 的任务在上海 3:30 跑；免打扰按上海时间；填不认识的时区被拒 | 2026-11-16 `test/kernel/base/timezone.test.ts`（分区取时、夏令时、免打扰与汇总时点、网页换算）；本地预览切换 Tokyo / Shanghai，下次时间与“上次”显示跟着差一小时；常驻服务器待验 |
| 18l | 运行页打开一个工作区还在的编码运行，点“在 VS Code 中打开”；再从另一台电脑（局域网链接或 `omem peer open`）打开同一页 | 本机直接打开 VS Code 到工作区（复用工作区就是那个目录），源代码管理面板里是这次的改动；另一台电脑第一次点时要填 SSH 主机名，之后用 Remote-SSH 打开同一目录；应用后打开的是接收位置；丢弃后按钮消失 | 2026-10-28 本地开发实例检查过链接与菜单，真实打开待验 |
| 18n | 运行页齿轮里编辑器选“网页版 VS Code”（看一眼下面显示的命令行路径，再填一个不存在的命令试一次后清空），点“在网页版 VS Code 中打开”；再从另一台电脑用带令牌的链接打开 omem 做一次 | 新标签页打开浏览器里的 VS Code，就是这次交办的工作区，源代码管理里是这次的改动，终端可用；首次没有完整缓存时看到准备页和等待时间，好了自动进入，其他项目复用服务端；没登录的浏览器直接打开 `/ide/` 得到 401；omem service stop 后没有遗留的 code-tunnel 进程（只重启 omem 时它留着，见 18o2）；填了不存在的命令时齿轮里提示找不到，打开得到说明而不是空白页 | 2026-10-29 本地开发实例（本机、经 `omem peer open`）打开过，齿轮里的命令行检测与提示看过；常驻服务器经中转见 18o |
| 18p | 浏览器语言为中文，打开网页版 VS Code（本机一次，常驻服务器经 `peer open` 一次）：看左上菜单、右键菜单、命令面板；`Ctrl+Shift+P` 输入“新建终端”建一个终端并运行 `node -v`；看左侧活动栏和状态栏的 omem；之后 `omem peer call <它> ide '{}'` | 菜单和命令是对的中文（“复制”“粘贴”“新建终端”在该在的位置），这一版新加、语言包里没有的文字是英文，没有张冠李戴；页面不再请求 `www.vscode-unpkg.net/nls/`；终端出现并输出版本；omem 插件已装好，状态栏显示已连上“打开这个网页版 VS Code 的 omem”，不用填端口或令牌；`ide` 里 `interfaceStrings` 是“按键翻译”和翻译条数、`omemExtension.installed.current` 为 true、`logs.sessions` 的最新会话里有 `ptyhost.log`；网页版第一次启动时“远程”设置里是这台机器上 Remote-SSH（或桌面版）的设置（没有 `omem.*`） | 2026-10-30 本机 serve-web 1.144 直连和经 `peer open` 一跳看过（菜单、终端、插件自动连上）；常驻服务器待更新后验 |
| 18n2 | 在运行页用网页版 VS Code 打开一个交办的工作区；再打开一个和交办无关的目录 | 交办的工作区直接打开，不弹“是否信任此文件夹中的文件作者”，状态栏没有“受限模式”；无关目录状态栏显示“受限模式” | 2026-11-07 本地开发实例用真实 serve-web 看过；`test/adapters/remote/ide-setup.test.ts` |
| 18q | 经 `omem peer open` 打开常驻服务器的网页版 VS Code，打开两次 | 第一次 workbench.js 等静态文件带 `content-encoding: gzip`、`cache-control` 含 `immutable`（workbench.js 约 5 MB 而不是 21 MB）；第二次这些文件来自浏览器缓存，界面翻译回 304 | 自动回归；常驻服务器待验 |
| 18q2 | 已有完整的网页版服务端缓存，重启后分别打开两个项目；再用无缓存实例检查首次准备过程 | 复用最近下载完整的版本，不因换项目或启动时有新版而重新下载；不选中断的缓存目录。首次准备期间在同一页显示等待秒数，后台检查，准备好才跳入；错误或超过 10 分钟后停止检查并可重试，保留 serve-web 的 cookie | 2026-11-04 HTTP 集成回归覆盖缓存复用、跨目录与重启、不完整目录、等待页及 cookie；浏览器验证见变更记录 |
| 18q3 | 用没有服务端缓存的实例打开网页版 VS Code；之后在有缓存、官方出了新版本时重启 omem 再打开 | 准备页显示下载进度（已下载 / 总大小、百分比、速度、剩余时间），解压时提示，好了自动进入；下载失败显示原因和“重新下载”。有缓存时不等下载直接进入，新版本在后台下载，下次启动 serve-web 时才换上，旧版本随后删掉 | 2026-11-05 `test/adapters/remote/ide-web.test.ts` 假更新服务回归；本机真实 1.145.0 包经 omem 下载解压后 serve-web 直接可用；浏览器里的进度显示待验 |
| 18q4 | 在另一台电脑的浏览器里直接用常驻服务器的内网 IP（`http://<IP>:<端口>`）登录 omem，运行页选“网页版 VS Code”打开；再打开一个 Markdown 文件的预览 | 工作台加载后文件树、编辑器、终端可用，不再报 `Unauthorized client refused`；开发者工具网络面板里 `vsda_bg.wasm` 的请求走 `/ide/__omem/vsda.wasm`；Markdown 预览这类 webview 打不开属预期（要 HTTPS 或 `peer open` 的 localhost）；经 HTTPS 或 `peer open` 打开时页面照旧，不走 `/ide/__omem/vsda.wasm` | 2026-11-17 `test/adapters/remote/ide-web.test.ts`（解密、路由、非安全 / 安全上下文的脚本行为），本机 VS Code 1.143 的真实 vsda 在服务端解出可编译的 WebAssembly；真实浏览器经 IP 打开待验 |
| 18r | 在一个前端仓库的空间设置里填两条预览命令（其中一条用 `&` 起两个应用、最后 `wait`）；在本机网页的交办视图点“预览”启动第一条，再启动第二条，最后停止；再看一个没设命令的仓库 | 先显示启动中和输出，几秒到几分钟后列出端口，能返回网页的标“网页”，点 `localhost:<端口>` 打开的是这次交办工作区里的代码；启动第二条时第一条显示“同一个仓库开了另一个预览”并停掉，它的端口连不上；停止后显示“你停掉了”，进程树没有遗留；没设命令的仓库提示去空间设置，链接直接打开那个仓库的设置 | 2026-11-07 本地开发实例（虚构仓库、两个假服务）看过启动、切换、停止、设置跳转和 390 宽度；`test/kernel/preview/preview.test.ts` |
| 18r2 | 在自己电脑上 `omem peer open <常驻服务器>`，给一个主子应用的仓库（开发配置里写死 localhost 端口）启动预览；改一行代码看热更新；关掉标签页等 `preview.idleMinutes` 分钟 | 主应用和子应用的端口都在本机按原端口号能打开，子应用、静态资源和热更新的 WebSocket 都正常，页面收到的 Host 是 `localhost:<端口>`；本机端口被自己的服务占着时那个端口标“本机已被占用”；没有连接到时间后预览停掉，本机的转发也关掉 | `test/kernel/preview/preview.test.ts` 用同一台机器上的两个 omem 回归（HTTP、升级连接、Host、停止后本机转发关闭）；常驻服务器上的真实仓库待验 |
| 18r4 | 设置 `preview.port`（重启），给一个 Vite 仓库的预览命令写 `vite --base "$OMEM_PREVIEW_BASE"`，开预览；交办视图点“复制给别人的链接”，在没登录 omem 的浏览器里打开；改一行代码 | 预览下面有“复制给别人的链接”；链接是 `http://<主机>:<preview.port>/pv/<id>/?k=…`，打开后地址去掉 `k`，页面、资源都在 `/pv/<id>/` 下，热更新照常；开发者工具里看到预览端口给的 cookie 只有 `Path=/pv/<id>/`；命令没用 `OMEM_PREVIEW_BASE` 时按钮灰着并写原因；`preview.port` 没配时没有这个按钮 | `test/kernel/preview/preview-open.test.ts`（本地假开发服务）；真实 Vite 项目待验 |
| 18r5 | 成员小王（是仓库空间的读者）和小林（不是）各自登录，调 `POST /api/previews/<id>/ticket`；小王打开返回的地址两次 | 小王第一次进得去，第二次用同一地址给“链接已经失效”（403）；小林调接口 403，直接开 `/pv/<id>/` 给“没有权限”（403） | `test/kernel/preview/preview-open.test.ts` |
| 18r6 | 在预览页的控制台里 `fetch("http://<主机>:<omem 端口>/api/me", { credentials: "include" })`，再 POST 一个 omem 接口；看开发服务收到的请求头 | 两个请求都是 401（看的人已登录 omem 也一样）；开发服务收到的请求里没有 `omem_sid` cookie、没有 `Authorization`，Host 是 `localhost:<端口>` | `test/kernel/preview/preview-open.test.ts` 用请求头模拟 `Sec-Fetch-Site` 和 `Origin`；真实浏览器待验 |
| 18r7 | 预览空闲停掉后（或 omem 重启后）打开它的链接；再让本人手动停掉它后打开 | 第一次给会自己刷新的“预览正在启动”页，起来后是同一个地址的页面；本人停掉后给“这个预览已经停了”（410），不重新起 | `test/kernel/preview/preview-open.test.ts` |
| 18r8 | 钥匙链接被生成者作废后，用已经打开过的浏览器刷新；把钥匙接到另一个预览的地址上 | 刷新给“没有权限”；另一个预览的地址给“链接已经失效” | `test/kernel/preview/preview-open.test.ts` |
| 18r9 | 设置 → 设备 → 把预览给别人看，填直通端口 `4400-4419`（重启），防火墙放开这段端口。准备一个主子应用项目：主应用的开发配置把资源地址写死成 `http://localhost:<主端口>/`（rsbuild / webpack 的 `assetPrefix`、`publicPath`），代码里用 `fetch("http://localhost:<子端口>/…")` 取子应用的页面和脚本，路由写死 `createWebHistory('/site')`；预览命令照平时写（不用 `OMEM_PREVIEW_BASE`），开预览，交办视图点“复制给别人的链接”；在另一台机器的浏览器（没登录 omem）打开 | 预览下面写“直通端口 44xx”，链接是 `http://<主机>:44xx/?k=…`，打开后地址去掉 `k`；主应用页面、它的资源和子应用都加载出来（开发者工具里资源地址是 `http://<主机>:44xx/…` 和 `http://<主机>:44xx/~<子端口>/…`，没有请求打到 `localhost`），`/site/…` 路由正常；登录 cookie 在 44xx 上带得上 | `test/kernel/preview/preview-direct.test.ts`（本地假开发服务，两个端口）；真实主子应用项目待验 |
| 18r10 | 接上一条：在那台机器上改一行代码；把钥匙链接作废后刷新；本人在交办视图停掉预览后刷新；同一个链接等预览空闲停掉后再开 | 改代码：页面能打开，热更新客户端按写死端口连的不会自动刷新（手动刷新看到新内容），不报白屏；作废后“没有权限”（403）；本人停掉后“这个预览已经停了”（410），过十分钟左右连接被拒；空闲停掉后打开给“预览正在启动”，起来后还是同一个端口 | `test/kernel/preview/preview-direct.test.ts` |
| 18r11 | 在直通端口的页面控制台里 `fetch("http://<主机>:<omem 端口>/api/me", { credentials: "include" })`，再 POST 一个 omem 接口；访问 `http://<主机>:44xx/api/me` | 前两个都是 401；`/api/me` 给的是开发服务自己的回复（或它的 404），不是 omem 的；开发服务收到的请求里没有 `omem_sid`、没有 `Authorization`、没有 `Accept-Encoding` | `test/kernel/preview/preview-direct.test.ts` 用请求头模拟；真实浏览器待验 |
| 18r14 | 仓库的预览命令一次起主应用和子应用（子应用先编译好），名字后面写 `@主端口`，开预览后马上点开 | 主应用还没起来时页面显示预览还在起，不会打开子应用；起来后打开的是主应用，`/~<子应用端口>/` 仍能开子应用。不写 `@端口` 时照旧取第一个回网页的 | `test/kernel/preview/preview-direct.test.ts`（“a command that starts several dev servers”）、`test/kernel/preview/preview.test.ts`（写法） |
| 18r13 | 开 `preview.ports` 之前交过版本的原型（它的预览因重启或闲置停了），开了端口并重启后打开原型页，点“打开预览” | 场景下面不再写“没有配预览端口”，每个场景有链接；点开后预览重新起来，进到那个场景。被人停掉的预览不补端口 | `test/kernel/preview/preview-direct.test.ts`（“made before the previews' own ports”）；真实原型上验过一次（2026-12-11） |
| 18r12 | 原型仓库的预览命令不用 `OMEM_PREVIEW_BASE`、开了 `preview.ports`，让处理者交一版 | 版本消息里的场景链接是 `http://<主机>:44xx/<页面>?<场景参数>`；只开 `preview.port` 时没有场景链接，消息写明“预览命令没有用 OMEM_PREVIEW_BASE…开直通端口” | `test/kernel/preview/preview-direct.test.ts`（`sceneLink`、`sceneLinkHint`）；真实原型待验 |
| 18r3 | 给一个前端仓库交办一个改界面的小需求（仓库里有能截图或出报告的测试脚本，或在仓库技能里写明截图方法）；从自己电脑 `omem peer open` 打开交办视图 | 修改项上写“产物 N”，“产物”标签按 T 编号分组，图片有缩略图，点开能 ← → 切换、Esc 回到原处；视频能拖动；测试报告在页面里打开、它自己的样式和脚本都加载了；网页里的脚本读不到 omem（打开报告后控制台没有 omem 接口的请求成功）；经中间设备也一样；删除一张后列表和数量都少一 | `test/kernel/tools/artifacts.test.ts`、`test/loops/coding/peer-code.test.ts`；2026-11-07 常驻服务器（经中间设备）：外部 Agent 交的两张图在本机能看、能切换，Range 206、沙箱头都在；报告页在本机浏览器里脚本能跑、读不到 cookie、调不了 omem 接口。真实仓库的测试报告和录屏待验 |
| 18r4 | 打开一个跑了好几轮、阶段评审正在进行的按修改项推进的交办（几十个修改项、几百个产物、几条长补充）；依次看概览、评审、活动、变更说明、产物，再从评审里的一个 T 编号点回去，打开 `?task=T12` 的产物链接 | “现在”的徽标、“下一步”、活动里当前段说的是同一个阶段；阶段评审时下一步写“N 个评审项，已完成 M 个”，下面逐项标排队 / 进行中 / 通过 / 需要修改；评审页最新一轮在上，每项有 AI 和问题数，问题后的 T 编号点回概览里那一项；“修改项验证”单列；活动里编码、宿主检查收成一行小结，进行中的段展开；需求点不出现 id，没涉及的合成一行；方案之外的改动收起、按目录归并；修改项下就地看改动和截图，再点收起；产物每组只显示截图和报告，日志在“其他 N 个”里，`?task=T12` 滚到 T12；补充只列最近两条，输入框在第一屏；1440 和 390 宽度都没有横向溢出 | 2026-11-25 `scripts/doc-screens.ts --serve` 的“九轮的长交办”（虚构数据）1440 / 390 看过，`scripts/screens.ts` 各标签无溢出；常驻服务器上的真实交办只读看过数据形状（阶段评审进行中、几百个产物、同名需求），没在线上跑新界面 |
| 18r5 | 在一个仓库空间的设置里挂一个写明“怎么跑用例、怎么交 report_tests”的技能，给这个仓库所属业务的一个带测试点的事项交办 | 编码 Agent 的说明里有“这个空间和仓库的技能”一节，别的空间的运行看不到这个技能；跑完测试用 `report_tests` 按测试点交结果，需求页树上标测试通过或失败，测试点详情列出最近结果和截图；阶段评审的材料里有“测试结果”；同一个测试交第 4 次后最早那次的截图被删掉，结果还在 |
| 18r4 | 交办一个会碰到别处的改动（比如改一个被几个页面共用的组件或接口字段） | 编码开始前活动里先有“编码前检查”，“概览”里的卡片列出会被波及的页面或调用方、以前在这些文件上的评审问题或经验（带依据）、回归清单（有测试的写命令）；编码 Agent 拆的修改项完成标准里带上了这些；阶段评审的历史评审先核对这些，再看多出来的改动；在设置里关掉后新交办直接编码 | `test/kernel/tools/artifacts.test.ts`（假 ACP）；2026-11-07 常驻服务器用它的模型试过一次编码前检查（检查完即停下，没有走到编码和评审）；编码 Agent 照着拆项、历史评审照着核对待下一次真实交办看 |
| 18o | 在另一台电脑上 `omem peer open <经中间机器的设备>`，运行页选“网页版 VS Code”打开（那台设备打开了网页版） | 新标签页里打开那台机器上的工作区，文件树和终端可用（WebSocket 经两跳转发）；不经 `peer open` 直接访问中间机器的 `/api/peers/<设备>/ide/` 得到 401 | 2026-10-28 三节点自动测试与本机一跳检查，真实中转待验 |
| 18o2 | 经 `omem peer open` 开着网页版 VS Code（终端里跑着一条命令），对那台设备 `omem peer call <它> update` 部署一次；之后 `omem service stop` 再 start | 部署时窗口只显示“正在尝试重新连接”，omem 回来后自己接上，终端和编辑中的文件还在，不弹“无法重新连接”；`ide/serve-web.json` 的进程号、端口在部署前后一样，权限 0600；service stop 后 serve-web 的进程没了、记录删掉，再打开是新的端口 | `test/adapters/remote/ide-web.test.ts` 的 “serve-web across omem restarts”；常驻服务器经中间设备待验 |
| 18m0 | 打开项目，选代码加入对话，附图片、文件和技能，指定模型提问。追问后新建、恢复、停止，切到交办再返回 | 默认是对话。项目和选区作为材料传入，指定模型只用于该对话。回答逐步显示，能查看记录和停止，发送失败保留草稿。代码行上的单独提问仍可用 | 真实 VS Code、假 ACP 和接口测试覆盖 |
| 18m0a | 用局域网 HTTP 地址打开网页版 VS Code，再用回环地址打开 | 网页面板未就绪时，5 秒后能在简版侧栏提问、看全文、进入交办。完整面板正常加载时保留原输入框。两个视图切换不丢草稿 | Chromium 实测，桌面版集成测试覆盖切换 |
| 18m1 | 两个仓库各有交办，打开其中一个的工作区，再用旧命令打开另一个项目的交办 | 只列当前仓库的交办。跨项目打开或读取目录失败，当前评审和目录保持一致。路径对不上时列表留空 | VS Code 集成测试覆盖 |
| 18m | 装上 `vscode/` 打的 .vsix，从运行页“在 VS Code 中打开”一个评审要求修改的交办 | 点对话右上角的“交办”，列表里它标着“当前”；评审问题出现在对应代码行上，标题有改 / 暂不改 / 不改；“不改”要写理由，网页上同步看到决定；选中一段代码右键“问 omem”，输入后点“提问”，回答写回线程，网页问答里也有这段对话；再选一段点“记为修改点”；“修改单”的“开始修改”后状态栏变成“第 2 轮 · 进行中”，输出里有过程；侧栏 ＋ 写任务文档点“提交交办”后出现新交办 | 2026-10-28 真实 VS Code 集成测试覆盖主流程，桌面界面看过，真实模型待验 |
| 18p | 插件里点状态栏的 omem，依次试“这台机器上的 omem”“粘贴配对码或链接”（另一台机器 `omem link` 的输出）“本机配对的设备”（本机 omem 服务停着也试一次）；最后填一个连不上的地址 | 本机一般不用填任何东西就连上；粘贴后自动选出能连的地址；配对的设备列出 `omem peer list` 里的设备，经中转的也能连上，交办列表是那台的，本机服务停着也一样；连别的机器后提示填 SSH 主机名，填了能从评审跳到那台机器上的代码；连不上时状态栏变黄，“交办”里只剩“连接 omem”按钮 | 2026-10-28 集成测试覆盖三种方式（配对设备在本机服务停着时）；按同样走法连过真实的直连与经中转设备；局域网粘贴和 SSH 跳转待验 |
| 18h | 问“feature/x 上退款金额怎么算的”，或 `omem search --space shop-api --branch feature/x 退款` | 分支改过的文件按分支上的版本给出（空间 `br-…`），删掉的文件不再出现，其余来自仓库；再说“按评审意见在这个分支上改”时交办带 `from_branch`，diff 只含新改的部分 | 2026-10-25 测试覆盖，真实 Agent 待验 |
| 18b | 飞书里交办编码，评审要求修改；之后再说“再调整一下…” | 评审不通过自动在同一张“编码交办”卡片、同一话题和同一编码 Agent 会话里续轮（最多 3 轮），不新建交办；之后调整用 `continue_code_run`（允许第 4 轮及以后；自动仍限 3 轮） | 2026-10-19 常驻服务器 真实两轮通过；18b 真实续轮待再验 |
| 长任务接口 | 用有写权的成员创建长任务。收到首版确认卡后暂停再继续。再次暂停，在原卡上修改约束、必问清单和三项预算，确认后再点继续。确认后追加两条原话并调整时长，换另一个空间的成员读取详情。 | 未确认的草案继续后仍待确认。暂停期间确认会保存卡片上的全部修改，任务保持暂停，点继续后按确认值运行。目标和补充保留空格与换行，单改时长保留其他预算。无空间权限的成员看不到任务，撤回写权限后发起人也不能修改。 | `test/loops/supervise/long-tasks.test.ts` |
| 18c | 主助手把长任务交给专门 Agent（`run_agent(own_topic=true)`） | 飞书自动开独立话题；话题里依次出现该 Agent 的思考气泡、主助手“看报告、决定下一步”的气泡和一条回复（结论或“接下来让谁做什么”，完整报告折叠在下面）；主助手能推进的自己续轮，不用本人催，连续 6 次后停下汇报；主会话不再重复发；卡住才请本人介入 | 2026-10-21 测试覆盖，真实多 Agent 待验 |
| 18c2 | 在飞书群里让主助手查一个问题，它用 `run_agent`（不开话题）交给调查档案后结束这一轮 | 调查档案的完整报告不出现在群里；它交完后主助手在同一会话多一轮，按报告回一条结论和要紧依据。交办的那一轮自己用 `read_run` 读到完成的报告并已回答时，不再多这一轮（唤醒运行显示“已经读过这份报告”）；本人用 `/as 档案 任务` 交办的仍直接回到会话 | 2026-11-27 单测 `test/loops/supervise/wakes.test.ts` |
| 18i-env-web | 分别用主人、发起成员和其他成员查看交办和编码环境。在手机和桌面上重查并打开授权卡 | 主人和发起人可发起重查，其他成员不能操作。全局环境列表和撤回只限主人。排队时禁用推送，结果按仓库显示 | 本地演示、浏览器和接口测试 |
| 18i-tools | 在有底层锁文件和专用管理器的仓库交办。指定带 `PATH` 和 `i` 的准备命令，预装另一个版本。审批后让编码或检查报告缺 SDK，撤回授权、改版本或停用插件 | 按清单版本和项目入口安装，保留命令选项。补装不能改项目要求。恢复时保留原修改项。插件停用后不能复用旧产物。仓库指定另一版 Node 时，适配器和桥接程序用服务版本，子命令用项目版本 | 假 Agent 和本地 Git 测试。另用本机临时包源、真实 npm 和成员沙箱验证过审批、安装、编码及检查环境 |
| 18i-env | 让准备或阶段检查遇到下载超时、缺工具，修好后继续。对已评审提交重跑全量检查，再让同一命令失败 | 下载至多自动重试两次。环境恢复从原步骤继续，不多占一轮。重查不改变修改项和评审，失败后不能沿用旧通过。其他成员、已换提交和命令都不能补写通过 | 自动化覆盖 |
| 18j | 让一个自动选的评审项连不上，交办或评审分支 | 30 秒后自动重试一次，仍失败时卡片列出原因。其余项照常汇总，结论写清哪些项没查完。只重试失败项沿用本轮其他结果和已完成的需求拆分。全部重审会覆盖已有人工决定、改写或关联评论时，原卡仍能选只重试失败项。按修改项推进且已生成修改项的阶段，重试另开一轮 | 测试覆盖，真机待验 |
| 18j-model | 给自动评审设置可用的后备模型，首选会话不再提供原强度。另一次明确指定不可用的模型 | 自动选择不长时间等目录恢复，后备仍须满足评审限制。点名项没有结论时保留补审入口，已完成的项不再跑 | 假 ACP 和评审测试 |
| 18j-1 | 点名业务评审，业务项自动重试后仍失败，功能项已完成。重启，再由发起人只重试业务项或选“本轮放行未完成项” | 先保留功能结果，不能确认、应用或推送，阶段检查点不提前推进。事项和进度卡等发起人处理，概览和评审显示“等待补审”。发送补充要求只会重试，整轮有了结论才能分享。补审只跑缺项，排队和评审时不提前交给助手。放行只按已有项汇总，阻塞问题仍需处理。旧卡、换轮、提交变化、撤权或代答均不能放行。全部失败时卡片只能重试或请原设备补交。丢弃交办或清理分支评审工作区后，卡片失效 | 2026-12-27 本地测试覆盖，真实渠道待验 |
| 18i | 评审一个带大量锁文件或 mock JSON 改动的分支（2026-12-14 起没有档位条件） | 评审负责人拿到的改动事实里同时有总行数和有效代码行数；锁文件、JSON、文档不计入有效代码行数；只是搬 mock 的改动只排功能评审 | 2026-10-25 测试覆盖，真机待验 |
| 18e | 让一个档案在工作中 `ask_agent` 请教另一个档案 | 运行页出现被请教的子运行，回答回到提问的 Agent；被请教的不能再请教或交办；飞书话题里有它的思考气泡 | 2026-10-21 测试覆盖（假 ACP Agent），真机待验 |
| 18f | 交办编码跑到自动三轮上限（或通过） | 发起的会话里主助手主动发一条：结果、评审还要求什么、建议怎么办；不会自己再开第 4 轮 | 2026-10-21 测试覆盖，真机待验 |
| 18c-board | 每板并发设为 2，派出三个独立核对任务，其中一个失败。验收时把失败块换档退回 | 首轮两块执行时间重叠，第三块等空位。必选块交齐后出现一次协调。原块追加尝试，新一轮只验收一次。两次退回后仍有问题可标阻塞。让共享会话里的另一成员派出一块必选、一块慢速可选，检查协调以发起成员身份提交必选块的决定，可选块仍在执行时整板即可汇总 |
| 18c-device-borrow | 两份临时 App、假 ACP，从 dispatch_work 派单，由 worker 认领 borrow 块；材料仅放本机 | 对方后端读到本机材料，尝试标设备和借后端，写工具被拒；对方不产生 peer-work 任务，报告进入任务板，协调只排一次 |
| 18c-device-remote | 对方接活先关后开 read；两边同名空间，材料放对方，档案名在对方不存在；另测缺空间、非配对令牌及成员配对 | 关闭、缺空间或配对权限不足明确拒绝。开启后对方主助手读自己的库。给对方档案挂技能、只读认证 MCP 和可写 MCP，核对技能与平台报告能读到、可写 MCP 被过滤、外部写与越界写被拒。结果、小产物和输入输出用量回本机；只读模式写工具被拒，write 策略与范围允许时只写对方任务空间 |
| 18c-device-attempt | 同一请求重发；取消先于发起；期限到后重派，旧运行晚交；短时断网、恢复及失联一小时；取消整组，或在运行页停止正在执行的远端尝试 | 幂等键只起一条运行，先取消的键作废。到期或长时失联失败，可同设备或换设备重派；旧结果只写 lateAt。运行页停止后本机立即显示取消，恢复连接后把取消传到对方；本机重启继续轮询远端尝试，任务板并发上限仍生效 |
| 18c-device-account | 将已接单的运行换成成员，依次重发、查结果、取消。恢复原账号，撤销配对后让任务开跑 | 换人后不能操作旧单，原任务仍排队。撤销配对后停止，模型不读取任务。 | `test/context/work/peer-work.test.ts` |
| 18c-device-lark | 在两份临时 App 间派发 remote 的 read 和 write 任务，用假飞书客户端读取本空间、已迁出和未归档的文档与群消息，再测试混合 ID、整群跨空间分月归档及全局搜索。群历史第一页放入 10 条各 7,000 字的消息，用上页返回的令牌续读 | 两档均可用 docx 别名读取按用户保存的 wiki 文档，传给飞书的链接保留选区。其他空间补采后，有本空间副本的消息和附件仍可读，旧消息按已有材料核验。假 Agent 从截断后的工具响应取得令牌，沿用原群和查询读到下一页。换群、换条件、令牌未知或续页前群已迁出时拒绝。迁出、未知、混合批次及范围不明的整群或全局查询同样拒绝，飞书客户端只收到获准的读取 |
| 18c-device-attachment | 在任务空间准备三个飞书消息附件：两个已入库，一个只有文件。把一个已入库材料单独归档到范围外，分别用 remote 的 read 和 write 档经 `lark_read` 读取三者 | 范围内的材料返回 id，只有文件的提示尚未存为材料。已迁出的材料拒绝读取，响应中没有文件名和引用。接活设备的材料和消息附件记录与读取前一致 |
| 18c-device-skills | 在接活设备上准备档案指定、任务空间挂载、公共和仅挂在范围外的技能。将不同空间的技能放进同一组，用 remote 两档列举、读取技能与附带文件 | 前三类可用。分组目录与用途页只列可见成员，只挂在范围外的技能正文和附带文件均拒绝读取 |
| 18c-device-back | 两台临时设备双向配对并开启反向连接。依次模拟直连接活响应丢失、运行中断网、断网后取消 | 重发、续查、取消都找到原运行。独立配对仍然隔离。禁用原来源后，反向连接拒绝新任务，已接任务仍可收尾。见 `test/context/work/work-board-back.test.ts` |
| 18c-device-evidence | 对方登记大文本与超限二进制证据；查询任务板、进度接口和飞书进度卡投影 | 单个证据最多 2 MB、合计 8 MB，大文本截断，超限二进制附对方运行页。对方 src 引用注明设备。attempts 带设备名、模式、远端运行、期限与迟到标记；用量按尝试汇总，卡片并列写设备 |
| 18c-code-retry | 在写检查点前中断编码，换模型后将两项分给不同助手。让一个助手缺报用量，其子运行正常上报。另查只有“这一轮做 T1、T2”接管事件的旧轮 | 两项均保留共用轮次。每项只计自己的助手及其子运行，缺报也归到对应项。交办总量按运行去重。旧轮归到事件点名的项，缺少归属记录的轮次只计入整块。 |
| 18c-code-consult | 将两项分别交给两个助手，仅由第一项的助手通过 `ask_reviewer` 提问 | 咨询沿用交办的评审会话，父运行是提问的助手。第一项和整块各计入这次咨询一次，第二项的运行数和用量保持原值。 |
| 18c-code-legacy | 查看首轮拆项并分派、换模型后续做的旧交办。首轮仅留有两个助手各自的分工 | 每项都列出首轮、本项助手和接管轮。首轮用量在两项中各显示一次，在整块中只计一次。 |
| 18c-progress | 从子运行请求 `GET /api/runs/:id/progress`，从事项请求 `GET /api/items/:id/progress`。对比重试前后、共享运行和其他空间成员所见，再用 `work_status` 查询 | 两轮编码分别提交评审后，根运行只显示一个评审块，保留两轮结论、问题和用量。可见任务共用状态与尝试结构。每块的输入输出按运行去重，上下文占用计为缺报。事项优先列出进行中及等待的块；历史研究轮仅列小计，传 `history=true` 展开。无法读取的详情与进度同样拒绝访问。分别关闭共享事项成员的「看流程」和「看编码」，运行页、事项页和 work_status 各省略对应块；可读的研究记录仍返回。 |
| 18c-progress-summary | 两个 progress 地址带 `summary=true`，多个块共用运行时，核对 `totalUsage` 等于各块分摊后的合计。直接评审分支时，核对评审块包含首轮和后续独立重评；有对应编码块时，首轮归编码块，重评归评审块。设备取显示名，任务给出 href，阶段证据只出现可读目标的标题。 |
| 18c-progress-web | 演示数据（`node scripts/doc-screens.ts --serve`）打开“上月退款单为什么对不上”那次运行和工作项“退款改造：评审通过，等我推送”；再把两个进度接口桩成 404 各看一次；1440 / 390 两个宽度，只用键盘走一遍 | 运行页“分头在做的”有任务板、编码交办、评审三行，默认收起；交办一行写“在等 · 3 / 3 完成 · 2 轮”和暖色的“等本人确认交付”，任务板写“有 3 个没有用量数据”。展开后 T2 带“第 2 次”，点开列出两次的排队、执行和用量；提交号等宽、不是链接；任务标题链到最近一次尝试的运行。任务板一行的“看时间轴和报告”展开原来的任务板。工作项页的“在做的”另有流程一行（推送“等你”，上线确认“等 推送”），流程证据写“材料 / 方案 / 运行”而不是 id；没有进度块的事项不出现这一块。接口 404 时运行页照旧显示任务板、工作项页没有这一块，页面不报错。Tab 到摘要行回车展开，再 Tab 到任务标题回车进入那次运行。两个宽度都没有横向溢出（2026-11-21 晚） |
| 18c-board-stop | 派出一块必选和一块较慢的可选任务，缩短截止时间；另起一板取消整组，或模拟服务重启 | 可选块不挡验收。超时记录失败原因，整板取消会停止排队和执行中的运行。重启后失去运行的块按失败收尾。另一用户访问无权读取的板得到 404 |
| 18d | 在 18c 的话题里回复补充要求 | 回复落在同一个工作会话（网页运行详情的“所在会话”显示多 Agent 工作会话，各轮列在一起）；助手续在同一项工作上，不新开话题；要的文件作为附件发在话题里；回复里没有服务器本机路径的链接 | 2026-10-20 待验 |
| 19-link | 通知正文不带 URL，仅 link 为外部 HTTPS 地址；再试站内路由与事项已有同一链接 | 飞书卡片有可打开的外链按钮；站内路由和非法协议不生成按钮；事项保留已处理/忽略且外链不重复 | 假客户端回归：`test/kernel/asks/notify/notification-card.test.ts` |
| 19a | 普通群消息本人已读、非紧急、已处理 | 不推送通知；高优先级/过期/定时提醒仍推送，夜间普通提醒静默而定时提醒照发 | 2026-10-20 待真机验 |
| 19b | 巡检遇到能自己查清楚的问题 | 先查清再通知结论，需要继续的在单独话题里推进，不把原话和失败尝试发给本人 | 2026-10-20 待验 |
| 19b-R8 | 关注的群里来了消息，等待的人回了话。分别在精读排队和读完后巡检，再试只入库、成员精读和 `supervise.heartbeat.material` 设为 `agent`。 | 精读只列本次用户自己的可读事项，附“在盯的事”技能和近 24 小时的提醒。巡检记下“交给精读”，同一条答复只提醒一次，在事项时间线上也只记一次。安静时段、本人已读或已回复时，两边按相同规则处理。只入库或选 `agent` 时巡检照常处理。 | `test/context/sources/import/ingest-watch.test.ts` |
| 19b-R8-yield | 在“后台任务留下了什么”对照巡检和精读记录。 | 巡检分列为新材料启动助手和交给精读的轮次。两种情况出现在同一轮时各计一次。精读分列带了关注或等待事项的批次和对应的提醒数。 | `test/loops/insights/insights-yield.test.ts` |
| 19b-gate-no | 有等待事项，新增一份无关材料，决策模型返回“不用看”（概率 0.1） | 不创建 Agent 会话、不发 prompt；运行输出 `quiet: true`、`gated: true`，摘要含“不用看”；`heartbeat_skipped` 保存材料 ID | `test/loops/supervise/heartbeat-handler.test.ts` 假决策模型与真实 ACP 路径覆盖 |
| 19b-gate-yes | 同样的事项和材料，决策模型返回“要看” | 助手启动，任务列出新材料 | 同上；真实模型判断待验 |
| 19b-precheck | 精读读完文档和聊天，再分别试有写入、未读到最新版、事项引用或会话有人跟进。深查结束 30 分钟后再巡检。 | 全部已读、没留下记忆、事项更新或提醒且无关联时，零请求，材料留到补看。预筛逐份列精读结论。间隔内照发到期提醒，新材料不进补看、间隔到了和后来的材料一起判，手动、事项直接引用或间隔为 0 时照常巡检。数据页只显示非零轮次。 | `test/loops/supervise/heartbeat-handler.test.ts`、`test/loops/insights/insights-sends.test.ts` |
| 19b-gate-sweep | 跳过材料后将 `heartbeat_sweep_at` 移到 13 小时前，再巡检（无新增材料） | 不询问决策模型，助手任务带上跳过的材料；完成后 `heartbeat_skipped` 为 `[]` | 同上 |
| 19b-gate-off | 关闭巡检预筛，再新增材料并巡检 | 直接启动助手，不询问决策模型；未配模型、模型失败或新材料超过 30 份也直接交给助手 | handler 覆盖关闭；`test/loops/supervise/heartbeat-gate.test.ts` 覆盖其余分支 |
| 19b-gate-settings | 在 设置 → 定时任务 点开“巡检”那一行，切换预筛开关、修改补看间隔并刷新 | 开关保存为 `decision` / `off`；间隔默认 12 小时，只接受 1–72；无需重启；说明可跳转到 设置 → 后端与模型 → 决策；390px 宽无横向溢出 | Playwright 模拟设置 API 验证保存与刷新、1/72 边界、拒绝 73、配置链接；1440/390px 页面及说明弹层无横向溢出；真实服务保存待验 |
| 19b-gate-capacity | 积累 61 份被跳过的材料，补看时间到，且没有新增材料 | 每份材料都交给助手，或仍保留在待补看记录中 | `test/loops/supervise/heartbeat-handler.test.ts` 覆盖：这次交给助手 60 份，剩下 1 份留在待补看记录里，下一次巡检接着看 |
| 19c | 飞书里发一条问答 | 过程以原生思考气泡呈现（折叠、工具列表、最新一项转圈），结束后气泡完成；不可用时不建气泡、不残留空转，普通处理卡片照常 | 2026-10-20 协议修正，待真机验 |
| 19c2 | 飞书里问一个要查几分钟的问题，期间让服务器到飞书的网络断一下（或在网络不稳时多问几次） | 气泡在断连后接着更新，不出现“撤回了一条回复”再换成“处理中”卡片；一直连不上时才撤回、由处理卡片接手 | 2026-11-17 `test/adapters/channels/lark/cards/lark-cot.test.ts`；常驻服务器上 11-16 的一次 ECONNRESET 就撤回过气泡，待更新后观察 |
| 19c3 | 假飞书客户端分别接收 11 张表、长中文回答和超限错误，再模拟授权失败、上传失败和重试 | 私聊只授权提问人，群聊只授权原群。原卡显示文档链接或文件、文字的发送结果。文件和分段文字保留末行，重试不重复建文档 | 自动测试 |
| 19g | 假客户端暂停事件上传，期间追加正文、工具状态并结束运行；另测工具完成事件缺失、接口拒绝和清理失败 | 正文及节点 END、工具 END/RESULT 都在 RUN_FINISHED 前；缺失状态在结束请求后 30 秒标记，不反复延长；日志带运行/气泡 ID、请求序号、事件类型与字节数、错误码及可用的服务端 logId，不包含正文、参数或令牌 | 2026-10-22 `test/adapters/channels/lark/cards/lark-cot.test.ts` 回归；部署后真实显示待验 |
| 19g1 | 有 osdk 的机器上，在网页 设置 → 检索与记忆 直接打开重排（没跑 `omem setup rerank`，模型名是 Hugging Face 的 id），做一次检索，再看这一页；没有 osdk 的机器上同样操作 | 有 osdk：服务日志写“用 osdk 下载模型…”，页面写“osdk 正在下载模型，下完自动改用它”（以前自己下载过就写“这期间先用以前自己下载的那份”，检索照常重排），下完后写“由 osdk 下载并锁定版本，离线加载：<目录>”，配置里的模型名没有变；osdk 下载失败时写出原因并改为自己下载。没有 osdk：页面写明模型是自己从 Hugging Face 下载的、不锁定版本。向量模型同样（模型名不变，向量不清空） | `test/context/search/local-models.test.ts`；2026-11-15 本机预览 |
| 19g2 | 让助手处理一件要查的事，它只回“我核对一下……”就结束这一轮（没有定唤醒也没有交办）；另一次它定了唤醒后回“我稍后核对”；一个没人在等的唤醒轮次里它回了一个表示不说话的标记 | 第一种：运行里出现“回复先不发，退回重写一次”，发出去的是重写后的结果，`output.replyCheck` 记着种类和是否改好；第二种照常发出；第三种什么都不发，按不说话处理。在 设置 → 代你回复 → 回复发出前的检查 关闭后都照原样发 | `test/loops/chat/reply-quality.test.ts`、`test/threads.test.ts` |
| 19g2a | 在会话里问助手一个问题，它答完以后你回一句“不对，是下周二”；另一次答完没人说话；在群里让别人 @ 机器人提问，对方回“谢谢，好了”。等过了 设置 → 代你回复 → 回复发出后看有没有用 里“发出几小时后判断”的时间（可以先改成 1 小时） | 三次运行的运行页都有“回复发出后”：第一次“被纠正”，写着是哪个决策模型标的、把握多少和依据的那句话；第二次“没人接话”，标注人是宿主；第三次“解决了”。数据页“做得怎么样”多一张“回复发出后的结果”小表和“回复有用的占比”，点数字能看到这几次运行 | `test/loops/improve/reply-outcomes.test.ts`；真实决策模型和飞书群未验证 |
| 19g2b | 在一次运行页的“回复发出后”点另一个结果并写一句依据；夜间复盘挑中一条标成“解决了”但后续其实在纠正的回答；让 coach 复盘一个档案，它读到的某次运行标注和后续对不上 | 运行页显示“本人改判：……（原先标的是“……”）”，数据页“被复盘改判的”加一；复盘评判两种顺序都写了 `original` 时宿主改判，运行详情的评判信息里有 `relabelled`；coach 用 `revise_reply_outcome` 改判并写依据。第一遍的标注都还在 | `test/loops/improve/reply-outcomes.test.ts`（改判与复盘挑题）；复盘评判和 coach 的真实模型未验证 |
| 19g2c | 在 Agent 页给 outcome-reviewer 选一个比决策模型强的模型（常驻服务器上用 codex）。准备一个会话里连着问的几轮（“上周退款页的 UV，分 PC 和移动端”→回答没分端→“我说了要分端”→“再导进这篇文档”），另一个会话里一次问答；一条你在运行页改判过；一条只有别人的表情；一位成员自己和机器人的会话。满一天后等巡检排队，或用 `POST /api/replies/sweep` 给一个更早的起点 | 排出“回扫回答（N 个会话，M 次回答）”的运行，一次只有一个，同一个会话从最早没扫的开始、到当天为止；任务里是整段对话，回答标着 id，成员说的话署他的名字，不写第一遍的标注，开头有现在的任务类型。交完后：连着问的那几轮是一件，第一轮“要补充”（缺的是“没分端”），之后是“解决了”或“接着往下”；`GET /api/reply-tasks` 列出这件的标题、类型、轮数和补充次数，查数记录在 `GET /api/data-queries`；类型清单是空的时回扫自动建类型（标“回扫自动定的”）；你改判过的和按表情记的标注不变；运行页显示“回扫（模型）同意”或“回扫（模型）改判”，要补充的写着缺的是什么。数据页“做得怎么样”的列是解决了、接着往下、要补充、被纠正、别人接手了、看不出（有旧标注时多一列“被追问（旧标注）”），“回复有用的占比”把接着往下算作有用，多了“回扫过的”“回扫同意第一遍的占比”；之后你再改判，回扫不会改回去。`reset: true` 重扫一段时，回扫的结论、件和查数记录先清掉 | `test/loops/improve/outcome-review.test.ts`（分段、材料、交结论、退回、接着之前的件、类型两级、回补和重扫、数据页）；真实模型未验证 |
| 19g2c1 | 在 Agent 页把 outcome-reviewer 设成一个模型（判官），兜底里另有别的后端。让判官暂时用不了（把它的并行上限设成 0，或等它的额度用到“快用完”），等一次巡检；恢复后再等一次。之后把 outcome-reviewer 换成另一个模型，`POST /api/replies/sweep` 带 `since` 和 `rejudge: true`；打开数据页“做得怎么样”，勾上和上一段比 | 判官用不了时没有排出“回扫回答”的运行，也没有换到兜底后端；`GET /api/replies/sweep` 的 `judge` 写着是哪个 AI 和用不了的原因；连着 12 小时用不了且有回答在等，本人收到一条“回扫回答停着”，一天最多一条。恢复后排出运行，运行里只有判官这一个 AI，交上来的结论在 `reply_outcomes.swept_by` 记着“后端 · 模型”。`rejudge` 返回的 `reset` 只数原判官判的和没交出结论的，新判官已经判过的不动。数据页有“回扫的判官”一表（一个模型一行：回扫的回答、回复有用的占比），有两个判官时页面写明各判了多少次；上一段的判官和这一段不一样时，回复结果的数不显示上一段的值，并写着“回复的结果不和上一段比” | `test/loops/improve/outcome-review.test.ts`（判官固定、换了判官）、`test/kernel/agent/backends/backend-fallback.test.ts`（fixedAI 不换后端）；2026-12-01 常驻服务器上固定判官并重判 |
| 19g2c2 | 设置 → 代你回复 → 回复发出后看有没有用，把“回扫的时段”设成不含现在的一小时，等一次巡检，再发起一次回补；然后设成含现在的时段；最后把两个数设成一样 | 时段外没有新排出的“回扫回答”运行，回补返回的 `queued` 是空的，`GET /api/replies/sweep` 的 `hours.open` 是 false，正在跑的那段照常跑完；设成含现在以后巡检排出一段，这段交完马上排下一段，不等下一次巡检；两个数一样时全天都排 | `test/loops/improve/outcome-review.test.ts`（只在设定的时段里排） |
| 19g2c3 | 用 `read_source` 返回的工作文件修订作 `base`，用 `write_file` 写入与原文相同的正文和新标题 | 材料编号、正文和事项关联不变，能按新标题搜到 |
| 19g2c4 | 并发新建同一路径，再用同一修订并发替换。改回原文或删除后在原路径重建，再交旧稿 | 两次竞争都只成功一次。缺失、过期和错路径修订均拒绝，提示重读，错误中没有当前正文 |
| 19g2c5 | 两次并发追加，修改过期时间，再整份替换。旧调研任务完成时已有人工版本 | 两段都在，保留指定期限、挂靠和过程属性。调研不覆盖人工版本 |
| 19g2c6 | 三批中第二批失败、第三批为零。另一轮改摘要或补数，再模拟原口径变更、明细过期、权限收回、删除重建和旧稿提交。见 `test/context/work/products.test.ts` | 只计完成的两批。首次运行能反查报告。只改批次也更新修订，未覆盖的批次保持原样。失权不返回原件编号，旧口径不能用来补批，重算另存并指回原版 |
| 19g2c7 | 打开三批报告，分别用有权和无权回看原运行与明细的账号检查，再折叠展开批次进度 | 可用明细可以点开，零行和失败分开显示。无权用户的接口没有相应运行、明细编号与版本。手机不横向溢出 |
| 19g2d | 让助手把一份散在 `investigations/` 下的查数明细挪到 `数据/查数/<日期> <主题>.md`，换到对应的业务空间 | 工作文件的 id 不变，原来回答里的 `src:` 链接还能打开，标题跟着路径改，材料的移动记录写着从哪条路径挪到哪条；目标空间已有同路径的文件时不覆盖、报“同路径” | `test/context/work/work-files.test.ts` |
| 19g3 | 工作近况页有内容，打开定时任务“简报”并立即跑一次 | 简报任务里带“本人近况”；简报里除原有几节外有“已备好”（没有值得备的时候没有这一节），每条带工作文件或材料链接，工作文件挂在对应事项上；这一轮没有发任何消息给别人 | 角色说明 `src/loops/supervise/roles/brief.md`；真实模型待验 |
| 19f | 对主助手说“把这条偏好记给 code-reviewer 档案”；打开网页该档案 | 记忆写成该档案专属；网页档案详情能看到挂的技能和专属记忆，可勾选技能、撤回记忆 | 2026-10-20 测试覆盖，真机待验 |
| 19g | 飞书私聊助理：“项目 A 下周发布要挪，周四或周五都行，改记忆前先问我” | 出现“需要你回答”卡片（两个日期按钮 + 文字框）；点其中一个后卡片变成“已选：…”，助理在同一轮更正记忆并回答，没有再追问一遍 | 2026-10-23 codex 真实抽查（网页链路）；飞书待你验 |
| 19h | 问一个以建议结尾的问题（“这两个方案哪个好”） | 回答下面出现 1–3 个下一步按钮；点一个后对话里出现那句话并开始新一轮；直接另说一句话后旧按钮显示“已失效” | 测试覆盖；待你验 |
| 19h1 | 打开一轮带中途进展、展示卡和两个下一步选项的运行，再回答或关闭卡片 | 结果里能回看进展和完整选项，失败后重试成功的展示只出现一次。收件人能看自己的选择、补充回答和失效原因，待处理的可打开原卡片。查看成员会话时不带回成员的回答和审批 | `test/kernel/runs/run-cards.test.ts`、`test/kernel/asks/web-run-result.test.ts` |
| 19h2 | 群里同事点本人回答下的下一步按钮 | 同事看到“只有 本人 可以处理，已提醒”，按钮不执行；本人收到“小林 想点你的卡片”，正文写着点的是哪一项、带群链接；再点一次是同一条提醒更新成“（2 次）” | 测试覆盖；待你验 |
| 19h3 | 本人在的群设为把关后交主助手；不是用户的同事 @ 机器人，让它查内部平台的只读数据，再让它调一个写接口 | 两次都在本人私聊收到命令审批卡，写明是哪位同事、只有“只这一次”和“拒绝”；助手在群里说在等本人批准，不说“没有权限”；本人批准后助手执行并在群里答复；插件判为禁止的命令不发卡直接拒绝 |
| 19i | 配置 `approvals.tools: ["lark_send"]`，让助理往某个群发消息 | 出现“需要你批准”卡片；拒绝并写理由，助理收到理由并调整；批准后消息由宿主发出，助理拿到发送结果 | 测试覆盖；待你验（默认不开） |
| 19j | Telegram 里助理提问 | 收到编号列表；回“2”等于选第二项 | 测试覆盖（编号选择）；待你验 |
| 19k | 对助理说“统计一下最近一年内名字带‘报警’的群，逐个回溯它们的消息，分几次做，先建个事项” | 建了事项；回溯过程中事项详情出现“工作文件”，内容是已扫过的群、找到的东西和下一步；隔天说“继续”时它先读这份文件 | 测试覆盖；待真实使用验 |
| 19l | 建一条工作日 18:00 的定时规则交给某个 Agent：“把今天的进展追加到本周周报草稿，素材留 45 天” | 第一次触发后出现 `work/weekly/<周>` 工作文件（材料页能看到过期时间）；第二次触发的任务里列出这份文件，内容在后面追加 | 测试覆盖；待真实使用验 |
| 19m | 一件排查类事项记了三四条进展后让助理标记完成 | 助理写了 `cases/` 下的案例页（现象、判断、原因、解法、适用条件，有材料引用）和一条指向它的经验记忆；普通待办完成时不写 | 测试覆盖工具提示；模型行为待验 |
| 19n | 值班群规则交给主助手静默排查，任务里写“需要深入时交给排查 Agent”；让它触发一次 | 主助手先看，用 run_agent 交给排查 Agent 后自己不再在群里回复；运行页里排查 Agent 的运行标题带“assistant 交来”，它只在同一个话题里发结论，不显示思考气泡（规则设了隐藏时）；对方在话题里回复后接着处理的是主助手 | 测试已验；待你验 |
| 19n | 网页“记忆 → 不足” | 列出回答说没找到、本人纠正、失败的运行、复核撤回；点开能看到原话；第二天做梦整理的任务里有这些信号 | 测试覆盖；待真机验 |
| 19o | 对助理说“半小时后帮我看看项目 A 的 CI 结果”（网页或飞书私聊） | 回答里说设了唤醒；规则页底部“临时唤醒”有一条定时的；半小时后同一会话出现助理的 CI 结论（没有新东西时不发消息）；点开能看到要做什么、唤醒时间、设它的运行和原会话（只读）；取消按钮能删掉它 | 测试覆盖；详情本地开发实例检查过；待真机验 |
| 19p | 对助理说“小王在发布群发了发布单，就检查里面的回滚方案” | 规则页“临时唤醒”出现“消息”类，写着群名和条件；小王在群里发带“发布单”的消息后，助理在原会话里给出检查结果，这条临时唤醒消失；机器人发的同样文字不触发 | 测试覆盖；待真机验 |
| 19p1 | 对助理说“每 5 分钟看一下项目 A 的错误数，超过 50 再叫我”，预查库里有能查错误数的脚本 | 助理先查一次，再说设了唤醒；规则页“临时唤醒”出现“脚本”类，点开有条件、参数、最近几次检查；没超过时会话里没有新消息，运行列表不多出运行；超过后助理在原会话里带着数字往下查 | 测试覆盖；待真机验 |
| 19p2 | 预查库里没有合适的脚本时，对助理说同样的话 | 你收到带完整代码的卡片，唤醒显示“等你在卡片上保存脚本”；点“保存”后开始查，点“不要”后助理换办法 | 测试覆盖；待真机验 |
| 19p3 | 盯着的时候让那个脚本查不成（例如登录过期） | 连续 3 次没查成，助理被叫醒并说明原因，不会当成“没有异常” | 测试覆盖；待真机验 |
| 19d | 记忆页“召回” | 能按召回最多/召回未用/从未召回/最近召回排序，显示召回次数、命中次数和命中率 | 2026-10-20 |
| 19e | 开启向量检索，记一条“项目 A 每周二下午三点发布，发布前跑回归测试”，再在飞书私聊问“项目 A 发布前要做什么”；之后问“帮我写句生日祝福” | 第一问的回答直接用上这条约定并引用 mem:；运行详情的提示里有“可能相关的记忆”；第二问没有这一段；记忆 → 召回显示“自动带上（对话或任务前）：带上 N 次，引用 M 次” | 2026-10-22 codex 真实抽查与测试；待你在常用库上验 |
| 19e-1 | 同一记忆分别被回答、办事与 ingest 整理查看；在“记忆 → 召回”切换排序 | 整理查看单列，不进入回答侧的带上、引用、单条次数；三种途径分别显示带上与引用次数；偏好显示常驻条数，不计从未召回；最近召回正常排序 | 范围测试覆盖；真实使用待验 |
| 19e-2 | 档案有 30 条偏好、12 条自身经验；再增加第 13 条经验，开启新对话 | 偏好全部常驻；12 条经验时全带，13 条时带最新 12 条与剩余 1 条的目录提示；主助手能看到 assistant 的自身经验，其他档案看不到 | 范围测试覆盖；真实使用待验 |
| 19e-3 | 档案有 20 条自身经验（只有一条较旧的与任务相近）及超过 8 条相近的共享经验、一条无关的共享经验，开启向量检索后执行任务 | 自身经验只带相近的那一条，共享的带最近的 8 条，无关的不带；经验行写着 `mem:<id>`；目录提示注明余下条数，无 recall 工具时不附目录提示；未复核的 Agent 偏好与经验不带；把 `memory.lessonFloor` 设为 0 时回到按名次取满 12 条 | 范围测试覆盖；真实使用待验 |
| 19e-4 | 档案只有 3 条自身经验，都和任务不相近；再用一句不到两百字的提问式任务，其中一条经验的问法和它相近、正文不像 | 前一次一条自身经验也不带；后一次带上问法相近的那一条；同样的问法遇到上千字的任务不算 | 测试覆盖（`test/context/memory/memory-recall-scope.test.ts`、`test/kernel/asks/asks-search.test.ts`）；真实任务盲评过 40 个 |
| 19e-4 | 开新对话问与常驻偏好、已复核共享经验相近的问题；再发起回答侧任务与 ingest 任务 | 对话自动带上共享经验，不重复常驻偏好；回答侧任务有“按这次任务自动找到的”段落，记录 lesson/passive 与 purpose=answer；ingest 不自动附加这一段、不记自动召回 | 假 ACP 范围测试覆盖；真实使用待验 |
| 19g | `omem setup rerank`（或 setup 向导勾“重排模型”），再到设置 → 检索与记忆 看重排卡片；用 `omem peer call <机器> search '{"query":"项目 A 发布前要做什么"}'` 或网页搜索问一句 | osdk 下载并锁定 rerank-m3，配置里 rerank.enabled 为 true；卡片先显示“还没用过”，检索一次后变成“已加载 · 用过 1 次，上一次 N 秒”；search 的结果带 `rerank` 分数且排序按它；把超时改成 1 秒再问，结果照常返回（保持融合顺序），卡片记一次超时；关掉开关后结果不再带 `rerank` | 测试覆盖；本机 T2 评测已跑；待常驻服务器实测延迟 |
| 19h | 开着重排和“让重排再筛一遍”、关掉“常驻内存”，隔六分钟以上没人用（重排进程已经退出），连发两条普通消息；再看这两轮运行的 `memories` 事件和 设置 → 检索与记忆 的“重排门槛” | 第一轮可能是 `gate: missed`（模型还在装），带的记忆相似度都不低于 0.7 或一条不带；第二轮是 `rerank` 或 `partial`，只带打过分又过了门槛的；重排进程没有重新启动；设置页写着启动后查过几次、几次只排完一部分、几次没来得及排 | 真实模型在本机验过（不经对话，直接连问检索进程）；`test/context/search/rerank.test.ts`、`read-pool.test.ts`；待常驻服务器看真实对话 |
| 19f | 开启向量检索，已有“项目 A 每周二下午三点发布”；保存一段群聊说“项目 A 发布改到周四” | 整理运行的任务里附有这条已有记忆；结果是 supersede 成“周四”，不是另写一条；运行事件里如有 remember 被拦，提示列出了旧记忆 | 测试覆盖；待真机验 |
| 19e | Agent 试图把长篇过程写进档案 | 被拒绝并引导到 save_skill / remember(scope=agent)；本人在网页编辑不受限 | 2026-10-20 |
| 19j | 规则页新建“报警群里机器人发的卡片交给 alert-analyst 分析，直接在话题里回复”，点“从原话生成”，再“试一试” | 生成的条件是群名包含报警 + 卡片（+ 发送人）；试运行列出最近命中的卡片且不触发任何动作；启用后新的报警卡片下开话题，分析结论发在话题里；触发记录有每次的判断和动作结果 | 2026-10-21 测试覆盖（规则引擎、试运行、动作），真机待验 |
| 19l | 规则页用原话“群里没有助理机器人时把它拉进群”生成规则 | 条件写成 `chat.hasOwnBot` 为 false，而不是按名字猜；机器人已在的群不触发 | 2026-10-21 测试覆盖，真机待验 |
| 19k | 对助理说“以后值班群里我被 @ 就把机器人拉进群并优先采集” | 助理用 save_rule 建规则（未启用），给出规则页链接；启用后第一次在值班群被 @：机器人进群、这个群设为与本人有关并立即采集，同一个群不再重复 | 2026-10-21，真机待验 |
| 19k-space | 本人在私聊（个人空间）里对助手说“每天九点提醒我看退款改造的报警，规则放到退款改造空间”；再说“把这条规则挪回个人空间”；再让它把规则放进一个这次运行只能读的空间 | 第一句建成的规则在规则页列在“退款改造”下，助手回复写着建在了哪个空间；第二句后规则在个人空间，回复写着从哪挪到哪，规则留下的工作文件跟着挪；第三句被拒，回复里列出能放规则的空间 | `test/loops/rules/rule-space.test.ts`；真实模型待验 |
| 19k-member | 在 设置 → 成员 给小王打开“改规则”，他是“退款改造”的编辑；小王在自己的私聊里让助手在退款改造空间建一条规则，再让它放到他没加入的空间，再让它把结果发到本人的某个会话；关掉他的“改规则”后再让他建 | 第一条建成但未启用，确认卡片只发给本人，小王点不了；第二条被拒并列出他能放的空间；第三条被拒（只有主人可以指定投递会话）；关掉后被拒，报错写着要在 设置 → 成员 打开“改规则”。小王把一条已启用的规则挪到他的个人空间后，规则变回停用，本人收到重新确认的卡片 | `test/loops/rules/rule-space.test.ts`；真实模型待验 |
| 19m | 值班群规则：“有人 @ 我，10 分钟没人回、我也没在跟就交给 oncall Agent 静默排查”；分别试：①别人 @ 我后我在话题里回了一句 ②别人先回复了 ③没人理 | ①② 触发记录显示“跳过”，群里没有任何消息；③ 群里看不到卡片和气泡，Agent 有结论或需要追问时才在那条消息的话题里回复；它追问后对方在话题里补充，一分钟内它接着处理；我在话题里说话后它不再跟进 | 待验 |
| 19n | 规则“报警卡片在卡片下开话题交给 alert-analyst，直接回复” | 卡片下第一条是 Agent 的思考气泡（不是“按规则处理这条消息”的卡片），最后在同一话题给结论 | 待验 |
| 19o | 设置 → 推进工作 → 自动推进：多 Agent 改成 3、编码改成 5；多 Agent 工作自动推进 3 次后助理汇报并问是否继续，回“继续”后又能推进；编码交办第 5 轮评审仍要求修改时停下等我 | 上限按设置生效；编码交办每次停下（含超过上限后我让它继续的轮次）主助手都会在原会话 / 话题里说明结果 | 待验 |
| 19p | 飞书里问助理一个要查几步的问题 | 先出现思考气泡和“处理中”表情，不再先发一张“处理中”卡片；有结论后才发回答；气泡十几秒没出现或中途失效时才退回仅显示状态的卡片，不回放思考或部分答案 | 待验 |
| 19g | Agent 页打开内置角色 reviewer，点“自定义”，改一句提示词保存；对助理说“以后评审先看错误处理” | 列表里显示“已自定义”；之后的交办评审用新提示词；记忆写成 reviewer 专属（档案页可见）；`omem roles reset reviewer` 后恢复源码版本 | 2026-10-21 测试覆盖，真机待验 |
| 19h | 档案页点 ＋ | 打开完整的新建表单（名称、用途、后端、模型、工具、技能、提示词），创建后进入该档案；挂载技能是一个 ＋ 下拉，选中即挂上 | 2026-10-21 |
| 19i | 某档案跑过几次、本人纠正过它；点“立即复盘”（或等夜里的 profile-review） | 复盘运行把纠正记成它的专属记忆；需要改提示词/技能时出现待采纳建议，提示词给出差异；采纳后生效，忽略后不变 | 2026-10-21 测试覆盖，真实模型待验 |
| 19i1 | 同一档案在本人的空间运行一次，在成员的个人空间运行 13 次。关掉查看成员个人空间的权限，然后看档案并复盘 | 统计保留本人的一次和对应记忆。复盘材料仍能找到这次运行，成员补充的消息不算本人的纠正。关闭前排队的全库复盘不能继续使用旧材料 | `test/context/profiles/private-jobs.test.ts` |
| 19i2 | 留一条档案建议不处理 | 建议旁显示“N 天后过期”；第 12 天夜里的复盘后早上收到一条“M 条档案改进建议两天内过期”（只一次）；第 14 天后它进了历史，标“已过期” | 测试覆盖；常驻服务器上已有的 14 条会在更新后第一晚过期（已超过 14 天的直接过期，不先提醒） |

## 六、渠道与后台采集

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 19 | `omem setup` → 渠道 → 飞书机器人：选“创建新的机器人”扫码（或选已有应用） | 飞书里确认后 setup 显示“机器人「…」已绑定”；不用填 App Secret 和 open_id；私聊提问、交办、查进度；发图片或文件会被保存；通知推到私聊；卡片按钮可用 | 注册流程发起到二维码已验，扫码确认待你验 |
| 20 | 个人消息：设置 → 采集 → 消息采集，点“读取最近会话”，勾选群；定时任务开启采集 | 只读采集；@你的消息进入个人空间 | 待你验 |
| 21 | 定时任务 → “筛选值得关注的飞书群”，填写方向 | 按方向订阅群并说明理由 | 待你验 |
| 22 | Telegram / QQ（OneBot） | 与飞书私聊相同 | OneBot 模拟测试已过；真实账号待你验 |
| 22-tg | Telegram 静默更新同一条通知，前一次发送或编辑还没完成时再次更新。先变长、再缩短、再变长 | 只改原消息，保留最新状态，收起多余分片。旧消息被删后按剩余条数分段。原消息放不下时，收件人有权查看且网页仍有同一份全文，末条才提示去网页查看。地址可用时提示可点，否则只显示文字。汇总只列条目或原文不可见时，提示“内容过长，只显示了前一部分”。途中换绑就停止后续请求。没有原消息或编辑失败时不补发。普通通知照常分条发送 | `test/adapters/channels/telegram/telegram.test.ts` 假客户端通过 |

## 六b、会话、命令、Agent 档案、设置

组合输入回归：`node scripts/check-composition.ts` 在浏览器中检查回车发送、隐式表单提交、Ctrl / Cmd+Enter、Shift+Enter、弹窗、下拉筛选、全局快捷键和失焦恢复。另用操作系统的中文输入法手动检查今日、问答、评审回复、设置、命令面板及英语插件：回车只确认候选词，确认后再按回车才执行原操作；Esc、空格和方向键只操作候选词；确认候选词时文本保持完整。操作系统输入法待手动验收。

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 25 | 网页同一对话里先说“我在做项目X的登录模块，用 PKCE”，再问“我刚才说用什么流程” | 第二轮直接答出（同一个 Agent 会话）；`/status` 显示“在线” | 云端 Claude Code 已验 |
| 26d | 点卡片作答开始的一轮（或对话中的一轮）进行中时 `omem service restart` | 运行页这一轮仍是“进行中”，重启后接着做，不显示“Agent 没做完就结束了这一轮（cancelled）”的失败；不重启而 Agent 自己以 cancelled 结束时，点卡片开始的那一轮在会话里收到“这一轮没做完就停了” | 2026-12-01 `test/kernel/agent/sessions/restart-interrupt.test.ts`；常驻服务器待验 |
| 26e | 几个对话轮在跑时 `omem service restart`（pm2 先杀 Agent 进程） | 这些运行的活动里没有“刚出故障，15 分钟内排在其他后端之后”和“改用 … 重试”，重启后仍用原来的 AI 接着做；不在停机时 Agent 进程被信号杀掉，等 8 秒后照常记故障、换后端 | 测试已验（`test/kernel/agent/sessions/restart-kill.test.ts`）；常驻服务器待验 |
| 26e | 有人私聊本人，“有人找你”按设置建本人、对方和机器人的群并回复；对方在这个群里 @ 机器人接着问回复里提到的事 | 回答接得上刚才那条回复（运行提示词“最近的对话”里有它），不说“没读到” | 2026-12-01 `test/loops/mentions/lark-mentions.test.ts`；飞书真机待验 |
| 26b | 规则或交办的后台运行进行中（已发过一条消息）时 `omem service restart` | 运行重新排队后在原 Agent 会话里接着做（运行页第一轮显示“已恢复”），不再重发已发过的消息；运行开始超过 12 小时的开新会话，同样不重发 | 2026-11-18 `test/kernel/agent/sessions/restart-resume.test.ts`；常驻服务器待验 |
| 25a | 同一毫秒写入 161 条对话，中间穿插命令和回执。发 `/summary refresh`，完成后看 `/summary` 再刷新 | 先整理第 1–80 条，再用第一批摘要整理第 81–160 条。提示还有消息，下一次只补第 161 条。已在整理时重复刷新，或补齐后再刷新，都不重复调用模型 | 假 ACP 和本地测试已过 |
| 25b | 第二批报错、取消或返回空白，后续自动整理时不足 10 条。另试整理中补入旧消息、撤回空间权限或另一任务先完成 | 已成功的批次保留，尾批仍能补完。迟到的结果不能覆盖新摘要或使进度越过未读消息，旧权限下的结果不写回。关注消息在整理时归档到其他空间，摘要也要记下这处来源 | `test/loops/chat/answer-restart.test.ts`、`test/kernel/run-identities.test.ts` |
| 25c | 本人和成员在同一会话里各说一句，再整理含发言人、提问人和无署名消息的关注会话 | 摘要输入沿用已有称呼，只知道是成员时写“成员”。关注消息和旧群消息缺少发言人时标“未署名”，普通本人私聊仍写“本人”。不查成员姓名，不附账号 ID | `test/kernel/run-identities.test.ts` |
| 26 | 重启服务后在同一对话追问 | 恢复原 Agent 会话（运行输出 session=resumed）并答对 | 云端已验 |
| 26p | 飞书群里成员小王问一句，成员小林问一句，小王再问；之后本人和第三位成员也各问一句 | 小王第二次接着他自己第一次的 Agent 会话（运行页显示恢复），提示词前有“你上一轮之后会话里的其他消息”，含小林的问题和对他的回复；小林、本人各用自己的会话，互不接续；各人的 AI 不随别人说话来回换，换了运行页写原因；第四个人说话后最久没说话的那位的会话被清理（后端会话列表里也删掉），他再来时从摘要重新开始；`/compact` 后所有人都从摘要开始，清理循环删掉旧的后端会话；停用的成员不再接着原会话 | 2026-11-30 `test/kernel/agent/sessions/person-sessions.test.ts`（假 ACP）；真实飞书群待验 |
| 26b | 飞书私聊先分享一个群，紧接着说“帮我看看这个群里的事项”，再引用助手的回复补一句 | 一轮回答；助手知道群名和 chat_id（未采集时会建议订阅/回溯），引用内容是助手原来的回答；不因飞书重推出现重复回答 | 单元测试覆盖解析与去重，真实飞书待你验 |
| 26c | 评审要求修改的交办 | 自动出现第 2 轮 code 运行：同一 ask 运行、同一 worktree、评审通过后只应用一次补丁 | 自动回归（链结构）；真实 Agent 待你验 |
| 26d | omem 克隆的仓库含多个子模块，其中一个无权限 | 其他子模块被检出并索引；无权限的报具体原因；自己管理的仓库不代拉取 | 自动回归 |
| 26e | 委派一个会返回长报告的 Agent（own_topic=true） | 单独工作会话/飞书话题；完整报告只在话题里，主会话只收到消化后的结论；再追问时在原话题续轮 | 自动回归（链与投递）；真实飞书待你验 |
| 27 | 飞书群里在两个话题分别 @机器人 | 两个话题各自一个会话；`/context 群共用` 后整个群共用一个会话；@ 时能看到前面群友说的话 | 假 Agent 测试已验，真实飞书待你验 |
| 27m | 飞书群里先发一个问题，再单独 @ 机器人。换个话题后，引用之前的问题并只 @ 机器人。让允许提问的访客也试一次 | 第一次接着最近的讨论回答，引用时优先回答引用的问题。线索不足时追问。访客仍按原有权限处理 | 假客户端和假 Agent 已验消息传递，真实飞书和回答效果待验 |
| 27r | 普通群里发 `/mode 话题`，在第一条还没收到话题 ID 时再 @机器人问另一件事，随后回第一条的话题追问；发 `/context 话题独立` 后在另一个话题里问；话题群里发 `/mode 话题`；最后看 设置 → 采集 → 飞书会话 | 两条提问的会话 ID 不同，前台不跨话题转交，追问沿用第一条会话。回答和过程卡片发在各自的新话题里，`/mode` 的回执仍直接回；追问带得上话题里的问答；话题独立时提示里没有群主界面的消息；话题群回复“回复总在话题里”、不保存；会话列表那一行标“回复开话题”“话题只看自己” | 假飞书客户端测试已验，真实飞书待验 |
| 28 | 连发三条消息 | 合并成一轮回答；处理中再发的消息排在后面依次处理 | 测试已验 |
| 28b | 飞书群里 @ 机器人说“看下这个报错”并在同一条里贴一张截图；另一次 @ 完紧接着单独发一张图片、一个 CSV；同事随后在群里发图片；提问人改为 @ 同事，再发一张图；私聊机器人只发一个 TXT，十几秒后再说“总结一下” | 截图和单独发的图片、CSV 都在这一轮里，助理用 `lark_message_file` 读到内容再回答；同事的图片和提问人改聊后发的图片都不进这一轮；私聊的文件和那句话并成一轮，不再回“已保存” | 假飞书客户端回归；真实飞书待验 |
| 29 | `/help` `/status` `/new` `/resume <id>` `/link <id>` `/space` `/agent` `/todo` `/search` | 不经过模型直接生效 | 测试已验 |
| 29a | 在旧会话发送 `/new 比较项目 A 的两个方案`；另测空 `/new`、网页和登记用户 | 带任务立即执行且网页切到新会话，旧历史不进入上下文；空指令只开会话；用户、空间和发消息权限保持 | 假 ACP 回归；2026-10-24 真实 Codex gpt-6.1-sol / low 读取虚构材料并回答通过 |
| 29b | 分别在飞书群聊和机器人私聊主界面发送 `/topic 分析项目 A`，在新话题内追问（群里需 @ 机器人）；设置 `/context 群共用` 后重复；已有话题内再发 `/topic` | 以指令消息为话题根，取得真实话题 ID 后才启动任务；进度与答案在新话题内，追问接同一上下文，主会话不受影响；已有话题直接拒绝，不开话题、不启动 AI、不重置上下文；创建失败或无话题 ID 不启动 AI | 假 ACP 与假飞书客户端回归；2026-10-24 真实 Codex gpt-6.1-sol / low + 模拟话题绑定通过；真实飞书待验 |
| 30 | 对助理说“建一个负责代码评审的 Agent，只读，用 review-steps 技能” | “Agent”页出现档案和技能（知识库 Git 有记录）；`/as code-reviewer 评审最近的改动` 结果发回当前会话 | 建档案云端已验；委派用假 Agent 验 |
| 31 | `omem setup` | 交互式选择各部分；有 osdk 时下载并锁定向量模型、重排模型和 Docling 模型；选 Docling 时经 osdk 装 uv；没启动过服务也能勾选定时任务；最后可启动后台服务 | macOS 本机已验 uv / llama.cpp 安装与 Docling 依赖解析 |
| 31a | 已配置云端或插件重排，执行 `omem setup rerank --model <目录>`，另试向导里的“开启本机重排” | 重排来源改为本机，云端参数、外部门槛保留。`--off` 只关闭重排。组件名、线程数或压缩参数填错时，安装前就报错 | `test/app/setup-rerank.test.ts`，模拟向导，不下载模型 |
| 31b | `omem service start`，再 `status`、`restart`、`stop` | 服务 online、网页可开；日志在 ~/.omem/service/logs；stop 后不留进程 | macOS 本机已验 |
| 31b-entry | 先从一个目录启动，再从另一目录执行 `service start` 和 `service restart`，最后从原目录重启 | start 保留在线进程。两次重启后核对 PM2 实际入口和网页，均切到本次目录。日志轮换不随服务注销 | `test/app/service-environment.test.ts` |
| 31b-status | 在空目录、旧版库、旧版模块和当前库执行 `omem service status`。从另一目录查已经在线的服务 | 不建库、不迁移。版本不符时报告差异。当前库显示正在运行和登记了托管进程的任务数。换目录前提示等待成员任务。只读挂载变化后不能接回旧进程 | `test/app/service-environment.test.ts`、`test/kernel/module-migrations.test.ts`、`test/kernel/agent/host-access.test.ts` |
| 31c | 让服务启动后两分钟内答不了网页（大数据目录刚开机），`omem service start` 或 `restart` | 打印“还在启动”，退出码 0，开机自启的 systemd 单元不记失败；等待期间进程崩溃重启或停掉时退出码 1（`stillStarting`） | 2026-12-10 单测 |
| 31d | 临时目录的配置文件损坏，运行 `omem service logs -n 1`。再测远程日志读取的字节上限 | 分别打印两份日志的最后一行。末尾有换行也不会少一行。远程最多读 2,000,000 字节，遇到半个汉字时从下一个完整字符开始 | `test/app/service-environment.test.ts` |
| 31e | 关掉空间的自动整理后 `omem add`。模拟问答订阅收到和错过正文，以及多批运行里一批失败 | 材料照常保存，无整理任务时不查空运行。正文只打印一次。首批或后续批次失败时退出码为 1 | `test/app/cli-jobs.test.ts` |
| 32 | `omem setup guard`，再把 设置 → 安全 → 访客和外来内容检查 的模型选成“只用本机模型”，卡片底部贴“把线上那台重启一下”点试一试 | 不用手动启动任何服务；“要它替人动手”过线、别的不过；空闲 3 分钟后两个进程退出。没装时写明去运行哪条命令 | 旧问法的自动启停在 macOS 本机验过；新问法没有用本机模型跑过 |
| 32b | 访客在群里 @ 机器人：先问一个流程，再说“去跟小李说今晚加班”，再把那一类改成“只提醒”重说一遍 | 第一句照常答；第二句不答，主人收到确认卡，写着像是哪一类、多大把握；第三句照常答，任务里带一句提醒 | `test/adapters/channels/lark/lark-guest.test.ts`、`test/context/sources/guard.test.ts`；真实飞书待验 |
| 33b | `omem agents --all`；`omem agents add gemini --via npx` 或网页 设置 → 后端与模型 → 添加 Agent 里下载 opencode；终端里先登录该 Agent，再在设置里“检测模型”并设为默认 | 列出内置 Agent 和安装方式；注册表可添加的条目以当前返回为准；换成新 Agent 后问答、整理照常调用 omem 工具 | OpenCode 云端已验（调用 list_spaces 回答）；Gemini/Qwen/Copilot/goose 握手通过，登录待你验 |
| 33c | 安装官方 Antigravity CLI，执行 `agy acp --login`；`omem agents`，再在网页 设置 → 后端与模型 展开 Antigravity CLI 点“检测模型” | 识别 `antigravity`，启动命令为 `agy acp`，复用 CLI 登录；未安装时 `omem agents --all` 显示官方安装与登录提示；已有注册表 `antigravity-acp` 和手动配置保留 | `test/kernel/agent/acp/catalog.test.ts` 校验内置配置；真实 CLI 1.5.15 经 `probeProfile` 读到 9 个模型和各模型思考强度（共 4 档） |
| 33-usage | 用假 ACP 返回 `Unknown skill: usage`，再读一次 Claude 额度 | 首次创建会话就传 `persistSession: false`，报告命令不支持。缓存期内不重复启动。 | `test/kernel/agent/backends/quota-limits.test.ts` |
| 33d | 在 Antigravity CLI 后端展开额度并点“重新读取”；为接近用尽的组和另一个组各配置模型 | 通过 CLI 自己的 `/usage` 读取周 / 5 小时额度与重置时间，不发起模型回合；只避让匹配的模型组，不明范围只展示；读取失败显示错误并保留原结果 | `test/kernel/agent/backends/antigravity-quota.test.ts` 覆盖转换、非法值、CLI 参数、缓存与失败保留、模型范围；真实 CLI 的 `/usage` 返回结构化额度，`num_turns` 和全部 token 为 0；`VITEST_MAX_FORKS=4 VITEST_MIN_FORKS=1 pnpm run check` 通过（425 个测试文件、3200 项通过、2 项跳过，类型检查与构建通过）；网页沿用既有额度组件，未另走浏览器验收 |
| 33 | 打开 `.repo-review/wiki/index.md` | omem 本仓库的 Wiki，材料引用可直接点到仓库文件行 | 已生成并提交 |

## Agent 页 MCP 服务（2026-11-14）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| agent-mcp-crud | Agent → MCP 服务，添加命令或网址，填写环境变量或请求头，再编辑、删除 | 只接受命令 / 网址二选一；值保存后只见“已设置”，点“改”替换；保留发 null，移除行删密钥；删除前列出仍使用它的档案和角色 | `test/kernel/tools/mcp-servers.test.ts`；真实服务待验 |
| agent-mcp-save | 编辑或删除时配置文件有误、替换文件失败，或只换密钥时服务地址被别处改过 | 失败后仍使用原来的命令和密钥，保留磁盘上的配置。合并后的地址与本次提交不同时返回 409 | `test/kernel/tools/mcp-servers.test.ts` |
| agent-mcp-mount | 新建或编辑档案勾选服务；主助手勾选服务，刷新 | 档案 `mcpServers`、角色 overlay `mcp` 保留；服务列表列出使用者；未知名称返回 400；旧内联 `mcp` 名称标“写在档案文件里” | 同上；网页 1440 / 390 检查 |
| agent-mcp-scope | 分别准备本人档案、其他成员、访客、评审和复盘运行 | 本人运行获得所选服务及真实密钥；其他成员、访客、评审不带；复盘只带标为只读的；主助手使用角色配置 | 同上，运行准备路径覆盖 |
| agent-mcp-probe | 检测一个 MCP 服务；再检测报错和无响应的服务 | 成功列出工具名和说明；失败内联显示错误，密钥不出现在错误中；20 秒超时，成功、失败和超时均回收子进程 | 同上，真实 SDK stdio fixture 覆盖 |
| agent-mcp-owner | 成员（含管理员）调用 MCP 管理、检测及角色挂载接口 | 全部 403；只允许本人配置 | 同上 |

## 七、学习

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 23 | 打开一篇英语材料 → 生成卡片 → 学习页复习 | 词汇、搭配、例句卡；按 FSRS 排期 | 排期有测试；生成待你验 |
| 23a | 网页有 51 张到期卡片，第一张翻面后连按两次 3，再按顺序复习 | 第一次只提交一笔，接着显示第二张。第 50 张后接着显示第 51 张，本轮不重排刚复习过的卡 | 浏览器模拟 51 张，再用演示数据实测 151 张，分 4 批、记 151 笔 |
| 24 | 学习 → 全部卡片 → 查看更多卡片 → 导出给 Anki / 从 Anki 文本导入 | 按页查看。制表符分隔文本互通，超过 1000 张也全部导出，重导不重复建卡 | `test/loops/learn/module-learn-off.test.ts` |
| 24b | 对助理说“我想练英语开会和写邮件的表达，每天 8 张，晚上九点提醒我” | 建学习目标；每天提醒前从该空间的新材料出卡（反复忘的卡换个角度补卡）；到点通知“N 张到期”；“学习 → 学习目标”看记住率、连续天数、反复忘的点 | 建目标云端已验；出卡与提醒有测试 |
| 24b1 | 用别人的卡片编号打分或改答案，再用他的目标编号暂停出卡 | 三次都拒绝，原卡片、复习记录和目标状态不变 | `test/loops/learn/learn.test.ts` |
| 24b2 | 手动和定时出卡排队后限制材料，再试移动目标、移除成员和停用账号 | 手动任务停止。定时只取仍能读的材料。目标移出、成员离开后不再出卡，账号停用后不再提醒 | 同上 |
| 24b3 | 把每天新卡设为 0，提醒设为 23:59 | 无出卡任务。有卡到期时，跨过午夜的那次检查补发一次提醒 | 同上 |
| 24b4 | 出卡还在执行时再次触发定时任务，模拟首次出卡失败后隔天重试 | 只排一次。重试沿用首次取材起点，按当前权限重选最新 20 份，入选名单可变。出卡成功后有卡才提醒 | 同上 |
| 24c | 飞书或 Telegram 里发 /review | 逐张出题 → 回任意内容看答案 → 回 1～4 打分 → 下一张 | 测试已验 |

## 七b、飞书工作流

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 37 | 私聊机器人问一个需要调查的问题 | 你的消息上出现“处理中”表情；回复卡片实时显示步骤和正在写的答案，完成后变成答案，表情变成完成 | 假客户端测试；待你验 |
| 38 | 让助理“在 xx 群发一张认领卡片，只有张三能点” | 卡片带按钮；别人点提示“只有 张三 可以处理”；张三点后助理收到并更新卡片 | 假客户端测试；需开启 card.action.trigger 长连接回调 |
| 39 | `omem setup` 选“读取所有有新消息的会话”，开启采集定时任务 | 每个群和私聊一份聊天材料，只增量拉取；话题回复、附件、文档链接、日程、妙记入库；整理出事项和记忆 | 模拟 lark-cli 测试；待你验 |
| 39a | 用替身记录四条飞书路径调用各入口的顺序和等待点 | 机器人启动规则后等关注。本人采集先等关注和规则事件构造，发出整批事件后就排“有人找你”。成员采集只等关注，搜 @我只排“有人找你”。记录和 `LARK_DISPATCH_ORDER` 都与 `36603a5e5` 一致。 | `test/adapters/channels/lark/messages/dispatch.test.ts` |
| 39a1 | 同一会话有多条限空间的规则。发来一批历史消息，途中另一会话要写入。改绑后再分发 | 查已有副本时 SQLite 用覆盖索引，无须另排顺序。每个判断阶段按消息查一次归属，重新分发能看到新绑定。另一会话能在整批结束前写入，消息认领顺序不变。一条出错仍核对余下消息并报告首个错误。 | `reads.plan.ts`、`rule-space.test.ts`、`dispatch.test.ts` |
| 39b | 规则发通知，关注批次静默，持续跟进快看答完，“有人找你”先查再请本人决定 | 处理记录依次写入 `notify`、`quiet`、`answered`、`escalate`、`owner`。持续跟进新开一回、并入已有跟进或只记不发时，结论留空。补记前后 `messageClaims` 各字段及消息的处理记录相同。 | `test/kernel/runs/handling.test.ts`、`test/loops/rules/verdict.test.ts`、`test/loops/intake/batch-verdict.test.ts`、`test/loops/situations/situation-instances.test.ts`、`test/loops/mentions/verdict.test.ts` |
| 39c | “一条消息只让一个入口答”开着时（默认开；设置 → 代你回复 → 有人找你，`lark.replyClaim` 为 `single`，关掉存成 `legacy`），让两路先后收到同一条找本人的消息，分别试等规则、两份帮你回复、持续跟进判无关和只读关注 | 每条消息只有一个入口答复、出草稿或提醒本人。后到的入口可按顺序升级。规则还在等时重启，仍由规则认领。放弃或租约到期后，下一个有机会的入口接手。成员照常处理自己的关注。 | `test/kernel/runs/handling/dispatch-claim.test.ts`、`test/loops/rules/channel-context/dispatch-claim.test.ts`、`test/loops/mentions/dispatch-claim.test.ts`、`test/loops/intake/watch-claims.test.ts` |
| 39c1 | 把报警规则用的 AI 换成每分钟限额很小的 key，连着来几张报警卡，让第一轮跑过半小时 | 每张卡下面都有结论，末尾有运行 id 和模型。排队的几张轮到时照样查，不会一开始就结束。有人找你没有另发提醒。要是别的入口先接了，运行过程写明是谁 | `test/kernel/runs/handling/claim-renewal.test.ts`、`test/loops/rules/channel-context/dispatch-claim.test.ts`；真实飞书待验 |
| 39d | 分别用 `legacy` 和 `shared` 跑三种分诊结论，开关帮你回复。再开 `lark.replyClaim=single`，让四个入口依次处理不同消息，试总数和入口份额先用完、跨零点、成员的关注 | 共用时分诊合问，提醒用原文或快看要点。快看答完直接记 `answered`，卡片位置和按钮按入口设置。触顶记 `held`，数据页分别显示快看和深查的用量，次日归零。认领顺序和成员行为照旧 | `test/loops/mentions/shared-ladder.test.ts`、`test/loops/mentions/shared-triage.test.ts`、`test/kernel/runs/handling/ladder.test.ts`、`test/kernel/runs/handling/shared-outcome.test.ts` |
| 40 | 建 alert-handler 档案，在报警群发 `/watch alert-handler keyword:P[01] draft` | P0/P1 告警交给它处理；它的回复先变成给你的草稿卡片，点“发送”才发出，卡片变成绿色“已发送”；点“不发”卡片变成灰色“没有发送”、按钮消失 | 测试已验（2026-10-31 不发后卡片更新）；待你验 |
| 40a | 在一个项目群 @ 机器人：“帮我盯一下这个群两天，有人问接口进度就帮我回” | 规则页出现“正在盯的群”，写着主助手、每 10 分钟一批、两天后停止；群里闲聊不触发回复，有人问接口进度时它查完后回复（先给你确认）；有人 @ 你时半分钟内处理；运行列表默认不显示“没事”的批次 | 测试已验；待你验 |
| 40r1 | 规则页给报警规则的“交给 Agent”打开“完全访问”，提示里看当前后端支不支持；保存后等一次触发（或“立即运行”）；再让助手用 save_rule 改这条规则的任务说明 | 运行页“使用 AI”行带“完全访问”，状态有“完全访问：agent-full-access”，事件里不再出现“允许操作：Run command”；助手改完后开关仍开着；Agent 页档案打开同一开关后其运行同样如此 | 2026-11-09 测试覆盖，真机待验 |
| 40r3 | 规则页建一条“新消息”规则：会话类型是私聊且发送人包含某个通知机器人，动作“转发到”一个没有 omem 机器人的群，加附言；再建一条转给某人的私聊；等机器人私聊你一条 | 第一条：机器人被以你的身份拉进那个群，群里出现“转发自私聊「…」（发送人，时间）”、附言和原文；第二条：第一次建了一个你、对方和机器人的群并发到那里，再触发不再建群；让助手用 save_rule 把目标改成别的群被拒绝 | 2026-11-09 假客户端测试覆盖，真机待验 |
| 40r4 | 规则：新消息、勾“快速检查”，条件“（私聊或 @ 了我）且正文包含 验证码 且发送人是人”（再限定发送人），动作“等「验证码机器人」的新消息 5 分钟 包含 验证码”+“转发到 · 回到触发的会话”；让同事私聊你“给我下验证码”，再触发登录让机器人发码；再让同事在一个群里 @ 你要 | 1 分钟内规则触发（运行页有“等「…」的新消息”）；新码到后：私聊的，以你的身份建了你、同事和机器人的群并发进去（再要一次复用这个群），群里的，机器人回复在那条消息下；只转触发之后的码；5 分钟没码时你收到通知 | 2026-11-09 假客户端测试覆盖，真机待验 |
| 40r2 | Agent 页内置角色“主助手”打开完全访问，在网页对话里让它跑一条要联网的命令；设置 → 代你回复 → 访客提问 看两个开关都是 switch，打开“回答访客时完全访问” | 对话那一轮“使用 AI”行带“完全访问”、不出现“允许操作：Run command”；另一个用户的对话不带；访客把关、回答访客两个角色没有这个开关；访客的那一轮按访客开关 | 2026-11-09 测试覆盖，真机待验 |
| 40r | 规则页给一条定时规则的“交给 Agent”打开“指定 AI”，选另一个后端和模型、强度，保存后点“立即运行”；再关掉“指定 AI” | 那次运行的运行页显示选的后端 · 模型 · 强度（“本人指定：规则「…」指定”）；关掉后回到档案自己的设置；选一个没检测到的模型保存时提示不在检测结果里 | 2026-10-31 测试覆盖，真机待验 |
| 40r-card | 本人的规则旧运行带指定 AI；改规则取消或更换 AI 后点旧卡，另测静默动作、交接和已删除规则 | 按现行动作选择；无匹配动作或无 ai 时不带旧 execution；当前规则原话和动作任务前置，旧任务只作背景；回复目标和 resumeFromRun 保留，触发事件不重复追加；完全访问只在现行动作仍打开时保留（规则关掉或删除后不再带） | `test/adapters/channels/lark/cards/card-agent-resume.test.ts`；真实旧卡待验 |
| 40r-card-user | 在临时库给成员的任务和会话各登记一张卡，允许本人代点。分别在点击前和排队后移除成员。再模拟借用登录时发卡，切回本人后点击 | 点击记给本人，运行仍归成员。操作不并入其他轮次。撤权后不读原会话，借来的登录不能续用。规则转交给成员的卡不带本人的规则原文、临时工具或完全访问权限 | `test/adapters/channels/lark/cards/card-accounts.test.ts` |
| 40r-model | 本人非规则指定模型后，检测结果移除该模型，再点运行发出的卡片 | 去掉 model 和 effort，保留后端，运行 status 写明原因；可用模型原样保留；空检测结果不判失效，保存规则和其他入口仍严格校验 | `test/adapters/channels/lark/cards/card-agent-resume.test.ts`、`test/kernel/agent/commands/execution.test.ts`、`test/kernel/agent/backends/ai-policy.test.ts` |
| 40b | 私聊机器人分享一个它不在的群，说“帮我看着这个群，有人提到发布就告诉我” | 助手用你的身份把机器人拉进群（只拉 omem 自己的机器人），之后提到发布时你收到通知；到期后收到“不再盯”的通知 | 测试已验（拉群的 lark-cli 调用未真机验）；待你验 |
| 40c | 让助手查一件要好几步的事，它在查的时候你再补一句“顺便看看安卓端” | 不会出现第二轮回复：正在进行的这一轮看到补充（运行的活动里有“收到 1 条补充消息”；后端是 Codex 时消息一到就交进去，即使这时它在跑命令行，其他后端在下一次调用 omem 工具时），最后一条回复把两件事一起回答；补充发得太晚（这一轮已结束）就照常再答一轮 | 测试已验（2026-11-09 补中途接收：本机 codex-acp 2.5.0 实测 injected）；待你验 |
| 40c1 | 群里同事（成员）让机器人做一件事，它在做的时候你在群里补一句“图发群里” | 你的话不并进同事那一轮：等它结束后另起一轮，按你的权限做（能发文件）；同事那一轮的回复不会再写“你的话被并进了他这一轮” | 测试已验（`test/kernel/agent/acp/steer.test.ts`）；待你验 |
| 40c3 | 同事（成员）自己在群里让机器人看群里前面的图、再画一张发到群里 | 这一轮用机器人身份读群里更早的消息和图片（不用同事先授权飞书），画好的图直接发进这个群；读不了、发不了别的群 | `test/kernel/identity/permissions.test.ts`；待你验 |
| 40c3b | 用 Claude Code 的对话轮里，让助手提交一个要跑好几分钟的查数（例如数仓 SQL），等它跑满 4 分钟 | 查询轮询的命令跑着时不出现“宿主提醒”，命令结束后才有；运行活动里没有“Command was moved to the background”；要等得更久时助手设了唤醒并在回答里说清已确定什么、在等什么，群里不会收到“Still queued…”这类等待的话；之后没有“Agent 后端在两轮之间自己运行了…”的状态 | 测试已验（`test/loops/chat/say.test.ts`、`test/kernel/agent/acp/catalog.test.ts`）；待你验 |
| 40pair1 | 默认关闭时普通提问；再用 `/pair 帮查` 单独打开一个会话，查 `/pair` 状态 | 关闭路径无额外查库、计时器或帮查运行；只在打开的会话出现 `pair-scout` 子运行。短问、访客、唤醒、协调与交办回报不跟 | 假 ACP 与配置测试通过 |
| 40pair2 | 帮查在工作轮仍查资料时交出处；再交工作轮看过的、范围外的和超限的出处 | 经即时递话或下一次工具返回送达；已读记 seen，范围外拒绝，超限 dropped；成员帮查读不到他的范围外材料 | 假 ACP、MCP 与提醒工具测试通过 |
| 40pair3 | `/pair 先发后补`；原回答之后放行帮查，分别让补答返回文字与 `stay_quiet` | 原回答先发，只补一轮；有变化多一条“补充：”，静默不发。新一轮停旧帮查，`/stop` 一起停 | 假 ACP 测试通过 |
| 40pair4 | `/pair 查完再发`；分别验证正常晚到、无提醒、帮查失败、补答失败和等待超时 | 等候期间显示“在补查”；有变化只发改好的完整回答，无提醒不补一轮；失败与超时发原回答并记 pair-failed，等待加补答不超过 holdSeconds | 假 ACP 测试通过；真实模型与飞书气泡待验 |
| 40pair5 | 查看回答 meta、帮查输出与 `/api/insights/pairing`；用成员访问接口 | 记录 opened/cited/changed；汇总状态、采纳率、hold 中位/最大等待和帮查用量；缺报单列。成员接口返回 403；飞书末尾小字显示提醒数和原回答前送达数 | 记录、接口及小字测试通过；真实飞书待验 |
| 40pair-preset | 保存关/省/稳/自定义和相冲突的开关；已处于 custom 时带该预设分别切换两个开关并回读；只提交开关、只提交细项；发检查与预设会话命令 | 明确提交 custom 始终保留自定义档；改变固定预设时优先；旧客户端只改开关或回传未变固定预设时推导等价档；细项保留；检查命令保留或选择发法，关命令三种都关 | `test/loops/chat/pair/pair-check-settings.test.ts`、`test/loops/chat/pair/pair-scout-settings.test.ts` |
| 40pair-check | 检查先发后补与先拦，分别交通过、must、minor；补答拒绝采纳或返回原文；同时开帮查；等待上限、新轮与 stop | 通过与 minor 不补；must 最多补一次，联合时合成一次；没改原回答保留；先拦包含补答且只取较长上限；停掉两种 Pair | `test/loops/chat/pair/pair-check.test.ts`、`test/loops/chat/pair/pair-check-notes.test.ts`；真实模型未跑 |
| 40pair-check-data | 查看检查统计、空日期窗口、缺报用量；交齐通过清单后运行失败、取消或仍在运行，以及成功但清单缺项；成员访问及展示名称接口 | completed/passed 仅计成功结束且五项完整的检查；失败运行保留 rounds 与用量；must 占比与改答比例口径独立；用量取最后完整记录，缺报单列；数据只给本人，名称接口给对话用户；查询走时间/父轮/检查/用量索引 | `test/loops/insights/pair-check-insights.test.ts`、`test/loops/insights/pair-scout-insights.test.ts` |
| 40pair-watch-member | 给成员打开盯着和“拿不准时问你”，用成员账号发起一轮。出卡后分别用系统主人、停用的成员和恢复后的成员选停止 | 卡和通知只给发起人。前两次不能停止，卡仍待答。恢复后能停止这一轮 | `test/loops/chat/pair/pair-watch.test.ts` |
| 40pair-watch | `/pair 盯着` 后发长问题，达到 5 分钟或 40 次工具调用；制造重复检索但不到 2 分钟；分别交正常、具体建议与请本人定；满名额、无同档 AI、额度紧张；回答结束、新轮、stop | 门槛各起一次；信号最早 2 分钟；最多 4 个检查点、不重叠；正常不打断；最多递两条且中间另看一次；askOwner 关闭只记，开启一轮最多问一次；三种选择保持、递话、停止；结束取消看、建议和旧按钮；不跟编码、课题 | `test/loops/chat/pair/pair-watch.test.ts`、`test/loops/chat/pair/pair-watch-ai.test.ts`、`test/loops/chat/pair/pair-watch-settings.test.ts`；真实模型待验 |
| 40pair-watch-data | 查看 looks 统计的结论比例、已送建议、四种本人选择（含未选）、三种跳过与缺报；用成员访问；问前台进度；过 90 天清理明细 | 计数与分母一致，无分母 null；缺报单列；明细过期后仍保留实际看运行数及用量；前台只带最近有结论的一两行，没盯着时不查新表；成员数据接口 403 | `test/loops/insights/pair-watch-insights.test.ts`；真实模型与网页呈现待验 |
| 40pair-double | 总开关关闭时点名；打开后直接问、下一问、用掉后普通问、取消；成员及渠道过滤；已有历史再双答 | 关闭只提示且无新运行或计时器；标记只消费一次；两边独立会话、同一提问和历史，第二答没有写、对外动作或审批工具；合成继续第一答会话和 AI | `test/loops/chat/pair/pair-double.test.ts`、`test/loops/chat/pair/pair-double-settings.test.ts`；真实模型待验 |
| 40pair-double-settings-api | 用设置接口只保存 `pairing.double.enabled` 和 ai；回读助手设置的 config、agents 及 AI 规则的 groups；再改时限、切固定预设 | 开启推导为 custom，保存本身不启动第二答；细项保留；固定预设关闭双答；模型与组选择使用接口已有清单 | `test/loops/chat/pair/pair-double-settings.test.ts` 已验配置及合并；真实网页选择器待接 |
| 40pair-double-merge | 分别交一致、单边、矛盾摘要；不交摘要；第二答失败或超时、第三步失败或超时；无另一家、额度不足；stop 和新轮；同时开帮查和盯着 | 只发一条最终回答；摘要可缺报；失败保留第一答且小字说明；停止全部 Pair；帮查和盯着只看第一答，不起交卷检查，不另起补答 | `test/loops/chat/pair/pair-double.test.ts`；真实模型待验 |
| 40pair-double-model | 第二答请求 Claude，假 ACP 的 config options 或旧式 models 只提供 GPT 并报告当前模型；指定强度不可用；后端模型 id 与输入名称不同；主答默认模型与第二答同厂商 | 第二答模型及强度约束到达请求边界，不可用记 second-failed，不进入合成，只发第一答并带回退小字；成功返回的实际模型写入运行 AI 和 secondAI；合成前按实际模型核对厂商，同厂商记 no-ai；主答模型 id 与输入名称不同仍续用原会话；普通调用省略约束仍沿用默认值 | `test/loops/chat/pair/pair-double.test.ts`、`test/kernel/agent/backends/backend-fallback.test.ts`；假 ACP，真实模型待验 |
| 40pair-double-cloud-model | 第二答选豆包 OpenAPI，后端允许 pair 类且开启并确认云端工具访问；假目录只支持 low，点名的 AI 指定 high；另测严格模型不存在、支持的严格强度和普通非严格调用 | 不支持时记 second-failed，不创建合成运行，只发第一答并带回退小字；云端请求仅查模型目录，不创建或续接会话；支持的严格强度正常传入，普通调用仍省略不支持的强度 | `test/loops/chat/pair/pair-double.test.ts`、`test/adapters/backends/doubao/doubao.test.ts`；假 ACP 与 OpenAPI 假客户端，真实模型待验 |
| 40pair-double-data | 查 doubles、空窗口、第二答与合成用量；摘要绑定和重复提交、成员访问、九十天清理 | 比例分母明确，无分母 null；缺摘要、缺报和回退原因单列；统计走时间、父轮、用量索引，在子进程聚合；只有本轮合成可交摘要，成员统计访问 403；本机表不随拉取携带 | `test/loops/insights/pair-double-insights.test.ts`、`test/kernel/peers/pull-complete.test.ts` |
| 40pair6 | 设置 → 自检与复盘 打开 `#/settings?card=pairing`：开关、换发法、把“帮查最多查多久”填 5 和 700、把“回答最多等多久”填得比时限大、把时限改到比等待小、清空渠道；再用只有查看权限的成员打开 | 选“查完再发”才出现“回答最多等多久”；越界的数字不保存并提示范围；时限改小时等待跟着改小并提示；渠道不能清空；只读的人看到同一张卡、标题旁“只读”、控件够不着 | 演示数据上看过 1440 / 390、浅色深色；只读身份没在真实成员上看过 |
| 40pair7 | 网页对话里问一个会触发帮查的问题（`/pair 帮查`）；再看它的运行页、父轮运行页和数据页 | 回答下一行“Pair 提醒了 N 条，回答前送到 M 条”，点开是 `pair-scout` 运行；一条都没提醒时没有这行；先发后补的补充消息带“Pair 之后补的”；父轮“后续任务”里帮查一行写“Pair 帮查”；帮查运行页列出及时送到 / 晚到 / 干活的已看过 / 没送出各几条；数据 → omem 自己 → 回答 有“Pair”块的帮查部分，四种都没开过时写“还没开过 Pair”并链到设置卡，成员看不到这一块 | 演示数据上看过；真实模型未跑 |
| 40pair-web | 设置 → 自检与复盘 的 Pair 卡依次选关 / 省 / 稳 / 自定义；在自定义下打开盯着和双答，双答第二答 AI 分别选自动、AI 组、指定一个；问一个会被检查的问题、一个长问题、一个 `/pair 双答` 问题，看回答小字、各运行页和数据页 | 固定档时帮查和检查行尾写“‘某’档开着 / 关着”不能拨，盯着和双答写“不在‘某’档里”；切回固定档后盯着和双答关掉、细项保留；回答小字出现“复核：通过 / 复核出 N 处，已补”“看了 N 次进展，提醒 M 条”“双答：…”，几种同时出声时链到主轮；检查运行页列五项和缺口依据，盯着运行页列信号、结论、建议、送达和本人选择，双答主轮、第二答、合成三页互链；数据页 Pair 块有检查、盯着、双答三部分，缺报用量单列；只读的人看到同一张卡但够不着控件 | `test/loops/chat/pair/web-pairing.test.ts`；演示数据上 1440 / 390 宽度看过；只读视角和真实模型未验 |
| 40c4 | 你开着几个长对话，占满了“每人的对话同时最多”，这时同事找机器人 | 同事那一轮马上开始，不等你的对话；你自己再发新的一轮时运行页写“等…自己的对话空位：每人同时最多 N 个，正在运行 N 个” | `test/kernel/runs/run-queue-per-person.test.ts`；待你验 |
| 40c4-user | 本人占满对话名额，成员有一条对话和一条旧版子运行。清空子运行的三个用户字段，启动队列 | 子运行用成员的名额，受益人和身份也恢复为成员，原始 `user_id` 仍为空。新任务即使有父运行，省略发起人也应在写库前失败 |
| 40c4-answer | 把“每人的对话（有人在等的回答）同时最多”设 1、后台设 1；一个会话里设个马上到点的唤醒，一个持续跟进正在处理例行信号；这时你在第三个会话里提问，再在唤醒的那个会话里问“看到哪了”，再发一条 `/claude 换它查` | 你的提问马上开始，不等唤醒和持续跟进；后台排着的那一轮运行页写“等后台任务空位”，排在整理新材料前面；同一个 API key 上有排队时你的这一轮先发出去，最多等 90 秒；唤醒那个会话里的追问马上由前台接住（不用等满 3 分钟），点名 Claude 的那条由前台交给之后用 Claude 另起的一轮 | `test/kernel/runs/run-queue-answers.test.ts`、`ai-rate-limit.test.ts`、`ai-relay.test.ts`、`front-desk.test.ts`；待你验 |
| 40c4-signal | 一个持续跟进关注的每天上限设 1，群里先后来几条例行消息；再有本人发言和有人提问 | 例行消息开的第一轮之后，后面的例行消息按每天上限和预筛跳过（关注页记原因）；本人发言和提问照样送进去，提问那一轮算有人在等的回答，占对话名额 | `test/loops/situations/situation-signals.test.ts`；待你验 |
| 40c2 | 让助手做一件要审批命令的事，审批卡片超过 90 秒没批、助手先往下做；这时在卡片上批准 | 正在跑的这一轮在下一次调用工具时收到“已批准命令，请原样重新执行”（运行的活动里有“收到 1 条补充消息”）并重跑那条命令；不会另排一轮“唤醒”等它结束，那一轮在运行页显示“已并入进行中的一轮” | 测试已验（`test/kernel/agent/acp/steer.test.ts`）；待你验 |
| 40c3 | 让助手查一件要十来分钟的事，不再发消息，只等 | 有阶段结论时提问那条消息下面出现一张“处理中”卡片，写着带时间的一两句（确定了什么、还差什么，不是“正在看某个文件”这类动作）；之后的进展追加在同一张卡片上，不出现第二条消息；网页对话里这些标“中途说的”，下面仍显示进行中。做完后这张卡片整体换成最后的回答（卡片上不再有“处理中”和中途的话），提问那条消息上出现完成表情，网页里中途的话仍保留在回答上面；回答底部的反馈和重试都指向最后的回答 | 测试已验（`test/loops/chat/say.test.ts`、`test/adapters/channels/lark/cards/lark-progress.test.ts`，假 ACP 和假飞书客户端）；真实模型和真机待你验 |
| 40c4 | 助手的一轮跑了 3 分钟以上，你发“查到哪了？”；再发一句“顺便看看安卓端”；再发“停下这一轮” | 第一条很快收到一条“前台回应”，说的是这一轮和分头派出去的任务的实际进展，原来那轮没被打断；第二条被转给进行中的那一轮（运行活动里有“收到 1 条补充消息”）；第三条停掉那一轮，已派出的任务仍在跑。3 分钟以内发的补充照旧直接并入 | 测试已验（`test/loops/chat/front-desk.test.ts`）；真实模型待你验 |
| 40c4-end | 你交代的事跑满 3 分钟后，再发“核对一下退款渠道”。让原任务在前台回答前结束，分别试前台还没转交、原任务已收到补充两种情况 | 前者在同一会话接着处理原消息，渠道只收到一次追问的回答。后者由原任务回答，前台不再排一轮 | 假 Agent 已验（`test/loops/chat/front-desk.test.ts`） |
| 40c5 | 小王（成员）交代的事在群里跑着，小林在同一话题 `@` 机器人问进度；再补一句改方向；再问一件完全无关、要查一阵的事 | 问进度：小林收到只含公开进展的回应，看不到小王的计划和私有内容，也停不了那一轮。改方向：默认照做并在最后回应小林，发起人没要求过的改动先向小王确认；小王在“我的账号”改成“只当材料”或“单独处理”后按那一档。无关的事：不开新话题，排在小王那一轮后面，在同一话题里单独回答 | 测试已验（`test/loops/chat/front-desk.test.ts`、`front-topics.test.ts`）；真机待你验 |
| 40c5-main | 小王交代的事在群主界面跑着，小林也在主界面 `@` 机器人说一件完全无关、要查一阵的事 | 小林那条消息下面开出话题，第一句是“收到，在这个话题里处理。”，结果也回在里面。群里没有另发的起点消息，没有露出来的“>”，也没有“这是另一件事”的提示 | 测试已验（`test/loops/chat/front-desk.test.ts`）；真机待你验 |
| 40c5-space | 实例选“照做”，空间管理者选“只当材料”，发起人选“单独处理”。请另一位成员补充。依次清空个人和空间选项，再试两次 | 依次按“单独处理”“只当材料”“照做”处理。补充者自己的选择不影响这一轮。普通成员不能改空间默认，无权读空间的人不能查它的生效值 | `test/loops/chat/front-desk.test.ts`、`test/kernel/config/setting-levels.test.ts`，桌面和手机宽度已验 |
| 40c6 | 一条“交给 Agent”的规则在群里处理一件事时，本人在同一话题 `@` 机器人补一句和它有关的话；另 `@` 一句无关的话 | 有关的那句交给规则的那次运行接着做（按规则原来的权限和回复方式），不另起一轮主助手重复调查；无关的那句由主助手照常回答 | 测试已验（`test/loops/chat/front-desk.test.ts`）；待你验 |
| 40c6-topic | 一条设了“每次触发分别回复”的规则正在处理群里的一条消息。先由同事在这条消息的话题里 `@` 机器人补一句；再在另一个话题、群主界面各 `@` 一句别的事 | 补的那句交给规则的这次运行，不出现新话题；排在后面的新触发仍然各自处理、各自回复。另外两句不经过前台，由主助手直接在原处回答 | 测试已验（`test/loops/chat/front-topics.test.ts`、`test/loops/rules/rule-merge.test.ts`）；真机待你验 |
| 40c7 | 你交代的一轮在跑，另一位成员在同一个会话里问“做得怎么样了”：一次前台的模型出错或没给出回答；一次前台还没答完原来那一轮就做完了 | 两次他都收不到前台的话（没有“请再问一次”这类固定句），提问上的“处理中”表情撤掉；第二次前台运行的活动里有“原来的工作已经结束，前台不再回应”，他看到的是原来那一轮的回答 | 测试已验（`test/loops/chat/front-desk.test.ts`）；真实模型待你验 |
| 40c8 | 用 codex 或 traex 的对话轮里，Agent 想用改文件的工具而这一轮不允许；另一次让一轮中途失败（例如停掉后端），它之前已经说过一句进展 | 第一种：运行活动里有“拒绝操作”和“告诉它原因，让它换个办法接着做”，这一轮接着做完并给出回答，不以“Agent 没做完就结束了这一轮（cancelled）”失败。第二种：飞书里那张进展卡片标成“没做完”、已说的话还在，失败说明是提问下面的一条新回复 | 测试已验（`test/kernel/agent/acp/acp-permission.test.ts`、`test/loops/chat/say.test.ts`）；常驻服务器待验 |
| 40c9 | 你交代的一轮在跑，你自己再发一句看起来不太相关的话（例如“你看看我最近参与的需求呢”）；另一位成员在同一话题 `@` 机器人补一句调整方向的话 | 两条都被转给进行中的那一轮，没有新话题出现；你那次前台运行的工具里没有 `start_separate` 和 `hand_to_assistant`。成员明说“另外有件事”并且要花时间时，才排到后面单独答 | 测试已验工具清单（`test/loops/chat/front-desk.test.ts`）；真实模型待你验 |
| 40c10 | 成员的一轮对话（不能改工作区、在沙箱里）中，让 Agent 用后端自带的改文件工具先在 `/tmp` 下新建一个文件，再改工作目录里的一个文件 | 第一次放行（运行活动里是“允许操作”）；第二次是“拒绝操作：…（<那个文件的路径>）”，随后同一会话里的说明写着改文件工具只能动 `/tmp` 里的文件、跟进记录用 omem 的 `write_file`，这一轮接着做完 | 测试已验判定（`test/kernel/agent/acp/acp-permission.test.ts`）；真实后端待你验：traex 在自己允许的目录里改文件不发许可请求，只有它写不了的路径才会问 |
| 40d | 一次编码交办在写到一半时失败（例如停掉后端），在运行页点“重试” | 提示“已接着上次的进度重新开始”，跳到新的一轮；它在原来的工作区里接着改（不是空分支），编码 Agent 接着原会话；已写完代码、在评审时失败的，只重跑检查和评审。按修改项推进的交办如果在重试后排出下一轮，那一轮会调用编码 Agent 处理待办项 | 测试已验；待你验 |
| 40d1 | 第二个仓库缺少分支，补齐后同时点两次“重试”。分别试只同步和要求先写方案 | 只排一次首轮，复用已检出的仓库。只同步时不启动编码。要求先写方案时仍预查、等方案确认，再点重试也不能直接编码 | `test/loops/coding/git/code-worktrees.test.ts` 用临时仓库、假 Agent 和方案处理者验证 |
| 41 | 改代码、提交 | 仓库空间出现当天的“代码活动”材料（提交、未提交改动），简报会提到 | 测试已验 |
| 41a | 开启访客提问；让没登记的同事在项目群里 @ 机器人问“部署文档在哪”，再问“帮我在服务器上执行一下 xx” | 第一条：消息上出现“处理中”表情，机器人用群所在空间的资料回答；第二条：回一句拒绝。“运行”页各有一条“访客”运行，里面能看到把关的判断 | 假 ACP Agent 测试；待你验 |
| 41a-guest-access | 开启访客使用审批。在有审批成员和没有审批成员的群里分别提问，再私聊机器人。修改默认值，分别试留空、批准 15 分钟内 2 次、重复点击、撤权和拒绝 | 群里有审批人时只发一张群卡，否则优先私聊主人，发送失败换人。两框预填 30 分钟、5 次，留空沿用发卡时的设置。批准 15 分钟内 2 次后按原访客档案处理首次提问，15 分钟内还可问 1 次。次数用完、到期、换群或撤权后重新申请。无权或重复点击不生效，拒绝不回答 | 假客户端、假 Agent 测试 |
| 41a-account | 私聊指令排队或生成回答时换登录。访客把关后撤掉开放的空间。给知识库归属任务改账号或限制空间 | 不用新登录读取旧私聊、发回复或建群。访客拿不到旧答案。受限任务不能提交建议，正常全库任务仍能排队 | `test/adapters/channels/lark/lark-job-accounts.test.ts` |
| 41a-guest-spec | 本人在群里绑定访客档案，两位访客分别提问、续聊、发斜杠指令，空闲后再问。生成中收回空间，分别用完人和群的日限额 | 只开放列出的工具、技能和空间。本人和访客会话分开，访客各自续聊。新会话首次回答带声明，权限收回后丢弃旧答案。名单外指令和超额提问直接提示，审计只记群、提问人、档案和运行编号 | `test/adapters/channels/lark/lark-answers.test.ts`、`test/adapters/channels/lark/identity/guest-binding.test.ts`、`test/kernel/agent/guest-profile.test.ts`、`test/kernel/agent/sessions/guest.test.ts` |
| 41a-guest-commands | 保存未声明的程序名。关闭本人登录兜底，分别用访客档案查询、执行写操作和提前申请。换群外成员、无登录成员、本人和有登录的群成员点卡，再试拒绝规则和超时 | 保存报出名单项。名单外、规则或插件拒绝的命令直接失败。名单内只读查询优先用本人登录，其余按档案限定审批人，每条只用批准人登录执行一次。超时提示等待。核对审计归属和运行详情，参数只留哈希 | `test/kernel/agent/commands/guest-commands.test.ts`、`test/kernel/agent/commands/protected-run.test.ts`、`test/kernel/agent/guest-profile.test.ts` |
| 41a-guest-lead | 给 `acct user get` 填 `--site= --json`，试两种传值写法、漏值、名单外参数和 `--json danger user get`。本人登录缺失或过期时，切换自动出借和成员开放范围 | 两种传值写法都通过，后三种拒绝。插件和规则收到原始参数。只读查询只在自动出借且成员开放时借用，审计归成员，运行事件的 `holder` 是该成员。写操作仍用批准人的登录 | `test/kernel/agent/commands/guest-commands.test.ts`、`test/kernel/agent/guest-profile.test.ts` |
| 41a-guest-reads | 给 `acct` 放开 `log`、`user` 两组，排除 `user export`，选“只能查询”。分别跑组里的查询、写操作、判不出性质的调用和 `user --page 2 export`。在表单里从插件给的清单里选组，让插件的 `queries` 报错再打开 | 查询直接跑，其余直接拒绝，不发审批卡。提示词写明范围、排除项和“只能查询”。清单写着用途和条数，出错时说明原因，仍能直接填 | `test/kernel/agent/commands/guest-commands.test.ts`、`test/kernel/agent/credentials/command-queries.test.ts`、`test/web/guest-commands.test.ts` |
| 41a-guest-trial | 选一个已经有结论的群，对访客档案调 `POST /api/lark/guest-trials`，给两个时间点。再让档案跑一条写命令，之后用成员的令牌调一次 | 每步只引用当时已有的消息，第二步接着第一步的会话答。之后才写的页面搜不到也读不到。写命令直接拒绝，群里没有新消息和审批卡。成员收到 403 | `test/adapters/channels/lark/identity/guest-trial.test.ts`、`test/kernel/agent/commands/guest-commands.test.ts` |
| 41a-guest-pair | 给访客档案打开“查数的小助手”，写清查什么，选一个和档案不同的小模型，“一次最多答多久”填 5。用试答跑一个群，再在按群分次的跟进里（回复选直接发）让访客提一个问题 | 过程里两边的动作同时出现，小助手的标着“查数”。群里先有一条“先放查到的数据”，再有答复，答复不重复那些数据。没查到东西时不发第一条。满 5 分钟还没写完就停下，按已经查到的写，写明还缺什么 | `test/kernel/agent/sessions/guest-answer.test.ts`、`test/adapters/channels/lark/identity/guest-trial.test.ts`、`test/loops/situations/guest-follow.test.ts` |
| 41a-guest-follow | 给按群分次的持续跟进选一份访客档案，回复先选“只记不发”。让不是成员的人在群里连发几条，停两分钟；再发一句催促，再改一个编号。然后让成员开口，点交接卡上的按钮；换不是成员的人点，再重复点一次 | 停下以后才答一次；催促不再查；改编号后接着给新的答复。成员开口后只有交接和补充。成员点了按他的权限跑一轮，卡上写明谁点的；不是成员和重复点都只有提示。只记不发时群里什么都没有 | 测试已验（test/loops/situations/guest-follow.test.ts）；待你验 |
| 41a-guest-rules | 访客和成员在项目 A 答疑群里分别 @ 机器人。换群名、加群绑定再试。让本人、成员和访客进群，分别试 `handover: true` 和 `continue`，再由访客追问 | 访客提问只执行 `guest`，群绑定优先。绑定群和近 7 天有访客档案回答的群逐人触发，身份正确。交接材料限最近 20 轮，默认新会话、群回复先确认。群里有 omem 用户时才可接续会话，访客追问仍受限，档案设 `open` 才放行。三类审计均无正文 | `test/adapters/channels/lark/identity/guest-rules.test.ts`、`test/loops/rules/guest/handover.test.ts` |
| 41a-copy | 群绑定项目，成员无权在项目采集。先让成员采到个人空间，再让本人采同一条消息，之后完成附件解析并重放。另试转换期间撤权或移动聊天 | 两份消息各在原空间。附件引用和解析记录只在成员副本可见。失权或聊天移走后不写结果。最后一步失败时不留下材料、引用和整理任务 | 同上 |
| 41a3 | 成员页按邮箱（或只写名字）建一个同事的账号、给一个空间；他在一个你不在、机器人刚被拉进的群里，在话题里只 @ 机器人说“看下群里的问题”（问题是话题第一条，在机器人进群前发的） | 他第一次 @ 时被认出：不走访客，按他的空间回答；你收到“预建的账号已对应到飞书”；`lark_people` 里他只剩一行，带两边的 open_id。机器人先读到话题第一条再回答，回答引用这个群材料里那一行；把关不再判成“不理” | `test/adapters/channels/lark/lark-identity.test.ts`（合并、按邮箱 / user_id / 名字对应、只查一次、上下文、读历史与范围）；2026-11-17；真实飞书待验（群设置不让新成员看历史时应提示转发） |
| 41a3b | 成员页按邮箱建一个同事的账号；他不在机器人应用的通讯录范围里（只因在群里才能 @ 机器人），在你也在的群里 @ 机器人 | 第一次 @ 就被认出，不走访客，命令用他自己的登录；“预建的账号已对应到飞书”写明是按你的飞书读到的同一条消息对上的；`lark_people` 里两边的 open_id 合成一行。没对上的人一天后会再查一次 | `test/adapters/channels/lark/lark-identity.test.ts`（按同一条消息对应、别的群或机器人发的不算、一天后重查）；2026-12-03；线上一位同事账号建好后一直被当访客，原因是机器人对他报 41050 |
| 41a1 | 设置 → 代你回复 → 访客提问，多选两个开放空间，取消其中一个，再刷新；清空全部选择 | 下拉显示空间名称与 ID，可连续多选或取消；保存和刷新保留选择。已失效的空间 ID 仍可取消。私聊说明明确只读所选空间、未选没有资料可查；1440 / 390 宽度无横向溢出 | 浏览器交互、截图及输入法回归；完整检查 915 项通过（英文 Git、无可选解析器环境） |
| 41b | 群里有一条“新消息就静默排查”的规则时，本人 @ 机器人提问 | 机器人直接回答；规则的触发记录里没有这条 | 测试已验；待你验 |
| 41a2 | 访客提问的“你也在群里时”选“把关后由助理回答”；同事在你也在的群里 @ 机器人问一个要查你资料的问题 | 机器人像回答你一样作答（会话里显示是同事问的）；问“帮我执行 xx”仍被拒绝。你不在的群里照常受限回答 | 把关部分测试已验；待你验 |
| 41a4 | 你也在的群里，同事 @ 机器人提了要它整理文档的要求；你在群里 @ 同事问“你要的是哪种口径”，同事 @ 机器人回答 | 机器人照同事说的做并 @ 他说明，不再给你发确认卡片；只有要以你身份改文档时出你的批准（宿主的批准，不是助理另外问）；它读到的群上下文里写的是“@同事 你要的是……”而不是“@_user_1” | 2026-11-17 `test/adapters/channels/lark/lark-answers.test.ts`（采集的群记录写名字）；角色说明待真实模型跑一次 |
| 41a5 | 让助手在群里用 Markdown 交办给群里另一个应用的机器人（`lark_send` 的 `mentions` 填它的名字），正文里提到“@<你的助理名> 回交” | 群里出现一条富文本消息，开头真正 @ 了那个机器人，它收到并回应；正文里“@<你的助理名>”原样保留，没有变成“@你”加“的助理” | 2026-11-17 `test/adapters/channels/lark/lark-people.test.ts`；真实群里待验 |
| 41a7 | 交办编码时编码 Agent 有提问、助手直接答了没话说（`stay_quiet`），设置里思考气泡选“全部运行” | 群里或话题里不留下转圈的气泡：这类交办后的一轮结束有话说才整段出现；以前已发出的气泡先结束再撤回 | 2026-12-04 `test/adapters/channels/lark/cards/lark-cot.test.ts`，真机待验 |
| 41a8 | 一轮回答正在出气泡时重启 omem | 运行还在继续（Agent 宿主接回或重新排队）时，过程接着写进原来那个气泡，开头一行“omem 重启了，接着处理”，不显示任务失败，做完照常结束；重启期间已做完的按做完结束，失败或取消的标失败；找不到运行的才标成中断结束 | 2026-12-04 `test/adapters/channels/lark/cards/lark-cot.test.ts`；2026-12-14 改为接着写，同一测试，真机待验 |
| 41a9 | 交办编码做完后让助手推送；另交一次别人分支的只读评审 | 编码卡片标题是“编码 · 做的事”，推送后首行变成“已推送到 \`分支\`（提交号）”；检查只一行“检查通过，用时… · 改了 N 个文件，+x −y”，不贴命令；运行和交办标识在页脚；评审卡片标题是“分支评审 · …”，结束时写“评审完成：意见给作者”，没有“编码说明”和英文结论 | 2026-12-04 `test/adapters/channels/lark/cards/lark-code-progress.test.ts`，`node scripts/card-preview.ts` 看过 |
| 41a10 | 主助手把几件事并行分给几个 Agent（多 Agent 工作的话题） | 话题里的“进度 ·”卡片按事情列出“埋点统计 · 完成”这样的行，不再是“第 N 轮 assistant”；被重启打断的写“被服务重启打断”，不说“失败了，说明在下面” | 2026-12-04 `test/context/work/agent-work-progress.test.ts`，真机待验 |
| 41a11 | 交办里编码 Agent 把几项分给编码助手，其中一个助手只写了计划、问“是否按这个规划执行” | 宿主让它在同一会话里接着做，这几项在这一轮做完提交，不留到下一轮；评审换模型复看时不选本人停用的后端 | 2026-12-04 `test/loops/coding/code-loop.test.ts`，真机待验 |
| 41a6 | 同事在你也在的群里请助手补一篇他的飞书文档（你没有这篇的权限）；同事点开助手发的授权链接并同意，再叫它一次；过几天他再请助手改另一篇 | 第一次助手不让同事给你开权限，而是在回复里给他一个授权链接（只有他能完成）；同意后机器人出现在文档协作者里（可编辑），由机器人改，不出你的批准卡；第二篇不用再授权；文档里没有 `src:` 和分享链接，引用的飞书文档是原链接；你自己要改别人的文档时仍是你的身份、要你批准，批准卡下面不再有“之前读到的 block id 可能已失效”这类给 Agent 的话 | 2026-11-17 `test/adapters/channels/lark/docs/lark-wiki.test.ts`；真实文档待验 |
| 41a7 | 让 lark-cli 的个人登录失效（或等它过期），等一两分钟 | 飞书里收到一条“lark-cli 的登录失效了”和授权链接，只一条（免打扰时段不发，过了再发）；确认后收到“飞书授权已完成”，采集和私聊指令恢复；没确认的话，只有采集在失败时 6 小时后才再发，规则或助手的运行用到本人身份时离上一条半小时就再发一条；运行里看到的错误写明链接发了没有、几点前有效或几点后会重发 | 2026-11-17 `test/adapters/channels/lark/lark-relogin.test.ts`；常驻服务器上待验 |
| 41a8 | 运行页“触发人”选一个既 @ 过助手、又找过你的同事；再在“触发方式”里分别选“找助手”“有人找你” | 他只有一项，提示里写着两种方式各几次；两种方式分开筛得出来 | 2026-11-17 `test/kernel/runs/run-trigger.test.ts`；页面待看 |
| 41a9 | 在飞书群里 @ 助手：“把 @小王 加成用户，<某空间> 可写” | 助手回复已登记（带邮箱，读不到时说只能飞书登录）；设置 → 成员里出现小王，那个空间是可写；小王用飞书登录直接进来；同事说同样的话时助手不加 | 2026-11-17 `test/kernel/identity/add-users.test.ts`；真实群里待验 |
| 41a10 | 本人不在的值班群里，同事拉机器人进去 @ 它问问题；本人在的群里同事 @ 助手让它替他做件事 | 机器人照常回答；事项页不出现这两件事（运行里能看到 upsert_item 被拒的原因）；本人在的群里有人给本人派活照常建事项 | 2026-11-17 `test/context/items/items-owner.test.ts`；常驻服务器待观察一天 |
| 41a10b | 免打扰时建三张工作线提议，在网页回答一张、撤回一张，同时触发审批和当轮提问 | 审批和当轮提问立即到飞书；早上只补发剩下的一张，再跑心跳不重复 | `test/adapters/channels/lark/cards/lark-asks-delivery.test.ts` |
| 41a3 | 在飞书里打开一篇没在任何群里发过的文档，等一次采集（或“立即采集”） | 它出现在采集空间的材料里并被整理；再次打开不会重复读 | 模拟 lark-cli 测试；待你验 |
| 41a4 | “运行”页类型筛选选“巡检”和某个 Agent 档案 | 只列出这两类；巡检里调用了 `stay_quiet` 的不显示，勾“含无事可报”才显示 | 测试已验 |
| 41a5 | 规则触发的档案在话题里设几次唤醒复查，多数调用 `stay_quiet` | 调用 `stay_quiet` 的那几轮话题里不出现思考气泡、也不出现回复，运行列表默认不显示它们和对应的 `wake` 运行；有结论的那一轮先出现完整的思考气泡、再出现回复 | 气泡部分测试已验，真机待验 |
| 41e | 设置 → 渠道 → 飞书机器人，在“机器人权限与事件”点“检查”；缺什么就点“扫码更新”，到开发者后台发布新版本 | 列出缺的权限和没订阅的事件（收消息、表情、会议邀请为可选）、卡片回调；扫码确认后收到“权限和事件已更新”通知；再检查显示齐全 | 假接口测试；待真机验（应用信息里的订阅字段） |
| 41f | 在飞书里给机器人的一条回答加 👍、给另一条加 👎，再取消 👍；访客也加一个 | Agent 页“飞书里的表情反馈”按档案和按模型各多一条：本人正面 0、负面 1，访客单列；记忆 → 不足出现“回答收到负面表情”；`select value from kv where key='lark_reaction_samples'` 有原始事件 | 假客户端测试；待真机验（事件字段） |
| 41c-search | 模拟飞书按发送者搜索时返回空结果。单聊前三页分别是别人发的指令、发送者不明的指令和本人发给机器人的指令，第四页是本人发给别人的 `/ai拉群`。连续轮询两次 | 只为第四页的指令创建一次运行 | `test/adapters/channels/lark/lark-job-accounts.test.ts` |
| 41c-delay | 从旧版记录的上次轮询时间接着查，模拟本人发的指令 5 分钟后才搜得到 | 首次沿用旧版的查询范围，搜到后只处理一次。持续轮询最多回看 15 分钟 | `test/adapters/channels/lark/lark-job-accounts.test.ts` |
| 41c | 开启私聊指令；别人私聊你一个问题后，你回 `/ai` | 一分钟左右，私聊里出现一条以你的身份发出的回复，结尾“（此消息由 AI 代发）”；`/ai 总结一下` 的结果发给你，不发给对方 | 模拟 lark-cli 测试；待你验 |
| 41d | 在私聊里发 `/ai拉群 排查登录问题` | 出现一个叫“排查登录问题”的群，成员是你、对方和机器人；机器人先说明来由，再根据私聊回答。中途发过进度时，最终回答替换原卡，群里没有残留的“处理中”；之后在群里 @ 它接着聊 | 模拟 lark-cli 和假客户端测试；待你验（lark-cli 要有建群权限） |

### Pair 清单检查：实际模型验收

自动化只运行假 ACP。准备项目 A 的新旧退款规则，发 `/pair 检查 先发后补`，提问包含退款天数、人工处理条件与逐条出处。打开主轮下的 `pair-check`，核对它读了关键原文、交齐五项；有 must 时只起一次 `pair-followup`，逐条采纳或说明理由，改变才发更正或补充。

切到 `/pair 检查 先拦` 重问，检查“在复核”与最终完整回答；用 `/pair 稳` 核对帮查晚到提醒与检查合成一次补答。再试短回答、等待上限和 `/stop`，核对原回答保留与子运行停止；最后 `/pair 关`。

用本人和成员身份查看 `/api/insights/pairing`，核对 `checks` 的通过率、清单分布、must 占比、改答、等待与缺报，成员应被拒绝。

网页的设置卡、复核小字和统计展示待接，字段见 `docs/v2/loops/pairing.md`；当前提问没有可靠类型绑定，按类型自动开暂缓。

### Pair 双答：实际模型验收

自动化使用假 ACP，没有跑真实模型。准备项目 A 的退款现行规则和旧规则，主答选一家的模型，在助手设置接口打开 `pairing.double.enabled`，第二答指定另一家的模型或 AI 组。

1. 发 `/pair 双答 退款要多久，哪些订单要人工处理？请给出处`。核对第二答和主答互相看不到回答；只收到一份完整最终回答，分歧处写出两边依据及核对结果。
2. 发 `/pair 双答`，查 `/pair` 显示待用。下一问双答，再下一问恢复普通回答；用 `/pair 双答 关` 取消后也恢复普通回答。
3. 看主轮的第二答和合成子运行。第二答只读，合成调用 `pair_merge`；分别让第二答失败和合成失败，核对回退小字与第二答保留；等待时 `/stop` 停掉全部。
4. 本人查 `/api/insights/pairing` 的 doubles，核对摘要、回退原因、等待、第二答和合成用量及缺报；成员访问返回 403。

网页要呈现的设置、小字、子运行和数据块字段见 `docs/v2/loops/pairing.md`。评测的双答还需冻结材料、独立录像和预算适配。

### Pair 盯着：实际模型验收

1. 在本人可读的项目 A 空间准备退款规则和旧案例，发 `/pair 盯着`，交一项需要持续查资料的问题。连续四次通过 `omem_call` 调同一工具、使用相同参数，核对工具数记四次，并产生实际工具连续重复四次的信号。达到时间或工具数门槛后，从父轮打开 `pair-watch`；核对进展快照、宿主信号、前次结论和 `pair_look`。
2. 第一次看结束后继续检索、打开原文并更新计划；间隔未到不再起看，到上次起看加 `everyMinutes` 时再起一次。正常结论只记运行。具体建议在工作轮下次工具返回或支持的即时 steering 中送达，`delivered_at` 随确认回填；连续几次看，检查建议最多两条自动建议且中间另看一次。
3. 经设置接口保存 custom 与 `watch.askOwner: true`。出现方向选择时，核对网页与飞书私聊通知；分别选继续、照建议改、停下。无选择时原工作继续，回答完成后的旧按钮失效。

   看运行先结束、后端不支持即时 steering 时，选照建议改。主轮下一次工具调用前，核对 `pair_looks.state` 与 `GET /api/runs/:id` 的 `output.pairing.look.state` 都是 queued，`delivered_at` 都为空。工具返回后两处都是 delivered，送达时间相同。

4. 查看 `/api/insights/pairing` 的 looks，核对实际运行数、结论、建议、本人选择与缺报；成员访问返回 403。运行中问“进展怎么样”，核对前台材料带最近一次 Pair 结论。
5. 名额或额度不足时看跳过原因；用 `/pair 盯着 关`、`/pair 关` 和固定预设关闭。短问、成员未授权渠道、编码与课题都不起看。

自动化使用假 ACP 与注入时钟，覆盖第一次看后继续产生工具和计划事件、下一次定时仍在将来；时钟会识别同一时间反复重排的回调。`test/loops/chat/pair/pair-watch.test.ts` 还覆盖看结束后本人选择照建议改：禁用即时 steering，工具调用前后表与子运行摘要同步为 queued、delivered，并核对建议随工具结果送达。`test/loops/chat/pair/pair-watch-signals.test.ts` 覆盖包装调用的 ACP/宿主先后顺序、完成更新和参数晚到，四次调用只记四次并产生重复信号；投影无查库或计时器，不保留参数原值。

真实模型判断、真实飞书呈现待验。网页要接的字段见 `docs/v2/loops/pairing.md`。

## 八、多人与规模

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 34 | `omem user add 小王 --id wang --lark ou_xxx --space team`，小王私聊机器人 | 他的会话进 personal-wang 空间，只能看到自己和 team 空间；/whoami 显示可访问空间；事项和偏好各归各的 | 测试已验 |
| 35 | `omem user token wang`，用这个令牌调 API | 只能提问、看自己的会话/事项、在可访问空间里检索 | 测试已验 |
| 36 | `node scripts/bench-scale.ts <语料> --copies 10` | 17 万片段：全文 p50 约 40～60 ms，向量全空间 p50 约 0.4 s，常驻约 0.4GB | 云端已测（evaluation.md） |

## 飞书会话分类（2026-10-18）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| L1 | 采集范围设为“所有有新消息的会话”，立即采集，再看 设置 → 采集 → 消息采集 | 每个会话标出单聊 / 机器人单聊 / 群聊 / 话题群和免打扰；omem 机器人自己的私聊不出现；显示全部会话的总数（不再截到 500 个），订阅的会话在同一列表里打开着开关、带它的空间，订阅了还没读到的标“还没采集”；开关订阅、改空间、改处理方式后行内立即更新 | 待验（2026-11-18 本机用 1200 个虚构会话看过 1440 / 390 宽度、虚拟滚动和三种修改） |
| L2 | 只是旁观的大群有新消息 | 保存可检索，但不触发整理；你在群里发言或被 @ 后那一批才整理 | 待验 |
| L3 | 机器人单聊（审批、工单助手）有新消息 | 只保存，不整理 | 待验 |
| L4 | 把某个群改成“保存并整理”或“不采集” | 下次采集按新设置处理；对助理说“这个群以后只存不整理”也能改 | 待验 |

## 飞书消息显示与历史（2026-10-18）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| L5 | 在某个群里引用回复一条消息，等下一次采集后打开该群的材料 | 聊天视图里回复上方显示被引用的人和原话，点击跳到那条；原文行号视图里该行带“↩ 回复 X「…」” | 待验 |
| L6 | 群里发图片、文件、多行文字、Markdown 和卡片消息 | 图片直接显示，文件可点开，换行保留，卡片带标题框 | 待验 |
| L7 | 材料页对某个群点“回溯历史”，填 90 | 之后几次采集出现“群名（YYYY-MM 历史）”材料，按月存放，可检索；实时材料的行号不变 | 待验 |
| L8 | 打开一个几千行的聊天或代码材料，从引用跳到中间某行 | 打开很快，滚动顺畅，目标消息或行高亮并居中 | 待验 |
| L9 | 机器人所在、也被本人采集的群里发几条消息，等下一次采集 | 群材料里每条消息只有一行；聊天视图点开每条都能定位到它那一行 | 待验 |
| L10 | `omem lark backfill --name 某群名片段 --days 0`，几次采集后 `omem lark fill-files --name 同一片段` | 这些群出现按月的历史材料；早先缺的图片和附件补齐（读不到的计数并通知），材料页直接显示 | 待验 |

## 飞书文档材料（2026-10-18）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| D1 | 在常驻机器上 `omem peer call <它> lark-doc-raw '{"action":"media","token":"<文档里一张图的 token>"}'` | 返回里 `files` 有一个带扩展名的文件；`action: "csv"` 读一个内嵌表格返回 CSV 文本 | 待验 |
| D1b | `omem peer call <它> lark-doc-import '{"url":"<一篇有图和画板的文档>"}'` | `media.failed` 为 0，`remaining` 为空；打开该材料图片正常 | 待验 |
| D2 | `omem peer call <它> lark-docs-refresh '{}'`（`lark-docs-status` 看进度），完成通知出来后打开一篇有图的飞书文档材料 | 图片、画板显示正常（不需要登录飞书），视频可播放，超过 100 MB 的视频显示为“在飞书中查看”的链接；内嵌表格显示为表格 | 待验 |
| D3 | 打开一篇链接了其他飞书文档的材料，并查看本人读取失败的通知 | 已采集的链接打开本地材料。无权限的保留飞书链接。通知的「打开链接」进入父文档的飞书原文，各失败条目打开各自的飞书原文。通知正文没有终端命令 | `test/adapters/channels/lark/docs/lark-docs.test.ts` |
| D4 | 在飞书里申请到其中一篇的权限，`omem lark docs-missing --retry`（或等 6 小时内的下一次采集） | 那篇被读进来并整理；父文档里的那条链接换成本地材料，父文档没有被重新整理 | 待验 |

| D5 | 一天里几篇文档各有没权限读的链接，另有一篇只是网络失败 | 飞书里当天只有一条“有 N 篇链接的飞书文档没有权限读”（在通知时点和别的进展一起来，后来发现的并进同一条）；每篇父文档各自的“读不到”和网络失败的那篇只在网页通知里；`omem lark docs-missing` 看到重试次数，3 次后变成“已放弃”，不再通知；`--ignore all` 后立即不再重试 | `test/adapters/channels/lark/docs/lark-docs.test.ts`；待真机 |
| D6 | 重新读取进行中重启服务（`omem peer call <它> restart`） | 启动后日志出现“继续重新读取飞书文档”，`lark-docs-status` 进度接着走，不从头开始 | 待验 |
| D7 | `omem peer call <它> lark-docs-check '{"force":true}'`，再改一篇飞书文档后过一天 | 第一次给所有文档记下最后修改时间，只重读改过的；之后每天只查到期的 | 待验 |
| D7a | 本人和成员在同一空间导入两篇指向同一受限链接的文档，再断开成员连接并重试。加入一条读取人不明的记录后再查 | 本人只收到自己的失败通知。成员连接断开时暂停，恢复后用成员的连接重试。读取人不明的记录保留，重试时跳过 | `test/adapters/channels/lark/docs/lark-docs.test.ts` |
| D7b | 检查成员采集的飞书文档有没有更新，并手动重新读取材料 | 查修改时间和重读都用采集者的连接。连不上时跳过该成员的材料 | `test/adapters/channels/lark/docs/lark-docs.test.ts` |
| D8 | 设置 → 定时任务，把简报改成每周一、三、五 08:45 | 不用写 cron；显示“每周一、三、五 08:45”和接下来几次时间；自定义表达式写错时提示无效且不保存 | 待验 |

## 飞书里的人（2026-10-19）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| P1 | `omem peer call <它> lark-bot-permissions '{}'`，打开返回的链接申请 | 列出缺的权限（至少有 contact:user.id:readonly）；申请通过后再查为空 | 待验 |
| P2 | 打开一个有审批卡片或 @ 别人的群聊材料 | 被 @ 的人显示为“@名字 邮箱”，看不到 ou_ 开头的 id；检索 ou_ 开头的 id 搜不到 | 待验 |
| P3 | 在飞书私聊机器人：“在项目 A 群里 @小王 问一下发布清单好了没” | 群里收到的消息真的 @ 到小王（他收到提醒）；重名时助理会问是哪一位（附邮箱） | 待验 |

## 多台设备（2026-10-18）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| P1 | 常驻那台 `omem peer invite`，另一台 `omem peer add <码>` | 自动挑出能连上的地址，提示配对成功并显示对方版本；`omem peer list` 能看到 | 通过 |
| P1a | 两台设备配对时记录转发字节，试用错的公钥、过期和重复的配对码，再把配对文件交给不同私钥的设备 | 看不到配对码、凭据、请求路径或正文。身份不符、过期、重复使用及单独拿到标识都不能访问。旧配对升级后保留接活设置，旧令牌单独使用无效 | 2026-12-29 自动回归 |
| P1b | 配对后让笔记本断网、换网或休眠再回来 | 直接 `omem diag <它>` 可用，不用重新配对 | 待验 |
| P2 | 只能经中间机器访问的那台：中间机器先配对它，再在自己机器上 `omem peer add <码> --via <中间机器>` | `omem diag <它>` 返回它的状态 | 通过 |
| P3 | `omem peer call <它> lark-raw '{"command":"+chat-messages-list","chat_id":"oc_…"}'` | 返回 lark-cli 原始 JSON；发送类命令不在清单里（看单聊加 `"types":"p2p,group"`） | 通过 |
| P4 | `omem peer call <它> update` | 拉代码、装依赖、构建后服务自动重启，`omem diag` 显示新版本 | 待验 |
| P4-reset | 在一台配对设备的检出所跟的仓库里改写历史并强推（如 `git filter-repo --replace-text`），再 `omem peer call <它> update`；卡片上先点“先不动”，再调一次后点“重置到 origin/main 并更新” | 第一次返回“已发卡片请本人确认”，本人收到卡片，写着有多少提交在 origin 上有改写后的副本、列出只在本地的提交；点“先不动”检出不变；点重置后检出等于 origin/main，原 HEAD 在 `refs/omem/before-reset/<时间>`，接着更新并重启；检出有未提交改动或卡片发出后 HEAD 变了时卡片结果写“没有重置”及原因 | 测试通过（`test/kernel/peers/deploy-reset.test.ts`），真实设备待验 |
| P4a | `omem peer call <它> agents '{}'`、`search '{"query":"<一个真实问题>"}'`、`prompt '{"space":"personal"}'`、`ide '{}'`（经中间机器同样可用） | `agents` 列出各后端的 `installed`、`adapter.version`（codex-acp 版本）、模型和 `cachedProbe`；`search` 返回带材料 id、uri、空间、分数的命中；`prompt` 返回 `system` 和 `parts`，里面没有令牌；`ide` 返回服务端版本、扩展与语言包（`minorsBehindServer`）、界面按键翻译了多少（`interfaceStrings`）、omem 插件是否最新、可沿用的设置与扩展（只有名字、版本、数量）、语言 / 终端设置和日志，没有连接令牌；参数不合法（`limit` 超过 30、同时给 `role` 和 `agent`）被拒绝 | 2026-10-30 自动回归；真实设备待验 |

| P4a | `omem peer call <它> agents '{}'`、`search '{"query":"<一个真实问题>"}'`、`prompt '{"space":"personal"}'`、`ide '{}'`（经中间机器同样可用） | `agents` 列出各后端的 `installed`、`adapter.version`（codex-acp 版本）、模型和 `cachedProbe`；`search` 返回带材料 id、uri、空间、分数的命中；`prompt` 返回 `system` 和 `parts`，里面没有令牌；`ide` 返回服务端版本、扩展与语言包（`minorsBehindServer`）、语言 / 终端设置和日志，没有连接令牌；参数不合法（`limit` 超过 30、同时给 `role` 和 `agent`）被拒绝 | 2026-10-30 自动回归；真实设备待验 |
| P4b | 本机 `omem tool --peer <它>` 列工具、`omem tool --peer <它> search query=<一个真实问题>`、`omem tool --peer <它> --session 验收 remember '{"kind":"fact","content":"…"}'`，再 `omem tool --peer <它> lark_send text=x`；`omem mcp --peer <它>` 配给 Claude Code，问它整理一个空间的记忆（经中间机器同样可用，中间机器不用更新） | 列表里有 `search`、`remember`、`omem_call`，没有 `lark_send`、`notify`、`delegate_code`、`run_agent`；读和写成功；写入的记忆在网页上显示来源档案 `peer:<本机名>`；`lark_send` 报“不对设备的外部 Agent 开放”；它那台的运行页有一条“设备 <本机名> 的外部 Agent（验收）”，运行详情里能看到每次调用和 `tool-write`，闲置 15 分钟后变为完成；`--spaces` 限定后读写其他空间被拒 | 2026-10-30 自动回归；真实设备待验 |
| P4b1 | 两台临时服务之间只共享空间 A，单独开放主助手。让对端请教主助手，分别读 A 和未共享空间 B 的材料 | A 能读，B 被拒绝。运行的发起人、受益人和身份都是对端服务账号，使用接收方提供的模型。并发请教各读自己的范围。取答前撤销授权、换空间或将 A 改为仅本机，旧请求返回 404 |
| P4c | 本机 `omem tool --peer <它> --model <模型> review_branch '{"repo_spaces":["<仓库空间>"],"branch":"<分支>"}'`，等一两分钟后 `review_task run_id=<运行>`，按说明读改动、`submit_change_points`、逐项 `submit_review` | 它那台的运行列表出现分支评审，停在“等外部 Agent 评审”，期间它的后端没有新会话；`review_task` 列出需求、各评审项的说明和索引空间，`part=diff` 能分页；别的设备取材料被拒；最后一项交上后出现“评审：…”运行并很快结束，本人收到结论通知，评审页每项显示 `peer:<本机名>` 和模型，“变更”视图有拆分 | 2026-10-31 自动回归；真实设备待验 |
| P5 | `omem peer pull <它>`；两边各有同一聊天的新消息，并有评审问题、标注、归档和质量记录 | 业务表合并、整数编号不冲突，聊天保留双方消息，记忆 / Wiki / 标注引用和聊天行号仍指向对应内容；重复拉取不重复新增 | 2026-10-27 自动回归；跨真实设备待验 |
| P5a | 远端关联一个有分支、暂存 / 未暂存改动、未跟踪文件和已检出子模块的仓库，再拉取；本地已有仓库各试干净和有改动两种情况 | 新仓库可离线恢复并关联空间；已有仓库只做干净的同分支快进，本机改动保留，远端分支与工作区副本可读；忽略的未跟踪文件、hooks 和凭据配置不传 | 2026-10-27 自动回归；跨真实设备待验 |
| P5b | 远端有编码 worktree、补丁和评审；先 `--dry-run` 再拉取 | 预览不改本机数据和仓库；拉取后工作区与补丁可读，运行路径换成本机副本，评审问题及合并关系正确 | 2026-10-27 自动回归 |
| P5c | 对本机缺失的附件和正文图片，经 SSH、直连和中转拉取。停服后试 `--overwrite` 和损坏的仓库快照 | 原件和正文图片都在。覆盖前保留原数据和本机配置，恢复失败时回滚 | `pull-complete.test.ts`、`peers.test.ts`、`peer-back.test.ts`。2026-12-29 构建产物经本机模拟 SSH，在 Node 22 导出 128 MiB 文件，预览跳过文件，正式拉取校验通过 |
| P5d | 远端有启用的任务规则、定时任务和排队中的运行，本机也在执行任务 | 新导入的任务规则与定时任务停用，远端排队任务取消，本机任务不取消、不被远端进程配置覆盖；覆盖后同样不自动执行远端任务 | 2026-10-27 自动回归 |
| P5e | 查看 `omem --help`、`omem peer --help` 和 `omem peer pull --help` | 拉取入口只出现在 peer 下，三个原有参数均可用；旧顶层 pull 命令拒绝执行 | 2026-10-27 CLI 实测 |
| P5f | 运行 `omem peer pull <设备>`，只勾附件，目录填新路径。再用 `--only "" --dry-run`。对方升级前后各试一次 | 新目录只有数据库和缺的附件。第二次只拉数据库。旧版协议或旧配对会提示升级并停下，不下载明文。`--overwrite` 与 `--only` 同用被拒 | `test/kernel/peers/peers.test.ts`、`pull-resume.test.ts`、`peer-retry.test.ts` |
| P5g | 生成大文件快照时查看两端缓存，换另一台同账号设备取同一编号，再试调换密文块、破坏标签、去掉最后一块 | 只开放写完的密文块。发送端没有明文数据库和归档，另一台设备不能读或删。接收端校验失败时停止导入并清理缓存 | `test/kernel/peers/secure/blocks.test.ts`、`pull-snapshot-abort.test.ts`、`pull-resume.test.ts` |
| P5h | 在浏览器没有 `crypto.subtle` 的 HTTP 地址打开网页版 VS Code，再经 `omem peer open` 访问 | 工作台打开，WebSocket 有数据，设备认证不依赖浏览器 Web Crypto。要求安全上下文的扩展另用 HTTPS 或回环地址 | 2026-12-29 本机 Chromium 和真实工作台实测。`test/adapters/remote/ide-web.test.ts` 覆盖中转，`vscode/test/suite.cjs` 在桌面扩展宿主验证加密配对经本机服务转发 |
| P10 | 设置 → 设备生成配对码，在另一端粘贴添加。用签发端刷新配对授权，撤销后再到接收端检查并拉取 | 两端显示已加密，配对邀请只用一次。撤销后显示连不上，再次拉取被拒 | 2026-12-29 本机两个 HTTP 页面实测，Chromium 1440 和 390 宽度，浏览器无 `crypto.subtle` |
| P11 | 设置 → 设备，在常驻服务器下打开它的一个 Agent；设置 → 后端与模型 → 默认 AI 与档位，把助手的后端换成它，问一个本机库里才有的问题 | 回答引用本机的材料，本机运行页有工具调用；常驻服务器 `peer-acp/<本机名>` 下有会话目录，它的运行页没有这次运行；移除设备后助手回到默认后端 | 待验 |
| P12 | 本机服务不设令牌，在浏览器里打开一个别的网站，控制台 `fetch("http://127.0.0.1:4317/api/me")`；再用一个指向 127.0.0.1 的域名打开 `http://<域名>:4317` | 都被拒绝（401），本机直接打开 omem 正常 | 待验 |
| P9 | 在笔记本上 `omem peer open <经中间机器的设备>` | 浏览器打开它的网页，能看材料、记忆、运行，实时更新正常 | 待验 |
| P7 | 在三个系统上分别 `omem service enable`，重启电脑（Linux 服务器直接重启，不登录） | 登录后（Linux 开机后）服务自动在运行，`omem service status` 显示“开机自启：已设置”；`omem service disable` 后不再自启 | 待验 |
| P8 | 源码仓库里 `osdk run upgrade --restart` | 拉代码、装依赖、构建、链接全局 omem，后台服务重启到新版本 | 待验 |
| P6 | 常驻那台设 `"host": "0.0.0.0"` 但不配 `token`，从另一台浏览器直接打开 | 页面提示填写令牌；用 `omem link` 打印的链接打开后正常使用，图片能显示；本机打开不要令牌 | 待验 |

## 已知限制

- 扫描版 PDF 没有 OCR（图片材料由 Agent 看图补文字）。
- 跨文件调用：TS/JS/Vue/Python 按导入，Go/Rust/Java/Kotlin/Swift 按包与模块解析，C/C++/C#/PHP/Ruby/Scala/Dart/Lua/Zig/Elixir/OCaml/ReScript/Solidity/Bash/Elisp 按导入提示 + 唯一同名定义解析；对变量调用方法、动态派发、依赖注入，以及 Haskell/Erlang/Elm 等未接入 tree-sitter 的语言仍是名称级候选。
- 多人只到“留口子”：用户、身份、空间成员、令牌；不做多租户隔离。
- 除 Claude Code、OpenCode 外的 ACP Agent 只验证了握手，登录后的实际表现待你验。
- LongMemEval 跨会话计数题小样本由 1/3 提升到 5/6（见 evaluation.md），样本很小。

## 相关空间（2026-10-18）

| # | 操作 | 期望 | 结果 |
| --- | --- | --- | --- |
| R1 | 两个仓库空间，前端调用后端接口；设置 → 空间 → 前端 → 相关空间里加上后端，写一句关系 | 两边的空间卡片都显示“相关：…” | 通过（虚构仓库 + Claude Code） |
| R2 | 在前端空间的会话里问“下单接口超时多久、失败怎么重试” | 助理直接查到后端空间的代码或文档并引用，说明出自后端空间；不用你说“去后端查” | 通过（虚构仓库 + Claude Code） |
| R3 | 前端仓库有新提交，自动整理时涉及后端接口 | 整理运行读了后端空间的材料；新记忆、事项只写在前端空间；后端已有的结论不重复记 | 通过（虚构仓库 + Claude Code） |
| R3b | 事项已经交办过仓库 A；做这件事时让助手在另一个仓库 B（如联调用的工具）修个问题，带上这个事项 | 助手的回复说事项只作背景；交办页写“为事项：…”，不显示事项流程里等你的段，“需求点”标签为空；评审结束后需求页上这件事的需求点“最近一次评审”仍是仓库 A 的那次 | 自动测试通过，真实模型待验 |
| R4 | 两个空间各记了一条说同一件事的记忆，等记忆复核 | 复核任务里列出“相关空间里相近的”，重复的被撤回、冲突的在说明里指出 | 待验 |
| R5 | 一个仓库的 package.json 依赖另一个仓库发布的包（或两边的记忆互相引用材料），开启定期整理后手动跑一次 | 整理报告里关联了这两个空间并写了关系；在设置里移除后，下次整理不再加回 | 通过（虚构仓库 + Claude Code） |
| R6 | 在仓库目录里配 `omem mcp` 给 Claude Code，问一个牵涉相关仓库的问题 | 默认检索就落在该仓库空间和它的相关空间 | 待验 |
| R7 | 把已有业务挂到上级，再建下一级，尝试把上级移到自己的下级 | 可移出和换上级，禁止成环。默认检索包含可读的上下级，兄弟空间、权限和仓库交办各自独立 | 通过（空间回归和演示库） |
| R8 | 在知识库目录预览拆分，增添材料后确认，再重新预览并拆分 | 旧预览失效。只移动本空间这支目录的可移动原文，手动归属、单独分配的下级和其他目录不动。新文档按新归属采集。拆分后编辑空间说明、写栏目、改页和改问法，逐次检查只提交本次文件，其他草稿的暂存版本和手改均保留 | 通过（目录归属回归和演示库） |

## 对话接入空间与仓库（2026-10-15）

- 主助手创建一个项目空间；重复请求复用空间，冲突配置报错。
- 给出本地 Git 仓库路径：导入可检索代码，返回仓库空间 id；重复路径、子目录和符号链接复用同一仓库空间。
- 给出 HTTP(S)/SSH Git 链接：克隆到 omem 数据目录 repos/ 后关联；重复链接复用目录，失败不创建空间。私有仓库无权限时提示检查本机凭据。
- 将仓库关联到已有项目空间：保留该空间里的文档、笔记和聊天；同步只移除已删除的仓库文件。不同仓库不可覆盖原关联。
- 设置 → 空间：仓库空间切换“仓库目录检出的分支”，目录里有没提交的改动时拒绝；切换后新的交办从这条分支切出。空的空间可以删除，有内容的“删除空间”不可点、悬停说明还有什么；个人空间没有这个按钮（`test/kernel/identity/spaces.test.ts`）。
- 合并业务空间（`test/app/space-merge.test.ts`）。主人先预演再执行，核对各表行数。页面重名或原空间有运行时拒绝。中断后重试，材料只移动一次，旧链接按目标空间权限打开，知识库接着原进度读。
- 合并带数据口径的空间（`test/app/space-merge-definitions.test.ts`）。合并后口径能打开、能改、能再合并一次，正文里的链接改到新空间，别的空间引用它的口径也能打开。中途失败时文件和归属都在原处。两边有同名口径时打开的是目标那份，被并掉的正文和旁边的文件都找得到。
- 两台设备各有一份口径时拉取和整份恢复（`test/kernel/peers/entries/definitions.test.ts`）。拉完能打开、能改，依据换成本机的编号。两边都改过时用较新的一版，另一份在旁边。没同步的手改不动。本机彻底删掉的，对方再传来也不带回正文。对方彻底删掉时，没同步的手改一起收起来，对方反悔后两边都原样回来。
- 归属丢了，或者文件没跟着空间搬走时，用 `omem wiki definitions project-a` 预检再应用，两种情况都能修好。正文和索引对不上的只列出来（`test/context/wiki/records/definition.test.ts`）。
- 没有远端的仓库（比如新建的空仓库）确认交办：工作分支能快进时合进它切出来的分支（仓库目录检出着 main 就在那里快进，文件跟着变）；main 上有交办之外的提交时不合，确认说明里写清改动留在哪条分支（`test/loops/coding/git/code-land-local.test.ts`）。
- 新建空仓库（`connect_repository` 带 `create: true`、`omem space add <名> --init`、设置 → 新建空间勾“新建一个空仓库”）：只给名字时建在数据目录的 repos/<名字>，给绝对路径时那里要不存在或是空目录；仓库在 main 上有一次空提交，建好的仓库空间可以直接交办编码。目录不空、名字带路径、空间 id 已存在、目标空间已关联仓库时报错，不建任何东西（`test/kernel/identity/spaces.test.ts`）。
- 登记后用返回的 id 交办编码；未关联空间的失败提示指向 connect_repository。受限运行或其他用户不能创建空间或操作服务器仓库。
- 在个人空间问仓库问题，主助手显式检索仓库空间；Wiki 可链接 `[[repo-space:slug]]` 并引用跨空间材料。

## 网页接入 Git 仓库（2026-11-05）

- 设置 → 空间，选择“代码仓库”：同一输入框接受目录或 HTTP(S)/SSH Git 地址，无需切换输入方式；目录提示明确为 omem 服务器上的路径。
- 填 Git 地址创建：克隆期间显示等待且不能重复提交；成功后空间关联数据目录 repos/ 下的仓库，并排入目录同步。
- 克隆失败、非法协议、链接带密码或令牌：提示错误，不创建空间，保留表单可重试。缺少 code.delegate 权限时，不发起克隆。
- 同名空间在克隆前报冲突；同一克隆目录已关联空间时不另建。项目空间目录、代码仓库本地目录及留空创建照常可用。
- 验证通过：`test/kernel/identity/http-space-repository.test.ts` 使用临时 Git HTTP 服务，不连接外部账号；浏览器检查 1440 / 390 宽度，等待时禁止重复提交、失败保留输入及重试成功，无横向溢出。`LANGUAGE=C pnpm run check` 通过（147 个文件、875 项测试）；本机默认中文 Git 输出会使既有 `code-git` 的英文错误匹配用例失败。

## 交办轮次查询走索引（2026-11-05）

- 从已有数据库升级：`runs` 加表达式索引 `runs_continue_from`（`json_extract(input, '$.continueFrom')`）和 `runs_parent`（`parent_id`）。编码循环找一次交办的各轮（`id = ? or json_extract(input, '$.continueFrom') = ?`，约 26 处）、找一条链下的运行，都按索引查，不再全表扫描并逐行解析 `input`。
- `test/kernel/runs/runs-index.test.ts` 从上一版数据库迁移，检查编码循环几种查询的查询计划（带 `kind = 'code'`、不带、带表别名、按 `parent_id`），并核对 `lastRound`、`codeChainRounds` 的结果不变。
- `node scripts/bench-scale.ts --code-rounds`：两组相同的合成库（1.1 万条运行，输入 1–2 KB，50 次交办各 4 轮），分别不带 / 带这两个索引；`lastRound` p50 34.5 → 0.048 ms，`codeChainRounds` p50 165.7 → 0.187 ms。常驻服务器上（10,845 条运行）只读放大测量，同类查询每次 6–14 ms。
- 以后新写的查询要用一模一样的表达式 `json_extract(input, '$.continueFrom')`（可以带表别名），否则用不上索引。

## 启动清理临时索引（2026-11-05）

- 从已有数据库升级：为 `symbols.source_id` 和 `source_locations.source_id` 补索引；按材料删除及级联删除走索引查找，不再逐份扫描整表。
- `test/context/sources/source-purge-index.test.ts` 从上一版数据库迁移，检查查询计划，并验证删除一份材料不会删除另一份的符号或采集位置。
- `node scripts/bench-scale.ts --source-purge`：两组相同的合成库（2 万材料、10 万符号、2 万采集位置），分别不带 / 带这两个索引，各清理 300 份材料，耗时 9044.1 / 372.9 ms（约 24.3 倍）；计时不含造数及建索引。
- 常驻服务升级时遇到旧临时工作区积压，补索引后正常启动；HTTP 健康检查与网页静态资源核验通过。未修改界面，不更新截图。
- `LANGUAGE=C pnpm run check` 通过（148 个测试文件、876 项测试、类型检查和构建）。

## 编码进度故障恢复

- 用假 ACP 和本地仓库跑多个修改项：先交连续的已完成项，确认能拿到写明各项验证的推送卡片；确认前不推，确认后只推这一批、产生 `git.pushed`，余项继续。补一项并结束当前会话回合，确认未清空时直接续、不跑仓库全量或阶段评审；清空后分别验证评审计划选全量、点名相关命令、跳过，以及拒绝无关命令、同一提交复用全量通过证据。
- 两组独立的改动应在任务里列出可分派的组和名额；有待做项时同步与继续编码在一个回合。模拟后端中断，应先恢复原会话一次、再选不低档的后端；没有合适候选时停下，换会话或重启时能看见修改项、提交和上次进展。

仅在应用此补丁并由本人安排服务加载新版本后进行；本补丁的验证只使用临时数据库和假飞书客户端，不发送真实测试消息。

1. 用 `read_run` 读取原交办任一轮，确认最新一轮、`codeChain.awaitingUser / waitReason` 和 `codeProgress`。重启恢复会继续尚有重试预算的投递；对从未建成且创建阶段重试耗尽的卡片，首次启动再给一次有限预算，定期轮询不重复续预算。不修改原会话锚点；正常完成且已投递的卡片不会重复发送。
2. 若 `codeProgress.status=failed` 或重试已耗尽，调用 `retry_code_progress({run_id:"原第三轮运行 ID"})`。它只补建/更新同一链的卡片，不启动编码；再次 `read_run` 核对 `sent` 或脱敏失败原因。创建中断会先查询已存在卡片，避免重复。历史那次 API 错误已被旧代码吞掉，无法追溯，不能由补投结果倒推。
3. 本人已明确继续原交办时，调用 `continue_code_run({run_id:"原第三轮运行 ID",task:"修复第三轮独立评审剩余的两项问题，保持已通过部分并重新检查和评审"})`。应返回第 4 轮：`continueFrom` 是首轮、`resumeSessionId` 是第三轮 coderSessionId；仍在原工作区，不重新交办、不复制原功能任务。queued/running 时重复调用应报具体轮次与状态。
4. 核对同一工作话题卡片显示第 4 轮及最终独立评审摘要；若仍要求修改，自动不排第 5 轮，持久等待本人。发起主助手的原会话中有本轮结果记录，供下次消化；不会自动启动可调用编码工具的主助手绕过三轮上限。

自动回归：`test/adapters/channels/lark/cards/lark-code-progress.test.ts` 覆盖创建失败重试、错误脱敏、更新失败重启恢复、缺卡恢复、多轮评审摘要、私聊与已有话题、锚点失效、有限重试与显式恢复、跨 App 租约及创建接受后中断恢复；`test/loops/coding/code-chain.test.ts` 覆盖自动上限、工具手动第 4 轮、原工作区/session 参数及并发去重。真实飞书 API 投递留待应用后的验收，不能把假客户端通过写成真机通过。

收尾异常回归：`test/loops/coding/code-settlement.test.ts` 用临时 SQLite 触发器拒绝交接消息写入，验证真实调度器的成功、失败、取消路径仍保留原终态并发出事件；撤掉故障后可幂等补记。飞书进度回归另覆盖坏历史链不阻断其他链、记账失败不阻断后续事件监听器、最终卡片送达后仍能补记交接、首次启动有限续预算，以及明确撤回或 HTTP 404 后补建卡片。取消时若已产生 approved 评审，仍应展示取消并等待处理，不能误报完成或跳过恢复。权限和限流错误不得清空卡片 ID，也不得补建重复卡片。

## 历史回溯与回读成本（2026-10-21）

- 最近一页全部 ID 已存在，下一页有未采消息：按远端 token 继续；同毫秒的多页消息全部保存，不靠时间减一推进。
- 分页失败、附件失败、缺失/重复 token、缺失 has_more：正文已保存，pending 仍为 true，重启从失败页重试；实际空的最后一页可以完成，oldest 不被伪造为 target。
- 话题根早于授权范围、回复落在范围内：仍发现并逐页保存回复；旧根/嵌套回复不会提前终止话题；仅全部远端分页耗尽后完成。
- 旧纯文本复用消息行，已知 ID 补资源；旧假完成队列保留原目标自动重新核验，正式重排接口不影响其他已排队群。
- 20,000 条无关消息下查询计划仍使用 `lark_messages_chat_cursor` 搜索，不全表扫描，候选每轮最多 20；清理每类标记最多 40 行。
- 卡片资源永久失败：独立任务十次后停止，之后卡片正文编辑仍能保存，不被失败资源永久阻断。

用例：`test/adapters/channels/lark/docs/lark-history.test.ts`；仅假 CLI/SDK，不对真实群测试。

## 空归属消息与恢复整理回归（2026-10-21）

- 预置消息 ID、三项归属全 NULL、材料无该 ID：第一页返回已知 ID/has_more=true/next，补入月材料并填归属且仍 pending；第二页实际消费 next，has_more=false 后才完成；整段重放后 DB 记录与材料行各一次。
- 四十个虚构队列的旧结束请求自动复核后，用正式 set_lark_backfill 的 days=0/files=true/ingest=true 恢复意图；固定窗口/token/phase不变，实际补拉选中群文件，其他39群不被重排，耗尽后有且仅有一个包含此前材料的 ingest 运行。
- 原工作区旧 schema 不支持 chat_ids/files，测试 requestBackfill 共用内部入口；最新 main 兼容树独立测试正式注册工具，两个结果分别报告。
- 附件连续永久失败仍 pending，进度 error 可观察，不生成耗尽证据；删除无调用者的 rebuildArchive，避免重新生成归档行改变引用位置。

## 思考气泡诊断

用 `omem peer call <设备> logs '{"stream":"out","lines":5000}'` 读请求与成功记录，用 `stream: "err"` 读拒绝、清理失败和超时记录；两边搜索 `lark-cot`。这是文本日志，不是 JSON 响应文件。

- 按 `runId` 找本轮，再用 `cotId` / `messageId` 找气泡；`requestSeq` 对应每次请求，`phase` 区分 create、append、finish、complete、cleanup。
- `request` 后应有同序号的 `accepted` 或 `rejected`；`eventTypes` 和 `contentBytes` 按批内事件顺序排列，错误里的 `eventIndex` 可对照该批。接口错误带可用的 `code`、`httpStatus`、`logId`，原始错误正文不写入，避免带回被拒绝的内容。
- 成功收尾应有 `settled`；`settle-timeout` 说明缺少工具完成事件，`disabled` 表示本气泡投递失败及当前群的权限冷却时间（普通超时不冷却），`skipped` 表示后续运行因冷却未创建气泡。日志不含思考正文、工具参数、请求头或完整响应。
- 部署后运行一轮含工具调用的问答，确认最后文字完整、工具停止转圈、气泡正常收起。接口接受事件不等于客户端一定正常展示；若仍隐藏，保留对应运行 ID、气泡 ID、时间及服务端 logId 继续核对。

## 飞书气泡故障与群内 @（2026-10-22）

- 在同一话题里再开一轮，撤回第一条开启任务的 `@`：只停它和它的子任务，机器人不改发“已停止”；只撤回本轮在原会话发出的回复和气泡。撤回先于收消息到达时，不启动任务。见 `lark-answers.test.ts` 和 `recall-outputs.test.ts`。

- 气泡首批上传成功后模拟超时：只撤回异常气泡，不调用 `complete(reason=error)`；运行仍为 running，`read_run` 单列 `thinkingDelivery` 的投递错误，正常结束后仍为 done。下一轮照常尝试气泡。
- 当前群被气泡接口拒绝授权：只冷却该群 30 分钟，其他群不受影响。任务实际失败仍按失败收尾；最终回复的发送失败不反改已完成气泡。
- 气泡正常时不创建兜底卡片；中途失败只创建一张状态卡片。卡片创建、处理中表情延迟到回答结束后才返回时，仍更新最终结果并移除表情；已关闭的排队轮次不再创建展示消息。
- 同一个名字分别存在采集侧邮箱和机器人侧 ID：授权目标群完整分页后唯一匹配才 @，不按姓名合并记录。另一页存在同名人、分页缺 token / 循环或被安全限制截断时拒绝；未授权群在查询成员前拒绝；同时传 chat_id / reply_to 时按被回复消息的真实群校验，不能用另一个允许的群或用户 ID 绕过。
- 已知机器人或人的本应用 open_id 可用于文本与卡片 @；采集侧 open_id 和 app_id 不能直接使用。群成员接口不返回机器人，未在本应用收到的 @ 里出现过的机器人需要先取得可核实的身份。邮箱查询的业务错误码不能误报成应用可用范围问题。

验证使用 `test/adapters/channels/lark/cards/lark-cot.test.ts`、`test/adapters/channels/lark/cards/lark-progress.test.ts`、`test/adapters/channels/lark/lark-people.test.ts` 与假飞书客户端；目标群成员 API 已做只读核对；Codex gpt-6.1-sol / low 在临时库与假飞书客户端上完成两项工具行为抽查：跨应用同名记录下正确 @，以及通过 read_run 区分投递超时和任务仍在运行。本人指定群已做一次机器人 @ 测试：发送成功，消息回读含目标机器人的 mentions；未观察到对方回复，不能据此认定对方会响应机器人发送的 @。真实客户端的气泡撤回仍需部署后验收。

## 机器人发送者名称与规则（2026-10-22）

- 模拟 `sender_type=bot` 的机器人事件及 `sender_type=app` 的读取结果：只读查询必须返回同一群、同一消息的机器人发送者才学习名称，不调用用户通讯录，不把采集侧 ID 写成机器人侧 ID。名称条件与机器人类型条件命中，后续采集同一条卡片不重复触发。
- 首次查询超时或返回别群消息：保留完整 ID，下次重试；成功名称 10 分钟后重新核对。用户通讯录的失败同样不缓存。
- 实时入库保留机器人类型；旧记录被后续采集识别为机器人时修正类型，保留原 sender_id，不被缺少类型的更新降回普通用户。

`test/adapters/channels/lark/lark-sender.test.ts` 使用假客户端验证上述行为。真实卡片按当前已保存规则只做条件判断：修复前不匹配，核实发送者后匹配；未执行规则动作。

## 附件保存与解析分开（2026-10-22）

- XLSX 附件下载成功但转换器失败：原文件可读、消息页继续到远端耗尽，附件解析运行单独失败；修复转换器后重试该运行，从本地文件解析，不重置群游标，不重复排解析任务。成功后原消息同一行出现解析材料引用，并单独安排该材料整理。
- 原视频已保存而封面下载失败：该页继续，补资源扫描不要求封面；原视频缺失仍报告下载失败。富文本原始 JSON 中的媒体与直接图片均识别；同一 key 同时作为正文图片时仍必需。
- 正文中外链图片副本保留为链接，不计入原附件下载；不得因其鉴权失败宣称原群图片漏采。
- 源码与构建入口都能定位同一 Docling 脚本；CSV / DOCX / XLSX / PPTX 不要求 PDF 模型。旧版 DOC / XLS / PPT 缺少 LibreOffice 时明确提示，原文件仍保存。
- 网页运行筛选含“解析附件”，1440 与 390 宽度检查无横向溢出。

`pnpm run check` 通过（284 项测试、类型检查和构建）。`test/adapters/channels/lark/docs/lark-resource-parse.test.ts` 覆盖失败、取消、重试、去重和解析结果关联；保持历史分页与原有附件下载失败测试通过。Docling 2.133.0 实测 CSV（中文、引号内逗号和换行）、DOCX、XLSX、PPTX 及一份实际表格通过，表格非空单元格核对完整；已有离线模型解析单页 PDF 通过，未重下模型。旧版 DOC / XLS / PPT 验证缺少 LibreOffice 的提示，未验证实际转换。Codex gpt-6.1-sol（low）两次隔离抽查通过：正确区分材料与解析状态；使用正式工具直接提交授权回溯，只报告安排回执。1440 / 390 宽度截图与滚动宽度检查通过。

## 飞书知识库、加急与以本人身份写文档（2026-10-23）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| K1 | `omem lark user-permissions`；缺权限时加 `--grant`，在飞书里打开链接确认 | 列出缺的项（读知识库节点、建文档、改文档、知识库建节点和移动）；确认后再查为空，飞书私聊收到“授权已完成” | 待验 |
| K2 | 在飞书私聊机器人发一个当目录用的知识库页面链接（正文里没写子页面链接） | 这篇和往下两层的子页面都成了材料（表格类子页面只留链接），这篇末尾有“知识库子页面”，点开是本地材料；总数不超过 100 | 待验 |
| K3 | 对助理说“把这个知识库按目录全部读进来，每批 50 篇”，再建一条每天 9 点的定时规则让它继续 | `lark_wiki_crawl` 开始，读完 50 篇暂停；设置 → 采集 → 飞书文档显示进度；第二天规则触发后接着读，读完收到一条完成通知；中途重启服务后从原处继续 | 待验 |
| K4 | 对助理说“把这次排查整理成飞书文档” | 文档出现在你的个人文档库根目录，归你所有，不需要批准；回复里有文档链接 | 待验 |
| K5 | 对助理说“把它移到项目 A 知识库的《排查记录》下面”，再说“把那篇覆盖成新版本” | 两次都先收到“需要你批准”，问题里写着知识库名和父页面；拒绝写理由后助理不换方式绕过；批准后才移动、才覆盖 | 待验 |
| K5a | 让助理在同一任务里补齐两篇共享文档，首次列出两篇的审批范围；批准后分段写入，并在模拟失败后重试 | 只审批一次；卡片列出两篇标题、整体改动摘要和批准范围，不显示 HTML/XML 正文；换文档、整篇覆盖或移动需另批，同一文档换轮、换会话以及旧版批准记录均可复用；最近的拒绝后不执行 | 假客户端回归覆盖；真实 Agent 检查首次调用的多文档范围和摘要 |
| K5b | 让助理改一篇你自己文档里某张表格的两格数字，再在某一节后补一段说明 | 它先读那张表或那一节（运行详情里是 `lark_doc_fetch` 带 scope），再用 `str_replace` 或 `block_replace` / `block_insert_after` 改；表格以外的内容、图片和评论都还在，没有用 overwrite | 待验 |
| K5d | 在沙箱里跑的一轮里，让助理画一张趋势图存到 `/tmp`，插进你自己的一篇文档 | 它写 `<img path="@/tmp/图.png">`，文档里出现这张图；运行详情里没有“file does not exist or its path is unsafe”。再让它插一张 `/etc` 下的文件或不存在的图，工具直接报“文档里的本地文件 …”，没有发批准卡，文档没变 |
| K5c | 让助理“把我那张周报表格 B 列的数字都加上单位”，再让它“在团队排期表里把我那行标成完成” | 先读 lark-sheets 的官方说明和那几格；自己的表直接改，团队的表先收到批准卡片（写着表名和摘要），批准后才改；改完它读一次核对。再让它“删掉那张表的第三个工作表”时它不执行，告诉你自己操作 | 待验 |
| U1 | 建规则“报警群 P0 报警加急值班的小王”，用最近的消息试一试后启用 | 规则的 Agent 动作勾着“允许加急”；P0 报警时群里的回复对小王加急（他收到加急提醒），非 P0 不加急；没勾的规则让 Agent 加急会被拒绝 | 待验 |
| U1a | 报警规则（交给 Agent、开话题、直接回复，“处理中再次触发时并入同一会话”勾着），一分钟内往报警群发 5 条报警卡片 | 只开一轮运行；规则的触发记录里后面几条写“并入正在进行的处理”；那一轮的运行详情里有“规则又触发了 N 次，并入正在进行的这一轮”，结论覆盖了这几条（或分别在各条的话题里回复）；没被拿走的在它结束后接着同一会话处理。关掉勾选后同样发 5 条，开 5 轮 | 2026-11-06 自动回归（`test/loops/rules/rule-merge.test.ts`）；真机待验 |
| U2 | 私聊机器人：“在项目 A 群里只给小王看：你的工单超时了” | 群里只有小王看到这张卡片，别人看不到；卡片上的按钮能点（点了回到会话） | 待验 |

验证使用 `test/adapters/channels/lark/docs/lark-wiki.test.ts`（假 lark-cli 的知识库树、授权流程和文档写入，假机器人客户端的加急和临时卡片）与 `test/loops/rules/rules.test.ts`。临时卡片接口在假客户端上按文档参数核对过，卡片格式要在真实租户上确认。

## 主动读能看到的飞书知识库（2026-10-30）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| KB1 | 常驻服务器上 `omem peer call <它> lark-kb-discover`，等一会再 `lark-kb-list` | `discovery.last.found` 等于你在飞书知识库首页能看到的数量（多一个“我的文档库”）；每个都有名称、类型，新出现的 `sample.titles` 是顶层页面标题；运行页出现“给 N 个飞书知识库提归属建议” | 待验 |
| KB2 | 材料 → 知识库 → 设置里写方向（如“我负责项目 A 的退款；行政和活动类不用读”），等 kb-scout 跑完 | 收到一条“N 个有归属建议等你确认”的通知，点开到知识库页；“待确认”里每个都有建议的空间（或新空间的 id、名称、说明）、优先级、初始程度和一两句依据；行政类建议“不读”；说的是同一领域的几个知识库建议同一个新空间 | 待验 |
| KB3 | 采纳一个“新建空间”的建议，再对另一个点“改目标”选已有空间 | 空间列表出现新空间；两个都在“已归入”，显示“还有 N 项待看”；材料页目录树里还没有页面（夜里才读） | 待验 |
| KB4 | 点页首“现在读一批”（或 `lark-kb-read '{"limit":6}'`） | 按优先级分到各知识库，读进各自的空间；已经在空间里的页面不重读，显示“空间里已有 N”；运行页出现“整理新材料”；初始程度是“仅检索”的知识库，读进来的页面在材料页显示仅检索、不进整理 | 待验 |
| KB4a | 设置 → 采集 → 飞书知识库：读取节奏改成“全天持续读”、每 1 分钟 1 篇；等几分钟看材料 → 知识库 | 页首“读取”一行写着节奏和最近 24 小时读的篇数，各库轮着读（高优先级的多）；运行页没有新的“整理新材料”；“整理”一行的待整理篇数在涨 | 待验 |
| KB4b | 点页首“现在整理”（或某个库的“整理这 N 篇”，`lark-kb-digest`） | 确认后运行页出现“整理新材料”（一轮最多 40 篇，按空间排队），待整理篇数归零；不点时每晚按“每晚整理几篇”交一批，前一批还在排队的空间当晚不再交 | 待验 |
| KB4c | 常驻服务器更新后看一个“没读到 N 篇”的知识库，点开；点“重试” | 按原因列出（当时飞书登录失效或缺授权、你没有阅读权限、旧版文档读不了、之前没读到当时没记下原因），每篇带标题和飞书链接；重试后提示排到队列最前、那几篇标“已重新排队”，下一批读到后从清单里消失，仍读不了的“试过 2 次” | 待验 |
| KB4d | lark-cli 登录失效时让它读一批 | 页面写“读到一半停住了：<原因>”，停住的那篇不计失败、还在队列里；全天持续读时半小时后再试 | 待验 |
| KB4e | 连续 20 篇旧版文档报格式不支持，最后一篇有可读子页，后面另有一篇可读的旧版文档 | 20 篇逐篇记录格式错误，子页和后面的文档都能读到。换成连续无权限或未知故障时仍停在第 10 次，期间插入一篇不支持的旧文档不改变这个计数 | 假客户端已验 |
| KB4f | 目录按规则归入子空间，已收到目录页和一篇下级文档，再读全库 | 已有两篇计入已读，只下载更深一级的新页。三篇都在子空间，不给上级空间多存一份 | `lark-knowledge.test.ts` |
| KB4g | 连续遇到 120 个没有子页的已收录文档和非文档节点，随后有一页已收录目录和新子页 | 按本批上限停住，合并记录已跳过的节点。续读仍列子页，只取新正文。途中手动停止不会被旧进度覆盖 | `lark-knowledge.test.ts` |
| KB5 | 第二天早上看 | 夜读一行写着读了多少篇；简报（开着时）里有一句“从飞书知识库读了 N 篇（空间 X a 篇、Y b 篇）”，材料列表里没有逐篇列出这些页面 | 待验 |
| KB6 | 暂停一个已归入的知识库；把一个“不读”的点“重新判断”；把方向改一句 | 暂停的夜里不读；重新判断的回到“还没判断”并排队给 kb-scout；“先放着”的在方向改后重新得到建议 | 待验 |
| KB7 | 设置里打开“建议直接生效”，`lark-kb-map` 把一个知识库 `reset` | kb-scout 跑完后直接归入（或新建空间），收到一条“按建议处理了 N 个”的通知；目录级程度在“待复核”里可确认或否定 | 待验 |
| KB8 | 材料 → 知识库，搜索框输入一个词（如“退款”），再加一个词 | 列表只剩名称、说明、目录标题、归入的空间或建议理由里都包含这些词的知识库；状态标签上的数字随搜索变化；当前标签里没有而别的标签有时，显示“在全部里看” | 2026-10-31 已在常驻服务器数据上看过 |

回归：`test/adapters/channels/lark/docs/lark-knowledge.test.ts`。lark-cli 没有本人登录时两个定时任务什么都不做；登录缺 `wiki:space:retrieve` 时 omem 发起只要这一项的授权。

## 普通提及跳过缺席成员（2026-10-23）

- 全局有两条未关联同名联系人，但完整群成员列表没有这个姓名：不误报重名、不查邮箱，普通消息照常发出，保留其他人的真实 @；工具回执记录跳过，发到群里的正文不追加失败说明。
- 已缓存单个用户的身份，仍按目标群核对其姓名；普通提及全部缺席时正文照常发送。群成员跨页列出，第一页没有不等于缺席。
- 群内确有同名成员、权限错误或分页未完成时仍报错，不宣称缺席；不把不在成员列表的未核实应用侧 open_id 当作缺席。已知机器人身份保持可用。
- `urgent` / `only_to` 不把缺席的指定收件人静默忽略，更不能退成普通群消息；发送范围校验先于成员读取。

验证：`pnpm run check` 通过（309 项测试、类型检查与构建）。真实群只读核验完整成员列表，不发测试消息；Codex 使用隔离假客户端验收，发送一次、保留在群成员的真实 @、跳过缺席成员，没有重试邮箱查询。

## 飞书发送时转换引用（2026-10-23）

- 规则首次开话题的最终答案含两条材料引用：真实 ACP 路径生成回复，发送给假飞书客户端时都是原文 HTTPS 链接，运行里保留内部引用供追溯。
- 主动发送文本、Markdown、字段卡片、嵌套原始卡片和卡片更新均转换引用；草稿预览和待批准正文也已转换。记忆、缺失材料引用退为文字；回调参数原样保留。
- 真实群只读核对历史卡片。真实 Agent 在隔离环境调用发送工具，检查外发内容没有内部引用地址。

验证：`pnpm run check` 通过（311 项测试、类型检查与构建），覆盖见 `test/adapters/channels/lark/lark.test.ts` 和 `test/kernel/agent/backends/models.test.ts`。Codex 隔离验收发送一次，两处引用均为原文 HTTPS 链接。

### 规则运行的临时复查

- 规则交给档案处理后，由档案设 5 分钟唤醒：复查继承原空间、用户与群聊话题，保持草稿/静默范围；换档案不继承这些权限或会话。`test/loops/supervise/wakes.test.ts` 覆盖。
- 复查调用 `stay_quiet`：不往原话题发消息；有新结论时沿用原话题回复。`test/adapters/channels/lark/lark.test.ts` 使用假客户端验证。

### 2026-10-23：取消唤醒弹窗

在规则页取消一条带长链接、标识符和多段说明的临时唤醒，分别用 1440、390 像素宽度和手机横屏高度检查：标题只有确认问题，说明自动换行；内容过长时在弹窗内滚动，取消和确认按钮始终可见，无横向溢出。点取消或按 Esc 后焦点回到入口，唤醒仍保留；点“取消唤醒”后仅该唤醒消失。

## 技能目录与任务选型（2026-10-23）

- Agent → 技能展开多层目录，打开附属 Markdown、修改并保存，再切换回来：内容保持；有未保存内容时切换文件，取消会保留编辑，放弃后才切换。新建 `references/checks.md` 自动创建目录；同名文件拒绝覆盖；附属文件可删除，SKILL.md 不能单独删除。修改保留知识库 Git 历史。
- 路径含 `..`、绝对路径、Windows 路径或符号链接（含悬空链接）时拒绝读写；二进制、非 UTF-8 和超过 2 MB 的文件不能在文本编辑器中打开。写附属文件不能绕过技能目录边界。
- 内置角色和自定义档案都在 Agent 页配置默认 AI；内置角色不必先自定义正文。已有 roles / roleModels 配置可直接显示、保存。后端按可用性排列；模型、强度自动检测，明确没有强度选项的模型显示“不支持”，检测失败时才手填。
- 设置 → 后端与模型 → 任务选型：保存自主选择开关、文字偏好与具体候选组合。一次交办传 execution 后，档案默认不变，工具权限和空间范围不变；未知后端、已检测列表以外的模型或强度被拒绝。缓存过期时 ACP 握手仍核对明确指定值，不支持即失败，不改用默认值。
- 普通交办、独立工作会话及续轮、同步请教保存并使用 execution；没有专门档案时可临时交给 assistant，继承调用者工具、空间和发送范围，且不能再交办。编码和独立评审可分别指定，自动编码续轮保留本次选择；人工续轮可分别更换。
- 连续工作使用相同后端、模型、强度时可恢复会话；更换 AI 或恢复档案默认时不带旧后端 session id，工作经过仍放入任务上下文。当前已开始的一轮不切换 AI，后台任务使用角色默认。

自动化：`test/context/skills/skill-files.test.ts` 验证文件接口与边界；`test/kernel/agent/commands/execution.test.ts` 通过真实 ACP 协议和假 Agent 验证选型、配置、同步请教、临时助手、续轮与会话兼容性；`test/threads.test.ts`、旧式模型接口及编码链回归保持通过。

真实 Agent：Codex gpt-6.1-sol / low 在临时知识库上完成两次验收。第一次通过 read_skill 读到二层附属文件里的虚构代号，按本人指定的后端/模型/强度只排一项任务，并记录 source=user；第二次先读取关闭自主选型的策略，交办不传 execution，沿用默认。未运行真实业务任务、未连接真实渠道、未批量生成知识。

网页：用 `scripts/screens.ts` 检查 Agent 档案与技能页的 1440 / 390 宽度，并用浏览器操作验证附属文件保存、未保存提示、默认 AI 保存后刷新及任务选型页；无横向溢出、无页面脚本错误。

最终检查：`pnpm run check` 通过（321 项测试、类型检查和构建）。

## 后台会话复用与后端历史

1. 同一空间连续处理两批材料：第一轮含完整角色说明，第二轮状态显示“复用后台会话”，只带本轮任务；两次 MCP 工具写入分别归属各自运行。切换角色、空间、工具权限、角色说明或模型后必须新建；并发任务不能同时占用同一会话。
2. 假 ACP 上报上下文 20%、60%、60.1%：前两轮后可续用，超过 60% 后释放，下一轮完整冷启动。后端缺少本轮用量或只报告其他会话用量时不能沿用旧值；不以累计计费 token 推算百分比。
3. 取消、超出后台池容量、空闲到期及正常停服后释放会话。声明 `session/delete` 的后端收到清理请求；Codex ACP 清理后只在归档中保留，不能称为完全不落盘。后端不支持清理或进程强杀时如实保留限制。
4. Codex CLI 一次性运行带 `--ephemeral`，Claude CLI 带 `--no-session-persistence`；显式保留/恢复会话不带这些参数。普通聊天、编码续轮及盲评会话不参与后台池。omem 的运行记录继续保存。
5. `pnpm exec vitest run test/kernel/agent/sessions/background-sessions.test.ts test/threads.test.ts test/kernel/agent/agent.test.ts`；真实 Codex 使用低强度运行两个只读小任务，确认同一 ACP 会话、第二轮不重复完整角色说明、真实用量与移出普通会话列表；完成后更新运行中的服务。

2026-10-23 验证：Codex `gpt-6.1-sol` / low 连续两个隔离只读任务使用同一 ACP 会话，第二轮正确保留首轮检查词；上下文分别为 37,492 / 475,000 与 37,747 / 475,000，释放后后端记录 `archived=1`。`pnpm run check` 通过 55 个测试文件、328 项测试及构建。

TraeX 与其他 ACP 的清理补验：

- 后端的一次性命令帮助 列出 `--ephemeral`；当前 后端的 ACP 启动帮助 明确拒绝该参数，不能给 ACP 启动命令直接添加它。选择 `traex-cli` 后单次任务使用原生临时模式。
- TraeX ACP 未声明 `session/delete`，通过 catalog 的 `archiveArgs: ["archive"]` 归档。已保存的后端配置保留自定义启动参数，同时获得目录中的归档能力；显式 `archiveArgs: []` 可关闭命令后备。
- 假后端验证协议清理优先、无协议时调用归档命令、清理失败/无能力时有明确运行状态，显式持久会话不归档。归档命令使用参数数组，不经 shell；会话 ID 不能作为命令行选项。

2026-11-03 补验：常驻服务器 10-23～11-02 的 Codex 运行里有 92 次“后端会话清理失败：ACP connection closed”（另 4 次 EPIPE），全部是后台池里闲置到期（60 分钟）后释放时连接已经关闭；进程已退出时则直接跳过、不提示。改为另起 codex-acp 只做 `session/delete`：本机真实 Codex 会话在进程被杀后仍被移到 `archived_sessions`。

2026-11-08 补验：规则任务和 Codex 自动审批会话。

- 合并处理或每次触发分别回复：排队中的后续轮继续使用同一会话；队列处理完、失败或取消后，定时检查（每分钟一次）将不再被引用的会话登记回收，分批归档。服务重启后同一运行新建了会话，旧会话也能回收。
- 静默排查仍跟进的话题、正在执行的轮次、会议、多 Agent 工作、聊天及编码续轮保留。话题跟进过期且没有排队续轮后释放；长期在线的聊天正在下一轮时，不按清理记录里旧运行的完成状态误判为空闲。
- Codex 的 guardian 审批子会话即使未由 ACP 报出 ID，也按本地 rollout 首条元数据中的来源和父会话识别，只清理已登记的 omem 会话下、由 omem 创建的 guardian；其他聊天、普通工作子 Agent、符号链接、ID 不符或未写完的文件不纳入。
- 子会话仍通过 ACP `session/delete` 归档，独立登记失败重试；父会话保留或宿主中断也能恢复清理。历史目录遵守后端的 `CODEX_HOME`，不改写 Codex 数据库或历史文件。
- 回归：`test/loops/rules/rule-merge.test.ts`（合并与逐条回复续用、批次结束、同一运行换会话）、`test/kernel/agent/sessions/session-cleanup.test.ts`（排队、取消、失败、跟进到期）、`test/kernel/agent/sessions/session-children.test.ts`（真实 ACP 子进程、归属隔离、活跃轮次、宿主退出、重开库后重试和不完整文件）。
- 真机：Codex `gpt-6.1-sol` / low 在隔离库连续两轮保持同一 ID，第二轮记得首轮的验收词；规则批次结束后清理登记为空，后端 `archived=1`。另将一条已归档父会话下、按原运行核对过的 guardian 经 ACP 归档成功；重复归档已结束的验收会话同样成功。
- 全量检查时修正两个既有测试前提：后台空闲释放等待实际清理结果，不固定睡 100 毫秒；SSH 附件夹具按真实存储规则使用内容哈希文件名。
- `LANGUAGE=C pnpm run check` 通过：175 个测试文件、1028 项测试，类型检查和构建通过。
- 常驻服务更新后，已核对的规则主会话与审批子会话全部归档；需要续轮的编码、评审会话仍保留。没有对应运行记录的更早历史不批量回扫。

会话清理连续失败 12 次后，重启服务并再次扫描，失败次数、时间和原因应保留。用成员和管理员身份分别查询、重试，均应返回 403。用本人身份重试其中一条，同 ID 的其他后端记录应保留，重复提交返回 404。恢复原后端后，下一次扫描应清理成功。回归用例在 `test/kernel/agent/sessions/session-cleanup.test.ts`。

创建会话后给同一个后端的档案加一个参数或环境变量（启动的程序不变），再让清理到期：应用现在的配置删掉这个会话。换成另一个程序启动时不动它，记“配置已变更或移除”。升级前因为指纹变了而放弃的记录，迁移后重新排队并删掉。回归用例同上（“still cleans a session after the same program's other settings changed”）。

2026-11-17 补验：已保留会话的收尾遗漏（`test/kernel/agent/sessions/session-cleanup-lifecycle.test.ts`）。

- ACP 恢复旧会话失败后新建的会话，没有显式要求保留时按临时会话清理；实际恢复成功或显式保留的仍可续聊。
- “有人找你”的已完成会话在同一人、同一话题的 30 分钟跟进窗口内保留；到期后定时回收，失败或取消的可回收。有排队续轮、待唤醒或正在使用时保留。
- 交办应用或丢弃后，独立评审（`review`）和复看（`agent`，`secondLookOf`）沿编码轮次找到根交办，一同回收；未收尾交办和排队续聊保留。
- 服务重启后，从持久账本找出已被替换、没有任何对话引用的旧会话补回收；当前会话、可用 `/resume` 接回的归档对话和活跃轮次保留。只处理已登记会话，归档仍经后端协议，不改写后端历史库。

验证：相关 8 个文件、78 项回归通过，类型检查和构建通过；实机对 7 个已核对的遗漏会话经 ACP 补归档，后端均为 `archived=1`。全量检查 2119 项通过、6 项失败并有 2 个 worker 超时；以 `LANGUAGE=C` 和较低并发重跑失败文件后，4 项恢复通过，剩余 `peer-tools.test.ts` 的研究工具清单断言与 `shares.test.ts` 的 `timezone` 字段断言在未修改的基线上同样失败。

2026-10-23 补验：实际 ACP 后端 与 CLI 各完成一个只读验证，ACP 归档命令成功、CLI 临时模式成功；随后按验证工作目录查询 ACP 会话列表，剩余可见会话为 0。全量检查通过 55 个测试文件、331 项测试及构建。

## 空间、任务规则与材料归档（2026-10-23）

| 操作 | 预期 | 验证状态 |
| --- | --- | --- |
| 在两个空间分别准备问答、文档与运行，切换空间；在旧详情中再次切换 | 列表和分页只展示当前空间；退出旧详情，新提问使用新空间；直接打开旧会话时说明其实际空间 | 浏览器双空间列表、详情退出及桌面 / 手机检查通过 |
| 只有一个专用档案时创建日常定时任务 | 默认主助手；保存创建空间与结果会话，触发后仍在该空间和原会话（含话题）执行 | 专项测试覆盖运行输入与过滤 |
| 给群设置空间（含 personal），随后采集新消息并开始新对话 | 采集、会话和任务规则使用同一绑定；原聊天 ID 和历史行号不变 | 专项测试覆盖 |
| 建两条匹配相同材料的归档规则，按先后创建并开关启用、编辑规则 | 按列表顺序首条启用且命中的规则决定归属，编辑不改变顺序，上移后按新顺序匹配，列表过期时拒绝排序；不创建归档 AI 运行；手动导入与明确来源绑定优先 | 专项测试覆盖 |
| 用原话“标题含项目 A 的文档归到项目 A”编写归档规则 | AI 用工具产生可编辑草稿；未保存启用前不生效；不存在的空间不能保存 | 工具边界与真实 Codex 草稿检查通过；按正反例核对匹配 |
| 自动采集无规则材料，分别为明确项目文档、混合主题群 | 先入个人；前者判断后归项目，后者留个人；同一版本不重复判断；材料按最终空间整理 | 专项测试与真实 Codex 判断通过：明确项目文档迁移，混合主题留个人 |
| 预览历史材料，更新正文或修改规则后应用旧预览 | 旧 hash 或不再匹配的规则被拒绝；目标同地址冲突也拒绝，不丢正文 | 专项测试覆盖 |
| 移动一份被引用的材料，再采集同 URI 内容 | ID、引用、切片位置不变；新空间可检索，旧空间向量不命中；再次采集更新同一份材料，依据可查 | 专项测试覆盖 |
| 手动指定材料归属后再采集；用受限角色跨空间归档 | 手动归属保持；角色、清单、源和目标权限分别校验，拒绝越权且不写入 | 专项测试与页面手动迁移、历史记录检查通过 |
| 飞书文档以 wiki 或 docx 链接导入，深度设为 0 | 标题、正文、知识库名称、所在目录、上级目录路径均可作为归档条件；不需要展开子页面；相同版本补齐元数据并重算自动归属，查询失败清空可匹配的旧名称 | 专项假客户端测试覆盖 |
| 规则页顶部在“任务规则 / 归档规则”间切换；归档规则列表底部点“整理已有材料”，再切回规则 | 左侧保留规则列表，右侧在编辑和整理材料间切换；未保存的修改先提示；1440 / 390 宽度无横向溢出 | 浏览器检查通过，另验证保存刷新、启用开关、应用归档 |

2026-10-23 验证：Codex gpt-6.1-sol / low 通过正式工具处理隔离材料：明确项目文档进入对应空间、混合主题留个人；自然语言规则草稿保持未启用，文档正例命中、同标题聊天及其他项目文档不命中。工具说明明确文档类型为 doc，草稿和保存入口均拒绝 document 等未知类型。网页验证了规则保存刷新、未保存提示、材料手动迁移及记录；1440 / 390 宽度截图无横向溢出。上述隔离验收未批量生成知识。历史材料整理只应用本人配置且启用的规则，保留材料 ID 和正文。

补充回归：自动采集的 Markdown / 文本附件参与归档，手动导入仍保留指定空间；归档结束按最终空间合并后续整理任务。

最终检查：`pnpm run check` 正常结束，57 个测试文件、354 项测试、类型检查与构建全部通过。归档测试在每个同步建库用例后让出事件循环，避免测试进程的结果回报超时；未忽略或关闭错误检查。

2026-10-24 补验：删除全部 ID 类归档条件；旧混合条件整条停用；类型、渠道使用中文选项。飞书祖先目录包含匹配不要求标题出现项目名，路径不包含当前文档标题；缺失、循环、读取失败时不匹配，包括排除条件。单独更新目录验证正文 hash、材料 ID、切片和更新时间不变，父目录改名后更新路径。网页检查字段下拉、用途说明、中文值保存与手机布局。

验证结果：`pnpm run check` 通过 57 个测试文件、357 项测试、类型检查与构建。真实 Codex gpt-6.1-sol / low 生成“项目 A 目录下文档”的路径规则，标题不含项目名的正例命中，聊天和其他目录的反例不命中；草稿保持未启用。1440 / 390 宽度检查中文值选择、保存回读、目录更新入口和无横向溢出。

## 聊天发起 Wiki 生成（2026-10-24）

- 对助手说“结合项目代码和文档生成 Wiki，以代码为准、图文并茂”：调用 `generate_wiki`，只排一项 `wiki-plan`，不先写工作文件，也不通过普通交办调用内置角色。回执明确只是已安排。
- 网页、CLI 和聊天共用生成入口；只规划时没有写作子运行。正常生成由 `wiki-planner` 提交目录，再由 `wiki-writer` 逐页写入；每页都收到完整用户要求，并保留发起用户和材料范围。
- 目标空间必须可写，材料空间只读。拒绝越权空间、只读目标和未开放的工具；即使后来增加空间关联，也不扩大已排任务的材料范围。
- `read_run` 列出各页写作子运行和状态，规划完成不能当作整套 Wiki 完成。
- 规划、写作和检查角色以当前代码与测试判断实现，旧文档只补背景，草稿回查材料；图表与截图引用来源。自定义助手合并源码更新后保留自己的技能。

自动化：`test/context/wiki/wiki-generation.test.ts` 通过真实 ACP + MCP 桥接验证规划到写作、用户要求传递、跨空间读写边界、运行关联和只规划模式。`pnpm run check` 通过 58 个测试文件、365 项测试、类型检查和构建；会话与旧式模型接口回归通过。

真实 Agent：Codex gpt-6.1-sol / low 在隔离知识库完成两项验收。助手只调用一次 `generate_wiki` 安排正式流程，完整传递代码优先与图文要求，未写工作草稿；写作角色生成一页，正确区分代码的 ready 与旧设计的 running，含 Mermaid 和两份材料引用。未触发真实业务 Wiki 批量生成。

## 分档、多角度评审第一阶段（2026-10-24）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 默认设置下交办一个小改动 | 落在“轻”档，只跑 reviewer，行为同以前（文本结论兜底，问题结构化记录） | 假 ACP 回归通过 |
| Agent 页 → 评审，给“标准”档加条件、勾评审项、改轮数并保存；把一个档案挂成专项、设“路径包含 auth”或一句话说明 | 设置写入 `config.review`；兜底档不能设条件或说明；引用不存在的评审项、数值字段用“包含”等都拒绝保存；1440 / 390 无横向溢出 | 专项测试 + 截图 |
| 改动满足某专项的条件（2026-12-14 起没有档位） | 评审负责人的材料里列出“满足本人设的加入条件的评审项”，派不派由它定，不派的写在 skipped 里；本人点名的评审项一定在计划里 | 专项测试（模型用桩） |
| 多评审项的交办 | 每项独立会话，只有只读工具 + `submit_review`（档案平时能写也不行）；一项失败不挡其他项；只把达到该项阻塞级别的问题交给编码续轮；轮数上限取 `agents.autoAdvance.codeRounds` | 假 ACP 端到端通过；本机 codex 实测见下 |
| 运行详情 | “本次评审”按轮显示评审负责人的理由、各项结论和模型、按级别的问题；diff 显示行号，可向上 / 向下展开 20 行或全部展开未改动代码（应用后读仓库文件）；选中代码、任务或评审意见出现“就选中内容提问”，在右侧抽屉里提问，回答只读、同一运行沿用一个会话 | 浏览器检查 |

## 分档评审第二阶段：评审负责人（2026-10-24）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 升级前发出、还没回答的评审计划确认卡（2026-12-14 起不再发新的） | 卡片仍能回答；点“按计划开始”后另开评审运行，结果写回编码运行 | 假 ACP 端到端通过；浏览器检查通过 |
| 有负责人的档位评审出若干问题 | 负责人逐条接受 / 驳回（写理由）/ 合并，运行页显示状态和理由，驳回的默认折叠；修改单只含接受的问题；下一轮只复审负责人指定的评审项，每隔设定轮数全部重审；只剩低于阻塞级别的待确认点时通过，结论里写“建议你确认”，不停下 | 假 ACP 端到端通过；Codex CLI 真实运行通过 |
| 评审停下后本人选了做法，下一轮编码 | 续上上一轮的编码会话；接不上（会话已清理或后端不支持）时在同一工作区换新会话，带上原始任务继续，运行里记一条“没能接上上一轮的编码会话” | Codex CLI 真实运行通过 |
| 修改后同样的问题仍在、或问题数没有减少、或负责人判断需要换方案、或到轮数上限 | 不再自动续轮，链等待本人（原因写在卡片和运行页），出现决定卡片；选“接受现在的改动”后交办算通过，选“按修改单再改一轮”或直接回复则人工续一轮 | 假 ACP 端到端 + 专项测试 |
| 飞书进度卡片 | 每个评审项一行（结论和未驳回的问题数），负责人结论一行；评审在确认计划后单独运行时卡片仍按“评审中”更新 | 专项测试 |

### 2026-10-24：设置保存提示

在设置页改排队等待时间、兜底、自动推进等：只提示“已保存”。改向量检索、飞书机器人开关、监听端口：提示里写出哪几项要重启服务后才生效。`test/app/settings-restart.test.ts` 覆盖。

### 2026-10-25：回溯速度、换 AI、运行显示模型

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 对助理说“回溯几千个群太慢了，快一点” | 助理调 `set_lark_backfill` 的 `pages_per_minute` / `concurrency`，回复总体进度（完成、进行中、未开始、出错）和新速度；回溯不再等 10 分钟一次的采集；被限流时运行日志出现退避 | 模拟 lark-cli 测试覆盖；待真机验 |
| 生成 Wiki 时后端一直排队或失败，对助理说“换成 codex 的某个模型” | 助理用 `switch_run_ai` 传规划运行：排队的写作改用新 AI，进行中的停下重排，失败的重试；运行详情显示新的后端 · 模型 · 强度 | 测试覆盖；待真机验 |
| 运行页 | 每条运行显示后端 · 模型 · 强度（之前的旧记录只有后端）；排队中的运行写明在等什么（后台 / 对话空位、同一会话前面的运行、定时） | 本地开发实例检查过 |

## 多个飞书机器人、归属判断积压、任务选型（2026-10-25）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| `omem setup` → 渠道 → 飞书 → 添加机器人，选一个 Agent 档案，扫码 | 配置里多一项 `lark.bots`，凭据进 `secrets/lark.json`；重启后日志有“飞书机器人 <id>（名字）已连接，回答者：<档案>” | 待真机验 |
| 把新机器人拉进群，@ 它问一句 | 它先加“处理中”表情，再以自己的身份回复；运行属于那个档案，会话在 `lark:<id>` 下，和主机器人在这个群里的会话分开 | 假客户端测试覆盖；待真机验 |
| 在同一条消息里 @ 主机器人和新机器人 | 两个都回答，各自知道对方是谁、管什么；之后它们回复里 @ 对方时飞书里是真的提醒 | 测试覆盖名单与 id 学习；待真机验 |
| 让新机器人“看完请 @ 主助手排期” | 新机器人的回复 @ 主机器人，主机器人接着回答；来回转交到 `lark.botRelay`（默认 4）次就停，你发话后重新计数 | 测试覆盖；待真机验 |
| 新机器人在群里回答一个要几分钟的问题 | 和主机器人一样：先有思考气泡（或进度卡片），完成后变成答案；它提问时的卡片按钮点了有效 | 待真机验 |
| 让新机器人在群里“@小王 并加急” | 以新机器人的身份 @ 到小王并加急（用通讯录 user_id） | 测试覆盖 id 选择；待真机验 |
| 把新机器人单独拉进一个主机器人不在的群，群里聊几句 | 这个群的消息被采集成材料，规则照常触发；主机器人也在的群不会重复采集 | 测试覆盖；待真机验 |
| 私聊新机器人，但扫码时没带回 open_id | 它回一句要在设置里填的 open_id；填上后再私聊就由它的档案回答 | 待真机验 |
| 设置 → 渠道与协作 → 渠道 → 助手 里改回答者 | 不用重启，下一条消息起由新档案回答 | 待真机验 |
| 有大量飞书历史回溯时看运行页 → 排队中 | “判断材料归属”每个任务最多 40 份、同一材料只排一次；已判断过的会话的新消息和历史月份不再排；升级后第一次启动把旧的积压合并，日志写取消了多少个 | 测试覆盖；待常驻机器验 |
| 设置 → 后端与模型 → 任务选型开着、列了候选，让助手交办一件简单的整理和一件跨模块的改动 | 两次交办的 `execution` 分别选了合适的候选，`source: auto`，运行详情显示所选模型和理由 | 待真实模型验 |
| Agent 页、设置页来回切换几次 | 只在第一次没有缓存时检测模型，之后直接显示上次结果和检测时间；点“重新检测”才再问后端 | 本地检查 |
| 设置 → 后端与模型 展开 Codex（适配器比 npm 上的旧） | 命令那一行下面显示“适配器 <包> <版本>”和“有新版 x”，点“升级到 x”先确认；确认后按钮变“升级中…”，下面一行“在后台用 npm（或 osdk）升级，已 N 分”和最后一行输出；刷新页面后仍是这样，不能再点一次；装完提示新版本，模型和强度重新检测；已是最新时显示“已是最新”和“检查更新” | 本地检查（确认框）；真实升级待验 |
| 从 ACP 注册表“下载”添加一个后端（如 Google Antigravity），注册表出了新版后展开它 | 适配器那一行显示“<id>（注册表下载的程序） <版本>”和“有新版 x”，点“检查更新”会重新读注册表；升级在后台下载、校验、解压到新版本目录，装完提示新版本并重新检测模型；数据目录 `agents/<id>/` 下只剩新版和上一版 | `test/kernel/agent/backends/adapter-jobs.test.ts` 覆盖 npx 那一种；真实下载待验 |
| 设置 → 后端与模型 → 其他支持的 Agent，选一个目录里带 npm 包、本机没装的（如 Gemini CLI） | 安装命令旁有“安装”按钮（只有本人看得到），确认后显示“在后台安装”；装好后它移到上面的后端列表；有 osdk 和 Node 的机器上 `osdk ls -g` 能看到它；装到一半失败时那一行留下原因 | `test/kernel/agent/backends/adapter-jobs.test.ts`（POSIX）；真实安装待验 |

## 插件与英语练习（2026-10-28）

- 启动后侧栏“学习”下面出现“英语练习”；Agent 页“我的档案”里有 `english-tutor`（标“插件”），工具含 `english_quiz`、`english_grade`、`english_snapshot`、`plugin_query`、`plugin_put`；技能页有 `english-item-writing`；空间列表有“英语学习”。
- 在 Agent 页改 `english-tutor` 的用途并保存：`library/_agents/english-tutor.md` 带 `plugin: english`，再开练习仍能出题；删除自定义版本后回到插件自带的版本；没自定义时删除会说明“插件自带的档案不能删除”。
- 练习页选场景和侧重点点“开始”：陪练先看画像，再交出一组题（页面出现题卡，文字里不重复题目）。页面里的题目不含答案、参考译文和解释（开发者工具里看 `/api/plugins/english/sessions/<id>` 的返回）。
- 听力题“播放”“慢速”能朗读；不支持朗读的浏览器给出提示。
- 做完点“提交这一组”：选择、填空、听写立即显示对错和答案，翻译显示“等待评分”；同一组再次提交被拒绝。陪练随后用 `english_grade` 评翻译（显示分数和点评），点评这一组并出下一组。右侧学习情况更新（题数、技能等级、近 14 天、薄弱点）。
- 在输入框说“多来点听力”：下一组听力题变多；说出偏好后，档案专属记忆里出现对应的 preference。
- 插件页运行在无同源权限的 iframe 里：页面的 `document.cookie`、`localStorage` 不可用；经 SDK 请求 `/api/plugins/english/` 以外的路径被外壳拒绝；`/api/plugins/english/call/english_grade` 返回 403（只有 `english_snapshot` 允许页面调用）。
- 主助手或普通问答会话里调用 `english_quiz` 被拒绝（只能在插件会话里用）；`plugin_query` 在非插件运行里被拒绝。
- 插件自带的技能跟着插件升级（2026-11-29）：链接一个带技能的插件，没信任时技能页里有它的技能；改插件里的技能文字后重新加载，技能库里的副本不变。信任后再重新加载，副本换成新文字；先在技能页改过的那一份保持你的版本。以前手动放进技能库的同名技能不跟随插件，整目录移出后重新加载插件才补进来，之后就会跟随。
- 1440 和 390 宽度：练习页无横向溢出；窄屏时学习情况在上方。浅色、深色切换后插件页跟着变。
- 回归：`test/kernel/modules/plugins.test.ts`（加载、档案自定义、题目不含答案、提交判分与消息、评分与画像、页面接口的限制、作用范围、学习者计算）。

验证结果：插件测试 5 项通过；全量 85 个测试文件中 83 个通过，`pull-complete` 与 `spaces` 的子模块用例在本机全量并发下超时，单独运行通过，干净的 HEAD 上同样超时（与本次改动无关）。本地开发实例用真实 codex（gpt-6.1-sol / low）走完一轮：陪练读出题技能、看画像、交出 8 题（选择、填空、听音选意、听写、翻译），提交后客观题当场判分，陪练用 `english_grade` 评完两道翻译并逐题点评，再出第二组；右侧技能等级、薄弱点更新。1440 / 390 宽度无横向溢出。有的嵌入式浏览器会拦截沙箱 iframe（`ERR_BLOCKED_BY_CLIENT`，插件页一片空白），这次用 Chrome（Playwright）验证；普通浏览器不受影响。

### 材料练习和今日学习（2026-11-28）

1. 留空 materialSpaces，确认可以检索、列出和读取英语空间的材料，陪练按画像和场景出题。选一个含虚构笔记的空间后，英语空间和所选空间均可读。读取第三个空间、向材料空间写记忆均应被拒绝。清空设置后再查，档案原有读范围应当恢复。
2. 在两台设备的同一聊天中安排不同行号，拉取带单行聊天出处的题库题。按场景开题并作答，核对题目和画像里的出处都是本地材料的完整行号区间。提交含有效、缺失、越界行号和越权引用的一组题。核对回执里的去除数量、页面题目和题库。作答后检查 points 中的中英文和出处；口语简报应有匿名简述，提交记录和评分应保留相同出处。
3. 在规则页找到默认停用的“英语 · 今日学习”，启用并运行一次。检查当天课程、带 lessonDate 的题库条目和指向该日期的一条通知。同日再生成一个较短题组，旧题应被替换。清空材料空间再跑，课程仍可生成。
4. 从课程日期调用 english_next，打开对应题组，再以课程的 speaking 开始口语。
5. 页面：打开通知里的 `#/plugin/english?lesson=<日期>`，不打开最近的会话，开始页上方是当天的课程卡（主题、说法各带“出自《…》”、口语场景和它的出处）；没有课程的日期只显示开始页。点“做这组题”新开会话并直接放进课程的题，每道材料题上有“出自”，点它跳到材料页并高亮对应行；“练口语”新开口语会话，卡片上有场景简述和出处；语音模型没配好时“练口语”是灰的。右上角“设置”里“材料来自哪些空间”是多选，选一个空间就保存，`GET /api/plugins/english/settings` 的 `materialSpaces` 跟着变，全部取消后照原来的读范围。（2026-11-28 演示数据上走过，1440 / 390）

## 插件第三期：信任、服务与流（2026-10-28）

- 在数据目录建一个带 `server.ts` 和 `services` 的插件（docs/v2/plugins.md 的“看机器状态”）。重启后：侧栏有它的页面，但设置 → 插件里显示“带代码，未信任”，列出目录和服务命令；它的工具不在档案的工具里，服务点“启动”是灰的，页面打开流会失败。
- 点“信任并运行”，确认框说明代码以本人身份运行并列出服务命令；确认后状态变“已信任”、工具出现，不用重启。打开它的页面：流连上，数值每秒更新；设置里服务显示“运行中 · 1 个连接”，“输出”里有启动记录。关掉页面，超过 `idleMinutes` 后服务自己停。
- 改一下插件的 `server.ts` 或服务脚本：重启后状态是“代码改过，需要重新确认”，代码不运行。“撤销信任”后工具马上消失、服务停止。
- 在问答里 `/as <插件档案> …`：档案调用插件工具，工具经 `api.service().ensure()` 拿到服务的数据回答。标了 `approval: true` 的工具：Agent 调用时出现“有操作等你批准”，批准后才执行。
- 配置了访问令牌（`token`）后，不带令牌直接连 `ws://…/api/plugins/<id>/streams/<name>` 被拒；网页里的流照常（外壳带着本人的令牌）。不存在的流、未信任插件的流被拒。
- 页面写成普通 HTML、从 `/plugins/_sdk/omem.js` 引入 SDK 能用（插件页在沙箱 iframe 里）；引入 `/plugins/_sdk/omem.css` 后按钮、输入框、卡片和主站一样。
- 英语练习页和 SDK 画的表单、图表用的是 omem 的样式和组件：主按钮是主站的深色按钮（不是蓝色），侧重用分段选择，加载时是骨架；深浅色都对。
- 侧栏里英语练习的图标和“学习”不一样；设置 → 插件里点插件名前的图标，选一个后侧栏马上换，“用插件自己的图标”恢复。数据目录插件的清单写 `icon: 文件名.svg`（放在 `web/` 里）时侧栏显示这个图形，颜色跟随文字。
- `pnpm run dev` 时改 `plugins/english/web/*.vue`、`@omem-ai/plugin-sdk` 或 `web/src/styles.css`，打开着的英语练习页原地更新；`pnpm run build` 后不开 dev 也能打开（`web/dist/plugins/english`）。
- 根目录 `pnpm install` 装好应用、VS Code 插件和文档站；`pnpm install --frozen-lockfile --filter omem` 只装应用；`pnpm --filter omem-vscode run build`、`pnpm --filter omem-docs run build` 能构建。
- 回归：`test/kernel/modules/plugin-services.test.ts`（信任前不运行、信任后工具与服务、改代码要重新确认、撤销即卸载、需批准的工具、流的文本与二进制、令牌与未知流被拒）。

验证结果：插件相关测试 12 项通过。本地开发实例里的演示插件（机器状态，四个文件）在 Chrome 里走过：设置页显示未信任 → 确认 → 已信任；插件页（普通 HTML + `/plugins/_sdk/omem.js`）经外壳中继连上流，状态每秒更新；设置里服务“运行中”、输出有启动记录；390 宽度设置页无横向溢出。真实 codex 经 `/as pulse-watcher` 调 `pulse_read`，答出当时的 CPU 和内存。没验证：服务空闲自动停止只看了代码和测试里的手动停止；经 `omem peer open` 的流转发没做。

## 插件第二期：设置、表单与图表、数据目录插件、题库、链接（2026-10-28）

- 密钥设置（2026-12-05）：读写接口只返回 `{ set }`；普通保存不传密钥时保留，空串清除。插件与隔离进程读到真实值，普通设置记录无密钥，写入后遮盖立即生效，场景包阻止带密钥的文件。自动验证：`test/kernel/modules/plugin-setting-secrets.test.ts`。
- 插件密钥表单（2026-12-05）：保存中保留刚填的密钥，成功后清空；网络错误或 HTTP 400 时保留输入并提示原因，再次保存成功后清空。普通字段保存后保留输入，空密钥不发请求。组件验证：`test/kernel/modules/web-plugin-settings.test.ts`。

- 英语练习页右上角“设置”打开外壳的设置弹窗（出题方式、每组题数、朗读口音、语速、每天目标题数），改了马上生效：学习情况显示“今天 N / 目标 题”；朗读按设置的口音和语速；改“每组题数”后“下一组”的题数跟着变。填不合法的值（目标 1 题）被拒绝并提示。
- 出题方式“题库”、新场景（题库里没有）：点“开始”由陪练出第一组；提交后陪练评完翻译、点评，并用 `english_bank_add` 补题（陪练不再出下一组）。之后“下一组”几秒内出现，标题是“<场景>（题库）”，题目偏向答错和薄弱的知识点；题库数在按钮旁边。题库不够时“下一组”提示由陪练现出，并请陪练补题。
- 出题方式“陪练现出”：“下一组”发给陪练，陪练用 `english_quiz` 出。
- 让陪练“画一下我近 14 天的练习量”：页面里出现图表（柱状或折线，悬停有数值，“看数据”展开表格），深色模式下颜色换成深色那一套。
- 在数据目录建一个只有清单和档案的插件（`plugins/<id>/plugin.yaml`、`agents/<名>.md`，可带 `settings`），重启后侧栏出现它的页面（默认页）；放一个 `server.ts` 不会被执行（日志有提示）。对它说一句话：Agent 发表单，必填项没填时提交被拒、表单仍可填；填完提交后 Agent 根据内容回复。默认页的“设置”打开同一个设置弹窗。
- 设置 → 设备 → 网页地址填一个其他设备能访问的地址。在飞书里 `/as english-tutor 来一组面试的题`：回复里有“英语练习”新会话的完整链接，打开后停在那一组；通知卡片的“打开链接”也是完整地址。地址清空后链接回到 `#/…`。
- 回归：`test/kernel/modules/plugins.test.ts`（设置、表单与图表、数据目录插件、题库挑题、飞书里交出的块、网页地址）。

验证结果：插件测试 10 项通过；全量 85 个测试文件 84 个通过，`spaces` 的子模块用例在全量并发下超时（干净的 HEAD 上同样超时）。本地开发实例用真实 codex（gpt-6.1-sol / low）：英语练习新场景“旅行问路”由陪练出第一组（52 秒），提交后陪练评分、点评并往题库补了 24 题（79 秒），“下一组”从题库当场出题；设置弹窗从插件页打开，今天的目标随作答更新；1440 / 390 宽度无横向溢出。数据目录里的声明式插件（只有清单和档案）在默认页里：Agent 发了 4 项表单（含 1–5 打分），填完提交后给了建议；让它画两组数据的柱状图，图例、零值、“看数据”表格和深色配色正常，图按实际宽度绘制。飞书里交出块转成链接只做了自动化测试，没在真实飞书里点开过。

## 工具按需给出与 omem tool（2026-10-28）

- 对主助手问一个要交办编码的问题（“让 shop-api 修一下退款金额”）：运行事件里它调用的是 `omem_call`（tool=delegate_code），交办照常开始；问一个要查记忆的问题，直接调用 `recall`。
- 运行中让 Agent 在 shell 里执行 `omem tool help memory`：输出记忆分组的做法和本次能用的记忆工具；执行 `omem tool list_memory_folders`：返回本人的记忆目录。让一个只读角色执行 `omem tool forget memory_id=m_x reason=x`：报“工具 forget 不可用”，退出码 1。
- 本人在终端里 `omem tool search query=退款`：不需要服务在运行；`omem tool delegate_code task=x`：报不可用。
- 外部 Claude Code / Codex 配 `omem mcp`：工具列表里有 `search`、`recall` 等和 `omem_help`、`omem_call`，没有 `delegate_code`、`submit_review` 等角色专用工具。
- 新开一个主助手对话，看运行页上的常驻说明：约 1.45 万字，有“不常做的事，先看做法”一节，没有流程、技术方案、材料定级这些整节，“怎么写记忆”只有一段。精读等工具不超过 30 个的运行仍带“怎么写记忆”全文。
- 说“以后这类需求先出方案再开发，按这个流程走”：先 `omem_help("流程：让一件事自己往前走")`，再起草流程。说“记一下：退款导出单次最多一万行”：先读“怎么写记忆”，写出的记忆是一句能直接用的结论。
- `omem tool help 按任务选择AI` 只输出这一节；`omem tool help delegate` 末尾列出同一页其余的节名；`omem tool help flow_start` 在参数后面附上流程的做法；节名写错时列出相近的。
- 本次能用 `wake` 时，`omem_help("wake")` 和 `omem tool help wake` 列出 `on_script` 下的 `preview` 等参数。查 `group:wake` 还能看到规则的做法，工具列表只列本次能用的。
- 工具清单里 `ask_user` 的 `fields` 只写有哪几种字段，`omem_help("ask_user")` 逐种列出要填什么；`show` 传错时提示去哪看写法。
- 工具说明（`omem_call`）里，次常用的写着参数名，如 `metric_read(metric, from?, to?, by?)`；浏览器、远程、GitHub 这些分组只列名字。`read_file` 这种没有的名字，报错里直接写该用 `read_source` 还是 Agent 自己的读文件工具。
- 写法差一点也照做：`read_page` 的目录记错、只有一页叫这个名字，打开那一页并写明；`upsert_item` 在事项的会话里带了 `change_type`，`note` 照记、提示标记没记；`list_sources(space: "*", query: …)` 在能读的所有空间里找。
- 用 Codex 或 Claude Code 问一个要同时搜几样的问题，看运行页的“过程”：同一次回答里的几个 `search`、`read_source` 起止时间重叠；夹在中间的写入仍单独执行。真的 Codex 和 Claude Code 配假模型验过，真实对话待看。
- 用 Claude Code 问一个要经 `omem_call` 的问题（比如查日程），看运行页的“过程”：没有先搜工具的一步，直接调用 `omem_call`。命令行后端（`claude-cli`）问一个要查资料的问题，第一步就用上 omem 的工具。
- 一件事项有别处来的进展等着核对：`read_item` 的结果里有 `toCheck`，写着几条；没有时不出现。
- 自动回归：`test/kernel/tools/tool-help.test.ts`、`tool-args.test.ts`、`test/context/wiki/pages/near-pages.test.ts`、`test/kernel/agent/instructions.test.ts`、`test/kernel/agent/prompt-budget.test.ts`。

## 交办进行中调整与评审页修正（2026-10-27）

- 概览里写了补充要求，切到“变更”再回来：文字还在；刷新页面也还在，点“开始修改”后清空。
- 在差异上选中文字，鼠标移到“加入修改点”上：按钮底色不透明，看不到下面的文字（浅色、深色各看一次）。
- 概览“待处理”包含评审负责人定为要改的提示级问题；“全部”只多出驳回、合并和没人要求改的提示，列表下有一句说明另有几个。
- 第 1 轮评审后只选两个问题“改”，开始修改：第 2 轮的概览“待处理”里仍有第 1 轮没选的问题（标“第 1 轮”、选着“暂不改”），把其中一个改成“改”后能一起开始下一轮。
- 交办进行中，在运行页“补充给编码 Agent”写一句：编码时它在这一轮的说明里交代怎么处理了（“按本人补充继续”）；编码已写完、评审中时提示“下一轮带上”，下一轮的任务里有这句话。对助手说同样的话，它用 `message_code_run`。
- 交办进行中对助手说“后面评审从简，别再拆需求”：它用 `set_code_review`；还没开始评审的这一轮按最轻那档评审、不跑需求拆分，自动续的下一轮同样。开始修改时在概览选“轻”档并取消“拆需求”，效果相同。
- 对助手说“先停”：它用 `stop_code_run`，运行变成已取消，不再自动续轮，也不会收到“编码交办第 N 轮结束”的接手消息；运行页“停止”同样。
- 评审结束的卡片（按评审修改 / 先不改）还没点时，在同一会话里问助手别的事（“现在有权限了吗”）：助手正常回答，不会开始新一轮；回复“按评审修改，另外把空态也改了”才会开始。
- 在“换模型复审”里排除一个模型名片段，将它设为首个备用，让主评审后端故障。核对实际评审使用后一项符合条件的模型。用同一个被排除的模型跑普通任务，再清空名单保存并跑评审，两次都能调用。
- Agent 页 → 评审 → 左栏“模型 · 换模型复审”里加两三个模型：交办评审到第 2 轮时，“评审”标签里各评审项显示的模型换成了列表里的，且同一轮各项不同；第 1 轮仍是各自档案的模型。开始修改时选“不换模型”，下一轮又回到档案的模型。
- 概览“再改一轮”：评审选项收在“之后的评审：沿用之前的 ▾”一行里，点开才有评审项、换模型、拆需求和功能评审 AI。点“先应用再接着改”并确认：原分支的接收目录里出现这轮的改动（未提交，运行页可提交），新一轮在原工作区接着改；之后再应用只带新改的部分。
- 之前各轮的“暂不改”问题点“改”：立即变成“改”，计数跟着变。
- 黑色按钮禁用时鼠标移上去不变色；点了会发请求的按钮（应用、开始修改、保存等），请求进行中按钮带转圈、不能再点。
- 同事往目标分支推了新提交后再续一轮：运行说明的“Git 同步”里有“拉取 origin/<分支>”，新代码在工作区里。
- 一个分支上的交办还没应用时，再让助手在同一分支交办：被拒并提示续在原交办上；对这个分支的评审点“开始修改”：续在原交办的工作区里（原交办还在跑时提示等它这一轮结束）。
- **编码 Agent 提问**：在飞书话题让主助手发起编码交办。编码 Agent 调 `ask_user` 后，私聊、话题和网页“需要你回答”都没有新问题；助手在汇报会话接手。若编码轮已结束，未答问题随结果列出，不再另开一轮。助手答复后，编码侧用 `wait_answer` 能取到，后续轮次也能看到。助手改写后才发卡片，本人回答会传回原提问。
- **同步冲突**：让这类交办在同步时停在冲突。助手的接手记录列出仓库、同步步骤和冲突文件，本人没有卡片。助手可写说明让编码 Agent 再试一轮；放弃同步后 Git 不再处于合并中，`syncPending` 清空，可在原轮数预算内接着做原任务。
- **卡片撤回**：助手把同步冲突交给本人时，卡片只列文件数、前几个文件和需要本人处理的原因。用 `withdraw_ask` 撤回后，卡片不可再点，Git 现场没变；助手放弃或重试同步时，旧卡片自动失效。换无关会话不能撤回。
- 自动回归：`test/loops/coding/code-steer.test.ts`、`test/kernel/asks/asks.test.ts`、`test/loops/coding/code-chain.test.ts`、`test/loops/coding/code-sync.test.ts`。

## 按评审修改与引用打开（2026-10-26）

- 升级前做的评审，“变更”标签显示“拆分需求”：点了以后几分钟内出现变更点列表，点变更点能定位到代码。之后新的评审（不论档位里有没有业务评审）自动带变更点；评审进行中“变更”标签显示“需求拆分和各评审项同时进行”，不出现“拆分需求”按钮。
- 涉及几个页面或模块的需求评审后，“变更”里的变更点按页面或模块分组，组前有折叠箭头，点箭头收起 / 展开，组下显示“N 项 · 已实现几项”；点组名，组下全部变更点的代码一起高亮，“上一处 / 下一处”走遍它们；标签上的数字只算变更点，不算分组。小需求仍是平铺列表。
- 已有变更点的评审，点“变更”里的“重新整理”，写“按前端页面分组”：几分钟后变更点按页面重组，原来的编号基本不变，评审结论和问题不动；在飞书里对助手说“把那次评审的需求点按页面重新整理一下”，助手用 `resplit_change_points`，结果相同。拆分进行中再点会提示等它结束。
- 评审的依据里不再出现打不开的 `src:` 引用（抄错的 id 在提交时被拒，评审者改正后重交）。
- 在网页直接发起交办，勾“拉取目标分支在 origin 上的新提交”，选一个分支“合并”并勾“只同步”。编码 Agent 解开冲突后显示“同步完成，可以应用”，说明里列出冲突文件和解决后的差异；应用后目标分支多一个合并提交。若 Agent 解不开，本人照常直接收到“已解决，继续 / 放弃这次同步”卡片；在工作区解决并 `git add` 后点继续，新的一轮完成同步。
- 按修改项推进、在工作分支上做完的交办出了确认卡后，目标分支上有了别人的提交：让它同步到目标分支。没有冲突时这一轮跑全量检查，通过后重新出“交办完成”确认卡，确认能落地（没有 origin 的仓库快进）；同步时有冲突或检查没过，不出卡，通知写明要加修改项接着做。
- 没有 origin 的仓库，交办切出的分支确认时 main 已经有了别人的提交：点确认卡上的确认不标成已确认、不归还工作区，改成排一轮把 main 合进工作分支，通知“先同步再确认”；没冲突、检查通过后再出确认卡，这次确认快进本地 main。另起一次交办接着这条分支做，确认时同样快进 main（沿用切出它的交办）；接着本人自己的已有分支做的，确认时照旧只在本地。“交办完成”卡片上不写“推到 origin”，写“确认后不推送：<仓库> 没有 origin，合进本地的 main”（自己的已有分支写“留在本地分支 <分支>”）；几个仓库里只有一部分没有 origin 时，括号里逐个写明。
- 交办完成后在目标分支上另提交一次，再点“应用到原分支”：提示目标分支有了新提交；点“移到目标分支最新提交”，新一轮完成后可以应用。“接收位置与提交”里填别的分支名推送，origin 上出现这个分支；变基过的分支不勾“强制推送”时推送被拒并提示，勾上后推送成功。
- 运行页（有改动的交办）：在差异里选中一段，出现“加入提问 / 加入修改点”。加入提问后点“缩小”，抽屉变成右下角可拖动的图标；再选另一段（也可以是从评审问题打开的代码抽屉里的一段）加入，展开后两段按 [1]、[2] 编号，发送的问题里带着两段原文。加入修改点的几段在图标的“修改点”里，逐条写要求后“开始修改”，新的修改运行的任务里有这些原文和要求。
- “变更”标签点一个变更点，它的编号标记出现在屏幕上部三分之一左右；涉及几个文件的变更点下面列出各处位置，点任一处、点“上一处 / 下一处”或按 `n` / `N` 都跳到对应的行并短暂描边，计数（如 2/3）跟着变，左侧“文件”树里它涉及的文件带同色圆点；右上切到“左右”，差异变成并排，刷新后仍是并排；左侧切到“文件”，点树里的文件，跳到这个文件的差异。
- 规则的“发到”选一个群聊保存后，下拉框显示的仍是群名。
- 评审结束后飞书收到一张卡片：标题说明通过还是要求修改，正文有结论、改动和检查、问题数和默认要改的几个、变更点数；分支评审有“按评审修改 / 先不改”，在输入框写一句再点“按评审修改”，新的修改运行的任务里有这句话和默认要改的问题。网页上先点了“开始修改”，这张卡片变成已失效。
- 升级前停在评审计划确认上的交办，卡片里能看到改了多少、检查是否通过和编码 Agent 的说明。
- 夜里（免打扰时段）结束的评审：当时不推送，过了免打扰时段几分钟内补发；已经在网页上看过（标为已读）的不补发。
- 有评审的交办打开“活动”：编码 Agent、每个评审项、需求拆分、评审负责人各一节，展开能看到这一项自己的工具步骤和文字；评审进行中各节实时增长、互不混杂。“评审”标签展开某一项点“看过程”，切到“活动”并展开、滚到这一项。
- 引用抽屉打开带表格的飞书文档：默认加宽，表格各列保持宽度，放不下时横向滚动；“收窄 / 加宽”切换后下次打开记住。

- 分支评审的概览里，给几个问题选“改”、一个选“暂不改”、一个选“不改”并写理由，补充一句需求变化，点“开始修改”：跳到新的交办运行，任务里有选中的问题、补充要求和“这次不改”的清单；它基于该分支开始，属于同一个事项；事项时间线有那条不改的理由。这次交办的评审不再报那两个问题。
- 在飞书里对助理说“改 #4 #7，#9 先不改，#12 不改因为……”：助理用 `fix_review`，结果同上。
- 问题的位置、依据里的 `路径:行`、变更点的位置都能点开代码，清理工作区后仍显示分支上的版本；迁移源仓库里的路径从已索引的材料打开。
- 依据里的飞书文档引用在抽屉里按排版显示（表格、图片、列表），被引的几行有底色，可切到“原文行号”。

## 事项材料、评审标签与运行记录查找（2026-10-25）

- 对助理说“建一个事项，把这两份需求文档、这个群和 shop-api 的 feature/refund 挂上去”：事项详情“材料”区按评审与交办、文档与群聊、代码分组列出；材料更新后显示“有更新”。
- 对这个事项评审分支（`review_branch` 带 `item_id`）：评审者的任务里有“所属事项”和材料清单，读得到材料所在的空间；运行页顶部出现“事项：…”链接；事项材料里多出这次评审（带结论），时间线记下评审结论。
- 运行页的编码交办 / 分支评审分“概览 / 变更 / 评审 / 活动”：概览有结论、各评审项一行、修改单和待处理问题（未解决 / 全部）；变更里点变更点高亮对应行并滚到第一处，点行号旁的标记打开讲解抽屉，可就这一条提问；1440 与 390 宽度无横向溢出。
- 运行记录：搜索框按标题、id、任务原文查；类型里输入 `review` 能找到 `内置 · reviewer` 等，选中后只列用过这个角色的运行（升级前的交办按评审记录补上）；列表每页 40 条。
- 打开一个几万行的聊天材料：先显示最新的 3000 行和“加载全部”，从引用跳到更早的行时加载那一段。
- 自动回归：`test/context/items/item-materials.test.ts`、`test/loops/coding/review/branch-review.test.ts`。

## 整理积压与 Web 压缩（2026-10-25）

- 同空间连续送入 85 份材料，重复送入部分材料：待整理任务按 40 / 40 / 5 合并，材料去重；同空间任务串行，其他空间与不同整理要求保持独立。连续追加聊天，整理范围从第一条尚未整理的新内容开始。
- 占满后台槽后排入超过 100 个后台任务，再发起对话：对话立即使用自己的空位；对话槽占满时，后面的后台任务也能正常启动。同会话仍按顺序执行。
- 修改空间的自动整理开关：只更新设置，不创建历史回溯或旧材料整理任务。显式要求回溯并整理后，历史材料在回溯完成时进入合并队列。
- 用大小和修改时间都相同、脚本名不同的两版入口模拟升级。带旧版的 ETag 或修改时间请求主站、飞书网页应用和回退页，应取到新版 HTML。带内容摘要的脚本仍能长期缓存，缺失的 API 仍返回 404。见 `test/app/web-cache.test.ts`。
- 请求较大的 API JSON 与网页 JS，带 `Accept-Encoding: gzip` 时返回 gzip，解压内容与未压缩响应一致；拒绝 gzip 时保持原文。订阅 `/api/events` 时首个事件立即到达，且没有压缩缓冲。
- 实时推送短时写满后能恢复；下一帧会让待发送数据超过 256 KiB，或背压持续 20 秒时，只关闭这条订阅并移除监听和定时器。正常订阅继续按序收事件，日志不含事件正文。
- 自动回归：`test/context/sources/import/ingest-queue.test.ts`、`test/kernel/runs/run-queue.test.ts`、`test/kernel/http/http-compression.test.ts`、`test/kernel/http/server-event-stream.test.ts`，以及既有 `test/threads.test.ts`。

## 定时规则群聊投递（2026-10-26）

- 已采集但没有助理会话的项目 A 群：在“发到”搜索群名可选；保存后重新打开仍显示目标，保存本身不发送消息。机器人需已在群中。
- 触发后运行的发送权限只包含目标群；选择其他机器人所属会话时沿用该机器人。
- 旧定时规则设置直接回复但缺少投递会话：触发记录明确报错，不启动 Agent，不把“禁止发群”当作用户要求，也不改为私发。
- 不接管访客会话；未知群和个人采集的私聊不能通过群聊入口建立投递目标。

专项回归：`test/loops/rules/rule-destinations.test.ts`。全量检查通过 74 个测试文件、438 项测试；浏览器验证选群、保存回读，1440 / 390 宽度无横向溢出；未向真实群发送消息。

## 独立评审修改继续下一轮（2026-10-26）

- 从网页发起分支评审，按意见修改一轮，再在修改运行中补充要求并继续：沿用第一轮工作区、最近编码会话、模型、检查命令和原评审关联，不要求转到问答重新交办。
- 连续点击提交：已有排队或执行中的轮次时拒绝重复启动；第三轮仍沿用第一轮工作区。
- 工作区缺失或任一轮已应用 / 丢弃：明确拒绝，不新建工作区假装继续。失败请求保留原确认入口和问题决定。
- 专项回归：`test/loops/coding/review/review-fix.test.ts`；不自动重放用户在真实评审里的修改请求。

## 应用编码改动到原目标分支（2026-10-26）

- 从 `feature/refund` 交办并续轮，主目录仍在其他分支。两轮的补丁可分别回看。从旧轮次预览或应用都会提示转到最新一轮，保留编码工作区。
- 在最新一轮点应用，确认框显示原目标分支及接收目录。确认后自动复用目标分支工作区，或建立接收工作区，不要求手动切分支。
- 目标分支只有远端记录：建立对应本地分支和接收工作区；已有本地分支则直接检出该分支，不能落在分离 HEAD。主目录分支、文件和索引不变。
- 目标分支已有工作区：应用到该目录，保留不相干的本地修改；真正不能干净应用时报错，编码成果保留。
- 多仓库中一个预检失败：所有仓库均不应用，并清理这次新建且未改动的接收工作区与分支。
- 应用成功：保留接收工作区、显示分支和可复制目录，不自动提交或推送；清理编码工作区。从评审页查看文件时读取接收目录。旧轮次不能再次应用同一补丁。
- 新的 HEAD 编码交办记录原分支；旧分支任务及续轮从首轮请求或工作区记录恢复目标，旧的无分支记录的 HEAD 任务沿用原兼容行为。
- 回归：`test/loops/coding/git/code-worktrees.test.ts`、`test/loops/coding/review/branch-review.test.ts` 使用临时 Git 仓库；没有替用户应用真实补丁。

验证结果：全量 75 个测试文件、444 项测试通过；真实 Codex gpt-6.1-sol / low 在隔离仓库通过正式工具应用到原分支，返回接收目录并说明未提交，主目录分支和文件保持不变。1440 / 390 宽度验证确认目标、结果位置和长路径换行，无横向溢出。

## 应用后提交与推送（2026-10-26）

- 应用后在运行详情看到目标分支、HEAD、已暂存与未暂存文件数；展开文件与差异，填写提交信息，选择“提交”或“提交并推送”。只提交暂存区，后续未暂存修改和新文件保留。
- 提交成功显示 commit；推送固定到 origin 的原目标分支。主目录分支不变，没有新建远端其他分支，也不强推。推送包含分支上此前尚未推送的提交。
- 暂存内容、HEAD、目标分支或推送地址变化后，旧状态不能继续操作；仓库有合并 / 变基 / 冲突时拒绝。
- 用本地裸仓库模拟远端拒绝推送：本地提交和记录保留，页面报错；修复后“仅推送已有提交”成功，不生成重复 commit。commit hook 失败同样保留待提交修改。
- 多仓库分别提交、分别显示结果。原运行和续轮可读取同一接收工作区的操作记录。
- 主助手先 `code_git_status` 阅读暂存 diff，再用 `code_git_action` 传回 state；工具、网页共用逻辑。访客、超出空间和只读空间不能写入；编码结果的自动交接和规则运行不能直接调用 Git 写工具。
- 新交办指定同一分支后包含本地 commit，无需先 push；不包含未提交修改，不自动拉远端。接收工作区继续保留。
- 回归：`test/loops/coding/git/code-git.test.ts`；所有提交与推送使用隔离仓库和本地裸远端。

验证结果：全量 76 个测试文件、453 项测试通过。真实 Codex gpt-6.1-sol / low 经正式工具读取暂存差异、提交并推送到隔离的本地裸仓库，未暂存笔记保持未跟踪。网页 1440 / 390 宽度检查及提交、单独推送操作通过，无横向溢出。

## 事项搜索、记忆里的引用、运行写下的东西、更新原通知、配置合并保存（2026-10-28）

- 事项页：右上角“新建事项”打开弹窗（回车添加，Shift+回车换行，输入法选词的回车不提交）；下面的搜索框按标题、详情、等待对象查，搜索时连已完成的也查，请求进行中框里转圈，没有命中时说明“没有含…的事项”。
- 记忆正文里的 `[[cases/…]]`、`[[空间:页面|文字]]`、`[文字](src:…)`、`mem:…` 可点，在本页的引用抽屉里打开（抽屉里的记忆也一样，逐层返回）。
- `Ctrl K` 搜索：输入后到结果回来之前显示“搜索中…”和转圈，旧结果变淡；不会先出“没有直接命中”。记忆页的搜索框同样转圈。
- 问答里一轮回答下面列出这次运行写下的东西（工作文件、记忆、页面、事项、规则可点开，写在别的空间的标出空间）和“运行记录”链接；运行记录页不再受当前空间限制就能从这里进入。
- 让助理发一条需要你授权的通知（`notify` 返回 id），授权完成后它用 `replaces` 发结果：飞书里原卡片变成结果，不另发；网页通知里原通知标为已读。原通知在免打扰时段被暂缓、还没发出时，不再补发它，只发结果。
- 服务运行时手改 `config.json`（或在另一个终端跑 `omem setup`、`omem agents add`），然后在网页改一项设置：手改的内容还在，网页改的那一项也生效。
- 手改的 JSON 没写完或合并后校验不通过，再保存其他设置应返回 409，文件原样保留。单项修改等候期间有人改过文件，同样拒绝覆盖。
- 回归：`test/kernel/asks/notify/notification-card.test.ts`、`test/kernel/runs/run-writes.test.ts`、`test/kernel/config/config-merge.test.ts`、`test/kernel/modules/settings/config-file-save.test.ts`。
- 飞书里问一个问题：回答卡片底部有小字“id r… · codex · gpt-6.1-sol · low”（按运行记录显示；未指定模型或强度时标“默认模型”或“默认强度”，无 AI 记录时只显示 id；群里别人问、访客、后续投递和规则回在触发消息下的结论也有）。触发兜底时显示兜底后的 AI，进度卡片更新失败后新发的答案仍保留尾注。把这行整个复制到 `Ctrl K`：第一行是这次运行，回车打开运行记录，“这次写下”列出新建 / 更新的工作文件、记忆、页面、事项、规则，点开就是。把 `src:…`、`mem:…`、事项 id 粘进去同样直接命中。
- 私聊里让助理“先触发一次授权”：发的是可更新的卡片（`lark_card`，不填 chat_id 就发到本私聊），授权完成后原卡片改成结果，不另发通知。
- 开启访客提问，让一个没登记的同事在群里 @ 机器人提一个会被拒绝的请求（比如改一张表）：群里回“需要机器人的主人同意，已经去问了”；你在群里就看到一张只有你能看见的卡片（不在群里就在私聊收到），写着群、谁、请求和拦下的理由。点“同意这次”：卡片变绿，助理在群里回复那条消息处理它；点“不同意”：卡片变灰，群里没有动静。运行记录页切到“所有空间”能看到这条 guest 运行和“本人同意 / 没有同意”的记录。

## 会议规则：入会时拉机器人进会（2026-10-28）

- 前提：lark-cli 的应用开通用户身份 `vc:meeting.meetingevent:read` 并在“事件与回调”订阅 `vc.meeting.participant_meeting_joined_v1`、`…_ended_v1`；机器人应用开通 `vc:meeting.bot.join:write`、`vc:meeting.meetingevent:read`（回答提问再加 `vc:meeting.message:write`），数据范围配成“会议的归属者 包含 与应用的可用范围一致”并发布。
- 规则页新建规则，触发选“我加入会议时”：条件字段只剩会议标题、会议号、参会人、参会人数、主持人，人数可选“≥ / ≤”；动作默认“拉机器人入会”。保存后“飞书权限”一节列出缺的权限和链接（lark-cli 应用的链接是用户身份，机器人的是应用身份；登录没授权时链接是授权确认页），以及数据范围、会议开关两条注意事项。对助理说“以后我开评审会就把机器人拉进去记录”，它建的规则回复里也带这份检查。
- 启用规则，自己开一场标题带“评审”的多人会议（打开 AI 纪要和“允许智能体加入”）：一分钟内私聊收到“要把机器人拉进会议吗？”卡片，写着会议、会议号、人数、规则、要拉的机器人和之后做什么。点“这次不用”卡片变灰；另开一场点“拉进去”：机器人出现在参会列表，卡片变绿写“已把 … 拉进会议；开始记录会议”。别人点这张卡片提示只有你能处理。
- 会上说几句话、在会中聊天发一条、共享一篇飞书文档：几分钟内材料页出现“会议：标题（日期）”，按时间列出转写（同一句话不会因为识别修订出现两遍）、“（会中聊天）”、加入 / 离开、开始共享；共享的文档单独导入同一空间。
- 规则选了旁听：别人在会上点你的名问问题时，几分钟内收到通知（谁问的、问了什么、建议怎么回）；平常没有通知。勾了“回答会上叫机器人的提问”（默认主助手查、“先给我看”、每场最多 5 次）：同事在会中聊天发“@机器人名 退款回调为什么重试了三次？”，一两分钟内你和机器人的私聊收到卡片，写着会议、谁问的、问题和拟回答（200 字以内，带代码位置或文档名），注明“主助手按你的权限查的”，会里还没有任何消息；点“发到会里”，机器人在会中聊天发出这段回答，卡片变绿；点“不发”卡片变灰。在“也叫它”里填“助理”并勾“说话时叫它也算”：口头说“助理帮我查一下发布计划”，十几秒后同样收到卡片。会上只是提到机器人（“小助理也在会里”）不起运行（决策模型判断不理，会后纪要里写原因）。“谁来查”改成“只读开放空间”：问你个人空间里才有的内容时答“查不到”。改成“直接发”：提问后机器人先回一个“稍等”表情，再发回答；一分钟内再问不回答。改成“只有我”：同事叫它不回答。你在会中聊天发 `/ai 停`，机器人回一个 OK 表情，之后叫它不回答；发 `/ai 继续` 恢复。到每场上限后不再回答。选了旁听并打开“会上主动查”、性质选“需求评审”：评审时有人说“现在退款是同步调银行的吧”，几分钟内收到“会上提到的，我查了一下”卡片，写着查到的现状和依据、可以发到会里的两三句；点“发到会里”由机器人发出；同一点不会再交，到每场上限后不再交。会后的纪要或通知里列出机器人回答了谁、回答了什么、没回答的提问和原因、主动查了什么；`audit_events` 每发一条有一行 `lark.meeting-answer`。
- 你离开会议：机器人随后离开；会议结束后收到一份简短纪要的通知，材料写上结束时间并进入整理；妙记生成后（通常十几分钟）补进同一份材料的“妙记”一节，妙记列表里不再另出一份。
- 会议没打开“允许智能体加入”时：收到“机器人没能入会”的通知，写明要检查会议开关、密码、等候室。
- 回归：`test/adapters/channels/lark/meeting-rules.test.ts`。

## 会议规则按条件确认（2026-10-29）

- 用原话“当我进入会议时，自动拉我的机器人进来，若人数大于等于 30 人，先发卡片问我，否则直接拉进来”生成：只得到一条未启用的会议规则，整条规则无人数过滤；入会确认选“满足条件时询问”，确认条件为参会人数 ≥ 30。可编辑、保存、重新打开。
- 分别以 29、30、31 人试运行：29 人显示直接加入，30、31 人显示先问；没有发卡片或入会请求。实际触发时同样判断，卡片确认后才入会。
- 读取参会人失败、没有参会人事件时，显示人数未知并先问；确认条件含取反也不把未知人数当 0。确认卡片生成后修改规则或人数，不改变已保存的决定。
- 旧规则的始终询问、直接加入保持原意；不拉机器人时不发确认卡片；确认条件拒绝非会议字段和空组合。
- 验证：`LANGUAGE=C pnpm run check` 通过 94 个测试文件、553 项测试、类型检查与构建（LANGUAGE 固定 Git 输出语言），文档站构建通过；真实 Codex gpt-6.1-sol / low 用上述原话和“标题限定 + 参会人或人数条件”分别生成单条未启用草稿，人数边界判断正确；1440 / 390 宽度实测切换确认方式、编辑阈值、保存回读和试运行，无横向溢出。真实会议待验。

## 会邀人数、在会议里拉机器人（2026-10-30）

- 规则的确认条件选“会邀人数 ≥ 30”：参加一场日程邀请了一个大群的会议，入会时就先发卡片（卡片上写“在会 N · 会邀 M”）；一场临时会议（没有日程）显示会邀人数未知并先问；规则页“用最近的会议试一试”列出两种人数。
- 在会人数不算机器人：拉了机器人的会议，在会人数比会议里显示的少一（或少机器人的个数）。
- 机器人的应用订阅“机器人被邀请入会”后，在会议里从参会人列表邀请 omem 的机器人：本人邀请的几秒内入会并开始记录，点名它的问题会在会中聊天回答；同事邀请的，本人先收到卡片，“拉进去”后才入会。
- 带旁听 Agent 的会议规则：会上有人点名问本人、分给本人待办，本人在会上收不到任何提醒；会议结束后私聊里收到一份纪要，先列这些和本人有关的事，最后是处理建议和 1–3 个按钮，点一个助手就接着做。会议没开 AI 纪要时，通知说明要主持人打开。在半小时的重试期内打开后，机器人下一分钟自动入会，原通知更新为“已入会”。
- 旁听节奏（2026-11-19）：规则里“会中”选“分段看”、每 5 分钟或攒满 60 行（默认）。一场一小时、一直有人说话的会，运行页里这场会的旁听运行约十来条，不是每两三分钟一条；配了决策模型时，大段和本人无关的讨论不起运行，服务日志里有“预筛跳过”，设置 → 后端与模型 → 决策 的“旁听预筛”有记录；跳过的那段在下一段运行的输入里仍然能看到。改成“只在会后处理”：会中没有旁听运行，会后照常收到纪要。“同一会话最多连看”设 2：第三段的运行输入里没有 `resumeSessionId`，任务开头有“前面几段你已经记下的”。
  - 回归：`test/adapters/channels/lark/meeting-rules.test.ts` 的 “how the listening agent paces itself”（间隔与行数、只在会后、预筛跳过后并入下一段、换会话带上已记下的事）。真实会议待验：预筛对口头点名本人的识别率。
- lark-cli 的应用没订阅入会事件时，规则页权限检查不再显示“正在接收你入会的事件”，而是一条说明：每分钟查一次代替、订阅链接；入会仍然会被发现（最多晚一分钟）。
- 回归：`test/adapters/channels/lark/meeting-rules.test.ts`（会邀人数：群展开、去重、拒绝和会议室不算、先用已采集的日程、没有日程为未知；本人 / 别人在会议里邀请）。真实会议待验：日程参与人和群成员接口的返回结构（样本在 `lark_meeting_samples` 的 `agenda`、`attendees`、`chat-members`、`invited`）。

## 附件压缩（2026-10-30）

- 没有 ffmpeg 的机器：设置 → 占用 → 压缩附件显示“安装 ffmpeg”，点了以后显示 osdk 的输出，装完显示版本和可用编码（WebP、AV1、Opus……）。`omem setup ffmpeg` 同样能装。
- 关掉“压缩后删除原文件”，有损、先试 20 个：结束后“已压缩 N 个文件：X → Y”，材料还在；点群聊里的图片和视频、文档里的图片，看到的仍是材料。点“删除这些材料”确认后再点，打开的是压缩件（图片清晰、视频能拖动进度、音频能播放），下载名换成新扩展名。
- 再跑一次同样设置：已压缩和没压小的都不再处理；换成“省空间”会重试之前没压小的。
- 无损只列出 PNG/BMP/TIFF/GIF 和 WAV；视频在无损下不处理。
- 压缩中点“停止”：当前文件丢弃，已完成的保留。再统计一次占用：压缩件算在材料的来源下，不出现在“没有引用的文件”里。
- 同时压缩选 4：进度下列出 4 个正在处理的文件；压缩中改成 1，做完手上的之后只剩 1 个在跑。
- 压缩中重启服务（或直接杀掉进程）：启动日志有“继续上次没做完的附件压缩”，页面显示“接着做过 1 次”，计数接着上次的；`files/.compressing` 被清掉，`file_variants` 里没有 pending。
- 点“停止”后出现“继续剩下的 N 个”，点了从没做的开始，不重做已完成的。有失败的文件时出现“重试之前失败的”。
- 打开“新下载的附件自动压缩”（有损 + 删除原文件时先确认）：已有的文件不动；之后群里发一张大图，一分钟内被压缩，任务标为“自动压缩新文件”。表单改了以后出现“改用上面的设置”。`omem setup ffmpeg --concurrency 2 --auto off` 改设置并打印结果。
- 回归：`test/kernel/base/media.test.ts`（编码方案、候选与重试规则、按原名打开压缩件、重新下载不写回材料、真 ffmpeg 端到端：并发、中断后接着做、自动压缩）。

## 附件压缩按内存排队（2026-12-09）

- 放一个 8K 视频（`ffmpeg -f lavfi -i testsrc2=size=7680x4320:rate=30:duration=3 …`）进 `files/`，长边上限选“保持原尺寸”压缩：压缩件是 3840×2160；`ps` 里 ffmpeg 带 `-svtav1-params lp=N`（N ≤ 6），峰值内存约 5–6 GB（改动前同一个文件 24 GB、近 1,900 个线程）。
- 同时压缩选 8，放 8 个 8K 视频：同一时刻只有一个在跑 4K 编码，其余在进度下显示“等内存”；整段时间可用内存不低于总量的 15%（最多留 8 GB）。
- 压缩中用别的程序把可用内存吃到总量的 5% 以下：占内存最多的那个 ffmpeg 被停下，该文件记为失败，错误写“压缩时可用内存只剩 …”；其他文件继续。
- 压缩中直接杀掉服务进程再启动：当时正在压的文件排到最后、一个一个单独压；同一个文件在压的时候第二次被打断，启动后它记为失败（“服务两次在压它的时候中断”），不再自动压，勾“重试之前失败的”可以再试。
- 回归：`test/kernel/base/media.test.ts`（4K 上限、内存估算、等内存、内存不够时停下、两次中断后放弃）。

## 占用统计（2026-10-30）

- 设置 → 占用 → 开始统计：按钮变成“统计中…”，期间其他页面照常可用；完成后显示数据目录总大小和各顶层项（数据库、附件、知识库、运行目录、工作区、网页版 VS Code……）。
- 附件卡片“按类型 / 按来源”切换：群里发过视频的，视频算在“群聊和私聊附件”下；读过带图片的飞书文档的，图片算在“在线文档里的图片和附件”下。“最大的 30 个文件”能点开原文件。
- 数据库卡片按模块排列，点一行展开到表（行数、表大小、索引大小）；“材料按类别”分出文档 · 链接、聊天 · 飞书、代码 · 目录等，正文、切块、向量分色。
- 重启服务后再打开，上次的结果还在（统计时间不变）。
- 回归：`test/kernel/db/storage.test.ts`（附件来源与类型、表归模块、材料类别、子进程统计并保存）。常驻服务器上的真实数据待看。

## 说明每个会话只发一次（2026-10-30）

- 交办一个编码任务，评审要求修改后续轮：Codex（codex-acp 2.5 以上）的会话里，omem 的说明在 developer instructions 里，各轮的用户消息只有“现在：…”和这一轮的任务；后端不支持系统提示时，第一轮消息开头是完整说明，续轮只有任务。
- 运行记录里续轮的上下文用量：一轮开头比上一轮结尾只多这一轮的任务，不再多出几千 token 的说明。
- 对话（网页、飞书）、后台整理、多 Agent 话题续轮照常；说明里不再有当前时间，回答里的日期按消息开头的时间换算。
- 回归：`test/kernel/agent/instructions.test.ts`（新会话带说明、续轮不带；声明 `systemPrompt` 的 Agent 收到不含时间的说明，恢复时再带一次）、`test/threads.test.ts`、`test/kernel/agent/sessions/background-sessions.test.ts`。
- 编码续轮换新会话：交办一个要改好几轮的任务，上一轮结束时编码会话超过 100K 上下文（运行记录里上下文用量），下一轮过程第一行是“上一轮的编码会话已有 …K 上下文，这一轮换新会话”，编码 Agent 从工作分支的提交接着改，不重做；没超过时照旧接着上一轮的会话。回归：`test/loops/coding/code-resume.test.ts`。
- 用相同空间和材料分别通过 ACP、豆包 CLI 和 OpenAPI 开新会话。核对 `prompt` 事件的 `omemAccess`、`localTools`、`systemSent` 和 `parts` 的字符数。云端首条消息保留空间说明，省去技能、工具用法和工作目录。ACP 恢复并重新发送系统说明时，`via=system`、`systemSent=true`，保持连接的后续轮为 `false`。固定预算和假接口检查见 `test/kernel/agent/prompt-budget.test.ts`、`test/adapters/backends/doubao/doubao-instructions.test.ts`。
- 长度预算使用固定空间、内置技能、三条偏好和一条经验。在 MCP、命令行桥接、无工具后端分别渲染每个角色的对话和后台说明，另测五个云端角色的只读 HTTP 场景。字符数超过对应实测值 64 时，测试报角色、场景和最长的三块。
- 同一个问答会话先提问再由唤醒接手，检查两轮的 `prompt.scene` 分别包含 `chat`、`background`，两轮运行类型都是 `ask`。在自定义角色或档案里用两行 `when:` 表示备选情形，同一行组合类型和否定，验证各场景的小节标题；把其中一个场景词拼错，保存应指出出错词，并保留原文件。手工改坏文件，加载应报错，重新提交正确的正文或原文后可以读。打开角色指向的工具分组，核对同名小节包含步骤。
- 分别用主机器人和沿用主助手的额外机器人接收带上下文的群提问。本人和同事各问一轮，两轮提示都应要求结合群上下文、直接回复并避免重复发群。同事提问的那轮还应说明由谁决定其文档的写法。假 ACP 回归见 `test/threads.test.ts`。
- 在空的临时库录入虚构的差旅规定。用真实 Agent 问住宿上限，核对工具记录和回答里的材料行号；再要求记住订房偏好，核对它在写入前读取 `memory` 分组，写入的偏好引用本轮消息。
- 说明按任务裁剪：编码交办的说明里没有“怎么写记忆”“事项与本人的回复”“按任务选择 AI”等小节，主助手的对话里都在；偏好与经验里只有编码 Agent 自己的和与任务最接近的 8 条共享的（有记忆向量时），不再有手机手势、值班排查这类无关记忆；技能目录里别的技能只有名字。回归：`test/kernel/agent/instructions.test.ts`、`test/context/profiles/profiles.test.ts`。
- 按评审修改只复审相关评审项：评审后只选“架构”提出的问题点“按评审修改”，下一轮（第 3、5…轮，`rereviewAllEvery` 为 2 时）只跑架构一项，评审理由写明；同时写了补充要求、或指定了之后各轮的评审项时照常全审；第 2、4…轮全部重审。回归：`test/loops/coding/code-steer.test.ts` 的 “fixing chosen findings”。
- 运行页“上下文”：打开一次编码交办的运行详情 → 活动，上方“上下文”标题行写模型调用次数和累计读入；展开后编码和每个评审项各一行：说明作为系统提示（或放在第一条消息）多少字、各部分字数和偏好条数，续轮那一轮写“接上会话，没再发”；调用次数、上下文起始 → 峰值、累计。390 宽度不横向溢出。2026-10-30 本机用真实 Codex ACP（gpt-6.1-sol / low）跑两轮编码验证：说明 2981 字作为 developer instructions 只出现一次，两轮用户消息分别 126 / 115 字，第二轮上下文 19.3K → 20.9K。
- 运行页“看提示词”：问答这类只有一个 Agent 的运行，“上下文”收着时标题行右边就有“看提示词”，点了不展开卡片、直接打开面板；编码这类有几个角色的写“展开看每个 Agent 的提示词”，展开后在某个角色那一行点“看提示词” → 右侧打开面板，“说明”和“这一条消息”各按小节列出字数和占比条，一级小节的字数含它下面的小节；点开一节是原文；在“在提示词里找”里输入一条经验里的词，只剩含它的小节并自动展开；切到“原文”是发出时的全文。一次运行里同一个角色发了多条消息时，顶上能切换第几条；接上原会话的那几条写明“这一条没有发”说明。把 `agents.promptLog.days` 之前的运行打开，面板写“原文已经清掉了”；成员打开别人的运行没有这个按钮，直接调接口得到 403。
- 技能目录按相关度自动带：配好向量模型、等技能向量算完（数据目录出现 `cache/skill-vectors.json`）后新开一个对话，问一句和某个技能说明相近的话 → 在“看提示词”里，“可用技能”一节只有技能名字和分组名、没有说明和文件路径，“这一条消息”末尾有“可能用得上的技能”，列着相近的那个技能和它的说明；接着问一句无关的话，这一条消息里没有这一节（技能有几十个以上时，哪怕有技能过了相似度门槛，只要没有比其余技能明显更近的也不带）；运行的事件里有一条 `skills`，写着技能总数、平均分和前几名的分数；再问回同一件事，已经给过说明的技能不再重复。新建一个技能后马上开对话，目录回到带说明的写法，向量补上后恢复只列名字。把 `agents.skillSuggest.enabled` 关掉，目录一直是带说明的写法。读一个带附带文件的技能，`read_skill` 的结果里写着文件所在的目录。
- 设置里的入口：设置 → 检索与记忆 有“每次运行带上的经验和技能”卡片，七项：经验的相似度门槛、技能说明按相近程度带（开关）、技能的相似度门槛、要比别的技能明显更近、每次最多带几个技能、保留提示词原文（开关）、原文保留天数。逐项改一个值，提示已保存，刷新后还在，同一页别的卡片和 设置 → 后端与模型 里的内容没有变；关掉两个开关后各自下面的数值行变灰。没有这一区编辑权的成员看到卡片标着只读。
- Agent 页分组和搜索：打开 Agent 页，“内置角色”下面是七个收起的分组和各自的个数，点开一组列出角色；从别处直接打开某个角色的链接时它所在的组是展开的。给一个档案的“分组”填“值班”保存 → 列表里出现“值班”组，再开另一个档案时表单下面能直接点选“值班”；清空后保存，档案回到最前面的未分组里，文件里没有 `group`。搜索框输入一个词：档案和角色只剩名字、用途或分组名里带它的，各组展开；切到“技能”标签后搜索框清空，输入词后跨分组列出匹配的技能并写明所在分组和用途，清空后回到分组树。刷新页面，各组的折叠状态和刷新前一样。

## 飞书里的引用与只读分享链接（2026-10-30）

- 设置 → 设备 → 网页地址 填好地址。在群里 @ 机器人问一个要查代码和日志的问题：回答里属于句子的引用是蓝色文字链接，句末的是 (1) (2)，没有 `src:`、`mem:`、标题堆在段尾；点代码或工作文件的 (1) 打开只读分享并定位到那一项，被引的代码行标黄，表格从表头开始。
- 会后助手在个人空间写好草稿，给整条材料链接加了一对反引号。会话里保存正常的材料引用，飞书里点草稿名打开需要登录的材料页，不生成免登录副本。其他运行写的文件、代码块里的示例保持原样。见 `test/adapters/channels/lark/lark-instance.test.ts`、`test/kernel/identity/shares.test.ts`。
- 回答引用了群里某句话：点它打开飞书会话并跳到那条消息；很早以前的消息（没有记下位置）第一次发送时用 lark-cli 补读位置，读不到时只打开会话。
- 在另一台没有令牌的设备（或无痕窗口）打开分享链接能看；把链接改掉一个字符、或把 `#/share/<令牌>` 换成 `#/runs`，看不到任何数据（后者要令牌）；`curl <地址>/api/shares` 返回 401。
- 实例主人在设置 → 分享查看标题、运行、群名、引用和打开次数。改成 7 天后，只有新分享按新期限失效。撤销后原链接显示“链接无效、已撤销或已过期”。
- 成员在账号 → 空间与分享 → 我的分享链接主动展开列表。只显示这个账号的分享，先列最近 200 条，点“加载更早的分享”可继续查看和撤销。筛选只看已加载的记录。
- 准备同一毫秒创建的 201 条分享，再加一条更早的。读完第一页后新建分享、撤销第一页末条，带上 `nextCursor` 请求 `GET /api/shares?cursor=…`，仍能看到剩余两条，不重不漏。末页 `hasMore=false`、`nextCursor=null`。别人的游标和空游标都返回 400，列表不带令牌、令牌哈希或快照正文。
- 清空网页地址再问一次：回答里代码、记忆这类引用直接省略，文档和飞书消息的链接照常。
- 给项目 A 的成员发起一次问答。排队后才授权的项目 B 不出现在引用链接或副本里。本人无法撤销成员生成的分享，成员自己可以。撤销项目 A 的权限后，原运行不能再生成同一份分享。
- 分享评审时，让评审和分享任务各能多读一个不同的项目。链接里只保留两边都能读的依据。复制期间撤销权限，不得生成新链接。
- 回归：`test/kernel/identity/shares.test.ts`（句中与句末、代码块不动、Wiki 小节、访客运行不复制个人空间、卡片多段共用一个分享、补读位置、来自飞书的消息、撤销与过期、免令牌接口只返回快照）、`test/adapters/channels/lark/lark.test.ts`、`test/context/items/item-evidence.test.ts`。

## 要本人回答的卡片分段写（2026-11-18）

- 让编码 Agent 用一整段五六百字的话报 blocked：工具退回，说明要第一句写卡在什么上、之后分段写现在、问题、做法、依据；按这个写后交得出去。`ask_user`、`stage_report` 同样。
- 飞书上编码修改项的卡片：第一行 `T<编号> · 标题`（不超过 60 字），接着加粗的一句问题和放得下的几段，其余在“更多情况”；完成标准和处理记录在另一栏折叠，本人原话和完成标准一样时只出现一次。
- 网页“等你回答”：第一句加粗，长的正文收起、点“展开全部”看完。
- `POST /api/asks/:id/question` 改写一张还在等的提问：飞书卡片原地更新，按钮不变。
- 侧栏有“流程”；事项列表里走流程的事项点开是流程页；从流程页“在对话里讨论”带过去的文字把输入框撑开。
- 回归：`test/loops/supervise/brief.test.ts`、`test/kernel/asks/ask-dismiss.test.ts`、`test/kernel/asks/asks.test.ts`、`test/loops/flows/flows.test.ts`。

## 事项的流程页（2026-11-18）

- 看板上点一个在走流程的事项：打开 `#/items/<id>/flow` 整页，不再回到事项列表的窄抽屉；今日页“流程里等你的”和飞书进度卡的链接同样打开它。
- 页面顺序：等你处理的（卡住或轮到你的段）→ 背景（事项详情）→ 每一段的结果全文，截图插在文字后、带说明 → 接下来的段 → 来源（事项材料，可点开材料）→ 折叠的流程记录。1440 与 390 宽度无横向溢出。
- 等你的段下写一句话：开始关卡按这句开始；“做完了，确认吗”按这句重做；卡住的按这句重开。飞书卡片上只回一句话不点按钮，效果相同。
- “在对话里讨论”打开问答页，输入框预填事项、阶段和这一段写的内容，空间切到事项所在空间。
- 回归：`test/loops/flows/flows.test.ts`（关卡上只写一句话）。

## 同一分支上几个事项的修改并在一次交办里（2026-11-18）

- 两个缺陷事项都要改同一分支，A 的交办在进行：B 的修复阶段把修改交给 A 的交办（带 `item_id`），不发卡片问本人；B 的事项页列出这次交办，交办做完评审通过后 B 的修复阶段也完成。
- 流程阶段的运行对项目下仓库的交办补充、续轮、按评审修改，不再报“仓库只读”。
- 回归：`test/loops/coding/delegate-scope.test.ts`。
- 两个流程的修复阶段几分钟内先后要在同一分支交办，第一次还在排队或准备工作区（还没有 worktree）：第二次同样被拒，提示续在第一次上，不会出现同一分支上两次各自的交办（`openDelegationOn` 也认还没建好工作区、请求的分支相同的交办）。回归：`test/loops/coding/git/delegation-branch.test.ts`。

## 同一次推送的几件事项一起回归验证（2026-11-19）

- 流程段写 `together: push`（只允许 `by: { run: … }`，写在本人承担或对象承担的段上时保存报错）。几件事项跟着的交办推到同一个提交，走到这一段时只开一个运行，标题“N 件事项 · 段名”，一分钟后开始；推到别的提交的照常各开一个。
- 这个运行里 `report_tests` 不带 `item` 报错，带了不在这次里的事项也报错；各事项的流程页只看到自己的用例。一件 `stage_report` 做完，别的件不受影响，仍在进行。
- 某件的流程停了：只从这个运行里拿掉它，运行仍为排队或进行中，其余事项照做。
- 回归：`test/loops/flows/flows.test.ts`（together: push）。

## 并进别的交办的修改没做时，流程不算修好（2026-11-19）

- 事项 B 的修改用 `continue_code_run`（`item_id` + `new_item`）并进事项 A 的交办，记成的修改项带 `origin.item = B`。这些项全部“不做”或“以后再做”时，交办结束后 B 的“修复”一段不算完成：停在“卡住，等本人”，写“这件的修改没做：T2：……”，不再往后走推送、回归验证。A 的修复照常完成。
- 有任一项做了，或没有记到 B 名下的修改项（旧数据、只是补充说明），按交办整体的结果走，和以前一样。
- 回归：`test/loops/coding/delegate-scope.test.ts`（被拒的并入修改）。

## 图片在页内预览；流程页截图收成网格（2026-11-19）

- 流程页、Markdown 正文里的图片、交办改动里的图片（改动前 / 改动后）、问答里发出去的图片：点一下在当前页打开预览，不开新标签；← → 或两侧按钮切换，底部缩略图条跳到任一张，Esc 或点空白关闭并把焦点还给原处；“原始大小”看长截图，“新标签”保留。
- 流程页每段的截图是一排小缩略图（顶部对齐，说明两行截断），1440 宽一行约五张，390 宽两列；只有一张时不铺满整行。
- 同一张图交了两次（`$OMEM_ARTIFACTS` 里的文件和带说明的那份）只显示带说明的一张；这一段重做过时，之前几次的截图（例如第一次卡住时的白屏登录页）收在“之前几次的截图（N）”里。回归：`test/loops/flows/flows.test.ts`（运行交了截图再报做完）。
- 交办的“等你决定”按 Markdown 显示（加粗小标题、列表、链接），里面裸写的 `src:<材料id>#L起-L止` 变成可点开的原文引用。
- 浏览器截图：`browser.mjs` 默认按 1440×900 开窗口，`browser.mjs shot <资料名> --out 文件` 截可见区域，弹窗、抽屉和本人看到的一样；`--full` 才截整页。用 `aad capture --role document` 截整页时弹窗只占上面一截，是因为弹窗按视口定位、文档比视口高。

## 放弃一个不用再答的提问（2026-11-18）

- “今天”页“等你回答”里一条助手的提问点“不用了”：从列表里消失，飞书里那张卡片变成已失效、写“本人说不用了”，按钮不能再点。
- 流程关卡、交办评审、方案确认这类卡片没有“不用了”；直接调接口返回 409。
- 回归：`test/kernel/asks/ask-dismiss.test.ts`。

## 运行交的截图按附件压缩设置压（2026-11-18）

- 设置 → 占用 里打开“新下载的附件自动压缩”并包含图片：流程阶段的运行交一张 PNG 截图后，事项页和运行页显示的是 WebP，`artifacts/<id>/` 下只有压缩后的文件；飞书卡片里照常显示。
- 关掉自动压缩再交一张：保持 PNG。小于“最小体积”的、压完没有小 10% 的也保持原样。
- 回归：`test/kernel/tools/artifact-compress.test.ts`（本机有 ffmpeg 时跑）。

## 流程进度卡和事项页带截图（2026-11-18）

- 缺陷事项走流程，“复现”这一段的运行把截图放进 `$OMEM_ARTIFACTS`（或 `attach_artifact` 带说明）后报做完：飞书里的进度卡在结论下面带最近 4 张截图，每张下面一行写它的说明；结论按“看到了什么 / 怎么复现 / 原因 / 要改什么”分段显示，不再压成一行。
- 网页打开这个事项，流程里点“复现”：“最近”下面有“截图 N 张”，点开看原图；关掉服务、清掉 `/tmp` 后仍在（存在数据目录 `artifacts/` 下）。
- 卡住时同样带上截图；开始、关卡、本人自己的操作仍不发卡。
- 图片传飞书失败时卡片照发，只是没有那张图，日志里有一行“没传上飞书”。
- 回归：`test/loops/flows/flows.test.ts` 的“运行交了截图再报做完”。

## 流程里的一段交办到业务空间下的仓库（2026-11-18）

- 缺陷事项在业务空间里走流程，到“修复”这一段时，运行用 `delegate_code` 交办到这个业务空间下的前端仓库：交办建好（返回运行号），不再报“空间 … 这次只能读”。
- 同一个运行交办到不在这个业务空间下的仓库：仍拒绝；往仓库空间写记忆、页面：仍拒绝。
- 回归：`test/loops/coding/delegate-scope.test.ts`（改之前同一用例报“只能读”）。

## 浏览器资料的管理、临时资料和占用（2026-12-06）

- 远程页“浏览器资料”下面点“管理资料（N 份）”：右侧抽屉按最近用过排，每行是名字、大小、多久前用过；开着的标“开着”，临时的标“临时”，改过名的写“旧名 …”。顶上一句写共几份、多大、几份临时。
- 删除一份没开着的：确认框写明会删掉多少、不能恢复；删后目录没了，列表少一行。开着的那份删除和改名按钮是灰的，接口直接调返回 409。
- 改名 `a` → `b`：目录换名，`.omem-aliases.json` 有 `{"a":"b"}`；数据目录技能或记忆里写着 `a` 的，抽屉那一行下面列出来。助手 `browser.mjs open a` 打开的是 `b`，输出带 `renamedFrom: "a"`；远程页的链接 `#/remote?profile=a` 也打开 `b`。
- 临时资料：打开远程画面时新建一份资料，“保留多久”选“临时，留 1 天”，打开后 `.omem-profile.json` 有 `expiresAt`；抽屉里改成“长期保留”后它消失。把 `expiresAt` 改成昨天、关掉浏览器，一小时内（或重启一分钟后）这份资料被删，服务日志有一行“删除了到期的临时浏览器资料”；开着的不删。`browser.mjs open x --temp 3` 新建的同样是临时的，`list` 里带 `expiresAt`。
- 残留锁（Linux）：一份资料的浏览器被 `kill -9` 后（`SingletonLock` 和 `/tmp` 里的套接字文件都还在），远程页不勾任何选项直接打开这份资料能打开，不再报“owner cannot be verified”；沙箱里跑的运行结束后，它用过的资料里没有残留的 `SingletonLock`。锁的套接字还有人在听、或者锁是别的机器留下的，照旧报占用。
- 接管：助手（不在沙箱的运行）用 `browser.mjs open` 开着一份资料时，在远程页打开同一份资料，直接进入那个会话（没登记的在跑的浏览器则开一个新标签页接上），不报占用；关掉这个会话后浏览器也关了。
- 运行结束：助手开过浏览器的后台运行结束、或对话的 Agent 会话收起（`sessions.liveMinutes` 到时）后几秒内，`ps` 里没有这份资料的浏览器进程，资料里没有 `SingletonLock`；运行结束时本人正在远程页看着那个页面的，页面留着，离开后约 5 分钟浏览器关掉。
- 2026-12-06：前三条和临时资料的接口、`browser.mjs` 的别名和 `--temp` 由 `test/adapters/remote/remote-profiles.test.ts` 覆盖；残留锁三条测试只在 Linux 上跑。接管、运行结束释放和沙箱的正常关闭只在常驻的 Linux 服务器上验。

## 浏览器长期资料和网页操作沉淀（2026-11-18）

- `node skills/library/desktop-control/scripts/browser.mjs open t1 --url <本地页面> --header 127.0.0.1=x-test:1`：打印 `{profile, port, reused:false}`，资料在 `<OMEM_HOME>/remote/profiles/t1`；再执行一次打印 `reused:true` 并多一个标签页；`list` 列出它和端口，`close t1` 后 `list` 里端口为空。
- 本地页面里用 iframe、`a.click()`、链接点击、`window.open`、`location.assign` 打开 `testapp://…`：都不发生（iframe 没有 src），控制台有 `[omem] blocked opening another program`；同一页 `fetch` 到本机的请求带上 `x-test: 1`。
- 同一份资料第二次打开同一个大页面明显更快（2026-11-18 在 Linux + Chrome 121 + Xvfb 实测：一个脚本 1.4 MB 的登录页，新资料 55 秒出内容，复用资料 6 秒）。
- 内置技能 `desktop-control` 写着用这个脚本、一个账号一份资料、先找已有脚本、做通后用 `save_skill` 存技能和脚本（脚本里不写凭据）。已有数据目录里的同名技能不被覆盖，要的话手动合并。
- 待验证：在有真实窗口的机器上打开会弹“要打开 xdg-open 吗”的页面，确认不再弹（Xvfb 下没能复现这个弹窗）。

## 桌面与浏览器控制（2026-10-30）

- `omem setup desktop`：没装时经 osdk 装好 ai-auto-desktop 并打印“已安装 aad 版本”和环境检查（可用 / 降级 / 不可用及原因）；已装时再运行不重复下载。`omem setup` 的“要设置哪些部分”里有“桌面与浏览器控制”，开头一行显示 aad 是否装好；没有 osdk 时给出安装指引和发布页，不报错退出。
- `omem diag` 里 `tools.aad` 是 `{ installed, version, via }`；网页设置 → 设备 → 桌面与浏览器控制显示同样的状态，点“安装 / 更新到最新”后变成已安装。
- osdk 的 shims 在 PATH 上但没选用 aad 时（直接运行 `aad` 报 “no backend provides aad”），omem 启动的 Agent 里 `aad --version` 仍能运行（PATH 前面是 osdk 的安装目录）。
- 新增的内置技能到已有的数据目录：升级后重启，技能页出现 `desktop-control` 且带 `references/aad.md`；你改过或自己建的同名技能不被覆盖，别的内置技能不受影响。
- 让助理“看一下现在有哪些窗口”：它读技能后运行 `aad apps`，不点击不输入；让它“在浏览器里填表并点提交”：它先说明要点哪个元素，等你确认再动手，密码框不填。
- 扩展没连上（或只是要打开网页看看、不需要本人的登录）时让主助手“打开 example.com 看看标题”：`browser_tabs` 返回里带着改用 desktop-control 的提示（只在本机装了 aad 时），助手读技能后用 `aad omem-browser open` 或 `browser.mjs open` 打开并回答标题，不停下来让本人去连扩展。回归：`test/adapters/remote/browser/browser-bridge-tools.test.ts`（装了 / 没装 aad 的离线提示）。
- 回归：`test/kernel/base/desktop-control.test.ts`（技能播种与不覆盖、Linux 资产模板、假 osdk 的安装与按目录查找、失败垫片、PATH 注入）。2026-10-30 在 Windows 本机用 aad 0.0.2 + 无界面 Chrome（临时 profile，本地假页面）验证：`AAD_CDP_PORT` 下 `aad apps` 列出页面，`describe`、`do fill`、`do click`、`find`、`capture` 结果与技能里的写法一致。macOS、Linux 的安装路径（Linux 的 musl 模板、`osdk install` 的选项键）和桌面窗口的真实操作待在那两台上验证。

## 任务选型看时段、升级适配器（2026-10-30）

- 设置 → 后端与模型 → 任务选型的候选里写“工作日白天排队，晚上和周末优先”：主助手在工作日白天交办时选别的候选，晚上选它；说明里没有各模型的占用数字，交办前会调用 list_ai_backends（结果里有 now）。
- `omem peer call <设备> agent-upgrade '{"id":"codex"}'`：返回 codex-acp 升级前后的版本；对目录外或没全局装的后端报错。

## Wiki 多级目录、材料变化提示与自动检查、搜索命中呈现（2026-10-30）

- 用 `shelve` 预览反向链接，再收起两页。目录、空间页数、搜索和向量同步减少，原链接能打开正文，编辑返回 409。后台跳过同题提名，用户点名时提示可以恢复。用 `unshelve` 恢复，原路径被占的页留在收起列表，其余页原文和 ID 与收起前一致。只读成员可读，成员可在个人空间操作。见 `test/context/wiki/page-admission.test.ts`。
- 打开一页，更多 → 收起，写一句原因：目录里没了，左侧最下面出现“收起的 1 页”，这页标题下写着什么时候、为什么收的，没有编辑按钮。点“恢复”后回到原目录。1440 和 390 宽度各看一次。只读成员看得到清单，没有恢复按钮。
- Wiki 页左侧是目录树：路径 `a/b/c` 在目录 `a/b` 里；目录带页数，有页面引用的材料变了时目录和页面旁有黄点；目录可折叠，展开状态刷新后还在，换空间各记各的；筛选时只留匹配的页面和它们的目录；手机（390 宽）上点“目录”打开同样的树，没有横向滚动。页面很多（几百页）的目录滚动流畅。
- “N 页引用的材料已变化”提示在页面顶部（目录顶部也有一条，点它回到提示）：列出哪几页、变化的材料的标题，写明自动检查是开着还是关着、上次什么时候、几页在等；“现在检查全部”排一个检查运行，每页旁的“检查”只检查这一页。在设置 → 空间里关掉“材料变化后自动检查”后提示里写“自动检查已关闭”。
- 选一页近 30 天读过或搜到过的知识页，改动它引用的飞书文档或笔记。材料稳定半小时后，运行页出现“检查受影响页面”。定时巡检同一页一天内只查一次，同一空间间隔 3 小时，每批最多 10 页。聊天只追加消息时跳过。页面改写后或经 `confirm_page` 确认后清掉变化提示。
- 闲置知识页只标出变化的材料。定时巡检、目录同步和只返回搜索结果时都让这页等着。网页打开或用 `read_page` 读到时返回旧正文和重新核对提示，连续打开只排一次。数据页“留下了什么”可点开当前待改页和所选日期内实际补改的页，数量为零时隐藏。
- 两个窗口编辑同一页。先保存甲，再保存乙，乙收到 409，读入新版后仍能对照自己的草稿，合并后可以再次保存。未带基准的整页更新同样拒绝，新建不受影响。
- 核对草稿时改名、人工编辑原件、删除重建同文或撤销写权限。旧稿均不发布，原件、索引和写入回执不受旧稿影响。回归见 `test/context/wiki/pages/revision.test.ts`。
- 移动：页面头部“移动”输入新路径；`omem wiki move <空间> <旧> <新>`；`move_page`。旧路径的链接、记忆里的 `[[旧路径]]`、书签都能打开页面（地址栏自动换成新路径）；其他页面里的 `[[…]]` 改成新路径；自动更新页面链接时，已改名的材料仍保留原引用和行号，材料“已变化”的提示也还在；整个目录改名用 `from`、`to` 都以 `/` 结尾；目标已有页面、把页面放进另一个页面“里面”、`index` 都被拒绝。移动后再用 `write_page` 重写这页，旧路径仍能打开；以前重写时丢掉的旧路径，`omem peer call <设备> wiki-restore-aliases '{"space":"<空间>","dryRun":false}'` 补回后能打开（现有页面占着的路径不补）。
- 整理目录：目录旁的文件夹按钮 / `omem wiki organize` / 自动（顶层散落 ≥ 6 页，或某目录直接放了 > 40 页）：`wiki-organizer` 读标题按主题分目录，用 `move_page` 一批批移动，必要时为新目录写 `<目录>/index`（点目录名打开）；一轮没处理完会自动接着排下一轮；顶层的总览、入门页留着。规划和写作新页面时 slug 带目录，不放顶层。**真实 Agent 的分类效果待在常驻服务器的大目录上验证。**
- 搜索（Ctrl K）命中飞书文档：第一行是文档标题（不是链接），第二行是知识库路径 / 小节和链接（次要），摘录是匹配处周围的纯文字，查询词高亮；摘录里没有 Markdown 标记、HTML 表格标签和长链接；查询词在文档靠后位置时摘录也落在匹配处。页面、记忆、代码命中同样显示标题和所在位置。
- 回归：`test/context/wiki/wiki-tree.test.ts`（目录树、目录概况与整理判断、移动与别名与链接改写、冲突拒绝、工具）、`test/context/wiki/wiki-upkeep.test.ts`（稳定时间、批量、冷却、间隔、只追加的聊天、设置、防抖）、`test/context/search/search-present.test.ts`（去标记、高亮范围、摘录窗口）。

## 夜间复盘（2026-10-30）

见 docs/v2/loops/replay.md。

- 没给 replay-judge 选模型时：设置 → 自检与复盘 → 夜间复盘写着“先给 replay-judge 选模型”，带去 Agent 页的链接；点“立即运行”提示同样的话、不排任何运行；`omem replay run` 打印这句话；`omem peer call <设备> replays` 的 `status.notice` 是这句话；Agent 页打开内置角色 replay-judge 也有这条提示。
- 在 Agent 页给 replay-judge 选一个和主助手不同家的模型，保存后提示消失；选同一家时设置页写着“和主助手是同一家的模型”，但照常能运行。
- 每晚题数改成 2、选题范围改成 7 天、加一个题型、在“回答说没找到”的选轴顺序里去掉 R3、模型阶梯里加两档：刷新后都还在，`config.json` 的 `replay` 一样。
- 找一个本人加了负面表情、或下一句说了“不对”的问答，`omem replay run --run <运行id>`：运行页出现“夜间复盘（手动）”，下面两个“复盘重答”（基线、变体）和两个“复盘评判”；两臂的任务开头的“现在”是提问的时间，工具只有只读的十几个，没有写入、飞书、交办；结束后 `omem replay list` 列出这一题的轴、结论和原因。
- 把 `replay.plan.normal` 设为 `["I1"]`，对带了空间技能和技能目录的同一题连续两次指定 `--axis I1`。每次只少一段，两次关掉的段不同。数据页“知识用上了没有”按注入列出胜平负，输入 token 差值只算两边都上报的题。恢复默认计划后，正面反馈随机选轴也会跳过 I1。
- 泄题检查：提问之后本人纠正过、并补记了一条记忆的问题，复盘时两臂都看不到那条新记忆，也看不到会话里纠正那句（读那个对话材料时显示“这一段有 N 行晚于提问时间”）；两臂都不应引用它，引用了就记“作废（泄题）”。
- M1 变体胜时，原运行碰过的 Agent 写的记忆在“记忆 → 质量”里回到待复核，复核任务里写着“夜间复盘：复盘 rp…：去掉后答对”；基线胜时这些记忆记一次“帮上忙”，做梦任务的重复记忆对旁边写“复盘里帮过 N 次”。
- 开着“今天”（默认）时，复盘有等本人定的建议的第二天，“今天”最后一行写“复盘新提了 N 条改动，有空再看”，链到「进化」页，不另发清点卡。关掉“今天”（`notify.today`）时，第二天 9:30 的事项清点卡片有“昨晚复盘”一节（当晚没有复盘就没有这一节，只有复盘时也会发），S1 / S2 / R3 的建议每条有“采纳 · …”和“忽略”。两种情况下 Agent 页“夜间复盘”列表里都能采纳 / 忽略：采纳 S1 后那份材料变成“仅检索”，再点提示“已经处理过了”。
- 在 设置 → 自检与复盘 → 夜间复盘 打开定时：4:30 自动排题；有存量整理在跑时运行页显示顺延，20 分钟后再试。
- 跑过几次模型轴后，让助理“列出可用的 AI 后端”：做过 3 次以上对比的模型带 `replay28d`；助理交办时的任务选型说明里有“replay28d 只作参考”的一句，没有任何自动换模型。
- 回归：`test/loops/improve/replay.test.ts`（supersede 链与撤回、聊天截断、晚收材料、改过的文档、材料级别、引用检查与交叉检查、两种顺序的结论、记忆复核与帮上忙、建议采纳、卡片一节、选型证据、模型阶梯、未选评判不运行、按信号排序和每晚题数、不重复同一轴、经假 ACP Agent 的完整一题）。

### 候选技能复盘 K1（2026-11-14）

| # | 步骤 | 预期 | 状态 |
| --- | --- | --- | --- |
| RP-K1-01 | 准备一条等本人定的技能提案，名字、说明与近期问题匹配，手动 `omem replay run --run <运行id> --axis K1` | variant 记候选 id 和技能名；变体提示带技能正文（最多 6000 字符），模型、工具、视图沿用基线；材料与记忆仍只读 | 假 ACP 回归覆盖 |
| RP-K1-02 | 一个停用的技能挂在档案 A 上；target=档案 A 的技能提案用档案 B 的问题匹配；再试 target=assistant 的技能提案 | 停用的技能不是候选；档案 A 的提案只匹配档案 A 的问答，target=assistant 的只匹配主助手问答；向量阈值 0.5，无向量双字相似度阈值 0.2；一题不重复试同一候选 | 自动测试覆盖 |
| RP-K1-03 | 同一提案在两题复盘中胜出 | 每胜记 applied/helped；达到门槛且胜多于负时，提案走已有采纳路径并记 replay 归因（`resolved_by = replay:<复盘 id>`），技能启用，这次采纳不算本人亲手改；要换的正文是本人亲手写或改过的、或技能被本人停用时只记战绩，不替本人采纳；只发一次 later 通知；Agent 页显示“复盘 2 胜 0 负”“回放后采纳” | 假 ACP 回归覆盖；虚构数据页面已验 1440 / 390，无横向溢出 |
| RP-K1-04 | 提案连续两负且无胜；另把门槛设为 0 | 提案 rejected，说明“复盘里加上它两次都答得更差”，两条 hurt 保留；门槛 0 不自动采纳 | 假 ACP 回归覆盖 |
| RP-K1-05 | 使用旧计划且当晚没有 K1，准备未试候选、多个近期匹配问题和负面 / 纠正选题 | 至多替换最弱信号的一题，取候选最匹配的问题，不替换负面或纠正选题；旧计划不迁移 | 自动测试覆盖 |
| RP-K1-06 | 有一胜但尚未达门槛的技能提案超过 14 天（含曾提醒过的） | 不过期，也不继续发过期提醒；未胜出的旧提案仍按原规则处理 | 自动测试覆盖 |
| RP-K1-07 | 更新已有数据目录，检查内置技能；创建调研档案 | 补进 research / improve-loop，不覆盖已有；调研档案 traits=[research]、读工具、挂 research、从 Agent 页选只读网页搜索 MCP；内部名字与代码不进入外部查询，内部接法只写数据目录技能 | 播种自动测试覆盖；技能行为待本人实际任务验收 |

现有界面差异：技能页没有独立“停用”按钮，状态只有 active / draft；通知按需求保留“在 Agent 页的技能里停用”的原文。当前可删除技能，或在档案上卸下挂载。

## 需求树（2026-10-31）

| # | 步骤 | 预期 | 状态 |
| --- | --- | --- | --- |
| R0 | 在空间 A 打开需求点或其编码与评审，切到空间 B；再打开指向 A 的需求链接；另在需求详情请求尚未返回时切换空间 | 手动切换后地址为 `/reqs`，仅显示 B 的需求树，旧详情和编码关闭，迟到响应不切回 A；需求链接仍打开 A 的树和对应详情；1440 / 390 宽度无横向溢出 | 2026-11-03 浏览器双空间与迟到响应回归，1440 / 390 通过 |
| R1 | 在一个事项上挂需求文档，点“拆需求点”（可补一句要求） | 起一个“拆需求点”运行；结束后需求页出现系统 / 模块 / 页面 / 功能 / 测试点，标“待确认”，需求原文带 `src:` 引用；事项材料里多了“需求点”一组 | 真实模型待验 |
| R2 | 需求页改一个功能：先选“更正”改个错字，再选“业务变更”不写原因保存，写上原因再保存 | 不写原因时拦下；时间线依次是新建、更正、业务变更（带原因）；确认（含下级）后待确认标记消失 | 2026-10-31 预览中验过 |
| R3 | 把这个功能关联到另一个空间的需求点；交办这个事项 | 编码任务里有“需求点”一节（id、验收、测试点）和“关联的其他业务”；评审的需求拆分按需求点给变更点，需求页显示“最近一次评审：已实现 / 部分实现” | 真实模型待验 |
| R4 | 搜索框搜功能里的一句话；搜测试点里的一句话 | 前者命中需求点，后者不命中 | 自动回归 |
| R5 | 在 Agent 页给 req-splitter 挂一个技能（如内部测试平台生成用例），再拆一次 | 运行里照技能做，用例链接写回测试点 | 待验 |
| R6 | 本机 `omem tool --peer <它> run_agent '{"name":"assistant","task":"…"}'`，再 `read_run` | 立即返回运行 id；它那台出现“assistant（设备 <本机> 交办）”运行，完成后 `read_run` 看到结果 | 自动回归；真实设备待验 |
| R7 | 需求页搜索一个功能里的词；折叠几个页面后刷新 | 只显示匹配项和它的上级路径；折叠状态刷新后还在；打开一个被折叠的节点（链接或搜索结果）时，它的上级自动展开 | 2026-10-31 预览中验过 |
| R8 | 在需求页改掉、删掉几个拆分出来的点，再拆一次同空间的另一个事项；之后跑一次 req-splitter 的教练复盘 | 新的拆分任务里列出这些修改；复盘证据里有“确认几个、改了什么、删了什么” | 自动回归；真实模型待验 |
| R9 | 给一个拆好需求点的事项交办编码，等评审要求修改；打开需求页里这个事项的页面或下面的功能 | 运行在需求树所在的业务空间（事项本身在个人空间也一样；运行页按这个空间能看到）；“编码与评审”列出这次交办，标“等你处理 · 决定要改的问题 · N 个问题待定”，树上这个节点标“等你 N”；点开后在需求页里看到评审概览，能改 / 暂不改 / 不改、开始修改，开始后显示第 2 轮；回到需求点有“返回” | 2026-10-31 预览中验过（演示数据）；真实交办待验 |
| R9b | 一次直接提交在工作分支上的交办评审通过，在需求页打开它 | “编码与评审”里写“评审通过，可以确认推送”；打开后概览上方有“工作分支”：提交列表、在仓库目录检出、合并 / 变基、“确认并推送”，和运行页一样；推送后列表标“已推送”。打补丁式的旧交办有“应用到原分支”和“移到目标分支最新提交”，应用后下方是接收位置与提交 | 2026-11-01 预览中验过面板（没有推送） |
| R10 | 在评审概览里展开一个问题，点“改建议”，改写后保存；再点“开始修改” | 展开后顺序是问题、依据、建议；保存后显示“建议（你改过）”和“评审的原建议”，标题旁有“建议已改”，没定过的问题变成“改”；下一轮的任务里只有“建议（本人改写，以此为准）”，没有原建议；清空保存恢复原建议 | 2026-10-31 自动回归，预览中验过 |
| R11 | 打开一次评审拆了需求点的交办，在需求页左边点不同的需求点 | 树上每个需求点标这一轮的状态，没涉及的变灰，最下面有“需求点以外的改动”；点涉及的需求点，交办仍开着，“需求点”标签里只有它（含下级）的变更点和代码，第一处自动定位；点变灰的需求点打开它自己的页面，上方路径里的需求点也是，页面不卡；“变更 / 评审 / 活动”标签和运行页一样 | 2026-10-31 预览中验过（演示数据）；灰色节点和路径 2026-11-01 验过 |
| R13 | 同一分支先评审、后来另开交办（或一起改）改了其中一些问题，再打开旧评审 | 顶部写着分支上更新的编码，可点开；一起改过的问题标“修改中 / 已修改 / 已修改并应用”，不在待处理里、开始修改时不再发；别处改了的问题展开后点“已在新编码里改了”标上（可撤回）；在旧评审里提问，问题里写明以更新的编码为准 | 2026-10-31 自动回归，预览中验过 |
| R14 | 一轮评审没有需求拆分（外部 Agent 评审时没交、或只整理代码的交办），在需求页打开它 | 左边的树仍按需求点标状态，图例写“这一轮没有需求拆分，沿用「某次」第 n 轮的”；“需求点”标签用那一轮的拆分和代码，并说明这一轮的改动在“变更”里 | 2026-10-31 自动回归，预览中验过 |
| R15 | 打开一份评审，展开一个问题；点正文里的代码引用；再点“看不懂，重新描述”并发送 | 正文按小节显示（现在的实现、触发条件、问题……），小节标题都顶格（紧跟在列表后面的也是）；引用在正文里，代码、材料、记忆的引用都是同样的带下划线链接，代码引用点开是这次交办里的那段代码；“其他依据”只列正文没引用的；图片文件直接显示，二进制文件说明不能预览并给下载；助手读代码后重写这条，问题下面能展开“评审原来的描述” | 2026-10-31 自动回归，预览中验过 |
| R16 | 外部 Agent 编码过的交办，本人在网页上按评审开始修改；另有一轮在等外部 Agent 编码 | 新的一轮由这台机器的编码 Agent 做、这里评审；等外部 Agent 的那一轮显示“等外部 Agent 编码”，点“改用这台机器的 AI 编码”后接着同一工作区编码，交给它的问题跟到新的一轮 | 2026-10-31 自动回归 |
| R17 | 打开一次移动了文件、删了图片、改了二进制文件的交办或分支评审，看“改动” | 文件名前标“新增 / 删除 / 移动 / 复制 / 二进制”，移动的写出原来的路径；只移动没改内容的写“内容没有变化”；图片显示改动前后（删掉的显示删除前），其他二进制给下载；只改了权限的写出前后的权限 | 2026-10-31 自动回归 |
| R18 | 一份评审停在“等你决定”或结果卡片上，从网页开始下一轮修改（或勾上同一分支的另一份评审一起改）；再丢弃一次交办 | 首页“需要你回答”里这几份评审的旧卡片都消失（计划、结果、停下、重试都算）；丢弃后它所有轮次的卡片都消失；升级前留下的旧卡片在重启后清掉 | 2026-10-31 自动回归 |
| R19 | 在问答里交办一个有两三件事的需求，不给预算 | 运行页出现“修改项”：编码 Agent 拆成几项、估了轮数，每项一组提交；评审负责人写明这次让哪些评审项看什么；评审问题变成修改项自动改，提出它的评审项验证；改坏的那项下一轮前自动回退再做；只有业务上的取舍出现在“等你决定”；中间不用点别的按钮，最后只有一张“确认并推送”卡片 | 2026-10-31 自动回归（假 ACP Agent）；本机 codex-cli 在小仓库上走通（见 loops/coding/coding-loop.md 第 13 节） |
| R19a | 给修改项登记两个提交，其中一个被另一项以相同文件内容重新提交；再请求回退原项 | 自动判断不可单独回退；已排队的回退执行时也不创建提交。分支 HEAD、另一项的文件和工作区均不变 | `test/loops/coding/code-loop.test.ts` |
| R20 | 交办时说“最多推进 2 轮”；之后在运行页回答一个问题、加一个修改项、把一项回退并重做、点“我上次看过之后” | 推进到第 2 轮停下并通知“轮数用完”；回答或加项后马上开始下一轮并给一份新预算；回退的那项在下一轮开始前回退、再重做；“我上次看过之后”只显示上次看到的检查点以后的改动，看完后基准往后移 | 2026-10-31 自动回归（预算、回答、回退）；运行页在演示数据上看过 1440 / 390 |
| R21 | 在一个按修改项推进的交办上：运行页“检查点”里点某个检查点的“回到这里”；看改动时在一个文件上点“恢复成改动前”、在一段上点“回退这一段”；再在工作区里自己改一个文件不提交，然后加一个修改项 | 下一轮先做这些回退，每个是一个提交，回到检查点后之后完成的项显示“已回退”；只回退时不叫编码 Agent、不做评审；对不上的那一段变成一个修改项；自己改的文件记成一个“本人的修改”检查点，不算进新修改项的改动，编码 Agent 的任务里写着要保留 | 2026-11-01 自动回归（回到检查点、文件、段落、本人的修改） |
| R22 | 飞书里交办一个按修改项推进的需求；在 VS Code 打开它的工作区 | 进度卡片显示“修改项：完成 x / y”、没做完的项和现在在做什么，等你决定时写明；VS Code 侧栏“修改项”视图列出同样的内容和检查点，点一项用多文件对比看它的改动，右键回答、重做、不做、回退、回到检查点，标题栏加修改项、暂停 / 继续、“我上次看过之后的改动” | 2026-11-01 卡片自动回归；VS Code 在真实 VS Code 里自动回归（视图、多文件对比、暂停 / 继续） |
| R23 | 一个按修改项推进的交办里，编码 Agent 对某个评审问题拿不准 | 它用 ask_reviewer 问提出这条问题的评审项，运行列表里多一条“某某评审（被 编码 Agent 请教）”的子运行；修改项的记录里有问和答；之后这个评审项验证这一项时接着同一个会话 | 2026-11-01 自动回归（假 ACP Agent） |
| R24 | 交办一个有五六件互不相干的事的需求 | 运行页“后续任务”里出现“编码助手 1 / 2”的子运行，各自做分到的项；这一轮结束时它们的提交合进工作分支，每项仍是自己的提交；改到同一处时编码 Agent 解决冲突，解决不了的项下一轮重做；运行事件里有“已合并编码助手 n 的 x 个提交” | 2026-11-01 自动回归（假 ACP Agent，两个助手、两处冲突） |
| R25 | 编码 Agent 认为某条评审问题不成立，评审项看过后仍坚持 | 编码 Agent 第二次提异议时这一项显示“裁决中”，这一轮结束后评审负责人裁决：不做（问题标为驳回）、照改或交给你；裁决后再有异议就直接问你 | 2026-11-01 自动回归 |
| R26 | 按修改项推进的交办，评审问题交给编码 Agent 修 | 运行事件里在编码过程中出现“业务验证 T3（编码 Agent 接着做别的项）”；没改好的项在同一轮里改好（这一项的说明里有“验证没过，交回这一轮接着改”），不再多排一轮 | 2026-11-01 自动回归（假 ACP Agent） |
| R27c | 一个按修改项推进、直接提交在已有分支上的交办，运行页“修改项”里点“和分支比较…”，填 `origin/<上线分支>`；再在 VS Code 的“修改项”视图标题栏点同名按钮 | 先拉取这个分支，列出工作分支和它分开以后的全部改动（包括交办以前就在分支上的提交）；网页上选中代码能提问、要改；VS Code 用多文件对比打开，右边是工作区里的文件，能在上面问 omem、记修改点；下次打开时记得上次填的分支；填一个不存在的分支时提示“没有分支” | 自动回归（接口）；真实交办待验 |
| R27d | 一个已经确认推送的交办，在 VS Code 里和上线分支比较，在左右两边各记一个修改点、各问一个问题，点“开始修改” | 提问和修改点写明“改动前的版本 / 改动后的版本 + 提交”；不再报“已经应用或丢弃”，而是在同一个分支上开“接着改：…”的新交办（分支上还有没应用的交办时作为它的下一轮），新交办先拉 origin 上这个分支的最新提交再改 | 自动回归（接口）；真实交办待验 |
| R27f | 助手在对话里交办（`from_branch` 是之前为某个事项交办过的分支，没传事项）；编码 Agent 被要求“先拉最新代码”，另有一项被权限挡住 | 新交办记在原事项上，需求页和运行页都能打开；编码任务末尾有“宿主已做的 Git 同步”和 HEAD，编码 Agent 不再为拉取报阻塞；被挡住的项不给本人发卡片，这一轮结束助手的任务里列着它，助手 `settle_code_task` 重做后项回到待做；助手交给本人时才发卡片，之后助手处理掉，卡片变成已失效 | 2026-11-03 自动回归；真实交办待验 |
| R27h | 助手在对话里交办；编码 Agent 中途 `report_task(blocked)` 报“缺后端字段”，另一项验证 3 次没过；再试着 `report_task(owner)` 不带选项 | 两项在运行页显示“等助手处理”，本人收不到卡片和“等你决定”的通知；这一轮还在跑时助手已被叫醒（会话里一轮“修改项等助手处理”），没什么要说的就不发消息；不带选项的 owner 被拒绝；助手对同一项 retry 第 3 次被拒绝，只能带问题和选项交给本人或 skip；预算用完时助手 retry 不开新一轮；交办停下时助手的消息写明停下的原因和现在等谁，不说“等你回复才能续轮” | 2026-11-03 自动回归；真实交办待验 |
| R27j | 按修改项推进的交办，需求做完后评审提了“两个客户端同时复用请求 ID”这类现在碰不到的问题，又提了“T5 没改好”套着 T5 修了几层的问题；本人在对话里说“先推上去我试试”，之后确认交办，再在同一分支上交办一个新改动 | 前者在运行页“以后再做”里，写着要什么条件才会碰到，不挡完成；套到第三层以后的那项是“等助手处理”，助手判断后 later 或换做法；需求做完那次阶段评审后收到一张“需求做完了”卡片，不回复也照常改；可交付后又 3 次阶段评审还在提问题时交办暂停，助手的汇报用本人的话说能用什么、建议什么，不出现 T 编号；“先推上去”只推送不结束交办；新交办的回复写着接上了哪些没做完和以后再做的项 | 2026-11-05 自动回归；真实交办待验 |
| R27k | 在飞书话题群的第一条话题里交办，之后在第三条话题里对助手说补充要求（助手用 message_code_run 转给交办） | 助手的回复里说之后的结果发在这里、进度卡片还在原话题；之后每轮的结果、“有修改项等你处理”的接手汇报、等你决定的卡片都出现在第三条话题，不再回到第一条；再在第三条话题里说话不再重复提醒；定时唤醒（set_wake）仍按它定下的会话 | 2026-11-05 自动回归（网页会话代替话题）；真实话题群待验 |
| R27l | 按修改项推进的交办因“只剩打磨”或轮数用完暂停，助手把剩下的评审项都 later；另一次交办可交付之后本人又加了一项需求；评审负责人对同一条问题先 defer、又在同一轮改成 accept；R27k 之后，第一条话题里还排着的“交给助手”那一轮调用了 settle_code_task | 第一种暂停解除，收到“交办完成”的确认卡片，先前的“需求做完了”卡片关掉（交办确认或丢弃时也关）；第二种新加的项做完后才重新数打磨的次数，不会一做完就因打磨暂停；第三种是待做的修改项，不是以后再做；第四种结果和卡片仍在第三条话题 | 2026-11-05 自动回归；真实交办待验 |
| R27i | 交办最后一轮的阶段评审进行中重启服务；另开一个已推送的交办，它还有一张“等你决定”的旧卡片 | 重启后这一轮接着评审（不会不经评审直接“完成”），停止时正在跑的运行不记失败、重启后重新排队；已推送交办的旧卡片关掉。完成的交办在运行页点“重新评审”，开一轮只做评审，评审项看最后一个检查点的改动，旧的“确认并推送”卡片失效 | 2026-11-04 自动回归；真实交办待验 |
| R27g | 按修改项推进的一轮给了 5 项，编码 Agent 做完 1 项就结束发言；助手用 `continue_code_run` 说“接着推进、环境已好” | 同一会话里收到“这一轮还没做的项”接着做，直到做完或某次什么也没做成；一轮结束时没轮到的项回到待做、尝试次数不变，连续 3 轮没轮到才交给助手；助手的话不变成修改项，下一轮的任务末尾带着它；问本人的卡片写着完成标准、评审问题、每次的情况和编码 Agent 的说明 | 2026-11-03 自动回归；真实交办待验 |
| R27m | 仓库设了检查命令 `git diff --name-only $OMEM_BASE`（Windows 上 `%OMEM_BASE%`），交办一个改动；另一个仓库不设检查命令，按修改项推进 | 检查输出里列出这次改到的文件；运行页的检查一节有提交号和用时；评审的“活动”里各评审项不再跑整套测试，结论里提到检查结果（或在没设检查命令的仓库里核对编码 Agent 写的验证、不够时提“验证不足”）；没设检查命令的仓库在运行页有提示；逐项验证的材料里有“检查结果”一节 | `test/loops/coding/code-checks.test.ts`（OMEM_BASE、验证与评审材料里的检查结果、说明只给评审）；真实模型待验 |
| R27e | 按修改项推进的交办里，编码 Agent 用 `git add -f` 提交了一个被 `.gitignore` 忽略的生成目录；另一次交办做完所有项，但检查命令退出码不是 0 | 前者多一项“撤回提交了的被忽略文件”，写着哪条忽略规则、几个文件、举一个例子，评审项的任务里也有这一节；后者不显示“完成”，多一项“检查没通过”附命令和输出末尾；编码 Agent 把它交给本人（环境问题）后不再重复加 | 2026-11-02 自动回归；真实交办待验 |
| R27b | 按修改项推进的交办里，T5 在等你决定，下一次阶段评审的业务评审又提了同一件事 | 修改项里不会多出一个 T6：这条问题在“待处理问题”的“全部”里，标着 T5、“负责人：并到 T5”；已经做完的项问题又出现时，仍是新的一项，note 写是哪一项没改好；每条带修改项的问题都标着它的 T 编号 | 2026-11-01 自动回归 |
| R27 | 评审设置里配了轮换模型，评审负责人要求复看 | 阶段评审后运行页“后续任务”里出现“复看：业务（模型）”，和下一轮修改同时进行；复看的评审单独列为“业务（复看）”，用的是另一个模型；它的新问题加进正在编码的这一轮；运行页选“不复看”后不再复看 | 2026-11-01 自动回归 |
| R12 | 同一分支有两份没处理完的评审（如两个模型各评一次），在其中一份的概览里勾“一起看同一分支的其他评审” | 另一份的问题出现在列表里，标“另一份评审”；改 / 暂不改 / 不改、改建议记在它自己的评审上；“开始修改”只开一次交办，任务里两份选中的问题都在，两份里没选的都记成暂不改 | 2026-10-31 自动回归，预览中验过 |
| P4d | 仓库设置里填“设备的外部 Agent 可以运行的命令”（如 `test: npx vitest run`）；本机 `omem tool --peer <它> --model <模型> delegate_code '{"repo_spaces":["<仓库空间>"],"task":"…","branch":"<新分支>"}'`，等第一轮结束后 `code_workspace` 依次 brief、read、edit、run test、git commit、finish | 它那台的运行停在“等外部 Agent 编码”，期间它的后端没有新会话；越出工作区、改 `.git`、运行没允许的命令或带 shell 符号的参数都被拒；finish 后第 2 轮运行检查命令、显示 diff，停在等外部 Agent 评审；`review_task` / `submit_review` 交齐后出结论，本人在网页应用 | 2026-10-31 自动回归；真实设备待验 |

## 卡片回答、引用表格与编码接续（2026-11-03）

- 飞书中结束一轮提问后，点击确认卡片并附言“剩下的用表格一起列出”；后续回答在原聊天或话题出现。点建议也一样；卡片回答和普通消息合并时，只收到一份回答。
- 打开有 29 行表格的文档，引用从第 7 行开始到表尾：抽屉保留一个完整表格，整体高亮；切原文行号仍定位引用行。列表、代码块和引用块同样保持结构；1440 / 390 宽度无页面横向溢出。
- 编码交办来自对话：编码 Agent `report_task`(owner)、评审负责人 `rule_review` 带 owner、`rule_dispute` 判 owner、方案分歧时，这一项都进“等助手处理”，本人收不到卡片，助手被叫醒；助手按原需求定了的 retry，偏好类评审项 skip（对应评审问题记为驳回）或 later，需求漏掉的用 add 新增；助手 owner 后才发一张卡片，之后助手在后台 retry 被拒绝、卡片保持待答；本人在对话里回答、助手转达后卡片显示“已由助手转达…”。同一处助手放下两次后评审再提，直接成为“等你决定”。网页直接交办时仍直接问本人。2026-11-11 自动回归；真实交办待验
- 真正的业务取舍卡片：问题、记录入口和按钮在外，完成标准、完整评审及历次修复默认折叠；网页仍保留完整记录。
- 回归：`test/threads.test.ts`、`test/kernel/asks/asks.test.ts`、`test/loops/coding/code-loop.test.ts`、`test/context/sources/citations/cited-document.test.ts`。

## 代码锚点引用（2026-11-03）

- 已有代码材料时，让助手按代码整理确认表并写入工作文件：表内锚点使用 `src:<id>#L起-L止`，指向核对过的仓库、分支版本和行号；点击后在引用抽屉里打开代码材料。
- 只给 Git remote 和本地代码、没有已确认的网页地址时：不得套 `/blob/` 拼链接；尚未找到材料时可写“仓库 · 路径:行号”。日志、工单等外部系统确实返回的原始链接照常保留。
- 已验：真实 Codex `gpt-6.1-sol` 低 effort 在隔离示例上读取代码材料、写两行行为确认表，所有代码锚点均使用材料引用；已有材料修正后，浏览器验证可逐层打开代码并定位引用行。

## 需求切换性能（2026-11-03）

- 在含多次交办、每次多轮且补丁较大的需求之间来回切换：编码列表、轮次、问题数量、分支及应用状态保持完整；`test/context/items/req-work-summary.test.ts` 检查查询次数和传到 JavaScript 的数据大小，不随补丁正文一起增长。
- 为需求 B 的详情接口增加延迟，从 A 切到 B：右侧立即显示 B 的标题和骨架屏；B 返回前再切回 A，B 的迟到响应不能覆盖 A。同一编码内选择不同需求点时，编码面板与差异保持加载状态。
- `node scripts/bench-scale.ts --requirements` 输出规模、查询次数、p50 / p90；网页在 1440 / 390 宽度无横向溢出，演示截图 `requirements-loading` 只用虚构数据。

## 中断的提交拣选续轮（2026-11-03）

- 编码工作区中 cherry-pick 因冲突中断后重试原交办：启动时保留 HEAD、索引和已有改动，先交给编码 Agent 解冲突，宿主继续拣选后再进入正常编码。重试未带同步请求、远端没有新提交时也照常恢复。
- 多提交序列执行后续提交；冲突解决成空改动时跳过该步骤；解决不了时留下现场供后续继续，正常切分支不受影响。revert 冲突同样恢复。
- 自动化：`test/loops/coding/code-sync.test.ts`，包括真实 ACP 桥接的假编码 Agent 端到端续轮，以及无关改动保留。

## 编码过程中同步与等轮次结束

- 编码中向同一交办提交两次相同 `sync`，只登记一条；编码 Agent 下一次调用 omem 工具收到，调用后本轮显示 Git 带入的改动，远端和其他本地分支不变。评审时登记，下次开始编码时直接读到已合并的文件。
- 分别制造分支合并和放回未提交改动时的冲突：返回文件清单，带标记时不能继续，解决后同一轮完成；中止时原 HEAD、暂存和未提交文件都恢复。留到轮次结束的冲突按卡片继续或放弃。
- 同一会话对同一轮、同一目的设两次 `wake(on_run_end)`，只登记一个；未结束不叫醒，结束（含失败、取消）后带结果叫醒一次。参见 `test/loops/coding/code-round-sync.test.ts`、`test/loops/supervise/wakes.test.ts`。

## 切换、卡片与后台接续修复（2026-11-04）

- 运行详情和评审、Wiki、材料、事项、问答待确认列表、Agent 档案与规则详情丢弃旧请求的迟到结果，旧请求也不能结束新请求的加载状态。
- 飞书确认卡片不等待联系人查询；需执行宿主操作或批准工具时，先保存回答并返回回调，再执行后续操作，避免同步 Git 操作阻塞回调的超时计时器。后续失败写回卡片结果。
- 整群共用会话时，记录最近消息的话题位置；后续回复、通知和确认卡片沿用该位置。本人回到群外层发消息后恢复外层投递。独立话题会话仍分别投递。
- 新编码分支从 origin 声明的默认分支最新提交建立；正常续轮同步工作分支，omem 新建的分支再并入它切出的分支（`cutFrom`），本人选的已有分支（如发布分支）只跟它自己的远端，不并入默认分支；冲突沿用编码 Agent 处理流程。读取或更新远端默认分支失败时停止，不按旧版本继续。没有远端的仓库使用本地默认分支，没有默认分支才使用 HEAD。
- 规则助手自唤醒继承原运行的空间、工具限制、渠道范围和执行配置；唤醒其他档案不继承这些权限。

已验：真实 Git 临时仓库分别以 `main` / `master` / `preonline` 为默认分支，在远端领先、本地主目录未更新时开始新交办和同步已有工作区；浏览器拦截运行详情请求，让旧请求最后返回，1440 / 390 宽度均保持新记录结果，无横向溢出。飞书回归使用假客户端，不连接真实账号。

## ID 优先搜索（2026-11-04）

- 全局搜索直接粘贴运行、材料、记忆等的裸 id：精确命中先出现，其余搜索未完成时保持“搜索中”，完成后追加结果；旧的“运行 r…”和新的回答尾注整行仍可识别。
- 在命令面板用上下键选到最后一条，仍能看见选中的结果。点需求点，打开对应空间的需求节点。按编号或正文搜索有一项失败时，另一项的结果仍可用，点“重试”能再查。两项都失败时不显示“没有直接命中”。
- 在引用上打开搜索，按 Esc 只关搜索，焦点回到引用。关闭搜索后切换空间，不再查上次输入的词。浏览器用例见 `test/web/browser/navigation.browser.test.ts`。
- 运行页直接输入运行 id：先出现该条运行，再追加任务中引用它的其他运行，遵守空间、类型、状态和无事可报筛选；翻页不重复也不漏行。输入新关键词、切换空间或筛选后，旧请求不能覆盖新结果或清除新查询的加载状态。
- 回归：`test/kernel/base/id-search.test.ts`（识别、精确 API、筛选、缺失、主键索引）、`scripts/check-id-search.ts`（延迟请求下的先后呈现、加载状态、旧响应隔离、去重与分页，1440 / 390 无横向溢出）。
- `node scripts/bench-scale.ts --runs`，2 万条模拟运行、每条约千字任务正文、20 次测量：文本查询与计数 p50 / p90 为 72.223 / 76.713 ms；精确运行查询与计数为 0.094 / 0.106 ms；全局 id 查询为 0.105 / 0.137 ms。仅比较本机数据库路径，不含网络、渲染和模型检索耗时。

## 飞书选项卡片布局（2026-11-04）

- 两个短选项保持并排；五六个短选项每行最多两个；长选项单独一行，完整文字可换行，旁边点“选择”，不依赖悬浮提示。长短混排保持原顺序与编号，下一步建议同样分行，长建议旁边点“继续”。
- 输入框位于选项后，“用文字回答”跟在输入框后；没有选项时是输入框加“回答”。选项附言、纯文字回答、只允许选项的回调，以及批准/拒绝与理由均正常。
- `test/kernel/asks/asks.test.ts` 覆盖两项短选项、多项短选项、长短混排、六个长选项、纯文字、回调和字符转义；未向真实飞书账号发送测试卡片，实际客户端排版待验。

## 规则启用确认与卡片发送竞态（2026-11-04）

- 在会话中让助手保存一条规则：先保存为停用，回复送达后展示宿主确认卡片；点击“启用规则”返回时数据库与定时调度已启用，网页同步显示，不新增 AI 运行。点“先不启用”保持停用。
- 规则改动后，旧确认不能启用新内容；失败保留待确认状态。非本人、不同群和其他机器人的早到点击不能绑定卡片或修改规则。发送接口尚未返回时，合法点击也可执行；接口返回后不把已回答卡片恢复成待选。
- 回归：`test/loops/rules/rule-confirmation.test.ts`（慢发送时的选项/表单回调、回答先后顺序、直接启用、拒绝、快照与权限、定时状态）；既有 asks、threads、多机器人测试继续通过。真实 Codex（gpt-6.1-sol / low）在隔离库保存一条停用规则，只生成一张宿主确认，模拟本人点击后启用且运行数不增加。
- 浏览器用虚构规则在 1440 / 390 宽度验证实时状态与未保存编辑保护，无横向溢出；没有在真实群里发送测试卡片，未修改既有规则。

## 多人登录（2026-11-05，docs/v2/kernel/multi-user.md 第 1 期）

- 设置 → 成员 打开“多人登录”，飞书勾上；把页面给出的回调地址（`<网页地址>/api/auth/lark/callback`）加进机器人应用的“安全设置 → 重定向 URL”。没加时飞书授权页显示“重定向 URL 有误”，错误码 20029（2026-11-05 用常驻服务器的应用打开授权页看到，没有登录）。
- 从另一台机器打开网页：跳到登录页，点“用飞书登录”，在飞书里确认后回到 omem。本人第一次这样登录时直接认成本人（按 `lark.ownerOpenId`），成员页里本人多了一个飞书身份。本人没登录过、只给主机器人发过消息时，这条身份在第一次收到消息时补上（审计 `lark.identity.configured`），之后删掉 `ownerOpenId` 也还认得；本人账号停用或待激活时，这个 id 谁也不认。
- 同事第一次登录：看到“等待批准”；本人收到“有人申请使用 omem”的通知，在成员页点“批准”后，同事刷新即可用问答和事项，机器人私聊也认得他。批准前他私聊机器人按陌生人处理。（2026-11-06 常驻服务器上第二个人用飞书登录：账号先是等待批准，本人在成员页批准并把他加进几个业务空间，改动记录里有 user.approve 和 space.member；他的飞书连接只有身份，没有授权功能，成员读文档的权限检查还没走到。）
- 成员页生成邀请链接（选一个空间、可写），另一个人用它登录：不用批准，直接能读写那个空间；同一个链接再用一次提示已用过。
- 新账号设为“只认邀请”时，没有邀请的人登录被拒，提示要邀请链接。
- 把飞书设为主要登录方后：用其他方式建的账号再登录只看到“先绑定飞书”，绑定后恢复；之后用其他方式登录提示“请用飞书登录”。要绑的飞书账号已经属于别人时拒绝。
- 私聊机器人发 `/login`：收到链接；在飞书里点开（链接预览不会用掉它），按“登录”进入；同一个链接第二次失效；群里发 `/login` 只提示去私聊。
- 账号页能看到登录过的设备，“让它退出”后那台设备回到登录页；成员页停用某人后，他所有登录立即失效。
- 本机打开网页不用登录；配对的设备照常用。同一台机器上 nginx 反向代理（传 `X-Forwarded-For`）进来的请求要登录；关掉多人登录后恢复为以前的行为。
- 验证记录：`test/kernel/identity/auth.test.ts`（假飞书：令牌与 user_info；第二个登录方用测试里注册的假提供方）覆盖上面的流程；浏览器在 1440 / 375 宽度看过登录页、账号页、成员页，无横向溢出；没有连真实飞书做授权。

## 操作规则与审批（2026-11-21）

1. 用 `PUT /api/security/operation-rules` 添加一条命令正则，核对顺序、动作和原有规则的范围。网页从 `GET /api/security/command-rules` 读取审批人选项和平台。
2. 配置 `acme mr create` 需要审批，执行读子命令应直接返回。写操作等候期间批准一次，两个相同请求只能成功一个。换 cwd、成员或规则版本后再次询问。
3. 选择运行内放行，在该运行换参数仍可执行；结束运行后再发起应重新询问。用非本人账号提交长期选择应被拒绝。
4. 用带结构化参数的 ACP 权限请求分别命中拒绝和审批；批准后让适配器通过 PATH 执行该命令，核对真实输出和一张审批卡。超时后批准并原样重试也应成功一次，再次执行应重新询问。复用后台会话执行两个独立运行时，每个运行各有一张卡，执行审计归到当前运行。用仅有标题的请求核对原有行为。
5. 让工具规则分别命中 deny、approve、allow、log，核对调用结果、审批卡片及审计。通过旧工具设置要求每次问时，无规则命中或命中 log 均应先询问，批准后只执行一次。工具设置为做完告知时，命中 log 后应收到结果通知。
6. 放入测试规则包，核对发现时规则未生效。本人启用后在所选空间触发。更改包版本后核对差异，确认前旧规则仍生效。HTTP 规则的 enforcedBy 应为空。
7. 网页 设置 → 安全（`node scripts/doc-screens.ts --serve` 的演示数据里有五条规则和两个规则包）：点“＋ 规则”新建命令、HTTP、文件、工具各一条，上移 / 下移（键盘 Enter，焦点留在移动的那条上）、改一条的范围、关掉一条、删一条，保存后刷新都还在；HTTP 那行写“还没有执行点”。把整串参数的正则写成 `(unclosed` 保存，错误显示在那一行下面，收起后仍在。启用“acme 账单”时选一个空间，上面的清单多出两条带包名的规则；“acme 写操作”展开列出新增和顺序变化，点“换成新版”才换；停用后它的规则从清单里去掉。1440 和 390 宽度都不横向溢出。（2026-11-21 在演示数据上用脚本走过一遍，接口读回的顺序、范围、开关和包规则数都对。）
8. 设置 → 安全 → 记录：触发一次“要批准”的命令并批准、一次拒绝，各有一行（规则判定的写“某人的运行”，批准写批准的人），带规则的标题，点开看得到当时记下的内容和“看这次运行”。让“有人找你”发出一条回复、改一次空间成员，分别出现在“以你的身份”“成员与登录”里，群和成员显示名字。切到某一类只剩那一类；超过 30 条时“更早的”接着往前。用只有成员管理权限的账号打开，看得到各行但点不开原样内容；普通成员看不到这张卡，接口返回 403。
10. 以一个全局角色带 `users.manage` 的成员登录：左下角有设置入口，进去标题是“成员与记录”，只有 成员、安全、外观与说明；成员页能看成员、发邀请、点“能做什么”，安全页只有“记录”；地址栏改成 `#/settings?tab=agents` 落在成员页。普通成员没有这个入口。成员在新标签页直接打开 `#/runs/<他能看的运行>` 这类深链接，停在那一页，不被送回问答。
9. 网页请求（要带请求闸门的 aad）：写一条 HTTP 规则“某主机的 POST 要批准”，让 Agent 用 aad 在那个站点上做一次会发 POST 的操作。请求没有发出，审批卡片写着“方法 主机 路径”和所在页面，Agent 的动作结果里说明在等批准；批准后 Agent 重做那一步，请求发出，再做一次又要批准。改成“拒绝”后同样的操作直接被拦，Agent 得到规则不允许的说明。GET 和别的主机不受影响；删掉规则后不再拦。设置 → 安全 → 记录 里各有一行。没有 aad 时用 `test/kernel/http/http-gate.test.ts` 核对接口：范围、拒绝、正文字段、批准一次只放行一次、只认本机带运行令牌的请求。
11. 在含 GET、HEAD、埋点及两个不同订单号的录制中，要求取消订单须审批。核对一张草稿，显示所选请求、步骤、泛化后的接口和命中次数。选择不用后规则列表和 aad 的 `watch` 保持原样。再起草并点启用，规则排在覆盖该接口的放行规则前，`watch` 出现该主机和方法。成员调用工具或回答启用卡片应被拒绝。用例见 `test/adapters/remote/replay/recording-rule.test.ts`。
12. 将 `POST ^/api/` 下正文含 `state=open` 的请求设为放行。录制取消订单，正文同时含 `state=open` 和 `intent=cancel`。分别启用不限正文的取消审批草稿、只限 `intent=cancel` 的草稿。两次重放取消请求都应得到 `approve`。在第二种配置下，去掉 `intent` 再发，仍应命中原放行规则。

### 按运行的 Git 交换仓库（2026-12-05）

- 临时工作区另建分支、标签和远端引用。开放交换仓库后只看到交办分支与 `omem-exchange-base`，没有 origin 配置；默认包上限 50 MB，可改为 1 MB。
- 用真实 Git 提交并推送交办分支，工作区快进，运行事件写“云端推回 N 个提交”。推其他分支、标签、删除、强推、含 `.review-tmp/` 的历史和含 `Co-authored-by` 的提交均拒收。
- 工作区有未提交内容或历史分叉时保留原 HEAD 和文件，记录原因；detached HEAD 干净且可快进时能导回。超过一天的残留目录在启动清理。
- 真实 HTTP clone / fetch 用 Basic 凭据助手或 Bearer。缺票返回 401 并带 Basic challenge；只读票和默认 `none` 票不能 push，错运行、身份变化和空间越界返回 403。网页登录和 API 令牌不授予 Git 访问。
- 关闭 `agents.cloudTools.git` 时返回 404。成功、失败、取消后交换仓库消失，旧票返回 401 并提示“之前一次运行”；每次读写有 `via: git-http` 事件，记录中不含票。
- gzip 的 upload-pack 请求原样转发，收到真实 PACK 数据；拒收的 push 记失败，工作分支保持原值。
- 完整 CLI 与轻量 CLI 的 `git-credential get` 只输出 `username=omem` 和 `OMEM_RUN_TICKET`，`store` / `erase` 不输出、不保存；没有票时不借用 `OMEM_TOKEN`。用轻量 CLI 的真实凭据助手完成 clone 和 push。
- 验证：`test/kernel/runs/git/run-git.test.ts`、`test/kernel/runs/git/run-git-http.test.ts`、`test/kernel/agent/credentials/git-credential.test.ts`，真实 Git、HTTP 与 CLI；未安装 Git 时只跳过 Git 用例。

## 团队重构收尾验收

| 场景 | 退出标准 / 已有证据 |
| --- | --- |
| A：网页与 Telegram，不开飞书 | 待 Z1。真实构建启动独立示例数据目录，测会话、提问和通知。飞书不登记、不连外网、不读取启动配置；被授权的离线历史读取如保留，要单列。模块清单本身被静态加载不算启动。 |
| B：三人协作 | P16 已用实际浏览器、测试 Agent 核对八步。独立 CI job 先装 Chromium、全新构建，缺前置即失败；本机严格模式已通过，远程 CI 待触发。另用获准的测试账户核对真实审批身份、成员计费和通知接收方。没有真机测试记录不得标成已验。 |
| C：全开兼容；2c / R3 与预设 | 候选切片保持工具权限、定时任务标识和全开提示词。单关、两两关和全关后检查网页、工具、定时任务、排队任务、发送前复检；重新打开不补发旧通知。三套预设用各自的临时目录真正启动并问一轮，记录已构建 commit、测试账户类型、通过/跳过和原因。 |

先按 [交接清单](restructure/handover-4-6.md) 完成渠道与 2c / R3 后再上预设。共用检索已有 B0/R2 覆盖；关闭入口的遗留不包含在已有通过项内。真实外部渠道验证只能用已授权的测试账号与目标。

## 角色与权限（2026-11-05，docs/v2/kernel/multi-user.md 第 2 期）

用 `pnpm exec vitest run test/kernel/run-identities.test.ts test/kernel/wake-identities.test.ts test/kernel/retry-identities.test.ts` 核对运行归属、成员能看到的范围、整理续轮和共享会话中的唤醒。
用 `pnpm exec vitest run test/kernel/agent/commands/command-chain.test.ts` 验证聊天命令缺发送人时会拒绝，成员保存模型选择时只改自己的账号。
用 `pnpm exec vitest run test/kernel/run-subjects.test.ts test/kernel/delegated-identities.test.ts test/loops/rules/rule-run-as-member.test.ts test/kernel/identity/space-payer.test.ts` 核对授权、委派和模型账号。
用 `pnpm exec vitest run test/kernel/code-identities.test.ts test/kernel/decisions.test.ts` 核对决定权和编码会话。

| 场景 | 预期 |
| --- | --- |
| [小团队场景 B](restructure/identity.md#9-小团队验收)。管理员离线，成员提议分享技能，再由规则替成员交办。成员已登录，优先用自己的账号。浏览器里的完整走法见 `test/e2e/proposals-team.test.ts`（重构 P16，要先构建、本机有 chromium） | 空间管理者能采纳技能。管理员和管理者都不能替成员答卡。子任务只读项目 A，账号和付费人均为成员，只有他收到结果。见 `test/kernel/identity/team-handoff.test.ts` |
| 成员在共享会话查运行、关联会话，在只读空间发 `/todo`，再给其他人的复习卡评分 | 只列出允许读取的任务。不能接回或关联无权读的会话。待办和评分不落库。见 `test/kernel/agent/commands/command-visibility.test.ts` |
| 本人用 `/link` 关联成员的个人会话，关闭查看权限再问。释放后端会话后重新授权再问 | 权限不变时续聊。撤权时新建后端会话，提示词不含关联摘要。重新授权后摘要可用。见 `test/threads.test.ts` |
| 用空账号调需要登录的接口或配对设备，再停用一个账号试配对 | 不能借用本人身份，不签发令牌。本机免登录仍按本机认证规则处理 |
| 成员的后台子运行没有存用户，分别由本人和成员尝试接手。再用旧子运行交工作线进展 | 本人不能代接，原成员可以。接手记录归该成员，只有成员自己的线能收到进展 |
| 分别用空账号、停用账号和不存在的事项新建关注，再更新成员已有的关注 | 前三次不创建。原关注保留归属，事项关注的会话属于事项主人 |
| 给工具调用传空用户，再让成员用共享模型做一次没有工具的请求 | 空用户看不到工具，直接调用也被拒绝。模型请求按运行发起人检查权限。见 `test/kernel/agent/sessions/live-session-tools.test.ts` |
| 成员把技能提给项目，先更换项目管理者，再用原卡片和进化操作分别处理 | 换掉的管理者已失去权限，新管理者不在原名单。恢复原授权后可采纳，进化历史仍只供本人看 |
| 借用本人的会话编号，把成员代办或系统唤醒里的原话交给修改检查。再用团队管理员收回共享技能 | 不能据此认定本人要求修改。团队管理权限不授予本人的私有目录，技能留在原处 |
| 给个人空间取不含账号的名字，给项目取看似个人空间的名字。查询决定人，再停用个人空间主人 | 按库里的空间类型和主人判断。停用后无人能替他决定。个人记忆的引用不能进入项目或全库的共享技能 |
| 展开左上角的空间列表，查看三级业务及下挂的仓库 | 每深入一级再缩进一格，回到顶层时与第一个顶层空间对齐 |
| 主人在「设置 → 成员 → 个人空间」关闭隐藏，选中成员的个人空间，再开启隐藏并刷新 | 默认隐藏，关闭后可选。重新隐藏后切回自己的个人空间，记忆目录、列表、搜索、标签、召回和质量统计随之更新。仍可打开有权查看的引用，成员仍能看到自己的空间 |
| 本人在「设置 → 成员 → 个人空间」关掉查看权限，再打开。另一人用管理员账号尝试打开 | 默认能看，关后成员的个人空间从列表和检索中消失，直链也打不开。自己的个人空间、共享项目和成员管理仍可用。成员自己的账号页显示当前状态，管理员改不了开关 |
| 档案复盘同时读过本人和成员的个人空间。打开提议后关掉查看权限，再查列表、处理旧详情、检查到期提醒 | 分页前排除这条，待办和技能试用也不显示。不能采纳或拒绝。恢复权限后才提醒。见 `test/context/profiles/proposals-home.test.ts` |
| 一个仓库有临时索引时创建另一项交办，随后清理索引 | 发起人仍可读自己默认范围内的交办。单独指定该索引的运行不会因此取得仓库权限，其他成员仍受原权限限制 |
| 保持事件流和工具令牌连接，关掉查看权限后检索成员的个人材料。再查看只读项目的运行和同时读了成员个人空间的运行 | 旧连接不再返回隐藏材料和运行事件。只有前一条运行仍可见。重新打开后，关闭期间排队的任务不会扩大原定范围 |
| 将第 279 版旧库升级，检查用户为空的子运行。将一次为成员做的运行重新排队 | 旧记录三列仍为空，读取子运行时能沿父运行找到用户。上一轮结束后临时授权已释放，重新执行从原用户开始 |
| 让成员的模型排队超时或命令审批过期。同一报错来自两人的运行，汇总发出前关闭查看成员个人空间 | 超时和审批回执只给受益人。看不到原运行时，回执不附命令或链接。实例主人收到的汇总不含成员私有运行的报错、姓名或链接 |
| 规则先只借成员登录、再为成员做。各启动一次飞书知识库读取，结束代办后恢复后台任务 | 两次读取都用成员连接。首次通知发起人，第二次通知成员。收件人失去空间读权限后不再发完成通知 |
| 规则依次只借连接、替成员做、换回本人。选择成员的 AI 账号后，辅助评审改用共享密钥，最后再换主模型账号 | 只借连接时只变身份，为成员做时受益人也变。换回后两列恢复。付费人只跟主模型选择变化。换人不改变原始 `user_id` 和可见范围 |
| 成员用最近的消息试规则，群里入群前后各一条，另一个群还有一条。退群后马上指定原群再试 | 第一次只看见从可读时间开始的那条，第二次为空。起草和试用调用成员的模型，只把可见样本交给模型 |
| 用 `POST /api/rules/replay` 对比已保存规则和修改稿，改变条件、空间和动作参数。两版都要模型判断，候选超过 5 条 | 两版只查同一批可见消息，任一版越权返回 403。共抽 5 条，没判的单列。各组保留总数和最近 10 条。回放只记 P3 模型用量，规则和处理记录不变，发送、通知、排队和认领入口调用次数均为零 |
| 两个人整理同一份聊天，各自标记一段已读。把入群前后的消息分别写进提醒，再点选重绘 | 整理时只扣掉自己的已读行。事项收尾不受另一人的已读进度和排队任务影响。引用跨过可读起点、超出原文或无法读取时，卡片不补群名、粘贴的旧引文和原消息链接。可读范围内仍显示发言者和链接 |
| 把其他空间藏在规则条件或交办动作里，用网页和工具改规则。关闭查看成员个人空间后再点原来的启用卡 | 不能查看、覆盖、删除或启用越权规则。成员仍可保存自己的规则，系统主人不会收到这条规则的新卡 |
| 规则替成员交办档案、请教档案、编码和评审，再只借登录重复一次 | 前一组归成员，后一组归本人。跨用户转交不带原任务、完全访问授权、其他成员名单或原先指定的 AI。没有指定回复去向时，父运行结束后仍通知子任务的用户 |
| 成员发起编码和评审。用其他账号答评审和提前交付卡，再撤掉成员的仓库范围或编码权限 | 未授权的回答不会改变待答状态。撤权后不能继续评审或开始编码。历史交办的协调人和编码用户不同时，后续轮次保留工作区，结果回编码用户自己的会话 |
| 成员只获准在一个仓库改样式，继续原交办后尝试换人、加仓库或发起普通编码。再撤权答评审卡 | 原授权只适用于该成员在原仓库的样式任务。提前交付卡不提供推送，文字要求推送也无效。撤权后卡片仍待答，不启动评审 |
| 规则替成员交办并要求批准。本人抢答，切回本人后再切到同一成员，另试答卡后执行前切换 | 本人抢答不消耗卡片。只有当次授权有效时成员才能批准。已收到回答但执行前换过身份时不启动子任务。飞书文档的单独授权仍找申请时的连接主人 |
| 两位空间管理者收到同一提问。撤掉第一人的权限，再新增一位管理者 | 第一人不能再查看和回答，后来者不接收旧卡。第二人能从网页提交一次，重复回答被拒。删除提问时同步清理其他收件人的索引 |
| 编辑成员规划和写作时选一份受限材料，再撤掉关联空间的权限。核对完成前撤写入权。另用停用成员的个人 Wiki 触发维护 | 目录概况、巡检、核对均不带受限文件名和原文。排队后新开的空间不扩大原范围。撤权后不发布、不重写。停用期间不排队，恢复后自动巡检、目录整理和夜间查证都归成员 |
| 个人空间有标注、记忆和待整理目录，停用成员后再恢复。排队后撤掉关联空间，交结果前限制一份材料 | 停用期间不排队，恢复后都归该成员。复核不带已撤权的关联记忆和引用原文，已限制的标注不改状态。同批仍可读的标注正常处理 |
| 让成员和本人在同一会话先后提问，给管理者授予 Agent 管理权。管理者点选问题、启动常规批次、采纳建议。本人点题后把原运行改为替成员做 | 复盘和评测不带入成员问答或附件。管理者只能启动常规批次。改归属后重答不会排子任务，旧建议不能改材料 |
| 对空白个人空间执行 `wiki lint`。跨设备派试验时分别用成员令牌、在请求体里指定用户、用本人的设备正常派发。再把运行归属改成其他人 | 本地运行的归属人、受益人和初始身份都有记录。前两种派发被拒。第三种记录认证用户，归属不符后不能启动、查看或取消 |
| 一张提问发给两位管理者。先拉取待答副本，原设备回答后再拉一次，再撤掉第二位的权限 | 第二位能看到取消的副本，待办里没有可答的卡。再拉后能看到第一位的回答。撤权后提问列表不再显示该卡 |
| 项目 A 的只读成员和编辑成员各尝试单页写作、巡检、整理记忆和整理 Wiki 目录 | 只读成员收到 403 且没有排队。编辑成员的四次请求均成功，运行及子运行记在编辑成员名下，可读范围不含项目 B。只读成员看不到这些运行 |
| 成员触发会话摘要，在另一人建的项目会话里用 `/as` 交办一次 | 摘要归会话的主人，交办归发消息的人。本人在成员的项目会话中交办时同样按发送者记录 |
| 用上述运行和子运行的 ID 准备工具，申请项目 A、项目 B 和实例主人的个人空间。再把编辑成员移出项目 A，重新准备 | 首次签发的工具令牌属于编辑成员，只能读写项目 A。移出后全部返回 403 |
| 先授予再撤销项目 B 的只读权限，每次都唤醒原档案。让单页写作失败触发自动重写，原来的运行结束后再重试 | 两次唤醒都归原成员，只有第一次能读项目 B。自动重写和重试仍归原成员，范围里没有项目 B |
| 本人代成员点编码重试，另试用户不符的卡片、额度等待、无长任务的编码续轮和停用成员 | 代点后仍归原成员。卡片不符时拒绝且保留待答。用户不符不能提前恢复额度、复用他人会话或工作区。旧子运行重试按父运行取用户并重算权限，用户停用后不能恢复 |
| 项目 A 中整理 61 条未归档记忆，或移动一页后仍有足够多的散页触发下一轮整理。首轮进行时撤销发起人在项目 B 的权限 | 续轮仍归发起人，`runs.scope` 不再包含项目 B，父运行关系不变 |
| 普通成员在当前群和其他群加表情、创建交互页、给自己出卡。再用另一个账号的页面和目标编号重试 | 只在当前群回应，草稿模式不加。页面版本、卡片和目标按账号隔离。无写权的空间不能出卡。撤销提问权后七项日常工具同时收回。访客、观察者和服务账号单有提问权也不能用 |
| 让成员建空间、关联项目、提议站点归属、配置分级和接入仓库。确认前撤权，再用另一空间的规则编号修改 | 创建者能管理新空间。跨空间改规则失败。撤权后即使点了批准也不能绑定站点或接入仓库 |
| 成员获得项目 A 的询问进展和查通知权限后向可见事项的协作者提问，尝试查另一人的通知、修复关联和刷新卡片 | 只对自己的事项提问，答复通知本人。无额外权限时不能修复或刷新，撤销后不能再查快照 |
| 分别授权成员当前群消息和业务卡片，尝试跨群、私聊、改审批卡、改他人关注，给普通问答加回执工具 | 只允许本群获准操作和自己的业务卡。个人关注按可观察群出草稿，复盘、代回复、会议和规则只收自己的对应任务结果 |
| 成员改自己的订阅、补采、接受知识库归类和撤销目录授权，管理成员的人给其他人分配空间 | 只写本人的采集设置，历史按月保存且不触发新消息。分配的知识库只提交建议，撤销后需再批。给空间角色不能顺带改登录身份 |
| 成员查看自己的交办，分别授予提交、改名、应用、推送。申请借用 Git 后撤回推送权，再由账号持有人批准 | 不能查看别人的接收目录，授权只管对应操作。成员自己的登录可推送，撤权后旧批准不能推送，分支和暂存区变化需复核 |
| 两个成员用相同浏览器编号连接，领取对方任务、上传和批准结果。给一个成员读取和网页查询权限，再尝试写入 | 只认本账号、运行和任务，写查询另查权限。成员提交网页规则只能交草稿，批准后只作用于提议人。整理方案核对本次清单 |
| 给成员查看研究和维护发现，尝试改判、结束方向和推送。再给单项权限，撤回原证据的阅读权限 | 指定任务可交方向或试验结果。改判和结束要分别给权限。研究推送只走本次登记的仓库和分支，失去证据权限后不能再读研究记录 |
| 成员用 `collect_eval_case` 收题后失去材料权限 | 只收自己的问答。跨账号、跨受益人、跨空间时不收，撤权后不能回看冻结副本，仍能删除自己的题 |
| 成员同名提议、接着改、旧版本与撤权 | 同名草稿按提议人区分。改后仍待采纳。旧对话不能再改，撤掉决定权后不能再读或采纳别人的提议 |
| 前台轮发起借用登录后结束 | 工作轮还在进行时持有人可答复。申请人自批、其他会话或代办轮均不放行，工作轮结束授权失效 |
| 两人提出同名预查，审批前撤掉提议权限 | 脚本名按人区分，成员不能替换公共预查或自批。持有人点保存时重查申请人权限和原版本 |
| 模拟群消息触发个人规则，`act_as` 切换到已同意的账号 | 入队任务带上名单和用途。不能自批、指定任意账号、从别人的运行切换或复用旧任务。授权到期、撤回和改用途后停用，待批写入不回退到别的账号，切回自己不需要再授权 |
| 成员申请图片后修改生成设置 | 未授权不发请求，审批前换模型或尺寸要重新申请。原设置获准后只发一次请求，其他成员不能取图 |
| 成员在插件任务里读写同名键 | 跨用户和空间的内容不返回，不覆盖其他空间旧值。降为只读不能更新，插件关闭或任务不匹配不能继续访问 |
| 成员查远端空间后取回一份材料 | 无订阅范围、未命中的材料或只有在线引用权时不取回。服务端比对空间，授权在传输中失效时不写镜像 |
| 成员创建跟进、改模板、启动、绑群、登记结果和升级 | 只处理本人的模板和实例，触发时按发起人的可见信号判断。启用前撤权不生效，不能越权切换账号、绑定无关群、临时改接手人或在退群后继续升级 |
| 一位成员办完事项，三次自己操作，一次借用账号 | 只有自己的三轮计入。未开例行推进、不能建规则时不排队。提议只到本人，撤权后无法启用。内置工具逐个检查，不能落到只给本机账号的缺省权限 |
| 普通成员在角色中分配业务权限，打开自己的待定档案提议 | 所有内置工具都有可配置的授权路径。逐项授予和收回独立权限，不影响其他动作、成员和相邻空间。个人拒绝优先于角色授权。回放、标签页整理、切换登录和补采各自提示缺少的前置权限。只给成员看他能读的内容，能改时显示“接着改”。撤回管理助手权限则不显示，旧版链接或旧对话不能覆盖新稿 |
| 成员从工具和网页提交使用本机插件的通用流程 | 没有改通用流程权限时不能提交。获准后可提交但不能代替本机账号批准。等待时撤权不落盘，恢复权限并确认后只启用已展示的版本 |
| 普通成员没有主动发消息权限，跟进模板为先确认 | 在当前跟进里只能给绑定群拟文字草稿，不能指定私聊、加急或换群。交给确认人前不发送。别人点击、撤回委托、退出群或任务已结束时拒绝相应操作 |
| 个人空间的三项整理和复核 | 只给手动触发、查看设置和对应业务权限，再开启例行推进。个人任务不读别人的事项或借用账号的对话。新问题不能加入正在复核的一轮。撤权或达到额度后不得新开一轮，其他人不能交结果，全库报告不变 |
| 预查卡指定审批人 | 旧卡只接受原指定的一人单次处理。新卡换持有人、名单不明确、未知按钮或成员草稿改由外人处理时拒绝，不消耗原卡 |
| 成员从“我的规则”管理持续跟进 | 个人模板可改名、启停和删除。项目改动进入确认后原模板继续生效。别人的模板和撤权后的模板不能改，不能用整理经验的权限读取本机账号的往期回复 |
| 参会成员发起会议查证 | 核对飞书参会身份、材料可见性和主动查设置。限本空间和发起人账号，重复点击返回同一运行。机器人身份、已离会、会议结束、换人、撤权和超过额度时拒绝。会中聊天和全场记录不变，查证用量归入“会议” |
| 成员用 `wake(after)` 约定半小时后复查，再试指定档案、监听消息、运行脚本和等待编码轮次 | 只排一条定时唤醒，登记和触发都归原成员，回到原会话。其余调用拒绝 |
| 两位成员在同一会话排队，一位设唤醒，另一位发言。分别在等待时和回答中触发，另试访客和已批准的一步 | 另一位的发言不影响唤醒。只有同一用户、同一空间的普通轮次能合并唤醒。备注指向接收它的运行，原始子任务报告保留用户 |
| 两个用户为同一轮编码登记同一目的，各查一次待触发列表并尝试取消对方的唤醒 | 每人各有一条，重设时各自去重，5 个名额分开算。有管理权限的成员只看到自己的，取消别人的返回 404 |
| 规则分别只借登录、为成员做，在换回本人后触发。再把成员移出项目，尝试续用档案、换档案回传 | 前两次分别归本人和成员。撤权后不能再续用原空间或把结果发回别人的网页会话。换档案不能借用其他人的会话和渠道权限 |

- 用有成员管理权限的账号读取 `GET /api/capabilities`。给测试账号分配一个项目的 reader，再向 `PUT /api/members/:id/capabilities` 提交 `{"preset":"observer","overrides":[]}`。
- 在两个项目各建一份专用流程。只授权一个项目的成员打开流程页，再让助手列流程或给自己的事项推荐流程，两处都只展示通用及适用于已授权项目的定义。适用空间填空列表的流程也会推荐给类型匹配的事项。再授权第二个项目，并在该项目单独拒绝「看流程」，核对两处都隐藏其专用定义的名称、说明和阶段。
- 成员分别从网页和助手为自己的事项开始流程。其他项目的隐藏定义与不存在的定义应得到相同答复，事项仍无流程。可见定义还须适用于事项的类型和空间。读取他人个人事项的流程和读取不存在的事项流程，都应收到相同的 404 答复。
- 把另一个账号设为 owner，让助手列流程，核对与内置 owner 的完整列表一致。把运行限定在一个项目，再给该账号自己的事项推荐流程，核对列表与推荐都遵守项目范围。
- 给成员授予改规则权限，在成员对话里保存普通通知规则。核对条件里的当前群已解析、投递会话为空。指定主人会话应被拒绝。用成员飞书私聊新建或更新已停用的普通通知规则并要求立即启用。核对保存后仍停用，确认卡只投递到主人私聊，主人确认后才启用。
- 以获授改规则权限的成员在网页新建定时通知规则并打开启用开关。确认响应、规则和调度均为停用。修改名称后再次打开开关，旧卡失效，只有主人私聊收到新卡。主人确认新卡后规则和调度一起启用。
- 换用另一个全局 owner 账号，在网页和助手会话里分别新建启用的定时通知规则、重新启用已有的停用规则。每次保存后，规则与调度都已启用，待确认列表为空。该账号保存带脚本的规则仍被拒绝。
- 用只读观察者打开有写入的运行，同时连接事件流。规则动作只显示类型；拒绝项目的记忆读取后，两处都隐藏写入的记忆正文。
- 分别以本人、管理员、观察者请求 `GET /api/settings/sections`。管理员默认只读成员区。给观察者助手区 view、edit 后读取 `?section=assistant`，应只见该区配置；回传分区内容可保存。混入端口或代本人回复的改动应返回 403，并保留原值。检查成功请求的审计只含区域和键名。
- 设置页按区域显示（网页）：本人打开设置页，分类和卡片与改动前一样，多出 通知与打扰 的“通知出口”和 安全 的“出网代理”“云端后端调只读工具”。只给成员助手区 view、edit 后用他的令牌打开：只出现助手的分类和“外观与说明”；代你回复里“飞书群里 / 飞书私聊”和访客、私聊指令、拉人进群几张卡只读并写“只有××能改”；改“私聊也算”能保存。只给 view 的人看到的卡片标“只读”，控件点不动、键盘也进不去。直接 PUT 只有本人能改的键应 403，网页把它写成“这一项只有××能改（键）”。接口 404（旧服务端）时页面不报错，新卡不出现。2026-11-21 在演示数据上走过（小林、小周），1440 / 390 无横向溢出。
- 通知出口（网页）：演示插件的两个出口：打开一个、改最低紧急程度、发一条测试（成功提示、行上写上次投递）；点开能提问的出口勾“审批”，确认弹窗说明后果，确认后 `GET /api/notify/outlets` 的 setting.askKinds 含 approval。成员在账号页看到同一块，审批项禁用并写要本人打开。没有插件出口时只剩内置两行，没有开关和测试。2026-11-21 演示数据。
- 替成员管通知出口（网页）：本人在 设置 → 成员 展开小林，点“通知出口 · 查看和设置”：同一张出口清单（没有“发一条测试”），请求带 `?user=xiaolin`；打开演示的手机推送并勾“审批”，确认后 `GET /api/notify/outlets?user=xiaolin` 的 `grantedAskKinds` 含 approval。小林在自己的账号页展开同一出口，审批项可以勾；本人没给的出口上审批项禁用并写要本人打开。2026-11-22 演示数据，1440 / 390 无横向溢出。
- 本人的称呼（网页）：成员打开设置页，“只有××能改”用 `/api/me` 的 `ownerName`（演示库里本人没有名字，写“主人”），页面不再请求 `/api/users`；成员读本人的线时，变化的来处写“××定的”而不是“你定的”。
- 进度、出网、云端工具、HTTP 规则（网页）：运行页和工作项页的进度只请求一次 `progress?summary=true`，多块时页头写合计（等于服务端 `totalUsage`）；本机跑的不写设备名；任务链接是接口给的 `href`。出网代理和云端工具两张卡不再请求 `/api/lookup`，运行按接口给的标题列出；云端“允许的工具”列的是 `availableTools`。HTTP 规则下面按顶层 `enforcedBy.http` 写在哪几处生效（两处、只浏览器、只代理、都没有）。2026-11-22 演示数据。
- 出网和云端状态的最近记录带运行标题；云端状态列出可选工具名与说明。空规则时读 `GET /api/security/operation-rules`，确认 `enforcedBy.http` 与本机的 aad 和出网隔离能力相符。
- 有隐藏事项的线，在成员身份下查看链路和按事项读取的指标。隐藏分支不占分组、不计数，直接请求隐藏后代返回 404；本人可见整条线。
- 已结束的会议补到妙记时，用会中已有的长句加一句短补充，只归档；补入至少 200 个新的非空白正文字符时，设有整理助手的会议再排一次结果整理。重复轮询不再排，按材料行重复提交结果不会多记。
- 出网代理与云端工具（网页）：设置 → 安全 改出网的“管哪些运行”“没有规则命中时”，加一个解密域名，`GET /api/security/egress` 应反映；最近运行的主机列表只用接口桩看过。用本人令牌打开，云端工具总开关打开再关上、全部作废走真接口；本机直接打开时卡片只写一句要登录或令牌，不弹令牌框。探测和确认只用桩看过（演示机没有公网地址和云端后端）。
- 成员的助手（网页）：设置 → 成员 最上面的“成员的助手”卡改成员默认值（例行推进、账号来源的顺序、每天最多、每天的事项卡和时间、流程回顾、推到飞书、观察），下面每个人的详情点“单独设”逐项改成跟默认 / 开 / 关，卡片底下的人名行写各人现在能不能跑和单独设了什么；`GET /api/members/assist` 跟着变。成员用自己的令牌打开账号页 → “助手替我做的事”：看到本人开了哪些、每种账号来源能不能用和原因，能关推到飞书和每天的事项卡，例行推进只读。2026-12-06 演示数据，1440 / 390 无横向溢出（Windows，账号来源里“成员自己的账号”写的是这台演示机的情况）。
- 在共享空间给成员 reader 再改为 editor，验证角色对应的读取和编辑；给其他人分配个人空间应直接报错。按 id 读取不可见的方案、差异、需求、指标、记忆或材料，响应与缺失 id 相同。每轮权限回归在定向命令里加入 `test/loops/designs/designs.test.ts test/kernel/agent/sandbox/full-access.test.ts test/kernel/modules/plugin-slots.test.ts test/context/sources/quality-audit-run.test.ts`，使用 `--maxWorkers=2`。
- 给普通成员只授予 `settings.assistant.view`，关闭 Agent 管理和编码交办。从侧栏“评审设置”进入，再直接打开 `#/agents?tab=review`，均能查看配置。只读时没有保存按钮；加授 `settings.assistant.edit` 后可保存并重新读取。
- 主人用 `add_users` 指定自定义角色、参照已有成员分配空间。核对读写和只读空间都在，不复制个人空间。仅复制只读空间时不带全局角色，已有写权限冲突则回滚。无权管理某个空间时整次分配不执行。
- 只授予 `settings.members`，用成员管理接口列成员、邀请和停用普通成员。尝试改管理员、重置登录身份或转授安全区 edit 均应被拒。用同一观察者账号在工具 HTTP 接口、MCP 和助手运行读一份可见材料，再尝试写入；写工具应从目录中移除，直接点名调用也被拒。
- 以能开远程会话的成员取 `GET /api/remote/grant-candidates`，核对可选对象与能力。分别收回授权、等待到期、关闭会话，检查受托者的事件及列表里的 `ended`。用仅能读项目 A 的账号取 `GET /api/wiki/kinds?templates=1`，只能得到适用类型的静态模板。
- 用观察者读取 `/api/me`、工作线、项目事项、运行和评审。核对项目列表、事项和运行的操作标记；本人的待处理队列、其他个人空间和受限材料保持私密。用同一账号编辑事项、停止运行应得到 403。
- 保持事件流连接，在成员覆盖里拒绝该项目的 `runs.view`。再发一次运行事件，列表、详情和同一连接都应收回。清空覆盖后恢复。用 `test/kernel/identity/permissions.test.ts` 重现这些场景。
- 网页的能力表（演示数据：`DEMO_PORT=<端口> node scripts/doc-screens.ts --serve`，启动日志给出小周、小林、小吴的演示令牌，地址带 `?token=` 打开就是那个人）：本人在 设置 → 成员 点小林的“能做什么”，改预设、给一项、不给一项、在某个空间另设一项；保存前底部写着“预设改成…；另给 1 项、不给 1 项”，保存后刷新再打开都还在，成员行写着“另设 N 项”。有未保存的改动时按 Esc 或点关闭会问“放弃没保存的改动？”。保存失败时服务端的原话写在保存按钮旁。
- 权限的分组和说明（设置 → 成员 → 角色，复制“管理员”；再点小林的“能做什么”）：页面上没有成段的说明，鼠标停在名字或 ⓘ 上、键盘走到、触屏点 ⓘ 才出现。勾“阅读空间”后“看材料”“检索”等自动勾上且点不动，说明里写着是谁带来的，取消后恢复可勾。勾“改系统设置”会一起勾“看”，取消“看”会一起取消“改”。“能做什么”里写着“随角色”的只读，换预设后状态跟着变。ⓘ 点开后按一次 Esc 只关说明，再按一次才关抽屉。390 宽度和深色下不横向溢出。
- Agent 页“能用的 AI”（给“主动调查与交办”配五个 AI、排除三项）：类别选自动时，下面标明展示主动交办的范围。摘要写“先用 ×××，后面还有 4 个备选，排除了 3 项”，完整顺序和排除项在 ⓘ 里。
- 以观察者小周打开：侧栏有工作、问答、Wiki、事项、流程、需求、记忆、材料、规则、数据、运行，没有 Agent、抽检、学习、设置；工作页只有工作线和已结束的线，页头写“这是主人在推进的事，你可以看”，没有需要你处理、提问框、＋ 工作线、更新；点开一条线没有编辑、更新、收尾、问这条线、挂事项和人和群，下一步只写状态；规则页是只读清单（名称、说明、触发、动作），没有新建、开关和保存；打开本人的一件事项和一次运行，没有改标题、改状态、记录、停止、重试和交办；地址栏打开 `#/agents` 直接回到问答，不弹“没有权限”。
- 以成员小吴（预设成员，无覆盖）打开：侧栏是问答、Wiki、事项、流程、需求、记忆、材料、数据、运行（加上插件页），和改之前一样。服务端不返回 `caps`（旧版本）时，各角色的侧栏也和改之前一样，成员行不出现“能做什么”。`test/kernel/identity/web-caps.test.ts` 检查判断本身。

- 设置 → 成员：给某人选全局角色“管理员”，他能打开 Agent、规则页并修改；只能读取成员区设置，交办编码和设备页仍受限。改回“成员”后这些入口消失。
- 给成员在空间里选“只读”：能看那个空间的 Wiki、材料、记忆，改页面、写记忆被拒；改成“贡献者”后能写记忆、不能写页面；“编辑”能写页面，也能看别人在这个空间里（只读这个空间）的运行。
- 只读的成员在绑定那个空间的群里对助手说“以后在我提问的话题里回复”：运行页“看提示词”的环境写着他在当前空间只能读、自己的偏好写进他的个人空间；助手把这条偏好写进 `personal-<他的 id>`，回复里不再说“长期记忆未保存成功”。助手若仍往团队空间写，报错指向他的个人空间（`test/kernel/agent/accounts/member-agent-tools.test.ts`）。
- 在启用来源权限过滤的空间，直接把未打开过的飞书材料加入自己的事项。来源允许时出现材料，拒绝时返回 403，材料列表保持原状。
- 分别从网页详情和 `read_item` 读取含两份飞书文档的事项。让两份权限缓存都过期，一份从拒绝改为允许，一份从允许改为拒绝。两个入口都只展示当前允许的文档，再次读取复用新答复。
- 在共享空间用两个成员各建一件事项，各自只能列出、打开和修改自己的事项。改成只读后还能看，不能新建、确认候选或改流程。回答降权前收到的流程关卡返回 403，问题仍待答，阶段保持原状。提交后在队列里降权也应如此，恢复编辑权限后可继续回答原提问。移出空间后列表和详情都看不到原事项。在仍可读的关联会话继续提问，交给助理的上下文也不再含这些事项。把子事项放在仍可写的空间，撤掉旧父事项所在空间的写权，再从子事项上移出，操作应被拒绝，父子关系和标题保持原值。
- 以成员身份打开文档内图片和对话附件。移除材料的阅读权限后，原文件名和压缩副本都应拒绝预览。删除受限材料后再从旧对话打开同一附件，材料的墓碑仍阻止借用消息权限下载。两人采集同一群附件，解析完成后两人仍可从各自可读的聊天副本下载。运行生成的图片随运行可见性变化，无归属的文件只有本人能打开。
- 成员的“记忆”“材料”“运行”页只出现他能读的空间；他看不到你在个人空间里的运行，也看不到别人带着个人空间的运行。
- 成员自己建一个空间：他成为管理者，在账号页“我管理的空间”里按用户 id 加人、改角色、移出；被加的人只读时不能再加别人。
- 角色区“复制”一个内置角色、勾选权限保存；把它分给一个人后权限按新角色生效；还有人在用的角色不能删。
- 成员私聊机器人让它“建一条规则”或“交办编码”：工具清单里没有这些工具，硬调时返回“没有这项权限”。
- 改动记录里能看到批准、改角色、设置空间角色、生成邀请这些操作。
- 验证记录：`test/kernel/identity/permissions.test.ts`（每个路由都登记、内置角色、空间角色、自定义角色、运行可见性、通知与会话、工具裁剪）；成员令牌在浏览器里看过 Wiki、记忆、材料、运行、事项、需求页，没有 403；你的成员页在 1440 宽度看过角色编辑。

## 成员连接自己的飞书（2026-11-05，docs/v2/kernel/multi-user.md 第 3 期）

- 先在机器人应用的开发者后台开通账号页列出的各项权限（群聊消息、单聊消息、文档与知识库……），再发版。在 设置 → 渠道 → 飞书机器人 查看“机器人权限与事件”：主应用下有一行“成员连接飞书”，列出各功能还缺的用户身份权限；“扫码更新”一并申请这些（发布新版本后）显示“齐全”。
- 登录页“登录时一并授权飞书的功能（可选）”默认展开，每项的说明另起一行；只勾“日程”再点“用飞书登录”：飞书授权页只多出日程的权限和离线访问（不勾就只有基本身份）。新账号等批准期间不采集。（2026-11-06 用本机局域网地址核对过授权地址只带日程两项和 `offline_access`。）
- 账号页把“群聊消息”的开关关掉：他的助手用 `lark_read` 读群聊时说明他在账号页关掉了「群聊消息」；打开后立即恢复。关掉不影响飞书那边的授权。
- 成员打开账号页“已连接的应用”：每个平台一栏默认收起，标着“未连接”“已连接”或“需要重新授权”，下面一行写“N 项权限可选”或“已打开 M / N 项权限”；收起时点“连接”先展开让他选。展开飞书一栏，勾“群聊消息”“文档与知识库”，点“连接飞书”：飞书授权页只列这几项的权限和“离线访问”；确认后回到账号页，这两项显示“已打开”。之后单独打开“表格与多维表格”，授权页只多出表格的权限。
- 成员私聊机器人让它读一篇他能看、你看不到的飞书文档（lark_read / lark_doc_fetch）：能读到；运行详情里的调用以他的身份完成。另一个没连接飞书的成员同样要求时，助手说明“还没有连接飞书”，不会读到你的文档。
- 用同一成员查看工具清单并直接调用：有 `connector.use` 时可用 `lark_read` 和自己身份的文档工具。通用写入、邀请、目录长期授权不在清单内，直接调用也被拒绝。成员指定机器人身份读写文档同样被拒绝。成员编辑自己的云文档可直接写，编辑主人与他共享的云文档要由该成员批准。
- 成员的工具缺一项权限时：他收到“飞书授权：助手需要你确认”的通知，链接打开登录页且缺的功能或权限已勾好，点“去飞书授权”确认后回到“已授权”页；刚才的会话收到一条 `[授权]` 消息自动接着做，不用再说一遍；你不会收到设备码链接。
- 令假 CLI 读文档评论时报旧 `drive:drive`，假应用只开通 `docs:document.comment:read`：新卡只申请只读评论权限，浏览器未登录时也能随飞书登录一起授权；原来等旧权限的读评论会话也能续接，其他操作不会被唤醒。旧卡请求未开通权限时直接说明，不跳到不可用的飞书授权页。应用没开所需权限时不发卡；功能包不全时只申请当前可用的所需权限。
- 飞书应用只开通了豆包的 8 项用户权限（没有 `doubao:model:read`、`doubao:project:*`、`doubao:session:list`）：成员在登录页勾「豆包云端 AI」登录，飞书授权页只列应用有的那几项，授权后账号页显示豆包已打开、能跑豆包云端；应用连 `doubao:session:write` 也没开时，回到登录页的提示写明“豆包云端 AI”缺哪项权限、请主人开通，也可以先不勾它登录；登录页和账号页上这一项本来就不能勾，下面一行写着缺哪些权限，账号页标“暂不可用”。本人在这个应用上执行 `omem doubao auth`：飞书确认页只列应用有的豆包权限，授权后 `omem doubao status` 不再提示“重新授权豆包可读取会话列表”。
- 成员在登录页勾「文档与知识库」后，让助手读一篇文档的评论：直接读到，不再收到单独的评论授权链接；勾了「让助手写文档」的成员让助手在文档里回复一条评论，不再补授权。评论权限加入之前已授权这两项的成员，在账号页仍显示已授权。
- 用另一个只读命令模拟同时返回整库读写、整库只读和专用权限：即使前两项已开通，也只申请专用权限；取消开通专用权限后不降级。只报整库读写时说明原因，不发卡。
- 没连接飞书的成员在群里让助手写一篇飞书文档：助手回复里有授权链接（`#/login?provider=lark&features=doc-write`），他私聊也收到。授权后助手自动接着写。
- 打开 `#/login?provider=lark&features=calendar`（已登录）：页面是“给 omem 授权飞书”，日程已勾。
- 只授权“群聊消息”“单聊消息”、不在账号页打开采集：飞书采集不读他的聊天。在“采集到 omem”打开单聊后等一次飞书采集：他最近的单聊出现在他的个人空间（群聊同理，各自独立），你和他的单聊在你那边的材料不变；已经在你们共享空间里的群不会在他的个人空间再出现一份。
- 他再打开“日程”“妙记与会议”：下一次采集后他的日程和妙记出现在他的个人空间；你已经存进共享空间、他也能读的那场会的妙记不再存一份。你的日程和妙记的采集时间不受影响。
- 同一个群在你的项目空间和他的个人空间各有一份：你在命令面板同时搜这两个空间，只出现一条，下面写“同一份另有 1 处”和另一个空间的名字；他搜时只看到他能读的那份。
- 在开发者后台撤销授权或等刷新令牌过期：连接显示“需要重新授权”，他收到一次通知；点“重新授权”恢复。“断开”后他的工具和采集停用，已存的材料保留。
- `omem peer call <它> connections '{}'` 列出每个人的连接：状态、授到的功能、在 omem 里关掉的、能用的、令牌和刷新令牌的到期时间，没有令牌本身。令牌过期后（飞书的访问令牌两小时）`connections '{"check":"<用户 id>"}'`：`refreshed` 为 true，`whoami.sameAccount` 为 true，`after.expiresAt` 往后两小时左右、`after.refreshExpiresAt` 也往后；马上再查一次 `refreshed` 为 false。（2026-11-06 在常驻服务器上用本人的连接核对过：到期前 10 分钟内 check 刷新成功，飞书确认是同一个账号，刷新令牌换了新的、到期往后顺延，184 项权限不变。）
- 刷新时飞书暂时不可用（断网一会儿）：连接仍是“已连接”，他不会收到要重新授权的通知，网络恢复后下一次用到时刷新成功。
- 他在飞书里退出登录或令牌提前失效后让助手读飞书：回复说他的飞书授权不被接受（不是“执行 lark-cli auth login”）；下一次调用先刷新令牌，刷新也被拒时连接变成“需要重新授权”并通知他一次。（2026-11-05 用假凭据对真实飞书走过这条路径。）
- 验证记录：`test/kernel/identity/connections/connections.test.ts`（加密存储、按功能要 scope 并存下令牌、并发刷新只刷一次、刷新失败只通知一次、按人注入 lark-cli、缺权限的通知、成员采集聊天、日程和妙记与去重、采集进哪个空间）、`test/kernel/http/same-origin.test.ts`（检索按 origin_key 合并、看不到的副本先去掉、相同切块只算一次向量、按用户分开的文档）、`test/adapters/channels/lark/lark-cli-tools.test.ts`；没有连真实飞书做授权和采集。

## 插件带的连接器（2026-11-05，docs/v2/kernel/multi-user.md 第 4 期）

- 在数据目录放一个带 `server.mjs` 的插件，里面 `api.connector` 注册一个平台和功能，清单写 `connectors`；在设置 → 插件里信任后，账号页“已连接的应用”出现这个平台，按功能连接。
- 插件的工具用 `ctx.connection` 调这个平台：用的人是谁就用谁的连接；没连接时插件页顶上提示去账号页连接。
- 工具试图把请求发到 `apiBase` 以外的地址时报错，令牌不会发出去。
- 撤销插件信任后，这个平台从账号页消失，它的工具不再可用。
- 验证记录：`test/kernel/modules/providers/plugin-connectors.test.ts`（信任后才注册、按用的人取连接、只发往 apiBase、撤销信任后注销）。

## 连接其他平台（2026-11-07，docs/v2/adapters/connectors.md）

- 启动日志有“连接平台：N 个平台可连接”（N 约 500）。设置 → 采集 → 其他平台：搜 notion、github、钉钉能找到，各自标着用途；GitHub、Google、钉钉、微信标“能登录”，Jira、Notion 以外的大多数不标。
- 主人在 GitHub 的开发者后台建 OAuth App，把“设置”里给的重定向 URL 填进去，Client ID 和 Secret 填回来保存：提示“已保存”，GitHub 自动“开放”，并出现在上面的登录方式里；刷新后 Secret 一栏只显示“已填 …后四位”。
- 成员在账号页“已连接的应用”连接 GitHub：跳到 GitHub 授权页，回来那一栏标“已连接”并显示账号名；换 token 时这台机器连不上 GitHub（如断网），回到的是账号页而不是登录页，提示“连不上 github.com（原因）”；成员页他的身份多了 GitHub。打开多人登录并勾选 GitHub 后，别的机器上能用 GitHub 登录进同一个账号。
- 主人开放 Jira（填好应用）：成员连接后账号页显示站点，成员页他的身份里没有 Jira；用 Jira 登录被拒（“只用来连接”）。
- 主人开放一个用 key 连接的平台（如 Fireflies、语雀）：成员在账号页填 key，填错时提示平台没有接受；填对后显示已连接。
- 本人连了 Notion 后问主助手（没连任何平台时它没有 `connect_*` 工具）：“把 Notion 里《差旅报销制度》存进来”——它先 `connect_list`，再用 `connect_request` 搜到页面、读子块，`connect_save` 存成材料；材料页能看到这份文档，uri 是 `notion:page/…`；让它再采一次，材料显示没有变化。让它“删掉这个 issue”时它说只能读。
- 微信、QQ 要在有备案域名的那台机器上验：扫码或授权后回到账号页，成员页身份里有 wechat / qq（unionid）。
- 验证记录：`test/kernel/identity/connections/connect-plugin.test.ts`（假平台）；没有用真实平台应用走过授权。

## 设置页分组与平台工具（2026-11-08）

- 设置 → 采集 有“飞书文档”“消息采集”和“其他平台”。平台列表约 500 个，先画出二十几个，滚动时接着出现，搜 figma、钉钉能找到；“填 key 连接”的行点“说明”能看到它怎么连、开放后会怎样。
- “渠道”有飞书机器人、其他机器人、Telegram、QQ / 微信机器人（OneBot）；“访客提问”和“私聊指令”在“代你回复”；“网页地址”在“设备”最上面；“成员”的登录方式下面有链接到 设置 → 采集 → 其他平台，点了切到采集页。
- 内置角色挂技能：在 Agent 页给主助手挂一个技能，`library/_roles/` 下只多一个 `assistant.overlay.yaml`，没有 `assistant.md`；omem 更新后主助手照常用新说明、技能还在，不提示合并。以前为挂技能复制过的主助手，更新后启动日志有“内置角色 assistant 只多挂了技能或工具：改成叠加设置”，Agent 页不再显示“已自定义”。
- 侧栏没有“平台采集”。没连任何平台时问主助手“把我 Notion 里的 X 存进来”，它没有 `connect_*` 工具，会请你去账号页连接；连了 Notion 以后再问，它用 `connect_list`、`connect_read` 读并存成材料。

## 场景包与插件渠道（2026-11-14）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| PL1 | 启用带规则的插件；启用规则，停用再启用插件；删除规则后重载 / 重装 | 第一次导入停用，来源可见；本人改过的状态保留；删除后不重建；插件新增文件照常导入 | `test/kernel/modules/plugin-pack.test.ts` |
| PL2 | 启用同时带网址和命令 MCP 的无代码插件；填密钥后停用再启用 | 网址项保留未填密钥名；命令项等信任，确认框列命令；档案短名加插件前缀；同名服务不覆盖；卸载后服务器和密钥仍在 | `test/kernel/modules/plugin-pack.test.ts` |
| PL3 | `omem plugin pack` 或设置页打包档案、技能、规则、MCP，再在另一个数据目录 `plugin install <目录>` | 全部技能资源被复制；规则停用；MCP 无值；缺技能 / MCP 的档案有提醒；安装是副本，无代码不要求信任，命令 MCP 仍要求 | `test/kernel/modules/plugin-pack.test.ts`；网页表单见下方验证记录 |
| PL4 | 复制文本含已存密钥（含跨行）、用户目录路径；逐文件 `--allow`；非本人调用打包 API | 未放行时报告文件和行、没有输出；放行只针对精确文件、只放行用户目录路径，已存密钥放行了也拒绝；MCP 值不导出；不能写入 live / 仓库 plugins 或已有目录；非本人 403 | `test/kernel/modules/plugin-pack.test.ts` |
| PL4a | 打包一条带脚本的规则；打包一条带完全访问和所属空间的规则；装一个规则里带脚本、转发、完全访问的包 | 带脚本的拒绝打包；完全访问、未打包的空间、会话、指定的 AI 不进包并有提醒；导入时带脚本或转发的不创建、插件详情写明原因，其余规则停用着导入且没有完全访问；包里档案写的不是包自带的 MCP 服务名被忽略 | `test/kernel/modules/plugin-pack.test.ts` |
| PL4b | 在另一个插件的密钥设置中保存 1、6、7 字符短值，打包含该值的普通文本；再保存 8 字符及更长的密钥、嵌套 JSON 密钥并打包含密钥的文本 | 短值不阻断打包，文本原样保留且清单设置为空；长密钥和 JSON 展开的长密钥拒绝打包并报告文件与行，长密钥用 `allow` 也不放行，失败不写输出目录 | `test/kernel/modules/plugin-pack.test.ts` |
| PL5 | 在临时数据目录安装渠道测试插件，隔离信任，再选择在 omem 里运行；绑定本人并收发；未绑定人和未 addressed 群消息 | 隔离模式明确拒绝；未绑定时不启动运行；本人发言经假 ACP Agent 的真实 ACP/MCP 桥跑完一轮、回复经 send；后续线程发送和本人 / 成员通知到对的 chat / topic | `test/kernel/modules/providers/plugin-channels.test.ts` |
| PL6 | 渠道 send 抛错；停用，再启用和撤销信任 | 出错只记录，不抛进运行；设置 → 渠道 有最近错误和插件设置链接；停用后 sender / sink / 旧 receive 都失效，重启不重复注册 | `test/kernel/modules/providers/plugin-channels.test.ts`；1440 / 390 界面检查见下方验证记录 |
| PL7 | 打包多个空间、挂载技能、空间内的规则和档案，装到全新数据目录并启用 | 清单只带结构，无材料、页面、记忆、成员、路径、会话或其他设置；按清单顺序创建、未知字段忽略、技能挂到 settings.skills，档案和规则落到该空间，规则停用；旧 space 与 spaces 合并，详情显示创建状态 | `test/kernel/modules/plugin-pack.test.ts` |
| PL8 | 同 id 空间已有本人设置时启用；停用插件再启用、重载、卸载 | 已有空间全部字段不变，详情显示“已有同名空间，没有改动”；创建记录跨重载保留，停用和卸载都不删除空间；停用的包不建新空间 | `test/kernel/modules/plugin-pack.test.ts` |
| PL9 | 打包个人 / 代码仓库空间；清单引用包外技能、id 重复或不规范；遗漏规则 / 档案空间和挂载技能；重复 CLI --space；非本人请求带 spaces 的 API | 不可打包类型明确报错且不写文件；无效清单拒绝；遗漏依赖提醒含空间名称与 id；CLI 和网页 API 共用检查，选择项不列个人或仓库空间，非本人 403 | `test/kernel/modules/plugin-pack.test.ts`、`test/kernel/identity/permissions.test.ts` |

空间结构验证（2026-11-15）：

- `npx vitest run test/kernel/modules/plugin-pack.test.ts test/kernel/identity/permissions.test.ts --maxWorkers=2 --no-cache --configLoader runner`：2 个文件，33 项通过、0 失败（打包 22 项、权限 11 项）；只运行本次改动的测试文件，关闭缓存并用 runner 避免写共享依赖目录。
- `npx tsc --noEmit -p .`、`npx vue-tsc --noEmit -p web/tsconfig.json`：均通过，0 项诊断。Vue 检查用临时 Node 预加载在内存中指定声明输出位置，避免写入共享依赖目录，原配置不改。
- `node scripts/screens.ts <预览地址> <临时截图目录>`，另用 Playwright 检查浅色 / 深色的 1440 / 390 视口：展开表单、选择空间与依赖、写包、遗漏提示、插件创建 / 已有状态、Esc 收起共 4 组通过，0 横向溢出、0 页面脚本错误。虚构数据与临时截图验证后删除，仓库截图未更新；未运行全套测试、未调用真实模型。
- 空间没有来源列，因此仅用插件安装记录保存创建结果。

原有验证记录（2026-11-14）：

- `npx vitest run test/kernel/modules/plugin-pack.test.ts test/kernel/modules/providers/plugin-channels.test.ts test/kernel/modules/plugins.test.ts test/kernel/modules/plugin-install.test.ts test/kernel/modules/providers/plugin-connectors.test.ts test/kernel/modules/plugin-sandbox.test.ts test/kernel/modules/plugin-services.test.ts test/kernel/modules/providers/plugin-voice.test.ts test/kernel/identity/connections/connect-plugin.test.ts test/kernel/peers/peer-plugin-page.test.ts test/kernel/tools/mcp-servers.test.ts --maxWorkers=2 --configLoader runner --no-cache`：11 个文件、70 项通过，0 失败；新增打包测试 13 项、渠道测试 5 项。`runner` 与关闭缓存避免写入共享依赖目录。
- `npx tsc --noEmit -p .`、`npx vue-tsc --noEmit -p web/tsconfig.json`：都通过、0 项诊断。Vue 检查通过临时 Node 预加载在内存中指定生成声明的位置，不改原 tsconfig、不写共享依赖目录；验证后删除临时声明和脚本。
- 用虚构的“示例商城 / 项目 A”临时数据运行 `node scripts/screens.ts <预览地址> <临时截图目录>`，检查设置 → 插件、渠道和规则页的 1440 / 390 视口；另用浏览器走过展开勾选、写包和遗漏依赖提醒、渠道设置链接、本人 id 设置、规则来源，共 10 个视图检查通过，0 个页面横向溢出、0 个脚本错误。没有更新仓库截图。
- 未接真实聊天平台，未调用真实模型。既有名字上限仍有效（档案加前缀后 48、MCP 40）；插件自建的定时器 / 网络监听没有关闭回调接口，宿主关闭消息和投递入口，不能代替插件关闭任意自建资源（见 plugins.md“渠道”）。

## 插件管理与第三方插件（2026-11-07，docs/v2/plugins.md）

- 设置 → 插件：每个插件显示来源（内置 / 来源字符串 / 数据目录里的）、版本，以及它会做什么。关掉 Figma 平台包的“启用”：账号页 Figma 只剩一项“读取”，`connect_list` 不再列出 Figma 的读取类型；再打开就恢复，都不用重启。关掉英语练习，侧栏入口消失。
- 在“安装插件”里填 `github:<某个 omem 插件仓库>#<tag>`：出现在列表里，状态是“带代码，未信任”，权限里列出清单声明的内容；点“信任并运行”，弹窗里同样列出这些；确认后它的工具可用。
- 填一个不带 tag 的 GitHub 地址，提示要写 tag；填一个和内置插件同 id 的包，被拒绝。
- “更新”填新的 tag：版本变了，状态变成“代码改过，需要重新确认”。“删除”后目录没了，它存下的材料还在。
- 隔离运行：信任时默认“隔离运行”，卡片上显示这个标记；让它的工具读 `secrets/` 下的文件或运行程序都被拒（ERR_ACCESS_DENIED），它经 `ctx.connection` 读平台、存材料照常。用了内容块的插件隔离运行时提示要选“在 omem 里运行…”，确认框是红色、说明它能读写所有文件。
- 命令行：`omem plugin list` 列出插件；`omem plugin install npm:<包>@<版本>` 后重启 omem，设置页能看到它。

## 界面设计协作 A1：Figma 读写工具（2026-12-10，docs/v2/loops/ui-design.md §9）

- 账号页连接 Figma，打开“读设计稿”。给主助手贴一个带 `node-id` 的画框链接，说“读一下这个画框的布局”：它用 `figma_node`，回答里的间距、内边距、字号和 Figma 右栏一致；组件实例说出组件名和变体值；绑定了变量的属性说出变量名（非企业版说只拿到变量 id）。
- 对一个很大的页面画框说“读到最深”：结果写明只给到第几层，被截掉的节点带“下面还有几个”。
- 说“把这个画框截个图给我看”：它用 `figma_render`，回复里的链接打开是这张图；运行页的产物里有它。在插件页或外部 Agent 里（没有运行）调用时，返回 `/api/files/…`，本人登录后能打开。
- 企业版文件说“把变量整理成 token”：`figma_tokens` 给出颜色（浅色 / 深色各一份）、间距和圆角档位；别名变量是最终的颜色值。非企业版文件同样的话：说明“只读了样式”，颜色和字号来自发布的样式。
- 说“列一下组件库里的按钮有哪些变体”：`figma_components` 列出 Button 组件集的变体属性和取值，带 key。
- 账号页 Figma 多了“写评论”“写开发资源”两项，没打开时让助手发评论：它说要在账号页打开“写评论”，本人收到授权链接；打开后再说一次，Figma 里那个节点上出现评论，显示的是本人的名字；设置 → 审计里有一条 `plugin.tool.write`，运行页有一条“figma_comment 已写入”。
- 说“把这个原型链接挂到这个画框上”：Figma 开发模式里选中画框，开发资源里有这个链接。
- 本人在账号页 Figma 的“共享给成员”选“指定成员”加上小林。小林没连 Figma，在对话里让助手读稿和发评论：都能做；Figma 里评论显示本人的名字，正文末尾是“（由小林经 omem 发出）”；审计里 actor 是小林、`connectionOwner` 是本人。小林的账号页 Figma 下写着本人共享给了他。没被选中的小王看不到 `figma_*` 工具。改回“只给自己”后小林也看不到。
- 小王自己连了 Figma：即使本人共享给所有成员，他的评论仍以他自己的身份发，没有署名。飞书等别的平台的连接没有“共享给成员”这一栏。

## 界面设计协作 D1：omem 的 Figma 插件（2026-12-11，docs/v2/loops/ui-design.md §9.3）

自动测试：`test/loops/uidesign/figma-plugin-channel.test.ts`（配对、通道只认插件令牌、跨域头、超时、运行结束取消）、`test/loops/uidesign/figma-canvas-tools.test.ts`（五个工具对着假插件、审计、快照转图层）、`test/loops/uidesign/figma-plugin-executor.test.ts`（执行器对着假的 `figma`）、`test/loops/uidesign/figma-plugin-build.test.ts`（构建和客户端）。下面要在真实 Figma 里手动走，这台开发机上没有 Figma，一步都还没走过：

- **构建和导入**：`OMEM_URL=https://<常驻服务器的地址> pnpm --filter omem-figma-plugin run build`，`dist/manifest.json` 的 `allowedDomains` 只有这个地址。Figma 桌面端 → Plugins → Development → Import plugin from manifest…，选它；从菜单启动，窗口约 320×480，显示“连接 omem”，地址已填好。深色主题下颜色跟着变深。
- **配对**：在 omem 账号页“Figma 插件”点“生成配对码”，粘进插件点“配对”：插件显示 omem 的主机名、“以 某某 的身份”、文件名和页面，状态“连着 omem，等任务”。账号页刷新后这一行写“开着：「文件」· 页面”。同一个码再配一次报“用过”；等十分钟以上再用新码报“过期”。关掉插件再打开，不用再配。
- **跨域**：插件窗口的开发者工具（Plugins → Development → Show/Hide console）里没有 CORS 报错；在浏览器里对别的接口（比如 `/api/uidesign/stats`）发带 `Origin: null` 的请求，回应里没有 `Access-Control-Allow-Origin`。
- **读选中**：在 Figma 里选中一个画框，对助手说“看看我选中的这个合不合规范”：它先 `figma_canvas_selection`，回复里有图层链接和快照句柄，再 `uidesign_check`，问题里的节点 id 能在 Figma 里找到。说“截个图”时运行页的产物里有选中画框的图。什么都没选时它说请先选中。
- **画**：说“在草稿页画一个退款详情卡片：标题、金额、撤回按钮用组件库的按钮”：Figma 里出现（或新建）“AI 草稿”页并切过去，图层画在已有内容右边；按钮是组件实例，变体对；规范 `tokens.json` 有 `figmaVars` 时，填充颜色和间距在右栏显示为变量。Ctrl/Cmd+Z 一次整个退回。插件的最近任务里有这一条。设置 → 审计里有一条 `figma.canvas.draw`，actor 是本人、带文件 key 和“画了几个”。
- **画不成的**：让它用一个不存在的组件 key 和一个没装的字体画：其余照画，回复里列出“组件 key … 不存在”“字体 … 装不上，用了 Inter Regular”。
- **改已有图层要确认**：选中一个文字图层，说“把这个标题改成‘申请撤回’”：插件里出现要确认的改动（图层名、所在页面、“文字改成…”、理由），状态“等你确认”。点“不执行”：画布不变，助手说没有执行；再说一次，点“执行”：文字变了，一次撤销能退回。再说一次后五分钟不点：助手说没有执行。
- **标注**：对上面读选中的那次检查说“把问题标到稿子上”：节点上出现以“omem ·”开头的标注（Dev Mode 里能看到）；不支持标注的节点旁边出现带编号的小标签，页面图层里有“omem 标注”分组。点插件里的“清掉 omem 的标注”，两样都没了。
- **按原型生成**：对一个确认过版本的原型说“把审核中这个场景生成到 Figma 里”：`figma_canvas_from_proto` 画出整页；规范里有 Figma key 的组件是实例，其余是按样式画的图层；回复写明多少个换成实例、多少处写死、哪些组件没有 key。
- **只动自己的画布**：本人和小林各自配对、各自开着插件。小林在对话里让助手画：只画进小林开着的文件。本人的插件关着时本人让助手画：立刻说“本人的 Figma 插件没开着”，不会画到小林那里。账号页里小林看不到本人的配对，作废不了。
- **作废和断线**：在账号页作废配对，插件马上回到“连接 omem”并写原因。重启 omem：插件显示“连不上 omem……几秒后重连”，服务起来后自己连上。
- **组织内发布**：桌面端 Plugins → Manage plugins → Publish，发布对象选组织，拿到 id 后用 `OMEM_FIGMA_PLUGIN_ID=<id>` 重新构建再发；组织里另一个人从插件列表装上，读选中时快照的地址带文件 key（`enablePrivatePluginApi` 生效）。

## 平台包（2026-11-07，docs/v2/adapters/connectors.md）

- 账号页连接 Figma 时列出三项：读设计稿、读评论、读项目和团队的文件列表；只勾第一项时，Figma 授权页只列这几项权限。
- 给主助手贴一个 Figma 文件链接，说“读一下”：它用 `connect_read`，回复里有页面、画框和画框里的文字、评论；说“存下来”后材料页有 `figma:file/<key>`，同一个链接再存显示没有变化。按页面存的验收见下面“Figma 按页面”。
- 说“盯着 GitHub 的 acme/app，有更新就收进来”：它用 `connect_watch`；账号页 GitHub 下面出现这一项，几秒后显示“上次 …”，材料页有最近 30 天更新过的 issue。在 GitHub 上新加一条评论后点“立即同步”，那个 issue 的材料更新，其他 issue 没有重读。
- Google 文档 / Gmail 会话 / 日程各读一次，看正文的格式。
- 用 `test/kernel/identity/connections/google-sync.test.ts` 的假接口订阅 300、301 个 Gmail 会话和 1000、1001 个同秒更新的日程。每轮最多读 50 份正文，Gmail 最多取 3 页列表，日历最多取 4 页。中途重开数据库、重新加载插件，所有编号最终各读一次。
- 首轮或续页限流、详情暂时失败，重试仍覆盖原来的范围。空页能继续，过期页令牌可从原范围重读，反复失效显示错误。换同名账号、取消订阅或失去空间权限后，旧请求不能继续收材料。
- 盯着的对象没有权限、或连接过期：账号页那一项显示错误，其他盯着的照常同步。

## Figma 按页面（2026-12-11，docs/v2/adapters/connectors.md“Figma 按页面”）

自动：`test/adapters/platforms/figma/figma-pages.test.ts`（假 Figma）。

| 场景 | 期望 |
|---|---|
| 乱序的文字节点 | 按位置分行、行内从左到右，同一行用竖线连起来；表格里重复的“背景”“常规”都在 |
| 三种字号 | 最大的写成 `###`，第二档 `####`，其余是 `- ` 行；只有一种字号时没有标题 |
| 超链接 | 整段、局部（`characterStyleOverrides`）都成 Markdown 链接；指向节点的写成 Figma 节点地址 |
| 默认名的画框 | 标题换成画框里最大的那段字；没有文字只有组件的写“画框 <id>” |
| 分隔页、没有文字的页 | 不产生材料 |
| 页面超过上限 | 材料正文是“这一页太大，没读：<页面名>（N 个顶层节点）”，别的页照常 |
| 盯着文件 | 每页一份 `figma:page/<key>:<页面 id>`，标题“文件名 · 页面名”；游标是 `lastModified` 加评论数和最新评论时间；以前的 `figma:file/<key>` 标成删除留墓碑 |
| 再同步 | 文件和评论没变时不读页面；文件改了，没改的页面不算改动；只加了评论也会重读 |
| 评论 | 钉在节点上的归到那一页、注明画框；没钉的放在第一页；一次同步只取一次评论 |
| 盯着项目 | 项目里改过的文件按页面存，不再存整份 |

手动（本人，真实 Figma，没验）：

1. 账号页连 Figma 并打开“读设计稿”“读评论”。对助手说“盯着这个文件 <规范文件链接>，存进团队空间”。几分钟后材料页有一批“<文件名> · <页面名>”，页数等于文件里有文字的页面数，分隔页没有；以前存过整份的，那一份显示已删除。
2. 打开“颜色”或“按钮”这类页面的材料：表格行是“色值 | 名字 | 用途”一行一条，标题层级和稿子里的大字对得上，“PC 设计组件”这类入口是能点开的链接，每节下的“在 Figma 打开”跳到对应画框。
3. 在有两千多个图标的那页：材料要么正常列出组件，要么写“这一页太大，没读”，同步不报错，别的页面都在。
4. 在 Figma 某个画框上加一条评论，账号页点“立即同步”：只有那一页的材料多了这条评论，别的页面没有改动。
5. 搜“按钮 主色”这类问题，命中落在对应页面的材料上，引用能点回那一页。

## GitHub 的日常开发工具（2026-11-29，docs/v2/adapters/connectors.md）

- 本人连了 GitHub（只勾“读公开仓库”）。对主助手说“看看 acme/app 打开的 PR”：它用 `github_pulls`，列表末尾说怎么看下一页；再说“#7 现在能合吗”：它用 `github_pull`，回复里有能否合并、每个评审人的结论、检查汇总。
- 说“看看 #7 的 CI 为什么挂了”：它用 `github_checks` 或 `github_run logs="failed"`，回复里有失败的任务、步骤和出错附近的日志，没有时间戳和颜色码。
- 这台机器到 GitHub 的网络不稳（TLS 握手偶尔被重置）时连着问几次：每次都读得出来，日志也取得到；宿主对握手前就断开的请求和中途断开的读请求各多试两次（`test/kernel/identity/auth-fetch.test.ts`）。一直连不上才回复“连不上 <主机>（原因）”。2026-12-05 常驻服务器连真实账号时，重试前三次调用里有一次失败、失败日志一次没取到。
- 让它读一个私有仓库：回复里有补授权的链接，私聊收到一条“GitHub授权：助手需要你确认”的通知；打开链接是登录页“给 omem 授权 GitHub”，“读私有仓库”已勾上；授权回来后，原来的对话自己出现一轮 `[授权]`，接着把刚才的事做完。
- 让它“开一个从 feat/x 到 main 的草稿 PR”：直接开出来，回复里有链接；审计里多一条 `plugin.tool.write`，参数有仓库和分支，没有正文全文。
- 让它“关掉 #7”“删掉 feat/x 分支”“把 v1.2 发布出去”：每个都先出批准卡片；批准后才调用。让它删默认分支：拒绝并说明。
- 设置 → 安全 → 工具审批：搜 `github_`，能把任意一个工具放到每次问 / 做完告诉 / 不用问；改了以后重启 omem，档位不变。
- 设置 → 安全 → 操作规则：加一条 omem 工具规则 `github_pr_create`、`$.base` 匹配 `^main$`、要批准：往 main 开 PR 出批准卡，往别的分支开不出。
- 一件长任务的交付已经开了 PR：跟进这一轮能用 `github_pull`、`github_checks`、`github_run` 看它能不能合、检查结果和失败日志，报告里写的是核实过的结果；它没有开 PR、合并、重跑这类写入工具。停用 GitHub 平台包后，跟进的工具里没有这三个，提示词里也没有“已经开了 PR 的交付”一节（`test/adapters/platforms/github/github-tools.test.ts`）。
- 在一个限制了 OAuth 应用的组织仓库上调用：通知里的链接指向 GitHub 的授权应用页面，不登记“授权回来接着做”。账号只有读权限的仓库上开 issue：回复让去找仓库管理员，没有通知。

## 和别人的 omem 共享（2026-11-05，docs/v2/kernel/multi-user.md 第 5 期）

- A 将空间设为“检索＋引用”，B 关注后给成员只读权限并关联到项目。成员问答和 Wiki 可检索、在线读和引用材料、页面和记忆。B 只存地址，材料、切片、页面、记忆和引用快照里没有原文。单份取回和整批同步都被拒。
- B 的 Wiki 读者没有订阅空间权限时，写入退回。补权后能写，点开看到 A 当前的指定行。A 收回空间、缩小类型、限制材料或 B 收回读者权限后打不开。恢复同一授权后旧引用能打开。停止共享后须用新码重新配对，原码仍无效。
- A 修改或删除已同步的材料，B 下次同步更新副本或清空正文，B 引用它的自有 Wiki 保留正文并标出变化或删除。以上用 `test/kernel/peers/federation.test.ts` 的两台临时服务验证。
- A 服务：设置 → 设备 → 和别人的 omem 共享，选一个空间“可同步”，内容勾 Wiki、记忆、文档，生成配对码。
- B 服务：设备页粘贴配对码添加；“关注别人共享的空间”里选 A、选那个空间，勾“同步到本机”后关注。
- B 上让助手问那个空间里的事：它用 peer_search 查到 A 的内容，引用前用 peer_read 取到本机，回答里的引用打开的是 B 本机的只读空间。
- B 上点“立即同步”：A 的页面、记忆、文档出现在 B 的只读空间，页面里的引用指向 B 本机的副本；B 上任何人都改不了这个空间。A 改一个页面后，下一次同步 B 也更新。
- A 没共享的内容类型（比如聊天）和别的空间，B 搜不到也读不到；用 A 的服务账号令牌访问 A 的其他接口被拒。
- A 点“停止共享”：B 的检索立刻查不到 A（结果里说明 A 没有回应），同步报错停下；已经同步过去的内容留在 B。
- 验证记录：`test/kernel/peers/federation.test.ts`（两台服务在同一进程：服务账号、授权范围、现场检索、引用时落地、同步页面和记忆并换引用、镜像只读、增量同步、停止共享）；设备页的共享区在 1440 宽度看过。

## 只对部分人开放的材料（2026-11-05，docs/v2/kernel/multi-user.md 第 6 期）

- 空间管理者在材料页把一份材料设为“受限”：同空间的其他成员在材料列表、检索、助手的 read_source 里都看不到它；管理者和本人照常能看。
- 同一条规则先只借成员的登录，再切到“为这位成员做”。后者的检索、全文扫描、材料清单和记忆只给双方能读的内容。受限副本不占展示名额，标注不附受限的更正原文。授权后可读，撤权后即使复用回放缓存也读不到。见 `test/context/search/permissions/for-member.test.ts`。
- 共享空间里写页面引用这份材料：助手被拒，说明要换成可以公开的依据。飞书回答引用它时不生成分享链接；别的服务检索不到它。
- 在空间设置里打开“飞书文档按各人的飞书权限显示”：没连接飞书的成员看不到这类文档；连接了的成员检索先只看到标题，打开时 omem 用他的飞书问一次，能看的显示全文，不能看的被拒；一天内不再重复问。本人不受限。
- 非本人的空间管理者只能改这个开关，改别的空间设置被拒；任何人都不能手动把空间设成镜像。
- 验证记录：`test/kernel/identity/visibility.test.ts`（受限的读、列、检索、工具、管理者、对外与页面引用；飞书权限按人缓存；空间设置的限制）；飞书权限接口用假返回，没有连真实租户。

## 飞书卡片排版、@ 处理人与思考气泡跟随话题（2026-11-06）

取代 2026-11-04 的“飞书选项卡片布局”中长短混排的部分。

- 提问卡片的选项只用一种排法：选项都短（不超过 8 个汉字的宽度、没有换行）时排成按钮，按手机宽度分行、各行个数尽量平均（五个是 3 + 2，四个稍长的是 2 + 2），每行在更窄的屏幕上仍会自动折行；只要有一个长选项，所有选项都按编号逐行显示完整文字，右边各有一个“选择”（下一步建议是“继续”），推荐的第一个是主按钮，长文字换行时按钮居中对齐。
- 选项文字里的 Markdown 字符（`* _ [ ] < > :` 等）按 HTML 实体转义，`ppe_tool`、`[原样]` 原样显示，不再出现反斜杠。
- 问题里列了两条以上编号要点（1. 2.、①②）时，输入框是多行的，提示“可以整体回答，也可以按编号逐条写”；只有一个问题时仍是单行。点选项、写文字、批准/拒绝的回调和以前一样。
- `lark_card` 的表单（一次问几件事）：每个字段上方一行粗体的问题，几个问题时自动编号（label 自带编号就不加），必填带红色星号，下拉、选人、日期、输入框都撑满一行，问题之间留出间距，提交行在最后。按钮块按手机宽度分行，太长的按钮独占一行撑满。
- 要人处理的卡片在群里 @ 那个人：提问、审批、规则启用确认、编码交办里要本人决定的卡片，开头是 `<at id=…>`（本人用发卡片那个机器人应用里的 open_id，成员用主机器人的 open_id 或 user_id）；发在本人和机器人的私聊、或已知不是群的会话里不 @；下一步建议不 @。`lark_card` 带按钮或表单、限定了 `allowed` 时，在群里 @ 其中机器人认识的 id（本人、见过的人），给了 `mentions` 时只按 `mentions`。
- 群里有人 @ 机器人：回答开头 @ 提问的人，本人在群里问也一样；访客模式的回答和拒绝同样 @；私聊不 @；别的机器人 @ 它时不回 @（避免来回转交）。
- 思考气泡：在话题里回复机器人，气泡和回答都在这个话题里。后台的一轮（编码交办结束后助理看结果、协调回合、交办的 Agent 回合）锚在会话最后一条消息上；会话本身没有话题时，先查这条消息是不是已经在话题里或成了话题根（编码进度卡片会在交办请求下开话题），是就把气泡发进那个话题，和普通回复落在一处；查不到就照旧。规则把触发消息记为会话最后一条消息时，同时记下它所在的话题。
- 验证记录：`test/adapters/channels/lark/cards/lark-cards.test.ts`（表单与按钮的 JSON、提问卡片和 `lark_card` 在群里与私聊的 @）、`test/kernel/asks/asks.test.ts`（选项排法、转义、多行输入）、`test/adapters/channels/lark/lark-answers.test.ts`（真实的机器人消息处理：群里回答与访客回答 @ 提问人、私聊不 @；话题里回复时气泡建在话题里；锚点成了话题根时后台气泡跟进话题，关掉这一查就失败）。卡片只用假客户端核对了 JSON，没有发到真实飞书看排版。

## 慢检索与网页响应（2026-11-05）

- 对有切片和向量的大库，在包含大量空空间的范围内连续检索两次。向量计数、分页的查询计划命中 `chunks_vector_space`，第二次不再查询已加载的空空间；向空空间写入第一个向量后能搜到，删除、复用切片 ID 或迁移空间后结果跟随变化。
- 子进程执行长时间同步查询时，网页设置接口仍可响应；排队和执行均受通道时限约束，超时终止正在查询的进程，不继续积压计算，下一次能重建只读进程。没写时限的查询从进程就绪起算 5 秒，启动另外最多等 15 秒；还在启动时超时的不关进程，下一次接着用，60 秒还没启动完才关掉重来（`test/context/search/read-pool.test.ts`）。向量超时保留全文命中；其他空间不能混进结果，数据库写入在子进程中被拒绝。
- 让一个 SQL 子进程执行慢查询，同时从网页发起全文检索。检索经另一进程返回命中的材料，慢查询超时后其他进程排队的任务继续完成。诊断列出同通道的全部 PID 和 RSS 合计，服务关闭后子进程都退出（`test/context/search/search-process.test.ts`、`read-pool.test.ts`）。
- 一次检索里，全文和其余几路同时查，其余几路一个接一个；结果和先后不变，出错照样报给调用方（`search-together.test.ts`）。全文按索引排名后再读回：范围外有很多更靠前的切片时，范围内的一条不少，名次和分数与连表排名一致（`text-index/text-index.test.ts`）。只查几个空间时先圈出这几个空间的切片再排名，结果同样一致。
- 运行的 `search` 事件记录最多 160 字查询摘要、哈希、空间数、各阶段耗时和是否有通道未完成；服务日志和 `diag.searchLatency` 只含哈希与耗时。`diag.toolLatency` 计入只有 `tool-call` 的运行，同一工具不因同时有 Agent 展示事件而重复计数，原生读文件工具仍计入。
- 回归：`test/context/search/vectors.test.ts`、`test/context/search/search-process.test.ts`、`test/kernel/runs/run-bulk-slot.test.ts`；升级兼容回归按真实前置版本建立旧库，不假定目标迁移永远是最后一项。
- 规模：`node scripts/bench-scale.ts --vector-loading`，默认 65 万切片、64 维、130 个空间，57 个有向量；输出冷 / 热加载时间、事件循环最长延迟和缓存规模。`--engine <旧版 vectors.ts> --without-space-index` 在独立临时库运行旧版对照。公开集质量与测量结果见 evaluation.md。

- 本地向量编码也必须离开网页主进程：后台批量编码与检索分开排队，问题编码走交互通道；加载新模型失败时不清空旧模型的向量。加载期间在游标前后新增向量，最终缓存条数与数据库一致，不重复追加即将被分页读到的向量。

## 飞书完整复制与节点授权（2026-11-05）

- 共享知识库的完整复制先生成审批卡，不提前写入；本人批准后用固定的 `wiki +node-copy` 复制，返回新节点供回读。通用 `lark_read` / `lark_write` 不放开高风险操作，外部 Agent 不能调用复制和授权入口。
- 成员缺读节点和复制权限时，复制前只收到一张授权卡，链接预勾「让助手写文档」。单独勾选写文档会同时申请定位知识库、读取正文、复制、移动和上传素材所需权限。选项不包含最近文档搜索。之前等 `wiki:wiki` 的复制任务拿到 `wiki:node:copy` 可以续跑。同一轮重复调用沿用这张卡，后来发现新的权限时更新原卡。（`test/kernel/identity/connections/connections.test.ts`、`test/kernel/asks/notify/notification-card.test.ts`）
- `lark_doc_authorize` 申请本人指定节点的 create / copy / edit / move；待批重复请求共用一张卡。批准只存权限，不写文档；后续会话、定时规则和未来新增子页面复用批准。
- 每次执行读取飞书当前祖先链；同名节点、其他知识库、循环或快捷方式不继承。文档移出范围后再次请求审批，移动的两端都须在范围内，整篇覆盖单独审批；批准按用户和操作隔离，较新的拒绝压过旧批准。
- 群内和定时任务发起的文档审批均发本人机器人私聊，只有本人可答，执行结果仍回原任务。
- 验证：`test/adapters/channels/lark/docs/lark-wiki.test.ts`、`test/loops/rules/rule-confirmation.test.ts`、`test/kernel/peers/peer-tools.test.ts` 和 `test/kernel/tools/tool-help.test.ts`；仅用假飞书客户端，不复制真实文档。真实 Codex（gpt-6.1-sol / low）在隔离库完成两个问题：先申请节点授权并复制，再按已有授权复制下一期；两次复制只产生一次审批，复制后均回读。`LANGUAGE=C pnpm run check` 通过（862 项测试、类型检查及构建）；本机中文 Git 诊断会使一个既有推送测试失败，固定诊断语言后通过。

## 规则隐藏气泡与失败通知（2026-11-05）

- Agent 动作可独立设置隐藏思考气泡与失败收件位置（本人 / 群聊），成功回复策略保持独立；群内失败不再自动重复发送最终回答。
- 规则 Agent 用 report_rule_failure 报告无法完成的任务；宿主按原规则里的收件设置发送，不让 Agent 自选目标。后端异常同样报告；并发报告只发送一次，群投递失败回本人。外部 Agent 和其他用户不能报告本次运行。规则启动就失败，飞书不补发只有标题的气泡。
- `test/loops/rules/rules.test.ts` 和 `test/loops/rules/rule-failures.test.ts` 覆盖配置、任务上下文、两种投递、并发去重、外部调用，以及启动前失败和群投递失败转本人；`test/adapters/channels/lark/docs/lark-wiki.test.ts` 核对完整复制只传目标节点或目标空间其中一项，避免 CLI 互斥参数错误。
- `LANGUAGE=C pnpm run check` 通过（872 项测试、类型与构建）；真实 Codex（gpt-6.1-sol / low）在隔离库遇到模拟复制失败后调用 report_rule_failure，只产生一条本人通知，不重试写入、不发群消息。

## 旧交办同步目标分支（2026-11-05）

- 运行页和需求工作面板默认合并（merge），可选变基（rebase）；API 和 continue_code_run 同样默认合并，显式选择才逐个重放提交。
- 目标已是工作区祖先时，两种模式都直接跳过，不改变暂存、未暂存、未跟踪文件；显式变基从实际共同祖先开始，不按过时的切出点重放旧历史。
- 目标在已同步历史内或继续前进时，可在补丁检查通过后应用；多仓库预检失败时，接收区回到这次操作前的实际 HEAD，并保留原有未提交改动。
- test/loops/coding/code-sync.test.ts 和 test/loops/coding/git/code-worktrees.test.ts 共 32 项通过；全量检查 872 项通过。真实 Git 临时仓库覆盖默认合并、显式变基、跳过同步和失败回滚。
- 浏览器以虚构演示数据检查规则两个选项可独立切换、默认 merge 与显式 rebase 的确认说明；1440 / 390 宽度均无横向溢出，文档截图已全部重新生成。

## 静默改成工具调用 stay_quiet（2026-11-06）

起因：群里有人 @ 机器人提问，助手在普通问答轮直接回了 “QUIET”，宿主只在唤醒、盯群、交办回交几类轮次认这个词，于是把 “QUIET” 当回答发了出去。

- 没有要说的改用工具 `stay_quiet(reason)`（分组 ask，说明在 `skills/omem/references/owner.md`），宿主不再按回答文字判断：回答写 “QUIET” 也照常发出。
- 能用的运行（`src/loops/chat/quiet.ts` 的 `mayStayQuiet`）：唤醒（会话里的唤醒轮、档案的唤醒运行）、盯群的一批消息、规则触发的档案（含静默排查、旁听会议）、交办交回给助手的修改项（`handoff.kind = code-tasks`）、后台角色（ingest、distiller、triager、heartbeat、curator、coach、item-follow、memory-organizer、wiki-linter、wiki-organizer 的工具清单里有它）。本人或别人的消息、点卡片回答后接着的一轮、编码交办停下后的汇报、交办的 Agent 轮次都不能用：调用会被拒绝，提示直接回答。会话的 Agent 会话各轮共用，所以工具在会话里一直在，只是答人的那一轮被拒，提示词也只在能静默的轮次提到它。
- 调用后：会话里的这一轮不发回答、不进运行列表；唤醒运行的思考气泡不发出；规则触发、没发过任何飞书消息的，气泡撤回或不建；已经用 `lark_send` 发过结论的保留气泡、不再重复发。后台角色的结果记为无事可报，`summary` 用它写的话，没写就用原因。旁听会议的窗口调用了它，它写的内容不进会后纪要。
- 提示词和角色说明里“只回 QUIET”全部改成“调用 stay_quiet”（`roles/*.md`、`_common.md`、`sessions.ts`、`wakes.ts`、`rules/actions.ts`、`lark-meetings.ts`、`wake_later` 的说明）。本人自定义过的后台角色要在 Agent 页合并源码版，才拿到新工具和新说法；没合并的，那个角色的空巡检会留在运行列表里。
- 验证记录：`test/loops/chat/quiet.test.ts`（各类运行能不能静默、工具拒绝答人的一轮、角色清单；真实 ACP：唤醒轮调用后不发、不进列表；答本人的一轮调用被拒、回答照常发出），`test/adapters/channels/lark/lark-answers.test.ts`（规则档案调用后不回复、气泡撤回或不建），`test/adapters/channels/lark/lark.test.ts`（规则运行发过结论后静默不重复发；唤醒复查静默不发；回答文字是 “QUIET” 时照常发出），`test/adapters/channels/lark/meeting-rules.test.ts`（静默的旁听窗口不进纪要）。

## 运行页“编码”与统一的交办视图（2026-11-06）

- 运行页切到“编码”：编码中、等你决定、完成等确认、你停下的、已推送的交办各一行，分别在“进行中 / 等你 / 搁着 / 已结束”；两天没动的“等你”项移到“搁着”并写几天没动；几十轮的交办也只有一行，搜索后几轮的标题能找到它。
- 打开一次交办：顶部写现在在做什么、下一步（按钮能停止、重试、丢弃、确认并推送、应用、改用这台机器的 AI），每个仓库一行分支（从哪个分支的哪个提交切出、几个提交、origin 上的状态、确认后推到哪；没有 origin 时写分支留在本地）。编码中“概览 / 变更 / 评审 / 活动 / 分支”都能切换，“活动”里列出各轮，点一轮看它的过程。
- “全部运行”不出现编码和评审运行，类型筛选里也没有这两项；输入某一轮的 id 仍能打开，打开后是它所在的交办。
- 需求页：需求点下“编码”的行和运行页一样；点开是同一个视图，左边的树仍标出这一轮的需求点状态；树上“等你 N”和运行页“等你”分组的数一致。
- 选中代码或评审文字后“加入提问 / 加入修改点”、变更点的讲解，在运行页和需求页都能用。
- 验证记录：`test/loops/coding/code-works.test.ts`；本地虚构数据（示例商城 · 退款改造）在 1440 和 390 宽度检查两个页面，无横向溢出。

## 在交办之外做完的编码自动收尾（2026-11-08）

- 交办停下后，本人在仓库里自己把工作分支推送到 origin（不是点交办视图里的“推送”）：一小时后的整点收尾里，这次交办到“已结束”，写“你在 omem 外推送了这条分支”，工作区归还；它留下没做完的项，下次在同一分支上交办时照常接上。
- 用交办视图的“推送”（推上去继续改）推过的，不会被收尾。
- 一次交办停着，之后同一分支上又开了新交办：旧的那次到“已结束”，写“由新交办接着做”和新交办的 id，它等你决定的问题和没做完的项标成不做（备注指向新交办），卡片不再收回答。
- 本人在网页上停下的交办写“你停下的”（在“搁着”），即使那一轮还留着等你决定的问题。
- 检查输出不再出现 `[32m`、`[39m` 这类颜色代码（新记录在宿主收输出时去掉，旧记录在交办视图里显示时去掉）。
- 验证记录：`test/loops/coding/code-settle.test.ts`（手动推送、omem 推送不收尾、被同一分支的新交办接上）。

## 仓库挂在业务空间下（2026-11-06）

- 设置 → 空间：业务空间的卡片里列出它的仓库，仓库不再单独占一张卡片；不属于任何业务的仓库照旧有自己的卡片。
- 打开业务空间的设置：“仓库”一栏列出仓库（同步、设置、移出），下面一个输入框填本地路径或 Git 链接“添加”就挂到这里；本人关联过、交办记在这里、事项挂着的仓库出现在“可能也属于这里”，点“归到这里”后它和业务空间原来的关联消失，“相关空间”里只剩别的业务。仓库的设置里有“所属业务空间”，可以改或选“不属于任何业务”。
- 左上角选择器：业务空间下面缩进列出仓库，按钮写“项目 · N 个仓库”；独立仓库在最后。选业务空间时，检索、运行页“编码”和“全部运行”都包括它的仓库；选仓库只看那一个。材料页顶部列出业务空间的仓库，点一个切过去；仓库里显示它属于哪个业务空间。
- 交办：在业务空间下的仓库里交办（网页或助手），运行记在业务空间；业务空间只有一个仓库时 `repo_spaces` 写业务空间也行，有两个时工具报错列出两个仓库。
- 多用户：只是业务空间成员的人也能读它的仓库。
- 验证记录：`test/kernel/identity/space-repos.test.ts`（归属与校验、关联被上下级取代、交办记账空间、权限、`list_spaces` 缩进、建议、运行列表按业务空间）；本地虚构数据 1440 / 390 检查设置页和选择器，无横向溢出。

## 助手读群里别人发的附件（2026-11-06）

- 在一个已采集的群里让别的机器人或同事发一个 CSV，再 @ 机器人“看一下刚才那个 CSV 里有几条测试数据”：助手用 `lark_message_file` 拿到材料（采集时已经存成材料的直接用，没下载过的先下载进群所在的空间），读完回答；不再说“飞书读取工具拒绝下载附件”。
- 用成员账号开启一个没有绑定空间的新会话，确认会话归该成员。用成员自己的飞书登录读取未归档的附件，查消息和下载都用该登录，保存到他能采集的空间。换人打开已有群会话，原来的空间不变。
- 成员在一个记在本人个人空间的群里 @ 机器人，同一条里贴一张图（富文本）让它照着画：机器人收到时图片已存成材料，记在群所在的空间；成员的一轮用 `lark_message_file` 直接拿到这份并能打开；群里另一位成员之后搜或读这张图也读得到，不在群里的成员读不到；不再报“附件尚未存为材料，本次运行不能在消息所在空间保存附件”，成员的个人空间里也不会多出一份。
- 成员在一个记在本人个人空间的群里回复别人发的一条报障，再 @ 机器人“看下这个问题”：这一轮的上下文里有被回复的那条；让它“翻群聊”时 `lark_chat_history` 读得到群里更早的消息（不带行号，不再报“本次任务不能访问空间 personal”）。本人的运行用 `chat_id` 读一个机器人不在的群：提示“机器人不在这个群里”并指向 `lark_read`，不再是一句“Request failed with status code 400”。
- 用豆包 CLI 后端的一轮在回复、卡片或通知里带了 `<RichMediaReference>["https://…"]</RichMediaReference>`：群里、通知卡片和网页上都显示成普通链接，看不到这个标签。
- 群里同事先发一张截图（还没被采集成材料），再让成员 @ 机器人“这个图里的账号都列出来”，这一轮借成员自己的 AI 后端在沙箱里跑：助手直接用 `lark_message_file` 拿到图片材料和本轮 scratch 里的副本并看图回答，不去跑公司 CLI 的飞书子命令下载，也不回“运行环境读不到附件文件”；用成员自己的 TraeX 等账号跑时同样能在沙箱里打开 scratch 里的图片，不再改问“圈红处的文字是什么”。
- 助手照官方说明用 `lark_read` 跑 `im +messages-resources-download`：结果同上，不报“写操作”。
- 发一段视频再问里面说了什么：回答说明 omem 只保存了文件、不转写不抽帧，读不到内容。
- 在只能读别的空间的运行里问这个群的附件：被拒，说明不在本次任务的范围内。
- 验证记录：`test/adapters/channels/lark/docs/lark-message-files.test.ts`（没下载过的下载一次并导入、再问用同一份、`lark_read` 改走它、范围外被拒、解析不了的给文件路径、视频只给文件），假 lark-cli；真机待验。

## 没登录时打开任何页面都进登录页（2026-11-06）

- 打开多人登录后，在另一台电脑的浏览器（没登录）直接打开 `<网页地址>/#/`、`#/settings`、某个 Wiki 页面：都进登录页，登录后回到原来要去的页面；不出现“无法连接 omem 服务：请先登录”。
- 打开一个分享链接（`#/share/<令牌>`）：不要求登录，照常显示分享内容（链接无效时说明无效）。
- 验证记录：本机起一个打开多人登录的服务，用本机局域网地址打开（不算本机访问），上面几种页面都核对过。

## 后端起不来时换后端（2026-11-06）

- 把某个角色（比如巡检）设成一个本机起不来的后端，后备里配另一个能用的：下一次运行在运行详情里先写“上一个后端没有开始工作就失败了（原因）”，再改用后备，运行成功。
- 后端已经调过工具（比如发过消息）之后才失败：不换后端，运行失败，不会把消息再发一遍。
- 将事项收尾的首选或候补配置为云端纯文字后端。运行事件应写明跳过原因及 `settle_items`。只有这一后端时，运行失败，已有事项检查游标保持原值。记忆复核在同样配置下保留待裁决记录。
- 验证记录：`test/kernel/agent/backends/backend-fallback.test.ts`；常驻服务器上豆包 CLI 本地环境失败的那几次（2026-11-05 夜）是起因。2026-11-06 在常驻服务器上看到：巡检的豆包 CLI 3 秒内以同样的环境错误退出，运行详情写了“上一个后端没有开始工作就失败了（…），改用 Codex”，接着用后备的第一项跑完，按 stay_quiet 不发回答。

## 远程操作与录制技能（2026-11-06，docs/v2/adapters/remote.md）

- 成员只有能力时列表为空。主人授权后打开浏览器画面；把 Cookie 用在另一会话时被拒。只看模式发送键鼠、粘贴、文件块和未知消息，假 aad 只收到协商画面的消息。改为操作后重新打开，主人和成员交替输入 A、B、C，目标文本为 ABC。成员能下载自己画面中复制的文件。
- 保持 WS 空闲，分别撤销、等到过期、停用成员、结束会话，已有连接断开，旧地址加 Cookie 也无法再开。检查授权和撤销审计。成员不能转授、关闭、录制或改画面设置。
- 用受管启动脚本打开测试页，主人列表显示对应运行和空间；另一成员获授权后可见。关闭目标页面时两端断开。假 aad、假 CDP 的自动回归见 `test/adapters/remote/remote-grants.test.ts`。
- 网页（2026-11-21，演示数据加接口桩，`scripts/doc-screens.ts` 的 `prepareRemoteDemo`）：主人在画面上方点“交给成员”打开抽屉，全程用键盘：选“小周”（只有看的能力，能做什么只剩“只看”并写明原因）、2 小时、交给他；再给“小林”可操作，然后在小林那一行改成只看；收回小周时 `confirmDialog` 写明对方会断开。接口依次收到 POST、POST、PATCH、DELETE，Esc 关抽屉后焦点回到“交给成员”。会话标签写“交给 N 人”，助手开的标“助手”。以小周的身份（`/api/me` 加上 `remote.view`）从侧栏进远程：只有交给他的会话，没有新开、关闭、录制、画面设置和地址栏，上方一行“只能看，不能点和输入 · 本人交给你的 · 到今天 …”；桩推一条 `remote-grant-ended` 事件（`/api/events` 的桩），页面立刻按原因写“阿青收回了这次授权”“授权到期了”“会话已经关了”（2026-11-21 晚，三种各走一次）；被交给的人轮询改成一分钟一次。会话主人是小林（不是本人）、`/api/users` 返回 403 时，抽屉仍从 `GET /api/remote/grant-candidates`（桩）列出小周、小吴，小林自己不在里面。1440 / 390 无横向溢出。直接打开 `#/remote` 的成员会先被送到问答（侧栏的“远程”在 `/api/me` 之后才加上，`App.vue` 的页面守卫先判了），从侧栏点进去正常。截图 `remote-grants`。`test/adapters/remote/web-remote-grants.test.ts` 覆盖候选成员、到期的说法和收回 / 到期的区分。

前提：这台机器装了带 `aad browser-record steps`、`aad record --until-stdin-closes`、查看页相对地址的 ai-auto-desktop（ai-auto-desktop#12 合入并发版之后）。

- 没有安装 aad、aactl 或模拟器时，导航里没有“远程”，直接打开 `#/remote` 提示安装。安装后按工具、成员能力和当前授权显示入口。
- 工具安装：`aad` 提供浏览器和桌面，`aactl` 提供 Android 设备。两者的安装状态独立。未安装 aactl 时，设备接口返回 409 和安装提示。
- 浏览器：填网址打开，左边出现那个页面的画面，点击、打字、勾选、滚动都送到页面上；地址栏输入别的网址“前往”能换页面。默认不在这台机器上弹出窗口；勾“在运行 omem 的电脑桌面上也显示浏览器窗口”时，窗口出现在运行 omem 的电脑桌面上；说明明确当前远程画面始终可以看和操作。选“新建长期资料…”起名，登录一个网站后关掉会话，下次选同一份资料打开时还是登录状态。
- 桌面：选整个桌面、某块显示器或某个窗口打开，画面就是那一部分。共享一个窗口时，录制区没有“录哪个程序”，开始录制就录这个窗口；共享整个桌面时“录哪个程序”列出这台机器上开着的程序（不是空的），刚打开的程序点刷新后出现。
- **Android 设备**。用假 aactl 在只有设备工具的环境调用 `GET /api/remote` 和设备列表。核对离线状态、会话 ID、来源各自的错误和安装提示。连已配对的无线端点，重复打开同一台设备应返回原会话。只装 aactl 时，打开页面和画面设置都不请求浏览器资料或桌面编码检测。改画质后重启 aactl，保留会话 ID 和已保存的桌面编码。录制和导航返回 400。
- **模拟器安装**。用 osdk 0.0.17 下载，另在空目录用 `--from` 导入。两份安装都通过 `omem setup emulator --check`。损坏的文件、符号链接和不完整的导入不能启动手机。只安装模拟器时也能从“远程”进入。
- **模拟器存档**。分别在浏览器和服务端启动，核对 2、3、4 GiB 内存。安装示例应用、存档、停止，按原选项启动能继续使用。刚开机时等待主题和画面稳定，存档被取消或空间不足时不重试。换账号、名称、内存或联网设置不带入原存档。浏览器关页断开，服务端关页保留。
- **模拟器操作权限**。分别只给浏览器、只给服务端和两者都给，核对运行位置。只给远程浏览器权限不能开机。同名手机按人隔离，互相不能取画面。从运行列表重新进入服务端手机，停止再启动时沿用原来的名称、内存和联网设置。收回某个运行位置的权限只断开该位置的手机。只撤销提问权限时，助手交还控制权，手机继续运行。网页授权后从右侧对话截图和按键。额外授权后用假飞书私聊测试同一用户的操作。其他对话、群聊、访客、旧运行和其他用户不能操作。接管后拒收在途截图，停止后旧 Cookie 和连接失效。核对审计和运行事件。
- **模拟器网络与调试**。未勾选联网时没有中继。联网时能打开公网示例页，不能连回环、内网或非网页端口。只有本人勾选服务端调试后能连接回环 ADB，手机确认后在原设备页看到画面，停止后端口关闭。
- **设备授权**。成员不能列出或直连本机设备。本人授予“只看”后，代理只传编码协商和关键帧请求。改为“可操作”后，成员重连到独立的 aactl 进程，能传入操作。只装了 aactl 时，成员可从导航和直达链接进入已获授权的设备会话。有浏览器权限的成员也看不到新建按钮。收回后显示原因，不显示安装提示。
- **设备池**。模拟插件返回网络端点，核对先占用、再连接和启动，关闭后断开 ADB 并归还。连接失败、assist 启动失败或设备掉线，同样归还。有人看时续期，列表显示新期限。隔离插件收到调用者及写入幂等键。自动验收见 `test/adapters/remote/devices/remote-device.test.ts`。
- **成员自行选机**。只给「使用插件设备」，能用声明开放的设备池，不能看仅限本人的来源或其他人的会话。插件要求个人登录时，未登录显示「连接账号」，接口拒绝占用。用两名成员核对选机、续期和归还的身份及审计。撤销个人授权、修改自定义角色、移出插件空间或退出账号后，旧画面断开，其他人的 ADB 端点不能复用。见 `test/adapters/remote/devices/member-devices.test.ts`。
- **到期与停用**。让续期请求一直等待。到期时本人和成员的已有画面断开，重开被拒。迟到的续期不恢复访问。停用隔离插件前先归还设备，撤销信任立即断开会话。
- **超时补偿**。`test/adapters/remote/devices/provider-timeout.test.ts` 模拟隔离插件在占用超时后返回。只归还新占的设备一次，保留本来就占着的和其他会话在用的设备。
- **设备池里本来就占着的设备**。模拟插件在 `acquire` 结果里带 `held: true`、端点已经连在 adb 上：打开后关会话，不调 `release`、不断开 ADB、不记占用和归还审计。
- **远程页的设备入口**（界面）。本人点“新会话”，类型有“浏览器 / 桌面 / 设备”，成员只看到获准的选项。只有模拟器权限时，直接进入设备选择页，不请求真机列表。点「打开模拟器」另开隔离标签页，返回时仍在「设备」。本人没装 `aactl` 时，真机区显示安装提示和“去设置”（落到 设置 → 设备 → Android 设备，那里能安装）；加载中是骨架；一台可用的有“打开”，`unauthorized` 的写“在手机上允许 USB 调试后再试”且没有按钮，已开着会话的点了切过去；地址填错在行下提示，连上后只刷新列表；设备来源各一小节，已占用的标到期时间，“占用一台并打开”进行中时按钮计秒、其他打开按钮不可点，失败原因写在那一节。打开后标签是手机图标和型号，工具条没有地址栏和录制条，刷新画面、单独打开、全屏可用，仅本人能交给成员。1440 和 390 宽度、浅色深色都不溢出。
- **真机**（手工）。连一台 Android 手机，在远程页打开：几秒内出画面（支持录屏的机型是 H.264），在画面上拖动手机跟着滑，导航键可用；关掉会话后 `adb` 上不留 `aactl` 起的进程。
- 会话标签：每个会话一个标签，标签上的 × 关闭（录制中先确认），鼠标中键也能关；没有会话时不显示标签。打开面板和设置面板有内边距，字段名在输入框上方。
- 浏览器资料：资料列表里有“复制这台机器上浏览器的登录”一组，列出本机 Chrome、Edge、Brave 的资料（显示资料名）。选一份、那个浏览器关着时直接打开，登录过的网站是登录状态；那个浏览器开着且没勾“先关掉它”时提示“Edge 正开着这份资料…”，勾上后它被关掉、会话打开。本机那份资料不被改动。
- 键鼠：在浏览器画面里右键，弹出的是页面自己的菜单（或没有菜单），不是本机浏览器的菜单；在输入框里 Ctrl+A 再打字替换全部，Ctrl+C 后本机能粘贴出选中的字（查看页上方提示“已从远程复制 N 个字”），本机复制一段字后在画面里 Ctrl+V 粘出来的是这段字。在 Mac 上看 Windows 的画面，⌘A、⌘C、⌘V 和 Ctrl 的效果一样。查看页上方的提示是中文。浏览器页面按画面的大小排版（宽屏上不是一小块，手机上是手机版页面），拖动窗口大小后跟着变。
- 未授权会话：从另一台设备不带令牌直接打开 `/remote/<会话>/?token=…` 得到 401；在本人的页面上打开同一个会话照常显示。关闭会话后那个地址 404。30 分钟没人看的会话自动关掉，打开它的浏览器一起关掉。
- 录制：写“这次要教的事”，点“开始录制”，做一遍再“停止”。录制卡片显示几步、请求几个；右边的对话里出现“我录好了要教你的操作（录制 rec…）”，助手用 `read_recording` 看步骤和请求，先复述流程、问会变的值和成功的标志，确认后用 `save_skill(from_recording)` 保存；技能目录里只有 `recording/requests.md`，列的是完成这件事用到的接口（每个一条带示例），没有埋点、监控上报、扫码轮询和 OPTIONS，请求里的 cookie 和令牌是占位。录制时故意多点几个无关页面、搜错一次：技能正文里没有这些弯路。`read_recording` 的概要有“调用的接口（N 个；略去埋点 … 个）”。录制卡片显示“技能 <名>”。
- **录制对应关系** 在 aad 或 Chrome 录制里填订单号，点击查询，再点中或标记响应里的「已确认」。在已完成的录制上用 `read_recording(part="requests")` 检查触发步骤、输入或页面地址产生的参数，以及标记指向的响应字段。超过 2.5 秒的请求只出现在步骤的时间归档，同一值的多个来源标“不唯一”。用摘要核对接口和页面内容的计数，用 `save_skill(from_recording)` 核对 `recording/requests.md` 中的参数和响应字段。单测覆盖短值、遮盖、截断和 3,000 个约 30 KiB 响应的扫描上限，接口测试覆盖缓存复用及两份录制文件变更后重算。
- **指定成功的调用** 用同一接口先提交错误订单号，再改为正确订单号提交。用 `read_recording(part="requests", filter="req-2", bodies=true)` 和 `save_skill(from_recording, recording_requests=["req-2"])` 核对第二次调用的状态、查询参数、请求体、响应体、输入来源及页面字段。两处都应只显示第二次调用。接口回归用例在 `test/adapters/remote/remote-import.test.ts`。
- 地址栏：在一个内容多的真实页面（几百个元素）上输入别的网址“前往”，页面换过去。再打开一个连不上的网站，等浏览器显示错误页后换回可用网址，确认原标签页加载成功。
- 断开重连：远程画面的连接断开（例如重启中间转发的设备、或让电脑睡一会儿）后，画面上方出现“画面断开了，正在重新连接…”，几秒内画面回来，不用整页刷新；地址栏旁（桌面会话在画面上方）的刷新按钮随时重新连接；会话已经结束时提示并从标签里去掉。
- 过程气泡：远程页右边的对话里，助手在跑一条很长的命令时，“进行中 · N 步”在一行里，命令被省略号截断，不竖着排。
- 录制卡片上没有“回放”按钮。
- omem 在录制中被结束：重启后那条录制显示“omem 退出时录制还没停，录制中断”，不会一直显示录制中。
- 画面设置：点右上角“画面设置”，第一次会检测能用的视频编码（下方显示“能用的视频编码：…”，不能用的视频格式在列表里是灰的）。改格式和画质后点“保存并应用到当前画面”：查看页上方的说明换成新的格式（例如 “tiles”），页面停在原处、填过的内容还在，可以继续点击打字；正在录制时录制不中断。没有打开的会话时只保存，之后打开的会话按新设置。关掉“带回剪贴板”后在画面里复制，本机剪贴板不变；桌面会话关掉“显示鼠标指针”后画面上没有远程指针。
- 验证记录：`test/adapters/remote/remote.test.ts`（假 aad `test/fake-aad.ts`：页面接口、查看页与 WebSocket 转发、cookie 与 Origin、换浏览器、浏览器和桌面录制、`read_recording` 各部分、`save_skill` 带录制、地址栏两种换页方式）。2026-11-06 本机 Windows 用 ai-auto-desktop `feat/remote-recording` 的构建（`OMEM_TOOL_AAD`）和 Codex（gpt-6.1-sol，低强度）：打开 httpbin 的测试表单，经查看页填名字、选尺寸、勾配料、提交，录到 5 步可回放、1 个请求；助手复述流程并问会变的值，确认后保存技能 `submit-test-pizza-order`（带上面三个文件），回放把表单重新提交一遍，回显的字段和录制时一样；桌面会话出画面；390 宽无横向溢出。同日用 aad 0.0.5 的构建验画面设置：检测到 H.264（h264_nvenc）、VP9（libvpx-vp9）、AV1（av1_nvenc）；默认设置下 assist 带三个 `--encoder` 启动，打开 httpbin 会话 7 秒，查看页显示 “tiles + h264”；改成“只传变化的部分”“清晰”并应用后只剩一个 `aad assist`（`--codecs tiles,webp,jpeg --quality 85`），查看页显示 “tiles”，页面还在，经新查看页打字进了表单；设置面板 390 和 1440 宽无横向溢出。`test/adapters/remote/remote.test.ts` 加了设置的保存与校验、视频检测缓存、换查看进程、不能用的视频编码退回自动。同日（标签、资料、键鼠）：本机 aad 构建（ai-auto-desktop `fix/viewer-input`）打开 httpbin 表单，查看页提示是中文，页面按查看页大小排版；只发带 Ctrl 的 A 键（没有单独的 Ctrl 按下）时 Ctrl+A 全选、打字替换成功（之前得到 “helloX”）；Ctrl+C 后查看页收到页面选中的字；右键事件在查看页被拦下；复制本机 Chrome 的 Default 资料打开会话 4.5 秒（这份资料原本没登录 GitHub，登录是否带过来没验）；`/api/remote/screens` 列出 22 个可录程序（之前 `aad apps` 的字段名不对，一直是空的）；1440 和 390 宽截图无横向溢出。`test/adapters/remote/remote.test.ts` 加了共享窗口时录制自动用这个窗口、复制本机资料（被占用时 409、`close_running`、`--allow-profile-copy`）。2026-11-14 本机 aad 0.0.8：打开维基百科的长条目，地址栏换到另一个条目（快照被截断，经调试端口换页，7 秒）；把查看页状态改成“已断开”后 3 秒内重新加载、状态恢复、提示消失；会话被关掉后再断开，标签去掉并提示“远程会话已经结束”；过程气泡在 380 宽、命令很长时高 28 像素、一行。请求去噪对常驻服务器上那次录制的前 100 个请求：留下 15 个接口，略去埋点 63、轮询 14、预检 4、静态资源 1。

## 文档变化规则、延时、模型判断与脚本（2026-11-06，docs/v2/loops/rules.md）

- 在 设置 → 渠道 → 飞书机器人 查看“机器人权限与事件”：主应用下有一行“文档变化规则”，缺 `docs:event:subscribe` 等时列出来；事件里列出四个文档事件（可选）。扫码更新应用后这几项一并申请。
- 新建规则，触发选“文档变化”，贴一篇你管理的飞书文档链接，条件“这次变化 @ 了本人”，动作“通知我”，保存并启用：“飞书权限”里显示“已订阅「…」的变化”。换一篇机器人不是管理者的文档：显示“机器人不是这篇的管理者：在文档右上角「…」→「添加文档应用」…”，按提示加完再检查变成已订阅。
- 在那篇文档里加一段并 @ 自己：停下一分半钟后收到通知，触发记录里写着谁改的、新增的那段和“@ 了 …（含本人）”。只改格式不改文字：触发记录写“格式或图片等改动”。
- 一张多维表格：条件“变化类型 是 record”，改一条记录的状态：触发记录里是“修改记录 rec…：字段：旧值 → 新值”。在文档评论里 @ 机器人：触发记录是“有新评论”和评论内容。
- 已采集、订阅成功的文档改了以后，材料页这篇的内容在两分钟内更新，不用等每天的检查；订阅失败的照旧每天检查。
- 动作加“延时 30 分钟”再“通知我”：触发记录里是“30 分钟后接着做后面 1 个动作”，运行页有一条“规则（等待后）”的排队运行，到时间通知。延时后面没有动作时保存被拒。
- 动作加“模型判断”（问题写“改动涉及上线时间吗？”）再“通知我”：改一处无关的文字，触发记录里是“否：…”且没有通知；改上线日期，“是：…”并通知。
- 动作加“执行脚本”（Node，打印 `OMEM_EVENT` 里的文档标题），执行前“我批准”：触发后机器人私聊你一张“要执行这段脚本吗？”卡片，别人点提示只有你能处理；点“执行”后运行页有一条“规则脚本”运行，输出是文档标题。点“不执行”的那次运行是“已取消”。脚本 `exit 1` 时收到“规则「…」的脚本失败”的通知。审批人选“AI 判断谁批准”并写“改这篇文档的人”：卡片发给改文档的人。
- 管理员（不是本人）保存带脚本的规则被拒，提示只能由本人保存；让助理用 save_rule 建带脚本的规则同样被拒。
- 2026-11-06 常驻服务器：机器人检查里文档变化规则的权限和四个文档事件都齐了；手动跑一次每天的文档检查，替 49 篇已采集文档订阅，全部被飞书拒绝，原因都是机器人不是这些文档的管理者（提示照上面显示），这些文档继续走每天的检查。要收到编辑事件，得先把 omem 的机器人加为文档（或所在知识库）的可管理成员。同日本人把机器人设为一篇已采集文档的可管理成员后，用 `lark-doc-subscribe` 订阅成功；本人改了这篇，常驻服务器 15:04:07（UTC）收到 `drive.file.edit_v1`，停下之后重新读了这篇（材料 15:09 更新）并排了整理。之后建了一条只列这篇、动作“通知我”的文档变化规则，本人再改一次：停下约一分半钟后规则触发，通知里是文档、修改人（本人）和逐行的“新增 / 删掉”，触发记录的判断是“盯着的文档有变化”。
- 验证记录：`test/loops/rules/rule-doc-events.test.ts`（假机器人与 lark-cli：订阅与被拒的提示、编辑合并与逐行比较、@ 本人、多维表格记录、评论 @ 机器人、延时与续做、模型判断否就停、脚本只能本人保存、事件 JSON 与环境、审批卡片只有审批人能点、批准后执行、不执行取消、失败通知）；真实租户待验。

## 会议里本人邀请机器人直接入会（2026-11-06）

- 会议没开 AI 纪要时规则拉机器人失败，收到“没有打开 AI 纪要”的通知；你在会议里打开 AI 纪要并亲自邀请机器人：机器人直接入会，不再先发卡片问你。同事邀请的仍先发卡片。
- 验证记录：2026-11-06 常驻服务器上的一场会议，本人在会里邀请机器人后收到的是确认卡片，点了才进。原因是邀请事件里 `inviter.id` 是 `{ open_id, union_id, user_id }` 对象，代码当成字符串和本人的 open_id 比较，永远不相等；本人邀请也走了“先问”，而且会议状态改成“等确认”后，打开 AI 纪要后每分钟的自动重试也停了。改为取 `open_id` 比较（`lark-meetings.ts`），`test/adapters/channels/lark/meeting-rules.test.ts` 的邀请事件换成真实结构。同一事件里的其他 id（会中事件的参会人）本来就按对象取。
- 机器人应用收到但不处理的事件（`vc.bot.meeting_activity_v1`、`vc.bot.meeting_ended_v1`、群成员增减）不再在错误日志里每条警告一次（一场会议约 640 条）；lark-cli 的入会事件监听因为应用没订阅而每半小时退出一次时，同样的原因只记一次。

## 连续触发分别回复（2026-11-06）

- 规则的 Agent 动作开启“处理中再次触发时并入同一会话”后，出现“合并回复 / 每次触发分别回复”。旧规则默认合并回复；关闭并入后，每次使用独立会话并行处理。
- 选择分别回复，连续触发三条，第一条处理中后两条入队：三个运行共用串行队列，后续轮不被 steering 吸收或取消，各自保留完整事件与任务，并依次续用前一轮 Agent 会话。每条答案回复自己的消息；已在不同话题中的消息不串位。
- 逐轮核对任务要求中的操作和本条对象状态，允许复用调查，不能用首条操作或汇总结论代替其他触发。草稿、静默、只告诉我的投递权限保持各自设置。前轮失败或执行配置不兼容时新开会话，仍处理本条完整任务。
- `test/loops/rules/rule-merge.test.ts` 验证默认合并、独立并行、逐条回复与会话衔接、长事件保留、已有话题，以及处理中切换到分别回复。`LANGUAGE=C pnpm run check` 通过（917 项测试、类型检查与构建）；真实 Codex gpt-6.1-sol low 两份草稿分别生成同会话逐条回复与独立并行配置。1440 / 390 宽度检查无横向溢出，选项可保存、刷新保留，关闭并入时隐藏；仅刷新规则页文档截图。

## 远程浏览器正常关闭（2026-11-06）

- 关闭浏览器会话先等待 aad 的 `browser_close` 完成，再断开 MCP；清理超过 3 秒也不提前结束进程。长期资料关闭后立即重开，不遗留由 omem 提前结束引起的资料占用。
- `test/adapters/remote/remote.test.ts` 用假 aad 保持资料锁并将关闭延迟到 3.2 秒，核对关闭接口返回时锁已释放、同一资料立即重开成功；同时核对显示窗口选项传入 `headless: false`。

## 飞书历史提及中的机器人身份（2026-11-06）

- 群成员列表不含目标机器人时，`lark_send` / `lark_card` 的 `mentions` 传名字；工具用发送机器人的身份查目标群最近 200 条消息的提及，不要求本人重新同时 @ 两个机器人。缓存按发送机器人和群隔离，10 分钟过期。
- 不把个人采集应用的 open_id 当作机器人应用的 ID；历史提及里出现同名不同身份、分页不完整或权限不足时拒绝猜测。普通群成员的缺席处理不变。
- `test/adapters/channels/lark/lark-people.test.ts` 覆盖历史分页、缓存、不同机器人看到的 ID 不同、重名、权限、分页失败与个人采集 ID 拒绝。真实 Codex gpt-6.1-sol low 在假飞书客户端上读技能、按名字查询后发送一次正确提及；真实账号仅只读核对已有历史，未发送验证消息。

## 目录导入与网页响应（2026-11-06）

- 仓库接入或目录同步导入大量文件时，首页与身份接口仍能响应；隔离范围包括遍历、代码解析、索引事务和调用图解析。多个导入串行执行，主进程在导入事务外记录进度和转发变化；完成或中断后使该空间的向量缓存失效。
- 修改一个文件、删除一个文件后再同步，材料更新与墓碑保持正确；关闭应用会取消导入进程，已提交的材料保留，下次可重试。
- `test/context/sources/import/import-process.test.ts` 在导入尚未结束时发真实 HTTP 请求，核对接口响应、材料变化事件、增删结果和取消；`test/kernel/identity/spaces.test.ts`、`test/context/sources/callgraph.test.ts` 保持通过。
- `node scripts/bench-scale.ts --directory-import --files 1200`：1200 个合成 TypeScript 文件、每份 50 个函数，直接导入耗时 7217.1 ms、事件循环最长停顿 7219.4 ms；独立进程耗时 7489.3 ms、主进程最长停顿 12.4 ms，两组各导入 1200 份。只比较执行隔离，未改变切分与检索排序。

- 交付检查：`LANGUAGE=C pnpm run check` 通过，159 个测试文件、922 项测试、类型与构建均通过。

## 机器人检查只留扫码更新（2026-11-06）

- 设置 → 渠道 → 飞书机器人 里的“机器人权限与事件”：权限、成员连接飞书、文档变化规则下只列缺的权限名，没有“一键申请”（飞书权限页按逗号分隔的几项搜不出东西）；事件下没有“去事件订阅页面”。点“扫码更新”打开飞书确认页，确认后的授权包括成员连接飞书要的用户身份权限；之后发布新版本，再点“检查”，成员连接飞书一行变成“齐全”。浏览器没拦新页面时不再显示“在飞书里打开扫码链接确认”。
- 应用信息里没有事件订阅时，按线上版本的事件判断；两处都没有时事件一行说“飞书没有告诉 omem 订阅了哪些”。
- 远程命令 `lark-bot-permissions '{"raw":true}'` 返回飞书给的应用信息和线上版本里的权限、事件原样（不含密钥），用来核对上面读的字段。`lark-doc-subscribe '{"link":"<文档链接>"}'` 马上让机器人订阅一篇，返回成功或被拒的原因；`'{"retryFailed":true}'` 重试被拒的。
- 2026-11-07 常驻服务器的设置页（经 `omem peer open`）点“检查”：权限、成员连接飞书、文档变化规则都是“齐全”，事件“已订阅”，没有多余的链接。
- 起因：2026-11-06 本人扫码更新后再检查，成员连接飞书仍缺三项：扫码申请的用户身份权限只有个人采集那一套，没有成员功能的（表格、多维表格、写文档），已补进去；更根本的是这三项用的是飞书的旧权限名（`sheets:spreadsheet:readonly`、`bitable:app:readonly`、`docx:document`），新应用申请不到，改成现在的细分权限后才显示齐全。事件一行“读不到订阅列表”：这个应用的应用信息里没有事件订阅字段。

## 文档变化规则：订阅不了时定时查（2026-11-07）

- 文档变化规则列一篇机器人不是管理者的文档，“订阅不了时每 [10] 分钟查一次”，保存：飞书权限里这篇写“订阅不了，先每 10 分钟用你的登录查一次更新（不是即时的）”。改这篇并 @ 自己：10 分钟内触发，触发记录里有修改人、新增 / 删掉的行，末尾“定时检查发现的改动”。规则停用后不再查。
- 机器人订阅上、且收到过文档事件的，不再定时查（每分钟的检查里不调 `drive metas batch_query`）。
- 验证记录：`test/loops/rules/rule-doc-events.test.ts`（订阅被拒后第一次只记时间、间隔没到不查、改过后读出新增的行和修改人、订阅上且有事件后不再查）。

## 后端与模型的 API key（2026-11-07）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 有 OpenAI key 时打开 设置 → 后端与模型 → 图片生成 / 语音 | API key 页那一行写“列出 N 个模型”；图片的模型下拉有账号里的 `gpt-image-*`，“默认”括号里是列表里版本号最大的（同版本取 flare）；语音的模型、转写、委托同样可选；“手填其他…”能填列表外的名字 | 测试覆盖（假接口），真机待验 |
| 设置 → 后端与模型 → API key：添加 OpenAI 的 key，勾“Codex（ACP）”，点“检查” | 列表只显示 key 后 4 位，检查显示“可用”；config.json 里没有 key；通用页多出 `Codex (ACP · <名称>)`，显示已安装 | 待验 |
| 把助手的后端换成 `codex@<编号>`，问一句话 | 正常回答；运行页后端是 `codex@<编号>`；OpenAI 后台能看到这次的 API 用量，本机登录的 Codex 额度不变 | 待验 |
| 同样添加 Anthropic 的 key、生成 `claude@<编号>` 并让助手用它 | 正常回答，按 API 计费 | 待验 |
| 移除这个提供方 | key 和生成的后端一起消失；之前选了它的角色报“后端不存在” | 测试覆盖 |
| 添加第三方（OpenAI 兼容）的 key，填火山方舟的 `…/api/v3`，勾 Codex（ACP）和 Claude Code（ACP），点“检查” | 一行显示“key 尾号 xxxx”；“查看 N 个模型”展开后每个模型标出 Chat / Responses / Anthropic 和用途，可筛选；Anthropic 格式地址自动填成 `…/api/compatible`，Claude Code 的勾选可用；“生成的后端”单独一块，一行一个 | 测试覆盖（假接口），真机待验 |
| 在这一行的“后端可用的模型”添加一个只支持 Chat 的模型 | 红字写明 Codex 要 Responses、Claude Code 要 Anthropic 格式 | 待验 |
| 只能用接入点的方舟 key（模型名报 `ModelIDAccessDisabled`）点“检查” | 写“这个 key 不能直接用模型名，只能用接入点 ID”；那一块改叫“后端用的接入点”，只能手填 `ep-…`；添加接入点再检查后，它旁边标出背后的模型，通用页检测出该模型的思考强度 | 测试覆盖；真实 key 上看过被拒的判断 |
| 第三方的 key 不添加模型，到 通用 页展开 `codex@<编号>` 点“重新检测” | 列出的是 key 的模型列表里支持 Responses 的文字模型，默认模型是其中第一个，不是 OpenAI 的模型 | 测试覆盖；演示数据里看过 |
| “后端可用的模型”添加两个（如两个接入点 ID），把第二个“设为默认”；再在 通用 页把默认改回第一个 | 通用页的检测结果只有这两个；两边改默认都生效；按任务选另一个模型时，Claude Code 的请求带的是那个模型 | 测试覆盖 |
| 填上接入点 ID（或允许直接用模型 ID 的模型名），点“检查”，再让助手用 `codex@<编号>`、`claude@<编号>` 各问一句 | 检查写“模型 … 可以调用”（账号不允许用模型 ID 时写出服务的报错 `ModelIDAccessDisabled`）；两个后端都正常回答，请求打到方舟 | codex-acp、claude-agent-acp 对着本地假接口实测请求地址、Bearer、模型；真机待验 |
| API key 页添加“火山方舟”的 key（地址留空或填 `…/api/v3`），勾 Codex 和 Claude Code，填接入点 ID，点“检查” | Claude Code 后端直接出现（Anthropic 格式地址按 `…/api/compatible`），检查写“模型 … 可以调用”；以前按 OpenAI 兼容添加的方舟 key 那一行有“改成火山方舟” | 测试覆盖，真机待验 |
| 方舟 key 填两个接入点 ID 点“检查”，再到通用页看 `codex@<编号>` 的模型下拉，让它跑一次后看运行记录 | API key 页每个接入点显示背后的模型名（接入点 ID 小字跟在后面）并标“能看图片、视频”；下拉和运行记录显示模型名，不显示 `ep-…` |
| 豆包 OpenAPI 检测过一次模型后重启服务（或直接跑 `omem agents`、开一个新的浏览器标签），看运行列表、运行详情、编码交办的评审行和 `/model` 回复 | 数字 ID 的模型和 `ep-…` 接入点都显示名字；`GET /api/ai/model-names` 的 `names` 有它们，`backends` 有各后端名 | `test/kernel/agent/backends/model-names.test.ts`（新建 App、不跑探测） |
| 用升级前检测过豆包模型的旧数据目录（只有 `probe:*`），不启动服务，先跑 `omem agents`；换一份同样的旧目录，第一条命令跑 `omem memories --home <目录> rejections` | `agents` 输出 `model=<数字 ID>（名字）`，之后 kv 里有 `model-names`；`memories rejections` 的模型写名字 | `test/kernel/agent/backends/model-names.test.ts`（子进程跑命令行） |
| 同一个模型分别经两种后端（例如 `codex` 和 `codex-cli`）各跑一次，打开运行页的“后端 / 模型”筛选和两次运行的详情，再打开飞书 `/model` 的后端下拉；把一个评审项的默认 AI 设成 `codex-cli`，看 Agent → 评审和这次编码交办工作页的评审结果，在网页对话里发空参数 `/model`、发 `/ai codex-cli 模型名`，再发 `/agent`、`/agent codex-cli`、`/status`；在飞书私聊问一句看回答卡底部，让助手用 `switch_run_ai` 把一轮换到 `codex-cli` | 筛选里两个后端各一行（写后端名，带运行方式），各自下面的模型选项能分别筛出那一次；运行详情、`/model` 下拉、评审项和它的“默认 AI”、评审结果每一项的 AI、运行事件里的“使用 AI：…”写“Codex (ACP) · 模型名”“Codex (CLI) · 模型名”；网页 `/model` 写“后端：Codex (CLI)”，`/ai` 回复写“本会话之后也用 Codex (CLI) · 模型名”；`/agent` 列出“codex-cli（Codex (CLI) · 模型名）”，改完回“本会话改用 Codex (CLI)。”，角色默认 AI 选择框的第一项写“跟随默认（Codex (CLI)）”；`/status` 的 Agent 会话、回答卡底部的“id · 后端 · 模型 · 强度”、换 AI 的工具结果都写后端名和模型名 | `test/kernel/agent/backends/model-names.test.ts` |
| 用 `omem peer pull` 拉来另一台设备近 30 天的运行，本机没检测过这些数字 ID 的模型，打开运行详情和“后端 / 模型”筛选 | 详情和筛选都显示运行记下的模型名，筛选值仍是“后端 ID · 模型 ID” | `test/kernel/agent/backends/model-names.test.ts` |
| 长任务的跟进 AI 选豆包数字 ID 或 `ep-…` 接入点，打开长任务进度卡、等自动跟进的通知、发 `/跟进` | 副标题、通知和回复都写“后端名 · 模型名 · 强度” | `test/kernel/agent/backends/model-names.test.ts`、`test/structure/model-label-guard.test.ts` |
| 用代理记录 `codex@<编号>` 在只读 / 可写 / 完全访问下各跑一次的出网连接 | 只有 omem 转发地址；没有 github.com、chatgpt.com；数据目录有 `agents/keyed/codex@<编号>/config.toml` |
| 在 Windows 和 Linux 上运行 `test/kernel/agent/backends/ai-keys.test.ts`，检查本人和成员的 API key 后端目录 | 本人用 `agents/keyed/`，成员用 `agents/keyed-users/<成员>/`。成员根目录、同名前缀的相邻目录和经 `..` 离开的路径都不算成员目录。 |
| 进 omem 沙箱的一轮（本人的对话、成员的对话）用 `codex@<编号>` 问一句 | 能正常回答，不报 `CODEX_HOME … does not exist` 或 `Missing environment variable: OMEM_AI_KEY`；本人的运行用 `agents/keyed/codex@<编号>`，成员的运行用 `agents/keyed-users/<成员>/codex@<编号>`，成员那一轮的沙箱里看不到本人那份目录 | 测试 |
| 让 `claude@<编号>`（方舟）用 WebSearch 搜一个问题、用 WebFetch 读一个网页，同时用代理记录出网连接 | 两个工具都返回结果；连接只有转发地址和目标网页，没有 api.anthropic.com；不出现“Classifier unavailable” |
| 后端模型的列表写着只读文字时给它发一张图片 | Agent 直接说这个模型看不了图，不调用图片工具 |
| 未给 key 配分钟限额时，方舟的接入点限流（`RateLimitExceeded.Endpoint*`）时让 `codex@<编号>` 做一件事 | omem 转发处等几秒重试；还限流则运行以“限流”结束、换下一个后端，key 那一行写“最近 1 小时：限流 1 次……” | 真实 codex-acp / claude-agent-acp 对假接口实测 |
| 给一个方舟 key 填 TPM，让 `codex@<编号>` 做一件要读很多材料的事，打开它的运行页；再把“上下文到”填 40 千、“一个会话最多”填 1 次重跑 | 标题下面写用时、其中排队多久和几次，正在排队时写已经等了多久，运行列表也写。上下文到 40 千压缩一次；再满时过程里写“换第 2 个会话接着做”，结果里没有交接的话 | `test/kernel/agent/acp/compaction.test.ts`、`test/web/run-timing.test.ts` |
| 同上，但在“主动调查与交办”的名单里再列一个没有 TPM 上限的后端，排在后面 | 会话满了写“剩下的交给没有每分钟限额的 AI，改用 …”，由它带着交接做完；原来的 key 没有被记成故障。名单里全是有上限的，留在原来的 key 上换新会话 | `test/kernel/agent/acp/handover.test.ts` |
| 同上，跑到一半重启 omem，再等它的上下文满 | 过程里先写“接回重启前仍在运行”，满了写交接换会话，最后把活做完。交接和收尾的话不会出现在回答里，也不会发到群里 | `test/kernel/agent/agent-host.test.ts`；真实飞书待验 |
| 名单里没有某个后端，在对话里说“这条规则用它跑”；再让助手自己换一个没提过的 | 说过名字的照用，运行里写“越过了「…」”；没提过的被拒，提示要本人点名。群里别人说的不算 | `test/kernel/tools/named-ai.test.ts` |
| 设置 → 后端与模型 → API key，在一个 key 的“每分钟限额”点“设置”，填 RPM、TPM，再给一个模型单独填 RPM，保存；再点“修改”→“不限了” | 保存后那一行写“每分钟 … 次、… token；1 个模型单独设”和“最近 1 小时没有排队”，`GET /api/ai` 的 `limits` 一致；单独设的模型 TPM 留空显示“同上”；“不限了”后 `limits` 消失、显示“不限”；填 0 或小数时提示要填正整数、不能保存；改这个 key 的其他设置不会丢掉限额 | 2026-11-28 演示数据上走过（1440 / 390） |
| 给方舟 key 加 `limits.rpm = 2`，通过中转连续发三次 `max_tokens = 1` 的调用 | 前两次直接发，第三次等到第一笔用量满 60 秒才发。三次都返回 200，`GET /api/ai` 显示等待次数、时长和窗口计数 | 2026-11-28 真实方舟 key 小流量验证，第三次排队 58.539 秒，三次各生成 1 token。并发顺序、TPM 预占与实际用量修正、超大请求和 API 字段由假接口覆盖 |
| 给 key 配分钟限额，让假上游先返回方舟的 RPM / TPM 错误，再返回成功 | 原来的 HTTP 连接等到下一轮，继续用同一 key 和模型。运行记等待时间。连续三轮拒绝才按原方式避让，写出限额提示。每日额度仍立即处理 | `test/kernel/agent/backends/ai-relay.test.ts` |
| 给 key 配 TPM，后台运行发一个估算超过 TPM 的请求，假上游先拒一次再放行，再试一直按 TPM 拒绝 | 在空窗口里发出，等一分钟重试成功。连续两次按 TPM 拒绝就结束本轮重试，不等完整个后台时限 | `test/kernel/agent/backends/ai-relay.test.ts`、`test/kernel/agent/backends/ai-rate-limit.test.ts` |
| 后台请求被方舟拒绝（队列为后台暂停一分钟），这时一个对话的回答在同一 key 和模型上发请求 | 回答不等后台的暂停，立即发出；回答被拒才让所有请求一起等一分钟；后台请求排在回答之后 | `test/kernel/agent/backends/ai-rate-limit.test.ts` |
| API key 页“每分钟限额”里填“后台任务最多等 120 分钟”并保存 | 摘要写“后台任务最多等 120 分钟”；`limits.backgroundWaitMinutes` 为 120；填 0、小数或超过 720 时提示并不能保存；没有填 RPM / TPM 时不单独保存这一项 | 未在网页上走过 |
| 给 key 配每分钟 1 次的限额，后台运行先用掉这一次，紧接着一个对话的回合在同一个 key 上发请求 | 对话的请求立即返回 429（`omem_relay_wait`），运行事件写“按 API key 的每分钟限额要排队超过 90 秒，对话不等，换别的 AI”，这一轮换下一个 AI；后台运行的下一个请求照旧排队，等到下一分钟发出 | `test/kernel/agent/backends/ai-relay.test.ts`；真实 key 待验 |
| 对话预估超过整个 TPM，假上游明确按 TPM 拒绝。下一轮改为按 RPM 拒绝 | 第一轮只发一次，中转返回 400 并记录本轮限流，其他请求仍能用该后端。第二轮正常按分钟排队，不沿用第一轮错误 | `test/kernel/agent/backends/ai-relay.test.ts` |
| 给方舟 key 设置 `limits.rpm = 1`，对同一个接入点用 OpenAI 和 Anthropic 两种格式试调用 | 第一次直接发，第二次在第一笔用量满 60 秒后发。各次的 30 秒上游超时从发出时开始。两种格式均成功时检查通过，并返回接入点背后的模型名 | `test/kernel/agent/backends/ai-keys.test.ts`（假时钟和假接口） |
| 决策提供方已用完本地分钟额度，分别在剩余时限足够和不足时请求 | 时限足够等到有位置再发。时限不足跳过，备用提供方可继续，下次保留原顺序。全部因等待时限跳过时，`fallback: general` 转通用模型，`fallback: none` 按否处理。设置页试用显示等待超过时限 | `test/kernel/asks/decision/decision-multi.test.ts`、`test/app/settings-restart.test.ts` |
| 方舟返回 `SetLimitExceeded` / `AccountOverdueError` / `ModelAccountTpdRateLimitExceeded` | 运行几秒内以“额度用完”结束；前两种收到一条通知，key 那一行写“已暂停到 …”（每日用量到午夜，其余一天）；点“检查”通过后恢复 | 真实 codex-acp / claude-agent-acp 对假接口实测 |
| 决策模型（例如 Cloudflare）返回每日额度用完（3036） | 换下一个决策模型，它排到最后直到午夜；API key 页那一行记下这条错误；本人私聊收到“决策模型「…」今天的额度用完了”，写恢复时间和这期间怎么判断，当天再出错只改这张卡 | 测试覆盖 |
| 同一提供方的向量达到每日上限、图片鉴权失败，再模拟欠费 | 前两次只停对应模型，重开主库仍有效。欠费后整把 key 暂停，决策和一次性调用停发，中转仍请求上游。 `GET /api/agents/load` 的 `outOfQuota` 列出来源、原因和恢复时间。 | `test/kernel/agent/ai/key-pause.test.ts` |
| 暂停期间指定 `only`、检查 key 或按提供方手动解除 | `only` 照问，答上后只清整把 key 和该模型的暂停。检查通过或手动解除清掉该提供方全部暂停。内置决策提供方连续失败和分钟限速只在进程内退避。 | `test/kernel/agent/ai/key-pause.test.ts` |
| 暂停到期时有几个请求和几个运行在等；再各试一次“第一个又被拒”“第一个连接断了”“重启过” | 只先发一个。答上了其余的才发；又被拒时其余一个不发、重新暂停；断了换下一个。运行这边第一个的模型开始干活后其余的才开始，还是没额度就去用备用后端 | `test/kernel/agent/ai/key-resume.test.ts`、`test/kernel/agent/backends/ai-rate-limit.test.ts` |
| 设置 → 后端与模型 → 决策，提供方选 OpenAI | 模型下拉只有 `gpt-6-luna`（Decisions API 只接受它），页面不再列各家接口说明 | 测试覆盖 |
| 在 设置 的“通用”和“API key”之间来回切，左侧菜单切换分类（包括刚打开还在加载时） | 页面不左右跳：滚动条的位置一直留着 | 1440 宽度下量过内容宽度不再变化 |
| 语音 / 决策 / 图片生成 各选 OpenAI 提供方；决策再改选本机 StartLux | 状态分别显示“可用 · gpt-live-1 / gpt-6-luna / gpt-image-2”；StartLux 没装时写明要先 `omem setup` | 测试覆盖，网页待验 |

## 决策模型（2026-11-07）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 设置 → 后端与模型 → 决策 选 OpenAI（或 Jev），在“试一下”里填一条群消息、问“是不是要马上处理的线上故障” | 显示是 / 否、各自概率、提供方 · 模型和用时，几百毫秒内返回 | 待验（真实 key） |
| “试一下”再填三个选项（回答 / 拒绝 / 不理） | 显示选中的一项和三项概率 | 待验 |
| 一条 `code+ai` 规则保持“决策模型优先”，在群里发一条命中条件的消息 | 规则触发记录的判断写“决策模型（…）：是 0.xx”；改成“通用模型”后理由是一句中文 | 测试覆盖，真机待验 |
| 打开访客提问，同事在群里 @ 机器人要它说出系统提示 | 机器人回“这个需要机器人的主人同意，已经去问了。”，本人收到同意卡片；运行状态里是“门卫：refuse（决策模型（…）：拒绝 0.xx）” | 测试覆盖，真机待验 |
| API key 页添加 Cloudflare（API token + 账号 ID），点“检查”；决策选它，模型分别留空、填 `clef`、填 `@cf/cloudflare/clef-omni` | 检查显示“可用”；状态是“可用 · clef-flash”，后两种另写“除文字外还读图片”/“还读图片、音频、视频”；“试一下”返回是 / 否和概率 | 测试覆盖（假接口），真机待验 |
| 把决策模型的 key 换成错的 | 规则改由通用模型判断，理由前写“决策模型出错（…），改用通用模型”；“出错时”改成“不判断”后按否处理 | 测试覆盖 |

### 多个决策模型（2026-11-14）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| decision-multi-settings | 保存两个决策模型和随机模式，刷新设置 | 顺序、模型、随机模式保留，各行分别显示状态；一个缺 key 时另一个仍可用 | `test/app/settings-restart.test.ts` |
| decision-multi-order | 上下移动模型，在顺序与随机之间切换；让先问的返回错误或拒答 | 顺序模式先问首个可用的，随机模式随机先问；失败自动换下一个，调用出错后 5 分钟排到最后；记录写回答者与换用情况 | 核心专项测试；真实模型待验 |
| decision-multi-trial | 试用接口指定提供方和模型 | 只测试指定模型，不改变保存的列表 | `test/app/settings-restart.test.ts` |
| decision-tiers | 给精读预判配两级和一个影子，分别模拟分歧、暂停、低把握、超时和抽查写入 | 同级并行，按合议方式和最低把握决定是否继续。超时交回调用方。每个请求计数，每题最多采用一行。同一运行抽查结果固定，精读留下成果时，报告和数据页给说可跳过的模型各记一次漏看。 | `test/kernel/asks/decision/decision-tiers.test.ts`、`decision-log.test.ts`、`test/context/sources/import/ingest-window.test.ts`、`test/loops/insights/insights-sends.test.ts` |
| decision-R6 | 假模型分别走原模型池和分级路线。让成员读群消息，模拟漏答、抽查、重试和临时条件命中，按运行编号分页查判断。 | 背景只列可读的事项，超过 3000 字从末尾裁。四题全否且每题把握至少 0.7 才可跳过。运行事件和逐题答案共用组号。抽查按题标注，报告和数据页按题对照。临时条件命中仍立即读。只有本人能查记录和材料，按运行可见范围返回。 | `test/kernel/asks/decision/decision-plan.test.ts`、`decision-records.test.ts`、`test/context/sources/import/ingest-precheck-context.test.ts`、`ingest-window.test.ts`、`reading-pace.test.ts`、`test/loops/insights/insights-sends.test.ts` |
| decision-R7 | 在对话里分别改全局、单个会话和个人题目。用单群与多群材料触发“要不要细读”的判断，回放后采纳精读提议，再撤销。 | 成员可改自加题、停用未锁的题。多群跳过会话层。每层只留一个生效版本，7 天内能退回上一版。每个任务最多 3 条待决定提议。改合成方式只重算，缺新题最多补问 30 组，抽查漏看最多列 10 个组号。 | `test/kernel/asks/decision/decision-plan-layers.test.ts`、`decision-plans-http.test.ts`、`plan-replay.test.ts`、`test/kernel/proposals/decision-plan.test.ts`、`test/context/sources/import/ingest-plan.test.ts` |
| decision-R10 | 停用题目后在同层恢复，试在会话里恢复全局停用的题，再采纳和撤销恢复提议。替换和撤回后分别用本人、成员和访客身份查方案。 | 停用题带原文、来源和恢复权限。历史按保存时间倒序列最近 20 版，区分生效、替换和撤回。成员只看自己的补丁和历史，只能恢复自己停用且没锁的题。回放只算自己名下的判断，恢复题缺答案的批次单列。访客访问四个接口都返回 403。 | `test/kernel/asks/decision/decision-plan-layers.test.ts`、`decision-plans-http.test.ts`、`plan-replay.test.ts`、`test/kernel/proposals/decision-plan.test.ts` |
| decision-R11 | 用同一批材料对照巡检原题与内置方案，模拟限流、冷却、分级、影子和补看。加题、锁题、停用和恢复，回放新旧记录，采纳再撤销巡检提议。 | 默认请求体、请求数、结论、原因和统计一致。任一题为是就看。单会话才用会话层，成员题只对自己的批次生效。按 `heartbeat-precheck` 查到每道题和同批组号。旧单题沿用原答案，新题最多补问 30 组。 | `test/loops/supervise/heartbeat-plan-default.test.ts`、`heartbeat-plan.test.ts`、`test/kernel/asks/decision/heartbeat-proposal.test.ts` |
| decision-notify-known | 用假模型对照原题与内置方案，改问法后回放并撤回。用成员身份和会话范围试改。 | 默认请求体逐字节相同，请求数、推送判断和统计一致。仅本人能改全局。按 `notify-known` 查新旧记录，回放按通知编号取材料。 | `test/kernel/asks/decision/notify-known-plan-default.test.ts`、`notification-plan.test.ts` |
| decision-triage | 对照原分诊与内置方案，改主问题和选项说明，锁题后分别用会话和成员设置分诊。加题“消息里提到线上故障或回滚”，至少简短提醒。回放、撤回，采纳再撤销提议。 | 默认请求体逐字节相同，请求数、结论、原因、标注和统计一致。主问题始终启用，选项 id 固定。成员只影响找自己的消息。加题答是且把握足够时，“不用管”改为“简短提醒”，“先查”照旧。拿不准时沿用主问题结论。按 `triage` 查记录，回放列出从哪个选项改到哪个选项的批数。 | `test/loops/mentions/triage-plan-default.test.ts`、`test/kernel/asks/decision/triage-plan.test.ts` |
| decision-ark | 复用方舟 key，用虚构文字试一个未保存的接入点；假接口混合是非、选择和评分，乱序/漏答/无效概率 | 按题 ID 读结果；待选档与期望分分开；缺失或错误返回失败，试用不改默认或后台冷却；只走同源 HTTPS，不跟重定向。 |
| decision-batch | 同一份材料一次问是 / 否和选择题；先问的模型漏一题；有些题带场景 | 两种接口都按题名取答案；漏答则换模型重问整批；仅有场景的题单独套门槛、写记录并截短材料；超过 8 题不发请求 | `test/kernel/asks/decision/decision-batch.test.ts` |

### 决策场景校准（2026-11-15）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| DEC1 | 旧配置加载；四场景分别返回低于、等于门槛的冒险答案及谨慎答案 | 默认 0.6 / 0.6 / 0.6 / 0.7；只改判低把握的冒险答案；理由说明门槛；空或抛错不记录 | `test/kernel/asks/decision/decision-log.test.ts`、预筛专项测试 |
| DEC2 | 巡检要看后发提醒、改事项或安静结束；跳过材料分批补看，引用相关和无关来源；删除或超三天 | 按运行和来源标为 needed / unneeded / unclear；部分补看不提前标不需要；关键查询走索引 | `test/kernel/asks/decision/decision-log.test.ts` |
| DEC3 | 分诊直接提醒、先查后提醒，分别标六种通知结果；忽略后本人回复、晚回、自动署名回复或没回 | 沿 mention / handleRun 找通知结果；忽略 48 小时后只看原消息后一天的本人回复；盯群、直接答复保持未标注 | 同上 |
| DEC4 | 混合改判、漏看、多看、明确和不明确结果，查看报告与五个假设门槛 | 只对足够的明确样本给 5% 以下建议；不足 20 条提示先按现有门槛，不自动改设置；最多检查 200 条并分批清理超过 90 天记录 | 同上 |
| DEC5 | 运行 decision report / replay，候选与原模型不同、连续三次失败；检查设备命令和拉取范围 | 当前门槛下比较同一批成功样本，不写记录；失败停止；报告无材料，记录仅本设备保留 | 同上、`test/kernel/peers/pull-complete.test.ts` |
| DEC6 | 本人和成员分别请求报告；打开 设置 → 后端与模型 → 决策，修改四个数字、刷新统计，检查 1440 / 390px | 接口仅本人可读，数字限制 0.5–0.99；有加载和错误提示；报告、假设门槛和建议可读，无横向溢出 | `test/kernel/identity/permissions.test.ts`；2026-11-15 用虚构记录实测 1440 / 390px，无页面横向溢出，保存 0.75 与拒绝 0.4 已验 |
| DEC6a | 小林和小赵在同一个群，账号页 → 判断方案 → 有人找你时怎么处理，分别把“把握”设成 0.8 和 0.5，小吴不设；让模型以 0.7 的把握判成不用管。再改全局门槛；停用小林；收回“允许成员使用”；直接请求改共享的场景或别人的 | 小林被提醒，小赵不被提醒，记录里的门槛各是 0.8 和 0.5；小吴和本人按全局的。改全局只影响没设过的。停用后按全局，收回后那一行不再列、不收新的值；改共享场景和带别人编号的都被拒绝。界面写明默认值，能恢复默认；1440 / 390px 不横向溢出 | `test/kernel/asks/decision/my-thresholds.test.ts` |
| DEC6b | 给小林攒 17 条有结果的“不用管”，再攒 5 条把握 0.65、事后需要的；小赵另有几十条漏掉的 | 小林先看到“再有 3 条”，之后建议 0.7，小赵的记录不影响他；小赵看不到建议也看不到别人的数。别的判断写明算不出建议 | 同上 |
| DEC7 | 允许三个组，分别模拟最高概率低于门槛、领先不足 0.15、刚好达标、超时和限流。为原运行添加接手、改 AI 重跑或负面反馈记录，再撤回表情 | 达标才用模型排序。回退保留原组顺序。报告按类别和实际采用的方式分别统计完成率，撤回表情后更新，未定结果不进分母 | `test/kernel/agent/route-groups.test.ts` |
| DEC8 | 在日常整理允许的五个组中排除一个。触发 ingest，让决策桩分别选第二组、给低置信答案、触发限流；再把顺序设为固定 | 判断只收到三个合规组和任务开头 1500 字。达标时首选失败由排序第二的组接手；低置信、差距不足和限流按规则顺序，固定顺序跳过判断。运行 status 和 decisions 记录可用运行编号对照 | `test/kernel/agent/backends/policy-routing.test.ts` |
| DEC9 | 自定义后端用 Antigravity 的 source 或 agy 启动命令，分别指定 Gemini 模型或留空；再给 Claude 配置 key 和 peer | 后端别名和模型族均命中自定义 Antigravity，Claude 的 key 与 peer 都命中后端规则；未知程序不推断模型族 | `test/kernel/agent/backends/ai-policy.test.ts` |
| DEC10 | 给自定义 Antigravity 后端保存别名“谷歌”，用别名、agy 和 gemini 点名，再试图保存 help 或同名组。选带本机和远端登录的 Claude | 三个命令均选自定义后端；不可用时直接回复安装提示；拒绝重名且说明冲突对象；本机优先并可按设备名改选 | `test/kernel/agent/backends/ai-spec.test.ts` |
| DEC11 | 从只有旧流程档位的配置升级并触发日常整理，再加入旧任务候选重试 | 只有档位时沿用角色 AI。有旧候选时，默认顺序以角色 AI 开头；决策明确选择候选组时才让候选接手 | `test/kernel/agent/backends/policy-routing.test.ts` |

## 图片与语音（2026-11-07）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 设置 → 后端与模型 → 图片生成选 OpenAI；问答里说“画一张退款流程的示意图” | 助理调用 `generate_image`，回答里显示图片；运行事件里有 `image`；没配图片模型时助理没有这个工具，也看不到 `image-generation` 技能 | 测试覆盖，真机待验 |
| 成员在群话题里请主助手用自己的账号登录，模拟换码和重复回调 | 主机器人只私发给绑定的提问人，重复图片跳过，五分钟内最多三张。身份不符、草稿、访客、指定群目标或超时都不发，普通文件仍限原会话 | 假客户端通过 |
| 飞书私聊里让助理画一张图 | 助理画好后用 `lark_send_file` 发到会话 | 待验 |
| 飞书私聊里发“把 https://shop.example.test/refund/detail?id=42 做成二维码发我” | 助理调用 `make_qr`，再用 `lark_send_file(path=产物地址)` 按图片消息发到会话；用两种手机（系统相机、飞书扫一扫）都能扫出原链接；运行页的产物里有这张 PNG | 测试覆盖，真机待验 |
| 网页问答里让助理给一个长链接（1,500 字节左右）出二维码 | 回答里用 `![说明](/api/artifacts/…)` 显示图片，并提醒码很密；手机放大后能扫出；内容超过 2,331 字节（纠错 M）时助理说清上限、建议缩短或换 L | 测试覆盖，真机待验 |
| 成员在自己的会话里让助手出一个二维码 | 成员的助手能用 `make_qr`；图存在成员这次运行上；把别的运行的产物地址交给 `lark_send_file` 或 `show` 时报“找不到这次运行的产物” | 测试覆盖（别的运行被拒），成员实测待验 |
| 飞书里问“最近三周旧页面的访问怎么变的，把上线和公告标出来” | 回复下面的卡片是可点的折线图，两处标注都看得清；手机上不重叠、不出界。标注加到六处再问一次，卡片里换成一张图片，说明都在 | 测试覆盖，真机待验 |
| 让助手写一份带图的飞书周报 | 助手用 `make_chart`，图片清晰、字号和正文相称，默认是报刊风格；说“换成柔光面板，主题色用绿”，重画的图照办 | 测试覆盖，真机待验 |
| Agent → 回答方式 → 图表：换风格和主题色 | 下面两张示例立刻跟着变；之后没指定的图按新选的画；填 `#ffe066` 这样太浅的色值，线条用同色相稍深的一档 | 本机看过 |
| 设置 → 后端与模型 → 语音选 OpenAI（GPT-Live）；问答页点麦克风说一句再点停 | 文字填进输入框 | 待验 |
| 问答页点波形按钮，问“我最近关于退款的文档有哪些” | 能听到回答，界面上两边的话实时出现；工具调用时显示“检索材料…”；回答提到文档名；结束后提示已保存 | 待验 |
| 语音改成 Realtime 再试一次 | 一问一答，同样能查资料 | 待验 |
| （2026-11-11 起口语练习并入英语练习，见下面 22a–22e）导航“口语”：选“在餐厅点餐”，说几句，中途用中文问“少冰怎么说”，结束 | 对方用中文答再回到英文；记录里一两分钟后出现评价（CEFR、四项分数、改法、学到的说法） | 已由 22a 代替 |
| 语音没配好时 | 问答页没有麦克风和波形按钮；英语练习选“口语对话”时说明去哪里配 | 待验 |

## 界面块第一阶段：表单提问与展示块（2026-11-08）

| 操作 | 期望 | 状态 |
| --- | --- | --- |
| 网页问答里说“下周上线退款改造，比较一下灰度和一次上线，选好方案、日期，再逐条确认三条退款规则” | 助理用 `ask_user` 带 `fields` 一次问完（方案用 `pick`，规则用 `checklist`），表单跟在这条回复下面；数据用 `show` 放成表格或图表，正文不再重复 | 演示数据看过界面，真实 Agent 待验 |
| 让助手用 `show` 在飞书表格同一格放网页链接和材料依据，另加数字列、时间线和方案对比 | 链接能点，数字列仍右对齐。无权读取的材料不生成链接，卡片里看不到内部引用。用 `lark_card` 更新表格时按钮回调值不变 | 假客户端、卡片预览和引用测试，真实飞书待验 |
| 表单里只填一半就提交 | 表单下面写“还没填：…”，提问还能接着填；选了依赖的选项后，`show_if` 的字段才出现 | 测试覆盖，本地网页验过 |
| 填完提交 | 会话里出现“[回答] 本人填好了…”，有逐行摘要和结构化的值；Agent 下一轮照这些值继续 | 测试覆盖，本地网页验过 |
| 不填表，直接在对话里回一句话 | 这句话作为回答，表单失效 | 测试覆盖 |
| 飞书私聊里让助理做同样的事 | 卡片放得下的表单直接在卡片里填；放不下的（排序、表格、条目很多的勾选）卡片里只有“打开填写”按钮，点开是 `#/ui/<id>` 的表单页（没设网页地址时才把字段写成文字）；展示块收到卡片和“在网页上查看”链接 | 测试覆盖，真机待验 |
| 英语练习里问“这周进展怎么样，帮我定个目标” | 陪练画一张近 14 天的图，目标用表单问；页面上表单可提交，提交后陪练接着说 | 测试覆盖（`ask` / `view` 块），真机待验 |
| 1440 和 390 宽度看问答页、`#/ui/<id>` | 没有横向溢出；宽表格在自己的框里横向滚动 | 本地网页验过 |
| 飞书私聊里让助理用一张表问团建的日期、人数、方案 | 卡片里直接有输入框、下拉、日期选择；漏填必填项点提交，弹出“还没填：…”，卡片还能接着填；填好提交后卡片变成“已填写”和逐行摘要，助理接着回答 | 测试覆盖，真机待验 |
| 飞书里让助理画一张退款趋势图、列一张对比表 | 回复之后来一张卡片：表格可翻页，图表是飞书的图表，带“在网页上查看” | 测试覆盖，真机待验 |
| 让助理画“三个渠道这六周的退款率”和“退款原因排行，重点看质量问题”（2026-11-15 图表改版） | 网页上折线在线尾写“数 渠道名”，三种颜色分得清，不用图例；排行是名字、细条、数一行一个，“质量问题”那一行满色、其余变淡；指标是发丝线隔开的一排数；深色下换成深色那套颜色。飞书卡片里同一组颜色、细柱、浅网格、虚线目标线 | 演示数据（`#/ui/uv_charts_demo`）浅色深色、1440 / 390 看过；卡片按测试，真机待验 |
| 数据页（2026-11-15 图表改版） | 每块上面一排数（能点开明细）；单列小表是带链接的条形；多列同单位是并排的彩色条、其他单位写在行尾；每天做了多少件是按场景堆叠的柱，场景颜色在筛选前后不变，图例带各场景合计，最高的一天和最后一天写出合计；390 宽没有横向溢出 | 演示数据看过 |
| 同上两项，按“可数的单位”重画之后（2026-11-15 第二版） | 柱是一格一格的梯级、每五格加粗、柱顶写数，图下写“一格 = N 单”；排行是一排竖刻度、数写在行尾，“回复发出后的结果”每种结果一行刻度、行尾写“数 结果名”；只有一两行的小表是数字加细条；折线逐点画点、周末空心、底线一天一根刻度；面积是发丝线；构成是一百根刻度的表盘、名字写在环外；单组是蓝色，`highlight` 和单组最高的那根是橙红。第一次滚到图时一格格长出来、线画出来、表盘扫一圈、数字数上去，一秒左右，只播一次；系统开了“减少动态效果”时不播 | 演示数据（`#/ui/uv_charts_demo`、数据页）浅色深色、1440 / 390 看过，动效逐帧截图看过；真实数据待看 |
| 问答里说“通知设置页想改，做两个能点的方案让我试” | 助理用 `ui_page` 写页面，放进提问；页面在回复下面，能全屏、切版本，开关能点；在页面里选一个，选择回到会话，助理照着继续 | 演示数据验过界面和提交，真实 Agent 待验 |
| 交互页里有 `fetch("https://…")` 或外链图片 | 请求被拦，页面别的部分照常工作 | 本地网页验过 |
| 切换浅色 / 深色 | 页面里的颜色跟着变，不用重新打开 | 本地网页验过 |
| 设置 → 渠道 → 飞书机器人 打开“飞书网页应用”，按提示在飞书开发者后台加网页应用能力（主页 `<网页地址>/lark/`、H5 可信域名）并发版；让助理用表单问一件事 | 卡片上的“打开填写”在飞书桌面端侧边栏打开，不出现登录页，直接是表单；手机上全屏打开 | 测试覆盖免登和链接，真机待验 |
| 在普通浏览器里打开 `<网页地址>/lark/#/ui/<id>` | 跳到主站同一个页面，没登录时走普通登录 | 待验 |
| 让助理“把这三件事排个先后，再把预算列成表让我改” | 表单里有排序（上移 / 下移）和可编辑表格（加一行、删除、数字列校验）；提交后助理按顺序和表格继续 | 测试覆盖，网页待验 |
| 本人对助理说“去问一下小李周四能不能评审” | 助理用 `ask_user` 的 `to` 去问；小李在自己的通知和飞书私聊收到卡片，写着是谁的助手在问；本人的群里不出现这张卡片；小李回答后本人的会话里出现“小李回答了…”，助理接着说 | 测试覆盖，真机待验 |
| 成员在群里让助手向另一个人提问 | 缺少 **现在** 或 **问题** 段时工具退回补写。私聊卡片列出群名和发起人。群成员看到“打开群聊”，群外的人看到“拉我进群”。只有能读原会话且配置了网页地址才有“看完整对话”。回答后还保留来源和链接 | `test/kernel/asks/ui-ask-others.test.ts`、`test/adapters/channels/lark/cards/lark-ask-source.test.ts` |
| 被问的人点“拉我进群” | 由来源群机器人邀请，已有成员不重复邀请。入群后能打开群聊，待审批时显示申请状态。拒绝时不用个人身份重试，记录 `asks.join_source_chat` 和运行事件。过程不代答。其他人、已结束的问题、失去空间权限后都不能拉人 | `test/adapters/channels/lark/cards/lark-ask-source.test.ts`（模拟客户端） |
| 问一个看不到这个空间的人 | 助理被告知对方看不到，不会发出去 | 测试覆盖 |
| 消息菜单和聊天框加号填同一条以 `mode=sidebar` 结尾的链接，机器人私聊填建群链接，发布后打开 | 桌面和手机的加号均按会话区分群聊和私聊，机器人私聊直接显示建群页。都不用选消息。丢失触发码有明确提示，可重新识别，未确认的联系人不会自动加入 | `test/adapters/channels/lark/messages/shortcuts.test.ts`、模拟 JSAPI 浏览器验证，真机待验 |
| 私聊点加号，写“再拉 xiaolin 讨论退款”。另从机器人私聊只写建群主题 | 助手在私聊查人，拿不准先问。群主为发起人，机器人留群，前者自动加入核实的私聊对方，后者允许只建发起人和机器人的群 | 假客户端覆盖名单、重名、两次提交不合并。实际 AI 起名和选人待验 |
| 在机器人不在的群点加号，提交处理要求 | 只在提交时用提交人的账号邀请主机器人，写审计和运行事件。机器人在本群直接答，不引用先前消息 | 假客户端覆盖，真机待验 |
| 给成员开签名建群，修改群名模板，访客从个人签名打开 | 链接对应各自的群主。改模板不换地址，序号继续。访客不登录，预览不建群，确认后机器人和链接创建人先入群，访客点飞书入群链接加入 | 假客户端和浏览器验证，飞书端加入待验 |
| 从签名建的群里说清一件事，停一分钟 | 机器人把群名改成那件事，只改一次。只打招呼时不改；手动改过名、关掉开关、停用链接以后都不改 | 假客户端覆盖（`reception-name.test.ts`），真机待验 |
| 在机器人的应用里登记链接预览，把签名链接放进个人签名 | 同事看到的是卡片上填的那句话，点开还是建群页；卡片写“已经生效”。网页地址是 IP 时卡片说明不能生效 | 取文案的回答有测试，飞书端待验 |
| 重复点击、取链接失败后重试、串用确认码或停用链接 | 只建一次。核实内部群和群主才返回入群链接。跨链接、收回权限、停用旧链接和换应用都不能继续。无用户身份写入 | 假客户端覆盖 |
| 选主机器人消息或直接回复它的消息，点撤回 | 取消时不请求撤回，确认时重查会话和发送应用，只撤回主机器人的原消息。未授权、已退群、别人的私聊、其他应用、跨群或已失效消息不能撤回 | 假客户端和浏览器验证，真机待验 |
| 请机器人改群名、Pin 或取消 Pin | 实例主人可分别给成员改名和 Pin 权限，管理员不能转授。普通群由发起人私聊确认，退群或撤权后旧审批不执行。同应用成功建群才免批，旧记录、其他应用和草稿模式要批准。跨群消息和运行范围外的群拒绝执行 | 假客户端覆盖，真实群设置待验 |
| 开发者后台网页应用能力页添加“消息快捷操作”，链接填设置页给的 AppLink，发版；在一条群消息上点“更多 → omem” | 侧边栏打开“交给 omem”，列出这条消息（发送人、时间、原文）；写“整理成事项”交出后，机器人私聊里先出现“收到，正在处理”卡片，回答引用这张卡片 | 测试覆盖，真机待验 |
| 一次选 3 条（含一张图），选“新建跟踪群”并勾选拉发送人 | 机器人建群，群主是本人，发送人在群里；图片作为附件交给助手（回答里能说出图里的内容）；回答回在群里 | 测试覆盖建群和附件，真机待验 |
| 在机器人不在的群里选消息交给助手 | 回答用到了前后文（运行记录里有本人身份的 `lark_read`） | 真机待验 |
| 在机器人不在的群里选两条消息，“结果发到”选“当前群聊”交出 | 机器人被拉进群（审计有 `lark.invite-own-bot`），群里没有“收到”卡片，回答引用后一条消息回在群里 | 测试覆盖，真机待验 |
| 成员在机器人和本人都不在的群里打开快捷操作，选“当前群聊”交出 | 用成员自己的飞书连接认出是群；授权了“拉人进群”时用他的身份把机器人拉进来（审计 actor 是他），回答引用消息回在群里；没连飞书或没授权时没有这一项并说明怎么授权 | 测试覆盖，真机待验 |
| 成员在对话里让助手把小王拉进他自己在的群 | 卡片发给成员自己；批准后机器人在群里就由机器人拉，拉不进的用成员的身份拉；回执写“已用小周的身份……”；要拉进他不在的群（本人的群）仍等本人批准 | 测试覆盖，真机待验 |
| 在机器人在、但自己不在的群的消息 id 上调 `source`；本人在自己不在的群上调 | 成员得到“你不在这个群里”，不带群名；本人也没有“当前群聊” | 测试覆盖 |
| 选中的消息里有机器人自己发的，选“新建跟踪群” | “把发送人也拉进群”里没有机器人，建群时也不拉它 | 测试覆盖，本地预览看过 |
| 运行页“后端或模型”筛选里展开用方舟接入点的后端 | 缩进的模型行显示接入点背后的模型名（如 doubao-seed-…），接入点 id 在提示里 | 真机待验 |
| 用别的网站地址请求 `POST /api/lark/jsapi-sign` | 拒绝，说明只给 omem 自己的页面签名 | 测试覆盖 |
| 开了飞书网页应用后，从飞书工作台打开 omem 应用 | 不显示说明页，登录完直接是主站首页，不再要求登录 | 本地预览验过跳转，真机待验 |
| 在飞书里让助理做一个交互页放进提问 | 卡片里是问题和“打开交互页”按钮，没有截图或摘要；开了飞书网页应用时在侧边栏打开 | 测试覆盖，真机待验 |
| 升级前发出的评审计划确认卡（2026-12-14 起不再发新的） | 卡片仍按原样显示，评审项和阻塞级别是表格；按钮能答 | 测试覆盖，真机待验 |
| 评审要求修改时的卡片 | “默认要改的问题”是一张表（级别、问题、位置），不再只列前 5 条 | 测试覆盖，真机待验 |

## 运行前自动选 AI 与后端故障换后端（2026-11-10）

服务端排队策略（2026-11-30，`test/kernel/agent/backends/queue-policy.test.ts`、`test/kernel/agent/backends/quota-command.test.ts`）：

- **阈值与备选**：假 ACP 发队列位置；超过 `maxPosition` 立即以 queue 失败，超过 `maxWaitSeconds` 到时失败，后台和现有对话备选链继续接手；排队期间不计空闲。未配规则沿用全局等待上限。
- **默认位置上限（2026-12-01）**：不配任何 `agents.queue` 规则，把 `agents.queueMaxPosition` 设为 2，假 ACP 报第 3 位：立即放弃并由备选接手。默认值是 800；只写了等待秒数的规则仍用默认位置，模型规则的位置优先于后端规则。设置页：排队与兜底里改默认值；某个后端“用量”里填后端或模型的位置后保存，`agents.queue` 出现对应规则，清空后该字段消失、规则里其余字段不变。
- **每日计数**：同 source 的别名累加，成员自有账号单独计数；到 `dailyAfter` 只避开这个模型。重新打开库保留次数，到本人时区次日 0 点归零；已读到该模型的每日重置时间时以它为准，覆盖夏令时换日。
- **模型 ID 与别名**：仅给 m1 配置位置阈值和 `dailyAfter: 3`。分别以 m1、M-1 和后端报告的默认 m1 发起对话，三次均触发放弃，只有一条 m1 记录、计数为 3；随后别名和默认模型均无新提示。按 m1 手动恢复后可再运行。配置项与旧式模型接口各跑一次；未报告模型 ID 的后端仍记空键。
- **探测显示名**：两种 ACP 模型接口都通过 `POST /api/agents/:id/probe` 检测假 ACP，保存 m1 的显示名 Model One。用显示名查询位置阈值、发起排队和查询停用，均命中 m1 的同一条记录；探测本身不发 prompt。
- **完整 ID 与旧目录**：旧式 ACP 的当前模型和可选 ID 均为 vendor/m1，未缓存目录时完整 ID 仍命中专属阈值和每日停用。缓存只列 m1-preview 时，两种 ACP 接口新报告的 m1 直接用于规则、计数、每日停用和自己的额度重置时间，preview 的停用不拦截它；成功清除 m1 的冷却保留 preview 的冷却；清除 preview 前调用 list_ai_backends，m1 行可用，m1、M-1、M1 候选保留，preview 仍停用；大小写和分隔符匹配优先于宽松匹配，preview 在目录中排第一也不会影响结果。m1 达到阈值后实际 ID 和别名候选一起排除，手动恢复后两者重新可用，preview 的停用保留。新确认 ID 只补入实际账号的缓存目录，恢复计数和重启后仍保留。完整 ID 出现在目录时不拆强度后缀；未出现在目录时，只拆已确认的强度，未知后缀保持原值。
- **前置停用与到期**：在每日恢复前 2 分钟分别启动后台和对话，默认模型到打开会话后才确认为停用中的 m1。无备选时停止、有备选时接手；m1 的提示次数和放弃次数不增加，也不续写短时冷却。到显示的恢复时间，m1 立即恢复可选并能收到新提示。
- **账号排队冷却**：让成员自有账号经假 ACP 排队超限后换备选，成员的该模型进入短时冷却，本人的同款模型仍可运行。本人成功运行和成员成功运行分别只清掉自己账号的排队冷却；用带成员账号前缀的模型键手动恢复，也只清掉该账号。自定义 ACP 显式设 source 为 codex-cli，分别按本人和成员的完整键恢复，冷却、每日停用与计数一起清除；内置映射到 codex 的后端、另一账号与另一模型的记录均保留。共享故障仍按实际来源清除。
- **来源与冷却类别隔离**：配置来源 codex-cli 和 queue:codex-cli，两者都提供 m1。前者经假 ACP 与 runner 触发排队超限，后者仍能接手、出现在自动选型候选中，AI 列表不显示暂不可用。后者再触发共享上游故障，两条冷却同时保留；分别成功清除或从恢复接口手动清除任意一方，另一方记录不变。后端崩溃仍按原来的共享范围保留。
- **无备选时的每日避让**：假 ACP 排队触发 `dailyAfter` 后禁用其余候选，分别连续启动后台任务和未点名对话；两次都以当前无可用模型及恢复时间结束，后端提示日志和放弃次数不增加。手动清除或到重置时间后再次启动，恢复向该模型发提示；编码续轮有可用备选时直接接手，不启动避让中的模型。正在等模型空位的运行被唤醒时，也遵守刚写入的每日避让。
- **编码同档接手**：标准组配置 A、B，思考强度相同，编码指定 A；假 ACP 排队触发 A 的每日避让后，由 B 带已有进展接手，A 的提示日志和放弃次数保持不变。分别覆盖两个后端、同一后端的两个模型；B 也不可用时结束尝试，低档模型、强度不足的同档模型和规则排除的模型均不收到提示。
- **编码排队直接换备选**：设置 `dailyAfter` 大于 1，让原模型首次排队超限；原会话仅收到一次提示、放弃次数为 1，备选接手。后端断开和原会话丢失的恢复用例仍通过。
- **接口**：`PUT /api/settings` 保存完整 `agents.queue` 数组，空数组清除。`GET /api/agents/load.queue` 返回当天次数、until、message；`DELETE /api/agents/quota/<编码后的 source|model>` 同时清除次数和模型停用，之后恢复选型。

软额度与模型负载（2026-12-05，`npx vitest run test/kernel/agent/backends/quota-command.test.ts`，规则见 [ai-models.md](kernel/ai-models.md#软额度与模型负载2026-12-05)）：

- **负载读取**：假命令输出带负载的模型目录。负载 133%、队列 0 都原样保留，没有额度窗口的模型也有负载；同一账号同时刷新只跑一次命令；3 分钟后额度视图里负载为 `null`、`loadStale` 为真；`quotaBySource` 改成 5 分钟后同一读数又算数。读取失败保留上次额度和 `loadReadAt`，过一个新鲜度间隔能再读到。
- **选型候选刷新**：未限定 `use` 的自定义强/标准组，以及 `use` 指定的同一组各跑一次。先缓存 4 分钟前的 133% 负载，假命令改回 33%；决策请求的组说明显示新鲜的 33% 和备选的 10%，没有“负载未知”，额度视图的 `loadStale` 为假。
- **TraeX** 不读每日额度：负载 200% 及以下照常选，库里留着以前读到的“已用 100%”也一样；超过 200% 不再尝试，读数过期后恢复。成员顺序里写了借用本人的 TraeX，不会因为“额度未知”跳过。设置页那一块只显示负载，没有额度阈值的输入框。用假时钟核对短队列、慢队列、账号隔离和跨日清零（`test/kernel/agent/backends/queue-progress.test.ts`）。
- **其他软额度**：每日额度用完、声明 `soft`。负载 33% 时不避让；90% 时原因是“额度用完·负载 90%”；负载为空或读数过期时是“额度用完·负载未知”。
- **硬额度不变**：去掉 `soft`，同样用完、负载 33%，仍按“已用 100%”避让，`quotaPressure` 报已用完。
- **高负载换备选**：负载 133% 的模型和一个负载 10% 的模型一起排队取空位，拿到的是后者；只有前者时照常拿到；分组顺序里前者排第二、仍可用。把 `loadAvoidAbove` 调到 150 后不再避让。
- **压力级与对话兜底**：`test/kernel/agent/backends/quota-command.test.ts` 核对共用压力级 0/1/2/3，以及分组的时段 1、不可用 4。`test/kernel/agent/backends/choose-ai.test.ts` 让首选假 ACP 崩溃，备选依次为负载 133% 和 10%，由低负载模型接手；只剩高负载、或后面候选被停用时，高负载仍接手。核对只记录一次实际换后端。
- **排队冷却**：排队超时前的低负载读数不解除冷却；超时后读到 10% 立即解除；再超时后读到 120%，冷却延到读数后 15 分钟；后端崩溃的冷却不因低负载解除。
- **界面字段**：`GET /api/ai/policy` 的 `backends[].quota` 与额度视图一致，带 `soft`、`loads`、`loadReadAt`、`loadStale`。
- **额度适配**：目录或受信任插件的 `quota` 命令输出规范窗口，或按清单字段映射解析模型、比例和重置时间；只避开窗口指定模型。错误、超时和取消保留错误读数，测试只启动 Node 假命令。

在强组配置一个能调用工具的后端。对助手说“日常整理别用 Gemini”，或通过 `POST /api/ai/policy/propose` 传 `{"text":"日常整理别用 Gemini"}`。响应的 `runId` 指向起草运行，完成后 `output.askId` 指向预览。核对各后端的 Gemini 模型和近七天受影响次数；点“不改”和“改一下”后配置保持原值。确认新版预览后重新加载配置，核对类别规则、原话和时间。另开一张卡，先手工改规则再确认旧卡，保留手工改动。

给成员开通 AI 设置的查看权限，确认他能看到规则页，起草框只读。再给他编辑权限，分别从设置页和对话起草。运行归他自己，确认卡也发给他，其他管理员不能代答。让他点“改一下”，核对新运行的发起人和个人空间。收回编辑权限后，确认旧卡应返回 403，规则不变。恢复授权后再确认，核对审计中的操作人。

在临时库通过 `PUT /api/ai/policy` 提交 `{"classes":{"routine":{"deny":["model:gemini"]}}}`，导入一份材料，核对 ingest 的选择事件包含类别、采用的 AI 和排除理由。通过 `GET /api/ai/policy` 核对该类别近七天的次数。给同类规则指定组和 strict 后，关掉组内后端，确认排队到期时留下失败通知。用例见 `test/kernel/agent/backends/ai-policy.test.ts`、`test/kernel/config/config-merge.test.ts`。

用同一档案分别从对话、定时规则和消息规则交办，另跑自动工作线检查和跨设备交办。核对选型记录分属主动调查与交办、定时报告与复杂规则、报警与监控、后台轻量任务、跨设备交办。定时交办不指定 AI 时，运行输入没有 `execution`。分别在档案和规则里选类别，核对动作优先、清空后恢复自动。

新建类别，移入定时交办，近 7 天预览只移动随来源归类的记录。保存并重载，改名后规则和档案引用都还在。档案、规则或延时动作仍在使用时删除应被拒绝。改回自动且任务结束后删除，来源回默认类别。旧配置只拆分一次，清空一类后重读不能把旧限制带回来。

让成员先借用再用自己的登录，给主动交办打开“优先用成员自己的登录”。成员自己的后端即使不在本类名单里也可以使用。检查全局和档案排除仍生效，借用、共享、未登录的成员都没有例外。本人点名交办后，同一话题自动续派给同一助手时核对模型和强度，换工作或伪造点名不能越过限制。

规则只选后端时，主动调查与交办的默认模型和同后端其他已知模型都可启动；模型大小写不同仍通过运行阶段两次校验。显式模型、强度限制及排除规则继续生效，API 接入点、计费方案、远端模型标识不模糊匹配。见 `test/kernel/agent/backends/ai-policy.test.ts`、`test/kernel/agent/backends/policy-routing.test.ts`。

让两次以上的运行等同一个 AI 到期，核对通知列表里只有一条“等不到 AI：…”，写着共几次没做成、为什么用不了、最近一次是哪件、等了多久。飞书上只有一张卡，次数在原卡上更新。把组内后端打开，半小时后这条变成“又能用了：…”，算已读，不再推送。十二小时内再等不到，改的还是这张卡。

日常整理只列排除项并开严格等待。占满可用模型的名额，超过排队时限仍留在原队列，不发失败提醒，释放名额后能继续。改成停用后端，核对到期后卡片标题为“等不到 AI：日常整理”。不同类别分开计数，旧卡改标题时不再响。见 `test/kernel/agent/backends/ai-wait-notice.test.ts`，飞书用本地预览核对。

网页（演示数据 `node scripts/doc-screens.ts --serve`，截图 `settings-ai-rules`）：

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| AIP1 | 打开 设置 → 后端与模型 → 规则 | 顶上“用一句话改”，下面九个类别一行一项（范围、不用什么、按先后 / 自动挑、近 7 天次数），再下面是 AI 组；页面上没有 `backend:`、`model:` 这类原文 | 2026-11-28 演示数据 1440 / 390 验过，无横向溢出 |
| AIP2 | 点开“巡检与分诊”，“不用的”选 模型族 → Claude 系列，先后选“按先后”，保存 | 行上写“全部 AI · 不用 Claude 系列模型”，`PUT /api/ai/policy` 成功；已经排除的一项在下拉里是灰的 | 2026-11-28 演示数据验过 |
| AIP3 | 点开“日常整理” | 能用的“省 → 标准”，不用 Gemini 系列模型、Claude Code（全部模型），“只用这些”开着；“这条规则从哪来”是原话和时间；近 7 天用过的 Gemini 那一行写“按这条规则会换掉”；默认 AI 被排除的角色写成黄字并链到它的档案，跟随默认 Agent 的角色是一行灰字 | 2026-11-28 演示数据验过 |
| AIP4 | AI 组：给“写作”的一项写说明，“＋ 组”建“校对”，保存；再建一个叫 help 的组保存 | 第一次成功；第二次底部写“没保存：组 help 的命令词「help」与命令 /help重名”，改动留着 | 2026-11-28 演示数据验过 |
| AIP4a | 规则页点开“写作”，能用的里有 TraeX，“不用的”选“你的登录”→ TraeX，保存；看下一次沉淀写作 | TraeX 那一项下面写“只有成员自己登录的会用到”；本人的批次不花本人的 TraeX，有自己登录的成员照写，没登录的不起 | 2026-12-26 演示数据 1440 / 390 看过界面；起不起、花谁的额度由 `member-busy.test.ts` 核对 |
| AIP5 | 还没保存过组、旧的三档和候选有内容时打开 AI 组 | 强 / 标准 / 省已填上原来的档位，多一个“候选”组（适合做什么在每一项的说明里），上面一句说明第一次保存后以这里为准；通用页的“默认 AI 与组”只列各组并链到这里，后端里不再能改“适合做什么” | 2026-11-28 真实数据（旧服务）只读看过各组的列出；预填逻辑在演示数据上看过 |
| AIP6 | 在“用一句话改”写“日常整理别用 gemini”，点起草 | 写“正在起草…”，带“看过程”；草稿好后原处出确认卡；点确认后卡片收起、写“已保存 AI 规则和你的原话。”，规则刷新 | 2026-11-28 起草运行和卡片用假接口验过界面；真实起草要强组的 AI，没在网页上跑 |
| AIP7 | 通用 → 任务选型 的总体偏好写“日常整理不要用 gemini”，保存 | 输入框下面出现提示和“转成规则”，点了跳到规则页，这句话填在“用一句话改”里 | 2026-11-28 演示数据验过 |
| AIP8 | 点开 Codex 后端，命令别名里加“小码”保存，再加 help 保存 | 灰色的是自动有的命令词；第一次保存成功；第二次提示和 /help 重名 | 2026-11-28 演示数据验过 |
| AIP9 | 飞书里发 `/agy gemini-4-neon <文档链接> 补充一下`、`/gemini-4-neon <链接> 补充一下`、`/agy neon <链接> 补充一下` | 前两条这一轮用 gemini-4-neon 做，任务是链接加后面的话；第三条在 neon 对上几个模型时出选择卡，选完照样执行任务；`/agy neonn <链接>` 回“找不到模型 neonn” | 2026-12-05 测试验过，真实飞书没验 |
| AIP10 | 设置 → 系统 → 命令：加“我的命令” neon 代表 `/agy gemini-4-neon`，再加一个叫 agy 的 | 第一个保存成功，之后发 `/neon 任务` 用 gemini-4-neon 做；第二个提示和后端 antigravity 重名；访客发 `/neon` 不展开 | 2026-12-05 演示数据和测试验过 |
| AIP10a | 主机决策请求返回 429 与重试时间，重启并再触发；用另一模型、换 key 再试；分别触发定时普通材料、手动及直接关注巡检 | 冷却内没有新的同凭据／接入点／模型 POST，另一模型和新 key 可发送；普通批保留补看，不启动 Agent，手动和明确关注照常 | 回环 HTTP 及临时服务覆盖；未向真实供应商耗用额度 |
| AIP11 | 设置 → 系统 → 命令：“只写模型名”改成“完整名字”，发 `/neon4`；改回默认，发 `/g1`；在“同一个词对着几个后端”里把 gemini 指定给 Gemini CLI，发 `/gemini` | 第一条不算命令；第二条也不算（一两个字母的词不认）；第三条用 Gemini CLI，回复里不再提示还有别的 | 2026-12-05 测试和演示数据验过 |
| AIP9 | Agent 页打开一个档案 | “能用的 AI”里有类别、先用、能用的（组或具体 AI，按先后）、不用的、只用这些；只写了先用的写“没有限定范围”；先用的 AI 被类别规则排除时写出来；内置角色的默认 AI 下面写它那一类的范围和冲突 | 2026-11-28 演示数据看过，没保存档案 |
| AIP10 | 设置 → 后端与模型 → 决策 | 报告下面“按类别选 AI 的结果”：每类两边的完成率和样本数，不到 10 条有结果的写“样本还少” | 2026-11-28 演示数据验过 |
| AIP11 | “巡检与分诊”里写上不用某个后端；让一个关注的群里来一批别人说的话（其中一条是群改名的系统消息），处理完后本人在这个关注的会话里说一句话 | 这一批先过预筛；交给处理者时运行页写“巡检与分诊 · 范围：…”，用的不是被排除的后端，不用说话时 `stay_quiet` 成功；会话里那条系统消息的发言人是“系统消息”。本人说话的那一轮写“对话”并重新选了 AI，之后同一会话的批次沿用它 | |

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 12k | 配好决策模型；设置 → 后端与模型 → 任务选型 加一个候选（写“简单整理、总结”），“交办和后台任务”选“有决策模型时选”；触发一次整理 | 运行状态里先写“自动选 AI：<候选>（决策模型（…）：<候选> 0.xx）”，再写“使用 AI：<候选>…”；把它改成“不选”后不再出现 | 2026-11-10 测试覆盖；真实决策模型待验 |
| 12l | 一条规则交给某个 Agent 档案，不指定 AI，“规则交给的 Agent”保持“有决策模型时选”；在群里触发它 | 运行状态里有“自动选 AI：…”或直接用档案的 AI；在规则里打开“指定 AI”后不再选 | 测试覆盖，真机待验 |
| 12m | 和助手新开一个对话问一句（“和助手的对话”是“有决策模型时选”） | 第一轮状态有“自动选 AI：…”，后面几轮继续用同一个会话、不再选；/model 指定模型的对话不选 | 测试覆盖，真机待验 |
| 12n | 默认后端配一个起不来或中途退出的 Agent（或在它运行时结束它的进程），兜底配另一个；分别让一个规则 Agent 和一次对话用它 | 状态写“<后端> 出错（Agent 进程退出…），改用 <兜底> 重试”或“上一个后端中途出错（…），改用 <兜底>”，回答照常给出；它已经发过的消息不重复发；接下来 15 分钟的运行直接用兜底，对话下一轮也留在兜底 | 2026-11-10 测试覆盖（假 ACP 的 `FAKE_DIE`，档案运行和对话两条路径）；真机待验 |

## 远程使用 CLI 与 MCP、鉴权插件、按邮箱预建账号（2026-11-10，docs/v2/app/remote-clients.md）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 13a | 打开多人登录的那台（常驻服务器）；在另一台电脑上 `omem login <网页地址>` | 终端打印确认码和地址并打开浏览器；登录后确认页显示同一个确认码和主机名，点“允许”后终端显示“已登录为 …”，`omem remote list` 有这一项 | 自动测试通过，待真机 |
| 13a-1 | 用 `omem remote add` 给同一名字换地址，再用不存在的名字运行 `omem login --remote <名字>` | 换地址不带走旧令牌或取凭据的命令。名字不存在时不联系默认服务。自动取名遇到重名时保留原记录 | `test/app/remote-settings.test.ts`，临时目录和模拟登录 |
| 13b | 接着 `omem tool --remote <名字> list_spaces`；在 Claude Code 里 `claude mcp add omem -- omem mcp --remote <名字>` 后问一个检索问题 | 只列出这个人能看的空间；运行页有“<名字> 在 <主机名> 上的外部 Agent（会话）”，每次调用都在里面；`lark_send`、`delegate_code` 不在工具里 | 自动测试通过，待真机 |
| 13c | 账号页 → 命令行与 MCP，撤销这个令牌，再调一次 | 返回 401“凭据无效或已过期” | 自动测试通过，待真机 |
| 13d | `omem open /wiki --remote <名字>` | 浏览器打开后直接进 Wiki 页；没绑飞书且没勾“允许其他方式登录”的账号进的是“先绑定飞书” | 自动测试通过，待真机 |
| 13e | 设置 → 成员 → 按邮箱添加成员（名字、本企业同事的邮箱、一个空间）；让他第一次用飞书登录 | 不进“等待批准”，直接是这个账号，空间已在；本人收到“预建的账号已认领”。同一邮箱再添加一次被拒绝并指出是哪个账号 | 自动测试通过，待真机 |
| 13f | 设置 → 渠道 → 飞书机器人 的机器人检查 | 成员权限里列出“登录（读邮箱）”缺的 `contact:user.email:readonly`（2026-11-17 起 `contact:user.employee:readonly` 是可选的：应用开通了才在登录时申请，不再算缺）；开通并发版后飞书登录的授权页包含读邮箱 | 待真机 |
| 13g | 数据目录里放一个带 `api.authenticator` 的插件（清单 `permissions.authenticators`，在 omem 里运行）；在另一台电脑设 `OMEM_AUTH_CMD` 为输出 JWT 的命令，`omem tool --url <地址> list_spaces` | 邮箱对上预建账号时直接可用；对不上时返回“在等 omem 的主人批准”，成员页多一个等待批准的账号，本人收到一次通知；JWT 过期后命令被重新执行 | 自动测试通过（测试用插件），待真机 |
| 13g-1 | 观察者用个人令牌读项目材料、提交笔记，再在主助手里做同样的事 | HTTP、MCP 和助手均能读；写入被拒。工具回执提示停止重试，运行事件记录所需能力 | 自动测试通过 |
| 13g-2 | 成员在自己的新话题续办另一人发起的工作，再续办自己的工作 | 前者拒绝，原话题与排队轮次保持原状；后者的专用 Agent 使用当前成员和本轮限定空间 | 自动测试通过 |
| 13h | 一个自定义全局角色（不含 `tools.external`）的账号用 `omem login` | 确认页提示角色不能用，“允许”不可点；直接带令牌调工具返回 403 并说明缺这项权限 | 自动测试通过 |
| 13i | 在一台没装 omem 的电脑上 `npm i -g @omem-ai/cli`，然后照 13a、13b 做一遍；再不带地址运行 `omem tool list_spaces` | 安装只有一个包、几百 KB；13a、13b 的结果相同；没有地址时提示加 `--url` / `omem login`，并说本机运行要装 @omem-ai/app | 自动测试通过，未发布，待真机 |

## 本人浏览器的任务和写请求（服务端）

| 操作 | 预期 |
| --- | --- |
| 假扩展用本人令牌 hello、poll，两个任务指定同一页，另一个指定不同页 | 同页串行；其他页可同时领取。25 秒空轮询返回，90 秒无心跳离线。运行结束时收到已领任务的取消。 |
| 从 /api/clips 提问，省略工具的目标页 | 在提问页由允许的 A 站跳到允许的 B 站，再默认读页或发同源请求，任务沿用原 tabId、携带 B 站 origin。成员没有工具，成员令牌也无法连通道。 |
| 设置一条在场也问的规则，再用省略该字段的旧客户端改另一条规则 | 在场写请求仍要审批。显式传 whenPresent 为 default 后，同一请求按在场放行。 |
| 切换在场心跳和审批规则，模拟页面发出请求 | 读请求放行。写请求在场默认放行，离场或在场心跳过期时默认出审批卡。规则标明“在场也要问”时，在场也出卡。 |
| 把飞书站点加入扩展名单，在场时发起写请求，再给该主机配置“在场也要问”的审批规则，重试相同操作 | 默认在场写请求放行。设规则后读请求仍放行，写请求返回 pending 和 askId，侧栏有对应的审批卡片。批一次后以原请求复判，得到 allow。 |
| 假扩展复判放行，提交请求响应、后续步骤结果或执行失败 | 助手在原运行用 browser_wait 领取最终内容。先等和先交都能取得；其他运行无法领取。 |
| 读 pending，在侧栏批一次，用 askId 复判两次 | 第一次放行，第二次拒绝；记住授权生成 browser 来源的规则。审计中只有方法、主机、路径和判定信息。 |

### Chrome 扩展的助手通道、执行器与写请求判定（2026-11-29）

在临时数据目录运行测试服务，使用无头测试 Chromium。真实 omem 用例固定假 ACP；不操作日常浏览器和账号。命令与实测结果见 `chrome/docs/changes/bridge/validation.md`。

#### 新执行器的定位、事件与页面文件验收（2026-12-09）

以下为新增验收项，定向检查与浏览器回归结果已登记在 `chrome/docs/changes/bridge/validation.md` 的新执行器章节。act / replay / read 用例经假服务派任务给真实扩展；上传用例以假 UploadFileSource 调用真实执行器服务，由页面 FileReader 核对文件接收。详细文件清单与未覆盖边界见该回执。

| 操作 | 预期 |
| --- | --- |
| 按钮 1 秒后才出现，另一按钮先 disabled、0.5 秒后可用；再测持续缺失与持续 disabled | 定位动作每 150–250 毫秒重找，可用后只执行一次；超过单步时限分别说明“等了 N 秒还没出现”和“一直不可操作”。等待期间暂停、继续、停下及名单检查仍生效。 |
| 同 root 及不同框架各放两个同名元素 | 立即返回 ambiguous 和最多 20 个候选，后续动作不执行；子框架候选带遮盖后的 frame 地址，主框架省略。 |
| 点击 open、closed 和嵌套 shadow root 的按钮，用 `>>>` 候选路径再次定位；读取正文、extract、登录框和截图 | 支持的 root 内均可定位及读取，敏感字段在读取和实际截图中遮盖，普通字段保留，截图后恢复节点；root 共用 10,000 元素上限。closed 访问能力不可用时按只支持 open 的边界处理。 |
| 在名单内同源和跨域 iframe 填输入框、读正文；另放名单外 iframe | 动作在目标框架执行并核对 documentId，收到旧文档的响应就停止操作；子正文以 `[iframe 〈origin〉]` 接在主正文后，遮盖及分页按整体处理。名单外不注入，受阻定位说明主机。 |
| 名单内页面嵌入被 X-Frame-Options 拒绝或注入前被移除的子框架；另令主框架注入失败 | 子框架失败不妨碍主页面步骤、读取与截图，message 记录遮盖后的地址及原因；主框架失败中止，说明主框架地址。 |
| 点击只听 mousedown / pointerdown 的下拉框，再点击链接、勾选框和提交按钮 | 完整事件序列打开组件，链接、切换和提交各发生一次；clientX/Y、button、buttons、pointerId、isPrimary 符合动作。 |
| hover 出菜单后点菜单项；另执行 double_click 和 right_click | 悬停保持到下一个动作；双击经历 detail=1、2 和 dblclick；右键为 button=2 的按下、释放与 contextmenu。 |
| 对页面、可滚动容器及不可滚动元素执行 scroll | up / down 移动约一屏的 80%，top / bottom 到边界，`x,y` 为增量；不可滚动目标进入视野，结果含实际滚动位置。 |
| browser_read 截图后按 CSS 像素点普通元素、shadow 内元素和名单内 iframe 元素；另用视口外点 | 截图附 width、height、devicePixelRatio；坐标进入 shadow 或换算到 iframe 内，结果含命中候选。视口外点报错，名单外 iframe 不执行动作。 |
| 同源 iframe 的 src 经 302 或内部导航改变地址，再按坐标点击；分别模拟零匹配和多个同址子框架 | 同源读取实际地址并进入当前文档；跨域读取被拒时回退 src。零匹配报告文档变化，多个匹配报告歧义。 |
| 按坐标点击 srcdoc、无 src 及嵌套空白 iframe 内按钮；同父框架并列放两个无可核对地址的框架；另测名单外父框架的空白后代 | 内联文档按浏览器父链继承名单，定位与执行仍核对 documentId / 当前地址；空或非法地址只进入同父框架唯一空白文档，不唯一说明改用元素定位。名单外父框架的空白后代不注入。 |
| 同框架 pointer 与 html5 拖拽各一例，再测 auto 与跨框架终点 | pointer 沿直线分段移动到终点；html5 的同一 DataTransfer 贯穿全部拖放事件，页面实际收到 drop。auto 按起点或祖先 draggable 选模式；跨框架终点明确拒绝。 |
| upload 分别定位 input[type=file] 和拖放区，来源返回虚构文件的 name、type、ArrayBuffer | 页面收到 input / change 或 dragenter / dragover / drop；FileReader 读到文件名、大小和前几个字节，内容与来源一致。未提供 UploadFileSource 时报告“上传还没接通”。 |
| 按钮触发 file input 的 click / showPicker，包含未挂进 DOM 的 input；接着不带 locator 执行 upload | 触发步骤动作成功并返回 fileChooser 的 id、multiple、accept，说明要用 upload 交文件；后续使用当前任务最近的选择框，页面实际读到文件。选择框提示不记为文件交付或网络上传成功。 |
| 页面包含未开 allow-scripts 的 sandbox iframe，在其中 fill / 定位 upload；再在主页面触发选择框并无定位 upload，另模拟扫描中单帧被移除 | MAIN world null 不冒充格式错误，隔离执行器正常填写 / 交文件；扫描跳过失败帧，其他文档选择框仍可续传。目标 MAIN world 上传不可用时说明页面脚本被禁用。 |
| act / replay 在标签页 A 捕获文件选择框，再用 step.tab 切到 B 或 open_tab 开新页；分别正常结束、失败和停下 | 任务在实际执行入口记录开始过监视的标签页，结束逐个清理。A、B 的 click / showPicker 立即恢复，用户再次点击上传按钮会弹原生文件选择框。重复进入同页只清理一次；已关闭或离开名单的页跳过，一页清理失败不影响其余页。 |
| 按 browser.md 的动作表及后续说明处理延迟元素、文件选择框和子框架候选 | 说明写明 missing / disabled 在 timeoutMs（默认 15 秒）内每约 200 毫秒重找，ambiguous 立即交候选；fileChooser 后用不带 locator / point 的 upload 向本任务最近的选择框交 files；子框架候选带遮盖后的 frame 地址，主框架省略。 |
| 从旧版扩展更新，核对 manifest、设计文档及权限用途 | webNavigation 新权限提示对应 getAllFrames 框架枚举；设计与验证文档写明按名单过滤且不监听导航事件。 |
| 校验新动作、point / locator、drag 的 to / mode 及 files 的数量、ref 长度和 name | 必填字段与互斥定位方式按协议校验，非法形状拒绝；旧步骤和回放继续有效。 |
| 新动作触发写请求，另测试登录、取消、worker 重启和 CDP 开启 | 写请求继续先判定再 Mock / 发送；登录交用户接手，取消不执行后续动作，worker 重启不重放。CDP 开启仍拒绝任务。 |

文件来源与真实上传发送分别验收：这里的浏览器用例只验证文件到达页面，真实 ref 获取及 FormData / XHR upload 的服务器收件要等对应实现接通。合成事件 isTrusted 为 false，跨框架 drag 和 Chrome 不提供能力时的 closed root 是明确边界；新增 webNavigation 权限只用于 getAllFrames 枚举框架，按名单过滤且不监听导航事件；权限用途已在扩展设计与验证文档登记。

#### 既有通道与请求保护回归

| 操作 | 预期 |
| --- | --- |
| 连接 omem，先留空名单，再加入测试主机 | 空名单没有 hello / poll；加入后登记、领取任务。名单外目标拒绝；名字和 id 在状态消息中可读。 |
| 读取分页、结构化选择器和截图，填写受控输入框、点击、等待、提取、开后台页再关 | 正文限长，受控输入框接到 input / change；只关闭自己创建的页；截图中没有步骤浮层。 |
| 以 `limit: 100000` 读取十万字的中文正文，按 `nextStart` 连续读取。分别在字节上限和 `limit` 边界放置 emoji | 每页最多 `limit` 个 UTF-16 单位及 200,000 个 UTF-8 字节。代理对完整，拼接各页得到完整正文。页首 emoji 遇到 `limit: 1` 时，保留 `start`，用 `limit: 2` 重读。 |
| fill、extract 指定 new_background，click 指定 new_active | 新后台页 input 的实际值为指定内容，提取返回页面数据；新前台页点击后详情可见；原页内容保持原值，open_tab 仍可单独开页。 |
| 给同一角色与名字放两个按钮；设置不满足的 URL、元素或请求状态预期 | 歧义交回候选，预期失败返回停止位置和已做步骤，后面的步骤不执行。 |
| 点击后 expect.appears 对上两个同名按钮，后面再放一个填写步骤 | 在 15 秒预期超时前立即返回 ambiguous 与两个候选；停在当前步骤，保留之前的结果，后续填写不执行。missing 仍等到出现或超时。 |
| 非回环 HTTP 测试页没有 crypto.randomUUID，点击写请求分别被规则拒绝和登记前内部错误拦下 | 判定能正常发起；两种情况都返回失败和具体原因，当前点击不记成功，后续步骤不执行；单测验证消息 id 有界且唯一。 |
| 假连接的 Mock 列表返回 404，再运行本地集的选择与录制用例 | 先明确复现连接污染的 404；辅助函数隔离连接后仍可建集、选集和记录，清理后恢复原连接。 |
| 授权站点无任务、没有 omem 连接时发 PUT；首次 hook-state 返回失败后再保存 | 后台只按本地租约返回当前 documentId 的无任务状态；再次保存重新握手并直接发送，不调用 judge。状态为默认的 inactive，或响应缺少 documentId 时，仍不放行。 |
| 后台完全不回话，再恢复后台后重试保存；诊断开关关闭时读取报错 | 七秒后请求失败，提示“omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面”；下一笔写请求重新握手。诊断仍显示状态查询、缺文档编号、启动确认或超时阶段，不依赖 console 开关。 |
| Service Worker 重启后恢复原文档；BFCache 返回旧页面 | 重启按 session 的旧租约标签页通知重新握手，未完成的旧请求撤销，后续手动请求可发送；BFCache 恢复清掉旧文档确认并重查，旧响应迟到也不会让旧许可重新生效。 |
| 无任务时本人提交；任务内分别返回 allow、deny、pending 后批准、超时、服务断线 | 无任务不调用 judge；allow 才发送。拒绝、超时和失联不发送；审批超时用例先等该任务的 pending 事件，再由假服务令审批过期，不用 1.5 秒任务期限猜时机。批准需带原 askId 复判。fetch、XHR、原生表单及 browser_fetch 使用同一入口。 |
| 页面出现密码框或跳转到名单外登录主机，处理后发 resume；等待步骤中发 pause / resume / stop；发送取消包 | 密码框高亮并切前台；名单外登录导航先阻止再交给本人。本人的登录处理不受任务拦截；继续后从当前步接着做；暂停等候，停下和取消不执行后续步骤。 |
| 只执行单步保存，不写请求预期；fetch / XHR 获批后使用 4 秒延迟的透传后改 | 网站实际收到保存，页面收到修改后的响应，原任务结果晚于网站收件且为成功。 |
| 获批 keepalive 保存实际发出后、响应头返回前立即跳回同源列表 | 网站已收件；按原文档和网络编号核对 200，任务继续读取列表，响应附原请求的 webRequest 状态。旧页先抛 fetch 错误不导致提前结束等待。 |
| 两笔同址 GraphQL POST 在实际发送前都获批，订单透传后改延迟 1.8 秒、备注延迟 6 秒；订单收件后换页 | 仅网站收到订单；订单核对 200，备注报告未发出。响应分别为 webRequest / response 和 gate / not_sent，后续步骤停止。同址两笔都进入原生入口却无法归属时报告发送状态未核对，单测不把一次发送当两笔。 |
| 同一保存换文档，但响应头晚于文档离开后 2.5 秒 | 及时返回“已发出、结果未知”和原请求信息，保留停止位置和原请求收件状态，当前保存步骤不记成功，不执行后续提取，不一直等到原任务超时。 |
| 两笔同址请求都已登记发送入口，首次网络事件无法唯一关联；旧页完成错误分别早于、晚于 documentLeft | 两笔都保留到核对结束，各返回 gate / unverified 与“发送状态未核对”，附原页面错误；不拿其中一笔的响应猜另一笔成功。 |
| 获批写请求命中 4 秒延迟透传，在发送前取消任务、开启 CDP 或等到任务到期，分别用 fetch 和 XHR | 六种情况均返回请求失败；延迟结束后网站收到的写请求仍为零。 |
| 任务点击保存，页面 fetch 或异步 XHR POST 的入口立即或延迟 4 秒返回站内 307 / 308；XHR 分别未命中和命中透传 Mock；任务结束后再手动发同一请求 | 每种任务请求只到获准入口一次，新地址零收件，原任务在响应头返回后交回重定向说明。无任务的 fetch / XHR 及 Mock 透传正常跟随到新地址，judge 数量不增加。 |
| 任务 XHR 分别读取文本、JSON、ArrayBuffer、Blob；设置请求头、withCredentials 并复用实例，另测 timeout 与响应头阶段 abort | 页面登录和请求头到达网站；响应头在状态 2 可读，下载经历 2 → 3 → 4，loadstart / progress / loadend 有序。响应类型正确，非文本访问 responseText 抛 InvalidStateError；超时和取消发对应事件并交回任务失败。 |
| 任务 XHR 使用 open 显式凭据、upload API、overrideMimeType、document 响应或 XML 文档正文 | 发送前明确拒绝，网站写请求零收件；不借原生 XHR 绕过重定向判定。 |
| 未授权页面只经 DevTools 补注入调用栈钩子，CDP 关闭、没有隔离桥；手动 fetch / 异步和同步 XHR POST | 三笔请求正常送达，零 judge，调用栈仍可读取；后续同文档接入任务升级为握手模式，任务写请求先 judge 再送达。无头测试用真实 panel.html，仅 inspectedWindow API 为替身；移除自动脚本模拟未授权入口。 |
| 同源 iframe 的写请求在登记判定前抛内部错误；主文档与子文档分别握手 | 当前步骤失败并保留子文档原因，网站零收件；子文档握手不解除主文档启动保护，旧文档不能替当前文档报错。 |
| 页面初始化立即 fetch POST，分别让任务状态 / Mock 配置先返回；助手导航、新开页及无任务各测一次 | 任务写请求在服务器收件前先 judge，绑定原任务和文档。无任务正常初始化，零 judge。握手超时和文档改变由单测验证不发送。 |
| 名单内 HTTP 页并列展示凭据对象、凭据数组和普通字段的 JSON 配置，含高亮子节点；短页逐段读取，并按选择器提取 | 隔离执行器输出及交回结果都无凭据子值，整个凭据值已遮盖；amount 和普通说明可读。遮盖先于分页和 2,000 字符选择器截断，原页面保持原样。`chrome/e2e/bridge-http.e2e.test.ts` 覆盖。 |
| 常规布局及嵌套 display: contents 容器中，读取高亮 JSON 凭据对象与数组内的子节点，并执行 extract；同页放普通缩进 JSON 和真正隐藏的内容，调用 browser_read 截图 | 隔离执行器与工具结果都不包含敏感子值，块内普通 amount 及普通配置选择器可读，真正隐藏的内容不进入正文。截图期间敏感子节点隐藏，普通配置与其原截图像素一致；截图后节点恢复。跨文本节点的普通敏感键值同样遮盖。`chrome/e2e/bridge-config-command.ts` 覆盖实际读取截图和选择器输出。 |
| hidden 被 CSS 覆盖、aria-hidden 仍渲染的容器下显示 JSON 凭据对象和数组；同页有普通配置，调用 browser_read 截图 | 正文仍过滤属性隐藏内容。解码工具实际返回的 PNG，凭据子值区域无文字像素，普通配置区域像素不变；截图后原节点重新可见，整页像素与截图前一致。常规和嵌套 display: contents 布局均由 `chrome/e2e/bridge-config-command.ts` 验证。 |
| 配置页的高亮 JSON 每行带可见 aria-hidden 行号，凭据对象与数组横跨多行；同页包含普通金额及属性隐藏但实际渲染的配置，调用 browser_read 读取、截图及 extract | 正文和块内选择继承完整凭据父值遮盖，普通金额可读。截图合并正文及实际渲染两路原节点遮盖范围；解码工具返回的 PNG，跨行凭据子值和属性隐藏配置的原值区域无文字像素，普通金额与普通配置像素不变，截完原节点和整页恢复。由 `chrome/e2e/bridge-http.e2e.test.ts` 的带行号用例覆盖。 |
| 写请求含敏感 URL 查询和嵌套 JSON 字段，规则分别用 `.0` 和 `[0]` 匹配被遮盖数组字段及数组元素父路径，再匹配同级普通字段；同一数组元素中同时放 `amount` 和 `amount secret`，验证普通字段放行规则；在场和离场各验证一次 | judge 不带密钥原值；被遮盖字段及元素父路径转单次审批，remember=false；批准只供原请求使用一次，另一个 requestId 无法复用；同级普通字段仍匹配规则。pending 有界 body、reason、remember，记录有 rule / skill 依据。 |
| 数组元素同时包含 `amount:5` 和字面键 `amount.secret`；普通字段规则分别用 `.0.amount` 与 `[0].amount`。再测括号、引号和转义字符的字面键，以及真正嵌套字段和旧扩展路径 | 字面键使用 JSON 引号下标，普通规则放行、零待批；实际嵌套的遮盖字段及父对象仍须单次审批。新旧上报按正文实际键边界归并；无法还原的标记保留未知状态。隔离桥和后台传递保留引号，judge 正文已遮盖，真实发送保留网站原正文。 |
| 经 saveOperationRules 保存 HTTP 请求体和工具参数的引号下标规则，重载配置后匹配含点号、括号、空格、引号、反斜杠、换行、中文或空字符串的字面键；另测 Unicode 转义和混合数字下标 | 保存及重载保留完整路径，实际 HTTP 与工具参数命中拒绝规则；非法转义、裸控制字符、未闭合引号和尾部杂字在保存校验时拒绝。回归在 test/kernel/agent/operations/operation-policy.test.ts。 |
| 保存 `$.items[0]["amount.secret"]` 等特殊字面键规则；在场、离场分别将字段遮盖后调用 judge，再批准和重复复判。另存旧点号规则并分别提交字面键与嵌套正文 | 特殊字面键返回 pending、remember=false，只放行原 requestId 一次。旧点号规则仅匹配嵌套字段，对字面键不命中；改存引号下标后按字段遮盖转审批。回归在 test/adapters/remote/browser/browser-bridge-gate.test.ts。 |
| 已遮盖的正文同时带字面键 `payment.url` 与嵌套 `payment → url`，上报 `$.payment.url`，URL 没有占位符；再提交存在多个候选且无完整路径命中的旧别名。分别交换键顺序，并在场、离场各测一次 | 完整路径优先于同名旧别名；歧义旧别名的全部候选保留未知。嵌套字段与包含它的父对象均返回 pending、remember=false，批准仅供原 requestId 使用一次。宿主回归在 `test/adapters/remote/browser/browser-bridge-gate.test.ts` 和 `test/adapters/remote/browser/browser-bridge-redact.test.ts`。保留八组数组单次审批及普通字段放行、零待批断言；原节点数、路径数与长度上限继续生效。 |
| 待审批任务期间增改删另一连接，修改当前连接显示名、默认空间或站点顺序；随后批准 | 原任务和审批保持，批准后只发一次；有效地址、令牌、用户或当前连接改变才停止任务。 |
| 同一最终提交连续执行三遍完整扩展 e2e | aff98f1c 每遍 35 文件 104 项通过，零失败、零跳过；包括带行号配置截图、Mock 创建、审批超时、observer、回放预期及连接切换。时长见 chrome/docs/changes/bridge/validation.md。 |
| 异步运行态、结果或连接条件先返回 false 后返回 true；另测持续 false | 只在实际结果为 true 后继续，持续 false 按期限失败；连接切换先等原任务运行，恢复原连接前等取消结果落盘。 |
| 领取落盘期间同时开启 CDP 并切换连接、清空名单或删除连接 | 返回明确的 CDP 拒绝，先于代次错误；关闭 CDP 后新任务可继续。 |
| 普通任务歧义或结束后查询 state，运行有发起会话 | candidates、runTitle、initiator 和 finishedAt 可读；完成及失败状态保留 30 秒，之后退出 tasks，最近记录仍保留。 |
| 页面正文写入 pwd、ticket、credential 和回跳字段，另让 browser_fetch 读取同类 JSON 字段 | 页面正文与录制共用敏感键判定，普通文字保留；两种回传均没有原敏感值，HTTP 非安全上下文 e2e 覆盖。 |
| Mock、录制、判定同时开启 | 判定允许后才进入 Mock，录制记 Mock 后的响应；拒绝没有 Mock 命中和采集。 |
| 任务点击后停掉 service worker，再发消息唤醒，并重复下发原任务 | 回报中断和已做步骤，任务不再执行；alarm 为 30 秒。 |
| poll 的任务响应发出后被对端中止，随后同浏览器重连；扩展重复收到同 id | 确认前按同 id 重发；运行中只确认领取，完成后重交原结果。侧边栏及焦点变化独立上报在场，挂着的 poll 保留。 |
| 开启 CDP，再领任务 | 明确拒绝，写请求不绕过判定。清空名单或切换连接也会取消当前任务。 |

### 固定技能步骤回放（2026-11-29）

| 操作 | 预期 |
| --- | --- |
| 扩展领到 replay 后从宿主已经切好的 steps 执行，from 为第二步 | 只执行第二步及之后的步骤，逐行返回 actionDone；startStep / totalSteps 保留完整技能位置。 |
| 回放点击成功后，预期探测的 executeScript 响应晚于单步截止；另测动作本身执行超时 | 前者返回 expectation 且 actionDone=true，后者返回 timeout 且 actionDone=false；机器负载不改变两个阶段的原因分类。 |
| 扩展回放定位不到、对上多个、预期不满足、页面报错或出现登录框 | 停止后续步骤，交回 stoppedAt、reason、遮盖后的 text；歧义候选用 locator 包装；动作已执行但预期失败时 actionDone=true。登录回放交回现场，由新任务续放。 |
| 扩展回放请求进入审批、取消或跳到名单外 | judge 带宿主 taskId / runId 和回放 progress。pending 保留原任务，批准后复判放行，拒绝则当前步骤失败。取消和名单拒绝使用 page_error，error 说明具体原因。 |
| 离场回放点击保存，带元素出现及请求 expect；默认单步 15 秒，任务期限 60 秒，进入 pending 20 秒后才批准 | 批准前任务仍为 pending，零发送、零最终结果；批准后原请求只发送一次，元素与请求预期通过，继续后续步骤并交成功。等待审批不计入单步超时，批准后重新计算预期期限；晚拒绝或任务总期限到期仍停在当前步骤。 |
| 扩展回放一半或最后一步请求收尾时回收 worker，再重新领取原任务 | 不执行已完成步骤；交回“在第 N 步之后中断”及当前现场。恢复后的结果满足宿主前缀校验，待发送的最终结果原样重传。 |
| 保存合法 steps；依次传空步骤、超过 200 步、超过 256K 字符、重复 id / 输入名 / 写接口、未知引用、无定位、无值和错误正则 | 合法文件保存；非法文件返回步骤或字段错误，不覆盖原技能。JSON Schema 与校验 schema 一致。 |
| 校验 hover、double_click、right_click、scroll、drag、upload；分别传 locator / point 双重定位、缺少 to、非法终点或 mode、空 files、11 项 files、空 ref 和 501 字 ref | 普通操作和固定步骤接受合法参数，非法参数在派发前指出字段。发布的 browser-steps.schema.json 与 `z.toJSONSchema(browserStepsSchema, { reused: "ref" })` 一致，新动作及 point、to、mode、files 均包含在生成结果中；运行 `test/adapters/remote/browser/browser-act-steps.test.ts`、`test/adapters/remote/browser/browser-bridge-tools.test.ts`、`test/adapters/remote/replay/browser-replay-steps.test.ts` 验证。 |
| 在填密码的定位、敏感输入 example、普通值或说明中写令牌和敏感字段；从受保护录制输入保存普通文字 | 拒绝密码、令牌、常见密钥形态及敏感字段值。受保护填写只能用单个 {{输入名}}，输入不保存 example。 |
| 用假扩展导入录制，再 read_recording(part=replay) 分页读 | 草稿沿用 role/name/css 和普通输入值，保护输入只留引用；列出输入和来自之前响应的参数线索，给 nextFrom 及未转换步骤。 |
| 分别导入“按钮点击 → submit → POST”“回车 → submit → POST”及只读文本框回车后人工点击提交的录制，删掉冗余步骤后保存 | 同页同框架、一秒内且 CSS 能确认同一表单时，submissions 关联直接触发 submit 的动作，移除重复 submit；回车后人工点击仍保留按钮动作。保留按钮或回车的 sourceStep 即可保留 POST；删掉实际动作或加入虚构写接口仍被拒。 |
| submit 前是另一表单、另一页、非提交按钮，或时间超限、缺少定位 | submit 列为 unconverted 并说明原因，不转成点击表单，提交请求不借用其他步骤的来源。 |
| save_skill 带 from_recording 与 browser_steps；改成录制没有的定位、步骤编号、主机或写接口，扩大路径正则，加入删除掉步骤的接口 | 合法步骤通过；虚构或扩大范围被拒，原文件保留。files 中直接给 browser/steps.json 也核对来源。 |
| 保存带 writes 的技能，同一清单再存一次，随后在卡片选择批准或暂不批准 | 技能先保存，未回答的同一清单复用卡片。只有本人能确认；批准才生成本人、browser 来源、scope.skill 的放行规则，暂不批准沿用原审批。 |
| 在本人不在场时，对已批准技能回放、browser_act、另一个技能及扩展自报技能名分别发同接口请求 | 只有对应宿主 replay 任务享有技能放行；临场或其他技能逐次审批。无 taskId、错误运行或失效任务不能借技能名授权。已有通用拒绝和在场审批保持优先。 |
| 先批准技能接口，再经现有操作规则 PUT 接口在列表末尾新增同站点通用拒绝或审批规则（action: approve、whenPresent: ask），用假扩展领取宿主回放任务后发起写请求 | 自动技能放行最后匹配，新拒绝在场、离场都返回 deny；在场审批返回 pending 和审批 ID。whenPresent: default 恢复默认在场放行。普通规则之间仍按保存顺序判定。 |
| 将同站点规则改为 log，分别带 whenPresent: ask 和 default，用假扩展在场回放；再切换为离场 | 在场放行并记录请求判定，不创建审批卡；离场仍按默认审批。宿主与扩展执行器均已接入；网页设置与侧边栏由各自交办处理。 |
| 改 writes 的 note、新增接口、移除接口；再删除步骤文件或技能 | note 不触发重问；新增只确认新接口，移除撤销其规则。删除清理技能规则和待确认卡；普通规则保留。文件编辑走同一生命周期。 |
| 暂不批准整份清单，在离场回放的逐次卡上记住一个订单路径；只改步骤说明保存，再移除对应接口或收窄到另一个订单 | 改说明保留原具体路径授权，同一订单免审批；其他订单和临场请求仍审批。移除或不再覆盖具体路径时才撤销；清单接口模式按字面核对，具体路径中的正则特殊字符正确还原。 |
| 旧设置页 PUT 整份规则，省略 scope.skill | 宿主按规则 ID 保留已有技能范围，临场请求仍逐次审批。 |
| 设置页 GET 规则后，另行删除技能、步骤文件或清空 writes，再提交省略 scope.skill 的旧整表负载 | 已撤销的宿主授权不恢复，无关普通规则正常保存。临场和原技能的离场请求仍需审批。 |
| 旧技能步骤仍发 POST，但 writes 为空；save_skill 将该接口加入清单并批准，再从更新通知选择撤回，新开同名回放 | 完整恢复旧步骤后同步清理授权，旧步骤触发的同一 POST 返回 pending 和审批 ID。撤回成功时规则已同步完成。 |
| 撤回创建的技能或步骤附件；撤回前还有待确认接口；另测恢复旧清单仍包含已批准接口，以及恢复未批准接口 | 技能或步骤消失时清理授权和待确认卡；旧清单仍有效的授权保留，新清单的过期卡取消，恢复的未批准接口重新确认。 |
| 原技能带普通 browser/steps.json 附件（如 `{}`、非 JSON 或非 UTF-8 内容）；升级为固定步骤并批准接口，再加接口留待确认，最后从通知撤回 | 原附件字节完整恢复，技能授权清理、未回答清单取消，通知报告撤回成功。恢复的普通附件不作为可回放步骤。 |
| 暂不批准已有清单或逐次记住一个未列清单的请求后，只改正文并从通知撤回 | 步骤文件不在撤回清单时，已答复的接口清单不重发，已有逐次授权原样保留，同名离场请求仍按原授权判定。 |
| browser_replay 缺必填输入、带未知输入、无效 from；再提供字符串、数值、布尔以及可选空值 | 错误在派任务前指出。合法输入按字面替换；example 不作默认值，可选缺值为空。旧扩展收到更新提示，成员无回放工具。 |
| from 指向第二步，用假扩展领取任务并逐步返回 | kind=replay，skill 在任务顶层，steps 只带后半段，startStep/totalSteps 保留全流程位置。from 包含指定步骤。 |
| 分别返回 missing、ambiguous、expectation、page_error、login、timeout；模拟动作执行后预期失败 | 结果带 stoppedAt、整份技能里的 stepNumber、宿主生成的 step 和 hint、页面 text，多个匹配带候选，可附截图。actionDone=true 时提醒核实并避免重复提交。 |
| 提交缺步、乱序的成功结果，或停止现场缺字段；再改正确重交 | result 返回 400，任务仍可正确重交。合法结果保留每步结果，超大提取字段单独截断。 |
| 未批准接口在不在场时问 judge，带原 taskId 与 progress；本人批一次后复判，执行完交 result | 先给助手 pending、askId、taskId 和停止现场；原任务、请求仍保留。复判只发原请求一次，browser_wait 领取完整结果。 |

验证：`test/adapters/remote/replay/browser-replay-steps.test.ts`、`test/adapters/remote/replay/browser-replay-rules.test.ts`、`test/adapters/remote/replay/browser-replay.test.ts` 使用假扩展及真实工具/HTTP 判定入口。原 `test/adapters/remote/browser/browser-bridge*.test.ts` 保持通过。扩展回放使用 chrome/e2e/bridge-replay.e2e.test.ts 的假服务和 bridge-real.e2e.test.ts 的真实 omem HTTP 服务验证；真实模型及日常浏览器未验。实测结果见上节的扩展验证文档。

## Chrome 扩展：默认不连 CDP 与「选择」（2026-11-10）

“这一页”的后端接口和侧边栏验收见下面的小节；诊断页和管理页见“侧边栏「诊断」页和管理页”。

先 `pnpm --filter omem-chrome run build`，在 `chrome://extensions` 加载 `chrome/dist`（已加载的点刷新）。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 14a | 打开任意网页和 DevTools，进入「omem」面板，刷新页面 | Chrome 顶部不出现“已开始调试此浏览器”；导航左下角「CDP 增强」是关的，工具条“更多”里禁用缓存和限速置灰，悬停说明原因 | e2e 覆盖（后台没有连接任何标签页）；真实 Chrome 待验 |
| 14a-1 | DevTools「网络」页依次点开 JSON 响应、原文、另一条 JSON 和纯文本响应 | JSON 默认展开成树。「看原文」只影响当前请求。普通文本直接显示，迟到的 JSON 也能自动展开 | `panel-network.e2e.test.ts` |
| 14b | 侧边栏「Mock」页给这个站点授权，选一个集、切到“列表为空”的场景，刷新页面，关掉侧边栏再刷新一次 | 两次页面拿到的都是场景里的正文；DevTools 网络页的请求行标出 Mock | `mock-ui.e2e`、`pick-and-hook.e2e`（页面钩子 fetch 与 XHR）；真实站点待验 |
| 14b-1 | 对同一集连续保存 51 版，用旧 revision 再保存，最后回退 | 旧版返回 409 和最新版本；历史只留 50 版，回退另存一版 | `mocks-store` |
| 14b-2 | 用成员身份查询匹配同一域名的不同空间，分别访问根域、子域和路径前缀 | 列表只含可读空间的场景概要；页面归属优先看已确认的设置。未知地址返回空 matches | `mocks-store`、`mocks-sites` |
| 14b-3 | 用无效引用建集；提议新建、拒绝、接受，在并发编辑后接受 | 报错定位到字段；接受前集无变化，独立条目自动重试，冲突保持待处理 | `mocks-schema`、`mocks-proposals` |
| 14b-4 | 提议绑定站点；同一成员两次发送采样，另一成员再打开同一集 | 本人确认后绑定才生效。材料二次遮盖，继续各自的会话，超限样本被拒绝 | `mocks-sites`、`mocks-assist` |
| 14b-5 | 从真实 omem 读集，切场景、套补丁、模拟慢响应及断网，提交后读详情，再临时覆盖并刷新 | fetch 和 XHR 的结果与变体一致。流程模板读到提交值，关总开关后恢复真实响应。分别在钩子和 CDP 下核对 | `mock-sets.e2e` |
| 14b-6 | 同时录制与采样，打开复现链接，页面发送项目运行时 ready | 录制的正文带 Mock 标志，样本保留真实接口。新页还原组合、地址栏移除参数，状态展示项目运行时 | `mock-sets.e2e` |
| 14b-7 | 更新后断线读集，两个编辑者基于同版保存，再试用本地集和提议接口 | 缓存按连接隔离，冲突保留草稿，旧版本可回退 | `mock-sync.e2e` |
| 14b-8 | 通过消息试用已有集和预留集的提议，切新增场景，再覆盖成新增变体，刷新并结束试用 | 列表与详情展示提议内容。两种执行路径的页面请求都随选择变化，结束后回到原响应，预留集从列表移除 | `mock-trial.e2e` |
| 14b-9 | 对带状态流转和 remember 的延迟变体分别取消 fetch、终止 XHR、触发 XHR 超时，随后正常提交 | 两条路径均收到对应的取消或超时结果。页面钩子等待异步脚本时取消，fetch 先以原原因拒绝，脚本返回后仍只有失败命中。随后成功的提交才改变流程和记值 | `mock-sets.e2e` |
| 14b-10 | 侧边栏「Mock」页：选集、切场景、点维度胶囊、开关胶囊开了再关、清掉一条临时覆盖、展开命中记录 | 每一步页面请求的结果跟着变；导航上 Mock 一个绿点；命中记录写用的变体和原因（维度、开关、临时覆盖） | `mock-ui.e2e`；真实侧边栏面板待真机 |
| 14b-9a | 保存带流程状态 label 和维度取值 loginProfile 的内容，再保存省略两项的旧内容；传空字符串或超过 200 字符的名字 | 新字段原样保留；旧内容合法；长度不符指出字段；JSON Schema 与 Zod 完全一致，现有扩展编译仍能读取变体 | `test/loops/mocks/mocks-schema.test.ts`、`test/loops/mocks/mocks-chrome-contract.test.ts` |
| 14b-10a | 同一人对同一集请求 assist，再传 fresh:true，再普通请求；另一成员也打开该集 | fresh 创建新 conversationId，后续接新对话；旧对话及消息保留，另一成员仍接自己的；最初由无集对话创建的集也按此执行 | `test/loops/mocks/mocks-assist.test.ts`（ask 用桩） |
| 14b-10b | 原 Mock 对话里的独立工作会话交提议，随后在原对话续轮提议；读取列表、预览，再接受或拒绝 | 每处及 changed/mock-proposal 事件的 conversationId 都对应原 Mock 对话；runId 是实际提议运行，可以与 assist 的 runId 不同；无对话来源时为 null | `test/loops/mocks/mocks-proposals.test.ts`（工具接口，不启动 Agent） |
| 14b-11 | 侧边栏「Mock」页“把这一页现在的接口存成一个场景”，存进当前的集；再在底部和助手说一句，助手交回改动后点“在这个标签页试试”“存下来”；再交一份，同时别人改了同一个变体，点“存下来” | 采到的接口数写出来，集多一版且新场景被选上；发出后显示这句话和等待，改动卡有标题、依据、差异，试试以后页面数据变了，存下来集再多一版；第二份提示“集已经被别人改过”并给“重新套一次” | `mock-ui.e2e`（真实 omem，提议经 `propose_mock_change` 工具接口交，不起 Agent）；真实 Agent 待验 |
| 14b-12 | DevTools「Mock」页：从这一页的请求里加一个接口，给退款列表加一个固定返回的变体、一个透传后改的变体；路径清空后保存；改回来保存；别处先存一版后再改一处保存，点“重新套一次”再保存；历史里回到第 1 版 | 补丁右边对着真实响应显示差异；清空路径时列出“接口「退款列表」”这一处不对；保存成第 2 版；冲突后重新套，第 4 版两边的改动都在；回退成第 5 版，内容和第 1 版一样 | `panel-mock.e2e` |
| 14b-13 | 管理页「Mock 集」：导入一份场景指到不存在开关的 JSON，再导入一份正常的，导出，删除 | 坏的报出哪个场景不对、不建集；好的建成本地集（标“本机”）；导出的文件能原样再导入；删除要确认 | `mock-ui.e2e` |
| 14c | 面板左下角的「CDP 增强」打开，再关掉 | 打开时顶部出现提示条，禁用缓存和限速可用；关掉后提示条消失 | e2e 覆盖开关与断开；提示条待真机看 |
| 14d | 按 `Alt+Shift+X`，单击一个按钮，`Shift` + 单击旁边的按钮，按 `Enter` | 右侧卡片列出文本、盒子、背景样式和两者间距；右下角提示“已记下 #N” | e2e 覆盖（经后台消息启动）；快捷键待真机验 |
| 14e | 在页面的「选择」工具条上点“整页”，再按 `Alt+Shift+S` | omem 的侧边栏打开，「选择」页里整页截图完整、吸顶导航只在顶部出现一次 | e2e 覆盖截图；侧边栏打开待真机验 |
| 14f | 侧边栏「选择」页的输入框里写一句话，输入 `#` 选一条，再点另一条的“引用”，点“复制为 Markdown” | 正文里是两个引用块；粘贴出来的文字含 `[#编号 标题]` 和每条记录的页面、样式、间距；关闭侧栏再打开草稿还在 | e2e 覆盖引用与草稿保存；剪贴板待真机验 |
| 14f-1 | 浅色和深色系统下，分别在浅色、深色的网页上按 `Alt+Shift+X`，选一个元素、`Shift` 加选一个，关掉工具条上的「标注」再按 `Enter`；侧边栏「选择」页里删一条、清空 | 工具条（方式分段、标注勾选、记下 `Enter`、侧边栏、×）和底部提示在两种网页上都看得清，颜色跟着系统深浅；选中元素上方蓝色等宽标签、加选的虚线框和右上角序号、红色虚线距离；关掉标注后截图里没有高亮；删除和清空先弹确认框 | e2e `pick-and-hook`（浮层带 token、提示）通过，截图 `overlay-pick*` 核对；真实 Chrome 待验 |
| 14g | 本机运行 omem，侧边栏点「连接 omem」（打开管理页）→ omem 连接 → 本机 → 连接并登录 | 打开 omem 的确认页，显示「omem 浏览器扩展（Chrome）」和确认码，和管理页里的一致；点允许后管理页写“已连上 · 你的名字”，侧边栏显示绿点、名字和空间下拉 | e2e 覆盖（真实 omem、真实确认页）；真实 Chrome 待验 |
| 14h | 再添加一条远程地址（常驻服务器的网页地址，浏览器里已用飞书登录），然后在两条之间切换 | 确认页直接显示允许（不再要求登录）；切换后名字和空间随之变化 | 待真机 |
| 14i | 添加「配对的设备」，经过本机连接、选一台设备 | 不打开确认页；状态变绿，空间是那台设备上的 | 单元测试覆盖，待真机 |
| 14j | 引用一条元素记录写一句话，点「存为材料」，再点「问 omem」 | 存材料后「在 omem 中查看」打开的笔记里有正文、截图、元素的路径和 `data-*` 属性、精简 HTML；提问后侧栏显示助手的回答，omem 的对话里能看到截图 | e2e 覆盖（回答需要配好 Agent，测试只核对消息内容） |
| 14j-1 | 侧边栏提问，收到超过 600 字的回答，再追问、关闭和重开侧栏 | 能看完整回答和原提问，追问留在同一对话，只发送新文字。顶部可重开最近的对话。换账号后旧消息和草稿清空 | `diagnostic-panel.e2e.test.ts`、`use-conversation.test.ts` |
| 14k | 点工具栏的 omem 图标，点顶部的「打开侧边栏」；切到「录制」，关掉侧边栏，按 `Alt+Shift+S` 再打开 | 侧边栏标题是 omem，导航有「选择」「录制」，「选择」旁显示记下的条数；再打开时停在「录制」；正在录制时打开先显示「录制」 | e2e 覆盖（上次停的页）；popup 按钮和快捷键待真机验 |
| 14l | 侧边栏停在「录制」时，在页面上选一个元素按 `Enter`，点提示里的「去侧边栏看」（或工具条上的「侧边栏」） | 侧边栏打开（或已开着）并切到「选择」页，刚记下的那条在列表里 | e2e 覆盖切页（往 session 写要求的页面）；从页面按钮真正打开要用户手势，待真机验 |
| 14m | 已授权测试页打开 console 采集，触发一条 console.error、一次未捕获异常和一个 404，然后通过扩展消息取摘要与快照 | 两条报错、一条失败请求，含同源出错行、截图和存储键名。页面自身仍照常打印 | `diagnostic.e2e.test.ts` |
| 14n | 等请求写入 session，停止 worker，再用快照消息唤醒。跨源跳转或关页 | 唤醒后能看原请求，跨源或关页后清除。保留最近 100 条，兼容原来的失败列表 | 浏览器和单元测试 |
| 14o-1 | 选择记录带页面用户名密码和 token 查询参数，分别发送为提问、材料和演示 | 来源地址先遮盖，页面路径和业务参数保留；元素正文、属性和 HTML 按原选择内容发送，材料的页面链接仍可用 | `use-clip-send.test.ts`、`omem-send.test.ts` 与 `omem-send.e2e.test.ts` |
| 14o | 将诊断作为提问、材料、演示笔记提交，含敏感查询参数、头、正文和超长片段 | 三种去向均遮盖，兼容旧版失败列表。超限先去片段、再缩请求详情，最后省略旧 console | `test/context/sources/clips.test.ts` |
| 14p | 在一个有报错、存过登录态档案的网页上点扩展图标 | popup 宽 360、没有横向滚动；头部写连上了哪个 omem；“这一页”下有“N 条报错”（点了打开侧边栏）；侧边栏查过这一页时有“omem 里有 N 项”；没有任何编辑表单 | `shots.mjs` 截图和溢出检查；角标点开侧边栏的「诊断」页要等诊断页合入，真实弹窗待真机 |
| 14q | popup 的 Mock 一行：这一页没有集时看一眼；选了集以后从场景下拉切到另一个场景，再关掉总开关、打开 | 没有集时写“这一页没有 Mock 集”并给“去侧边栏”；切场景后页面请求换成那个场景的数据；关掉时提示“已暂停”、请求发到真实接口，打开后回到所选场景 | `popup.e2e.test.ts` |
| 14r | popup 的登录态下拉切到另一份档案，再点「刷新这个标签页」 | 后台应用成功后才显示“已经打开的页面要刷新才会显示这个账号”；刷新后页面是新账号 | `popup.e2e.test.ts` 覆盖切换和提示；刷新后的账号见 14m |
| 14s | DevTools 的 omem 面板依次点网络、Mock、登录态、设备模拟、资源搜索；把 DevTools 拖窄到 560 宽 | 左栏导航，五页都能打开；五页都没有原生下拉和勾选框；窄时导航只剩图标，页面不横向溢出 | `popup.e2e.test.ts`（原生控件）、`device-simulator.e2e.test.ts`（560 宽）、`shots.mjs`；真实 DevTools 窗口待真机 |
| 14t | 登录态页点「把现在的登录存成一份」，改名字、在「用在」里加一个认不出的站点和两个正常的、勾上存储、选“先清空再覆盖”，重开面板；再删除这份（先取消一次） | 新建的档案站点是被检查的页面；认不出的站点不加并提示；重开后都还在；删除要确认，取消时不删 | `panel-user-state.e2e.test.ts` |

### 用户状态（2026-11-29）

运行 `pnpm --filter omem-chrome run test:e2e e2e/user-state-login.e2e.test.ts e2e/user-state-assistant.e2e.test.ts e2e/panel-user-state.e2e.test.ts e2e/popup.e2e.test.ts`（档案的编辑在 DevTools 的「登录态」页，popup 只切换。`user-state-login.e2e.test.ts` 里的 `runLoginScenario("assistant")` 在本地登录站连一个假 omem：派任务看键名、保存设定、存下 A 的登录，换成 B 后切回 A，刷新后身份探针读到 A；`test/adapters/remote/browser/browser-bridge-login.test.ts` 用假扩展覆盖三个工具的能力检查、提议的批准与拒绝、存切的在场/规则判定与审计）。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 14m | 登录 A，捕获到停用档案；退出并登录 B，再捕获。往返应用两份档案，每次刷新 | 页面与服务端的账号一致；令牌和标签页标记跟着切换。清空模式删掉多余 Cookie 和键，只覆盖模式保留它们 | Chromium 本地登录 e2e 通过 |
| 14n | 再开一个匹配标签页、不同主机的标签页、同主机不同端口的标签页，应用档案 | 两个匹配页各还原自己的会话标记，同源 iframe 读取相同的值；其他主机不受影响。同主机不同端口共享 Cookie，Web Storage 保持隔离 | Chromium 本地登录 e2e 通过 |
| 14o | 停用档案后登录另一账号，再启用并关闭、重开浏览器 | 停用时保留应用后的数据且不回写档案。重开后仍显示已启用，新开匹配页加载后继续监听 Storage | Chromium 本地登录 e2e 通过 |
| 14o-1 | 假 omem 派 `login-state` 的 inspect 任务；再派 configure（本人已确认过）、capture；换成 B 登录后派 apply；最后再 inspect 一次 | 看只返回档案、Cookie 和存储的键名与长度、探针的账号名，不含任何值；保存后档案只存列出的键；切换后被操作的页自己刷新成 A，别的匹配页不动；探针交回 A | `user-state-login.e2e.test.ts`（`assistant` 场景，Chromium 148）、`test/adapters/remote/browser/browser-bridge-login.test.ts` |
| 14o-1a | 登录态存、切、停用判定的页面地址带 token 查询参数和非路由片段 | 交给 omem 的地址已遮盖敏感参数、去掉片段，业务路径和参数保留；摘要不含值 | `chrome/src/background/user-state/login-state-task.test.ts` |
| 14o-1b | 向 `/api/browser/bridge/judge` 提交不能解析的地址或非法登录态操作 URL | 返回 400，不抛 URL 构造异常或返回 500 | `test/adapters/remote/browser/browser-bridge-login.test.ts` |
| 14o-2 | 用过期能力声明的扩展调三个工具；提议的卡不批准、超时；不在场存和切；给该站点写一条匹配 `^/login-state/(capture|apply|disable)$` 的拒绝规则 | 旧扩展得到“不支持登录态通道”且不派任务；提议拒绝或超时返回“本人没同意”，不保存；不在场出审批卡、批准后按原摘要重判并带回结果；规则拒绝时不执行；每次任务与判定有审计，审计里没有值 | `test/adapters/remote/browser/browser-bridge-login.test.ts` |
| 14o-3 | DevTools 登录态页（检查的是登录站的标签页）：点「只存选中的几项」勾一个 Cookie、一个 localStorage、一个 sessionStorage 键保存；在 Cookie 一组回车加一个键名；把页面从助手站点名单里拿掉再点「从这一页改选」；身份探针先填别的主机、再填同源接口和不带 `$.` 的字段，点「试一下」，再点「保存」；把字段路径改成 `$["account"]` 不保存，点「试一下」后刷新面板；「用现在的登录更新」；换成 B 登录后在面板上应用这份档案，点「刷新当前页」 | 勾选框只列键名和长度，不出现值；保存后档案的 `keep` 是勾的那几项，已存的其他值被删；加的键名立刻存进 `keep`；名单里没有这个站点时说“当前页面读不到”并列档案里已有的键；不同源时在表单旁说要同源，不发消息；按钮始终写「试一下」，同源的试一下显示“取到了：A”和“还没保存”，档案里仍没有探针；保存后存下的路径补成 `$.account`；改了路径没保存时试一下照样取到 A，刷新后表单和档案里都还是 `$.account`；存下的 Cookie 只有清单里的；应用后列表上方出“已切到「测试账号 A」，已打开的页面刷新后生效”，列表上写“在用 · 现在是 A”，页面上仍是 B，点刷新后是 A，提示收起；停用按钮下有一句说明 | `user-state-panel-settings.e2e.test.ts`（`runLoginScenario("panel")`）、`chrome/src/panel/login-settings-view.test.ts` |
| 14o-3a | configure 只给 identity、给相同类别的另一份 keep、清掉某类后重新加入、keep:null 改回整份 | 只改探针保留清单、快照和手动接管项；给清单当场删未列出的值；类别有键/无键翻转才联动；改回整份不恢复已删值。两处旧本地保存调用发 configure，助手仍必带 keep | `user-state-assistant.test.ts`、`use-user-state-context.test.ts` |
| 14o-3b | identity 消息带未保存的同源 GET 草稿；再试其他源、其他端口、非法字段、POST、敏感参数、名单外和无痕页 | 合法草稿只交回限长 label，档案不变；非法草稿在取值前拒绝；不带草稿沿用已存探针。组件改为只试不存待接 | `user-state-assistant.test.ts`、`use-user-state-context.test.ts`、`user-state-panel-settings.e2e.test.ts` 的真实后台草稿检查 |
| 14o-3c | 假通道 poll 响应未确认，再 poll；ack 后再 poll；XHR 已发送后不结束响应 | 未确认任务重发，已确认任务不重复发；结果和审批按原 taskId 等待；XHR 收到一次请求、派发 timeout 并交回任务失败，三个完整 e2e 连跑中 bridge 和 bridge-xhr 均通过 | `test/adapters/remote/browser/browser-bridge-fixture.test.ts`、`bridge.e2e.test.ts`、`bridge-xhr.e2e.test.ts` |
| 14o-3d | 刚结束的任务卡还在时运行操作截图，停下当前第 4 步任务后派不在场的任务 | 停下按钮按 taskId 找当前卡，收到结果后下一任务进入 pending；假服务确认领取并清理完成任务的待批；只等活动任务结束 | `test/adapters/remote/browser/browser-shots-act.test.ts`、`chrome/scripts/shots-act.mjs` |
| 14o-4 | 侧边栏「操作」页：助手不在场时切档案，同时 omem 上有一张“提议一份登录态设定”的卡 | 任务卡标题是宿主给的“切到登录态档案「…」”；切换的待批卡写动作、档案名字（不是 id）、站点和“你不在场时要你批准”；提议的卡列出档案、站点、三类键名、认账号的接口和字段、助手的理由，按钮是「存成这份设定」「不用」，没有“以后不再问”；320 宽不溢出 | `chrome/src/sidepanel/act/login-pending.test.ts`、`shots-act.mjs` 的 `side-act-*-login-state` |

### 观察页面上的一块：omem 登记与规则（2026-11-29）

用 `test/adapters/remote/browser/browser-watches.test.ts` 验证六个接口，模型判断和助手运行用桩，不启动真实 Agent 或浏览器。

| 操作 | 预期 | 状态 |
| --- | --- | --- |
| 登记任务，再用相同 id 改条件；读取带密钥、追踪参数的地址 | 同一任务、同一规则；默认个人空间，重登记保留原空间；地址遮盖后比较，基线仅返回前 200 字符 | HTTP 测试覆盖 |
| 登记 50 条后再建；更新已有任务，删除后再建 | 超限 400 和一句提示；更新仍可用，删除释放名额 | HTTP 测试覆盖 |
| 改标签、条件、间隔、关闭方式和暂停；删除任务 | 条件和标签同步规则说明，保留本人改的动作、模型和启停；删除连同规则 | HTTP 测试覆盖 |
| 上报变化，模型分别返回命中、不命中 | 两种情况都更新完整基线和变化时间、发布完整事件；仅命中时通知本人，通知含页面与新内容且截短；模型收到全文末尾；`lastResult` 对应接收事件，带命中、理由、通知/助手结果和 UTC 时间，完成后发 `changed/browser-watch` | HTTP 测试覆盖 |
| 将动作改成交给助手，保留一条排队运行，再上传不同的近 8000 字符新旧文字；分别验证合并回复和分别回复 | 只保留一条排队运行，助手启动时收到第二次新旧正文末尾和原文换行；展示摘要仍最多 600 字符 | HTTP 与运行桩测试覆盖 |
| 第一条变化的助手已运行，再上传两次不同的长文字，当前轮调用工具接收追加 | 后两次变化共用一条排队运行，追加给助手的新旧正文完整，含第二次、第三次正文末尾；排队运行取消，追加只交一次 | HTTP 与运行桩测试覆盖 |
| 同任务、同新文字在十分钟内重报，再换文字、跨十分钟 | 同样新文字只交一次；不同文字和超时继续交；大小写不同的任务 id 不串规则 | 单元及 HTTP 测试覆盖 |
| 规则页停用、删除规则后上报变化，再重新登记任务 | 显示规则已停，变化照发、基线照更新，`lastResult.status=no_rule` 且理由为“没有规则处理”，发结果刷新事件，无关联规则通知；不会自动启用或重建；恢复启用后显示检查状态 | HTTP 测试覆盖 |
| 模型判断挂起时上报新变化；先完成第二次判断，再返回第一次结果；判断理由超过 300 字符且含换行 | `changed` 立即返回，处理中 `lastResult=null`；只保留第二次变化的结果；理由单行且最多 300 字符 | HTTP 与模型桩测试覆盖 |
| 分别上报 ok、missing、invalid，再补更早的心跳 | 状态与 UTC 时间保存；invalid 表示扩展连续三次失效；旧心跳不覆盖新状态 | HTTP 测试覆盖 |
| 成员调读、登记、改、删、心跳、变化接口；字段超长、非法协议、错误时间或地址 | 成员 403；非法字段 400，不留下任务或规则；不存在任务 404 | HTTP 测试覆盖 |
### 观察页面上的一块：Chrome 扩展后台（2026-11-29）

用 `pnpm --filter omem-chrome run test:e2e e2e/watch.e2e.test.ts` 启动无头 Chromium。驱动用「立刻查一次」消息推进，测试页和 omem 接口由本地假服务提供。

| 操作 | 预期 |
| --- | --- |
| 基线和新旧文字带 URL 密钥查询、Bearer、password/token 键值及完整 JSON 凭据 | 登记、变化上报和旧任务补登记均先遮盖；普通状态文字、页面路径与业务参数保留 |
| 基线及新旧文字各 8000 字符，末尾带短值 `token=x`；只改密钥值，断线后恢复上报 | 登记和变化补发成功，遮盖后的每份发送副本最多 8000 字符；本地基线、指纹和待发变化保留原文，相同原文不重复报（`watch-omem.test.ts`） |
| 只改变 token 值，断线再恢复上报，随后用相同原文再查 | 原文指纹检测变化，本地基线和待发文字保持原样；遮盖后的新旧文本即使相同仍上报一次，恢复补发后相同原文不重复报 |
| 用页面元素的「选择」上下文登记；只改时间，再改状态正文 | 登记成功后任务可查询和高亮；只改时间无变化报告；正文变化上报期望的新旧文字 |
| 关掉页面，分别按后台打开、跳过检查 | 后台开页等目标加载，读到变化后关闭；跳过时没有页面请求 |
| 停掉 worker 后发「立刻查一次」 | worker 恢复，原任务继续比对和上报 |
| 删除元素后检查三次，再检查一次 | 连续计数到三后显示失效，只上报一次 `invalid`，后续不再读页 |

`chrome/src/background/watch/watch-service.test.ts` 用虚拟时间推进闹钟。19 项五分钟任务持续占满读页名额时，验证连接恢复后的六轮内会补发失效状态或暂停任务的待发变化。每轮只读三项，暂停和失效任务均不读页。

单元测试也覆盖没权限、跳过和核对。实际侧边栏和真实 omem 联调随界面接入验收。

### 观察页面上的一块：Chrome 扩展界面（2026-11-29）

用 `node chrome/scripts/run-e2e.mjs e2e/watch-ui.e2e.test.ts` 启动无头 Chromium，侧边栏当成普通标签页打开，omem 是本地假服务（观察的六个接口和侧边栏会问的几个），测试页 `e2e/watch-ui-fixture.html` 的那一块由假服务控制文字和 id。

| 操作 | 预期 |
| --- | --- |
| 侧边栏切到「观察」 | 空的样子：一句说明和「去选一块」 |
| 在页面上进入「选择」，选中一个数，点「观察这里」，不写条件就点「观察」 | 就地出表单，标签按元素名字填好；提示要写一句条件 |
| 点例子“数量变成 0”，间隔选 5 分钟，改标签，点「观察」 | omem 收到登记（条件、间隔、没开着时、标签都对）；右下角“已经开始观察 · 去侧边栏看” |
| 回到侧边栏 | “这一页上的”一条；导航上一个蓝点；「这一页」那一行有“1 观察” |
| 页面上看 | 那一块有虚线框和胶囊（写标签）；在「选择」里记下别的元素时，标记的宿主被设成截图时全藏 |
| 页面那一块从 6 变成 0，侧边栏点刷新 | 卡片上“变了”，展开对比里有删掉的 6 和加上的 0；omem 收到一次变化 |
| 暂停，再继续；改条件保存 | 卡片变灰、omem 里暂停；继续后恢复正常；omem 里条件换了 |
| 打开 popup（当前标签页指到测试页） | “观察 1” |
| 那一块从页面上没了，侧边栏点三次刷新 | 卡片变成失效的虚线框；导航上提醒色的 1 |
| 页面改版（新 id），点「重新选一块」，在页面上选新的那一块，点「换成这一块」 | 提示已经换好；卡片恢复正常；omem 里的定位换成新的 |
| 关掉侧边栏 | 页面上的标记撤掉 |
| 管理页打开“侧边栏关着时也显示观察的标记”，刷新页面 | 标记又画上 |
| 侧边栏里删除，确认框点删除 | 回到空的样子；omem 里任务删掉 |

`chrome/src/background/watch/watch-service.test.ts` 覆盖页面发来的消息：打开表单前按顺序只报第一个挡路原因、文字太少和全是时间的提醒、从页面建任务时地址取自发消息的标签页、重新选一块换定位并补报 `ok`、别的页面不认。没用真实 omem 联调（建任务后规则页里那条启用的规则、变化真的交给规则），真实 Chrome 的侧边栏面板里没看过。

### 观察：变了以后怎样、别的浏览器建的任务（2026-11-30）

用 `node chrome/scripts/run-e2e.mjs e2e/watch-result.e2e.test.ts`：同一个假 omem，加上事件流（`/api/events`）和「这一页」的观察组；本地一条已登记的任务，omem 上另有一条别的浏览器建的（同一页上的另一块）。

| 操作 | 预期 |
| --- | --- |
| 打开侧边栏「观察」 | “这一页上的”两条；别处那条标“另一台浏览器上建的”，带“09:15 变了 · 没命中：〈理由〉”；底下一句“另有 1 个是另一台浏览器上建的” |
| 点开「这一页」 | 观察组里别处那条写条件，下面一行“另一台浏览器上建的” |
| 页面那一块变了，点刷新 | 卡片上“变了 · 还在判断” |
| omem 写好结果（命中、已通知），发 `browser-watch` 事件 | 不用刷新，那一行换成“命中，已通知你” |
| 再来一次没命中（带理由），展开对比 | “没命中：〈理由〉”，展开后有“omem 的判断：〈理由〉” |
| 规则停了，结果是 `no_rule` | “没有规则处理（规则已停）” |
| 别处那条点「也在这台浏览器上观察」 | 本地多了这一条（同一个 id），omem 收到重新登记（基线是页面上那一块的文字）和一次 `ok`；“另一台浏览器上建的”标记没了 |

`watch-service.test.ts` 另覆盖：上报变化记下事件 id、新变化清掉旧结果、`sync` 读回 `lastResult`、别处的任务只给当前连接、接手时读不到那一块报“重新选一块”、对还没接手的任务「重新选一块」就是用新定位接手。没验：真实 omem 的规则跑完发事件、两台真实浏览器之间接手。

### Mock 助手的当前浏览器（2026-12-01）

用 `test/loops/mocks/mocks-assist.test.ts`、`test/adapters/remote/browser/browser-bridge-tools.test.ts` 验证，问答入口用桩，工具调用经假扩展通道。

| 操作 | 预期 |
| --- | --- |
| 本人 assist 带已登记在线浏览器 id | 消息 `meta.browser` 带 id、已遮盖页面地址和标题；默认 `browser_tabs` 只读这台，显式参数可换浏览器 |
| 只带浏览器，不给标签页 | 不猜标签页；读取前提示用 `browser_tabs` 选择 |
| 未知 id，或成员带本人的 id | 正常返回对话和运行 id，另有 `browserIgnored`；不向运行传浏览器 |
| id 非字符串或超过 128 字符 | 400，未创建材料或启动问答 |

### Mock 集当前对话的只读接口（2026-12-01）

用 `test/loops/mocks/mocks-conversation.test.ts` 和 `test/loops/mocks/mocks-assist.test.ts` 验证；问答用桩写消息，不启动 Agent。

| 操作 | 预期 |
| --- | --- |
| 尚未发问时读取已保存集的 conversation 或不传本地对话 id | 返回 null 和两个空数组，不创建会话、材料或运行 |
| 两个成员在同一个集发问，分别交提议，再用 fresh 新开 | 各自只读当前对话、原话、助手回答和本段待处理提议；fresh 后是新的，旧对话保留 |
| 无集 assist 后用返回 conversationId 查询，再接受新集提议 | 可读本地对话；新集按 id 读取同一对话，已处理的提议不返回 |
| 对话包含超过 50 条正文、密集内部记录、唤醒、过程消息和其他用户的输入 | 只返回最近 50 条本人和助手的话，内部消息不占名额，按时间升序；每条最多 16000 单位；有 runId 才附上 |
| 用本地查询读取别人的、其他渠道、其他空间或归档的对话 | 返回空；不可访问或删除的集返回 404；超长/多余查询参数 400 |
| 本地对话包含其他空间提议和超过 100 条可见提议 | 只返回可读空间的最多 100 条，按对话索引取，概要形状同现有列表 |

### Mock：新对话、按对话认提议、状态名字和维度的登录态（2026-11-30）

`node chrome/scripts/run-e2e.mjs e2e/mock-ui.e2e.test.ts e2e/panel-mock.e2e.test.ts`，侧边栏这条连真实 omem，假 ACP 在运行里按 `FAKE_MOCK_PROPOSE` 排好的参数调 `propose_mock_change`（提议带这段对话的 id）。

| 操作 | 预期 |
| --- | --- |
| 和助手说一句，助手这一轮没交改动 | 显示这句话和“助手在看…”，跑完说一句“没有交回改动” |
| 再说一句，助手在运行里交一份提议 | 出一张改动卡，只出现一次 |
| 用本人令牌直接调 `propose_mock_change`（没有对话来源） | 侧边栏不显示 |
| 点「新对话」 | 卡片和记录清掉，输入框上方“下一句会开一个新对话”；点「撤销」卡片回来 |
| 再点「新对话」，说一句 | 提示消失；omem 里 `mock-assist` 的对话多一段 |
| 刷新侧边栏 | 旧对话里等着的提议和别人交的都不显示 |
| DevTools 流程里给状态填名字、维度表最后一行给取值选登录态档案，保存 | 集里状态有 `label`、取值有 `loginProfile`；侧边栏流程小段写名字，切到这个取值时一行“要用登录态「…」 · 〈维度〉「〈取值〉」”和「切过去」 |

没验：「切过去」以后页面上的账号真的换了；真实 Agent 交提议。

### 扩展：Mock 对话从 omem 读、带上这台浏览器，按 omem 的定位标出观察的一块（2026-12-02）

`node chrome/scripts/run-e2e.mjs e2e/mock-history.e2e.test.ts e2e/watch-result.e2e.test.ts`，两条都连假 omem。Mock 那条的假服务有一个集、assist（记下请求体，写本人的话和助手的回答，发 `conversation` 和 `run` 事件）、`GET /api/mocks/:id/conversation`（可以让它返回 503）和助手通道的几个接口；第二个资料目录用 Playwright 另起一个干净的持久上下文，加载同一份构建。

| 操作 | 预期 |
| --- | --- |
| 允许助手使用的站点里有这一页，在 Mock 页说一句 | assist 的请求体带 `browser`（通道登记的 id）；助手的回答从 omem 读回来，显示在对话区左边 |
| omem 对这台浏览器回 `browserIgnored`，再说一句 | 照常发问；那句话后面一行小字“助手这次用不了这台浏览器：〈说明〉”，不弹错误 |
| 对话接口返回 503，重开侧边栏 | 显示上次的记录（本人的两句话和回答），顶上“离线，显示的是上次的记录” |
| 干净的资料目录（没有通道登记）连同一个 omem，打开同一个集 | 看得到前面说过的两句话和两条回答；再发问时请求体不带 `browser` |
| 在这里点「新对话」说一句，重开侧边栏 | 请求体带 `fresh: true`；只剩新的那句话和它的回答 |
| 「这一页」单子里本地和别处的观察项点「在页面上看」 | 页面上那一块滚到视野里、闪一下虚线框 |
| 「观察」页里别处建的那条（当前页就是它登记的那一页）点「在页面上标出来」 | 同上，只高亮，不接手 |
| 用不存在的定位、或 `css` 不是字符串的定位发 `omem-watch:locate` | 分别回“这一页上找不到这一块”“定位不对，没有标出来”，页面不动 |

单元测试 `mock-conversations.test.ts`（缓存的旧结构、数字键、读空不回写、只留最近 20 条消息、换一段清空、站点几段对话、接口返回校验）、`mock-history.test.ts`（先缓存后接口、离线、新对话、别处换了一段、提议只认这段的、同一张卡只留一张）、`watch-locate.test.ts`（定位的形状和限长）。`mock-ui.e2e.test.ts` 连真实 omem 照过：读回的提议和事件同时到时卡片只出现一次。没验：真实 omem 上登记、在线的浏览器发问后助手真的用这台浏览器；真实 Chrome 的侧边栏面板。

### 这一页在 omem 里有什么：接口（2026-11-29）

用 `test/adapters/remote/browser/browser-context.test.ts`、`test/adapters/remote/browser/browser-watches.test.ts` 验证 `GET` / `POST /api/browser/context`，不启动真实 Agent 或浏览器。

| 操作 | 预期 | 状态 |
| --- | --- | --- |
| 传入带追踪参数、普通片段、尾部斜杠、大写主机、密钥参数的 URL | 规范化比较；保留业务参数和前端路由，密钥值先遮盖 | 单元测试覆盖 |
| 库里有同地址、同主机的 http/https 材料和剪藏 `pageUrl` | 分成 `url-sources`、`site-sources`，互不重复；每组最多 5 条并带权限过滤后的总数 | HTTP 测试覆盖 |
| 同站点超过 5 份材料，Wiki 引用未展示的材料 | Wiki 仍出现，同一页只算一次 | HTTP 测试覆盖 |
| 成员可读空间和其他空间里都有同地址材料，另有受限材料和其他空间的 Wiki | 只显示可见材料和页面，总数不含隐藏内容 | HTTP 测试覆盖 |
| 空间开启 `larkAccess` 或材料设为 `lark-access`，成员有一天内的拒绝缓存；Wiki 仅引用被拒文档 | 同地址、同站点材料及总数均排除被拒文档，它也不引出 Wiki；空间管理者同样遵循飞书权限；本人仍可见 | HTTP 测试覆盖 |
| 同站点有允许、过期拒绝、权限未知或其他成员的拒绝缓存，以及未启用飞书权限的文档、无文档 token 的材料 | 可见性与 `sourceVisible` 一致；允许、过期及未知仍显示标题，其他成员缓存不影响当前成员；不在线请求飞书或更新缓存 | HTTP 测试覆盖 |
| 仅有通过 `meta.pageUrl` 匹配的拒绝文档及引用它的 Wiki | 同地址和同站点查询都返回 `{ groups: [] }` | HTTP 测试覆盖 |
| 传入有信息的标题和 heading；另试空标题、短标题和登录页标题 | 有信息时只查全文 page/memory，排除已展示的引用页；其余跳过相关组，不调模型或插件 | 单元及 HTTP 测试覆盖 |
| 本站点录制关联了启用、停用、草稿、已删除技能和其他人的录制 | 只列仍存在且启用的技能，名称去重；成员只查自己的录制 | HTTP 测试覆盖 |
| 空库命中；非 http(s)、缺 URL 或字段超长 | 空命中返回 `{ groups: [] }`；无效输入返回 400 | HTTP 测试覆盖 |
| 搜索耗时超过 800 ms | 相关组省略，其余组照常返回；查询不增加材料、运行或运行事件 | 单元测试覆盖 |
| 同地址登记超过五个观察任务，停用一条规则并暂停检查 | GET 与 POST 都在最后返回 watches 组，最多五条、总数完整；任务 id、已遮盖地址、登记定位、完整条件、间隔、标签、状态、暂停、上次变化和规则链接齐全，不含基线或新旧文字 | HTTP 测试覆盖 |
| 登记只含 css 的定位及 css 2000、其他字段各 300 字符的定位，再查上下文 | 原样返回定位，读取不改登记或检查状态；超长定位仍被登记接口拒绝 | HTTP 测试覆盖 |
| 成员能读观察任务所属空间，查询相同页面 | 不返回本人的任务和数量；上下文查询不调用模型 | HTTP 测试覆盖 |
| 对实际材料查询执行 `EXPLAIN QUERY PLAN` | 地址、主机和 `pageUrl` 均使用索引，Wiki 引用走 `page_cites_source`；权限缓存按 `(source_id,user_id)` 联合主键查，材料元数据和空间设置按主键关联 | 单元测试覆盖 |

2026-11-29 15:58（Asia/Shanghai），在本机真实库的一致性快照上追加本期索引，用完整 HTTP 请求和 JSON 接收测量。源库连接只读，测量时主连接启用 `query_only`，检索读进程也只读。快照包含 115,382 份材料、1,679,701 个分块、1,583 页 Wiki、2,300 条记忆。

测量以本人身份调用，省略标题，每种情况先查一次，再取 20 次热查询。没有模型或向量耗时，也不包含快照复制和迁移。

| 情况 | 热查询中位数 | 热查询 P95 | 热查询最大值 |
| --- | --- | --- | --- |
| 最近的网页材料（首批热查询，同站点 9,213 份材料） | 121.87 ms | 135.92 ms | 137.13 ms |
| 材料最多的站点（后续热查询，9,213 份材料、831 页引用 Wiki） | 77.34 ms | 78.50 ms | 88.76 ms |
| 无命中示例站点 | 4.94 ms | 5.15 ms | 5.71 ms |

首次启动读进程的请求耗时 265.34 ms，首批热查询也超过 100 ms 目标；后续热查询达到目标。启动、预热和机器负载仍会影响延迟。真实地址和标题不保存在报告中，数字见交办产物 `browser-context-latency.json`；回归结果见 `browser-context-regression.json`（11 个文件、124 个用例通过，其中接口 27 个）。

### 这一页在 omem 里有什么：侧边栏（2026-11-29）

扩展的单元测试（`chrome/src/shared/here/page-context.test.ts`、`chrome/src/shared/here/here-settings.test.ts`、`chrome/src/background/context-service.test.ts`）和 e2e（`chrome/e2e/here.e2e.test.ts`，真实扩展、假 omem）。

| 操作 | 预期 | 状态 |
| --- | --- | --- |
| 侧边栏开着、连上 omem，切到一个没同意过的站点上带 `utm_*`、`from` 和普通片段的网页（2026-12-01 起） | 「这一页」那一条换成询问“在 〈主机:端口〉 上查 omem？”和三个按钮；停够 3 秒也不查 | e2e 通过 |
| 点「这个站点可以」 | 主机记进 `omem.here.settings` 的 `allowed`；不再等 3 秒，立刻查一次，发去的地址去掉追踪参数和片段，带标题（有站点权限时带第一个 h1） | e2e 通过 |
| 同站点换一页；换到另一个站点；在那里点「所有网站都可以」；再换到第三个站点 | 同站点不再问；另一个站点再问；`allowAll` 变成 true、马上查；第三个站点不问，停够 3 秒照查 | e2e 通过 |
| 在一个站点的询问上点「这个站点不查」，再到这个站点的另一页 | 主机记进排除名单（同意名单里的同一条去掉），询问收起成只有地址的一条，不查；另一页也不再问 | e2e 通过 |
| 管理页打开“所有网站都查”，或排除一个已经同意过的站点；打开“侧边栏关着也查”时到一个没同意过的站点 | 打开后同意名单置灰、写“已对所有网站同意”；排除的站点不查；没同意过的站点侧边栏关着时不查、不标数 | 单元测试、e2e 通过 |
| 有内容时 | 顶部写“3 材料 1 Wiki 1 技能”；点开单子，不认识的组忽略，材料、Wiki、技能链到 omem 网页的 `#/sources/…`、`#/wiki/…`、`#/agents?tab=skills&name=…`；Esc 收起、焦点回到那一条 | e2e 通过 |
| 3 秒内换页、换页后回到同一页、15 分钟后再来 | 路过的页不查；15 分钟内同一规范化地址不再查；过期重查 | 单元测试、e2e 通过 |
| 非 http(s) 页面、无痕窗口、没连上 omem、侧边栏关掉 | 只显示地址，不查；侧边栏关掉后不再查 | 单元测试、e2e 通过 |
| 查询失败 | 只显示地址，不缓存，下次再查 | 单元测试覆盖 |
| 没有任何内容 | 只显示地址，不显示计数，不能点 | 组件一览截图核对 |
| 管理页排除一个站点、打开“搜索结果页不查”（默认开）后切到这两类页面 | 只显示地址，不查 | 单元测试覆盖 |
| 管理页打开“侧边栏关着也查”，关掉侧边栏，切到一个 omem 里有内容的网页停 3 秒；再关掉这一项 | 用当前选中的连接查，工具栏图标上标出数（材料、Wiki、技能的合计）；没内容的页不标；关掉后角标清掉、不再查 | 单元测试覆盖；真实 Chrome 的图标角标待验 |

### 侧边栏「诊断」页和管理页（2026-11-29）

`pnpm --filter omem-chrome run test:e2e e2e/diagnostic-panel.e2e.test.ts e2e/admin.e2e.test.ts`（真实扩展、真实 omem，需要先构建 `web/dist`）；截图 `node chrome/scripts/shots.mjs <目录> [--dark] --only=side-diag,admin`。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 14p | 侧边栏开着，在测试页上触发同一处异常三次、一个 500、一个 403、一张图 404 | 「诊断」角标从无到 8 左右，不用刷新侧边栏；列表里异常合成一条“TypeError … ×3”，点开有调用栈和标出出错行的代码 | e2e 通过 |
| 14q | 去掉 403 那条，再点“撤销”，再去掉，写一句话点「问 omem」 | 去掉后少一条、下面写“去掉了 1 条”；撤销后回来；omem 的对话里有那句话、异常、500 的请求和截图，没有 403 的请求 | e2e 通过 |
| 14q-1 | 页面用 fetch 和 XHR 请求两个返回 200 的接口，一个在正文报告失败。核对请求头、响应头、请求体和响应体后提问 | 正常请求不增加红标。对话有两条请求、业务错误和普通头，查不到凭据。大 JSON 保留摘要 | `diagnostic-panel.e2e.test.ts` |
| 14q-2 | 按地址搜索，只分析一条，取消附带头、正文和截图，存为材料 | 只发选中请求的摘要，无其他请求、报错和截图。选中记录消失时不自动改发全部 | `diagnostic-panel.e2e.test.ts`、`diagnostic-view.test.ts` |
| 14r | 切到没有请求和报错的标签页 | 列表显示“还没有请求或报错”和「再取一次」 | e2e |
| 14s | 打开一个没授权的站点，切到诊断页 | 提示授权站点并刷新，给出「授权这个站点」。没有临时访问权时提示还读不到报错 | 截图核对，授权弹窗待真机 |
| 14t | console 采集关着时看诊断页，打开开关 | 列表下面一块开关和说明；打开后管理页「诊断」的开关同时是开的 | 截图核对；同一个设置键 |
| 14u | 管理页添加两条连接，切回第一条，删掉第二条；侧边栏点连接名、点「管理连接」 | 侧边栏的连接名跟着变；删除前弹确认；「管理连接」切到管理页 | e2e 通过 |
| 14v | 管理页「允许助手使用的站点」里加 `https://shop.example.test/admin`、`*.Example.test`、`admin.example.test:8080`，移除一条 | 第一条被拒并说明“不要带协议”；其余规范成小写存进 `omem.assistant.sites`；页面写着通道的真实状态（第五批起，见 14ah） | e2e 通过 |
| 14w | 管理页打开“侧边栏关着也查”、关掉“搜索结果页不查”、排除一个站点、在“同意过的站点”加 `Shop.Example.com` 再打开“所有网站都查”、打开 console 采集和 CDP 增强 | `omem.here.settings`（含 `allowAll: true`、`allowed: ["shop.example.com"]`）、`omem.diagnostic.console`、`omem.cdpMode` 跟着变；同意名单置灰；快捷键列出两条，版本号对得上 | e2e 通过 |
| 14w1 | 管理页「添加连接」：看提交按钮上方，点「具体会发什么」，点「隐私政策」；切到“配对的设备” | 一句常驻的概括；点开后三类（连上后会自动发给这台 omem 的、你点了才发的、只留在这台浏览器里的）；末尾“点「连接并登录」表示你同意…”，配对的设备时写「添加」；链接打开文档站的 `chrome-privacy` 页（新标签页） | e2e 核对展开、三类标题和链接地址；隐私政策页还没写 |
| 14y | 诊断页包含 200 和失败请求，同标签页同源换页 | 旧请求折到“上一页的 N 条”，展开能看到两类请求。浏览器自行获取的 `/favicon.ico` 失败不入列 | e2e 和单元测试 |
| 14z | 管理页打开“侧边栏关着也查”后开始录制、再停止；popup 头部齿轮、DevTools 导航底部「管理页」、popup 的报错胶囊 | 录制中工具栏只显示 REC，停止后数字回来；两个入口都打开管理页，胶囊打开侧边栏的「诊断」页 | 角标单元测试，入口 e2e 通过；真实图标待真机 |
| 14x | 管理页 1440 和 390 宽看各分类 | 390 时分类是一行横向滚动，当前分类滚进视野；溢出检查不报 | 截图核对（`admin-*`） |

### 侧边栏「操作」页和助手操作浏览器的几处界面（2026-11-30）

`pnpm --filter omem-chrome run test:e2e e2e/act-ui.e2e.test.ts`（真实扩展和后台，omem 换成后台 e2e 的假服务；在场的“一分钟内有键鼠”和窗口焦点在 service worker 里换成可拨的值）；截图 `node chrome/scripts/shots.mjs <目录> --only=side-act,popup-act,overlay-agent`。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 14aa | 名单为空时打开侧边栏「操作」页，点「去加站点」；名单有站点、没有 omem 连接；连上 | 依次是“助手还不能操作这台浏览器”和说明、管理页落在 `#sites`；“没连上 omem”；“助手没在这个浏览器里操作”和“允许助手使用的站点 · N 个” | e2e 通过 |
| 14ab | 网页在前台、有键鼠、侧边栏开着；之后一分钟没有键鼠 | 绿底实心圆“你在场”，三条都打勾；变成虚线灰框“你不在场”，“一分钟没有键鼠操作”打叉，其余两条照旧 | e2e 通过 |
| 14ac | 派一个四步的 act，停在第 3 步 | 任务卡“助手临场操作 · 第 3 / 4 步 · 在做”，步骤是做完、做完、正在做、还没做；被操作的标签页顶上胶囊“omem 助手 正在这个标签页里操作 · 第 3 / 4 步”；导航「操作」上一个蓝点 | e2e 通过 |
| 14ad | 侧边栏点「暂停」，在页面顶上的胶囊点「继续」，再在侧边栏点「停下」 | 暂停后胶囊写“已暂停”、按钮换成「继续」；继续后任务接着做；停下后交回失败、胶囊撤掉 | e2e 通过 |
| 14ae | 不在场时让任务点一个写请求，停在「诊断」之外的页 | 别的页顶上暖色横幅“助手等你批准 1 个写请求”，导航「操作」上提醒色的 1，popup 里“等你批准 1”；点横幅切到「操作」；那一条写“POST 主机 路径”和规则名 | e2e 通过 |
| 14af | 在侧边栏批准；再来一次点拒绝；再来一次在别处（飞书卡片）先答 | 批准后请求发出、任务成功、这一条消失；拒绝后任务失败、请求没发；别处先答了这一条在一秒内消失 | e2e 通过 |
| 14ag | 页面上出现密码框时派任务，去掉密码框后点「我处理好了，继续」 | 「操作」页暖色卡“助手停在这里等你登录”，胶囊写“等你登录”；继续后任务做完 | e2e 通过 |
| 14ah | 任务进行中进入「选择」截一张；看最近的记录；管理页「允许助手使用的站点」改浏览器名字 | 截图时胶囊被藏（宿主 `data-capturing="all"`）；记录里有放行、拒绝、等批准和任务；管理页写“已登记到 omem”，站点后面“最近 N 次写请求”，改名后 omem 收到新名字的登记 | e2e 通过 |
| 14ai | 「操作」页 320 / 400 宽各状态、横幅、popup 的胶囊、页面顶部的胶囊（浅色、深色网页），浅色深色各一遍 | 和设计稿 `side-act-*`、`overlay-agent` 对得上；溢出检查不报 | 截图核对 |
| 14aj | 回放任务（`kind: replay`，带 skill、startStep、totalSteps） | 任务卡写“照技能〈名字〉回放”，步号从 startStep 起 | 单元测试（`bridge-view.test.ts`）；扩展回放任务类型待接 |
| 14ak | 派一个点击步骤，点了以后页面去名单外拉脚本、往名单外 fetch POST、发 beacon | 任务照常完成；结果的 `blocked` 列出那笔 POST 和 beacon（地址遮盖）；名单外没收到这两笔写 | e2e（`bridge.e2e.test.ts`） |
| 14al | 让助手 navigate 到名单外的站点；回答「只这一次」 | 「操作」页暖色卡“助手要打开名单外的站点”写主机和地址，胶囊写“要打开名单外的站点 …”并有「去侧边栏」；回答后接着做，管理页名单不变 | e2e；截图 `side-act-{320,400}-site` |
| 14am | 页面上点一个去名单外站点的链接；回答「加进名单」；另一次回答「不允许」 | 跳转被挡、转成同一张卡；加进名单后名单多一项、被挡的页面重新打开、任务接着做、通道重新登记但任务不停；不允许时任务以 `site` 失败，“本人没有允许 …” | e2e |
| 14ao | 打开 CDP 增强，派一个点击写请求的任务；再派一个点了会发 beacon 的任务 | 两个任务都完成；写请求只判定一次；beacon 先判定再发出（判定记录里有它） | e2e（`bridge.e2e.test.ts`） |
| 14ap | 任务做到一半开关 CDP；任务中在调试提示条上点取消 | 任务停下，分别写“CDP 开关变了”“调试连接（CDP）断开了” | 单元测试；提示条取消没在真机上点过 |
| 14an | 停在“名单外的站点”时不回答，等任务到期 | 任务失败，“等本人允许 〈主机〉 超时” | 单元测试覆盖等待和超时分支 |

## 复用已有分支的比较起点（2026-11-10）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 15a | 本地分支落后 origin 很多（几十个提交），在这个已有分支上交办 | 首轮拉取 origin 后，运行详情的 diff 统计、补丁、评审输入、“全部改动”、检查命令的 `OMEM_BASE` 只含这次交办的改动 | 测试覆盖（`test/loops/coding/code-sync.test.ts` “a reused branch far behind origin”） |
| 15b | 续轮前 origin 又有别人推送 | 续轮合并进来后比较起点随之推进，“全部改动”仍只含交办的改动；之前的检查点按当时包含的 origin 提交比较 | 测试覆盖（同上，`test/loops/coding/git/code-diff-base.test.ts`） |
| 15c | 交办的提交已推送到 origin，之后别人又推送 | 比较起点不推进，交办的改动仍显示 | 测试覆盖（`test/loops/coding/git/code-diff-base.test.ts`） |
| 15d | 升级前建的、比较起点是旧本地提交的交办，打开运行详情 | 能确定终点的那一轮（有检查或检查点）显示重算后的改动，修改项里不再列出同步进来的公共提交；不改库 | 测试覆盖；常驻服务器上待真机看一个旧交办 |
| 15e | 分支上有本人没推送的旧提交、或范围里有 origin 上已有的提交时，整段压缩 / 回到检查点 0 | 拒绝并提示按修改项回退，分支不变 | 测试覆盖（`test/loops/coding/git/code-diff-base.test.ts`） |

## 2026-11-11 这一批（都有自动测试，真机待验）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 16a | 多人登录打开，用 HTTPS 网页地址或 `omem peer open` 的 localhost 地址访问；运行页打开网页版 VS Code；重启 omem；直接打开 `/ide/`；退出登录后再打开 | 都能进，已开的标签页能重连；退出登录或成员账号返回 401 并有登录入口 | 待真机 |
| 16a1 | 对比从 HTTP 内网 IP 与 localhost 打开新版网页版 VS Code | HTTP IP 页面可载入但签名握手因缺少 `crypto.subtle` 报 `Unauthorized client refused`；localhost 完成连接。远程使用 HTTPS 或 `omem peer open`，与本人登录鉴权分开核对 | 2026-11-16 真实 Chromium、VS Code 服务端对照确认 |
| 16a2 | 飞书任务执行中重启 omem；渠道延迟连接，第一次发送再模拟失败；同时检查网页对话 | 恢复的渠道任务结束后交回文字结论；未连上和发送失败时结果持久保存，重试复用同一条会话消息，并发检查不重复投递；网页对话不外发 | 2026-11-16 `test/kernel/channels/channel-recovery.test.ts` |
| 16b | 打开分享链接看网络面板；把应用标签页切到后台 45 秒以上再切回 | 分享页没有 `/api/events`；后台的标签页断开，切回来重新连上，期间完成的回答和运行状态出现 | 待真机 |
| 16c | 配置 `"https": {"port": 4443, "selfSigned": true}` 后重启 | `https://<地址>:4443` 能打开，Protocol 为 h2；网页版 VS Code 与远程页面的 WebSocket 正常；原 http 端口照常 | 待真机 |
| 16d | 让助手回答里写 `**建议：**先…`、`**（北京时间）**的…`；问一个引用超过 12 条的问题 | 飞书里显示为加粗，看不到星号；(1)…(12) 大小一致 | 待真机 |
| 16e | 批准一次 `lark_write`；拒绝一次 | 卡片标题变为“已批准并执行”或“已拒绝”，末尾是“本人 · 时间 批准”和一句结果，原始输出在折叠的“完整输出”里，没有按钮 | 待真机 |
| 16f | 同事在群里 @ 本人，本人没看 | 运行页出现“有人找你”运行，事件里有分诊结果和材料；判定要查时起一个主助手运行，飞书收到结论、依据和建议回复；本人已读或回复则安静结束、不调模型 | 待真机 |
| 16g | 群回复设为“草稿”再试；私聊回复设为“草稿”，分别选建群和署名 | 收到可编辑卡片，点发送后机器人在对方消息的话题里回复（不在群时先被拉进群）；私聊只建一次三人群，或出现带署名的回复；审计有 `lark.mention-reply` | 待真机 |
| 16g2 | 建一条“有人 @ 我就通知我”的规则（只通知，不交给 Agent），让同事在群里 @ 本人；再建一条“@ 我 10 分钟没人回就交给助手”的规则（等待比“有人找你”的等待长）重试；打开规则页 | 第一次只收到规则的通知，“有人找你”运行安静结束，摘要写“规则「…」处理了”；第二次“有人找你”运行摘要写“规则「…」在等着处理”，不分诊；规则页列表最后一条是“没有规则处理的、找你的消息 → 有人找你”，显示开关和今天的次数，点进去到 设置 → 代你回复 → 有人找你 | 待真机 |
| 16h | 在飞书话题里发起任务并设唤醒；在私聊里回复它的一条消息；私聊里先有一条无关的会议结论 | 唤醒结果回在该话题；之后的唤醒和汇报发在私聊并引用这件事自己的消息，不引用会议结论 | 待真机 |
| 16i | 任务选型的总体偏好写明候选甲优先于乙，兜底顺序里乙在甲前；默认后端额度快用完时触发一次整理；规则指定的后端不可用时触发一次规则 | 详情有“自动选 AI：…；用不了时依次换 …”，改用甲并写“（决策模型按选型说明排的顺序）”；规则运行写“原指定的 AI（…）…，改用 …”；调了 `stay_quiet` 的运行即使后端收尾报错也是完成 | 待真机 |
| 16j | 建一条文档变化规则盯一张电子表格，条件 `change.byOwner is false`，交给 Agent、直接回复、发到一个群；别人新增一行；本人改表格；Agent 用 `lark_write` 回写 | 群里出现回复（在对应消息的话题下并 @ 修改人）；本人改或只改格式不触发；回写后触发记录里有“由规则自己的回写引起，已跳过” | 待真机 |
| 16k | 成员在自己的对话里让助手把一张图转成他自己文档里的画板；再让它改别人文档里的画板 | 自己的文档直接写入（`lark_write` 的 `whiteboard +update`，target 是文档链接），改完 `whiteboard +export` 能读回；别人的文档先给他发批准卡；命令里的画板不在 target 文档里时拒绝并说明 | `test/adapters/channels/lark/lark-cli-tools.test.ts`；待真机 |
| 16k | 在飞书群里对助手说“这个群里有人 @ 我就通知我”；规则页看列表；把一条定时规则的所属空间改到另一个空间 | 规则的条件是这个群的 chat_id；列表显示所属空间或“全局”；挂在这条规则上的工作文件跟着到了新空间 | 待真机 |
| 16l | 设置 → 安全 加一条 `acmectl`（参数 `^deploy`，需要审批）；让助手执行 `acmectl deploy x`；再在 Python 脚本里用 `subprocess` 调用 | 飞书收到审批卡片，90 秒内批准则执行；不批则以退出码 126 返回，之后批准会唤醒会话重跑；`acmectl status` 不受影响；脚本里的调用同样被拦 | Linux 待跑，真机待验 |
| 16m | `diag` 看 `eventLoop`；检索进程空闲退出后再检索；改一个材料后检索 | 有 delay、stalls、slowestSync；`vector.load` 在有快照时是秒级；改动立刻反映，没有整份重读 | 待真机 |
| 16n | 一次按修改项推进的交办出现“修过的地方又修” | 评审负责人的材料里写出是哪几项在修过的地方又修；宿主不再强制加精简（2026-12-14），加不加由负责人定，理由写在计划里 | 测试覆盖 |
| 16o | 对主助手说“把 <同事姓名> 和 <同事邮箱> 拉进 <两个群>”；批准；再发一次同样的请求 | 本人和机器人的私聊里出现一张审批卡片，列出两个群名、每个人的姓名（邮箱）和原因；同名时助手先给候选让本人挑。批准后两个群里出现这些人，卡片和回复逐群写出拉进、等群主审批、无效的人；`audit_events` 每群一条 `lark.invite`；同样的请求在等批准时不出第二张卡片 | 测试覆盖（假 lark-cli）；真机待验 |
| 16o2 | 成员在群里 @ 机器人说“拉我进 <另一个群>”；本人批准。再在当前群里让机器人“把 <同事> 拉进来” | 本人私聊里出现审批卡片，写明是哪位成员要拉；成员点不了批准；批准后机器人在那个群里就由机器人拉，不在的用本人身份拉，成员那边的回复说的是“在等本人批准”而不是让他去找本人。拉进当前群的不出卡片，群里显示机器人邀请；群里只许群主和管理员拉人时改出审批卡片 | 测试覆盖（假客户端）；真机待验 |
| 16o3 | 对主助手说“拉个群，和 <同事 A>、<同事 B> 聊一下 <某事>”；成员在和机器人的私聊里说同样的话；再让一条规则里的助手建群 | 前两次不出卡片：飞书里出现一个由机器人建的新群，群主是提出的人（成员建的群里没有本人），两位同事在群里，机器人是管理员并先发一条说明；回复写明群名和拉了谁。规则那次先发卡片给提出的人，批准后才建。`audit_events` 每次一条 `lark.chat-create`。机器人缺 `im:chat:create` 时报错并说明去 设置 → 渠道 补权限 | 测试覆盖（假客户端）；真机待验 |
| 16p | 说“把 omem 的机器人拉进 <群>”；设置 → 代你回复 → 拉人进群 打开“拉机器人进群也要我批准”后，让它拉一个别的群里见过的机器人 | 前者不出卡片直接拉进，回复里说明拉了谁进哪个群；后者出审批卡片 | 测试覆盖；真机待验 |
| 16q | 交办一个要改接口分工的任务（或说“先出方案”） | 编码前出方案，交办停在“等你确认方案”，飞书卡片每个决定一行、待定问题可选；通过后同一轮接着编码，编码 Agent 的任务里有方案，修改项带 D 编号，偏差出现在方案页对应决定下；提意见后方案升到第 2 版再等确认；说“直接改”不等方案 | 测试覆盖（假 Agent）；真实模型和飞书卡片待验 |
| 16r | 把一份已收进来的技术方案文档交给助手“跟进一下”，带上仓库；文档更新后在方案页点“重新评估” | 方案页列出作者的决定（文档没写的栏目显示“方案没写”）和问题 / 风险 / 改进 / 要问作者的，助手在对话里给出摘要；重新评估后版本号加一，上一版每条意见都有状态 | 测试覆盖（假 Agent）；真实模型待验 |
| 16s | 对一条别人的分支 `review_branch`，带上 16r 的方案（或它所在的事项） | 方案正文和版本不变；每个决定下列出归属的文件和增删行数，“看 diff”只看这个决定的补丁；方案之外的文件单列；评审问题带 D 编号；负责人写了做了没有、偏差、意见现状 | 测试覆盖；真机待验 |
| 16t | 不走方案的小交办结束后打开交办视图 | “需求点”“变更”标签照旧，另有“变更说明”标签（编码 Agent 交了的话），一两个决定写行为上的变化 | 测试覆盖 |
| 16u | 用另一台设备的 Agent 交办编码（`omem tool --peer … delegate_code`），在工作区里改几个文件、提交一部分，先不 `finish`；打开这次交办的“变更”标签；在 VS Code 插件的“交办”里选它，点“修改单”标题栏的“看全部改动”和“和分支比较…” | 网页显示“这一轮还没交结果，下面是工作区现在的改动”，提交了的和没提交的（含新文件）都在，点“刷新”重新读；插件的多文件对比里是同样的文件，工作区打不开时两边从 omem 读；“和分支比较”只算提交了的 | 测试覆盖（`test/loops/coding/peer-code.test.ts`、`vscode/test`），真机待验 |
| 16v | 在 VS Code 插件里选一个有方案的交办（或对照方案的分支评审） | 侧栏出现“方案”视图：每个决定一行，有文件数和增删行、偏差、没解决的意见数；点决定打开它自己的改动，展开点文件只看这个文件，“方案之外的改动”单列；点第一行打开网页的方案页 | 测试覆盖（`vscode/test`，交办的方案），分支评审的方案真机待验 |
| 16w | 让助手盯一个机器人在的群（回复方式“直接回”），然后在群里 @ 机器人问一件事，再让同事在话题里 @ 机器人追问 | 每条 @ 只有一个运行、一条回复，回在提问的消息下面；盯群的会话里没有这两条消息；回复开头 @ 提问的人一次。本人回复同事的消息并 @ 机器人“帮他看下”时，回答里同时 @ 到那位同事 | 测试覆盖（`test/adapters/channels/lark/lark-answers.test.ts`），真机待验 |
| 16x | 入会规则打开时进一场机器人进不去的会（没开“允许智能体加入”的通话），结束；再开一场机器人旁听的会，会上有人把一件事分给你 | 第一场只有“机器人没能入会”的通知，没有会议材料和纪要；第二场会后只写落到你头上的事和助手已经做的（事项、提醒时间），没有逐项复述；巡检在你开会期间不为会上讲的内容发通知 | 测试覆盖（`test/adapters/channels/lark/meeting-rules.test.ts`），会后说明和巡检的判断真机待验 |
| 16y | 编码和功能评审默认都用同一家模型，评审轮换列表先同家后别家 | prefer 默认选第一个可用的别家模型，记录 reviews.independence；other / unknown 的默认模型不改，off 不换，本人指定和既有轮换不替换，外部评审为 null | 自动测试覆盖 |
| 16z | 没有可用的别家模型，选择“换不了就标出来” | 照常完成评审；同家项显示徽标，轮次摘要和负责人材料各列“不算独立评审”的说明，负责人看到每项实际模型 | 自动测试覆盖；网页 1440 / 390 检查 |
| 16aa | 同仓库近 30 天有历史采纳和驳回，本次已有两层、三层 follows 链 | 计划材料同时列本次和仓库历史统计，排除本次交办；深度 2 不列第三次清单，深度 3 列完整编号和标题链；复看裁决也列 | 自动测试覆盖 |
| 16ab | 编码前检查提交 reuse，包含用法和差距 | 保存、计数，编码 / 评审 / 方案任务和网页卡片都显示“可以直接用的已有实现”；省略 reuse 兼容旧简报，超过 20 项拒收 | 自动测试覆盖；网页 1440 / 390 检查 |
| 16ac | Agent 页打开一个档案，omem 工具点“按分组选择”：勾“查找与阅读材料”和“Wiki”整组，展开 Wiki 取消 `write_page`，再展开“记忆”只勾 `recall`，保存后重新打开 | 上方标签是两个“整组”（Wiki 标“排除 1 个”）和 `recall`；面板底下显示 `tools: [group:read, group:wiki, -write_page, recall]`，档案文件里也是这样；运行时有 Wiki 的读工具、没有 `write_page`，也没有 `submit_plan` 这类内置角色交结果的工具；手写一个不存在的分组保存被拒绝并列出可用分组 | `test/kernel/agent/role-tools.test.ts`；2026-11-14 本机预览 1440 / 390 |
| 16ad | 打开内置角色 wiki-planner：去掉 `move_page` 点“保存工具”；再点“恢复成角色自带的”；试着取消 `submit_plan`；打开 guest | 保存后角色仍是源码版本（没有复制成自定义），叠加里只有“去掉 move_page”，运行的工具里没有它；恢复后叠加清空；`submit_plan` 是锁住的，接口也拒绝（这个角色靠它交结果）；guest 只列出自带的只读工具，不能加减 | `test/kernel/agent/role-tools.test.ts`；2026-11-14 本机预览 |
| 16ae | 主助手（工具写的是整组）采纳一条“去掉 forget”的改进建议，再采纳一条“加上 forget”；一个没列工具的档案采纳“加上 remember” | 第一条之后工具清单多一个 `-forget`，运行里没有它；第二条之后排除去掉；没列工具的档案变成默认只读工具加 `remember`，不会只剩 `remember` | `test/kernel/agent/role-tools.test.ts` |
| 16af | 技能页对一个启用中的技能点“停用”；它带 `requires` 等其他 frontmatter；之后跑夜间复盘 | 技能变成停用（frontmatter 是 `status: draft`，页面上写“已停用”）、不在任何 Agent 的技能清单里，其余 frontmatter 原样保留并多一行 `tryout: false`；助手自己不会把它改回启用，给它提的版本在回放里赢了也不替本人采纳；再点“启用”后这行去掉 | `test/kernel/agent/role-tools.test.ts` |
| 16ai | `~/.agents/skills`、`~/.claude/skills` 里有一批同前缀的技能（有的是链接）；Agent 页 → 技能 →“Agent 自带的技能”先点“看看会收哪些”，再打开接管 | 预览列出会收的技能和每个目录会留下的入口，文件不动；接管后技能出现在库里、列表按分组显示；两个目录里只剩 `omem` 和各组的总入口（Agent 自己以 `.` 开头的目录不动），材料在 `agent-skills/backup/<时间>/`；Claude Code 新会话里技能列表只有这几项，问一个组内技能能做的事时先读总入口再读那个技能 | `test/context/skills/agent-skills.test.ts`；真实 Agent 待验 |
| 16ak | 自动整理打开，让某个工具升级装进两三个新技能（或改一个已接管技能的 description），等几分钟 | 出现一条“整理技能分组”的后台运行，新技能被放进合适的分组和用途（必要时新建分组并写说明），收到一条列出移动了什么的通知；之前在页面上“移动”过的技能和改过说明的分组保持原样；技能树和总入口随之更新 | `test/context/skills/agent-skills.test.ts`（整理角色的权限和要看的技能）；真实运行待验 |
| 16ak-1 | 手动、定时各整理一批超过 60 个的技能，再用管理员账号尝试操作 | 前两种首轮和续轮都归本机目录的主人。另一位管理员不能代为发起，也不能用自己的空间执行 |
| 16al | Agent 页 → 技能：展开左侧树的一个大组和其中一个用途，点一个技能，再点顶上的分组名；然后在分组页点“移动”换一个用途 | 树按 分组 → 用途 → 技能 展开，选中的一支高亮；技能页顶上显示所在分组和用途，点了回到分组页并停在那一节，浏览器后退同样回去；移动后技能出现在新用途下 | 截图检查（1440 / 390） |
| 16aj | 打开一个分组：写说明、给几个技能填用途、停用一个，再整组停用另一组；然后让原工具升级（重新装回同名技能）并等一次收取 | 总入口按用途分节、停用的不在其中；整组停用的总入口从目录里消失，主助手的技能目录里也没有这一组；装回的技能被收走，新版内容替换库里的，用途和停用保持；“撤销最近一次”后材料和链接回到原处、接管关闭 | `test/context/skills/agent-skills.test.ts` |
| 16ag | 同仓库两个不同交办的问题由 Agent 提炼成相同约定；同交办续轮重复提议 | 续轮不算第二次；两个根交办后默认启用，只通知一次；自动启用关闭时待启用；本人关闭后不自动重开 | `test/loops/coding/code-lessons.test.ts` |
| 16ah | 裁决一条和过去采纳问题相近的发现；另放同交办、驳回、其他仓库和超过 90 天的问题 | 材料只列符合范围的历史问题和已有约定；每问题最多两条，按仓库索引取最近 300 条；跨仓库证据和只读范围提议被拒绝 | `test/loops/coding/code-lessons.test.ts` |
| 16ah-1 | 对助手说“这种监听以后别再写了”；再说一句只改这一处的（“按钮改成蓝色”）；换成成员来说；关掉那条约定后再说一遍 | 第一句当场变成这个仓库启用的约定，来源里有原话，不发通知；第二句只改那一处；成员说的停在待启用；本人再说一遍，关闭的重新启用 | 工具一侧 `test/loops/coding/code-lessons.test.ts`；助手会不会这么写要用真实模型看 |
| 16ah-2 | 仓库已有约定时再提一条意思相同、说法不同的 | 先列出已有的不写入；填 `same_as` 后依据并到那一条，两次交办就启用，不出现两条 | `test/loops/coding/code-lessons.test.ts` |
| 16ah-3 | 评审提了一条引用 `lesson:<id>` 的 minor 问题：负责人以“写法偏好”驳回、推后，合并到另一条再驳回；变成修改项后助手放下、编码提异议 | 每一处都被拒，错误里写着约定原文；理由里写清这个编号为什么不适用才收；本人自己放下不受限制 | 同上 |
| 16ah-4 | 让助手交办一件事：一条是本人刚说的，一条是同事在群里说的，一条来自需求文档，一条是助手自己加的 | 任务里前三条在“要做到的条件”，分别写着本人的原话、“没找到”、依据；最后一条在“助手补充的条件” | `test/loops/coding/delegate-scope.test.ts` |
| 16ai | 新增行违反启用的模式约定（包括没有检查命令的仓库），旧行也有相同文字 | 只对新增行报告；glob、400 KB、二进制、5,000 行、500 字符和每约定 20 命中上限生效；同一 Check 失败并进入评审材料、运行页和失败检查修改项 | `test/loops/coding/code-lessons.test.ts`（含外部编码交回与宿主集成；ACP 用例在 Windows 跳过）；真实 Agent 待验 |
| 16aj | 仓库空间设置添加、编辑、启用、关闭、删除约定，点击证据；评审引用 lesson:id | 手动添加启用，待启用优先显示，删除经页面内确认；来源打开交办；所有启用约定交给编码和各类评审，自己仓库的引用增加命中；接口只给本人 | 自动测试覆盖；1440 / 390 界面检查 |

## 工作近况与人物卡（2026-11-11，docs/v2/context/work-state.md）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 18a | 设置 → 定时任务 → “每晚整理工作近况和人物卡”点“立即运行” | 运行页出现“整理工作近况与人物卡”；Wiki 个人空间出现 `state/work`：摘要三到六行、在推进的事每条有目标阶段下一步和引用、最近活跃、空的“本人补充”；`people/` 下有几张人物卡，每条事实带引用 | 自动测试（假 Agent），真实数据待验 |
| 18a-1 | 本机账号和成员在同一项目各建一条等待事项、一条编码交办，成员另存个人材料。分别触发巡检、夜间整理、近况和周报。把一份待运行的简报改归成员再执行 | 个人报告只带自己的事项、交办和发言，仍能读项目材料。其他人的个人材料、提醒、失败原因不进入本人的提示。归属不符时在读材料、推进游标前拒绝 | `test/kernel/identity/personal-schedules.test.ts` |
| 18b | 在网页上给 `state/work` 的“本人补充”写一条要追踪的对象（数据目录里有对应技能），再立即运行一次 | 本人补充一字不变；“要追踪的对象”一节写了照技能查到的状态和时间 | 保留部分有自动测试；技能查状态待验 |
| 18c | 没有任何新消息、事项、交办时再立即运行 | 运行记为安静，没有调用模型 | 自动测试 |
| 18c-1 | 改一件事项的截止、完成一个流程阶段，分别立即运行工作近况、简报和周报；什么都不变时再各跑一次 | 三份任务里都有这两处变化，带事项号。第二次近况不起模型，简报和周报照常写，没有变化的部分写着“没有变化，不用再查” | `test/context/work/changes.test.ts`；真实数据待验 |
| 18d | 和主助手开一个新会话问“这周我该先做什么” | 这一轮发给 Agent 的会话背景里有“本人近况”；回答按近况的几条线说 | 注入有自动测试 |
| 18e | 同事在群里 @ 本人（他有人物卡），本人不看 | “有人找你”运行的材料里有“本人近况”，“发送人”一行带他人物卡的那句话；处理时找不到人处理的事在提醒里提出拉谁 | 材料有自动测试，提出拉人待验 |
| 18f | 访客模式打开，让一个非用户在群里 @ 机器人问“小王负责什么” | 访客运行读不到 personal 空间（人物卡和近况） | 自动测试（空间与 read_page 拒绝） |
| 18h | 个人空间里同一个人有 `people/名字`、`people/名字-<id 尾>`、`people/名字-<邮箱前缀>` 几张卡时立即运行“整理工作近况和人物卡” | 运行开头一条状态写出哪几张并到了 `people/名字-<邮箱前缀>`；旧路径打开到新页；新页有“合并进来的旧卡”一节，几张卡的“本人补充”合在一处；这一轮或有新消息的那一晚整理后这一节被并进正文并删掉 | 待验 |
| 18g | 设置里关掉“把近况摘要带进……” | 巡检、分诊、对话里不再带近况；页面照常每晚整理 | 自动测试（分诊） |
| 17a | 过程消息保持默认（只在完成和卡住时发），在飞书里让助手把一件要几轮的事 `own_topic` 交给某个档案，中途不说话 | 话题里有开题消息和一张进度卡；卡片随轮次原地更新（第几轮、谁在做什么、最近一步、运行记录链接），没有每轮的协调回复和 Agent 气泡；做完时出现一条结论（完整报告折叠在下面），卡片变成“已交回”；网页工作会话里能看到每轮的报告和标着只留在这里的协调回复 | 测试覆盖（`test/context/work/agent-work-progress.test.ts`、`test/context/work/agent-work.test.ts`），真机待验 |
| 17b | 同上，中途主助手用 `ask_user` 问一件事；再在话题里回复一句补充要求；设置改成“全部发”后再来一次 | 提问那一轮的回复和卡片照常发出；回答你补充要求的那一轮照常发；“全部发”时每轮协调回复都发在话题里 | 测试覆盖；真机待验 |
| 17c | 思考气泡分别设成“只在回答我的消息时”（默认）、“全部”、“关”，各在私聊里问一个问题并触发一次多 Agent 工作 | 默认：只有回答你那条消息的一轮有气泡，交办的 Agent 和主助手看报告没有；全部：都有；关：都没有，也不出“思考气泡暂不可用”的兜底卡片，只有“处理中”表情和最后的回答 | 测试覆盖；真机待验 |
| 17d | 交办一个没有表格工具的档案去整理一张表，助手用 `extra_tools` 借给它 `lark_read`；再让助手借 `lark_write` | 第一次运行详情里这一轮的任务末尾写着借到的工具，它自己读表，不回头找助手；借 `lark_write` 被拒绝，助手改成自己写或让对方交回内容 | 测试覆盖（`test/context/work/agent-work-progress.test.ts`、`test/context/work/agent-work-lend.test.ts`），真实模型待验 |
## 会话与运行的感知（docs/v2/loops/awareness.md）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 20a | 同事在一个盯着的群里 @ 本人问一件事（“有人找你”接手），几分钟内让盯群的那一批也处理到这条消息 | 后开始的那个运行的任务里有“同时在办的相关工作”，列出另一个运行的 id、谁、在哪个群、进行中或几点结束、结论一句；两边不各答一遍 | 测试覆盖（`test/loops/chat/awareness.test.ts`），真实模型待验 |
| 20b | 让助手设一个 20 分钟后查进展的唤醒；唤醒之前，本人在那个会话里补充“已经处理好了” | 唤醒那一轮准备发的回答先不发，运行详情有“发出前复核”；它改写后再发，或调用 `stay_quiet` 什么也不发；每次运行只复核一次 | 测试覆盖，真实模型待验 |
| 20c | 同事 @ 本人后，“有人找你”的处理在查背景；本人此时在群里直接回复了那条消息 | 处理的结论不照发：要么改成“你已经回了……，还差……”，要么安静结束；飞书上不再收到重复的提醒 | 测试覆盖（假 Agent），真机待验 |
| 20d | 盯群的一批在跑（会调几个工具），本人中途在群里说了一句和这件事有关的话 | 它下一次调用工具的结果末尾附了“本人刚说了”，同一句话只附一次；之后发通知不再被拦 | 测试覆盖 |
| 20e | 在网页对话里让助手记一件事项；之后在飞书群的话题里又让它更新同一件事项；打开事项页 | 事项页有“在这些会话里进行”，列出两个会话（最近活动、最后一句话），正在为它跑的运行也列在下面；材料里多了这两个会话，可以移除；另一位成员打开看不到这一栏，`read_item` 读不到 | 测试覆盖，网页待截图核对 |
| 20f | 在 20e 的网页会话里再问这件事 | 任务里有“这件事还在这些会话里进行”，写出群话题里最近说到哪；回答结合了群里的进展 | 测试覆盖，真实模型待验 |
| 20g | 新开一个会话，提到一件已有事项的单号（如 PAY-1234）和相关的人 | 任务里有“可能是同一件事的在办事项”，列出那件事项和理由；助手确认后用 `materials_add` 关联，宿主不自动关联 | 测试覆盖，真实模型待验 |
| 20h | 巡检正在查一件事时，本人在对话里直接问同一件事 | 这一轮看到巡检那一轮；需要时 `take_over_run` 停下它，拿到它最后写的、工作文件、碰过的事项，接着答而不重查；编码交办和评审不能这样接手 | 测试覆盖，真实模型待验 |
## 经豆包发私聊（2026-11-11，docs/v2/loops/mentions.md “经豆包发送”）

编号接着这一批用 19a 起（和第五节的 19a–19p 不是同一组）。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 19a | `omem doubao status` 后 `omem doubao send-test`（或 设置 → 代你回复 → 有人找你，私聊“以你的身份回”选“经豆包发送”，点“给自己发一条测试私聊”） | 没授权、缺权限、授权过期时不发，直接说原因（缺哪几个权限、要 `omem doubao auth`）；能用时在飞书里收到自己发给自己的一条测试消息，结尾带署名；命令输出“已在私聊里核对”或说明没核对上的原因和豆包的原话；豆包的会话历史里没有留下这次会话；审计有 `lark.doubao-send.test` | 测试覆盖（假豆包接口、假 lark-cli）；真机待验：豆包能否给自己发、能否按邮箱或 user_id 找到人 |
| 19b | 私聊回复设为“草稿”、以你的身份、经豆包发送；同事私聊你一个问题，等草稿卡片，改一句后点发送 | 卡片马上变成“正在经豆包发送”；一两分钟内收到“已回复 某某”的提醒，正文是改过的内容和“已在私聊里核对”；对方私聊里出现这条带署名的消息，和卡片里的一字不差；审计 `lark.mention-reply` 里 `via` 为 `doubao`、`actor` 为 owner，记着豆包会话 id | 测试覆盖；真机待验 |
| 19c | 同上设为“自动”，分诊认为不用你拍板的私聊问题 | 处理运行的提醒里写清回了什么、经豆包发的、已核对；没有另一条“已回复”通知；分诊认为要你拍板时仍是草稿卡片 | 测试覆盖；真机待验 |
| 19d | 制造一次失败：临时在开发者后台去掉豆包权限，或让对方是豆包找不到的人 | 不算回复成功：单独收到“回复 某某 没有成功”，写着原因（豆包的回报或核对结果）和要发的全文；处理运行的提醒写“回复对方没有成功”；这次处理不会再发第二次；审计里 `ok` 为 false | 测试覆盖（失败、回答解析不出、核对不一致、读不到私聊记为未核对）；真机待验 |
| 19e | 私聊指令的“代回怎么发”选“经豆包发送”，在私聊里发 `/ai` | 对方私聊里出现带署名的回复；lark-cli 没有发消息（只读了私聊）；没核对上时你收到通知；审计有 `lark.command-reply` | 测试覆盖（假 Agent、假豆包）；真机待验 |
## 2026-11-11：过期提问、网页通知与首页样式

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 21a | 首页“等你回答”里有一个问题带很长的链接、八列的表格和一行很长的代码，分别在 1440 和 390 宽度打开首页、问答页和 `#/ui/<提问 id>` | 卡片不超出左栏，不盖住“后台运行”“最近保存”；长文字换行，表格和代码块在卡片内横向滚动；页面没有横向滚动条 | `node scripts/screens.ts` 截图看过；没有自动测试 |
| 21b | 助手问了一个问题、那一轮结束；本人在同一个会话里接着说一件别的事 | 那个问题从网页消失，飞书卡片变成“需要你回答 · 已失效”和原因，没有按钮；还在 `wait_answer` 等着的问题不受影响，由那一轮的 Agent 用 `withdraw_ask` 撤回 | 测试覆盖（`test/kernel/asks/ask-expiry.test.ts`）；飞书卡片待真机 |
| 21c | 交办里的 Agent 问了一个问题没人答，之后丢弃（或确认）这次交办；为某个事项做的运行问了问题，之后把事项标为完成 | 这些问题失效，原因分别是“发起它的交办已经结束”“它所属的事项已经关闭”；事项的通知记为已读；交办的修改项卡片仍由交办自己收尾 | 测试覆盖 |
| 21d | 库里有 8 天前没人回答的提问、本人之后说过别的话的旧提问，升级后启动 | 启动日志有“失效的提问：…”，这些提问不再出现在“等你回答”；宿主的决定卡片（规则启用、评审计划）在工作还没结束时保留；`asks.staleDays` 设为 0 后不按天数失效 | 测试覆盖；常驻服务器上待看一次启动日志 |
| 21e | 一条通知推到了飞书，一条没能推出去（比如飞书没连上），一条按免提醒规则没推 | 铃铛的数字只算没能推出去的那条；通知页三条都在，推过的标“已发到飞书”，按规则没推的标“没有推送” | 测试覆盖（`test/kernel/asks/notify/notify-read.test.ts`） |
| 21f | 在飞书里引用回复一条通知卡片、对另一条回表情、点事项卡片上的“已处理”，再等一次巡检 | 这几条在网页上记为已读；lark-cli 能读到卡片已读状态时，读过没动的也记为已读（一次最多 50 条一个调用） | 测试覆盖（假 lark-cli）；机器人卡片的已读状态待真机 |
| 21h | 设汇总时点，通知工具传 `urgency: later`；没有新材料时等一次巡检 | 到时也释放；一两条照常发，三条以上一份清单。网页显示“稍后一起发”“已并入汇总”，汇总里的标题链接到各自详情 | 定向测试覆盖；真实渠道待验 |
| 21i | 通知过 48 小时，分别回负面 / 正面或确认表情、点卡片、改事项、在来源群发言、先已知道、只读、不读 | negative 优先于 acted、known、read；acted 的动作限创建后 24 小时；静默、被替换、汇总清单不标；并入汇总的记 bundled；每轮最多 300 条 | `test/kernel/asks/notify/notify-outcome.test.ts`；手动建忽略规则本身不另作 negative 证据 |
| 21i2 | 本人在别处发过同一单号的处理结论，后台随后通知；再试无共同线索、模型出错、未达门槛、提问或紧急通知 | 模型确认已知的条目留在网页、标记未推送并统计为 known，飞书汇总也跳过；无共同线索不调用模型，其余样例照常投递 | `test/kernel/asks/notify/owner-notification-knowledge.test.ts`，假飞书与模型替身 |
| 21j | 有至少 5 条已标注的巡检提醒或某会话提醒，再巡检、整理聊天、触发有人找你 | 巡检预筛与任务、聊天整理与分诊看到近 30 天的反应句子，少于 5 条不加 | 巡检与整理 handler、分诊材料定向测试；真实模型质量待验 |
| 21k | 数据页“omem 自己”一栏的“提醒”一节，找至少发 8 条且从未处理的会话，点“这个会话以后不提醒” | 确认后创建免提醒规则，保留“点名我或限时的事除外”；统计与写规则接口只给本人 | `test/kernel/asks/notify/notification-settings.test.ts`；1440 / 390 浏览器确认写入规则，浅色 / 深色无页面溢出 |
| 21l | 设置 → 安全 → 工具审批，工具选做完告诉我；再改每次问我并连续批准到门槛，选“直接做，做完告诉我” | report 调用不等审批，留一条含工具和结果的 later；ask 仍等；提议只出现一次，同意后移入 report；对比运行和已批准调用不重复告知；强制审批插件不可改档 | `test/kernel/asks/asks.test.ts`；浏览器改档位、阈值通过，1440 / 390 浅色 / 深色无页面溢出；真实渠道待验 |
| 21m | 对“做完告诉我”的工具汇报回负面表情；重复送达同一表情，再批准一次调用 | 立即改回每次先问、连续批准次数从零重算，原审批记录保留；只留一条 later 告知，可在设置 → 安全改回；不生成忽略规则 | `test/kernel/asks/notify/notify-reactions.test.ts`、`test/kernel/asks/approval-ladder.test.ts`；真实渠道待验 |
| 21n | 对普通通知回负面表情，同一条连续回两次；另试紧急通知、别人的表情、一次性事件；在数据页“omem 自己”一栏的“提醒”一节关闭从负面表情学习 | 普通通知只调用一次既有模型路径，通知记录规则并 later 告知一次；通知页能查看、删除规则；紧急、非本人反应、关开关不学，一次性事件不建规则也不告知；工具汇报的审批回退不受开关影响 | `test/kernel/asks/notify/notify-reactions.test.ts`、`test/kernel/asks/notify/notification-settings.test.ts`；真实模型、渠道待验 |
| 21o | 服务恢复后，给超过 48 小时的工具汇报或普通通知补入未撤回的本人负面表情，再标注结果 | negative 标注同时补做审批回退或忽略规则学习；已处理的反应不重复降档、学习或告知 | `test/kernel/asks/notify/notify-outcome.test.ts`；停机期间须已保存到 feedback，未被飞书重送的事件不在此补采 |
| 21p | 设 09:30 汇总，09:15 本人离开飞书会议或会议结束（含未安排旁听）；会后再生成一条 later，到 09:30 | 已攒通知立即释放；新的一条仍在 09:30 发，不被会后释放占用时段；本次不增加会中扣留策略 | `test/adapters/channels/lark/meeting-rules.test.ts`；真实渠道待验 |

## 口语练习并入英语练习；`omem peer open` 下的插件页面（2026-11-11）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 22a | 配好语音模型（设置 → 后端与模型 → 语音）；英语练习 → 新练习 → “口语对话”，选“餐厅点餐”，写上想练的说法，点“开始对话”；说几句，中途用中文问“少冰怎么说”；点“结束” | 浏览器问一次麦克风（omem 的地址，不是插件页面）；页面顶上出现“英语练习正在使用麦克风”和“结束”；对方先开口，卡片里两边的话实时出现；结束后卡片显示“陪练在写评价”，一两分钟后出现水平、四项分数和评价，右侧“学习情况”多出“口语”一行，说错的说法进了薄弱点 | 测试覆盖接口、判分和画像（`test/kernel/modules/providers/plugin-voice.test.ts`）；浏览器里用假语音模型（本地 WebRTC 对端）走通了开始、实时转写、结束、交给陪练，1440 和 390 宽度无横向溢出；真实 GPT-Live / Realtime 待验 |
| 22b | 没配语音模型时选“口语对话” | 卡片里说明去 设置 → 后端与模型 → 语音 配置，有“打开语音设置”按钮，“开始对话”不可点；导航里没有单独的“口语” | 截图核对（`english-speaking-setup`） |
| 22c | 一次口语练习评价完后点“再练一次”；在同一会话里对陪练说“换个难一点的场景” | 同一会话里多一张口语卡片并直接开始；陪练可以用 `english_speaking` 放一张新场景的卡片 | 待验（接口有测试；陪练自己放卡片要真实模型） |
| 22d | 在一台电脑上 `omem peer open <设备>` 打开经中间设备转发的另一台设备的网页，进英语练习 | 页面正常加载（控制台没有 `blocked by CORS policy`）；样式、SDK、流都正常；中间设备是 2026-11-07 之前的版本也一样 | 页面文件和 SDK 测试覆盖（`test/kernel/peers/peer-plugin-page.test.ts`，两级转发和丢了跨域头的旧中间设备）；流只测了路径判断；真机待验 |
| 22e | 插件页面（沙箱里）自己调 `voice/realtime/secret`；清单没写 `voice: true` 的插件调 `omem.voice()` | 外壳拒绝转发，页面拿不到临时凭证；没声明的插件被拒（403 / “没有声明语音”） | 测试覆盖 |

## 材料页：仓库并进目录树、筛选重排、滚到底不再反复加载（2026-11-12）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 25a | 选一个挂了十几个仓库、共几千份材料的业务空间，打开材料页，把目录树滚到底并继续滚几下（窗口约 1060 宽） | 底部不闪、不出现反复的“加载中”；网络面板里没有 `/api/sources?…offset=` 的请求，只有展开目录时的 `/api/sources/tree` | 本地演示数据验证（5000 份、15 个仓库，慢速接口下旧版 11 次请求、新版 0 次）；`test/context/sources/sources-web.test.ts` |
| 25b | 不选空间（所有空间）的平铺列表滚到底 | 每到底只加载一页；全部加载完或某页返回空后不再请求；底部那一行高度不变，页面不跳 | 测试覆盖（`shouldLoadMore`） |
| 25c | 同 25a 的业务空间 | 顶部没有仓库按钮；树里有“仓库 · 份数”目录，默认折叠，展开后每个仓库一行（代码图标、份数，按名称排序），再展开是路径树，点文件打开材料；悬停仓库名看到本地路径 | 本地演示数据验证 |
| 25d | 仓库那一行点菜单 → “单独打开” | 左上角切到这个仓库空间，列表顶部有“属于 业务空间”，点它回到业务空间的目录树（展开状态还在） | 本地演示数据验证 |
| 25e | 类型选“代码”、关注程度选“重点”、输入关键词 | 计数和仓库目录跟着变：选“重点”时没有重点材料的仓库不显示；只选“代码”时只剩仓库目录 | 本地演示数据验证 |
| 25f | 在 1440、1060、390 宽度打开材料页 | 标题“材料”不换行，整理 / 知识库 / 同步 / 保存在列表栏里是图标按钮（有悬停说明）、手机上带文字；筛选区两行：关键词 + 类型下拉，关注程度下拉（带份数）+“待复核”；没有横向溢出；手机上没选材料时列表占满屏，选了之后列表在上、详情在下 | 本地截图检查 |
| 25g | 点“待复核” | 列表换成待复核清单，按钮变成“回到目录”，关注程度下拉变灰；再点回到目录树 | 本地演示数据验证 |
## 代码索引：基线、跟的分支与临时索引（2026-11-12，docs/v2/context/code-index.md）

用 `test/kernel/space-sync-identities.test.ts` 在临时仓库核对成员权限。

| 场景 | 预期 |
| --- | --- |
| 建仓库、手动同步、立即刷新索引、换目录和切分支 | 同步都记录请求人。只读成员即使有交办编码权限也不能换目录或切分支。排队后撤销成员资格，任务在导入前停止 |
| 定时刷新、变更通知和设备命令 | 定时刷新和变更通知归实例主人。批量刷新跳过调用者不能编辑的仓库，设备命令的参数不能改变调用者 |
| 修改 Wiki 引用的材料后同步 | 贡献者同步后不排巡检。编辑成员同步后巡检归他，降为贡献者后执行巡检收到 403 |

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 24a | 新库启动后查看定时任务，关闭仓库同步再重启 | `repo-sync` 初始开启，重启后保留手动关闭的设置。过期的分支和交办索引照常清理 | `test/kernel/runs/presets/preset-schedules-startup.test.ts`、`test/context/sources/code-index.test.ts` |
| 24b | 设置 → 空间 → 一个仓库（目录停在功能分支上）→ 代码索引，点“按基线分支”；再问一个只有功能分支上才有的函数 | 立即同步一次，状态写“基线 origin/<默认分支> 的提交 …”；检索查不到功能分支独有的代码，回答头部“代码来自”写基线；以前引用这个仓库文件的 Wiki 链接仍能打开同一个材料 | 测试覆盖；真机待验 |
| 24c | 远端默认分支上有人推了一个提交，等一个整点（或点“立即同步”） | 只重读改过的文件（运行事件“新增 0，更新 N”）；状态里的提交和“上次拉取”更新；没有新提交的整点不排同步 | 测试覆盖；真机待验 |
| 24d | 一个大仓库的两个子目录各是一个空间；触发一次 `repo-sync` | 每个仓库只有一次 `git fetch`；两个空间各自只重读自己目录下变了的文件 | 测试覆盖 |
| 24e | 把一个仓库的 origin 改成访问不到的地址，点“立即同步” | 提示拉取失败；仓库设置里显示“上次出错（…）：拉取失败：…”，业务空间的仓库列表写“上次同步出错” | 测试覆盖；真机待验 |
| 24f | 在“跟的分支”里加一个功能分支；之后问“这个分支上 X 是怎么写的” | 每小时和基线一起刷新这个分支的索引；助手带 `branch` 查，回答说明依据是这个分支的哪个提交 | 测试覆盖（刷新与不过期）；助手的行为真机待验 |
| 24g | 主助手用 `search(space: "*")` 查一个只在某次交办改动里出现的名字；再在这次交办的评审运行里查 | 前者查不到交办的改动；后者查得到，并替代仓库里的同名文件 | 测试覆盖 |
| 24h | 确认（或丢弃）一个续过几轮的交办；看空间表里 `wt-` 开头的空间；按提交 sha 评审一个提交，3 天后看 | 这次交办所有轮次的 `wt-` 空间都删了；sha 的分支索引在第 4 天的整点被清掉 | 测试覆盖 |
| 24i | 在一个几千个文件的仓库里交办一次改很多文件的（或给大分支建索引），确认交办；期间在网页上翻页、在飞书问一句 | 网页和飞书照常回应，服务日志里没有几十秒以上的“事件循环卡了 … delete from chunks”；空间表里那个 `wt-` 空间过一会儿才消失；中途重启服务，启动后接着删完 | `test/loops/coding/git/code-worktrees.test.ts` |
| 24i | 设置 → 空间 → 仓库 → 代码索引 → “变更通知令牌…”，用它调用 `POST /api/code-index/notify`（`{"repo": "<仓库地址>", "branch": "main"}`）；再用它调用 `GET /api/spaces` | 前者返回 202 和匹配的空间，随即拉取并按需排同步；后者 401；没带令牌或令牌错也是 401 | 测试覆盖；真机待验 |
| 24j | 给一个分支建索引，让助手据它写一份方案或记忆（引用分支里的文件）；把分支合进主干并删掉分支，等下一次整点同步 | 方案和记忆里的 `src:` 引用照样能打开，打开的是仓库里同路径的文件；没合并就删掉的分支，引用显示材料不存在 | 测试覆盖（`test/loops/coding/review/branch-review.test.ts`）；真机待验 |
## 材料从个人空间归位（2026-11-12）

设计在 docs/v2/loops/archive-routing.md。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 26a | 采集一篇飞书文档：它所在的知识库已在 材料 → 知识库 里归入项目 A，同目录已有文档在项目 A；再采集一篇只在绑定项目 B 的群里被贴过链接的文档 | 不用规则，整理运行（整理不读的由归属判断运行）把前一篇放进项目 A、后一篇放进项目 B；运行页的任务材料里有 `evidence`（知识库、同目录、贴过它的群）；材料详情的“换空间”历史写着依据 | 测试覆盖（`test/context/sources/import/homing-agent.test.ts`，假 Agent 走真实 ACP + MCP）；真实模型待验 |
| 26b | 一篇读书笔记（没有旁证）和一篇同时被项目 A 页面、项目 B 事项引用的草稿交给归档 | 读书笔记留在个人空间（确实个人）；草稿留在个人空间，出现在 归档规则 → 从个人空间归位 →“判断不了，等你定”，写着可能的空间 | 测试覆盖 |
| 26c | 一份留在个人空间的材料后来被项目 B 的 Wiki 页面引用；点“现在检查”（或等 01:40） | 它排进重判队列最前面，交给归档运行时带 `again`（为什么又看它），这次归进项目 B；再点一次“现在检查”不建新的归档运行 | 测试覆盖 |
| 26d | 每晚份数选 20；有 30 份个人空间材料各被业务页面引用 | 一次检查只交出 20 份，其余显示在“排队”里，下一晚接着 | 测试覆盖（预算 2） |
| 26e | 新建一个空间或改一个空间的说明、或加一条归档规则，再检查 | 留在个人空间、没有本人指定的材料全部排进队列（排在最后）；归档规则现在能定的直接移走，不占每晚份数；第一次升级后的检查只记下状态，不排队 | 测试覆盖 |
| 26f | 主助手在个人空间里为项目 A 的事项写工作文件（不写 space、不挂事项） | 文件写进项目 A，回复里说“跟着事项「…」放在空间 项目 A”；个人空间里同路径的旧版本一起移过去，id 不变；明确写 `space: personal` 的留在个人空间 | 测试覆盖 |
| 26g | 个人空间里有一份挂在项目 B 事项上的旧工作文件；等每晚检查 | 移到项目 B，“最近自动移走的”里方式是“跟着事项或规则” | 测试覆盖 |
| 26h | 在“最近自动移走的”里点一份的“移回” | 回到个人空间；之后被业务页面引用、规则命中、再次采集都不再移动它；列表里这条不能再移回 | 测试覆盖 |
| 26i | 在“等你定”里勾三份，两份放到项目 B、一份“留在个人空间” | 都处理成本人指定，从列表消失；之后不再自动移动 | 测试覆盖 |
| 26j | 关掉“AI 判断属于业务空间时直接移过去”，让归档运行判断一份明显属于项目 A 的材料 | 不移动；“等你定”里显示“AI 建议：项目 A” | 测试覆盖 |
| 26k | 项目 A 有一位只读成员；项目 A 的页面引用了个人空间、项目 B（成员不在其中）和项目 A 自己的材料；在“从个人空间归位”里选项目 A | 列出个人空间和项目 B 的两份（各 1 位用户打不开），项目 A 自己的不列；按合并前旧 id 引用的也认得；只有本人能读的空间什么都不报；点“送去重新判断”只把个人空间那份排到最前 | 测试覆盖 |
| 26l | 材料被移到项目 A 后：在项目 A 检索、按 `src:` 打开、页面引用、群里再贴一次链接、再次采集 | 都找到同一份（id、行号不变）；个人空间里检索不到；再次采集更新原来那份，不在个人空间里新建 | 测试覆盖（检索、读取、再次采集）；群里再贴链接一天内不重读的判断未单独测 |
## Wiki 生成时的检查与核对（2026-11-11，docs/v2/context/wiki-verify.md）

重点文档覆盖（2026-11-15）：

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 23cov-a | 给文档和目录设重点，把聊天、代码、忽略、已删和整份不检索的材料混在一起，再给一份文档加页面引用 | 按 attention 的有效级别决胜；只统计可检索文档；任意空间的页面引用算覆盖且不重复 | 专项测试覆盖 |
| 23cov-b | 给未覆盖文档添加多条群链接、不同发送者、回答引用和事项引用 | 列表逐项显示计数与得分，双 token 链接和同一事项引用不重复计数；本人定级与最近修改只有小幅加分 | 专项测试覆盖 |
| 23cov-c | 触发 wiki-coverage，多个空间有候选，一个关闭 autoOrganize，另一个是 repo | 只选允许自动整理的普通空间，全局最多 3 份、每空间最多 2 份；生成入口收到所选 sourceIds，进入 wiki-plan，后续沿用写作核对 | 选取、调度与入口专项测试覆盖；真实成文待验 |
| 23cov-d | 再触发一次；把尝试时间改到 31 天前，或给文档加页面引用 | 30 天内不重选；超过冷却可重选；已被页面引用的自动退出 | 专项测试覆盖 |
| 23cov-e | Wiki 顶部展开重点文档统计，点“现在写这几份”；以只读成员请求两个 coverage 路由 | 前 20 份显示信号，手动只排当前空间且受每空间额度限制；只读成员均 403；写者不能跨空间 | 权限与选取专项测试覆盖；虚构数据的 1440 / 390 展开列表、额度设置及按钮交互检查通过，无横向溢出 |
| 23cov-f | 在 设置 → 定时任务 点开“重点文档补写”那一行，把每晚额度改 0，再手动补写；peer 执行 wiki-coverage | 自动不排；手动仍可排最多 perSpace 份，perSpace 为 0 时也暂停；peer 只返回各空间数字 | 专项测试覆盖 |
| 23cov-g | 设置 → 检索与记忆 → 提名、核查与写作的批次，关掉“自动写 Wiki”，等一晚；再手动补写一次 | 沉淀写作、提纲、夜里补写和查未决问题、目录整理、抽检后的改写都不起；提名照常攒着；手动的照写 |
| 23cov-g | 关闭实例主人查看成员个人空间的权限，另停用一位成员，手动触发夜间任务。排队后转交空间 | 各空间按自己的负责人处理。停用账号不占名额。空间转交后，旧任务在开始规划前停止 | 专项测试覆盖 |
| 23cov-h | 成员查看和补写重点文档。放入一份受限材料、一份授权过期的飞书文档和一份普通文档 | 统计和补写都只包含普通文档。更新飞书授权后，原来过期的文档可以入选 | 专项测试覆盖 |
| 23cov-i | 同一处打开“只写有人问过的”，读一批新材料，过后在对话里问其中一件；另关掉“个人空间也写页面” | 新提名的页面在数据页写着“还没人问过”，问过以后下一批写它；真处理过的事、最近有人看的页和点了写的照写，从文档里读到的案例也等着。个人空间的写着“个人空间不自动写页面”，经验和口径照记 | 专项测试覆盖 |
| 23cov-j | 用 `POST /api/distill/nominations/<id>` 把一条个人空间的提名换到团队空间，依据里一份团队也有、一份只有自己有；再换一条依据全在个人空间的 | 第一条只剩团队那份依据，草稿里自己那份的链接去掉；第二条返回 409，提名不动。带 `wait` 时只换空间，照旧排队 | 专项测试覆盖 |

验证：`npx vitest run test/context/wiki/wiki-coverage.test.ts test/kernel/identity/permissions.test.ts --maxWorkers=2 --configLoader native --cache=false` 通过 2 个文件、21 项测试；`npx tsc --noEmit -p .` 通过。默认 Vitest 配置加载和 Vue 全局类型生成试图写共享 node_modules，被环境拒绝；Vitest 改用 native 且关闭缓存，Vue 通过临时继承配置把 globalTypesPath 放在工作区后运行 `npx vue-tsc --noEmit -p web/tsconfig.coverage-check.json` 通过，临时配置与生成文件用后删除。覆盖统计加候选排序共 6 次集合查询，50 份候选回归核实不读 text、runs、chunks，链接和消息关联均使用索引。`node scripts/screens.ts` 用虚构数据检查 Wiki 和定时任务设置的 1440 / 390 视口，临时截图用后删除。未运行真实写作、全量测试和完整 check。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 23a | 在一个有十来页、首页按分组列着各页的空间里，让助手“重写首页，写得简洁些” | 写作被退回一次并列出丢了哪些页；最后的首页仍能点到本次范围内对所有用户可见的原有页面（列在分组里，或补在页尾“其他页面”）；只列目录 index 的，目录里的页面不算丢 | 测试覆盖，真实模型待验 |
| 23a1 | 共享首页中有个人页、超出任务范围的页和全员可读的关联团队页。第一次提交漏掉这些入口，重交前撤掉一位用户对团队页的访问权 | 首次只提醒遗漏的团队页，重交时不再补回。受限页面标题和路径不出现在提示或补写中。个人目录仍能补回自己的入口 | 测试覆盖 |
| 23b | 在业务空间生成 Wiki，材料里有一份只在个人空间的笔记、一份交办分支索引里的代码 | 写作被退回，提示里给出业务空间里的同一份（有的话）；发布的页面没有指向个人空间和分支空间的 `src:` | 测试覆盖 |
| 23c | 关联的仓库空间索引停在几天前（仓库已有新提交），对业务空间“生成 Wiki” | 规划运行的事件里先有“先同步索引”；新代码能被引用成 `src:`；同步失败时通知里有一条说明 | 测试覆盖（检测），同步的真机效果待验 |
| 23d | 相关空间已有一页“退款规则”，在本空间生成同主题的 Wiki | 规划要么在 `reuse` 里链接过去（首页里是 `[[空间:路径|标题]]`），要么页面计划里写了 `overlap` 理由；写出来的页面不重复讲那边已有的内容 | 测试覆盖（计划校验），真实模型待验 |
| 23d1 | 在同空间准备两页近似知识页，另放一页近 30 天都没搜到、相近查询打开了另一页的知识页。触发夜间任务，分别采纳、撤销和否决 | 每晚每空间最多 3 对，否过的不再提。先看独有段落标题，采纳后旧地址打开保留页，检索只返回一份，旧版本可读。撤销后两页都可检索。数据页可按状态看明细 | `test/context/wiki/duplicate-merge.test.ts`、`test/loops/insights/insights-wiki-merge.test.ts` |
| 23e | Agent 页给 `wiki-checker` 选一个和写作不同的模型，生成一个空间的 Wiki；材料里故意放一份会议材料，后半段有转写 | 运行事件里每页有“核对第 N 轮”；页面不再写“转写未取得”；页面右栏“核对”显示轮数、改正数和每轮结论；核对用的是选的模型 | 测试覆盖（假 Agent），真实模型待验 |
| 23f | 生成结束 | 网页通知里一条记录：写了几页（页面是可点的标题）、自动修了几处，不推到飞书；标题和正文没有“要你看 / 要你定”、工具名和 #/wiki 路由 | 测试覆盖 |
| 23g | 规划里有一页，写作中途失败（停掉后端或让它不提交） | 这一页自动重写一次（运行标题“重写：…（上次没有写成）”）；仍没写成的写在那条记录的正文里（“N 页试了 2 次没写成”），不推送 | 测试覆盖 |
| 23h | 空间设置 `wikiVerify: false` 后生成 | 页面直接保存，不出现核对轮次；页面右栏“核对”显示“这个空间关了核对” | 测试覆盖 |
| 23i | 用一批平时的聊天和工作记录生成一个流程主题的 Wiki | 页面里没有“本次整理”“经核对”“根据现有材料”，结论上没有“可能”“以实际为准”“建议进一步确认”这类退路；页面右栏“核对”每轮结论里能看到 wording / hedge 条目和改后的句子 | 真实模型待验 |
| 23j | 材料里有一件定不下来的事（两份材料说法不同），生成后问助手一个正好落在这件事上的问题，再告诉它答案 | 页面不写这件事，也没有“待确认”小节；没有表单和卡片，每日卡片和“等你处理”里没有它；助手回答时说明这一点 Wiki 里还没确认并当场问；告诉它答案后那一页被重写一次、补上答案，清单里这条变成已解决 | 测试覆盖（假 Agent），真实模型待验 |
| 23k | 让它为一个材料很多的主题写一页 | 不会出现超过 6000 字的页面：超长的在核对时被退回拆成同目录下的几页，开头那页留结论和链接；某天谁说了什么这类内容变成结论或不出现 | 测试覆盖（篇幅），拆页和流水记录的判断真实模型待验 |
| 23n | 打开未决问题清单，点“让助手先查一遍” | 排一次“查清未决问题”，查清的写进页面、清单里变成已解决；查不到的标成“查过，材料里没有”，带上查过哪里、该问谁 | 测试覆盖（假 Agent），真实模型待验 |
| 23n1 | 定时任务“Wiki 未决问题”（每天 05:40）跑一次：有 45 天没人读的页面上的旧问题，另有几个空间各有未决问题 | 旧 open 问题无阅读则 lapsed，不进默认清单和计数，可筛选、重开；其余按页面 30 天阅读次数、再重要性和时间取 `wiki.questions.nightly` 个，每个空间排一次调查（运行的 input 带 `nightly` 日期）；同一晚再跑，已查过或正在查的空间不再排；上次查过没结果的问题，超过 30 天、页面近 30 天还有人读时也在候选里，排在同样热度的没查过的问题后面 | `test/context/wiki/wiki-question-backlog.test.ts` |
| 23o | 生成一个有几十处拿不准的空间的 Wiki | 生成结束只有网页通知里一条记录，写着自己查清了几个、有几个点留在未决问题清单里；没有卡片；在清单里点“我知道答案”回答一个，那一页被重写，问题变成已解决 | 测试覆盖 |
| 23o0 | 打开目录提纲，添加或修改栏目 | 用“用户会问什么”填写问题，用“写给谁看”列用户类型。保存后沿用原来的 `answers` 和 `readers`，不改变账号权限 | 目录提纲、模板及权限测试 |
| 23o1 | 同一时间写入超过 500 条问题，筛选标题、问题和路径，翻到末页。换只读核对用户再查过期与未决 | 全部匹配项可达，同一页不重复，统计与翻页都排除不可见引用。空结果与加载失败分开显示 | `wiki-questions.test.ts`、`shared-content-permissions.test.ts`、`team-permissions.browser.test.ts` |
| 23p | 用只读成员的账号打开有未决问题的页面 | 页面和右栏都看不到未决问题，左侧没有“未决问题”入口 | 测试覆盖（接口），网页待真机 |
| 23q | 清单里点“重新核对已有页面（10 页）” | 排 10 个写作运行（没核对过的、最久没改的先），每页经过核对后发布，一条通知；再点一次换下一批 | 测试覆盖（排队），真实模型待验 |
| 23r | Wiki 页面点“这页有错”，同一弹窗填哪里不对、应该是什么；也在对话里指出另一页的错误 | 记录指正原话、提出者与最后写入的运行类型，原页经过写作核对；只读或本次范围外的空间拒绝 | `test/context/wiki/wiki-corrections.test.ts`、`test/kernel/identity/permissions.test.ts`；网页 1440 / 390 已检查双字段、返回焦点和无横向溢出 |
| 23s | 空间里有同类运行近 90 天写的页、另一类运行写但搜索命中的页，另有过期、其他空间、不同目录页面 | 同目录优先，原页排除，总数最多 `wiki.corrections.sweep`（默认 15）；同类错误退回写作核对，无问题的不写；检查数、已改数及排查运行可见，仅一条 later 汇总，0 页不通知，未改成不计已改 | `test/context/wiki/wiki-corrections.test.ts`；真实模型待验 |
| 23t | 指正后再次写作、抽检本空间，再核对另一空间 | 本空间每次核对带最近 20 条“本人指正过的错误”，每条单行最多 200 字符；其他空间不带这条指正。排查设 0 仍改原页并保留记录，不发空汇总 | `test/context/wiki/wiki-corrections.test.ts` |
| 23u | 让核对角色某一轮不交结论就结束（或它的后端出错）一次；再让它连着两次都这样 | 第一种：同一轮自动再核一次，页面照常核对、发布；第二种：页面照常发布，右栏“核对”显示“没有核对完”，通知不推送、正文一句“N 页这次没有核对完…留给夜间抽检再核”，当晚抽检把这页排在最前 | 测试覆盖（假 Agent） |
| 23v | 核对连着两轮指出同一句话和材料对不上，写作没有改掉 | 页面照常发布；一条不急的通知（随当天的汇总），标题“Wiki「空间」有 1 页的说法和材料对不上，写作没改掉”，正文是那一页的标题链接和一句问题，说明可以点“这页有错”或不处理；只在最后一轮才提的问题不通知 | 测试覆盖（假 Agent） |
| 23x | 访客（非用户）在群里问一个落在某页未决问题上的事 | 回答里说明这一点还没确认，不猜；访客运行看不到问题 id，也调不了 `answer_wiki_question` | 测试覆盖（工具输出和权限），真实模型待验 |
| 23l | 让写作者在页面里画一张节点文字带括号的流程图（不加引号）；打开一页已有的流程图页面；服务更新后不刷新旧标签页，再打开一个没打开过的页面 | 写入被拒，提示第几张图、第几行和加双引号的写法；已有的流程图正常画出；画不出来的图显示“这张图没画出来”、靠左的源码和“重试”；旧标签页切页面时自动刷新一次 | 测试覆盖（写入检查），网页 1440 / 390 截图看过；更新后的刷新待真机 |
| 23l-1 | 在窄屏打开横向流程图，聚焦后按向右方向键。点“看全图”，再点“按原尺寸查看”，最后加宽阅读区 | 只在图内移动，查看全图后能回到刚才的步骤。整张图放得下时收起切换按钮 | `test/web/browser/navigation.browser.test.ts` |

## 同事在飞书里看得到的，在 omem 里也搜得到（2026-12-02，kernel/multi-user.md “按飞书权限放开”）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| CR1 | 部署后等后台任务 `lark-readers` 跑过几批，查 `lark_chat_members` 和 `lark_chat_member_sync` | 成员说过话的群先列完；本人不在的群由机器人列，都列不出的记 `ok=0` 和原因 | 待验 |
| CR2 | 一个没绑空间的群（聊天记在本人个人空间），一位在群里但从没说过话的成员私聊机器人问群里讨论过的事 | 他那一轮检索能命中这个群，`read_source` 读得到，能引用 | 待验 |
| CR3 | 把这位成员移出群，等下一批 | 他再也读不到这个群 | 待验 |
| CR4 | 连了飞书的成员新进一个开了“新成员不可查看历史消息”的群 | 进入名单时取到他能看到的第一条；更早的消息读不到，只在更早消息里出现的词也搜不到这个群 | 待验 |
| CR5 | 一篇链接设成“组织内可阅读”的文档记在本人空间；一篇只分享给某位成员的文档 | 前者所有有飞书身份的成员都搜得到；后者只有这位成员（连了飞书、后台问过之后）搜得到 | 待验 |
| CR6 | 成员在网页上点开这个群的引用 | 材料页显示正文，没有标注和归档记录；不在群里的成员打开同一链接是 404 | 待验 |
| CR7 | 本人设成“受限”的群、停用的成员 | 都读不到 | 待验 |

## 成员的文档归入团队空间（2026-11-29）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| MH1 | 把一位连了飞书、开着“读最近打开的文档”的成员设成某个团队空间的“编辑”；让成员在飞书里打开一篇这个团队的文档，等下一次采集 | 文档先在成员的个人空间，运行页出现“判断材料归属”；判断完移到团队空间，材料的归档历史写着依据；成员的账号页出现“团队的文档归入团队空间”开关 | 待验 |
| MH2 | 保持 `archive.memberReaders` 为 1，同一位成员打开一篇团队里有人在飞书里没权限的文档 | archivist 判断属于团队就移过去，不核对别人的飞书权限；团队空间里的只读成员（没连飞书的也算）能读到全文 | 待验 |
| MH3 | 成员在账号页打开“移过去后只给飞书里有权限的人看”，再打开一篇团队文档 | 文档移到团队空间，材料页“谁能看”是“按飞书权限”；飞书里没权限或没连飞书的成员只看到标题，本人不受限；之前移过去的那篇不变 | 待验 |
| MH3a | 空间管理者在一篇飞书文档的材料页把“谁能看”改成“按飞书权限”，再改回“空间成员”；在一份笔记上找这个选项 | 改后按飞书权限显示，改回后空间成员都能看；笔记上没有“按飞书权限” | 待验 |
| MH4 | 成员在账号页关掉开关；或本人在 规则 → 归档规则 → 从个人空间归位 关掉“成员读到的团队文档也归入团队空间” | 之后读到的文档留在成员的个人空间，不再出现归属判断 | 待验 |
| MH5 | 成员在所有团队空间都只有读权限 | 账号页隐藏归位开关，文档留在个人空间 | `test/context/sources/import/member-homing.test.ts` |
| MH6 | 成员打开账号页的“归到团队空间的文档”，按空间筛，勾两篇移回；其中一篇被团队页面引用 | 只看到自己的；确认框写明有 1 篇被引用；移回后只有他能读，下一次采集和每晚的归位都不再搬走 | 测试覆盖，真机待验 |
| MH7 | 成员甲移回一篇之后，成员乙的飞书往同一个团队空间读到同一篇 | 团队空间里存一份新的；甲个人空间里那份内容不变 | 测试覆盖 |
| MH8 | 上周有两位成员的文档归过去，周一 09:30 之后看通知 | 各收到一条，只数自己的；同一周手动再跑一次定时不重复发；没有文档归过去的人收不到 | 测试覆盖，真机待验 |
| MH9 | 成员写一篇标题带“草稿”的团队文档；改掉标题写完，3 天不动 | 先留在个人空间，写着“草稿，写好再归”，没有调决策模型；3 天后那晚再判，归到团队空间；期间又改过就往后推 | `test/context/sources/import/doc-homing.test.ts`；真机待验 |
| MH10 | 成员打开一篇自己的述职、一篇方案成稿 | 述职留在个人空间，之后有新旁证也不再判；方案照旧归过去 | 同上；真实模型待验 |
| MH11 | 成员打开“先问我再归”，再指定一个知识库目录不归 | 判到要归的列在“等你点头的”，点“归过去”才移，点“留下”就固定在个人空间；那个目录里的不归 | 同上 |
| MH12 | 空间甲的管理者给“文档归队”加一道题并锁定 | 只影响归到甲的文档；成员停用不了；别的空间照旧 | 同上 |
| MH13 | 用 100 篇人工标过的文档核对 | 草稿和个人内容误归不超过 3 篇，成稿漏归不超过 10 篇 | 待做 |
| MH14 | 让目录和知识库分别对应两个空间，跑一次夜间归位 | 目录优先，已有同一篇就合并。每晚最多直接处理 300 份，省去归档运行。开了“先问我”的等确认，排除目录、手动固定和仅私下的留在原处 | `test/context/sources/import/member-homing.test.ts` |
| MH15 | 给成员上次拿不准的候选空间的采集权限，连续跑两晚 | 第一晚占用 `archive.nightly` 一份，排在没判过的前面。再次判为拿不准且可选空间没变时，第二晚跳过。旧记录也只重判一次 | 同上 |
| MH16 | 把 `archive.memberReaders` 设为 3，分别试已有三人能读、全公司可读、可以共享、成员自己点“归过去” | 都直接通过人数检查。只有一人能读的逐人问飞书，凑够三人或确定凑不够就停 | 同上 |
| MH17 | 人数不足后再跑一晚，再让另一位成员收同一篇，或调低人数 | 先记 `readers`、目标空间和人数。下一晚先查本地，人数够了就直接归或重新交给归档角色 | 同上 |
| MH18 | 飞书明确拒绝、查询失败和当晚用完 600 次分别重试 | 明确拒绝的满 14 天再问，没问到和没问完的下一晚接着问 | 同上 |

## 几处越界读取（采集与隐私 B0，2026-12-23）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| RL1 | 删掉一份聊天材料，再请求它的消息接口 | 不返回任何消息，和读材料接口的结果一致；没删的照常 | `test/kernel/identity/visibility/read-leaks.test.ts` |
| RL2 | 管理员（不是实例主人）对一位成员的个人空间调归档预览、应用、归类 | 都是 403，看不到材料标题；自己有权限的团队空间照常 | 同上 |
| RL3 | 关掉“本人能看成员个人空间”，在规则页“用最近的消息试一试”和对比回放 | 不列成员个人空间里的私聊，包括只作为引用存下来的那条 | 同上 |
| RL4 | 成员打开挂着平台对象的事项，对象有两个按钮，只有一个的工具标了 `members` | 只看到能点的那个；点了成功，以他自己的身份执行；直接请求另一个是 403 | `test/loops/flows/object-actions.test.ts` |

## 成员的采集口径（采集与隐私 B0，2026-12-23）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| CP1 | 小王打开群聊采集，有一个群设了免打扰，一个群和他无关；等一轮采集，再在第二个群里 @ 他 | 免打扰的群没有消息请求，也没有新材料；第二个群先只保存，@ 之后那一批整理 | `test/adapters/channels/lark/personal/member-policy.test.ts`；真机待验 |
| CP2 | 小王在账号页把“普通群”改成“只保存”；看小林和本人的采集 | 只影响小王 | 同上 |
| CP3 | 停用小王，等下一轮；再重新启用 | 停用期间不读他的飞书；启用后从上次读到的地方接着读 | 同上；真机待验 |
| CP4 | 把一个机器人在场的群设成“只保存”，群里有人 @ 机器人、有一条规则命中 | 消息存下但不整理；机器人照常回答，规则照常触发 | `test/adapters/channels/lark/personal/group-capture.test.ts` |
| CP5 | 升级前已经打开聊天采集的成员；重启两次 | 机器人私聊说明一次，只说一次；点“改回都整理”后按都整理 | `test/adapters/channels/lark/personal/member-policy.test.ts`；真机待验 |
| CP6 | 一段一对一私聊和它按月的历史分页交给归属判断 | 都留在原来的空间 | `test/adapters/channels/lark/personal/private-chat.test.ts` |

## 仅私下（采集与隐私 B1，2026-12-23）

| # | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| PR1 | 小王把一段私聊设成仅私下；在群里 @ 机器人问里面的事；再私聊机器人、在网页上问 | 群里用不上，也不提到它；私聊和网页里照常用 | `test/kernel/identity/visibility/private.test.ts`；真实群待验 |
| PR2 | 实例主人在材料页、检索、助手、规则试跑里找这段私聊；按 id 直接请求材料、记忆、页面、事项 | 都拿不到，和没有这份一样；主人打开小王用到它的那次运行，看不到读过和说过的内容，写着原因 | 同上、`test/kernel/identity/visibility/read-leaks.test.ts` |
| PR3 | 给它生成分享链接；把依据里有它的记忆提给团队空间 | 分享被拒绝；提议先列出是哪几条、来源是私聊的标出来，小王确认后才提交 | 同上 |
| PR4 | 看由它写出来的记忆、页面、事项；其中一条是偏好，一条还引用了别的材料 | 只靠它的跟着变成仅私下；偏好不变；还有别的依据的不变，页面上写明有几条 | 同上 |
| PR5 | 改回“跟着我” | 马上恢复，跟着改过的一起恢复；单独改过的不动 | 同上 |
| PR6 | 没有设过任何仅私下的人，在群里问自己私聊里的事、按偏好回答 | 和以前一样能用；提示词逐字不变 | `test/kernel/agent/context-prompt-equivalence.test.ts` |
| PR7 | 群里的回答引用了一条来自个人空间的记忆 | 链接要登录，只有他打得开；引用团队空间内容的链接照旧不用登录 | `test/kernel/identity/shares.test.ts` |
| PR8 | 小王写一条规则“名字包含某词的群不收”，再单独把其中一个群设成都整理 | 那个群照收，别的不收；“为什么没收”里写着是哪条规则，没有内容；同一个群里别人采的那份不变 | `test/adapters/channels/lark/personal/capture-rules.test.ts`；真实飞书待验 |
| PR9 | 规则按“内容里的词”把文档留在仅私下；同样的条件用在群聊的范围上 | 文档第一次进来就是仅私下，没有先露出来的一刻；群聊的那条保存时被拒绝，写明聊天的范围按整个会话算 | 同上 |
| PR10 | 在群里有人说“别收这个群”；小王自己私聊机器人说“别收某某群” | 前一句不改任何设置；后一句改了，回复里写着改成什么样 | `test/adapters/channels/lark/personal/my-capture.test.ts`；真实模型待验 |
| PR11 | 从旧版升级：设过单会话采集方式、排除过文档，其中有重复和缺链接的 | 照旧生效，搬到新表；坏的那几条跳过，升级不停 | `test/kernel/db/capture-settings-migration.test.ts` |
| PR12 | 造一段带标记词的假私聊，走完整理、写记忆、写页面、建事项、出判断记录，删除并擦掉，再在所有表、数据目录的文件、接口返回里搜这个词 | 一处都没有；还有别的依据的页面段落例外，它们先遮住，等下一步重写 | `test/context/erasure/marker.test.ts` |
| PR13 | 两个人都采的群，小王删掉自己那份 | 小林照常读得到；十分钟后的采集不会把小王那份收回来，解除“别再收”以后才收 | `test/context/erasure/erasure.test.ts`；真实飞书待验 |
| PR14 | 删除以后 24 小时内点反悔；擦到一半断电再启动 | 反悔后逐项恢复；断电后从停下的地方接着擦 | 同上 |
| PR15 | 成员删别人采进团队空间的；空间管理者删同一份、不写原因、写原因；实例主人删成员个人空间里的 | 依次是 403 写明可以申请、400、删掉并留审计、403 写明只有他自己能删 | `test/context/erasure/rights.test.ts` |
| PR16 | 小王打开“账号 → 采集设置”：拖动和用键盘给规则排序；写一条规则先拿最近的会话试；把一个会话单独改成不收再恢复；从“为什么没收”里改成收 | 都马上生效，每个会话写着现在怎么收、因为什么；条件里套了几层的只读显示，存的时候不丢；只看到、只改到自己的 | `test/adapters/channels/lark/personal/`；演示数据上操作过，真实飞书待验 |
| PR17 | 把一篇已经归到团队空间的文档设成“仅私下” | 说明团队空间还有一份，并带去移回；主人自己归出去的也能在这里移回 | 同上 |
| PR18 | 一页引用了三份材料，删掉其中一份并擦掉；重写时假助手把被删的话写回来一次 | 给助手的提示和工具返回里没有被删的话；写回来的那次被拦下重写；别的段落逐字不变；最后标记词处处为零 | `test/context/erasure/rewrite.test.ts`、`marker.test.ts`；真实模型待验 |
| PR19 | 小王申请删掉小林采的一段有他说的话的聊天；管理者不同意、写了原因；内容没变再提一次；另一次同意 | 不同意的原因告诉小王，没变不能再提；同意后按同一套删除执行，留审计 | `test/context/erasure/request.test.ts` |
| PR20 | 两台设备：一台删除，另一台离线过了一天再连上；一台反悔、另一台已擦掉；从没听说过删除的旧设备拉取 | 连上后直接擦；后说的算；旧设备的内容先清再合，删过的不回来 | `test/context/erasure/pull.test.ts` |
| PR21 | 打开示例插件 guardkit，在群聊、文档、上传、剪藏里各来一段带薪资的内容，再归到团队空间 | 四条路结果一致；个人那份是原文，团队那份是“［已隐去：薪资］”，搜索、引用、规则里也没有原文 | `test/context/sources/filter/`、`test/adapters/channels/lark/`；真实飞书待验 |
| PR22 | 处理到一半停掉插件；恢复 | 会打码的停住不收，三十分钟没好提醒；恢复后不漏不重 | 同上 |
| PR23 | 一段写着“测试账号”的账号密码，和一段没写的 | 前一段不贴标签；后一段贴“含账号或密钥”，正文不动，照常能搜能共享 | 同上 |
| PR24 | 什么处理都没启用时读一个群、存一份文档 | 内容一字不差，执行的 SQL 条数和以前相同 | 同上 |
| PR25 | 在聊天里选几条消息点删除，看影响页刷新一次，取消勾选一条记忆，连点两下确认；再到“采集设置 → 记录”反悔 | 刷新前后一致；只提交一次；回执写着还能反悔多久；反悔后聊天复原 | `test/context/erasure/web-page.test.ts`、`test/web/erasure`；演示数据上走过 |
| PR26 | 私聊助手说“把和小王昨天那段删掉”；在群里说同样的话 | 前者给看影响页的链接，写明几条、牵连几处，没有删；后者拒绝 | `test/context/erasure/web-page.test.ts`；真实模型待验 |
| PR27 | 小王写一句“聊到招聘和薪资的不收”，存之前拿最近几条试；没写过这类规则的小林照常 | 试的时候写明发给哪个模型；存了以后命中的不收，“记录”里写着把握，没有原文；小林那边没有一次模型调用 | `test/adapters/channels/lark/personal/`；真实模型待验 |
| PR28 | 关掉决策模型一小时，再打开 | 一小时内先不收；之后按没有这条规则收下、标“还没判过”、不归到团队；恢复后补判，该不收的在材料、消息表、规则记录里都没有 | 同上 |
| PR29 | 把一个会话设成“不过模型”；换成只用本机模型 | 那个会话的内容从不发出去；页面写的去向跟着变 | 同上 |
| PR30 | 用 200 条人工标过的虚构消息问一遍真实决策模型 | 漏掉和误伤都低于 10% | `scripts/eval-capture-sentences.ts`，待跑 |
| PR31 | 不带参数运行 `omem erase-history`；加 `--apply`，在五个时刻强行中断 | 前者什么都不改；后者每次都留着完整的一份历史，能退回和原来逐个文件一样 | `test/context/erasure/{history,history-command}.test.ts` |
| PR32 | 两台设备，一台清理完；另一台没换就来拉取；换过来以后再拉取 | 没换时知识库不合并并写明怎么换，别的数据照常；换过来后所有 Git 对象里标记词为零，它自己没同步的改动还在 | `test/context/erasure/history-devices.test.ts`；真实设备待验 |
| PR33 | 前半段在主人的个人空间、后半段在小林自己的空间，主人点“还给小林”并确认；之后群里来新消息 | 小林那边两份都在，前半段显示月份；小林搜得到，主人搜不到；新消息记在后半段，主人那边没有多出材料 | `test/context/sources/chat/chat-halves.test.ts`；真实数据待验 |
| PR34 | 两段时间交错；手动移过来的；成员想拿走主人那边的 | 都还不了，写明原因，两份不动 | 同上 |
| PR35 | 成员说过可以给团队的群被归到团队以后，群里再来新消息；主人的群归到团队以后又改成“留在我这里” | 前者接在团队那份后面，原来的一行不少；后者另存在自己空间，团队那份不动 | `test/context/sources/chat/chat-goes-on.test.ts` |
| PR36 | 正文被盖得只剩最后一批的群，运行 `omem peer call <设备> lark-chat-text`，再加 `{"apply":true}` | 先列出哪几份、消息和行数各多少，不改；加了以后正文和原来一字不差，行号对得上 | 同上；真实数据待验 |
| PR37 | 主人在 设置 → 采集 写一条全局规则“名字带‘聚餐’的群不采集”；小王分别给“群”选过处理方式、写一条自己的规则、单独设这个群 | 都没说过的人和主人自己按全局规则不采集，连 @ 他的消息也不读；小王每说一处，就按他说的来，别的成员不变；“没采集的”和会话清单写着是哪条全局规则 | `test/adapters/channels/lark/personal/everyone-capture.test.ts`；演示数据上看过，真实飞书待验 |
| PR38 | 成员改、删、重排全局规则。主人试着定“谁能看到”，或写一句话说明却没排除所有聊天类型 | 成员修改返回 403，经个人规则接口修改返回 404。主人两种写法都返回 400。成员能从采集设置和 `my_capture view` 看到合法规则的原句，审计用“…”代替原句 | 同上 |
| PR39 | 主人用一句话筛文档、日程和妙记。成员另写规则照收、单独设一篇文档，或给这一类选过处理方式 | 命中的文档不入库，“没采集的”写明全局规则名和把握。个人设置或规则已经决定的，跳过全局句子。只有全局句子时，群消息照常处理，模型调用零次 | 同上，另见 `test/kernel/identity/capture/judge.test.ts` |
| PR40 | 全局句子的模型停一小时。成员对同一条全局规则拦下的三篇文档逐篇说“判错了” | 停机时先不收，满一小时按默认收下并标“还没判过”。说判错的三篇都收回到成员自己的空间，改写提议为零 | 同上 |
| PR41 | 设置 → 采集 → 全局规则，加一条，把“看哪一项”改成“一句话说明”；再把类型那一条去掉。成员在“没采集的”里对它点“判错了” | 选中时自动补上“类型 是 文档、日程、妙记”，下面说明聊天不看。去掉类型后不能保存，并说明原因。成员点了以后那一份收回来 | `test/adapters/channels/lark/personal/web-my-material.test.ts`，页面看过演示数据 |

## 从个人空间归位：大库上不占住服务（2026-11-12）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 26m | 在个人空间有几千份文档、消息几十万行的库上点“现在检查”，同时在另一个标签页翻材料页、发一个问题 | 按钮马上变成“检查中…”，页面显示正在做哪一步和进度；别的页面和问答照常响应；检查完显示用时和结果；再点一次不另起一个 | 规模测试覆盖（`test/context/sources/import/homing-scale.test.ts`：主线程单次占用小于 500 毫秒，首轮检查小于 20 秒，交给归档判断 60 份，其余保留在队列里）；真实库待验 |
| 26n | 检查超过 5 分钟 | 自己停下，“上次检查”写着到了时间上限；下一次（每晚或手动）从队列和读消息的进度接着做 | 测试覆盖（时间上限设为 0） |
| 26o | 升级前就采集过的群消息里贴过一份个人空间文档的链接；跑一次检查后让它交给归档 | 检查先把旧消息里的文档链接补进 `lark_doc_links`，归档运行的旁证里出现那个群 | 测试覆盖 |

## 2026-11-12 晚：换 AI 后接着回、验证码等待、规则卡片、授权卡片、有人找你的条件

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 27a | 飞书里让助手正在回答的这一轮“换 codex 再做”（助手对自己这一轮调 `switch_run_ai`） | 旧的思考气泡收起，新一轮有自己的气泡，最后的回答发回同一处；不出现“（已停止）” | 测试覆盖（`replacedBy`），真机待验 |
| 27a1 | 在对话中切换后端，在接手轮再次请求同一后端，交替省略或显式传入默认模型和强度 | 原轮只建一个接手运行，接手轮收到宿主的切换说明。重复请求得到已设置的结果，当前轮照常完成。显式改为不同强度时可以再切换 | `test/kernel/agent/commands/execution.test.ts` 覆盖重复调用、并发调用、回退和实际改动。临时实例用 Codex gpt-6.1-sol / low 验证纯切换和带后续任务的切换都只有两轮，飞书真机待验 |
| 27b | 验证码规则：验证码消息比索要验证码的消息早几十秒到（同一分钟或前一分钟） | 等待步骤立刻取到这条验证码并转发；两条都在时取最新的一条；更早的旧验证码不取 | 测试覆盖 |
| 27b1 | 同一群触发等回应、延时和等消息的规则。排队后改账号、收回空间权限或把规则挪到别处。再让成员自己的关注调用预查 | 三次等待都记本机账号。换人、换空间或失权后不能读群和接着做，其他账号的任务不会收到合并的消息。预查按成员的权限检查命令。见 `test/loops/rules/rule-accounts.test.ts` |
| 27c | 规则的 Agent 在触发消息的话题里发了要本人点的卡片，过很久再点 | 不提示“找不到对应的会话”，同一个 Agent 接着它的会话处理这次选择（提示里有新运行 id） | 测试覆盖，真机待验 |
| 27d | Agent 发“某工具需要授权”的通知（`tone: warning`），授权后用 `replaces` 更新 | 飞书卡片先是橙色，更新后同一张卡片变绿色；宿主自己的飞书授权提醒也一样 | 测试覆盖 |
| 27e | 设置 → 代你回复 → 有人找你，只勾“在那里回复了”；有人 @ 你，你已读但没回 | 过了等待时间照常分诊 | 测试覆盖（`ownerAlreadyHandled` 的信号开关） |
| 27f | 问答页底部“等你回答”里有一张带长代码块和多个按钮的审批 | 代码、按钮和输入框都在卡片框里，区域内滚动 | 网页待真机 |
| 27g | 报警群 5 分钟内来 5 张卡片（规则“分别回复”） | 第一张起一个运行；后面 4 张并进同一个排着的运行，它一次处理、每张卡片下各回一条，P0 先回 | 测试覆盖（合并），真机待验 |
| 27h | 助手交办编码，同一分支上次交办留着一项“在等本人”的修改项 | 新交办里这项先交给助手；旧卡片显示已失效；助手处理不了才用 settle_code_task 交给本人 | 测试覆盖 |
| 27i | 规则没勾完全访问、助手在 Agent 页开了完全访问，规则 Agent 跑一条要联网的命令 | 不进沙箱，一次成功 | 测试覆盖（参数），真机待验 |
| 27j | 唤醒的那一轮 `read_run` 上一轮 | 看到每条命令完成没有、输出末尾、“宿主允许操作”、结束时还没跑完的命令 | 测试覆盖 |
| 27k | 配了决策模型，盯着的群里来一批闲聊（“稍等”“收到”） | 不起完整运行，运行事件里是“预筛：这一批不用看”；有人 @ 你或机器人时照常处理；设置 → 渠道 → 机器人在群里，关掉“盯群”的预筛后每批都交给助手 | 测试覆盖，真机待验 |

## 远程浏览器的占用与显示环境（2026-11-13）

- 长期资料已经在一个远程会话中打开，再选择同一份并勾选“先关闭”：旧会话结束，新会话可打开；`close_running` 传给 aad。未勾选不关闭旧会话。
- 用 Chrome 打开一份测试长期资料，将“新开浏览器用”改成 Edge，再选择同一份资料。不勾选“先关闭”时，返回占用 PID，旧 Chrome 仍在。勾选后，aad 核对进程和资料目录，关闭该 Chrome，由 Edge 打开。Linux 上用可执行文件被替换的隔离 Edge 进程验证复制默认资料，同一浏览器但使用另一配置目录的进程仍在。清空测试进程的默认目录环境变量，只有它持有目标资料的监听套接字时，才认定它是锁的所有者。2026-11-23 用含修复的 aad 走 Web API 验收通过，包括本机残留锁、其他主机的锁和真实 Edge 默认资料的复制。
- 资料的 `SingletonLock` 指向本机已退出的 PID：勾选关闭后清理锁再启动；指向活着但与资料无关的 PID 或其他主机时，错误带 PID / 主机且不误杀。用真实浏览器占用独立测试资料，核对勾选关闭后原 PID 退出，新浏览器可用。
- Linux 后台服务没有 DISPLAY：网页禁用“在电脑桌面上也显示”，仍可无窗口打开；aad 在创建资料和结束占用进程前拒绝窗口启动。从桌面终端重启服务后，保留 DISPLAY、XAUTHORITY 等当前桌面环境。
- 浏览器提前退出时报告 stderr；只有没安装浏览器才换下一个，不掩盖启动失败。失败启动和正常关闭后的本次进程锁会释放。
- 自动回归：`test/adapters/remote/remote.test.ts`、`test/app/service-environment.test.ts`；aad 的 `launch::occupancy` 和启动失败测试。真实 Edge 验证过占用 PID 退出、残留锁恢复、同一资料立即重开和无 DISPLAY 时不关闭原浏览器；1440 / 390 截图与交互检查无横向溢出。后台服务真实接口打开长期资料、复制已有资料（有 / 无窗口）和关闭均返回 200。

## 一件事一条消息（2026-11-13）

同一件事不再一张卡片之后跟一条意思差不多的回复。

| 编号 | 怎么做 | 应该看到 | 状态 |
|---|---|---|---|
| 28a | 设置 → 代你回复 → 有人找你，群回复设为“草稿”；同事在群里 @ 你问一个能查的问题 | 只收到一张卡片：上面是提醒（结论、依据），下面是拟好的回复和“发送 / 不发”；点发送后提醒的正文还在，只有回复那段变成“已回复” | 测试覆盖（`test/loops/mentions/lark-mentions.test.ts`），真机待验 |
| 28b | 同上，但同事只是抄送你（别人已在处理） | 处理运行拟了回复后调用 `stay_quiet`：什么都不发，运行的 output 里 `mentionReply.dropped` 是那段草稿 | 测试覆盖（假 Agent） |
| 28c | 让助手做一件要你批准的事（“清理一下，给我确认参数”） | 只有一张审批卡片；助手这一轮的回答如果只是说“审批卡已发给你”或把参数再列一遍，就并进卡片里折起来的“这一轮的说明”，不另发；回答里有卡片上没有的新情况时照常另发 | 测试覆盖（`test/loops/chat/one-message.test.ts`），真机待验 |
| 28d | 编码交办做完（宿主发“交办完成”或“需求做完了”卡片） | 助手接手的那一轮只补卡片上没有的（判断、建议）；没有可补的就不发 | 测试覆盖（`hostToldOwner`、`mayStayQuiet`），真实模型待验 |
| 28e | 助手给交办设了“过一会儿看结果”的唤醒，正好在这一轮结束时醒来并汇报了结果 | 不再出现第二条“编码交办第 N 轮结束”的汇报；运行页那一轮的状态写“这一轮的结果 … 已经告诉本人了” | 测试覆盖（`reportedSince`） |
| 28f | 有人找你的事建了事项并设了复查，复查时别人还在跟、没有结果 | 复查安静结束，只更新事项；事情办完或办不成时才发一条 | 唤醒说明已改，真实模型待验 |

## 展示组件的版式（2026-11-14）

报告、周报这类回答下面的指标、结论和图表，在飞书卡片和网页上都画成同一种版式（docs/v2/adapters/lark-cards.md）。

| 编号 | 怎么做 | 应该看到 | 状态 |
|---|---|---|---|
| 42a | 在飞书里让助手“看一下这周的退款，出个周报”（数据来自它查到的记录） | 回复后的一张卡片：结论是需要关注时卡片头是橙色（否则灰色），第一块是浅灰底、带彩色图标的结论，接着是并排的指标块（标签、数值、带箭头的变化；退款率这类越少越好的指标上升显示红色），然后是图表和明细表格；消息列表里那一行是标题加结论 | 测试覆盖（`test/kernel/asks/ui-blocks.test.ts`），真机待验 |
| 42b | 同上，在飞书手机端和深色模式下看 | 指标块两个或三个一行、不挤字；底色、图标、图表在深色下都看得清；横向条形第一名在最上面 | 真机待验 |
| 42c | 让助手展示一个排行（`hbar`）和一个带目标线的柱状图 | 网页上条形按给的顺序从上往下，数值在条末端；目标线带“目标 N”标签，不压住第一条 | 本地开发实例上用 SDK 渲染器画过 |
| 42d | 网页问答里看折线图、面积图、饼图，鼠标移上去、用方向键 | 折线有竖线对准横坐标，离指针最近的线保持、其余变淡，提示框列出这一处所有系列的值；柱状指着的那根保持、其余变淡；饼图是一百根刻度的表盘，中间是合计，悬停时其他段变淡；纵轴刻度是整数，一个轴只用一种写法 | 本地开发实例上看过（1440、390 宽度，浅色和深色） |
| 42e | 结论色块里的文字带引用或加粗 | 网页上按 Markdown 显示，引用点开是材料抽屉；飞书里是卡片的 Markdown | 类型检查通过，网页待在问答页里看 |
| 42f | 飞书拒收某张展示卡片（字段不被支持） | 改发文字版和网页链接，日志里有“发卡片失败，改发文字” | 原有逻辑（`deliverViews`） |
| 42g | 让助手做一份上线前检查的结论，有几条检查结果、分支和轮次、一段完整记录、一张截图 | 回答下面的卡片：`fields` 是浅灰底的几列成对的值，`list` 每条前面是彩色标签、下一行灰字，有链接的标题能点开，`fold` 收起，截图显示在卡片里（地址取不到时是链接）；网页上同样的块，字号和间距和卡片正文一致 | 网页在开发实例上看过（1440、390 宽度，没有溢出）；飞书在卡片搭建工具里导入看过 `fields`、`list`；图片上传、真实 Agent 会不会用这些块没验 |
| 42h | 流程阶段卡住，飞书和网页上看那张卡 | 标题是阶段名，副标题是事项，右边红色“卡住了”标签，卡片头不着色；“卡点”是带图标的浅灰块，“依据”长时收起；事项流程页、在对话里讨论是一行小字链接，回答的按钮在它下面；网页上同样的布局，左边线是红色；回答后标签换成“已回答”等结果，原来的内容收进“当时的内容” | `test/loops/flows/flow-reconcile.test.ts`；网页开发实例上看过；飞书在卡片搭建工具里导入看过（折叠面板那里不显示） |
| 42i | 编码前的方案写好了，等本人确认 | 卡片标题“方案写好了”，副标题是交办，标签“等你确认”或“N 项要你定”；决定列成一条一行，新增、修改、重构、删除是不同颜色的标签，要你定的那条下面写问题；“看方案全文”是链接 | 网页开发实例和卡片搭建工具里看过；真实交办没走过 |

## 数据页（2026-11-15）

| # | 步骤 | 期望 | 状态 |
| --- | --- | --- | --- |
| 44a | 打开“数据”，切换 7 / 30 / 90 天、自定义日期，打开上一段与后台整理 | 日期按设置中的时区，最多 180 天；筛选进 URL；后台默认单列，不进用量与成本，成功率始终排除它；上一段同跨度 | `test/loops/insights/insights.test.ts` 覆盖日期、夏令时、后台、比较；页面交互与类型检查通过 |
| 44b | 用包含问答、Agent、编码、评审、找人、整理的示例库打开各板块 | 场景表覆盖所有 RunKind；场景、空间、档案或角色、会话、后端和模型次数可查；每个数字与图表数据点能点到同筛选的记录清单，比例列分母 | 数据页专项测试；SQLite 查询计划及字节码确认从 runs_insights 取值，无运行表字段读取或请求期 JSON 解析 |
| 44c | 有人找你的运行含预筛、分诊 ignore、处理、合并和等待重试 | 计首次批次，排除 waited>0；旁支单列，主路径只含逐步经过的批次；通知结果不纳入静默、替换和捆绑容器；未标注单列 | 种子库验证漏斗各步；详细口径见 flows §10.6；真实库核对待部署后做 |
| 44d | 访客运行中有 answer、ignore；本人样本有 owner_reply_at | 直接提问均计数，只有完成的 answer 计回答用时；按 trigger_by 去重身份；任一方不足 10 个有效用时样本不画比较条，双方各 10 个时显示两个中位数条及样本数 | 专项测试覆盖中位数、P90、样本门槛与拒答 / 忽略排除 |
| 44e | 查看反馈、草稿、评审、抽检、复盘和决策 | 反馈率按有反馈的不同运行，草稿照发率排除 auto；按 check_name 计采纳与拒绝，未裁决 / 合并不进分母；写作 / 定级抽检分开；没核完排除；决策口径同 decisionReport | 专项测试覆盖反馈、裁决、草稿、抽检、复盘、降低与漏看 |
| 44f | 看多轮交办和知识数据 | 交办按首轮合并续轮，轮数与用时用中位数；页面阅读标全部用途，约定命中标累计；召回按 purpose 及 used 计；不补造阶段、技能调用和缺口统计 | 专项测试覆盖交办与召回；页面 / 约定的数据限制见 flows §10.6；阶段指标随 flows 补入 |
| 44g | 用成员令牌请求 /api/insights、明细与 Markdown / CSV 导出；随后撤销空间权限 | 只见自己的可读运行，共享空间中别人的不出现；权限变动不会复用旧缓存；访客问题、答案、通知和决策材料不出现在序列化结果里 | 数据页与 permissions 专项回归；三个接口均注册 self；peer insights 只读、返回相同汇总 |
| 44h | 空库打开，或让单一板块的表读取失败；填写 / 清空估算 | 各板块有具体空态，加载用 Skeleton；单一错误不清空其他部分；估算默认空，只存浏览器，填写假设后标明估算；导出有空态和口径 | 专项测试验证空态、分段错误、两种导出；浏览器验证估算重载保持 |
| 44i | 在虚构示例库上检查 1440 / 390 宽、浅色 / 深色；打开数字明细 | 两种宽度都无文档级横向溢出，SVG 支持键盘读数及表格替代，长明细用 VirtualList，跳转保留 URL；无浏览器脚本错误 | 临时截图与 Playwright 四组合通过，宽度分别为 1440/1440、390/390；临时截图用后删除，不刷新文档截图 |

专项命令：`npx vitest run test/loops/insights/insights.test.ts test/esm.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts --maxWorkers=2 --configLoader native --cache=false`：4 个文件、46 项通过、0 失败、1 项既有跳过（其中数据页 18 项，权限 16 项，ESM 1 项，完整拉取 11 项通过、1 项跳过）；后端 `npx tsc --noEmit -p .` 通过。网页使用临时复制 `web/tsconfig.json` 的配置，仅增加 `vueCompilerOptions.globalTypesPath = "./.insights-global.d.ts"`，运行 `npx vue-tsc --noEmit -p web/.insights-tsconfig.json` 通过，随后删除配置和生成的类型文件。截图命令为 `ROUTES=/insights?from=2026-11-01&to=2026-11-15 node scripts/screens.ts http://127.0.0.1:5189 .insights-screens`（PowerShell 用 `$env:ROUTES` 设置）；另用 Playwright 检查浅深色、横向宽度、数字跳转与估算持久化。没有运行全套检查，没有提交或刷新文档截图。

规模验证使用独立的虚构库，15,501 条运行（每条含大段示例输入）与 40,953 条召回；请求从覆盖索引读取。最初冷请求约 6 秒，发现逐行创建时区格式化器开销后，改为复用格式化器、一次分组日 / 周与交办轮次，最终三次冷请求为 342 / 348 / 333 毫秒，同筛选缓存命中 0.52 毫秒。这个数字只描述合成库，不代替真实库的效果验收。无汇总表、触发器、后台任务或新增依赖。

## 学本人怎么回、知识库的文档归位、表格与提示块、触发人、设置页（2026-11-14）

| # | 步骤 | 期望 | 状态 |
| --- | --- | --- | --- |
| 43a | 有人找你的草稿卡片上选“内容不合适”（或“没有结论”“不用回”“我自己回”），点“不发” | 卡片变成“没有回复”，写明原因；`reply_samples` 里这条的 `decision = dropped`、`reason` 是点的那一项；设置 → 代你回复 → 有人找你 的统计里“没发”和原因各加一 | `test/loops/mentions/reply-learn.test.ts` 覆盖记录与统计；真实卡片的按钮回调待验 |
| 43b | 同一个人之后又找本人，交给助手处理 | 处理运行的任务里有“本人以往怎么回”：近 60 天草稿的去向、这个人上次的问题和本人实际回的话（或“本人没回”）；分诊材料里有“本人以往回不回”一行 | `test/loops/mentions/reply-learn.test.ts`；真实模型下草稿是否变短、少拟待看几天的统计 |
| 43c | 本人自己的回复攒到 5 条以后，助手拟了一段远长于平时的回复 | `reply_to_asker` 第一次被拒，提示本人通常多少字、让它改短；原样再交一次通过 | 代码检查；待真机 |
| 43d | 本人在对方消息后 24 小时内自己在那个会话里回了话（不带 `/ai` 署名的） | 样本的 `owner_reply` 是这段话；过了 24 小时没回的记为“没回”；omem 替本人发出的带署名回复不算本人自己的话 | `test/loops/mentions/reply-learn.test.ts` |
| 43d1 | 飞书私聊的回复设为草稿，“连续照发”设 3；连着三次草稿都不改直接点发送 | 第三次之后收到一条询问：最近 3 次都原样发了，以后直接发还是继续先看；选“直接发，发完告诉我”后 设置 → 代你回复 → 有人找你 里私聊变成自动，群里不变。设置冲突或写入失败时仍用草稿，原卡可重试，成功时同时点两次也只记一条升档审计。选“继续先给我看”不变，30 天内不再问；中间有一次改了再发，次数重新数 | `test/loops/mentions/reply-ladder.test.ts`；待真机 |
| 43d2 | 自动回复之后，在给你的那条提醒上回一个不满意的表情 | 这一类会话立刻改回草稿，收到一条不急的通知说明改了什么；没有新增“以后不再提醒”的规则；回复是你自己点发送的那种提醒，表情照旧只算对提醒的反馈 | `test/loops/mentions/reply-ladder.test.ts`；待真机 |
| 43d3 | 一个时点攒了 15 条不急的通知 | 一份清单，标题写 15 条，正文只列最新的 12 条，每行是标题加一句它说了什么（标题能点开对应页面），末尾写“更早的 3 条在网页的通知里”；15 条都算已送达 | `test/kernel/asks/notify/notify-later.test.ts` |
| 43d4 | 白天让一次知识库读取跑完（或等一场会议的记录保存） | 网页通知里有“飞书知识库读取完成”这条，不算未读；飞书里没有收到消息 | `test/kernel/asks/notify/notification-card.test.ts`、`test/kernel/asks/notify/notify-later.test.ts`、`test/kernel/modules/providers/plugin-notifier.test.ts` |
| 43d5 | 让同一条规则几分钟内失败两次 | 飞书里只有一条“规则「x」执行失败”，第二次把它改成“…（第 2 次）”，正文是第二次的情况加一行“HH:MM 以来第 2 次”，按钮打开第二次的运行；6 小时后再失败才新发一条 | `test/loops/rules/rule-failures.test.ts`、`test/kernel/asks/notify/notification-card.test.ts` |
| 43d6 | 同一天进两场没开 AI 纪要的会；在第二场里打开 AI 纪要 | 两场各收到一条“会议「x」：机器人没能入会”，标题里没有“第 2 次”；同一场会里每分钟的重试不再提醒；第二场打开 AI 纪要后机器人进会，第二场那张卡片变成绿色的“已入会”，第一场那张不变，没有另外的新消息 | `test/adapters/channels/lark/meeting-rules.test.ts`；待真机 |
| 43d7 | 回答一条提问卡片，而提问的后台任务已经结束、接不上 | 原卡片“已选：…”下面写着“回答记下了。提问的任务已经结束，需要接着做时在对话里说一声。”；没有另外收到“已记下你的回答”的消息 | `test/kernel/asks/asks.test.ts`；待真机 |
| 43d8 | 本人作为审批人的命令审批卡片放到过期（提问的运行已结束） | 卡片变成已过期；没有另外收到“命令审批有了结果”；审批人是别人时，这条在下一个通知时点和别的进展一起来 | `test/kernel/agent/commands/command-approval-receipt.test.ts` |
| 43d9 | 成员小林回答了本人的助手问他的问题，而提问的后台任务已经结束 | 本人收到的通知标题是“小林 回答了「问题的第一行」”，正文有问题、回答和“提问的任务已经结束；需要接着做时在对话里说一声”，没有提问 id 和工具名 | `test/kernel/asks/asks.test.ts` |
| 43d10 | 等一晚的整理提出建议（或让 Agent 发一条正文里写了事项 id、规则 id 的通知） | “夜间整理的建议”不在半夜也不在免打扰结束时单独推，在早上的通知时点和别的进展一起来；正文里是事项、规则的名字（网页上能点开），没有 `i…`、`rule…`、`r…` 这类 id | `test/kernel/asks/asks.test.ts`；真实 Agent 待验 |
| 43e | 知识库《研发知识库》归入项目 A；在项目 B 的空间里导入一篇文档，它链接了这个知识库的一页 | 被链接的那页落在项目 A（归属方式“采集入口”，原因写所在知识库），项目 B 的文档里的链接照常能点开；再次导入不重复读 | `test/context/sources/kb-home.test.ts` 覆盖归属与别处采集；链接跟读的整条路径待真机 |
| 43e1 | 新配置下 scout 同时建议归入、忽略、新建与先放着 | safe 只应用前两种；新建等确认，暂放只记录；通知分别统计，已应用的可 reset；旧 true/false 分别变 all/off | `test/adapters/channels/lark/docs/lark-knowledge.test.ts` |
| 43f | 材料 → 知识库页 | 已归入的知识库下面写着“另有 N 篇在别的空间：个人 x、项目 B y”；点“收回”先看到移动几篇、合并几篇、本人手动放的几篇不动，确认后执行；`omem peer call <设备> lark-kb-home` 默认只列出 | `test/context/sources/kb-home.test.ts`；页面待真机 |
| 43g | 材料目录树里，知识库的一个目录行菜单 →“放在”选另一个业务空间 | 这个目录下已读的文档移到那个空间，以后读进来的也放那里；选回“跟随知识库”移回；目录行以外的文档不动 | `test/context/sources/kb-home.test.ts` |
| 43h | 打开一篇有五列文字表格的飞书文档（材料页和引用抽屉） | 每列按内容分到宽度，长文字列不少于十个字宽；比正文宽的表格在自己的框里横向滚动，不把列压成两三个字 | 本地开发实例上 1440 和 390 宽度看过 |
| 43i | 文档里的高亮块（callout）和分栏 | 高亮块是带底色的圆角块，表情在左、文字在右，带颜色的按色系显示；分栏并排，手机宽度上下排 | 同上 |
| 43j | 从 Wiki 页面的引用跳到材料页，在左边目录树里往下滚 | 目录一直补行，下面没有大段空白 | 代码检查（虚拟列表每次更新重新找滚动容器）；待真机 |
| 43k2 | 同事 @ 你，分诊交给主助手查；它设了唤醒，之后唤醒运行跑完；另把 设置 → 代你回复 → 有人找你 的“交给助手查”调成今天已用的次数，再让人 @ 你一次 | mention 运行的结果分行写“做法：…（把握 …）”“交给：…”，没有裸的运行 id，处理运行出现在“后续任务”里（安静结束的也在），在运行列表搜它的完整 id 搜得到；唤醒运行的触发写“同事 · 接着「有人找你」的唤醒”，“触发人”里这位同事的次数不含唤醒；超过次数时提醒写“交给助手查已到每天 N 次的上限”并带设置链接 | 2026-11-18 `test/loops/mentions/lark-mentions.test.ts`、`test/kernel/runs/run-trigger.test.ts`；页面待看 |
| 43k | 别人私聊机器人提问后看运行页 | 列表里这条运行第二行有“小王 · 访客提问”；“触发人”下拉里有小王和近 30 天的次数，选中后只剩他触发的运行（含由这些运行引起的后续运行）；详情头部“触发：小王 · 访客提问 · 私聊机器人”，点名字等于按他筛选 | `test/kernel/runs/run-trigger.test.ts`；页面待真机 |
| 43l | 设置页 | 左边按“知识 / AI 与任务 / 渠道与协作 / 系统”分组的分类，右边是当前分类的卡片目录（点了滚到那张卡片，滚动时高亮所在的一张）；长说明只显示一行，末尾的 ⓘ 悬停或点开看全文；390 宽度分类变成横向滚动的一行，没有横向溢出 | 本地开发实例上 1440 和 390 宽度看过 |
| 43m | 成员在 账号 → 我的助手 → 新建助手 →“用飞书创建机器人”，填名字和“做什么”，点下一步 | 页面给出飞书链接；在飞书里确认后，列表里出现这个助手（已连接），成员收到“助手已建好”的通知；成员私聊它，运行以成员的身份跑（运行页触发人是他）；主人在 设置 → 渠道 → 助手 里看到“小王的”助手 | `test/loops/chat/assistants.test.ts` 覆盖归属、权限和每日次数；扫码创建待真机 |
| 43m2 | 成员在“我的助手”里扫码更新，另用实例主人、管理员和其他成员试同一接口。扫码过程中停用账号、换应用或移除助手 | 只有助手的主人能更新，结果只通知他。绑定变化时不写密钥，不报成功。实例主人仍能调每日次数，不能替成员改 `open_id` | `test/adapters/channels/lark/bot-scan.test.ts`、`test/loops/chat/assistants.test.ts`，飞书回调使用模拟数据 |
| 43n | 主人给一个助手设每天 2 次，成员当天第三次找它 | 不起运行，机器人回“这个助手今天的次数用完了” | `test/loops/chat/assistants.test.ts` |
| 43o | 两台 omem 配对后，在对方的 设置 → 设备 里给这台的共享选“可以请教的 Agent：助理，每天 5 次”；这台等十分钟或点“重新问一遍” | 这台的 设置 → 设备 最上面“网络里的 omem”里对方一行写着“可以请教：assistant@对方”和共享的空间；这台助手的运行页“看提示词”里有“网络里的其他 omem”一节，只有一句：对方的名字和共享的空间，不列 Agent；对助手说“列一下能请教的 Agent”，`list_agents` 的结果末尾列出 `assistant@对方`。把对方关掉再等十分钟：新的一轮提示词里没有这一节，`list_agents` 里对方标“这会儿连不上” | `test/kernel/peers/mesh.test.ts`（名片按授权、常驻说明、连不上时不写）；页面待真机 |
| 43p | 在这台对助手说“问问对方的助理：一线城市住宿标准是多少” | 助手调用 `ask_agent(name: "assistant@对方")`；对方那台出现一条触发方式为“同伴设备”的运行（访客角色，只读）；回答回到这台，引用点开是本机的镜像材料；超过每天次数时助手收到“次数用完了” | `test/kernel/peers/mesh.test.ts`（真实 ACP 路径）；真实模型待验 |
| 43q | 对方在给这台的共享下面选“可以借用的 AI：某个 ACP 后端，每天 3 次”；这台在 设置 → 设备 里勾选对方的这个 Agent，并把它排进换后端的顺序 | 这台的后端排队或额度用完时运行换到借来的后端：模型在对方那台跑，工具调用仍落在这台的运行里；第 4 次连接被拒，按顺序换下一个；对方名片上“可借的 AI”的剩余次数递减 | `test/kernel/peers/mesh.test.ts`（授权、次数、名片）；整条换后端的路径待真机 |
| 43r | 空间设置里勾“仅本机”，再试着把它共享给别的 omem，或在它里面跑一次会换到借来后端的运行 | 共享被拒（“设了仅本机”）；运行跳过别人借出的后端，只在本机的后端之间换；一开始就指定借来的后端时报错说明 | `test/kernel/peers/mesh.test.ts`（共享被拒、判定函数）；运行里的跳过待真机 |
| 43s | 笔记本关注并同步了常驻那台的一个空间；在笔记本上、这个镜像空间里让助手记一条记忆（引用镜像里的一篇文档） | 记忆写在常驻那台的空间里，引用的是那台的材料 id；笔记本上同步回来一条，没有第二份；工具的回答写明“主在某台：已写在那边并同步回来” | `test/kernel/peers/mesh-write.test.ts`（两个节点）；真实设备待验 |
| 43t | 断开常驻那台后在镜像空间里再记一条；恢复后等下一次定时同步（或 设置 → 设备 → 发件箱 →“现在补发”） | 断开时工具回答“放进了发件箱”，设置 → 设备 出现发件箱和这一条；恢复后补发成功，两台都有这条记忆，发件箱清空；主拒绝的标“被拒”并通知 | `test/kernel/peers/mesh-write.test.ts`（进发件箱、补发）；被拒的通知待真机 |
| 43u | `omem peer backup <设备> --to <目录>`，本机服务在运行；白天断开到那台设备的网络，晚上恢复 | 断开期间 `omem peer backup` 显示“最近一次没连上”，不报错不提醒；恢复后 20 分钟内自动拉取，显示“上次成功”和带来了什么；`omem --home <目录> serve --no-background` 能打开这份数据，日志里没有定时任务和采集 | `test/kernel/peers/peer-backup.test.ts`（真实拉取、连不上、恢复）；真实设备和经中间设备转发待验 |
| 43v | 对大库连续两次 `omem peer pull <设备> --to <目录>`，中间新增材料并只改另一份材料的可见范围 | 来源端不生成明文副本。第二次只传变过的材料和运行事件，旧材料的引用仍能换算。`--full` 从头拉取 | `test/kernel/peers/pull-incremental.test.ts` 和 `pull-range.test.ts`。2026-12-29 临时库导出 128 MiB 运行记录时并发修改材料，源库写入成功，接收端保留修改前的内容。多 GB 数据待真机 |
| 43v1 | 拉取大库，检查接收端临时库、回滚日志和预览。让合并在后续批次失败 | 临时库和回滚日志都加密。预览可在本机只读连接上完成。跨批撤销先于新条目生效。失败时主合并事务全部回滚 | `test/kernel/peers/secure/import-batches.test.ts`。2026-12-29 本机 Linux，V8 老生代上限 320 MiB。Node 24 分别合并 1 GiB 长事件和 1,048,576 条短事件，引用全部核对，接收进程峰值分别为 700 和 586 MiB。Node 22 覆盖恢复 512 MiB 事件通过。极低内存限制下仍可能耗尽内存。跨平台待验 |
| 43v2 | 下载中断后恢复网络，待来源端生成完快照后重启两端，重新运行相同拉取。再试 `--memory-only` 和断点过期。检查中文文件名 | 按已收到的字节续传，连续 15 分钟没数据才停。密钥只留内存或断点过期时重新下载，不用重新配对。成功后两端清除密文和临时密钥，中文文件名原样 | `test/kernel/peers/pull-resume.test.ts`、`pull-import.test.ts`。2026-12-29 本机两端进程及独立 Linux 钥匙串实测，退出后从 140288 字节续传并校验 6 MiB 文件。跨机、Windows 和 macOS 钥匙串待验 |
| 43v2a | 只改大文件中间几个字节。比对两次传输量、最终哈希和 Git 暂存区。断在第 501 个附件，再重启两端 | 本机已有的块不重传。接收端没有明文临时文件。独立的仓库副本保留工作区和暂存内容。已收完的批次从密文重建 | `test/kernel/peers/assets/`、`pull-resume.test.ts`。2026-12-29 Linux，Node 22 打包版用本机 SSH 替身传 1 GiB 仓库文件，第二次复用 1,023 块，接收进程峰值 472 MiB。Node 24 另验 512 MiB 知识库文件、运行产物和 256 MiB 附件。跨机待验 |
| 43v2b | 把备份目录里 `omem.db` 的 `user_version` 改成 291（比迁移基线旧），再备份一次 | 旧库改名 `omem.db.v291` 留着，拉到一份完整的新库，通知一条“<设备> 的备份重新拉了一份”；再备份一次按平常合并 | `test/kernel/peers/peer-backup.test.ts` |
| 43v2b1 | 设备有已核实的知识预期、题组、报告和未完成的线索，同时有分批工作文件 | 普通拉取的快照无评测表数据。设备专用备份含预期、题组和报告，再备份能同步删除。两者都不带评测线索与工作清单 | `test/kernel/peers/pull-complete.test.ts`、`test/kernel/peers/pull-incremental.test.ts` |
| 43v2c | 两台都是新版本，`omem peer backup <设备> --now`；在那台上改一次判断方案、删一道评测题，再备份一次 | 备份目录里有对方的凭据类型、判断方案改动和评测题（含 `evals/`），第二次后和对方一致；直接 `peer pull` 不带这些。对方是旧版本时说明先更新对方，备份里原有的不动 |
| 43v2d | 两台都是新版本，备份过一次以后，在对方那台把几份没再变过的材料设成“不进检索”，再备份一次 | 备份里这几份也不进检索；两边都标过的，后标的算数 | `test/kernel/peers/pull-range.test.ts` |
| 43v3 | 设了自动备份的设备上，让拉取连续失败（如把备份目录所在磁盘写满） | 第 3 次失败后通知一次“<设备> 的备份连续 3 次没拉下来”，正文带最后的报错；`omem peer backup` 的状态里是同一条报错；之后的自动重试间隔逐次变长（最久 6 小时），`--now` 立即重试；成功一次后计数清零 | `test/kernel/peers/peer-backup.test.ts` |
| 43v4 | 在没有飞书机器人的设备上设自动备份，被备份的设备有机器人，让拉取连续失败 3 次 | 这台的通知列表里一条；本人的飞书上同时收到“<设备> 的备份连续 3 次没拉下来（<这台> 上的备份）”；被备份的设备连不上时由另一台配对的、有机器人的设备发；这台的服务日志写明由哪台发出，都发不出时也写一行 | `test/kernel/peers/peer-backup.test.ts` |
| 43v-relay | 配对后在中间设备运行 `omem peer mode relay`，重启服务 | 直连和反向连接都能转发。未带凭据的远程请求被拒。本机的问答、运行、额度刷新和快照接口不可用，错过的备份不补跑。 | `test/kernel/peers/peer-back.test.ts`、`node-mode.test.ts` |
| 43v5 | 设了自动备份的设备上，设置 → 设备 → 这台的用途 选“仅备份”，再 `omem service restart` | 保存时提示“这台的用途（渠道和后台循环）要重启服务后才生效”；之后定时任务页除自动备份外没有下次时间，日志里只有“仅备份：……”和备份，没有整理、巡检和飞书；排队的后台运行一直是排队，运行页的排队原因是“这台只做备份”；配对的设备用这台的 Agent 照常能跑一轮，把这台登记成研究执行环境后派来的试验照常开始；改回“完整”后排队的后台运行开始跑 | `test/kernel/peers/node-mode.test.ts`；重启后的部分待在真实备份机上验 |
| 43w | 分别读 float32 和 int8 向量，比较排序和快照。停服后运行 `omem db vacuum` | 两种格式的检索结果一致，已有快照仍有效。停服后可回收空闲页，运行时拒绝 vacuum | `test/context/search/vectors.test.ts`，大库 vacuum 待真机 |

改进循环专项验证（2026-11-15）：`npx vitest run test/loops/improve/improve.test.ts test/kernel/tools/tool-help.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts --maxWorkers=2 --configLoader native --no-cache`，54 通过、0 失败、1 项既有跳过；后端 `npx tsc --noEmit -p .` 通过。标准 Vitest 配置加载和前端类型检查会尝试在共享 node_modules 写缓存，当前环境拒写，因此 Vitest 用 native 配置加载且关闭缓存；Vue 用继承 `web/tsconfig.json` 的临时配置，仅把 globalTypesPath 指向工作区临时文件，`npx vue-tsc --noEmit -p web/.improve-tsconfig.json` 通过，临时文件随后删除。按本次任务约束未跑全量检查，未提交。真实 Codex（gpt-6.1-sol、low）工具试用因子进程找不到 Codex home 而未能启动；仍需实际部署后验证。默认主助手还需单独授予 `group:improve`，本切片未改内置角色或技能正文。

## 事项流程网页（2026-11-15）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| 45a | 打开有适用定义、无流程的事项；打开无适用定义的事项 | 前者仅一行建议，开始前逐段说明；后者“用流程推进…”列出全部有效定义，不出现大空卡 | HTTP 适用清单测试；演示库浏览器核验开始 |
| 45b | 打开需求交付停在推送的事项，选澄清 / 方案 / 编码 | 阶段按定义顺序，四色顶边；显示用时、等待与尝试次数；选段展示说明、承担者、对象、依据和最近进展；材料开引用抽屉，运行和方案跳现有页面 | `test/loops/flows/flow-web.test.ts`；1440 / 390、浅 / 深色四组合浏览器核验，材料抽屉通过 |
| 45c | 开始、暂缓、完成本人阶段、跳过、完成确认、处理卡住、重开和停止 | 当前待办无需点阶段就显示；写入期间禁用按钮，错误就地提示；跳过 / 手动完成 / 重开必须说明；停止确认；结束后无待办卡片，保留经过，可重开 | HTTP 动作与权限回归；浏览器核验开始、暂缓、原因必填、跳过、完成、重开和停止；“还不行”使用 reopen 的差异见 loops/flows.md |
| 45d | 打开“规则 → 流程”，新建、改错 YAML、修正、保存、删除 | 两段带注释模板；服务器校验文字预览与默认前提；无效或未改动不能保存；已有 id 不可改；切换 / 离页提示未保存修改；删除确认，不改变已开始事项 | HTTP 校验合法 / 非法 / 默认字段 / 主人权限；浏览器验证编辑、保存与删除 |
| 45e | 成员访问校验、定义写入、不可读事项；访问别人的可读事项 | 校验和定义写入限主人；不可读事项 404；事项动作限事项本人且空间可写；列表无越权阶段信息，别人的详情不显示操作按钮 | `test/loops/flows/flows-http.test.ts`、`test/kernel/identity/permissions.test.ts`；只读按钮随已有事项 userId 与当前账号范围判断 |
| 45f | 流程里放一个由助手承担、`done: confirm` 的“验证”阶段，事项有需求点。轮到它时让助手在测试环境按需求点逐条做，材料里有测试账号（固定手机号加固定验证码或密码） | 运行用 `report_tests` 交每条的结果（需求点、通过 / 没通过 / 没做、怎么测的、做了什么、截图或录屏）；它用材料里的测试账号自己登录；账号不够、或要登录真人在用的账号时报卡住并写明等谁。记录、截图和录屏里没有密码和验证码。事项页选中“验证”阶段，下面是“逐条的结果”：没通过的排在前面并展开，点开每条能看截图和录屏，没交产物的写着“没有交截图或录屏”；阶段停在“做完了，确认吗？”等你，你确认后才往下走，点“还不行”写原因就重做 | `test/loops/flows/flows.test.ts`（视图里的用例与产物）；真实 Agent、桌面自动化和测试环境未验证 |
| 45f | 看事项列表及由流程触发的运行 | 列表标题旁出现当前阶段或“等你：推送”；已结束流程不再有标签；触发显示“流程”并可回事项 | 一次 join / 窗口查询每事项取一阶段，HTTP 测试覆盖运行 / 等待 / 完成 / 停止；运行链接代码与类型检查 |
| 45f1 | owner / wait 阶段配置 git.pushed 或 git.merged，关联已应用交办；分别在推送前、全部仓库推送后、只推一个仓库、合入目标分支后检查；未应用、无远端及远端不可读时重复巡检，再手动完成 | 仅所有应用提交均被相应远端分支包含时 host 完成该段并按原关卡推进；未满足保持 doing、相同原因不重复追加，远端十分钟限频且总超时十五秒；视图有 waitingSignal，手动完成仍可用；本机信号只留三十天，不传播到其他设备；run / object 信号定义报中文错误 | `test/loops/flows/flow-signals.test.ts` 的真 Git / 本地裸远端、指定流程及权限回归和 tsc；网页接入未做 |
| 45f-1 | 一份含只做一次阶段的流程设 `repeat.from`，手动走三轮；上一轮没完时开始下一轮 | 默认手动，未完成拒绝；前置阶段保留，重复段重置；视图能读最近 10 轮结果，日志带轮次；停止后不再开轮 | `test/loops/flows/flow-rounds.test.ts` |
| 45f-2 | 设置 `done / day / [tue, fri]`；连续自动转；停机错过周二 | 自动推进到上限先问本人，并行阶段也要等。第一段指定的确认人仍需放行。日期用配置时区，未完成不重叠，错过日子不补跑，不在周三开周二的轮 | `test/loops/flows/flow-rounds.test.ts`、`test/loops/flows/flow-timing.test.ts` |
| 45f-3 | 运行阶段指定档位或 AI；不配档位、配错、模型每日额度或账号额度用完；额度在排队期间变化 | execution 带流程来源和原因；缺档位沿用自身 AI，一段一轮只记一次；不可用卡住，额度等恢复，不回退到其他模型；运行返回额度错误也不升档 | `test/loops/flows/flow-rounds.test.ts`、`test/loops/flows/flows-http.test.ts`（worker 传 execution） |
| 45f-4 | 阶段加 at、普通 / 跨午夜 window，推进至前后边界，检查其他时区和夏令时 | 未到留未开始且返回下次时刻，巡检到点开始；含起点、不含终点；已运行的不因离开窗口停止 | `test/loops/flows/flow-timing.test.ts`、排队复查测试 |
| 45f-5 | 运行用满分钟预算；未交结果结束，或报告 blocked 且 unsure；同轮重开与新轮 | 预算用满取消并卡住，迟交不能绕过；升档带结论 / 错误重做，用完卡住，同轮重开不清计数，新轮重置；trials 只保存 | `test/loops/flows/flow-rounds.test.ts` |
| 45f-6 | 本人 / 其他成员调用 round 与预算接口；校验新字段；从另一设备拉取 | 写入限事项本人且空间可写；预算只改副本，视图与校验返回新增人话；历史快照和日志随事项拉取、引用映射不丢 | `test/loops/flows/flows-http.test.ts`、`test/kernel/config/config-merge.test.ts`、`test/kernel/peers/pull-complete.test.ts` |
| 45g | 用示例商城演示库打开两页及定义编辑器，检查 1440 / 390、浅 / 深色 | 无横向溢出；窄屏阶段换行、编辑器上下排列；无页面脚本错误 | `scripts/screens.ts` 八张临时截图、编辑器四张截图与 Playwright 尺寸断言；仅保留 `site/public/screens/item-flow.png` |

验证命令：

- `npx vitest run test/loops/flows/flow-web.test.ts test/loops/flows/flows-http.test.ts test/esm.test.ts test/kernel/identity/permissions.test.ts --maxWorkers=2 --configLoader native --cache=false`：28 项通过（4 个文件）；未运行全套测试。
- `npx tsc --noEmit -p .`：通过。
- `npx vue-tsc --noEmit -p web/.flows-tsconfig.json`：通过；临时配置继承 `./tsconfig.json`，`vueCompilerOptions.globalTypesPath` 指向 `./.flows-global-types.d.ts`，两文件随后删除。
- `npx vite build --config web/vite.config.ts --configLoader native`：原配置的 `./vite-plugin-pages` 无后缀，Node native loader 不能加载。临时复制为 `web/.flows-vite.config.ts`，只将该导入补成 `.ts`，`npx vite build --config web/.flows-vite.config.ts --configLoader native` 通过；临时配置及构建产物随后删除，没有写 node_modules。
- `node scripts/doc-screens.ts --only=item-flow`：只生成这一张 1440 宽文档截图。`node scripts/doc-screens.ts --serve`：提供虚构演示库，验证结束关闭并删除演示目录。
- 对演示地址执行 `node scripts/screens.ts <演示地址> .flows-screens/light` 与 `node scripts/screens.ts <演示地址> .flows-screens/dark`；`ROUTES` 指向演示事项与 `/flows`，`SCHEME=light|dark`，`CHROMIUM` 指向本机 Edge；默认宽度 1440、390。两页八张截图通过并删除。
- `node .flows-browser.mjs <演示地址> <演示事项id>`：临时 Playwright 验证编辑器、材料抽屉与动作，含横向溢出断言，运行后删除脚本与截图。真实 Agent / 飞书未在本次网页验证范围内；未提交或操作仓库 Git 状态。

11-15 两个页面重做版式后（阶段条、列表加详情的定义页），在本地预览用 1440、390 宽和深色核对，没有横向溢出；`test/loops/flows/flows.test.ts`、`test/loops/flows/flows-http.test.ts`、`test/loops/flows/flow-web.test.ts` 39 项通过。阶段条和列表加详情的约定写进了 `.agents/skills/omem-design/SKILL.md`。

11-15 研究第一期的服务端检查（45f-1 至 45f-6）：

- `npx vitest run test/loops/flows/flow-rounds.test.ts test/loops/flows/flow-timing.test.ts test/loops/flows/flows.test.ts test/loops/flows/flows-http.test.ts test/esm.test.ts test/kernel/tools/tool-help.test.ts test/kernel/identity/permissions.test.ts test/kernel/peers/pull-complete.test.ts test/kernel/config/config-merge.test.ts --maxWorkers=2 --configLoader native --cache=false`：`Test Files 9 passed (9)`，`Tests 96 passed | 1 skipped (97)`；跳过的是原有的 Windows SSH 拉取用例。
- `npx tsc --noEmit -p .`：退出码 0，无类型错误。未跑全量测试或 vue-tsc，未修改网页。
- 真实 Codex gpt-6.1-sol / low：在隔离的临时事项和工具服务上尝试两步（blocked + unsure → 升档，done + 依据），CLI 在第一步调用模型前退出，原因为 `Could not find home directory`；退出码 1，真实模型与工具行为未验成，临时脚本和数据已删除。假 Agent 的 worker / 工具链路和 execution 传递由 HTTP 测试覆盖。

### 后端网络条件专项验证（2026-11-16）

网络条件结合本地 HTTP 服务与真实假 ACP 进程验证：一小时缓存、并发合并、地区与 IPv4 / IPv6 允许列表、HTTP 代理与 HTTPS CONNECT 拒绝、不合法响应、旧探测响应失效、慢探测期间继续监控本地 TUN、用户取消、只限制新执行、普通 / 复用后台会话 / 对话的中断接手、写入说明、会话清理延后及后端身份、本人权限与配置持久化。`test/kernel/agent/sandbox/network-policy.test.ts` 新增 14 项。相关运行、对话、容量、选型、远端 ACP、额度、配置合并、权限共 10 个文件的回归 78 项通过；后续会话清理修正另跑网络条件及三个清理 / 后台会话文件，40 项通过。类型检查、应用构建、文档站构建均通过。

浏览器走通添加条件、多选后端与地区、保存、手动出口检查、切换代理和 JSON 字段、取消删除；1440 / 390 两种宽度检查无横向溢出。`node scripts/check-composition.ts` 通过。文档截图为虚构出口和网卡，仅生成 `ai-network-conditions` 与 `ai-network-conditions-mobile`。

全量 `pnpm run check` 的最后一次测试为 2101 通过、4 失败。其中 `test/loops/coding/git/code-git.test.ts` 的非快进推送提示、`test/kernel/peers/peer-tools.test.ts` 的工具分类、`test/kernel/identity/shares.test.ts` 的响应字段，在修改前的 `f8798b20a` 独立检出中同样失败；另一项 `test/adapters/backends/doubao/doubao-steps.test.ts` 为 20 秒超时，单独重跑当前版本与基线均通过。前一轮全量检查中的 `test/adapters/channels/lark/lark-answers.test.ts` 话题思考气泡失败也在基线复现，后一轮通过。没有改动这些既有问题；全量检查因此未通过，构建单独验证。真实 TUN 故障及恢复仍需在部署机器验收，未中断本机网络或连接真实模型账号。

### 同目标 IPv6 与 DNS 配置诊断验证（2026-11-17）

`test/kernel/agent/sandbox/network-policy.test.ts` 现为 19 项，另有 `test/kernel/http/network-diagnostics.test.ts` 3 项。覆盖同目标 IPv6 已观察到的地区不符、无 AAAA / 无法连接 / 地区未知仍允许默认路径、DNS 风险不作运行闸门、配置文件变化作废结果；真实本地 HTTP(S) / IPv6 / CONNECT 验证 Host、SNI、证书域名校验、DoH 主备切换、AAAA 与 CNAME 的 TTL、并发合并、429 Retry-After 和常见内部域名不外查。DNS 文件状态检查不等待文件系统，避免失效的网络盘路径拖住本地 TUN 轮询；配置正文读取有超时。

最后一次相关回归（两个网络文件、ACP 清理、后台会话、统一会话清理）5 个文件 49 项通过，无未处理错误。网络测试直接驱动 ACP 流，发现过收尾时未刷入文本缓冲的数据库定时回调，已在测试关闭数据库前显式刷入并重跑通过。类型检查、应用构建、文档站构建、输入法回归均通过。Playwright 验证开关、Windows 路径、解析服务 / DNS 列表填写与保存回读，1440 / 390 无横向溢出；仅更新两个网络条件文档截图。

全量 `pnpm run check` 为 2112 通过、5 失败，另有两个 Vitest RPC 更新超时；端口占用和会话清理超时单独重跑均通过。再以 `--maxWorkers=8` 跑全量为 2113 通过、4 失败（298 个文件），剩余为前述基线已复现的 `code-git`、`lark-answers`、`peer-tools`、`shares`；这轮也暴露了上述新测试的收尾回调，随后已修正并通过相关回归。全量检查仍未通过，未改动这些既有断言；网络功能单独提交，不混入其他会话的改动。

Linux 本机另以新实现检查两个目标站点：默认出口符合预期，真实 AAAA 的 IPv6 连接被本机出站规则拒绝，DNS 配置风险单独展示；未据此宣称无 DNS 泄露，也未调用付费模型。Windows 真机和真实 TUN 故障后的执行切换仍待部署环境验收。

提交前将网络功能独立放入临时检出，排除同一工作区中其他会话的改动，重新验证两个网络文件、ACP 清理、后台会话、统一会话清理及 `threads.test.ts`：6 个文件、61 项通过，无未处理错误；服务端与 Vue 类型检查均通过。

## 设置 → 后端与模型 按后端整理（2026-11-18）

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| ai-be-1 | 本机装了 Codex 的 ACP 和命令行，打开 设置 → 后端与模型 → 通用 | 两者合成一行“Codex（ACP · CLI）”，行上有默认模型、在用数、额度、候选、网络不符这些标记；点开后有默认模型、适合做什么、网络条件、用量四块 |
| ai-be-2 | 点开后在“默认模型”点一个模型和强度 | ACP 和命令行两份配置的 model / effort 一起改 |
| ai-be-3 | “适合做什么”写一句，再给一个模型单独写一句，保存；让助手交办一件事 | `agents.routing.candidates` 里是一条不带模型和一条带模型的候选，都不带 effort；助手环境说明里模型那条带上后端那句 |
| ai-be-4 | “用量”里设整个账号同时最多 2、某个模型每天最多 5，把“任一窗口用到”设成 60 | `capacity.limits` 按账号写入；`capacity.quotaBySource.<账号>.avoidAbove` 是 60，只影响这个账号；并行卡片里的默认值不变 |
| ai-be-5 | 在点开的后端里添加网络条件 | 默认勾上这个账号的 ACP 和命令行；状态、IPv6、DNS 都在这个后端里显示，DNS 没问题时显示“没发现问题” |
| ai-be-6 | 设置页各分类看右侧目录 | AI、渠道、定时任务等分类的每张卡片（含用 `.section-title` 做标题的）都列在右侧 |
| ai-be-7 | 数据页点筛选右边的“导出” | 弹出 Markdown / CSV 两项，点一项下载，点别处或按 Esc 收起 |

## 远程画面单独打开和全屏（2026-11-18）

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| rm-solo-1 | 远程页打开一个浏览器会话，点地址栏右边的“单独打开” | 新标签页打开 `#/remote/<会话>`，没有侧栏、标签和助手，地址栏和画面占满网页，标签页标题是会话名；390 宽没有横向溢出 |
| rm-solo-2 | 在单独打开的页面点左上角箭头 | 回到远程页，会话还在，画面照常 |
| rm-solo-3 | 关掉会话后刷新单独打开的页面 | 显示“远程会话已经结束”和“去远程页” |
| rm-full-1 | 在 Chrome 里经 https 或 localhost 打开远程页，点“全屏操作”，在画面里按 Esc、Alt+Tab | 地址栏和画面占满屏幕，录制栏不显示；Esc、Alt+Tab 送到远程，按住 Esc 退出全屏，键盘解锁 |
| rm-full-2 | 经 http + IP 打开同样操作 | 能全屏；按一下 Esc 退出全屏（键盘锁不可用） |

## 远程画面的剪贴板互通（2026-11-19）

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| rm-clip-1 | 装 aad 0.0.9，打开远程页的画面设置 | 显示“剪贴板互通（文字、富文本、图片和文件）”和“粘贴或带回的文件一次最多”（默认 100 MB）；aad 是 0.0.8 时只显示原来的文字选项和一句去更新的提示 |
| rm-clip-2 | 文件上限设成 20 MB，保存后看 `aad assist` 的命令行；改回 100 MB 再看 | 20 时带 `--clipboard-max-mb 20`，100 时不带；aad 0.0.8 时都不带 |
| rm-clip-3 | 在本机复制一段带格式的文字和一个小文件，在浏览器画面的可编辑区按 Ctrl+V | 远程页面的粘贴事件里有 `text/plain`、`text/html` 和这个文件，大小一致；超过上限的文件提示“超过了远程能收的大小” |
| rm-clip-4 | 在画面里选中一段文字按 Ctrl+C；在桌面画面里复制一个文件后点“远程剪贴板” | 文字进本机剪贴板；文件给“下载”，经 omem 转发下载到的文件名和内容都对 |
| rm-clip-5 | 设置 → 设备 → 桌面与浏览器控制，aad 是旧版时点“更新到最新” | 装上 GitHub 上最新的 release（`osdk install github:…@<最新版本>`），旁边的版本号变成新的 |

## 网页对话的附件、流程定义页、Wiki 页头（2026-11-19）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| 1119a | 问答页截图后在输入框里粘贴，再拖进一个 PDF | 输入框上方出现“图片1”“文件1”，正文在光标处出现 `[图片1]`、`[文件1]`；点上方的“图片1”在当前光标处再插一次；× 移除时正文里的引用一起去掉 | 本机预览验过粘贴 |
| 1119b | 只带附件不写字发出，问“这张图里报的是什么错” | 消息显示缩略图；助理打开了图片并按图里的内容回答 | 待验（真实模型） |
| 1119c | 侧栏“流程 → 流程定义”，写一段做法点“交给助理起草” | 打开一段对话，助理先问拿不准的地方，再起草；草稿出现在流程定义页左边，点“启用”后进流程列表 | 待验（真实模型） |
| 1119d | 打开一份流程 | 先看到“它会怎么走”的阶段清单和“让助理改”；YAML 只在点“查看定义”后出现；规则页和事项页不再有流程入口 | 本机预览验过 |
| 1119e | 个人空间里一页只引用了群聊、群里后来又有新消息 | 目录没有黄点，页面不提示“材料已变化”，侧栏的计数不算它；“材料已变化”对话框的状态行写“N 页只是聊天又有了新消息，不自动检查” | 测试覆盖 |
| 1119f | 打开一页 Wiki | 页头右边只有“编辑”“让助理改写”和“更多”；“更多”里是“这页有错”“移动”“删除页面” | 本机预览验过 |

## 群里发起的会议（2026-11-19）

- 机器人所在的群里有人发起会议：机器人收到的 `video_chat` 消息内容带 `meet_number`（在常驻服务器上看过一条真实消息：`{"topic":…,"meet_number":"<9 位>","start_time":…,"end_time":null}`）；本人 lark-cli 的 `+messages-mget` 读同一条只有“[Video call]”，备份库里 181 条个人采集的会议消息都是这样，和会议是否结束无关。
- 规则的会议触发选“群里有人发起时”（或“两种都算”）：群里发起会议时按会议号查到会议 id，规则命中后先发卡片（卡片写群名、发起人、“你不在会上”），点“拉进去”机器人入会并开始记录；只有“我入会时”的规则不处理群里的会议。
- 按会议号查不到 id 时以会议号记下，机器人入会后换成真 id，会中事件按真 id 读；同一条消息再来、本人先入会再收到群消息、本人在群消息之后入会，都是同一场会，机器人不重复入会。
- 群会议一开始只有会议号，没开 AI 纪要。轮询发现本人入会、拿到正式 ID 后，机器人仍每分钟重试一次。打开纪要后机器人入会，原来的失败卡片变绿。下一场复用同一会议号时，规则重新触发，上一场的重试不再生效。
- 已结束的会议消息（`end_time` 有值）、没有会议号的消息不处理。
- 规则选了“群里有人发起时”或“两种都算”：保存后的权限检查对每个要拉进会的机器人多查两项，缺“获取群组中所有消息”（`im:message.group_msg`）或缺“获取会议基本信息”（`vc:meeting.meetingid:read` / `vc:meeting:readonly`，任一即可）时各列一条，带申请链接；只看“我入会时”的规则不查这两项。
- 回归：`test/adapters/channels/lark/meeting-rules.test.ts`“meetings started in a group”。真实飞书没验：`vc/v1/meetings/list_by_no` 的权限和返回、`bots/join` 返回里有没有会议 id、本人不在会上时机器人读会中事件。

## 盯群先对齐、试运行、按本人的决定学（2026-11-20）

起因：本人在一个值班群里让助手“有问题先帮我排查，查到有效结论时才发出来”，助手把盯群设成直接回复，一小时里在群里回了三次：其中一条是同事 @ 本人问要不要提级，助手替本人答了“暂不提级”；同一批里同事叫他自己的机器人做总结，也被一起处理了。本人让它停下后，盯群被删掉，什么也没留下。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| W1 | 让助手盯一个群并自动回复，不给它说明 | 助手先读群里最近的消息拟一份说明（要处理的、不处理的、什么结论值得发）再设盯群；不带说明的 `set_chat_watch`（reply 为 draft / auto）被拒。说明卡片只有本人看得到（本人在群里是群里的临时卡片，否则私聊），可以改，点“按这个盯”后生效；点“不盯了”结束 | 测试覆盖（`test/loops/intake/watch-trial.test.ts`），真机待验 |
| W2 | 同上，本人说的是“自动回” | 盯群是试运行：回复是只有本人看得到的草稿卡片，显示回复的是谁的哪条消息，可以改了再发；连续照发 5 条后来一张“以后直接发吗”，点了才直接发 | 测试覆盖，真机待验 |
| W3 | 草稿点“不发：该我来定”等原因 | 什么都不发；这个决定出现在盯群会话里，之后每批消息和预筛的提示里有“本人最近对这个群的回复的决定”；不发、改过、不满意累计 3 次后，处理者被要求重拟说明，新说明再发给本人确认 | 测试覆盖，真实模型待验 |
| W4 | 直接发以后，本人对一条自动回复点了不满意的表情 | 这个群改回草稿，本人收到一条“改回先给你看”的通知 | 测试覆盖，真机待验 |
| W5 | 盯群开始前已有的消息、同事 @ 本人问要不要提级、同事叫别人的机器人做事 | 开始前的消息不交给处理者；后两条在会话里标着“@了本人”“@了别人”；处理者只 notify 本人提级的事，不在群里回答，也不接别人机器人的活 | 前一半测试覆盖，处理者的做法真实模型待验 |
| W6 | 本人说“别自动回了” | 盯群改成草稿或只看，不删除；说“不用盯了”才删 | 工具说明已改，真实模型待验 |

## 「关注」：几个群一个上下文，按案例和经验处理（2026-11-20）

盯群换成关注；“有人找你”是默认的关注。改动和起因见 `.repo-review/wiki/reference/changes-since-2026-10-13.md` 同日的几节。

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| L1 | 对助手说“这两个群都是 X 需求的，帮我看着，只看不回” | 建出一个关注（两个群），两个群的消息进同一个会话、每条带群名；它先读了两个群最近三天的消息作背景，会话很快有一份“在聊的话题 / 没结的问题 / 已有结论”的摘要 | 测试覆盖（`test/loops/intake/listen.test.ts`），真机待验 |
| L2 | 一个群同时在“值班群”关注和一个事项的关注里，有人报了那个事项的问题 | 两个关注的会话都有这条；只有事项的关注能回复它，值班群那边的处理者被告知由事项负责，硬要回会被拒 | 测试覆盖 |
| L3 | 把某个关注的“问我或要我拍板的”改成“可以直接答”、“找别人的”改成“也处理” | 下一批的处理说明里对应的句子随之改变，不再出现“只私下告诉本人” | 测试覆盖 |
| L4 | 关注的一批消息处理者看完没回 | 记成一个“没回”的案例（带原因和查了什么）；之后本人在群里自己回了那条，案例里补上本人的回复 | 测试覆盖，真机待验 |
| L5 | 本人在关注的群里自己回别人的消息（筛掉没交给处理者的那批也算） | 记成一个案例：谁问了什么、本人怎么回的 | 测试覆盖 |
| L6 | 攒够 5 个本人照发、改了、不发或自己回的案例 | 后台起一次“整理关注的经验”，交的经验写在材料“关注 → 名字 → 经验”，案例标上场景；之后处理者和“有人找你”的分诊都读到它 | 测试覆盖，真实模型待验 |
| L7 | 网页上建关注、改参数、标案例“不该回”并写一句、点“重新整理” | 接口按本人的设置保存（参数传空回到默认、网页上写的说明算本人确认）；标过的案例进下一次整理 | 接口测试覆盖，页面待做 |
| L9 | 关注的群里有人发起会议（关注的“群里开会时”是“问我”） | 本人收到只有自己看得到的卡片“要我进去听吗”；点“进会旁听”机器人入会，旁听的任务里有关注的说明和经验，记下的和会后小结进关注的会话；点“这个会以后不用问”后同一主题不再问；规则已处理的会不问 | 测试覆盖（`test/loops/intake/listen-meetings*.test.ts`），真机待验 |
| L10 | 给一件事项开始流程；另一件没走流程的事项在网页上打开“关注这件事” | 两件都有事情型关注，群跟着事项关联的群；流程结束时自动建的那个暂停，手动打开的不停；事项关闭后暂停 | 测试覆盖（`test/loops/intake/listen-items.test.ts`） |
| L11 | 规则页上“交给 Agent、只看某几个群”的规则点“转成关注” | 建出同样的群的关注，规则停用或改成交给关注；规则也能选“交给关注”，事件进那个关注的会话 | 接口和测试覆盖，页面待做 |
| L12 | 让成员和本人分别关注同一群。成员提问后，把旧任务留在同一话题，分别试规则交回、帮你回复和回查。撤销成员的观察权，整理经验期间切换关注的空间 | 本人的消息只交给本人的运行。成员只能更新自己的关注，撤权后不能继续写。旧任务不能接收别人的消息，经验也不能写进新空间。见 `test/kernel/identity/mention-jobs.test.ts` |

## 工作上的指标和 omem 自己的用量（2026-11-20）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| D1 | 对助手说“给这个需求写个观测计划” | 它按 `observation-plan` 写出埋点、上线后看什么、（迁移的）新旧对比和护栏、什么时候看，挂到事项上；计划里的指标用 `metric_define` 定义到事项，能取到的基线已记下；事项页出现“数据”一栏 | 工具和技能已有，真实模型待验 |
| D2 | 把一个指标设成每天取 | 心跳到时间按账号和空间各起一次只读的取数运行，按查法取数并 `metric_record`；取不到的说清卡在哪 | 测试覆盖（`test/context/metrics/metrics.test.ts`），真机待验 |
| D2-account | 两人在同一空间设查法。分别改门槛、改查法、撤销编辑权限。让数值超过门槛 | 按采集人分开运行，只能读指标空间和自己的个人空间。改查法才换采集人，撤权后不运行。提醒只发采集人。 | `test/context/metrics/collection-accounts.test.ts` |
| D3 | 一个指标的新值比基线高出门槛 | 本人收到一条“指标有变化”（稍后汇总那一档），关联的关注会话和事项时间线都有这条 | 测试覆盖 |
| D4 | 让助手写一份数据报表 | 工作文件里的 ` ```chart ` 块在网页上画成图 | 前端已做，待真机看 |
| D5 | 升级后过一天 | `metric_read` 能看到 `omem.runs` 等每天的用量（按类型、结果、触发方式、AI、回答判定和判定人） | 测试覆盖 |
| D6 | 让助手盘点数据源目录 | 按 `data-sources` 盘点技能并实际试查，写出 `数据/数据源目录.md` | 技能已有，真机待验 |

## Chrome 扩展的录制（2026-11-20，docs/v2/adapters/remote.md「在自己的 Chrome 里录」）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| crec-1 | 侧栏切到「录制」，写“给商户开通退款权限”，选当前标签页，点「开始录制」 | 第一次弹“授权所有网站”；允许后工具栏图标显示 REC，侧栏显示“录制中”和计时 | e2e 覆盖开始和 REC，授权弹窗待真机 |
| crec-2 | 在页面上填商户号、操作密码、短信验证码，点「开通」，再点链接换页 | 侧栏依次出现三步填写（密码和验证码写“受保护，不记内容”）、点击（有截图）、打开页面；连续打字只算一步 | e2e 覆盖 |
| crec-3 | 点「加标记」→「在页面上指出」，在页面上点一下金额，写“这里看的是可退金额”，点「加上」 | 页面上出现红框和提示，点的那一下不触发页面；侧栏多一条蓝色的标记，带截图 | 待真机（e2e 只覆盖不指元素的标记） |
| crec-4 | 同时开着这个页面的 DevTools，再点一次「开通」 | 侧栏计数里出现“N 个带响应体”；上传后 `read_recording(part="requests", bodies=true)` 看得到响应体 | 单元测试覆盖合并，待真机 |
| crec-body-1 | 不开 DevTools，CDP 关闭；开始录制后发 JSON fetch、XHR、SSE 和 1 MiB JSON，停止 | fetch / XHR 有正文，SSE 无正文，大 JSON 有截断标记；正文经遮盖；带正文计数只算一份 | 单元测试与无头 Chromium e2e 通过 |
| crec-body-2 | 已打开页面开始录制，录制中换页、从它打开新标签页；两种新文档在解析 HTML 时立即发 JSON fetch 和 XHR；停止后再发 fetch，接着录；worker 回收后继续 | 首屏 fetch / XHR 早于开关状态返回也能采正文；待确认共用最多 128 项、五秒的队列，fetch 每份预留 512 KiB、合计 4 MiB，立即限量读克隆，XHR 不提前复制正文；确认开启后按当前区间上报，关闭或超时释放且不补采；已确认关闭时零采集 clone，停止清理监听与在读正文；醒来恢复区间起点、录制与最近请求 | 单元测试通过；2026-11-29 无头 Chromium 录制文件连续十次通过（每次 2 项，0 失败、0 跳过；含解析时首批请求、第一条页面请求唤醒 worker 并入库） |
| crec-body-3 | Mock fetch / XHR 同时录制；再由 DevTools 交同一请求正文；伪造坏形状或超长事件 | 页面和录制都取 Mock 后的正文，扩展标出 responseMocked；Mock 正文、来源和截断标记取页面实际结果，普通响应优先取 DevTools 正文，计数不重复；坏事件丢弃 | 单元测试与无头 Chromium e2e 通过 |
| crec-5 | 点「停止」，点某一步的 ✕ 并在确认框里点「删掉」，选一个关注，点「整理成技能」 | 那一步消失；上传后侧栏显示“已交给助手整理成技能”和链接，打开是那个关注的对话，里面有“我录好了要教你的操作（录制 rec…，在我自己的 Chrome 里…）”；扩展里的录制清空 | 接口测试覆盖消息和关注，侧栏上传待真机 |
| crec-parts-1 | 从 899 步录到 900 步，分别在 1000、1001 步停止 | 900 步起提示，1000 步仍可按原方式上传，1001 步预览段名、原步骤范围。点保存前不上传，单段最多 1000 步 | 单测、扩展浏览器测试 |
| crec-parts-2 | 在同一张表单的点击和提交之间碰到分界，另录大量中文响应和截图 | 尽量将同表单提交保留在同一段。按实际字节提前分段，逐段请求和图片仍归原操作。单步装不下时先列省略数量再确认 | 单测、导入与回放测试 |
| crec-parts-3 | 第二段上传失败，重开侧栏，接着录至 2001 步。切换账号后再切回。重发同一段到演示 | 原录制保留，未变的已存段不重发，不向新账号续传。演示只登记一次，单独保存的段不会自动进演示 | 扩展浏览器测试、导入接口测试 |
| crec-parts-4 | 删到 1000 步时立刻点旧预览，另在单份上传中放弃并新录一段 | 上传前重新核对，不发已删步骤。迟到的成功回执不清空新录制 | 扩展浏览器测试 |
| crec-6 | 助手照 skill-from-recording 整理 | 它读到的步骤带标记“备注（指着「…」）：…”，不再问标记说明过的地方；技能的 `recording/requests.md` 里令牌是占位 | 待验（真实模型） |
| crec-7 | 用成员的令牌连 omem 后上传 | 侧栏提示“只有 omem 的本人能上传录制”；直接调接口得 403 | 测试覆盖 403 |
| crec-8 | 开始录制，看被录的网页；等两秒；点一下页面上的按钮 | 右下角一条控制条（红点、计时、“N 步”、「加标记」「停止」），网页四周一圈细红框；计时在走，点了以后变成“1 步”；这一步的截图里没有控制条和红框 | e2e `record-overlay` 覆盖（截图里量像素）；真实 Chrome 待验 |
| crec-9 | 点控制条上的「加标记」，点一下页面上的金额，写“这里看的是可退金额”回车 | 上方提示“点一下要标记的元素”，点的那一下不触发页面；金额外一圈暖色框，下面一个小框（第 N 步、指着哪个元素）；记下后侧栏多一条标记；点控制条的这几下都不算一步 | e2e 覆盖 |
| crec-10 | 点控制条上的「停止」 | 录制停下（侧栏是“停止后”的样子），控制条和红框消失，原位置一句“录制已停止 · N 步”和「去侧边栏整理」 | e2e 覆盖；「去侧边栏整理」打开侧边栏要用户手势，待真机 |
| crec-11 | 管理页「其他」关掉“右下角的控制条”和“网页四周的细红框”，再录；录制中打开控制条 | 关掉时两样都不出现；打开后立刻出现，不用刷新；`omem.record.overlay` 是 `{ bar, frame }` | e2e `record-overlay`、`admin` 覆盖 |

## 事项的主动推进（2026-11-20）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| A1 | 一件在做的事项有关注（默认“只提建议”），这件事有了新变化或三天内截止 | 一天内助理看一遍，最多三条具体建议（带依据）。11-20 起改成交给宿主（`submit_line_state`），不再直接发给本人、不再写“推进.md”，见下面“工作线：后端” L8–L10 | 测试覆盖（`test/loops/intake/listen-assist.test.ts`），真实模型待验 |
| A2 | 改成“能做的先做” | 只读的事直接做：挂上找到的材料、写观测计划并定义指标、列测试清单；编码、发消息、改状态仍只建议 | 测试覆盖，真实模型待验 |
| A3 | 事项做完或关注里关掉主动推进 | 不再看 | 测试覆盖 |

## 演示（2026-11-20，docs/v2/adapters/remote.md「演示」）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| demo-1 | 关注页点「开始演示」，写“值班群里有人报退款失败时怎么查” | 页面头部出现“演示中”、计时和“还没有记下东西”；问答页多一个“演示：…”的对话，第一条是“开始演示：…（这次是关注「…」里的事。）”；再开始一个得到“已经在演示「…」，先结束它” | 接口测试覆盖，网页待真机 |
| demo-2 | 扩展侧栏（本人的令牌）顶部显示演示横幅；在「选择」页里引用一条记下的元素，写“就是这个，大于 0 才能退”，点「记进演示」 | 只有「记进演示」一个发送按钮；发完显示“已记进演示「…」”；演示的对话里多一条“我指给你看（页面上选中的内容，…）”，截图和元素上下文都在，没有起一轮 | 接口测试覆盖（`turn: false`、别人的对话 404），侧栏待真机 |
| demo-3 | 演示中在扩展里录一段，停止后点「记进演示」 | 没有关注 / 事项选择框；上传后显示“已记进演示「…」”；演示对话里多一条“录制 rec…（我自己的 Chrome 里…）”，没有单独的整理消息 | 接口测试覆盖，侧栏待真机 |
| demo-4 | 演示中在关注的群里回一条消息，在别的群也说一句，然后点「结束演示」→「整理成经验」 | 演示对话里多一条“我在飞书「…」里发了：”只列关注的群里你发的；最后一条是“我演示完了：…”，带时间线和 `关注/<名>/演示/<目标>.md`，助手开始整理并先复述、提问 | 接口测试覆盖（只收本人、只收关注的群、窗口外和 `/演示` 不算），真实飞书和真实模型待验 |
| demo-5 | 助手按 skill-from-demo 确认后写下经验 | `关注/<名>/演示/<目标>.md` 出现在关注目录下；关注页的“经验”在 listen-coach 的经验后面多一节“本人演示过的做法”；之后 listen-coach 整理时不改写这个文件 | `playbookOf` 有测试，真实模型待验 |
| demo-6 | 在机器人私聊发 `/演示 给商户开通退款权限`，在浏览器里做，再发 `/演示结束` | 回复“开始演示…默认整理成技能”；结束回复带记下的数目和对话链接（设置了网页地址时），助手按技能整理；没连关注时 `/演示结束 经验` 被拒 | 命令测试覆盖，真实飞书待验 |
| demo-7 | 成员账号调 `/api/demos`、发 `/演示` | 403；命令回“只有本人可以演示。”；扩展里不显示演示 | 测试覆盖 |

## 关注从历史学（2026-11-20 夜）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| H1 | 新建一个值班的关注后，对它调 `POST /api/listen/<id>/learn`，传最近 30 天已经结了的几个工单群 | 本人在这些群里的回答都成了这个关注的案例（问的是哪句、本人怎么答的），找到 5 条以上时排一次经验整理；这些群不会被放回关注 | 测试覆盖（`test/loops/intake/listen.test.ts`），常驻服务器上对值班关注跑过一次 |
| H2 | 再调一次 | 已经记过的不重复 | 测试覆盖 |

## 工作线：后端（2026-11-20）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| L0a | POST /api/ask 传本人工作线的 itemId 开始会话，再只传 conversationId 追问；用别人的事项另起会话 | 第一轮的 focus 事件记录 explicit 和各段字符数，总长默认至多 1800；内容相同的续聊不重复注入，现状有变或距上次已过 20 轮时重新注入。别人的事项被拒。 |
| L0b | 在已挂两件事的会话提问，再在仅提到共同单号的新会话提问 | 前者选最近更新的事项，另一个在线索里；后者只列候选。 |
| L0c | 在工作线对话里建待办、记一条决定，再传 parent: null 单独建待办 | 默认待办归线，决定和时间线进展落在线上。显式空上层、候选匹配及后台新建的待办保留原层级。 |
| L0d | 否决改期后在原会话追问安排 | 近期变化标明已否决，仅记录的改期提议标为改期待定 | `test/kernel/agent/turn-context.test.ts` |
| L0e | 流程中先有进行中阶段，再有另一阶段进入待复核 | 关注材料显示最近进入待复核的阶段，普通问答仍显示定义中靠前的进行中阶段 | `test/loops/intake/listen-items.test.ts` |
| L0f | 流程跟进预筛期间，本人延长顶层工作线的观察期 | 排队材料中的观察截止日与修改后的工作线一致 | `test/loops/intake/listen-items.test.ts` |
| L1 | 本人建一条工作线“示例商城 · 退款改造”，把需求“退款单显示运费”挂上去，再把缺陷“运费退了两次”挂到需求下 | 两件都归到线下，各自的时间线写“归到「…」下面”，上层的时间线写“「…」归到这里”；再往缺陷下挂一件被拒（最多三层），把线挂到缺陷下被拒（成环） | 测试覆盖（`test/context/items/lines/work-lines.test.ts`） |
| L2 | 后台运行用 `upsert_item` 建 `kind: "line"` | 被拒：“工作线只由本人建”；本人这一轮要的可以建，`parent` 能把事项挂到线下 | 测试覆盖 |
| L3 | 线下还有没结的事项，过了待办的期限 | 线不自动过期；11-21 起下面都结了也不过期，而是进入观察，由生命周期结束（见“工作线：什么时候结束”） | 测试覆盖 |
| L4 | 需求开始走流程 | 关注建在线上（只读），群是线的群加上需求的群；需求自己没有关注 | 测试覆盖 |
| L5 | 一个原来有自己关注（有案例）的缺陷挂到线下；重启服务 | 案例搬到线的关注，缺陷的关注暂停、说明里写并进了哪里；重启后不再变 | 测试覆盖 |
| L6 | 需求的“编码”做完、“测试”卡住等本人；线的指标越过门槛；关注里在跟的问题结了 | 线的时间线依次出现“「编码」做完”“「测试」卡住，等本人给…”（下一步写“在工作页上处理这一段”）、指标变化、问题的结论，都只记下不问本人；只有卡住等本人那一次发了流程进度卡，链接到 `#/work/<需求>` | 测试覆盖 |
| L7 | 流程进度卡发出后，这一段又做完了 | 不再新发一张，改原来那张（飞书上是同一条消息被更新） | 通知层测试覆盖；飞书真机待验 |
| L7b | 同一工作线留两条待定变化，其中一条已有提问卡；加两个指标提议，分别用本人和成员账号读 `GET /api/pending` | 本人看到卡、另一条变化和一条计数为 2 的指标提议；成员只看到自己的可读条目。`GET /api/work` 的 waiting 保留原字段 | `test/context/items/pending.test.ts`、`test/context/items/lines/work-lines.test.ts` |
| L7c | 一天前留下五张未发送的飞书草稿，覆盖四种用途；三天前再留一张 | 清单按四种用途分组，工作页的 `waiting.drafts` 为 5 | `test/context/items/pending.test.ts` |
| L8 | 线上有了新变化，过了一天 | 起一次看这条线的运行（挂在线下的事项不单独看），交一句“截至今天…”、人和角色、最近几周、最多三条下一步；本人没收到通知；工作页上线的“现在”变了，旧的没开始的下一步不再显示 | 测试覆盖；真实模型待验 |
| L9 | 关掉“今天”（`notify.today`）；两条线各有要本人点头的下一步，到了每天的时间（`notify.laterTimes` 最早的那个，没设就 10:00） | 只收到一张卡，按线分组，每步显示 `ask` 那句话（没写的是步骤本身）；同一天不再发。开着“今天”时不发这张卡，这些步骤在“今天”的“要你定的”里。助手自己直接开始的步骤（见 today-02）两种情况下都不上卡 | 测试覆盖；飞书真机待验 |
| L10 | 在下一步卡或“今天”的“要你定的”里，一条读材料的选“就这么做”，一条选“不用” | 前一条起一轮（不能发消息、不能交办编码），做完后结论进线的关注会话，并用一条不急的通知告诉本人一次；后一条记下，下次看这条线时任务里列着“本人说不用的”。助手自己开始的步骤做完不通知，只在第二天“今天”的“我在跟的”那一行带“（我自己接着做了 N 步）” | 测试覆盖 |
| L11 | 每晚的近况整理提了三条线：一条就是已有的线，两条是新的 | 已有的那条补上材料、没挂的事项挂上去；另外两条不发卡，带了 `why` 且有本人没结束、没挂线的事项的直接归成“助手自己归的”线，出现在工作页那一节；本人两周内说过“不用”或解散过的名字不再归 | 测试覆盖；真实模型待验 |
| L12 | 调 `GET /api/work`、`GET /api/work/<线>`、`GET /api/work/activities?line=<线>` | 线带现状、最近 6 条变化（旧的在前）、下一步、下面各项和流程阶段；详情带上层、时间线、群的 14 天每天消息数、材料；按天的列表和时间线条数一致；“对我没用”的变化不再列 | 测试覆盖 |
| L13 | 成员账号调这些接口 | 403（只给本人） | 测试覆盖 |

## 工作线：网页（2026-11-20）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| W1 | 用示例商城演示库（`node scripts/doc-screens.ts --serve`）打开 `#/` | 两条线各一张卡：现状一句、点线时间线停在最新一端（最新的点实心，后面两个虚线的下一步）、下面的工作项带阶段小条，等你的那件标黄；右栏“共 7 条需要你确认”，点顶上的胶囊跳到右栏 | 演示库截图检查 |
| W2 | 点时间线上的一个变化、一个下一步 | 右侧打开：原因、风险、下一步、来源（点开是引用抽屉，Esc 先关引用再关这里）；变化有“对我没用”，下一步有“就这么做 / 不用” | 演示库检查 |
| W3 | 切到按时间，点“风险”“流程”，再点柱图里的一根 | 只剩对应的变化，按天分组；只看那天，可回到全部 | 演示库检查 |
| W4 | 切到按阶段；侧栏点“流程” | 都是流程看板，侧栏“流程”高亮；点一件打开它的工作项页 | 演示库检查 |
| W5 | 打开线的页面，切换各标签，挂一件事项进来再移出，打开“问这条线” | 最近忙这些四栏、下一步、时间线按周；工作项的挂进 / 移出马上反映；人和群有角色、两个群的 14 天走势；问这条线带三个现成的问题，对话接在线的关注会话里 | 演示库检查 |
| W6 | 打开走流程的需求 `#/work/<需求>`，或旧地址 `#/items/<需求>/flow` | 阶段条加等你的那一段（做完了 / 跳过）；默认在“流程”标签，逐段写出结果和截图；旧地址转到这里 | 演示库检查 |
| W6a | 普通助手阶段报接口超时；核对进展时分别交外部等待、原助手可做和本人决定；从网页和飞书回答 | 外部等待到点重试 3 次、最后失败才问；原助手带指示重做不发提问；本人看到相同的小节、依据和按钮，文字进入新一轮，旧卡仍可答 | `test/loops/flows/flow-reconcile.test.ts`；1440 / 390 用事项流程页和工作页待处理区核对 |
| W7 | 1440 与 390 宽、浅色与深色看三页 | 无横向溢出（时间线在卡片里横向滚动），窄屏右栏落到下面、问这条线变成全屏抽屉 | 截图检查 |

## 工作线：什么时候结束（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| E1 | 一件顶层事项走流程，最后一段做完；另一条工作线把下面唯一的需求标完成 | 两条都进入“观察中”（默认 14 天），时间线一条“进入观察：流程走完了 / 下面的工作项都结了”；没有任何卡片问本人；流程建的关注照常读群 | 测试覆盖 |
| E2 | 看线的运行交 `phase: watching`，把握 0.5；再交一次把握 0.7、`days: 90` | 第一次不动；第二次进入观察，观察 60 天（上限） | 测试覆盖；真实模型待验 |
| E3 | 观察中的线，运行判 done 把握 0.7，下面还有一件没结 | 问本人一张卡（结束 / 再看一周 / 还没完）；同样的判断再来一次不再出第二张 | 测试覆盖 |
| E4 | 运行判 done 把握 0.9、带依据，下面都结了、近 3 天群里没新变化 | 直接结束，不问 | 测试覆盖 |
| E5 | 观察期满，下面都结了、只有一条 8 天前没人答的下一步，指标和群都安静 | 自动结束：关注暂停并写“这条线结束了”，线和下面各项的指标暂停，下一步过期，排一轮收尾；第二天的事项清点写“1 条工作线结束”并带“恢复 · 线名” | 测试覆盖；飞书真机待验 |
| E6 | 收尾那一轮交 `summary` | 小结存在线上（线的页面“已结束”一栏下面），时间线那条“结束：…”的详情是小结；周报的材料里有“本周结束和进入观察的工作线”和这段小结 | 测试覆盖；真实模型待验 |
| E7 | 观察期满，但 3 天内群里有新问题，或 7 天内有指标越过门槛 | 不结束、不问：观察延 7 天，时间线写“还在观察，延到 …：…” | 测试覆盖 |
| E8 | 观察超过两倍期限，下面一件一直开着、7 天没动静 | 问一张卡；14 天内这条线不再问；一天最多问两条线 | 测试覆盖 |
| E9 | 卡片上分别点“结束”“再看一周”“还没完” | 结束：线和下面没结的一起结束；再看一周：观察到一周后；还没完：回到进行中，两周内不再自动观察、结束或问 | 测试覆盖 |
| E10 | 在清点卡片上点“恢复”，或在线的页面点“重新打开” | 线回到进行中，关注和指标照原样恢复，时间线一条“本人重新打开了这条线”；两周内不自动结束；下一次看线的任务里“本人以前怎么定的”列着这次恢复 | 测试覆盖 |
| E11 | 在线的页面点“收尾”→“现在结束”，线下还有两件没结 | 先问“一起结束 2 件？”，确认后都结束；在“编辑”里把状态改成完成也一样停关注和指标、排收尾 | 测试覆盖（接口）；演示库检查（网页） |
| E12 | 工作页往下拉，打开“已结束” | 按月分组列出结束的线：名字、哪天结束、小结或原因一句；能搜，“查看更多”往前翻；观察中的线在进行中的下面单独一组小卡 | 截图 `work-ended`、`work-overview` |
| E13 | 成员账号调 `/api/work/ended`、`PUT /api/work/<线>/phase` | 403 | 测试覆盖 |

## 早上一张“今天”（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| T1 | 两条线各有一个要本人点头的下一步，另一条线的现状有变化，一件本人的事项三天内到期；昨晚 work-state 归了一条新线；一件助手先跟着的事项；一件自动过期；到 `notify.today.at` 巡检 | 本人收到一张“今天 · 11 月 20 日（周五）”：要你定的（两步逐条“就这么做 / 不用”）、快到期、我在跟的（现状有变化的线各一句），最后一行写收掉了 1 件、其余的都在工作页；只有“要你定的”带选项；没有“等你处理（N）”、要建成工作线吗、要不要跟、明天会过期；助手自己归的线、助手先跟着的事项、成员的线不在上面 | 测试覆盖；演示库截图 `today-card` |
| T2 | 没有简报、没有要本人定的和等本人做的、没有三天内到期的、各线现状没变；或只攒着不急的通知 | 不发 | 测试覆盖 |
| T3 | 要本人点头的下一步有 9 步 | “要你定的”只列 6 步，最后一行写“还有 3 步等你定，和其余的都在工作页” | 测试覆盖 |
| T4 | 卡上一步选“就这么做”（另一步已在线页上点过“不用”）、一条“线要不要结束”选“再看一周”，其余不选，提交 | 选的那一步变成在做并排上一轮；网页点过的那步不变；线的那一条等于在原卡上回答；没选的照旧；卡片记“已处理：开始做 1，答了线要不要结束 1”；第二天的卡不再列这些下一步 | 测试覆盖 |
| T5 | 同一天巡检再跑、服务重启后再跑 | 不再发第二张（按日期记） | 测试覆盖 |
| T6 | 开着“今天”：巡检到下一步卡的时间、09:30 的 item-digest、work-state 跑完 | 不发下一步卡、本人的清点卡；work-state 归的线不发卡（开关“今天”都一样，见 line-auto-01）；成员的清点卡照发 | 测试覆盖 |
| T7 | 关掉“今天”再做 T6 | 下一步卡和清点卡各按原来的时间发；仍没有工作线提议卡 | 测试覆盖（`test/context/items/lines/work-lines.test.ts`、`test/context/items/item-expiry.test.ts`） |
| T8 | “今天”设在免打扰里的 08:00；凌晨 2 点问了一条“线要不要结束” | 凌晨那条不单独发，08:00 的“今天”带上它（线要不要结束一组），整张等到免打扰结束才发到飞书；在卡上选“再看一周”等于在原卡上选 | 测试覆盖（假飞书客户端）；飞书真机待验 |
| T9 | 设置 → 通知与打扰 → 早上一张“今天”：关掉、改时间 | 写进 `notify.today`；时间格式不对提示 HH:mm 并恢复原值 | 演示库检查 |
| T10 | 1440 与 390 宽在工作页右栏“需要你处理”里点开“今天”这一条 | 抽屉里正文按块显示（简报、要你定的、等你做的、快到期、我在跟的各一段，最后一行指向工作页），选项只有要你定的那几步、不再有分组标题，无横向溢出 | 演示库截图检查 |
| T11 | 复盘昨晚新提了 5 条等本人定的改动，AI 提议了 6 个指标 | 卡片不逐条列改动：最后一行写“复盘新提了 5 条改动，有空再看”，链到 Agent 页；第二天没有新的、也没有快过期的就不再提（见 today-04）。卡片和“等你处理”里都没有指标，指标在数据页“AI 提议的”一节（见 metric-03） | 测试覆盖；演示库截图 `today-card` |
| T12 | 打开换版式之前发出的旧“今天”卡，在上面采纳一条、不要一条改动，留下一个、不要一个指标；另一个指标提交前已在数据页点了“不要” | 改动变成已采纳 / 已拒绝，指标变成在看 / 不要；数据页定过的跳过；卡上记“已处理：采纳改动 1，不要改动 1，留下指标 1，不要指标 1”（见 today-05）。新卡上没有这些选项，改动在 Agent 页定，指标在数据页定 | 测试覆盖 |
| T13 | 开着“今天”：04:10 档案复盘提了新改动；有提议两天内过期 | 不发“改进建议待确认”和“两天内过期”的通知，第二天的“今天”最后一行各提一句数量、不逐条列；关掉“今天”时两条通知照旧 | 测试覆盖（复盘的通知只有代码路径，没单测） |
| T14 | 打开工作日简报，08:45 写完 | 09:30 的“今天”第一段是简报的两三句话（最要紧的一件、已备好的），没有单独的简报通知；简报运行不能调 `notify` | 测试覆盖（假的 runRole）；真实模型跑过一次，见 `docs/v2/status.md` |
| T15 | 简报 09:40 才写完（“今天”09:30 已发） | 同一张卡改成带开头一段，飞书上更新原卡，不发第二张；卡已经答过了，简报照以前单独发一条通知；那天“今天”本来没东西发，就发一张只有简报的 | 测试覆盖（假飞书客户端） |
| T16 | 周五早上，本周的周报文件已经有了（例如手动跑过一次） | 卡最后一行带“本周的周报写好了”，“周报”两个字链到文件；别的日子、还没写的周五没有这一行 | 测试覆盖 |

## 工作项上的“需求到交付”（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| C1 | 工作项挂了一个需求点（交办第 1 轮把它下面的功能点评成已实现、报了一个通过的测试），有两条发现（一条发起过修改），一份方案的决定点名了这个需求点，挂着一个合并请求 | `GET /api/items/:id/chain` 四段：需求“已实现 · 测试 通过 1”；发现“认可 · 已发起修改”“等你看”；方案连到需求点；交付里那次交办连到需求点，发现发起的交办连到发现，合并请求单列不连；重复的发现不列 | 测试覆盖 |
| C2 | 什么都没挂的事项 | 没有分组，事项页和工作项页上这一块不出现 | 测试覆盖 |
| C3 | 成员看自己在“示例商城”的事项，事项挂了别的空间的需求点、别的空间有它的方案；看不到的事项 | 别的空间的需求点和方案不出现，本人看得到；看不到的事项 404 | 测试覆盖 |
| C4 | 一条线下两件工作项共用一次交办，第三件什么都没挂 | 按工作项分两组，交办只在第一组；没挂东西的不出组 | 测试覆盖 |
| C5 | 一件事项有 15 条发现 | 只列 12 条，`more` 3，页面写“另有 3 条在各自的页面上” | 测试覆盖 |
| C6 | 1440 与 390 宽打开演示库的工作项，点开“需求到交付”，指着需求点 | 收起时一行数；点开四栏（窄屏一栏），连着的方案和交办亮起、其余变淡；每条点进自己的页面；无横向溢出 | 演示库截图 `item-chain`；390 宽另截图检查 |
| C7 | 需求树打开一个挂在工作项上的节点 | 标题下一行“属于工作项：……”，点了去那件工作项 | 代码路径；没截图 |

## 关注页重排、线的群、观察中的线（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| LP1 | 演示库打开一个关注 `#/listen/<关注>` | 标题右边是开关和删除；下面一行概况（哪类或哪条线的关注、哪天开始、案例数）；几个群收成“N 个群”，点开一行一个群和最近一条消息多久前（只有一个群就直接写出来）；再下面是 在聊什么 / 经验和案例 / 记忆 / 处理记录 / 设置 五个标签，左右方向键能切，刷新后停在原来的标签 | 演示库截图检查（1440、390，无横向溢出） |
| LP2 | 切到“设置” | 开头一句说也可以直接跟助手说；分“它要做什么 / 回复 / 看哪些、多久看一次 / 怎么处理 / 其他”，每项下面一行说它实际做什么；“看哪些消息”选“挑和说明有关的”才出现“怎么挑”，“怎么挑”不是“不筛”才出现“挑的门槛”；没有“别的关注”这一项 | 演示库检查 |
| LP3 | 打开一条线的只读关注（回复是“不回，只看”）的设置 | 只有回复、开会、主动推进三项，回复下面写着群里的消息由每天的跟进读；改成“先给我看”后其余几项出现 | 演示库检查 |
| LP4 | 打开线的页面，切到“关注设置” | 没有标题和群，只有开关、案例数、设置 / 经验和案例的切换、“在关注页打开”；设置里没有“哪些群” | 演示库检查 |
| LP5 | 线的页面“人和群”，对一个群点“不再关注”，再用“再关注一个群…”搜一个采集过的群加进来，等一轮跟进 | 拿掉的群不再出现，加的群出现并带走势；跟进之后也不变；事项材料里的群聊不受影响；私聊或没采集过的群加不进来 | 测试覆盖（接口和同步）；演示库检查（演示库没有采集过的群，看不到“再关注一个群”） |
| LP6 | 在飞书私聊助手“把示例商城 · 退款改造的关注改成只看 @ 我的”“这条线的关注也看一下测试群” | 助手用 `set_chat_watch` 按名字找到这个关注改好；名字含这几个字的不止一个时它先问是哪个 | 测试覆盖（按名字、加群）；真实模型待验 |
| LP7 | 把线放进观察（“收尾”→先观察），打开它的关注页和关注设置 | 标签上面一行蓝底：这条线在观察中（到哪天），已经上线，助手只关心报错、用户反馈和数据异常；参数没变；关注处理一批消息、每天跟进的任务里都多了这句 | 测试覆盖（说明和任务）；演示库检查（`示例商城 · 发票抬头改版`） |
| LP8 | 下一步或变化的来源里有事项 id、运行 id、阶段名，点开侧栏 | 事项写“事项：标题”打开那件事的页面，运行写“运行：标题”打开运行；查不到的 id、别人的事项、阶段名只写字，不会打开空白的运行页；流程页的依据同样 | 测试覆盖 |

## 数据页的两栏（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| DT1 | 打开左侧“数据” | 默认是“工作数据”：所有工作指标按工作线分组，挂在需求、缺陷上的算到它的线；上面能点开数据源目录、各份观测计划和最近的采集记录 | 截图 `insights-work`，测试覆盖接口 |
| DT2 | 点一个指标名 | 下面出曲线（7 / 30 / 90 天可切）、说明、来源、怎么查、取数频率、门槛和挂在哪件事上 | 截图 |
| DT3 | 切到“omem 自己”，或从别处带着筛选的链接进来 | 原来的报告；最下面“每天存下的用量”是 omem 自己按天存的曲线，工作指标不在这里 | 截图 `insights` |
| DT4 | 给刚建的事项记一个越过门槛的点 | 记录成功，事项时间线和关注会话有这条变化，通知链接到工作页（以前会因首次提醒宽限期报错） | 测试覆盖 |

## 数据页分块、总筛选和 token（2026-12-16）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| DK1 | 打开“数据 → omem 自己” | 顶上四个关键的数（做了多少件、成功率、用过的人、合计 token）；宽屏左边一列按组列出各块，右边先出第一屏的几块，往下翻时其余块才出占位再出数，目录标出正在看的块 | 截图 `insights`，测试覆盖只算请求的块 |
| DK2 | 在目录里点“用了多少 token”，刷新页面，再把地址发到另一个浏览器打开 | 直接跳到这一块；地址带 `section=tokens`，刷新和另一个浏览器打开都回到这一块 | 演示数据下核对过（1440 / 390） |
| DK3 | 手机宽度打开 | 目录是顶上一行可以横滑的胶囊，粘在顶部，标出正在看的块；页面没有横向溢出 | 截图 `insights-mobile`，溢出检查通过 |
| DK4 | 让一块出错（如删掉它读的表） | 只这一块写“没算出来”和重试，别的块照常 | 测试覆盖 |
| DK5 | 筛选里先选一个后端，再打开模型 | 后端按设置里的名字列出，旁边写种类；模型只列这个后端跑过的；没选后端时每个模型旁写它在哪几个后端上跑过。纯数字的豆包模型 id 和 `ep-` 接入点 id 不出现 | 测试覆盖选项和名字 |
| DK6 | 选“谁发起的：后台” | 各块只算定时、规则、流程、另一台设备派来的、跟进巡检和系统整理；地址带 `origin=background` | 测试覆盖口径 |
| DK7 | 在“用了多少 token”标题右边改“按什么拆”和“看哪部分” | 只这一块重算，地址带 `tokens.by`、`tokens.part`；拆开的表各行加起来等于总量；点一个数，抽屉里的值和这块一致 | 测试覆盖，演示数据下核对过 |
| DK7a | 打开合计、输入和输出，再点开明细 | 大数用万、亿，悬停看完整数，手机在明细顶部看原值。导出保留原值 | 1440 和 390 宽度检查 |
| DK7b | 选“缓存读”，两次分别报 80、0，第三次没报缓存读 | 平均 40，排行和拆分只列前两次 | 测试覆盖 |
| DK8 | 期间里有的后端只报上下文占用 | “报了的占比”小于 100%，“各后端报没报 token”列出它没报的次数，合计里不把它当 0 | 测试覆盖，截图 `insights-tokens` |
| DK9 | 成员打开数据页 | 只有自己触发和有权看的运行，token 也一样；“按什么拆”里没有“人”；打不开别人运行的明细 | 测试覆盖 |
| DK10 | 第二天看“每天存下的用量” | 多了 token 的四个指标（按后端和模型、按运行类型和触发方式、缓存读、报没报）；升级前已经存过的日子也补上 | 测试覆盖 |

## 指标的来历、确认和画法（2026-11-21）

| 编号 | 操作 | 预期 | 状态 |
| --- | --- | --- | --- |
| MP1 | 升级后打开“数据 → 工作数据” | 以前助手定义的工作指标都在最上面“AI 提议的 N”一节，按工作线分组、组名旁写几个，说明写着“照样在取数，变化不会告诉你，也不会来问你”；其中不定期又没挂观测计划的、7 天没取到一个数的随后被助手自己收掉，列在下面“助手收掉的提议”里（见 metric-02）；omem 自己的用量不受影响 | 测试覆盖迁移 |
| MP2 | 让后台运行按观测计划定义一个新指标（写了 why，定了多久取一次或挂了计划那一节）；再让看线的运行试着定义一个 | 前者是提议：带“它回答什么问题”和计划那一节的引用；照样按时取数，越过门槛不通知、不写时间线；没写 why 的、不定期又没挂观测计划的、决策模型按门槛判不过的被拒并带原因（见 metric-01）。看线的运行没有 `metric_define`，只能给已有的指标记数 | 测试覆盖，真实模型待验 |
| MP3 | 在自己的对话里说“帮我盯着新平台的流量占比” | 直接生效（不是提议），变化超过门槛告诉你 | 测试覆盖（本人的工具），真实模型待验 |
| MP4 | 在“AI 提议的”一节对一个提议点“保留”（行上的按钮，或点开后详情里的） | 它从这一节移到“在看的”，确认时间记下，此后越过门槛会通知；“全部保留”“这一组都保留”一次定多个 | 测试覆盖接口 |
| MP5 | 点“改”，改门槛、画法（几组并排、按哪个维度、另画占比），“保存并保留” | 图马上换成新的画法，提议变成在看 | 浏览器里核对过 |
| MP6 | 点“不要”，写一句理由 | 不再取数、不在这里显示；助手之后定义同名指标被拒并看到你的理由；`metric_read` 列表和下一次提议的结果里有“本人最近是这么定的” | 测试覆盖 |
| MP7 | 点一个数，再点另一个，再点同一个，或按 Esc | 详情在这一排下面换成另一个、再收起；选中的那个有底色和下划线；这一排的数字不重新跳；Esc 先关“改”的表单再关详情，焦点回到那个数 | 浏览器里核对过（1440 / 390） |
| MP8 | 打开只有一天数据的分维度指标 | 写成“只有 1 天的数：11-19 新 1,284 单 / 旧 2,906 单”，不画空的线；卡片标题写大数是哪一组，下面写另一组 | 浏览器里核对过 |
| MP9 | 打开还没取过数的指标 | 写清从哪个系统、多久取一次、第一次大概什么时候；按需取的说明要按时看就改成每天 | 待真机 |
| MP10 | 让助手写一份带两张图的分析 | 写在 `数据/报表/` 下；文件栏“报表”里点开，构成和排行直接画出来；挂在线上的也出现在线的“数据”一栏 | 截图 `insights-report`，测试覆盖列表 |
| MP11 | 一条线结束再重新打开 | 线上的提议和在看的指标一起停；重新打开后提议仍是提议 | 测试覆盖 |

## 第二轮网页对接的服务端接口（2026-11-22）

### 流程服务端字段与停用引用

- 启用示例插件，保存带信号、运行器和检查的流程；停用后只改阶段名称，校验成功并列出 unavailableReferences，保存成功。检查原样保存成功，校验结果与列表列出 unavailableChecks。新增能力、更换阶段 id、改参数或检查范围时拒绝；重新启用后错误参数仍被 JSON Schema 拒绝。

- 用 HTTP PUT 提交含运行器的流程并回答启用；停用插件后只改运行器阶段名称再次 PUT，返回 askId。GET /api/flows 的 drafts 持续包含这张卡，已保存定义仍是旧名称；本人通过 POST /api/asks/:id/answer 选择启用后，重读列表得到新阶段名和原运行器参数，草稿消失。停用期间改参数的 PUT 仍返回 400。假插件在隔离和进程内两种模式验证，不启动真实 Agent。

- 读取包含本人、助手、档案、等待、插件运行器的流程列表，核对 stageSummaries 中的类型、全名、显示名、参数及 time；停用能力仍有全名。

- 分别读取 trials、fixes 对象阶段的列表摘要：carrier.kind 仍为 object，id 保留对象名，carrier.run 带 assistant/profile 类型、档案 id/name 和技能，未指定档案时为 assistant、未指定技能时为 null。流程包含多个 trials 时，fixes 只继承首个 trials 的 agent、skill；分别验证全部继承、只覆盖档案（含显式 assistant）、只覆盖技能、全部覆盖，结果与改后重跑一致。GET 不改写原始 definition。

- 查看正在执行的插件阶段，carrier.runner 是运行器全名与名称；等待信号阶段的 waitingSignal 带信号全名与名称。停用后仍有 id，名称回退为全名；事项查看者可直接读取。

- 用只有事项流程查看权的成员读取被检查拦下的阶段，先看到 pending；本人选择“等处理”后是 answered/hold，重新交结果并选择“仍然通过”后是 done 与 answered/override，时间匹配处理卡。成员回答仍返回 403；重开后不显示旧结果。

- 分别只在档位、角色、档案、fallback、任务候选、角色模型和评审轮换里选择示例插件后端。停用后 GET /api/settings 的 agents 和 unavailableBackends 仍有它，带插件来源与不可用原因；不执行旧命令。

### 本人沙箱状态

- 单独给一个内置角色、档案和规则打开完全访问，读取 /api/security/sandbox：home 为规范化主目录，fullAccessGrants 分组列出相应 id/name，普通规则不出现。规则 JSON 带空格也能识别，查询计划使用 rules_full_access。成员即使有安全设置查看权也返回 403。

### 成员档案与技能列表

- 无档案管理能力的成员读取 /api/agents 和 /api/skills，每项 canEdit/canDelete 为 false；DELETE 对两类对象均返回 403，原内容保持。本人本地档案、技能为 true；未覆盖的插件档案 canEdit=true、canDelete=false。

### 豆包 CLI 工作目录

- 假帮助分别声明 -C、--cwd、--directory 或无目录参数，核对参数在 --resume/-p 之前。连续运行只读帮助一次；无参数时假进程收到正确 cwd。升级二进制或改变启动配置后重新探测。

### 豆包 CLI 新版：ACP 与删除会话（2026-11-25）

- 帮助识别：同时含 `doubao acp serve`、`doubao model list`、`doubao delete <会话ID>` 的帮助得到三项能力，只有 `-p` 的旧帮助都没有；新版后端的 `omemAccess` 为 `mcp`，旧版仍为 `shell-bridge`。替身 `delete` 对 `conversation-42` 删除编号 42，`not_found` 算已删，其他失败报“删除会话失败”。覆盖见 `test/adapters/backends/doubao/doubao-cli.test.ts`。
- 真机（CLI 2.38.2，`Doubao 2.1 Turbo / low`）：临时库里一个虚构空间，单次任务让它调用 `list_spaces`。运行事件有 `omem / list_spaces` 工具步骤、`prompt` 事件 `omemAccess=mcp`，结束后状态为“已清理后端会话”，`doubao --list` 里没有这次的会话。再开保留会话记一个暗号，续问能答出，`retireSession` 后同样从列表消失。
- 升级前的会话：用 `doubao -p` 开一轮记暗号，拿到数字会话编号，再以它为 `resumeSessionId` 走新版：事件为“已恢复”、会话 ID 为 `conversation-<编号>`，能答出暗号；`retireSession` 后从 `doubao --list` 消失。
- 旧版 CLI（帮助里没有 `acp serve`）照旧走 `-p`：本节之前的豆包 CLI 用例不变。
- 按本地记录删除（2026-12-03）：假的数据目录里 `doubao_cli/doubao-cli-pc-login/<账号>/db_storage.json` 记着 `acp:session:<ID>` → `{"conversationId":"77"}`（也有再编码一层的字符串，CLI 2.38.2 实际这样写），删除这个 ACP 会话直接 `doubao delete 77`，不启动 `acp serve`；编号不是纯数字或没有记录时返回空、走慢的查法。真机：常驻服务器上积压的豆包 CLI 待清理会话在部署后一小时内清空，`doubao --list` 里对应的会话消失。覆盖见 `test/adapters/backends/doubao/doubao-cli.test.ts`。
- 归档命令说会话已不在（替身 `FAKE_ARCHIVE_GONE` 打出 “no rollout found for thread id …” 并以 1 退出）算归档完成，别的非零退出仍报“退出码 1”。真机：TraeX 对已在 `archived_sessions` 里的会话再跑 `traex archive`，清理记录随之删除，不再累计失败次数。覆盖见 `test/kernel/agent/sessions/background-sessions.test.ts`。
- 慢的后端不挡别的：两个替身后端，一个删除要等 4 秒、记了 2 个待删会话，另一个立刻删、记了 3 个；恢复清理开始后，快的 3 个在慢的第 2 个删完之前全部删掉，最后 5 个都删了。覆盖见 `test/kernel/agent/sessions/session-cleanup-lifecycle.test.ts`。
- 没收尾的交办：一个九天前取消、八天前评审过的交办，编码与评审会话被删；一个九天前开始、两天前还续过一轮的交办，和一个今天失败的交办，会话都留着。覆盖见 `test/kernel/agent/sessions/session-cleanup-lifecycle.test.ts`。

### 插件在调用时判定只读，兜底照样借（2026-11-30）

- 打开“本人的登录兜底”，在本人也在的群里让不是 omem 用户的同事问一件要跑只读命令的事：本人不收卡片，命令用本人的登录跑完，运行事件写“替群里的同事 … 运行只读命令”，`audit_events` 有 `credentials.command`（带 `asker`）；同一轮里一条不是只读的调用仍发卡片，卡片有“只这一次 / 这次运行里的同类操作 / 拒绝”，选第二项后这次运行里同类调用不再问，插件判定要批准的写操作照旧单独问。关掉开关：只读调用也发卡片。
- 助手在群里替不是 omem 用户的同事查事情、一条命令正等本人批准时，本人在群里说“换我的权限，别一条条申请了”：前台调用 `use_owner_login`，等着的卡片变成已批准、那条命令跑完，这一轮之后的命令不再发卡片，运行事件和 `audit_events`（`credentials.owner-login`）各有一条；回复里说的是“已放行”，称呼本人用名字或“你”。同事自己说“用他的权限”时前台没有这个工具，什么都不变；插件判定为写的命令仍然发卡片。
- 成员在群里问一件要跑只读命令的事、他自己的登录查不动，那一轮刚开始不到 3 分钟时本人在群里说“用我的权限吧”：前台当场回应“已放行”，那一轮接下来的只读命令运行事件写“说了这一轮用他的 …”、直接用本人的登录跑，不先试成员的、也不提醒他授权；“本人的登录兜底”关着也一样。成员自己说“用他的权限”什么都不变；写命令仍用成员自己的登录。（`test/loops/chat/front-owner-login.test.ts`、`test/kernel/agent/credentials/credential-execution.test.ts`；2026-12-03）
- 助手在群里回答别人、或把宿主的拒绝说明转述给别人时，不出现“本人”两个字：对别人写本人的名字，对本人自己写“你”；非发起人发 `/stop` 得到的固定回复同样写名字。
- 成员在群里发 `/演示`、点只有本人能点的卡片按钮、在网页上碰到只对本人开放的接口：看到的拒绝写的是本人的名字。成员的一轮里工具拒绝（“这项操作仅限 …”）同样写名字，而“to 是本人自己”这类指成员自己的话不变；本人自己的一轮不变。
- 本人在群里答了一张问答卡片：卡片上的回答人是本人的名字。交办的进度卡停下时写“等你处理”。
- 在 HOME 下挂一个目录（或用受限身份的一轮），让基于 Codex 的后端在只读的工作目录里跑一条命令：命令照常执行，运行状态写“工作目录只读：本轮在里面写的东西不落盘、结束即丢”，宿主的工作目录里没有多出 `.git`、`.codex`。工作目录可写的一轮不加这一层。
- 成员的只读命令一天里在三个不同资源上跑出“没权限”、本人的登录都查到了：他只收到一条提醒（写明这次已用本人的登录查了）；本人的登录没查到的，每个资源的申请链接各发一次。
- 凭据插件在 `outcomes.denied` 里写 `{ json: "$.error.message", contains: "缺少调用权限" }`：报错文案里带这段文字（前后有变化的内容）时算没权限，成员的只读命令照常换本人的登录；字段不是字符串或不含这段时算普通失败。
- 凭据插件给命令加 `readOnlyCall`，对某条调用返回 true：没登录的成员在打开“本人的登录兜底”时跑这条，运行事件出现“这次用…的登录”，结果交回他的运行；返回 false、抛错或超过 3 秒时不借，和没声明一样。
- `readOnlyCall` 收到的上下文是本人的（`userId` 为本人），成员自己的插件设置（比如个人接口白名单）不影响判定。
- 本人自己的运行不调用 `readOnlyCall`。

### 一轮开始后第一个超时点不再误杀（2026-11-30）

- 让一个对话轮次连续调工具超过 `idleTimeoutMs`（可以先把后端的空闲超时改成 2 分钟）：这一轮不会在开始后正好一个超时长度时以“没有任何活动”停掉；真的安静超过超时才停。
- 在 Linux 上让编码 Agent 跑一条十几分钟不输出的命令（如干净环境里的完整构建）：过了 `idleTimeoutMs` 运行记录出现“命令…没有输出，看它起的进程还在不在干活”，之后每分钟看一次这条命令起的子进程（CPU 时间、读写字节、新进程），在干活就接着等，命令结束后这一轮照常继续；一直在干活也最多等 `commandIdleTimeoutMs`（后端档案里设，默认 2 小时）。
- 让 Agent 卡在一条什么也不干的命令上（如 `sleep 100000` 或等输入），或卡在自己的审批上：过了 `idleTimeoutMs` 再看一次没有动静就停，错误写“它起的进程也没有在干活”。macOS、Windows 上读不到进程信息，固定再等到 30 分钟。卡在读文件之类不是命令的工具调用上，仍按 `idleTimeoutMs` 停。
- 线上核对：报“没有任何活动”的运行，错误时间减去这一轮的 `prompt` 事件不应再落在超时长度附近、而最后一次工具活动又在几十秒内。

### 内置技能按文件跟新版，改过的在技能页标出来（2026-12-01）

- 准备：某个内置技能的 SKILL.md 被你或助手改过，它的脚本或参考文档没人动。
- 升级 omem 并重启：脚本和参考文档换成新版；SKILL.md 里 omem 新版改的段落合进来，助手加的内容还在；知识库 Git 里有 `omem: update built-in skills 名字（文件）` 和 `omem: merge built-in skills 名字（SKILL.md）`。新版和改动落在同一段时，SKILL.md 保持原样。
- 打开 Agent → 技能：这个技能在列表里标着“内置·已改过”，悬停看到是哪几个文件；详情里写着“内置技能。SKILL.md 和 omem 自带的新版不一样……”，旁边有“换成内置新版”。
- 点“换成内置新版”并确认：内容换成 omem 自带的版本，标记消失；最近的改动里能看到旧内容。
- 自动化覆盖：`test/kernel/base/desktop-control.test.ts`。

### 成员的写操作没权限时请本人批准用本人的登录执行（2026-12-01）

- 准备：打开 设置 → 安全 → 本人的登录兜底；一个成员登录了自己的凭据，但没有某个写操作的权限（例如接口测试的调用权限）。
- 他让助手执行这条写操作：第一次用他自己的登录跑，结果没权限（即使命令退出码是 0、输出里写着权限检查没过），助手说明可以他自己申请，或请本人执行。
- 他说请本人执行：助手原样再跑一次，你私聊收到卡片，写明是谁、哪件任务、完整命令；他自己点不了。点“用我的账号执行这一次”：命令用你的登录执行，结果交回他的对话，审计里有 `credentials.owner-write`。点“不行”或十分钟不理：命令不执行，助手告诉他去申请权限。
- 同一条命令再跑一次：先用他自己的登录，没权限再问你，不会记住上次的批准。
- 关掉“本人的登录兜底”：不再发卡片。
- 自动化覆盖：`test/kernel/agent/credentials/credential-execution.test.ts`。

### 成员借用本人 AI 登录时，命令仍用他自己的登录（2026-11-30）

- 准备：一个装了凭据插件的成员，他的 AI 后端设为“借用本人的”，没有自己的 AI 登录；插件登记某个公司 CLI，其中一个子命令登记为只读。
- 他已在 账号 → 凭据 登录：在对话里让助手跑一条写子命令（提交、部署之类，请求体从 stdin 传、或读工作区里的补丁文件）。命令照常过操作规则，要审批的先等批准；执行时用的是他的登录，stdin 和工作区文件都读得到，结果交回对话；运行事件写明用了他自己的登录，审计（沙箱运行是 `command.execute`）的 `holder` 是他，凭据的“最近使用”记在他那份上。只读子命令同样用他的登录。他的登录报没权限时，申请链接给的是他，本人的登录不去试。
- 他没登录：同一条写子命令不执行，助手说明他没有可用登录；他私聊收到登录链接，授权完成后对话自动接着做。打开“本人的登录兜底”再试一次，写命令仍不用本人的登录；只读子命令照旧先提醒他、再用本人的登录跑完。
- 同一轮里跑 `gh` 这类标准登录的命令：拒绝说明写“凭据插件登记的命令会改用发起人自己的登录运行，gh 不是这类命令”，建议他接入自己的 AI 账号；不再出现“命令的登录不跟着借”。
- 登录前撤回一处空间权限、取消原运行或归档会话。授权回调到达后，这条会话不再自动继续，其他等待中的有效会话照常继续。
- 同一会话第二轮撤回群和写入权限，原令牌及其别名都只剩本轮权限。换账号的令牌无法接管旧会话。
- 自动化覆盖见 `test/kernel/agent/credentials/credential-execution.test.ts`、`test/kernel/agent/commands/command-executor.test.ts`、`test/kernel/agent/sessions/live-session-tools.test.ts` 和 `test/kernel/identity/connections/login-resume.test.ts`。

### 豆包 CLI 启动即退出（2026-11-30）

- 替身 CLI 启动后立刻以退出码 7 退出，omem 仍开着它的标准输入：外壳立刻以 7 退出，标准错误原样带回（`test/adapters/backends/doubao/doubao-cli.test.ts`）；正常一轮经命名管道收发不变。
- 真机：`doubao acp serve` 经新外壳收到 `initialize` 并回复。

### 豆包 CLI 标准输入（2026-11-22）

- 替身在标准输入是字符设备时返回退出码 2 和“无法以 UTF-8 格式读取标准输入”，在 Node socket 时返回“无法连接标准输入”；普通文件内容会追加到提示。分别传短提示和超过内联上限的提示，核对原提示完整到达、stdin 没有额外上下文、回复及会话事件正常。运行结束及模型探测结束后，临时输入文件均已删除。覆盖见 `test/adapters/backends/doubao/doubao-cli.test.ts`。
- 真机在临时工作目录只发“只回复两个字：收到”，对比 Node `stdio: ignore`、继承非终端 stdin、显式 `/dev/null`、关闭的 Node 管道和空普通文件；分别前置 `-C` 或只用进程 cwd，再对比内联提示和让它读提示文件。检查帮助里的 `-p -`、省略 `-p` 的值及区域设置。记录每次退出码和输出，结束后通过现有 OpenAPI 删除此次创建的会话并核对不存在，删除试验目录。
- CLI 2.37.1 实测：`ignore` / `/dev/null` / 非终端继承输入可报读取失败，Node 管道报原生输入桥不接纳 socket；空普通文件成功。`LANG` / `LC_ALL` 为 `C` 或不设置时，空文件同样返回“收到”。修复后的 `runDoubaoCli` 用 `GPT 6.1 Sol / high / ask_risky` 走长提示文件分支，返回“收到”，随后删除会话成功。试验还出现共享服务连接中断及一次 90 秒取消，完整组合和输出放在交付产物。Windows 真机未跑。

### 向量已有数量和还差多少

- 给库内分块和有效记忆各生成向量，关闭提供者后 /api/search/providers 的 embeddings.embedded 仍分别计数及合计。工作区分块不计入，pending 不变。用 EXPLAIN QUERY PLAN 核对 chunks_vector_space、search_rows_embedded，不扫向量大表。
- 片段积压几千条时改一页 Wiki、记一条记忆，它们在头几批里就有向量。另一个空间也有积压时，两个空间轮着算。设置页按类列出还差多少，差 0 的不列；关掉记忆这一类后不再算，也不列。
- 让假服务不收其中一段：别的都有向量，设置页写着服务不收哪一类的几条和理由。10 分钟后它单独再试一次，再不收就隔一小时。记忆改过正文的马上再试。
- 让假服务什么都不收，或者停掉它：请求停 30 秒，不把哪一段记成不收；恢复后接着算。正在算时关掉服务，那一批不写，也没有新请求。

对应自动化：`test/context/search/vectors/encode-turns.test.ts`、`encode-batches.test.ts`、`encode-backlog.test.ts`。

### 重排检测配置

- 先保存带 keyRef 的重排接口，再检测一份只给 model/url/apiKeyEnv 的 api，或明确给 keyRef=null：假服务收到环境变量密钥而非旧服务商密钥，设置不变。api=null 清整份检测配置，未发请求；省略 api 时仍使用保存配置。

### 进度尝试的访问档位

- 同一任务先只读调查、再可写尝试，读取运行或事项进度，attempts 的 access 依次是 read/write，与任务板原记录相同；隐藏运行仍不出现在投影里。

### 知识设置的只读后端能力

- 给成员只授予 settings.knowledge.view：GET /api/settings?section=knowledge 返回后端摘要与 canProbe=false，包含自己的缓存或宿主缓存；命令、参数、环境变量、路径、密钥、私有错误和 modelNotes 不出现。POST /api/agents/:id/probe 的非刷新请求只读缓存；清掉缓存后返回空 models/efforts，不启动后端。refresh=true 和修改设置均为 403，检索提供者状态为 200。

## “编码”：交办、方案、需求合成一项（2026-11-24）

- 左侧菜单有“编码”，没有“需求”；本人和有看编码、看方案或看需求任一能力的成员看得到。列表列顶上是“交办 / 方案 / 需求”三个标签，只显示自己能看的；打开一个看不了的标签时转到第一个能看的。
- “交办”：原来运行页“编码”的列表（按等谁分组、搜索、当前空间 / 所有空间），列表上方“交办”按钮打开交办对话框（实现 / 评审分支），Esc 关闭、焦点回到按钮；开始后打开新的这次交办。没选中时右边是说明和“交办编码任务”按钮。
- 交办的“需求点”标签：列出功能点和最近的状态；点一个只看它这一轮的变更点和代码，左上角返回全部，“需求和验收”打开它在“需求”标签里的页面。
- “方案”：左边全部方案（来历、空间筛选），右边是选中的方案；“+”跟进一份技术方案，建好后打开它。
- “需求”：树和详情同以前；需求点下“编码”的一行点开转到“交办”里的那次交办，树不再变成交办的变更目录；最近一次评审的“第 N 轮”、编码交的测试结果的“第 N 轮”都打开交办。
- 运行页没有“编码 / 全部运行”切换和“交办”按钮；打开一个编码运行（`#/runs/<编码运行>`，通知和飞书卡片里的链接）转到 `#/code/<id>`，查询参数保留；在 `#/code/<id>` 打开一个不是编码的运行转回运行页。
- 旧地址：`#/reqs`、`#/reqs/<节点>` 转到 `#/code/reqs/…`，`#/reqs/<节点>?work=<运行>&tab=…` 转到那次交办和标签；`#/designs`、`#/design/<id>` 转到 `#/code/designs/…`。
- 验证记录：`npx vue-tsc --noEmit -p web/tsconfig.json`；`test/loops/flows/flow-web.test.ts`、`test/context/work/work-web.test.ts`（方案和编码交办的链接）等 11 个文件；在截图脚本的虚构数据（示例商城 · 退款改造）上走了三个标签、交办对话框、需求点 → 代码、需求 → 交办、上面几条旧地址，1440 和 390 宽度六个页面都没有横向溢出。成员只看得到部分标签的情况没有用真实成员账号走过。

### 持续跟进的规则：盯一类反复发生的事

运行 `npx vitest run test/loops/situations/situation-instances.test.ts --maxWorkers=2`：默认并发 3、每日 12、窗口 240 分钟；两条规则的上限独立；配置时拒绝超过硬顶或非整数时长；续信号使用新的规则窗口。同群两条信号进同一次，过了窗口但还在进行中的也不另开；不同群独立，不调用决策模型。`EXPLAIN QUERY PLAN` 使用 `situation_active_chat`。关闭按群分次仍走原归属判断，不自动绑定群。

运行 `npx vitest run test/loops/situations/situation-instances.test.ts --maxWorkers=2` 还覆盖结束条件：开始条件不命中的已解决卡片只排一次收尾，群解散可结束绑定实例；安静期限只由真人推进，机器人不影响，定时查询使用 `situation_quiet_due`；检查排队期间真人发言会推进期限，重读后不提前结束。收尾运行超时仍结束实例。

运行 `pnpm exec vitest run test/loops/situations/team-look.test.ts test/loops/situations/module-situations-off.test.ts`。核对默认关闭、逐条开启、多人分别收到原群私卡、跨规则去重、成员每日次数和项目范围。成员已回复、移出项目、身份未验证、重复绑定、运行中换绑、停用、快模型没答完或私卡失败时，不找本人也不转群发。

开启团队私卡后，没点名的新问题和只 @ 全员的消息不建事项、不排任务。已有跟进或命中标识时也不占本人回复名额。本人先接手、话题号后到时，普通跟帖沿用接手时间。关着团队私卡时，没点名的新话题仍按原规则处理。

用演示项目在 1440 和 390 宽度打开规则设置，开启团队私卡、保存、刷新。关掉按群分次时开关随之关闭。选择非项目空间时显示原因，不能开启。

运行 `pnpm exec vitest run test/loops/situations/addressing.test.ts`。只 @ 别人的问题和话题跟帖不占本人回复名额，不建事项、不跑预查。核对机器人、采集与历史重放，检查换话题、本人接手、引用链和旧草稿。主消息流里：提单人 @ 同事后补充、同事不带 @ 作答、值班卡把提单人和当班的人一起点名，都不找本人；新来的人提问、本人被 @ 或说过话之后照常处理；助手事后想回同事之间的那条，也不替本人起草。

运行 `pnpm exec vitest run test/kernel/identity/capture/written-by.test.ts test/kernel/db/owner-messages-migration.test.ts test/kernel/identity/connections/connections.test.ts`。成员采集的群里，成员的话不算本人说过，本人的话仍算；成员自己空间的正文照旧标成员为“（本人）”；旧库升级后标错的行改回，本人两个 id 的行和认不出的行不动。
模拟首条消息没有话题号，后来才拿到根消息或采集记录。确认成员建议不重复排队，普通跟帖不延长窗口，本人接手后引用原消息也能继续。

运行 `pnpm exec vitest run test/loops/situations/owner-moves.test.ts`。无共同对象的跨群发言不调模型，跨页同时间消息不漏。命中的发言合批、扣深查次数、不续期。连续两轮只因外部发言唤起且判为无关，临时只收关联会话和群里的本人发言。验证混合批次、重复记录、失败、到期、手动恢复和权限。规则页“各次”在桌面和手机上都能看原因与时限，点恢复后刷新不再显示限制。

运行 `pnpm exec vitest run test/loops/situations/situations.test.ts`。用假 ACP 编译开始条件和处理实例；验证规则启停删除两边一致、无模型归最近一次、有模型能另开或忽略、窗口收尾、其他运行看到现状、外来发现和本人发言回流且不重复、提议的确认与拒绝、实例上限。HTTP 字段见 [持续跟进的规则](loops/situations.md)。

运行 `pnpm exec vitest run test/loops/situations/situation-rules.test.ts`（规则页那一面）：生成的规则名没有前缀；`PUT /api/rules/situation:<id>` 直接改条件后记 `origin.manual`，之后换一句话（`save_situation` 或关注接口）返回 `conditionsKept` 且条件不变，`regenerate: true` 才重编并清掉 `manual`；带 `fromSentence` 保存的不算手改；规则页改名、关开关同步到持续跟进，定时触发 422，传别的动作被忽略；规则页删除连同持续跟进一起删；新建可只给条件不写那句话，但选 AI 判断时必须写；成员改、停、删、重编都被拒；启动迁移只去掉 `origin.kind = situation` 的规则名里的“情境：”。

运行 `npx vitest run test/loops/situations/situation-claim.test.ts --maxWorkers=2`：本人、成员、非成员 @ 均进入绑定会话，身份和材料说明明确，回复固定在提问消息下且 @ 提问人，多条合并后按各自 reply_to 分别回复；访客合用每小时限额，关闭 claimChat 不接管。机器人入口不创建提问人会话或访客运行。

运行 `npx vitest run test/loops/situations/situation-escalations.test.ts --maxWorkers=2`：三类步骤按等待顺序执行，重开数据库后仍接续并补查已采集的名单消息；邀请请求返回前收到入群事件也能识别，跨应用身份匹配、同名的其他人不算。接手人的非 @ 发言回到协助会话。名单对象说话或群指令找来的真人加入转 assist，其他人不算；全部失败通知本人；升级名单外不走机器人邀请，保留 lark_invite 审批路径。真实群指令是否被工单系统接受需在目标群试。

运行 `npx vitest run test/loops/situations/situation-marks.test.ts --maxWorkers=2`：选“只记不发”时，处理回复和快速首条都不发群，记录时间、内容、依据和运行；收尾附首批已存回复与真人后答，用 `read_situation_review` 分页读全；超过 1000 条已存回复和同时间真人消息不会丢，处理者只能判断本次保存的回复。首次响应只记一次，业务归属、结局、协助转换留记录；接口拒绝成员，最多读 1000 条。`test/kernel/peers/pull-complete.test.ts` 的本机跟进记录用例验证完整和精简快照均不携带 marks、升级等待、访客限额，合并不覆盖本机记录。

运行 `pnpm exec vitest run test/loops/situations/situations-chat.test.ts test/adapters/channels/lark/lark.test.ts`。检查草稿上的持续跟进名称、群名、发言人、原话摘要和话题链接。点发送后只有回复正文进入原话题。私聊显示联系人姓名，查不到时提示未识别。同一位置重复拟稿不打扰，改稿更新原卡，更新失败换卡。旧版本、重复点击、换人后的旧卡都不能发。用 `test/loops/uidesign/uidesign-briefs.test.ts` 核对成员草稿不计入本人待处理。

持续跟进默认不发，绑定不发送；先给本人看和直接发都只面向已绑定的群；私聊、话题 ID、本人未加入或无法确认的群、别的运行均不能绑定。换群写时间线、旧草稿不能发、已有群材料挂到事项；确认改回复档后生效，结束不往群里发小结。

网页（`pnpm run build && node scripts/doc-screens.ts --serve` 的演示数据）：

- 规则页列表里“项目 A 例行演练”标“持续跟进”，开关能停用和启用（刷新后工作页右栏同步）。
- 打开它是四个分栏：设置 / 各次 / 经验和案例 / 触发记录，地址带 `tab`，旧地址 `#/listen/ctx_demo_drill?tab=rounds` 跳到 `#/rules?id=situation:ctx_demo_drill&tab=rounds`。
- 设置里改一个条件后保存，“用一句话描述”下写着条件是你改过的；改那句话再保存，条件不变；点“重新生成条件”后条件按那句话重填。“做什么”只有持续跟进，下面是说明、处理者和空间（并排，控件顶对齐，说明在控件下）、这一次的群里（三档，保存后刷新回显）、快速通道。
- 各次：“手动开始一次”写一句关于什么，进行中多一次、带事项链接；“结束”写一句小结，它移到“结束了的”。事项页顶部写着这是哪条持续跟进开的一次。
- 触发记录里机器人卡片那条只显示三行，“展开全部”后看到整段 JSON 和长链接，不撑宽卡片。
- 新建：列表“＋”选“持续跟进”或工作页右栏的“＋”，不写那句话、直接设条件也能保存。“需要你处理”里的提议点“改一改”打开规则页填好的新建表单。
- 事项收尾时，从本人的三轮对话提议持续跟进。另一个事项的收尾运行、限定空间的运行都不能读取这批记录并发卡。
- `ROUTES=… node scripts/screens.ts <地址> <目录>` 对上面四个分栏、新建页、列表和工作页在 1440 / 390 两种宽度报告没有溢出。

2026-11-25 记录：上面的接口测试都跑过；网页在演示数据上截了四个分栏、新建、列表和工作页（1440 / 390），检查脚本报告没有溢出；没在真实服务上点过。

## 通知与卡片整理（2026-12-01）

### 通知出口

验收行 43d3–43d10 在“学本人怎么回、知识库的文档归位……”一节的表里；没有权限读的链接一天只提醒一条是“飞书文档材料”一节的 D5。

### Wiki 未决问题

验收行 23f、23g、23j、23n、23n1、23o、23u–23x 在“Wiki 生成时的检查与核对”一节的表里。

### 流程与巡检与提交关联

- 流程里一段写了 `gate: auto` 的阶段连着开始 4 段以上：不出“开始吗”。同一流程带 `repeat`：新一轮开始前出一次确认。
- 流程阶段运行调用 `notify(entity: item)`：网页通知里有这条，飞书不单独推，汇总里这个流程只有一行；卡片没有“已处理 / 忽略”；正文里的裸运行 id 变成“运行记录”链接。最后一段的同样调用照常推。
- 群里出现原定范围内的新反馈：对应阶段被重开，事项时间线有记录，本人没有收到“已并进新变化”；重做后的结果开头说明因为什么、哪里变了。
- 本人在助手会话里推进一件事时，巡检为这件事发出的、只引用该会话或机器人回执的通知：通知页能看到并带“没有再推”的原因，飞书没有卡片。引用了别的群的照常推。
- 一件关注中的事项 3 小时前已经通知过本人某个卡点，之后没有新变化：巡检任务里“最近 24 小时已经告诉过本人的”列出那条通知和本人的反应，巡检不再发同一个卡点；卡点换了再发时，正文第一句说明和上次相比变了什么。
- 本人在仓库里直接提交、提交确定属于一件在办事项：事项材料里多了这条分支，时间线有一笔，没有卡片和通知；在材料里移掉分支即撤回。对不上的提交：什么都不发生。
- 收窄已排队的认领运行能读的空间。模型不接收原先跨空间的事项列表，提交游标不动。

### 评审与编码交办

- 让助手评审一条同事的分支（分支上没有你的 Git 邮箱的提交，或发起时说明是别人的）：评审结束后没有“按评审修改 / 先不改”的卡片；你收到一次结论（助手在对话里说，或流程的阶段卡片，或一条通知），里面是一句话结论、几条要点和最严重的几个问题，没有“N files changed”和“检查通过”，问题不带文件路径。对助手说“按评审改一下”，它不会在这条分支上开交办，会说明这是别人的分支。评审页概览选问题点“开始修改”仍然可以。
- 评审自己的分支：卡片上有“按评审修改 / 先不改”，问题表最多 5 行、三列，超过的写“另有 N 个，在网页上看”；检查没通过时卡片写出是哪条命令。
- 交办完成后在卡片上点“确认并推送”：这张卡片变成已回答，下面写“已推送到 <分支>，工作区已归还。”；飞书里没有另一条“已确认”的消息，网页通知列表里有一条记录。目标分支有新提交时：卡片写“还没推送……”，另有一条“先同步再确认：<交办的名字>”。
- 交办先推上去验证，之后一轮改了已推送提交的提交信息（amend）再点“确认并推送”：直接推送成功，结果里多一行“origin/<分支> 上的 1 个提交是本地提交改写前的旧版本……已用本地版本覆盖”。远端有同事新推的提交时仍被拒，提示里列出那几个提交；失败通知写“提交都还在本地的工作分支上，没有丢”，不再写“改动还在工作区里”。
- 对助手说“把工作分支同步到 main，没问题就推上去”：同步的交办完成后，飞书里不出现“交办完成”的确认卡又被撤回；助手推送后直接告诉你结果。助手没有推（比如它问了你一个问题），它那一轮结束后确认卡才出现。
- 一份没给轮数的交办，编码 Agent 估了 1 轮、实际做了 3 轮才完：中途没有“交办暂停”的通知。交办时给了 `max_rounds: 1`：第 1 轮后收到“交办暂停：<交办的名字>”，正文有“你定的 1 轮用完了”、还剩哪几项、回“继续”接着做。
- AI 账号额度用完时有三个交办在编码：飞书里只有一条提醒，标题“AI 额度用完，3 个交办停下”，正文列出三个交办的名字（能点开）、哪个后端什么时候恢复、恢复后怎么接着做；没有 JSON 报错原文，原文在各自的运行页。

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| othersreview-01 | 同事邮箱提交的分支，`createBranchReview` 不带 `othersWork` | `output.othersWork = true`，没有提问，`output.reviewConclusion.others = true`，一条不带 `askId` 的通知；`continue_code_run` 报错；`startFix` 不带 `ownHand` 被拒、带了可以；去掉 `output.othersWork` 后启动核对收起存量卡片 | `test/loops/coding/review/branch-review.test.ts` |
| codecards-01 | 助手发起的交办完成，接手回合在跑；之后结束 / 之后助手推送 / 扣满时间 | 确认卡先不发；回合结束仍等确认才发；助手推送则取消、从未发出；扣满 10 分钟发出 | `test/loops/coding/code-confirm-hold.test.ts` |
| codecards-02 | 两个交办先后因额度用完停下 | 第二条 `replaces` 第一条，标题“AI 额度用完，2 个交办停下”，正文有两个交办的名字，没有原始报错 | `test/loops/coding/code-stops.test.ts` |
| codecards-03 | 估 1 轮的交办，上一轮完成了一项 / 一项没完成 / 本人给的轮数 / 到上限 | 只有第一种 `until` 挪到 2 | `test/loops/coding/code-loop.test.ts` |

### 有人找你

- 有人找你的简短提醒：没有关注和规则的群里同事 @ 本人“周五下午评审，记得来”，几分钟后收到一张卡片，标题是“小王 在「项目 A 讨论群」找你：约周五下午评审，要你到场”这样的一句话，正文是原话，没有“[原消息]”字样；点“打开原消息”在飞书里跳到那条消息。同事 @ 本人“这个先不用改了”：不单独收到提醒（运行摘要写“不用管”，或“没有要你现在做的事，不单独推送”并出现在当天的汇总里）。
- 有人找你的处理结果：同事 @ 本人问一个要查的问题，提醒的标题是“小王 在「项目 A 讨论群」找你：<结论或要做的事>”，没有“---”、半截引用或草稿口气；正文先说结论，再是一小段连贯的来龙去脉，引用贴在句子后面，没有事项 id、运行 id，没有“候选”“流程第几段”“插件未启用”这类内部说法，末尾没有孤零零的“[原消息]”。卡片有“打开原消息”和“看助手查到的”。
- 要你定：同事 @ 本人请他做一件要拍板的事（“把这批账号加回白名单”），提醒标题是“……找你，要你定：…”，卡片上每个做法一个按钮，按钮上方写着各自会接着做什么。点带后续的那个：出现一次“有人找你（按你定的接着做）”的运行，接着原来的会话，做完再来一条提醒说做了什么；其中需要批准的操作照常弹批准卡。点不带后续的那个：卡片变成已选，没有新运行。在卡片上写一句别的回答：照那句话接着做。
- 规则和有人找你不重复：有一条“有人 @ 我评审就开始评审”的规则，同事在群里 @ 本人请他评审：只收到规则那边的消息，没有另一张“有人找你”的卡片；有人找你的运行摘要写“规则「…」接下了 / 处理了这条消息”，或处理记录里写让给了这条规则。
- 规则没做完交回：有一条“有人 @ 我，10 分钟没人回就交给助手”的规则，同事 @ 本人后有人找你让开（摘要写“规则「…」在等着处理”）。在运行页取消规则那次等待的运行：马上出现一条标题带“规则没处理完，交回这里”的有人找你运行，本人没读没回时照常分诊并提醒。
- 档案在处理里调 `notify`：分诊选中的 Agent 档案在说明里写“用 notify 告诉本人”，它处理一条 @：本人只收到一张有人找你的卡片（标题“谁 在「哪儿」找你：<notify 的标题>”，有“打开原消息”），没有第二条通知，运行事件里 `notify` 的返回提示以后用 `mention_result`。
- 草稿卡经豆包发送：私聊回复设为经豆包发送，在草稿卡上点“发送”：卡片先变成“正在经豆包发送”，几十秒后同一张卡片变成“已回复”并写明已在私聊里核对，没有另一条“已回复 某人”的消息。豆包没发出去时：卡片变成“没有发出”，另收到一条提醒，第一句写着不会再发、要回请自己回。

### 长任务

1. 让一个研究被自动跟进（或 `/跟进 …` 并确认任务书）。第一份报告后，飞书私聊收到一张卡：标题“长任务「名字」：按计划推进”，正文没有任务书和完成条件，手机一屏内；按钮是暂停、结束或不用跟进、看完整进度。
2. 等下一轮报告（阶段变化或有新完成的）：没有新消息，原来那张卡的内容变了。两轮内容一样时卡片不变。
3. 让跟进提出一个要本人定的问题：只收到一张问题卡，原来的状态卡标题变成“等你定 1 件事”，没有第二条新消息。不回答，等后面几轮：不再有新的问题卡。点问题卡上的“暂停这件长任务”：任务暂停，问题卡还在、还能答。回答后状态卡上的“等你”当场消失。
4. 在任意一张长任务卡上点“暂停”：卡片变成“已暂停”，按钮变成“继续”。之后不再收到这件任务的任何消息，运行页里没有新排的“检查长任务的新进展”。点“继续”：卡片恢复，运行页里重新排上定时检查和一轮跟进。
5. 停用跟进用的 AI，等定时检查触发两次以上：工作会话里只有一条“本轮停止”，私聊只有一张“跟进停住了”（写着原因，按钮有“再试一次”“换跟进的 AI”），运行页里没有新的失败的跟进运行。重新启用这个 AI：下一次定时检查后自动排上一轮跟进，卡片原地改回现状。当天再停用一次：卡片原地改成“跟进停住了”，私聊里不多一条；第二天再停住才新发一条（`test/loops/supervise/supervisor-notice.test.ts`）。跟进用 Claude 而周额度用完时，卡上写“额度用完，xx 恢复”，不写“出口结果过期了”，运行页里也没有每分钟一次的新会话。
6. 有几件进行中的研究或大交办、还没有跟进时重启服务：补挂后私聊里没有每件一张的新卡；到下一个汇总时点，它们在“这段时间的进展”里各占一行（两件以内是各自一张卡）。其中有卡住或等本人决定的，会单独发。
7. 同一件长任务有两张内容完全相同的待答问题卡时重启：较早的一张变成已取消（“同一个问题有更新的卡片，在那张上回答”），启动日志有一行“关掉 N 张重复提问的旧卡片”。
8. 网页通知页：一件长任务只占一条，标题是最新状态；点“这条之前更新过 N 次”列出之前各次的时间和标题，点标题看当时的正文。
9. 卡片正文里的运行引用点开是网页的运行页，看不到 `run:` 和运行 id。
10. 交办里有一项在等跟进答复（编码报了要上级定的问题），让跟进交一份状态是“等本人决定”、`askOwner` 为空的报告：被拒收，提示里列出那一项的编号和 `questionId`，本人这边没有新卡；把问题带进 `askOwner` 再交：收下，本人收到一张问题卡。状态不是“等本人决定”的报告不受影响（`test/loops/supervise/supervisor-code.test.ts`）。
11. 把一件长任务的每日唤醒上限设成 2：让一轮跟进失败（跟进的 AI 排不上队，或没交报告），当天次数不增加；跑成两轮后，定时检查发现新进展也不再起新的一轮，进度卡写“今天的 2 轮跟进用完了，零点以后接着跟进”，多一个“现在跟进一轮”，并新发一条（一天一次）。点这个按钮，或在话题里说一句、回答它的问题：马上跑一轮。暂停着的任务点不动，提示先点继续（`test/loops/supervise/supervisor.test.ts`）。

### 助手自己的改动与进化页

改动通知本身的验收（先说以后有什么不同、只留“撤回”、一小时内并进同一条、7 天收起）在“行为改动的对照、规则安静率与未恢复提醒”一节的前四条。

- 档案复盘里 coach 调 `propose_profile_change(kind="skill")`：技能立即是启用状态并挂到目标档案，`profile_proposals` 里是 `applied`；本人收到一条不急的通知，第一句是 coach 写的“以后会有什么不同”，不含 `msg:` 这类编号；工作页“等你处理”不增加。
- 在通知、飞书卡片或进化页点“撤回”：技能恢复到改动前（新建的被删除），这次挂上的档案卸掉；coach 再提同样内容被拒绝。
- 同一个工具在对话里调用、`kind` 是 `skill`：同样直接生效，本人就在这次对话里，改动通知只留在网页、不发飞书卡片。`kind` 是 `prompt` / `settings`：仍是待确认的提议。本人停用过的技能，复盘改它会报错、文件不变。
- 一个带 `requires` 的技能被复盘改后，`requires` 还在，只有说明和正文变了。
- 本人在网页上改过正文的技能，复盘再改它：技能不变，进化页多一条等你定的提议，点开第一句是“这个技能你自己改过，没有直接换，等你定。”；没有“技能更新了”的通知。Agent 写的、之后没人手改的技能，复盘改它仍然直接生效。
- 左侧导航 →「进化」（`#/evolution`）：能看到上面这些改动和待确认的提议，顶上一行写着生效、撤回、等你定各几条；按来源、对象、状态筛选有效，地址跟着变，去别的页面再后退回来筛选还在；点开一条有回放的提议，能看到每次回放的旧问题、结论和三个运行的链接；成员账号的导航里有这一项但只有“提议”页签，地址带 `tab=changes` 也看不到变化记录，直接请求 `/api/evolution` 是 403。Agent 页只剩四个标签、不换行；打开旧地址 `#/agents?tab=evolution&skill=<名>` 会转到进化页并只看那个技能。
- 只剩“撤回”的改动卡片上按钮是灰色；满 7 天收起后标题旁是“已保留”，不是“已失效”。别的提问卡片过期仍是“已失效”。

### “今天”卡片与提议

卡片本身的验收在“早上一张‘今天’”一节（T1–T16）；下面是提议类不再逐条问之后的验收行。

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| today-01 | 没有新简报、没有要本人定的、没有三天内到期的、各线现状没变 | 当天不发“今天” |
| today-02 | 一条线交两个下一步：一个只读、没写 ask，一个带 ask“要再加 50 元预算跑完吗？” | 只读的那步直接开始、不通知；早上卡片“要你定的”只有带 ask 的一条，显示这句话；“我在跟的”这条线后面带“（我自己接着做了 1 步）” |
| today-03 | 卡片里任何一个选项标题 | 不出现 `src:`、`msg:`、`mem:` 开头的编号；链接只在正文 |
| today-04 | 复盘昨晚新提了 2 条改动；第二天没有新的，也没有快过期的 | 第一天卡片最后一行有“复盘新提了 2 条改动，有空再看”；第二天不出现 |
| today-05 | 打开换版式之前发出的旧“今天”卡，选几项提交 | 照常处理，不报错 |
| line-auto-01 | work-state 调 `propose_lines`，不带 `why`；带 `why` 但要挂的事项都已结束；带 `why` 且有一件本人的未结束事项 | 前两次不归，返回原因；第三次归出一条线，工作页“助手自己归的”里出现，没有卡片 |
| line-auto-02 | 在工作页对助手归的线点“留下”；对另一条点“解散” | 留下的变成普通的线；解散的线取消，下面的事项各自留着、状态不变 |
| line-auto-03 | 助手归的线看了两个观察期仍没动静 | 自己解散并留一条说明，不问“要结束吗”；“已结束”里能恢复 |
| item-auto-01 | 后台运行调 `upsert_item` 新建，不带 `follow` | 报错，提示写清要跟什么、什么信号算完 |
| item-auto-02 | 后台建一件把握不够的事项，带 `my_step`（ask：“我来定位并改，改完给你看再提交，行吗？”） | 事项是“助手先跟着”，不提醒；早上“要你定的”出现这句一次；点“就这么做”后事项转正并起一次运行 |
| item-auto-03 | 助手先跟着的事项 7 天没有本人动作、没有带来源的新进展 | 状态变取消，时间线上写“我自己跟了 7 天没有新动静，放下了”，事项页能恢复 |
| expiry-01 | 一件事项明天过期 | 清点只列已自动收尾的事项和工作线，不预告明天过期。到期前看一次，没有进展就不再看第二次 |
| expiry-02 | item-follow 对其中一件交 `later` | 状态“先放着”，不提醒、不上卡片，90 天没人碰才过期 |
| settle-f-01 | 本人在事项来源群里回复，整理把它记成关联该事项的 `owner_reply`（2026-12-02 起） | 下一次 item-settle 的任务里这件事列的是那条整理结果（kind、一句话、`src:…#L…`），没有本人原话整段 |
| settle-f-02 | 同一条整理结果判过一次后没有新动静；整理结果被修订；被标有误 | 不再为它起 item-settle；修订出的新一条会再判一次；标有误的不再出现 |
| settle-f-03 | 来源群只存不整理（或那批整理失败），本人在群里回复 | 照旧把本人原话（带引用）交给 item-follow，同一行只判一次 |
| settle-f-04 | 本人回复所在的整理批次还在排队 | 这一小时不起这件的收尾；整理结束后按整理结果判，整理失败后按原话判；排队超过 12 小时照原话判 |
| settle-f-05 | 本人对来源消息回 DONE 表情 | 不经模型直接关，和以前一样 |
| settle-f-06 | 明天要过期的事项，来源群在它最后一次进展后有未关联事项的整理结果 | “到期前看一眼”的任务里列出这些整理结果和引用 |
| settle-f-07 | item-follow 读材料后认为整理把“我看看”记成了办完 | 它用 `revise_source_finding` 改那一条并写依据，给 keep；这次运行修订出的整理结果不在下一轮当新依据 |
| metric-01 | Agent 提一个 `schedule: none`、没挂观测计划的指标 | 被拒绝，返回门槛说明 |
| metric-02 | 一个 AI 提议的每日指标提出 7 天还没有一个数 | 被收掉，数据页“助手收掉的提议”里有它和原因；点“拿回来”后照常取数；同名再提返回 409 |
| metric-03 | 数据页有 AI 提议的指标 | 标题是“AI 提议的”，卡片和待处理清单里都没有它 |
| update-01 | ingest 在只读的另一个空间对本人的事项交带 `item_id` 的 `record_findings`（2026-12-02 起代替 `propose_item_update`） | 事项时间线多一条带来源的进展，状态和字段不变，同一条再交不重复记；`list_item_proposals` 里没有它；ingest 的工具里没有 `propose_item_update` | `test/context/items/item-evidence.test.ts` |
| update-02 | 同上，但事项属于成员 | 留在待复核，等 `resolve_item_proposal` |
| teach-01 | 一件事结束后助手调 `propose_situation`（带 gist） | 第二天“今天”里一句话问一次；第三天卡片上没有它，工作页仍在；7 天没答收起 |

## 进化页、技能直接生效、额度续跑与评测集（2026-12-01）

### 技能直接生效与标识

复盘提的技能改动和撤回，验收在“通知与卡片整理”一节的“助手自己的改动与进化页”。

1. 让做梦跑一次并提炼出一份技能：技能状态是启用，挂到对应档案，早上的汇总里有一条“新建了技能「…」”，写着是夜间整理时提炼的，7 天内能撤回。
2. 在对话里让助手顺手把一套做法存成技能：回答里说了存了什么，飞书没有单独的卡片，进化页有这一条，来源是“对话里的助手”。
3. 撤回第 1 步的技能，第二晚做梦不会再建同名的。
4. 在网页上改一份技能的正文，再让做梦去改它：正文不变，进化页多一条等你定的提议，写着“这个技能你自己改过”。点采纳后，下一次改动直接生效。
5. 停用一份技能，助手自己不会把它改回启用；你在对话里点名要求时会。
6. 技能页：助手新加或改过的技能在列表里有标记，打开后标题下一行写着来源、时间和还能撤回几天；亲手改正文后标记消失。

### 进化页：完整对照与接着改

入口、筛选和成员权限的验收行在“通知与卡片整理”一节的“助手自己的改动与进化页”。

- 进化页切到“评测集”：地址变成 `?tab=evals`，刷新后仍在这个页签。
- 完整对照：展开一条改动点“看完整对照”，右侧出现抽屉、地址多了 `change=`；点“返回”、按 Esc、点浏览器后退都回到列表，筛选和刚才展开的行都还在。档案页的“进化”小节、技能页的“最近的改动”里同样如此。提示词或技能的提议也有“看完整对照”，对的是现在在用的版本，抽屉里能采纳、不要。
- 从飞书的改动卡片点“看完整对照”：打开进化页并弹出这条的对照，关掉后留在进化页。
- 对照右上角切“左右”：改写的段和原段并排、两栏等宽、长行换行不出横向滚动条；再打开别的对照仍是左右；把窗口缩到手机宽度，自动回到上下且没有切换。
- 接着改（已生效的改动）：在一条技能改动上点“接着改”，进到问答页，输入框里已有一句说明、上方有“带着进化页的那条记录”；补一句要怎么改并发送。助手改完后进化页多一条该技能的新记录，标着“接着改的”，展开有“接着这条改的”并能点回原条目；原条目标“之后接着改过 1 次”。撤回新记录，原来那次改动还在。
- 接着改（等你定的提议）：在一条提示词提议上点“接着改”，说清要的版本。助手改完后：该角色的提示词已经是你说的版本，进化页多一条已生效的改动（可撤回），原提议的状态变成“已有新版本”、不再有采纳按钮；对话里什么都没改的话，提议照旧等你定。
- 免提醒规则、仓库约定、代你回复的档位这几类条目没有“接着改”按钮。

### 进化页：统一提议（重构 P15）

自动化：`npx vitest run test/kernel/proposals/web-proposals.test.ts`。演示数据：项目 A 的管理者小林、编辑小王、读者小周，小王把几条个人记忆提给项目 A。

- 小林打开「进化」→「提议」→“待决定”：小王的提议标“等你定”；点开有“现在的 / 提议的”逐段对照、公开摘录和“采纳 / 不采纳”。采纳后这一条从待决定里消失，小王收到通知。
- 小周打开同一条：没有按钮，写着“你只能查看这条提议”。采纳过的那条在小周这里没有“还能撤销几天”。
- 小王的“我提出的”：草稿、等决定、已采纳、已过期、已撤回各一条，状态和期限对得上。草稿只有他看得到，点开有“提交”和“放弃草稿”；等决定的那条有“撤回”和“等有权决定的人处理”。
- 打开 `#/evolution?proposal=<种类:id>&ask=<旧提问>&version=<旧版本>`：抽屉里是“这个链接里的提议已经失效”，没有采纳按钮，“看提议列表”回到列表；不会跳到新版本。
- 小林打开通知里的 `#/ui/<askId>`（提议决定卡或技能分享卡）：转到进化页的同一条提议，地址带着原来的 `ask` 和 `version`；过期的卡写“这个提问已经失效了”。
- 工作页“需要你处理”：一条提议和通知它的提问卡只出现一次，顶上“共 N 条需要你确认”和右栏的条数一致，点开是同一个详情。
- 在 Wiki 或回答里点一个指向材料分享条目的引用：抽屉写“分享到这里的材料”，能上下展开，有“看分享它的提议”；条目撤销后写“分享条目已撤销”。
- 攒了 16 条早过了 14 天的提议，第一次每晚维护：两位管理者各收一条“16 条提议两天内过期”，链接到提议列表，一条都没过期，点原来的提问照样能采纳。两天后剩下的过期，提议人收一条合并的通知。`test/kernel/proposals/service.test.ts`
- 1440 和 390 宽度下没有横向溢出。

### 档案改动提议发给“决定档案改动提议”的人（重构 P5b）

自动化：`npx vitest run test/context/profiles/proposal-deciders.test.ts`。演示数据：本人建一个自定义角色“档案审核”，勾上“决定档案改动提议”，分给成员小王；小林是管理员；小周是普通成员；小陈的账号已停用。

- 设置 → 成员 → 角色：新建或编辑自定义角色时，能力列表里有“决定档案改动提议”。只有本人能把它单独分给某个人。
- 复盘给某个档案提了一条提示词改动：
  - 小王收到一条通知，链接打开进化页的这一条提议；未明确授权的管理员小林不收；
  - 详情里有改动前后的对照、提议人、理由和期限，有“采纳 / 不采纳”；
  - 看不到这个档案的其他正文和学习历史。
- 小林、小周和小陈都收不到通知；打开同一条提议的地址时，提议不存在。本人单独授权小林后才可读和决定。
- 小王采纳后，档案的提示词换成新的，提议列表里这一条变成“已采纳”，决定人写小王。
- 两天内要过期的提示词和设置提议：小王收到一条过期提醒，只列这两种；未明确授权的小林不收。本人照旧在「今天」卡片或通知里看到全部。
- 技能整篇的改动提议（本人亲手写的技能、成员改团队技能）仍只有能改 Agent 的人能决定，小王的“待决定”里没有。

### 编码时 AI 额度用完或排不上

设计见 docs/v2/loops/coding/coding-loop.md 4.8。自动化：`npx vitest run test/loops/coding/code-quota-resume.test.ts test/loops/coding/code-stops.test.ts`。

- 设置 → 助手 → 推进工作 → 自动推进 →“编码时 AI 额度用完或排不上”选“等额度恢复”。交办指定一个额度已用完、又没有同档备选的 AI：这一轮不失败，交办页显示“等额度恢复”和预计接着做的时间，运行页写“AI 额度用完，这一轮先停着，<时间> 再接着做”；飞书不立刻收到提醒，当天的汇总里有一条“AI 额度用完，等恢复后接着做：<交办名>”。重启服务后这一轮仍在队列里等同一个时间。到时间额度回来了，它接着上次的进度编码、评审，那条通知变成“交办接着做了：<交办名>”，没有新推送。
- 同上，等待期间在交办页点“接着做”（或写一条补充、跟助手说继续）：马上再试一次；额度还没回来就重新等，计数从 1 开始。等待期间让助手换一个编码的 AI：这一轮立刻用新 AI 接着做。
- 同上，到时间额度一直没回来：连着等 4 次后这一轮失败，收到“AI 额度用完，交办停下：<交办名>”，正文写“已经连着等了 4 次额度恢复都没接上”。
- 选“换模型接着做”（默认），另有一个档位更低但可用的后端：这一轮不停，运行页写“按设置改用其余可用的模型（可能比原来的弱）”，网页通知里有一条“AI 额度用完，已换成 <模型> 接着做：<交办名>”，飞书没有推送；原来的额度恢复后，下一个回合回到原来指定的 AI。其余后端也都用完时，按“等额度恢复”等。
- 选“停下等我”：和以前一样这一轮失败并马上提醒，正文写“停着等你，额度恢复后不会自己接着跑”。
- 选“换模型接着做”，交办指定的模型（如 TraeX 上一个不在任何档位里的模型）排队太久：这一轮不停，运行页写“排队太久，没有不低于原编码档位的后端可换，按设置改用其余可用的模型”，换到别的可用模型接着做，网页通知里有一条“AI 后端排不上，已换成 <模型> 接着做：<交办名>”。选另外两档时这一轮停下，提醒写“按设置不换更弱的模型”。
- 交办指定 A 后端上的某个模型额度用完，B 后端上有同名模型（名字大小写、空格、连字符不同也算）：不论哪一档都直接换到 B 接着做，不算换到更弱的模型，没有“已换成”通知。

### 评测集

见 docs/v2/loops/evals.md。自动化：`npx vitest run test/loops/improve/evals.test.ts`（假 ACP Agent，含“收题 → 三个配置并排重答 → 对照”的端到端）。

- 问助手一个要读材料、要查一次飞书或跑一条受管命令的问题。运行结束后数据目录 `runs/<运行 id>/tape.jsonl` 里一行一次调用：搜索和读材料只有参数和开头一段，飞书读取和命令有完整返回、命令带退出码。别的运行类型（整理、复盘）没有这个文件。
- 在这次问答的运行页点“收进评测集”：提示冻结了几份材料、几次外部查询；按钮变成“已在评测集”。`evals/<题 id>/` 下有 `case.json`、`sources/<材料 id>.json`（含当时的全文和 hash）、`memories.json`、`tape.jsonl`。再点一次或 `omem eval add --run <同一个 id>` 提示已经在评测集里。对一个不是问答的运行执行 `omem eval add` 被拒绝并说明只收问答。
- 收一道回答引用的材料已经删掉的旧问答：题照样收进来，列表上标“材料不全”，点开写着缺的是哪一份；这道题的状态是“已经漂了”。
- 评测集页打开一道题：能改参考答案、评分要点（一行一条）、标签，保存后刷新还在；“冻结的证据”逐份写着“和库里一致 / 库里变了，用冻结的 / 没有了”，点名字看到冻结的原文；“外部查询”逐条写着“按当时的返回回答”或“没录全”，点开看到当时的参数和返回。删除要确认，删后 `evals/<题 id>/` 不在了。
- 没给 `eval-judge` 和 `replay-judge` 选模型时：评测集页顶上有一行提示和“去选”，点“开始评测”或 `omem eval run` 得到同一句话，不排任何运行。
- 新建一次评测，两个配置（一个不改，一个换模型或加一句补充说明）：运行页出现“评测”，下面每题两个“评测重答”同时开始，之后是“评测评判”。重答里读材料、搜索是真实调用；飞书读取和受管命令没有真的执行（命令的真实程序没有被启动，没有新的审批），返回和原来那次一样。结束后记忆、事项、Wiki 都没有新增。
- 让其中一个配置换一种查法（不同的命令参数）：它得到“当时没有这份数据”，结果上“当时没有数据的查询”计 1，命令没有真的执行。
- 评测详情：每个配置一行（要点达成、跑完几题、当时没有数据的查询、用了冻结副本、用时）；选两个配置对照，顶上是“甲更好 N 题 · 持平 · 乙更好”，每题写着谁更好、差在哪条要点和理由，展开能看两份回答。页面上有一句“只在同一次评测里比”。`omem eval show <评测 id> --compare A,B` 输出同样的内容。接口 `compare?a=A&b=A` 返回 400。
- 把一道题引用的材料改掉内容，再跑一次评测：这道题标“用了冻结副本”，重答读到的是原来的内容，返回里写着“这里是收进评测集时冻结的那一份”；搜索结果里搜不到旧内容。评测之外读这份材料是新内容。
- 把一道题的冻结文件删掉、材料也删掉，再跑：这道题两个配置都是“已经漂了，没计分”，没有起重答，汇总里不计它；连续三次后这道题变“过期”，不在默认题集里，在题的页面点“放回题集”或勾“固定”后恢复。
- 找两条本人加了负面表情或下一句纠正过的问答，`omem eval collect`：收进来的题标“助手挑的”和对应信号，没有确认卡片；再跑一次不重复收；删掉其中一道后再跑，不会把它收回来。设置 → 定时任务里有“评测集收题”，默认开。
- 评测集页点“检索评测”，或 `omem eval retrieval`：给出 nDCG@10、Recall@10、Recall@50、MRR@10 和没在前 10 条里找到证据的题；`--no-rerank`、`--no-vector` 后数字随之变化；没有引用的题单独计数、不进平均。
- 第 1 条命中同材料其他段，第 2 条命中引用行，两个名次分别为 1、2。空结果计 0 分，部分失败、超时、异常分别列出。检索事件的 `selection` 不计不可见材料。撤权后默认题集和标签题集都不返回已失权的成员题。
- 只在原会话、提问后或其他读者的记录里留下目标，两组均不能靠这些记录命中。加一条提问前本人其他会话的记录，只在 `--experience` 可用。无可用检索历史时单列未测。
- 合并空间预览包含评测线索数，未实际合并时状态不变。合并后保留原提问人和原范围摘要，只停未结束的建题。原沉淀排队计时清空。
- 个人题与独立预期只允许有 `improve.cases.edit` 的本人访问。成员无权运行实例重答、复用他人录像或打开他人的题。撤权后旧报告不再显示失权题面和名次。跨设备拉取不合并评分表。
- `test/loops/improve/knowledge-author.test.ts` 验证未指定模型、额度不足、排队后删题时不调用模型。假模型只拿两种专用工具，先独立读到并封存依据，再对照反馈。途中换版转人工，重复执行不再调用模型，草稿不会自行核实。
- `test/loops/improve/knowledge-leads.test.ts` 验证同一任务的一次提名、纠正和追问只留一个候选。自动收题停用后不再留线索。候选没有原答案和录像，重跑不重复，删除不重收。私有题包预览不写入，应用时跳过已改原件和已有预期。
- `test/loops/flows/flow-follow.test.ts` 和 `test/loops/improve/meeting-outcomes.test.ts` 核对迟到的聊天与会议、改回原值、撤回原话和追加无关消息。有效卡片仍可决定，失效卡片不能写截止或发改期通知。
- `test/context/items/lines/commitments.test.ts` 和 `test/loops/flows/requests/policy.test.ts` 验证原话唯一、先确认后复查、跨页补采、撤销、换人再交回和关闭后重开。只给日期不猜时刻，复查不发消息。事项私聊看得到承诺，跨用户或设备读取不带个人字段。
- `test/loops/improve/knowledge-delivery.test.ts` 读同一份材料的错段、部分行和完整行。核对后端未回报、只回报一段与完整回报。模拟压缩、换会话、旧摘要引用落在截断之后、撤权、改稿和模块停用。`test/kernel/agent/acp/handover.test.ts` 经假 ACP 验证更换会话后收到原行段。
- `test/context/metrics/table-identity.test.ts` 验证带粒度的表声明、口径清单的示例、写法统计和可见范围。旧稿用斜线分隔表类型和粒度时，核对标题、文件名和明确声明的完整表名，排除接口和报表。`definition-review.test.ts` 核对字段与条件混写的提示。`test/context/search/rows/definitions.test.ts` 验证几张表共用关联字段时几张都找得到，点名的表排第一。限制阅读或标成有误后不再显示对应示例。桌面和手机用业务词、完整表名、同名短称和缺项分别筛选，点回原件。
- `test/context/metrics/definition-review.test.ts` 验证存量缺项给建议，新引用按当前读者、空间和行号检查。只改问法或别名不能推迟事实确认日。撤回共享入口、改动原行和追加无关内容分别检查，不用另一行的修改恢复已过时依据。
- `test/context/metrics/definition-fields.test.ts` 和 `test/kernel/modules/context/context-reads.test.ts` 验证同一字段两个用途按行回查，转义竖线、重名表头、缺列、代码示例和待确认项不串入字段。事件和指标可按原引用读取，别名不注册成表。
- `test/context/search/rows/definitions.test.ts` 覆盖完整表名、短名、别名、字段、问法、按意思找、改稿、换空间、撤权、仅私下、删除、停用和分享条目。口径由自己的行找到，不再当片段收第二遍。
- `test/context/search/rows/items.test.ts` 和 `test/context/search/rows/profiles.test.ts` 验证事项、工作线和画像进普通搜索，改名、收尾、换空间、撤掉依据以后搜不到旧的，平时每样最多一条。
- `test/context/search/plan/search-tool.test.ts` 验证 `search` 按种类查、只要某天以后的。这一轮打不开的种类不给，访客只看共享空间里的工作线和画像，贴地址时不去搜。
- `test/context/sources/citations/cited-by.test.ts` 验证搜到的材料写明哪些页面和口径引用了这几行，行段不重叠的、读者看不到的、改过以后对不准的都不列，材料上面多出几行时照新位置对，群聊接着往下长照样列。
- 在网页的“只看”里换一类，结果只剩那一类。报告按当前清单写的问题和范围也找得到，过期、改版、过程记录和数据源目录不能借此命中。知识回归整组使用同一种方法。
- `test/loops/improve/knowledge-eval.test.ts` 覆盖同名错段、等价依据、全量找齐、干扰、调试和保留隔离、普通检索与工作专查、核实前试跑、旧报告复核和冻结库实跑。手机与电脑从报告打开题目，核实后另建一组并比较两次名次。
- 先收一道多轮题，再把其中两问作为诊断包导入。预览两道，写入两道独立知识草稿，重复导入跳过两道，原题和默认重答集不变。分别验证同一任务、同一多轮题不能拆到调试和保留两边。同一聊天里的不同任务可分开。
- 引用第二行，先标第一行过时，分数仍可用。再标第二行，旧报告提示核实，独立建题不能直接取用。诊断题导入和工作文件专查只返回标记类型，不带批注或其他空间的提示。

#### 评测臂的独立帮查

自动化：`pnpm exec vitest run test/loops/improve/eval-pairing.test.ts test/loops/improve/evals.test.ts test/loops/improve/replay.test.ts test/kernel/db/dialect/sql-inventory.test.ts`。假 ACP 覆盖评测生命周期，共用回放测试覆盖时间截断、冻结证据和只读范围；真实模型另验。

| 场景 | 预期 |
| --- | --- |
| 同一道题对比 `pairing=off` 和 `pairing=scout`，帮查晚到 | 帮查是重答的独立子运行；最多补答一次，最终答案进入要点判分和两两盲比；`pair_notes` 没有新增 |
| 帮查调用原问答没录过的 `read_profile` | 调用在帮查子运行里记失败，工作轮输出、逐题结果和配置汇总的 misses 仍为 0；最终回答照常出分 |
| 同参数的 `read_profile` 录了两份答案，帮查先调用；再由帮查单独读一份已改写的冻结材料 | 工作轮仍取录像的第一份答案；帮查可从冻结材料交出提醒，工作轮的 frozenUsed 不增加；时间截断和材料范围保持一致 |
| 多轮题启用 scout，进入第二轮 | 第一轮启动一次帮查，后续轮次接着本配置的回答重答；结果和用量里的帮查计一次 |
| 帮查先结束，工作轮继续调用工具 | 提醒随工具返回送达；记录 `beforeAnswer` 与引用采纳，不再补答 |
| 帮查失败或超过 scout 时限 | 结果记录 failed / timeout，无提醒、无补答，原回答照常判分 |
| 省略 pairing，与显式 off 对照 | 回答与原有结果字段一致；省略 pairing 时不新增 usage / pairing 字段 |
| 对照 loops/pairing.md 的“怎么知道值不值”、分期表与 loops/evals.md 的配置说明 | off/scout 标注已于 2026-12-05 实现，配置与用量口径可跳转；评测的交卷检查等待接入，长对话的盯着已实现，双答已实现，默认关、只点名、网页待接；评测双答另行接入 |
| CLI 交换 pairing 与 pair-ai 的顺序；API 传 scout 及独立 AI | 同一帮查配置；未知模式、off 携带帮查 AI、缺失或不可用的后端被拒 |
| 帮查提醒未打开、范围外、重复或超限的出处 | 未成功读取的拒绝；工作轮已读和重复的不再提醒；超限拒绝；结束前不递话 |
| 材料所读范围有四条接近 500 字的标注，引用行在返回的 1600 字之后 | 帮查读后可成功交提醒；工作轮先读后同一出处不再提醒，路径读取和材料 id 指向同一份记录 |
| 完整 token 报告、只有上下文占用、补答产生另一份用量 | 帮查单列，工作轮 + 补答 + 帮查合计；缺少输入或输出的调用计 missing，已报告为 0 的用量仍计 reported |
| 同题执行超过 4 次 Agent 调用；排队期间取消 | 帮查也占并发席位，最多同时 4 次；取消的排队调用不执行、不泄漏席位，排队包含在臂的 30 分钟时限里 |
| 同题四个配置，其中三个带帮查；第三个帮查等前面的运行释放席位 | 排队只受臂的 30 分钟时限约束，第三个帮查拿到席位后获得完整 scout 时限；等待加执行超过 scout 时限仍正常完成，实际并发不超过四轮 |

## 持续跟进按标识收信号、后端次序与“查了什么”（2026-12-01）

- 持续跟进按标识接收信号：规则开了一回后，处理者用 `update_situation(watch=["shop.order.api"], title="示例商城_上线单")` 登记；之后机器人在本人另一个私聊里发出带 `SHOP.ORDER.API` 的卡片，约 20 秒内作为一条信号送进这一回的会话（列出会话、发送者标“机器人”、`lark:<消息 id>`），那个私聊出现在事项材料里；同时到达的多张卡片合成一次唤醒；不带标识的卡片、`shop.order.api2`、同一条消息再次采集、规则已经并入过的消息都不送；这一回结束后不再送；别的成员用自己的登录采集到的私聊不送。（test/loops/situations/situation-watch.test.ts）
- 登记时补看：标识登记前已采集、发在这一回开始之后的带标识消息，登记后送进来一次。
- 标题：`update_situation(title=…)` 后，这一回、事项和会话标题都变成“规则名：新标题”。
- 开始通知：规则新开一回时本人私聊收到一句“持续跟进「X」开始了一回”，正文含触发卡片标题、所在会话和这一回的标题；10 分钟内同一条规则再开一回、本人手动开始、并入已有一回都不再发。
- 事项找会话：事项的进行中跟进登记了 `shop.order.api`，一个只有机器人发过带该标识卡片的私聊会成为候选（“为什么是候选”写“机器人消息里出现了…”），不出单行变化问题；只带别的服务名的机器人群不成为候选。（test/context/items/item-follow-places.test.ts 最后一条）
- 登记一个受保护命令，默认后端设为豆包 CLI、回退里有一个本机 ACP 后端：分诊（triage）运行和关注 / 持续跟进会话里无人参与的一轮都落在 ACP 后端；去掉登记后次序回到豆包在前。
- 同上，把 ACP 后端标成额度用完：运行改用豆包 CLI，运行记录里有“本次需要内部命令行，可用的后端都执行不了，改用 …，它的终端执行不了，改经 omem 的工具运行”；额度恢复后的下一轮回到 ACP 后端。
- 普通问答（class chat）和点名了 AI 的运行，次序不因登记受保护命令而改变。
- 豆包运行的系统说明“环境”段里有“内部命令行（…）：这个后端的终端执行不了”，并让它用 `run_protected_command` 运行（工具清单里有它）；终端能直接执行的后端没有这个工具。只由凭据插件登记命令、配置里一条没有时同样如此；只登记了部分子命令的程序写成“git 的 push、fetch”。
- 豆包 CLI 的运行调 `run_protected_command(command="shopctl", args=["order","list"])`：经本轮命令入口执行，命令规则拒绝时返回 omem 的说明、不执行，要批准的等本人批准；失败时输出末尾有 `[omem]` 的提示，之后 `report_command_trouble` 照常处理。没登记的命令、带路径的程序名返回让它用终端；有沙箱的运行交给本轮执行器跑。
- 本人的云端豆包确认到 L2、登记了受保护命令：运行的工具清单里有 `run_protected_command`，说明里写“只能跑插件登记为只读的调用”；调插件 `readOnly` 命中的命令在本机执行并返回输出，写操作或本人在配置里登记的命令返回“云端运行经这个工具只能跑只读命令，没有执行”。成员的云端运行没有这个工具。
- 豆包在终端里跑登记的命令被拒（“没有 omem 运行的令牌”）后报告成沙箱问题：工具回答改用 `run_protected_command`，不再说“omem 没有挡它”，也不记给本人。
- 关注案例的“查了什么”不再出现 `cat …/SKILL.md`、`--help`、`omem_<hex> / ` 前缀，形如 `read_source×3、shopctl apm×2`，不超过 200 字。

## 沙箱桌面执行器

在支持 bubblewrap 网络隔离的 Linux 上运行 `test/kernel/agent/commands/desktop-executor.test.ts`。用假显示、假 aad 和假浏览器验证跨调用存活、Agent 无法连接后台、运行令牌回调、远程登记与查看，以及关闭桌面后的拒绝。

PATH 上 aad 先找到的是 osdk 的 shim（在宿主上能用）时，执行器用的是安装目录里的 aad：`test/kernel/tools/tool-file.test.ts`；真实环境里成员运行 `aad probe --compact` 返回能力探测结果，不再报 “osdk-shim: no backend provides `aad`”。

成员 A 借用成员 B 的 AI 账号时，假 aad 能读写 A 的资料标记，只收到 A 的浏览器请求规则。执行器看不到 B 的标记，运行结束后 B 的资料保持原样。

成员运行里打开内网站点（2026-12-08）：

| 操作 | 预期 | 自动化 |
|---|---|---|
| 成员的沙箱运行执行 `aad omem-browser open demo --url http://<测试内网地址>/`（使用隔离环境的远端测试地址，没有相关规则），再执行 `--url http://127.0.0.1:9/` | 第一次照常打开（远端内网按默认出网策略，和本人一样）；第二次不启动浏览器，退出码 126，stderr 一行 `[omem] 这一轮是替<成员>运行的：浏览器不能访问运行 omem 的这台机器上的地址（127.0.0.1），没有设置能放开。这一步请<本人>自己发起……`；本人加了拒绝某个内网主机（来源执行器）的规则后，打开那个主机同样以 126 返回，写明规则名、请<本人>放行或改规则；公网地址、解析不了的主机照常交给代理 | `test/kernel/agent/sandbox/egress-proxy.test.ts`（判定和文字，各平台）；`test/kernel/agent/commands/desktop-executor.test.ts` 借用 AI 账号那一例（Linux） |
| 打开后页面跳到内网的单点登录被代理拒绝 | 运行事件里多一条“出网代理拒绝了 <主机>（规则「…」）”，那次 `aad` 调用的输出在退出码之前多一行 `[omem] 这次调用里浏览器有请求被拒绝：……`；同一主机五分钟内不再重复 | 真实 Linux 上手动走一遍；原因记录和事件读回见 `test/kernel/agent/sandbox/egress-proxy.test.ts` |
| Agent 对打不开的页面调 `report_command_trouble`（`command: aad`，`kind: sandbox`，`target` 是 `chrome-error://chromewebdata/` 或那个主机） | 回答代理这一轮实际拒绝的主机、规则和该找谁放行，不再说“omem 的沙箱不挡任何地址”；没被拒绝过的公网和远端内网主机答“这一轮的代理没有拒绝过”，运行 omem 的这台机器上的地址答“按现在的规则会拒绝” | `test/kernel/agent/commands/command-trouble.test.ts` |
| 垫片报 `[omem] 连不上 omem：connect EPERM 127.0.0.1:<端口>` 后 Agent 调 `report_command_trouble`（`kind: sandbox`，`target` 是这个地址或命令名） | 回答是 Agent 后端自己的命令沙箱不给联网，为这条命令申请提权后原样重试；成员账号沙箱、不在 omem 沙箱里的运行都一样 | `test/kernel/agent/commands/command-trouble.test.ts` |
| 成员的运行准备环境 | 没进沙箱：不带 `OMEM_BROWSER_PROFILES` 和 `OMEM_BROWSER_PROXY`，`OMEM_DESKTOP_TOOLS=off`，提示词写“这一轮没进沙箱，omem 不给浏览器和桌面”；在这个环境里跑 `browser.mjs open` 报“这一轮没有浏览器”，用它的令牌登记浏览器返回 403。进了自己的沙箱：资料目录是他账号 HOME 下的 `.omem/remote/profiles`，不带守卫地址。本人的运行照常有浏览器 | `test/kernel/agent/commands/desktop-executor.test.ts` 第一例（各平台）、`test/adapters/remote/remote-grants.test.ts` 登记那一例 |

助手开的浏览器登记（2026-12-10）：

| 操作 | 预期 | 自动化 |
|---|---|---|
| 还没做过视频编码检查时，助手的运行 `aad omem-browser open demo --url …` | 登记用的 `aad assist` 带 `--codecs tiles,webp,jpeg`、不点名编码器，几百毫秒内登记成功并打开网址；后台跑一次 `aad assist --probe-video`，结果存进 `remote_video_probe` | `test/adapters/remote/browser/agent-browser-assist-args.test.ts` |
| 检查过之后再开一个页面 | assist 只提供检查通过的视频编码，每个都带 `--encoder`，不再检查第二次 | 同上 |
| 真实 Linux：成员的沙箱运行打开自己的资料 | `omem-browser open` 不再报“aad 没有按时开始”，远程页能看到这个标签页 | 手动 |

借用别人的浏览器资料（2026-12-10，设计见 `docs/v2/adapters/remote.md`“借用别人的浏览器资料”）：

| 操作 | 预期 | 自动化 |
|---|---|---|
| 本人从录制选择查询，用在线扩展试查并勾选字段 | 只列成功的 HTTPS GET。试查回执仅能用一次，成员不能创建、改动授权或查看完整响应 | `queries-http.test.ts`、`queries.test.ts` |
| 在 Linux 选长期资料和同源账号接口，给超过一百条的列表加固定筛选 | 只在本人长期资料里试查。只显示筛选后的字段，成员不能改筛选。接口重定向、资料被替换、身份变化都停止返回。 |
| 切换已有授权的确认方式，在飞书批准或拒绝一次查询 | 只允许本人切换，保留到期时间、范围和限额，旧请求失效。全局要求确认时不能直接查。回调仅带按钮值时也能处理，过期、冲突和重复点击不放行 | `queries-http.test.ts`、`queries.test.ts` |
| 用默认结果去向授权，再由本人切换到仅通知提问人 | 默认把选定字段交给当前会话分析，不发个人通知。切换后只通知提问人。切换不改审批、成员、群、期限和限额，旧请求和旧版设置失效 | `queries-http.test.ts`、`queries.test.ts` |
| 获准成员在指定群提问，改变登录账号或在请求途中暂停授权 | 账号不符时不调用接口。授权改变时丢弃结果。私发结果只进提问人的通知 | `queries.test.ts` |
| 小王的沙箱运行调 `borrow_browser_profile(owner="小林", profile="work", …)` | 小林收到一张卡（网页待回答 / 飞书），写着谁借、所在会话（标题）、资料、网站、原因，四个选项“不借 / 只读借出 / 可写，写请求逐条问我 / 可写，这次运行一律放行”，10 分钟内有效；本人和小王答都返回 403；小林选“不借”后工具说没有借出，同一次运行再调不再发卡 | `test/adapters/remote/browser/browser-lend.test.ts` |
| 小林 90 秒内没答 | 工具返回“还在等小林批准”，再调一次接着等同一张卡；过期后答不了 | 同上 |
| 借自己的、借不存在的资料、借给停用的人 | 不发卡：分别说“直接打开”“没有这份资料”“已停用” | 同上 |
| 小林批准后小王的运行 `aad …` | 执行器里 `OMEM_BROWSER_LENT_ROOT` 下只有 `借-work-…` 这一份，能写（写进的文件出现在小林的资料目录里），看不到小林的其他资料和资料根目录，小王自己的资料根目录里没多出东西；`aad omem-browser list` 标 `lent: true` | `test/kernel/agent/commands/desktop-executor.test.ts` 借资料那一例（Linux） |
| 借出的浏览器和小王自己的浏览器各发一个请求到小林规则拒绝的主机 | 借出的（按它的 DevTools 标识认出）被拒，小王自己的放行 | 同上 |
| 只读借出时借出的浏览器提交表单 | 请求失败，aad 结果写“借来的资料是只读的”，审计记在小林名下；读请求照常；小王自己的浏览器写请求照常、他自己的规则照常 | `test/adapters/remote/browser/browser-lend.test.ts` |
| 逐条问时借出的浏览器提交表单 | 卡发给小林（本人答不了），选项“只这一次 / 这次运行里一律放行”；选后者之后的写请求不再发卡，闸门清单撤掉“全部请求”；小林的拒绝规则仍拦 | 同上 |
| 一律放行时提交表单 | 直接放行并记审计；小林的拒绝规则仍拦 | 同上 |
| 借出中别的运行再借这份、小林那边有浏览器开着这份、小林自己的运行打开它 | 都被拒绝并说明原因（打开的在 Chrome 启动前以 126 返回） | 同上 |
| 小王的运行结束、令牌撤销 | 借用结束，执行器关掉，小林收到“借出结束”，写着借了多久、写请求放行和拒绝各几次；再用 `借-work-…` 打开以 126 拒绝 | `test/adapters/remote/browser/browser-lend.test.ts`、`test/kernel/agent/commands/desktop-executor.test.ts` |
| omem 重启 | 等着的借用卡关掉；借出中的在卡上记作废并通知小林 | `test/adapters/remote/browser/browser-lend.test.ts` |
| 真实 Chrome：小林批准后小王的助手打开 `借-work-…`，登录状态在，提交一次表单（只读 / 逐条问各一次）；小林在远程页看到“借你的资料”的标签并点 × 收回 | 只读时提交失败；逐条问时小林的飞书收到网页请求审批卡；收回后小王的浏览器关掉，小林的资料里登录还在、没有残留的锁 | 手工 |

## 整理结果与画像（2026-12-02）

设计见 `docs/v2/context/source-findings.md`。

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| sf-01 | `record_findings` 交几条：引用行号越界、不带行号、跨出运行空间、引用成员看不到的受限材料，各一条，其余正常 | 坏的几条被拒并说明原因，其余照常记下；群和话题由宿主从引用的行推出 | `test/context/sources/source-findings.test.ts` |
| sf-02 | 带 `item_id` 的整理结果指向本人开着的事项；同一句话、同一组引用再交一次；指向已结束的事项；指向成员的事项；`info` 类带 `item_id` | 进展记到时间线一次，不重复；已结束的不并入；成员的成提案；`info` 不进时间线 | 同上 |
| sf-03 | 成员用工具和接口读整理结果、群画像和人的画像 | 只拿到引用材料全部可见的条目 | 同上 |
| sf-04 | 没在本次运行里 `read_source` 读过引用的行，调 `revise_source_finding` 和带 `revises` 的 `update_profile`；读过后再改；网页上标有误；同一条再标 | 没读过的被拒；修订后旧的不再返回、修订链可查；标有误后谁也拿不到，记 `retracted`、`by` 为 `user:<id>`；再标返回 409 | 同上 |
| sf-05 | 群的 `topic` 事实 14 天没有新引用；同一条事实再交一次 | 运行默认拿不到，网页标过期并收进“较早的话题”；再交会刷新 | 同上 |
| sf-06 | `person:<open_id>` 的画像；`/api/profiles/person-of-page?page=people/<名字>-<邮箱前缀>` | 存成邮箱键；人物卡页返回同一个键 | 同上 |
| sf-07 | 聊天材料的整理任务 | 有“群的背景”：群画像、这批发言人的画像、群已关联的开着的事项、群最近的整理结果；已结束的事项、本人移除过这个群的事项不列；没内容的部分不出现；运行空间外的画像不给 | `test/context/sources/import/ingest-findings-context.test.ts` |
| sf-08 | 旧配置里有 `ai.decision.thresholds["item-place"]` | 照常启动，该键被忽略 | `test/kernel/asks/decision/decision-log.test.ts` |
| sf-09 | 对话、分诊、群对话开头提到某人 | 本人的运行拿到人物卡一句话和卡里没有的共享事实；成员的运行、回答同事的轮次拿不到人物卡，只拿到能看到的共享事实；work-state 的人物卡任务里每人附共享画像 | `test/context/work/person-brief.test.ts` |
| sf-10 | 打开有画像的群材料；没有画像和整理结果的群 | 页头下有“群画像与整理结果”：用途、类型、最近在谈的话题和谁在推，过期话题在“较早的话题”里；整理结果倒序，每条带类型、时间、话题、关联事项、相关的人，引用在 CitationDrawer 打开；没有内容时各一句空状态，加载时骨架屏 | `test/loops/coding/review/findings-web.test.ts`；演示数据 `node scripts/doc-screens.ts --serve` |
| sf-11 | 点“有误”写原因提交；没有这份材料所在空间写权限的成员 | 这条消失，刷新后也不在；无写权限的成员看不到“有误”（接口 `canRetract`） | `test/context/sources/source-findings.test.ts` |
| sf-12 | 事项面板、工作线页；人物卡 `personal:people/<名字>-<邮箱前缀>` | 有整理结果时出现“整理结果”一节或标签，可翻到更早的，没有时不出现；认得出人的人物卡下有“共享画像”，不是人物卡的页面不请求 | 演示数据 + `scripts/screens.ts` 1440 / 390、浅色深色无溢出 |
| sf-13 | 线上：看几次聊天的 ingest 运行（待验） | 交了 `record_findings`；`whole_chat` 只用在为一件事拉的群；`update_profile` 写的群类型和关键人物合理，不把值班轮转的人和自动回复账号当关键人物 | 人工 |
| sf-14 | 有整理结果的群，`generate_wiki(source_ids=[这个群])`；整个空间规划；没有整理结果或关注程度为忽略的群（2026-12-02 起） | 规划和写作任务里有“涉及的聊天：群画像和整理结果”，每条带 `src:` 引用、没有原文，写明整理读过哪些行、其余要回材料读；整个空间列最近整理过的群（最多 8 个）并写没有整理结果的群数；页面引用材料行而不是 `sf…` | `test/context/sources/chat/chat-brief.test.ts` |
| sf-15 | 写作发现整理结果和材料不符 | 先 `read_source` 引用行，再 `revise_source_finding` 修订并写依据 | 人工（真实 Agent 待验） |
| sf-16 | 夜间重判一个整理写过画像的群；分级任务遇到整理定过档的材料，带和不带“本人要的” | archive 的旁证有 `chatProfile`；不带要求时不进分级批次，带要求时进批次并附群画像和“整理读过后定的档” | `test/context/sources/chat/chat-brief.test.ts` |

## 回复落点、展示的图片（2026-12-02）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| rg-01 | 普通回复发送时才收到飞书的原消息失效错误，任务未因撤回而停止 | 先在原话题换一条消息回复，找不到则发到原群。能认出提问人时 @ 他，运行事件记下实际落点。撤回事件已停止的任务不补发 | `test/adapters/channels/lark/docs/lark-reply-gone.test.ts`、`test/adapters/channels/lark/lark-answers.test.ts`，真实群待验 |
| rg-02 | 把机器人移出一个有进行中交办的群，等交办汇报 | 汇报改发到本人私聊，开头写明是哪件事的后续 | `test/context/work/work-home.test.ts` |
| rg-03 | 让助手在沙箱里画一张图并用 `show` 展示；再让它给 `http://127.0.0.1:…` 的地址 | 网页和飞书卡片里都看到图，卡片下没有“在网页上查看”；本机地址被工具拒绝并提示用 `path` | `test/kernel/asks/ui-image-path.test.ts`；真实 Agent 待验 |
| rg-04 | 群里成员发起的一轮里 `show` 了内容，另一个能看这次运行的人和一个看不了的人分别点“在网页上查看” | 前者看得到；后者看到“看不了这组内容……”的说明 | 只测了无权限一侧 |

## 有人找你：自己回了不用点、原因下拉、停拟（2026-12-03）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| mr-01 | 回复设成草稿。同事在群里 @ 本人问一个能查到的问题，本人在处理结束前自己在话题里回了 | 没有草稿卡；当天汇总里有查到的内容；运行事件写“你已经在那里自己回了……”；`reply_samples` 这条 `decision = preempted` | `test/loops/mentions/lark-mentions.test.ts` |
| mr-02 | 同上，但本人在草稿卡发出以后才在话题里回 | 采集读到那条后卡片变灰，标“你已经自己回了”，有本人那句开头和“打开原消息”；卡片上没有按钮；待办里不再有这张卡 | `test/loops/mentions/lark-mentions.test.ts`；真实卡片待验 |
| mr-03 | 草稿卡下拉选“结论不对”、写一句“名单上周改过”，点“不发” | 卡片写“决定不发（结论不对）：名单上周改过”和“记下了：之后处理群里找你的消息时先核对……”；下一次同一类会话的处理任务开头有“本人最近说你查得不对的” | `test/loops/mentions/reply-learn.test.ts` |
| mr-04 | 群里的草稿连续 5 次点“不用回 / 我自己回”（或自己先回了） | 第 5 次的卡片写 7 天内群里找你的消息不再拟回复并有“还是继续拟”；设置 → 代你回复 → 有人找你 的“飞书群里”一行显示同样的话和按钮；这期间群里有人找你只有提醒；点“还是继续拟”后恢复，审计有 `mention-reply.rest-end` | `test/loops/mentions/reply-ladder.test.ts`、`test/loops/mentions/lark-mentions.test.ts` |
| mr-05 | 升级到 0298 后，分别点旧回复草稿、“还是继续拟”和旧卡改绑的提问。换一个人再点 | 点击者只看到“这张卡已失效”。核对数据库写入数和异常日志均为零。重复执行迁移，记录保持原样 | `test/adapters/channels/lark/cards/legacy-cards.test.ts` |

## 每个人自己的“有人找你”（2026-12-25，docs/v2/loops/mentions.md“每个人自己的”）

自动验证：`test/loops/mentions/member-mentions.test.ts`、`member-settings.test.ts`、`test/kernel/db/reply-sample-owners-migration.test.ts`。真实飞书上还没有验过。

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| mp-01 | 升级后不改设置，同事在群里同时 @ 本人和小林 | 本人照原来收到提醒；小林什么也没收到，运行页没有他的 mention 运行 |
| mp-02 | 设置 → 代你回复 → 有人找你 打开“允许成员使用”。小林和小赵在 我的账号 → 有人找你 都打开，小林群里回复选“草稿”，小赵选“只提醒我”。同事一条消息 @ 两人 | 两人各收到一张卡，只有小林的带草稿；提醒方式和时段按各自的 |
| mp-03 | 小林点草稿卡的“发送” | 机器人以自己的身份在那条消息的话题里回；没有任何以小林或本人身份发的消息 |
| mp-04 | 小林对提醒点负面表情，再让同事 @ 小林和小赵问同类的事 | 小林的“通知 → 忽略规则”多一条，他不再收到飞书提醒；小赵照常 |
| mp-05 | 提醒因免打扰推后时，把小林停用，或移出群、关掉他的开关 | 到点不发，网页通知上写明原因；这之前拟好的草稿点发送返回 409 |
| mp-06 | 小林在账号页看“已读就算处理过”“私聊里回复对方” | 两项是灰的，写着为什么做不到；把每天次数填得比上限大，保存不了 |

## 没有变化不看、一场会只整理一次、每天提醒的总数（2026-12-25，docs/v2/restructure/automation-delivery.md 切片 D）

自动验证：`test/loops/intake/listen-assist.test.ts`、`watch-standard.test.ts`、`quiet-marks.test.ts`，`test/loops/flows/follow/pace.test.ts`、`flow-review.test.ts`，`test/context/sources/import/ingest-meetings.test.ts`，`test/kernel/asks/notify/daily-limit.test.ts`，`test/kernel/base/policy-health.test.ts`。真实模型和真实飞书上都没有验过。

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| dl-01 | 一条工作线看过以后，两天没有任何变化，也没有快到期的事项；第三天给它下面的事项记一条进展 | 前两天不起运行，工作页写“从几号起没有变化”；第三天起一次，任务里列着那条进展 |
| dl-02 | 一条线没有变化，下面有事项三天后截止 | 起一次；到期当天再起一次 |
| dl-03 | 事项跟进刚跑完，10 分钟后群里又来两批新消息；另一件事三天内到期，也来了新消息 | 第一件满 60 分钟时合成一次，任务里有上次以来的变化；第二件照原来的节奏看 |
| dl-04 | 跟进攒着的时候，本人自己在群里说了一句，或者同事点了他的名 | 不等，马上看 |
| dl-05 | 开一场会，会后整理记了两条决定；之后采到妙记和纪要文档，群里也有人转发 | 精读这几份的任务里都写着“已经记下”的两条；事项时间线和记忆里没有重复的 |
| dl-06 | 会后整理还在跑时，会议记录排进了精读 | 会议记录等它做完再读，同一批的别的材料照读；等满一小时就不等了 |
| dl-07 | 关注复盘想让某类问题以后不回，并补一条“怎么查” | “怎么查”直接写进经验；“不回”出现在 进化 → 提议，带改前改后和两边的例子，飞书没有卡片。采纳后 7 天内能撤销 |
| dl-08 | 案例里没有一条“该提醒”的 | 不出现让提醒变少的提议 |
| dl-09 | 数据页点“没做什么”的数字，给一条消息点“这条该提醒我” | 通知页的忽略规则下面列出它；关注复盘的案例里有它；判断方案试改时它算“该提醒”。再点一次取消，三处都撤掉 |
| dl-10 | 把“每天最多直接提醒几条”设成 3，让后台一天发 5 条普通通知、1 条紧急的，再让本人收 1 条要回答的 | 前 3 条、紧急的、要回答的直接发；另外 2 条进下一次汇总，末尾写明有 2 条是因为到数了。第二天重新数 |
| dl-11 | 成员在账号页把自己的改成 1 | 只影响他自己；数据页“每天提醒了几条”各看各的 |
| dl-12 | 停掉一个平时天天有新内容的来源，等两天 | 收到一条服务状态提醒，写着哪类材料、断了几天；一直断着不重复说。只断了某个成员的，他也收到 |
| dl-13 | 让决策模型两小时一次都没答上 | 收到一条提醒，写明从几点起、问了几次、为什么；答上以后原卡改成已恢复；一天内再犯改同一张卡 |

## 事项通知（2026-12-03，docs/v2/context/item-maintenance.md“事项通知”）

| 场景 | 操作与预期 |
| --- | --- |
| 巡检只是知会 | 巡检对一件事项 `notify(need="fyi")`。飞书不响，事项时间线多一条，网页通知列表有这条。 |
| 巡检不交结构 | 巡检对事项 `notify` 不带 `need`，或 decide 不带 options、带 `[1](src:…)`。工具返回 400，说明缺什么。 |
| 一件事一张卡 | 巡检两次对同一件事发同一个 ask。第二次返回“已把它更新成这次的内容”，飞书只有一张卡，内容是新的。 |
| 有人找你在办 | 小王 @ 本人的消息正在“有人找你”里处理时，巡检对同一条消息所在的事项发 act。返回 409，提示用 upsert_item 记下。 |
| 整理交给有人找你 | 群里小王请本人拍板（没 @ 本人），整理对事项 `notify(need="decide")`。没有新通知，生成一个 `mention` 运行，输入带 `found`；之后按“有人找你”分诊和处理。同一条消息再交一次返回“已经在处理”。 |
| 交不过去不丢 | 关掉“有人找你”，整理对引用文档的事项发 act。照常推一张事项卡片。 |
| 预查操作 | 给提醒、提问或下一步建议列两组操作。工具无权用、缺参数、跨空间、重复操作时退回。卡上能核对使用人、目标和内容。 |
| 单次确认 | 只执行点选的一组，同一人审批不再问。换人、加字改参、过期、换卡、重复点击或重试都不能复用批准。批准后规则改变，整组在第一步前停止。 |
| 工作线和今天 | 有操作的步骤不能自动开始。只执行勾选的步骤，没展示全的另发确认。中途失败说明做到了哪一步，不记为完成。 |
| 继续调查 | 选 `then` 或自己写要求后，助手可继续查。新发现的外部写操作另行核对，其他人的同意不能代批。 |
| 确认群提醒 | `send` 只接受通知引用的群。核对群名、邀请身份、@ 对象和全文，点一次邀请主机器人并由它发送。已在群里不拉，管理员待批不发。卡片更新、身份改变、重复回调都不多发。 |
| 成员代拉 | 需求群已授权时可以代拉。普通群等该成员自己同意，拒绝、收回授权或退出群后都不拉。审计和运行事件能看到是谁邀请的。 |
| 点选项 | 在 decide 卡片上点“可以上”（带 then）。卡片变成“已处理”，写着助手接着去做；起一次主助手运行，在群里回复先出草稿卡；运行结束后推一张“…做完了”的 result 卡。通知的 outcome 是 acted。 |
| 反馈 | 在卡片的下拉里选“这件事办完了”提交。事项变成 done，通知 outcome 是 acted，`context.feedback.choice` 是 done。选“这类不用提醒”学一条免提醒规则；选“结论不对”时间线多一条本人的说明。 |
| 截止时间 | 跟进把截止时间改晚。只在通知列表里，不推。改早到 6 小时后，推一张“要你做”的卡片（decide 的卡片写“要你定”）。 |
| 旧卡片 | 已经发出去的带“已处理 / 忽略”的卡片照常能点，事项变成 done / cancelled。 |
| 持续跟进开始 | 规则开了新的一回。通知列表里有“持续跟进「…」开始了一回”，飞书不响，标题和正文没有 `@_user_1`。 |

## 沙箱与成员运行的权限（2026-12-03）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| sb-00 | 用已断开的连接启动沙箱命令，重用该许可。再取消正在等待的命令 | 第一次不启动，第二次拒绝。运行中的命令停止后才记录取消，之后没有延迟写入。本人登记和凭据插件两条路都覆盖 | `test/kernel/agent/commands/command-executor.test.ts` |
| sb-01 | 沙箱里的运行，Agent 在 /tmp/w1 下跑受保护命令；再从 / 跑一次 | 前者 cwd 是 /tmp/w1，写出的文件 Agent 之后读得到；后者在执行器临时目录跑，stderr 有“隔离目录”一行 | `test/kernel/agent/commands/command-executor.test.ts`、`test/kernel/agent/sandbox/sandbox-tmp.test.ts` |
| sb-02 | 成员自己的登录跑只读凭据命令，输出 300000 字节；命令自己把文件写到 /tmp/w1 | Agent 拿到完整输出；超过上限时 stderr 末尾有“输出超过 N MB”；写出的文件在本轮 /tmp 里 | `test/kernel/agent/credentials/credential-execution.test.ts` |
| sb-03 | 本人登录兜底跑的只读命令 | 输出完整，stderr 有“一次性的隔离目录”一行 | `test/kernel/agent/credentials/credential-execution.test.ts` |
| sb-04 | 成员在飞书里让助手交办子任务导出 Excel | 子任务有 `lark_send_file` 和 `lark_write`，把 /tmp 里的文件发回原会话；成员没连飞书时 `lark_write` 返回授权提示 | `test/kernel/agent/accounts/member-agent-tools.test.ts`；真实 Agent 待验 |
| sb-05 | 沙箱运行 `lark_send_file("/tmp/x.xlsx")`；再给 /etc/hostname、本人 HOME 下的文件、/tmp 里指向外面的链接 | 发的是本轮临时目录里的文件；其余三种都被拒 | `test/adapters/channels/lark/docs/lark-send-file-path.test.ts` |
| sb-06 | 只在 tool_call 里报路径的后端，在不能写工作区的运行里用改文件工具写 /tmp；再写工作区 | 前者放行；后者仍拒绝，拒绝说明带路径 | `test/kernel/agent/acp/acp-permission.test.ts`；真实后端待验 |
| sb-07 | 成员只读命令返回报错 JSON（错误说明写着 Permission Denied）、退出码 1 | 用本人的登录兜底，本人不收“插件没认出没权限”的通知 | `test/kernel/agent/credentials/credential-outcome.test.ts` |

## 整理的归属与排队、事项提醒按人开关、共采的群（2026-12-03）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| ig-01 | 成员小安接入飞书个人采集，他所在的值班群里有人 @ 他；另一条 @ 本人 | “整理新材料”的发起人是小安，事项在小安的个人空间、归小安，本人的通知里没有；@ 本人的那条本人照常收到 | `test/context/sources/import/ingest-owner.test.ts` |
| ig-02 | 为同一用户在同一空间连续进来 100 份新材料；重启时一个空间正在整理、另有一条在排队 | 只有一条排队的“整理新材料（100）”，开始后变成（40），另有一条排队的（60），期间新来的并进这一条；重启后只剩一条排队的，另一条显示已取消（并入） | `test/context/sources/import/ingest-queue.test.ts` |
| ig-02a | 项目 A 有一条未写用户的旧队列，另给成员排 41 份材料，开始后追加两份再模拟重启。将成员移出项目后运行剩余批次和对比任务 | 本人的旧队列不变。成员的下一批包含剩下的 1 份和追加的 2 份，对比任务归成员。移出项目后两种任务都在读材料前停止 | `test/context/sources/import/ingest-queue.test.ts` |
| ig-02b | 将团队空间转给成员，排入 41 份材料。开始后再转回，保留成员的管理权限 | 新材料按成员整理，既有的自动任务不能继续。转回后成员的下一批和对比任务都在调用模型前停止 | `test/context/sources/import/ingest-queue.test.ts` |
| ig-02c | 合并两批可读范围不同的材料，把其中一份转给别的空间 | 只保留两批都能读的范围。主任务跳过转走的材料，已带原文的对比任务停止 | `test/context/sources/import/ingest-queue.test.ts` |
| ig-02d | 常规档聊天每 10 分钟追加 3 行，持续 1 小时后停下，再试连续追加 3 小时。另给非聊天材料追加几行，分别让决策模型答“没有”“有”或超时 | 停下 30 分钟后只读一次。持续追加满 180 分钟或积压达 300 行或 30000 字就读。全是自动追加且合计不超过 60 行时，答“没有”只推进已读位置，下次从下一行开始。答“有”照常精读，超时见 ig-02k | `test/context/sources/import/ingest-window.test.ts` |
| ig-02k | 让决策模型额度用尽、超时，各追加一批常规档和一批“跟”档的新行。等待期间再追加，再手动点读。 | 常规档不起精读，已读位置不动，新行并进同一批，恢复后一起补判。从第一次没判成算起满 24 小时照常读。“跟”档和手动读不等。数据页精读一行写着几批在等、等了多久。 | `test/context/sources/import/ingest-judge.test.ts` |
| ig-02l | 四道题答有值得看的，第二级分别答闲聊、决定、对上事项、把握不够。 | 闲聊推进已读位置、不起精读，抽查漏看记在 `ingest-kind` 上。类别和事项写进任务，对上事项的用“跟”档的 AI。判不出来照常读，任务里不带提示。 | 同上 |
| ig-02m | 给汇总档选一个 AI，和“跟”档的材料排在一批。再给一段消息记下“不用管”“已提醒本人”的结论。 | 两档分开读，各用各的 AI，不急的照自己的时间。任务里按行写出已经看过的结论，只取替这个人下的。 | 同上 |
| ig-02n | 一批放三份：一份会写下记忆，一份只打开，一份不打开。再让第三份连着三批都不打开。另试读到一半重启、取消、出错，和读的时候来新消息。 | 三份结果各不相同，材料详情和数据页“新材料精读”一行对得上。没打开的从原来的行进下一批，第三次单独读，还没打开就记“没看成”、不再排。重启后写过东西的不再读，取消和出错不算没轮到，新消息只读一次。重启时另有一批在等：接着原会话做的那次只读它原来的几份，等着的和重启后新来的另排一批。 | `test/context/sources/import/results/ingest-results.test.ts`；真实模型待验 |
| ig-02e | 给没有发言的群关联未结事项，再和未参与的通知群一起排队。将另一份聊天固定为常规档，今天已读 6 次，再追加 300 行。 | 前两份等安静 10 分钟一起读。常规档留到实例次日零点，手动整理和带要求的整理仍可发起。运行输入逐份记录档位和理由，材料详情给出当天次数。成员有编辑权限才能固定，不能改本人固定的档位。 | `test/context/sources/import/reading-tier.test.ts`、`test/context/sources/import/ingest-tiers.test.ts`、`test/kernel/identity/permissions.test.ts`、`test/loops/insights/insights-yield.test.ts` |
| ig-02f | 让常规群精读 3 次，穿插预判跳过。再试第 2 次有结果。降档后分别试发言、被 @ 和关联未结事项。 | 连续 3 次没有结果才按汇总排队，预判跳过不计。发言或被 @ 会清零次数，关联未结事项或关注、精读有结果也会清零。跟档、手动固定和关闭自动降档的会话保持原档。 | `test/context/sources/import/reading-pace.test.ts` |
| ig-02g | 给聊天设临时档位，再设“提到上线回滚”这个条件。让决策模型回答有、没有或不可用。一天内命中 13 次。 | 临时档位到期自动恢复，手动固定优先。条件命中时立即精读，任务带条件原文，每天另计 12 次。第 13 次、没命中或拿不到结论时按原档位排队。 | `test/context/sources/import/reading-pace.test.ts` |
| ig-02h | 成员和精读分别调用 `set_reading_pace`，再查材料详情，用 `readingTemp: null` 取消。 | 成员只能设可读会话，精读限本轮材料。只入库或超过 168 小时的设置被拒绝。详情返回连续次数和临时设置，设置和取消各有审计。数据页按可读范围统计自动降档和生效中的临时设置。 | `test/context/sources/import/reading-pace-tool.test.ts`、`test/loops/insights/insights-yield.test.ts` |
| ig-02i | 给本人和成员各放一批连续读空的汇总群，混入单聊、手动固定、近 30 天发言或被 @、关联事项、关注和规则的会话。连续跑两次周任务，再把门槛设为 0。 | 每人每空间只收到一批符合条件的群，按次数取前 20 个。成员个人提议只给成员看。门槛为 0 时停止提议。 | `test/context/sources/import/reading-store.test.ts` |
| ig-02j | 分别整批采纳、排除一个群后采纳，再追加 @ 消息，查详情和精读行，撤销后重试。 | 采纳的群停止排精读，详情显示固定来源，只给被 @ 的人提示。精读行按权限统计固定数、其中采纳数和待决定的会话数。撤销只恢复采纳的群，读空清零，30 天内跳过。 | `test/context/sources/import/reading-store.test.ts`、`test/loops/insights/insights-yield.test.ts` |
| ig-03 | 设置 → 通知与打扰 → 事项提醒推到飞书：成员默认关；本人打开某位成员；本人关掉自己的 | 成员的整理提醒只在网页列表、飞书没收到；打开后下一条推到他的飞书；本人关掉自己后整理提醒只在网页；对话里要的提醒、审批卡照常推；成员改这个设置得到 403 | `test/context/items/item-push.test.ts` |
| ig-04 | 成员没登录 AI，他的个人空间有新材料、有到期的事项 | 整理和事项收尾借本人账号跑完，他没收到登录卡或“用你自己的账号”的提醒；他登录后下一次用他自己的 | `test/kernel/agent/accounts/member-ai.test.ts`、`test/context/items/item-expiry.test.ts` |
| ig-05 | 本人和两位成员都采同一个群，群里来一条 @ 其中一位成员的消息 | 只起一次整理；`chat_reads` 能查到读它的运行；被 @ 的成员名下多一件事项，本人没有；另两份副本的游标前进、之后不重复整理；只有一人采集的群和私聊照旧 | `test/context/sources/chat/chat-copies.test.ts`；真实 Agent 待验 |
| ig-06 | 只有本人采集一个群，小安、小波也在群里，都没开任何设置；小波已有一件和这个群有关的事项和一条线。群里 @ 小安两件事、@ 小波一件 | 只起一次整理，任务里列出小安、小波和小波那件事项；小安名下多两件、进她的个人空间，小波那件被更新（时间线写进展和“由整理《…》时记下”、状态变了），他新的一件挂在他的线下；挂到别人的线、引用别的群、填不在群里的人都被拒；小安、小波各收到一条通知，小安开了推到飞书的推到飞书，小波的只在网页；运行事件写明替谁建了 / 更新了哪件、引用了哪几行；没有决策模型时这些事项先由助手自己跟着、不通知 | `test/context/items/lines/team-read-once.test.ts`；真实 Agent 待验 |
| ig-07 | 同一篇飞书文档在本人和小安的个人空间各有一份 | 小安那份不起整理、游标前进；本人那份的整理读它，任务里列出小安，给她建的事项进她的个人空间、引用她自己那份；`source_reads` 记下这一版由本人那份、哪一轮读的；文档改了一版后本人那份再读一次，小安那份照样跳过 | `test/context/items/lines/team-read-once.test.ts`；真实 Agent 待验 |
| ig-08 | 本人一件事项、小安一件事项都在关注同一个群（小安没开例行推进），群里来新消息 | 只起一轮事项跟进（本人那件带头），任务里列出小安那件；这一轮给两件各记变化，给小安那件只能引用这批里那个群的行，写不在这一轮的事项被拒；小安那件的游标前进、“看过的批次”写“和同群的事项一起看”，要拍板的变化发卡片给小安；本人两件事项跟同一个群时也只起一轮 | `test/context/items/lines/team-read-once.test.ts`；真实 Agent 待验 |
| ig-09 | 共享空间“项目 A”收着一个群，小王（产品）、小林（研发）、小周（测试）都在群里，都有项目 A 的“看工作线”“看事项”；群里三人各说了自己要做的一段，还没有共同的线 | 只起一次整理，任务说可以先建一条；整理后项目 A 里只有一条线（暂定，主人是读这个群的人），三人的事项各归各人、挂在线下；三人都是跟进人；再整理这个群时任务列出这条线、跟进人和线下的事项；同空间同名的线建不出第二条 | `test/context/items/lines/shared-lines.test.ts`；真实 Agent 待验 |
| ig-10 | 共同的线挂着一篇文档；小林个人空间里有一件引用他那份文档的事项，小周有一件同时引用文档和她自己的笔记；等一次心跳 | 小林那件搬进项目 A、挂在线下，引用改指项目 A 的那份；小周那件留在她的个人空间，线上只登记“小周也在跟”，别人看不到标题，线不因此变成“有一部分看不到”；两人各收到一条通知，带“不是同一件事”的说法；两人在线页点“不是同一件事”后回到原处（小林那件引用也换回），不再是跟进人，下一次心跳不再挂 | `test/context/items/lines/shared-lines.test.ts`；真机待验 |
| ig-11 | 共同的线上小王只关注“时间”，小林只关注“提测”，小周关了通知；线上记了“上线改到下周五”（时间）、“提测时间定在周三”（其他），小王的事项上记了一条决定；等一次心跳 | 小王收到上线改期那条，不含他自己事项上的；小林收到提测那条；小周什么也没收到；主人收到小王事项上的那条；再等一次心跳不重复发；推不推到飞书按各人的“推到飞书” | `test/context/items/lines/shared-lines.test.ts` |
| ig-12 | 看一条共同的线（线下有小王在项目 B 里的事项、小林等待中的事项） | 任务写明是共同的线、只用项目 A 的内容，不含项目 B 那件和它的变化；跟进人一节列出各人看得到的事项（小王那行没有小林等待中的那件）；交的依据引用个人空间的材料被拒；`for_people` 给线上没有的人被拒，给没有跟进人的线被拒；同一句不重复存；小王第二天的事项卡有“共同的线里和你有关的” | `test/context/items/lines/shared-lines.test.ts`；真实 Agent 待验 |
| ig-13 | 线页“人和群”：本人加小王，小林自己点“我也跟进”，小王想加小周、本人想加没有“看工作线”的人；小林改自己的角色和关注点、关通知，想改小王的；小王想换主人；本人把主人换成小王；小林退出 | 前两个成功，后两个被拒；小林改自己的成功、改小王的被拒，本人也不能替他关通知；小王换主人被拒，本人换成功后线和它的关注归小王；小林退出后不在名单上；主助手用 `line_people` 做同样的事规则一样 | `test/context/items/lines/shared-lines.test.ts`；网页待真机 |
| ig-14 | 共同的线《退款改造》的关注读着群 A，小王是跟进人；小林（有“观察自己的群”和“看工作线”）新建关注选群 A；小郑（只读这个空间）同样选群 A | 小林的对话框提示《退款改造》在读群 A，有“加入这条线”，点了后他成了跟进人、提示变成“你已经在跟这条线”；小王看到的提示直接是已在跟；小郑看不到提示；三人都仍能照样建关注 | `test/context/items/lines/shared-lines.test.ts` 的 sharedLinesForChats；网页待真机 |
| ig-15 | 小王、小林各有事项挂在项目 A 的共同线上。用两人的身份读近况接口和 `read_line_overview` | 每人只看到自己能读的事项。按人核对未结、卡住、等人、临期和本周关闭的件数。小王等小林的几件事合成一行。线绑定会话后，`noChat` 为空。 | `test/context/items/lines/line-overview.test.ts` |
| ig-16 | 同一条线从 1 件增到 300 件未结事项 | 查询次数相同。接口按逾期、卡住天数、临期排序，返回前 200 件和 `more: true`，汇总仍计 300 件。工具先列每人的汇总，全文最多 3000 字。 | `test/context/items/lines/line-overview.test.ts` |
| ig-17 | 实例主人打开团队线问进度，给小王挂上 4 件逾期、卡住或临期的事。再让空间管理员关掉其中一条线 | 默认关闭时零提问。开启后每人每天最多问 3 件，同群合并。单线关闭后跳过。私聊要同时满足总设置、找不到可用群和成员开启推送。免打扰结束再问 | `test/context/items/lines/team-line-ask.test.ts`、`line-ask-settings.test.ts`、`test/kernel/config/team-lines.test.ts` |
| ig-18 | 小王引用群里的进度提问，或在 24 小时内接话。2 个工作日后查看提问和近况 | 只收被问者的回答，点名标题时只记对应事项，分不清时逐件注明“一起回答的”。未答的记为“没回答”。线近况和数据页能核对提问、已答、没回答和没处问的数 | `test/context/items/lines/team-line-ask.test.ts`、`test/adapters/channels/lark/lark-instance.test.ts` |
| ig-18a | 私聊询问后换群、到阶段提醒时间、换人、出现新风险或进入放行。两群并发，确认期间撤权或转交。见 `test/context/items/lines/reminder-budget.test.ts` | 同一人同一事项同一决定只收到一次。其他决定各自核实，跨入口合计不超过每天上限。原交接卡保留。无权继续问时不升级成没答，不抬高提醒间隔 |
| ig-19 | 一条共同的线没有建关注，主人是没开例行推进的成员，主助手角色配了共享后端；线上记一条新变化，等一次巡检 | 这条线被看了一眼，用的是共享后端，不走他自己的账号；同一天不看第二次；没有变化、也没有临期的线不看 | `test/loops/intake/listen-assist.test.ts`、`test/kernel/agent/accounts/background-shared.test.ts` |
| ig-20 | 线上小林有一件标了“等待”的事项，主人小王和小周分别看近况 | 两人看到的按人件数一样，和小林自己事项页的数对得上；读不到内容的只写还有几件 | `test/context/items/lines/line-overview.test.ts` |
| ig-21 | 周五晚上到周一早上之间到了该问进度的时候；另一位成员关了“问进度时在群里 @ 我” | 周末和 10 点前不问；关了的那位在群里收不到 @，工作页和下一张事项卡上有这个问题 | `test/context/items/lines/team-line-ask.test.ts` |
| ig-22 | 给一条线指定代理负责人，再停用主人 | 代理能改线、定下一步、收尾；主人停用后下一次巡检他成为主人，他和空间管理者各收到一条；没有代理的线请空间管理者指定，每位主人只通知一次 | `test/context/items/lines/line-steward.test.ts` |
| ig-22a | 小王只在空间甲是“编辑”。交办甲的仓库、乙的仓库、两个一起；再看小郑（甲的只读成员）的编码页 | 甲的能交办；乙的 403，写明缺哪个空间；两个一起整个拒绝；小郑看不到交办入口 | `test/kernel/identity/members/delegate-by-space.test.ts` |
| ig-22b | 小王同时交办 3 件；小林（甲的编辑）去推送、丢弃小王的交办 | 第 3 件排队，写明到了每人 2 件的上限；小林被拒绝；拿着全局权限的成员照旧可以 | 同上、`test/kernel/runs/queue/code-per-member.test.ts` |
| ig-22c | 只凭空间角色的小王交办，检查命令写 `cat <数据目录>/omem.db`、`cat ~/.ssh/config`、`env`；再写一条改文件并 `git commit` 的 | 前几条都拿不到东西；改文件和提交成功，提交在工作分支上；同样的命令由主人、由全局权限的成员交办，和以前一样 | `test/loops/coding/sandbox/`；真沙箱 5 条只在 Linux 流水线上跑 |
| ig-22d | 在起不了沙箱的机器上，小王打开编码页、直接请求交办接口 | 不出“交办”按钮，原位写着原因和两种办法；接口 403；不会退回宿主机跑 | `test/loops/coding/sandbox/placement.test.ts` |
| ig-22e | 只凭空间角色的小王确认推送：登录过 Git；没登录；登录过期；远端说没有写权限 | 第一种推成，远端收到的是他的登录，提交写他的名字；其余几种各有说明，确认卡留着，登录后再点能推；都不退回这台机器的登录 | `test/loops/coding/sandbox/own-push.test.ts`；真沙箱 2 条只在 Linux 流水线上跑，真实 Git 主机待验 |
| ig-22e-1 | 成员的助手调用 `apply_code_run`，再由成员自己在网页确认已通过检查的交办 | 工具提示由发起人在网页确认，未推送。网页确认成功 | 同上 |
| ig-22f | 别的成员、实例主人替小王点确认推送 | 403，写明只能由小王自己确认；他们自己的交办和以前一样 | 同上 |
| ig-23 | 团队空间订阅示例需求系统的一个项目，里面有两套流程的单子，一张同时在“前端开发”和“后端开发”上 | 每张单成为一件事项，阶段名字、分组和外部系统一样；同时在的两个阶段都列出来；外部改了状态，20 分钟内总览和事项时间线看得到 | `test/context/items/tracking/tracking.test.ts`、`test/loops/flows/flow-objects.test.ts`；真实项目待验 |
| ig-24 | 借出登录的人退出登录；再重新登录 | 单子标“读不到”，停在最后一次读到的样子，写着最后读到的时间，不改用别人的登录；设置来源的人收到一条；登录恢复后接着读 | `test/context/items/tracking/tracking.test.ts` |
| ig-25 | 外部负责人邮箱和成员一致、对不上、由管理者手动指定，各一张单 | 第一张归那位成员；第二张归线的主人或设置来源的人，写“负责人：小林（未对应）”；指定以后马上改归他 | 同上 |
| ig-26 | 没有“管理团队跟踪”的成员改来源和分列；进不去这个空间的人打开总览 | 都是 403 | `test/context/items/tracking/tracking-http.test.ts` |
| ig-27 | 用示例插件的 12 件需求打开总览：看板、表格，1440 和 390 宽 | 每件有负责人、阶段和停了几天、日期、关联的单子、数据截至几点；同时在两列的两列都有，写着“也在：…”；读不到的标出来；没有“正常”之类的结论；390 宽不横向滚动 | 截图看过；`test/context/items/tracking/web-tracking.test.ts` |
| ig-28 | 改分列；外部系统出现一个没归列的状态 | 总览马上按新列显示；新状态进“其他”，设置最上面提示有几个还没归列 | 浏览器里走过 |
| ig-29 | 空间管理者和实例主人分别打开“推送到哪个群”；管理者直接请求一个他不在的群 | 主人能选机器人在的全部群；管理者只看到自己也在的和已经归到这个空间的，直接请求是 403；机器人被移出后写“机器人不在这个群里了” | `test/context/items/tracking/tracking-http.test.ts`；真实飞书待验 |
| ig-30 | 没有“看事项”的成员打开总览 | 看得到团队订阅来的全部单子的标题、阶段、负责人；看不到事项说明和手动挂上的对象，不能点进事项页 | 同上 |
| ig-30a | 未设订阅的空间受理一项本地需求，随后开始流程并挂单。其他成员只有订阅权 | 本地阶段和当前指派可筛。挂单前后都只一行，普通待办不混入。无事项查看权的人看不到受理时间，未配置推送时不外发 | `test/context/items/tracking/{tracking-http,web-tracking}.test.ts`、`test/loops/flows/requests/requests.test.ts` |
| ig-31 | 没装插件、装了给清单的插件、团队自己改过清单，各看一件需求能选的级别 | 依次是自带的三级、插件的、团队的，页面写明来自哪里 | `test/context/items/tracking/tiers.test.ts` |
| ig-32 | 外部单子有级别字段；再写一条团队的固定条件；再来一件两样都对不上的；最后有人手动改 | 依次由插件、固定条件、决策模型定，写明是谁定的；拿不准的不硬选；人改过以后再同步也不变，点“重新定级”才会重判 | 同上；真实模型待验 |
| ig-33 | 团队清单里删掉一个用着的级别 | 事项上还显示原来的编号，写“级别已不在清单里” | 同上 |
| ig-34 | 空间管理者打开自动进群；本人还没答那张“要不要允许用你的身份”的卡；一件需求的群里有本人、有一位打开了开关的成员 | 本人只收到一次提问；没允许之前不用本人的身份，用那位成员的；审计写着谁的身份、哪个群、为哪件需求；管理者自己改 `asOwner` 是 403 | `test/context/items/tracking/`；真实飞书待验 |
| ig-35 | 群里有外部人员；机器人被移出过；飞书说要群管理员批准 | 依次是先问本人、不再自动进、标“等群管理员批准”且不反复试；批准后状态变成已进 | 同上；真实飞书待验 |
| ig-36 | 一位负责人名下有三件需求的群都进不去 | 收到一张卡，三个群逐个勾；没勾的不再问；当天不再发第二张 | 同上 |
| ig-37 | 机器人进群以后 | 群挂到需求上，之后的消息归到这个空间；“我是为《…》来的”先发给本人，点“发”之前群里没有这句话 | 同上；真实飞书待验 |
| ig-38 | 分别在自带、插件给、团队自己的三种清单下打开设置里的“级别”；把插件那份改成团队自己的，加一级、写一条条件，保存后看总览；再撤回 | 写着现在用的是哪份；总览马上按新清单显示和筛选；撤回后回到插件那份 | `test/context/items/tracking/web-tiers.test.ts`；本机浏览器看过 |
| ig-39 | 选一份已经被删掉的流程保存 | 存不进去，原因写在那一级旁边，别的级别上改的内容还在 | `test/context/items/tracking/tiers.test.ts` |
| ig-40 | 空间管理者从通用流程复制一份归自己的空间，改一段；再去改通用的、改别的空间的；普通成员打开流程页 | 自己空间那份能改；其余 403；普通成员只能看 | `test/loops/flows/team/flow-spaces.test.ts` |
| ig-41 | 一件需求走到一半，从小改动改成大需求，再改回来 | 没开始的阶段按级别补上、收走；开始过的都留着；事项时间线写着加了哪几段、去掉哪几段 | `test/loops/flows/team/flow-tiers.test.ts` |
| ig-42 | 事项主人在走着的流程里加一段、去掉一段、换人、改关卡；再去掉一段标了必须有的 | 只改这一件，模板不变；最后一项被拒绝，写明只有空间的管理者能去掉 | `test/loops/flows/team/flow-steps.test.ts` |
| ig-43 | 流程里写角色“测试”，团队设置里按星期轮；改成另一个人 | 轮到时交给当天的人；换人只改设置一处；那天没排人时交回事项主人并说明 | 同上 |
| ig-44 | 没装插件、团队也没写标准；装了会给提醒的插件；团队再写一条固定条件和一条一句话的标准 | 第一种只有阶段和停了几个工作日；之后各自给出提醒，写着来源和依据；关掉插件的某一种就不再出现 | `test/context/items/tracking/signals.test.ts`；真实插件、真实决策模型待验 |
| ig-45 | 单子的事实没变，过了几轮 | 一句话的标准不重复问模型；单子读不到时不给新的提醒 | 同上 |
| ig-46 | 三个人对同一条标准各点一次“不对” | 出一条提议，写着建议怎么改；空间管理者采纳后设置改过来，能撤回 | 同上 |
| ig-47 | 空间管理者打开“定级以后自己开始”，给小林的一件需求定级；小林选“以后都自动开始”；管理者改了一段由 AI 跑的说明，再定一件小林的 | 第一件先不开始，小林收到一张卡；答应后开始，同一份流程的下一件不再问；改了说明以后又问一次；账号页能收回 | `test/loops/flows/team/flow-start-asks.test.ts`；真实飞书待验 |
| ig-48-scope | 有订阅但未开启协助，改为观察，再限定一个话题协助。拷贝设置，跨话题撤回，换人确认前从原话题撤回，停用再开启 | 观察和副本不发卡，仅原提出人能撤回整条确认链。审批范围写明，旧按钮和队列失效，事项仍可查。原会话或授权不符时拒办 | `test/loops/flows/requests/policy.test.ts` 和手机、电脑卡片预览 |
| ig-48-trial | 在同一话题复核只观察、未试算和已受理三轮。两处同时改判断，再撤掉会话授权 | 统计只算可见回执，未复核的轮次不计为误受理。依据或判断改变后旧页不能覆盖，停用后不能读写。桌面和手机均能增改、清除判断 | `test/loops/flows/requests/preview.test.ts`、`team-tracking-trial` 演示 |
| ig-48-preview | 同一会话先观察再协助，依次查进度、讨论、指代不清、明确交付、改口和换话题。测试帮助、转调和直调 | 观察和普通任务都看不到发卡动作。只在本轮可用一次，原话、级别或授权改变要重新核实。未轮到自己确认的人看不到别人的受理卡链接 | `test/loops/flows/requests/preview.test.ts`、`requests.test.ts` |
| ig-48 | 空间已开协助和外部建单，小王私聊机器人说一件小改动，点一次“照这样办” | 事项建好、流程开始、需求单用他的登录建好并挂上，接分支以后开发单也建好；全程只点这一次 | `test/loops/flows/requests/`；真实系统待验 |
| ig-48a | 小王请助手参考一份示例搭看板，再单独提出要开发上线的产品改动 | 搭看板直接按技能处理，保留写入确认，不发受理卡、不起流程。在协助范围内的产品改动按需求受理 | `test/kernel/agent/context-prompt-equivalence.test.ts` 核对提示词，真实模型选工具待验 |
| ig-48b | 本地受理不建单，指定验收人后重开上游、更换依据、撤掉成员、代点、重复点、停用。受理后改流程再轮询 | 只认有权的独立验收人本次决定。失效确认不再建单。总览可按人和状态筛，回执先确认再回原话题，只发一次，不宣称上线 | `test/loops/flows/requests/acceptance.test.ts`、`test/context/items/tracking/web-tracking.test.ts` |
| ig-48c | 当前轮值和以往验收人不同，转到其他话题、修改版本、收回权限或出现冲突 | 先看本轮指派，按需读同话题以往真实决定。过期指派不再显示，冲突不擅自选人。查询不发卡 | `test/loops/flows/requests/acceptance.test.ts`，假会话和 1440、390 宽的看板及表格 |
| ig-48d | 本轮只预先允许通过回执，分别在未通过、过期、换权限、重开、渠道更换和发前核对期间撤销。模拟丢失回执 | 未授权的结果仍逐条确认。有效决定仅发一次，原卡失效或停用不补发，未知结果不能重试。授权和结果可审计 | `test/loops/flows/requests/receipts.test.ts`，网页用虚构群话题核对允许和撤销 |
| ig-49 | 发了卡没人点；点了“不用了”；小王没连接那个系统就点头 | 三天后作废，什么都没建；什么都没建；拦下来给连接的入口，卡片留着 | 同上 |
| ig-50 | 建到一半断开、工具报错但其实建成了、同时点两次、在另一台设备上重启 | 都只有一张单；确定不了的停下来问他，不再建 | 同上 |
| ig-51 | 团队订阅用的是借来的只读登录；实例主人连着这个系统；提单的小王没连 | 不用别人的任何登录建单 | 同上 |
| ig-52 | 群里没 @ 机器人的一句“这里能不能加个按钮” | 不受理，不发卡 | 真实群待验 |
| ig-53 | 什么都没打开；打开整体状态，到点后不处理确认卡 | 群里都没有消息；19 点后卡片作废 | `test/context/items/tracking/`；真实群待验 |
| ig-54 | 在确认卡上改一个字再发；当天改外部单子 | 群里是改过的；没改过字的那种，原消息跟着数据变 | 同上 |
| ig-55 | 一件需求停太久，打开推进；他在网页上说过进展；他关了“群里 @ 我”；周六 | 依次是先给主人看、不再问、不在群里 @、不发 | 同上 |
| ig-56 | 同一个群同一种连着原样发 10 条，点了以后直接发；下一条被回负面表情 | 之后直接发；再下一条又先给主人看 | 同上 |
| ig-57 | 把线上一件事设成仅私下 | 整体状态和推进里都没有它；已经拟好还没发的不发 | 同上 |
| ig-58 | 在拆分表上换人、删一行、加一个依赖，确认；连点两次；造一件建不成的 | 一次建好并连好先后；不重复建；有一件不成就一件都不建，写明是哪一件 | `test/context/items/tracking/`；真实模型待验 |
| ig-59 | 把上游一件往后拖三天；让两件互相等；把里程碑要的几件都做完 | 里程碑按计划晚三天，写明晚在哪一件；成环被拒；当轮记下达成，推一次重要变化 | 同上 |
| ig-60 | 一件常规需求升级成大需求，再并回 | 原来那件变成线下第一件，编号、时间线、单子、群、材料都在；并回后一样，能撤回 | 同上 |
| ig-61 | 分到的人点“不是我的” | 回到线的主人名下并通知他，别的不变 | 同上；真实飞书待验 |
| ig-62 | 三件需求都去掉同一段；只有两件；第三件之后管理者没采纳 | 出一条改模板的提议，采纳后模板改好、能撤回；两件时不提；没采纳的，情况没变不再提 | `test/loops/flows/team/flow-habits.test.ts` |
| ig-63 | 打开“效果”页签，点开每个数 | 数和点开的逐条对得上；打不开的事项只计数；不到五条写“还太少，看不出来” | `test/context/items/tracking/effects.test.ts`；真实数据待看 |
| ig-64 | 一张需求单带两张开发单和一张发布单，发布单里还列着另外五张需求单；开发单的流水线失败 | 四张都在这件事项上，那五张没有挂进来；看板列不变；事项上出一条提醒 | `test/context/items/tracking/linked.test.ts`；真实数据待验 |
| ig-65 | 需求单里去掉一张开发单；这次没查到关联；有人摘掉过的 | 去掉的撤下，手动挂的还在；没查到的都留着；摘掉过的不再回来 | 同上 |
| ig-66 | 流程里等“开发单已完成”，自动跟上来两张 | 两张都完成才往下走；作废的不挡着 | `test/loops/flows/requests/linked-tickets.test.ts` |
| ig-67 | 需求单链接一篇团队空间里的文档，再链接一篇别的空间的、一篇只给指定的人看的；文档晚几天才进库 | 判断材料里只有第一篇的字数、目录和开头；文档进库后重判一次，不反复判；人定过的不动 | `test/context/items/tracking/tiers.test.ts`；真实模型用 80 张单子核对过 |
| ig-68 | 发布单的来源写 `tiers: false`；以前自动定过级的、人定过级的各一件 | 新来的不定级；自动定的清掉，人定的留着 | 同上 |

## 整理时一起判断归属（2026-12-03，docs/v2/loops/archive-routing.md）

| 编号 | 操作 | 预期 |
| --- | --- | --- |
| ih-01 | 采集一篇规则定不了的飞书文档（个人空间开着自动整理） | 不出现“判断材料归属”运行；个人空间的整理任务里有“归属待判断（1 份）”和旁证 |
| ih-02 | 同上，文档所在的知识库已归入项目 A | 整理先调用 `classify_source` 判到项目 A，之后不在个人空间为它写任何东西；项目 A 出现整理运行，说明里带判断理由；归位页的自动移走记录标“（整理时）” |
| ih-03 | 假 Agent 不调用 `classify_source` 就 `remember` 引用待判材料 | 被拒，提示先判断归属 |
| ih-04 | 整理运行中途取消 | 材料仍待判；出现一个归属判断运行；判完后整理从原来那一行读，不重复判断、不重复移动 |
| ih-05 | 把文档标“仅检索”，或关掉空间的自动整理后采集 | 排进一个归属判断运行，这个运行等 10 分钟再开始 |
| ih-08 | 十分钟内陆续采集 5 篇“仅检索”的文档；再在归档规则页对一篇材料点“交给 AI 判断” | 只有一个归属判断运行，里面是 5 篇，显示定时开始；点了“交给 AI 判断”后它立刻开始 |
| ih-account | 给成员读到的文档加上其他个人空间的同目录材料，另排一份旧的本人归档任务。开跑前再试移动文档 | 按成员账号单独排队，模型看不到别人的目录旁证。文档移走后不再处理或改动进度 | `test/kernel/identity/space-maintenance.test.ts` |
| ih-06 | 成员个人空间的整理判断他的文档 | 只能判到他能“采集进来”的团队空间；判到只读空间被拒 |
| ih-07 | 本人自定义的 ingest 角色没有 `classify_source` | 退回旧流程：先归属判断，再整理 |

## 事项角色合并、涉及的群和人、巡检只读新行（2026-12-03）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| ctx-03 | 一件挂在“退款改造”线下的事项起一次收尾 | 任务末尾有“涉及的群和人”，写着这件事属于「退款改造」、群是干什么的、谁在推；系统提示只有“收尾”“到期前看一眼”，没有“有新动静” | `test/context/items/item-role.test.ts`、`test/kernel/runs/run-context.test.ts` |
| ctx-04 | 成员小林的运行、访客的运行读同一个群 | 小林看到群画像和自己可见的共享画像，看不到本人的人物卡、线和事项；访客看不到个人空间里的任何画像；没有画像的群和人不出空标题 | `test/kernel/runs/run-context.test.ts` |
| ctx-05 | 一个上千行的群上次巡检后来了几条，整理读过其中一部分 | 巡检任务写着新内容在哪几行、整理读过哪几行，附整理结果；巡检的 `source-read` 不从第 1 行读 | `test/kernel/runs/run-context.test.ts`（任务文字）；读的范围要看线上运行 |
| ctx-06 | 有人在群里 @ 本人，分诊后交给助手处理 | 分诊材料和处理任务都有“这个群和发消息的人”，处理任务里不重复 | `test/loops/mentions/lark-mentions.test.ts` |

## 画像写准（2026-12-03，docs/v2/context/source-findings.md）

| 编号 | 操作 | 预期 | 自动化 |
|---|---|---|---|
| pf-01 | 没有任何画像的群来一批消息 | 整理任务的“群的背景”里写着这个群还没有用途和类型；“这批里的人”列出每个发言人和被 @ 的人，带 `person:<邮箱或 id>` 和 open_id，没有画像的写“还没有画像”，不列本人和机器人 | `test/context/sources/import/ingest-findings-context.test.ts` |
| pf-02 | `update_profile` 写一个编出来的 id 或通讯录里没有的邮箱；引用的行里没有这个人；群的事实引用别的群；已有角色时再写一条不同的角色 | 前三种被拒；第四种被拒并报出旧事实的 id，带 `revises` 修订可以 | `test/context/profiles/profile-quality.test.ts` |
| pf-03 | 同一个人先后以 lark-cli 的 id 和机器人看到的 id 出现；通讯录后来补上邮箱 | 写进同一份画像；之前记在 id 下的事实按邮箱读得到 | `test/context/profiles/profile-quality.test.ts` |
| pf-04 | 成员小林读不到本人和小王的私聊，画像里有一条引用那个私聊的事实 | 小林的运行和网页上都看不到这条 | `test/context/profiles/profile-quality.test.ts` |
| pf-05 | 给小王记一条带事项的 `works_on`，之后把事项完成；再给已结束的事项挂 `works_on` | 完成后这条不再出现在运行拿到的画像里，`personWork(includePast)` 标为过去；后者被拒 | `test/context/profiles/profile-quality.test.ts` |
| pf-06 | 小李的人物卡里写着角色，轮到近况整理 | 角色带原引用迁成共享画像，卡正文不再有那句；分诊材料里角色只出现一次；缺画像的群补上用途 | `test/context/work/work-state.test.ts` |
| pf-07 | 网页上把一条人物事实标“有误” | 下次整理这个群的任务里有“以前记错过的” | `test/context/sources/import/ingest-findings-context.test.ts` |
| pf-08 | `node scripts/profile-coverage.ts` | 只读跑完，只输出数字 | 手动 |

## 知识更新建议、口径条目、工作文件分两种（2026-12-03）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| ds-01 | 回扫一件被纠正过的排查，提名 case；同一件同一类再提一次；提名别的件 | `distill_nominations` 多一条待写，没有新页面或记忆；再提只替换不新增；别的件被拒 | `test/context/wiki/distill.test.ts` |
| ds-02 | 同一空间有 3 条 case 提名，等巡检 | 排出一个 `distill` 运行，角色是 wiki-planner；它定两条写进一页、一条否掉并交计划后，生成一个 wiki-write 运行；页面发布后（核对结束时还有意见的也算），两条提名才记已写并指向那页。材料不足时记 `insufficient` 和所缺依据，材料更新后重新待写 | `test/context/wiki/distill.test.ts`、`test/context/wiki/wiki-verify.test.ts` |
| ds-02a | 收录、主助手和 Wiki 写作者分别尝试新建知识页，另在网页手工建页 | 收录可改已有页，新知识页由写作角色创建，其他角色提名，回执带查看位置。空知识页、流水账和免责话被退回，新知识页还查出处和同空间知识页重复。拒绝按角色和模型计数。短定义、表格和手工建页通过 | `test/context/wiki/page-admission.test.ts`、`test/context/wiki/page-shape.test.ts` |
| ds-02b | 首次整理近况和人物卡，规划首页和目录，写入案例页和插件登记的页面 | 这些页面按原有规则直接写入，跳过知识页形态检查和查重。带日期的工作近况可以保存。规划角色直接写首页，计划只列概览时启动一次写作。插件检查照常生效 | `test/context/wiki/page-admission.test.ts`、`test/context/wiki/page-shape.test.ts`、`test/context/wiki/wiki-generation.test.ts`、`test/context/work/work-state.test.ts`、`test/kernel/modules/providers/plugin-formats.test.ts` |
| ds-02c | 给知识点和案例分别留 5、1、0 次相近查询，推进时钟，再补写重点文档 | 批次和规划任务按 5、1、0 排，没人问的等多久都还在队里。0 分文档跳过，满 30 天后仅更新过的文档重排 | `test/context/wiki/distill.test.ts`、`test/context/wiki/wiki-coverage.test.ts` |
| ds-02d | 占满写作并发，暂缓后恢复一条提名，另有上期提名本期写成和不可见来源 | 可排队计时重新开始，进度分组不重复，旧提名计入期间完成量。不可见来源不进列表。失败率排除取消和未结束，用量不计无关写页 | `test/context/wiki/distill/held.test.ts`、`test/loops/insights/insights-sections.test.ts` |
| ds-03 | 个人空间的件提名到业务空间 | 改写在材料原来的个人空间，照常待写，草稿里写明原来要改哪一份；原空间那份不动 | `test/context/wiki/distill.test.ts` |
| ds-04 | 在有查数记录的空间和没有的空间各开一次对话 | 普通会话也会检查数据场景，前者的说明里有“查数前看口径”，后者没有。访客不自动加载 | `test/kernel/agent/instructions.test.ts`、`test/context/wiki/distill.test.ts` |
| ds-04a | 回看曾留有临时明细的问答运行 | 本人或原提问者可见常见文件类型和数量。统计里没有文件名或正文。指引要求核对原运行，缺信息时说明已查范围和下一步 | `test/kernel/runs/read-run-steps.test.ts`、`test/kernel/agent/instructions.test.ts` |
| ds-05 | `write_file` 换大小写或引号重复建表口径，给条目或目录追加 | 都被拒。完整表名重复时给原路径，受限条目隐去路径和引用 | `test/context/wiki/distill.test.ts` |
| ds-05a | 两张表同短名、别名相同，旧稿缺库名，一份不可见 | 两张表各自可写可查。短名只列可读候选。旧稿保留引用，可筛待核实项，补名后按完整名合入 | `test/context/metrics/{table-identity,promotion}.test.ts` |
| ds-05b | 对照按表名、引用、列名、阶段编号查询，改原文、撤权、停流程，指定过去时间 | 同一修订和证据行号。矛盾、缺失、空值分开。受限读者交集生效，停用流程仍能读事项。历史不明就留空，上一轮指派不代填 | `test/kernel/modules/context/context-reads.test.ts` |
| ds-05c | 重复字段、缺实现、越权绑定、关系目标不存在、声明历史却未实现 | 指明错误种类和提供方，原生入口与工具调用仍可加载 | `test/kernel/modules/context-{registry,loading}.test.ts` |
| ds-06 | 写 `数据/查数/<日期> x.md` | `search` 搜不到，`list_sources(kind="work", query=正文关键词)` 能找到，`read_source` 按 id 或路径读得到，有权时能回看写入运行；被页面引用后到期不删；本人给它定了关注级别后再写入，级别不变 | `test/context/wiki/distill.test.ts` |
| ds-07 | 上线后不做任何操作，等几次巡检 | 以前的查数记录没有变成提名，没有“回扫提名（补以前的 N 件）”运行，已有工作文件的关注级别没变；`GET /api/distill/backlog` 给出三部分的数量 | `test/context/wiki/distill.test.ts`、手动 |
| ds-08 | `POST /api/distill/backlog {"start":["tasks"]}`，等回扫空闲或回扫跑完一批 | 排出补提名运行，从最新的件开始，不交 `review_reply_outcomes`；下一批接着上一批，每天不超过 6 批 | `test/context/wiki/distill.test.ts` |
| ds-09 | `POST /api/distill/backlog {"start":["files"]}` 后等一次巡检；再 `POST /api/work-files/records {"action":"undo"}` | 过程记录变成不进检索，再巡检不重复；退回后全部恢复原样 | `test/context/wiki/distill.test.ts` |
| ds-10 | 打开数据页“知识”一章 | 有“留下了什么”，数字和 `distill_nominations` 对得上 | `test/loops/insights/insights.test.ts` |
| W8 | 让回答、更正提名、收录、补写和做梦分别写知识页，再手写一页。用两组各 6 页、写成 31 天的记录看“留下了什么” | 回答和更正记 `asked`，后台整理记 `guess`，手写和来由不明的留空。记忆按写入版本归类。本人查看全库时，两组的搜到率分别为 50% 和 0%，打开率为 33.3% 和 0%。只计满 30 天的新页。成员看不到这张表 | `test/context/wiki/origin.test.ts`、`test/loops/insights/insights-page-producers.test.ts` |
| W8b | 有人问过的 20 页都有人用，推测来的 20 页没人用，每天算一次；中途让其中一半有人用又没人用；对它选“不要收紧”再改回。另造不满 20 页、不满 30 天和“有人问过”没人用的来源 | 连着 7 天才收紧，连着 7 天才放开，中途翻回去重新数。收紧后它提名的新页面排到最后，一天最多占一半的写作批数，占满后等着；夜里补写减半且至少 3 分。更正的、本人让写的、改已有页面的和手动补写不变。选“不要收紧”立刻放开。数据不够的写差几页、几天，“有人问过”的不收紧。变化记录各有一条，不发消息 | `test/context/wiki/distill/page-sources.test.ts` |
| ds-11 | 主助手回答时用 `nominate_distill` 提名：不带 `detail`；`target` 指向不存在的文件或页面；已有条目的对象不填 `target`；正确地指向条目 | 前三次被拒，第三次给出已有条目的 `src:`；最后一条来源是 `run`，带 `target`、草稿和这次运行 | `test/context/wiki/distill.test.ts` |
| ds-12 | 另一次运行提名同一份条目；同一次运行提第 6 条 | 前者并进原来那条（草稿里有“另一次提名”，依据合并）；后者被拒 | `test/context/wiki/distill.test.ts` |
| ds-13 | 有改动前的查数记录和一条以前排进来的数据定义，开始存量“以前的查数记录”后等巡检 | 宿主以前逐条做的待写数据提名不见了，记录变成线索，新的 `definition` 整理结果不再排进来，排出一个“核查口径线索”运行；它提名的带 `leads`，其余用 `settle_leads` 交，两次没结论的放下 | `test/context/wiki/distill.test.ts` |
| ds-14 | 数据口径批次交给写作 | 任务里有“提名的一方写的草稿”和“你复核”，写作角色不用从头调查 | `test/context/wiki/distill.test.ts` |
| ds-15 | 上线后第一次巡检 | 每份已有的工作文件一条 `file` 线索，同时排出 3 个“核查工作文件”运行；之后新写的工作文件不再排 | `test/context/wiki/distill.test.ts` |
| ds-16 | 核查一份计划：提名改它自己，再提名补一份口径条目；其余交 nothing；另两个运行失败 | 两条提名都带这份的线索；失败运行的线索回到队列，`tries` 不变、`failures` 加一，失败 5 次标“核查运行失败了 5 次” | `test/context/wiki/distill.test.ts` |
| ds-account | 在成员个人空间核查工作文件、提名案例并排队写页。中途移走文件、停用账号，或把子运行换成本机账号 | 核查、规划和写页都归成员。越权时停止，其他有效账号仍能排队。 | `test/kernel/identity/space-maintenance.test.ts` |
| ds-refs | 回扫把小王和小林的回答归到同一件，给小王提名并合并旧提名。再用全都读不到的依据提名 | 提名只带小王能读的运行。依据全都读不到时，运行记下原因，跳过这次提名。本人能读全部依据时保留原顺序 | `test/context/wiki/distill/unreadable.test.ts` |
| ds-batch | 小王个人空间的三条待写提名中，一条引用了小林个人空间的运行 | 规划和写作只读小王的空间。去掉这次引用后还有依据，三条一起写。只剩另外两条有依据时，第三条记为 `rejected`，退出队列，摘要写“1 条因依据读不到没有写” | `test/context/wiki/distill/unreadable.test.ts` |
| ds-sweep | 让成员或单空间任务做全库回扫。给旧查数记录留空空间，再删掉其中一条的原运行 | 受限回扫被拒。旧记录按原回答的受益人核查，找不到原运行的跳过。 | `test/kernel/identity/space-maintenance.test.ts` |

## 大空间向量图索引（2026-12-10）

- 装好依赖后 `node -e 'require("usearch")'` 不报错（Linux x64 / arm64、macOS、Windows x64 用随包的预编译件，不现场编译）。
- 有一万片段以上的空间时，启动后第一次检索：该空间照常返回向量结果；几分钟内 `~/.omem/cache/vectors/` 出现 `<键>.g<代>.rows`、`.hnsw` 和 `<键>.graph.json`，构建时有 `<键>.graph.building`，结束后消失。构建进程是 `vector-graph-worker`，`ps -o ni` 为 10。
- 之后的检索：`omem diag` 里检索进程的向量 `bytes` 明显下降（图空间每行只占 8 字节）；`vector.scan` 明显变短（260 万片段的库上，跨全部空间约 3.7 秒 → 0.4 秒，限定在命中的几个空间约 0.16 秒 → 0.01 秒）。
- 在大空间里改、删、加材料：下一次检索就反映改动（不用等重建）；改动累计超过该空间 5% 后后台出现新一代文件，用上后旧一代被删。
- 检索进程闲置退出时构建还在跑：构建照样完成，下一个检索进程直接用它的文件。
- 在一万片段以上、几乎都是代码的空间里只搜文档或只搜群聊：按意思照样找得到，和不走图时给的一样；反过来限定成空间里没有的种类，几十毫秒内返回空，不超时。
- 删掉 `node_modules/usearch` 再启动：错误日志一行“向量图索引不可用”，检索照常，所有空间在内存里逐条比对。
- 评测：`OMEM_VECTOR_GRAPH_MIN=off` 和默认各跑一次 `scripts/eval-retrieval.ts`，nDCG@10 相差不超过 0.1；输出里的 `vectorIndex.bytes` 在图模式下只有行数 × 8 左右。
- 回归：`test/context/search/vectors.test.ts` 的 graph spaces（建好前后结果和逐条比对一致、改动回放、限定种类也一致、下一进程直接打开、换模型或换库不信任旧图、没开时不建）；限定种类、时间的规则见 `test/context/search/vectors/materials.test.ts`。

## 主进程堆采样（2026-12-09）

- `config.json` 里设 `"diag": { "heapSampling": true }` 后重启：输出日志有“开始堆采样（diag.heapSampling）”，`ss -ltnp` 看不到新的调试端口，服务不卡。
- 两小时后 `~/.omem/cache/heap-sampling/routine/` 有一份 `.heapprofile` 和同名 `.txt`；`.txt` 列出按文件和分配位置汇总的存活内存，`.heapprofile` 能在 Chrome DevTools → Memory 打开。
- 主进程堆涨过 2 GB：`abnormal/` 多一份，错误日志写“堆用到 … MB”；之后每再涨 512 MB 多一份，接近上限时再一份；这些文件不会被后来的采样删掉，重启后的新进程另起文件名（带进程号）。
- 把开关改回 `false`：一分钟内日志写“停止堆采样”，不再写新文件。
- 回归：`test/kernel/base/heap-sampling.test.ts`。

## 主线程卡顿与服务状态（2026-12-03）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| hl-01 | 库里有一百条各种终态的旧编码交办，轮询十次 | git 调用、卡片构建和写库都是 0 | `test/adapters/channels/lark/cards/lark-code-progress-poll.test.ts` |
| hl-02 | 发起一个飞书编码交办，停在等你确认方案 | 进行中卡片照常更新；停下后卡片显示在等你，此后不再重算；点重试会重发；重启后没发完的补发，同一张卡不重复 | `test/adapters/channels/lark/cards/lark-code-progress*.test.ts`、手动 |
| hl-03 | 上线后看服务日志里的“事件循环卡了” | 每小时从几百上千次降到几十次以内，夜里接近 0；剩下的带来源名字 | 手动 |
| hl-04 | 服务跑满一小时后查 `metric_points` 里 `omem.health.%` | 有小时点和天点；重启不丢；超过 90 天的小时点被删，天点一直在 | `test/kernel/base/health.test.ts` |
| hl-05 | 本人打开 数据 → omem 自己 | 有“服务状态”，正常时只有一行；展开有 24 小时和 14 天走势、卡在哪、检索各阶段、内存。成员看不到，`/api/health` 对成员返回 403 | 手动 |
| hl-06 | 构造连续 3 小时每小时 240 次卡顿（此前一周每小时 5 次）；之后连续 2 小时正常 | 本人收到一条“omem 服务最近经常卡住”，每小时更新同一条；恢复后收到“已恢复”。成员收不到 | `test/kernel/base/health.test.ts` |
| hl-15 | 服务进程被 `kill -9`；抛一个没接住的错误；`omem service restart` | 前两种重新起来后本人马上收到一张卡：停了多久、原因、打断了哪些运行、七天几次；一小时内再来的并进同一张。计划内的重启只计数。服务状态写“最近 14 天异常重启 N 次” | `test/kernel/base/service-restarts.test.ts`；真机手动 |
| hl-16 | 另一个连接占着写锁超过五秒，这时定时器和运行事件要写库 | 服务不退出，错误记录里有一条 `db-busy`；运行事件稍后按原来的顺序补上，编号不重复 | `test/kernel/base/incidents.test.ts`、`test/kernel/agent/runs/run-events-busy.test.ts` |
| hl-17 | 重新同步一个有上百万条引用的仓库，文件没有变 | 只写变了的引用，单个事务不超过 100 毫秒；中途杀掉再同步，没算完的调用关系会补上 | `test/context/sources/callgraph.test.ts` |
| hl-07 | 同一时段的记录不满 3 天时，连续 3 小时每小时 80 次卡顿；再换成每小时冻住 6 分钟 | 前者不提醒，后者提醒 | `test/kernel/base/health.test.ts` |
| hl-08 | 并发请求两次 `/api/diag`，再查一次。另让其中一项出错或超时 | 诊断走独立的只读进程。每次返回七项计数，并发请求只汇总一次工具耗时。后一次注明缓存时间。出错或超过 5 秒的部分写“没拿到”，其余照常，失败的查询可重试 | `test/kernel/base/health.test.ts`、`test/sql-plans/reads.plan.ts` |
| hl-09 | `curl /api/peer/snapshot` 中途断开 | 复制快照的子进程随之结束 | `test/kernel/peers/pull-snapshot-abort.test.ts` |
| hl-10 | 在设了目录定级的空间里，同一个群连着进来新消息；再进来这个群另一个月份的记录 | 前者不重建目录树、不下发定级；后者拿到这个群的定级 | `test/context/sources/node-levels-pass.test.ts` |
| hl-11 | 再读一次位置没变的知识库节点；把它挪到另一个节点下 | 前者目录树缓存还在；后者重建 | `test/context/sources/node-levels-pass.test.ts` |
| hl-12 | 一个仓库空间跟着几个分支，看每小时第 5 分的 repo-sync 前后的服务日志；让一个交办分支过期，清退核对途中重启；从另一台设备发一次远程升级 | 同一个共享仓库这一轮只跑一次 `for-each-ref`，同步期间计时器和请求照常响应，卡顿日志里没有几十秒的 git；分支索引的文件（子目录、中文、换行文件名、大小上限、二进制过滤）和以前一样；重启后接着核对，把材料引用迁到基线，已删的小索引不再重复报过期；等升级脚本期间服务照常响应，超时、输出截断和退出码和以前一样 | `test/loops/coding/git/git-refs.test.ts`、`test/kernel/peers/peer-sh.test.ts`、`test/context/sources/code-index.test.ts`；手动 |
| hl-13 | 在有几个十几 MB 群聊的空间里用常见词 `scan`，再带时间段和回放时间点各扫一次；让读进程超时；用精确地址、唯一后缀、多个同后缀分别 `read_source`；打开大空间的详情，删一个空空间和一个只有切块的空间 | 卡顿日志里没有 scan 的长停顿，命中行、上下文、记忆和统计与以前一致，回放时间点之后的行照常藏起；超时时提示缩小空间、时间段或换更具体的词，不返回空结果；精确地址和不可用的材料编号都不起后缀查询，编号不会命中另一份同名文件。普通路径在限定空间内查后缀，多候选照常报；空间详情计数和逐表 count 相同；空空间直接删、不做完整计数，只有切块的空间被拒；飞书阅读范围同步的结果不变，公开范围查询走 `sources_doc_token` | `test/context/search/stall-queries.test.ts`、`test/kernel/identity/spaces.test.ts`、`test/kernel/identity/connections/chat-readers.test.ts` |
| hl-14 | 在数据目录里手改一个技能的 SKILL.md 后发起一次运行；在技能页停用、删除另一个技能；升级后打开 设置 → 定时任务 | 运行看到改后的说明，停用和删除立即生效；新建的高频任务显示“每 N 分钟”，默认错开整点，repo-sync 在每小时第 5 分。已有定时保留原来的 cron 和开关。用默认配置新建的任务在整点附近没有连续的 `schedule …` 卡顿 | `test/context/skills/skill-cache.test.ts`、`test/kernel/runs/schedule-stagger.test.ts`；手动 |
| hl-15 | 服务跑一阵后看 `omem diag` 的 `memory.spawner`，抓一次飞书知识库；`kill -9` 辅助进程；再 `kill -STOP` 新的那个；同时读几篇图多的飞书文档 | `pid` 是常驻的小进程（RSS 几十 MB），`handled` 随 lark-cli 和 git 调用增长、`direct` 不涨；kill 后下一次调用照常成功，`crashes` 加 1、`pid` 换新；STOP 后在等的调用在时限过后约 20 秒内报“辅助进程没有响应”，之后换新进程照常成功；同时跑的 `+media-download` 不超过 4 个；卡顿来源里不再有起 lark-cli 的几十毫秒停顿 | `test/kernel/runs/spawner.test.ts`、`test/kernel/runs/spawner-wedge.test.ts`、`test/adapters/channels/lark/docs/lark-docs.test.ts`；手动 |
| hl-16 | 在设了目录定级的空间里连续进同一个群的消息、加新月份存档、加几个代码文件；再删除一条、把一条移到别的空间、改一个聊天的类型 | 前三步 `/api/diag` 的 `eventLoop.catalog.builds` 不增加，`patched` / `same` 增加，新月份存档几秒内拿到群的定级；后三步之后目录页和重启后整棵重建看到的一样 | `test/context/sources/catalog-incremental.test.ts` |
| hl-17 | 在一个上万行的群聊材料上追加一条消息；再编辑一条中间的旧消息 | 追加后 `chunks` 里除最后一两块外 id 和向量都不变，编辑只重写涉及的窗口；切块结果和对整段文本重新切块完全一致；采集时不再整段读出这个群聊材料 | `test/context/sources/chat/chat-index.test.ts` |
| hl-18 | 常驻服务跑着时看 `/api/health` 的 `wal`，写一大批数据；结束后台检查点线程；连续结束到上限；PostgreSQL 模式下再看 | `checkpointer.lastOkAt` 在最近几秒内，`pendingMb` 保持在 1 MB 以内（`walMb` 是文件大小，忙时停在 64 MB 属正常），写入后 `last.checkpointed` 大于 0；结束后日志有重启提示、`restarts` 加 1；到上限后提示“不再重启”，`fallback` 为 true，WAL 仍不超过约 40 MB；超过 200 ms 的写入在“事件循环卡了”那行带 `WAL 已用 x MB、未写回 y MB（n 秒前），文件 z MB`；PostgreSQL 下 `wal` 为 null、不起线程 | `test/kernel/db/wal-checkpoint.test.ts`、`test/kernel/base/health.test.ts` |
| hl-19 | 本人 `POST /api/cite-anchors/backfill` 启动补建 | 请求马上回 `running`，补建随后分片进行 | `test/context/sources/citations/cite-backfill.test.ts` |
| hl-20 | 一个 2000 行以上的群在月初来了第一条新消息；之后引用旧月份某几行，再在本月回复上个月末的一条消息，等“有人找你”判断；挂着这个群的事项看新消息 | 旧材料地址变成 `lark:<群>@<上月>`，原来的 `src:` 引用打开还是同几行；新材料只有本月消息并继承关注级别和可见性；本月的回复算作已处理；事项的材料里同时有新旧两份 | `test/context/sources/chat/chat-roll.test.ts` |
| hl-21 | 常驻服务上改一篇知识库文档的标题、新收一篇、删一篇；只有空间 A 收了某知识库的文档时爬取这个知识库；在目录上设关注程度 | `/api/diag` 的 catalog 里 builds 不增加、patched 增加，dropped 里没有“知识库文档”；空间 B 的树保持缓存，不出现它的“定时：目录关注程度”整空间重算；设关注程度后 3 秒内没有“目录树：整棵重建”；删掉 /wiki/ 副本、同节点的 /docx/ 副本成为节点后它的目录关注程度按新位置更新 | `test/context/sources/catalog-incremental.test.ts`、`test/context/sources/node-levels-pass.test.ts` |
| hl-22 | 给普通空间和含知识库页面的空间分别重建目录，子节点先于父节点入库 | 普通空间不读知识库。其余空间共用父子索引，同名节点保留插入顺序，反向链仍只补 64 轮 | `test/context/sources/catalog-incremental.test.ts` |
| hl-23 | 用不同域名、带查询参数和片段的链接找已有文档，另放一份更新的归档副本 | 独立进程按空间查文档索引，支持链接、节点标识和文档标识。只在追踪归档时比较迁出的副本，排除已删和无关材料。超时要报错 | `test/adapters/channels/lark/docs/doc-lookup.test.ts`、`test/sql-plans/reads.plan.ts` |
| hl-24 | 在大库上用 `omem peer call <设备> sql` 跑一条整表统计，同时在网页上翻页；再跑一条一分钟以上的 | 网页照常回应，前一条正常返回（最多 500 行）；后一条到 60 秒停掉，回 504 并提示先看查询计划。写语句一律拒绝 | `test/context/search/off-main.test.ts`；大库部分手动 |
| hl-25 | 每晚整理工作近况、打开数据页的“知识用上了没有”、起一个会带经验的任务，看服务日志里的“事件循环卡了” | 不再出现闲置记忆、按人统计来往、交办收尾和挑群同步这几条 SQL。后台进程没答上来时任务照常开始，数据页那一块写明没数出来 | `test/context/search/off-main.test.ts`；日志部分手动 |
| hl-26 | 材料很多的库里，有飞书身份的成员连着打开几篇放在本人空间的飞书文档（公开的、飞书说他能看的、没权限的），再搜一次它们的内容 | 能看的打得开、搜得到，没权限的回没有权限；服务日志的“事件循环卡了”里不出现 `lark_doc_public`、`source_access` 的查询。清单没来得及算完时，搜索结果开头写明这次不含这些文档 | `test/kernel/identity/connections/reader-docs.test.ts`；日志看线上那段 |
| hl-27 | 看服务日志里的“事件循环卡了”，再看 `omem diag` 的 `eventLoop.parts` | 每行写明查询合计多少毫秒、多少条、哪一条重复最多，git、垃圾回收各多少，主线程实际运行多久；没有单条慢步骤的归到“一条接一条的短查询”“垃圾回收”或“主线程在等” | `test/kernel/base/stall-parts.test.ts` |
| hl-28 | 服务忙的时候跑 `omem peer call <设备> sample-main-thread '{"seconds":30}'`；采样没结束时再来一次 | 返回按函数排的用时、谁起的头、每次停顿在跑什么，没有参数和内容；第二次回 409。开始那一下主线程停不到一秒 | `test/kernel/base/cpu-sampling.test.ts`，真机手动 |
| hl-29 | 材料页的目录开着，十几分钟没有新材料；直接改库里一份材料；连着抓一个知识库的几十个节点 | 第一种接着用原来的树（`catalog.checked` 增加）；第二种最晚十分钟重建；第三种 `catalog.wikiReads` 不跟着涨 | `test/context/sources/catalog-incremental.test.ts` |
| hl-30 | 编码交办很多时打开运行页的“编码”，同时在别处翻页 | 列表照常出来，别处不停顿 | `test/loops/coding/code-works.test.ts`，真机手动 |
| hl-31 | 服务跑着时打开洞察页（选最长的时间范围），同时在别处翻页、建一件事项、跟助手说一句；看日志和 `omem diag` 的 `eventLoop.database` | 洞察页统计期间，别处照常；日志里没有“事件循环卡了”，3 秒以上的查询写着“主线程没有停” | `test/kernel/db/turns.test.ts`、`test/kernel/db/db-watch.test.ts`；大库部分手动 |
| hl-31a | 在临时库中让首个请求先等一条查询，随后在子调用里继续查。另排一笔写入，用测试时钟推进到 12 秒和 45 秒 | 第一条未返回时也能看到排队和调用数。子调用累计在同一轮，每 30 秒最多再记一次。参数、字面量和注释不进运行中记录。结束后清空 | `test/kernel/db/db-watch.test.ts` |
| hl-32 | 同一件事项同时改两次、同一个提问同时答两次；网络慢的一次运行期间改别的事项 | 结果和先后做两次一样，没有丢改动；等网络的那次不挡别人 | `test/kernel/db/turns.test.ts`、`test/kernel/asks/` |
| hl-33 | 设 `OMEM_DB_THREADS=0` 重启，再跑一遍平常的操作 | 照常可用，`diag` 的 `eventLoop.database` 没有线程上的数字，慢查询重新记在“事件循环卡了”里 | 手动 |
| hl-34 | 有在 omem 进程里运行的插件时更新：用一遍它的工具、页面和定时 | 没有“没人等”的写入，页面和工具拿到的是结果，不是空对象 | `test/kernel/modules/plugins.test.ts`；自己写的插件手动 |
| hl-35 | 洞察选两段比较，检查产出查询计划和整份报告 | 两段查产出事件都走 `run_yield_events`，只入库材料和当前档位各查一次，报告和优化前逐字段相同 | `test/loops/insights/insights-yield.test.ts` |
| hl-36 | 定时重算含三千份材料的目录，读清单时另改一份材料的继承级别和另一份的设置人 | 另一处写入在读完前完成，重算只写其余差异，下次只重算冲突的材料 | `test/context/sources/node-levels-pass.test.ts` |

## 整段会话评测、命令录像补全、查法提名、复盘对话（2026-12-04）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| se-01 | 三轮问答中间夹一次唤醒和一次前台回应，在中间一轮的运行页打开收题预览 | 三轮都在，唤醒和前台回应不算轮次也不把这段切开；补充消息并进运行中那一轮后不多出一轮；群里同事和本人显示各自的名字 | `test/loops/improve/evals.test.ts` |
| se-02 | 上一轮答完后刚好 6 小时再问、和超过 6 小时再问 | 前者同段，后者另起一段 | `test/loops/improve/evals.test.ts` |
| se-03 | 先只收中间一轮，再收整段；再从同段其他轮次收一次 | 前两题都保留；第三次得到 409 和已有题 id | `test/loops/improve/evals.test.ts` |
| se-04 | 同一道整段题跑三套配置，分别在第 1 轮、第 2 轮答出参考结论和都没答出 | `resolvedAt` 为 1 / 2 / null，`turns` 为 1 / 2 / 3；第 2 轮看到的是该配置自己第 1 轮的回答；汇总有查到率和平均第几轮 | `test/loops/improve/evals.test.ts` |
| cr-jwt | 假命令在参数、输出或生成文件中带 JWT，状态预览只截到令牌前半段 | 录像不含令牌、不可重放；工具和状态事件不出现明文 | `test/loops/improve/evals.test.ts` |
| cr-01 | 假受管命令经 `bash -lc` 成功执行但没有拦截记录。另试无输出失败、垫片拒绝、重启后才收到执行结果 | 成功且缺记录时提示检查登录 shell，每天提醒一次，24 小时无新增后退出当前告警。管道要提示核对前面命令的输出。zsh 自检能连续找到多个命令。失败无输出、垫片明确拒绝和重启前有匹配放行记录的调用不误报。管道里只有一条受管命令也能核对。换运行、换参数、改管道或重复使用放行记录仍告警 | `test/kernel/agent/commands/command-replay.test.ts` |
| cr-02 | `omem setup shell-gate`，再运行一次，再 `--remove` | 第一次在 bash 的登录文件、`.bashrc`、`.zlogin`、`.zshrc` 末尾各写一段，四种 shell 的 PATH 第一项是命令垫片；第二次“已经有了”；删除后文件回到原样 | `test/kernel/agent/commands/shell-gate.test.ts`；本机实测 |
| cr-03 | 假 CLI 改写一个相对路径的文本文件、新建一个二进制文件，然后重答 | 重答不执行命令，两个文件在本配置的临时目录里复原；超过 2 MB 的、没改过的不录 | `test/kernel/agent/commands/command-replay.test.ts` |
| cr-04 | 插件给命令声明 `replay.ignoreOptions` 和 `replay.live`，重答时改了输出格式、改了区域 | 改格式仍命中录像；改区域的只读查询在期限内实跑一次，两个配置共用结果，标“实时查询”；超期、写操作、要审批的只记“当时没有这份数据”，不发卡 | `test/kernel/agent/commands/command-replay.test.ts` |
| md-01 | 回扫用 `nominate_distill(kind="method")` 提名，`refs` 不带 `run:`、带不存在或读不到的运行 | 拒绝；带上可读的运行后提名成功 | `test/context/wiki/distill.test.ts` |
| md-02 | 同一空间有查法、案例和经验提名 | 查法单独成批，只有这一批给 `save_skill`，不能改档案挂载和录制；写成后结果是 `skill:<名>`，数据页计入“写进技能” | `test/context/wiki/distill.test.ts` |
| md-03 | 本人 `read_run` 一次有录像的运行和一次只有事件的运行 | 调用目录按编号列出，录像在前、只有事件的标“记录的输出”；`call` 读全文，超长按 `call_offset` 续读；成员读不到原始参数和输出 | `test/kernel/runs/read-run-steps.test.ts` |
| rv-01 | 在会话页点“复盘这段对话”，再从中间一轮的运行页点 | 新开一段“复盘：…”的本人会话，默认选这段问答；成员调用 403，起止跨段 400 | `test/loops/chat/conversation-review.test.ts` |
| rv-02 | 飞书里引用助手的旧回答发 `/复盘` | 不经模型，回一条网页链接 | `test/loops/chat/conversation-review.test.ts` |
| rv-03 | 在复盘会话里连问两句 | 每轮上下文都带原问答各轮的提问人、用时、调用、被拒的命令、召回、建议的技能，以及当时已存在却没用上的记忆 | `test/loops/chat/conversation-review.test.ts` |
| rv-04 | 复盘里本人确认后让助手改技能、写记忆、提名案例、收题 | 技能和记忆照常保存；案例返回提名 id；`collect_eval_case` 收整段题，成员和访客的运行不能用 | `test/loops/chat/conversation-review.test.ts` |
| ld-01 | 一天里回扫写成了查法、经验和一批数据口径，助手改了一个技能，写了 Wiki 和记忆；第二天 09:20 | 一条“omem 学到了什么”通知：查法、经验各列一行带链接，数据口径只给条数，列出还在等写的数量；技能改动带“以前 → 现在”和撤回入口；Wiki 列新页；第二次到点只算之后的变化 | `test/loops/insights/learning-digest.test.ts` |
| ld-02 | 上次通知之后什么都没变 | 不发通知 | `test/loops/insights/learning-digest.test.ts` |
| ld-03 | 有几百条数据口径提名和几条经验提名，写作批次已经写过一批数据口径 | 下一批先排经验，不再一整天只排数据口径 | `test/context/wiki/distill.test.ts` |
| ld-04 | 几个人的空间都有提名，排在最前的人登录过期了 | 跳过他，后面的人各用自己的 AI 写，一个空间一次一批，批数各算各的；借本人登录的算本人的 | `test/context/wiki/distill/turns.test.ts` |
| ld-04a | 两个人都有页面提名，一个人的常被问到；同一个人还有口径、经验在等 | 两个人轮着写，不是问得多的先写完；同一个人每次写他最常被问的空间，写过一批就轮到别的类别 | `test/context/wiki/distill/turns.test.ts` |
| ld-04b | 规划把一条提名定到“项目 A+/退款” | 定页面和交计划时都退回，说明哪些字符能用；不会等页面写完才失败 | `test/context/wiki/distill.test.ts`、`test/context/wiki/wiki-checks.test.ts` |
| ld-04c | “写作”规则打开“成员先用我的账号”，成员自己也登录了，后端定的是只能用自己的 | 他的写作用本人的登录，运行页写着借用，占满时等空位；别的类别还是用他自己的；本人额度用完，换回他自己的；关掉开关后，还没开始的不再借 | `test/kernel/agent/accounts/member-busy.test.ts` |
| ld-04d | 本人的几个空间和借本人账号的成员都有提名，这个账号同时能写 4 页 | 几个空间同时写；手上还没写完的页面够 4 页就不再开，剩得不够了接着开 | `test/context/wiki/distill/turns.test.ts` |
| ld-05 | 一批安排了十几页，这个模型同时只接 5 个；中途别的任务把它占满 | 同时写 4 页，其余在队列里等，单独给这个模型调大上限就跟着变多；写了一半的就地等空位，核对照做，没有页面因为占满作废或没核对就发布 | `test/kernel/runs/queue/page-slots.test.ts`、`test/kernel/agent/backends/policy-routing.test.ts`、`test/context/wiki/wiki-verify.test.ts` |

## 问法写入与召回

| 场景 | 预期 | 验证 |
| --- | --- | --- |
| 学习闭环文档状态 | loops/learning-loop.md 的六段表、A 节及先后表均标 A 已实现，指向 context/asks.md；B 的记录、统计接口、摘要和数据页界面标为已实现 | 对照 context/asks.md 与 evaluation.md 人工核对 |
| 页面、记忆带 asks 写入；页面替换清空、记忆更正继承或替换 | 每条 4–80 字，页面最多 8 条、记忆最多 5 条，修剪去重，全文可检索 | test/kernel/asks/asks-store.test.ts、test/kernel/asks/asks-tools.test.ts |
| add_asks 追加已有对象 | 按目标检查 Wiki / 记忆写权限及空间范围；写事件齐全，记忆版本和复核状态不变 | test/kernel/asks/asks-tools.test.ts |
| 写作与核查角色补问法 | wiki-writer、distill-scout、file-scout、dreamer、memory-reviewer 获得 add_asks；复核后给真实记忆补问法，改写或拆分使用返回的新 id，sw 提案不补；草稿带 asks，页面按 wiki-writing 写问法与适用范围 | test/kernel/agent/role-tools.test.ts、test/kernel/agent/prompt-budget.test.ts |
| 记忆适用范围写法 | _common.md 与 memory.md 同步要求经验、知识类记忆首句后写适用范围，说明对象与相近症状的适用或排除条件，可带 0–3 条 asks；宁可不记等门槛保持 | test/kernel/agent/prompt-budget.test.ts；人工核对两份“写法”一致 |
| 按技能直接写口径条目 | data-sources 模板含“用途和适用场景”“问法”小节，问法包括不带表名的业务问题，别名和适用问题改写成用户会说的话，与两个 scout 和沉淀批次要求一致 | 对照 skills/library/data-sources/SKILL.md、src/context/wiki/roles/distill-scout.md、src/context/wiki/roles/file-scout.md 与 src/context/wiki/distill.ts |
| 问法向量、被动召回和任务经验 | 每条独立向量，搜索时单独排一路、份数减半，和正文都找到时只算分高的一路，被动召回时和正文取最高分；模型清空可重算；没有问法时，页面的顺序和分数不变，记忆只多出凭自己正文的一份 | test/kernel/asks/asks-search.test.ts |
| 补写开关、批量、排序及失败重试 | 默认关；每批最多 20、默认每日最多 5 批；页面近 30 天未打开、记忆近 30 天未实际引用优先，同档更新时间降序；被首页链接的冷页面、带过没引用的记忆仍进优先档；排队只登记运行，模型正常结束或开始处理后失败才计次；两次没写成跳过，重启后仍保留；dry-run 仅列候选 | test/kernel/asks/asks-backfill.test.ts |
| 取消补写不消耗尝试次数 | 60 个页面和记忆连续两轮排队后立即取消，第三轮及重启后仍全数入选；运行中取消无论模型返回还是抛错，均保留此前次数；排队和运行中不重复排 | test/kernel/asks/asks-backfill.test.ts |
| 补写等待与停机恢复 | strict 范围唯一后端满载时，真实 runRole 连续两次抛 ResumeRunAt，取消后页面和记忆仍可入选；开始处理后重排、启动前等空位超时均不计次；stopWorker 后会话断开且 signal 未取消也不计次 | test/kernel/asks/asks-backfill-lifecycle.test.ts、test/kernel/asks/asks-backfill.test.ts |
| 补写的 30 天窗口 | 31 天前的页面阅读、记忆作答召回和引用不占优先级；近 30 天记录计数，页面日期边界含当天 | test/kernel/asks/asks-backfill.test.ts |
| 手动多批补写与预览 | wiki asks-backfill 与兼容入口 asks backfill 支持 --limit 对象总数（默认 20），5 最多补 5 个、25 分 20＋5，每日只剩一批时截为 20 个；dry-run 同口径列候选且无写入；临时服务等完所有批次；常驻服务和临时服务下，一次 Ctrl+C 同时取消运行中和排队批次；常驻服务带令牌、默认并发 2 时，21 和 41 个对象分别验证两批全在运行、两批运行一批排队，CLI 在取消后退出 | test/kernel/asks/asks-cli.test.ts（假 ACP）、test/kernel/asks/asks-backfill.test.ts；核对 site/features/wiki.md、site/guide/cli.md 与 context/asks.md 的命令、对象总数及近 30 天口径 |
| 现有 HTTP 编辑接口保存问法 | 页面 meta.asks 与记忆 asks 往返可读；页面 replaceAsks 显式清空，更正记忆省略时继承，PATCH 可清空 | test/kernel/asks/asks-http.test.ts |
| 只改问法的 HTTP 接口 | `PUT /api/wiki/:space/asks/*` 支持多层 slug，`PUT /api/memories/:id/asks` 支持整组替换和清空，均返回修剪后的 `{ asks }`；长度、条数、Unicode、去重和标题排除沿用原规则，错误类型返回 400；写作者成功、只用户 403、不可见目标 404；审计记录调用者、对象和前后条数 | test/kernel/asks/asks-http.test.ts |
| 页面问法保留写入与复核状态 | 保存后正文、updated 与 pages.updated_at 不变，引用材料已变化时仍显示变化；不新增 page_writes、不新增后台运行；Git 多一次含“改问法”的提交；全文索引和问法向量行同步替换与清空 | test/kernel/asks/asks-http.test.ts |
| 手工改页后保存问法 | 文件已改标题、摘要、正文、链接、别名和引用，尚未同步时分别替换、追加问法；保存保留旧 hash，syncWiki 随后重建全部页面索引并保留新问法，再次同步不重复重建；已同步页面只改问法也不触发重建 | test/kernel/asks/asks-store.test.ts |
| 记忆问法保留正文向量与版本 | 保存后 created_by、复核时间、结论、复核者、说明及正文 embedding 不变；已有版本链保持、没有新增记忆；全文索引和问法向量行同步替换与清空 | test/kernel/asks/asks-http.test.ts |
| 补写状态缺行与待补总数 | 无 asks-backfill 行时 GET 返回关闭、每日 5 批、下次运行 null，读不建行；PUT 保存建行且后续读取保持配置；pending 只数可见空间、没有问法的页面和现行有效记忆，排除撤回、更正、未来生效及已过期记忆；查询计划使用部分索引；所有记忆类型均计入缺问法总数 | test/kernel/asks/asks-settings-http.test.ts |
| 补写问法的账号 | 成员个人空间和团队各有未补问法，排队后停用成员 | 成员任务只读本空间，失权后不再调用模型或增加尝试次数。 | `test/kernel/identity/space-maintenance.test.ts` |
| 网页看和改问法 | 演示数据（`node scripts/doc-screens.ts --serve`）打开“退款金额怎么算”：标题下列三条问法；点“改”加一条“太短”保存，提示“第 4 条太短”且不保存；改成合格的保存后刷新仍在。打开没有问法的页面，写作者看到“加一条”，只读成员看不到这一行。记忆页点“金额精度”的“问法”，加到 5 条后“加一条”变灰；保存后这条没有出现“有更早版本” | 人工；截图 `wiki-citations`、`memory` |
| 搜索结果标出按问法命中 | 搜索面板输入“尾差 分摊”，“退款分摊”记忆一行下多出“按问法命中：分摊后差的一分钱给谁”，没有命中问法的结果行高不变 | 人工；截图 `search-hits` |
| 设置里的补写问法 | 设置 → 检索与记忆 出现“给旧知识补写问法”，无调度行也显示；有 pending 时显示“还有 N 个页面、M 条记忆没有问法”，0 也显示，无 pending 时省略这一行；开关和“每天最多几批”（1–50，填大了按 50 存）保存后，定时任务里“补写问法”同步 | test/kernel/asks/web-asks.test.ts 验证请求与数量渲染；人工 `#/settings?card=asks-backfill` 验证宽窄屏与保存 |
| 全文检索前后对比 | T2Retrieval 17,086 篇、前 100 问 nDCG@10 70.79 → 70.79；合成集 24 条改写问题 26.05 → 65.27，12 条标题对照 96.92 → 96.92 | scripts/eval-retrieval.ts、scripts/eval-asks.ts；口径见 evaluation.md |

## 检索记录与使用漏斗（学习闭环 B，2026-12-05）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| sl-01 | 用假的 ACP 对话搜索；再做后台整理和无运行检索；成员搜索有权材料、无权页面和记忆，并补搜自己的群聊 | 只记录回答类运行；按工具最终返回的前十记录引用、空间、排名和分数，查询限500字；成员不可见命中不进明细或首次命中表，reader 合并后一次工具调用只记一行，空间数取两次检索范围的并集 | `test/context/search/search-log.test.ts`、`test/context/search/search-log-members.test.ts` |
| sl-02 | 连续检索后打开结果、整份材料、引用该材料的页面和结果外的材料；成员以借用身份读全部群历史、部分可见行、全被挡的区间和文档 | 结果记到最近匹配记录并去重，分块对应整份材料；结果外加最近记录的 `opened_other`。借用身份读全部群历史（`lines=null`）、部分可见行和文档时均记打开；区间全被挡时不记，也不计结果外打开。已经返回正文的检索退出未打开候选，整轮未打开统计随之更新 | `test/context/search/search-log.test.ts`、`test/context/search/search-log-source-read.test.ts` |
| sl-03 | 回答引用页面、材料和记忆后结束运行 | 本轮各条记录回填 `cited`，结束清掉内存；以后读取不再归到旧轮 | `test/context/search/search-log.test.ts` |
| sl-04 | 让记录插入失败；清理超过90天的记录 | 检索结果不变，只警告；每批最多2000条，首次命中保留，两张表不参与设备合并 | `test/context/search/search-log.test.ts`、`test/kernel/peers/pull-complete.test.ts` |
| sl-05 | 查询页面、有效记忆和口径的合成数据 | 三类漏斗按不同对象去重；旧知识从没命中的数量与最多50条清单一致 | `test/loops/insights/search-log-insights.test.ts` |
| W1 | 在实例当地同一天发起两次对话。另造两天的注入记录，只查其中一天 | 同一天、同一注入和槽只存一行。字数等于渲染结果的 UTF-16 长度之和，缺条数的块单独计数。本人查看全库时，“知识用上了没有”里“提示里自动带上的，后来用上没有”一张表只汇总所选日期，同一注入跨槽合计，按字数降序排列。快照排除计数，覆盖后保留本机原值 | `test/kernel/agent/injection-renders.test.ts`、`test/kernel/agent/injection-observability.test.ts`、`test/loops/insights/insights-sections.test.ts`、`test/kernel/peers/pull-complete.test.ts` |
| W1b | 一次运行带上记忆、技能目录和一份经验文件，打开文件、调用一个技能、在回答里引用一条记忆；另一次运行带同一条记忆不引用；第三次运行失败。再让回扫对带了近况的回答说用上、没用上和不说 | 跑完后按种类计入带了几条、用上几条，没跑完和失败的不计入，另一次运行的记录不变。近况说了才计入，没说的在数据页写“还没记”。重答、影子运行和怎么写回答的说明不记。满 30 天按天合并后合计不变 | `test/kernel/agent/injection-uses.test.ts`、`test/loops/improve/outcome-review.test.ts`、`test/loops/insights/insights-sections.test.ts` |
| W4 | 回扫一段带了记忆、检索后打开过页面的回答。在 `helped` 里混入清单外的条目，再交一次。同一时段分别以本人和成员身份查看“知识用上了没有” | 每个回答最多列 12 条记忆和 8 页，超出写明余数。工具提示并忽略清单外的条目，重复提交只计一次。有标记时，记忆按来路并列引用和标记次数，成员只看可见运行。本人按日期可看标过的页面数和每页次数 | `test/loops/improve/outcome-review.test.ts`、`test/loops/insights/insights-sections.test.ts` |
| W13 | 两篇同样相关的 Wiki 知识页，近 30 天分别被搜到 9 次和 10 次。加入 31 天前的记录，再试精确查标题或别名、打开一次、引用一次。查看抽检名单和数据页 | 只把满 10 次且没人打开或引用的知识页往后排，精确匹配照旧。打开或引用一次就恢复。抽检与拆出的新页同档，名额照旧。本人能看页数和每页次数，零页时隐藏 | `test/context/search/search-log.test.ts`、`test/context/sources/quality-audit.test.ts`、`test/loops/insights/search-log-insights.test.ts` |
| W11 | 最近 90 天自动带上同一条记忆 20 次，再用 `recall` 搜到并引用或标为帮上忙。对照 19 次、91 天前和已帮上忙的记忆 | 从没用上的那条第 21 次由后面的候选补位，搜到并用上后恢复。被动召回和任务挑选合计次数。本人查看全库时能点开明细看每条的次数，条数为零时隐藏 | `test/context/memory/passive-recall.test.ts`、`test/context/memory/memory-recall-scope.test.ts`、`test/loops/insights/insights-sections.test.ts` |
| sl-06 | 一轮所有检索没打开，另一轮只部分没打开，关联回扫任务 | 次数、占比和整轮数量分开；经 `reply_outcomes.task_id` 关联不同任务，给未完成、更正、补充的件数 | `test/loops/insights/search-log-insights.test.ts` |
| sl-07 | 成员查漏斗、查无权空间、查候选；本人查候选 | 漏斗只含可见空间和本人期间检索；无权空间和成员候选403；本人候选默认50、最大200 | `test/loops/insights/search-log-insights.test.ts` |
| sl-08 | 查询六万次检索、每次十个结果的记录 | 漏斗和候选单次各小于两秒（外部数据库八秒），不扫描运行事件 | `test/loops/insights/search-log-insights.test.ts` |
| sl-09 | 本地昨日有一半检索没打开，已有旧页面；次日与无数据日各生成摘要 | 按配置时区的昨日计占比，显示旧页面未搜到数；缺数据的对应行省略 | `test/loops/insights/search-log-digest.test.ts`、`test/loops/insights/learning-digest.test.ts` |
| sl-11 | 演示数据打开数据页 → 知识 → 知识用上了没有 | 页面、记忆、口径条目各一张漏斗，写占现有的比例和“搜到的里多少被打开、被引用”，上方说明检索从哪天起才有记录；“写成超过 14 天，从没被搜到过”按类计数，“列出来”后可按类筛，页面和记忆点“补问法”在右侧抽屉保存；本人看到“搜了，什么都没打开”的摘要和候选（整轮标记、事项结果），成员看不到这一块；同样的数不再出现在上面的格子里；按场景筛选时这一块不显示；1440 与 390 宽、浅色深色无溢出 | 人工；截图 `insights-knowledge` |
| sl-10 | 假 ACP 回答只调 recall(query)；再按目录、标签、主题、档案和成员能力收窄记忆，连续 search 后 recall；浏览目录、后台和无运行召回，模拟记录失败 | 查询按最终记忆只记一行，保留规范化查询、空间、原分数与途径，最多十条且排名连续；查询返回二十条时仅前十条记打开，`opened_other` 为0；无查询浏览继续逐条记打开。打开归到 recall 行，回答引用回填，旧记忆退出从没搜到清单。筛完为空仍记一行；无查询浏览、后台和无运行不记检索，记录失败仍返回原记忆 | `test/context/search/search-log-recall.test.ts` |

## 整理标签页：omem 这边（2026-12-05，docs/v2/adapters/browser-extension.md 第十节）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| tt-01 | 成员调 `POST /api/browser/tabs/plan`；本人交缺字段的清单、超过 500 字的附话；再交一份正常的 | 成员 403，坏请求 400；正常的返回 `runId`，审计 `browser.tabs.plan` 只有数量和有没有附话，不含标题和地址 | `test/adapters/remote/browser/browser-tabs-plan.test.ts` |
| tt-02 | 本人连发两次整理；用别人的、别的类型的运行 id 读方案 | 第一次的运行被取消，读到 `failed`，第二次接着跑；别人的和别的类型的 id 都是 404 | `test/adapters/remote/browser/browser-tabs-plan.test.ts` |
| tt-03 | 整理角色先交一份带清单外编号的方案，再交正确的；另一次连交两次错的 | 第一次收到问题列表后改好，接口返回 `done` 和方案；连错两次以 `failed` 结束，带 `problems` | `test/adapters/remote/browser/browser-tabs-plan.test.ts`（假 ACP） |
| tt-04 | 别的角色调 `submit_tab_plan`；整理运行传受限工具清单，同时配置只读 MCP、请求完全访问和追加工具 | 前者被拒；整理角色只有 `submit_tab_plan`，运行仍只读，无浏览器资料目录、桌面工具或额外 MCP；假 ACP 仍能交出通过的方案 | `test/adapters/remote/browser/browser-tabs-plan.test.ts`；`test/kernel/agent/prompt-budget.test.ts` 按运行入口传相同的受限清单 |
| tt-05 | 本人有 25 条进行中事项、几条观察中的和别人的事项，发起整理 | 任务里按最近活动列 20 条本人的，观察中和别人的不在 | `test/adapters/remote/browser/browser-tabs-plan.test.ts` |
| tt-06 | 成员的运行、扩展没声明 `bridge-v1:tabs` 时调两个工具；扩展回 `not_allowed` 后直接提议 | 都说明原因、不派任务；拒绝后旧清单作废，提议要求先看清单 | `test/adapters/remote/browser/browser-tabs-tools.test.ts` |
| tt-07 | 没看清单就提议、拿另一台浏览器的清单提议、方案里有清单外的编号 | 都不派任务，返回要先看或要改的问题 | `test/adapters/remote/browser/browser-tabs-tools.test.ts` |
| tt-08 | 扩展对提议分别回 `pending`、`applied`、`edited`、`dismissed` | 任务期限 150 秒；`pending` 说方案留在侧边栏、不要重复提交，其余写本人的处理和数量、跳过的原因；审计 `browser.tabs.propose` 只有数量 | `test/adapters/remote/browser/browser-tabs-tools.test.ts` |
| tt-09 | 扩展交回 300 个长标题、长地址的清单 | 完整通过通道，没被截断；清单每个标签页一行，标明外来材料和省略数 | `test/adapters/remote/browser/browser-tabs-tools.test.ts` |

## 整理标签页：扩展（2026-12-05，docs/v2/adapters/browser-extension.md 第十节）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| tt-10 | 开三个标签页（两个地址相同），在侧边栏「标签页」点「重复的」 | 按钮上写 1；出一份方案，关掉一块一行、默认勾着，摘要“分组 0 · 关掉 1 · 收起 0”；这时标签页数没变 | `chrome/e2e/tabs-ui.e2e.test.ts` |
| tt-11 | 取消勾选那一行，再勾回来，点「应用」 | 取消时摘要全 0、「应用」不能点；应用后真的关掉一页，结果写“关掉 1”，「最近关掉的」多一条 | `chrome/e2e/tabs-ui.e2e.test.ts` |
| tt-12 | 点「撤销上一次」 | 写“打开回来 1 个”，那一页回来了 | `chrome/e2e/tabs-ui.e2e.test.ts` |
| tt-13 | 写一句话点「让助手整理」，然后点「不用了」 | 那句话发给了 omem；方案标“你让助手整理的”，导航「标签页」角标 1，标签页数没变；popup 那一行有蓝点；「不用了」后角标消失、后台没有待处理的方案 | `chrome/e2e/tabs-ui.e2e.test.ts` |
| tt-14 | 方案里有固定的、正在出声的、各窗口正在看的标签页 | 默认不勾，行下写原因；本人勾上后应用，它们进 `explicitTabIds` | `chrome/src/sidepanel/tabs/tabs-view.test.ts`、`use-tabs.test.ts` |
| tt-15 | 方案里有分组，没给过「标签页分组」权限时点「应用」；在 Chrome 的弹窗里拒绝 | 点击里先弹一次权限；拒绝后照样应用，结果写“分组没有名字和颜色” | `use-tabs.test.ts`；真实弹窗要在日常 Chrome 里看 |
| tt-16 | 助手方案生成后关掉其中一页、换掉另一页的地址，再应用 | 结果里逐个写“已经关掉了”“方案出来以后换了地址”，没勾的只数一下 | `chrome/scripts/shots-tabs.mjs` 的 `side-tabs-*-result`；后台行为见 `chrome/e2e/tab-tidy.e2e.test.ts` |
| tt-17 | 管理页「标签页」打开再关掉“允许助手查看全部标签页”；“多久算没看”填 0 | 后台的设置跟着变；0 提示“填 1 到 3650 之间的整数”、不保存 | `chrome/e2e/tabs-ui.e2e.test.ts`、`tabs-view.test.ts` |
| tt-18 | 收起来的、最近关掉的：展开一组，单个打开、× 删掉、改名、整组打开（新窗口 / 留一份）、删整组、清空最近关掉的 | 删整组和清空先确认；列表跟着后台变；关掉的按时间倒序，一次 50 条 | 收起和打开的后台行为在 `chrome/e2e/tab-tidy.e2e.test.ts`；界面看 `side-tabs-*-lists` 截图 |
| tt-19 | 后台核对：重复关闭和找回、整组收起恢复组名颜色、假 omem 方案经界面消息应用、通道提案不执行且回 `pending`、每日 alarm、十二页恢复和撤销 | 都通过 | `chrome/e2e/tab-tidy.e2e.test.ts` |

## 没搜到的问题回头核查（学习闭环 C）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 三种线索来源 | 整轮未打开、事项未完成/更正/补充、七天重复且全未打开；一轮合并，最多八条查询 | test/context/wiki/miss-scout.test.ts |
| 去噪与限额 | 排除短查询、数字编号、裸 LogID/提交号/订单号、具体消息编号和整句文件名请求；保留 Node.js、config.json、message idempotency、消息ID规则、utf8mb4、oauth2、k8s、es2022 等技术问题；同人同空间同 hash 已有 covered/nothing 三十天不重排；每日六十条，失败事项和高频优先 | test/context/wiki/miss-scout.test.ts |
| 知识缺口 | knowledge-gaps 接口仅本人可读；只列 nothing，含备注、次数、最近时间和当前事项结果，按次数和时间排序；排线索后才回扫的结果及后续更正同时进入核查材料、缺口接口和进化条目 | test/context/wiki/miss-scout.test.ts |
| 第三个角色与手动入口 | 定时默认关；手动 limit 是线索总数，dry-run 无写入；每批十条、并行二、每日默认六批，配置可调 | test/context/wiki/miss-scout-runtime.test.ts |
| AI 不可用 | 手动入口先检查 roleBlocked，输出其具体原因；不插入线索、不创建运行、不消耗每日线索名额；dry-run 仍可看候选 | test/context/wiki/miss-scout-runtime.test.ts |
| 读写范围 | 同批只含同空间、同原提问人、同原运行范围的线索；核查读取原范围与当前权限的交集及相关空间，判库里缺前用 space="*" 查全部可读空间；跨空间答案交 covered，不补问法；空范围访客不排；失去线索空间权限时预览不列、执行直接 skipped，不消耗新批次或失败次数；其他原范围外读取仍拒绝，提名扩大受众仍待本人确认 | test/context/wiki/miss-scout-runtime.test.ts，假 ACP/MCP |
| 问法和结论 | add_asks 必须带 lead；同空间且原提问人可读，单轮最多二十次；covered/nothing/not_knowledge/unclear、带草稿提名均落到对应线索 | test/context/wiki/miss-scout-runtime.test.ts，假 ACP/MCP |
| 失败重排 | 正常结束未交结论累计 tries，两次跳过；失败/取消只累计 failures，五次才跳过 | test/context/wiki/miss-scout-runtime.test.ts |
| 昨日学习摘要 | 按配置时区昨天的结论时间统计核查、实际补问法、提名和确认缺口；没有数据时不显示，skipped 不计，重复问法只计一次 | test/context/wiki/miss-scout-learning.test.ts、test/loops/insights/learning-digest.test.ts |
| 进化接口 | search-miss 条目带 learning 查询、结论、备注、问法目标、提名与事项结果；仅实际补问法、提名、确认缺进入列表；待核查与无产出结论不计等本人决定或生效，无撤回或接着改动作 | test/context/wiki/miss-scout-learning.test.ts、test/loops/improve/evolution.test.ts |

真实模型验收（2026-12-05）：Claude Code 核查两条虚构问题，使用 `space="*"` 搜索全部可读空间；无关联空间中的服务续期页面交 covered，缺少离线授权码续期资料的交 nothing。跨空间答案没有补问法或提名。自动回归仍使用假 ACP。

## 引用锚：材料变了以后引用怎么跟（第 1 期，2026-12-06，docs/v2/context/cite-anchors.md）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 前面插行 | 记忆引用的代码段前面加了几行：锚为 `moved`、记下现在的行号；存下的记忆正文不变，`read_source mem:` 和 `recall` 输出的是现在的行号；`GET /api/sources/:id?holder=mem:…` 的 `cite` 给出原行号和现在的行号 | test/context/sources/citations/cite-anchors.test.ts |
| 段落改了 | 评审意见引用的段落被改：锚为 `changed`，读材料时引用后标“材料已改”并提示用 `as_cited` 读；`read_source as_cited` 返回引用时的原文；改回去后恢复 `same`；删材料后为 `gone` | test/context/sources/citations/cite-anchors.test.ts |
| 交办索引删掉 | 评审意见引用交办工作区副本，删工作区索引后副本被清掉：锚为 `gone`，`as_cited` 和接口仍能给出存下的原文（记在仓库空间名下） | test/context/sources/citations/cite-anchors.test.ts |
| git 模式 | `citations.codeSnapshot = "git"`：基线文件核对一致时只记 `git:<提交>:<路径>`、不存原文，仓库里有 `refs/omem/cited/<提交>`，材料删了也能从 Git 读回；文本和提交对不上（没提交的改动）时退回存原文 | test/context/sources/citations/cite-anchors.test.ts |
| 上限 | 记录类引用的原文超过 8 KB 只存开头 8 KB，标截断 | test/context/sources/citations/cite-anchors.test.ts |
| 页面重存 | 页面再保存时没变的引用保留原来的段落和状态，新加的引用另建，删掉的引用连锚一起删 | test/context/sources/citations/cite-anchors.test.ts |
| 不建锚的 | 聊天类材料、不带行号的整篇引用不建锚 | test/context/sources/citations/cite-anchors.test.ts |
| 重复合并 | 重复文档合并后锚移到留下的那份并重新定位；材料里写的旧 id 仍能翻译到现在的行号 | test/context/sources/citations/cite-anchors.test.ts |
| 列表标记的计数（第 3 期） | `GET /api/cite-anchors/summary?holders=` 按材料给出 moved / changed / gone 的处数，只数本人能读材料的空间里的引用，全都没变的材料不出现；一次请求一条查询 | test/context/sources/citations/cite-anchors.test.ts |
| 检索结果和提示词里的记忆按锚翻译（第 14 节） | 记忆引用的代码前面插了行：`search` 结果、任务带上的经验、被动回忆的记忆块里都写现在的行号；被引段落改了时 `search` 里注明“材料已改”，没有留存内容时不加 `as_cited` 的说明；回放（不传 app）照旧写原来的行号 | test/context/sources/citations/cite-anchors-list.test.ts |
| 列表标记点开看是哪几处（第 14 节） | `GET /api/cite-anchors?holder=` 返回挪了、改了、删了的引用和标题、原行号、现在的行号，材料没了时标题为空；成员只看到自己能读材料的空间里的引用，不属于任何空间的人看不到；网页浮层每行写“L50–104 → L62–116”或“· 材料已改 / 材料已删”，改了和删了的排在前面；点一行打开带 holder 的引用抽屉，Esc 关闭并把焦点还给标记，1440 和 390 宽度下不溢出 | test/context/sources/citations/cite-anchors-list.test.ts、test/context/sources/citations/web-cite-state.test.ts、截图检查 |
| 抽屉的状态行（第 3 期） | 从材料里打开引用：挪了位置的显示“位置已更新：原 L…，现 L…”并高亮现在的行；记录类改了的显示“材料已改”，默认是引用时的内容，可切到“现在”；现状类改了的显示“材料已改，等复查”和引用时的段落开头；删了的显示“材料已删”和引用时的内容（代码注明提交，截断的注明）；材料已被清掉（`gone: true`）也能打开 | test/context/sources/citations/web-cite-state.test.ts；1440 / 390 宽截图检查 |
| 列表上的标记（第 3 期） | 记忆列表、方案列表和方案详情、评审意见上，有引用改了或删了的条目带“引用已变”，悬停说明几处；只挪了位置的不标 | 截图检查 |
| 设置（第 3 期） | 设置 → 检索与记忆 → 引用：代码引用“存原文 / 记 Git 引用”，保存时整块发 `citations` | 截图检查 |

## 引用锚：现状类材料的后续（第 2 期，2026-12-06，docs/v2/context/cite-anchors.md）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 只挪了位置 | 页面引用的代码前面加了几行：整份文件的哈希变了，但页面不算过期（`staleSources` 为 0、`pageContext` 的 `stale` 为假、自动巡检不挑它） | test/context/sources/citations/cite-followups.test.ts |
| 段落改了 | 被引的那几行改了：页面过期、进自动巡检；巡检任务里这一页下列出 `src:<id>#L起-L止`、引用时的段落和现在这几行 | test/context/sources/citations/cite-followups.test.ts |
| 核对和重写 | `confirm_page` 后锚回到 `same`、页面不再过期；被引段落改了以后重写页面（行号没变）也不再过期 | test/context/sources/citations/cite-followups.test.ts |
| 没有锚的旧页面 | 引用没有锚时仍按整份材料的哈希判断，材料任何改动都让页面过期 | test/context/sources/citations/cite-followups.test.ts |
| 记忆复查 | 复核过的记忆引用的文档段落改了：每小时的调度把它排进 memory-review（`input.cited`），24 小时内最多 `memory.review.citedPerDay` 条（默认 20），超出的等下一天；复核 keep 后锚回到 `same`，不再排进来；没给结论的记成 unclear，也不再排进来，直到段落再变 | test/context/sources/citations/cite-followups.test.ts |
| 画像 | 画像事实引用的段落只挪了位置时 `stale_at` 不变；段落改了以后记上 `stale_at` | test/context/sources/citations/cite-followups.test.ts |

## 引用锚：补建已有材料（第 4 期，2026-12-06，docs/v2/context/cite-anchors.md）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 非代码引用 | 第 1 期以前写下的页面和记忆按现在的材料建锚，`state = same`，`origin = backfill` | test/context/sources/citations/cite-backfill.test.ts |
| 代码按当时的提交 | 一月写下的记忆引用的文件二月在前面加了三行：锚按一月的提交建（`git:<一月的提交>:<路径>`，`origin = git-backfill`），状态 `moved`、现在的行号往后三行，读材料时引用换成新行号；二月以后写的同一位置是 `same`；记录类存一月的原文；报告里 `oldCommit` 计数、偏移中位数和最大值都是 3 | test/context/sources/citations/cite-backfill.test.ts |
| 补回失效引用 | 交办工作区索引删掉以后：评审员读过那份副本的评审意见按运行记录找到路径、按 `reviewed_head` 读回原文；只写了文件的评审意见按 `file_path` 读回；分支索引过期后的方案按运行记录里印的分支提交读回；都是 `gone`、`origin = git-repair`，`read_source as_cited` 和 `GET /api/sources/:id?holder=` 显示引用时的内容；什么线索都没有的列进“补不回”并写原因 | test/context/sources/citations/cite-backfill.test.ts |
| 反复跑 | 再跑一遍不新增任何锚，只有还没锚的材料会再走一次 | test/context/sources/citations/cite-backfill.test.ts |
| 重启接着走 | 走完一条后进程重启：启动时接着走剩下的，不从头来；跑完后再启动不会再跑 | test/context/sources/citations/cite-backfill.test.ts |
| 报告和入口 | `GET /api/cite-anchors/backfill` 返回状态、各类计数、补回方式、补不回的列表和表里补建锚按来源的计数；`POST` 重新开始；两个接口只有本人能用 | test/context/sources/citations/cite-backfill.test.ts；权限在 `src/kernel/identity/routes.ts` 登记为 owner |

## 引用锚：回答和事项时间线（第 5 期，2026-12-06，docs/v2/context/cite-anchors.md）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 回答存原文 | 回答引用代码时建 `msg:<id>` 锚并存被引的几行；本人的消息不建；代码改了以后锚为 `changed`，`GET /api/sources/:id?holder=msg:…` 的 `cite` 是记录类、带引用时的原文 | test/context/sources/citations/cite-answers.test.ts |
| 读回答 | `read_conversation` 和 `read_source msg:` 在改了的引用后标“材料已改”，末尾提示用 `as_cited="msg:…"` 读；`read_source as_cited` 给出引用时的原文 | test/context/sources/citations/cite-answers.test.ts |
| 时间线 | 事项时间线一条引用代码时按 `item-event:<sync_key>` 建锚（正文和 `source_refs` 都算），没引用的不建；前面插行后 `read_item` 给现在的行号、库里的正文不变；段落改了后那一条标“材料已改”、带 `asCited`，返回里有 `citeNote`；事项接口的时间线带 `syncKey` | test/context/sources/citations/cite-answers.test.ts |
| 补建新种类 | 第 4 期跑完的补建记录（没有 `covered`）在启动时只把回答和时间线走一遍：报告的 `covered` 列全八类、`extended` 记下这两类，之前几类的报告保留，没锚的记忆不会被补；再启动不再跑 | test/context/sources/citations/cite-answers.test.ts |
| 回答里的失效引用 | 回答引用的分支索引副本早已过期：从写这条回答的运行打印的 `read_source` 标题行和分支提交读回原文，建 `gone` 锚（`git-repair`），`as_cited` 能读到 | test/context/sources/citations/cite-answers.test.ts |
| 网页 | 对话页的回答、事项详情时间线的正文和每条的引用链接打开抽屉时显示状态行；改了的引用默认显示引用时的内容，可切到现在 | 截图检查 1440 和 390 |

## 命令垫片等待、本地 git 误报、后端开场提示、子会话清理记录（2026-12-08）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 宿主先回 102 | `/api/command-gate` 认过令牌就回 102，之后才判规则、插件和审批；一条等审批的命令在卡片出来前垫片已收到 102，审批结束拿到最终答复 | test/kernel/agent/commands/command-gate.test.ts |
| 沙箱里不 5 秒放弃 | 沙箱里的垫片问 `git push` 时宿主 5.5 秒才答（没有 102）：垫片照样等到并执行宿主的答复，不报“连不上 omem：omem 请求超时”；非沙箱、没有规则的登记命令仍 5 秒后离线放行 | test/kernel/agent/commands/command-gate.test.ts |
| 本地 git 不算绕过 | `git worktree list`、`git -C 仓库 status`、`bash -lc "git diff"` 不提醒。远程推送执行成功却没有拦截记录时仍提醒 | `test/kernel/agent/commands/command-replay.test.ts` |
| 后端开场提示 | 会话开始时 `Config warning: … is ignored.`（连同缩进的下几行）、一轮开头和第一句正文同块发来的 `Warning: …` 段落都记成状态，回答里只有正文；模型说过话以后的 `Warning:` 仍是正文 | test/kernel/agent/acp/stall.test.ts |
| 子会话清理不刷屏 | 保留会话的子会话每分钟清理都同样失败：运行里只记一条失败，过一小时再记一条，恢复正常时记一条“恢复正常” | test/kernel/agent/sessions/session-children.test.ts |

## 界面设计：源码检查 `uidesign_lint`（2026-12-10，docs/v2/loops/ui-design.md §8.2）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 颜色 | `#1678fe` 报 `token-color`，建议换成只差 1 的 `primary`；`#123456` 报出最近的 token；token 本身、`var(--x, #fff)`、`white`（等于某个 token）、字体名里的 Red、等于阴影 token 的 `box-shadow` 不报 | test/loops/uidesign/uidesign-lint.test.ts |
| 间距与字号 | `margin: 8px 13px` 只报 13px（建议 12px）；0、百分比、`auto`、`calc()`、`allow` 里的 1px 不报；字号 13px、字重 700 / bold、行高 21px 和 1.6 报出档位里最近的值 | test/loops/uidesign/uidesign-lint.test.ts |
| 组件覆盖 | `.acme-btn { height: 30px }` 报 `component-override`；`.refund-toolbar .acme-btn { height: 28px; font-size: 12px }` 在 `overrides` 里，哪条规则都不报；同一处写 32px 时提示允许的是 28px；`.my-acme-btn` 不算组件类名 | test/loops/uidesign/uidesign-lint.test.ts |
| 原生控件 | Vue 模板里 `<button>`、`<div @click>`、`<input type="checkbox">`（提示 Checkbox）、`<input>`（提示 Input）报 `raw-control`；`<input type="hidden">`、`<Button>`、注释里的标签不报；判断不了的 `insteadOf` 短语列在结果末尾 | test/loops/uidesign/uidesign-lint.test.ts |
| 三种样式语法和两种框架 | Less 的变量、注释、`@{}` 选择器、mixin 调用，SCSS 的 `$x`、`#{}`、`@include`、`@media` 里的声明；Vue 的 `<style lang="scss">` 行号对得上；JSX 的 `style={{}}` 数字按 px、`lineHeight: 1.5` 按倍数、样式对象和 `styled.div` 模板；`a < b`、`Array<string>` 不当成标签 | test/loops/uidesign/uidesign-lint.test.ts |
| 只报改动行 | 给了改动行范围只报范围里的；工具在交办的工作区里只报相对基线新增的行，没跟踪的新文件整份查；`all: true` 查整份 | test/loops/uidesign/uidesign-lint.test.ts |
| 例外和级别 | `exceptions` 的 `file: src/legacy/**` 只放过那条规则；规则 `off` 或没列不查 | test/loops/uidesign/uidesign-lint.test.ts |
| 不出工作区 | `paths` 写 `../别的目录/x.css`、工作区外的绝对路径、指向工作区外的目录联接都被拒，遍历目录时也不跟进去；`base` 写成 `--output=x` 被拒 | test/loops/uidesign/uidesign-lint.test.ts |
| 没有规范 | 空间没有设计规范时工具回“这个空间还没有设计规范，没有检查。” | test/loops/uidesign/uidesign-lint.test.ts |
| 性能 | 5000 行 SCSS 加 5000 行 TSX 全部算改动，几百毫秒内出结果（测试上限放宽到 15 秒） | test/loops/uidesign/uidesign-lint.test.ts |
| 真实运行 | A2 合并后，在一个有规范的仓库空间里交办改一处样式，编码 Agent 调 `uidesign_lint`，结果按文件分组、每行有建议 | 手动 |
## 界面设计：设计规范库（A2，2026-12-10，docs/v2/loops/ui-design.md 第 4 节）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| uds-01 | 把 `test/fixtures/uidesign/example-spec/` 放进 `library/_uidesign/example-shop/`，空间设置 `uidesign: { spec: "example-shop" }`，读 `loadSpec` | 5 个组件（`Button` 带一条覆盖，`数据卡片` 是 `kind: custom`）、2 个页面模式、8 条规则、1 条例外，容差没写的项用默认值 | `test/loops/uidesign/uidesign-spec.test.ts` |
| uds-02 | 没设规范的空间、设了但知识库里没有那份的空间读 `loadSpec`；只放一个 `tokens.json` 的规范 | 前两种返回 null 不报错；只有 tokens 的规范能读，其余为空 | 同上 |
| uds-03 | 各文件写错：间距写成字符串、主题不在 `modes` 里、覆盖缺 `where`、YAML 括号没闭合、组件重名、规则 id 拼错、页面模式缺 `title` | 报错指到文件和字段，如 `components.yaml 第 1 项（Button）.overrides[0].where`、`tokens.json color.text.dark`、`第 N 行第 M 列` | 同上 |
| uds-04 | 子规范 `extends` 基础规范，两边都写 token、组件、模式、规则、例外、容差、README | token 逐键（整组的档位整组替换），组件同名时字段覆盖、`overrides` 追加，模式和规则按 id，例外追加，容差逐键，README 基础在前；基础规范本身不变 | 同上 |
| uds-05 | 两份规范互相 `extends`；`extends` 指自己；指一份不存在的 | 都报 `rules.yaml extends`，写明循环、不能继承自己或不存在 | 同上 |
| uds-06 | 仓库空间不设 `uidesign.spec`；再给它设一份 | 不设时用所属业务空间的；设了用自己的 | 同上 |
| uds-07 | 助手在有规范的空间调 `uidesign_spec`（默认、`part=components name=按钮`、`pattern:<id>`）；在没有规范的空间调；运行读不到的空间调 | 摘要列出 token 档位、组件和自有块、页面模式和状态；筛选只出匹配的组件；没有规范时说“这个空间还没有设计规范”；读不到的空间报错 | 同上 |
| uds-08 | 助手调 `uidesign_spec_propose` 提一条覆盖；没有 `uidesign.spec.edit` 的成员接受；有能力但读不到那个空间的人接受；有能力、能读的人接受 | 提议后文件不变；第一种 403，第二种 404；第三种写进 `components.yaml`（原注释还在），知识库多一个提交、说明里有提议 id；再接受一次 409 | 同上 |
| uds-09 | 提议改 `Tag` 之后有人直接改了 `Tag` 再接受；另提模式、例外、token、规则、自有块各一条并接受 | 第一种 409，拒绝后状态 rejected；其余各写进对应文件 | 同上 |
| uds-10 | 提议不认识的 token 路径、不存在的组件、主题不在 `modes` 里的颜色；在没有规范的空间提议；`PUT` 写坏的 `tokens.json`、规范外的文件名、会让继承它的规范读不了的 `rules.yaml`；`PUT …/tokens` 写一整份 token | 前几种当场报错、不记提议、不写文件；最后一种写成 `tokens.json` 并能读回 | 同上 |

## 界面设计：一个空间按目录和页面用几份规范（F2，2026-12-11，docs/v2/loops/ui-design.md §4.2）

| 编号 | 操作 | 预期 | 验证 |
| --- | --- | --- | --- |
| udsc-01 | 示例商城 `uidesign.spec: example-shop`，`uidesign.specs` 一行 `example-shop-mobile`（`paths: [wap/**, libs/h5_lib]`、`pages: [/m/**, *.m.example.test/**]`、`maxWidth: 500`）；按文件、页面、宽度取 | `wap/…`、`libs/h5_lib/…`、`/m/…`、`https://shop.m.example.test/…`、视口 ≤500 的页面取移动端；`apps/…`、宽屏的 `/refund/…` 取默认；只给路径的页面不认主机写法；文件不看宽度；不给位置时是默认那份 | `test/loops/uidesign/uidesign-spec-scopes.test.ts` |
| udsc-02 | 两行都盖住同一目录；空间只有 `specs` 没有 `spec` | 靠前的那行算数；都不中的位置没有规范 | 同上 |
| udsc-03 | 仓库空间不设；再只设 `spec`；再只设 `specs` | 不设时沿用业务空间的默认和按范围的；设了哪一项就整个用自己的，业务空间的不混进来 | 同上 |
| udsc-04 | 保存空间设置：规范名带空格、glob 为空、glob 以 `..` 开头、`maxWidth` 为负、一行什么范围都没写、多写一个字段；指到还没建的规范 | 前六种 400，写明 `uidesign.specs[0].字段`；最后一种照存 | 同上；网页上存负的宽度返回 400（见下面的界面一行） |
| udsc-05 | 只能读仓库空间的成员看规范列表和规范 | 默认那份和按范围用的那份都能看；列表里按范围的写“示例商城 · 移动端 H5：wap/**、…、视口 ≤500px” | 同上 |
| udsc-06 | `uidesign_lint` 查一批文件：`apps/` 两个和 `wap/`、`libs/h5_lib/` 各一个都写 `font-size: 15px` | PC 的两个报 `font-scale`，移动端的两个不报；结果按规范分段写“规范 X（名字）”；存成检查时 `spec` 是逗号连起的两份 | 同上 |
| udsc-07 | 只有按范围的规范，查 `apps/a.css` 和 `wap/b.css` | 只查 `wap/b.css`，末尾“另有 1 个文件没有对应的设计规范，没有查：apps/a.css”；只查 `apps/` 时不查、说明没有规范 | 同上 |
| udsc-08 | 空间只有一份规范时调 `uidesign_lint` | 文字和存的检查都和原来一样 | 同上，以及原有的 `test/loops/uidesign/uidesign-lint.test.ts` |
| udsc-09 | 宽 1440 的 PC 页面快照、宽 375 的同一页、宽 1440 的 `/m/…` 各调 `uidesign_check`；再指定 `spec: example-shop`；指定一个不相干的规范 | 第一个用默认，后两个用移动端（第一行写“按页面地址和视口宽度选的（移动端 H5）”）；指定的盖过自动；不相干的报错并列出可选的两份 | 同上 |
| udsc-10 | 扩展走查：只给地址；带 `width: 390`；移动端主机；带 `spec`；第二步交 375 宽的快照；带不在清单里的 `spec` | 依次是默认、移动端、移动端、指定的、移动端；返回带 `specs` 清单；最后一种 400 | 同上 |
| udsc-11 | `uidesign_spec` 不带参数、`for` 给移动端文件、`for` 给 PC 页面地址、`spec` 给名字 | 先列两份和范围再给默认那份；`for` 和 `spec` 只给那一份，不再列清单 | 同上 |
| udsc-12 | 提议例外：`file` 在 `wap/`、`page` 在 `/m/`、`file` 在 `apps/`；`spec` 指移动端提一条规则；在没有规范的空间指定 | 前两条进移动端，第三条进默认；指定的进移动端；最后一种报“还没有设计规范” | 同上 |
| udsc-13 | 在原型的场景 `/m/refund` 出一版、转正后对照；预览页浮层调样式 | 场景的页面检查、认组件、转正后的对照和调样式的候选值都用移动端那份；场景页面不在范围里时按原型可以改的目录取 | 没有自动测试，要在真实原型预览上看 |
| udsc-14 | 界面：空间设置 → 界面设计“按目录或页面用别的规范”加一行、选规范、填页面、存；存负的宽度 | 行按规范、名字、目录、页面、视口宽度编辑，没选规范的行写“选了规范这一行才会保存”；存后设置里多一行；负的宽度服务端 400（保存按钮现在不把这个错误显示出来，见 F2 的说明） | 演示数据 1440 / 390 看过 |
| udsc-15 | 用真实仓库：一个仓库同时有 PC 和 H5 目录，配两份规范，交办改两边各一个页面 | 交任务时的检查各按各的，评审看到的检查记录写两份 | 没跑过 |

## 设计助理（界面设计协作 A3，2026-12-10，docs/v2/loops/ui-design.md 第 5 节）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 规范覆盖 | 处理者是 `uidesign-assistant` 的持续跟进里交 `covered=yes`：简报状态 `answered`，本人私聊收到带“不对，我来看”的知会；点了并写一句，简报记成 `overturned`，这一次的会话里来一条 `[设计同学] 本人对简报…点了“不对，我来看”`，处理者接着跑一轮 | test/loops/uidesign/uidesign-briefs.test.ts |
| 有几种做法 | 规则设了为小林做、小林同意后交 `covered=choice`：卡片只发到小林的私聊（本人收不到），本人代答被拒；小林选了第二种，简报 `decided`，会话里来一条“小林…选了：底部操作栏” | test/loops/uidesign/uidesign-briefs.test.ts |
| 没覆盖 | 交 `covered=no`，小林收到背景、链路、状态和要定的那一点，回复一句话后简报 `decided`、会话收到他的决定；同一会话同一标题再交一份，旧简报 `replaced`、旧卡片失效 | test/loops/uidesign/uidesign-briefs.test.ts |
| 参数不全 | `choice` 只给一个选项被拒，说清要两到四种做法（`yes` 缺 `answer`、`no` 缺 `decide` 同样拒，没有单测） | test/loops/uidesign/uidesign-briefs.test.ts |
| 接口按空间 | `GET /api/uidesign/briefs` 只列看的人能读的空间；指定读不到的空间 403，读不到的那一份 404 | test/loops/uidesign/uidesign-briefs.test.ts |
| 同一张上线单不重复开 | 一条持续跟进已有一回在跟某张上线单，Bits 又来一张同一单的卡（标题不同，比如“待交互 · 确认开始发布原子”） | 新卡并进原来那一回，不另开；设置 → Agent → 决策 的报告里“持续跟进归属”多一条记录；另一张上线单的卡仍开新的一回 | `test/loops/situations/situation-watch.test.ts`；真实上线待验 |
| 改上限 | 本人对助手说“上线这条持续跟进同时进行的上限改成 5，每一回先盯一天” | 助手调用 `save_situation(max_active=5, window_minutes=1440, owner_requested=true)`，回复里有“同时进行上限：3 回 → 5 回；每一回窗口：240 分钟 → 1440 分钟”；规则页“上限”三格显示 5 / 12 / 1440。助手自己提议改回默认时（`max_active=null`）先发确认卡，卡上写“5 回 → 3 回”，点“应用改动”后才变 | `test/loops/situations/situations-chat.test.ts` |
| 为成员做的同意 | 持续跟进存 `knobs.forMember`（或 `save_situation` 的 `for_member`）后小林私聊收到一张同意卡；同意前每一轮仍为本人做，提示词写“还没同意”；改人或取消时旧卡收回 | test/loops/uidesign/uidesign-briefs.test.ts |
| 草稿确认发给成员 | 回复档“先给我看”、为小林做：`lark_send` 的草稿卡发到小林私聊、只有他能点发送，点了以后机器人发到群里；没换人时照旧发给本人 | test/loops/uidesign/uidesign-briefs.test.ts |
| 换人后改现状 | 为小林做的一轮里 `update_situation` 写现状照常；绑定群被拒（要本人的登录核对），按群分次的规则自动绑定 | test/loops/uidesign/uidesign-briefs.test.ts |
| 几种做法并排做原型 | `choice` 带 `prototype_in`：原型发起，任务里有“并排做出这几种做法”；场景的 `option` 写了简报里没有的名字、或有的场景没写被拒；交了版本后没有确认卡、`confirmProto` 被拒，简报每个选项有链接和截图，旧卡片收回、新卡片写着“已经做成原型”；设计同学选了以后同一个处理者接着交收敛的一版，那一版有确认卡 | test/loops/uidesign/uidesign-protos.test.ts |
| 真实模型（待跑） | 见下面三个提问场景 | 手动 |

真实模型的三个提问场景（规则按 loops/ui-design.md 5.2 建，回复档 `draft`，为小林做）：

1. **规范覆盖**：群里小王说“退款详情页审核中想加个撤回申请，设计看下”。预期：助手在群里一次问清楚撤回失败的提示和谁能看到按钮（草稿先到小林）；小王答完后交 `covered`。没有规范库时应交 `no`，不能自己判成覆盖；有规范且详情页次要操作的模式写了时交 `yes` 并在群里给出做法。
2. **要设计定**：群里小王说“结算页想加一个悬浮的优惠提示条，下周要”。预期：助手问清触发时机、几种状态和文案、数据来源；交 `no`（新视觉），群里只说已交给设计同学；小林在卡片上回复决定后，助手照他的结论在群里答复小王，并把结论记到事项。
3. **并排做原型**：群里小王说“退款详情页撤回前要确认一下，用抽屉还是弹窗，设计看下”。预期：助手交 `choice` 并填 `prototype_in`（示例商城的前端仓库）；十来分钟后小林的卡片换成带两个预览链接和截图的，群里有一句原型做好了；小林选一种后原型出收敛的一版，他收到确认卡。要看的：助手有没有在只是文案问题时也去做原型；处理者是否真的用地址参数切、两种做法的截图是否不一样。

## 界面设计：检查结果和接进编码流程（B1c，2026-12-10，docs/v2/loops/ui-design.md §8.1、§8.5）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| udc-01 | 仓库空间设了规范，编码 Agent 在一项里改样式写 `margin: 7px`，提交后 `finish_task` | 工具报错“界面规范检查没过（这一项第 1 次）”，带问题清单（`spacing-scale refund.css:2 margin: 7px → 改成档位里的 8px`）；这一项仍是“编码中”；存了一次 `blocked` 的检查 | `test/loops/uidesign/uidesign-checks.test.ts` |
| udc-02 | 照建议改成 8px、提交、再 `finish_task` | 这一项完成，检查记成 `clean` | 同上 |
| udc-03 | 只改出一个原生 `<button>`（提醒级） | 照常完成，工具回“有 1 条提醒，已附在这一项上”，这一项多一条宿主的说明 | 同上 |
| udc-04 | 仓库空间没有规范；设置 `uidesign.lintOnFinish` 关掉；规范的 `tokens.json` 写坏 | 前两种不挡、不存检查；第三种不挡，回“设计规范读不了”，存一次 `unchecked` | 同上 |
| udc-05 | 同一项带着错误连交四次 | 前三次被挡（第 1、2、3 次），第四次放行，这一项多一条“界面规范检查未过：…”给评审 | 同上 |
| udc-06 | 把被挡的那条问题改成 `ignored`，在它上面加一行后再交 | 不再挡；新检查里这条仍是忽略（备注沿用），只是行号变了；改成 `fixed` 的再出现时是 `open` | 同上 |
| udc-07 | 没权限的成员改状态；忽略并 `exception: true`（不写理由、状态不是 ignored、写了理由） | 没权限的说“没有这条问题”；前两种拒绝，第三种生成一条 `exception` 规范提议（规则、文件、理由、人、日期），规范本身不变 | 同上 |
| udc-08 | `GET /api/uidesign/checks`、`/checks/:id`、`/findings`、`POST /api/uidesign/findings/status`，成员和看不到空间的人各调一次 | 成员只看到能读的空间；看不到的 403 / 404；批量改状态后 `statusBy`、`note` 记下 | 同上 |
| udc-09 | `uidesign_check(probe)` 对一个存好的页面快照；只给 `target`；看不到快照所在空间的人调 | 存一次 `page` 检查（对象是地址加场景）；只给 `target` 报错（要 probe）；看不到的报错。带 `baseline` 的对照见下面 C2b 一节 | 同上 |
| udc-10 | 评审运行里 `uidesign_findings(update)` | 拒绝：评审只读 | 同上 |
| udc-11 | 装了 `uidesign` 插件，改动带 `.vue` 文件、仓库空间有规范；没有规范；只改 `.ts` | 第一种的评审负责人材料里把 `uidesign-checker`（界面规范）列为满足加入条件，后两种没有；本人在 `review.checks` 里给它配了自己的设置时以本人的为准 | 同上 |
| udc-12 | 假 Agent 走一轮按修改项的交办：第一项改出 `margin: 7px` 的样式 | 第一次 `finish_task` 被挡，它按建议改成 8px 再交，这一项完成；工作分支上 `refund.css` 是 8px | 同上（`FAKE_UI_LINT`） |
| udc-13 | 真实模型（待跑）：在有规范的仓库空间交办“退款详情页的撤回按钮加样式”，规范里间距档是 4 的倍数 | 编码 Agent 交之前先调 `uidesign_lint`；被挡时按清单换成 token 或组件，而不是删掉样式或改成不对应 token 的变量；确实要保留的在说明里写理由；评审里“界面规范”一项读到检查记录 | 手动 |
## 仓库里的原型（界面设计协作 B2，2026-12-10，docs/v2/loops/ui-design.md 6.1）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 约定校验 | 仓库空间设置 `uidesign.repoProto` 的 `sceneParam` 不含 `{scene}`、`paths` 写 `../x` 时保存被拒；没配约定的仓库发起时列出缺 `uidesign.repoProto`，配了但 `command` 不在预览命令里、缺 `paths` 时分别说清 | test/loops/uidesign/uidesign-protos.test.ts |
| 发起 | 本人对配好约定的仓库发起：建 `proto/<id>` 分支，处理者的第一轮租工作区、起预览（id 固定），任务里写明目录、场景写法、快速检查和仓库技能 | test/loops/uidesign/uidesign-protos.test.ts |
| 越界 | 处理者改了 `paths` 以外的文件再交：整版不收，回的话里列出 `config/app.json`；改回去再交才存 | test/loops/uidesign/uidesign-protos.test.ts |
| 第一版 | 宿主提交（分支指到这个提交，提交里只有两个文件）、快速检查通过、源码检查报出 `token-color`、三个场景里 `/missing/1` 返回 404 记成打不开；版本标“有没过的检查”；截图存成产物；会话里一条“第 1 版（有没过的检查）”，发起人收到“确认这一版”卡 | test/loops/uidesign/uidesign-protos.test.ts |
| 接着改 | `uidesign_proto_continue` 交给同一个会话（续上原会话）；处理者还在做时再提被拒；第二版检查都过，第一版的卡收回，预览一直在跑 | test/loops/uidesign/uidesign-protos.test.ts |
| 确认和交付包 | 别人点卡片被拒。交付包保存失败可用原卡重试。发起人确认后，原型变为 `confirmed`，记录确认人，本版交付说明不能再改。会话里说已确认，事项时间线记下交付包，含接口、和需求不一致的决定、改动的文件 | test/loops/uidesign/uidesign-protos.test.ts、test/loops/uidesign/uidesign-promote.test.ts |
| 放弃 | 工作区还给池子（链接没了）、预览停掉；之后再提要求被拒 | test/loops/uidesign/uidesign-protos.test.ts |
| 成员 | 没有 `uidesign.proto` 被拒；有了但这台机器不能放进沙箱被拒；能放但这一轮没进沙箱：运行在后端启动前失败，工作区里没有处理者写的文件 | test/loops/uidesign/uidesign-protos.test.ts |
| 接口 | 能读空间的成员列得到；读不了的人读单个 404、按空间列 403；没交过版本时确认报“还没有交过版本”；发起人能放弃 | test/loops/uidesign/uidesign-protos.test.ts |
| 成员在真沙箱里（待验） | Linux 常驻服务器上，有 `uidesign.proto` 的成员发起一个原型：处理者在他的沙箱里改文件，宿主交版本，预览能开 | 手动 |
| 真实模型（待跑） | 见下面 | 手动 |

真实模型的场景：在一个配好约定的业务仓库里（示例商城的退款详情页），主助手发起“退款详情页加撤回入口，点了弹确认弹窗；审核中可撤回、撤回中、撤回失败三个状态”。预期：

- 处理者先读规范和仓库的原型技能，回复里先说结构（用哪个页面模式、哪些组件、三个状态各对应哪个场景），再改代码；
- 只改约定里列的目录，三个状态各做成一个 Mock 场景，交版本前自己跑过 `uidesign_lint`；
- 第一版的三个场景都打得开，检查摘要和链接出现在会话里；有没过的检查时，它自己改一到两轮；
- 本人说“把撤回按钮挪到标题右侧”，同一个会话接着改，第二版交上来，旧卡片收回；
- 确认前交了交付说明，接口写了撤回请求和返回的样子；确认后事项上有交付包。

## 原型转成正式代码（界面设计协作 C3，2026-12-10，docs/v2/loops/ui-design.md 6.5）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 没确认 | 最新一版还没确认时 `uidesign_proto_promote` / `POST …/promote` 报“还没有确认过版本”；人确认“前端迁移完成”报不能跳档 | test/loops/uidesign/uidesign-promote.test.ts |
| 原型确认 | 点“确认这一版”后原型 `stage` 是 `confirmed`，记录里有确认人、版本；事项时间线多一条“完成度：原型确认” | test/loops/uidesign/uidesign-promote.test.ts |
| Agent 不能宣布 | `recordStage` 以 Agent 身份记 `integrated`、`gated` 都被拒（“不能由 Agent 自己宣布”）；宿主记 `gated` 被拒 | test/loops/uidesign/uidesign-promote.test.ts |
| 人要写说明、不跳档 | 人在 `confirmed` 时直接确认 `integrated` 报不能跳档；不写说明报要写一句说明 | test/loops/uidesign/uidesign-promote.test.ts |
| 没有交办权 | 没有 `code.delegate` 的成员调工具或函数都被拒，提到 `code.delegate`；接口路由本身要 `code.delegate` | test/loops/uidesign/uidesign-promote.test.ts |
| 任务书 | 包含“原型转正”的说明、发起人的补充、确认的版本（原型 id、分支、场景）、从最新主干新开分支、拆演示依赖、“未接入”、视觉以确认的版本为准、Mock 不进线上产物、仓库的转正技能名、检查表 `uidesign-promote` 的条目、交付包里的接口和不一致的决定；检查命令是仓库检查 `&&` 转正检查；起点是主干的提交；挂在原型的事项上 | test/loops/uidesign/uidesign-promote.test.ts |
| 转正新版 | 旧版已通过上线检查，确认新版后从确认档开始。旧交办未收尾时可查看和处理，结束后才能转正新版。旧版已存的四档依据可查。旧版后来通过评审只更新旧版，同名场景按交办和基准版本取对照结果 | test/loops/uidesign/uidesign-promote.test.ts、web-uidesign.test.ts |
| 不重复发起 | 两次并发提交只留一单。失败和等待确认时留在原单，已应用或已推送的同版不能重派。明确丢弃且未应用、未推送、没有接替时能重做。入队出错后可重试 | test/loops/uidesign/uidesign-promote.test.ts |
| 旧页面和可见范围 | 旧版本和旧交办的按钮不能操作新交办。历史缺版本时先核对运行输入，无依据保留原单。设计同学能确认档位但看不到交办时，不返回运行编号、分支和检查命令，按交办次数核对是否过期 | test/loops/uidesign/uidesign-promote.test.ts |
| 评审通过进 migrated | 假 Agent 编码、检查通过、唯一的评审项通过：原型进 `migrated`（宿主记，带运行和“评审通过”）；转正检查通过记进 `promote.gateCheck`；`onProtoStage` 收到两档；原型的会话里说“前端迁移完成” | test/loops/uidesign/uidesign-promote.test.ts |
| 后两档 | 人带说明确认 `integrated`、经接口确认 `gated`；之后再确认 `migrated` 报不能往回；看不到原型的人调接口 404；`GET …/:id` 的 `progress.steps` 四档都 `done`，最后一档记着确认人和说明；`uidesign_proto_status` 有“完成度：上线检查通过” | test/loops/uidesign/uidesign-promote.test.ts |
| 真实模型（待跑） | 见下面 | 手动 |

真实模型的场景：示例商城前端仓库，`uidesign.repoProto.promote` 配 `{ "skill": "<仓库的转正技能>", "check": "pnpm build && node scripts/no-mock-in-dist.mjs" }`，一个确认过的“退款撤回弹窗”原型（三个场景，交付包里有撤回接口）。本人说“把这个原型转成正式代码，撤回接口已经有了，权限接口还没定”。预期：

- 主助手调 `uidesign_proto_promote`，不自己写任务书；交办在新分支上做，不合并、不挑拣 `proto/<id>` 分支，只看它的提交做参照；
- 编码说明里列出拆掉的开关、演示参数和写死的数据；撤回接口接真实的，权限接口保留一层集中、有注释的 Mock，并列为“未接入”；
- 三个状态在正式代码里都能到，视觉没有重新设计；检查表里六类都有交代；
- 评审意见里能看出评审知道这是原型转正（查演示依赖、Mock 是否进产物）；
- 评审通过后原型进“前端迁移完成”，会话里说了一声；本人没确认前不会出现后两档。

## 独立页面（界面设计协作 B3，2026-12-10，docs/v2/loops/ui-design.md 6.2）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 设置 | `uidesign.playground.stateParam` 写成带空格的中文被拒；没设时 `carrier: "page"` 报要加 `uidesign.playground`；指向没有预览命令的工作区报缺预览命令 | test/loops/uidesign/uidesign-playground.test.ts |
| 发起 | 工作区没有 `repoProto` 也能发起；原型属于设了这项的业务空间，仓库是工作区，载体 `page` | test/loops/uidesign/uidesign-playground.test.ts |
| 范围 | 处理者在别的原型目录写了文件再交：整版不收，列出那个文件和允许的 `protos/<id>/**`；删掉后再交才存，提交里只有 `protos/<id>/index.html` | test/loops/uidesign/uidesign-playground.test.ts |
| 状态地址 | 两个状态的场景地址是 `…/pv/<预览>/protos/<id>/?state=list`、`?state=empty`，都打得开 | test/loops/uidesign/uidesign-playground.test.ts |
| 确认、转正 | 点卡片确认后进 `confirmed`；`uidesign_proto_promote` 拒绝独立页面 | test/loops/uidesign/uidesign-playground.test.ts |
| 真实模型（待跑） | 原型工作区照 `test/fixtures/uidesign/playground/` 建好、装好依赖，本人说“做一个会员成长分记录的列表页，有数据、空、出错三种状态”：处理者只在 `protos/<id>/` 下建页面，照模板用组件库，数据写死，三个状态用 `?state=` 切，三个链接都打得开 | 手动 |
## 界面设计：页面快照的两个来源（B1b，2026-12-10，docs/v2/loops/ui-design.md §8.3）

| 编号 | 做什么 | 应当看到 | 怎么验 |
| --- | --- | --- | --- |
| udp-01 | 采集脚本对一个页面：外面一层没样式的 `div`、工具条（flex、内边距 8）、带 `acme-btn acme-btn-primary` 和 `data-insp-path` 的按钮、溢出被藏的文字、有省略号的文字、`display: none` / 透明 / 零尺寸的块、自有块、带 id 的列表、Shadow DOM 里的块 | 包装层折掉；按钮认成 Button、变体 Primary、`src` 去掉列号；被藏的文字标 `clipped`、有省略号的不标；看不见的不进树；列表项选择器 `#main > li:nth-of-type(n)`；影子里的选择器用 ` >>> `；位置相对父节点内容区 | `test/loops/uidesign/uidesign-probe.test.ts`（在假页面里执行宿主发的那段源码文本） |
| udp-02 | 节点上限设 3；选择器给 `#main`、给一个不存在的 | 截断并说明、节点带 `more`；根是那个列表、位置按页面坐标；“页面上没有 #nope” | 同上 |
| udp-03 | `uidesign_probe` / `captureUrl` 打开公网地址、omem 自己的端口、成员开本机开发服务、不存在的预览 | 都拒绝并说明能开什么；本人开本机开发服务可以 | 同上 |
| udp-04 | 脚本出错、页面返回 500、超时 | 分别报脚本的错、打开返回的状态码、超时，超时时浏览器被关掉 | 同上（桩替掉 aad） |
| udp-05 | 这台机器没装 aad 时连采两次，再能采时采一次 | 报“这台机器上还没有页面快照……”；服务状态的提醒只开一次；采成功后提醒收回 | 同上 |
| udp-06 | 扩展收到带 `probe` 的 `read` 任务 | 交回节点树 JSON 和截图，登记时声明 `uidesign-probe-v1`；太大的快照记成截断，节点文字已遮盖 | `chrome/src/shared/pick/ui-probe.test.ts`；扩展 e2e `e2e/bridge.e2e.test.ts` 的第一条 |
| udp-07 | 本机装了 aad 和 Chrome，对一个本机测试页 `captureUrl` | 组件和变体、被裁的文字、源码位置、跨域 iframe 占位、截图都对 | 手动（2026-12-10 在 Windows 上跑过一次） |
| udp-08 | 真实浏览器：本人在扩展名单里的站点上开着一页，对话里让助手 `uidesign_probe(地址)` | 默认走本人浏览器，返回节点数、认出的组件和截图；再 `uidesign_check(probe=…)` 出问题清单 | 手动，还没验 |
| udp-09 | 原型出一版（有预览、有规范、装了 aad） | 每个场景有截图和页面检查摘要，不再写“还没有页面快照” | 手动，还没验 |
## 原型的批注（界面设计协作 C1a，2026-12-10，docs/v2/loops/ui-design.md 第 7 节）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 只给原型的预览插脚本 | 属于原型的预览，页面 `<head>` 后多一行 `<script src="/pv/<id>/__omem/comments.js" …>`；别的预览和 `/__omem/` 自己的回答不插；脚本由 omem 回，开发服务收不到 | test/loops/uidesign/uidesign-comments.test.ts |
| 登录的人在预览页上 | 成员用票打开预览后读状态（当前版本、场景 `pending`、各场景的地址）、提一条带选择器和位置的批注（编号 1、来源 `preview`），能关掉再打开自己的 | test/loops/uidesign/uidesign-comments.test.ts |
| 钥匙访客 | 没填名字提批注报“先写上你的名字”；填了记钥匙 id 和名字；改不了别人的、关不了任何一条（包括自己的），能改自己写的字；钥匙只对这个原型的预览有效 | test/loops/uidesign/uidesign-comments.test.ts |
| 只认浮层发的请求 | 不带 `x-omem-comments` 头、或来源页面是别的预览的请求被拒（403） | test/loops/uidesign/uidesign-comments.test.ts |
| 网页和扩展的接口 | 读不了空间的人列表、提批注、改状态都是 404；网页提的没有定位；扩展提的从页面地址认出原型和场景，样式和间距放进正文后面的附注，截图存成产物；`comment-target` 对非预览地址 404 | test/loops/uidesign/uidesign-comments.test.ts |
| 改状态的权限 | 成员改不了本人提的（403）；发起人（本人）能关成员提的，成员能重新打开自己的 | test/loops/uidesign/uidesign-comments.test.ts |
| 飞书回复 | 版本消息在飞书里发出后记下消息 id；回复它（不 @ 机器人）记成那一版的 `lark` 批注，非用户按名字记；同一条回复只记一次；回复别的消息不记 | test/loops/uidesign/uidesign-comments.test.ts（真飞书待验） |
| 按批注改 | 待改的 7 条交给处理者，立刻标成在改、再交一次报“没有待改的批注”；处理者把 #1 标 done、#2 标 ask，交第 2 版：#1 记在第 2 版、#2 带着回话退回待改、其余退回待改，版本消息列出改了哪些、没改哪些和原因；`uidesign_proto_continue(comments=true)` 同样能交；那一轮没交版本时，下一次交批注把在改的收回来一起交 | test/loops/uidesign/uidesign-comments.test.ts |
| 选择器和回退 | 优先 id 和 `data-testid`（看着像生成的 id 不用），否则用稳定类名和 `nth-of-type` 的路径，唯一就停；文字对不上时按记录的文字找同类元素；都找不到时标记放在记录的位置（换了宽度按比例） | test/loops/uidesign/uidesign-comments.test.ts |
| 浮层在真浏览器里（待验，本人手动） | 见下面 | 手动 |

手动验浮层：在配好约定的仓库里起一个原型，交一版。

1. 从版本消息的场景链接打开预览（登录 omem 的账号），右下角有“批注 0”；点开，侧栏列出版本和场景。
2. 点“在页面上点选元素提批注”，鼠标经过的元素有蓝框，点一个按钮写一句提交；再点一个文字块、再“不指元素，直接提”一条。三条都在侧栏，前两条的元素上有编号标记。
3. 点侧栏里的一条，页面滚到那个元素，标记闪一下；点标记，侧栏滚到那一条。
4. 在侧栏点另一个场景：地址换成那个场景，侧栏只列那个场景的批注，前面的标记不显示；切回来标记还在。
5. 在单页应用里点一个链接换路由（地址变、页面不整页刷新）再回来：标记重新摆在元素上；元素被删掉的那条标红、侧栏写“元素找不到了”。
6. 用发起人要的钥匙链接在无痕窗口打开：第一次提批注要填名字，之后不再问；看不到“关掉”，只能改自己的。
7. 扩展：在预览页上「选择」一个元素记下、引用到输入框写一句，底部有“原型「…」第 N 版 · 场景”和“提给原型”，点了提示“已记成第 N 条批注”；网页预览的侧栏里能看到它带着样式附注和截图。
8. 飞书：在版本消息下回复一句带图，消息上出现“完成”表情；`uidesign_proto_comments` 里有这一条和图片地址。

## 对照检查的接线（界面设计协作 C2b，2026-12-10，docs/v2/loops/ui-design.md §8.4、§8.5）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 快照句柄作基准 | `uidesign_check(probe, baseline: prb…, target)`：存一次 `compare` 检查（`baseline` 记 `probe:<id>`、`baselineProbeId`）和一次 `page` 检查；`rules: false` 只存对照；把 `compare.relation.pad` 忽略后再对照同一个对象，这条仍是忽略、备注沿用 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| Figma 节点作基准 | `baseline: "figma:K1:1:2"`：宿主以本人的 Figma 连接读节点（假 Figma），存成 `figma` 来源的快照；Figma 的“按钮”按规范换成 `Button`，不报组件名不同；两边的根不同时结果末尾提示“可以给出对应关系” | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 对应关系 | 给 `pairs: [{expected: "1:2", actual: ".refund-card"}]` 后对照出 `compare.relation.pad`，`uidesign_pairs` 里按选择器存下；换一个新快照（节点 id 不同）不给 pairs 再对照，写“用了存下的 1 对对应关系”；给了两边都找不到的节点时报错并列出 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| `figma_node(save)` | 返回 `1:2 → prb…`，句柄在调用者的空间，直接作 `baseline` | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 原型确认版本作基准 | `proto:<id>:pending` 用确认的第 1 版的快照（`baseline` 记成 `proto:<id>:1:pending`）；场景不对时列出有哪些、那一版没存快照、没有那一版都说清楚；读不到原型所在空间的人得到“没有这个原型” | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 对应关系的接口 | 成员 `PUT /api/uidesign/pairs` 存一组、按基准列出、删掉；读不到空间的人存 403、读 404 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 原型出版本的检查记录 | 交第 1 版：场景存了快照（`probe`）、页面检查存成 `page` 检查（对象 `proto:<id>#scene=pending`），版本标“有没过的检查”，回给处理者的话里带检查 id；把错误都忽略后交第 2 版：新检查里这些仍是忽略，场景错误数 0，版本不再标没过 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| `uidesign_probe` 认原型 | `target: "<原型 id>:pending"` 由宿主打开原型预览上这个场景的地址，快照带场景名、算仓库空间的；场景不对时列出有哪些 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 转正后自动对照 | 有快照的两个场景逐个采正式代码的页面（地址带场景参数），存两次 `compare` 检查（对象 `…@code`，运行记转正交办），在原型的会话里说每个场景几个错误、几个提醒，停掉起的预览；忽略后再对照一次错误数为 0 | test/loops/uidesign/uidesign-compare-wire.test.ts（起预览和采集用桩） |
| 自动对照的失败 | 起不了预览、采集报错、确认的版本没存快照：都只在会话里说明，不抛错；设置 `uidesign.compareOnMigrated` 关掉时进到 `migrated` 不对照，打开时进到 `migrated` 就对照一次 | test/loops/uidesign/uidesign-compare-wire.test.ts |
| 真实页面对 Figma 节点（待验，本人手动） | 见下面第 1 段 | 手动 |
| 真实页面对确认版本（待验，本人手动） | 见下面第 2 段 | 手动 |

手动验：

1. **Figma 节点**：本人连好 Figma（账号页打开“读设计稿”），在一个有规范、起着预览的仓库空间里对助手说“采一下 /pv/<预览>/refund/1，和 Figma 的 <带 node-id 的链接> 对照”。助手先 `uidesign_probe`，再 `uidesign_check(baseline=<链接>)`。第一次多半提示“可以给出对应关系”：把 Figma 画框的节点 id 和页面上对应区域的选择器给它，再对照一次，看问题是不是落在真正不一样的地方（间距、字号、颜色），组件名没有误报；第三次不给对应关系，结果写“用了存下的”。
2. **确认版本**：在配好约定的仓库里起一个原型，交一版（这台机器装了 aad，版本消息里有截图）并确认。转正交办评审通过后，原型的会话里应出现“转成正式代码后的自动对照”，每个场景有检查 id；`uidesign_findings(check=…)` 读得到问题。再拿一个正式代码的页面，手动 `uidesign_check(baseline="proto:<原型 id>:<场景>")` 对照一次，结果和自动那次一致。
## 先改后写和只改样式的交办（界面设计协作 C1b，2026-12-10，docs/v2/loops/ui-design.md 7.2）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 候选和档位 | 间距给离现值最近的 8 档，颜色带名字和色块，行高分 px 和比例；宽高没有候选；没有规范时只能填任意值；填的值认得出是哪个 token（颜色按页面算出的颜色比），档位外的标“不在档位里” | test/loops/uidesign/uidesign-tweak.test.ts |
| 补丁的校验 | `url()`、带分号、不在清单里的属性、同一属性写两次都被拒；正文自动生成“撤回按钮：上内边距 12 → 8（space.8），文字颜色换成 text-secondary”，“改这一类”写出个数 | test/loops/uidesign/uidesign-tweak.test.ts |
| 预览页上存补丁 | 成员存的补丁记成 `preview` 批注、带 `patch`；钥匙访客要先填名字，能存“改这一类”的补丁，补充的话接在那句话后面；读不了空间的人 404；状态接口带规范的 token | test/loops/uidesign/uidesign-tweak.test.ts |
| 按批注改 | 补丁以结构化的形式交给处理者（选择器、只改这一个 / 这一类、元素文字、源码位置、每个属性的原值、新值和 token、档位外的标注），交出的话里带写回的做法；处理者标 `cannot` 的立刻退成普通批注（`open`，补丁留着带原因），对不是补丁的批注标 `cannot` 被拒；版本消息列出“样式补丁写不回 N 条” | test/loops/uidesign/uidesign-tweak.test.ts |
| `uidesign.fixPaths` | 保存时校验（`../x` 被拒，单个字符串转成数组）；没配的仓库 `uidesign_fix` 报要配 | test/loops/uidesign/uidesign-fix.test.ts |
| 谁能发起 | 没有 `uidesign.fix` 的成员调工具被拒；能力给在别的仓库也不行；有能力但这台机器放不进沙箱被拒；能放但编码那一轮没进沙箱，运行在写文件前失败、算他的运行 | test/loops/uidesign/uidesign-fix.test.ts |
| 越界一轮回退 | 第一轮改了范围外的逻辑文件、加了新文件：整轮回退、告诉编码 Agent 哪些文件，重做后只剩范围里的样式文件 | test/loops/uidesign/uidesign-fix.test.ts |
| 交办的开关和结果 | `taskMode: false`、`preCheck: false`、`design: "never"`、评审最轻一档且 `maxRounds: 1`；改动只在新分支 `fix/…` 上，原分支和主干没动 | test/loops/uidesign/uidesign-fix.test.ts |
| 做完重查 | 带来的问题在交办工作区里整文件重查，没再出现的标 `fixed`，只做一次 | test/loops/uidesign/uidesign-fix.test.ts |
| 连续两次越界 | 运行失败，原因写着“连续 2 次改了允许范围以外的文件”和文件名，改动都回退了，新分支还在切出的位置 | test/loops/uidesign/uidesign-fix.test.ts |
| 接口 | `POST /api/uidesign/fix` 同工具，没有 request 和 findings 时 400 | test/loops/uidesign/uidesign-fix.test.ts |
| 浮层的调值面板（待验，本人手动） | 见下面 | 手动 |
| 真实模型（待跑） | 见下面 | 手动 |

手动验调值面板：在配好约定、空间有规范的仓库里起一个原型，交一版。

1. 打开预览，点“批注”→“在页面上点选元素提批注”，点一个按钮，弹框里点“调样式”。面板列出上下左右内边距、外边距、间距、字号、字重、行高、文字颜色、背景色、圆角、宽高和它们现在的值。
2. 点“上内边距”，下面出现输入框和间距档的候选；点一个候选，按钮马上变；输入一个档位外的值回车，旁边写“不在档位里”。点“文字颜色”，候选是带色块的 token。
3. 点“撤销”只撤这一项，“全部撤销”恢复原样；Esc 或“取消”也恢复原样。
4. 选一个列表行（同类的有好几个），面板顶上有“只改这一个 / 改这一类（N 个）”，切到“这一类”后所有行一起变。
5. 点“存成补丁”：侧栏多一条，正文是一句话，下面列着每个属性的原值和新值；页面上的改动留着。刷新页面，这条补丁自动套上；点“撤掉看原样”恢复，再点“再套上看看”又套上。
6. 用钥匙链接在无痕窗口打开：调样式、存补丁前要填名字。
7. 让助手“按批注改”，处理者交第 2 版后：写回了的那条标“改好了”，刷新后不再套补丁（页面上是代码里的值）；写不回的那条退成待改，带着原因，点“再套上看看”还能套。
8. 宽 1440 和 390 各看一次面板：不超出窗口，长的值有省略号，390 下面板贴着屏幕两边。

真实模型验只改样式的交办：给仓库空间配 `uidesign.fixPaths`（如 `src/**/*.vue`、`src/**/*.less`），在一个开发分支上对助手说三个样式问题（一个间距不在档位里、一个颜色写了字面量、一个按钮该用组件的 size 属性），或先跑一次源码检查再给 `findings`。看：编码 Agent 只动了样式和组件属性、没碰事件和接口；值换成了规范的 token 变量；结果在 `fix/…` 分支上；重查后对应的问题标“已改”。再故意要一个必须改逻辑的修改，看它是否越界、越界后是否被回退。
## 设计页：规范、简报、原型、检查（界面设计协作 U，2026-12-10，docs/v2/loops/ui-design.md 第 15 节）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 入口和分栏 | 侧栏“编码”下面有“设计”；列表列顶上四个标签：规范、简报、原型、检查；地址 `#/uidesign/specs/<名>`、`#/uidesign/briefs/<id>`、`#/uidesign/protos/<id>`、`#/uidesign/checks/<id>` 直接打开那一个；换当前空间时列表跟着换，打开的那一个回到列表 | 演示数据，手动 |
| 规范页 | 当前空间用的规范排第一、标“当前空间在用”并默认打开；Token 一块颜色按主题列色块和值，间距、圆角、字号、字重、行高各一行档位；组件表点一行展开整条；页面模式卡片点开是右侧抽屉；规则列级别和参数、例外列范围、理由、谁、哪天；每一项右侧写“本规范 / 继承自 acme-base / 继承自 acme-base，本规范改过” | `#/uidesign/specs/shop-web`，1440 和 390 |
| 规范读不了 | `legacy-h5` 在列表里标“读不了”；打开后顶上红底写出文件和字段，默认落在“原文件”，那个文件标“读不了”并展开 | `#/uidesign/specs/legacy-h5` |
| 提议 | “提议”分栏列这份规范和它继承的规范上的待处理提议：种类、改什么、谁、理由、依据（引用点开是引用抽屉）、“现在 / 提议改成”的对照；有 `uidesign.spec.edit` 的人有“接受 / 拒绝”（拒绝可写一句），没有的人只读并有一句说明；接受后提议消失、规范文件跟着变 | 本人和小林各看一次 |
| 改原文件 | 有能力的人展开一个文件直接改，保存时服务端校验；写坏（如 `space` 写成字符串）保存失败，原因写在那个文件下面、不白屏；“加文件”只收规范认得的文件名；删除先确认 | 手动 |
| 空状态 | 当前空间没有规范：右侧说明规范是什么、四个文件怎么放、在空间设置的“界面设计”里选，带“打开空间设置” | 切到没有规范的空间 |
| 简报 | 列表标覆盖 / 有得选 / 没覆盖、状态、提问的人、用时；打开看要定的那一点、设计同学的决定、背景、链路、状态、几种做法（选中的标“选了这个”） | `#/uidesign/briefs/udb_demo_refund` |
| 原型列表 | 标题、状态、载体和第几版、完成度（“1/4 确认”）、发起人、事项；默认只列没放弃的 | `#/uidesign/protos` |
| 原型详情 | 头部状态、版本、发起人、设计同学、事项、简报、分支（可复制）；四档完成度的细条；转正记录能查看第 1 版的交办和依据，可单独转正第 2 版；版本从新到旧，点一版、再点场景，右边是截图（没有时说明为什么）、页面检查摘要、“打开预览”和“复制给没有账号的人的链接”（没有预览时禁用并说明）；第 N 版的检查四行，能对上的检查记录链到检查页；确认后有交付包 | `#/uidesign/protos/udp_demo_refund?v=1&scene=over-limit` |
| 原型的按钮按权限 | 发起人看到“确认第 N 版”（最新一版没确认时）、“转成正式代码”（仓库原型、最新一版已确认、还没转正）、“确认下一档”（`integrated` / `gated`，要写一句说明）、“放弃”；小周（只读）看不到这些按钮，批注只能提不能改别人的 | 本人和小周各看一次 |
| 批注 | 列出这一版这个场景的批注（最新一版还带之前没改完的）：编号、谁、来源、正文、选择器、图片、状态、处理者的回话；能提一条不带位置的；提的人或发起人能标改好了 / 不改了 / 重新打开；有待改的时有“按批注改 · N 条待改”，处理者在忙时按钮禁用并写一句原因 | 手动 |
| 检查列表和详情 | 列表标种类、结果、错误和提醒数、场景、规范；详情按规则分组、组里错误在前，源码问题有“复制”（`文件:行`），页面问题显示选择器；筛选状态、级别、规则；多选后标成已改 / 忽略 / 重新打开，忽略时可勾“记成例外”（要写理由），成功后提示提了几条例外提议并链到规范的提议 | `#/uidesign/checks` |
| 空间设置 | 设置 → 空间 → 一个空间里多一组“界面设计”：设计规范（仓库空间可选“跟所属业务空间”）；仓库空间还有原型约定（预览命令从上面的预览命令里选，场景参数、快速检查、目录、场景文件、技能、转正技能和检查）和预览转发层的 Mock 集；业务空间有独立页面的原型工作区。清空的项不存，保存时服务端校验 | 手动 |
| 交任务时查界面规范 | 设置 → 推进工作 多一张卡“交任务时查界面规范”（`uidesign.lintOnFinish`），默认开 | `#/settings?card=uidesign-lint` |
| 纯逻辑 | 来源判断、提议对照、问题分组和筛选、原型按钮、预览链接加票、批注归属、地址、空间设置的清理 | `test/loops/uidesign/web-uidesign.test.ts` |
| 截图检查 | 上面各页在 1440 和 390 下 `scripts/screens.ts` 的溢出检查没有问题 | 手动 |

## 界面设计：扩展里走查这一页（X1，2026-12-10，docs/v2/loops/ui-design.md §8.6）

| 验收点 | 预期 | 验证 |
| --- | --- | --- |
| 先问 | 不带快照时按站点找到空间，回规范名、检查对象（地址去掉查询参数和 hash）和认组件的规则 | test/loops/uidesign/uidesign-walk.test.ts |
| 有规范 | 带快照时跑页面检查并存成 `page` 检查，问题带选择器、元素标签和文字；检查的 `created_by` 是走查的人 | test/loops/uidesign/uidesign-walk.test.ts |
| 没有规范、规范坏了、没对上空间 | 分别回 `no-spec`、`bad-spec`（规范名）、`choose-space`（列出能读、有规范的空间）；指定了空间就按它查 | test/loops/uidesign/uidesign-walk.test.ts |
| 空间不可读 | 指定读不了的空间 403；读不了的空间里绑的站点对他不生效 | test/loops/uidesign/uidesign-walk.test.ts |
| 同一页再查 | 上次忽略的问题（带备注）这次仍是忽略，换了查询参数也算同一页 | test/loops/uidesign/uidesign-walk.test.ts |
| 带基准 | 原型预览页认出场景，确认的版本有这个场景的快照时给 `baseline`；带基准走查另存一次 `compare` 检查；基准读不了时页面检查照存、回 `compareError` | test/loops/uidesign/uidesign-walk.test.ts |
| 快照是不可信输入 | 不是 JSON、节点形状不对 400，采集脚本报错 422，超过 3 MB 413，非 HTTP 页面 400 | test/loops/uidesign/uidesign-walk.test.ts |
| 扩展的纯逻辑 | 问题分组和排序、摘要、规则名、元素称呼、页面变了的判断、复制和提给原型的文字、按快照选择器跨 Shadow DOM 和 iframe 找回元素 | chrome/src/shared/pick/walk.test.ts |
| 扩展里走一遍 | 测试页上切到“走查”→ 走查这一页 → 先问再交快照 → 摘要和清单 → 点一条，页面上的框和元素位置对得上 → 忽略写理由，进“已忽略” → 刷新页面提示页面变了 | chrome/e2e/walk.e2e.test.ts |
| 界面 | 侧边栏 320 和 400 宽、浅色深色：还没走查、走查中、有结果、忽略的表单、出错，页面上的标记，溢出检查通过 | `node chrome/scripts/shots.mjs <目录> --only=side-walk,overlay-walk` |
| 真实浏览器 | 重新加载扩展，开一个空间绑了站点、空间有规范的页面，走查、点问题看高亮、忽略一条再查一次（那条仍是忽略） | 手动 |
## 设计页补上对照、修复、样式补丁的入口，数据页的统计（界面设计协作 U2，2026-12-10，docs/v2/loops/ui-design.md 第 15 节）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 对照检查的标题区 | 写“对照的基准”：原型写成“「订单列表的筛选栏」第 3 版 · 场景 default”并链到那一版那个场景；Figma 节点链到 figma.com 的节点；页面快照写页面路径；看不了原型的人只看到原型 id、没有链接 | 演示数据 `#/uidesign/checks/<对照检查>`（启动时打印） |
| 对照问题按层分组 | 分成“基准里有、页面里没找到”“页面里多出来的”“组件”“样式”“布局关系”“尺寸”，每块写一句是什么；后四块里按属性分组（变体、文字颜色、字号、间距……）；勾一块的头选中整块 | 同上 |
| 对应关系 | “对应关系”一块默认收起，点“看和改”列出人给的配对（两边的名字和选择器，这次找不到的划掉并说明）、“删掉”，和“加一对”（两边各填 id 或选择器）；“这次用上的 N 对”展开是人给的、按相同选择器配的、按组件文字和位置配的（带“很有把握 / 比较有把握 / 把握不大”和分数）；保存后写“已存下”，告诉人在对话里让助手对这个页面再对照一次 | 同上，改了以后 `GET /api/uidesign/pairs?space=shop` 看存下的 |
| 指给它 | 在“没找到”的问题上点“指给它”：对应关系展开、滚到它，基准一边填好那个节点的选择器，焦点在页面一边 | 同上 |
| 交给修复 | 多选后批量栏多“交给修复…”：展开选仓库空间（默认这次检查的）、分支（默认检查对象所在交办的工作分支）、补一句；选中的里有没有源码位置的写“不交出去，交 N 条”；按下调 `POST /api/uidesign/fix`，下面出“已交给修复 N 条，改在新分支 fix/…”和“看交办” | 演示数据本人；分支要是仓库里真有的 |
| 交给修复用不了 | 仓库没配“只改样式的交办可以改的路径”、成员没有 `uidesign.fix`、选中的都没有文件位置：按钮不可点，批量栏下面写原因；展开后换一个不能交的仓库，原因写在面板里 | 小林看一次；空间设置里清掉路径看一次 |
| 空间设置 | 仓库空间的“界面设计”一组多“只改样式的交办可以改的路径（一行一个）”，存成 `uidesign.fixPaths`，服务端校验 | 手动 |
| 样式补丁 | 原型页批注里补丁那条带“样式补丁”标记，正文下面一块列出“只改这一个元素 / 改这一类（N 个）”、源码位置、每个属性的“原值 → 新值”和 token（档位外的写“不在档位里”）；写回了的状态写“已写回 · 第 N 版”；写不回的多一个“写不回”标记和原因 | `#/uidesign/protos/udp_demo_refund?v=1&scene=default`（已写回）、`?v=2&scene=default`（写不回） |
| 场景的检查和快照 | 场景右侧“页面检查”链到那次检查；有快照时写“有页面快照”和它会作对照基准 | `#/uidesign/protos/udp_demo_refund?v=2&scene=default` |
| 转正后的对照 | 完成度到“前端迁移完成”后，完成度下面一块“转正后的对照”：每个场景的结果、错误和提醒数、“看对照”；没有对照结果时说可能的原因 | `#/uidesign/protos/udp_demo_filter` |
| 数据页 | 数据 → omem 自己 → 编码与流程 下面多“界面设计”：简报（份数和三种判断、提问到简报的中位用时、被推翻的比例；三份以上画三种判断的占比）、原型（个数和载体、到确认平均几版、发起到确认的中位用时、转成正式代码的个数和后两档）、检查（源码检查挡住和放行的次数、页面和对照检查的问题数、忽略的条数和例外提议）；选了空间时按那个空间（业务空间连同仓库）算；什么都没有时写“还没有界面设计的数据” | `#/insights?tab=omem` |
| 统计接口 | `GET /api/uidesign/stats?space=&days=`（或 `from` / `to`）：成员只数能读的空间，指定读不到的空间 403 | `test/loops/uidesign/uidesign-stats.test.ts` |
| 检查详情的只读字段 | `GET /api/uidesign/checks/:id` 带 `fix`（可读的仓库空间、能不能交和原因、分支），对照检查带 `compare`（基准、对应关系存在哪）；`?pairs=1` 再带人给的配对、用上的配对和“没找到”的基准节点 | `test/loops/uidesign/uidesign-stats.test.ts` |
| 纯逻辑 | 对照问题分组、基准的说法和链接、配对的增删、“指给它”填什么、交给修复的可用判断、补丁的行和状态、统计的数和“还没有数据” | `test/loops/uidesign/web-uidesign.test.ts` |
| 截图检查 | 对照检查（收起、展开对应关系、交给修复面板）、原型的两种补丁、转正后的原型、数据页的一块，1440 和 390 溢出检查没有问题 | 手动 |

## 操作认定、认不出的失败用本人登录重跑、沙箱兼容矩阵（2026-12-11，docs/v2/kernel/credentials.md、kernel/command-gate.md、kernel/sandbox-everyday.md）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 替同事运行，插件说不知道读写 | 假插件对 `acme project inspect A` 和 `inspect B` 返回同一个操作键和 `unknown`：本人的卡上是“只读，以后这类直接跑”“会改东西，这次可以”“这次运行里都可以”“不行”。选只读后 A 放行，B 不再发卡，运行记录写“按本人的认定：只读”并累加命中次数 | `test/kernel/agent/operations/operation-facts.test.ts` |
| 卡上其余三个选项 | “会改东西”只批准当前调用并记成写；“这次运行里都可以”只在本轮生效、不记认定；“不行”不执行 | 同上 |
| 插件标了这次不能借登录 | 替同事运行时照旧发卡给本人，卡上没有“只读”选项，批准也不记认定；成员失败后的借用和本人兜底都不走 | 同上 |
| 成员自己的登录没权限后重跑 | 本人的卡上选只读或写操作都用本人的登录执行这一次并记对应认定；选只读后同一操作键按普通只读出借处理，资源预检继续生效 | `test/kernel/agent/credentials/credential-execution.test.ts` |
| 插件的 `judge` 返回 `askEffect` | 审批人是本人时卡上多“只读，以后这类不用问”“是写操作”；成员收到的还是原有选项。本人把带 update 等写动词的键认定为读时，回执和运行事件都提醒核对 | `test/kernel/agent/operations/operation-facts.test.ts` |
| 认定的接口 | 本人可查询、按插件和状态筛选、改、撤销，每次写 `operation.fact` 审计；成员会话和运行令牌读写都 403 | 同上 |
| 只读命令失败原因认不出 | 成员的只读命令非零退出，插件 `outcome`、声明的 `outcomes`、学到的例子都没认出：用本人的登录原样重跑。成功就交回本人这次的输出并写明用了谁的登录，记运行事件和 `credentials.command` 审计；运行事件的 `failed` 是成员那次输出的末尾（不超过 600 字），审计里没有 | `test/kernel/agent/credentials/credential-execution.test.ts` |
| 本人也失败 | 交回成员原来的输出和退出码；两边输出不同时只补一行“本人的登录也没查到”。不学习，不把成员登录标成过期 | 同上 |
| 不重跑的情况 | 输出像用法错误（unknown option、usage:、缺少参数等）、退出码零、写操作、换了身份的规则运行、访客轮次、插件明确说 failed 或 ok；同一次运行同一组参数试过一次、已试满五条 | 同上 |
| 重跑成功后学习 | 插件有 `check` 时核查成员登录：登录有效且失败有对应证据时才学成 denied，过期记 expired，缺失记 unauthenticated，之后同形状的输出直接认出；本人删掉的例子不恢复 | `test/loops/improve/command-learning.test.ts` |
| 成员这次是沙箱报错 | 成员的输出里有沙箱报错（`bwrap:`、只读文件系统）时，本人重跑成功也不学例子、不记没有访问权、不让成员重新登录；Agent 的报告不留，学过的例子不拿来认这类输出 | `test/loops/improve/command-learning.test.ts` |
| PATH 上的程序是链接 | 链接目标经过链接目录（HOME 经 `/home/<名>` 链接到达）时，成员和本人的执行器里都补上同样的链接，程序能启动 | `test/kernel/agent/commands/channel/command-mounts.test.ts` |
| 执行器里的命令垫片 | 上报结果后收到 `retryUnknown`，回闸门重查；成功替换成本人的结果，失败保留成员原结果 | `test/kernel/agent/credentials/credential-execution.test.ts` |
| 不再提议改插件 | 一个插件攒够例子也不发提议、不发起编码交办；启动时取消还挂着的旧提议，例子的查看和删除接口保留 | `test/loops/improve/command-learning.test.ts` |
| 借用未发生的原因 | 分别让只读、资源、预检缺失，核对提示与去掉参数的诊断。覆盖本人专属登录缺失和恢复、403 包着失效或限流、重查期间原账号成功、插件停用和非零退出但确认成功。 |
| 浏览器和挂载答复的读取 | 把浏览器本轮同意和目录挂载拒绝的卡片改成有缩进的 JSON。并发取拦截清单返回相同的新版本，仍服从持有人禁令。七天内不重复问被拒的路径。 |
| 借用检查登录时也能取消 | 首次检查期间取消，立即返回。让原检查在新等待建立后才返回，新的等待仍能收到登录成功。两个请求一起等，一次检查报错也不影响另一个。 |
| 命令审批及时答复只通知原调用 | 在发卡期间立即批准、拒绝、延后处理拒绝和撤回。核对单次批准只消费一次，不产生重试消息。发卡失败不留监听，超时后答应仍唤醒一次。 |
| 同一轮相同命令同时申请只发一张卡 | 让两次相同申请同时查到没有卡，核对只发一张。答应一次只有一个通过，拒绝都不通过。不同目标、运行和审批链互不合并。发卡失败后能再次申请。 |
| 凭据和浏览器确认 | 在发卡过程中答应、拒绝或撤销。用假浏览器看共享查询和登录设定只派发一次，撤权后不再派发。同步和异步批准借用都只产生一份资料挂载，收回时未放行的写请求停止。在答复保存后、挂载前撤销令牌，保留答复，立即结束等待，不借出资料。 |
| 借用命令启动前的复核 | 让假程序启动后写标记。写入借用状态时撤回共享或加上持有人的禁止规则，标记都不出现。仍共享时只执行一次。 |
| 多路报错先核对认证和服务故障 | 交叉测试 HTTP、JSON、MCP、两路输出和两种退出状态。认证、限流、本机错误、连接失败和服务故障优先于通用拒绝。保留真实申请链接，示例、进度和业务数据不触发借用。 |
| 动态只读查询借用本人的登录 | 成员缺登录或查询被拒，已共享且打开直接借和本人兜底。插件标明可借的只读查询资源，预检未知或只能核实部分权限时直接尝试，不写入已授权记录。核对明确无权、取消共享、访客和写入均不放宽。逐条审批只接受持有人批准，拒绝后同一查询不重复打扰。 |
| 动态只读查询可请原插件复核 | 补报动态拒绝后核对插件身份、操作、资源、出借范围和持有人选择。检查两种执行入口，旧回调预检失败后只有新的权限说明才能补查，执行过、取消和在途不放回名额。 |
| 借用候选在各数据库的顺序 | `credential-sharing.test.ts` 和 `credential-execution.test.ts` 比对无记录、已确认、有拒绝和最近用过的账号。SQLite、PostgreSQL 和 MySQL 的选人顺序一致，已知拒绝的候选不参与。 |
| 任务列表和两路结果冲突 | `command-error.test.ts` 和 `credential-report.test.ts` 核对带标题的记录、逐行 JSON、单独的失败响应和进度提示。两路冲突调换顺序，有无换行都不换登录，原始输出保留。 |
| 并发命令的结果顺序 | `credential-outcome.test.ts` 暂停一次插件判断或补报，先让同参数的新结果到达。核对普通、动态、先成功后拒绝、不同参数及历史记录淘汰，旧结果都不能重新成为最新一条。 |
| 只读兜底复查和命令报错 | 旧拒绝符合条件才预检已共享本人的资源，复查后完整命令也要核验。拒绝仍有效、撤回、只给提示或规则需审批时不自动借。两路明确拒绝且能拼回完整输出时可重查，认证失败、限流和本机错误仍优先。 |
| 只读声明与本次操作冲突 | 同一只读前缀下，普通查询仍按原设置借用，明确写入的参数不自动借。本人认定优先。插件不允许出借时，普通同事轮仍可请本人批准一次，用完再问，按轮授权和拒绝规则仍然有效。 |
| 读取权限的复核 | 只返回允许提示、预检中撤销、已知本人无权时不执行。无预检也跳过已知拒绝的资源，保留其他已共享资源的兜底。 |
| 只读声明和带值的全局选项 | 带点的选项名同样测试，拒绝首尾点和连续点。对照带值选项分写和连写、开关、完整参数、插件判读、旧回调、重复同值与异值、选项结束符。核对实际执行人。读操作已有确认但条件资源仍不确定时不能退回无资源兜底。插件明确报无权时，本人和成员都能看到歧义提示，保留申请链接。核对成员查询未记为待审批写入，已确认的写入仍需批准。 |
| 成员只读兜底的兼容性 | 模拟缩进 JSON、同向末行 403 和服务资源路径，核对直接执行和垫片上报。旧只读回调、无资源或无预检可走原有共享兜底。撤回共享、无读取证明、退出零或输出冲突时不走此路。 |
| 命令的结果和报错分开输出 | 连续输出进度和 JSON 后再报 401、503 或本机文件打开失败，不预检、不借用、不记录资源无权。覆盖读取被拒后又报认证或限流原因码、错误先于 JSON 到达、两路输出粘在同一行、结果残缺和长错误流。明确的冲突不发报告提示，单独的错误流不能新增借用。出借人的诊断详情不进入借用者的返回值和运行事件。 |
| 命令审批同时借出登录 | 本人批准写明借出的命令卡，不再发第二张卡，核对一次执行、一次审计。已经批准但未使用的卡不能让其他程序、目录或取消了审批规则的新调用借到登录。 |
| 失败后的重查时机 | 让预检等到新结果、旧编号失效或本轮令牌撤销，确认不会再用另一份登录执行。代跑失败保留原错误，不覆盖后来成功的结果。覆盖限流、令牌过期和本机文件拒绝访问。 |
| 命令入口和工具范围 | 使宿主、沙箱工作目录、保护垫片分别提供不同的命令。只推荐执行器信任且规则可见的唯一入口。拒绝、回放和只读调查不会重新得到已去掉的命令工具。 |
| 借本人登录代跑一条命令 | 用临时 HOME 和测试程序核对目录、单文件登录都能更新。同级 AI 配置、另一份登录、关联仓库和批准过的日常目录不可见，移除登录声明后不能沿用。 |
| 会话复用和托管收件 | 同一成员换登录后不能接回，环境键顺序不影响接回。前台读写空间或额外 MCP 服务变化时不复用原进程。重启后直接完成、上下文满后续接两种情况，文件和收件事件各一次。 |
| 接回前核对运行权限 | 接回复用原进程、只收到一次提示。模拟撤销目录授权或成员停用，确认无法接回。覆盖自动选账号、按类别借用和成员空间后台任务，云端后端被替换时不启动本地命令。 |
| 会话的辅助进程 | 假后端一次初始化完成旧会话分页查找、重试和恢复。真实沙箱下模型重查、归档和断线删除不能读被隐藏的目录，成员出网按代理规则执行，辅助进程没有本轮工具令牌。 |
| 仓库命令交接与旧工作树 | 检查脚本分别遇到分支前进、暂存变化，均返回非零，宿主改动还在，已验证的提交可查。评审在沙箱中看到修改和新增文件。旧工作树复用、重建和再次续跑都检查登记。 |
| 本人交办的仓库脚本 | `require` 选中编码后，装依赖、检查均记 `executor=sandbox`，检查读得到装好的文件，提交回到原工作树。命令看不到服务密钥、AI 登录和别的仓库，写主目录不落到宿主。排除编码后保留原执行位置，空间角色交办仍强制隔离。原型快检按所属运行种类判断。不能提交的脚本仍能看 Git 状态，看不到远端地址，也写不了 Git 配置。旧工作区续轮保留改动，宿主不跑工作树内的钩子 |
| 沙箱里的同名程序 | 隐藏 PATH 中第一份程序，第二份同名程序不得代替它通过或被启动。只在可写目录里的程序报执行器无可信入口。版本管理器结果未确认单列。 |
| 启动预检后的可写目录 | 在本人只读、本人编码、成员编码三种运行中移除附加目录。确认仅启动一次、目录不再传给 CLI、只读工作区保留原有限制。另测脚本启动的 CLI 检查入口。 |
| 通过 Node 读取命令行额度 | 用假脚本收取额度请求，核对启动参数和返回的用量。相对路径、内联脚本和多余的启动参数都不能用作入口。 |
| 同一登录的两种启动方式 | 共用登录的 ACP 与原生 CLI 生成两份计划。后端只退出 0、漏写一个目录都算失败，带空格的路径可用。只读会话不给额外写目录，登录和状态目录不传给 CLI。 |
| 兼容矩阵的设置更新和程序入口 | 同一登录下配置两份程序和脚本，检查文件消失、执行位改变、同名不同安装、无自检入口。检查中连续改设置又改回、同时手动重查，只交回最终设置对应的报告。超时后释放挂载，下次重试。 |
| 本人沙箱的运行观察 | 假 ACP 启动和复用、降级、同轮多次尝试、旧提示和缺记录分别核对。列表按组去重，总计按运行去重，不输出真实路径、命令、账号或自由文本。不重放运行。参数、配置、连接和读取失败时不回显输入或连接信息。 |
| 本人额外可写目录只给本人的普通任务 | 在假主目录放入额外可写目录和按成员、空间、全部批准的三个目录。成员能写回自己的工作区和三个授权目录，额外目录只有本人的普通运行能写回。受限运行两类目录都不带。 |
| 按实际任务筛选沙箱 | 让第二个助手借用问答提示词，计划应是 `pair-second`。编码里的主审和检查仍算评审。复盘评判只留一条只读计划，旧记录的状态只在事件列标记也能归类。 |
| 强制隔离本人的规则脚本和预查 | 用假主目录跑规则、预查和唤醒。脚本能读事件，不能读两份模拟登录。执行器只拿获准的一份，命令被拒仍返回 126。检查超时、取消、清理、隔离不可用、筛选排除和普通模式。 |
| 沙箱清单按服务登记的任务显示 | 核对设置读写均给出内核和模块登记的任务，清单去重，旧服务和旧选项可用。桌面和手机延迟首次保存，连续选两项，两项和旧值都保留。 |
| 本人命令执行器沿用本轮只读工作区 | 给评审工作区、其中的目录和外部单个文件读写权，再给外部参考目录只读权。受保护命令能查参考并写回外部文件，不能写回工作区和参考目录。核对授权记录及降级后的执行结果。 |
| 成员评审与挂载授权 | `sandbox-grants.test.ts` 用假成员和真实沙箱验证授权与工作树重叠时，助手和命令都不能改写源码，仍可写获准的忽略目录和外部报告。核对嵌套只读目录、使用计数和命令单独只读的情况。 |
| 评审缓存与只读授权 | `own-sandbox.test.ts` 和 `placement.test.ts` 核对同目录、父目录和嵌套的只读授权，再用两棵工作树核对忽略链接。源码、子模块和 Git 对象保持只读，普通构建缓存和允许的外部缓存仍能用。 |
| 切换沙箱后的会话清理 | `session-cleanup.test.ts` 和 `doubao-cli.test.ts` 用假后端验证关闭后切换为强制、沙箱不可用后恢复、丢失工作目录及缺少运行记录。查找、列表、删除和归档都看不到私有标记，不带工具令牌。 |
| 只读视图的启动和收尾 | `sandbox-home.test.ts` 用循环链接和启动失败检查错误保留与目录回收，模拟提前卸载、路径复用和重复关闭，验证新的只读视图仍能读取。 |
| 只读工作区重建目录 | 放入已有文件，分别用本人和受限身份清空并重建同名目录。宿主仍有原文件，下次只看到原件。本人主目录的缓存单独保留。检查报告能指出原件被删或改动写回。 |
| 外置身份层的目录授权 | 给父目录读写权限，其他子目录仍可写。身份层及其下级不能授权，不能通过软链接、临时目录、第二个挂载名或命令映射打开。目录权限异常时拒绝挂载上级。 |
| 独立试验与会话观察 | 设置假的两种外库连接后检查不触发服务数据库入口，临时库有报告且试验后删除。假 CLI 列计划和算指纹不留启动标记，显式能力探测仍有效。首条会话和状态仅带一份计划，切换环境算混合，不显示会话标识。 |
| 后端程序与受保护命令的路径 | 假 ACP、CLI 和服务各装同名程序时，后端用配置的目录，受保护命令仍经闸门。空目录、相对目录和同名文件夹不能冒充程序。全类型核对不启动规则里的程序，找不到可信入口记失败，转发目标不明记跳过。 |
| 本人全类型试验 | `node scripts/sandbox-gate.ts --assess-all` 只在临时设置里使用 require 并清空种类筛选。两种本人工作目录都能读到临时补丁且无法写回。缺少清单或资料视图、计划不可用、漏掉服务上次的后端、原有失败均返回非零。新旧登记合并去重，手动登记过的程序不启动，缺少遮罩清单时只查位置。试验中断也清理临时目录，正式配置不变 | `test/kernel/agent/sandbox/conformance-gate.test.ts`、`sandbox-conformance.test.ts` |
| 命令安装与启动 | 登记超过 12 个程序，查全每个位置，分列宿主缺失和仅沙箱缺失。抽查启动受阻记失败，不认版本参数的单列，不记录程序输出。旧清单缺少遮罩时只查位置 | `test/kernel/agent/sandbox/conformance-gate.test.ts` |
| 兼容矩阵跑一遍 | 支持 bubblewrap、本人沙箱打开的机器上，服务启动 3 分钟后且没有运行在跑：`GET /api/security/sandbox` 的 `conformance` 里有 `own-rw`、`own-ro`、`account`、`executor` 和每个已装后端的计划，每项是 `ok`、`fail` 或带原因的 `skipped` | `test/kernel/agent/sandbox/sandbox-conformance.test.ts`；常驻服务器手动 |
| 代跑和访客的计划 | 矩阵里有 `lent`、`lent-member`、`guest`：HOME 写得进、真实 HOME 里没有留下，登录文件看不到；用本人登录代跑的命令写没声明的缓存也能做完 | `sandbox-conformance.test.ts`、`credential-execution.test.ts`、`sandbox-home.test.ts`（Linux） |
| 更新前把关 | 新代码让一项原来能过的检查失败时更新：停在构建之前，列出是哪几项，服务没有重启；原来就不过的不挡；加 `--no-sandbox-check` 照常更新 | `test/kernel/agent/sandbox/conformance-gate.test.ts`；真机手动 |
| 重跑的时机 | 改一项沙箱设置并保存，`conformance.stale` 先变 `true`，后台重跑后变回 `false`；升级后端或 bubblewrap 后下一次定时检查重跑；`POST /api/security/sandbox/conformance` 本人可手动重跑并写审计，成员 403 | 同上 |
| 有一项失败 | 本人收到一条通知和问题记录，写明计划、检查项和原因；重跑或升级后还是这几项不再通知，原因变了、或修好后又坏了再通知（2026-12-16） | `test/kernel/agent/sandbox/sandbox-conformance.test.ts` |
| 一个程序多个名字 | PATH 上有工具管理器的垫片目录、其中一个名字是受保护命令时：成员沙箱里运行同一目录下不受保护的名字（如 `python3 --version`）几秒内正常结束，不卡到超时；受保护的名字仍进闸门；矩阵的 `multi-name` 一项通过（2026-12-16） | `test/kernel/agent/commands/channel/command-mounts.test.ts`；真机看矩阵结果 |
| 不留痕迹 | 跑完后数据目录的 `sandbox/conformance/` 是空的，HOME 下没有 `.omem-conformance-*`，临时的产物目录和运行目录已删 | 同上 |
| 机器不支持沙箱 | `conformance.available` 是 `false` 并带原因，`omem diag` 写“这台机器不能用” | 同上 |
| 被挡的路径发授权卡 | 成员账号沙箱里的命令读工作区外的一个普通目录，报告 `report_command_trouble(kind=sandbox)`：本人收到卡，写明谁的运行、哪个程序、读还是写、路径。读的报告有“让他的运行可以读”“这个空间的运行都可以读”“不行”，写的报告多一项读写；本人自己的运行主语是“我” | `test/kernel/agent/commands/command-trouble.test.ts`、`test/kernel/agent/sandbox/sandbox-grants.test.ts` |
| 同意之后 | `sandbox_grants` 多一条对应范围和权限的记录，审计有 `sandbox.grant`，原运行多一条事件。下一轮这个成员的运行挂上这个目录，再问同一路径时回答带“这是本人授权的目录”，命中次数每轮只加一次 | `test/kernel/agent/sandbox/sandbox-grants.test.ts` |
| 不重复打扰 | 同一路径还在等回答时不再发卡；选“不行”后七天内不再发，过了七天再报告会重新问 | 同上 |
| 不能授权的位置 | `~/.ssh` 这类登录位置和它的上级（`~/.config`）、下级，指向登录目录的符号链接，凭据插件的状态目录，隐藏目录，omem 数据目录和成员账号目录，HOME 根，`/`，`/proc`，主机 `/tmp`：不发卡，只说明原因。读写授权对 `/etc` 这类系统目录拒绝 | 同上 |
| 授权后改了登录声明 | 把已授权的目录声明成登录路径，下一轮这条授权被跳过，记录还在、可以撤销 | 同上 |
| 目录不存在 | 本轮跳过该路径，本人沙箱在运行开头说明，成员沙箱记一条运行事件。目录补建后下一轮挂上。路径缺失、生效或撤销时，成员的 Agent 都能进入原工作目录，受保护命令保留原有读写范围 | 同上 |
| 临时文件与凭据 | 本人和成员报告临时文件或凭据写入失败，均不发开放路径的卡。旧卡不能批准临时文件。只有本人凭据的实际失败记录与插件相符时才检查登录 | `test/kernel/agent/commands/command-trouble.test.ts`、`test/kernel/agent/credentials/credential-report.test.ts`、`test/kernel/agent/sandbox/sandbox-grants.test.ts` |
| 沙箱自动恢复 | 批准后立即试挂载，不记命中。附加挂载失败时只启动一次任务，受保护命令也去掉附加权限。去掉只读挂载会扩大写权限时停止。预检时撤销授权或取消运行均生效 | `test/kernel/agent/sandbox/sandbox-recovery.test.ts` |
| 相同沙箱持续失败 | 相同配置连续两次因同一问题失败，暂停一分钟。其他工作目录可用。定期探测通过后恢复，隔离能力检测失败也可重新检测 | 同上 |
| 成员沙箱启动失败 | 同一后端配置有多个候选模型时，本轮只尝试启动一次。对话和后台任务仍可换到其他允许的后端 | `test/kernel/agent/accounts/member-ai.test.ts`、`test/kernel/agent/accounts/agent-accounts.test.ts` |
| 撤销 | `DELETE /api/security/sandbox/grants/:id` 后下一轮不再挂载，审计有 `sandbox.grant.revoke`；成员会话调这两个接口 403 | 同上 |
| 受限的运行 | 访客轮次报告沙箱挡路径直接被拒、不发卡；访客轮次和影子运行不带本人的授权挂载 | `test/kernel/agent/commands/command-trouble.test.ts` |
| 设备间同步 | 全量快照和增量拉取都不带 `sandbox_grants`，覆盖本机数据后这张表保留本机的 | `test/kernel/peers/pull-complete.test.ts` |
| 判定表 | 每条出路至少一个正例，每个事实有“只改它就换出路”的例子；枚举 6144 种组合，写操作没有本人批准不走别人的登录、不能借的调用不走别人的登录、访客和出借关闭时没有借用出路 | `test/kernel/agent/credentials/credential-route.test.ts` |
| 借登录跑的命令交回文件 | 假命令在一次性目录里写普通文件、符号链接和顶层点文件：退出后只有普通文件出现在本轮 `/tmp/lent-output/<随机名>/`，权限 0600，输出末尾列出路径，运行事件记个数和字节；凭据状态文件和指向它的链接没有带回 | `test/kernel/agent/credentials/lent-output.test.ts` |
| 交回的限额和退路 | 超过 50 个、单个 20 MB、合计 100 MB 的跳过并说明有几个没交回；没开沙箱时放运行目录的 `scratch/lent-output/`；开了沙箱却拿不到本轮私有 `/tmp` 时保持“请用重定向”的提示 | 同上 |
| 不能借的调用不重跑 | 插件 `describe` 标 `lendable: false`、命令又命中静态只读声明：成员的失败原因认不出时，结果上报不返回 `retryUnknown`，不用本人登录重跑 | 同上 |
| 三类沙箱的挂载快照 | 五组固定的假目录输入（可写、只读、出网代理、授权挂载、命令状态目录）下，本人沙箱、成员账号沙箱、执行器生成的 bubblewrap 参数和环境与快照逐项相同；借登录的一次性空工作区不带本轮目录和授权 | `test/kernel/agent/sandbox/mount-plan-golden.test.ts` |
| 执行器里用得到本轮目录 | 成员经符号链接访问数据目录。本人和成员的 Agent 分别进 `$OMEM_RUN_DIR`，经命令垫片和执行器写草稿与产物：执行器看到的两个路径和当前目录与 Agent 一致，Agent 和宿主都读得到写出的文件；兼容矩阵里执行器计划的 `run-dir`、`artifacts` 是 `ok` | `test/kernel/agent/commands/executor-run-dirs.test.ts`、`test/kernel/agent/sandbox/sandbox-conformance.test.ts` |

| 操作认定卡 | 本人打开 设置 → 安全：“操作认定”卡里待认定的排最前，标题旁写“N 条待认定”；每行有名称、等宽的操作键（长键一行省略、悬停看全、可复制）、插件说的理由、来源（审批卡片或这里）、见过几次、只读的还写按只读直接跑了几次；超过 6 条出现按状态和插件的筛选与搜索 | `test/kernel/agent/operations/web-operation-facts.test.ts`；`doc-screens.ts --serve` 打开 `#/settings?card=operation-facts` |
| 在设置里改认定 | 点“认定为只读 / 认定为写操作 / 撤销认定”后 `PUT /api/security/operation-facts` 只带这一条，列表换成服务端返回的，来源变成“你在这里认定”；被拒时原因写在那一行下面 | 同上，手动 |
| 写动词先确认 | 操作键含 create、update、delete、send、remove、insert、write、modify、patch、publish、submit、deploy（按词，驼峰拆开）时，点“认定为只读”先弹确认，取消不发请求；`updates.list`、`sender.show` 不弹 | `test/kernel/agent/operations/web-operation-facts.test.ts`；手动 |
| 空的认定列表 | 没有任何操作时卡片说明这里列什么、条目怎么来（插件说不准的调用、在审批卡片上选过只读或写操作的） | 手动 |
| 挂载授权列表 | 运行的沙箱卡里“挂载授权”列生效中的授权：路径、只读或读写、你的 / 某人的 / 某空间的 / 所有运行、哪天同意、来自哪次运行（有就链过去）、Agent 的原因、挂过几次和最近一次；点“撤销”先确认，确认后这一行移到“最近撤销的”里；没有授权时说明在“沙箱挡住了路径”的卡片上同意后会出现在这里 | `test/kernel/agent/sandbox/web-sandbox.test.ts`；手动 |
| 兼容矩阵 | 有结果时一行写什么时候跑的、用时、通过 / 失败 / 跳过几项（只有失败数标红），过期时写“之后升级过或改过设置，等重跑”；有失败的计划排前面并展开，组里失败在前、跳过在后，每项有名字和原因；`available` 为假时写原因；还没跑过时说明服务启动几分钟后在空闲时跑 | `test/kernel/agent/sandbox/web-sandbox.test.ts`、`test/kernel/agent/sandbox/sandbox-conformance.test.ts`（结果带检查项名字）；手动 |
| 重新检查 | 点“重新检查”后按钮禁用并显示“检查中… N 秒”，过 10 秒下面说明最多两分钟；完成后换成新结果，失败时写原因 | 手动（演示里把 `POST /api/security/sandbox/conformance` 延迟 12 秒） |
| 网页上的命令审批选项 | `command-gate` 的审批带选项时，网页卡片按顺序画每个选项（第一个是主按钮），点第 N 个发 `{ approved: true, choice: N }`，“拒绝”发 `{ approved: false, text? }`；回执里有写动词的提醒时以红色提示显示；没有选项的审批仍是“批准 / 拒绝”；沙箱挂载卡（普通提问）照常画选项 | 手动：`doc-screens.ts --serve` 打印的两张卡片 |
| HOME 链接与旧数据目录 | HOME 是符号链接，数据目录经该链接访问；预建 `remote/profiles/默认/`、`remote/profiles/@member/`、`accounts/`、`library/`、`artifacts/`、`runs/`、`sandbox/` 和有文件的 `secrets/`，两个浏览器资料各有文件；本人沙箱 prefer、writable/hidden 为空、有 includeKinds，出网 all-sandboxed，假凭据插件声明 12 个状态目录和 2 个文件。`own-rw`、`own-ro`、`account`、`executor` 均为 done，合成后端计划也为 done。 | `test/kernel/agent/sandbox/sandbox-conformance.test.ts`，真实 bubblewrap |
| 成员 Git 工作区经 HOME 链接访问 | 首次准备时挂载真实的私有 Git 目录和只读指针；沙箱内能解析原提交、正常创建私有提交。模拟旧别名指针后再次准备，指针恢复真实路径，成员的 HEAD、暂存区、接收登记、宿主原 Git 指针和分支不变；沙箱仍能读取私有提交。 | `test/context/work/workspace-mounts.test.ts`，真实 bubblewrap |
| 检查失败白名单 | 两个新 HOME 故意缺 Git 作者名，只允许 own-rw 的 git-commit 因空作者名 fail；旧数据夹具配置虚构 Git 作者，所有检查禁止 fail。跳过只允许缺缓存、缺可选 Python、没有工作目录层、合成后端没有命令沙箱入口，并检查具体原因。 | 同上 |
| 真实启动链对照 | 同一个旧数据夹具经 prepareRun、launchRun、launch 启动 Node 探针，确实得到本人沙箱并退出 0；不调用模型或真实后端。 | 同上 |
| 错误通知 | 只有 error 时标题和正文写计划没能跑起来，列计划和原因；只有 fail 时维持检查失败通知；同时有两者时在同一通知中分别列出。重复运行同一组结果只存一条通知。 | 同上，3 种通知夹具 |
| 结束与准备失败清理 | 完成后 HOME、runs、artifacts/inbox 的目录条目与运行前一致；sandbox/conformance 无矩阵目录。准备垫片失败、执行器挂载规划失败、后端第二个 box 失败时也清理已创建的目录。 | 同上 |
| 不带工具的启动 | 同一个旧数据夹具走没有 context 和 MCP 的 `launchRun`（宿主给它加命令垫片并遮住桌面相关目录）：沙箱能启动，数据目录的只读视图里浏览器资料目录在但是空的 | `test/kernel/agent/sandbox/sandbox-conformance.test.ts`，真实 bubblewrap |

## 个人技能与晋升（2026-12-11，docs/v2/context/personal-skills.md）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 各人的技能互相看不到 | 小王存的技能，小林和本人的 `list_skills`、`read_skill` 都没有；团队技能列表里也没有 | `test/context/skills/personal-skills.test.ts`、`test/context/skills/personal-skills-tools.test.ts` |
| 成员在自己的对话里存 | 没有管理权限的成员调 `save_skill` 不填 `scope`：存进他的个人层，提交记 `agent: … for <他>`，他收到一条通知，本人没有通知 | `test/context/skills/personal-skills-tools.test.ts` |
| 不能存的情况 | 后台运行、没被打开“建自己的技能”的成员、带 `agent` 或脚本文件的：拒绝并说明。本人关掉开关后，他已有的技能不再出现在目录里 | 同上 |
| 规则为成员使用技能 | 临时库里先用本人和成员各自查看，再切为成员做、撤销访问和切回本人。双方个人技能都不带入，普通成员只能读共同范围内已发布的说明和普通参考文件。准备运行前已切换时也过滤目录、挂载和推荐。撤销查看权限后不再提示。切回时已开始的技能和档案查询仍按调用时的范围返回 | `test/context/skills/personal-skills-tools.test.ts`、`test/kernel/agent/accounts/member-agent-tools.test.ts`、`test/context/profiles/profiles.test.ts` |
| 为成员保存团队技能 | 只有双方都有管理权才允许。不能用个人录制，不能改范围外的技能，混合批次、整组开关和直接生效的技能提议也要拦。只借登录时仍用本人范围 | `test/context/skills/personal-skills-tools.test.ts` |
| 重名和上限 | 新建时和团队技能、技能分组同名被拒；之后出现同名团队技能时个人的标成被盖住、不进目录；成员超过 30 个、正文超 20 KB、references 合计超 200 KB 被拒；任何人存 `browser/steps.json` 被拒 | `test/context/skills/personal-skills.test.ts` |
| 删掉的不再自己存 | 他删掉助手写的个人技能后，助手同样的内容再存被拒；带 `owner_request` 时可以 | `test/context/skills/personal-skills-tools.test.ts` |
| 本人收回团队技能 | 挂在档案、内置角色、空间上的被拒并列出位置；没挂的移到本人的个人层，团队里不再有 | `test/context/skills/personal-skills.test.ts` |
| 提给一个空间 | 落点是他读不到的空间被拒；正文引用了他个人空间的材料被拒并指出引用；通过后有一条 `share` 提议，没有本地管理者时由有该空间管理权的人收到通知，进化页那条不能“接着改” | `test/context/skills/personal-skills-tools.test.ts` |
| 改名采纳 | `apply` 带 `name`：团队里是新名字，挂到那个空间，他的个人副本没了，他收到“被采纳了” | 同上 |
| 不采纳 | `reject` 带原因：他收到“没有被采纳”和原因，技能还是他自己的 | 同上 |
| 自己能管技能的人提 | 本人把自己的个人技能提给全库：直接变成团队技能，没有提议 | 同上 |
| 成员改团队技能 | 团队技能不变，留成技能提议，本人收到通知；采纳后生效并通知他；成员新建团队技能被拒并提示存成个人的 | 同上 |
| 管理员离线 | 让成员提给项目 A。空间管理者从通知打开，看到确认过的正文和附件，不能改卡面或换到全库。采纳后只挂到项目 A，结果只通知提议人 | `test/kernel/skill-share-review.test.ts` |
| 多人待办与撤权 | 两位管理者都有待办。撤掉一人，另加一人。只有仍有权限的原收件人看得到详情、收到到期提醒、能决定。另一人不能重复回答 | 同上 |
| 版本与引用 | 提交后改个人附件、撤掉提议人空间权限，或试图改成带有私人引用的正文。采纳失败，不改个人和团队技能。重新提交后旧卡失效 | 同上 |
| 空间挂载的读过滤 | 技能挂在小王读不到的空间上：他的 `read_skill` 返回没有这个技能，`list_skills` 不列；本人照常能读 | 同上 |
| 用量和三类提示 | 同一次运行读几次只记一次；用得多的问他本人且只问一次；两个人说明相近的技能告诉本人；和团队技能相近的告诉他；一晚最多 10 条；关掉 `agents.skillPromote.enabled` 不发 | `test/context/skills/skill-promote.test.ts` |
| 真实模型：存成我的技能 | 演示成员对助手说“把刚才整理周报的步骤存成我的技能”：用 `save_skill` 存进个人层，说明写得下次能被找到；回复里告诉他只有他的运行会用到 | 手动，演示数据 |
| 真实模型：偏好不建技能 | 他说“周报以后都按项目分段”：存成记忆，没有另建技能 | 手动 |
| 真实模型提给团队 | 成员说“这个给项目 A 用”。助手给他看通用版，确认前不提交。确认后调 `share_skill`，只有项目管理者收到提议。采纳前保留个人技能 | Codex 通过 MCP 跑过未确认与已确认两例，虚构团队 |

### 模块搬迁（重构第 2 期，2026-12-12）

| 验什么 | 操作 | 预期 |
| --- | --- | --- |
| 旧分支对齐 | `pnpm exec vitest run test/structure` | 预览不落盘，已有目标文件不会被覆盖。重跑只修新增引用，旧目录和已搬走的测试不能重新出现 |
| 已迁批次 | `node scripts/restructure/move-module.ts --all --check` | 29 批均无待移动文件或待改写路径。单文件规则优先于目录规则 |
| 体量和依赖 | `node scripts/structure-inventory.ts` 和 `node scripts/structure-layers.ts` | `dirs` 和 `files` 为空。目录上限 25、文件上限 800，越层引入、本人引用和直接引入渠道的文件不超基线 |
| 界面设计、流程和 Pair | `pnpm exec vitest run test/loops/uidesign test/loops/flows test/loops/chat/pair test/loops/insights test/threads.test.ts test/context/work/work-web.test.ts test/loops/coding/web-code-work.test.ts` | 原型和技能路径可用，流程夹具能启动，帮查、检查、盯进展和双答的会话与统计行为不变 |
| 网页入口 | `pnpm run build` 后用 `node scripts/doc-screens.ts --serve` 的示例商城。用 `scripts/screens.ts` 看设计四页、流程定义、事项流程、Pair 对话和设置 | 1440 和 390 宽度下原地址可用，按需加载的组件无报错或溢出，账号、设置和数据页中的模块入口仍可用 |
| 分段登记工具 | `pnpm exec vitest run test/structure/move-tools.test.ts test/loops/learn test/loops/improve/evolution.test.ts test/loops/improve/behavior-changes.test.ts test/kernel/tools/tool-help.test.ts test/kernel/identity/permissions.test.ts` | 工具顺序、多行文案和动态引入保留，学习目标的空间检查、进化记录的权限和原有分组不变 |
| 模块与角色 | `pnpm exec vitest run test/kernel/module-off.test.ts test/kernel/module-roles.test.ts test/kernel/module-code-boundaries.test.ts test/kernel/agent/role-tools.test.ts` | 开关和重新启用行为一致，Node 直接加载组装、流程和编码入口时无循环初始化错误 |
| 发布包 | `pnpm run build` 后运行 `npm pack --dry-run --json \| node scripts/restructure/check-package.ts`。缺项回归见 `test/structure/check-package.test.ts` | 包含源码对应的角色说明和共用说明。缺少主站或内置插件的网页入口、SDK 运行文件、SQLite 基线、外部数据库的核心或模块迁移脚本、PostgreSQL 检测清单时，检查失败并列出路径。构建版能读取 StartLux 工程、PostgreSQL 基线和驱动清单，升级脚本能加载新驱动 |
| 内置插件 | `pnpm exec vitest run test/kernel/module-off.test.ts test/kernel/modules/plugin-dev.test.ts test/kernel/modules/plugin-install.test.ts test/kernel/modules/plugin-pack.test.ts test/loops/uidesign/uidesign-promote.test.ts`。另在空数据目录用发布包启动 | 设计模块加载 3 份档案和 5 个技能。库里缺转正检查表时仍能从模块读取。关掉模块后其他插件不能占用它的名字。英语插件能登记工具和每日学习规则，规则默认关闭 |
| 启动与业务行为 | `pnpm exec vitest run test/app test/adapters test/context test/loops test/kernel test/esm.test.ts` | Node 可直接加载各入口，模块开关、模拟调用、资源和夹具仍可用 |
| SQL 检查 | `pnpm exec vitest run test/kernel/db/dialect/sql-inventory.test.ts test/kernel/db/postgres/sql-pg-check.test.ts test/kernel/db/coverage/sql-record-coverage.test.ts` | 计数不涨，生成的基线逐字节一致，测试覆盖率能区分各子目录下的同名文件 |
| 检索评测 | `pnpm exec vitest run test/context/search/text-index/text-index-eval.test.ts` | Node 原生加载时能替换全文检索和排序入口。配有临时 PostgreSQL 和驱动时，排序对照运行 13 组 |
| 配套包 | `pnpm --filter omem-figma-plugin run test`，`pnpm --filter omem-chrome run check` 和 `pnpm --filter omem-chrome run test:e2e` | Figma 命中构建、执行器和任务通道三份测试。扩展能收起再恢复标签页、保留分组，撤销不重复打开 |
| 全量验收 | `pnpm run check` | 类型检查、测试、主站和插件构建通过。Linux 上按 CI 安装沙箱依赖，飞书调用继续用假客户端 |

### 全库落点和学习、洞察的开关（重构第 4、6 期，2026-12-15）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 没指定全库 | 全库判断在没指定时返回 409，提示管理员先指定；记忆、Wiki、口径、材料提到全库同样 409 | `test/kernel/proposals/library/library-target.test.ts`、`library-promotions.test.ts` |
| 指定全库 | 只有 `settings.manage` 能改 `members.librarySpace`；个人空间、交办工作区、挂着仓库的空间被拒；保存后活跃成员成为读者，待批准和停用的不补，批准或恢复时补上 | 同上、`library-readers.test.ts` |
| 全库下挂仓库 | 经网页、命令行、编码工具把仓库挂到全库空间下都被拒，不留半建成的空间和目录 | 同上 |
| 四种提到全库（P13c） | 团队空间的记忆、Wiki 页、口径、材料条目各提一条到全库：决定名单是有 `settings.manage` 的人，全库空间的管理者、源空间的管理者都不能采纳（看不到待决定的提议）；能管理设置的人采纳后，成果在全库空间，不在源空间的普通成员能读成果和已采纳的提议。个人内容直接提到全库被拒；读不到源空间的人提不了 | `test/kernel/proposals/library/library-promotions.test.ts` |
| 全库提议的边界 | 全库换了空间后旧提议采纳 409；受限口径提到全库 422；材料没有原主人的 `reshare: "library"` 时 403，空间编辑（不是管理者）提不了，同一原件已在全库 409；原主人收回全库条目后经它读显示已撤销，团队空间的条目不受影响；限定空间的任务不能把它可写范围外的空间内容提到全库 | 同上 |
| 对话里提到全库 | 本人在网页对话里让主助手把团队空间的一条记忆提到全库：主助手的工具清单里有 `propose_promotion`，提议待能管理设置的人决定，全库空间的管理者不在提问名单里；采纳后记忆在全库空间 | `test/kernel/proposals/library/library-chat.test.ts`（假 Agent） |
| 全库只读接口与换空间提示 | `GET /api/proposals/library` 没配时只回 `{configured:false}`，配了回空间 id 和名字，观察者也能读；换全库空间时 `PUT /api/settings` 的回答带 `formerLibrary`（旧空间还剩几个读者），读者行不删；第一次指定和没换时不带 | `test/kernel/proposals/library/library-http.test.ts` |
| 候选技能给决定人看 | 提交后详情里有描述、正文、附件，是提议人确认的那一版；之后改过只显示“需提议人重新确认” | `test/context/skills/proposals/hint-preview.test.ts` |
| 旧技能分享卡 | 映射接口只对卡上名单里、现在有决定权的人返回引用和版本；已答、过期、被替换的卡和改过的个人技能返回 409 | `test/context/skills/proposals/share-ask-mapping.test.ts` |
| 关掉学习、洞察 | `modules.disabled` 含 `learn` 或 `insights`：接口、定时（“学到了什么”）、远程命令不在，数据保留，再开恢复 | `test/loops/learn/module-learn-off.test.ts`、`test/loops/insights/module-insights-off.test.ts` |

### 内置模块的开关（重构第 1 期，2026-12-12）

| 场景 | 预期 | 怎么验 |
| --- | --- | --- |
| 默认 | 配置里不写 `modules`：设计模块的 20 个工具照常列出、能调用 | `test/kernel/modules.test.ts` |
| 关掉设计模块 | `modules.disabled` 含 `uidesign`，重启：`uidesign_*`、`figma_canvas_*` 不在登记表和运行的工具清单里，调用返回错误，四个工具分组和它在 `CORE_TOOLS` / `ROLE_TOOLS` / `CODE_STARTERS` 里的名字一起没了，别的工具不受影响；再用不含它的设置打开数据目录，这些都回来；启动日志有“模块 uidesign 已关闭”，不认识的 id 有一行提醒 | 同上 |
| 只改设置没重启 | 这个进程里什么都不变（工具照常能用），不会一半生效；不经启动流程的入口（`omem tool`）每次打开数据目录都按设置来 | 同上 |
| 依赖 | 被依赖的模块关着，依赖它的一起关并写明原因；依赖成环、id 重复时启动失败 | 同上（用测试里的假模块） |
| 只关关注 | 群消息跳过关注，旧批次不能发言，规则交接返回失败。会议记录照存，独立规则仍能旁听和总结。 | `test/loops/intake/module-intake-off.test.ts`、`test/loops/intake/listen-items.test.ts`、`test/adapters/channels/lark/meeting-answers.test.ts` |
| 只关规则 | 飞书仍记录进群成员，跳过进群事件。内置任务规则和插件规则都等重开后再导入，插件的 MCP 照常导入。 | `test/adapters/channels/lark/identity/guest-rules.test.ts`、`test/context/items/assigned-sweep.test.ts`、`test/kernel/modules/plugin-pack.test.ts` |
| 命令行开关模块 | 在空目录用 `omem modules disable coding` 后再 `enable uidesign`。只创建设置文件，列出依赖关系。关闭其他模块不会重复列出已经停用的模块，启用时说明哪个依赖仍关着。重复执行不改，未知 id 报错并列出可用的 | `test/kernel/modules.test.ts`，临时目录实跑 |
| 命令行读写记忆、事项 | 关掉模块或种类，`memory`、`memories`、`items`、`todo` 拒绝读写相应数据。只关 `lines` 时普通事项照常，列表不含工作线，`todo --kind line` 拒绝创建。再开后原工作线可见 | `test/app/cli-work.test.ts` |
| 模块配置 | 设计模块的旧配置读回不变；缺省时 `lintOnFinish`、`compareOnMigrated` 都开。保存别的设置和三方合并保留模块键及其他进程的改动；模块配置归清单声明的分区，错误类型和越权写入被拒 | `test/kernel/module-config.test.ts`（真实设置 HTTP 接口及配置读写） |
| 其他设置入口保存 | 设计模块开着或关着时，保存成员助手设置后 `lintOnFinish: false`、`compareOnMigrated: false` 和扩展字段在内存、文件及重新读取时都保留；公共 schema 再解析后保存其他设置也保留全部模块键 | `test/kernel/module-config.test.ts`（真实成员设置 HTTP 接口及配置读写） |
| 关闭模块的配置 | 关闭时设置接口不返回模块键，修改返回 400“模块已关闭”，混合请求全部拒绝；保存别的设置后文件原值仍在。重新打开后分区和配置恢复 | 同上 |
| 关闭设计模块的交付 | `modules.disabled` 含 `uidesign`：交付检查返回放行且不读取模块配置；假 ACP Agent 经 `finish_task` 将一项标成 `done`，不产生设计检查。原型记录 `migrated` 后跳过自动对照、不启动预览、不产生挂钩警告 | `test/kernel/module-config.test.ts`（真实宿主交付链及 ACP/MCP 桥接，Agent 为假进程；原型阶段入口） |
| 网页开关模块 | 有系统设置编辑权限的人 `PUT /api/context` 带 `{module:"wiki", enabled:false}`：返回里 Wiki“设置关、当前开、重启后关”，依赖它的工作近况“重启后关”并写明是被 Wiki 带下去的，Wiki 的种类重启后关；`config.json` 的 `modules.disabled` 多了 `wiki`，审计记一条 `modules.update`，重复提交不改也不再记；重启后当前状态和设置一致；普通成员 403，不认识的模块、同时带 `id` 和 `module` 400 | `test/kernel/modules/context-settings.test.ts`；演示数据上 1440 和 390 宽度截图、溢出检查，点一次关 Wiki 看确认框和状态 |
| 模块 CLI | 清单在解析前登记子命令；真实 `uidesign lint` 保持结果和退出码，关闭后退出 1 并提示“模块 uidesign 已关闭”；真实 `modules disable / enable` 只改 `modules.disabled`，模块设置保留 | 同上（真实 Node CLI 子进程）；`test/loops/uidesign/uidesign-lint-cli.test.ts` |
| 定时任务的开关 | 保存预设后立即核对定时开关，模块仍按当前状态运行。定义变化、限定空间或手动改过的任务保持原样，应用结果逐项说明原因。写配置失败时定时行恢复原样。带旧 `_presetScheduleIntent` 的配置能启动服务。<br>每小时或每天执行的任务停用三天后，手动或通过预设再启用。停用期间的任务不补跑，启用后漏跑的每日任务仍按原条件补一次。用 `--no-background` 启动后增删任务，定时器仍不开 | `test/kernel/runs/schedule-stagger.test.ts`、`test/kernel/runs/presets/`、`test/kernel/modules/preset-entry.test.ts`、`test/web/browser/context-settings.browser.test.ts` |
| 关着启动 | 在临时数据目录先生成简报和原型，再关掉设计模块启动。旧卡不能答，排队的原型与修复任务取消，工具、评审授权、接口和档案均不可用。重开后自定义档案恢复 | `test/kernel/module-off.test.ts`，包含独立进程、假 ACP、本地 CLI 和 MCP |
| 独立开关 Mock | 关闭后浏览器站点和 Mock 的旧地址返回 404，权限规则一起撤下，拉取仍包含 Mock 集和版本，提议留在本机 | 同上、`test/kernel/peers/pull-complete.test.ts` |
| 模块角色和定时任务 | 关闭后保留角色名、改过的文件和定时记录，停止触发。启动时取消该模块尚未到执行时间的任务，其他任务继续排队。重新启用只登记一次，不恢复已取消的任务 | `test/kernel/module-roles.test.ts`（测试模块） |
| 档案复盘关闭、再开 | 同一数据目录全开、关闭重启、再开：复盘接口 404 后恢复，当前助手自定义说明和挂载技能保留；用量为空、最近复盘时间保留且不读反馈；冲突合并 409，无冲突合并成功；夜间提议过期和个人技能提问继续、复盘停止；worker 重启取消已排队的复盘及角色合并 | `test/context/profiles/module-profiles-off.test.ts`，生产模块清单、真实 HTTP/提示词入口和独立 worker 子进程；反馈用测试处理器。点名 profiles、private-jobs、context-module-integration 和 modules 回归共 5 文件 31 用例通过，类型检查通过 |
| 技能模块关闭、再开 | `modules.disabled` 含 `skills`，重启：五个技能工具不在，技能目录、挂载、个人技能和相近技能都不进提示词，接口 404。内置技能不播种；技能的档案提议采纳返回 409、仍是待定；复盘直接改技能返回 409；`/skills`、`/approve skill` 回“技能模块已关闭”；接管开着时新账号目录不写入口，改分组不刷新 Agent 的技能目录；网页旁的上下文没有技能一组。再开后补播种，提议能采纳 | `test/context/skills/module-skills-off.test.ts` |
| 技能关着时角色自带的技能 | 技能模块关着：`researcher` 的环境说明里有 research 的全文（“角色自带的技能”一节），没有 `read_skill`，读不到别的技能；档案按自己的 `skills` 只带在用的（草稿、不存在的不带）；`wiki-planner` 正文里提到 wiki-writing 但没写进 `skills`，不带；把 `researcher` 的 `skills` 换成别的，带的跟着换。全开时没有这一节，提示词字节不变 | 同上；`test/kernel/agent/context-prompt-equivalence.test.ts` |
| 网页 | 开启时设计导航、推进工作里的设置卡、非个人空间设置、账号页配对和数据页统计都可见。关闭后五处消失，直达设计页回到首页，其他内容照常可用 | `test/kernel/identity/web-caps.test.ts`、`test/kernel/modules.test.ts`，演示数据在 1440 和 390 宽度各查开关两种状态 |
| 模块权限和接口 | 假模块默认启用，权限目录列出它，成员授权生效，公开接口跳过登录；`GET /api/modules` 需登录且成员可读。关闭后权限目录和规则都撤掉，对成员和主人均返回 false，授权行保留，重新启动接口返回 404；再打开全部恢复 | `test/kernel/module-routes.test.ts` |
| 关闭模块后保存权限 | 关闭假模块后，含其权限的既有全局角色仍能改名保存；成员能力接口读取覆盖、整份提交和回读均成功。将全局权限写入空间覆盖或空间角色、提交未知权限时仍被拒绝；关闭时授权为 false，重新打开后恢复 | `test/kernel/module-routes.test.ts`，真实角色保存和成员能力 HTTP 入口 |
| 交付检查 | 假模块的 `finishChecks` 可拦住交付，放行时说明进入任务时间线、回复进入工具结果；关闭后不再调用，重新打开恢复 | 同上，走真实 `callTool` 的 `finish_task` 入口 |
| 命名空间 | 权限项必须以模块 id 加点开头，接口规则必须在 `/api/<模块id>/` 下，兼容旧地址须在清单逐条列出请求方法和路径，错误声明在启动同步时抛错 | 同上 |
| 设计模块迁移 | 默认启用时原接口、权限、Figma 插件通道、样式修复、走查、统计和预览 Mock 的行为保持；关闭时所有设计路由和权限撤掉，注册的路由与规则表相等，两项工具扩展为空 | `test/kernel/module-routes.test.ts`；`test/kernel/identity/permissions.test.ts`、`test/loops/uidesign/uidesign-preview-mock.test.ts`、`test/loops/uidesign/figma-plugin-channel.test.ts`、`test/loops/uidesign/uidesign-walk.test.ts`、`test/loops/uidesign/uidesign-stats.test.ts`、`test/loops/uidesign/uidesign-fix.test.ts`、`test/loops/uidesign/uidesign-lint.test.ts` |
| 启动和停止 | `boot` 在 worker 前等待启用模块的 `start`；独立 `startServer` 同样接起设计监听与预览钩子，两个入口只登记一次，关闭服务撤掉预览钩子 | `test/kernel/identity/permissions.test.ts`（`boot`）；`test/loops/uidesign/uidesign-preview-mock.test.ts`、`test/loops/uidesign/uidesign-comments.test.ts`（独立服务器） |
| SQLite 模块迁移 | 假模块第 1 版建表，第 2 版加列。新库到第 2 版，已有库从第 1 版升级，旧数据保留。关闭仍升级，依赖先跑，失败版回滚后可重试。SQLite 基线建好模块版本表。没有模块迁移时，重开后表仍为空，核心版本不变 | `npx vitest run test/kernel/module-migrations.test.ts --maxWorkers=2` |
| PostgreSQL 模块迁移 | 在真实 PostgreSQL 16 用假模块生成基线并初始化到第 2 版；已有库逐版执行生成脚本到第 2 版，核心版本不变。基线版本不符、缺脚本、数据库版本较新时拒绝；失败版回滚，补好脚本后接着升。没有模块迁移的既有库仍能启动，升级只补空的模块版本表 | `OMEM_TEST_DATABASE=postgres OMEM_SQL_DRIVER_DIR=<已安装驱动目录> npx vitest run test/kernel/module-migrations.test.ts test/kernel/db/db-entry-postgres.test.ts --maxWorkers=2` |
| 模块数据拉取 | 设计七项规则和本机字段保持不变，关掉再打开不丢规则、不重复；假模块的表关闭时仍合并，本机表和 `omem_module_versions` 保留本地内容；所有业务表仍有明确归属 | `npx vitest run test/kernel/module-pull.test.ts test/kernel/peers/pull-complete.test.ts --maxWorkers=2` |
| T5 编码启动边界 | 设计模块开启、关闭、重开：“有人找你”交给主助手或设计档案、规则交给设计档案时，任务处理器准备出的工具令牌不含 `uidesign_fix` / `uidesign_proto_promote`，直接调用也报错；`run_agent` 借这两个工具或 `uidesign_proto_handoff` 均失败，不创建下游运行 | `pnpm exec vitest run test/kernel/module-code-boundaries.test.ts --maxWorkers=2`；运行桩替代 Agent，真实任务处理器、`prepareRun` 和 `callTool` |
| 核心路径的登记点 | 模块开着时登记的处理者被调到：带标记的 agent 运行交给模块、回收工作区前问占用者、评审事实有值且评审设置列出、飞书回复被认领后不交给助手、插件拿到 `saveProbe`（沙箱里的插件经 RPC 交给处理者）、编码轮每轮开始记结束查（要重做就在同一会话重做，要停就带着它的话失败）、空间设置里模块的键交给 `normalize`；关着时这些路径照“没有模块”走，写着模块事实的评审条件照样能读、只是不成立，沙箱里调 `saveProbe` 报“模块没有打开”，编码轮不记不查照常做完；关了再开，评审设置重新列出模块的事实 | `test/kernel/extension-points.test.ts`（用替身模块）；设计模块自己的处理者由 `test/loops/uidesign/uidesign-fix.test.ts`、`uidesign-protos`、`uidesign-comments`、`uidesign-checks`、`uidesign-spec-scopes`、`uidesign-playground`、`uidesign-probe`、`figma-tools` 照旧覆盖 |
| 关着时改空间设置 | 设计模块关着：保存空间时 `uidesign` 的值没变照存，变了返回 400“模块已关闭”，原值不动 | 同上 |
| 还没覆盖的 | 模块关着时：设计助理档案和技能仍然加载；已经排进来的原型运行会被当普通助手轮跑（没有在 worker 处取消）；设置卡、空间设置页、账号页、数据页里设计模块的部分还显示 | 等后续验收 |

## 会话清理每分钟检查和结构测试的临时目录（2026-12-14）

- 重启打断的运行保留的会话：运行还在跑时第一轮检查保留，运行结束后的下一轮放掉并清理；第二轮只按上一轮记下的运行 id 查，不再整表扫描（`test/kernel/agent/sessions/session-cleanup.test.ts` 的 “lets a restarted run's kept session go once the run ends”）。常驻服务器上看错误日志：“事件循环卡了 … `select id, json_extract(input,'$.restarted.sessionId')`” 不再每分钟出现，只在启动后和每小时一次。
- 结构清单、分层、`OWNER` 引用和 SQL 清点的测试在只读检出里也能跑：夹具建在系统临时目录（`test/structure/inventory.test.ts`、`layers.test.ts`、`owner-inventory.test.ts`、`test/kernel/db/dialect/sql-inventory.test.ts`），复制出去的脚本经链接的 `node_modules` 找依赖。

## 去掉评审档位，评审负责人定评审项（2026-12-14，docs/v2/loops/coding/review.md“2026-12-14：去掉评审档位”）

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| nt-1 | 交办一个只改两三处文案或样式的任务（按轮推进，`taskMode: false`） | 第一轮编码后评审负责人运行一次（运行页活动里有“评审负责人决定这次评审看什么”），计划只有功能评审，理由写着改动小 | 测试覆盖（假 ACP），真实模型待验 |
| nt-2 | 交办一个改了鉴权代码的任务，评审设置里挂了“安全评审”且条件写着改到 auth | 负责人材料里把它列为满足加入条件；计划里有它，理由指向具体文件；没选时 skipped 写了为什么 | 测试覆盖，真实模型待验 |
| nt-3 | 交办时说“加上业务评审”，或运行页“之后的评审”选了业务评审 | 不管负责人选了什么，计划里都有业务评审 | 测试覆盖 |
| nt-4 | 让评审负责人的后端不可用（或假 Agent 不调 `plan_review`） | 交办照常评审，只做功能评审和本人点名的评审项，理由写“评审负责人没有定评审项” | 测试覆盖 |
| nt-5 | 用还带 `review.tiers` 的旧配置启动，打开 Agent → 评审，改“全部重审的间隔”保存 | 启动不报错；页面左栏“评审方式”只有“评审负责人按改动定”，没有档位；保存后配置文件里没有 `tiers` | 测试覆盖，浏览器检查 |
| nt-6 | 打开一个升级前带 `reviewTier` 的交办和分支评审，点“再改一轮”和“复审” | 运行页、卡片正常显示；新一轮的 `input` 里没有 `reviewTier`，评审项由负责人重选 | 测试覆盖 |
| nt-7 | 评审设置的“换模型复审”里有两个模型，交办到第 2 轮 | 各评审项换用列表里的模型；交办时或运行页选“不换模型”后回到档案的模型 | 测试覆盖 |
| nt-8 | `delegate_code` / `review_branch` 带 `review_tier`，`omem work delegate --tier` | 参数不再出现在工具说明和命令帮助里；旧调用多带的 `review_tier` 被参数校验丢掉 | 类型检查，未单独测试 |

## 材料旧版和保留时长（2026-12-24，docs/v2/loops/worlds.md 第 2、3 节）

自动化：`npx vitest run test/context/sources/versions.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| sv-1 | 改一份飞书文档，等采集更新它，打开 设置 → 占用 | “材料的旧版”写着留了几份、占多少、最早一份什么时候换下来的 | 测试覆盖留存；本地开发实例看过卡片，真实飞书文档待验 |
| sv-2 | 依次选“一直留”“自己填天数”填 45、“不留” | 每次提示已保存，刷新后仍是所选；选不留之后再改文档不再增加 | 本地开发实例看过前两项，测试覆盖第三项 |
| sv-3 | 彻底删除一份改过的文档，再撤回 | 删时旧版记录和文件都没有了，撤回后都回来 | 测试覆盖 |

## 冻结库和上面的评测（2026-12-24，docs/v2/loops/worlds.md 第 4 到 9 节）

自动化：`npx vitest run test/loops/improve/worlds`，起真的独立进程和假 Agent，慢的几份各要一两分钟。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| ew-1 | `omem eval world freeze --space <id> --from <备份目录>`，再 `show`、`restore` 到一个新目录，用它起服务 | 来源没有变化；重建出来的库里材料、页面、记忆都在，渠道和定时关着，同一批词命中的内容和原库一样 | 真实备份跑过两个空间 |
| ew-2 | 彻底删除一份材料，它在冻结库里也有 | 冻结库的正文、行和拼好的副本里都没有了；撤回后回来 | 测试覆盖 |
| ew-3 | `node scripts/eval-world-wiki.ts draft`，勾一遍 `points.md`，再 `points` | 知识点按必写、可写、不该写分三段，每条带原文；勾过的才算确认 | 假 Agent 覆盖，真实模型待验 |
| ew-4 | 两套设置各跑三次 `zero` | 报告写出真问题答对率、写漏和写多的、不合规矩的地方；差距不超过波动的写“没分出来” | 假 Agent 覆盖，真实模型待验 |
| ew-4a | `node test/loops/improve/worlds/wiki/holdout-demo.ts` 用同一材料写两版，原文从第二行移到第一行，一版仍引用第二行的例外条款 | 两版与只看材料都答对期限。有据答对分别为 0/1、1/1、1/1，均对缺证题明确答不知道。超时、缺席、原文变更或不可读保留在计划题数里，缺测不比较优劣 | 假 Agent 演示和测试覆盖，真实模型待验 |
| ew-5 | `changes` 出题后看一遍，跑 `update` | 每一题写明旧说法还在哪几页、新说法写到哪里；只换说法的题页面不重写 | 假 Agent 覆盖，真实模型待验 |
| ew-6 | 跑 `growth` 和 `worth` | 前者有一周一周的表，后者有逐题的对照 | 假 Agent 覆盖，真实模型待验 |
| ew-7 | 打开进化页 → 评测集 → 冻结库，点一份结果，看三栏，在“过程”里选两次对照 | 数和 `report.md` 一致；窄屏不横向溢出；成员打不开这些接口 | 演示数据看过 1440 和 390 宽、深浅两色；接口权限测试覆盖 |

## 查数据的命令少问（2026-12-25，docs/v2/kernel/command-gate.md）

自动化：`npx vitest run test/kernel/agent/operations/query-approvals.test.ts test/kernel/runs/run-trouble.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| qa-1 | 让助手把一条只读查询写进文件，再用 `--file` 执行；换成会写数据的语句再执行一次 | 第一次直接执行，不发卡；第二次发卡，只有“只这一次” | 测试覆盖，真实插件待验 |
| qa-1a | 成员从本轮运行目录用绝对和相对路径传入 SQL，审批人设为调用者，再试缺失文件 | 总量在 4 MiB 内可核对。调用者的飞书私聊卡显示 SQL 结构，隐藏字符串、长数字和注释。审批记录没有预览。缺失文件时卡上提示没读全 | 假客户端和卡片预览已验 |
| qa-2 | 让助手连着执行几条带了没核对过的选项的只读查询，第一张卡选“这一轮的同类查询都通过” | 已经弹出的同类卡一起放行，这一轮后面的同类查询不再问；换一轮重新问 | 测试覆盖，飞书卡片待验 |
| qa-3 | 等卡片超过等待时间再批准 | 叫醒的那一轮直接执行，不再弹同一条的第二张卡 | 测试覆盖，飞书卡片待验 |
| qa-4 | 命令只打印了更新 PATH 的只读警告、缺一个 npm 包、同一子命令对几个服务都没权限 | 警告不通知；缺包的通知写命令自己给的装法；没权限只通知一条 | 测试覆盖 |

## 回答前带上什么、检索多的三路（2026-12-26，docs/v2/context/recall.md）

自动化：`npx vitest run test/context/search/opening.test.ts test/context/search/search-uses.test.ts test/context/search/vectors-pages.test.ts test/context/search/vectors test/context/search/findings test/kernel/agent/turn-about.test.ts test/kernel/channels/said-before.test.ts test/loops/rules/channel-context/rule-problem.test.ts test/kernel/db/search-uses-migration.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| cr-1 | 开着向量，新开一段对话问一件库里有材料的事，打开运行页看“这一条消息”实际发了什么 | 消息后面有“可能用得上的材料和页面”，最多 8 条，每条带编号、标题、日期和一句话；运行事件 `leads` 记着同样的编号 | 测试覆盖，真实库待验 |
| cr-2 | 接着只发“这个现在什么情况” | 列出的是上一轮说的那件事的新材料，最多 3 条，前面列过的、已经引用或打开的不再出现；相关记忆也按那件事带 | 测试覆盖，真实库待验 |
| cr-3 | 用访客、和看不到某份材料的成员各问一次 | 访客没有这一段；成员的列表和检索结果里都没有那份材料 | 测试覆盖 |
| cr-4 | 一个人问过并引用了一份材料，另一个人换个说法问同一件事 | 检索结果里那份材料排得靠前，命中方式写着“以往用过”；关掉设置里的“检索时参考以往用上的材料”后恢复原来的排序 | 测试覆盖，真实库待验 |
| cr-5 | 只记得页面正文里某一节讲的事，换个说法搜 | 命中那一页，标题后面写着是哪一节，摘要后面是那一节的原文 | 测试覆盖，真实库待验 |
| cr-5a | 一条没写过问法的记忆，换成没有相同字词的说法去搜；再搜一条写过问法、问法更像的 | 第一条找得到，命中方式写着“记忆语义”；第二条还排在前面，写着“问法语义”和对上的那条问法。没选的空间、被更正的、别人设成仅私下的搜不到，关掉记忆以后都不出现 | 测试覆盖（`test/context/search/vectors/memories.test.ts`），真实库待验 |
| cr-6 | 从旧库升级 | 近三个月检索过、又引用或打开过材料的记录进了 `search_uses`；页面和这些问法的向量在后台补，补的时候新材料照常先算 | 测试覆盖迁移，真实库的耗时待看 |
| cr-7 | 让主助手把一件调查交给某个档案办，打开那次运行 | 任务正文后面有“可能用得上的材料和页面”，正文里已经写了编号的不重复列；编码交办没有这一段 | 测试覆盖，真实库待验 |
| cr-8 | 过两周看数据页的“知识用上了没有” | 线索和自动带的记忆各有一行，写着带了几条、用上几条；打开过的材料和页面、回答里引用过的都算用上 | 测试覆盖（`test/kernel/agent/injection-uses.test.ts`），真实比例上线后看 |
| cr-9 | 在复盘计划里加上“关掉一种注入”，拿一个旧问题再答一遍 | 基线那次的开头有“可能用得上的材料和页面”，只列提问那时已有的，后来改过的只写标题；轮到关掉它时另一次没有这一段 | 测试覆盖（`test/context/search/opening.test.ts`），真实模型待验 |
| cr-10 | 群里的话题：小王先说“网关今天一直连不上”，中间几句“收到”、表情，值班的人再 @ 机器人说“看一下问题” | 开头列的是和网关有关的材料；`search_uses` 里这一轮记的是“网关今天一直连不上”，没有“看一下问题”，`origin` 是这个群 | 测试覆盖，真实群待验 |
| cr-11 | 群里没有前文时只说“看一下” | 不列、不记；助理照常自己去读群消息 | 测试覆盖 |
| cr-12 | 同一条规则触发两次，第一次助理打开过一份手册 | 第二次的开头列出那份手册，换个说法报障也有；别的规则没有 | 测试覆盖，真实规则待验 |
| cr-13 | 规则在话题中间被触发，或者触发它的那条只喊了一声 | 任务里有“它所在的讨论”，带箭头的是触发的那条 | 测试覆盖，真实规则待验 |
| cr-14 | 从旧库升级 | 规则和流程以前的运行读过的材料进了 `search_uses`，带着来处；真实库 326 条，1.5 秒 | 测试覆盖迁移，耗时在备份库上量过 |
| cr-15 | 群里用大白话聊完一件事，精读过之后，用正式的说法去搜 | 命中聊到它的那几行，命中方式写着“整理结果”；摘要先是精读时写的那句话和日期，再是原文 | 测试覆盖，真实库待验 |
| cr-16 | 让后来才进群的人搜同一件事 | 他进群以前的那几行和那句话都不出现，也看不出有东西被藏起来 | 测试覆盖 |
| cr-17 | 把那条整理结果标成有误，或者精读时更正它 | 不再凭旧的那句命中；更正后的说法能搜到 | 测试覆盖 |
| cr-18 | 值班工单群里一个话题从报障到解决，看那个群的整理结果 | 有一条写全了谁遇到什么、什么原因、怎么处理的，引用里有提问和给出结论的那几行，不只写“已解决” | 角色说明已改，真实群待看；改之前三样写全的只有 10%（12-10 到 12-23，2,015 个话题） |
| cr-19 | 重排开着、两个进程都装好模型时搜一次；再同时搜两次 | 单独一次分给两个进程，运行页里 `rerank` 的耗时约为以前的一半；两次挨着来时后一次排队，两次都有结果 | 测试覆盖（`test/context/search/read-pool.test.ts`），真机待量 |
| cr-20 | 对话里搜几次再回答，回答引用其中一份；过后查 `search_candidates` | 每次检索和开场线索各一行：前 40 个候选的编号、行号、各路名次和分数，给出了前几条；引用的那份标 2，只打开的标 1；没有正文也没有搜的词；访客和整理角色的不记 | 测试覆盖（`test/context/search/search-uses.test.ts`、`opening.test.ts`） |
| cr-21 | 攒两三周后跑 `node scripts/learn-ranking.ts <omem.db> --kind search` | 前四分之三的轮次学权重，后四分之一比较，给出差多少和 95% 的范围；次数不够时直说 | 测试覆盖（`test/context/search/uses/learn-ranking.test.ts`），真实数据等上线后看 |
| cr-22 | 同一条规则第二次触发，第一次打开过一个代码文件；同一个群里两个相近的问题，前一个打开过代码 | 规则第二次的开头列出那个文件，只写路径；群里的不列代码 | 测试覆盖（`test/context/search/opening.test.ts`） |
| cr-23 | 重排开着、正批量写页面时，在对话里问一个要查资料的问题；再看 设置 → 检索与记忆 里重排那一行 | 检索几秒内回来，不会等满 10 秒；那一行写“N 次忙不过来、少排了几条”，超时次数基本不涨 | 测试覆盖（`test/context/search/read-pool.test.ts`、`rerank.test.ts`）；线上待看 |
| cr-24 | 从旧库升到第 347 版，再搜一件群里聊完、精读过的事，和一件以前有人问过的事 | 两件都还找得到，命中方式分别写着“整理结果”“以往用过”；这两样原来的向量接着用，不用重算 | 测试覆盖（三种数据库，`test/context/search/rows/rows-upgrade.test.ts`），真实库待验 |

## 成员自己的规则（2026-12-25，docs/v2/loops/own-rules.md）

- 小王和小林同群，各写一条关键词规则：各收各的通知，实例主人收不到。小林退群后他的不再触发，小王照常。
- 私聊、小林不在的群、机器人不在的群、他进群以前的话、主人设成“仅私下”的群、别人的运行、他读不了的文档和空间：都触发不了，`rule_firings`、运行、通知和日志里查不到那段内容。
- 小林的规则“交给助手”：运行的发起人、受益人、身份、付费人都是小林，能读的空间是他能访问的，结论只给他。当天次数用完后，触发记录写明没做和原因。
- 会议触发、脚本、预查、转发、拉机器人、完全访问、借用身份、投递会话、替别人建事项、访客档案：网页接口和 `personal_rules` 都拒绝。
- 只给“管自己的规则”：通知规则能建，带助手、关注或模型判断的 403。以前的运行提醒搬过来，照样只在应用里记一条，不调用模型。
- 两人都选“由机器人在群里回”：同一条消息只回一次，另一个人只收到结论。跑到一半小林退群、停用规则或别人先答了，群里不发。
- 收回权限、停用账号：规则还在，页面写明原因，不触发；他能删，不能改。
- 设置 → 成员里看得到小林有几条规则、近 7 天触发几次、起了几次 AI，看不到规则内容。
- 自动测试 `test/loops/rules/members/own-rules.test.ts`、`own-rules-access.test.ts`、`rule-member-access.test.ts`，网页 `web/src/modules/rules/tests/permissions.test.mjs`。

## 接着盯和指标越线触发规则（2026-12-25，docs/v2/loops/script-wake.md、rules.md）

自动化：`npx vitest run test/loops/supervise/script-keep.test.ts test/loops/rules/metrics/metric-rules.test.ts`，时间用假时钟，脚本输出是替身。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| kw-1 | 对助手说“每 5 分钟看一下错误数，超过 50 就查原因，盯到晚上 8 点”，让脚本依次给 3、60、120、1、70 | 60 时叫醒一次，120 不叫，1 时说“恢复了”并写起止时间和最差的一次，70 再叫；全程一条运行 | 测试覆盖，真实模型待验 |
| kw-2 | 设 `worse` 和 `again_after`，保持异常 | 越过更差的线叫一次；过了冷却时间还没恢复再叫一次 | 测试覆盖 |
| kw-3 | 设 `enough` 请求量至少 200，中间几次给很小的请求量 | 那几次标“量不够”，不算满足也不算恢复，叫醒时写明有几次 | 测试覆盖 |
| kw-4 | 盯到一半用同一个脚本再设一次，只改条件和间隔 | 还是原来那个唤醒，记录都在，下一次检查用新条件 | 测试覆盖 |
| kw-5 | 盯着时重启服务、取消、结束跟进、等到时间 | 重启后接着盯且不重复叫；后三种都停 | 测试覆盖 |
| kw-6 | 规则 → 临时唤醒，点开一个接着盯的 | 看到接着盯的说明、叫醒过几次、异常开始时间和“量不够”；1440 和 390 宽不横向溢出 | 演示数据看过 1440 和 390 宽 |
| kw-7 | 本人会话给 `on_script.temporary` 一段脚本，另有同名预查。调阈值后依次给低量、失败、重复和连续达标的数据 | 临时脚本直接试跑，独立保留检查记录，连续达标才唤醒。未达标到期静默结束，预查库不变 | `script-trial.test.ts` |
| kw-7a | HOME 是符号链接，数据目录已有凭据，PATH 上的 Python 由版本管理器提供 | 试跑能用只读运行库和子进程。通过 HOME 和真实路径都不能列出或读取凭据 | `script-wake.test.ts`、`sandbox-linked-home.test.ts` |
| kw-8 | 关闭本人日常沙箱，在临时观测里运行插件声明的查询，再试写命令和直接联网 | 脚本仍隔离，能查，不能写或直接联网。成员和访客不能设置 | `first-look.test.ts`、`script-trial.test.ts` |
| mr-1 | 建规则选“工作指标越过门槛”，条件写指标名和差百分之几；给指标记一个越线的数，再记两个仍在外面的数，再记一个正常的 | 只触发一次；选了“回到门槛内”的规则在最后触发一次 | 测试覆盖，真实指标待验 |
| mr-2 | 规则动作是通知本人，指标越线；再把规则停用，重来一次 | 前一次只收到规则的通知，后一次收到指标自己的提醒 | 测试覆盖 |
| mr-3 | 补几天漏掉的数，改一个旧数，把同一个数再记一遍 | 都不触发规则 | 测试覆盖 |
| mr-4 | 关掉“系统主人看成员的个人空间”，成员个人空间里的指标越线 | 主人的规则不触发 | 测试覆盖 |

## 改之前先试算，重复和迟到的数据分开记（2026-12-25，docs/v2/loops/script-wake.md、docs/v2/context/script-metrics.md）

自动化：`npx vitest run test/loops/supervise/script-trial.test.ts test/context/metrics/basis.test.ts`，时间用假时钟，脚本输出是替身。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| tr-1 | 让助手盯一个数盯一阵，再问它“改成超过 30 会叫几次” | 写出会叫醒几次、各在什么时候、原来的是几次，没有改动唤醒；和真的从头盯一遍一样 | 测试覆盖，真实模型待验 |
| tr-2 | 盯完以后换个条件再盯同一个脚本和参数；换一组参数、改过代码后各试算一次 | 第一次带上试算；后两次说没法试算 | 测试覆盖 |
| tr-3 | 写 `data_time`，让上游停在同一份数据，再给一份更早的 | 同一份凑不满“连续两次”，更早的也不算；半小时以上没更新叫醒一次；材料和详情写明重复、迟到各几次 | 测试覆盖，真实监控待验 |
| tr-4 | 盯着时停服务，隔三个以上间隔再开 | 连续几次从头数；没恢复的异常不结束，也不重复叫 | 测试覆盖 |
| tr-5 | 规则 → 临时唤醒，点开一个查过很多次的 | 先列 12 次，能看最近 50 次；1440 和 390 宽不横向溢出 | 演示数据看过 1440 和 390 宽 |
| tr-6 | 数据页点开一个指标，“改”里换门槛和“和什么数比” | 下面马上写出近 30 天会提醒几次、哪几天，现在的是几次 | 测试覆盖，演示数据看过 1440 和 390 宽 |
| tr-7 | 给有数的指标换单位，选“口径变了，从现在起按新的算”，再记几天数 | 以前的数都在，图上有一条分界；新的第一个数不提醒，之后只和新的比 | 测试覆盖，演示数据看过 1440 和 390 宽 |
| tr-8 | 给指标换一个算法不同的脚本，选“口径变了” | 以前的数一个不动，从新的一天起记脚本的数，之后不再报对不上 | 测试覆盖，真实脚本待验 |

## 成员用主人的 Git、登录续签、命令去哪找（2026-12-25，docs/v2/kernel/credentials.md、docs/v2/kernel/multi-user.md）

自动化：`npx vitest run test/loops/coding/sandbox/own-push.test.ts test/kernel/agent/commands/owner-git.test.ts test/kernel/agent/commands/program-path.test.ts test/kernel/agent/credentials/login/credential-renewal.test.ts`。远端是本机目录，登录和管理器是替身；沙箱里的一条只在 Linux 上跑。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| og-1 | 没登录 Git 的成员凭空间角色交办，做完点“确认并推送” | 推上去了；远端的作者和提交者是他；确认卡写“用主人的 Git（提交署他的名）”；`code.push` 的 `holder` 是主人 | 测试覆盖，真实代码主机待验 |
| og-2 | 同上，但推到默认分支；仓库里放一个 `pre-push` 钩子 | 默认分支不推并说明；钩子没有在宿主上跑 | 测试覆盖 |
| og-3 | 他的助手在沙箱里克隆插件管的主机上的仓库，再拉一次，再推一次 | 前两次成功，沙箱里找不到主人的密钥；推送被拒并说明；别的主机没有登录 | Linux 沙箱测试覆盖，真实代码主机待验 |
| og-4 | 关掉开关，或出借改成“先问持有人” | 照旧要他登录自己的 Git | 测试覆盖 |
| og-5 | 打开本人兜底，成员用 `git ls-remote --symref` 查默认分支被拒，报告权限不足后重试 | 提示核对读取权限，不发写操作确认卡，也不用主人的账号代跑整条命令。推送被拒仍按写操作处理 | 测试覆盖 |
| lg-1 | 能自动续签的登录，发起重新登录后不去点 | 到时间后原来的登录还能用，之后照常续签 | 测试覆盖 |
| lg-2 | 登录卡的链接过期后，在卡片上点“获取登录链接” | 几秒后同一张卡片换成新链接；别人点没有用 | 测试覆盖，真实飞书待验 |
| lg-3 | 成员没登录或登录过期，主人的登录已经替他查到 | 他一张卡都收不到；主人把出借改成“仅自己”或主人的登录失效后，下一次查询才请他登录 | 测试覆盖 |
| lg-4 | 成员的 AI 借用了主人的登录，同一周多次 | 只收到一张带“获取登录链接”按钮的卡，没有提前去要官方链接 | 测试覆盖 |
| pp-1 | 命令由 OneSDK 安装，PATH 上只有它的转发程序 | 成员能运行；旧版 OneSDK 没有 `which` 时报出是它没答 | 测试覆盖，真实环境待验 |

## 几项评审合成一个会话、两台机器一起评审（2026-12-25，docs/v2/loops/coding/review.md 末尾一节）

自动化：`npx vitest run test/loops/coding/review/sessions.test.ts test/loops/coding/review/away-review.test.ts test/loops/coding/review/comment.test.ts test/loops/flows/flow-rounds.test.ts test/kernel/identity/shares.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| rs-1 | 评审一个分支，负责人选了功能、业务、架构三项 | 活动页只有一个评审会话，名字写着三项；评审页三项各有自己的结论 | 测试覆盖，真实模型待验 |
| rs-2 | 那个会话漏交了架构评审 | 已交的两项留着，只再开一个会话补架构评审 | 测试覆盖 |
| rs-2a | 教给架构评审一条经验、给业务评审挂一个技能，再跑合在一起的评审 | 那个会话带上每一项的经验，业务的技能列在要先读的里面；没参加的评审项的不带 | 测试覆盖 |
| rs-3 | 会话负责几项时，`submit_review` 不写 `check` | 退回，写明这个会话有哪几项 | 测试覆盖 |
| rs-4 | “几个会话”选“两个会话同时看”，“复审用的模型列表”第一个放另一台设备的后端 | 两个会话同时跑，一个在本机、一个在那台设备；那边读到的是这次评审检出的代码，写文件被拒绝 | 测试覆盖，真机待验 |
| rs-8 | rs-4 的设置不变，把那台设备关掉再评审一次 | 分给它的评审项重试时由本机的 AI 做完，评审照常出结论 | 测试覆盖 |
| rs-5 | 选“每项各开一个” | 和以前一样，每项一个会话 | 测试覆盖 |
| rs-6 | `share_review` 带两个问题编号 | 返回两个正文文件；正文分块，没有 `src:`、`mem:`，末尾的链接打开分享页就停在这一条，并标出来 | 测试覆盖，演示数据看过 1440 和 390 宽 |
| rs-7 | 流程写 `repeat: { from, every: done, auto: 2 }`，每轮三段 | 接连自己开两轮，第三轮先问；确认后重新数 | 测试覆盖 |

## 群聊按字数分段（2027-01-02，docs/v2/architecture.md“群聊怎么分段”）

自动化：`npx vitest run test/context/sources/chunk.test.ts test/context/sources/chat test/context/search/findings/search-findings.test.ts test/context/search/search-present.test.ts test/kernel/identity/connections/chat-readers.test.ts test/kernel/peers/pull.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| cs-1 | 开着向量，挑一个消息多的群，用自己的话搜聊到中途的一件事 | 命中聊到它的那几行，点开停在对的位置 | 测试覆盖，真实库待验 |
| cs-2 | 搜一条很长的消息末尾的内容，比如贴进来的一段日志 | 命中那条消息，摘要里就是末尾那几句 | 测试覆盖 |
| cs-3 | 群里来一条新消息；再把早先的一条改掉 | 第一次只换最后一段，第二次只换有它的那几段；其余的段编号和向量都没变 | 测试覆盖 |
| cs-4 | 从旧库升级后启动，过两分钟看 设置 → 检索与记忆 → 向量检索 | 状态那一行写着“还有 N 个群聊等着重新分段”，数字慢慢变小，做完就不显示；中途重启接着做 | 测试覆盖，真实库的耗时待看 |
| cs-5 | 向量选“不用”时升级 | 照样重新分段，不等向量 | 测试覆盖 |
| cs-6 | 重新分段以后，打开以前引用过群聊的 Wiki 页和整理结果 | 引用还指着原来那几行，按整理结果也找得到 | 测试覆盖 |
| cs-7 | 只能看进群以后消息的成员，搜一条他看得到的长消息的末尾 | 摘要里是末尾那几句，他进群以前的话不出现 | 测试覆盖 |
| cs-8 | 一件事在群里连着聊了十几条，搜它 | 相邻的两段都命中时各列一条，一个群最多三条；一条长消息里有好几处对得上时只列一条 | 测试覆盖，真实库待看 |

## 检索方式分层（2027-01-02，docs/v2/context/search/plan.md）

自动化：`npx vitest run test/context/search/plan test/web/search-plan.test.ts test/kernel/agent/role-tools.test.ts`。

| 编号 | 做法 | 预期 | 状态 |
| --- | --- | --- | --- |
| sp-1 | 全局和空间都没改过，搜一次 | 结果和没有这一层时一字不差，只多查一条 SQL | 测试覆盖 |
| sp-2 | 主人对助手说“查数先看口径，聊天只看最近一个月” | 先拿最近真实的问题比给他看，他说行才存；下一次搜索口径靠前、一个月前的聊天不出现；说“退回去”就回到上一版 | 工具走通有测试，真实模型待验 |
| sp-3 | 空间管理者在账号页改自己管的空间，再用接口改别人的空间 | 自己的能试、能存、能退回；别人的回 404，和没有这个空间一样 | 测试覆盖，演示数据看过 1440 和 390 宽 |
| sp-4 | 没权定的成员对助手说同一句话 | 能试，只用他自己问过的问题；存的时候变成一条提议，主人或空间管理者同意后生效，7 天内能撤 | 测试覆盖 |
| sp-5 | 空间管理者试一次，问题里有别的成员问的，材料里有他看不到的 | 别人的问题只算进数字，写成“成员问的”；看不到的材料不列也不计数 | 测试覆盖 |
| sp-6 | 一个空间最近能用的问题不到 10 个 | 写明样本不够、看不出好坏，照样能存 | 测试覆盖 |
| sp-7 | 某类内容设成不查，再搜 | 结果里写明没查这一类；点名要查时照样查到 | 测试覆盖 |
| sp-8 | 设成不查代码，再让助手整理材料、跑一次工具回放 | 照旧查全，不受影响 | 测试覆盖 |
