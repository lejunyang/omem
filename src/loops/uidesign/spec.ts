import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { commitLibrary, git, gitAvailable } from "../../core/git.ts";
import { findSpace, listSpaces, type Space } from "../../core/spaces.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { SPEC_NAME, scopeTakes, spaceScopesSetting, type SpecScope, type SpecWhere } from "./spec-scope.ts";
import { DEFAULT_TOLERANCE, type ComponentEntry, type Pattern, type RuleException, type RuleSetting, type Spec, type Tokens, type Tolerance } from "./types.ts";

/**
 * Design specs (docs/v2/loops/ui-design.md §4): one directory per spec under `library/_uidesign/<name>/`,
 * versioned with the library's Git, picked for a space by its setting `uidesign.spec` (a repository
 * space without one follows the business space it belongs to). `uidesign.specs` names other specs for
 * some folders or pages of the same space (a repository with a desktop and a mobile front end).
 *
 * | file | holds |
 * | --- | --- |
 * | tokens.json | colors (per theme), spacing, radius, type scale, shadows |
 * | components.yaml | library components (Figma ↔ code), allowed overrides, the project's own blocks (`kind: custom`) |
 * | patterns/<id>.md | page patterns: frontmatter + body |
 * | rules.yaml | `extends`, rule switches, exceptions, tolerance |
 * | README.md | scope, themes, soft rules |
 *
 * Every file may be missing (read as empty): a directory with only tokens.json is a usable spec.
 * Errors name the file and the field (SpecError).
 */

export const SPEC_DIR = "_uidesign";
export { SPEC_NAME, checkSpecScopes, scopeTakes, spaceScopesSetting, type SpecScope, type SpecWhere } from "./spec-scope.ts";
const PATTERN_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const SAMPLE_FILE = /^patterns\/samples\/[a-z0-9][a-z0-9._-]{0,79}\.json$/;
export const SPEC_FILES = { tokens: "tokens.json", components: "components.yaml", rules: "rules.yaml", readme: "README.md" } as const;

/** A spec that does not read: which file, which field, what is wrong. */
export class SpecError extends HttpError {
  readonly spec: string;
  readonly file: string;
  readonly field: string;
  constructor(spec: string, file: string, field: string, message: string) {
    super(400, `设计规范 ${spec} 的 ${file}${field ? ` ${field}` : ""}：${message}`);
    this.spec = spec;
    this.file = file;
    this.field = field;
  }
}

// ---- formats ---------------------------------------------------------------

const num = z.number().finite();
const text = z.string().trim().min(1);
const ruleIds = ["token-color", "spacing-scale", "font-scale", "raw-control", "component-override", "text-overflow", "contrast", "pattern-consistency"] as const;

export const tokensFileSchema = z.strictObject({
  version: z.literal(1).optional(),
  modes: z.array(text).optional(),
  color: z.record(z.string().min(1), z.union([text, z.record(z.string().min(1), text)])).optional(),
  space: z.array(num.nonnegative()).optional(),
  radius: z.array(num.nonnegative()).optional(),
  font: z.strictObject({
    size: z.array(num.positive()).optional(),
    weight: z.array(num.positive()).optional(),
    lineHeight: z.record(z.string().min(1), num.positive()).optional(),
  }).optional(),
  shadow: z.record(z.string().min(1), text).optional(),
  figmaVars: z.record(z.string().regex(/^(?:color\.\S.*|(?:space|radius|fontSize)\.\d+(?:\.\d+)?)$/, "写成 color.<名字>、space.<数>、radius.<数> 或 fontSize.<数>"), text).optional(),
  source: z.strictObject({
    figma: z.strictObject({ file: text, collections: z.array(z.string()).optional() }).optional(),
    syncedAt: z.string().optional(),
  }).optional(),
});
export type TokensFile = z.infer<typeof tokensFileSchema>;

