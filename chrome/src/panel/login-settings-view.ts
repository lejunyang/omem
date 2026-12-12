import { loginIdentitySchema, loginOriginMatches } from "../../../src/adapters/remote/bridge/browser-login-contract.ts";
import { matchesAnyHost } from "../shared/host-patterns";
import type { LoginIdentity, LoginKeep } from "../../../src/adapters/remote/bridge/browser-login-contract.ts";
import type { LoginStateResult } from "../shared/user-state/user-state-settings";
import type { UserStateProfile } from "../shared/user-state/user-state-profiles";

// DevTools「登录态」页里两样设定的纯函数：“只存这几项”（档案的 keep）和“怎么看出现在是谁”（档案的 identity）。
// 设定的保存走后台 omem-user-state:configure（和助手保存的是同一条路、同一份校验 src/adapters/remote/bridge/browser-login-contract.ts），
// 这里只管：勾选和 keep 互转、字段路径的写法、保存前先在界面上说清楚哪里不对、把后台的校验错误翻成人话。

export type KeepArea = keyof LoginKeep;
export const KEEP_AREAS: ReadonlyArray<{ area: KeepArea; label: string }> = [
  { area: "cookies", label: "Cookie" },
  { area: "localStorage", label: "localStorage" },
  { area: "sessionStorage", label: "sessionStorage" }
];

/** 勾选框的一行：一类里的一个键名。值永远不出现，只有长度。 */
export interface PickRow {
  area: KeepArea;
  name: string;
  /** 最长的那个值的长度；只从档案里列、档案里又没存值时是 null */
  length: number | null;
  /** 同名的条数：cookie 同名不同路径、不同域会有好几条，keep 只按名字认，所以合成一行 */
  count: number;
  httpOnly: boolean;
  /** 在 keep 里、但这一页（或档案）现在没有这个键：仍列出来，免得改选时被悄悄去掉 */
  missing: boolean;
}

export const emptyKeep = (): LoginKeep => ({ cookies: [], localStorage: [], sessionStorage: [] });
export const pickKey = (area: KeepArea, name: string): string => `${area}:${name}`;

/** 同一类同名的合成一行：长度取最长，条数相加，HttpOnly 有一条就算。 */
function addRow(rows: PickRow[], row: Omit<PickRow, "count" | "missing">): void {
  const found = rows.find((item) => item.area === row.area && item.name === row.name);
  if (!found) {
    rows.push({ ...row, count: 1, missing: false });
    return;
  }
  found.count += 1;
  found.httpOnly ||= row.httpOnly;
  if (row.length !== null) found.length = Math.max(found.length ?? 0, row.length);
}

/** keep 里有、清单里没有的键补在每一类的末尾，标成“现在没有”。 */
function withKept(rows: PickRow[], keep: LoginKeep | undefined): PickRow[] {
  if (!keep) return rows;
  const out = [...rows];
  for (const { area } of KEEP_AREAS) {
    for (const name of keep[area]) {
      if (!out.some((row) => row.area === area && row.name === name)) out.push({ area, name, length: null, count: 0, httpOnly: false, missing: true });
    }
  }
  return sortRows(out);
}

/** 按 Cookie、localStorage、sessionStorage 的顺序排，类里保持原来的先后。 */
function sortRows(rows: PickRow[]): PickRow[] {
  const order = (area: KeepArea) => KEEP_AREAS.findIndex((item) => item.area === area);
  return rows.map((row, index) => ({ row, index })).sort((a, b) => order(a.row.area) - order(b.row.area) || a.index - b.index).map(({ row }) => row);
}

/** 从这一页现取的键名（omem-user-state:inspect 的结果）列出可勾的行。 */
export function pickRowsFromPage(state: LoginStateResult, keep?: LoginKeep): PickRow[] {
  const rows: PickRow[] = [];
  for (const cookie of state.cookies) addRow(rows, { area: "cookies", name: cookie.name, length: cookie.valueLength, httpOnly: cookie.httpOnly });
  for (const item of state.localStorage) addRow(rows, { area: "localStorage", name: item.key, length: item.valueLength, httpOnly: false });
  for (const item of state.sessionStorage) addRow(rows, { area: "sessionStorage", name: item.key, length: item.valueLength, httpOnly: false });
  return withKept(sortRows(rows), keep);
}

/** 这一页读不到时，退回用档案里已经存下的键名来列（值同样只取长度）。 */
export function pickRowsFromProfile(profile: UserStateProfile): PickRow[] {
  const rows: PickRow[] = [];
  for (const cookie of profile.cookieJar) addRow(rows, { area: "cookies", name: cookie.name, length: cookie.value.length, httpOnly: cookie.httpOnly });
  for (const storage of Object.values(profile.storageByScope)) {
    for (const [name, value] of Object.entries(storage.localStorage)) addRow(rows, { area: "localStorage", name, length: value.length, httpOnly: false });
    // sessionStorage 每个标签页存一份，同名的键在这里合成一行
    const session = new Map<string, number>();
    for (const values of Object.values(storage.sessionStorageByTab)) {
      for (const [name, value] of Object.entries(values)) session.set(name, Math.max(session.get(name) ?? 0, value.length));
    }
    for (const [name, length] of session) {
      if (!rows.some((row) => row.area === "sessionStorage" && row.name === name)) addRow(rows, { area: "sessionStorage", name, length, httpOnly: false });
    }
  }
  return withKept(sortRows(rows), profile.keep);
}

