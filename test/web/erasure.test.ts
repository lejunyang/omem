import { beforeAll, expect, it } from "vitest";
import { eraseHref, scopeFrom, scopeQuery, type EraseScope } from "../../src/kernel/base/erase-scope.ts";
import { scopeSchema } from "../../src/context/erasure/scope.ts";
import { setTimeZone } from "../../web/src/lib/time.ts";
import {
  blockText, countByKind, deletesAtOnce, erasureTitle, historyText, leftover, paragraphsText, pickedScope, scopeText, stageOf, staysAs, stepsOf, timeLeft, type Erasure, type Leftover,
} from "../../web/src/modules/erasure/lib/erasure.ts";

/** 主动删除在网页上怎么说（web/src/modules/erasure/lib/erasure.ts），和范围写进地址再读出来。 */
beforeAll(() => setTimeZone("Asia/Shanghai"));

it("要删的范围写进地址，刷新以后读出来是同一份，服务端也认", () => {
  const scopes: EraseScope[] = [
    { kind: "sources", sources: [{ id: "s_a" }, { id: "s_b", chat: true }, { id: "s_c", from: 3, to: 9 }, { id: "s_c", from: 12, to: 12 }] },
    { kind: "chat", source: "s_b" },
    { kind: "messages", source: "s_b", messages: ["om_1", "om_2"] },
    { kind: "period", from: "2026-12-22T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" },
    { kind: "period", from: "2026-12-22T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z", chat: "s_b" },
    { kind: "person", person: "小王 & 小李" },
  ];
  for (const s of scopes) {
    expect(scopeFrom(scopeQuery(s))).toEqual(s);
    expect(scopeFrom(Object.fromEntries(new URLSearchParams(eraseHref(s).split("?")[1])))).toEqual(s);
    expect(scopeSchema.parse(s)).toEqual(s);
  }
  // 只说了在哪个会话里选时间，还没选好。
  expect(scopeFrom({ within: "s_b" })).toBeNull();
  expect(scopeFrom({ from: "2026-12-22T00:00:00.000Z" })).toBeNull();
});

it("选中的几条消息：渠道逐条存着的按消息删，只有行的把连着的并成一段", () => {
  const at = (line: number, stored: boolean) => ({ id: stored ? `om_${line}` : `line-${line}`, line, stored });
  expect(pickedScope("s", [at(4, true), at(5, true)])).toEqual({ kind: "messages", source: "s", messages: ["om_4", "om_5"] });
  expect(pickedScope("s", [at(9, false), at(4, true), at(5, false), at(6, false)])).toEqual({ kind: "sources", sources: [{ id: "s", from: 4, to: 6 }, { id: "s", from: 9, to: 9 }] });
});

it("倒计时到分钟，过了时间就没有", () => {
  const now = Date.parse("2026-12-23T10:00:00Z"), after = (ms: number) => new Date(now + ms).toISOString();
  expect(timeLeft(after(24 * 3600_000), now)).toBe("24 小时");
  expect(timeLeft(after(23 * 3600_000 + 12 * 60_000 + 59_000), now)).toBe("23 小时 12 分");
  expect(timeLeft(after(5 * 60_000), now)).toBe("5 分钟");
  expect(timeLeft(after(30_000), now)).toBe("不到 1 分钟");
  expect(timeLeft(after(0), now)).toBe("");
});

it("现在到哪一步：还能反悔、正在擦、等着重写、要他看、做完、反悔过", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");
  const e = (more: Partial<Erasure>) => ({ status: "erased", canUndo: false, eraseAt: "2026-12-23T12:30:00Z", erasedAt: "2026-12-23T12:31:00Z", hiddenAt: "2026-12-22T12:30:00Z", sweeping: false, toRewrite: 0, rewritten: 0, stuck: 0, ...more }) as Erasure;
  const hidden = e({ status: "hidden", canUndo: true });
  expect(stageOf(hidden, now)).toEqual({ text: "已经读不到了，还能反悔 2 小时 30 分", tone: "accent" });
  // 页面开着的时候到了点：不再说能反悔。
  expect(stageOf(hidden, now + 3 * 3600_000).text).toBe("正在擦");
  expect(stageOf(e({ status: "hidden" }), now).text).toBe("正在擦");
  expect(stageOf(e({ toRewrite: 3 }), now).text).toBe("擦掉了，还有 3 处等着重写");
  expect(stageOf(e({ toRewrite: 3, stuck: 1 }), now)).toEqual({ text: "擦掉了，有 1 处没写好，要你看", tone: "warn" });
  expect(stageOf(e({}), now)).toEqual({ text: "删完了", tone: "ok" });
  expect(stageOf(e({ status: "restored" }), now).text).toBe("已经反悔，都恢复了");
  expect(stepsOf(hidden).map((s) => s.state)).toEqual(["done", "now", "wait"]);
  expect(stepsOf(e({ toRewrite: 1, rewritten: 2 })).at(-1)).toEqual({ label: "重写", state: "now", note: "2 / 3 处写好" });
  expect(stepsOf(e({ stuck: 1 })).at(-1)!.state).toBe("stuck");
  expect(stepsOf(e({})).at(-1)).toMatchObject({ state: "done", note: "没有要重写的" });
});

