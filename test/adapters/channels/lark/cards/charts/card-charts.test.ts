import { afterEach, describe, expect, it, vi } from "vitest";
import { asPicture, chartKey, chartPicture, chartSpec } from "../../../../../../src/adapters/channels/lark/cards/card-charts.ts";
import { viewCard } from "../../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { cardImages, viewFullyDrawn } from "../../../../../../src/adapters/channels/lark/cards/lark-ui.ts";
import { setLarkBotClient } from "../../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { viewSchema, type ChartComponent } from "../../../../../../src/kernel/asks/ui-blocks.ts";
import * as render from "../../../../../../src/kernel/charts/render.ts";
import { testApp } from "../../../../../helpers.ts";

vi.mock("../../../../../../src/kernel/charts/render.ts", async (real) => ({ ...await real<typeof render>(), toPng: vi.fn(async () => Buffer.from("png")) }));
const days = Array.from({ length: 14 }, (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`);
const chart = (more: object = {}) => viewSchema.parse([{ type: "chart", title: "日访问", kind: "line", unit: "人", labels: days, series: [{ name: "旧页面", values: days.map((_, i) => 900 - i * 50) }, { name: "新页面", values: days.map((_, i) => 100 + i * 45) }], ...more }])[0] as ChartComponent;
const crowded = () => chart({ marks: [2, 5, 8, 11].map((i) => ({ at: days[i], text: `第 ${i} 天的事` })), phases: [{ from: days[0], to: days[6], text: "灰度" }], partial: "截至 12:00" });
const elements = (card: Record<string, unknown>) => (card.body as { elements: Record<string, any>[] }).elements;
afterEach(() => { setLarkBotClient("main", null); vi.mocked(render.toPng).mockClear(); });

describe("charts in a Feishu card", () => {
  it("the card's own component takes a few marks; more, or ones that would run together on a phone, make it a picture", () => {
    expect(asPicture(chart())).toBe(false);
    expect(asPicture(chart({ marks: [{ at: days[3], text: "上线" }, { at: days[9], text: "公告" }] }))).toBe(false);
    expect(asPicture(crowded())).toBe(true);
    expect(asPicture(chart({ marks: [{ at: days[3], text: "全量上线" }, { at: days[4], text: "发布公告" }] }))).toBe(true);
    expect(asPicture(chart({ marks: [{ at: days[0], text: "这是一句很长的说明会伸到图外面去" }] }))).toBe(true);
    expect(asPicture(chart({ phases: [{ from: days[0], to: days[0], text: "只有一天的准备期" }] }))).toBe(true);
    // The day that is not over is left off a line, so a mark on it needs the picture.
    expect(asPicture(chart({ partial: "截至 12:00", marks: [{ at: days[13], text: "公告" }] }))).toBe(true);
  });

  it("a day that is not over leaves the line and is said underneath", async () => {
    const app = await testApp(), c = chart({ partial: "截至 12:00", marks: [{ at: days[5], text: "上线" }] }), spec = chartSpec(c) as Record<string, any>;
    expect(spec.data.values).toHaveLength(26);
    expect(spec.markLine[0]).toMatchObject({ x: "3/6", label: { text: "3/6 上线" } });
    const text = JSON.stringify(elements(await viewCard(app, { id: "uv1", title: "周报", components: [c] }))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
    expect(text).toContain("3/14 截至 12:00：旧页面 250 人，新页面 685 人");
  });

  it("uploads the picture in place of the chart, and falls back to the component with the marks in words", async () => {
    const app = await testApp(), c = crowded(), sent: Buffer[] = [];
    setLarkBotClient("main", { im: { image: { create: async ({ data }: { data: { image: Buffer } }) => (sent.push(data.image), { image_key: "img_chart" }) } } } as never);
    const view = [...Array.from({ length: 5 }, () => chart()), c], images = await cardImages(view, null, app);
    expect(images.get(chartKey(c))).toEqual({ key: "img_chart" });
    expect(sent).toHaveLength(1);
    const drawn = elements(await viewCard(app, { id: "uv2", title: "周报", components: view }, images));
    expect(drawn.filter((e) => e.tag === "chart")).toHaveLength(5);
    expect(JSON.stringify(drawn)).toContain("img_chart");
    // The picture is not one of the five charts a card takes.
    expect(viewFullyDrawn(view, images)).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(render.toPng).mockRejectedValueOnce(new Error("没有中文字体"));
    const none = await cardImages([c], null, app), plain = elements(await viewCard(app, { id: "uv3", title: "周报", components: [c] }, none));
    expect(none.size).toBe(0);
    expect(plain.filter((e) => e.tag === "chart")).toHaveLength(1);
    expect(plain.find((e) => e.tag === "chart")!.chart_spec.markLine).toBeUndefined();
    expect(JSON.stringify(plain)).toContain("第 8 天的事");
    expect(warn.mock.calls[0][0]).toContain("没有中文字体");
    warn.mockRestore();
  });

  it("the picture keeps what the card shows: groups side by side, stacks added up", () => {
    const groups = [{ name: "上周", values: days.map(() => 4) }, { name: "本周", values: days.map(() => 6) }], kind = (c: ChartComponent) => chartPicture(c).charts[0];
    expect(kind(chart({ kind: "bar", series: groups }))).toMatchObject({ kind: "columns", beside: true });
    expect(kind(chart({ kind: "bar", series: groups, stack: true }))).toMatchObject({ kind: "columns", beside: undefined });
    expect(kind(chart({ kind: "area", series: groups, stack: true }))).toMatchObject({ kind: "columns", beside: undefined });
    expect(kind(chart({ kind: "area", series: groups }))).toMatchObject({ kind: "trend", area: true });
  });

  it("a highlighted column keeps its colour and the rest fade; a funnel says what each step keeps", () => {
    const bar = chartSpec(chart({ kind: "bar", series: [{ name: "工单", values: days.map((_, i) => i + 3) }], highlight: days[13] })) as Record<string, any>;
    expect(bar.color).toMatchObject({ domain: ["其他", "要看的"] });
    expect(bar.data.values.filter((v: { s: string }) => v.s === "要看的")).toEqual([{ x: "3/14", s: "要看的", v: 16 }]);
    const funnel = chartSpec(chart({ kind: "funnel", labels: ["看到", "点击"], series: [{ name: "人", values: [200, 90] }] })) as Record<string, any>;
    expect(funnel).toMatchObject({ type: "funnel", isTransform: true, data: { values: [{ n: "看到", v: 200 }, { n: "点击", v: 90 }] } });
  });
});
