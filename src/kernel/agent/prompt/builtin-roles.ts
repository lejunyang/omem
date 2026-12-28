import { declaredRole, moduleRoleFile, roleFile } from "../role-catalog.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { roleNames, type RoleName } from "../../../core/config.ts";
import { commitLibrary, fileHistory, git } from "../../../core/git.ts";
import { expandTools, ROLE_TOOLS, TOOL_GROUPS, unknownGroups } from "../../../agents/tool-help.ts";
import { HttpError } from "../../../core/util.ts";
import { checkEditedInstructions } from "./instruction-sections.ts";

/**
 * Built-in roles from module directories as profiles the owner can tune.
 *
 * The package copy is the source version. Customizing copies it to
 * `library/_roles/<name>.md` (Git history like every profile) and keeps the
 * source text it was copied from in `library/_roles/.base/<name>.md`; runs
 * then use the library copy. When omem is updated and the source changes, the
 * customized copy says so and can be:
 * - reset: the library copy is removed, the source version is used again;
 * - merged: `git merge-file` combines the owner's edits with the new source
 *   (base = the copied source); conflicts go to an agent run that reads all three.
 */

export const roleMetaSchema = z.object({
  delegate: z.boolean().optional(),
  description: z.string().min(1),
  /** Tool names, `group:<id>` for a whole group, `-<name>` to leave one out (tool-help.ts expandTools). */
  tools: z.array(z.string()).default([]).superRefine((l, ctx) => {
    const bad = unknownGroups(l);
    if (bad.length) ctx.addIssue({ code: "custom", message: `没有这些工具分组：${bad.join("、")}` });
  }),
  writes: z.boolean().default(false),
  modes: z.array(z.string()).default([]),
  /** Skills this role uses regularly (listed first in its skill index). */
  skills: z.array(z.string()).default([]),
});

// A build can replace the package while the service is running. Keep the role files
// paired with the loaded tool registry. Library overrides and overlays stay live.
const packaged = new Map<string, string>();
export function snapshotRoleFiles() {
  for (const name of ["_common", ...roleNames]) {
    const file = roleFile(name);
    if (!packaged.has(file.href)) packaged.set(file.href, packagedRoleText(name));
  }
}

export function packagedRoleText(name: string) {
  const file = roleFile(name);
  return packaged.get(file.href) ?? readFileSync(file, "utf8");
}

const dir = (app: App) => join(app.libraryDir, "_roles");
const baseDir = (app: App) => join(dir(app), ".base");
const hash = (s: string) => createHash("sha256").update(s.replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);

export function isBuiltinRole(name: string) {
  return declaredRole(name);
}
function check(name: string) {
  moduleRoleFile(name);
  if (!isBuiltinRole(name)) throw new HttpError(404, `没有内置角色 ${name}`);
  return name;
}

export function roleSourceText(name: string) {
  return packagedRoleText(check(name)).replace(/\r\n/g, "\n");
}

const sourceMeta = (name: string) => parseRoleText(roleSourceText(name)).meta;

/** Only roles explicitly declared as standalone workers may be dispatched through run_agent. */
export function delegatableRole(name: string): name is RoleName {
  return isBuiltinRole(name) && sourceMeta(name).delegate === true;
}
export function roleOverrideText(app: App, name: string): string | null {
  const f = join(dir(app), `${check(name)}.md`);
  return existsSync(f) ? readFileSync(f, "utf8").replace(/\r\n/g, "\n") : null;
}
function roleBaseText(app: App, name: string): string | null {
  const f = join(baseDir(app), `${name}.md`);
  return existsSync(f) ? readFileSync(f, "utf8").replace(/\r\n/g, "\n") : null;
}

/**
 * Skills and tools the owner added to or took from a built-in role, kept apart from its text
 * (_roles/<name>.overlay.yaml): they apply to whichever version is in use, so a source update reaches
 * the role without a merge. Only editing the role's text makes a full copy.
 */
