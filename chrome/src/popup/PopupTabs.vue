<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { TabTidyReply } from "../shared/tabs/tab-tidy-messages";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiDot from "../shared/ui/feedback/UiDot.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";

// popup 里整理标签页的唯一入口（popup 只放状态和开关）：一行“标签页 · N 个开着”，助手有待处理的方案时一个蓝点，
// 按钮打开侧边栏的「标签页」页。数只读 chrome.tabs 和后台 session 里的方案，不取清单、不问 omem。
const emit = defineEmits<{ open: [] }>();
const open = ref<number | null>(null);
const pending = ref(false);

onMounted(async () => {
  const [tabs, state] = await Promise.all([
    chrome.tabs.query({ windowType: "normal" }).catch(() => [] as chrome.tabs.Tab[]),
    chrome.runtime.sendMessage({ type: "omem-tabs:proposal:get" }).catch(() => undefined) as Promise<TabTidyReply<"omem-tabs:proposal:get"> | undefined>
  ]);
  open.value = tabs.length;
  pending.value = !!state?.ok && state.pendingCount > 0;
});
</script>

<template>
  <UiSetRow title="标签页" divided data-testid="popup-tabs">
    <template #icon><UiIcon name="tabs" /></template>
    <template #sub>
      <span data-testid="popup-tabs-count">{{ open === null ? "" : `${open} 个开着` }}</span>
      <span v-if="pending" class="pop-tabs-pending" data-testid="popup-tabs-pending"><UiDot tone="accent" />助手有一份方案等你看</span>
    </template>
    <UiButton size="xs" data-testid="popup-tabs-open" title="在侧边栏整理：分组、关掉重复的、收起很久没看的" @click="emit('open')">整理</UiButton>
  </UiSetRow>
</template>
