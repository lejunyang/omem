import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { getStorageItems, setStorageItems } from "../shared/extension-storage";
import { MOCK_GROUP_STORAGE_KEY, MOCK_RULE_STORAGE_KEY, type MockGroup, type MockRule } from "../shared/mock-rules";
import { loadMockStateFromStorage, persistMockStateToStorage } from "../panel/persistent-state";
import { MOCK_PAUSED_GROUPS_KEY, mockSwitchState, mockSwitchSummary, pauseMockGroups, resumeMockGroups } from "./mock-switch";

/** popup 的 Mock 总开关和一句现状（做法见 mock-switch.ts）。DevTools 面板开着时它从 storage 变化里跟着刷新。 */
export function useMockSwitch() {
  const rules = shallowRef<MockRule[]>([]);
  const groups = shallowRef<MockGroup[]>([]);
  const loaded = ref(false);
  const busy = ref(false);
  const state = computed(() => mockSwitchState(rules.value, groups.value));
  const summary = computed(() => mockSwitchSummary(state.value));

  async function load(): Promise<void> {
    const stored = await loadMockStateFromStorage().catch(() => null);
    if (!stored) return;
    rules.value = stored.rules;
    groups.value = stored.groups;
    loaded.value = true;
  }

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "local" && (MOCK_RULE_STORAGE_KEY in changes || MOCK_GROUP_STORAGE_KEY in changes)) void load();
  };
  onMounted(async () => {
    chrome.storage.onChanged.addListener(onChanged);
    await load();
  });
  onBeforeUnmount(() => chrome.storage.onChanged.removeListener(onChanged));

  async function setOn(on: boolean): Promise<void> {
    if (busy.value || !loaded.value) return;
    busy.value = true;
    try {
      // 写之前重读一次：DevTools 面板可能刚改过组，不能拿 popup 打开时读到的旧组整份写回去。
      await load();
      const now = Date.now();
      if (on) {
        const paused = (await getStorageItems(chrome.storage.local, [MOCK_PAUSED_GROUPS_KEY]))[MOCK_PAUSED_GROUPS_KEY];
        groups.value = resumeMockGroups(groups.value, paused, now);
      } else {
        const next = pauseMockGroups(groups.value, now);
        groups.value = next.groups;
        await setStorageItems(chrome.storage.local, { [MOCK_PAUSED_GROUPS_KEY]: next.paused });
      }
      // 响应式数组直接存会变成 {"0": …}，先转成普通对象。
      await persistMockStateToStorage(JSON.parse(JSON.stringify({ rules: rules.value, groups: groups.value })));
    } finally {
      busy.value = false;
    }
  }

  return { state, summary, loaded, busy, setOn };
}