export type RoleOverlay = {
  skills: { add: string[]; remove: string[] };
  tools: { add: string[]; remove: string[] };
  /** The owner's 完全访问 for this role's runs on the owner's behalf (never guests or other users). */
  fullAccess?: boolean;
  /** The owner's MCP servers (settings `mcp.servers`) this role's own runs are given, by name. */
  mcp?: string[];
};
const overlayFile = (app: App, name: string) => join(dir(app), `${name}.overlay.yaml`);
export function roleOverlay(app: App, name: string): RoleOverlay {
  const f = overlayFile(app, check(name));
  const o = (existsSync(f) ? YAML.parse(readFileSync(f, "utf8")) : null) as Partial<RoleOverlay> | null;
  const list = (x?: { add?: unknown; remove?: unknown }) => ({ add: Array.isArray(x?.add) ? x.add.map(String) : [], remove: Array.isArray(x?.remove) ? x.remove.map(String) : [] });
  return { skills: list(o?.skills), tools: list(o?.tools), ...(o?.fullAccess === true ? { fullAccess: true } : {}), ...(Array.isArray(o?.mcp) && o.mcp.length ? { mcp: o.mcp.map(String) } : {}) };
}
export const applyOverlay = (list: string[], d: { add: string[]; remove: string[] }) => [...new Set([...list.filter((x) => !d.remove.includes(x)), ...d.add])];
const diffList = (from: string[], to: string[]) => ({ add: to.filter((x) => !from.includes(x)), remove: from.filter((x) => !to.includes(x)) });
export const overlayEmpty = (o: RoleOverlay) => !o.skills.add.length && !o.skills.remove.length && !o.tools.add.length && !o.tools.remove.length && !o.fullAccess && !o.mcp?.length;
/** Roles that answer people who are not the owner: their 完全访问 is the guest setting (lark.guests.fullAccess). */
export const GUEST_ROLES = ["guest", "gatekeeper"];
function writeOverlay(app: App, name: string, o: RoleOverlay) {
  const f = overlayFile(app, name);
  // Changing skills or tools keeps the owner's 完全访问 and the MCP servers picked for the role.
  const kept = roleOverlay(app, name);
  if (o.fullAccess === undefined && kept.fullAccess) o = { ...o, fullAccess: true };
  if (o.mcp === undefined && kept.mcp) o = { ...o, mcp: kept.mcp };
  if (!o.fullAccess) delete o.fullAccess;
  if (!o.mcp?.length) delete o.mcp;
  if (overlayEmpty(o)) rmSync(f, { force: true });
  else {
    mkdirSync(dir(app), { recursive: true });
    writeFileSync(f, YAML.stringify(o));
  }
}

/** Turn 完全访问 on or off for a built-in role (the owner, on the Agent page). */
export function setRoleFullAccess(app: App, name: string, on: boolean) {
  if (GUEST_ROLES.includes(check(name))) throw new HttpError(400, "访客的完全访问在 设置 → 代你回复 → 访客提问 里设");
  writeOverlay(app, name, { ...roleOverlay(app, name), fullAccess: on });
  commitLibrary(app.libraryDir, `user: ${on ? "turn on" : "turn off"} full access of built-in role ${name}`);
  return roleState(app, name);
}

export type RoleState = {
  name: string;
  description: string;
  customized: boolean;
  /** Skills and tools added or taken out on top of the version in use (no copy needed). */
  overlay: RoleOverlay;
  /** The source changed since the copy was made: reset or merge to pick it up. */
  sourceChanged: boolean;
};

function describe(text: string) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  return String(((m ? YAML.parse(m[1]) : {}) as { description?: string }).description ?? "");
}

export function roleState(app: App, name: string): RoleState {
  const source = roleSourceText(name);
  const own = roleOverrideText(app, name);
  const base = own === null ? null : roleBaseText(app, name);
  return { name, description: describe(own ?? source), customized: own !== null, overlay: roleOverlay(app, name), sourceChanged: own !== null && base !== null && hash(base) !== hash(source) };
}

