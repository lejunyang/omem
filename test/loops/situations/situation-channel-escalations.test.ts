import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one } from "../../../src/core/db.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import * as inbox from "../../../src/kernel/agent/session/inbox.ts";
import { getThread } from "../../../src/kernel/agent/session/threads.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { escalateSituation, inviteEscalationPeople, noteEscalationPresence, tickEscalations } from "../../../src/loops/situations/escalations.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { rememberPerson } from "../../../src/adapters/channels/lark/identity/lark-people.ts";
import type { Escalation } from "../../../src/loops/situations/escalation-schema.ts";
import { testApp, testHome } from "../../helpers.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";

let app: App;
let stopLark: (() => void) | undefined;
type EscalationStep = Escalation["steps"][number];
const send = vi.fn(async () => ({ code: 0, data: { message_id: "om_sent" } }));
const invite = vi.fn(async () => ({ code: 0, data: {} }));
beforeEach(() => {
  vi.spyOn(inbox, "receive").mockImplementation(async (app, input) => ({
    thread: await getThread(app, input.conversationId!), messageId: null, merged: false, reply: null, started: "new",
    runId: (await createRun(app, { kind: "ask", userId: input.userId, title: "测试处理", lane: input.conversationId,
      input: { conversationId: input.conversationId } })).id,
  }));
  setLarkClient({ im: { message: { create: send }, chatMembers: { create: invite } } } as never);
});
afterEach(() => {
  stopLark?.();
  stopLark = undefined;
  vi.restoreAllMocks();
  send.mockClear();
  invite.mockClear();
  setLarkClient(null);
  app?.db.close();
  syncModules({ modules: { disabled: [] } });
});

async function setup(step: EscalationStep, disabled = false) {
  app = disabled ? await testApp(await testHome({ modules: { disabled: ["lark"] } })) : await testApp();
  // The main bot's channel instance, as the service registers it when the bot starts (not with the module off).
  if (!disabled) stopLark = registerChannel(app, larkChannelInstance(app, "main"));
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查问题",
    knobs: { instanceKey: "chat", batchMinutes: 0, escalations: [{ id: "manual", scene: "要判断", reason: "manual",
      role: "产品", waitMinutes: 2, steps: [step] }] } });
  await routeSituation(app, context, { key: "start", kind: "message", at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A", kind: "group" },
    message: { id: "om_start", text: "问题", type: "text", mentionsBot: false, mentionsOwner: false } }, "rule");
  await rememberPerson(app, { name: "小王", botOpenId: "ou_demo" });
  const instance = (await listSituations(app, "owner", { contextId: context.id }))[0];
  const run = (await one<{ id: string }>(app.db, "select id from runs where lane=?", instance.conversationId))!;
  return { instance, runId: run.id };
}

describe("保留升级发送与邀请的渠道边界", () => {
  it.each([
    { kind: "command", text: "/demo-product" },
    { kind: "invite", people: ["小王"] },
    { kind: "mention", people: ["小王"] },
  ] satisfies EscalationStep[])("飞书模块关闭时 $kind 不发送或邀请，记录既有未连接提示", async step => {
    const { instance, runId } = await setup(step, true);
    await escalateSituation(app, instance, "manual", "请核对", runId);
    expect(send).not.toHaveBeenCalled();
    expect(invite).not.toHaveBeenCalled();
    expect(await all(app.db, "select action from audit_events where action='situation.invite'")).toEqual([]);
    // A group member entering is not an acknowledgement of a command that could not be sent.
    await noteEscalationPresence(app, "oc_demo", [{ id: "ou_demo", name: "小王" }], Date.now(), true);
    const pending = (await one<{ status: string; step_at: string | null; targets: string; steps: string }>(app.db,
      "select status,step_at,targets,steps from situation_escalations"))!;
    const error = "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务";
    expect(pending).toMatchObject({ status: "waiting", step_at: null, targets: "[]" });
    expect(JSON.parse(pending.steps)).toEqual([expect.objectContaining({ kind: step.kind, error, targets: [] })]);
    const mark = (await one<{ data: string }>(app.db, "select data from situation_marks where instance_id=? and kind='escalation'", instance.id))!;
    expect(JSON.parse(mark.data)).toMatchObject({ kind: step.kind, status: "error", error, targets: [] });
  });

  it("关闭后待接续的邀请不执行，重新开启后原邀请链路与审计继续生效", async () => {
    const { instance, runId } = await setup({ kind: "invite", people: ["小王"] });
    syncModules({ modules: { disabled: ["lark"] } });
    await expect(inviteEscalationPeople(app, instance, ["小王"], runId)).rejects.toThrow("飞书机器人未连接");
    expect(invite).not.toHaveBeenCalled();
    syncModules({ modules: { disabled: [] } });
    expect(await inviteEscalationPeople(app, instance, ["小王"], runId)).toEqual([
      { id: "ou_demo", name: "小王", ids: ["ou_demo"] },
    ]);
    expect(invite).toHaveBeenCalledExactlyOnceWith({ path: { chat_id: "oc_demo" },
      params: { member_id_type: "open_id", succeed_type: 1 }, data: { id_list: ["ou_demo"] } });
    expect(await one(app.db, "select action,target,detail from audit_events where action='situation.invite'"))
      .toMatchObject({ action: "situation.invite", target: "oc_demo", detail: expect.stringContaining(runId) });
  });

  it("command 继续发纯文本，重复升级不发送第二条", async () => {
    const { instance, runId } = await setup({ kind: "command", text: "/demo-product" });
    const at = Date.now();
    await escalateSituation(app, instance, "manual", "请核对", runId, at);
    expect(await escalateSituation(app, instance, "manual", "请核对", runId, at)).toBe("这一次已在等待接手，不重复升级。");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      msg_type: "text", content: JSON.stringify({ text: "/demo-product" }), receive_id: "oc_demo",
    }) }));
    syncModules({ modules: { disabled: ["lark"] } });
    await tickEscalations(app, at + 120_000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
