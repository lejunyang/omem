import { execFile } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { App, AppEvent } from "../../../core/app.ts";
import { withAgentPath } from "../../../core/tools.ts";
import { applyVerdicts } from "../../base/diagnostics/health.ts";
import { all, one } from "../../../core/db.ts";
import { allProfiles } from "../../../core/config.ts";
import { addRunEvent } from "../run/runs.ts";
import { digest, executableName } from "./operation-policy.ts";
import { gatePaths } from "./command-gate.ts";
import { remoteGit } from "../git/git-command.ts";
import { agentToolEnv } from "../../../agents/tool-cli.ts";

export const GATE_PROFILE_FIX = "运行 omem setup shell-gate：它在 bash、zsh 的启动文件末尾写一段只在 omem 的 Agent 里生效的 PATH 设置，写完逐个检查。然后重新开始 Agent 会话。";
const WHY = "常见原因是登录 shell 的配置文件把别的目录插到了 PATH 最前面。";
const TITLE = "受管命令缺少拦截记录";

function managedNames(dir: string) {
  try { return new Set(readdirSync(dir).map(executableName)); } catch { return new Set<string>(); }
}

/** Check the login PATH of bash and zsh (where installed), not the service's PATH. No command is run, and no profile is edited. */
export async function commandGateCheck(app: App) {
  if (process.platform === "win32") return { status: "skipped", message: "Windows 未检查登录 shell 的配置。" };
  const dir = gatePaths(app.home).guarded;
  const names = [...managedNames(dir)];
  if (!names.length) return { status: "skipped", message: "本机还没有受管命令垫片。" };
  // In zsh, assigning to "path" replaces PATH and breaks every lookup after the first.
  const script = 'for name; do omem_resolved=$(command -v -- "$name") || omem_resolved=; printf "\\036%s\\t%s\\n" "$name" "$omem_resolved"; done';
  const profiles = allProfiles(app.config);
  const profile = profiles.find(p => p.id === (app.config.agents.roles.assistant ?? app.config.agents.default));
  const env = withAgentPath({ ...process.env, ...profile?.env, ...agentToolEnv(app.home, app.baseUrl, "", dir) });
  const expected = realpathSync(dir);
  const bad: string[] = [], good: string[] = [], mismatched = new Set<string>();
  for (const shell of ["bash", "zsh"]) {
    let stdout: string;
    try { ({ stdout } = await promisify(execFile)(shell, ["-lc", script, "omem-check", ...names], { timeout: 5000, env })); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      bad.push(`${shell}（启动失败或超时）`);
      continue;
    }
    const resolved = new Map(stdout.split("\n").filter(l => l.startsWith("\x1e")).map(l => {
      const i = l.indexOf("\t");
      return [l.slice(1, i), l.slice(i + 1)];
    }));
    const missed = names.filter(name => {
      try { return dirname(realpathSync(resolved.get(name) ?? "")) !== expected; } catch { return true; }
    });
    if (missed.length) { bad.push(`${shell}（${missed.join("、")}）`); missed.forEach(n => mismatched.add(n)); }
    else good.push(shell);
  }
  if (!bad.length && !good.length) return { status: "skipped", message: "没有找到 bash 或 zsh。" };
  return mismatched.size ? { status: "warning", mismatched: [...mismatched], message: `这些登录 shell 没有解析到 omem 的命令垫片：${bad.join("；")}。命令规则、审批和录像可能都没有生效。${WHY}\n${GATE_PROFILE_FIX}` }
    : bad.length ? { status: "skipped", message: `无法检查：${bad.join("；")}。${good.length ? `${good.join("、")} 能找到 omem 的命令垫片。` : ""}` }
    : { status: "ok", message: `${good.join("、")} 登录 shell 能找到 omem 的受管命令垫片。` };
}

// A conservative shell scan, not a shell interpreter. Only executable positions count, including
// after a pipeline/chain separator and a literal script given to sh -c or bash -lc.
function shellCommands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [], word = "", started = false, redirect = false, quote = "";
  const finishWord = () => {
    if (started && !redirect) words.push(word);
    if (started) redirect = false;
    started = false;
    word = "";
  };
  const finish = () => { finishWord(); if (words.length) out.push(words); words = []; redirect = false; };
  for (let i = 0; i < Math.min(32_000, line.length); i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < line.length && /["\\$`]/.test(line[i + 1])) word += line[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; started = true; }
    else if (ch === "\\" && i + 1 < line.length) { word += line[++i]; started = true; }
    else if (ch === "#" && !started) {
      const end = line.indexOf("\n", i);
      if (end < 0) break;
      finish(); i = end;
    } else if (";|&()\n".includes(ch)) finish();
    else if (ch === ">" || ch === "<") {
      if (line[i + 1] === ch && ch === "<") return out; // Here-doc bodies are not commands.
      if (!/^\d+$/.test(word)) finishWord();
      else { word = ""; started = false; }
      if (line[i + 1] === "&") i++;
      redirect = true;
    } else if (/\s/.test(ch)) finishWord();
    else { word += ch; started = true; }
  }
  if (!quote) finish();
  return out;
}

