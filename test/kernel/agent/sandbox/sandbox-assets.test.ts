import { afterEach, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../../../../src/core/db.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { canReadRun } from "../../../../src/kernel/identity/permissions.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import type { OwnSandbox } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxData } from "../../../../src/kernel/agent/sandbox/sandbox-data.ts";
import { readSandboxAssets } from "../../../../src/kernel/agent/sandbox/sandbox-assets.ts";
import { readProcess, SearchTimeout } from "../../../../src/context/search/read-process.ts";
import { testApp } from "../../../helpers.ts";
import { postgresPlan, sqlitePlan } from "../../../db-backends.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

function setup() {
  const app = testApp(mkdtempSync(join(tmpdir(), "sandbox-assets-")));
  apps.push(app);
  createUser(app, { id: "reader", name: "小林" });
  for (const id of ["team", "other"]) createSpace(app, { id, name: id });
  addMember(app, "team", "reader", "reader");
  function source(id: string, space = "team", visibility = "space", origin = "sources") {
    db.run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,visibility)
      values(?,?,'doc',?,'示例','hash','','0','0',?)`, id, space, id, visibility);
    db.run(app.db, "insert into stored_file_refs(origin,ref,name,target) values(?,?,?,?)", origin, id, id + ".png", id);
  }
  function artifact(id: string, user: string, scope: string[] | null, space = "team") {
    db.run(app.db, "insert into runs(id,kind,user_id,space_id,scope,created_at) values(?,'ask',?,?,?,'0')",
      id, user, space, scope && JSON.stringify(scope));
    db.run(app.db, `insert into run_artifacts(id,key,run_id,space_id,name,kind,entry,source,created_at)
      values(?,'test',?,?,'sample.txt','text','sample.txt','check','0')`, id, id, space);
  }
  const view = (user = "reader") => {
    const plan = sandboxData(app, user);
    if (!("load" in plan)) throw new Error("应通过只读进程准备沙箱");
    return plan.load();
  };
  return { app, source, artifact, view };
}

it("只读进程按空间和材料权限返回原件和已完成的压缩件，每次启动重新检查", async () => {
  const { app, source, view } = setup();
  source("public");
  source("chat", "team", "space", "lark_messages");
  source("hidden", "other");
  source("private", "team", "restricted");
  source("external", "team", "lark-access");
  source("message", "team", "space", "messages");
  source("deleted");
  db.run(app.db, "update sources set deleted_at='1' where id='deleted'");
  db.run(app.db, `insert into file_variants(original,status,file,mode,original_bytes,created_at) values
    ('public.png','done','small.png','auto',100,'0'), ('chat.png','pending','pending.png','auto',100,'0')`);
  expect((await view()).files.sort()).toEqual(["chat.png", "public.png", "small.png"]);
  expect(readProcess(app, "sandbox").pids).toHaveLength(1);
  expect(readProcess(app, "sql").pids).toHaveLength(0);
  db.run(app.db, "insert into source_viewers(source_id,user_id,at) values('private','reader','0')");
  expect((await view()).files).toContain("private.png");
  db.run(app.db, "delete from source_viewers where user_id='reader'");
  expect((await view()).files).not.toContain("private.png");
  db.run(app.db, "update spaces set settings=? where id='team'", JSON.stringify({ larkAccess: true }));
  expect((await view()).files).toEqual([]);
  db.run(app.db, "update spaces set settings='{}' where id='team'");
  db.run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('reader','sources.view','space','team','deny','0','owner')`);
  expect((await view()).files).toEqual([]);
});

it("批量读取的产物与逐个核对运行权限一致，保留跨空间和无范围的区别", async () => {
  const { app, artifact, view } = setup();
  const ids: string[] = [];
  for (const user of ["reader", "owner"]) {
    for (const scope of [null, [], ["team"], ["team", "other"]]) {
      const id = "sample-" + ids.length;
      ids.push(id);
      artifact(id, user, scope);
    }
  }
  artifact("other-space", "reader", ["other"], "other");
  for (const role of ["reader", "editor"]) {
    addMember(app, "team", "reader", role);
    const expected = ids.filter(id => canReadRun(app, "reader", id));
    expect((await view()).artifacts.sort()).toEqual(expected);
  }
  expect((await view("owner")).artifacts.sort()).toEqual(["other-space", ...ids]);
});

it("空间超过 500 个时用单个列表参数，仍按材料和运行范围过滤", async () => {
  const { app, source, artifact, view } = setup();
  source("sample");
  source("outside", "other");
  source("private", "team", "restricted");
  artifact("own", "reader", ["team"]);
  artifact("mixed", "reader", ["team", "other"]);
  const request = vi.spyOn(readProcess(app, "sandbox"), "request");
  const expected = await view();
  const [job] = request.mock.calls[0];
  if (job.op !== "sandbox-assets" || !job.scope) throw new Error("缺少受限的沙箱查询");
  const spaces = [...Array.from({ length: 500 }, (_, i) => "unused-" + i), "team"];
  const actual = readSandboxAssets(app.db, app.home, { ...job.scope, spaces, readable: spaces });
  expect(actual.files).toEqual(["sample.png"]);
  expect(actual.artifacts).toEqual(["own"]);
  expect(expected).toMatchObject(actual);
});

