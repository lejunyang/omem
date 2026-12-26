import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { agentSpecSchema, canUpdateSeededSkill, splitFrontmatter, type AgentSpec } from "../../agent/prompt/specs.ts";
import { expandTools } from "../../../agents/tool-help.ts";
import { toolList } from "../../../agents/tools.ts";
import { type LoadedPlugin, PLUGIN_TOOLS } from "./manifest.ts";

export function readSpecs(p: LoadedPlugin): AgentSpec[] {
  const { manifest } = p;
  if (!p.enabled) return [];
  const allowed = new Set([...expandTools(manifest.tools), ...p.tools.map((t) => t.name), ...PLUGIN_TOOLS]);
  const known = new Set(toolList().map((t) => t.name));
  for (const t of allowed) if (!known.has(t)) console.warn(`[omem] 插件 ${manifest.id} 声明了不存在的工具 ${t}`);
  return manifest.agents.map((n) => {
    const file = join(p.dir, "agents", `${n}.md`);
    if (!existsSync(file)) throw new Error(`插件 ${manifest.id} 缺少档案 agents/${n}.md`);
    const { meta, body } = splitFrontmatter(readFileSync(file, "utf8"));
    const listed = Array.isArray(meta.tools) ? expandTools(meta.tools as string[]) : null;
    for (const t of listed ?? []) if (!allowed.has(t)) console.warn(`[omem] 插件 ${manifest.id} 的档案 ${n} 用了清单之外的工具 ${t}，已忽略`);
    const spec = agentSpecSchema.parse({
      ...meta,
      name: `${manifest.id}-${n}`,
      plugin: manifest.id,
      space: meta.space ?? manifest.space?.id,
      tools: (listed ?? [...allowed]).filter((t) => allowed.has(t) && known.has(t)),
      skills: meta.skills ?? manifest.skills,
      // Only the servers the plugin brings: the owner's own (and their credentials) are not a plugin's to name.
      mcpServers: Array.isArray(meta.mcpServers) ? meta.mcpServers.filter((n: string) => manifest.mcp[n]).map((n: string) => `${manifest.id}-${n}`) : [],
    });
    return { ...spec, prompt: body };
  });
}

/** Both copies of a skill, file names and bytes: what decides whether the library copy can be refreshed. */
function skillSignature(pkg: string, mine: string) {
  const h = createHash("sha256");
  for (const [side, root] of [["p", pkg], ["m", mine]] as const) {
    const walk = (rel: string) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const r = join(rel, e.name);
        if (e.isDirectory()) walk(r);
        else if (e.isFile()) h.update(`${side}\0${r}\0`).update(readFileSync(join(root, r))).update("\0");
      }
    };
    walk("");
  }
  return h.digest("hex");
}

/**
 * Seed missing skills and refresh the copies this plugin seeded that nobody edited since. Refreshing
 * needs a built-in or trusted plugin (its trust covers the skill files); a plugin whose code changed
 * without a new confirmation, or a pack without code, only fills in what is missing.
 *
 * Whether a changed copy is still the plugin's asks the library's git history file by file (a second or
 * more per skill on a large library), and a plugin with hundreds of skills did that on every reload,
 * holding up everything else for 20 seconds. A copy found not refreshable is remembered by what both
 * copies hold, so the next reload asks git only about skills whose files changed on either side.
 */
export async function seedSkills(app: App, p: LoadedPlugin) {
  const added: string[] = [];
  const updated: string[] = [];
  const origin = `skills of plugin ${p.manifest.id}: `;
  const refresh = p.source === "builtin" || p.trust === "trusted";
  const key = `plugin_skills_kept:${p.manifest.id}`;
  let kept: Record<string, string> = {};
  try { kept = JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? "{}"); } catch { kept = {}; }
  const keep: Record<string, string> = {};
  for (const name of p.manifest.skills) {
    const src = join(p.dir, "skills", name, "SKILL.md");
    const dest = join(app.libraryDir, "_skills", name);
    if (!existsSync(src)) continue;
    const exists = existsSync(join(dest, "SKILL.md"));
    if (exists && !refresh) continue;
    if (exists) {
      const signature = skillSignature(dirname(src), dest);
      if (kept[name] === signature) { keep[name] = signature; continue; }
      if (!canUpdateSeededSkill(app, name, dirname(src),
        msg => ["omem: add " + origin, "omem: update " + origin].some(prefix => msg.startsWith(prefix) && msg.slice(prefix.length).split(", ").includes(name)))) {
        keep[name] = signature;
        continue;
      }
    }
    mkdirSync(dest, { recursive: true });
    // The files themselves, never what a link in the plugin points at (anything on this machine).
    cpSync(dirname(src), dest, { recursive: true, filter: (from) => !lstatSync(from).isSymbolicLink() });
    (exists ? updated : added).push(name);
  }
  if (added.length) commitLibrary(app.libraryDir, `omem: add ${origin}${added.join(", ")}`, added.map(name => `_skills/${name}`));
  if (updated.length) commitLibrary(app.libraryDir, `omem: update ${origin}${updated.join(", ")}`, updated.map(name => `_skills/${name}`));
  if (refresh) await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(keep));
}
