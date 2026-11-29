import { getStorageItems, setStorageItemsAndVerify } from "../shared/extension-storage.ts";
import type { UserStateMessage, UserStateMessageResponse, UserStateStorageChange } from "../shared/user-state-messages.ts";
import {
  ACTIVE_USER_STATE_PROFILE_STORAGE_KEY,
  USER_STATE_PROFILE_STORAGE_KEY,
  cookieIdentityKey,
  normalizeUserStateProfiles,
  storageScopeKey,
  tabStorageKey,
  userStateProfileMatchesUrl,
  withSingleActiveProfile,
  type StoredWebStorage,
  type UserStateProfile
} from "../shared/user-state-profiles.ts";
import {
  planUserStateStorage, recordUserStateSnapshot, topLevelStorageEntries
} from "../shared/user-state-storage-plan.ts";
import { accessUserStateStorage, type UserStateStorageRequest } from "../inject/user-state-storage-access.ts";
import {
  applyUserStateCookies, captureUserStateCookies, observedUserStateCookie, userStateManagesCookie
} from "./user-state-cookies.ts";

let operationQueue: Promise<unknown> = Promise.resolve();

/** 切换、捕获、Cookie 和 Storage 回写都经过同一个队列，避免读到同一份旧档案后互相覆盖。 */
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const next = operationQueue.then(operation);
  operationQueue = next.catch(() => undefined);
  return next;
}

export function handleUserStateMessage(
  message: UserStateMessage, sender?: chrome.runtime.MessageSender
): Promise<UserStateMessageResponse> {
  if (message.type === "omem-user-state:storage-changed") {
    const tabId = sender?.tab?.id;
    const url = sender?.url;
    if (sender?.frameId !== 0 || tabId === undefined || !url) {
      return Promise.resolve({ ok: false });
    }
    return enqueue(async () => {
      await updateStorage(message, tabId, url);
      return { ok: true };
    });
  }

  if (sender && !sender.url?.startsWith(chrome.runtime.getURL(""))) return Promise.resolve({ ok: false });
  return enqueue(async () => {
    const profiles = await loadProfiles();
    if (message.type === "omem-user-state:disable-profile") {
      await saveProfiles(withSingleActiveProfile(profiles, null));
      return { ok: true };
    }
    // popup 发快照是为兼容旧调用，已有档案以后台收到操作时读到的最新数据为准。
    const profile = profiles.find((item) => item.id === message.profile.id) ?? message.profile;
    const tabs = await matchingTabs(profile);
    if (message.type === "omem-user-state:capture") {
      await captureProfile(profile, profiles, tabs);
    } else {
      if (profile.controls.cookie) await applyUserStateCookies(profile);
      if (profile.controls.webStorage) {
        // 某个标签页失败时，也等其余写入结束才释放队列，避免交错覆盖下一份档案。
        const results = await Promise.allSettled(tabs.map((tab) => applyToTab(profile, tab)));
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      }
      await saveProfiles(withSingleActiveProfile(upsert(profiles, profile), profile.id));
    }
    return { ok: true, matchedTabs: tabs.length };
  });
}

export function handleUserStateCookieChange(change: chrome.cookies.CookieChangeInfo): Promise<void> {
  const cookie = observedUserStateCookie(change);
  if (!cookie) return Promise.resolve();
  return enqueue(async () => {
    const profiles = await loadProfiles();
    const profile = profiles.find((item) => item.enabled);
    if (!profile?.controls.cookie || !userStateManagesCookie(profile, cookie)) return;
    const cookieJar = profile.cookieJar.filter((item) => cookieIdentityKey(item) !== cookieIdentityKey(cookie));
    if (!change.removed) cookieJar.push(cookie);
    await saveProfiles(upsert(profiles, { ...profile, cookieJar, updatedAt: Date.now() }));
  });
}

/** 刷新和重启会换掉文档。重新装监听，保留浏览器已有的数据，不重放清空策略。 */
export function observeUserStateTab(tabId: number, url: string): Promise<void> {
  return enqueue(async () => {
    const profile = (await loadProfiles()).find((item) => item.enabled);
    if (profile?.controls.webStorage && userStateProfileMatchesUrl(profile, url)) {
      await accessTab({ id: tabId, url }, { type: "observe", profileId: profile.id });
    }
  });
}

type MatchingTab = { id: number; url: string };

async function matchingTabs(profile: UserStateProfile): Promise<MatchingTab[]> {
  return (await chrome.tabs.query({})).flatMap(({ id, url }) =>
    id !== undefined && url && userStateProfileMatchesUrl(profile, url) ? [{ id, url }] : []
  );
}

