import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { rememberPerson } from "../../../src/adapters/channels/lark/identity/lark-people.ts";
import { listSituations, routeSituation, requireInstance, endSituationSignal } from "../../../src/loops/situations/instances.ts";
import { escalateSituation, tickEscalations, noteEscalationPresence, inviteEscalationPeople, assistNote } from "../../../src/loops/situations/escalations.ts";
import { allowSituationInvite } from "../../../src/loops/situations/chat.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import type { Escalation } from "../../../src/loops/situations/escalation-schema.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";

// registerThreadSender: registering the channel instance below hooks thread delivery; nothing here posts to a thread.
vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ registerThreadSender: vi.fn(() => () => {}), receive: vi.fn(async (app, input) => ({ runId: (await createRun(app, { kind: "ask", title: "处理", lane: input.conversationId, userId: input.userId, input: { conversationId: input.conversationId } })).id })) }));
// The main bot's channel instance, as the service registers it when the bot starts.
const channels: (() => void)[] = [];
const withLark = (app: App) => { channels.push(registerChannel(app, larkChannelInstance(app, "main"))); return app; };
afterEach(() => { for (const stop of channels.splice(0)) stop(); setLarkClient(null); });
const scene: Escalation = { id: "manual", scene: "要产品判断", reason: "manual", role: "产品", steps: [{ kind: "command", text: "/demo-product" }, { kind: "invite", people: ["小林"] }, { kind: "mention", people: ["小王"] }], waitMinutes: 2 };
async function setup() {
  const app = withLark(await testApp());
  const c = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查问题", knobs: { instanceKey: "chat", escalations: [scene], batchMinutes: 0 } });
  await routeSituation(app, c, { kind: "message", key: "start", at: new Date().toISOString(), via: "test", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, message: { id: "start", text: "问题", type: "text", mentionsBot: false, mentionsOwner: false } }, "rule");
  const i = (await listSituations(app, "owner", { contextId: c.id }))[0];
  const r = (await one<{ id: string }>(app.db, "select id from runs where lane=?", i.conversationId))!;
  await rememberPerson(app, { name: "小林", botOpenId: "ou_lin" });
  await rememberPerson(app, { name: "小王", botOpenId: "ou_wang" });
  const sent: { kind: string; text?: string }[] = [];
  setLarkClient({ im: { message: { create: async ({ data }: any) => { sent.push({ kind: "message", text: data.content }); return { code: 0, data: { message_id: `om_${sent.length}` } }; } }, chatMembers: { create: async () => { sent.push({ kind: "invite" }); return { code: 0, data: {} }; } } } } as never);
  return { app, c, i, r, sent };
}
describe("升级步骤的持久等待", () => {
  it("command→invite→mention按等待执行，重启继续等待，全部失败私下通知", async () => {
    const { app, i, r, sent } = await setup();
    const at = Date.now();
    await escalateSituation(app, i, scene.id, "卡在口径，查了现行说明，要你确认", r.id, at);
    expect(sent).toHaveLength(1);
    await tickEscalations(app, at + 119_000);
    expect(sent).toHaveLength(1);
    await tickEscalations(app, at + 120_000);
    expect(sent.map(x => x.kind)).toEqual(["message", "invite", "message"]);
    const home = app.home;
    app.db.close();
    const restarted = withLark(await App.open(home));
    await tickEscalations(restarted, at + 240_000);
    expect(sent.at(-1)?.text).toContain("<at id=ou_wang>");
    await tickEscalations(restarted, at + 360_000);
    expect(await one(restarted.db, "select status from situation_escalations")).toEqual({ status: "failed" });
    expect(await one(restarted.db, "select title from notifications where json_extract(context,'$.runId')=?", r.id)).toMatchObject({ title: expect.stringContaining("没有人接手") });
    restarted.db.close();
  });

  it("名单中的人响应后转assist，其他人不算，后续不再执行", async () => {
    const { app, i, r, sent } = await setup();
    const at = Date.now();
    await escalateSituation(app, i, scene.id, "要你判断", r.id, at);
    await tickEscalations(app, at + 120_000);
    await noteEscalationPresence(app, "oc_demo", [{ id: "ou_else", name: "小林" }], at + 130_000);
    expect((await requireInstance(app, "owner", i.id)).mode).toBe("lead");
    await noteEscalationPresence(app, "oc_demo", [{ id: "ou_lin", name: "小林" }], at + 140_000);
    expect((await requireInstance(app, "owner", i.id)).mode).toBe("assist");
    expect(await assistNote(app, await requireInstance(app, "owner", i.id))).toContain("小林");
    const { receive } = await import("../../../src/kernel/agent/session/inbox.ts");
    vi.mocked(receive).mockClear();
    await endSituationSignal(app, { key: "help", kind: "message", at: new Date(at + 150_000).toISOString(), via: "test", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, sender: { id: "ou_lin", name: "小林", kind: "user" }, message: { id: "help", text: "请查这条记录", type: "text", mentionsBot: false, mentionsOwner: false } });
    expect(receive).toHaveBeenCalledWith(app, expect.objectContaining({ conversationId: i.conversationId, text: expect.stringContaining("请查这条记录") }));
    await tickEscalations(app, at + 500_000);
    expect(sent).toHaveLength(3);
    app.db.close();
  });

  it("邀请请求尚未返回就收到入群事件，按已落库的跨应用身份认出接手人", async () => {
    const { app, i, r } = await setup();
    await rememberPerson(app, { name: "小林", botOpenId: "ou_lin", userId: "demo-lin", cliOpenId: "ou_capture_lin" });
    const at = Date.now();
    setLarkClient({ im: { message: { create: async () => ({ code: 0, data: { message_id: "om_sent" } }) }, chatMembers: { create: async () => {
      await noteEscalationPresence(app, "oc_demo", [{ id: "ou_lin", name: "小林" }], at + 121_000, true);
      return { code: 0, data: {} };
    } } } } as never);
    await escalateSituation(app, i, scene.id, "请核对", r.id, at);
    await tickEscalations(app, at + 120_000);
    expect((await requireInstance(app, "owner", i.id)).mode).toBe("assist");
    expect(await one(app.db, "select status from situation_escalations")).toEqual({ status: "succeeded" });
    app.db.close();
  });

  it("重启漏掉实时事件后，按群消息查到名单响应就停止后续步骤", async () => {
    const { app, i, r, sent } = await setup();
    const at = Date.now();
    await escalateSituation(app, i, scene.id, "请核对", r.id, at);
    await tickEscalations(app, at + 120_000);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,content,create_ms) values('respond','oc_demo','ou_lin','小林','user','我来查',?)", at + 130_000);
    const home = app.home;
    app.db.close();
    const restarted = withLark(await App.open(home));
    await tickEscalations(restarted, at + 240_000);
    expect((await requireInstance(restarted, "owner", i.id)).mode).toBe("assist");
    expect(sent).toHaveLength(3);
    expect(await one(restarted.db, "select data from situation_marks where kind='escalation' and json_extract(data,'$.status')='responded'")).toBeTruthy();
    restarted.db.close();
  });

  it("群指令拉来真人算接手；升级名单外邀请走原审批分支，不用机器人拉", async () => {
    const { app, i, r } = await setup();
    const at = Date.now();
    await escalateSituation(app, i, scene.id, "要人工判断", r.id, at);
    await noteEscalationPresence(app, "oc_demo", [{ id: "ou_product", name: "小林" }], at + 1000, true);
    expect((await requireInstance(app, "owner", i.id)).mode).toBe("assist");
    await expect(inviteEscalationPeople(app, i, ["名单外"], r.id)).rejects.toThrow(/名单/);
    expect(await allowSituationInvite(app, r.id, "owner", { invites: [{ chat_id: "oc_demo", people: ["名单外"] }] })).toBeUndefined();
    expect(await allowSituationInvite(app, r.id, "owner", { invites: [{ chat_id: "oc_demo", people: ["小林"] }] })).toBe("bot");
    app.db.close();
  });
});
