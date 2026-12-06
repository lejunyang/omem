# PostgreSQL SQL 预编译实测

## 第五轮：动态编译和写契约收敛（2026-12-06）

离线翻译补多种子/多边递归、递归节点预算、布尔 COALESCE、整数真值、JSON 数值算术和 IS NOT 标量子查询。CAST AS INTEGER 按 SQLite 64 位范围使用 bigint。`src/agents/progress.ts` 的候选查询改为分层投影，原参数次序、输出字段与 SQLite 结果相同。引用合并的 source_notes 更新另将 CASE WHEN 数字参数改为显式 <> 0，0/1 SQLite等价测试通过。

儒略日翻译已按SQLite的毫秒整数→double计算顺序修正，耗时120/240/360秒和小数毫秒严格比值相同。检查器的psql管道改用UTF-8流解码，避免中文标题跨Buffer边界损坏；30万字节多字节文本和递归批量插入有真实回归。

第三轮 38 条动态缺口按原分类复验。递归 3 条与 LIMIT 4 种展开来自监督/进度树；新增模块的 50 条失败 SQL 全部重新 PREPARE 通过。UPDATE OR IGNORE 的 22 表逐表读取最终唯一键、NOT NULL、CHECK 和条件唯一索引，22/22 通过；外键错误继续失败。

| 原缺口 | 条数 | 当前处理与证据 |
| --- | ---: | --- |
| UPDATE OR IGNORE | 22 | `src/core/sql-dialect/update-ignore.ts` 单列参数重定向；条件索引按谓词判定，保留冲突行。22 表逐条 PREPARE 通过，唯一/条件唯一/NULL/CHECK/外键双库夹具通过 |
| 类型不匹配 | 5 | 数值 COALESCE 对布尔转整数；JSON 两个数值相加改走 json_numeric；标量子查询和 CASE 不按布尔处理。新增模块原失败 SQL 全部复编译通过 |
| 递归项 LIMIT | 4 | `recursive.ts` 把预算放进物化 CTE 入口，递归保留索引查边；环、重复边、预算 3/9 双库回归通过 |
| 多个递归项 | 3 | 种子分组，递归引用一次，经 LATERAL 查询各边，UNION 去重；三种监督投影复编译通过 |
| 整数条件 | 2 | 常量逻辑组合和 json_valid 明确非零比较，保护 BETWEEN 和比较 RHS；真实 PG 夹具通过 |
| 别名引用 | 1 | `src/agents/progress.ts:360` 分层投影。`test/sql-source-equivalence.test.ts` 改前/改后同数据、顺序与字段相同 |
| IS NOT 子查询 | 1 | IS DISTINCT FROM，NULL 与无前行边界由 `test/sql-pg-round5.test.ts` 复验 |

| 引用重定向表 | 编译状态 |
| --- | --- |
| page_cites | 通过 |
| lark_messages | 通过 |
| source_locations | 通过 |
| source_moves | 通过 |
| digest_done | 通过 |
| lark_meetings | 通过 |
| wiki_nodes | 通过 |
| source_cites | 通过 |
| source_viewers | 通过 |
| lark_message_lines | 通过 |
| source_access | 通过 |
| lark_doc_subscriptions | 通过 |
| archive_recheck | 通过 |
| archive_evidence | 通过 |
| wiki_coverage_tries | 通过 |
| decision_sweeps | 通过 |
| item_follow_cursors | 通过 |
| long_tasks | 通过 |
| lark_kb_pending | 通过 |
| source_findings | 通过 |
| chat_reads | 通过 |
| work_record_changes | 通过 |

最终全量预编译：5,610 点，4,552 通过（占位符 2,485、翻译 1,027、语义提醒 1,040），PG 错误 0、翻译拒绝 0；690 个结构对象安装成功。历史迁移 271、脚本 2、范围外 594、SQLite 专用 191 单列。

最终六组258段，写DML一致5,747、已知不影响132、不同83、PG错误0；83次均为片段生成id差异。终态读不同与PG错误均0，类型表示仍单列。按表传播范围内33,781调用，相对旧整段规则恢复6,317次。

完整写差异的逐条判定和新旧计数见 `sql-pg-diff-report.md`。写契约见 `external-services.md`；触发器和检索方案见 `sql-triggers-fts-plan.md`。


## 第四轮：输出列与扩大读写差分（2026-12-06）

`node scripts/sql-pg-check.ts --json <系统临时结果>` 对完整静态清单实测 PostgreSQL 16.16。5,602 个执行点中编译通过 4,544：只换占位符 2,482、翻译规则 1,026、语义复核 1,036；翻译拒绝 0，PG 错误 0。运行脚本 2、历史迁移 271、范围外 594、SQLite 专用 191，结构对象仍为 690 个。

与第三轮相比，执行点增加 15，来自输出列解析器的 SQL 文本和规则说明；业务执行入口没有新增。星号展开和输出别名补引号使部分原“只换占位符”进入“翻译规则”类，语义提醒数仍为 1,036。SQLite 写法基线中 returning 和 indexed by 各增加 1，均为解析器关键词清单，已更新基线。

限定关键字列（例如 k.key）的短名修复使 21 个执行点从翻译规则归回只换占位符，总通过数不变。无偏移日期在兼容边界固定 UTC，非法日期返回 NULL；JSON 负数比较补齐完整数值原子。JSON 回放包装现在保留驼峰字段。完整检查用时 14.4 秒。

五批同数据读写实测见 [差分报告](sql-pg-diff-report.md)。三类列形状和第三轮三处 JSON 值差异全部归零；动态递归/类型缺口、序列/替换写和失败事务差异继续保留。下面的 466/577 覆盖和 38 条编译缺口是第三轮原录制口径，第四轮没有重算该整份历史录制；规则覆盖与写差分另按不同 SQL 统计。

