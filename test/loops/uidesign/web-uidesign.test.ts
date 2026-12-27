/// <reference path="../../../web/src/env.d.ts" />
import { describe, expect, it } from "vitest";
import type { Spec } from "../../../src/loops/uidesign/types.ts";

// The web client uses bundler resolution; the root test project uses NodeNext.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ud: any = await import("../../../web/src/modules/uidesign/lib/" + "uidesign.ts");

const base = {
  name: "base",
  tokens: { version: 1, color: { primary: { light: "#1F6FEB", dark: "#4C8DFF" }, text: "#1F2328" }, space: [0, 4, 8], radius: [0, 4], font: { size: [12, 14], weight: [400, 600], lineHeight: { body: 22 } } },
  components: [{ name: "Button", code: { component: "Button" }, overrides: [{ where: ".a", props: { height: 28 } }] }, { name: "Table" }],
  patterns: [{ id: "list", title: "列表", body: "x" }],
  rules: { rules: [{ id: "token-color", level: "error" }, { id: "contrast", level: "warn", min: 4.5 }], exceptions: [{ rule: "spacing-scale", page: "/a", reason: "r" }] },
  readme: "", files: [],
} as unknown as any;
const child = {
  name: "shop",
  tokens: { color: { primary: { light: "#1A5FD6" } }, space: [0, 4, 8, 16] },
  components: [{ name: "Button", overrides: [{ where: ".b", props: { height: 32 } }] }, { name: "金额条", kind: "custom", code: { path: "src/blocks/Bar" } }],
  patterns: [],
  rules: { extends: "base", rules: [{ id: "contrast", level: "error" }], exceptions: [{ rule: "token-color", file: "src/legacy/**", reason: "旧页面" }] },
  readme: "", files: [],
} as unknown as any;
const chain = ["shop", "base"];
const owns = { shop: child, base };

describe("where an item of a merged spec comes from", () => {
  it("names the spec up the chain that writes it, and those below that change it", () => {
    expect(ud.originOf(ud.originRef.color("text"), chain, owns)).toEqual({ from: "base", also: [] });
    expect(ud.originOf(ud.originRef.color("primary"), chain, owns)).toEqual({ from: "base", also: ["shop"] });
    expect(ud.originOf(ud.originRef.scale("space"), chain, owns)).toEqual({ from: "base", also: ["shop"] });
    expect(ud.originOf(ud.originRef.scale("radius"), chain, owns)).toEqual({ from: "base", also: [] });
    // A child entry with only overrides adds to the inherited component.
    expect(ud.originText(ud.originOf(ud.originRef.component("Button"), chain, owns), "shop")).toBe("继承自 base，本规范改过");
    expect(ud.originText(ud.originOf(ud.originRef.component("金额条"), chain, owns), "shop")).toBe("本规范");
    expect(ud.originText(ud.originOf(ud.originRef.rule("token-color"), chain, owns), "shop")).toBe("继承自 base");
    expect(ud.originOf(ud.originRef.exception({ rule: "token-color", file: "src/legacy/**", reason: "旧页面" } as never), chain, owns)).toEqual({ from: "shop", also: [] });
    expect(ud.originOf(ud.originRef.pattern("missing"), chain, owns)).toBeNull();
    expect(ud.originText(null, "shop")).toBe("");
  });
  it("lists a color's values by theme, and paints only what a browser can", () => {
    expect(ud.colorValues({ dark: "#000", light: "#fff" }, ["light", "dark"])).toEqual([{ mode: "light", value: "#fff" }, { mode: "dark", value: "#000" }]);
    expect(ud.colorValues("#123", ["light"])).toEqual([{ mode: "全部", value: "#123" }]);
    expect(ud.paintable("#1F6FEB")).toBe(true);
    expect(ud.paintable("rgba(0,0,0,.1)")).toBe(true);
    expect(ud.paintable("var(--x)")).toBe(false);
  });
});

