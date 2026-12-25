import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { accountEntry, accountRun } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { sandboxCommand, sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createUser } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();
it.skipIf(!support.ok)("成员账号的沙箱看得到本次运行的临时目录：运行中交给它的附件能打开 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "member-run-home-"));
  vi.stubEnv("HOME", home);
  const app = await testApp();
  try {
    const profile = agentProfileSchema.parse({ id: "sample", command: process.execPath, transport: "acp",
      account: { owns: [".sample/backend"], dirs: [".sample/backend"] } });
    app.config.agents.profiles = [profile];
    await createUser(app, { id: "member", name: "示例成员" });
    const member = await accountRun(app, "member", accountEntry(app, profile.id)!);
    mkdirSync(member.home, { recursive: true });
    const cwd = join(app.home, "workspaces", "sample");
    mkdirSync(cwd, { recursive: true });
    // An explicit workspace must not implicitly grant access to the rest of the hidden data tree.
    const prepare = (rw: string[]) => sandboxCommand({ file: "/bin/true", prefix: [] }, [], {}, cwd, member, { ro: [], rw });
    expect(() => prepare([])).toThrow("没有挂载工作目录");
    const child = join(cwd, "child");
    mkdirSync(child);
    expect(() => prepare([child])).not.toThrow();
    expect(() => prepare([cwd])).not.toThrow();
    const scratch = join(app.runsDir, "r1", "scratch");
    const file = join(scratch, "files", "shot.jpg");
    const cat = (env: Record<string, string>) => {
      const c = sandboxCommand({ file: "/bin/cat", prefix: [] }, [file], env, cwd, member);
      return { run: () => spawnSync(c.file, c.args, { env: c.env, encoding: "utf8" }) };
    };
    // Without the run folder, omem's data folder stays hidden: the file does not exist inside.
    const hidden = cat({});
    mkdirSync(join(scratch, "files"), { recursive: true });
    writeFileSync(file, "image");
    const before = hidden.run();
    expect(before.status).not.toBe(0);
    expect(before.stderr).toContain("/bin/cat: " + file);
    expect(before.stderr).not.toContain("bwrap:");
    // The folder is bound at launch; a file omem copies in afterwards (runVisibleFile) is still visible.
    rmSync(scratch, { recursive: true, force: true });
    const visible = cat({ OMEM_RUN_DIR: scratch });
    mkdirSync(join(scratch, "files"), { recursive: true });
    writeFileSync(file, "image");
    const r = visible.run();
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("image");
    // Other runs' folders stay hidden.
    const other = join(app.runsDir, "r2", "scratch", "x.txt");
    mkdirSync(join(app.runsDir, "r2", "scratch"), { recursive: true });
    writeFileSync(other, "other");
    const c = sandboxCommand({ file: "/bin/cat", prefix: [] }, [other], { OMEM_RUN_DIR: scratch }, cwd, member);
    expect(() => execFileSync(c.file, c.args, { env: c.env, stdio: "pipe" })).toThrow();
  } finally {
    app.db.close();
    vi.unstubAllEnvs();
    rmSync(app.home, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
