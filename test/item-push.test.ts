import { afterEach, describe, expect, it } from "vitest";
import { createRun } from "../src/agents/runs.ts";
import { changedSettings } from "../src/auth/settings-sections.ts";
import type { App } from "../src/core/app.ts";
import { configSchema } from "../src/core/config.ts";
import { addNotificationSink, countsAsUnread, listNotifications, notify, type Notification } from "../src/core/notify.ts";
import { createUser } from "../src/core/users.ts";
import { testApp } from "./helpers.ts";

const apps: App[] = [];
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach((s) => s()); apps.splice(0).forEach((app) => app.db.close()); });

function setup() {
  const app = testApp(); apps.push(app);
  createUser(app, { id: "ann", name: "小安" });
  const pushed: Notification[] = [];
  stops.push(addNotificationSink((n, a) => { if (a === app) pushed.push(n); }));
  return { app, pushed };
}
const runOf = (app: App, kind: "ingest" | "ask" | "item-follow" | "rule-fire", userId?: string) =>
  createRun(app, { kind, spaceId: userId ? `personal-${userId}` : "personal", title: "运行", ...(userId ? { userId } : {}) }).id;
const stored = (app: App, id: string, userId: string) => listNotifications(app, 50, userId).find((n) => n.id === id)!;

describe("item notices the assistant starts: whose Feishu they reach (notify.itemPush)", () => {
  it("a member gets none pushed by default; they stay on the list, not unread", () => {
    const { app, pushed } = setup();
    expect(app.config.notify.itemPush).toEqual({ owner: true, members: false, people: {} });
    const n = notify(app, { userId: "ann", title: "值班群有人找你", runId: runOf(app, "ingest", "ann") });
    expect(pushed).toEqual([]);
    const kept = stored(app, n.id, "ann");
    expect(kept.quiet).toContain("只记在这里");
    expect(countsAsUnread(kept)).toBe(false);
    // The owner's goes out as before.
    notify(app, { title: "项目 A 有新进展", runId: runOf(app, "ingest") });
    expect(pushed.map((p) => p.userId)).toEqual(["owner"]);
  });

  it("the owner turns a member on, or members as a whole; and can turn their own off", () => {
    const { app, pushed } = setup();
    app.config.notify.itemPush.people.ann = true;
    notify(app, { userId: "ann", title: "退款单 A 还卡着", runId: runOf(app, "item-follow", "ann") });
    expect(pushed.map((p) => p.userId)).toEqual(["ann"]);
    app.config.notify.itemPush = { owner: false, members: true, people: { ann: false } };
    notify(app, { userId: "ann", title: "又一条", runId: runOf(app, "ingest", "ann") });
    const own = notify(app, { title: "项目 A 有新进展", runId: runOf(app, "ingest") });
    expect(pushed).toHaveLength(1);
    expect(stored(app, own.id, "owner").quiet).toBeTruthy();
    // Members as a whole, without a switch of their own.
    app.config.notify.itemPush.people = {};
    notify(app, { userId: "ann", title: "第三条", runId: runOf(app, "ingest", "ann") });
    expect(pushed.map((p) => p.title)).toEqual(["退款单 A 还卡着", "第三条"]);
  });

  it("leaves alone what was asked for in a conversation, a rule's notice, questions and set reminders", () => {
    const { app, pushed } = setup();
    notify(app, { userId: "ann", title: "你要的结果", runId: runOf(app, "ask", "ann") });
    notify(app, { userId: "ann", title: "规则：合同到期", runId: runOf(app, "rule-fire", "ann") });
    notify(app, { userId: "ann", title: "要你批准", askId: "a_1", runId: runOf(app, "ingest", "ann") });
    notify(app, { userId: "ann", title: "提醒：交周报", scheduled: true, runId: runOf(app, "ingest", "ann") });
    expect(pushed.map((p) => p.title)).toEqual(["你要的结果", "规则：合同到期", "要你批准", "提醒：交周报"]);
    // The item digest is one of them.
    notify(app, { userId: "ann", title: "事项汇总", digest: { closed: [], soon: [] } });
    expect(pushed.map((p) => p.title)).toEqual(["你要的结果", "规则：合同到期", "要你批准", "提醒：交周报"]);
  });

  it("old settings without the key take the defaults; only the owner may change it", () => {
    const { app } = setup();
    const before = configSchema.parse({ ...app.config, notify: { ...app.config.notify, itemPush: undefined } });
    expect(before.notify.itemPush).toEqual({ owner: true, members: false, people: {} });
    const after = configSchema.parse({ ...before, notify: { ...before.notify, itemPush: { ...before.notify.itemPush, people: { ann: true } } } });
    // A member who may edit the rest of the assistant's settings still may not.
    expect(() => changedSettings(before, after, () => true, false)).toThrow(/notify.itemPush/);
    expect(changedSettings(before, after, () => true, true)).toEqual({ assistant: ["notify.itemPush"] });
  });
});
