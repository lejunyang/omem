import { beforeEach, afterEach, expect, it } from "vitest";
import "../../../src/main.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { createSpace, relateSpaces, unrelateSpaces } from "../../../src/core/spaces.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { readObjects } from "../../../src/kernel/modules/context-reads.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { directLines, directMatcher, directReceipt, recordDirectLines } from "../../../src/context/sources/intake/direct-lines.ts";
import { moveWorkFile, workBase, writeWorkFile } from "../../../src/context/sources/work.ts";
import { insertEntry, markRevoked } from "../../../src/context/sources/shared/entries.ts";
import { citations, coverage } from "../../../src/context/metrics/definition/quality.ts";
import { definitionFields } from "../../../src/context/metrics/fields.ts";
import { evidenceState, type CheckedDefinition } from "../../../src/context/metrics/definition/review.ts";
import { readDefinitionBody } from "../../../src/context/wiki/records/definitions.ts";
import { enableDefinitions, testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const spaceId = "team";
const path = "数据/口径/示例系统/订单.md";
const original = "选申请日\n支付单号去重\n按到账日取数";
const proof = async (text = original, space = spaceId, uri = "说明") =>
  (await upsertSource(app, { spaceId: space, kind: "note", uri, title: "报表说明", text })).id;
const header = ["# 订单", "- 种类：表", "- 完整表名：sales.orders", "- 最近确认：2026-12-01"];
const body = (ref: string) => [...header, "## 问法", "- 今天到账几笔？", "## 字段和取值",
  "| 字段 | 含义 | 用途 | 问法 | 筛选和去重 | 不适用 | 依据 |", "|---|---|---|---|---|---|---|",
  `| paid_at | 到账日 | 核对入账 | 哪天到账？ | 支付单去重 | 申请量 | [说明](src:${ref}#L2-L3) |`].join("\n");
const write = async (text: string, readers = ["owner"]) =>
  writeWorkFile(app, { spaceId, path, text, readers, base: await workBase(app, spaceId, path) });
const select = async (id: string, readers = ["owner"], revision?: string) =>
  (await readObjects({ app, readers, spaces: [spaceId], via: { tool: "read_source" } },
    [{ kind: "definitions", where: { ref: "src:" + id }, fields: ["usage", "meaning", "warning"], revision }]))[0];
beforeEach(async () => {
  app = await testApp();
  for (const id of ["team", "other"]) await createSpace(app, { id, name: "空间 " + id });
  await enableDefinitions(app, spaceId);
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, spaceId, "lin", "reader");
});
afterEach(() => app.db.close());

it("旧格式允许保存。写入回执列缺项，缺少用途和行段时不把说明、示例或空表头算进去", async () => {
  const text = [...header, "## 是什么", "用来核对到账。", "## 用途", "待确认", "## 依据", "~~~", "src:missing#L2", "~~~"].join("\n");
  const ctx: ToolContext = { app, spaceId, spaces: [spaceId], userId: "owner", runId: null, actor: "agent", tools: null };
  const result = await callTool(ctx, "write_file", { space: spaceId, path, content: text });
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toMatch(/已新建Wiki 数据口径.*\nWiki 数据口径修订 w\w+\n口径写法建议/);
  expect(result.text).toContain("适用场景");
  expect(coverage(path, text)).toMatchObject({ gaps: ["usage", "question", "anchor"], rows: 0, mapped: 0 });
  expect(coverage(path, text + "\n## 问法\n- 哪笔已到账？ src:report#L2")).toMatchObject({ anchored: 0, gaps: ["usage", "anchor"] });
  expect(await workBase(app, spaceId, path)).toBeTruthy();
  const raw = body(await proof());
  expect(coverage(path, raw)).toMatchObject({ fields: 1, uses: 1, questions: 2, mapped: 1, anchored: 1, gaps: [] });
  expect(coverage(path, raw.replace("哪天到账？", "待确认")).gaps).toContain("row");
  const saved = await write(raw);
  expect((await getSource(app, saved.id)).meta.definition).toMatchObject({ template: 1, discoveryOnly: false, proofs: [{ ref: expect.any(String), hash: expect.any(String) }] });
});

it("只补问法或别名不刷新最近确认，也不因补写而把变过的原文当新依据", async () => {
  const text = body(await proof()), first = await write(text);
  const later = text.replace("12-01", "12-09");
  for (const question of [later.replace("几笔", "多少笔"), later.replace("哪天到账", "何时入账"), later.replace("## 问法", "- 别名：支付记录\n## 问法")]) {
    await expect(write(question)).rejects.toThrow("保留原来的最近确认");
    expect(await sourceText(app, first.id)).toBe(text);
  }
  await proof(original.replace("到账日", "申请日"));
  const changed = await write(text.replace("几笔", "多少笔"));
  const s = await getSource(app, first.id);
  expect(s.meta.definition as CheckedDefinition).toMatchObject({ base: first.revision, fields: ["question"], discoveryOnly: true });
  expect(changed.revision).not.toEqual(first.revision);
  expect((await select(first.id)).records[0]).toMatchObject({ partial: true, values: [] });
  const fixed = await write(later.replaceAll("到账日", "申请日").replace("核对入账", "统计申请"));
  expect((await select(fixed.id)).records[0].values).toContainEqual(expect.objectContaining({ field: "usage", value: "统计申请" }));
});

