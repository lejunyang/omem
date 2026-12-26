import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/core/config.ts";
import { setKey } from "../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../src/kernel/asks/decision.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp, testHome, testLarkConfig } from "../helpers.ts";

describe("PUT /api/settings", () => {
  it("round-trips several decision models and their individual readiness", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const decision = { ...app.config.ai.decision, provider: "first", model: "m-first", others: [{ provider: "second", model: "m-second" }], pick: "random" };
      const providers = ["first", "second"].map((id) => ({ id, kind: "typesafe", name: id, backends: [], limits: { rpm: 1 } }));
      setKey(app.home, "second", "test-key");
      const saved = await server.inject({ method: "PUT", url: "/api/settings", payload: { ai: { ...app.config.ai, decision, providers } } });
      expect(saved.statusCode).toBe(200);
      expect((await server.inject({ url: "/api/settings" })).json().config.ai.decision).toEqual(decision);
      const view = (await server.inject({ url: "/api/ai" })).json();
      expect(view.status.decision.ready).toBe(true);
      expect(view.decisionModels).toMatchObject([{ provider: "first", model: "m-first", ready: false }, { provider: "second", model: "m-second", ready: true }]);
      setDecisionFetchForTests((async (_url, init) => {
        expect(JSON.parse(String(init?.body)).model).toBe("m-second");
        return Response.json({ answers: { q: { type: "noul", noul: 0.9 } } });
      }) as typeof fetch);
      const tryDecision = (provider: string, model: string) => server.inject({ method: "POST", url: "/api/ai/decision/test", payload: { provider, model, material: "示例材料", question: "是否继续？" } });
      const trial = await tryDecision("second", "m-second");
      expect(trial.statusCode).toBe(200);
      expect(trial.json().by).toContain("m-second");
      const waiting = await tryDecision("second", "m-second");
      expect(waiting.statusCode).toBe(502);
      expect(waiting.body).toContain("API key 限额的等待时间超过本次调用时限");
      expect((await tryDecision("first", "m-first")).statusCode).toBe(400);
      expect(app.config.ai.decision).toEqual(decision);
    } finally {
      setDecisionFetchForTests(null);
      await server.close();
      app.db.close();
    }
  });
  it("方舟出现在决策提供方中，试跑未保存的接入点不换默认", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    const before = structuredClone(app.config.ai.decision);
    try {
      app.config.ai.providers = [{ id: "ark-trial", kind: "ark", name: "方舟", backends: [] }];
      setKey(app.home, "ark-trial", "test-key");
      mkdirSync(join(app.home, "cache"), { recursive: true });
      writeFileSync(join(app.home, "cache", "ai-models.json"), JSON.stringify({
        "ark-trial": { at: Date.now(), models: ["doubao-seed-2-1-lite-260915"] },
      }));
      const view = (await server.inject({ url: "/api/ai" })).json();
      expect(view.kinds.decision).toContain("ark");
      expect(view.choices["ark-trial"].decision.default).toBe("doubao-seed-2-1-lite-260915");
      setDecisionFetchForTests(async (url, init) => {
        expect(String(url)).toBe("https://ark.cn-beijing.volces.com/api/v1/systemone");
        expect(new Headers(init?.headers).get("ark-beta-systemone-api")).toBe("true");
        expect(JSON.parse(String(init?.body)).model).toBe("ep-synthetic");
        return Response.json({ answers: { q: { type: "choice", choice: "已恢复", probabilities: { 已恢复: 0.9, 故障: 0.1 } } } });
      });
      const res = await server.inject({ method: "POST", url: "/api/ai/decision/test", payload: {
        provider: "ark-trial", model: "ep-synthetic", material: "项目甲已恢复。", question: "目前状态？", options: ["已恢复", "故障"],
      } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ choice: "已恢复", probabilities: { 已恢复: 0.9, 故障: 0.1 } });
      expect(app.config.ai.decision).toEqual(before);
    } finally {
      setDecisionFetchForTests(null);
      await server.close();
      app.db.close();
    }
  });
  it("设置可保存任意有限的插件门槛，保留本地门槛", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      for (const pluginPassiveThreshold of [-2, 4, 0]) {
        const rerank = { ...app.config.rerank, provider: "plugin:demo:rank", pluginPassiveThreshold };
        const saved = await server.inject({ method: "PUT", url: "/api/settings", payload: { rerank } });
        expect(saved.statusCode).toBe(200);
        expect((await server.inject({ url: "/api/settings" })).json().config.rerank).toEqual(rerank);
        expect((await server.inject({ url: "/api/search/providers" })).json().config.rerank).toEqual(rerank);
        expect(loadConfig(app.home).rerank).toEqual(rerank);
      }
    } finally {
      await server.close();
      app.db.close();
    }
  });
  it("names only the changed settings that are read at startup", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const live = await server.inject({ method: "PUT", url: "/api/settings", payload: { concurrency: 3, agents: { ...app.config.agents, queueTimeoutMinutes: 60 } } });
      expect(live.json().restart).toEqual([]);
      expect(app.config.concurrency).toBe(3);
      const same = await server.inject({ method: "PUT", url: "/api/settings", payload: { embeddings: app.config.embeddings } });
      expect(same.json().restart).toEqual([]);
      const changed = await server.inject({ method: "PUT", url: "/api/settings", payload: { port: app.config.port + 1, lark: { ...testLarkConfig(app), enabled: !testLarkConfig(app).enabled } } });
      expect(changed.json().restart).toEqual(["监听地址和端口", "飞书机器人的开关和应用"]);
    } finally {
      await server.close();
      app.db.close();
    }
  });
});

describe("channel-owned settings", () => {
  it.each([false, true])("lists the owner's private chat commands only if the channel module is enabled (%s)", async (off) => {
    const app = await testApp(await testHome({ modules: { disabled: off ? ["lark"] : [] } }));
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const commands = await server.inject({ url: "/api/commands" });
      expect(commands.statusCode).toBe(200);
      expect(commands.json().privateChat).toEqual(off ? undefined : {
        enabled: testLarkConfig(app).commands.enabled,
        ai: testLarkConfig(app).commands.ai, group: testLarkConfig(app).commands.group,
      });
      const saved = await server.inject({ method: "PUT", url: "/api/settings", payload: { port: app.config.port + 1 } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().restart).toEqual(["监听地址和端口"]);
    } finally {
      await server.close();
      app.db.close();
    }
  });
});
