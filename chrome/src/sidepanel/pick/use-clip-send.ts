import type { BridgeReply } from "../../shared/bridge/bridge-messages.ts";
import { onBeforeUnmount, ref } from "vue";
import type { DemoInfo } from "../../shared/demo";
import type { ClipRequest } from "../../shared/omem-client";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { redactUrl } from "../../shared/recording/recording.ts";

// 侧边栏里“把一份材料交给 omem”的发送：「选择」页和「诊断」页共用（内容不同，发出去以后怎么显示一样）。
// 三种去向：问 omem（新对话，发出后每 3 秒看一次助手回答，最多等 5 分钟）、存为材料（一篇笔记）、
// 演示中记进演示（演示的对话里一条本人的消息，不起一轮）。界面是 SendResult.vue。

export type SendMode = "ask" | "source" | "demo";

export type SendState =
  | { phase: "sending"; mode: SendMode }
  | { phase: "error"; mode: SendMode; message: string }
  | { phase: "done"; mode: "demo"; goal: string; link: string | null }
  | { phase: "done"; mode: "ask"; conversationId: string; link: string | null; reply: string | null; waiting: boolean }
  | { phase: "done"; mode: "source"; sourceId: string; link: string | null };

/** 调用方按去向组装要发的内容：mode 是 omem 接口的 ask / source，demo 不为空时要用 clipForDemo 记进演示。 */
export type BuildClip = (target: { mode: "ask" | "source"; space: string; demo: DemoInfo | null }) => Promise<Omit<ClipRequest, "space"> & { space?: string }>;

export function useClipSend(omem: OmemContext, demo: DemoContext) {
  const state = ref<SendState | null>(null);
  let pollTimer = 0;
  onBeforeUnmount(() => clearTimeout(pollTimer));

  /** 发一次。组装（截图、快照）失败和发送失败一样显示在结果条里。 */
  async function send(mode: SendMode, build: BuildClip): Promise<void> {
    clearTimeout(pollTimer);
    // 演示中：发到演示的对话里，只记下、不起一轮；发出去的那一刻演示若已在别处结束，就按普通的问答发。
    const inDemo = mode === "demo" ? demo.current.value : null;
    state.value = { phase: "sending", mode };
    try {
      const clip = await build({ mode: mode === "source" ? "source" : "ask", space: omem.space.value, demo: inDemo });
      if (mode === "ask") {
        const window = await chrome.windows.getCurrent();
        const context = await chrome.runtime.sendMessage({ type: "omem-bridge:context", windowId: window.id }) as BridgeReply;
        if (context.ok && context.browser) clip.browser = context.browser;
      }
      // 页面地址属于发送上下文；遮盖凭据时保留用户主动选择的正文和截图。
      if (clip.pageUrl) clip.pageUrl = redactUrl(clip.pageUrl);
      if (clip.browser) clip.browser = { ...clip.browser, url: redactUrl(clip.browser.url) };
      const result = await omem.send(clip);
      if (result.mode === "note") {
        state.value = { phase: "done", mode: "demo", goal: inDemo?.goal ?? "", link: omem.webUrl(`/ask/${result.conversationId}`) };
        void demo.refresh();
        return;
      }
      if (result.mode === "source") {
        state.value = { phase: "done", mode: "source", sourceId: result.sourceId, link: omem.webUrl(`/sources/${result.sourceId}`) };
        return;
      }
      state.value = { phase: "done", mode: "ask", conversationId: result.conversationId, link: omem.webUrl(`/ask/${result.conversationId}`), reply: null, waiting: true };
      pollReply(result.conversationId, Date.now() + 5 * 60_000);
    } catch (error) {
      state.value = { phase: "error", mode, message: (error as Error).message };
    }
  }

  /** 每 3 秒看一次对话里有没有助手的回答，最多等 5 分钟；之后去 omem 里看。 */
  function pollReply(conversationId: string, deadline: number): void {
    pollTimer = window.setTimeout(async () => {
      const current = state.value;
      if (current?.phase !== "done" || current.mode !== "ask" || current.conversationId !== conversationId) return;
      const messages = await omem.conversation(conversationId).catch(() => []);
      const reply = [...messages].reverse().find((message) => message.role === "assistant");
      if (reply) {
        state.value = { ...current, reply: reply.text, waiting: false };
        return;
      }
      if (Date.now() > deadline) {
        state.value = { ...current, waiting: false };
        return;
      }
      pollReply(conversationId, deadline);
    }, 3000);
  }

  function clear(): void {
    clearTimeout(pollTimer);
    state.value = null;
  }

  return { state, send, clear };
}
