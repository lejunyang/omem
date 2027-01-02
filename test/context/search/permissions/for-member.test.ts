import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { personalSpaceId } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { remember, supersede } from "../../../../src/context/memory/store.ts";
import { addSourceNote } from "../../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { FrozenPack } from "../../../../src/loops/improve/evals/frozen.ts";
import { entriesFixture, done } from "../entries/entries-fixture.ts";

const word = "蓝海集市";
const member = "lin";
const own = personalSpaceId(member);
async function setup() {
  const { app, original, share } = await entriesFixture();
  app.config.members.ownerSeesPersonal = true;
  const rule = await createRun(app, { kind: "agent", userId: "owner", title: "核对计划", spaceId: "personal",
    input: { rule: { id: "demo", runAs: [member], runAsFor: "member" } } });
  const ctx: ToolContext = { app, runId: rule.id, actor: "agent", userId: "owner", role: "assistant", tools: null,
    spaceId: "shop", spaces: ["shop", "shop-ops", own, "personal"] };
  const note = (uri: string, text: string, date: string, spaceId = "shop") =>
    upsertSource(app, { spaceId, kind: "note", uri, text, title: word + uri, meta: { date } });
  const visible = await note("z-public.md", word + "公开计划", "2026-02-01");
  const hidden = await note("a-hidden.md", word + "受限计划", "2026-01-01");
  const twin = await note("b-copy.md", word + "公开计划", "2026-01-02");
  for (const item of [hidden, twin]) await setVisibility(app, item.id, "restricted");
  await run(app.db, "update sources set origin_key='shared-plan' where id in (?,?)", visible.id, hidden.id);
  await run(app.db, "update sources set attention='focus' where id in (?,?)", hidden.id, twin.id);
  await addSourceNote(app, { sourceId: visible.id, by: "owner", kind: "outdated", note: "需要复核", ref: `src:${hidden.id}#L1` });
  const memory = await remember(app, { spaceId: "shop", kind: "fact", content: word + "每周核对进度。",
    sourceRefs: [`src:${visible.id}#L1`, `src:${hidden.id}#L1`] });
  const assign = (forMember: boolean) => assignRun(app, rule.id, member, forMember);
  const ask = (tool: string, args: object, patch?: Partial<ToolContext>) => callTool({ ...ctx, ...patch }, tool, args);
  const read = async (tool: string, args: object, patch?: Partial<ToolContext>) => {
    const result = await ask(tool, args, patch);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };
  return { app, ctx, rule, original, share, visible, hidden, twin, memory, assign, read, ask, note };
}

let f: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { f = await setup(); });
beforeEach(async () => { await f.assign(true); });
afterEach(async () => {
  releaseAssignment(f.rule.id);
  await run(f.app.db, "delete from member_capability_overrides where user_id=? and scope_id='shop'", member);
  await run(f.app.db, "delete from source_viewers where user_id=?", member);
});
afterAll(() => done(f.app));

it("按本轮受益人检查单份材料，借登录、换回本人和解除授权均不沿用上次决定", async () => {
  const { app, ctx, visible, hidden, read, ask, assign } = f;
  const scan = { terms: [word], space: "shop", limit: 1 };
  const asMember = await read("scan", scan, { runId: null, userId: member });
  expect(asMember).toContain(visible.id);
  expect(asMember).not.toContain(hidden.id);
  expect(await read("scan", scan)).toBe(asMember);
  expect((await ask("read_source", { source: hidden.id })).isError).toBe(true);
  await setVisibility(app, hidden.id, "restricted", [member]);
  expect(await read("read_source", { source: hidden.id })).toContain("受限计划");
  await run(app.db, "delete from source_viewers where source_id=? and user_id=?", hidden.id, member);
  expect((await ask("read_source", { source: hidden.id })).isError).toBe(true);

  await assign(false);
  const borrowed = await read("scan", scan);
  expect(borrowed).toContain(hidden.id);
  expect(await read("read_source", { source: hidden.id })).toContain("受限计划");
  await assign(true);
  expect(await read("scan", scan)).toBe(asMember);
  await assignRun(app, ctx.runId!, null);
  expect(await read("scan", scan)).toBe(borrowed);
});

