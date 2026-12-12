import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUserStateProfile, storageScopeKey, USER_STATE_PROFILE_STORAGE_KEY as profilesKey, ACTIVE_USER_STATE_PROFILE_STORAGE_KEY as activeKey } from "../../shared/user-state/user-state-profiles.ts";
import { ASSISTANT_SITES_STORAGE_KEY } from "../../shared/bridge/assistant-sites.ts";
import { userStateIdentityLabel } from "../../shared/user-state/user-state-identity.ts";
import { validateUserStateSettings } from "../../shared/user-state/user-state-settings.ts";
import { readUserStateMetadata } from "../../inject/user-state/user-state-metadata.ts";
import { planUserStateStorage } from "../../shared/user-state/user-state-storage-plan.ts";
const secret = "DO_NOT_EXPORT_LOGIN_VALUE";
const origin = "https://shop.example.test";
const keep = { cookies: ["sid"], localStorage: ["token"], sessionStorage: ["session"] };
const settings = { name: "测试账号 A", sites: [origin + "/*"], keep, identity: { url: origin + "/whoami", path: '$.user["display.name"]' } };
let data: Record<string, unknown>;
let api: { cookies: { set: ReturnType<typeof vi.fn> }; tabs: { get: ReturnType<typeof vi.fn>; reload: ReturnType<typeof vi.fn> }; permissions: { contains: ReturnType<typeof vi.fn> }; scripting: { executeScript: ReturnType<typeof vi.fn> } };
beforeEach(() => {
  vi.resetModules();
  data = { [profilesKey]: [], [activeKey]: null, [ASSISTANT_SITES_STORAGE_KEY]: ["shop.example.test"] };
  api = {
    cookies: { getAll: vi.fn(async () => ["sid", "other"].map(name => ({ name, value: secret, domain: "shop.example.test", path: "/", secure: true, httpOnly: true, session: true, storeId: "0" }))), set: vi.fn(async () => ({})) },
    tabs: { get: vi.fn(async () => ({ id: 7, url: origin + "/account", incognito: false })), query: vi.fn(async () => [{ id: 7, url: origin + "/account" }, { id: 8, url: origin + "/account" }]), reload: vi.fn(async () => {}) },
    permissions: { contains: vi.fn(async () => true) },
    scripting: { executeScript: vi.fn(async (input: { func?: Function; files?: string[]; args?: unknown[] }) => {
      if (input.files) return [{ documentId: "document" }];
      if (input.func?.name === "readUserStateMetadata") return [{ result: { localStorage: [{ key: "token", valueLength: secret.length, value: secret }], sessionStorage: [{ key: "session", valueLength: secret.length, value: secret }] } }];
      if ((input.args?.[0] as { type?: string })?.type === "capture") return [{ result: { localStorage: { token: secret, other: secret }, sessionStorage: { session: secret, other: secret } } }];
      return [{ documentId: "document", result: null }];
    }) },
    runtime: { getURL: () => "chrome-extension://test/" },
    storage: { local: { get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, data[key]])), set: async (items: object) => Object.assign(data, items) } }
  } as typeof api;
  vi.stubGlobal("chrome", api);
});
afterEach(() => vi.unstubAllGlobals());
function noValues(value: unknown) { expect(JSON.stringify(value)).not.toContain(secret); }
it("键名清单逐字段输出，页面伪造的多余值不会出扩展", async () => {
  const { readUserState } = await import("./user-state-service.ts");
  const result = await readUserState(7, Date.now() + 1000);
  noValues(result);
  expect(result.cookies).toHaveLength(2);
  expect(result.localStorage).toEqual([{ key: "token", valueLength: secret.length }]);
});
it("确认设定只存 keep 中的键，切换只写它们且只刷新指定页，停用保留当前值", async () => {
  const { configureUserStateProfile, switchUserState } = await import("./user-state-service.ts");
  const profile = await configureUserStateProfile({ ...settings, identity: undefined }); noValues(profile);
  const capture = await switchUserState({ action: "capture", profile: profile.id, tabId: 7 }); noValues(capture);
  const saved = (data[profilesKey] as ReturnType<typeof createUserStateProfile>[])[0];
  expect(saved.cookieJar.map(cookie => cookie.name)).toEqual(["sid"]);
  expect(Object.values(saved.storageByScope)[0].localStorage).toEqual({ token: secret });
  expect(Object.values(saved.storageByScope)[0].sessionStorageByTab["7:0"]).toEqual({ session: secret });
  noValues(await switchUserState({ action: "apply", profile: profile.id, tabId: 7 }));
  expect(api.tabs.reload).toHaveBeenCalledExactlyOnceWith(7);
  expect(api.cookies.set).toHaveBeenCalledTimes(1);
  const calls = api.scripting.executeScript.mock.calls.map(([input]) => input).filter(input => input.args?.[0]?.type === "apply");
  expect(calls.map(input => input.target.tabId)).toEqual([7]);
  noValues(await switchUserState({ action: "disable", tabId: 7 }));
  expect(data[activeKey]).toBeNull();
  expect(saved.cookieJar[0].value).toBe(secret);
});
it("自动回写同样遵循 keep", async () => {
  const { configureUserStateProfile, switchUserState, handleUserStateMessage, handleUserStateCookieChange } = await import("./user-state-service.ts");
  const profile = await configureUserStateProfile({ ...settings, identity: undefined });
  await switchUserState({ action: "capture", profile: profile.id, tabId: 7 });
  await switchUserState({ action: "apply", profile: profile.id, tabId: 7 });
  noValues(await handleUserStateMessage({ type: "omem-user-state:storage-changed", profileId: profile.id, area: "localStorage", action: "setItem", key: "other", value: secret }, { frameId: 0, url: origin + "/account", tab: { id: 7 } as chrome.tabs.Tab }));
  await handleUserStateCookieChange({ cause: "explicit", removed: false, cookie: { name: "other", value: secret, domain: "shop.example.test", path: "/", secure: true } as chrome.cookies.Cookie });
  expect((data[profilesKey] as ReturnType<typeof createUserStateProfile>[])[0].cookieJar.map(cookie => cookie.name)).toEqual(["sid"]);
  expect(Object.values((data[profilesKey] as ReturnType<typeof createUserStateProfile>[])[0].storageByScope)[0].localStorage).toEqual({ token: secret });
});
it("身份路径共用字段解析，仅取标量，敏感路径遮盖，其他响应不外发", () => {
  const identity = settings.identity;
  const label = userStateIdentityLabel({ user: { "display.name": "账号 A", token: secret }, other: secret }, identity);
  expect(label).toEqual({ label: "账号 A" }); noValues(label);
  expect(userStateIdentityLabel({ user: { "display.name": { token: secret } } }, identity)).toBeUndefined();
  const masked = userStateIdentityLabel({ token: secret }, { ...identity, path: "$.token" }); noValues(masked);
  expect(masked).toEqual({ label: "[REDACTED]" });
  expect(userStateIdentityLabel({ user: { "display.name": "Bearer " + secret } }, identity)).toEqual({ label: "Bearer [REDACTED]" });
});
it.each([
  { ...settings, identity: { ...settings.identity, url: "https://other.example.test/whoami" } },
  { ...settings, identity: { ...settings.identity, path: "$.user()" } },
  { ...settings, identity: { ...settings.identity, method: "POST" } },
  { ...settings, identity: { ...settings.identity, url: origin + "/whoami?token=" + secret } }
])("拒绝越源、非法路径、写探针和带凭据地址", invalid => {
  expect(() => validateUserStateSettings(invalid, ["shop.example.test"])).toThrow();
});
it("缺父域授权返回固定原因且不写入", async () => {
  const { configureUserStateProfile, switchUserState } = await import("./user-state-service.ts");
  const profile = await configureUserStateProfile({ ...settings, identity: undefined });
  api.permissions.contains.mockResolvedValue(false);
  const result = await switchUserState({ action: "apply", profile: profile.id, tabId: 7 }); noValues(result);
  expect(result).toMatchObject({ ok: false, reasons: ["parent_domain_permission"] });
  expect(api.cookies.set).not.toHaveBeenCalled();
});
it("keep 清空模式只清列出的键，没有 keep 的旧档案仍保留旧计划", () => {
  const profile = createUserStateProfile({ id: "old", name: "旧档案", matchPatterns: [origin + "/*"], now: 1, applyMode: "clear-then-apply" });
  expect(planUserStateStorage(profile, origin, 7).clearKeys).toBeUndefined();
  expect(planUserStateStorage({ ...profile, keep }, origin, 7).clearKeys).toEqual({ localStorage: ["token"], sessionStorage: ["session"] });
});
it("真实探针入口不返回整段响应，缺字段和对象不交 label", async () => {
  vi.stubGlobal("location", { origin });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ user: { "display.name": "账号 A", token: secret }, hidden: secret }), { headers: { "content-type": "application/json" } })));
  const target = globalThis as typeof globalThis & { __omemBrowserFetch?: unknown; __omemBrowserIdentityFetch?: Function };
  delete target.__omemBrowserFetch;
  await import("../../inject/browser-fetch.ts");
  const input = { url: settings.identity.url, method: "GET", expiresAt: Date.now() + 1000, id: "probe" };
  const result = await target.__omemBrowserIdentityFetch!(input, settings.identity);
  noValues(result); expect(result).toEqual({ label: "账号 A" });
  expect(await target.__omemBrowserIdentityFetch!(input, { ...settings.identity, path: "$.user" })).toBeUndefined();
  expect(await target.__omemBrowserIdentityFetch!(input, { ...settings.identity, path: "$.missing" })).toBeUndefined();
  delete target.__omemBrowserFetch; delete target.__omemBrowserIdentityFetch;
});

