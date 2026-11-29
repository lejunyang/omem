import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Frame, type Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { UserStateMessage, UserStateMessageResponse } from "../src/shared/user-state-messages.ts";
import {
  ACTIVE_USER_STATE_PROFILE_STORAGE_KEY as activeKey,
  USER_STATE_PROFILE_STORAGE_KEY as profilesKey,
  createUserStateProfile,
  originsFromMatchPatterns,
  type UserStateProfile
} from "../src/shared/user-state-profiles.ts";
import { loginHost, startLoginSite } from "./fixtures/user-state-login.ts";
import { installDevtoolsStub, showPanelPage } from "./panel-page.ts";

type Scenario = "switch" | "tabs" | "restart";

export const userStateBrowserCommands = {
  runLoginScenario: (async (command, scenario: Scenario) => {
    const { context } = command as unknown as { context: BrowserContext };
    const site = await startLoginSite(loginHost);
    const other = await startLoginSite("127.0.0.1");
    try {
      if (scenario === "restart") return await verifyRestart(site.origin);
      const pages: Page[] = [];
      const open = async () => {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        pages.push(page);
        return page;
      };
      const extension = await open();
      await openExtension(context, extension);
      try {
        const main = await open();
        const unrelated = await open();
        const second = await open();
        await Promise.all([
          main.goto(site.origin + "/account"),
          second.goto(site.origin + "/account"),
          unrelated.goto(other.origin + "/account")
        ]);
        await login(main, "A");
        await login(unrelated, "B");
        const profileA = buildProfile(site.origin, "A");
        const profileB = buildProfile(site.origin, "B", "patch-only");
        await seedProfiles(extension, [profileA, profileB]);

        // HTTP 回环安全上下文也必须实际接收、发送这些 Cookie，扩展断言才有意义。
        const probe = await main.evaluate(async () => {
          const { cookies } = await fetch("/scoped/cookies").then((response) => response.json());
          return { cookies: cookies as string, visible: document.cookie };
        });
        console.log("login fixture cookie support:", {
          hostSession: probe.cookies.includes("__Host-session=A"),
          path: probe.cookies.includes("variant=path-A"),
          parent: probe.cookies.includes("shared=A"),
          partitioned: probe.cookies.includes("variant=partition-A")
        });
        assert.match(probe.cookies, /__Host-session=A/);
        assert.doesNotMatch(probe.visible, /__Host-session/);
        assert.match(probe.cookies, /variant=path-A/);
        assert.match(probe.cookies, /shared=A/);
        assert.match(probe.cookies, /variant=partition-A/);

        if (scenario === "switch") await verifySwitch(extension, main, unrelated, profileA, profileB);
        else {
          const otherPort = await open();
          const url = new URL("/account", other.origin);
          url.hostname = loginHost;
          await otherPort.goto(url.href);
          await verifyTabs(extension, main, second, unrelated, otherPort);
        }
        return await browserVersion(main);
      } finally {
        await Promise.all(pages.map((page) => page.close()));
      }
    } finally {
      await Promise.all([site.close(), other.close()]);
    }
  }) satisfies BrowserCommand<[Scenario]>
};

