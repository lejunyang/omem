import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { adoptPending, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { sweepMemberHoming } from "../../../../src/context/sources/intake/member-homing.ts";
import { memberDocs, returnMemberDocs, sendHomingDigests } from "../../../../src/context/sources/intake/member-moves.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { writePage } from "../../../../src/context/wiki/pages/storage.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
type TestApp = Awaited<ReturnType<typeof testApp>>;
/** 小安 and 小波 both edit 项目 A; 小安 also edits 项目 B. */
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  await createUser(app, { name: "小安", id: "ann" });
  await createUser(app, { name: "小波", id: "bob" });
  await addMember(app, "project-a", "ann", "editor");
  await addMember(app, "project-b", "ann", "editor");
  await addMember(app, "project-a", "bob", "editor");
  return app;
}
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});

const doc = (name: string, user = "ann") => ({
  archive: true,
  spaceId: `personal-${user}`,
  kind: "doc" as const,
  uri: `https://tenant.larkoffice.com/docx/${name}`,
  title: `项目 A ${name}`,
  text: `# 项目 A ${name}\n\n按已发货的行对账。\n`,
  meta: { via: "lark-cli", documentId: `doc_${name}`, capturedBy: user },
});
/** A member's document, judged into a team space the way production does it. */
async function filed(app: TestApp, name: string, space = "project-a", user = "ann") {
  const d = await upsertSource(app, doc(name, user));
  await adoptPending(app, 0);
  const r = (await listRuns(app, { kind: "archive" })).find((x) => (x.input.sourceIds as string[]).includes(d.id))!;
  const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: r.spaceId!, spaces: null, tools: null, actor: "agent", role: "archivist" };
  const out = await callTool(ctx, "classify_source", { source_id: d.id, hash: (await getSource(app, d.id)).hash, space, reason: `${name}讲的是团队的对账口径`, verdict: "business" });
  expect(out.isError).toBe(false);
  return d.id;
}
/** A page of a space that cites the source. */
const cite = (app: TestApp, sourceId: string) =>
  writePage(app, "project-a", "recon", { meta: { title: "对账" }, body: `# 对账\n\n按已发货的行对账。[来源](src:${sourceId}#L1-L1)\n` }, { actor: "user", commit: false });
const list = (app: TestApp, user: string, opts: { space?: string; limit?: number; offset?: number } = {}) => memberDocs(app, user, { limit: 50, offset: 0, ...opts });

