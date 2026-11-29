<script setup lang="ts">
/**
 * 列表行（omem 网页 .list > .li）：左边 lead 插槽（图标、方法、缩略图），中间标题和一行小字，右边 end 插槽。
 * 标题默认一行省略，clamp 时最多两行。可点的行（clickable）有按钮语义：回车和空格触发 activate。
 */
const props = defineProps<{ title: string; sub?: string; clamp?: boolean; active?: boolean; clickable?: boolean; divided?: boolean }>();
const emit = defineEmits<{ activate: [] }>();
function activate(): void {
  if (props.clickable) emit("activate");
}
</script>

<template>
  <div
    class="ui-li"
    :class="{ 'is-active': props.active, 'is-clickable': props.clickable, 'is-divided': props.divided }"
    :role="props.clickable ? 'button' : undefined"
    :tabindex="props.clickable ? 0 : undefined"
    @click="activate"
    @keydown.enter.self.prevent="activate"
    @keydown.space.self.prevent="activate"
  >
    <slot name="lead" />
    <div class="ui-li-main">
      <span class="ui-li-title" :class="props.clamp ? 'ui-li-clamp' : 'ui-li-line'" :title="props.title">{{ props.title }}</span>
      <span v-if="props.sub || $slots.sub" class="ui-li-sub"><slot name="sub">{{ props.sub }}</slot></span>
    </div>
    <div v-if="$slots.end" class="ui-li-end"><slot name="end" /></div>
  </div>
</template>

<style>
.ui-li {
  display: flex;
  gap: 9px;
  align-items: flex-start;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 8px;
}
.ui-li.is-clickable {
  cursor: pointer;
}
.ui-li.is-clickable:hover {
  background: var(--hover);
}
.ui-li.is-active {
  background: var(--accent-soft);
}
.ui-li.is-divided {
  border-bottom: 1px solid var(--line);
  border-radius: 0;
}
.ui-li > .ui-icon {
  margin-top: 2px;
  color: var(--muted);
}
.ui-li-main {
  display: grid;
  flex: 1;
  grid-template-columns: minmax(0, 1fr);
  gap: 1px;
  min-width: 0;
}
.ui-li-title {
  min-width: 0;
  font-weight: 550;
}
.ui-li-line,
.ui-li-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-li-clamp {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.ui-li-sub {
  min-width: 0;
  color: var(--muted);
  font-size: 11.5px;
}
.ui-li-end {
  display: flex;
  flex: none;
  gap: 4px;
  align-items: center;
}
</style>
