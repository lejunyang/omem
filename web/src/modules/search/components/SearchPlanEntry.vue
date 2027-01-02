<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { hostOwner } from "../../../lib/caps";
import { confirmDialog } from "../../../lib/dialog";
import { state } from "../../../store";
import SideSheet from "../../../ui/SideSheet.vue";
import SearchPlan from "./SearchPlan.vue";
import type { PlanView } from "../lib/plan";

/**
 * 检索方式写了什么，一句话，点“改”在右侧打开整份。设置里是全局的，空间设置和账号页里是那个空间的。
 * 不能定这一处的人看不到。
 */
const props = defineProps<{ space?: string; name?: string }>();
const may = computed(() => hostOwner() || (!!props.space && !!state.me?.manages?.includes(props.space)));
const view = ref<PlanView | null>(null), error = ref("");
let seq = 0;
async function load() {
  const request = ++seq;
  if (!may.value) return;
  try {
    const r = await get<PlanView>(`/api/search/plan${props.space ? `?space=${encodeURIComponent(props.space)}` : ""}`);
    if (request === seq) [view.value, error.value] = [r, ""];
  } catch (e) {
    if (request === seq) [view.value, error.value] = [null, (e as Error).message];
  }
}
watch([() => props.space, may], load, { immediate: true });
const said = computed(() => view.value?.lines.map((l) => `${l.label}：${l.text}`).join("；") || (props.space ? "没有单独改过，跟全局的一样。" : "没有改过，照默认的来。"));

const open = ref(false), dirty = ref(false);
async function close() {
  if (dirty.value && !(await confirmDialog("不保存改动？", { message: "检索方式改了还没保存，关掉就没了。", okText: "不保存", danger: true }))) return;
  open.value = dirty.value = false;
}
</script>

<template>
  <div v-if="may" class="entry">
    <span class="said" :class="{ muted: !view?.lines.length }">{{ error || (view ? said : "读取中…") }}</span>
    <button type="button" class="btn sm" aria-haspopup="dialog" :aria-label="`改${name ?? '全局'}的检索方式`" @click="open = true">改</button>
    <SideSheet v-if="open" :label="`${name ?? '全局'}的检索方式`" tag="检索方式" :width="740" @close="close">
      <template #head><strong class="ellipsis">{{ name ?? "全局" }}</strong></template>
      <p class="lead">{{ space ? "这里写的只管在这个空间里搜，没写的跟全局一样。" : "这里写的对所有空间都算，空间自己写了的以空间为准。" }}灰的是没改过、照着用的。</p>
      <SearchPlan :space="space" @saved="load" @dirty="(v) => (dirty = v)" />
    </SideSheet>
  </div>
</template>

<style scoped>
.entry { display: flex; align-items: center; gap: 8px 16px; min-width: 0; }
.said { flex: 1; min-width: 0; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.lead { margin: 0; font-size: 13px; line-height: 1.6; color: var(--ink-2); }
</style>
