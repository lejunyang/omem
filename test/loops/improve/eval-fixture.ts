import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, vi } from "vitest";
import { createRun, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, ensureConversation } from "../../../src/kernel/agent/session/threads.ts";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp as makeTestApp } from "../../helpers.ts";

// File writes without creating library Git history.
vi.mock("../../../src/core/git.ts", async (original) => ({ ...await original<typeof import("../../../src/core/git.ts")>(), ensureLibraryRepo: () => {}, commitLibrary: () => null }));

export const cleanupApps: App[] = [];
export async function testApp() { const app = await makeTestApp(); cleanupApps.push(app); return app; }
afterAll(async () => {
  stopWorker();
  for (const app of cleanupApps) app.db.close();
  await new Promise((r) => setTimeout(r, 500));
  for (const app of cleanupApps) {
    try { rmSync(app.home, { recursive: true, force: true }); }
    catch { console.log(`Temporary test directory awaiting process exit: ${app.home}`); }
  }
}, 60000);

export const win = process.platform === "win32";
export const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const FAKE = { id: "fake", transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 600_000 };

/** An answered question an hour ago (or `minutesAgo`), as the conversation and the run record it. */
export async function pastAsk(app: App, question: string, answer: string, opts: { minutesAgo?: number; conv?: string; meta?: Record<string, unknown> } = {}) {
  const conv = opts.conv ?? await ensureConversation(app, { spaceId: "personal" });
  const q = await addMessage(app, conv, "user", question, null, opts.meta);
  // 历史回答由夹具补齐，已启动的工作线程不应再执行一遍。
  const r = await createRun(app, { userId: "owner", kind: "ask", taken: true, spaceId: "personal", title: question, input: { conversationId: conv, messageIds: [q] } });
  const reply = await addMessage(app, conv, "assistant", answer, r.id);
  const t = at(-(opts.minutesAgo ?? 60));
  await run(app.db, "update messages set created_at = ? where id = ?", t, q);
  const answeredAt = new Date(Date.parse(t) + 60_000).toISOString();
  await run(app.db, "update messages set created_at = ? where id = ?", answeredAt, reply);
  await run(app.db, "update runs set status = 'done', created_at = ?, started_at = ?, finished_at = ?, output = ?, ai = ? where id = ?", t, t, answeredAt, JSON.stringify({ answer }), JSON.stringify({ profile: "fake", model: "m1", effort: "medium" }), r.id);
  return { runId: r.id, conv, asOf: t, messageId: q };
}
/** A source that was in the library well before the questions. */
export async function oldSource(app: App, uri: string, title: string, text: string) {
  const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri, title, text });
  await run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-5000), at(-5000), s.id);
  return s.id;
}