const activeRoles = () => roleNames.filter((n) => moduleRoleFile(n) || existsSync(roleFile(n)));

export function listRoleStates(app: App) {
  return activeRoles().map((n) => roleState(app, n));
}

/** Discovery needs no private overlays or merge bases. A local copy only supplies the description. */
export function listRoleSummaries(app: App) {
  return activeRoles().map(name => {
    const source = sourceMeta(name), own = roleOverrideText(app, name);
    return { name, description: own === null ? source.description : describe(own), customized: own !== null, delegate: source.delegate === true };
  });
}

/** Parse and check a role file; the tools must exist and the body must not be empty. */
export function parseRoleText(text: string) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) throw new HttpError(400, "角色文件需要 --- 包起来的 frontmatter（description、tools、writes、modes）");
  const parsed = roleMetaSchema.safeParse(YAML.parse(m[1]) ?? {});
  if (!parsed.success) throw new HttpError(400, `角色配置有误，${parsed.error.issues[0].message}`);
  const meta = parsed.data;
  const body = text.replace(/\r\n/g, "\n").slice(m[0].length);
  if (!body.trim()) throw new HttpError(400, "角色正文不能为空");
  return { meta, body };
}

/** Copy the source version into the library (no-op when already customized). */
export function customizeRole(app: App, name: string, actor: "user" | "agent" = "user") {
  const existing = roleOverrideText(app, name);
  if (existing !== null) return existing;
  const source = roleSourceText(name);
  mkdirSync(baseDir(app), { recursive: true });
  writeFileSync(join(dir(app), `${name}.md`), source);
  writeFileSync(join(baseDir(app), `${name}.md`), source);
  commitLibrary(app.libraryDir, `${actor}: customize built-in role ${name}`);
  return source;
}

export function saveRoleOverride(app: App, name: string, text: string, actor: "user" | "agent" = "user") {
  check(name);
  checkEditedInstructions(parseRoleText(text).body);
  if (roleOverrideText(app, name) === null) customizeRole(app, name, actor);
  writeFileSync(join(dir(app), `${name}.md`), text.endsWith("\n") ? text : `${text}\n`);
  commitLibrary(app.libraryDir, `${actor}: edit built-in role ${name}`);
  return roleState(app, name);
}

/**
 * Change a role's skills or tools (attaching a skill, an approved proposal): recorded in its overlay,
 * so the role keeps following the source. Anything else in the frontmatter changes the copy (made first).
 */
/** Which of the owner's MCP servers a built-in role's runs are given (the owner, on the Agent page). */
export function setRoleMcp(app: App, name: string, servers: string[]) {
  if (GUEST_ROLES.includes(check(name))) throw new HttpError(400, "回答访客的角色不带 MCP 服务");
  const unknown = servers.filter((s) => !app.config.mcp.servers[s]);
  if (unknown.length) throw new HttpError(400, `没有这些 MCP 服务：${unknown.join("、")}`);
  writeOverlay(app, name, { ...roleOverlay(app, name), mcp: [...new Set(servers)] });
  commitLibrary(app.libraryDir, `user: set MCP servers of built-in role ${name}`);
  return roleState(app, name);
}
/**
 * A built-in role's tools as the Agent page edits them: the list as written (groups, exclusions,
 * names) with the owner's changes applied, what the version in use lists without them, and the
 * tools the role hands its result in with (those stay).
 */
