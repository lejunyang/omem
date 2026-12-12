import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRun, getRun, INTERRUPT_GRACE_MS, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

describe("an agent that ends its turn as cancelled by itself", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-interrupt-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "cut", profiles: [fake("cut", { FAKE_MODE: "cancelled" })] }, sessions: { mergeMs: 0 } }));
  const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => {
    releaseAll();
    server.close();
  });
  const turn = () => {
    const t = createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    updateThread(app, t.id, { settings: { profile: "cut" } });
    // A turn nobody waits on: the owner answered a card, the turn's answer is posted when it comes.
    const said = addMessage(app, t.id, "user", "就按第二个方案改", null, { fromAsk: true });
    const r = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "按卡片的回答继续", input: { conversationId: t.id, messageIds: [said], fromAsk: true }, lane: t.id });
    return { t, r };
  };

  it("not stopping: fails, and a turn nobody waits on says so in its conversation", async () => {
    const { t, r } = turn();
    const done = await waitForRun(app, r.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("cancelled");
    expect(threadMessages(app, t.id).filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([expect.stringContaining("这一轮没做完就停了")]);
  }, 60_000);

  it("omem stops right after (a restart signals the agent first): the run stays for the next start, nothing is said", async () => {
    const { t, r } = turn();
    await vi.waitFor(() => expect(app.db.prepare("select 1 from run_events where run_id = ? and data like '%改了一半%'").get(r.id)).toBeTruthy(), { timeout: 30_000 });
    stopWorker();
    await new Promise((ok) => setTimeout(ok, INTERRUPT_GRACE_MS + 3000));
    expect(getRun(app, r.id).status).toBe("running");
    expect(threadMessages(app, t.id).filter((m) => m.role === "assistant")).toHaveLength(0);
  }, 60_000);
});