export const overrideSchema = z.strictObject({
  where: text,
  props: z.record(z.string().min(1), z.union([z.string(), num])),
  reason: z.string().optional(),
});
export const componentSchema = z.strictObject({
  name: text,
  kind: z.enum(["library", "custom"]).optional(),
  figma: z.strictObject({ key: z.string().optional(), names: z.array(z.string()).optional() }).optional(),
  code: z.strictObject({ import: z.string().optional(), component: z.string().optional(), classPrefix: z.string().optional(), path: z.string().optional() }).optional(),
  variants: z.record(z.string(), z.record(z.string(), z.strictObject({
    prop: z.string().optional(), value: z.union([z.string(), num, z.boolean()]).optional(), class: z.string().optional(),
  }))).optional(),
  use: z.string().optional(),
  insteadOf: z.array(z.string()).optional(),
  overrides: z.array(overrideSchema).optional(),
  key: z.record(z.string(), z.union([num, z.array(num), z.string()])).optional(),
  sample: z.string().optional(),
});
const componentsFileSchema = z.array(componentSchema);

export const ruleSchema = z.strictObject({
  id: z.enum(ruleIds),
  level: z.enum(["error", "warn", "off"]),
  allow: z.array(num).optional(),
  min: num.optional(),
});
export const exceptionSchema = z.strictObject({
  rule: z.enum(ruleIds),
  page: z.string().optional(),
  selector: z.string().optional(),
  file: z.string().optional(),
  reason: text,
  by: z.string().optional(),
  at: z.string().optional(),
});
const toleranceSchema = z.strictObject({
  length: num.nonnegative(), fontSize: num.nonnegative(), lineHeight: num.nonnegative(), color: num.nonnegative(), radius: num.nonnegative(),
}).partial();
const rulesFileSchema = z.strictObject({
  extends: z.string().regex(SPEC_NAME, "规范名只能用小写字母、数字和连字符").optional(),
  rules: z.array(ruleSchema).optional(),
  exceptions: z.array(exceptionSchema).optional(),
  tolerance: toleranceSchema.optional(),
  /** Class-name prefixes the component library owns (`acme-`): see Spec.libraryClasses. */
  libraryClasses: z.array(z.string().trim().min(2).max(60).regex(/^[A-Za-z_][\w-]*$/,"写类名的前缀（字母、数字、连字符和下划线），如 acme-")).max(40).optional(),
});
export type RulesFile = z.infer<typeof rulesFileSchema>;

/** The frontmatter of patterns/<id>.md; the id is the file name. */
export const patternMetaSchema = z.strictObject({
  id: z.string().optional(),
  title: text,
  when: z.string().optional(),
  components: z.array(z.string()).optional(),
  states: z.array(z.string()).optional(),
  key: z.record(z.string(), z.union([num, z.string()])).optional(),
  sample: z.string().optional(),
});
export const patternSchema = patternMetaSchema.extend({ id: z.string().regex(PATTERN_ID, "页面模式 id 只能用小写字母、数字和连字符"), body: z.string().default("") });

// ---- reading ---------------------------------------------------------------

export const specsDir = (app: App) => join(app.libraryDir, SPEC_DIR);

export function checkSpecName(name: string) {
  if (!SPEC_NAME.test(name)) throw new HttpError(400, `规范名不合法：${name}（小写字母、数字、连字符）`);
  return name;
}

/** A file a spec may hold, relative to its directory. */
export function checkSpecFile(rel: string) {
  if (Object.values(SPEC_FILES).includes(rel as never)) return rel;
  const m = /^patterns\/([^/]+)\.md$/.exec(rel);
  if (m && PATTERN_ID.test(m[1])) return rel;
  if (SAMPLE_FILE.test(rel)) return rel;
  throw new HttpError(400, `规范里没有这种文件：${rel}（tokens.json、components.yaml、rules.yaml、README.md、patterns/<id>.md、patterns/samples/<名>.json）`);
}

