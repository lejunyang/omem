import { afterEach, expect, it, vi } from "vitest";
import { all } from "../../../src/core/db.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { ruleAction } from "../../../src/loops/rules/channel-points.ts";
import * as compile from "../../../src/loops/rules/compile.ts";
import { setDiscussionForTests } from "../../../src/loops/rules/context.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { noteRuleWrite } from "../../../src/loops/rules/own-writes.ts";
import { listFirings, saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => {
  setDiscussionForTests(null);
  vi.restoreAllMocks();
});

function message(id: string, text: string): RuleEvent {
  return {
    key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "capture",
    chat: { id: "oc_a", name: "项目 A", kind: "group" }, sender: { kind: "user", name: "小王" },
    message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false },
  };
}

it("规则只为实际判断和做完的动作记结论，同一条消息从两路到达只算一次", async () => {
  const app = await testApp();
  try {
    const verdicts = async (event: string, rule: string) => (await all<{ verdict: string | null }>(app.db,
      "select verdict from handled_messages where message_id = ? and actor = 'rule' and rule = ? order by channel",
      event, rule)).map(row => row.verdict);
    const watch = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: ["oc_a"] });
    const common = {
      name: "跟进上线", description: "关注项目 A 上线", enabled: true,
      conditions: { field: "message.text", op: "contains", value: "上线" } as const,
    };
    const rule = await saveRule(app, { ...common, trigger: { unless: ["answered", "owner-engaged"] },
      actions: [{ type: "notify" }, { type: "agent", reply: "none" }, { type: "context", context: watch.id }],
    });
    await dispatchRuleEvent(app, message("om_miss", "收到"));
    await dispatchRuleEvent(app, { ...message("om_miss", "收到"), via: "bot" });
    // 条件没命中不留台账。
    expect(await verdicts("om_miss", rule.id)).toEqual([]);
    expect(await listFirings(app, rule.id)).toHaveLength(0);

    for (const kind of ["user", "owner"] as const) {
      const id = `om_skip_${kind}`;
      setDiscussionForTests(async () => [{ id: "om_reply", who: "小林", kind, text: "已处理", parentId: id, at: Date.now(), topicId: null }]);
      await dispatchRuleEvent(app, message(id, "今天上线"));
      expect(await verdicts(id, rule.id)).toEqual(["quiet"]);
    }
    setDiscussionForTests(async () => []);
    const ai = await saveRule(app, { ...common, name: "模型判断", judge: "ai", actions: [{ type: "notify" }] });
    vi.spyOn(compile, "aiJudge").mockResolvedValue({ match: false, reason: "不用提醒" });
    const wake = await saveRule(app, { ...common, name: "唤醒", actions: [{ type: "wake", target: { spec: "assistant" }, note: "检查上线结果" }],
      temporary: { once: false, expiresAt: "2999-01-01T00:00:00Z", setAt: new Date().toISOString(), watch: "上线",
        setBy: { runId: null, agent: "助手", userId: "owner" } } });
    saveAgentSpec(app, { name: "project-helper", description: "项目 A", prompt: "跟进进度。" }, "user");
    vi.spyOn(ruleAction("lark", "invite-bot")!, "execute").mockResolvedValue(undefined);
    vi.spyOn(ruleAction("lark", "capture")!, "execute").mockResolvedValue(1);
    vi.spyOn(ruleAction("lark", "watch")!, "execute").mockResolvedValue(undefined);
    const other = await saveRule(app, { ...common, name: "采集", actions: [{ type: "invite-bot" }, { type: "capture" },
      { type: "watch", spec: "project-helper" }, { type: "forward", to: { kind: "group", chatId: "oc_a" } },
      { type: "agent", spec: "missing" }, { type: "script", runtime: "node", code: "console.log(1)", approval: { by: "none" } },
    ] }, "user", "owner");
    await dispatchRuleEvent(app, message("om_hit", "今天上线"));
    expect(await verdicts("om_hit", ai.id)).toEqual(["quiet"]);
    expect(await verdicts("om_hit", rule.id)).toEqual(["escalate", "escalate", "notify"]);
    expect(await verdicts("om_hit", wake.id)).toEqual(["escalate"]);
    expect(await verdicts("om_hit", other.id)).toEqual([null, null, null, null, null]);

    const doc = await saveRule(app, { ...common, trigger: { event: "doc" }, conditions: { field: "change.kind", op: "equals", value: "edit" }, actions: [{ type: "notify" }] });
    await noteRuleWrite(app, ["doc_a"], { ruleId: doc.id, runId: "run_a", records: [] });
    await dispatchRuleEvent(app, { key: "doc:doc_a:1", kind: "doc", via: "doc", at: new Date().toISOString(),
      doc: { token: "doc_a", type: "docx", title: "项目 A", url: "https://tenant.larkoffice.com/docx/doc_a" },
      change: { kind: "edit", text: "已上线", byOwner: true, mentions: [], mentionsOwner: false, mentionsBot: false } });
    expect(await verdicts("doc:doc_a:1", doc.id)).toEqual(["quiet"]);

    vi.spyOn(ruleAction("lark", "meeting-bot")!, "execute").mockResolvedValue("已入会");
    const meeting = await saveRule(app, { name: "会议", description: "参加评审", enabled: true,
      trigger: { event: "meeting" }, actions: [{ type: "meeting-bot" }] });
    await dispatchRuleEvent(app, { key: "meeting:m_a", kind: "meeting", via: "meeting", at: new Date().toISOString(),
      meeting: { id: "m_a", title: "项目 A 评审", participants: [] } });
    expect(await verdicts("meeting:m_a", meeting.id)).toEqual([null]);
  } finally {
    app.db.close();
  }
});
