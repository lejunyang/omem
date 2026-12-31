import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { proposalUsers } from "../../kernel/proposals/fixtures.ts";
import { all, one } from "../../../src/core/db.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { zoneMidnight } from "../../../src/core/util.ts";
import { removeMember } from "../../../src/core/users.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { decideProposal, readProposalDetail } from "../../../src/kernel/proposals/service.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { signedIn } from "../../../src/context/topics/access.ts";
import { previewTopic } from "../../../src/context/topics/preview.ts";
import { proposeTopic } from "../../../src/context/topics/proposal.ts";
import { readTopic, type Row } from "../../../src/context/topics/read.ts";
import { current, type Head } from "../../../src/context/topics/store.ts";
import { previewFacts, type FactChange } from "../../../src/context/topics/records/change.ts";
import { proposeFacts } from "../../../src/context/topics/records/proposal.ts";
import { examples, type Change } from "../../../src/context/topics/schema.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "team-a";
const user = (userId: string) => ({ userId, runId: null });
const view = (userId = "owner") => signedIn(app, space, userId);
const request = { space, scope: "personal", template: "warranty" } as const;
beforeEach(async () => { app = await testApp(); await proposalUsers(app); });
afterEach(() => { syncModules({}); app.db.close(); });

const decide = (p: { kind: string; id: string; version: string }, by = "owner") =>
  decideProposal(app, user(by), { id: p.id, kind: p.kind }, { version: p.version, action: "adopt" });
async function open(input: Change = request, by = "owner", manager = by) {
  const { plan } = await previewTopic(view(by), input);
  const p = await proposeTopic(view(by), { ...input, seal: plan.seal }, null);
  const approved = await decide(p, manager);
  return current(view(by), approved.resultRefs[0].slice(6).split("@")[0]);
}
const source = async (name: string, text: string) =>
  (await upsertSource(app, { spaceId: space, kind: "note", title: "原始凭据", uri: "note:" + name, text })).id;
const select = (field: string, id: string, n: number, quote: string, target?: string) =>
  ({ field, source: { ref: `src:${id}#L${n}-L${n}`, quote, target } });
const add = (head: Head, changes: FactChange["changes"], row?: Row, from = "2024-02-01", until?: string): FactChange =>
  ({ space, topic: head.id, revision: head.revision, changes, from, until, record: row?.ref, base: row?.origins[0].revision });
async function offer(input: FactChange, by = "owner") {
  const { seal } = await previewFacts(view(by), input);
  return proposeFacts(view(by), { ...input, seal }, null);
}
const rows = async (head: Head, effectiveAt?: string, knownAt?: string, by = "owner") =>
  (await readTopic(view(by), { space, topic: head.id, effectiveAt, knownAt })).rows;
const prop = (r: Row, key: string) => r.values.find(v => v.field === "records." + key);
const at = (r: Row) => prop(r, "through")?.value;
const invoice = async (head: Head, serial: string, by = "owner") => {
  const id = await source(serial, [serial, "型号 X", "2025-09-01"].join("\n"));
  const input = add(head, [select("serial", id, 1, serial), select("model", id, 2, "型号 X"), select("through", id, 3, "2025-09-01")]);
  const p = await offer(input, by);
  const result = await decide(p, by);
  return { id, input, result };
};

it("两件同型号物品只有一件延保。原修订、延保生效时间和收到凭据时点分开，还能核对当时知道什么", async () => {
  const head = await open();
  await invoice(head, "AA01");
  await invoice(head, "AA02");
  const [a, b] = await rows(head);
  expect([a, b].map(r => prop(r, "model")?.value)).toEqual(["型号 X", "型号 X"]);
  const old = prop(a, "through")!;
  const added = await source("extension", "AA01\n延保到 2027-04-05");
  const input = add(head, [{ ...select("through", added, 2, "2027-04-05"), replaces: [old.key!] }], a, "2025-02-01");
  const preview = await previewFacts(view(), input);
  expect(preview.unlinked).toEqual(["src:" + added + "#L2-L2"]);
  const p = await offer(input);
  const detail = await readProposalDetail(app, user("owner"), p);
  expect(detail.diff).toContainEqual(expect.objectContaining({ label: "需要核对归属" }));
  expect(JSON.stringify(detail.proposal)).not.toContain("2027-04-05");
  const result = await decide(p);
  expect(result.state).toBe("applied");
  const past = "2024-12-31T00:00:00Z", today = "2025-05-01T00:00:00Z";
  expect((await rows(head, past)).map(at)).toEqual(["2025-09-01", "2025-09-01"]);
  expect((await rows(head, today, old.recordedAt)).map(at)).toEqual(["2025-09-01"]);
  const after = await rows(head, today);
  expect(after.map(at)).toEqual(["2027-04-05", "2025-09-01"]);
  expect(after[1].origins[0].revision).toBe(b.origins[0].revision);
  expect(prop(after[0], "through")).toMatchObject({ evidence: "src:" + added + "#L2-L2", asOf: zoneMidnight("2025-02-01", app.config.timezone).toISOString(), confirmedBy: "owner" });
  expect(await one(app.db, "select id from items")).toBeUndefined();
  expect(JSON.stringify(await all(app.db, "select * from topic_facts"))).not.toMatch(/AA01|2027-04-05|型号 X/);
  await expect(offer(input)).rejects.toMatchObject({ status: 409 });
  await deleteSource(app, added);
  expect((await rows(head, today)).map(at)).toEqual([undefined, "2025-09-01"]);
  expect(JSON.stringify(await rows(head, today))).not.toContain("2027-04-05");
});

