import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitBytes, gitText, readHistory, type Commit } from "./log.ts";
import { findErased, type Plan } from "./find.ts";
import type { App } from "../../../core/app.ts";
import type { Passages } from "../passages.ts";

/**
 * The history without what was deleted, as a repository of its own beside the library: nothing in the library changes
 * here. Each commit keeps its author, its time and everything it had but the files taken out; the ones before the first
 * of those keep their names too. It holds no other object than what its branches lead to, so what was taken out is not
 * in it anywhere, and that is checked on it, commit by commit, before the library is touched (carry-out.ts).
 */
export type Anew = { dir: string; /** Old commit → new, every commit, those that keep their name as well. */ became: Map<string, string>; refs: Map<string, string>; head: string; objects: string[] };

const quoted = (path: string) => `"${path.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"`;
const header = (c: Commit, name: string) => c.head.find((l) => l.startsWith(`${name} `));

/** `theirs`: where the commits are that another device made of those in `plan.known`. */
export function writeAnew(libraryDir: string, dir: string, plan: Plan, theirs?: string): Anew {
  const h = plan.history, git = join(libraryDir, ".git"), at = (p: string) => join(dir, p);
  rmSync(dir, { recursive: true, force: true });
  gitText(libraryDir, ["init", "-q", "--bare", "--template=", `--object-format=${gitText(libraryDir, ["rev-parse", "--show-object-format"])}`, dir]);
  writeFileSync(at("objects/info/alternates"), [git, ...(theirs ? [join(theirs, ".git")] : [])].map((d) => `${join(d, "objects").replaceAll("\\", "/")}\n`).join(""));

  const stream: Buffer[] = [], mark = new Map<number, number>(), put = (s: string) => stream.push(Buffer.from(s, "utf8")), as = (id: string) => { const i = h.at.get(id)!; return mark.has(i) ? `:${mark.get(i)}` : plan.known.get(id) ?? id; };
  h.commits.forEach((c, i) => {
    if (!plan.touched.has(i) || plan.known.has(c.id)) return;
    const message = plan.messages.get(i) ?? c.message;
    mark.set(i, mark.size + 1);
    put(`reset refs/omem/anew\ncommit refs/omem/anew\nmark :${mark.get(i)}\n`);
    for (const k of ["author", "committer", "encoding"]) { const l = header(c, k); if (l) stream.push(Buffer.from(`${l}\n`, "latin1")); }
    put(`data ${message.length}\n`);
    stream.push(message);
    put("\n");
    c.parents.forEach((p, n) => put(`${n ? "merge" : "from"} ${as(p)}\n`));
    // The tree as it was, then without the files that go.
    put(`M 040000 ${c.tree} ""\n`);
    for (const path of plan.drop.get(i) ?? []) put(`D ${quoted(path)}\n`);
    put("\n");
  });
  const marks = new Map<number, string>();
  if (stream.length) {
    gitBytes(dir, ["fast-import", "--quiet", "--date-format=raw-permissive", `--export-marks=${at("marks")}`], Buffer.concat(stream));
    for (const l of readFileSync(at("marks"), "utf8").split("\n").filter(Boolean)) { const [m, id] = l.split(" "); marks.set(Number(m.slice(1)), id); }
    rmSync(at("marks"));
    gitText(dir, ["update-ref", "-d", "refs/omem/anew"]);
  }
  const became = new Map(h.commits.map((c, i) => [c.id, plan.known.get(c.id) ?? marks.get(mark.get(i)!) ?? c.id] as const));
  // What a merge between devices left behind is no branch of anybody's.
  const refs = new Map([...h.refs].filter(([name]) => name !== PULLED).map(([name, id]) => [name, became.get(id)!]));
  for (const [name, id] of refs) gitText(dir, ["update-ref", name, id]);
  gitText(dir, ["update-ref", "--no-deref", "HEAD", became.get(h.head)!]);

  // One pack with what the branches lead to, and nothing borrowed any more.
  gitText(dir, ["-c", "repack.writeBitmaps=false", "repack", "-a", "-d", "-q"]);
  rmSync(at("objects/info/alternates"));
  gitText(dir, ["fsck", "--full", "--no-dangling", "--no-reflogs"]);
  return { dir, became, refs, head: became.get(h.head)!, objects: objectsIn(dir) };
}
export const PULLED = "refs/omem/pulled";
/** Every object there is, whatever leads to it. */
export const objectsIn = (dir: string) => gitText(dir, ["cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objectname)"]).split("\n").sort();