describe("proposals", () => {
  const merged = {
    name: "shop", tokens: { version: 1, color: { primary: "#1A5FD6" }, space: [0, 4, 8], radius: [], font: { size: [], weight: [] } },
    components: [{ name: "Button" }], patterns: [{ id: "list", title: "列表", body: "第一段\n\n第二段" }], rules: [{ id: "contrast", level: "warn" }],
    exceptions: [], tolerance: { length: 2, fontSize: 1, lineHeight: 2, color: 4, radius: 2 }, readme: "",
  } as unknown as Spec;
  it("says what a change replaces, adds or appends", () => {
    expect(ud.proposalCompare({ kind: "token", path: "space", value: [0, 4, 8, 20], reason: "" }, merged)).toMatchObject({ mode: "replace", current: [0, 4, 8] });
    expect(ud.proposalCompare({ kind: "token", path: "color.accent", value: "#f00", reason: "" }, merged)).toMatchObject({ mode: "add", current: null });
    expect(ud.proposalCompare({ kind: "token", path: "color.primary", value: null, reason: "" }, merged).mode).toBe("remove");
    expect(ud.proposalCompare({ kind: "rule", value: { id: "contrast", level: "error" }, reason: "" }, merged)).toMatchObject({ mode: "replace", current: { id: "contrast", level: "warn" } });
    expect(ud.proposalCompare({ kind: "exception", value: { rule: "token-color", reason: "x" }, reason: "" } as never, merged).mode).toBe("append");
    expect(ud.proposalCompare({ kind: "component", value: { name: "Tag" }, reason: "" }, merged).mode).toBe("add");
  });
  it("shows the before and after as line blocks; a page pattern by paragraphs", () => {
    const f = ud.proposalFile({ file: "rules.yaml", change: { kind: "rule", value: { id: "contrast", level: "error" }, reason: "" } }, merged);
    expect(f.status).toBe("changed");
    expect(f.blocks).toEqual([{ kind: "same", text: "id: contrast" }, { kind: "del", text: "level: warn" }, { kind: "add", text: "level: error" }]);
    const added = ud.proposalFile({ file: "rules.yaml", change: { kind: "exception", value: { rule: "token-color", reason: "x" }, reason: "" } as never }, merged);
    expect(added.status).toBe("added");
    const pat = ud.proposalFile({ file: "patterns/list.md", change: { kind: "pattern", value: { id: "list", title: "列表", body: "第一段\n\n第二段改了\n续行" }, reason: "" } }, merged);
    expect(pat.format).toBe("md");
    expect(pat.blocks.filter((b: any) => b.kind === "add").map((b: any) => b.text)).toEqual(["第二段改了\n续行"]);
  });
  it("writes values as YAML-like lines", () => {
    expect(ud.valueText({ id: "contrast", level: "warn", min: 4.5 })).toBe("id: contrast\nlevel: warn\nmin: 4.5");
    expect(ud.valueText([0, 4, 8])).toBe("[0, 4, 8]");
    expect(ud.valueText(null)).toBe("（无）");
  });
});

