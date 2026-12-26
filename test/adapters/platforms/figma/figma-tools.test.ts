import { existsSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { listArtifacts } from "../../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { setFeatureOff } from "../../../../src/kernel/identity/connections/connections.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { loadPlugins } from "../../../../src/kernel/modules/plugins/registry.ts";
import { componentCatalog } from "../../../../plugins/figma/components.ts";
import { fileKey, nodeId } from "../../../../plugins/figma/api.ts";
import { figmaColor, figmaToProbe, fitProbes, type FigmaNode } from "../../../../plugins/figma/probe.ts";
import { numberKind, variablesToTokens } from "../../../../plugins/figma/tokens.ts";
import type { Probe, ProbeNode } from "../../../../src/loops/uidesign/types.ts";
import { testApp } from "../../../helpers.ts";

/**
 * The Figma tools of the interface-design work (docs/v2/loops/ui-design.md §9): nodes as the page tree,
 * renders kept as artifacts, variables and styles as tokens, components with their variants.
 * Figma is a fake answering the host's fetch.
 */
type Call = { url: string; method: string; body: string; auth: string };
const calls: Call[] = [];
let routes: [RegExp, (c: Call) => unknown][] = [];
setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
  const c = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "", auth: new Headers(init?.headers).get("authorization") ?? "" };
  calls.push(c);
  const hit = routes.find(([re]) => re.test(c.url));
  if (!hit) return new Response(`no route ${c.url}`, { status: 404 });
  const v = hit[1](c);
  return v instanceof Response ? v : new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
}) as typeof fetch);

afterAll(() => setAuthFetchForTests(null));

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

/** A card: a column with padding, a title text bound to a variable, and a button instance in a row. */
const CARD: FigmaNode = {
  id: "1:2", name: "退款卡片", type: "FRAME", absoluteBoundingBox: box(100, 200, 360, 180),
  layoutMode: "VERTICAL", itemSpacing: 12, paddingTop: 16, paddingRight: 20, paddingBottom: 16, paddingLeft: 20,
  primaryAxisAlignItems: "MIN", counterAxisAlignItems: "CENTER",
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } } }],
  strokes: [{ type: "SOLID", color: { r: 0.9, g: 0.9, b: 0.9 } }], strokeWeight: 1, cornerRadius: 8,
  effects: [{ type: "DROP_SHADOW", color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 2 }, radius: 8, spread: 0 }],
  boundVariables: { itemSpacing: { type: "VARIABLE_ALIAS", id: "VariableID:2:1" }, paddingLeft: { type: "VARIABLE_ALIAS", id: "VariableID:2:2" } },
  children: [
    {
      id: "1:3", name: "标题", type: "TEXT", characters: "申请退款", absoluteBoundingBox: box(120, 216, 320, 22),
      fills: [{ type: "SOLID", color: { r: 0.1, g: 0.1, b: 0.1 } }], style: { fontFamily: "Inter", fontSize: 16, fontWeight: 600, lineHeightPx: 22 },
      boundVariables: { fontSize: [{ type: "VARIABLE_ALIAS", id: "VariableID:3:1" }] },
    },
    { id: "1:9", name: "隐藏的", type: "TEXT", visible: false, characters: "不显示" },
    {
      id: "1:4", name: "按钮", type: "INSTANCE", componentId: "10:1", absoluteBoundingBox: box(120, 250, 88, 32),
      componentProperties: { "Type#1:0": { type: "VARIANT", value: "Primary" }, "Label#2:0": { type: "TEXT", value: "提交" } },
      fills: [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 1 }, opacity: 0.5 }], cornerRadius: 4,
      children: [{ id: "I1:4;10:2", name: "文字", type: "TEXT", characters: "提交", absoluteBoundingBox: box(136, 256, 56, 20), style: { fontSize: 14, fontWeight: 400 } }],
    },
  ],
};
/** The card with thirty rows, each a frame holding a line of text: too long for a small answer. */
const BIG: FigmaNode = {
  ...CARD,
  children: [...CARD.children!, ...Array.from({ length: 30 }, (_, i): FigmaNode => ({
    id: `4:${i}`, name: `第 ${i} 行`, type: "FRAME", absoluteBoundingBox: box(120, 300 + i * 20, 320, 20),
    children: [{ id: `5:${i}`, name: "说明", type: "TEXT", characters: "退款会原路退回，一般三个工作日内到账", absoluteBoundingBox: box(120, 300 + i * 20, 320, 20), style: { fontSize: 12 } }],
  }))],
};
const LIBRARY = { components: { "10:1": { key: "ck1", name: "Type=Primary, Size=Large", componentSetId: "10:0" } }, componentSets: { "10:0": { key: "sk1", name: "Button" } } };

