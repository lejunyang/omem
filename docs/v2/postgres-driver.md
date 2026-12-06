# PostgreSQL 驱动第一期

PostgreSQL 还在开发，服务不会用它。新驱动提供独立同步门面，`src/core/db.ts` 的执行入口继续使用 SQLite。

## 安装与配置

`drivers/postgres/package.json` 和 `package-lock.json` 是驱动自己的清单及锁，不属于 pnpm workspace。根应用三类依赖及 `pnpm-lock.yaml` 都不包含 pg、synckit、pg-cursor。清单/锁随应用发布，依赖装到数据目录的 `drivers/postgres/`；升级应用不会覆盖这份安装。

| 文件/选项 | 作用 |
| --- | --- |
| `config.json` 的 `database.backend` | `sqlite`（默认）或 `postgres`，打开数据库前读取 |
| `database.postgres` | pg 连接选项：连接串或 host/port/database/user、TLS、channel binding、连接/语句/锁超时；主线程期限 `deadlineMillis` 默认 30 秒 |
| `OMEM_DATABASE_BACKEND` | 覆盖数据库选择，不触发服务后端切换 |
| `OMEM_POSTGRES_URL` | 整个保密连接串，不写回配置，不显示 |
| `database.postgres.passwordEnv` | 密码环境变量名称，默认 `OMEM_POSTGRES_PASSWORD` |
| `secrets/postgres.json` | `{ "password": "…" }`，普通文件、权限 `0600`，环境变量优先 |
| `OMEM_SQL_DRIVER_DIR` | 覆盖驱动安装目录；实验指向系统临时目录 |
| `installed.json` | 记录清单与锁的 SHA-256 摘要及实际安装器 |

配置例子不含密码：

```json
{
  "database": {
    "backend": "postgres",
    "postgres": {
      "connectionString": "postgresql://omem@localhost/omem",
      "connectionTimeoutMillis": 5000,
      "deadlineMillis": 30000
    }
  }
}
```

持久配置的 URL 禁止密码及 `password` 查询参数。密钥文件沿用已有私有文件的保存方式，不依赖需要 App/数据库的连接令牌库。配置权限归本人；成员不能改数据库位置和凭据来源。生产连接应提供可信 CA 并校验主机，显式 TLS 配置不能与 URL 的 TLS 选项混用。

读取密钥文件前用 `lstatSync` 校验普通文件，目录和符号链接均拒绝。POSIX 下要求 `(mode & 0o077) === 0`；权限过宽时提示执行 `chmod 600 secrets/postgres.json`，错误不含密码和连接串。Windows 跳过 POSIX mode 位判断，仍校验文件类型。密码环境变量已提供时直接使用，不读取文件；保存仍设置 `0600`。

```bash
omem setup database                                  # 交互：选择、检测、确认安装、检查连接
omem setup database --backend postgres --install-driver --check
omem setup database --check                          # 只检测选定后端，缺包时报告，不安装
```

