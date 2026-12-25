import { seqFilter, seqMap } from "../../../core/seq.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { troubleSignature } from "../../base/diagnostics/incident-text.ts";
import type { App } from "../../../core/app.ts";
import { all, one, dbEvent } from "../../../core/db.ts";
import { notifyRecurring } from "../../asks/notify.ts";
import { userName } from "../../../core/users.ts";
import { canReadRun } from "../../identity/permissions.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { truncate } from "../../../core/util.ts";

/**
 * Problems that keep a run's commands from working although the agent did nothing wrong, told to the
 * owner as they happen: the sandbox omem put the run in, the backend's own sandbox, and a refusal the
 * credential plugin did not declare (so no apply link and no fallback to the owner's login). Checked
 * on each failed tool call and status as it is written; nothing scans the event table. The agent's reports
 * about a failed command (report_command_trouble, command-trouble.ts) land here when omem cannot act on
 * them itself: a login omem cannot start, a refusal no plugin handles, a missing program, a sandbox setting
 * that does not exist.
 */
export type TroubleArea = "sandbox" | "sandbox-minimal" | "sandbox-check" | "backend-sandbox" | "access" | "login" | "denied" | "missing-tool";
/** `step`: the failed command as the agent ran it, whole, to see whether it worked later in the run. */
export type Trouble = { area: TroubleArea; signature: string; line: string; command?: string; step?: string; /** Said to the owner instead of the area's usual advice. */ hint?: string };

/** Runs whose commands omem itself put in a sandbox (runner.ts), until their tool token is revoked. */
const boxed = new Set<string>();
export function markSandboxedRun(runId: string) { boxed.add(runId); }
export function unmarkSandboxedRun(runId: string) { boxed.delete(runId); }

