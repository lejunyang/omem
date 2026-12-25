import { expect, it, vi } from "vitest";
import { all, run } from "../../../../src/core/db.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as runs from "../../../../src/kernel/agent/run/runs.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import * as notifications from "../../../../src/kernel/asks/notify.ts";
import * as channels from "../../../../src/kernel/channels/registry.ts";
import * as actions from "../../../../src/loops/rules/actions.ts";
import { ruleContext, type RuleContextChannel } from "../../../../src/loops/rules/channel-points.ts";
import { replayRule } from "../../../../src/loops/rules/engine.ts";
import * as store from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

it("两版都命中时只报告动作变化，不认领、不点火、不外发", async () => {
  const app = await testApp();
  try {
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,mentions) values(?,?,?,?,?,?,?,?)",
      "om_replay", "oc_source", "小王", "user", "text", "项目 A 发布", Date.now(), "[]");
    const saved = await store.saveRule(app, {
      name: "发布提醒", description: "项目 A 发布时通知我", enabled: true,
      conditions: { field: "message.text", op: "contains", value: "发布" }, judge: "code+ai",
      actions: [{ type: "notify" }],
    }, "user", "owner");
    const snapshot = async () => ({
      rules: await all(app.db, "select * from rules"),
      claims: await all(app.db, "select * from rule_handled"),
      firings: await all(app.db, "select * from rule_firings"),
      handled: await all(app.db, "select * from handled_messages"),
    });
    const before = await snapshot();
    vi.spyOn(ruleContext("lark") as Required<RuleContextChannel>, "capturedOwnerId").mockResolvedValue("ou_capture");
    vi.spyOn(decision, "judgeYesNo").mockResolvedValue({ yes: true, reason: "项目 A 发布", by: "decision" });
    const forbidden = () => { throw new Error("回放触发了实际操作"); };
    const effects = [
      vi.spyOn(channels, "deliverTo").mockImplementation(forbidden),
      vi.spyOn(channels, "sendTo").mockImplementation(forbidden),
      vi.spyOn(notifications, "notify").mockImplementation(forbidden),
      vi.spyOn(runs, "createRun").mockImplementation(forbidden),
      vi.spyOn(runner, "runRole").mockImplementation(forbidden),
      vi.spyOn(store, "claimEvent").mockImplementation(forbidden),
      vi.spyOn(store, "recordFiring").mockImplementation(forbidden),
      vi.spyOn(actions, "runActions").mockImplementation(forbidden),
    ];
    const result = await replayRule(app, "owner", saved.id, {
      ...saved,
      actions: [
        { type: "notify", urgent: true },
        { type: "forward", to: { chatId: "oc_target", name: "项目 A", kind: "group" } },
        { type: "agent", task: "核对发布记录", reply: "auto" },
      ],
    }, { ai: true });
    expect(result).toMatchObject({
      checked: 1, compared: 1, oldHits: 1, newHits: 1, actionsChanged: true,
      changed: { total: 1, samples: [{ messageId: "om_replay", oldReason: "项目 A 发布", newReason: "项目 A 发布" }] },
    });
    // 点火路径会捕获部分错误，即使异常被吞掉，调用记录也会让测试失败。
    for (const effect of effects) expect(effect).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  } finally {
    vi.restoreAllMocks();
    app.db.close();
  }
});
