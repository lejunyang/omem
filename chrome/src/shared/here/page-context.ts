import { normalizeStoredList } from "../stored-list";
import { redactUrl } from "../recording/recording";
import { normalizeWatchLocator, type WatchLocator } from "../watch/watch-task.ts";
import { matchesAnyHost } from "../host-patterns";

// 侧边栏顶部的「这一页」：当前标签页的地址在 omem 里有什么（材料、Wiki、技能、相近的页面和记忆）。
// 接口是 omem 的 POST /api/browser/context（仓库 src/context/search/browser/browser-context.ts，返回形状见
// docs/v2/adapters/browser-extension.md 第六节）。查询由后台的 background/context-service.ts 做；
// 这里只放消息、storage 键和纯函数（地址规范化、该不该查、缓存、计数、链到 omem 网页的地址），单元测试在 page-context.test.ts。

/** 侧边栏开着时连到后台的长连接：后台据此知道哪个窗口开着侧边栏，侧边栏关掉连接就断。 */
export const PAGE_CONTEXT_PORT = "omem-here:side";
/** 查过的结果：chrome.storage.session（随浏览器关闭清掉），只后台读写。 */
export const PAGE_CONTEXT_CACHE_KEY = "omem.here.cache";
/** 同一个规范化地址多久内只查一次 */
export const PAGE_CONTEXT_TTL_MS = 15 * 60_000;
/** 本地最多留几个地址的结果 */
export const PAGE_CONTEXT_CACHE_MAX = 200;
/** 切到一个网页后停留多久才查：快速翻标签页时不把路过的地址都发给 omem */
export const PAGE_CONTEXT_DWELL_MS = 3000;
/** 接口的上限：url 2000 字符，title / heading 各 300 */
export const PAGE_CONTEXT_URL_MAX = 2000;
export const PAGE_CONTEXT_TEXT_MAX = 300;

/** 和 omem 的 BROWSER_TRACKING_PARAMS（src/context/search/browser/browser-url.ts）一致：广告和分享带的参数，不影响是不是“同一页”。 */
const TRACKING_PARAMS = new Set(["spm", "from", "share_token", "fbclid", "gclid", "msclkid"]);

/**
 * 规范化地址：缓存的键，也是发给 omem 的地址。先按录制的同一套规则遮掉密钥参数、账号密码，
 * 普通片段去掉、只留 #/… 前端路由（redactUrl）；再去掉追踪参数、查询参数排序、去掉末尾多余的斜杠。
 * 和 omem 那边的 normalizeBrowserUrl 是同一个意思，所以发过去的地址 omem 规范化后不变。非 http(s) 返回 null。
 */
export function pageContextUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url = new URL(redactUrl(url.href));
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  url.hash = url.hash.replace(/\/+$/, "");
  return url.href;
}

/** consent：这个站点本人还没同意查（侧边栏在原位问一句，见 sidepanel/here/HereConsent.vue） */
export type PageContextSkip = "not-web" | "incognito" | "offline" | "too-long" | "closed" | "excluded" | "search" | "consent";

/** 搜索结果页：几家常见搜索引擎的结果页路径加查询参数。搜索词就在地址里，默认不发给 omem（管理页可以关掉这条）。 */
const SEARCH_PAGES: Array<{ host: RegExp; path: RegExp; param: string }> = [
  { host: /(^|\.)google\.[a-z.]+$/, path: /^\/search$/, param: "q" },
  { host: /(^|\.)bing\.com$/, path: /^\/search$/, param: "q" },
  { host: /(^|\.)baidu\.com$/, path: /^\/s$/, param: "wd" },
  { host: /(^|\.)baidu\.com$/, path: /^\/s$/, param: "word" },
  { host: /(^|\.)duckduckgo\.com$/, path: /^\/$/, param: "q" },
  { host: /(^|\.)sogou\.com$/, path: /^\/(web|sogou)$/, param: "query" },
  { host: /(^|\.)so\.com$/, path: /^\/s$/, param: "q" },
  { host: /^search\.yahoo\.com$/, path: /^\/search$/, param: "p" },
  { host: /(^|\.)yandex\.[a-z.]+$/, path: /^\/search\/?$/, param: "text" }
];

