import { currentMockConnection } from "../../shared/mock/mock-connection.ts";
import { MOCK_LIBRARY, type MockLibraryCommand } from "../../shared/mock/mock-messages.ts";

// 管理页「Mock 集」的后台：不跟着哪个标签页，列出本人能读的全部集（omem 上的和这台浏览器的本地集），
// 导入成本地集、把本地集存到 omem、删除、读详情给导出用。写入走和标签页同一份 MockSync（同一把锁、同一份缓存），
// 写完让各标签页重读（invalidate），侧边栏和 DevTools 里看到的列表跟着变。
// 只接扩展自己的页面发来的消息：网页和内容脚本不能经这里读写集。

export function installMockLibrary(deps: { invalidate: () => void }) {
  async function run(m: MockLibraryCommand) {
    const connection = await currentMockConnection();
    const { sync } = connection;
    switch (m.op) {
      case "list": return { ...(await sync.listAll()), server: connection.server };
      case "get": return sync.get(m.id);
      case "create": { const saved = await sync.create(m.space, m.data); deps.invalidate(); return saved; }
      case "publish": { const saved = await sync.publishLocal(m.id, m.space); deps.invalidate(); return saved; }
      case "delete": { await sync.remove(m.id, m.baseRevision); deps.invalidate(); return undefined; }
    }
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== MOCK_LIBRARY || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
    void run(message as MockLibraryCommand)
      .then(value => reply({ ok: true, value }))
      .catch(error => reply({ ok: false, error: String(error?.message ?? error), status: error?.status }));
    return true;
  });
}