describe("what a member sees of their documents filed into team spaces", () => {
  it("lists only their own, with where each is now and why; deleted ones are left out; paged and filtered by space", async () => {
    const app = await setup();
    const a = await filed(app, "甲");
    const b = await filed(app, "乙", "project-b");
    const gone = await filed(app, "丙");
    await filed(app, "丁", "project-a", "bob");
    await upsertSource(app, doc("没移过"));
    await deleteSource(app, gone);
    await cite(app, a);
    const mine = await list(app, "ann");
    expect(mine.total).toBe(2);
    expect(mine.items.map((i) => i.id).sort()).toEqual([a, b].sort());
    expect(mine.items.find((i) => i.id === a)).toMatchObject({ title: "项目 A 甲", space: "project-a", spaceName: "项目 A", reason: "甲讲的是团队的对账口径", uri: doc("甲").uri, pages: 1 });
    expect(mine.spaces).toEqual([{ id: "project-a", name: "项目 A", n: 1 }, { id: "project-b", name: "项目 B", n: 1 }]);
    expect(await list(app, "ann", { space: "project-b" })).toMatchObject({ total: 1, items: [{ id: b }] });
    const pages = await seqMap([0, 1], async (offset) => (await list(app, "ann", { limit: 1, offset })).items[0].id);
    expect(pages.sort()).toEqual([a, b].sort());
    expect((await list(app, "bob")).total).toBe(1);
  });

  it("also lists what they captured straight into a space because the knowledge base is filed there, for reading only", async () => {
    const app = await setup();
    await run(app.db, "insert into wiki_spaces(id, name, status, target_space, discovered_at) values('kb1', '项目 A 知识库', 'mapped', 'project-a', ?)", new Date().toISOString());
    const kb = async (name: string, spaceId: string) => (await upsertSource(app, { ...doc(name), spaceId, meta: { ...doc(name).meta, wikiSpaceId: "kb1" } })).id;
    const there = await kb("手册", "project-a");
    // Not filed there by that knowledge base: an import into another space.
    await upsertSource(app, { ...doc("周报"), archive: false, spaceId: "project-b" });
    expect(await list(app, "ann")).toMatchObject({ total: 1, items: [{ id: there, space: "project-a", reason: "所在知识库归到了这个空间", returnable: false }] });
    expect((await list(app, "bob")).total).toBe(0);
    await expect(returnMemberDocs(app, "ann", [there])).rejects.toMatchObject({ status: 403 });
    expect(await sendHomingDigests(app, new Date(Date.now() + 7 * 86400_000))).toBe(0);
  });

  it("moves their own back, one or several, pinned there so no later judgement takes it again", async () => {
    const app = await setup();
    const a = await filed(app, "甲");
    const b = await filed(app, "乙", "project-b");
    await cite(app, a);
    // Theirs to take back without any role in the space it went to.
    await run(app.db, "delete from space_members where space_id = 'project-a' and user_id = 'ann'");
    expect(await returnMemberDocs(app, "ann", [a, b])).toEqual({ results: [{ id: a, ok: true }, { id: b, ok: true }], pages: 1 });
    for (const id of [a, b]) {
      expect((await getSource(app, id)).spaceId).toBe("personal-ann");
      expect(await sourceRoute(app, id)).toMatchObject({ mode: "manual", pending: 0 });
    }
    expect((await list(app, "ann")).total).toBe(0);
    expect(await all(app.db, "select actor, target from audit_events where action = 'source.team_return' order by id")).toEqual([{ actor: "ann", target: `src:${a}` }, { actor: "ann", target: `src:${b}` }]);
    await upsertSource(app, { ...doc("甲"), text: "# 项目 A 甲\n\n改成按订单对账。\n" });
    expect(await sweepMemberHoming(app)).toBe(0);
    await adoptPending(app, 0);
    expect((await getSource(app, a)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, a)).toMatchObject({ mode: "manual", pending: 0 });
  });

  it("leaves the team space free to have a copy of its own: what is captured there later does not land in the member's", async () => {
    const app = await setup();
    const a = await filed(app, "甲");
    await returnMemberDocs(app, "ann", [a]);
    const team = await upsertSource(app, { ...doc("甲", "bob"), spaceId: "project-a", text: "# 项目 A 甲\n\n小波读到的一版。\n" });
    expect(team.id).not.toBe(a);
    expect((await getSource(app, team.id)).spaceId).toBe("project-a");
    expect(await sourceText(app, a)).toContain("按已发货的行对账");
    // Their own next read still finds the one they took back.
    expect((await upsertSource(app, { ...doc("甲"), text: "# 项目 A 甲\n\n改成按订单对账。\n" })).id).toBe(a);
  });

  it("refuses someone else's, and says so when the personal space already has that address", async () => {
    const app = await setup();
    const a = await filed(app, "甲");
    const theirs = await filed(app, "丁", "project-a", "bob");
    await expect(returnMemberDocs(app, "ann", [a, theirs])).rejects.toMatchObject({ status: 403 });
    expect((await getSource(app, a)).spaceId).toBe("project-a");
    await run(app.db, "delete from source_locations where source_id = ?", a);
    await upsertSource(app, { ...doc("甲"), archive: false });
    const out = await returnMemberDocs(app, "ann", [a]);
    expect(out.results).toEqual([{ id: a, ok: false, error: expect.stringContaining("同地址材料") }]);
    expect((await getSource(app, a)).spaceId).toBe("project-a");
  });

  it("answers over HTTP for the person asking", async () => {
    const app = await setup();
    const a = await filed(app, "甲");
    const theirs = await filed(app, "丁", "project-a", "bob");
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      const headers = { authorization: `Bearer ${await createApiToken(app, "ann", "test")}`, "content-type": "application/json" };
      const list = await (await fetch(`${app.baseUrl}/api/me/team-documents`, { headers })).json();
      expect(list).toMatchObject({ total: 1, items: [{ id: a }] });
      const back = (ids: string[]) => fetch(`${app.baseUrl}/api/me/team-documents/return`, { method: "POST", headers, body: JSON.stringify({ ids }) });
      expect((await back([theirs])).status).toBe(403);
      expect(await (await back([a])).json()).toEqual({ results: [{ id: a, ok: true }], pages: 0 });
    } finally {
      await server.close();
    }
  });
});

describe("the weekly note about documents filed into team spaces", () => {
  it("tells only those who had documents moved in the last week, once", async () => {
    const app = await setup();
    await filed(app, "甲");
    await filed(app, "乙", "project-b");
    const old = await filed(app, "丁", "project-a", "bob");
    expect(await sendHomingDigests(app)).toBe(0);
    await run(app.db, "update source_moves set at = ? where source_id = ?", new Date(Date.now() - 30 * 86400_000).toISOString(), old);
    const nextWeek = new Date(Date.now() + 7 * 86400_000);
    expect(await sendHomingDigests(app, nextWeek)).toBe(1);
    expect(await sendHomingDigests(app, nextWeek)).toBe(0);
    expect(await all(app.db, "select user_id, title, link from notifications where title like '%团队空间%'")).toEqual([{ user_id: "ann", title: "上周有 2 篇文档归到了团队空间", link: "#/account?section=team-documents" }]);
  });
});
