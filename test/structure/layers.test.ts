import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { allowed, collectLayers, compareLayers, createLayerBaseline, importsOf, placeOf } from "../../scripts/structure-layers.ts";
import type { LayerBaseline } from "../../scripts/structure-layers.ts";

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "omem-structure-layers-"));
  try {
    for (const [path, code] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), code);
    }
    return collectLayers(root, Object.keys(files));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("分层与依赖方向", () => {
  it("模块外通过扩展点使用关注和规则", () => {
    const checks: Record<string, string[]> = { intake: [], rules: [] };
    for (const path of readdirSync("src", { recursive: true, encoding: "utf8" })) {
      if (!path.endsWith(".ts")) continue;
      const file = "src/" + path.replaceAll("\\", "/");
      const from = placeOf(file);
      for (const [, id] of readFileSync(file, "utf8").matchAll(/\bmoduleEnabled\s*\(\s*["'`](intake|rules)["'`]\s*\)/g)) {
        if (from?.layer !== "loops" || from.module !== id) checks[id].push(file);
      }
    }
    expect(checks).toEqual({ intake: [], rules: [] });
  }, 60_000);

  it("仓库里逆向和跨模块的引入只减不增，src 下每个文件都有归属", () => {
    const inventory = collectLayers();
    const baseline = JSON.parse(readFileSync(new URL("../../scripts/structure-layers-baseline.json", import.meta.url), "utf8")) as LayerBaseline;
    const comparison = compareLayers(inventory, baseline);
    for (const note of comparison.decreases) console.warn(note);
    expect(comparison.errors, comparison.errors.join("\n")).toEqual([]);
  }, 60_000);

  it("新目录按路径归层，旧文件按清单归层", () => {
    expect(placeOf("src/kernel/runs/scheduler.ts")).toEqual({ layer: "kernel", module: "runs" });
    expect(placeOf("src/context/wiki/pages/store.ts")).toEqual({ layer: "context", module: "wiki" });
    expect(placeOf("src/loops/coding/review/chain.ts")).toEqual({ layer: "loops", module: "coding" });
    expect(placeOf("src/adapters/channels/lark/cards.ts")).toEqual({ layer: "adapters", module: "channels/lark" });
    expect(placeOf("src/adapters/remote/tools/browser.ts")).toEqual(placeOf("src/remote/browser-tools.ts"));
    expect(placeOf("src/adapters/web-search/tools/search.ts")).toEqual(placeOf("src/web/service.ts"));
    expect(placeOf("src/adapters/backends/doubao/cli/doubao.ts")).toEqual({ layer: "adapters", module: "backends/doubao" });
    expect(placeOf("src/app/cli.ts")).toEqual({ layer: "app", module: "app" });
    expect(placeOf("src/agents/code-loop.ts")).toEqual({ layer: "loops", module: "coding" });
    expect(placeOf("src/agents/codex-launch.ts")).toEqual({ layer: "kernel", module: "agent" });
    expect(placeOf("src/channels/lark-bot.ts")).toEqual({ layer: "adapters", module: "channels/lark" });
    expect(placeOf("src/channels/common.ts")).toEqual({ layer: "kernel", module: "channels" });
    expect(placeOf("src/core/sql-driver/worker.ts")).toEqual({ layer: "kernel", module: "db" });
    expect(placeOf("src/brand-new/thing.ts")).toBeNull();
  });

  it("谁能引入谁", () => {
    const p = (layer: string, module: string) => ({ layer, module }) as ReturnType<typeof placeOf> & object;
    expect(allowed(p("kernel", "runs"), p("kernel", "db"))).toBe(true);
    expect(allowed(p("kernel", "runs"), p("context", "items"))).toBe(false);
    expect(allowed(p("context", "wiki"), p("context", "sources"))).toBe(true);
    expect(allowed(p("context", "wiki"), p("loops", "coding"))).toBe(false);
    expect(allowed(p("loops", "coding"), p("context", "wiki"))).toBe(true);
    expect(allowed(p("loops", "coding"), p("loops", "coding"))).toBe(true);
    expect(allowed(p("loops", "coding"), p("loops", "chat"))).toBe(false);
    expect(allowed(p("loops", "rules"), p("adapters", "channels/lark"))).toBe(false);
    expect(allowed(p("adapters", "channels/lark"), p("kernel", "asks"))).toBe(true);
    expect(allowed(p("adapters", "channels/lark"), p("context", "sources"))).toBe(false);
    expect(allowed(p("adapters", "channels/lark"), p("adapters", "channels/telegram"))).toBe(false);
    expect(allowed(p("app", "app"), p("loops", "chat"))).toBe(true);
    expect(allowed(p("kernel", "http"), p("app", "app"))).toBe(false);
  });

  it("各种写法的相对引入都认，包名和注释里的不认", () => {
    const text = `import { a } from "./a.ts";
import type { B } from "../x/b.ts";
export * from "./c.ts";
import "./side.ts";
const d = await import("../d.ts");
import { z } from "zod";
`;
    expect(importsOf("src/m/file.ts", text).sort()).toEqual(["src/d.ts", "src/m/a.ts", "src/m/c.ts", "src/m/side.ts", "src/x/b.ts"]);
  });

  it("新增一处逆向引入、新增一对跨模块引入都报错，减少只提示", () => {
    const before = fixture({
      "src/kernel/runs/a.ts": `import { x } from "../../loops/chat/x.ts";`,
      "src/loops/chat/x.ts": `export const x = 1;`,
      "src/loops/coding/y.ts": `import { w } from "../../context/wiki/w.ts"; import { r } from "../../kernel/runs/a.ts";`,
      "src/context/wiki/w.ts": `export const w = 1;`,
    });
    expect(before.pairs).toEqual({ "kernel:runs>loops:chat": 1 });
    const baseline = createLayerBaseline(before);
    const after = fixture({
      "src/kernel/runs/a.ts": `import { x } from "../../loops/chat/x.ts";`,
      "src/kernel/runs/b.ts": `import { x } from "../../loops/chat/x.ts";`,
      "src/loops/chat/x.ts": `export const x = 1;`,
      "src/loops/coding/y.ts": `import { x } from "../chat/x.ts";`,
      "src/adapters/channels/demo/z.ts": `import { w } from "../../../context/wiki/w.ts";`,
      "src/context/wiki/w.ts": `export const w = 1;`,
    });
    const errors = compareLayers(after, baseline).errors.join("\n");
    expect(errors).toContain("kernel:runs 引入 loops:chat 的地方从 1 处变成 2 处");
    expect(errors).toContain("loops:coding 引入 loops:chat 的地方从 0 处变成 1 处");
    expect(errors).toContain("adapters:channels/demo 引入 context:wiki 的地方从 0 处变成 1 处");
    const fewer = fixture({ "src/kernel/runs/a.ts": `export const a = 1;`, "src/loops/chat/x.ts": `export const x = 1;` });
    const comparison = compareLayers(fewer, baseline);
    expect(comparison.errors).toEqual([]);
    expect(comparison.decreases.join("\n")).toContain("kernel:runs>loops:chat 从 1 处降到 0 处");
  });

  it("没有归属的文件报错", () => {
    const inventory = fixture({ "src/brand-new/thing.ts": `export const t = 1;` });
    expect(compareLayers(inventory, { pairs: {} }).errors.join("\n")).toContain("src/brand-new/thing.ts 没有归到任何一层");
  });
});