写差分的 INSERT 标记已统一使用外层操作类型，WITH/递归 CTE 和注释开头的 run INSERT 都比较返回 rowid。新增双库回归覆盖仅 rowid 不同的调用归为 different；定点复验结果见差分报告，五批历史数字保持原实测口径。2026-12-06 完整预编译复验仍为 5,602 点、4,544 通过、1,036 语义提醒，拒绝和 PG 错误均为 0，用时 14.3 秒。

## 第三轮历史实测（2026-12-06）

检查日期：2026-12-05（UTC）；PostgreSQL 16.16。用时 27.1 秒。普通 DML 在新建临时实例中 PREPARE；运行脚本在隔离 schema 真正执行并清理。服务仍只跑 SQLite。

第三轮共 5587 个清单执行点。通过 4529 个，其中 1036 个需要语义复核。“通过”只表示 PostgreSQL 能分析类型和名字。

## 第二轮与第三轮对照

| 项目 | 第二轮 | 第三轮合并实测 |
| --- | ---: | ---: |
| 清单执行点 | 5,580 | 5,587 |
| 静态 / 动态 | 4,952 / 628 | 4,955 / 632 |
| 静态编译通过 | 4,525 | 4,529 |
| 其中语义待复核 | 1,035 | 1,036 |
| 静态 PG 报错 | 1 | 0 |
| 非 SQLite 专用动态覆盖 | 202/573（35.3%） | 466/577（80.8%） |
| 录制新增 SQL 范围内编译通过 | 302/322（93.8%） | 1,067/1,105（96.6%） |
| 录制新增 SQL 编译报错 | 20 | 38 |
| 同数据范围内不同读 SQL | 未执行 | 98 |
| 同数据实际回放调用 | 未执行 | 1,378 |

源 SQL 两处改动：`wiki/miss-leads.ts` 分组增加空间和用户；`items/places.ts` 聚合 via，明确 item 优先。后者将旧任意代表收敛为固定优先级，SQLite 同数据等价与边界见 external-services.md。函数、整数谓词和 typeof 的编译收尾有真实 PG 回归。

新增录制失败来自扩大测试范围，逐类处理见下表。合并前的三个旧 itemRuns 完整 SQL 已被当前实现替换，旧语句只留历史检查结果；当前函数通过直接调用补录，不再用旧记录计当前错误。其余未改源码的录制继续合并使用。覆盖扩测六批与合并补录测试合计 29.0 分钟，每批 --maxWorkers=2。

同数据回放：相同 790、类型表示不同 28、不同 560、PG 错误 0；另有范围外 58。不同中返回列形状 557 次、JSON 实际值 3 次；规则覆盖与例子见 [差分报告](sql-pg-diff-report.md)。

## 第三轮总表

| 类别 | 执行点 | 文件数 |
| --- | ---: | ---: |
| 通过：只换占位符 | 3258 | 436 |
| 通过：翻译规则 | 235 | 142 |
| 通过：语义需复核 | 1036 | 317 |
| 运行脚本实执行 | 2 | 1 |
| 历史迁移（基线替代） | 271 | 2 |
| 翻译层拒绝 | 0 | 0 |
| PostgreSQL 报错 | 0 | 0 |
| 本轮范围外 | 594 | 201 |
| SQLite 专用（单独计数） | 191 | 11 |

## 第一轮到第三轮的静态检查对照

第一轮是 2026-12-05 UTC 的 5,442 个执行点。本分支改前清单已是 5,536 个，原检查器实测 PG 报错 375（DDL/事务 206、歧义 50，类型仍为 73）。清单新增来自合并后的源码；第三轮清单增加 7 个来源/入口位置，业务查询没有新增。

| 分类 | 第一轮 | 当前静态清单 | 当前去处 |
| --- | ---: | ---: | --- |
| type-mismatch | 73 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| ambiguity | 48 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| unsupported-preparation | 198 | 0 | 历史迁移由基线替代，运行脚本另实执行 |
| incomplete-sql | 26 | 0 | 26 个片段进入录制检查 |
| missing-column | 4 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| missing-table | 6 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| grouping | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| distinct-order | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| quoted-alias | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| recursive-cte | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| reserved-identifier | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| update-conflict-mode | 1 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| join-without-condition | 2 | 0 | 规则或 SQLite 等价源 SQL 已处理 |
| missing-function（第二轮新暴露） | 0 | 0 | 查询形状函数已有真实 SQL 兼容实现，应用与 PG 实执行对照 |
| 翻译拒绝 | 25 | 0 | JSON 路径 8、时间 2、REPLACE 1 已补；SQLite DDL 11 与管理 3 单列历史/专用操作 |
| 编译通过 | 4265 | 4529 | 含语义待复核：899 → 1036 |
| 历史迁移 | 未单列 | 271 | 含动态历史初始化，FTS 与触发器定义仍交后续步骤 |
| 运行脚本实执行 | 未单列 | 2 | 不计为 DML 编译通过 |

## 动态语句录制覆盖

非 SQLite 专用动态执行点 577（含历史初始化 23）；出现过完整 SQL 的 466，覆盖率 80.8%。调用位置或入口确认 448，同文件骨架估计 18。SQLite 专用动态点 55 单列。

静态片段 26 个，已对应完整录制 SQL 23 个。未覆盖点全部列在 [待补清单](sql-pg-uncovered.md)。

录制比静态清单新增 1883 条不同 SQL；范围内 1105，通过 1067（96.6%）。仅从测试夹具调用、没有应用调用位置的 830 条不混入应用 SQL 检查。

| 录制新增 SQL 分类 | 条数 |
| --- | ---: |
| 通过：只换占位符 | 446 |
| 通过：翻译规则 | 26 |
| 通过：语义需复核 | 595 |
| 运行脚本实执行 | 0 |
| 历史迁移（基线替代） | 0 |
| 翻译层拒绝 | 0 |
| PostgreSQL 报错 | 38 |
| 本轮范围外 | 11 |
| SQLite 专用（单独计数） | 767 |

