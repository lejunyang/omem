import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { App } from "../../../../src/core/app.ts";
import { testApp } from "../../../helpers.ts";
import { createUser } from "../../../../src/core/users.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { registerCredential, stopCredentialLogins } from "../../../../src/kernel/agent/credentials/credentials.ts";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { forgetPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";

// 成员的登录、供给和退出按账号目录的 POSIX 规范路径核对（accounts.ts accountStatePaths），这些只在 Linux / macOS 上跑：
// Windows 起不了成员沙箱，成员的凭据在那里本来就用不上；凭据声明的检查在 Windows 上照常跑。
export const posixIt = it.skipIf(process.platform === "win32");
export let app: App;
export let undo: (() => void)[];
beforeEach(async () => {
  app = await testApp(); undo = [];
  await createUser(app, { id: "ann", name: "成员 A" }); await createUser(app, { id: "bob", name: "成员 B" });
  setSandboxSupportForTests({ ok: true, bwrap: "/missing-fixture-bwrap" });
});
afterEach(async () => {
  vi.useRealTimers();
  stopCredentialLogins(); for (const fn of undo) fn();
  for (const id of ["credprobe", "nodecl"]) forgetPlugin(id);
  await new Promise(r => setImmediate(r));
  closeVault(app.home); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  setSandboxSupportForTests(undefined); vi.useRealTimers();
});
export async function add(overrides: Partial<CredentialDef> = {}) {
  const def: CredentialDef = { id: "sso", name: "示例授权", required: true,
    provides: { backends: ["traex"], commands: [{ name: "acme", state: [".acme/data"], readOnly: [{ subcommand: ["query"] }],
      resource: [{ match: { subcommand: ["query"] }, key: "db:{option.instance}" }], outcomes: { expired: [{ json: "$.code", equals: "EXPIRED" }] } }] },
    async login(ctx, show) { show({ url: "https://auth.example.test/device", code: "TEST-1234" }); await ctx.secret.set("fixture-secret-" + ctx.userId); return { user: ctx.userId + "@example.test", expiresAt: Date.now() + 3600_000 }; },
    async provide(ctx) { writeFileSync(join(ctx.home, ".acme/data", "login.json"), JSON.stringify({ user: ctx.userId })); },
    ...overrides,
  };
  undo.push(await registerCredential("sample", def, () => ({}), app));
  return def;
}
export async function until(fn: () => boolean | Promise<boolean>) { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error("状态未更新"); }

export async function reopen() {
  app.db.close();
  app = await App.open(app.home);
}
