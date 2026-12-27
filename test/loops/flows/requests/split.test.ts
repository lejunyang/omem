import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { itemEvents } from "../../../../src/context/items/store.ts";
import { sharedLine } from "../../../../src/context/items/members/people.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { linePlan } from "../../../../src/context/items/tracking/plan/view.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { getAsk } from "../../../../src/kernel/asks/asks.ts";
import { signIn, STORY } from "../../../fixtures/demo-delivery.ts";
import { card, items, propose, setup, submit, teardown, tickets, TIERS, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 级别的“拆不拆”（docs/v2/loops/team-tracking.md 3.1、4.2）：拆成多件的，点头以后建线、让助手去拆。 */
let app: App;
beforeEach(async () => {
  app = await setup();
  const big = { ...TIERS[0], id: "project", label: "大需求", split: "line" as const, create: [] as string[] };
  await saveTracking(app, "team", "owner", { tiers: [...TIERS, big, { ...big, id: "ticketed", label: "带单子的大需求", create: [STORY] }] });
});
afterEach(() => teardown(app));

describe("级别是拆成多件的", () => {
  it("卡上写明要拆；点头以后事项挂在一条共同的线下，不按这一级开始流程，助手去读材料", async () => {
    await propose(app, "owner", { title: "退款改造", tier: "project" });
    const ask = await card(app);
    expect(ask.question).toContain("**级别**：大需求，要拆成几件一起跟。点头以后建一条共同的线");
    expect(ask.question).not.toContain("走流程「");
    await submit(app, ask);
    const [item, line] = (await items(app)).map(i => i.id);
    expect(await sharedLine(app, line)).toMatchObject({ title: "退款改造", kind: "line", userId: "owner" });
    expect((await one<{ p: string }>(app.db, "select parent_id p from items where id=?", item))!.p).toBe(line);
    expect(await one(app.db, "select 1 from item_flows")).toBeUndefined();
    const run = await all<{ id: string; lane: string }>(app.db, "select id,lane from runs where kind='agent'");
    expect(run).toMatchObject([{ lane: `line-breakdown:${line}` }]);
    expect((await linePlan(app, (await sharedLine(app, line))!, "owner")).breakdown).toMatchObject({ run: { id: run[0].id } });
    expect((await getAsk(app, ask.id)).result).toMatch(/^受理了：\[退款改造\]\(.*#\/work\/.*\)。助手去读材料拆成几件了，拆好请.*确认$/);
  });
  it("同意过的单子照建；负责人没有能用的 AI 时线照建，写明没能去拆、怎么再来", async () => {
    // 负责人没登录自己的 AI，拆分也不能用这台机器上的共享后端。
    app.config.agents.members.backgroundShared = false;
    app.config.members.assist.people.lin = { uses: ["own"] };
    await signIn(app, "wang");
    await propose(app, "wang", { title: "退款改造", tier: "ticketed", owner: "小林" });
    const ask = await card(app);
    await submit(app, ask);
    const result = (await getAsk(app, ask.id)).result;
    expect(result).toContain("助手没能去拆：本人给的 AI 账号来源按顺序都用不了");
    expect(result).toContain("在线页上可以再点“拆成多件”");

    await work(app);
    const [item, line] = await items(app);
    expect(await tickets(app)).toMatchObject([{ kind: STORY, state: "made", user_id: "wang" }]);
    expect((await itemEvents(app, item.id)).some(e => e.kind === "request")).toBe(true);
    expect(await sharedLine(app, line.id)).toMatchObject({ userId: "lin" });
    expect(await one(app.db, "select 1 from runs where kind='agent'")).toBeUndefined();
  });
});
