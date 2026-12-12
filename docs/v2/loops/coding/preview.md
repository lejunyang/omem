# 交办工作区的预览

交办在 omem 所在机器（常驻服务器）的工作区里写代码，本人想看页面效果时，要么等推送后在别处起服务，要么登上那台机器。预览让本人在交办视图里点一下，就在那次交办的工作区里起服务，在自己电脑的浏览器里打开。实现在 `src/kernel/preview/previews.ts`（起停、认端口）、`src/kernel/base/listening.ts`（进程树与端口）、`src/kernel/preview/preview-http.ts`（接口与隧道）、`src/kernel/preview/preview-forward.ts`（本机转发），页面是 `web/src/modules/work/components/WorkPreview.vue`。

## 用法

1. 仓库空间的设置里填“预览命令”，一行一条 `名字: 命令`，只有一条时可以不写名字。命令在工作区目录里运行（Linux / macOS 用 `sh -c`，Windows 用 `cmd /c`），和平时在仓库里起服务的命令一样，比如：

   ```text
   主站: pnpm --dir apps/main dev & pnpm --dir apps/sub dev & wait
   H5: pnpm --dir wap/h5 dev
   ```

   要一次起几个应用，命令里用 `&` 连起来、最后加 `wait`（否则前台那个先退出时预览就算结束），或者在仓库里写一个脚本（同事也能用）。这时在名字后面写主端口：`主站@5555: pnpm --dir apps/main dev & pnpm --dir apps/sub dev & wait`。人打开预览、原型截图和检查都对着它；它还没监听时预览算“还在起”，不会先转到已经起来的子应用。不写时 omem 取第一个回网页的端口（谁先编译好就是谁），只起一个服务的命令不用写。环境变量直接写在命令前面（`NODE_ENV=development …`）。预览命令不继承 omem 后台服务的 `NODE_ENV=production`（`omem service` 用 PM2 运行时设的），否则开发服务器会按生产模式构建；需要时命令自己设。Windows 上命令由 `cmd` 运行，后台起多个用 `start /b`。
2. 交办视图顶部点“预览”，选仓库和命令。工作区没装过依赖（比如交办应用后单独建的目录）或锁文件变了时，先运行仓库的准备命令，规则和编码前一样（`setupCommandFor` / `setupKey`，装好记下，下次不再装），页面显示“准备依赖”。然后 omem 在这次交办的工作区里运行预览命令，显示最近的输出；这条命令和它启动的进程开始监听端口后，列出端口，能返回网页的标“网页”。
3. 点端口打开。地址是 `http://localhost:<端口>/`，端口号和在那台机器上一样。

## 为什么按原端口号转发

多应用的前端项目常把本机地址写死在开发配置里：资源地址 `http://localhost:3000/`、子应用入口 `http://127.0.0.1:3001`、热更新固定连某个端口。预览如果挂在 omem 地址下的某个路径或另一个域名，这些都会失效，只能逐个应用改写，项目越多配置越多。按原端口号转发时，浏览器看到的就是 `localhost:<端口>`，和本地跑一样，omem 不需要知道有几个应用、谁是主应用。

## 三种看法

| 浏览器在哪 | 怎么看 |
| --- | --- |
| 和 omem 同一台机器 | 端口本来就在本机，直接打开 |
| 别的电脑，用 `omem peer open <设备>` 打开 omem | 本机这个进程在同样的端口号上监听（127.0.0.1，能监听时也监听 ::1），每个连接经设备隧道原样转到那台机器的端口；HTTP、WebSocket（热更新）都按字节转，不改请求。一端结束时另一端先把已收到的数据写完再结束（`peer-tunnel.ts` 的 `splice`），开发服务器的代理回完响应就关连接（`Connection: close`）时，慢链路上的大文件也不会被截断 |
| 别的电脑，直接打开那台的网页 | 看不了：浏览器所在的电脑上没有能监听端口的东西。页面提示改用 `omem peer open` |

隧道：本机进程对每个浏览器连接发一个 `GET /api/previews/<id>/tcp?port=<端口>`（`Upgrade: omem-tcp`），经 `--via` 的中间设备照样转发（中间设备对本人的升级请求不看路径原样转发，由最后那台自己鉴权，所以中间设备不用为预览更新到新版；以前它只转发 `peer-tunnel.ts` 里 `tunneled` 列出的路径），到预览所在的机器后接到那个端口，回 101 后两边对接。本机端口被占用（比如自己也在跑同一个服务）时，那个端口标“本机已被占用”，别的端口照常。

