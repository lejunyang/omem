import { withNetworkPolicy } from "../egress/network-policy.ts";
import { readCommandQuota, type ModelLoad } from "./quota-command.ts";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { one, run } from "../../../core/db.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { catalogEntry } from "../backends/catalog.ts";
import { codexNoPluginPrefetch } from "../backends/codex-launch.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { reconcileAccountQuota, sourceOf } from "../backends/capacity.ts";
import { launch, resolveCommand, stop } from "../host/spawn.ts";
import type { AgentEvent } from "../types.ts";
import { readAntigravityQuota } from "./antigravity-quota.ts";
import { modelLabel } from "../ai/model-names.ts";

/**
 * The plan usage limits of the account behind a backend (its source): what share of each window
 * (Codex: a 5-hour one on some plans and a weekly one; Claude: 5 hours, the week, per model) is used
 * and when it resets. Read without spending any of it — Codex through `codex app-server`
 * (account/rateLimits/read), Claude through its local `/usage` command in an ACP session — and kept
 * current by the rate-limit events a turn reports (`_claude/rateLimit` on usage_update, the CLI's
 * rate_limit_event). Kept in kv per source, and per user for a user's own account (read in their
 * sandbox, quotaKey); a window whose reset has passed counts as unknown.
 *
 * What it is for: a role run's choices put an account that is nearly out last (`quotaAvoid`), and
 * list_ai_backends shows the numbers so the assistant can weigh them. A spent account is still left
 * out by the error path (capacity.ts markOutOfQuota).
 */

export type QuotaWindow = {
  /** "5h", "7d", "7d · Opus" … */
  name: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
  /** A window that counts only one family of models (lower case, matched against the model name). */
  model?: string;
  /** Model names advertised by a provider's group; [] means display only (scope unknown). */
  models?: string[];
};
export type QuotaSnapshot = { at: string; via: "codex-app-server" | "claude-usage" | "antigravity-usage" | "command" | "event"; plan?: string; windows: QuotaWindow[]; loads?: ModelLoad[]; loadReadAt?: string; error?: string };

const KEY = "agent_quota";
const DAY = 86_400_000;

export const quotaKind = (p: AgentProfile) => catalogEntry(sourceOf(p))?.quota;

/**
 * Where an account's numbers are kept: its source for the machine's own login (the owner's), and
 * `<source>@acct:<user>` for a user's own account (agents/accounts.ts), read in that user's sandbox.
 */
export const quotaKey = (p: AgentProfile) => {
  const a = accountOf(p);
  return a ? `${sourceOf(p)}@acct:${a.userId}` : sourceOf(p);
};

function store(app: App): Record<string, QuotaSnapshot> {
  if (!app.db) return {};
  try { return JSON.parse(one<{ value: string }>(app.db, "select value from kv where key = ?", KEY)?.value ?? "{}"); } catch { return {}; }
}
function save(app: App, key: string, snap: QuotaSnapshot) {
  const all = store(app);
  all[key] = snap;
  run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", KEY, JSON.stringify(all));
}
/** A user's numbers go with their account (accounts.ts removeAccount). */
export function forgetQuota(app: App, userId: string, source?: string) {
  const all = store(app);
  const keys = Object.keys(all).filter((k) => k.endsWith(`@acct:${userId}`) && (!source || k === `${source}@acct:${userId}`));
  if (!keys.length) return;
  for (const k of keys) delete all[k];
  run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", KEY, JSON.stringify(all));
}

export function quotaOf(app: App, p: AgentProfile): QuotaSnapshot | null {
  return quotaKind(p) ? store(app)[quotaKey(p)] ?? null : null;
}

function spentLoadThreshold(p: AgentProfile) {
  const kind = quotaKind(p);
  return typeof kind === "object" && kind.soft ? kind.spentLoadThreshold : undefined;
}

export function loadSettings(app: App, p: AgentProfile) {
  const cap = app.config.agents.capacity;
  const own = cap.quotaBySource?.[sourceOf(p)];
  const spent = spentLoadThreshold(p);
  const softBelow = own?.softQuotaLoadBelow ?? spent ?? cap.softQuotaLoadBelow ?? 80;
  return {
    maxAgeMs: (own?.loadMaxAgeMinutes ?? cap.loadMaxAgeMinutes ?? 3) * 60_000,
    softBelow,
    avoidAbove: own?.loadAvoidAbove ?? cap.loadAvoidAbove ?? 100,
  };
}

