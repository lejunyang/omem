import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig, saveConfig } from "../../../../src/core/config.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { browserBridge } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { judgeBrowser } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { setToolResolverForTests } from "../../../../src/core/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

it("migrates the config file without changing ordered legacy approval settings", async () => {
  const { home } = await testApp();
  const file = join(home, "config.json");
  writeFileSync(file, JSON.stringify({ security: { commandRules: [
    { command: "acme", args: "^read", action: "allow" },
    { command: "acme", reuse: "window", approver: "run", approvers: ["owner"] },
  ] } }));
  const config = loadConfig(home);
  expect(config.security.operationRules.map(r => r.action)).toEqual(["allow", "approve"]);
  expect(config.security.operationRules[1]?.approval).toMatchObject({ reuse: "window", approver: "run", approvers: ["owner"] });
  await saveConfig(config, home);
  expect(JSON.parse(readFileSync(file, "utf8")).security).toEqual({ egress: config.security.egress, operationRules: config.security.operationRules });
  expect(loadConfig(home).security).toEqual(config.security);
});

it("protects owner routes, versions edits and keeps scoped rules when adding a command", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    await createUser(app, { name: "Example", id: "member" });
    const token = await createApiToken(app, "member", "test");
    const url = "/api/security/operation-rules";
    for (const method of ["GET", "PUT"] as const) {
      const res = await server.inject({ url, method, headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(403);
    }
    for (const method of ["GET","PUT"] as const) {
      expect((await server.inject({url:"/api/security/egress",method,headers:{authorization:`Bearer ${token}`}})).statusCode).toBe(403);
    }
    setSandboxSupportForTests({ ok: false, reason: "unavailable" });
    setToolResolverForTests(() => null);
    expect((await server.inject({ url })).json()).toMatchObject({ rules: [], enforcedBy: { http: [] } });
    setSandboxSupportForTests({ ok: true });
    setToolResolverForTests(name => name === "aad" ? ["aad"] : null);
    expect((await server.inject({ url })).json()).toMatchObject({ rules: [], enforcedBy: { http: ["browser", "egress"] } });
    const egress = {mode:"all-sandboxed",default:"approve",tunnelWhenUnsure:"deny",inspect:["*.example.org"],waitSeconds:20};
    expect((await server.inject({url:"/api/security/egress",method:"PUT",payload:egress})).json()).toEqual(egress);
    expect((await server.inject({url:"/api/security/egress"})).json()).toMatchObject({...egress,rootGenerated:false,runs:[],pending:[]});
    const guarded = { id: "present", revision: 1, enabled: true, action: "approve", whenPresent: "ask",
      match: { kind: "http", source: "browser", host: "example.org" } };
    expect((await server.inject({ url, method: "PUT", payload: { rules: [guarded] } })).json().rules[0].whenPresent).toBe("ask");
    expect((await server.inject({ url, method: "PUT", payload: { rules: [{ ...guarded, whenPresent: "allow" }] } })).statusCode).toBe(400);
    const http = { id: "web", revision: 1, enabled: true, action: "log", match: { kind: "http", host: "example.org" } };
    const command = { ...http, id: "cmd", action: "deny", scope: { spaces: ["sample"] }, match: { kind: "command", executable: "acme" } };
    const put = await server.inject({ url, method: "PUT", payload: { rules: [http, command] } });
    expect(put.statusCode).toBe(200);
    const rules = put.json().rules;
    expect(rules.map((r: { enforcedBy: string[] }) => r.enforcedBy)).toEqual([["browser","egress"], ["command-gate", "acp"]]);
    expect((await server.inject({ url, method: "PUT", payload: { rules } })).json().rules).toEqual(rules);
    const edited = await server.inject({ url, method: "PUT", payload: { rules: [{ ...rules[0], action: "deny" }, rules[1]] } });
    expect(edited.json().rules[0].revision).toBe(rules[0].revision + 1);
    expect((await server.inject({ url, method: "PUT", payload: { rules: [{ ...http, match: { ...http.match, pathRegex: "(" } }] } })).statusCode).toBe(400);
    const read = { id: "read", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: "acme", argsRegex: "^read" } };
    await server.inject({ url, method: "PUT", payload: { rules: [...edited.json().rules, read] } });
    expect((await server.inject({ url: "/api/security/command-rules" })).json().rules).toMatchObject([{ command: "acme", args: "^read", action: "allow" }]);
    expect((await server.inject({ url })).json().rules.slice(0, 2)).toEqual(edited.json().rules);
  } finally {
    setSandboxSupportForTests(undefined);
    setToolResolverForTests(null);
    await server.close();
    app.db.close();
  }
});

it("旧设置页保存其他规则仍保留在场审批，显式恢复默认后才按在场放行", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const put = (rules: object[]) => server.inject({ url: "/api/security/operation-rules", method: "PUT", payload: { rules } });
    const guarded = { id: "present", revision: 1, enabled: true, action: "approve", match: { kind: "http", host: "example.org" } };
    const other = { id: "other", revision: 1, enabled: true, action: "deny", match: { kind: "http", host: "other.test" } };
    const saved = (await put([{ ...guarded, whenPresent: "ask" }, other])).json().rules[0];
    const edited = await put([{ ...other, title: "改了标题" }, guarded]);
    expect(edited.json().rules[1]).toMatchObject({ id: "present", whenPresent: "ask", revision: saved.revision });
    expect(loadConfig(app.home).security.operationRules[1]?.whenPresent).toBe("ask");

    const bridge = browserBridge(app, "owner");
    bridge.hello({ browserId: "desk", name: "Chrome", version: "1", sites: ["example.org"], capabilities: [] });
    await bridge.poll("desk", true, AbortSignal.abort());
    const request = { browserId: "desk", presence: true, method: "POST" as const, url: "https://example.org/edit" };
    expect(await judgeBrowser(app, "owner", request)).toMatchObject({ decision: "pending" });
    expect((await put([{ ...guarded, whenPresent: "default" }])).statusCode).toBe(200);
    expect(await judgeBrowser(app, "owner", request)).toMatchObject({ decision: "allow", reason: "presence" });
  } finally { await server.close(); }
});
