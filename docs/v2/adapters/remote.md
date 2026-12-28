# 远程操作与录制技能

本人在网页上打开 omem 所在机器的一个浏览器页面或整个桌面，远程用键鼠操作；需要把一件事教给助手时，先用一句话说要做什么，开始录制，自己做一遍，停下后助手把录到的步骤、页面变化和网络请求整理成技能，在同一页上和本人对话改到满意再保存。看、操作、录制都由 ai-auto-desktop（`aad`）完成，omem 只负责起停进程、转发画面、保存录制和对话。只装 `aactl` 或模拟器的机器也能显示「远程」入口。

第三种会话是设备。ai-auto-android（`aactl`）提供 Android 真机的画面和人工操作。本人可以直连手机，获准使用插件设备的成员可以在设备池选机。其他成员依照逐台授权查看或操作。设备会话不录制。

从「远程 → 设备」打开 [Android 模拟器](#android-模拟器)。成员按权限选择在自己的浏览器或服务端运行。手机在单独的标签页里启动。用户可以授权右侧对话操作这台手机，也可以另开飞书私聊授权。

## 用法

1. 在“远程”页新建会话，选择“浏览器”“桌面”或“设备”。
   - 浏览器：填网址，选资料。临时资料关掉就清空；长期资料是数据目录里的一个目录，保留登录，每人一份（本人的在 `remote/profiles/<名>`，别人的在 `remote/profiles/@<用户>/<名>`，看不到也打不开别人的）；本人还可以复制这台机器上 Chrome、Edge、Brave 某份资料的登录（复制到一份临时资料里，平时用的资料不动；资料被占用时可勾选“先关闭占用这份资料的浏览器”：长期资料先结束同一人的旧远程会话，aad 核对占用进程的资料目录、身份与启动时间后关闭进程；本机残留锁先检查主机和 PID，PID 已退出才清理，仍在运行却不属于这份资料的 PID 不会被误杀）。这台机器的浏览器是本人的登录，所以列出和复制本机资料只有本人能用，其他有“操作桌面”权限的人被拒（403）。默认只在远程画面里看和操作；勾选“在运行 omem 的电脑桌面上也显示浏览器窗口”后，那台电脑前的人也能直接操作这个窗口。Linux 后台服务需要连接到 X11 桌面；没有 `DISPLAY` 时网页禁用显示窗口，浏览器仍可无窗口使用。从桌面终端重启服务后会保留该桌面的显示与认证环境。
   - 桌面：整个桌面、某块显示器或某个窗口。
   - 设备：本人选择一台已连接的 Android 设备，也可以用 `host:port` 连接无线调试端点。设备池由插件接入，选中设备池后可以指定一台或请来源分配。
2. 每个会话一个标签页（标签上的 × 或鼠标中键关闭）。画面在左侧，直接点击、右键、打字、拖拽、滚动；输入法组好的字才发出去，组合键（Ctrl+A、Ctrl+C……）原样送过去，Ctrl+V 粘贴的是这边的剪贴板，各种格式和文件原样到远程，远程复制的带回这边（aad 0.0.9 起；做法和浏览器的限制在 aad 仓库的 `docs/plan/clipboard-transfer.md`，旧版只带文字）。上传走查看页的 WebSocket，带回的图片和文件是 `GET /remote/<id>/clipboard/<id>?token=…`，omem 的转发原样转 `Content-Disposition`，不用另开接口。Mac 上 ⌘ 当 Ctrl 用（远程不是 Mac 时）。浏览器会话上方有地址栏（旁边是“刷新画面”），页面按查看页的大小排版。查看页的连接断开时（aad 的查看页显示“已断开”，自己不重连），远程页按 1、2、4…秒（最长 30 秒，最多 8 次）重新加载查看页，画面上方显示“正在重新连接”；会话已经结束就从标签里去掉。地址栏换页先按 aad 的 `control_act navigate`，aad 的页面快照被截断（真实页面一般都是）时它拒绝动作，这时改用浏览器自己的调试端口 `Page.navigate`。右侧是和助手的对话。地址栏右边的“单独打开”在新标签页打开 `#/remote/<会话>`：`App.vue` 对这个路径不画侧栏，`Remote.vue` 只留地址栏和画面（没有标签、设置、录制和助手；正在录制时地址栏显示“录制中”），会话已经结束时说明并给回远程页的链接。“全屏操作”对地址栏和画面这一块调 `requestFullscreen`，再试 `navigator.keyboard.lock()`（只有 Chromium 在安全上下文里有），锁住后 Esc 等系统键也转给远程、按住 Esc 才退出；全屏时同样不显示录制栏。
3. 录制技能：在对话里说要教什么（“在后台给某个商户开通退款权限”），点“开始录制”。共享一个窗口时录这个窗口；共享整个桌面或一块显示器时，开始前选录哪个程序（录制按程序窗口记元素，不按坐标，一次一个程序）。做完点“停止”。
4. 停止后页面把这次录制交给助手：录制编号、做了几步、记下多少请求。助手用 `read_recording` 看步骤、截图和关键请求，在对话里说它理解的流程和要本人确认的地方（哪些值每次不同、成功的标志是什么），本人回答后它用 `save_skill`（`from_recording`）保存技能，录到的可回放步骤和请求摘要随技能保存。
6. “画面设置”（右上角）：格式、画质、帧率、最大宽度、远程鼠标指针、剪贴板、新开浏览器用哪个。保存后之后打开的画面按这个来；有打开的会话时“保存并应用到当前画面”换一个查看页，页面和进行中的录制不受影响。

## 把会话交给成员

会话主人或本人可以把本机浏览器的当前页面交给已登录的成员，本人也可以把自己打开的 Android 设备会话交给成员。授权不会开放整台桌面、长期资料、录制、画面设置或关闭会话的入口。接手的成员需要对应的全局能力和这一个会话的有效授权。`view` 对应 `remote.view`，`operate` 对应 `remote.operate`。普通预设都不包含这两项。

| 请求（相对于 `/api/remote/sessions/:id`） | 参数与结果 |
| --- | --- |
| `POST /grants` | `{"userId":"member-a","mode":"view","hours":2}`。返回 `id、sessionId、userId、mode、expiresAt`。成员需有未过期的完整登录会话。已有授权返回 409。 |
| `PATCH /grants/:grantId` | 传 `mode` 或 `hours`，也可同时传。小时从修改时刻起算。改模式后重新打开画面。 |
| `DELETE /grants/:grantId` | 撤销指定授权。已开的画面随即断开。 |
| `POST /navigate` | 操作模式或主人可提交 `{"url":"https://example.test/"}` 给当前页面换地址。 |
| `POST /view` | 返回 `src` 并设置 HttpOnly Cookie。浏览器在同源 iframe 打开该地址。 |

`GET /api/remote` 的 `sessions` 同时列出自己的会话和获准查看的会话。以下是成员看到的列表项节选：

```json
{"id":"rsDemo","ownerId":"owner","ownerName":"本人","mine":false,
 "grant":{"id":"rgDemo","sessionId":"rsDemo","userId":"member-a","userName":"成员 A","mode":"view","expiresAt":"2026-11-21T12:00:00.000Z"},
 "runId":"runDemo","spaceId":"project-a","viewers":2}
```

主人另见 `grants[]` 的 `connected`，以及 `connections[]` 中每条查看连接的 `userId、mode`。网页可按 `mine` 和本人身份显示授权管理，按 `grant.mode` 显示操作入口。`remoteGrants.defaultHours` 默认 2 小时，`remoteGrants.maxHours` 默认 24 小时。授权记录仅存本机；授权、修改及撤销在审计里分别记作 `remote.grant`、`remote.grant`、`remote.revoke`。

只看连接可协商自己的画面编码（`hello`）和请求关键帧（`keyframe`）。代理丢弃其它客户端消息，包括接管、改变视口、键鼠、粘贴、文件块和未知消息。主人和获得操作授权的成员可以同时打开同一页并交替输入。每份操作授权使用独立的画面进程（浏览器是 `aad assist`，设备是 `aactl assist`）连接同一标签页或同一台设备，沿用会话的画面设置，最后一条操作连接断开时释放进程。每次转发都重查授权，空闲连接也会在到期、撤销、成员停用或会话结束时断开。

本机运行用 `desktop-control/scripts/browser.mjs open` 打开的页面自动登记。宿主依据运行令牌取成员、空间和资料目录，从 Chrome 的 `DevToolsActivePort` 读取端口，并核对目标页面所在浏览器的启动参数。运行事件带 `sessionId` 和 `link`（`#/remote/<会话>`）。页面关闭即结束授权。运行令牌撤销（`onToolTokenRevoked`）时——单次运行是运行结束，对话是它的 Agent 会话收起（`sessions.liveMinutes`，默认最后一次回复后 20 分钟，之前接着问还用同一个浏览器），后台角色是会话池里那个会话收起（`sessions.background.liveMinutes`）——宿主经调试端口 `Browser.close` 关掉这一轮登记的浏览器，Chromium 自己删锁、写完 cookie（`releaseAgentBrowser`）；那时有人正在看这个页面就先留着，标 `origin.ended`，最后一个查看连接断开 5 分钟后关；同一个浏览器还有别的没结束的会话（另一轮复用了它）时不关。沙箱里的运行由桌面执行器在结束沙箱前让执行器里的 worker 逐个 `Browser.close`（`/close-browsers`，最多 8 秒），沙箱结束后再清一遍残留锁。使用独立 aad MCP 的流程按技能中的 `register` 步骤登记；录制仍由启动浏览器的一方管理。

## 浏览器资料的管理（2026-12-06）

`src/adapters/remote/profiles.ts`。每人的资料目录（本人 `remote/profiles`，别人 `remote/profiles/@<用户>`）下一份资料一个目录：

- `<资料>/.omem-profile.json`：`{ createdAt, expiresAt? }`。有 `expiresAt` 的是临时资料；每小时（启动一分钟后先跑一次）`sweepExpired` 删掉过期、远程页没开着、没有浏览器在用（调试端口有回应，或 `/proc` 里有进程的 `--user-data-dir` 指向它，或锁还认不出是残留）的。新建时 `POST /api/remote/sessions` 带 `keepDays`，`browser.mjs open <名> --temp <天>` 同样写这个文件。
- `<根>/.omem-aliases.json`：改名留下的 `{ 旧名: 新名 }`。`profileDir` 之前先 `resolveName`，`browser.mjs` 的 `dirOf` 也读它，输出带 `renamedFrom`。再改名时指向旧名的别名一起改到新名；删除时去掉指向它的别名。
- 接口（都只管自己的资料，要能开远程浏览器）：`GET /api/remote/profiles`（大小、最后使用时间取 `Local State` 等文件的修改时间、`open`、`expiresAt`、`aliases`）；`DELETE /api/remote/profiles/:name`；`PATCH /api/remote/profiles/:name` `{ name?, keepDays?: number | null }`，改名返回 `mentions`：数据目录 `library/_skills`、`library/_agents` 里还写着旧名的文件和有效记忆。开着的资料删除和改名返回 409。
- 残留锁（`clearStaleLock`，只在 Linux、omem 在本机初始 PID 命名空间时）：`SingletonLock` 的主机名是本机，`/proc` 里没有进程用这个目录，锁里的 PID 现在不是浏览器（已退出，或者是沙箱 PID 在宿主上碰到的别的进程），`SingletonSocket` 不存在或连不上，才删掉 `SingletonLock`、`SingletonSocket`、`SingletonCookie`。打开资料、删除、改名之前都先做一次。aad 自己的占用检查（`occupancy.rs`）在新版里按同样的规则放宽。
- 打开一份资料时：同一人的远程会话已经开着它（助手的页面也算，运行没结束）就直接返回那个会话；不勾“关掉重开”、不显示窗口、不是给成员用的浏览器，而资料上有浏览器在跑（调试端口有回应）时接过它：`/json/new` 开一个标签页，`aad assist` 接上，会话关闭时 `Browser.close`（`adoptBrowser`）。

## 成员自己的浏览器（2026-11-25）

- 能力 `remote.browser`（用自己的远程浏览器，所有预设默认都没有；在成员的“能做什么”里或自定义角色里给）。它只授权浏览器，设备和模拟器另行分配。桌面、`/screens`、复制本机浏览器的登录、在电脑桌面上显示窗口都只有本人能用。长期资料存在 `remote/profiles/@<成员>/`，只有他自己能用。旧的 `desktop.control` 给了别人时也按这一条走。
- 本机地址守卫（`src/adapters/remote/bridge/browser-guard.ts`）：不是本人的浏览器（成员开的，或本人勾“给成员用”开的）由 `aad mcp` 用去掉桌面代理来源、`all_proxy` / `http(s)_proxy` 指向守卫、`no_proxy=<-loopback>` 的环境启动。Chromium 在 Linux 上没有桌面代理设置时按环境变量走代理，`<-loopback>` 去掉它对回环的默认直连，所以页面、框架、worker、WebSocket 和解析到 127.0.0.1 的名字都经过守卫。守卫复用 `egress-proxy.ts`，自己解析名字、只连检查过的地址，拒绝本机地址（回环、未指定地址、本机各网卡地址）和链路本地地址（169.254/16、fe80::/10，云上的元数据服务在这里）；其余内网地址放行，公司的站点和单点登录通常在内网（进了沙箱的运行里开的浏览器不经过这个守卫，见下面一条）。打开和换地址时先查一次，给出明确的拒绝原因。只在 Linux 上可用，别的系统拒绝给成员开浏览器。
- 交给成员：只有守卫下的浏览器能交给成员“操作”；普通浏览器只能交给成员看，已有的操作授权在这种会话上按“只看”处理。
- 成员运行里助手开的浏览器，分两种：
  - **没进沙箱的运行**：只有本人的运行在宿主上开浏览器，用本人的资料目录。替别人跑的运行没进沙箱时（这台不能隔离，或本人沙箱关着、成员也没有自己的账号），Agent 以 omem 服务的系统身份运行，读得到所有人的资料目录，所以 omem 不给它浏览器和桌面（2026-12-08 起，`runner.ts` 的 `unisolatedMember`）：不设 `OMEM_BROWSER_PROFILES`，设 `OMEM_DESKTOP_TOOLS=off`（`aad` 不加进 PATH），`browser.mjs` 在这种环境里直接拒绝、不退回本人的资料目录，提示词里写明这一步请本人来做；登记接口只认执行器里开的成员浏览器（`agent-browser.ts`）。之前这类运行带 `OMEM_BROWSER_PROXY` 经守卫开浏览器，但守卫只管网络，挡不住它用别人的资料目录。这一条只收掉 omem 给的路径：没进沙箱的 Agent 自己仍能读写服务身份能碰的一切文件，要彻底挡住得让成员的运行都进沙箱（`agents.accountIsolation: require`，或打开本人沙箱）。
  - **进了沙箱的运行**（本人沙箱或成员账号沙箱）：浏览器经 `aad omem-browser` 开在桌面执行器里，走这一轮的出网代理（来源 `executor`），运行环境不带 `OMEM_BROWSER_PROXY`（2026-12-08 起；执行器里的 `browser.mjs` 由 `desktop-worker.ts` 设成代理地址）。执行器只挂这一轮那个人自己的浏览器资料，远端内网地址（公司站点、单点登录）对本人和成员都按默认出网策略（2026-12-08 起），本人的操作规则可以拒绝或要求批准某个主机；运行 omem 的这台机器上的地址和链路本地地址按内置规则“内网地址需要显式放行”拒绝，执行器里另有守卫，放行也打不开。带 `--url` 打开时宿主先解析主机、按同一套规则判定（`egress-policy.ts` 的 `refusedBrowserUrl`，不发审批、不记审计），会被拒绝的直接以退出码 126 返回一行 `[omem]` 说明替谁运行、哪条规则、该找谁，不启动浏览器。打开后的跳转、单点登录这类后来被拒绝的请求，代理记下原因（`egress-proxy.ts` 的 `onRefused`），每个主机第一次被拒绝时写一条运行事件，那次 `aad` 调用的输出末尾也补一行 `[omem]`。
- 打开自己某份长期资料的链接：`#/remote?profile=<名>&url=<网址>`，打开就用这份资料开浏览器（已开着就切过去），用来发给成员登录某个平台，之后的操作复用这份登录。
- 没挡的：WebRTC 的 UDP（助手开的浏览器带了 `disable_non_proxied_udp`，aad 开的没有）；下载会落在那台机器上。

### 从成员自己的凭据打开专用资料

插件声明 `provides.browser` 后，成员可在飞书私聊卡片或账号页同意。详见[浏览器授权流程](../kernel/credentials.md#成员授权浏览器使用登录)。有 `remote.browser` 权限的成员还可以在远程页选「我的专用资料」，不能通过预填资料名的链接直接启动。

- `@插件:凭据` 指向成员自己的授权。助手每轮单独起桌面执行器，既不挂普通资料也不挂借来的资料。手动打开用临时浏览器。同一份授权可以多次使用，浏览数据不会在不同运行之间复制。
- 每次新开都核验账号。宿主在空白页通过受控连接把必要的 Cookie 限定到插件声明的 HTTPS 登录主机，强制 Secure、HttpOnly，然后才导航。资料不允许录制、借出、接管或转交。只有成员本人可以看自己的画面。
- 关闭窗口清掉当次浏览数据。撤销、原登录失效或更换账号后，正在使用该授权的浏览器也会关闭。普通资料和其他人的窗口不受影响。

## 借用别人的浏览器资料（2026-12-10）

一次运行要用另一个人登录过的网站时，经资料主人逐次批准，把他的一份资料借给这次运行（`src/adapters/remote/lending.ts`）。任何两人之间都可以借（成员借本人的、本人借成员的、成员之间），借自己的不需要这一步；停用的用户不能借也不能被借。只有进了沙箱、有桌面执行器的运行能借（`runner.ts` 没有执行器浏览器时去掉这个工具）。

- **发起**：工具 `borrow_browser_profile(owner, profile, reason, sites, access?)`，在 `remote` 分组（`auth/tools.ts` 例外放成 `ask.send`，成员的运行也有）。主人的资料按他有没有账号沙箱找：成员先找 `accounts/<id>/home/.omem/remote/profiles/<名>`，再找远程页的 `remote/profiles/@<id>/<名>`；本人在 `remote/profiles/<名>`。按别名表认改过名的资料，路径用 `canonical` 核对，含符号链接的不借。
- **审批卡**：`createAsk` 给主人（`browser-lend` 处理器），四个选项：不借 / 只读借出 / 可写，写请求逐条问我 / 可写，这次运行一律放行。卡上写谁借、所在会话（标题）、资料、网站、原因，10 分钟内有效，只有主人能答（守卫同时查过期、双方都还是有效用户）。发卡入库前，宿主按卡号在内存里登记这次运行和令牌。等借出完成或请求取消后再唤醒调用者。答复保存后、借出前如果撤销令牌，保留答复，结束等待，不再借出。并发请求共用同一张卡，每次调用最多等 90 秒。等不到就返回“还在等”，用同样的参数再调一次接着等。同一次运行里主人说过不借，不再发第二张。
- **借出**：主人选了借出，处理器复核运行、令牌、双方账号和原资料目录是否仍可用。工具等到借用生效才返回别名 `借-<资料名前 30 个字>-<4 位>`；这次运行的执行器已经开着的先关掉（批准前开的浏览器随之关掉，工具的回答里写明），下一次 `aad` 调用重建执行器时把主人那份资料目录 `--bind` 到执行器私有 `/tmp` 下的 `/tmp/.omem-lent/<别名>`（`bwrapArgs` 的 `binds`，来源经 `withPinnedBinds` 按 fd 钉住），环境变量 `OMEM_BROWSER_LENT_ROOT` 指向那里。只挂这一份，读写（Chrome 要写登录）；不在宿主上建链接或复制，借用者自己的资料根目录里不会多出东西。`browser.mjs` 先在这里找名字；以 `借-` 开头却不在这里的名字直接拒绝，不会新建空资料。执行器结束时 `desktop-worker.ts` 也关掉借来的浏览器（`Browser.close`，登录写回主人的资料）。
- **独占**：同一份资料同一时间只给一个浏览器。主人自己开着（远程页会话、助手的页面、有浏览器在跑、有锁），或正借给别的运行，就借不出；借出期间主人自己的运行打开它（`refusedOpen`，在 `runDesktop` 启动 Chrome 前判定，退出码 126）和远程页打开它（409）都被拒绝。“有浏览器在跑”除了调试端口，还看 Chrome 的锁和 `/proc` 里握着这个目录的进程（`clearStaleLock`），开在别的运行执行器里的浏览器端口从宿主够不着，靠这个认出来。资料就在借用者这次运行本来能写的目录里（本人的运行借没有账号沙箱的成员的远程页资料，它在 `remote/profiles/@<id>`）时不发卡，直接告诉 Agent 借不了：执行器会拒绝这样的挂载，挂了也和可写目录冲突。
- **区分请求来自哪个浏览器**：aad 的请求闸门每个浏览器一个（按调试端口），向宿主提交的每个请求带 `session`，是这个浏览器自己的 DevTools 标识（`/json/version` 里 `webSocketDebuggerUrl` 的最后一段，aad `cdp.rs` 的 `browser_with_identity_until`），页面改不了。宿主读借出资料里的 `DevToolsActivePort`，经执行器的端点转发问那个浏览器的 `/json/version`，拿到它的标识；`session` 等于它的就是借出的浏览器，按主人判定，其余按这次运行判定。标识按浏览器进程缓存，Chrome 重开后标识变了会重新问；借出的浏览器还没起来时不把任何 `session` 记成“别的浏览器”。闸门令牌一律是这次运行的令牌（同一个浏览器后加入的 aad 进程会把闸门的令牌换成自己的，所以不能靠令牌区分）。没带 `session` 的旧版 aad：借用期间它的写请求一律拒绝。借出生效时（这时没有浏览器在用这份资料）删掉资料里残留的 `DevToolsActivePort`，之后这个文件在就说明借出的浏览器在运行；文件在却问不出标识（端点出错、超时）时，宿主不把请求当成借用者自己的：写请求和主人规则盯着的请求一律拒绝，提示稍后重做。
- **要拦哪些请求**：闸门的 GET 不带浏览器标识，只能给这次运行的所有浏览器同一份清单（`httpScope`）：自己的规则，加上主人的规则；只读或逐条问而且还没“一律放行”时再加一条“全部请求”（aad 只能列要拦的方法，列不出“GET 以外”）。借用者自己的浏览器因此多出来的请求，宿主看不在它自己的清单里就直接放行，不判定、不记审计；借出的浏览器里的读请求不在主人的清单里也直接放行。aad 每 10 秒刷新一次清单。
- **写请求的三种处理**（GET、HEAD、OPTIONS 以外都算写）：只读借出直接拒绝，消息以“借来的资料是只读的”开头（aad 结果里原样给出），记审计 `http.deny`；逐条问时经 `gateOperation` 的 `lend` 参数：判定身份换成主人（`who.member`），主人的规则先判，没有规则拦的写请求换成一条临时规则 `lend/<借用 id>`（审批人是主人，`callerOnly`），卡片选项“只这一次 / 这次运行里一律放行”，后者按这次运行的 `runKey` 记下，之后的写请求直接放行，清单里的“全部请求”也撤掉；一律放行时只按主人的规则判定。三种都按主人判定和记审计（`auditOperation` 的 actor 是主人），主人的拒绝规则总是生效。规则里写的审批人照常解析（`caller` 是主人，写明本人的发给本人）。
- **出网**：执行器的代理仍按这次运行（借用者）的出网策略，借来的浏览器不放宽。
- **远程页**：借出的浏览器照常登记到借用者的运行（`agent-browser.ts` 用主人资料的真实目录核对 `DevToolsActivePort`、用 `/tmp/.omem-lent/<别名>` 核对 Chrome 的 `--user-data-dir`），会话带 `lend`。主人在远程页看得到它（标“借你的资料”），成员作为主人只读看，本人本来就能操作所有浏览器会话；主人点 × 收回（`DELETE /api/remote/sessions/:id` 认出主人后结束借用，不需要 `remote.browser`）。
- **结束**：令牌撤销、运行结束（`run` 事件 done / failed / cancelled）、主人收回、任何一方被停用，都会结束借用。关闭这次借用专属的写审批卡，仍在等其他规则审批的请求返回前也要复核借用。关掉执行器（令牌已转到下一次运行时不关，那个执行器没挂这份资料）、关掉远程页上的会话、审计 `browser.lend.end`、给主人发一条“借出结束”（借了多久、写请求放行和拒绝各几次）。借用只在进程内存里：服务重启时等着的卡关掉，已借出的在卡上记 `endedAt` 并通知主人作废。

## 画面设置

每个人一份，存在这台机器的 kv（`remote_settings:<用户>`，不随 `omem pull` 走）。接口 `GET/PUT /api/remote/settings`，打开会话时换成 `aad assist` 的参数：

| 设置 | 选项 | `aad assist` |
| --- | --- | --- |
| 格式 | 自动（默认）/ 只传变化的部分 / 视频 H.264、VP9、AV1 / 整张图片 WebP、JPEG | 自动：图片和 tiles 加上能用的视频编码（查看页先选 tiles，大片变化时换视频）；只传变化：`--codecs tiles,webp,jpeg`；视频：`--codecs <编码>,webp,jpeg`；整张图片：`--codecs webp` / `jpeg` |
| 画质 | 省流量 40 / 标准 70（默认）/ 清晰 85 / 无损 100 | `--quality`（tiles 在 100 时无损；视频不设码率时换算成恒定量化） |
| 最高帧率 | 自动（整张图片 5、其余 30）/ 10 / 15 / 30 / 60 | `--fps` |
| 最大宽度 | 1280 / 1600（默认）/ 1920 / 2560 / 不缩小 | `--max-width`（0 不缩小） |
| 远程鼠标指针 | 默认显示（只对桌面） | 不显示时 `--hide-cursor` |
| 剪贴板 | 默认两个方向互通 | 关掉时 `--no-clipboard` |
| 文件上限 | 默认 100 MB（aad 自己的默认），0 只传文字、富文本和图片 | 不是 100 时 `--clipboard-max-mb <N>`，只给 0.0.9 及以后的 aad（`clipboardFiles`），旧版不认这个选项会起不来 |
| 新开浏览器用 | 自动（Chrome、Edge、Brave 里第一个有的）/ 指定一个 | `browser_open` 的 `browser` |

- 哪些视频编码能用：第一次打开设置时跑一次 `aad assist --probe-video`（每个编码器试编几帧；这台 Windows 上一个硬件编码器卡住，约 20 秒），结果存在 kv `remote_video_probe`，aad 版本变了才重测，设置里可以“重新检测”。有结果后格式列表只让选能用的视频编码，打开会话时给每个编码带上 `--encoder <检测到的编码器>`：`--codecs auto` 每次启动都会把所有编码器再试一遍（这台机器上每次多十几秒），指定编码器后只试那一个。保存的视频编码在这台机器上不能用时按“自动”开。
- `POST /api/remote/sessions/:id/viewer`：用现在的设置给会话另起一个查看进程（会话原来的程序：同一个浏览器页面、同一块屏幕或同一台设备），起来后关掉旧的，返回新的查看地址；旧进程退出不结束会话（只有当前的查看进程退出才算画面没了）。浏览器、`aad mcp`、进行中的录制和设备的占用都不动。

只装 aactl 时，页面跳过浏览器资料和桌面编码检测。画面设置只显示下表四项。以前选过桌面专用的编码时，手机显示“自动”。只改画质等其他选项会保留原来的编码。

| 设置 | `aactl assist` |
| --- | --- |
| 最大宽度 | `--max-size`，限制画面长边。0 表示不限制，传入大于实际设备尺寸的值。1 按 aactl 的最小值 2 处理。 |
| 画质 | `--quality` |
| 帧率 | 大于 0 时传 `--fps`，否则用 aactl 默认帧率。 |
| 格式 | JPEG 传 `--codecs jpeg`，其余选项传 `--codecs h264,jpeg`。 |

## 进程与转发

| 会话 | 进程 | 说明 |
| --- | --- | --- |
| 浏览器 | `aad mcp --allow-input`（每个会话一个，stdio JSON-RPC；复制本机资料时加 `--allow-profile-copy`）+ `aad assist --browser-port <port> --page <id>`（再加画面设置的参数，下同） | `browser_open` 起浏览器（临时资料，数据目录 `remote/profiles/<名>`，或 `copy_profile` 复制本机某份资料、`close_running` 先关掉用这份资料的浏览器（长期资料也传入）），返回调试端口和页面；`assist` 用同一个端口出画面、收键鼠。本机有哪些资料：`GET /api/remote/browser-profiles`（`browser_profiles`）。录制用同一个 MCP 进程的 `browser_record_start/stop`。 |
| 桌面 | `aad assist --desktop [--monitor N \| --window W]` | 录制时另起 `aad record <窗口> --until-stdin-closes`，停止时关它的标准输入。共享一个窗口时，录制对象按窗口句柄（不行就按进程和标题）在 `aad apps` 里找到这个窗口；共享整个屏幕时由本人在 `aad apps` 列出的程序里选。 |
| 设备 | `aactl assist --device SERIAL --until-stdin-closes` | 本人能直连，成员可以从获准使用的设备池选机。同一序列号只复用自己的会话。设备掉线时 assist 退出，omem 结束会话。录制和网址导航返回 400。 |

- `assist` 只监听本机回环地址，带一次性 token。omem 在 `/remote/<会话>/` 下转发它的查看页（HTTP）和 `/remote/<会话>/ws`（WebSocket）。查看页按自己的地址连 WebSocket（ai-auto-desktop#12 之后的版本），经 https 和路径前缀都能用。开发时 Vite 也代理 `/remote`。
- `POST /api/remote/sessions/:id/view` 给有权查看的人签发仅用于 `/remote/<会话>` 的 Cookie，升级请求检查 Origin；带本人令牌的转发（`omem peer open <设备>`）也放行。`/remote` 加进 `tunneled`，所以经别的设备转发打开时画面也能过去。
- 会话不入库，进程随 omem 退出、会话主人关闭或 30 分钟没人看（没有查看连接）结束；关闭时先等待 `browser_close` 返回，让 aad 关闭浏览器并释放资料，再结束 `aad mcp`；不会在浏览器清理过程中按旧的 3 秒超时强制结束。录制入库；omem 启动时把还标着录制中的改成中断（会话已经随进程没了）。
- 开发 aad 时可以用 `OMEM_TOOL_AAD=<本地构建的 aad>` 指定程序（一般形式 `OMEM_TOOL_<名>`），omem 和它启动的 Agent 都用这个；后台服务启动 / 重启也显式传入 `OMEM_TOOL_*`，避免被早已启动的 PM2 丢掉。
- Android 设备用 `omem setup device` 或设置页经 osdk 安装完整的 ai-auto-android 发布包。自定义安装可用 `OMEM_TOOL_AACTL` 指定程序，保持程序、`platform-tools` 和 APK 同目录。设备会话只供人工操作。

浏览器启动错误：只在找不到可执行程序时尝试下一个浏览器；已找到的浏览器提前退出，保留它的 stderr，不再统一归咎于资料占用。无桌面环境的窗口启动在创建资料、关闭占用进程前拒绝；本次启动失败后的锁按本次子进程的 PID 核对并释放。残留锁恢复依赖包含此修复的 aad。

### 设备接口与设备来源

会话的 `device` 字段是 `{ serial, model, provider, expiresAt }`。成员看到的 `serial` 用设备名称代替，真实 ADB 端点和控制令牌留在服务机。直接连接的设备没有来源或租约到期时间，相应字段为 `null`。来源字段使用 `插件 id:来源 id`，型号来自 aactl 的启动公告。浏览器和桌面会话的 `device` 为 `null`。

| 接口 | 参数与结果 |
| --- | --- |
| `GET /api/remote` | `device: { available, version, providers }` 给出 aactl 状态和有权使用的来源是否存在。`available`、`version` 对应 aad。`emulator` 表示当前用户能从「设备」打开模拟器。 |
| `GET /api/remote/devices` | 返回 `{ devices, providers }`。仅本人列本机设备，成员的 `devices` 为空。来源每项有 `id, label, offers`，缺少个人登录时返回 `login: { kind, name }`，单个来源出错时带 `error`。 |
| `POST /api/remote/devices/connect` | 仅本人。提交 `{ address }`，格式为 `host:port`。连接后返回 `{ serial }`。 |
| `POST /api/remote/sessions` | 只有本人能用 `{ kind: "device", serial }`。有设备池权限的人可以提交 `{ kind: "device", provider, key?, minutes? }`。 |
| `GET /api/device`、`POST /api/device/install` | 设置页用的状态和安装、更新接口。返回 `installed, version, via, spec, installable, reason`。安装由本人发起，系统没有对应发布包时返回 409。 |

插件用 `api.deviceProvider` 注册来源。成员须有 `remote.devices`，插件须声明 `access: "members"`，并且成员能读插件的空间。未指定空间时优先用成员个人空间。成员不能转交设备。撤权后断开画面，仍用原成员的登录归还新占的设备。退出或更换账号后原会话失效，无法归还的租约由设备池到期回收。

宿主以开会话的人调用插件，默认占用 15 分钟，每次调用最多等待 30 秒。来源返回网络端点就连接 ADB，返回已连设备的序列号就直接打开。其他人的同一台设备或同一个 ADB 端点不能复用。有人在看时，在到期前 1 分钟尝试续 15 分钟，失败后最多每 10 秒再试一次，直到到期。无人观看期间不续期。续期还没返回时，仍按原期限断开画面并停止访问。迟到的续期不会重开会话。

停用、更新或移除设备池插件时，先关闭它提供的设备会话，在插件退出前归还本次占用的设备。撤销信任会立即停用插件代码并断开访问，宿主不再调用它归还设备。

隔离插件超过 30 秒才占用成功时，调用者仍收到超时。宿主从发起请求起最多保留 60 秒来接收迟到的结果。只有这次新占用、没有其他会话在用的设备才会归还。设备池还需自行回收到期的租约，避免进程中断、超出等待时间或归还失败后设备一直被占用。

来源在 `acquire` 的结果里带 `held: true` 表示这台设备在这次调用前就由这个人占着（比如他在别处占用后来这里看画面）：这种设备不记占用审计，关会话时不归还。ADB 端点在打开前已经连着的，关会话时也不断开，只断开这次会话自己连上的。

会话关闭时，omem 关掉 assist 的标准输入，等待进程退出，再断开为该租约连接的 ADB 端点并归还设备。占用成功后遇到连接或启动失败，也执行同样的清理。断开或归还失败会记日志，占用、续期和归还结果都记在 `audit_events`。aactl 0.0.1 缺少 `devices disconnect`，宿主用 `aactl doctor --json` 找到它实际使用的 adb，再执行 `adb disconnect`。

### Android 模拟器

`emulator` 模块在“团队研发”预设启用。安装镜像与启用模块分开。运行 `omem setup emulator` 会调用 osdk 0.0.17 的 `cache fetch`，也可用 `--from <目录>` 导入。两种方式都在临时目录检查文件类型、长度和 SHA-256，再把目录移到 `remote/wasmdroid/v0.0.1/`。`--check` 只检查这份安装。

版本、文件和摘要见 `src/adapters/remote/emulator/release.ts`。首台手机启动时复核文件，页面从 ZIP 读取，系统镜像按区间读。每次响应在内存里调整资源路径、用户存储、内存和存档限制。升级发布包时要重新核对 `bundle.ts` 的替换点。缺匹配或多处匹配都停止加载。

| 接口 | 作用 |
| --- | --- |
| `GET /api/emulator/status` | 安装情况，浏览器、服务端、联网、调试和对话权限（`browser`、`host`、`network`、`adb`、`chat`），当前用户有权使用的在线手机。 |
| `POST /api/emulator/phones` | 传 `mode`（`browser` 或 `host`）、`name`、`memory`（2048、3072、4096 MiB，默认 3072）、`network`、`adb`。后两项默认关闭。每人最多四台，不能重复启动同一份资料。 |
| `POST /api/emulator/phones/:id/access` | `access` 为 `off`、`chat` 或 `direct`。首次授权创建独立网页对话，`direct` 还允许这个人的飞书私聊。同一个人只能授权一台手机接收私聊操作。 |
| `POST /api/emulator/phones/:id/act` | 人工截图、点按、滑动、按键、输入或存档。人工输入先收回对话授权。 |
| `GET /api/emulator/phones/:id/frame` | 持有服务端权限的用户只能看自己启动的服务端手机。浏览器手机在本地显示。 |
| `DELETE /api/emulator/phones/:id` | 停止手机、收回授权、关闭中继和调试端口。保存期间不能停止。 |

用户须有个人空间读取权。`emulator.browser` 和 `emulator.host` 分别允许在自己浏览器和服务端开机，独立于 `remote.browser`。只读访客和观察者不能启动。服务端从 omem 回环地址启动独立的无头 Chromium，使用一次性启动票据。只有本人可以勾选 ADB，把自己手机的调试端口转到服务端 `127.0.0.1` 的随机端口。本机装有 aactl 时尝试自动连接，仍需在手机上确认调试密钥。

模拟器页为 `/?emulator=1#/remote/emulator`。代理要保留 `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`，转发 `/phone/` 的 HTTP、Range、WebSocket 请求和原始主机名。

页面和工作线程的存储按用户、运行位置、名称、内存、联网选项分开。从设备列表重新进入手机时，启动表单同步这台手机的配置，ADB 仍需单独勾选。存档留在运行手机的浏览器资料里。数据盘 4 GiB，存档内未压缩的变更块上限 2 GiB。

每台手机的 `/phone/:id/` 使用单独的 HttpOnly Cookie。控制通道只接受固定操作，串行执行，按请求编号核对返回。网络通道用 Wisp v1，仅在用户勾选联网并有 `emulator.network` 能力时开放。服务端检查 DNS 结果，直接连接通过检查的公网地址，限制 TCP 80 和 443。用 Fake IP 代理时，可用 `OMEM_EMULATOR_FAKE_IP_DOMAINS` 列出允许解析到 `198.18.*` 的域名后缀，逗号分隔。禁止直接传入这段地址。

`emulator_status` 和 `emulator_control` 从本次提问找手机，不接受模型传入的设备号。运行须由同一用户在个人空间主动提问，且在授权后创建。群聊、后台任务、转交、其他网页对话不能调用。每次操作前和收到结果后都核对授权，收回授权后不再交付截图。授权和操作记审计，助手操作还记运行事件。服务重启或手机掉线会结束授权。只收回 `ask.send` 时，助手交还控制权，手机仍可手动操作。收回运行位置或手机正在使用的联网权限时，对应的手机会停止。

## 录制

表 `remote_recordings`：`id`、`kind`（browser / desktop）、`goal`（开始时本人说的要做的事）、`target`（网址或窗口）、`status`（recording / done / failed）、`dir`、`summary`（JSON：步数、请求数、截图数、可回放步骤数、跳过的动作）、`conversation_id`、`skill`、时间。

文件在数据目录 `remote/recordings/<id>/`：

- 浏览器：`aad` 写的 `steps.jsonl`（动作和它引起的页面变化）、`evidence/network.jsonl`（请求与响应，敏感字段已遮盖）、`evidence/network-streams.jsonl`、截图，以及 `workflow.yaml`（`aad` 按控制会话的定位规则转出的可回放步骤）。
- 桌面：`aad record` 的输出 `record.json`（步骤与跳过的动作）和 `workflow.yaml`。

录制和画面是同一份输入：浏览器的点击经 CDP 送到页面，页面里的记录脚本照常看到；Windows 录制听 UIA 事件，Linux 听 AT-SPI 信号和 XTest 输入，远程送进去的键鼠同样被记下。

### 在自己的 Chrome 里录（omem 扩展）

要教的事常常在本人自己的浏览器里做（已经登录、开着很多页面），不必先开一个远程会话。Chrome 扩展（`chrome/`）的侧栏有「录制」一页：写一句要教什么，选一个标签页，开始录制，自己做一遍，停止后选「整理成技能」或「只保存」。录制期间工具栏图标上显示 REC，侧栏里一步一步列出记下的内容，可以删掉试错的步骤。被录的网页右下角另有一条小控制条（计时、步数、「加标记」「停止」）和四周一圈细红框，本人不回侧栏也能看到在录、加标记、停下；两样都不进步骤截图、点它们不算一步，扩展的管理页里可以关（`chrome/src/inject/recorder.ts`，设计 `chrome/docs/changes/surfaces/design.md` 第 11.7 节）。

- 记什么：打开的页面（地址变了才算，前端路由 `#/…` 也算）、点击、填写（同一个输入框连续打字合成一步）、提交表单、在输入框里按 Enter，每步带元素的名字、角色、CSS 路径和所在的标题（和扩展的「选择」同一套取法，`chrome/src/shared/pick/element-context.ts`），点击和换页后截一张可视区（只截正在显示的标签页，最多每 1.1 秒一张、一次 200 张）。从被录的页面打开的新标签页一起录，也可以中途把当前标签页加进来。iframe 里的操作不记。
- 停止或放弃时，扩展取消排队中的截图和换页记录，接着录也不会补截。截图失败时，扩展会通知页面恢复控制条和红框。
- 标记：录的时候点「加标记」写一句“这里看的是……”，可以先在页面上指一个元素（高亮框，点一下记下，这一下不传给页面）。标记是录制里 `kind: "mark"` 的一步，助手读到的是“备注（指着「…」）：…”，不用事后再问本人那里看的是什么。
- 不记值的输入框：aad 的规则（`password`、`file`、`hidden`）之外，`autocomplete` 是密码、一次性验证码、银行卡的，名字（name、id、label、placeholder）像密码、令牌、验证码、卡号的，只记“填了”（`protected`）。omem 收到后按标签再挡一次。
- 请求：不用调试器（扩展默认不连 `chrome.debugger`），用 `chrome.webRequest` 只观察：方法、地址、类型、状态、耗时、请求头和请求体（JSON 和表单）。CDP 关闭时由页面钩子采集 fetch / XHR 的文字响应体，CDP 开启时仍靠 DevTools。扩展的 DevTools 页面（不用切到 omem 面板）把 `onRequestFinished` 的 HAR 连同接口和文档的文字响应体（每个最多 32K）送给后台，和 webRequest 记的同一个请求合并。cookie、令牌、密码按 aad 的 `redact_network` 规则在扩展里就换成占位（`chrome/src/shared/recording/recording.ts`），omem 收到后再遮一次（`src/adapters/remote/recording/redact.ts`，两边规则相同，遮两次不变）；另外 `pwd` 也算密钥名，片段只留前端路由。
- 扩展把每个事件直接写到 IndexedDB `omem-record`，service worker 醒来时再读回。保存截图和更新步骤在同一个事务里完成，删除步骤时连图一起删。单份上传成功或放弃后清空本地录制。分段保存保留原件，直到本人确认「清除本地」。

上传走 `POST /api/remote/recordings/import`（沿用录制远程操作权限，归扩展登录的用户，`src/adapters/remote/import.ts`）：目标、起始页、步骤、请求和截图（base64，最多 80 张、每张 3 MB；请求最多 5000 个，体合计 16M 字，超出时扩展先丢静态资源）。omem 照 aad 浏览器录制的样子写文件：`steps.jsonl`（第 0 步是起始页，之后每步带 `action`、`control`、`locator.css`、`screenshots`、关联的 `network`）、`evidence/network.jsonl`（`request`、`response`、`body`、`step_id` 按时间归到同一个标签页里之前最近的一步）、`images/`，`remote_recordings` 记一行（`kind` 为 browser，`summary.source` 为 `chrome-extension`，另有标记数、带响应体的请求数）。没有 aad 写的操作说明和 workflow，`read_recording` 的概要直接列步骤，`part="replay"` 返回固定浏览器步骤草稿（带截图的文件路径）。之后和远程页的录制一样：选「整理成技能」时以本人名义发整理的消息；`contextId` 给了一个关注时发到它的对话，`itemId` 给了一个事项时消息里写明是这个事项里的事；「只保存」不发消息，之后可以 `POST /api/remote/recordings/:id/organize`。没有响应体时 `requests.ts` 不再把同一个 GET 调了五次当成轮询（没有响应可比，翻页和轮询看起来一样）。

#### 长录制的保存和重试

从第 900 步起，网页控制条和侧边栏都提示剩余步数。标记也算一步。1000 步以内仍用原入口。超过 1000 步后，停止录制时先列出段名、原步骤范围和可能省略的附件，等本人点「分段保存」或「分段记进演示」。

- 扩展按时间及记录顺序分配步骤。请求跟着同一标签页中最近的操作。分界处遇到同一表单的点击或回车和提交时，尽量把这组操作留在一起。
- 每份最多 1000 步、80 张截图、5000 个请求。请求正文和响应正文合计最多 16M 字，完整 JSON 最多 50 MiB。快装不下就提前分段。单步仍超限或单图超过 3 MiB 时，先列出缺失或超限的数量，请本人确认。所有动作和标记都会保存。
- 分段沿用本人专用的导入接口，`organize=false`，`segment` 带段号、起始步骤和本段的校验值。扩展按连接、账号、演示和内容保存回执。宿主再把使用人和实际上传内容一起算进录制编号。回执丢失后重试同一段，只保留一份录制、一条演示记录。
- 发送前核对当前连接及本地录制版本。中途失败时保留原件和已确认的进度，不在后台自动重试。再次保存只传当前目标尚未保存的段。改名、删步骤或续录可能改变分段，变过的段会另存，不覆盖旧版。
- 每段是单独的录制，`summary.segment` 标出原步骤范围。步骤和请求在段内重新编号，前段输入、响应和批准不会自动沿用。固定回放技能另限 200 步，整理时要单独核对页面和参数，不能把分段直接串成自动回放。

## 交给助手

停止后 omem 以本人的名义在页面的对话里发一条消息（录制编号和摘要），助手照常回答。助手可用的工具在分组 `remote`（说明 `skills/omem/references/remote.md`）：

- `list_recordings`：最近的录制。
- **`read_recording`** 让助手读摘要、步骤、截图和请求。`part=steps` 的 `from` 是起始步骤编号，跳过文件中没写完的行和非对象行。有下一页时给出下一步的编号。摘要统计多少接口的参数都有单一候选、多少处页面内容找到了响应字段。请求按接口合并，有对应关系时列出触发步骤、参数来源和页面用到的字段。选中完整请求编号并用 `bodies=true`，就能核对那次调用的查询参数、请求体和响应体开头。
- **`save_skill` 的 `from_recording`** 把接口示例和上述对应关系写进技能目录的 `recording/requests.md`。`recording_requests` 可以按接口挑选，也可以用完整请求编号保留成功的那次调用。正文由助手写，aad 的完整操作说明留在录制里；步骤固定时另传 `browser_steps`，经宿主核对后保存为 `browser/steps.json`。

Chrome 扩展和 aad 共用同一套计算。后台 Worker 在首次读取录制时，从已遮盖的步骤和请求中找匹配，并把已结束录制的结果缓存为 `correlations.json`。步骤或网络文件变化时重算。没有响应体时仍能看触发步骤，并从先前的输入和页面地址找参数来源。扫描有上限，达到上限时会显示扫描量。

### 请求里的噪音（`src/adapters/remote/recording/requests.ts`）

真实页面一次录制有上千个请求，大多和要做的事无关。按形态分出来，不按网站：浏览器标的资源类型（Script、Image、Stylesheet、Font… 是静态资源，Ping 是埋点，Preflight 和 OPTIONS 是预检）；请求体是事件批次（`{"events": …}`）或路径段是 collect、track、beacon、monitor、metrics 一类且在监控样子的主机上或反复 POST 的，算埋点；同一个 GET 调了 5 次以上且响应几乎不变的算轮询。剩下的按“方法 + 主机 + 路径”合并（路径里的数字、长 id 换成 `:id`），写操作在前。`read_recording` 的概要列前 25 个接口，`part=requests` 默认不列噪音，`noise=true` 全部列出并标原因。

写技能的要求在内置技能 `skill-from-recording`：录制不是剧本，先从试错和多余操作里找出真正完成这件事的那几步和接口，复述流程和每一步的目的，标出每次会变的值（作为输入），写清成功的标志（页面上出现什么、哪个请求返回什么），写清用到的接口和字段来源，不保存密码、令牌和 cookie。参数来源都核实了、能从响应里判断成功时，优先把这一步写成调接口。来源或成功标志看不清的步骤继续写页面操作。看到“不唯一”时要结合步骤和返回内容判断。

## 演示

录制教的是一段固定的操作；很多事本人更想“做一遍给助手看”：在浏览器里查一查、把页面上要看的地方指出来（“就是这个”）、在飞书里回个人。演示（`src/adapters/remote/demos.ts`）把这一段收在一起，结束时交给助手整理成技能（固定步骤）或一个关注、一件事项处理这类情况的经验。

- **一个演示是一个对话**：渠道 `demo`，会话的 `settings.demo` 记着目标（要教什么）、连着的关注或事项、开始和结束时间、结束时选的整理方式；演示的 id 就是对话的 id，对话在问答页能打开。同一时间只有一个进行中的演示，只有本人能演示。空间跟着关注或事项，都没有时是个人空间。
- **开始和结束**：Chrome 扩展侧栏顶部的「演示」（写要教什么，可选一个关注或事项；演示中显示一条横幅：计时、记下了什么、结束）；网页上关注页和事项页的「开始演示」（连着这一页的关注或事项）；聊天命令 `/演示 <要教什么>`（在关注的群里或关注的处理对话里发会连上那个关注；不带内容看现在的演示）和 `/演示结束 [技能|经验|不整理]`（不写时连着关注或事项的整理成经验，否则整理成技能）。接口 `POST /api/demos`（`goal`、可选 `contextId` / `itemId`）、`POST /api/demos/:id/stop`（`organize`：`skill` / `lessons` / `none`）、`GET /api/demos`（`current` 和最近十个）、`GET /api/demos/:id`，都只有本人。
- **演示期间记进来的**（对话里一条一条本人的消息，`meta.demo.kind` 标明是什么，不起一轮）：扩展的录制上传时带 `demoId`（`POST /api/remote/recordings/import`），录制的 `conversation_id` 是演示的对话，不再单独发整理的消息；扩展侧边栏「选择」页的内容发 `POST /api/clips` 时带演示的对话和 `turn: false`（只记进对话、不起一轮，截图照常变成图片材料，回答 `mode: "note"`），扩展演示中只有「记进演示」一个发送按钮。每条按发生的时间排（录制按开始的时间，早于演示开始的算在开始那一刻）。
- **结束时才收的**：本人在这段时间里自己发的飞书消息（`lark_messages` 里 `sender_kind = 'owner'`，连着关注时只看它的群，连着事项时看事项的关注的群，都没有时看所有采集到的会话；同一个群里间隔不到十分钟的连成一条；`/演示` 命令本身不算）和这段时间里结束的远程页录制（还没记进来的）。
- **整理**：选了技能或经验时，omem 以本人名义在演示的对话里发一条消息（`meta.demo.kind = organize`），开始助手的一轮：目标、连着的关注或事项、时间线一行一条（全文用 `read_conversation` 读这个对话），按内置技能 `skill-from-demo` 整理。技能用 `save_skill`（有录制时带 `from_recording`）；关注的经验写到工作文件 `关注/<名>/演示/<目标>.md`（和 listen-coach 的 `经验.md` 同一个目录），宿主读关注的经验时（`playbookOf`）把这个目录下的文件接在后面，处理群消息、分诊和会议的助手都看得到；listen-coach 整理经验时单独看到它们，不改写也不删（`src/loops/intake/roles/listen-coach.md`）；事项的做法写成挂在事项上的工作文件 `演示/<目标>`。「只结束」时对话里留一条“演示结束，先不整理”，之后可以在对话里让助手整理。

## 回放

2026-11-14 去掉的是直接把 aad 的 `workflow.yaml` 搬进技能和页面回放按钮。固定步骤的技能现在可以附 `browser/steps.json`，在一次助手运行里调用 `browser_replay`；每次内容不同的技能仍按 Markdown 由助手判断和操作。

- **生成步骤**：扩展录制的 `read_recording(part="replay")` 返回草稿和变量线索。助手删试错、声明输入、补预期和写接口，用 `save_skill(browser_steps, from_recording)` 保存。宿主核对每步定位和写接口出处。aad 录制仍从 `record.json` 返回转出的步骤摘要，workflow 留在录制目录。
- **执行与接手**：宿主把替换好输入的步骤派给扩展，扩展逐步核对预期。对不上就停，交回步骤编号、原因、页面文字和候选；助手用 `browser_act` 处理，再按 from 指定的步骤 id 续放。动作已执行但预期未满足时先检查结果，避免重复提交。
- **写接口授权**：本人确认过的技能接口只在该技能回放时放行。临场操作和其他技能沿用通用规则；未确认的写请求在不在场时照通用审批。删除技能或步骤文件会清理授权，增加接口重新确认。

扩展的 `act` 和 `replay` 都用 `actuator-service.ts` 里的 `runSteps` 执行步骤。任务与结果的字段见 [browser-extension.md 的扩展调用约定](browser-extension.md#扩展调用约定)。

## 边界

- 远程画面是给人用的通道，按屏幕位置操作，不经 MCP 提供给 Agent；Agent 只读录制文件。
- 演示：扩展不存演示的状态，开着侧栏时每 15 秒读一次（读失败时保留上一次的，不当成没有演示）；网页和飞书上开始的演示，扩展最多晚 15 秒才显示。忘了结束的演示一直开着，会把之后在页面上选中的内容都记进去，开始新的演示前要先结束它。飞书消息只收本人自己发的，对方问了什么由助手按群和时间去查。
- 扩展的录制：CDP 关闭时页面钩子采集 fetch / XHR 的文字响应体，CDP 开启时仍靠 DevTools；SSE、二进制和五秒未结束的流跳过，最多读 512 KiB、正文留 32K 字符；webRequest 分不出 fetch 和 XHR（都记成 XHR）；只截正在显示的标签页；被录的页面在扩展里没有权限（没授权所有网站）时开始不了；service worker 被回收再醒来时，刚醒那一刻的请求先排队，最近 400 条请求按时间索引恢复，继续合并钩子和 DevTools 正文；输入框合并状态仍只在内存里。
- 录制里的密码框内容不保存，回放时作为运行时输入；请求里的 cookie、Authorization 和常见敏感字段由 `aad` 遮盖。
- 桌面录制按窗口记元素：录制期间切到别的窗口做的操作不会记下（列在“跳过”里）。
- Linux 只支持 X11 会话；macOS 需要屏幕录制和辅助功能权限。
- omem 被强制结束（不是正常退出）时，Windows 上 aad 起的无窗口浏览器会留下来，要手动关；正常退出和常驻服务（systemd 按控制组结束）不受影响。