交互安装前显示三个包及版本、目标目录和 npm 源。有 osdk 时在独立安装目录执行 `osdk exec --no-deps -- npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，使用该目录适用的源配置；无 osdk或失败则运行相同参数的 npm。Windows 的命令 shim 经 shell。两条都不执行包脚本，安装成功还检查原生编译产物。

安装先用同一父目录的暂存目录，验证完整版本和摘要后替换。失败保留旧安装。`checkDriver()` 是纯比较，`inspectDriver()` 只读本地文件；检查直接和传递包，不联网。`setup --check` 连接一次，读取版本，按基线清单限定查询范围并检查表及兼容函数，不创建表；缺依赖或基线不完整时退出码为 1。

升级完成后仅在选择 PostgreSQL 时检测并重装（用刚构建好的代码检测；装不上只提示，不中断更新，之后由服务状态提醒）。启动只检测，不联网安装；缺包/版本不符写 `setup-sql-driver` 事故，服务状态生成提醒，SQLite 服务照常启动。所有命令明确显示开发状态。入口见 [依赖](../../src/core/sql-driver/dependencies.ts)、[配置](../../src/core/sql-driver/config.ts)、[检测](../../src/core/sql-driver/setup.ts)。

## 传输与同步门面

| 层 | 契约与行为 |
| --- | --- |
| `types.ts` | 异步 `execute/describe/script/cursor/cancel/close`；列、行数组、影响行数、命令标签和 `idle/active/failed` 状态 |
| `postgres.ts` | 一个传输一个 pg Client；无命名计划；监听空闲断线；TLS/超时透传；Parse+Describe+Sync 获取列而不执行 SQL |
| `worker.ts` / `bridge.ts` | synckit 常驻线程/RPC；主线程期限独立于服务端 timeout；失败/期限后退役，旧线程退出，下一次独立操作用新桥；不使用按路径缓存的旧线程 |
| `index.ts` | `stmt` 的 all/get/run/iterate/columns；all/get/run/iterate 快捷入口；exec、begin/commit/rollback、tx/withinTx、inTx |
| `metadata.ts` | 翻译后的参数槽保持不变；写入元数据和输出契约可以由下一期替换；直接 JSON 投影保留标量类型 |

同一 SQL 的翻译计划缓存在门面内，最多 1,024 条；句柄可复用自己的计划和列信息。参数按 SQLite 的槽位、命名与匿名位置重排一次。迭代器按 256 行缓冲，提前结束关闭 portal；打开游标时拒绝同一连接上的其他查询。大结果没有固定大小缓冲。

输出元数据按外层操作定位 SELECT 或 RETURNING。INSERT SELECT 的输入表达式不参与输出类型转换；直接 JSON RETURNING 与 SELECT 用相同的标量通道。

同步期限到达后通过独立共享状态退役线程，工作线程在约 10 ms 的检查周期退出并关闭连接；迟到结果不再复用。synckit 自身的失败通知和有限等待覆盖线程异常退出。服务端可能在当前查询下一次 I/O 才发现断线，退役不会重放写入。`cancel()` 的传输实现临时开第二条连接；同步等待期间主线程不能处理取消按钮。

### 值与错误

| 输出 | 处理 |
| --- | --- |
| int8/影响行数/内部 rowid | 安全范围转 number，越界报 `range` |
| boolean | 0/1，NULL 为 null |
| bytea | Uint8Array，保留视图中的字节；输入转 Buffer 时保留偏移和长度 |
| JSON、时间 OID | 原始文本解析器，不转对象或 Date，不改变文本中的时区/精度 |
| 直接 json_extract | 走已有 `json_value`，数字/布尔为 number，字符串为 string，JSON null 为 null，数组/对象为无损 JSON 文本 |
| 直接 json_each.key/value/atom | 使用函数给出的 type/fullkey/path 转换，区分数组下标与对象键、数字与数字文本 |
| numeric | 默认精确文本；显式 `decimal-number` 输出契约仅接受十进制往返一致的值 |
| float8 非有限值 | 保持 NaN/Infinity，不变成 JSON null |
| get 零行 | undefined，与一行 NULL 区分 |

`SqlDriverError` 保留 category、sqlState、constraint、table、column。错误正文仅显示类别/SQLSTATE，不带服务端 detail 或绑定值。唯一/非空/检查/外键对应 `23505/23502/23514/23503`，提供 SQLite 的 `errcode` 特征；失败事务是 `25P02`，语句/锁超时是 `57014/55P03`，会话终止及连接类别统一为断线。提交中断线或期限到达为 `unknown-result`，不自动重放。

错误后等待协议回到 ReadyForQuery；等待期间再断线也保留原异常的 SQLSTATE。真实测试在延迟提交时由另一连接终止会话，得到 `unknown-result` / `57P01`，重新查询确认没有重放写入。

Node 的 EPIPE/ETIMEDOUT 按断线/网络超时处理，不冒充 SQLSTATE。只有断线或没有服务器确认的期限错误把提交标为未知；服务器明确返回 57014 时仍是已知拒绝，保留健康连接。PG 16.16 的延迟提交触发器实验没有触发 statement_timeout，提交等待由独立同步期限限制。

当前应用的约束分类在 `src/core/sql-record.ts`，按 SQLite 数字 errcode 判定；没有按约束报错文字恢复业务的调用。`src/core/tool-bugs.ts` 的数据库异常识别已纳入 `ERR_SQL_DRIVER`，新错误仍能进服务状态。驱动不把数据库错误的 detail 和绑定值带进日志或报告。

### 事务与写入契约

BEGIN、查询、COMMIT、ROLLBACK 使用同一连接。COMMIT 如果回答 ROLLBACK 就抛失败；回滚失败退役连接，tx 保留回调或提交原异常。事务内断线后，回调继续调用也不会悄悄转到新连接。异常结束后下一次独立操作才能重新连。

`immediate` 暂对应普通 BEGIN。它与 SQLite 的全库写锁不等价：外部写者的不变量仍须原子 SQL、合适隔离级别或有针对性的行锁。事务内语句错误进入 failed 状态，宿主不自动加保存点；调用者可明确选择 SAVEPOINT、ROLLBACK TO、RELEASE，或整体回滚。

有 rowid 元数据的 INSERT 自动补 RETURNING，尾部两列用于插入行号和真正插入标记，应用结果与 columns 都隐藏它们。影响行数来自 command/rowCount。默认使用 PG 16 的 xmax 标记区分 UPSERT 插入/更新；忽略、更新、删除保留连接历史，真正插入才更新最后插入值。多行普通 INSERT 取返回的最后一个插入行号。

`MetadataProvider` 返回 `StatementMetadata`：可替换 SQL（保持参数槽）、rowid 表达式、插入标记和逐列输出契约。这里是写语义分支的对齐口；自动分配暂用基线 identity，不额外查询任意序列。REPLACE 暂沿用翻译层的 DO UPDATE，删除再插入的默认值、级联和行号由写契约分支收敛。大批 INSERT 的迭代行号、exec 脚本中的连接历史也在接入前一起核对。

## 插件与剩余边界

插件仅预留传输模块描述 `TransportModule { module, dialect }` 和 `TransportProvider.open(config): Promise<Transport>`。将来 module 在已信任的插件目录中解析，工作线程加载；传可克隆配置，不传 App、连接或闭包。内置传输在宿主的 `postgres.ts`，依赖从数据目录解析。MySQL 可复用安装/检查/传输类型；本期不加载插件驱动。

接入前集中处理以下边界：

- **写语义**：UPSERT/REPLACE 的行号历史、identity 与 SQLite 显式 id/回滚后的分配差异、业务捕获事务错误的恢复策略；与 `feat/sql-pg-writes` 合并对齐。
- **复杂值形状**：派生/复合 JSON 投影需要翻译层的结果类型描述；普通 text 不猜类型。无列/CAST 上下文的裸参数会被 PG 推断为 text，动态参数输出需扩展元数据。PG 数组当前报 type，域、自定义 OID、精确 numeric 字段和 `run` 非 DML 的 SQLite 历史 changes 另立契约。
- **部署验证**：macOS/Windows 真机、TLS/连接代理、远端 RTT、断线写的幂等核对；本期只做选项透传与本地故障验证。
- **正式启用**：入口接门面、版本/初始化/升级、FTS/触发器与全部现有测试在 PG 运行；完成前服务继续 SQLite。

下一期建议先隔离 SQLite 文件专用 API 与主连接类型，接入入口的驱动选择，约 2–3 个工程日；再将现有测试夹具按后端运行并收敛差异，约 2–4 日。这个 4–7 日估计要求写契约、正式初始化与 FTS/触发器前置就绪，它们的迁移时间另计。

## 验证记录（2026-12-06）

在临时驱动目录设置 `OMEM_SQL_DRIVER_DIR` 后执行以下指定回归：

```bash
npx vitest run test/sql-*.test.ts test/db-entry*.test.ts test/esm.test.ts test/tool-help.test.ts test/role-tools.test.ts test/permissions.test.ts test/pull-complete.test.ts test/config-merge.test.ts test/threads.test.ts test/setup.test.ts test/health.test.ts test/settings-sections.test.ts test/run-setup.test.ts --maxWorkers=2
```

指定回归共 34 文件、441 用例，441 通过、0 失败、0 跳过。新驱动测试为 68 个纯用例和 24 个真实 PG 用例。

另将 `OMEM_SQL_DRIVER_DIR` 指向不存在的临时目录，运行四个 `test/sql-driver*.test.ts` 文件及 `test/esm.test.ts`：74 通过、0 失败、24 跳过。跳过原因是临时驱动未安装；纯逻辑、SQLite 服务启动和原生 ESM 加载照常通过。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npx vitest run test/sql-driver-dependencies.test.ts --maxWorkers=2` | 20 通过 |
| `npx vitest run test/sql-driver.test.ts --maxWorkers=2` | 44 通过 |
| `npx vitest run test/sql-driver-setup.test.ts --maxWorkers=2` | 4 通过；含真实 CLI 缺包检查，无网络安装 |
| `npx vitest run test/sql-driver-postgres.test.ts --maxWorkers=2` | 驱动已安装时 24 通过；未给临时驱动目录时按条件跳过，打印原因 |
| `node scripts/sql-inventory.ts --check` | 通过；SQL 5,617、静态 4,981、动态 636；连接 4。基线仅增加门面内 4 个动态转发点，事务控制字面量属于标准 PG SQL |
| `npm run build` | 通过；构建后缺包加载及实际 PG 小查询、迭代、错误/零行列描述通过 |
| `npm pack --dry-run --json` | 含清单、公开源锁、构建后的检测清单及驱动代码；无依赖安装目录或实验文件 |

完整测试只跑上面列出的文件，没有启动真实 Agent 或浏览器。三平台实际安装、TLS/代理和全套现有测试在 PG 运行仍属后续验收。
