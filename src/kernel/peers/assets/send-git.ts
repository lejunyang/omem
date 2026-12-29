import type { Hash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { LIBRARY, OID, rootKey, stagedObjects, type Offer } from "./delta.ts";
import { fields, fileChunks, gitStream, gitValue } from "./io.ts";

export type GitInfo = {
  scope: string; bases: string[]; head: string | null; branch: string | null; format: string;
};

/** Known commits denote their entire reachable history. A staged blob outside
 * HEAD is independently eligible. Never treat a peer-supplied string as a rev. */
async function common(root: string, offer: Offer, scope: string) {
  const tips = offer.git.find(r => r.scope === scope)?.tips;
  if (!tips?.length || tips.some(id => !OID.test(id))) return [];
  const output = gitStream(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], tips.join("\n") + "\n");
  const known: string[] = [];
  for await (const line of fields(output, 10)) {
    const [id, type] = line.split(" ");
    if (tips.includes(id) && (type === "blob" || type === "commit" || type === "tag")) known.push(id);
  }
  return known;
}

export async function exportGit(root: string, offer: Offer, library: boolean,
  send: (path: string, data: AsyncIterable<Buffer>, hash?: Hash) => Promise<void>, revision?: Hash) {
  const scope = library ? LIBRARY : rootKey(root);
  const format = gitValue(root, ["rev-parse", "--show-object-format"]);
  const head = gitValue(root, ["rev-parse", "--verify", "HEAD"], true) || null;
  const branch = gitValue(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true) || null;
  const bases = await common(root, offer, scope);
  const info: GitInfo = { scope, format, head, branch, bases };
  await send("info", (async function* () { yield Buffer.from(JSON.stringify(info)); })());
  revision?.update(JSON.stringify([head, branch, format]));
  await send("refs", gitStream(root, ["for-each-ref", "--format=%(objectname) %(refname)"]), revision);
  if (library) {
    const marker = join(root, ".git/omem-history");
    const rewritten = lstatSync(marker, { throwIfNoEntry: false })?.isFile();
    if (rewritten) await send("rewritings", fileChunks(marker));
    // Can decide whether a rewritten history is compatible without installing any objects.
    if (head && (rewritten || offer.history)) await send("commits", gitStream(root, ["log", "--no-show-signature", "--no-notes", "--format=%H %T", head]));
  }
  // Transport index entries, not a binary textual diff (which expands large files in memory).
  await send("index", gitStream(root, ["ls-files", "--stage", "-z"]), revision);
  async function* revisions() {
    for (const id of bases) yield Buffer.from("^" + id + "\n");
    if (head) yield Buffer.from(head + "\n");
    for await (const blob of stagedObjects(root)) yield Buffer.from(blob + "\n");
  }
  await send("objects.pack", gitStream(root, ["pack-objects", "--stdout", "--non-empty", "--revs", "--all", "--quiet"], revisions()));
  return info;
}