/** Never follow a link out of the library. */
function specPath(app: App, name: string, rel = "") {
  let file = specsDir(app);
  for (const part of [checkSpecName(name), ...(rel ? rel.split("/") : [])]) {
    file = join(file, part);
    try { if (lstatSync(file).isSymbolicLink()) throw new HttpError(400, "设计规范不支持符号链接"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  return file;
}

/** What the files of one spec say, before `extends` is merged in. */
export type RawSpec = {
  name: string;
  tokens: TokensFile;
  components: ComponentEntry[];
  patterns: Pattern[];
  rules: RulesFile;
  readme: string;
  /** Files present, relative to the spec. */
  files: string[];
};

/** Files to read as if written (`<spec>/<rel>` → content; null: as if deleted), to check a write before it lands. */
export type Overlay = Map<string, string | null>;

type Stamps = [string, string][];
function stampOf(path: string): string | null {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
}

function reader(app: App, name: string, overlay: Overlay | undefined, stamps: Stamps) {
  return (rel: string): string | null => {
    const key = `${name}/${rel}`;
    if (overlay?.has(key)) return overlay.get(key)!;
    const file = specPath(app, name, rel);
    const stamp = stampOf(file);
    stamps.push([file, stamp ?? "-"]);
    return stamp ? readFileSync(file, "utf8").replace(/^﻿/, "") : null;
  };
}

/** `components.yaml 第 2 项（Button）.overrides[0].where` */
function fieldOf(path: PropertyKey[], data?: unknown) {
  let out = "";
  path.forEach((p, i) => {
    if (typeof p === "number") {
      if (i === 0 && Array.isArray(data)) {
        const n = (data[p] as { name?: unknown } | undefined)?.name;
        out += `第 ${p + 1} 项${typeof n === "string" ? `（${n}）` : ""}`;
      } else out += `[${p}]`;
    } else out += `${out ? "." : ""}${String(p)}`;
  });
  return out;
}

function check<S extends z.ZodType>(spec: string, file: string, schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  const more = r.error.issues.length > 1 ? `（另有 ${r.error.issues.length - 1} 处）` : "";
  throw new SpecError(spec, file, fieldOf(issue.path, data), `${issue.message}${more}`);
}

function parseYaml(spec: string, file: string, raw: string): unknown {
  const doc = YAML.parseDocument(raw);
  if (doc.errors.length) {
    const e = doc.errors[0];
    const at = e.linePos?.[0];
    throw new SpecError(spec, file, at ? `第 ${at.line} 行第 ${at.col} 列` : "", `YAML 写法有误：${e.message.split("\n")[0]}`);
  }
  return doc.toJS();
}

function parseJson(spec: string, file: string, raw: string): unknown {
  try { return JSON.parse(raw); }
  catch (e) { throw new SpecError(spec, file, "", `JSON 写法有误：${(e as Error).message}`); }
}

/** Frontmatter between `---` lines, then the body. */
function splitFrontmatter(spec: string, file: string, raw: string): { meta: unknown; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) throw new SpecError(spec, file, "", "开头要有 --- 包起来的 frontmatter（至少写 title）");
  return { meta: parseYaml(spec, file, m[1]) ?? {}, body: raw.slice(m[0].length).trim() };
}

function patternFiles(app: App, name: string, overlay: Overlay | undefined, stamps: Stamps): string[] {
  const dir = specPath(app, name, "patterns");
  const stamp = stampOf(dir);
  stamps.push([dir, stamp ?? "-"]);
  const ids = new Set(stamp ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)) : []);
  for (const [key, v] of overlay ?? []) {
    const m = key.startsWith(`${name}/patterns/`) ? /^patterns\/([^/]+)\.md$/.exec(key.slice(name.length + 1)) : null;
    if (m) { if (v === null) ids.delete(m[1]); else ids.add(m[1]); }
  }
  return [...ids].sort();
}

