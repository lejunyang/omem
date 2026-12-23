import { describe, expect, it } from "vitest";
import { codeNames, inspect } from "../../../../../src/kernel/agent/answer/check/inspect.ts";

const template = { for: "message" as const, fold: ["时间段和失败数"], limits: { first: 20, body: 100 }, avoid: ["本轮核验", "不代表"] };
const ops = { name: "产品运营", plainFirst: true };
const REST = "\n\n支付通道超时了十五分钟，这些退款系统已经自动补上，用户不用重新申请，客服照常回复就行。";
const rules = (text: string, audience: Parameters<typeof inspect>[2] = ops, t: Parameters<typeof inspect>[1] = template) => inspect(text, t, audience)?.problems.map(p => p.rule);

describe("程序筛", () => {
  it("写得好的没有问题；第一句和全文分开给", () => {
    const looked = inspect(`37 笔退款晚到账，已经恢复，不用处理。${REST}`, template, ops)!;
    expect(looked.problems).toEqual([]);
    expect(looked.first).toBe("37 笔退款晚到账，已经恢复，不用处理。");
    expect(looked.body).toContain("客服照常回复就行");
  });

  it("正文少于 40 字不查", () => {
    expect(inspect("RefundService 超时了，本轮核验不代表最终结论。", template, ops)).toBeNull();
  });

  it("第一句和正文超过上限的 1.3 倍才算，说明写了多少字", () => {
    expect(rules(`${"退".repeat(25)}。${REST}`)).toEqual([]);
    expect(inspect(`${"退".repeat(26)}。${REST}`, template, ops)!.problems).toEqual([{ rule: "first", text: "第一句 27 字，要在 20 字以内" }]);
    expect(rules(`已经恢复。${"好".repeat(124)}`)).toEqual([]);
    expect(rules(`已经恢复。${"好".repeat(126)}`)).toEqual(["body"]);
    expect(rules(`${"退".repeat(300)}。${REST}`, ops, { ...template, limits: {} })).toEqual([]);
  });

  it("第一句开头 @ 的人、小标题和列表符号不算字数", () => {
    const first = "37 笔退款晚到账，已经恢复，不用处理了吧。";
    for (const opening of ["@小王 @小林 ", "@小王，", "@小王 \n\n", "@小王\n\n@小林 ", "# 退款接口错误率报警的排查结论\n\n", "- ", "> **", "1. "])
      expect(inspect(`${opening}${first}${REST}`, template, ops)!.first).toBe(first);
    expect(inspect(`@小王 ${first}${REST}`, template, ops)!.problems).toEqual([]);
  });

  it("链接的地址不算字数，也不算代码名", () => {
    const link = "https://example.com/pay/refund_check?from=2026-12-01&to=2026-12-02";
    expect(rules(`[退款看板](${link})已经恢复。${REST}`)).toEqual([]);
    expect(rules(`看板已经恢复 ${link}\n${REST}`)).toEqual([]);
    expect(inspect(`查到了[原话](src:s1#L3-L9)和 [[refund|退款说明]]。${REST}`, template, ops)!.first).toBe("查到了原话和 退款说明。");
  });

  it("不能出现的话：列出碰到的那几个", () => {
    expect(inspect(`已经恢复。${REST}本轮核验的结论不代表最终判断。`, template, ops)!.problems)
      .toEqual([{ rule: "avoid", text: "出现了不能写的话：本轮核验、不代表", words: ["本轮核验", "不代表"] }]);
  });

  it("折叠的那一段从小标题起往后都不算：字数、不能出现的话和代码名都不看", () => {
    const tail = `RefundService 报 PAY_TIMEOUT，本轮核验${"查".repeat(300)}`;
    for (const title of ["## 依据", "**数据**", "明细：", "日志", "### 数据和日志", "**时间段和失败数**：14:05 起", "依据：见下", "**排查依据**", "▸ 排查依据", "### 查到的请求与日志"])
      expect(rules(`已经恢复，不用处理。${REST}\n\n${title}\n${tail}`)).toEqual([]);
    expect(rules(`已经恢复，不用处理。${REST}\n\n<details><summary>排查过程</summary>${tail}</details>\n`)).toEqual([]);
    // 不是这类小标题、或者一上来就是它的，照样算正文。
    expect(rules(`已经恢复，不用处理。${REST}\n\n## 影响\n${tail}`)).toEqual(["body", "avoid"]);
    expect(rules(`已经恢复，不用处理。${REST}\n\n**影响数据**\n${tail}`)).toEqual(["body", "avoid"]);
    expect(rules(`数据\n已经恢复，不用处理。${REST}${"好".repeat(130)}`)).toEqual(["body"]);
  });

  it("文档里叫“数据”的一节是正文，只跳过模板写明要折叠的", () => {
    const report = { ...template, for: "document" as const, limits: {} };
    expect(rules(`已经恢复，不用处理。${REST}\n\n## 数据\n\n本轮核验 37 笔。`, ops, report)).toEqual(["avoid"]);
    expect(rules(`已经恢复，不用处理。${REST}\n\n## 时间段和失败数\n\n本轮核验 37 笔。`, ops, report)).toEqual([]);
  });

  it("文档的 XML 标签不算字", () => {
    expect(rules(`<title>退款复盘</title><p>已经恢复，不用处理。</p><callout emoji="bulb"><p>${REST}</p></callout>`)).toEqual([]);
    expect(inspect(`<title>退款复盘</title><p>已经恢复。</p><p>${REST}</p>`, template, ops)!.first).toBe("已经恢复。");
  });

  it("第一句里的代码名：只在写给不读代码的人时查", () => {
    const text = `RefundService 报 PAY_TIMEOUT，已经恢复。${REST}`;
    expect(inspect(text, template, ops)!.problems.at(-1)).toMatchObject({ rule: "code", words: ["PAY_TIMEOUT", "RefundService"], text: expect.stringContaining("产品运营看不懂") });
    expect(rules(text, { name: "研发", plainFirst: false }, { ...template, limits: {} })).toEqual([]);
    expect(inspect(text, { ...template, limits: {} }, undefined)!.problems).toEqual([]);
    // 正文里的不算：细节可以写。
    expect(rules(`已经恢复，不用处理。${REST}RefundService 报过 PAY_TIMEOUT。`)).toEqual([]);
  });
});

describe("什么算代码名", () => {
  it.each([
    ["pay_order 表写满了", ["pay_order"]], ["错误码 PAY_TIMEOUT", ["PAY_TIMEOUT"]], ["改了 src/refund/check.ts", ["src/refund/check.ts"]],
    ["order.signedAt 是空的", ["order.signedAt"]], ["RefundGateway#submit 抛错", ["RefundGateway#submit"]], ["canRefund 返回否", ["canRefund"]],
    ["`refund` 没有返回", ["refund"]], ["`GET /api/refund` 超时", ["GET /api/refund"]], ["调用 refund() 失败", ["refund()"]], ["userId 传空了", ["userId"]],
  ])("%s", (text, names) => { expect(codeNames(text)).toEqual(expect.arrayContaining(names)); });

  it.each([
    "`退款中`的订单不能改抬头", "`项目 A` 周五上线", "工单 REQ-1024 和 REQ_1024 已经处理", "账号 88012345、UID5512 登录不上", "`100234` 这一单退不了",
    "A/B 实验今天结束", "P0/P1 都清了", "iPhone 和 iOS 17.2 上打不开", "iOS/Android 都正常", "14:05 到 14:20，错误率 3.5%", "V2.1 周五发",
  ])("%s：没有", text => { expect(codeNames(text)).toEqual([]); });
});
