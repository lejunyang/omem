import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureAccountHome, localAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { acquireSandboxTmp, forgetConversationFiles, pruneSandboxTmp } from "../../../../src/kernel/agent/sandbox/sandbox-tmp.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { takeSteering } from "../../../../src/loops/chat/steer.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { testApp, until } from "../../../helpers.ts";
import { run as dbRun } from "../../../../src/core/db.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { app.db.close(); rmSync(app.home, { force: true, recursive: true }); });

async function job(kind: Parameters<typeof createRun>[1]["kind"], input: Record<string, unknown> = {}) {
  return (await createRun(app, { userId: "owner", title: "示例", kind, input })).id;
}
async function retained(run: string, user = "owner", guest = false, sender?: string) {
  const tmp = await acquireSandboxTmp(app, run, user, guest, sender);
  tmp.release();
  return tmp.path;
}

it("按交办首轮共享助手和评审的文件，流程各阶段按事项，其他任务按运行", async () => {
  const code = await job("code", { itemId: "one", conversationId: "chat" });
  const round = await job("code", { continueFrom: code });
  const file = join(await retained(code), "交接");
  writeFileSync(file, "第一轮");
  for (const run of [round, await job("agent", { helperOf: round }), await job("review", { codeRunId: round })])
    expect(readFileSync(join(await retained(run), "交接"), "utf8")).toBe("第一轮");
  expect(await retained(await job("code"))).not.toBe(dirname(file));
  const stage = await retained(await job("flow-stage", { itemId: "one" }));
  expect(await retained(await job("flow-reconcile", { itemId: "one" }))).toBe(stage);
  expect(await retained(await job("flow-stage", { itemId: "two" }))).not.toBe(stage);
  expect(stage).not.toBe(dirname(file));
  expect(await retained(await job("heartbeat"))).not.toBe(await retained(await job("heartbeat")));
});

it("同名同事按发送者 ID 隔离，访客、本人、不同会话和运行互不复用", async () => {
  const turn = () => job("ask", { conversationId: "shared" });
  const guest = await retained(await turn(), "owner", true, "guest-a");
  expect(await retained(await turn(), "owner", true, "guest-a")).toBe(guest);
  expect(await retained(await turn(), "owner", true, "guest-b")).not.toBe(guest);
  expect(await retained(await turn())).not.toBe(guest);
  expect(await retained(await turn(), "owner", true)).not.toBe(await retained(await turn(), "owner", true));
  expect(await retained(await job("ask", { conversationId: "other" }), "owner", true, "guest-a")).not.toBe(guest);
  const standalone = () => job("guest", { senderId: "guest-a", chatId: "group" });
  expect(await retained(await standalone(), "owner", true)).toBe(await retained(await standalone(), "owner", true));
});

it("删掉会话时，这个会话里各人和访客的临时目录一起丢，在用的等这一轮结束", async () => {
  const turn = (conversationId: string) => job("ask", { conversationId });
  const own = await retained(await turn("chat"));
  const member = await retained(await turn("chat"), "member");
  const guest = await retained(await turn("chat"), "owner", true, "guest-a");
  const other = await retained(await turn("other"));
  const code = await retained(await job("code", { conversationId: "chat" }));
  const busy = await acquireSandboxTmp(app, await turn("chat"), "busy", false);
  await forgetConversationFiles(app.home, "chat");
  expect([own, member, guest, other, code, busy.path].map(p => existsSync(p))).toEqual([false, false, false, true, true, true]);
  busy.release();
  await until(() => !existsSync(busy.path));
  expect(existsSync(busy.path)).toBe(false);
});

it("同事的消息只并入自己正在使用临时目录的会话轮次", async () => {
  const chat = { channel: "lark", chatId: "group", isGroup: true, mergeMs: 0, text: "示例", asker: "同名" };
  const a = await receive(app, { userId: "owner", ...chat, askerId: "guest-a" });
  const same = await receive(app, { userId: "owner", ...chat, askerId: "guest-a" });
  expect(same.runId).toBe(a.runId);
  await dbRun(app.db, "update runs set status='running' where id=?", a.runId);
  const b = await receive(app, { userId: "owner", ...chat, askerId: "guest-b" });
  expect(b.runId).not.toBe(a.runId);
  expect(await takeSteering(app, a.runId!)).toBeNull();
});

