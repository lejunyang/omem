/// <reference path="../../web/src/env.d.ts" />
import { createSSRApp, effectScope, nextTick, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { followMe } from "../../web/src/lib/caps.ts";
import UsageSummary from "../../web/src/modules/insights/components/UsageSummary.vue";
import * as usage from "../../web/src/modules/insights/lib/usage.ts";

const route = reactive<{ query: Record<string, string> }>({ query: {} });
const replace = vi.fn();
vi.mock("vue-router", () => ({ useRoute: () => route, useRouter: () => ({ replace }) }));
vi.mock("../../web/src/api.ts", () => ({ get: vi.fn() }));
vi.mock("../../web/src/store.ts", () => ({ state: { spaces: [{ id: "a", name: "项目 A" }] } }));
vi.mock("../../web/src/ui/charts/MetricRow.vue", () => ({ default: { props: ["items"], template: '<span v-for="i in items">{{ i.label }} {{ i.value }}</span>' } }));
vi.mock("../../web/src/ui/VirtualList.vue", () => ({ default: { props: ["items"], template: '<slot v-for="item in items" :item="item" />' } }));

const totals = { runs: 2, reportedRuns: 1, inputTokens: 0, outputTokens: null, totalTokens: null };
const legacy = { from: "2026-12-01", to: "2026-12-22", timezone: "UTC", canViewAll: true, totals, daily: [], models: [] };
afterEach(() => { followMe(() => null); vi.restoreAllMocks(); });

it("sends space in both scopes, limits role to all and clears filters without losing dates", async () => {
  followMe(() => ({ role: "member", caps: ["insights.all.view"], spaces: ["a"], perms: [] }));
  const query = { scope: "all", space: "a", role: " 设计 & 研发 ", from: legacy.from, detail: "ignored" };
  route.query = query;
  const request = vi.fn(async (url: string): Promise<usage.Usage> => ({ ...legacy, scope: url.includes("scope=all") ? "all" : "self" }));
  const effects = effectScope();
  const view = effects.run(() => usage.useUsage(route, request))!;
  try {
    expect(request).toHaveBeenLastCalledWith("/api/insights/usage?scope=all&from=2026-12-01&space=a&role=" + encodeURIComponent("设计 & 研发").replaceAll("%20", "+"));
    route.query = { ...query, scope: "self" };
    await nextTick();
    expect(request).toHaveBeenLastCalledWith("/api/insights/usage?scope=self&from=2026-12-01&space=a");
    vi.spyOn(usage, "useUsage").mockReturnValueOnce(view);
    const html = await renderToString(createSSRApp(UsageSummary));
    expect(html).toContain("项目 A");
    expect(html).not.toMatch(/当前角色|受益账号活动|参与者|活跃天数/);
    expect(replace).toHaveBeenCalledWith({ query: { tab: "usage", scope: "self", from: legacy.from, space: "a" } });
    route.query = { scope: "self", from: legacy.from };
    await nextTick();
    expect(request).toHaveBeenLastCalledWith("/api/insights/usage?scope=self&from=2026-12-01");
  } finally { effects.stop(); }
});

it("renders only aggregates and distinguishes zero from missing timings and tokens", async () => {
  followMe(() => ({ role: "owner", spaces: null, perms: [] }));
  route.query = { scope: "all", role: "editor" };
  const member = { ...totals, name: "小林", manualRootAsks: 1, activeDays: 0, message: "隐藏文本", runId: "private-run" };
  const effects = effectScope();
  const view = effects.run(() => usage.useUsage(route, async () => ({
    ...legacy, scope: "all", members: [member], scenes: [{ ...totals, scene: "问答" }],
    activity: { membersWithRuns: 1, activeMembers: 1, manualRootAsks: 1, completedRuns: 1, failedRuns: 1,
      timedCompletedRuns: 1, medianAgentMinutes: 0, timedManualAsks: 0, medianManualAskMinutes: null },
    participation: { distinctParticipants: 2, members: 1, guests: 1, regularActiveIdentities: 0, regularMinDays: 3,
      manualTriggerRuns: 2, requestRuns: 2, unidentifiedRuns: 0, unresolvedNameLabels: 0, botRuns: 1, mentionRuns: 1 },
  })))!;
  await nextTick();
  effects.stop();
  vi.spyOn(usage, "useUsage").mockReturnValueOnce(view);
  const html = await renderToString(createSSRApp(UsageSummary));
  for (const text of ["editor", "小林", "活跃天数", "问答", "访客 1", "至少 3 天", "0 分钟", "暂无耗时", "未上报"]) expect(html).toContain(text);
  expect(html).not.toMatch(/隐藏文本|private-run|href=/);
});
