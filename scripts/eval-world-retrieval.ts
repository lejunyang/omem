/**
 * Measure retrieval on a library of one's own, usually one restored from a frozen world (docs/v2/loops/worlds.md 第 6 节).
 *
 *   node scripts/eval-world-retrieval.ts --home <data dir> --evals <dir> [--world ID] [--queries FILE] [--configs LIST|FILE]
 *     [--judge <backend>|none] [--parallel N] [--reader <user id>] [--at TIME]
 *
 * --home      a copy that may be thrown away: a judge's calls are kept there as runs.
 * --world     the frozen library's id; judgements are kept under it (default: the name of --home).
 * --queries   JSONL of {text, group, spaces?, userId?}; collected from the library and written there when it does not exist.
 *             Questions the library has no answer to go in here with group "none".
 * --configs   names out of now,text,vector,fused,rerank (default: now,text,vector,fused), or a JSON file with a list of
 *             RetrievalConfig (src/loops/improve/worlds/retrieval/run.ts). The first is what the others are compared with.
 * --judge     a backend of that data directory (设置 → Agent); without one nothing new is judged.
 * --reader    who the same queries are asked as to see that nothing they may not see comes back (default: nobody with an account).
 * --at        when to ask: the moment the library was frozen, so that the same library ranks the same however long after
 *             it is measured (a page nobody opened for 30 days ranks lower). Default: now.
 *
 * What it comes to goes to <evals>/results/ (worlds/results.ts); queries and judgements stay in <evals>/retrieval/<world>/.
 */
process.removeAllListeners("warning");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
const { basename, dirname, join, resolve } = await import("node:path");
const { parseArgs } = await import("node:util");
const text = { type: "string" } as const;
const { values: o } = parseArgs({ options: { home: text, evals: text, world: text, queries: text, configs: text, judge: text, parallel: text, reader: text, at: text } });
const started = new Date().toISOString();
// Before anything of omem is loaded, as in worlds/child.ts.
if (o.at) (await import("../src/loops/improve/worlds/clock.ts")).shiftClock(o.at);
const { App } = await import("../src/core/app.ts");
const { allProfiles } = await import("../src/core/config.ts");
const { backendAvailable } = await import("../src/kernel/agent/backends/availability.ts");
const { hostAccount } = await import("../src/kernel/identity/space-jobs.ts");
const { closeReadProcess } = await import("../src/context/search/read-process.ts");
const { judgmentsFile, openJudgments } = await import("../src/loops/improve/worlds/retrieval/judgments.ts");
const { modelJudge } = await import("../src/loops/improve/worlds/retrieval/judge.ts");
const { collectQueries, makeQuery } = await import("../src/loops/improve/worlds/retrieval/queries.ts");
const { measure, renderReport, retrievalLines } = await import("../src/loops/improve/worlds/retrieval/report.ts");
const { openResult } = await import("../src/loops/improve/worlds/results.ts");
const { CONFIGS } = await import("../src/loops/improve/worlds/retrieval/run.ts");
type Query = import("../src/loops/improve/worlds/retrieval/queries.ts").Query;
type RetrievalConfig = import("../src/loops/improve/worlds/retrieval/run.ts").RetrievalConfig;

if (!o.home || !o.evals || !existsSync(join(o.home, "omem.db"))) throw new Error("--home 要给一个已有的数据目录，--evals 给评测目录");
const world = o.world ?? basename(resolve(o.home)), app = await App.open(o.home), { userId } = await hostAccount(app);

const known = new Map(CONFIGS.map((c) => [c.key, c]));
const configs: RetrievalConfig[] = o.configs?.endsWith(".json") ? JSON.parse(readFileSync(o.configs, "utf8")) : (o.configs ?? "now,text,vector,fused").split(",").map((k) => {
  if (!known.has(k)) throw new Error(`没有这套配置：${k}（可用 ${[...known.keys()].join("、")}）`);
  return known.get(k)!;
});

const file = o.queries ?? join(o.evals, "retrieval", world, "queries.jsonl");
let queries: Query[];
if (existsSync(file)) queries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { const q = JSON.parse(l) as Partial<Query> & Pick<Query, "text" | "group">; return makeQuery({ spaces: null, userId, ...q }); });
else {
  queries = await collectQueries(app, { userId });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, queries.map((q) => JSON.stringify(q)).join("\n") + "\n");
  console.error(`查询集写到 ${file}，再跑用同一份`);
}

const backend = o.judge && o.judge !== "none" ? allProfiles(app.config).find((p) => p.id === o.judge) : null;
if (backend === undefined) throw new Error(`没有这个后端：${o.judge}`);
if (backend && !await backendAvailable(backend, app.home, app, userId)) throw new Error(`后端 ${o.judge} 现在不可用`);

const report = { ...await measure(app, {
  world, queries, configs, judgments: openJudgments(judgmentsFile(o.evals, world)), reader: o.reader ?? "nobody", parallel: Number(o.parallel ?? 3),
  ...(backend ? { judge: modelJudge(app, backend, new AbortController().signal), by: [backend.id, backend.model].filter(Boolean).join(" ") } : {}),
}), at: started, ...(o.at && { asOf: o.at }) };
const result = openResult(o.evals, { kind: "retrieval", title: "检索", world, at: o.at ?? started, setups: configs.map((c) => c.label) });
result.finish({ lines: retrievalLines(report), notes: report.warnings, report, markdown: renderReport(report) });
console.log(join(result.dir, "report.md"));
closeReadProcess(app);
app.db.close();
