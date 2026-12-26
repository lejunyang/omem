import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { docCaptureOf, setDocCapture } from "../../../../src/adapters/channels/lark/docs/lark-doc-filter.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { docAccessOf } from "../../../../src/kernel/identity/visibility/doc-access.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { decideWaitingDocs, memberDocs, returnMemberDocs, setMemberHomingSettings } from "../../../../src/context/sources/intake/member-moves.ts";
import { setDirHome } from "../../../../src/context/sources/intake/kb-home.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { adoptPending, saveArchiveRule, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { sourceVisible } from "../../../../src/kernel/identity/visibility.ts";
import { memberHomingOn, sweepMemberHoming, teamSpacesFor } from "../../../../src/context/sources/intake/member-homing.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
/** 小安 edits 项目 A and only reads 项目 B; 小波 reads 项目 A. */
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  await createUser(app, { name: "小安", id: "ann" });
  await createUser(app, { name: "小波", id: "bob" });
  await addMember(app, "project-a", "ann", "editor");
  await addMember(app, "project-b", "ann", "reader");
  await addMember(app, "project-a", "bob", "reader");
  return app;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

/** A Feishu document as a member's own connection read it into their personal space. */
const doc = (name: string, extra: Record<string, unknown> = {}, space = "personal-ann") => ({
  archive: true,
  spaceId: space,
  kind: "doc" as const,
  uri: `https://tenant.larkoffice.com/docx/${name}`,
  title: `项目 A ${name}`,
  text: `# 项目 A ${name}\n\n按已发货的行对账。\n`,
  meta: { via: "lark-cli", documentId: `doc_${name}`, capturedBy: "ann", ...extra },
});
/** What Feishu answered when this person was asked about the document (kept a day). */
const feishuSays = (app: Awaited<ReturnType<typeof testApp>>, sourceId: string, user: string, allowed: boolean) =>
  run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?,?,?,?)", sourceId, user, allowed ? 1 : 0, new Date().toISOString());
const archivist = async (app: Awaited<ReturnType<typeof testApp>>, sourceId: string): Promise<ToolContext> => {
  // Nothing asked for 整理 here: the 归属判断 run takes what waits (the member's 整理 judges it otherwise, test/context/sources/import/ingest-homing.test.ts).
  await adoptPending(app, 0);
  const r = (await listRuns(app, { kind: "archive" })).find((x) => (x.input.sourceIds as string[]).includes(sourceId))!;
  return { userId: "owner", app, runId: r.id, spaceId: r.spaceId!, spaces: null, tools: null, actor: "agent", role: "archivist" };
};
const classify = async (app: Awaited<ReturnType<typeof testApp>>, id: string, space: string) =>
  callTool(await archivist(app, id), "classify_source", { source_id: id, hash: (await getSource(app, id)).hash, space, reason: "讲的是项目 A 的对账口径", verdict: space.startsWith("personal") ? "personal" : "business" });

async function connected(app: Awaited<ReturnType<typeof setup>>, count: number) {
  for (let i = 0; i < count; i++) {
    const userId = `reader-${i}`;
    await createUser(app, { name: `小王 ${i}`, id: userId });
    await storeConnection(app, { userId, provider: "lark", accountId: `on_${userId}`, accountName: userId, scopes: [], accessToken: "token", expiresIn: 7200 });
  }
  return vi.spyOn(docAccessOf("lark")!, "canView").mockResolvedValue(true);
}