describe("figma node tree as a page tree", () => {
  it("turns auto layout, text, an instance and bound variables into ProbeNode", () => {
    const root = figmaToProbe(CARD, { depth: 4, library: LIBRARY, variables: { "VariableID:1:1": "color/surface", "VariableID:2:1": "space/3" } });
    expect(root).toMatchObject({ id: "1:2", sel: "1:2", tag: "frame", name: "退款卡片", box: [0, 0, 360, 180] });
    expect(root.style).toEqual({ bg: "#ffffff", radius: 8, border: "1px solid #e6e6e6", shadow: "0px 2px 8px 0px #0000001a", dir: "column", gap: 12, pad: [16, 20, 16, 20], align: "center", justify: "start" });
    // Unknown names stay as ids; padding and gap each name their variable once.
    expect(root.vars).toEqual({ bg: "color/surface", gap: "space/3", pad: "VariableID:2:2" });
    // Hidden layers are left out; boxes are relative to the parent's content box (inside its padding).
    expect(root.children.map((c) => c.id)).toEqual(["1:3", "1:4"]);
    const [title, button] = root.children;
    expect(title).toMatchObject({ tag: "text", text: "申请退款", box: [0, 0, 320, 22], style: { color: "#1a1a1a", fontSize: 16, fontWeight: 600, lineHeight: 22 }, vars: { fontSize: "VariableID:3:1" } });
    expect(button.comp).toEqual({ name: "Button", variants: { Type: "Primary" } });
    expect(button.box).toEqual([0, 34, 88, 32]);
    expect(button.style.bg).toBe("#3366ff80");
    expect(button.children[0]).toMatchObject({ id: "I1:4;10:2", box: [16, 6, 56, 20] });
  });

  it("reads variants from the component's name when the instance does not list them", () => {
    const n = figmaToProbe({ ...CARD.children![2], componentProperties: undefined }, { library: LIBRARY });
    expect(n.comp).toEqual({ name: "Button", variants: { Type: "Primary", Size: "Large" } });
  });

  it("stops at the depth and cuts the deepest level first to fit a size", () => {
    const shallow = figmaToProbe(CARD, { depth: 0 });
    expect(shallow.children).toEqual([]);
    expect(shallow.more).toBe(2);
    const full: Probe = { source: "figma", url: "u", viewport: [360, 180], dpr: 1, at: "t", root: figmaToProbe(CARD, { depth: 4, library: LIBRARY }) };
    const all = JSON.stringify([full]).length;
    expect(fitProbes([full], all + 10)).toMatchObject({ cut: false, depth: 2 });
    const cut = fitProbes([full], all - 50);
    expect(cut.cut).toBe(true);
    expect(cut.depth).toBe(1);
    const button = cut.items[0].root.children[1] as ProbeNode;
    expect(button.children).toEqual([]);
    expect(button.more).toBe(1);
    expect(fitProbes([full], 50).depth).toBe(-1);
  });

  it("reads ids from links", () => {
    expect(fileKey("https://www.figma.com/design/AbC123/示例商城?node-id=1-2")).toBe("AbC123");
    expect(fileKey("https://www.figma.com/design/AbC123/branch/Br9/x")).toBe("Br9");
    expect(nodeId("https://www.figma.com/design/AbC123/x?node-id=12-34&t=1")).toBe("12:34");
    expect(nodeId("I1-4;10-2")).toBe("I1:4;10:2");
    expect(figmaColor({ r: 1, g: 0, b: 0, a: 0.5 })).toBe("#ff000080");
  });
});

