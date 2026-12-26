import { seqEvery, seqFilter } from "../../../core/seq.ts";
import { requireCategory } from "../ai/categories.ts";
import { validatePolicy } from "./ai-policy.ts";
import { guestSchema, validateGuestCommands, validateGuestSpec } from "./guest-policy.ts";
import { classPolicySchema, classSchema, specAiSchema } from "../ai/ai-policy-schema.ts";
import { toolSections } from "./instruction-sections.ts";
import { requireTemplate } from "../answer/files.ts";
import { mountedSkillsText, skillIndexText, type SkillIndexEntry, type SkillIndexGroups } from "./skill-text.ts";
import { cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { commitLibrary, fileAt, fileHistory, git } from "../../../core/git.ts";
import { isBuiltinRole } from "./builtin-roles.ts";
import { pluginSpecs, checkProfile, HiddenProfile } from "../plugin-specs.ts";
export { setPluginSpecSource } from "../plugin-specs.ts";
import { HttpError, json } from "../../../core/util.ts";
import { all } from "../../../core/db.ts";
import { categoryStatus } from "../ai/ai-keys.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { TOOL_GROUPS, unknownGroups } from "../../../agents/tool-help.ts";
import { groupOf, groupTitle, loadSkillGroups, saveSkillGroups, skillEnabled } from "../../../context/skills/skill-groups.ts";
import { BROWSER_STEPS_FILE, validateBrowserSteps } from "../../../adapters/remote/browser/browser-steps.ts";
import { reconcileSkillBrowserRules } from "../../../adapters/remote/browser/browser-skill-rules.ts";

/**
 * Profiles and skills have Git history in the library.
 *
 * - Agent specs  `library/_agents/<name>.md` — frontmatter (backend agent,
 *   model, omem tools, extra MCP servers, skills, space, working directory,
 *   when to use) plus the system prompt as the body.
 * - Skills       `library/_skills/<name>/SKILL.md` — reusable procedures in the
 *   common SKILL.md format (name + description frontmatter, Markdown body,
 *   optional extra files beside it). Agents see the index and read on demand.
 *
 * A skill an agent saves is in use at once (the owner is told and can take it back for some days,
 * agents/behavior-changes.ts). `status: draft` on a skill means switched off: by the owner, or a
 * draft from before skills took effect by themselves. A draft profile still waits for the owner.
 */

const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** `readOnly: true`: the server only reads (a search API, docs): replay arms may use it (agents/replay.ts). */
const mcpServerSchema = z.union([
  z.object({ command: z.string(), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}), readOnly: z.boolean().optional() }),
  z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).default({}), readOnly: z.boolean().optional() }),
]);
export type McpServerSpec = z.infer<typeof mcpServerSchema>;

export const agentSpecSchema = z.object({
  name: z.string().regex(NAME, "名称只能用小写字母、数字和连字符"),
  description: z.string().min(1).describe("做什么、什么时候该用它"),
  status: z.enum(["active", "draft"]).default("active"),
  /** Where the Agent page lists it: the owner's own grouping of profiles, a few words. Nothing else goes by it. */
  group: z.string().trim().max(24).optional(),
  template: z.string().trim().max(48).optional(), docTemplate: z.string().trim().max(48).optional(), // 消息模板（不填就是“问答”）、文档模板（不填不指定）的 id，../answer/files.ts
  class: classSchema.nullable().transform(v => v ?? undefined).optional(),
  ai: specAiSchema.optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  /** omem tools it may use; empty = the assistant's read tools. */
  tools: z.array(z.string()).default([]),
  guest: guestSchema.optional(),
  /** May edit files in its working directory. */
  writes: z.boolean().default(false),
  cloud: z.boolean().optional(),
  /** The owner's 完全访问: its commands run outside the backend's sandbox without approvals (codex
   * agent-full-access, Claude bypassPermissions). Only the owner sets it, on the Agent page. */
  fullAccess: z.boolean().default(false),
  space: z.string().optional(),
  /** Other spaces it may read; ["*"] = all. */
  spaces: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  skills: z.array(z.string()).default([]),
  mcp: z.record(z.string(), mcpServerSchema).default({}),
  /** MCP servers from the owner's list (settings `mcp.servers`, Agent 页 → MCP) its runs are given, by name. */
  mcpServers: z.array(z.string()).default([]),
  /** Extra project instructions in the style of AGENTS.md / CLAUDE.md. */
  instructions: z.string().optional(),
  /** Comes from this plugin (docs/v2/plugins.md); its runs read and write the plugin's records. */
  plugin: z.string().optional(),
  /** What kind of profile it is, for the host's own uses; the host never goes by a profile's name.
   * `research`: looks beyond this library (the web, other systems) — nightly replay's R3 axis. */
  traits: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)).default([]),
  /**
   * The review check this profile offers (agents/review.ts): with it, the profile is a review check
   * without an entry in the owner's `review.checks` (label, what blocks, the condition it joins on);
   * an entry the owner saves for it wins. `when` is checked as a review condition where it is used.
   */
  review: z.object({
    label: z.string().trim().min(1).max(12),
    blocks: z.enum(["blocker", "major", "minor"]).default("major"),
    when: z.unknown().optional(),
    guide: z.string().trim().max(2000).optional(),
  }).optional(),
}).superRefine(validateGuestSpec);
export type AgentSpec = z.infer<typeof agentSpecSchema> & { prompt: string; updatedBy?: string };

export const DEFAULT_SPEC_TOOLS = ["list_spaces", "search", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "list_pages", "read_page", "recall", "list_items", "list_conversations", "read_conversation", "list_skills", "read_skill"];

const agentsDir = (app: App) => join(app.libraryDir, "_agents");
const skillsDir = (app: App) => join(app.libraryDir, "_skills");

