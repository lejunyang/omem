import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { waitCondition } from "./wait-condition.ts";
import type { TabPlan, TabSnapshot, TabProposal, TabApplyResult, TabStash, ClosedTab } from "../src/shared/tabs/tab-tidy.ts";

/** 用扩展页面发 UI 消息，所有网页与 omem 都是本地假服务；不需要未交付的标签页界面。 */
const runTabTidy: BrowserCommand<["local" | "stash" | "ask" | "channel" | "alarm" | "large-stash" | "large-undo" | "late-title-stash" | "late-title-undo" | "late-title-encoded-stash" | "late-title-encoded-undo" | "late-title-active" | "windows" | "restore-window"], void> = async (ctx, scenario) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const lateTitle = scenario.startsWith("late-title-");
  const fixture = await startBridgeFixture({ pageDelayMs: scenario.startsWith("large-") || scenario === "restore-window" ? 300 : undefined,
    pageTitleDelayMs: lateTitle ? scenario === "late-title-active" ? 800 : 150 : undefined });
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
    if (scenario === "windows") {
      const before = await ext.evaluate(async origin => {
        const current = (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)); await chrome.tabs.remove(current[2].id!);
        await chrome.windows.create({ type: "normal", url: [origin + "/page?doc=window-two-a", origin + "/page?doc=window-two-b"], focused: true });
        return current.slice(0, 2);
      }, fixture.origin);
      await waitCondition(async () => await count() === 4);
      const originals = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)), fixture.origin);
      assert.equal(new Set(originals.map(t => t.windowId)).size, 2); assert.equal(originals.filter(t => t.windowId === before[0].windowId).length, 2);
      const rule = await message<{ plan: TabPlan; snapshot: TabSnapshot }>({ type: "omem-tabs:rule", rule: "site" });
      const result = await apply(rule.plan, rule.snapshot); assert.equal(result.result.grouped, 4); assert.deepEqual(result.result.skipped, []);
      const after = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)), fixture.origin);
      assert.equal(after.length, 4);
      for (const original of originals) {
        const tab = after.find(t => t.id === original.id)!; assert.equal(tab.windowId, original.windowId); assert.ok(tab.groupId >= 0);
        assert.equal((await ext.evaluate(id => chrome.tabGroups.get(id), tab.groupId)).windowId, original.windowId);
        await ext.evaluate(id => chrome.windows.get(id), original.windowId);
      }
      assert.equal(new Set(after.map(t => t.groupId)).size, 2);
    } else if (scenario === "large-stash" || scenario === "large-undo" || lateTitle || scenario === "restore-window") {
      await ext.evaluate(async origin => { const tabs = (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)); await chrome.tabs.remove(tabs.map(t => t.id!)); }, fixture.origin);
      // 无分组和有分组都覆盖；慢响应确保 create 返回时导航仍未提交。
      for (const grouped of scenario === "large-stash" || (lateTitle && scenario.endsWith("stash")) ? [false, true] : [scenario === "restore-window" || scenario === "late-title-active"]) {
        const urls = Array.from({ length: 12 }, (_, i) => {
          if (scenario.startsWith("late-title-encoded-")) {
            const paths = ["/page?q=%E9%A1%B9%E7%9B%AE", "/page/%E9%A1%B9%E7%9B%AE?doc=path", "/page?q=a%20b"];
            return fixture.origin + paths[i % paths.length] + "&doc=restore-" + i;
          }
          return fixture.origin + "/page?doc=restore-" + i;
        });
        await ext.evaluate(async urls => { for (const url of urls) await chrome.tabs.create({ url, active: false }); }, urls);
        await waitCondition(async () => await count() === 12);
        if (lateTitle) await waitCondition(async () => (await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)), fixture.origin))
          .every(t => t.title === "项目 A 操作页"));
        let snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
        const tabIds = snapshot.tabs.filter(t => t.url.startsWith(fixture.origin)).map(t => t.tabId);
        const windowId = snapshot.tabs.find(t => t.tabId === tabIds[0])!.windowId;
        let restoreWindowId = windowId;
        if (grouped) {
          await apply({ close: [], stash: [], groups: [{ title: "大组文档", color: "blue", tabIds }] }, snapshot);
          snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
        }
        const stashed = await apply({ close: [], groups: [], stash: [{ name: "十二页", tabIds }] }, snapshot);
        assert.equal(stashed.result.stashed, 12); assert.equal(await count(), 0);
        const list = await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" });
        let otherWindow: number | undefined;
        let activated: number | undefined;
        if (scenario === "late-title-active") {
          const opening = message({ type: "omem-tabs:stash:open", id: list.stash[0].id });
          // 第二页首段已经提交、标题仍在等待时激活，验证真实 Chrome 不会被随后休眠。
          await waitCondition(async () => {
            const tab = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), urls[1]);
            if (!tab || tab.status !== "loading" || tab.title === "项目 A 操作页") return false;
            activated = tab.id!; return true;
          });
          await ext.evaluate(id => chrome.tabs.update(id, { active: true }), activated!);
          await opening;
        } else if (scenario === "restore-window") {
          const opening = message({ type: "omem-tabs:stash:open", id: list.stash[0].id });
          // 从测试进程观察已创建的页，保证切换发生在恢复循环中，而非恢复完成后。
          let created: chrome.tabs.Tab[] = [];
          await waitCondition(async () => { created = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => (t.pendingUrl ?? t.url)?.startsWith(origin)), fixture.origin); return created.length >= 2; });
          // 恢复锁定首个新页的窗口，并不要求回到归档前的窗口。
          restoreWindowId = created.sort((a, b) => a.id! - b.id!)[0].windowId;
          // 无头浏览器不可靠地切换已存在窗口的焦点；新建一个有焦点的窗口可稳定复现当前窗口变化。
          otherWindow = (await ext.evaluate(() => chrome.windows.create({ type: "normal", url: "about:blank", focused: true }))).id!;
          assert.notEqual(otherWindow, restoreWindowId);
          assert.equal((await ext.evaluate(() => chrome.windows.getLastFocused())).id, otherWindow);
          await opening;
        } else if (scenario === "large-undo" || (lateTitle && scenario.endsWith("undo"))) await message({ type: "omem-tabs:undo" });
        else await message({ type: "omem-tabs:stash:open", id: list.stash[0].id });
        const restored = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)), fixture.origin);
        assert.equal(restored.length, 12); assert.deepEqual(restored.map(t => t.url).sort(), [...urls].sort());
        assert.ok(restored.every(t => t.windowId === restoreWindowId));
        assert.equal(restored.filter(t => t.discarded).length, activated === undefined ? 11 : 10);
        if (activated !== undefined) {
          const reading = restored.find(t => t.id === activated)!;
          assert.equal(reading.active, true); assert.equal(reading.discarded, false);
          assert.equal(reading.status, "complete"); assert.equal(reading.title, "项目 A 操作页");
        }
        if (grouped) {
          assert.ok(restored.every(t => t.groupId === restored[0].groupId));
          assert.equal((await ext.evaluate(id => chrome.tabGroups.get(id), restored[0].groupId)).title, "大组文档");
          assert.equal((await ext.evaluate(id => chrome.tabGroups.get(id), restored[0].groupId)).windowId, restoreWindowId);
        }
        // 大组恢复用例逐页验证唤醒；窗口切换用例保留另一个窗口的焦点，只核对地址、分组和归属。
        if (lateTitle) {
          assert.ok(restored.filter(t => t.discarded).every(t => t.title === "项目 A 操作页"), JSON.stringify(restored.map(t => ({ url: t.url, title: t.title }))));
          assert.deepEqual((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash, []);
          // 不激活休眠页就再次收起，确认写入的是页面标题，而非浏览器的临时网址标题。
          const current = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
          const again = await apply({ close: [], groups: [], stash: [{ name: "再次收起", tabIds: restored.map(t => t.id!) }] }, current);
          assert.equal(again.result.stashed, 12);
          const saved = (await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash[0];
          assert.ok(saved.tabs.every(t => t.title === "项目 A 操作页"));
          assert.deepEqual(saved.tabs.map(t => t.url).sort(), [...urls].sort());
          if (grouped) assert.ok(saved.tabs.every(t => t.group?.title === "大组文档" && t.group.color === "blue"));
          await message({ type: "omem-tabs:stash:remove", id: saved.id });
        } else if (scenario !== "restore-window") {
          for (const tab of restored) {
            await ext.evaluate(id => chrome.tabs.update(id, { active: true }), tab.id!);
            await waitCondition(async () => (await ext.evaluate(id => chrome.tabs.get(id), tab.id!)).status === "complete");
            assert.equal((await ext.evaluate(id => chrome.tabs.get(id), tab.id!)).url, tab.url);
          }
        }
        assert.deepEqual((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash, []);
        if (!lateTitle) await ext.evaluate(ids => chrome.tabs.remove(ids), restored.map(t => t.id!));
        if (otherWindow !== undefined) await ext.evaluate(id => chrome.windows.remove(id), otherWindow);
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
      await message({ type: "omem-tabs:closed:open", id: list.closed[0].id }); await waitCondition(async () => await count() === 3);
    } else if (scenario === "stash") {
      const snapshot = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
      const tabIds = snapshot.tabs.filter(t => t.url.startsWith(fixture.origin)).map(t => t.tabId);
      await apply({ close: [], stash: [], groups: [{ title: "项目 A 文档", color: "blue", tabIds }] }, snapshot);
      const current = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
      const result = await apply({ close: [], groups: [], stash: [{ name: "文档收起", tabIds: [...tabIds].reverse() }] }, current);
      assert.equal(result.result.stashed, 3, JSON.stringify(result)); assert.equal(await count(), 0);
      const list = await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" }); assert.equal(list.stash.length, 1);
      assert.equal(list.stash[0].tabs[0].group?.title, "项目 A 文档");
      const restored = await message<{ opened: number }>({ type: "omem-tabs:stash:open", id: list.stash[0].id });
      assert.equal(restored.opened, 3);
      // 创建标签页时目标可能还在 pendingUrl，等三个地址都提交到 url 后再读分组和 ID。
      await waitCondition(async () => await count() === 3);
      const groups = await ext.evaluate(() => chrome.tabGroups.query({})); assert.ok(groups.some(g => g.title === "项目 A 文档" && g.color === "blue"));
      assert.deepEqual((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash, []);
      const openedIds = await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)).map(t => t.id), fixture.origin);
      assert.equal((await message<{ opened: number }>({ type: "omem-tabs:undo" })).opened, 0);
      assert.deepEqual(await ext.evaluate(async origin => (await chrome.tabs.query({})).filter(t => t.url?.startsWith(origin)).map(t => t.id), fixture.origin), openedIds);
      // 保留列表副本只影响归档，不保留已打开页面的撤销资格。
      const again = (await message<{ snapshot: TabSnapshot }>({ type: "omem-tabs:snapshot" })).snapshot;
      await apply({ close: [], groups: [], stash: [{ name: "保留副本", tabIds: openedIds as number[] }] }, again);
      const kept = (await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash[0];
      const reopened = await message<{ opened: number }>({ type: "omem-tabs:stash:open", id: kept.id, keep: true });
      assert.equal(reopened.opened, 3);
      await waitCondition(async () => await count() === 3);
      assert.equal((await message<{ opened: number }>({ type: "omem-tabs:undo" })).opened, 0); assert.equal(await count(), 3);
      assert.equal((await message<{ stash: TabStash[] }>({ type: "omem-tabs:stash:list" })).stash[0].tabs.length, 3);
      await message({ type: "omem-tabs:stash:remove", id: kept.id });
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
      // 空名单仍会为标签页整理登记。管理页不能告诉本人后台已断开。
      await ext.goto(new URL("options.html#sites", ext.url()).href);
      const status = ext.getByTestId("admin-sites-status");
      await status.filter({ hasText: "已允许助手查看标签页清单" }).waitFor({ timeout: 10_000 });
      assert.doesNotMatch(await status.innerText(), /不向 omem 登记/);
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
      await message({ type: "omem-tabs:settings:set", settings: { allowAssistant: false } });
      await status.filter({ hasText: "添加站点后" }).waitFor({ timeout: 10_000 });
    }
  } finally { await fixture.close(); await ext.close(); }
};
export const tabTidyCommands = { runTabTidy };
