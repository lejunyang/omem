import type { Writes } from "../../tools/registry.ts";
import type { PluginTool } from "./types.ts";

/**
 * A plugin tool's `writes` as the host uses it (docs/v2/kernel/output-check.md §2). An isolated plugin sends the same
 * data over, so both are checked here. `params`: the tool's arguments by name.
 */
export function pluginWrites(plugin: string, tool: Pick<PluginTool, "name" | "write" | "writes">, params: object): Writes | undefined {
  const w = tool.writes;
  if (!w) return;
  const wrong = (why: string) => new Error(`插件 ${plugin} 的工具 ${tool.name}：writes ${why}`);
  if (!tool.write) throw wrong("只用在会写入的工具上，要同时声明 write: true");
  if (w.kind !== "message" && w.kind !== "document") throw wrong("的 kind 只能是 message 或 document");
  if (typeof w.label !== "string" || !w.label.trim() || w.label.length > 20) throw wrong("要有不超过 20 字的 label");
  const target = w.target;
  for (const param of target === undefined ? [w.field] : [w.field, target])
    if (typeof param !== "string" || !Object.hasOwn(params, param)) throw wrong(`写的参数 ${param} 不在 schema 里`);
  const arg = (args: Record<string, unknown>, name: string) => typeof args[name] === "string" ? args[name] : "";
  return { output: `${plugin}:${tool.name}`, kind: w.kind, label: w.label.trim(), text: args => arg(args, w.field), target: args => target === undefined ? "" : arg(args, target) };
}
