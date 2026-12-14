import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HOST_GRANTED_TOOLS, NOT_KNOWLEDGE_TOOLS, checkExclusions, collectContracts, repositoryInput, summary, whereMatches, type Consumer, type Input, type Kind,
} from "../../scripts/restructure/context-contracts.ts";
import type { ContextDeclaration } from "../../src/kernel/modules/context-types.ts";
import { clearContextRegistryForTests, registerContext, validateContextRegistry } from "../../src/kernel/modules/context-registry.ts";

const declaration = (id: string, storage: ContextDeclaration["storage"] = {}): ContextDeclaration => ({
  id, label: id, switchable: true, scopes: ["space"], storage,
  read: { search: false, injections: [] }, write: { tools: [] },
  origin: { refs: [], reader: "demo" }, version: ["latest"], maintenance: [], promotion: [],
});

describe("subsetOf 登记校验", () => {
  let restore: () => void;
  beforeEach(() => { restore = clearContextRegistryForTests(); });
  afterEach(() => restore());

  it("父种类存在时通过", () => {
    registerContext("demo", [declaration("pages", { tables: ["pages"] }), declaration("people", { subsetOf: [{ kind: "pages", tables: ["pages"], where: ["slug like 'people/%'"] }] })]);
    expect(validateContextRegistry).not.toThrow();
  });

  it("父种类不存在时报错", () => {
    registerContext("demo", [declaration("people", { subsetOf: [{ kind: "pages", tables: ["pages"] }] })]);
    expect(validateContextRegistry).toThrow(/subsetOf 指向的 pages 不存在/);
  });

  it("子类关系成环时报错", () => {
    registerContext("demo", [
      declaration("a", { subsetOf: [{ kind: "b", tables: ["shared"] }] }),
      declaration("b", { subsetOf: [{ kind: "a", tables: ["shared"] }] }),
    ]);
    expect(validateContextRegistry).toThrow(/子类关系成环/);
  });
});

const fixture = (name: string) => readFileSync(new URL(`context-contracts-fixtures/${name}`, import.meta.url), "utf8");
const kind = (id: string, tables: string[] = [], extra: Partial<Kind> = {}): Kind => ({ id, storage: { tables }, read: { tools: [] }, write: { tools: [] }, ...extra });
const consumer = (id: string, directory: string, reads: string[] = [], writes: string[] = [], roles: string[] = []): Consumer => ({
  directory, declaration: { id, roles, runs: [id], reads: reads.map(kind => ({ kind, required: false })), writes: writes.map(kind => ({ kind, required: false })) },
});
const loop = (name: string): Input => ({ kinds: [kind("memory", ["memories"])], consumers: [consumer("demo", "src/loops/demo")], roles: [],
  sources: [{ file: `src/loops/demo/${name}.ts`, text: fixture(`${name}.ts.txt`) }] });
const db = 'import { all, run } from "../../core/db.ts";';

