/// <reference path="../../../web/src/env.d.ts" />
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, expect, it, vi } from "vitest";
import AsksBackfillSettings from "../../../web/src/modules/search/components/AsksBackfillSettings.vue";

vi.mock("vue", async original => {
  const vue = await original<typeof import("vue")>();
  return { ...vue, onMounted: vue.onServerPrefetch };
});
const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("../../../web/src/api.ts", () => ({ get, put }));
vi.mock("../../../web/src/lib/caps.ts", () => ({ hasPerm: () => true, settingsCard: () => ({ view: true, edit: true }) }));
vi.mock("../../../web/src/store.ts", () => ({ state: { me: null }, fmtTime: (s: string) => s, relTime: (s: string) => s, toast: vi.fn() }));
vi.mock("../../../web/src/ui/HelpText.vue", () => ({ default: { render: () => null } }));
// The web client uses bundler resolution; the root test project uses NodeNext.
const { loadAsks, saveMemoryAsks, savePageAsks } = await import("../../../web/src/modules/search/lib/" + "asks.ts");
afterEach(() => { get.mockReset(); put.mockReset(); });

it("saves only questions to dedicated URLs and uses the server's normalized response", async () => {
  put.mockResolvedValue({ asks: ["如何核对协议版本"] });
  const page = { meta: { title: "旧标题", summary: "旧摘要" }, body: "旧正文" };
  expect(await savePageAsks({ space: "project A", slug: "guides/入口" }, page, [" 如何核对协议版本 "])).toEqual(["如何核对协议版本"]);
  expect(put).toHaveBeenLastCalledWith("/api/wiki/project%20A/asks/guides/%E5%85%A5%E5%8F%A3", { asks: [" 如何核对协议版本 "] });
  expect(await saveMemoryAsks("m/a", [])).toEqual({ asks: ["如何核对协议版本"] });
  expect(put).toHaveBeenLastCalledWith("/api/memories/m%2Fa/asks", { asks: [] });
  get.mockResolvedValue({ memory: { id: "m/a", subject: "协议校验", asks: ["原来的问法"] } });
  const loaded = await loadAsks({ kind: "memory", id: "m/a" });
  expect(await loaded.save([])).toEqual(["如何核对协议版本"]);
});

it.each([undefined, { pages: 0, memories: 0 }, { pages: 1234, memories: 5678 }])("renders optional pending counts including zero (%j)", async pending => {
  get.mockResolvedValue({ schedules: [{ id: "asks-backfill", kind: "asks-backfill", cron: "20 4 * * *", enabled: false, lastRunAt: null, config: { batchesPerDay: 5 } }], next: { "asks-backfill": null }, pending });
  const html = await renderToString(createSSRApp(AsksBackfillSettings));
  expect(html).toContain("给旧知识补写问法");
  if (pending) expect(html).toContain(`还有 ${pending.pages} 个页面、${pending.memories} 条记忆没有问法`);
  else expect(html).not.toContain("条记忆没有问法");
});
