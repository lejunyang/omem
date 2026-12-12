import { describe, expect, it } from "vitest";
import { rewriteImports } from "../../scripts/restructure/rewrite-imports.ts";

const moved = new Map([
  ["src/old/api.ts", "src/loops/demo/api.ts"],
  ["src/old/types.ts", "src/loops/demo/types.ts"],
  ["src/old/hook.ts", "src/loops/demo/jobs/start.ts"],
  ["test/demo.test.ts", "test/loops/demo/demo.test.ts"],
]);

describe("搬迁时重写相对路径", () => {
  it("升级脚本从本次构建里读改名后的模块，保留 dist 和 .js", () => {
    const source = 'import(new URL("../dist/src/old/hook.js", import.meta.url).href)';
    const next = 'import(new URL("../dist/src/loops/demo/jobs/start.js", import.meta.url).href)';
    expect(rewriteImports("scripts/upgrade.ts", source, moved)).toBe(next);
    expect(rewriteImports("scripts/upgrade.ts", next, moved)).toBe(next);
  });

  it("改写留在原处的调用者，保留空白、引号、注释和普通字符串", () => {
    const source = [
      "import type { T } from './old/types.ts';",
      'export { run } from "./old/api.ts";',
      "export * from './old/types.ts';",
      "import  /* init */ './old/hook.ts';",
      "type Api = typeof import('./old/api.ts');",
      "declare module './old/types.ts' { interface T {} }",
      "const load = () => import(`./old/api.ts`);",
      'import "./old/other.ts";',
      "const sample = `import './old/hook.ts'`; // import('./old/api.ts')",
    ].join("\r\n");
    const result = rewriteImports("src/index.ts", source, moved);
    expect(result).toBe([
      "import type { T } from './loops/demo/types.ts';",
      'export { run } from "./loops/demo/api.ts";',
      "export * from './loops/demo/types.ts';",
      "import  /* init */ './loops/demo/jobs/start.ts';",
      "type Api = typeof import('./loops/demo/api.ts');",
      "declare module './loops/demo/types.ts' { interface T {} }",
      "const load = () => import(`./loops/demo/api.ts`);",
      'import "./old/other.ts";',
      "const sample = `import './old/hook.ts'`; // import('./old/api.ts')",
    ].join("\r\n"));
    expect(rewriteImports("src/index.ts", result, moved)).toBe(result);
  });

  it("用两端的新位置计算路径，保留同目录一起移动的引入", () => {
    expect(rewriteImports("src/old/api.ts", `import "./types.ts";
import "../core/db.ts";
import "./hook.ts";
import "node:path";
import "@omem-ai/plugin-sdk";`, moved)).toBe(`import "./types.ts";
import "../../core/db.ts";
import "./jobs/start.ts";
import "node:path";
import "@omem-ai/plugin-sdk";`);
  });

  it("移动测试后，模拟的路径、类型和夹具仍然指向原目标", () => {
    const source = `vi.mock("../src/old/api.ts", async load => load<typeof import("../src/old/api.ts")>());
vi.doUnmock("./helper.ts");
await vi.importActual('../src/core/git.ts');
new URL("./fixtures/data.json", import.meta.url);
new URL("../", import.meta.url);
other.mock("./helper.ts");`;
    expect(rewriteImports("test/demo.test.ts", source, moved)).toBe(`vi.mock("../../../src/loops/demo/api.ts", async load => load<typeof import("../../../src/loops/demo/api.ts")>());
vi.doUnmock("../../helper.ts");
await vi.importActual('../../../src/core/git.ts');
new URL("../../fixtures/data.json", import.meta.url);
new URL("../../../", import.meta.url);
other.mock("./helper.ts");`);
  });

  it("处理源码与构建产物两种入口，原样保留查询参数和片段", () => {
    const source = `new URL(dev ? './hook.ts' : './hook.js', import.meta.url);
new URL("hook.ts", import.meta.url);
new URL("./hook.ts", other);
new URL("https://example.com/", import.meta.url);
require("./hook.js");
require.resolve('./hook.ts');
import.meta.resolve("./hook.js");
import("./hook.ts?raw#part");`;
    expect(rewriteImports("src/old/worker.mjs", source, moved)).toBe(`new URL(dev ? '../loops/demo/jobs/start.ts' : '../loops/demo/jobs/start.js', import.meta.url);
new URL("../loops/demo/jobs/start.ts", import.meta.url);
new URL("./hook.ts", other);
new URL("https://example.com/", import.meta.url);
require("../loops/demo/jobs/start.js");
require.resolve('../loops/demo/jobs/start.ts');
import.meta.resolve("../loops/demo/jobs/start.js");
import("../loops/demo/jobs/start.ts?raw#part");`);
    expect(rewriteImports("src/old/caller.cjs", "require('./hook.js')", moved)).toBe("require('../loops/demo/jobs/start.js')");
  });

  it("网页省略 .ts 和目录入口名时也能找到目标", () => {
    const files = new Map([...moved, ["src/old/lib/index.ts", "src/loops/demo/lib/index.ts"]]);
    const source = 'export type { T } from "../../src/old/types"; import "../../src/old/lib";';
    expect(rewriteImports("web/src/api.ts", source, files)).toBe(
      'export type { T } from "../../src/loops/demo/types"; import "../../src/loops/demo/lib";');
  });

  it("保留源码和构建产物里指向共用资源的模板路径", () => {
    const source = [
      'new URL(`../../plugins/demo/skills/${name}/SKILL.md`, import.meta.url);',
      'new URL(`../../../plugins/demo/skills/${name}/SKILL.md`, import.meta.url);',
      'new URL(`../part-${name}/file`, import.meta.url);',
      'new URL(`../plugins/${name}`, site);',
    ];
    const result = rewriteImports("src/old/api.ts", source.join("\n"), moved);
    expect(result).toBe([
      'new URL(`../../../plugins/demo/skills/${name}/SKILL.md`, import.meta.url);',
      'new URL(`../../../../plugins/demo/skills/${name}/SKILL.md`, import.meta.url);',
      ...source.slice(2),
    ].join("\n"));
    expect(rewriteImports("src/loops/demo/api.ts", result, moved)).toBe(result);
  });

  it("测试换层后按原位置读夹具，只处理从 node:path 引入的路径函数", () => {
    const source = [
      'import { join, resolve as locate } from "node:path";',
      'join(import.meta.dirname, "fixtures", "demo", name);',
      'locate(import.meta.dirname, "../data");',
      'join(import.meta.dirname, dir, "file");',
      'join(root, "fixtures");',
      'resolve(import.meta.dirname, "fixtures");',
    ];
    expect(rewriteImports("test/demo.test.ts", source.join("\n"), moved)).toBe([
      source[0],
      'join(import.meta.dirname, "../../fixtures", "demo", name);',
      'locate(import.meta.dirname, "../../../data");',
      ...source.slice(3),
    ].join("\n"));
  });

  it("新调用方用常量拼接动态引入时保留拼接、注释和查询参数", () => {
    const source = [
      'import("../src/old/" + /* web */ "hook.ts?raw");',
      'vi.mock("../src/old/" /* mock */ + "hook.ts");',
      'import("../src/old/" + name);',
      'log("../src/old/" + "hook.ts");',
    ];
    const changed = rewriteImports("test/new.test.ts", source.join("\n"), moved);
    expect(changed).toBe([
      'import("../src/loops/demo/jobs/" + /* web */ "start.ts?raw");',
      'vi.mock("../src/loops/demo/jobs/" /* mock */ + "start.ts");',
      ...source.slice(2),
    ].join("\n"));
    expect(rewriteImports("test/new.test.ts", changed, moved)).toBe(changed);
  });

  it("不猜运行时计算的路径", () => {
    const source = "import(`./jobs/${name}.ts`); import(path); fetch('./api.ts');";
    expect(rewriteImports("src/old/api.ts", source, moved)).toBe(source);
  });
});
