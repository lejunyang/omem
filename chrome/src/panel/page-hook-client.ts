import type { RequestInitiator } from "../shared/network/network";
import { hookRequestKey, PAGE_HOOK_GLOBAL } from "../shared/network/page-hook-protocol";

// 面板这一侧和页面钩子打交道：没授权的站点由这里用 inspectedWindow.eval 注入钩子、读调用栈和是不是 Mock 的。
// Mock 集的内容不经这里下发：没授权的站点上页面钩子没有桥，Mock 集要先授权站点（侧边栏和 DevTools 的 Mock 页里有按钮）。
// 面板补注入只启用观察模式；已授权站点已有的任务钩子不降级，仍等待真实文档握手。

let hookSource: Promise<string> | null = null;

function evalInInspected<T>(expression: string): Promise<T | undefined> {
  return new Promise((resolve) => {
    chrome.devtools.inspectedWindow.eval(expression, (result, exceptionInfo) => {
      resolve(exceptionInfo ? undefined : (result as T));
    });
  });
}

export async function injectPageHook(): Promise<boolean> {
  hookSource ??= fetch(chrome.runtime.getURL("inject/page-hook-observer.js")).then((response) => response.text());
  try {
    const source = await hookSource;
    await evalInInspected(`${source}\n;true`);
    return Boolean(await evalInInspected<boolean>(`Boolean(window[${JSON.stringify(PAGE_HOOK_GLOBAL)}])`));
  } catch {
    return false;
  }
}

export async function readHookInitiator(method: string, url: string): Promise<RequestInitiator | null> {
  const key = JSON.stringify(hookRequestKey(method, url));
  return (await evalInInspected<RequestInitiator | null>(`window[${JSON.stringify(PAGE_HOOK_GLOBAL)}]?.initiator(${key}) ?? null`)) ?? null;
}

export async function readHookMocked(method: string, url: string): Promise<boolean> {
  const key = JSON.stringify(hookRequestKey(method, url));
  return Boolean(await evalInInspected<boolean>(`window[${JSON.stringify(PAGE_HOOK_GLOBAL)}]?.mocked(${key}) ?? false`));
}

/** 被检查页面的站点是否已授权（已授权才会在 document_start 注入，Mock 从第一个请求就生效）。 */
export async function inspectedOriginPattern(): Promise<string | null> {
  const href = await evalInInspected<string>("location.href");
  try {
    const url = new URL(href ?? "");
    return /^https?:$/.test(url.protocol) ? `${url.origin}/*` : null;
  } catch {
    return null;
  }
}
