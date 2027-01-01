import { seqMap } from "../../../src/core/seq.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addRunEvent, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { listFindings, readsOf } from "../../../src/context/sources/findings.ts";
import { chatOpenItems, personKey, personOfPage, profileFacts, speakerProfiles } from "../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";

/** 整理结果与画像 (docs/v2/context/source-findings.md): stored once, cited, filtered per reader, corrected as a chain. */
describe("source findings and profiles", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-findings-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ lark: { appId: "cli_test" } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  const base = app.baseUrl!;

  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "hr", name: "人事" });
  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "proj", "wang", "reader");
  await addMember(app, "proj", "lin", "editor");

  // A chat of the refund rework: lines 1-3 in a thread, line 4 outside it.
  const chat = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_refund", title: "退款改造群",
    text: ["[2026-11-30 10:00] 小王: 退款接口周五联调", "[2026-11-30 10:01] 小林: 好，我来对接口", "[2026-11-30 10:02] 小王: 周五前给文档", "[2026-11-30 11:00] 小林: 午饭吃什么"].join("\n") });
  const lines: [string, number, string | null, string][] = [["om_1", 1, "omt_a", "ou_wang"], ["om_2", 2, "omt_a", "ou_lin"], ["om_3", 3, "omt_a", "ou_wang"], ["om_4", 4, null, "ou_lin"]];
  for (const [id, line, thread, sender] of lines)
    await run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,?,?,?,?,?)",
      id, "oc_refund", thread, chat.id, line, sender, "user", sender === "ou_wang" ? "小王" : "小林", "x", Date.now());
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  // Only the owner may see this one (a private chat filed into the project).
  const secret = await upsertSource(app, { spaceId: "proj", kind: "note", uri: "note:secret", title: "单聊", text: "退款改造的预算\n只给本人看" });
  await setVisibility(app, secret.id, "restricted");
  const hrDoc = await upsertSource(app, { spaceId: "hr", kind: "note", uri: "note:hr", title: "人事", text: "调岗安排" });

  // Runs that only carry the calls: due tomorrow, so nothing starts them during the test.
  const later = new Date(Date.now() + 86400_000).toISOString();
  const ingestRun = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "proj", title: "整理", notBefore: later });
  const owner: ToolContext = { app, runId: ingestRun.id, spaceId: "proj", spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
  const member = (userId: string, runId: string | null = null): ToolContext => ({ app, runId, spaceId: "proj", spaces: ["proj", `personal-${userId}`], tools: null, actor: "agent", userId, role: "ingest" });
  const ids = (text: string) => [...text.matchAll(/\b(sf\w+)/g)].map((m) => m[1]);
  const tokens = Object.fromEntries(await seqMap(["owner", "wang", "lin"], async (u) => [u, await createApiToken(app, u, "t")]));
  const as = (u: string, path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${tokens[u]}`, ...(init.body ? { "content-type": "application/json" } : {}) } });

  it("records findings with checked references; the chat and thread come from the cited lines", async () => {
    const r = await callTool(owner, "record_findings", { findings: [
      { kind: "deadline", summary: "退款接口定在周五联调", refs: [`src:${chat.id}#L1-L3`], topic: "退款接口", people: [{ id: "ou_wang", role: "driver" }, { id: "ou_lin", role: "helper" }] },
      { kind: "info", summary: "行号越界", refs: [`src:${chat.id}#L3-L40`] },
      { kind: "info", summary: "没有行号", refs: [`src:${chat.id}`] },
      { kind: "info", summary: "跨到别的话题", refs: [`src:${chat.id}#L3-L4`] },
    ] });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/2\. 没有记：.*越界/);
    expect(r.text).toMatch(/3\. 没有记：.*src:<材料id>#L起-L止/);
    const [first, mixed] = ids(r.text);
    expect(await one(app.db, "select chat_id, thread_id, source_id, people from source_findings where id = ?", first)).toEqual({
      chat_id: "oc_refund", thread_id: "omt_a", source_id: chat.id,
      people: JSON.stringify([{ id: "ou_wang", name: "小王", role: "driver" }, { id: "ou_lin", name: "小林", role: "helper" }]),
    });
    expect(await one(app.db, "select thread_id from source_findings where id = ?", mixed)).toEqual({ thread_id: null });
    // A run limited to the project cannot cite another space; a member cannot cite what is hidden from them.
    const scoped = await callTool({ ...owner, spaces: ["proj"] }, "record_findings", { findings: [{ kind: "info", summary: "人事", refs: [`src:${hrDoc.id}#L1-L1`] }] });
    expect(scoped.text).toMatch(/没有记：无权引用空间 hr/);
    const hidden = await callTool(member("lin"), "record_findings", { findings: [{ kind: "info", summary: "预算", refs: [`src:${secret.id}#L1-L1`] }] });
    expect(hidden.text).toMatch(/没有记：.*只对部分人开放/);
  });

  it("puts progress on the owner's item the way propose_item_update does, once", async () => {
    const item = await upsertItem(app, undefined, { spaceId: "proj", title: "退款改造上线" });
    const refs = [`src:${chat.id}#L1-L2`];
    const r = await callTool(owner, "record_findings", { findings: [{ kind: "progress", summary: "约好周五联调", refs, item_id: item.id }, { kind: "info", summary: "群里的背景", refs, item_id: item.id }] });
    expect(r.text).toMatch(/1\. sf\w+ 已记下；已记到 .* 的时间线（ip\w+）/);
    expect(r.text).toMatch(/2\. sf\w+ 已记下；背景信息不记到事项时间线/);
    expect((await itemEvents(app, item.id)).filter((e) => e.text.startsWith("约好周五联调\n"))).toHaveLength(1);
    // The same progress through the old tool, or recorded again, is not put on the timeline twice.
    expect((await callTool(owner, "propose_item_update", { item_id: item.id, note: "约好周五联调", source_refs: refs })).text).toContain("已经交过");
    expect((await callTool(owner, "record_findings", { findings: [{ kind: "progress", summary: "约好周五联调", refs, item_id: item.id }] })).text).toContain("之前已记到");
    expect((await one<{ n: number }>(app.db, "select count(*) n from item_update_proposals where item_id = ?", item.id))!.n).toBe(1);
    expect((await itemEvents(app, item.id)).filter((e) => e.text.startsWith("约好周五联调\n"))).toHaveLength(1);
    // An item that has closed takes no more; a member's item waits as a proposal.
    const done = await upsertItem(app, undefined, { spaceId: "proj", title: "旧的退款需求" });
    await upsertItem(app, done.id, { status: "done" }, "user");
    expect((await callTool(owner, "record_findings", { findings: [{ kind: "progress", summary: "又提了一句", refs, item_id: done.id }] })).text).toContain("已经结束，没有并入");
    const mine = await upsertItem(app, undefined, { spaceId: "proj", userId: "lin", title: "小林的接口文档" });
    const m = await callTool(member("lin"), "record_findings", { findings: [{ kind: "ask", summary: "要在周五前给文档", refs: [`src:${chat.id}#L3-L3`], item_id: mine.id }] });
    expect(m.text).toMatch(/作为提案 ip\w+ 等复核/);
    // The finding is kept with its link either way; and the owner's chat now lists the open item.
    expect((await listFindings(app, "owner", { item: item.id })).map((f) => f.summary)).toContain("约好周五联调");
    expect((await chatOpenItems(app, "oc_refund", "owner")).map((i) => i.id)).toContain(item.id);
    expect((await chatOpenItems(app, "oc_refund", "owner")).map((i) => i.id)).not.toContain(done.id);
  });

  it("gives a member only the findings and facts whose cited sources they may all see", async () => {
    const r = await callTool(owner, "record_findings", { findings: [
      { kind: "decision", summary: "预算批了", refs: [`src:${secret.id}#L1-L1`], topic: "预算" },
      { kind: "decision", summary: "预算和接口一起看", refs: [`src:${chat.id}#L1-L1`, `src:${secret.id}#L1-L1`] },
    ] });
    const [budget, both] = ids(r.text);
    const forWang = (await callTool(member("wang"), "read_findings", { chat_id: "oc_refund" })).text;
    expect(forWang).toContain("退款接口定在周五联调");
    expect(forWang).not.toContain(both);
    expect(await listFindings(app, "wang", { source: secret.id })).toEqual([]);
    expect((await listFindings(app, "owner", { source: secret.id })).map((f) => f.id)).toContain(budget);

    await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "purpose", text: "退款改造的项目群", refs: [`src:${chat.id}#L1-L2`] });
    // A fact about the chat cites the chat; one that also cites what only the owner may see is the owner's alone.
    expect((await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "topic", topic: "预算", text: "在谈退款改造的预算", refs: [`src:${secret.id}#L1-L1`] })).text).toMatch(/不在这个群/);
    await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "topic", topic: "预算", text: "在谈退款改造的预算", refs: [`src:${chat.id}#L1-L1`, `src:${secret.id}#L1-L1`] });
    expect((await profileFacts(app, "owner", "chat:oc_refund")).map((f) => f.aspect).sort()).toEqual(["purpose", "topic"]);
    expect((await profileFacts(app, "wang", "chat:oc_refund")).map((f) => f.aspect)).toEqual(["purpose"]);
    expect((await callTool(member("wang"), "read_profile", { subject: "chat:oc_refund" })).text).not.toContain("预算");
  });

  it("keys a person by their email, from an open_id or their card's page", async () => {
    expect(await personKey(app, "ou_wang")).toBe("wang@example.com");
    expect(await personKey(app, "ou_lin")).toBe("ou_lin");
    expect(await personOfPage(app, "people/小王-wang")).toBe("person:wang@example.com");
    expect(await personOfPage(app, "people/没这个人")).toBeNull();
    const r = await callTool(owner, "update_profile", { subject: "person:ou_wang", aspect: "works_on", text: "在做退款接口", refs: [`src:${chat.id}#L1-L1`] });
    expect(r.text).toContain("person:wang@example.com");
    expect((await callTool(owner, "update_profile", { subject: "person:ou_wang", aspect: "style", text: "x", refs: [`src:${chat.id}#L1-L1`] })).isError).toBe(true);
    expect((await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "driver", text: "小王在推", refs: [`src:${chat.id}#L1-L1`] })).text).toMatch(/要写 topic/);
    expect((await speakerProfiles(app, ["ou_wang", "ou_lin"], "owner")).map((p) => p.subject)).toEqual(["person:wang@example.com"]);
    expect((await callTool(owner, "read_profile", { subject: "person:people/小王-wang" })).text).toContain("在做退款接口");
  });

  it("corrects only after reading the source, as a chain; a retracted one is no longer given", async () => {
    const run2 = await createRun(app, { userId: "owner", kind: "item-follow", spaceId: "proj", title: "跟进", notBefore: later });
    const follow: ToolContext = { ...owner, runId: run2.id, role: "item-follow" };
    const [target] = ids((await callTool(owner, "record_findings", { findings: [{ kind: "blocker", summary: "接口文档没给", refs: [`src:${chat.id}#L3-L3`] }] })).text);
    const refused = await callTool(follow, "revise_source_finding", { finding_id: target, kind: "ask", reason: "其实是在要文档" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/先用 read_source/);
    expect((await callTool(follow, "read_source", { source: `src:${chat.id}#L2-L3` })).isError).toBe(false);
    // The agent's own record of a call: the lines its citation names, not the first four hundred.
    await addRunEvent(app, run2.id, "tool", { title: "read_source", input: { source: `src:${chat.id}#L450-L460` } });
    expect(await readsOf(app, run2.id, "owner")).toMatchObject([{ sourceId: chat.id, from: 2, to: 3 }, { sourceId: chat.id, from: 450, to: 460 }]);
    // New references must have been read too.
    expect((await callTool(follow, "revise_source_finding", { finding_id: target, refs: [`src:${chat.id}#L4-L4`], reason: "x" })).text).toMatch(/新的引用要先用 read_source/);
    const ok = await callTool(follow, "revise_source_finding", { finding_id: target, kind: "ask", summary: "小王要周五前拿到接口文档", reason: "第 3 行是在要文档，不是卡住了" });
    expect(ok.isError, ok.text).toBe(false);
    const fresh = /→ (sf\w+)/.exec(ok.text)![1];
    const now = await listFindings(app, "owner", { chat: "oc_refund" });
    expect(now.map((f) => f.id)).toContain(fresh);
    expect(now.map((f) => f.id)).not.toContain(target);
    expect(now.find((f) => f.id === fresh)).toMatchObject({ kind: "ask", revises: target, by: "item-follow" });
    expect((await callTool(follow, "revise_source_finding", { finding_id: target, kind: "info", reason: "x" })).text).toMatch(/已被 .* 修订/);
    const chain = (await callTool(follow, "read_findings", { chat_id: "oc_refund", include_revised: true })).text;
    expect(chain).toContain(`${target} [blocker] 接口文档没给`);
    expect(chain).toContain("修订依据：第 3 行是在要文档");
    // Marked wrong: kept in the chain, given to nobody.
    const wrong = await callTool(follow, "revise_source_finding", { finding_id: fresh, wrong: true, reason: "这是闲聊" });
    expect(wrong.text).toContain("标为误判");
    expect((await listFindings(app, "owner", { chat: "oc_refund" })).map((f) => f.id)).not.toContain(fresh);
    expect(await all(app.db, "select id from source_findings where revises = ? and retracted = 1", fresh)).toHaveLength(1);
    // A profile fact is revised the same way (new references read first), and stale topics drop out.
    const [fact] = (await profileFacts(app, "owner", "chat:oc_refund")).filter((f) => f.aspect === "purpose");
    const other = { ...owner, runId: (await createRun(app, { userId: "owner", kind: "ingest", spaceId: "proj", title: "整理 2", notBefore: later })).id };
    expect((await callTool(other, "update_profile", { subject: "chat:oc_refund", aspect: "purpose", text: "退款改造的联调群", refs: [`src:${chat.id}#L2-L2`], revises: fact.id, reason: "主要在联调" })).text).toMatch(/read_source/);
    await callTool(other, "read_source", { source: chat.id });
    expect((await callTool(other, "update_profile", { subject: "chat:oc_refund", aspect: "purpose", text: "退款改造的联调群", refs: [`src:${chat.id}#L2-L2`], revises: fact.id, reason: "主要在联调" })).text).toMatch(/已修订/);
    expect((await profileFacts(app, "owner", "chat:oc_refund")).filter((f) => f.aspect === "purpose").map((f) => f.text)).toEqual(["退款改造的联调群"]);
    // Said again: the same fact, more references.
    expect((await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "purpose", text: "退款改造的联调群", refs: [`src:${chat.id}#L3-L3`] })).text).toContain("补上了引用");
    await callTool(owner, "update_profile", { subject: "chat:oc_refund", aspect: "topic", topic: "联调", text: "在约联调时间", refs: [`src:${chat.id}#L1-L1`] });
    await run(app.db, "update profile_facts set updated_at = ? where subject = 'chat:oc_refund' and aspect = 'topic' and topic = '联调'", new Date(Date.now() - 20 * 86400_000).toISOString());
    expect((await profileFacts(app, "owner", "chat:oc_refund")).some((f) => f.topic === "联调")).toBe(false);
    expect((await profileFacts(app, "owner", "chat:oc_refund", { includeStale: true })).find((f) => f.topic === "联调")).toMatchObject({ stale: true });
  });

  it("serves findings and profiles over HTTP per reader, and takes a person's retraction", async () => {
    const res = await as("wang", "/api/findings?chat=oc_refund&limit=200");
    expect(res.status).toBe(200);
    const { findings } = await res.json();
    expect(findings.length).toBeGreaterThan(0);
    const f = findings.find((x: { summary: string }) => x.summary === "退款接口定在周五联调");
    expect(Object.keys(f).sort()).toEqual(["by", "canRetract", "chatId", "createdAt", "id", "itemId", "itemTitle", "kind", "people", "refs", "revises", "sourceId", "summary", "threadId", "topic"].sort());
    expect(f).toMatchObject({ chatId: "oc_refund", threadId: "omt_a", kind: "deadline", by: "ingest", revises: null, canRetract: false });
    expect(findings.every((x: { refs: string[] }) => !x.refs.some((r) => r.includes(secret.id)))).toBe(true);
    const withItem = (await (await as("owner", `/api/findings?chat=oc_refund&limit=200`)).json()).findings.find((x: { itemTitle: string | null }) => x.itemTitle === "退款改造上线");
    expect(withItem.itemId).toBeTruthy();
    expect((await as("owner", "/api/findings")).status).toBe(400);
    // Paging by time.
    const page1 = (await (await as("owner", "/api/findings?chat=oc_refund&limit=1")).json()).findings;
    const page2 = (await (await as("owner", `/api/findings?chat=oc_refund&limit=1&before=${encodeURIComponent(page1[0].createdAt)}`)).json()).findings;
    expect(page2[0]?.createdAt <= page1[0].createdAt).toBe(true);

    const profile = await (await as("wang", "/api/profiles?subject=chat:oc_refund")).json();
    expect(profile).toMatchObject({ subject: "chat:oc_refund", name: "退款改造群" });
    expect(Object.keys(profile.facts[0]).sort()).toEqual(["aspect", "by", "canRetract", "id", "itemId", "refs", "stale", "text", "topic", "updatedAt"]);
    expect(profile.facts.some((x: { text: string }) => x.text.includes("预算"))).toBe(false);
    // The web page shows stale facts, marked.
    expect((await (await as("owner", "/api/profiles?subject=chat:oc_refund")).json()).facts.some((x: { stale: boolean }) => x.stale)).toBe(true);
    expect(await (await as("wang", "/api/profiles/person-of-page?page=people/小王-wang")).json()).toEqual({ subject: "person:wang@example.com" });
    expect((await (await as("owner", "/api/profiles?subject=person:wang@example.com")).json()).name).toBe("小王");

    // A reader may not mark it wrong; one who may write the space can, and it is gone for everyone.
    const body = JSON.stringify({ reason: "不是这个意思" });
    expect((await as("wang", `/api/findings/${f.id}/retract`, { method: "POST", body })).status).toBe(403);
    expect((await (await as("lin", "/api/findings?chat=oc_refund&limit=200")).json()).findings.find((x: { id: string }) => x.id === f.id).canRetract).toBe(true);
    const ok = await as("lin", `/api/findings/${f.id}/retract`, { method: "POST", body });
    expect(await ok.json()).toEqual({ ok: true });
    expect(await one(app.db, `select "by" by_, retracted from source_findings where revises = ?`, f.id)).toEqual({ by_: "user:lin", retracted: 1 });
    expect((await (await as("wang", "/api/findings?chat=oc_refund")).json()).findings.map((x: { id: string }) => x.id)).not.toContain(f.id);
    const fact = profile.facts[0];
    expect((await as("wang", `/api/profile-facts/${fact.id}/retract`, { method: "POST", body })).status).toBe(403);
    expect(await (await as("owner", `/api/profile-facts/${fact.id}/retract`, { method: "POST", body })).json()).toEqual({ ok: true });
    expect((await (await as("wang", "/api/profiles?subject=chat:oc_refund")).json()).facts.map((x: { id: string }) => x.id)).not.toContain(fact.id);
    expect((await as("owner", `/api/profile-facts/${fact.id}/retract`, { method: "POST", body })).status).toBe(409);
  });
});
