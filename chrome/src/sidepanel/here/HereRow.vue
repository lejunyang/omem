<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { hasPageContext, type PageContextState, pageContextCounts } from "../../shared/here/page-context";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";

/**
 * 侧边栏顶部「这一页」那一行（设计说明 3.1 第 3 条）：站点图标、地址（长了省略）、“4 材料 1 Wiki 2 技能”。
 * 没有任何内容时只显示地址、不能点；还在等（停留 3 秒）或在查时计数位置是骨架，不显示成“没有”；
 * 查询失败也只显示地址（不打扰）。有内容时是一个按钮，点开由壳在页面区域上方落下单子（HereSheet）。
 */
const props = defineProps<{ state: PageContextState | null; open: boolean; watchCount?: number }>();
const emit = defineEmits<{ toggle: [] }>();

/** 观察的数以本地为准（use-here-watches.ts），omem 没查（没连上、排除的站点）时也显示 */
const counts = computed(() => {
  const parts = props.state?.status === "ready" ? pageContextCounts(props.state.result) : [];
  return props.watchCount ? [...parts, { n: props.watchCount, label: "观察" }] : parts;
});
const clickable = computed(() => (props.state?.status === "ready" && hasPageContext(props.state.result)) || !!props.watchCount);
/** 读屏念的整句（几段计数之间只有间距、没有空格） */
const said = computed(() => (clickable.value ? `${props.state?.url}，在 omem 里有 ${counts.value.map((part) => `${part.n} ${part.label}`).join("，")}` : undefined));
const pending = computed(() => props.state?.status === "waiting" || props.state?.status === "loading");
const letter = computed(() => (props.state?.url.replace(/^www\./, "")[0] ?? "?").toUpperCase());
const iconFailed = ref(false);
watch(
  () => props.state?.favIconUrl,
  () => (iconFailed.value = false)
);
/** 只显示网页自己的图标（http(s) 或 data:），别的（chrome:// 的内部图标）读不到，用首字母 */
const favicon = computed(() => {
  const url = props.state?.favIconUrl;
  return !iconFailed.value && url && /^(https?:|data:image\/)/.test(url) ? url : "";
});
</script>

<template>
  <component
    :is="clickable ? 'button' : 'div'"
    v-if="props.state"
    class="here-row"
    :class="{ 'is-clickable': clickable, 'is-open': props.open }"
    :type="clickable ? 'button' : undefined"
    :aria-expanded="clickable ? props.open : undefined"
    :aria-haspopup="clickable ? 'dialog' : undefined"
    :title="clickable ? '这一页在 omem 里有什么' : props.state.url"
    :aria-label="said"
    data-testid="here-row"
    @click="clickable && emit('toggle')"
  >
    <img v-if="favicon" class="here-fav" :src="favicon" alt="" @error="iconFailed = true" />
    <span v-else class="here-fav is-letter" aria-hidden="true">{{ letter }}</span>
    <span class="here-addr">{{ props.state.url }}</span>
    <UiSkeleton v-if="pending && !clickable" class="here-skel" width="72px" label="正在查这一页在 omem 里有什么" />
    <span v-else-if="clickable" class="here-got" data-testid="here-counts">
      <span v-for="part in counts" :key="part.label"><b>{{ part.n }}</b> {{ part.label }}</span>
      <UiIcon name="chev" size="xs" class="here-chev" />
    </span>
  </component>
</template>

<style>
.here-row {
  display: flex;
  gap: 7px;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 6px 10px;
  color: inherit;
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  border: 0;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.here-row.is-clickable {
  cursor: pointer;
}
.here-row.is-clickable:hover {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.here-row:focus-visible {
  outline-offset: -2px;
}
.here-fav {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 4px;
}
.here-fav.is-letter {
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  background: var(--chart-4);
}
.here-addr {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.here-got {
  display: inline-flex;
  flex: none;
  gap: 6px;
  align-items: center;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.here-got b {
  color: var(--ink);
  font-weight: 600;
}
.here-row.is-open .here-chev {
  transform: rotate(180deg);
}
.here-skel {
  flex: none;
}
</style>
