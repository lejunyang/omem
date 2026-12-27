# 连接其他平台

omem 自己内置飞书。其他平台（Notion、GitHub、Google、Slack、Jira、钉钉、微信……）由内置插件 `plugins/connect` 接入。插件把平台分成两类：

- **身份**：平台能说清“这是谁”，用它的永久 id（GitHub 的数字 id、Google 的 `sub`、钉钉的 `unionId`）记进 `identities`。可以登录、绑定账号，同时也能读取。
- **能力**：只保管令牌或 key，用来读取和采集。不登录、不绑定，不写 `identities`；账号页只显示它连的是哪个账号或工作区。

两类用的是同一份平台描述，区别只在于有没有“我是谁”的接口（`plugins/connect/identities.ts`、`china.ts` 里的 `who`）。

## 平台从哪里来

- **Nango 的目录**：运行时读 npm 包 `@nangohq/providers`（Elastic License 2.0，作为可选依赖安装，没有复制进仓库；npm 源里没有这个包时安装照常完成，只是没有 Nango 目录里的平台），由 `plugins/connect/nango.ts` 转换。收录全部 OAuth 2 平台，以及用 API Key 或账号密码连接、内容能变成材料的平台（文档与知识库、聊天、邮件与日程、会议与转写、代码、项目与工单）。
- **国内平台**：Nango 没有，写在 `plugins/connect/china.ts`，有微信扫码登录、QQ 互联、微博、钉钉、抖音、Gitee、百度网盘、阿里云盘、语雀。这些是按各平台公开文档写的，没有用真实应用验证过。
- **不收的**：OAuth 1、客户端凭据（应用身份）、两步换令牌、签名请求（支付宝、腾讯会议、AWS）、Nango 的 MCP 服务器，以及模板里用到占位符以外写法的平台。启动日志会打出能连接的数量，和因写法不支持而跳过的数量。

目录里每个平台的差异都由通用引擎 `plugins/connect/engine.ts` 处理：

- 授权页参数，scope 分隔符，PKCE 开关。
- 换令牌时 client 凭据放 Basic 头还是请求体，请求体是 JSON 还是表单，用 GET 还是 POST，参数改名（`appid`、`client_key`、`clientId`）。
- 响应里令牌的位置（Slack 的 `authed_user`、抖音的 `data`），出错时返回 HTTP 200 加错误码的写法。
- 调接口时令牌放在哪里：默认是 Bearer，也可以是自定义请求头（钉钉）或 query（微信、QQ）。

## 主人要做的

设置 → 采集 → 其他平台（列表只画出看得到的行，滚动查看，可以按名字、用途、范围筛选）：

1. 搜到平台，点“设置”。
2. 在平台的开发者后台建应用，把这里给出的重定向 URL（`<网页地址>/api/auth/connect-<平台>/callback`）填进去。
3. 把 Client ID、Secret 和平台要求的站点、租户填在这里。这些值存在 `secrets/connector-apps.json`，不进 `config.json`、快照和拉取，网页上只显示 secret 的后四位（`src/kernel/identity/login/apps.ts`）。
4. “开放”给成员（`auth.connectors`）。第一次填好时会自动开放。能当身份的平台填好后会出现在 设置 → 成员 的登录方式里，可以勾选用来登录，也可以设成主要登录方。

用 key 连接的平台（标“填 key 连接”，约 160 个，都是内容能变成材料的平台）不用建应用，所以大多没有要填的设置，行上只有“说明”。开放之后，每个成员在自己的账号页填自己在那个平台生成的 API Key（或账号密码），保存前 omem 用平台的检查接口试一次；之后助手以他的身份读那个平台。不开放就不出现在账号页，也没有人能连。少数要填站点（如 Confluence 的子域名）的，由主人在“设置”里填。

默认只申请只读权限。Google 各产品、Jira、Confluence、Slack、Dropbox、GitLab、Linear 在 `plugins/connect/server.ts` 的 `READ_SCOPES` 里预置了读取用的 scope；其他平台由主人在“额外的权限”里按平台文档填写。Slack 用 `user_scope` 申请，拿到的是成员本人的令牌，不是机器人令牌。

## 读取与采集