it("去重、计数和截断之前排掉受限材料，更正原文和记忆引用也不能带出", async () => {
  const { visible, hidden, twin, memory, read } = f;
  const find = (limit: number) => read("search", { space: "shop", query: word, kinds: ["sources"], limit });
  const search = await find(1);
  const source = await read("read_source", { source: visible.id });
  const list = await read("list_sources", { space: "shop", query: word, limit: 1 });
  const recalled = await read("recall", { space: "shop", query: word });
  expect(search).toContain("公开计划");
  expect(await find(10)).not.toMatch(/另有|另一个|同一个聊天或文档|更正原文/);
  expect(list).toContain("共 1 个材料");
  expect(recalled).toContain(memory.id);
  for (const text of [search, source, list, recalled, await read("read_source", { source: "mem:" + memory.id })]) {
    expect(text).toContain(visible.id);
    expect(text).not.toContain(hidden.id);
    expect(text).not.toContain(twin.id);
    expect(text).not.toContain("受限计划");
  }
});

it("正文中的受限链接连同链接文字一起隐藏，保留可读的出处和周围的原文", async () => {
  const { app, visible, read } = f;
  const proof = (text: string) => upsertSource(app, { spaceId: "shop", uri: "proof.md", kind: "note", title: "核对明细", text });
  const hidden = await proof("旧版明细");
  const token = "北港周记";
  const content = `${token}见[保密说明](src:${hidden.id}#L1)，另查 src:${visible.id}#L1。`;
  const note = await upsertSource(app, { spaceId: "shop", uri: "weekly.md", kind: "note", title: token, text: content });
  const m = await remember(app, { spaceId: "shop", kind: "fact", content, sourceRefs: [`src:${hidden.id}#L1`] });
  await proof("换成新版");
  await setVisibility(app, hidden.id, "restricted");
  expect(await read("recall", { space: "shop", query: token }, { runId: null })).toContain("材料已改");
  for (const text of [
    await read("search", { space: "shop", query: token }), await read("scan", { space: "shop", terms: [token] }),
    await read("read_source", { source: note.id }), await read("read_source", { source: "mem:" + m.id }),
    await read("recall", { space: "shop", query: token }),
  ]) {
    expect(text).toContain(token);
    expect(text).toContain(visible.id);
    expect(text).not.toContain(hidden.id);
    expect(text).not.toContain("保密说明");
    expect(text).not.toContain("材料已改");
  }
});

it("核对扫描窗口、检索摘要和记忆版本链的出处，截断时不留下半条引用", async () => {
  const { app, visible, read, assign } = f;
  const add = (uri: string, text: string) => upsertSource(app, { spaceId: "shop", kind: "note", uri, text, title: uri });
  const hidden = await add("detail.md", "核对依据");
  const link = `[内部说明](src:${hidden.id}#L1)`;
  const open = `[公开说明](src:${visible.id}#L1)`;
  const body = (key: string, size: number) => key.padEnd(size, "○") + link + "后文";
  await add("long.md", body("白沙工期", 388));
  await add("window.md", "上文".padEnd(100, "○") + "\n" + body("黑土交接", 285));
  await add("snippet.md", body("青石进度", 348));
  await add("short.md", "桥梁验收" + open + link);
  await writePage(app, "shop", "guide", { meta: { title: "出海须知", summary: body("海角流程", 488) }, body: "见摘要。" }, { commit: false });
  // Found by a stretch of its body, a page shows less of its summary before that stretch.
  await writePage(app, "shop", "steps", { meta: { title: "河湾步骤", summary: body("河湾步骤", 188) }, body: "河湾步骤" }, { commit: false });
  const outdated = await add("old.md", "岩口方案");
  const corrected = await add("new.md", body("修订说明", 188));
  await addSourceNote(app, { sourceId: outdated.id, by: "owner", kind: "outdated", note: "已更新", ref: `src:${corrected.id}#L1` });
  await remember(app, { spaceId: "shop", kind: "fact", content: body("紫云公告", 188) });
  await remember(app, { spaceId: "shop", kind: "fact", content: body("北坡施工", 488) });
  const old = await remember(app, { spaceId: "shop", kind: "fact", subject: "月度安排", content: body("东山排班", 48) });
  await supersede(app, old.id, { subject: "月度安排", content: "新版安排" });
  await setVisibility(app, hidden.id, "restricted");
  const samples = async () => [
    await read("scan", { terms: ["白沙工期"] }),
    await read("scan", { terms: ["黑土交接"], context: 1 }),
    await read("scan", { terms: ["紫云公告"] }),
    await read("search", { query: "青石进度", kinds: ["sources"] }),
    await read("search", { query: "北坡施工", kinds: ["memory"] }),
    await read("search", { query: "海角流程", kinds: ["pages"] }),
    await read("search", { query: "河湾步骤", kinds: ["pages"] }),
    await read("search", { query: "岩口方案", kinds: ["sources"] }),
    (await read("recall", { subject: "月度安排", include_history: true })).split("\n").filter(s => s.includes("版本链")).join("\n"),
  ];
  const keys = ["白沙工期", "黑土交接", "紫云公告", "青石进度", "北坡施工", "海角流程", "河湾步骤", "修订说明", "东山排班"];
  await assign(false);
  const borrowed = await samples();
  for (const text of borrowed) expect(text).toContain("[内部说明](src:");
  await assign(true);
  for (const allowed of [false, true]) {
    if (allowed) await setVisibility(app, hidden.id, "restricted", [member]);
    for (const [i, text] of (await samples()).entries()) {
      expect(text).toContain(keys[i]);
      expect(text).not.toContain("内部说明");
      expect(text).not.toContain(hidden.id);
    }
    const short = await read("scan", { terms: ["桥梁验收"] });
    expect(short).toContain(open);
    expect(short.includes(link)).toBe(allowed);
  }
});