it("自定义标题下和导语中的原文引用按真实行号核对，不把示例和待核子节当作有效依据", async () => {
  const id = await proof(), another = await proof(original, spaceId, "版本说明");
  const other = ["## 与其他报表的区别", "首日各算一笔。[对比](src:" + another + "#L2)",
    "示例 `src:no#L3` <!-- src:comment -->", "> src:quoted", "~~~sql", "src:inside", "~~~",
    "## 待确认（按日）", "### 字段", "wrong: 还没有定义 src:pending#L7", "## 版本对照", "src:" + id + "#L3"];
  const text = [body(id), ...other].join("\n");
  expect(citations(text).map(c => [c.line, c.id])).toEqual([[10, id], [12, another], [22, id]]);
  expect(citations("导语 src:ref#L1\n## 适用场景\n本周到账")).toHaveLength(1);
  expect(coverage(path, "# 统计\n## 自定小节\n[依据](src:doc#L1)")).toMatchObject({ anchored: 1, fields: 0, uses: 0 });
  expect(definitionFields(id, path, text, true).some(v => v.key === "wrong")).toBe(false);
  await expect(write(text.replace(another, "missing"))).rejects.toThrow("第 12 行");
  const saved = await write(text);
  const source = await getSource(app, saved.id);
  expect(await evidenceState(app, source, text, ["owner"])).toMatchObject({ verified: 3, total: 3 });
  await proof("结算口径有变化", spaceId, "版本说明");
  expect((await evidenceState(app, source, text, ["owner"])).invalid).toEqual(new Set([12]));
  expect(JSON.stringify(await select(saved.id))).toContain("核对入账");
  await expect(write(text.replace("各算一笔", "合算一笔"))).rejects.toThrow("第 12 行");
});

it("新引用越界、倒序、已删、空间未关联、自指或者联合读者无权均拒绝，报错保持一致且不透露原件", async () => {
  const id = await proof(), other = await proof(original, "other");
  await setVisibility(app, id, "restricted", []);
  for (const text of [body(id), body(other), body("gone"), body(id).replace("#L2-L3", "#L9"), body(id).replace("#L2-L3", "#L3-L1")]) {
    await expect(write(text, ["owner", "lin"])).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^第 10 行的口径依据无法核实/) });
  }
  expect(await workBase(app, spaceId, path)).toBeNull();
  await setVisibility(app, id, "space");
  await expect(write(body(id).replace("#L2-L3", "#L9"))).rejects.toThrow("第 10 行");
  const first = await write(body(id), ["owner", "lin"]);
  await expect(write(body(first.id))).rejects.toThrow("依据");
  expect(await workBase(app, spaceId, path)).toBe(first.revision);
  await setVisibility(app, id, "restricted", []);
  expect((await select(first.id, ["owner", "lin"])).records[0].values).toEqual([]);
  expect((await select(first.id)).records[0].values.length).toBeGreaterThan(0);
});