describe("子类按 where 判定", () => {
  const data = () => {
    const input = loop("shared-table-where");
    input.kinds = [kind("pages", ["pages"]), kind("people", [], { storage: { subsetOf: [{ kind: "pages", tables: ["pages"], where: ["slug like 'people/%'", "kind = 'person'"] }] } })];
    input.consumers = [consumer("demo", "src/loops/demo", ["pages"], ["pages"])];
    return input;
  };

  it("匹配上 where（含参数值、别名前缀、in 列表）只算子类，匹配不上只算父种类并记子类没判定", () => {
    const report = collectContracts(data());
    expect(report.accesses.map(a => [a.line, a.kinds.join(",")])).toEqual([[3, "people"], [4, "people"], [5, "pages"], [6, "people"]]);
    expect(report.gaps.map(g => [g.line, g.direction, g.kind])).toEqual([[3, "read", "people"], [4, "write", "people"], [6, "read", "people"]]);
    expect(report.subsetUndetermined.map(e => [e.line, e.detail])).toEqual([[5, "demo：SQL read pages"]]);
    expect(summary(report).subsetUndetermined).toBe(1);
  });

  it("whereMatches：一项内 and 都要出现，项之间是或；like 认等值和范围下界", () => {
    expect(whereMatches("select 1 from sources where kind = 'work' and uri like 'work/数据/口径/%'", ["kind = 'work' and uri like 'work/数据/口径/%'"])).toBe(true);
    expect(whereMatches("select 1 from sources where kind = 'work'", ["kind = 'work' and uri like 'work/数据/口径/%'"])).toBe(false);
    expect(whereMatches("select 1 from sources where uri >= 'work/关注/a/'", ["uri like 'work/关注/%'"])).toBe(true);
    expect(whereMatches("select 1 from items where chat_kind = 'line'", ["kind = 'line'"])).toBe(false);
    expect(whereMatches("select 1 from items where kind like 'line%'", ["kind = 'line'"])).toBe(false);
  });

  it("whereMatches：只认最外层 where 里用 and 连着的正向条件，not、or、子查询、case、set 里的不算", () => {
    const line = ["kind = 'line'"];
    expect(whereMatches("select 1 from items i where i.status = 'open' and (i.kind = 'line' and i.done = 0)", line)).toBe(true);
    expect(whereMatches("select 1 from items where not (kind = 'line' and done = 0)", line)).toBe(false);
    expect(whereMatches("select 1 from items where not kind = 'line'", line)).toBe(false);
    expect(whereMatches("select 1 from items where status = 'open' and (kind = 'line' or phase is not null)", line)).toBe(false);
    expect(whereMatches("select 1 from items where kind = 'line' or phase is not null", line)).toBe(false);
    expect(whereMatches("select 1 from item_events where item_id in (select id from items where kind = 'line')", line)).toBe(false);
    expect(whereMatches("select case when kind = 'line' then 1 end from items", line)).toBe(false);
    expect(whereMatches("select 1 from items where (case when kind = 'line' then 0 else 1 end) = 1", line)).toBe(false);
    expect(whereMatches("select 1 from items where case when kind = 'line' then 0 else 1 end = 1", line)).toBe(false);
    expect(whereMatches("select 1 from items where (kind = 'line') = 0", line)).toBe(false);
    expect(whereMatches("select 1 from items where kind = 'line' = 0", line)).toBe(false);
    expect(whereMatches("select 1 from items where coalesce(kind = 'line', 0)", line)).toBe(false);
    expect(whereMatches("select 1 from items where (status = 'open' and kind in ('line')) order by id", line)).toBe(true);
    expect(whereMatches("select 1 from items where 0 between 0 and (kind = 'line')", line)).toBe(false);
    expect(whereMatches("select 1 from items where 0 between 0 and kind = 'line'", line)).toBe(false);
    expect(whereMatches("select 1 from items where n between 1 and 3 and kind = 'line'", line)).toBe(true);
    expect(whereMatches("select 1 from items where a = 1 or b = 2 and kind = 'line'", line)).toBe(false);
    expect(whereMatches("select 1 from items where kind = 'line' on conflict(id) do update set n = 1 where kind = 'x'", line)).toBe(false);
    expect(whereMatches("update items set kind = 'line' where id = ?", line)).toBe(false);
    expect(whereMatches("select 1 from items where kind = 'line' union all select 1 from items", line)).toBe(false);
    expect(whereMatches("select 1 from items where title = 'a or (b)' and kind = 'line'", line)).toBe(true);
  });

  it("档案建议过期的真实 SQL：not 里的 kind = 'skill' 不会让父种类 agents 消失，正向的 kind = 'share' 仍只算技能", () => {
    const input = loop("proposal-expiry");
    input.kinds = [kind("agents", ["profile_proposals"]), kind("skills", [], { storage: { subsetOf: [{ kind: "agents", tables: ["profile_proposals"], where: ["kind = 'skill'", "kind = 'share'"] }] } })];
    input.consumers = [consumer("demo", "src/loops/demo", ["agents", "skills"], ["agents", "skills"])];
    const report = collectContracts(input);
    expect(report.accesses.filter(a => a.detail.includes("profile_proposals")).map(a => [a.line, a.direction, a.kinds.join(","), !!a.undetermined])).toEqual([
      [5, "write", "agents", true], [6, "read", "skills", false], [7, "read", "agents", true],
    ]);
    expect(report.subsetUndetermined.map(e => e.line)).toEqual([5, 7]);
  });

  it.each([
    ["括号中的 case", "(case when kind = 'skill' then 0 else 1 end) = 1"],
    ["between 的上界（带括号）", "0 between 0 and (kind = 'skill')"],
    ["between 的上界（不带括号）", "0 between 0 and kind = 'skill'"],
  ])("where 里%s选的不只是技能提议：保留 agents、记子类没判定，只声明写技能时有写档案的缺口", (_, where) => {
    const input = loop("explicit-read");
    input.sources = [{ file: "src/loops/demo/expire.ts", text: `${db}\nexport function expire(db) { run(db, "update profile_proposals set status = 'expired' where ${where}"); }` }];
    input.kinds = [kind("agents", ["profile_proposals"]), kind("skills", [], { storage: { subsetOf: [{ kind: "agents", tables: ["profile_proposals"], where: ["kind = 'skill'", "kind = 'share'"] }] } })];
    input.consumers = [consumer("demo", "src/loops/demo", [], ["skills"])];
    const report = collectContracts(input);
    expect(report.accesses.map(a => [a.direction, a.kinds, !!a.undetermined])).toEqual([["write", ["agents"], true]]);
    expect(report.gaps.map(g => [g.consumer, g.direction, g.kind])).toEqual([["demo", "write", "agents"]]);
    expect(report.subsetUndetermined.map(e => e.line)).toEqual([2]);
  });
});

