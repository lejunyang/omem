import { TAPE_FILE_SCRIPT } from "../../../loops/improve/evals/tape-files.ts";
import { pathToFileURL } from "node:url";
import { standardCommandLogins } from "../sandbox/own-sandbox.ts";
import { remoteGit } from "../git/git-command.ts";
import { commandDeclarations, type CredentialCommand } from "../credentials/credential-registry.ts";
import { commandArgsMatch, currentRules } from "../commands/operation-policy.ts";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, COMMAND_TIMEOUT_SEC } from "../../../core/util.ts";

/** Characters of stdout and of stderr a wrapper sends for a recorded run (evals/tape.ts ENTRY_MAX): the beginning of a longer output. */
const TAPE_KEEP = 200_000;
/** Exit code of a refused, held or unchecked command (“found but cannot be run”). */
export const GATE_EXIT = 126;
/** Wrappers nested deeper than this (a wrapper's command starting a wrapper again) are taken as a loop. */
const GATE_MAX_DEPTH = 8;
/** The same call (run, command, arguments) more often than this within a minute is taken as a loop. */
const GATE_BURST = 60;
const bursts = new Map<string, number[]>();

/**
 * Whether this call to the command gate repeats too fast to be anything but a process starting
 * itself again. A backstop behind the wrapper's own checks: each loop level is a process waiting
 * on omem, so an unchecked one fills the machine within minutes.
 */
export function gateBurst(key: string, at = Date.now()): false | "first" | "again" {
  const recent = (bursts.get(key) ?? []).filter(t => at - t < 60_000);
  recent.push(at);
  bursts.set(key, recent.slice(-(GATE_BURST + 1)));
  if (bursts.size > 2000) for (const [k, v] of bursts) if (!v.some(t => at - t < 60_000)) bursts.delete(k);
  return recent.length <= GATE_BURST ? false : recent.length === GATE_BURST + 1 ? "first" : "again";
}
const win = process.platform === "win32";

export function gatePaths(home: string) {
  const bin = join(home, "bin");
  return { bin, guarded: join(bin, "guarded"), script: join(bin, "command-gate.mjs") };
}

/** A command name as rules and wrappers compare it (Windows does not tell case apart). */
export const norm = (name: string) => (win ? name.toLowerCase() : name);

/**
 * Git subcommands a remote-only declaration may name: those that only ever talk to a remote, and `archive`, which
 * `remoteGit` counts only with `--remote` (a local archive stays local). Not `remote update` or `submodule update`.
 */
const REMOTE_GIT = new Set(["push", "fetch", "pull", "clone", "ls-remote", "archive"]);
/**
 * A declaration of `git` that covers only calls to a remote (a credential that logs git in to some host): local
 * git (status, commit, diff) never needs a login, so the wrapper keeps running it on the spot without asking omem,
 * as it does with no declaration. A declaration of all of git, or with a judge, still sends every call to omem.
 */
export function remoteOnlyGit(c: Pick<CredentialCommand, "subcommand" | "judge">) {
  return !c.judge && !!c.subcommand && REMOTE_GIT.has(c.subcommand[0]!);
}

const gateRules = (app: App) => currentRules(app).flatMap(r => r.enabled && r.match.kind === "command" ? [{ ...r.match, command: r.match.executable, action: r.action }] : []);
function gateNames(sandbox: boolean, rules: { command: string }[], declared: string[]) {
  return [...new Set([...(sandbox ? ["git", "aad", ...standardCommandLogins.keys()] : []), ...declared, ...rules.map(r => norm(r.command.trim())).filter(Boolean)])];
}

/** Names added by the sandbox and the active rules, independent of credential declarations. */
export const sandboxGateNames = (app: App) => gateNames(true, gateRules(app), []);

/**
 * The wrappers for the current rules and credential declarations under <home>/bin/guarded (stale ones removed); returns that
 * directory, or null when neither supplies a command.
 */
