import { normalizeMatchPatterns, type UserStateProfile } from "../shared/user-state/user-state-profiles";

// DevTools「登录态」页用到的纯函数：档案按站点分组、“存了什么”的清单（值只给长度）、从被检查页面的地址推一个站点规则。

export interface StoredKeyRow {
  name: string;
  kind: "cookie" | "localStorage" | "sessionStorage";
  httpOnly: boolean;
  /** 值的长度：界面上只显示长度，不显示内容（登录凭据不该出现在屏幕和截图里） */
  length: number;
  /** cookie 的域，存储的来源：同名的键可能来自不同的站点 */
  where: string;
}

/** 档案里存了什么：cookie 一行一个；localStorage 按来源一行一个键；sessionStorage 各标签页的同名键合成一行，取最长的长度。 */
export function storedKeyRows(profile: UserStateProfile): StoredKeyRow[] {
  const rows: StoredKeyRow[] = profile.cookieJar.map((cookie) => ({
    name: cookie.name,
    kind: "cookie",
    httpOnly: cookie.httpOnly,
    length: cookie.value.length,
    where: cookie.domain
  }));
  for (const storage of Object.values(profile.storageByScope)) {
    const where = storage.scope.origin;
    for (const [name, value] of Object.entries(storage.localStorage)) rows.push({ name, kind: "localStorage", httpOnly: false, length: value.length, where });
    const session = new Map<string, number>();
    for (const values of Object.values(storage.sessionStorageByTab)) {
      for (const [name, value] of Object.entries(values)) session.set(name, Math.max(session.get(name) ?? 0, value.length));
    }
    for (const [name, length] of session) rows.push({ name, kind: "sessionStorage", httpOnly: false, length, where });
  }
  return rows;
}

/** 左边的档案列表按第一个站点规则分组；没有站点的归到最后一组。组的顺序按第一次出现。 */
export function groupProfilesBySite(profiles: readonly UserStateProfile[]): Array<{ site: string; profiles: UserStateProfile[] }> {
  const groups = new Map<string, UserStateProfile[]>();
  for (const profile of profiles) {
    const site = profile.matchPatterns[0] ?? "";
    groups.set(site, [...(groups.get(site) ?? []), profile]);
  }
  const list = [...groups.entries()].map(([site, items]) => ({ site: site || "还没有站点", profiles: items }));
  return [...list.filter((group) => group.site !== "还没有站点"), ...list.filter((group) => group.site === "还没有站点")];
}

/**
 * 被检查页面的站点规则：http(s)://主机[:端口]/*。不是网页（chrome://、about:blank）或推不出合法规则时返回 null，
 * 新建档案时就用默认的示例规则，由本人在「用在」里改。
 */
export function sitePatternFor(url: string | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const pattern = `${parsed.protocol}//${parsed.host}/*`;
  return normalizeMatchPatterns([pattern]).length ? pattern : null;
}

/** “存于 11 月 26 日”：今年的不写年份。 */
export function savedOn(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return "存于今天";
  const sameYear = date.getFullYear() === today.getFullYear();
  return `存于 ${sameYear ? "" : `${date.getFullYear()} 年 `}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}