describe("宿主通用表", () => {
  it("任何声明的存储里出现 kv 都报错", () => {
    const input = loop("explicit-read");
    input.kinds = [kind("skills", ["skill_rows", "kv"])];
    expect(() => collectContracts(input)).toThrow(/宿主通用表 kv/);
    input.kinds = [kind("skills", [], { storage: { subsetOf: [{ kind: "skills", tables: ["kv"] }] } })];
    expect(() => collectContracts(input)).toThrow(/宿主通用表 kv/);
  });
});

describe("提供方自己的存储", () => {
  it("提供方目录读本目录种类的表不算歧义，跨种类的按消费者归属", () => {
    const input: Input = {
      kinds: [kind("memory", ["memories"], { directory: "src/context/demo" }), kind("pages", ["pages"], { directory: "src/context/wiki" })],
      consumers: [consumer("a", "src/context/demo"), consumer("b", "src/context/demo")], roles: [],
      sources: [{ file: "src/context/demo/store.ts", text: `${db}\nexport function own(db) { return all(db, "select * from memories"); }\nexport function cross(db) { return all(db, "select * from pages"); }` }],
    };
    let report = collectContracts(input);
    expect(report.providerOwn).toBe(1);
    expect(report.ambiguities.map(a => [a.line, a.detail.split("；")[0]])).toEqual([[3, "消费者归属无法确定：SQL read pages"]]);
    input.consumers[0].declaration = { ...input.consumers[0].declaration, files: ["store.ts"] };
    report = collectContracts(input);
    expect(report.ambiguities).toEqual([]);
    expect(report.gaps.map(g => [g.consumer, g.kind])).toEqual([["a", "pages"]]);
  });

  it("内核里有声明的提供方同样扫描：自有表免归属，跨种类的访问留在提供方行上、只算一次", () => {
    const input: Input = {
      kinds: [kind("asks", ["asks"], { switchable: false, directory: "src/kernel/asks" }), kind("items", ["items", "item_events"], { directory: "src/context/items" })],
      consumers: [consumer("demo", "src/loops/demo")], roles: [],
      sources: [
        { file: "src/context/items/store.ts", text: `${db}\nexport function itemsOf(db) { return all(db, "select * from items"); }` },
        { file: "src/kernel/asks/outcome.ts", text: fixture("kernel-provider.ts.txt") },
        { file: "src/loops/demo/use.ts", text: 'import { label } from "../../kernel/asks/outcome.ts";\nexport const go = db => label(db);' },
      ],
    };
    const report = collectContracts(input);
    expect(report.providerOwn).toBe(3);
    expect(report.ambiguities.map(a => [a.file, a.line, a.detail.split("；")[0]])).toEqual([
      ["src/kernel/asks/outcome.ts", 4, "消费者归属无法确定：SQL read item_events"],
      ["src/kernel/asks/outcome.ts", 4, "消费者归属无法确定：封装 read src/context/items/store.ts:itemsOf"],
    ]);
    // 调用方只算待决：事项在提供方的行上已经算过，不再传给调用方。
    expect(report.gaps.map(g => [g.consumer, g.kind, g.file, g.line])).toEqual([["demo", "asks", "src/loops/demo/use.ts", 2]]);
  });
});

describe("封装不传递", () => {
  it("调用别的提供方导出的函数只算被调用方本目录种类；它内部跨种类的读写在它自己的行上算一次", () => {
    const input: Input = {
      kinds: [kind("memory", ["memories"], { directory: "src/context/demo" }), kind("pages", ["pages"], { directory: "src/context/wiki" })],
      consumers: [consumer("demo", "src/loops/demo"), consumer("demo-store", "src/context/demo")], roles: [],
      sources: [
        { file: "src/context/wiki/pages.ts", text: `${db}\nexport function pagesOf(db) { return all(db, "select * from pages"); }` },
        { file: "src/context/demo/api.ts", text: `${db}\nimport { pagesOf } from "../wiki/pages.ts";\nexport function inspect(db) { pagesOf(db); return all(db, "select * from memories"); }` },
        { file: "src/loops/demo/use.ts", text: 'import { inspect } from "../../context/demo/api.ts";\nexport const go = db => inspect(db);' },
      ],
    };
    const report = collectContracts(input);
    expect(report.gaps.map(g => [g.consumer, g.kind, g.file, g.line, g.detail])).toEqual([
      ["demo-store", "pages", "src/context/demo/api.ts", 3, "封装 read src/context/wiki/pages.ts:pagesOf"],
      ["demo", "memory", "src/loops/demo/use.ts", 2, "封装 read src/context/demo/api.ts:inspect"],
    ]);
  });
});