function readRaw(app: App, name: string, overlay: Overlay | undefined, stamps: Stamps): RawSpec {
  const read = reader(app, name, overlay, stamps);
  const files: string[] = [];
  const got = (rel: string) => {
    const v = read(rel);
    if (v !== null) files.push(rel);
    return v;
  };
  const tokensRaw = got(SPEC_FILES.tokens);
  const tokens = tokensRaw === null ? {} : check(name, SPEC_FILES.tokens, tokensFileSchema, parseJson(name, SPEC_FILES.tokens, tokensRaw));
  if (tokens.modes && tokens.color) {
    for (const [key, v] of Object.entries(tokens.color)) {
      if (typeof v === "string") continue;
      const extra = Object.keys(v).find((mode) => !tokens.modes!.includes(mode));
      if (extra) throw new SpecError(name, SPEC_FILES.tokens, `color.${key}.${extra}`, `主题 ${extra} 不在 modes（${tokens.modes.join("、")}）里`);
    }
  }

  const compRaw = got(SPEC_FILES.components);
  const compData = compRaw === null ? [] : (parseYaml(name, SPEC_FILES.components, compRaw) ?? []);
  const components = check(name, SPEC_FILES.components, componentsFileSchema, compData) as ComponentEntry[];
  const seen = new Set<string>();
  components.forEach((c, i) => {
    if (seen.has(c.name)) throw new SpecError(name, SPEC_FILES.components, `第 ${i + 1} 项（${c.name}）.name`, "和前面的组件重名");
    seen.add(c.name);
  });

  const rulesRaw = got(SPEC_FILES.rules);
  const rules = rulesRaw === null ? {} : check(name, SPEC_FILES.rules, rulesFileSchema, parseYaml(name, SPEC_FILES.rules, rulesRaw) ?? {});
  const ruleSeen = new Set<string>();
  (rules.rules ?? []).forEach((r, i) => {
    if (ruleSeen.has(r.id)) throw new SpecError(name, SPEC_FILES.rules, `rules[${i}].id`, `规则 ${r.id} 写了两次`);
    ruleSeen.add(r.id);
  });
  if (rules.extends === name) throw new SpecError(name, SPEC_FILES.rules, "extends", "不能继承自己");

  const readme = got(SPEC_FILES.readme)?.trim() ?? "";

  const patterns: Pattern[] = [];
  for (const id of patternFiles(app, name, overlay, stamps)) {
    const rel = `patterns/${id}.md`;
    if (!PATTERN_ID.test(id)) throw new SpecError(name, rel, "", "文件名只能用小写字母、数字和连字符");
    const raw = got(rel);
    if (raw === null) continue;
    const { meta, body } = splitFrontmatter(name, rel, raw);
    const m = check(name, rel, patternMetaSchema, meta);
    if (m.id !== undefined && m.id !== id) throw new SpecError(name, rel, "id", `和文件名 ${id} 不一致`);
    patterns.push({ ...m, id, body } as Pattern);
  }
  return { name, tokens, components, patterns, rules, readme, files };
}

// ---- inheritance -----------------------------------------------------------

const EMPTY_TOKENS: Tokens = { version: 1, color: {}, space: [], radius: [], font: { size: [], weight: [] } };

function mergeTokens(base: Tokens, own: TokensFile): Tokens {
  const out: Tokens = structuredClone(base);
  if (own.modes) out.modes = [...own.modes];
  if (own.color) out.color = { ...out.color, ...own.color };
  if (own.space) out.space = [...own.space];
  if (own.radius) out.radius = [...own.radius];
  if (own.font?.size) out.font.size = [...own.font.size];
  if (own.font?.weight) out.font.weight = [...own.font.weight];
  if (own.font?.lineHeight) out.font.lineHeight = { ...out.font.lineHeight, ...own.font.lineHeight };
  if (own.shadow) out.shadow = { ...out.shadow, ...own.shadow };
  if (own.figmaVars) out.figmaVars = { ...out.figmaVars, ...own.figmaVars };
  if (own.source) out.source = own.source;
  return out;
}

/**
 * One spec on top of what it extends. The rules (docs/v2/loops/ui-design.md §4):
 * - tokens key by key: a color, shadow or line height by its name; a scale (space, radius, font
 *   size and weight, modes) as a whole when the spec gives it;
 * - components by `name`: the spec's fields over the base entry's, `overrides` appended;
 * - patterns by `id`, rules by `id` (fields over the base rule's), each replacing the base one;
 * - exceptions appended; tolerance key by key; `libraryClasses` joined; the README after the base's.
 */
