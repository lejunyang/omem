<script setup lang="ts">
import { computed } from "vue";
import { attentionText } from "../../shared/bridge/bridge-view";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import { useBridge } from "./use-bridge";

/**
 * 壳的横幅之一（设计说明 3.1 第 2 条）：助手有写请求等你批准、或者停在登录框时，不管在哪一页，顶上一行暖色的“助手等你批准 1 个写请求”，
 * 点了切到「操作」页。已经在「操作」页时不出（那一页自己列着）。
 */
const props = defineProps<{ hidden: boolean }>();
const emit = defineEmits<{ open: [] }>();
const { state } = useBridge();
const text = computed(() => (props.hidden ? null : attentionText(state.value)));
</script>

<template>
  <button v-if="text" type="button" class="act-banner" data-testid="act-banner" @click="emit('open')">
    <UiIcon name="hand" size="sm" />
    <span class="act-banner-text">{{ text }}</span>
    <span class="act-banner-go">去看</span>
  </button>
</template>

<style>
.act-banner {
  display: flex;
  gap: 6px;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 6px 10px;
  color: var(--ink);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line);
  background: var(--warn-soft);
  cursor: pointer;
}
.act-banner .ui-icon {
  flex: none;
  color: var(--warn);
}
.act-banner-go {
  flex: none;
  padding: 1px 8px;
  font-size: 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel);
}
.act-banner:hover .act-banner-go {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.act-banner-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
