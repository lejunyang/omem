import YAML from "yaml";
import type { AgentSpec } from "./prompt/specs.ts";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { modules } from "../modules/sync.ts";
import { moduleEnabled } from "../modules/switch.ts";

/**
 * Specs that ship inside plugins (src/kernel/modules/plugins/registry.ts). A copy in library/_agents with the
 * same name is the owner's customized version and wins; deleting it brings the plugin's back.
 */
type SpecSource = { off?(id: string): boolean; find: (app: App, name: string) => AgentSpec | null; list: (app: App) => AgentSpec[]; raw: (name: string) => string | null };
export let pluginSpecs: SpecSource | null = null;
export function setPluginSpecSource(source: SpecSource | null) {
  pluginSpecs = source;
}


/** A local override keeps the plugin id in its frontmatter, even when no plugin code is loaded. */
export const disabledPluginModule = (plugin: string) => modules().find(m => m.plugin === plugin && !moduleEnabled(m.id))?.id;
export class HiddenProfile extends HttpError {}

export function checkProfile(app: App, name: string, plugin: unknown, writing = false) {
  if (typeof plugin !== "string" || !plugin) return;
  const id = disabledPluginModule(plugin);
  const owner = id ? "模块 " + id : pluginSpecs?.off?.(plugin) || app.config.plugins.disabled.includes(plugin) ? "插件 " + plugin : null;
  if (owner) throw new HiddenProfile(writing ? 409 : 404, writing
    ? "请先打开" + owner + "，再修改档案 " + name
    : "档案 " + name + " 所属的" + owner + " 已关闭");
}

export function pluginSpecSource(plugins: ReadonlyMap<string, { enabled: boolean; specs: AgentSpec[] }>): SpecSource {
  const find = (name: string) => {
    for (const p of plugins.values()) {
      const s = p.specs.find(x => x.name === name);
      if (s) return s;
    }
    return null;
  };
  return {
    off: id => plugins.get(id)?.enabled === false,
    list: () => [...plugins.values()].flatMap(p => p.specs),
    find: (_, name) => find(name),
    raw(name) {
      const s = find(name);
      if (!s) return null;
      const { prompt, name: _n, updatedBy: _u, ...meta } = s;
      for (const [k, v] of Object.entries(meta)) if (v === undefined || (Array.isArray(v) && !v.length) || (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length)) delete (meta as Record<string, unknown>)[k];
      if (meta.status === "active") delete (meta as Record<string, unknown>).status;
      if (meta.writes === false) delete (meta as Record<string, unknown>).writes;
      return `---\n${YAML.stringify(meta).trim()}\n---\n\n${prompt}\n`;
    },
  };
}
