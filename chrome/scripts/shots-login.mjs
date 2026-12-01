// shots.mjs 里登录态两样设定的那几张（DevTools 面板「登录态」页）：“只存这几项”和“怎么看出现在是谁”的空状态、填好的、
// 勾选键名的界面、本人手动切换以后的提示、窄的面板。假网站 shop.example.test 用 route 接住，/api/me 按 cookie 回当前账号名，
// 被检查的就是这个网站的真实标签页（panel-page.ts 的替身传对象）。演示数据全是虚构的：示例商城 · 退款后台、测试账号 A / B。

import { installDevtoolsStub } from "../e2e/panel-page.ts";

const SITE = "https://shop.example.test";
const PAGE = `${SITE}/admin/refunds`;
const NAMES = { "sess-A": "测试账号 A", "sess-B": "测试账号 B · 代理商" };

/** 假网站：页面本身、/api/me（按 session_id 回 { data: { user: { name } } }） */
async function routeSite(browser) {
  await browser.route(`${SITE}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // 请求可能在等 cookie 头的时候被页面取消（刷新、换页），那时再 fulfill 会抛“已处理”：截图不受影响，吞掉
    const reply = async () => {
      if (path === "/api/me") {
        const cookie = (await request.allHeaders()).cookie ?? "";
        const session = /(?:^|;\s*)session_id=([^;]+)/.exec(cookie)?.[1];
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: { user: { name: NAMES[session] ?? null } } }) });
      }
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><meta charset=utf-8><title>退款管理 · 示例商城后台</title><h1>退款管理</h1>" });
    };
    await reply().catch(() => undefined);
  });
}

// storeId 和真实存下的一样带上：后台按 storeId + 分区 + 名字 + 域 + 路径认同一个 cookie，不带的话切换后的回写会当成另一个
const cookie = (name, value, httpOnly = false) => ({ storeId: "0", name, value, domain: ".example.test", path: "/", secure: true, httpOnly, sameSite: "lax", expirationDate: Math.floor(Date.now() / 1000) + 86_400 });
const scope = { origin: SITE, topLevelSite: SITE, frameUrl: SITE };

/** 登录态的几张。wanted 不要这些就什么都不做。 */
export async function shootLogin({ browser, extUrl, shoot, wanted, log = console.log }) {
  const names = ["panel-login-who", "panel-login-settings", "panel-login-settings-draft", "panel-login-pick", "panel-login-switched"];
  if (!names.some((name) => wanted(name))) return;
  await routeSite(browser);
  await browser.addCookies([
    { name: "session_id", value: "sess-A", domain: ".example.test", path: "/", httpOnly: true, secure: true },
    { name: "csrf_token", value: "c".repeat(32), domain: ".example.test", path: "/", secure: true },
    { name: "_ga", value: "g".repeat(26), domain: ".example.test", path: "/", secure: true }
  ]);
  const site = await browser.newPage();
  await site.goto(PAGE);
  await site.evaluate(() => {
    localStorage.setItem("auth.accessToken", "t".repeat(412));
    localStorage.setItem("refund.table.columns", "z".repeat(188));
    sessionStorage.setItem("refund.filter", "pending");
  });
  const panel = await browser.newPage();
  try {
    await panel.goto(extUrl("options.html"));
    const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, PAGE);
    await panel.evaluate(
      ({ site, a, b }) =>
        chrome.storage.local.set({
          "omem.assistant.sites": ["*.example.test"],
          "omem.cdpMode": "off",
          "omem.userStateProfiles": [
            {
              id: "p-a", name: "测试账号 A", enabled: true, matchPatterns: [`${site}/*`], controls: { cookie: true, webStorage: true }, applyMode: "patch-only",
              keep: { cookies: ["session_id", "csrf_token"], localStorage: ["auth.accessToken"], sessionStorage: [] },
              identity: { url: `${site}/api/me`, path: "$.data.user.name", label: "后台右上角的账号名" },
              cookieJar: a.cookies, storageByScope: { s: { scope: a.scope, localStorage: { "auth.accessToken": "t".repeat(412) }, sessionStorageByTab: {} } },
              createdAt: Date.now() - 3 * 86_400_000, updatedAt: Date.now() - 3600_000
            },
            {
              id: "p-b", name: "测试账号 B · 代理商", enabled: false, matchPatterns: [`${site}/*`], controls: { cookie: true, webStorage: false }, applyMode: "patch-only",
              cookieJar: b.cookies, storageByScope: {}, createdAt: Date.now() - 86_400_000, updatedAt: Date.now() - 86_400_000
            }
          ],
          "omem.activeUserStateProfileId": "p-a"
        }),
      {
        site: SITE,
        a: { cookies: [cookie("session_id", "sess-A", true), cookie("csrf_token", "c".repeat(32))], scope },
        b: { cookies: [cookie("session_id", "sess-B", true), cookie("csrf_token", "d".repeat(32)), cookie("_ga", "h".repeat(26))] }
      }
    );
    await panel.addInitScript(installDevtoolsStub, { tabId, url: PAGE });
    await panel.setViewportSize({ width: 1280, height: 600 });
    await panel.goto(extUrl("panel.html"));
    await panel.getByTestId("panel-tab-user-state").click();
    await panel.getByTestId("login-who").waitFor({ timeout: 10_000 }).catch(() => log("登录态：没有等到现在是谁"));
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-who");

    // 填好的两样设定（在用的那份）
    await panel.getByTestId("login-keep").scrollIntoViewIfNeeded();
    await panel.getByTestId("login-identity-try").click();
    await panel.getByTestId("login-identity-result").waitFor({ timeout: 10_000 }).catch(() => log("登录态：试一下没有结果"));
    await panel.getByTestId("login-identity-result").scrollIntoViewIfNeeded().catch(() => undefined);
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-settings");

    // 改了字段路径没保存就试：结果旁提示“还没保存”
    await panel.getByTestId("login-identity-path").fill('data.user["name"]');
    await panel.getByTestId("login-identity-try").click();
    await panel.getByTestId("login-identity-unsaved").waitFor({ timeout: 10_000 }).catch(() => log("登录态：试草稿没有“还没保存”"));
    await panel.getByTestId("login-identity-result").scrollIntoViewIfNeeded().catch(() => undefined);
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-settings-draft");
    await panel.getByTestId("login-identity-path").fill("$.data.user.name");

    // 窄的面板（DevTools 停在右边）
    await panel.setViewportSize({ width: 560, height: 700 });
    await panel.getByTestId("login-keep").scrollIntoViewIfNeeded();
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-settings-560");
    await panel.setViewportSize({ width: 1280, height: 600 });

    // 空状态（没设过的那份）和勾选键名
    await panel.getByTestId("user-state-row").filter({ hasText: "测试账号 B" }).click();
    await panel.getByTestId("login-keep").scrollIntoViewIfNeeded();
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-settings-empty");
    await panel.getByTestId("login-keep-pick").click();
    await panel.getByTestId("login-keep-picker").waitFor({ timeout: 10_000 });
    for (const key of ["cookies-session_id", "localStorage-auth.accessToken"]) await panel.getByTestId(`login-pick-${key}`).click().catch(() => log(`登录态：勾不到 ${key}`));
    await panel.getByTestId("login-keep-picker").scrollIntoViewIfNeeded();
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-pick");
    await panel.getByTestId("login-keep-cancel").click();

    // 本人手动切到 B：列表上方出“已切到”的提示
    await panel.getByTestId("user-state-apply").click();
    await panel.getByTestId("user-state-applied").waitFor({ timeout: 10_000 }).catch(() => log("登录态：没有等到已切到"));
    await panel.locator(".login-list").evaluate((element) => element.scrollTo(0, 0));
    await panel.locator(".pn-ed").evaluate((element) => element.scrollTo(0, 0));
    await panel.waitForTimeout(200);
    await shoot(panel, "panel-login-switched");
  } finally {
    await panel.evaluate(() => chrome.runtime.sendMessage({ type: "omem-user-state:disable-profile" })).catch(() => undefined);
    await panel.evaluate(() => chrome.storage.local.remove(["omem.userStateProfiles", "omem.activeUserStateProfileId", "omem.assistant.sites"])).catch(() => undefined);
    await browser.unroute(`${SITE}/**`).catch(() => undefined);
    await browser.clearCookies({ domain: ".example.test" }).catch(() => undefined);
    await panel.close();
    await site.close();
  }
}
