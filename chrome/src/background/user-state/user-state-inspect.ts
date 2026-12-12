import { loginIdentitySchema, loginOriginMatches, loginStateResultSchema } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";
import type { UserStateProfile } from "../../shared/user-state/user-state-profiles.ts";
import { userStateProfileMatchesUrl } from "../../shared/user-state/user-state-profiles.ts";
import { loadAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { readUserStateMetadata } from "../../inject/user-state/user-state-metadata.ts";
import type { PageFetchInput } from "../../inject/browser-fetch.ts";
import type { LoginIdentity } from "../../shared/user-state/user-state-settings.ts";

/** 编辑页也按同样的站点和无痕边界取身份；label 在 MAIN world 已遮盖并限长，这里只核对长度。 */
export async function inspectUserStateIdentity(profile: UserStateProfile, tabId: number, expiresAt = Date.now() + 15_000, draft?: LoginIdentity) {
  // 草稿与已存探针只在来源上不同，取值和同源校验共用同一条路径，试取不保存。
  const probe = draft ?? profile.identity;
  if (!probe) return undefined;
  const identity = loginIdentitySchema.parse(probe);
  const tab = await chrome.tabs.get(tabId);
  const sites = await loadAssistantSites(chrome.storage.local);
  if (!tab.url || tab.incognito || !userStateProfileMatchesUrl(profile, tab.url) || !matchesAnyHost(sites, tab.url)
    || !matchesAnyHost(sites, identity.url) || !loginOriginMatches(profile.matchPatterns, identity.url)
    || new URL(identity.url).origin !== new URL(tab.url).origin) throw new Error("身份探针须在档案的同源站点和助手站点名单里");
  const [injected] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["inject/browser-fetch.js"] });
  const [reply] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [injected!.documentId!] }, world: "MAIN",
    func: (input: PageFetchInput, probe: LoginIdentity) => (globalThis as typeof globalThis & {
      __omemBrowserIdentityFetch: (input: PageFetchInput, probe: LoginIdentity) => Promise<{ label: string } | undefined>
    }).__omemBrowserIdentityFetch(input, probe),
    args: [{ url: identity.url, method: "GET", id: crypto.randomUUID(), expiresAt }, identity] });
  const value = reply?.result;
  return value && typeof value.label === "string" && value.label.length <= 200 ? { label: value.label } : undefined;
}

/** Cookie API 只在扩展内读值；跨边界对象逐字段构造，禁止展开 Chrome 或档案对象。 */
export async function inspectUserState(profiles: UserStateProfile[], tabId: number, expiresAt: number) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || tab.incognito || !matchesAnyHost(await loadAssistantSites(chrome.storage.local), tab.url)) throw new Error("无法读取这个标签页的登录态");
  const origin = new URL(tab.url).origin;
  // 助手看到的是“这一页能用的登录数据”，父域 Cookie 也算；值只用来数长度。
  const page = new URL(tab.url);
  const cookies = (await chrome.cookies.getAll({ partitionKey: {} } as chrome.cookies.GetAllDetails))
    .filter(cookie => cookieAppliesTo(cookie, page));
  const [storage] = await chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: readUserStateMetadata, args: [origin] });
  const active = profiles.find(profile => profile.enabled && userStateProfileMatchesUrl(profile, tab.url!));
  const identity = active ? await inspectUserStateIdentity(active, tabId, expiresAt) : undefined;
  return loginStateResultSchema.parse({
    profiles: profiles.slice(0, 200).map(profile => ({ id: profile.id, name: profile.name, sites: profile.matchPatterns,
      active: profile.enabled && userStateProfileMatchesUrl(profile, tab.url!), updatedAt: profile.updatedAt, keep: profile.keep, identity: profile.identity })),
    cookies: cookies.filter(cookie => cookie.name && cookie.name.length <= 256).slice(0, 200).map(cookie => ({
      name: cookie.name, domain: cookie.domain.slice(0, 256), path: cookie.path.slice(0, 512), httpOnly: cookie.httpOnly,
      secure: cookie.secure, session: cookie.session, partitioned: !!(cookie as chrome.cookies.Cookie & { partitionKey?: unknown }).partitionKey, valueLength: cookie.value.length
    })),
    localStorage: storage?.result?.localStorage ?? [], sessionStorage: storage?.result?.sessionStorage ?? [], identity
  });
}

/** 与浏览器投递一致：父域 Cookie 也适用于子域，路径要能覆盖当前页。 */
function cookieAppliesTo(cookie: chrome.cookies.Cookie, page: URL) {
  const host = page.hostname.toLowerCase();
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  if (domain !== host && !host.endsWith("." + domain)) return false;
  return cookie.path === "/" || page.pathname === cookie.path
    || page.pathname.startsWith(cookie.path.endsWith("/") ? cookie.path : cookie.path + "/");
}
