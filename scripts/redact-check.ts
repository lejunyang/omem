/**
 * Keeps real people, companies and machines out of this public repository (AGENTS.md, “公开仓库脱敏红线”).
 *
 *   node scripts/redact-check.ts staged          # the lines a commit adds (the pre-commit hook)
 *   node scripts/redact-check.ts message <file>  # a commit message (the commit-msg hook)
 *   node scripts/redact-check.ts files [paths…]  # whole tracked files (default: all of them)
 *   node scripts/redact-check.ts push <remote>   # the commits a push sends (the pre-push hook, refs on stdin)
 *
 * Two kinds of patterns:
 * - this machine's own home directory and host name (machinePatterns);
 * - the words that must not appear (company, colleagues, internal tools, hosts, chat names), kept
 *   outside the repository, since the list itself would leak them: one regular expression per line in
 *   `~/.config/omem/redact-terms.txt` (or the file `OMEM_REDACT_TERMS` names), `#` starts a comment.
 *
 * The hooks run from `.githooks` once `git config core.hooksPath .githooks` is set in the clone.
 * `git commit --no-verify` skips them; do that only for a hit that is not a leak, and say why.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Pattern = { re: RegExp; why: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * This machine's own home directory, user name in a home path and host name: what an agent copies in
 * from a log without noticing. Placeholder paths in tests (`/home/svc`, `/Users/me`) are not this machine's.
 */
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

export type Hit = { where: string; line: string; why: string };

export function scan(text: string, where: (n: number) => string, patterns: Pattern[]): Hit[] {
  const hits: Hit[] = [];
  text.split("\n").forEach((line, i) => {
    const p = patterns.find((x) => x.re.test(line));
    if (p) hits.push({ where: where(i + 1), line: line.trim().slice(0, 160), why: p.why });
  });
  return hits;
}

/** The lines the staged change adds, with the file and line they land on. */
export function stagedAdditions(cwd = process.cwd()) {
  const diff = spawnSync("git", ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"], { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).stdout ?? "";
  const out: { file: string; line: number; text: string }[] = [];
  let file = "", at = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) file = l.slice(4).replace(/^b\//, "");
    else if (l.startsWith("@@")) at = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    else if (l.startsWith("+")) out.push({ file, line: at++, text: l.slice(1) });
  }
  return out;
}

/** More commits the remote does not have than one push of ordinary work carries. */
const PUSH_MAX = 300;

/** The commits a push sends that the remote has none of (pre-push stdin: `<local ref> <sha> <remote ref> <sha>`). */
export function pushedCommits(remote: string, stdin: string, cwd = process.cwd()): string[] {
  const out = new Set<string>();
  for (const line of stdin.split("\n").filter(Boolean)) {
    const [, local, , theirs] = line.split(" ");
    if (!local || /^0+$/.test(local)) continue;
    const not = theirs && !/^0+$/.test(theirs) && spawnSync("git", ["cat-file", "-e", `${theirs}^{commit}`], { cwd }).status === 0 ? [`^${theirs}`] : [];
    const r = spawnSync("git", ["rev-list", local, ...not, "--not", `--remotes=${remote}`], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    for (const sha of (r.stdout ?? "").split("\n").filter(Boolean)) out.add(sha);
  }
  return [...out];
}

function main(argv: string[]) {
  const terms = privateTerms();
  const patterns = [...machinePatterns(), ...(terms ?? [])];
  const [mode, ...rest] = argv;
  let hits: Hit[] = [];
  if (mode === "staged") {
    for (const a of stagedAdditions()) hits.push(...scan(a.text, () => `${a.file}:${a.line}`, patterns));
  } else if (mode === "message") {
    hits = scan(readFileSync(rest[0]!, "utf8").replace(/^#.*$/gm, ""), (n) => `提交说明第 ${n} 行`, patterns);
  } else if (mode === "push") {
    const sending = pushedCommits(rest[0] ?? "origin", readFileSync(0, "utf8"));
    if (sending.length > PUSH_MAX) {
      console.error(`\n✗ 这次推送带着 ${sending.length} 个 ${rest[0] ?? "origin"} 上没有的提交，多半是把改写前的旧历史合了回来。先把分支变基到新的 origin 上再推。`);
      process.exit(1);
    }
    if (sending.length) {
      // What each commit adds, and its message: lines it removes are what a clean-up takes out.
      const git = (format: string, patch: boolean) => spawnSync("git", ["log", ...(patch ? ["-p", "--no-color"] : []), "--no-walk=unsorted", `--format=${format}`, ...sending], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).stdout ?? "";
      let at = "";
      for (const line of git("%x00%h%n%B", false).split("\n")) {
        if (line.startsWith("\0")) at = line.slice(1);
        else hits.push(...scan(line, () => `提交 ${at} 的说明`, patterns));
      }
      for (const line of git("%x00%h", true).split("\n")) {
        if (line.startsWith("\0")) at = line.slice(1);
        else if (line.startsWith("+") && !line.startsWith("+++")) hits.push(...scan(line.slice(1), () => `提交 ${at}`, patterns));
      }
    }
  } else if (mode === "files") {
    const files = rest.length ? rest : (spawnSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "").split("\0").filter(Boolean);
    for (const f of files) {
      if (!existsSync(f)) continue;
      const text = readFileSync(f);
      if (text.includes(0)) continue; // binary
      hits.push(...scan(text.toString("utf8"), (n) => `${f}:${n}`, patterns));
    }
  } else {
    console.error("用法：node scripts/redact-check.ts staged | message <文件> | push <远程> | files [路径…]");
    process.exit(2);
  }
  if (!terms) console.error("redact-check：没有找到私有词表（~/.config/omem/redact-terms.txt），只查了通用规则。");
  if (!hits.length) return;
  console.error(`\n✗ 有 ${hits.length} 处可能是不该进公开仓库的信息（AGENTS.md “公开仓库脱敏红线”）：`);
  for (const h of hits.slice(0, 50)) console.error(`  ${h.where}  [${h.why}]  ${h.line}`);
  if (hits.length > 50) console.error(`  ……共 ${hits.length} 处`);
  console.error("\n改成虚构名称或通用说法后再提交。确认不是泄露时可用 --no-verify 跳过，并在提交说明里写原因。");
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