export function syncCommandGate(home: string, rules: ({ command: string; args?: string } & Parameters<typeof commandArgsMatch>[0])[], sandbox = false, configured: CredentialCommand[] = []): string | null {
  const { guarded, script } = gatePaths(home);
  const declarations = commandDeclarations(configured);
  const declared = [...new Set(declarations.map(c => norm(c.name)))];
  const names = gateNames(sandbox, rules, declared);
  if (!names.length) {
    if (existsSync(guarded)) rmSync(guarded, { recursive: true, force: true });
    return null;
  }
  try {
    mkdirSync(guarded, { recursive: true });
    const onlineOnly = new Set([...configured, ...declarations.filter(c => c.judge || c.describe)].map(c => norm(c.name)));
    const offline = [...new Set([...declared, ...(sandbox ? ["git"] : [])])].filter(name => !onlineOnly.has(name)).map(name => [name, rules.filter(r => norm(r.command) === name).map(r => ({
      action: r.action, subcommand: r.subcommand, argv: r.argv, argsRegex: r.argsRegex ?? r.args,
    }))]);
    const localGit = offline.some(([name]) => name === "git") && !declarations.some(c => norm(c.name) === "git" && !remoteOnlyGit(c));
    writeIfChanged(script, GATE_SCRIPT.replace("/*sandbox*/false", String(sandbox)).replace("/*local git*/false", String(localGit)).replace("/*credential rules*/[]", () => JSON.stringify(offline)));
    const node = process.execPath;
    if (sandbox && !win) {
      const dispatch = join(guarded, "..", "dispatch.mjs");
      writeIfChanged(dispatch, `#!/tmp/.omem-programs/node
(async () => {
  const { existsSync, realpathSync } = await import("node:fs");
  const { basename, join } = await import("node:path");
  const invoked = process.argv[1], name = basename(invoked);
  if (existsSync(join(${JSON.stringify(guarded)}, name))) {
    process.argv.splice(1, 1, ${JSON.stringify(script)}, name);
    await import(${JSON.stringify(pathToFileURL(script).href)});
  } else {
    const { createHash } = await import("node:crypto");
    const actual = realpathSync(invoked);
    if (name === basename(actual)) throw new Error("请使用 PATH 中声明的命令名调用受保护的程序");
    const key = createHash("sha256").update(actual).digest("hex");
    process.execve("/tmp/.omem-programs/native/" + key, [invoked, ...process.argv.slice(2)], process.env);
  }
})().catch(error => { process.stderr.write("[omem] " + error.message + "\\n"); process.exitCode = 126; });
`);
      chmodSync(dispatch, 0o755);
      const hint = join(guarded, "..", "git-askpass");
      writeIfChanged(hint, "#!/bin/sh\necho '远端登录由 omem 执行器使用，请通过 PATH 中的 git push、git fetch 等命令运行。' >&2\nexit 1\n");
      chmodSync(hint, 0o755);
    }
    const want = new Map<string, string>();
    for (const name of names) {
      // Git Bash runs the extensionless script; cmd.exe and PowerShell the .cmd.
      const sh = `#!/bin/sh\nexec "${node.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}" "${name}" "$@"\n`;
      if (sandbox) {
        const entry = JSON.stringify(script);
        const cli = JSON.stringify(name);
        want.set(name, `#!/tmp/.omem-programs/node\nprocess.argv.splice(1,1,${entry},${cli}); import(${JSON.stringify(pathToFileURL(script).href)});\n`);
        const python = join(guarded, "..", name + ".py");
        writeIfChanged(python, `#!/usr/bin/env python3\nimport os,sys\nos.execv("/tmp/.omem-programs/node", ["node", ${entry}, ${cli}] + sys.argv[1:])\n`);
        chmodSync(python, 0o755);
      } else want.set(name, sh);
      if (win) want.set(`${name}.cmd`, `@"${node}" "${script}" "${name}" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
    }
    for (const f of readdirSync(guarded)) if (!want.has(f)) rmSync(join(guarded, f), { force: true });
    for (const [f, text] of want) {
      writeIfChanged(join(guarded, f), text);
      if (!win) chmodSync(join(guarded, f), 0o755);
    }
    return guarded;
  } catch (e) {
    // Without the wrappers the rules would silently not apply: say so loudly.
    console.error("[omem] 没能写命令拦截的垫片，命令规则这次不生效：", (e as Error).message);
    return null;
  }
}

function writeIfChanged(file: string, text: string) {
  if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeFileSync(file, text);
}

/**
 * The wrapper's program (written to <home>/bin/command-gate.mjs): Node built-ins only. It asks omem,
 * then runs the real command found on PATH without the guarded directory, or exits 126. Anything
 * protected by an operation rule fails closed. Offline credential-only calls may proceed locally.
 */
export const GATE_SCRIPT = String.raw`// omem command gate: generated by omem (src/agents/command-gate.ts), rewritten when the rules change.
import { spawn } from "node:child_process";
import * as tapeFs from "node:fs";
import * as tapePaths from "node:path";
const { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } = tapeFs;
const { delimiter, dirname, extname, join, resolve } = tapePaths;
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { StringDecoder } from "node:string_decoder";

const isolated = /*sandbox*/false;
const localGit = /*local git*/false;
const remoteGit = ${remoteGit.toString()};
const DENIED = 126;
const name = process.argv[2] || "";
const args = process.argv.slice(3);
const win = process.platform === "win32";
// A wrapper that ends up starting a wrapper again (its own file under another path, another data
// directory's wrappers, a mount) would recurse without end, one process per level. Stop before asking omem.
const depth = Number(process.env.OMEM_GATE_DEPTH) || 0;
// The program a wrapper started may be a forwarder that skips only itself and execs the next "name" on PATH,
// which is this wrapper again. When the wrapper that started it is still our parent and is running exactly
// this call (read from /proc, so not where that is missing), omem already allowed it: run the next program
// on PATH after the ones tried, without asking again.
function sameCallAsParent() {
  try {
    const parent = tapeFs.readFileSync("/proc/" + process.ppid + "/cmdline", "utf8").split("\0");
    if (parent.at(-1) === "") parent.pop();
    const self = tapeFs.realpathSync(fileURLToPath(import.meta.url));
    const at = parent.findIndex(a => a.endsWith("command-gate.mjs") && (() => { try { return tapeFs.realpathSync(a) === self; } catch { return false; } })());
    if (at < 0) return false;
    const call = parent.slice(at + 1);
    return call.length === args.length + 1 && call[0] === name && args.every((a, i) => call[i + 1] === a);
  } catch { return false; }
}
function triedBefore() {
  try {
    const t = JSON.parse(process.env.OMEM_GATE_TRIED || "null");
    return t && t.name === name && Array.isArray(t.files) ? t.files.filter(f => typeof f === "string") : [];
  } catch { return []; }
}
const reentered = process.env.OMEM_GATE_SPAWN === name + ":" + process.ppid;
const forwarded = reentered && !win && sameCallAsParent();
const tried = forwarded ? triedBefore() : [];
if ((reentered && !forwarded) || depth >= ${GATE_MAX_DEPTH}) {
  process.stderr.write("[omem] 命令 " + name + " 经 omem 的命令拦截垫片又启动了垫片自己（嵌套 " + (depth + 1) + " 层），可能在循环启动，不执行。\n");
  process.exit(DENIED);
}
const guarded = join(dirname(fileURLToPath(import.meta.url)), "guarded");
function canonicalPath(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}
const same = (a, b) => {
  const left = canonicalPath(a), right = canonicalPath(b);
  return win ? left.toLowerCase() === right.toLowerCase() : left === right;
};
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";

function fail(message) {
  process.stderr.write("[omem] " + message + "\n");
  process.exit(DENIED);
}

// Any omem wrapper (this one under another path, or another data directory's): a small file that runs command-gate.mjs.
function isWrapper(f, size) {
  if (size > 4096) return false;
  let fd;
  try {
    fd = openSync(f, "r");
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    return buf.toString("utf8").includes("command-gate.mjs");
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

function realCommand() {
  const dirs = (process.env[pathKey] || "").split(delimiter).filter((d) => d && !same(d, guarded));
  const exts = win ? (extname(name) ? [""] : (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)) : [""];
  for (const d of dirs) {
    for (const e of exts) {
      const f = join(d, name + e);
      try {
        const st = statSync(f);
        if (!st.isFile() || same(f, join(guarded, name + e)) || isWrapper(f, st.size) || tried.some(t => same(f, t))) continue;
        accessSync(f, win ? constants.F_OK : constants.X_OK);
        return f;
      } catch {}
    }
  }
  return null;
}

const credentialRules = new Map(/*credential rules*/[]);
const argsMatch = ${commandArgsMatch.toString()};
function offline(message) {
  if (isolated || process.env.OMEM_EVAL_REPLAY || process.env.OMEM_GUEST_SPEC) fail(message);
  const rules = credentialRules.get(win ? name.toLowerCase() : name);
  try {
    if (rules && !rules.some(rule => argsMatch(rule, args, (pattern, input) => {
      if (input.length > 8192) throw new Error("匹配参数过长");
      return runInNewContext("new RegExp(pattern).test(input)", { pattern, input }, { timeout: 25 });
    }))) return { decision: "allow" };
  } catch {}
  fail(message);
}

async function request(path, data, timeout) {
  const url = new URL(path, process.env.OMEM_URL);
  const body = JSON.stringify(data);
  const http = await import(url.protocol === "https:" ? "node:https" : "node:http");
  return new Promise((ok, reject) => {
    const req = http.request(url, { method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: "Bearer " + process.env.OMEM_TOKEN,
    } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", d => text += d);
      res.on("error", reject);
      res.on("end", () => { let value; try { value = JSON.parse(text); } catch {} ok({ status: res.statusCode, value }); });
    });
    const expire = () => req.destroy(new Error("omem 请求超时"));
    let timer = setTimeout(expire, timeout);
    req.on("information", ({ statusCode }) => {
      if (statusCode !== 102 || !data.credentialExecution) return;
      clearTimeout(timer);
      timer = setTimeout(expire, ${((COMMAND_TIMEOUT_SEC + 600 + 20) * 2 + 60) * 1000});
    });
    req.once("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(body);
  });
}

const writeExecution = (stream, data) => new Promise(done => stream.write(Buffer.from(data, "base64"), done));
async function reportOutcome(code, output, streams) {
  try {
    // Also on success: some tools exit 0 and say "no permission" in their JSON (credential-outcome.ts).
    // The host may describe the call, judge its outcome and check the current lending path.
    const res = await request("/api/credentials/outcome", { command: name, args, code, output, cwd: process.cwd(), ...streams }, 10_000);
    const reason = { denied: "没有这个资源的权限", expired: "登录已过期", unauthenticated: "需要重新登录" }[res.value?.reason];
    if (res.status !== 200) return {};
    if (res.value.retryUnknown) {
      try {
        const retry = await ask(false, true);
        if (!retry.original && retry.execution) return { execution: retry.execution, notice: retry.notice };
        return { notice: [retry.notice, res.value.notice].filter(Boolean).join(" ") };
      } catch { return { notice: res.value.notice }; }
    }
    // Failed for a reason omem did not recognize: a line on how the agent may say why (report_command_trouble).
    if (!reason) return typeof res.value?.notice === "string" ? { notice: res.value.notice } : {};
    let notice = res.value.notice;
    if (res.value.retryDenied) {
      // Go through the gate again; an outcome report itself never executes a command.
      try {
        const retry = await ask(true);
        if (retry.execution) return { execution: retry.execution, notice: retry.notice };
        notice = retry.message || retry.notice;
      } catch { notice = "没有拿到借用结果。"; }
    }
    return { notice: reason + (res.value.applyUrl ? "，可前往 " + res.value.applyUrl : "") + "。" + (notice || "") };
  } catch { return {}; }
}

// Any other command of a run that may say why one failed (report_command_trouble): omem is told when it
// fails, with the end of what it printed, and may answer with a line for the agent.
async function reportFailed(code, output) {
  try {
    const res = await request("/api/command-gate/failed", { command: name, args, cwd: process.cwd(), code, output: output.slice(-${COMMAND_OUTPUT_LIMIT}) }, 5000);
    return res.status === 200 && typeof res.value?.notice === "string" ? { notice: res.value.notice } : {};
  } catch { return {}; }
}

// A recorded run (evals/tape.ts): what the command printed goes to omem when it ends, so a later
// evaluation can answer the same call from it. The beginning is kept when the output is very long.
const TAPE_KEEP = ${TAPE_KEEP};
${TAPE_FILE_SCRIPT}
const startedAt = Date.now();
let watchedFiles = [];
function taper() {
  const kept = { 1: "", 2: "" }, decoders = { 1: new StringDecoder("utf8"), 2: new StringDecoder("utf8") };
  let cut = false;
  return {
    add(fd, bytes) {
      if (kept[fd].length >= TAPE_KEEP) { cut = true; return; }
      kept[fd] += decoders[fd].write(bytes);
      if (kept[fd].length > TAPE_KEEP) { kept[fd] = kept[fd].slice(0, TAPE_KEEP); cut = true; }
    },
    async send(code) {
      for (const fd of [1, 2]) {
        const end = decoders[fd].end();
        if (end && kept[fd].length >= TAPE_KEEP) cut = true;
        else kept[fd] += end;
      }
      const files = captureTapeFiles(watchedFiles);
      try { await request("/api/command-gate/tape", { command: name, args, code, stdout: kept[1], stderr: kept[2], cut, ms: Date.now() - startedAt, ...(files.length ? { files } : {}) }, 15_000); } catch {}
    },
  };
}

async function ask(retryDenied = false, retryUnknown = false) {
  if (!process.env.OMEM_URL || !process.env.OMEM_TOKEN) return offline("命令 " + name + " 受命令规则保护，这个环境里没有 omem 运行的令牌（OMEM_URL / OMEM_TOKEN），不执行。");
  let res;
  // A command no rule covers may run offline when omem says nothing within seconds; where offline() always refuses
  // (a sandbox, a replay) there is nothing to fall back to, so it waits as long as for a rule. omem's 102 extends either wait.
  const quick = !isolated && !process.env.OMEM_EVAL_REPLAY && !process.env.OMEM_GUEST_SPEC && credentialRules.get(win ? name.toLowerCase() : name)?.length === 0;
  try {
    res = await request("/api/command-gate", { command: name, args, cwd: process.cwd(), credentialExecution: true, stream: isolated, ...(retryDenied && { retryDenied }), ...(retryUnknown && { retryUnknown }),
      ...(name === "aad" && process.env.AAD_CDP_PORT && { desktopPort: Number(process.env.AAD_CDP_PORT) }),
      approver: process.env.OMEM_APPROVER, reason: process.env.OMEM_REASON }, quick ? 5000 : 310_000);
  } catch (e) {
    // EPERM / EACCES on connecting: the place the command runs in may not open connections (a backend's own
    // command sandbox without network), which is not a refusal; the same command with network goes through.
    const blocked = e.code === "EPERM" || e.code === "EACCES";
    if (retryDenied || retryUnknown) throw e;
    return offline("连不上 omem：" + e.message + "。命令 " + name + " 受命令规则保护，连不上时不执行。"
      + (blocked ? "这是运行命令的环境不让联网（多半是命令沙箱），不是没有权限：这条命令要连本机的 omem，按你那边的办法申请联网权限（或在沙箱外运行）后原样重试。" : ""));
  }
  if (res.status !== 200 || typeof res.value?.decision !== "string") {
    const message = "omem 没有放行命令 " + name + "：" + (res.value?.error || "HTTP " + res.status);
    if (retryDenied || retryUnknown) throw new Error(message);
    fail(message);
  }
  return res.value;
}

let local = false;
if (localGit && name === "git" && !remoteGit(args)) {
  try {
    local = !(credentialRules.get("git") || []).some(r => argsMatch(r, args, (pattern, input) =>
      input.length > 8192 || runInNewContext("new RegExp(pattern).test(input)", { pattern, input }, { timeout: 25 })));
  } catch { /* Ask the host if the local check cannot decide. */ }
}
// aad on a display this run started itself (a private Xvfb in a study trial): its socket is in the sandbox's
// own /tmp, where the person's desktop is not, so it runs here on that display. Asking omem would hand the call
// to the desktop executor, which drives the person's desktop, not the one the run is looking at.
function ownDisplay() {
  const n = /^:(\d+)(?:\.\d+)?$/.exec(process.env.DISPLAY || "")?.[1];
  try { return !win && !!n && statSync("/tmp/.X11-unix/X" + n).isSocket(); } catch { return false; }
}
const privateDisplay = isolated && name === "aad" && ownDisplay();
const v = forwarded || (!process.env.OMEM_GUEST_SPEC && (local || privateDisplay)) ? { decision: "allow" } : await ask();
if (v.decision !== "allow") fail(v.message || "omem 的命令规则不允许执行 " + name + "。");
if (v.notice) process.stderr.write("[omem] " + v.notice + "\n");
const tape = v.tape ? taper() : null;
const watch = !!v.watch && !v.report;
// Told to omem before the wrapper gives up after omem allowed the command (not found, would not start, executor error).
async function failSeen(code, message) {
  if (watch || v.report && code === 127) {
    const seen = await reportFailed(code, "[omem] " + message + "\n");
    if (seen.notice) process.stderr.write("[omem] " + seen.notice + "\n");
  }
  fail(message);
}
if (v.execution) {
  if (v.execution.files) restoreTapeFiles(v.execution.files, process.cwd(), v.restore);
  await Promise.all([writeExecution(process.stdout, v.execution.stdout), writeExecution(process.stderr, v.execution.stderr)]);
  if (tape) {
    tape.add(1, Buffer.from(v.execution.stdout, "base64"));
    tape.add(2, Buffer.from(v.execution.stderr, "base64"));
    await tape.send(v.execution.code);
  }
  process.exit(v.execution.code);
}
if (tape) watchedFiles = watchTapeFiles(args, process.cwd());
// A read eligible for a retry holds its first result, so a successful loan can replace it.
// Fall back to streaming very large results rather than retaining them in memory or truncating them.
let held = v.retryRead ? [] : null, heldBytes = 0;
const destination = fd => fd === 1 ? process.stdout : process.stderr;
function flushHeld() {
  for (const [fd, bytes] of held || []) destination(fd).write(bytes);
  held = null;
}
function emit(fd, bytes) {
  if (held) {
    heldBytes += bytes.length;
    if (heldBytes <= ${COMMAND_FULL_OUTPUT_LIMIT}) { held.push([fd, bytes]); return true; }
    flushHeld();
  }
  return destination(fd).write(bytes);
}
async function finishOutcome(code, output) {
  // A success too when omem asked (a report about this command waits for proof that it was right).
  // Only an unclassified nonzero exit can need the original streams for a fallback.
  const streams = held && code !== 0 ? {
    stdout: Buffer.concat(held.filter(([fd]) => fd === 1).map(([, bytes]) => bytes)).toString("base64"),
    stderr: Buffer.concat(held.filter(([fd]) => fd === 2).map(([, bytes]) => bytes)).toString("base64"),
  } : undefined;
  const result = v.report ? await reportOutcome(code, output, streams) : watch && (code !== 0 || v.watchOk) ? await reportFailed(code, output) : {};
  if (result.execution) {
    if (!held) process.stderr.write("[omem] 前面的输出来自发起人的登录，下面是借用登录后重查的结果。\n");
    held = null;
    if (result.notice) process.stderr.write("[omem] " + result.notice + "\n");
    const { stdout, stderr, code: finalCode } = result.execution;
    await Promise.all([writeExecution(process.stdout, stdout), writeExecution(process.stderr, stderr)]);
    if (tape) {
      const finalTape = taper();
      finalTape.add(1, Buffer.from(stdout, "base64")); finalTape.add(2, Buffer.from(stderr, "base64"));
      await finalTape.send(finalCode);
    }
    return finalCode;
  }
  flushHeld();
  if (result.notice) process.stderr.write("[omem] " + result.notice + "\n");
  if (tape) await tape.send(code);
  return code;
}
const stdio = v.report || tape || watch ? ["inherit", "pipe", "pipe"] : "inherit";
if (v.permit) {
  const url = new URL("/api/command-gate/stream/" + encodeURIComponent(v.permit), process.env.OMEM_URL);
  const http = await import(url.protocol === "https:" ? "node:https" : "node:http");
  const { once } = await import("node:events");
  const { createInterface } = await import("node:readline");
  const req = http.request(url, { method: "POST", headers: { "content-type": "application/x-omem-stdin", authorization: "Bearer " + process.env.OMEM_TOKEN } });
  let code, tail = "";
  try {
    const response = once(req, "response");
    req.flushHeaders();
    process.stdin.pipe(req);
    const [res] = await response;
    if (res.statusCode !== 200) {
      let error = "";
      for await (const part of res) error = (error + part).slice(-1000);
      throw new Error(error || "HTTP " + res.statusCode);
    }
    for await (const line of createInterface({ input: res })) {
      const [fd, data] = JSON.parse(line);
      if (fd === 0) { code = data; continue; }
      const stream = fd === 1 ? process.stdout : process.stderr;
      const bytes = Buffer.from(data, "base64");
      if (v.report || watch) tail = (tail + bytes.toString()).slice(-${COMMAND_OUTPUT_LIMIT});
      if (tape) tape.add(fd, bytes);
      if (!emit(fd, bytes)) await once(stream, "drain");
    }
    if (!Number.isInteger(code)) throw new Error("执行器连接中断");
  } catch (e) { flushHeld(); await failSeen(DENIED, "执行器：" + e.message); }
  finally { process.stdin.unpipe(req); process.stdin.pause(); req.destroy(); }
  process.exitCode = await finishOutcome(code, tail);
} else {
const file = isolated ? (name === "git" && !remoteGit(args) ? "/tmp/.omem-programs/git" : privateDisplay ? "/tmp/.omem-programs/aad" : null) : realCommand();
if (!file) await failSeen(127, "omem 放行了 " + name + "，但 PATH 里（除拦截目录外）找不到这个命令。");
let child;
const env = { ...process.env, OMEM_GATE_DEPTH: String(depth + 1), OMEM_GATE_SPAWN: name + ":" + process.pid,
  OMEM_GATE_TRIED: JSON.stringify({ name, files: [...tried, file] }) };
if (win && /\.(cmd|bat)$/i.test(file)) {
  const q = (s) => (s === "" || /[\s"&|<>^()%!,;=]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
  child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"' + [file, ...args].map(q).join(" ") + '"'], { stdio, env, windowsVerbatimArguments: true });
} else child = spawn(file, args, { stdio, env });
let output = "";
if (v.report || tape || watch) {
  for (const [fd, stream, destination] of [[1, child.stdout, process.stdout], [2, child.stderr, process.stderr]]) {
    const decoder = new StringDecoder("utf8");
    stream.on("data", chunk => {
      if (v.report || watch) output = (output + decoder.write(chunk)).slice(-${COMMAND_OUTPUT_LIMIT});
      if (tape) tape.add(fd, chunk);
      if (v.retryRead && !emit(fd, chunk)) {
        stream.pause();
        destination.once("drain", () => stream.resume());
      }
    });
    stream.on("end", () => { if (v.report || watch) output = (output + decoder.end()).slice(-${COMMAND_OUTPUT_LIMIT}); });
    if (!v.retryRead) stream.pipe(destination, { end: false });
  }
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  try {
    process.on(s, () => {
      try {
        child.kill(s);
      } catch {}
    });
  } catch {}
}
child.on("error", (e) => failSeen(127, "启动 " + file + " 失败：" + e.message));
child.on("close", async (code, signal) => {
  if (signal) {
    flushHeld();
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else {
    process.exitCode = await finishOutcome(code ?? 1, output);
  }
});
}
`;

/** The guarded directory for an agent process of this app (written now), or null. */
export function commandGateDir(app: App, sandbox = false) {
  const rules = gateRules(app);
  const commands = app.config.security.protectedCommands;
  const sandboxHome = join(app.home, "bin", "sandbox");
  if (sandbox || existsSync(sandboxHome)) {
    const dir = syncCommandGate(sandboxHome, rules, true, commands);
    if (!dir) throw new Error("无法准备沙箱命令垫片");
    if (sandbox) return dir;
  }
  return syncCommandGate(app.home, rules, false, commands);
}

/** `env` with the guarded directory first in PATH (whatever the key is spelled). */
export function withGatePath(env: Record<string, string | undefined>, dir: string | null) {
  if (!dir) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const rest = (env[key] ?? "").split(delimiter).filter((d) => d && norm(d) !== norm(dir));
  return { ...env, [key]: [dir, ...rest].join(delimiter), OMEM_COMMAND_GATE: dir };
}
