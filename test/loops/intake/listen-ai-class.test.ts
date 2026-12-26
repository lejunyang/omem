import { resolve } from "node:path";
import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { releaseAll, threadTurn } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, getThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";

const fake = (id: string) => agentProfileSchema.parse({ id, transport: "acp", source: id, model: "m1", command: process.execPath,
  args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" }, idleTimeoutMs: 20_000 });

it("runs a 关注's unattended batches as routine watching and chooses again once the owner joins", async () => {
  const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [fake("strong"), fake("plain")];
  app.config.agents.default = "strong";
  app.config.agents.fallback = [{ profile: "plain" }];
  app.config.agents.routing = { ...app.config.agents.routing, automatic: true, candidates: [{ profile: "plain", when: "日常的活" }] };
  // The owner keeps the strong one out of routine watching; conversations have no rule of their own.
  app.config.agents.policy = policySchema.parse({ classes: { watch: { deny: ["ai:strong"] } } });
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班群", chats: ["oc_ops"], note: "有人报线上问题时帮我查", knobs: { reply: "none", batchMinutes: 5 } });
  const conv = ctx.conversationId!;
  const turn = async (text: string, meta: Record<string, unknown>) => {
    await addMessage(app, conv, "user", text, null, meta);
    const m = (await threadMessages(app, conv)).at(-1)!;
    expect(m.text).toBe(text);
    const run = await createRun(app, { userId: "owner", kind: "ask", title: text, lane: conv, input: { conversationId: conv, messageIds: [m.id] } });
    const events: { text?: string; choice?: { class?: string } }[] = [];
    const r = await threadTurn({ app, run, signal: new AbortController().signal, event: (_, e) => events.push(e as never), output() {} }, conv, [m], "owner");
    return { profile: r.profileId, classes: events.map((e) => e.choice?.class).filter(Boolean) };
  };
  try {
    // What others said in the group, nobody of ours in the turn: the class of routine watching and its rule.
    expect(await turn("页面报错了", { speaker: "小王" })).toEqual({ profile: "plain", classes: ["watch"] });
    expect((await getThread(app, conv)).settings.autoClass).toBe("watch");
    // The session goes on with the same AI while nobody joins.
    expect((await turn("还是不行", { speaker: "小王" })).profile).toBe("plain");
    // The owner speaks in the conversation: a conversation's turn, chosen again.
    expect(await turn("这个我来看，先把日志给我", {})).toEqual({ profile: "strong", classes: ["chat"] });
    expect((await getThread(app, conv)).settings.autoClass).toBe("chat");
    // Once a person is in, later batches stay with their AI for as long as the session goes on.
    expect((await turn("日志在这里", { speaker: "小王" })).profile).toBe("strong");
  } finally { await releaseAll(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
}, 60_000);