describe("桶文件转出", () => {
  const deep = 'import { all } from "../../../core/db.ts";';
  const storage = { file: "src/context/demo/notes/storage.ts", text: `${deep}\nexport function recentNotes(db) { return all(db, "select * from memories"); }\nexport function notesOf(db) { return all(db, "select * from memories"); }` };
  const more = { file: "src/context/demo/notes/more.ts", text: `${deep}\nexport function oldNotes(db) { return all(db, "select * from memories"); }` };
  const barrel = { file: "src/context/demo/store.ts", text: fixture("barrel.ts.txt") };
  const tool = (name: string, call: string) => ({ file: `src/context/demo/tools/${name}.ts`, text: `import { ${call} } from "../store.ts";\nimport { def } from "../../../kernel/tools/registry.ts";\ndef({ name: "${name}", handler: ctx => ${call}(ctx.db) });` });

  it("工具 handler 经具名转出、export *、本地 export { a as b } 调到读知识表的函数，仍判成知识工具", () => {
    const report = collectContracts({ kinds: [kind("memory", ["memories"], { directory: "src/context/demo" })], consumers: [], roles: [],
      sources: [storage, more, barrel, tool("peek_recent", "recentNotes"), tool("peek_old", "oldNotes"), tool("peek_all", "allNotes")] });
    for (const name of ["peek_recent", "peek_old", "peek_all"]) expect(report.tools.find(t => t.name === name), name).toMatchObject({ knowledge: true, observed: { read: ["memory"] } });
    expect(report.unmapped).toEqual(["peek_all", "peek_old", "peek_recent"]);
  });

  it("调用别的提供方的桶文件按转出的函数算封装；目标在 loops 里却找不到函数体的进未知调用", () => {
    const report = collectContracts({
      kinds: [kind("memory", ["memories"], { directory: "src/context/demo" })], consumers: [consumer("demo", "src/loops/demo")], roles: [],
      sources: [storage, more, barrel,
        { file: "src/loops/other/state.ts", text: "export const handlers = { run() {} };\nexport const runner = handlers.run;" },
        { file: "src/loops/demo/use.ts", text: 'import { recentNotes } from "../../context/demo/store.ts";\nimport { runner } from "../other/state.ts";\nexport const go = db => { recentNotes(db); runner(); };' }],
    });
    expect(report.gaps.map(g => [g.consumer, g.kind, g.line, g.detail])).toEqual([["demo", "memory", 3, "封装 read src/context/demo/store.ts:recentNotes"]]);
    expect(report.ambiguities.map(a => [a.file, a.line, a.detail])).toEqual([["src/loops/demo/use.ts", 3, "未知调用：runner"]]);
  });
});

describe("动态 import", () => {
  it("字符串常量目标按静态 import 解析，变量目标仍是歧义", () => {
    const report = collectContracts(loop("dynamic-import-literal"));
    expect(report.gaps.map(g => [g.line, g.direction, g.kind])).toEqual([[3, "read", "memory"], [4, "write", "memory"]]);
    expect(report.ambiguities.map(a => a.line)).toEqual([5, 6]);
    expect(report.ambiguities.map(a => a.detail)).toEqual(["动态 import：target", "别名/动态绑定调用：one"]);
  });

  it("import(常量).then 回调的成员和解构按静态解析，回调不是函数的记 then 链歧义；Promise.all 解构仍是歧义", () => {
    const report = collectContracts(loop("dynamic-import-then"));
    expect(report.gaps.map(g => [g.line, g.direction, g.kind])).toEqual([[2, "read", "memory"], [3, "write", "memory"]]);
    expect(report.ambiguities.map(a => [a.line, a.detail])).toEqual([[4, '动态 import（then 链）：import("../../core/db.ts")'], [6, "别名/动态绑定调用：one"]]);
    expect(summary(report).ambiguityTypes).toEqual({ "动态 import": 1, 别名: 1 });
  });
});

