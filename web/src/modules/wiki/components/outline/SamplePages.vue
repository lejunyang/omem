<script setup lang="ts">
import { useRouter } from "vue-router";
import { openCitation } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import type { SamplePage } from "../../lib/outline";

/**
 * 每个栏目的样张，一行一页。点开在右侧抽屉里读，关掉还在原来的地方，接着定要不要照这样写。
 * 飞书里的网页没有抽屉和 Wiki，改成在新标签页打开。`writing`：没写好的是还在写，不是没写成。
 */
const props = defineProps<{ space: string; samples: SamplePage[]; writing?: boolean }>();
const router = useRouter();
const inPlace = router.resolve("/wiki").matched.some((m) => m.path.startsWith("/wiki"));
function open(e: MouseEvent, slug: string) {
  if (!inPlace) return;
  e.preventDefault();
  openCitation({ kind: "page", space: props.space, slug }, true);
}
</script>

<template>
  <ul class="samples" aria-label="样张">
    <li v-for="s in samples" :key="s.slug">
      <a v-if="s.written" class="sample" :href="`/#/wiki/${space}/${s.slug}`" target="_blank" rel="noopener" @click="open($event, s.slug)">
        <span class="of">{{ s.section }}</span><span class="title">{{ s.title }}</span><Icon name="right" :size="14" class="go" />
      </a>
      <span v-else class="sample wait"><span class="of">{{ s.section }}</span><span class="title">{{ s.title }}</span><span class="small muted nowrap">{{ writing ? "在写" : "没写成" }}</span></span>
    </li>
  </ul>
</template>

<style scoped>
.samples {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  overflow: hidden;
}
li + li {
  border-top: 1px solid var(--line);
}
.sample {
  display: flex;
  align-items: center;
  gap: 4px 12px;
  padding: 8px 12px;
  color: var(--ink);
  font-size: 13.5px;
  min-width: 0;
}
a.sample:hover {
  background: var(--hover);
  text-decoration: none;
}
.of {
  flex: none;
  width: 7em;
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.title {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.wait .title {
  color: var(--ink-2);
}
.go {
  color: var(--line-strong);
}
.nowrap {
  white-space: nowrap;
}
</style>
