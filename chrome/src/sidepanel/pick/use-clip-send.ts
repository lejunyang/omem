import type { BridgeReply } from "../../shared/bridge/bridge-messages.ts";
import { ref, watch } from "vue";
import type { DemoInfo } from "../../shared/demo";
import { OmemError, type ClipRequest, type ConversationTurn } from "../../shared/omem-client";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";

// 侧边栏里“把一份材料交给 omem”的发送：「选择」页和「诊断」页共用（内容不同，发出去以后怎么显示一样）。
// 三种去向：问 omem（新对话，交给侧边栏的对话窗口）、存为材料（一篇笔记）、
// 演示中记进演示（演示的对话里一条本人的消息，不起一轮）。界面是 SendResult.vue。

export type SendMode = "ask" | "source" | "demo";

export type SendState =
  | { phase: "sending"; mode: SendMode }
  /** keepUnseen：omem 那边的处理插件没有响应，可以不等它，先存成仅私下。 */
  | { phase: "error"; mode: SendMode; message: string; keepUnseen?: () => void }
  | { phase: "done"; mode: "demo"; goal: string; link: string | null }
  | ({ phase: "done"; mode: "ask"; link: string | null } & ConversationTurn)
  | { phase: "done"; mode: "source"; sourceId: string; link: string | null };

/** 调用方按去向组装要发的内容：mode 是 omem 接口的 ask / source，demo 不为空时要用 clipForDemo 记进演示。 */
export type BuildClip = (target: { mode: "ask" | "source"; space: string; demo: DemoInfo | null }) => Promise<Omit<ClipRequest, "space"> & { space?: string }>;

export function useClipSend(omem: OmemContext, demo: DemoContext) {
  const state = ref<SendState | null>(null);
  let sequence = 0;
  // 取快照或上传期间可能切连接，不能把上一个账号的草稿、回包或链接给新账号。
  watch(omem.account, clear, { flush: "sync" });

  /** 发一次。组装（截图、快照）失败和发送失败一样显示在结果条里。 */
  async function send(mode: SendMode, build: BuildClip, unseen = false): Promise<void> {
    const ticket = ++sequence;
    // 演示中：发到演示的对话里，只记下、不起一轮；发出去的那一刻演示若已在别处结束，就按普通的问答发。
    const inDemo = mode === "demo" ? demo.current.value : null;
    state.value = { phase: "sending", mode };
    let built: Awaited<ReturnType<BuildClip>> | null = null;
    try {
      const clip = built = await build({ mode: mode === "source" ? "source" : "ask", space: omem.space.value, demo: inDemo });
      if (ticket !== sequence) return;
      if (mode === "ask") {
        const window = await chrome.windows.getCurrent();
        const context = await chrome.runtime.sendMessage({ type: "omem-bridge:context", windowId: window.id }) as BridgeReply;
        if (context.ok && context.browser) clip.browser = context.browser;
      }
      // 页面地址属于发送上下文；遮盖凭据时保留用户主动选择的正文和截图。
      if (clip.pageUrl) clip.pageUrl = redactUrl(clip.pageUrl);
      if (clip.browser) clip.browser = { ...clip.browser, url: redactUrl(clip.browser.url) };
      if (ticket !== sequence) return;
      const result = await omem.send(unseen ? { ...clip, unseen } : clip);
      if (ticket !== sequence) return;
      if (result.mode === "note") {
        state.value = { phase: "done", mode: "demo", goal: inDemo?.goal ?? "", link: omem.webUrl(`/ask/${result.conversationId}`) };
        void demo.refresh();
        return;
      }
      if (result.mode === "source") {
        state.value = { phase: "done", mode: "source", sourceId: result.sourceId, link: omem.webUrl(`/sources/${result.sourceId}`) };
        return;
      }
      state.value = { phase: "done", mode: "ask", conversationId: result.conversationId, messageId: result.messageId,
        runId: result.runId, link: omem.webUrl(`/ask/${result.conversationId}`) };
    } catch (error) {
      if (ticket !== sequence) return;
      const same = built, held = !unseen && same && error instanceof OmemError && error.status === 503;
      state.value = { phase: "error", mode, message: (error as Error).message, ...(held ? { keepUnseen: () => void send(mode, async () => same, true) } : {}) };
    }
  }

  function clear(): void {
    sequence++;
    state.value = null;
  }

  return { state, send, clear };
}
