// `omem modules`: the built-in modules, and turning one off or on (docs/v2/restructure.md §4).
// The switch is read at start-up, so a change takes a restart of the service.
import type { Command } from "commander";
import { modules, resolveDisabled } from "../kernel/modules/host.ts";
import { changeModule, contextSettings } from "./context-settings.ts";

/** One line per module: id, label, and whether the settings leave it on. */
export function modulesText({ home }: { home: string }) {
  const { modules: rows, unknownModules } = contextSettings(home);
  const lines = rows.map((m) => {
    const state = m.nextEnabled ? "开着" : m.blockedBy ? `关着（它依赖的 ${m.blockedBy} 关着）` : "关着";
    return `${m.id}\t${m.label}\t${state}${m.description ? `\t${m.description}` : ""}`;
  });
  if (unknownModules.length) lines.push(`设置里还写着不是内置模块的 id：${unknownModules.join("、")}`);
  return lines.join("\n");
}

/** Change `modules.disabled` and save; returns what to tell the person. Throws on an id that is no module. */
export async function setModule({ home }: { home: string }, id: string, on: boolean) {
  if (!modules().some((m) => m.id === id)) throw new Error(`没有内置模块 ${id}；可用的：${modules().map((m) => m.id).join("、")}`);
  const { changed, modules: rows } = await changeModule(home, id, on);
  const { blockedBy } = rows.find(m => m.id === id)!;
  if (blockedBy) return `模块 ${id} 依赖的 ${blockedBy} 关着，重启后仍不会启用。${changed ? "已保存本模块的启用设置。" : "没有改动。"}`;
  if (!changed) return `模块 ${id} 本来就${on ? "开着" : "关着"}，没有改动。`;
  // Only list dependants that were on before this switch, including indirect ones.
  const previous = resolveDisabled(modules(), rows.filter(m => !m.configuredEnabled && m.id !== id).map(m => m.id)).off;
  const dragged = on ? [] : rows.filter(m => m.blockedBy && !previous.has(m.id)).map(m => m.id);
  return `模块 ${id} 已${on ? "打开" : "关闭"}${dragged.length ? `，依赖它的 ${dragged.join("、")} 也会一起关` : ""}。重启服务后生效。`;
}

export function modulesCommands(program: Command, home: () => string) {
  const cmd = program.command("modules").description("内置模块：查看，关掉或打开一个（重启后生效）")
    .action(() => console.log(modulesText({ home: home() })));
  const change = (on: boolean) => async (id: string) => {
    console.log(await setModule({ home: home() }, id, on));
  };
  cmd.command("disable <id>").description("关掉一个模块：它的工具不再提供；数据和设置留着").action(change(false));
  cmd.command("enable <id>").description("打开一个模块").action(change(true));
}