/** Only a fresh reading of this model can affect selection. Missing fields stay unknown. */
export function loadOf(app: App, p: AgentProfile, now = Date.now()) {
  const snap = quotaOf(app, p);
  if (!snap?.loadReadAt || now - Date.parse(snap.loadReadAt) >= loadSettings(app, p).maxAgeMs || !p.model) return null;
  const load = snap.loads?.find(l => l.model.toLowerCase() === p.model!.toLowerCase());
  return load ? { ...load, readAt: snap.loadReadAt } : null;
}

export function excessiveLoad(app: App, p: AgentProfile, now = Date.now()): string | null {
  const kind = quotaKind(p);
  if (typeof kind !== "object" || kind.skipLoadAbove === undefined) return null;
  const percent = loadOf(app, p, now)?.loadPercent;
  return percent !== undefined && percent > kind.skipLoadAbove ? `${modelLabel(p.model, p.id)} 负载 ${percent}%，超过 ${kind.skipLoadAbove}%，跳过` : null;
}

/** Still worth trying if there is no better option, unlike an excessive load. */
export function spentUnderLoad(app: App, p: AgentProfile, now = Date.now()) {
  if (spentLoadThreshold(p) === undefined || !p.model) return null;
  const load = loadOf(app, p, now);
  if (load?.loadPercent === undefined || load.loadPercent < loadSettings(app, p).softBelow) return null;
  const model = p.model.toLowerCase();
  const spent = liveWindows(quotaOf(app, p), model, now).some(w => w.usedPercent >= 100 &&
    (w.models ? w.models.includes(model) : w.model === model));
  return spent ? `${modelLabel(p.model, p.id)} 额度用完，负载 ${load.loadPercent}%，排队可能很久` : null;
}

export function loadAvoid(app: App, p: AgentProfile, now = Date.now()): string | null {
  if (spentLoadThreshold(p) !== undefined) return excessiveLoad(app, p, now) ?? spentUnderLoad(app, p, now);
  const load = loadOf(app, p, now);
  if (load?.loadPercent === undefined || load.loadPercent < loadSettings(app, p).avoidAbove) return null;
  return `${modelLabel(p.model, p.id)} 负载 ${load.loadPercent}%，排队可能很久`;
}

/** Windows still running (their reset not past) and relevant to the profile's model. */
function liveWindows(snap: QuotaSnapshot | null, model?: string | null, now = Date.now()) {
  return (snap?.windows ?? []).filter((w) => (!w.resetsAt || Date.parse(w.resetsAt) > now)
    && (!w.model || !model || model.toLowerCase().includes(w.model))
    && (w.models === undefined || !model || w.models.some(m => `-${model.toLowerCase()}-`.includes(`-${m}-`))));
}

/** Why this model should go after the others now, or null: a fresh load past `loadAvoidAbove`, or planAvoid. */
export function quotaAvoid(app: App, p: AgentProfile, now = Date.now()): string | null {
  return loadAvoid(app, p, now) ?? planAvoid(app, p, now);
}

/**
 * The account's own reason: a window used past `quotaAvoidAbove`, or a window of a day or longer with
 * less than `quotaPerDayBelow` percent left per day until it resets (a day at least: the last hours
 * before a reset are not stretched out). A spent soft window counts only while the load is not low.
 */
function planAvoid(app: App, p: AgentProfile, now = Date.now()): string | null {
  if (!app.db || !quotaKind(p) || spentLoadThreshold(p) !== undefined) return null;
  const cap = app.config.agents.capacity;
  const own = cap.quotaBySource?.[sourceOf(p)] ?? {};
  const quotaAvoidAbove = own.avoidAbove ?? cap.quotaAvoidAbove ?? 90;
  const quotaPerDayBelow = own.perDayBelow ?? cap.quotaPerDayBelow ?? 0;
  const kind = quotaKind(p);
  const soft = typeof kind === "object" && kind.soft === true;
  const load = loadOf(app, p, now);
  const low = load?.loadPercent !== undefined && load.loadPercent < loadSettings(app, p).softBelow;
  for (const w of liveWindows(quotaOf(app, p), p.model, now)) {
    // A grouped limit cannot choose a backend's unspecified default model for it.
    if (w.models && !p.model) continue;
    if (soft && low) continue;
    if (soft && w.usedPercent >= 100) return `额度用完·${load?.loadPercent === undefined ? "负载未知" : `负载 ${load.loadPercent}%`}`;
    if (quotaAvoidAbove < 100 && w.usedPercent >= quotaAvoidAbove) return `${w.name} 已用 ${Math.round(w.usedPercent)}%`;
    const perDay = perDayLeft(w, now);
    if (quotaPerDayBelow > 0 && perDay !== null && perDay < quotaPerDayBelow) return `${w.name} 剩 ${Math.round(100 - w.usedPercent)}%，距重置 ${days(w, now)} 天，每天约 ${perDay.toFixed(1)}%`;
  }
  return null;
}