export function isSearchResultPage(raw: string | undefined): boolean {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    return false;
  }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return SEARCH_PAGES.some((page) => page.host.test(url.hostname) && page.path.test(path) && url.searchParams.has(page.param));
}

/**
 * 该不该查：侧边栏关着（又没开“侧边栏关着也查”）、不是网页、无痕窗口、本人排除的站点、搜索结果页、没连上 omem、
 * 地址太长、本人没同意过这个站点都不查（返回原因）；能查返回 null。
 * 侧边栏开着才查是默认（docs/v2/adapters/browser-extension.md 第六节）：查询会把看过的地址发给 omem。
 * 顺序有讲究：原有的原因在前，“没同意”放最后，这样只有真的会查的时候才问本人（没连上、排除的站点、搜索页不问）；
 * 排除名单在同意之前判断，所以排除永远赢过 allowed / allowAll。“侧边栏关着也查”同样要先同意过。
 * settings 不带时等于默认设置（不排除站点、搜索结果页不查、没同意过任何站点）。
 */
export function pageContextSkip(input: {
  url: string | undefined;
  incognito?: boolean;
  sidepanelOpen: boolean;
  connected: boolean;
  settings?: { background?: boolean; excluded?: readonly string[]; skipSearch?: boolean; allowAll?: boolean; allowed?: readonly string[] };
}): PageContextSkip | null {
  if (!input.sidepanelOpen && !input.settings?.background) return "closed";
  const key = pageContextUrl(input.url);
  if (!key) return "not-web";
  if (input.incognito) return "incognito";
  if (matchesAnyHost(input.settings?.excluded ?? [], key)) return "excluded";
  if ((input.settings?.skipSearch ?? true) && isSearchResultPage(input.url)) return "search";
  if (!input.connected) return "offline";
  if (key.length > PAGE_CONTEXT_URL_MAX) return "too-long";
  if (!input.settings?.allowAll && !matchesAnyHost(input.settings?.allowed ?? [], key)) return "consent";
  return null;
}

// ---------- 接口返回的形状（只认得的组，不认识的 group.id 忽略，方便 omem 以后加组） ----------

export interface ContextSource {
  type: "source";
  id: string;
  title: string;
  kind: string;
  spaceId: string;
  updatedAt: string;
}
export interface ContextPage {
  type: "page";
  id: string;
  slug: string;
  title: string;
  spaceId: string;
  snippet?: string;
}
export interface ContextMemory {
  type: "memory";
  id: string;
  title: string;
  spaceId: string;
  snippet?: string;
}
export interface ContextSkill {
  type: "skill";
  name: string;
  description: string;
}
/** 这个地址上的观察任务（omem 那边登记的，可能是别的浏览器建的）：带条件、地址和间隔，不带基线和新旧文字 */
export interface ContextWatch {
  type: "watch";
  id: string;
  title: string;
  state: string;
  paused: boolean;
  ruleId: string;
  lastChangedAt?: string;
  /** 本人写的条件（旧版 omem 不给时没有，界面退回写标签） */
  condition?: string;
  url?: string;
  intervalMinutes?: number;
  /** 登记定位；旧版 omem 未提供时省略 */
  locator?: WatchLocator;
}
export type ContextItem = ContextSource | ContextPage | ContextMemory | ContextSkill | ContextWatch;
export type ContextGroupId = "url-sources" | "site-sources" | "wiki" | "related" | "skills" | "watches";
export interface ContextGroup {
  id: ContextGroupId;
  total: number;
  items: ContextItem[];
}
export interface PageContextResult {
  groups: ContextGroup[];
}

/** 侧边栏上每组的名字，顺序同 omem 返回的顺序。 */
export const CONTEXT_GROUP_TITLES: Record<ContextGroupId, string> = {
  "url-sources": "这个地址的材料",
  "site-sources": "同站点的材料",
  wiki: "引用了它们的 Wiki",
  related: "内容相近的页面和记忆",
  skills: "这个站点上的技能",
  watches: "观察这一页的"
};

