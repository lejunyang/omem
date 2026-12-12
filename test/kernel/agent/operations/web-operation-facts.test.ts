import { describe, expect, it } from "vitest";
import { countFacts, decidedText, factActions, filterFacts, pluginLabel, readWarning, sortFacts, usageText, writeVerb, type OperationFact } from "../../../../web/src/modules/settings/lib/operation-facts.ts";

const fact = (op: string, effect: OperationFact["effect"], extra: Partial<OperationFact> = {}): OperationFact => ({
  plugin: "acmeauth:demo", op, effect, label: null, why: null, source: effect ? "card" : null, seen: 1, last_seen_at: null, hits: 0, last_hit_at: null,
  created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...extra,
});

describe("operation facts in 设置 → 安全 (web/src/lib/operation-facts.ts)", () => {
  it("finds a common write verb as a word, with camelCase split, like the server's warning", () => {
    expect(writeVerb("project.delete")).toBe("delete");
    expect(writeVerb("chatSend")).toBe("send");
    expect(writeVerb("im messages-send")).toBe("send");
    expect(writeVerb("Deploy")).toBe("deploy");
    expect(writeVerb("project.show")).toBeNull();
    // Inside a longer word it is not the verb.
    expect(writeVerb("updates.list")).toBeNull();
    expect(writeVerb("sender.show")).toBeNull();
    expect(readWarning({ op: "report.update", label: "更新报表" })).toMatchObject({ title: "认定为只读？", message: expect.stringContaining("update") });
    expect(readWarning({ op: "report.show", label: null })).toBeNull();
  });

  it("puts pending first, then read, then write, the most recently seen first in each", () => {
    const list = [
      fact("b.show", "write", { last_seen_at: "2026-12-09T00:00:00.000Z" }),
      fact("a.show", "read", { last_seen_at: "2026-12-08T00:00:00.000Z" }),
      fact("c.show", null, { last_seen_at: "2026-12-01T00:00:00.000Z" }),
      fact("d.show", null, { last_seen_at: "2026-12-10T00:00:00.000Z" }),
      fact("e.show", "read", { last_seen_at: "2026-12-10T00:00:00.000Z" }),
    ];
    expect(sortFacts(list).map((f) => f.op)).toEqual(["d.show", "c.show", "e.show", "a.show", "b.show"]);
    expect(countFacts(list)).toEqual({ all: 5, pending: 2, read: 2, write: 1 });
  });

  it("filters by status, plugin and words in the label, key or the plugin's reason", () => {
    const list = [fact("a.show", "read", { label: "查看项目" }), fact("b.export", null, { plugin: "other:cli", why: "导出报表" }), fact("c.merge", "write")];
    expect(filterFacts(list, { status: "pending", plugin: "", query: "" }).map((f) => f.op)).toEqual(["b.export"]);
    expect(filterFacts(list, { status: "all", plugin: "acmeauth:demo", query: "" }).map((f) => f.op)).toEqual(["a.show", "c.merge"]);
    expect(filterFacts(list, { status: "all", plugin: "", query: "项目" }).map((f) => f.op)).toEqual(["a.show"]);
    expect(filterFacts(list, { status: "all", plugin: "", query: "报表" }).map((f) => f.op)).toEqual(["b.export"]);
    expect(filterFacts(list, { status: "all", plugin: "", query: "MERGE" }).map((f) => f.op)).toEqual(["c.merge"]);
  });

  it("names the plugin, adding the login only when one plugin has several", () => {
    const names = { acmeauth: "示例账号" };
    expect(pluginLabel("acmeauth:demo", names, ["acmeauth:demo"])).toBe("示例账号");
    expect(pluginLabel("acmeauth:demo", names, ["acmeauth:demo", "acmeauth:ops"])).toBe("示例账号 · demo");
    expect(pluginLabel("other:cli", names)).toBe("other:cli");
  });

  it("says who decided, how it was used and what can be done next", () => {
    expect(decidedText({ effect: null, source: null })).toBe("插件说不准，等你认定");
    expect(decidedText({ effect: null, source: "settings" })).toBe("你撤销过认定，插件说不准");
    expect(decidedText({ effect: "read", source: "card" })).toBe("你在审批卡片上认定");
    expect(decidedText({ effect: "write", source: "settings" })).toBe("你在这里认定");
    expect(usageText({ effect: "read", seen: 12, hits: 8 })).toBe("见过 12 次 · 按只读直接跑了 8 次");
    expect(usageText({ effect: "write", seen: 3, hits: 0 })).toBe("见过 3 次");
    expect(usageText({ effect: null, seen: 0, hits: 0 })).toBe("还没见过");
    expect(factActions({ effect: null }).map((a) => a.label)).toEqual(["认定为只读", "认定为写操作"]);
    expect(factActions({ effect: "read" }).map((a) => a.effect)).toEqual(["write", null]);
    expect(factActions({ effect: "write" }).map((a) => a.effect)).toEqual(["read", null]);
  });
});