/**
 * A known window for this model, including a spent window even when early avoidance is disabled.
 * A spent soft window still serves requests: quotaAvoid weighs it against the load.
 */
export function quotaPressure(app: App, p: AgentProfile) {
  const windows = liveWindows(quotaOf(app, p), p.model).filter(w => !w.models || p.model);
  const kind = quotaKind(p);
  const spent = !(typeof kind === "object" && kind.soft) && windows.find(w => w.usedPercent >= 100);
  const load = loadAvoid(app, p);
  // A provider that queues only spent accounts at lower priority needs both signals.
  if (spentLoadThreshold(p) !== undefined) return { known: windows.length > 0, reason: load, plan: load };
  // Other providers report model-wide load separately from account pressure.
  const plan = spent ? `${spent.name} 已用完` : planAvoid(app, p);
  return { known: windows.length > 0, reason: load ?? plan, plan };
}

const days = (w: QuotaWindow, now: number) => (w.resetsAt ? Math.round(((Date.parse(w.resetsAt) - now) / DAY) * 10) / 10 : null);
/** Remaining percent per day until the reset, for windows of a day or longer. */
export function perDayLeft(w: QuotaWindow, now = Date.now()): number | null {
  if (!w.resetsAt || (w.windowMinutes ?? 0) < 1440) return null;
  const d = Math.max((Date.parse(w.resetsAt) - now) / DAY, 1);
  return Math.max(0, 100 - w.usedPercent) / d;
}

function resetsIn(iso: string | undefined, now: number) {
  if (!iso) return undefined;
  const m = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
  return d ? `${d}天${h}小时` : h ? `${h}小时${min}分` : `${min}分`;
}

/** What the assistant and the settings page see for one account. */
export function quotaView(app: App, p: AgentProfile, now = Date.now()) {
  const snap = quotaOf(app, p);
  if (!snap) return null;
  const windows = liveWindows(snap, null, now).map((w) => {
    const perDay = perDayLeft(w, now);
    return { name: w.name, used: Math.round(w.usedPercent), ...(w.model ? { model: w.model } : {}), ...(w.resetsAt ? { resetsAt: w.resetsAt, resetsIn: resetsIn(w.resetsAt, now) } : {}), ...(perDay !== null ? { perDayLeft: Math.round(perDay * 10) / 10 } : {}) };
  });
  const avoid = quotaAvoid(app, p, now);
  const kind = quotaKind(p);
  const soft = typeof kind === "object" && kind.soft === true;
  const loadStale = !snap.loadReadAt || now - Date.parse(snap.loadReadAt) >= loadSettings(app, p).maxAgeMs;
  const loads = (snap.loads ?? []).map(l => ({ model: l.model, loadPercent: loadStale ? null : l.loadPercent ?? null,
    queueSize: loadStale ? null : l.queueSize ?? null, outQpm: loadStale ? null : l.outQpm ?? null, totalQpm: loadStale ? null : l.totalQpm ?? null }));
  return { source: sourceOf(p), plan: snap.plan ?? null, readAt: snap.at, windows, soft, loads, loadReadAt: snap.loadReadAt ?? null, loadStale,
    ...(avoid ? { avoid } : {}), ...(snap.error ? { error: snap.error } : {}) };
}

// ---------------------------------------------------------------- reading

