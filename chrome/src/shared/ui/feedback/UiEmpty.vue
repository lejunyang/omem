<script setup lang="ts">
import type { IconName } from "../icons/icons";
import UiIcon from "../icons/UiIcon.vue";

/** 空状态：图标、一句现状（title）、一段说明，再给一个能点的动作（actions 插槽）。不要只写“暂无数据”。 */
defineProps<{ icon?: IconName; title: string }>();
</script>

<template>
  <div class="ui-empty">
    <div v-if="icon" class="ui-empty-art" aria-hidden="true"><UiIcon :name="icon" size="lg" /></div>
    <h3>{{ title }}</h3>
    <p v-if="$slots.default"><slot /></p>
    <div v-if="$slots.actions" class="ui-empty-acts"><slot name="actions" /></div>
    <p v-if="$slots.hint" class="ui-empty-hint"><slot name="hint" /></p>
  </div>
</template>

<style>
.ui-empty {
  display: grid;
  gap: 8px;
  justify-items: center;
  padding: 32px 18px;
  color: var(--muted);
  text-align: center;
}
.ui-empty-art {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  background: var(--sunken);
}
.ui-empty h3 {
  color: var(--ink);
  font-size: 14px;
  font-weight: 600;
}
.ui-empty p {
  max-width: 280px;
  font-size: 12.5px;
}
.ui-empty-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: center;
  margin-top: 2px;
}
.ui-empty p.ui-empty-hint {
  font-size: 11.5px;
}
</style>
