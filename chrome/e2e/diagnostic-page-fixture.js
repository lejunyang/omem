// 侧边栏「诊断」页的测试页（e2e 和 scripts/shots.mjs 共用，演示数据是虚构的示例商城 · 退款改造）：
// 点「批量通过」以后：同一处异常抛三次（出错行在这个文件里，扩展能读到前后几行）、一条 console.warn、
// 两个失败的请求（由测试用 page.route 回 500 / 403）、一张没加载出来的图（404）。
function calcTotal(order) {
  const items = order.items ?? [];
  return items.reduce((sum, it) =>
    sum + it.refund.refundAmount, 0);
}

function openRefundDrawer() {
  return calcTotal({ items: [{ id: "r-1" }] });
}

document.querySelector("#trigger").onclick = () => {
  void fetch("./api/refunds/batch-approve", { method: "POST", body: "{}" });
  void fetch("./api/merchants/m-20931/settlement-accounts/primary/verification-status?include=history&from=2026-10-01");
  const image = document.createElement("img");
  image.src = "./static/img/merchant-logo-m-20931.png";
  image.alt = "";
  document.querySelector("#images").append(image);
  console.warn("[表格] dataSource 里每一行都要有唯一的 key，或者给 Table 设置 rowKey");
  for (const delay of [0, 40, 80]) setTimeout(openRefundDrawer, delay);
};
