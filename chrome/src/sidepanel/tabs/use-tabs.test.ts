import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabPlan, TabSnapshot } from "../../shared/tabs/tab-tidy";
import { useTabs } from "./use-tabs";

// 生命周期钩子在单元测试里不跑（没有组件实例）：只测动作本身发了什么消息、状态怎么变
vi.mock("vue", async (original) => ({
  ...(await original<typeof import("vue")>()),
  onMounted: vi.fn(),
  onBeforeUnmount: vi.fn()
}));

afterEach(() => vi.unstubAllGlobals());

const snapshot: TabSnapshot = {
  takenAt: 42,
  urls: "redacted",
  omitted: 0,
  tabs: [
    { tabId: 1, windowId: 1, index: 0, title: "退款列表", url: "https://shop.example.test/refunds", host: "shop.example.test", pinned: false, active: true, audible: false, discarded: false },
    { tabId: 2, windowId: 1, index: 1, title: "退款单 7", url: "https://shop.example.test/refunds/7", host: "shop.example.test", pinned: false, active: false, audible: false, discarded: false }
  ]
};
const plan: TabPlan = { groups: [{ title: "shop.example.test", tabIds: [1, 2] }], close: [], stash: [] };

function harness(replies: Record<string, unknown>, permission = false) {
  const sent: Array<Record<string, unknown>> = [];
  const request = vi.fn().mockResolvedValue(permission);
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage: vi.fn(async (message: Record<string, unknown>) => {
        sent.push(message);
        const reply = replies[message.type as string];
        return typeof reply === "function" ? reply(message) : reply ?? { ok: true };
      }),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
    },
    permissions: { request, onAdded: { addListener: vi.fn() }, onRemoved: { addListener: vi.fn() } }
  });
  return { sent, request, tabs: useTabs() };
}

describe("「标签页」页的动作", () => {
  it("本地规则摆成草稿：当前页默认不勾，应用时只发勾中的", async () => {
    const h = harness({
      "omem-tabs:rule": { ok: true, plan, snapshot },
      "omem-tabs:apply": { ok: true, result: { grouped: 1, closed: 0, stashed: 0, skipped: [{ tabId: 1, why: "unchecked" }], decision: "applied" } },
      "omem-tabs:snapshot": { ok: true, snapshot }
    }, true);
    h.tabs.tabGroupsGranted.value = true;
    await h.tabs.runRule("site");
    expect(h.tabs.draft.value?.source).toEqual({ kind: "rule", rule: "site" });
    expect([...h.tabs.draft.value!.checked]).toEqual([2]);
    await h.tabs.apply();
    const apply = h.sent.find((message) => message.type === "omem-tabs:apply")!;
    expect(apply).toMatchObject({ snapshotAt: 42, selection: { tabIds: [2], explicitTabIds: [] } });
    expect(apply).not.toHaveProperty("proposalId");
    expect(h.request).not.toHaveBeenCalled();
    expect(h.tabs.draft.value).toBeNull();
    expect(h.tabs.outcome.value?.result.grouped).toBe(1);
  });

  it("要分组又没权限：先问一次；不给照样应用，结果里说分组没有名字和颜色", async () => {
    const h = harness({
      "omem-tabs:rule": { ok: true, plan, snapshot },
      "omem-tabs:apply": { ok: true, result: { grouped: 2, closed: 0, stashed: 0, skipped: [], decision: "applied", warnings: ["tab_groups_permission_required"] } },
      "omem-tabs:snapshot": { ok: true, snapshot }
    }, false);
    h.tabs.tabGroupsGranted.value = false;
    await h.tabs.runRule("site");
    h.tabs.toggle(1, true);
    await h.tabs.apply();
    expect(h.request).toHaveBeenCalledWith({ permissions: ["tabGroups"] });
    // 亲自勾的当前页进 explicitTabIds
    expect(h.sent.find((message) => message.type === "omem-tabs:apply")).toMatchObject({ selection: { tabIds: [1, 2], explicitTabIds: [1] } });
    expect(h.tabs.outcome.value).toMatchObject({ declinedGroups: true, notes: [] });
  });

  it("助手的方案应用时带 proposalId，不用了告诉后台", async () => {
    const proposal = { id: "proposal-a", plan, snapshotAt: 42, from: "assistant" };
    const h = harness({
      "omem-tabs:proposal:get": { ok: true, proposal, snapshot, pendingCount: 1, lastApply: null, auto: null },
      "omem-tabs:proposal:dismiss": { ok: true, pendingCount: 0 }
    });
    // 重读待处理的方案（打开侧边栏时 onMounted 做的是同一个 proposal:get）
    h.tabs.takeIncoming();
    await vi.waitFor(() => expect(h.tabs.draft.value?.source).toEqual({ kind: "assistant", proposalId: "proposal-a" }));
    expect(h.tabs.pendingCount.value).toBe(1);
    await h.tabs.dismiss();
    expect(h.sent.some((message) => message.type === "omem-tabs:proposal:dismiss" && message.id === "proposal-a")).toBe(true);
    expect(h.tabs.pendingCount.value).toBe(0);
  });

  it("让助手整理失败：固定原因换成大白话，取消不算错", async () => {
    const h = harness({ "omem-tabs:ask": { ok: false, reason: "old_version", error: "404" } });
    await h.tabs.ask("只留和退款改造有关的");
    expect(h.sent.find((message) => message.type === "omem-tabs:ask")).toMatchObject({ instruction: "只留和退款改造有关的" });
    expect(h.tabs.askError.value).toContain("升级 omem");
    expect(h.tabs.asking.value).toBeNull();

    const cancelled = harness({ "omem-tabs:ask": { ok: false, reason: "cancelled", error: "已取消整理" } });
    await cancelled.tabs.ask("");
    expect(cancelled.sent.find((message) => message.type === "omem-tabs:ask")).not.toHaveProperty("instruction");
    expect(cancelled.tabs.askError.value).toBe("");
  });
});
