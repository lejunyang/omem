import { spawnSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { defaultSchedule, ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { insights } from "../../../src/loops/insights/insights.ts";
import { insightsModule } from "../../../src/loops/insights/module.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["insights"] } };
const rules = {
  "GET /api/insights/usage": "self", "GET /api/insights": "self", "GET /api/insights/overview": "self", "GET /api/insights/pairing": "owner", "GET /api/insights/output-checks": "owner", "GET /api/insights/search-funnel": "self",
  "GET /api/insights/search-misses": "owner", "GET /api/insights/knowledge-gaps": "owner", "GET /api/insights/export": "self",
  "GET /api/insights/records": "self", "GET /api/insights/breakdown": "self",
};
const description = "数据页的统计：用了多少、用在哪、质量、交付、知识和时间（只读；不含消息正文）";
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const digestAt = (app: Awaited<ReturnType<typeof testApp>>) => one(app.db, "select value from kv where key='learning_digest_at'");
const notices = (app: Awaited<ReturnType<typeof testApp>>) => all(app.db, "select * from notifications where title like 'omem 学到了什么%'");
const withoutTime = ({ generatedAt, ...report }: Awaited<ReturnType<typeof insights>>) => report;

afterEach(async () => {
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开保留十条规则、报告和定时定义，正式调度发出学到了什么", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(insightsModule.adopts).toEqual({ schedules: ["learning-digest"] });
    expect(insightsModule.routes!.rules).toEqual(rules);
    expect(insightsModule.routes!.legacy).toEqual(["GET /api/insights"]);
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toBe(rule); expect(registeredRoutes.has(key)).toBe(true);
      expect(server.hasRoute({ method: "GET", url: key.slice(4) })).toBe(true);
    }
    expect(defaultSchedule("learning-digest")).toMatchObject({ id: "learning-digest", kind: "learning-digest", cron: "20 9 * * *", enabled: true });
    expect(insightsModule.schedules![0].label).toBe("学到了什么：每天早上一条通知，列出 omem 自己从上一条以来的变化——回扫提名和写成的、改过的技能和规则、新写和替换的记忆、Wiki 页、收进评测集的题、等你决定的（没有变化时不发）");
    const reply = await server.inject("/api/insights");
    expect(reply.statusCode).toBe(200);
    expect(withoutTime(reply.json())).toEqual(withoutTime(await insights(app, "owner")));
    await ensureDefaultSchedules(app);
    await writePage(app, "personal", "example", { meta: { title: "项目 A" }, body: "示例内容" }, { actor: "agent" });
    expect(await triggerSchedule(app, "learning-digest")).toBe(true);
    await expect.poll(async () => (await notices(app)).length).toBe(1);
    expect(await digestAt(app)).toBeTruthy();
  } finally { await server.close(); app.db.close(); }
});

it("关闭十条接口时核心的帮查显示与抽检照常可用，再开恢复", async () => {
  for (const config of [closed, {}]) {
    const app = await testApp(await testHome(config));
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      const off = config === closed;
      for (const key of Object.keys(rules)) {
        const url = key.slice(4);
        expect(server.hasRoute({ method: "GET", url })).toBe(!off);
        expect(ROUTE_RULES[key]).toBe(off ? undefined : rules[key as keyof typeof rules]);
        const query = url.endsWith("records") || url.endsWith("breakdown") ? "?metric=usage:total" : "";
        const reply = await server.inject(url + query);
        if (off) expect(reply.statusCode).toBe(404);
        else expect([200, 404]).toContain(reply.statusCode);
      }
      for (const [method, url, rule] of [["GET", "/api/pairing/display", { cap: "conversations.view", at: "global" }], ["GET", "/api/quality", "owner"], ["POST", "/api/quality/audit", "owner"]] as const) {
        expect(ROUTE_RULES[`${method} ${url}`]).toEqual(rule);
        expect((await server.inject({ method, url })).statusCode).toBe(200);
      }
    } finally { await server.close(); app.db.close(); }
  }
});

