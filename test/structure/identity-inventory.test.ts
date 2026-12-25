import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { collectIdentities, markdown } from "../../scripts/restructure/identity-inventory.ts";
import { applyReviews, frozenSites, ownerSites } from "../../scripts/restructure/identity-reviews.ts";
import { scanImplicit, sqlFindings } from "../../scripts/restructure/implicit-identity.ts";
import { summarize } from "../../scripts/owner-inventory.ts";
import { checkRunIdentities, runGuard } from "../../scripts/restructure/run-identity-guard.ts";

const file = "src/sample.ts";
const parse = (code: string) => ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
const scan = (code: string) => scanImplicit(parse(code), file);
const sites = (code: string, path = file) => ownerSites(parse(code), path);
const rule = (site: ReturnType<typeof sites>[number], reason = "由资源主人决定") => ({
  file: site.entry.file, line: site.entry.line, column: site.entry.column, reason,
  category: "gate" as const, gateKind: "decision" as const,
});

describe("第 0 期人工复核", () => {
  const code = "function read(u) { return u !== OWNER; }";

  it("函数换文件、改缩进、加注释后仍能找到原判断，同一位置出现新逻辑不沿用", () => {
    const old = sites(code);
    const now = [...sites(code.replace("!==", "===")), ...sites("\nfunction read(u){ return u!== /* 注 */ OWNER }", "src/kernel/example.ts")];
    const reviews = applyReviews(old, now, [rule(old[0])]);
    expect(reviews).toEqual([{ status: "moved", before: { file, line: 1, column: old[0].entry.column },
      after: { file: "src/kernel/example.ts", line: 2, column: now[1].entry.column } }]);
    expect(now[0].entry.gateKind).toBeUndefined();
    expect(now[1].entry).toMatchObject({ category: "gate", gateKind: "decision", reason: "人工复核：由资源主人决定" });
  });

  it("搬迁后按动态导入的实际路径复核，目标或普通字符串改变时不沿用", () => {
    const code = 'async function read(u) { if (u !== OWNER) { await import("../agents/check.ts"); note("../agents/check.ts"); } }';
    const before = sites(code, "src/feature/view.ts");
    const moved = (text: string) => sites(text, "src/loops/feature/http/view.ts");
    const same = code.replace('import("../', 'import("../../../');
    const review = (text: string) => applyReviews(before, moved(text), [rule(before[0])])[0].status;
    expect(review(same)).toBe("moved");
    expect(review(code)).toBe("missing");
    expect(review(same.replace("../../../agents/", "../../../other/"))).toBe("missing");
    expect(review(same.replace('note("../', 'note("../../../'))).toBe("missing");
  });

  it("换了函数或条件就报缺失，出现多份副本时不能猜哪一份应继承", () => {
    const old = sites(code);
    for (const changed of [code.replace("read", "remove"), code.replace("!==", "===")]) {
      expect(applyReviews(old, sites(changed), [rule(old[0])])[0].status).toBe("missing");
    }
    const now = [...sites(code), ...sites(code, "src/other.ts")];
    expect(applyReviews(old, now, [rule(old[0])])[0]).toMatchObject({ status: "ambiguous", candidates: [{ file }, { file: "src/other.ts" }] });
    expect(now.every(e => !e.entry.gateKind)).toBe(true);
  });

  it("相同语句在两份文件中分别复核，拆分后旧路径无法区分时留给人看", () => {
    const old = [...sites(code), ...sites(code, "src/other.ts")];
    const rules = [rule(old[0]), { ...rule(old[1]), gateKind: "admin" as const }];
    const now = [...sites("\n" + code), ...sites(code, "src/other.ts")];
    expect(applyReviews(old, now, rules).map(r => r.status)).toEqual(["moved", "unchanged"]);
    expect(now.map(s => s.entry.gateKind)).toEqual(["decision", "admin"]);
    const moved = [...sites(code, "src/new.ts"), ...sites(code, "src/newer.ts")];
    expect(applyReviews(old, moved, rules).map(r => r.status)).toEqual(["ambiguous", "ambiguous"]);
  });

  it("一句里的多个位置各自匹配，默认值、类型和导入保持原分类", () => {
    const text = "import { OWNER } from './users.ts'; type U = typeof OWNER; function a(u = OWNER) { send(OWNER, OWNER); }";
    const old = sites(text), current = sites("\n\n" + text);
    const result = applyReviews(old, current, old.map((s, i) => rule(s, String(i))));
    expect(result.map(r => r.status)).toEqual(["protected", "protected", "protected", "moved", "moved"]);
    expect(current.map(s => s.entry.category)).toEqual(["other", "other", "default", "gate", "gate"]);
    expect(current.slice(3).map(s => s.entry.reason)).toEqual(["人工复核：3", "人工复核：4"]);
  });

  it("第三期按原快照匹配，改掉判断后不能按相同行号套用旧结论", () => {
    const root = mkdtempSync(join(tmpdir(), "omem-subjects-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
    try {
      git("init", "-q");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, file), code);
      git("add", "--", file);
      const snapshot = git("write-tree"), rules = [rule(sites(code)[0])];
      const changed = code.replace("!==", "===");
      writeFileSync(join(root, file), changed);
      const before = frozenSites(root, snapshot, rules);
      const after = sites(changed);
      expect(applyReviews(before, after, rules)).toMatchObject([{ status: "missing" }]);
      expect(after[0].entry.gateKind).toBeUndefined();
      const current = sites(code, "src/kernel/identity/reader.ts");
      const subjects = { snapshot, reviews: applyReviews(before, current, rules) };
      const inventory = summarize(current.map(s => s.entry), 1);
      expect(inventory.gates).toMatchObject({ decision: 1, pending: 0 });
      const report = markdown({ files: 1, runs: [], findings: [], reviewed: { snapshot, reviews: [], subjects, inventory } });
      expect(report).toContain("## 第 3 期人工复核");
      expect(report).toContain("共 1 处。原位 0，换位置 1");
      expect(report).toContain("1 处决定权、0 处待复核");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("不能丢失原复核位置，也不能重复使用同一条复核", () => {
    const old = sites(code), r = rule(old[0]);
    expect(() => applyReviews(old, sites(code), [{ ...r, line: 3 }])).toThrow("不一致");
    expect(() => applyReviews(old, sites(code), [r, r])).toThrow("重复复核");
    const twice = sites("function check(u) { send(OWNER); send(OWNER); }");
    const moved = sites("\nfunction check(u) { send(OWNER); send(OWNER); }");
    const result = applyReviews(twice, moved, twice.map(s => rule(s)));
    expect(result.map(r => r.before.column)).toEqual(twice.map(s => s.entry.column));
  });
});

describe("创建运行时的调用者", () => {
  it.each([
    ["{input:{userId, parentId}}", "missing"],
    ["{userId: undefined, parentId: null}", "missing"],
    ["{userId: null, parentId: previous.id}", "parent"],
    ["{parentId}", "parent"],
    ["{...(enabled ? {trigger} : {}), parentId}", "parent"],
    ["{userId: OWNER, ...(enabled ? {notBefore} : {})}", "user"],
    ["{userId: undefined, ...input}", "dynamic"],
    ["{...input, userId}", "user"],
    ["{...{userId}, kind:'ask'}", "user"],
    ['{["userId"]: person} as const', "user"],
    ["{[key]: value}", "dynamic"],
    ["{...(user ? {userId:user} : {}), kind:'ask'}", "dynamic"],
    ["request", "dynamic"],
  ])("%s → %s", (value, source) => {
    expect(scan(`createRun(app, ${value});`).runs[0].source).toBe(source);
  });

  it("保留运行种类、用户、父运行和空间的表达式", () => {
    const r = scan('createRun(app, {kind:"agent", userId: x ?? OWNER, parentId: r.id, spaceId: t.space});');
    expect(r.runs).toEqual([{ file, line: 1, column: 1, source: "user", kind: "agent", userId: "x ?? OWNER", userIssue: "owner", parentId: "r.id", spaceId: "t.space" }]);
  });
});

describe("运行归属只减不增", () => {
  it.each(["OWNER", "host", "u.OWNER", "u['OWNER']", "'owner' as const", "id ?? OWNER", "id || 'owner'", "ok ? id : host"])(
    "拒绝直接或回退到本人 %s", value => {
      const calls = scan(`import {OWNER as host} from "./users.ts"; createRun(a, {userId: ${value}})`).runs;
      expect(runGuard(calls, {}).errors).toEqual([expect.stringContaining("回退到本人")]);
    });

  it("拒绝分支里返回空用户，允许比较账号和读取资源的主人", () => {
    const check = (value: string) => runGuard(scan(`createRun(app, {userId: ${value}})`).runs, {}).errors;
    for (const value of ["id ?? null", "ok ? undefined : id", "ok ? id : void 0", "''"]) expect(check(value)).toHaveLength(1);
    expect(check("id === OWNER ? account.userId : id")).toEqual([]);
    expect(check("userId ?? runUser(app, parentId)")).toEqual([]);
  });

  it("移动和改引入仍可认出原调用，另一个函数不能占用已修复的名额", () => {
    const original = scan('function enqueue(){createRun(app,{kind:"ask"})}').runs;
    const baseline = runGuard(original, {}).counts;
    const moved = scanImplicit(parse('import * as jobs from "./runs.ts";\nfunction enqueue() { jobs.createRun(app, { kind: "ask" }); }'), "src/kernel/agent/queue.ts").runs;
    expect(moved[0]?.caller).toBe("enqueue");
    expect(runGuard(moved, baseline).errors).toEqual([]);
    const changed = scan('function enqueue(){createRun(app,{kind:"ask",userId})} function resume(){createRun(app,{kind:"ask"})}').runs;
    expect(runGuard(changed, baseline).errors).toEqual([expect.stringContaining("resume")]);
    expect(runGuard([...original, ...original], baseline).errors).toHaveLength(1);
    expect(runGuard([{ ...original[0], kind: "wake" }], baseline).errors).toHaveLength(1);
  });

  it("只给父运行、没有用户和参数不明分别检查，处理器换了也要复核", () => {
    const handler = (kind: string, params: string) => scan(`registerHandler("${kind}", async ctx => createRun(ctx.app, {kind: "ask", ${params}}))`).runs;
    const old = handler("wake", "parentId: ctx.run.id");
    const baseline = runGuard(old, {}).counts;
    expect(runGuard(handler("wake", "userId: null"), baseline).errors).toHaveLength(1);
    expect(runGuard(handler("wake", "...payload"), baseline).errors).toHaveLength(1);
    expect(runGuard(handler("other", "parentId: ctx.run.id"), baseline).errors).toHaveLength(1);
    expect(runGuard(handler("wake", "...payload, userId"), baseline)).toEqual({ counts: {}, errors: [] });
  });

  it("函数要写明用户，能认出别名、解构和对象参数的缺省值", () => {
    const source = parse(`
      import { OWNER as host } from "./users.ts";
      function run(userId: string = host) {}
      const choose = ({ account: { userId: who = "owner" } }) => who;
      function notify(options = { userId: users.OWNER }) {}
      function existing(user = flag ? undefined : ("owner" as const)) {}
      function show(viewer = host) {}
      function routes(who = () => host) {}
      function mode(role = "owner", userId = runUser(app, id)) {}
      const { userId = OWNER } = legacy;
    `);
    const defaults = (path: string, type: "kernel-default" | "parameter-default") => scanImplicit(source, path).findings.filter(f => f.type === type).map(f => f.line);
    for (const path of ["src/kernel/agent/run.ts", "src/core/users.ts"]) {
      expect(defaults(path, "kernel-default")).toEqual([3, 4, 5, 6, 7, 8]);
    }
    for (const path of ["src/loops/chat/session.ts", "src/context/items/list.ts", "src/adapters/remote/profiles.ts"]) {
      expect(defaults(path, "parameter-default")).toEqual([3, 4, 5, 6, 7, 8]);
    }
  });

  it("工具调用和消息发送人不能回退到本人，比较账号和旧记录兼容不受影响", () => {
    const source = parse(`
      import { OWNER as host } from "./users.ts";
      const caller = ctx.userId ?? host;
      const user = gate.ctx.userId || "owner";
      const login = ctx.larkUserId ?? ctx.userId ?? OWNER;
      const ok = ctx.userId !== OWNER;
      const old = record.userId ?? OWNER;
      const home = ctx.commandHomeUser ?? OWNER;
      const sender = inb.userId ?? host;
    `);
    const defaults = scanImplicit(source, file).findings.filter(f => f.type === "caller-default");
    expect(defaults.map(f => f.line)).toEqual([3, 4, 5, 9]);
  });

  it("src 下创建运行和工具调用要给用户，函数的用户参数不能缺省为本人", () => {
    expect(checkRunIdentities(process.cwd()).errors).toEqual([]);
  }, 60_000);
});

describe("隐式身份线索", () => {
  it("SQL 中区分值和注释、转义引号及列名，保留模板后的条件", () => {
    const sql = "select \"owner\", 'role ''owner''', 'owner' from t /*'personal'*/ where role='owner' -- 'owner'";
    expect(sqlFindings(sql).map(v => v.value)).toEqual(["owner", "owner"]);
    const r = scan("const migrations = [\"alter table t add user_id text default 'owner'\"]; " +
      "const query = `select ${fields} from t where kind='personal' and u='owner'`; " +
      "// 'owner'\nconst label = \"显示 'owner'\";");
    expect(r.findings.map(f => [f.type, f.migration])).toEqual([["sql-owner", true], ["sql-personal", false], ["sql-owner", false]]);
  });

  it("内核基线、批量和单版迁移都算历史 SQL，同名业务文件照常复核", () => {
    const sql = parse("export const v1To25 = [\"alter table t add user_id text default 'owner'\"];");
    for (const file of ["src/kernel/db/baseline.sql", "src/kernel/db/migrations/0001-0025.ts", "src/kernel/db/migrations/0282.ts", "src/kernel/db/migrations/0322-0346/0322.ts"])
      expect(scanImplicit(sql, file).findings).toMatchObject([{ type: "sql-owner", migration: true }]);
    for (const file of ["src/context/wiki/baseline.sql", "src/context/wiki/0001-0025.ts", "src/kernel/db/migrations/check.ts"])
      expect(scanImplicit(sql, file).findings).toMatchObject([{ type: "sql-owner", migration: false }]);
  });

  it("多行 SQL 的每个值都能回到源码行，模板插值和 Windows 换行不改变位置", () => {
    const r = scan("const s = `select ${columns} from t\r\nwhere u = 'owner'\r\nand creator='owner' and space='personal'`;");
    expect(r.findings.map(f => [f.line, f.column])).toEqual([[2, 11], [3, 13], [3, 31]]);
    const escaped = scan("const s = 'select \\'owner\\' as u';");
    expect(escaped.findings[0]).toMatchObject({ column: 11, type: "sql-owner" });
  });

  it("区分个人空间的值、种类和类型，缺省本人和指定用户分开计", () => {
    const r = scan('type Space = "personal"; const s = {kind:"personal",spaceId:"personal",userId:"owner"}; ' +
      'if (s.kind !== "personal") call(s.user ?? "owner"); function f(user = "owner") {}');
    expect(r.findings.map(f => f.type)).toEqual(["personal-type", "personal-kind", "personal", "owner-user", "personal-kind", "owner-default", "parameter-default", "owner-default"]);
    expect(scan('const x = u ?? ("owner" as const); if ("personal" === (s?.kind)) f();').findings.map(f => f.type))
      .toEqual(["owner-default", "personal-kind"]);
  });

  it("只扫 src。跟随重命名导入，区分局部同名函数、方法和传入的回调", () => {
    const root = mkdtempSync(join(tmpdir(), "omem-identities-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "ignore.ts"), "createRun(app, {});");
      writeFileSync(join(root, "src", "a.ts"), "export function isOwner(){} export function createRun(){}");
      writeFileSync(join(root, "src", "b.ts"), [
        'import {isOwner as check, createRun as enqueue} from "./a.ts";',
        "check(); function local(check) { check(); }",
        "const ownerOnly = () => true; ownerOnly(); register(x,ownerOnly);",
        "provider.isOwner?.(); function schedule() { enqueue(app, {kind:'ask', userId: member}); }",
        "// ownerOnly(); const name = 'personal';",
      ].join("\n"));
      const r = collectIdentities(root, true);
      expect(r.files).toBe(2);
      expect(r.runs).toHaveLength(1);
      expect(r.runs[0]).toMatchObject({ caller: "schedule", kind: "ask", source: "user" });
      expect(r.findings.map(f => f.type)).toEqual(["isOwner", "ownerOnly", "callback", "isOwner"]);
      expect(r.findings[0].definition?.file).toBe("src/a.ts");
      expect(r.findings[1].definition?.file).toBe("src/b.ts");
      expect(JSON.stringify(r)).not.toContain(root.replaceAll("\\", "/"));
      expect(markdown(r)).toContain("| 有用户字段 | 1 |");
      expect(markdown(r)).toContain("| isOwner 调用 | src/a.ts:1:17 | 1 |");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