const meta = {
    variableCollections: {
      c1: { id: "c1", name: "Colors", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light" }, { modeId: "m2", name: "Dark" }] },
      c2: { id: "c2", name: "Primitives", defaultModeId: "p1", modes: [{ modeId: "p1", name: "Value" }] },
      c3: { id: "c3", name: "Size", defaultModeId: "s1", modes: [{ modeId: "s1", name: "Default" }] },
    },
    variables: {
      blue: { id: "blue", name: "blue/500", variableCollectionId: "c2", resolvedType: "COLOR" as const, valuesByMode: { p1: { r: 0, g: 0.4, b: 1, a: 1 } } },
      primary: { id: "primary", name: "primary", variableCollectionId: "c1", resolvedType: "COLOR" as const, valuesByMode: { m1: { type: "VARIABLE_ALIAS" as const, id: "blue" }, m2: { r: 1, g: 1, b: 1, a: 1 } } },
      text: { id: "text", name: "text", variableCollectionId: "c1", resolvedType: "COLOR" as const, valuesByMode: { m1: { r: 0, g: 0, b: 0, a: 1 }, m2: { r: 0, g: 0, b: 0, a: 1 } } },
      s8: { id: "s8", name: "space/2", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: 8 }, scopes: ["GAP"] },
      s4: { id: "s4", name: "spacing-xs", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: 4 }, scopes: ["ALL_SCOPES"] },
      s8b: { id: "s8b", name: "gap/default", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: { type: "VARIABLE_ALIAS" as const, id: "s8" } } },
      r: { id: "r", name: "r", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: 6 }, scopes: ["CORNER_RADIUS"] },
      fs: { id: "fs", name: "body", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: 14 }, scopes: ["FONT_SIZE"] },
      odd: { id: "odd", name: "z-index", variableCollectionId: "c3", resolvedType: "FLOAT" as const, valuesByMode: { s1: 10 } },
      ext: { id: "ext", name: "brand", variableCollectionId: "c1", resolvedType: "COLOR" as const, valuesByMode: { m1: { type: "VARIABLE_ALIAS" as const, id: "VariableID:remote" }, m2: { type: "VARIABLE_ALIAS" as const, id: "VariableID:remote" } } },
    },
  };

describe("figma tokens and components", () => {

  it("puts colors per mode, number steps sorted without repeats, aliases resolved", () => {
    const { tokens, notes } = variablesToTokens(meta);
    expect(tokens.color).toEqual({ "blue/500": "#0066ff", primary: { Light: "#0066ff", Dark: "#ffffff" }, text: "#000000" });
    expect(tokens.modes).toEqual(["Light", "Dark"]);
    expect(tokens.space).toEqual([4, 8]);
    expect(tokens.radius).toEqual([6]);
    expect(tokens.font.size).toEqual([14]);
    expect(notes.join("\n")).toMatch(/1 个别名指向这个文件以外/);
    expect(notes.join("\n")).toMatch(/1 个数值变量看不出/);
    expect(numberKind({ name: "Line Height/Body" })).toBe("lineHeight");
  });

  it("keeps only the collections asked for", () => {
    const { tokens, notes } = variablesToTokens(meta, { collections: ["size", "主题"] });
    expect(tokens.color).toEqual({});
    expect(tokens.space).toEqual([4, 8]);
    expect(notes[0]).toContain("没有这些集合：主题");
  });

  it("lists component sets with their variant values", () => {
    const list = componentCatalog(
      [
        { key: "a", name: "Type=Primary, Size=Large", node_id: "2:1", containing_frame: { containingComponentSet: { nodeId: "2:0", name: "Button" } } },
        { key: "b", name: "Type=Secondary, Size=Large", node_id: "2:2", containing_frame: { containingComponentSet: { nodeId: "2:0", name: "Button" } } },
        { key: "c", name: "Icon/Close", node_id: "3:1", description: "关闭" },
      ],
      [{ key: "set1", name: "Button", node_id: "2:0" }],
    );
    expect(list).toEqual([
      { name: "Button", kind: "set", figma: { key: "set1", names: ["Button"] }, variants: { Type: ["Primary", "Secondary"], Size: ["Large"] }, count: 2 },
      { name: "Icon/Close", kind: "component", figma: { key: "c", names: ["Icon/Close"] }, count: 1, description: "关闭" },
    ]);
  });
});

