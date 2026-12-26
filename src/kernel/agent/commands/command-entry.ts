import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, normalize } from "node:path";
import { withAgentPath } from "../../../core/tools.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { credentialMethods } from "../credentials/credential-registry.ts";

/** Check the launch PATH without omem's own wrappers. A wrapper only proves a name is protected. */
export function programLookup(env?: NodeJS.ProcessEnv) {
  const launch = withAgentPath({ ...process.env, ...env });
  const key = Object.keys(launch).find(k => k.toUpperCase() === "PATH") ?? "PATH";
  const dirs = (launch[key] ?? "").split(delimiter).filter(d => isAbsolute(d) && !/[\\/]bin[\\/]guarded[\\/]?$/.test(normalize(d)));
  const extensions = process.platform === "win32" ? ["", ...(launch.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  return (name: string) => {
    for (const dir of dirs) for (const ext of extensions) {
      const file = join(dir, name + ext);
      try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* next directory */ }
    }
    return null;
  };
}

/**
 * A plugin may declare both a standalone program and the subcommand that ships with a suite.
 * Shared credentials are a discovery clue only. Never translate argv or transfer an approval.
 */
export function relatedEntry(name: string, find: ReturnType<typeof programLookup>) {
  const methods = credentialMethods().filter(m => m.provides.commands.some(c => c.name === name));
  if (methods.length !== 1) return;
  const method = methods[0]!;
  const standalone = method.provides.commands.filter(c => !c.subcommand && !c.hosts);
  if (standalone.length !== 1 || standalone[0]?.name !== name) return;
  const choices = new Set<string>();
  for (const c of method.provides.commands) {
    if (c.name === name || c.hosts || !c.subcommand?.length || !c.subcommand.every(s => /^[a-z0-9][\w.-]{0,49}$/i.test(s))) continue;
    if (credentialCommand(c.name, c.subcommand)?.method === method && find(c.name))
      choices.add([c.name, ...c.subcommand].join(" "));
  }
  if (choices.size !== 1 || find(name)) return;
  return [...choices][0];
}

export const entryHint = (name: string, entry: string) =>
  `PATH 里没有独立的 ${name}。同一凭据还登记了 ${entry}，先用 ${entry} --help 核对是否支持所需操作和参数。不要自行安装、切换登录或照搬原命令。`;

export function commandEntryNotes(env?: NodeJS.ProcessEnv) {
  const find = programLookup(env);
  const notes = new Map<string, string>();
  for (const { provides } of credentialMethods()) {
    if (!provides.commands.some(c => c.subcommand?.length)) continue;
    const name = provides.commands.find(c => !c.subcommand && !c.hosts)?.name;
    if (!name) continue;
    const entry = relatedEntry(name, find);
    if (entry) notes.set(name, entry);
  }
  return notes;
}

export const entryNotes = (entries: Map<string, string>) =>
  [...entries].map(([name, entry]) => "- " + entryHint(name, entry) + "\n").join("");
