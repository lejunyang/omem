import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { recordDirectLines } from "../../../../src/context/sources/intake/direct-lines.ts";
import { nextBatch, nominate, runDistill, settleWrites } from "../../../../src/context/wiki/distill.ts";
import { privateChat } from "../../../../src/context/wiki/distill/data.ts";
import { decideNomination } from "../../../../src/context/wiki/distill/nominations.ts";
import { nominationText, readSpacesFor, rowsOf } from "../../../../src/context/wiki/distill/tasks.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  for (const id of ["shop", "finance"]) await createSpace(app, { id, name: id, kind: "project" });
  await enableDefinitions(app, "shop", "finance");
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});
const source = async (spaceId: string) => (await upsertSource(app, {
  spaceId, kind: "doc", uri: "doc:refund", title: "退款说明", text: "按订单去重",
})).id;
async function suggest(spaceId: string, refs: string[], space?: string, userId = "owner") {
  const { id } = await createRun(app, { kind: "ask", spaceId, userId, title: "取数" });
  return nominate(app, { userId, runId: id, origin: "run", kind: "data", space, refs, object: "退款申请",
    conclusion: "私下提过退款申请", detail: "私下草稿", wrong: "私下纠正", why: "私下理由", topic: "私下话题" });
}
const ref = (id: string) => `src:${id}#L1`;
const later = () => Date.now() + 3 * 86400_000;

it("按采集记录识别私聊和群，旧记录只有会话模式也能判断", async () => {
  await run(app.db, "insert into lark_cursors(chat_id,name,kind,chat_mode) values('demo-direct','小王','p2p',''),('demo-old','小林','','p2p'),('demo-room','项目 A','group','group')");
  expect(await privateChat(app, "demo-direct")).toBe(true);
  expect(await privateChat(app, "demo-old")).toBe(true);
  expect(await privateChat(app, "demo-room")).toBe(false);
  expect(await privateChat(app, null)).toBe(false);
});

it("按个人权限展开的嵌入内容不能按团队原件自动转写", async () => {
  const doc = await upsertSource(app, { spaceId: "shop", kind: "doc", title: "核对记录", uri: "doc:detail",
    text: "按支付单号去重", meta: { perReader: true } });
  const lead = await suggest("personal", [ref(doc.id)], "shop");
  expect(lead.status).toBe("owner");
  const [n] = await rowsOf(app, [lead.id]);
  expect(n.space_id).toBe("personal");
  expect(n.detail).toBe("");
});

it("按行核过的同版原件可以提名，不能改到内嵌表格或整篇", async () => {
  const meta = { revision: "2", capturedBy: "owner", documentId: "refunds", perReader: true };
  const first = "退款申请按支付单去重";
  const doc = await upsertSource(app, { spaceId: "shop", kind: "doc", title: "退款说明", uri: "doc:detail", text: first + "\n填报明细", meta });
  await recordDirectLines(app, doc.id, "owner", { ...meta, content: first + "\n<sheet/>" });
  const good = await suggest("shop", [ref(doc.id)]);
  expect(good.status).toBe("pending");
  for (const range of ["", "#L2", "#L1-L2"]) {
    expect((await suggest("shop", ["src:" + doc.id + range])).status).toBe("owner");
  }
});

it("未开口径栏目的成员个人空间只留线索，旧批次和材料更新不再触发写作", async () => {
  await createUser(app, { id: "lin", name: "小林" });
  const mine = personalSpaceId("lin"), doc = await source(mine);
  const first = await suggest(mine, [ref(doc)], undefined, "lin");
  expect(first.status).toBe("owner");
  const [n] = await rowsOf(app, [first.id]);
  expect(n.space_id).toBe(mine);
  expect(n.refs).toContain(ref(doc));
  expect(JSON.stringify(n)).not.toContain("私下");
  await expect(decideNomination(app, n.id, { status: "pending" })).rejects.toMatchObject({ status: 409 });
  const batch = await createRun(app, { userId: "lin", kind: "distill", spaceId: mine, title: "旧批次", input: { group: "data", ids: [n.id] } });
  await run(app.db, "update distill_nominations set status='pending', batch_run=? where id=?", batch.id, n.id);
  const spy = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("意外调用"));
  await runDistill({ app, run: batch, signal: new AbortController().signal, event() {}, output() {} });
  expect(spy).not.toHaveBeenCalled();
  for (const status of ["pending", "insufficient"]) {
    await run(app.db, "update distill_nominations set status=?, updated_at='2001-01-01' where id=?", status, n.id);
    expect(await nextBatch(app, later())).toBeNull();
    await settleWrites(app);
    expect((await rowsOf(app, [n.id]))[0]).toMatchObject({ status: "owner", batch_run: null });
  }
});

