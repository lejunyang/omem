/**
 * Measure memories on a library of one's own, usually one restored from a frozen world (docs/v2/loops/worlds.md 第 8 节).
 *
 *   node scripts/eval-world-memory.ts collect --home <data dir> --cases <dir> [--days 30] [--limit 50]
 *     [--space ID [--from DATE --to DATE] [--seed 1]]
 *   node scripts/eval-world-memory.ts run --home <data dir> --cases <dir> --evals <dir> --at <moment>
 *     [--world ID] [--setups FILE] [--runs 5] [--parallel 2] [--minutes 30]
 *
 * collect   puts questions to look over into --cases, leaving the files that are there already:
 *           recall.jsonl and recall.md   what was really said and which memories its answer used; tick recall.md
 *           review.json                  good memories of --space to spoil some of
 *           exam.json                    what came into --space from --from to --to, day by day; write its questions
 * run       every file there is in --cases, write.json (a list of WriteCase, memory/writes.ts) as well. The library is
 *           copied for each replay and not changed; nothing may have it open.
 * --evals   where the frozen libraries are; what comes out goes to results/ there (worlds/results.ts). --world: which of them this one is.
 * --at      the library's own time: when it was frozen.
 * --setups  a JSON list of {name, config}, config as in config.json; the first is what the others are compared with.
 * --minutes for one replay.
 */
process.removeAllListeners("warning");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { parseArgs } = await import("node:util");
const { App } = await import("../src/core/app.ts");
const { getSpace } = await import("../src/core/spaces.ts");
const { marksText, readMarks, recallCandidates } = await import("../src/loops/improve/worlds/memory/candidates.ts");
const { reviewedGood } = await import("../src/loops/improve/worlds/memory/spoil.ts");
const { runSuite } = await import("../src/loops/improve/worlds/memory/suite.ts");
const { materialDays } = await import("../src/loops/improve/worlds/memory/timeline.ts");
type Cases = import("../src/loops/improve/worlds/memory/suite.ts").Cases;
type Candidate = import("../src/loops/improve/worlds/memory/candidates.ts").Candidate;

const text = { type: "string" } as const;
const { positionals: [what], values: o } = parseArgs({ allowPositionals: true, options: { home: text, cases: text, evals: text, world: text, at: text, setups: text, runs: text, parallel: text, minutes: text, days: text, limit: text, space: text, from: text, to: text, seed: text } });
if (!o.home || !o.cases || !existsSync(join(o.home, "omem.db"))) throw new Error("--home 要给一个已有的数据目录，--cases 给放题的目录");
const file = (name: string) => join(o.cases!, name), read = <T>(name: string) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), "utf8")) as T : undefined;
const candidates = () => readFileSync(file("recall.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Candidate);

if (what === "collect") {
  const app = await App.open(o.home), seed = Number(o.seed ?? 1);
  mkdirSync(o.cases, { recursive: true });
  const put = async (name: string, make: () => string | Promise<string>) => {
    if (existsSync(file(name))) return console.log(`${file(name)} 已经有了，没动`);
    writeFileSync(file(name), await make());
    console.log(file(name));
  };
  await put("recall.jsonl", async () => (await recallCandidates(app, { since: new Date(Date.now() - Number(o.days ?? 30) * 86_400_000).toISOString(), limit: Number(o.limit ?? 50) })).map(c => JSON.stringify(c)).join("\n") + "\n");
  await put("recall.md", () => marksText(app, candidates()));
  if (o.space) {
    const { id, name, kind } = await getSpace(app, o.space);
    await put("review.json", async () => JSON.stringify([{ id, seed, good: await reviewedGood(app, id, Number(o.limit ?? 50), seed) }], null, 1));
    if (o.from && o.to) await put("exam.json", async () => JSON.stringify([{ id, space: { id, name, kind }, days: await materialDays(app, id, new Date(o.from!).toISOString(), new Date(o.to!).toISOString()), questions: [] }], null, 1));
  }
  app.db.close();
} else if (what === "run") {
  if (!o.evals || !o.at) throw new Error("--evals 要给评测目录，--at 给这份库冻结的时刻");
  const recall = existsSync(file("recall.md")) ? readMarks(readFileSync(file("recall.md"), "utf8"), candidates()) : [];
  const cases: Cases = { recall, write: read("write.json"), review: read("review.json"), exam: read<NonNullable<Cases["exam"]>>("exam.json")?.filter(e => e.questions.length) };
  if (!Object.values(cases).some(list => list?.length)) throw new Error(`${o.cases} 里没有能考的题：recall.md 要有打过“看过”的，exam.json 要写上问题`);
  const { dir } = await runSuite({ home: o.home, at: new Date(o.at).toISOString(), evals: o.evals, world: o.world ?? null, cases, setups: o.setups ? JSON.parse(readFileSync(o.setups, "utf8")) : [{ name: "现在的设置" }],
    runs: Number(o.runs ?? 5), parallel: Number(o.parallel ?? 2), timeoutMs: Number(o.minutes ?? 30) * 60_000 });
  console.log(join(dir, "report.md"));
} else throw new Error("要做什么：collect 收题，run 跑");