describe("a member's documents becoming team knowledge", () => {
  it("only asks for missing readers and stops as soon as three can read", async () => {
    const app = await setup();
    const ask = await connected(app, 3);
    expect(app.config.archive.memberReaders).toBe(1);
    const a = await upsertSource(app, doc("默认"));
    expect((await classify(app, a.id, "project-a")).isError).toBe(false);
    app.config.archive.memberReaders = 3;
    const b = await upsertSource(app, doc("可读"));
    await feishuSays(app, b.id, "bob", true);
    await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,'reader-0','captured',?)", b.id, new Date().toISOString());
    const c = await upsertSource(app, doc("公开"));
    await run(app.db, "insert into lark_doc_public(token,obj_type,open,checked_at,ok) values('doc_公开','docx',1,?,1)", new Date().toISOString());
    const d = await upsertSource(app, doc("共享", { captureScope: "shared" }));
    for (const item of [b, c, d]) {
      expect((await classify(app, item.id, "project-a")).isError).toBe(false);
      expect((await getSource(app, item.id)).spaceId).toBe("project-a");
    }
    expect(ask).not.toHaveBeenCalled();
    const e = await upsertSource(app, doc("待查"));
    expect((await classify(app, e.id, "project-a")).isError).toBe(false);
    expect((await getSource(app, e.id)).spaceId).toBe("project-a");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("keeps a document before judging readiness, then queues it when another copy supplies the third reader", async () => {
    const app = await setup();
    const ask = (await connected(app, 2)).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    app.config.archive.memberReaders = 3;
    const ready = vi.spyOn(decision, "decisionReady");
    const a = await upsertSource(app, doc("待归"));
    expect((await classify(app, a.id, "project-a")).isError).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 0, verdict: "readers", reason: "这里只有 2 个人打得开，先留在个人空间", suggested: '["project-a"]' });
    expect(await sweepMemberHoming(app)).toBe(0);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
    await upsertSource(app, doc("待归", { capturedBy: "bob" }, "personal-bob"));
    expect(await sweepMemberHoming(app)).toBe(1);
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 1, verdict: null });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("files a mapped document as soon as another copy supplies the third reader, without asking again", async () => {
    const app = await setup();
    const ask = (await connected(app, 2)).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    app.config.archive.memberReaders = 3;
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','项目 A 资料','mapped','project-a',?)", new Date().toISOString());
    const a = await upsertSource(app, doc("甲", { wikiSpaceId: "kb" }));
    await sweepMemberHoming(app);
    expect((await sourceRoute(app, a.id))?.verdict).toBe("readers");
    await upsertSource(app, doc("甲", { wikiSpaceId: "kb", capturedBy: "bob" }, "personal-bob"));
    await sweepMemberHoming(app);
    expect((await getSource(app, a.id)).spaceId).toBe("project-a");
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await listRuns(app, {})).toHaveLength(0);
  });

  it("retries unanswered calls the next night, denials after 14 days, and accepts a lower threshold immediately", async () => {
    const app = await setup();
    const ask = await connected(app, 2);
    app.config.archive.memberReaders = 3;
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','项目 A 资料','mapped','project-a',?)", new Date().toISOString());
    const mapped = { wikiSpaceId: "kb" };
    const a = await upsertSource(app, doc("未答", mapped));
    ask.mockRejectedValueOnce(new Error("暂时无法连接"));
    await sweepMemberHoming(app);
    expect((await sourceRoute(app, a.id))?.verdict).toBe("readers");
    expect(await all(app.db, "select allowed from source_access where source_id=?", a.id)).toEqual([]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400_000);
    await sweepMemberHoming(app);
    expect((await getSource(app, a.id)).spaceId).toBe("project-a");
    expect(ask).toHaveBeenCalledTimes(3);
    clock.mockRestore();

    const b = await upsertSource(app, doc("拒绝", mapped));
    ask.mockClear().mockResolvedValueOnce(false);
    await sweepMemberHoming(app);
    expect(await sourceRoute(app, b.id)).toMatchObject({ verdict: "readers", reason: "这里只有 1 个人打得开，先留在个人空间" });
    await sweepMemberHoming(app);
    expect(ask).toHaveBeenCalledTimes(1);
    const c = await upsertSource(app, doc("调低", mapped));
    ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await sweepMemberHoming(app);
    expect((await sourceRoute(app, c.id))?.verdict).toBe("readers");
    app.config.archive.memberReaders = 2;
    await sweepMemberHoming(app);
    expect((await getSource(app, c.id)).spaceId).toBe("project-a");
    expect(ask).toHaveBeenCalledTimes(3);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15 * 86400_000);
    await sweepMemberHoming(app);
    expect((await getSource(app, b.id)).spaceId).toBe("project-a");
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it("continues after the 600th Feishu call on the next pass", async () => {
    const app = await setup();
    const ask = await connected(app, 3);
    app.config.archive.memberReaders = 4;
    await setMemberHomingSettings(app, "ann", { ask: true });
    const at = new Date().toISOString();
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','团队资料','mapped','project-a',?)", at);
    await run(app.db, `with recursive docs(n) as (values(1) union all select n + 1 from docs where n < 201)
      insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at,origin_key)
      select 'kb-' || n, 'personal-ann', 'doc', 'https://tenant.larkoffice.com/wiki/' || n, '项目 A', 'h', '正文',
        '{"wikiSpaceId":"kb","documentId":"doc_' || n || '"}', ?, ?, 'lark:doc:doc_' || n from docs`, at, at);
    await sweepMemberHoming(app);
    expect(ask).toHaveBeenCalledTimes(600);
    expect(await one(app.db, "select count(*) n from source_routes where verdict='proposed'")).toEqual({ n: 200 });
    await sweepMemberHoming(app);
    expect(ask).toHaveBeenCalledTimes(603);
    expect(await one(app.db, "select count(*) n from source_routes where verdict='proposed'")).toEqual({ n: 201 });
  });

  it("files mapped documents without a run, merging a second address and keeping the team's original", async () => {
    const app = await setup();
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','项目 A 资料','mapped','project-a',?)", new Date().toISOString());
    await setDocCapture(app, "ann", { teamHoming: false, teamHomingByAccess: true });
    const meta = { wikiSpaceId: "kb" };
    const a = await upsertSource(app, doc("草稿", meta));
    const b = await upsertSource(app, doc("乙", meta));
    const hidden = await upsertSource(app, doc("丙", meta));
    await run(app.db, "update sources set attention = 'ignore' where id = ?", hidden.id);
    const original = await upsertSource(app, { ...doc("乙", meta, "project-a"), uri: "https://tenant.larkoffice.com/wiki/node-b", archive: false });
    await sweepMemberHoming(app);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
    await setDocCapture(app, "ann", { teamHoming: true });
    expect(await sweepMemberHoming(app, 0)).toBe(0);
    expect(await listRuns(app, {})).toHaveLength(0);
    expect((await getSource(app, hidden.id)).spaceId).toBe("personal-ann");
    expect(await getSource(app, a.id)).toMatchObject({ spaceId: "project-a", visibility: "lark-access" });
    expect(await getSource(app, b.id)).toMatchObject({ id: original.id, spaceId: "project-a" });
    expect(await one(app.db, "select evidence from source_viewers where source_id=? and user_id='ann'", original.id)).toEqual({ evidence: "captured" });
    const list = await memberDocs(app, "ann", { limit: 5, offset: 0 });
    expect(list.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, reason: expect.stringContaining("项目 A 资料"), returnable: true }),
      expect.objectContaining({ id: original.id, returnable: false }),
    ]));
    await expect(returnMemberDocs(app, "ann", [original.id])).rejects.toMatchObject({ status: 403 });
    expect((await returnMemberDocs(app, "ann", [a.id])).results[0].ok).toBe(true);
    await sweepMemberHoming(app);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
  });

  it("uses the directory before the knowledge base and honors confirmation, excluded directories, manual and private documents", async () => {
    const app = await setup();
    const at = new Date().toISOString();
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','团队资料','mapped','project-a',?)", at);
    await run(app.db, "insert into wiki_nodes(token,wiki_space_id,title,checked_at) values('dir','kb','项目 B',?)", at);
    await setDirHome(app, "dir", "project-b");
    await addMember(app, "project-b", "ann", "editor");
    await setMemberHomingSettings(app, "ann", { ask: true, skipDirs: [{ token: "skip", label: "个人记录" }] });
    const meta = { wikiSpaceId: "kb", wikiParentNodeToken: "dir" };
    const a = await upsertSource(app, doc("甲", meta));
    const skipped = await upsertSource(app, doc("乙", { ...meta, wikiParentNodeToken: "skip" }));
    const pinned = await upsertSource(app, { ...doc("丙", meta), archive: false });
    const privateDoc = await upsertSource(app, doc("丁", meta));
    await run(app.db, "update sources set visibility='private' where id=?", privateDoc.id);
    expect(await sweepMemberHoming(app)).toBe(0);
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 0, verdict: "proposed", suggested: '["project-b"]', reason: expect.stringContaining("团队资料") });
    for (const d of [skipped, pinned, privateDoc]) {
      expect((await getSource(app, d.id)).spaceId).toBe("personal-ann");
      expect((await sourceRoute(app, d.id))?.verdict).not.toBe("proposed");
    }
    app.config.archive.memberReaders = 50;
    expect((await decideWaitingDocs(app, "ann", [a.id], true)).results[0].ok).toBe(true);
    expect((await getSource(app, a.id)).spaceId).toBe("project-b");
  });

  it("retries an unsure suggestion once when it becomes available, ahead of untouched documents", async () => {
    const app = await setup();
    const a = await upsertSource(app, doc("甲"));
    const unsure = async () => callTool(await archivist(app, a.id), "classify_source", {
      source_id: a.id, hash: (await getSource(app, a.id)).hash, space: "stay", reason: "两个项目都有可能", verdict: "unsure", candidates: ["project-a", "project-b"],
    });
    expect((await unsure()).isError).toBe(false);
    expect(await sweepMemberHoming(app)).toBe(0);
    await setDocCapture(app, "ann", { teamHoming: false });
    const fresh = await upsertSource(app, doc("乙"));
    await setDocCapture(app, "ann", { teamHoming: true });
    await addMember(app, "project-b", "ann", "editor");
    expect(await sweepMemberHoming(app, 1)).toBe(1);
    expect((await sourceRoute(app, a.id))?.pending).toBe(1);
    expect((await sourceRoute(app, fresh.id))?.pending).toBe(0);
    expect((await unsure()).isError).toBe(false);
    expect(await sweepMemberHoming(app, 1)).toBe(1);
    expect((await sourceRoute(app, a.id))?.pending).toBe(0);
    expect((await sourceRoute(app, fresh.id))?.pending).toBe(1);
    await run(app.db, "update source_moves set detail='{}' where source_id=?", a.id);
    expect(await sweepMemberHoming(app)).toBe(1);
    expect((await unsure()).isError).toBe(false);
    expect(await sweepMemberHoming(app)).toBe(0);
  });

  it("counts 300 mapped documents separately from the nightly archive budget", async () => {
    const app = await setup();
    await setMemberHomingSettings(app, "ann", { ask: true });
    const at = new Date().toISOString();
    await run(app.db, "insert into wiki_spaces(id,name,status,target_space,discovered_at) values('kb','团队资料','mapped','project-a',?)", at);
    await run(app.db, `with recursive docs(n) as (values(1) union all select n + 1 from docs where n < 301)
      insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at)
      select 'kb-' || n, 'personal-ann', 'doc', 'https://tenant.larkoffice.com/wiki/' || n, '项目 A', 'h', '正文',
        '{"wikiSpaceId":"kb","documentId":"doc_' || n || '"}', ?, ? from docs`, at, at);
    await setDocCapture(app, "ann", { teamHoming: false });
    const other = await upsertSource(app, doc("未判断"));
    await setDocCapture(app, "ann", { teamHoming: true });
    expect(await sweepMemberHoming(app, 1)).toBe(1);
    expect(await one(app.db, "select count(*) n from source_routes where verdict='proposed'")).toEqual({ n: 300 });
    expect((await sourceRoute(app, other.id))?.pending).toBe(1);
    expect(await sweepMemberHoming(app, 1)).toBe(0);
    expect(await one(app.db, "select count(*) n from source_routes where verdict='proposed'")).toEqual({ n: 301 });
  });

  it("is on once the member may capture into a team space; their Feishu documents wait for the archivist where they are", async () => {
    const app = await setup();
    expect(await teamSpacesFor(app, "ann")).toEqual(["project-a"]);
    expect(await memberHomingOn(app, "ann")).toBe(true);
    // Only reading a team space is not enough.
    expect(await memberHomingOn(app, "bob")).toBe(false);
    const d = await upsertSource(app, doc("对账口径"));
    expect((await getSource(app, d.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, d.id)).toMatchObject({ mode: "fallback", pending: 1 });
    // The member's own 整理 judges it when it reads it; nothing to judge it starts now.
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    // Held by no 整理 for a while, the 归属判断 run takes it, in the member's space.
    expect(await adoptPending(app, 0)).toBe(1);
    const runs = await listRuns(app, { kind: "archive" });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ spaceId: "personal-ann" });
    // Everything else of theirs stays as captured: a chat, a copy carrying other files as they saw them, what is not a Feishu document.
    const chat = await upsertSource(app, { archive: true, spaceId: "personal-ann", kind: "chat", uri: "lark:oc_team", title: "项目 A 群", text: "周会改到周三\n", meta: { chatId: "oc_team", chatKind: "group" } });
    const embedded = await upsertSource(app, doc("带附件", { perReader: true }));
    const web = await upsertSource(app, { ...doc("网页"), meta: { capturedBy: "ann" } });
    for (const s of [chat, embedded, web]) expect(await sourceRoute(app, s.id)).toMatchObject({ mode: "binding", pending: 0 });
    // Nor does someone with no team space to capture into have anything judged.
    const bobs = await upsertSource(app, doc("小波的", {}, "personal-bob"));
    expect(await sourceRoute(app, bobs.id)).toMatchObject({ mode: "binding", pending: 0 });
    // The owner's archive rules do not reach into a member's space.
    await saveArchiveRule(app, { name: "项目文档", description: "", target: "project-b", enabled: true, conditions: { field: "title", op: "contains", value: "项目 A" } });
    const ruled = await upsertSource(app, doc("规则"));
    expect((await getSource(app, ruled.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, ruled.id)).toMatchObject({ mode: "fallback", pending: 1 });
  });

  it("goes only where the member may capture into, and is then the whole space's to read", async () => {
    const app = await setup();
    const [a, b] = await seqMap(["甲", "乙"], (n) => upsertSource(app, doc(n)));
    // A space the member only reads: refused. The archivist's “personal” is where it is, not the owner's space.
    expect((await classify(app, a.id, "project-b")).isError).toBe(true);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
    expect((await classify(app, a.id, "personal")).isError).toBe(false);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 0, verdict: "personal" });
    // “留下，space 填 stay”: the word itself is taken as the space it is in.
    const c = await upsertSource(app, doc("丙"));
    expect((await classify(app, c.id, "stay")).isError).toBe(false);
    expect((await getSource(app, c.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, c.id)).toMatchObject({ pending: 0 });
    // Filed: nobody's Feishu permission is asked about. 小波 only reads 项目 A, has no connection, and reads it.
    const moved = await classify(app, b.id, "project-a");
    expect(moved.text).toMatch(/已归档到 project-a/);
    expect(moved.text).not.toMatch(/飞书里能看/);
    expect(await getSource(app, b.id)).toMatchObject({ spaceId: "project-a", visibility: "space" });
    expect(await sourceVisible(app, "bob", b.id)).toBe(true);
    expect(await sourceRoute(app, b.id)).toMatchObject({ mode: "ai", origin_space: "personal-ann", pending: 0 });
    expect(await one(app.db, "select evidence from source_viewers where source_id = ? and user_id = 'ann'", b.id)).toEqual({ evidence: "captured" });
    const detail = JSON.parse((await one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ?", b.id))!.detail);
    expect(detail).toMatchObject({ member: "ann" });
    expect(detail.byAccess).toBeUndefined();
    // Captured again later, it stays the team's.
    await upsertSource(app, { ...doc("乙"), text: "# 项目 A 乙\n\n改成按订单对账。\n" });
    expect(await all(app.db, "select id from sources where uri = ? and deleted_at is null", doc("乙").uri)).toHaveLength(1);
    expect((await getSource(app, b.id)).spaceId).toBe("project-a");
  });

  it("keeps Feishu's own permission on the document when the member asked for that", async () => {
    const app = await setup();
    // Off unless they turn it on; theirs to set, not the owner's own.
    expect((await docCaptureOf(app, "ann")).teamHoming).toMatchObject({ byAccess: false });
    await setDocCapture(app, "ann", { teamHomingByAccess: true });
    expect((await docCaptureOf(app, "ann")).teamHoming).toMatchObject({ on: true, byAccess: true });
    const d = await upsertSource(app, doc("甲"));
    const moved = await classify(app, d.id, "project-a");
    expect(moved.text).toMatch(/已归档到 project-a.*只有在飞书里能看这篇的人读得到全文/);
    // The document's own property, in a space that does not filter by source permission.
    expect(await getSource(app, d.id)).toMatchObject({ spaceId: "project-a", visibility: "lark-access" });
    expect(JSON.parse((await one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ?", d.id))!.detail)).toMatchObject({ member: "ann", byAccess: true });
    // 小波 is asked when reading it (no answer yet); Feishu's no keeps the text from 小波, its yes shows it.
    expect(await sourceVisible(app, "bob", d.id)).toBe("check");
    await feishuSays(app, d.id, "bob", false);
    expect(await sourceVisible(app, "bob", d.id)).toBe(false);
    await run(app.db, "update source_access set allowed = 1 where source_id = ? and user_id = 'bob'", d.id);
    expect(await sourceVisible(app, "bob", d.id)).toBe(true);
    expect(await sourceVisible(app, "owner", d.id)).toBe(true);
    // Turned off again: what is filed from now on is the space's to read; what was filed keeps its property.
    await setDocCapture(app, "ann", { teamHomingByAccess: false });
    const e = await upsertSource(app, doc("乙"));
    await classify(app, e.id, "project-a");
    expect(await getSource(app, e.id)).toMatchObject({ spaceId: "project-a", visibility: "space" });
    expect((await getSource(app, d.id)).visibility).toBe("lark-access");
  });

  it("is turned off by the owner for everyone or by a member for themselves; documents from before are picked up a batch a night", async () => {
    const app = await setup();
    expect((await docCaptureOf(app, "ann")).teamHoming).toEqual({ on: true, active: true, spaces: ["项目 A"], byAccess: false });
    expect((await docCaptureOf(app, "bob")).teamHoming).toBeUndefined();
    // The member's own switch.
    await setDocCapture(app, "ann", { teamHoming: false });
    expect((await docCaptureOf(app, "ann")).teamHoming).toMatchObject({ on: false, active: false });
    const off = await upsertSource(app, doc("关着时读的"));
    expect(await sourceRoute(app, off.id)).toMatchObject({ mode: "binding", pending: 0 });
    expect(await sweepMemberHoming(app)).toBe(0);
    await setDocCapture(app, "ann", { teamHoming: true });
    // The owner's switch, and automatic moves as a whole.
    app.config.archive = { ...app.config.archive, members: false };
    expect(await memberHomingOn(app, "ann")).toBe(false);
    expect((await docCaptureOf(app, "ann")).teamHoming).toBeUndefined();
    app.config.archive = { ...app.config.archive, members: true, autoMove: false };
    expect(await memberHomingOn(app, "ann")).toBe(false);
    app.config.archive = { ...app.config.archive, autoMove: true };
    // Back on: what was read meanwhile goes to the archivist once, a bounded batch.
    const second = await upsertSource(app, doc("关着时读的二"));
    await run(app.db, "update source_routes set mode = 'binding', reason = '采集入口指定空间', pending = 0, decision_hash = null where source_id = ?", second.id);
    expect(await sweepMemberHoming(app, 1)).toBe(1);
    expect(await sweepMemberHoming(app, 5)).toBe(1);
    expect(await sourceRoute(app, off.id)).toMatchObject({ mode: "fallback", pending: 1 });
    expect(await sourceRoute(app, second.id)).toMatchObject({ mode: "fallback", pending: 1 });
    // Judged once: not queued again.
    expect((await classify(app, off.id, "personal")).isError).toBe(false);
    expect(await sweepMemberHoming(app, 5)).toBe(0);
  });
});