it("只授予 search.use 时不返回已拒绝的材料和记忆，撤权立即生效", async () => {
  const { app, visible, memory, read, ask } = f;
  expect(await read("scan", { space: "shop", terms: [word] })).toContain(memory.id);
  for (const cap of ["sources.view", "memories.view"]) await run(app.db,
    "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space','shop','deny',?,'owner')",
    member, cap, new Date().toISOString());
  const scan = await read("scan", { space: "shop", terms: [word] });
  expect(scan).toBe("0 个材料共 0 行命中；有效记忆 0 条。");
  expect(await read("search", { space: "shop", query: word })).toContain("没有命中");
  for (const [name, args] of [
    ["read_source", { source: visible.id }], ["read_source", { source: "mem:" + memory.id }],
    ["list_sources", { space: "shop", query: word }], ["recall", { space: "shop", query: word }],
  ] as const) {
    const result = await ask(name, args);
    if (name === "read_source") expect(result.isError).toBe(true);
    else {
      expect(result.text).not.toContain(memory.id);
      expect(result.text).not.toContain(visible.id);
    }
    expect(result.text).not.toContain("公开计划");
    expect(result.text).not.toContain("每周核对进度");
  }
});

it("跨空间检索排除受限对话和飞书权限未知的文档，已有可读记录才显示文档", async () => {
  const { app, ask, read } = f;
  const token = "南岸对账";
  const chat = await upsertSource(app, { spaceId: "shop", kind: "conversation", uri: "hidden-log", title: token, text: token + "受限对话" });
  await setVisibility(app, chat.id, "restricted");
  const doc = await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "report", title: token, text: token + "核对表", meta: { documentId: "doc_example" } });
  await setVisibility(app, doc.id, "lark-access");
  const results = async () => [
    await read("search", { space: "*", query: token, kinds: ["sources"] }),
    await read("scan", { space: "*", terms: [token], limit: 1 }),
    await read("list_sources", { space: "*", query: token, limit: 1 }),
  ];
  const unknown = await results();
  expect(unknown[2]).toContain("共 0 个材料");
  for (const text of unknown) {
    expect(text).not.toContain(chat.id);
    expect(text).not.toContain(doc.id);
  }
  expect((await ask("read_source", { source: doc.id })).isError).toBe(true);
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,1,?)", doc.id, member, new Date().toISOString());
  const allowed = await results();
  expect(allowed[2]).toContain("共 1 个材料");
  for (const text of allowed) {
    expect(text).not.toContain(chat.id);
    expect(text).toContain(doc.id);
  }
  expect(await read("read_source", { source: doc.id })).toContain("核对表");
});

