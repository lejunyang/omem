import { readKeys } from "../core/ai-keys.ts";
import type { App } from "../core/app.ts";
import { troubleSignature } from "../core/incident-text.ts";
import { REDACTED, sensitiveKey } from "../remote/redact.ts";

/** One redactor per emitted fact, shared by its subscribers; never made for an unsubscribed fact. */
export function telemetryRedactor(app: App) {
  const values = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length >= 8) {
      values.add(value);
      try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object") Object.values(parsed).forEach(add); } catch { /* plain secret */ }
    }
  };
  Object.values(readKeys(app.home)).forEach(add);
  add(app.config.token); add(app.internalToken);
  for (const [key, value] of Object.entries(process.env)) if (sensitiveKey(key)) add(value);
  const collect = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    for (const [key, v] of Object.entries(value)) {
      if (sensitiveKey(key) && !key.endsWith("Env")) add(v);
      else if (key.endsWith("Env") && typeof v === "string") add(process.env[v]);
      else collect(v);
    }
  };
  collect(app.config);
  const secrets = [...values].sort((a, b) => b.length - a.length);
  const text = (value: string): string => {
    for (const secret of secrets) value = value.split(secret).join(REDACTED);
    value = value.replace(/\b(?:Bearer\s+|sk-|gh[pousr]_|xox[baprs]-)[A-Za-z0-9._~+\/-]+/gi, REDACTED)
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED);
    return value.replace(/([\w-]+)(["']?\s*[:=]\s*)(["']?)([^\s,"';&}\n]+)/g,
      (whole, key: string, sep: string, quote: string, val: string) => sensitiveKey(key) ? key + sep + quote + REDACTED : whole);
  };
  const clean = (value: unknown, meta = false): unknown => {
    if (typeof value === "string") return meta ? troubleSignature(text(value)) : text(value);
    if (Array.isArray(value)) return value.map(v => clean(v, meta));
    if (!value || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      // Token counters and stable error codes are classifications, not credentials.
      result[key] = sensitiveKey(key) && key !== "code" && typeof v !== "number" ? REDACTED : clean(v, meta && /error|message/i.test(key));
    }
    return result;
  };
  return clean;
}
