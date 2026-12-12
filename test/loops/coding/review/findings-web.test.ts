import { describe, expect, it } from "vitest";
import { chatIdOf, findingTone, FINDING_KIND_LABEL, peopleLine, withRefs } from "../../../../web/src/modules/profiles/lib/findings.ts";

describe("web/src/lib/findings", () => {
  it("finds the chat of a captured chat source, a month of its history too", () => {
    expect(chatIdOf({ kind: "chat", uri: "lark:oc_demo_team", meta: { chatId: "oc_demo_team" } })).toBe("oc_demo_team");
    expect(chatIdOf({ kind: "chat", uri: "lark:oc_demo_team@2026-09", meta: {} })).toBe("oc_demo_team");
    expect(chatIdOf({ kind: "chat", uri: "conversation:abc", meta: null })).toBeNull();
    expect(chatIdOf({ kind: "doc", uri: "lark:oc_demo_team", meta: { chatId: "oc_demo_team" } })).toBeNull();
  });

  it("puts the cited lines right after the sentence, as citations", () => {
    expect(withRefs("阿青定下了口径", ["src:s1#L3-L3", "src:s1#L5-L6"])).toBe("阿青定下了口径 [材料 1](src:s1#L3-L3) [材料 2](src:s1#L5-L6)");
    expect(withRefs("没有引用", [])).toBe("没有引用");
  });

  it("names every kind and colours the risky ones warm", () => {
    for (const k of ["progress", "decision", "deadline", "blocker", "result", "ask", "owner_reply", "info"] as const) expect(FINDING_KIND_LABEL[k]).toBeTruthy();
    expect(findingTone("blocker")).toBe("warn");
    expect(findingTone("decision")).toBe("accent");
    expect(findingTone("owner_reply")).toBe("ok");
    expect(findingTone("info")).toBe("quiet");
  });

  it("says who was in it and in what role", () => {
    expect(peopleLine([{ id: "ou_1", name: "小王", role: "driver" }, { id: "ou_2", name: "阿青", role: "decider" }])).toBe("小王 推进 · 阿青 拍板");
    expect(peopleLine([{ id: "ou_3", name: "", role: "asker" }])).toBe("未知的人 提出");
  });
});
