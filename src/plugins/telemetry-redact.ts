import { existsSync, readdirSync, readFileSync } from "node:fs";
import { telemetrySecrets } from "../auth/vault.ts";
import { join } from "node:path";
import type { App } from "../core/app.ts";
import { troubleSignature } from "../core/incident-text.ts";
import { REDACTED, sensitiveKey } from "../remote/redact.ts";

/** One redactor per emitted fact, shared by its subscribers; never made for an unsubscribed fact. */
export function telemetryRedactor(app: App) {
  const values = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) {
      values.add(value);
      try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object") add(parsed); } catch { /* plain secret */ }
    } else if (value && typeof value === "object") Object.values(value).forEach(add);
  };
  // Host-managed secret files include provider keys and channel credentials. Read values,
  // including whole opaque files, rather than assuming a token's spelling or JSON key.
  const collectFiles = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, file.name);
      if (file.isDirectory()) collectFiles(path);
      else if (file.isFile() && !/\.db(?:-wal|-shm)?$/.test(file.name)) add(readFileSync(path, "utf8").trim());
    }
  };
  collectFiles(join(app.home, "secrets"));
  add(telemetrySecrets(app));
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
  const clean = (value: unknown, meta = false, metrics = false): unknown => {
    if (typeof value === "string") return meta ? troubleSignature(text(value)).replace(/~[\\/][^\s"'`]+/g, "~") : text(value);
    if (Array.isArray(value)) return value.map(v => clean(v, meta, metrics));
    if (!value || typeof value !== "object") return value;
    // A tool reading a credential file must not export its opaque output either.
    const record = value as Record<string, unknown>;
    const credentialRead = [record.input, record.title, record.path, record.file].some(v => v !== undefined &&
      /(?:^|[\\/\s"'])?(?:\.env(?:[.\s"']|$)|(?:auth|credentials?|secrets?|tokens?)(?:[._-][\w-]+)?\.(?:json|ya?ml|toml|ini)|id_(?:rsa|ed25519)|[^\s"']+\.pem)(?:$|[\s"'])/i.test(typeof v === "string" ? v : JSON.stringify(v)));
    const result: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      // Token counters and stable error codes are classifications, not credentials.
      result[key] = credentialRead && /^(output|result|stdout|content|text)$/.test(key) ? REDACTED : sensitiveKey(key) && !(metrics && (key === "code" || typeof v === "number")) ? REDACTED : clean(v, meta && /error|message/i.test(key), metrics);
    }
    return result;
  };
  return clean;
}
