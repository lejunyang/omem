import { resolve } from "node:path";

// Writers may only have a data directory (saveConfig), rather than an App.
// Keep revisions separate from secret readers so writes never load a redactor.
const revisions = new Map<string, number>();

export function secretRevision(home: string) { return revisions.get(home) ?? 0; }

export function markSecretsChanged(home: string) {
  const key = resolve(home);
  revisions.set(key, secretRevision(key) + 1);
}
