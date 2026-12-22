<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { get, post } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import RichText from "../../../ui/RichText.vue";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";

/**
 * “归到团队空间的文档” (src/context/sources/intake/member-moves.ts): what of mine is in a team space now,
 * why, and taking it back into my personal space.
 */
type Doc = { id: string; title: string; uri: string; space: string; spaceName: string; at: string; reason: string; pages: number; returnable: boolean };
type Page = { items: Doc[]; total: number; spaces: { id: string; name: string; n: number }[] };

const SIZE = 30;
const route = useRoute();
const root = ref<HTMLElement | null>(null);
const data = ref<Page | null>(null);
const space = ref("");
const offset = ref(0);
const picked = ref<string[]>([]);
const busy = ref(false);
let seq = 0;

const spaceOptions = computed(() => [
  { value: "", label: "全部空间" },
  ...(data.value?.spaces ?? []).map((s) => ({ value: s.id, label: `${s.name}（${s.n}）` })),
]);
const returnable = computed(() => (data.value?.items ?? []).filter((d) => d.returnable));

async function load(from = offset.value) {
  const mine = ++seq;
  offset.value = from;
  picked.value = [];
  data.value = null;
  const q = new URLSearchParams({ limit: String(SIZE), offset: String(from), ...(space.value ? { space: space.value } : {}) });
  try {
    const page = await get<Page>(`/api/me/team-documents?${q}`);
    if (mine === seq) data.value = page;
  } catch (e) {
    if (mine === seq) toast((e as Error).message, "error");
  }
}
function filter(to: string) {
  space.value = to;
  void load(0);
}
function pickAll() {
  picked.value = picked.value.length === returnable.value.length ? [] : returnable.value.map((d) => d.id);
}
async function takeBack() {
  const docs = returnable.value.filter((d) => picked.value.includes(d.id));
  if (!docs.length) return;
  const cited = docs.filter((d) => d.pages).length;
  const message = "移回后只有你能读，之后不会再自动归到团队空间。" + (cited ? `其中 ${cited} 篇被团队空间的页面引用，移回后别人打不开这些引用。` : "");
  const title = docs.length === 1 ? `把「${docs[0].title}」移回我的个人空间？` : `把选中的 ${docs.length} 篇移回我的个人空间？`;
  if (!(await confirmDialog(title, { message, okText: "移回" }))) return;
  busy.value = true;
  try {
    const r = await post<{ results: { ok: boolean; error?: string }[] }>("/api/me/team-documents/return", { ids: docs.map((d) => d.id) });
    const failed = r.results.filter((x) => !x.ok);
    toast(`移回了 ${r.results.length - failed.length} 篇${failed.length ? `；${failed.length} 篇没移成：${failed[0].error}` : ""}`, failed.length ? "error" : "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  space.value = "";
  await load(0);
  busy.value = false;
}
onMounted(async () => {
  await load(0);
  if (route.query.section !== "team-documents") return;
  await nextTick();
  root.value?.scrollIntoView({ block: "start" });
});
</script>

<template>
  <section ref="root" class="team-docs stack">
    <h2 class="section-title">归到团队空间的文档</h2>
    <p class="muted small note">你的飞书文档里属于团队业务的，会归到团队空间，能读那个空间的人都能看。不想放过去的可以移回来。</p>
    <Skeleton v-if="!data" :rows="3" />
    <div v-else-if="!data.total && !space" class="card pad muted small">还没有你的文档归到团队空间。有了之后会列在这里，每周一也会发一条汇总给你。</div>
    <template v-else>
      <div class="row wrap bar">
        <UiSelect :model-value="space" :options="spaceOptions" size="sm" width="min(100%, 240px)" aria-label="按空间筛" @update:model-value="(v) => filter(v as string)" />
        <span class="spacer" />
        <button v-if="returnable.length > 1" class="btn ghost sm" :disabled="busy" @click="pickAll">{{ picked.length === returnable.length ? "全不选" : "全选本页" }}</button>
        <button class="btn sm primary" :disabled="busy || !picked.length" @click="takeBack">移回我的个人空间<template v-if="picked.length">（{{ picked.length }}）</template></button>
      </div>
      <div class="card pad list">
        <div v-for="d in data.items" :key="d.id" class="doc">
          <UiCheckbox v-if="d.returnable" v-model="picked" :value="d.id" size="sm" :disabled="busy" :aria-label="`选择${d.title}`" />
          <span v-else class="gap" />
          <div class="body">
            <router-link :to="`/sources/${d.id}`">{{ d.title }}</router-link>
            <p class="small muted">现在在 {{ d.spaceName }} · {{ fmtTime(d.at) }}<template v-if="d.pages"> · {{ d.pages }} 个页面引用</template><template v-if="/^https?:/.test(d.uri)"> · <a :href="d.uri" target="_blank" rel="noopener noreferrer">打开原文</a></template></p>
            <span v-if="!d.returnable" class="badge">{{ d.reason }}</span>
            <RichText v-else tag="p" class="small" :text="d.reason" />
          </div>
        </div>
      </div>
      <div v-if="data.total > SIZE" class="row wrap bar">
        <span class="muted small">{{ offset + 1 }}–{{ offset + data.items.length }}，共 {{ data.total }} 篇</span>
        <span class="spacer" />
        <button class="btn ghost sm" :disabled="busy || !offset" @click="load(offset - SIZE)">上一页</button>
        <button class="btn ghost sm" :disabled="busy || offset + SIZE >= data.total" @click="load(offset + SIZE)">下一页</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.note { margin: 0; }
.bar { gap: 8px; }
.list { display: grid; min-width: 0; }
.doc { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; min-width: 0; overflow-wrap: anywhere; }
.doc + .doc { border-top: 1px solid var(--line); }
.doc p { margin: 4px 0 0; }
.body { flex: 1; min-width: 0; }
.gap { width: 16px; flex: none; }
</style>
