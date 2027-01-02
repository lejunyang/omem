import { expect, it, onTestFinished, vi } from "vitest";
import { findLarkDoc } from "../../src/adapters/channels/lark/docs/links.ts";
import { readProcess } from "../../src/context/search/read-process.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import * as db from "../../src/core/db.ts";
import { addRunEvent, createRun } from "../../src/kernel/agent/run/runs.ts";
import { mayReadArtifact, mayReadFile, readSandboxAssets } from "../../src/kernel/agent/sandbox/sandbox-assets.ts";
import { diag, toolLatency } from "../../src/kernel/peers/peer-exec.ts";
import { existingChatSpace } from "../../src/kernel/identity/capture-space.ts";
import { postgresPlan, queryPlan, sqlitePlan } from "../db-backends.ts";
import { sqliteTestApp, testApp } from "../helpers.ts";
import { sandboxAssetsFixture } from "../kernel/agent/sandbox/sandbox-assets-fixture.ts";

async function openApp(create = testApp) {
  const app = await create();
  onTestFinished(() => {
    vi.restoreAllMocks();
    app.db.close();
  });
  return app;
}

it("沙箱主线程不枚举附件和产物，批量 SQL 按空间和材料定位，运行增多不会多发查询", async () => {
  const { app, source, artifact, list } = await sandboxAssetsFixture(await openApp());
  await source("sample");
  await db.tx(app.db, async () => {
    for (let i = 0; i < 100; i++) {
      await source("hidden-" + i, "other");
      await artifact("run-" + i, "reader", ["team"]);
      await artifact("foreign-" + i, "reader", ["other"], "other");
    }
  });
  const requests = vi.spyOn(readProcess(app, "sandbox"), "request");
  const all = vi.spyOn(db, "all"), one = vi.spyOn(db, "one");
  expect((await list("artifacts")).names).toHaveLength(100);
  expect((await list("files")).names).toEqual(["sample.png"]);
  const main = [...all.mock.calls, ...one.mock.calls].map(([, sql]) => sql);
  expect(main.filter(sql => /\b(?:stored_file_refs|run_artifacts|runs)\b/.test(sql))).toEqual([]);
  expect(requests).toHaveBeenCalledTimes(2);
  const [job] = requests.mock.calls[0];
  if (job.op !== "sandbox-assets") throw new Error("缺少沙箱查询");
  all.mockClear();
  one.mockClear();
  for (const folder of ["artifacts", "files"] as const) await readSandboxAssets(app.db, app.home, job.scope, folder);
  const statements = all.mock.calls.slice();
  expect(statements).toHaveLength(3);
  expect(one).not.toHaveBeenCalled();
  // Opening one starts from its name, however many the space has.
  expect(await mayReadFile(app.db, job.scope, "sample.png")).toBe(true);
  expect(await mayReadArtifact(app.db, app.home, job.scope, "run-1")).toMatchObject({ allowed: true });
  const opened = one.mock.calls.slice();
  expect(opened).toHaveLength(2);
  vi.restoreAllMocks();
  const plan = async (table: string, indexes: string[], from: typeof statements = statements) => {
    const [, sql, ...params] = from.find(([, sql]) => sql.includes(table))!;
    return { sqlite: (await sqlitePlan(app.db, sql, ...params))?.join("\n"), postgres: await postgresPlan(app.db, sql, params, indexes) };
  };
  const files = await plan("stored_file_refs", ["sources_space_visibility", "stored_files_by_target"]);
  if (files.sqlite) {
    expect(files.sqlite).toMatch(/SEARCH sources USING COVERING INDEX sources_space_visibility \(space_id=\? AND deleted_at=\?\)/);
    expect(files.sqlite).toMatch(/SEARCH f USING COVERING INDEX stored_files_by_target \(target=\? AND origin=\?\)/);
  } else {
    // PostgreSQL can also choose the unique (space_id, uri) index for this step.
    expect(files.postgres).toMatch(/Index Cond: \(+space_id = /);
    expect(files.postgres).toMatch(/Index Cond: \(+target = readable\.id/);
  }
  const artifacts = await plan("run_artifacts a", ["run_artifacts_space_run"]);
  if (artifacts.sqlite) expect(artifacts.sqlite).toMatch(/SEARCH a USING COVERING INDEX run_artifacts_space_run \(space_id=\?\)/);
  else expect(artifacts.postgres).toMatch(/Index Cond: \(+space_id = /);
  const file = await plan("stored_file_refs", ["stored_files_by_name"], opened);
  if (file.sqlite) {
    expect(file.sqlite).toMatch(/SEARCH f USING (?:COVERING )?INDEX stored_files_by_name \(name=\? AND origin=\?\)/);
    expect(file.sqlite).toMatch(/SEARCH sources USING INDEX \w+ \(id=\?\)/);
  } else expect(file.postgres).toMatch(/Index Cond: \(+name = /);
  const one_ = await plan("run_artifacts a", [], opened);
  if (one_.sqlite) expect(one_.sqlite).toMatch(/SEARCH a USING INDEX \w+ \(id=\?\)/);
});

it("从已有副本查会话归属只做一次定位，不读聊天正文所在的页", async () => {
  const app = await openApp();
  const save = (chat: string, text: string) => upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${chat}`, title: "项目 A 的消息", text });
  await save("oc_history", "处理进度");
  const calls = vi.spyOn(db, "all");
  async function locate() {
    calls.mockClear();
    expect(await existingChatSpace(app, "lark", "oc_history", "owner")).toBe("personal");
    const matches = calls.mock.calls.filter(([, sql]) => sql.includes("from sources"));
    expect(matches).toHaveLength(1);
    return matches[0];
  }
  await locate();
  await save("oc_history", "处理进度\n".repeat(1500));
  for (let i = 0; i < 20; i++) await save(`oc_other_${i}`, "其他会话");
  const [, sql, ...params] = await locate();
  const { sqlite } = await queryPlan(app.db, sql, params, ["sources_uri_route"]);
  if (sqlite) {
    expect(sqlite).toMatch(/SEARCH s USING COVERING INDEX sources_uri_route \(uri=\? AND deleted_at=\?\)/);
    expect(sqlite).not.toContain("TEMP B-TREE");
  }
});

it("文档查重在 SQLite 按当前空间和迁出空间分别定位", async () => {
  const app = await openApp(sqliteTestApp);
  const request = vi.spyOn(readProcess(app, "documents"), "request");
  await findLarkDoc(app, "team", "https://tenant.larkoffice.com/wiki/K1", true);
  const [job] = request.mock.calls[0];
  if (job.op !== "sql") throw new Error("缺少文档查询");
  const plan = (await sqlitePlan(app.db, job.sql, ...job.params))?.join("\n");
  expect(plan).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_doc_lookup \(space_id=\?\)/);
  expect(plan).toMatch(/SEARCH source_locations .*\(origin_space=\?\)/);
});

it("并发诊断在独立进程计数和汇总工具事件，只读取一次耗时，后续只复用汇总", async () => {
  const app = await openApp();
  const run = await createRun(app, { userId: "owner", kind: "ingest", title: "示例" });
  for (let i = 0; i < 8; i++) {
    await addRunEvent(app, run.id, "tool", { title: "mcp__omem__search", ms: 20 });
    await addRunEvent(app, run.id, "tool-call", { name: "search", phase: "end", ms: 30 + i, ok: true });
  }
  const expected = await toolLatency(app);
  const reader = readProcess(app, "diagnostics");
  const request = vi.spyOn(reader, "request");
  const reports = await Promise.all([diag(app), diag(app)]);
  for (const report of reports) {
    expect(report.toolLatency).toEqual(expected);
    expect(report.counts).toEqual({ sources: 0, chatMessages: 0, memories: 0, memoriesPendingReview: 0, items: 0, runsQueued: 1, runsRunning: 0 });
  }
  expect(reader.pids).toHaveLength(1);
  expect(readProcess(app, "sql").pids).toEqual([]);
  await addRunEvent(app, run.id, "tool-call", { name: "search", phase: "end", ms: 55, ok: true });
  expect((await diag(app)).toolLatency).toEqual({ ...expected, cachedAt: expect.any(String) });
  expect(request.mock.calls.filter(([job]) => job.op === "tool-latency")).toEqual([[{ op: "tool-latency" }, 5000]]);
  expect(request.mock.calls.filter(([job]) => job.op === "sql" && job.stage === "diagnostic-counts")).toHaveLength(3);
});