it("关联团队的共同原件可按路径或旧编号引用。写时核对全体，读时复查范围、联合用户和当前关联", async () => {
  const id = await proof(original, "other");
  const text = body(id);
  const href = "omem://spaces/other/sources/笔记/报表说明.md";
  const readable = text.replace("src:" + id, href);
  await relateSpaces(app, "team", "other", { origin: "owner" });
  // 作者本身有权，但目标团队还有一人不能打开原件。
  await expect(write(text)).rejects.toThrow("口径依据无法核实");
  await expect(write(readable)).rejects.toMatchObject({ status: 400 });
  await addMember(app, "other", "lin", "reader");
  const spaces = ["team", "other"];
  const ctx: ToolContext = { app, spaceId, spaces, userId: "owner", runId: null, actor: "agent", tools: null };
  for (const content of [readable, text]) {
    const r = await callTool({ ...ctx, sourceSpaces: ["team"] }, "write_file", { path, content });
    expect(r.isError).toBe(true);
  }
  expect(await workBase(app, spaceId, path)).toBeNull();
  const saved = await write(readable);
  const source = await getSource(app, saved.id);
  expect(await sourceText(app, saved.id)).toBe(text);
  expect((await readDefinitionBody(app, source)).body).toBe(readable);
  expect((await select(saved.id)).records[0].values).toEqual([]);
  const read = (readers: string[]) => evidenceState(app, source, text, readers, spaces);
  expect(await read(["owner", "lin"])).toMatchObject({ verified: 1, total: 1 });
  const pick = { source: "table:sales.orders", pick: { fields: ["usage"] } };
  expect((await callTool(ctx, "read_source", pick)).text).toContain("核对入账");
  expect((await callTool(ctx, "read_source", { ...pick, space: "team" })).text).not.toContain("核对入账");
  expect((await callTool(ctx, "read_source", { ...pick, source: "omem://spaces/team/definitions/示例系统/订单.md" })).text).toContain("核对入账");
  await removeMember(app, "other", "lin");
  expect((await read(["owner", "lin"])).invalid).toEqual(new Set([10]));
  expect((await read(["owner"])).verified).toBe(1);
  await expect(write(text.replace("核对入账", "查到账"))).rejects.toThrow("口径依据无法核实");
  await expect(write(text + "\n| posted_at | 入账 | 对账 | 哪天入账？ | 去重 | 申请量 | src:" + id + "#L2-L3 |"))
    .rejects.toThrow("第 11 行的口径依据无法核实");
  await addMember(app, "other", "lin", "reader");
  await setVisibility(app, id, "restricted", ["lin"]);
  expect((await read(["owner"])).invalid.size).toBe(1);
  await setVisibility(app, id, "space");
  expect((await read(["owner", "lin"])).verified).toBe(1);
  await unrelateSpaces(app, "team", "other", "owner");
  expect((await read(["owner"])).invalid.size).toBe(1);
  expect((await callTool(ctx, "read_source", pick)).text).not.toContain("核对入账");
});

it("换归属时重新核对目标团队和本次材料授权，未通过则保留原稿", async () => {
  const id = await proof();
  const saved = await write(body(id));
  await enableDefinitions(app, "other");
  const move = (evidenceSpaces: string[]) => moveWorkFile(app, saved.id, "other", "调整归属", "manual", undefined,
    { readers: ["owner"], evidenceSpaces });
  await expect(move(["team", "other"])).rejects.toThrow("目标空间无法核实");
  await relateSpaces(app, "team", "other", { origin: "owner" });
  await expect(move(["other"])).rejects.toThrow("目标空间无法核实");
  expect((await getSource(app, saved.id)).spaceId).toBe("team");
  expect((await move(["team", "other"])).spaceId).toBe("other");
});

it("个人账号展开的嵌入内容不作团队口径的新增依据", async () => {
  const doc = await upsertSource(app, { spaceId, kind: "doc", title: "嵌入记录", text: original, uri: "doc:summary", meta: { perReader: true } });
  await expect(write(body(doc.id))).rejects.toThrow(/口径依据无法核实/);
  expect(await workBase(app, spaceId, path)).toBeNull();
});

it("有内嵌内容的文档只核同一采集身份和版本的直接段落，变更权限、来源或正文后重新核对", async () => {
  const info = { capturedBy: "owner", perReader: true, revision: "3", documentId: "exampleDoc" };
  const doc = await upsertSource(app, { spaceId, kind: "doc", title: "到账规则", text: original, uri: "doc:summary",
    meta: { ...info, directLines: [1, 2, 3] } });
  const s = await getSource(app, doc.id);
  const raw = { ...info, content: "<sheet/>\n\n支付单号去重  \r\n按到账日取数" };
  const text = body(doc.id);
  await recordDirectLines(app, doc.id, "lin", raw);
  await recordDirectLines(app, doc.id, "owner", { ...raw, revision: "4" });
  await recordDirectLines(app, doc.id, "owner", { ...raw, documentId: "other" });
  await expect(write(text)).rejects.toThrow("口径依据无法核实");
  await recordDirectLines(app, doc.id, "owner", raw);
  for (const range of ["", "#L1", "#L1-L3", "#L2-L4"])
    await expect(write(text.replace("#L2-L3", range))).rejects.toThrow("口径依据无法核实");
  const saved = await write(text);
  const record = await getSource(app, saved.id);
  const staff = ["owner", "lin"];
  expect(await evidenceState(app, record, text, staff)).toMatchObject({ verified: 1, total: 1 });
  expect(JSON.stringify(await select(saved.id, staff))).toContain("核对入账");
  expect(await directLines(app, { ...s, meta: { ...info, revision: "4" } }, original)).toBeNull();
  expect(await directLines(app, { ...s, meta: { ...info, capturedBy: "lin" } }, original)).toBeNull();
  expect(await directLines(app, s, original + "。")).toBeNull();
  await setVisibility(app, doc.id, "restricted", ["lin"]);
  expect((await evidenceState(app, record, text, staff)).invalid).toEqual(new Set([10]));
  await setVisibility(app, doc.id, "space");
  await deleteSource(app, doc.id);
  expect(await directLines(app, s, original)).toBeNull();
  expect((await select(saved.id)).records[0].values).toEqual([]);
});