describe("figma tools", async () => {
  const app = await testApp();
  await loadPlugins(app);
  await createUser(app, { name: "小安", id: "ann" });
  await storeConnection(app, {
    userId: "ann", provider: "connect-figma", accountId: "a", accountName: "小安", accessToken: "tok-figma", expiresIn: 3600,
    scopes: ["current_user:read", "file_content:read", "file_metadata:read", "file_variables:read", "library_content:read", "library_assets:read", "team_library_content:read", "file_comments:write", "file_dev_resources:write"],
  });
  const ctx = async (runId: string | null = null) => (await toolContextForToken(app, issueToolToken({ runId, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent", userId: "ann" })))!;
  const tool = async (name: string, args: Record<string, unknown>, runId: string | null = null) => {
    const r = await callTool(await ctx(runId), name, args);
    if (r.isError) throw new Error(r.text);
    return r.text;
  };
  const nodesAnswer = { name: "示例商城", lastModified: "2026-12-01T10:00:00Z", nodes: { "1:2": { document: CARD, ...LIBRARY } } };

  it("figma_node reads nodes as probes, with variable names when the plan allows", async () => {
    calls.length = 0;
    routes = [
      [/\/v1\/files\/K1\/nodes\?ids=1%3A2&depth=4$/, () => nodesAnswer],
      [/\/v1\/files\/K1\/variables\/local$/, () => ({ meta: { variables: { "VariableID:1:1": { id: "VariableID:1:1", name: "color/surface" } }, variableCollections: {} } })],
    ];
    const text = await tool("figma_node", { file: "https://www.figma.com/design/K1/示例商城?node-id=1-2" });
    expect(calls[0].url).toMatch(/^https:\/\/api\.figma\.com\//);
    const [head, json] = [text.split("\n")[0], text.slice(text.indexOf("{"))];
    expect(head).toContain("示例商城");
    const out = JSON.parse(json) as { file: string; probes: Probe[] };
    expect(out.file).toBe("K1");
    expect(out.probes[0]).toMatchObject({ source: "figma", url: "https://www.figma.com/design/K1?node-id=1-2", viewport: [360, 180] });
    expect(out.probes[0].root.vars?.bg).toBe("color/surface");
    expect(out.probes[0].root.children[1].comp).toEqual({ name: "Button", variants: { Type: "Primary" } });
  });

  it("figma_node says when variable names are not readable and cuts what is too long", async () => {
    routes = [
      [/\/v1\/files\/K1\/nodes\?ids=1%3A2%2C9%3A9&depth=8$/, () => ({ ...nodesAnswer, nodes: { "1:2": { ...nodesAnswer.nodes["1:2"], document: BIG }, "9:9": null } })],
      [/\/v1\/files\/K1\/variables\/local$/, () => new Response(JSON.stringify({ status: 403, err: "Limited by Figma plan" }), { status: 403 })],
    ];
    const text = await tool("figma_node", { file: "K1", nodes: ["1:2", "9-9"], depth: 8, max_chars: 2000 });
    expect(text).toContain("没有这些节点（id 不对，或已经删了）：9:9");
    expect(text).toContain("vars 里写的是变量 id");
    const out = JSON.parse(text.slice(text.indexOf("{\"file\""))) as { probes: Probe[] };
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2000);
    expect(text).toMatch(/只给到第 \d 层/);
    await expect(tool("figma_node", { file: "K1" })).rejects.toThrow(/要给节点/);
    await expect(tool("figma_node", { file: "K1", nodes: "abc" })).rejects.toThrow(/节点 id 不对/);
  });

  it("figma_render keeps each image on the run, or as the caller's file without one", async () => {
    calls.length = 0;
    routes = [
      [/\/v1\/images\/K1\?ids=1%3A2%2C1%3A3&format=png&scale=2$/, () => ({ err: null, images: { "1:2": "https://figma-renders.example.com/a.png", "1:3": null } })],
      [/^https:\/\/figma-renders\.example\.com\/a\.png$/, () => new Response(PNG, { headers: { "content-type": "image/png" } })],
    ];
    const r = await createRun(app, { kind: "ask", spaceId: "personal-ann", title: "看设计稿", userId: "ann" });
    const text = await tool("figma_render", { file: "K1", nodes: "1:2,1:3" }, r.id);
    expect(text).toMatch(/1:2：\/api\/artifacts\/af\w+\.[\w-]+\/figma-K1-1-2\.png（运行产物 af/);
    expect(text).toContain("1:3：Figma 没有渲染出来");
    // The signed image URL is fetched without the person's token.
    const download = calls.find((c) => c.url.includes("figma-renders"))!;
    expect(download).toBeTruthy();
    const list = await listArtifacts(app, r.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "image", name: "figma-K1-1-2.png" });
    const path = /本机路径 (.+)）/.exec(text)![1];
    expect(readFileSync(path)).toEqual(PNG);
    const noRun = await tool("figma_render", { file: "K1", nodes: ["1:2", "1:3"] });
    expect(noRun).toMatch(/1:2：\/api\/files\/[a-f0-9]{16}\.png（文件 file:/);
    expect(existsSync(/本机路径 (.+)）/.exec(noRun)![1])).toBe(true);
  });

  it("figma_tokens reads variables, and only the styles when the plan has no variables", async () => {
    routes = [[/\/v1\/files\/K1\/variables\/local$/, () => ({ meta })]];
    const fromVars = await tool("figma_tokens", { file: "K1", collections: ["Colors", "Primitives"] });
    expect(fromVars.split("\n")[0]).toContain("来自变量");
    const tokens = JSON.parse(fromVars.slice(fromVars.indexOf("{\"version\"")));
    expect(tokens.color.primary).toEqual({ Light: "#0066ff", Dark: "#ffffff" });
    expect(tokens.source.figma).toEqual({ file: "K1", collections: ["Colors", "Primitives"] });

    routes = [
      [/\/v1\/files\/K2\/variables\/local$/, () => new Response("{\"status\":403}", { status: 403 })],
      [/\/v1\/files\/K2\/styles$/, () => ({ meta: { styles: [
        { node_id: "5:1", style_type: "FILL", name: "Brand/Primary" },
        { node_id: "5:2", style_type: "TEXT", name: "Body" },
        { node_id: "5:3", style_type: "EFFECT", name: "Shadow/Card" },
      ] } })],
      [/\/v1\/files\/K2\/nodes\?ids=5%3A1%2C5%3A2%2C5%3A3&depth=1$/, () => ({ name: "库", lastModified: "", nodes: {
        "5:1": { document: { id: "5:1", name: "x", type: "RECTANGLE", fills: [{ type: "SOLID", color: { r: 0, g: 0.4, b: 1 } }] } },
        "5:2": { document: { id: "5:2", name: "y", type: "TEXT", style: { fontSize: 14, fontWeight: 400, lineHeightPx: 22 } } },
        "5:3": { document: { id: "5:3", name: "z", type: "RECTANGLE", effects: [{ type: "DROP_SHADOW", color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 2 }, radius: 8 }] } },
      } })],
    ];
    const fromStyles = await tool("figma_tokens", { file: "K2" });
    expect(fromStyles).toContain("来自样式");
    expect(fromStyles).toContain("不是企业版");
    const t2 = JSON.parse(fromStyles.slice(fromStyles.indexOf("{\"version\"")));
    expect(t2).toMatchObject({ color: { "Brand/Primary": "#0066ff" }, font: { size: [14], weight: [400], lineHeight: { Body: 22 } }, shadow: { "Shadow/Card": "0px 2px 8px 0px #0000001a" }, space: [] });
  });

  it("figma_components lists a file's components and a team's library", async () => {
    routes = [
      [/\/v1\/files\/K1\/components$/, () => ({ meta: { components: [{ key: "a", name: "Type=Primary", node_id: "2:1", containing_frame: { containingComponentSet: { nodeId: "2:0" } } }] } })],
      [/\/v1\/files\/K1\/component_sets$/, () => ({ meta: { component_sets: [{ key: "set1", name: "Button", node_id: "2:0" }] } })],
      [/\/v1\/teams\/T1\/components\?page_size=200$/, () => ({ meta: { components: [{ key: "t", name: "Tag", node_id: "7:1" }], cursor: { after: 5 } } })],
      [/\/v1\/teams\/T1\/components\?page_size=200&after=5$/, () => ({ meta: { components: [{ key: "u", name: "Toast", node_id: "7:2" }] } })],
      [/\/v1\/teams\/T1\/component_sets\?page_size=200$/, () => ({ meta: { component_sets: [] } })],
    ];
    const file = await tool("figma_components", { file: "K1" });
    expect(JSON.parse(file.slice(file.indexOf("[")))).toEqual([{ name: "Button", kind: "set", figma: { key: "set1", names: ["Button"] }, variants: { Type: ["Primary"] }, count: 1 }]);
    const team = await tool("figma_components", { team: "T1", query: "t" });
    expect(JSON.parse(team.slice(team.indexOf("["))).map((e: { name: string }) => e.name)).toEqual(["Tag", "Toast"]);
    await expect(tool("figma_components", {})).rejects.toThrow(/file 和 team 给一个/);
  });

  it("figma_comment posts on a node or as a reply, without approval, and audits each call", async () => {
    calls.length = 0;
    routes = [[/\/v1\/files\/K1\/comments$/, (c) => ({ id: `cm-${calls.filter((x) => x.method === "POST").length}`, message: JSON.parse(c.body).message })]];
    const r = await createRun(app, { kind: "ask", spaceId: "personal-ann", title: "走查", userId: "ann" });
    const text = await tool("figma_comment", { file: "https://www.figma.com/design/K1/x?node-id=1-3", message: "标题字号和规范不一致" }, r.id);
    expect(text).toContain("在节点 1:3 上发了评论");
    const posts = calls.filter((c) => c.method === "POST");
    expect(JSON.parse(posts[0].body)).toEqual({ message: "标题字号和规范不一致", client_meta: { node_id: "1:3", node_offset: { x: 0, y: 0 } } });
    await tool("figma_comment", { file: "K1", reply_to: "c9", message: "已改" });
    expect(JSON.parse(calls.filter((c) => c.method === "POST")[1].body)).toEqual({ message: "已改", comment_id: "c9" });
    const rows = await all<{ actor: string; action: string; target: string; detail: string }>(app.db, "select actor, action, target, detail from audit_events where target = 'figma_comment' order by id");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actor: "ann", action: "plugin.tool.write" });
    const detail = JSON.parse(rows[0].detail);
    expect(detail).toMatchObject({ plugin: "figma", ok: true, run: r.id, args: { file: "https://www.figma.com/design/K1/x?node-id=1-3", message: "（10 字）" } });
    const events = await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'status'", r.id);
    expect(events.some((e) => JSON.parse(e.data).write?.tool === "figma_comment")).toBe(true);
  });

  it("figma_dev_resource puts a link on a node", async () => {
    calls.length = 0;
    routes = [[/\/v1\/dev_resources$/, () => ({ links_created: [{ id: "dr1" }], errors: [] })]];
    const text = await tool("figma_dev_resource", { file: "K1", node: "1-2", url: "https://preview.example.com/pv/1/", name: "退款弹窗原型" });
    expect(text).toContain("开发资源 dr1");
    expect(JSON.parse(calls[0].body)).toEqual({ dev_resources: [{ name: "退款弹窗原型", url: "https://preview.example.com/pv/1/", file_key: "K1", node_id: "1:2" }] });
    routes = [[/\/v1\/dev_resources$/, () => ({ links_created: [], errors: [{ error: "Node not found", node_id: "1:2" }] })]];
    await expect(tool("figma_dev_resource", { file: "K1", node: "1:2", url: "https://x.example.com", name: "x" })).rejects.toThrow(/没挂上：Node not found/);
    await expect(tool("figma_dev_resource", { file: "K1", url: "https://x.example.com", name: "x" })).rejects.toThrow(/要给节点/);
  });

  it("says which feature to turn on when the connection cannot write", async () => {
    await createUser(app, { name: "小林", id: "lin" });
    await storeConnection(app, { userId: "lin", provider: "connect-figma", accountId: "l", accountName: "小林", scopes: ["current_user:read", "file_content:read"], accessToken: "tok-lin", expiresIn: 3600 });
    const asLin = (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "personal-lin", spaces: null, tools: null, actor: "agent", userId: "lin" })))!;
    calls.length = 0;
    const r = await callTool(asLin, "figma_comment", { file: "K1", node: "1:2", message: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("写评论");
    expect(r.text).toMatch(/授权|账号页/);
    const d = await callTool(asLin, "figma_dev_resource", { file: "K1", node: "1:2", url: "https://x.example.com", name: "x" });
    expect(d.text).toContain("写开发资源");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(JSON.parse((await one<{ detail: string }>(app.db, "select detail from audit_events where actor = 'lin' and target = 'figma_comment'"))!.detail).ok).toBe(false);
    // Figma itself refusing (no comment access to the file) is said the same way.
    routes = [[/\/v1\/files\/K1\/comments$/, () => new Response("{\"status\":403,\"err\":\"Forbidden\"}", { status: 403 })]];
    await expect(tool("figma_comment", { file: "K1", node: "1:2", message: "x" })).rejects.toThrow(/写评论/);
  });

  it("blocks disabled Figma writes before any request and resumes comments when re-enabled", async () => {
    calls.length = 0;
    routes = [[/\/v1\/files\/K1\/comments$/, () => ({ id: "cm-on" })]];
    const comment = { file: "K1", node: "1:2", message: "退款卡片的间距已核对" };
    await setFeatureOff(app, "ann", "connect-figma", "comments-write", true);
    await setFeatureOff(app, "ann", "connect-figma", "dev-write", true);
    try {
      await expect(tool("figma_comment", comment)).rejects.toThrow(/“写评论”在账号页被关掉了/);
      await expect(tool("figma_dev_resource", { file: "K1", node: "1:2", url: "https://preview.example.com/refund", name: "退款原型" })).rejects.toThrow(/“写开发资源”在账号页被关掉了/);
      expect(calls).toEqual([]);
    } finally {
      await setFeatureOff(app, "ann", "connect-figma", "comments-write", false);
      await setFeatureOff(app, "ann", "connect-figma", "dev-write", false);
    }
    expect(await tool("figma_comment", comment)).toContain("cm-on");
    expect(calls).toEqual([expect.objectContaining({ method: "POST" })]);
  });

  it("checks the design switch before reading nodes, renders or components", async () => {
    calls.length = 0;
    await setFeatureOff(app, "ann", "connect-figma", "design", true);
    try {
      await expect(tool("figma_node", { file: "K1", nodes: "1:2" })).rejects.toThrow(/“读设计稿”在账号页被关掉了/);
      await expect(tool("figma_render", { file: "K1", nodes: "1:2" })).rejects.toThrow(/“读设计稿”在账号页被关掉了/);
      await expect(tool("figma_components", { file: "K1" })).rejects.toThrow(/“读设计稿”在账号页被关掉了/);
      expect(calls).toEqual([]);
    } finally {
      await setFeatureOff(app, "ann", "connect-figma", "design", false);
    }
  });

  it("skips requests for disabled variables and falls back to published styles", async () => {
    calls.length = 0;
    routes = [
      [/\/v1\/files\/K1\/nodes\?ids=1%3A2&depth=4$/, () => nodesAnswer],
      [/\/v1\/files\/K1\/styles$/, () => ({ meta: { styles: [{ node_id: "1:2", style_type: "FILL", name: "Brand/Primary" }] } })],
      [/\/v1\/files\/K1\/nodes\?ids=1%3A2&depth=1$/, () => nodesAnswer],
    ];
    await setFeatureOff(app, "ann", "connect-figma", "variables", true);
    try {
      const nodes = await tool("figma_node", { file: "K1", nodes: "1:2" });
      expect(nodes).toContain('"bg":"VariableID:1:1"');
      const tokens = await tool("figma_tokens", { file: "K1" });
      expect(tokens).toContain("来自样式");
      expect(tokens).toContain("没有开启“读变量”");
      expect(tokens).toContain('"Brand/Primary":"#ffffff"');
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/files/K1/nodes", "/v1/files/K1/styles", "/v1/files/K1/nodes"]);

      calls.length = 0;
      await setFeatureOff(app, "ann", "connect-figma", "design", true);
      try {
        const stylesOnly = await tool("figma_tokens", { file: "K1" });
        expect(stylesOnly).toContain("未读取样式节点的值");
        expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/files/K1/styles"]);
      } finally {
        await setFeatureOff(app, "ann", "connect-figma", "design", false);
      }
    } finally {
      await setFeatureOff(app, "ann", "connect-figma", "variables", false);
    }
  });

  it("is offered only to people with a Figma connection", async () => {
    const { toolList } = await import("../../../../src/agents/tools.ts");
    const t = toolList().find((x) => x.name === "figma_node")!;
    expect(await t.available?.(app, "ann")).toBe(true);
    await createUser(app, { name: "小王", id: "wang" });
    expect(await t.available?.(app, "wang")).toBe(false);
  });
});

