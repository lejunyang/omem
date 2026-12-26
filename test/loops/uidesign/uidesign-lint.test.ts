import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { scanFile } from "../../../src/loops/uidesign/check/scan.ts";
import { lintSources, lintText, rawControlMatcher, type LintFile } from "../../../src/loops/uidesign/check/source-lint.ts";
import { colorsIn, lengthsIn, parseColor } from "../../../src/loops/uidesign/check/values.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import type { Spec } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

const spec = (): Spec => JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;
const lint = (path: string, text: string, s = spec(), lines?: [number, number][]) => lintSources([{ path, text, ...(lines ? { lines } : {}) }], s).findings;
const brief = (fs: ReturnType<typeof lint>) => fs.map((f) => `${f.line} ${f.rule} ${f.actual}`);

afterEach(() => setLintSpecForTests(null));

describe("values", () => {
  it("reads color literals and lengths, not what variables and strings hold", () => {
    expect(parseColor("#fff")).toEqual([255, 255, 255, 1]);
    expect(parseColor("rgba(0, 0, 0, .88)")).toEqual([0, 0, 0, 0.88]);
    expect(parseColor("rgb(0 0 0 / 50%)")).toEqual([0, 0, 0, 0.5]);
    expect(parseColor("hsl(0, 100%, 50%)")).toEqual([255, 0, 0, 1]);
    expect(parseColor("white")).toEqual([255, 255, 255, 1]);
    expect(colorsIn("1px solid var(--line, #eee)", true)).toEqual([]);
    expect(colorsIn("\"Red Hat\", sans-serif", true)).toEqual([]);
    expect(colorsIn("1px solid red", true).map((c) => c.text)).toEqual(["red"]);
    expect(colorsIn("$brand #{$x} @accent", true)).toEqual([]);
    expect(lengthsIn("8px 13px calc(100% - 3px) var(--g, 5px)").map((l) => l.text)).toEqual(["8px", "13px"]);
  });
});

