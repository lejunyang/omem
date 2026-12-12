import { computed, onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from "vue";
import { getStorageItems, setStorageItemsAndVerify } from "../extension-storage.ts";
import type { UserStateMessage, UserStateMessageResponse } from "./user-state-messages.ts";
import type { UserStateSettings, LoginStateResult, LoginIdentity } from "./user-state-settings.ts";
import {
  ACTIVE_USER_STATE_PROFILE_STORAGE_KEY,
  createUserStateProfile,
  normalizeUserStateProfiles,
  originsFromMatchPatterns,
  USER_STATE_PROFILE_STORAGE_KEY,
  type UserStateApplyMode,
  type UserStateControls,
  type UserStateProfile
} from "./user-state-profiles.ts";

export interface UserStateContext {
  addProfile: () => Promise<void>;
  addProfileDraftPattern: () => void;
  applyProfile: (profileId: string) => Promise<void>;
  captureProfile: (profileId: string) => Promise<void>;
  /** 保存“只存这几项”和身份探针（后台 omem-user-state:configure，和助手保存的是同一条路） */
  configureProfile: (settings: UserStateSettings) => Promise<{ ok: boolean; error?: string }>;
  /** 这个标签页现在有哪些 cookie 和存储键（只有键名和长度，omem-user-state:inspect） */
  inspectTab: (tabId: number) => Promise<{ ok: true; state: LoginStateResult } | { ok: false; error: string }>;
  /** 按草稿或档案存下的身份探针现取一次账号名，不保存（omem-user-state:identity） */
  probeIdentity: (profileId: string, tabId: number, identity?: LoginIdentity) => Promise<{ ok: boolean; label?: string; error?: string }>;
  deleteProfile: (profileId: string) => Promise<void>;
  disableProfile: () => Promise<void>;
  profileDraftPattern: Ref<string>;
  profileDraftPatterns: Ref<string[]>;
  profiles: Ref<UserStateProfile[]>;
  removeProfileDraftPattern: (pattern: string) => void;
  selectedProfile: ComputedRef<UserStateProfile | null>;
  selectedProfileId: Ref<string>;
  updateProfile: (profileId: string, patch: UserStateProfilePatch) => Promise<void>;
  userStateMessage: Ref<string>;
}

// keep 和 identity 的旧编辑调用在这里转成后台 configure，档案值由后台合并。
export type UserStateProfilePatch = Partial<Pick<UserStateProfile, "name" | "matchPatterns" | "applyMode" | "keep" | "identity">> & {
  controls?: Partial<UserStateControls>;
};

export function useUserStateContext(): UserStateContext {
  const profiles = ref<UserStateProfile[]>([]);
  const selectedProfileId = ref("");
  const profileDraftPattern = ref("");
  const profileDraftPatterns = ref<string[]>(["*.example.com"]);
  const userStateMessage = ref("");
  const selectedProfile = computed(
    () => profiles.value.find((profile) => profile.id === selectedProfileId.value) ?? profiles.value[0] ?? null
  );
  let profileWriteQueue: Promise<void> = Promise.resolve();
  let pendingLocalProfileWrites = 0;
  let profileRevision = 0;
  let latestRead = 0;

  onMounted(() => {
    void loadProfiles();
    chrome.storage.onChanged.addListener(handleStorageChanged);
  });

  onBeforeUnmount(() => {
    chrome.storage.onChanged.removeListener(handleStorageChanged);
  });

  async function loadProfiles(): Promise<void> {
    const revision = profileRevision;
    const read = ++latestRead;
    const result = await getStorageItems(chrome.storage.local, [
      USER_STATE_PROFILE_STORAGE_KEY,
      ACTIVE_USER_STATE_PROFILE_STORAGE_KEY
    ]);
    // 初始化或跨页同步的旧读取不能盖掉用户刚创建/编辑的配置，即使 storage 写入已经成功。
    if (revision !== profileRevision || read !== latestRead) return;
    profiles.value = normalizeUserStateProfiles(result[USER_STATE_PROFILE_STORAGE_KEY]);
    const activeId = typeof result[ACTIVE_USER_STATE_PROFILE_STORAGE_KEY] === "string"
      ? result[ACTIVE_USER_STATE_PROFILE_STORAGE_KEY]
      : "";
    selectedProfileId.value = activeId || profiles.value[0]?.id || "";
  }

  async function addProfile(): Promise<void> {
    const now = Date.now();
    const matchPatterns = normalizeDraftPatterns([...profileDraftPatterns.value, profileDraftPattern.value]);
    const profile = createUserStateProfile({
      id: crypto.randomUUID(),
      name: `档案 ${profiles.value.length + 1}`,
      matchPatterns,
      now
    });
    profiles.value = [...profiles.value, profile];
    selectedProfileId.value = profile.id;
    profileDraftPattern.value = "";
    profileDraftPatterns.value = ["*.example.com"];
    await persistProfiles(profiles.value);
    userStateMessage.value = "已新建档案。";
  }

  function addProfileDraftPattern(): void {
    const pattern = profileDraftPattern.value.trim();
    if (!pattern || profileDraftPatterns.value.includes(pattern)) {
      profileDraftPattern.value = "";
      return;
    }
    profileDraftPatterns.value = [...profileDraftPatterns.value, pattern];
    profileDraftPattern.value = "";
  }

  function removeProfileDraftPattern(pattern: string): void {
    profileDraftPatterns.value = profileDraftPatterns.value.filter((item) => item !== pattern);
  }

  async function updateProfile(profileId: string, patch: UserStateProfilePatch): Promise<void> {
    if (!profileId) {
      return;
    }
    if (Object.hasOwn(patch, "keep") || Object.hasOwn(patch, "identity")) {
      const profile = profiles.value.find(item => item.id === profileId)!;
      const result = await configureProfile({ profile: profileId, sites: profile.matchPatterns,
        ...(Object.hasOwn(patch, "keep") ? { keep: patch.keep ?? null } : {}),
        ...(Object.hasOwn(patch, "identity") ? { identity: patch.identity ?? null } : {}) });
      if (!result.ok) throw new Error(result.error ?? "保存登录态设定失败");
      return;
    }
    profiles.value = profiles.value.map((profile) =>
      profile.id === profileId
        ? {
            ...profile,
            ...patch,
            controls: patch.controls ? { ...profile.controls, ...patch.controls } : profile.controls,
            updatedAt: Date.now()
          }
        : profile
    );
    await persistProfiles(profiles.value);
  }

  async function deleteProfile(profileId: string): Promise<void> {
    if (!profileId) {
      return;
    }
    profiles.value = profiles.value.filter((profile) => profile.id !== profileId);
    if (selectedProfileId.value === profileId) {
      selectedProfileId.value = profiles.value[0]?.id || "";
    }
    await persistProfiles(profiles.value);
    userStateMessage.value = "已删除档案。";
  }

  async function applyProfile(profileId: string): Promise<void> {
    if (!profileId) {
      return;
    }
    const profile = profiles.value.find((item) => item.id === profileId);
    if (!profile) {
      return;
    }
    if (!(await authorizeProfile(profile, "没有拿到这些站点的权限，档案没有应用。"))) return;
    // 先让编辑落盘。启用标记由后台在应用成功后更新，避免操作失败时界面显示已开启。
    await profileWriteQueue;
    const result = await sendUserStateMessage({
      type: "omem-user-state:apply-profile",
      profile
    });
    await loadProfiles();
    userStateMessage.value = result.ok
      ? `已应用到 ${result.matchedTabs ?? 0} 个匹配的标签页。`
      : result.error ?? "应用失败。";
  }

  async function disableProfile(): Promise<void> {
    await profileWriteQueue;
    const result = await sendUserStateMessage({ type: "omem-user-state:disable-profile" });
    await loadProfiles();
    userStateMessage.value = result.ok ? "已停用登录态档案。" : result.error ?? "停用失败。";
  }

  async function captureProfile(profileId: string): Promise<void> {
    if (!profileId) {
      return;
    }
    const profile = profiles.value.find((item) => item.id === profileId);
    if (!profile) {
      return;
    }
    // 第一次使用往往先捕获再开启。域名授权同样要从这次点击发起。
    if (!(await authorizeProfile(profile, "没有拿到这些站点的权限，没能存下现在的登录。"))) return;
    await profileWriteQueue;
    const result = await sendUserStateMessage({
      type: "omem-user-state:capture",
      profile
    });
    userStateMessage.value = result.ok
      ? `已从 ${result.matchedTabs ?? 0} 个匹配的标签页存下现在的登录。`
      : result.error ?? "存下现在的登录失败。";
    await loadProfiles();
  }

  async function configureProfile(settings: UserStateSettings): Promise<{ ok: boolean; error?: string }> {
    // 先让界面上没写完的改动（名字、站点）落盘：后台按存储里的档案合并设定，不能读到旧的
    await profileWriteQueue;
    const result = await sendUserStateMessage({ type: "omem-user-state:configure", settings });
    await loadProfiles();
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  async function inspectTab(tabId: number): Promise<{ ok: true; state: LoginStateResult } | { ok: false; error: string }> {
    const result = await sendUserStateMessage({ type: "omem-user-state:inspect", tabId });
    return result.ok && result.state ? { ok: true, state: result.state } : { ok: false, error: result.error ?? "读不到这个标签页" };
  }

  async function probeIdentity(profileId: string, tabId: number, identity?: LoginIdentity): Promise<{ ok: boolean; label?: string; error?: string }> {
    const result = await sendUserStateMessage({ type: "omem-user-state:identity", profileId, tabId, ...(identity ? { identity } : {}) });
    return result.ok ? { ok: true, ...(result.identity ? { label: result.identity.label } : {}) } : { ok: false, error: result.error };
  }

  async function authorizeProfile(profile: UserStateProfile, deniedMessage: string): Promise<boolean> {
    const origins = originsFromMatchPatterns(profile.matchPatterns, profile.controls.cookie);
    if (!origins.length) {
      userStateMessage.value = "先填一个有效的站点（例如 *.example.com）。";
      return false;
    }
    if ((profile.controls.cookie || profile.controls.webStorage) && !(await ensureHostPermissions(origins))) {
      userStateMessage.value = deniedMessage;
      return false;
    }
    return true;
  }

  async function persistProfiles(nextProfiles: UserStateProfile[]): Promise<void> {
    profileRevision += 1;
    const items = {
      [USER_STATE_PROFILE_STORAGE_KEY]: nextProfiles,
      [ACTIVE_USER_STATE_PROFILE_STORAGE_KEY]: nextProfiles.find((profile) => profile.enabled)?.id ?? null
    };
    pendingLocalProfileWrites += 1;
    const writeTask = profileWriteQueue
      .catch(() => undefined)
      .then(() => setStorageItemsAndVerify(chrome.storage.local, items))
      .finally(() => {
        setTimeout(() => {
          pendingLocalProfileWrites = Math.max(0, pendingLocalProfileWrites - 1);
        }, 0);
      });
    profileWriteQueue = writeTask;
    await writeTask;
  }

  async function ensureHostPermissions(origins: string[]): Promise<boolean> {
    const permissions = { origins };
    if (await chrome.permissions.contains(permissions)) {
      return true;
    }
    return chrome.permissions.request(permissions);
  }

  async function sendUserStateMessage(message: UserStateMessage): Promise<UserStateMessageResponse> {
    // 后台没起来或没有接收方时 sendMessage 会抛错；界面上当成一次失败显示，不让按钮卡在忙
    try {
      return (await chrome.runtime.sendMessage(message)) ?? { ok: false, error: "后台没有回应" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function handleStorageChanged(
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: chrome.storage.AreaName
  ): void {
    if (areaName !== "local") {
      return;
    }
    if (USER_STATE_PROFILE_STORAGE_KEY in changes || ACTIVE_USER_STATE_PROFILE_STORAGE_KEY in changes) {
      if (pendingLocalProfileWrites > 0) {
        return;
      }
      void loadProfiles();
    }
  }

  return {
    addProfile,
    addProfileDraftPattern,
    applyProfile,
    captureProfile,
    configureProfile,
    deleteProfile,
    disableProfile,
    inspectTab,
    probeIdentity,
    profileDraftPattern,
    profileDraftPatterns,
    profiles,
    removeProfileDraftPattern,
    selectedProfile,
    selectedProfileId,
    updateProfile,
    userStateMessage
  };
}

function normalizeDraftPatterns(patterns: string[]): string[] {
  const normalizedPatterns = patterns.map((pattern) => pattern.trim()).filter(Boolean);
  return [...new Set(normalizedPatterns)].length ? [...new Set(normalizedPatterns)] : ["*.example.com"];
}