## 管理

- 端口由 omem 自己认：每隔几秒查预览命令的进程和它的子进程在监听哪些 TCP 端口（Linux 读 `/proc`，macOS 用 `lsof`，Windows 用 `netstat` 和进程列表），不用配置。只转发这些端口，不是那台机器上的任意端口。
- 同一个仓库同时只有一个预览：项目的端口是写死的，两个工作区抢不了同一个端口。开新的会先停掉旧的。
- 没人在看就停：预览的端口上没有连接（浏览器标签关了、热更新的 WebSocket 断了）超过 `preview.idleMinutes`（默认 30）分钟，停掉。
- 交办的工作区被收回、交办应用或丢弃后，预览跟着停。
- omem 重启时，上次留下的预览进程按记录（kv `previews`）停掉。
- 起停只对本人开放，和网页版 VS Code 一样：预览命令是本人写的，起的服务能看到工作区里的代码。给别人看用下面“给别人看”。
- 输出里出现文件监听到上限的报错（`EMFILE` 加 `watch`：inotify 实例数；`ENOSPC`：监听数）时，页面在状态下面说明原因（`previewHint`）。Linux 上同一用户的 inotify 实例常见上限是 128，桌面程序、编辑器都占，开发服务器各占一个；满了就是这台机器的设置要调，不是项目的错。

## 接口

- `GET /api/runs/:id/previews`：这次交办能预览的工作区（仓库、路径、分支、预览命令）和正在运行的预览；`local` 表示浏览器和 omem 在同一台机器。
- `POST /api/previews`（`{ run, space, name? }`）开始；`GET /api/previews/:id` 状态、端口和最近输出；`DELETE /api/previews/:id` 停止；`GET /api/previews` 全部。
- 升级请求 `/api/previews/:id/tcp?port=`：隧道，只接受本人令牌（或没设令牌时本机的请求）。
- `omem peer open` 的本机进程另外处理 `/api/local/forwards`（列出、`POST { preview, ports }` 打开、`DELETE /api/local/forwards/:preview` 关闭），不转发给设备；omem 自己的服务对这个地址回 `{ forwarder: false }`。

## 给别人看（成员和没有账号的人）

上面的做法只有本人能用。给设计、产品直接点链接看，omem 另开端口转发预览，有两种方式，按项目选：

| | 预览端口（按路径） | 直通端口（每个预览一个端口） |
| --- | --- | --- |
| 设置 | `preview.port`（一个端口） | `preview.ports`（一段端口，如 `4400-4419`） |
| 地址 | `http://<主机>:<preview.port>/pv/<预览 id>/` | `http://<主机>:<直通端口>/` |
| 项目要配合 | 开发服务按 `OMEM_PREVIEW_BASE` 设基础路径 | 不用 |
| 资源地址写死 `localhost:端口`、路由基础路径写死、微前端 | 用不了 | 能用：回复里本机地址换成直通地址 |
| https | 能（`preview.url` 配反向代理） | 不能，只有 http |
| 防火墙 | 放开一个端口 | 放开整段端口 |

- **哪个预览走哪种**：预览命令里用了 `OMEM_PREVIEW_BASE`、又开了 `preview.port` 的，走预览端口；其余的在开了 `preview.ports` 时走直通端口。两种都没开时，预览和以前一样只给本人。
- **两种可以都开**：各管各的预览，本机转发（上一节）也照常能用。
- **谁能开、链接怎么给**：两种完全一样，见下面“谁能开”。交办视图的“复制给别人的链接”、钥匙链接、原型的场景链接和版本消息自动用对应的地址。

实现在 `src/kernel/preview/preview-open.ts`（两种端口共用的转发、鉴权和挂钩）、`src/kernel/preview/preview-direct.ts`（直通端口的监听）、`src/kernel/preview/preview-rewrite.ts`（改写回复里的地址）、`src/kernel/preview/preview-access.ts`（票、钥匙链接、cookie、给别人的地址）、`src/kernel/preview/preview-hooks.ts`（挂钩）。

### 怎么开预览端口

