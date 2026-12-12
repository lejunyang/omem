import { redactBody } from "../remote/redact.ts";
import { TAPE_FILE_SCRIPT } from "../evals/tape-files.ts";
/**
 * Command rules (docs/v2/command-gate.md): before an agent's process runs a protected command, a
 * wrapper of the same name in front of its PATH asks omem (`POST /api/command-gate`), which lets
 * it through, refuses it, or holds it for someone's approval on a card or the web page.
 *
 * Outside the Linux sandbox, interception relies on PATH. Sandboxed runs also cover installed
 * entry points with read-only mounts and use an authorized executor for credentialed commands.
 */
import { pathToFileURL } from "node:url";
import { standardCommandLogins } from "./own-sandbox.ts";
import { remoteGit } from "./git-command.ts";
import { credentialCommand, guestCredential, noteOwnerLent } from "./credential-outcome.ts";
import { availableLogin, judgeCredential, usableCredential } from "./credentials.ts";
import { answerOperationFact, credentialReadOnly, describeCall, describedCall, noteOperationFactHit, operationFactText, type DescribedOperation } from "./operation-facts.ts";
import { sandboxSupport } from "./sandbox.ts";
import { shownArgv } from "./command-args.ts";
import { commandDeclarations, type CredentialCommand } from "./credential-registry.ts";
import { auditOperation, commandArgsMatch, currentRules, decide, digest, executableName, fingerprint, operationWho, saveOperationRules, type Operation } from "./operation-policy.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { App } from "../core/app.ts";
import { operationRuleSchema, type CommandRule, type OperationRule } from "../core/config.ts";
import { all, one, run } from "../core/db.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, COMMAND_TIMEOUT_SEC, HttpError, now, truncate, webLink } from "../core/util.ts";
import { activeUser, findUser, identityOwner, larkOpenIdOf, listUsers, nameForOthers, OWNER, userName } from "../core/users.ts";
import { audit } from "../auth/permissions.ts";
import { addRunEvent, getRun } from "./runs.ts";
import { askNotice, cancelAsk, createAsk, getAsk, markAskSent, registerAskHandler, type Ask } from "./asks.ts";
import type { ToolContext } from "../kernel/tools/context.ts";
import { buildCard, cardText, closeInteraction, larkOwnerOpenId, recordInteraction, sendLark, updateLarkCard } from "../channels/lark-send.ts";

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
const norm = (name: string) => (win ? name.toLowerCase() : name);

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

/**
 * The wrappers for the current rules and credential declarations under <home>/bin/guarded (stale ones removed); returns that
 * directory, or null when neither supplies a command.
 */
export function syncCommandGate(home: string, rules: ({ command: string; args?: string } & Parameters<typeof commandArgsMatch>[0])[], sandbox = false, configured: CredentialCommand[] = []): string | null {
  const { guarded, script } = gatePaths(home);
  const declarations = commandDeclarations(configured);
  const declared = [...new Set(declarations.map(c => norm(c.name)))];
  const names = [...new Set([...(sandbox ? ["git", "aad", ...standardCommandLogins.keys()] : []), ...declared, ...rules.map(r => norm(r.command.trim())).filter(Boolean)])];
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
  if (isolated || process.env.OMEM_EVAL_REPLAY) fail(message);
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
        return retry.original ? { notice: retry.notice } : retry.execution ? { execution: retry.execution, notice: retry.notice } : {};
      } catch { return {}; }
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
  const quick = !isolated && !process.env.OMEM_EVAL_REPLAY && credentialRules.get(win ? name.toLowerCase() : name)?.length === 0;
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
const v = forwarded || local ? { decision: "allow" } : await ask();
if (v.decision !== "allow") fail(v.message || "omem 的命令规则不允许执行 " + name + "。");
if (v.notice) process.stderr.write("[omem] " + v.notice + "\n");
const tape = v.tape ? taper() : null;
const watch = !!v.watch && !v.report;
// Told to omem before the wrapper gives up after omem allowed the command (not found, would not start, executor error).
async function failSeen(code, message) {
  if (watch) {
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
  const streams = held ? {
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
const file = isolated ? (name === "git" && !remoteGit(args) ? "/tmp/.omem-programs/git" : null) : realCommand();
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
  const rules = currentRules(app).flatMap(r => r.enabled && r.match.kind === "command" ? [{ ...r.match, command: r.match.executable, action: r.action }] : []);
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

/** The first rule for this call, by order; none means it runs. */
export function matchCommandRule(rules: CommandRule[], command: string, args: string[]): { rule: CommandRule; index: number } | null {
  const line = args.join(" ");
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (norm(r.command) !== norm(command)) continue;
    let ok = !r.args;
    if (r.args) {
      try {
        ok = new RegExp(r.args).test(line);
      } catch {
        ok = true; // A pattern that no longer compiles guards everything rather than nothing.
      }
    }
    if (ok) return { rule: r, index: i };
  }
  return null;
}

export const commandLine = (command: string, args: string[]) => [command, ...args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))].join(" ");
function legacyArgs(args: string[]) {
  let sensitive = false;
  return args.slice(0, 16).map(arg => {
    const hideValue = sensitive;
    sensitive = /^--?(?:.*[-_])?(?:token|password|secret|authorization|cookie|key)$/i.test(arg);
    return hideValue || (!sensitive && !/^(?:--?)?[a-zA-Z][\w-]{0,15}$/.test(arg)) ? "…" : arg;
  });
}

function safeReason(reason?: string) {
  return truncate((reason ?? "").replace(/(?:bearer\s+|(?:token|password|secret|key)\s*[=:]\s*)[^\s,;]+/gi, "…"), 300);
}

/** Grants are per conversation, else per chain of runs (a wake continues its parent's chain). */
function chainOf(app: App, runId: string | null): string {
  if (!runId) return "none";
  let id = runId;
  for (let i = 0; i < 20; i++) {
    const r = one<{ input: string; parent_id: string | null }>(app.db, "select input, parent_id from runs where id = ?", id);
    if (!r) break;
    const input = safeJson(r.input) as { conversationId?: string; threadId?: string };
    const conv = input.conversationId ?? input.threadId;
    if (conv) return `conv:${conv}`;
    if (!r.parent_id) break;
    id = r.parent_id;
  }
  return `run:${id}`;
}

