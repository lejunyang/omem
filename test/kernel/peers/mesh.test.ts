import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { serviceAccount, setShares, shareInvite, subscribe } from "../../../src/kernel/peers/federation.ts";
import { contextToolNames } from "../../../src/kernel/tools/catalog.ts";
import { withConsultation } from "../../../src/kernel/identity/consultation.ts";
import { accessibleSpaces } from "../../../src/core/users.ts";
import { askPeerAgent, fedAnswer, knownCards, meshAgents, meshNote, nodeCard, refreshCards, setGrants } from "../../../src/kernel/peers/mesh.ts";
import { addPeer } from "../../../src/kernel/peers/peers.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { getSource } from "../../../src/context/sources/store.ts";
import { importText } from "../../../src/context/sources/import.ts";

/** Two servers (docs/v2/kernel/mesh.md): B learns what A has from A's card and asks one of A's Agents. */
describe("several omem working together", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-mesh-a-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-mesh-b-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "server-a" } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "server-b" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await a.server.close();
    await b.server.close();
  });
  const A = a.app;
  const B = b.app;

  await createSpace(A, { id: "handbook", name: "手册", description: "报销和差旅制度" });
  await createSpace(A, { id: "secret", name: "保密" });
  const doc = await importText(A, "handbook", { title: "报销制度", text: "# 报销制度\n\n差旅报销在出差结束后 30 天内提交。\n住宿标准一线城市每晚 600 元。", kind: "doc" });
  const hidden = await importText(A, "secret", { title: "未共享", text: "仅授权读者可见", kind: "doc" });
  // A's Agent (the real ACP path) checks both sources over MCP before it answers.
  A.config.agents.default = "fake";
  A.config.agents.profiles = [
    agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {
      FAKE_MODE: "search-log",
      FAKE_SEARCH_STEPS: JSON.stringify([
        { name: "read_source", arguments: { source: doc.id }, expectText: "差旅报销" },
        { name: "read_source", arguments: { source: hidden.id }, expectError: true },
      ]),
      FAKE_SEARCH_ANSWER: `一线城市每晚 600 元（[报销制度](src:${doc.id}#L4)）。`,
    } }),
    // Known how to start, not installed on this machine.
    agentProfileSchema.parse({ id: "absent", transport: "acp", command: "omem-no-such-agent-command" }),
  ];

  let svc = "";
  it("a node's card shows another server only what it was granted; the owner's own device sees everything", async () => {
    const r = await shareInvite(A, { label: "server-b", shares: [{ space: "handbook", mode: "query", kinds: ["wiki", "memory", "doc"] }], url: A.baseUrl! });
    svc = r.userId;
    await addPeer(B, r.code);
    // Nothing granted beyond the space: no Agents, no AI, no assistants on the card.
    expect(await nodeCard(A, svc)).toMatchObject({ node: "server-a", spaces: [{ id: "handbook", name: "手册", description: "报销和差旅制度", mode: "query" }] });
    expect((await nodeCard(A, svc)).agents).toBeUndefined();
    await setGrants(A, svc, [{ kind: "agent", name: "assistant", daily: 1 }]);
    expect((await nodeCard(A, svc)).agents).toEqual([expect.objectContaining({ name: "assistant", daily: 1 })]);
    expect((await nodeCard(A, svc)).ai).toBeUndefined();
    // The owner's own device.
    const own = await nodeCard(A, "owner");
    expect(own.spaces!.map((s) => s.id)).toEqual(expect.arrayContaining(["handbook", "secret"]));
    expect(own.ai!.map((x) => x.id)).toContain("fake");
    // Only what is installed here can be borrowed.
    expect(own.ai!.map((x) => x.id)).not.toContain("absent");
    await expect(() => setGrants(A, "owner", [])).rejects.toThrow(/服务账号/);
  });

  it("the other node keeps the card and tells its assistant who is out there", async () => {
    expect(await meshNote(B)).toBe("");
    const cards = await refreshCards(B);
    expect(cards).toEqual([expect.objectContaining({ peer: "server-a", card: expect.objectContaining({ node: "server-a" }) })]);
    const note = await meshNote(B);
    expect(note).toContain("「server-a」");
    expect(note).toContain("assistant@server-a");
    expect(note).toContain("（共享的空间：手册）");
    // The Agents themselves are in list_agents, not in every prompt.
    expect(note).not.toContain("可以请教的 Agent");
    expect(await meshAgents(B)).toContain("assistant@server-a");
    expect(await knownCards(B)).toHaveLength(1);
    // A node that did not answer the last look is not offered to the assistant; list_agents marks it.
    const key = "mesh_card:server-a";
    const kept = (await one<{ value: string }>(B.db, "select value from kv where key = ?", key))!.value;
    await run(B.db, "update kv set value = ? where key = ?", JSON.stringify({ ...JSON.parse(kept), error: "connect ECONNREFUSED" }), key);
    expect(await meshNote(B)).toBe("");
    expect(await meshAgents(B)).toContain("这会儿连不上");
    await run(B.db, "update kv set value = ? where key = ?", kept, key);
  });

  it("同一服务账号的并行请教不共用权限，结束或撤权后工具立即失效", async () => {
    const userId = await serviceAccount(A, "reader");
    const names = (runId: string, spaceId: string) => contextToolNames({
      app: A, userId, runId, spaceId, spaces: [spaceId], actor: "agent", tools: new Set(["read_source", "remember"]),
    });
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    let allowed = ["handbook"];
    const first = withConsultation(A, userId, () => allowed, async bind => {
      bind("first");
      await done;
    });
    try {
      expect(await accessibleSpaces(A, userId)).toEqual([]);
      await withConsultation(A, userId, () => ["secret"], async bind => {
        bind("second");
        expect(await names("first", "handbook")).toEqual(new Set(["read_source"]));
        expect(await names("second", "secret")).toEqual(new Set(["read_source"]));
        expect(await names("first", "secret")).toEqual(new Set());
        expect(await names("other", "secret")).toEqual(new Set());
        allowed = [];
        expect(await names("first", "handbook")).toEqual(new Set());
      });
      expect(await names("second", "secret")).toEqual(new Set());
    } finally {
      finish();
      await first;
    }
  });

  it("asks an Agent of the other node: it runs there read-only, and what it cites opens here", async () => {
    await subscribe(B, { peer: "server-a", remoteSpace: "handbook", mode: "query" });
    const r = await askPeerAgent(B, "server-a", "assistant", "一线城市住宿标准是多少？", { runId: "r-local", asker: "主助手", pollMs: 200 });
    expect(r.answer).toContain("600 元");
    expect(r.landed).toBe(1);
    const local = /src:([\w-]+)#L4/.exec(r.answer)![1];
    expect(local).not.toBe(doc.id);
    expect((await getSource(B, local)).title).toBe("报销制度");
    // On A: a run of its own, by B's service account, saying where it came from.
    const run = (await one<{ user_id: string; trigger: string; input: string; status: string; scope: string }>(A.db,
      "select user_id,beneficiary_id,identity_id,payer_id,scope,trigger,input,status from runs where id = ?", r.remoteRun))!;
    expect(run).toMatchObject({ user_id: svc, beneficiary_id: svc, identity_id: svc, payer_id: "owner", status: "done" });
    expect(JSON.parse(run.scope)).toEqual(["handbook"]);
    expect(await accessibleSpaces(A, svc)).toEqual([]);
    await expect(() => fedAnswer(A, "owner", r.remoteRun)).rejects.toThrow("没有这次请教");
    await updateSpace(A, "handbook", { settings: { local: true } });
    await expect(() => fedAnswer(A, svc, r.remoteRun)).rejects.toThrow("没有这次请教");
    await updateSpace(A, "handbook", { settings: { local: false } });
    await setShares(A, svc, [{ space: "secret" }]);
    await expect(() => fedAnswer(A, svc, r.remoteRun)).rejects.toThrow("没有这次请教");
    await setShares(A, svc, [{ space: "handbook", mode: "query", kinds: ["wiki", "memory", "doc"] }]);
    await setGrants(A, svc, []);
    await expect(() => fedAnswer(A, svc, r.remoteRun)).rejects.toThrow("没有这次请教");
    await setGrants(A, svc, [{ kind: "agent", name: "assistant", daily: 1 }]);
    expect(JSON.parse(run.trigger)).toMatchObject({ via: "peer", by: { key: `user:${svc}` } });
    expect(JSON.parse(run.input)).toMatchObject({ role: "guest", fedAsk: { agent: "assistant", node: svc, run: "r-local", asker: "主助手" } });
    // The daily limit of the grant, and an Agent that was not granted.
    await expect(askPeerAgent(B, "server-a", "assistant", "再问一次", { pollMs: 200 })).rejects.toThrow(/次数用完了/);
    await expect(askPeerAgent(B, "server-a", "researcher", "你好", { pollMs: 200 })).rejects.toThrow(/没有开放/);
  });
});

