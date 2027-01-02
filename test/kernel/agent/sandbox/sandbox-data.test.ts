import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { artifactPath, attachPath } from "../../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { run as dbRun } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { readProcess, SearchTimeout } from "../../../../src/context/search/read-process.ts";
import { testApp, until } from "../../../helpers.ts";

const support = sandboxSupport();
it.skipIf(!support.ok)("只读视图按空间提供代码、知识和已收取产物 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "data-home-"));
  vi.stubEnv("HOME", home);
  const app = await testApp(join(home, ".omem"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const file = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "sample"); };
  try {
    for (const id of ["one", "two"]) {
      const repo = join(app.home, "repos", "checkout-" + id);
      for (const name of ["code.txt", ".env", "untracked"]) file(join(repo, name));
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", ["-C", repo, "add", "code.txt", ".env"]);
      await createSpace(app, { id, name: id, rootPath: repo });
    }
    for (const id of ["one", "two"]) {
      const repo = join(app.home, "repos", "pulled", id + "-rev");
      file(join(repo, "src", "readme.txt"));
      file(join(repo, "draft.txt"));
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", ["-C", repo, "add", "src/readme.txt"]);
      await createSpace(app, { id: "pulled-" + id, name: "pulled-" + id, rootPath: repo });
    }
    file(join(app.home, "repos", "pulled", "private-note"));
    file(join(app.home, "artifacts", "published", "example.txt"));
    file(join(app.home, "secrets", "login"));
    file(join(app.runsDir, "old", "context.json"));
    file(join(app.runsDir, "old", "patches", "example.patch"));
    await dbRun(app.db, "insert into run_artifacts(id,key,run_id,space_id,name,kind,entry,source,created_at) values('published','test','old','two','example.txt','text','example.txt','check','0')");
    await createUser(app, { id: "reader", name: "reader" });
    await addMember(app, "one", "reader", "reader");
    await addMember(app, "pulled-one", "reader", "reader");
    await createUser(app, { id: "visitor", name: "visitor" });
    await addMember(app, "one", "visitor", "reader");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    for (const userId of ["owner", "reader", "visitor"]) {
      const { box } = await ownRun(app, profile, cwd, false, undefined, { userId });
      const script = [
        'cd "$1"', "test -f repos/checkout-one/code.txt", "test ! -w repos/checkout-one/code.txt",
        "test ! -e repos/checkout-one/.env", "test ! -e repos/checkout-one/untracked", "test ! -e omem.db",
        "test ! -e secrets/login", "test ! -e runs/old/context.json", "test -f library/one/SPACE.md",
        ...(userId === "visitor" ? ["test ! -e repos/pulled", "test ! -e repos/pulled/one-rev/src/readme.txt"]
          : ['test "$(cat repos/pulled/one-rev/src/readme.txt)" = sample', "test ! -e repos/pulled/one-rev/draft.txt",
            "test ! -e repos/pulled/private-note"]),
        ...(userId === "reader" ? ['test "$(ls -A repos/pulled)" = one-rev', "test ! -e repos/pulled/two-rev/src/readme.txt"] : []),
        ...(userId === "owner" ? ['test "$(cat repos/pulled/two-rev/src/readme.txt)" = sample', "test -r artifacts/published/example.txt", "test -r runs/old/patches/example.patch"]
          : ["test ! -e repos/checkout-two", "test ! -e library/two", "test ! -e artifacts/published", "test ! -e runs/old"]),
      ].join("\n");
      const child = await launchRun(profile, { ownSandbox: box }, (_, ownSandbox) =>
        launch("/bin/sh", ["-exc", script, "sh", app.home], { cwd, ownSandbox }));
      let errors = ""; child.stderr.on("data", b => errors += b);
      expect((await once(child, "close"))[0], errors).toBe(0);
    }
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("打开时才核对：重复收取的报告只对本人和获准成员可读，运行中新收的和重新收的也读得到，附件按材料权限，查不成不当成没有 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "artifact-view-"));
  vi.stubEnv("HOME", home);
  const app = await testApp(join(home, ".omem"));
  try {
    const cwd = join(home, "project");
    mkdirSync(cwd);
    await createSpace(app, { id: "reports", name: "报告" });
    for (const id of ["reader", "visitor"]) await createUser(app, { id, name: id });
    await addMember(app, "reports", "reader", "reader");
    const report = join(cwd, "report.txt");
    writeFileSync(report, "same report");
    const run = () => createRun(app, { kind: "agent", title: "交报告", spaceId: "reports", userId: "reader" });
    const submit = async (name: string) => attachPath(app, (await run()).id, name, [cwd], { by: "fixture", source: "agent" });
    const paths: string[] = [];
    for (let round = 0; round < 2; round++) {
      const result = await submit(report);
      expect(result.skipped).toEqual([]);
      paths.push(artifactPath(app, result.made[0]));
    }
    expect(statSync(paths[0]).nlink).toBe(2);
    expect(statSync(paths[1]).ino).toBe(statSync(paths[0]).ino);

    // A link beside an authorized entry has no publication record of its own.
    const unknown = join(dirname(paths[0]), "unknown.txt");
    linkSync(report, unknown);
    expect((await submit(report)).made).toEqual([]);
    const page = join(cwd, "site");
    mkdirSync(page);
    writeFileSync(join(page, "index.html"), "report");
    linkSync(report, join(page, "log.txt"));
    expect((await submit(page)).skipped[0]).toContain("log.txt");
    await createSpace(app, { id: "closed", name: "别的空间" });
    const attachment = async (name: string, space: string) => {
      writeFileSync(join(app.filesDir, name), name);
      await dbRun(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,?,'note',?,'示例','hash','','0','0')`, name, space, name);
      await dbRun(app.db, "insert into stored_file_refs(origin,ref,name,target) values('sources',?,?,?)", name, name, name);
      return join(app.filesDir, name);
    };
    const open = await attachment("00000000000000aa.txt", "reports"), closed = await attachment("00000000000000bb.txt", "closed");
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    app.config.agents.ownSandbox.mode = "require";

    // One that goes on while things change.
    const { box } = await ownRun(app, profile, cwd, false, undefined, { userId: "reader" });
    const child = await launchRun(profile, { ownSandbox: box }, (_, ownSandbox) => launch("/bin/sh", ["-ec", `
      test "$(ls "$5")" = "$(basename "$3")"; cat "$3" >/dev/null; test ! -e "$4"; test "$(ls "$6" | wc -l)" = 2
      test "$(cat "$1")" = "same report"
      echo ready; read again
      sleep 1.1; test "$(cat "$1")" = "same report"; test "$(cat "$again")" = "same report"
      echo more; read line
      sleep 11; if ls "$5" 2>err; then exit 3; fi; grep -qi "input/output error" err; cat "$3" >/dev/null
    `, "sh", ...paths, open, closed, app.filesDir, join(app.home, "artifacts")], { cwd, ownSandbox }));
    let said = "", failed = ""; child.stdout.on("data", b => said += b); child.stderr.on("data", b => failed += b);
    const over = once(child, "close");
    await until(() => said.includes("ready") || child.exitCode !== null, 20_000);
    // The first one's own file has other links by now: the same report from another folder.
    const copy = join(cwd, "copy", "report.txt");
    mkdirSync(dirname(copy));
    writeFileSync(copy, "same report");
    const third = await submit(copy);
    expect(statSync(paths[0]).nlink).toBe(3);
    child.stdin.write(artifactPath(app, third.made[0]) + "\n");
    await until(() => said.includes("more") || child.exitCode !== null, 20_000);
    const stuck = vi.spyOn(readProcess(app, "sandbox"), "request").mockRejectedValue(new SearchTimeout());
    child.stdin.end("\n");
    expect((await over)[0], said + failed).toBe(0);
    stuck.mockRestore();
    for (const userId of ["owner", "reader", "visitor"]) {
      const { box } = await ownRun(app, profile, cwd, false, undefined, { userId });
      const check = userId === "visitor"
        ? 'test ! -e "$1" && test ! -e "$2"'
        : 'test "$(cat "$1")" = "same report" && test "$(cat "$2")" = "same report"';
      const child = await launchRun(profile, { ownSandbox: box }, (_, ownSandbox) =>
        launch("/bin/sh", ["-ec", 'test ! -e "$3"; ' + check, "sh", ...paths, unknown], { cwd, ownSandbox }));
      let errors = ""; child.stderr.on("data", b => errors += b);
      expect((await once(child, "close"))[0], userId + " " + errors).toBe(0);
    }
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("受保护的命令装在数据目录里时，只读视图给它留挂载点，运行照常启动 " + (support.reason ?? ""), async () => {
  const { prepareRun } = await import("../../../../src/kernel/agent/run/runner.ts");
  const { revokeToolToken } = await import("../../../../src/agents/tools.ts");
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const home = mkdtempSync(join(tmpdir(), "data-gate-"));
  const app = await testApp(join(home, ".omem"));
  const cwd = join(home, "project"), tools = join(app.home, "service", "tools", "sample-1");
  for (const dir of [cwd, tools]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tools, "sample-guard"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", tools + ":" + process.env.PATH);
  app.config.agents.ownSandbox.mode = "require";
  app.config.security.operationRules = [{ id: "sample", revision: 1, enabled: true, action: "deny", match: { kind: "command", executable: "sample-guard" } }];
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  // The run's tools (and the command gate the wrapper asks) need omem listening.
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: null, profile, cwd });
  try {
    const box = prep.isolation.box!;
    expect(box.dataView).toBeTruthy();
    const child = launch("/bin/sh", ["-c", "sample-guard"], { cwd, ownSandbox: box, env: prep.mcp.env });
    let errors = ""; child.stderr.on("data", b => errors += b);
    // Before: bubblewrap could not make the wrapper's mount point inside the read-only view and nothing started.
    const [code] = await once(child, "close");
    expect(errors).not.toMatch(/Can't mkdir parents/);
    expect(code, errors).toBe(126);
  } finally { await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs(); app.db.close(); rmSync(home, { recursive: true, force: true }); }
}, 45000);
