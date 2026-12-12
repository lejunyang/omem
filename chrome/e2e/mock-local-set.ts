import type { Page } from "playwright";
import type { MockContent, MockJson } from "../src/shared/mock/mock-set.ts";

// e2e 里要一个“页面上的接口换成固定响应”的前提（「选择」的页面钩子、录制的 Mock 正文）：
// 在这个标签页建一个只在这台浏览器的本地集、选上它。和本人在侧边栏里做的是同一条路（omem-mock:command），不需要 omem。
// 返回集 id；用完调 dropLocalMockSet 删掉，免得留给后面的用例。

const connectionKeys = ["omem.connections", "omem.connection.active"];
const connections = new Map<string, Record<string, unknown>>();
async function restoreConnection(ext: Page, saved: Record<string, unknown>) {
  await ext.evaluate(async ({ keys, saved }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(saved); }, { keys: connectionKeys, saved });
}

async function command(ext: Page, tabId: number, op: string, args: object = {}) {
  const reply = await ext.evaluate((message) => chrome.runtime.sendMessage(message), { ...args, type: "omem-mock:command", tabId, op });
  if (!reply?.ok) throw new Error(`omem-mock:command ${op} 失败：${JSON.stringify(reply)}`);
  return reply.value;
}

/**
 * 一个接口一个变体的本地集，选在 tabId 上（页面要已经打开在这个站点上）。body 是固定返回（不发真实请求）；
 * patch 是透传后改（真实请求照发，页面拿到套上补丁的正文，webRequest 也看得到这次请求）。
 */
export async function useLocalMockSet(ext: Page, tabId: number, host: string, interfaces: Array<{ method: string; path: string; body?: string; patch?: MockJson }>): Promise<string> {
  const content: MockContent = {
    interfaces: interfaces.map((item, index) => ({
      id: `api-${index + 1}`,
      label: `${item.method} ${item.path}`,
      match: { method: item.method, path: item.path },
      variants: [item.patch !== undefined
        ? { id: "patched", label: "改几个字段", passthrough: true, patch: item.patch }
        : { id: "fixed", label: "固定", status: 200, headers: { "content-type": "application/json" }, body: item.body ?? "" }]
    })),
    dimensions: [],
    switches: [],
    flows: [],
    scenes: []
  };
  // 整套共用扩展 storage；残留的假连接可能没有 /api/mocks。创建本地集的前提要独立于它。
  const previous = await ext.evaluate(keys => chrome.storage.local.get(keys), connectionKeys);
  await ext.evaluate(keys => chrome.storage.local.remove(keys), connectionKeys);
  let id: string | undefined;
  try {
    const saved = await command(ext, tabId, "create", { space: null, data: { name: "e2e 固定响应", sites: [{ host }], repo: null, content } });
    id = saved.id; connections.set(saved.id, previous);
    await command(ext, tabId, "change", { mutation: { kind: "sets", ids: [saved.id] } });
    await command(ext, tabId, "change", { mutation: { kind: "enabled", value: true } });
    return saved.id;
  } catch (error) {
    if (id) await dropLocalMockSet(ext, tabId, id);
    else await restoreConnection(ext, previous);
    throw error;
  }
}

/** 删掉 useLocalMockSet 建的本地集（按当时的版本号）。 */
export async function dropLocalMockSet(ext: Page, tabId: number, id: string): Promise<void> {
  await command(ext, tabId, "change", { mutation: { kind: "sets", ids: [] } }).catch(() => undefined);
  const set = await command(ext, tabId, "get", { id }).catch(() => null);
  if (set) await command(ext, tabId, "delete", { id, baseRevision: set.revision }).catch(() => undefined);
  const previous = connections.get(id); connections.delete(id);
  if (previous) await restoreConnection(ext, previous);
}
