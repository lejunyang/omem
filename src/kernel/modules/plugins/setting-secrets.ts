import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markSecretsChanged } from "../../base/secret-revision.ts";

// Like secrets/ai-keys.json: local credentials never enter plugin_records or device snapshots.
const file = (home: string) => join(home, "secrets", "plugin-settings.json");
type Values = Record<string, Record<string, string>>;
const key = (plugin: string, user: string) => JSON.stringify([plugin, user]);
export function readSettingSecrets(home: string): Values {
  try { return JSON.parse(readFileSync(file(home), "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw e; }
}
export function settingSecrets(home: string, plugin: string, user: string) {
  return readSettingSecrets(home)[key(plugin, user)] ?? {};
}
export function saveSettingSecrets(home: string, plugin: string, user: string, patch: Record<string, string>) {
  const all = readSettingSecrets(home), id = key(plugin, user), values = all[id] ?? {};
  for (const [name, value] of Object.entries(patch)) {
    if (value) values[name] = value;
    else delete values[name];
  }
  if (Object.keys(values).length) all[id] = values;
  else delete all[id];
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(file(home), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(file(home), 0o600); } catch {}
  markSecretsChanged(home);
}
