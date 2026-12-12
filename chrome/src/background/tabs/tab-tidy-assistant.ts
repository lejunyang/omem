import { CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, normalizeConnections, resolveEndpoint } from "../../shared/connections.ts";
import { BRIDGE_IDENTITY_KEY } from "../../shared/bridge/bridge-messages.ts";
import { getStorageItems } from "../../shared/extension-storage.ts";
import { OmemError, omemRequest } from "../../shared/omem-client.ts";
import { tabPlanSchema, tabPlanProblems, type TabPlan, type TabSnapshot } from "../../shared/tabs/tab-tidy.ts";
import { TabTidyError } from "./tab-tidy-library.ts";
import type { BridgeHttp } from "../../shared/bridge/bridge-protocol.ts";
export const TAB_ASK_INTERVAL = 1500;
export const TAB_ASK_TIMEOUT = 120000;
export interface TabPlanResponse { status: "running" | "done" | "failed"; plan?: TabPlan; problems?: string[]; error?: string }
/** 与通道无关，站点名单为空时本人仍可发问；凭据只取当前连接。 */
export async function tabTidyConnection(): Promise<{ request: BridgeHttp; browser?: string; owner: string } | null> {
  const items = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, BRIDGE_IDENTITY_KEY]);
  const all = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
  const selected = items[ACTIVE_CONNECTION_STORAGE_KEY]; const connection = typeof selected === "string" ? all.find(c => c.id === selected) : all[0];
  if (!connection) return null;
  const endpoint = resolveEndpoint(connection, all); if (!endpoint.token.startsWith("om_")) return null;
  const identity = items[BRIDGE_IDENTITY_KEY] as { id?: string } | undefined;
  return { request: (path, init) => omemRequest(endpoint, path, init), ...(identity?.id ? { browser: identity.id } : {}), owner: JSON.stringify([connection.id, endpoint.base, endpoint.token]) };
}
/** 等待可被 UI 取消；timer 和 abort listener 在每次完成后解除。 */
export function tabTidyDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true }); if (signal.aborted) stop();
  });
}
/** 发出的只有遮盖清单，回复再按同一份清单校验；不传内部完整地址表。 */
export async function askTabPlan(snapshot: TabSnapshot, instruction: string | undefined, connection: Awaited<ReturnType<typeof tabTidyConnection>>, signal: AbortSignal,
  wait = tabTidyDelay, now = Date.now): Promise<TabPlan> {
  if (!connection) throw new TabTidyError("not_connected", "请先连接并登录 omem");
  const deadline = now() + TAB_ASK_TIMEOUT;
  const timeout = AbortSignal.timeout(TAB_ASK_TIMEOUT); const combined = AbortSignal.any([signal, timeout]);
  try {
    const { runId } = await connection.request<{ runId: string }>("/api/browser/tabs/plan", { method: "POST", body: { snapshot, ...(instruction ? { instruction } : {}), ...(connection.browser ? { browser: connection.browser } : {}) }, signal: combined });
    if (typeof runId !== "string" || !runId) throw new TabTidyError("failed", "omem 没有返回整理运行");
    while (now() < deadline) {
      await wait(Math.min(TAB_ASK_INTERVAL, deadline - now()), combined); combined.throwIfAborted();
      if (now() >= deadline) break;
      const response = await connection.request<TabPlanResponse>("/api/browser/tabs/plan/" + encodeURIComponent(runId), { signal: combined, timeoutMs: Math.min(10000, deadline - now()) });
      if (response.status === "running") continue;
      if (response.status !== "done") throw new TabTidyError("failed", response.error ?? "助手整理失败");
      const parsed = tabPlanSchema.safeParse(response.plan);
      if (!parsed.success) throw new TabTidyError("invalid_plan", "助手方案的格式不正确");
      const problems = tabPlanProblems(parsed.data, snapshot);
      if (problems.length) throw new TabTidyError("invalid_plan", problems.join("；"));
      combined.throwIfAborted(); return parsed.data;
    }
    throw new TabTidyError("timeout", "整理超过 120 秒，请重试");
  } catch (error) {
    if (signal.aborted) throw new TabTidyError("cancelled", "已取消整理");
    if (timeout.aborted || now() >= deadline) throw new TabTidyError("timeout", "整理超过 120 秒，请重试");
    if (error instanceof OmemError && error.status === 404) throw new TabTidyError("old_version", "这台 omem 还不支持整理标签页，请更新 omem");
    if (error instanceof TabTidyError) throw error;
    throw new TabTidyError("failed", (error as Error).message);
  }
}
