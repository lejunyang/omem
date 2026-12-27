import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { artifactInbox } from "../../../../../src/kernel/agent/run/artifacts.ts";
import { saveAttachment } from "../../../../../src/kernel/agent/run/attachments.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { runSendFile, type ToolContext } from "../../../../../src/agents/tools.ts";
import { createUser } from "../../../../../src/core/users.ts";
import { testApp } from "../../../../helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0)) done(); });

async function fixture() {
  const app = await testApp();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "send-file-")));
  cleanup.push(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const privateTmp = join(root, "tmp"), work = join(root, "work"), secret = join(root, "secret");
  for (const dir of [privateTmp, work, secret]) mkdirSync(dir);
  writeFileSync(join(privateTmp, "report.xlsx"), "x");
  writeFileSync(join(work, "chart.png"), "x");
  writeFileSync(join(secret, "key"), "x");
  symlinkSync(join(secret, "key"), join(privateTmp, "link"));
  const member = (await createUser(app, { id: "member", name: "小王" })).id;
  const ctx = async (userId: string, sandboxed: boolean): Promise<ToolContext> => {
    const runId = (await createRun(app, { kind: "ask", title: "导出表格", spaceId: "personal", userId })).id;
    return { app, runId, userId, spaceId: "personal", spaces: ["personal"], tools: new Set(), actor: "agent",
      ...(sandboxed ? { commandSandbox: { profile: {} as never, workspace: { ro: [], rw: [work], privateTmp } } } : {}) } as ToolContext;
  };
  return { app, privateTmp, work, secret, member, ctx };
}

it("沙箱里的运行发文件：/tmp 指本轮自己的临时目录，工作区按原路径", async () => {
  const { privateTmp, work, member, ctx } = await fixture();
  for (const user of ["owner", member]) {
    expect(await runSendFile(await ctx(user, true), "/tmp/report.xlsx")).toBe(join(privateTmp, "report.xlsx"));
    expect(await runSendFile(await ctx(user, true), join(work, "chart.png"))).toBe(join(work, "chart.png"));
    expect(await runSendFile(await ctx(user, true), "chart.png")).toBe(join(work, "chart.png"));
    await expect(runSendFile(await ctx(user, true), "/tmp/missing.xlsx")).rejects.toThrow("找不到文件");
  }
});

it("沙箱里的运行和成员的运行只发它看得到的文件：范围外的路径、主人 HOME 下的文件、指向外面的链接都被拒", async () => {
  const { app, secret, member, ctx } = await fixture();
  const ownerKey = join(homedir(), ".ssh", "id_ed25519");
  const hostKey = join(secret, "key");
  // A host path under /tmp names a missing file in the run's private /tmp. Other host paths fail the scope check.
  const denied = hostKey.startsWith("/tmp/")
    ? { status: 400, message: `找不到文件 ${hostKey}` }
    : { status: 403, message: expect.stringContaining("不在这次运行能发的位置") };
  for (const user of ["owner", member]) {
    const run = await ctx(user, true);
    await expect(runSendFile(run, "/tmp/secret/key")).rejects.toMatchObject({ status: 400, message: "找不到文件 /tmp/secret/key" });
    await expect(runSendFile(run, hostKey)).rejects.toMatchObject(denied);
    await expect(runSendFile(run, "/etc/hostname")).rejects.toThrow("只能发本轮 /tmp、工作区、$OMEM_ARTIFACTS");
    await expect(runSendFile(run, "/tmp/link")).rejects.toThrow("指向这次运行能发的位置以外的链接");
  }
  // A member's run outside a sandbox still cannot have the host send the owner's files.
  await expect(runSendFile(await ctx(member, true), ownerKey)).rejects.toThrow("不在这次运行能发的位置");
  await expect(runSendFile(await ctx(member, false), ownerKey)).rejects.toThrow("不在这次运行能发的位置");
  await expect(runSendFile(await ctx(member, false), hostKey)).rejects.toMatchObject({ status: 403, message: expect.stringContaining("不在这次运行能发的位置") });
  await expect(runSendFile(await ctx(member, false), join(app.home, "config.json"))).rejects.toThrow("不在这次运行能发的位置");
  await expect(runSendFile(await ctx(member, false), "/tmp/report.xlsx")).rejects.toThrow("不在这次运行能发的位置");
  // The owner's own run outside a sandbox reads this machine as before.
  expect(await runSendFile(await ctx("owner", false), hostKey)).toBe(hostKey);
});

it("成员的运行能发自己这次放进 $OMEM_ARTIFACTS 的文件和自己能读的 /api/files 文件", async () => {
  const { app, member, ctx } = await fixture();
  const run = await ctx(member, false);
  const inbox = artifactInbox(app, run.runId!);
  writeFileSync(join(inbox, "diff.xlsx"), "x");
  expect(await runSendFile(run, join(inbox, "diff.xlsx"))).toBe(join(realpathSync(inbox), "diff.xlsx"));
  const mine = await saveAttachment(app, Buffer.from("mine"), "mine.txt", "text/plain", member);
  const owners = await saveAttachment(app, Buffer.from("owner's"), "owner.txt", "text/plain", "owner");
  expect(await runSendFile(run, `/api/files/${mine.name}`)).toBe(join(app.filesDir, mine.name));
  await expect(runSendFile(run, `/api/files/${owners.name}`)).rejects.toThrow("找不到文件");
});