describe("style sheets", () => {
  it("token-color: a near color names the token, a far one the nearest; tokens, variables and shadows pass", () => {
    const css = [
      ".a {",
      "  color: #1677ff;",
      "  background: #1678fe;",
      "  border: 1px solid #123456;",
      "  color: var(--brand, #fff);",
      "  color: white;",
      "  color: red;",
      "  color: rgba(0, 0, 0, .88);",
      "  font-family: \"Red Hat\", sans-serif;",
      "  box-shadow: 0 1px 2px rgba(0,0,0,0.06);",
      "  box-shadow: 0 2px 4px rgba(0, 0, 0, .2);",
      "}",
    ].join("\n");
    const fs = lint("src/a.css", css).filter((f) => f.rule === "token-color");
    expect(brief(fs)).toEqual(["3 token-color background: #1678fe", "4 token-color border: #123456", "7 token-color color: red", "11 token-color box-shadow: rgba(0, 0, 0, .2)"]);
    expect(fs[0]).toMatchObject({ layer: "source", level: "error", file: "src/a.css", status: "open", delta: 1 });
    expect(fs[0].fix).toContain("换成 token primary");
    expect(fs[1].fix).toContain("最近的是");
  });

  it("spacing-scale: px off the scale, with the nearest step; 0, %, auto, calc, allow and the exception's selector pass", () => {
    const css = [
      ".a { margin: 8px 13px; padding: 1px; margin: 0 auto; top: 50%; gap: calc(100% - 3px); margin-top: -6px; }",
      ".timeline .tick { margin-left: 3px; }",
      ".b { padding: 16px 24px; left: 5px; }",
    ].join("\n");
    const fs = lint("src/a.css", css).filter((f) => f.rule === "spacing-scale");
    expect(fs.map((f) => [f.line, f.actual, f.expected])).toEqual([[1, "margin: 13px", "12px"], [1, "margin-top: -6px", "-4px"], [3, "left: 5px", "4px"]]);
  });

  it("font-scale: size, weight and line height off the scale", () => {
    const css = ".t { font-size: 13px; font-weight: 700; font-weight: bold; font-weight: 500; line-height: 21px; line-height: 22px; line-height: 1.6; line-height: 1.5; font-size: 14px; }";
    const fs = lint("src/t.scss", css).filter((f) => f.rule === "font-scale");
    expect(fs.map((f) => [f.actual, f.expected])).toEqual([
      ["font-size: 13px", "12px"], ["font-weight: 700", "600"], ["font-weight: bold", "600"], ["line-height: 21px", "20px"], ["line-height: 1.6", "1.5"],
    ]);
  });

  it("checks rem spacing, font size and line height against px steps", () => {
    const css = [
      ".a { padding: 1.5rem; top: -.9rem; gap: 1.1rem; }",
      ".b { font-size: .875rem; font-size: .99rem; line-height: 1.375rem; line-height: 1.01rem; }",
      ".c { padding: 3em 5% 13vw 15vh 7ch; font-size: 2em; line-height: 123%; }",
    ].join("\n");
    const fs = lint("src/a.css", css);
    expect(fs.map((f) => [f.actual, f.expected])).toEqual([
      ["top: -.9rem", "-1rem（-16px）"], ["gap: 1.1rem", "1rem（16px）"],
      ["font-size: .99rem", "1rem（16px）"], ["line-height: 1.01rem", "1.25rem（20px）"],
    ]);
    expect(fs[1].fix).toContain("1rem（16px）");
  });

  it("checks literal font shorthand parts, including a ratio resolved using the declared size", () => {
    const scss = [
      '.a { font: 500 14px/22px "PingFang SC", sans-serif; }',
      ".b { font: italic bold 12px/1.5 Arial; }",
      ".c { font: 14px Arial; font: italic 600 1rem / 1.5 Arial; }",
      ".d { font: 13px/21px Arial; font: .99rem/1.01rem Arial; }",
      ".e { font: inherit; font: caption; font: menu; font: var(--x); }",
      ".f { font: 700 13px/21px var(--family); font: 13px $family; font: 13px #{$family}; }",
      ".g { font: 1em/120% Arial; font: 1em/1.6 Arial; }",
    ].join("\n");
    const fs = lint("src/a.scss", scss);
    expect(brief(fs)).toEqual([
      "2 font-scale font-weight: bold", "2 font-scale line-height: 1.5",
      "4 font-scale font-size: 13px", "4 font-scale line-height: 21px",
      "4 font-scale font-size: .99rem", "4 font-scale line-height: 1.01rem",
    ]);
    expect(fs[1]).toMatchObject({ expected: "20px", delta: 2 });
    expect(fs[5].fix).toContain("1.25rem（20px）");
  });

  it("checks literal fonts in style objects and tagged templates, but skips interpolated fonts", () => {
    const tsx = [
      'const cardStyle = { font: \'500 13px/22px "PingFang SC", sans-serif\' };',
      'const Box = styled.div`',
      '  font: 700 ${size} 13px Arial;',
      '  font: ${weight} 13px Arial;',
      '  font: 13px Arial;',
      '`;',
    ].join("\n");
    expect(brief(lint("src/a.tsx", tsx))).toEqual(["1 font-scale font-size: 13px", "5 font-scale font-size: 13px"]);
  });

  it("component-override: a library class changed outside its overrides; a listed override is not reported by any rule", () => {
    const css = [
      ".acme-btn { height: 30px; }",
      ".refund-toolbar .acme-btn { height: 28px; font-size: 12px; }",
      ".refund-toolbar .acme-btn-primary { height: 32px; }",
      ".my-acme-btn { height: 30px; }",
      ".refund-toolbar { .acme-btn { font-size: 12px; } }",
    ].join("\n");
    const fs = lint("src/x.less", css).filter((f) => f.rule === "component-override");
    expect(fs.map((f) => f.line)).toEqual([1, 3]);
    expect(fs[0]).toMatchObject({ level: "warn" });
    expect(fs[1].expected).toBe("height: 28px");
  });

  it("Less: nesting, variables, comments, interpolation and mixins", () => {
    const less = [
      "@gap: 8px;",
      "@{prefix}-card {",
      "  padding: @gap;",
      "  margin: 5px; // margin: 7px",
      "  /* color: #000; */",
      "  .mixin();",
      "  &:hover { color: #000; }",
      "}",
    ].join("\n");
    const fs = lint("src/card.less", less);
    expect(brief(fs)).toEqual(["4 spacing-scale margin: 5px", "7 token-color color: #000"]);
    expect(scanFile("src/card.less", less)!.decls.find((d) => d.prop === "color")!.selector).toBe("@{prefix}-card:hover");
  });

  it("SCSS: variables, interpolation, at-rules keep the selector they are in", () => {
    const scss = [
      "$c: #fff;",
      ".a {",
      "  color: $c;",
      "  @include foo;",
      "  .b & { padding: #{$x}; margin: 10px; }",
      "  @media (max-width: 600px) { margin: 6px; }",
      "}",
    ].join("\n");
    const scan = scanFile("a.scss", scss)!;
    expect(scan.decls.map((d) => `${d.selector}|${d.prop}`)).toEqual([".a|color", ".b .a|padding", ".b .a|margin", ".a|margin"]);
    expect(brief(lint("a.scss", scss))).toEqual(["5 spacing-scale margin: 10px", "6 spacing-scale margin: 6px"]);
  });
});

