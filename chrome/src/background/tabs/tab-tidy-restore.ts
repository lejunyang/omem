import type { StoredTab } from "../../shared/tabs/tab-tidy.ts";

/** 地址与标题共用五秒期限。临时标题的显示格式因编码和域名而异，只认加载完成或保存的标题。 */
async function waitBeforeDiscard(id: number, stored: StoredTab): Promise<{ title: string } | undefined> {
  const deadline = Date.now() + 5000;
  while (true) {
    const tab = await chrome.tabs.get(id);
    // 用户可能在等流式标题时点开新页；这一页随即退出后台休眠，保持正常加载。
    if (tab.active) return;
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
  // 等待结束到调用之间仍可能激活；重读紧贴休眠入口，不休眠当前页。
  if ((await chrome.tabs.get(id)).active) return { id };
  try {
    const discarded = await chrome.tabs.discard(id);
    return { id: discarded?.id ?? id, title: ready.title };
  } catch {
    // Chrome 也可能拒绝休眠；原页继续加载，后续创建和分组仍使用这个编号。
    return { id };
  }
}