describe("文件路径", () => {
  it("和知识文件无关的算不出的路径只计数，带 library 或已声明目录名的进歧义", () => {
    const input = loop("unrelated-files");
    input.kinds = [kind("skills", [], { storage: { files: ["library/_skills/**"] } })];
    const report = collectContracts(input);
    expect(report.nonKnowledgeFiles).toBe(1);
    expect(report.ambiguities.map(a => a.line)).toEqual([5, 6]);
  });
});

describe("宿主统一授出的工具", () => {
  it("清单里每个工具在 prepare.ts 里都由 tools.add 授出", () => {
    const prepare = readFileSync(new URL("../../src/kernel/agent/run/prepare.ts", import.meta.url), "utf8");
    for (const tool of Object.values(HOST_GRANTED_TOOLS).flat()) {
      const direct = prepare.includes(`tools.add("${tool}")`);
      const looped = new RegExp(`for \\(const t of \\[[^\\]]*"${tool}"[^\\]]*\\]\\) tools\\.add\\(t\\)`).test(prepare);
      expect(direct || looped, tool).toBe(true);
    }
  });

  it("映射到不可关种类不算缺口，映射到可关种类单列为宿主授出；角色自己写的照常算缺口", () => {
    const input = loop("explicit-read");
    input.sources = [];
    input.kinds = [kind("asks", [], { switchable: false, read: { tools: ["wait_answer"] } }), kind("skills", [], { read: { tools: ["read_skill"] } }), kind("memory", [], { read: { tools: ["recall"] } })];
    input.roles = [{ name: "reader", file: "roles/reader.md", tools: ["recall", "read_skill", "wait_answer"], granted: ["read_skill", "wait_answer"] }];
    input.consumers = [consumer("demo", "src/loops/demo", [], [], ["reader"])];
    const report = collectContracts(input);
    expect(report.gaps.map(g => [g.kind, g.tool])).toEqual([["memory", "recall"]]);
    expect(report.hostGranted.map(g => [g.consumer, g.direction, g.kind, g.tool])).toEqual([["demo", "read", "skills", "read_skill"]]);
  });
});

describe("知识工具判定", () => {
  const tool = (name: string, table: string) => ({ file: `src/loops/demo/${name}.ts`, text: `${db}\nimport { def } from "../../kernel/tools/registry.ts";\ndef({ name: "${name}", handler: ctx => all(ctx.db, "select * from ${table}") });` });
  const input = (): Input => ({
    kinds: [kind("sources", ["sources"], { switchable: false }), kind("memory", ["memories"])], consumers: [], roles: [],
    sources: [tool("peek_sources", "sources"), tool("peek_memory", "memories"), tool("send_note", "memories"),
      { file: "src/kernel/identity/spaces.ts", text: `${db}\nexport function spaces(db) { return all(db, "select * from memories"); }` },
      { file: "src/loops/demo/say.ts", text: 'import { spaces } from "../../kernel/identity/spaces.ts";\nimport { def } from "../../kernel/tools/registry.ts";\ndef({ name: "say_hi", handler: ctx => spaces(ctx.db) });' }],
  });

  it("只碰不可关种类的单列，穿过内核的宿主取数不算，排除表里的不算", () => {
    const report = collectContracts({ ...input(), excluded: { send_note: "只为校验收件人读记忆表（示例）" } });
    expect(report.coreOnlyTools).toEqual(["peek_sources"]);
    expect(report.excludedTools).toEqual(["send_note"]);
    expect(report.unmapped).toEqual(["peek_memory"]);
    expect(report.tools.some(t => t.name === "say_hi" && t.knowledge)).toBe(false);
  });

  it("排除表的项必须带原因，不超过 30 项", () => {
    expect(() => collectContracts({ ...input(), excluded: { send_note: " " } })).toThrow(/没写原因/);
    expect(() => checkExclusions(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`t${i}`, "示例"])))).toThrow(/超过 30 项/);
    expect(() => checkExclusions(NOT_KNOWLEDGE_TOOLS)).not.toThrow();
  });
});

describe("真实仓库的声明", () => {
  it("没有种类把 kv 列进存储；消费者的 files 都是模块目录里真实存在的源文件，同一文件只归一个消费者", async () => {
    const data = await repositoryInput();
    for (const k of data.kinds) expect([...k.storage.tables ?? [], ...(k.storage.subsetOf ?? []).flatMap(s => s.tables)], k.id).not.toContain("kv");
    const files = new Set(data.sources.map(s => s.file)), owners = new Map<string, string>();
    for (const { directory, declaration } of data.consumers) for (const file of declaration.files ?? []) {
      const path = `${directory}/${file}`;
      expect(files.has(path), `${declaration.id}：${path}`).toBe(true);
      expect(owners.get(path), path).toBeUndefined();
      owners.set(path, declaration.id);
    }
  }, 120_000);
});
