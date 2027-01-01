# 页面和记忆的问法

问法保存用户可能使用的症状、别称和口语表达，让现有知识能被换一种说法找到。问法必须能由正文回答，证据仍放在正文或记忆来源中。

## 存储与检索

| 对象 | 保存位置 | 清洗与更新 |
| --- | --- | --- |
| 页面 | Markdown frontmatter 的 `asks`，同步到 `pages.asks` JSON 数组 | 最多 8 条；默认合并，显式替换可删改或清空 |
| 记忆 | `memories.asks` JSON 数组 | 最多 5 条；更正时省略表示继承，给出数组表示替换 |
| 问法向量 | `ask_vectors`，每条问法独立编码，记录所属类型、对象和空间 | 对象更新时增删对应行；删除对象时清理；模型清空后重新计算 |

每条问法为 4–80 个 Unicode 字符，去首尾空格，按大小写及边界标点去重，排除与标题相同的问法。页面全文索引收录问法，记忆全文索引收录问法和标签。旧索引启动后每批重建 100 行，游标存在 `kv`，重启接续；关闭向量也会重建。

普通搜索先从问法向量找到页面和记忆。记忆还会比较正文相似度，取正文和各条问法的最高分。同一对象只出现一次。

没有问法向量时，页面仍可凭正文分段命中，记忆只能通过其他路线（如全文）进入普通搜索。被动召回和任务经验能直接查记忆正文向量，有问法时同样取最高分，沿用各自的范围与门槛。让普通搜索也能独立查记忆正文的改动见[统一检索索引设计稿](retrieval-index.md)。

检索结果可带 `matchedAsk`，说明匹配到哪条问法；正文片段与引用位置仍指向原对象。全文匹配按词项重合选择问法，语义匹配选择得分最高的问法；记忆正文得分更高时不标问法。向量读取在现有检索子进程执行，清空与重算沿用向量维护入口。

## 写入工具与编辑接口

| 入口 | 参数与行为 |
| --- | --- |
| `write_page` | `asks?: string[]`，默认合并；`replace_asks: true` 替换，配合 `asks: []` 清空 |
| `remember` / `supersede` | 可传 `asks`；更正时省略继承，数组替换，空数组清空 |
| `submit_plan` | `pages[].asks` 交给写作者读原文后核对 |
| `add_asks` | `target: page:<space>/<slug>` 或 `mem:<id>`，以及 `asks`、可选 `reason`；追加检索元数据，保留正文、记忆版本、复核状态和正文向量 |
| `PUT /api/wiki/:space/page/*` | 现有标题和正文参数外接受 `asks`、`replaceAsks`；读取页面的 `meta.asks` 返回当前值 |
| `PUT /api/wiki/:space/asks/*` | `*` 为完整页面 slug（可带目录）；`{ asks: string[] }` 整组替换，可清空，返回 `{ asks: string[] }` |
| `POST /api/memories` | 接受 `asks`，返回记忆的 `asks` |
| `POST /api/memories/:id/supersede` | 接受 `asks`，省略继承、数组替换 |
| `PATCH /api/memories/:id` | 接受 `asks` 以替换；沿用本人编辑记忆的复核和正文向量更新行为 |
| `PUT /api/memories/:id/asks` | `{ asks: string[] }` 整组替换，可清空，返回 `{ asks: string[] }`；只更新问法元数据与索引 |

两个专用 PUT 接口沿用问法的长度、条数、去重和标题排除规则，返回修剪后的数组。缺少 `asks`、传入非数组或数组里有非字符串时返回 400。写权限与对应页面或记忆相同；可读但不可写时返回 403，看不到目标时返回 404。每次成功保存留一条审计，记录调用者、对象和保存前后的条数。

页面专用保存写回 frontmatter，更新 `pages.asks` 和全文索引。库里的 hash 与保存前文件一致时，才更新为保存后的 hash。`meta.updated`、`pages.updated_at`、引用复核状态和原有核对记录保留。Git 留下“改问法”的提交；相同数组不重复写文件或提交。文件修改时间会随写回变化。

文件已被手工修改、还没同步时，保存问法保留库里的旧 hash。下一次 `syncWiki` 会按文件重建标题、摘要、正文、链接、别名和引用索引。专用接口和 `add_asks` 使用同一个保存入口。

这条路径跳过整页保存的类型检查、`page_writes` 本人编辑记录、页面日期更新，以及链接、别名和引用状态的重建。整页 PUT 本身没有另排后台运行；夜间抽检依赖的本人纠正信号也不会因改问法产生。记忆专用保存保留作者、复核结论、正文向量和版本链，仅随问法更新 `updated_at` 供数据同步使用。问法向量行仍由现有数据库触发器增删。

`add_asks` 按目标检查 Wiki 或记忆写权限及可写空间，并留下变更事件。补写运行只能更新本批目标。工具分组是 `distill`，补写角色只拿到阅读和追加问法的工具。Wiki 写作、三个 scout、dreamer 和 memory-reviewer 都可补问法。memory-reviewer 先用 `review_memories` 集中交结论，再为保留、改写或拆出的真实记忆补问法；改写或拆分使用返回的新 id，未入库的 `sw` 提案不补。