/** 列表（也认数字键对象），逐项转换，转不了的丢掉。 */
function listOf<T>(value: unknown, convert: (raw: unknown) => T | null): T[] {
  return normalizeStoredList(value)
    .map(convert)
    .filter((item): item is T => item !== null);
}

const str = (value: unknown) => (typeof value === "string" ? value : "");

function normalizeItem(value: unknown): ContextItem | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (item.type === "source" && str(item.id)) return { type: "source", id: str(item.id), title: str(item.title) || "（没有标题）", kind: str(item.kind), spaceId: str(item.spaceId), updatedAt: str(item.updatedAt) };
  if (item.type === "page" && str(item.id) && str(item.slug)) return { type: "page", id: str(item.id), slug: str(item.slug), title: str(item.title) || str(item.slug), spaceId: str(item.spaceId), ...(str(item.snippet) ? { snippet: str(item.snippet) } : {}) };
  if (item.type === "memory" && str(item.id)) return { type: "memory", id: str(item.id), title: str(item.title) || "记忆", spaceId: str(item.spaceId), ...(str(item.snippet) ? { snippet: str(item.snippet) } : {}) };
  if (item.type === "skill" && str(item.name)) return { type: "skill", name: str(item.name), description: str(item.description) };
  if (item.type === "watch" && str(item.id)) {
    const interval = typeof item.intervalMinutes === "number" && Number.isFinite(item.intervalMinutes) ? Math.round(item.intervalMinutes) : undefined;
    const locator = normalizeWatchLocator(item.locator);
    return {
      ...(locator && { locator }),
      type: "watch", id: str(item.id), title: str(item.title) || str(item.label) || "观察", state: str(item.state), paused: item.paused === true, ruleId: str(item.ruleId),
      ...(str(item.lastChangedAt) ? { lastChangedAt: str(item.lastChangedAt) } : {}),
      ...(str(item.condition).trim() ? { condition: str(item.condition).trim().slice(0, 500) } : {}),
      ...(str(item.url) ? { url: str(item.url).slice(0, 2000) } : {}),
      ...(interval !== undefined && interval > 0 ? { intervalMinutes: interval } : {})
    };
  }
  return null;
}

/** 读接口返回：只留认得的组和条目；数字键对象（{ "0": … }）一类的列表也认。 */
export function normalizePageContext(value: unknown): PageContextResult {
  const groups = listOf((value as { groups?: unknown } | null)?.groups, (raw): ContextGroup | null => {
    if (!raw || typeof raw !== "object") return null;
    const group = raw as Record<string, unknown>;
    if (typeof group.id !== "string" || !(group.id in CONTEXT_GROUP_TITLES)) return null;
    const items = listOf(group.items, normalizeItem);
    if (!items.length) return null;
    const total = typeof group.total === "number" && Number.isFinite(group.total) ? Math.max(group.total, items.length) : items.length;
    return { id: group.id as ContextGroupId, total, items };
  });
  return { groups };
}

export function hasPageContext(result: PageContextResult | null | undefined): boolean {
  return !!result?.groups.some((group) => group.items.length);
}

/**
 * 「这一页」那一行的计数：“4 材料 1 Wiki 2 技能”。材料是这个地址和同站点两组的合计；
 * 是 0 的不写。只有相近的页面和记忆时写“N 相近”，免得一行全是 0。
 */
export function pageContextCounts(result: PageContextResult | null | undefined): Array<{ n: number; label: string }> {
  if (!result) return [];
  const total = (...ids: ContextGroupId[]) => result.groups.filter((group) => ids.includes(group.id)).reduce((sum, group) => sum + group.total, 0);
  const parts = [
    { n: total("url-sources", "site-sources"), label: "材料" },
    { n: total("wiki"), label: "Wiki" },
    { n: total("skills"), label: "技能" }
  ].filter((part) => part.n > 0);
  if (!parts.length && total("related")) parts.push({ n: total("related"), label: "相近" });
  return parts;
}

/**
 * 条目在 omem 网页上的位置（hash 路由，web/src/main.ts）：材料 /sources/<id>；Wiki /wiki/<空间>/<slug>
 * （slug 每段分别编码、保留 /）；技能 /agents?tab=skills&name=<名字>；记忆没有单条的页面，到 /memory。
 */
