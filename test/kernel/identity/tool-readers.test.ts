import { expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setRange } from "../../../src/context/shared/range.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { assignRun, readersFor, releaseAssignment } from "../../../src/kernel/identity/run-subjects.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import * as access from "../../../src/kernel/identity/visibility/doc-access.ts";
import {
  hiddenPrivateFor, hiddenSourceIdsFor, hitFilterFor, privateFilterFor, readableSourceIdsFor, requireReadableFor,
  sourceReadableFor, spacesWithCapabilityFor, visibleHitsFor,
} from "../../../src/kernel/identity/visibility/readers.ts";
import { testApp } from "../../helpers.ts";

it("一次工具调用只用开始时的读者，下一次重新核对成员、空间和运行范围", async () => {
  const app = await testApp();
  const { id } = await createRun(app, { kind: "agent", title: "核对规则", userId: "owner" });
  try {
    app.config.members.ownerSeesPersonal = false;
    const member = (await createUser(app, { id: "reader", name: "小林" })).id;
    const other = (await createUser(app, { id: "reviewer", name: "小王" })).id;
    for (const space of ["shared", "internal", "outside"]) await createSpace(app, { id: space, name: space });
    await addMember(app, "shared", member);
    await addMember(app, "outside", member);
    await addMember(app, "internal", other);
    const ctx: ToolContext = {
      app, runId: id, actor: "agent", userId: "owner", spaceId: "shared",
      spaces: ["shared", "internal", personalSpaceId(member)], tools: new Set(["list_spaces"]),
    };
    const list = async () => (await callTool(ctx, "list_spaces", {})).text;
    const own = await list();
    expect(own).toContain("internal");
    expect(own).not.toMatch(/outside|personal-reader/);
    await assignRun(app, id, member);
    expect(await list()).toBe(own);

    await assignRun(app, id, member, true);
    const pending = callTool(ctx, "omem_call", { tool: "list_spaces" });
    releaseAssignment(id);
    const result = await pending;
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("shared");
    expect(result.text).not.toMatch(/internal|outside|personal-reader/);
    expect(await list()).toBe(own);

    await assignRun(app, id, other, true);
    expect(await list()).toContain("internal");
    expect(await list()).not.toContain("shared");
    await removeMember(app, "internal", other);
    expect(await callTool(ctx, "list_spaces", {})).toMatchObject({ isError: true, deniedCapability: "sources.view" });
    await assignRun(app, id, null);
    expect(await list()).toBe(own);
    expect(readersFor(ctx)).toEqual(["owner"]);
  } finally {
    releaseAssignment(id);
    app.db.close();
  }
});

it("共同读取按双方权限过滤受限材料、仅私下内容和分享条目，未核实的飞书文档不联网也不透露标题", async () => {
  const app = await testApp();
  const canView = vi.fn(async () => true);
  const channel = vi.spyOn(access, "docAccessOf").mockReturnValue({ channel: "lark", canView });
  try {
    const member = (await createUser(app, { id: "reader", name: "小林" })).id;
    const readers = ["owner", member];
    const team = (await createSpace(app, { id: "team", name: "项目 A" })).id;
    await addMember(app, team, member);
    const own = personalSpaceId(member);
    const source = async (spaceId: string, title: string, documentId?: string) =>
      (await upsertSource(app, { spaceId, title, text: title, uri: `note:${title}`, kind: documentId ? "doc" : "note", meta: { documentId } })).id;
    const shared = await source(team, "共同可见");
    const restricted = await source(team, "仅发起人可见");
    const pending = await source(team, "等待核实", "doc_pending");
    const personal = await source(own, "成员私密");
    const privateOwner = await source("personal", "本人私密");
    await setVisibility(app, restricted, "restricted");
    await setVisibility(app, pending, "lark-access");
    await setRange(app, member, "source", personal, "private");
    await setRange(app, "owner", "source", privateOwner, "private");
    const ids = [shared, restricted, pending, personal, privateOwner];
    expect(await readableSourceIdsFor(app, readers, ids)).toEqual(new Set([shared]));
    expect(await hiddenSourceIdsFor(app, readers, team)).toEqual(new Set([restricted, pending]));
    expect(await hiddenPrivateFor(app, readers, "source", ids)).toEqual(new Set([personal, privateOwner]));
    const p = await privateFilterFor(app, readers, "s");
    expect(await all(app.db, `select id from sources s where ${p.sql} and id in (?,?)`, ...p.params, personal, privateOwner)).toEqual([]);
    expect(await sourceReadableFor(app, [member], personal)).toBe(true);
    expect(await sourceReadableFor(app, ["owner"], restricted)).toBe(true);
    for (const id of [restricted, pending, personal, privateOwner]) {
      await expect(requireReadableFor(app, readers, id)).rejects.toMatchObject({ status: 403 });
    }

    const entryOf = (id: string) => id === "entry" ? { originalId: restricted, entrySpaceId: team } : null;
    const filter = await hitFilterFor(app, readers, entryOf);
    const hits = [shared, restricted, pending, "entry"].map(sourceId => ({ sourceId, spaceId: team, snippet: "段落" }));
    const visible = () => visibleHitsFor(app, readers, hits, entryOf);
    expect(await filter!(shared)).toBe(true);
    expect(await filter!("entry")).toBe(false);
    expect(await filter!(pending)).toBe(false);
    expect(await visible()).toEqual([hits[0]]);
    expect(canView).not.toHaveBeenCalled();

    await setVisibility(app, restricted, "restricted", [member]);
    await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,1,?)", pending, member, new Date().toISOString());
    expect(await visible()).toEqual(hits);
    expect(await hiddenSourceIdsFor(app, readers, team)).toEqual(new Set());
    expect(await readableSourceIdsFor(app, readers, ids)).toEqual(new Set([shared, restricted, pending]));
    expect(await sourceReadableFor(app, readers, pending)).toBe(true);
    expect(canView).not.toHaveBeenCalled();
    app.config.members.ownerSeesPersonal = false;
    expect(await spacesWithCapabilityFor(app, readers, "sources.view")).not.toContain(own);
    await removeMember(app, team, member);
    expect(await readableSourceIdsFor(app, readers, ids)).toEqual(new Set());
    expect(await visible()).toEqual([]);
  } finally {
    channel.mockRestore();
    app.db.close();
  }
});
