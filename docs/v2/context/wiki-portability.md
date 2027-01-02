# 大型 Wiki 的目录、引用与迁移

[目录提纲](wiki-outline.md) · [检索](knowledge-retrieval.md) · [知识评测](knowledge-evaluation.md)

页间用 Markdown 相对路径，跨空间和原件用 `omem://spaces/`。人和助手可以从目录和名字判断要不要打开。系统另记原件、授权入口、版本和行段。保存、当前阅读和导出分别核对。

## 一次查看怎样走到证据

以“退款为什么没到账”为例。阅读目录只需辨认两个相近的入口。读到“处理中超过一天”后，才需要对应的排查步骤和能复核的原话。

| 层次 | 首次展示 | 何时展开 |
| --- | --- | --- |
| 目录 | `退款/排查/`、`退款/数据/`，各有多少页，是否只列了一部分 | 需要区分两个分支时看各自的用途和直接子项 |
| 页面 | `退款/排查/回执延迟.md` 和标题“退款一直在处理中” | 同名、名称宽泛或条件容易混淆时，补一句适用范围。再按需读小节或全文 |
| 原文 | “退款渠道说明 · 回执时间 · 第 12 至 15 行” | 打开后核对原件、写作时版本、当前可见行段和变更状态 |

栏目说明按哪一类问题写、多久复查，目录说明页面放在哪里。栏目可以跨越多个子目录，页面也可以保留历史路径。检索必须允许直接按完整表名、字段、报错原文或问法找证据。归错栏目时仍能搜到。

## OpenViking 值得借鉴的部分