function namesIn(words: string[], managed: ReadonlySet<string>, depth: number): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i++];
    const name = executableName(word);
    if (/^\w+=/.test(word) || ["!", "then", "else", "do", "if", "while", "until"].includes(word)) continue;
    if (["command", "env", "exec"].includes(name)) {
      if (name === "command" && /^-[^\s]*[vV]/.test(words[i] ?? "")) return [];
      while (words[i]?.startsWith("-")) {
        const flag = words[i++];
        if (flag === "--") break;
        if (name === "env" && (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir")) i++;
      }
      continue;
    }
    // Local git (status, worktree list…) is run by the wrapper itself without asking omem: only calls to a remote are seen there.
    if (managed.has(name)) return name === "git" && !remoteGit(words.slice(i)) ? [] : [name];
    if (depth > 0 && ["bash", "sh", "zsh", "dash", "ksh"].includes(name)) {
      while (words[i]?.startsWith("-")) {
        if (/^-[^-]*c/.test(words[i++])) return shellCommands(words[i] ?? "").flatMap(cmd => namesIn(cmd, managed, depth - 1));
      }
    }
    return [];
  }
  return [];
}

/** "which X && X …" where the lookup printed no path for X: whether X ran cannot be told, and most likely it is not installed. */
function notFound(commands: string[][], output: string) {
  const asked = commands.flatMap(words => ["which", "type", "hash"].includes(words[0]!) ? words.slice(1) : words[0] === "command" && /^-[vV]/.test(words[1] ?? "") ? words.slice(2) : []);
  const found = new Set(output.split("\n").flatMap(line => /(?:^|\s)\/(?:\S*\/)?([^\s\/]+)\s*$/.exec(line)?.[1] ?? []).map(executableName));
  return new Set(asked.map(executableName).filter(name => !found.has(name)));
}

type Call = { id?: string; status?: string; kind?: string; title?: string; input?: unknown; output?: unknown };
type Watch = { managed: Set<string>; finished: Set<string>; calls: Map<string, Call>; seen: Map<string, number>; expected: Map<string, number>;
  startedAt: string; credited: Set<number>; warned: boolean };
const watching = new WeakMap<App, Map<string, Watch>>();

/** Watch the run, not the token: a reused ACP session keeps its old token on the next turn. */
export function watchCommandGate(app: App, runId: string, dir: string | null) {
  let byRun = watching.get(app);
  if (!dir) {
    byRun?.delete(runId);
    return () => {};
  }
  if (!byRun) {
    const runs = new Map<string, Watch>();
    watching.set(app, byRun = runs);
    app.events.on("event", (e: AppEvent) => {
      if (e.type === "run" && e.status !== "running") runs.delete(e.runId);
    });
  }
  if (!byRun.has(runId)) byRun.set(runId, { managed: managedNames(dir), finished: new Set(), calls: new Map(), seen: new Map(), expected: new Map(),
    startedAt: new Date().toISOString(), credited: new Set(), warned: false });
  return () => { byRun.delete(runId); };
}

/** Count authenticated requests, even when a command was denied or failed. ACP rejections don't start a process. */
export function sawCommandGate(app: App, runId: string | null, command: string) {
  const w = runId && watching.get(app)?.get(runId);
  if (w && w.managed.has(executableName(command))) {
    const name = executableName(command);
    w.seen.set(name, (w.seen.get(name) ?? 0) + 1);
  }
}

const vector = (v: unknown): v is string[] => Array.isArray(v) && v.every(a => typeof a === "string");
function commandOf(call: Call) {
  const raw = call.input as { command?: unknown; cmd?: unknown; executable?: string; argv?: unknown; args?: unknown } | undefined;
  const command = raw?.command ?? raw?.cmd ?? (raw?.executable ? [raw.executable, ...(vector(raw.argv) ? raw.argv : vector(raw.args) ? raw.args : [])] : raw?.argv) ?? call.input;
  return vector(command) || typeof command === "string" ? command : call.title ?? "";
}

