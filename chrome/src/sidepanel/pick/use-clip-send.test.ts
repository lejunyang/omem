import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { useClipSend, type SendMode } from "./use-clip-send.ts";
import type { OmemContext } from "../use-omem.ts";
import type { DemoContext } from "../use-demo.ts";
import { OmemError, type ClipRequest, type ClipResponse } from "../../shared/omem-client.ts";

vi.mock("vue", async (original) => ({
  ...await original<typeof import("vue")>(),
  onBeforeUnmount: vi.fn()
}));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function harness(mode: SendMode, browser?: ClipRequest["browser"]) {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("chrome", {
    windows: { getCurrent: vi.fn().mockResolvedValue({ id: 7 }) },
    runtime: { sendMessage: vi.fn().mockResolvedValue({ ok: true, browser }) }
  });
  const response: ClipResponse = mode === "source" ? { mode: "source", sourceId: "source-a", ingestRun: null }
    : mode === "demo" ? { mode: "note", conversationId: "demo-a", messageId: "message-a" }
    : { mode: "ask", conversationId: "conversation-a", messageId: "message-a", runId: null };
  const send = vi.fn<(clip: Omit<ClipRequest, "space">) => Promise<ClipResponse>>().mockResolvedValue(response);
  const omem = { account: ref("account-a"), space: ref("space-a"), send, webUrl: (path: string) => path } as unknown as OmemContext;
  const demo = { current: ref(null), refresh: vi.fn().mockResolvedValue(undefined) } as unknown as DemoContext;
  return { ...useClipSend(omem, demo), request: send };
}

describe("剪藏发送的页面地址", () => {
  it.each(["ask", "source", "demo"] as const)("%s 发送前遮盖来源地址，保留路径、正文和截图", async (mode) => {
    const browser = { id: "browser-a", tabId: 3, title: "项目 A",
      url: "https://viewer:fixture-pass@example.test/current?api_key=fixture-key&view=list#access_token=fixture-hash" };
    const h = harness(mode, browser);
    const clip: ClipRequest = {
      mode: mode === "source" ? "source" : "ask", space: "space-a", title: "选中的内容",
      pageUrl: "https://viewer:fixture-pass@example.test/orders/42?token=fixture-token&view=detail#/items?secret=fixture-route",
      text: '用户选择 token=chosen-text，<button data-value="chosen-value">提交</button>',
      images: [{ key: "r1", title: "截图", data: "data:image/png;base64,fixture-image" }]
    };
    await h.send(mode, async () => clip);
    const sent = h.request.mock.calls[0]![0];
    expect(sent.pageUrl).toBe("https://example.test/orders/42?token=%5BREDACTED%5D&view=detail#/items");
    expect(sent.text).toBe(clip.text);
    expect(sent.images).toEqual(clip.images);
    expect(h.state.value?.phase).toBe("done");
    if (mode === "ask") {
      expect(sent.browser).toEqual({ ...browser, url: "https://example.test/current?api_key=%5BREDACTED%5D&view=list" });
      expect(browser.url).toContain("fixture-key");
    } else expect(sent.browser).toBeUndefined();
  });

  it("处理插件没有响应：可以不等，同一份内容先存成仅私下", async () => {
    const h = harness("source");
    h.request.mockRejectedValueOnce(new OmemError("处理插件“薪酬信息”没有响应，这一份先不收", 503));
    await h.send("source", async () => ({ mode: "source", title: "内容", text: "原文", pageUrl: "", images: [] }));
    const failed = h.state.value;
    if (failed?.phase !== "error" || !failed.keepUnseen) throw new Error("该给一个先存下来的办法");
    failed.keepUnseen();
    await vi.waitFor(() => expect(h.state.value?.phase).toBe("done"));
    expect(h.request.mock.calls.map(([clip]) => [clip.text, clip.unseen])).toEqual([["原文", undefined], ["原文", true]]);
    h.request.mockRejectedValueOnce(new OmemError("没有写权限", 403));
    await h.send("source", async () => ({ mode: "source", title: "内容", text: "原文", pageUrl: "", images: [] }));
    expect(h.state.value).toEqual({ phase: "error", mode: "source", message: "没有写权限" });
  });

  it("安全地址按原样发送，空来源保持为空", async () => {
    const h = harness("source");
    for (const pageUrl of ["https://example.test/orders/42?view=detail#/items", ""]) {
      await h.send("source", async () => ({ mode: "source", title: "内容", text: "原文", pageUrl, images: [] }));
      expect(h.request.mock.calls.at(-1)![0].pageUrl).toBe(pageUrl);
    }
  });
});
