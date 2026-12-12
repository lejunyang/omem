import type { planUserStateStorage, UserStateStorageSnapshot } from "../../shared/user-state/user-state-storage-plan.ts";

export type UserStateStorageRequest =
  | { type: "capture" }
  | { type: "observe"; profileId: string }
  | { type: "apply"; profileId: string; plan: ReturnType<typeof planUserStateStorage> };

/** 在隔离 world 执行。Chrome 会序列化这个函数，因此运行时依赖要留在函数内。 */
export function accessUserStateStorage(request: UserStateStorageRequest, origin: string): UserStateStorageSnapshot | null {
  if (location.origin !== origin) throw new Error("标签页已经离开匹配的来源");

  function read(storage: Storage): Record<string, string> {
    if (storage.length > 4096) throw new Error("Web Storage 的键超过 4096 个");
    const entries: [string, string][] = [];
    let size = 0;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)!;
      const value = storage.getItem(key)!;
      size += key.length + value.length;
      if (size > 5 * 1024 * 1024) throw new Error("Web Storage 快照过大");
      entries.push([key, value]);
    }
    return Object.fromEntries(entries);
  }

  if (request.type === "capture") {
    return { localStorage: read(localStorage), sessionStorage: read(sessionStorage) };
  }

  if (request.type === "apply") {
    const { clear, localStorage: local, sessionStorage: session } = request.plan;
    for (const [area, storage, values] of [["localStorage", localStorage, local], ["sessionStorage", sessionStorage, session]] as const) {
      if (clear) {
        if (request.plan.clearKeys) for (const key of request.plan.clearKeys[area]) storage.removeItem(key);
        else storage.clear();
      }
      for (const [key, value] of Object.entries(values)) storage.setItem(key, value);
    }
  }

  const state = window as Window & { __omemUserStateBridge?: { profileId: string } };
  if (state.__omemUserStateBridge) {
    state.__omemUserStateBridge.profileId = request.profileId;
    return null;
  }

  const bridge = { profileId: request.profileId };
  state.__omemUserStateBridge = bridge;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || event.origin !== location.origin || data?.type !== "omem-user-state:storage-change") return;
    const { area, action, key } = data;
    if (area !== "localStorage" && area !== "sessionStorage") return;
    if (action !== "clear" && action !== "removeItem" && action !== "setItem") return;
    if (action !== "clear" && (typeof key !== "string" || key.length > 65536)) return;
    // MAIN 消息只作变更线索。只转发固定字段，值从隔离 world 的原生 API 读回。
    const storage = area === "localStorage" ? localStorage : sessionStorage;
    if (action === "clear") {
      // 清空后站点可能在同一轮脚本立即写入新值。读取快照才能同时保留新值和删除旧键。
      let snapshot: Record<string, string>;
      try { snapshot = read(storage); } catch { return; }
      void chrome.runtime.sendMessage({
        type: "omem-user-state:storage-changed", profileId: bridge.profileId, area, action: "snapshot", snapshot
      }).catch(() => undefined);
      return;
    }
    const value = storage.getItem(key);
    if (value !== null && value.length > 5 * 1024 * 1024) return;
    void chrome.runtime.sendMessage({
      type: "omem-user-state:storage-changed",
      profileId: bridge.profileId,
      area,
      action: value === null ? "removeItem" : "setItem",
      key,
      value
    }).catch(() => undefined);
  });
  return null;
}
