import { describe, expect, it } from "vitest";
import { inspect } from "../../../../../src/kernel/agent/answer/check/inspect.ts";

const shape = { for: "message" as const, fold: ["时间段和失败数"] };
const REST = "\n\n支付通道超时了十五分钟，这些退款系统已经自动补上，用户不用重新申请，客服照常回复就行。";
const body = (text: string, s: Parameters<typeof inspect>[1] = shape) => inspect(text, s)!.body;

describe("查之前先收拾文字", () => {
  it("第一句和全文分开给；正文少于 40 字不查，写多长都不算问题", () => {
    expect(inspect(`37 笔退款晚到账，已经恢复，不用处理。${REST}`, shape)).toEqual({ first: "37 笔退款晚到账，已经恢复，不用处理。", body: `37 笔退款晚到账，已经恢复，不用处理。${REST}` });
    expect(inspect("RefundService 超时了，本轮核验不代表最终结论。", shape)).toBeNull();
    expect(body(`已经恢复。${"好".repeat(3000)}`)).toHaveLength(3005);
  });

  it("第一句开头 @ 的人、小标题和列表符号去掉", () => {
    const first = "37 笔退款晚到账，已经恢复，不用处理了吧。";
    for (const opening of ["@小王 @小林 ", "@小王，", "@小王 \n\n", "@小王\n\n@小林 ", "# 退款接口错误率报警的排查结论\n\n", "- ", "> **", "1. "])
      expect(inspect(`${opening}${first}${REST}`, shape)!.first).toBe(first);
  });

  it("链接只留文字，地址去掉", () => {
    const link = "https://example.com/pay/refund_check?from=2026-12-01&to=2026-12-02";
    expect(body(`[退款看板](${link})已经恢复。看板 ${link}\n${REST}`)).not.toContain("example.com");
    expect(inspect(`查到了[原话](src:s1#L3-L9)和 [[refund|退款说明]]。${REST}`, shape)!.first).toBe("查到了原话和 退款说明。");
  });

  it("折叠的那一段从小标题起往后都不看", () => {
    const tail = "RefundService 报 PAY_TIMEOUT";
    for (const title of ["## 依据", "**数据**", "明细：", "日志", "### 数据和日志", "**时间段和失败数**：14:05 起", "依据：见下", "**排查依据**", "▸ 排查依据", "### 查到的请求与日志"])
      expect(body(`已经恢复，不用处理。${REST}\n\n${title}\n${tail}`), title).not.toContain("PAY_TIMEOUT");
    expect(body(`已经恢复，不用处理。${REST}\n\n<details><summary>排查过程</summary>${tail}</details>\n`)).not.toContain("PAY_TIMEOUT");
    // 不是这类小标题、或者一上来就是它的，照样算正文。
    for (const title of ["## 影响", "**影响数据**"]) expect(body(`已经恢复，不用处理。${REST}\n\n${title}\n${tail}`), title).toContain("PAY_TIMEOUT");
    expect(body(`数据\n已经恢复，不用处理。${REST}${tail}`)).toContain("PAY_TIMEOUT");
  });

  it("文档里叫“数据”的一节是正文，只跳过模板写明要折叠的", () => {
    const report = { ...shape, for: "document" as const };
    expect(body(`已经恢复，不用处理。${REST}\n\n## 数据\n\n一共 37 笔。`, report)).toContain("37 笔");
    expect(body(`已经恢复，不用处理。${REST}\n\n## 时间段和失败数\n\n一共 37 笔。`, report)).not.toContain("37 笔");
  });

  it("文档的 XML 标签去掉", () => {
    const looked = inspect(`<title>退款复盘</title><p>已经恢复。</p><callout emoji="bulb"><p>${REST}</p></callout>`, shape)!;
    expect(looked.first).toBe("已经恢复。");
    expect(looked.body).not.toMatch(/[<>]/);
  });
});
