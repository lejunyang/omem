import { redactUrl } from "../../../adapters/remote/recording/redact.ts";

/** Campaign and sharing metadata; application parameters are kept. */
export const BROWSER_TRACKING_PARAMS = ["utm_*", "spm", "from", "share_token", "fbclid", "gclid", "msclkid"] as const;

/** A comparison key, never a navigation address. Invalid/non-web addresses have no key. */
export function normalizeBrowserUrl(text: string): string | null {
  let url: URL;
  try { url = new URL(redactUrl(text)); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || BROWSER_TRACKING_PARAMS.some(p => p === lower)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  url.hash = url.hash.replace(/\/+$/, "");
  return url.href;
}

export function browserHostname(text: string): string | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null;
  } catch { return null; }
}

/** Half-open URI ranges include root addresses and ports; the hostname check excludes lookalikes. */
export function browserHostRanges(host: string): [string, string][] {
  return ["http", "https"].map(scheme => {
    const prefix = `${scheme}://${host}`;
    return [prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)];
  });
}

const GENERIC_TITLES = new Set(["首页", "主页", "登录", "登陆", "注册", "欢迎", "home", "homepage", "login", "log in", "sign in", "signin", "welcome", "untitled", "新标签页", "new tab"]);
export function browserContentQuery(title?: string, heading?: string): string | null {
  const text = title?.trim() ?? "";
  if (text.replace(/\s/g, "").length < 4 || GENERIC_TITLES.has(text.toLowerCase())) return null;
  return [text, heading?.trim()].filter(Boolean).join(" ");
}