function safeJson(s: string | null | undefined): Record<string, unknown> {
  try {
    return (JSON.parse(s ?? "{}") as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

type Approver = { userId: string; lark: { id: string; idType: "open_id" | "user_id" } | null; name: string; why: string };

/** The omem user an approver entry names, by entry, id or name. */
function entryMatches(app: App, entry: string, wanted: string) {
  const w = wanted.trim().toLowerCase();
  if (entry.toLowerCase() === w) return true;
  const [kind, ...rest] = entry.split(":");
  const value = rest.join(":").trim().toLowerCase();
  if (kind === "owner") return w === "owner" || w === "本人" || w === userName(app, OWNER).toLowerCase();
  if (value === w) return true;
  if (kind === "user") {
    const u = findUser(app, rest.join(":"));
    return !!u && (u.name.toLowerCase() === w || (u.email ?? "").toLowerCase() === w);
  }
  return false;
}

async function resolveEntry(app: App, entry: string, why: string): Promise<Approver> {
  const owner = (reason: string): Approver => {
    const id = larkOwnerOpenId(app, "main");
    return { userId: OWNER, lark: id ? { id, idType: "open_id" } : null, name: "本人", why: reason };
  };
  if (entry === "owner") return owner(why);
  if (entry.startsWith("user:")) {
    const id = entry.slice(5);
    const u = findUser(app, id);
    if (!u || u.disabledAt) return owner(`找不到用户 ${id}，改由本人批准`);
    if (id === OWNER) return owner(why);
    const { larkOpenIdOf } = await import("../core/users.ts");
    const open = larkOpenIdOf(app, id);
    return { userId: id, lark: open ? { id: open, idType: "open_id" } : null, name: u.name, why };
  }
  const who = entry.slice(5).trim();
  try {
    const { resolveMention } = await import("../channels/lark-people.ts");
    const p = await resolveMention(app, who);
    if ("all" in p) return owner("审批人不能是所有人，改由本人批准");
    const { identityOwner } = await import("../core/users.ts");
    const user = identityOwner(app, "lark", p.userId);
    return { userId: user && findUser(app, user) && !findUser(app, user)!.disabledAt ? user : OWNER, lark: { id: p.userId, idType: p.userId.startsWith("ou_") ? "open_id" : "user_id" }, name: p.name || who, why };
  } catch (e) {
    return owner(`找不到飞书用户「${who}」（${truncate((e as Error).message, 80)}），改由本人批准`);
  }
}

async function approverFor(app: App, rule: CommandRule, nominated: string | undefined, caller: string): Promise<Approver> {
  if (rule.approver === "caller") {
    if (caller !== OWNER && !activeUser(findUser(app, caller))) throw new HttpError(403, "运行调用者没有有效的成员身份");
    return resolveEntry(app, caller === OWNER ? "owner" : "user:" + caller, "这次运行的调用者");
  }
  if (rule.approver !== "run") return resolveEntry(app, rule.approver, "规则指定的审批人");
  if (!nominated?.trim()) return resolveEntry(app, "owner", "运行没有用 OMEM_APPROVER 提名审批人，改由本人批准");
  const entry = rule.approvers.find((e) => entryMatches(app, e, nominated));
  if (!entry) return resolveEntry(app, "owner", `运行提名的「${truncate(nominated, 40)}」不在这条规则的审批人名单里，改由本人批准`);
  return resolveEntry(app, entry, `运行提名（OMEM_APPROVER=${truncate(nominated, 40)}）`);
}

/** What an ask of this kind keeps in its context. */
type OperationGrant = {
  browser?: BrowserGrant;
  judge?: string; judgeReason?: string; keyed?: boolean;
  /** The judge's "以后不再审批" and the choice that picks it (its index among the card's options). */
  remember?: Remember; rememberChoice?: number;
  operation?: DescribedOperation;
  effectChoices?: "guest" | "judge" | "owner-lend";
  /** The command's arguments as the approver sees them (secrets masked, command-args.ts). */
  shown?: string[];
  member: string;
  ruleId: string;
  egressFallback?: boolean;
  fieldSummary?: string;
  revision: number;
  kind: Operation["kind"];
  argsHash?: string;
  scope?: "once" | "run" | "always";
  runKey: string;
  ownerChoices: boolean;
  /** The owner may let the rest of this run's calls under the same rule through (a turn answering a colleague): no lasting rule change. */
  runChoice?: boolean;
  /** On the caller's card: who already approved this command on a pre-request's card, and why it still comes to them. */
  preApproved?: string;
  /** Approving also lends the owner's login for this call (credential-execution.ts ownerLendLine): what the card says about it. */
  ownerLend?: string;
  /** A write in a browser profile lent with each write asked (remote/lending.ts): its owner may let the rest of the run's through. */
  lendChoice?: boolean;
};
type GateContext = Partial<OperationGrant> & {
  handler: "command-gate";
  key: string;
  chain: string;
  command: string;
  args: string[];
  cwd: string;
  rule: number;
  reuse: CommandRule["reuse"];
  expireHours: number;
  note: string;
  reason: string;
  approverName: string;
  approverWhy: string;
  lark: Approver["lark"];
  callerOnly?: boolean;
  ownerLark: string | null;
  /** Until when the card can be answered. */
  expiresAt: string;
  /** Until when an approval lets the command through (set when approved). */
  grantUntil?: string;
  used?: number;
  /** An approval the agent asked for in advance, on a card in the business chat (request_command_approval). */
  pre?: PreRequest;
  /** On the pre-request's card once the command went through: whose login ran it, or where it went next. */
  outcome?: string;
};

/** Who may answer a pre-request's card, where it was posted, and the calls one click approves (each runs once). */
type PreRequest = {
  approvers: { userId: string; name: string; lark: string; larkIds: string[] }[];
  title: string;
  summary: string;
  chatId: string;
  bot: string | null;
  /** Absent on cards made before sets: the card's own command, args hash and directory are its one call. */
  commands?: PreCommand[];
};
/** One call on a pre-request's card. `cwd` null: any directory (a script the agent starts may run it from wherever it is). */
type PreCommand = { command: string; shown: string[]; argsHash: string; cwd: string | null; judgeReason?: string; used?: number; wrapperTurn?: string; outcome?: string };

type BrowserGrant = {
  browserId: string; method: string; host: string; path: string; rule: string;
  body?: string; reason?: string; requestKey: string; rulesVersion: string; allowRule: OperationRule;
};
export type BrowserCheck = { body?: string; browserId: string; present: boolean; requestKey: string; askId?: string; expiresAt: number; /** Only the host's claimed replay task supplies this. */ skill?: string };
export type Decision = { reason?: "rule" | "presence" | "approval" | "default"; rule?: string; skill?: string; decision: "allow" | "deny" | "pending"; message?: string; /** The approval being waited for, when pending. */ askId?: string;
  /** Allowed on this member's login, by his own approval of this exact call (request_command_approval): the host runs it there. */
  holder?: string };

/** Gate requests waiting for an ask's answer (in this process). */
const waiting = new Map<string, Set<(a: Ask) => void>>();

export function signalDecision(ask: Ask) {
  const set = waiting.get(ask.id);
  if (!set?.size) return false;
  for (const wake of [...set]) wake(ask);
  return true;
}

export function waitDecision(id: string, ms: number, signal?: AbortSignal): Promise<Ask | null> {
  return new Promise((resolve) => {
    const set = waiting.get(id) ?? new Set();
    waiting.set(id, set);
    const done = (a: Ask | null) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      set.delete(done as (a: Ask) => void);
      if (!set.size) waiting.delete(id);
      resolve(a);
    };
    const timer = setTimeout(() => done(null), ms);
    const abort = () => done(null);
    set.add(done as (a: Ask) => void);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort",abort,{once:true});
  });
}

function record(app: App, runId: string | null, actor: string, action: string, c: { command: string; args: string[]; cwd: string; approver?: string; result: string; rule?: number; askId?: string }) {
  const grant = c.askId ? safeJson(one<{context:string}>(app.db,"select context from asks where id=?",c.askId)?.context) as GateContext : undefined;
  audit(app, actor, action.replace(/^command\./,(grant?.kind ?? "command")+"."), c.command, { kind: grant?.kind ?? "command", member: grant?.member ?? actor, ruleId: grant?.ruleId, revision: grant?.revision, command: c.command, argsHash: grant?.argsHash ?? digest(c.args), cwd: c.cwd, runId, approver: c.approver ?? null, result: c.result, rule: c.rule ?? null, askId: c.askId ?? null });
  if (runId && one(app.db, "select 1 from runs where id = ?", runId))
    addRunEvent(app, runId, "status", { text: `命令拦截：${truncate(commandLine(c.command, c.args), 200)} → ${c.result}`, commandGate: { command: c.command, action, approver: c.approver ?? null, askId: c.askId ?? null } });
}

/** A protected command an agent's process is about to run (POST /api/command-gate). */
export async function commandGate(app: App, ctx: ToolContext, req: { command: string; args: string[]; cwd: string; approver?: string; reason?: string; credentialExecution?: boolean }, session?: string, noApproval = false): Promise<Decision> {
  return gateOperation(app, ctx, { kind: "command", executable: req.command, argv: req.args, cwd: req.cwd }, { ...req, stage: "wrapper", holderExecution: !!req.credentialExecution, noApproval }, session);
}

/** What a plugin's judge offers for "以后不再审批": one of its own text settings and the entry to add to it. */
type Remember = { setting: string; value: string; label?: string };
type PolicyDecision = ReturnType<typeof decide> & { plugin?: string; judgeKey?: string; reason?: string; remember?: Remember; askEffect?: boolean; factAllowed?: boolean };

async function commandPolicy(app: App, op: Operation, who: ReturnType<typeof operationWho>, description?: DescribedOperation | null): Promise<PolicyDecision> {
  const first = decide(app, op, who);
  if (first.rule || op.kind !== "command" || !op.argv || !op.cwd) return first;
  const entry = credentialCommand(op.executable, op.argv);
  if (!entry?.command.judge) return first;
  const { method } = entry;
  const call = { command: op.executable, argv: [...op.argv], cwd: op.cwd, member: who.member, runId: who.runId ?? null };
  if (description === undefined) description = await describeCall(app, entry, call);
  const verdict = await judgeCredential(app, method, entry.command.judge, describedCall(call, description));
  const current = decide(app, op, who);
  if (current.rule) return current;
  if (method.signal.aborted) return { action: "deny" };
  if (!verdict) return { ...first, plugin: method.kind };
  const factAllowed = verdict.action === "approve" && verdict.askEffect && (verdict.approver !== "caller" || who.member === OWNER) &&
    description?.source === "owner" && description.effect === "read" && description.lendable !== false;
  if (factAllowed) return { action: "allow", plugin: method.kind, factAllowed, reason: safeReason(verdict.reason) };
  const rule: OperationRule = {
    id: "credential/" + method.kind + "/" + entry.command.name, enabled: true, revision: 1,
    match: { kind: "command", executable: entry.command.name }, action: verdict.action,
    title: verdict.title, approval: { approver: verdict.approver ?? "owner" },
  };
  return { rule, action: verdict.action, plugin: method.kind, judgeKey: verdict.key, reason: safeReason(verdict.reason), remember: verdict.remember, askEffect: verdict.askEffect };
}

const guestReadsAllowed = (app: App) => app.config.credentials.ownerFallback && app.config.credentials.lending === "auto";

/** Both ACP and PATH consult the current rule again before using an approval. */
export async function gateOperation(app: App, ctx: ToolContext, op: Operation, req: {browser?: BrowserCheck; approver?: string; reason?: string; stage?: "before-wrapper" | "wrapper"; /** An HTTP request's page, shown to the approver. */ page?: string;
  /** The wrapper lets omem run a declared command itself (on another holder's login). */ holderExecution?: boolean; noApproval?: boolean;
  /**
   * A request in a browser profile lent to this run (remote/lending.ts): judged as the profile's owner, whose rules
   * and approvers apply. `ask`: the owner lent it with each write asked, so a write no rule of theirs holds waits
   * for them on a card that also offers 这次运行里一律放行.
   */
  lend?: { lender: string; ask?: { ruleId: string; host: string; title: string } }} = {}, session?: string, egress?: { evaluate: () => ReturnType<typeof decide>; fallback: boolean; waitSeconds: number; fieldSummary?: string; signal?: AbortSignal }): Promise<Decision> {
  const who = operationWho(ctx);
  if (req.lend) who.member = req.lend.lender;
  const lendAsk = req.lend?.ask;
  const forLend = (d: PolicyDecision): PolicyDecision => !lendAsk || d.action === "deny" || (d.rule && d.action === "approve") ? d
    : { action: "approve", rule: { id: lendAsk.ruleId, enabled: true, revision: 1, title: lendAsk.title, action: "approve",
      match: { kind: "http", source: "browser", host: lendAsk.host }, approval: { approver: "caller", reuse: "once", waitSeconds: 90, expiresSeconds: 3600 } } };
  if (op.kind === "http" && op.source === "browser" && req.browser?.skill) who.skill = req.browser.skill;
  // Answering a colleague who is not an omem user: a declared command uses the owner's login, so the
  // owner approves such a call. A rule or the plugin may still refuse it outright. With the owner
  // fallback on (credentials.ownerFallback), a call that only reads runs without asking, as a member's does.
  const guest = op.kind === "command" && !egress ? guestCredential(ctx, op.executable, op.argv) : undefined;
  const call = op.kind === "command" ? { command: op.executable, argv: op.argv ?? [], cwd: op.cwd ?? "", member: who.member, runId: ctx.runId } : null;
  const entry = call && !egress ? guest || credentialCommand(call.command, [...call.argv]) : undefined;
  const operation = entry && call ? await describeCall(app, entry, call) : null;
  const knownRead = guest && call && guestReadsAllowed(app) ? await credentialReadOnly(app, guest, call, operation) : null;
  const guestRead = !!knownRead?.read;
  // The owner said in this conversation that the turn may use their login (front-desk.ts useOwnerLogin).
  // Read once per call: a command already waiting on its card is released by that card instead.
  const ownerSaid = !!guest && !!ctx.runId && !!getRun(app, ctx.runId).output.ownerLogin;
  const forGuest = (d: PolicyDecision): PolicyDecision => {
    if (!guest || d.action === "deny") return d;
    if (d.rule && d.action === "approve")
      return d.rule.approval?.approver === "caller" ? { ...d, rule: { ...d.rule, approval: { ...d.rule.approval, approver: "owner" } } } : d;
    if (ownerSaid || guestRead && guestReadsAllowed(app)) return d;
    return { action: "approve", rule: { id: `guest/${guest.method.kind}/${guest.command.name}`, enabled: true, revision: 1,
      match: { kind: "command", executable: guest.command.name }, action: "approve", title: `替不是 omem 用户的同事运行 ${guest.command.name}`, approval: { approver: "owner" } } };
  };
  const evaluate = async (): Promise<PolicyDecision> => forLend(forGuest(await (egress ? egress.evaluate() : commandPolicy(app, op, who, operation))));
  const judged: PolicyDecision = await (egress ? egress.evaluate() : commandPolicy(app, op, who, operation));
  if (req.browser && op.kind === "http") return browserDecision(app, ctx, op, judged, req.browser, req.page ?? "");
  if (judged.plugin) {
    const detail = { plugin: judged.plugin, action: judged.rule || judged.factAllowed ? judged.action : "abstain", reason: judged.reason, runId: ctx.runId };
    audit(app, who.member, "command.judge", judged.plugin, detail);
    if (ctx.runId) addRunEvent(app, ctx.runId, "status", { text: "插件判定：" + (judged.rule?.title ?? detail.action), ...detail });
  }
  const decision = forLend(forGuest(judged));
  const policy = decision.rule;
  if (policy?.approval?.approver === "caller" && (ctx.role === "guest" || ctx.commandHomeUser === null))
    return { decision: "deny", message: "访客运行没有调用者审批权限" };
  auditOperation(app, op, who, policy, decision.action, "策略判定");
  if (guest && (guestRead || ownerSaid) && decision.action !== "deny" && decision.action !== "approve" && op.kind === "command") {
    const asker = ctx.runId ? one<{ name: string | null }>(app.db, "select json_extract(trigger, '$.by.name') as name from runs where id = ?", ctx.runId)?.name : undefined;
    const what = guestRead ? "只读命令" : "命令";
    const detail = { runId: ctx.runId, holder: OWNER, command: guest.command.name, argsHash: digest(op.argv),
      reason: `替不是 omem 用户的同事运行${what}，用本人的登录${guestRead ? "" : "（本人在会话里说了这一轮用自己的登录）"}` };
    audit(app, OWNER, "credentials.command", guest.method.kind, { ...detail, asker: asker ?? null });
    if (ctx.runId) addRunEvent(app, ctx.runId, "status", { ...detail, text: `替群里的同事${asker ? ` ${asker} ` : ""}运行${what} ${guest.command.name}，用的是${nameForOthers(app, OWNER)}的${guest.method.name}。` });
  }
  if (decision.action === "deny") return { decision: "deny", message: `omem 的${op.kind === "command" ? "命令规则" : "操作规则"}「${policy?.title || policy?.id}」不允许 Agent 执行这项操作。` };
  if (req.noApproval && decision.action !== "allow" && decision.action !== "log") return { decision: "deny", message: "评测重答不执行需要审批或无法判定的命令" };
  if (!policy || decision.action !== "approve") {
    if (req.stage !== "before-wrapper" && (decision.factAllowed || guestRead && !ownerSaid)) noteOperationFactHit(app, ctx.runId, operation);
    return { decision: "allow" };
  }
  if (op.kind === "command" && (!op.argv || !op.cwd)) return { decision: "deny", message: "缺少命令参数或工作目录，无法绑定授权" };
  await expireCommandAsks(app);
  // A request is named by its method, host and path: the query and the body stay out of cards and the audit trail.
  const command = op.kind === "command" ? op.executable : op.kind === "file" ? op.operation : op.kind === "http" ? requestLine(op) : op.kind;
  const args = op.kind === "command" ? (policy.approval?.reuse ? legacyArgs(op.argv!) : policy.match.kind === "command" ? policy.match.subcommand ?? [] : [])
    : op.kind === "file" ? [op.path.slice(0,300)] : [];
  const cwd = op.kind === "command" ? op.cwd! : op.kind === "http" ? truncate(req.page ?? "", 300) : "";
  const runId = ctx.runId;
  const actor = who.member;
  const index = currentRules(app).findIndex(r => r.id === policy.id);
  const rule = approvalRule(policy, command);
  if (egress) rule.waitSeconds = Math.min(rule.waitSeconds, egress.waitSeconds);
  const chain = runId ? chainOf(app, runId) : session ?? randomUUID();
  const judgedScope = decision.plugin ? [decision.plugin, policy.approval?.approver, decision.reason, policy.title, runId, ctx.commandTurn, ...(decision.askEffect && operation ? [operation.op] : [])] : [];
  const exact = fingerprint(op, policy);
  const target = decision.judgeKey ?? exact;
  const approvalTarget = decision.askEffect && operation ? exact : target;
  const key = digest([who.member, policy.id, policy.revision, approvalTarget, ...judgedScope, who.role, who.profile, who.space, who.backend]);
  const runKey = digest([who.member, runId, policy.id, policy.revision, ...(decision.plugin ? [...judgedScope, target] : [])]);
  const takeGrant = () => {
    const current = egress ? egress.evaluate() : decide(app, op, who);
    const latest = forLend(forGuest(current));
    if (decision.plugin ? current.rule || credentialCommand(command, op.kind === "command" ? op.argv : undefined)?.method.kind !== decision.plugin
      : latest.rule?.id !== policy.id || latest.rule.revision !== policy.revision || latest.action !== "approve") return false;
    if (egress?.fallback && one(app.db, "select 1 from asks where json_extract(context,'$.key')=? and status='answered' and approved=1 and json_extract(context,'$.scope')='always' limit 1", key)) return true;
    const reusable = runId && one(app.db, `select 1 from asks where json_extract(context,'$.runKey') = ? and
      json_extract(context,'$.scope') = 'run' and status='answered' and approved=1 and json_extract(context,'$.grantUntil') > ?
      and exists(select 1 from runs where id=? and status='running') limit 1`, runKey, now(), runId);
    if (reusable) return true;
    // A reserved grant can only finish at the wrapper during the prompt that reserved it.
    const wrapperTurn = req.stage === "wrapper" ? ctx.commandTurn ?? null : null;
    const grant = one<{id:string}>(app.db, `select id from asks where json_extract(context,'$.key')=? and json_extract(context,'$.chain')=?
      and status='answered' and approved=1 and coalesce(json_extract(context,'$.scope'),'once')='once'
      and (run_id is ? or json_extract(context,'$.retryRunId')=? or json_extract(context,'$.reuse')='window')
      and json_extract(context,'$.grantUntil') > ? and coalesce(json_extract(context,'$.used'),0)=0
      and (json_extract(context,'$.wrapperTurn') is null or json_extract(context,'$.wrapperTurn') = ?)
      order by json_extract(context,'$.wrapperTurn') is not null desc, answered_at desc limit 1`, key,chain,runId,runId,now(),wrapperTurn);
    return !!grant && useGrant(app, grant.id, wrapperTurn, req.stage === "before-wrapper" ? ctx.commandTurn : undefined);
  };
  if (takeGrant()) {
    auditOperation(app, op, who, policy, "allow", "使用已有授权");
    return { decision: "allow" };
  }
  // An approval the agent asked for in advance on a card in the business chat (request_command_approval).
  let preNote: { text: string; id: string; index: number } | undefined;
  if (op.kind === "command" && !guest && !egress && preEligible(ctx)) {
    const pre = await usePreRequest(app, ctx, op as CommandOp, who, { rule, chain, index, stage: req.stage, holderExecution: !!req.holderExecution, nominated: req.approver });
    if (pre && "decision" in pre) return pre.decision;
    preNote = pre;
  }
  // The same command already waiting in this chain: wait on that card instead of sending another.
  const pending = () => all<{ id: string }>(app.db, "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'command-gate' and json_extract(context, '$.key') = ? and json_extract(context, '$.chain') = ? and run_id is ? order by created_at desc limit 1", key, chain, runId)
    .map((r) => getAsk(app, r.id))[0];
  let ask = pending();
  let approverName: string;
  if (!ask) {
    const lending = !!lendAsk && policy.id === lendAsk.ruleId;
    const approver = lending ? await resolveEntry(app, who.member === OWNER ? "owner" : "user:" + who.member, "借出这份浏览器资料的主人")
      : await approverFor(app, rule, req.approver, who.member);
    if (egress?.signal?.aborted) return { decision: "deny", message: "出网入口已关闭" };
    approverName = approver.name;
    const asker = guest && runId ? one<{ name: string | null }>(app.db, "select json_extract(trigger, '$.by.name') as name from runs where id = ?", runId)?.name : undefined;
    // A member's write his own login was refused for, back at the owner: this card also lends the owner's login
    // for this one call (credential-execution.ts), so no second card; only 只这一次.
    const lend = op.kind === "command" && !guest && !egress && runId && approver.userId === OWNER
      ? (await import("./credential-execution.ts")).ownerLendLine(app, ctx, command, op.argv!, operation) : null;
    const reason = safeReason(guest ? `替群里的同事${asker ? ` ${asker} ` : ""}运行，用的是你的登录${req.reason ? `；${req.reason}` : ""}` : req.reason);
    ask = pending() ?? await openAsk(app, { runId, key, chain, command, args, cwd, rule, index, approver, reason,
      grant: { judge: decision.plugin, judgeReason: decision.reason, keyed: !!(decision.plugin && decision.judgeKey && runId),
        ...(decision.plugin && decision.remember ? { remember: decision.remember, rememberChoice: decision.judgeKey && runId ? 2 : 1 } : {}),
        operation: operation ?? undefined,
        effectChoices: approver.userId === OWNER && operation?.effect === "unknown"
          ? policy.id.startsWith("guest/") ? (operation.lendable === false ? undefined : "guest") : decision.askEffect ? "judge" : lend ? "owner-lend" : undefined : undefined,
        shown: op.kind === "command" ? shownArgv(op.argv!) : undefined, member: who.member, kind: op.kind, ruleId: policy.id, revision: policy.revision, runKey, egressFallback: egress?.fallback, fieldSummary: egress?.fieldSummary, argsHash: op.kind === "command" ? digest(op.argv) : undefined,
        ownerChoices: !policy.id.startsWith("guest/") && approver.userId === OWNER && (!approver.lark || approver.lark.id === larkOwnerOpenId(app,"main")),
        runChoice: policy.id.startsWith("guest/") && !!runId && approver.userId === OWNER && (!approver.lark || approver.lark.id === larkOwnerOpenId(app,"main")),
        ...(lending ? { lendChoice: true, ownerChoices: false } : {}),
        ...(preNote ? { preApproved: preNote.text } : {}),
        ...(lend ? { ownerLend: lend, keyed: false, remember: undefined, ownerChoices: false, runChoice: false } : {}) } });
    // The pre-request led to this card: it is used up, and its own card says the command went on to a second approval.
    if (preNote && markPre(app, preNote.id, preNote.index, `执行时还要 ${approver.name === "本人" ? nameForOthers(app, OWNER) : approver.name} 再批一次`, true)) void refreshCard(app, preNote.id);
    record(app, runId, actor, "command.ask", { command, args: op.kind === "command" ? shownArgv(op.argv!) : args, cwd, approver: approver.name, result: `等 ${approver.name} 批准（${approver.why}）`, rule: index, askId: ask.id });
    if (rule.approver === "run" && approver.userId !== OWNER) {
      const { notify } = await import("../core/notify.ts");
      notify(app, { title: `运行提名 ${approver.name} 审批命令`, body: truncate(commandLine(command, args), 300), link: runId ? `#/runs/${runId}` : "#/", urgency: "silent" });
    }
  } else approverName = (safeJson(one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id)?.context) as GateContext).approverName;
  // What the agent reads may end up in an answer to other people: the owner by name there.
  const told = approverName === "本人" ? nameForOthers(app, OWNER) : approverName;
  const current = getAsk(app, ask.id);
  const answered = current.status === "pending" ? await waitDecision(ask.id, rule.waitSeconds * 1000, egress?.signal) : current;
  if (answered?.status === "answered" && answered.approved) {
    // Taken by this request (a once-only approval is used up here).
    const latest = await evaluate();
    const same = digest(latest) === digest(decision);
    const allowed = contextOf(app, ask.id).scope === "always" && !decision.plugin ? latest.rule : undefined;
    if ((same && takeGrant()) || (allowed?.id === policy.id && allowed.revision === policy.revision + 1 && allowed.action === "allow")) {
      record(app, runId, actor, "command.allow", { command, args, cwd, approver: approverName, result: `${approverName} 批准，放行`, rule: index, askId: ask.id });
      return { decision: "allow" };
    }
    return { decision: "deny", message: "授权已失效或已被消费" };
  }
  if (egress && !answered) {
    cancelAsk(app, ask.id, "出网审批超时");
    return { decision: "deny", message: "出网审批超时，请求已拒绝" };
  }
  if (answered?.status === "answered" && !answered.approved) {
    return { decision: "deny", message: `${told} 拒绝了这${op.kind === "http" ? "个请求" : "条命令"}${answered.answer ? `，理由：${answered.answer}` : ""}。不要改用其他路径或方式绕过；按理由调整做法，或把情况告诉提问的人。` };
  }
  record(app, runId, actor, "command.pending", { command, args: op.kind === "command" ? shownArgv(op.argv!) : args, cwd, approver: approverName, result: `${rule.waitSeconds} 秒内没有批准，先返回`, rule: index, askId: ask.id });
  if (op.kind === "http") return { decision: "pending", askId: ask.id, message: `这个请求（${command}）需要 ${told} 批准，审批卡片已发出；这次没有发出去。批准后原样重做这一步，不要换别的页面、接口或方式绕过。` };
  return { decision: "pending", askId: ask.id, message: `这条命令需要 ${told} 批准，审批卡片已发出；批准后会唤醒你，届时原样重新执行这条命令。不要改用其他路径或方式绕过。` };
}

/** Reserve a one-shot for this prompt or consume it at the final check. */
function useGrant(app: App, id: string, wrapperTurn: string | null, reserveForTurn?: string) {
  const g = safeJson(one<{ context: string }>(app.db, "select context from asks where id = ?", id)?.context) as GateContext;
  if (g.reuse === "window") return true;
  if (reserveForTurn)
    return run(app.db, `update asks set context=json_set(context,'$.wrapperTurn',?) where id=?
      and json_extract(context,'$.wrapperTurn') is null and coalesce(json_extract(context,'$.used'),0)=0`, reserveForTurn, id).changes > 0;
  return run(app.db, `update asks set context=json_set(context,'$.used',1) where id=?
    and (json_extract(context,'$.wrapperTurn') is null or json_extract(context,'$.wrapperTurn')=?)
    and coalesce(json_extract(context,'$.used'),0)=0`, id, wrapperTurn).changes > 0;
}

// ---- approvals asked for in advance (request_command_approval) ----------------------------------

type CommandOp = { kind: "command"; executable: string; argv: string[]; cwd: string };
/** Runs an approval asked for in advance may speak for: an agent's own run, never a guest's, a shadow or a view. */
const preEligible = (ctx: ToolContext) => !!ctx.runId && ctx.actor === "agent" && ctx.role !== "guest" && ctx.commandHomeUser !== null && !ctx.shadow && !ctx.view && !ctx.boardAccess;
/** The working directory as an approval binds it (a trailing slash does not make it another one). */
const cwdKey = (cwd: string) => cwd.trim().replace(/[\\/]+$/, "") || cwd.trim();
const contextOf = (app: App, id: string) => safeJson(one<{ context: string }>(app.db, "select context from asks where id = ?", id)?.context) as GateContext;

/** The approval rule a policy decision stands for, in the shape the cards and grants keep. */
function approvalRule(policy: OperationRule, command: string): CommandRule {
  return { command, args: "", note: policy.title ?? "", action: "approve",
    approver: policy.approval?.approver ?? "owner", approvers: policy.approval?.approvers ?? [],
    expireHours: (policy.approval?.expiresSeconds ?? 86400) / 3600, waitSeconds: policy.approval?.waitSeconds ?? 90, reuse: policy.approval?.reuse ?? "once" };
}

/** The calls a pre-request's card approves; a card from before sets is its own one call (index -1). */
function preCommands(c: GateContext): (PreCommand & { index: number })[] {
  if (c.pre?.commands) return c.pre.commands.map((p, index) => ({ ...p, index }));
  return [{ command: c.command, shown: c.shown ?? c.args, argsHash: c.argsHash ?? "", cwd: c.cwd, judgeReason: c.judgeReason, used: c.used, wrapperTurn: (c as { wrapperTurn?: string }).wrapperTurn, outcome: c.outcome, index: -1 }];
}
const preMatches = (p: PreCommand, op: CommandOp) =>
  p.command === executableName(op.executable) && p.argsHash === digest(op.argv) && (p.cwd === null || p.cwd === cwdKey(op.cwd));

/** The newest pre-request in this chain that lists exactly this call: still waiting, or answered with this call not used yet. */
function latestPre(app: App, chain: string, op: CommandOp): { id: string; index: number } | undefined {
  const at = now();
  const rows = all<{ id: string; status: string; context: string }>(app.db, `select id, status, context from asks where json_extract(context,'$.handler')='command-gate'
    and json_extract(context,'$.pre') is not null and json_extract(context,'$.chain')=?
    and ((status='pending' and json_extract(context,'$.expiresAt') > ?) or (status='answered' and json_extract(context,'$.grantUntil') > ?))
    order by created_at desc limit 50`, chain, at, at);
  for (const r of rows) {
    const hit = preCommands(safeJson(r.context) as GateContext).find((p) => preMatches(p, op) && (r.status === "pending" || !p.used));
    if (hit) return { id: r.id, index: hit.index };
  }
}

/** Reserve one call of a card for this prompt, or use it up at the final check (useGrant, for one call of the set). */
function usePreCommand(app: App, id: string, index: number, wrapperTurn: string | null, reserveForTurn?: string) {
  if (index < 0) return useGrant(app, id, wrapperTurn, reserveForTurn);
  const at = `$.pre.commands[${index}]`;
  if (reserveForTurn)
    return run(app.db, `update asks set context=json_set(context,'${at}.wrapperTurn',?) where id=?
      and json_extract(context,'${at}.wrapperTurn') is null and coalesce(json_extract(context,'${at}.used'),0)=0`, reserveForTurn, id).changes > 0;
  return run(app.db, `update asks set context=json_set(context,'${at}.used',1) where id=?
    and (json_extract(context,'${at}.wrapperTurn') is null or json_extract(context,'${at}.wrapperTurn')=?)
    and coalesce(json_extract(context,'${at}.used'),0)=0`, id, wrapperTurn).changes > 0;
}

/** Note on the card what became of one call; `use` also uses it up (it went on to another card). Whether anything changed. */
function markPre(app: App, id: string, index: number, outcome: string, use = false) {
  const at = index < 0 ? "$" : `$.pre.commands[${index}]`;
  return run(app.db, `update asks set context=json_set(context,'${at}.outcome',?${use ? `,'${at}.used',1` : ""}) where id=?${use ? ` and coalesce(json_extract(context,'${at}.used'),0)=0` : ""}`, outcome, id).changes > 0;
}

/** Whether `holder`'s own login for this command can be used here (the owner's is this machine's). */
function holderLogin(app: App, holder: string, kind: string) {
  if (holder !== OWNER) return usableCredential(app, holder, kind);
  return availableLogin(app, OWNER, kind) && app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed";
}

const shownName = (app: App, user: string) => nameForOthers(app, user);

/**
 * The gate meets a call someone approved in advance on a card in the business chat. The approver is the
 * one this call needs (the run's caller for a `caller` rule): it goes through. Someone else who holds a
 * usable login of this command's kind: it runs on his login (his click on this exact call is his consent
 * for this one call), when this path lets omem run it. Otherwise it goes on to the usual card, which says
 * he already approved. A refusal refuses the call. Each call on the card runs once.
 */
async function usePreRequest(app: App, ctx: ToolContext, op: CommandOp, who: ReturnType<typeof operationWho>,
  c: { rule: CommandRule; chain: string; index: number; stage?: "before-wrapper" | "wrapper"; holderExecution: boolean; nominated?: string }): Promise<{ decision: Decision } | { text: string; id: string; index: number } | undefined> {
  const found = latestPre(app, c.chain, op);
  if (!found) return;
  const { id, index } = found;
  let ask = getAsk(app, id);
  if (ask.status === "pending") {
    ask = (await waitDecision(id, c.rule.waitSeconds * 1000)) ?? getAsk(app, id);
    if (ask.status === "pending") return { decision: { decision: "pending", askId: id,
      message: `这条命令在等 ${contextOf(app, id).approverName} 在群里的审批卡片上批准；批准后会唤醒你，届时原样执行。不要再发一张审批卡片，也不要改用其他路径或方式绕过。` } };
  }
  const p = contextOf(app, id);
  const call = preCommands(p).find((x) => x.index === index);
  if (ask.status !== "answered" || !call || !p.grantUntil || p.grantUntil <= now() || call.used) return;
  const by = ask.answeredBy ?? "";
  const byName = shownName(app, by);
  if (!ask.approved) return { decision: { decision: "deny",
    message: `${byName} 在群里拒绝了这条命令${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要改用其他路径或方式绕过，按理由调整做法，或把情况告诉提问的人。` } };
  const final = c.stage !== "before-wrapper";
  const consume = () => usePreCommand(app, id, index, c.stage === "wrapper" ? ctx.commandTurn ?? null : null, c.stage === "before-wrapper" ? ctx.commandTurn : undefined);
  const settle = (outcome: string, result: string) => {
    markPre(app, id, index, outcome);
    record(app, ctx.runId, who.member, "command.allow", { command: call.command, args: call.shown, cwd: op.cwd, approver: byName, result, rule: p.rule, askId: id });
    void refreshCard(app, id);
  };
  const designated = await approverFor(app, c.rule, c.nominated, who.member);
  if (by === designated.userId) {
    if (!consume()) return;
    if (final) settle(`已放行，用${shownName(app, who.member)}的身份执行`, `${byName} 在群里批准，放行`);
    return { decision: { decision: "allow" } };
  }
  const entry = credentialCommand(op.executable, op.argv);
  let why: string | undefined;
  if (c.rule.approver !== "caller") why = `这条命令按规则要 ${designated.name === "本人" ? shownName(app, OWNER) : designated.name} 批准`;
  else if (!entry) why = "这条命令不是凭据插件登记的命令，没法改用他的登录执行";
  else if (by !== OWNER && !activeUser(findUser(app, by))) why = `${byName} 已不是有效的成员`;
  else if (!holderLogin(app, by, entry.method.kind)) why = `${byName} 没有可用的${entry.method.name}登录`;
  else if (by !== OWNER && !sandboxSupport().ok) why = "这台机器不能在他的账号环境里运行命令（需要沙箱）";
  else if (!c.stage || (c.stage === "wrapper" && !c.holderExecution)) why = "这次的命令不经 omem 执行，没法改用他的登录";
  if (why) return { text: `${byName} 已在群里批准了这条命令；${why}，所以还要再批一次`, id, index };
  // His own rules and the plugin's verdict for him still apply: a refusal for him stays a refusal.
  const forHolder = await commandPolicy(app, op, { ...who, member: by });
  if (forHolder.action === "deny") return { decision: { decision: "deny", message: `omem 的命令规则「${forHolder.rule?.title || forHolder.rule?.id}」不允许用${byName}的登录执行这条命令。` } };
  // The wrapper asks again right after; it is the one that takes the approval and has omem run the call.
  if (!final) return { decision: { decision: "allow" } };
  if (!consume()) return;
  settle(`已放行，用${byName}的登录执行`, `按 ${byName} 在群里的批准放行，用 ${byName} 的登录执行`);
  return { decision: { decision: "allow", holder: by } };
}

async function refreshCard(app: App, id: string) {
  try { await closeCard(app, getAsk(app, id), contextOf(app, id)); } catch { /* The card stays as it was. */ }
}

/** The omem member a name, email, id or Feishu id on an approval card names; null when none. */
export function findMember(app: App, raw: string): string | null {
  const w = raw.trim().replace(/^@/, "");
  if (!w) return null;
  if (w === "owner" || w === "本人") return OWNER;
  if (findUser(app, w)) return w;
  const hits = listUsers(app).filter((u) => u.kind === "person" && (u.name === w || (!!u.email && u.email.toLowerCase() === w.toLowerCase())));
  if (hits.length > 1) throw new HttpError(400, `「${w}」有 ${hits.length} 位同名的成员，用邮箱指定是哪一位`);
  if (hits[0]) return hits[0].id;
  const ids = /^o[un]_/.test(w) ? [w] : all<{ a: string | null; b: string | null; c: string | null }>(app.db,
    "select bot_open_id a, cli_open_id b, user_id c from lark_people where name = ? or lower(email) = lower(?)", w, w).flatMap((r) => [r.a, r.b, r.c]);
  const owners = new Set(ids.filter((id): id is string => !!id).map((id) => identityOwner(app, "lark", id)).filter((u): u is string => !!u));
  if (owners.size > 1) throw new HttpError(400, `「${w}」对应了几位成员，用邮箱指定是哪一位`);
  return [...owners][0] ?? null;
}

/** Approvers as the card needs them: omem members with a Feishu id this bot can @ and match clicks against. */
function resolveApprovers(app: App, names: string[], bot: string | null) {
  const main = !bot || bot === "main";
  const out: PreRequest["approvers"] = [];
  for (const raw of names) {
    const userId = findMember(app, raw);
    if (!userId) throw new HttpError(400, `「${raw}」不是 omem 的成员：审批人要写 omem 成员的名字、邮箱或 id，不是成员的人不能批准`);
    const user = findUser(app, userId);
    if (userId !== OWNER && !activeUser(user)) throw new HttpError(400, `「${raw}」在 omem 里不是有效的成员`);
    const name = shownName(app, userId);
    const openId = userId === OWNER ? larkOwnerOpenId(app, "main") : larkOpenIdOf(app, userId);
    if (!openId) throw new HttpError(400, `${name} 在 omem 里没有关联飞书账号，没法在卡片上批准`);
    const larkUser = one<{ id: string }>(app.db, "select user_id id from lark_people where bot_open_id = ? and user_id is not null limit 1", openId)?.id;
    if (!main && !larkUser) throw new HttpError(400, `机器人 ${bot} 认不出 ${name}：这张审批卡片改用主机器人发`);
    if (!out.some((p) => p.userId === userId)) out.push({ userId, name, lark: main ? openId : larkUser!, larkIds: [openId, ...(larkUser ? [larkUser] : [])] });
  }
  return out;
}

/** One call the agent lists on a card; `cwd` omitted: any directory. */
export type ApprovalCall = { command: string; args: string[]; cwd?: string };

/**
 * request_command_approval: the agent asks in advance for a few exact calls it will run in this run's chain
 * (a script's writes for one request, in order). The host checks each against the same rules and plugin
 * verdict the gate uses, then posts its own card into the business chat for the people named; only their
 * clicks, recorded by the host, count. One click approves the set; each call on it runs once.
 */
export async function requestCommandApproval(ctx: ToolContext, a: { calls: ApprovalCall[]; chatId: string;
  target: { chatId?: string; replyTo?: string; inThread?: boolean }; approvers: string[]; mentions?: string[]; title: string; summary: string; expireHours?: number }): Promise<string> {
  const { app } = ctx;
  if (!preEligible(ctx) || !ctx.runId) throw new HttpError(403, "只有 Agent 自己的运行能请求命令审批（访客、旁观的运行不行）");
  if (!a.calls.length || a.calls.length > 5) throw new HttpError(400, "一张卡片列 1 到 5 条命令");
  const runId = ctx.runId;
  const who = operationWho(ctx);
  const chain = chainOf(app, runId);
  type Needed = { op: CommandOp; cwd: string | null; policy: PolicyDecision & { rule: OperationRule }; rule: CommandRule };
  const needed: Needed[] = [], skipped: string[] = [];
  for (const call of a.calls) {
    const executable = executableName(call.command.trim().split(/[\\/]/).pop() ?? "");
    if (!executable) throw new HttpError(400, "每条命令都要写程序名");
    const cwd = call.cwd?.trim() ? cwdKey(call.cwd) : null;
    // A directory is only needed by the judge; a call without one is judged as it would be from any.
    const op: CommandOp = { kind: "command", executable, argv: call.args, cwd: cwd ?? "." };
    const line = truncate(commandLine(executable, shownArgv(call.args)), 200);
    const policy = await commandPolicy(app, op, who);
    if (policy.action === "deny") throw new HttpError(403, `omem 的命令规则「${policy.rule?.title || policy.rule?.id}」不允许执行 ${line}，没有发审批卡片。`);
    if (!policy.rule || policy.action !== "approve") { skipped.push(line); continue; }
    if (needed.some((n) => n.op.executable === executable && digest(n.op.argv) === digest(call.args) && n.cwd === cwd)) continue;
    needed.push({ op, cwd, policy: policy as Needed["policy"], rule: approvalRule(policy.rule, executable) });
  }
  const skippedNote = skipped.length ? `这些命令现在不需要审批，没有列上卡片，直接执行即可：${skipped.join("；")}。` : "";
  if (!needed.length) return `${skippedNote || "这些命令按现在的规则都不需要审批。"}没有发卡片。`;
  const bot = ctx.larkBot ?? null;
  const people = resolveApprovers(app, a.approvers, bot);
  if (!people.length) throw new HttpError(400, "至少要一位审批人");
  const mentions = (a.mentions?.length ? a.mentions : people.map((p) => p.userId)).map((m) => {
    const id = findMember(app, m);
    const hit = people.find((p) => p.userId === id);
    if (!hit) throw new HttpError(400, `「${m}」不在审批人里：mentions 只能写 approvers 里的人`);
    return hit;
  });
  const waiting = needed.map((n) => latestPre(app, chain, { ...n.op, cwd: n.cwd ?? "" })).filter((w) => w && getAsk(app, w.id).status === "pending");
  if (waiting.length === needed.length) return `这些命令已经有审批卡片在等 ${contextOf(app, waiting[0]!.id).approverName} 批准，没有再发。批准后会唤醒你。${skippedNote}`;
  const hours = Math.min(a.expireHours ?? Infinity, ...needed.map((n) => n.rule.expireHours));
  const names = people.map((p) => p.name).join("、");
  const commands: PreCommand[] = needed.map((n) => ({ command: n.op.executable, shown: shownArgv(n.op.argv), argsHash: digest(n.op.argv), cwd: n.cwd, ...(n.policy.reason ? { judgeReason: n.policy.reason } : {}) }));
  const first = needed[0];
  const context: GateContext = {
    handler: "command-gate", key: "pre:" + randomUUID(), chain, command: first.op.executable, args: [], shown: commands[0].shown, cwd: first.cwd ?? "",
    rule: currentRules(app).findIndex((r) => r.id === first.policy.rule.id), reuse: "once", expireHours: hours, note: first.rule.note, reason: "",
    approverName: names, approverWhy: "审批卡片上列出的人", lark: { id: people[0].lark, idType: "open_id" }, ownerLark: null,
    expiresAt: new Date(Date.now() + hours * 3600_000).toISOString(),
    judge: first.policy.plugin, judgeReason: first.policy.reason, member: who.member, kind: "command", ruleId: first.policy.rule.id, revision: first.policy.rule.revision,
    argsHash: commands[0].argsHash, runKey: "", ownerChoices: false,
    pre: { approvers: people, title: truncate(a.title, 60), summary: truncate(a.summary, 1000), chatId: a.chatId, bot, commands },
  };
  const lines = commands.map((p) => commandLine(p.command, p.shown)).join("\n");
  const dirs = [...new Set(commands.map((p) => p.cwd ?? "不限"))].join("、");
  const question = [`${context.pre!.title}\n\n${context.pre!.summary}`, `\`\`\`\n${fence(truncate(lines, 4000))}\n\`\`\``, `目录：${dirs}`,
    ...[...new Set(commands.flatMap((p) => p.judgeReason ? [p.judgeReason] : []))].map((r) => `插件判定：${r}`),
    `可以批准：${names}（卡片发在群里，一次批准这${commands.length > 1 ? ` ${commands.length} 条命令，每条` : "条命令，"}只放行一次）`].join("\n\n");
  const ask = createAsk(app, { runId, conversationId: null, userId: people.find((p) => p.userId === who.member)?.userId ?? people[0].userId, kind: "approval", question,
    options: [{ label: "批准" }], tool: "command", args: { commands: commands.map((p) => ({ command: p.command, args: p.shown, cwd: p.cwd })) }, context, allowText: true });
  const { applyCardMentions } = await import("../channels/lark-people.ts");
  const { larkPrivateChat } = await import("../channels/lark-send.ts");
  let card = buildCard(commandCard(app, context, runId) as never) as Record<string, unknown>;
  if (!larkPrivateChat(app, a.chatId)) card = applyCardMentions(card, mentions.map((p) => ({ userId: p.lark, name: p.name, email: null })));
  let sent: { messageId: string };
  try {
    sent = await sendLark({ ...a.target, bot }, { card });
  } catch (e) {
    cancelAsk(app, ask.id, "审批卡片没发出去");
    throw new HttpError(502, `审批卡片没发出去：${truncate((e as Error).message, 200)}`);
  }
  markAskSent(app, ask.id);
  recordInteraction(app, { messageId: sent.messageId, chatId: a.chatId, conversationId: null, runId, purpose: "command-gate",
    allowed: [...new Set(people.flatMap((p) => p.larkIds))], payload: { askId: ask.id }, bot: bot ?? "main" });
  for (const p of commands) record(app, runId, who.member, "command.ask", { command: p.command, args: p.shown, cwd: p.cwd ?? "", approver: names, result: `等 ${names} 在群里批准（Agent 预先请求）`, rule: context.rule, askId: ask.id });
  setTimeout(() => void expireCommandAsks(app).catch(() => {}), hours * 3600_000 + 1000).unref();
  // What each approver's click leads to, so the agent can tell the people in the chat.
  const designated = await approverFor(app, first.rule, undefined, who.member);
  const second = designated.name === "本人" ? shownName(app, OWNER) : designated.name;
  const ownLogin = (user: string) => needed.every((n) => {
    const entry = credentialCommand(n.op.executable, n.op.argv);
    return n.rule.approver === "caller" && !!entry && holderLogin(app, user, entry.method.kind);
  });
  const route = (p: PreRequest["approvers"][number]) => p.userId === designated.userId ? `${p.name} 批准后直接执行`
    : ownLogin(p.userId) ? `${p.name} 批准后用他自己的登录执行` : `${p.name} 批准后执行时还要 ${second} 再批一次`;
  const where = commands.every((p) => p.cwd === null) ? "" : `；写了目录的要在那个目录执行`;
  return `已在群里发出审批卡片（${sent.messageId}），列了 ${commands.length} 条命令，等 ${names} 批准，${Math.round(hours * 10) / 10} 小时内有效。${people.map(route).join("；")}。` +
    `有人批准或拒绝后宿主会唤醒你：批准了就原样执行卡片上的命令（直接执行或由脚本执行都行，程序名和参数一字不差${where}），每条只放行一次；拒绝了就按理由处理。不要再自己发审批卡片。${skippedNote}`;
}

/** A pre-request's card: the business summary first, then the exact calls, and who may approve them. */
function preCard(app: App, c: GateContext, state?: { kind: "approved" | "declined" | "expired"; by?: string; text?: string | null }) {
  const p = c.pre!;
  const calls = preCommands(c);
  const dirs = [...new Set(calls.map((x) => x.cwd ?? "不限"))].join("、");
  const blocks: Record<string, unknown>[] = [
    { markdown: cardText(p.summary) },
    { markdown: `\`\`\`\n${fence(truncate(calls.map((x) => commandLine(x.command, x.shown)).join("\n"), 3000))}\n\`\`\`` },
    { fields: [{ label: "目录", value: truncate(dirs || "（未知）", 200) }, { label: "规则", value: c.judge ?? `第 ${c.rule + 1} 条（${c.command}）` }] },
  ];
  const reasons = [...new Set(calls.flatMap((x) => x.judgeReason ? [x.judgeReason] : []))];
  if (reasons.length) blocks.push({ note: "插件判定：" + cardText(reasons.join("；")) });
  blocks.push({ note: `可以批准：${cardText(p.approvers.map((a) => a.name).join("、"))}` });
  if (!state) {
    blocks.push({ note: `${new Date(c.expiresAt).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone })} 前有效，${calls.length > 1 ? "每条命令" : ""}只放行一次` });
    blocks.push({ buttons: [{ text: calls.length > 1 ? `批准这 ${calls.length} 条` : "批准", value: "approve", style: "primary" }, { text: "拒绝", value: "decline", style: "danger" }] });
  } else {
    const by = state.by ? `${cardText(state.by)} ` : "";
    blocks.push({ note: state.kind === "approved" ? `${by}已批准` : state.kind === "declined" ? `${by}已拒绝${state.text ? `：${cardText(state.text)}` : ""}` : "已过期，没有批准" });
    const outcomes = calls.filter((x) => x.outcome).map((x) => calls.length > 1 ? `第 ${x.index + 1} 条：${x.outcome}` : x.outcome!);
    if (outcomes.length) blocks.push({ note: cardText(outcomes.join("\n")) });
  }
  return { title: p.title, color: state?.kind === "approved" ? "green" : state ? "grey" : "orange", blocks };
}

/** Someone on a pre-request's card answered: the decision is kept for the calls, and the run hears of it. */
async function preAnswered(app: App, ask: Ask, c: GateContext, by: string) {
  const calls = preCommands(c);
  run(app.db, "update asks set context=json_set(context,'$.grantUntil',?) where id=?", new Date(Date.now() + c.expireHours * 3600_000).toISOString(), ask.id);
  audit(app, ask.answeredBy ?? "", ask.approved ? "operation.approve" : "operation.reject", c.command, { kind: c.kind, ruleId: c.ruleId, revision: c.revision, member: c.member,
    runId: ask.runId, approver: ask.answeredBy, approverWhy: "群里的审批卡片", result: ask.approved ? "批准" : "拒绝", argsHashes: calls.map((x) => x.argsHash), chatId: c.pre!.chatId, pre: true });
  for (const x of calls) record(app, ask.runId, ask.answeredBy ?? "", ask.approved ? "command.approve" : "command.reject", { command: x.command, args: x.shown, cwd: x.cwd ?? "", approver: by,
    result: ask.approved ? `${by} 在群里批准` : `${by} 在群里拒绝${ask.answer ? `：${truncate(ask.answer, 200)}` : ""}`, rule: c.rule, askId: ask.id });
  const fresh = getAsk(app, ask.id);
  await closeCard(app, fresh, c).catch(() => {});
  if (signalDecision(fresh)) return;
  const list = calls.map((x) => `\`${truncate(commandLine(x.command, x.shown), 300)}\`${x.cwd ? `（目录 ${x.cwd}）` : ""}`).join("、");
  const these = calls.length > 1 ? `这 ${calls.length} 条命令` : "这条命令";
  await tellRun(app, fresh, c, ask.approved
    ? `${by} 在群里批准了命令 ${list}。原样执行${these}（直接执行或由脚本执行都行，程序名和参数一字不差），每条只放行一次；用谁的登录执行由 omem 按批准人决定。不要再发审批卡片。`
    : `${by} 在群里拒绝了命令 ${list}${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要换方式绕过，按理由调整做法，或把情况告诉提问的人。`);
}

/** A held extension request resumes only with its own card and after checking today's rules. */
async function browserDecision(app: App, ctx: ToolContext, op: Extract<Operation, {kind: "http"}>, policy: PolicyDecision,
  check: BrowserCheck, page: string): Promise<Decision> {
  const { rule, action } = policy;
  const url = new URL(op.url);
  const rules = currentRules(app);
  const rulesVersion = digest(rules.map(r => [r.id, r.revision]));
  // 原值留在浏览器：字段未知须单次审批，在场和记住规则都不能跳过它。
  const maskedRule = action === "unavailable" && !!op.redactedBodyPaths?.length && !op.bodyTruncated;
  const finish = (value: Decision): Decision => ({ ...value, ...(rule && { rule: rule.title ?? rule.id }), ...(rule?.scope?.skill && { skill: check.skill }) });
  if (action === "unavailable" && !maskedRule) return finish({ decision: "deny", reason: "rule", message: "正文已截断，无法核对这条请求体规则" });
  if (check.askId) {
    const row = one<{ context: string; status: string; approved: number }>(app.db, "select context,status,approved from asks where id=?", check.askId);
    const grant = row && (safeJson(row.context) as GateContext);
    if (!grant?.browser || grant.browser.requestKey !== check.requestKey || grant.expiresAt <= now()
        || row?.status === "cancelled" || (row?.status === "answered" && !row.approved))
      return finish({ decision: "deny", reason: "approval", message: "这个请求的审批已拒绝、失效或不匹配" });
    if (action === "deny") return finish({ decision: "deny", reason: "rule", message: rule?.title ?? "操作规则拒绝这个请求" });
    if (row!.status === "pending") return finish({ decision: "pending", reason: "approval", askId: check.askId });
    const remembered = rule?.id === grant.browser.allowRule.id && action === "allow";
    if ((!remembered && grant.browser.rulesVersion !== rulesVersion) || !useGrant(app, check.askId, null))
      return finish({ decision: "deny", reason: "approval", message: "规则已变化或一次授权已使用" });
    return finish({ decision: "allow", reason: "approval" });
  }
  if (action === "deny") return finish({ decision: "deny", reason: "rule", message: rule?.title ?? "操作规则拒绝这个请求" });
  if (rule && action === "allow") return finish({ decision: "allow", reason: "rule" });
  if (!maskedRule && check.present && !(action === "approve" && rule?.whenPresent === "ask")) return finish({ decision: "allow", reason: "presence" });
  const command = requestLine(op);
  const index = rule ? rules.indexOf(rule) : -1;
  const approverRule: CommandRule = { command, args: "", note: rule?.title ?? rule?.id ?? "未配置放行规则",
    action: "approve", approver: rule?.approval?.approver ?? "owner", approvers: rule?.approval?.approvers ?? [],
    reuse: "once", waitSeconds: 1, expireHours: Math.min(check.expiresAt - Date.now(), (rule?.approval?.expiresSeconds ?? 86400) * 1000) / 3600_000 };
  const approver = await approverFor(app, approverRule, undefined, OWNER);
  const match = rule?.match.kind === "http" ? rule.match : undefined;
  const allowRule: OperationRule = {
    id: "browser/" + randomUUID(), revision: 1, enabled: true, title: command, action: "allow",
    scope: { ...rule?.scope, members: [OWNER], ...(check.skill ? { skill: check.skill } : {}) },
    match: { kind: "http", source: "browser", methods: [op.method], host: url.hostname,
      pathRegex: "^" + url.pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", body: match?.body },
  };
  const browser = { browserId: check.browserId, requestKey: check.requestKey, rulesVersion, method: op.method,
    host: url.host, path: url.pathname, rule: approverRule.note,
    body: redactBody(check.body ?? JSON.stringify(op.body))?.slice(0, 4000), reason: maskedRule ? "规则匹配字段已遮盖，需要本人批准" : rule ? "按操作规则审批" : "没见过的写接口", allowRule };
  const ask = await openAsk(app, { runId: ctx.runId, key: check.requestKey, chain: check.browserId, command, args: [], cwd: page,
    rule: approverRule, index, approver, reason: "", grant: { browser, member: OWNER, kind: "http", ruleId: rule?.id ?? "",
      revision: rule?.revision ?? 0, runKey: check.requestKey, ownerChoices: !maskedRule && approver.userId === OWNER && (!approver.lark || approver.lark.id === larkOwnerOpenId(app, "main"))
        && rules.length < 200 && operationRuleSchema.safeParse(allowRule).success } });
  return finish({ decision: "pending", reason: rule ? "rule" : "default", askId: ask.id, message: "在等本人批准" });
}

function commandChoices(c: GateContext) {
  const once = { label: "只这一次", action: "approve" };
  const run = { label: "这次运行里的同类操作", action: "run" };
  if (c.effectChoices === "guest") return [
    { label: "只读，以后这类直接跑", action: "effect-read" },
    { label: "会改东西，这次可以", action: "effect-write" },
    ...(c.runChoice ? [{ label: "这次运行里都可以", action: "run" }] : []),
  ];
  if (c.effectChoices === "owner-lend") return [
    { label: "只读，以后直接用我的登录", action: "effect-read" },
    { label: "是写操作，只这一次", action: "effect-write" },
  ];
  const choices = [once];
  if (c.browser) {
    if (c.ownerChoices) choices.push({ label: "以后不再审批", action: "always" });
  } else if (c.judge) {
    if (c.keyed) choices.push({ label: "本轮对同一对象放行", action: "run" });
    if (c.remember && c.rememberChoice) choices.push({ label: rememberLabel(c.remember), action: c.rememberChoice === 1 ? "run" : "always" });
  } else if (c.lendChoice) {
    choices.push({ label: "这次运行里一律放行", action: "run" });
  } else {
    if (c.ownerChoices || c.runChoice) choices.push(run);
    if (c.ownerChoices) choices.push({ label: "以后按这条规则放行", action: "always" });
  }
  if (c.effectChoices === "judge") choices.push(
    { label: "只读，以后这类不用问", action: "effect-read" },
    { label: "是写操作", action: "effect-write" },
  );
  return choices;
}

const effectChoice = (c: GateContext, index: number | null | undefined) => {
  if (!c.effectChoices || index == null) return;
  const action = commandChoices(c)[index]?.action;
  return action === "effect-read" ? "read" : action === "effect-write" ? "write" : undefined;
};

async function openAsk(
  app: App,
  c: { grant: OperationGrant; runId: string | null; key: string; chain: string; command: string; args: string[]; cwd: string; rule: CommandRule; index: number; approver: Approver; reason: string },
): Promise<Ask> {
  const expiresAt = new Date(Date.now() + (c.grant.egressFallback !== undefined ? c.rule.waitSeconds * 1000 : c.rule.expireHours * 3600_000)).toISOString();
  const context: GateContext = {
    ...c.grant,
    handler: "command-gate",
    key: c.key,
    chain: c.chain,
    command: c.command,
    args: c.args,
    cwd: c.cwd,
    rule: c.index,
    reuse: c.rule.reuse,
    expireHours: c.rule.expireHours,
    note: c.rule.note,
    reason: c.reason,
    approverName: c.approver.name,
    approverWhy: c.approver.why,
    lark: c.approver.lark,
    callerOnly: c.rule.approver === "caller",
    ownerLark: c.rule.approver === "caller" ? null : larkOwnerOpenId(app, "main") ?? null,
    expiresAt,
  };
  const line = commandLine(c.command, c.grant.shown ?? c.args);
  const http = c.grant.kind === "http";
  const question = [
    c.grant.ownerLend ? `**${c.grant.ownerLend}**` : "",
    `${c.grant.egressFallback !== undefined ? "沙箱进程要发出受保护的请求" : http ? "Agent 操作的网页要发出受保护的请求" : "Agent 要执行受保护的命令"}：\n\n\`\`\`\n${fence(c.grant.operation ? line : truncate(line, 2000))}\n\`\`\``,
    http ? (c.cwd ? `页面：${c.cwd}` : "") : `目录：${c.cwd || "（未知）"}`,
    c.grant.fieldSummary ? `规则检查的字段：${c.grant.fieldSummary}` : "",
    c.grant.argsHash && !c.grant.shown ? `参数摘要：${c.grant.argsHash.slice(0,16)}` : "",
    c.grant.operation ? cardText(operationFactText(c.grant.operation)) : "",
    c.grant.judgeReason ? `插件判定：${c.grant.judgeReason}` : "",
    c.grant.preApproved ? `已有人批准：${c.grant.preApproved}` : "",
    c.reason ? `原因（Agent 填写）：${c.reason}` : "",
    c.rule.note ? `规则说明：${c.rule.note}` : "",
    `审批人：${c.approver.name}（${c.approver.why}）`,
  ].filter(Boolean).join("\n\n");
  // The web shows it to the approver (the owner for someone without an omem account); Feishu gets the card below.
  const ask = createAsk(app, { runId: c.runId, conversationId: null, userId: c.approver.userId, kind: "approval", question, options: commandChoices(context).map(({ label }) => ({ label })), tool: c.grant.kind, args: { command: c.command, args: c.grant.shown ?? c.args, cwd: c.cwd }, context, allowText: true });
  const sending = sendCard(app, ask.id, context, c.runId).catch(async (e: Error) => {
    console.warn(`[omem] 命令审批卡片没发出去：${e.message}`);
    // Without its card the approver would not hear of it: a notification leading to the web instead.
    const { notify } = await import("../core/notify.ts");
    try { notify(app, { askId: ask.id, userId: ask.userId, title: "有操作等你批准", body: askNotice(ask), link: `#/ui/${ask.id}` }); } catch { /* The web still lists it. */ }
  });
  if (c.grant.egressFallback === undefined && !c.grant.browser) await sending;
  // Past its time nobody can approve it any more.
  setTimeout(() => void expireCommandAsks(app).catch(() => {}), c.rule.expireHours * 3600_000 + 1000).unref();
  return ask;
}

/** A list setting with one more entry on its own line; null when it is there already (entries split on spaces, commas and newlines). */
export function withEntry(current: string, value: string): string | null {
  if (current.split(/[\s,，、]+/).includes(value)) return null;
  return [current.trimEnd(), value].filter(Boolean).join("\n");
}
const rememberLabel = (r: Remember) => r.label ?? "以后不再审批";
/** The judge's "以后不再审批": add its entry to the plugin's own text setting of the person whose call it judged. */
async function rememberJudged(app: App, c: GateContext, by: string, runId: string | null) {
  const r = c.remember!, pluginId = c.judge!.split(":")[0], user = c.member ?? OWNER;
  const { getPlugin } = await import("../plugins/registry.ts");
  const { savePluginSettings } = await import("../plugins/settings.ts");
  const p = getPlugin(pluginId);
  const field = p.manifest.settings.find(x => x.key === r.setting);
  if (!field || field.type !== "text") throw new Error(`插件 ${pluginId} 没有文字设置 ${r.setting}`);
  const current = String(p.env.settings(app, user)[r.setting] ?? "");
  const next = withEntry(current, r.value);
  if (next !== null) {
    savePluginSettings(app, pluginId, p.manifest.settings, user, p.manifest.space?.id ?? "personal", { [r.setting]: next });
    app.emit({ type: "plugin", plugin: pluginId, conversationId: "", settings: true });
  }
  audit(app, by, "operation.remember", c.command, { plugin: pluginId, setting: r.setting, value: r.value, member: user, runId });
}

const fence = (s: string) => s.replace(/```/g, "ʼʼʼ");
/** `POST api.example.com/v1/orders`: what a request is called on cards and in the audit trail. */
function requestLine(op: Extract<Operation, { kind: "http" }>) {
  const u = new URL(op.url);
  return truncate(`${op.method.toUpperCase()} ${u.host}${u.pathname}`, 300);
}

function runInfo(app: App, runId: string | null) {
  if (!runId) return null;
  const r = one<{ title: string; kind: string; input: string }>(app.db, "select title, kind, input from runs where id = ?", runId);
  if (!r) return null;
  const input = safeJson(r.input) as { spec?: string; role?: string; rule?: { name?: string } };
  return { title: r.title, who: input.spec ?? input.role ?? r.kind, rule: input.rule?.name ?? null, link: webLink(app, `#/runs/${runId}`) };
}

/** The approval card (Feishu); `state` once it is settled. */
export function commandCard(app: App, c: GateContext, runId: string | null, state?: { kind: "approved" | "declined" | "expired"; by?: string; text?: string | null }) {
  if (c.pre) return preCard(app, c, state);
  const info = runInfo(app, runId);
  const line = commandLine(c.command, c.shown ?? c.args);
  const guest = c.ruleId?.startsWith("guest/");
  const blocks: Record<string, unknown>[] = [
    { markdown: c.operation ? `**命令**\n${cardText(line)}` : `\`\`\`\n${fence(truncate(line, 1500))}\n\`\`\`` },
    { fields: [{ label: c.kind === "http" ? "页面" : "目录", value: truncate(c.cwd || "（未知）", 200) }, { label: "规则", value: c.browser?.rule ?? c.judge ?? (guest ? "替群里的同事运行" : c.lendChoice ? "借出的浏览器资料：写请求逐条批准" : c.kind === "http" ? `第 ${c.rule + 1} 条` : `第 ${c.rule + 1} 条（${c.command}）`) }] },
  ];
  if (c.operation) blocks.push({ note: cardText(operationFactText(c.operation)) });
  if (c.judgeReason) blocks.push({ note: "插件判定：" + cardText(c.judgeReason) });
  if (c.fieldSummary) blocks.push({ note: `规则检查的字段：${cardText(c.fieldSummary)}` });
  if (c.argsHash && !c.shown) blocks.push({ note: `参数摘要：${c.argsHash.slice(0,16)} · 规则 ${cardText(c.ruleId ?? "")}（版本 ${c.revision}）` });
  if (info) blocks.push({ markdown: `**发起**：${/^https?:/.test(info.link) ? `[${cardText(truncate(info.title, 80))}](${info.link})` : cardText(truncate(info.title, 80))} · ${cardText(info.who)}${info.rule ? ` · 规则「${cardText(info.rule)}」` : ""}` });
  if (c.preApproved) blocks.push({ markdown: `**已有人批准**：${cardText(truncate(c.preApproved, 300))}` });
  if (c.reason) blocks.push({ markdown: guest ? cardText(truncate(c.reason, 600)) : `**原因（Agent 填写）**：${cardText(truncate(c.reason, 600))}` });
  if (c.note && !guest) blocks.push({ markdown: `**${c.browser ? "审批规则" : "这条命令会改什么"}**：${cardText(truncate(c.note, 600))}` });
  blocks.push({ note: `审批人：${cardText(c.approverName)}（${cardText(c.approverWhy)}）` });
  if (!state) {
    blocks.push({ note: `${new Date(c.expiresAt).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone })} 前有效` });
    const choices = commandChoices(c).filter(o => runId || o.action !== "run" || c.judge);
    const buttons = choices.map((o, i) => ({ text: o.label, value: o.action, ...(i === 0 ? { style: "primary" } : {}) }));
    const decline = { text: c.effectChoices === "guest" || c.effectChoices === "owner-lend" ? "不行" : "拒绝", value: "decline", style: "danger" };
    if (c.effectChoices) {
      for (const b of buttons) blocks.push({ buttons: [b] });
      blocks.push({ buttons: [decline] });
    } else blocks.push({ buttons: [...buttons, decline] });
  } else {
    const by = state.by ? `${cardText(state.by)} ` : "";
    blocks.push({ note: state.kind === "approved" ? `${by}已批准${state.text ? `：${cardText(state.text)}` : ""}` : state.kind === "declined" ? `${by}已拒绝${state.text ? `：${cardText(state.text)}` : ""}` : "已过期，没有批准" });
  }
  const title = c.browser ? (state ? "网页请求审批" : "要放行这个网页请求吗？")
    : state ? "命令审批" : c.effectChoices === "guest" || c.effectChoices === "owner-lend" ? "这条命令是只读还是会修改数据？" : "要放行这条命令吗？";
  return { title, color: state?.kind === "approved" ? "green" : state ? "grey" : "orange", blocks };
}

async function sendCard(app: App, askId: string, c: GateContext, runId: string | null) {
  if (!app.config.lark?.enabled || !c.lark) return;
  const sent = await sendLark({ userId: c.lark.id, userIdType: c.lark.idType, bot: "main" }, { card: buildCard(commandCard(app, c, runId) as never) });
  // The approver, and the owner, may press it.
  markAskSent(app, askId);
  recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId, purpose: "command-gate", allowed: [c.lark.id, ...(c.ownerLark && c.ownerLark !== c.lark.id ? [c.ownerLark] : [])], payload: { askId }, bot: "main" });
}

