import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { applyOverlay, isBuiltinRole, overlayEmpty, roleOverlay, roleOverrideText, rolesDir, type RoleOverlay } from "../../agents/builtin-roles.ts";
import { toolSections, UnknownScene } from "../../agents/instruction-sections.ts";
import { expandTools } from "../../agents/tool-help.ts";
import { onModuleSync } from "../modules/sync.ts";
import { moduleRoleFile } from "./role-catalog.ts";

export type Role = { name: string; description: string; tools: string[]; writes: boolean; modes: string[]; skills: string[]; body: string; customized: boolean };

function parseRole(name: string, raw: string, customized: boolean, overlay?: RoleOverlay): Role {
  // Windows checkouts may have CRLF line endings.
  const text = raw.replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const meta = (m ? YAML.parse(m[1]) : {}) as Partial<Role>;
  const body = m ? text.slice(m[0].length) : text;
  if (body.includes("<!-- when:")) toolSections(body, new Set());
  return {
    name,
    description: meta.description ?? "",
    tools: expandTools(overlay ? applyOverlay(meta.tools ?? [], overlay.tools) : (meta.tools ?? [])),
    writes: !!meta.writes,
    modes: meta.modes ?? [],
    skills: overlay ? applyOverlay(meta.skills ?? [], overlay.skills) : (meta.skills ?? []),
    body,
    customized,
  };
}

/** A role as another version of its file reads (evals: one configuration per version), with the owner's added skills and tools on top as in use today. */
export function roleFromText(name: string, text: string, app: App): Role {
  return parseRole(name, text, true, isBuiltinRole(name) ? roleOverlay(app, name) : undefined);
}

const roleCache = new Map<string, Role>();
onModuleSync(() => roleCache.clear());
/** A built-in role: the owner's customized copy in the library when there is one, else the package's. */
export function loadRole(name: string, app?: App): Role {
  const own = app && isBuiltinRole(name) ? roleOverrideText(app, name) : null;
  // Skills and tools the owner added on top, whichever version is in use (builtin-roles.ts).
  const overlay = app && isBuiltinRole(name) ? roleOverlay(app, name) : undefined;
  const adjusted = !!overlay && !overlayEmpty(overlay);
  if (own !== null) {
    try {
      return parseRole(name, own, true, overlay);
    } catch (e) {
      if (e instanceof UnknownScene) throw e;
      console.warn(`[omem] 自定义角色 ${name} 无法解析，改用源码版本：${(e as Error).message}`);
    }
  }
  const cached = roleCache.get(name);
  if (cached && !adjusted && process.env.NODE_ENV === "production") return cached;
  const file = moduleRoleFile(name) ?? join(rolesDir(), `${name}.md`);
  if (!existsSync(file)) throw new HttpError(400, `未知角色：${name}`);
  if (adjusted) return parseRole(name, readFileSync(file, "utf8"), false, overlay);
  const role = parseRole(name, readFileSync(file, "utf8"), false);
  roleCache.set(name, role);
  return role;
}
