import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from "vue";
import { MOCK_CHANGED, mockCommand, type MockChangedMessage, type MockPageView } from "../shared/mock-messages";
import type { PopupTab } from "./use-popup-page";

/** 读写引擎的标签页总开关。规则组和所选场景继续由引擎管理。 */
export function useMockSwitch(tab: Ref<PopupTab | null>) {
  const view = shallowRef<MockPageView | null>(null);
  const busy = ref(false);
  const on = computed(() => view.value?.state.enabled ?? false);
  const loaded = computed(() => view.value !== null);
  const summary = computed(() => {
    if (!view.value) return "Mock 状态暂不可用";
    if (!view.value.state.enabled) return "已暂停";
    const active = view.value.compiled.filter(entry => !entry.variant.passthrough).length;
    return active ? `${active} 条接口规则生效` : "已开启";
  });

  async function load(): Promise<void> {
    const tabId = tab.value?.id;
    if (tabId === undefined) return;
    const reply = await mockCommand(tabId, "state", {}).catch(() => null);
    view.value = reply?.ok ? reply.value : null;
  }

  const onChanged = (message: MockChangedMessage) => {
    if (message?.type === MOCK_CHANGED && message.tabId === tab.value?.id) void load();
  };
  watch(tab, load, { immediate: true });
  onMounted(() => chrome.runtime.onMessage.addListener(onChanged));
  onBeforeUnmount(() => chrome.runtime.onMessage.removeListener(onChanged));

  async function setOn(value: boolean): Promise<void> {
    const tabId = tab.value?.id;
    if (tabId === undefined || busy.value || !loaded.value) return;
    busy.value = true;
    try {
      const reply = await mockCommand(tabId, "change", { mutation: { kind: "enabled", value } }).catch(() => null);
      if (reply?.ok) view.value = reply.value;
      else await load(); // 后台可能已经存下开关，只在应用到页面时失败。
    } finally {
      busy.value = false;
    }
  }

  return { on, summary, loaded, busy, setOn };
}