async function verifySwitch(
  extension: Page, main: Page, unrelated: Page, profileA: UserStateProfile, profileB: UserStateProfile
) {
  const embedUrl = new URL("/partition", main.url()).href;
  await unrelated.evaluate((url) => {
    const frame = document.createElement("iframe");
    frame.src = url;
    document.body.append(frame);
  }, embedUrl);
  await unrelated.frameLocator('iframe[src$="/partition"]').locator("#frame").waitFor();
  const embedded = unrelated.frame({ url: embedUrl })!;
  assert.match(await embedded.evaluate(() => document.cookie), /variant=embedded/);
  await send(extension, { type: "omem-user-state:capture", profile: profileA });
  const savedA = await savedProfile(extension, "A");
  assert.equal(Object.values(savedA.storageByScope)[0]?.localStorage.token, "token-A", "停用档案必须捕获已存在的令牌");
  const savedSession = savedA.cookieJar.find((cookie) => cookie.name === "__Host-session");
  assert.ok(savedSession?.httpOnly && savedSession.secure);
  assert.ok(savedA.cookieJar.some((cookie) => cookie.domain === ".accounts.localhost"));
  assert.ok(savedA.cookieJar.some((cookie) => cookie.path === "/scoped"));
  assert.equal(savedA.cookieJar.filter((cookie) => cookie.name === "variant").length, 3);

  await login(main, "");
  await login(main, "B");
  await send(extension, { type: "omem-user-state:capture", profile: profileB });

  // Patch B 时保留档案以外的数据，然后由 A 的清空模式删掉 B 的普通与分区 Cookie 和两类存储键。
  await main.evaluate(async () => {
    await fetch("/keep-cookie", { method: "POST" });
    localStorage.setItem("keep", "local");
    sessionStorage.setItem("keep", "session");
  });
  await applySaved(extension, "B");
  await assertAccount(main, "B", "local-B");
  assert.deepEqual(await readKeys(main, "keep"), ["local", "session"]);
  assert.match(await pageCookies(main), /keep=yes/);

  await applySaved(extension, "A");
  assert.equal(await main.locator("#account").textContent(), "B", "已打开页面继续显示旧账号，直到刷新");
  assert.equal(await whoami(main), "A", "刷新前网络请求已使用目标会话");
  await main.reload();
  await assertAccount(main, "A", null);
  assert.deepEqual(await readKeys(main, "keep"), [null, null]);
  const cookiesA = await pageCookies(main);
  assert.doesNotMatch(cookiesA, /(?:extra|extraPartition|keep)=/);
  assert.match(cookiesA, /variant=normal-A/);
  assert.match(cookiesA, /variant=path-A/);
  assert.match(cookiesA, /variant=partition-A/);
  assert.match(cookiesA, /shared=A/);
  assert.match(await embedded.evaluate(() => document.cookie), /variant=embedded/);
  assert.equal(await whoami(unrelated), "B");
  assert.deepEqual(await readKeys(unrelated, "extra"), ["local-B", "session-B"]);

  await applySaved(extension, "B");
  await main.reload();
  await assertAccount(main, "B", "local-B");
  assert.match(await pageCookies(main), /variant=partition-B/);
  await applySaved(extension, "A");
  await main.reload();
  await assertAccount(main, "A", null);
  await waitForStorageHook(main);

  await send(extension, { type: "omem-user-state:disable-profile" });
  assert.equal(await activeProfile(extension), null);
  await assertAccount(main, "A", null);
  await login(main, "B");
  assert.equal((await savedProfile(extension, "A")).cookieJar.find((cookie) => cookie.name === "__Host-session")?.value, "A");
  assert.equal(Object.values((await savedProfile(extension, "A")).storageByScope)[0]?.localStorage.token, "token-A");
}

