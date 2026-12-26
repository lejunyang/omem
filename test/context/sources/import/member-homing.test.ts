import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { docCaptureOf, setDocCapture } from "../../../../src/adapters/channels/lark/docs/lark-doc-filter.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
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

describe("a member's documents becoming team knowledge", () => {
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
