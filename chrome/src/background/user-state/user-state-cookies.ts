import {
  cookieIdentityKey, userStateCookieUrl, type StoredCookie, type UserStateProfile
} from "../../shared/user-state/user-state-profiles.ts";

type CookiePartitionKey = { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
type ChromeCookie = chrome.cookies.Cookie & { partitionKey?: CookiePartitionKey };

// Chrome 119 起支持 partitionKey，当前 @types/chrome 的 Cookie API 还没有这个字段。
const guardedChanges = new Map<string, number>();

/** 捕获和清理使用相同的范围，避免把档案没有权接管的 Cookie 删掉。 */
export async function captureUserStateCookies(profile: UserStateProfile): Promise<StoredCookie[]> {
  const details: chrome.cookies.GetAllDetails & { partitionKey: CookiePartitionKey } = { partitionKey: {} };
  // 省略 partitionKey 时 getAll 只返回普通 Cookie。空对象包含普通 Cookie 和分区 Cookie。
  return (await chrome.cookies.getAll(details)).map(toStoredCookie).filter((cookie) => userStateManagesCookie(profile, cookie));
}

/** 明确保留 Cookie 的域、路径和分区。清空模式只需先清理档案没有的身份。 */
export async function applyUserStateCookies(profile: UserStateProfile): Promise<void> {
  for (const [key, until] of guardedChanges) {
    if (until <= Date.now()) guardedChanges.delete(key);
  }

  const current = profile.applyMode === "clear-then-apply" ? await captureUserStateCookies(profile) : [];
  const plan = planUserStateCookies(profile, current, Date.now() / 1000);
  for (const [cookies, remove] of [[plan.expire, true], [plan.apply, false]] as const) {
    const results = await Promise.allSettled(cookies.map((cookie) => writeCookie(profile, cookie, remove)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }
}

/** 旧快照可能过期。只覆盖模式跳过它，清空模式也把它视为缺失。 */
export function planUserStateCookies(profile: UserStateProfile, current: StoredCookie[], now: number) {
  const apply = profile.cookieJar.filter((cookie) => userStateManagesCookie(profile, cookie) && (cookie.expirationDate === undefined || cookie.expirationDate > now));
  const desired = new Set(apply.map(cookieIdentityKey));
  const expire = profile.applyMode === "clear-then-apply"
    ? current.filter((cookie) => userStateManagesCookie(profile, cookie) && !desired.has(cookieIdentityKey(cookie))) : [];
  return { apply, expire };
}

/** 丢掉覆盖旧值的中间事件和扩展自己触发的写入。真实站点将同名 Cookie 写成其他值仍会同步。 */
export function observedUserStateCookie(change: chrome.cookies.CookieChangeInfo): StoredCookie | undefined {
  if (change.cause === "overwrite") return undefined;
  const cookie = toStoredCookie(change.cookie);
  const key = changeKey(cookie, change.removed);
  const guard = guardedChanges.get(key);
  guardedChanges.delete(key);
  if (guard && guard > Date.now()) return undefined;
  return cookie;
}

export function userStateManagesCookie(profile: UserStateProfile, cookie: StoredCookie): boolean {
  return (!profile.keep || profile.keep.cookies.includes(cookie.name)) && Boolean(cookieUrl(cookie, profile));
}

function cookieUrl(cookie: StoredCookie, profile: UserStateProfile): string | undefined {
  const partition = cookie.partitionKey as CookiePartitionKey | undefined;
  // 第三方嵌入的分区归顶层站点。顶层档案切换不应清掉另一个站点的分区数据。
  if (partition?.hasCrossSiteAncestor) return undefined;
  const url = userStateCookieUrl(cookie, profile.matchPatterns);
  if (!url || !partition?.topLevelSite) return url;
  const host = new URL(url).hostname;
  const topHost = new URL(partition.topLevelSite).hostname;
  return host === topHost || host.endsWith(`.${topHost}`) ? url : undefined;
}

function toStoredCookie(cookie: ChromeCookie): StoredCookie {
  return {
    storeId: cookie.storeId,
    partitionKey: cookie.partitionKey,
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expirationDate: cookie.expirationDate
  };
}

function changeKey(cookie: StoredCookie, removed: boolean): string {
  return JSON.stringify([cookieIdentityKey(cookie), removed, cookie.value]);
}

async function writeCookie(profile: UserStateProfile, cookie: StoredCookie, remove: boolean): Promise<void> {
  const url = cookieUrl(cookie, profile);
  if (!url) return;
  const key = changeKey(cookie, remove);
  guardedChanges.set(key, Date.now() + 3000);
  // cookies.remove 按 URL 和名称查找，可能命中另一条同名 Cookie。以原身份写入过期时间只清这一条。
  // host-only Cookie 的 domain 必须省略，尤其是浏览器强制检查作用域的 __Host- Cookie。
  const details: chrome.cookies.SetDetails & { partitionKey?: unknown } = {
    url,
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain.startsWith(".") ? cookie.domain : undefined,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite as chrome.cookies.SameSiteStatus | undefined,
    expirationDate: remove ? 1 : cookie.expirationDate,
    storeId: cookie.storeId,
    partitionKey: cookie.partitionKey
  };
  try {
    await chrome.cookies.set(details);
  } catch (error) {
    guardedChanges.delete(key);
    throw error;
  }
}
