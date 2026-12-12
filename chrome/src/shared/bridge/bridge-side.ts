import { BRIDGE_PORT, type BridgeState } from "./bridge-messages.ts";

/** 「操作」页挂载时调用，卸载时清理；20 秒 ping 让 worker 的 poll 不随空闲回收。 */
export function connectBridgeSide(windowId: number, changed: (state: BridgeState) => void): () => void {
  let port: chrome.runtime.Port | undefined;
  let closed = false;
  function connect() {
    if (closed) return;
    port = chrome.runtime.connect({ name: BRIDGE_PORT });
    port.onDisconnect.addListener(() => { port = undefined; });
    port.postMessage({ type: "omem-bridge:watch", windowId });
  }
  const listener = (message: { type?: string; state?: BridgeState }) => {
    if (message.type === "omem-bridge:changed" && message.state) changed(message.state);
  };
  chrome.runtime.onMessage.addListener(listener);
  connect();
  const interval = setInterval(() => {
    if (!port) connect();
    else port.postMessage({ type: "omem-bridge:watch", windowId });
  }, 20_000);
  return () => { closed = true; clearInterval(interval); port?.disconnect(); chrome.runtime.onMessage.removeListener(listener); };
}
