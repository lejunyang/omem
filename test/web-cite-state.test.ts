import { describe, expect, it } from "vitest";
import { citeMarkTitle } from "../web/src/lib/cite-marks.ts";
import { citeCommit, citeNotice, citeSpan, type CiteView } from "../web/src/lib/cite-state.ts";

const view = (over: Partial<CiteView>): CiteView => ({ holder: "mem:1", class: "current", state: "same", lines: [50, 104], current: [50, 104], version: null, snapshot: null, truncated: false, quote: "export function refund", ...over });

describe("the citation drawer's status line (web/src/lib/cite-state.ts)", () => {
  it("says where a moved passage is now and sets off its lines now", () => {
    const c = view({ state: "moved", current: [62, 116] });
    expect(citeNotice(c)).toEqual({ tone: "info", text: "位置已更新：原 L50–104，现 L62–116" });
    expect(citeSpan(c, 50, 104)).toEqual({ from: 62, to: 116 });
  });

  it("tells a record's changed passage from a current material's, and a gone one", () => {
    expect(citeNotice(view({ state: "changed", class: "record", current: null }))?.text).toBe("原件已改");
    expect(citeNotice(view({ state: "changed", current: null }))?.text).toBe("原件已改，等复查");
    expect(citeNotice(view({ state: "gone", current: null }))).toEqual({ tone: "danger", text: "原件已删" });
    expect(citeNotice(view({}))).toBeNull();
    expect(citeSpan(view({ state: "changed", current: null }), 50, 104)).toEqual({ from: 50, to: 104 });
    expect(citeSpan(null, 7)).toEqual({ from: 7, to: 7 });
  });

  it("names the commit of a git version", () => {
    expect(citeCommit("git:0123456789abcdef0123:src/refund.ts")).toBe("0123456789");
    expect(citeCommit(null)).toBeNull();
  });

  it("marks a list's material only when an original changed or is gone", () => {
    expect(citeMarkTitle({ moved: 3, changed: 0, gone: 0 })).toBeNull();
    expect(citeMarkTitle({ moved: 1, changed: 2, gone: 1 })).toBe("引用的原件变了：2 处原件已改，1 处原件已删，1 处只是挪了位置");
    expect(citeMarkTitle(undefined)).toBeNull();
  });
});