it("代办时双方的仅私下内容都不可用，隐藏记忆不占分页名额也不出现在版本链", async () => {
  const { app, note, ask, read } = f;
  const token = "松林小组";
  for (const spaceId of ["personal", own]) {
    const privateNote = await note("private.md", token + "私人笔记", "2026-01-01", spaceId);
    await run(app.db, "update sources set visibility='private' where id=?", privateNote.id);
    const userId = spaceId === own ? member : "owner";
    expect(await read("read_source", { source: privateNote.id }, { runId: null, userId })).toContain("私人笔记");
    expect((await ask("read_source", { source: privateNote.id })).isError).toBe(true);
    const memory = await remember(app, { spaceId, kind: "fact", content: token + "私人记忆" });
    await run(app.db, "update memories set visibility='private' where id=?", memory.id);
    expect(await read("read_source", { source: "mem:" + memory.id }, { runId: null, userId })).toContain("私人记忆");
    expect((await ask("read_source", { source: "mem:" + memory.id })).isError).toBe(true);
  }
  const old = await remember(app, { spaceId: own, kind: "fact", subject: token, content: "私人旧约定" });
  const kept = await supersede(app, old.id, { content: "共同约定" });
  const hidden = await remember(app, { spaceId: own, kind: "fact", subject: token, content: "私人新约定" });
  await run(app.db, "update memories set visibility='private',updated_at='2099-01-01' where id in (?,?)", old.id, hidden.id);
  const page = await read("recall", { space: own, subject: token, limit: 1, include_history: true });
  expect(page).toContain(kept.id);
  expect(page).not.toMatch(/私人|还有记忆|版本链/);
  expect(await read("recall", { space: own, subject: token, limit: 1, offset: 1, include_history: true })).toBe("没有相关记忆。");
  expect((await ask("read_source", { source: "mem:" + hidden.id })).isError).toBe(true);
  expect(await read("read_source", { source: "mem:" + hidden.id }, { runId: null, userId: member })).toContain("私人新约定");
  for (const text of [await read("scan", { space: "*", terms: [token] }), await read("search", { space: "*", query: token })])
    expect(text).not.toContain("私人");
});

it("分享条目按两人能看到的原件判断，撤回后不复用旧命中", async () => {
  const { app, original, share, ask, read } = f;
  const entry = await share();
  const search = () => read("search", { space: "shop", query: "二次确认", kinds: ["sources"] });
  expect(await search()).toContain(entry.id);
  expect(await read("read_source", { source: entry.id })).toContain("大额退款");
  await setVisibility(app, original.id, "restricted");
  expect(await search()).not.toContain(entry.id);
  expect((await ask("read_source", { source: entry.id })).isError).toBe(true);
  await setVisibility(app, original.id, "space");
  const alternate = await share("shop-ops");
  await run(app.db,
    "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'sources.view','space','shop','deny',?,'owner')",
    member, new Date().toISOString());
  const throughOther = await read("search", { space: "*", query: "二次确认", kinds: ["sources"], limit: 1 });
  expect(throughOther).toContain(alternate.id);
  expect(throughOther).not.toContain(entry.id);
  await run(app.db, "delete from member_capability_overrides where user_id=? and scope_id='shop'", member);
  await revokeEntry(app, "wang", entry.id, "结束共享");
  expect(await search()).not.toContain(entry.id);
  expect(await read("read_source", { source: entry.id })).not.toContain("大额退款");
});

it("回放不得用冻结副本或上次授权时的缓存绕过受限材料", async () => {
  const { app, assign, ask, read, hidden, visible } = f;
  const at = "2026-01-01T00:00:00.000Z";
  const frozen = new FrozenPack({ sources: [{ id: hidden.id, spaceId: "shop", uri: "old.md", title: "旧版", kind: "note",
    hash: "historical", capturedAt: at, updatedAt: at, lines: 1, role: "read", ranges: [[1, 1]], segments: [{ from: 1, text: "受限副本" }], whole: true }] });
  const view = { asOf: "2099-01-01T00:00:00.000Z", cache: new Map(), frozen };
  const search = () => read("search", { space: "shop", query: word, kinds: ["sources"], limit: 1 }, { view });
  await assign(false);
  expect(await read("read_source", { source: hidden.id }, { view })).toContain("受限副本");
  expect(await search()).toContain(hidden.id);
  await assign(true);
  expect((await ask("read_source", { source: hidden.id }, { view })).isError).toBe(true);
  const result = await search();
  expect(result).toContain(visible.id);
  expect(result).not.toContain(hidden.id);
  await setVisibility(app, hidden.id, "restricted", [member]);
  expect(await search()).toContain(hidden.id);
  expect(await read("read_source", { source: hidden.id }, { view })).toContain("受限副本");
  await run(app.db, "delete from source_viewers where source_id=? and user_id=?", hidden.id, member);
  expect(await search()).toBe(result);
});
