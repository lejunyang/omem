import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { itemDigestDue } from "../../../src/kernel/agent/jobs.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { askCard, registerLarkAsks, releaseDeferredAsks } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { offerStep } from "../../../src/context/items/work/auto.ts";
import { askLineEnd } from "../../../src/context/items/changes/lifecycle.ts";
import { decideNext, nextOf, submitLineState } from "../../../src/context/items/work/lines.ts";
import { setParent } from "../../../src/context/items/parent.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import { attachBrief, buildToday, morningDue, sendToday, TODAY_MAX, todayDue } from "../../../src/context/items/today.ts";
import { teachQuestion } from "../../../src/loops/situations/teaching.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { expireProposals } from "../../../src/loops/improve/proposals/expiry.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { weekLabel, weeklyPath } from "../../../src/loops/supervise/weekly-report.ts";
import { defineMetric, getMetric } from "../../../src/context/metrics/metrics.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86_400_000;

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await new Promise((r) => setTimeout(r, 20));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
/** Friday 2026-11-20, 10:00 where the owner is. */
const MORNING = new Date("2026-11-20T02:00:00Z");
async function fresh(at = MORNING) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  const app = await testApp();
  apps.push(app);
  app.config.timezone = "Asia/Shanghai";
  return app;
}
const running = async (app: App, kind: Parameters<typeof createRun>[1]["kind"], input: Record<string, unknown> = {}) => {
  const r = await createRun(app, { userId: "owner", kind, spaceId: "personal", title: "测试", input });
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  return r;
};
const candidate = async (app: App, title: string) => {
  const i = await upsertItem(app, undefined, { title }, "agent");
  await run(app.db, "update items set status = 'candidate' where id = ?", i.id);
  return i;
};

/**
 * Two lines with a new state each: A has a step the assistant starts itself, one that waits for the owner
 * (code) and something due; B has one that carries a question. A watched line, something the assistant
 * follows by itself, one item that expired, a member's line.
 */
async function morning(app: App) {
  const a = await upsertItem(app, undefined, { kind: "line", title: "项目 A" }, "user");
  const b = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
  const watched = await upsertItem(app, undefined, { kind: "line", title: "老的报表线" }, "user");
  await run(app.db, "update items set phase = 'watching' where id = ?", watched.id);
  const due = await upsertItem(app, undefined, { title: "接口联调", dueAt: "2026-11-22T10:00:00+08:00" }, "user");
  await setParent(app, due.id, a.id);
  await submitLineState(app, (await running(app, "agent", { lineState: a.id })).id, { now: "截至今天，运费一栏做完，等测试账号 src:s_doc#L3-L9", next: [{ text: "读退款回调文档", why: "测试卡在回调", refs: [], kind: "read" }, { text: "改重试逻辑", why: "", refs: [], kind: "code" }] });
  await submitLineState(app, (await running(app, "agent", { lineState: b.id })).id, { now: "截至今天，退款单上线", next: [{ text: "把退款失败的 12 单导出来发给财务", why: "上线后第一周", refs: [], kind: "data", ask: "要把上周退款失败的 12 单导出来发给财务吗？" }] });
  const c1 = await candidate(app, "跟进发布单 #12");
  const gone = await upsertItem(app, undefined, { title: "整理报销单" }, "user");
  await upsertItem(app, gone.id, { status: "expired", note: "自动过期：14 天没有新进展（待办的默认期限），最后一次进展在 11 月 6 日。" }, "agent");
  // A member's line: not on the owner's card.
  const theirs = await upsertItem(app, undefined, { kind: "line", title: "同事的线", userId: "member" } as never, "user");
  await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values('nx_member',?,'同事的一步','','[]','read','open',?,?)", theirs.id, new Date().toISOString(), new Date().toISOString());
  return { a, b, watched, due, c1, gone, theirs };
}