describe("findings", () => {
  const f = (id: string, rule: string, level: "error" | "warn" | "design", status: "open" | "fixed" | "ignored", file?: string, line?: number) =>
    ({ id, findingId: id, check: "c", spaceId: "s", rule, layer: "source", level, status, file, line, statusBy: null, statusAt: null, updatedAt: "" }) as any;
  const list = [f("1", "font-scale", "warn", "open", "b.vue", 3), f("2", "spacing-scale", "error", "open", "a.vue", 9), f("3", "spacing-scale", "error", "fixed", "a.vue", 2), f("4", "font-scale", "warn", "ignored", "a.vue", 1)];
  it("groups by rule, errors first, and within a group by file and line", () => {
    const g = ud.groupFindings(list);
    expect(g.map((x: any) => x.rule)).toEqual(["spacing-scale", "font-scale"]);
    expect(g[0].items.map((x: any) => x.id)).toEqual(["3", "2"]);
    expect(g[0].open).toBe(1);
    expect(g[1].items.map((x: any) => x.id)).toEqual(["4", "1"]);
  });
  it("filters by status, level and rule", () => {
    expect(ud.filterFindings(list, { status: "open", level: "", rule: "" }).map((x: any) => x.id)).toEqual(["1", "2"]);
    expect(ud.filterFindings(list, { status: "", level: "error", rule: "" }).map((x: any) => x.id)).toEqual(["2", "3"]);
    expect(ud.filterFindings(list, { status: "", level: "", rule: "font-scale" }).map((x: any) => x.id)).toEqual(["1", "4"]);
  });
  it("says where a finding is, and which can become an exception", () => {
    expect(ud.findingPlace({ file: "a.vue", line: 9 })).toBe("a.vue:9");
    expect(ud.findingPlace({ node: ".x > .y" })).toBe(".x > .y");
    expect(ud.exceptionable({ rule: "compare.style.fontSize" })).toBe(false);
    expect(ud.exceptionable({ rule: "contrast" })).toBe(true);
  });
  it("names what a check looked at", () => {
    expect(ud.checkTarget({ target: "task:r_1:T2", scene: null, kind: "source", taskSeq: 2 })).toMatchObject({ text: "交办的修改项 T2", link: "#/code/r_1" });
    expect(ud.checkTarget({ target: "run:r_9@shop", scene: null, kind: "source", taskSeq: null })).toMatchObject({ text: "运行的改动 · shop", link: "#/runs/r_9" });
    expect(ud.checkTarget({ target: "http://127.0.0.1:5173/pv/pv1/orders/1?x=1#scene=default", scene: "default", kind: "page", taskSeq: null }).text).toBe("/orders/1?x=1");
    expect(ud.ruleText("compare.style.fontSize")).toBe("对照：样式 · fontSize");
  });
});