it("一次删除叫什么：有名字用名字，擦掉以后用范围说", () => {
  const e = (scope: EraseScope, what: Partial<Erasure["what"]>) => erasureTitle({ scope, what: { sources: 0, lines: 0, withdrawn: 0, titles: [], ...what } });
  expect(e({ kind: "chat", source: "s" }, { sources: 1, titles: ["小王"] })).toBe("「小王」");
  expect(e({ kind: "messages", source: "s", messages: ["a", "b"] }, { sources: 1, lines: 2, titles: ["项目 A 群"] })).toBe("「项目 A 群」里的 2 条");
  expect(e({ kind: "sources", sources: [] }, { sources: 5, titles: ["甲", "乙", "丙"] })).toBe("「甲」、「乙」、「丙」等 5 份");
  expect(e({ kind: "sources", sources: [{ id: "s" }] }, { sources: 1 })).toBe("1 份材料");
  expect(e({ kind: "person", person: "小王" }, { sources: 4, titles: ["小王"] })).toBe("和“小王”有关的4 份材料");
  expect(e({ kind: "sources", sources: [{ id: "s" }] }, { withdrawn: 2 })).toBe("撤掉你自己采的 2 份");
  expect(scopeText({ kind: "sources", sources: [{ id: "s", from: 1, to: 2 }, { id: "s", from: 5, to: 5 }] }, "周会")).toBe("「周会」里选中的几条");
  expect(scopeText({ kind: "period", from: "2026-12-22T00:00:00Z", to: "2026-12-22T10:00:00Z", chat: "s" }, "小王")).toMatch(/12\/22 08:00 到 12\/22 18:00，「小王」里的消息/);
});

it("清不掉的每一种都说得出是什么、在哪；要动手的只对做得到的人说", () => {
  const what: Leftover["what"][] = ["copies", "sent", "others", "devices", "backups", "history", "database", "rewrite", "stuck", "sessions"];
  for (const w of what) expect(leftover({ what: w, n: 2, where: "在那里" }, false)).toMatchObject({ title: expect.stringMatching(/\S/), where: "在那里" });
  expect(leftover({ what: "backups", n: 1, where: "" }, true).how).toContain("删掉这些目录");
  expect(leftover({ what: "backups", n: 1, where: "" }, false).how).toBe("由 omem 的主人删。");
  expect(leftover({ what: "database", n: 1, where: "" }, false).how).not.toContain("vacuum");
  expect([true, false].map((owner) => leftover({ what: "history", n: 1, where: "" }, owner).how.includes("omem erase-history"))).toEqual([true, false]);
  expect(historyText({ at: "2026-12-23T02:05:00.000Z", commits: 41 })).toMatch(/10:05 也清理过了，改写了 41 个提交。$/);
  expect(historyText({ at: "2026-12-23T02:05:00.000Z", commits: 0 })).toContain("里面没有这次删的内容");
});

it("按种类数、取消勾选的留下什么、停下的是哪几段、别再收的是什么", () => {
  expect(countByKind([{ kind: "page" }, { kind: "memory" }, { kind: "memory" }, { kind: "item-event" }])).toBe("记忆 2、Wiki 页 1、事项时间线 1");
  expect(staysAs("only", "memory")).toContain("助手以后还会用到");
  expect(staysAs("shared", "page")).toContain("不重写");
  expect(paragraphsText([2, 5])).toBe("第 2、5 段");
  expect(paragraphsText([0, 3])).toBe("标题或摘要和第 3 段");
  expect(paragraphsText([0])).toBe("标题或摘要");
  expect(blockText({ kind: "message", sourceKind: "chat", title: "项目 A 群", n: 3 })).toEqual({ name: "项目 A 群", what: "里面的 3 条消息" });
  expect(blockText({ kind: "material", sourceKind: "doc", title: "已删除的材料", n: 1 })).toEqual({ name: "名字已经跟着删掉了", what: "一篇文档" });
});

it("自己生成又没人引用的直接删，别的先看影响", () => {
  expect(deletesAtOnce({ kind: "work" }, [])).toBe(true);
  expect(deletesAtOnce({ kind: "work" }, [{}])).toBe(false);
  expect(deletesAtOnce({ kind: "doc" }, [])).toBe(false);
});