插件带几个工具（分组 `connect`，说明在 `skills/omem/references/connect.md`）和一个 Agent 档案（`connect-collector`，技能 `platform-capture`）。主助手的工具里有 `group:connect`；这些工具标了 `whenConnected`，只有这次运行的人连了这个插件的某个平台（连接正常）时才给（`Tool.available`、runner 的 `dropUnavailable`），没连平台的人和运行看不到它们。插件没有自己的侧栏页面，直接问主助手；大批量采集交给 `connect-collector`：

- `connect_list` 列出当前可用的平台、账号、接口地址和文档链接。查多个平台时，宿主先排除自己没有连接且不支持共享的平台。其余逐个核对，仍优先用自己的连接。
- `connect_request`：以本人的身份读接口。宿主带上令牌，只能发往这个平台的接口地址。GET 随便用；POST 只放行搜索、查询（最后一段路径含 search、query）、GraphQL query（不能是 mutation），以及少数已知只读的接口（Notion 的 search 和数据库查询，Dropbox 的列目录）。二进制内容不读，返回大小和类型。
- `connect_save`：存成材料，`uri` 是 `<平台>:<平台上的编号>`，同一个编号再存就是更新。材料的 `origin_key` 也取这个值，不同成员采到同一个平台对象时能认出来。空间按调用者能写的范围检查（`saveSourceFor`）。

没有平台包的平台，由 Agent 决定读哪些、怎么翻页、怎么拼正文。

## 平台包

结构复杂、又值得采集的平台，各有一个平台包（内置插件 `plugins/<平台>`）。平台包不管授权，授权仍用目录里的定义；它补三样东西：

- **功能**：每项对应要申请的 scope，替换目录里那一项笼统的“读取”。成员在账号页勾选要用的几项，一次授权；已经连接的，剩下没打开的同样勾选后一起授权。例如 Figma 拆成读设计稿、读评论、读项目和团队的文件列表、读版本历史、读组件库、读变量（仅企业版）、读开发资源，以及两项写：写评论、写开发资源（`figma_comment`、`figma_dev_resource` 用）。平台的应用后台要先开通这些 scope：授权链接里出现一个没开通的，平台会拒绝整次授权，所以设置里平台应用的“额外的权限”下面列出了各项功能会申请的。飞书以外的平台新授权会顶掉旧的，再打开一项功能时会把这条连接已有的 scope 一起申请。
- **读取器**：把平台上的一种东西读成 Markdown 材料。例如 Figma 的一个页面读成“画框 → 文字”，见下面的“Figma 按页面”。
- **增量**：容器类读取器（项目、仓库、频道、数据库、Figma 文件）有 `changes`，列出某个位置之后改过的东西，并给出下一次的位置。容器交出的一项本身也是容器时（项目里改过的 Figma 文件），框架按它现在装着的东西逐项读。`changes` 还可以带 `gone`：这个容器不再装着的东西，框架在这些项读完之后把盯着的空间里对应的材料标成删除（留墓碑，`deleteSource`）。

| 平台包 | 能读 | 能盯着（定时同步） |
|---|---|---|
| figma | 设计文件（整份）、文件的一个页面（画框文字、链接、组件、评论）；另有 `figma_*` 工具读节点树、渲染图、token、组件，写评论和开发资源（docs/v2/loops/ui-design.md §9） | 文件（按页面）、项目和团队里改过的文件（按页面） |
| github | issue 或 PR 和讨论、仓库里的文件 | 仓库里更新过的 issue 和 PR |
| google | 云盘文档（文档转 Markdown、表格转 CSV、幻灯片转文本）、Gmail 会话、日历日程 | 文件夹（三层以内）、Gmail 搜索条件、日历 |

工具：

- `connect_read`：用读取器读一项，可以同时存成材料。
- `connect_watch`：盯着一项或一个范围。

成员在账号页能看到自己的订阅，可以“立即同步”或“不再同步”。`platform_watches` 记录订阅人、读取器、目标、空间和同步进度。