export function mergeSpec(base: Spec | null, own: RawSpec): Spec {
  const tokens = mergeTokens(base?.tokens ?? EMPTY_TOKENS, own.tokens);
  const components: ComponentEntry[] = (base?.components ?? []).map((c) => structuredClone(c));
  for (const c of own.components) {
    const i = components.findIndex((x) => x.name === c.name);
    if (i < 0) { components.push(structuredClone(c)); continue; }
    const prev = components[i];
    const overrides = [...(prev.overrides ?? []), ...(c.overrides ?? [])];
    components[i] = { ...prev, ...structuredClone(c), ...(overrides.length ? { overrides } : {}) };
  }
  const patterns: Pattern[] = (base?.patterns ?? []).map((p) => structuredClone(p));
  for (const p of own.patterns) {
    const i = patterns.findIndex((x) => x.id === p.id);
    if (i < 0) patterns.push(structuredClone(p));
    else patterns[i] = structuredClone(p);
  }
  const rules: RuleSetting[] = (base?.rules ?? []).map((r) => ({ ...r }));
  for (const r of own.rules.rules ?? []) {
    const i = rules.findIndex((x) => x.id === r.id);
    if (i < 0) rules.push({ ...r } as RuleSetting);
    else rules[i] = { ...rules[i], ...r } as RuleSetting;
  }
  const exceptions: RuleException[] = [...(base?.exceptions ?? []), ...((own.rules.exceptions ?? []) as RuleException[])];
  const tolerance: Tolerance = { ...DEFAULT_TOLERANCE, ...base?.tolerance, ...own.rules.tolerance };
  const libraryClasses = [...new Set([...(base?.libraryClasses ?? []), ...(own.rules.libraryClasses ?? [])])];
  const readme = base?.readme && own.readme ? `${base.readme}\n\n## 规范 ${own.name} 在 ${base.name} 之上\n\n${own.readme}` : own.readme || base?.readme || "";
  return { name: own.name, ...(own.rules.extends ? { extends: own.rules.extends } : {}), tokens, components, patterns, rules, exceptions, tolerance, ...(libraryClasses.length ? { libraryClasses } : {}), readme };
}

type Cached = { spec: Spec; raw: RawSpec; stamps: Stamps };
const cache = new Map<string, Cached>();
const FRESH_MS = 2000;
const CACHE_MAX = 500;
const settled = (stamps: Stamps) => stamps.every(([, s]) => s === "-" || Date.now() - Number(s.slice(s.lastIndexOf(":") + 1)) >= FRESH_MS);
const cacheKey = (app: App, name: string) => `${app.libraryDir}\0${name}`;

/** After omem wrote a spec: read again. A change made outside (an edit, a pull) shows by its file stats. */
export function forgetSpecCache() {
  cache.clear();
}

export const specExists = (app: App, name: string) => SPEC_NAME.test(name) && existsSync(specPath(app, name));

function resolve(app: App, name: string, overlay: Overlay | undefined, chain: string[]): Cached {
  const key = cacheKey(app, name);
  if (!overlay) {
    const hit = cache.get(key);
    if (hit && hit.stamps.every(([p, s]) => (stampOf(p) ?? "-") === s)) return hit;
  }
  const stamps: Stamps = [];
  const dir = specPath(app, name);
  stamps.push([dir, stampOf(dir) ?? "-"]);
  const raw = readRaw(app, name, overlay, stamps);
  let base: Spec | null = null;
  const parent = raw.rules.extends;
  if (parent) {
    if (chain.includes(parent)) throw new SpecError(name, SPEC_FILES.rules, "extends", `继承形成了循环：${[...chain, name, parent].join(" → ")}`);
    if (!specExists(app, parent) && ![...(overlay?.keys() ?? [])].some((k) => k.startsWith(`${parent}/`)))
      throw new SpecError(name, SPEC_FILES.rules, "extends", `继承的规范 ${parent} 不存在`);
    const up = resolve(app, parent, overlay, [...chain, name]);
    base = up.spec;
    stamps.push(...up.stamps);
  }
  const out: Cached = { spec: mergeSpec(base, raw), raw, stamps };
  if (!overlay) {
    if (cache.size >= CACHE_MAX) cache.clear();
    if (settled(stamps)) cache.set(key, out);
    else cache.delete(key);
  }
  return out;
}

/** One spec with what it extends merged in. Throws SpecError when a file does not read, 404 when there is no such spec. */
export function readSpec(app: App, name: string, overlay?: Overlay): Spec {
  if (!specExists(app, name) && ![...(overlay?.keys() ?? [])].some((k) => k.startsWith(`${name}/`))) throw new HttpError(404, `没有设计规范 ${name}`);
  return structuredClone(resolve(app, name, overlay, []).spec);
}

