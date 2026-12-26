import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";
import { createRun, __testHandlers, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { setDisabledModules } from "../../../src/kernel/modules/switch.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setDisabledModules([]);
  vi.restoreAllMocks();
  apps.splice(0).forEach(app => app.db.close());
});
async function setup() {
  const app = await testApp(); apps.push(app);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "项目 A 的检查已经完成。", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, model, handle };
}
it.each([false, true])("简报经知识库读取扩展取原文，模块关闭=%s", async disabled => {
  const { app, handle, model } = await setup();
  await run(app.db, "insert into lark_kb_reads(space_id,kb_id,at,read) values(?,?,?,?)", "personal", "kb-demo", new Date().toISOString(), 3);
  if (disabled) setDisabledModules(["lark"]);
  const job = await createRun(app, { kind: "brief", userId: "owner", spaceId: "personal", title: "简报", input: {} });
  await handle(job);
  const text = model.mock.calls[0][1].task;
  if (disabled) expect(text).not.toContain("从飞书知识库读了");
  else expect(text).toContain("飞书知识库：上次简报以来从飞书知识库读了 3 篇");
});
