// Untransformed production entry point; the test parent applies the real preset before opening this library.
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boot } from "../../../../src/main.ts";
import { toolList } from "../../../../src/agents/tools.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { one } from "../../../../src/core/db.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { moduleEnabled } from "../../../../src/kernel/modules/switch.ts";
import { itemFlow } from "../../../../src/loops/flows/store.ts";

const [home, mode] = process.argv.slice(2);
const { app, server } = await boot(home, { background: false, quiet: true, host: "127.0.0.1", port: 0 });
try {
  assert.equal(moduleEnabled("flows"), true);
  assert.equal(moduleEnabled("studies"), mode === "reopened");
  const { statusCode, json } = await server.inject("/api/flows");
  assert.equal(statusCode, 200);
  const files = json().flows as { id: string; definition: unknown; raw: string; problem?: string }[];
  const names = files.map((f) => f.id);
  assert(names.includes("delivery"));
  const builtin = join(app.libraryDir, "_flows", "study.yaml");
  assert.equal(existsSync(builtin), mode === "reopened");
  assert.equal(names.includes("study"), mode === "reopened");
  assert.equal(toolList().some(t => t.name === "propose_directions"), mode === "reopened");
  if (mode !== "fresh") {
    const template = files.find(f => f.id === "user-study");
    assert(template?.definition, template?.problem);
    assert.equal(template.raw, readFileSync(join(app.libraryDir, "_flows", "user-study.yaml"), "utf8"));
    const item = upsertItem(app, undefined, { title: "验证示例研究", kind: "watch", spaceId: "personal" }, "user");
    const api = `/api/items/${item.id}`;
    const study = await server.inject(api + "/study");
    assert.equal(study.statusCode, mode === "reopened" ? 200 : 404);
    const body = (method: "POST" | "PUT", url: string, payload: Record<string, string>) => server.inject({ method, url, payload });
    const validate = await body("POST", "/api/flows/validate", { yaml: template.raw });
    assert.equal(validate.json().ok, true, validate.body);
    if (mode === "old") {
      const before = one<{ n: number }>(app.db, "select count(*) n from runs")!.n;
      const denied = await body("POST", api + "/flow", { flow: "user-study" });
      assert.equal(denied.statusCode, 409, denied.body);
      assert.match(denied.json().error, /研究功能不可用/);
      assert.equal(itemFlow(app, item.id), null);
      assert.equal(one<{ n: number }>(app.db, "select count(*) n from runs")?.n, before);
      const rejected = await body("PUT", "/api/flows/another-study", { yaml: template.raw.replace(/^id: user-study$/m, "id: another-study") });
      assert.equal(rejected.statusCode, 400, rejected.body);
      assert.match(rejected.json().error, /研究功能不可用/);
      const updated = template.raw.replace("研究：给一个项目找问题和改进点", "研究：留存的示例");
      const saved = await body("PUT", "/api/flows/user-study", { yaml: updated });
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(readFileSync(join(app.libraryDir, "_flows", "user-study.yaml"), "utf8"), updated);
      const ordinary = await body("POST", api + "/flow", { flow: "user-local" });
      assert.equal(ordinary.statusCode, 200, ordinary.body);
      assert.equal(itemFlow(app, item.id)?.id, "user-local");
    }
  }
  console.log("真实启动与研究模块边界通过");
} finally {
  stopWorker();
  releaseAll();
  await server.close();
  app.db.close();
}
process.exit(0);