describe("今天：拼卡", () => {
  it("只有要本人定的、快到期的、有变化的线和一行收尾；没有就不发", async () => {
    const app = await fresh();
    expect(await buildToday(app, undefined, "owner")).toBeNull();
    const m = await morning(app);
    const t = (await buildToday(app, undefined, "owner"))!;
    const parts = t.question.split("\n\n");
    expect(parts[0]).toBe("**今天 · 11 月 20 日（周五）**");
    expect(parts[1]).toMatch(/^\*\*要你定的（2）\*\*：在下面选，可以只选一部分，没选的我先不动。来龙去脉在 \[/);
    expect(parts[2]).toMatch(new RegExp(`^\\*\\*快到期\\*\\*：\\[接口联调\\]\\([^)]*#/items/${m.due.id}\\)（11 月 22 日）$`));
    expect(parts[3].split("\n")[0]).toBe("**我在跟的**");
    // The line's state in a sentence, the reference in it taken off, and what the assistant did by itself.
    expect(parts[3]).toMatch(/- \[项目 A\]\([^)]*#\/work\/[^)]*\)：截至今天，运费一栏做完，等测试账号（我自己接着做了 1 步）/);
    expect(parts[3]).toContain("：截至今天，退款单上线");
    expect(parts[4]).toMatch(/^我收掉了 1 件没下文的，收错的在\[事项页\]\([^)]*\)恢复；其余的都在\[工作页\]\([^)]*\)。$/);
    expect(parts).toHaveLength(5);
    expect(t.question).not.toContain("src:");
    // The watched line without anything new, the member's line and what the assistant follows by itself are not on it.
    for (const no of ["老的报表线", "同事的线", "跟进发布单", "等你处理", "不急的通知", "要建成工作线", "要不要跟", "明天", "指标"]) expect(t.question).not.toContain(no);
    // One field per decision: the step that carries a question reads as that question.
    expect(t.fields.map((f) => f.label)).toEqual(["「示例商城 · 退款改造」要把上周退款失败的 12 单导出来发给财务吗？", "「项目 A」改重试逻辑"]);
    expect(t.fields.every((f) => f.type === "choice" && !f.group && !("help" in f && f.help))).toBe(true);
    expect(t.context).toMatchObject({ handler: "today", next: expect.any(Array), digest: true });
    // A question somebody else's work asked and a held notification change nothing on it.
    await createAsk(app, { userId: "owner", runId: null, question: "评审会定在周几？" });
    await notify(app, { userId: "owner", title: "后台查询完成", urgency: "later" });
    expect((await buildToday(app, undefined, "owner"))!.question).toBe(t.question);
  });

  it("助手自己跟的、提议的指标、复盘提的改动、自己收掉的，单独都不成一张卡", async () => {
    const app = await fresh();
    for (let i = 0; i < 12; i++) await candidate(app, `自己跟的 ${i}`);
    await proposal(app, "加上全文检索");
    await proposedMetric(app, "退款失败数");
    const gone = await upsertItem(app, undefined, { title: "整理报销单" }, "user");
    await upsertItem(app, gone.id, { status: "expired", note: "自动过期：14 天没有新进展。" }, "agent");
    await notify(app, { userId: "owner", title: "后台查询完成", urgency: "later" });
    expect(await buildToday(app, undefined, "owner")).toBeNull();
    expect(await sendToday(app, undefined, "owner")).toBeNull();
  });

  it("要定的有上限，多的在收尾那行写还有几步", async () => {
    const app = await fresh();
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A" }, "user");
    for (let i = 0; i < TODAY_MAX.decide + 2; i++)
      await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values(?,?,?,'','[]','code','open',?,?)", `nx_${i}`, line.id, `改第 ${i} 处`, new Date().toISOString(), new Date().toISOString());
    const t = (await buildToday(app, undefined, "owner"))!;
    expect(t.fields).toHaveLength(TODAY_MAX.decide);
    expect(t.question).toContain("还有 2 步等你定，和其余的都在[工作页]");
  });

  it("没变化的线第二天不再出现；第二天什么都没有就不发", async () => {
    const app = await fresh();
    await morning(app);
    expect(await sendToday(app, undefined, "owner")).not.toBeNull();
    await run(app.db, "update items set due_at = null");
    vi.setSystemTime(new Date("2026-11-21T02:00:00Z"));
    expect(await buildToday(app, undefined, "owner")).toBeNull();
  });

  it("助手自己跟的事带着一步来问时出现一次，点了就这么做这件事转成正式的", async () => {
    const app = await fresh();
    const c = await candidate(app, "勾选查看地址后取消按钮不生效");
    await offerStep(app, c.id, { text: "按复现步骤定位取消按钮的处理并改掉", kind: "code", ask: "QA 提的“取消按钮不生效”，我来定位并改，改完给你看，行吗？" }, null);
    const ask = (await sendToday(app, undefined, "owner"))!;
    expect(ask.ui!.fields!.map((f) => f.label)).toEqual(["「勾选查看地址后取消按钮不生效」QA 提的“取消按钮不生效”，我来定位并改，改完给你看，行吗？"]);
    const [n] = await nextOf(app, c.id);
    await answerAsk(app, ask.id, { value: { [`n_${n.id}`]: "就这么做" }, by: "owner" });
    expect((await getItem(app, c.id)).status).toBe("open");
    expect((await nextOf(app, c.id, ["doing"])).map((x) => x.id)).toEqual([n.id]);
  });

  it("下次同类的事只在一张卡上问一次，只有那一句", async () => {
    const app = await fresh();
    const q = teachQuestion("对账差异排查", { note: "对账有差异时先查清再找本人", recognize: "财务说对账对不上", steps: ["导出两边的流水 src:s_a#L1", "按订单号对齐", "列出只在一边的"], until: "列出差异清单", gist: "把两边流水对齐找出差异" });
    expect(q.split("\n\n")[0]).toBe("上次「对账差异排查」里你带着我做了：把两边流水对齐找出差异。以后再有这类事（财务说对账对不上），我先照做到「列出差异清单」再找你，行吗？");
    const teach = await createAsk(app, { userId: "owner", runId: null, question: q, options: [{ label: "可以" }, { label: "改一下" }, { label: "不用" }], context: { handler: "situation-teach" } });
    const t = (await buildToday(app, undefined, "owner"))!;
    expect(t.fields).toHaveLength(1);
    expect(t.fields[0]).toMatchObject({ id: `sit_${teach.id}`, label: q.split("\n\n")[0] });
    expect(t.question).not.toContain("当时做的几步");
    await sendToday(app, undefined, "owner");
    vi.setSystemTime(new Date("2026-11-21T02:00:00Z"));
    expect(await buildToday(app, undefined, "owner")).toBeNull();
    expect((await getAsk(app, teach.id)).status).toBe("pending");
  });
});

