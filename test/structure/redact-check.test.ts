import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { databaseHit, machinePatterns, privateTerms, publicPatterns, rawCommitHits, scan, stagedAdditions, trailerHits } from "../../scripts/redact-check.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "omem-redact-")); dirs.push(d); return d; };

it("finds the words of the private list and this machine's home directory, and nothing else", () => {
  const d = tmp();
  writeFileSync(join(d, "terms.txt"), "# 注释\n示例公司\n\\bacme-cli\\b\n");
  const terms = privateTerms(join(d, "terms.txt"))!;
  expect(terms).toHaveLength(2);
  const text = ["用 ACME-CLI 查一下", "小王在示例公司", `日志在 ${process.env.HOME ?? "/home/x"}/.omem/logs`, "/home/svc/omem 是测试里的假路径"].join("\n");
  const hits = scan(text, (n) => `第 ${n} 行`, [...machinePatterns(), ...terms]);
  expect(hits.map((h) => h.where)).toEqual(["第 1 行", "第 2 行", "第 3 行"]);
  expect(privateTerms(join(d, "missing.txt"))).toBeNull();
});

it("reads only the lines a staged change adds, with the line they land on", () => {
  const d = tmp();
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=小王", "-c", "user.email=w@example.com", ...a], { cwd: d, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  writeFileSync(join(d, "a.md"), "一\n二\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  writeFileSync(join(d, "a.md"), "一\n新加的\n二\n");
  git("add", ".");
  expect(stagedAdditions(d)).toEqual([{ file: "a.md", line: 2, text: "新加的" }]);
});

it("the hook refuses a commit that adds a listed word", () => {
  const d = tmp();
  writeFileSync(join(d, "terms.txt"), "示例公司\n");
  const repo = join(d, "r");
  const env = { ...process.env, OMEM_REDACT_TERMS: join(d, "terms.txt") };
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=小王", "-c", "user.email=w@example.com", ...a], { cwd: repo, env, encoding: "utf8" });
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "a.md"), "小王在示例公司\n");
  git("config", "user.name", "小王");
  git("config", "user.email", "w@example.com");
  git("config", "--add", "omem.publicEmail", "w@example.com");
  git("add", ".");
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "../../scripts/redact-check.ts"), "staged"], { cwd: repo, env, encoding: "utf8" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("a.md:1");
});

