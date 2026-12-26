/** Synthetic, evidence-backed lexical comparison; no model and no public-benchmark claim.
 * Run: node scripts/eval-asks.ts > .scratch/asks-synthetic.json
 */
process.removeAllListeners("warning");
const { mkdirSync, mkdtempSync } = await import("node:fs");
const { join } = await import("node:path");
const { App } = await import("../src/core/app.ts");
const { ensurePersonalSpace } = await import("../src/core/spaces.ts");
const { closeReadProcess } = await import("../src/context/search/read-process.ts");
const { evaluateAsks } = await import("./eval/asks.ts");
mkdirSync(".scratch", { recursive: true });
const app = await App.open(mkdtempSync(join(".scratch", "eval-asks-")));
await ensurePersonalSpace(app);
try {
  console.log(JSON.stringify(await evaluateAsks(app), null, 2));
} finally { closeReadProcess(app); app.db.close(); }
