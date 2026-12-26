import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import "../../../../src/main.ts";
import { one, run, dbTurn } from "../../../../src/core/db.ts";
import { now } from "../../../../src/core/util.ts";
import { addRunEvent, createRun, startWorker, stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { recordTool, TAPED_KINDS } from "../../../../src/loops/improve/evals/tape.ts";
import { taskText } from "../../../../src/loops/improve/worlds/jobs/task-text.ts";
import { collectProducts } from "../../../../src/loops/improve/worlds/products.ts";
import { touched, type Step } from "../../../../src/loops/improve/worlds/timeline.ts";
import { testApp } from "../../../helpers.ts";

it("puts what a run was told, called and spent in order, by role", async () => {
  const app = await testApp(), since = now(), dir = join(mkdtempSync(join(tmpdir(), "omem-products-")), "products");
  await createRun(app, { kind: "wiki-lint", spaceId: "personal", userId: "owner", title: "更早的" });
  await run(app.db, "update runs set created_at = '2020-01-01T00:00:00.000Z'");
  // 时钟拨到冻结之前时，库里那之后真实发生过的运行不是这次的。
  const later = await dbTurn(async () => {
    const later = await createRun(app, { kind: "wiki-lint", spaceId: "personal", userId: "owner", title: "库里后来的" });
    await run(app.db, "update runs set created_at = '2099-01-01T00:00:00.000Z' where id = ?", later.id);
    return later;
  });
  const after = (await one<{ n: number }>(app.db, "select max(rowid) n from runs"))!.n;
  const { id } = await createRun(app, { kind: "wiki-write", spaceId: "personal", userId: "owner", title: "写作：概览" });
  await run(app.db, "update runs set status = 'done', started_at = ?, roles = '|wiki-writer|wiki-checker|' where id = ?", since, id);
  // 一轮：发任务、调工具、报用量。每一步隔一毫秒，先后按时间排。
  const step = () => new Promise(ok => setTimeout(ok, 3));
  const turn = async (role: "wiki-writer" | "wiki-checker", message: string, call: () => void, input: number) => {
    await step(); await addRunEvent(app, id, "prompt", { type: "prompt", via: "system", texts: { system: `共同说明\n\n${loadRole(role).body}`, message } });
    await step(); call();
    await step(); await addRunEvent(app, id, "tokens", { type: "tokens", input, output: 10 });
  };
  TAPED_KINDS.add("wiki-write");
  await turn("wiki-writer", "写 [[guide/start]]", () => recordTool(app, id, "write_page", { page: "guide/start", title: "概览", body: "七天内能退。[说明](src:s1#L3-L4)" }, { text: "已保存草稿", isError: false }, 5, true), 100);
  await turn("wiki-checker", "核对草稿", () => recordTool(app, id, "read_source", { source: "s1" }, { text: "没有这份材料", isError: true }, 5, false), 40);
  await addRunEvent(app, id, "status", { text: "核对第 1 轮：没有问题" });

  await collectProducts(app, { since, after }, dir);
  TAPED_KINDS.delete("wiki-write");
  const data = <T>(name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
  expect(data<Step[]>("timeline.json").map(({ at: _at, run: _run, kind: _kind, what, ...s }) => ({ ...s, what: what.split(" ").slice(0, 2).join(" ") }))).toEqual([
    { type: "run", role: "", what: "开始：写作：概览", sources: [], pages: [] },
    { type: "task", role: "wiki-writer", what: "给了一段任务", sources: [], pages: ["guide/start"], file: "prompts/001-wiki-writer.md", tokens: { input: 100, output: 10 } },
    { type: "call", role: "wiki-writer", what: "#1 write_page", sources: ["s1#L3-L4"], pages: ["guide/start"], file: "drafts/001-guide-start.md" },
    { type: "task", role: "wiki-checker", what: "给了一段任务", sources: [], pages: [], file: "prompts/002-wiki-checker.md", tokens: { input: 40, output: 10 } },
    { type: "call", role: "wiki-checker", what: "#2 read_source", sources: ["s1"], pages: [], failed: true },
    { type: "note", role: "", what: "核对第 1", sources: [], pages: [] },
  ]);
  expect(data("runs.json")).toMatchObject([{ id, roles: ["wiki-writer", "wiki-checker"], tokens: { input: 140, output: 20 } }]);
  expect(data("usage.json")).toMatchObject({ runs: 1, roles: { "wiki-writer": { turns: 1, input: 100, output: 10 }, "wiki-checker": { turns: 1, input: 40, output: 10 } } });
  expect(readFileSync(join(dir, "drafts/001-guide-start.md"), "utf8")).toContain("七天内能退。");
  expect(readdirSync(dir).sort()).toEqual(["calls.jsonl", "drafts", "events.jsonl", "memories.json", "nominations.json", "prompts", "runs.json", "timeline.json", "usage.json"]);
});

it("finds the materials and pages in a call and its result", () => {
  expect(touched({ source: "src:s1", query: "退款" }, "命中 [说明](src:s2#L1-L9)，见 [[project:guide/start|概览]]")).toEqual({ sources: ["s1", "s2#L1-L9"], pages: ["project:guide/start"] });
  expect(touched({ page: "guide/start", body: "按 `src:README.md#L2` 写" }, "")).toEqual({ sources: ["README.md#L2"], pages: ["guide/start"] });
});

it("says why there is no task text when the run had nothing left to do, instead of waiting for one", async () => {
  const app = await testApp(), world = { app, since: now(), signal: AbortSignal.timeout(20_000), soon: AbortSignal.timeout(20_000), done: () => Promise.reject(new Error("用不到")) };
  await startWorker(app);
  await expect(taskText(world, { kind: "distill", title: "挑提名", spaceId: "personal", userId: "owner", input: { nominations: ["dn-gone"] } })).rejects.toThrow(/「挑提名」没有走到给 AI 发任务那一步：.+/);
  stopWorker();
}, 30_000);
