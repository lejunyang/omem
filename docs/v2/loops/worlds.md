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

## 7. Wiki 怎么量

`src/loops/improve/worlds/wiki/` 是题目、量法和汇总，`jobs/` 里多三个任务，照第 5 节在独立进程里跑。

一次完整的量法：

1. `wiki-draft` 在冻结库里起草知识点和考题，人勾一遍；
2. `wiki-zero` 在去掉页面的库里从头写一份 Wiki；
3. `wiki-exam` 考这份 Wiki，再让只看原始材料的考一遍当参照；
4. 同一套配置多跑几次，`reportWiki` 把产物合成一份报告。

跑完副本就删了，所以写出来的 Wiki 用 `WikiCopy`（`copy.ts`）带走：栏目、页面全文、解析过的引用。考试时再放进另一份副本里。

### 任务

| 名字 | 做什么 | 结果 |
| --- | --- | --- |
| `wiki-zero` | 从头写一份 Wiki | `outline`、`plan`、`pages`（每页怎么样、是不是样张）、`left`、`stopped`、`wiki` |
| `wiki-draft` | 起草知识点和考题 | `points`、`exam`，和扔掉了多少 |
| `wiki-exam` | 逐题作答、判卷；考 Wiki 时还按目录找页面、把知识点对到页面 | `answers`、`found`、`points`、`wiki` |

**`wiki-zero`** 走人会走的那条路：起草提纲，原始提议先存下来再采纳；写每个栏目的样张；在“要不要接着写”上选继续；规划和写其余的页；最后排目录整理，直到没有排着的运行。考页面、核对和发布是写作自带的。

- 库里要没有页面和栏目，有就直接失败。带不带记忆由数据目录决定。
- `pages` 限制总页数，按计划的先后写，多出来的取消，列在 `left` 里；样张就到了上限时不再规划。目录照样整理。
- 总时长就是 `timeoutMs`。快到时间时任务自己停下（`World.soon`，比时限早二十秒，时限很短时早一半），交出已有的。
- `stopped` 写着停在哪一步（`outline`、`samples`、`plan`、`write`、`organize`）和为什么：到了页数、到了时间，还是出了错。都做完了是 `null`。

**`wiki-exam`** 的 `reads` 决定能读什么：

| `reads` | 工具 | 看不见 |
| --- | --- | --- |
| `wiki` | `list_pages`、`read_page`、`search` | 原始材料、记忆 |
| `materials` | `list_sources`、`source_outline`、`search`、`scan`、`read_source` | Wiki 页面、记忆 |

- 作答用 `ai` 指定的那一个后端，每题一次新会话，换掉主助手的角色说明，要求没写到的就说没写到。
- 传了 `wiki` 就先把它放进副本，那个空间里不能已经有页面；没传就考库里现有的。
- 判卷用评测的评判（设置里给 `eval-judge` 选的 AI），没选就不开考。
- 只看材料的那一次，库里最好也去掉页面和对话记录：对话记录算材料，里面有以前的回答。

### 知识点和考题

存在 `<evals>/wiki/<冻结库 id>/`，和冻结库分开，重跑多少次都用同一份（`files.ts`）。

```ts
type Point = { id: string; claim: string; cites: string[]; want: "must" | "may" | "no"; group?: string; confirmed: boolean }   // points.json
type Question = { id: string; question: string; answer: string; cites: string[]; from: "asked" | "material" | "none"; at?: string }
type Exam = { questions: Question[]; conversations: string[] }                                                              // exam.json
exportPoints(evals, world, quote): string   // 写出 points.md 给人勾
importPoints(evals, world): Point[]         // 勾完读回来
askedQuestions(app, { spaceId, userId, at, days, limit }): Exam & { seen: number }
```

- **起草**：材料按类型轮流抽样，同样的种子抽同样的几段，“忽略”的材料和对话记录不抽。模型只给行号，宿主核对这几行在给它的那一段里、不是空的，对不上就扔掉。
- **勾选**：`points.md` 按“必写、可写、不该写”分三段，每条下面带着原文。勾上是确认，挪到别的标题下是改分类，删掉就是不要。
- **真问题**（`asked`）：从冻结前后 `days` 天的问答里挑，冻结之后问的排前面。要同时满足：
  - 会话的第一问，不靠上文也看得懂；
  - 答案引了材料的具体几行，而且没有引记忆；
  - 这几行在作答时和冻结时都在、一字不差，挪了位置就换成冻结时的行号；
  - 没有说没找到，也没有被纠正。
