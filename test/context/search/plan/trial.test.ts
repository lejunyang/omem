import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { planChange } from "../../../../src/context/search/plan/change.ts";
import { GLOBAL, type PlanPlace, placeOf } from "../../../../src/context/search/plan/layers.ts";
import { writeSearchPlan } from "../../../../src/context/search/plan/manage.ts";
import { startTrial, trialOf, trialSummary, trialText } from "../../../../src/context/search/plan/trial.ts";
import { setRerankerForTests } from "../../../../src/context/search/rerank.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const TOPICS = ["退款", "发票", "物流", "优惠券", "会员", "客服", "库存", "地址", "签收", "换货", "赔付", "评价"];

describe("存之前拿真实问题试", () => {
  let app: App, hidden: string;
  const ids = new Map<string, string>();
  let asked = 0;
  /** 以前搜过的一个问题：在哪个空间、谁问的、结果从哪些空间来、后来打开了哪几份。 */
  async function ask(query: string, used: string[], { space = "shop", user = "owner", from = [space] }: { space?: string; user?: string; from?: string[] } = {}) {
    const { id: r } = await createRun(app, { kind: "ask", spaceId: space, title: query, userId: user });
    await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results,opened) values(?,?,?,?,'answer',?,?,1,?,?)",
      `s${++asked}`, new Date(Date.now() - 1000 * (1000 - asked)).toISOString(), r, user, query, query, JSON.stringify(from.map((id, i) => ({ kind: "chunk", ref: `src:${i}`, space: id, rank: i + 1 }))), JSON.stringify(used));
  }
  async function tried(place: PlanPlace, change: object, userId = "owner") {
    const { id } = await startTrial({ app, userId, spaces: null }, place, planChange.parse(change));
    const { trial, over } = trialOf(app, userId, id);
    await over;
    return trial;
  }
  const both = (topic: string) => [`src:${ids.get(`${topic}.md`)}`, `src:${ids.get(`chat:${topic}`)}`];

  beforeAll(async () => {
    app = await testApp();
    app.config.embeddings.provider = "none";
    await createUser(app, { id: "lin", name: "小林" });
    await createUser(app, { id: "wang", name: "小王" });
    for (const id of ["shop", "pay"]) await createSpace(app, { id, name: `项目 ${id}`, kind: "project" });
    await addMember(app, "shop", "lin", "manager");
    await addMember(app, "shop", "wang", "reader");
    const add = async (kind: string, uri: string, title: string, text: string, spaceId = "shop") => ids.set(uri, (await upsertSource(app, { spaceId, kind: kind as "doc", uri, title, text })).id);
    for (const t of TOPICS) {
      await add("doc", `${t}.md`, `${t}怎么办`, `${t}先核对订单，再按流程处理。`);
      await add("chat", `chat:${t}`, `${t}群`, `[10:00] 小周: ${t}这单怎么办`);
    }
    await add("doc", "pay.md", "退款到账", "退款三天到账。", "pay");
    hidden = await (async () => { await add("doc", "secret.md", "退款的内部约定", "退款的内部约定，只给主人看。"); return ids.get("secret.md")!; })();
    await run(app.db, "update sources set visibility = 'restricted' where id = ?", hidden);
  });
  afterAll(() => { setRerankerForTests(null); app.db.close(); });
  beforeEach(async () => {
    for (const table of ["decision_plan_layers", "search_log"]) await run(app.db, `delete from ${table}`);
    Object.assign(app.config.rerank, { enabled: false, top: 20 });
  });

  it("问题不到十个就说样本不够，一样能存", async () => {
    for (const t of TOPICS.slice(0, 9)) await ask(t, both(t));
    // 没用上东西的、同一句又问一遍的都不算。
    await ask("评价", []);
    await ask(TOPICS[0], both(TOPICS[0]));
    const trial = await tried(placeOf("shop"), { kinds: { chat: false } });
    expect(trial.result).toEqual({ questions: 9, enough: false });
    expect(trialText(trial, true)).toContain("只有 9 个，样本不够，看不出好坏。照样可以存。");
  });

  it("改前改后各查一遍，数出当时用上的材料变好、变差、没变几条，不留搜索记录", async () => {
    for (const t of TOPICS) await ask(t, both(t));
    const before = await one<{ n: number }>(app.db, "select count(*) n from search_log");
    const off = await tried(placeOf("shop"), { kinds: { chat: false } });
    expect(off.result).toMatchObject({ questions: 12, enough: true, order: { questions: 12, missing: 0 } });
    const { better, worse, same, moves } = off.result!.order!;
    expect(better + worse + same).toBe(24);
    expect(worse).toBe(12);
    expect(moves.length).toBeLessThanOrEqual(10);
    expect(moves.filter(m => m.after === null).length).toBeGreaterThan(0);
    for (const m of moves.filter(m => m.after === null)) expect([m.kind, m.title, TOPICS.includes(m.question!)]).toEqual(["聊天", `${m.question}群`, true]);
    expect(trialText(off, true)).toMatch(/拿这个空间里大家最近 12 个真实问题，改前改后各查了一遍（没带重排）[^]*变差 12 份[^]*前 30 条里没有：\[聊天\]/);
    expect(trialSummary(off)).toContain("变差 12 份");
    // 群里说的时候只有数。
    expect(trialText(off, false)).toContain("变差 12 份");
    expect(trialText(off, false)).not.toMatch(/问的是|\[聊天\]/);
    expect(await one(app.db, "select count(*) n from search_log")).toEqual(before);
    // 试的是还没存的，存着的没变。
    expect(await one(app.db, "select count(*) n from decision_plan_layers")).toEqual({ n: 0 });
    await run(app.db, "delete from search_log");
    for (const t of TOPICS) await ask(t, [both(t)[1]]);
    // 只有变差的时，十条都给它。
    const lost = (await tried(placeOf("shop"), { kinds: { chat: false } })).result!.order!;
    expect([lost.better, lost.worse, lost.moves.length]).toEqual([0, 12, 10]);
    expect((await tried(placeOf("shop"), { kinds: { chat: { weight: 5 } } })).result!.order).toMatchObject({ worse: 0, missing: 0 });
  });

  it("空间的管理者看得到数，看不到别人问了什么；别人只用自己问过的；读不到的材料不算", async () => {
    for (const t of TOPICS) await ask(t, both(t), { user: "wang" });
    // 受限的材料管理者看得到、普通成员看不到；另一个空间的材料管理者也看不到。
    await ask("退款约定", [`src:${hidden}`], { user: "wang" });
    await ask("到账时间", [`src:${ids.get("pay.md")}`], { user: "owner", from: ["shop", "pay"] });
    const lin = await tried(placeOf("shop"), { kinds: { chat: false } }, "lin");
    expect(lin.result!.questions).toBe(13);
    expect(lin.result!.order!.moves.map(m => m.question)).toEqual(lin.result!.order!.moves.map(() => null));
    expect(JSON.stringify(lin.result)).not.toContain("退款到账");
    expect(trialText(lin, true)).toContain("成员的一个问题");
    const owner = await tried(placeOf("shop"), { kinds: { chat: false } });
    expect(owner.result!.questions).toBe(14);
    expect(TOPICS).toContain(owner.result!.order!.moves[0].question);
    const wang = await tried(placeOf("shop"), { kinds: { chat: false } }, "wang");
    expect(wang.everyone).toBe(false);
    expect(wang.result!.questions).toBe(12);
    expect(trialText(wang, true)).toContain("这个空间里你自己最近 12 个");
    await run(app.db, "update search_log set user_id = 'lin'");
    expect((await tried(placeOf("shop"), { kinds: { chat: false } }, "wang")).result).toEqual({ questions: 0, enough: false });
  });

  it("空间只拿归它管的问题，全局的每个问题按它自己空间的那一层合起来", async () => {
    for (const t of TOPICS) await ask(t, both(t), { space: "pay", from: ["shop"] });
    await ask("退款到账", [`src:${ids.get("pay.md")}`], { space: "pay", from: ["pay", "shop"] });
    expect((await tried(placeOf("shop"), { kinds: { chat: false } })).result!.questions).toBe(12);
    await run(app.db, "delete from search_log");
    for (const t of TOPICS) await ask(t, both(t));
    await writeSearchPlan(app, placeOf("shop"), planChange.parse({ kinds: { chat: { weight: 1 } } }), "", "user", "owner");
    // 空间自己写了聊天照常算，全局再说不查也盖不过它。
    const global = await tried(GLOBAL, { kinds: { chat: false } });
    expect(global.result).toEqual({ questions: 12, enough: true });
    expect(trialText(global, true)).toContain("结果没有区别");
  });

  it("重排开着时，变化大的几个再带上重排比；只改重排的直接带重排比", async () => {
    for (const t of TOPICS) await ask(t, both(t));
    expect((await tried(placeOf("shop"), { rerank: false })).result).toEqual({ questions: 12, enough: true, rerankOff: true });
    app.config.rerank.enabled = true;
    setRerankerForTests((_q, passages) => passages.map(p => (p.includes("小周") ? 0.9 : 0.1)));
    // 份数在重排以后还要再乘一次：减半时重排仍把聊天排在前面，减到一成就压下去了。
    const half = await tried(placeOf("shop"), { kinds: { chat: { weight: 0.5 } } });
    expect(half.result!.order).toMatchObject({ questions: 12, worse: 12 });
    expect(half.result!.rerank).toMatchObject({ questions: 5, better: 0, worse: 0 });
    expect((await tried(placeOf("shop"), { kinds: { chat: { weight: 0.1 } } })).result!.rerank).toMatchObject({ questions: 5, worse: 5 });
    const only = await tried(placeOf("shop"), { rerank: false });
    expect(only.result!.order).toBeUndefined();
    expect(only.result!.rerank!.questions).toBe(10);
    expect(trialText(only, true)).toContain("这次只改了重排，直接带重排比了 10 个问题");
  });

  it("只有试的人自己看得到，又试一版时前一版不用比完", async () => {
    for (const t of TOPICS) await ask(t, both(t));
    const caller = { app, userId: "owner", spaces: null };
    const first = await startTrial(caller, placeOf("shop"), { kinds: { chat: false } });
    const second = await startTrial(caller, placeOf("shop"), { kinds: { doc: false } });
    expect(() => trialOf(app, "owner", first.id)).toThrow("没有这次试算");
    expect(() => trialOf(app, "lin", second.id)).toThrow("没有这次试算");
    await trialOf(app, "owner", second.id).over;
    expect(second.state).toBe("done");
    expect(first.result).toBeUndefined();
    await expect(startTrial(caller, placeOf("shop"), { kinds: { 会议: false } })).rejects.toThrow("没有「会议」这一类");
  });
});
