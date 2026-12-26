import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import "../../../../src/main.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { evalsDir } from "../../../../src/loops/improve/evals/cases.ts";
import { listResults, openResult, type Line } from "../../../../src/loops/improve/worlds/results.ts";
import { testApp } from "../../../helpers.ts";

it("shows the owner, and nobody else, what is in the data directory", async () => {
  const app = await testApp(), dir = evalsDir(app), token = (id: string) => createApiToken(app, id, "测试"), owner = await token("owner"), member = await token((await createUser(app, { name: "小林" })).id);
  const line = (key: string, group: string): Line => ({ key, label: key, group, unit: "share", better: "more", setups: [{ mean: 1, low: 1, high: 1, runs: 1 }], compared: [] });
  const done = openResult(dir, { kind: "wiki", title: "从头写", world: "w1", at: "2026-03-02T00:00:00.000Z", setups: ["现在"] }), products = join(done.replay("写", "现在", 1), "products");
  mkdirSync(products, { recursive: true });
  writeFileSync(join(products, "timeline.json"), "[]");
  done.finish({ lines: [line("答对", "考试"), line("页数", "花了多少")], notes: ["留意"], report: {}, markdown: "# 报告\n" });
  writeFileSync(join(app.home, "secret.txt"), "别的");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const at = `/api/evals/results/${done.id}`, get = async (url: string, token = owner) => { const r = await server.inject({ url, headers: { authorization: `Bearer ${token}` } }); return [r.statusCode, r.json()] as const; };
    expect(await get("/api/evals/results")).toMatchObject([200, { kinds: { wiki: "从头写 Wiki" }, results: [{ id: done.id, main: [{ key: "答对" }], notes: 1, replays: 1 }] }]);
    expect(await get(at)).toMatchObject([200, { kindLabel: "从头写 Wiki", report: "# 报告\n", lines: [{}, {}], replays: [{ dir: "replays/001" }] }]);
    expect(await get(`${at}/file?path=${encodeURIComponent("replays/001/products/timeline.json")}`)).toEqual([200, { text: "[]" }]);
    expect((await get(`${at}/file?path=${encodeURIComponent("../../../secret.txt")}`))[0]).toBe(404);
    expect((await get("/api/evals/results/e0000000"))[0]).toBe(404);
    for (const url of ["/api/evals/results", at, `${at}/file?path=report.md`]) expect((await get(url, member))[0]).toBe(403);
    expect((await server.inject({ method: "DELETE", url: at, headers: { authorization: `Bearer ${owner}` } })).json()).toEqual({ ok: true });
    expect([existsSync(done.dir), listResults(dir)]).toEqual([false, []]);
  } finally { await server.close(); }
});
