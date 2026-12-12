import { describe, expect, it } from "vitest";
import { limitBrowserResult } from "../bridge/bridge-results.ts";
import { parseProbeArgs, redactProbeTexts } from "./ui-probe.ts";

describe("页面快照的任务参数", () => {
  it("只留认得的字段，限长限量", () => {
    const parsed = parseProbeArgs({
      selector: "#main", maxNodes: 300, maxDepth: 1000, srcAttrs: ["data-loc", "onclick", 5],
      components: [
        { name: "Button", classes: ["acme-btn", 3], attrs: [{ name: "data-comp", value: "Button" }, { name: "onclick", value: "x" }], variants: { Type: { Primary: "acme-btn-primary", Bad: 1 } }, script: "alert(1)" },
        { classes: ["no-name"] },
        "junk",
      ],
      extra: true,
    });
    expect(parsed).toEqual({
      selector: "#main", maxNodes: 300, srcAttrs: ["data-loc"],
      components: [{ name: "Button", classes: ["acme-btn"], attrs: [{ name: "data-comp", value: "Button" }], variants: { Type: { Primary: "acme-btn-primary" } } }],
    });
    expect(parseProbeArgs(null)).toEqual({});
    expect(parseProbeArgs({ selector: "x".repeat(600) })).toEqual({});
  });

  it("节点文字先遮盖再交出去", () => {
    const root = { id: "n1", sel: "body", tag: "body", box: [0, 0, 1, 1] as [number, number, number, number], style: {}, children: [
      { id: "n2", sel: "p", tag: "p", text: "pwd=hunter2", box: [0, 0, 1, 1] as [number, number, number, number], style: {}, children: [] }] };
    expect(redactProbeTexts(root).children[0].text).toBe("pwd=[REDACTED]");
  });

  it("通道里整段交快照，太大就记成截断", () => {
    const probe = JSON.stringify({ ok: true, notes: ["pwd=keep-as-is-here"] });
    expect(limitBrowserResult({ ok: true, result: { probe } }).result?.probe).toBe(probe);
    const big = limitBrowserResult({ ok: true, result: { probe: "x".repeat(3 * 1024 * 1024 + 1) } });
    expect(big.result?.probe).toBeUndefined();
    expect(big.truncated).toContain("probe");
  });
});
