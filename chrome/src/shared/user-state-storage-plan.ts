import { keptStorage } from "./user-state-settings.ts";
import {
  storageScopeKey, tabStorageKey, type StoredWebStorage, type UserStateProfile
} from "./user-state-profiles.ts";

export interface UserStateStorageSnapshot {
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

/** Web Storage 顶层按 origin 共享，旧档案可能还按完整 URL 分桶。优先采用新版桶。 */
export function topLevelStorageEntries(profile: UserStateProfile, origin: string): StoredWebStorage[] {
  const entries = Object.values(profile.storageByScope).filter(({ scope }) =>
    scope.origin === origin && scope.topLevelSite === origin
  );
  return entries.sort((left, right) => Number(right.scope.frameUrl === origin) - Number(left.scope.frameUrl === origin));
}

/** 要清除的范围由应用模式决定。没有同标签页快照时，不能借用另一个标签页的 sessionStorage。 */
export function planUserStateStorage(profile: UserStateProfile, origin: string, tabId: number) {
  const scopes = topLevelStorageEntries(profile, origin);
  const tabKey = tabStorageKey(tabId);
  return {
    clear: profile.applyMode === "clear-then-apply",
    clearKeys: profile.keep ? { localStorage: profile.keep.localStorage, sessionStorage: profile.keep.sessionStorage } : undefined,
    localStorage: keptStorage(profile, "localStorage", scopes[0]?.localStorage ?? {}),
    sessionStorage: keptStorage(profile, "sessionStorage", scopes.find((entry) => Object.hasOwn(entry.sessionStorageByTab, tabKey))
      ?.sessionStorageByTab[tabKey] ?? {})
  };
}

/** 同源页面共用 localStorage，sessionStorage 则保留每个顶层标签页自己的快照。 */
export function recordUserStateSnapshot(
  entries: Record<string, StoredWebStorage>, origin: string, tabId: number, snapshot: UserStateStorageSnapshot
): void {
  const scope = { origin, topLevelSite: origin, frameUrl: origin };
  const key = storageScopeKey(scope);
  entries[key] = {
    scope,
    localStorage: snapshot.localStorage,
    sessionStorageByTab: {
      ...entries[key]?.sessionStorageByTab,
      [tabStorageKey(tabId)]: snapshot.sessionStorage
    }
  };
}
