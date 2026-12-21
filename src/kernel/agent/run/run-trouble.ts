import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { troubleSignature } from "../../base/diagnostics/incident-text.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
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
export type Trouble = { area: TroubleArea; signature: string; line: string; command?: string };

/** Runs whose commands omem itself put in a sandbox (runner.ts), until their tool token is revoked. */
const boxed = new Set<string>();
export function markSandboxedRun(runId: string) { boxed.add(runId); }
export function unmarkSandboxedRun(runId: string) { boxed.delete(runId); }

const SANDBOX_LINE = /\bbwrap: (?!['"`{(])\S.*|Read-only file system|\bEROFS\b|这台机器不能按账号启动 Agent|数据只读视图不可用/;
const DENIAL = /\b(?:HTTP|status(?:_code)?|errno|code)\W{0,3}(?:401|403)\b|unauthori[sz]ed|forbidden|permission denied|no permission|access denied|not authori[sz]ed|没有权限|无权限|权限不足|无访问权限/i;

const OMEM_NOTICE = /\[omem\](?:(?!\\n).)*/g;

/** Output a sandbox printed while starting or running the command: about the box, never about a login. */
export const sandboxFailure = (text: string) => text.split("\n").some(l => SANDBOX_LINE.test(l.trim()));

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
  if (type === "status" && data && typeof data === "object" && "sandboxRecovery" in data) return null;
  const got = textOf(type, data);
  if (!got?.text) return null;
  const found = got.text.split("\n").map(l => l.trim()).find(l => SANDBOX_LINE.test(l));
  if (!found) return null;
  // A status that quotes the error after its own words (an AI switch “不可用（后端报错：bwrap: …”) keeps the error.
  const at = found.indexOf("bwrap: ");
  // …and drops what the status says after it (which AI it switched to), so the same error reads the same.
  // A quote ends at its closing mark (“…输出“bwrap: …”是没有权限”), or the words after it make a second signature.
  const line = at >= 0 ? found.slice(at).split(/”|）[，,]|）$/)[0]! : found;
  const area: TroubleArea = boxed.has(runId) ? "sandbox" : "backend-sandbox";
  return { area, signature: `${area}:${troubleSignature(line)}`, line: truncate(line, 300), command: got.command && truncate(got.command, 160) };
}

/** A credential command failed with what reads as a refusal, but the plugin's outcomes did not call it one. */
export function undeclaredDenial(commandName: string, words: string[], output: string): Trouble | null {
  // omem's own notices (a nested command's, which names "没有权限" among the reasons to report, sometimes quoted
  // inside the outer command's JSON) say nothing about the command: drop each up to the next newline, escaped or not.
  const line = output.split("\n").map(l => l.replace(OMEM_NOTICE, "").trim()).find(l => DENIAL.test(l));
  if (!line) return null;
  const command = [commandName, ...words].join(" ");
  return { area: "access", signature: `access:${command}`, line: truncate(line, 300), command };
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

type Occurrence = { runId: string; userId: string | null; trouble: Trouble };
type Pending = { runs: Occurrence[]; times: number; timer?: NodeJS.Timeout; sentAt: number };
const pending = new Map<App, Map<string, Pending>>();
/** A first occurrence is told after a short wait (other runs failing the same way join it); updates at most this often. */
const FIRST_MS = 60_000, UPDATE_MS = 10 * 60_000;

function flush(app: App, p: Pending) {
  p.timer = undefined;
  if (!p.times) return;
  const recipient = hostAccount(app).userId;
  // A batch can span accounts and the owner may have lost access while the timer was running.
  const visible = p.runs.slice(-p.times).filter(r => canReadRun(app, recipient, r.runId));
  p.times = 0;
  const latest = visible.at(-1);
  if (!latest) return;
  const { trouble } = latest;
  const preflight = trouble.area === "sandbox-minimal" || trouble.area === "sandbox-check";
  const users = [...new Set(visible.map(r => r.userId))].map(u => u ? userName(app, u) : "后台");
  const body = [
    HINTS[trouble.area],
    preflight ? trouble.line : `报错：${trouble.line}`,
    trouble.command ? `命令：${trouble.command}` : "",
    `涉及：${users.join("、")}；最近的运行：${visible.slice(-5).map(r => `#/runs/${r.runId}`).join("  ")}`,
  ].filter(Boolean).join("\n");
  const title = TITLES[trouble.area];
  notifyRecurring(app, "run-trouble:" + trouble.signature,
    { userId: recipient, title, body, link: `#/runs/${latest.runId}`, urgency: trouble.area === "backend-sandbox" || preflight ? "later" : "normal", tone: "warning" },
    { hours: 24, again: ({ times, since }) => ({ title: `${title}（${since.slice(5, 16).replace("T", " ")} 起第 ${times} 次通知）` }) });
  p.sentAt = Date.now();
}

/** Tell the owner, folding the same problem across runs: once per run, the first within a minute, then at most every ten. */
export function reportTrouble(app: App, runId: string, trouble: Trouble) {
  let byKey = pending.get(app);
  if (!byKey) pending.set(app, (byKey = new Map()));
  let p = byKey.get(trouble.signature);
  if (!p) byKey.set(trouble.signature, (p = { runs: [], times: 0, sentAt: 0 }));
  if (p.runs.some(r => r.runId === runId)) return;
  recordIncident(app, { area: trouble.area.includes("sandbox") ? "sandbox" : "command", code: trouble.area,
    severity: trouble.area === "sandbox-minimal" || trouble.area === "sandbox-check" ? "warn" : "error",
    message: trouble.line, fingerprint: trouble.signature, runId, detail: { command: trouble.command } });
  const userId = one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", runId)?.user_id ?? null;
  p.runs.push({ runId, trouble, userId });
  if (p.runs.length > 20) p.runs.shift();
  p.times++;
  if (p.timer) return;
  const wait = Math.max(FIRST_MS, p.sentAt + UPDATE_MS - Date.now());
  const entry = p;
  p.timer = setTimeout(() => { try { flush(app, entry); } catch (e) { console.warn("[omem] 运行问题通知失败", e); } }, wait);
  p.timer.unref();
}

/** Called for every run event written (runs.ts addRunEvent); cheap unless a line matches. */
export function noteRunEvent(app: App, runId: string, type: string, data: unknown) {
  if (type !== "tool" && type !== "status") return;
  const trouble = sandboxTrouble(runId, type, data);
  if (trouble) reportTrouble(app, runId, trouble);
}

/** Send what is waiting now (tests, shutdown). */
export function flushTroubles(app: App) {
  for (const p of pending.get(app)?.values() ?? []) {
    if (p.timer) clearTimeout(p.timer);
    flush(app, p);
  }
}