it("多设备命令经正式入口关闭并再开，描述、校验和结果保持", async () => {
  for (const config of [{}, closed, {}]) {
    const app = await testApp(await testHome(config));
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      const commands = (await server.inject("/api/peer/commands")).json();
      expect(commands.insights).toBe(config === closed ? undefined : description);
      const reply = await server.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "insights", args: {} } });
      expect(reply.statusCode).toBe(config === closed ? 400 : 200);
      if (config === closed) expect(reply.body).toContain("没有命令 insights");
      else {
        expect(withoutTime(reply.json().result)).toEqual(withoutTime(await insights(app, "owner")));
        expect((await server.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "insights", args: { unknown: true } } })).statusCode).toBe(400);
      }
    } finally { await server.close(); app.db.close(); }
  }
});

it("关闭定时保留行与游标，新变化不发通知，再开保留自定义值并补摘要", async () => {
  let app = await testApp(); const home = app.home;
  await ensureDefaultSchedules(app);
  await run(app.db, "update schedules set cron=?,enabled=0,config=? where id='learning-digest'", "43 6 * * *", '{"batch":7}');
  await run(app.db, "insert into kv(key,value) values('learning_digest_at',?)", ago(48));
  const stored = await one(app.db, "select * from schedules where id='learning-digest'");
  const cursor = await digestAt(app);
  app.db.close(); writeHomeConfig(home, closed); app = await testApp(home);
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    await ensureDefaultSchedules(app);
    await writePage(app, "personal", "changed", { meta: { title: "项目 A 新页面" }, body: "示例变化" }, { actor: "agent" });
    expect((await server.inject("/api/schedules")).json().schedules.some((s: { id: string }) => s.id === "learning-digest")).toBe(false);
    expect(defaultSchedule("learning-digest")).toBeUndefined();
    expect((await server.inject({ method: "POST", url: "/api/schedules/learning-digest/run" })).json()).toEqual({ ok: false });
    expect((await server.inject({ method: "PUT", url: "/api/schedules/learning-digest", payload: { enabled: true, cron: "0 1 * * *" } })).statusCode).toBe(404);
    expect(await triggerSchedule(app, "learning-digest")).toBe(false);
    await new Promise<void>(r => setImmediate(r));
    expect(await notices(app)).toEqual([]); expect(await digestAt(app)).toEqual(cursor);
    expect(await one(app.db, "select * from schedules where id='learning-digest'")).toEqual(stored);
  } finally { await server.close(); app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    await ensureDefaultSchedules(app);
    expect(await one(app.db, "select * from schedules where id='learning-digest'")).toEqual(stored);
    expect(await triggerSchedule(app, "learning-digest")).toBe(true);
    await expect.poll(async () => (await notices(app)).length).toBe(1);
    expect((await notices(app))[0]).toMatchObject({ body: expect.stringContaining("项目 A 新页面") });
  } finally { await server.close(); app.db.close(); }
});

it("消费者随模块关闭，再开各登记一次并归属洞察", async () => {
  const app = await testApp();
  try {
    for (const config of [{}, closed, {}]) {
      syncModules(config);
      const found = contextConsumers().filter(c => c.consumer.id.startsWith("insights."));
      expect(found.map(c => c.consumer.id)).toEqual(config === closed ? [] : ["insights.statistics", "insights.learning-digest"]);
      expect(found.every(c => c.owner === "insights")).toBe(true);
    }
  } finally { app.db.close(); }
});

it("所有新增洞察文件可单独原生加载", () => {
  for (const file of ["module.ts", "module/data.ts", "module/http.ts", "module/hooks.ts", "filters.ts", "http.ts"]) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `await import('./src/loops/insights/${file}')`], { encoding: "utf8", windowsHide: true, timeout: 120000 });
    expect(child.status, `${file}: ${child.error?.message ?? child.stderr}`).toBe(0);
  }
}, 120000);