export function splitFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  return m ? { meta: (YAML.parse(m[1]) ?? {}) as Record<string, unknown>, body: raw.slice(m[0].length).trim() } : { meta: {}, body: raw.trim() };
}

function checkName(name: string) {
  if (!NAME.test(name)) throw new HttpError(400, `名称不合法：${name}（小写字母、数字、连字符）`);
  return name;
}
/** A new spec may not take a built-in role's name: memories and skills of a profile are keyed by name. */
function checkSpecName(name: string) {
  checkName(name);
  if (isBuiltinRole(name)) throw new HttpError(400, `${name} 是内置角色的名字，换一个；要调整内置角色，在 Agent 页打开它自定义`);
  return name;
}
export function listAgentSpecs(app: App, opts: { includeDrafts?: boolean } = {}): AgentSpec[] {
  const dir = agentsDir(app);
  const out: AgentSpec[] = [];
  const own = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : [];
  for (const spec of pluginSpecs?.list(app) ?? []) if (!own.includes(`${spec.name}.md`)) out.push(spec);
  for (const f of own) {
    try {
      const spec = readAgentSpec(app, f.slice(0, -3));
      if (spec.status === "active" || opts.includeDrafts) out.push(spec);
    } catch (e) {
      if (e instanceof HiddenProfile) continue;
      console.warn(`[omem] 跳过无法解析的 Agent 档案 ${f}：${(e as Error).message}`);
    }
  }
  return out;
}

export function findAgentSpec(app: App, name: string): AgentSpec | null {
  if (!NAME.test(name)) return null;
  try { return existsSync(join(agentsDir(app), name + ".md")) ? readAgentSpec(app, name) : pluginSpecs?.find(app, name) ?? null; }
  catch (e) { if (e instanceof HiddenProfile) return null; throw e; }
}

export function readAgentSpec(app: App, name: string): AgentSpec {
  const file = join(agentsDir(app), `${checkName(name)}.md`);
  if (!existsSync(file)) {
    const fromPlugin = pluginSpecs?.find(app, name);
    if (fromPlugin) return fromPlugin;
    throw new HttpError(404, `没有名为 ${name} 的 Agent 档案`);
  }
  const { meta, body } = splitFrontmatter(readFileSync(file, "utf8"));
  checkProfile(app, name, meta.plugin);
  const parsed = agentSpecSchema.parse({ ...meta, name });
  for (const text of [body, parsed.instructions]) {
    if (text?.includes("<!-- when:")) toolSections(text, new Set());
  }
  return { ...parsed, prompt: body };
}

export function requireGuestSpec(app: App, name: string) {
  const spec = readAgentSpec(app, name);
  if (!spec.guest || spec.status !== "active") throw new HttpError(400, `访客档案 ${name} 需要启用并写明 guest 段`);
  return { ...spec, guest: spec.guest };
}

// Protect the existing file even if the replacement drops the plugin key.
function checkProfileWrite(app: App, name: string, plugin?: unknown) {
  const file = join(agentsDir(app), name + ".md");
  if (existsSync(file)) checkProfile(app, name, splitFrontmatter(readFileSync(file, "utf8")).meta.plugin, true);
  checkProfile(app, name, plugin, true);
}
export function saveAgentSpec(app: App, input: Omit<Partial<z.input<typeof agentSpecSchema>>, "guest"> & { name: string; prompt?: string; guest?: z.input<typeof guestSchema> | null }, actor: "user" | "agent" = "agent") {
  checkSpecName(input.name);
  checkProfileWrite(app, input.name, input.plugin);
  const prev = findAgentSpec(app, input.name);
  const { prompt, ...rest } = input;
  const merged = agentSpecSchema.parse({ ...(prev ?? {}), ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)), ...(rest.guest === null ? { guest: undefined } : {}) }); // `guest: null` takes the guest block off
  if (merged.class) requireCategory(app.config.agents.policy, merged.class);
  validateGuestCommands(merged.guest);
  for (const field of ["template", "docTemplate"] as const) requireTemplate(app, merged[field], field, prev?.[field]);
  // `group:<id>` is expanded when the profile runs (tool-help.ts expandTools): a group that does not exist would silently give nothing.
  for (const ai of [merged.ai, merged.guest?.lookup?.ai]) if (ai) {
    const classId = merged.class ?? "agents";
    validatePolicy(app, { deny: [], classes: { [classId]: classPolicySchema.parse(ai) } });
  }
  const noGroup = unknownGroups(merged.tools);
  if (noGroup.length) throw new HttpError(400, `没有这些工具分组：${noGroup.join("、")}；可用 ${TOOL_GROUPS.map((g) => `group:${g.id}`).join("、")}`);
  // An agent editing a profile (save_agent) keeps whatever the owner chose.
  if (actor !== "user") merged.fullAccess = prev?.fullAccess ?? false;
  const body = (prompt ?? prev?.prompt ?? "").trim();
  if (!body) throw new HttpError(400, "需要写 system prompt（正文）");
  // The spec is identity only. Agents used to dump a whole investigation into the prompt.
  // Skills (reusable procedure) and scope=agent memories (preferences/experience) are the
  // right place; catch the obvious case and redirect rather than silently bloating the spec.
  if (actor === "agent" && body.length > 4000) {
    throw new HttpError(
      422,
      "档案正文只写稳定的职责和工作原则（建议几百字以内）。可复用的步骤请用 save_skill，偏好、风格和这次的结论用 remember（scope=agent）；确需保留长篇身份说明时，请本人在网页里直接编辑。",
    );
  }
  const meta: Record<string, unknown> = { ...merged };
  delete meta.name;
  // An emptied field (the page clears the model, say) is removed rather than kept as "".
  for (const [k, v] of Object.entries(meta)) if (v === undefined || v === "" || (Array.isArray(v) && !v.length) || (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length)) delete meta[k];
  if (meta.status === "active") delete meta.status;
  if (meta.writes === false) delete meta.writes;
  if (meta.fullAccess === false) delete meta.fullAccess;
  mkdirSync(agentsDir(app), { recursive: true });
  writeFileSync(join(agentsDir(app), `${input.name}.md`), `---\n${YAML.stringify(meta).trim()}\n---\n\n${body}\n`);
  commitLibrary(app.libraryDir, `${actor}: ${prev ? "update" : "create"} agent ${input.name}${merged.status === "draft" ? " (draft)" : ""}`);
  return readAgentSpec(app, input.name);
}

