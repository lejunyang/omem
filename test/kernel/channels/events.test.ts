import { EventBus } from "../../../src/core/event-bus.ts";
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import type { ChannelEvent } from "../../../src/kernel/channels/events.ts";

const { dispatchRuleEvents, dispatchOwnRules } = vi.hoisted(() => ({ dispatchRuleEvents: vi.fn(), dispatchOwnRules: vi.fn() }));
vi.mock("../../../src/loops/rules/engine.ts", () => ({ dispatchRuleEvents, dispatchOwnRules, replyCandidates: vi.fn().mockResolvedValue({}) }));
vi.mock("../../../src/kernel/agent/run/runs.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../src/kernel/agent/run/runs.ts")>(),
  startWorker: vi.fn(),
}));
vi.mock("../../../src/kernel/agent/session/session-cleanup.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../src/kernel/agent/session/session-cleanup.ts")>(),
  startSessionCleanup: vi.fn(),
}));
vi.mock("../../../src/adapters/remote/bridge/browser-guard.ts", () => ({ startBrowserGuard: vi.fn() }));
vi.mock("../../../src/loops/improve/probe.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../src/loops/improve/probe.ts")>(),
  loadProbedModelNames: vi.fn(),
}));
vi.mock("../../../src/context/sources/code/code-index.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../src/context/sources/code/code-index.ts")>(),
  expireOverlays: vi.fn().mockResolvedValue({ dropped: [] }),
}));

// The bus only needs the App's emitter. The rule entry is mocked; no agent or browser starts.
const appForBus = () => ({ events: new EventBus() }) as App;
const subscription = "../../../src/loops/rules/channel-events.ts";
const at = "2026-12-13T03:00:00.000Z";
const event: ChannelEvent = {
  key: "message:one", kind: "message", at, via: "capture", bot: "main",
  chat: { id: "chat-one", name: "项目 A", kind: "group", event: "member-added" },
  sender: { id: "sender-one", name: "小王", email: "wang@example.com", kind: "user" },
  message: { id: "message-one", text: "请看方案", type: "text", mentionsOwner: true, mentionsBot: false,
    topicId: "topic-one", cardTitle: null, botWillAnswer: false },
  sourceSpaces: ["project-a", "personal-member"],
  meeting: { id: "meeting-one", no: "123456789", title: "方案评审", participants: ["小王"], participantCount: null,
    invitedCount: 2, host: "小林", calendarEventId: "calendar-one", chat: { id: "chat-one", name: "项目 A" },
    startedBy: "小林", ownerIn: true },
  doc: { token: "doc-one", type: "sheet", title: "方案", url: "https://tenant.larkoffice.com/sheets/DocOne",
    location: "项目 A / 方案", space: "project-a", sourceId: "source-one" },
  change: { kind: "record", text: "方案已更新", added: "新增一行", sheet: "计划", row: 2, recordId: "record-one",
    tableId: "table-one", action: "edited", editor: "小林", editorEmail: null, editorId: "editor-one",
    mentions: ["小王"], mentionsOwner: true, mentionsBot: false, commentId: "comment-one", heardAt: at, byOwner: false },
};

beforeEach(() => {
  vi.resetModules();
  dispatchRuleEvents.mockReset().mockResolvedValue(undefined);
});