describe("components and templates", () => {
  const vue = [
    "<template>",
    "  <div class=\"page\">",
    "    <button @click=\"go\">去</button>",
    "    <div @click.stop=\"open\" :style=\"{ marginTop: '10px', color: 'red', margin: 10 }\">卡片</div>",
    "    <span style=\"padding: 5px; color: #1677ff\">x</span>",
    "    <input type=\"checkbox\" v-model=\"ok\">",
    "    <input v-model=\"name\">",
    "    <input type=\"hidden\" name=\"t\">",
    "    <Button type=\"primary\">好</Button>",
    "    <!-- <button>注释里的</button> -->",
    "  </div>",
    "</template>",
    "<script setup lang=\"ts\">",
    "const go = () => {};",
    "</script>",
    "<style lang=\"scss\" scoped>",
    ".page {",
    "  margin: 7px;",
    "}",
    "</style>",
  ].join("\n");

  it("Vue: template inline styles, plain controls and the <style> block with its own lines", () => {
    const fs = lint("src/Refund.vue", vue);
    expect(brief(fs).sort()).toEqual([
      "18 spacing-scale margin: 7px",
      "3 raw-control <button>",
      "4 raw-control <div 带点击>",
      "4 spacing-scale margin-top: 10px",
      "4 token-color color: red",
      "5 spacing-scale padding: 5px",
      "6 raw-control <input type=\"checkbox\">",
      "7 raw-control <input>",
    ].sort());
    expect(fs.find((f) => f.line === 6)!.fix).toContain("Checkbox");
    expect(fs.find((f) => f.line === 7)!.fix).toContain("Input");
  });

  it("JSX: style={{}}, style objects and styled templates; numbers are px; comparisons and generics are not tags", () => {
    const tsx = [
      "import { Button } from '@acme/ui';",
      "const cardStyle = { padding: 18, color: tokens.text, '&:hover': { margin: '6px' } };",
      "const Box = styled.div`",
      "  margin: 3px;",
      "  color: ${(p) => p.c};",
      "`;",
      "export function Refund({ a, b }: { a: number; b: number }) {",
      "  const list: Array<string> = [];",
      "  if (a < b) list.push('x');",
      "  return (",
      "    <div style={{ marginTop: 10, color: '#ff4d4e', lineHeight: 1.5, fontWeight: 700 }} onClick={() => a > b}>",
      "      <Button style={{ marginLeft: 8 }}>好</Button>",
      "      <button type=\"button\">原生</button>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const fs = lint("src/Refund.tsx", tsx);
    expect(brief(fs).sort()).toEqual([
      "11 font-scale font-weight: 700",
      "11 raw-control <div 带点击>",
      "11 spacing-scale margin-top: 10",
      "11 token-color color: #ff4d4e",
      "13 raw-control <button type=\"button\">",
      "2 spacing-scale padding: 18",
      "2 spacing-scale margin: 6px",
      "4 spacing-scale margin: 3px",
    ].sort());
    expect(fs.find((f) => f.rule === "token-color")!.fix).toContain("danger");
  });

  it("reads only the insteadOf phrases it can tell, and lists the rest", () => {
    expect(rawControlMatcher("原生 button")).toBeTruthy();
    expect(rawControlMatcher("带点击的 div")).toBeTruthy();
    expect(rawControlMatcher("像按钮的链接")).toBeNull();
    const r = lintSources([{ path: "a.vue", text: "<template><a @click=\"x\">去</a></template>" }], spec());
    expect(r.findings).toEqual([]);
    expect(r.unchecked).toEqual(["像按钮的链接"]);
  });
});

describe("what is reported", () => {
  it("only the changed lines when they are given", () => {
    const css = ".a {\n  margin: 5px;\n  margin: 7px;\n  margin: 9px;\n}\n";
    expect(lint("a.css", css, spec(), [[3, 3]]).map((f) => f.line)).toEqual([3]);
    expect(lint("a.css", css, spec(), []).length).toBe(0);
    expect(lint("a.css", css).length).toBe(3);
  });

  it("exceptions by file glob; a rule off or missing is not checked", () => {
    const css = ".a { color: #123456; margin: 5px; }";
    expect(brief(lint("src/legacy/old/page.css", css))).toEqual(["1 spacing-scale margin: 5px"]);
    const s = spec();
    s.rules = s.rules.map((r) => (r.id === "spacing-scale" ? { ...r, level: "off" as const } : r)).filter((r) => r.id !== "token-color");
    expect(lint("src/a.css", css, s)).toEqual([]);
  });

  it("the text groups by file and folds a rule past five in a file", () => {
    const css = Array.from({ length: 8 }, (_, i) => `.a${i} { margin: 5px; }`).join("\n") + "\n.b { color: #123456; }";
    const text = lintText(lintSources([{ path: "src/a.css", text: css }, { path: "src/b.css", text: ".c { font-size: 13px; }" }], spec()));
    expect(text).toContain("查了 2 个文件，10 处问题（错误 10，提醒 0）");
    expect(text).toContain("src/a.css\n  1 错 spacing-scale margin: 5px → 改成档位里的 4px");
    expect(text).toContain("另有 3 处 spacing-scale");
    expect(text).toContain("src/b.css\n  1 错 font-scale font-size: 13px → 字号改成档位里的 12px");
    expect(text).toContain("没有检查的 insteadOf 写法（判断不了）：像按钮的链接");
  });

  it("ten thousand changed lines in a few seconds", () => {
    const css = Array.from({ length: 5000 }, (_, i) => `.r${i} .acme-btn { margin: ${i % 40}px; color: #${(i * 4099).toString(16).padStart(6, "0").slice(0, 6)}; }`).join("\n");
    const tsx = Array.from({ length: 5000 }, (_, i) => `const x${i} = <div style={{ padding: ${i % 30}, color: '#1677ff' }} onClick={() => ${i} > 1}>{a < b}</div>;`).join("\n");
    const files: LintFile[] = [{ path: "big.scss", text: css, lines: [[1, 5000]] }, { path: "big.tsx", text: tsx, lines: [[1, 5000]] }];
    const started = performance.now();
    const r = lintSources(files, spec());
    const ms = performance.now() - started;
    expect(r.findings.length).toBeGreaterThan(5000);
    expect(ms).toBeLessThan(15_000);
  });
});

describe("uidesign_lint", () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "omem-uilint-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.css"), ".a {\n  margin: 5px;\n}\n");
    writeFileSync(join(dir, "README.md"), "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const base = git("rev-parse", "HEAD");
    // Changed after the base: one new line in a.css, a new untracked file.
    writeFileSync(join(dir, "src", "a.css"), ".a {\n  margin: 5px;\n  margin: 7px;\n}\n");
    writeFileSync(join(dir, "src", "New.vue"), "<template>\n  <button>去</button>\n</template>\n");
    return { dir, base, wt: { space: "shop-web", path: dir, branch: "main", base, start: base } };
  }

  async function setup() {
    const app = await testApp();
    const r = repo();
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: r.dir });
    const run = await createRun(app, { kind: "code", spaceId: "shop-web", title: "退款页", input: { task: "退款页", repos: ["shop-web"], taskMode: true }, userId: OWNER });
    await setRunOutput(app, run.id, { worktrees: [r.wt] });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: run.id, spaceId: "shop-web", spaces: null, tools: null, actor: "agent" })))!;
    return { app, ctx, ...r };
  }

  it("checks the run's changed lines against the space's spec", async () => {
    const { app, ctx, dir } = await setup();
    try {
      setLintSpecForTests((_a, space) => (space === "shop-web" ? spec() : null));
      const out = await callTool(ctx, "uidesign_lint", {});
      expect(out.isError, out.text).toBe(false);
      expect(out.text).toContain("src/a.css\n  3 错 spacing-scale margin: 7px");
      expect(out.text).not.toContain("margin: 5px");
      expect(out.text).toContain("src/New.vue\n  2 提醒 raw-control <button>");
      const whole = await callTool(ctx, "uidesign_lint", { paths: ["src/a.css"], all: true });
      expect(whole.text).toContain("整个文件");
      expect(whole.text).toContain("2 错 spacing-scale margin: 5px");
      expect(whole.text).not.toContain("New.vue");
    } finally {
      app.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says so when the space has no spec", async () => {
    const { app, ctx, dir } = await setup();
    try {
      const out = await callTool(ctx, "uidesign_lint", {});
      expect(out.text).toContain("这个空间还没有设计规范，没有检查");
    } finally {
      app.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not read outside the workspace", async () => {
    const { app, ctx, dir } = await setup();
    const outside = mkdtempSync(join(tmpdir(), "omem-uilint-out-"));
    try {
      setLintSpecForTests(() => spec());
      writeFileSync(join(outside, "secret.css"), ".x { margin: 5px; }");
      const up = await callTool(ctx, "uidesign_lint", { paths: [join("..", outside.split(/[\\/]/).pop()!, "secret.css")], all: true });
      expect(up.isError).toBe(true);
      expect(up.text).toContain("不在这次运行的工作区里");
      const abs = await callTool(ctx, "uidesign_lint", { paths: [join(outside, "secret.css")], all: true });
      expect(abs.isError).toBe(true);
      expect((await callTool(ctx, "uidesign_lint", { base: "--output=x" })).isError).toBe(true);
      // A link in the workspace that points out of it is not followed.
      let linked = true;
      try {
        symlinkSync(outside, join(dir, "src", "out"), "junction");
      } catch {
        linked = false;
      }
      if (linked) {
        const via = await callTool(ctx, "uidesign_lint", { paths: ["src/out/secret.css"], all: true });
        expect(via.isError).toBe(true);
        const walked = await callTool(ctx, "uidesign_lint", { paths: ["src"], all: true });
        expect(walked.text).not.toContain("secret");
      }
    } finally {
      app.db.close();
      try {
        rmdirSync(join(dir, "src", "out"));
      } catch {
        // not made
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
