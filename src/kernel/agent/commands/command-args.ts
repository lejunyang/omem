import { REDACTED, redactJson, redactUrl, sensitiveKey } from "../../../adapters/remote/recording/redact.ts";

/**
 * A command's arguments as an approver sees them (approval cards, command-gate.ts): the call itself, with what
 * looks like a secret replaced. Names that hold a secret are the ones recordings redact (remote/redact.ts) plus a
 * few login words; a flag with such a name hides its value (`--token x`, `--token=x`), so do a header
 * (`Authorization: …`), an assignment (`SAMPLE_TOKEN=…`), the secret fields of a JSON argument, an address's
 * password and secret query values, a JWT, and a long string that mixes cases and digits like a key. Hex digests
 * (commit ids) stay. Each argument is cut at `max` characters.
 */
const secretName = (name: string) => sensitiveKey(name) || /jwt|accesskey|privatekey|secretkey|signature|session/.test(name.toLowerCase().replace(/[-_]/g, ""));
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const KEYLIKE = /^[A-Za-z0-9+/_=-]{32,}$/;

function shownValue(arg: string): string {
  const header = /^([A-Za-z][\w-]*)\s*:\s*\S/.exec(arg);
  if (header && secretName(header[1])) return `${header[1]}: ${REDACTED}`;
  const assign = /^([A-Za-z_][A-Za-z0-9_.-]*)=/.exec(arg);
  if (assign && secretName(assign[1])) return `${assign[1]}=${REDACTED}`;
  const t = arg.trim();
  if (/^[[{]/.test(t)) {
    try { return shownJson(t, arg); } catch { /* not JSON */ }
  }
  if (/^https?:\/\/\S+$/.test(t)) {
    try {
      const u = new URL(t);
      if (u.password || u.username || [...u.searchParams.keys()].some(sensitiveKey)) return redactUrl(t);
    } catch { /* not an address */ }
  }
  if (KEYLIKE.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t)) return REDACTED;
  return arg.replace(JWT, REDACTED);
}

/**
 * A JSON argument with its secret fields hidden. Without one it stays as written; with one, numbers past
 * 2^53 keep their digits (ids such as 7667509165255091962, which JSON.parse would round).
 */
function shownJson(t: string, arg: string) {
  const keep = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? `${BIG}${context.source}${BIG}` : value;
  const parsed = JSON.parse(t, keep as (key: string, value: unknown) => unknown) as unknown;
  const before = JSON.stringify(parsed);
  const after = JSON.stringify(redactJson(parsed));
  if (after === before) return arg;
  return after.replace(new RegExp(`"${BIG}(-?\\d+)${BIG}"`, "g"), "$1");
}
const BIG = "⁣big⁣";

export function shownArgv(argv: readonly string[], max = 600): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = /^(--?[A-Za-z][\w.-]*)(=([\s\S]*))?$/.exec(arg);
    if (flag && secretName(flag[1].replace(/^-+/, ""))) {
      if (flag[2] !== undefined) out.push(`${flag[1]}=${REDACTED}`);
      else {
        out.push(arg);
        if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) { out.push(REDACTED); i++; }
      }
      continue;
    }
    const shown = shownValue(arg);
    out.push(shown.length > max ? shown.slice(0, max) + "…" : shown);
  }
  return out;
}

/** Display only the SQL structure on the caller's private card. Never replay or authorize from this text. */
export function sqlInputPreview(text: string, limit = 1600) {
  // Do not copy data lists, comments, or quoted values. Stop at an incomplete literal.
  const sql = text.replace(/--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|\\[\s\S]|[^'\\])*(?:'|$)|"(?:""|\\[\s\S]|[^"\\])*(?:"|$)|\b\d{7,}\b/g,
    token => token.startsWith("--") || token.startsWith("#") || token.startsWith("/*") ? " " : "…").trim();
  if (!/^(select|with|update|insert|delete|merge|alter|drop|create|replace|truncate|show|explain|describe|set|use|grant|revoke)\b/i.test(sql)) return;
  const shown = sql.replace(JWT, REDACTED).replace(/\b[A-Za-z0-9_]{40,}\b/g, REDACTED)
    .replace(/\b(?:password|passwd|token|secret|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, REDACTED)
    .replace(/(?:…\s*,\s*){3,}…/g, "…").replace(/[ \t]+/g, " ");
  if (shown.length <= limit) return shown;
  const half = Math.floor(limit / 2);
  return shown.slice(0, half) + "\n…（中间省略）…\n" + shown.slice(-half);
}
