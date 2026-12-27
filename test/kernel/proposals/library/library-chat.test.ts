import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { readyHome, rested } from "../../../helpers.ts";
import { boot } from "../../../../src/main.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { grantLibraryReaders } from "../../../../src/kernel/proposals/library-target.ts";
import { openProposalAsk } from "../../../../src/kernel/proposals/asks.ts";
import { decideProposal } from "../../../../src/kernel/proposals/service.ts";
import { listProposals } from "../../../../src/kernel/proposals/repository.ts";
import { getMemory, remember } from "../../../../src/context/memory/store.ts";

/**
 * “对话里提一条记忆到全库” over the real chat path: the owner's message reaches the main assistant
 * (test/fake-acp-agent.ts, FAKE_MODE=aware runs the `@call` line), which proposes through its own
 * `propose_promotion` (group:proposals); the record waits for whoever manages the settings.
 */
it("主助手在对话里把团队空间的记忆提到全库，能管理设置的人采纳后写进全库空间", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-library-chat-"));
  const log = join(home, "calls.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [{ id: "fake", transport: "acp",
    command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "aware", FAKE_TOOL_LOG: log, FAKE_ANSWER: "已提到全库，等能管理设置的人决定" } }] },
  sessions: { mergeMs: 0 } }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  try {
    expect(loadRole("assistant", app).tools).toContain("propose_promotion");
    await createUser(app, { id: "zhou", name: "小周" });
    await createSpace(app, { id: "mall", name: "示例商城" });
    await createSpace(app, { id: "library", name: "团队知识" });
    await addMember(app, "library", "zhou", "manager");
    app.config.members.librarySpace = "library";
    await grantLibraryReaders(app);
    const source = await remember(app, { spaceId: "mall", kind: "agreement", subject: "退款流程", content: "退款先核对订单状态，再走原路退回。", createdBy: "user" });
    const args = { kind: "memory.promote", source: `mem:${source.id}`, to: { level: "library" },
      content: { kind: "agreement", subject: "退款流程", content: "团队退款先核对订单状态，再原路退回。", sourceRefs: [], excerpt: { start: 0, end: 10 } } };
    const sent = await receive(app, { userId: "owner", channel: "web", text: `把示例商城的退款流程提到全库\n@call propose_promotion ${JSON.stringify(args)}`, mergeMs: 0 });
    const turn = await waitForRun(app, sent.runId!);
    expect(turn.error).toBeNull();
    expect(existsSync(log)).toBe(true);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { name: string; text: string; isError: boolean });
    expect(calls).toEqual([expect.objectContaining({ name: "propose_promotion", isError: false })]);
    const made = JSON.parse(calls[0].text);
    expect(made).toMatchObject({ state: "pending", from: { level: "space", spaceId: "mall" }, to: { level: "library" },
      origin: { type: "agent", userId: "owner", runId: sent.runId }, decision: { action: "settings.manage" } });
    const [p] = (await listProposals(app.db, { kind: "memory.promote", limit: 5 })).entries;
    expect(p.ref.id).toBe(made.ref.id);
    // The library space's own manager is not asked; the owner (who manages the settings) is.
    expect((await openProposalAsk(app, p.ref))!.policy.users).toEqual(["owner"]);
    const done = await decideProposal(app, { userId: "owner", runId: null }, p.ref, { action: "adopt", version: p.version });
    expect(await getMemory(app, done.resultRefs[0].slice(4))).toMatchObject({ spaceId: "library", subject: "退款流程", status: "active" });
  } finally { await releaseAll(); await server.close(); await rested(); app.db.close(); }
}, 90000);