const windowName = (mins: number | undefined) => (mins === 300 ? "5h" : mins === 10080 ? "7d" : mins ? (mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`) : "?");

type CodexWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null } | null | undefined;
type CodexSnapshot = { limitId?: string | null; limitName?: string | null; primary?: CodexWindow; secondary?: CodexWindow; planType?: string | null };

/** account/rateLimits/read's result → windows. Which window is 5 hours or a week is told by its length, not its slot. */
export function parseCodexRateLimits(r: { rateLimits?: CodexSnapshot; rateLimitsByLimitId?: Record<string, CodexSnapshot | null> | null }): { plan?: string; windows: QuotaWindow[] } {
  const snaps = Object.entries(r.rateLimitsByLimitId ?? {}).filter((e): e is [string, CodexSnapshot] => !!e[1]);
  if (!snaps.length && r.rateLimits) snaps.push([r.rateLimits.limitId ?? "codex", r.rateLimits]);
  const windows: QuotaWindow[] = [];
  let plan: string | undefined;
  for (const [id, s] of snaps) {
    plan ??= s.planType ?? undefined;
    const own = (s.limitId ?? id) !== "codex";
    const label = own ? (s.limitName ?? s.limitId ?? id) : "";
    for (const w of [s.primary, s.secondary]) {
      if (!w || typeof w.usedPercent !== "number") continue;
      const mins = w.windowDurationMins ?? undefined;
      windows.push({
        name: own ? `${windowName(mins)} · ${label}` : windowName(mins),
        usedPercent: w.usedPercent,
        ...(mins ? { windowMinutes: mins } : {}),
        ...(w.resetsAt ? { resetsAt: new Date(w.resetsAt * 1000).toISOString() } : {}),
        ...(own ? { model: label.toLowerCase() } : {}),
      });
    }
  }
  return { plan, windows };
}

/** The `codex` that answers app-server requests: on PATH, else the one the codex-acp package carries. */
export function codexCommand(p: AgentProfile): { command: string; args: string[] } | null {
  if (p.transport === "codex-cli" && resolveCommand(p.command)) return { command: p.command, args: [] };
  if (resolveCommand("codex")) return { command: "codex", args: [] };
  const found = resolveCommand(p.command);
  if (!found) return null;
  try {
    const script = found.prefix.find((a) => /\.(c|m)?js$/i.test(a)) ?? realpathSync(found.file);
    const pkg = createRequire(script).resolve("@openai/codex/package.json");
    const bin = JSON.parse(readFileSync(pkg, "utf8")).bin;
    const rel = typeof bin === "string" ? bin : bin?.codex;
    return rel ? { command: process.execPath, args: [join(dirname(pkg), rel)] } : null;
  } catch {
    return null;
  }
}

async function readCodex(p: AgentProfile, signal?: AbortSignal, timeoutMs = 20_000): Promise<{ plan?: string; windows: QuotaWindow[] }> {
  const cmd = codexCommand(p);
  if (!cmd) throw new Error("找不到 codex 命令（app-server）");
  // A user's own account: the same command in their sandbox, in their account folder (CODEX_HOME there).
  const account = accountOf(p);
  const child = launch(cmd.command, [...cmd.args, "app-server", ...codexNoPluginPrefetch], { cwd: account?.home ?? process.cwd(), env: p.env, sandbox: account });
  const onAbort = () => stop(child);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("codex app-server 没有及时回答")), timeoutMs);
      let buf = "";
      const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
      child.once("error", (e) => { clearTimeout(timer); reject(e); });
      child.once("close", (code) => { clearTimeout(timer); reject(new Error(`codex app-server 退出（${code}）`)); });
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let m: { id?: number; result?: unknown; error?: { message?: string } };
          try { m = JSON.parse(line); } catch { continue; }
          if (m.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read" });
          } else if (m.id === 2) {
            clearTimeout(timer);
            if (m.error) reject(new Error(m.error.message ?? "account/rateLimits/read 失败"));
            else resolve(parseCodexRateLimits(m.result as never));
          }
        }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "omem", version: "0" } } });
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stop(child);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Nov 9, 3:00 PM GMT+8" (no year) → the next such moment. */
export function parseResetText(text: string, now = new Date()): string | undefined {
  const m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2}):(\d{2})\s*([AP]M)?\s*(?:GMT|UTC)?([+-]\d{1,2}(?::?\d{2})?)?/.exec(text.trim());
  if (!m || !MONTHS.includes(m[1])) return undefined;
  let h = Number(m[3]) % (m[5] ? 12 : 24);
  if (m[5]?.toUpperCase() === "PM") h += 12;
  const tz = m[6] ? /^([+-])(\d{1,2}):?(\d{2})?$/.exec(m[6]) : null;
  const offset = tz ? (tz[1] === "-" ? -1 : 1) * (Number(tz[2]) * 60 + Number(tz[3] ?? 0)) : -now.getTimezoneOffset();
  for (const year of [now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
    const at = Date.UTC(year, MONTHS.indexOf(m[1]), Number(m[2]), h, Number(m[4])) - offset * 60_000;
    if (at > now.getTime() - DAY) return new Date(at).toISOString();
  }
  return undefined;
}

/**
 * The `/usage` answer of claude-agent-acp ("**5-hour limit** — **42%** · Resets Nov 9, 3:00 PM GMT+8",
 * "**Weekly · all models** — …", "**Weekly · Opus** — …") → windows. Claude Code's own text, when
 * the adapter falls back to it, has "Current session" / "Current week (all models)" and "N% used".
 */
export function parseClaudeUsage(text: string, now = new Date()): { plan?: string; windows: QuotaWindow[] } {
  const windows: QuotaWindow[] = [];
  const plan = /Claude (\S+) subscription usage/.exec(text)?.[1];
  const named = (label: string): Pick<QuotaWindow, "name" | "windowMinutes" | "model"> | null => {
    const l = label.toLowerCase();
    if (/5-hour|current session/.test(l)) return { name: "5h", windowMinutes: 300 };
    if (/all models|^weekly$|current week$/.test(l) || /current week \(all models\)/.test(l)) return { name: "7d", windowMinutes: 10080 };
    const fam = /(?:weekly|current week)\s*(?:·|\()\s*([^)]+?)\)?(?: only)?$/i.exec(label)?.[1]?.trim();
    return fam ? { name: `7d · ${fam}`, windowMinutes: 10080, model: fam.toLowerCase() } : null;
  };
  for (const m of text.matchAll(/^\*\*(.+?)\*\* — \*\*(\d+(?:\.\d+)?)%\*\*(?: · Resets (.+))?$/gm)) {
    const w = named(m[1].replace(/\\(.)/g, "$1"));
    if (w) windows.push({ ...w, usedPercent: Number(m[2]), ...(m[3] ? { resetsAt: parseResetText(m[3], now) } : {}) });
  }
  if (!windows.length) {
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    lines.forEach((l, i) => {
      const w = named(l);
      if (!w) return;
      const near = lines.slice(i + 1, i + 4).join(" ");
      const used = /(\d+(?:\.\d+)?)%\s*used/i.exec(near);
      if (used) windows.push({ ...w, usedPercent: Number(used[1]) });
    });
  }
  return { plan, windows };
}

async function readClaude(app: App, p: AgentProfile, signal?: AbortSignal): Promise<{ plan?: string; windows: QuotaWindow[] }> {
  const { listAgentProfiles } = await import("../run/runner.ts");
  const found = p.transport === "acp" ? p : listAgentProfiles(app, accountOf(p)?.userId ?? hostAccount(app).userId).find((q) => q.transport === "acp" && q.installed && sourceOf(q) === sourceOf(p) && !q.keyRef);
  if (!found) throw new Error("读 Claude 额度要装 claude-agent-acp");
  // A user's own account keeps it: read in their sandbox, from their account folder (never the data folder).
  const account = accountOf(p);
  const acp = account && !accountOf(found) ? { ...found, ownAccount: account } : found;
  const { runAcp } = await import("../acp/run-acp.ts");
  const { sessionCleanup } = await import("../session/session-cleanup.ts");
  const cwd = account?.home ?? app.home;
  const cleanup = await sessionCleanup(app, acp, { cwd }, () => {});
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    // /usage is a local command: Claude Code answers it without the model.
    const r = await withNetworkPolicy(app, acp, { signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal }, (profile, guarded) => runAcp({ ...profile, model: undefined, effort: undefined }, { app, cwd, cleanup, prompt: "/usage", modes: ["read-only"], signal: guarded }, () => {}));
    const parsed = parseClaudeUsage(r.text);
    if (!parsed.windows.length)
      throw new Error(/^## Usage/m.test(r.text) && !/### Limits/.test(r.text) ? "Claude Code 没有报套餐额度（没登录订阅账号，或用的是 API Key）" : `没有从 /usage 的回答里读到额度：${r.text.slice(0, 160)}`);
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

const inflight = new WeakMap<App, Map<string, Promise<QuotaSnapshot | null>>>();
/** A failed read is not retried for a while (a backend that is not logged in is not started every few minutes). */
const RETRY_AFTER_ERROR = 6 * 3_600_000;

/** Read the account's limits again when what is kept is older than `maxAgeMs`. Never throws. */
export async function refreshQuota(app: App, p: AgentProfile, maxAgeMs = 10 * 60_000): Promise<QuotaSnapshot | null> {
  const kind = quotaKind(p);
  if (!kind || p.keyRef) return null;
  const via = typeof kind === "object" ? "command" : kind;
  const source = quotaKey(p);
  const old = store(app)[source];
  // maxAgeMs 0: the owner asked to read now, failed or not.
  if (old && maxAgeMs > 0 && Date.now() - Date.parse(old.at) < (old.error && old.via !== "event" ? (typeof kind === "object" && kind.mapping?.loadPercent ? maxAgeMs : Math.max(maxAgeMs, RETRY_AFTER_ERROR)) : maxAgeMs)) return old;
  let map = inflight.get(app);
  if (!map) { map = new Map(); inflight.set(app, map); }
  const running = map.get(source);
  if (running) return running;
  const job = (async () => {
    try {
      const started = Date.now();
      const r: { plan?: string; windows: QuotaWindow[]; loads?: ModelLoad[] } = await withNetworkPolicy(app, p, {}, (profile, signal) => typeof kind === "object" ? readCommandQuota(profile, kind, signal) : kind === "codex-app-server" ? readCodex(profile, signal)
        : kind === "antigravity-usage" ? readAntigravityQuota(profile, signal) : readClaude(app, profile, signal));
      const at = new Date().toISOString();
      const loads = r.loads;
      const snap: QuotaSnapshot = { at, via, ...(r.plan ? { plan: r.plan } : {}), windows: r.windows,
        ...(loads ? { loads, loadReadAt: at } : {}) };
      save(app, source, snap);
      if (via === "codex-app-server") reconcileAccountQuota(app, p, started, snap.windows);
      return snap;
    } catch (e) {
      const snap: QuotaSnapshot = { ...(old ?? { windows: [] }), at: new Date().toISOString(), via, error: (e as Error).message.slice(0, 300) };
      save(app, source, snap);
      return snap;
    } finally {
      map!.delete(source);
    }
  })();
  map.set(source, job);
  return job;
}

/** Refresh only adapters that report load. One command per account and freshness interval. */
export async function refreshLoads(app: App, profiles: AgentProfile[]) {
  const seen = new Set<string>();
  await Promise.all(profiles.flatMap(p => {
    const kind = quotaKind(p);
    if (p.peer || p.keyRef || typeof kind !== "object" || !kind.mapping?.loadPercent || seen.has(quotaKey(p))) return [];
    seen.add(quotaKey(p));
    // Load reads retry after one freshness interval, rather than the quota-only six-hour backoff.
    return [refreshQuota(app, p, loadSettings(app, p).maxAgeMs)];
  }));
}

/** Every account worth reading on this machine (installed, plan-backed), one profile each. */
export async function quotaProfiles(app: App) {
  const { choosableProfiles } = await import("../backends/capacity.ts");
  const seen = new Set<string>();
  return choosableProfiles(app, hostAccount(app).userId).filter((p) => {
    if (!quotaKind(p) || p.keyRef || seen.has(sourceOf(p))) return false;
    seen.add(sourceOf(p));
    return true;
  });
}

/**
 * Keep the numbers fresh: every few minutes, an account used in the last 6 hours is read when older
 * than 15 minutes, any other when older than 2 hours (Claude's read starts Claude Code briefly).
 * Members' own accounts (agents/accounts.ts) are read here only while they run on them; the
 * 我的 AI 账号 page reads the rest when it is opened.
 */
export function startQuotaWatch(app: App) {
  const tick = async () => {
    const since = new Date(Date.now() - 6 * 3_600_000).toISOString();
    for (const p of await quotaProfiles(app)) {
      const used = one(app.db, "select 1 from runs where json_extract(ai, '$.profile') in (select value from json_each(?)) and coalesce(finished_at, started_at) >= ? and coalesce(user_id, 'owner') = 'owner' limit 1", JSON.stringify(sameSource(app, p)), since);
      await refreshQuota(app, p, used ? 15 * 60_000 : 2 * 3_600_000);
    }
    const { memberQuotaProfiles } = await import("./accounts.ts");
    for (const { userId, profile } of memberQuotaProfiles(app)) {
      const used = one(app.db, "select 1 from runs where json_extract(ai, '$.profile') in (select value from json_each(?)) and coalesce(finished_at, started_at) >= ? and user_id = ? limit 1", JSON.stringify(sameSource(app, profile)), since, userId);
      if (used) await refreshQuota(app, profile, 15 * 60_000);
    }
  };
  setTimeout(() => void tick().catch(() => {}), 30_000).unref?.();
  setInterval(() => void tick().catch(() => {}), 5 * 60_000).unref?.();
}
function sameSource(app: App, p: AgentProfile) {
  const src = sourceOf(p);
  return [...new Set([p.id, ...app.config.agents.profiles.filter((q) => sourceOf(q) === src).map((q) => q.id), src, `${src}-cli`])];
}

// ---------------------------------------------------------------- events from turns

const EVENT_WINDOWS: Record<string, Pick<QuotaWindow, "name" | "windowMinutes" | "model">> = {
  five_hour: { name: "5h", windowMinutes: 300 },
  seven_day: { name: "7d", windowMinutes: 10080 },
  seven_day_opus: { name: "7d · Opus", windowMinutes: 10080, model: "opus" },
  seven_day_sonnet: { name: "7d · Sonnet", windowMinutes: 10080, model: "sonnet" },
};

/** Claude's rate_limit_info (utilization is a fraction, resetsAt in seconds) → an event for the host. */
export function claudeRateLimitEvent(info: unknown): Extract<AgentEvent, { type: "rate-limit" }> | null {
  const i = info as { status?: string; rateLimitType?: string; utilization?: number; resetsAt?: number } | null;
  if (!i?.rateLimitType || !EVENT_WINDOWS[i.rateLimitType]) return null;
  const used = typeof i.utilization === "number" ? i.utilization * 100 : i.status === "rejected" ? 100 : undefined;
  return { type: "rate-limit", window: i.rateLimitType, ...(used !== undefined ? { usedPercent: used } : {}), ...(i.resetsAt ? { resetsAt: new Date(i.resetsAt * 1000).toISOString() } : {}) };
}

/** Fold one event into the account's kept numbers (a window whose share is not told only gets its reset time). */
export function noteRateLimit(app: App, p: AgentProfile, e: Extract<AgentEvent, { type: "rate-limit" }>) {
  if (!quotaKind(p) || p.keyRef) return;
  const def = EVENT_WINDOWS[e.window];
  if (!def) return;
  const source = quotaKey(p);
  const snap = store(app)[source] ?? { at: new Date().toISOString(), via: "event" as const, windows: [] };
  const windows = snap.windows.filter((w) => w.name !== def.name);
  const prev = snap.windows.find((w) => w.name === def.name);
  const sameWindow = prev && (!e.resetsAt || prev.resetsAt === e.resetsAt);
  const used = e.usedPercent ?? (sameWindow ? prev.usedPercent : undefined);
  if (used === undefined) return;
  windows.push({ ...def, usedPercent: used, ...(e.resetsAt ?? prev?.resetsAt ? { resetsAt: e.resetsAt ?? prev?.resetsAt } : {}) });
  save(app, source, { ...snap, windows });
}

/** Take rate-limit events out of a turn's stream into the account's numbers; the rest goes on. */
export function quotaEvents(app: App, p: AgentProfile, emit: (e: AgentEvent) => void): (e: AgentEvent) => void {
  return (e) => {
    if (e.type !== "rate-limit") return emit(e);
    try { noteRateLimit(app, p, e); } catch {}
  };
}

/**
 * After a turn: read the account again soon (the turn used some of it). Only where reading is cheap
 * (Codex); Claude's turns report their own events, and its read starts Claude Code.
 */
export function afterTurn(app: App, p: AgentProfile) {
  if (quotaKind(p) !== "codex-app-server" || p.keyRef || !app.db) return;
  void refreshQuota(app, p, 5 * 60_000).catch(() => {});
}