1. 设置 → 设备 → 把预览给别人看，填“预览端口”（`preview.port`，单独的端口，和 omem 自己的不同；改了要重启）。可选 `preview.host`：链接里的主机名，不填用打开 omem 网页时的主机名；`preview.url`（只能在配置文件里改）：前面有反向代理（https、没有端口号）时整段地址，如 `https://pv.example.com`。
2. 仓库的预览命令里用 `OMEM_PREVIEW_BASE` 设开发服务的基础路径。omem 起预览时给命令这些环境变量：

   | 变量 | 值 |
   | --- | --- |
   | `OMEM_PREVIEW_BASE` | `/pv/<预览 id>/`；预览端口没开或命令里没用到它时是 `/`，同一条命令几种方式都能用 |
   | `OMEM_PREVIEW_ID` | 预览 id |
   | `OMEM_PREVIEW_PORT` | 预览端口号（热更新客户端要指定端口时用） |
   | `OMEM_PREVIEW_URL` | 配了 `preview.url` 时，带基础路径的完整地址 |

   ```text
   商城: pnpm --dir apps/web exec vite --base "$OMEM_PREVIEW_BASE"
   后台: pnpm --dir apps/admin dev -- --base "$OMEM_PREVIEW_BASE"
   ```

   Windows 上写 `%OMEM_PREVIEW_BASE%`。omem 只看命令文字里有没有 `OMEM_PREVIEW_BASE`：有才提供路径转发。脚本自己读这个变量的，在命令里把它当参数传一遍，让 omem 认得出。webpack 一类写 `output.publicPath` 和 `devServer` 的路径前缀；热更新的 WebSocket 地址默认跟页面走，同样在基础路径下。
3. 预览开起来后，交办视图的预览里点“复制给别人的链接”：生成一条 3 天有效的钥匙链接复制下来。

一个预览开出几个端口时，`/pv/<id>/` 转给主端口（预览命令写了 `名字@端口` 的用它，没写的取第一个回网页的，否则第一个），`/pv/<id>/~<端口>/…` 转给其他端口；那个应用的基础路径要设成 `${OMEM_PREVIEW_BASE}~<端口>/`。

### 怎么开直通端口

1. 设置 → 设备 → 把预览给别人看，填“直通端口”（`preview.ports`，一段端口，如 `4400-4419`，1024 以上、最多 1000 个，不能包含 omem 自己和预览端口；改了要重启），在防火墙里放开这段端口。不填就关着。
2. 预览命令照平时写，不用改：

   ```text
   主站: pnpm --dir apps/main dev & pnpm --dir apps/sub dev & wait
   ```

3. 开预览时 omem 从这段里给它分一个端口（记在 `preview_records.direct_port`），交办视图的预览下面写着“直通端口 4401”，“复制给别人的链接”给的就是它。
4. 开这段端口之前建的预览没有自己的端口。有人要它的链接时（取票、建钥匙链接、打开原型页）omem 当场补分一个（`adoptDirectPort`）：还开着的马上能用；因为闲置或 omem 重启停掉的，点开链接时重新起来。被人停掉、被同仓库另一个预览顶掉的不补。

直通端口上怎么转发：

- **根路径给主端口**：`http://<主机>:<直通端口>/<任意路径>` 转给开发服务主端口（预览命令里写的 `名字@端口`，没写时第一个回网页的）的同一路径，不加前缀，写死的路由基础路径照常工作。
- **别的端口挂在同一个来源下**：`/~<端口>/…` 转给这个预览的另一个端口，去掉 `/~<端口>` 再转。主应用用 `fetch` 取子应用是同源请求，cookie 带得上。
- **改掉回复里的本机地址**：`text/html`、JavaScript、CSS、JSON（含 `+json`）、`text/plain` 的回复里，`localhost`、`127.0.0.1`、`[::1]` 加这个预览的端口换成直通地址：主端口换成 `<主机>:<直通端口>`，别的端口换成 `<主机>:<直通端口>/~<那个端口>`。只换“主机:端口”这一段，JSON 里转义的 `http:\/\/localhost:5556\/x` 换完仍是合法 JSON；别的 `localhost:<端口>` 不动；图片、字体等别的类型原样转。为了能改，转发时去掉 `Accept-Encoding`（开发服务仍压缩时先解压），回复改成分块发、去掉 `Content-Length` 和 `ETag` / `Last-Modified`；流式替换，地址被切在两个分块之间也能换上。
- **跳转和 cookie**：`Location` 里指回开发服务自己的地址按上一条换；从别的端口来的以 `/` 开头的路径放到 `/~<端口>/` 下面。开发服务的 cookie 去掉 `Domain`，别的端口设的 `Path` 放到 `/~<端口>/` 下；名字以 `omem` 开头的丢掉。
- **WebSocket**：根路径和 `/~<端口>/` 都转发。热更新客户端要是按写死的端口号连，连不上，页面照常能打开，只是不自动刷新。
- **对外主机**：`preview.host`，没设时用请求的 `Host` 头里的主机名。`preview.url`（反向代理）对直通端口不适用。