it("两条凭据冲突不挑较晚的日期。误关联可撤回，修复后其他专题共用同一条依据，已有事项只回读", async () => {
  const head = await open();
  const { id } = await invoice(head, "AB01");
  const [first] = await rows(head);
  const extra = await source("second", "到期日 2025-10-01");
  const proposal = await offer(add(head, [select("through", extra, 1, "2025-10-01")], first));
  const applied = await decide(proposal);
  const [both] = await rows(head);
  expect(both.values.filter(v => v.field === "records.through").map(v => v.state)).toEqual(["conflict", "conflict"]);
  await decideProposal(app, user("owner"), applied.ref, { version: applied.version, action: "undo" });
  const [restored] = await rows(head);
  expect(prop(restored, "through")).toMatchObject({ state: "recorded", value: "2025-09-01" });
  const repair = await upsertItem(app, undefined, { title: "返厂检查", spaceId: space }, "user");
  const ticket = await source("warranty", "受理返厂检查");
  await decide(await offer(add(head, [select("repair", ticket, 1, repair.title, "item:" + repair.id)], restored)));
  expect((await rows(head))[0].values).toContainEqual(expect.objectContaining({ field: "items.status", value: "open" }));
  const second = await open({ space, scope: "personal", draft: { ...examples.warranty, name: "保修凭据",
    columns: [{ field: "records.serial" }, { field: "records.through" }] } });
  expect(prop((await rows(second))[0], "through")?.key).toBe(prop(restored, "through")?.key);
  expect((await all(app.db, "select id from items"))).toHaveLength(1);
  await deleteSource(app, id);
  expect(await rows(head)).toEqual([]);
  expect(await rows(second)).toEqual([]);
});

it("没有标识、标识冲突、跨主体替换、原文多义或原件已修改都不能写。停用和移除成员后不回放旧结果", async () => {
  const head = await open(request, "author");
  const { input } = await invoice(head, "B01", "author");
  await invoice(head, "B02", "author");
  const [a, b] = await rows(head, undefined, undefined, "author");
  const id = await source("unknown", "B02\n2026-01-01\n额外 2026-01-01 2026-01-01");
  const date = select("through", id, 2, "2026-01-01");
  const peek = (request: FactChange) => previewFacts(view("author"), request);
  await expect(peek(add(head, [date]))).rejects.toThrow(/唯一编号/);
  await expect(peek(input)).rejects.toThrow(/已有记录/);
  await expect(peek(add(head, [select("serial", id, 1, "B02")], a))).rejects.toThrow(/编号不一致/);
  await expect(peek(add(head, [{ ...date, replaces: [prop(b, "through")!.key!] }], a))).rejects.toThrow(/同一主体/);
  await expect(peek(add(head, [select("through", id, 3, "2026-01-01")], a))).rejects.toThrow(/恰好一处/);
  const plan = await offer(add(head, [date], a), "author");
  await source("unknown", "换了凭据");
  await expect(decide(plan, "author")).rejects.toThrow(/凭据/);
  const changed = await readProposalDetail(app, user("author"), plan);
  expect(changed.diff).toMatchObject([{ label: "依据" }]);
  syncModules({ context: { disabled: ["topics"] } });
  await expect(rows(head, undefined, undefined, "author")).rejects.toThrow(/不可用/);
  syncModules({});
  await removeMember(app, space, "author");
  await expect(rows(head, undefined, undefined, "author")).rejects.toMatchObject({ status: 403 });
});

