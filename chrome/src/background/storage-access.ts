// chrome.storage.local 里放着 omem 的 om_ 令牌（omem.connections）。local 默认对内容脚本开放：网页本身读不到，
// 但网页一旦借浏览器漏洞拿下渲染进程，就能顺着同一进程里的内容脚本读到整个 local，令牌也在里面。
// 后台每次启动都把 local 设成只对扩展自己的页面开放（后台、侧边栏、popup、管理页、DevTools 面板、offscreen），
// 内容脚本要的设置一律经消息问后台（诊断 console 开关、录制浮层开关、CDP 开关的变化）。
//
// 边界：
// - local 的 setAccessLevel 从 Chrome 140 起才有（之前只有 session 有）。manifest 的最低版本是 125，
//   老版本上没有这个方法或调用失败时照常运行，只是维持 Chrome 的默认（内容脚本可读），不能让后台启动因此中断。
// - 设置是否跨浏览器重启保留，Chrome 文档没写；每次 service worker 启动都在顶层同步发起，不依赖 onInstalled。
//   浏览器刚启动、后台还没醒时，已注册的内容脚本可能先跑；它们已经不读 storage，这段时间里没有功能依赖它。

type AccessLevelArea = { setAccessLevel?: (options: { accessLevel: string }) => Promise<void> | void };

/** 把一个 storage 区域限制为只给扩展自己的上下文读写。返回是否设成功；不支持或失败都不抛。 */
export async function restrictToTrustedContexts(area: unknown = chrome.storage?.local): Promise<boolean> {
  const target = area as AccessLevelArea | undefined;
  if (typeof target?.setAccessLevel !== "function") return false;
  try {
    // AccessLevel 枚举在老的类型定义里可能没有，直接用字符串值（和枚举值相同）。
    await target.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    return true;
  } catch (error) {
    console.warn("omem: 没能把 storage.local 限制为只给扩展页面读，内容脚本仍可读。", error);
    return false;
  }
}
