/**
 * Keeps identifying information and runtime data out of a public repository.
 * A private term list (OMEM_REDACT_TERMS or ~/.config/omem/redact-terms.txt)
 * stays outside the repository. Git identity consent is separate: list
 * optionally approved public addresses in local git config omem.publicEmail.
 * Reports contain locations and reasons, never the matching line or value.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Pattern = { re: RegExp; why: string };
export type Hit = { where: string; why: string };
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const bufferLimit = 512 * 1024 * 1024;
class GuardError extends Error {}

// A tenant document link is not anonymous merely because the tenant label is
// "example". Keep obvious demonstration identifiers distinct from opaque IDs.
export function publicPatterns(): Pattern[] {
  return [{ re: /https?:\/\/(?:[a-z0-9-]+\.)+(?:larkoffice\.com|feishu\.cn|larksuite\.com)\/(?:wiki|docx|docs|sheet[s]?|base|file|drive)\/(?!(?:sample|example|fake|demo|placeholder|test))[a-z0-9]{27,}(?![a-z0-9_-])/i, why: "公开示例不得保留不透明的租户文档标识" }];
}

function git(args: string[], cwd = process.cwd()): Buffer {
  const result = spawnSync("git", args, { cwd, maxBuffer: bufferLimit });
  if (result.error || result.status !== 0) throw new GuardError("Git 读取失败或超过检查上限（未完成检查）");
  return result.stdout;
}
const gitText = (args: string[], cwd?: string) => git(args, cwd).toString("utf8");
export function machinePatterns(): Pattern[] {
  const out: Pattern[] = [];
  const user = userInfo().username;
  if (user && user.length > 2) out.push({ re: new RegExp(`(?:/Users/|/home/|\\\\Users\\\\)${escape(user)}(?:[/\\\\]|$)`, "i"), why: "本机家目录（写相对路径或 ~）" });
  const home = homedir();
  if (home && home.length > 6) out.push({ re: new RegExp(escape(home)), why: "本机家目录（写相对路径或 ~）" });
  const host = hostname().split(".")[0] ?? "";
  if (host.length > 4 && !/^(localhost|ubuntu|debian|runner)$/i.test(host)) out.push({ re: new RegExp(`\\b${escape(host)}\\b`, "i"), why: "本机主机名" });
  return out;
}
export function privateTerms(file = process.env.OMEM_REDACT_TERMS || join(homedir(), ".config", "omem", "redact-terms.txt")): Pattern[] | null {
  if (!existsSync(file)) return null;
  return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    .map((l) => ({ re: new RegExp(l, "i"), why: "私有词表里的词" }));
}
export function scan(text: string, where: (n: number) => string, patterns: Pattern[]): Hit[] {
  const hits: Hit[] = [];
  text.split("\n").forEach((line, i) => {
    const p = patterns.find((x) => x.re.test(line));
    if (p) hits.push({ where: where(i + 1), why: p.why });
  });
  return hits;
}
function safePath(path: string, patterns: Pattern[]): string {
  return patterns.some((p) => p.re.test(path)) ? "文件名已隐藏" : path;
}

/** An optional local public identity allowlist is enforced once configured. Platform-generated GitHub
 * no-reply addresses are public by design. A private term still overrides an
 * entire allowlist, including a name matched by the term list. */