export function deleteAgentSpec(app: App, name: string, actor: "user" | "agent" = "user") {
  const file = join(agentsDir(app), `${checkName(name)}.md`);
  if (!existsSync(file) && pluginSpecs?.find(app, name)) throw new HttpError(400, `${name} 是插件自带的档案，不能删除；自定义过的删掉后会回到插件的版本`);
  if (!existsSync(file)) throw new HttpError(404, `没有名为 ${name} 的 Agent 档案`);
  checkProfileWrite(app, name);
  rmSync(file);
  commitLibrary(app.libraryDir, `${actor}: delete agent ${name}`);
}

export function agentSpecHistory(app: App, name: string) {
  return fileHistory(app.libraryDir, `_agents/${checkName(name)}.md`, 30);
}

// ---- skills ---------------------------------------------------------------

/** `requires`: models the skill needs (`ai:image`, `ai:voice`, `ai:decision`); agents are told about it only once they are configured. */
export type Skill = { name: string; description: string; status: "active" | "draft"; body: string; dir: string; files: string[]; requires: string[] };

/** Whether what a skill needs is there (settings → AI). */
export async function skillUsable(app: App, s: Pick<Skill, "requires">) {
  return seqEvery(s.requires, async (r) => {
    const m = /^ai:(image|voice|decision)$/.exec(r);
    return !m || (await categoryStatus(app.config, m[1] as "image" | "voice" | "decision", app.home)).ready;
  });
}

/**
 * Every run lists the skills (the index, the space's skills, suggestions), and reading and parsing
 * each SKILL.md on every run kept the main thread busy for seconds at a time. So what was read is
 * kept, each skill with the stat (inode, size, mtime) of its SKILL.md and of every folder in it, the
 * folder of skills with its own: a stat that no longer matches means read again. Writers in omem
 * call forgetSkillCache; a change made outside (an edit in the folder, a git pull) shows at the next
 * read by its stat. Something read within FRESH_MS of its mtime is not kept, as an edit in the same
 * clock tick would leave the stat unchanged.
 */
type SkillEntry = { skill: Skill; stamps: [string, string][] };
const skillCache = new Map<string, SkillEntry>();
const skillDirCache = new Map<string, { stamp: string; names: string[] }>();
const FRESH_MS = 2000;
/** The library holds tens of skills; a test process makes many libraries. Past this the cache starts over. */
const SKILL_CACHE_MAX = 2000;

function stampOf(path: string): string | null {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
}
const settled = (stamps: [string, string][]) => stamps.every(([, s]) => Date.now() - Number(s.slice(s.lastIndexOf(":") + 1)) >= FRESH_MS);

/** After omem wrote into the skills folder: everything is read again. */
export function forgetSkillCache() {
  skillCache.clear();
  skillDirCache.clear();
}

/** The folder names under `_skills`, sorted, kept while the folder's stat stays the same. */
function skillDirNames(dir: string): string[] {
  const stamp = stampOf(dir);
  if (!stamp) return [];
  const hit = skillDirCache.get(dir);
  if (hit?.stamp === stamp) return hit.names;
  const names = readdirSync(dir).sort();
  if (skillDirCache.size >= SKILL_CACHE_MAX) skillDirCache.clear();
  if (settled([[dir, stamp]])) skillDirCache.set(dir, { stamp, names });
  return names;
}

export function listSkills(app: App, opts: { includeDrafts?: boolean; exclude?: ReadonlySet<string> } = {}): Skill[] {
  const out: Skill[] = [];
  // A folder without SKILL.md (or with a name no skill can have) is not a skill: readSkill throws and it is skipped.
  for (const name of skillDirNames(skillsDir(app))) {
    if (opts.exclude?.has(name)) continue;
    try {
      const s = readSkill(app, name);
      if (s.status === "active" || opts.includeDrafts) out.push(s);
    } catch {}
  }
  return out;
}

export function findSkill(app: App, name: string) {
  return existsSync(join(skillsDir(app), name, "SKILL.md")) ? readSkill(app, name) : null;
}

export function readSkill(app: App, name: string): Skill {
  const dir = join(skillsDir(app), checkName(name));
  const file = skillPath(app, name, "SKILL.md");
  const copy = (s: Skill): Skill => ({ ...s, requires: [...s.requires], files: [...s.files] });
  const hit = skillCache.get(file);
  if (hit && hit.stamps.every(([p, s]) => stampOf(p) === s)) return copy(hit.skill);
  // Stat before reading: a change in between is read now and seen as a change at the next read.
  const fileStamp = stampOf(file);
  if (!fileStamp) throw new HttpError(404, `没有名为 ${name} 的技能`);
  const stamps: [string, string][] = [[file, fileStamp]];
  const { meta, body } = splitFrontmatter(readFileSync(file, "utf8"));
  const skill: Skill = {
    name,
    description: String(meta.description ?? ""),
    status: meta.status === "draft" ? "draft" : "active",
    requires: Array.isArray(meta.requires) ? meta.requires.map(String) : typeof meta.requires === "string" ? [meta.requires] : [],
    body,
    dir,
    files: walkSkill(app, name, stamps).filter((f) => f.type === "file" && f.path !== "SKILL.md").map((f) => f.path),
  };
  if (skillCache.size >= SKILL_CACHE_MAX) skillCache.clear();
  if (settled(stamps)) skillCache.set(file, { skill, stamps });
  else skillCache.delete(file);
  return copy(skill);
}

