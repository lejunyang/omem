import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { saveOperationRules } from "../../../src/kernel/agent/commands/operation-policy.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { auditLabel, auditRows, OP_VERB } from "../../../src/kernel/identity/audit-view.ts";
import { audit } from "../../../src/kernel/identity/permissions.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

const servers: FastifyInstance[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function seed() {
  const app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
  await createUser(app, { id: "wang", name: "小王" });
  await addMember(app, "shop", "wang", "editor");
  await upsertSource(app, { spaceId: "shop", kind: "chat", uri: "lark:oc_demo", title: "退款答疑群", text: "x" });
  await saveOperationRules(app, [{ id: "mr", revision: 1, enabled: true, title: "建合并请求前问本人", match: { kind: "command", executable: "acme", subcommand: ["mr", "create"] }, action: "approve", approval: { approver: "owner", waitSeconds: 60 } }]);
  // Oldest first, as they would be written.
  await audit(app, "owner", "space.member", "shop", { user: "wang", role: "editor" });
  await audit(app, "agent", "lark.mention-reply", "oc_demo", { runId: "r0maaaaaaaaaaaaaaaaa", by: "auto", text: "周四上线后生效。" });
  await audit(app, "owner", "lark.mention-reply.drop", "oc_demo", { reason: "对方撤回了问题" });
  await audit(app, "wang", "command.approve", "acme", { kind: "command", member: "wang", runId: "r0mbbbbbbbbbbbbbbbbb", ruleId: "mr", action: "approve", result: "策略判定", commandLine: "acme mr create" });
  await audit(app, "owner", "command.approve", "acme", { kind: "command", member: "wang", ruleId: "mr", approver: "本人", result: "本人 批准" });
  await audit(app, "wang", "tool.deny", "lark_send", { kind: "tool", member: "wang", ruleId: "gone", action: "deny", result: "denied" });
  await audit(app, "owner", "connection.add", "owner", { provider: "connect-github" });
  await audit(app, "owner", "something.new", "whatever", { result: "照原样" });
  return app;
}

it("目标是一次运行时显示它的标题并能点过去", async () => {
  const app = await testApp();
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款按已发货行分摊" });
  await audit(app, "owner", "share.review", r.id, { share: "sh1" });
  expect((await auditRows(app, "owner")).rows[0]).toMatchObject({ text: "分享评审", target: "退款按已发货行分摊", runId: r.id });
});

it("每一行用人话说：谁、做了什么、对谁、结果怎样；按类分组，新的在前", async () => {
  const app = await seed();
  const { rows, more } = await auditRows(app, "owner");
  expect(more).toBe(false);
  expect(rows.map((r) => [r.group, r.actor, r.text, r.target, r.result, r.tone, r.rule])).toEqual([
    ["other", "你", "something.new", "whatever", "照原样", null, null],
    ["other", "你", "连接应用", "", "connect-github", null, null],
    ["ops", "小王的运行", "工具 · 拒绝", "lark_send", "拒绝", "danger", null],
    ["ops", "你", "命令 · 批准", "acme", "本人 批准", "ok", "建合并请求前问本人"],
    ["ops", "小王的运行", "命令 · 要批准", "acme mr create", null, "warn", "建合并请求前问本人"],
    ["identity", "你", "给找你的人的回复没有发出", "退款答疑群", "对方撤回了问题", "warn", null],
    ["identity", "助手", "自动回复了找你的人", "退款答疑群", "周四上线后生效。", null, null],
    ["access", "你", "空间成员", "示例商城", "小王 · editor", null, null],
  ]);
  expect(rows[4].runId).toBe("r0mbbbbbbbbbbbbbbbbb");
  expect(rows[6].detail).toMatchObject({ by: "auto" });
});

it("按类筛、往前翻；不是本人的看不到记下的原样内容", async () => {
  const app = await seed();
  expect((await auditRows(app, "owner", { group: "ops" })).rows.map((r) => r.action)).toEqual(["tool.deny", "command.approve", "command.approve"]);
  expect((await auditRows(app, "owner", { group: "identity" })).rows).toHaveLength(2);
  expect((await auditRows(app, "owner", { group: "access" })).rows.map((r) => r.action)).toEqual(["space.member"]);
  expect((await auditRows(app, "owner", { group: "other" })).rows.map((r) => r.action)).toEqual(["something.new", "connection.add"]);
  const first = await auditRows(app, "owner", { limit: 3 });
  expect(first.more).toBe(true);
  const next = await auditRows(app, "owner", { limit: 3, before: first.rows[2].id });
  expect(next.rows.map((r) => r.id)).toEqual([first.rows[2].id - 1, first.rows[2].id - 2, first.rows[2].id - 3]);
  const seen = await auditRows(app, "wang");
  expect(seen.rows.every((r) => Object.keys(r.detail).length === 0)).toBe(true);
  expect(seen.rows.find((r) => r.action === "tool.deny")?.actor).toBe("你的运行");
});

it("GET /api/security/audit 要能管成员才看得到", async () => {
  const app = await seed();
  const server = await startServer(app, { port: 0, quiet: true }); servers.push(server);
  const mine = await server.inject("/api/security/audit?group=ops&limit=2");
  expect(mine.statusCode).toBe(200);
  expect(mine.json()).toMatchObject({ more: true, rows: [{ action: "tool.deny" }, { action: "command.approve" }] });
  const headers = { authorization: `Bearer ${await createApiToken(app, "wang", "test")}` };
  expect((await server.inject({ url: "/api/security/audit", headers })).statusCode).toBe(403);
  expect((await server.inject("/api/security/audit?group=nope")).statusCode).toBe(400);
});

it("代码里会记下的每一种动作都有中文名", () => {
  // The names a caller puts together at run time, as they come out.
  const built = ["code.setup", "code.check", "figma.canvas.draw", "figma.canvas.annotate", "rule.run-as.grant", "rule.run-as.decline", "rule.run-as.revoke",
    "erasure.confirm", "erasure.again", "erasure.received", "credentials.command", "credentials.owner-write", "study.push", "lark.identity.configured", "telegram.identity.configured",
    ...["add", "revoke", "mode", "audience", "pause", "resume"].map((x) => `queries.${x}`)];
  const found = new Set(built), verbs = new Set<string>();
  const scan = (path: string) => {
    const text = readFileSync(path, "utf8");
    if (!/\b(audit|record)\(/.test(text)) return;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const literals = (n: ts.Node): string[] => ts.isConditionalExpression(n) ? [...literals(n.whenTrue), ...literals(n.whenFalse)] : ts.isStringLiteralLike(n) ? [n.text] : [];
    const walk = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        if (n.expression.text === "audit" && n.arguments[2]) for (const a of literals(n.arguments[2])) found.add(a);
        // The command gate's own record: `command.<verb>`.
        if (n.expression.text === "record" && n.arguments[3]) for (const a of literals(n.arguments[3])) if (/^command\./.test(a)) found.add(a);
      }
      ts.forEachChild(n, walk);
    };
    walk(file);
  };
  for (const root of ["src", "plugins"]) for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) if (f.endsWith(".ts") && !/node_modules|[\\/]dist[\\/]/.test(f)) scan(join(root, f));
  expect(found.size).toBeGreaterThan(150);
  const unnamed = [...found].filter((a) => {
    const op = /^(command|http|file|tool)\.([a-z]+)$/.exec(a);
    if (op) verbs.add(op[2]);
    return auditLabel(a) === a && !(op && OP_VERB[op[2]]);
  });
  expect(unnamed).toEqual([]);
  expect(verbs.has("execute")).toBe(true);
});

it("保存命令规则不当成跑了一条命令", async () => {
  const app = await testApp();
  await audit(app, "owner", "command.rules", "", { count: 2 });
  await audit(app, "owner", "command.protected.settings", "security", {});
  expect((await auditRows(app, "owner")).rows.map((r) => [r.group, r.text])).toEqual([["ops", "保存受保护的命令"], ["ops", "保存命令规则"]]);
});
