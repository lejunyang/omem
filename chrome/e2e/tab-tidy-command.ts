import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";
import type { TabPlan, TabSnapshot, TabProposal, TabApplyResult, TabStash, ClosedTab } from "../src/shared/tab-tidy.ts";

/** 用扩展页面发 UI 消息，所有网页与 omem 都是本地假服务；不需要未交付的标签页界面。 */
const runTabTidy: BrowserCommand<["local" | "stash" | "ask" | "channel" | "alarm" | "large-stash" | "large-undo"], void> = async (ctx, scenario) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture({ pageDelayMs: scenario.startsWith("large-") ? 300 : undefined });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  async function message<T>(value: object): Promise<T> {
    const result = await ext.evaluate(value => chrome.runtime.sendMessage(value), value);
    assert.equal(result.ok, true, JSON.stringify(result)); return result as T;
  }
  async function count() { return ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)).length, fixture.origin); }
  async function apply(plan: TabPlan, snapshot: TabSnapshot, proposalId?: string) {
    const tabIds = [...plan.groups.flatMap(g => g.tabIds), ...plan.close.map(t => t.tabId), ...plan.stash.flatMap(g => g.tabIds)];
    return message<{ result: TabApplyResult }>({ type: "omem-tabs:apply", plan, snapshotAt: snapshot.takenAt, selection: { tabIds, explicitTabIds: tabIds }, ...(proposalId ? { proposalId } : {}) });
  }
  try {
    await ext.evaluate(async origin => {
      await chrome.storage.local.set({ "omem.connections": [{ id: "tabs-e2e", name: "测试连接", kind: "local", url: origin, token: "om_tabs_fixture", createdAt: 1 }],
        "omem.connection.active": "tabs-e2e", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off" });
      for (const path of ["/page?doc=one", "/page?doc=one#part", "/page?doc=two"]) await chrome.tabs.create({ url: origin + path, active: false });
    }, fixture.origin);
    await waitCondition(() => fixture.hellos.length > 0);
    await waitCondition(async () => await count() === 3);
    if (scenario === "large-stash" || scenario === "large-undo") {
      await ext.evaluate(async origin => { const tabs = (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)); await chrome.tabs.remove(tabs.map(t => t.id!)); }, fixture.origin);
      // 无分组和有分组都覆盖；慢响应确保 create 返回时导航仍未提交。
      for (const grouped of scenario === "large-stash" ? [false, true] : [false]) {
        const urls = Array.from({ length: 12 }, (_, i) => fixture.origin + "/page?doc=restore-" + i);
        await ext.evaluate(async urls => { for (const url of urls) await chrome.tabs.create({ url, active: false }); }, urls);
        await waitCondition(async () => await count() === 12);
        let snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
        const tabIds = snapshot.tabs.filter(t => t.url.startsWith(fixture.origin)).map(t => t.tabId);
        if (grouped) {
          await apply({ close: [], stash: [], groups: [{ title: "大组文档", color: "blue", tabIds }] }, snapshot);
          snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
        }
        const stashed = await apply({ close: [], groups: [], stash: [{ name: "十二页", tabIds }] }, snapshot);
        assert.equal(stashed.result.stashed, 12); assert.equal(await count(), 0);
        const list = await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" });
        if (scenario === "large-undo") await message({ type: "omem-tabs:undo" });
        else await message({ type: "omem-tabs:stash:open", id: list.stash[0].id });
        const restored = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)), fixture.origin);
        assert.equal(restored.length, 12); assert.deepEqual(restored.map(t => t.url).sort(), [...urls].sort());
        assert.equal(restored.filter(t => t.discarded).length, 11);
        if (grouped) {
          assert.ok(restored.every(t => t.groupId === restored[0].groupId));
          assert.equal((await ext.evaluate(id => chrome.tabGroups.get(id), restored[0].groupId)).title, "大组文档");
        }
        // 逐页唤醒后仍回到完整原地址，不能只核对 create 的入参或数量。
        for (const tab of restored) {
          await ext.evaluate(id => chrome.tabs.update(id, { active: true }), tab.id!);
          await waitCondition(async () => (await ext.evaluate(id => chrome.tabs.get(id), tab.id!)).status === "complete");
          assert.equal((await ext.evaluate(id => chrome.tabs.get(id), tab.id!)).url, tab.url);
        }
        assert.deepEqual((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash, []);
        await ext.evaluate(ids => chrome.tabs.remove(ids), restored.map(t => t.id!));
      }
    } else if (scenario === "alarm") {
      const name = "omem.tabs.auto-stash";
      await message({ type: "omem-tabs:settings:set", settings: { autoStash: true } });
      assert.equal((await ext.evaluate(name => chrome.alarms.get(name), name))?.periodInMinutes, 1440);
      // 用真实 Chrome API 预置已运行一段时间的调度，普通设置保存不能把它推回一天后。
      await ext.evaluate(name => chrome.alarms.create(name, { when: Date.now() + 3600000, periodInMinutes: 1440 }), name);
      const existing = await ext.evaluate(name => chrome.alarms.get(name), name); assert.ok(existing);
      await message({ type: "omem-tabs:settings:set", settings: { urls: "origin" } });
      assert.equal((await ext.evaluate(name => chrome.alarms.get(name), name))?.scheduledTime, existing.scheduledTime);
      await ext.evaluate(name => chrome.alarms.clear(name), name);
      await message({ type: "omem-tabs:settings:set", settings: { urls: "redacted" } });
      assert.equal((await ext.evaluate(name => chrome.alarms.get(name), name))?.periodInMinutes, 1440);
      await message({ type: "omem-tabs:settings:set", settings: { autoStash: false } });
      assert.equal(await ext.evaluate(name => chrome.alarms.get(name), name), undefined);
      assert.equal(await count(), 3);
    } else if (scenario === "local") {
      const rule = await message<{ plan: TabPlan; snapshot: TabSnapshot }>({ type: "omem-tabs:rule", rule: "duplicates" });
      assert.equal(rule.plan.close.length, 1, JSON.stringify(rule)); const applied = await apply(rule.plan, rule.snapshot); assert.equal(applied.result.closed, 1, JSON.stringify(applied)); assert.equal(await count(), 2);
      const list = await message<{ closed: ClosedTab[] }>({ type: "omem-tabs:closed:list" }); assert.equal(list.closed.length, 1);
      await message({ type: "omem-tabs:closed:open", id: list.closed[0].id }); assert.equal(await count(), 3);
    } else if (scenario === "stash") {
      const snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
      const tabIds = snapshot.tabs.filter(t => t.url.startsWith(fixture.origin)).map(t => t.tabId);
      await apply({ close: [], stash: [], groups: [{ title: "项目 A 文档", color: "blue", tabIds }] }, snapshot);
      const current = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
      const result = await apply({ close: [], groups: [], stash: [{ name: "文档收起", tabIds: [...tabIds].reverse() }] }, current);
      assert.equal(result.result.stashed, 3, JSON.stringify(result)); assert.equal(await count(), 0);
      const list = await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" }); assert.equal(list.stash.length, 1);
      assert.equal(list.stash[0].tabs[0].group?.title, "项目 A 文档");
      await message({ type: "omem-tabs:stash:open", id: list.stash[0].id }); assert.equal(await count(), 3);
      const groups = await ext.evaluate(() => chrome.tabGroups.query({})); assert.ok(groups.some(g => g.title === "项目 A 文档" && g.color === "blue"));
      assert.deepEqual((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash, []);
    } else if (scenario === "ask") {
      const response = await message<{ proposal: TabProposal; snapshot: TabSnapshot }>({ type: "omem-tabs:ask", instruction: "关掉重复的" });
      assert.equal(response.proposal.from, "ask"); assert.equal(response.proposal.plan.close.length, 1); assert.equal(fixture.tabPlans.length, 1);
      assert.ok(fixture.tabPlans[0].browser); assert.equal(await count(), 3);
      const applied = await apply(response.proposal.plan, response.snapshot, response.proposal.id); assert.equal(applied.result.closed, 1, JSON.stringify(applied)); assert.equal(await count(), 2);
    } else {
      // 两种任务在关着开关时都拒绝；通道不能绕开扩展消息去应用。
      const refused = await fixture.waitResult(fixture.task("tabs-overview")); assert.equal(refused.result?.refused, "not_allowed");
      await ext.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": [] }));
      await message({ type: "omem-tabs:settings:set", settings: { allowAssistant: true } });
      await waitCondition(() => (fixture.hellos.at(-1) as { sites: string[] })?.sites.length === 0);
      const overview = await fixture.waitResult(fixture.task("tabs-overview")); const snapshot = overview.result as unknown as TabSnapshot;
      const target = snapshot.tabs.find(t => t.url.startsWith(fixture.origin))!;
      const p: TabPlan = { groups: [], close: [{ tabId: target.tabId, reason: "暂时不用" }], stash: [] };
      const first = fixture.task("tabs-propose", undefined, { plan: p }, 15000);
      await waitCondition(async () => (await message<{ proposal: TabProposal | null }>({ type: "omem-tabs:proposal:get" })).proposal?.taskId === first.taskId);
      const task = fixture.task("tabs-propose", undefined, { plan: p }, 7000);
      assert.equal((await fixture.waitResult(first)).result?.decision, "dismissed");
      const result = await fixture.waitResult(task); assert.equal(result.result?.decision, "pending"); assert.equal(await count(), 3);
      const pending = await message<{ proposal: TabProposal; pendingCount: number }>({ type: "omem-tabs:proposal:get" });
      assert.equal(pending.pendingCount, 1); assert.equal(pending.proposal.taskId, task.taskId); assert.equal(fixture.judges.length, 0);
      await message({ type: "omem-tabs:proposal:dismiss", id: pending.proposal.id });
    }
  } finally { await fixture.close(); await ext.close(); }
};
export const tabTidyCommands = { runTabTidy };
