import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { batches } from "../../scripts/restructure/batches.ts";
import { expandMoves, moveModule } from "../../scripts/restructure/move-module.ts";

const rules: [string, string][] = [
  ["src/demo/", "src/loops/demo/"],
  ["src/server/entry.ts", "src/loops/demo/http.ts"],
  ["test/demo.test.ts", "test/loops/demo/demo.test.ts"],
];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omem-move-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  function put(file: string, source: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  const get = (file: string) => readFileSync(join(root, file), "utf8");
  git("init", "-q");
  put("src/demo/api.ts", 'import "../other.ts";');
  put("src/demo/jobs/run.ts", 'import "../api.ts";');
  put("src/server/entry.ts", 'export * from "../demo/api.ts";');
  put("src/other.ts", 'import "./server/entry.ts";');
  put("test/demo.test.ts", 'import "../src/demo/jobs/run.ts";');
  put("test/esm.test.ts", 'const paths = ["./src/demo/api.ts", "src/other.ts"];');
  put("scripts/sql-baseline.json", '{"src/demo/api.ts": 3}');
  put("scripts/sql-pg-known.json", '["src/demo/api.ts:42", "src/demo/jobs/run.ts:12:3"]');
  put("vscode/seed.mts", 'import "../src/demo/api.ts";');
  put("web/src/Example.vue", '<script setup lang="ts">import "../../src/demo/api.ts";</script>');
  git("add", ".");
  return { root, git, put, get };
}