function storedProfile() {
  return (data[profilesKey] as ReturnType<typeof createUserStateProfile>[])[0];
}

it("configure 只改身份时保留 keep、快照和手动接管选择，省略身份时保留原探针", async () => {
  const { handleUserStateMessage } = await import("./user-state-service.ts");
  const scope = { origin, topLevelSite: origin, frameUrl: origin };
  const profile = { ...createUserStateProfile({ id: "p1", name: "账号 A", matchPatterns: settings.sites, now: 1 }),
    keep, identity: settings.identity, controls: { cookie: false, webStorage: false },
    cookieJar: [{ name: "other", value: secret, domain: "shop.example.test", path: "/", secure: true, httpOnly: true, session: true, storeId: "0" }],
    storageByScope: { [storageScopeKey(scope)]: { scope, localStorage: { other: secret }, sessionStorageByTab: { "7:0": { other: secret } } } } };
  data[profilesKey] = [profile];
  const identity = { ...settings.identity, path: "$.name" };
  noValues(await handleUserStateMessage({ type: "omem-user-state:configure", settings: { profile: "p1", sites: settings.sites, identity } }));
  expect(storedProfile()).toMatchObject({ keep, identity, controls: profile.controls, cookieJar: [{ name: "other", value: secret }], storageByScope: profile.storageByScope });
  await handleUserStateMessage({ type: "omem-user-state:configure", settings: { profile: "p1", sites: settings.sites, keep } });
  expect(storedProfile().identity).toEqual(identity);
  expect(storedProfile().cookieJar).toEqual([]);
  expect(Object.values(storedProfile().storageByScope)[0]).toMatchObject({ localStorage: {}, sessionStorageByTab: { "7:0": {} } });
});

