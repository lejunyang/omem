import { all } from "../core/db.ts";
import type { App } from "../core/app.ts";
import type { Db } from "../core/db.ts";
import { loadSkillGroups, skillEnabled } from "../agents/skill-groups.ts";
import { browserSkillQuery, queryBrowserSources, type BrowserContextScope, type BrowserSkill } from "./browser-context-query.ts";

export type BrowserContextJob = { op: "browser-context"; url: string; scope: BrowserContextScope; libraryDir: string; skills: boolean; outsideSkills: string[] };

export async function queryBrowserContext(db: Db, job: BrowserContextJob) {
  const result = queryBrowserSources(db, job.url, job.scope);
  if (!job.skills) return result;
  const query = browserSkillQuery(job.url, job.scope.userId);
  const candidates = all(db, query.sql, ...query.params) as { name: string }[];
  if (!candidates.length) return result;
  const { readRaw, splitFrontmatter } = await import("../agents/specs.ts");
  const outside = new Set(job.outsideSkills);
  const app = { libraryDir: job.libraryDir } as App;
  const groups = loadSkillGroups(app);
  const items: BrowserSkill[] = [];
  for (const { name } of candidates) {
    if (outside.has(name) || !skillEnabled(groups, name)) continue;
    try {
      // Read only the manifest, without traversing the skill's scripts and attachments.
      const { meta } = splitFrontmatter(readRaw(app, "skill", name));
      if (meta.status !== "draft") items.push({ type: "skill", name, description: String(meta.description ?? "") });
    } catch { /* Deleted, invalid or unreadable skills are omitted, as in listSkills. */ }
  }
  if (items.length) result.groups.push({ id: "skills", total: items.length, items: items.slice(0, 5) });
  return result;
}
