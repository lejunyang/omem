<script setup lang="ts">
import { computed } from "vue";
import { BRAND_CENTER, BRAND_RADIUS, BRAND_VIEWBOX, brandRing } from "../../brand";

/**
 * omem 的标志（圆角方块 + 圆环，几何居中）。几何参数在 shared/brand.ts，和注入浮层的 brandSvg() 同一份。
 * size 是显示的像素边长；label 给读屏念，没有就当装饰。
 */
const props = withDefaults(defineProps<{ size?: number; label?: string }>(), { size: 22 });
const ring = computed(() => brandRing(props.size));
</script>

<template>
  <svg
    class="ui-brand"
    :viewBox="`0 0 ${BRAND_VIEWBOX} ${BRAND_VIEWBOX}`"
    :width="size"
    :height="size"
    :role="label ? 'img' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
    focusable="false"
  >
    <rect :width="BRAND_VIEWBOX" :height="BRAND_VIEWBOX" :rx="BRAND_RADIUS" fill="var(--ink)" />
    <circle :cx="BRAND_CENTER" :cy="BRAND_CENTER" :r="ring.r" fill="none" stroke="var(--panel)" :stroke-width="ring.width" />
  </svg>
</template>

<style>
.ui-brand {
  display: block;
  flex: none;
}
</style>