/** One spec's own files, before inheritance. */
export function readRawSpec(app: App, name: string): RawSpec {
  if (!specExists(app, name)) throw new HttpError(404, `没有设计规范 ${name}`);
  return structuredClone(resolve(app, name, undefined, []).raw);
}

/** A file of a spec as it is on disk (null when missing). */
export function readSpecFile(app: App, name: string, rel: string): string | null {
  const file = specPath(app, name, checkSpecFile(rel));
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** The specs in the library, by name. */
export function specNames(app: App): string[] {
  const dir = specsDir(app);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && SPEC_NAME.test(d.name)).map((d) => d.name).sort();
}

/** `extends` of a spec as its rules.yaml says it, without checking the rest (null when it does not read). */
function parentOf(app: App, name: string): string | null {
  try {
    const raw = readSpecFile(app, name, SPEC_FILES.rules);
    const v = raw ? (YAML.parse(raw) as { extends?: unknown } | null)?.extends : undefined;
    return typeof v === "string" && SPEC_NAME.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** The spec and the ones it extends, nearest first (stops at a loop or a missing one). */
export function specChain(app: App, name: string): string[] {
  const out = [name];
  for (let p = parentOf(app, name); p && !out.includes(p) && specExists(app, p); p = parentOf(app, p)) out.push(p);
  return out;
}

// ---- which spec a space uses ---------------------------------------------

/** The space's own setting `uidesign.spec`. */
export function spaceSpecSetting(settings: Record<string, unknown> | undefined): string | null {
  const v = (settings?.uidesign as { spec?: unknown } | undefined)?.spec;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * The space whose settings say which specs a space uses: the first with its own `uidesign.spec` or
 * `uidesign.specs`, going from a branch or delegation index to its repository and from a repository
 * to its business space. A space with either one does not mix in what the one above says.
 */
async function specHolder(app: App, spaceId: string): Promise<{ space: Space; spec: string | null; scopes: SpecScope[] } | null> {
  let s: Space | null = await findSpace(app, spaceId);
  for (let hops = 0; s && hops < 4; hops++) {
    const spec = spaceSpecSetting(s.settings);
    const scopes = spaceScopesSetting(s.settings);
    if (spec || scopes.length) return { space: s, spec, scopes };
    const repo = s.kind === "worktree" ? (s.settings as { repo?: unknown }).repo : null;
    const next: string | null = typeof repo === "string" ? repo : s.parentId;
    s = next ? await findSpace(app, next) : null;
  }
  return null;
}

/** Which spec a space uses and the space whose setting names it; `scope` when an entry of `uidesign.specs` took the place. */
export type SpecChoice = { name: string; from: string; label?: string; scope?: SpecScope };

/**
 * The spec a space uses and the space whose setting names it: its own `uidesign.spec` / `uidesign.specs`;
 * else, for a repository, its business space's; for a branch or delegation index, its repository's.
 * With `where`, the first entry of `uidesign.specs` that takes the place, else `uidesign.spec`; without
 * it, `uidesign.spec` (the default one). null: no spec there.
 */
export async function specNameFor(app: App, spaceId: string, where?: SpecWhere): Promise<SpecChoice | null> {
  const h = await specHolder(app, spaceId);
  if (!h) return null;
  if (where) {
    const e = h.scopes.find((x) => scopeTakes(x, where));
    if (e) return { name: e.spec, from: h.space.id, ...(e.label ? { label: e.label } : {}), scope: e };
  }
  return h.spec ? { name: h.spec, from: h.space.id } : null;
}

/** One spec a space can use: an entry of `uidesign.specs` (in order), then the default (`uidesign.spec`). */
export type SpaceSpec = { name: string; label?: string; paths?: string[]; pages?: string[]; maxWidth?: number; default: boolean; from: string };

/** Every spec this space can use, as its settings (or the ones it follows) say: the scoped ones in order, then the default. */
export async function spaceSpecs(app: App, spaceId: string): Promise<SpaceSpec[]> {
  const h = await specHolder(app, spaceId);
  if (!h) return [];
  const out: SpaceSpec[] = h.scopes.map((e) => ({ name: e.spec, ...(e.label ? { label: e.label } : {}), ...(e.paths ? { paths: e.paths } : {}), ...(e.pages ? { pages: e.pages } : {}), ...(e.maxWidth ? { maxWidth: e.maxWidth } : {}), default: false, from: h.space.id }));
  if (h.spec) out.push({ name: h.spec, default: true, from: h.space.id });
  return out;
}

/** Whether a space has any spec at all (the default one or a scoped one). */
export const hasSpaceSpec = async (app: App, spaceId: string) => !!await specHolder(app, spaceId);

/** What a scoped spec covers, for people: `移动端 H5：wap/**、/m/**、≤500px`. */
export function scopeText(e: Pick<SpaceSpec, "label" | "paths" | "pages" | "maxWidth" | "default">): string {
  if (e.default) return e.label ? `${e.label}（默认）` : "默认";
  const parts = [...(e.paths ?? []), ...(e.pages ?? []), ...(e.maxWidth ? [`视口 ≤${e.maxWidth}px`] : [])];
  return `${e.label ? `${e.label}：` : ""}${parts.join("、")}`;
}

/**
 * A spec named by a person or an Agent for this space (a tool's `spec` parameter): it must be one the
 * space can use. Throws 400 listing them otherwise.
 */
export async function pickSpaceSpec(app: App, spaceId: string, name: string): Promise<SpaceSpec> {
  const list = await spaceSpecs(app, spaceId);
  const hit = list.find((s) => s.name === name.trim());
  if (hit) return hit;
  throw new HttpError(400, list.length
    ? `规范 ${name} 不是这个空间能用的；可选：${list.map((s) => `${s.name}（${scopeText(s)}）`).join("、")}`
    : `这个空间没有设计规范，不能指定 ${name}`);
}

/** A spec by name with what it extends merged in; null when it is not in the library. Throws SpecError when it does not read. */
export function loadSpecNamed(app: App, name: string): Spec | null {
  if (!SPEC_NAME.test(name) || !specExists(app, name)) return null;
  return readSpec(app, name);
}

/**
 * The spec a space uses, with what it extends merged in; null when the space names none, or names one
 * that is not in the library. `where` picks among `uidesign.specs` as `specNameFor` does. A spec whose
 * files do not read throws SpecError (the file and field): a checker should say so rather than pass everything.
 */
export async function loadSpec(app: App, spaceId: string, where?: SpecWhere): Promise<Spec | null> {
  const which = await specNameFor(app, spaceId, where);
  return which ? loadSpecNamed(app, which.name) : null;
}

/** A space that uses a spec: by default (`uidesign.spec`) or for some folders or pages (`uidesign.specs`). */
export type SpecUse = { id: string; name: string; default: boolean; label?: string; paths?: string[]; pages?: string[]; maxWidth?: number };

/** The spaces whose own settings name each spec, by default or for a scope. */
export async function specSpaces(app: App): Promise<Map<string, SpecUse[]>> {
  const out = new Map<string, SpecUse[]>();
  const add = (n: string, u: SpecUse) => out.set(n, [...(out.get(n) ?? []), u]);
  for (const s of await listSpaces(app)) {
    for (const e of spaceScopesSetting(s.settings)) add(e.spec, { id: s.id, name: s.name, default: false, ...(e.label ? { label: e.label } : {}), ...(e.paths ? { paths: e.paths } : {}), ...(e.pages ? { pages: e.pages } : {}), ...(e.maxWidth ? { maxWidth: e.maxWidth } : {}) });
    const n = spaceSpecSetting(s.settings);
    if (n) add(n, { id: s.id, name: s.name, default: true });
  }
  return out;
}

/**
 * The specs this person may read: those a space they can read uses (by default or for a scope, by its
 * settings or by following its business space), and what those extend. null: every spec (the owner,
 * or anyone who reads every space).
 */
export async function visibleSpecs(app: App, userId: string): Promise<Set<string> | null> {
  const readable = await accessibleSpaces(app, userId);
  if (readable === null) return null;
  const out = new Set<string>();
  for (const id of readable) {
    for (const s of await spaceSpecs(app, id)) if (SPEC_NAME.test(s.name) && specExists(app, s.name)) for (const n of specChain(app, s.name)) out.add(n);
  }
  return out;
}

// ---- writing ---------------------------------------------------------------

/** The specs that extend `name`, directly or further down. */
function dependents(app: App, name: string): string[] {
  return specNames(app).filter((n) => n !== name && specChain(app, n).includes(name));
}

/**
 * Write one file of a spec (creating the spec when it is new) and commit the library. The spec, and
 * every spec that extends it, must read with the new content first: otherwise nothing is written and
 * the SpecError says where. Returns the commit (null without Git or when nothing changed).
 */
export async function writeSpecFile(app: App, name: string, rel: string, content: string, actor: string, message?: string) {
  checkSpecName(name);
  checkSpecFile(rel);
  if (Buffer.byteLength(content) > 1_000_000) throw new HttpError(413, "规范文件超过 1 MB");
  const overlay: Overlay = new Map([[`${name}/${rel}`, content]]);
  if (SAMPLE_FILE.test(rel)) parseJson(name, rel, content);
  for (const n of [name, ...dependents(app, name)]) readSpec(app, n, overlay);
  const file = specPath(app, name, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content.endsWith("\n") ? content : `${content}\n`);
  forgetSpecCache();
  const commit = commitLibrary(app.libraryDir, message ?? `${actor}: update ui design spec ${name} ${rel}`, [`${SPEC_DIR}/${name}`]);
  await app.emit({ type: "changed", entity: "uidesign-spec", id: name });
  return { spec: name, file: rel, commit };
}

/** Validate the proposed absence before removing the file, so a failed check leaves the library untouched. */
export async function deleteSpecFile(app: App, name: string, rel: string, actor: string) {
  const file = specPath(app, name, checkSpecFile(rel));
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new HttpError(404, `设计规范 ${name} 没有文件 ${rel}`);
  const overlay: Overlay = new Map([[`${name}/${rel}`, null]]);
  for (const n of [name, ...dependents(app, name)]) {
    const spec = readSpec(app, n, overlay);
    if (!SAMPLE_FILE.test(rel)) continue;
    const matches = (sample?: string) => sample !== undefined && posix.normalize(sample.trim()) === rel;
    const refs = [
      ...spec.patterns.filter((p) => matches(p.sample)).map((p) => `页面模式 ${p.title}（patterns/${p.id}.md）`),
      ...spec.components.filter((c) => c.kind === "custom" && matches(c.sample)).map((c) => `自有块 ${c.name}（components.yaml）`),
    ];
    // A dependent can have its own sample at the same path; only block the deletion if it uses this copy.
    if (refs.length && specChain(app, n).find((owner) => existsSync(specPath(app, owner, rel))) === name)
      throw new SpecError(n, rel, "sample", `不能删除 ${name} 的样板，仍被${refs.join("、")}引用`);
  }
  unlinkSync(file);
  forgetSpecCache();
  const path = `${SPEC_DIR}/${name}`;
  let commit: string | null = null;
  // A path-limited commit keeps staged edits to other specs or library files out of this change.
  if (gitAvailable() && existsSync(join(app.libraryDir, ".git")) && git(app.libraryDir, ["add", "-A", "--", path]).ok) {
    const result = git(app.libraryDir, ["commit", "-q", "--only", "-m", `${actor}: 删除设计规范 ${name} 的 ${rel}`, "--", path]);
    if (result.ok) commit = git(app.libraryDir, ["rev-parse", "HEAD"]).stdout.trim() || null;
  }
  await app.emit({ type: "changed", entity: "uidesign-spec", id: name });
  return { spec: name, file: rel, commit };
}

/** tokens.json from a whole Tokens (what `figma_tokens` reads out of a Figma file). */
export async function writeSpecTokens(app: App, name: string, tokens: Tokens | TokensFile, actor: string) {
  const parsed = check(name, SPEC_FILES.tokens, tokensFileSchema, tokens);
  return writeSpecFile(app, name, SPEC_FILES.tokens, JSON.stringify({ version: 1, ...parsed }, null, 2), actor, `${actor}: import tokens into ui design spec ${name}`);
}

/** A pattern as the text of patterns/<id>.md. */
export function patternText(p: Pattern): string {
  const { id, body, ...meta } = p;
  const clean = Object.fromEntries(Object.entries({ id, ...meta }).filter(([, v]) => v !== undefined));
  return `---\n${YAML.stringify(clean).trimEnd()}\n---\n\n${(body ?? "").trim()}\n`;
}
