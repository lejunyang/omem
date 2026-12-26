import { existsSync, readdirSync, readFileSync } from "node:fs";
import { telemetrySecrets } from "../../../identity/vault.ts";
import { join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { troubleSignature } from "../../../base/diagnostics/incident-text.ts";
import { REDACTED, sensitiveKey } from "../../../../adapters/remote/recording/redact.ts";
import { secretRevision } from "../../../base/secret-revision.ts";

type Redactor = (value: unknown, meta?: boolean, metrics?: boolean) => unknown;
const cache = new WeakMap<App, { secrets: string[]; redactor: Redactor; at: number; revision: number }>();
const CACHE_TTL = 5000;

/** Cache only secret values and matchers; each call still cleans a fresh event object. */
export async function telemetryRedactor(app: App) {
  const at = Date.now(), revision = secretRevision(app.home);
  const cached = cache.get(app);
  if (cached && at - cached.at < CACHE_TTL && cached.revision === revision) return cached.redactor;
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
  add(await telemetrySecrets(app));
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
  const knownSecrets = secrets.length ? new RegExp(secrets.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null;
  const tokenShape = /\b(?:Bearer\s+|sk-|gh[pousr]_|xox[baprs]-)[A-Za-z0-9._~+\/-]+/gi;
  const jwtShape = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
  const assignment = /([\w-]+)(["']?\s*[:=]\s*)(["']?)([^\s,"';&}\n]+)/g;
  const text = (value: string): string => {
    if (knownSecrets) value = value.replace(knownSecrets, REDACTED);
    value = value.replace(tokenShape, REDACTED).replace(jwtShape, REDACTED);
    return value.replace(assignment,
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
  cache.set(app, { secrets, redactor: clean, at, revision });
  return clean;
}
