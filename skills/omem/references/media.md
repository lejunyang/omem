# 数据图表、图片生成与二维码（media）

## 数据图表
<!-- tools: make_chart -->

- `make_chart`：把数据画成一张排好版的图片，用在飞书文档里、专门要图片时，和 `show` 的 `chart` 表达不了的图形。你只给数据、结论标题和标注，字体、配色、尺寸和标注避让由宿主定。只在运行里可用，不花钱、不调模型。
- 参数：`title`（一句结论）、`subtitle`、`note`、`charts`（每块一个 `kind`：`trend` 走势、`columns` 柱状、`compare` 两期对比、`metrics` 指标、`ranking` 排行、`funnel` 漏斗、`waterfall` 增减拆解、`shares` 构成、`progress` 进度、`multiples` 小多图、`heat` 热力、`gantt` 排期、`table` 表）、`place`（`message` / `document` / `document_half`）、`beside`（几块并排）。有人指定时才写 `style`（`press` 报刊 / `lark` 飞书原生 / `soft` 柔光面板）和 `color`（蓝、绿……或 `#1c5d99`）。
- 数据多时把同样结构的 JSON 写成文件，传 `path`；另外写的参数盖过文件里的。写错时一次列出所有要改的地方。
- 返回产物地址 `/api/artifacts/<id>.<key>/chart-….png`：写进飞书文档用 `<img path="@地址" />`，发飞书用 `lark_send_file(path="地址")`，放进回答用 `show` 的 `image` 块。
- 怎么选图、标题和标注怎么写，见内置技能 `report-charts`。

## 图片生成

- `generate_image`：用设置 → 后端与模型 → 图片生成里配好的模型画一张图，只有配好之后才会出现在工具列表里。参数 `prompt`（画面内容、风格、要出现的文字）、可选 `size`（`auto`、`1024x1024`、`1536x1024`、`1024x1536`）、`quality`（`auto` / `low` / `medium` / `high`）、`background`（`transparent` 透明背景）。
- 图片存进数据目录，返回本机路径和网页地址 `/api/files/<名字>.png`：飞书里用 `lark_send_file(path)` 发，Wiki 页面和网页回答里写 `![说明](地址)`。
- 成员还要有“使用图片生成模型”。本机计费账号的持有人逐张批准，等待中不要重复调用。拿到 `/api/files/…` 地址后可作为 `lark_send_file` 的 `path`。
- 每张都要花钱、要几十秒：一次画一张，不满意先问本人哪里要改。怎么写 prompt、什么时候值得画，见内置技能 `image-generation`。

## 二维码

- `make_qr`：把一段文字（多数是链接）做成二维码 PNG，让人用手机扫。参数 `text`（必填，最多 2,000 字符，原样编码，链接带上 `https://`）、`caption`（可选，图下的一句说明）、`level`（可选，纠错等级 `L` / `M` / `Q` / `H`，默认 `M`）。不花钱、不调模型，只在运行里可用。
- 图存成这次运行的产物，返回地址 `/api/artifacts/<id>.<key>/qr-….png`，三处都直接用这个地址：

| 要做的 | 写法 |
| --- | --- |
| 发到飞书 | `lark_send_file(path="<地址>")`，按图片消息发 |
| 网页回答里显示 | Markdown `![说明](<地址>)` |
| `show` / `ask_user` 的 view | `{type: "image", path: "<地址>", caption: "…"}` |

- 只认这次运行（或同一次交办）自己的产物地址，别的运行的地址会被拒。
- 编码后超过约 1,000 字节照常出码，但返回里会提醒“码很密、手机可能要放大”：先试着去掉链接里用不到的参数。超过容量（`M` 约 2,331 字节、`L` 约 2,953 字节）时报错并写明上限，换 `L` 或缩短内容。
