/**
 * How well a real decision model judges one-sentence capture rules (docs/v2/context/capture-privacy.md 3.2, 第 9 节 B4), on
 * 200 made-up messages (test/fixtures/capture-sentences.json). Both kinds of mistakes are to stay under 10%. It sends only
 * those messages, with the models and keys of an installation; its database is not opened. Not part of CI.
 *
 * Run: OMEM_HOME=<data directory> node scripts/eval-capture-sentences.ts [--model <provider>/<model> | --local]
 */
process.removeAllListeners("warning");
const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { homedir, tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { App } = await import("../src/core/app.ts");
const { loadConfig } = await import("../src/core/config.ts");
const { judgeOf } = await import("../src/kernel/identity/capture/judge-model.ts");
const { scoreSentences } = await import("./eval/capture-sentences.ts");
await import("../src/app/module-list.ts");

const home = process.env.OMEM_HOME ?? join(homedir(), ".omem"), args = process.argv.slice(2), scratch = mkdtempSync(join(tmpdir(), "omem-judge-"));
const app = await App.open(scratch);
try {
  const { ai, guard } = loadConfig(home), named = args[args.indexOf("--model") + 1]?.split("/");
  Object.assign(app.config, { ai, guard });
  // Keys and model lists are read from there; everything written stays in the scratch database.
  Object.assign(app, { home });
  app.config.materials.judge = args.includes("--local") ? { use: "local", provider: "", model: "" } : args.includes("--model") ? { use: "one", provider: named[0], model: named.slice(1).join("/") } : { use: "follow", provider: "", model: "" };
  const judge = await judgeOf(app, "owner");
  if (!judge.ready) throw new Error(`${judge.label}现在用不了：先在 设置 → 后端与模型 → 决策 里配好`);
  console.log(`用 ${judge.label} 判断，发到 ${judge.goes.join("、")}`);
  const scores = await scoreSentences(app, JSON.parse(readFileSync(new URL("../test/fixtures/capture-sentences.json", import.meta.url), "utf8")));
  const all = Object.values(scores), sum = (of: (s: (typeof all)[number]) => number) => all.reduce((n, s) => n + of(s), 0), rate = (n: number, of: number) => `${n}/${of}（${(100 * n / of).toFixed(1)}%）`;
  for (const [says, s] of Object.entries(scores)) {
    console.log(`\n“${says}”：漏掉 ${rate(s.missed.length, s.fits)}，误伤 ${rate(s.wrong.length, s.not)}，没把握 ${s.unsure.length}`);
    for (const [what, list] of [["漏掉", s.missed], ["误伤", s.wrong], ["没把握", s.unsure]] as const) for (const line of list) console.log(`  ${what}：${line}`);
  }
  const missed = sum((s) => s.missed.length), wrong = sum((s) => s.wrong.length), fits = sum((s) => s.fits), not = sum((s) => s.not), ok = missed / fits < 0.1 && wrong / not < 0.1;
  console.log(`\n合计：漏掉 ${rate(missed, fits)}，误伤 ${rate(wrong, not)}，没把握 ${rate(sum((s) => s.unsure.length), fits + not)}。${ok ? "两样都低于 10%。" : "没有都低于 10%。"}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  app.db.close();
  rmSync(scratch, { recursive: true, force: true });
}
