import { describe, expect, it, vi } from "vitest";
import { mediaDownloadState, newMediaCost, noteMediaCost } from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";

describe("what a Feishu doc's media cost", () => {
  it("keeps a slow doc for the diagnosis and says it in the log; a quick one and a doc without media are not noted", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(noteMediaCost("退款流程说明（https://tenant.larkoffice.com/docx/a）", 4_000, { ...newMediaCost(), items: 3, runMs: 3_000 })).toBeNull();
      expect(noteMediaCost("空文档（https://tenant.larkoffice.com/docx/b）", 90_000, newMediaCost())).toBeNull();
      expect(warn).not.toHaveBeenCalled();

      const row = noteMediaCost("退款改造方案（https://tenant.larkoffice.com/docx/c）", 3_240_000, {
        items: 62, failed: 1, queuedMs: 3_100_000, runMs: 140_000, slowest: { token: "boxcnAbCdEfGhIjKlMnOpQrStUv", ms: 61_500 },
      });
      expect(row).toMatchObject({ seconds: 3240, items: 62, failed: 1, queuedSec: 3100, runSec: 140, slowest: { token: "boxcnA…tUv", seconds: 61.5 } });
      expect(warn).toHaveBeenCalledTimes(1);
      const said = String(warn.mock.calls[0][0]);
      expect(said).toContain("素材读得慢");
      expect(said).toContain("等空位合计 3100 秒");
      // The whole token stays out of the log.
      expect(said).not.toContain("boxcnAbCdEfGhIjKlMnOpQrStUv");

      const state = mediaDownloadState();
      expect(state.slots).toBe(4);
      expect(state.running).toEqual([]);
      expect(state.queued).toBe(0);
      expect(state.slowDocs.at(-1)).toMatchObject({ doc: "退款改造方案（https://tenant.larkoffice.com/docx/c）", seconds: 3240 });
    } finally {
      warn.mockRestore();
    }
  });
});