async function verifyTabs(
  extension: Page, main: Page, second: Page, unrelated: Page, otherPort: Page
) {
  await second.evaluate(() => sessionStorage.setItem("marker", "second-tab"));
  await otherPort.evaluate(() => localStorage.setItem("token", "other-port"));
  // 档案的编辑在 DevTools 的「登录态」页：把扩展页换成面板（带 chrome.devtools 替身）
  await extension.addInitScript(installDevtoolsStub, -1);
  await extension.goto(extension.url().replace("popup.html", "panel.html"));
  await showPanelPage(extension, "user-state");
  await extension.getByTestId("user-state-capture").click();
  await extension.getByText("已从 2 个匹配的标签页存下现在的登录。", { exact: true }).waitFor();
  await main.evaluate(() => {
    localStorage.setItem("token", "local-drift");
    sessionStorage.setItem("marker", "session-drift");
  });

  await extension.getByTestId("user-state-apply").click();
  // 应用以后给的是验证时留给界面的那句话：已打开的页面要刷新
  await extension.getByTestId("user-state-applied").getByText("已经打开的页面要刷新才会显示这个账号").waitFor();
  assert.deepEqual(await storageState(main), ["token-A", "marker-A"]);
  assert.deepEqual(await storageState(second), ["token-A", "second-tab"]);
  const frame = main.frame({ url: new URL("/frame", main.url()).href })!;
  assert.equal(await whoami(frame), "A");
  assert.deepEqual(await storageState(frame), ["token-A", "marker-A"]);
  assert.deepEqual(await storageState(unrelated), ["token-B", "marker-B"]);
  assert.deepEqual(await storageState(otherPort), ["other-port", null]);
  assert.equal(await whoami(otherPort), "A", "同主机的 Cookie 仍跨端口共享");

  await main.reload();
  await assertAccount(main, "A", null);
  await waitForStorageHook(main);
  await main.evaluate(() => {
    localStorage.setItem("afterReload", "tracked");
    sessionStorage.setItem("afterReload", "tracked");
  });
  await extension.waitForFunction((key) => {
    const enabled = (profiles: UserStateProfile[]) => profiles.find((item) => item.enabled);
    return chrome.storage.local.get(key).then((items) => Object.values(enabled(items[key])!.storageByScope).some(
      (entry) => entry.localStorage.afterReload === "tracked"
        && Object.values(entry.sessionStorageByTab).some((session) => session.afterReload === "tracked")
    ));
  }, profilesKey);
}

