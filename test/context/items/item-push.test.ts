import { afterEach, describe, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { changedSettings } from "../../../src/kernel/identity/settings-sections.ts";
import type { App } from "../../../src/core/app.ts";
import { configSchema, moveOldSettings } from "../../../src/core/config.ts";
import { assistOn, setAssist, setSelfAssist } from "../../../src/kernel/identity/member-assist.ts";
import { addNotificationSink, countsAsUnread, listNotifications, notify, type Notification } from "../../../src/kernel/asks/notify.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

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
const runOf = (app: App, kind: "ingest" | "ask" | "item-follow" | "rule-fire" | "agent", userId?: string, lane?: string) =>
  createRun(app, { kind, spaceId: userId ? `personal-${userId}` : "personal", title: "运行", userId: userId ?? "owner", ...(lane ? { lane } : {}) }).id;
const stored = (app: App, id: string, userId: string) => listNotifications(app, userId, 50).find((n) => n.id === id)!;

describe("item notices the assistant starts: whose Feishu they reach (notify.itemPush.owner, members.assist push)", () => {
  it("a member gets none pushed by default; they stay on the list, not unread", () => {
    const { app, pushed } = setup();
    expect(app.config.notify.itemPush).toEqual({ owner: true });
    expect(app.config.members.assist.defaults.push).toBe(false);
    const n = notify(app, { userId: "ann", title: "值班群有人找你", runId: runOf(app, "ingest", "ann") });
    expect(pushed).toEqual([]);
    const kept = stored(app, n.id, "ann");
    expect(kept.quiet).toContain("只记在这里");
    expect(countsAsUnread(kept)).toBe(false);
    // The owner's goes out as before.
    notify(app, { userId: "owner", title: "项目 A 有新进展", runId: runOf(app, "ingest") });
    expect(pushed.map((p) => p.userId)).toEqual(["owner"]);
  });

  it("the owner turns a member on, or members as a whole; and can turn their own off", () => {
    const { app, pushed } = setup();
    setAssist(app, { people: { ann: { push: true } } });
    notify(app, { userId: "ann", title: "退款单 A 还卡着", runId: runOf(app, "item-follow", "ann") });
    expect(pushed.map((p) => p.userId)).toEqual(["ann"]);
    app.config.notify.itemPush.owner = false;
    setAssist(app, { defaults: { push: true }, people: { ann: { push: false } } });
    notify(app, { userId: "ann", title: "又一条", runId: runOf(app, "ingest", "ann") });
    const own = notify(app, { userId: "owner", title: "项目 A 有新进展", runId: runOf(app, "ingest") });
    expect(pushed).toHaveLength(1);
    expect(stored(app, own.id, "owner").quiet).toBeTruthy();
    // Members as a whole, without an override of their own.
    setAssist(app, { people: { ann: null } });
    notify(app, { userId: "ann", title: "第三条", runId: runOf(app, "ingest", "ann") });
    expect(pushed.map((p) => p.title)).toEqual(["退款单 A 还卡着", "第三条"]);
  });

  it("a member turns push off for themselves, and back on unless the owner's override for them is off", () => {
    const { app, pushed } = setup();
    setAssist(app, { defaults: { push: true } });
    setSelfAssist(app, "ann", { push: false });
    expect(assistOn(app, "ann", "push")).toBe(false);
    notify(app, { userId: "ann", title: "不推", runId: runOf(app, "ingest", "ann") });
    expect(pushed).toEqual([]);
    setSelfAssist(app, "ann", { push: true });
    expect(assistOn(app, "ann", "push")).toBe(true);
    // The owner turns it off for them: their own choice no longer counts, and they cannot turn it on.
    setAssist(app, { people: { ann: { push: false } } });
    expect(assistOn(app, "ann", "push")).toBe(false);
    expect(() => setSelfAssist(app, "ann", { push: true })).toThrow(/关掉了推到飞书/);
    // Off is always theirs to choose.
    expect(setSelfAssist(app, "ann", { push: false })).toEqual({ push: false });
  });

  it("a line's next step done counts as one of them, whoever started it", () => {
    const { app, pushed } = setup();
    notify(app, { userId: "ann", title: "下一步做完了", runId: runOf(app, "agent", "ann", "line-next:it_1") });
    notify(app, { userId: "ann", title: "对话里的结果", runId: runOf(app, "agent", "ann", "conv_1") });
    expect(pushed.map((p) => p.title)).toEqual(["对话里的结果"]);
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

  it("old settings keep their values: the members' default and per-member switches move into members.assist", () => {
    const raw = { notify: { itemPush: { owner: false, members: true, people: { ann: false, bo: true } } }, members: { assist: { people: { bo: { push: false } } } } } as Record<string, any>;
    moveOldSettings(raw);
    const c = configSchema.parse(raw);
    expect(c.notify.itemPush).toEqual({ owner: false });
    expect(c.members.assist.defaults.push).toBe(true);
    // A value already set in the new place wins.
    expect(c.members.assist.people).toEqual({ ann: { push: false }, bo: { push: false } });
  });

  it("only the owner may change them", () => {
    const { app } = setup();
    const before = configSchema.parse(app.config);
    const own = configSchema.parse({ ...before, notify: { ...before.notify, itemPush: { owner: false } } });
    // A member who may edit the rest of the assistant's settings still may not.
    expect(() => changedSettings(before, own, () => true, false)).toThrow(/notify.itemPush/);
    expect(changedSettings(before, own, () => true, true)).toEqual({ assistant: ["notify.itemPush"] });
    const members = configSchema.parse({ ...before, members: { assist: { ...before.members.assist, people: { ann: { push: true } } } } });
    expect(() => changedSettings(before, members, () => true, false)).toThrow(/members.assist/);
    expect(changedSettings(before, members, () => true, true)).toEqual({ members: ["members.assist"] });
  });
});
