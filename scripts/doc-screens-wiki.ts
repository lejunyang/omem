import type { Page } from "playwright";
import type { Branches, Planning } from "../web/src/modules/wiki/lib/planning.ts";

/** 只在示例商城的文档截图中提供一份虚构的已完成规划，不启动调查和写作。 */
export const planningDemoPath = "/wiki/shop/refund/amount?planning=demo";
export async function demoWikiPlanning(p: Page) {
  const branches: Branches = {
    sourceSpace: "shop", total: 86, opened: 58, unread: 23, changed: 5, cited: 19,
    branches: [
      { under: "a01234567890", title: "售后中心", total: 60, opened: 48, unread: 10, changed: 2, cited: 15,
        hasChildren: false, samples: ["部分发货退款规则", "原路退款到账时间"] },
      { under: "b01234567890", title: "财务对账", total: 26, opened: 10, unread: 13, changed: 3, cited: 4,
        hasChildren: false, samples: ["支付渠道差异", "跨月退款核对"] },
    ],
  };
  const preview: Planning = {
    spaces: [{ id: "orders", name: "订单中心", description: "订单状态、发货与签收", relation: "child" }],
    plan: { id: "demo", status: "done", createdAt: "2026-11-17T07:20:00Z", focus: "按用户申请、客服处理和财务对账梳理退款流程。", revision: "demo", canWrite: true,
      pages: [
        { title: "退款申请流程", slug: "refund/apply", kind: "guide", sectionName: "退款规则", question: "哪些订单可以退款？已发货和未发货的商品分别怎么申请？",
          outline: "从一笔部分发货的订单讲起，列出申请条件、需要的凭证和处理时限。", existing: false, scheduled: false },
        { title: "退款金额怎么算", slug: "refund/amount", kind: "concept", sectionName: "退款规则", question: "满减和运费分别退多少？最后一件商品如何处理分摊尾差？",
          outline: "保留现有的优惠分摊规则，补上运费退回的例子。", existing: true, scheduled: false,
          references: [{ id: "refund-demo", path: "文档/部分发货退款规则.md", from: 12, to: 15 }] },
        { title: "退款成功但没有到账", slug: "refund/cases/payment-delay", kind: "case", sectionName: "案例", question: "如何区分银行处理中的退款和渠道退回的失败单？",
          outline: "先核对退款流水，再按银行回执和渠道状态排查。", existing: false, scheduled: false },
      ],
      domains: [
        { name: "售后退款", aliases: ["原路退款"], scope: "从申请到银行到账，含优惠分摊和异常处理。", branches: ["a01234567890"], branchTitles: ["售后中心"], status: "sampled", next: "核对渠道退款失败后的重试流程。" },
        { name: "财务对账", aliases: ["账单核对"], scope: "按到账日核对支付渠道账单，单列跨月差异。", branches: ["b01234567890"], branchTitles: ["财务对账"], status: "deferred", next: "补查跨月退款和手续费调整的依据。" },
        { name: "发货与签收", aliases: [], scope: "发货后包裹和订单的状态变化。", owner: "orders", branches: [], branchTitles: [], status: "excluded", next: "订单中心已有完整说明，退款页只引用相关规则。" },
      ],
      reuse: [{ topic: "发货状态", page: "orders:shipping/states", reason: "发货与签收的状态由订单中心维护。" }],
      skipped: [{ topic: "跨月对账", to: "new-section", reason: "现有栏目没有覆盖财务对账，先核对账单再决定写法。" }],
    },
  };
  await p.route("**/api/wiki/shop/planning?run=demo", route => route.fulfill({ json: preview }));
  await p.route("**/api/wiki/shop/planning/branches", route => route.fulfill({ json: branches }));
}
