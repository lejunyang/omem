<script setup lang="ts">
/**
 * 设置行（omem 网页 components/SetRow 的做法）：左边图标，中间名字和一行说明（长了省略），右边控件（开关、按钮），
 * 下面一行可放下拉、提示这类跟着这一项的东西。popup 的四个开关、管理页的卡片里一项一项的设置都用它。
 * - 名字是 <strong>，说明是 <small>：说明写“现在是什么状态”，不写操作说明书。
 * - 图标放在 icon 插槽（UiIcon 或 UiExtraIcon），没有就空一格对齐。
 * - divided：和上一行之间画一条线（一组里第一行不画）。
 * - bare：不留图标那一格（管理页的卡片里一项项设置没有图标，名字和卡片的正文左边对齐）。
 * - wrap：说明换行写全，不省略（管理页的说明常有两句，要看完才知道开了以后会怎样）。
 * 两项默认关，popup 里的样子不变。
 */
defineProps<{ title: string; sub?: string; divided?: boolean; bare?: boolean; wrap?: boolean }>();
</script>

<template>
  <div class="ui-setrow" :class="{ 'is-divided': divided, 'is-bare': bare, 'is-wrap': wrap }">
    <span v-if="!bare" class="ui-setrow-icon"><slot name="icon" /></span>
    <div class="ui-setrow-main">
      <strong>{{ title }}</strong>
      <small v-if="sub || $slots.sub" :title="sub"><slot name="sub">{{ sub }}</slot></small>
    </div>
    <div v-if="$slots.default" class="ui-setrow-end"><slot /></div>
    <div v-if="$slots.under" class="ui-setrow-under"><slot name="under" /></div>
  </div>
</template>

<style>
.ui-setrow {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr) auto;
  gap: 2px 8px;
  align-items: center;
  padding: 8px 0;
}
.ui-setrow.is-divided {
  border-top: 1px solid var(--line);
}
.ui-setrow-icon {
  display: grid;
  place-items: center;
  color: var(--muted);
}
.ui-setrow-main {
  display: grid;
  min-width: 0;
}
.ui-setrow-main strong {
  font-weight: 500;
}
.ui-setrow-main small {
  overflow: hidden;
  color: var(--muted);
  font-size: 11.5px;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-setrow-end {
  display: flex;
  gap: 6px;
  align-items: center;
}
.ui-setrow-under {
  display: grid;
  grid-column: 2 / -1;
  gap: 6px;
  min-width: 0;
  padding-top: 4px;
}
.ui-setrow.is-bare {
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px 12px;
}
.ui-setrow.is-bare .ui-setrow-under {
  grid-column: 1 / -1;
}
.ui-setrow.is-wrap .ui-setrow-main small {
  overflow: visible;
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
