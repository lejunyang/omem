// `omem modules`: the built-in modules, and turning one off or on (docs/v2/restructure.md §4).
// The switch is read at start-up, so a change takes a restart of the service.
import type { Command } from "commander";
import type { App } from "../core/app.ts";
import { saveConfig } from "../core/config.ts";
import { modules, resolveDisabled } from "../kernel/modules/host.ts";

/** One line per module: id, label, and whether the settings leave it on. */
export function modulesText(app: Pick<App, "config">) {
  const { off, unknown } = resolveDisabled(modules(), app.config.modules.disabled);
  const lines = modules().map((m) => {
    const why = off.get(m.id);
    return `${m.id}\t${m.label}\t${!why ? "开着" : why.because ? `关着（它依赖的 ${why.because} 关着）` : "关着"}${m.description ? `\t${m.description}` : ""}`;
  });
  if (unknown.length) lines.push(`设置里还写着不是内置模块的 id：${unknown.join("、")}`);
  return lines.join("\n");
}

/** Change `modules.disabled` and save; returns what to tell the person. Throws on an id that is no module. */
export async function setModule(app: Pick<App, "config" | "home">, id: string, on: boolean) {
  if (!modules().some((m) => m.id === id)) throw new Error(`没有内置模块 ${id}；可用的：${modules().map((m) => m.id).join("、")}`);
  const disabled = app.config.modules.disabled;
  const was = !disabled.includes(id);
  if (was === on) return `模块 ${id} 本来就${on ? "开着" : "关着"}，没有改动。`;
  app.config.modules.disabled = on ? disabled.filter((x) => x !== id) : [...disabled, id];
  await saveConfig(app.config, app.home);
  const dragged = on ? [] : [...resolveDisabled(modules(), app.config.modules.disabled).off].filter(([x, why]) => x !== id && why.because).map(([x]) => x);
  return `模块 ${id} 已${on ? "打开" : "关闭"}${dragged.length ? `，依赖它的 ${dragged.join("、")} 也会一起关` : ""}。重启服务后生效。`;
}

export function modulesCommands(program: Command, open: () => App | Promise<App>) {
  const cmd = program.command("modules").description("内置模块：查看，关掉或打开一个（重启后生效）")
    .action(async () => console.log(modulesText(await open())));
  const change = (on: boolean) => async (id: string) => {
    try { console.log(await setModule(await open(), id, on)); } catch (e) { console.error((e as Error).message); process.exitCode = 1; }
  };
  cmd.command("disable <id>").description("关掉一个模块：它的工具不再提供；数据和设置留着").action(change(false));
  cmd.command("enable <id>").description("打开一个模块").action(change(true));
}
