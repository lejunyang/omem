/** 逻辑地址只描述目标。解析和拼接共用于宿主与网页，不涉及磁盘或授权。 */
export type PageBase = { space: string; slug: string };
export type Address = {
  space: string;
  kind: "wiki" | "sources" | "definitions" | "profiles" | "lines";
  /** 未经 URL 编码。Wiki 不带 .md，其他类型保留自己的扩展名。 */
  path: string;
  fragment?: string;
};
const root = "omem://spaces/";
const branches = new Set(["wiki", "sources", "definitions", "profiles", "lines"]);
const unsafe = /[\0-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/;
const segment = (s: string) => !!s && !unsafe.test(s) && !s.includes("/") && s !== "." && s !== "..";
export const safeSpace = (id: string) => segment(id) && /^[\p{L}\p{N}_.-]+$/u.test(id);
const wikiPath = (slug: string) => /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(slug) && slug.split("/").every(segment);
const part = (s: string) => s.replace(/[^\p{L}\p{N}\p{M}_.~\-]/gu, c => encodeURIComponent(c).replace(/[!'()*]/g, t => "%" + t.charCodeAt(0).toString(16).toUpperCase()));
export const encodePath = (path: string) => path.split("/").map(part).join("/");
const anchor = (fragment?: string) => fragment ? "#" + part(fragment) : "";
const decode = (s: string) => {
  try { return decodeURIComponent(s); } catch { return ""; }
};

export function hrefFor(a: Address) {
  return root + part(a.space) + "/" + a.kind + "/" + encodePath(a.path) + (a.kind === "wiki" ? ".md" : "") + anchor(a.fragment);
}

/** target 只在 Wiki 正文中相对当前文件解析。其他场景如对话、代码片段总是使用绝对地址。 */
export function hrefFrom(a: Address, base?: PageBase): string {
  if (!base || a.kind !== "wiki" || base.space !== a.space) return hrefFor(a);
  const up = base.slug.split("/").slice(0, -1), down = a.path.split("/");
  let i = 0;
  while (i < up.length && i < down.length - 1 && up[i] === down[i]) i++;
  return ("../".repeat(up.length - i) || "./") + encodePath(down.slice(i).join("/")) + ".md" + anchor(a.fragment);
}

/** 解码一次，拒绝编码的分隔符、越出 Wiki 根的路径和不认识的协议。 */
export function addressOf(href: string, base?: PageBase): Address | undefined {
  if (!href || href.length > 8192 || unsafe.test(href)) return;
  const hash = href.indexOf("#");
  const raw = hash < 0 ? href : href.slice(0, hash);
  const fragment = hash < 0 ? "" : decode(href.slice(hash + 1));
  if (unsafe.test(fragment) || hash >= 0 && hash + 1 < href.length && !fragment) return;
  const target = (space: string, kind: Address["kind"], path: string): Address | undefined => {
    if (!safeSpace(space) || !path || !path.split("/").every(segment) || kind === "wiki" && !wikiPath(path)) return;
    return { space, kind, path, ...(fragment && { fragment }) };
  };
  if (raw.startsWith("wiki:")) {
    const value = decode(raw.slice(5)), colon = value.indexOf(":");
    const space = colon < 0 ? base?.space : value.slice(0, colon);
    return space ? target(space, "wiki", value.slice(colon + 1).replace(/\.md$/, "")) : undefined;
  }
  if (raw.includes("?")) return;
  if (raw.startsWith(root)) {
    const [space, kind, ...parts] = raw.slice(root.length).split("/").map(decode);
    if (!safeSpace(space) || !branches.has(kind) || !parts.length || !parts.every(segment)) return;
    const path = parts.join("/");
    if (kind === "wiki" && !path.endsWith(".md")) return;
    return target(space, kind as Address["kind"], kind === "wiki" ? path.slice(0, -3) : path);
  }
  if (!base || !wikiPath(base.slug) || raw.startsWith("/") || !raw.endsWith(".md")) return;
  const path = base.slug.split("/").slice(0, -1);
  for (const rel of raw.split("/")) {
    if (rel === ".") continue;
    if (rel === "..") {
      if (!path.length) return;
      path.pop();
    } else {
      const s = decode(rel);
      if (!segment(s)) return;
      path.push(s);
    }
  }
  return target(base.space, "wiki", path.join("/").slice(0, -3));
}

export function sourceRange(fragment?: string): { from?: number; to?: number } | null {
  if (!fragment) return {};
  const m = /^L(\d+)(?:-L?(\d+))?$/.exec(fragment);
  if (!m) return null;
  const from = Number(m[1]), to = Number(m[2] ?? m[1]);
  return from > 0 && Number.isSafeInteger(to) && to >= from ? { from, to } : null;
}

/** read_source 要读哪几行。没写 from、to 时按引用里带的行段。 */
export function linesAsked(a: { source: string; from?: unknown; to?: unknown }): { from?: number; to?: number } {
  const given = (n: unknown) => (typeof n === "number" ? n : undefined), from = given(a.from), to = given(a.to);
  return from === undefined && to === undefined ? sourceRange(a.source.split("#")[1]) ?? {} : { from, to };
}
export const withRange = (a: Address, from?: number | null, to?: number | null) =>
  from == null ? a : { ...a, fragment: "L" + from + (to && to !== from ? "-L" + to : "") };