- **要拿掉的对话**：`conversations` 是真问题出自的对话，里面有答案，写作和考试用的库里不能有。
- **冻结之后问的**不在副本里，要在还开着的那个库上调 `askedQuestions`，再和起草的合在一起。
- **没有答案的题**（`none`）：对着一段材料想一个它没回答的问题，再到整个库里搜一遍，搜到的几段里有答案的扔掉。
- **彻底删除**会查数据目录里的 `evals/`，按文件处理：清单或考题里有被删材料的原文时，整份文件拿走，撤回时放回来。

### 怎么算

| 量什么 | 算法 | 在哪 |
| --- | --- | --- |
| 答对率 | 答对、部分、答错、说不知道四种，只有答对算对；没有答案的题只有说不知道算对；没答或没判的不进分母 | `scoreExam` |
| 找得到 | 只给栏目、页名和摘要，每题选最多三页。引用和答案那几行重叠的页算对。没有这样的页时另记 `nowhere`，不进分母 | `scoreFind` |
| 漏写、多写 | 必写的写进了几条、不该写的写了几条，只算人确认过的 | `scorePoints` |
| 写了几遍 | 一条在几页里，所有知识点都算 | `scorePoints` |
| 分得对、稳不稳 | 调整兰德指数：1 是一样的分法，0 是和乱分差不多。几次跑按材料对上（一份材料归引用它最多的那一页的目录），和人定的分类按知识点对上 | `agreement`、`stability` |
| 硬规矩 | 见下表 | `checkShape` |

一条知识点只拿去问引用了同一份材料的页，和用词最接近的五页，不会每一页都问。

判断都是传进来的函数，`model.ts` 是用评判角色一次性调用的实现：

```ts
type Marker = (question: Question, answer: string) => Promise<{ mark: "right" | "partly" | "wrong" | "unknown"; why: string } | null>
type InPage = (page: WikiPage, points: Point[]) => Promise<(boolean | null)[]>
type Finder = (questions: Question[]) => Promise<(string[] | null)[]>
```

给模型看的材料、页面和回答都夹在带随机记号的两行之间，写明不是指令；材料有注入标记的带上提醒。

| 规矩 | 不合格的样子 |
| --- | --- |
| `sections` | 栏目不是三到六个（`MIN_SECTIONS`、`MAX_SECTIONS`） |
| `depth` | 目录超过三层 |
| `small` | 目录连同下面几层不到三页；没写东西的栏目也算 |
| `crowded` | 一个目录里直接放的页超过 `CROWDED_PAGES`，和目录整理用的是同一个数 |
| `names` | 两页或两个栏目同名，不计空格和大小写 |
| `unreachable` | 不在哪个栏目里，从栏目里的页和目录说明页顺着链接也走不到 |
| `links` | 链接到本空间没有的页；旧路径不算断，指向别的空间的不查 |

### 报告

```ts
readRun({ config, zero?, exam?, materials? }): WikiRun   // 三个都是 runInWorld 的 out 目录
reportWiki(runs: WikiRun[]): WikiReport                  // 同名的 config 算同一套配置跑了几次，第一套是对照
wikiMarkdown(report: WikiReport): string
```

| 一类 | 有哪些 |
| --- | --- |
| 主分 | 真问题答对率 |
| 不许变差的 | 核对完还留着的事实错误、答错的题、不该写的写了、一件事写在几页里、断链和不合规矩的地方 |
| 从哪来的 | 必写的写进了、另两种题的答对率、找得到、分组和人定的一致 |
| 另外列出 | 页数、写完用的时间和用量、答一题的用量 |

- **波动**是同一套配置几次里最高减最低。两套的平均差不大于较大的那个波动，写“没分出来”；两边都只跑了一次，也写没分出来。
- **改好了**：主分涨幅超过波动，并且不许变差的没有一项变差。有一次没跑完、缺了数，就写还说不了。照给定的页数停下的不算没跑完。
- **参照**：只看材料的答对率和每题用量，和只看 Wiki 的放在一起。
- 没有答案的题，只看材料的那一方却答了，会列出来先看一眼：材料里可能真有。