- `platform-sync` 每 20 分钟检查一次，到各平台包设定的间隔才同步。先查订阅人能否写入目标空间，再用他自己的连接读取。移除旧材料前也要核对写权限。
- 读取器给出逐项游标时，一轮最多读 50 项。多项用同一个游标、这次没读完，宿主记下已读的种类和编号，下次从上一个完整的游标继续。读取失败就保留上次的进度。
- 同一订阅改名保留进度。改存到另一个空间时按平台的首次同步范围重新读取，旧空间的材料保留。换空间或取消订阅之后，旧请求返回的内容和进度都不再写入。

材料的 uri 是 `<平台>:<类型>/<id>`，例如 `figma:page/K1:0:1`、`github:issue/acme/app#7`。它同时作为 origin_key，所以同一项不论被谁、用哪种方式采到，都认得出是同一个东西。

### Google 分批同步

Gmail 的 `query` 和日历的 `calendar` 把进度保存在对应订阅的 `platform_watches.cursor`。接口仍只显示上次同步时间和错误信息。单项读取、云盘文件夹和其他平台的游标格式不变。

| 订阅 | 首次范围 | 每轮列表请求上限 | 每轮详情上限 |
| --- | --- | --- | --- |
| Gmail 搜索 | 近 30 天内有邮件匹配的会话，按整个会话保存 | 3 次，每页 100 个会话 | 50 个会话 |
| Google 日历 | 前后各 30 天 | 4 次，每页 250 个日程 | 50 个日程 |

- 首次请求前先记下当时的时间范围。只要还有待取的编号，就先读正文。空页有下一页时继续翻页，空页和无效页令牌也计入本轮请求次数。
- 本轮正文处理完才保存下一批。详情已不存在时跳过，限流、临时故障或权限不足时保留进度。全部页和正文处理完才推进时间，增量查询回看一秒，按编号和版本去重。Gmail 没有返回版本时可重读同一会话。
- 续页令牌失效时从原范围重新列出。每类去重记录最多保留 2000 项，更早的项目重读时按材料 URI 更新。遇到循环页令牌或同一页反复失效会显示错误。
- 进度跟随订阅、空间、查询和连接账号。平台没给出账号编号时，宿主用本次授权的随机标记区分同名连接。刷新令牌沿用标记，重新连接生成新标记。旧授权的续期结果不会覆盖新授权。

### Figma 按页面

设计规范文件常有几十个页面，整份 JSON 很大。Figma 平台包（`plugins/figma/pages.ts`）按页面读，每页一份材料：

| 读取器 | id | 做法 |
|---|---|---|
| `file`（容器） | 文件 key 或链接 | `changes`：`GET /v1/files/<key>?depth=1` 取页面清单，再取一次评论；游标是 `lastModified`、评论条数和最新一条评论（或解决）的时间，变了才把每个页面交成 `page` 项，`gone` 带上 `file:<key>`（以前整份存的那份材料，换成按页面后留墓碑）。`read`（`connect_read` 直接读）逐页读、拼成一份，最多 20 万字符，超了写明“还有 N 个页面没列” |
| `page` | `<文件 key>:<页面 id>`，或带 `node-id` 的链接 | `GET /v1/files/<key>/nodes?ids=<页面 id>`，流式累计字节，超过 32 MB 放弃这一页，正文写“这一页太大，没读：<页面名>（N 个顶层节点）”。链接指的不是页面时，用 `?ids=<节点>&depth=1` 找它所在的页面，找不到就读这个节点本身 |

- **哪些页面**：名字全是 `—`、`-`、空白的分隔页不交出；没有文字也没有组件的页面读了不存。不按名字猜废弃。
- **材料**：标题 `<文件名> · <页面名>`，链接 `https://www.figma.com/design/<key>?node-id=<页面 id>`，`updatedAt` 是文件的 `lastModified`。页面正文没变时 hash 相同，不算改动。
- **正文**：每个顶层画框（FRAME、SECTION、COMPONENT、COMPONENT_SET、GROUP、INSTANCE）一节 `## <画框名>`，下一行“在 Figma 打开”的链接；画框名是空的或 Figma 默认名（`Frame 12`）时用画框里字号最大的那段文字。文字按阅读顺序：按 `absoluteBoundingBox` 的中线分行（相差不到约 0.6 倍字号算同一行），行内从左到右，同一行用 ` | ` 连起来；不去重。比正文（出现最多的字号）大 1.2 倍以上的最大两档字号写成 `###`、`####`。整段或局部（`characterStyleOverrides`）的超链接写成 Markdown 链接，指向节点的链接写成那个节点的 Figma 地址。文字里的换行写成 ` / `。组件集列一次（变体不逐个列），实例里的文字照常读。没有文字的画框（图标、插图）不单独成节，里面的组件名收在最后一节“（没有文字的组件）”里列一次，最多 300 个。不可见的节点不读。每个画框最多 2 万字符。画框以外的文字收在最后一节“（画框以外的文字）”。
- **评论**：钉在页面里某个节点上的评论放在这一页末尾“## 评论”，注明在哪个画框；没钉节点的放在第一个页面。评论接口一次返回整个文件，一次同步里只取一次（页面清单和评论在插件里按账号和文件记两分钟）。
- **只有文字**：尺寸、颜色、布局仍用 `figma_node`，渲染图用 `figma_render`。