export function roleTools(app: App, name: string) {
  const current = parseRoleText(roleOverrideText(app, check(name)) ?? roleSourceText(name)).meta;
  const o = roleOverlay(app, name);
  return {
    tools: applyOverlay(current.tools, o.tools),
    base: current.tools,
    handIn: current.tools.filter((t) => ROLE_TOOLS.includes(t)),
    changed: o.tools.add.length + o.tools.remove.length > 0,
    /** Guest roles keep the source's reach: what a stranger's question may touch is not widened by a tick. */
    fixed: GUEST_ROLES.includes(name),
  };
}
/**
 * The owner's pick of tools for a built-in role (the Agent page). Kept as an overlay on whichever
 * version is in use, so the role goes on following the source; `tools` equal to the version's own
 * list removes the overlay's tool part.
 */
export function setRoleTools(app: App, name: string, tools: string[]) {
  if (GUEST_ROLES.includes(check(name))) throw new HttpError(400, "回答访客的角色的工具保持源码里的范围，不在这里加减");
  const list = [...new Set(tools.map((t) => t.trim()).filter(Boolean))];
  const noGroup = unknownGroups(list);
  if (noGroup.length) throw new HttpError(400, `没有这些工具分组：${noGroup.join("、")}；可用 ${TOOL_GROUPS.map((g) => `group:${g.id}`).join("、")}`);
  const given = new Set(expandTools(list));
  const lost = roleTools(app, name).handIn.filter((t) => !given.has(t));
  if (lost.length) throw new HttpError(400, `这个角色靠 ${lost.join("、")} 交结果，不能去掉`);
  return updateRoleMeta(app, name, (m) => ({ ...m, tools: list }), "user");
}
export function updateRoleMeta(app: App, name: string, patch: (meta: z.infer<typeof roleMetaSchema>) => z.infer<typeof roleMetaSchema>, actor: "user" | "agent" = "agent") {
  const current = parseRoleText(roleOverrideText(app, name) ?? roleSourceText(name)).meta;
  const o = roleOverlay(app, name);
  const wanted = patch({ ...current, skills: applyOverlay(current.skills, o.skills), tools: applyOverlay(current.tools, o.tools) });
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (same(wanted.description, current.description) && same(wanted.writes, current.writes) && same(wanted.modes, current.modes)) {
    writeOverlay(app, name, { skills: diffList(current.skills, wanted.skills), tools: diffList(current.tools, wanted.tools) });
    commitLibrary(app.libraryDir, `${actor}: adjust skills and tools of built-in role ${name}`);
    return roleState(app, name);
  }
  const text = customizeRole(app, name, actor);
  const { meta, body } = parseRoleText(text);
  const next = patch(meta);
  const out: Record<string, unknown> = { ...next };
  if (!next.skills.length) delete out.skills;
  writeFileSync(join(dir(app), `${name}.md`), `---\n${frontmatter(out)}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`);
  commitLibrary(app.libraryDir, `${actor}: update built-in role ${name}`);
  return roleState(app, name);
}

/** Frontmatter in the style of the role files: lists inline (`tools: [a, b]`). */
function frontmatter(meta: Record<string, unknown>) {
  return Object.entries(meta)
    .map(([k, v]) => (Array.isArray(v) ? `${k}: [${v.map((x) => (/^[\w.-]+$/.test(String(x)) ? String(x) : JSON.stringify(x))).join(", ")}]` : YAML.stringify({ [k]: v }).trim()))
    .join("\n");
}

/** Back to the source version: the customized copy is removed (its history stays in Git); added skills and tools stay. */
export function resetRole(app: App, name: string, actor: "user" | "agent" = "user") {
  check(name);
  rmSync(join(dir(app), `${name}.md`), { force: true });
  rmSync(join(baseDir(app), `${name}.md`), { force: true });
  commitLibrary(app.libraryDir, `${actor}: reset built-in role ${name} to the source version`);
  return roleState(app, name);
}

export type MergeResult = { state: RoleState; conflicts: number; text?: string };

/**
 * Three-way merge of the owner's copy with the new source. A clean merge is saved at once;
 * with conflicts nothing is written and the marked text is returned (an agent resolves it).
 */