it("个人会话仅指向业务空间原件时重新从原文提炼，不转交原话，混合依据只用公开原文", async () => {
  const doc = await source("shop"), mine = await source("personal");
  const first = await suggest("personal", [ref(doc)]);
  const [n] = await rowsOf(app, [first.id]);
  expect(n).toMatchObject({ status: "pending", space_id: "shop", origin_space: "shop", refs: JSON.stringify([ref(doc)]) });
  expect(await nominationText(app, n)).not.toMatch(/私下|退款申请|personal|run:/);
  expect(await readSpacesFor(app, "shop", [n])).toEqual(["shop"]);
  const mixed = await suggest("personal", [ref(doc), ref(mine)], "shop");
  expect(mixed.status).toBe("pending");
  const [moved] = await rowsOf(app, [mixed.id]);
  expect(moved).toMatchObject({ space_id: "shop", status: "pending", refs: JSON.stringify([ref(doc)]) });
  expect(await nominationText(app, moved!)).not.toMatch(/私下|退款申请|personal|run:/);
  const other = await source("finance");
  expect((await suggest("personal", [ref(doc), ref(other)])).status).toBe("owner");
  expect((await suggest("personal", [ref(doc), ref(other)], "shop")).status).toBe("pending");
});

it("可共用的业务空间依据保留。扩大受众、受限材料、越界行号不能派写", async () => {
  const doc = await source("finance");
  expect((await suggest("shop", [ref(doc)])).status).toBe("owner");
  await relateSpaces(app, "shop", "finance", { origin: "owner" });
  const good = await suggest("shop", [ref(doc)]);
  expect(good.status).toBe("pending");
  expect(await readSpacesFor(app, "shop", await rowsOf(app, [good.id]))).toEqual(["shop", "finance"]);
  expect((await suggest("shop", [`src:${doc}#L9`])).status).toBe("owner");
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "shop", "lin", "reader");
  expect((await suggest("shop", [ref(doc)])).status).toBe("owner");
  await setVisibility(app, doc, "restricted", []);
  expect((await suggest("finance", [ref(doc)])).status).toBe("owner");
  expect(await all(app.db, "select id from distill_nominations where status='pending'")).toEqual([{ id: good.id }]);
});

it("开启口径栏目的个人空间就地整理，未开的团队不能在本地写", async () => {
  await enableDefinitions(app, "personal");
  const mine = await source("personal");
  const result = await suggest("personal", [ref(mine)]);
  expect(result.status).toBe("pending");
  const [n] = await rowsOf(app, [result.id]);
  expect(n).toMatchObject({ space_id: "personal", detail: "私下草稿" });
  expect(await nextBatch(app, later())).toMatchObject({ group: "data", space: "personal", ids: [n.id] });
  await createSpace(app, { id: "other", name: "项目 B" });
  expect((await suggest("other", [ref(await source("other"))])).status).toBe("owner");
});

it("个人精读的工具只读本空间，宿主可用获授权的同版副本重新提炼，行号不变", async () => {
  const mine = await source("personal"), doc = await source("shop");
  const ingest = async (restricted: boolean) => {
    const job = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理",
      input: { sourceIds: [mine], ...(restricted && { spaces: ["personal"] }) } });
    return nominate(app, { userId: "owner", runId: job.id, origin: "run", kind: "data", readScope: ["personal"],
      refs: [ref(mine)], object: "个人叫法", conclusion: "个人对话的结论", detail: "个人原话" });
  };
  const first = await ingest(false);
  const [n] = await rowsOf(app, [first.id]);
  expect(n).toMatchObject({ space_id: "shop", status: "pending", refs: JSON.stringify([ref(doc)]) });
  expect(await nominationText(app, n)).not.toMatch(/个人|personal|run:/);
  expect((await ingest(true)).status).toBe("owner");
  const twin = await source("finance");
  expect((await ingest(false)).status).toBe("owner");
  await setVisibility(app, twin, "restricted", []);
  expect((await ingest(false)).status).toBe("pending");
  await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "doc:refund", title: "退款说明", text: "已改按客户去重" });
  expect((await ingest(false)).status).toBe("owner");
  await upsertSource(app, { spaceId: "shop", kind: "note", uri: "doc:refund", title: "退款说明", text: "按订单去重" });
  expect((await ingest(false)).status).toBe("owner");
});