插件写平台包用 `api.platform({ provider, features, readers, syncMinutes, guide, shareable })`，见 docs/v2/plugins.md。

### 共享给成员

平台包写了 `shareable: true` 的平台（现在只有 Figma），连接的主人可以在账号页把自己的连接共享给成员，做法和凭据的出借设置一样（`src/kernel/identity/connections/connection-sharing.ts`）：

| 选项 | 谁能用 |
| --- | --- |
| 只给自己（默认） | 只有主人 |
| 指定成员 | 列出的成员 |
| 所有成员 | 每个启用的成员 |

- **什么时候用共享的**：成员自己没有这个平台的连接时，插件的 `ctx.connection()` 返回共享给他的那条（本人的优先，其余按连接的先后），带 `shared`（主人和调用的人）。他自己有连接时，哪怕过期了也不借用，提示他重新授权。访客不能用。
- **工具**：`whenConnected` 的工具对能用共享连接的人开放。平台上显示的是主人的名字，所以代成员写的内容要注明是谁让写的：Figma 评论末尾写“（由某某经 omem 发出）”。
- **记录**：改共享范围写 `connections.sharing` 审计；内置插件的写工具用共享连接写时，审计的 actor 是调用的人，`connectionOwner` 是主人。
- **不能共享的**：飞书这类能以本人身份在别处写的连接不提供这一项。

## GitHub 的日常开发工具

GitHub 平台包除了读取器，还以连接的这个人的身份给助手一套工具（`plugins/github/`：`read-tools.ts`、`write-tools.ts`、`ci-tools.ts`，`server.ts` 只做登记；用法在 `skills/omem/references/github.md`）。

| 分组 | 工具 | 第一次出现时的档位 |
|---|---|---|
| `github` | `github_repo`、`github_pulls`、`github_pull`、`github_issues`、`github_search` | 不问 |
| `github-write` | PR（建、改、评审人、评审、关闭）、评论、issue（建、改、关闭）、分支（建、删）、发布（草稿、发布、删除） | 关闭、删除、发布、`github_pr_review` 每次问，其余不问 |
| `github-ci` | `github_checks`、`github_runs`、`github_run`、`github_run_rerun`、`github_run_cancel`、`github_workflow_dispatch` | 手动触发每次问，取消做完告诉 |
| `object-actions` | `github_merge_pull_request`（事项页的“合并”按钮） | 每次问 |

- **检查的判断**：check runs 和 commit statuses 合起来给出“通过 / 未通过 / 进行中 / 没有检查”（`checks.ts` 的 `commitChecks`、`verdictOf`），PR 对象的“检查”字段和 `github_checks` 用同一个。
- **Actions 日志**：`/actions/jobs/{id}/logs` 回 302 到带签名、不要令牌的地址；连接只到 api.github.com，所以取到 `location` 后用宿主的 `api.fetch` 下载。日志去掉时间戳和颜色码，只留出错行附近和末尾，总长有上限。`actions.ts` 的 `failedRunSummary` 给 CI 跟进复用。
- **权限不够**（`access.ts` 的 `accessProblem`）：比对 `x-accepted-oauth-scopes` 和 `x-oauth-scopes` 认缺的 scope；403 提到 OAuth App access restrictions 或 SAML 的是组织限制（`x-github-sso` 或正文里的链接）；404 而连接没有 `repo` 的多半是私有仓库；“Resource not accessible by integration” 是应用没装或没给权限；带 `x-ratelimit-remaining: 0` 或 `retry-after` 的是限流。缺 scope 和私有仓库走 `ctx.needAccess` 发补授权通知、授权回来接着做；组织限制和应用没装发 GitHub 的页面；其余 403 告诉模型去找仓库管理员，不发卡片。写工具在连接报了 scopes 且没有 `repo` / `public_repo` 时先走 `needAccess`，不发请求。
- **功能**：读公开仓库（`read:user`）、读私有仓库（`repo`）、写：PR、issue、合并和 Actions（`repo`，id 仍是 `merge`）、改工作流文件（`workflow`）、组织和团队（`read:org`）。补授权的链接带上已经有的功能，新令牌不会少掉原来的权限。

