import { afterEach, expect, it } from "vitest";
import "../../../src/main.ts";
import { toolList } from "../../../src/agents/tools.ts";
import { startServer, registeredRoutes } from "../../../src/app/http/server.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { createRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { threadTurn } from "../../../src/kernel/agent/session/sessions.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { roleNames } from "../../../src/kernel/agent/role-catalog.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { contextActive } from "../../../src/kernel/modules/context-state.ts";
import { disabledAskModule } from "../../../src/kernel/asks/handlers.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { chatListened, expireContexts, getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { coachDue } from "../../../src/loops/intake/listen-coach.ts";
import { groupMeetingWanted } from "../../../src/loops/intake/listen-meetings.ts";
import { recordCase } from "../../../src/loops/intake/watch-trial.ts";
import { testApp } from "../../helpers.ts";

const off = { modules: { disabled: ["intake"] } };
afterEach(() => { syncModules({}); registeredRoutes.clear(); });

it("关闭关注后新的消息仍可作为材料写入，不进关注、不派工作；原记录保留且到期照常停", async () => {
  const app = testApp();
  try {
    const c = saveContext(app, { userId: "owner", kind: "place", name: "示例群关注", chats: ["oc_example"], knobs: { meetings: "ask" } });
    expect(chatListened(app, "oc_example")).toBe(true);
    expect(groupMeetingWanted(app, "oc_example")).toBe(true);
    await routeWatchedMessages(app, "oc_example", "示例群", [{ id: "om_prior", time: String(Date.now()), sender: "小王", text: "旧批次" }]);
    const legacy = createRun(app, { kind: "ask", userId: "owner", title: "旧批次", spaceId: "personal", input: {} });
    const messages = threadMessages(app, c.conversationId!);
    const askCount = listRuns(app, { kind: "ask" }).length;
    const expired = saveContext(app, { userId: "owner", kind: "place", name: "旧关注", chats: ["oc_old"], expiresAt: "2001-01-01T00:00:00Z" });
    syncModules(off);
    await expect(threadTurn({ app, run: legacy, signal: AbortSignal.timeout(1000), event() {}, output() {} }, c.conversationId!, messages, "owner")).rejects.toThrow("关注模块已关闭");
    expect(contextActive("cases")).toBe(false);
    expect(chatListened(app, "oc_example")).toBe(false);
    expect(groupMeetingWanted(app, "oc_example")).toBe(false);
    expect(await routeWatchedMessages(app, "oc_example", "示例群", [{ id: "om_example", time: String(Date.now()), sender: "小王", text: "有新问题" }])).toBe(0);
    coachDue(app);
    expect(listRuns(app, { kind: "ask" })).toHaveLength(askCount);
    expect(listRuns(app, { kind: "listen-coach" })).toHaveLength(0);
    expect(() => recordCase(app, c, { chatId: "oc_example", chatName: "示例群", runId: null, ask: "新的案例" })).toThrow("关注模块已关闭");
    expect(await expireContexts(app)).toBe(1);
    expect(getContext(app, expired.id)?.status).toBe("paused");
    expect(upsertSource(app, { spaceId: "personal", uri: "notes/example.md", title: "示例", kind: "note", text: "普通材料" }).id).toBeTruthy();
    expect(getContext(app, c.id)?.status).toBe("active");
    syncModules({});
    expect(chatListened(app, "oc_example")).toBe(true);
  } finally { app.db.close(); }
});

it("只关关注的 ACL、角色、工具、旧卡和标有关注身份的队列", async () => {
  const app = testApp();
  syncModules(off);
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect((await server.inject("/api/listen")).statusCode).toBe(404);
    expect((await server.inject("/api/listen/a_missing")).statusCode).toBe(404);
    expect((await server.inject("/api/settings")).statusCode).toBe(200);
    expect(roleNames).not.toContain("listen-coach");
    expect(toolList().map(t => t.name)).not.toContain("submit_playbook");
    expect(toolList().map(t => t.name)).toContain("read_source");
    expect(disabledAskModule("watch-draft")).toBe("intake");
    expect(disabledAskModule("meeting-answer")).toBeUndefined();
    const disabled = (kind: string, input: object) => disabledRunModule({ kind, input: JSON.stringify(input) }, () => undefined);
    expect(disabled("listen-triage", {})).toBe("intake");
    expect(disabled("first-look", { listen: {} })).toBe("intake");
    expect(disabled("ask", { intakeWatch: true })).toBe("intake");
    expect(disabled("ask", {})).toBeUndefined();
  } finally { await server.close(); app.db.close(); }
});
