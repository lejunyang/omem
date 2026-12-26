import { seqMap } from "../../../src/core/seq.ts";
import { expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { listNotifications, notificationHistory } from "../../../src/kernel/asks/notify.ts";
import { testApp } from "../../helpers.ts";
import { one } from "../../../src/core/db.ts";

it("reports setup failures using the saved rule destination and falls back to the owner when chat delivery fails", async () => {
  const app = await testApp();
  const chats: string[] = [];
  setLarkClient({ im: { message: { create: async ({ data }: any) => {
    chats.push(data.receive_id);
    if (data.receive_id === "oc_unavailable") throw new Error("群消息投递失败");
    return { code: 0, data: { message_id: "om_failure" } };
  } } } });
  const unregister = registerChannel(app, larkChannelInstance(app, "main"));
  try {
    const inputs = [
      { name: "通知本人", failureTo: "owner", failureChatId: "oc_reports" },
      { name: "通知群聊", failureTo: "chat", failureChatId: "oc_reports" },
      { name: "群不可达", failureTo: "chat", failureChatId: "oc_unavailable" },
    ];
    const start = (rule: typeof inputs[number], i: number) => createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: rule.name, input: { spec: "missing-profile", task: "示例任务", rule: { id: `rule_demo_${i}`, ...rule } } });
    const runs = await seqMap(inputs, start);
    await startWorker(app);
    await Promise.all(runs.map(r => waitForRun(app, r.id)));
    expect(await seqMap(runs, async r => (await getRun(app, r.id)).status)).toEqual(["failed", "failed", "failed"]);
    expect(await seqMap(runs, async r => (await getRun(app, r.id)).output.ruleFailure)).toEqual([
      expect.objectContaining({ to: "owner" }), expect.objectContaining({ to: "chat" }), expect.objectContaining({ to: "owner" }),
    ]);
    expect(chats.sort()).toEqual(["oc_reports", "oc_unavailable"]);
    expect((await listNotifications(app, "owner")).map(n => n.title).sort()).toEqual(["规则「通知本人」执行失败", "规则「群不可达」执行失败"].sort());
    // The same rule fails again a moment later: the newer state of the notification already sent, not another one.
    const again = await start(inputs[0], 0);
    await waitForRun(app, again.id);
    // The list shows the card once, in its latest state; what it said before is folded under it.
    const [latest, ...rest] = (await listNotifications(app, "owner")).filter(n => n.title.includes("通知本人")) as { id: string; title: string; link: string | null; replaces?: string }[];
    expect(rest).toHaveLength(0);
    const { earlier } = await notificationHistory(app, latest.id, "owner");
    expect(earlier).toHaveLength(1);
    expect(latest).toMatchObject({ title: "规则「通知本人」执行失败（第 2 次）", link: `#/runs/${again.id}`, replaces: earlier[0].id });
    expect(await one(app.db, "select read_at from notifications where id = ?", earlier[0].id)).toMatchObject({ read_at: expect.any(String) });
  } finally { stopWorker(); await new Promise(resolve => setImmediate(resolve)); unregister(); setLarkClient(null); app.db.close(); }
});
