import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { joined, newRewriting, rewritings, saveRewritings, type Rewriting } from "../../../kernel/peers/library-history.ts";
import { elsewhere } from "../plan.ts";
import type { Receipt } from "../rows.ts";
import { check, objectsIn, PULLED, writeAnew } from "./anew.ts";
import { contents, differs, filesUnder, place } from "./files.ts";
import type { Plan } from "./find.ts";
import { gitBytes, gitText } from "./log.ts";

/**
 * Putting a history without what was deleted in the place of the one there is (docs/v2/context/capture-privacy.md 14).
 * The new one is written and checked beside the library first, and the whole library copied; until both are right nothing
 * is touched. Then, in the library's own repository: the new objects are added, the branches moved over in one step, and
 * only then is what they no longer lead to taken away. So whenever the machine stops, what is there is a whole history,
 * the old one or the new. A note in the data directory says that it was being done; `restore` puts the repository back
 * as the copy has it, file for file. The library's own files are not written at any point.
 */
export type Step = "copying" | "copied" | "written" | "added" | "moved" | "cleared" | "checked";
type Underway = { at: string; backup: string; /** The library's repository may have been changed. */ touching: boolean };
export type Done = { backup: string; rewritten: number; id: string; /** Deletions something of which is still in the history: not known where the other device cleaned. */ remaining: Set<string> };

const noteFile = (app: App) => join(app.home, "erase-history.json"), workDir = (app: App) => join(app.home, "tmp", "erase-history");
export const underway = (app: App): Underway | null => (existsSync(noteFile(app)) ? JSON.parse(readFileSync(noteFile(app), "utf8")) as Underway : null);
function setUnderway(app: App, u: Underway | null) {
  if (!u) return rmSync(noteFile(app), { force: true });
  writeFileSync(`${noteFile(app)}.tmp`, JSON.stringify(u), { flush: true });
  renameSync(`${noteFile(app)}.tmp`, noteFile(app));
}

/** What about the library itself has to be put right first, in words for the person; none when it can start. */
export function notReady(app: App, plan?: Plan): string[] {
  const out: string[] = [], dir = app.libraryDir, git = join(dir, ".git"), left = underway(app);
  if (left?.touching) return [`上一次清理（${left.at}）做到一半停了。先退回去：omem erase-history --restore`];
  if (!existsSync(git) || !statSync(git).isDirectory()) return ["知识库没有自己的 Git 历史"];
  const dirty = gitBytes(dir, ["status", "--porcelain", "--untracked-files=all"]).toString("utf8").split("\n").filter(Boolean);
  if (dirty.length) out.push(`知识库里有 ${dirty.length} 处改动还没提交（${dirty[0].slice(3)}${dirty.length > 1 ? " 等" : ""}）：在 ${dir} 里看一眼 git status，提交或撤掉`);
  if (existsSync(join(git, "MERGE_HEAD"))) out.push("知识库有一次合并没做完：先在知识库目录里做完或取消（git merge --abort）");
  if (existsSync(join(git, "gc.pid")) && Date.now() - statSync(join(git, "gc.pid")).mtimeMs < 12 * 3600_000) out.push("Git 正在后台整理知识库：过几分钟再来");
  if (existsSync(join(git, "objects/info/alternates"))) out.push("知识库的历史借用了别的目录里的对象（objects/info/alternates），那边的清不到：先 git repack -a -d 再删掉这个文件");
  const odd = plan && [...plan.history.refs].find(([, id]) => !plan.history.at.has(id));
  if (odd) out.push(`知识库里有一个带说明的标签 ${odd[0]}：它自己的说明不会被清理，先删掉它`);
  return out;
}

/** The old copy beside the data directory, which receipts and `--copies` know as one (`….bak-…`). */
const backupName = (app: App, at: string) => `${app.home}.bak-history-${at.replace(/[:.]/g, "-")}`;
const HOW = (app: App, backup: string) => `这是清理知识库历史之前的完整知识库（${app.libraryDir}），里面还有已经擦掉的内容。

要退回去：停掉 omem 的服务，运行
  omem --home "${app.home}" erase-history --restore "${backup}"
确认清理后的知识库没问题，就删掉整个目录。
`;