describe("今天：提交", () => {
  it("答了的交给原来的处理；只答一部分；别处已经定了的跳过", async () => {
    const app = await fresh();
    const m = await morning(app);
    const ask = (await sendToday(app, undefined, "owner"))!;
    expect(ask.ui!.fields!).toHaveLength(2);
    const code = (await nextOf(app, m.a.id)).find((n) => n.kind === "code")!;
    const [data] = await nextOf(app, m.b.id);
    // Decided on the line's page meanwhile.
    await decideNext(app, data.id, "declined", "owner");
    await answerAsk(app, ask.id, { value: { [`n_${code.id}`]: "就这么做", [`n_${data.id}`]: "就这么做" }, by: "owner" });
    expect((await nextOf(app, m.b.id, ["declined"])).map((n) => n.id)).toEqual([data.id]);
    expect((await nextOf(app, m.a.id, ["doing"])).map((n) => n.kind).sort()).toEqual(["code", "read"]);
    expect((await getAsk(app, ask.id)).result).toBe("已处理：开始做 1");
    // What it offered is not offered again tomorrow.
    vi.setSystemTime(new Date("2026-11-21T02:00:00Z"));
    expect((await buildToday(app, undefined, "owner"))?.fields ?? []).toEqual([]);
  });

  it("换版式之前发出的卡，上面的选择仍然照办", async () => {
    const app = await fresh();
    const c = await candidate(app, "回复小王的排期");
    const gone = await upsertItem(app, undefined, { title: "整理报销单" }, "user");
    await upsertItem(app, gone.id, { status: "expired", note: "自动过期：14 天没有新进展。" }, "agent");
    const take = await proposal(app, "加上全文检索");
    const m = await proposedMetric(app, "退款失败数");
    const old = await createAsk(app, { userId: "owner", runId: null, question: "**今天**", allowText: false, ui: { submitLabel: "提交选了的", fields: [
      { id: `c_${c.id}`, type: "choice", label: "候选", required: false, options: ["留下", "不要"] }, { id: `r_${gone.id}`, type: "choice", label: "过期的", required: false, options: ["恢复", "就这样"] },
      { id: `a_${take}`, type: "choice", label: "改动", required: false, options: ["采纳", "不要"] }, { id: `m_${m.id}`, type: "choice", label: "指标", required: false, options: ["留下", "不要"] },
    ] }, context: { handler: "today", day: "2026-11-19", candidates: [c.id], reopen: [gone.id], profiles: [take], metrics: [m.id] } });
    await answerAsk(app, old.id, { value: { [`c_${c.id}`]: "留下", [`r_${gone.id}`]: "恢复", [`a_${take}`]: "采纳", [`m_${m.id}`]: "不要" }, by: "owner" });
    expect([(await getItem(app, c.id)).status, (await getItem(app, gone.id)).status]).toEqual(["open", "open"]);
    expect((await one<{ status: string }>(app.db, "select status from profile_proposals where id = ?", take))!.status).toBe("applied");
    expect((await getMetric(app, m.id))!.status).toBe("dropped");
  });
});

