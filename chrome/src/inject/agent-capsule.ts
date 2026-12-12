import { createCapsuleOverlay, renderCapsule, type CapsuleView } from "./actuator/agent-capsule-view";

// 助手正在操作的标签页上的顶部胶囊（内容脚本，后台 background/actuator/agent-capsule-service.ts 注入并调 __omemAgentCapsule.set）。
// 同一页注入多次只建一次；任务结束后台调 set(null) 撤掉。点「暂停」「继续」「停下」发 omem-act:capsule，
// 后台核对发消息的标签页就是这个任务的标签页再转给通道（只能暂停、继续、停下，不能批准写请求）。

const target = globalThis as typeof globalThis & { __omemAgentCapsule?: { set(view: (CapsuleView & { taskId: string }) | null): void } };
if (!target.__omemAgentCapsule) {
  const overlay = createCapsuleOverlay();
  target.__omemAgentCapsule = {
    set(view) {
      renderCapsule(overlay, view, (action) => {
        if (!view) return;
        // 打开侧边栏走通用的 omem-side:open（本人刚点过，有用户手势）；暂停、继续、停下仍由后台核对标签页后转给通道。
        if (action === "open-side") void chrome.runtime.sendMessage({ type: "omem-side:open", view: "act" }).catch(() => undefined);
        else void chrome.runtime.sendMessage({ type: "omem-act:capsule", taskId: view.taskId, action }).catch(() => undefined);
      });
    }
  };
}
