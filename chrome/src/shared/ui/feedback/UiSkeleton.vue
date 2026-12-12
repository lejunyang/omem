<script setup lang="ts">
/**
 * 骨架：加载中的占位，形状像将要出来的内容（一行字 line、带缩略图的行 row），
 * 和“没有内容”分得开。整块 role=status、aria-busy，读屏念 label（默认“加载中”）。
 */
withDefaults(defineProps<{ kind?: "line" | "row"; count?: number; width?: string; label?: string }>(), { kind: "line", count: 1, label: "加载中" });
</script>

<template>
  <span class="ui-skel-wrap" :class="`is-${kind}`" role="status" aria-busy="true" :aria-label="label">
    <template v-if="kind === 'row'">
      <span v-for="index in count" :key="index" class="ui-skel-row">
        <span class="ui-skel is-sq" />
        <span class="ui-skel-lines"><span class="ui-skel" style="width: 70%" /><span class="ui-skel" style="width: 40%" /></span>
      </span>
    </template>
    <template v-else>
      <span v-for="index in count" :key="index" class="ui-skel" :style="{ width: width ?? '100%' }" />
    </template>
  </span>
</template>

<style>
.ui-skel-wrap {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.ui-skel {
  display: block;
  height: 11px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--sunken) 0%, var(--line) 50%, var(--sunken) 100%);
  background-size: 200% 100%;
  animation: ui-shimmer 1.4s ease-in-out infinite;
}
.ui-skel.is-sq {
  width: 36px;
  height: 36px;
  border-radius: 8px;
}
.ui-skel-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 8px 0;
}
.ui-skel-lines {
  display: grid;
  gap: 6px;
}
@keyframes ui-shimmer {
  from {
    background-position: 100% 0;
  }
  to {
    background-position: -100% 0;
  }
}
</style>