it("旧队列重新核对现行栏目，只把已获授权的同版原文转给团队", async () => {
  const mine = await source("personal");
  const first = await suggest("personal", [ref(mine)]);
  expect(first.status).toBe("owner");
  await run(app.db, "update distill_nominations set status='pending', detail='个人原话', conclusion='私人说明' where id=?", first.id);
  const doc = await source("shop");
  await settleWrites(app);
  const [moved] = await rowsOf(app, [first.id]);
  expect(moved).toMatchObject({ status: "pending", space_id: "shop", refs: JSON.stringify([ref(doc)]) });
  expect(await nominationText(app, moved)).not.toMatch(/个人原话|私人说明|personal|run:/);
});

it("明确指定团队现有口径时，只用该口径公开的信息复核", async () => {
  const target = await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/商城/申请.md", text: "# 退款申请\n按申请编号去重" });
  const { id } = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "私人记录" });
  const offered = await nominate(app, { userId: "owner", runId: id, origin: "run", kind: "data", target: "src:" + target.id,
    conclusion: "私人记录中的退款问题", detail: "私人草稿" });
  const [n] = await rowsOf(app, [offered.id]);
  expect(n).toMatchObject({ status: "pending", space_id: "shop", target: "src:" + target.id, refs: "[]" });
  expect(await nominationText(app, n)).not.toMatch(/私人|personal|run:/);
});

it("派写前提名人失去目标权限时搁置，不把口径交给模型", async () => {
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "shop", "lin", "manager");
  const mine = personalSpaceId("lin"), doc = await source(mine);
  await source("shop");
  const result = await suggest(mine, [ref(doc)], "shop", "lin");
  expect(result.status).toBe("pending");
  const batch = await createRun(app, { kind: "distill", spaceId: "shop", userId: "owner", title: "写口径",
    input: { group: "data", ids: [result.id] } });
  await removeMember(app, "shop", "lin");
  const spy = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("意外调用"));
  await runDistill({ app, run: batch, signal: new AbortController().signal, event() {}, output() {} });
  expect(spy).not.toHaveBeenCalled();
  expect((await rowsOf(app, [result.id]))[0].status).toBe("owner");
});

it("委派提名不能借精读越过工具范围，交还账号后仍核对共同读者", async () => {
  await createUser(app, { id: "lin", name: "小林" });
  await createSpace(app, { id: "desk", name: "项目 B" });
  for (const id of ["desk", "shop"]) await addMember(app, id, "lin", "editor");
  const doc = await source("desk"), copy = await source("shop");
  const job = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "desk", title: "整理" });
  const submit = (spaces: string[]) => callTool({ app, actor: "agent", runId: job.id, userId: "owner", spaceId: "desk",
    role: "ingest", tools: new Set(["nominate_distill"]), spaces },
    "nominate_distill", { kind: "data", object: "退款", conclusion: "退款按申请号去重", refs: [ref(doc)], detail: "按退款申请编号去重，重复提交的同一笔申请只计一次" });
  await assignRun(app, job.id, "lin", true);
  try {
    expect((await submit(["desk"])).text).toContain("搁着");
    await setVisibility(app, doc, "restricted", []);
    expect((await submit(["desk", "shop"])).isError).toBe(true);
    await setVisibility(app, doc, "space", []);
    expect((await submit(["desk", "shop"])).text).toContain("待写");
  } finally { releaseAssignment(job.id); }
  const [n] = await all<{ id: string; refs: string }>(app.db, "select id,refs from distill_nominations where status='pending'");
  expect(n.refs).toBe(JSON.stringify([ref(copy)]));
  await removeMember(app, "shop", "lin");
  const batch = await createRun(app, { kind: "distill", spaceId: "shop", userId: "owner", title: "写口径",
    input: { group: "data", ids: [n.id] } });
  const spy = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("意外调用"));
  await runDistill({ app, run: batch, signal: new AbortController().signal, event() {}, output() {} });
  expect(spy).not.toHaveBeenCalled();
  expect((await rowsOf(app, [n.id]))[0].status).toBe("owner");
});
