import { seqFilter } from "../../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../../../../src/core/db.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { addMember, removeMember } from "../../../../src/core/users.ts";
import { canReadRun } from "../../../../src/kernel/identity/permissions.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import type { OwnSandbox } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxData } from "../../../../src/kernel/agent/sandbox/sandbox-data.ts";
import { readSandboxAssets } from "../../../../src/kernel/agent/sandbox/sandbox-assets.ts";
import { readProcess, SearchTimeout } from "../../../../src/context/search/read-process.ts";
import { testApp, until } from "../../../helpers.ts";
import { sandboxAssetsFixture } from "./sandbox-assets-fixture.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

async function setup() {
  const app = await testApp(mkdtempSync(join(tmpdir(), "sandbox-assets-")));
  apps.push(app);
  return sandboxAssetsFixture(app);
}

it("只读进程按空间和材料权限返回原件和已完成的压缩件，每次启动重新检查", async () => {
  const { app, source, view } = await setup();
  await source("public");
  await source("chat", "team", "space", "lark_messages");
  await source("hidden", "other");
  await source("private", "team", "restricted");
  await source("external", "team", "lark-access");
  await source("message", "team", "space", "messages");
  await source("deleted");
  await db.run(app.db, "update sources set deleted_at='1' where id='deleted'");
  await db.run(app.db, `insert into file_variants(original,status,file,mode,original_bytes,created_at) values
    ('public.png','done','small.png','auto',100,'0'), ('chat.png','pending','pending.png','auto',100,'0')`);
  expect((await view()).files.sort()).toEqual(["chat.png", "public.png", "small.png"]);
  expect(readProcess(app, "sandbox").pids).toHaveLength(1);
  expect(readProcess(app, "sql").pids).toHaveLength(0);
  await db.run(app.db, "insert into source_viewers(source_id,user_id,at) values('private','reader','0')");
  expect((await view()).files).toContain("private.png");
  await db.run(app.db, "delete from source_viewers where user_id='reader'");
  expect((await view()).files).not.toContain("private.png");
  await db.run(app.db, "update spaces set settings=? where id='team'", JSON.stringify({ larkAccess: true }));
  expect((await view()).files).toEqual([]);
  await db.run(app.db, "update spaces set settings='{}' where id='team'");
  await db.run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('reader','sources.view','space','team','deny','0','owner')`);
  expect((await view()).files).toEqual([]);
});

it("批量读取的产物与逐个核对运行权限一致，保留跨空间和无范围的区别", async () => {
  const { app, artifact, view } = await setup();
  const ids: string[] = [];
  for (const user of ["reader", "owner"]) {
    for (const scope of [null, [], ["team"], ["team", "other"]]) {
      const id = "sample-" + ids.length;
      ids.push(id);
      await artifact(id, user, scope);
    }
  }
  await artifact("other-space", "reader", ["other"], "other");
  for (const role of ["reader", "editor"]) {
    await addMember(app, "team", "reader", role);
    const expected = await seqFilter(ids, id => canReadRun(app, "reader", id));
    expect((await view()).artifacts.sort()).toEqual(expected);
  }
  expect((await view("owner")).artifacts.sort()).toEqual(["other-space", ...ids]);
});

it("空间超过 500 个时用单个列表参数，仍按材料和运行范围过滤", async () => {
  const { app, source, artifact, view } = await setup();
  await source("sample");
  await source("outside", "other");
  await source("private", "team", "restricted");
  await artifact("own", "reader", ["team"]);
  await artifact("mixed", "reader", ["team", "other"]);
  const request = vi.spyOn(readProcess(app, "sandbox"), "request");
  const expected = await view();
  const [job] = request.mock.calls[0];
  if (job.op !== "sandbox-assets" || !job.scope) throw new Error("缺少受限的沙箱查询");
  const spaces = [...Array.from({ length: 500 }, (_, i) => "unused-" + i), "team"];
  const actual = await readSandboxAssets(app.db, app.home, { ...job.scope, spaces, readable: spaces });
  expect(actual.files).toEqual(["sample.png"]);
  expect(actual.artifacts).toEqual(["own"]);
  expect(expected).toMatchObject(actual);
});

it("核对硬链接时计入其他空间的发布记录，只向调用者返回已授权的路径", async () => {
  const { app, artifact, view } = await setup();
  const entry = (id: string) => join(app.home, "artifacts", id, "sample.txt");
  for (const space of ["team", "other"]) {
    await artifact(space, "reader", [space], space);
    mkdirSync(join(app.home, "artifacts", space), { recursive: true });
  }
  await db.run(app.db, "update run_artifacts set sha='same'");
  writeFileSync(entry("team"), "示例");
  linkSync(entry("team"), entry("other"));
  expect(Object.keys((await view()).artifactLinks)).toEqual(["/artifacts/team/sample.txt"]);
  expect(Object.keys((await view("owner")).artifactLinks)).toHaveLength(2);
  linkSync(entry("team"), join(app.home, "unpublished"));
  expect((await view()).artifactLinks).toEqual({});
});

it("排队时撤权或只读进程超时，拒绝使用待挂载的清单", async () => {
  const { app, source, view } = await setup();
  await source("sample");
  const reader = readProcess(app, "sandbox");
  const request = vi.spyOn(reader, "request").mockRejectedValueOnce(new SearchTimeout());
  await expect(view()).rejects.toThrow("沙箱读取附件和产物失败");
  expect(request).toHaveBeenCalledTimes(1);
  const pending = view();
  await until(() => request.mock.calls.length > 1);
  await removeMember(app, "team", "reader");
  await expect(pending).rejects.toThrow("可读范围已变化");
  expect((await view()).files).toEqual([]);
});

it("清单尚未就绪就取消运行，或读取失败时，不启动后端也不改写启动计划", async () => {
  const { app, source } = await setup();
  await source("sample");
  const profile = agentProfileSchema.parse({ id: "fixture", command: "fixture", transport: "acp" });
  const dataView = await sandboxData(app, "reader");
  const ownSandbox = { dataView } as OwnSandbox;
  const start = vi.fn(() => { throw new Error("不应启动后端"); });
  const control = new AbortController();
  const cancelled = launchRun(profile, { ownSandbox, signal: control.signal }, start);
  control.abort(new Error("测试取消"));
  await expect(cancelled).rejects.toThrow("测试取消");
  vi.spyOn(readProcess(app, "sandbox"), "request").mockRejectedValueOnce(new SearchTimeout());
  await expect(launchRun(profile, { ownSandbox }, start)).rejects.toThrow("沙箱读取附件和产物失败");
  expect(start).not.toHaveBeenCalled();
  expect(ownSandbox.dataView).toBe(dataView);
});
