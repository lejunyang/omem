import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { ownerAlreadyHandled, ownerReactions, quietHandledNotification } from "../../../../src/kernel/asks/notify-gate.ts";
import { syncNotificationReads } from "../../../../src/kernel/asks/notify-read.ts";
import { markPushed, notify } from "../../../../src/kernel/asks/notify.ts";
import { ownerReadsOf } from "../../../../src/kernel/asks/channel-points.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import * as cli from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let clock = Date.UTC(2030, 3, 3, 2);
let calls: string[][];
let unregister: (() => void) | undefined;
beforeEach(async () => {
  clock += 2 * 3600_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  app = await testApp();
  calls = [];
  cli.setLarkCliForTests(async args => { calls.push(args); throw new Error("未连接"); });
});
afterEach(() => {
  unregister?.();
  unregister = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  cli.setLarkCliForTests(null);
  app.config.modules.disabled = [];
  syncModules(app.config);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

async function source(reply = false) {
  const at = new Date(clock - 20 * 60_000).toISOString().slice(0, 16).replace("T", " ");
  const later = new Date(clock - 15 * 60_000).toISOString().slice(0, 16).replace("T", " ");
  const row = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_project", title: "项目 A 群",
    text: [`[${at}] 小王: 请看一下 (om_trigger)`, ...(reply ? [`[${later}] 小林（本人）: 我来处理 (om_reply)`] : [])].join("\n") });
  return { sourceRefs: [`src:${row.id}#L1`] };
}
async function reaction(messageId: string) {
  await run(app.db, "insert into feedback(id,message_id,actor_id,actor_kind,emoji,polarity,at) values(?,?,?,'owner','DONE','ack',?)",
    messageId, messageId, "ou_owner", new Date().toISOString());
}
async function card(messageId: string) {
  const n = await notify(app, { userId: "owner", title: "项目 A 进展" }, { push: false });
  await markPushed(app, n.id, "lark", messageId);
  return n;
}
const readAt = async (id: string) => (await one<{ read_at: string | null }>(app.db, "select read_at from notifications where id=?", id))?.read_at;

