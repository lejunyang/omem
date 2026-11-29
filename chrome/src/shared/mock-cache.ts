import type { MockLocation, MockRevision, MockSet, MockSetSummary } from "./mock-sync-types.ts";
import { matchesPage, summaryOf } from "./mock-sync-types.ts";

let database: Promise<IDBDatabase> | undefined;
const stores = ["summaries", "details", "locations", "history"];
type HistoryEntry = MockRevision & { set: MockSet };

/** 同一个库用复合主键区分本地和每条连接，键中只保存身份摘要。 */
export async function mockCacheScope(connection: string, base: string, token: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([connection, base, token])));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function openMockDatabase() {
  if (!database) {
    const request = indexedDB.open("omem-mock", 2);
    request.onupgradeneeded = () => {
      for (const name of [...stores, "samples"]) {
        if (request.result.objectStoreNames.contains(name)) continue;
        const store = request.result.createObjectStore(name);
        if (name === "samples") store.createIndex("recent", ["tab", "at"]);
        if (name === "summaries") store.createIndex("hosts", "hostKeys", { multiEntry: true });
      }
    };
    database = result(request).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export class MockCache {
  readonly scope: string;
  constructor(scope: string) { this.scope = scope; }

  private range() { return IDBKeyRange.bound([this.scope], [this.scope, []], false, true); }

  /** 同一连接的网络响应和随后的缓存更新按序落地，跨面板、后台也一样。 */
  exclusive<T>(work: () => Promise<T>) {
    return navigator.locks.request("omem-mocks-" + this.scope, work);
  }

  private async read<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    return result((await openMockDatabase()).transaction(store).objectStore(store).get([this.scope, ...(Array.isArray(key) ? key : [key])]));
  }

  private async write(update: (tx: IDBTransaction) => void) {
    const tx = (await openMockDatabase()).transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    try {
      update(tx);
    } catch (error) {
      tx.abort();
      await done.catch(() => {});
      throw error;
    }
    await done;
  }

  private putSummary(tx: IDBTransaction, set: MockSetSummary) {
    const hostKeys = set.sites.map(site => [this.scope, site.host.toLowerCase()]);
    tx.objectStore("summaries").put({ ...set, hostKeys }, [this.scope, set.id]);
  }

  async list(url: URL) {
    const parts = url.hostname.split(".");
    const hosts = [url.hostname, ...parts.slice(1).map((_, i) => "*." + parts.slice(i + 1).join("."))];
    const index = (await openMockDatabase()).transaction("summaries").objectStore("summaries").index("hosts");
    const groups = await Promise.all(hosts.map(h => result<(MockSetSummary & { hostKeys: string[][] })[]>(index.getAll([this.scope, h]))));
    const sets = new Map<string, MockSetSummary>();
    for (const { hostKeys, ...set } of groups.flat()) if (matchesPage(set, url)) sets.set(set.id, set);
    return [...sets.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 这个范围里的全部概要（管理页列出本机的集），不按站点筛。 */
  async all(): Promise<MockSetSummary[]> {
    const rows: (MockSetSummary & { hostKeys?: string[][] })[] = await result((await openMockDatabase()).transaction("summaries").objectStore("summaries").getAll(this.range()));
    return rows.map(({ hostKeys: _keys, ...set }) => set).sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string) { return this.read<MockSet>("details", id); }
  location(page: string) { return this.read<MockLocation[]>("locations", page); }
  saveLocation(page: string, matches: MockLocation[]) {
    return this.write(tx => { tx.objectStore("locations").put(matches, [this.scope, page]); });
  }

  /** 全部分页取完才替换该站点的列表。版本落后的详情须等下次打开时重新下载。 */
  async replaceList(url: URL, sets: MockSetSummary[]) {
    const previous = await this.list(url);
    const incoming = new Map(sets.map(set => [set.id, set]));
    await this.write(tx => {
      for (const old of previous) {
        const next = incoming.get(old.id);
        if (!next && !matchesPage(old, url)) continue;
        if (!next) tx.objectStore("summaries").delete([this.scope, old.id]);
        if (next?.revision !== old.revision) tx.objectStore("details").delete([this.scope, old.id]);
      }
      for (const set of sets) {
        const key = [this.scope, set.id];
        const prior = tx.objectStore("summaries").get(key);
        prior.onsuccess = () => {
          if (prior.result?.revision !== set.revision) tx.objectStore("details").delete(key);
        };
        this.putSummary(tx, set);
      }
    });
  }

  save(set: MockSet, options: { localNote?: string; sitesChanged?: boolean } = {}) {
    const summary = summaryOf(set);
    return this.write(tx => {
      this.putSummary(tx, summary);
      tx.objectStore("details").put(set, [this.scope, set.id]);
      if (options.sitesChanged) tx.objectStore("locations").delete(this.range());
      if (options.localNote !== undefined) {
        const history = tx.objectStore("history");
        history.put({ set, revision: set.revision, note: options.localNote, updatedAt: set.updatedAt, updatedBy: set.updatedBy }, [this.scope, set.id, set.revision]);
        if (set.revision > 50) history.delete([this.scope, set.id, set.revision - 50]);
      }
    });
  }

  async revisions(id: string): Promise<MockRevision[]> {
    // 只在本地集上使用，与宿主相同保留最近 50 版。
    const history = (await openMockDatabase()).transaction("history").objectStore("history");
    const rows: HistoryEntry[] = await result(history.getAll(IDBKeyRange.bound([this.scope, id, 0], [this.scope, id, Infinity])));
    return rows.reverse().map(({ set, ...revision }) => revision);
  }

  revision(id: string, revision: number) { return this.read<HistoryEntry>("history", [id, revision]); }

  remove(id: string) {
    return this.write(tx => {
      tx.objectStore("summaries").delete([this.scope, id]);
      tx.objectStore("details").delete([this.scope, id]);
      tx.objectStore("history").delete(IDBKeyRange.bound([this.scope, id, 0], [this.scope, id, Infinity]));
      tx.objectStore("locations").delete(this.range());
    });
  }

  clear() { return this.write(tx => { for (const name of stores) tx.objectStore(name).delete(this.range()); }); }
}
