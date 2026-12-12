import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectStructure, compareStructure, createStructureBaseline, DIR_LIMIT, FILE_LIMIT } from "../../scripts/structure-inventory.ts";
import type { StructureBaseline } from "../../scripts/structure-inventory.ts";

function fixture(files: Record<string, string>, paths = Object.keys(files)) {
  const root = mkdtempSync(join(process.cwd(), ".structure-inventory-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    return collectStructure(root, paths);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const emptyBaseline = createStructureBaseline({ dirs: {}, files: {}, owner: { total: 0, outsideIdentity: 0, files: 0, byDir: {} }, channelImports: [] });
const docs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`docs/v2/example/part-${i}.md`, "# 示例\n"]));
const lines = (count: number) => "// line\n".repeat(count);

describe("结构清单", () => {
  it("仓库里的超限目录、超限文件、OWNER 引用和渠道引入只减不增", () => {
    const baseline = JSON.parse(readFileSync(new URL("../../scripts/structure-baseline.json", import.meta.url), "utf8")) as StructureBaseline;
    const { errors, decreases } = compareStructure(collectStructure(), baseline);
    for (const note of decreases) console.warn(note);
    expect(errors, errors.join("\n")).toEqual([]);
  }, 60_000);

  it("目录只数范围内直接存在的文件，文件行数排除声明和文档", () => {
    const files = {
      "src/example/a.ts": "// first\r\n// second\r\n",
      "src/example/empty.ts": "",
      "src/example/child/b.ts": "// first\n// second",
      "src/example/types.d.ts": "declare const example: string;",
      "src/example/readme.md": "# 示例",
      "web/src/components/A.vue": "<template />\n",
      "test/a.mjs": "// line\n",
      "plugins/example/a.ts": "",
      "packages/example/src/a.ts": "",
      "chrome/src/a.ts": "",
      "vscode/src/a.ts": "",
      "roles/example.md": "# 示例",
      "src/kernel/agent/roles/_common.md": "# 共同说明",
      "src/loops/chat/roles/example.md": "# 示例",
      "docs/v2/example.md": "# 示例",
      "skills/omem/references/example.md": "# 示例",
      "web/outside.ts": "",
      "scripts/outside.mjs": "",
      "src/example/omitted.ts": "",
      "src/example/folder.ts/data.txt": "",
    };
    const paths = [...Object.keys(files).filter(path => !path.endsWith("/omitted.ts")), "src/example/missing.ts", "src/example/folder.ts"];
    const inventory = fixture(files, paths);
    expect(inventory.dirs).toEqual({
      "src/example": 2, "src/example/child": 1, "web/src/components": 1, test: 1,
      "plugins/example": 1, "packages/example/src": 1, "chrome/src": 1, "vscode/src": 1,
      roles: 1, "src/kernel/agent/roles": 1, "src/loops/chat/roles": 1, "docs/v2": 1, "skills/omem/references": 1,
    });
    expect(inventory.files).toEqual({
      "src/example/a.ts": 2, "src/example/empty.ts": 0, "src/example/child/b.ts": 2, "web/src/components/A.vue": 1,
      "test/a.mjs": 1, "plugins/example/a.ts": 0, "packages/example/src/a.ts": 0, "chrome/src/a.ts": 0, "vscode/src/a.ts": 0,
    });
  });

  it("新目录正好到上限不报错，超过上限报错", () => {
    expect(compareStructure(fixture(docs(DIR_LIMIT)), emptyBaseline).errors).toEqual([]);
    expect(compareStructure(fixture(docs(DIR_LIMIT + 1)), emptyBaseline).errors).toEqual([
      "docs/v2/example 直接放了 26 个文件，上限 25：新文件放进按职责命名的子目录",
    ]);
  });

  it("基线目录增加报错，减少、降到上限或删掉都提示下调", () => {
    const baseline = createStructureBaseline(fixture(docs(DIR_LIMIT + 2)));
    expect(compareStructure(fixture(docs(DIR_LIMIT + 3)), baseline).errors).toEqual([
      expect.stringMatching(/docs\/v2\/example.*28 个文件.*基线 27/),
    ]);
    for (const count of [DIR_LIMIT + 1, DIR_LIMIT, 0]) {
      const { errors, decreases } = compareStructure(fixture(docs(count)), baseline);
      expect(errors).toEqual([]);
      expect(decreases).toEqual([expect.stringContaining(`降到 ${count} 个文件`)]);
    }
  });

  it("新文件正好到上限不报错，超过上限报错", () => {
    const scan = (count: number) => fixture({ "src/example.ts": lines(count) });
    expect(compareStructure(scan(FILE_LIMIT), emptyBaseline).errors).toEqual([]);
    expect(compareStructure(scan(FILE_LIMIT + 1), emptyBaseline).errors).toEqual([
      "src/example.ts 有 801 行，上限 800：拆开，或把新内容放到单独的文件",
    ]);
  });

  it("基线文件变长报错，变短提示下调", () => {
    const scan = (count: number) => fixture({ "src/example.ts": lines(count) });
    const baseline = createStructureBaseline(scan(FILE_LIMIT + 1));
    expect(compareStructure(scan(FILE_LIMIT + 2), baseline).errors).toEqual([
      expect.stringMatching(/src\/example\.ts.*802 行.*基线 801/),
    ]);
    expect(compareStructure(scan(FILE_LIMIT), baseline)).toEqual({
      errors: [], decreases: [expect.stringMatching(/src\/example\.ts.*降到 800 行/)],
    });
  });

  it("OWNER 只数使用处，跳过导入、注释、字符串、别的名字和允许文件", () => {
    const inventory = fixture({
      "src/core/users.ts": "export const OWNER = 'example'; OWNER;",
      "src/example/child/ref.ts": 'import { OWNER } from "../../core/users.ts";\nOWNER; // OWNER\nconst OWNER_ID = "OWNER";',
      "src/example/no-ref.ts": '/* OWNER */ "OWNER";',
      "src/root.ts": "OWNER;",
      "test/example.ts": "OWNER;",
    });
    expect(inventory.owner).toEqual({ total: 2, outsideIdentity: 2, files: 2, byDir: { src: 1, "src/example": 1 } });
  });

  it("身份模块内减少的 OWNER 引用不能抵消外面新增的引用", () => {
    const inside = fixture({ "src/kernel/identity/login/a.ts": "OWNER; OWNER;" });
    const moved = fixture({ "src/kernel/identity/a.ts": "OWNER;", "src/kernel/identity-copy/b.ts": "OWNER;" });
    expect(inside.owner.outsideIdentity).toBe(0);
    expect(compareStructure(moved, createStructureBaseline(inside)).errors).toEqual([expect.stringContaining("之外的 OWNER")]);
    expect(compareStructure(inside, createStructureBaseline(moved)).decreases).toEqual([expect.stringContaining("降到 0 次")]);
  });

  it("OWNER 总数增加报错、减少提示下调，文件数变化不影响比较", () => {
    const baseline = createStructureBaseline(fixture({ "src/example.ts": "OWNER; OWNER;" }));
    const increased = fixture({ "src/example.ts": "OWNER; OWNER; OWNER;" });
    expect(compareStructure(increased, baseline).errors).toEqual([
      expect.stringMatching(/基线 2 次增到 3 次.*新代码不要再写死本人.*restructure\.md 第 6 节/),
    ]);
    expect(compareStructure(fixture({ "src/example.ts": "OWNER;" }), baseline)).toEqual({
      errors: [], decreases: [expect.stringContaining("降到 1 次")],
    });
    expect(compareStructure(fixture({ "src/example.ts": "OWNER;", "src/other.ts": "OWNER;" }), baseline)).toEqual({ errors: [], decreases: [] });
  });

  it("渠道引入按解析后的相对路径识别，包含类型导入、再导出和动态导入", () => {
    const inventory = fixture({
      "src/agents/plain.ts": 'import "../channels/lark-x.ts"; import "../channels/lark-y.ts";',
      "src/agents/type.ts": 'import type { Client } from "../channels/lark-types.ts";',
      "src/agents/reexport.ts": 'export * from "../channels/old/../telegram-x.ts";',
      "src/agents/dynamic.ts": 'void import(`../channels/onebot-x.ts`);',
      "src/channels/internal.ts": 'import "./lark-x.ts";',
      "src/agents/common.ts": 'import "../channels/common.ts";',
      "src/agents/unrelated.ts": 'import "../elsewhere/channels/lark-x.ts"; import "channels/lark-x.ts";',
      "src/agents/not-channel.ts": 'import "../channels/../elsewhere/lark-x.ts"; import "../channels/lark/common.ts";',
    });
    expect(inventory.channelImports).toEqual(["src/agents/dynamic.ts", "src/agents/plain.ts", "src/agents/reexport.ts", "src/agents/type.ts"]);
    const { errors } = compareStructure(inventory, emptyBaseline);
    expect(errors).toEqual(inventory.channelImports.map(file => expect.stringContaining(`${file} 新增渠道引入`)));
    expect(errors.every(error => error.includes("渠道之外不要直接引入某一家渠道的实现"))).toBe(true);
  });

  it("移除基线里的渠道引入会提示下调", () => {
    const baseline = createStructureBaseline(fixture({ "src/example.ts": 'import "./channels/lark-x.ts";' }));
    expect(compareStructure(fixture({ "src/example.ts": 'import "./channels/common.ts";' }), baseline)).toEqual({
      errors: [], decreases: [expect.stringContaining("src/example.ts 已移除渠道引入")],
    });
  });

  it("生成基线时只保留超限项和总数，路径稳定排序", () => {
    const baseline = createStructureBaseline({
      dirs: { "src/z": 26, "src/ok": 25, "src/a": 27 },
      files: { "src/z.ts": 801, "src/ok.ts": 800, "src/a.ts": 802 },
      owner: { total: 3, outsideIdentity: 3, files: 2, byDir: { src: 3 } },
      channelImports: ["src/z.ts", "src/a.ts"],
    });
    expect(baseline).toEqual({
      dirLimit: 25, fileLimit: 800,
      dirs: { "src/a": 27, "src/z": 26 }, files: { "src/a.ts": 802, "src/z.ts": 801 },
      owner: { total: 3, outsideIdentity: 3, files: 2 }, channelImports: ["src/a.ts", "src/z.ts"],
    });
    expect(Object.keys(baseline.dirs)).toEqual(["src/a", "src/z"]);
    expect(Object.keys(baseline.files)).toEqual(["src/a.ts", "src/z.ts"]);
  });
});
