import { normalizeStoredList } from "./stored-list.ts";

// 主机模式：管理页里“允许助手使用的站点”和“「这一页」排除的站点”两份名单共用的写法和匹配。
// 只收主机（可带 `*.` 前缀和端口），不收协议和路径：名单管的是“哪个站点”，路径级别的细分以后真有需要再加，
// 现在收进来却不按路径判断，等于让本人以为管住了其实没管住。
// 匹配照 Chrome 的 match pattern：`*.example.test` 同时匹配 example.test 本身和它的所有子域名。

export type HostPatternCheck = { ok: true; pattern: string } | { ok: false; error: string };

/** 校验并规范化一条主机模式：去空白、转小写、国际化域名转成 punycode。不合格的返回给人看的原因。 */
export function checkHostPattern(input: string): HostPatternCheck {
  const raw = input.trim().toLowerCase();
  if (!raw) return { ok: false, error: "先填一个主机，例如 *.example.test" };
  if (/^[a-z][a-z\d+.-]*:\/\//.test(raw)) return { ok: false, error: "只填主机，不要带 http:// 这类协议" };
  if (/[/?#]/.test(raw)) return { ok: false, error: "只填主机，不要带路径或参数" };
  if (/\s|@/.test(raw)) return { ok: false, error: "主机里不能有空格或 @" };
  const wildcard = raw.startsWith("*.");
  const rest = wildcard ? raw.slice(2) : raw;
  if (rest.includes("*")) return { ok: false, error: "星号只能放在最前面，写成 *.example.test" };
  let url: URL;
  try {
    url = new URL(`http://${rest}`);
  } catch {
    return { ok: false, error: "认不出这个主机" };
  }
  // URL 会悄悄吃掉一些写法（例如结尾的点、默认端口），规范化后的主机和端口才是要存的
  const host = url.hostname.replace(/\.$/, "");
  if (!host || url.username || url.password) return { ok: false, error: "认不出这个主机" };
  if (!/^(\[[\da-f:.]+\]|[a-z\d-]+(\.[a-z\d-]+)*)$/.test(host)) return { ok: false, error: "认不出这个主机" };
  // `*.test`、`*.com` 这样一下子放开整个顶级域，多半是写错了
  if (wildcard && !host.includes(".")) return { ok: false, error: "星号后面至少要有两段，例如 *.example.test" };
  const port = rest.match(/:(\d+)$/) ? `:${url.port || "80"}` : "";
  return { ok: true, pattern: `${wildcard ? "*." : ""}${host}${port}` };
}

/** 名单的 normalizer：认数组和数字键对象（{ "0": … }），丢掉不合格的、去重，保持原来的顺序。 */
export function normalizeHostPatterns(value: unknown): string[] {
  const out: string[] = [];
  for (const item of normalizeStoredList(value)) {
    if (typeof item !== "string") continue;
    const check = checkHostPattern(item);
    if (check.ok && !out.includes(check.pattern)) out.push(check.pattern);
  }
  return out;
}

/** 一个地址（或 URL 对象）是否落在某条主机模式里。地址不是 http(s) 时不匹配。 */
export function hostMatches(pattern: string, target: string | URL): boolean {
  let url: URL;
  try {
    url = typeof target === "string" ? new URL(target) : target;
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const [, wildcard, host, port] = /^(\*\.)?(.*?)(?::(\d+))?$/.exec(pattern) ?? [];
  if (!host) return false;
  if (port && url.port !== port && !(url.port === "" && port === (url.protocol === "https:" ? "443" : "80"))) return false;
  const hostname = url.hostname.replace(/\.$/, "");
  return hostname === host || (!!wildcard && hostname.endsWith(`.${host}`));
}

export function matchesAnyHost(patterns: readonly string[], target: string | URL): boolean {
  return patterns.some((pattern) => hostMatches(pattern, target));
}

/** DNR 使用和名单相同的域名、子域及端口语义；默认端口在 URL 里可能省略。 */
export function hostPatternUrlRegex(pattern: string): string {
  const [, wildcard, host, port] = /^(\*\.)?(.*?)(?::(\d+))?$/.exec(pattern)!;
  const escaped = host!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = (wildcard ? "([a-zA-Z0-9_-]+\\.)*" : "") + escaped + "\\.?";
  if (port === "80") return "^(http://" + name + "(:80)?|https://" + name + ":80)(/|$)";
  if (port === "443") return "^(https://" + name + "(:443)?|http://" + name + ":443)(/|$)";
  return "^https?://" + name + (port ? ":" + port : "(:[0-9]+)?") + "(/|$)";
}