直通端口的分配和收回：

- 同一个 id 重新起（访问时拉起、原型接着改）沿用原来的端口，所以链接不变。
- 先给没人占的端口；都占了时收回停得最久、又没有有效钥匙链接的那个预览的端口（它的旧链接就打不开了）；还是没有时，预览照常起，只是只有本人能看，交办视图写明原因（作废用不着的钥匙链接，或放宽端口范围）。
- 端口被这台机器上别的程序占着时，预览写明“没能监听”，之后分配跳过它。
- 端口在预览运行时、能被链接再拉起时（因空闲或 omem 停止而停）一直监听；本人手动停的、被替下的、命令退出的，再监听 10 分钟（打开给“已经停了”的说明页）就关。omem 停止时全部关掉。记录停了 30 天被清掉时端口归还。

### 谁能开

两种端口一样：

- **登录的人**：能看预览所在空间的人（本人总能）。从 omem 网页打开时，主站先签一张一次性的票（`POST /api/previews/:id/ticket`，60 秒内用一次），带到预览端口换成只在 `/pv/<id>/` 下有效的 cookie；直通端口上换成 `Path=/` 的 cookie，名字里带预览 id（`omem_pv_<id>`），每个直通端口只认自己那个预览的（cookie 不分端口，靠名字区分）。
- **没有账号的人**：带钥匙的链接 `?k=`，同样换成这个预览的 cookie。钥匙由能看的人生成，有效期 1 小时到 30 天（默认 3 天），只对这一个预览有效；生成的人或本人可以作废。库里只存钥匙的哈希。
- cookie 由 omem 签名（密钥在 kv），写明是哪个预览、哪个人或哪把钥匙，12 小时过期；每个请求都再查一次这个人还能不能看那个空间、钥匙还在不在（结果缓存 5 秒，作废钥匙立即生效）。
- 没权限给 403 说明页；预览停了给“这个预览已经停了”的说明页（410），不白屏。访问时拉起（下面）两种端口都能用。

### 隔离

预览页里跑的是 Agent 写的代码，不能让它用上看的人的 omem 登录。下面每条两种端口都做，测试在 `test/kernel/preview/preview-open.test.ts`、`test/kernel/preview/preview-direct.test.ts`：

- **单独的端口**：转发放在 `preview.port` 上，那里只有 `/pv/*`，没有任何 `/api`；直通端口上所有路径都转给开发服务（`/api/…` 是项目自己的接口），omem 的接口一个都没有，带 omem 登录也只得到 403 说明页。
- **转发前去掉**：名字以 `omem` 开头的 cookie（登录 `omem_sid`、预览自己的 `omem_pv_*` 等）、`Authorization`、`Proxy-Authorization`、浏览器带来的 `X-Forwarded-*`。`Host` 和 `Origin` 换成 `localhost:<端口>`（Vite 等开发服务会拦不认识的主机名）。
- **开发服务的 cookie 留在预览里**：回来的 `Set-Cookie` 去掉 `Domain`，`Path` 放到 `/pv/<id>/` 下面（直通端口上别的端口设的放到 `/~<端口>/` 下）；名字以 `omem` 开头的丢掉。跳转地址指回开发服务自己的，换成预览路径或直通地址。
- **主站这一侧**：cookie 不分端口，浏览器会把 omem 的登录 cookie（`HttpOnly; SameSite=Lax; Path=/`）也带给预览端口，也会在预览页的脚本向主站发请求时带上（同一站点）。所以预览端口或直通端口开着时：来源（`Origin`）是预览端口或直通端口范围里任一端口的请求不算同源，写请求被拒，本机免登录也不给；`Sec-Fetch-Site: same-site` 且不是页面跳转的请求不认登录 cookie（`src/kernel/http/origin.ts` 的 `previewSibling`、`noteDirectPorts`，整段范围都算，不管那个端口此刻有没有在监听）。预览页的脚本读不到 `HttpOnly` 的登录 cookie，也拿不到主站接口的回复（主站不发 CORS 头）。

已知并接受的两点（本人 2026-12-10：预览页不会做什么破坏，和 omem 同一个域名也可以，不用为它另配域名）：