describe("今天：开着和关掉", () => {
  it("开着时别的卡都不单独发；一天一张，再跑不重发", async () => {
    const app = await fresh();
    await morning(app);
    const member = await upsertItem(app, undefined, { title: "同事的待办", userId: "member" } as never, "user");
    await upsertItem(app, member.id, { status: "expired", note: "自动过期：14 天没有新进展。" }, "agent");
    const sent = await itemDigestDue(app);
    expect(sent.map((n) => n.userId)).toEqual(["member"]);
    vi.setSystemTime(new Date("2026-11-20T01:00:00Z")); // 09:00: not yet
    expect(await morningDue(app)).toBeNull();
    vi.setSystemTime(MORNING);
    const ask = (await morningDue(app))!;
    expect(ask.handler).toBe("today");
    expect(ask.userId).toBe("owner");
    expect(ask.question).toContain("我收掉了 1 件没下文的");
    expect(await morningDue(app)).toBeNull();
    expect(await todayDue(app, new Date("2026-11-20T08:00:00Z"))).toBeNull();
    expect((await listAsks(app, { status: "pending" })).map((a) => a.handler).filter((h) => h === "line-next" || h === "line-propose")).toEqual([]);
  });

  it("关掉时各发各的：下一步卡只问要本人点头的，清点卡只说收掉了什么", async () => {
    const app = await fresh();
    app.config.notify.today = { ...app.config.notify.today, enabled: false };
    await morning(app);
    const digest = await itemDigestDue(app);
    expect(digest.map((n) => n.userId).sort()).toEqual(["owner"]);
    expect(digest[0].body).not.toContain("明天");
    expect(digest[0].body).not.toContain("要不要跟");
    const next = (await morningDue(app))!;
    expect(next.handler).toBe("line-next");
    expect(next.question).toContain("要把上周退款失败的 12 单导出来发给财务吗？");
    expect(next.question).not.toContain("读退款回调文档");
    expect(await todayDue(app)).toBeNull();
  });
});

const proposal = (app: App, title: string, kind: "settings" | "prompt" = "settings") =>
  createProposal(app, { target: "assistant", kind, title, reason: "最近三次都要本人补查", content: kind === "settings" ? { add_tools: ["scan"] } : { prompt: "新的提示词" }, runId: null });
const proposedMetric = (app: App, name: string) =>
  defineMetric(app, { name, why: "上线后退款失败的有多少", query: "按天数退款失败单", unit: "单", schedule: "daily" }, { by: "agent" });