/** The card once the ask is settled (answered on the web, on the card, or expired). */
async function closeCard(app: App, ask: Ask, c: GateContext) {
  const row = one<{ id: string; message_id: string | null }>(app.db, "select id, message_id from card_interactions where purpose = 'command-gate' and json_extract(payload, '$.askId') = ? and message_id is not null order by created_at desc limit 1", ask.id);
  if (!row?.message_id) return;
  closeInteraction(app, row.id, ask.answeredBy ?? "");
  await updateLarkCard(row.message_id, buildCard(commandCard(app, c, ask.runId, settled(app, ask)) as never), c.pre?.bot ?? "main").catch(() => {});
}

function settled(app: App, ask: Ask) {
  const by = ask.answeredBy ? (findUser(app, ask.answeredBy) ? nameForOthers(app, ask.answeredBy) : ask.answeredBy) : undefined;
  return ask.status === "cancelled" ? { kind: "expired" as const } : { kind: ask.approved ? ("approved" as const) : ("declined" as const), by, text: [ask.answer, ask.result].filter(Boolean).join("。") };
}

/** A button on the Feishu card (lark-actions.ts). Returns the card to show. */
export async function decideCommandCard(app: App, payload: { askId?: string }, approve: boolean, by: string, choice?: number | string) {
  const id = String(payload.askId ?? "");
  await expireCommandAsks(app);
  let ask = getAsk(app, id);
  const c = contextOf(app, id);
  if (ask.status === "pending") {
    const { answerAsk } = await import("./asks.ts");
    const index = typeof choice === "string" ? commandChoices(c).findIndex(o => o.action === choice)
      : choice === 2 && ask.options[1]?.label === "以后不再审批" ? 1 : choice;
    ask = await answerAsk(app, id, { approved: approve, by, choice: ask.options.length ? index : undefined });
  }
  return commandCard(app, c, ask.runId, settled(app, ask));
}

