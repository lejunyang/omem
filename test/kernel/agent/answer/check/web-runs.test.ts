import { expect, it } from "vitest";

// 网页那边按打包工具解析引入，还引了 .vue 里的类型；这里的类型检查用 NodeNext，所以不静态引入。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { outcomeOf, versions }: any = await import("../../../../../web/src/modules/runs/lib/" + "output-checks.ts");
type Block = { kind: string; text: string; rewrite?: boolean };

const shape = (before: string, after: string) => versions(before, after).blocks.map((b: Block) => [b.kind, b.text, !!b.rewrite]);

it("两版一段对一段：没变的留着，改写的新旧挨着，多出来的单独算", () => {
  expect(shape("报错 37 次。\n\n- 影响时间：14:05–14:20\n- 不用处理", "37 笔退款晚到账。\n用户不用重新申请。\n\n- 影响时间：14:05–14:20\n- 不用处理")).toEqual([
    ["del", "报错 37 次。", true], ["add", "37 笔退款晚到账。", true], ["add", "用户不用重新申请。", false],
    ["same", "- 影响时间：14:05–14:20", false], ["same", "- 不用处理", false],
  ]);
  expect(versions("一\n\n二", "一\n\n三\n\n四").counts).toEqual({ removed: 0, added: 1, rewrite: 1 });
});

it("缩进的一行跟着上一行，表格和代码块不拆开", () => {
  const text = "- 第一条\n  - 里面的一条\n- 第二条\n\n| 项 | 数 |\n| --- | --- |\n| 退款 | 37 |\n\n```\na\n\nb\n```\n完";
  expect(versions(text, text).blocks.map((b: Block) => b.text)).toEqual(["- 第一条\n  - 里面的一条", "- 第二条", "| 项 | 数 |\n| --- | --- |\n| 退款 | 37 |", "```\na\n\nb\n```", "完"]);
});

it("最后怎样用一句话说：改过一次还有没过的，说出还剩几条", () => {
  expect(outcomeOf({ outcome: "revised", revisedProblems: [] })).toEqual({ text: "改了一次", tone: "ok" });
  expect(outcomeOf({ outcome: "revised", revisedProblems: [{ rule: "facts", text: "多出了 20 单" }] })).toEqual({ text: "改了一次，还有 1 条没过", tone: "warn" });
  expect(outcomeOf({ outcome: "original", revisedProblems: [{ rule: "facts", text: "多出了 20 单" }] }).text).toBe("用了原来的");
});