定位先用直接 SQL 调用的文件和行，再用同文件的 SQL 骨架。入口只确认 db.ts 自己的对应包装函数。骨架估计会合并同文件的相同生成器；完全未知模板只按直接位置确认；转发/对象定义只在祖先调用栈里且没有可匹配骨架时，计为未覆盖。记录的是入口收到的 SQL，不含绑定值，也不代表所有参数组合都执行成功。

| 新增 SQL 仍失败的执行位置 | 原因 | 去处 |
| --- | --- | --- |
| src/agents/progress-runs.ts:53（录制 #76） | unsupported-feature | 数据库功能不同；在能力边界提供适配或改源语句 |
| src/agents/progress.ts:360（录制 #77） | integer-predicate | 整数标志在条件边界显式比较非零；先补该生成语句的 SQLite 等价回归 |
| src/agents/progress-runs.ts:53（录制 #85） | unsupported-feature | 数据库功能不同；在能力边界提供适配或改源语句 |
| src/agents/progress-runs.ts:53（录制 #105） | unsupported-feature | 数据库功能不同；在能力边界提供适配或改源语句 |
| src/agents/progress.ts:360（录制 #106） | missing-column | SELECT 别名在 WHERE/HAVING 中不可见的改源语句，用子查询或复用表达式；历史列先核对结构版本 |
| src/agents/progress-runs.ts:53（录制 #110） | unsupported-feature | 数据库功能不同；在能力边界提供适配或改源语句 |
| src/agents/supervisor.ts:184（录制 #255） | recursive-cte | 改源语句：把多个递归 UNION 分支收成一个递归项，保持去重和终止条件；之后核对 SQLite 的 + 去亲和性写法 |
| src/agents/supervisor.ts:170（录制 #256） | recursive-cte | 改源语句：把多个递归 UNION 分支收成一个递归项，保持去重和终止条件；之后核对 SQLite 的 + 去亲和性写法 |
| src/agents/supervisor.ts:161（录制 #257） | recursive-cte | 改源语句：把多个递归 UNION 分支收成一个递归项，保持去重和终止条件；之后核对 SQLite 的 + 去亲和性写法 |
| src/data/omem-usage.ts:74（录制 #1049） | integer-predicate | 整数标志在条件边界显式比较非零；先补该生成语句的 SQLite 等价回归 |
| src/data/http.ts:54（录制 #1058） | type-mismatch | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| src/sources/duplicates.ts:123（录制 #1430） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1432） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1434） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1436） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1438） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1440） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1442） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1444） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1446） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1448） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1450） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1452） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1454） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1455） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1457） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1459） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1461） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1463） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1465） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1466） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1468） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/sources/duplicates.ts:123（录制 #1470） | update-conflict-mode | 改源语句：UPDATE OR IGNORE 的逐行约束忽略没有固定映射，需明确冲突合并和删除语义 |
| src/agents/quiet-followup.ts:52（录制 #1661） | type-mismatch | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| src/agents/profile-jobs.ts:76（录制 #1672） | type-mismatch | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| src/data/http.ts:54（录制 #1730） | type-mismatch | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |
| src/flows/blocker-facts.ts:26（录制 #1816） | syntax | 补词法规则处理固定语法；历史 DDL、SQL 片段及 UPDATE/DELETE 扩展需改源写法或正式迁移 |
| src/core/run-trigger.ts:109（录制 #1865） | type-mismatch | 先定列类型与参数类型；JSON 数值和布尔算术按用途改源语句，避免全局隐式转换 |

“只换占位符”语法候选当前 3471 条（旧清单 3,312 条）；排除 SQLite 专用与历史迁移后 3387 条，实际编译通过 3387 条（100.0%），其中 126 条带语义提醒。

原“77.4% 可自动翻译”估计为 4,171 / 5,387。本次全部编译通过为 4529 / 5587（81.1%）；限定本轮可检查静态 DML 后为 4529 / 4529。历史迁移、运行脚本和静态片段单列，编译率仍不等同于语义兼容率。

同原固定映射筛选口径（静态 DML，排除 rowid、JSON 展开、FTS 和其他可疑方言）：当前候选 4339，本轮范围内 4239，编译通过 4239，失败 0。不带现有语义提醒的全部通过语句共 3493；提醒按规则保守标记，接入前仍需差分回归。

## 扩大录制后新暴露的编译缺口

| 原因 | 条数 | 处理办法 |
| --- | ---: | --- |
| integer-predicate | 2 | SELECT 布尔组合与 CASE WHEN 的整数条件补边界转换；包括 JSON validity 的 0/1 返回。 |
| missing-column | 1 | 进度 SELECT 里对 board 别名的后续引用，改为分层投影或重复表达式，并保留输出字段名。 |
| recursive-cte | 3 | 监督查询合并多个递归分支，种子和递归项分开；用环与重复关系验证 UNION 去重和结果范围。 |
| syntax | 1 | 阶段信号的 IS NOT 标量子查询，改译为 IS DISTINCT FROM；补两边 NULL、无前一条和相同值的回归。 |
| type-mismatch | 5 | JSON 真值、布尔 COALESCE 和数字/文本 COALESCE 按字段契约分别兼容；不添加全局隐式转换。 |
| unsupported-feature | 4 | SQLite 递归项 LIMIT 控制遍历上限；采用有索引和节点预算的遍历接口，保留中间遍历上限。 |
| update-conflict-mode | 22 | 动态 UPDATE OR IGNORE 覆盖 22 张引用表；按各表唯一键、CHECK/NOT NULL 和外键契约处理冲突，保留冲突行，补逐表写后差分。 |

这 38 条是编译失败，和差分中的 560 次结果不同分别计数。尚需逐条修复后复验；一个失败可能遮住后续类型或聚合问题。

## 只换占位符候选的失败

| 原因 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |

动态执行点总数 632；其中 SQLite 专用 55，其余 577。静态 SQL 片段与动态完整语句可以同属一条执行链，清单不把它们去重。