/** Pending approvals past their time: closed, the card says so, and whoever asked hears of it. */
export async function expireCommandAsks(app: App) {
  const due = all<{ id: string }>(app.db, "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'command-gate' and json_extract(context, '$.expiresAt') < ?", now());
  for (const r of due) {
    cancelAsk(app, r.id);
    const ask = getAsk(app, r.id);
    const c = safeJson(one<{ context: string }>(app.db, "select context from asks where id = ?", r.id)?.context) as GateContext;
    record(app, ask.runId, "omem", "command.expire", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: c.approverName, result: "审批过期，没有放行", rule: c.rule, askId: r.id });
    await closeCard(app, ask, c).catch(() => {});
    if (!c.browser) await tellRun(app, ask, c, `命令 ${c.pre ? preCommands(c).map((p) => `\`${truncate(commandLine(p.command, p.shown), 300)}\``).join("、") : `\`${truncate(commandLine(c.command, c.args), 300)}\``} 的审批过期了（${c.approverName === "本人" ? nameForOthers(app, OWNER) : c.approverName} 没有批准）。没有执行；还需要的话再提一次。`);
  }
  return due.length;
}

/** An answer nobody's command was waiting for: wake the run that asked, or tell the owner. */
async function tellRun(app: App, ask: Ask, c: GateContext, note: string) {
  const runId = ask.runId;
  const { notify } = await import("../core/notify.ts");
  // Nothing is left to pick the decision up. The approver's own card already shows how it ended: when
  // that was the owner, this is only a record on the web; someone else's decision the owner hears of
  // with the day's other progress.
  const fallback = () => notify(app, { title: "命令审批有了结果", body: note, link: runId ? `#/runs/${runId}` : "#/", urgency: c.approverName === "本人" ? "silent" : "later" });
  if (!runId) return fallback();
  const r = one<{ input: string; user_id: string | null }>(app.db, "select input,user_id from runs where id = ?", runId);
  const input = safeJson(r?.input) as { conversationId?: string; threadId?: string; spec?: string; itemStepApproval?: string };
  // An approval received while the original request is waiting still goes through signalDecision.
  // Once it is no longer waiting, don't start an untracked second attempt at this one-shot step.
  if (input.itemStepApproval) return notify(app, { userId: r?.user_id ?? OWNER, title: "事项步骤的命令审批有了结果",
    body: "原执行轮已不在等这项审批，不会自动再执行。请先核对步骤结果。", link: `#/runs/${runId}` });
  const conversationId = input.conversationId ?? input.threadId;
  const target = conversationId ? { conversationId } : input.spec ? { spec: input.spec, resumeRunId: runId } : null;
  if (!target) return fallback();
  try {
    const { fireWake } = await import("./wakes.ts");
    const w = fireWake(app, { note, target, setBy: { runId, agent: "命令审批" }, setAt: ask.createdAt });
    if (w.runId && ask.approved) run(app.db, "update asks set context=json_set(context,'$.retryRunId',?) where id=?", w.runId, ask.id);
    if (w.skipped) fallback();
  } catch (e) {
    console.warn(`[omem] 命令审批后唤醒运行 ${runId} 失败：${(e as Error).message}`);
    fallback();
  }
}

