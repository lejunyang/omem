<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { fmtTime, relTime } from "../../../../store";
import SideSheet from "../../../../ui/SideSheet.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { restorePages, type ShelvedPage } from "../../lib/shelf";

/** 收起的页：什么时候、为什么收的，点标题看原文，能写的人可以一页或一批恢复。 */
const props = defineProps<{ space: string; pages: ShelvedPage[]; editable: boolean }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const words = ref(""), picked = ref<string[]>([]), busy = ref(false);
const shown = computed(() => {
  const w = words.value.trim().toLowerCase();
  const list = w ? props.pages.filter((p) => `${p.title} ${p.slug} ${p.why}`.toLowerCase().includes(w)) : props.pages;
  return [...list].sort((a, b) => b.at.localeCompare(a.at) || a.slug.localeCompare(b.slug));
});
watch(() => props.pages, (l) => { picked.value = picked.value.filter((s) => l.some((p) => p.slug === s)); });
const all = computed(() => shown.value.length > 0 && shown.value.every((p) => picked.value.includes(p.slug)));
const pickAll = (on: boolean) => { const slugs = shown.value.map((p) => p.slug); picked.value = on ? [...new Set([...picked.value, ...slugs])] : picked.value.filter((s) => !slugs.includes(s)); };
async function restore(slugs: string[]) {
  busy.value = true;
  if (await restorePages(props.space, slugs)) emit("changed");
  busy.value = false;
}
</script>

<template>
  <SideSheet label="收起的页" tag="收起的页" :width="620" @close="emit('close')">
    <div class="shelf">
      <p class="small muted none">收起的页不在目录和搜索里，巡检和自动更新也不管它们；原来的链接还能打开。恢复后回到原来的目录。</p>
      <input v-model="words" class="input sm" type="search" placeholder="按标题、路径或原因找" aria-label="找收起的页" />
      <div v-if="editable && shown.length" class="row wrap batch">
        <UiCheckbox size="sm" :model-value="all" @change="pickAll">{{ words.trim() ? `选中找到的 ${shown.length} 页` : `全选 ${shown.length} 页` }}</UiCheckbox>
        <span class="spacer" />
        <button type="button" class="btn sm" :disabled="busy || !picked.length" @click="restore(picked)">{{ busy ? "正在恢复…" : picked.length ? `恢复选中的 ${picked.length} 页` : "恢复选中的" }}</button>
      </div>
      <p v-if="!shown.length" class="small muted none">{{ pages.length ? "没有对得上的页。" : "现在没有收起的页。" }}</p>
      <VirtualList v-else :items="shown" :item-key="(p: ShelvedPage) => p.slug" :estimate="74">
        <template #default="{ item: p }">
          <div class="one">
            <UiCheckbox v-if="editable" v-model="picked" size="sm" :value="p.slug" :aria-label="`选择${p.title}`" />
            <div class="what">
              <router-link :to="`/wiki/${space}/${p.slug}`" @click="emit('close')">{{ p.title }}</router-link>
              <span class="small muted"><span :title="fmtTime(p.at)">{{ relTime(p.at) }}</span> · {{ p.why }}</span>
              <span class="small muted ellipsis" :title="p.slug">{{ p.slug }}</span>
            </div>
            <button v-if="editable" type="button" class="btn ghost sm" :disabled="busy" @click="restore([p.slug])">恢复</button>
          </div>
        </template>
      </VirtualList>
    </div>
  </SideSheet>
</template>

<style scoped>
.shelf { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.none { margin: 0; }
.batch { gap: 8px; }
.one { display: flex; align-items: flex-start; gap: 10px; padding: 10px 0; border-top: 1px solid var(--line); }
.what { display: grid; flex: 1; gap: 2px; min-width: 0; font-size: 14px; overflow-wrap: anywhere; }
</style>