describe("notification owner reads extension", () => {
  it("suppresses a read trigger through the registered reader", async () => {
    const reader = ownerReadsOf("lark");
    const read = vi.spyOn(reader, "readIds").mockResolvedValue(new Set(["om_trigger"]));
    const reactions = vi.spyOn(reader, "reactions");
    expect(await ownerAlreadyHandled(app, await source())).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith(app, ["om_trigger"]);
    expect(reactions).not.toHaveBeenCalled();
  });

  it("suppresses an event reaction through the registered reader without calling the CLI", async () => {
    const reactions = vi.spyOn(ownerReadsOf("lark"), "reactions");
    await reaction("om_trigger");
    expect(await ownerAlreadyHandled(app, await source(), { read: false })).toBe(true);
    expect(reactions).toHaveBeenCalledExactlyOnceWith(app, "om_trigger");
    expect(calls).toEqual([]);
  });

  it("suppresses a later owner reply before requesting read state or reactions", async () => {
    const reader = ownerReadsOf("lark");
    const read = vi.spyOn(reader, "readIds");
    const reactions = vi.spyOn(reader, "reactions");
    expect(await ownerAlreadyHandled(app, await source(true))).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(reactions).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("reads missing event reactions once as user with the original command and timeout", async () => {
    cli.setLarkCliForTests(async args => {
      calls.push(args);
      return args[0] === "auth" ? { data: { identities: { user: { openId: "ou_cli" } } } }
        : { data: { messages: [{ message_id: "om_trigger", reactions: { details: [
          { emoji_type: "DONE", operator: { operator_id: "ou_cli" } },
          { emoji_type: "OK", operator: { operator_id: "ou_other" } },
        ] } }] } };
    });
    const invoke = vi.spyOn(cli, "larkCli");
    expect(await ownerAlreadyHandled(app, await source(), { read: false })).toBe(true);
    expect(calls.filter(args => args.includes("+messages-mget"))).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith(["im", "+messages-mget", "--message-ids", "om_trigger", "--as", "user", "--format", "json"], 30_000);
    expect(calls[0]).toEqual(["auth", "status", "--json", "--verify"]);
  });

  it("keeps the CLI owner cached for one hour", async () => {
    cli.setLarkCliForTests(async args => {
      calls.push(args);
      return args[0] === "auth" ? { data: { identities: { user: { openId: "ou_cli" } } } } : { data: { messages: [] } };
    });
    expect(await ownerReactions(app, "om_first")).toEqual([]);
    clock += 3600_000;
    vi.setSystemTime(clock);
    expect(await ownerReactions(app, "om_second")).toEqual([]);
    expect(calls.filter(args => args[0] === "auth")).toHaveLength(1);
    clock += 1;
    vi.setSystemTime(clock);
    expect(await ownerReactions(app, "om_third")).toEqual([]);
    expect(calls.filter(args => args[0] === "auth")).toHaveLength(2);
  });

  it("leaves unreadable reactions unknown and does not suppress", async () => {
    expect(await ownerReactions(app, "om_unknown")).toBeNull();
    expect(await ownerAlreadyHandled(app, await source(), { read: false })).toBe(false);
  });

  it("syncs event reactions, quoted replies and read cards through the reader", async () => {
    testLarkConfig(app).enabled = true;
    unregister = registerChannel(app, larkChannelInstance(app, "main"));
    const reacted = await card("om_reacted"), replied = await card("om_replied"), read = await card("om_read"), unknown = await card("om_unknown");
    await reaction("om_reacted");
    const thread = await createThread(app, { spaceId: "personal", channel: "lark", userId: "owner" });
    await addMessage(app, thread.id, "user", "已处理", null, { quote: { messageId: "om_replied" } });
    const reader = ownerReadsOf("lark");
    const seen = vi.spyOn(reader, "reactionsSeen");
    const ids = vi.spyOn(reader, "readIds").mockResolvedValue(new Set(["om_read"]));
    expect(await syncNotificationReads(app)).toBe(3);
    expect(seen).toHaveBeenCalledTimes(4);
    expect(ids).toHaveBeenCalledOnce();
    expect(ids.mock.calls[0][1].sort()).toEqual(["om_read", "om_unknown"]);
    for (const n of [reacted, replied, read]) expect(await readAt(n.id)).toBeTruthy();
    expect(await readAt(unknown.id)).toBeNull();
  });

  it.each([false, true])("leaves unread cards alone with no running bot (enabled=%s)", async enabled => {
    testLarkConfig(app).enabled = enabled;
    const n = await card("om_unread");
    const ids = vi.spyOn(ownerReadsOf("lark"), "readIds");
    expect(await syncNotificationReads(app)).toBe(0);
    expect(ids).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(await readAt(n.id)).toBeNull();
  });

  it("leaves notifications open without a reader and resumes the reader when re-enabled", async () => {
    const refs = await source();
    await reaction("om_trigger");
    testLarkConfig(app).enabled = true;
    app.config.notify.onlyUnread = true;
    app.config.modules.disabled = ["lark"];
    syncModules(app.config);
    expect(extensions("ownerReads")).toEqual([]);
    const n = await notify(app, { userId: "owner", title: "项目 A 提醒", ...refs }, { push: false });
    expect(await quietHandledNotification(app, n, true)).toBe(false);
    expect(await readAt(n.id)).toBeNull();
    expect(await ownerReactions(app, "om_trigger")).toBeNull();
    expect(await ownerReadsOf("lark").readIds(app, ["om_trigger"])).toEqual(new Set());
    const ids = vi.spyOn(ownerReadsOf("lark"), "readIds");
    const pushed = await card("om_trigger");
    expect(await syncNotificationReads(app)).toBe(0);
    expect(ids).not.toHaveBeenCalled();
    expect(await readAt(pushed.id)).toBeNull();
    expect(calls).toEqual([]);
    app.config.modules.disabled = [];
    syncModules(app.config);
    expect(await ownerReactions(app, "om_trigger")).toEqual(["DONE"]);
    expect(await syncNotificationReads(app)).toBe(1);
  });
});