registerAskHandler("command-gate", async (app, ask, context) => {
  const c = context as unknown as GateContext;
  const by = settled(app, ask).by ?? ask.answeredBy ?? "";
  if (c.browser) {
    if (ask.approved && ask.choice === 1) {
      const rules = [...currentRules(app)];
      const at = c.ruleId ? rules.findIndex(r => r.id === c.ruleId) : -1;
      rules.splice(at < 0 ? rules.length : at, 0, c.browser.allowRule);
      saveOperationRules(app, rules);
    }
    audit(app, ask.answeredBy ?? OWNER, "browser.answer", c.command, { browserId: c.browser.browserId, runId: ask.runId,
      method: c.browser.method, host: c.browser.host, path: c.browser.path, askId: ask.id, approved: ask.approved, reason: "approval" });
    await closeCard(app, getAsk(app, ask.id), c).catch(() => {});
    return;
  }
  if (c.pre) return preAnswered(app, ask, c, by);
  if (ask.approved && c.ruleId) {
    const remember = !!(c.judge && c.remember && ask.choice === c.rememberChoice);
    // This call goes through once; later ones pass because the plugin's own list now has them.
    const picked = commandChoices(c)[ask.choice ?? 0]?.action;
    const scope = remember ? "once" : picked === "always" ? "always" : picked === "run" ? "run" : "once";
    if (remember) await rememberJudged(app, c, ask.answeredBy ?? "", ask.runId).catch(e => record(app, ask.runId, ask.answeredBy ?? "", "command.remember", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: by, result: `没记住“以后不再审批”：${(e as Error).message}`, rule: c.rule, askId: ask.id }));
    if (scope === "always" && !c.egressFallback) {
      const rules = currentRules(app);
      if (rules.some(r => r.id === c.ruleId && r.revision === c.revision))
        saveOperationRules(app, rules.map(r => r.id === c.ruleId ? { ...r, action: "allow" } : r));
    }
    const reuse = ask.answeredBy === OWNER && ask.choice === null ? c.reuse : "once";
    run(app.db, "update asks set context=json_set(context,'$.scope',?,'$.grantUntil',?,'$.reuse',?) where id=?", scope,new Date(Date.now() + c.expireHours * 3600_000).toISOString(),reuse,ask.id);
    if (c.ownerLend && c.argsHash && ask.answeredBy === OWNER && ask.runId) noteOwnerLent(ask.runId, c.argsHash);
    audit(app, ask.answeredBy!, "operation.approve", c.command, {kind:c.kind, ruleId:c.ruleId, revision:c.revision, member:c.member, runId:ask.runId, approver:ask.answeredBy, approverWhy:c.approverWhy, scope, result:"批准",argsHash:c.argsHash});
  }
  record(app, ask.runId, ask.answeredBy ?? "", ask.approved ? "command.approve" : "command.reject", { command: c.command, args: c.shown ?? c.args, cwd: c.cwd, approver: by, result: ask.approved ? `${by} 批准` : `${by} 拒绝${ask.answer ? `：${truncate(ask.answer, 200)}` : ""}`, rule: c.rule, askId: ask.id });
  const fresh = getAsk(app, ask.id);
  await closeCard(app, fresh, c).catch(() => {});
  if (signalDecision(fresh)) return;
  if (c.egressFallback !== undefined) return;
  const line = `\`${truncate(commandLine(c.command, c.shown ?? c.args), 300)}\``;
  await tellRun(
    app,
    fresh,
    c,
    ask.approved
      ? `${by} 已批准命令 ${line}（目录 ${c.cwd || "未知"}）。请在同一目录原样重新执行这条命令${ask.choice == null && ask.answeredBy === OWNER && c.reuse === "window" ? `；${c.expireHours} 小时内同样的命令不用再批` : ""}。`
      : `${by} 拒绝了命令 ${line}${ask.answer ? `，理由：${ask.answer}` : ""}。没有执行；不要换方式绕过，按理由调整做法，或把情况告诉提问的人。`,
  );
}, (app, ask, context, by, answer) => {
  const c = context as GateContext;
  if (c.callerOnly && by !== ask.userId) throw new HttpError(403, "只有这次运行的调用者能批准");
  if (c.expiresAt <= now()) throw new Error("审批卡片已过期");
  if (c.pre) {
    if (!c.pre.approvers.some((p) => p.userId === by)) throw new HttpError(403, `只有卡片上列出的审批人（${c.approverName}）能批准或拒绝`);
    if ((answer.choice ?? 0) > 0) throw new HttpError(400, "这张卡片只能批准这一次");
    if (by !== OWNER && !activeUser(findUser(app, by))) throw new HttpError(403, "审批人已不是有效的成员");
    return;
  }
  if (c.browser) {
    if ((answer.choice ?? 0) > 0 && (answer.choice !== 1 || by !== OWNER || !c.ownerChoices ||
        digest(currentRules(app).map(r => [r.id, r.revision])) !== c.browser.rulesVersion)) throw new HttpError(403, "规则已变化或没有记住授权的权限");
    return;
  }
  if (effectChoice(c, answer.choice)) {
    if (by !== OWNER || ask.userId !== OWNER) throw new HttpError(403, "只有本人能认定操作性质");
    return;
  }
  if (c.effectChoices === "guest" && answer.choice === 2) {
    if (by !== OWNER || !c.runChoice || !one(app.db, "select 1 from runs where id=? and status='running'", ask.runId))
      throw new HttpError(403, "只有本人能批准本轮的同类操作，且运行必须有效");
    return;
  }
  if (c.judge && c.remember && answer.choice === c.rememberChoice) {
    if (by !== ask.userId && by !== OWNER) throw new HttpError(403, "只有审批人能设成以后不再审批");
    return;
  }
  if (c.judge && answer.choice === 1 && c.keyed) {
    if (by !== ask.userId || !one(app.db, "select 1 from runs where id=? and status='running'", ask.runId))
      throw new Error("只有审批人能在有效运行中批准同一对象");
    return;
  }
  if (c.lendChoice && answer.choice === 1) {
    if (by !== ask.userId) throw new HttpError(403, "只有借出资料的主人能让这次运行一律放行");
    if (!one(app.db, "select 1 from runs where id=? and status='running'", ask.runId)) throw new Error("运行已结束");
    return;
  }
  if ((answer.choice ?? 0) > 0) {
    const runOnly = !c.ownerChoices && !!c.runChoice && answer.choice === 1;
    if (by !== OWNER || !(c.ownerChoices || runOnly)) throw new Error("只有本人能扩大授权范围");
    if (!runOnly && !c.egressFallback && !currentRules(app).some(r => r.enabled && r.id === c.ruleId && r.revision === c.revision && r.action === "approve")) throw new Error("规则已变化");
    if (commandChoices(c)[answer.choice!]?.action === "run" && !one(app.db, "select 1 from runs where id=? and status='running'", ask.runId)) throw new Error("运行已结束");
  }
}, undefined, (app, ask, context) => {
  const c = context as GateContext;
  const effect = ask.approved && effectChoice(c, ask.choice);
  if (effect && c.operation) return answerOperationFact(app, c.operation, effect, ask.answeredBy!, ask.id, ask.runId);
});

