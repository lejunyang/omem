<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import type { ShelvedPage } from "../../lib/shelf";
import ShelfSheet from "./ShelfSheet.vue";

/** 目录最下面的“收起的 N 页”：没有收起的就不出现，点开是清单。 */
const props = defineProps<{ space: string; editable: boolean }>();
const list = ref<ShelvedPage[]>([]), open = ref(false);
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  const mine = ++seq, space = props.space;
  try {
    const pages = await get<ShelvedPage[]>(`/api/wiki/${encodeURIComponent(space)}/shelved`);
    if (mine === seq) list.value = pages;
  } catch {
    // 目录本身已经在报读不到；这一行读不到时先不出现，下次变动再读。
    if (mine === seq) list.value = [];
  }
}
watch(() => props.space, () => { list.value = []; open.value = false; void load(); }, { immediate: true });
const off = onServerEvent((e) => {
  if (e.type !== "changed" || e.entity !== "page" || (e.spaceId && e.spaceId !== props.space)) return;
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 500);
});
onBeforeUnmount(() => { seq++; clearTimeout(timer); off(); });
const count = computed(() => list.value.length);
</script>

<template>
  <button v-if="count" type="button" class="shelf" title="收起的页不在目录和搜索里，原来的链接还能打开" @click="open = true"><Icon name="box" :size="13" />收起的 {{ count }} 页</button>
  <ShelfSheet v-if="open" :space="space" :pages="list" :editable="editable" @close="open = false" @changed="load" />
</template>

<style scoped>
.shelf { display: flex; align-items: center; gap: 6px; width: 100%; margin-top: 8px; padding: 5px 8px; border: 0; border-radius: 6px; background: none; color: var(--muted); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.shelf:hover { background: var(--hover); color: var(--text); }
</style>