SQL 片段例子：src/agents/session-cleanup.ts 的 update 把传入的 SET 片段拼入完整 UPDATE；清单同时列出静态片段和动态执行入口。第一轮把这些片段归为 incomplete-sql；第二轮转到录制的完整语句检查，覆盖与未覆盖数见上表。


## 通过：只换占位符

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| placeholders | 3258 | 436 | 保留此范围和参数映射 |


- placeholders：`src/agents/accounts.ts:226`（#0）：`select value from kv where key = ?`。

- placeholders：`src/agents/accounts.ts:317`（#2）：`select value from kv where key = ?`。

## 通过：翻译规则

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| conflict-qualify | 5 | 4 | 保留此范围和参数映射 |
| indexed-by | 21 | 8 | 保留此范围和参数映射 |
| is-parameter | 4 | 4 | 保留此范围和参数映射 |
| limit-negative | 2 | 2 | 保留此范围和参数映射 |
| on-conflict | 204 | 131 | 保留此范围和参数映射 |
| parameter-null | 4 | 3 | 保留此范围和参数映射 |


- conflict-qualify：`src/agents/cloud-tools.ts:219`（#177）：`insert into cloud_tool_usage(run_id,calls,errors,last_error,at) values(?,0,1,?,?)     on conflict(run_id) do update set errors=errors+1,last_error=excluded.last_error,at=excluded.at`。

- conflict-qualify：`src/agents/cloud-tools.ts:247`（#178）：`insert into cloud_tool_usage(run_id,calls,at) values(?,1,?) on conflict(run_id)     do update set calls=calls+1,at=excluded.at`。

- indexed-by：`src/agents/credentials.ts:660`（#471）：`select * from credential_holds indexed by credential_check_due where check_day<? order by check_day limit 32`。

- indexed-by：`src/agents/outcome-review.ts:85`（#724）：`select run_id, at, chat_id, conversation_id, sweep_tries from reply_outcomes indexed by reply_outcomes_unswept where swept_at is null and at >= ? and at <= ? order by at`。

- is-parameter：`src/agents/code-ci.ts:145`（#231）：`select lineage from ci_watches where root_run_id is ? and repo = ? and branch = ? order by created_at desc limit 1`。

- is-parameter：`src/agents/review-sync.ts:145`（#1129）：`update review_findings set external=? where id=? and external is ?`。

- limit-negative：`src/agents/retry.ts:113`（#1093）：`select data from run_events where run_id = ? and type = 'tool-write' order by seq limit -1 offset ?`。

- limit-negative：`src/evals/cases.ts:656`（#3323）：`select id from eval_cases where added_by = 'assistant' and status in ('active', 'stale') and pinned = 0 and reference = '' and rubric = '[]'       order by created_at desc limit -1 offset ?`。

- on-conflict：`src/agents/accounts.ts:230`（#1）：`insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value`。

- on-conflict：`src/agents/accounts.ts:318`（#3）：`insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value`。

- parameter-null：`src/agents/outcome-review.ts:260`（#740）：`select at from reply_outcomes where (conversation_id = ? or (? is null and chat_id = ?)) and at > ? order by at limit 1`。

- parameter-null：`src/flows/follow-evidence.ts:44`（#3457）：`select stage_id,refs from item_stage_log     where item_id=? and event='reopen' and at>=? and (? is null or stage_id=?) order by at`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 通过：语义需复核

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| boolean-arithmetic | 19 | 15 | 保持 NULL 传播；表达式类型和聚合空集需回归 |
| char | 7 | 7 | Unicode 编码范围和非法码点需回归 |
| coalesce-types | 252 | 136 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |
| concat | 38 | 34 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| cross-join-on | 3 | 3 | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| date | 1 | 1 | UTC、精度、非法日期及数字时间输入要回归 |
| datetime | 7 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| division | 5 | 5 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| glob | 16 | 15 | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| insert-ignore | 49 | 36 | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | 29 | 22 | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| instr | 25 | 22 | 首版只支持 text；BLOB 和动态数字转换需回归 |
| is-value | 9 | 6 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| json | 29 | 24 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json-arrow | 3 | 1 | text 转 jsonb，JSON 标量的动态类型和路径要回归 |
| json-each-number | 1 | 1 | 该上下文的 JSON 数组须只含整数标识 |
| json-numeric | 45 | 33 | 数值上下文要求 JSON 数字/布尔；字符串与混合类型须差分回归 |
| json-numeric-is | 7 | 5 | JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字 |
| json-parameter | 45 | 23 | 执行通道须对标记参数 JSON.stringify，保留字符串、数字与 null 类型 |
| json_array | 3 | 3 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_array_length | 3 | 3 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_each | 176 | 93 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_extract | 509 | 216 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_group_array | 5 | 5 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_insert | 3 | 2 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_object | 3 | 3 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_patch | 9 | 8 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_remove | 10 | 8 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_set | 74 | 41 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_type | 13 | 12 | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| julianday | 3 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| miss_knowledge_query | 1 | 1 | Unicode 查询形状规则与应用函数逐项比较 |
| rowid | 73 | 43 | 现有游标需迁入原 rowid；删除重插与整数主键别名要回归 |
| scalar-minmax | 13 | 10 | 共同类型、排序规则及重复求值的表达式需回归 |
| sqlite-catalogue | 3 | 3 | 不含 FTS 影子表及 SQLite 内部表；运行时元数据范围需回归 |
| strftime | 3 | 3 | UTC、精度、非法日期及数字时间输入要回归 |
| unary-plus | 1 | 1 | PostgreSQL 无运行时类型亲和性，混合类型比较需回归 |
| unixepoch | 2 | 2 | UTC、精度、非法日期及数字时间输入要回归 |


- boolean-arithmetic：`src/agents/board-lark-read.ts:47`（#156）：`select space_id, max(uri=?) current from sources     where (uri=? or uri glob ?) and kind='chat' and deleted_at is null group by space_id`。

