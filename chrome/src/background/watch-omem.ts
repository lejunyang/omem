import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, normalizeConnections, resolveEndpoint } from "../shared/connections.ts";
import { getStorageItems } from "../shared/extension-storage.ts";
import { omemRequest } from "../shared/omem-client.ts";
import { isWatchCheckState, normalizeWatchTask, type StoredWatchTask, type WatchChange, type WatchCheck, type WatchPatch, type WatchTask } from "../shared/watch-task.ts";

const WATCH_PATH = "/api/browser/watches";
const WATCH_OMEM_TIMEOUT = 7000;
type Registration = Pick<WatchTask, "id" | "url" | "label" | "locator" | "condition" | "intervalMinutes" | "whenClosed" | "baselineText" | "space">;
type RemoteWatch = Pick<StoredWatchTask, "id" | "paused" | "lastCheckedAt" | "lastChangedAt" | "space" |
  "label" | "condition" | "intervalMinutes" | "whenClosed"> & { ruleId: string; state: WatchCheck["state"] | "rule_stopped" };

export interface WatchApi {
  list(): Promise<RemoteWatch[]>;
  register(task: Registration): Promise<{ id: string; ruleId: string }>;
  update(id: string, patch: WatchPatch): Promise<void>;
  remove(id: string): Promise<void>;
  checked(id: string, check: WatchCheck): Promise<void>;
  changed(id: string, change: WatchChange): Promise<void>;
}

export interface WatchConnection {
  owner?: string;
  space?: string;
  api?: WatchApi;
}

/** 后端登记的 id 上限 32 字符；直接用 UUID 的十六进制部分，保留随机位。 */
export function newWatchId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function fromIso(raw: unknown): number | undefined {
  const at = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** 只在这里翻译 HTTP 约定，后台队列和界面协议只看扩展模型。 */
export function watchApi(endpoint: { base: string; token: string }): WatchApi {
  const path = (id: string) => `${WATCH_PATH}/${encodeURIComponent(id)}`;
  const request = <T>(url: string, options: Parameters<typeof omemRequest>[2] = {}) =>
    omemRequest<T>(endpoint, url, { ...options, timeoutMs: WATCH_OMEM_TIMEOUT });
  return {
    async list() {
      const result = await request<unknown>(WATCH_PATH);
      const rows = (result as { watches?: unknown } | null)?.watches;
      if (!Array.isArray(rows)) throw new Error("omem 返回的盯住列表格式不对");
      // 对账会根据缺席项判断删除。格式错误时保留本地任务，不能把坏行当成远程删除。
      return rows.map((raw): RemoteWatch => {
        const task = normalizeWatchTask(raw);
        const row = raw as { state?: unknown; lastCheckedAt?: unknown; lastChangedAt?: unknown } | null;
        const state = row?.state;
        if (!task?.ruleId || (!isWatchCheckState(state) && state !== "rule_stopped")) throw new Error("omem 返回的盯住任务格式不对");
        const { id, ruleId, paused, label, condition, intervalMinutes, whenClosed, space } = task;
        return {
          id, ruleId, state, paused, label, condition, intervalMinutes, whenClosed, space,
          lastCheckedAt: fromIso(row?.lastCheckedAt),
          lastChangedAt: fromIso(row?.lastChangedAt)
        };
      });
    },
    async register({ id, url, label, locator, condition, intervalMinutes, whenClosed, baselineText, space }) {
      const result = await request<{ id: string; ruleId: string }>(WATCH_PATH, {
        body: { id, url, label, locator, condition, intervalMinutes, whenClosed, baselineText, space }
      });
      if (result?.id !== id || typeof result.ruleId !== "string" || !result.ruleId) throw new Error("omem 没有返回有效的盯住任务和规则编号");
      return result;
    },
    async update(id, body) { await request(path(id), { method: "PATCH", body }); },
    async remove(id) { await request(path(id), { method: "DELETE" }); },
    async checked(id, { at, state }) { await request(`${path(id)}/checked`, { body: { at: new Date(at).toISOString(), state } }); },
    async changed(id, change) { await request(`${path(id)}/changed`, { body: { ...change, at: new Date(change.at).toISOString() } }); }
  };
}

/** 切换地址、设备或账号时，旧任务及其待发正文只能留在原连接。令牌续期沿用同一归属。 */
export async function activeWatchConnection(): Promise<WatchConnection> {
  const items = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY]);
  const all = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
  const saved = items[ACTIVE_CONNECTION_STORAGE_KEY];
  const connection = typeof saved === "string" ? all.find((item) => item.id === saved) : all[0];
  if (!connection) return {};
  try {
    const endpoint = resolveEndpoint(connection, all);
    const account = connection.kind === "peer" ? all.find((item) => item.id === connection.via)?.user : connection.user;
    return {
      owner: JSON.stringify([connection.id, endpoint.base, account?.id ?? ""]),
      space: connection.space,
      api: endpoint.token.startsWith("om_") ? watchApi(endpoint) : undefined
    };
  } catch {
    return {};
  }
}

export function belongsToWatchConnection(task: StoredWatchTask, connection: WatchConnection): boolean {
  return !task.owner || task.owner === connection.owner;
}

/** 旧本地记录未确认登记过才能补建。已知 ruleId 消失说明服务端删了，不能重新创建。 */
export async function reconcileWatches(tasks: StoredWatchTask[], connection: WatchConnection): Promise<StoredWatchTask[]> {
  if (!connection.api || !connection.owner) return tasks;
  const byId = new Map((await connection.api.list()).map((watch) => [watch.id, watch]));
  const result: StoredWatchTask[] = [];
  for (const task of tasks) {
    if (!belongsToWatchConnection(task, connection)) {
      result.push(task);
      continue;
    }
    const remote = byId.get(task.id);
    if (!remote) {
      if (!task.ruleId) {
        const { ruleId } = await connection.api.register(task);
        if (task.paused) await connection.api.update(task.id, { paused: true });
        result.push({ ...task, ruleId, owner: connection.owner });
      }
      continue;
    }
    // 补建成功而暂停请求失败时，下一次 GET 已经能找到它，仍需补上旧记录的暂停。
    if (!task.ruleId && task.paused && !remote.paused) await connection.api.update(task.id, { paused: true });
    const remoteState = remote.state;
    const remoteChecked = isWatchCheckState(remoteState) && remote.lastCheckedAt !== undefined && remote.lastCheckedAt > (task.lastCheckedAt ?? 0) &&
      !task.pendingCheck && !task.pendingChange && task.state !== "no_permission";
    result.push({
      ...task,
      label: remote.label,
      condition: remote.condition,
      intervalMinutes: remote.intervalMinutes,
      whenClosed: remote.whenClosed,
      space: remote.space ?? task.space,
      paused: remote.paused || (!task.ruleId && task.paused),
      owner: connection.owner,
      ruleId: remote.ruleId,
      ruleStopped: remote.state === "rule_stopped" || undefined,
      ...(remoteChecked && {
        lastCheckedAt: remote.lastCheckedAt,
        state: remoteState,
        reportedCheck: { at: remote.lastCheckedAt!, state: remoteState },
        stateReason: undefined,
        missingCount: remote.state === "invalid" ? 3 : remote.state === "missing" ? 1 : 0
      }),
      lastChangedAt: Math.max(task.lastChangedAt ?? 0, remote.lastChangedAt ?? 0) || undefined
    });
  }
  return result;
}
