<script setup lang="ts">
import { onMounted, ref } from "vue";
import { del, get } from "../../../api";
import { fmtTime, relTime, toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import { blockText, type Block } from "../lib/erasure";

/** “不再采集”的清单（`GET /api/capture-blocks`）：删过的以后都不采集，能解除。那次删除还能反悔时不能解除，先反悔。 */
const emit = defineEmits<{ open: [erasure: string] }>();
const SIZE = 50;
const rows = ref<Block[] | null>(null), total = ref(0), failed = ref(""), busy = ref(""), more = ref(false);
async function load(next = false) {
  more.value = next;
  try {
    const page = await get<{ items: Block[]; total: number }>(`/api/capture-blocks?limit=${SIZE}&offset=${next ? rows.value!.length : 0}`);
    rows.value = next ? [...rows.value!, ...page.items] : page.items;
    [total.value, failed.value] = [page.total, ""];
  } catch (e) {
    failed.value = (e as Error).message;
  }
  more.value = false;
}
defineExpose({ reload: () => load() });
onMounted(() => load());
async function lift(b: Block) {
  busy.value = b.id;
  try {
    await del(`/api/capture-blocks/${encodeURIComponent(b.id)}`);
    rows.value = rows.value!.filter((x) => x.id !== b.id);
    total.value--;
    toast(b.kind === "message" ? "以后再读到这几条就会采集" : "以后有新的内容照常采集，删掉的不会自己回来", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  busy.value = "";
}
</script>

<template>
  <div class="stack">
    <p class="small muted none">你删过的，以后这台和别的设备都不会再采集。只管你自己那份；你以管理者的身份删的，管那个空间。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="4" />
      <div v-else-if="!rows" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows.length" class="pad small muted none">没有“不再采集”的。删掉的会话、文档和消息会列在这里。</p>
      <div v-for="b in rows ?? []" :key="b.id" class="one" :aria-busy="busy === b.id">
        <div class="what">
          <span class="clamp2" :class="{ muted: !b.title || b.title === '已删除的材料' }">{{ blockText(b).name }}</span>
          <span class="small muted meta">
            <span>{{ blockText(b).what }}</span>
            <span :title="fmtTime(b.createdAt)"><button v-if="b.erasureId" type="button" class="lnk" @click="emit('open', b.erasureId)">{{ relTime(b.createdAt) }}删的</button><template v-else>{{ relTime(b.createdAt) }}删的</template></span>
            <span v-if="b.ref.startsWith('http')"><a :href="b.ref" target="_blank" rel="noopener noreferrer">打开原文</a></span>
          </span>
        </div>
        <span v-if="b.hidden" class="small muted wait">还没擦掉，想留着先<button type="button" class="lnk" @click="emit('open', b.erasureId!)">反悔</button></span>
        <button v-else type="button" class="btn sm" :disabled="!!busy" @click="lift(b)">重新采集</button>
      </div>
    </section>
    <div v-if="rows && rows.length < total" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(true)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
  </div>
</template>

<style scoped>
.none { margin: 0; }
.pad { padding: 14px 18px; }
.one { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 14px; padding: 10px 18px; }
.one + .one { border-top: 1px solid var(--line); }
.what { display: grid; gap: 2px; min-width: 0; font-size: 14px; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; }
.meta > span + span::before { content: "·"; margin: 0 5px; }
.more { justify-content: center; }
@media (max-width: 720px) {
  .one { grid-template-columns: minmax(0, 1fr); padding: 10px 14px; }
  .one > .btn { justify-self: start; }
}
</style>
