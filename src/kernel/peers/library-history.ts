import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { git, headCommit } from "../../core/git.ts";
import { HttpError } from "../../core/util.ts";
import { fields } from "./assets/io.ts";
import { LIBRARY } from "./assets/delta.ts";
import { gitInfo, gitObjects } from "./assets/receive-git.ts";
import type { ReceivedSnapshot } from "./pull-transfer.ts";

/**
 * The library's Git history can be written anew on one device (`omem erase-history`, src/context/erasure/history/), to take
 * out what was deleted on purpose. Another device still has the history from before; merging that would bring it all back.
 * Every rewriting is noted beside the history itself, with which commit each old one became. The note goes with a copy of
 * the library, but no Git merge carries it: what a history is, is told by its own commits. One that has a commit some
 * rewriting did away with is from before it, whatever version of omem it comes from, and is not merged.
 */
export type Rewriting = { /** What the history is called since. */ id: string; at: string; /** Old commit → new. */ commits: Map<string, string> };
const FILE = "omem-history", HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type StagedHistory = { list: Rewriting[]; trees: Map<string, string>; install(): Promise<void> };
export async function stagedHistory(received: ReceivedSnapshot, mine: string): Promise<StagedHistory> {
  const { assets } = received;
  const list: Rewriting[] = [], trees = new Map<string, string>();
  if (await assets.get("library-history/rewritings"))
    for await (const line of fields(assets.read("library-history/rewritings"), 10)) addLine(list, line);
  if ((list.length || rewritings(mine).length) && await assets.get("library-history/commits")) {
    for await (const line of fields(assets.read("library-history/commits"), 10)) {
      const [id, tree] = line.split(" ");
      if (!HASH.test(id) || !HASH.test(tree ?? "")) throw new Error("知识库提交记录不完整");
      trees.set(id, tree);
    }
  }
  async function install() {
    const info = await gitInfo(assets, "library-history", LIBRARY);
    await gitObjects(assets, "library-history", mine, info, received.inventory);
  }
  return { list, trees, install };
}

function addLine(out: Rewriting[], line: string) {
  const [a, b] = line.split(" ");
  if (line.startsWith("=")) out.push({ id: a.slice(1), at: b ?? "", commits: new Map() });
  else if (HASH.test(a) && HASH.test(b ?? "")) out.at(-1)?.commits.set(a, b);
}

export function rewritings(libraryDir: string | StagedHistory): Rewriting[] {
  if (typeof libraryDir !== "string") return libraryDir.list;
  const file = join(libraryDir, ".git", FILE), out: Rewriting[] = [];
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) addLine(out, line);
  return out;
}

export function saveRewritings(libraryDir: string, list: readonly Rewriting[]) {
  const file = join(libraryDir, ".git", FILE);
  writeFileSync(`${file}.tmp`, list.map((r) => `=${r.id} ${r.at}\n${[...r.commits].map(([a, b]) => `${a} ${b}\n`).join("")}`).join(""), { flush: true });
  renameSync(`${file}.tmp`, file);
}

export const newRewriting = (commits: Map<string, string>, at: string): Rewriting => ({ id: createHash("sha256").update([...commits].flat().join("\n")).digest("hex").slice(0, 8), at, commits });
/** Those of both sides, each once. */
export const joined = (mine: readonly Rewriting[], theirs: readonly Rewriting[]) => [...mine, ...theirs.filter((r) => !mine.some((m) => m.id === r.id))];

/** What a commit is now, through every rewriting; undefined when none touched it. */
export function becameIn(list: readonly Rewriting[]): (commit: string) => string | undefined {
  const next = new Map(list.flatMap((r) => [...r.commits]));
  return (commit) => {
    let at = next.get(commit);
    for (let n = 0; at && next.has(at) && n < list.length; n++) at = next.get(at);
    return at;
  };
}
/** A commit of the library kept somewhere (a flow copied from its template), as it is called now. */
export const commitNow = (libraryDir: string, commit: string) => becameIn(rewritings(libraryDir))(commit) ?? commit;

/** The latest rewriting that did away with a commit this history still has; null when it is none's. */
function before(dir: string | StagedHistory, list: readonly Rewriting[]): Rewriting | null {
  if (!list.length) return null;
  if (typeof dir !== "string") return list.findLast(r => {
    for (const id of r.commits.keys()) if (dir.trees.has(id)) return true;
    return false;
  }) ?? null;
  const has = git(dir, ["rev-list", "HEAD"]).stdout.split("\n");
  return list.findLast((r) => has.some((c) => r.commits.has(c))) ?? null;
}

export type Apart = { /** Whose history is from before the rewriting. */ whose: "mine" | "theirs"; id: string; at: string };
/** Whether two copies of the library are from different sides of a rewriting, so that merging would bring back what it took out. Reads only. */
export function historiesApart(mine: string, theirs: string | StagedHistory): Apart | null {
  if (!existsSync(join(mine, ".git")) || typeof theirs === "string" && !existsSync(join(theirs, ".git"))) return null;
  const list = joined(rewritings(mine), rewritings(theirs));
  for (const [whose, dir] of [["mine", mine], ["theirs", theirs]] as const) {
    const r = before(dir, list);
    if (r) return { whose, id: r.id, at: r.at };
  }
  return null;
}

/** After a merge: what the other side knows of is known here too, for what comes from a third. */
export function learnRewritings(mine: string, theirs: string | StagedHistory) {
  const own = rewritings(mine), all = joined(own, rewritings(theirs));
  if (all.length > own.length) saveRewritings(mine, all);
}

/** An omem from before there was such a thing would merge what it is handed. */
export function requireHistoryAware(app: App, parts: readonly string[] | undefined, aware: boolean) {
  if (!aware && (!parts || parts.includes("library")) && rewritings(app.libraryDir).length)
    throw new HttpError(409, "这台清理过知识库的历史，来拉取的那台 omem 版本旧，合并会把两份历史混在一起：先把那台更新到新版本再拉取（只要数据库可以加 --only \"\"）");
}

/** How this device's library stands, for the one about to rewrite the history of its own (`omem erase-history` asks every device). */
export async function historyState(app: App) {
  return {
    head: headCommit(app.libraryDir),
    rewritings: rewritings(app.libraryDir).map((r) => r.id),
    erasures: Object.fromEntries((await all<{ id: string; status: string }>(app.db, "select id, status from erasures")).map((e) => [e.id, e.status])),
  };
}
export type HistoryState = Awaited<ReturnType<typeof historyState>>;
