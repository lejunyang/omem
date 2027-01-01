<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, put } from "../../../api";
import { fmtTime, state, toast } from "../../../store";
import { capIn } from "../../../lib/caps";
import { pageRoute } from "../../../lib/wiki-references";
import CopyReference from "../../../ui/citations/CopyReference.vue";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import Markdown from "../../../ui/Markdown.vue";
import WikiBodyEditor from "./WikiBodyEditor.vue";
import WikiRecords from "./WikiRecords.vue";
import { recordTitles, documentTag } from "../lib/record-tree";
import type { RecordSummary } from "../lib/records";

type Detail = Pick<RecordSummary, "slug" | "kind" | "title" | "group" | "updatedAt" | "confirmed" | "pending" | "sourceId"> & {
  id: string; href: string; body: string; editable: boolean; base?: string; revision?: string | null;
};
const props = defineProps<{ space: string; slug: string; rows: RecordSummary[]; busy: boolean; error: string; version: number }>();
const emit = defineEmits<{ refresh: []; rendered: [el: HTMLElement] }>();
const route = useRoute(), router = useRouter();
const spaceName = computed(() => state.spaces.find(s => s.id === props.space)?.name ?? props.space);
const kind = computed(() => props.slug.split("/")[0].slice(1) as Detail["kind"]);
const root = computed(() => "~" + kind.value);
const tag = computed(() => documentTag(props.slug));
const source = computed(() => props.slug === "~definitions" && typeof route.query.source === "string" ? route.query.source : "");
const folder = computed(() => !source.value && !tag.value);
const api = computed(() => `/api/wiki/${encodeURIComponent(props.space)}/records/${kind.value}/${tag.value}`);
const selected = ref<Detail>(), issue = ref(""), loading = ref(false), editing = ref(false), saving = ref(false);
const draft = ref(""), problem = ref("");
const unavailable = "当前空间找不到这篇内容，或你已没有查看权限。";
const markup = computed(() => {
  if (!selected.value) return "";
  const { body, title } = selected.value;
  const heading = /^#[ \t]+([^\n]+)\n/.exec(body);
  return heading?.[1].trim() === title ? body.slice(heading[0].length).trimStart() : body;
});
let turn = 0;
async function load() {
  const mine = ++turn;
  issue.value = "";
  if (source.value) {
    if (!props.version || props.busy) return;
    const matches = props.rows.filter(x => x.kind === "definitions" && x.sourceId === source.value);
    if (matches.length !== 1) { issue.value = unavailable; return; }
    const { source: _, ...query } = route.query;
    await router.replace({ path: pageRoute(props.space, matches[0].slug), query, hash: route.hash });
    return;
  }
  if (folder.value) return;
  loading.value = true;
  try {
    const data = await get<Detail>(api.value);
    if (turn !== mine) return;
    if (data.kind !== kind.value || !data.slug?.endsWith(tag.value!) || !data.slug.startsWith(root.value + "/")) throw new Error(unavailable);
    if (data.slug !== props.slug) {
      await router.replace({ path: pageRoute(props.space, data.slug), query: route.query, hash: route.hash });
      return;
    }
    selected.value = data;
  } catch (err) {
    if (turn !== mine) return;
    selected.value = undefined;
    issue.value = (err as { status?: number }).status === 409 ? (err as Error).message : unavailable;
  } finally { if (mine === turn) loading.value = false; }
}
watch([() => props.slug, source], () => {
  selected.value = undefined;
  editing.value = false;
  void load();
}, { immediate: true });
watch(() => props.version, () => { if (!editing.value && !loading.value) void load(); });
watch(() => props.busy, v => { if (!v && source.value) void load(); });
onBeforeUnmount(() => { ++turn; });
async function save() {
  const doc = selected.value, mine = turn;
  if (!doc?.editable || !doc.base || saving.value || !draft.value.trim()) return;
  saving.value = true;
  problem.value = "";
  try {
    await put(api.value, { body: draft.value, base: doc.base, revision: doc.revision ?? null });
    if (turn !== mine) return;
    toast("已保存数据口径", "ok");
    editing.value = false;
    emit("refresh");
    await load();
  } catch (err) {
    if (turn === mine) problem.value = (err as Error).message;
  } finally { saving.value = false; }
}
</script>

<template>
  <div v-if="issue || ((source || folder) && error)" class="empty">
    <p>{{ issue || error }}</p>
    <button class="btn sm" @click="folder || source ? emit('refresh') : load()">重试</button>
  </div>
  <div v-else-if="(folder && busy && !version) || (!folder && !selected)" class="placeholder">
    <Skeleton :rows="9" variant="text" />
  </div>
  <WikiRecords v-else-if="folder" :space="space" :folder="slug" :rows="rows" />
  <article v-else-if="selected" class="article record-page" :class="{ profile: kind === 'profiles' }">
    <div class="crumbs small muted">
      <router-link :to="`/wiki/${encodeURIComponent(space)}`">{{ spaceName }}</router-link> /
      <router-link :to="pageRoute(space, root)">{{ recordTitles[kind] }}</router-link>
      <template v-if="selected.group"> / <router-link :to="pageRoute(space, root + '/' + selected.group)">{{ selected.group }}</router-link></template>
    </div>
    <h1 class="title">{{ selected.title }}</h1>
    <div class="meta row wrap">
      <span class="small muted">{{ selected.confirmed ? "最近确认 " + selected.confirmed : "更新于 " + fmtTime(selected.updatedAt, false) }}</span>
      <span v-if="selected.pending" class="badge warn">{{ selected.pending }} 处待确认</span>
      <span class="spacer" />
      <template v-if="!editing">
        <CopyReference label="复制引用" :href="selected.href" />
        <router-link v-if="kind === 'lines'" class="btn ghost sm" :to="`/${capIn('work.view', space) ? 'work' : 'items'}/${encodeURIComponent(selected.id)}`">查看事项</router-link>
        <button v-if="selected.editable" class="btn ghost sm" @click="draft = selected.body; problem = ''; editing = true"><Icon name="edit" :size="14" />编辑</button>
      </template>
      <template v-else>
        <button class="btn sm" :disabled="saving" @click="editing = false; load()">取消</button>
        <button class="btn primary sm" :disabled="saving || !draft.trim()" @click="save">保存</button>
      </template>
    </div>
    <p v-if="problem && editing" role="alert" class="small problem">{{ problem }}</p>
    <WikiBodyEditor v-if="editing" v-model="draft" :space="space" :slug="slug" definition />
    <Markdown v-else :source="markup" :space="space" :fragment="$route.hash.slice(1)" @rendered="emit('rendered', $event)" />
  </article>
</template>

<style scoped>
.record-page, .placeholder { max-width: 760px; margin: 0 auto; }
.record-page.profile :deep(a[href*="#L"]) { white-space: nowrap; }
.crumbs { margin-bottom: 10px; overflow-wrap: anywhere; }
.title { font-family: var(--serif); font-size: clamp(25px, 3vw, 32px); line-height: 1.35; margin: 0 0 12px; overflow-wrap: anywhere; }
.meta { border-bottom: 1px solid var(--line); padding-bottom: 12px; margin-bottom: 24px; gap: 6px; }
.problem { color: var(--danger); }
</style>
