import { describe, expect, it } from "vitest";
import { mentionFixture } from "./mention-fixture.ts";
import { configSchema } from "../../../src/core/config.ts";
import { one } from "../../../src/core/db.ts";
import { getRun, listRuns, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { getAsk } from "../../../src/kernel/asks/asks.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { interactionForMessage } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { larkNotificationOutlet } from "../../../src/adapters/channels/lark/bot/notifications.ts";

it("有人找你的帮你回复默认关，兼容布尔开关，对象写法默认不预查、不给接着查", () => {
  const settings = (firstLook?: unknown) => configSchema.parse({ mentions: { firstLook } }).mentions.firstLook;
  expect(settings()).toBe(false);
  expect(settings(true)).toBe(true);
  expect(settings({})).toEqual({ probes: [], canContinue: false });
  expect(settings({ probes: [" 查进度 "] })).toEqual({ probes: ["查进度"], canContinue: false });
  for (const probes of [[" "], ["长".repeat(41)], Array(9).fill("查进度"), "查进度"]) expect(() => settings({ probes })).toThrow();
  expect(() => settings({ canContinue: 1 })).toThrow();
});

describe("有人找你的预查和接着查", async () => {
  const { app, msg, store, group, sent, notifiedBy } = await mentionFixture();
  app.config.mentions.to = "dm";
  await saveProbe(app, { name: "查进度", description: "查项目进度", runtime: "node", direct: true,
    code: "const e = JSON.parse(process.env.OMEM_EVENT); console.log('快速结论 ' + e.via + '/' + e.message.id);" }, "owner");
  const runLook = async (topic: string, outcome = "answered") => {
    const lookConfig = app.config.mentions.firstLook;
    const probe = typeof lookConfig === "object" && lookConfig.probes.length;
    const message = msg(probe ? "@本人 帮忙查下进度" : `@本人 帮忙查下进度 [${outcome}]`, { thread_id: topic });
    await store([message]);
    const triage = await waitForRun(app, (await queueMention(app, group, [message], "ou_owner"))!.id);
    const look = await waitForRun(app, String(triage.output.lookRun));
    expect(look.status, look.error ?? "").toBe("done");
    expect(look.output.outcome).toBe(outcome);
    const n = (await listNotifications(app, "owner")).find(n => n.runId === look.id)!;
    await larkNotificationOutlet(app).push({ ...n, userId: "owner", urgency: "urgent" });
    return { look, message, card: sent.at(-1)!.content, id: `om_bot${sent.length}` };
  };

  it("旧开关打开时照旧发普通提醒，没有预查或接着查", async () => {
    app.config.mentions.firstLook = true;
    const { look, card } = await runLook("omt_plain");
    expect(look.input.probes).toEqual([]);
    expect(look.output.stages).toMatchObject({ probes: { results: [] } });
    expect(card).toContain("快速结论 answered");
    expect(card).not.toContain("接着查");
  }, 90_000);

  it("所选预查拿到原消息，直接给出结论", async () => {
    app.config.mentions.firstLook = { probes: ["查进度"], canContinue: false };
    const { look, message, card } = await runLook("omt_probe");
    expect(look.output.firstLookResult).toMatchObject({ by: "probe", outcome: "answered" });
    expect(await listRuns(app, { parentId: look.id, kind: "probe" })).toHaveLength(1);
    expect(card).toContain(`mention/${message.message_id}`);
    expect(card).not.toContain("接着查");
  }, 90_000);

  it.each(["提醒", "草稿", "要你定"])("%s卡上的接着查带上方向，交给分诊选的处理者，原卡仍可用", async kind => {
    app.config.mentions.firstLook = { probes: kind === "草稿" ? ["查进度"] : [], canContinue: true };
    app.config.mentions.reply.lark.group = kind === "草稿" ? "auto" : "off";
    app.config.agents.default = kind === "要你定" ? "look-decide" : "handle";
    const { look, card, id } = await runLook(`omt_${kind}`, kind === "要你定" ? "owner" : "answered");
    expect(card).toContain("接着查");
    expect(card).toContain("mention_continue");
    const click = (open_id: string) => handleCardAction(app, { open_message_id: id, operator: { open_id },
      action: { name: "mention_continue", form_value: { direction: "查一下交付日期" } } });
    const before = (await interactionForMessage(app, id))!;
    expect((await click("ou_other")).toast.type).toBe("error");
    expect((await getRun(app, look.id)).output.deep).toBeUndefined();
    expect((await click("ou_owner")).toast.content).toBe("已交给深查");
    const { runId } = (await getRun(app, look.id)).output.deep as { runId: string };
    const deep = await getRun(app, runId);
    expect(deep.input).toMatchObject({ spec: "assistant", firstLookRequested: look.id, mention: { reply: "off" } });
    expect(deep.input.task).toContain("查一下交付日期");
    expect(deep.input.task).toContain("快速结论");
    expect(await interactionForMessage(app, id)).toMatchObject({ payload: before.payload, status: "open" });
    if (kind !== "提醒") expect((await getAsk(app, String(before.payload.askId))).status).toBe("pending");
    expect((await waitForRun(app, runId)).status).toBe("done");
    expect(await notifiedBy(runId)).toBeDefined();
    expect(sent.some(s => s.to.startsWith("reply:"))).toBe(false);
    if (kind === "草稿") {
      await handleCardAction(app, { open_message_id: id, operator: { open_id: "ou_owner" },
        action: { tag: "button", name: "drop", form_value: { reason: "self" } } });
      expect(await one(app.db, "select decision, reason from reply_samples where handle_run = ?", look.id)).toEqual({ decision: "dropped", reason: "self" });
    }
    if (kind === "提醒") {
      expect((await click("ou_owner")).toast.content).toBe("已交给深查");
      const next = (await getRun(app, look.id)).output.deep as { runId: string };
      expect((await getRun(app, next.runId)).input.task).toContain("案例页写明只退未发货的行");
      expect((await waitForRun(app, next.runId)).status).toBe("done");
    }
  }, 120_000);
});