it("the pre-push check refuses commits the remote lacks that carry a listed word", () => {
  const d = tmp();
  writeFileSync(join(d, "terms.txt"), "示例公司\n");
  const remote = join(d, "remote.git"), repo = join(d, "r");
  const env = { ...process.env, OMEM_REDACT_TERMS: join(d, "terms.txt") };
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=小王", "-c", "user.email=w@example.com", ...a], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", repo]);
  git("remote", "add", "origin", remote);
  git("config", "--add", "omem.publicEmail", "w@example.com");
  writeFileSync(join(repo, "a.md"), "一\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");
  const check = () => {
    const sha = git("rev-parse", "HEAD");
    return spawnSync(process.execPath, [join(import.meta.dirname, "../../scripts/redact-check.ts"), "push", "origin"], { cwd: repo, env, encoding: "utf8", input: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n` });
  };
  writeFileSync(join(repo, "b.md"), "干净的改动\n");
  git("add", ".");
  git("commit", "-q", "-m", "clean");
  expect(check().status).toBe(0);
  writeFileSync(join(repo, "c.md"), "小王在示例公司\n");
  git("add", ".");
  git("commit", "-q", "-m", "leak");
  const r = check();
  expect(r.status).toBe(1);
  expect(r.stderr).not.toContain("示例公司");
  expect(r.stderr).toContain("私有词表里的词");
});

it("requires an explicitly public identity, checks raw commit metadata and mixed-case trailers", () => {
  const patterns = [{ re: /private\.example/i, why: "private term" }];
  const allowed = new Set(["w@example.com", "robot@example.com", "leak@private.example"]);
  const clean = "tree 123\nauthor Public <w@example.com> 1 +0000\ncommitter Public <w@example.com> 1 +0000\n\nClean\n\nCo-Authored-By: Tool <robot@example.com>\n";
  expect(rawCommitHits(clean, "commit", patterns, allowed)).toHaveLength(0);
  const privateAuthor = clean.replace("author Public <w@example.com>", "author Public <leak@private.example>");
  expect(rawCommitHits(privateAuthor, "commit", patterns, allowed).some((h) => h.where.includes("作者"))).toBe(true);
  const unknown = clean.replace("committer Public <w@example.com>", "committer Public <not-approved@example.net>");
  expect(rawCommitHits(unknown, "commit", patterns, new Set())).toHaveLength(0);
  expect(rawCommitHits(privateAuthor, "commit", patterns, new Set()).length).toBeGreaterThan(0);
  expect(rawCommitHits(unknown, "commit", patterns, allowed).some((h) => h.where.includes("提交者"))).toBe(true);
  expect(trailerHits("CO-authored-BY: Tool <other@example.net>", "message", patterns, allowed)).toHaveLength(1);
  expect(trailerHits("Signed-off-by: Public <w@example.com>", "message", patterns, allowed)).toHaveLength(0);
  expect(trailerHits("Reviewed-by: Public <12345+example@users.noreply.github.com>", "message", patterns, allowed)).toHaveLength(0);
  expect(JSON.stringify(rawCommitHits(privateAuthor, "commit", patterns, allowed))).not.toContain("private.example");
});

it("blocks runtime database formats, including disguised databases, while allowing text fixtures", () => {
  expect(databaseHit("scratch/records.sqlite", Buffer.from("encrypted"))).toBe(true);
  for (const suffix of [".sqlite-wal", ".sqlite-shm", ".db-wal", ".db-shm", ".sqlite3-journal"]) {
    expect(databaseHit("scratch/records" + suffix, Buffer.from("encrypted"))).toBe(true);
  }
  expect(databaseHit("notes.data", Buffer.from("SQLite format 3\0fake demonstration"))).toBe(true);
  expect(databaseHit("disguised.data", Buffer.from([0x37, 0x7f, 0x06, 0x82, ...new Array(28).fill(0)]))).toBe(true);
  expect(databaseHit("disguised.data", Buffer.from([0x37, 0x7f, 0x06, 0x83, ...new Array(28).fill(0)]))).toBe(true);
  expect(databaseHit("ordinary.data", Buffer.from([0x37, 0x7f, 0x06]))).toBe(false);
  expect(databaseHit("test/fixtures/text-index-baseline.json.gz", Buffer.from([0x1f, 0x8b, 0x00]))).toBe(false);
  expect(databaseHit("src/core/db.ts", Buffer.from("normal code"))).toBe(false);
});

it("checks the staged blob and author even after changing the working tree", () => {
  const d = tmp(), repo = join(d, "r");
  const terms = join(d, "terms.txt");
  writeFileSync(terms, "# intentionally empty\n");
  execFileSync("git", ["init", "-q", repo]);
  const env = { ...process.env, OMEM_REDACT_TERMS: terms };
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  git("config", "user.name", "Public");
  git("config", "user.email", "w@example.com");
  git("config", "--add", "omem.publicEmail", "w@example.com");
  const file = join(repo, "ordinary.data");
  writeFileSync(file, Buffer.from("SQLite format 3\0example"));
  git("add", ".");
  writeFileSync(file, "now just text");
  const check = () => spawnSync(process.execPath, [join(import.meta.dirname, "../../scripts/redact-check.ts"), "staged"], { cwd: repo, env, encoding: "utf8" });
  const bad = check();
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("数据库");
  git("add", ".");
  expect(check().status).toBe(0);
  git("config", "user.email", "unapproved@example.net");
  const badAuthor = check();
  expect(badAuthor.status).toBe(1);
  expect(badAuthor.stderr).toContain("公开提交身份");
  expect(badAuthor.stderr).not.toContain("unapproved@example.net");
});

it("rejects outgoing binary data and old commits with an unapproved author or trailer", () => {
  const d = tmp(), repo = join(d, "r"), remote = join(d, "remote.git");
  const terms = join(d, "terms.txt");
  writeFileSync(terms, "# intentionally empty\n");
  const env = { ...process.env, OMEM_REDACT_TERMS: terms };
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", repo]);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("config", "user.name", "Public");
  git("config", "user.email", "w@example.com");
  git("config", "--add", "omem.publicEmail", "w@example.com");
  git("remote", "add", "origin", remote);
  writeFileSync(join(repo, "clean.md"), "clean");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");
  writeFileSync(join(repo, "runtime.data"), Buffer.from("SQLite format 3\0example"));
  git("add", ".");
  git("commit", "-q", "--author=Old <old@example.net>", "-m", "old change\n\nCo-authored-by: Tool <other@example.net>");
  const check = spawnSync(process.execPath, [join(import.meta.dirname, "../../scripts/redact-check.ts"), "push", "origin"], {
    cwd: repo, env, encoding: "utf8", input: `refs/heads/main ${git("rev-parse", "HEAD")} refs/heads/main ${git("rev-parse", "origin/main")}\n`,
  });
  expect(check.status).toBe(1);
  expect(check.stderr).toContain("作者");
  expect(check.stderr).toContain("尾注");
  expect(check.stderr).toContain("数据库");
  expect(check.stderr).not.toContain("old@example.net");
  expect(check.stderr).not.toContain("other@example.net");
});

it("requires a fictional tenant document identifier, not merely a fictional hostname", () => {
  const opaque = "A0B1C2D3E4F5G6H7I8J9K0L1M2N";
  expect(scan(`https://tenant.larkoffice.com/wiki/${opaque}`, () => "example", publicPatterns())).toHaveLength(1);
  expect(scan(`https://tenant.larkoffice.com/wiki/demo${opaque}`, () => "example", publicPatterns())).toHaveLength(0);
});
