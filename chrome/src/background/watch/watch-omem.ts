import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, normalizeConnections, resolveEndpoint } from "../../shared/connections.ts";
import { getStorageItems } from "../../shared/extension-storage.ts";
import { omemRequest } from "../../shared/omem-client.ts";
import { redactPageText } from "../../shared/recording/page-redaction.ts";
import { clipWatchText } from "../../shared/watch/watch-text.ts";
import {
  isWatchCheckState, normalizeElsewhereWatch, normalizeWatchResult, normalizeWatchTask, type ElsewhereWatch, type StoredWatchTask, type WatchChange,
  type WatchCheck, type WatchPatch, type WatchResult, type WatchTask
} from "../../shared/watch/watch-task.ts";

const WATCH_PATH = "/api/browser/watches";
const WATCH_OMEM_TIMEOUT = 7000;
type Registration = Pick<WatchTask, "id" | "url" | "label" | "locator" | "condition" | "intervalMinutes" | "whenClosed" | "baselineText" | "space">;
type RemoteWatch = Pick<StoredWatchTask, "id" | "paused" | "lastCheckedAt" | "lastChangedAt" | "space" |
  "label" | "condition" | "intervalMinutes" | "whenClosed"> & {
  ruleId: string;
  state: WatchCheck["state"] | "rule_stopped";
  /** 最近一次变化的处理结果；还在判断或没变过时没有 */
  lastResult?: WatchResult;
  /** 这一行原样转成“别处的任务”（本地没有时给「观察」页看、接手用） */
  elsewhere?: ElsewhereWatch;
};

export type { RemoteWatch };

export interface WatchApi {
  list(): Promise<RemoteWatch[]>;
  register(task: Registration): Promise<{ id: string; ruleId: string }>;
  update(id: string, patch: WatchPatch): Promise<void>;
  remove(id: string): Promise<void>;
  checked(id: string, check: WatchCheck): Promise<void>;
  /** 返回 omem 给这次变化的事件 id（旧版 omem 不给时没有） */
  changed(id: string, change: WatchChange): Promise<{ eventId?: string }>;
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
      if (!Array.isArray(rows)) throw new Error("omem 返回的观察列表格式不对");
      // 对账会根据缺席项判断删除。格式错误时保留本地任务，不能把坏行当成远程删除。
      return rows.map((raw): RemoteWatch => {
        const task = normalizeWatchTask(raw);
        const row = raw as { state?: unknown; lastCheckedAt?: unknown; lastChangedAt?: unknown; lastResult?: unknown } | null;
        const state = row?.state;
        if (!task?.ruleId || (!isWatchCheckState(state) && state !== "rule_stopped")) throw new Error("omem 返回的观察任务格式不对");
        const { id, ruleId, paused, label, condition, intervalMinutes, whenClosed, space } = task;
        return {
          id, ruleId, state, paused, label, condition, intervalMinutes, whenClosed, space,
          lastCheckedAt: fromIso(row?.lastCheckedAt),
          lastChangedAt: fromIso(row?.lastChangedAt),
          lastResult: normalizeWatchResult(row?.lastResult),
          elsewhere: normalizeElsewhereWatch(raw)
        };
      });
    },
    // 短密钥值遮盖后可能扩长，发送副本先遮盖再限长；本地基线和待发变化仍用原文。
    async register({ id, url, label, locator, condition, intervalMinutes, whenClosed, baselineText, space }) {
      const result = await request<{ id: string; ruleId: string }>(WATCH_PATH, {
        body: { id, url, label, locator, condition, intervalMinutes, whenClosed, baselineText: clipWatchText(redactPageText(baselineText)), space }
      });
      if (result?.id !== id || typeof result.ruleId !== "string" || !result.ruleId) throw new Error("omem 没有返回有效的观察任务和规则编号");
      return result;
    },
    async update(id, body) { await request(path(id), { method: "PATCH", body }); },
    async remove(id) { await request(path(id), { method: "DELETE" }); },
    async checked(id, { at, state }) { await request(`${path(id)}/checked`, { body: { at: new Date(at).toISOString(), state } }); },
    async changed(id, { at, url, oldText, newText }) {
      const result = await request<{ eventId?: unknown }>(`${path(id)}/changed`, {
        body: { at: new Date(at).toISOString(), url, oldText: clipWatchText(redactPageText(oldText)), newText: clipWatchText(redactPageText(newText)) }
      });
      return typeof result?.eventId === "string" && result.eventId ? { eventId: result.eventId.slice(0, 100) } : {};
    }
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

/** 本地没有的那些（别的浏览器建的，或这台浏览器的记录丢了）：给「观察」页列出来 */
export function elsewhereWatches(rows: RemoteWatch[], tasks: StoredWatchTask[]): ElsewhereWatch[] {
  const local = new Set(tasks.map((task) => task.id));
  return rows.flatMap((row) => (!local.has(row.id) && row.elsewhere ? [row.elsewhere] : []));
}

/** 旧本地记录未确认登记过才能补建。已知 ruleId 消失说明服务端删了，不能重新创建。 */
export async function reconcileWatches(tasks: StoredWatchTask[], connection: WatchConnection, onList?: (rows: RemoteWatch[]) => void): Promise<StoredWatchTask[]> {
  if (!connection.api || !connection.owner) return tasks;
  const rows = await connection.api.list();
  onList?.(rows);
  const byId = new Map(rows.map((watch) => [watch.id, watch]));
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
      lastChangedAt: Math.max(task.lastChangedAt ?? 0, remote.lastChangedAt ?? 0) || undefined,
      // 处理结果以 omem 为准（它只留最近一次变化的）；对不对得上本地这次变化由界面按事件 id 和时间判断
      lastResult: remote.lastResult
    });
  }
  return result;
}
