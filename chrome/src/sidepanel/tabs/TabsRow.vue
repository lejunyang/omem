<script setup lang="ts">
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import type { PlanRow } from "./tabs-view";

// 方案里的一个标签页：勾选框、标题、站点、多久没看、理由。固定、出声、当前的默认不勾，下面一行暖色写为什么。
const props = defineProps<{ row: PlanRow; checked: boolean; disabled?: boolean }>();
const emit = defineEmits<{ toggle: [on: boolean] }>();
</script>

<template>
  <li class="tabs-row" :class="{ 'is-off': !props.checked }" :data-testid="`tabs-row-${props.row.tabId}`">
    <UiCheckbox size="sm" :model-value="props.checked" :disabled="props.disabled" :aria-label="`整理「${props.row.title}」`" @change="(on) => emit('toggle', on)" />
    <div class="tabs-row-main">
      <span class="tabs-row-title" :title="props.row.title">{{ props.row.title }}</span>
      <span class="tabs-row-meta">
        <span v-if="props.row.host" class="tabs-row-host">{{ props.row.host }}</span>
        <span v-if="props.row.idle">{{ props.row.idle }}</span>
        <span v-if="props.row.missing">清单里找不到这一页</span>
      </span>
      <span v-if="props.row.reason" class="tabs-row-reason" :title="props.row.reason">{{ props.row.reason }}</span>
      <span v-if="props.row.guard" class="tabs-row-guard" data-testid="tabs-row-guard">{{ props.row.guard }}，默认不动；要整理就自己勾上</span>
    </div>
  </li>
</template>
