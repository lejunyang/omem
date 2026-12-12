import type { MockHit } from "../../shared/mock/mock-messages.ts";
import type { MockSample } from "../../shared/mock/panel/mock-samples.ts";
import { getStorageItems, setStorageItems, removeStorageItem } from "../../shared/extension-storage.ts";
import { openMockDatabase } from "../../shared/mock/mock-cache.ts";

const key = (tab: number) => `omem.mock.hits.${tab}`;
export async function getHits(tab: number, owner: string): Promise<MockHit[]> {
  const k = key(tab);
  const stored = (await getStorageItems(chrome.storage.session, k))[k] as { owner: string; hits: MockHit[] } | undefined;
  return stored?.owner === owner ? stored.hits : [];
}

export async function appendHit(tab: number, owner: string, hit: MockHit) {
  const hits = await getHits(tab, owner);
  await setStorageItems(chrome.storage.session, { [key(tab)]: { owner, hits: [...hits.slice(-199), hit] } });
}

function result<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
}
const range = (prefix: IDBValidKey[]) => IDBKeyRange.bound(prefix, [...prefix, []], false, true);

export async function sampleCount(tab: number, session: string) {
  return result((await openMockDatabase()).transaction("samples").objectStore("samples").count(range([tab, session])));
}
export async function getSamples(tab: number, session: string): Promise<MockSample[]> {
  const rows: { sample: MockSample }[] = await result((await openMockDatabase()).transaction("samples")
    .objectStore("samples").getAll(range([tab, session]), 60));
  return rows.map(r => r.sample).sort((a, b) => b.at - a.at);
}

/** 正文不占 storage.session 配额。先在同一事务内去重，再只读索引键淘汰最早一条。 */
export async function appendSample(tab: number, session: string, sample: MockSample) {
  const tx = (await openMockDatabase()).transaction("samples", "readwrite");
  const done = committed(tx);
  const store = tx.objectStore("samples");
  const id = [tab, session, sample.method, sample.path];
  const prev = await result(store.get(id));
  if (!prev || prev.at <= sample.at) store.put({ tab, at: sample.at, sample }, id);
  const all = await result(store.index("recent").getAllKeys(range([tab])));
  for (const old of all.slice(0, -60)) store.delete(old);
  await done;
}

export async function forgetObservations(tab: number) {
  const tx = (await openMockDatabase()).transaction("samples", "readwrite");
  tx.objectStore("samples").delete(range([tab]));
  await Promise.all([committed(tx), removeStorageItem(chrome.storage.session, key(tab))]);
}

export async function resetSamples() {
  const tx = (await openMockDatabase()).transaction("samples", "readwrite");
  tx.objectStore("samples").clear();
  await committed(tx);
}
