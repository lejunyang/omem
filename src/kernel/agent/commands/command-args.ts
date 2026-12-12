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
    try { return JSON.stringify(redactJson(JSON.parse(t))); } catch { /* not JSON */ }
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