// After a service restart ACP can finish a call whose start and gate receipt belonged to
// the previous process. Only credit the same call, run, program and arguments, once.
async function allowedBeforeReconnect(app: App, runId: string, watch: Watch, id: string, command: string | string[], direct: string[]) {
  // Bound the lookback for late completions in long sessions. Missing evidence
  // leaves the normal bypass check in force.
  const recent = await all<{ at: string; data: string }>(app.db, `select at, data from run_events
    where run_id=? and type='tool' order by seq desc limit 64`, runId);
  const start = recent.find(row => {
    const event = JSON.parse(row.data) as Call;
    return row.at <= watch.startedAt && event?.id === id && (event.status === "pending" || event.status === "in_progress")
      && JSON.stringify(commandOf(event)) === JSON.stringify(command);
  });
  if (!start) return false;
  // An agent sometimes reports the start shortly after its shell contacted us.
  const since = new Date(Date.parse(start.at) - 5000).toISOString();
  const hash = digest(direct.slice(1));
  return (await all<{ id: number; detail: string }>(app.db, `select id, detail from audit_events where action='command.allow'
    and target=? and at>=? and at<=? order by id desc limit 128`, executableName(direct[0]), since, watch.startedAt)).some(row => {
    const receipt = JSON.parse(row.detail);
    if (watch.credited.has(row.id) || receipt?.runId !== runId || receipt.argsHash !== hash) return false;
    watch.credited.add(row.id);
    return true;
  });
}

export async function noteCommandGateEvent(app: App, runId: string, type: string, data: unknown) {
  if (type !== "tool") return;
  const w = watching.get(app)?.get(runId);
  if (!w || w.warned || !w.managed.size) return;
  const e = data as Call | null;
  if (!e?.id || w.finished.has(e.id)) return;
  const previous = w.calls.get(e.id);
  const call = { ...previous, ...e, kind: e.kind ?? previous?.kind, input: e.input ?? previous?.input };
  if (call.kind !== "execute") return;
  if (e.status !== "completed" && e.status !== "failed") { w.calls.set(e.id, call); return; }
  w.calls.delete(e.id);
  w.finished.add(e.id);
  const command = commandOf(call);
  const words = vector(command) ? [command] : shellCommands(command);
  const absent = typeof command === "string" ? notFound(words, String(call.output ?? "")) : new Set<string>();
  const names = words.flatMap(cmd => namesIn(cmd, w.managed, 3)).filter(name => !absent.has(name));
  if (!names.length) return;
  // With no output ACP only tells us the attempt failed. In particular, a backend may
  // block the wrapper's loopback connection before the program starts. Consume any gate
  // receipts for the failed call, without counting unconfirmed attempts against a retry.
  if (e.status === "failed" && (!call.output || /\[omem\].*(?:连不上时不执行|没有 omem 运行的令牌|没有放行命令)/.test(String(call.output)))) {
    for (const name of names) {
      const n = w.expected.get(name) ?? 0;
      if (n < (w.seen.get(name) ?? 0)) w.expected.set(name, n + 1);
    }
    return;
  }
  if (!previous && names.length === 1 && (vector(command) || command.length <= 32_000)) {
    // Filters in a pipeline aren't part of the managed program's argv. Never
    // use one approval to explain several managed commands or an indirect call.
    const direct = words.find(cmd => executableName(cmd[0]) === names[0] && namesIn(cmd, w.managed, 0).length === 1);
    if (direct && await allowedBeforeReconnect(app, runId, w, e.id, command, direct)) return;
  }
  for (const name of names) w.expected.set(name, (w.expected.get(name) ?? 0) + 1);
  const missing = [...new Set(names)].filter(name => {
    const seen = w.seen.get(name) ?? 0;
    // With partial coverage, allow a one-call discrepancy (e.g. a conditional branch not taken).
    return (w.expected.get(name) ?? 0) - seen >= (seen ? 2 : 1);
  });
  if (!missing.length) return;
  w.warned = true;
  if (await one(app.db, "select 1 from run_events where run_id = ? and type = 'status' and json_extract(data, '$.kind') = 'command-gate-bypass' limit 1", runId)) return;
  const pipeline = typeof command === "string" && command.includes("|");
  const hint = pipeline ? "这条命令带管道，末尾的程序成功不代表前面的命令执行过。先查输出里有没有“连不上时不执行”，再查登录 shell 的 PATH。" : WHY;
  const text = `这一轮的受管命令（${missing.join("、")}）缺少对应的拦截记录，命令规则、审批和录像可能没有生效。${hint}\n${GATE_PROFILE_FIX}`;
  await addRunEvent(app, runId, "status", { kind: "command-gate-bypass", text, commands: missing });
  await applyVerdicts(app, [{ kind: "command-gate-bypass", bad: true, title: TITLE, body: text }], 1, { repeatDaily: true });
}