/**
 * The owner told the conversation that this turn may use their login: the cards it is waiting on for calls made
 * for a colleague are approved as the owner, for the rest of the run where the card offers that. Cards for
 * calls a rule or the plugin holds (writes) stay.
 */
export async function releaseGuestCards(app: App, runId: string) {
  const { answerAsk } = await import("./asks.ts");
  const waiting = all<{ id: string; context: string }>(app.db, `select id, context from asks where status='pending' and run_id=?
    and json_extract(context,'$.handler')='command-gate' and json_extract(context,'$.ruleId') like 'guest/%'`, runId);
  let released = 0;
  for (const row of waiting) {
    const c = safeJson(row.context) as GateContext;
    await answerAsk(app, row.id, { approved: true, by: OWNER, choice: c.runChoice ? (c.effectChoices === "guest" ? 2 : 1) : c.effectChoices === "guest" ? undefined : 0 }).then(() => { released++; }, () => { /* Expired or answered meanwhile. */ });
  }
  return released;
}

/** Who can be picked as an approver on the settings page. */
export function approverChoices(app: App) {
  return listUsers(app)
    .filter((u) => u.kind === "person" && !u.disabledAt && u.status !== "pending")
    .map((u) => ({ value: u.id === OWNER ? "owner" : `user:${u.id}`, label: u.id === OWNER ? `本人（${u.name}）` : u.name }));
}
