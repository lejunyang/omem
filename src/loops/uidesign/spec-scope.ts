/**
 * Several design specs in one space (docs/v2/loops/ui-design.md §4.2): the space setting `uidesign.specs`
 * names other specs for some folders or pages, beside the default `uidesign.spec`. This file is the
 * setting's format and how a place (a file, a page at a viewport width) is matched; which space's
 * setting applies and the specs themselves are in spec.ts. Nothing here reads files or the database.
 */
import { posix } from "node:path";
import { z } from "zod";

export const SPEC_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Where a spec is wanted: a file in the repository (relative, forward slashes), or a page (a whole
 * address or a path) seen at a viewport width.
 */
export type SpecWhere = { file?: string; page?: string; width?: number };

const scopeGlob = z.string().trim().min(1, "不能是空的").max(300);
/**
 * One entry of the space setting `uidesign.specs`: another spec for some folders or pages. A file goes
 * by `paths`; a page by `pages` or, failing those, by `maxWidth` (a viewport no wider than it).
 */
export const specScopeSchema = z.strictObject({
  spec: z.string().trim().regex(SPEC_NAME, "规范名只能用小写字母、数字和连字符（开头不能是连字符）"),
  label: z.string().trim().max(40).optional(),
  paths: z.array(scopeGlob.refine((g) => !g.startsWith("/") && !g.split("/").includes(".."), "写仓库里的相对路径，不能以 / 开头或含 ..")).max(40).optional(),
  pages: z.array(scopeGlob).max(40).optional(),
  maxWidth: z.number().int("要是整数").positive("要是正数").max(10_000).optional(),
}).refine((e) => !!(e.paths?.length || e.pages?.length || e.maxWidth), "至少写目录、页面地址、视口宽度上限中的一项");
export type SpecScope = { spec: string; label?: string; paths?: string[]; pages?: string[]; maxWidth?: number };
export const specScopesSchema = z.array(specScopeSchema).max(20);

/** Checks `uidesign.specs` when a space's settings are saved; returns the cleaned value. A spec not in the library yet is let through. */
export function checkSpecScopes(raw: unknown): SpecScope[] {
  const r = specScopesSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`uidesign.specs${i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("")}：${i.message}`);
  }
  return r.data.map((e) => {
    const out: SpecScope = { spec: e.spec };
    if (e.label) out.label = e.label;
    if (e.paths?.length) out.paths = e.paths;
    if (e.pages?.length) out.pages = e.pages;
    if (e.maxWidth) out.maxWidth = e.maxWidth;
    return out;
  });
}

/** The space's own setting `uidesign.specs` (entries that do not read are left out); empty when it has none. */
export function spaceScopesSetting(settings: Record<string, unknown> | undefined): SpecScope[] {
  const v = (settings?.uidesign as { specs?: unknown } | undefined)?.specs;
  if (!Array.isArray(v)) return [];
  return v.flatMap((e) => {
    const r = specScopeSchema.safeParse(e);
    return r.success ? [r.data as SpecScope] : [];
  });
}

/** A path matched by a glob, or under a folder named outright (`wap`, `wap/`, `wap/**`). */
export function pathHit(subject: string, glob: string): boolean {
  const g = glob.replace(/^\.\//, "");
  if (posix.matchesGlob(subject, g)) return true;
  const dir = g.replace(/\/\*\*$/, "").replace(/\/$/, "");
  return !/[*?[{]/.test(dir) && (subject === dir || subject.startsWith(dir + "/"));
}

/** A page as `[host, path]`: a whole address, or a path (no host). The query and hash are dropped. */
function pageParts(page: string): [string | null, string] {
  const t = page.trim();
  if (/^https?:\/\//i.test(t)) {
    const u = URL.parse(t);
    if (u) {
      let path = u.pathname || "/";
      try {
        path = decodeURIComponent(path);
      } catch {
        // Kept encoded.
      }
      return [u.host.toLowerCase(), path];
    }
  }
  const path = t.split(/[?#]/)[0] || "/";
  return [null, path.startsWith("/") ? path : `/${path}`];
}

/** `/m/**` against the path; `*.m.example.com/**` (no leading slash) against host + path. */
export function pageHit(page: string, glob: string): boolean {
  const [host, path] = pageParts(page);
  const g = glob.trim();
  if (g.startsWith("/")) return pathHit(path, g) || (path.endsWith("/") && path.length > 1 && pathHit(path.slice(0, -1), g));
  if (!host) return false;
  const slash = g.indexOf("/");
  const hostGlob = (slash < 0 ? g : g.slice(0, slash)).toLowerCase();
  if (!posix.matchesGlob(host, hostGlob)) return false;
  return slash < 0 || pathHit(path, g.slice(slash));
}

/** Whether a scoped entry takes this place: a file by its folders; a page by its addresses, else by the viewport. */
export function scopeTakes(e: SpecScope, where: SpecWhere): boolean {
  if (where.file !== undefined) {
    const f = where.file.replace(/\\/g, "/").replace(/^\.\//, "");
    return !!e.paths?.some((g) => pathHit(f, g));
  }
  if (where.page !== undefined && e.pages?.some((g) => pageHit(where.page!, g))) return true;
  return !!e.maxWidth && where.width !== undefined && where.width > 0 && where.width <= e.maxWidth;
}

/**
 * A page snapshot's place: its address at its viewport width. An omem preview (`/pv/<id>/…`, also as
 * a whole address) is the page it shows, its path without the preview's prefix.
 */
export function pageWhere(url: string, width?: number | null): SpecWhere {
  const w = typeof width === "number" && width > 0 ? { width } : {};
  const u = URL.parse(url, "http://preview.invalid");
  const m = u ? /^\/pv\/[A-Za-z0-9_-]{1,64}(\/.*)?$/.exec(u.pathname) : null;
  if (m) return { page: (m[1] ?? "/").replace(/^\/~\d{2,5}(?=\/|$)/, "") || "/", ...w };
  return { page: url, ...w };
}

/**
 * A place inside a folder glob, to match the glob against `paths` (a prototype's folders, `apps/wap/src/**`):
 * the part before the first wildcard, as a file under it.
 */
export function folderProbe(glob: string): string | null {
  const g = glob.trim().replace(/^\.\//, "");
  const cut = g.search(/[*?[{]/);
  const lit = (cut < 0 ? g : g.slice(0, cut)).replace(/\/[^/]*$/, (m) => (cut < 0 ? m : "")).replace(/\/+$/, "");
  return lit ? `${lit}/_` : null;
}