问法的第三个来源是 miss-scout：回头核查未打开的查询，找到能回答的对象后补当时的问法；只写线索所在空间、原提问人读得到的页面或记忆，每轮最多调用 add_asks 二十次，必须带 lead。口径文件的问法仍随草稿提名交给写作者。

## 网页

| 位置 | 做法 |
| --- | --- |
| Wiki 页面标题下 | “怎么会被问到”列出 `meta.asks`；有写 Wiki 权限的人可增删改，经 `PUT /api/wiki/:space/asks/*` 只传 `asks` 整组替换；没有问法时只给写作者一行“加一条” |
| 记忆行（`MemoryCard`） | 有问法时列在正文下；“问法”按钮打开同一个编辑器，经 `PUT /api/memories/:id/asks` 只传 `asks` |
| 搜索面板 | 命中带 `matchedAsk` 时多一行“按问法命中：…”，打开仍是原对象 |
| 数据页“知识用上了没有” | 从没被搜到的页面和记忆可点“补问法”，在右侧抽屉里用同一个编辑器 |
| 设置 → 检索与记忆 | “给旧知识补写问法”卡片从 `GET /api/schedules` 读取开关、每日批数和 `pending`，显示“还有 N 个页面、M 条记忆没有问法”；没有调度行也显示关闭、每天最多 5 批，保存时通过 `PUT /api/schedules/asks-backfill` 建行 |

编辑器在提交前按服务端同样的规则提示：4–80 字、不能重复、不能和标题相同、页面最多 8 条、记忆最多 5 条，不让服务端悄悄丢掉。实现在 `web/src/modules/search/lib/asks.ts` 与 `web/src/modules/search/components/AsksEditor.vue`。

`savePageAsks` 和 `saveMemoryAsks` 统一走专用接口，Wiki、记忆行及数据页抽屉沿用原调用方式。服务端响应没有 `pending` 时，卡片省略数量一行。

`GET /api/schedules` 顶层的 `pending: { pages, memories }` 统计调用者可见空间里没有问法的页面，以及 active 且在当前有效期内的记忆。两个聚合查询分别使用 `pages_without_asks` 和 `memories_without_asks` 部分索引。数量包含所有记忆类型、工作区空间及已尝试两次的对象；补写任务仍按下节的候选规则选取，数量表示缺问法总数。

## 旧知识补写

| 设置或入口 | 行为 |
| --- | --- |
| 定时任务 `asks-backfill` | 默认关闭；打开后按配置时区每天 04:20 运行 |
| 定时任务配置 `batchesPerDay` | 默认 5，范围 1–50；手动和定时补写共用每日批次上限 |
| `omem wiki asks-backfill [--space <id>] [--limit <n>]` | 本次最多处理 n 个页面或记忆（默认 20），按每日剩余额度截断，再分为每批最多 20 个、同批一个空间；等待所有批次完成 |
| `omem wiki asks-backfill --limit 5 --dry-run` | 按对象总数及每日剩余额度列候选，不创建运行、不计次数、不写问法 |

旧入口 `omem asks backfill` 保留为兼容命令，参数相同。`--limit` 是本次处理的对象总数，须为正整数；`--limit 5` 最多补 5 个，`--limit 25` 在同空间且额度足够时分成 20＋5。按一次 Ctrl+C 取消本次所有未结束批次。

候选为没有问法的页面，以及有效的事实、经验记忆，排除 worktree 空间。页面按最近 30 天没有被打开优先，记忆按最近 30 天没有被回答引用（used=1）优先，同档按更新时间从新到旧。页面入链、记忆仅被带进回答而未引用，都不降低优先级。计数按 UTC 日期包含 30 天前当天，沿用 page_reads 和 memory_recalls，不依赖检索记录功能。

每个对象的尝试次数和最近运行保存在 `kv` 的 `asks_backfill:<target>`。排队只登记运行，不增加尝试次数；排队或运行中的对象不重复排。模型正常结束，或已发出提示词、建立会话后失败，才记一次。取消、等待后端重排、启动前失败和服务停机中断均不计次。尝试两次后仍无问法就跳过，重启后仍保留次数。`asks-writer` 先读原文再调用 `add_asks`，页面建议 3–6 条，经验建议 1–3 条。

## 验证

存储、向量、工具权限、补写和 HTTP 编辑接口分别由 `test/kernel/asks/asks-store.test.ts`、`asks-search.test.ts`、`asks-tools.test.ts`、`asks-backfill.test.ts`、`asks-http.test.ts` 覆盖。补写状态与计数见 `test/kernel/asks/asks-settings-http.test.ts`，网页请求和卡片渲染见 `test/kernel/asks/web-asks.test.ts`（Node 中的 Vue SSR）。提示词预算使用原角色预算，新角色单独登记基线。

公开集与合成集的口径、前后指标和复现命令见 [评测记录](../evaluation.md)。公开集检查没有问法时的回归；合成集检查全文索引对改写问法的帮助，真实模型的问法向量质量仍需另测。
