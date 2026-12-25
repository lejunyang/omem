import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one } from "../../../../src/core/db.ts";
import { setChatSpace } from "../../../../src/adapters/channels/lark/personal/chats.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { dispatchRuleEvent } from "../../../../src/loops/rules/engine.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleInput } from "../../../../src/loops/rules/types.ts";
import { attachObject, pollObjects } from "../../../../src/loops/flows/plugins/objects.ts";
import { itemFlow } from "../../../../src/loops/flows/store.ts";
import { setStory, signIn, STORY, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { card, items, pending, setup, teardown } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
beforeEach(async () => { app = await setup(); await signIn(app, "wang"); });
afterEach(() => teardown(app));

const rule = (trigger: object, actions: object[], rest: object = {}) => saveRule(app, { name: "新单子", description: "新单子进来就开始跟", enabled: true, spaceId: "team", trigger, conditions: null, judge: "code", actions, ...rest } as RuleInput, "user", "owner");
const results = async () => JSON.parse((await one<{ results: string }>(app.db, "select results from rule_firings order by at desc,rowid desc limit 1"))!.results) as { action: string; ok: boolean; detail: string }[];
const agents = async () => (await one<{ n: number }>(app.db, "select count(*) n from runs where kind='agent'"))!.n;

it("新单子进来：直接按流程开始，不起 Agent；平常的状态变化规则不会被它触发", async () => {
  await rule({ event: "object", objectKind: STORY, objectChanges: ["new"] }, [{ type: "start-flow", flow: "plain" }]);
  await rule({ event: "object", objectKind: STORY }, [{ type: "create-item", title: "状态变了" }], { name: "状态变化" });
  setStory(app, "S-1", { title: "列表页导出" });
  const id = (await upsertItem(app, undefined, { title: "跟一张单子", spaceId: "team", userId: "wang" }, "user")).id;
  await attachObject(app, id, storyUrl("S-1"), "wang");
  // 事项是别人的，他没同意过这份流程：先问他。
  expect(await results()).toEqual([{ action: "start-flow", ok: true, detail: "在等事项主人同意按「流程 plain」开始" }]);
  expect(await items(app)).toHaveLength(1);
  await answerAsk(app, (await card(app, "request-flow", "wang")).id, { choice: 1, by: "wang" });
  expect((await itemFlow(app, id))?.id).toBe("plain");
  setStory(app, "S-1", { status: "online" });
  await pollObjects(app, new Date(Date.now() + 3_600_000));
  expect((await items(app)).map((i) => i.title)).toEqual(["跟一张单子", "状态变了"]);
  expect(await agents()).toBe(0);
});

it("建事项再开始流程：事项归规则的空间，标题用触发的", async () => {
  await rule({ event: "message" }, [{ type: "create-item" }, { type: "start-flow", flow: "plain" }], { conditions: { field: "message.text", op: "contains", value: "报名" } });
  const say = (id: string) => dispatchRuleEvent(app, { key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "bot", chat: { id: "oc_a", name: "项目 A 群", kind: "group" }, sender: { id: "ou_1", name: "小赵", kind: "user" }, message: { id, type: "text", text: "报名页打不开", mentionsOwner: false, mentionsBot: false, topicId: null } } as never);
  await setChatSpace(app, "oc_a", "team");
  await say("om_1");
  const [item] = await items(app);
  expect(item).toMatchObject({ title: "报名页打不开", user_id: "owner" });
  expect((await getItem(app, item.id)).detail).toContain("小赵");
  // 流程是主人自己写的，他的事项直接开始。
  expect((await itemFlow(app, item.id))?.id).toBe("plain");
  expect((await results()).map((r) => [r.action, r.ok])).toEqual([["create-item", true], ["start-flow", true]]);
  expect([await pending(app, "request-flow"), await agents()]).toEqual([[], 0]);
});

it("存规则时就拦下做不成的", async () => {
  const bad = (trigger: object, actions: object[]) => () => rule(trigger, actions);
  await expect(bad({ event: "object" }, [{ type: "start-flow", flow: "gone" }])).rejects.toThrow("没有流程 gone");
  await expect(bad({ event: "schedule", cron: "0 9 * * 1" }, [{ type: "start-flow", flow: "plain" }])).rejects.toThrow("要有事项");
  await expect(bad({ event: "omem", omemTypes: ["item.created"] }, [{ type: "create-item" }])).rejects.toThrow("已经有事项了");
  await expect(bad({ event: "schedule", cron: "0 9 * * 1" }, [{ type: "create-item", title: "周报", owner: "没这个人" }])).rejects.toThrow("没有这个成员");
});
