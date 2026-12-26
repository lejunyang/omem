import { spawnSync } from "node:child_process";
import { GIT_ENV, TREE_GUARD } from "../../../core/git.ts";

/**
 * The library's Git history as `omem erase-history` works on it: every commit with what it changed, contents by the
 * thousand. Bytes in and out (a commit's message need not be UTF-8), nothing of the user's hooks or clean-up in between,
 * and reading never writes (GIT_OPTIONAL_LOCKS: a status would otherwise refresh the index).
 */
export function gitBytes(dir: string, args: string[], input?: Buffer | string): Buffer {
  const r = spawnSync("git", [...TREE_GUARD, "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.quotepath=false", "-c", "core.fsync=all", ...args], {
    cwd: dir, input, maxBuffer: 2 ** 31 - 1, windowsHide: true, env: { ...process.env, ...GIT_ENV, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.status !== 0) throw new Error(`git ${args[0]} 没有成功：${r.stderr?.toString().trim().slice(-400) || String(r.error ?? r.status)}`);
  return r.stdout;
}
export const gitText = (dir: string, args: string[], input?: Buffer | string) => gitBytes(dir, args, input).toString("utf8").trim();
const lines = (text: string) => text.split("\n").filter(Boolean);

export type Commit = {
  id: string; tree: string; parents: string[];
  /** The headers besides the tree and the parents, as they are, and the message. */
  head: string[]; message: Buffer;
  /** When it was written, in milliseconds. */
  at: number;
  /** Path → what it is from here on (null: taken away); against any of its parents. */
  changes: Map<string, string | null>;
};
export type History = { /** Parents before children. */ commits: Commit[]; at: Map<string, number>; /** Every branch and tag; what HEAD is, by commit. */ refs: Map<string, string>; head: string };

/** Objects by id, in batches of a size that fits in memory; `each` gets them in the order asked. */
export async function readObjects(dir: string, ids: readonly string[], each: (id: string, type: string, body: Buffer) => unknown) {
  const sizes = lines(gitText(dir, ["cat-file", "--batch-check"], ids.join("\n"))).map((l) => Number(l.split(" ")[2]));
  for (let i = 0; i < ids.length;) {
    let to = i, bytes = 0;
    while (to < ids.length && (to === i || bytes + sizes[to] < 64 * 2 ** 20)) bytes += sizes[to++];
    const out = gitBytes(dir, ["cat-file", "--batch"], ids.slice(i, to).join("\n"));
    for (let at = 0; i < to; i++) {
      const nl = out.indexOf(10, at), [, type, size] = out.toString("latin1", at, nl).split(" ");
      if (!size) throw new Error(`知识库历史里缺一个对象：${ids[i]}`);
      await each(ids[i], type, out.subarray(nl + 1, nl + 1 + Number(size)));
      at = nl + 1 + Number(size) + 1;
    }
  }
}

function parsed(id: string, body: Buffer): Commit {
  const end = body.indexOf("\n\n"), head = body.toString("latin1", 0, end).split("\n"), of = (k: string) => head.filter((l) => l.startsWith(`${k} `)).map((l) => l.slice(k.length + 1));
  return {
    id, tree: of("tree")[0], parents: of("parent"), message: body.subarray(end + 2), changes: new Map(),
    head: head.filter((l) => !/^(tree|parent) /.test(l)), at: Number(/ (\d+) [+-]\d+$/.exec(of("author")[0])?.[1] ?? 0) * 1000,
  };
}

export async function readHistory(dir: string): Promise<History> {
  const refs = new Map(lines(gitText(dir, ["for-each-ref", "--format=%(refname) %(objectname)"])).map((l) => l.split(" ") as [string, string])), head = gitText(dir, ["rev-parse", "HEAD"]);
  const ids = lines(gitText(dir, ["rev-list", "--topo-order", "--reverse", "--all", "HEAD"])), commits: Commit[] = [];
  await readObjects(dir, ids, (id, _, body) => commits.push(parsed(id, body)));
  const at = new Map(ids.map((id, i) => [id, i]));
  // `<hash>`, then for each change a header (`:modes blobs letter`) and its path; a merge comes once for each parent.
  const tokens = gitBytes(dir, ["log", "--all", "HEAD", "-z", "-m", "--root", "--raw", "--no-renames", "--no-abbrev", "--format=%x01%H"]).toString("utf8").split("\0");
  let here: Commit | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^\n/, "");
    if (t.startsWith("\x01")) here = commits[at.get(t.slice(1))!];
    else if (t.startsWith(":")) { const blob = t.split(" ")[3]; here!.changes.set(tokens[++i], /^0+$/.test(blob) ? null : blob); }
  }
  return { commits, at, refs, head };
}

/** What a path was in each commit: a commit that did not change it has what its first parent has. */
export function versionsOf(h: History, path: string): (string | null)[] {
  const out: (string | null)[] = [];
  for (const c of h.commits) out.push(c.changes.has(path) ? c.changes.get(path)! : c.parents.length ? out[h.at.get(c.parents[0])!] : null);
  return out;
}
