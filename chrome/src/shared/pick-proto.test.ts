import { describe, expect, it } from "vitest";
import type { PickRecord } from "./pick";
import { buildProtoComment, previewIdOf } from "./pick-proto";

const page = "http://pv.example.test:4320/pv/pvab12/refund/1?__mock=preset:pending";

function record(seq: number, pageUrl = page, note = ""): PickRecord {
  return {
    id: `r${seq}`, seq, kind: "element", title: `button.withdraw`, note, pageUrl, pageTitle: "退款详情", createdAt: 0,
    rect: { x: 0, y: 0, width: 80, height: 32 }, image: new Blob(), thumb: new Blob(), imageSize: { width: 80, height: 32 },
    pageContext: { url: pageUrl, title: "退款详情", description: "", lang: "zh-CN", viewport: { width: 1440, height: 900 }, devicePixelRatio: 2, scroll: { x: 0, y: 120 }, userAgent: "", selection: "" },
    elements: [
      {
        selector: "button.withdraw", tag: "button", text: "撤回申请", rect: { x: 40, y: 300, width: 80, height: 32 },
        styles: [{ title: "盒子", items: [{ label: "内边距", value: "4px 8px" }] }],
        context: { path: "#app > section > button.withdraw", attributes: {}, name: "撤回申请", text: { value: "撤回申请", total: 4, truncated: false }, html: "", children: { count: 0, descendants: 0, summary: "" }, heading: "" }
      },
      { selector: "button.cancel", tag: "button", text: "取消", rect: { x: 124, y: 300, width: 60, height: 32 }, styles: [] }
    ],
    spacings: [{ to: 1, label: "4px", measures: [] }]
  };
}

describe("提给原型", () => {
  it("认出预览地址", () => {
    expect(previewIdOf(page)).toBe("pvab12");
    expect(previewIdOf("http://shop.example.test/refund/1")).toBeNull();
    expect(previewIdOf("不是地址")).toBeNull();
  });

  it("定位取这个预览页上第一条引用的元素，样式和间距进附注，截图跟着那条记录", () => {
    const draft = buildProtoComment([{ type: "text", text: "按钮间距太挤 " }, { type: "ref", id: "r2" }], [record(2, page, "两个按钮挨太近")], page)!;
    expect(draft).toMatchObject({
      body: "按钮间距太挤 [#2 button.withdraw]\n#2 button.withdraw：两个按钮挨太近",
      pageUrl: page,
      selector: "#app > section > button.withdraw",
      anchor: { text: "撤回申请", rect: { x: 40, y: 300, w: 80, h: 32 }, viewport: { w: 1440, h: 900 } },
      imageRecordId: "r2"
    });
    expect(draft.note).toBe("- 元素：`#app > section > button.withdraw` 80×32\n- 样式 · 盒子：内边距 4px 8px\n- 间距：到 `button.cancel` 4px");
  });

  it("引用的是别的页面：不带定位，只在附注里说；什么都没写返回 null", () => {
    const draft = buildProtoComment([{ type: "ref", id: "r3" }], [record(3, "http://shop.example.test/refund/1")], page)!;
    expect(draft.selector).toBeUndefined();
    expect(draft.imageRecordId).toBeUndefined();
    expect(draft.body).toBe("[#3 button.withdraw]");
    expect(draft.note).toContain("在别的页面：http://shop.example.test/refund/1");
    expect(buildProtoComment([{ type: "text", text: "  " }], [], page)).toBeNull();
    expect(buildProtoComment([{ type: "text", text: "整体留白多一点" }], [], page)).toMatchObject({ body: "整体留白多一点", note: "" });
  });
});
