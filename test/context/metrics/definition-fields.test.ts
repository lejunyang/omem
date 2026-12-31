import { expect, it } from "vitest";
import { definitionFields } from "../../../src/context/metrics/fields.ts";

const read = (...lines: string[]) => definitionFields("doc", "数据/口径/示例/订单.md",
  ["# sales.orders", "- 种类：表", ...lines].join("\n"), true);

it("同一字段的两种用途各回到原来一行。表头、换行和转义竖线不挪动行号", () => {
  const values = read("## 字段和取值", "字段 | 含义与取值 | 常用取值", "---|---|---",
    "`paid_at` | 支付时刻 | 成功\\|撤销", "",
    "## 使用场景", "| 关键字段 | 场景 | 常见问法 | 筛选与去重 | 不适用 | 依据 |",
    "|---|---|---|---|---|---|",
    "| paid_at | 当天到账 | 昨天入账几笔？ | 支付单去重 | 申请日 | src:p#L1-L2 |",
    "| paid_at | 核对到账耗时 | 到账慢了多少？ | 排除未到账 | 失败率 | src:p#L3-L4 |");
  const fields = (field: string) => values.filter(v => v.field === field);
  expect(fields("meaning")[0]).toMatchObject({ key: "paid_at", value: "支付时刻", state: "reported" });
  expect(fields("values")[0].value).toBe("成功|撤销");
  expect(fields("question").map(v => v.value)).toEqual(["昨天入账几笔？", "到账慢了多少？"]);
  expect(fields("usage").map(v => v.value)).toEqual(["当天到账", "核对到账耗时"]);
  for (const f of ["usage", "question", "filter", "warning"]) {
    expect(fields(f).map(v => v.evidence)).toEqual(["src:doc#L11-L11", "src:doc#L12-L12"]);
    expect(fields(f).every(v => v.key === "paid_at" && v.state === "reported")).toBe(true);
  }
});

it("保留旧写法作线索，跳过示例、引用、注释和空值。不能把限制或待确认表格当用途", () => {
  const values = read("## 是什么", "用于核对到账。", "## 字段和取值", "这份配置供复核使用。",
    "| 配置 | 含义 |", "|---|---|", "| 项目 | 旧版 |", "", "> quoted: 示例",
    "<!--", "fake: 假字段", "-->", "    ignored: 代码", "~~~", "test: 示例", "~~~", "- `real`：业务编号",
    "## 适用限制", "不能算申请量", "## 待确认", "| 字段 | 用途 |", "|---|---|", "| tentative | 转化 |",
    "## 用途", "待确认", "## 2. 常见问法", "- 这批还有几笔？");
  const all = (field: string) => values.filter(v => v.field === field).map(v => v.value);
  expect(all("about")).toEqual(["用于核对到账。"]);
  expect(all("note")).toEqual(["这份配置供复核使用。", "| 项目 | 旧版 |"]);
  expect(all("column")).toEqual(["real"]);
  expect(all("usage")).toEqual([]);
  expect(all("warning")).toEqual(["不能算申请量"]);
  expect(all("question")).toEqual(["这批还有几笔？"]);
  expect(values.find(v => v.field === "pending")?.state).toBe("conflict");
});

it("表格错列、重名表头、多字段并写、含义冲突时不猜对应关系", () => {
  const values = read("## 字段和取值", "字段 | 含义 | 用途 | 用途", "---|---|---|---",
    "order_id | 原单 | 查退款 | 查支付", "order_id | 申请单 | 备用 | 其他",
    "wrong | 错位 | 另一个", "a、b | 混在一起 | 1 | 2");
  expect(values.filter(v => v.field === "meaning").map(v => v.state)).toEqual(["conflict", "conflict"]);
  expect(values.some(v => v.field === "usage")).toBe(false);
  expect(new Set(values.filter(v => v.field === "column").map(v => v.value))).toEqual(new Set(["order_id"]));
});
