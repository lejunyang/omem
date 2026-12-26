import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { git } from "../../../src/core/git.ts";
import { createSpace, setSpaceParent, updateSpace } from "../../../src/core/spaces.ts";
import { runLintCli, type LintCliOptions } from "../../../src/loops/uidesign/lint-cli.ts";
import { testApp } from "../../helpers.ts";

describe("omem uidesign lint", () => {
  const spec = "example-shop";
  let temp: string;
  let home: string;
  let dir: string;
  let outside: string;
  let base: string;

  const lint = (opts: LintCliOptions = {}) => runLintCli(home, { spec, dir, ...opts });

  beforeAll(() => {
    temp = mkdtempSync(join(tmpdir(), "omem-uilint-cli-"));
    dir = join(temp, "checkout");
    home = join(temp, "data");
    outside = join(temp, "outside");
    const specDir = join(home, "library", "_uidesign", spec);
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "tokens.json"), JSON.stringify({ color: { text: "#111" }, space: [4, 8] }));
    writeFileSync(join(specDir, "rules.yaml"), "rules:\n  - { id: token-color, level: error }\n  - { id: spacing-scale, level: warn }\n");
    const badSpec = join(home, "library", "_uidesign", "bad-spec");
    mkdirSync(badSpec);
    writeFileSync(join(badSpec, "tokens.json"), "{");

    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "outside.css"), ".outside { color: #abc; }\n");
    const gitIn = (...args: string[]) => {
      const r = git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(temp, "no-hooks")}`, "-c", "core.autocrlf=false", ...args]);
      if (!r.ok) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    gitIn("init", "-q", "-b", "main");
    writeFileSync(join(dir, "src", "card.css"), ".card {\n  color: #abc;\n}\n");
    gitIn("add", "-A");
    gitIn("commit", "-q", "-m", "Initial styles");
    base = gitIn("rev-parse", "HEAD");
    writeFileSync(join(dir, "src", "card.css"), ".card {\n  color: #abc;\n  background: #def;\n}\n");
    writeFileSync(join(dir, "src", "spacing.css"), ".a { padding: 5px; }\n.b { margin: 7px; }\n");
  });

  afterAll(() => {
    if (temp) rmSync(temp, { recursive: true, force: true });
  });

  it("returns 1 and prints the file and error lines when scanning whole files without paths", async () => {
    const r = await lint();
    expect(r.exitCode).toBe(1);
    expect(r).toHaveProperty("stdout", expect.stringContaining("src/card.css\n  2 错 token-color color: #abc"));
    expect(r).toHaveProperty("stdout", expect.stringContaining("3 错 token-color background: #def"));
  });

  it("reports only changed lines of tracked files and all lines in untracked files with --base", async () => {
    const r = await lint({ base, json: true });
    expect(r.exitCode).toBe(1);
    if (r.exitCode === 2) throw new Error(r.stderr);
    const { findings } = JSON.parse(r.stdout);
    expect(findings).toEqual([
      expect.objectContaining({ file: "src/card.css", line: 3, level: "error" }),
      expect.objectContaining({ file: "src/spacing.css", line: 1, level: "warn" }),
      expect.objectContaining({ file: "src/spacing.css", line: 2, level: "warn" }),
    ]);
  });

  it("keeps paths relative to --dir below the Git root, with a branch as the base", async () => {
    const r = await lint({ dir: join(dir, "src"), paths: ["card.css"], base: "main", json: true });
    expect(r.exitCode).toBe(1);
    if (r.exitCode === 2) throw new Error(r.stderr);
    expect(JSON.parse(r.stdout)).toEqual({ findings: [expect.objectContaining({ file: "card.css", line: 3 })], more: {}, files: 1 });
  });

  it("outputs only findings, more and files as JSON", async () => {
    const r = await lint({ paths: ["src/card.css"], json: true });
    expect(r.exitCode).toBe(1);
    if (r.exitCode === 2) throw new Error(r.stderr);
    expect(JSON.parse(r.stdout)).toEqual({
      findings: [2, 3].map((line) => expect.objectContaining({ file: "src/card.css", line, rule: "token-color", level: "error" })),
      more: {},
      files: 1,
    });
  });

  it("fails only when warnings exceed the specified limit", async () => {
    const paths = ["src/spacing.css"];
    expect((await lint({ paths })).exitCode).toBe(0);
    expect((await lint({ paths, maxWarnings: "2" })).exitCode).toBe(0);
    expect((await lint({ paths, maxWarnings: "1" })).exitCode).toBe(1);
    expect((await lint({ paths, maxWarnings: "0" })).exitCode).toBe(1);
    expect(await lint({ paths, maxWarnings: "1.5" })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("--max-warnings 需要一个非负整数") });
  });

  it("explains missing and invalid specs and returns 2", async () => {
    expect(await lint({ spec: "missing-spec", json: true })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("没有设计规范 missing-spec") });
    expect(await lint({ spec: "bad-spec" })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("bad-spec 的 tokens.json") });
  });

  it("requires exactly one spec selector and a valid base when provided", async () => {
    expect(await lint({ spec: undefined })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("--spec <规范名> 或 --space <空间 id>") });
    expect(await lint({ space: "shop-web" })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("只选一个") });
    expect(await lint({ base: "missing-branch" })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("找不到基线提交 missing-branch") });
  });

  it("loads the design spec inherited by a local space", async () => {
    const spaceHome = join(temp, "space-data");
    mkdirSync(spaceHome);
    const app = await testApp(spaceHome);
    try {
      const specDir = join(app.libraryDir, "_uidesign", spec);
      mkdirSync(specDir, { recursive: true });
      writeFileSync(join(specDir, "tokens.json"), JSON.stringify({ color: { text: "#111" } }));
      writeFileSync(join(specDir, "rules.yaml"), "rules:\n  - { id: token-color, level: error }\n");
      await createSpace(app, { id: "shop", name: "示例商城" });
      await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: dir });
      await setSpaceParent(app, "shop-web", "shop");
      await updateSpace(app, "shop", { settings: { uidesign: { spec } } });
    } finally {
      app.db.close();
    }
    expect(await runLintCli(spaceHome, { space: "shop-web", dir, paths: ["src/card.css"] })).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("token-color") });
  });

  it("refuses absolute and relative paths outside --dir", async () => {
    const file = join(outside, "outside.css");
    for (const path of [file, relative(dir, file)]) {
      expect(await lint({ paths: [path] })).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("不在检查目录里") });
    }
  });

  it("refuses explicit links out of --dir and skips them when walking", async () => {
    const link = join(dir, "src", "linked");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    try {
      expect((await lint({ paths: ["src/linked/outside.css"] })).exitCode).toBe(2);
      const r = await lint({ json: true });
      expect(r.exitCode).toBe(1);
      if (r.exitCode === 2) throw new Error(r.stderr);
      expect(JSON.parse(r.stdout).files).toBe(2);
    } finally {
      rmSync(link, { recursive: true, force: true });
    }
  });
});