/** What went from one tree to the other, for many pairs at once; null for a pair where anything came or changed. */
function wentFrom(dir: string, pairs: Iterable<string>): Map<string, Set<string> | null> {
  const out = new Map<string, Set<string> | null>();
  let pair = "", gone = false;
  for (const t of gitBytes(dir, ["diff-tree", "--stdin", "-r", "-z", "--raw", "--no-renames", "--no-abbrev"], [...pairs].join("\n") + "\n").toString("utf8").split("\0")) {
    const m = /^(?:([0-9a-f]+ [0-9a-f]+)\n)?(:.*)$/.exec(t);
    if (!m) { if (!t) continue; if (gone) out.get(pair)?.add(t); else out.set(pair, null); continue; }
    if (m[1]) out.set(pair = m[1], new Set());
    gone = m[2].endsWith(" D");
  }
  return out;
}

/**
 * The new history against the old one, not trusting how it was made: read back from its own objects. Every commit is there,
 * says what it said, and has the files it had but those that had to go; what the library is today is the same tree; and
 * the search that found the deleted texts finds none any more. Throws on the first thing that is not so. Returns the
 * deletions another device's part of the history still has something of (it has not heard of them, or cleaned them).
 */
export async function check(app: App, libraryDir: string, plan: Plan, made: Anew): Promise<Set<string>> {
  const h = plan.history, fresh = await readHistory(made.dir), now = (id: string) => fresh.commits[fresh.at.get(made.became.get(id)!) ?? -1];
  const wrong = (what: string) => { throw new Error(`改写出来的历史不对：${what}`); };
  if (new Set(made.became.values()).size !== fresh.commits.length || h.commits.length < fresh.commits.length) wrong("提交的数量对不上");
  const trees = new Map<number, string>();
  h.commits.forEach((c, i) => {
    const n = now(c.id);
    if (!n) return wrong(`少了提交 ${c.id.slice(0, 10)}`);
    if (!plan.touched.has(i) && n.id !== c.id) wrong(`没碰到的提交 ${c.id.slice(0, 10)} 换了名字`);
    if (n.id === c.id) return;
    if (["author", "committer", "encoding"].some((k) => header(n, k) !== header(c, k))) wrong(`提交 ${c.id.slice(0, 10)} 的作者或时间变了`);
    if (n.parents.join() !== c.parents.map((p) => made.became.get(p)).join()) wrong(`提交 ${c.id.slice(0, 10)} 接的位置变了`);
    if (!plan.known.has(c.id) && !n.message.equals(plan.messages.get(i) ?? c.message)) wrong(`提交 ${c.id.slice(0, 10)} 的说明变了`);
    if (n.tree !== c.tree) trees.set(i, `${c.tree} ${n.tree}`);
    else if (!plan.known.has(c.id) && plan.drop.get(i)?.size) wrong(`提交 ${c.id.slice(0, 10)} 里该去掉的还在`);
  });
  if (now(h.head).tree !== h.commits[h.at.get(h.head)!].tree) wrong("现在的文件会变");
  // File by file, from a repository that has both: what went is what had to go, nothing came and nothing changed.
  const both = join(made.dir, "objects/info/alternates");
  appendFileSync(both, `${join(libraryDir, ".git", "objects").replaceAll("\\", "/")}\n`);
  try {
    const went = wentFrom(made.dir, new Set(trees.values()));
    for (const [i, pair] of trees) {
      const gone = went.get(pair), had = plan.known.has(h.commits[i].id) ? gone : plan.drop.get(i) ?? new Set<string>();
      if (!gone || !had || gone.size !== had.size || [...gone].some((p) => !had.has(p))) wrong(`提交 ${h.commits[i].id.slice(0, 10)} 里动了别的文件`);
    }
  } finally { rmSync(both); }
  // Nothing that no branch leads to, and none of what was found.
  const led = new Set(gitText(made.dir, ["rev-list", "--objects", "--no-object-names", "--all", "HEAD"]).split("\n"));
  if (made.objects.length !== led.size || made.objects.some((o) => !led.has(o))) wrong("里面有哪个提交都用不到的内容");
  const prints = new Map<string, Passages>(plan.deletions.map((d) => [d.id, d.prints]));
  const again = await findErased(app, made.dir, { prints, known: new Map([...plan.known.values()].map((id) => [id, id])) });
  if (again.found.length) wrong(`还找得到擦掉的内容（${again.found[0].path}）`);
  if (again.messages.size) wrong("提交说明里还有擦掉的内容");
  return again.elsewhere;
}