describe("prototypes", () => {
  const can = { confirm: true, drop: true, promote: true, stage: true, continue: true };
  const progress = { next: "migrated" as const, current: "confirmed" as const, promote: null };
  it("shows only the buttons the viewer may press, where the prototype stands", () => {
    expect(ud.protoActions({ status: "review", version: 2, confirmedVersion: 1, carrier: "repo", busy: false, can }, progress)).toMatchObject({ confirm: true, promote: false, drop: true, handOff: true });
    const done = ud.protoActions({ status: "confirmed", version: 2, confirmedVersion: 2, carrier: "repo", busy: true, can }, progress);
    expect(done).toMatchObject({ confirm: false, promote: true, stage: null, handOffBusy: true });
    expect(ud.protoActions({ status: "confirmed", version: 2, confirmedVersion: 2, carrier: "page", can }, progress).promote).toBe(false);
    expect(ud.protoActions({ status: "confirmed", version: 2, confirmedVersion: 2, carrier: "repo", can }, { next: "integrated", current: "migrated", promote: { runId: "r", by: "o", at: "", version: 2 } })).toMatchObject({ stage: "integrated", promote: false });
    expect(ud.protoActions({ status: "dropped", version: 2, confirmedVersion: 2, carrier: "repo", can }, progress)).toMatchObject({ confirm: false, drop: false, promote: false, handOff: false });
    expect(ud.protoActions({ status: "review", version: 1, confirmedVersion: null, carrier: "repo" }, null)).toMatchObject({ confirm: false, drop: false, handOff: false });
  });
  it("opens a new promotion only after the server has checked the previous work and the version", () => {
    const p = { status: "confirmed", version: 2, confirmedVersion: 2, carrier: "repo", can } as const;
    const older = { ...progress, promote: { runId: "r1", version: 1 } };
    expect(ud.protoActions(p, older).promote).toBe(false);
    expect(ud.protoActions(p, { ...older, canStart: true }).promote).toBe(true);
    expect(ud.protoActions(p, { ...older, canStart: false }).promote).toBe(false);
    expect(ud.protoActions(p, { ...progress, promote: { runId: "r1" } }).promote).toBe(false);
    expect(ud.protoActions({ ...p, can: { ...can, promote: false } }, { ...older, canStart: true }).promote).toBe(false);
    expect(ud.protoActions({ ...p, version: 3 }, { ...older, canStart: true }).promote).toBe(false);
    const check = { workId: "r2", baseline: "proto:p:2:empty" };
    expect(ud.migrationCheck(check, "p", 2, "empty", "r2")).toBe(check);
    expect(ud.migrationCheck(check, "p", 3, "empty", "r2")).toBeNull();
    expect(ud.migrationCheck(check, "p", 2, "empty", "newer")).toBeNull();
  });

  it("adds a preview ticket or key to a scene's address", () => {
    expect(ud.withParam("http://h/pv/1/orders?__mock=preset:a#top", "t", "abc")).toBe("http://h/pv/1/orders?__mock=preset:a&t=abc#top");
    expect(ud.withParam("http://h/pv/1/", "k", "x y")).toBe("http://h/pv/1/?k=x%20y");
    expect(ud.paramOf("http://h/pv/1/?t=abc", "t")).toBe("abc");
    expect(ud.paramOf("http://h/pv/1/", "t")).toBeNull();
  });
  it("lists the comments of a version and scene, and earlier open ones on the latest", () => {
    const c = (seq: number, version: number, scene: string | null, status: "open" | "done", fixedIn: number | null = null) => ({ seq, version, scene, status, fixedIn }) as any;
    const list = [c(1, 1, "a", "done", 2), c(2, 1, "a", "open"), c(3, 2, "a", "open"), c(4, 2, "b", "open"), c(5, 1, null, "done", 1)];
    expect(ud.commentsFor(list, 2, "a", 2).map((x: any) => x.seq)).toEqual([1, 2, 3]);
    expect(ud.commentsFor(list, 1, "a", 2).map((x: any) => x.seq)).toEqual([1, 2, 5]);
    expect(ud.commentsFor(list, 2, null, 2).map((x: any) => x.seq)).toEqual([1, 2, 3, 4]);
  });
  it("counts the completion stages and says how long a brief took", () => {
    expect(ud.stageCount(null)).toBe(0);
    expect(ud.stageCount("integrated")).toBe(3);
    expect(ud.durationText(42 * 60_000)).toBe("42 分钟");
    expect(ud.durationText(90 * 60_000)).toBe("1 小时 30 分钟");
    expect(ud.durationText(26 * 3600_000)).toBe("1 天 2 小时");
    expect(ud.durationText(null)).toBe("");
  });
});

