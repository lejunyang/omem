/**
 * `omem tool` in an agent's shell: arguments from the command line, and the environment a run's
 * agent process gets so the command speaks with that run's token (same tools and spaces as MCP).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** One JSON object, `key=value` pairs (a value that parses as JSON is JSON), or a file (`-` = stdin). */
export function toolArgs(rest: string[], file?: string): Record<string, unknown> {
  if (file) return object(readFileSync(file === "-" ? 0 : file, "utf8"));
  if (!rest.length) return {};
  if (rest.length === 1 && /^\s*\{/.test(rest[0])) return object(rest[0]);
  const out: Record<string, unknown> = {};
  for (const a of rest) {
    const i = a.indexOf("=");
    if (i <= 0) throw new Error(`参数要写成 键=值 或一个 JSON 对象：${a}`);
    const v = a.slice(i + 1);
    try { out[a.slice(0, i)] = JSON.parse(v); } catch { out[a.slice(0, i)] = v; }
  }
  return out;
}

function object(text: string) {
  const v = JSON.parse(text.trim() || "{}");
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("参数要是一个 JSON 对象");
  return v as Record<string, unknown>;
}

const here = dirname(fileURLToPath(import.meta.url));

function toolCliPath() {
  const cli = [resolve(here, "../cli.js"), resolve(here, "../cli.ts")].find(existsSync);
  if (!cli) throw new Error("找不到 omem 命令入口");
  return cli;
}

/** A shell backend may reuse a daemon's old environment. This private command binds one turn's access. */
export function boundToolCommand(dir: string, env: Record<string, string>) {
  const cli = toolCliPath();
  const file = join(dir, "omem.cjs");
  writeFileSync(file, `Object.assign(process.env, ${JSON.stringify(env)});\nprocess.argv = [process.execPath, ${JSON.stringify(cli)}, ...process.argv.slice(2)];\nimport(${JSON.stringify(pathToFileURL(cli).href)}).catch(e => { console.error(e.message); process.exitCode = 1; });\n`, { mode: 0o600, flag: "wx" });
  const quote = (s: string) => process.platform === "win32" ? `"${s.replaceAll('"', '""')}"` : `'${s.replaceAll("'", "'\\''")}'`;
  return { file, command: `${quote(process.execPath)} ${quote(file)}` };
}

/**
 * An `omem` on the agent's PATH that runs this very omem (same node, same code), whatever is
 * installed globally; written once under <home>/bin.
 */
function shimDir(home: string) {
  const cli = toolCliPath();
  const dir = join(home, "bin");
  const files: [string, string][] =
    process.platform === "win32"
      ? [["omem.cmd", `@"${process.execPath}" "${cli}" %*\r\n`]]
      : [["omem", `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`]];
  try {
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of files) {
      const f = join(dir, name);
      if (!existsSync(f) || readFileSync(f, "utf8") !== text) writeFileSync(f, text);
      if (process.platform !== "win32") chmodSync(f, 0o755);
    }
    return dir;
  } catch (e) {
    console.warn("[omem] 没能写 omem 命令垫片：", (e as Error).message);
    return null;
  }
}

function pathKey(platform: NodeJS.Platform) {
  return platform === "win32" ? Object.keys(process.env).find(k => k.toUpperCase() === "PATH") ?? "PATH" : "PATH";
}

/** Only the selected backend's search path belongs alongside the tool variables.
 * An empty or entirely relative override means no search directories, never the cwd or a host fallback. */
export function backendPath(env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const windows = platform === "win32", paths = windows ? win32 : posix;
  const value = env.PATH ?? (windows ? env.Path ?? Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] : undefined);
  if (value === undefined) return {};
  const dirs = value.split(paths.delimiter).filter(dir => paths.isAbsolute(dir) && (!windows || paths.parse(dir).root.length > 1));
  return { [pathKey(platform)]: dirs.join(paths.delimiter) };
}

/** A later merge with the gated PATH must not leave an ungated Windows spelling behind. */
export function backendEnv(env: Record<string, string>, platform: NodeJS.Platform = process.platform) {
  const path = backendPath(env, platform);
  if (!Object.keys(path).length || (platform !== "win32" && path.PATH === env.PATH)) return env;
  const result = { ...env };
  if (platform === "win32") for (const name of Object.keys(result)) if (name.toUpperCase() === "PATH") delete result[name];
  return Object.assign(result, path);
}

/**
 * Environment for an agent process of a run: its tool token, and `omem` on PATH. `gateDir`: the
 * command rules' wrappers (command-gate.ts), put in front of everything else.
 */
export function agentToolEnv(home: string, baseUrl: string, token: string, gateDir: string | null = null, profileEnv: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { ...profileEnv, OMEM_URL: baseUrl, OMEM_TOKEN: token };
  // Windows spells it Path; keep the one key the process already has.
  const key = pathKey(process.platform);
  const dir = shimDir(home);
  const profileKey = process.platform === "win32" ? Object.keys(profileEnv).find((k) => k.toUpperCase() === "PATH") : key;
  const profilePath = profileKey && profileEnv[profileKey];
  if (profileKey && profileKey !== key) delete env[profileKey];
  if (gateDir || dir) env[key] = [gateDir, dir, profilePath ?? process.env[key]].filter(Boolean).join(delimiter);
  if (gateDir) env.OMEM_COMMAND_GATE = gateDir;
  return env;
}
