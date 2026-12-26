import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { artifactFile, listArtifacts } from "../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

/** Hosts without a Chinese font refuse to draw (render.ts); the layout tests still run there. */
const drawable = await import("../../../src/kernel/charts/render.ts").then(async ({ toPng }) => {
  const { layoutPicture } = await import("../../../src/kernel/charts/spec.ts"), { chartTheme } = await import("../../../src/kernel/charts/theme.ts"), { sample } = await import("../../../scripts/chart-samples.ts");
  return toPng(layoutPicture(chartTheme("lark"), sample("message"))).then(() => true, () => false);
});
const ctx = (app: Awaited<ReturnType<typeof testApp>>, runId: string | null) => ({ app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner" });
const picture = { title: "本周工单 12 单，比上周少 9 单", charts: [{ kind: "columns", labels: ["2026-03-06", "2026-03-13", "2026-03-20"], series: [{ name: "工单", values: [18, 21, 12] }], highlight: "2026-03-20" }] };

describe("make_chart", () => {
  it.runIf(drawable)("draws at three times the width of its place, in the style set for it, and keeps the PNG on the run", async () => {
    const app = await testApp(), r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "周报" });
    const out = await callTool(ctx(app, r.id), "make_chart", { ...picture, place: "document" });
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("报刊，2880×");
    const [art] = await listArtifacts(app, r.id), url = /地址：(\/api\/artifacts\/([^/]+)\/(chart-[0-9a-f]+\.png))/.exec(out.text)!;
    expect(art).toMatchObject({ caption: picture.title });
    expect(out.text).toContain(`<img path="@${url[1]}" />`);
    const file = (await artifactFile(app, url[2], url[3]))!.file;
    expect(await sharp(readFileSync(file)).metadata()).toMatchObject({ format: "png", width: 2880 });

    // A message takes the other style; the call's own style and colour go before both.
    expect((await callTool(ctx(app, r.id), "make_chart", picture)).text).toContain("飞书原生，1560×");
    app.config.answers.charts = { document: "soft", message: "press", color: "" };
    expect((await callTool(ctx(app, r.id), "make_chart", picture)).text).toContain("报刊，");
    const asked = await callTool(ctx(app, r.id), "make_chart", { ...picture, style: "soft", color: "#ffe066" });
    expect(asked.text).toContain("柔光面板，");
    expect(asked.text).toMatch(/主题色 #ffe066 太浅.*稍深的 #/);
  });

  it.runIf(drawable)("reads the numbers from a file a script wrote; what the call says goes before it", async () => {
    const app = await testApp(), r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "周报" });
    const dir = join(app.home, "chart-data");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "weekly.json"), `\uFEFF${JSON.stringify({ ...picture, place: "document_half" })}`);
    writeFileSync(join(dir, "broken.json"), "{");
    const box = { ...ctx(app, r.id), commandSandbox: { profile: {} as never, workspace: { ro: [], rw: [dir], privateTmp: null } } } as never;
    const out = await callTool(box, "make_chart", { path: "weekly.json", title: "另一个标题" });
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("报刊，1410×");
    expect((await listArtifacts(app, r.id))[0]).toMatchObject({ caption: "另一个标题" });
    expect((await callTool(box, "make_chart", { path: "broken.json" })).text).toContain("不是 JSON");
    expect((await callTool(box, "make_chart", { path: join(app.home, "config.json") })).text).toContain("找不到数据文件");
  });

  it("its help lists every kind of chart with its fields", async () => {
    const { helpText } = await import("../../../src/agents/tool-help.ts"), { toolSchemas } = await import("../../../src/kernel/tools/catalog.ts");
    const help = helpText(toolSchemas(null), "make_chart");
    for (const kind of ["trend", "columns", "compare", "metrics", "ranking", "funnel", "waterfall", "shares", "progress", "multiples", "heat", "gantt", "table"]) expect(help).toContain(`- kind: "${kind}"`);
    expect(help).toContain("milestones?: { at: string");
    expect(help).toContain("## 数据图表");
  });

  it("says what to change instead of drawing something wrong", async () => {
    const app = await testApp(), r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "周报" });
    const wrong = await callTool(ctx(app, r.id), "make_chart", { ...picture, charts: [{ ...picture.charts[0], highlight: "2026-04-01" }] });
    expect(wrong).toMatchObject({ isError: true });
    expect(wrong.text).toContain("2026-04-01");
    expect((await callTool(ctx(app, r.id), "make_chart", { title: "没有图" })).text).toContain("charts");
    expect((await callTool(ctx(app, r.id), "make_chart", { ...picture, color: "彩虹" })).text).toContain("不认识主题色");
    expect((await callTool(ctx(app, null), "make_chart", picture)).text).toContain("只在运行里可用");
    expect(await listArtifacts(app, r.id)).toEqual([]);
  });
});