it.skipIf(process.platform !== "linux")("按最近使用清理过期和超量目录，保留活跃目录及符号链接的宿主目标", async () => {
  const old = await retained(await job("heartbeat"));
  const recent = await retained(await job("heartbeat"));
  const expired = await retained(await job("heartbeat"));
  const target = join(app.home, "keep");
  writeFileSync(target, "保留");
  const locked = join(expired, "locked");
  mkdirSync(locked);
  symlinkSync(target, join(locked, "link"));
  chmodSync(locked, 0);
  for (const path of [old, recent]) writeFileSync(join(path, "large"), Buffer.alloc(700 * 1024, 1));
  const at = Date.now();
  for (const [path, age] of [[old, 3000], [recent, 2000], [expired, 20000]] as const)
    utimesSync(dirname(path), new Date(at - age), new Date(at - age));
  const id = await job("code");
  const first = await acquireSandboxTmp(app, id, "owner", false);
  const second = await acquireSandboxTmp(app, id, "owner", false);
  first.release();
  await pruneSandboxTmp(app.home, 1024 * 1024, 10000);
  expect([old, recent, expired, second.path, target].map(p => existsSync(p))).toEqual([false, true, false, true, true]);
  second.release();
  await pruneSandboxTmp(app.home, 0);
  expect(existsSync(second.path)).toBe(false);
  expect(existsSync(recent)).toBe(false);
});

it.skipIf(process.platform !== "linux")("回收含只读模块和可写下载缓存的临时目录", async () => {
  const files = await retained(await job("heartbeat"));
  for (let i = 0; i < 24; i++) {
    const dir = join(files, "go-mod", i % 2 ? "cache" : "example.test", String(i));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "go.mod"), "module example.test/sample");
    if (!(i % 2)) chmodSync(dir, 0o555);
  }
  await pruneSandboxTmp(app.home, 0);
  expect(readdirSync(dirname(dirname(files)))).toEqual([]);
});

it.skipIf(!sandboxSupport().ok)("本人和成员自有账号在真实沙箱里按会话续用，执行器用同一个 /tmp", async () => {
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const member = (await createUser(app, { id: "member", name: "示例成员" })).id;
  await ensureAccountHome(app, member);
  const memberProfile = { ...profile, ownAccount: await localAccount(app, member, profile.id) };
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.ownSandbox.mode = "require";
  const cwd = join(app.home, "workspaces", "example");
  mkdirSync(cwd, { recursive: true });
  async function turn(user: string, script: string) {
    const runId = await job("ask", { conversationId: "shared" });
    const account = user === member;
    const prep = await prepareRun(app, { actor: { role: "assistant" }, userId: user, spaceId: personalSpaceId(user), cwd: account ? "/tmp" : cwd, runId, profile: account ? memberProfile : profile });
    try {
      const executor = (await toolContextForToken(app, prep.token))!.commandSandbox!;
      // The protected commands omem runs for it (command-executor.ts) see the same /tmp.
      expect(executor.workspace.privateTmp).toBe(prep.isolation.box?.plan.privateTmp ?? prep.workspace?.privateTmp);
      const child = launch("/bin/sh", ["-ec", script, "sh", join("/tmp", basename(app.home) + "-marker")], { cwd: prep.cwd, ownSandbox: prep.isolation.box, sandbox: account ? memberProfile.ownAccount : undefined, workspace: prep.workspace });
      let err = "";
      child.stderr.on("data", chunk => err += chunk);
      expect((await once(child, "close"))[0], err).toBe(0);
    } finally { await revokeToolToken(prep.token); }
  }
  await turn("owner", 'echo owner > "$1"');
  await turn(member, 'test ! -e "$1"; echo member > "$1"');
  await turn("owner", 'test "$(cat "$1")" = owner');
  await turn(member, 'test "$(cat "$1")" = member');
});
