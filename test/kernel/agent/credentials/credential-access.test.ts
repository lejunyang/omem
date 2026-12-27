import { mkdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { recordAccess, whoCan } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { precheckCredential } from "../../../../src/kernel/agent/credentials/credential-hooks.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialMethod } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { testApp, until } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const kind = "demo:account";
let unregister: (() => void) | undefined;
beforeEach(async () => {
  app = await testApp();
  for (const id of ["reader", "lender", "private"]) await createUser(app, { id, name: "成员" + id });
});
afterEach(() => { unregister?.(); unregister = undefined; app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
async function hold(user: string, sharing: object) {
  if (user !== "owner") mkdirSync(accountHome(app, user), { recursive: true });
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", user, kind, JSON.stringify(sharing));
}

it("按资源、种类和开放范围返回最新权限，申请链接同样受范围和三十天限制", async () => {
  await hold("lender", { scope: "members", members: ["reader"] });
  await hold("private", { scope: "self" });
  await recordAccess(app, kind, "db:a", "reader", false, "run-a", "https://example.test/apply");
  await recordAccess(app, kind, "db:a", "reader", true, "run-b");
  await recordAccess(app, kind, "db:a", "lender", true, "run-b");
  await recordAccess(app, kind, "db:a", "private", false, "run-c", "https://example.test/private");
  await recordAccess(app, "other", "db:a", "reader", false, "run-old");
  await run(app.db, "update credential_access set observed_at='2000-01-01' where kind='other'");
  const data = await whoCan(app, "reader", null, "db:a");
  expect(data.allowed.map(r => r.name).sort()).toEqual(["成员lender", "成员reader"]);
  expect(data.denied).toEqual([]);
  expect(data.applyUrl).toBe("https://example.test/apply");
  expect((await whoCan(app, "owner", null, "db:a", kind)).denied[0]?.name).toBe("成员private");
  await run(app.db, "update credential_access set apply_at='2000-01-01' where user_id='reader'");
  expect((await whoCan(app, "reader", null, "db:a", kind)).applyUrl).toBeNull();
});

// 插件回调在成员 HOME 中校验 POSIX 账号目录。
it.skipIf(process.platform === "win32")("预检优先用发起人的身份，缺登录仅 auto 借用；最多五人并发二，未知不落库", async () => {
  let active = 0, peak = 0;
  const calls: { holder: string; target: string }[] = [];
  unregister = await registerCredential("demo", { id: "account", name: "示例", provides: {}, async login(ctx) { return { user: ctx.userId }; },
    async precheck(ctx, req) {
      calls.push({ holder: ctx.userId, target: req.user });
      peak = Math.max(peak, ++active);
      // The first stays until there is a second: how soon that one asks depends on the database.
      if (calls.length === 1) await until(() => peak > 1); else await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { allowed: req.user === "owner" ? null : false, applyUrl: "https://example.test/apply" };
    },
  }, () => ({}), app);
  for (let i = 0; i < 6; i++) { await createUser(app, { id: "member-" + i, name: "成员 " + i }); await hold("member-" + i, { scope: "all" }); }
  await hold("reader", { scope: "self" });
  const data = await whoCan(app, "reader", null, "db:a", kind);
  expect(calls).toHaveLength(5);
  expect(peak).toBe(2);
  expect(calls.every(c => c.holder === "reader")).toBe(true);
  expect(data.denied).toHaveLength(4);
  await whoCan(app, "reader", null, "db:a", kind);
  expect(calls).toHaveLength(5);
  await run(app.db, "update credential_holds set state='missing' where user_id='reader'");
  await whoCan(app, "reader", null, "db:b", kind);
  expect(calls.slice(5).map(c => c.holder)).toEqual(Array(5).fill("owner"));
  for (const mode of ["off", "confirm"] as const) { app.config.credentials.lending = mode; await whoCan(app, "reader", null, "new", kind); }
  expect(calls).toHaveLength(10);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.precheck'")).toHaveLength(10);
});

it("预检带上被查的人上次登录的账号名和 omem 里的邮箱，不知道的不给", async () => {
  const seen: unknown[] = [];
  unregister = await registerCredential("demo", { id: "account", name: "示例", provides: {}, async login(ctx) { return { user: ctx.userId }; },
    async precheck(_ctx, req) { seen.push(req); return { allowed: null }; },
  }, () => ({}), app);
  await createUser(app, { id: "mailer", name: "小王", email: "Xiao.Wang@example.test" });
  await run(app.db, "insert into credential_holds(user_id,kind,state,account_name,sharing) values(?,?,'expired','xiaowang',?)", "mailer", kind, JSON.stringify({ scope: "self", members: [] }));
  const method = credentialMethod(kind)!;
  await precheckCredential(app, "owner", method, "db:a", "mailer");
  await precheckCredential(app, "owner", method, "db:a", "reader");
  expect(seen).toEqual([
    { resource: "db:a", user: "mailer", account: "xiaowang", email: "xiao.wang@example.test" },
    { resource: "db:a", user: "reader" },
  ]);
});