- boolean-arithmetic：`src/agents/replay-skills.ts:32`（#965）：`select coalesce(sum(effect = 'helped'), 0) wins, coalesce(sum(effect = 'hurt'), 0) losses,       coalesce(max(effect = 'adopt'), 0) adopted from replay_effects where target_kind = 'skill' and target_i`。

- char：`src/agents/jobs.ts:1500`（#661）：`select uri, length(text) - length(replace(text, char(10), '')) + 1 lines from sources where space_id = ? and deleted_at is null order by uri`。

- char：`src/agents/meeting-outcomes.ts:93`（#714）：`select length(text) - length(replace(text, char(10), '')) + 1 n from sources where id = ? and deleted_at is null`。

- coalesce-types：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- coalesce-types：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- concat：`src/agents/command-learning.ts:283`（#405）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200`。

- concat：`src/agents/command-learning.ts:342`（#409）：`select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? \|\| ':' and disabled=0     and covered_at is null and proposal_id is null order by confirmed_at`。

- cross-join-on：`src/agents/progress.ts:114`（#915）：`select distinct e.run_id, json_extract(e.data,'$.text') text     from json_each(?) rounds cross join run_events e indexed by progress_code_takeovers on e.run_id=rounds.value     where e.type='status' `。

- cross-join-on：`src/core/message-origins.ts:105`（#2897）：`select count(*) n, max(m.created_at) at from json_each(?) i cross join messages m on m.id=i.value       where m.conversation_id=? and m.role='user'`。

- date：`src/search/asks-backfill.ts:23`（#4498）：`with candidates as (     select 'page:'\|\|p.id target, p.space_id spaceId, p.title, p.updated_at updatedAt,       coalesce((select sum(n) from page_reads where space_id=p.space_id and slug=p.slug and d`。

- datetime：`src/channels/lark-actions.ts:447`（#1838）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- datetime：`src/channels/lark-actions.ts:471`（#1840）：`update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?`。

- division：`src/channels/listen.ts:353`（#2396）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- division：`src/flows/blocker-facts.ts:107`（#3361）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- glob：`src/agents/accounts.ts:1000`（#5）：`select key,value from kv where key glob ?`。

- glob：`src/agents/board-lark-read.ts:47`（#156）：`select space_id, max(uri=?) current from sources     where (uri=? or uri glob ?) and kind='chat' and deleted_at is null group by space_id`。

- insert-ignore：`src/agents/attachments.ts:32`（#115）：`insert or ignore into stored_file_uploads(name,user_id) values(?,?)`。

- insert-ignore：`src/agents/inbox.ts:385`（#596）：`insert or ignore into kv(key,value) values(?,?)`。

- insert-replace：`src/agents/agent-skills.ts:690`（#11）：`insert or replace into kv(key, value) values(?, ?)`。

- insert-replace：`src/agents/cloud-probe.ts:91`（#167）：`insert or replace into kv(key,value) values(?,?)`。

- instr：`src/agents/behavior-changes.ts:134`（#135）：`select 1 from messages where id=? and conversation_id=? and role='user' and instr(text, ?) > 0     and json_extract(meta,'$.speaker') is null and json_extract(meta,'$.asker') is null and json_extract(`。

- instr：`src/agents/own-run.ts:162`（#781）：`select id,name from rules indexed by rules_full_access       where instr(json(actions), '"fullAccess":true') > 0 order by id`。

- is-value：`src/agents/code-chain.ts:557`（#223）：`select id, question, options from asks where status = 'pending' and created_at >= ? and json_extract(context, '$.notificationOnly') is not 1 and json_extract(context, '$.handler') is not null and (run`。

- is-value：`src/agents/code-chain.ts:560`（#224）：`select id, question, options from asks where status='pending' and kind='question' and user_id=?     and json_extract(context,'$.notificationOnly') is not 1 and coalesce(json_extract(context,'$.handler`。

- json：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json-arrow：`src/core/message-origins.ts:67`（#2893）：`select meta -> '$.watchMaterialSpaces' saved from messages where id=?`。

- json-arrow：`src/core/message-origins.ts:78`（#2895）：`select coalesce(r.input ->> '$.messageIds[0]', r.input ->> '$.messageId') anchor     from runs r join conversations c on c.id=(r.input ->> '$.conversationId')     where r.id=? and r.kind='ask' and c.c`。

- json-each-number：`src/agents/review-sync.ts:123`（#1127）：`select f.* from review_findings f join reviews r on r.id=f.review_id     where r.code_run_id=? and f.id in (select value from json_each(?)) order by f.id`。

- json-numeric：`src/agents/asks.ts:338`（#80）：`select * from asks where run_id = ? and (kind = 'suggestion' or json_extract(context, '$.afterReply') = 1) and status = 'pending' and shown_at is null order by created_at`。

- json-numeric：`src/agents/behavior-changes.ts:622`（#145）：`delete from notifications where id=? and json_extract(context,'$.held')=1`。

- json-numeric-is：`src/agents/code-chain.ts:557`（#223）：`select id, question, options from asks where status = 'pending' and created_at >= ? and json_extract(context, '$.notificationOnly') is not 1 and json_extract(context, '$.handler') is not null and (run`。

- json-numeric-is：`src/agents/code-chain.ts:560`（#224）：`select id, question, options from asks where status='pending' and kind='question' and user_id=?     and json_extract(context,'$.notificationOnly') is not 1 and coalesce(json_extract(context,'$.handler`。

- json-parameter：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json-parameter：`src/agents/asks.ts:405`（#89）：`update asks set status = 'cancelled', answered_at = ?, context = json_set(coalesce(context, '{}'), '$.lapsed', ?, '$.lapsedAs', ?) where id = ? and status = 'pending'`。

