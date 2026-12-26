import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { listSkillFiles, readSkill, readSkillFile, skillsOutsideScope, type Skill } from "../../kernel/agent/prompt/specs.ts";
import { loadSkillGroups, skillEnabled } from "./skill-groups.ts";

const missing = () => new HttpError(404, "没有这个共享技能或参考文件");

// Readers see published documentation, not the editor's working tree. Files outside references/,
// hidden or credential files, scripts and arbitrary frontmatter are never part of this projection.
function ordinaryRef(path: string) {
  return path.startsWith("references/") && /\.(?:md|txt)$/i.test(path) &&
    path.split("/").every(p => p && !p.startsWith(".") && !/secret|credential|password|passwd|private[-_]?key|api[-_]?key|token|bearer|密钥|密码|令牌/i.test(p));
}
export async function sharedSkillReader(app: App, userId: string, options: { outside?: ReadonlySet<string>; publishedOnly?: boolean } = {}) {
  const manage = !options.publishedOnly && await can(app, userId, "agents.manage");
  const outside = options.outside ?? (manage ? undefined : await skillsOutsideScope(app, undefined, await accessibleSpaces(app, userId)));
  const groups = loadSkillGroups(app, outside);
  function visible(skill: Skill) {
    return !outside?.has(skill.name) && (manage || (skill.status === "active" && skillEnabled(groups, skill.name)));
  }
  function detail(name: string) {
    if (outside?.has(name)) throw missing();
    const s = readSkill(app, name);
    if (!visible(s)) throw missing();
    return manage ? s : { ...s, dir: "", files: s.files.filter(ordinaryRef) };
  }
  function file(s: Skill, path: string) {
    if (manage) return readSkillFile(app, s.name, path);
    if (path === "SKILL.md") return `# ${s.name}\n\n${s.description}\n\n${s.body}\n`;
    if (!s.files.includes(path) || !ordinaryRef(path)) throw missing();
    return readSkillFile(app, s.name, path);
  }
  function files(s: Skill) {
    const all = listSkillFiles(app, s.name);
    if (manage) return all;
    const allowed = new Set(["SKILL.md", ...s.files]);
    for (const path of s.files) {
      const parts = path.split("/");
      for (let n = 1; n < parts.length; n++) allowed.add(parts.slice(0, n).join("/"));
    }
    return all.filter(x => allowed.has(x.path));
  }
  return { manage, outside, visible, detail, file, files };
}
