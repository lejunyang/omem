import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const COMMAND_TIMEOUT_SEC = 3600;
export const COMMAND_OUTPUT_LIMIT = 20_000;
/** What omem hands back of each output stream of a command it ran for an agent (beyond it, the end is kept and the agent is told). */
export const COMMAND_FULL_OUTPUT_LIMIT = 32 * 1024 * 1024;
export const now = () => new Date().toISOString();

/** Short sortable id: time prefix + randomness. */
export function newId(prefix = ""): string {
  const time = Date.now().toString(36).padStart(9, "0");
  return prefix + time + randomBytes(5).toString("hex");
}

/** Terminal colour and cursor codes (ESC `[32m`): a page shows them as stray “[32m”, and a model reads them as noise. */
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
/** Compare a presented secret with the expected one in constant time (hashed, so lengths match). */
export const sameSecret = (given: string, expected: string) => !!expected && timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());

export const SLUG_MAX_LENGTH = 80;
export function slugify(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[\s/\\:*?"<>|#%[\]{}]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug.slice(0, SLUG_MAX_LENGTH) || "page";
}

export function json<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * JSON text with every object's keys sorted, the same for the same value however its keys were ordered.
 * Values read back from the database come in the database's key order (PostgreSQL's jsonb sorts keys by
 * length, SQLite keeps the written order); use this to hash or compare them. Undefined for undefined.
 */
export function stableJson(v: unknown): string {
  const sorted = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)).map(([k, w]) => [k, sorted(w)])) : x;
  const s = JSON.stringify(v);
  return s === undefined ? s as unknown as string : JSON.stringify(sorted(JSON.parse(s)));
}

/**
 * Whether two values are the same JSON, whatever the order of object keys. Values read back from the
 * database may have been rewritten by SQL JSON functions, and databases differ in the key order they
 * keep, so `JSON.stringify(a) === JSON.stringify(b)` can tell apart what is the same setting.
 */
export function sameJson(a: unknown, b: unknown) {
  return stableJson(a) === stableJson(b);
}

/**
 * How much of a message a run's or a conversation's title keeps. Pages show long titles in two lines
 * with the whole on hover, and a turn's page shows its messages whole; the cut only keeps lists light.
 */
export const RUN_TITLE_MAX = 200;
export const CONVERSATION_TITLE_MAX = 120;
export function truncate(text: string, max: number) {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

/** Lines are 1-based and inclusive, like editors and citations. */
export function sliceLines(text: string, start: number, end: number) {
  return text
    .split("\n")
    .slice(Math.max(0, start - 1), Math.max(start, end))
    .join("\n");
}

export function lineCount(text: string) {
  if (!text) return 0;
  return text.split("\n").length;
}

export class HttpError extends Error {
  readonly status: number;
  /** Only fields safe to return to the caller, e.g. a conflict's current revision. */
  readonly responseFields?: Record<string, unknown>;
  constructor(status: number, message: string, responseFields?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.responseFields = responseFields;
  }
}

/**
 * A link to one of omem's pages (`#/...`): absolute when `webUrl` is configured, so it opens from
 * another device or a Feishu card; otherwise left as it is (opens only inside omem's own pages).
 */
export function webLink(app: { config: { webUrl?: string } }, link: string) {
  const base = webBase(app);
  if (!base || !link.startsWith("#/")) return link;
  return `${base}/${link}`;
}

/** The address others reach omem at (`webUrl`, without a trailing slash), or null when none is configured. */
export function webBase(app: { config: { webUrl?: string } }) {
  return app.config.webUrl?.trim().replace(/\/+$/, "") || null;
}

/** This machine's own time zone (what `config.timezone` starts as). */
export function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** An IANA zone name this runtime knows ("Asia/Shanghai", "UTC"). */
export function validZone(z: unknown): z is string {
  if (typeof z !== "string" || !z.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

/**
 * The owner's time zone for this process's own local-time calls (`getHours`, `toLocaleString` without
 * a zone) and for the agents and tools it starts: they read TZ. The service and the CLI set it from
 * `config.timezone`, so the machine's own zone is not used anywhere.
 */
export function useProcessZone(z: string) {
  if (validZone(z) && process.env.TZ !== z) process.env.TZ = z;
}

// Cache only explicit zones. The process's default can change when settings are saved.
const formats = new Map<string, Intl.DateTimeFormat>();
function dateFormat(kind: "parts" | "minutes" | "seconds", timeZone?: string) {
  const key = `${kind}:${timeZone}`;
  const hit = formats.get(key);
  if (hit) return hit;
  const format = kind === "parts"
    ? new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    : new Intl.DateTimeFormat("sv-SE", { timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: kind === "seconds" ? "2-digit" : undefined });
  if (timeZone) {
    if (formats.size >= 16) formats.delete(formats.keys().next().value!);
    formats.set(key, format);
  }
  return format;
}

/** Wall-clock parts of an instant in a time zone (month 1–12, weekday 0 = Sunday). */
export function zonedParts(t: string | number | Date, timeZone: string) {
  const d = t instanceof Date ? t : new Date(t);
  const p = Object.fromEntries(dateFormat("parts", timeZone).formatToParts(d).map((x) => [x.type, x.value]));
  const year = Number(p.year), month = Number(p.month), day = Number(p.day);
  return { year, month, day, hour: Number(p.hour) % 24, minute: Number(p.minute), weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday), date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` };
}

/** Start on the side to keep if the clock repeats. A skipped minute alternates between
 * two offsets, so the third correction keeps the first estimate across the gap. */
function wallMinute(target: number, timeZone: string, ms: number): Date {
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(ms, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    if (asUtc === target) break;
    ms += target - asUtc;
  }
  return new Date(ms);
}

/** Start from the previous offset to get the first midnight, or the first minute after a jump. */
export function zoneMidnight(day: string, timeZone: string): Date {
  const target = Date.parse(`${day}T00:00:00Z`);
  return wallMinute(target, timeZone, target - 86_400_000);
}

/** The next midnight can be missing. If 23:59 occurs twice, start from the later offset. */
export function zoneLastMinute(day: string, timeZone: string): Date {
  const target = Date.parse(`${day}T23:59:00Z`);
  return wallMinute(target, timeZone, target + 86_400_000);
}

/**
 * "YYYY-MM-DD HH:mm" in the given time zone (the owner's `config.timezone`; omitted = this machine's).
 * Stored times are UTC ISO strings; anything shown to the owner or handed to a model to relay goes through this.
 * `short` drops the year.
 */
export function localStamp(t: string | number | Date, timeZone?: string, opts: { short?: boolean; seconds?: boolean } = {}): string {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return String(t);
  const s = dateFormat(opts.seconds ? "seconds" : "minutes", timeZone).format(d);
  return opts.short ? s.slice(5) : s;
}

export async function untilAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const expired = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work(), expired]); }
  finally { signal.removeEventListener("abort", abort); }
}