describe("lending an AI backend to another person's server", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "omem-lend-a-"));
  const homeB = mkdtempSync(join(tmpdir(), "omem-lend-b-"));
  writeFileSync(join(homeA, "config.json"), JSON.stringify({ node: { id: "lender" }, agents: { profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] }] } }));
  writeFileSync(join(homeB, "config.json"), JSON.stringify({ node: { id: "borrower" } }));
  const a = await boot(await readyHome(homeA), { port: 0, quiet: true, background: false });
  const b = await boot(await readyHome(homeB), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await b.server.close();
    await a.server.close();
  });
  const A = a.app;
  const B = b.app;
  await createSpace(A, { id: "handbook", name: "手册" });

  it("opens the backend only with a grant, within its uses a day, and says on the card what is left", async () => {
    const { lendAllowed, lentByOthers, localOnly } = await import("../../../src/kernel/peers/mesh.ts");
    const { connectAcp } = await import("../../../src/kernel/peers/peer-acp.ts");
    const r = await shareInvite(A, { label: "borrower", shares: [{ space: "handbook", mode: "query" }], url: A.baseUrl! });
    await addPeer(B, r.code);
    // Not lent: the connection is refused with the reason.
    await expect(connectAcp(B, "lender", "fake")).rejects.toThrow();
    await setGrants(A, r.userId, [{ kind: "ai", name: "fake", daily: 2 }]);
    const status = await b.server.inject({ method: "GET", url: "/api/peers/lender/status" });
    expect(status.json()).toMatchObject({ online: true, version: null, agents: [{ id: "fake" }] });
    expect((await nodeCard(A, r.userId)).ai).toEqual([expect.objectContaining({ id: "fake", daily: 2, left: 2 })]);
    const first = await connectAcp(B, "lender", "fake");
    first.socket.destroy();
    expect((await nodeCard(A, r.userId)).ai![0].left).toBe(1);
    expect(await lendAllowed(A, r.userId, "fake")).toEqual({ ok: true });
    expect(await lendAllowed(A, r.userId, "fake")).toMatchObject({ ok: false, reason: expect.stringContaining("次数用完了") });
    await expect(connectAcp(B, "lender", "fake")).rejects.toThrow();

    // The borrower: a backend of someone else's server (its card says how it sees us), never used for a space kept on this machine.
    await refreshCards(B);
    expect((await knownCards(B))[0].card).toMatchObject({ as: "service" });
    expect(await lentByOthers(B, { peer: { id: "lender" } })).toBe(true);
    expect(await lentByOthers(B, {})).toBe(false);
    await createSpace(B, { id: "diary", name: "日记" });
    expect(await localOnly(B, "diary")).toBe(false);
    await updateSpace(B, "diary", { settings: { local: true } });
    expect(await localOnly(B, "diary")).toBe(true);
    // Nor shared with anyone.
    await createSpace(A, { id: "private-notes", name: "私人笔记" });
    await updateSpace(A, "private-notes", { settings: { local: true } });
    await expect(() => setShares(A, r.userId, [{ space: "private-notes" }])).rejects.toThrow(/仅本机/);
  }, 60_000);
});
