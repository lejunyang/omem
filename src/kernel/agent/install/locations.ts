import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { sha256 } from "../../../core/util.ts";
import type { CredentialMethod } from "../credentials/credential-registry.ts";
import { executable, privateDirectory } from "./storage.ts";

export type CommandModule = NonNullable<CredentialMethod["provides"]["commandModules"]>[number];

export type CommandDependency = CommandModule | NonNullable<CredentialMethod["provides"]["commandRuntimes"]>[number];

export function toolRoot(app: App, method: CredentialMethod, dependency?: CommandDependency) {
  const tool = dependency ?? method.provides.commandTool!;
  const { name, version } = tool;
  const format = "pathEnv" in tool && tool.pathEnv ? ["runtime", tool.pathEnv] : dependency ? ["node"] : [];
  const key = sha256(JSON.stringify([method.kind, ...format, name, version]));
  return join(privateDirectory(app.home, "command-tools", "packages"), key);
}

export function installedTool(app: App, method: CredentialMethod, dependency?: CommandDependency) {
  if (dependency && !("pathEnv" in dependency)) {
    const root = toolRoot(app, method, dependency);
    if (!lstatSync(root, { throwIfNoEntry: false })) return;
    return moduleDirectory(root, dependency);
  }
  const tool = dependency ?? method.provides.commandTool;
  if (!tool) return;
  const root = toolRoot(app, method, dependency), file = join(root, "bin", tool.name);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || realpathSync(file) !== file || !executable(file, root)) throw new Error("命令安装文件无效");
  return file;
}

/** Do not load plugin code into the host to check its installation. */
export function moduleDirectory(root: string, node: CommandModule) {
  const modules = join(root, "node_modules"), path = join(modules, node.name, "package.json");
  const st = lstatSync(path);
  if (realpathSync(path) !== path || !st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) throw new Error("模块清单无效");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.name !== node.name || manifest.version !== node.version) throw new Error("模块名称或版本不符");
  return modules;
}

export function commandToolContext(app: App, method: CredentialMethod, user: string) {
  const file = installedTool(app, method);
  if (!file) return;
  const directory = privateDirectory(app.home, "command-tools", "accounts", sha256(JSON.stringify([method.kind, user])));
  return { executable: file, directory };
}
