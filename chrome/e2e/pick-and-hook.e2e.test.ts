import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { NoCdpScenarioResult, PickScenarioResult, SidepanelScenarioResult } from "./pick-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runNoCdpScenario: (origin: string) => Promise<NoCdpScenarioResult>;
    runPickScenario: (origin: string) => Promise<PickScenarioResult>;
    runSidepanelScenario: () => Promise<SidepanelScenarioResult>;
  }
}

describe("侧边栏", () => {
  test("记住上次停的页面，打开时要求的页面优先，过期的要求不算", async () => {
    expect(await commands.runSidepanelScenario()).toEqual({
      initial: "pick",
      savedAfterClick: "record",
      afterReload: "record",
      afterRequestWhileOpen: "pick",
      afterRequestOnLoad: "pick",
      staleRequestIgnored: "record"
    });
  });
});

describe("默认不用 CDP", () => {
  test("面板的几条消息都不连接调试器，Mock 由页面钩子改写 fetch 和 XHR", async () => {
    const result = await commands.runNoCdpScenario(window.location.origin);
    expect(result).toMatchObject({
      unavailableMockStatus: 404,
      mode: "off",
      attachedAfterPanelCalls: 0,
      observerMode: "hook",
      controlsCdpDisabled: true,
      fetchText: '{"source":"mock"}',
      xhrText: '{"source":"mock"} 200',
      mockedStatus: true
    });
    expect(result.registered).toEqual(["omem-diagnostic-bridge", "omem-page-bridge", "omem-page-hook", "omem-runtime-buffer", "omem-simulator-env"]);
  });
});

describe("选择（pick）", () => {
  test("元素、区域、整页都能记下，侧边栏里能引用", async () => {
    const result = await commands.runPickScenario(window.location.origin);
    expect(result.records.map((record) => record.kind)).toEqual(["element", "region", "page"]);
    const [element, region, page] = result.records;
    expect(element.title).toBe("按钮 button#submit");
    expect(element.elementCount).toBe(2);
    expect(element.spacings).toEqual(["水平 12px"]);
    expect(region.title).toBe("区域 340×160");
    // 整页高于视口：逐屏拼接后的图比一屏高。
    expect(page.height).toBeGreaterThan(760);
    expect(result.pickCards).toBe(3);
    expect(result.chipText).toBe("#1 按钮 button#submit");
    expect(result.draftIsArray).toBe(true);
    expect(result.draftRefCount).toBe(1);
    expect(result.attachedAfter).toBe(0);
    // 浮层带着扩展的 token（e2e 浏览器是浅色）：工具条是 --panel 白底，“标注”勾着是 --accent 蓝底
    expect(result.toolbarBackground).toBe("rgb(255, 255, 255)");
    expect(result.marksBoxBackground).toBe("rgb(47, 91, 211)");
    // 选中以后底部提示换成下一步能做什么
    expect(result.hint).toContain("Shift");
    expect(result.hint).toContain("Enter");
  });
});