describe("今天：复盘提的改动", () => {
  it("卡上只有一行带数量的链接，没有逐条的选择；提议的指标不上卡", async () => {
    const app = await fresh();
    await morning(app);
    for (const i of [0, 1, 2]) await proposal(app, `加上全文检索 ${i}`);
    await proposal(app, "回答前先查事项", "prompt");
    for (const i of [0, 1, 2]) await proposedMetric(app, `退款失败数 ${i}`);
    const t = (await buildToday(app, undefined, "owner"))!;
    expect(t.question).toMatch(/复盘新提了 4 条改动，\[有空再看\]\([^)]*#\/evolution\)/);
    expect(t.fields.some((f) => f.id.startsWith("a_") || f.id.startsWith("m_"))).toBe(false);
    expect(t.question).not.toContain("退款失败数");
    // The next mornings they are not mentioned again, until one is about to lapse.
    await sendToday(app, undefined, "owner");
    vi.setSystemTime(new Date("2026-11-21T02:00:00Z"));
    const line = (await one<{ id: string }>(app.db, "select id from items where title = '项目 A'"))!;
    await submitLineState(app, (await running(app, "agent", { lineState: line.id })).id, { now: "截至今天，测试账号到了" });
    expect((await buildToday(app, undefined, "owner"))!.question).not.toContain("复盘");
    await run(app.db, "update profile_proposals set expiry_notice_at = ? where title = '回答前先查事项'", new Date().toISOString());
    expect((await buildToday(app, undefined, "owner"))!.question).toContain("复盘提的改动有 1 条快过期，[有空再看]");
  });

  it("开着时复盘提的改动快过期也不另发通知；关着时照旧发", async () => {
    const app = await fresh();
    const id = await proposal(app, "加上全文检索");
    await run(app.db, "update profile_proposals set created_at = ? where id = ?", new Date(Date.now() - 13 * DAY).toISOString(), id);
    expect(await expireProposals(app)).toEqual({ expired: 0, noticed: 1 });
    expect(await all(app.db, "select 1 from notifications")).toHaveLength(0);

    const off = await fresh();
    off.config.notify.today = { ...off.config.notify.today, enabled: false };
    const id2 = await proposal(off, "加上全文检索");
    await run(off.db, "update profile_proposals set created_at = ? where id = ?", new Date(Date.now() - 13 * DAY).toISOString(), id2);
    await expireProposals(off);
    expect(await all(off.db, "select 1 from notifications")).toHaveLength(1);
  });
});

describe("今天：简报", () => {
  const BRIEF = "今天先回小王的排期：联调卡在测试账号上，他在等你一句话。已备好：上月退款失败的 12 单查清了，都是满减分摊。";
  it("先写好的是卡的开头一段；没写就没有", async () => {
    const app = await fresh();
    await morning(app);
    expect((await buildToday(app, undefined, "owner"))!.question).not.toContain("联调卡在测试账号");
    expect(await attachBrief(app, BRIEF)).toBe("held");
    const q = (await buildToday(app, undefined, "owner"))!.question.split("\n\n");
    expect(q[0]).toBe("**今天 · 11 月 20 日（周五）**");
    expect(q[1]).toBe(BRIEF);
    // Yesterday's brief is not today's.
    vi.setSystemTime(new Date("2026-11-21T02:00:00Z"));
    expect((await buildToday(app, undefined, "owner"))?.question ?? "").not.toContain("联调卡在测试账号");
  });

  it("晚到的更新同一张卡；卡答过了交给调用方照旧发；那天没别的事就单发一张", async () => {
    const app = await fresh();
    await morning(app);
    const ask = (await todayDue(app))!;
    expect(ask.question).not.toContain(BRIEF);
    expect(await attachBrief(app, BRIEF)).toBe("revised");
    const after = await getAsk(app, ask.id);
    expect(after.status).toBe("pending");
    expect(after.question.split("\n\n")[1]).toBe(BRIEF);
    expect(after.ui!.fields!.length).toBe(ask.ui!.fields!.length);
    expect((await listAsks(app, { status: "pending" })).filter((a) => a.handler === "today")).toHaveLength(1);
    // Twice: still one paragraph.
    await attachBrief(app, BRIEF);
    expect((await getAsk(app, ask.id)).question.split(BRIEF)).toHaveLength(2);
    await answerAsk(app, ask.id, { value: {}, by: "owner" });
    expect(await attachBrief(app, BRIEF)).toBe("late");

    const quiet = await fresh();
    expect(await todayDue(quiet)).toBeNull();
    expect(await attachBrief(quiet, BRIEF)).toBe("sent");
    const only = (await listAsks(quiet, { status: "pending" })).find((a) => a.handler === "today")!;
    expect(only.question.split("\n\n").slice(0, 2)).toEqual(["**今天 · 11 月 20 日（周五）**", BRIEF]);
    expect(only.question.split("\n\n")).toHaveLength(3);
  });

  it("简报运行：开着时不给 notify、写进卡里；关着时照旧自己发", async () => {
    const seen: { deny?: string[]; task: string }[] = [];
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      seen.push({ deny: input.denyTools, task: input.task });
      return { text: BRIEF, profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    try {
      for (const on of [true, false]) {
        const app = await fresh();
        if (!on) app.config.notify.today = { ...app.config.notify.today, enabled: false };
        const r = await createRun(app, { userId: "owner", kind: "brief", title: "简报", spaceId: "personal" });
        const out = await __testHandlers.get("brief")!({ app, run: r, signal: new AbortController().signal, event() {}, output() {} });
        if (on) {
          expect(out).toMatchObject({ today: "held" });
          expect((await buildToday(app, undefined, "owner"))!.question).toContain(BRIEF);
        } else expect(out).not.toHaveProperty("today");
      }
      expect(seen.map((s) => s.deny ?? [])).toEqual([["notify"], []]);
      expect(seen[0].task.split("\n")[0]).toContain("并进“今天”");
      expect(seen[1].task.split("\n")[0]).toContain("单独发");
    } finally { fake.mockRestore(); }
  });
});

describe("今天：周五的周报", () => {
  it("周五写好了才有那一行，别的日子没有", async () => {
    const app = await fresh();
    await morning(app);
    expect((await buildToday(app, undefined, "owner"))!.question).not.toContain("本周的周报");
    const f = await writeWorkFile(app, { spaceId: "personal", path: weeklyPath(weekLabel(app)), text: "# 这周\n\n退款单上线。" });
    expect((await buildToday(app, undefined, "owner"))!.question).toContain("本周的[周报](");
    expect((await buildToday(app, undefined, "owner"))!.question).toContain(`#/sources/${f.id}`);
    vi.setSystemTime(new Date("2026-11-19T02:00:00Z")); // Thursday
    expect((await buildToday(app, undefined, "owner"))!.question).not.toContain("本周的周报");
  });
});

describe("今天：免打扰和夜里的询问", () => {
  it("到点在免打扰里就等免打扰结束；夜里问的线要不要结束并进这张，答了交给原来的处理", async () => {
    const app = await fresh(new Date("2026-11-19T18:00:00Z")); // 02:00 on the 20th
    app.config.notify.today = { ...app.config.notify.today, at: "08:00" };
    const post = vi.fn(async () => ({ code: 0, data: { message_id: "om_card" } }));
    registerLarkAsks(app, () => "ou_owner");
    const patch = vi.fn(async () => ({ code: 0 }));
    setLarkClient({ im: { message: { create: post, patch } } });
    try {
      const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A" }, "user");
      await upsertItem(app, undefined, { title: "还开着的事" }, "user");
      const end = (await askLineEnd(app, await getItem(app, line.id), "观察了 30 天，最近没有动静"))!;
      expect(await one(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id = ?", end.id)).toEqual({ later: "2026-11-20T01:00:00.000Z" });
      vi.setSystemTime(new Date("2026-11-20T00:00:00Z")); // 08:00, still quiet
      const ask = (await todayDue(app))!;
      expect(ask.ui!.fields!.find((f) => f.id === `e_${end.id}`)).toMatchObject({ label: "「项目 A」看起来做完了，结束这条线吗", options: ["结束", "再看一周", "还没完（回到进行中）"] });
      expect(await one(app.db, "select json_extract(context,'$.deferredUntil') later from asks where id = ?", ask.id)).toEqual({ later: "2026-11-20T01:00:00.000Z" });
      expect(post).toHaveBeenCalledTimes(0);
      const card = JSON.stringify(await askCard(app, ask));
      expect(card).toContain("看起来做完了，结束这条线吗");
      expect(card).toContain(`f_e_${end.id}`);
      vi.setSystemTime(new Date("2026-11-20T01:00:00Z"));
      await releaseDeferredAsks(app);
      // Only 今天 goes out; the night's question is on it.
      expect(post).toHaveBeenCalledTimes(1);
      // The brief done after it: the card sent is edited, nothing new is sent.
      expect(await attachBrief(app, "今天先定项目 A 要不要结束。")).toBe("revised");
      expect(post).toHaveBeenCalledTimes(1);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(patch.mock.calls[0])).toContain("今天先定项目 A 要不要结束。");
      await answerAsk(app, ask.id, { value: { [`e_${end.id}`]: "再看一周" }, by: "owner" });
      expect((await getAsk(app, end.id)).status).toBe("answered");
      expect((await getItem(app, line.id)).phase).toBe("watching");
    } finally {
      setLarkClient(null);
    }
  });
});
