import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one } from "../../../../src/core/db.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { listSituations, routeSituation } from "../../../../src/loops/situations/instances.ts";
import { escalateSituation, inviteEscalationPeople } from "../../../../src/loops/situations/escalations.ts";
import { rememberPerson } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkClient, setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import type { Escalation } from "../../../../src/loops/situations/escalation-schema.ts";
import * as points from "../../../../src/loops/situations/channel-points.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";

const fixture = new URL("./baseline.json", import.meta.url);
// Generated through the unchanged escalation entry points at c13919ae3c04032cfb161eaca8b0f265cf22336c.
function compareBaseline(key: string, value: unknown) {
  expect(value).toEqual(JSON.parse(readFileSync(fixture, "utf8"))[key]);
}

let app: Awaited<ReturnType<typeof testApp>>;
let stopChannel: (() => void) | undefined;
beforeEach(async () => {
  app = await testApp();
  vi.spyOn(inbox, "receive").mockResolvedValue({ runId: "run_start" } as Awaited<ReturnType<typeof inbox.receive>>);
  setLarkCliForTests(async () => { throw new Error("unexpected personal client"); });
});
afterEach(() => {
  vi.restoreAllMocks();
  stopChannel?.();
  stopChannel = undefined;
  setLarkClient(null);
  setLarkBotClient("other", null);
  setLarkCliForTests(null);
  syncModules({});
  app.db.close();
});