/** An error line itself (a path, then the reason; a code the program names), not prose or source that mentions one. */
const SANDBOX_LINE = /\bbwrap: (?!['"`{(])\S.*|(?:: |\] )read-only file system(?=$|[:.,'"\s(])|\bEROFS: read-only|\bcode['"]?:? ?['"]?EROFS\b|这台机器不能按账号启动 Agent|数据只读视图不可用/i;
/** A program saying it goes on without something ("WARNING: proceeding, even though …: Read-only file system") is not why the command failed. */
const WARNING_LINE = /^(?:\x1b\[[\d;]*m)*\[?(?:warn(?:ing)?|警告)\b/i;
const sandboxLine = (text: string) => text.split("\n").map(l => l.trim()).find(l => SANDBOX_LINE.test(l) && !WARNING_LINE.test(l));
const DENIAL = /\b(?:HTTP|status(?:_code)?|errno|code)\W{0,3}(?:401|403)\b|unauthori[sz]ed|forbidden|permission denied|no permission|access denied|not authori[sz]ed|没有权限|无权限|权限不足|无访问权限/i;

/** A login that ran out reads as "unauthorized" too: that is the login's trouble, not a permission nobody declared. */
const EXPIRY = /\b(?:jwt|token|session|credential|login)s?\b.{0,60}\bexpir|\bexpir\w*.{0,30}\b(?:jwt|token|session|credential|login)s?\b|(?:登录|令牌|凭证|会话).{0,8}(?:过期|失效)/i;

const OMEM_NOTICE = /\[omem\](?:(?!\\n).)*/g;

/** Output a sandbox printed while starting or running the command: about the box, never about a login. */
export const sandboxFailure = (text: string) => !!sandboxLine(text);

export { troubleSignature } from "../../base/diagnostics/incident-text.ts";

function textOf(type: string, data: unknown): { text: string; command?: string } | null {
  const d = (data ?? {}) as { status?: string; output?: unknown; text?: unknown; title?: unknown };
  if (type === "tool") {
    if (d.status !== "failed") return null;
    const text = typeof d.output === "string" ? d.output : d.output === undefined ? "" : JSON.stringify(d.output);
    return { text, command: typeof d.title === "string" ? d.title : undefined };
  }
  if (type === "status" && typeof d.text === "string") return { text: d.text };
  return null;
}

/** What a written run event says about the sandbox, if anything. */
export function sandboxTrouble(runId: string, type: string, data: unknown): Trouble | null {
  // A preflight event already has a precise outcome. Its quoted bwrap text
  // is not another failed command from the backend.
  // The agent's own account of a failure (commandTrouble) is handled where it is reported.
  if (type === "status" && data && typeof data === "object" && ("sandboxRecovery" in data || "commandTrouble" in data)) return null;
  const got = textOf(type, data);
  if (!got?.text) return null;
  const found = sandboxLine(got.text);
  if (!found) return null;
  // A status that quotes the error after its own words (an AI switch “不可用（后端报错：bwrap: …”) keeps the error.
  const at = found.indexOf("bwrap: ");
  // …and drops what the status says after it (which AI it switched to), so the same error reads the same.
  // A quote ends at its closing mark (“…输出“bwrap: …”是没有权限”), or the words after it make a second signature.
  const line = at >= 0 ? found.slice(at).split(/”|）[，,]|）$/)[0]! : found;
  const area: TroubleArea = boxed.has(runId) ? "sandbox" : "backend-sandbox";
  return { area, signature: `${area}:${troubleSignature(line)}`, line: truncate(line, 300), command: got.command && truncate(got.command, 160), step: got.command };
}

/** A credential command failed with what reads as a refusal, but the plugin's outcomes did not call it one. */
export function undeclaredDenial(commandName: string, words: string[], output: string): Trouble | null {
  // omem's own notices (a nested command's, which names "没有权限" among the reasons to report, sometimes quoted
  // inside the outer command's JSON) say nothing about the command: drop each up to the next newline, escaped or not.
  const line = output.split("\n").map(l => l.replace(OMEM_NOTICE, "").trim()).find(l => DENIAL.test(l) && !EXPIRY.test(l));
  if (!line) return null;
  const command = [commandName, ...words].join(" ");
  // The subcommand names the problem; the file, service or address it was called with does not make it another one.
  const kind = [commandName, ...words.filter(w => /^[a-z][a-z0-9_-]*$/i.test(w))].join(" ");
  return { area: "access", signature: `access:${kind}`, line: truncate(line, 300), command };
}

const TITLES: Record<TroubleArea, string> = {
  sandbox: "omem 沙箱里的命令出错",
  "sandbox-minimal": "已跳过附加挂载，基础沙箱预检通过",
  "sandbox-check": "挂载授权变更后，沙箱预检未通过",
  "backend-sandbox": "后端自己的沙箱挡住了命令",
  access: "凭据插件没认出这是“没权限”",
  login: "命令的登录失效了",
  denied: "命令没有权限",
  "missing-tool": "命令要的程序没装",
};
const HINTS: Record<TroubleArea, string> = {
  sandbox: "请先看运行记录里的挂载和权限提示，再到设置 → 安全 → 运行的沙箱检查授权。",
  "sandbox-minimal": "无需重发任务。原授权保留，系统会再检查附加路径。",
  "sandbox-check": "这次检查没有启动任务。下轮启动时会复查，必要时尝试去掉附加挂载。",
  "backend-sandbox": "这一轮不在 omem 的沙箱里，报错来自后端自己的沙箱（通常只让写工作目录）。需要时给这个角色开完全访问，或让它把缓存和临时文件放进工作目录。",
  access: "插件没把这个报错认成没权限：要等助手读了输出报告（report_command_trouble），omem 才会发申请链接、用你的登录兜底，助手没报告就不会。经常出现的报错可以在插件的 outcome 里认出来。",
  login: "助手报告这条命令没登录或登录过期。omem 不能替这个命令发起登录：按下面的办法重新登录（成员的命令在他的账号环境里登录）。",
  denied: "助手报告这条命令没有权限。它不归凭据插件管，omem 没法换登录重查或代为申请；需要的话按报错去申请权限。",
  "missing-tool": "助手报告这一轮要用的程序找不到，omem 查过这一轮的 PATH 里确实没有。需要的话装上，或把它所在的目录加进 omem 服务的 PATH。",
};

type Occurrence = { runId: string; userId: string | null; trouble: Trouble; at: number };
/** `runs`: every run it happened in, told or not. `fresh`: those the owner has not been told about yet. */
type Pending = { runs: Occurrence[]; fresh: Occurrence[]; timer?: NodeJS.Timeout; sentAt: number };
const pending = new Map<App, Map<string, Pending>>();
/** A first occurrence is told after a short wait (other runs failing the same way join it); updates at most this often. */
const FIRST_MS = 60_000, UPDATE_MS = 10 * 60_000;
const HELD = new Set<TroubleArea>(["sandbox", "backend-sandbox"]);
/** While the run goes on, how long to wait and see whether it gets past a sandbox error by itself. */
const HOLD_MS = 10 * 60_000;

const FILTERS = new Set(["cd", "export", "set", "echo", "true", "cat", "head", "tail", "grep", "sed", "tee", "sort", "wc"]);
/** The programs a command line runs, each with the first word after it that is not an option ("npm ci"). */
function steps(line: string) {
  const inner = /^\s*(?:\/\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s+(['"]?)([\s\S]+)\1\s*$/.exec(line)?.[2] ?? line;
  return inner.split(/&&|\|\||[;|\n]/).flatMap(part => {
    const words = part.trim().replace(/^[`$(\s]+/, "").split(/\s+/).filter(w => w && !/^\w+=/.test(w) && !/^\d*[<>]/.test(w));
    const program = words[0]?.split("/").at(-1);
    return program && !FILTERS.has(program) ? [{ program, words: words.slice(1), sub: words.slice(1).find(w => !w.startsWith("-")) }] : [];
  });
}

/** The run got past it: the same step worked later, or (an error starting the agent) another attempt finished the run. */
async function recovered(app: App, o: Occurrence, status: string | undefined) {
  if (!HELD.has(o.trouble.area)) return false;
  if (!o.trouble.step) return status === "done";
  const failed = steps(o.trouble.step);
  if (!failed.length) return false;
  return (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool' and at >= ? order by seq", o.runId, new Date(o.at).toISOString())).some(row => {
    const e = JSON.parse(row.data) as { status?: string; title?: unknown };
    if (e.status !== "completed" || typeof e.title !== "string") return false;
    const later = steps(e.title);
    return failed.every(f => later.some(l => l.program === f.program && (!f.sub || l.words.includes(f.sub))));
  });
}

async function flush(app: App, p: Pending, now = false) {
  p.timer = undefined;
  // One the run got past by itself stays in the incidents and is not sent.
  const due: Occurrence[] = [], waiting: Occurrence[] = [];
  for (const o of p.fresh) {
    const status = (await one<{ status: string }>(app.db, "select status from runs where id = ?", o.runId))?.status;
    if (await recovered(app, o, status)) continue;
    (!now && HELD.has(o.trouble.area) && status === "running" && Date.now() - o.at < HOLD_MS ? waiting : due).push(o);
  }
  p.fresh = waiting;
  if (waiting.length) arm(app, p, FIRST_MS);
  if (!due.length) return;
  const recipient = (await hostAccount(app)).userId;
  // A batch can span accounts and the owner may have lost access while the timer was running.
  const visible = await seqFilter(due, r => canReadRun(app, recipient, r.runId));
  const latest = visible.at(-1);
  if (!latest) return;
  const { trouble } = latest;
  const preflight = trouble.area === "sandbox-minimal" || trouble.area === "sandbox-check";
  const users = await seqMap([...new Set(visible.map(r => r.userId))], async u => u ? await userName(app, u) : "后台");
  const body = [
    trouble.hint ?? HINTS[trouble.area],
    preflight ? trouble.line : `报错：${trouble.line}`,
    trouble.command ? `命令：${trouble.command}` : "",
    `涉及：${users.join("、")}；最近的运行：${visible.slice(-5).map(r => `#/runs/${r.runId}`).join("  ")}`,
  ].filter(Boolean).join("\n");
  const title = TITLES[trouble.area];
  await notifyRecurring(app, "run-trouble:" + trouble.signature,
    { userId: recipient, title, body, link: `#/runs/${latest.runId}`, urgency: trouble.area === "backend-sandbox" || preflight ? "later" : "normal", tone: "warning" },
    { hours: 24, again: ({ times, since }) => ({ title: `${title}（${since.slice(5, 16).replace("T", " ")} 起第 ${times} 次通知）` }) });
  p.sentAt = Date.now();
}

function arm(app: App, p: Pending, wait: number) {
  p.timer = setTimeout(() => dbEvent(async () => { try { await flush(app, p); } catch (e) { console.warn("[omem] 运行问题通知失败", e); } }), wait);
  p.timer.unref();
}

/** Tell the owner, folding the same problem across runs: once per run, the first within a minute, then at most every ten. */
export async function reportTrouble(app: App, runId: string, trouble: Trouble) {
  let byKey = pending.get(app);
  if (!byKey) pending.set(app, (byKey = new Map()));
  let p = byKey.get(trouble.signature);
  if (!p) byKey.set(trouble.signature, (p = { runs: [], fresh: [], sentAt: 0 }));
  if (p.runs.some(r => r.runId === runId)) return;
  const seen: Occurrence = { runId, trouble, userId: null, at: Date.now() };
  p.runs.push(seen);
  p.fresh.push(seen);
  if (p.runs.length > 20) p.runs.shift();
  if (p.fresh.length > 20) p.fresh.shift();
  await recordIncident(app, { area: trouble.area.includes("sandbox") ? "sandbox" : "command", code: trouble.area,
    severity: trouble.area === "sandbox-minimal" || trouble.area === "sandbox-check" ? "warn" : "error",
    message: trouble.line, fingerprint: trouble.signature, runId, detail: { command: trouble.command } });
  seen.userId = (await one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", runId))?.user_id ?? null;
  if (p.timer) return;
  arm(app, p, Math.max(FIRST_MS, p.sentAt + UPDATE_MS - Date.now()));
}

/** Called for every run event written (runs.ts addRunEvent); cheap unless a line matches. */
export async function noteRunEvent(app: App, runId: string, type: string, data: unknown) {
  if (type !== "tool" && type !== "status") return;
  const trouble = sandboxTrouble(runId, type, data);
  if (trouble) await reportTrouble(app, runId, trouble);
}

/** Send what is waiting now (tests, shutdown). */
export async function flushTroubles(app: App) {
  for (const p of pending.get(app)?.values() ?? []) {
    if (p.timer) clearTimeout(p.timer);
    await flush(app, p, true);
  }
}
