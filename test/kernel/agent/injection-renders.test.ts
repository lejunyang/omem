import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { writePage } from "../../../src/context/wiki/pages/storage.ts";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { threadTurn } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { contextInjection } from "../../../src/kernel/modules/context-registry.ts";

it("首轮注入按实例日期累加，记忆有条数，工作近况只计块数和字数", async () => {
  const app = await testApp();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T23:30:00Z") });
  try {
    app.baseUrl = "http://127.0.0.1:1";
    app.config.timezone = "America/Los_Angeles";
    app.config.agents.ownSandbox.mode = "off";
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "codex-cli", command: process.execPath })];
    app.config.embeddings.provider = "none";
    app.config.workState.inject = true;
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "已核对。", agent: "fake", stopReason: "end_turn" });
    const memory = vi.spyOn(contextInjection("memory.lessons", "environment")!.value, "render");
    const work = vi.spyOn(contextInjection("work.summary", "cold")!.value, "render");
    const userId = "owner", spaceId = "personal";
    await remember(app, { userId, spaceId, kind: "preference", content: "验收结论放在开头。", createdBy: "user" });
    await writePage(app, spaceId, "state/work", { meta: { title: "工作近况" }, body: "## 摘要\n\n项目 A 开始验收🚀。" }, { actor: "user", commit: false });

    for (const blocks of [1, 2]) {
      // 第二次已过 UTC 午夜，实例当地仍是 12 月 1 日。
      if (blocks === 2) vi.setSystemTime(new Date("2026-12-02T00:30:00Z"));
      const thread = await createThread(app, { userId, spaceId, channel: "web", settings: { profile: "fake" } });
      const id = await addMessage(app, thread.id, "user", "核对项目 A", null, { userId });
      const run = await createRun(app, { userId, spaceId, kind: "ask", title: "核对项目 A", lane: thread.id,
        input: { conversationId: thread.id, messageIds: [id] } });
      await threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), userId);

      const { system, prompt } = backend.mock.calls[blocks - 1][2];
      const lessons = memory.mock.results[blocks - 1].value;
      const brief = work.mock.results[blocks - 1].value;
      expect(system).toContain(lessons);
      expect(prompt).toContain(brief);
      expect(brief).toContain("🚀");
      const day = "2026-12-01";
      expect(await all(app.db, "select * from injection_renders where injection in ('memory.lessons','work.summary') order by injection")).toEqual([
        { day, injection: "memory.lessons", slot: "environment", blocks, chars: blocks * lessons.length, items: blocks, blocks_without_items: 0 },
        { day, injection: "work.summary", slot: "cold", blocks, chars: blocks * brief.length, items: 0, blocks_without_items: blocks },
      ]);
    }
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
