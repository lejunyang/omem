import { expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import { highQuietRules, ruleQuietStats } from "../../../src/loops/rules/quiet-stats.ts";
import { testApp } from "../../helpers.ts";

it("counts each firing once, not skips, delayed continuations, or undelivered work as a second firing", async () => {
  const app = await testApp();
  try {
    const r = await saveRule(app, { name: "定时规则", description: "检查", trigger: { event: "schedule", cron: "0 9 * * *", once: "event", waitMinutes: 0, unless: [] }, enabled: true, conditions: null, judge: "code", actions: [{ type: "notify", urgent: false }] });
    const ownerRule = () => ({ type: "agent" as const, input: { rule: { id: r.id } } });
    const agent = async (status = "done", reason?: string) => {
      const job = await createRun(app, { userId: "owner", kind: ownerRule().type, input: ownerRule().input, title: "模拟" });
      await run(app.db, "update runs set status=? where id=?", status, job.id);
      if (reason) await setRunOutput(app, job.id, { stayQuiet: reason });
      return job.id;
    };
    const now = new Date(Date.now() + 1000);
    const fire = (key: string, days: number, a: string, id?: string) => run(app.db, "insert into rule_firings(rule_id,event_key,at,summary,judged_by,reason,results) values(?,?,?,?,?,?,?)", r.id, key, new Date(now.getTime() - days * 86400_000).toISOString(), "测试", "code", "判断", JSON.stringify([{ action: a, ok: true, runId: id }]));
    const merged = await agent("done", "检查通过\n无需打扰");
    for (let i = 0; i < 8; i++) await fire(`key-${i}`, 0, "agent", merged);
    await fire("later", 0, "delay", await agent());
    await fire("later#later", 0, "agent", await agent("done", "延后复查完成"));
    const spoken = await agent("done", "发过了，不重复发");
    await notify(app, { userId: "owner", title: "需要处理", runId: spoken });
    await fire("spoken", 0, "agent", spoken);
    await fire("skipped", 0, "skip", merged);
    await fire("pending", 12, "agent", await agent("queued"));
    await fire("old", 12, "agent", await agent());
    await fire("ancient", 40, "agent", merged);
    expect((await ruleQuietStats(app, [r.id], now)).get(r.id)).toMatchObject({ days7: { fired: 10, quiet: 9 }, days30: { fired: 12, quiet: 10 }, reasons: ["延后复查完成", "检查通过 无需打扰"] });
    expect(await highQuietRules(app, now)).toEqual([expect.stringContaining("10 次触发，9 次安静结束")]);
    await fire("dispatched", 0, "notify");
    expect(await highQuietRules(app, now)).toEqual([]);
  } finally { app.db.close(); }
});
