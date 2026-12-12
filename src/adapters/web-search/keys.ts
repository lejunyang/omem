import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markSecretsChanged } from "../../kernel/base/secret-revision.ts";

export function readWebKeys(home: string): Record<string, string> {
  try { return JSON.parse(readFileSync(join(home, "secrets", "web-keys.json"), "utf8")); }
  catch { return {}; }
}
export const webKey = (home: string, id: string) => readWebKeys(home)[id] ?? "";
export function setWebKey(home: string, id: string, value: string | null) {
  const all = readWebKeys(home);
  if (value?.trim()) all[id] = value.trim();
  else delete all[id];
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const path = join(home, "secrets", "web-keys.json");
  writeFileSync(path, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch {}
  markSecretsChanged(home);
}
