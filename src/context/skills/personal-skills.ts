import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { requireHostAccount } from "../../kernel/identity/space-jobs.ts";
import { requirePerm } from "../../kernel/identity/permissions.ts";
import { capabilityAccess, SKILLS_OWN } from "../../kernel/identity/capabilities.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { commitLibrary, fileHistory } from "../../core/git.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { HttpError, json, sha256 } from "../../core/util.ts";
import { BROWSER_STEPS_FILE } from "../../adapters/remote/browser/browser-steps.ts";
import { applyOverlay, listRoleStates, parseRoleText, roleOverrideText, roleSourceText } from "../../kernel/agent/prompt/builtin-roles.ts";
import { GROUP_ID, loadSkillGroups, saveSkillGroups } from "./skill-groups.ts";
import { findSkill, forgetSkillCache, listAgentSpecs, spaceSkillNames, splitFrontmatter } from "../../kernel/agent/prompt/specs.ts";
import { extend } from "../../kernel/modules/extension-points.ts";

export type PersonalSkill = {
  name: string;
  description: string;
  status: "active" | "draft";
  body: string;
  /** Relative paths of files other than SKILL.md, sorted. */
  files: string[];
  userId: string;
  /** A team skill or group of the same name takes precedence in the catalog. */
  shadowed: boolean;
};
export const PERSONAL_SKILL_LIMITS = { count: 30, bodyBytes: 20 * 1024, referenceBytes: 200 * 1024 };

type Actor = "user" | "agent";
type Status = PersonalSkill["status"];
const ENTRY = "SKILL.md";
const TEAM_BROWSER_ONLY = "带浏览器固定步骤的技能只能放在团队层";
const missing = (name: string) => new HttpError(404, `没有名为 ${name} 的技能`);

/** Who may have skills of their own: the owner, and a member the owner gave 建自己的技能 (`skills.own`, auth/capabilities.ts). */
export async function mayOwnSkills(app: App, userId: string): Promise<boolean> {
  return userId === OWNER || (await capabilityAccess(app, userId, null)).source(SKILLS_OWN) !== null;
}

function checkId(id: string, label: string) {
  if (!GROUP_ID.test(id)) throw new HttpError(400, `${label}不合法：${id}（1–48 位小写字母、数字或连字符，首位不能是连字符）`);
  return id;
}

