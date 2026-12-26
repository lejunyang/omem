import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createWriteStream, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { App } from "../../../src/core/app.ts";
import { one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember } from "../../../src/core/users.ts";
import { confirm, goOn } from "../../../src/context/erasure/service.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { movePages, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { testApp } from "../../helpers.ts";
import { capture, mei, member, message, wang } from "./fixture.ts";

/** A word found nowhere but in the deleted chat and what was written from it. */
export const MARK = "紫檀海豹九号";
export const SPACE = "personal-mei";

export const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, maxBuffer: 2 ** 30 });
/** Every Git object with the word in it, reachable or not (a tree has the names of files), and the other files of the repository: reflogs, messages. */
export function gitWith(library: string, word: string): string[] {
  const out: string[] = [], ids = git(library, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)").toString().trim().split("\n");
  const all = execFileSync("git", ["cat-file", "--batch"], { cwd: library, input: ids.map((l) => l.split(" ")[0]).join("\n"), maxBuffer: 2 ** 30 });
  for (let at = 0; at < all.length;) {
    const nl = all.indexOf(10, at), [id, type, size] = all.toString("latin1", at, nl).split(" "), body = all.subarray(nl + 1, nl + 1 + Number(size));
    if (body.includes(word)) out.push(`${type} ${id}`);
    at = nl + 2 + Number(size);
  }
  const rest = (dir: string): string[] => readdirSync(join(library, ".git", dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "objects" ? [] : rest(join(dir, e.name))) : readFileSync(join(library, ".git", dir, e.name)).includes(word) ? [join(dir, e.name)] : []));
  return [...out, ...rest(".")];
}

/** Every file under a directory with its hash. */
export function files(root: string, skip: (path: string) => boolean = () => false, dir = ""): Record<string, string> {
  return Object.assign({}, ...readdirSync(join(root, dir), { withFileTypes: true }).map((e) => {
    const path = dir ? `${dir}/${e.name}` : e.name;
    return skip(path) ? {} : e.isDirectory() ? files(root, skip, path) : { [path]: createHash("sha256").update(readFileSync(join(root, path))).digest("hex") };
  }));
}
export const pagesOf = (app: App) => files(app.libraryDir, (p) => p === ".git");

export async function snapshot(app: App): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-snap-test-")), archive = join(dir, "snapshot.tar");
  await pipeline(await snapshotStream(app), createWriteStream(archive));
  execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
  rmSync(archive);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}
export const pull = async (to: App, from: App) => { const copy = await snapshot(from); try { return (await mergeLibrary(to, copy)).wiki!; } finally { cleanupFetched(copy.dbDir); } };

const chatText = async (app: App) => (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_a'"))!.id;
/**
 * A private chat and what was written from it over dozens of commits: a page on it alone (whose name says it), one on
 * other things too that moved once, one that cited it once, a copy a merge put aside, and the reasons given with them;
 * and pages that have nothing to do with it.
 */
export async function written(app: App) {
  app.config.timezone = "UTC";
  const space = await member(app, "mei", "小梅");
  await createSpace(app, { id: "proj", name: "项目 A" });
  await addMember(app, "proj", "mei", "editor");
  await capture(app, "mei", "oc_a", [message("oc_a", "a1", `暗号定成${MARK}，先别告诉别人，周五之前名单发给你`, wang), message("oc_a", "a2", "好，值班改成两周一轮", mei)]);
  const chat = await chatText(app), doc = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/duty", title: "值班", text: "值班两周一轮\n周一上午十点交接" })).id;
  const page = (slug: string, title: string, body: string, message?: string, at = space) => writePage(app, at, slug, { meta: { title }, body }, { actor: "agent", ...(message ? { message } : {}) });
  for (let i = 0; i < 8; i++) await page(`notes/n${i}`, `笔记 ${i}`, `第 ${i} 条笔记，和别的都没关系`);
  await page(`secret/${MARK}`, MARK, `小王把暗号定成${MARK}，周五之前发名单。[聊天](src:${chat}#L1)`, `agent: create ${space}/secret/${MARK} — 聊天里说到${MARK} (run r1)`);
  await page("old/rota", "值班", `值班两周一轮。[值班](src:${doc}#L1)\n\n交接时对的暗号是${MARK}，先别往外说。[聊天](src:${chat}#L1)`, `agent: create ${space}/old/rota — 按聊天补上${MARK}`);
  await page("old/rota", "值班", `${(await readPage(app, space, "old/rota")).body}\n周一上午十点交接。[值班](src:${doc}#L2)`);
  await movePages(app, space, [{ from: "old/rota", to: "duty" }]);
  await page("people/wang", "小王", `小王管名单，暗号${MARK}也是他定的，周五之前给。[聊天](src:${chat}#L1)`);
  await page("people/wang", "小王", `小王管值班。[值班](src:${doc}#L1)`);
  await page("people/wang.remote", "小王", `从别处来的一份：小王定的暗号是${MARK}。[聊天](src:${chat}#L1)`);
  git(app.libraryDir, "rm", "-q", `${space}/wiki/people/wang.remote.md`);
  git(app.libraryDir, "commit", "-qm", "user: 收拾一下");
  for (let i = 0; i < 8; i++) await page(`notes/n${i}`, `笔记 ${i}`, `第 ${i} 条笔记，改过一次`);
  return { space, chat, doc };
}
const made = new Map<string, Promise<string[]>>();
/** Data directories as `make` leaves them: that takes dozens of commits, so it is done once and each test gets copies. */
export async function prepared(name: string, make: () => Promise<App[]>): Promise<App[]> {
  if (!made.has(name)) made.set(name, make().then((apps) => apps.map((app) => { app.db.close(); return app.home; })));
  return seqMap(await made.get(name)!, async (home) => {
    const to = mkdtempSync(join(tmpdir(), "omem-history-"));
    cpSync(home, to, { recursive: true });
    const app = await testApp(to);
    app.config.timezone = "UTC";
    return app;
  });
}
export async function erase(app: App) {
  const e = await confirm(app, "mei", { scope: { kind: "chat", source: await chatText(app) }, now: true });
  await goOn(app);
  return e.id;
}