it("keep 同类仍有键时保留手动接管；有键与无键翻转才联动，已存值当场裁掉", async () => {
  const { configureUserStateProfile, switchUserState, handleUserStateMessage } = await import("./user-state-service.ts");
  const profile = await configureUserStateProfile(settings);
  await switchUserState({ action: "capture", profile: profile.id, tabId: 7 });
  storedProfile().controls = { cookie: false, webStorage: false };
  const configure = (next: typeof keep | null) => handleUserStateMessage({ type: "omem-user-state:configure", settings: { profile: profile.id, sites: settings.sites, keep: next } });
  noValues(await configure({ cookies: ["other"], localStorage: [], sessionStorage: ["new"] }));
  expect(storedProfile().controls).toEqual({ cookie: false, webStorage: false });
  expect(storedProfile().cookieJar).toEqual([]);
  expect(Object.values(storedProfile().storageByScope)[0]).toMatchObject({ localStorage: {}, sessionStorageByTab: { "7:0": {} } });
  await configure({ cookies: [], localStorage: [], sessionStorage: ["new"] });
  expect(storedProfile().controls).toEqual({ cookie: false, webStorage: false });
  await configure({ cookies: ["sid"], localStorage: [], sessionStorage: [] });
  expect(storedProfile().controls).toEqual({ cookie: true, webStorage: false });
  await configure({ cookies: ["sid"], localStorage: ["token"], sessionStorage: [] });
  expect(storedProfile().controls).toEqual({ cookie: true, webStorage: true });
  await configure(null);
  expect(storedProfile().keep).toBeUndefined();
  expect(storedProfile().controls).toEqual({ cookie: true, webStorage: true });
  expect(storedProfile().cookieJar).toEqual([]);
});