describe("按模块搬迁", () => {
  it("在途分支合入后，已搬的源码和测试不能回到旧位置", () => {
    const paths = execFileSync("git", ["ls-files", "-z", "src", "test", "web/src", "chrome/src", "roles", "plugins", "docs/v2"], { encoding: "utf8" });
    const tracked = new Set(paths.split("\0"));
    const moves = expandMoves(tracked, Object.values(batches).flat());
    const pending = [...moves.keys()].filter(file => tracked.has(file));
    expect(pending, "运行 node scripts/restructure/move-module.ts --all --dry 查看待搬迁文件").toEqual([]);
  });

  it("模块带走插件清单、档案和技能，已搬过的插件也能给新调用方改路径", () => {
    const { root, git, put, get } = fixture();
    try {
      const plugin = "plugins/demo/", dest = "src/loops/demo/plugin/";
      const files = ["plugin.yaml", "agents/check.md", "skills/demo-check/SKILL.md"];
      for (const file of files) put(plugin + file, file);
      const source = 'new URL(`../plugins/demo/skills/${name}/SKILL.md`, import.meta.url);';
      put("src/other.ts", source);
      git("add", ".");
      const changes: [string, string][] = [[plugin, dest], ["src/demo/", "src/loops/demo/"]];
      moveModule(root, changes, false);
      for (const file of files) expect(get(dest + file)).toBe(file);
      const next = source.replace("../plugins/demo/", "./loops/demo/plugin/");
      expect(get("src/other.ts")).toBe(next);
      put("src/other.ts", source);
      moveModule(root, changes, false);
      expect(get("src/other.ts")).toBe(next);
      expect(moveModule(root, changes, true)).toEqual({ moves: [], edits: [] });
      expect(() => expandMoves(new Set(), [[plugin, "src/loops/other/plugin/"]])).toThrow(/无效路径/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("随驱动更新兼容脚本路径和原生 ESM 测试，重跑时也能识别搬过的测试", () => {
    const { root, git, put, get } = fixture();
    try {
      const old = "src/core/sql-dialect/compat.sql", next = "src/kernel/db/sql-dialect/compat.sql";
      const test = "test/kernel/db/dialect/sql-driver.test.ts";
      put(old, "select 1;");
      put("scripts/sql-pg-schema.ts", 'readFileSync("src/core/sql-dialect/compat.sql")');
      put(test, `run("import('./src/demo/api.ts')")`);
      git("add", ".");
      const changes: [string, string][] = [...rules, [old, next]];
      moveModule(root, changes, false);
      expect(get("scripts/sql-pg-schema.ts")).toBe(`readFileSync("${next}")`);
      expect(get(test)).toBe(`run("import('./src/loops/demo/api.ts')")`);
      expect(moveModule(root, changes, true)).toEqual({ moves: [], edits: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("预览不写文件，执行用 git mv，并同步夹具、运行入口与清单，重跑只修新增引用", () => {
    const { root, git, put, get } = fixture();
    try {
      const dry = moveModule(root, rules, true);
      expect(dry.moves).toHaveLength(4);
      expect(existsSync(join(root, "src/loops"))).toBe(false);
      expect(get("src/other.ts")).toBe('import "./server/entry.ts";');
      expect(moveModule(root, rules, false)).toEqual(dry);
      expect(git("ls-files", "src/demo")).toBe("");
      expect(get("src/loops/demo/http.ts")).toBe('export * from "./api.ts";');
      expect(get("src/loops/demo/api.ts")).toBe('import "../../other.ts";');
      expect(get("src/loops/demo/jobs/run.ts")).toBe('import "../api.ts";');
      expect(get("test/loops/demo/demo.test.ts")).toBe('import "../../../src/loops/demo/jobs/run.ts";');
      expect(get("src/other.ts")).toBe('import "./loops/demo/http.ts";');
      expect(get("scripts/sql-baseline.json")).toBe('{"src/loops/demo/api.ts": 3}');
      expect(get("scripts/sql-pg-known.json")).toBe('["src/loops/demo/api.ts:42", "src/loops/demo/jobs/run.ts:12:3"]');
      expect(get("test/esm.test.ts")).toContain('"./src/loops/demo/api.ts"');
      expect(get("vscode/seed.mts")).toContain('"../src/loops/demo/api.ts"');
      expect(get("web/src/Example.vue")).toContain('"../../src/loops/demo/api.ts"');
      expect(moveModule(root, rules, false)).toEqual({ moves: [], edits: [] });
      put("src/new.ts", 'import "./demo/api.ts"; import "./server/entry.ts";');
      git("add", "src/new.ts");
      expect(moveModule(root, rules, false)).toEqual({ moves: [], edits: ["src/new.ts"] });
      expect(get("src/new.ts")).toBe('import "./loops/demo/api.ts"; import "./loops/demo/http.ts";');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("文档两端一起搬时，保留链接锚点、标题、示例和外部链接", () => {
    const { root, git, put, get } = fixture();
    try {
      const docs: [string, string][] = [
        ["docs/v2/first.md", "docs/v2/kernel/first.md"],
        ["docs/v2/other.md", "docs/v2/context/other.md"],
      ];
      put("docs/v2/index.md", "[入口](first.md#one)");
      put("docs/v2/first.md", '[链接](other.md?mode=all#two "标题")\n[上级]: index.md\n[示例](sample.md)');
      put("docs/v2/other.md", "[外部](https://example.com/first.md)");
      git("add", ".");
      expect(moveModule(root, docs, false).moves).toEqual(docs);
      expect(get("docs/v2/index.md")).toBe("[入口](kernel/first.md#one)");
      expect(get(docs[0][1])).toBe('[链接](../context/other.md?mode=all#two "标题")\n[上级]: ../index.md\n[示例](sample.md)');
      expect(get(docs[1][1])).toBe("[外部](https://example.com/first.md)");
      expect(moveModule(root, docs, true)).toEqual({ moves: [], edits: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("扩展模块搬迁会同步修改宿主的契约测试和扩展的内部引用", () => {
    const { root, git, put, get } = fixture();
    try {
      const chrome: [string, string][] = [
        ["chrome/src/shared/redact.ts", "chrome/src/shared/bridge/redact.ts"],
      ];
      put("chrome/src/shared/redact.ts", 'export * from "./format.ts";');
      put("chrome/src/worker.ts", 'import "./shared/redact.ts";');
      put("test/bridge.test.ts", 'import "../chrome/src/shared/redact.ts";');
      git("add", ".");
      expect(moveModule(root, chrome, false).moves).toEqual(chrome);
      expect(get(chrome[0][1])).toBe('export * from "../format.ts";');
      expect(get("chrome/src/worker.ts")).toBe('import "./shared/bridge/redact.ts";');
      expect(get("test/bridge.test.ts")).toBe('import "../chrome/src/shared/bridge/redact.ts";');
      expect(moveModule(root, chrome, true)).toEqual({ moves: [], edits: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("网页组件搬入模块，改两个脚本里的相对路径，模板和样式原样保留", () => {
    const { root, git, put, get } = fixture();
    try {
      const web: [string, string][] = [
        ["web/src/views/Demo.vue", "web/src/modules/demo/views/Demo.vue"],
        ["web/src/components/Panel.vue", "web/src/modules/demo/components/Panel.vue"],
        ["web/src/lib/demo.ts", "web/src/modules/demo/lib/demo.ts"],
        ["test/web-demo.test.ts", "test/loops/demo/web-demo.test.ts"],
      ];
      const markup = '<template><span>../lib/demo</span></template><style scoped>span { color: red }</style>';
      put("web/src/views/Demo.vue", '<script lang="ts">import "../api";</script>' +
        '<script setup lang="ts">import Panel from "../components/Panel.vue";</script>' + markup +
        '<style scoped src="../modules/demo/styles/demo.css"></style>');
      put("web/src/components/Panel.vue", '<script setup lang="ts">import "../lib/demo"; import "./Shared.vue";</script>');
      put("web/src/lib/demo.ts", 'export * from "../api.js";');
      put("web/src/router.ts", 'const open = () => import("./views/Demo.vue");');
      put("test/web-demo.test.ts", '/// <reference path="../web/src/env.d.ts" />\nawait import("../web/src/lib/" + "demo.ts");');
      git("add", ".");
      expect(moveModule(root, web, false).moves).toEqual(web);
      expect(get(web[0][1])).toBe('<script lang="ts">import "../../../api";</script>' +
        '<script setup lang="ts">import Panel from "../components/Panel.vue";</script>' + markup +
        '<style scoped src="../styles/demo.css"></style>');
      expect(get(web[1][1])).toContain('import "../lib/demo"; import "../../../components/Shared.vue";');
      expect(get(web[2][1])).toBe('export * from "../../../api.js";');
      expect(get(web[3][1])).toBe('/// <reference path="../../../web/src/env.d.ts" />\nawait import("../../../web/src/modules/demo/lib/" + "demo.ts");');
      expect(get("web/src/router.ts")).toContain('import("./modules/demo/views/Demo.vue")');
      expect(moveModule(root, web, true)).toEqual({ moves: [], edits: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("在第一处写入前拒绝覆盖已有文件，包括未跟踪的文件", () => {
    const { root, put, get } = fixture();
    try {
      put("test/loops/demo/demo.test.ts", "existing");
      expect(() => moveModule(root, rules, false)).toThrow("目标已存在");
      expect(get("test/loops/demo/demo.test.ts")).toBe("existing");
      expect(get("src/demo/api.ts")).toBe('import "../other.ts";');
      expect(get("src/other.ts")).toBe('import "./server/entry.ts";');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("角色说明和相对模块 URL 一起移动，只接受指定的 Markdown 文件", () => {
    const { root, git, put, get } = fixture();
    try {
      put("roles/assistant.md", "# 主助手");
      put("src/read-role.ts", 'new URL("../roles/assistant.md", import.meta.url);');
      git("add", ".");
      const target = "src/loops/chat/roles/assistant.md";
      expect(moveModule(root, batches.roles, false).moves).toEqual([["roles/assistant.md", target]]);
      expect(get(target)).toBe("# 主助手");
      expect(get("src/read-role.ts")).toBe('new URL("./loops/chat/roles/assistant.md", import.meta.url);');
      expect(moveModule(root, batches.roles, true)).toEqual({ moves: [], edits: [] });
      expect(() => expandMoves(new Set(), [["roles/other.ts", target]])).toThrow("无效路径");
      expect(() => expandMoves(new Set(), [["roles/assistant.md", "roles/other.md"]])).toThrow("无效路径");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("拒绝清单路径冲突和越界", () => {
    expect(() => expandMoves(new Set(["src/demo/api.ts", "src/loops/demo/api.ts"]), rules)).toThrow("目标已存在");
    expect(() => expandMoves(new Set(["src/demo/http.ts", "src/server/entry.ts"]), rules)).toThrow("重复");
    expect(() => expandMoves(new Set(), [["src/demo/", "src/../../outside/"]])).toThrow("无效路径");
    expect(() => expandMoves(new Set(), [["web/src/views/Demo.vue", "web/dist/Demo.vue"]])).toThrow("无效路径");
    expect(() => expandMoves(new Set(), [["chrome/src/a.ts", "chrome/src/../dist/a.ts"]])).toThrow("无效路径");
    expect(() => expandMoves(new Set(), [["docs/v2/demo.md", "docs/archive/demo.md"]])).toThrow("无效路径");
  });

  it("整目录搬迁时，单独列出的文件进子目录，重跑和后来加入的文件也按同一规则", () => {
    const split: [string, string][] = [
      ["src/demo/", "src/loops/demo/"],
      ["src/demo/api.ts", "src/loops/demo/http/api.ts"],
    ];
    const before = new Set(["src/demo/api.ts", "src/demo/types.ts"]);
    const expected = new Map([
      ["src/demo/api.ts", "src/loops/demo/http/api.ts"],
      ["src/demo/types.ts", "src/loops/demo/types.ts"],
    ]);
    expect(expandMoves(before, split)).toEqual(expected);
    expect(expandMoves(before, [...split].reverse())).toEqual(expected);
    expect(expandMoves(new Set(expected.values()), split)).toEqual(expected);
    expect(expandMoves(new Set(["src/loops/demo/http/api.ts", "src/demo/types.ts"]), split)).toEqual(expected);
    expect(() => expandMoves(new Set([...before, "src/demo/http/api.ts"]), split)).toThrow("重复");
    expect(() => expandMoves(new Set([...before, "src/loops/demo/http/api.ts"]), split)).toThrow("目标已存在");
  });
});
