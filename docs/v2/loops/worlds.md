# 冻结与回放：给 Wiki、记忆和检索用的评测

评测集（[evals.md](evals.md)）在今天的库上假装回到当时，材料一改、外部查询一过期就对不上了。Wiki、记忆和检索的输入都在库里，所以换一种做法：把整个库冻结下来，每次拷一份副本，在独立进程里跑真的流程，收走产物。

代码在 `src/loops/improve/worlds/`；材料旧版在 `src/context/sources/versions.ts`。

## 1. 两样东西

| | 材料旧版 | 冻结库 |
| --- | --- | --- |
| 是什么 | 材料被改之前的那份文字 | 某一刻、某几个空间的整份知识库 |
| 什么时候产生 | 一直开着，全部空间 | 本人发起，或从一份备份库里导出 |
| 用来做什么 | 事后还能拿到某次写作当时读的内容 | 规划、写作、检索、记忆的回放 |

## 2. 材料旧版

`sources` 只放最新的正文。正文要被换掉时，`upsertSource` 在同一个事务里先把旧的存一份：

- **正文**按 sha256 存在 `<数据目录>/source-versions/<前两位>/<哈希>.zst`，两份材料有过同样的文字只存一份。
- **元数据**在表 `source_versions`：材料、空间、标题、地址、`meta`，从什么时候起是这样（`valid_from`）、什么时候换成下一版（`valid_to`）。
- **取回**用 `versionAt(app, 材料, 时刻)`：给当时那一版；最新的那份当时就已经是这样时给 `now`；那一版没留下时给空。

不留的几类：

- 聊天和会话只会往后加，按行的时间截断就能回到当时。被编辑过的消息只有改后的样子。
- 代码由 Git 管，回放时检出当时的提交。
- 只改标题、不改正文的，不另存一版。

保留多久是 `materials.versions.days`，在 设置 → 占用 → 材料的旧版 里改，默认 365 天；0 是不留，`null` 是一直留。每小时清一次到期的，并分批清掉没有记录指着的文件（`pruneVersions`）。

**删除**：删材料时它的旧版一起删。彻底删除（[capture-privacy.md](../context/capture-privacy.md)）当时就把记录和文件移走，一天内撤回能放回来。插件重新处理后改了正文的，之前没打码的版本也不留。旧版只在本机，不随设备同步。

## 3. 检索记录的归档

`search_log` 只留 30 天。到期的行先按天写进 `<数据目录>/search-archive/<日期>.jsonl.gz` 再从表里删（`search-archive.ts`），检索评测用它取助手真正搜过的词。保留时长跟着材料旧版走；彻底删除时逐天找一遍，带有删掉内容的查询去掉。

## 4. 冻结库

一份冻结库是某一刻、某几个空间的整份知识，绑定一个人的身份：只有这个人能看的才进来，别的成员“仅私下”的不进。

```
<evals>/blobs/<哈希前两位>/<哈希>.zst    正文，按内容去重，所有冻结库共用（kernel/base/text-store.ts）
<evals>/worlds/<id>/manifest.json       名字、范围、时刻、身份、库的版本、omem 提交、各表行数和字数
<evals>/worlds/<id>/rows/<表>.jsonl.zst  一行一条，长文字的列换成 {"$blob": 哈希}
<evals>/worlds/<id>/library.jsonl.zst   知识库目录里的文件：路径和正文哈希
<evals>/cache/<id>-<库版本>/             拼好的数据目录，随时能删
```

`<evals>` 默认是 `<数据目录>/evals`，命令行可以另指。

- **存成行，不存 SQLite 文件**：迁移并过基线，太旧的库会被拒绝打开。存成行，哪一版代码都能自己建库再灌进去；多出来的列丢掉，缺的列用默认值。
- **范围**：目标空间加它的相关空间。可以再切一块：只要某几个知识库目录、某几个群和它们引到的材料。
- **不进**：密钥、登录、会话令牌、设置里的凭据；切片、全文索引和向量，它们在重建时生成。
- **来源**：运行中的 omem，或者一份备份的数据目录（只读打开，库的版本可以比代码旧）。

接口（`src/loops/improve/worlds/`）：

```ts
freezeWorld(from: { home: string }, evals: string, scope: WorldScope): Promise<Manifest>   // freeze.ts
restoreWorld(evals: string, id: string, into: string, opts?: RestoreOptions): Promise<void> // restore.ts，into 是一个新的数据目录
listWorlds(evals: string): Manifest[]; readRows(evals, id, table); worldText(evals, hash)
```

`RestoreOptions.without` 去掉一部分内容再灌：`pages`（页面、栏目、提名、未决问题、指正，给从 0 到 1 用）、`conversations`（对话记录和工作文件，它们常带旧页面的内容）、`memories`。

**怎么知道冻全了**：冻结当天，同一批词在原库和重建出来的库里前 10 名一致；重建一次真实写作的任务文字，和当时留下的提示词逐字比（去掉编号和时间）。

## 5. 独立进程

模块开关和密钥目录是进程级的，一个进程开不了两个库。每次回放拷一份拼好的数据目录，起一个子进程，跑完收走产物、删掉副本。

