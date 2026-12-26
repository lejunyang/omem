import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { ToolContext } from "../../../src/kernel/tools/context.ts";
import { all } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import type { CanvasDraw } from "../../../src/loops/uidesign/canvas-layers.ts";
import { figmaPluginChannel, type CanvasTask } from "../../../src/loops/uidesign/figma-plugin/channel.ts";
import { canvasAnnotate, canvasDraw, canvasFromProto, canvasSelection, canvasStatus } from "../../../src/loops/uidesign/figma-plugin/tools.ts";
import { probeToLayers } from "../../../src/loops/uidesign/probe/to-layers.ts";
import { readProbe, saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import type { Probe, ProbeNode, Spec } from "../../../src/loops/uidesign/types.ts";
import { DEFAULT_TOLERANCE } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

const ctxOf = (app: ToolContext["app"], userId = "owner"): ToolContext => ({ app, actor: "agent", runId: null, tools: null, spaces: null, spaceId: "personal", userId });
const frame = { document: { id: "1:2", name: "退款详情", type: "FRAME", absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 600 }, layoutMode: "VERTICAL", itemSpacing: 12,
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }],
  children: [{ id: "1:3", name: "标题", type: "TEXT", characters: "退款详情", absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 24 }, style: { fontSize: 16, fontWeight: 600 } }] }, components: {}, componentSets: {} };

const sessions: Record<string, string> = {};
/** A plugin that answers the next task with `answer(task)`. */
async function plugin(app: ToolContext["app"], userId: string, answer: (t: CanvasTask) => Record<string, unknown> | { error: string }) {
  const ch = figmaPluginChannel(app);
  // One plugin window per person: answering again is the same session saying hello again.
  const who = { pairingId: `p-${userId}`, userId }, session = (sessions[userId] ??= randomUUID());
  ch.hello(who, { session, fileKey: "FILEKEY1", fileName: "退款改造", page: { id: "0:1", name: "页面 1" }, version: "0.1.0", selection: { count: 1, names: ["退款详情"] } });
  const seen: CanvasTask[] = [];
  const loop = (async () => {
    const { tasks } = await ch.poll(who, session);
    for (const t of tasks) {
      if (t.kind === "cancel") continue;
      seen.push(t as CanvasTask);
      const r = answer(t as CanvasTask);
      ch.result(who, (t as CanvasTask).taskId, "error" in r ? { ok: false, error: r.error as string } : { ok: true, result: r });
    }
  })();
  return { seen, loop };
}

it("插件没开时立刻说明；开着时报文件、页面和选中", async () => {
  const app = await testApp();
  expect(await canvasStatus(ctxOf(app))).toContain("Figma 插件没开着");
  await expect(canvasSelection(ctxOf(app), {}, "personal")).rejects.toThrow("Figma 插件没开着");
  await plugin(app, "owner", () => ({}));
  expect(await canvasStatus(ctxOf(app))).toContain("文件「退款改造」（key FILEKEY1），页面「页面 1」，选中 1 个：退款详情");
});

it("读选中：节点树存成 Figma 来源的页面快照", async () => {
  const app = await testApp();
  const p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", fileName: "退款改造", page: { id: "0:1", name: "页面 1" }, nodes: [{ id: "1:2", json: frame }], variables: {} }));
  const text = await canvasSelection(ctxOf(app), {}, "personal");
  await p.loop;
  const handle = /页面快照 (prb\w+)/.exec(text)![1];
  const probe = readProbe(app, handle)!;
  expect(probe.source).toBe("figma");
  expect(probe.url).toBe("https://www.figma.com/design/FILEKEY1?node-id=1-2");
  expect(probe.root).toMatchObject({ id: "1:2", style: { dir: "column", gap: 12, bg: "#ffffff" }, children: [{ text: "退款详情" }] });
});