/** Paths are relative to one skill; never follow links out of the library. */
function skillPath(app: App, name: string, path: string) {
  checkName(name);
  if (!path || path.length > 1000 || /[\\:\x00-\x1f]/.test(path) || path.split("/").some((p) => !p || p === "." || p === ".." || p === ".git"))
    throw new HttpError(400, "文件路径必须是技能内的相对路径");
  let file = app.libraryDir;
  for (const part of ["_skills", name, ...path.split("/")]) {
    file = join(file, part);
    try { if (lstatSync(file).isSymbolicLink()) throw new HttpError(400, "不支持编辑符号链接"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  return file;
}

export function listSkillFiles(app: App, name: string): { path: string; type: "file" | "directory" }[] {
  const root = skillPath(app, name, "SKILL.md");
  if (!existsSync(root)) throw new HttpError(404, "技能不存在");
  return walkSkill(app, name);
}

/** The files and folders of a skill; `stamps` collects each folder's stat, taken before it is listed. */
function walkSkill(app: App, name: string, stamps?: [string, string][]): { path: string; type: "file" | "directory" }[] {
  const result: { path: string; type: "file" | "directory" }[] = [];
  function walk(rel: string) {
    const dir = join(skillsDir(app), name, rel);
    if (stamps) stamps.push([dir, stampOf(dir) ?? ""]);
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => Number(b.name === "SKILL.md") - Number(a.name === "SKILL.md") || Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || entry.name === ".git") continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { result.push({ path, type: "directory" }); walk(path); }
      else if (entry.isFile()) result.push({ path, type: "file" });
    }
  }
  walk("");
  return result;
}

const MAX_SKILL_FILE = 2 * 1024 * 1024;
export function readSkillFile(app: App, name: string, path: string) {
  const file = skillPath(app, name, path);
  if (!existsSync(file)) throw new HttpError(404, "文件不存在");
  const st = statSync(file);
  if (!st.isFile() || st.size > MAX_SKILL_FILE) throw new HttpError(400, "只支持编辑不超过 2 MB 的文本文件");
  const data = readFileSync(file);
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { throw new HttpError(400, "只支持 UTF-8 文本文件"); }
  if (raw.includes("\0")) throw new HttpError(400, "二进制文件不能在文本编辑器中打开");
  return raw;
}

export async function saveSkillFile(app: App, name: string, path: string, raw: string, create = false) {
  const file = skillPath(app, name, path);
  if (Buffer.byteLength(raw) > MAX_SKILL_FILE || raw.includes("\0")) throw new HttpError(400, "只支持不超过 2 MB 的文本");
  if (create && existsSync(file)) throw new HttpError(409, "文件已存在");
  if (path === BROWSER_STEPS_FILE) validateBrowserSteps(raw);
  if (!create && !existsSync(file)) throw new HttpError(404, "文件不存在");
  if (existsSync(file)) readSkillFile(app, name, path);
  if (path === "SKILL.md") return saveRaw(app, "skill", name, raw);
  readSkill(app, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, raw);
  forgetSkillCache();
  commitLibrary(app.libraryDir, `user: edit skill ${name}/${path}`);
  if (path === BROWSER_STEPS_FILE) await reconcileSkillBrowserRules(app, name, validateBrowserSteps(raw));
}

export async function deleteSkillFile(app: App, name: string, path: string) {
  const file = skillPath(app, name, path);
  if (path === "SKILL.md") throw new HttpError(400, "SKILL.md 是技能入口，不能单独删除");
  readSkillFile(app, name, path);
  rmSync(file);
  forgetSkillCache();
  commitLibrary(app.libraryDir, `user: delete skill ${name}/${path}`);
  if (path === BROWSER_STEPS_FILE) await reconcileSkillBrowserRules(app, name);
}

/** `adopted`: the proposal the owner (or a replay for them) took this text from. The commit says so: adopting a text is not writing it (skillWriter). */
export async function saveSkill(app: App, input: { name: string; description: string; body: string; status?: "active" | "draft"; files?: Record<string, string>; runId?: string | null; adopted?: string }, actor: "user" | "agent" = "agent") {
  checkName(input.name);
  if (!input.description.trim()) throw new HttpError(400, "技能需要一句描述：做什么、什么时候用");
  if (!input.body.trim()) throw new HttpError(400, "技能正文不能为空");
  if (input.files?.[BROWSER_STEPS_FILE] !== undefined) validateBrowserSteps(input.files[BROWSER_STEPS_FILE]);
  const prev = findSkill(app, input.name);
  const dir = join(skillsDir(app), input.name);
  skillPath(app, input.name, "SKILL.md");
  for (const rel of Object.keys(input.files ?? {})) { skillPath(app, input.name, rel); if (rel === "SKILL.md") throw new HttpError(400, "附属文件不能覆盖 SKILL.md"); }
  mkdirSync(dir, { recursive: true });
  // What this call does not set stays as it was (`requires`, fields an agent's own skill came with): a rewrite of the text is not a reset of the rest.
  let kept: Record<string, unknown> = {};
  if (prev) try { kept = { ...splitFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8")).meta }; } catch { /* unreadable front matter: written anew */ }
  delete kept.name; delete kept.description; delete kept.status;
  // In use again: the owner's “不要试用” went with the draft it was said about (as in setSkillStatus).
  if (input.status !== "draft") delete kept.tryout;
  const meta: Record<string, unknown> = { name: input.name, description: input.description.trim(), ...(input.status === "draft" ? { status: "draft" } : {}), ...kept };
  writeFileSync(join(dir, "SKILL.md"), `---\n${YAML.stringify(meta).trim()}\n---\n\n${input.body.trim()}\n`);
  for (const [rel, content] of Object.entries(input.files ?? {})) {
    if (rel.includes("..") || rel.startsWith("/") || rel === "SKILL.md") throw new HttpError(400, `文件名不合法：${rel}`);
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  forgetSkillCache();
  commitLibrary(app.libraryDir, input.adopted ? `${actor}: ${ADOPT}${input.adopted} for skill ${input.name}` : `${actor}: ${prev ? "update" : "create"} skill ${input.name}${input.status === "draft" ? " (draft)" : ""}`);
  if (input.files?.[BROWSER_STEPS_FILE] !== undefined) await reconcileSkillBrowserRules(app, input.name, validateBrowserSteps(input.files[BROWSER_STEPS_FILE]), input.runId);
  return readSkill(app, input.name);
}

/**
 * Turn a skill on or off: a draft is in no agent's list. The rest of its frontmatter and its files
 * stay as they are. Turned off by the owner it is marked `tryout: false`: the nightly replay does
 * not try it out (and so cannot turn it back on) until the owner enables it again.
 */
export function setSkillStatus(app: App, name: string, status: "active" | "draft", actor: "user" | "agent" = "user") {
  const s = readSkill(app, name);
  const { meta } = splitFrontmatter(readRaw(app, "skill", name));
  delete meta.status;
  delete meta.tryout;
  if (status === "draft") {
    meta.status = "draft";
    if (actor === "user") meta.tryout = false;
  }
  writeFileSync(join(skillsDir(app), name, "SKILL.md"), ["---", YAML.stringify(meta).trim(), "---", "", s.body.trim(), ""].join("\n"));
  forgetSkillCache();
  commitLibrary(app.libraryDir, `${actor}: turn skill ${name} ${status === "draft" ? "off" : "on"}`);
  return readSkill(app, name);
}
/** A draft the owner turned off themselves (setSkillStatus): not a candidate for trying out. */
export const skillHeld = (app: App, name: string) => splitFrontmatter(readRaw(app, "skill", name)).meta.tryout === false;

const ADOPT = "adopt proposal ";
/**
 * Who wrote the text of a skill as it is now. `owner`: SKILL.md differs from the last commit (edited
 * in the folder), or the commit that wrote this text was the owner's own edit (the library's commits
 * say who: `user: …`, `agent: …`, `omem: …`). `agent`: an agent wrote it, also when the owner then
 * adopted it from a proposal: adopting is agreeing to a text, not writing one. `seed`: omem put it
 * there (a built-in or a plugin's skill). Switching it on or off is not writing it, and taking an
 * agent's change back restores an earlier text: both are looked through to the commit that wrote
 * what is there. No history, or a commit that does not say: `unknown`.
 */
export async function skillWriter(app: App, name: string): Promise<"owner" | "agent" | "seed" | "unknown"> {
  const rel = `_skills/${checkName(name)}/SKILL.md`;
  const file = join(skillsDir(app), name, "SKILL.md");
  if (!existsSync(file) || !existsSync(join(app.libraryDir, ".git"))) return "unknown";
  const history = fileHistory(app.libraryDir, rel, 20);
  if (!history.length) return "unknown";
  const body = (raw: string | null) => { try { return raw === null ? null : splitFrontmatter(raw).body.trim(); } catch { return raw; } };
  const now = readFileSync(file, "utf8");
  if (fileAt(app.libraryDir, history[0].hash, rel) !== now) return "owner";
  const same = (c: { hash: string }) => body(fileAt(app.libraryDir, c.hash, rel)) === body(now);
  let i = 0;
  for (;;) {
    // The oldest commit, going back, that still has this text: the one that wrote it.
    while (i + 1 < history.length && same(history[i + 1])) i++;
    if (!history[i].message.startsWith("user: undo agent change ")) break;
    // It put an earlier text back: whose that was is at the commit that last had it.
    const earlier = history.findIndex((c, k) => k > i && same(c));
    if (earlier < 0) return "unknown";
    i = earlier;
  }
  const message = history[i].message;
  if (message.startsWith("agent: ")) return "agent";
  if (message.startsWith("omem: ")) return "seed";
  if (!/^user: (?!turn skill )/.test(message)) return "unknown";
  if (message.startsWith(`user: ${ADOPT}`)) return "agent";
  // Adopted before the commit said so: the text is the one of a proposal that was taken.
  const text = body(now);
  const adopted = (await all<{ body: string }>(app.db, "select body from profile_proposals where kind = 'skill' and status = 'applied' and json_extract(body, '$.name') = ?", name))
    .some((p) => String(json<{ body?: string }>(p.body, {}).body ?? "").trim() === text);
  return adopted ? "agent" : "owner";
}
/** The text there is the owner's own hand (skillWriter): an agent's whole new text does not replace it by itself. */
export const skillEditedByOwner = async (app: App, name: string) => await skillWriter(app, name) === "owner";

export async function deleteSkill(app: App, name: string, actor: "user" | "agent" = "user") {
  const dir = join(skillsDir(app), checkName(name));
  skillPath(app, name, "SKILL.md");
  if (!existsSync(dir)) throw new HttpError(404, `没有名为 ${name} 的技能`);
  rmSync(dir, { recursive: true, force: true });
  forgetSkillCache();
  await reconcileSkillBrowserRules(app, name);
  // A skill taken over from an agent's folder keeps its entry, switched off: installed there again,
  // it comes back off rather than on (agent-skills.ts).
  const groups = loadSkillGroups(app);
  if (groups.skills[name]) {
    if (groups.skills[name].origin) groups.skills[name] = { ...groups.skills[name], enabled: false, hash: undefined };
    else delete groups.skills[name];
    saveSkillGroups(app, groups);
  }
  commitLibrary(app.libraryDir, `${actor}: delete skill ${name}`);
}

/**
 * Skills mounted on a space (its settings' `skills`): how this business or repository does things
 * (its test and requirement conventions, its scripts), kept in the data folder rather than the
 * repository. Runs in the space, and coding runs that touch the repository, get them first; other
 * runs are not offered them.
 */
export function spaceSkillNames(settings: Record<string, unknown> | undefined): string[] {
  const v = settings?.skills;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

/** A mounted skill is visible in any of its spaces and to profiles that explicitly name it. */
export async function skillsOutsideScope(app: App, profileSkills: string[] | undefined, readable: string[] | null): Promise<Set<string>> {
  const outside = new Set<string>();
  if (!readable) return outside;
  const allowed = new Set(profileSkills), spaces = new Set(readable);
  const rows = await all<{ id: string; settings: string }>(app.db, "select id, settings from spaces where instr(settings, '\"skills\"') > 0");
  for (const row of rows) {
    const names = spaces.has(row.id) ? allowed : outside;
    for (const name of spaceSkillNames(json(row.settings, {}))) names.add(name);
  }
  for (const name of allowed) outside.delete(name);
  return outside;
}

/**
 * The skills a run is told about. `names`: its own (a profile's or a role's regular skills), each
 * with its description; the rest only by name, so a specialist does not carry every runbook's
 * summary. Without `names` (the main assistant, which hands work out) every skill is described. `mounted`: the skills of the run's spaces, which go in their own
 * section (spaceSkillsText) and so are left out here; skills mounted on other spaces are left out too.
 * `compact`: the run is handed the descriptions of the skills close to each message or task
 * (skill-suggest.ts), so the groups are named in one line instead of described one by one.
 */
export async function skillIndex(app: App, names?: string[], mounted: string[] = [], outside?: ReadonlySet<string>, compact = false) {
  const { entries, groups } = await skillIndexEntries(app, mounted, outside ?? await skillsOutsideScope(app, names, []));
  return skillIndexText(entries, groups, names, compact);
}

/** The directory's entries and the titles of their groups, before formatting (skillIndex; the run entry hands them to skills.index). */
export async function skillIndexEntries(app: App, mounted: readonly string[], outside: ReadonlySet<string>, only?: readonly string[]): Promise<{ entries: SkillIndexEntry[]; groups: SkillIndexGroups }> {
  const groups = loadSkillGroups(app, outside);
  const list = await seqFilter(listSkills(app, { exclude: outside }), async (s) => (!only || only.includes(s.name)) && await skillUsable(app, s) && skillEnabled(groups, s.name) && !mounted.includes(s.name));
  const entries = list.map((s) => ({ name: s.name, description: s.description, group: groupOf(groups, s.name) }));
  return { entries, groups: Object.fromEntries(entries.filter(s => s.group).map(s => [s.group!, { title: groupTitle(groups, s.group!), description: groups.groups[s.group!]?.description?.trim() || "" }])) };
}

/** The skills mounted on these spaces, each with the spaces it is for. */
export async function spaceSkillsText(app: App, spaces: { id: string; name: string; settings: Record<string, unknown> }[]): Promise<{ text: string; names: string[] }> {
  const skills = await mountedSkills(app, spaces);
  return { text: mountedSkillsText(skills), names: skills.map((s) => s.name) };
}

/** The mounted skills before formatting (spaceSkillsText; the run entry hands them to skills.mounted). */
export async function mountedSkills(app: App, spaces: readonly { name: string; settings: Record<string, unknown> }[]) {
  const by = new Map<string, string[]>();
  for (const sp of spaces) for (const n of spaceSkillNames(sp.settings)) by.set(n, [...(by.get(n) ?? []), sp.name]);
  const groups = loadSkillGroups(app);
  return (await seqFilter(listSkills(app), async (s) => by.has(s.name) && await skillUsable(app, s) && skillEnabled(groups, s.name)))
    .map(s => ({ name: s.name, description: s.description, spaces: by.get(s.name)! }));
}

export function agentIndex(app: App, entries: readonly Pick<AgentSpec, "name" | "description">[] = listAgentSpecs(app)) {
  return entries
    .map((a) => `- ${a.name}：${a.description}`)
    .join("\n");
}

// ---- raw files (web editor) ---------------------------------------------------

export function readRaw(app: App, kind: "agent" | "skill", name: string) {
  const file = kind === "agent" ? join(agentsDir(app), `${checkName(name)}.md`) : skillPath(app, name, "SKILL.md");
  // A plugin's own spec, not customized yet: saving the edited text makes the library copy.
  if (!existsSync(file) && kind === "agent") {
    const raw = pluginSpecs?.raw(name);
    if (raw) return raw;
  }
  if (!existsSync(file)) throw new HttpError(404, `不存在：${name}`);
  const raw = readFileSync(file, "utf8");
  if (kind === "agent") checkProfile(app, name, splitFrontmatter(raw).meta.plugin);
  return raw;
}
/** Save an edited file after checking it parses; invalid content is rejected, not written. */
export function saveRaw(app: App, kind: "agent" | "skill", name: string, raw: string) {
  if (kind === "agent") checkSpecName(name);
  else skillPath(app, name, "SKILL.md");
  const { meta, body } = splitFrontmatter(raw);
  if (kind === "agent") {
    checkProfileWrite(app, name, meta.plugin);
    const spec = agentSpecSchema.parse({ ...meta, name });
    if (spec.class) requireCategory(app.config.agents.policy, spec.class);
    validateGuestCommands(spec.guest);
    for (const field of ["template", "docTemplate"] as const) requireTemplate(app, meta[field] as string | undefined, field, findAgentSpec(app, name)?.[field]);
    if (!body) throw new HttpError(400, "需要写 system prompt（正文）");
    mkdirSync(agentsDir(app), { recursive: true });
    writeFileSync(join(agentsDir(app), `${name}.md`), raw.endsWith("\n") ? raw : raw + "\n");
    commitLibrary(app.libraryDir, `user: edit agent ${name}`);
    return readAgentSpec(app, name);
  }
  if (!String(meta.description ?? "").trim()) throw new HttpError(400, "技能需要 description");
  mkdirSync(join(skillsDir(app), name), { recursive: true });
  writeFileSync(join(skillsDir(app), name, "SKILL.md"), raw.endsWith("\n") ? raw : raw + "\n");
  forgetSkillCache();
  commitLibrary(app.libraryDir, `user: edit skill ${name}`);
  return readSkill(app, name);
}

/**
 * Skills that ship with omem (skills/library/<name>/ in the package, SKILL.md plus any
 * references/ or scripts/ files) are copied into the library the first time; afterwards they follow
 * omem's newer versions file by file: a file still as omem shipped it (any version) is replaced, a
 * file the owner or an agent changed stays theirs (the skill page says so, and offers the new one).
 * The check is per skill name, so a skill added by a newer omem reaches an existing install at its
 * next start; a file deleted from the library copy is not put back. With the skills module off nothing is
 * seeded; the first start with it on again catches up.
 */
export function seedBuiltinSkills(app: App, packageRoot: string) {
  const dir = join(packageRoot, "skills", "library");
  if (!moduleEnabled("skills") || !existsSync(dir)) return [];
  const added: string[] = [];
  const updated: string[] = [];
  const partly: string[] = [], partlyPaths: string[] = [], merged: string[] = [];
  const seeded = (c: string) => /^omem: (add|update) built-in skills /.test(c);
  for (const name of readdirSync(dir)) {
    const src = join(dir, name, "SKILL.md");
    if (!existsSync(src)) continue;
    const mine = join(skillsDir(app), name);
    if (!existsSync(join(mine, "SKILL.md"))) {
      cpSync(join(dir, name), mine, { recursive: true, force: false });
      added.push(name);
      continue;
    }
    const versions = packagedVersions(packageRoot, name);
    if (canUpdateSeededSkill(app, name, join(dir, name), seeded, versions)) {
      cpSync(join(dir, name), mine, { recursive: true, force: true });
      updated.push(name);
      continue;
    }
    // Someone changed part of it: the files nobody changed still follow omem.
    const files = changedBuiltinFiles(join(dir, name), mine).filter((f) => existsSync(join(mine, f))
      ? omemsFile(app, name, f, seeded, versions)
      : !fileHistory(app.libraryDir, `_skills/${name}/${f}`, 1).length);
    for (const f of files) {
      mkdirSync(dirname(join(mine, f)), { recursive: true });
      copyFileSync(join(dir, name, f), join(mine, f));
    }
    if (files.length) partly.push(`${name}（${files.join("、")}）`);
    partlyPaths.push(...files.map((f) => `_skills/${name}/${f.replace(/\\/g, "/")}`));
    // The changed ones: omem's new text merged in around the changes, when the two do not overlap.
    const mergedFiles = changedBuiltinFiles(join(dir, name), mine).filter((f) => !files.includes(f) && existsSync(join(mine, f))
      && mergeBuiltinFile(app, packageRoot, name, f, seeded, versions));
    if (mergedFiles.length) merged.push(`${name}（${mergedFiles.join("、")}）`);
    partlyPaths.push(...mergedFiles.map((f) => `_skills/${name}/${f.replace(/\\/g, "/")}`));
  }
  if (added.length || updated.length || partly.length || merged.length) forgetSkillCache();
  // Only what was written here: an edit lying uncommitted in the library must not pass for omem's.
  if (added.length) commitLibrary(app.libraryDir, `omem: add built-in skills ${added.join(", ")}`, added.map((n) => `_skills/${n}`));
  // Merged files are not omem's text (the message says merge, not update): they stay marked as changed and keep being merged.
  if (updated.length || partly.length || merged.length) commitLibrary(app.libraryDir,
    [updated.length || partly.length ? `omem: update built-in skills ${[...updated, ...partly].join(", ")}` : "", merged.length ? `omem: merge built-in skills ${merged.join(", ")}` : ""].filter(Boolean).join("; "),
    [...updated.map((n) => `_skills/${n}`), ...partlyPaths]);
  return [...added, ...updated, ...partly, ...merged];
}

const filesUnder = (dir: string, base = ""): string[] =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(dir, join(base, e.name)) : [join(base, e.name)]));

/** The packaged files of a built-in skill that the library copy does not have as they are. */
function changedBuiltinFiles(pkg: string, mine: string) {
  return filesUnder(pkg).filter((f) => !existsSync(join(mine, f)) || !readFileSync(join(pkg, f)).equals(readFileSync(join(mine, f))));
}

/** The packaged version of a built-in skill differs from the library copy. */
function builtinChanged(pkg: string, mine: string) {
  return changedBuiltinFiles(pkg, mine).length > 0;
}

const blobHash = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * Every version each file of a built-in skill has had in omem's own repository, when omem runs from a
 * git checkout (an npm install has no history: only what this install seeded counts). A library file
 * equal to one of them was copied from omem, whoever made the copy.
 */
const versionCache = new Map<string, Map<string, Set<string>> | null>();
function packagedVersions(packageRoot: string, name: string) {
  const key = packageRoot + "\n" + name;
  if (versionCache.has(key)) return versionCache.get(key)!;
  let out: Map<string, Set<string>> | null = null;
  if (existsSync(join(packageRoot, ".git"))) {
    const prefix = `skills/library/${name}/`;
    const r = git(packageRoot, ["log", "--format=", "--raw", "--no-abbrev", "--no-renames", "--", prefix]);
    if (r.ok) {
      out = new Map();
      for (const line of r.stdout.split("\n")) {
        const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) \w+\t(.+)$/.exec(line);
        if (!m || /^0+$/.test(m[1]) || !m[2].startsWith(prefix)) continue;
        const rel = m[2].slice(prefix.length);
        if (!out.has(rel)) out.set(rel, new Set());
        out.get(rel)!.add(m[1]);
      }
    }
  }
  versionCache.set(key, out);
  return out;
}

/** How many lines two texts do not share, in order (the size of a line diff). */
function lineDistance(a: string, b: string) {
  const x = a.split("\n"), y = b.split("\n");
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const row = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) row[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    prev = row;
  }
  return x.length + y.length - 2 * prev[y.length];
}

/**
 * A text-file of a built-in skill that someone changed: merge omem's new version in around the change
 * (`git merge-file`). The base is the omem version the copy is closest to — the version the change was
 * made on — from omem's repository history, or what this install seeded. Overlapping changes: left alone.
 */
function mergeBuiltinFile(app: App, packageRoot: string, name: string, f: string, seededBy: (message: string) => boolean, versions?: Map<string, Set<string>> | null) {
  const rel = f.replace(/\\/g, "/"), file = join(skillsDir(app), name, f);
  const next = readFileSync(join(packageRoot, "skills", "library", name, f));
  const now = readFileSync(file);
  if (next.includes(0) || now.includes(0)) return false;
  const mine = now.toString("utf8");
  const bases = [...(versions?.get(rel) ?? [])].map((h) => git(packageRoot, ["cat-file", "blob", h])).filter((r) => r.ok).map((r) => r.stdout);
  for (const c of fileHistory(app.libraryDir, `_skills/${name}/${rel}`)) if (seededBy(c.message)) { const t = fileAt(app.libraryDir, c.hash, `_skills/${name}/${rel}`); if (t !== null) bases.push(t); }
  if (!bases.length) return false;
  const base = bases.map((t) => ({ t, d: lineDistance(t, mine) })).sort((a, b) => a.d - b.d)[0].t;
  const tmp = mkdtempSync(join(tmpdir(), "omem-skill-merge-"));
  try {
    writeFileSync(join(tmp, "mine"), mine); writeFileSync(join(tmp, "base"), base); writeFileSync(join(tmp, "next"), next);
    const r = git(tmp, ["merge-file", "-p", "mine", "base", "next"]);
    if (!r.ok || r.stdout === mine) return false;
    writeFileSync(file, r.stdout);
    return true;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** A library file of a built-in skill is still omem's: as omem last seeded it, or equal to a version omem shipped. */
function omemsFile(app: App, name: string, f: string, seededBy: (message: string) => boolean, versions?: Map<string, Set<string>> | null) {
  const bytes = readFileSync(join(skillsDir(app), name, f));
  if (versions?.get(f.replace(/\\/g, "/"))?.has(blobHash(bytes))) return true;
  const rel = `_skills/${name}/${f.replace(/\\/g, "/")}`;
  const seeded = fileHistory(app.libraryDir, rel).find(c => seededBy(c.message));
  return !!seeded && fileAt(app.libraryDir, seeded.hash, rel) === bytes.toString("utf8");
}

/**
 * The library copy of a built-in skill is still what omem put there: every file in it equals its
 * content at the latest commit omem made of it (seeding or an earlier update), or a version omem
 * shipped (`versions`). A copy the owner or an agent edited stays theirs and is never replaced whole.
 */
export function canUpdateSeededSkill(app: App, name: string, pkg: string, seededBy: (message: string) => boolean, versions?: Map<string, Set<string>> | null) {
  const mine = join(skillsDir(app), name);
  if (!builtinChanged(pkg, mine)) return false;
  return filesUnder(mine).every((f) => omemsFile(app, name, f, seededBy, versions));
}

/**
 * For the skill page: a built-in skill whose library copy differs from the version this omem ships.
 * After the start-up seeding that means someone changed those files, and omem leaves them alone.
 */
export function builtinSkillState(app: App, packageRoot: string, name: string): { files: string[] } | null {
  const pkg = join(packageRoot, "skills", "library", checkName(name));
  if (!existsSync(join(pkg, "SKILL.md"))) return null;
  return { files: changedBuiltinFiles(pkg, join(skillsDir(app), name)).map((f) => f.replace(/\\/g, "/")) };
}

/** The skill page's “换成内置新版”: the packaged files over the library copy (files only the copy has stay). */
export function resetBuiltinSkill(app: App, packageRoot: string, name: string) {
  const pkg = join(packageRoot, "skills", "library", checkName(name));
  if (!existsSync(join(pkg, "SKILL.md"))) throw new HttpError(404, `${name} 不是内置技能`);
  cpSync(pkg, join(skillsDir(app), name), { recursive: true, force: true });
  forgetSkillCache();
  commitLibrary(app.libraryDir, `omem: update built-in skills ${name}（本人换成内置新版）`, [`_skills/${name}`]);
  return readSkill(app, name);
}