export function publicEmails(cwd = process.cwd()): Set<string> {
  const r = spawnSync("git", ["config", "--local", "--get-all", "omem.publicEmail"], { cwd, encoding: "utf8" });
  if (r.error || (r.status !== 0 && r.status !== 1)) throw new GuardError("无法读取本地公开提交邮箱设置");
  return new Set((r.stdout ?? "").split("\n").map((s) => s.trim().toLowerCase()).filter(Boolean));
}
function identityHits(raw: string, where: string, patterns: Pattern[], allowed: Set<string>): Hit[] {
  const hits = scan(raw, () => where, patterns);
  const match = raw.match(/<([^<>\s]+@[^<>\s]+)>/);
  const address = match?.[1]?.toLowerCase();
  if (!address || (allowed.size > 0 && !(allowed.has(address) || /^[a-z0-9_+.-]+@users\.noreply\.github\.com$/i.test(address)))) {
    hits.push({ where, why: "邮箱未列为公开提交身份（git config --local --add omem.publicEmail <公开邮箱>）" });
  }
  return hits;
}
const identityTrailers = /^(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|suggested-by|approved-by|helped-by|author|committer)\s*:/i;
export function trailerHits(message: string, where: string, patterns: Pattern[], allowed: Set<string>): Hit[] {
  const out: Hit[] = [];
  message.split("\n").forEach((line, i) => {
    if (identityTrailers.test(line)) out.push(...identityHits(line, `${where} 第 ${i + 1} 行尾注`, patterns, allowed));
  });
  return out;
}
export function currentIdentityHits(cwd: string, patterns: Pattern[], allowed: Set<string>): Hit[] {
  return ["AUTHOR", "COMMITTER"].flatMap((kind) => identityHits(gitText(["var", `GIT_${kind}_IDENT`], cwd), kind === "AUTHOR" ? "当前提交作者" : "当前提交者", patterns, allowed));
}
export function rawCommitHits(raw: string, where: string, patterns: Pattern[], allowed: Set<string>): Hit[] {
  const split = raw.indexOf("\n\n");
  if (split < 0) throw new GuardError("无效的提交对象");
  const header = raw.slice(0, split), body = raw.slice(split + 2);
  const hits = scan(header, () => `${where} 原始提交头`, patterns);
  for (const label of ["author", "committer"]) {
    const line = header.split("\n").find((v) => v.startsWith(`${label} `));
    hits.push(...identityHits(line ?? "", `${where} ${label === "author" ? "作者" : "提交者"}`, patterns, allowed));
  }
  for (const line of header.split("\n")) {
    if (/^ tagger /.test(line)) hits.push(...identityHits(line, `${where} 合并标签身份`, patterns, allowed));
  }
  hits.push(...scan(body, () => `${where} 提交说明`, patterns), ...trailerHits(body, where, patterns, allowed));
  return hits;
}

/** Runtime databases are prohibited even if the filename has been changed,
 * is a Git LFS pointer, or the content is not UTF-8. Existing compressed text
 * fixtures are not banned merely because their format is binary. */
export function databaseHit(path: string, bytes: Buffer): boolean {
  // SQLite WAL stores database pages and may carry the same private data
  // as the main database. Accept both SQLite WAL byte-order magic values.
  const wal = bytes.length >= 4 && (bytes.readUInt32BE(0) === 0x377f0682 || bytes.readUInt32BE(0) === 0x377f0683);
  return /\.(?:sqlite(?:3)?|db)(?:-(?:wal|shm|journal))?$/i.test(path)
    || bytes.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")) || wal;
}
function checkFile(path: string, data: Buffer, where: string, patterns: Pattern[]): Hit[] {
  const hits = scan(path, () => `${where} 文件名`, patterns);
  if (databaseHit(path, data)) hits.push({ where: `${where}：${safePath(path, patterns)}`, why: "数据库或运行时数据不能提交" });
  return hits;
}
export function stagedAdditions(cwd = process.cwd()) {
  const diff = gitText(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--no-textconv"], cwd);
  const out: { file: string; line: number; text: string }[] = [];
  let file = "", at = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ b/")) file = l.slice(6);
    else if (l.startsWith("+++ ")) file = "";
    else if (l.startsWith("@@")) at = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    else if (l.startsWith("+")) out.push({ file, line: at++, text: l.slice(1) });
  }
  return out;
}
function stagedFileHits(cwd: string, patterns: Pattern[]): Hit[] {
  const paths = gitText(["diff", "--cached", "--name-only", "--diff-filter=ACMT", "--no-renames", "-z"], cwd).split("\0").filter(Boolean);
  return paths.flatMap((path, i) => checkFile(path, git(["cat-file", "blob", `:${path}`], cwd), `待提交文件 ${i + 1}`, patterns));
}

const PUSH_MAX = 300;
/** Annotated tags may contain separate tagger identity and notes. */
function outgoingTagHits(stdin: string, cwd: string, patterns: Pattern[], allowed: Set<string>): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [, local] = line.split(" ");
    if (!local || /^0+$/.test(local)) continue;
    let object = local;
    while (!seen.has(object) && gitText(["cat-file", "-t", object], cwd).trim() === "tag") {
      seen.add(object);
      const raw = gitText(["cat-file", "tag", object], cwd);
      const [header, ...rest] = raw.split("\n\n");
      const where = `标签对象 ${object.slice(0, 10)}`;
      const tagger = header.split("\n").find((v) => v.startsWith("tagger "));
      const body = rest.join("\n\n");
      if (!tagger) throw new GuardError("标签缺少身份");
      out.push(...identityHits(tagger, `${where} 创建者`, patterns, allowed), ...scan(raw, () => where, patterns), ...trailerHits(body, where, patterns, allowed));
      const child = header.match(/^object ([0-9a-f]+)$/m)?.[1];
      if (!child) throw new GuardError("无效的标签对象");
      object = child;
    }
  }
  return out;
}
export function pushedCommits(remote: string, stdin: string, cwd = process.cwd()): string[] {
  const out = new Set<string>();
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [, local, , theirs] = line.split(" ");
    if (!local || /^0+$/.test(local)) continue; // delete only
    const not = theirs && !/^0+$/.test(theirs) && spawnSync("git", ["cat-file", "-e", `${theirs}^{commit}`], { cwd }).status === 0 ? [`^${theirs}`] : [];
    for (const sha of gitText(["rev-list", local, ...not, "--not", `--remotes=${remote}`], cwd).split("\n").filter(Boolean)) out.add(sha);
  }
  return [...out];
}
function outgoingFileHits(sha: string, cwd: string, patterns: Pattern[]): Hit[] {
  // Merges are compared with each parent, including content introduced by
  // conflict resolution; root commits are compared to the empty tree.
  const paths = [...new Set(gitText(["diff-tree", "--root", "-m", "-r", "--no-commit-id", "--name-only", "--diff-filter=ACMT", "--no-renames", "-z", sha], cwd).split("\0").filter(Boolean))];
  return paths.flatMap((path) => checkFile(path, git(["cat-file", "blob", `${sha}:${path}`], cwd), `提交 ${sha.slice(0, 10)}`, patterns));
}