/** Check every component below the library, including dangling links and Windows junctions. */
function checkedPath(root: string, parts: string[], kind: "file" | "directory") {
  for (const [i, part] of parts.entries()) {
    root = join(root, part);
    const st = lstatSync(root, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new HttpError(400, "技能路径不支持符号链接");
    const directory = i < parts.length - 1 || kind === "directory";
    if (st && !(directory ? st.isDirectory() : st.isFile()))
      throw new HttpError(400, "技能路径与已有文件或目录冲突");
  }
  return root;
}

const userParts = (userId: string) => ["_users", checkId(userId, "用户 id"), "skills"];
const skillParts = (userId: string, name: string) => [...userParts(userId), checkId(name, "技能名称")];
export function personalSkillsDir(app: App, userId: string): string {
  return checkedPath(app.libraryDir, userParts(userId), "directory");
}

function fileParts(path: string) {
  const parts = path.split("/");
  // Reject Windows aliases and alternate streams as well as traversal and Git metadata.
  if (path.length > 1000 || /[\\:<>"|?*\x00-\x1f]/.test(path) || parts.some(p => !p || /[ .]$/.test(p) || p.toLowerCase() === ".git"))
    throw new HttpError(400, "文件路径必须是技能内的相对路径");
  return parts;
}

function skillNames(dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && GROUP_ID.test(e.name)).map(e => e.name).sort() : [];
}

function walkFiles(root: string, prefix = ""): { path: string; bytes: number }[] {
  const files: { path: string; bytes: number }[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name.toLowerCase() === ".git" || e.isSymbolicLink()) continue;
    const path = prefix + e.name, file = join(root, e.name);
    if (e.isDirectory()) files.push(...walkFiles(file, `${path}/`));
    else if (e.isFile()) files.push({ path, bytes: lstatSync(file).size });
  }
  return files;
}

export function teamHasName(app: App, name: string) {
  if (Object.hasOwn(loadSkillGroups(app).groups, name)) return true;
  // An unreadable team entry still reserves its name; it must not break a personal edit.
  try { return findSkill(app, name) !== null; } catch { return true; }
}

export function listPersonalSkills(app: App, userId: string, opts: { includeDrafts?: boolean } = {}): PersonalSkill[] {
  const skills: PersonalSkill[] = [];
  for (const name of skillNames(personalSkillsDir(app, userId))) {
    try {
      const skill = findPersonalSkill(app, userId, name);
      if (skill && (skill.status === "active" || opts.includeDrafts)) skills.push(skill);
    } catch { /* Skip an unreadable skill without hiding the rest. */ }
  }
  return skills;
}

export function findPersonalSkill(app: App, userId: string, name: string): PersonalSkill | null {
  const parts = skillParts(userId, name);
  const file = checkedPath(app.libraryDir, [...parts, ENTRY], "file");
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  const { meta, body } = splitFrontmatter(readFileSync(file, "utf8"));
  const files = walkFiles(dirname(file)).map(f => f.path).filter(p => p !== ENTRY).sort();
  return { name, description: String(meta.description ?? ""), status: meta.status === "draft" ? "draft" : "active", body, files, userId, shadowed: teamHasName(app, name) };
}

export function readPersonalSkill(app: App, userId: string, name: string): PersonalSkill {
  const skill = findPersonalSkill(app, userId, name);
  if (!skill) throw missing(name);
  return skill;
}

/** Includes the original entry and every attachment, even when the proposed team text differs. */
export function personalSkillVersion(app: App, skill: PersonalSkill): string {
  const root = skillParts(skill.userId, skill.name);
  return sha256(JSON.stringify([ENTRY, ...skill.files].map(path => [
    path, sha256(readFileSync(checkedPath(app.libraryDir, [...root, ...fileParts(path)], "file"))),
  ])));
}

export function readPersonalSkillFile(app: App, userId: string, name: string, path: string): string {
  const paths = skillParts(userId, name);
  const entry = checkedPath(app.libraryDir, [...paths, ENTRY], "file");
  if (!lstatSync(entry, { throwIfNoEntry: false })) throw missing(name);
  const file = checkedPath(app.libraryDir, [...paths, ...fileParts(path)], "file");
  if (!lstatSync(file, { throwIfNoEntry: false })) throw new HttpError(404, "文件不存在");
  const data = readFileSync(file);
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { throw new HttpError(400, "只支持 UTF-8 文本文件"); }
  if (raw.includes("\0")) throw new HttpError(400, "二进制文件不能在文本编辑器中打开");
  return raw;
}

function commitPersonalSkill(app: App, userId: string, name: string, verb: "create" | "update" | "delete", actor: Actor) {
  const prefix = actor === "user" && userId !== OWNER ? `member:${userId}` : actor;
  const suffix = actor === "agent" ? ` for ${userId}` : "";
  commitLibrary(app.libraryDir, `${prefix}: ${verb} personal skill ${name}${suffix}`, [skillParts(userId, name).join("/")]);
}

export function savePersonalSkill(app: App, userId: string, input: { name: string; description: string; body: string; status?: Status; files?: Record<string, string> }, actor: Actor): PersonalSkill {
  const { name, status } = input;
  const paths = skillParts(userId, name);
  const description = input.description.trim(), body = input.body.trim();
  if (!description) throw new HttpError(400, "技能需要一句描述：做什么、什么时候用");
  if (!body) throw new HttpError(400, "技能正文不能为空");
  const entry = checkedPath(app.libraryDir, [...paths, ENTRY], "file");
  const exists = !!lstatSync(entry, { throwIfNoEntry: false });
  if (!exists && teamHasName(app, name)) throw new HttpError(409, `团队里已经有名为 ${name} 的技能，换一个名字`);

  const { count, bodyBytes, referenceBytes } = PERSONAL_SKILL_LIMITS;
  const member = userId !== OWNER;
  if (member && !exists) {
    const root = personalSkillsDir(app, userId);
    const total = skillNames(root).filter(n => lstatSync(join(root, n, ENTRY), { throwIfNoEntry: false })?.isFile()).length;
    if (total >= count) throw new HttpError(400, `每人最多保存 ${count} 个个人技能（含停用的）`);
  }
  if (member && Buffer.byteLength(body) > bodyBytes) throw new HttpError(400, `技能正文不能超过 ${bodyBytes / 1024} KB（${bodyBytes} 字节）`);

  const dir = dirname(entry);
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const writes = Object.entries(input.files ?? {}).map(([path, content]) => {
    const parts = fileParts(path);
    if (path.toLowerCase() === BROWSER_STEPS_FILE) throw new HttpError(400, TEAM_BROWSER_ONLY);
    if (parts[0].toLowerCase() === ENTRY.toLowerCase()) throw new HttpError(400, "附属文件不能覆盖 SKILL.md");
    if (member && !/^references\/.+\.md$/.test(path)) throw new HttpError(400, "成员只能保存 references/ 下的 Markdown（.md）文件");
    return { path, content, file: checkedPath(app.libraryDir, [...paths, ...parts], "file") };
  });
  const updated = new Set(writes.map(w => key(w.path)));
  if (updated.size !== writes.length || writes.some(w => {
    const parts = key(w.path).split("/");
    return parts.slice(1).some((_, i) => updated.has(parts.slice(0, i + 1).join("/")));
  })) throw new HttpError(400, "附属文件的路径重复或互相冲突");
  if (member) {
    const current = lstatSync(dir, { throwIfNoEntry: false }) ? walkFiles(dir) : [];
    const keptBytes = current.filter(f => key(f.path).startsWith("references/") && !updated.has(key(f.path))).reduce((n, f) => n + f.bytes, 0);
    if (keptBytes + writes.reduce((n, f) => n + Buffer.byteLength(f.content), 0) > referenceBytes)
      throw new HttpError(400, `references/ 下的文件合计不能超过 ${referenceBytes / 1024} KB（${referenceBytes} 字节）`);
  }

  const kept = exists ? { ...splitFrontmatter(readFileSync(entry, "utf8")).meta } : {};
  delete kept.name; delete kept.description; delete kept.status;
  if (member) delete kept.requires;
  const meta = { name, description, ...(status === "draft" ? { status } : {}), ...kept };
  const raw = `---\n${YAML.stringify(meta).trim()}\n---\n\n${body}\n`;
  mkdirSync(dir, { recursive: true });
  for (const { file, content } of writes) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  writeFileSync(entry, raw);
  commitPersonalSkill(app, userId, name, exists ? "update" : "create", actor);
  return readPersonalSkill(app, userId, name);
}

export function setPersonalSkillStatus(app: App, userId: string, name: string, status: Status, actor: Actor): PersonalSkill {
  const { description, body } = readPersonalSkill(app, userId, name);
  return savePersonalSkill(app, userId, { name, description, body, status }, actor);
}

export function deletePersonalSkill(app: App, userId: string, name: string, actor: Actor): void {
  const paths = skillParts(userId, name);
  const dir = checkedPath(app.libraryDir, paths, "directory");
  if (!lstatSync(dir, { throwIfNoEntry: false })) throw missing(name);
  rmSync(dir, { recursive: true });
  commitPersonalSkill(app, userId, name, "delete", actor);
}

/** The lines a run for this person is told (runner.ts); nothing once the owner took 建自己的技能 back from them. */
/** Whether the text there is one the person's assistant wrote for them (the last commit of its SKILL.md says who). */
export function personalSkillByAgent(app: App, userId: string, name: string): boolean {
  return !!fileHistory(app.libraryDir, [...skillParts(userId, name), ENTRY].join("/"), 1)[0]?.message.startsWith("agent: ");
}

export async function personalSkillLines(app: App, userId: string): Promise<string> {
  if (!await mayOwnSkills(app, userId)) return "";
  return listPersonalSkills(app, userId).filter(s => !s.shadowed).map(s => `- ${s.name}：${s.description}`).join("\n");
}
// The run's environment asks for them synchronously (kernel/agent/run/context-inputs.ts): counted while the skills module is on.
extend("skills", "personalSkillLines", personalSkillLines);

/** Moving the whole directory may carry scripts. Both the team copy and
 * the installation's private destination must be the caller's to manage. */
export async function takeBackSkill(app: App, name: string, userId: string): Promise<PersonalSkill> {
  await requireHostAccount(app, userId);
  await requirePerm(app, userId, "agents.manage");
  checkId(name, "技能名称");
  const entry = checkedPath(app.libraryDir, ["_skills", name, ENTRY], "file");
  if (!lstatSync(entry, { throwIfNoEntry: false })) throw missing(name);
  splitFrontmatter(readFileSync(entry, "utf8"));
  const dir = dirname(entry);
  const paths = skillParts(userId, name);
  const target = join(app.libraryDir, ...paths);
  const parent = personalSkillsDir(app, userId);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new HttpError(409, `本人已有名为 ${name} 的个人技能`);

  const mounted = listAgentSpecs(app, { includeDrafts: true }).filter(s => s.skills.includes(name)).map(s => `Agent 档案「${s.name}」`);
  for (const role of listRoleStates(app)) {
    const { meta } = parseRoleText(roleOverrideText(app, role.name) ?? roleSourceText(role.name));
    if (applyOverlay(meta.skills, role.overlay.skills).includes(name)) mounted.push(`内置角色「${role.name}」`);
  }
  const spaces = await all<{ id: string; name: string; settings: string }>(app.db, "select id, name, settings from spaces order by id");
  const allowed = await accessibleSpaces(app, userId);
  for (const s of spaces) {
    if (!spaceSkillNames(json(s.settings, {})).includes(name)) continue;
    if (allowed && !allowed.includes(s.id)) throw new HttpError(409, "还有不可见的空间在用这个技能，请先让空间主人解除挂载");
    mounted.push(`空间「${s.name}」（${s.id}）`);
  }
  if (mounted.length) throw new HttpError(409, `技能 ${name} 还挂在${mounted.join("、")}，请先解除挂载`);

  const [browser, steps] = BROWSER_STEPS_FILE.split("/");
  const browserDir = join(dir, browser);
  const browserStat = lstatSync(browserDir, { throwIfNoEntry: false });
  if (browserStat?.isSymbolicLink() || (browserStat?.isDirectory() && lstatSync(join(browserDir, steps), { throwIfNoEntry: false })))
    throw new HttpError(409, TEAM_BROWSER_ONLY);
  checkedPath(app.libraryDir, ["skill-groups.json"], "file");
  const groups = loadSkillGroups(app);
  if (Object.hasOwn(groups.skills, name) && groups.skills[name].origin)
    throw new HttpError(409, `技能 ${name} 从外部 Agent 接管而来，仍由团队层同步，不能收回为个人技能`);

  mkdirSync(parent, { recursive: true });
  try { renameSync(dir, target); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    // Copy beside the destination first so a failed copy never replaces the team skill.
    const stage = mkdtempSync(join(parent, ".take-back-"));
    try {
      const copy = join(stage, name);
      cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
      renameSync(copy, target);
      rmSync(dir, { recursive: true });
    } finally { rmSync(stage, { recursive: true }); }
  }
  forgetSkillCache();
  const changes = [`_skills/${name}`, paths.join("/")];
  if (Object.hasOwn(groups.skills, name)) {
    delete groups.skills[name];
    saveSkillGroups(app, groups);
    changes.push("skill-groups.json");
  }
  commitLibrary(app.libraryDir, `user: take back skill ${name} as personal`, changes);
  return readPersonalSkill(app, userId, name);
}
