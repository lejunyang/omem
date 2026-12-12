import { createUserStateProfile, originsFromMatchPatterns } from "../../shared/user-state/user-state-profiles.ts";
import { keptStorage, restrictUserStateProfile, validateUserStateSettings, type LoginSettings, type UserStateSettings, type LoginSwitchResult } from "../../shared/user-state/user-state-settings.ts";
import { loadAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { inspectUserState, inspectUserStateIdentity } from "./user-state-inspect.ts";
import { loginSettingsSchema, type LoginAction } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";
import { getStorageItems, setStorageItemsAndVerify } from "../../shared/extension-storage.ts";
import type { UserStateMessage, UserStateMessageResponse, UserStateStorageChange } from "../../shared/user-state/user-state-messages.ts";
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
} from "../../shared/user-state/user-state-profiles.ts";
import {
  planUserStateStorage, recordUserStateSnapshot, topLevelStorageEntries
} from "../../shared/user-state/user-state-storage-plan.ts";
import { accessUserStateStorage, type UserStateStorageRequest } from "../../inject/user-state/user-state-storage-access.ts";
import {
  applyUserStateCookies, captureUserStateCookies, observedUserStateCookie, planUserStateCookies, userStateManagesCookie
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
    const profiles = await loadUserStateProfiles();
    if (message.type === "omem-user-state:inspect") return { ok: true, state: await inspectUserState(profiles, message.tabId, Date.now() + 15_000) };
    if (message.type === "omem-user-state:identity") {
      const profile = profiles.find(item => item.id === message.profileId);
      if (!profile) return { ok: false };
      return { ok: true, identity: await inspectUserStateIdentity(profile, message.tabId, undefined, message.identity) };
    }
    if (message.type === "omem-user-state:configure") return { ok: true, profile: await configureProfile(message.settings, profiles) };
    if (message.type === "omem-user-state:disable-profile") {
      await saveProfiles(withSingleActiveProfile(profiles, null));
      return { ok: true };
    }
    // popup 发快照是为兼容旧调用，已有档案以后台收到操作时读到的最新数据为准。
    const profile = profiles.find((item) => item.id === message.profile.id) ?? message.profile;
    const tabs = await matchingTabs(profile);
    await operateProfile(message.type === "omem-user-state:capture" ? "capture" : "apply", profile, profiles, tabs);
    return { ok: true, matchedTabs: tabs.length };
  });
}