describe("升级经持续跟进的渠道扩展点", () => {
  it("认人经登记的处理者传入目标群，并持久保存同一组 ids", async () => {
    const instance = await setup([{ kind: "mention", people: ["user_lin"] }]);
    const handler = points.situationChats("lark")!;
    const resolve = vi.spyOn(handler, "resolvePeople");
    setLarkClient({ im: { message: { create: async () => ({ code: 0, data: { message_id: "om_demo" } }) } } } as never);
    stopChannel = registerChannel(app, larkChannelInstance(app, "main"));
    await withBot("other", () => escalateSituation(app, instance, "manual", "请核对", "run_invite"));
    expect(resolve).toHaveBeenCalledWith(app, ["user_lin"], "oc_demo");
    const pending = (await one<{ targets: string; steps: string }>(app.db, "select targets,steps from situation_escalations"))!;
    expect(JSON.parse(pending.targets)).toEqual([JSON.parse(readFileSync(fixture, "utf8")).success.targets[0]]);
    expect(JSON.parse(pending.steps)[0]).not.toHaveProperty("error");
  });

  it("拉人经登记的处理者，假客户端与逐批审计保持改前结果", async () => {
    const instance = await setup();
    const handler = points.situationChats("lark")!;
    const invite = vi.spyOn(handler, "invitePeople");
    const requests: unknown[] = [], auditCounts: number[] = [];
    setLarkClient({ im: { chatMembers: { create: async (request: unknown) => {
      requests.push(request); auditCounts.push((await audits()).length); return { code: 0, data: {} };
    } } } } as never);
    const targets = await inviteEscalationPeople(app, instance, ["小林", "小王"], "run_invite");
    expect(invite).toHaveBeenCalledWith("oc_demo", targets);
    compareBaseline("success", { requests, auditCounts, targets, audits: await audits() });
  });

  it("目标群历史中识别出的机器人报 400，不发送升级消息", async () => {
    const instance = await setup([{ kind: "mention", people: ["示例助手"] }]);
    const create = vi.fn();
    setLarkClient({ im: {
      chatMembers: { get: async () => ({ code: 0, data: { items: [], has_more: false } }) },
      message: { create, list: async () => ({ code: 0, data: { items: [{ mentions: [{ id: "ou_helper", name: "示例助手" }] }], has_more: false } }) },
    } } as never);
    await escalateSituation(app, instance, "manual", "请核对", "run_invite");
    const pending = (await one<{ targets: string; steps: string }>(app.db, "select targets,steps from situation_escalations"))!;
    expect(JSON.parse(pending.targets)).toEqual([]);
    expect(JSON.parse(pending.steps)[0].error).toBe("升级场景需要具体的真人");
    await expect(points.situationChats("lark")!.resolvePeople!(app, ["示例助手"], "oc_demo")).rejects.toMatchObject({ status: 400, message: "升级场景需要具体的真人" });
    expect(create).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it.each(["handler", "resolvePeople", "invitePeople"] as const)("缺少 %s 时沿用未连接错误", async missing => {
    const instance = await setup();
    const handler = points.situationChats("lark")!;
    vi.spyOn(points, "situationChats").mockReturnValue(missing === "handler" ? null : { ...handler, [missing]: undefined });
    const create = vi.fn();
    setLarkClient({ im: { chatMembers: { create } } } as never);
    await expect(inviteEscalationPeople(app, instance, ["小王"], "run_invite")).rejects.toMatchObject(JSON.parse(readFileSync(fixture, "utf8")).disabled.invite);
    expect(create).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

async function setup(steps: Escalation["steps"] = [{ kind: "invite", people: ["小王", "小林", "@所有人"] }]) {
  const scene: Escalation = { id: "manual", scene: "要人工判断", reason: "manual", role: "产品", steps, waitMinutes: 2 };
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查问题", knobs: { instanceKey: "chat", escalations: [scene], batchMinutes: 0 } });
  await routeSituation(app, context, { kind: "message", key: "start", at: new Date().toISOString(), via: "test", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, message: { id: "start", text: "问题", type: "text", mentionsBot: false, mentionsOwner: false } }, "rule");
  const instance = (await listSituations(app, "owner", { contextId: context.id }))[0];
  await rememberPerson(app, { name: "小王", botOpenId: "ou_wang" });
  await rememberPerson(app, { name: "小林", userId: "user_lin", botOpenId: "ou_lin", cliOpenId: "ou_capture_lin" });
  return instance;
}

const audits = async () => (await all<{ actor: string; action: string; target: string; detail: string }>(app.db, "select actor,action,target,detail from audit_events where action='situation.invite' order by id"))
  .map(row => ({ ...row, detail: JSON.parse(row.detail) }));

describe("升级邀请的改前行为对照", () => {
  it("main 机器人按两种身份分批请求，每批返回立即审计，保留跨应用 ids", async () => {
    const instance = await setup();
    const requests: unknown[] = [], auditCounts: number[] = [];
    const create = vi.fn(async (request: unknown) => { requests.push(request); auditCounts.push((await audits()).length); return { code: 0, data: {} }; });
    setLarkClient({ im: { chatMembers: { create } } } as never);
    const other = vi.fn();
    setLarkBotClient("other", { im: { chatMembers: { create: other } } } as never);
    const targets = await withBot("other", () => inviteEscalationPeople(app, instance, ["小林", "小王"], "run_invite"));
    compareBaseline("success", { requests, auditCounts, targets, audits: await audits() });
    expect(other).not.toHaveBeenCalled();
  });

  it.each([
    ["code", { code: 230001, msg: "群已拒绝", data: {} }],
    ["invalid", { code: 0, msg: "无效成员", data: { invalid_id_list: ["ou_wang"] } }],
    ["missing", { code: 0, data: { not_existed_id_list: ["ou_wang"] } }],
  ])("%s：群拒绝后审计第一批，停止第二批", async (key, response) => {
    const instance = await setup();
    const requests: unknown[] = [];
    setLarkClient({ im: { chatMembers: { create: async (request: unknown) => { requests.push(request); return response; } } } } as never);
    const error = await inviteEscalationPeople(app, instance, ["小林", "小王"], "run_invite").catch(error => error.message);
    compareBaseline(key, { error, requests, audits: await audits() });
  });

  it.each([
    ["permission", { response: { data: { code: 99991672, msg: "permission denied" } } }],
    ["transport", new Error("连接断开")],
  ])("%s：请求抛错沿用 botAddFailure 文字，尚未返回的批次不写审计", async (key, failure) => {
    const instance = await setup();
    setLarkClient({ im: { chatMembers: { create: async () => { throw failure; } } } } as never);
    const error = await inviteEscalationPeople(app, instance, ["小王"], "run_invite").catch(error => error.message);
    compareBaseline(key, { error, audits: await audits() });
  });

  it("名单外的人与 @所有人沿用拒绝文字和状态", async () => {
    const instance = await setup();
    const outside = await inviteEscalationPeople(app, instance, ["其他人"], "run_invite").catch(error => ({ status: error.status, message: error.message }));
    const everyone = await inviteEscalationPeople(app, instance, ["@所有人"], "run_invite").catch(error => ({ status: error.status, message: error.message }));
    compareBaseline("rejections", { outside, everyone, audits: await audits() });
  });

  it("飞书关闭时邀请返回原 503，升级记录原错误并继续持久等待", async () => {
    const instance = await setup([{ kind: "invite", people: ["小王"] }]);
    const create = vi.fn();
    setLarkClient({ im: { chatMembers: { create } } } as never);
    syncModules({ modules: { disabled: ["lark"] } });
    const invite = await inviteEscalationPeople(app, instance, ["小王"], "run_invite").catch(error => ({ status: error.status, message: error.message }));
    await escalateSituation(app, instance, "manual", "请核对", "run_invite");
    const pending = (await one<{ status: string; targets: string; steps: string }>(app.db, "select status,targets,steps from situation_escalations"))!;
    compareBaseline("disabled", { invite, status: pending.status, targets: JSON.parse(pending.targets), error: JSON.parse(pending.steps)[0].error, audits: await audits() });
    expect(create).not.toHaveBeenCalled();
  });
  it("目录查询期间关闭飞书，丢弃已查到的名单并只记本地失败", async () => {
    const instance = await setup([{ kind: "invite", people: ["小王"] }]);
    const handler = points.situationChats("lark")!;
    const create = vi.fn(), send = vi.fn();
    setLarkClient({ im: { chatMembers: { create }, message: { create: send } } } as never);
    vi.spyOn(points, "situationChats").mockReturnValue({ ...handler, async resolvePeople() {
      await Promise.resolve();
      syncModules({ modules: { disabled: ["lark"] } });
      return [{ id: "ou_wang", name: "小王", ids: ["ou_wang"] }];
    } });
    await escalateSituation(app, instance, "manual", "请核对", "run_invite");
    const pending = (await one<{ status: string; step_at: string | null; targets: string; steps: string }>(app.db,
      "select status,step_at,targets,steps from situation_escalations"))!;
    expect(pending).toMatchObject({ status: "waiting", step_at: null, targets: "[]" });
    const error = JSON.parse(readFileSync(fixture, "utf8")).disabled.invite.message;
    expect(JSON.parse(pending.steps)).toMatchObject([{ kind: "invite", error, targets: [] }]);
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

});