- 所有预览共用预览端口这一个源：一个预览的脚本能读用户打开过的另一个预览的页面。要完全分开得每个预览一个子域名，没做。直通端口上没有这一条：每个预览自己一个端口，也就是自己一个源。
- 直通端口上开发服务设的 cookie 是 `Path=/`、不分端口，浏览器也会带给同一主机的别的直通端口和预览端口（转给别的开发服务时照样带着，只有 `omem` 开头的会被去掉）。
- 预览页的脚本能给主站的主机名写 cookie（`document.cookie`，不分端口），可以塞一个同名的登录 cookie。omem 读 cookie 时同名取最后一个（路径最短的那个，也就是真的登录 cookie），目前塞不进去；更稳的办法是把登录 cookie 改成 `__Host-` 前缀（要 https），没做。
- 想把这两点也去掉时，给 `preview.host` 或 `preview.url` 用和 omem 不同站点的域名（不同的注册域名）；不是必须。

### 访问时拉起

预览因为空闲（`preview.idleMinutes`）或 omem 停止而停掉后，有权限的人打开链接时，用同一个 id 重新起（工作区还在、预览命令还在、同一仓库没有别的预览在跑），起的过程中给一页会自己刷新的“预览正在启动”。本人手动停的、被另一个预览替下的、命令自己退出的、工作区收回的，不再拉起，给说明页。预览 id 和它从哪来记在 `preview_records`，钥匙在 `preview_keys`，都只在本机（不随设备拉取）；停了 30 天且没有钥匙的记录在启动时清掉。

### 挂钩（给之后的批注脚本和转发层 Mock）

`src/kernel/preview/preview-hooks.ts` 有两种注册函数，默认一个都没有：

- `registerPreviewRequestHook(name, hook)`：请求转给开发服务之前，挂钩可以直接回（状态、头、正文）；第一个回了的生效。能读请求体（一次，最多 2 MB），没人回时开发服务收到同样的字节。只管 HTTP，WebSocket 照常转。
- `registerPreviewHtmlHook(name, hook)`：GET、200、`text/html` 的页面，把各挂钩返回的片段插在 `<head>` 后面（没有 `<head>` 时插在 `<html>` 或 doctype 后面）。gzip、deflate、br 压缩的先解压再发（去掉 `Content-Encoding` 和 `Content-Length`），别的编码原样转、不插。页面按流转发，只扣住开头直到找到 `<head>`（最多 64 KB），流式渲染的页面不会被整页缓存。页面自己的 CSP 不许内联脚本时，插进去的脚本会被浏览器拦，这要挂钩自己处理（比如用带 nonce 的外链）。

### 接口

- `GET /api/previews/:id`：多了 `base`（`/pv/<id>/` 或 `/`）、`direct`（`{ port, reason }`：分到的直通端口，或为什么没有；没开直通端口或这个预览走预览端口时是 null）和 `share`（`{ url, reason, via, origin?, base? }`，`via` 是 `path` 或 `direct`；两种端口都没开时是 null）。能看那个空间的成员也能调，看不到命令、目录和输出。`GET /api/runs/:id/previews` 的每个预览同样带 `share`。
- `POST /api/previews/:id/ticket`：`{ url, via }`，带一次性票的地址（预览端口的 `/pv/<id>/` 或直通地址）。
- `GET /api/previews/:id/keys`、`POST /api/previews/:id/keys`（`{ hours?, label? }`，回 `{ id, key, url, via, expiresAt, … }`，钥匙只在这时给出）、`DELETE /api/previews/:id/keys/:key`。
- 挂钩收到的请求多了 `base`（预览的根：`/pv/<id>/` 或直通端口上的 `/`）和 `direct`（直通端口号）；批注浮层和转发层 Mock 按它们认页面。

### 不只挂在交办上

`POST /api/previews` 的 `run` 除了交办编码，也可以是任何在 `output.worktrees` 里记了工作区的运行（之后原型在租来的工作区里起预览用）；工作区不在了预览照样停。

## 不做的

- 手机上看：手机上没有 omem，没法按原端口号监听。“给别人看”的两种端口都能在手机上打开。
- 直通端口的子域名方式和 https：要 https 的仍走 `preview.url` + 基础路径。
- 接真实后端：要公司域名和登录态，交给项目自己的 Mock 或代理配置。
- 同一仓库的几个交办同时预览：端口是项目写死的。以后在 Linux 上可以给每个工作区一个独立的网络命名空间。
- Agent 用预览截图：Agent 在那台机器上直接访问 `localhost` 就行，不需要转发；截图交给运行的做法另外设计。
