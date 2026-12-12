import type { ResolvedEndpoint } from "../connections";
import { OmemError } from "../omem-client";

export type MockEvent =
  | { type: "changed"; entity: "mock-set" | "space"; id: string; spaceId?: string }
  | { type: "changed"; entity: "mock-proposal"; id: string; spaceId: string; proposalId: string; runId: string | null; conversationId?: string | null }
  /** 观察任务的处理结果写好了（id 是任务 id）：不归 Mock 管，同一条订阅顺带转给「观察」的后台去对账 */
  | { type: "changed"; entity: "browser-watch"; id: string; spaceId?: string; eventId?: string }
  | { type: "run"; runId: string; status: string }
  | { type: "run-event"; runId: string; seq: number; event: { type: string; data: unknown; at: string } }
  | { type: "conversation"; conversationId: string };

/**
 * 扩展页面里唯一的一条 omem 事件订阅（SSE）：Mock 的集、提议、对话，加上「观察」的处理结果（browser-watch）。
 * 不为观察另开一条：两边都是“侧边栏开着时要及时”，侧边栏关着时观察靠下一次对账读回结果。
 * fetch 可以携带 Bearer。建立后再发 assist，避免漏掉预留集 id 的第一次提议。
 * signal 由界面/后台在切换连接或关闭时中止；done 报告中断，供调用方重新订阅并刷新。
 */
export async function subscribeMockEvents(endpoint: ResolvedEndpoint, onEvent: (event: MockEvent) => void, signal: AbortSignal) {
  if (!endpoint.token) throw new OmemError("请先登录 omem", 401);
  const response = await fetch(endpoint.base + "/api/events", {
    headers: { authorization: "Bearer " + endpoint.token, accept: "text/event-stream", "x-omem-client": "chrome-extension" },
    credentials: "omit", signal
  });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new OmemError("无法订阅 omem 事件", response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  async function listen() {
    let buffer = "";
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        // 一个分块可能只含半个 UTF-8 字符或半个事件，也可能含多帧。
        let boundary: RegExpExecArray | null;
        while (!signal.aborted && (boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.type === "changed" ? ["mock-set", "mock-proposal", "space", "browser-watch"].includes(event.entity)
            : ["conversation", "run", "run-event"].includes(event.type)) onEvent(event);
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return { done: listen() };
}
