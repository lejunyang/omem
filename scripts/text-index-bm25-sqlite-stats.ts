/** Small, fictional score probe; contentless-delete may retain scoring statistics. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { App } from "../src/core/app.ts";
import { SQLiteTextIndex } from "../src/context/search/sqlite-text-index.ts";
import { all, one } from "../src/core/db.ts";

const output = process.argv[2] ?? ".scratch/bm25/sqlite-stats.json";
mkdirSync(dirname(output), { recursive: true });
mkdirSync(".scratch", { recursive: true });
const home = mkdtempSync(".scratch/bm25-stats-"), app = await App.open(home);
const index = new SQLiteTextIndex(app.db);
const measurements: Record<string, unknown>[] = [];
async function sample(stage: string) {
  // This probe's three FTS5 averages-record varints fit in ordinary 7-bit groups.
  const block = (await one<{ block: Uint8Array }>(app.db, "select block from pages_fts_data where id=1"))!.block;
  const totals: number[] = []; let value = 0;
  for (const byte of block) { value = value * 128 + (byte & 127); if (byte < 128) { totals.push(value); value = 0; } }
  measurements.push({ stage, liveDocuments: (await one<{ n: number }>(app.db, "select count(*) n from page_rowids"))!.n,
    scoringDocuments: totals[0], scoringTokens: totals[1] + totals[2],
    scores: await all(app.db, "select rowid,bm25(pages_fts,4,1) score from pages_fts where pages_fts match 'target'") });
}
try {
  await index.put("page", Array.from({ length: 5 }, (_, i) => ({ id: "small-" + i, spaceId: "personal", titleTerms: [], bodyTerms: [i === 0 ? "target" : "other"] })));
  await sample("initial");
  const words = Array.from({ length: 17000 }, (_, i) => "word" + [Math.floor(i / 676), Math.floor(i / 26) % 26, i % 26].map(n => String.fromCharCode(97 + n)).join(""));
  await index.put("page", [{ id: "large", spaceId: "personal", titleTerms: [], bodyTerms: words }]); await sample("insert");
  await index.remove("page", ["large"]); await sample("remove");
  const result = { sqlite: await one(app.db, "select sqlite_version() version"), measurements };
  writeFileSync(output, JSON.stringify(result, null, 2) + "\n"); console.log(JSON.stringify(result));
} finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
