// Run against this checkout's freshly built UI: npm run build, then set OMEM_TEST_BUILT_WEB=1.
// A temporary home, loopback server and intercepted external URLs keep real accounts and channels out of the test.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../helpers.ts";

const executable = process.env.CHROMIUM || chromium.executablePath();
it.skipIf(process.env.OMEM_TEST_BUILT_WEB !== "1").each([true, false])("真实设置页：飞书模块关闭 %s", async off => {
  expect(existsSync(executable), "需要 Chromium；可用 CHROMIUM 指定路径").toBe(true);
  expect(existsSync("web/dist/index.html"), "先在此工作树构建网页").toBe(true);
  const raw = off ? { enabled: "保留的旧值" } : { enabled: false };
  const app = await testApp(await testHome({ lark: raw, modules: { disabled: off ? ["lark"] : [] } }));
  try {
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
    try {
      const browser = await chromium.launch({ executablePath: executable });
      try {
        for (const width of [1440, 390]) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          const errors: string[] = [], larkRequests: string[] = [], settingsWrites: string[] = [];
          await page.route("**/*", route => new URL(route.request().url()).origin === app.baseUrl ? route.continue() : route.abort());
          page.on("pageerror", error => errors.push(error.message));
          // Vue catches component exceptions and logs them rather than firing pageerror.
          page.on("console", msg => { if (msg.type() === "error" && /TypeError|ReferenceError/.test(msg.text())) errors.push(msg.text()); });
          page.on("request", req => {
            const path = new URL(req.url()).pathname;
            if (path.startsWith("/api/lark/")) larkRequests.push(path);
            if (path === "/api/settings" && req.method() !== "GET") settingsWrites.push(path);
          });
          for (const [tab, always, lark] of [["connect", "platforms", "lark-docs"], ["lark", "telegram", "lark-bot"], ["reply", "mentions", "guests"]]) {
            await page.goto(app.baseUrl + "/#/settings?tab=" + tab);
            await page.locator("#set-" + (tab === "connect" && !off ? lark : always)).waitFor({ state: "attached" });
            if (!off) await page.locator("#set-" + lark).waitFor({ state: "attached" });
            else expect(await page.locator("#set-" + lark).count()).toBe(0);
          }
          expect(errors).toEqual([]);
          expect(settingsWrites).toEqual([]);
          if (off) expect(larkRequests).toEqual([]);
          await page.close();
        }
        if (off) expect(JSON.parse(readFileSync(join(app.home, "config.json"), "utf8")).lark).toEqual(raw);
      } finally { await browser.close(); }
    } finally { await server.close(); }
  } finally { app.db.close(); syncModules({}); rmSync(app.home, { recursive: true, force: true }); }
}, 90_000);
