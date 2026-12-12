import { loadAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { checkHostPattern } from "../../shared/host-patterns.ts";

// 任务级的临时站点：本人在「名单外的站点」提问上点“只这一次”时，只对这个任务放行那个主机。
// 边界：
// - 只在内存里，任务结束（成功、失败、取消）就清掉；service worker 被回收时任务本身也已中断，不需要持久化。
// - 只扩大“名单”这一道闸（执行器、DNR、页面钩子认的站点），写请求照样问 omem 判定，不因“这次允许”跳过审批。
// - 只有后台的 omem-bridge:site 处理（只认扩展页面发来的消息）能调 grant；页面和内容脚本碰不到这里。
const grants = new Map<string, Set<string>>();

/** 名单外站点提问里用的主机模式：带端口时保留端口，和管理页的写法一致。 */
export function sitePatternFor(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  const check = checkHostPattern(parsed.host);
  return check.ok ? check.pattern : undefined;
}

export function grantTaskSite(taskId: string, pattern: string) {
  const set = grants.get(taskId) ?? new Set<string>();
  set.add(pattern); grants.set(taskId, set);
}

export function dropTaskSites(taskId: string) { grants.delete(taskId); }

export function taskSiteGrants(taskId: string | undefined): string[] {
  return taskId ? [...grants.get(taskId) ?? []] : [];
}

/** 这个任务实际认的站点：管理页的名单加上本人对这个任务临时允许的。没有任务时就是名单本身。 */
export async function loadTaskSites(taskId?: string): Promise<string[]> {
  const base = await loadAssistantSites(chrome.storage.local);
  const extra = taskSiteGrants(taskId);
  return extra.length ? [...new Set([...base, ...extra])] : base;
}
