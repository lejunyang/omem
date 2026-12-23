# 外部只读访问：给聊天里的引用一个能打开的网页地址（设计稿，未实现）

状态：设计，2026-10-20。实现前先按本文核对，有变化改本文。

文末的[云端后端调工具](#云端后端调工具)已实现，可以独立启用。

## 1. 要解决的问题

助手在飞书里回复时，会引用代码、材料和运行记录。现在这些引用只有两种结果：

- 本机路径（`/data/…/repo/src/a.ts#L10`），在手机或别的电脑上打不开；
- omem 网页的内部地址（`#/sources/…`），只有本机或已配对的设备能打开。

2026-10-20 起，发到聊天里的本机路径会改写成“仓库 · 路径:行号”纯文本（`src/kernel/channels/common.ts` 的 `localPathLinks`），短代码直接贴在消息里，文件作为附件发送。剩下的缺口是**大段代码和长材料**：需要一个在飞书里点一下就能打开、只读、到期失效的网页地址。

## 2. 结论

给每条要外发的引用签一个**只读分享链接**：

```
https://<对外地址>/s/<分享令牌>#L120-L140
```

- 分享令牌只授权**一个对象**（一份材料、一个 Wiki 页面或一次运行）的只读查看，有到期时间，可撤销；
- `<对外地址>` 由本人配置（自定义域名），没配时自动用本机可达地址（IP:端口）；
- 打开后是精简的只读页面：材料按行号高亮、代码带语法高亮和所在文件路径，不加载完整的 omem 界面，不暴露其他数据。

## 3. 设计

### 3.1 对外地址：`config.web.publicUrl`

按顺序取第一个可用的：

1. `config.web.publicUrl`：本人配置的完整前缀，例如 `https://omem.example.com`。支持带路径前缀（反向代理挂在子路径下）。
2. `config.web.publicHost`：只配主机名或 IP 时，补上协议和当前监听端口。
3. 自动探测：取本机网卡地址里**非回环、非链路本地**的第一个 IPv4（与配对码选地址的逻辑相同，见 `src/kernel/peers/peers.ts`），拼成 `http://<ip>:<port>`。只在服务监听在 `0.0.0.0` 时可用；监听 `localhost` 时不生成外链。

`omem setup` → 渠道里加一项“对外访问地址”，显示探测到的地址、让本人填自定义域名，并用一次 HTTP 请求自检（访问 `/s/_health`）。

自定义域名的 HTTPS 由本人的反向代理（Caddy、Nginx、公司网关）负责，omem 不管证书。文档里给一段 Caddy 配置示例。

### 3.2 分享令牌：`shares` 表

```sql
create table shares (
  token_hash text primary key,     -- sha256(令牌)，库里不存明文
  kind text not null,              -- source | page | run
  target text not null,            -- 材料 id / 空间:slug / 运行 id
  lines text,                      -- 'L120-L140'，可空
  user_id text not null,           -- 谁的权限签出的
  created_at text not null,
  expires_at text not null,
  revoked_at text,
  views integer not null default 0,
  last_view_at text
);
```

- 令牌 `os_` + 24 字节随机数 base64url，与 API 令牌（`om_`）、工具令牌（`ot_`）分开前缀，不能互换使用。
- 默认有效期 7 天，`config.web.shareDays` 可改；本人可在网页“设置 → 对外分享”里看到所有分享、访问次数，一键撤销。
- 同一对象同一行段在有效期内复用同一个令牌，避免一次回复生成一堆链接。

### 3.3 谁来签链接

在 `resolveCitations`（发往聊天渠道的最后一步）里统一处理，不让模型自己拼地址：

| 引用 | 现在 | 有对外地址时 |
| --- | --- | --- |
| `src:<id>#L…`，材料本身是网页或飞书文档 | 原始 URL | 不变 |
| `src:<id>#L…`，代码或本地材料 | 纯文本标签 | `/s/<令牌>#L…` |
| 仓库内的本机路径 | “仓库 · 路径:行号” | 能对上已索引材料时同上；对不上保持纯文本 |
| `/tmp`、数据目录下的生成文件 | 文件名纯文本 | 不签链接，仍要求作为附件发送 |
| `[[wiki]]` | 纯文本 | `/s/<令牌>` 页面 |

签发时用**本次回复所属用户**的 `accessibleSpaces` 检查对象是否可读，读不到就保持纯文本。也就是说，分享链接不会比签发者本人能看到的更多。

个人空间里的材料、记忆、页面不签快照：链接指向网页上它自己的页面，要登录才打得开（`src/kernel/identity/shares.ts` 的 `personalPage`）。设成“仅私下”的，回答会被别人看到时连这个链接也不给。团队空间的内容不变。见[多人使用](./multi-user.md)的“仅私下”。

### 3.4 只读页面 `/s/:token`

- 服务端路由，不走前端 hash 路由，也不需要登录；只认分享令牌，不认 API 令牌和 Cookie。
- 返回一个独立的小页面（服务端渲染的 HTML + 少量 CSS，代码高亮用已打包的 highlight 资源），内容只包括：对象标题、空间名、更新时间、正文（材料按行号，指定行段滚动到位并高亮）。
- 不提供：搜索、其他材料的链接、记忆、事项、运行详情里的工具调用和补丁以外的数据。运行分享只展示任务、结论和 diff。
- 所有采集来的 HTML 内容照网页约定过 DOMPurify；代码与纯文本按文本转义输出。
- 响应头：`Cache-Control: private, no-store`、`X-Robots-Tag: noindex`、`Referrer-Policy: no-referrer`，防止被缓存和收录。

### 3.5 安全边界

- 现在的规则保持不变：没有配置令牌时，API 只信任本机请求。`/s/` 是唯一对外开放的入口，其余路由的鉴权不放宽。
- `/s/` 按 IP 限速（例如每分钟 60 次），令牌错误不区分“不存在 / 过期 / 撤销”，统一 404。
- 材料被删除（墓碑）或对象所在空间对签发者不再可读时，链接失效。
- 多台设备：分享只在拥有材料的那台机器上签发和提供；`peer open` 的转发不经过 `/s/`。

## 4. 不做的事

- 不做公开发布（无期限、无令牌的页面）。需要长期公开的内容应写成飞书文档。
- 不做外部用户的登录体系；只读分享就是令牌即权限。
- 不替本人申请域名、证书或打通公网；内网 IP 能访问就够了，跨网络访问由本人的网关负责。

## 5. 实现顺序与验收

1. `config.web.publicUrl` / `publicHost` 与地址探测，`omem setup` 自检。验收：配置与不配置两种情况下都能给出地址或明确说明不可用。
2. `shares` 表、签发与撤销函数、网页“对外分享”列表。验收：过期、撤销后访问返回 404。
3. `/s/:token` 只读页面（材料、Wiki、运行三种）。验收：1440 与 390 宽度无横向溢出；行段高亮正确；页面里没有指向其他对象的链接。
4. `resolveCitations` 接入，带权限检查。验收：飞书里引用代码材料得到可点开的链接；其他用户的会话里引用不了本人私有空间的材料。
5. 同步 README、状态表（`docs/v2/status.md`）、acceptance、wiki changes。

## 云端后端调工具

无 MCP 的云端会话默认只收到宿主选好的材料。想让它自己核对原文，先把 `webUrl` 配成云端能访问的公网 HTTPS 地址。反向代理使用路径前缀时，把前缀也写进去。

云端若与 omem 在同一个内网里，本人可以打开“允许内网地址”（`agents.cloudTools.privateAddress`），`webUrl` 用内网的 http 地址，例如 `http://10.0.0.5:4317`。凭据会以明文在内网里传；探测照样要通过、要本人确认。

L1 可选 `search`、`read_source`、`read_page`、`read_item`，以及研究和流程交结果的工具。签发时与本轮角色工具取交集。L2/L3 直接授予本轮角色工具，成员和空间权限照常检查。L3 开启 Git 后可接单仓库编码和只读评审，其他需要本机能力的试验和任务仍用本机后端。

### 豆包按人探测和运行票

探测只由本人做，按后端档案保存，宿主收到回调才判定（2026-12-10 起；之前按人分别探测）。云端环境对每个人都一样，本人确认的级别对所有授权了豆包的人生效；成员只需要自己的豆包授权，每轮用自己的令牌和身份跑，运行时仍按本轮用户核对身份。固定脚本检查 git、Node、npx、公开 npm 源的当前版本轻量 CLI，另检查插件声明的命令名。每个 `cloudIdentity` 来源跑一次 `omem whoami --probe <一次性ID>`，记录 authenticator 与用户，再和豆包令牌的实际主人核对。探测时拿到的身份只是会话里短期令牌的样本，它的到期时间不参与判定和确认，界面也不显示。

| 级别 | 条件 | 工具和默认任务类别 |
| --- | --- | --- |
| L0 | 授权可用，尚无已确认的工具探测 | 提示中的材料；chat、writing、lint、routine |
| L1 | 宿主收到有效工具回调并经确认 | 原 HTTP 协议、配置与角色共有的工具；类别同 L0 |
| L2 | 环境完整，插件身份与令牌主人一致并经确认 | cloud-cli 调全部角色工具；默认再加 watch、agents |
| L3 | L2 加 npx 和公开 npm CLI 输出、临时 Git 往返，宿主核对提交与作者并经确认 | 默认再加 coding、review；开启 Git 后编码用写票，评审用只读票 |

本人设了 `allowClasses` 就用所设的类别。编码和评审需已确认的 L3、开启 `agents.cloudTools.git`，且一轮只绑定一个仓库。`cloudCommands` 是后端档案上的开关，默认关闭；开启后已探测到的命令只用于只读巡检、分诊、取数的候选。命令写操作仍由本机审批。调用方可用 `protectedCommandWrite` 明确标记这类运行，除 L3 单仓库编码外，其他写文件的档案仍需要本机工作区。

L2/L3 每轮提示带这条命令，票按轮次作废：

```sh
OMEM_URL=<webUrl> OMEM_RUN_TICKET=<票> OMEM_AUTH_CMD='<插件凭据命令>' npx -y @omem-ai/cli@<宿主版本> tool <工具> '<JSON参数>'
```

L2/L3 的 CLI 分开发送身份和运行票：Authorization 是独立身份，`X-Omem-Run-Ticket` 是票。宿主要求两者认成同一用户，并使用已确认的身份来源。只有票拒绝；只有身份按外部客户端的 `peer-agent` 权限调用。

L1 保留原 HTTP 协议，只凭运行票调用配置与角色共有的工具：带头协议用 Authorization 发票，无头协议用一次性 URL。L1 不要求独立身份，确认说明为“确认后允许该后端调用配置内的云端工具”。各级的票都在回复和运行事件里打码。

本人的运行连续三轮身份或运行绑定失败自动降一级，同一轮重试只计一次；成员的运行失败不计（多半是他自己的授权或身份问题，不该让所有人降级）。成功运行清零计数。探测只在本人手动发起时跑，宿主不定时重探（2026-12-08 起）；重新探测得到的结果先待确认，升级、降级都由本人确认后切换。回调地址、后端启动配置、启用的插件或插件的身份来源变了，原确认不再生效，按 L0 用：探测记录分项保存这几样（`fingerprintParts`），宿主发现变化时通知本人一次，写明是哪一项、新增或去掉了什么；2026-12-10 之前的记录只存了总的哈希，说不出是哪一项。

| 接口 | 权限和请求 | 返回 |
| --- | --- | --- |
| POST /api/auth/whoami | authenticator 凭据；正文 `{probe?}` | authenticator、userId、name、expiresAt、probe；同时记审计 |
| GET /api/cloud-tools | 本人；可带 userId 查询某人 | 地址、配置、用量和 profiles |
| POST /api/cloud-tools/probe | 本人；`{backend,userId?}` | 最近探测 Probe |
| POST /api/cloud-tools/probe/confirm | 本人；`{backend,id,userId?}` | 已确认 Probe 和 confirmation 说明 |
| GET /api/me/cloud-tools | 已登录成员，只看自己 | profiles（本人的探测，只读） |
| POST /api/me/cloud-tools/probe、…/probe/confirm | 成员调用返回 403 | 探测和确认由本人统一做 |

`profiles` 每项含 `backend`、`userId`、对这个人生效的 `level`、`reason`、本人最近的 `probe` 和已确认的 `active`；成员看到的带 `shared: true`。Probe 的字段如下：

| 内容 | 字段 |
| --- | --- |
| 基本信息和确认 | id、userId、at、url、mode、level、confirmed、confirmation |
| 身份 | identitySources、identityResults、选用的 identity；记录 source、authenticator、userId、expiresAt、reason |
| 环境 | environment.git、node、npx、cli 的输出，commands 的命令路径或 null |
| Git 往返 | git.ok、reason；成功时含宿主核对的 commit、author |
| 失败与降级 | failures、failureReason、lastFailureRun |
| 探测配置核对 | fingerprint；界面无需显示 |

Agent 页应同时显示生效级别和待确认的探测结果，展示日期、身份来源、有效期、环境与原因。确认按钮提交最近 Probe 的 id。升到 L2 及以上时，提交前必须展示 confirmation 的原话：

> 豆包在云端以你的身份运行，能以你的身份操作飞书（建文档、发消息），这一点 omem 拦不住；派什么活由允许的任务类别控制

L3 的确认说明另包含：“编码时代码会进入豆包云端沙箱，推回 omem 后照常检查和评审，推到 origin 仍由本人确认”。界面使用返回的完整 `confirmation`，不要自行删减。

运行页用 `GET /api/runs/:id` 的 `run.output.gitExchange` 显示两类结果：

| 展示 | 字段与含义 |
| --- | --- |
| 交换仓库 | branch；status 为 open（开放）、held（重启持有）、closed（已关闭）或 retained（裸仓库保留待处理） |
| 导回 | import.status 为 imported（已导回）、unchanged（没有新提交）或 retained（保留待处理）；commits 和 head 为导回的提交数及目标 |
| 保留原因和位置 | import.reason；import.ref 为工作仓库中的 `refs/heads/omem-cloud/<运行>`，可据此处理脏工作区或分叉 |

仓库 `closed` 时，`import.status=retained` 表示临时仓库已清理，提交仍保存在工作仓库的独立分支。`via: git-http` 的运行事件记录 push、导回与错误，不显示票和身份。云端 `report_tests` 的 createdBy 带 `cloud:`，note 标“仅供参考”；宿主检查结果仍走现有交办字段。

`GET /api/runs/:id` 的 `run.output.cloudExecution` 含 `backend: "doubao"`、`commandsApproved: false` 和 `notice`，运行页据此显示“在豆包云端执行，命令未经 omem 审批”。本期提供字段，网页展示另行接入。

沙箱内的文件用工具交正文。`trial_report`、`stage_report` 和 `record_finding` 的 `evidence_text` 最多 4000 字符，保存为本轮的文本产物。无头 GET 还受请求地址长度限制，长输出请摘录关键部分。

公网入口只转发探测、云端工具和按运行的 Git 请求。下面的 Nginx 配置适用于独立域名、路径从根开始的部署。把 `map` 放进 `http` 块，把 `location` 放进该域名已有证书的 HTTPS `server` 块。带头工具请求必须携带云端运行凭据，宿主再检查有效期、次数和本轮权限。

```nginx
map "$request_method:$uri:$http_authorization" $cloud_tools_allowed {
    default 0;
    "~^(GET|POST):/api/cloud-tools/challenge/[a-f0-9-]+:(Bearer probe-[a-f0-9-]+)?$" 1;
    "~^POST:/api/auth/whoami:Bearer .+$" 1;
    "~^GET:/api/tools:Bearer .+$" 1;
    "~^POST:/api/tools/[a-z][a-z0-9_]*:Bearer .+$" 1;
    "~^GET:/api/tools/turn/oct_[A-Za-z0-9_-]+(/[a-z_]+)?:$" 1;
    "~^GET:/api/runs/[A-Za-z0-9_-]+/git/info/refs:(Basic [A-Za-z0-9+/=]+|Bearer oct_[A-Za-z0-9_-]+)?$" 1;
    "~^POST:/api/runs/[A-Za-z0-9_-]+/git/git-(upload|receive)-pack:(Basic [A-Za-z0-9+/=]+|Bearer oct_[A-Za-z0-9_-]+)$" 1;
}

location / {
    access_log off;
    error_log /dev/null;
    if ($cloud_tools_allowed = 0) { return 403; }
    proxy_pass_request_headers off;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-Omem-Run-Ticket $http_x_omem_run_ticket;
    proxy_set_header X-Omem-Identity $http_x_omem_identity;
    proxy_set_header Content-Type $content_type;
    proxy_set_header Content-Encoding $http_content_encoding;
    proxy_set_header Git-Protocol $http_git_protocol;
    client_max_body_size 50m;
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_pass http://127.0.0.1:4317/;
}
```

全局 HTTP 令牌在本机配置文件中管理。通用设置接口省略该字段，保存其他设置时保留本机的值。

管理接口、撤销和云端选项的修改需要本人的 API 令牌或已登录的本人会话。成员只能用上面的自助接口查看对自己生效的级别。

本机 CLI 未配置全局令牌时，会在本机库中登记一次性探测凭据的哈希。服务端只在发起探测时接受它，收到请求就核销。CLI 中途退出时，尚未使用的凭据也会在签发后 60 秒失效。

从主干库首次升级到云端工具时，原有手工令牌继续有效。升级前已有 `cloud_tool_usage` 表的库会一次性撤销旧探测命令可能遗留的本人 API 令牌。这些库的旧记录只标有名称 `cloud-tools probe` 且客户端为空，手工创建的本人令牌若也符合这两个条件，升级后需重新签发。

1. 运行 `omem cloud-tools probe <后端档案 ID>`。宿主开一个临时会话，验证后端能带 Authorization 测试头发 GET、POST JSON，宿主收到有效请求即记录通过（`header`）。做不到时，后端可另试无头 GET，沿响应里的 next 地址提交 JSON 查询参数，宿主收到有效参数即记录通过（`url`）。两种都失败时返回原因。测试值没有库权限，会话用完即清理。
2. 本人核对结果，向 `POST /api/cloud-tools/probe/confirm` 提交 `{"backend":"档案 ID","id":"这次探测的 id"}`。换公网地址或重新探测后需要重新确认。
3. 在配置的 `agents.cloudTools` 里设置下列选项。通过 API 修改时，在已有设置上更新，使用 `PUT /api/settings` 保存。下一轮生效。

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| enabled | false | 本人控制总开关 |
| backends | [] | 逐个填写已探测的后端档案 ID |
| tools | search、read_source | L1 与角色工具取交集；L2/L3 使用全部角色工具，成员权限仍会裁剪 |
| ttlMinutes | 15 | 凭据续期窗口，范围 1–30 分钟。窗口到期后的请求会核对运行状态，仍在运行就续期；运行结束、取消或会话清理时立即作废 |
| maxCalls | 32 | 同一运行共用的次数上限，范围 1–100。查看参数、调用成功和工具返回错误都计次 |
| credentialIn | channel | L1 优先走适配器安全通道，message 写入当轮消息；L2/L3 用本轮连接中的 CLI 命令 |
| git | false | L3 探测往返和编码评审的 Git 开关；关闭后不派编码或评审 |
| gitMaxInputMB | 50 | Git 包上限，范围 1–1024 MB；反向代理需使用相同上限 |

选 **message** 意味着这串凭据会留在云端那次会话的历史里，直到会话被删除。它只限本轮，可调用勾选且本轮有权使用的工具，沿用本轮的空间权限。宿主只保存凭据的哈希。只支持 URL 的后端每请求一次就换一个地址，沿响应的 `next` 继续。对外反向代理应关闭这些工具路径的原始 URL 访问日志。

在运行页查看工具名、参数和结果状态，对应事件带 `via: cloud-http`，失败时记录截断、脱敏的错误原因。调用名单外的工具会收到本轮工具名和用途；无头 GET 的名单外工具错误和工具返回的参数错误都保留 `next`。凭据签发和作废进审计记录。单个工具结果超过 32 KB 时只保留开头并提示缩小范围。次数用完或授权结束时应停止请求。

按运行的 Git 交换端点是 `<webUrl>/api/runs/<运行id>/git`。`agents.cloudTools.git` 默认关闭；打开后由后端显式开放本次交办工作区，并给运行票指定 `git: read` 或 `write`。Basic 的用户名随意、密码是运行票，也接受 Bearer；独立身份放在 `X-Omem-Identity`，同样核对本轮用户。

没有凭据时返回 401 的 Basic challenge；编码结束或 `finish_task` 前导回收到的提交，运行结束后票和交换仓库一起清理。工作区脏、切分支或分叉时保留 `omem-cloud/<运行>` 分支，并记未导回原因。重启保留活跃仓库和票哈希，接回后恢复原范围；排队接回时返回 503。只读票能 clone / fetch，写票只能推交办分支；origin 的确认推送仍由宿主执行。

`gitMaxInputMB` 默认 50 MB，修改它时需同步反向代理的请求体上限。凭据助手用法为 `git -c http.extraHeader="X-Omem-Identity: $OMEM_IDENTITY" -c credential.helper='!npx -y @omem-ai/cli@<版本> git-credential' clone <本轮Git地址>`。票放在 `OMEM_RUN_TICKET`，身份按本轮给出的 `OMEM_AUTH_CMD` 获取。轻量客户端也支持这个助手。详细边界见 [豆包云端后端](../adapters/doubao-cloud-backend.md#51-代码怎么进沙箱怎么回来)。

本人可用 `GET /api/cloud-tools` 看地址、各后端最近的探测时间和结论、当前有效凭据数，以及最近 50 个使用记录中的次数和错误。设置页的探测操作调用 `POST /api/cloud-tools/probe`，请求体为 `{"backend":"档案 ID"}`。全部作废用 `POST /api/cloud-tools/revoke`，返回本次撤销的数量。要阻止后续运行签发新凭据，同时关闭总开关。