describe("addresses and spaces", () => {
  it("reads the tab and the object from the path", () => {
    expect(ud.udRoute("/uidesign/protos/udp_1")).toEqual({ tab: "protos", id: "udp_1" });
    expect(ud.udRoute("/uidesign")).toEqual({ tab: "specs", id: "" });
    expect(ud.udRoute("/uidesign/nope/x")).toEqual({ tab: "specs", id: "x" });
    expect(ud.udPath("specs", "shop web")).toBe("/uidesign/specs/shop%20web");
  });
  const spaces = [
    { id: "biz", kind: "project", parentId: null, settings: { uidesign: { spec: "shop-web" } } },
    { id: "web", kind: "repo", parentId: "biz", settings: {} },
    { id: "app", kind: "repo", parentId: "biz", settings: { uidesign: { spec: "app" } } },
    { id: "lone", kind: "repo", parentId: null, settings: {} },
  ];
  it("asks for the business space and its repositories", () => {
    expect(ud.udSpaces(spaces, "biz")).toEqual(["biz", "web", "app"]);
    expect(ud.udSpaces(spaces, "web")).toEqual(["biz", "web", "app"]);
    expect(ud.udSpaces(spaces, "lone")).toEqual(["lone"]);
  });
  it("finds the spec a space uses, a repository's from its business space", () => {
    expect(ud.specForSpace(spaces, "web")).toBe("shop-web");
    expect(ud.specForSpace(spaces, "app")).toBe("app");
    expect(ud.specForSpace(spaces, "lone")).toBeNull();
  });
  it("sets a field of the space setting and drops what is left empty", () => {
    expect(ud.setUd(undefined, ["spec"], "shop-web")).toEqual({ spec: "shop-web" });
    expect(ud.setUd({ spec: "a" }, ["spec"], "")).toBeUndefined();
    expect(ud.setUd({ repoProto: { command: "原型", paths: ["a/**"] } }, ["repoProto", "paths"], ud.linesGlob("  \n"))).toEqual({ repoProto: { command: "原型" } });
    expect(ud.setUd({ repoProto: { command: "原型" } }, ["repoProto", "promote", "check"], " pnpm build ")).toEqual({ repoProto: { command: "原型", promote: { check: "pnpm build" } } });
    expect(ud.setUd({ playground: "ws" }, ["playground", "stateParam"], "st")).toEqual({ playground: { space: "ws", stateParam: "st" } });
    expect(ud.globLines(["a/**", "b"])).toBe("a/**\nb");
    expect(ud.previewNames("原型: pnpm dev:mock\nnpm run dev\n# 注释\nH5：pnpm h5")).toEqual(["原型", "命令 2", "H5"]);
    expect(ud.specFileName("./patterns/refund-dialog.md")).toBe("patterns/refund-dialog.md");
    expect(ud.specFileName("patterns/Bad Name.md")).toBeNull();
    expect(ud.specFileOrder(["patterns/a.md", "README.md", "tokens.json", "patterns/samples/x.json"])).toEqual(["tokens.json", "README.md", "patterns/a.md", "patterns/samples/x.json"]);
    expect(ud.setUd({ spec: "a" }, ["fixPaths"], ud.linesGlob("src/**/*.vue\n\nsrc/styles/**"))).toEqual({ spec: "a", fixPaths: ["src/**/*.vue", "src/styles/**"] });
  });
});