it("只画新图层不用确认；改已有图层没确认就是没有执行；都写审计", async () => {
  const app = await testApp();
  let p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", fileName: "退款改造", page: { id: "9:1", name: "AI 草稿" }, created: [{ id: "9:2", name: "卡片" }], changed: [], failed: [{ path: "卡片/图标", reason: "组件 key 不存在" }], readback: [{ id: "9:2", json: frame }] }));
  const drawn = await canvasDraw(ctxOf(app), { layers: [{ type: "frame", name: "卡片", children: [{ type: "text", text: "你好" }] }] }, "personal");
  await p.loop;
  const task = p.seen[0];
  expect((task.args as CanvasDraw).page).toBe("AI 草稿");
  expect(drawn).toContain("画了 1 个顶层图层");
  expect(drawn).toContain("卡片/图标：组件 key 不存在");
  expect(drawn).toMatch(/页面快照 prb\w+/);

  p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", fileName: "退款改造", page: { id: "9:1", name: "AI 草稿" }, confirmed: false, declined: true, created: [], changed: [] }));
  const declined = await canvasDraw(ctxOf(app), { changes: [{ node: "1:3", set: { text: "新标题" } }] }, "personal");
  await p.loop;
  expect(declined).toContain("没有执行");
  // A plugin that claims to have changed layers without the designer's OK is not believed.
  p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", created: [], changed: [{ id: "1:3", name: "标题" }] }));
  await expect(canvasDraw(ctxOf(app), { changes: [{ node: "1:3", set: { text: "新标题" } }] }, "personal")).rejects.toThrow("没有确认");
  await p.loop;

  const rows = await all<{ actor: string; action: string; target: string; detail: string }>(app.db, "select actor, action, target, detail from audit_events where action like 'figma.canvas.%' order by id");
  expect(rows.map((r) => [r.actor, r.action, r.target, JSON.parse(r.detail).executed])).toEqual([["owner", "figma.canvas.draw", "FILEKEY1", true], ["owner", "figma.canvas.draw", "FILEKEY1", false]]);
  expect(JSON.parse(rows[0].detail)).toMatchObject({ page: "AI 草稿", created: 1, failed: 1 });
});

it("本人不能经工具画到成员的画布上：任务只给调用者自己的插件", async () => {
  const app = await testApp();
  await createUser(app, { name: "小王", id: "wang" });
  await plugin(app, "wang", () => ({ created: [] }));
  await expect(canvasDraw(ctxOf(app, "owner"), { layers: [{ type: "rect", width: 10, height: 10 }] }, "personal")).rejects.toThrow("Figma 插件没开着");
});

it("标注：给问题清单，插件优先用 Figma 的标注", async () => {
  const app = await testApp();
  const p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", page: { id: "0:1", name: "页面 1" }, annotated: 1, labeled: 1, missing: ["5:5"] }));
  const text = await canvasAnnotate(ctxOf(app), { items: [{ node: "1:3", text: "字号不在规范里" }, { node: "1:4", text: "颜色不对", level: "error" }, { node: "5:5", text: "x" }] });
  await p.loop;
  expect(p.seen[0].args).toMatchObject({ mode: "auto", clear: false });
  expect(text).toContain("标了 2 个问题");
  expect(text).toContain("1 个节点在文件里找不到");
  expect(await all(app.db, "select action from audit_events where action = 'figma.canvas.annotate'")).toHaveLength(1);
});

