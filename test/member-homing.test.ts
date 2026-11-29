import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { listRuns } from "../src/agents/runs.ts";
import { docCaptureOf, setDocCapture } from "../src/channels/lark-doc-filter.ts";
import { all, one, run } from "../src/core/db.ts";
import { createSpace, updateSpace } from "../src/core/spaces.ts";
import { addMember, createUser } from "../src/core/users.ts";
import { saveArchiveRule, sourceRoute } from "../src/sources/archive.ts";
import { memberHomingOn, sweepMemberHoming, teamSpacesFor } from "../src/sources/member-homing.ts";
import { getSource, upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
/** 小安 edits 项目 A and only reads 项目 B; 小波 reads 项目 A. */
function setup() {
  const app = testApp();
  apps.push(app);
  createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  createUser(app, { name: "小安", id: "ann" });
  createUser(app, { name: "小波", id: "bob" });
  addMember(app, "project-a", "ann", "editor");
  addMember(app, "project-b", "ann", "reader");
  addMember(app, "project-a", "bob", "reader");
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
const feishuSays = (app: ReturnType<typeof testApp>, sourceId: string, user: string, allowed: boolean) =>
  run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?,?,?,?)", sourceId, user, allowed ? 1 : 0, new Date().toISOString());
const archivist = (app: ReturnType<typeof testApp>, sourceId: string): ToolContext => {
  const r = listRuns(app, { kind: "archive" }).find((x) => (x.input.sourceIds as string[]).includes(sourceId))!;
  return { app, runId: r.id, spaceId: r.spaceId!, spaces: null, tools: null, actor: "agent", role: "archivist" };
};
const classify = (app: ReturnType<typeof testApp>, id: string, space: string) =>
  callTool(archivist(app, id), "classify_source", { source_id: id, hash: getSource(app, id).hash, space, reason: "讲的是项目 A 的对账口径", verdict: space.startsWith("personal") ? "personal" : "business" });

describe("a member's documents becoming team knowledge", () => {
  it("is on once the member may capture into a team space; their Feishu documents wait for the archivist where they are", () => {
    const app = setup();
    expect(teamSpacesFor(app, "ann")).toEqual(["project-a"]);
    expect(memberHomingOn(app, "ann")).toBe(true);
    // Only reading a team space is not enough.
    expect(memberHomingOn(app, "bob")).toBe(false);
    const d = upsertSource(app, doc("对账口径"));
    expect(getSource(app, d.id).spaceId).toBe("personal-ann");
    expect(sourceRoute(app, d.id)).toMatchObject({ mode: "fallback", pending: 1 });
    const runs = listRuns(app, { kind: "archive" });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ spaceId: "personal-ann" });
    // Everything else of theirs stays as captured: a chat, a copy carrying other files as they saw them, what is not a Feishu document.
    const chat = upsertSource(app, { archive: true, spaceId: "personal-ann", kind: "chat", uri: "lark:oc_team", title: "项目 A 群", text: "周会改到周三\n", meta: { chatId: "oc_team", chatKind: "group" } });
    const embedded = upsertSource(app, doc("带附件", { perReader: true }));
    const web = upsertSource(app, { ...doc("网页"), meta: { capturedBy: "ann" } });
    for (const s of [chat, embedded, web]) expect(sourceRoute(app, s.id)).toMatchObject({ mode: "binding", pending: 0 });
    // Nor does someone with no team space to capture into have anything judged.
    const bobs = upsertSource(app, doc("小波的", {}, "personal-bob"));
    expect(sourceRoute(app, bobs.id)).toMatchObject({ mode: "binding", pending: 0 });
    // The owner's archive rules do not reach into a member's space.
    saveArchiveRule(app, { name: "项目文档", description: "", target: "project-b", enabled: true, conditions: { field: "title", op: "contains", value: "项目 A" } });
    const ruled = upsertSource(app, doc("规则"));
    expect(getSource(app, ruled.id).spaceId).toBe("personal-ann");
    expect(sourceRoute(app, ruled.id)).toMatchObject({ mode: "fallback", pending: 1 });
  });

  it("goes only where the member may capture into, and only when everyone reading that space may view it in Feishu", async () => {
    const app = setup();
    const [a, b, c, d] = ["甲", "乙", "丙", "丁"].map((n) => upsertSource(app, doc(n)));
    // A space the member only reads: refused. The archivist's “personal” is where it is, not the owner's space.
    expect((await classify(app, a.id, "project-b")).isError).toBe(true);
    expect(getSource(app, a.id).spaceId).toBe("personal-ann");
    expect((await classify(app, a.id, "personal")).isError).toBe(false);
    expect(getSource(app, a.id).spaceId).toBe("personal-ann");
    expect(sourceRoute(app, a.id)).toMatchObject({ pending: 0, verdict: "personal" });
    // 小波 reads 项目 A and cannot be asked (no connection): the document stays, with the reason.
    const unknown = await classify(app, b.id, "project-a");
    expect(unknown.isError).toBe(false);
    expect(unknown.text).toMatch(/没有归过去.*核对不了 小波/);
    expect(getSource(app, b.id).spaceId).toBe("personal-ann");
    expect(sourceRoute(app, b.id)).toMatchObject({ pending: 0, verdict: "unsure", suggested: JSON.stringify(["project-a"]) });
    // Feishu says 小波 may not view it: it stays.
    feishuSays(app, c.id, "bob", false);
    expect((await classify(app, c.id, "project-a")).text).toMatch(/小波 在飞书里看不了/);
    expect(getSource(app, c.id).spaceId).toBe("personal-ann");
    // Feishu says 小波 may: it becomes the team's, with who brought it in and why.
    feishuSays(app, d.id, "bob", true);
    const moved = await classify(app, d.id, "project-a");
    expect(moved.text).toMatch(/已归档到 project-a/);
    expect(getSource(app, d.id).spaceId).toBe("project-a");
    expect(sourceRoute(app, d.id)).toMatchObject({ mode: "ai", origin_space: "personal-ann", pending: 0 });
    expect(one(app.db, "select evidence from source_viewers where source_id = ? and user_id = 'ann'", d.id)).toEqual({ evidence: "captured" });
    expect(JSON.parse(one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ?", d.id)!.detail)).toMatchObject({ member: "ann" });
    // Captured again later, it stays the team's.
    upsertSource(app, { ...doc("丁"), text: "# 项目 A 丁\n\n改成按订单对账。\n" });
    expect(all(app.db, "select id from sources where uri = ? and deleted_at is null", doc("丁").uri)).toHaveLength(1);
    expect(getSource(app, d.id).spaceId).toBe("project-a");
  });

  it("needs no asking in a space that filters by source permission", async () => {
    const app = setup();
    updateSpace(app, "project-a", { settings: { larkAccess: true } });
    const d = upsertSource(app, doc("甲"));
    expect((await classify(app, d.id, "project-a")).text).toMatch(/已归档到 project-a/);
    expect(getSource(app, d.id).spaceId).toBe("project-a");
  });

  it("is turned off by the owner for everyone or by a member for themselves; documents from before are picked up a batch a night", async () => {
    const app = setup();
    expect(docCaptureOf(app, "ann").teamHoming).toEqual({ on: true, active: true, spaces: ["项目 A"] });
    expect(docCaptureOf(app, "bob").teamHoming).toBeUndefined();
    // The member's own switch.
    await setDocCapture(app, "ann", { teamHoming: false });
    expect(docCaptureOf(app, "ann").teamHoming).toMatchObject({ on: false, active: false });
    const off = upsertSource(app, doc("关着时读的"));
    expect(sourceRoute(app, off.id)).toMatchObject({ mode: "binding", pending: 0 });
    expect(await sweepMemberHoming(app)).toBe(0);
    await setDocCapture(app, "ann", { teamHoming: true });
    // The owner's switch, and automatic moves as a whole.
    app.config.archive = { ...app.config.archive, members: false };
    expect(memberHomingOn(app, "ann")).toBe(false);
    expect(docCaptureOf(app, "ann").teamHoming).toBeUndefined();
    app.config.archive = { ...app.config.archive, members: true, autoMove: false };
    expect(memberHomingOn(app, "ann")).toBe(false);
    app.config.archive = { ...app.config.archive, autoMove: true };
    // Back on: what was read meanwhile goes to the archivist once, a bounded batch.
    const second = upsertSource(app, doc("关着时读的二"));
    run(app.db, "update source_routes set mode = 'binding', reason = '采集入口指定空间', pending = 0, decision_hash = null where source_id = ?", second.id);
    expect(await sweepMemberHoming(app, 1)).toBe(1);
    expect(await sweepMemberHoming(app, 5)).toBe(1);
    expect(sourceRoute(app, off.id)).toMatchObject({ mode: "fallback", pending: 1 });
    expect(sourceRoute(app, second.id)).toMatchObject({ mode: "fallback", pending: 1 });
    // Judged once: not queued again.
    expect((await classify(app, off.id, "personal")).isError).toBe(false);
    expect(await sweepMemberHoming(app, 5)).toBe(0);
  });
});
