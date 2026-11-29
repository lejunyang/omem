import { getStorageItems, setStorageItems, type StorageAreaLike, type RuntimeLike } from "../shared/extension-storage.ts";
import { BRIDGE_SESSION_KEY, type BridgeJournalEntry, type BridgeRecord } from "../shared/bridge-messages.ts";
import { bridgeJournal, bridgeRecords } from "../shared/bridge-state.ts";

/** session 写入串行，防止任务结果和判定记录互相覆盖；不在 storage 保存请求正文和令牌。 */
export function createBridgeJournal(area: StorageAreaLike, runtime: RuntimeLike) {
  let entries: BridgeJournalEntry[] = [];
  let recent: BridgeRecord[] = [];
  let writes = Promise.resolve();
  const ready = getStorageItems(area, [BRIDGE_SESSION_KEY], runtime).then(items => {
    const saved = items[BRIDGE_SESSION_KEY] as { entries?: unknown; recent?: unknown } | undefined;
    entries = bridgeJournal(saved?.entries); recent = bridgeRecords(saved?.recent);
    for (const entry of entries) if (entry.delivery === "running") {
      entry.delivery = "outbox";
      entry.result = { ok: false, error: "扩展后台已重启，已停止任务；请重新确认页面后再操作", result: { steps: entry.state.results } };
      entry.state.phase = "failed";
    }
  });
  async function save() {
    await ready;
    // 已完成的留最近 50 项；仍在执行或待交的不能为了截历史而丢失。
    const terminal = entries.filter(e => e.delivery === "sent").slice(-50);
    entries = [...terminal, ...entries.filter(e => e.delivery !== "sent")];
    const snapshot = structuredClone({ entries, recent });
    writes = writes.catch(() => undefined).then(() => setStorageItems(area, { [BRIDGE_SESSION_KEY]: snapshot }, runtime));
    return writes;
  }
  return {
    ready, save, entries: () => entries, recent: () => recent,
    async add(entry: BridgeJournalEntry) { await ready; entries.push(entry); await save(); },
    async record(record: BridgeRecord) { await ready; recent = [...recent, record].slice(-50); await save(); }
  };
}
