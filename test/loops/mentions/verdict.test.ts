import { describe, expect, it } from "vitest";
import { all, one } from "../../../src/core/db.ts";
import { waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { forgetChatBots } from "../../../src/adapters/channels/lark/identity/forward-group.ts";
import { testLarkConfig } from "../../helpers.ts";
import { mentionFixture } from "./mention-fixture.ts";

describe("有人找你的结论台账", async () => {
  const { app, msg, store, group, bot, decision, useDecision, notifiedBy } = await mentionFixture();
  let seq = 0;
  async function ask(text: string) {
    const m = msg(`@本人 ${text}`, { thread_id: `omt_verdict_${++seq}` });
    await store([m]);
    const triage = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    const ledger = (id: string) => all(app.db, "select verdict from handled_messages where actor = 'mention' and message_id = ? and run_id = ? and channel like 'handled:%'", m.message_id, id);
    return { triage, ledger, messageId: m.message_id };
  }

  it("分诊按忽略、简短提醒和先查记账，没把握的忽略单列", async () => {
    useDecision(true);
    app.config.mentions.firstLook = false;
    for (const [action, sure, verdict] of [["ignore", 0.9, "quiet"], ["notify", 0.9, "notify"], ["ignore", 0.5, null], ["handle", 0.9, "escalate"]] as const) {
      decision.action = action;
      decision.sure = sure;
      const { triage, ledger } = await ask("周五需要参加评审吗");
      expect(await ledger(triage.id)).toEqual([{ verdict }]);
      if (verdict === null) expect(triage.output.triage).toMatchObject({ action: "notify", unsure: true });
      if (action === "handle") await waitForRun(app, String(triage.output.handleRun));
    }
  }, 90_000);

  it("帮你回复的四种结论和分诊各记一次", async () => {
    useDecision(false);
    app.config.mentions.firstLook = true;
    app.config.mentions.noDecision = "handle";
    for (const verdict of ["escalate", "quiet", "owner", "answered"]) {
      const { triage, ledger } = await ask(`项目 A 的进展如何 [${verdict}]`);
      const look = await waitForRun(app, String(triage.output.lookRun));
      expect(look.output.outcome).toBe(verdict);
      expect(await ledger(triage.id)).toEqual([{ verdict: "escalate" }]);
      expect(await ledger(look.id)).toEqual([{ verdict }]);
      if (verdict === "escalate") await waitForRun(app, (look.output.deep as { runId: string }).runId);
    }
  }, 120_000);

  it("处理按留下的草稿、直发、静默、提醒和决定记账，失败后的简短提醒算 notify", async () => {
    testLarkConfig(app).enabled = true;
    bot.inChat = true;
    forgetChatBots(group.id);
    useDecision(true);
    decision.action = "handle";
    decision.sure = 0.9;
    app.config.mentions.firstLook = false;
    for (const [profile, mode, verdict] of [
      ["handle", "off", "notify"], ["handle-later", "off", "notify"], ["handle-quiet", "off", "quiet"],
      ["handle-reply", "draft", "answered"], ["handle-reply", "auto", "answered"], ["handle-reply-quiet", "draft", "quiet"],
      ["handle-reply-quiet", "auto", "answered"], ["handle-decide", "draft", "owner"], ["handle-dies", "off", "notify"],
    ] as const) {
      app.config.agents.default = profile;
      app.config.mentions.reply.lark.group = mode;
      const { triage, ledger, messageId } = await ask("项目 A 的退款金额怎么算");
      const handling = await waitForRun(app, String(triage.output.handleRun));
      expect(handling.status).toBe(profile === "handle-dies" ? "failed" : "done");
      expect(await ledger(handling.id), `${profile} / ${mode}`).toEqual([{ verdict }]);
      if (mode === "auto") expect(handling.output.mentionReply).toMatchObject({ via: "group" });
      if (verdict === "owner") {
        await answerAsk(app, JSON.parse((await notifiedBy(handling.id))!.context).askId, { choice: 1, by: "owner" });
        expect(await one(app.db, "select decision, verdict from handled_messages where channel = 'handled:mention' and message_id = ?", messageId)).toEqual({ decision: "handed", verdict: "owner" });
      }
    }
  }, 180_000);
});
