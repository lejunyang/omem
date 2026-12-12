import { createCapsuleOverlay, renderCapsule, type CapsuleView } from "../inject/actuator/agent-capsule-view";
import { createOverlay, highlightElement, markRegion } from "../inject/overlay/overlay-kit";

// 浮层演示页的脚本（只在开发和截图时用）：?bg=dark 换深色网站；?agent=1 用 overlay-kit 的两个现成画法
// 演示还没做界面的两种浮层（设计稿 overlay-agent）：助手正在点的元素（蓝框外发光 + 一句话），观察的那一块（虚线框 + 小胶囊）。
// 这里是网页自己的脚本（不是扩展的内容脚本），只为看样子；按钮点了只在页面上写一行，不连扩展。

const query = new URLSearchParams(location.search);
if (query.get("bg") === "dark") document.documentElement.classList.add("dark");

if (query.get("agent") === "1") {
  const overlay = createOverlay({ name: "omem-agent-demo" });
  highlightElement(overlay, document.getElementById("bulk")!, "助手正在点这里：批量通过（4 条）", {
    icon: "hand",
    action: { label: "暂停", onClick: () => (document.title = "暂停了") }
  });
  markRegion(overlay, document.getElementById("stat-total")!, "观察 · 超过五万提醒 · 每 30 分钟", { icon: "watch" });
  // 页面顶部的胶囊（inject/actuator/agent-capsule-view.ts，扩展里由后台按任务状态画）：?capsule=pending / login / paused 看等你的样子
  const phase = (query.get("capsule") ?? "running") as CapsuleView["phase"];
  const capsule = createCapsuleOverlay();
  const draw = (view: CapsuleView) => renderCapsule(capsule, view, (action) => {
    document.title = `点了 ${action}`;
    draw({ ...view, phase: action === "pause" ? "paused" : "running" });
  });
  draw({ phase, step: { current: 4, total: 7 }, ...(phase === "login" ? { reason: "页面上有密码框" } : {}) });
}
