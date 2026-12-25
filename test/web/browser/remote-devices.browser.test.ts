// Run with OMEM_TEST_BUILT_WEB=1 after building the web app. The phone responses
// are local fixtures so this never downloads an image or contacts a device pool.
import { rmSync } from "node:fs";
import { chromium } from "playwright";
import { expect, it, vi } from "vitest";
import * as release from "../../../src/adapters/remote/emulator/release.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createSession } from "../../../src/kernel/identity/login/sessions.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp } from "../../helpers.ts";

it.skipIf(process.env.OMEM_TEST_BUILT_WEB !== "1")("成员从设备页进入运行中的手机，停止再启动沿用原来的存档设置", async () => {
  const app = await testApp(), id = "sam";
  const image = vi.spyOn(release, "installed").mockResolvedValue(true);
  try {
    app.config.token = "demo-admin";
    app.config.auth.enabled = true;
    await createUser(app, { id, name: "测试成员" });
    await createSession(app, id, { via: "link" });
    const memberToken = await createApiToken(app, id);
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
    try {
      const grant = await server.inject({
        method: "PUT", url: "/api/members/" + id + "/capabilities", headers: { authorization: "Bearer demo-admin" },
        payload: { preset: "member", overrides: ["emulator.host", "emulator.network"].map(capability =>
          ({ capability, scope_kind: "global", scope_id: "", effect: "allow" })) },
      });
      expect(grant.statusCode, grant.body).toBe(200);
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || chromium.executablePath() });
      try {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        await ctx.addInitScript(token => { if (window === window.top) localStorage.setItem("omem-token", token); }, memberToken);
        const profile = { name: "测试机", memory: 4096, network: true, mode: "host" };
        const phone = { ...profile, id: "demo", phase: "starting", access: "off", spaceId: personalSpaceId(id) };
        let running = true, listed = false;
        await ctx.route("**/*", route => {
          const req = route.request(), url = new URL(req.url());
          if (url.origin !== app.baseUrl) return route.abort();
          if (url.pathname === "/api/remote/devices") {
            listed = true;
            return route.fulfill({ json: { devices: [], providers: [] } });
          }
          if (url.pathname === "/api/emulator/status") return route.fulfill({ json: {
            installed: true, chromium: true, version: "demo", chat: true, adb: false,
            browser: false, host: true, network: true, phones: running ? [phone] : [],
          } });
          if (url.pathname === "/api/emulator/phones/demo" && req.method() === "DELETE") {
            running = false;
            return route.fulfill({ json: { ok: true } });
          }
          if (url.pathname === "/api/emulator/phones" && req.method() === "POST") return route.fulfill({ json: phone });
          return route.continue();
        });
        const remote = await ctx.newPage();
        await remote.goto(app.baseUrl + "/#/remote?tab=device");
        const entry = remote.getByRole("link", { name: /打开 Android 模拟器/ });
        const [page] = await Promise.all([ctx.waitForEvent("page"), entry.click()]);
        await page.getByRole("button", { name: "进入", exact: true }).click();
        const stop = page.getByRole("button", { name: "停止", exact: true });
        await stop.first().click();
        await stop.last().click();
        await page.locator(".launch").waitFor();
        expect(await page.locator(".launch").innerText()).not.toMatch(/我的浏览器|ADB/);
        const launch = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/emulator/phones"));
        await page.locator(".launch button[type=submit]").click();
        expect((await launch).postDataJSON()).toEqual({ ...profile, adb: false });
        expect(listed).toBe(false);
      } finally { await browser.close(); }
    } finally { await server.close(); }
  } finally { image.mockRestore(); app.db.close(); syncModules({}); rmSync(app.home, { recursive: true, force: true }); }
}, 60_000);