- json_array：`src/agents/sessions.ts:297`（#1296）：`select 1 from runs r join json_each(coalesce(json_extract(r.input,'$.messageIds'),json_array(json_extract(r.input,'$.messageId')))) j       join messages u on u.id=j.value where r.id=? and u.conversat`。

- json_array：`src/core/message-origins.ts:89`（#2896）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array_length：`src/core/message-origins.ts:89`（#2896）：`select c.id conversation, c.space_id space, w.space_id watchSpace,             (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,             coalesce(json_`。

- json_array_length：`src/flows/engine.ts:1523`（#3444）：`select id from runs where id in (select value from json_each(?)) and json_array_length(json_extract(input,'$.items')) > 1`。

- json_each：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_each：`src/agents/artifacts.ts:143`（#34）：`select id, entry, sha from run_artifacts where sha in (     select sha from run_artifacts where sha in (select sha from run_artifacts where id in (select value from json_each(?)))     group by sha hav`。

- json_extract：`src/agents/agent-work.ts:115`（#14）：`select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?`。

- json_extract：`src/agents/agent-work.ts:228`（#15）：`select output from runs where json_extract(output,'$.agentWork.workConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1`。

- json_group_array：`src/agents/turn-focus.ts:22`（#1503）：`with recursive series(metric_id,dims) as (     select value, (select min(dims) from metric_points where metric_id=keys.value) from json_each(?) keys     union all select metric_id, (select min(p.dims)`。

- json_group_array：`src/core/shares.ts:318`（#3147）：`select *, (select json_group_array(json_extract(j.value, '$.label')) from json_each(shares.items) j) labels from shares where user_id = ? order by created_at desc limit ?`。

- json_insert：`src/agents/long-tasks.ts:231`（#700）：`update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?`。

- json_insert：`src/agents/long-tasks.ts:288`（#705）：`update long_tasks set notes=json_insert(notes,'$[#]',json(?)), updated_at=?,       status=case when ?='done' then 'done' else status end where id=?`。

- json_object：`src/agents/long-tasks.ts:231`（#700）：`update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?`。

- json_object：`src/core/notify.ts:603`（#2937）：`update notifications set context = json_set(coalesce(context, '{}'), '$.pushed', json_object('channel', ?, 'at', ?, 'messageId', ?)) where id = ?`。

- json_patch：`src/agents/asks.ts:439`（#96）：`update asks set context=json_patch(context,json(?)) where id=?`。

- json_patch：`src/agents/auto-follow.ts:46`（#118）：`update long_tasks set state=json_patch(state,?) where id=?`。

- json_remove：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json_remove：`src/agents/asks.ts:221`（#72）：`update asks set context = json_remove(context, '$.held') where id = ? and status = 'pending' and json_extract(context, '$.held') is not null`。

- json_set：`src/agents/agent-work.ts:64`（#13）：`update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))     where id in (select value from json_each(?))`。

- json_set：`src/agents/asks.ts:138`（#67）：`update asks set context = json_remove(json_set(coalesce(context,'{}'), '$.sentAt', ?), '$.deferredUntil') where id = ?`。

- json_type：`src/agents/ai-policy.ts:210`（#27）：`select r.kind,     json_extract(e.data,'$.choice.class') classId,     json_extract(e.data,'$.choice.ai') pick,     coalesce(json_extract(e.data,'$.choice.picked'),json_extract(e.data,'$.choice.current`。

- json_type：`src/agents/behavior-changes.ts:551`（#139）：`select json_extract(context, ?) text, json_type(context, ?) had from asks where id = ?`。

- julianday：`src/agents/drift.ts:12`（#510）：`select (julianday(json_extract(origin,'$.finishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000 ms     from code_tasks where work_id=? and state='done' and id!=? and (julianday(json_ext`。

- julianday：`src/agents/replay.ts:208`（#982）：`select (julianday(finished_at) - julianday(started_at)) * 86400000 ms from runs where kind = ? and status = 'done' and started_at is not null and finished_at > ?`。

- miss_knowledge_query：`src/wiki/miss-leads.ts:64`（#5486）：`with     recent as materialized (select s.*, r.space_id from search_log s indexed by search_log_at join runs r on r.id=s.run_id       join spaces p on p.id=r.space_id where s.at>=:recent and s.at<:at `。

- rowid：`src/agents/code-auto-follow.ts:59`（#185）：`select coalesce(json_extract(c.input,'$.continueFrom'),c.id) id       from runs r join runs c on c.id=case r.kind when 'code' then r.id when 'review' then json_extract(r.input,'$.codeRunId')         w`。

- rowid：`src/agents/code-auto-follow.ts:82`（#187）：`select text from messages where conversation_id=? and role='user'         and json_extract(meta,'$.agentWork')=1 order by rowid limit 1`。

- scalar-minmax：`src/agents/outcome-review.ts:432`（#761）：`update reply_tasks set title = ?, type_id = ?, topics = ?, outcome = ?, note = ?, last_at = max(last_at, ?), "by" = ?, run_id = ?, updated_at = ? where id = ?`。

- scalar-minmax：`src/agents/reply-outcomes.ts:107`（#1041）：`insert into reply_outcomes(run_id, at, channel, chat_id, conversation_id, message_id, due_at) values(?,?,?,?,?,?,?)      on conflict(run_id) do update set at = max(at, excluded.at), due_at = max(due_a`。

- sqlite-catalogue：`src/core/spaces.ts:278`（#3178）：`select name from sqlite_master where type = 'table'`。

- sqlite-catalogue：`src/sources/duplicates.ts:78`（#4978）：`select m.name from sqlite_master m join pragma_table_info(m.name) p on p.name = 'source_id' where m.type = 'table'`。

- strftime：`src/channels/listen.ts:353`（#2396）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- strftime：`src/flows/blocker-facts.ts:107`（#3361）：`with scoped as (select *, (sender_id in (select value from json_each(?)) or (?='owner' and sender_kind='owner'       and not exists(select 1 from identities i where i.channel like 'lark%' and i.extern`。