it("存整份档案只保存探针和显式清掉探针都不改接管项；助手仍要求 keep", async () => {
  const { configureUserStateProfile, handleUserStateMessage } = await import("./user-state-service.ts");
  const profile = createUserStateProfile({ id: "old", name: "旧档案", matchPatterns: settings.sites, now: 1 });
  data[profilesKey] = { "0": profile };
  noValues(await handleUserStateMessage({ type: "omem-user-state:configure", settings: { profile: "old", sites: settings.sites, identity: settings.identity } }));
  expect(storedProfile().keep).toBeUndefined();
  expect(storedProfile().controls).toEqual(profile.controls);
  await handleUserStateMessage({ type: "omem-user-state:configure", settings: { profile: "old", sites: settings.sites, identity: null } });
  expect(storedProfile().identity).toBeUndefined();
  expect(() => configureUserStateProfile({ name: "助手提议", sites: settings.sites } as never)).toThrow();
  expect(() => configureUserStateProfile({ ...settings, keep: null } as never)).toThrow();
});

it("identity 消息使用草稿试取且不保存，不传草稿仍读已存探针", async () => {
  const { handleUserStateMessage } = await import("./user-state-service.ts");
  const profile = { ...createUserStateProfile({ id: "p1", name: "账号 A", matchPatterns: settings.sites, now: 1 }), identity: settings.identity };
  data[profilesKey] = [profile];
  const before = JSON.stringify(data);
  api.scripting.executeScript.mockResolvedValue([{ documentId: "document", result: { label: "账号 A", hidden: secret } }]);
  const draft = { ...settings.identity, path: "$.name" };
  const result = await handleUserStateMessage({ type: "omem-user-state:identity", profileId: "p1", tabId: 7, identity: draft });
  noValues(result);
  expect(result).toEqual({ ok: true, identity: { label: "账号 A" } });
  expect(api.scripting.executeScript.mock.calls.at(-1)![0].args![1]).toEqual(draft);
  expect(JSON.stringify(data)).toBe(before);
  await handleUserStateMessage({ type: "omem-user-state:identity", profileId: "p1", tabId: 7 });
  expect(api.scripting.executeScript.mock.calls.at(-1)![0].args![1]).toEqual(settings.identity);
});

it.each([
  { url: "https://other.example.test/me", path: "$.name" },
  { url: origin + ":8443/me", path: "$.name" },
  { url: origin + "/me", path: "$.name()" },
  { url: origin + "/me", path: "$.name", method: "POST" },
  { url: origin + "/me?token=" + secret, path: "$.name" },
])("草稿和已存探针使用同一校验拒绝非法输入：%j", async invalid => {
  const { handleUserStateMessage } = await import("./user-state-service.ts");
  data[profilesKey] = [createUserStateProfile({ id: "p1", name: "账号 A", matchPatterns: settings.sites, now: 1 })];
  const before = JSON.stringify(data);
  await expect(handleUserStateMessage({ type: "omem-user-state:identity", profileId: "p1", tabId: 7, identity: invalid } as never)).rejects.toThrow();
  expect(api.scripting.executeScript).not.toHaveBeenCalled();
  expect(JSON.stringify(data)).toBe(before);
});

it.each(["assistant", "profile", "incognito"])("草稿取值仍受 %s 范围约束", async boundary => {
  const { handleUserStateMessage } = await import("./user-state-service.ts");
  data[profilesKey] = [createUserStateProfile({ id: "p1", name: "账号 A", matchPatterns: boundary === "profile" ? ["https://other.example.test/*"] : settings.sites, now: 1 })];
  if (boundary === "assistant") data[ASSISTANT_SITES_STORAGE_KEY] = [];
  if (boundary === "incognito") api.tabs.get.mockResolvedValue({ id: 7, url: origin + "/account", incognito: true });
  await expect(handleUserStateMessage({ type: "omem-user-state:identity", profileId: "p1", tabId: 7, identity: settings.identity })).rejects.toThrow("同源站点和助手站点名单");
  expect(api.scripting.executeScript).not.toHaveBeenCalled();
});

it("编辑页新建存整份档案仍使用原来的默认接管项", async () => {
  const { handleUserStateMessage } = await import("./user-state-service.ts");
  noValues(await handleUserStateMessage({ type: "omem-user-state:configure", settings: { name: "整份档案", sites: settings.sites, keep: null } }));
  expect(storedProfile().controls).toEqual({ cookie: true, webStorage: false });
  expect(storedProfile().keep).toBeUndefined();
});
