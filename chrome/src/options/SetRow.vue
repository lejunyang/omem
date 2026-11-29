<script setup lang="ts">
// 管理页的一行设置（照 omem 网页 components/SetRow）：左边名字和一行说明，右边控件（开关、下拉、按钮）。
// 先放在管理页自己的目录里：shared/ui 以后会有通用的 UiSetRow，到时换过去（设计说明第 11 节）。
// 窄屏时控件不挤到下一行，说明换行；控件很宽的（例如名单编辑）用 block，名字在上、控件在下。
defineProps<{ title: string; hint?: string; block?: boolean }>();
</script>

<template>
  <div class="adm-row" :class="{ 'is-block': block }">
    <div class="adm-row-name">
      <b>{{ title }}</b>
      <small v-if="hint || $slots.hint"><slot name="hint">{{ hint }}</slot></small>
    </div>
    <div class="adm-row-ctl"><slot /></div>
  </div>
</template>

<style>
.adm-row {
  display: flex;
  gap: 12px;
  align-items: center;
  min-width: 0;
  padding: 10px 0;
  border-top: 1px solid var(--line);
}
.adm-row:first-child {
  border-top: 0;
}
.adm-row-name {
  display: grid;
  flex: 1;
  gap: 1px;
  min-width: 0;
}
.adm-row-name b {
  font-weight: 500;
}
.adm-row-name small {
  color: var(--muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.adm-row-ctl {
  display: flex;
  flex: none;
  gap: 6px;
  align-items: center;
  max-width: 60%;
}
.adm-row.is-block {
  display: grid;
  gap: 8px;
}
.adm-row.is-block .adm-row-ctl {
  display: block;
  max-width: none;
}
</style>