it("原文和本地均须唯一连续，不能拿重复句、同步块内部、跨段或空行补证", async () => {
  const meta = { capturedBy: "owner", perReader: true, revision: "7", documentId: "exampleDoc" };
  const text = ["甲", "甲", "乙", "丙", "丁", "戊", "", "己"].join("\n");
  const raw = { ...meta, content: ["甲", "乙", "乙", "丙", "<synced_reference>", "丁", "</synced_reference>", "戊", "", "己"].join("\n") };
  const doc = await upsertSource(app, { spaceId, kind: "doc", title: "统计说明", text, uri: "doc:summary", meta });
  const s = await getSource(app, doc.id);
  const receipt = directReceipt(s, text, "owner", raw);
  expect(JSON.stringify(receipt)).not.toMatch(/[甲乙丁戊己]|exampleDoc|owner/);
  const check = directMatcher(s, text, receipt)!;
  for (const i of [1, 2, 3, 5, 7]) expect(check(i)).toBe(false);
  expect(check(2, 3)).toBe(true);
  expect(check(4, 6)).toBe(false);
  expect(check(6, 8)).toBe(true);
  expect(check(8, 7)).toBe(false);
  expect(check(0, 1)).toBe(false);
  expect(check()).toBe(false);
});

it("共享入口按当前授权核对。原文无关追加不影响读取，引用段变化、撤回入口后不再提供原结论", async () => {
  const other = await proof(original, "other");
  const entry = await insertEntry(app, { sourceId: other, spaceId, createdBy: "owner", proposalId: null });
  const text = body(entry.id);
  const r = await write(text, ["owner", "lin"]);
  const s = await getSource(app, r.id);
  expect(await evidenceState(app, s, text, ["owner", "lin"])).toMatchObject({ total: 1, verified: 1 });
  const revision = (await select(r.id)).records[0].revision;
  await proof(original + "\n新增备注", "other");
  expect((await select(r.id, ["owner"], revision)).status).toBe("found");
  await proof(original.replace("到账", "结算"), "other");
  expect((await select(r.id, ["owner"], revision)).status).toBe("changed");
  await proof(original, "other");
  expect((await select(r.id, ["lin"], revision)).status).toBe("found");
  await markRevoked(app, entry.id, "owner", "不再使用");
  expect((await select(r.id, ["lin"], revision)).status).toBe("changed");
  expect(JSON.stringify(await select(r.id, ["lin"]))).not.toContain("核对入账");
});

it("同一张表的用途分别核查。未改动的引用行保留原修订，不能靠改另一行解除失效", async () => {
  const a = await proof(), b = await proof(original, spaceId, "另一份");
  const doc = body(a) + "\n| created_at | 申请日 | 核对申请 | 何时申请？ | 单号去重 | 到账量 | src:" + b + "#L1 |";
  const r = await write(doc);
  await proof("修改\n换了定义\n不再使用");
  const changed = await write(doc.replace("核对申请", "复核申请"));
  expect(changed.revision).not.toBe(r.revision);
  const after = await select(r.id);
  expect(after.partial).toBe(true);
  expect(after.records[0].values.map(v => v.value)).toContain("复核申请");
  expect(after.records[0].values.map(v => v.value)).not.toContain("核对入账");
  const ctx: ToolContext = { app, spaceId, spaces: [spaceId], userId: "owner", runId: null, actor: "agent", tools: null };
  const result = await callTool(ctx, "read_source", { source: "src:" + r.id });
  expect(result.text).toContain("依据已变或无法核实");
});

it("字段和过滤条件混写时明确提示无法按列读取。普通指标说明和已拆开的字段不误报", async () => {
  const raw = `# sales.orders
- 种类：表（每日快照）
## 字段和取值
| 要查什么 | 字段和条件 | 使用限制 |
|---|---|---|
| 到账 | paid = 1 | 保留退款 |`;
  expect(coverage(path, raw).gaps).toContain("column");
  expect(coverage(path, raw.replace("表（每日快照）", "指标")).gaps).not.toContain("column");
  const ctx: ToolContext = { app, spaceId, spaces: [spaceId], userId: "owner", runId: null, actor: "agent", tools: null };
  const result = await callTool(ctx, "write_file", { space: spaceId, path, content: raw });
  expect(result.text).toContain("没有可读取的字段名");
  const updated = raw + "\n\n## 适用场景\n| 字段 | 含义 | 筛选和去重 |\n|---|---|---|\n| paid | 已到账 | 按订单计数 |";
  expect(coverage(path, updated).fields).toBe(1);
  expect(coverage(path, updated).gaps).not.toContain("column");
});