const node = (over: Partial<ProbeNode>): ProbeNode => ({ id: "n", sel: "n", tag: "div", box: [0, 0, 100, 40], style: {}, children: [], ...over });
const spec: Spec = {
  name: "示例", tokens: { version: 1, color: { primary: "#1677ff", bg: { light: "#ffffff", dark: "#000000" } }, space: [8, 16], radius: [4], font: { size: [14, 16], weight: [400] },
    figmaVars: { "color.primary": "VK_PRIMARY", "color.bg": "VK_BG", "space.16": "VK_S16", "radius.4": "VK_R4" } },
  components: [{ name: "Button", figma: { key: "CK_BUTTON" }, variants: { Type: { Primary: { prop: "type", value: "primary" } } } }, { name: "StatCard", kind: "custom" }],
  patterns: [], rules: [], exceptions: [], tolerance: DEFAULT_TOLERANCE, readme: "",
};
const probe: Probe = {
  source: "browser", url: "https://shop.example.com/refund/1", viewport: [375, 600], dpr: 2, at: "2026-12-01T00:00:00Z",
  root: node({ id: "root", tag: "body", box: [0, 0, 375, 600], style: { bg: "rgb(255, 255, 255)", dir: "column", gap: 16, pad: [16, 16, 16, 16], align: "stretch" }, children: [
    node({ id: "t", tag: "h1", text: "退款详情", style: { color: "rgb(22, 119, 255)", fontSize: 16, fontWeight: 600 } }),
    node({ id: "b", tag: "button", comp: { name: "Button", variants: { Type: "Primary" } }, children: [node({ id: "bt", tag: "span", text: "撤回申请" })] }),
    node({ id: "c", comp: { name: "StatCard", custom: true }, style: { bg: "#fafafa", radius: 4, border: "1px solid rgb(230, 230, 230)" }, children: [node({ id: "ct", text: "¥12.00", style: { fontSize: 14 } })] }),
    node({ id: "x", comp: { name: "Tag" }, style: { radius: 6 } }),
    node({ id: "z", box: [0, 0, 0, 0] }),
  ] }),
};

it("快照转图层：组件换实例、令牌绑变量、自有块按样式画、认不出的组件写死", () => {
  const out = probeToLayers(probe, spec, { name: "退款详情 · 审核中" });
  const [title, button, card, tag] = out.root.children!;
  expect(out.root).toMatchObject({ type: "frame", name: "退款详情 · 审核中", fill: { var: "VK_BG", value: "#ffffff" }, layout: { dir: "column", gap: { var: "VK_S16" }, pad: [{ var: "VK_S16" }, { var: "VK_S16" }, { var: "VK_S16" }, { var: "VK_S16" }] } });
  expect(title).toMatchObject({ type: "text", text: "退款详情", color: { var: "VK_PRIMARY", value: "#1677ff" } });
  expect(title.font).toEqual({ size: 16, weight: 600 });
  expect(title.x).toBeUndefined();
  expect(button).toMatchObject({ type: "instance", component: { key: "CK_BUTTON", set: true, variant: { Type: "Primary" }, props: { text: "撤回申请" } } });
  expect(card).toMatchObject({ type: "frame", name: "StatCard", fill: "#fafafa", radius: { var: "VK_R4", value: 4 }, stroke: { color: "#e6e6e6", weight: 1 }, children: [{ type: "text", text: "¥12.00" }] });
  expect(tag).toMatchObject({ type: "frame", name: "Tag", radius: 6 });
  expect(out.root.children).toHaveLength(4);
  expect(out.stats).toMatchObject({ instances: 1, custom: 1, unknownComps: ["Tag"], skipped: 1 });
  expect(out.notes.join("")).toContain("Tag");
  // No spec: nothing bound, nothing an instance.
  const plain = probeToLayers(probe, null);
  expect(plain.root.fill).toBe("#ffffff");
  expect(plain.root.children![1].type).toBe("frame");
  expect(plain.stats.bound).toBe(0);
});

it("按原型快照生成图层：转成图层描述后交给插件画", async () => {
  const app = await testApp();
  const handle = saveProbe(app, null, probe, "personal");
  const p = await plugin(app, "owner", () => ({ fileKey: "FILEKEY1", fileName: "退款改造", page: { id: "9:1", name: "AI 草稿" }, created: [{ id: "9:2", name: "页面快照" }], changed: [] }));
  const text = await canvasFromProto(ctxOf(app), { proto: handle }, "personal");
  await p.loop;
  const draw = p.seen[0].args as CanvasDraw;
  expect(draw.layers).toHaveLength(1);
  expect(draw.layers[0].children!.map((l) => l.type)).toEqual(["text", "frame", "frame", "frame"]);
  expect(text).toContain("没有设计规范");
  expect(text).toContain("画了 1 个顶层图层");
});