async function verifyRestart(origin: string) {
  const directory = await mkdtemp(join(tmpdir(), "omem-user-state-e2e-"));
  const profileDir = join(directory, "profile");
  const path = join(directory, "extension");
  const executablePath = process.env.E2E_BROWSER_EXECUTABLE_PATH;
  const launch = () => chromium.launchPersistentContext(profileDir, {
    channel: executablePath ? undefined : "chromium",
    executablePath,
    headless: true,
    args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`]
  });
  try {
    // 用仅获当前主机权限的扩展重启。通用 e2e 的 <all_urls> 会掩盖 Cookie 授权边界。
    await cp(fileURLToPath(new URL("../dist", import.meta.url)), path, { recursive: true });
    const manifestPath = join(path, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.host_permissions = originsFromMatchPatterns([origin + "/*"], true);
    await writeFile(manifestPath, JSON.stringify(manifest));
    let context = await launch();
    try {
      const extension = await context.newPage();
      await openExtension(context, extension);
      const page = await context.newPage();
      await page.goto(origin + "/account");
      await login(page, "A");
      const profile = buildProfile(origin, "A");
      await seedProfiles(extension, [profile]);
      await send(extension, { type: "omem-user-state:capture", profile });
      const saved = await savedProfile(extension, "A");
      console.log("single host grant cookie support:", {
        hostSession: saved.cookieJar.some((cookie) => cookie.name === "__Host-session"),
        parent: saved.cookieJar.some((cookie) => cookie.name === "shared"),
        partitioned: saved.cookieJar.some((cookie) => cookie.partitionKey)
      });
      assert.ok(saved.cookieJar.some((cookie) => cookie.name === "__Host-session"));
      assert.ok(saved.cookieJar.some((cookie) => cookie.name === "variant" && cookie.partitionKey));
      assert.ok(saved.cookieJar.some((cookie) => cookie.name === "variant" && !cookie.partitionKey));
      assert.ok(saved.cookieJar.every((cookie) => cookie.name !== "shared"), "只授权子域时 Chromium 不返回父域 Cookie");
      await applySaved(extension, "A");
    } finally {
      await context.close();
    }

    context = await launch();
    try {
      const extension = await context.newPage();
      await openExtension(context, extension);
      assert.equal(await activeProfile(extension), "A");
      assert.equal((await savedProfile(extension, "A")).enabled, true);
      const page = await context.newPage();
      await page.goto(origin + "/account");
      assert.equal(await whoami(page), "A");
      assert.equal((await storageState(page))[0], "token-A");
      await waitForStorageHook(page);
      await page.evaluate(() => localStorage.setItem("afterRestart", "tracked"));
      await extension.waitForFunction((key) => chrome.storage.local.get(key).then((items) =>
        Object.values((items[key] as UserStateProfile[])[0].storageByScope).some(
          (entry) => entry.localStorage.afterRestart === "tracked"
        )
      ), profilesKey);
      return await browserVersion(page);
    } finally {
      await context.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function buildProfile(origin: string, id: string, applyMode: UserStateProfile["applyMode"] = "clear-then-apply") {
  return createUserStateProfile({
    id, name: id, matchPatterns: [origin + "/*"], now: Date.now(), applyMode,
    controls: { cookie: true, webStorage: true }
  });
}

async function openExtension(context: BrowserContext, page: Page) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await page.goto(new URL("/popup.html", worker.url()).href);
}

async function send(extension: Page, message: UserStateMessage): Promise<UserStateMessageResponse> {
  const result: UserStateMessageResponse = await extension.evaluate((msg) => chrome.runtime.sendMessage(msg), message);
  assert.equal(result.ok, true, result.error);
  return result;
}

async function seedProfiles(extension: Page, profiles: UserStateProfile[]) {
  await extension.evaluate((items) => chrome.storage.local.set(items), { [profilesKey]: profiles, [activeKey]: null });
}

async function savedProfile(extension: Page, id: string): Promise<UserStateProfile> {
  return extension.evaluate(async ({ key, id }) => {
    const profiles: UserStateProfile[] = (await chrome.storage.local.get(key))[key];
    return profiles.find((profile) => profile.id === id)!;
  }, { key: profilesKey, id });
}

async function activeProfile(extension: Page) {
  return extension.evaluate(async (key) => (await chrome.storage.local.get(key))[key], activeKey);
}

async function applySaved(extension: Page, id: string) {
  return send(extension, { type: "omem-user-state:apply-profile", profile: await savedProfile(extension, id) });
}

async function login(page: Page, account: "A" | "B" | "") {
  await page.getByRole("button", { name: account ? `登录 ${account}` : "退出", exact: true }).click();
  await page.locator("#account").getByText(account || "未登录", { exact: true }).waitFor();
  assert.equal(await whoami(page), account || null);
}

async function whoami(page: Page | Frame): Promise<string | null> {
  return page.evaluate(async () => (await fetch("/whoami").then((response) => response.json())).account);
}

async function pageCookies(page: Page): Promise<string> {
  return page.evaluate(async () => (await fetch("/scoped/cookies").then((response) => response.json())).cookies);
}

async function readKeys(page: Page | Frame, key: string) {
  return page.evaluate((key) => [localStorage.getItem(key), sessionStorage.getItem(key)], key);
}

async function storageState(page: Page | Frame) {
  return page.evaluate(() => [localStorage.getItem("token"), sessionStorage.getItem("marker")]);
}

async function assertAccount(page: Page, account: "A" | "B", extra: string | null) {
  assert.equal(await whoami(page), account);
  await page.locator("#account").getByText(account, { exact: true }).waitFor();
  assert.deepEqual(await storageState(page), [`token-${account}`, `marker-${account}`]);
  assert.deepEqual(await readKeys(page, "extra"), [extra, extra && "session-B"]);
}

async function browserVersion(page: Page) {
  const version = await page.evaluate(() => /Chrome\/[\d.]+/.exec(navigator.userAgent)?.[0] ?? navigator.userAgent);
  console.log("login fixture browser:", version);
  return version;
}

async function waitForStorageHook(page: Page) {
  await page.waitForFunction(() => (window as Window & { __omemUserStateHook?: boolean }).__omemUserStateHook);
}