describe("channel events", () => {
  it("handles and awaits the first channel event after a cold boot, once per App", async () => {
    // beforeEach resets the module graph. The application entry loads the subscription; the engine is a stub.
    const { boot } = await import("../../../src/main.ts");
    const { testHome } = await import("../../helpers.ts");
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    for (let i = 0; i < 2; i++) {
      const home = await testHome({ lark: { enabled: false } });
      const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: false });
      let finish!: () => void;
      let pending: Promise<void> | undefined;
      try {
        const events = [{ ...event, key: `message:boot-${i}` }];
        dispatchRuleEvents.mockClear().mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
        const done = vi.fn();
        pending = emitChannelEvents(app, events).then(done);
        await vi.waitFor(() => expect(dispatchRuleEvents).toHaveBeenCalled(), 20_000);
        expect(dispatchRuleEvents).toHaveBeenCalledExactlyOnceWith(app, events);
        expect(dispatchRuleEvents.mock.calls[0][1]).toStrictEqual(events);
        expect(app.events.listenerCount("channel-events")).toBe(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(done).not.toHaveBeenCalled();
        finish();
        await pending;
        expect(done).toHaveBeenCalledOnce();
      } finally {
        finish();
        await pending;
        await server.close();
        app.db.close();
        expect(app.events.listenerCount("channel-events")).toBe(0);
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it("handles the first channel event after opening data without boot, once per App", async () => {
    const { App } = await import("../../../src/core/app.ts");
    const { testHome } = await import("../../helpers.ts");
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    for (let i = 0; i < 2; i++) {
      const home = await testHome({ lark: { enabled: false } });
      const app = await App.open(home);
      try {
        const events = [{ ...event, key: `message:open-${i}` }];
        for (let j = 0; j < 2; j++) {
          dispatchRuleEvents.mockClear();
          await emitChannelEvents(app, events);
          expect(dispatchRuleEvents).toHaveBeenCalledExactlyOnceWith(app, events);
          expect(app.events.listenerCount("channel-events")).toBe(1);
        }
      } finally {
        app.db.close();
        expect(app.events.listenerCount("channel-events")).toBe(0);
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it.each(["message", "chat-new", "meeting", "doc"] as const)("passes every %s field to the rule entry unchanged", async (kind) => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    await import(subscription);
    const app = appForBus(), events = [{ ...event, kind }];
    await dispatchRuleEvents(app, events);
    const direct = dispatchRuleEvents.mock.calls[0];
    await emitChannelEvents(app, events);
    expect(dispatchRuleEvents.mock.calls[1]).toStrictEqual(direct);
    expect(dispatchRuleEvents.mock.calls[1][1]).toBe(events);
    await app.events.emit("close");
  });

  it("resolves without a subscriber", async () => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    const app = appForBus();
    await expect(emitChannelEvents(app, [event])).resolves.toBeUndefined();
    expect(dispatchRuleEvents).not.toHaveBeenCalled();
    expect(app.events.listenerCount("channel-events")).toBe(0);
    await app.events.emit("close");
  });

  it("subscribes only once after loading the subscription file again", async () => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    await import(subscription);
    const app = appForBus();
    await emitChannelEvents(app, [event]);
    await import(subscription + "?reload");
    dispatchRuleEvents.mockClear();
    await emitChannelEvents(app, [event]);
    expect(dispatchRuleEvents).toHaveBeenCalledExactlyOnceWith(app, [event]);
    expect(app.events.listenerCount("channel-events")).toBe(1);
    await app.events.emit("close");
    expect(app.events.listenerCount("channel-events")).toBe(0);
  });

  it("waits for the rule entry to finish and preserves batch order", async () => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    await import(subscription);
    const app = appForBus(), events = [event, { ...event, key: "message:two" }];
    let finish!: () => void;
    dispatchRuleEvents.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const done = vi.fn();
    const pending = emitChannelEvents(app, events).then(done);
    expect(dispatchRuleEvents).toHaveBeenCalledExactlyOnceWith(app, events);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(done).toHaveBeenCalledOnce();
    await app.events.emit("close");
  });

  it("returns a rule entry failure to the waiting sender", async () => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    await import(subscription);
    const app = appForBus();
    dispatchRuleEvents.mockRejectedValue(new Error("处理失败"));
    await expect(emitChannelEvents(app, [event])).rejects.toThrow("处理失败");
    await app.events.emit("close");
  });

  it("keeps subscriptions local to each App and off the web event stream", async () => {
    const { emitChannelEvents } = await import("../../../src/kernel/channels/events.ts");
    await import(subscription);
    const first = appForBus(), second = appForBus(), webEvent = vi.fn();
    first.events.on("event", webEvent);
    await emitChannelEvents(first, [event]);
    await emitChannelEvents(second, [{ ...event, key: "message:two" }]);
    expect(dispatchRuleEvents.mock.calls.map(([app]) => app)).toEqual([first, second]);
    expect(first.events.listenerCount("channel-events")).toBe(1);
    expect(second.events.listenerCount("channel-events")).toBe(1);
    expect(webEvent).not.toHaveBeenCalled();
    await first.events.emit("close");
    await second.events.emit("close");
  });
});