function main(argv: string[]) {
  const terms = privateTerms();
  const patterns = [...publicPatterns(), ...machinePatterns(), ...(terms ?? [])];
  const [mode, ...rest] = argv;
  const cwd = process.cwd();
  let hits: Hit[] = [];
  if (mode === "staged") {
    hits.push(...currentIdentityHits(cwd, patterns, publicEmails(cwd)), ...stagedFileHits(cwd, patterns));
    for (const a of stagedAdditions(cwd)) hits.push(...scan(a.text, () => `${safePath(a.file, patterns)}:${a.line}`, patterns));
  } else if (mode === "message") {
    const message = readFileSync(rest[0]!, "utf8").replace(/^#.*$/gm, "");
    hits.push(...scan(message, (n) => `提交说明第 ${n} 行`, patterns), ...trailerHits(message, "提交说明", patterns, publicEmails(cwd)));
  } else if (mode === "push") {
    const stdin = readFileSync(0, "utf8");
    const sending = pushedCommits(rest[0] ?? "origin", stdin, cwd);
    if (sending.length > PUSH_MAX) throw new GuardError("这次推送带着三百个以上远程没有的提交，可能带回改写前的旧历史；先把分支变基到新的公开历史");
    const allowed = publicEmails(cwd);
    hits.push(...outgoingTagHits(stdin, cwd, patterns, allowed));
    for (const sha of sending) {
      hits.push(...rawCommitHits(gitText(["cat-file", "commit", sha], cwd), `提交 ${sha.slice(0, 10)}`, patterns, allowed));
      hits.push(...outgoingFileHits(sha, cwd, patterns));
    }
    if (sending.length) {
      const patch = gitText(["log", "-p", "-m", "--root", "--no-color", "--no-ext-diff", "--no-textconv", "--no-walk=unsorted", "--format=%x00%h", ...sending], cwd);
      let at = "";
      for (const line of patch.split("\n")) {
        if (line.startsWith("\0")) at = line.slice(1);
        else if (line.startsWith("+") && !line.startsWith("+++")) hits.push(...scan(line.slice(1), () => `提交 ${at}`, patterns));
      }
    }
  } else if (mode === "files") {
    const files = rest.length ? rest : gitText(["ls-files", "-z"], cwd).split("\0").filter(Boolean);
    for (const [i, f] of files.entries()) {
      if (!existsSync(f)) continue;
      const text = lstatSync(f).isSymbolicLink() ? Buffer.from(readlinkSync(f)) : readFileSync(f);
      hits.push(...checkFile(f, text, `文件 ${i + 1}`, patterns));
      if (!text.includes(0)) hits.push(...scan(text.toString("utf8"), (n) => `${safePath(f, patterns)}:${n}`, patterns));
    }
  } else throw new GuardError("用法：node scripts/redact-check.ts staged | message <文件> | push <远程> | files [路径…]");
  if (!terms) console.error("redact-check：没有找到私有词表，只查了通用规则。");
  if (!hits.length) return;
  console.error(`\n✗ 有 ${hits.length} 处可能是不该进公开仓库的信息：`);
  for (const h of hits.slice(0, 50)) console.error(`  ${h.where}  [${h.why}]`);
  if (hits.length > 50) console.error(`  ……共 ${hits.length} 处`);
  console.error("改成虚构名称或通用说法后再提交；未列为公开的地址需先确认其确实可以公开。");
  process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (err) {
    console.error(err instanceof GuardError ? `redact-check：${err.message}` : "redact-check：无法完整检查（请核对 Git、规则配置、检查范围和大小限制）。");
    process.exitCode = 1;
  }
}