describe("figma connections shared with members", async () => {
  const app = await testApp();
  await loadPlugins(app);
  await createUser(app, { name: "小林", id: "lin" });
  await createUser(app, { name: "小王", id: "wang" });
  await storeConnection(app, { userId: "owner", provider: "connect-figma", accountId: "o", accountName: "设计负责人", scopes: ["file_comments:write"], accessToken: "tok-owner", expiresIn: 3600 });
  const as = async (userId: string) => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: `personal-${userId}`, spaces: null, tools: null, actor: "agent", userId })))!;
  const { setConnectionSharing, connectionSharing, sharedWithMe } = await import("../../../../src/kernel/identity/connections/connection-sharing.ts");
  const { toolList } = await import("../../../../src/agents/tools.ts");
  const available = async (userId: string) => await toolList().find((x) => x.name === "figma_comment")!.available!(app, userId);

  it("is used by the members it is shared with, and says who asked for each comment", async () => {
    expect(await available("lin")).toBe(false);
    expect((await callTool(await as("lin"), "figma_comment", { file: "K1", node: "1:2", message: "间距对不上" })).text).toContain("不可用");
    expect(await setConnectionSharing(app, "owner", "connect-figma", { scope: "members", members: ["lin"] })).toEqual({ scope: "members", members: ["lin"] });
    expect((await connectionSharing(app, "owner", "connect-figma")).scope).toBe("members");
    expect(await available("lin")).toBe(true);
    expect(await available("wang")).toBe(false);
    expect(await sharedWithMe(app, "lin")).toEqual([{ provider: "connect-figma", owner: "owner", ownerName: expect.any(String) }]);

    calls.length = 0;
    routes = [[/\/v1\/files\/K1\/comments$/, () => ({ id: "cm1" })]];
    const r = await callTool(await as("lin"), "figma_comment", { file: "K1", node: "1:2", message: "间距对不上" });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("共享的连接");
    expect(calls[0].auth).toBe("Bearer tok-owner");
    expect(JSON.parse(calls[0].body).message).toBe("间距对不上\n\n（由小林经 omem 发出）");
    const row = (await one<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action = 'plugin.tool.write' and target = 'figma_comment' order by id desc limit 1"))!;
    expect(row.actor).toBe("lin");
    expect(JSON.parse(row.detail)).toMatchObject({ connectionOwner: "owner", sharedConnections: [{ provider: "connect-figma", owner: "owner" }], ok: true });
    expect(await one(app.db, "select 1 from audit_events where action = 'connections.sharing' and actor = 'owner' and target = 'connect-figma'")).toBeTruthy();

    // Reading goes through the same connection; someone it is not shared with still has none.
    expect((await callTool(await as("wang"), "figma_comment", { file: "K1", node: "1:2", message: "x" })).text).toContain("不可用");
    // Shared with everyone: 小王 too. Taken back: nobody.
    await setConnectionSharing(app, "owner", "connect-figma", { scope: "all" });
    expect(await available("wang")).toBe(true);
    await setConnectionSharing(app, "owner", "connect-figma", { scope: "self" });
    expect(await available("lin")).toBe(false);
  });

  it("uses the connection owner's comments switch for shared writes", async () => {
    await setConnectionSharing(app, "owner", "connect-figma", { scope: "members", members: ["lin"] });
    calls.length = 0;
    routes = [[/\/v1\/files\/K1\/comments$/, () => ({ id: "cm-shared" })]];
    const comment = { file: "K1", message: "退款卡片的间距已核对" };
    await setFeatureOff(app, "owner", "connect-figma", "comments-write", true);
    try {
      const blocked = await callTool(await as("lin"), "figma_comment", comment);
      expect(blocked.isError).toBe(true);
      expect(blocked.text).toContain("“写评论”在连接主人的账号页被关掉了");
      expect(calls).toEqual([]);
    } finally {
      await setFeatureOff(app, "owner", "connect-figma", "comments-write", false);
      await setConnectionSharing(app, "owner", "connect-figma", { scope: "self" });
    }
  });

  it("does not stand in for a member's own connection, and only on platforms that allow sharing", async () => {
    await setConnectionSharing(app, "owner", "connect-figma", { scope: "all" });
    await storeConnection(app, { userId: "wang", provider: "connect-figma", accountId: "w", accountName: "小王", scopes: ["file_comments:write"], accessToken: "tok-wang", expiresIn: 3600 });
    calls.length = 0;
    routes = [[/\/v1\/files\/K1\/comments$/, () => ({ id: "cm2" })]];
    const own = await callTool(await as("wang"), "figma_comment", { file: "K1", node: "1:2", message: "好" });
    expect(own.text).not.toContain("共享");
    expect(calls[0].auth).toBe("Bearer tok-wang");
    expect(JSON.parse(calls[0].body).message).toBe("好");
    await storeConnection(app, { userId: "owner", provider: "lark", accountId: "o", accountName: "本人", scopes: [], accessToken: "tok-lark", expiresIn: 3600 });
    await expect(() => setConnectionSharing(app, "owner", "lark", { scope: "all" })).rejects.toThrow(/不能共享/);
    await expect(() => setConnectionSharing(app, "owner", "connect-figma", { scope: "members", members: [] })).rejects.toThrow(/至少选一个人/);
    await expect(() => setConnectionSharing(app, "owner", "connect-figma", { scope: "members", members: ["nobody"] })).rejects.toThrow(/启用的成员/);
  });
});