- unary-plus：`src/agents/front-desk.ts:100`（#543）：`with recursive tree(id) as (     values(?) union select r.id from tree join runs r       on r.parent_id=tree.id or json_extract(r.input,'$.continueFrom')=+tree.id   ) select status from tree join runs`。

- unixepoch：`src/channels/listen.ts:353`（#2396）：`update situation_instances set quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',       coalesce((select create_ms/1000.0 from lark_messages where chat_id=situation_instance`。

- unixepoch：`src/situations/chat.ts:92`（#4703）：`update situation_instances set chat_id=?,quiet_until=case when ? is null then null else strftime('%Y-%m-%dT%H:%M:%fZ',     coalesce((select create_ms/1000.0 from lark_messages where chat_id=? and send`。

同一句可含多个规则/原因，分列条数不相加。逐条结果用 --json 导出。

## 运行脚本实执行

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 运行脚本实执行 | 2 | 1 | 在隔离 schema 执行并清理；接入时走脚本执行入口 |


- 运行脚本实执行：`src/core/db.ts:3264`（#2742）：`commit`。

- 运行脚本实执行：`src/core/db.ts:3268`（#2743）：`rollback`。

## 历史迁移（基线替代）

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 历史迁移 | 271 | 2 | 新库安装最终基线，不重放 SQLite 历史迁移；数据种子另按应用初始化契约提供 |


- 历史迁移：`src/core/db.ts:114`（#2473）：`   create table spaces (     id text primary key,     name text not null,     kind text not null default 'topic',      -- personal \| project \| repo \| learning \| topic（界面显示“通用”）     description text no`。

- 历史迁移：`src/core/db.ts:329`（#2474）：`   alter table code_refs add column qualifier text;   alter table code_refs add column bindings text;   alter table code_refs add column to_source_id text;   alter table code_refs add column to_qname `。

## 本轮范围外

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| 全文检索 | 14 | 6 | 后续按运行阶段/能力适配检查 |
| 动态拼接 | 554 | 200 | 后续按运行阶段/能力适配检查 |
| 静态片段待录制 | 26 | 4 | 在录制的完整语句中检查，未覆盖片段列入待补清单 |


- 全文检索：`src/items/requirements.ts:149`（#3993）：`delete from reqs_fts where rowid = ?`。

- 全文检索：`src/items/requirements.ts:155`（#3996）：`insert into reqs_fts(rowid, title, body) values(?,?,?)`。

- 动态拼接：`src/agents/artifacts.ts:186`（#35）：`select coalesce(sum(size), 0) n from run_artifacts where run_id = ? and work_id is null`。

- 动态拼接：`src/agents/artifacts.ts:483`（#45）：`select id from run_artifacts where work_id = ?`。

- 静态片段待录制：`src/agents/session-cleanup.ts:102`（#1254）：`ready = 1`。

- 静态片段待录制：`src/agents/session-cleanup.ts:173`（#1258）：`app_id = ?`。

## SQLite 专用（单独计数）

| 原因 / 规则 | 条数 | 文件数 | 处理办法 |
| --- | ---: | ---: | --- |
| SQLite 文件专用模块 | 190 | 10 | 保留此范围和参数映射 |
| sqlite 专用入口 | 1 | 1 | 保留此范围和参数映射 |


- SQLite 文件专用模块：`src/auth/vault.ts:59`（#1776）：`pragma journal_mode = wal; pragma busy_timeout = 5000;     create table if not exists connections (       id text primary key,       user_id text not null,       provider text not null,       account_`。

- SQLite 文件专用模块：`src/auth/vault.ts:116`（#1777）：`select * from connections where user_id = ? and provider = ?`。

- sqlite 专用入口：`src/items/provider-schema.ts:8`（#3942）：`select 1 from sqlite_master where name='item_provider_links'`。

## 检查结构与第 3 步取舍

- INTEGER→bigint，REAL/FLOAT/DOUBLE→double precision，BLOB→bytea，NUMERIC→numeric，TEXT→text；JSON 文本列保持 text。
- 随机标识默认值使用去横线的 gen_random_uuid：保留 32 位十六进制格式，接受 122 位随机熵；用途是唯一同步标识，不是密钥。
- 主键、NOT NULL、默认值、CHECK 和外键来自最终结构；SQLite 文本主键允许 NULL 与 PostgreSQL 的差别需迁移前审计。
- 普通表隐含 rowid→同名 bigint identity 加唯一索引；INTEGER PRIMARY KEY 的 rowid 读别名由翻译层改写，WITHOUT ROWID 不补列。导入保留原 rowid 并校准 identity 序列。
- 索引使用最终 sqlite_schema 定义，表达式/条件索引和视图走翻译；安装失败逐项保留，绝不补占位视图掩盖缺失。
- FTS5 虚拟表和影子表不建，触发器不装；完整定义列入 deferred.json，交给第 4、5 步。检查也不创建占位表。

读取 233 个表的元数据，其中 FTS 4 个不建表，最终触发器 80 个不安装。正式基线结构对象 690 个，安装成功 690 个。

| 安装问题 | 对象 | 处理办法 |
| --- | --- | --- |

## 规则与兼容函数的选择