/** 已有 keep 时打开勾选框，预先勾上里面的；没有 keep 时一项都不勾，由本人挑。 */
export function selectionFromKeep(keep: LoginKeep | undefined): Set<string> {
  const selected = new Set<string>();
  if (!keep) return selected;
  for (const { area } of KEEP_AREAS) for (const name of keep[area]) selected.add(pickKey(area, name));
  return selected;
}

/** 勾选结果换成 keep：按清单的顺序，每类去重。 */
export function keepFromSelection(rows: readonly PickRow[], selected: ReadonlySet<string>): LoginKeep {
  const keep = emptyKeep();
  for (const row of rows) {
    if (selected.has(pickKey(row.area, row.name)) && !keep[row.area].includes(row.name)) keep[row.area].push(row.name);
  }
  return keep;
}

export const keepSize = (keep: LoginKeep): number => keep.cookies.length + keep.localStorage.length + keep.sessionStorage.length;

/** 往 keep 的一类里加一个键名（标签输入框回车）。空的、已有的不加；返回 null 表示不用保存。 */
export function addKeepName(keep: LoginKeep, area: KeepArea, input: string): LoginKeep | null {
  const name = input.trim();
  if (!name || keep[area].includes(name)) return null;
  return { ...keep, [area]: [...keep[area], name] };
}

export function removeKeepName(keep: LoginKeep, area: KeepArea, name: string): LoginKeep {
  return { ...keep, [area]: keep[area].filter((item) => item !== name) };
}

/**
 * 字段路径的写法和 omem 的操作规则同一套（src/kernel/base/json-path.ts）：从 $ 开始，`.名字`、`[数字]`、`["带点或空格的名字"]`。
 * 本人常常直接写 data.user.name，这里替他补上开头的 `$.`；写成 [0].name 的补 `$`。
 */
export function normalizeJsonPath(input: string): string {
  const path = input.trim();
  if (!path || path.startsWith("$")) return path;
  return path.startsWith("[") ? `$${path}` : `$.${path}`;
}

export interface IdentityDraft {
  url: string;
  path: string;
  label: string;
}

export interface IdentityProblem {
  field: "url" | "path" | "label";
  message: string;
  /** 不在「允许助手使用的站点」里：界面上给一个去管理页站点名单的链接 */
  sites?: true;
}

/** 表单换成探针：字段路径补上开头的 $.，说明去空白、空的就不带。保存和“试一下”用的是同一份。 */
export function identityFromDraft(draft: IdentityDraft): LoginIdentity {
  const label = draft.label.trim();
  return { url: draft.url.trim(), path: normalizeJsonPath(draft.path), ...(label ? { label } : {}) };
}

/**
 * “试一下”：表单里是什么就拿什么去试，只取一次、不保存（后台 omem-user-state:identity 带草稿，校验和保存时一样）。
 * 本地校验不过时不发消息，返回原因。
 */
export async function tryIdentityDraft(
  draft: IdentityDraft,
  profileSites: readonly string[],
  assistantSites: readonly string[],
  probe: (identity: LoginIdentity) => Promise<{ ok: boolean; label?: string; error?: string }>
): Promise<{ problem: IdentityProblem } | { result: { ok: boolean; text: string } }> {
  const problem = identityProblem(draft, profileSites, assistantSites);
  if (problem) return { problem };
  return { result: identityTryText(await probe(identityFromDraft(draft))) };
}

/**
 * 保存或试之前在界面上先查一遍，把后台会拒绝的原因说成人话（后台还会用同一份规则再校验一次）：
 * 地址要是完整的 http(s) 地址、不带账号密码和 #；要和档案用在的站点同源；要在「允许助手使用的站点」里。
 */
