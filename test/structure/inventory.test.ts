import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { beforeAll, describe, expect, it } from "vitest";
import { collectStructure, compareStructure, createStructureBaseline, renderChannelSymbols, renderReport, DIR_LIMIT, FILE_LIMIT } from "../../scripts/structure-inventory.ts";
import type { StructureBaseline, StructureInventory } from "../../scripts/structure-inventory.ts";

function withFixture<T>(files: Record<string, string>, read: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "omem-structure-inventory-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    return read(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fixture(files: Record<string, string>, paths = Object.keys(files)) {
  return withFixture(files, root => collectStructure(root, paths));
}

const emptyInventory: StructureInventory = { dirs: {}, files: {}, owner: { total: 0, outsideIdentity: 0, files: 0, byDir: {} }, channelImports: [], channelSql: [], channelConfig: [], channelUserWrites: {}, channelSymbols: {} };
const emptyBaseline = createStructureBaseline(emptyInventory);
const docs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`docs/v2/example/part-${i}.md`, "# 示例\n"]));
const lines = (count: number) => "// line\n".repeat(count);

describe("结构清单", () => {
  let repository: StructureInventory;
  beforeAll(() => { repository = collectStructure(); }, 60_000);

  it("仓库里的超限目录、超限文件、OWNER 引用和四项渠道清单只减不增", () => {
    const baseline = JSON.parse(readFileSync(new URL("../../scripts/structure-baseline.json", import.meta.url), "utf8")) as StructureBaseline;
    const { errors, decreases } = compareStructure(repository, baseline);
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
      ...emptyInventory,
      dirs: { "src/z": 26, "src/ok": 25, "src/a": 27 },
      files: { "src/z.ts": 801, "src/ok.ts": 800, "src/a.ts": 802 },
      owner: { total: 3, outsideIdentity: 3, files: 2, byDir: { src: 3 } },
      channelImports: ["src/z.ts", "src/a.ts"],
      channelSql: ["src/z.ts", "src/a.ts"], channelConfig: ["src/z.ts", "src/a.ts"],
      channelUserWrites: { "src/z.ts：+chat-create": 1, "src/a.ts：+messages-send": 2 },
    });
    expect(baseline).toEqual({
      dirLimit: 25, fileLimit: 800,
      dirs: { "src/a": 27, "src/z": 26 }, files: { "src/a.ts": 802, "src/z.ts": 801 },
      owner: { total: 3, outsideIdentity: 3, files: 2 }, channelImports: ["src/a.ts", "src/z.ts"],
      channelSql: ["src/a.ts", "src/z.ts"], channelConfig: ["src/a.ts", "src/z.ts"],
      channelUserWrites: { "src/a.ts：+messages-send": 2, "src/z.ts：+chat-create": 1 },
    });
    expect(Object.keys(baseline.dirs)).toEqual(["src/a", "src/z"]);
    expect(Object.keys(baseline.files)).toEqual(["src/a.ts", "src/z.ts"]);
    expect(Object.keys(baseline.channelUserWrites)).toEqual(["src/a.ts：+messages-send", "src/z.ts：+chat-create"]);
  });

  it("渠道 SQL 识别表名、模板和片段，跳过数据、注释及渠道内部", () => {
    const inventory = fixture({
      "src/example/a.ts": 'one(db, "select * from lark_messages"); run(db, "update lark_people set name = ?");',
      "src/example/b.ts": 'const sql = `select ${columns} from "lark_people" where id = ?`;',
      "src/example/c.ts": 'const sql = " join lark_messages m on m.id = t.id";',
      "src/example/no.ts": '// select * from lark_messages\nconst table = "lark_messages"; const sql = "select \'from lark_people\' from notes /* join lark_messages */"; const ddl = "create table lark_example (id text)";',
      "src/adapters/channels/lark/internal.ts": 'one(db, "select * from lark_messages");',
      "src/adapters/channels/telegram/internal.ts": 'one(db, "select * from lark_messages");',
      "test/example.ts": 'one(db, "select * from lark_messages");',
    });
    expect(inventory.channelSql).toEqual(["src/example/a.ts", "src/example/b.ts", "src/example/c.ts"]);
    const baseline = createStructureBaseline(inventory);
    expect(compareStructure(inventory, emptyBaseline).errors).toEqual(inventory.channelSql.map(file => expect.stringContaining(`${file} 新增渠道 SQL`)));
    expect(compareStructure(emptyInventory, baseline)).toEqual({ errors: [], decreases: inventory.channelSql.map(file => expect.stringContaining(`${file} 已移除渠道 SQL`)) });
    const replacement = fixture({ "src/example/d.ts": 'one(db, "select * from lark_messages");' });
    expect(compareStructure(replacement, baseline).errors).toEqual([expect.stringContaining("src/example/d.ts 新增渠道 SQL")]);
  });

  it("渠道配置只数访问的文件，新增报错、减少提示，注释和字符串不算", () => {
    const inventory = fixture({
      "src/example/a.ts": 'app.config.lark.enabled; app.config.lark.appId;',
      "src/example/b.ts": 'config.lark.enabled; app["config"]["lark"].enabled;',
      "src/example/no.ts": '// app.config.lark\n"app.config.lark"; app.config.telegram; other.lark;',
      "src/adapters/channels/lark/internal.ts": 'app.config.lark.enabled;',
      "src/channels/internal.ts": 'app.config.lark.enabled;',
    });
    expect(inventory.channelConfig).toEqual(["src/example/a.ts", "src/example/b.ts"]);
    const baseline = createStructureBaseline(inventory);
    expect(compareStructure(inventory, emptyBaseline).errors).toEqual(inventory.channelConfig.map(file => expect.stringContaining(`${file} 新增渠道配置读取`)));
    expect(compareStructure(emptyInventory, baseline)).toEqual({ errors: [], decreases: inventory.channelConfig.map(file => expect.stringContaining(`${file} 已移除渠道配置读取`)) });
    expect(compareStructure(fixture({ "src/example/c.ts": "app.config.lark;" }), baseline).errors).toEqual([expect.stringContaining("src/example/c.ts 新增渠道配置读取")]);
  });

  it("写命令字面量只允许在飞书适配内，新增及同文件增加报错、减少提示", () => {
    const command = 'larkCli(["im", "+messages-send", "--as", "user", "--markdown", body]);';
    const inventory = fixture({
      "src/example/a.ts": command,
      "src/example/b.ts": 'const command = "lark-cli im +chat-create --as user";',
      "src/example/c.ts": 'const action = "+messages-send"; larkCli(["im", action, "--as", "user"]);',
      "src/example/no.ts": '// +chat-create --as user\n"说明：lark-cli im +messages-send --as user"; larkCli(["im", "+messages-mget", "--as", "user"]);',
      "src/adapters/channels/lark/internal.ts": command,
      "src/adapters/channels/telegram/internal.ts": command,
    });
    expect(inventory.channelUserWrites).toEqual({ "src/adapters/channels/telegram/internal.ts：+messages-send": 1, "src/example/a.ts：+messages-send": 1, "src/example/b.ts：+chat-create": 1, "src/example/c.ts：+messages-send": 1 });
    const baseline = createStructureBaseline(inventory);
    expect(compareStructure(inventory, emptyBaseline).errors).toHaveLength(4);
    expect(compareStructure(emptyInventory, baseline)).toEqual({ errors: [], decreases: Object.keys(inventory.channelUserWrites).map(key => expect.stringContaining(`${key} 已移除 lark-cli 写命令字面量`)) });
    expect(compareStructure(fixture({ "src/example/a.ts": command.repeat(2) }), baseline).errors).toEqual([expect.stringContaining("src/example/a.ts：+messages-send 新增 lark-cli 写命令字面量（基线 1 处，现有 2 处）")]);
    expect(compareStructure(fixture({ "src/example/a.ts": 'larkCli(["im", "+chat-create", "--as", "user"]);' }), baseline).errors).toEqual([expect.stringContaining("src/example/a.ts：+chat-create 新增")]);
  });

  it("符号按目标文件合并，包含类型、别名、再导出、副作用和三种动态写法", () => {
    const inventory = fixture({
      "src/example/z.ts": 'import "../adapters/channels/lark/auth/lark.ts";',
      "src/example/a.ts": `
        import Default, { sendLark as send, type Card } from "../adapters/channels/lark/messages/lark-send.ts";
        export { sendLark as forwarded, type Card } from "../adapters/channels/lark/messages/lark-send.ts";
        export * from "../adapters/channels/lark/export.ts";
        const { buildCard: build } = await import("../adapters/channels/lark/messages/lark-send.ts");
        const m = await import("../adapters/channels/lark/messages/lark-send.ts"); m.updateLarkCard(); m["closeInteraction"]();
        function unrelated(m) { m.wrong(); }
        { const m = other; m.alsoWrong(); }
        import("../adapters/channels/lark/messages/lark-send.ts").then((m) => { m.pollLark(); });
        import("../adapters/channels/lark/direct.ts").then(({ action: renamed }) => renamed());
        (await import("../adapters/channels/lark/direct.ts")).direct();
        external(() => import("../adapters/channels/lark/unknown.ts"));
        import * as ns from "../adapters/channels/lark/namespace.ts"; ns.known();
      `,
    });
    expect(inventory.channelSymbols["src/example/a.ts"]).toEqual([
      { target: "src/adapters/channels/lark/direct.ts", symbols: ["action", "direct"], static: false, dynamic: true },
      { target: "src/adapters/channels/lark/export.ts", symbols: ["再导出 *"], static: true, dynamic: false },
      { target: "src/adapters/channels/lark/messages/lark-send.ts", symbols: ["buildCard", "closeInteraction", "default", "pollLark", "sendLark", "type Card", "updateLarkCard", "再导出 sendLark", "再导出 type Card"], static: true, dynamic: true },
      { target: "src/adapters/channels/lark/namespace.ts", symbols: ["known"], static: true, dynamic: false },
      { target: "src/adapters/channels/lark/unknown.ts", symbols: ["整个模块"], static: false, dynamic: true },
    ]);
    const output = renderChannelSymbols(inventory).split("\n");
    expect(output).toHaveLength(2);
    expect(output[0]).toMatch(/^- `src\/example\/a.ts`：/);
    expect(output[0]).toContain("`messages/lark-send.ts`（含动态）：");
    expect(output[1]).toBe("- `src/example/z.ts`：`auth/lark.ts`：副作用引入");
    expect(renderChannelSymbols(fixture({ "src/example/z.ts": 'import "../adapters/channels/lark/auth/lark.ts";', "src/example/a.ts": 'import "../adapters/channels/lark/auth/lark.ts";' }, ["src/example/z.ts", "src/example/a.ts"])).split("\n")[0]).toMatch(/src\/example\/a.ts/);
  });

  it("符号集合在设计逐文件表内只减不增，并解析 D1 点名的导入写法", () => {
    const design = readFileSync(new URL("../../docs/v2/restructure/channels.md", import.meta.url), "utf8");
    const table = design.slice(design.indexOf("#### 1.1"), design.indexOf("#### 1.2"));
    const files = [...table.matchAll(/^\| \d+ \| `([^`]+)`/gm)].map(match => `src/${match[1]}`).sort();
    expect(files).toHaveLength(64);
    // M1 moved src/app/tools/lark.ts (in the table) into the Feishu adapter. What used to reach Feishu through that
    // one file now shows up itself: the two assembly lists that load the module, the re-export of the tool identity
    // helpers, and three tool files that use its helpers. Nothing else may join; the third wave removes the last four.
    const afterLarkModule = [
      "src/app/module-list.ts", "src/app/module-code.ts", "src/app/agent-tools.ts",
      "src/app/tools/flows.ts", "src/app/tools/items.ts", "src/app/tools/notify.ts",
    ];
    expect(repository.channelImports).not.toContain("src/app/tools/lark.ts");
    expect(repository.channelImports.filter(file => !files.includes(file) && !afterLarkModule.includes(file))).toEqual([]);
    expect(Object.keys(repository.channelSymbols).sort()).toEqual(repository.channelImports);
    // These imports are fixtures: later batches may remove them from the real source tree.
    const inventory = fixture({
      "src/loops/rules/failure.ts": 'import { sendLark } from "../../adapters/channels/lark/messages/lark-send.ts";',
      "src/kernel/identity/login/login.ts": 'import "../../../adapters/channels/lark/auth/lark.ts";',
      "src/main.ts": 'import("./adapters/channels/lark/lark-personal.ts").then((m) => m.pollLark(app));',
      "src/kernel/agent/jobs.ts": 'ingest(() => import("../../adapters/channels/lark/bot/lark-guest.ts"));',
    });
    const output = renderChannelSymbols(inventory).split("\n");
    expect(output).toHaveLength(4);
    expect(output.find(line => line.startsWith("- `src/loops/rules/failure.ts`"))).toBe("- `src/loops/rules/failure.ts`：`messages/lark-send.ts`：sendLark");
    expect(output.find(line => line.startsWith("- `src/kernel/identity/login/login.ts`"))).toBe("- `src/kernel/identity/login/login.ts`：`auth/lark.ts`：副作用引入");
    expect(inventory.channelSymbols["src/main.ts"].find(entry => entry.target.endsWith("/lark-personal.ts"))?.symbols).toContain("pollLark");
    expect(inventory.channelSymbols["src/kernel/agent/jobs.ts"].find(entry => entry.target.endsWith("/lark-guest.ts"))?.symbols).toContain("整个模块");
  });

  it("报告保留原有四节，仅在后面增加三项清单和符号清单", () => {
    expect(renderReport(emptyInventory)).toBe([
      "# 结构清单", "## 超限目录（共 0 个；上限 25）\n\n无", "## 超限文件（共 0 个；上限 800 行）\n\n无",
      "## OWNER 引用（0 次，涉及 0 个文件，其中身份模块外 0 次）\n\n无", "## 渠道引入（0 个文件）\n\n无",
      "## 渠道 SQL（0 个文件）\n\n无", "## 渠道配置读取（0 个文件）\n\n无", "## lark-cli 写命令字面量（0 处）\n\n无", "## 渠道引入符号（0 个文件）\n\n无",
    ].join("\n\n"));
  });

  it("真实命令行入口新增失败、更新基线通过、移除只提示，符号每文件一行", () => {
    const script = readFileSync(new URL("../../scripts/structure-inventory.ts", import.meta.url), "utf8");
    withFixture({
      "scripts/structure-inventory.ts": script,
      "scripts/structure-baseline.json": JSON.stringify(emptyBaseline),
      "src/example/a.ts": 'import { sendLark } from "../adapters/channels/lark/messages/lark-send.ts"; app.config.lark; one(db, "select * from lark_messages"); larkCli(["im", "+messages-send", "--as", "user"]);',
    }, root => {
      // The copied script resolves its packages from the fixture: the repository's, linked in.
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "src"], { cwd: root });
      const cli = (...args: string[]) => execFileSync(process.execPath, ["scripts/structure-inventory.ts", ...args], { cwd: root, encoding: "utf8", timeout: 15_000, stdio: "pipe" });
      try {
        cli();
        expect.fail("新增渠道耦合应让 CLI 返回失败");
      } catch (error) {
        const result = error as { status: number; stdout: string; stderr: string };
        expect(result.status).toBe(1);
        expect(result.stdout).toContain("结构清单：4 条超出基线，0 条可下调基线");
        for (const label of ["新增渠道引入", "新增渠道 SQL", "新增渠道配置读取", "新增 lark-cli 写命令字面量"]) expect(result.stderr).toContain(label);
      }
      expect(cli("--channel-symbols")).toBe("- `src/example/a.ts`：`messages/lark-send.ts`：sendLark\n");
      expect(cli("--report")).toContain("## 渠道引入符号（1 个文件）\n\n- `src/example/a.ts`：`messages/lark-send.ts`：sendLark\n");
      expect(cli("--update-baseline")).toContain("已更新 scripts/structure-baseline.json");
      expect(cli()).toContain("结构清单：0 条超出基线，0 条可下调基线");
      writeFileSync(join(root, "src/example/a.ts"), "");
      expect(cli()).toContain("结构清单：0 条超出基线，4 条可下调基线");
    });
  }, 30_000);
});