describe("comparisons", () => {
  const f = (id: string, rule: string, layer: string, level: "error" | "warn" | "design" = "error", status: "open" | "fixed" | "ignored" = "open", extra: object = {}) =>
    ({ id, findingId: `cmp:${rule}:e${id}:a${id}`, check: "c", spaceId: "s", rule, layer, level, status, statusBy: null, statusAt: null, updatedAt: "", ...extra }) as any;
  const list = [
    f("1", "compare.style.color", "style"), f("2", "compare.relation.gap", "relation", "warn"), f("3", "compare.component.extra", "component", "design"),
    f("4", "compare.size.width", "size", "warn"), f("5", "compare.component.missing", "component", "error", "open", { findingId: "cmp:compare.component.missing:12:34:" }),
    f("6", "compare.component.variant", "component"), f("7", "compare.style.fontSize", "style", "warn", "fixed"),
  ];
  it("groups a comparison's findings: missing, extra, then the four layers, each by rule", () => {
    const s = ud.groupCompare(list);
    expect(s.map((x: any) => x.part)).toEqual(["missing", "extra", "component", "style", "relation", "size"]);
    expect(s[3]).toMatchObject({ label: "样式", count: 2, open: 1 });
    expect(s[3].groups.map((g: any) => g.rule)).toEqual(["compare.style.color", "compare.style.fontSize"]);
    expect(ud.groupCompare([f("9", "x-rule", "rule")])[0].part).toBe("other");
    expect(ud.comparePart({ rule: "compare.relation.align", layer: "relation" })).toBe("relation");
  });
  it("says what the baseline is and links to it", () => {
    expect(ud.baselineText({ kind: "figma", raw: "figma:K9:3:4", file: "K9", node: "3:4" })).toMatchObject({ kind: "Figma 节点", link: "https://www.figma.com/design/K9?node-id=3-4", external: true });
    expect(ud.baselineText({ kind: "proto", raw: "proto:udp1:3:empty", proto: "udp1", version: 3, scene: "empty", title: "订单筛选" })).toMatchObject({ text: "「订单筛选」第 3 版 · 场景 empty", link: "#/uidesign/protos/udp1?v=3&scene=empty" });
    // A prototype the viewer cannot read: named by id, no link.
    expect(ud.baselineText({ kind: "proto", raw: "proto:udp1:3:a", proto: "udp1", version: 3, scene: "a", title: null })).toMatchObject({ text: "udp1第 3 版 · 场景 a", link: null });
    expect(ud.baselineText({ kind: "probe", raw: "probe:prb1", probe: "prb1", url: "http://127.0.0.1:5173/pv/pv1/orders" }).text).toBe("/orders");
    expect(ud.baselineText(null)).toBeNull();
    expect(ud.checkTarget({ target: "proto:udp1#scene=empty@code", scene: "empty", kind: "compare", taskSeq: null })).toMatchObject({ text: "原型转正后的页面 · empty", link: "#/uidesign/protos/udp1" });
    expect(ud.migratedTarget("udp1", "empty")).toBe("proto:udp1#scene=empty@code");
  });
  it("adds and removes a pair, one to one", () => {
    const kept = [{ expected: ".a", actual: ".b" }, { expected: ".c", actual: ".d" }];
    expect(ud.pairsWithout(kept, 0)).toEqual([{ expected: ".c", actual: ".d" }]);
    expect(ud.pairsWith(kept, { expected: " .e ", actual: ".f" })).toEqual({ pairs: [...kept, { expected: ".e", actual: ".f" }] });
    // The baseline node already paired is re-pointed; so is the page node.
    expect(ud.pairsWith(kept, { expected: ".a", actual: ".x" })).toEqual({ pairs: [{ expected: ".c", actual: ".d" }, { expected: ".a", actual: ".x" }] });
    expect(ud.pairsWith(kept, { expected: ".y", actual: ".d" })).toEqual({ pairs: [{ expected: ".a", actual: ".b" }, { expected: ".y", actual: ".d" }] });
    expect(ud.pairsWith(kept, { expected: "", actual: ".x" })).toHaveProperty("error");
  });
  it("fills “指给它” with the baseline node: its selector from the server, else the id in the finding", () => {
    const missing = list[4];
    expect(ud.missingNode(missing, { [missing.id]: { id: "12:34", sel: ".filter .reset", label: "重置" } })).toBe(".filter .reset");
    expect(ud.missingNode(missing, { [missing.id]: { id: "12:34", sel: null, label: "重置" } })).toBe("12:34");
    expect(ud.missingNode(missing, undefined)).toBe("12:34");
    expect(ud.missingNode(list[0], undefined)).toBeNull();
    expect(ud.pairSure(0.9)).toBe("很有把握");
    expect(ud.pairSure(0.4)).toBe("把握不大");
  });
});

describe("交给修复", () => {
  const fix = { space: "web", branch: "feat/x", spaces: [{ id: "web", name: "网页", ok: true }, { id: "app", name: "App", ok: false, reason: "没有配路径" }] };
  const src = { file: "a.vue" }, page = {};
  it("is open only for findings with a file, in a repository that can take it", () => {
    expect(ud.fixState([src, page], fix, "web")).toEqual({ ok: true, reason: null, count: 1, skipped: 1 });
    expect(ud.fixState([page], fix, "web")).toMatchObject({ ok: false, reason: expect.stringContaining("没有源码位置") });
    expect(ud.fixState([src], fix, "app")).toMatchObject({ ok: false, reason: "没有配路径" });
    expect(ud.fixState([], fix, "web")).toMatchObject({ ok: false, reason: "先勾选要修的问题" });
    expect(ud.fixState([src], null, "web").ok).toBe(false);
    expect(ud.fixState([src], { ...fix, spaces: [] }, null).reason).toContain("没有仓库空间");
  });
  it("defaults to the check's repository, else one that can take it", () => {
    expect(ud.fixDefault(fix)).toBe("web");
    expect(ud.fixDefault({ ...fix, space: null, spaces: [fix.spaces[1], { id: "web2", name: "w", ok: true }] })).toBe("web2");
    expect(ud.fixDefault({ space: null, branch: null, spaces: [] })).toBeNull();
  });
});

