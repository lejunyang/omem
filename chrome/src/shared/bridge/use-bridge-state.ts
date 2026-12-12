import { onBeforeUnmount, onMounted, ref } from "vue";
import { BRIDGE_CHANGED, type BridgeMessage, type BridgeReply, type BridgeState } from "./bridge-messages";
import { connectBridgeSide } from "./bridge-side";

// 助手浏览器通道的状态（后台 background/bridge/bridge-service.ts），给界面读：侧边栏的壳和「操作」页、popup、管理页。
// 先问一次 omem-bridge:state，之后收后台广播的 omem-bridge:changed（同一份 state）。
// 侧边栏另外用 connectBridgeSide 连着后台：后台靠这条长连接知道“侧边栏开着”（在场的第三条依据），
// 并且 20 秒一次的心跳让 worker 不被回收；popup 和管理页不连（它们开着不算侧边栏开着）。

export interface BridgeStateOptions {
  /** 侧边栏所在的窗口：给了就连长连接（只有侧边栏给） */
  sideWindow?: () => Promise<number | undefined>;
}

/** 发一条通道命令；后台回 ok:false 时抛出它的话。 */
export async function bridgeCommand(message: BridgeMessage): Promise<BridgeReply & { ok: true }> {
  const reply = (await chrome.runtime.sendMessage(message)) as BridgeReply | undefined;
  if (!reply) throw new Error("扩展后台没有回应，稍后再试");
  if (!reply.ok) throw new Error(reply.error);
  return reply;
}

export function useBridgeState(options: BridgeStateOptions = {}) {
  const state = ref<BridgeState | null>(null);
  const loaded = ref(false);
  const error = ref("");
  let disconnect: (() => void) | undefined;
  let closed = false;

  const onMessage = (message: { type?: string; state?: BridgeState }) => {
    if (message?.type === BRIDGE_CHANGED && message.state) state.value = message.state;
  };

  /** 重新问一次（命令做完、长连接刚连上时）。后台还没起来时不报错，等广播。 */
  async function refresh(): Promise<void> {
    try {
      const reply = await bridgeCommand({ type: "omem-bridge:state" });
      if (reply.state) state.value = reply.state;
      error.value = "";
    } catch (failure) {
      error.value = (failure as Error).message;
    } finally {
      loaded.value = true;
    }
  }

  /** 发命令并用回复里的 state 更新（暂停、继续、停下、批准、改名都回带最新的 state）。 */
  async function run(message: BridgeMessage): Promise<void> {
    const reply = await bridgeCommand(message);
    if (reply.state) state.value = reply.state;
  }

  onMounted(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    await refresh();
    const windowId = await options.sideWindow?.();
    if (closed || typeof windowId !== "number") return;
    // 长连接里只收广播，命令仍走 sendMessage（bridge-side.ts）
    disconnect = connectBridgeSide(windowId, (next) => (state.value = next));
  });
  onBeforeUnmount(() => {
    closed = true;
    chrome.runtime.onMessage.removeListener(onMessage);
    disconnect?.();
  });

  return { state, loaded, error, refresh, run };
}

export type BridgeContext = ReturnType<typeof useBridgeState>;