async function captureProfile(profile: UserStateProfile, profiles: UserStateProfile[], tabs: MatchingTab[]): Promise<void> {
  const cookieJar = profile.controls.cookie ? await captureUserStateCookies(profile) : profile.cookieJar;
  const storageByScope = { ...profile.storageByScope };
  if (profile.controls.webStorage) {
    const snapshots = await Promise.all(tabs.map((tab) => accessTab(tab, { type: "capture" })));
    // 捕获可以在停用时进行。直接保存各标签页的快照，不依赖只收启用档案的监听消息。
    const seenOrigins = new Set<string>();
    for (const [index, { id, url }] of tabs.entries()) {
      const origin = new URL(url).origin;
      if (!seenOrigins.has(origin)) {
        for (const entry of topLevelStorageEntries(profile, origin)) delete storageByScope[storageScopeKey(entry.scope)];
        seenOrigins.add(origin);
      }
      recordUserStateSnapshot(storageByScope, origin, id, snapshots[index]!);
    }
  }
  await saveProfiles(upsert(profiles, { ...profile, cookieJar, storageByScope, updatedAt: Date.now() }));
}

async function applyToTab(profile: UserStateProfile, tab: MatchingTab): Promise<void> {
  await accessTab(tab, {
    type: "apply",
    profileId: profile.id,
    plan: planUserStateStorage(profile, new URL(tab.url).origin, tab.id)
  });
}

async function accessTab(tab: MatchingTab, request: UserStateStorageRequest) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: accessUserStateStorage,
    args: [request, new URL(tab.url).origin]
  });
  if (!injection || injection.result === undefined) throw new Error("无法访问匹配标签页的 Web Storage");
  if (request.type !== "capture") {
    // 绑到同一文档。访问过程中若标签页跳站，不会把钩子补装到新页面。
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, documentIds: [injection.documentId] },
      world: "MAIN",
      files: ["inject/user-state-storage-hook.js"]
    });
  }
  return injection.result;
}

async function updateStorage(message: UserStateStorageChange, tabId: number, url: string): Promise<void> {
  const profiles = await loadProfiles();
  const profile = profiles.find((item) => item.id === message.profileId && item.enabled);
  if (!profile?.controls.webStorage || !userStateProfileMatchesUrl(profile, url)) return;
  const origin = new URL(url).origin;
  const scope = { origin, topLevelSite: origin, frameUrl: origin };
  const scopeKey = storageScopeKey(scope);
  const tabKey = tabStorageKey(tabId);
  const current = topLevelStorageEntries(profile, origin)[0] ?? {
    scope, localStorage: {}, sessionStorageByTab: {}
  };
  const local = message.area === "localStorage";
  const values = local ? current.localStorage : planUserStateStorage(profile, origin, tabId).sessionStorage;
  const next = mutateStorage(values, message);
  const entry: StoredWebStorage = {
    scope,
    localStorage: local ? next : current.localStorage,
    sessionStorageByTab: local ? current.sessionStorageByTab : { ...current.sessionStorageByTab, [tabKey]: next }
  };
  await saveProfiles(upsert(profiles, {
    ...profile,
    storageByScope: { ...profile.storageByScope, [scopeKey]: entry },
    updatedAt: Date.now()
  }));
}

function mutateStorage(values: Record<string, string>, message: UserStateStorageChange): Record<string, string> {
  if (message.action === "snapshot") return message.snapshot;
  if (message.action === "setItem") return { ...values, [message.key]: message.value };
  const next = { ...values };
  delete next[message.key];
  return next;
}

async function loadProfiles(): Promise<UserStateProfile[]> {
  const items = await getStorageItems(chrome.storage.local, [USER_STATE_PROFILE_STORAGE_KEY, ACTIVE_USER_STATE_PROFILE_STORAGE_KEY]);
  const profiles = normalizeUserStateProfiles(items[USER_STATE_PROFILE_STORAGE_KEY]);
  return withSingleActiveProfile(profiles, typeof items[ACTIVE_USER_STATE_PROFILE_STORAGE_KEY] === "string"
    ? items[ACTIVE_USER_STATE_PROFILE_STORAGE_KEY] : null);
}

async function saveProfiles(profiles: UserStateProfile[]): Promise<void> {
  await setStorageItemsAndVerify(chrome.storage.local, {
    [USER_STATE_PROFILE_STORAGE_KEY]: profiles,
    [ACTIVE_USER_STATE_PROFILE_STORAGE_KEY]: profiles.find((profile) => profile.enabled)?.id ?? null
  });
}

function upsert(profiles: UserStateProfile[], profile: UserStateProfile): UserStateProfile[] {
  return profiles.some((item) => item.id === profile.id)
    ? profiles.map((item) => item.id === profile.id ? profile : item)
    : [...profiles, profile];
}
