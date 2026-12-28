import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { credentialMethods } from "../../../kernel/agent/credentials/credential-registry.ts";
import { lockId, needSchema, type Need } from "./recipe.ts";
import { executable, toolsDir } from "./storage.ts";

type PrivateTool = Extract<Need, { kind: "plugin" }>;

export function providers() {
  return credentialMethods().flatMap(method => (method.provides.codingTools ?? []).flatMap(({ name }) =>
    needSchema.safeParse({ kind: "plugin", name, source: method.kind, version: "1" }).success ? [`${name} ${method.kind}`] : []));
}

function registered(tool: PrivateTool) {
  const method = credentialMethods().find(m => m.kind === tool.source && !m.signal.aborted);
  const provider = method?.provides.codingTools?.find(t => t.name === tool.name);
  return method && provider && { provider, lifetime: method.signal };
}

const location = (app: App, tool: PrivateTool) => join(toolsDir(app, "plugin"), lockId(tool));

export function pluginLocation(app: App, need: PrivateTool) {
  if (!registered(need)) return;
  const root = location(app, need), bin = join(root, "bin");
  if (existsSync(bin) && realpathSync(bin) === bin && executable(join(bin, need.name), root))
    return { root, bin, need, version: need.version };
}

/** The plugin supplies a single self-contained tool. No worktree or model-supplied install path crosses the boundary. */
export async function installFromPlugin(app: App, tool: PrivateTool) {
  const source = registered(tool);
  if (!source) throw new Error("私有安装器未启用");
  const directory = mkdtempSync(join(toolsDir(app, "plugin"), ".new-"));
  const signal = AbortSignal.any([source.lifetime, AbortSignal.timeout(10 * 60_000)]);
  try {
    await source.provider.install({ directory, version: tool.version, signal });
    signal.throwIfAborted();
    const bin = join(directory, "bin");
    if (realpathSync(bin) !== bin || readdirSync(bin).some(file => file !== tool.name) || !executable(join(bin, tool.name), directory))
      throw new Error("安装器没有提供约定的命令");
    for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      const f = lstatSync(join(directory, name));
      if (!f.isDirectory() && (!f.isFile() || f.nlink !== 1)) throw new Error("工具目录中只允许独立的文件和目录");
    }
    renameSync(directory, location(app, tool));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