describe("style patches", () => {
  const patch = { selector: ".bar", scope: "one", changes: [{ prop: "padding-top", from: "12px", to: "8px", token: "space.8" }, { prop: "height", from: "", to: "40px", offScale: true }] };
  it("lists each change with the property's name, old and new value and the token", () => {
    expect(ud.patchRows(patch)).toEqual([
      { prop: "padding-top", label: "上内边距", from: "12px", to: "8px", token: "space.8", offScale: false },
      { prop: "height", label: "高", from: "—", to: "40px", token: null, offScale: true },
    ]);
  });
  it("says whether it was written back, or why it could not be", () => {
    expect(ud.patchState({ status: "done", patch })).toMatchObject({ key: "written", label: "已写回" });
    expect(ud.patchState({ status: "open", patch: { ...patch, writeback: { state: "cannot", note: "要动结构", runId: null, at: "" } } })).toMatchObject({ key: "cannot", note: "要动结构" });
    expect(ud.patchState({ status: "doing", patch })).toMatchObject({ key: "pending", label: "在写回" });
    expect(ud.patchState({ status: "open", patch: null })).toBeNull();
  });
});

describe("the data page's design numbers", () => {
  const zero = {
    from: "2026-11-11", to: "2026-12-10", spaces: ["s"], capped: false,
    briefs: { total: 0, covered: { yes: 0, choice: 0, no: 0 }, leadMedianMs: null, timed: 0, overturned: 0, overturnRate: null },
    protos: { total: 0, carriers: { repo: 0, page: 0, figma: 0 }, dropped: 0, confirmed: 0, versionsToConfirm: null, confirmMedianMs: null, stages: { confirmed: 0, migrated: 0, integrated: 0, gated: 0 } },
    checks: { source: { total: 0, blocked: 0, released: 0 }, page: { total: 0, findings: 0 }, compare: { total: 0, findings: 0 }, ignored: 0, exceptions: { total: 0, accepted: 0, pending: 0, rejected: 0 } },
  };
  it("says there is nothing rather than drawing empty charts", () => {
    expect(ud.statsFigures(zero)).toMatchObject({ briefs: null, protos: null, checks: null, share: null, empty: true });
  });
  it("counts what there is; a share only from three briefs", () => {
    const two = ud.statsFigures({ ...zero, briefs: { ...zero.briefs, total: 2, covered: { yes: 1, choice: 1, no: 0 }, leadMedianMs: 5 * 60_000, timed: 2, overturnRate: 0 } });
    expect(two.share).toBeNull();
    expect(two.empty).toBe(false);
    expect(two.briefs[0]).toMatchObject({ value: 2, note: "规范覆盖 1 · 有得选 1" });
    expect(two.briefs[1]).toMatchObject({ value: "5", unit: "分钟" });
    expect(two.protos).toBeNull();
    const s = ud.statsFigures({ ...zero, briefs: { ...zero.briefs, total: 3, covered: { yes: 2, choice: 0, no: 1 } }, protos: { ...zero.protos, total: 2, carriers: { repo: 1, page: 1, figma: 0 }, confirmed: 2, versionsToConfirm: 2.5, confirmMedianMs: 3 * 3_600_000, stages: { confirmed: 2, migrated: 1, integrated: 0, gated: 0 } } });
    expect(s.share).toEqual({ labels: ["规范覆盖", "有得选", "没覆盖"], values: [2, 0, 1] });
    expect(s.protos[1]).toMatchObject({ value: "2.5", unit: "版" });
    expect(s.protos[2]).toMatchObject({ value: "3", unit: "小时" });
    expect(s.protos[3]).toMatchObject({ value: 1, note: "还没有接口接入和上线的" });
  });
  it("writes a time in minutes, hours or days", () => {
    expect(ud.durationFigure(null)).toEqual({ value: "—", unit: "" });
    expect(ud.durationFigure(90 * 60_000)).toEqual({ value: "90", unit: "分钟" });
    expect(ud.durationFigure(30 * 3_600_000)).toEqual({ value: "30", unit: "小时" });
    expect(ud.durationFigure(72 * 3_600_000)).toEqual({ value: "3", unit: "天" });
  });
});
