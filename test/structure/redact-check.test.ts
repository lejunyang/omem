import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { machinePatterns, privateTerms, scan, stagedAdditions } from "../../scripts/redact-check.ts";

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
  expect(r.stderr).toContain("示例公司");
});
