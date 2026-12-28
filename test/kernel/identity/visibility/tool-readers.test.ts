import { expect, it, vi } from "vitest";
import { callTool, contextToolNames, toolList, type ToolContext } from "../../../../src/agents/tools.ts";
import { setRange } from "../../../../src/context/shared/range.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { recordAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import * as credentials from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { assignRun, readersFor, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { toolCapability } from "../../../../src/kernel/identity/tools.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import * as access from "../../../../src/kernel/identity/visibility/doc-access.ts";
import {
  hiddenPrivateFor, hiddenSourceIdsFor, hitFilterFor, privateFilterFor, readableSourceIdsFor, requireReadableFor,
  sourceReadableFor, spacesWithCapabilityFor, visibleHitsFor,
} from "../../../../src/kernel/identity/visibility/readers.ts";
import { testApp } from "../../../helpers.ts";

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

it("为成员做时不调用仅限本人的数据工具，借登录和切回本人仍能用，切换和渠道工具不受影响", async () => {
  const app = await testApp();
  const member = (await createUser(app, { id: "reader", name: "小林" })).id;
  const rule = { id: "rule_demo", runAs: [member], runAsFor: "member" };
  const { id } = await createRun(app, { kind: "agent", title: "核对", userId: "owner", input: { rule } });
  const calls: Record<string, Record<string, string>> = {
    peer_search: { query: "项目" }, peer_read: { peer: "sample", source: "demo" },
    plugin_query: { collection: "examples" }, learning_progress: {}, read_ledger: { item: "example" },
    list_recordings: {}, read_recording: { id: "demo" },
  };
  // Only the access checks run here. Never reach a peer, a browser or a real plugin.
  const tools = toolList(new Set(Object.keys(calls)));
  const handlers = tools.map(t => vi.spyOn(t, "handler").mockReturnValue("可见"));
  const ctx: ToolContext = {
    app, runId: id, actor: "agent", userId: "owner", spaceId: "personal", spaces: null,
    tools: new Set([...Object.keys(calls), "act_as", "list_lark_chats"]),
  };
  try {
    expect(tools).toHaveLength(Object.keys(calls).length);
    await assignRun(app, id, member);
    const normal = await contextToolNames(ctx);
    for (const name of Object.keys(calls)) expect(normal.has(name), name).toBe(true);
    expect((await callTool(ctx, "plugin_query", calls.plugin_query)).text).toContain("可见");
    for (const handler of handlers) handler.mockClear();

    await assignRun(app, id, member, true);
    for (const [name, args] of Object.entries(calls))
      expect(await callTool(ctx, name, args), name).toMatchObject({ isError: true, deniedCapability: toolCapability(name) });
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
    expect(await contextToolNames(ctx)).toEqual(new Set(["act_as", "list_lark_chats"]));
    expect(await callTool(ctx, "act_as", { user: null })).toMatchObject({ isError: false });
    expect(await contextToolNames(ctx)).toEqual(normal);
    expect((await callTool(ctx, "list_recordings", {})).text).toContain("可见");
  } finally {
    for (const handler of handlers) handler.mockRestore();
    releaseAssignment(id);
    app.db.close();
  }
});

it("查询凭据权限只列双方可见的持有人和申请链接，代办没有记录时不额外预检", async () => {
  const app = await testApp();
  const { id } = await createRun(app, { kind: "agent", title: "核对访问权限", userId: "owner" });
  const methods = vi.spyOn(credentials, "credentialMethods").mockReturnValue([]);
  try {
    const member = (await createUser(app, { id: "reader", name: "小林" })).id;
    await createUser(app, { id: "lender", name: "小王" });
    await createUser(app, { id: "other", name: "小李" });
    const kind = "demo:account";
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)",
      "lender", kind, JSON.stringify({ scope: "members", members: [member] }));
    await recordAccess(app, kind, "example", "lender", true, "demo");
    await recordAccess(app, kind, "example", member, true, "demo");
    await recordAccess(app, kind, "example", "other", false, "demo", "https://example.test/private");
    const ctx: ToolContext = {
      app, runId: id, actor: "agent", userId: "owner", spaceId: "personal", spaces: null, tools: new Set(["who_can"]),
    };
    const query = async (resource: string) => {
      const out = await callTool(ctx, "who_can", { resource, kind });
      expect(out.isError, out.text).toBe(false);
      return JSON.parse(out.text);
    };
    await assignRun(app, id, member);
    expect((await query("example")).applyUrl).toBe("https://example.test/private");
    await assignRun(app, id, member, true);
    const known = await query("example");
    expect(known).toMatchObject({ denied: [], applyUrl: null });
    expect(known.allowed.map((r: { name: string }) => r.name).sort()).toEqual(["小林", "小王"]);
    methods.mockClear();
    expect(await query("unknown")).toMatchObject({ allowed: [], denied: [], applyUrl: null });
    expect(methods).not.toHaveBeenCalled();
    await assignRun(app, id, null);
    expect((await query("example")).denied).toMatchObject([{ name: "小李" }]);
  } finally {
    methods.mockRestore();
    releaseAssignment(id);
    app.db.close();
  }
});