export function mergeRole(app: App, name: string): MergeResult {
  const own = roleOverrideText(app, name);
  if (own === null) throw new HttpError(400, `${name} 没有自定义，直接使用源码版本`);
  const source = roleSourceText(name);
  const base = roleBaseText(app, name) ?? own;
  // The frontmatter is merged field by field, tools and skills as sets: as text its tools are one
  // long line, which conflicts whenever both sides touched it (the source adds a group, the copy has
  // a skill). Only the body is merged as text. A copy whose frontmatter no longer parses is merged whole.
  const parts = (() => {
    try {
      return { o: parseRoleText(own), b: parseRoleText(base), s: parseRoleText(source) };
    } catch {
      return null;
    }
  })();
  const head = parts ? `---\n${frontmatter(metaOut(mergeMeta(parts.o.meta, parts.b.meta, parts.s.meta)))}\n---\n` : "";
  const tmp = mkdtempSync(join(tmpdir(), "omem-role-"));
  try {
    const [o, b, s] = ["own.md", "base.md", "source.md"].map((f) => join(tmp, f));
    writeFileSync(o, parts ? parts.o.body : own);
    writeFileSync(b, parts ? parts.b.body : base);
    writeFileSync(s, parts ? parts.s.body : source);
    const r = git(tmp, ["merge-file", "-p", "-L", "自定义", "-L", "原版本", "-L", "新源码", o, b, s]);
    // merge-file exits with the number of conflicts (negative on error).
    const conflicts = (r.stdout.match(/^<{7} /gm) ?? []).length;
    if (!r.stdout.trim()) throw new HttpError(500, `合并失败：${r.stderr.trim()}`);
    const text = `${head}${r.stdout}`;
    if (conflicts) return { state: roleState(app, name), conflicts, text };
    checkEditedInstructions(parseRoleText(text).body);
    writeFileSync(join(dir(app), `${name}.md`), text);
    writeFileSync(join(baseDir(app), `${name}.md`), source);
    commitLibrary(app.libraryDir, `omem: merge source changes into built-in role ${name}`);
    // What is left may be only added skills or tools: then no copy is needed any more.
    simplifyRoleCopy(app, name);
    return { state: roleState(app, name), conflicts: 0 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

type RoleMeta = z.infer<typeof roleMetaSchema>;
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Tool entries without the names a group in the same list already brings. */
function compactTools(list: string[]) {
  const wide = list.filter((t) => t.startsWith("group:") || t.startsWith("-"));
  const covered = new Set(expandTools(wide));
  return [...new Set(list.filter((t) => t.startsWith("group:") || t.startsWith("-") || !covered.has(t)))];
}

/**
 * The frontmatter of a merge: a field the owner left alone follows the source; one they changed stays
 * theirs. Lists merge as sets: what the source has now, plus what the owner added, minus what they took out.
 */
function mergeMeta(own: RoleMeta, base: RoleMeta, source: RoleMeta): RoleMeta {
  const pick = <K extends keyof RoleMeta>(k: K) => (sameValue(own[k], base[k]) ? source[k] : own[k]);
  const list = (o: string[], b: string[], s: string[]) => {
    const d = diffList(b, o);
    return [...new Set([...s.filter((x) => !d.remove.includes(x)), ...d.add])];
  };
  return { description: pick("description"), writes: pick("writes"), modes: pick("modes"), tools: compactTools(list(own.tools, base.tools, source.tools)), skills: list(own.skills, base.skills, source.skills) };
}

function metaOut(meta: RoleMeta) {
  const out: Record<string, unknown> = { ...meta };
  if (!meta.skills.length) delete out.skills;
  return out;
}

/**
 * Give up the copy's own text and follow the source again, keeping what the owner attached: the skills
 * the copy has that the source does not, and the tools it grants beyond the source's (never one the
 * source leaves out on purpose). For a copy that was only ever meant to carry a skill and drifted
 * through merges. The copy stays in the library's Git history.
 */
export function followRoleSource(app: App, name: string, actor: "user" | "agent" = "user") {
  const own = roleOverrideText(app, check(name));
  if (own === null) return roleState(app, name);
  const a = parseRoleText(own).meta;
  const s = parseRoleText(roleSourceText(name)).meta;
  const has = new Set(expandTools(s.tools));
  const left = new Set(s.tools.filter((t) => t.startsWith("-")).map((t) => t.slice(1)));
  const o = roleOverlay(app, name);
  writeOverlay(app, name, {
    skills: { add: [...new Set([...o.skills.add, ...a.skills.filter((x) => !s.skills.includes(x))])], remove: o.skills.remove },
    tools: { add: [...new Set([...o.tools.add, ...expandTools(a.tools).filter((t) => !has.has(t) && !left.has(t))])], remove: o.tools.remove },
  });
  rmSync(join(dir(app), `${name}.md`), { force: true });
  rmSync(join(baseDir(app), `${name}.md`), { force: true });
  commitLibrary(app.libraryDir, `${actor}: built-in role ${name} follows the source again, keeping its added skills and tools`);
  return roleState(app, name);
}

/** Save an agent's resolution of a conflicted merge: the new source becomes the base. */
export function resolveRoleMerge(app: App, name: string, text: string, actor: "user" | "agent" = "agent") {
  if (/^<{7} |^>{7} /m.test(text)) throw new HttpError(400, "合并结果里还有冲突标记");
  checkEditedInstructions(parseRoleText(text).body);
  writeFileSync(join(dir(app), `${check(name)}.md`), text.endsWith("\n") ? text : `${text}\n`);
  writeFileSync(join(baseDir(app), `${name}.md`), roleSourceText(name));
  commitLibrary(app.libraryDir, `${actor}: merge source changes into built-in role ${name}`);
  simplifyRoleCopy(app, name);
  return roleState(app, name);
}

/**
 * A copy that differs from the version it was made from only in skills and tools (made by attaching a
 * skill before overlays existed) becomes an overlay, and the role follows the source again.
 */
export function simplifyRoleCopy(app: App, name: string) {
  const own = roleOverrideText(app, name);
  const base = own === null ? null : roleBaseText(app, name);
  if (own === null || base === null) return false;
  let a, b;
  try {
    a = parseRoleText(own);
    b = parseRoleText(base);
  } catch {
    return false;
  }
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  if (a.body.trim() !== b.body.trim() || !same(a.meta.description, b.meta.description) || !same(a.meta.writes, b.meta.writes) || !same(a.meta.modes, b.meta.modes)) return false;
  const o = roleOverlay(app, name);
  const merge = (d: { add: string[]; remove: string[] }, e: { add: string[]; remove: string[] }) => ({ add: [...new Set([...d.add, ...e.add])].filter((x) => !e.remove.includes(x)), remove: [...new Set([...d.remove, ...e.remove])].filter((x) => !e.add.includes(x)) });
  // Tools spelled out next to groups that already hold them (left by older merges) add nothing.
  const covered = new Set(expandTools(b.meta.tools));
  const tools = diffList(b.meta.tools, a.meta.tools);
  writeOverlay(app, name, { skills: merge(o.skills, diffList(b.meta.skills, a.meta.skills)), tools: merge(o.tools, { add: tools.add.filter((t) => !covered.has(t)), remove: tools.remove }) });
  rmSync(join(dir(app), `${name}.md`), { force: true });
  rmSync(join(baseDir(app), `${name}.md`), { force: true });
  commitLibrary(app.libraryDir, `omem: built-in role ${name} only had added skills or tools; keep them as an overlay and follow the source`);
  return true;
}
export const simplifyRoleCopies = (app: App) => roleNames.filter((n) => existsSync(join(dir(app), `${n}.md`)) && simplifyRoleCopy(app, n));

export function roleHistory(app: App, name: string) {
  return fileHistory(app.libraryDir, `_roles/${check(name)}.md`, 30);
}
