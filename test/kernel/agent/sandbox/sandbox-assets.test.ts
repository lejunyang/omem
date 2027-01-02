import { seqFilter } from "../../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../../../../src/core/db.ts";
import { addMember, removeMember } from "../../../../src/core/users.ts";
import { canReadRun } from "../../../../src/kernel/identity/permissions.ts";
import { sandboxData } from "../../../../src/kernel/agent/sandbox/sandbox-data.ts";
import { mayReadArtifact, mayReadFile, readSandboxAssets } from "../../../../src/kernel/agent/sandbox/sandbox-assets.ts";
import { readProcess, SearchTimeout } from "../../../../src/context/search/read-process.ts";
import { testApp } from "../../../helpers.ts";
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

it("列目录和逐个打开用同一套材料权限：原件、已完成的压缩件、受限和外部授权的文档，改了权限当场生效", async () => {
  const { app, source, list, opens } = await setup();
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
  const names = ["public", "chat", "hidden", "private", "external", "message", "deleted", "small", "pending", "unknown"].map(n => n + ".png").sort();
  const sees = async (expected: string[]) => {
    expect((await list("files")).names.sort()).toEqual(expected);
    expect((await opens("file", names)).open).toEqual(expected);
  };
  await sees(["chat.png", "public.png", "small.png"]);
  expect(readProcess(app, "sandbox").pids).toHaveLength(1);
  expect(readProcess(app, "sql").pids).toHaveLength(0);
  await db.run(app.db, "insert into source_viewers(source_id,user_id,at) values('private','reader','0')");
  await sees(["chat.png", "private.png", "public.png", "small.png"]);
  await db.run(app.db, "delete from source_viewers where user_id='reader'");
  await db.run(app.db, "update spaces set settings=? where id='team'", JSON.stringify({ larkAccess: true }));
  await sees([]);
  await db.run(app.db, "update spaces set settings='{}' where id='team'");
  await db.run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('reader','sources.view','space','team','deny','0','owner')`);
  await sees([]);
});

it("产物按运行权限给，和逐个核对一致，保留跨空间和无范围的区别；移出空间后不再给", async () => {
  const { app, artifact, list, opens } = await setup();
  const ids: string[] = [];
  for (const user of ["reader", "owner"]) {
    for (const scope of [null, [], ["team"], ["team", "other"]]) {
      const id = "sample-" + ids.length;
      ids.push(id);
      await artifact(id, user, scope);
    }
  }
  await artifact("other-space", "reader", ["other"], "other");
  const every = ["other-space", ...ids, "unknown"];
  for (const role of ["reader", "editor"]) {
    await addMember(app, "team", "reader", role);
    const expected = await seqFilter(ids, id => canReadRun(app, "reader", id));
    expect((await list("artifacts")).names.sort()).toEqual(expected);
    expect((await opens("artifact", every)).open).toEqual(expected);
  }
  expect((await list("artifacts", "owner")).names.sort()).toEqual(["other-space", ...ids]);
  expect((await opens("artifact", every, "owner")).open).toEqual(["other-space", ...ids]);
  await removeMember(app, "team", "reader");
  expect((await opens("artifact", every)).open).toEqual([]);
});

it("空间超过 500 个时用单个列表参数，仍按材料和运行范围过滤", async () => {
  const { app, source, artifact, list } = await setup();
  await source("sample");
  await source("outside", "other");
  await source("private", "team", "restricted");
  await artifact("own", "reader", ["team"]);
  await artifact("mixed", "reader", ["team", "other"]);
  const request = vi.spyOn(readProcess(app, "sandbox"), "request");
  await list("files");
  const [job] = request.mock.calls[0];
  if (job.op !== "sandbox-assets" || !job.scope) throw new Error("缺少受限的沙箱查询");
  const spaces = [...Array.from({ length: 500 }, (_, i) => "unused-" + i), "team"];
  const scope = { ...job.scope, spaces, readable: spaces };
  expect((await readSandboxAssets(app.db, app.home, scope, "files")).names).toEqual(["sample.png"]);
  expect((await readSandboxAssets(app.db, app.home, scope, "artifacts")).names).toEqual(["own"]);
  expect([await mayReadFile(app.db, scope, "sample.png"), await mayReadFile(app.db, scope, "outside.png")]).toEqual([true, false]);
  expect([await mayReadArtifact(app.db, app.home, scope, "own"), await mayReadArtifact(app.db, app.home, scope, "mixed")].map(a => a.allowed)).toEqual([true, false]);
});

it("核对硬链接时计入其他空间的发布记录，只向调用者返回已授权的路径", async () => {
  const { app, artifact, list, opens } = await setup();
  const entry = (id: string) => join(app.home, "artifacts", id, "sample.txt");
  for (const space of ["team", "other"]) {
    await artifact(space, "reader", [space], space);
    mkdirSync(join(app.home, "artifacts", space), { recursive: true });
  }
  await db.run(app.db, "update run_artifacts set sha='same'");
  writeFileSync(entry("team"), "示例");
  linkSync(entry("team"), entry("other"));
  const links = async (user: string) => {
    const { links } = await list("artifacts", user);
    expect((await opens("artifact", ["team", "other"], user)).links).toEqual(links);
    return Object.keys(links);
  };
  expect(await links("reader")).toEqual(["/artifacts/team/sample.txt"]);
  expect(await links("owner")).toHaveLength(2);
  linkSync(entry("team"), join(app.home, "unpublished"));
  expect(await links("reader")).toEqual([]);
});

it("准备沙箱时不查附件和产物，只读进程卡住也不影响；打开单个文件不经过它", async () => {
  const { app, source, list, opens } = await setup();
  await source("sample");
  const request = vi.spyOn(readProcess(app, "sandbox"), "request").mockRejectedValue(new SearchTimeout());
  const statements = [vi.spyOn(db, "all"), vi.spyOn(db, "one")];
  expect(await sandboxData(app, "reader")).toMatchObject({ spaces: expect.arrayContaining(["team"]) });
  expect(statements.flatMap(s => s.mock.calls).filter(([, sql]) => /stored_file_refs|run_artifacts/.test(sql))).toEqual([]);
  expect((await opens("file", ["sample.png"])).open).toEqual(["sample.png"]);
  expect(request).not.toHaveBeenCalled();
  await expect(list("files")).rejects.toThrow("检索通道超时");
});