it("团队职责用管理者确认的有期限关系。代班到期恢复长期值，不可见材料和过期引用不能改记录", async () => {
  const draft = { name: "模块轮值", question: "谁验收这个模块？", root: "records" as const,
    model: { id: "module", label: "模块", identity: "code", fields: [
      { id: "code", type: "text" as const, label: "模块编号", meaning: "模块唯一编号" },
      { id: "review", type: "person" as const, role: "验收", label: "验收人", meaning: "本模块业务验收人" },
    ] }, columns: [{ field: "records.code" }, { field: "records.review" }] };
  const head = await open({ space, scope: "space", draft }, "author", "manager");
  const doc = await source("roster", "module-a\n小林\n小陈");
  const start = add(head, [select("code", doc, 1, "module-a"), select("review", doc, 2, "小林", "member:manager")]);
  await decide(await offer(start, "author"), "manager");
  const [before] = await rows(head, undefined, undefined, "reader");
  const next = add(head, [{ ...select("review", doc, 3, "小陈", "member:reader"), replaces: [prop(before, "review")!.key!] }],
    before, "2025-03-03", "2025-03-10");
  const p = await offer(next, "author");
  await expect(decide(p, "reader")).rejects.toMatchObject({ status: 404 });
  await decide(p, "manager");
  const value = async (day: string) => prop((await rows(head, day + "T08:00:00Z", undefined, "reader"))[0], "review");
  expect(await value("2025-03-05")).toMatchObject({ value: "member:reader", confirmedBy: "manager" });
  expect(await value("2025-03-10")).toMatchObject({ value: "member:manager" });
  await setVisibility(app, doc, "restricted", []);
  expect(await rows(head, undefined, undefined, "reader")).toEqual([]);
});

it("一份用户自定模板校验单位、枚举、多值和时间。改显示名共享记录，改单位后原依据不再适用", async () => {
  const draft = { name: "仪表读数", question: "有效的读数是多少？", root: "records" as const,
    model: { id: "meter", label: "仪表", identity: "number", fields: [
      { id: "number", type: "text" as const, label: "编号", meaning: "表壳上的唯一编号" },
      { id: "amount", type: "number" as const, unit: "升", label: "读数", meaning: "实际读数" },
      { id: "labels", type: "enum" as const, label: "用途", meaning: "已登记的用途", many: true, choices: ["检查", "验收"] },
      { id: "checked", type: "boolean" as const, label: "已校准", meaning: "校准通过" },
      { id: "at", type: "instant" as const, label: "采样时间", meaning: "计量时刻" },
    ] }, columns: ["number", "amount", "labels", "checked", "at"].map(k => ({ field: "records." + k })) };
  const head = await open({ space, scope: "personal", draft });
  const id = await source("meter", "编号 M12\n读数 35 升\n用途 检查、验收\n已校准 否\n2024-02-02T12:30:00Z\n读数 44 毫升\n其他\n2024-02-02T12:30:00");
  const identity = select("number", id, 1, "M12");
  for (const wrong of [select("amount", id, 6, "44"), select("labels", id, 7, "其他"), select("at", id, 8, "2024-02-02T12:30:00")])
    await expect(previewFacts(view(), add(head, [identity, wrong]))).rejects.toMatchObject({ status: 400 });
  const first = select("labels", id, 3, "验收");
  await expect(previewFacts(view(), add(head, [identity, first, first]))).rejects.toThrow(/重复/);
  await decide(await offer(add(head, [identity, select("amount", id, 2, "35"), first, select("labels", id, 3, "检查"),
    select("checked", id, 4, "否"), select("at", id, 5, "2024-02-02T12:30:00Z")])));
  const [r] = await rows(head);
  expect(prop(r, "amount")?.value).toBe(35);
  expect(prop(r, "checked")?.value).toBe(false);
  expect(r.values.filter(v => v.field === "records.labels" && v.state === "recorded")).toHaveLength(2);
  const changed: Change = { space, scope: "personal", topic: head.id, base: head.revision, draft: {
    ...draft, model: { ...draft.model, fields: draft.model.fields.map(f => f.id === "amount" ? { ...f, unit: "毫升" } : { ...f, label: "原" + f.label }) },
  } };
  const inspect = await previewTopic(view(), changed);
  expect(inspect.plan.lost).toEqual([expect.stringMatching(/^records.amount#/)]);
  await open(changed);
  const [after] = await rows(head);
  expect(prop(after, "amount")).toBeUndefined();
  expect(prop(after, "checked")?.value).toBe(false);
});

it("同一记录的两份更正只有一个基准，丢失证据后同内容重新入库也不能恢复旧结果", async () => {
  const head = await open();
  const { id } = await invoice(head, "P1");
  const [first] = await rows(head);
  const doc = await source("dates", "2025-12-01\n2026-12-01");
  const a = await offer(add(head, [select("through", doc, 1, "2025-12-01")], first));
  const b = await offer(add(head, [select("through", doc, 2, "2026-12-01")], first));
  await decide(a);
  await expect(decide(b)).rejects.toMatchObject({ status: 409 });
  await deleteSource(app, id);
  await source("P1", "P1\n型号 X\n2025-09-01");
  expect(await rows(head)).toEqual([]);
});
