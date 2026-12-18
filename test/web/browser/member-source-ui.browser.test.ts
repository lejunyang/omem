/** Browser contract for the real admin card and member account form, with a synthetic provider and
 * intercepted APIs. No installed plugin, member token, model call or running service is needed. */
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";
import { expect, it } from "vitest";
import { sdkAlias } from "../../../web/vite-plugin-pages.ts";
const executable = process.env.CHROMIUM || chromium.executablePath();
const entry = `
import { createApp, h } from "vue";
import { createRouter, createMemoryHistory } from "vue-router";
import "/web/src/styles.css";
import { state } from "/web/src/store.ts";
import { useSources } from "/web/src/modules/agent/lib/member-sources.ts";
import Card from "/web/src/modules/agent/components/MemberSourceCard.vue";
import Accounts from "/web/src/modules/agent/components/AgentAccounts.vue";
const admin = location.search.includes("admin");
state.me = {id: admin ? "demo-admin" : "demo-user", role: admin ? "owner" : "member", perms: []};
window.addEventListener("fixture-switch-user", () => { state.me = {...state.me, id:"other-demo-user"}; });
const router = createRouter({history: createMemoryHistory(), routes: [{path:"/",component:{}},{path:"/account",component:Accounts}]});
const app = createApp({setup(){const {sources} = useSources(); return () => admin ? sources.value.map(s => h(Card,{source:s,key:s.id})) : h(Accounts);}});
app.use(router); app.mount("#app");
`;
it.skipIf(!existsSync(executable))("saves runtime flags, picks and saves an exact plan model, and drops revoked and late results", async () => {
  // Render the same Vue components as production without running a dev server or proxying any traffic.
  const built = await build({ configFile: false, publicDir: false, logLevel: "error", plugins: [vue(), {
    name: "synthetic-member-ui",
    resolveId(id) { if (id === "/member-fixture.js") return "\0member-fixture"; },
    load(id) { if (id === "\0member-fixture") return entry; },
  }], resolve: { alias: sdkAlias }, build: { write: false, minify: false, target: "es2022", rollupOptions: { input: { fixture: "/member-fixture.js" }, output: { inlineDynamicImports: true } } } });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const result = Array.isArray(built) ? built[0] : built;
    if (!("output" in result)) throw new Error("fixture build did not finish");
    const chunk = result.output.find(file => file.type === "chunk" && file.isEntry);
    if (chunk?.type !== "chunk") throw new Error("fixture entry missing");
    const css = result.output.filter(file => file.type === "asset" && file.fileName.endsWith(".css")).map(file => file.type === "asset" ? String(file.source) : "").join("\n");
    const url = "http://fixture.invalid";
    browser = await chromium.launch({ executablePath: executable });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const source = { id: "sample", name: "Sample provider", credentialKind: "sample-creds", enabled: false, runtimes: { codex: { backend: "sample-c", enabled: false }, claude: { backend: "sample-a", enabled: false } } };
    const profiles = ["sample-c", "sample-a"].map(id => ({ id, name: id, pluginBackend: { memberModelSource: source.id } }));
    const saves: unknown[] = [];
    let authenticated = true;
    let otherUser = false;
    let credentialsLoginRequests = 0;
    let returnLate: (() => void) | undefined;
    let hold = false;
    await page.route("**/*", route => route.abort());
    await page.route("**/fixture.css", route => route.fulfill({ contentType: "text/css", body: css }));
    await page.route("**/member-fixture.js", route => route.fulfill({ contentType: "text/javascript", body: chunk.code }));
    await page.route(/\/fixture(?:\?.*)?$/, route => route.fulfill({ contentType: "text/html", body: '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app"></main><script type="module" src="/member-fixture.js"></script>' }));
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown) => route.fulfill({ json: body });
      if (path === "/api/ai/member-sources/sample") {
        const patch = route.request().postDataJSON(); saves.push(patch); source.enabled = patch.enabled;
        for (const r of ["claude", "codex"] as const) source.runtimes[r].enabled = patch.runtimes[r];
        return json({});
      }
      if (path === "/api/ai/member-sources") return json({ sources: [source] });
      if (path.endsWith("/sample/models")) {
        const oldMember = !otherUser;
        if (hold) { hold = false; await new Promise<void>(resolve => { returnLate = resolve; }); }
        return json({ authenticated, models: !oldMember ? [] : [
          { id: "p:01", group: "Personal", name: "Shared", runtimes: ["codex"] },
          { id: "p:02", group: "Team", name: "Shared", runtimes: ["codex"] },
          { id: "elsewhere", group: "Team", name: "Other runtime", runtimes: ["claude"] },
        ] });
      }
      if (path === "/api/me/agent-accounts/settings") { const patch = route.request().postDataJSON(); saves.push(patch); return json(patch); }
      if (path === "/api/me/agent-accounts") return json({ supported: true, owner: false, backends: [], profiles, ai: { profile: "sample-c", model: "" } });
      if (path === "/api/credentials") return json({ credentials: [{ kind: "sample-creds", name: "Sample credentials", describe: "", required: false, state: "none", plugin: "sample", commands: [], backends: [], missingInstall: [], sharing: { scope: "self", members: [] }, login: false, machine: false }], candidates: [] });
      if (path.endsWith("/login")) credentialsLoginRequests++;
      return json({});
    });
    await page.goto(url + "/fixture?admin");
    const parent = page.getByRole("switch", { name: "启用 Sample provider" });
    const runner = page.getByRole("switch", { name: "Sample provider · Codex" });
    expect(await runner.getAttribute("aria-disabled")).toBe("true");
    await parent.click();
    await runner.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Sample provider · Codex"]')?.getAttribute("aria-checked") === "true");
    expect(saves).toEqual([{ enabled: true, runtimes: { codex: false, claude: false } }, { enabled: true, runtimes: { codex: true, claude: false } }]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "/fixture");
    const model = page.getByRole("combobox", { name: "模型", exact: true });
    await model.click();
    await page.getByRole("option", { name: /Shared · Personal/ }).waitFor();
    await page.getByRole("option", { name: /Shared · Team/ }).click();
    await expect.poll(() => model.innerText()).toContain("Shared · Team");
    await page.getByRole("button", { name: "保存设置" }).click();
    await expect.poll(() => saves.at(-1)).toMatchObject({ profile: "sample-c", model: "p:02" });
    authenticated = false;
    await page.getByRole("button", { name: "刷新我的模型" }).click();
    await page.getByRole("button", { name: "去我的凭据连接" }).waitFor();
    expect(await model.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "保存设置" }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "去我的凭据连接" }).click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("cred-sample-creds");
    expect(credentialsLoginRequests).toBe(0);
    expect(await page.getByText("Shared · Team", { exact: true }).count()).toBe(0);
    // A slow result from a previously selected runtime may not populate the disabled runtime.
    authenticated = true; hold = true;
    await page.getByRole("button", { name: "刷新我的模型" }).click();
    await expect.poll(() => !!returnLate).toBe(true);
    await page.getByRole("combobox", { name: "默认后端" }).click();
    await page.getByRole("option", { name: "sample-a" }).click();
    returnLate!(); returnLate = undefined; await page.getByText("此运行方式未启用", { exact: true }).waitFor();
    expect(await model.isDisabled()).toBe(true);
    expect(await page.getByText("Shared · Team", { exact: true }).count()).toBe(0);
    // Same-page identity change, while the old member has a successful catalogue in flight.
    hold = true;
    await page.getByRole("combobox", { name: "默认后端" }).click();
    await page.getByRole("option", { name: "sample-c" }).click();
    await expect.poll(() => !!returnLate).toBe(true);
    otherUser = true;
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-switch-user")));
    await page.getByText("你的账号在此运行方式下暂无可用模型", { exact: true }).waitFor();
    const response = page.waitForResponse(r => r.url().endsWith("/sample/models"));
    (returnLate as unknown as () => void)(); await response;
    expect(await model.isDisabled()).toBe(true);
    expect(await page.getByText("Shared · Team", { exact: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally { await browser?.close(); }
}, 90_000);
