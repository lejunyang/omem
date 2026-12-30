import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { sha256 } from "../../../core/util.ts";
import type { CredentialMethod } from "../credentials/credential-registry.ts";
import { executable, privateDirectory } from "./storage.ts";

export function toolRoot(app: App, method: CredentialMethod) {
  const { name, version } = method.provides.commandTool!;
  const key = sha256(JSON.stringify([method.kind, name, version]));
  return join(privateDirectory(app.home, "command-tools", "packages"), key);
}

export function installedTool(app: App, method: CredentialMethod) {
  const tool = method.provides.commandTool;
  if (!tool) return;
  const root = toolRoot(app, method), file = join(root, "bin", tool.name);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || realpathSync(file) !== file || !executable(file, root)) throw new Error("命令安装文件无效");
  return file;
}

export function commandToolContext(app: App, method: CredentialMethod, user: string) {
  const file = installedTool(app, method);
  if (!file) return;
  const directory = privateDirectory(app.home, "command-tools", "accounts", sha256(JSON.stringify([method.kind, user])));
  return { executable: file, directory };
}