## 宿主为此加的

- 平台包：`src/kernel/modules/plugins/catalog/platforms.ts`（注册表、盯着、同步），`api.platform` / `api.platforms` / `api.text.html`，`ctx.watches`；功能可以被平台包覆盖（`overrideFeatures`）。平台没返回授了哪些 scope 时，按申请的记（`auth_states.scopes`）。

- `LoginProvider`（`src/kernel/identity/connections/providers.ts`）新增这些字段：
  - `identity: false`：能力连接器。
  - `credentials`：用 key 连接，带 `verify`。
  - `appFields`：主人要填的应用配置。
  - `apiBase` 可以是函数：接口地址依赖主人填的站点时用。
  - `sign`：令牌放在请求的什么位置。
  - `group`、`docs`：用途分组和文档链接。
- 授权流程方法 `authorizeUrl`、`exchange`、`whoami` 改为可选，用 key 连接的提供方没有它们。
- `canLogIn`：判断一个提供方能否登录、绑定；`offeredConnectors`：列出账号页可以连接的平台。
- 登录流程：能力连接器只接受 `connect`，回调时只存令牌，不调用 `bind`。
- 接口：`POST /api/auth/connections/:provider/credentials`（用 key 连接）、`PUT /api/auth/providers/:id/app`（主人填应用配置）；`GET /api/auth/providers` 和 `GET /api/auth/connections` 带上分组、身份、key 字段和配置项。
- 插件接口：
  - `api.appConfig(provider)`：读本插件连接器的配置。
  - `api.fetch`：宿主的 fetch，测试时可以替换。
  - 功能可以是函数：随主人的设置变化。
  - `ctx.saveSource`：插件工具存材料。
  - `ctx.needAccess({ provider, features?, scopes?, reason, link? })`：调用时权限不够。没有 `link` 时走 `src/kernel/identity/connections/connect-wait.ts` 的 `needConnection`（任意 provider，飞书照旧）：发带链接的通知，记下会话，授权回来 scopes 够了由 `connectionGranted` 接着做（非飞书的 provider 本人也接着做）；有 `link` 时只发那个平台页面（`needOutsideAccess`），不登记。登录页认得只能连接、不能登录的平台（`#/login?provider=connect-github&features=…`）。
- 插件工具：
  - `group`：分进 `<插件 id>` 或 `<插件 id>-<用途>` 组，不能占别人已经有工具的组；`TOOL_GROUPS` 可以先留空的静态条目（带 `doc`），插件加载时填、卸载时清空。
  - `rung`：第一次见到时的审批档位，只种一次（kv `object_action_rung:<工具>`，和对象动作共用，已经种过的不再动）。
  - 内置插件的 `write` 工具每次调用宿主记一条 `audit_events`（`plugin.tool.write`：谁、工具、短参数、结果一句话，正文只记长度）；对象动作照旧记 `object.action`，不重复记。

## 限制

- 一个人对同一个平台只有一条连接。Notion、Slack 这类按工作区授权的平台，连第二个工作区会替换第一个。
- 平台的站点、租户由主人统一填写。同一个平台的成员要在同一个站点上，例如同一个 Jira 站点。
- 用 key 连接的平台不确认身份，只当凭据用。
- 微信、QQ、企业微信要求回调域名备案，本机或局域网地址用不了。企业微信、腾讯会议、支付宝没有接入，它们要用应用身份或签名请求。
