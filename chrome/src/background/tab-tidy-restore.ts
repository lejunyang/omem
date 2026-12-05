import type { StoredTab } from "../shared/tab-tidy.ts";

/** 地址与标题共用五秒期限。临时标题的显示格式因编码和域名而异，只认加载完成或保存的标题。 */
async function waitBeforeDiscard(id: number, stored: StoredTab): Promise<{ title: string } | undefined> {
  const deadline = Date.now() + 5000;
  while (true) {
    const tab = await chrome.tabs.get(id);
    if (tab.url && (tab.status === "complete" || tab.title === stored.title)) return { title: tab.title ?? stored.title };
    const remaining = deadline - Date.now();
    // 期限到后只休眠已提交地址的页，标题用保存的元数据保底，不改变 Chrome 标签栏标题。
    if (remaining <= 0) return tab.url ? { title: stored.title } : undefined;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  }
}

/** 创建与窗口、分组归恢复入口管理，这里只准备和休眠一张后台页，交回最终编号及记录标题。 */
export async function discardRestoredTab(id: number, stored: StoredTab): Promise<{ id: number; title?: string }> {
  const ready = await waitBeforeDiscard(id, stored);
  if (!ready) return { id };
  const discarded = await chrome.tabs.discard(id);
  return { id: discarded?.id ?? id, title: ready.title };
}
