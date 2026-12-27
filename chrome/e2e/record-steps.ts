import type { Page } from "playwright";

/** 长录制测试和截图共用。批量补足虚构步骤，不为等截图配额点一千次。开始、标记、停止和上传仍走扩展。 */
export async function fillRecording(ext: Page, tabId: number, total: number) {
  await ext.evaluate(({ tabId, total }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("omem-record");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("steps", "readwrite");
      const steps = tx.objectStore("steps");
      const count = steps.count();
      count.onsuccess = () => {
        const at = Date.now();
        for (let n = count.result + 1; n <= total; n++) {
          steps.put({ id: `example-${String(n).padStart(6, "0")}`, at, tabId, kind: "action",
            action: { kind: "click", label: `查看订单 ${n}`, url: "https://shop.example.test/orders", title: "订单列表" } });
        }
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), { tabId, total });
}
