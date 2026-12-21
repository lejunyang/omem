import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import type { App } from "../../../core/app.ts";

export const store = (app: Pick<App, "home">, id = "") => join(app.home, "artifacts", id);
/** Where an artifact's file (or a page's entry) is on this machine: for an agent that reads images. */
export const artifactPath = (app: Pick<App, "home">, a: { id: string; entry: string }) => join(store(app, a.id), ...a.entry.split("/"));

export type HashedArtifact = { id: string; entry: string; sha: string };

/** Account for every link to the inode using distinct entries published with the same digest.
 * This works for existing artifacts and for a store restored on a different filesystem. */
export function publishedLinks(app: Pick<App, "home">, rows: HashedArtifact[], allowed?: Set<string>) {
  const groups = new Map<string, { count: bigint; stamp: string; entries: HashedArtifact[] }>();
  for (const row of rows) {
    const { id, entry, sha } = row;
    if (basename(id) !== id || basename(entry) !== entry || id.startsWith(".") || entry.startsWith(".")) continue;
    if (!lstatSync(store(app, id), { throwIfNoEntry: false })?.isDirectory()) continue;
    const st = lstatSync(artifactPath(app, { id, entry }), { bigint: true, throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink < 2n) continue;
    const stamp = `${st.dev}:${st.ino}:${st.ctimeNs}`;
    const key = sha + ":" + stamp;
    const group = groups.get(key) ?? { count: st.nlink, stamp, entries: [] };
    group.entries.push(row);
    groups.set(key, group);
  }
  const verified = new Map<string, string>();
  for (const { count, stamp, entries } of groups.values()) {
    if (BigInt(entries.length) !== count) continue;
    for (const { id, entry } of entries) {
      if (!allowed || allowed.has(id)) verified.set(`/artifacts/${id}/${entry}`, stamp);
    }
  }
  return verified;
}
