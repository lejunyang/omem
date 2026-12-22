/// <reference path="../../web/src/env.d.ts" />
import { afterEach, expect, it, vi } from "vitest";
import { createSSRApp, effectScope, h, nextTick, reactive, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";
import { followMe, type Me } from "../../web/src/lib/caps.ts";
import { useUsage, type Usage } from "../../web/src/modules/insights/lib/usage.ts";
import { describeCapability } from "../../web/src/modules/members/lib/capability-areas.ts";
import RoleCapabilities from "../../web/src/modules/members/components/RoleCapabilities.vue";

const grant = "insights.all.view";
const totals = { runs: 2, reportedRuns: 1, inputTokens: 0, outputTokens: null, totalTokens: 0 };
function result(scope: Usage["scope"], canViewAll = true): Usage {
  return { scope, from: "2026-12-01", to: "2026-12-22", timezone: "UTC", canViewAll, totals, daily: [], models: [],
    ...(scope === "all" ? { members: [{ name: "小王", ...totals }, { name: "小王", ...totals }] } : {}) };
}
const scopes: ReturnType<typeof effectScope>[] = [];
function usage(caps: string[], query: Record<string, string>) {
  const me = ref<Me | null>({ id: "sample", role: "member", caps, perms: [], spaces: [], spaceCaps: { "metrics.view": "*" } });
  followMe(() => me.value);
  const route = reactive({ query });
  const scope = effectScope();
  scopes.push(scope);
  const calls: { url: string; finish: (r: Usage) => void; fail: (e: unknown) => void }[] = [];
  const page = scope.run(() => useUsage(route, url => new Promise((finish, fail) => calls.push({ url, finish, fail }))))!;
  return { ...page, route, me, calls };
}
afterEach(() => {
  scopes.splice(0).forEach(s => s.stop());
  followMe(() => null);
  vi.unstubAllGlobals();
});

it("loads only self by default and never forwards a member, drawer or invalid date", async () => {
  const page = usage([], { scope: "all", member: "sample", detail: "runs", from: "2026-02-30" });
  expect(page.calls.map(c => c.url)).toEqual(["/api/insights/usage?scope=self"]);
  page.calls[0].finish(result("self"));
  await nextTick();
  expect(page.canViewAll.value).toBe(false);
  expect(page.report.value?.totals.inputTokens).toBe(0);
  expect(page.report.value?.totals.outputTokens).toBeNull();
  page.me.value!.caps = [grant];
  page.route.query = {};
  await nextTick();
  expect(page.calls[1].url).toBe("/api/insights/usage?scope=self");
});

it("clears team totals on revocation and ignores replies for old filters, grants and viewers", async () => {
  const page = usage([grant], { scope: "all", from: "2026-12-01", to: "2026-12-22", detail: "runs" });
  expect(page.calls[0].url).toBe("/api/insights/usage?scope=all&from=2026-12-01&to=2026-12-22");
  page.route.query.from = "2026-12-02";
  await nextTick();
  page.calls[1].finish(result("all"));
  await nextTick();
  expect(page.report.value?.members).toHaveLength(2);
  page.me.value!.caps = [];
  await nextTick();
  expect(page.report.value).toBeUndefined();
  expect(page.calls[2].url).toContain("scope=self");
  page.me.value!.id = "another";
  await nextTick();
  page.calls[0].finish(result("all"));
  page.calls[2].finish(result("self"));
  await nextTick();
  expect(page.report.value).toBeUndefined();
  page.me.value!.modulesOff = ["insights"];
  await nextTick();
  page.calls[3].finish(result("self"));
  await nextTick();
  expect(page.report.value).toBeUndefined();
  expect(page.calls).toHaveLength(4);
});

it.each(["forbidden", "canViewAll"])("falls back to self on server denial (%s)", async denial => {
  const page = usage([grant], { scope: "all" });
  if (denial === "forbidden") page.calls[0].fail({ status: 403 });
  else page.calls[0].finish(result("all", false));
  await nextTick();
  await nextTick();
  expect(page.report.value).toBeUndefined();
  expect(page.canViewAll.value).toBe(false);
  expect(page.calls.map(c => c.url)).toEqual(["/api/insights/usage?scope=all", "/api/insights/usage?scope=self"]);
});

it("renders every role checkbox, with assistant defaults and individual settings outside the choices", async () => {
  const catalog = [...Array.from({ length: 63 }, (_, i) => "work.test" + i), grant, "listen.own", "skills.own"].map(key =>
    describeCapability({ key, name: key, description: "", area: key.split(".")[0], scope: "global", action: "view",
      presets: [], assignment: key.endsWith(".own") ? "member-assist" : "role", explicitOnly: key === grant }));
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/settings", component: RoleCapabilities }] });
  await router.push("/settings");
  const app = createSSRApp({ render: () => h(RoleCapabilities, {
    catalog, modelValue: ["listen.own", grant], scope: "global", defaults: { listen: false, skills: true },
    users: [{ id: "member", name: "小夏", status: "active", role: "member" }],
  }) }).use(router);
  const html = await renderToString(app);
  expect(html.match(/role="checkbox"/g)).toHaveLength(64);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  expect(html).toContain("需明确授予");
  expect(html).toContain("观察自己的群 · 默认关");
  expect(html).toContain("建自己的技能 · 默认开");
  expect(html).toContain("为成员单独设置");
  expect(html).toContain("/settings?card=member-assist");
});