/** `theirs`: the history another device has cleaned already, which this one goes over to (others.ts). `on`: told as each step is through. */
export async function carryOut(app: App, plan: Plan, opts: { theirs?: { dir?: string; install?: () => Promise<void>; rewritings: Rewriting[] }; on?: (step: Step) => void } = {}): Promise<Done> {
  const problems = notReady(app, plan);
  if (problems.length) throw new Error(problems.join("\n"));
  const dir = app.libraryDir, git = join(dir, ".git"), at = now(), backup = backupName(app, at), kept = join(backup, "library"), on = opts.on ?? (() => {});
  // Left by one that stopped before it touched anything.
  const stopped = underway(app);
  if (stopped) rmSync(stopped.backup, { recursive: true, force: true });
  const files = contents(dir, [".git"]);
  setUnderway(app, { at, backup, touching: false });
  let made: ReturnType<typeof writeAnew>, remaining: Set<string>;
  try {
    on("copying");
    mkdirSync(backup, { mode: 0o700 });
    cpSync(dir, kept, { recursive: true, verbatimSymlinks: true });
    const odd = differs(contents(dir), contents(kept));
    if (odd) throw new Error(`备份和知识库对不上（${odd}），没有开始`);
    const receipts = await all<{ id: string; receipt: string }>(app.db, "select id, receipt from erasures where status = 'erased'");
    writeFileSync(join(backup, "erase-history.json"), JSON.stringify({ at, home: app.home, receipts }), { flush: true });
    writeFileSync(join(backup, "怎么退回去.txt"), HOW(app, backup), { flush: true });
    on("copied");
    // Fetching and previewing kept the other history encrypted. Only an approved
    // switch, after the local backup, needs its objects in the final Git store.
    await opts.theirs?.install?.();
    made = writeAnew(dir, workDir(app), plan, opts.theirs?.dir);
    remaining = await check(app, dir, plan, made);
    if (gitText(dir, ["rev-parse", "HEAD"]) !== plan.history.head) throw new Error("知识库刚刚有了新的提交，没有开始：确认服务停着，再来一次");
    on("written");
  } catch (e) {
    rmSync(workDir(app), { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
    setUnderway(app, null);
    throw e;
  }

  const own = new Map([...made.became].filter(([was, is]) => was !== is && !plan.known.has(was)));
  const list = [...joined(rewritings(dir), opts.theirs?.rewritings ?? []), ...(own.size ? [newRewriting(own, at)] : [])];
  setUnderway(app, { at, backup, touching: true });
  try {
    const old = filesUnder(join(git, "objects")), fresh = filesUnder(join(made.dir, "objects"));
    // A pack counts once its index is there: that one last.
    for (const f of fresh.sort((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")))) place(join(made.dir, "objects", f), join(git, "objects", f));
    saveRewritings(dir, list);
    on("added");
    const refs = plan.history.refs, moves = [...refs].map(([name, was]) => (name === PULLED ? `delete ${name} ${was}` : `update ${name} ${made.refs.get(name)} ${was}`));
    gitBytes(dir, ["update-ref", "--no-deref", "--stdin"], `${["start", ...moves, ...(attached(dir) ? [] : [`update HEAD ${made.head} ${plan.history.head}`]), "prepare", "commit"].join("\n")}\n`);
    on("moved");
    // Where Git wrote down what the branches used to be, and the messages of old commits.
    for (const f of ["logs", "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG", "MERGE_MSG", "MERGE_MODE", "SQUASH_MSG", "AUTO_MERGE"]) rmSync(join(git, f), { recursive: true, force: true });
    gitText(dir, ["pack-refs", "--all", "--prune"]);
    for (const f of old) if (!fresh.includes(f)) rmSync(join(git, "objects", f), { force: true });
    on("cleared");
    gitText(dir, ["fsck", "--full", "--no-dangling"]);
    if (gitText(dir, ["rev-parse", "HEAD"]) !== made.head) throw new Error("知识库没有换到新的历史");
    if (objectsIn(dir).join() !== made.objects.join()) throw new Error("知识库里的对象和改写出来的对不上");
    const odd = differs(files, contents(dir, [".git"]));
    if (odd) throw new Error(`清理的时候知识库的文件变了（${odd}）`);
    if (gitText(dir, ["status", "--porcelain"])) throw new Error("清理以后知识库有没提交的改动");
    on("checked");
  } catch (e) {
    let back = "已经退回原来的样子";
    try { await restore(app, backup); } catch (r) { back = `退回去也没成功（${(r as Error).message}），运行 omem erase-history --restore 再退一次`; }
    throw new Error(`没有清理，${back}：${(e as Error).message}\n备份在 ${backup}`);
  }
  const done = { backup, rewritten: [...made.became].filter(([was, is]) => was !== is).length, id: list.at(-1)?.id ?? "", remaining };
  await noteCleaned(app, plan, done, at);
  setUnderway(app, null);
  rmSync(workDir(app), { recursive: true, force: true });
  return done;
}
const attached = (dir: string) => readFileSync(join(dir, ".git", "HEAD"), "utf8").startsWith("ref: ");

/** The receipts of what was cleaned say so, with the day; what a team's space keeps stays on them. */
export async function noteCleaned(app: App, plan: Plan, done: Done, at: string) {
  const { userId } = await hostAccount(app), backups = elsewhere(app, false).filter((b) => b.what === "backups");
  await tx(app.db, async () => {
    for (const d of plan.deletions) {
      const left = plan.left.filter((l) => l.deletion === d.id);
      if (done.remaining.has(d.id) || !d.pages.length && !plan.found.some((f) => f.deletion === d.id) && !left.length) continue;
      const receipt = json<Receipt>((await one<{ receipt: string }>(app.db, "select receipt from erasures where id = ?", d.id))!.receipt, {} as Receipt);
      const beyond = (receipt.beyond ?? []).filter((b) => b.what !== "history" && b.what !== "backups");
      const team = left.filter((l) => l.why === "team").length, standing = left.length - team;
      if (left.length) beyond.push({ what: "history", n: left.length, where: `知识库的历史文件里还有：${[team ? `团队空间的 ${team} 个文件，历史是大家的，没有动` : "", standing ? `${standing} 个文件现在还写着，历史也留着` : ""].filter(Boolean).join("；")}` });
      const cleaned = !left.length || plan.found.some((f) => f.deletion === d.id) ? { history: { at, commits: done.rewritten } } : {};
      await run(app.db, "update erasures set receipt = ? where id = ?", JSON.stringify({ ...receipt, beyond: [...beyond, ...backups], ...cleaned }), d.id);
    }
    await audit(app, userId, "erasure.history", `library:${done.id}`, { commits: done.rewritten, deletions: plan.deletions.length, files: plan.found.length, backup: done.backup });
  });
}

/**
 * The library's repository as the copy has it: what is missing is put back first, so that whatever a branch points to is
 * there at every moment, then the rest, and only then does what came since go. What was written into the library
 * meanwhile stays in its files, not committed yet. Can be run again when it was cut short itself.
 */
export async function restore(app: App, backup: string) {
  const kept = join(backup, "library", ".git"), git = join(app.libraryDir, ".git"), note = join(backup, "erase-history.json");
  if (!existsSync(note) || !existsSync(kept)) throw new Error(`${backup} 不是清理知识库历史时留的备份`);
  const was = JSON.parse(readFileSync(note, "utf8")) as { at: string; home: string; receipts: { id: string; receipt: string }[] };
  if (was.home !== app.home) throw new Error(`这份备份是 ${was.home} 的，不是 ${app.home} 的`);
  setUnderway(app, { at: was.at, backup, touching: true });
  const want = contents(kept), have = contents(git), objects = (p: string) => p.startsWith("objects/");
  const stale = [...want.keys()].filter((p) => want.get(p) !== have.get(p)).sort((a, b) => rank(a) - rank(b));
  for (const p of stale) place(join(kept, p), join(git, p));
  for (const p of [...have.keys()].filter((p) => !want.has(p)).sort((a, b) => Number(objects(a)) - Number(objects(b)))) rmSync(join(git, p), { force: true });
  const odd = differs(want, contents(git));
  if (odd) throw new Error(`没有退回去：${odd} 和备份里的不一样，再运行一次`);
  await tx(app.db, async () => {
    for (const r of was.receipts) await run(app.db, "update erasures set receipt = ? where id = ? and status = 'erased'", r.receipt, r.id);
    await audit(app, (await hostAccount(app)).userId, "erasure.history-restored", "library", { backup });
  });
  setUnderway(app, null);
  rmSync(workDir(app), { recursive: true, force: true });
}
/** Contents, then the index that makes a pack count, then what points to them. */
const rank = (p: string) => (!p.startsWith("objects/") ? 2 : p.endsWith(".idx") ? 1 : 0);
