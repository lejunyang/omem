/** 在仓库根目录运行 node test/loops/improve/worlds/wiki/holdout-demo.ts。只生成演示库，不打开本人的库。 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "../../../../../src/main.ts";
import { one } from "../../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../../src/core/spaces.ts";
import { importText } from "../../../../../src/context/sources/import.ts";
import { freezeWorld } from "../../../../../src/loops/improve/worlds/freeze.ts";
import { saveExam } from "../../../../../src/loops/improve/worlds/wiki/files.ts";
import { listResults, readResult } from "../../../../../src/loops/improve/worlds/results.ts";
import { nodeChild, rested, sqliteTestApp } from "../../../../helpers.ts";

const evals = mkdtempSync(join(tmpdir(), "omem-holdout-"));
let complete = false;
const app = await sqliteTestApp();
const first = "退款申请签收后 7 天内可以自己提。";
try {
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "materials", name: "制度", kind: "project" });
  await relateSpaces(app, "project", "materials", { origin: "owner" });
  await importText(app, "materials", { uri: "README.md", text: first + "\n超过 7 天由主管批准。\n" });
  const source = (await one<{ id: string }>(app.db, "select id from sources where space_id = 'materials'"))!.id;
  await rested();
  const world = await freezeWorld(app, evals, { user: "owner", name: "退款演示", spaces: ["project"] });
  saveExam(evals, world.id, { questions: [
    { id: "a", from: "material", question: "签收后几天内可以自助申请？", answer: "7 天内", cites: [`src:${source}#L2-L2`], quotes: [first] },
    { id: "b", from: "none", question: "退款会汇往哪个银行？", answer: "", cites: [] },
  ], conversations: [] });
  const setup = (name: string, wrong: boolean) => ({ name, config: { agents: { default: "fake", roles: { "eval-judge": "fake" },
    profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki-world", FAKE_MISQUOTE: wrong ? "1" : "" } }] } } });
  const setups = join(evals, "setups.json");
  writeFileSync(setups, JSON.stringify([setup("引用例外条款", true), setup("引用自助条款", false)]));
  const { stdout } = await nodeChild(["scripts/eval-world-wiki.ts", "holdout", "--evals", evals, "--world", world.id, "--setups", setups, "--reader", "fake", "--runs", "1", "--pages", "1", "--minutes", "2"], { timeout: 720_000 });
  const result = readResult(evals, listResults(evals)[0].id);
  assert.deepEqual(result.replays.map(r => r.what), ["写 Wiki", "写 Wiki", "留出题", "留出题", "留出题"]);
  for (const r of result.replays.slice(0, 2)) {
    const input = readFileSync(join(evals, "results", result.id, r.dir, "job.json"), "utf8");
    assert.doesNotMatch(input, /几天内可以自助|汇往哪个银行|questions|quotes/);
  }
  const scores = (key: string) => result.lines.find(l => l.key === key)?.setups.map(s => s?.mean);
  assert.deepEqual(scores("correct"), [1, 1, 1]);
  assert.deepEqual(scores("grounded"), [0, 1, 1]);
  assert.deepEqual(scores("abstained"), [1, 1, 1]);
  complete = true;
  process.stdout.write(stdout);
  console.log(`核对完可删除演示目录 ${evals}`);
} finally {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
  if (!complete) rmSync(evals, { recursive: true, force: true });
}
