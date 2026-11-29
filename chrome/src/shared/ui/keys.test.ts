import { describe, expect, it } from "vitest";
import { edgeIndex, filterOptions, fitLeft, isComposingKey, moveIndex, nextChipValue, placePopover, rovingTarget, typeaheadIndex } from "./keys";

describe("下拉的键盘移动", () => {
  const flags = [false, true, false, false, true];

  it("上下移动跳过不能选的，到头绕回", () => {
    expect(moveIndex(flags, 0, 1)).toBe(2);
    expect(moveIndex(flags, 3, 1)).toBe(0);
    expect(moveIndex(flags, 0, -1)).toBe(3);
    expect(moveIndex(flags, 2, -1)).toBe(0);
  });

  it("还没有高亮时，往下从第一项开始，往上从最后一项开始", () => {
    expect(moveIndex(flags, -1, 1)).toBe(0);
    expect(moveIndex(flags, -1, -1)).toBe(3);
  });

  it("全都不能选时不动；没有选项时是 -1", () => {
    expect(moveIndex([true, true], 0, 1)).toBe(0);
    expect(moveIndex([], -1, 1)).toBe(-1);
  });

  it("Home / End 到第一个和最后一个能选的", () => {
    expect(edgeIndex(flags, "first")).toBe(0);
    expect(edgeIndex(flags, "last")).toBe(3);
    expect(edgeIndex([true, true], "first")).toBe(-1);
  });

  it("打字跳到名字以它开头的、能选的那项", () => {
    const options = [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta", disabled: true },
      { value: "c", label: "beta 2" }
    ];
    expect(typeaheadIndex(options, "be")).toBe(2);
    expect(typeaheadIndex(options, "z")).toBe(-1);
  });

  it("筛选看名字、灰字和组名，不分大小写", () => {
    const options = [
      { value: 1, label: "退款改造", group: "项目" },
      { value: 2, label: "个人", hint: "Personal" },
      { value: 3, label: "订单" }
    ];
    expect(filterOptions(options, "personal").map((o) => o.value)).toEqual([2]);
    expect(filterOptions(options, "项目").map((o) => o.value)).toEqual([1]);
    expect(filterOptions(options, "  ").length).toBe(3);
  });
});

describe("下拉弹层的位置", () => {
  it("贴着按钮下沿，宽度至少 180，320 宽的侧边栏里不超出视口", () => {
    const place = placePopover({ top: 40, bottom: 66, left: 250, width: 60 }, { width: 320, height: 760 });
    expect(place.up).toBe(false);
    expect(place.top).toBe(70);
    expect(place.width).toBe(180);
    expect(place.left + place.width).toBeLessThanOrEqual(320 - 8);
    expect(place.left).toBeGreaterThanOrEqual(8);
  });

  it("比视口还宽时夹到视口减两边空白", () => {
    const place = placePopover({ top: 40, bottom: 66, left: 0, width: 500 }, { width: 320, height: 760 });
    expect(place.width).toBe(304);
    expect(place.left).toBe(8);
  });

  it("弹层按内容撑开后，左边夹回视口", () => {
    expect(fitLeft(120, 260, 320)).toBe(52);
    expect(fitLeft(20, 400, 320)).toBe(8);
    expect(fitLeft(20, 100, 320)).toBe(20);
  });

  it("下面放不下、上面更宽时往上弹", () => {
    const place = placePopover({ top: 700, bottom: 726, left: 10, width: 200 }, { width: 400, height: 760 });
    expect(place.up).toBe(true);
    expect(place.top).toBe(696);
    expect(place.maxHeight).toBeLessThanOrEqual(320);
  });
});

describe("页签和导航的方向键", () => {
  it("左右前后移、绕回，Home / End 到头尾，别的键不管", () => {
    expect(rovingTarget("ArrowRight", 1, 6)).toBe(2);
    expect(rovingTarget("ArrowRight", 5, 6)).toBe(0);
    expect(rovingTarget("ArrowLeft", 0, 6)).toBe(5);
    expect(rovingTarget("Home", 3, 6)).toBe(0);
    expect(rovingTarget("End", 3, 6)).toBe(5);
    expect(rovingTarget("ArrowDown", 3, 6)).toBeNull();
    expect(rovingTarget("ArrowDown", 3, 6, { vertical: true })).toBe(4);
    expect(rovingTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("胶囊的选择规则", () => {
  it("单选：点别的换成它；点已选的不变，允许为空时取消", () => {
    expect(nextChipValue("single", "商家", "代理商")).toBe("代理商");
    expect(nextChipValue("single", "代理商", "代理商")).toBe("代理商");
    expect(nextChipValue("single", "代理商", "代理商", true)).toBeNull();
    expect(nextChipValue("single", null, "商家")).toBe("商家");
  });

  it("可叠加：点一下加上、再点去掉，保持原来的顺序", () => {
    expect(nextChipValue("multi", ["保存失败"], "列表超时")).toEqual(["保存失败", "列表超时"]);
    expect(nextChipValue("multi", ["保存失败", "列表超时"], "保存失败")).toEqual(["列表超时"]);
    expect(nextChipValue("multi", [], "保存失败")).toEqual(["保存失败"]);
  });
});

describe("输入法组字", () => {
  it("组字中或 keyCode 229 的回车不算提交", () => {
    expect(isComposingKey({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isComposingKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isComposingKey({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});