| 规则 | 匹配 | 做法 | 语义注意 |
| --- | --- | --- | --- |
| integer-predicate | 条件位置的裸数值常量 | 显式比较非零；保留 NULL | 仅处理确定的数值常量，不推断动态标量类型 |
| typeof | typeof(x) | omem_compat.typeof(x) | 按 PostgreSQL 列类型返回 SQLite 类型名；JSON 标量已变 text 的边界须核对 |
| miss_knowledge_query | miss_knowledge_query(x) | omem_compat.miss_knowledge_query(x) | Unicode 查询形状规则与应用函数逐项比较 |
| parameters | ? / ?N / :name / @name / $name | $N，按 SQLite 槽位映射为连续位置 | 固定语法映射 |
| insert-ignore | insert or ignore | insert … on conflict do nothing | SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突 |
| insert-replace | insert or replace | 依元数据生成 on conflict … do update | SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归 |
| on-conflict | on conflict | 保留标准语法；无目标的 DO UPDATE 拒绝 | 固定语法映射 |
| conflict-qualify | DO UPDATE 中未限定的旧列 | 用目标表限定 RHS 列名 | 固定语法映射 |
| is-value | is [not] 数值/字符串 | is [not] distinct from 值 | SQLite 的动态比较与 PostgreSQL 固定类型需回归 |
| json-numeric-is | json_extract IS [NOT] 数值 | json_numeric IS [NOT] DISTINCT FROM 数值 | JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字 |
| json-numeric | JSON 标量在数值比较、算术和数值 COALESCE 中 | 边界用 json_numeric 返回 numeric | 数值上下文要求 JSON 数字/布尔；字符串与混合类型须差分回归 |
| json-parameter | JSON 构造/写入的绑定值 | 参数标记 JSON 编码并显式转 jsonb；字符串常量转 text | 执行通道须对标记参数 JSON.stringify，保留字符串、数字与 null 类型 |
| parameter-null | 裸参数 IS [NOT] NULL | 参数显式转 text 后判断 NULL | 固定语法映射 |
| unary-plus | SQLite 去亲和性的 + 标识符 | 删除一元 + | PostgreSQL 无运行时类型亲和性，混合类型比较需回归 |
| json-each-number | 整数列和 json_each.value 比较 | 在展开边界将 value 转 bigint | 该上下文的 JSON 数组须只含整数标识 |
| sqlite-catalogue | sqlite_master / pragma_table_info / pragma table_info | 兼容函数查询 PostgreSQL 当前 schema 元数据 | 不含 FTS 影子表及 SQLite 内部表；运行时元数据范围需回归 |
| join-without-on | 省略 ON/USING 的 JOIN | 按查询层级输出 CROSS JOIN | 固定语法映射 |
| keyword-alias | 表达式后的隐式日期单位别名 | 补 AS，保留原列名 | 固定语法映射 |
| scalar-minmax | min/max 两个以上参数 | CASE 保持 NULL 传播，再用 least/greatest | 共同类型、排序规则及重复求值的表达式需回归 |
| char | char(n) | chr(n) | Unicode 编码范围和非法码点需回归 |
| cross-join-on | CROSS JOIN … ON | JOIN … ON | 结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留 |
| ifnull | ifnull(a,b) | coalesce(a,b) | PostgreSQL 要求两个分支具有共同类型 |
| instr | instr(a,b) | omem_compat.instr(a,b) | 首版只支持 text；BLOB 和动态数字转换需回归 |
| group-concat | group_concat(x[,sep]) | string_agg(x::text, sep) | 无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对 |
| glob | a [not] glob b | [not] omem_compat.glob(b,a) | text 匹配；数字转换、方括号和 Unicode 行为需回归 |
| nocase | x collate nocase | lower(x collate "C") | SQLite NOCASE 只折叠 ASCII；需核对排序、索引与 Unicode |
| indexed-by | indexed by name | 移除 SQLite 索引提示 | 固定语法映射 |
| is-parameter | is [not] 参数 | is [not] distinct from 参数 | 固定语法映射 |
| strftime | strftime(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| julianday | julianday(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| unixepoch | unixepoch(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| datetime | datetime(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| date | date(…) | PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔 | UTC、精度、非法日期及数字时间输入要回归 |
| json_extract | json_extract(…) | omem_compat.json_extract(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_each | json_each(…) | omem_compat.json_each(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_type | json_type(…) | omem_compat.json_type(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_valid | json_valid(…) | omem_compat.json_valid(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_array_length | json_array_length(…) | omem_compat.json_array_length(…) | JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归 |
| json_set | json_set(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_remove | json_remove(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_patch | json_patch(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_insert | json_insert(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_object | json_object(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_array | json_array(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_group_array | json_group_array(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json_group_object | json_group_object(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json | json(…) | jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回 | JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归 |
| json-arrow | x -> / ->> key/path | jsonb 路径操作 | text 转 jsonb，JSON 标量的动态类型和路径要回归 |
| rowid | 隐含 rowid | 普通表补同名 identity 列；整数主键别名由翻译层改写 | 现有游标需迁入原 rowid；删除重插与整数主键别名要回归 |
| limit-negative | limit -1 | limit all | 固定语法映射 |
| boolean-arithmetic | 布尔表达式参与 + / SUM/MIN/MAX | 布尔表达式显式转 integer | 保持 NULL 传播；表达式类型和聚合空集需回归 |
| division | a / b | 保留 | SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型 |
| concat | a \|\| b | 保留 | 动态转换、二进制和 JSONB 的拼接语义需回归 |
| coalesce-types | coalesce | 保留 | 动态类型分支需具有共同类型；空字符串仍与 NULL 不同 |

兼容函数见 src/core/sql-dialect/compat.sql。instr 和 glob 用函数统一匹配算法；json_path/json_scalar/json_kind 支撑 JSON 读边界，json_extract/json_each/json_type/json_valid/json_array_length 用函数处理运行时 JSON 类型和对象/数组形状。json_patch 递归实现 RFC 7396；json_mutate/json_write 处理写路径、中间对象和数组尾部。JSON 写入参数有单独编码槽位，构造/聚合和时间仍用原生表达式。函数没有试图向 PostgreSQL 引入全局动态类型。

## 后续

返回列形状与第三轮 JSON 值差异已处理，读写分段差分已扩大。第五轮已收敛动态递归/类型编译失败并提供序列、连接历史和事务契约；生成id对照、检索、触发器、启动版本校验和升级脚本完成后再接 stmt/exec 与同步驱动。MySQL 的类型、排序与冲突规则独立检查，取舍及预算见 external-services.md。