```ts
runInWorld<N extends JobName>(job: {
  home: string;                   // 没人开着的数据目录，只读
  at: string;                     // 时钟从这一刻往前走
  name: N; params: JobParams<N>;
  out: string;                    // 空目录或新目录
  config?: Settings;              // 按 config.json 的写法；写了哪一段，就整段替换冻结库里的
  keys?: Record<string, string>;  // 按供应商 id 给的密钥，只写进副本
  timeoutMs: number;
}): Promise<{ status: "done" | "failed" | "timeout" | "crashed"; output?: JobOutput<N>; error?: string; log?: string; ms: number }> // host.ts
```

- **子进程**（`child.ts`）先平移时钟再加载 omem，然后 `boot(home, { background: false })`，按名字跑 `jobs/<名字>.ts`，每个任务都从服务自己用的正式入口发起。
- **时钟**：替换 `Date`，从 `at` 起照常往前走，计时器不变。SQL 里用数据库自己的“现在”的地方改成传参，提交日期用环境变量给。后端自己的进程不在内：它自带的提示词里写的仍是今天。
- **模型登录**：只换数据目录，不换用户目录，后端用这台机器现有的登录。
- **结束**：到时间先停掉还在跑的运行、收好产物，再过一分钟没停下就整个结束掉。无论怎么结束，子进程起的 Agent 都一起结束；没跑完时结果里带原因和日志末尾。

### 关掉的

全部改在副本和它的配置里，生产代码没有为回放加的判断。

| 会自己动的 | 怎么关 |
| --- | --- |
| 飞书、Telegram、OneBot | `modules.disabled` |
| 外部搜索 | `web.search.providers` 清空。后端自带的网页搜索关不掉，换用不带它的后端 |
| 定时、自动更新、节假日、额度和多设备 | `background: false` 时本来就不起 |
| 冻结时排着的和在跑的运行，启动时会接着跑 | 副本里先标成取消 |
| 冻结时留着待清理的后端会话，那是真的会话 | 副本里先删掉这些记录 |
| 规则会应答任务引出的事件 | 副本里全部停用 |
| 待判断归属的材料，启动时会起“归档”运行 | 启动前摘下标记，启动后放回 |
| 插件的代码、服务和登录 | `plugins/` 不拷 |
| 重启时留住 Agent 等着接回 | `agents.restartHold` 关掉 |

启动后还是有运行排上时，在日志里写明是哪几种，停掉再开始。

### 任务

| 名字 | 做什么 | 结果 |
| --- | --- | --- |
| `wiki-plan` | 规划到页面计划为止。空白空间先起草提纲，记下原始提议就自动采纳，再按它规划；样张属于写作，不在这里写 | `outline`、`plan`、没写的主题和理由 |
| `wiki-write` | 按给定的计划写指定几页，走完考页面、核对和发布 | 每页的状态、是否发布、核对结论；`check.status` 为 `open` 是带着意见发布的 |
| `wiki-check` | 只核对：给一批页面，可以换掉正文，不改写 | 每页的结论、发现、考页面的结果 |
| `ingest` | 把给定材料当作新到的整理一次 | 运行；提名和写入在产物里 |
| `task-text` | 重建一次运行的第一段任务文字，不问模型 | `system`、`message` |

`mutate.ts` 给 `wiki-check` 出题：`mutatePage(body, kind, seed, names?)` 把好页面改错一处（数字、步骤顺序、引用行号、把“不能”改成“能”、换掉一个名字），同样的种子改同一处，没有可改的返回 `null`；`scoreChecks` 数抓到、没抓到和好页面的误报。抓到的意思是有一条发现引的就是改过的那句，别处的发现不算。

`task-diff.ts` 的 `taskDifferences(app, runId, { home, out, timeoutMs })` 是第 4 节说的逐字比：取那次运行的开始时间和参数在 `home` 里重建一次，和提示词记录逐段比，返回对不上的段落，一段不差时是空的。

### 产物

`out/` 下是 `result.json`、`log.txt`、`job.json` 和 `products/`：

| 文件 | 内容 |
| --- | --- |
| `timeline.json` | 按时间排好的每一步：哪个角色、做了什么、涉及哪些材料和页面、全文在哪个文件、这一轮用了多少 |
| `runs.json`、`events.jsonl` | 运行和它每一步的结果，全部事件 |
| `calls.jsonl` | 每次工具调用的完整参数；检索和读取的结果只留开头 |
| `prompts/`、`drafts/` | 提示词原文；每一稿页面，被工具退回的也在 |
| `pages/`、`memories.json`、`nominations.json` | 最后的页面，新增和改过的记忆，提名 |
| `usage.json` | 按角色加起来的轮数和用量；后端没有上报时是 0 |

## 6. 检索怎么量

`src/loops/improve/worlds/retrieval/`，输入是一个打开的 `App`（通常是重建出来的库）和一批查询，不起 Agent。

- **合并判分**：几种配置各自的前 20 名合在一起判，0 到 3 分，记在“问题 + 内容哈希 + 行号”上，换了切片规则也能用。新配置带来没判过的，只补判新的，并报还有多少没判。
- **分层**：召回（全文、向量、问法、符号各自找回多少）、排序（nDCG@10，按材料、页面、记忆分开）、去重和截断（好结果有没有被合并或挤掉）。
- **查询分组**：助手真正搜的词、用户原话、名字和编号、代码符号、库里没有答案的。
- **评判**是一个传进来的函数 `(query, 候选[]) => 分数[]`，没有时只报未判的数量和不用判分的指标（召回来源、重合度、两套配置的差异）。