export function identityProblem(draft: IdentityDraft, profileSites: readonly string[], assistantSites: readonly string[]): IdentityProblem | null {
  const url = draft.url.trim();
  const path = normalizeJsonPath(draft.path);
  if (!url) return { field: "url", message: "填一个这个站点上能读出账号名的接口地址。" };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { field: "url", message: "地址要写完整，从 https:// 或 http:// 开头。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { field: "url", message: "地址要从 https:// 或 http:// 开头。" };
  if (parsed.username || parsed.password || parsed.hash) return { field: "url", message: "地址里不能带账号密码，也不能带 # 后面的部分。" };
  // 同源先查：不同源是最常见的错，说清楚比“地址格式不对”有用
  if (!loginOriginMatches([...profileSites], url)) return { field: "url", message: `接口要和档案用在的站点同源（档案用在 ${profileSites.join("、") || "还没有站点"}）。` };
  const urlCheck = loginIdentitySchema.shape.url.safeParse(url);
  if (!urlCheck.success) {
    // 契约里自己写的中文原因照用；zod 默认的英文（Invalid input）换成一句人话
    const message = urlCheck.error.issues[0]?.message ?? "";
    return { field: "url", message: /[一-龥]/.test(message) ? message : "这个地址存不了：要是完整的 http(s) 地址，主机名、端口写全，不带账号密码和 #。" };
  }
  if (!matchesAnyHost(assistantSites, url)) return { field: "url", message: `${parsed.host} 不在「允许助手使用的站点」里，加进名单以后才能保存或试。`, sites: true };
  if (!path) return { field: "path", message: "填响应里账号名所在的字段，例如 $.data.user.name。" };
  if (!loginIdentitySchema.shape.path.safeParse(path).success) return { field: "path", message: "字段路径写法不对。例：$.data.user.name、$.items[0].name、$[\"user.name\"]。" };
  if (draft.label.trim().length > 200) return { field: "label", message: "说明最多 200 个字。" };
  return null;
}

const FIELD_LABELS: Record<string, string> = {
  "identity.url": "接口地址",
  "identity.path": "字段路径",
  "identity.label": "说明",
  "keep.cookies": "Cookie 键",
  "keep.localStorage": "localStorage 键",
  "keep.sessionStorage": "sessionStorage 键",
  sites: "站点",
  name: "名字",
  profile: "档案"
};

/**
 * 后台保存失败时回的 error：zod 校验失败是一串 JSON（issues 数组），翻成“字段：原因”；别的原样显示。
 * 后台自己写的中文原因（“身份探针须在档案的同源站点和助手站点名单里”）不改。
 */
export function configureErrorText(error: string | undefined): string {
  if (!error) return "保存失败，后台没有说原因。";
  const text = error.trim();
  if (!text.startsWith("[")) return text;
  try {
    const issues = JSON.parse(text) as Array<{ path?: Array<string | number>; message?: string }>;
    if (!Array.isArray(issues) || !issues.length) return text;
    return issues
      .map((issue) => {
        const path = (issue.path ?? []).filter((part) => typeof part === "string").join(".");
        const label = FIELD_LABELS[path] ?? (path || "设定");
        return `${label}：${issue.message ?? "不符合要求"}`;
      })
      .join("；");
  } catch {
    return text;
  }
}

/** 后台拒绝的原因是不是“不在助手站点名单里”：是的话界面给去管理页的链接。 */
export const mentionsAssistantSites = (text: string): boolean => /名单/.test(text);

/**
 * “现在是谁”要问哪几份档案：在用的那份和选中的那份，去重；没设身份探针的不问；
 * DevTools 检查的页面不在档案的站点里时也不问（后台一定会拒，没必要往页面里注一次脚本）。地址还不知道时照问。
 */
export function whoTargets(
  active: UserStateProfile | null,
  selected: UserStateProfile | null,
  inspectedUrl: string,
  matches: (profile: UserStateProfile, url: string) => boolean
): UserStateProfile[] {
  const out: UserStateProfile[] = [];
  for (const profile of [active, selected]) {
    if (!profile?.identity || out.some((item) => item.id === profile.id)) continue;
    if (inspectedUrl && !matches(profile, inspectedUrl)) continue;
    out.push(profile);
  }
  return out;
}

/**
 * 什么时候重取“现在是谁”：这串字变了就取一次。打开页面（第一次算出来）、换选中的档案、在用的档案变了（切换、停用，
 * 包括 popup 或助手切的）、探针改了、被检查的页面跳走了。档案的其他改动（名字、存了什么）不触发。
 */
export function whoWatchKey(active: UserStateProfile | null, selected: UserStateProfile | null, inspectedUrl: string, tabId: number): string {
  const probe = (profile: UserStateProfile | null) => (profile?.identity ? `${profile.identity.url} ${profile.identity.path}` : "");
  return [active?.id ?? "", probe(active), selected?.id ?? "", probe(selected), inspectedUrl, tabId].join("|");
}

/** 身份探针那一栏的一句：取到的账号名，或者没取到的原因。 */
export function identityTryText(reply: { ok: boolean; label?: string; error?: string }): { ok: boolean; text: string } {
  if (reply.ok && reply.label) return { ok: true, text: `取到了：${reply.label}` };
  if (reply.ok) return { ok: false, text: "没取到账号名：接口没返回这个字段，或这个字段不是文字、数字。看看这个标签页是不是已经登录。" };
  const error = reply.error ?? "";
  if (/同源站点和助手站点名单/.test(error)) {
    return { ok: false, text: "试一下用的是 DevTools 正在检查的这个标签页：它要在档案的站点里、和接口同源，并且在「允许助手使用的站点」里。" };
  }
  return { ok: false, text: `没取到：${error || "后台没有说原因"}` };
}
