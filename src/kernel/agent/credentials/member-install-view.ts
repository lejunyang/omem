import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { OWNER } from "../../../core/users.ts";
import { accountHome, accountStatePaths } from "../accounts/state.ts";
import { canonical, under } from "../sandbox/mount-plan.ts";
import { credentialMethods, type CredentialCommand } from "./credential-registry.ts";

// No exception from plugin code or private path should enter the run history. A setup failure
// must stop this command, not count as a missing login and select someone else's credentials.
export class MemberInstallViewError extends Error {
  constructor() { super("未能准备共享命令安装文件，请管理员检查插件清单和安装包；没有改用其他账号"); }
}

function fail(): never { throw new MemberInstallViewError(); }
function parts(path: string) {
  if (typeof path !== "string" || path.length > 1024 || /[\\:\x00-\x1f\x7f]/.test(path)) fail();
  const parts = path.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || p.startsWith("~"))) fail();
  return parts;
}

/** Existing components must be real, including dangling links that realpath cannot resolve. */
function below(root: string, rel: string, createDir = false) {
  let path = root;
  const components = parts(rel);
  for (const [i, name] of components.entries()) {
    path = join(path, name);
    if (createDir) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (!(st.isDirectory() || (!createDir && i === components.length - 1 && st.isFile()))) fail();
  }
  return path;
}

export function memberInstallView(app: App, user: string, command: CredentialCommand | undefined, argv: readonly string[], writable: readonly string[] = []) {
  if (user === OWNER || !command?.memberInstallView) return [];
  try {
    const method = credentialMethods().find(m => m.provides.commands.includes(command));
    if (!method || method.signal.aborted) fail();
    parts(method.plugin);
    if (method.plugin.includes("/")) fail();
    const data = canonical(app.home), home = accountHome({ home: data }, user);
    below(data, "accounts/" + user + "/home");
    const cacheDir = below(data, "command-install/" + method.plugin, true);
    if (realpathSync(cacheDir) !== cacheDir || writable.some(root => under(cacheDir, root) || under(root, cacheDir))) fail();
    const view = command.memberInstallView({ cacheDir, memberHome: home, argv: [...argv] });
    if (!Array.isArray(view) || view.length > 32) fail();
    const targets: string[] = [];
    return view.map(({ source, target }: { source: string; target: string }) => {
      const path = below(home, target), file = below(cacheDir, source);
      accountStatePaths(app, user, [target]);
      if (!command.state?.some(root => path !== join(home, root) && under(path, join(home, root))) ||
          realpathSync(file) !== file ||
          targets.some(other => under(path, other) || under(other, path))) fail();
      const input = lstatSync(file), dest = lstatSync(path, { throwIfNoEntry: false });
      if ((!input.isFile() && !input.isDirectory()) || (dest && dest.isDirectory() !== input.isDirectory())) fail();
      targets.push(path);
      return { source: file, path };
    });
  } catch { return fail(); }
}