it("核对硬链接时计入其他空间的发布记录，只向调用者返回已授权的路径", async () => {
  const { app, artifact, view } = setup();
  const entry = (id: string) => join(app.home, "artifacts", id, "sample.txt");
  for (const space of ["team", "other"]) {
    artifact(space, "reader", [space], space);
    mkdirSync(join(app.home, "artifacts", space), { recursive: true });
  }
  db.run(app.db, "update run_artifacts set sha='same'");
  writeFileSync(entry("team"), "示例");
  linkSync(entry("team"), entry("other"));
  expect(Object.keys((await view()).artifactLinks)).toEqual(["/artifacts/team/sample.txt"]);
  expect(Object.keys((await view("owner")).artifactLinks)).toHaveLength(2);
  linkSync(entry("team"), join(app.home, "unpublished"));
  expect((await view()).artifactLinks).toEqual({});
});

it("排队时撤权或只读进程超时，拒绝使用待挂载的清单", async () => {
  const { app, source, view } = setup();
  source("sample");
  const reader = readProcess(app, "sandbox");
  const request = vi.spyOn(reader, "request").mockRejectedValueOnce(new SearchTimeout());
  await expect(view()).rejects.toThrow("沙箱读取附件和产物失败");
  expect(request).toHaveBeenCalledTimes(1);
  const pending = view();
  removeMember(app, "team", "reader");
  await expect(pending).rejects.toThrow("可读范围已变化");
  expect((await view()).files).toEqual([]);
});

it("清单尚未就绪就取消运行，或读取失败时，不启动后端也不改写启动计划", async () => {
  const { app, source } = setup();
  source("sample");
  const profile = agentProfileSchema.parse({ id: "fixture", command: "fixture", transport: "acp" });
  const dataView = sandboxData(app, "reader");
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

it("沙箱主线程不枚举附件和产物，批量 SQL 按空间和材料定位，运行增多不会多发查询", async () => {
  const { app, source, artifact, view } = setup();
  source("sample");
  db.tx(app.db, () => {
    for (let i = 0; i < 100; i++) {
      source("hidden-" + i, "other");
      artifact("run-" + i, "reader", ["team"]);
      artifact("foreign-" + i, "reader", ["other"], "other");
    }
  });
  const requests = vi.spyOn(readProcess(app, "sandbox"), "request");
  const all = vi.spyOn(db, "all"), one = vi.spyOn(db, "one");
  expect((await view()).artifacts).toHaveLength(100);
  const main = [...all.mock.calls, ...one.mock.calls].map(([, sql]) => sql);
  expect(main.filter(sql => /\b(?:stored_file_refs|run_artifacts|runs)\b/.test(sql) && !sql.includes("limit 1"))).toEqual([]);
  expect(requests).toHaveBeenCalledTimes(1);
  const [job] = requests.mock.calls[0];
  if (job.op !== "sandbox-assets") throw new Error("缺少沙箱查询");
  all.mockClear();
  one.mockClear();
  readSandboxAssets(app.db, app.home, job.scope);
  const statements = all.mock.calls.slice();
  expect(statements).toHaveLength(3);
  expect(one).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  const plan = (table: string, indexes: string[]) => {
    const [, sql, ...params] = statements.find(([, sql]) => sql.includes(table))!;
    return { sqlite: sqlitePlan(app.db, sql, ...params)?.join("\n"), postgres: postgresPlan(app.db, sql, params, indexes) };
  };
  const files = plan("stored_file_refs", ["sources_space_visibility", "stored_files_by_target"]);
  if (files.sqlite) {
    expect(files.sqlite).toMatch(/SEARCH sources USING COVERING INDEX sources_space_visibility \(space_id=\? AND deleted_at=\?\)/);
    expect(files.sqlite).toMatch(/SEARCH f USING COVERING INDEX stored_files_by_target \(target=\? AND origin=\?\)/);
  } else {
    // PostgreSQL can also choose the unique (space_id, uri) index for this step.
    expect(files.postgres).toMatch(/Index Cond: \(+space_id = /);
    expect(files.postgres).toMatch(/Index Cond: \(+target = readable\.id/);
  }
  const artifacts = plan("run_artifacts a", ["run_artifacts_space_run"]);
  if (artifacts.sqlite) expect(artifacts.sqlite).toMatch(/SEARCH a USING COVERING INDEX run_artifacts_space_run \(space_id=\?\)/);
  else expect(artifacts.postgres).toMatch(/Index Cond: \(+space_id = /);
});
