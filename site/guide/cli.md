# 命令行

网页和聊天里能做的大多数事，在终端里也有对应的 `omem` 命令。`omem --help` 列出全部，`omem <命令> --help` 看某一条的选项。

有两个安装包，命令都叫 `omem`：

| 安装包 | 里面有什么 | 装在哪里 |
| --- | --- | --- |
| `@omem-ai/app` | 服务、网页和全部命令 | 运行 omem 的机器 |
| `@omem-ai/cli` | 只有连接远程 omem 的命令：`login`、`tool`、`mcp`、`open`、`remote`、`whoami`、`git-credential` | 不跑服务的电脑 |

同一台机器只装一个包。装了轻量客户端，直接看[连接远程服务](#在电脑上连接远程服务)。在本机运行服务才需要 `omem setup`。

聊天里以 `/` 开头的命令是另一套，见[命令总览](../settings/system#命令总览)。

## 常用命令

### 1. 安装和服务

```bash
omem setup                                  # 交互式设置向导（后端、模型、解析器、渠道、定时任务）
omem serve [-p <端口>] [--host <地址>]        # 前台启动服务（默认 http://127.0.0.1:4317）
omem serve --no-background                  # 只开网页和接口，不跑定时任务、渠道和采集（打开备份时用）
omem service start|stop|restart|status      # 后台常驻服务管理，崩溃后自动重启
omem service logs [-n 200]                  # 分别查看运行日志和错误日志的末尾，默认各 80 行
omem service enable|disable                 # 设置或取消开机自启
omem run <运行ID>                            # 查看一次运行的 JSON 记录
omem run <运行ID> --cancel-login-wait       # 撤销已结束运行的登录续跑，不影响其他会话
omem db                                     # 查看数据库大小和空闲页（只用于 SQLite；停掉服务后 omem db vacuum 收回磁盘）
omem diag [<设备>]                           # 健康状态：版本、定时任务、最近的失败，可以看另一台
```

升级前，先运行 `omem service status`。它只读现有数据库，显示正在运行的任务数和其中登记了托管进程的任务数。如果新旧版本不匹配，用当前在线版本查看任务，在切换前备份数据。

换安装目录会改变成员沙箱的只读挂载。先在 **运行** 里确认成员任务已结束，再从新目录执行 `omem service restart`。如果有任务没能接回，先核对已写入的内容和后续任务，只重试仍有遗漏的任务。

`start` 会保留已经在线的服务。想让新目录的程序在开机时启动，在新目录再执行一次 `omem service enable`。

服务启动失败时，先看 `omem service logs`。它直接读数据目录里的 `service/logs/`，服务没启动或配置文件有误也能看。换过数据目录时，用 `omem --home <目录> service logs` 指向同一份数据。

如果页面能打开，几项任务却同时不动，查日志里的“连续占用数据库”。同一轮占用超过 10 秒会显示调用入口、发起和返回次数、排队数。次数持续增加时，优先排查反复读库的代码。诊断接口可用时，也能看 `omem diag` 的 `eventLoop.database.holding`。

### 2. 空间、材料与问答

```bash
# 空间管理
omem space list                                         # 列出空间
omem space add shop --kind project                      # 先建业务空间
omem space add shop-web --path ~/code/shop-web --parent shop  # 新建仓库空间并挂到 shop 下
omem space add shop-api --path ~/code/shop-api          # 也能先把本地仓库加为空间，稍后再挂
omem space add demo --init                              # 新建空 Git 仓库并建空间
omem space parent shop-api shop                         # 把已有仓库归到业务空间下
omem space relate shop-web shop-api -n "调用订单接口"     # 关联两个相关空间（--remove 取消）
omem space sync shop-api --exclude docs/archive         # 同步仓库。--exclude 替换原排除清单
omem space merge old-shop shop                         # 预览两个业务空间的合并。确认后加 --go，完成时删除原空间

# 保存材料、检索与提问
omem add notes.md -s personal                           # 保存文件、目录、网址或飞书文档（- 读标准输入）
omem add notes.md -s personal --no-ingest               # 只保存，不安排整理
omem search "预算 约定"                                  # 检索材料、Wiki 页面与记忆
omem search --space shop-api --branch feature/refund "退款金额"  # 按指定分支检索代码
omem ask "项目 A 的预算之前是多少，现在是多少？"            # 让主助手调查并带依据回答（-c <对话id> 接着问）
omem sync                                               # 同步所有关联了目录的空间
```

空间关了自动整理时，`omem add` 保存材料后就结束。脚本里用 `omem add`、`omem ask` 或交办命令时，可以检查退出码。等待的运行有一项失败，命令就返回 1。整理失败后，已经保存的材料仍在库里。

### 3. Wiki、记忆与事项

```bash
# Wiki 生成与维护
omem wiki plan shop -f "用户是新加入的后端开发"            # 先规划目录、再逐页生成 Wiki
omem wiki show shop [页面]                               # 列出页面，或打印一页
omem wiki write shop cases/refund --title "退款金额" -q "退款怎么算"  # 写或重写一页
omem wiki lint shop                                     # 材料变化后检查并修正受影响的页面
omem wiki organize shop                                 # 把顶层散落或过满目录里的页面整理进子目录
omem wiki move shop cases/ kb/cases/                    # 移动页面或目录（旧路径自动保留为别名）
omem wiki export shop .repo-review/wiki                 # 导出为仓库内可直接阅读的 Markdown
omem wiki definitions shop                             # 预检可接管的口径，以及归属或文件丢了、能照原文修好的
omem wiki definitions shop --apply <revision>          # 用预检返回的修订写入 Wiki
omem wiki definitions shop --sync --path 数据/口径/报表/订单.md  # 预检本地改稿，同步时追加 --apply <revision>

# 事项与记忆
omem items [-a]                                         # 列出当前事项（-a 含已完成的）
omem todo "交报销单" --remind 2027-01-05T09:00+08:00     # 新建带提醒的待办（--due 截止时间，--kind 类型）
omem todo "项目 A 发布" --kind line                      # 新建工作线，需启用工作线
omem memory [-s <空间>]                                  # 列出当前有效的记忆
omem memories stats|check|rejections                    # 按模型统计记忆质量、检查旧记忆、查看被拒写入
omem memories prune --dry-run                           # 预览会撤回的记忆。去掉 --dry-run 才撤回，--all 包括全部不合格项
omem digest shop --mode triage --goal "整理退款规则"     # 批量整理存量材料（triage 分级 / digest 精读）
omem digest                                             # 查看进度和任务 ID
omem digest --pause <任务ID>                            # 换成 --resume 继续，或 --stop 停止
omem wiki miss-scout --dry-run                         # 看哪些没搜到的问题值得回头核查
omem wiki asks-backfill --limit 5 --dry-run  # 查看最多 5 个候选，不调用模型
omem wiki asks-backfill --space personal --limit 25 # 最多补 25 个，分为 20＋5，计入每日上限
```

`wiki asks-backfill` 的 `--limit` 是本次最多处理的页面和记忆总数，默认 20；执行和 `--dry-run` 都按每日剩余额度截断，每批最多 20 个。执行时等待所有批次完成，按一次 Ctrl+C 取消所有未结束批次。旧入口 `omem asks backfill` 保持兼容，参数相同。

### 4. 编码交办与分支评审

```bash
omem delegate shop-web "订单页显示退款状态" --check "pnpm test"             # 交办单仓库编码
omem delegate shop "订单页显示退款状态" --repos shop-web,shop-api           # 一次交办跨多个仓库一起改
omem review-branch shop-api feature/refund --task "只退未发货的行"           # 独立评审已有分支（只出意见不改代码）
omem branches shop-api [--fetch] [--index <分支>] [--drop <分支>]           # 查看分支列表与管理分支叠加索引
```

### 5. Agent、技能与外部 MCP 接入

```bash
# Agent 与角色管理
omem agents [--all]                                     # 查看已识别的 Agent（--all 含安装方法）
omem agents registry                                    # 浏览官方 ACP 注册表中的全部 Agent
omem agents add gemini --via npx                        # 添加 Agent，可加 --default 设为默认
omem roles list                                         # 查看内置角色和自定义状态
omem roles customize|reset|merge <角色名>                # 自定义内置角色、恢复源码版或合并更新
omem skills status                                      # 各 Agent 的技能目录和分组
omem skills take-over --dry-run                         # 预览要收取的技能。去掉 --dry-run 才执行，可加 --on 持续接管
omem skills restore [备份]                              # 撤销一次收取
omem skills group <技能> <分组>                          # 分组填 - 时移出分组

# 作为 MCP 或工具给外部 Agent 调用
omem mcp [--read-only] [--space <id>]                   # 启动 stdio MCP 服务供 Claude Code / Codex 接入
omem tool [工具名] [JSON | 键=值 … | -f 文件]             # 在终端直接调用 omem 工具
omem tool help [工具名|分组|节名]                        # 看工具参数、分组用法或某一节说明
omem tool help group:wake                              # 查唤醒和规则这一组，用 help wake 查唤醒工具的参数
omem hook claude                                        # Claude Code 的 Stop 钩子从标准输入读 JSON
omem hook codex '<JSON>'                                # Codex 的 notify 把 JSON 作为参数传入
```

## 渠道、插件与高级运维命令

### 飞书采集与知识库命令

```bash
omem lark backfill [--name 报警 | --kind group | --all] [--days 0] # 回溯历史聊天消息
omem lark fill-files [--name … | --all]                 # 补拉已保存消息中缺失的图片与附件
omem lark wiki-crawl <知识库页面链接> --depth 3 --max 500 --batch 100 # 按目录树分批爬取飞书知识库
omem lark kb list | discover                            # 列出已发现的知识库，或重新发现
omem lark kb read --limit 30                            # 从已归入空间的知识库读一批
omem lark kb digest [--kb <id>]                         # 把已读文档交给后台服务整理
omem lark kb failures <id> [--retry]                    # 查看没读到的页面和原因，加 --retry 排到下一批重试
omem lark kb map <id> accept                            # 采纳空间归属建议
omem lark kb map <id> map --space shop                  # 也可以指定已有空间，或用 create --new-id <新空间ID>
omem lark docs-refresh | docs-dedupe [--apply] | docs-missing | docs-check # 刷新文档素材、合并重复材料、列出或重试读不到的（--retry）、检查更新
omem lark user-permissions [--grant] | bot-permissions [--scan] # 检查并补齐个人 lark-cli 或机器人的飞书权限
omem doubao status | auth [--app <appId>] | send-test  # 查看豆包权限、设备码授权、给自己试发一条私聊并核对
```

### 可选组件、插件和评测

```bash
# 可选模型与组件安装（经 osdk）
omem setup documents                                    # 安装 PDF、DOCX 解析器
omem setup database                                    # 选择 SQLite、PostgreSQL 或 MySQL
omem setup database --check                            # 检查当前外部数据库的驱动、连接和表结构
omem web test <提供方>                                   # 用填好的密钥试搜一次，计入用量
omem setup embeddings --model bge-small-zh              # 开启本地向量检索（可选 bge-base-zh / bge-m3）
omem setup rerank [--threads 16]                        # 改用本机重排模型，--off 关闭重排
omem setup guard [--model 2b]                           # 安装本机决策模型，内存较少可选 08b
omem setup desktop                                      # 安装或更新桌面与浏览器控制组件（aad）
omem setup device                                       # 安装或更新 Android 设备工具（aactl）
omem setup emulator                                     # 安装 WasmDroid 页面和系统镜像
omem setup emulator --from ./local-data                 # 首次安装也可从本机导入原始发布文件
omem setup emulator --check                             # 只校验已有文件
omem setup ffmpeg [--concurrency 4 --auto lossless]     # 安装 ffmpeg，并发 1 到 64 个，自动压缩选 lossless、lossy 或 off
omem setup shell-gate [--check | --remove]              # 让 Agent 起的 bash、zsh 先找到 omem 的命令垫片（操作规则才拦得到）；--check 只检查
```

用 `omem setup rerank` 或在向导里选“开启本机重排”，都会把重排切到本机。已保存的云端接口参数和外部重排门槛会保留。服务正在运行时，重启后再检索。要切回云端或插件，在[重排设置](../settings/knowledge#重排)里选择来源。

换向量模型前，命令会列出要清空和重算的数量。核对后给原命令加上 `--confirm-rebuild <确认码>` 再运行。

```bash
# 插件与场景包
omem plugin list                                        # 列出插件及启用、信任状态
omem plugin install <来源>                              # 支持本地目录、npm:包@版本、github:owner/repo#tag
omem plugin enable|disable|remove <id>                  # 启用、停用或移除插件
omem plugin link <目录> / unlink <id>                    # 开发插件：直接链接本地目录并热重载
omem plugin pack --id projecta --name "项目 A" --agents helper --skills project-guide # 导出场景包
omem plugin failed-events <订阅ID>                      # 列出该订阅最近 100 条失败事件
omem plugin replay <订阅ID> <事件ID>                     # 重试保留期内的一条失败事件

# 夜间复盘、决策评测与云端只读探测
omem replay [list] | omem replay run [--run <id>] [--axis K1] # 查看夜间复盘结论或立即对某题回放盲评
omem eval [list] | omem eval add --run <id>              # 看题和最近的评测；默认收整段会话
omem eval add --run <id> --scope turn                   # 只收这一轮；收整段时可用 --from <id> --to <id> 改起止
omem eval run --set default --config "" --config "ai=<后端>,<模型>" # 同一批题在几个配置下并排重答（配置还可写 role=、skill=、note=）
omem eval run --config "pairing=off" --config "pairing=scout;pair-ai=<后端>,<模型>,low" # 对比独立帮查，查完后用最终回答打分
omem eval show <评测id> --compare A,B                    # 逐题对照两个配置
omem eval case <题id>                                   # 查看参考答案、评分要点和冻结的材料
omem eval edit <题id> | rm <题id>                        # 改参考答案和评分要点，或删掉一道题
omem eval collect                                       # 现在就按每晚的规则收一次题
omem eval retrieval [--experience] [--no-rerank] [--rerank-model <id>]  # 不起 Agent，只看当时引用的证据在现在的检索里排第几
omem eval knowledge import <文件> [--apply]                # 默认只预览，带 --apply 按原修订导入私有诊断草稿
omem eval knowledge labels [--case <题号>]                  # 查看独立预期和修订
omem eval knowledge draft <题号> <文件>                     # 从 JSON 保存预期草稿
omem eval knowledge run --revision <预期编号>               # 先试跑
omem eval knowledge review <预期编号> --trial <报告编号> --note <核实理由>
omem eval knowledge fix <题组名> <修订编号...> [--holdout]   # 同名换版加 --base <上版题组编号>
omem eval knowledge sets                                  # 列出固定题组
omem eval knowledge run --cohort <题组编号> [--world <冻结库编号>] [--arm index|exact|usage|linked|relations|text] [--moment original]
omem eval knowledge history <题组编号>                     # 列出报告
omem eval knowledge show <报告编号> [--baseline <参照报告编号>]
omem eval world freeze --space <空间id> [--from <备份目录>] # 把空间和相关空间这一刻的整份知识冻结下来，只读来源；--node、--chat、--source 只切一块
omem eval world list | show <id> | rm <id>              # 看有哪些、一份里有什么、删掉
omem eval world restore <id> <新目录> [--without pages]  # 独立恢复，渠道和定时都关着。--without 可选 pages、conversations、memories
omem eval world restore <id> <新目录> --vectors <模型>   # 恢复时用本机模型生成向量
omem decision report [--days N]                         # 查看各决策场景的门槛表现与 AI 组选型完成率
omem decision replay --scene <scene> --model <提供方>:<模型> # 用其他模型离线回放对比决策记录
omem presets list                                       # 可选个人笔记、团队研发或值班
omem presets preview personal-notes                     # 查看会改哪些设置和定时任务，记下 revision
omem presets apply personal-notes --revision <版本>      # 按该次预览应用。定时立即生效，模块等服务重启
omem modules                                             # 列出内置模块和开关状态
omem modules disable <id> / enable <id>                  # 关掉或打开一个内置模块（如 uidesign、mocks），重启服务后生效
omem context [disable <id> | enable <id>]                # 列出或开关知识种类，重启服务后生效
omem uidesign lint --space <id> [路径…]                            # 用本机的设计规范检查源码
omem cloud-tools probe <后端档案>                        # 探测云端后端通过 HTTPS 调用本机只读工具的连通性
```

应用预设需要实例管理员权限。预览后改过相关设置，先重新预览，再用新的 `revision` 应用。预设会列出建议配置的渠道，不会替你开启。

`omem modules` 和 `omem context` 只读写设置文件，不用先启动服务或连接数据库。列表显示下次启动时的状态。命令行每次运行都读取新设置，已经启动的服务要重启才生效。

运行 `omem modules disable uidesign` 并重启后，设计入口和相关设置会隐藏，旧确认卡失效，排队中的原型和修复任务会取消。设计数据、配置和改过的档案都保留。重新启用时，如果依赖的 `coding` 也关着，命令会提示先打开它。浏览器 Mock 可单独开关。

只关工作线用 `omem context disable lines`，普通事项仍可查看和新建。关闭 `items` 会一并停用工作线。关闭 `memory` 后，`omem memory` 和 `omem memories` 都会提示记忆已关闭。

### 成员和多台设备

```bash
# 成员
omem user list                                          # 成员、绑定的身份和能进的空间
omem user add 小王 --id wang --lark ou_xxx --space team  # 登记同事账号并绑定飞书身份与空间
omem user add 小周 --email zhou@example.com --space team # 按邮箱预建账号（首次登录或找机器人时自动对应）
omem user approve <id> | omem user token <id>           # 批准待审账号 / 签发 API 令牌
omem user tokens [<id>] | omem user revoke <id> <标签>    # 列出或撤销令牌
omem user link <id> lark ou_xxx                         # 给成员绑定渠道身份（lark / telegram / onebot）
omem user invite --space team [--edit project-a]        # 生成一次性邀请链接
omem space share project-a wang [--edit]                # 向成员开放空间读取或编辑权限

# 本人多台设备配对与互操作
omem peer invite --label laptop                         # 打印十分钟内有效的一次性配对码
omem peer mode [full|backup|relay]                       # 查看或设置本机用途，改完运行 omem service restart
omem peer add <配对码> [--via <中间设备>]                 # 在另一台机器加密配对，支持经中间节点转发
omem peer back <设备> on|off                             # 开启反向连接：让连不到本机的常驻服务器也能反过来调用本机
omem peer list | remove <设备>                           # 已配对的设备；移除一台
omem peer name [<名字>]                                  # 看或改本机在别的设备上显示的名字
omem peer url <设备> <新地址>                             # 对方换了地址，不用重新配对
omem peer commands [<设备>]                              # 那台能执行哪些远程命令
omem peer acp <设备> <后端>                              # 通过标准输入输出连接配对设备上的 ACP 后端
omem peer open <设备>                                    # 在本机浏览器免令牌打开对方网页（并按原端口号转发交办预览）
omem link                                               # 打印带令牌的局域网访问链接
omem peer call <设备> <命令> ['{"参数":…}']               # 在配对设备上执行白名单远程命令（如 update、logs、sql、sample-main-thread 等；sql 只读，最多 500 行、60 秒；sample-main-thread 看服务的主线程在忙什么）
omem tool --peer <设备> <工具名> [参数…]                  # 用本机的 Agent 模型读写和整理配对设备上的知识库（mcp 同样支持 --peer）

# 跨服务空间共享与单向数据拉取
omem peer share <名字> --space shop:query               # 开放指定空间供另一台服务检索
omem peer share <名字> --space shop:cite:wiki,doc        # 在线引用，打开时核对权限，不保存原文副本
omem peer share <名字> --space shop:sync:wiki,doc        # 允许同步该空间的 Wiki 和文档
omem peer subscribe <设备> <空间> [--sync]               # 订阅别人共享的空间（--sync 每半小时同步到本机只读镜像）
omem peer subscriptions | sync [<id>]                   # 列出订阅；马上同步一次
omem peer backup <设备> --to <目录> [--at 00:00]         # 定时把那台的数据备份到本机目录（--every 小时数、--now 马上、--remove 取消）
omem peer pull <设备> [--only library,files] [--to <目录>] [--dry-run] [--prefer-remote]
omem peer pull <设备> --memory-only                      # 仅在内存里保留本轮密钥，进程退出后重新下载
omem peer pull <设备> --to <目录> --overwrite             # 完整替换并备份，不能搭配 --only 或 --dry-run
```

### 在电脑上连接远程服务

完整版和轻量客户端都可以登录远程服务，不用配对。先把示例地址换成服务地址，在浏览器里核对确认码。终端所在的电脑没有浏览器时，加 `--no-browser`，复制打印的链接去登录。

```bash
omem login https://omem.example.com --remote work --default
omem tool list_spaces                             # 核对能访问的空间
omem remote list                                  # 星号标出默认地址
omem remote default work                          # 切换默认地址，写 none 取消默认
omem open /wiki --remote work                     # 用命令行身份在浏览器打开指定页面
omem mcp --remote work --read-only                # 给外部 Agent 接只读 MCP
omem whoami --url <地址>                           # 检查鉴权插件识别出的身份，需使用插件凭据
omem remote rm work                               # 只删本机记录，令牌到服务端账号页撤销
```

`tool`、`mcp` 和 `open` 先看 `--url`，再看 `--remote`、`OMEM_URL` 和默认地址。按名字或默认地址连接，优先用为该名字保存的凭据。直接给地址，优先用环境变量里的凭据。只设 `OMEM_TOKEN` 会连接 `http://127.0.0.1:4317`。

用 `omem remote add work <新地址>` 换地址后，运行 `omem login --remote work` 重新登录。地址请填服务根地址，去掉 `/#/wiki` 等页面路径。没有地址时，完整版的 `tool` 和 `mcp` 使用本机的库，轻量客户端会提示先登录。

### 云端运行的 Git 凭据

收到本轮 Git 地址和运行票后，将票设为 `OMEM_RUN_TICKET`，再连接交换仓库：

```sh
git -c credential.helper='!omem git-credential' clone <本轮Git地址>
```

未安装 omem 时可把 helper 换成 `!npx -y @omem-ai/cli git-credential`。读票只能 clone / fetch，写票才能推交办分支。`omem git-credential get` 从 `OMEM_RUN_TICKET` 读票，`store` 和 `erase` 不保存票。运行结束后旧票失效。推到项目 origin 仍由宿主按交办的确认推送流程执行。

### 清理知识库的历史

`omem erase-history` 把删过的内容从知识库的 Git 历史里也清掉。不带参数只列出还有哪些，不改东西；加 `--apply` 才改，会先备份，改完逐个核对。执行前停掉服务，并让几台设备都同步过。完整步骤见[删除材料](../features/sources#删除材料)。

### `omem peer pull` 怎么合并

`omem peer pull` 把已配对设备或 SSH 主机的数据单向合并到本机。来源端边读边加密，接收端逐块解密到加密临时库，分批写入本机。两端都不另存明文数据库快照或明文文件副本。知识库、附件和代码等文件通过校验后，从加密临时库直接写入目标文件或 Git 仓库。

再次拉取会比对本机文件，复用相同的 1 MiB 文件块和 Git 对象。附件按内容命名，只补缺少或未写完的。`--full` 让数据库从头拉取，文件仍能复用。

请给下载密文、加密临时库、最终文件和数据库日志留足磁盘空间。单条很长的聊天记录仍需要足够的内存。Wiki 单页超过 8 MiB 时保留完整文件，本次跳过该页的全文索引并提示。若还要在这页上核对已删除的段落，导入会停下，避免带回删过的内容。`--dry-run` 在加密临时库里模拟合并，只取数据库和所选附件的清单。

设备拉取需要两端更新，已有的 `omem2.` 配对仍然有效。断网后可续传，重启后能否续传取决于[系统钥匙串和断点](../settings/team#自动备份)。`--memory-only` 只让续传密钥留在进程内，下载缓存和临时库仍以密文写入磁盘。

直接填 SSH 主机名时，对方不用启动服务。来源端在数据目录的 `tmp/pull-ssh/` 暂存密文，连接中断后按已收到的字节继续。预览或来源目录只读时直接传加密流，断开后重新下载。

- **合并范围**：数据库（材料、记忆、事项、会话、运行、评审、规则等）必拉；知识库（`library/`）、原始附件（`files/`）、Git 代码仓库与交办工作区可按需勾选。
- **增量与冲突处理**：双方各自新增的记录都会保留，同一记录按更新时间取较新版；聊天材料追加缺失行并自动换算引用行号；Wiki 与技能走 Git 合并，冲突时保留本机版本并将远端另存为 `.remote.md`；数据口径以更新较晚的一版为正文，另一份放在旁边；物理删除不跨机传播。
- **安全隔离**：本机配置、密钥、API 令牌、采集游标和本地模型不会被打乱；检索索引与向量在本机按材料重新构建。新拉过来的定时任务和任务规则默认停用，避免两台机器重复执行或重复发消息。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OMEM_HOME` | 数据目录，同 `--home` |
| `OMEM_SYNC_MEMORY_ONLY` | 设为 `1` 后，设备拉取只在内存保留本轮密钥。也可为自动备份的服务设置 |
| `OMEM_PORT` | 服务端口 |
| `OMEM_URL`、`OMEM_TOKEN` | 连接远程 omem 的地址和令牌 |
| `OMEM_AUTH_CMD` | 输出身份凭据的命令，代替令牌 |
| `OMEM_SESSION`、`OMEM_AGENT`、`OMEM_MODEL`、`OMEM_EFFORT` | 远程调用时，在对方运行记录里登记的会话、Agent、模型和强度 |
| `OMEM_DATABASE_BACKEND`、`OMEM_POSTGRES_URL` | 数据库后端和 PostgreSQL 地址 |