export function handleUserStateCookieChange(change: chrome.cookies.CookieChangeInfo): Promise<void> {
  const cookie = observedUserStateCookie(change);
  if (!cookie) return Promise.resolve();
  return enqueue(async () => {
    const profiles = await loadUserStateProfiles();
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
    const profile = (await loadUserStateProfiles()).find((item) => item.enabled);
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
      recordUserStateSnapshot(storageByScope, origin, id, {
        localStorage: keptStorage(profile, "localStorage", snapshots[index]!.localStorage),
        sessionStorage: keptStorage(profile, "sessionStorage", snapshots[index]!.sessionStorage)
      });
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
  const profiles = await loadUserStateProfiles();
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
  // 不在 keep 清单里的键由 keptStorage 过滤掉，不用先早退一次。
  const next = keptStorage(profile, message.area, mutateStorage(values, message));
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

async function loadUserStateProfiles(): Promise<UserStateProfile[]> {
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

/** 界面和助手调用同一存切实现；助手只写指定标签页的 Storage，Cookie 仍按浏览器作用域共享。 */
async function operateProfile(action: "capture" | "apply", profile: UserStateProfile, profiles: UserStateProfile[], tabs: MatchingTab[]) {
  if (action === "capture") { await captureProfile(profile, profiles, tabs); return; }
  if (profile.controls.cookie) await applyUserStateCookies(profile);
  if (profile.controls.webStorage) {
    const results = await Promise.allSettled(tabs.map(tab => applyToTab(profile, tab)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  await saveProfiles(withSingleActiveProfile(upsert(profiles, profile), profile.id));
}
async function configureProfile(raw: UserStateSettings, profiles: UserStateProfile[]) {
  const settings = validateUserStateSettings(raw, await loadAssistantSites(chrome.storage.local));
  const old = settings.profile ? profiles.find(item => item.id === settings.profile) : undefined;
  if (settings.profile && !old) throw new Error("登录态档案不存在");
  const base = old ?? createUserStateProfile({ id: crypto.randomUUID(), name: settings.name!, matchPatterns: settings.sites, now: Date.now() });
  const profile = { ...base, name: settings.name ?? base.name, matchPatterns: settings.sites, updatedAt: Date.now() };
  // 身份探针单独保存不能裁掉快照，也不能覆盖本人手动选择的接管项。
  if (Object.hasOwn(settings, "identity")) profile.identity = settings.identity ?? undefined;
  if (Object.hasOwn(settings, "keep")) {
    const before = keepControls(base.keep);
    const after = keepControls(settings.keep);
    profile.keep = settings.keep ?? undefined;
    profile.controls = !old && settings.keep ? after : {
      cookie: before.cookie !== after.cookie ? after.cookie : base.controls.cookie,
      webStorage: before.webStorage !== after.webStorage ? after.webStorage : base.controls.webStorage,
    };
  }
  await saveProfiles(upsert(profiles, Object.hasOwn(settings, "keep") ? restrictUserStateProfile(profile) : profile));
  return { id: profile.id, name: profile.name };
}
/** 整份可存两类；清单仅在有键与无键之间变化时联动接管。 */
function keepControls(keep: UserStateSettings["keep"]) {
  return { cookie: !keep || keep.cookies.length > 0,
    webStorage: !keep || keep.localStorage.length > 0 || keep.sessionStorage.length > 0 };
}
export function configureUserStateProfile(settings: LoginSettings) {
  // 通道里的助手设定必须带 keep，不借用编辑页的部分更新能力。
  const parsed = loginSettingsSchema.parse(settings);
  return enqueue(async () => configureProfile(parsed, await loadUserStateProfiles()));
}
export function readUserState(tabId: number, expiresAt: number) {
  return enqueue(async () => inspectUserState(await loadUserStateProfiles(), tabId, expiresAt));
}
export function switchUserState(input: { action: LoginAction; profile?: string; name?: string; tabId: number }): Promise<LoginSwitchResult> {
  return enqueue(async () => {
    const profiles = await loadUserStateProfiles();
    const tab = await chrome.tabs.get(input.tabId);
    const sites = await loadAssistantSites(chrome.storage.local);
    if (!tab.url || tab.incognito || !matchesAnyHost(sites, tab.url)) throw new Error("无法操作这个标签页的登录态");
    const profile = input.profile ? profiles.find(item => item.id === input.profile) : input.action === "disable"
      ? profiles.find(item => item.enabled && userStateProfileMatchesUrl(item, tab.url!))
      : input.action === "capture" && input.name ? createUserStateProfile({ id: crypto.randomUUID(), name: input.name, matchPatterns: [new URL(tab.url).origin + "/*"], now: Date.now() }) : undefined;
    if ((input.action !== "disable" || input.profile) && !profile) throw new Error("登录态档案不存在或缺少名字");
    if (profile && !userStateProfileMatchesUrl(profile, tab.url)) throw new Error("登录态档案不匹配这个标签页");
    const result: LoginSwitchResult = { ok: true, profile: profile ? { id: profile.id, name: profile.name } : null,
      changed: { cookies: 0, storageKeys: 0 }, needsReload: false, otherMatchedTabs: 0, reasons: [] };
    if (input.action === "disable") { await saveProfiles(withSingleActiveProfile(profiles, null)); return result; }
    const selected = profile!;
    const tabs = await matchingTabs(selected);
    result.otherMatchedTabs = tabs.filter(item => item.id !== input.tabId).length;
    // 助手不能扩大到名单外的站点或触发权限申请；缺授权直接报告，交给本人在界面补齐。
    const origins = originsFromMatchPatterns(selected.matchPatterns, selected.controls.cookie);
    if (origins.some(origin => !matchesAnyHost(sites, origin.replace("*.", "")))) throw new Error("档案包含助手站点名单外的站点");
    if (!await chrome.permissions.contains({ origins })) { result.ok = false; result.reasons!.push("parent_domain_permission"); return result; }
    if (input.action === "apply") {
      for (const cookie of selected.cookieJar) {
        if (cookie.domain.startsWith(".") && !await chrome.permissions.contains({ origins: [`${cookie.secure ? "https" : "http"}://${cookie.domain.slice(1)}/*`] })) {
          result.ok = false; result.reasons!.push("parent_domain_permission"); return result;
        }
      }
      if (selected.controls.webStorage && selected.keep?.sessionStorage.length !== 0
        && !topLevelStorageEntries(selected, new URL(tab.url).origin).some(entry => Object.hasOwn(entry.sessionStorageByTab, tabStorageKey(input.tabId)))) result.reasons!.push("session_storage_no_snapshot");
    }
    await operateProfile(input.action, selected, profiles, [{ id: input.tabId, url: tab.url }]);
    const saved = (await loadUserStateProfiles()).find(item => item.id === selected.id)!;
    // 要写进去的 Cookie 与当前浏览器里有什么无关，不用再抓一遍。
    result.changed.cookies = !saved.controls.cookie ? 0 : planUserStateCookies(saved, [], Date.now() / 1000).apply.length;
    const plan = planUserStateStorage(saved, new URL(tab.url).origin, input.tabId);
    result.changed.storageKeys = saved.controls.webStorage ? Object.keys(plan.localStorage).length + Object.keys(plan.sessionStorage).length : 0;
    if (input.action === "apply") { result.needsReload = true; await chrome.tabs.reload(input.tabId); }
    return result;
  });
}

/**
 * 通道里的登录态任务（助手发的）：看走只读摘要，改设定只做事先确认过的保存，
 * 存、切、停用与界面点按钮走同一批函数和同一个队列。
 */
export async function executeUserStateTask(args: Record<string, unknown>, tabId: number) {
  const action = args.action;
  if (action === "inspect") return readUserState(tabId, Date.now() + 15_000);
  if (action === "configure") {
    const saved = await configureUserStateProfile(args.settings as LoginSettings);
    return { ok: true, profile: saved };
  }
  if (action !== "capture" && action !== "apply" && action !== "disable") throw new Error("不认识的登录态动作");
  return switchUserState({ action, tabId,
    ...(typeof args.profileId === "string" && args.profileId ? { profile: args.profileId } : {}),
    ...(typeof args.name === "string" && args.name ? { name: args.name } : {}) });
}
