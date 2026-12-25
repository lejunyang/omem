import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { getRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll, releaseThreadSession } from "../../../../src/kernel/agent/session/sessions.ts";
import { recoverSessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { MAX_PEOPLE, personOfKey, personSessions } from "../../../../src/kernel/agent/session/person-sessions.ts";
import { getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, updateUser } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";

type Echo = { session: string; turn: number; resumed: boolean; cold: boolean };

describe("per-person agent sessions in one conversation", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-person-sessions-"));
  const prompts = join(home, "prompts.jsonl");
  const deleted = join(home, "deleted.log");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: prompts, FAKE_DELETE_LOG: deleted } }] },
    sessions: { mergeMs: 0, liveMinutes: 5, maxLive: 4, maxTurns: 40, idleHours: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    await releaseAll();
    await server.close();
  });
  const a = await createUser(app, { id: "member-a", name: "小王" });
  const b = await createUser(app, { id: "member-b", name: "小林" });
  const c = await createUser(app, { id: "member-c", name: "小周" });
  const group = { channel: "lark", chatId: "oc_people", isGroup: true };
  let n = 0;
  const ask = async (userId: string | undefined, text: string) => {
    const r = await receive(app, { ...group, userId: userId ?? "owner", externalMessageId: `om_p${++n}`, text });
    const done = await waitForRun(app, r.runId!);
    expect(done.error).toBeNull();
    const echo = JSON.parse(String(((await getRun(app, r.runId!)).output as { answer: string }).answer)) as Echo;
    const prompt = readFileSync(prompts, "utf8").trimEnd().split("\n").map((line): string => JSON.parse(line)).find((p) => p.includes(`msg:${r.messageId}`)) ?? "";
    return { ...echo, prompt, threadId: r.thread.id };
  };
  const rows = (threadId: string) => all<{ person: string; session_key: string; agent_session: string }>(app.db, "select person, session_key, agent_session from conversation_sessions where conversation_id = ? order by person", threadId);
  const wasDeleted = (id: string) => existsSync(deleted) && readFileSync(deleted, "utf8").split("\n").includes(id);

  let threadId = "";
  const sessions: Record<string, string> = {};

  it("A, B, A: A's second turn resumes A's own session with what B asked and was told in between", async () => {
    const a1 = await ask(a.id, "A 的第一个问题");
    threadId = a1.threadId;
    expect(a1).toMatchObject({ cold: true, resumed: false });
    const b1 = await ask(b.id, "B 想知道退款规则");
    expect(b1.threadId).toBe(threadId);
    expect(b1.session).not.toBe(a1.session);
    const a2 = await ask(a.id, "A 接着问");
    expect(a2).toMatchObject({ session: a1.session, resumed: true, cold: false });
    expect(a2.prompt).toContain("# 你上一轮之后会话里的其他消息");
    expect(a2.prompt).toContain("B 想知道退款规则");
    // B's reply (the fake agent echoes its session id) is part of what A's session is told.
    expect(a2.prompt).toContain(b1.session);
    // A's own earlier question is already in A's session.
    expect(a2.prompt.split("# 你上一轮之后会话里的其他消息")[1]).not.toContain("A 的第一个问题");
    // B again, right after A: B's own session, told what A asked.
    const b2 = await ask(b.id, "B 再问一句");
    expect(b2).toMatchObject({ session: b1.session, resumed: true });
    expect(b2.prompt).toContain("A 接着问");
    // Nobody else spoke: no block.
    const b3 = await ask(b.id, "B 第三句");
    expect(b3.session).toBe(b1.session);
    expect(b3.prompt).not.toContain("# 你上一轮之后会话里的其他消息");
    Object.assign(sessions, { a: a1.session, b: b1.session });
  }, 90000);

  it("the owner is a person too, and owner and member keys never cross", async () => {
    const o1 = await ask(undefined, "本人在群里问");
    expect([sessions.a, sessions.b]).not.toContain(o1.session);
    expect(o1.resumed).toBe(false);
    sessions.owner = o1.session;
    const kept = await rows(threadId);
    expect(kept.map((r) => r.person)).toEqual(["member-a", "member-b", "owner"]);
    for (const r of kept) {
      expect(personOfKey(r.session_key)).toBe(r.person);
      expect(r.agent_session).toBe(sessions[r.person === "owner" ? "owner" : r.person === "member-a" ? "a" : "b"]);
    }
    // The conversation's own columns copy the latest entry.
    expect(await getThread(app, threadId)).toMatchObject({ agentSession: o1.session });
    const a3 = await ask(a.id, "A 回来了");
    expect(a3.session).toBe(sessions.a);
    expect(a3.prompt).toContain("本人在群里问");
  }, 90000);

  it(`a ${MAX_PEOPLE + 1}th person pushes out the least recently used one, whose backend session is deleted`, async () => {
    // Recency now: B (oldest), owner, A.
    const c1 = await ask(c.id, "C 第一次来");
    expect((await rows(threadId)).map((r) => r.person)).toEqual(["member-a", "member-c", "owner"]);
    await expect.poll(() => wasDeleted(sessions.b), { timeout: 15000 }).toBe(true);
    for (const s of [sessions.a, sessions.owner, c1.session]) expect(wasDeleted(s)).toBe(false);
    sessions.c = c1.session;
    // B comes back: a new session started from the conversation's background.
    const b4 = await ask(b.id, "B 回来了");
    expect(b4).toMatchObject({ cold: true, resumed: false });
    expect(b4.session).not.toBe(sessions.b);
    sessions.b = b4.session;
    // That pushed out the owner (least recently used now).
    expect((await rows(threadId)).map((r) => r.person)).toEqual(["member-a", "member-b", "member-c"]);
    await expect.poll(() => wasDeleted(sessions.owner), { timeout: 15000 }).toBe(true);
  }, 90000);

  it("a disabled member's session is neither continued nor kept", async () => {
    await updateUser(app, c.id, { disabled: true });
    expect((await personSessions(app, await getThread(app, threadId))).map((e) => e.person)).toEqual(["member-b", "member-a"]);
    await recoverSessionCleanup(app, () => {});
    expect(wasDeleted(sessions.c)).toBe(true);
    expect(wasDeleted(sessions.a)).toBe(false);
  }, 60000);

  it("a reset (/compact) clears every person's session, and the sweep deletes them on the backend", async () => {
    const reply = await receive(app, { userId: "owner", ...group, externalMessageId: `om_p${++n}`, text: "/compact" });
    expect(reply.reply).toMatch(/新的 Agent 会话/);
    expect(await rows(threadId)).toEqual([]);
    expect(await getThread(app, threadId)).toMatchObject({ agentSession: null, agentTurns: 0 });
    await recoverSessionCleanup(app, () => {});
    expect(wasDeleted(sessions.a)).toBe(true);
    expect(wasDeleted(sessions.b)).toBe(true);
    const a5 = await ask(a.id, "A 在压缩之后");
    expect(a5).toMatchObject({ cold: true, resumed: false });
  }, 90000);

  it("a conversation saved before per-person sessions keeps its one session for whoever its key names", async () => {
    const first = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_legacy", text: "旧会话第一句" });
    await waitForRun(app, first.runId!);
    const before = JSON.parse(String(((await getRun(app, first.runId!)).output as { answer: string }).answer)) as Echo;
    // As an older version left it: only the conversation's own columns.
    await run(app.db, "delete from conversation_sessions where conversation_id = ?", first.thread.id);
    await releaseThreadSession(first.thread.id);
    const next = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_legacy", text: "旧会话第二句" });
    await waitForRun(app, next.runId!);
    const after = JSON.parse(String(((await getRun(app, next.runId!)).output as { answer: string }).answer)) as Echo;
    expect(after).toMatchObject({ session: before.session, resumed: true });
    expect((await rows(first.thread.id)).map((r) => r.person)).toEqual(["owner"]);
  }, 60000);
});
