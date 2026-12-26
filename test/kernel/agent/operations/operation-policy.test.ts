import { describe, expect, it } from "vitest";
import { decide, fingerprint, operationWho, saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import type { Operation } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { jsonPattern, loadConfig, operationRuleSchema, type OperationRule } from "../../../../src/core/config.ts";
import type { App } from "../../../../src/core/app.ts";
import { testApp } from "../../../helpers.ts";
const who = {member:"a",role:"worker",space:"project",backend:"local"};
const rule = (match:OperationRule["match"]): OperationRule => ({id:"guard",revision:1,enabled:true,action:"deny",match});
const run = (op: Operation, ...rules: OperationRule[]) => decide({config:{security:{operationRules:rules,commandRules:[]}}} as unknown as App,op,who);
describe("operation rules", () => {
  it("combines command and scope conditions before selecting the first rule", () => {
    const op: Operation = {kind:"command",executable:"acme",argv:["-q","mr","create","abc"],cwd:"/project"};
    const r = rule({kind:"command",executable:"acme",subcommand:["mr","create"],argv:[{index:3,regex:"^abc$"}],argsRegex:"^-q"});
    for (const key of ["members","roles","spaces","backends"]) expect(run(op,{...r,scope:{[key]:["other"]}}).rule).toBeUndefined();
    expect(run(op,r,{...r,action:"allow"}).action).toBe("deny");
    expect(fingerprint(op,r)).not.toBe(fingerprint({...op,cwd:"/other"},r));
  });
  it("按运行输入匹配所有访客档案或指定档案，只限制档案回答的那一轮", async () => {
    const app = await testApp();
    try {
      const op = { kind: "command", executable: "acct" } as const;
      const deny = rule(op);
      await saveOperationRules(app, [
        { ...deny, scope: { guestSpec: "duty", spaces: ["project-a"] } },
        { ...deny, id: "all-guests", action: "log", scope: { guest: true } },
      ]);
      app.config.security.operationRules = loadConfig(app.home).security.operationRules;
      const userId = "owner";
      const ask = async (guestSpec?: string) => (await createRun(app, { kind: "guest", title: "访客提问", userId, input: { guestSpec } })).id;
      const ctx = { app, runId: await ask("duty"), userId, actor: "agent" as const, spaces: [], tools: null, spaceId: "project-a", role: "guest", spec: "duty" };
      expect(decide(app, op, await operationWho(ctx)).action).toBe("deny");
      expect(decide(app, op, await operationWho({ ...ctx, spaceId: "project-b" })).action).toBe("log");
      expect(decide(app, op, await operationWho({ ...ctx, runId: await ask("other"), spec: "other" })).action).toBe("log");
      expect(decide(app, op, await operationWho({ ...ctx, role: "gatekeeper", spec: undefined })).action).toBe("allow");
      expect(decide(app, op, await operationWho({ ...ctx, runId: await ask(), spec: undefined })).action).toBe("allow");
      expect(decide(app, op, await operationWho({ ...ctx, role: "assistant", runId: null })).action).toBe("allow");
    } finally { app.db.close(); }
  });
  it.each([
    { argv: ["mr", "show", "id"], possible: true, certain: true },
    { argv: ["--site=cn", "mr", "show"], possible: true, certain: true },
    { argv: ["--site", "cn", "mr", "show"], possible: true, certain: false },
    { argv: ["-q", "mr", "show"], possible: true, certain: false },
    { argv: ["--site", "mr", "show", "edit"], possible: true, certain: false },
    { argv: ["--site", "cn", "mr", "-p", "prod", "show"], possible: true, certain: false },
    { argv: ["-q", "mr", "--site", "cn", "show"], possible: true, certain: false },
    { argv: ["mr", "-q", "show", "show"], possible: true, certain: true },
    { argv: ["mr", "--", "show"], possible: true, certain: true },
    { argv: ["--", "--site", "mr", "show"], possible: false, certain: false },
    { argv: ["--site=cn", "other", "mr", "show"], possible: false, certain: false },
    { argv: ["--site", "cn", "other", "mr", "show"], possible: false, certain: false },
  ])("matches command prefixes according to the rule action for $argv", ({ argv, possible, certain }) => {
    const op: Operation = { kind: "command", executable: "acme", argv };
    const r = rule({ kind: "command", executable: "acme", subcommand: ["mr", "show"] });
    for (const action of ["deny", "approve", "allow", "log"] as const) {
      const match = run(op, { ...r, action }).rule;
      expect(!!match).toBe(action === "allow" ? certain : possible);
    }
  });
  it("continues past an ambiguous read exception and checks the original argv for approval", () => {
    const op: Operation = { kind: "command", executable: "acme", argv: ["--site", "show", "edit"] };
    const read = rule({ kind: "command", executable: "acme", subcommand: ["show"] });
    const edit = rule({ kind: "command", executable: "acme", subcommand: ["edit"],
      argv: [{ index: 1, regex: "^show$" }], argsRegex: "^--site show edit$" });
    expect(run(op, { ...read, action: "allow" }, { ...edit, action: "approve" }).action).toBe("approve");
    expect(run({ ...op, argv: ["--site", "other", "edit"] }, edit).rule).toBeUndefined();
  });
  it("matches normalized URLs, JSON fields and file operations", () => {
    expect(run({kind:"http",method:"post",url:"https://a.example.com/old/../new",body:{x:1}},rule({kind:"http",methods:["POST"],host:"*.example.com",pathRegex:"^/new$",body:{jsonPath:"$.x",regex:"1"}})).action).toBe("deny");
    expect(run({kind:"file",operation:"write",path:"/sample"},rule({kind:"file",operations:["write"],pathRegex:"sample$"})).action).toBe("deny");
    expect(run({kind:"tool",name:"sample",args:{x:["yes"]}},rule({kind:"tool",name:"sample",args:[{jsonPath:"$.x[0]",regex:"^yes$"}]})).action).toBe("deny");
  });
  it.each(["amount.secret", "amount[0].secret", 'amount."secret"', "amount\\secret", "amount secret", "amount\nsecret", "金额", ""])(
    "saves and reloads quoted HTTP and tool field rules for %j", async key => {
      const app = await testApp();
      try {
        const jsonPath = `$.items[0][${JSON.stringify(key)}]`;
        const http = rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^value$" } });
        const tool = { ...rule({ kind: "tool", name: "sample", args: [{ jsonPath, regex: "^value$" }] }), id: "tool" };
        await saveOperationRules(app, [http, tool]);
        const persisted = loadConfig(app.home).security.operationRules;
        expect(persisted.map(r => r.match)).toEqual([http.match, tool.match]);
        app.config.security.operationRules = persisted;
        expect(decide(app, { kind: "http", method: "POST", url: "https://shop.example.test/write", body: { items: [{ [key]: "value" }] } }, who)).toMatchObject({ action: "deny", rule: { id: "guard" } });
        expect(decide(app, { kind: "tool", name: "sample", args: { items: [{ [key]: "value" }] } }, who)).toMatchObject({ action: "deny", rule: { id: "tool" } });
      } finally { app.db.close(); }
    });
  it.each(['$["\\u91d1\\u989d"]', '$.items.0["amount.secret"]'])("accepts valid JSON escapes and mixed segments: %s", jsonPath => {
    const r = operationRuleSchema.parse(rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^value$" } }));
    const body = { "金额": "value", items: [{ "amount.secret": "value" }] };
    expect(run({ kind: "http", method: "POST", url: "https://shop.example.test/write", body }, r).action).toBe("deny");
  });
  it.each(['$.items[0]["amount.secret]', '$.items[0]["amount.secret"]tail', "$['amount']", '$["bad\\q"]', '$["bad\\u123"]', '$["line\nkey"]', "$.*", "$[x]"])(
    "rejects malformed JSON field paths before saving: %j", jsonPath => {
      expect(jsonPattern.safeParse({ jsonPath, regex: "." }).success).toBe(false);
    });
  it("keeps saved dot paths nested rather than aliasing them to literal keys", async () => {
    const app = await testApp();
    try {
      await saveOperationRules(app, [rule({ kind: "http", host: "shop.example.test", body: { jsonPath: "$.items[0].amount.secret", regex: "^value$" } })]);
      const op: Operation = { kind: "http", method: "POST", url: "https://shop.example.test/write", body: { items: [{ amount: 5, "amount.secret": "value" }] } };
      expect(decide(app, op, who)).toEqual({ action: "allow" });
      expect(decide(app, { ...op, body: { items: [{ amount: { secret: "value" } }] } }, who)).toMatchObject({ action: "deny", rule: { id: "guard" } });
    } finally { app.db.close(); }
  });
  it.each([
    ["$", "unavailable"], ["$.payload", "unavailable"], ["$.payload[0]", "unavailable"],
    ["$.payload[0].token", "unavailable"], ["$.payload[0].token.value", "unavailable"],
    ["$.payload.0", "unavailable"], ["$.payload.0.token", "unavailable"], ["$.payload.0.token.value", "unavailable"],
    ["$.payload[0].amount", "deny"], ["$.payload[1].token", "deny"], ["$.payloadExtra", "deny"],
    ["$.payload.0.amount", "deny"], ["$.payload.1.token", "deny"],
  ])("keeps masked parent and child paths unknown while matching siblings: %s", (jsonPath, action) => {
    const op: Operation = { kind: "http", method: "POST", url: "https://shop.example.test/write",
      body: { payload: [{ token: "[REDACTED]", amount: 5, "amount secret": "[REDACTED]" }, { token: "value" }], payloadExtra: "value" },
      redactedBodyPaths: ["$.payload[0].token", "$.payload[0].amount secret"] };
    expect(run(op, rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "." } })).action).toBe(action);
  });
  it("rejects malformed patterns and denies operations exceeding the regex budget", () => {
    expect(operationRuleSchema.safeParse(rule({kind:"command",executable:"acme",argsRegex:"("})).success).toBe(false);
    const r = {...rule({kind:"command",executable:"acme",argsRegex:"^(a+)+$"}),action:"allow" as const};
    for (const n of [100,100000]) expect(run({kind:"command",executable:"acme",argv:["a".repeat(n)+"!"]},r).action).toBe("deny");
  });
  it.each(["amount.secret", "amount[0].secret", 'amount."secret"', "amount\\secret", "amount secret"])("keeps literal object key boundaries for %s", key => {
    const op: Operation = { kind: "http", method: "POST", url: "https://shop.example.test/write",
      body: { items: [{ amount: 5, [key]: "[REDACTED]" }] }, redactedBodyPaths: [`$.items[0][${JSON.stringify(key)}]`] };
    for (const jsonPath of ["$.items.0.amount", "$.items[0].amount"])
      expect(run(op, rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^5$" } })).action).toBe("deny");
    for (const jsonPath of ["$.items.0", "$.items[0]"])
      expect(run(op, rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "." } })).action).toBe("unavailable");
  });
  it("keeps a genuinely nested masked field unknown for its parent", () => {
    const op: Operation = { kind: "http", method: "POST", url: "https://shop.example.test/write",
      body: { items: [{ amount: { secret: "[REDACTED]" } }] }, redactedBodyPaths: ["$.items[0].amount.secret"] };
    for (const jsonPath of ["$.items.0.amount", "$.items[0].amount"])
      expect(run(op, rule({ kind: "http", host: "shop.example.test", body: { jsonPath, regex: "." } })).action).toBe("unavailable");
  });
});