export function pageContextHash(item: ContextItem): string {
  if (item.type === "source") return `/sources/${encodeURIComponent(item.id)}`;
  if (item.type === "page") return `/wiki/${encodeURIComponent(item.spaceId)}/${item.slug.split("/").map(encodeURIComponent).join("/")}`;
  if (item.type === "skill") return `/agents?tab=skills&name=${encodeURIComponent(item.name)}`;
  // 观察任务：去规则页上它那条规则（改怎么通知）
  if (item.type === "watch") return item.ruleId ? `/rules?id=${encodeURIComponent(item.ruleId)}` : "/rules";
  return "/memory";
}

/**
 * 工具栏图标上的数（“侧边栏关着也查”开着时）：和「这一页」那一行同一个算法，材料、Wiki、技能的合计；
 * 只有相近内容时用相近的数。没有内容返回空字符串（清掉角标）；上千写 999+，图标上放不下更长的。
 */
export function pageContextBadgeText(result: PageContextResult | null | undefined): string {
  const total = pageContextCounts(result).reduce((sum, part) => sum + part.n, 0);
  return total <= 0 ? "" : total > 999 ? "999+" : String(total);
}

// ---------- 缓存（chrome.storage.session，后台读写） ----------

export interface PageContextCacheEntry {
  /** 连接 id + 规范化地址：换了连接（换了人）结果不同 */
  key: string;
  at: number;
  result: PageContextResult;
}

export function pageContextCacheKey(connectionId: string, url: string): string {
  return `${connectionId} ${url}`;
}

export function normalizePageContextCache(value: unknown): PageContextCacheEntry[] {
  return listOf(value, (raw): PageContextCacheEntry | null => {
    if (!raw || typeof raw !== "object") return null;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.key !== "string" || typeof entry.at !== "number") return null;
    return { key: entry.key, at: entry.at, result: normalizePageContext(entry.result) };
  });
}

/** 15 分钟内查过的结果；过期或没有返回 null。 */
export function cachedPageContext(entries: readonly PageContextCacheEntry[], key: string, now: number): PageContextResult | null {
  const entry = entries.find((item) => item.key === key);
  return entry && now - entry.at < PAGE_CONTEXT_TTL_MS && entry.at <= now ? entry.result : null;
}

/** 记下一次结果：同一个键换成新的放最前，过期的去掉，最多留 200 个。 */
export function storePageContext(entries: readonly PageContextCacheEntry[], key: string, result: PageContextResult, now: number): PageContextCacheEntry[] {
  return [{ key, at: now, result }, ...entries.filter((item) => item.key !== key && now - item.at < PAGE_CONTEXT_TTL_MS)].slice(0, PAGE_CONTEXT_CACHE_MAX);
}

// ---------- 侧边栏和后台之间的消息（经 PAGE_CONTEXT_PORT） ----------

/** 侧边栏告诉后台：我在哪个窗口、连没连上 omem（连上了才查）、用的哪条连接。连接变化时再发一次。 */
export interface PageContextWatchMessage {
  type: "omem-here:watch";
  windowId: number;
  connected: boolean;
  connectionId: string;
}

export type PageContextStatus = "skipped" | "waiting" | "loading" | "ready" | "error";

/** 后台告诉侧边栏：这个窗口当前标签页的「这一页」。 */
export interface PageContextState {
  tabId: number;
  /** 显示用的地址：遮掉密钥后的（不显示令牌一类的参数） */
  url: string;
  title: string;
  favIconUrl?: string;
  status: PageContextStatus;
  skip?: PageContextSkip;
  /** skip 为 consent 时带上：要问的站点（主机模式，shared/here/here-settings.ts 的 sitePatternOf），侧边栏照它写进同意或排除名单 */
  site?: string;
  result?: PageContextResult;
}

export interface PageContextStateMessage {
  type: "omem-here:state";
  state: PageContextState | null;
}

/** 显示用的地址：不带协议，遮掉密钥参数；不是网页的原样显示（chrome://extensions 这类）。 */
export function displayPageUrl(raw: string): string {
  const key = pageContextUrl(raw);
  if (!key) return raw;
  return key.replace(/^https?:\/\//, "").replace(/\/$/, "");
}