本次以 [OpenViking 项目说明](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/repository/README_CN.md#L42-L106) 所在的提交为准。

| 已核实的做法 | 对 omem 的启发 |
| --- | --- |
| 资源用逻辑 URI。文件移动或改名会改变对应的向量记录 ID。[URI 文档](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/zh/concepts/viking-uri.md#L91-L105) | 给用户看路径。记录材料身份、历史和权限时不能只靠路径 |
| L0 是目录短摘要，L1 是目录概览，L2 才读内容。处理过的目录可有 `.abstract.md`、`.overview.md`。直接子项较多时会采样并记录覆盖状态。[分层](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/zh/concepts/context-model.md#L67-L94)和[刷新](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/zh/concepts/context-model.md#L140-L154) | 先复用目录的 `index.md`、页面标题、用途和问法。只在信息不够时补摘要。给出覆盖范围和继续浏览的入口 |
| 单条查询可以在获准的目标子树内联合召回多个层级。当前实现已取消逐层递归检索。[检索机制](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/zh/concepts/retrieval.md#L44-L72) | 浏览可以逐层走，查一个明确问题仍应能直接到页或材料。目录只在范围明确时限定搜索 |
| 编译 Wiki 的示例技能要求页间使用相对 Markdown 路径。草稿用短标记，交稿时按来源表核对、展开。[写页约定](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/openviking/system_assets/compile/example-skills/llm-wiki/references/write-pages.md#L47-L52)、[来源分配](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/bot/vikingbot/compile/pipeline_agent.py#L304-L354)、[引用解析](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/bot/vikingbot/compile/citations.py#L229-L316) | 区分相对页链、材料证据、运行内简写。omem 的 `[[...]]` 已表示页链，简写另选不会冲突的语法 |
| 移动时专门改写摘要和概览中的 URI，普通文件走复制路径。迁移清单不带旧路径访问规则和 Git 历史。[移动实现](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/openviking/storage/viking_fs/_ops.py#L1313-L1338)和[迁移包约定](https://github.com/volcengine/OpenViking/blob/241b1bab9f4ffe196de1a7d8745a42663260ef4e/docs/zh/features/ovpack.md#L13-L29) | 不假设换根路径就能修复所有引用。权限、历史、未打包对象要分别说明 |

## 目录和阅读

普通页由路径建树，提纲决定已配置目录的显示名和排列顺序。目录首页的标题仍可用于阅读。口径的 `definitions/`、画像的 `profiles/` 和工作线的 `lines/` 路径不跟随栏目移动。授权解析后网页可进入对应空间的 Wiki 正文。原文中涉及私人联系方式或外部账号的画像依据按材料编号和行段回查。

[浏览工具](../../../src/context/wiki/pages/navigation.ts)在过滤不可读的页面后分页。超过 80 页，未指定筛选条件时先给 60 个目录、20 个顶层页面。分别用 `folder_offset` 和 `direct=true, offset` 继续，传 `folder=""` 平铺。列表末尾提示尚未列出的数量。

- `detail=compact` 留路径、标题和状态，`brief` 带最多 30 字摘要，默认 `full` 带最多 100 字。重名时显示同名页数。
- `section` 按栏目编号，`query` 按标题、路径、摘要和问法查。两者可以和目录范围同时使用。历史回放关闭基于当前提纲和问法的筛选。正文用 `search` 查。
- 只有 [Wiki 正文和预览](../../../web/src/ui/Markdown.vue) 带当前页作为相对链接的起点。会话中的相对文件名仍按文件处理。预览和抽屉中的点击在抽屉里打开，每一跳都换成新起点。遇到同名小节不猜。

### 导航文字能省多少

以 omem 提交 `e17ffcd4c2` 的 `.repo-review/wiki/` 为样本。读 Git 跟踪的 Markdown 文件头，按 `- 路径「标题」：摘要` 拼接，相邻行间一个换行。路径相对于该目录，去掉 `.md`。摘要沿用 `truncate`，按 Unicode 字符计数。只计列表行，不计状态、目录概况或追问。

| 样本 | 最多 100 字摘要 | 最多 30 字摘要 | 路径与标题 | 只列路径 |
| --- | ---: | ---: | ---: | ---: |
| 全部 74 页 | 7,349 | 5,559 | 3,708 | 2,359 |
| 排除 57 份变更日志后的 17 页 | 2,089 | 1,256 | 729 | 432 |

全部 74 个标题都有中文，路径都没有中文。保留标题并去掉列表摘要，少 49.5% 的列表字符。这个比值不能直接当作整轮令牌节省或检索质量结论。摘要、问法和用途仍留在索引里。只有导航时决定发多少。

## 发布与引用

| 场景 | 正文里的链接 |
| --- | --- |
| 同空间，从 `指南/出款.md` 到同级页面 | `[对账](./对账.md)` |
| 从该页到上一级目录下的另一栏目 | `[到账规则](../规则/到账时限.md#例外)` |
| 跨空间 | `[项目乙的规则](omem://spaces/项目乙/wiki/规则/到账时限.md)` |
| 文档或代码 | `[渠道说明](omem://spaces/项目甲/sources/文档/渠道说明.md#L12-L15)`、`[实现](omem://spaces/项目甲/sources/代码/src/pay.ts#L19)` |
| 工作文件与口径 | `sources/工作文件/每周/核对.md`、`definitions/结算/出款.md`。都放在对应空间的地址下 |
| 画像与工作线 | `profiles/人物/`、`profiles/群聊/`、`lines/` 下的名称带短后缀。目录和检索统一清理标题里的链接与控制符。带后缀的画像先筛候选，再核对同空间证据和所有用户权限，冲突时不猜。它们打开原记录，引用事实时仍要核对原始依据 |

[解析器](../../../src/context/shared/addresses/address.ts)按路径段转义，保留中文，空格、括号和文件名中的 `#` 等转义一次。禁止越过 Wiki 根目录、非法转义和编码的路径分隔符。空间用唯一标识。[正文扫描](../../../src/context/shared/addresses/markdown.ts)保留链接文字和其他内容，跳过代码示例、图片与转义。

- [写入](../../../src/context/wiki/pages/storage.ts)先把地址还原成可核查的引用，草稿按原件和行段复核，发布时换成可读地址。`src:`、`wiki:` 和双括号仍可读，手工同步旧文件不会批量改稿。远程在线引用保留它的授权入口。
- [助手看到的材料和口径引用是编号](../../../src/context/shared/addresses/visibility.ts)（`shownText`）：`read_page`、改页任务、草稿、核对和检索摘录里写成 `src:<编号>#L12-L15`，和记忆、材料片段一样，一页平均少两成 token，都能直接交给 `read_source`。读不到的引用只留一句说明，这时也不给页面修订。页链、画像和工作线仍是地址。网页、飞书、导出和 Wiki 文件里还是路径。
- [只改几处](../../../src/context/wiki/local-edit.ts)时，`edits` 的原句先按助手读到的写法找，找不到再按文件里的写法找。没碰到的引用和原文件一字不差。整页重写会全部换成材料现在的路径。
- [地址绑定](../../../src/context/shared/addresses/source.ts)在入库时将无行号地址的摘要、空间、原件或条目编号存进 `source_addresses`。同名时用短后缀区分。旧地址已绑定时，改名和重名不能让它指向另一份材料。单纯检索或预检不会占用名字。
- 共享原件移到另一个团队空间后，旧地址还要有同一编号从旧空间迁出的 `source_moves` 记录。每个用户和本次任务都得能读新旧两个空间。核实后返回原件当前的空间和原行号。仅私下、个人空间、临时工作区和分享入口不沿这条路径跳转。
- `page_links` 和 `page_aliases` 负责页面反链和旧址。`page_cites` 记录原件、条目、版本摘要和行号，[证据锚点](cite-anchors.md)区分行段挪动、改变和消失。[移动](../../../src/context/wiki/pages/links.ts)同时计算起点和终点，保留小节，移动本身不重新确认过期结论。
- [打开地址](../../../src/context/shared/addresses/resolve.ts)按当前授权、这次任务的空间和共同用户核对。共享材料保持条目身份。撤回、范围变化或目标不唯一时，不按标题换一份。历史回放读取当时的记录，不能借专查拿到当前画像、工作线或可读材料新名。
- [晋升](../../../src/context/wiki/proposals/promotion.ts)在冻结提议前转换正文，采纳时核对路径和目标身份。[擦除](../../../src/context/erasure/history/find.ts)也能定位改名前的材料。

## 已有页面与设备合并

空间合并后，旧书签与跨空间页链先查合并记录，再解开页别名，按目标空间重新核对权限和本次运行的范围。原来的空间编号重新使用后，旧映射失效。收起的页仍能从原链接打开。记忆与事项里的短页链按记录所属空间解释。

分享保存当时选中的内容。生成快照时，正文里的内部路径只留链接文字，不能从快照进入其他页面。会话复盘保留当时引用的路径，判断漏读时也排除它现在对应的页。评测收题按当时的空间和路径记录，只有成功的工具读取才算已读证据。

`omem wiki links <空间>` 对当前共享页面预检，排除日志、收起页、仅私下和擦除中的页面。`--page` 可重复。转换前对照文件、索引、所有目标用户、原件编号、入口与行段。预检结果里 `file` 表示文件和索引不一致，`page` 对应页链，`source` 对应材料，`anchor` 表示已存证据和本次解析不符。只有重新检查的结果与 `--apply <修订>` 一致时才写入。保留不能确定的旧引用，不重新确认过期材料。

默认一起检查旧写法和已迁出的材料路径。加 `--moved-only` 只更新后一类，应用时也要带上这个选项。核对时用原地址绑定的编号匹配 `page_cites`，在目标空间生成可读路径。同名时使用原件的短后缀。保留旧地址的绑定，原有 `page_cites` 和 `cite_anchors` 不变。

[设备合并](../../../src/kernel/peers/pull-data.ts)把绑定的原件和条目换成本机对应的编号，合并聊天时同时换算正文行号。同一地址已绑定不同原件时停止合并。加密暂存里超过页面索引上限的文件仍按原流传输。[冻结库](../../../src/loops/improve/worlds/tables.ts)只带冻结范围里的地址绑定。

## 离线交付

[导出](../../../src/context/wiki/pages/export.ts)先固定接收者和范围。`--dry-run --json` 报告正文行号和原因，不写文件。正式导出检查目标目录为空或不存在，与知识库互不包含。单空间保留页目录，多空间放进各自的 `<空间>/wiki/`。`omem-export.json` 列出交付的页面、材料和已转换链接。

随包目标都按最终位置写成相对路径。`--include-sources` 才带可以离线复制且版本可核实的材料和口径。默认只链接仓库根下内容匹配的本地原件。共享条目、需在线授权的内容、临时明细、画像和工作线不随包。缺失或未带出的引用标为“引用未随包”，不附受限目标的路径。导出后要自行保管，后续撤权无法收回离线副本。

## 回归与后续实验

用 [路径测试](../../../test/context/wiki/pages/paths.test.ts)、[目录测试](../../../test/context/wiki/pages/navigation.test.ts)、[导出测试](../../../test/context/wiki/pages/export.test.ts)、[锚点测试](../../../test/context/sources/citations/address-anchors.test.ts) 和浏览器回归核对。旧库分批处理，先预检，保留回退点和歧义清单。

跨站点公开链接前缀和目录自动摘要仍属备选。文件里不接受临时简写替代证据地址。

### 怎样判断是否调整默认展示

1. **先冻结**同一批页面、路径、权限、问法和独立核对的预期。覆盖明确路径、业务口语、只说症状、同名异义、旧版本、跨空间和无权几类。沿用[知识评测](knowledge-evaluation.md)，不从原会话已点开的结果倒推答案。
2. **一次只改一项**。相同检索候选下对比完整行、短摘要、路径加标题、按需展开四种展示。完整表名、字段名和报错原文可直接检索。需要实跑的部分另行安排。
3. **分别计量**。底层检索看预期页与行段召回、首次命中、nDCG@10。导航看是否实际打开对的证据、补读次数、失败率、整轮输入和等待时间。召回相同但打开错误也算失败。生成目录摘要的增量成本单独算。
4. **硬条件**。重名不串空间，错链、越权和锚点错位均为零。关键问题不能丢失预期依据。只有实际阅读成本下降且证据命中保持，才考虑调整默认展示。证据不足时保留现有行为。
5. **回退**。目录可切回详细摘要。导出只生成新目录。批量修改正文前先验证索引重建、断链检查和回滚。
