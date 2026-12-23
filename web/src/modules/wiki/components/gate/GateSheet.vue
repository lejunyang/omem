<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { get, onServerEvent, post, type Run } from "../../../../api";
import { openCitation, relTime, toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import RichText from "../../../../ui/RichText.vue";
import SideSheet from "../../../../ui/SideSheet.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { sweepLap, sweepText } from "../../lib/gate";

/** 找出不必单独成页的：让助理把已经发布的页看一遍，列一份清单。只是清单，这里不改也不删页面。 */
const props = defineProps<{ space: string; pages: { slug: string; title: string }[] }>();
const emit = defineEmits<{ close: [] }>();
/** 看过的几次，新的在前。 */
const runs = ref<Run[]>();
const error = ref("");
async function load() {
  try {
    const found = await get<{ runs: Run[] }>(`/api/runs?kind=wiki-gate&space=${encodeURIComponent(props.space)}&all=1&limit=30`);
    // 按空间查会带上归在它下面的空间。
    runs.value = found.runs.filter((r) => r.spaceId === props.space);
    error.value = "";
  } catch (e) {
    error.value = (e as Error).message;
  }
}
void load();
const last = computed(() => runs.value?.[0]);
onBeforeUnmount(onServerEvent((e) => { if (e.type === "run" && e.runId === last.value?.id) void load(); }));

const running = computed(() => !!last.value && ["queued", "running"].includes(last.value.status));
const done = computed(() => runs.value?.filter((r) => r.status === "done") ?? []);
const out = computed(() => sweepLap(done.value.map((r) => r.output)));
const text = computed(() => sweepText(out.value));
const titles = computed(() => new Map(props.pages.map((p) => [p.slug, p.title])));
const busy = ref(false);
async function start() {
  busy.value = true;
  try {
    await post(`/api/wiki/${encodeURIComponent(props.space)}/gate`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    await load();
    busy.value = false;
  }
}
</script>

<template>
  <SideSheet label="不必单独成页的" tag="不必单独成页的" :width="680" @close="emit('close')">
    <div class="gate">
      <HelpText>助理把已经发布的页看一遍，挑出这几种：没有人会带着问题来找它、已有的页装得下、只是把一份材料缩短了、记的都是一次性的事。只列清单，页面不会动。一次最多看 60 页。</HelpText>
      <p v-if="error" class="small">{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
      <Skeleton v-else-if="!runs" variant="lines" :rows="4" />
      <div v-else-if="!last" class="state">
        <p class="grow">这个空间还没有看过。</p>
        <button type="button" class="btn sm primary" :disabled="busy" @click="start">开始看</button>
      </div>
      <div v-else-if="running" class="state" role="status">
        <span class="spinner" aria-hidden="true" />
        <p class="grow">助理在看，看完清单就在这里。可以先关掉。</p>
        <router-link class="btn ghost sm" :to="`/runs/${last.id}`">看运行</router-link>
      </div>
      <div v-else-if="last.status !== 'done'" class="state">
        <p class="grow"><strong>上次没有看完</strong><span v-if="last.error" class="small muted">{{ last.error }}</span></p>
        <router-link class="btn ghost sm" :to="`/runs/${last.id}`">看运行</router-link>
        <button type="button" class="btn sm" :disabled="busy" @click="start">再来一次</button>
      </div>
      <div v-if="done.length" class="state">
        <p class="grow"><strong>{{ text.title }}</strong><span class="small muted">{{ [relTime(done[0].finishedAt ?? done[0].createdAt), text.hint].filter(Boolean).join("；") }}</span></p>
        <button v-if="last === done[0]" type="button" class="btn sm" :disabled="busy" @click="start">{{ out.left ? "接着往下看" : "再看一遍" }}</button>
      </div>
      <ul v-if="out.items?.length" class="items">
        <li v-for="i in out.items" :key="i.slug">
          <div class="grow">
            <strong>{{ titles.get(i.slug) ?? i.title }}</strong>
            <RichText class="small" :text="`${i.verdict === 'merge' ? `可以并进「${titles.get(i.page!) ?? i.page}」：` : '可以去掉：'}${i.reason}`" :space="space" />
            <RichText class="small muted" :text="`依据的原话：“${i.quote}”`" :space="space" />
          </div>
          <button v-if="titles.has(i.slug)" type="button" class="btn ghost sm" @click="openCitation({ kind: 'page', space, slug: i.slug }, true)">打开页面</button>
          <span v-else class="small muted nowrap">已经不在了</span>
        </li>
      </ul>
    </div>
  </SideSheet>
</template>

<style scoped>
.gate {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.gate p {
  margin: 0;
}
.state {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--sunken);
}
.grow {
  flex: 1 1 220px;
  min-width: 0;
  display: grid;
  gap: 3px;
  overflow-wrap: anywhere;
}
.items {
  margin: 0;
  padding: 0;
  list-style: none;
}
.items li {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 12px 0;
  border-top: 1px solid var(--line);
}
.items li:first-child {
  border-top: 0;
}
</style>
