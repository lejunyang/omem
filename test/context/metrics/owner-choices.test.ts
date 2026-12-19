import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { answerAsk, createAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { itemFocus } from "../../../src/kernel/agent/session/turn-context.ts";
import { focusBlock } from "../../../src/kernel/agent/session/turn-focus.ts";
import { defineMetric } from "../../../src/context/metrics/metrics.ts";
import { choiceOn, fingerprint, mayPropose, recordChoice } from "../../../src/context/items/choices.ts";
import { askLineEnd, mayAsk } from "../../../src/context/items/changes/lifecycle.ts";
import { dissolveLine, proposeLines } from "../../../src/context/items/work/lines.ts";
import { decideCandidate, sameAutoItem } from "../../../src/context/items/work/auto.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) { app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
const fresh = () => { const app = testApp(); apps.push(app); return app; };
describe("本人取舍的统一记录", () => {
  it("解散了助手自己归的线，同名的不再归；记录里只有一条", async () => {
    const app = fresh();
    const item = upsertItem(app, undefined, { title: "对一遍退款流水" }, "user");
    const night = (name: string) => {
      const ws = createRun(app, { userId: "owner", kind: "work-state", title: "近况" });
      run(app.db, "update runs set status = 'running' where id = ?", ws.id);
      return proposeLines(app, ws.id, { lines: [{ name, why: "本人这周一直在对退款流水", items: [item.id] }] });
    };
    await night("退款对账");
    const line = one<{ id: string }>(app.db, "select id from items where kind = 'line' and title = '退款对账'")!;
    dissolveLine(app, line.id, "owner");
    expect(choiceOn(app, "owner", "line", fingerprint("退款对账"))).toMatchObject({ choice: "drop", via: "web" });
    // The old per-domain marker gone, the one record still holds: the same name is not made into a line the next night.
    run(app.db, "delete from kv where key like 'line_declined:%'");
    expect(await night("退款 对账")).toContain("两周内不再归");
    expect(one<{ n: number }>(app.db, "select count(*) n from items where kind = 'line' and status != 'cancelled'")!.n).toBe(0);
  });

  it("线要不要结束：在任何入口说“还没完”，两周内不再问；过了期限再问", async () => {
    const app = fresh();
    const line = upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const ask = askLineEnd(app, getItem(app, line.id), "子项都做完了")!;
    await answerAsk(app, ask.id, { choice: 2, by: "owner" });
    expect(choiceOn(app, "owner", "line-end", line.id)).toMatchObject({ choice: "keep" });
    run(app.db, "delete from kv");
    expect(mayAsk(app, line.id)).toBe(false);
    run(app.db, "update owner_choices set until = ? where kind = 'line-end'", new Date(Date.now() - 1000).toISOString());
    expect(mayAsk(app, line.id)).toBe(true);
    // 结束 is no choice to remember: it acts.
    expect(mayPropose(app, "owner", "line-end", "another").ok).toBe(true);
  });

  it("“以后再说”到期后再提；对象变了之后可以再提", () => {
    const app = fresh();
    recordChoice(app, { userId: "owner", kind: "metric", target: fingerprint("退款时长"), version: fingerprint("退款记录表"), choice: "later" });
    expect(mayPropose(app, "owner", "metric", fingerprint("退款时长"), fingerprint("退款记录表")).ok).toBe(false);
    run(app.db, "update owner_choices set until = ?", new Date(Date.now() - 1000).toISOString());
    expect(mayPropose(app, "owner", "metric", fingerprint("退款时长"), fingerprint("退款记录表")).ok).toBe(true);

    // Dropped on the data page; proposed again under a slightly different name: not, unless its query changed.
    const m = defineMetric(app, { name: "退款成功率", why: "退款是不是都成了", query: "退款记录表", schedule: "daily" }, { by: "agent" });
    defineMetric(app, { id: m.id, name: m.name, status: "dropped", ownerNote: "看日报就行" }, { by: "owner" });
    expect(choiceOn(app, "owner", "metric", fingerprint("退款成功率"))).toMatchObject({ choice: "drop", reason: "看日报就行" });
    run(app.db, "delete from metrics where id = ?", m.id);
    expect(() => defineMetric(app, { name: "退款 成功率", why: "再提", query: "退款记录表", schedule: "daily" }, { by: "agent" })).toThrow(/看日报就行/);
    expect(defineMetric(app, { name: "退款 成功率", why: "换了口径", query: "支付平台的退款回执", schedule: "daily" }, { by: "agent" }).status).toBe("proposed");
  });

  it("候选事项：在事项页说不要，助手不再建同名的；成员的取舍只影响他自己", () => {
    const app = fresh();
    const c = upsertItem(app, undefined, { title: "跟进发布单 #12" }, "agent");
    run(app.db, "update items set status = 'candidate' where id = ?", c.id);
    decideCandidate(app, c.id, false, "owner", "web");
    run(app.db, "delete from items where id = ?", c.id);
    expect(sameAutoItem(app, "owner", "跟进发布单#12")).toMatchObject({ candidate: false });
    // A member's no is theirs alone.
    recordChoice(app, { userId: "member", kind: "item-candidate", target: fingerprint("周报"), choice: "drop" });
    expect(mayPropose(app, "member", "item-candidate", fingerprint("周报")).ok).toBe(false);
    expect(mayPropose(app, "owner", "item-candidate", fingerprint("周报")).ok).toBe(true);
  });

  it("档案技能提议读回后沿用创建时的字段顺序计算版本", async () => {
    const app = fresh();
    const { createProposal } = await import("../../../src/context/profiles/proposals/store.ts");
    const { rejectProposal } = await import("../../../src/context/profiles/proposals/apply.ts");
    const input = { target: "assistant", kind: "skill" as const, title: "检查清单", reason: "评审", runId: null,
      content: { name: "review-list", description: "检查改动", body: "先看用例", attach: false } };
    rejectProposal(app, createProposal(app, input), "owner");
    expect(() => createProposal(app, input)).toThrow(/不再提/);
    expect(createProposal(app, { ...input, content: { ...input.content, attach: true } })).toBeTruthy();
  });

  it("复盘提的档案改动：说过不要的不再提，内容变了可以；以后再说的不进待处理", async () => {
    const app = fresh();
    const { createProposal } = await import("../../../src/context/profiles/proposals/store.ts");
    const { rejectProposal } = await import("../../../src/context/profiles/proposals/apply.ts");
    const { pendingMetrics, pendingProfileProposals } = await import("../../../src/context/items/pending.ts");
    const input = { target: "assistant", kind: "prompt" as const, title: "回答先给结论", reason: "本人改过三次", content: { prompt: "先给结论。" }, runId: null };
    const id = createProposal(app, input);
    rejectProposal(app, id, "owner");
    expect(() => createProposal(app, input)).toThrow(/不再提/);
    const next = createProposal(app, { ...input, content: { prompt: "先给结论，再列依据。" } });
    expect(pendingProfileProposals(app, "owner").map((p) => p.id)).toEqual([next]);
    recordChoice(app, { userId: "owner", kind: "profile", target: `assistant:prompt:${fingerprint("回答先给结论")}`, choice: "later" });
    expect(pendingProfileProposals(app, "owner")).toEqual([]);
    const m = defineMetric(app, { name: "退款失败数", why: "看失败多不多", query: "退款记录表", schedule: "daily" }, { by: "agent" });
    expect(pendingMetrics(app, "owner").map((x) => x.id)).toEqual([m.id]);
    recordChoice(app, { userId: "owner", kind: "metric", target: fingerprint("退款失败数"), choice: "later" });
    expect(pendingMetrics(app, "owner")).toEqual([]);
  });

  it("提问里带上对象：通用的回答路径记下；助手看这条线时带上最近的取舍", async () => {
    const app = fresh();
    const line = upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
    const ask = createAsk(app, { userId: "owner", runId: null, conversationId: null, question: "要不要？", options: [{ label: "要" }, { label: "以后再说" }], context: { choice: { kind: "line-end", target: line.id } } });
    await answerAsk(app, ask.id, { choice: 1, by: "owner" });
    expect(choiceOn(app, "owner", "line-end", line.id)).toMatchObject({ choice: "later" });
    const focus = itemFocus(app, getItem(app, line.id), "explicit");
    expect(focus.context.choices?.[0]).toContain("以后再说");
    expect(focusBlock(app, focus, "owner").text).toContain("本人取舍");
    expect(one(app.db, "select count(*) n from owner_choices")).toEqual({ n: 1 });
  });
});
