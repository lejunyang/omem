<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { del, post, put } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import SideSheet from "../../../../ui/SideSheet.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { formProblem, listsKind, newSectionId, sectionMatches, sectionPatch, toForm, type Outline, type Section } from "../../lib/outline";
import { useContentKinds, usePageKinds } from "../../lib/outline-state";
import { sectionPath } from "../../lib/wikiTree";
import { pageRoute } from "../../../../lib/wiki-references";
import OutlineFiling from "./OutlineFiling.vue";
import OutlineOrganization from "./OutlineOrganization.vue";
import OutlineStart from "./OutlineStart.vue";
import OutlineStep from "./OutlineStep.vue";
import SectionCard from "./SectionCard.vue";
import SectionContents from "./SectionContents.vue";
import SectionForm from "./SectionForm.vue";
import SectionFields from "./SectionFields.vue";
import SectionSearch from "./SectionSearch.vue";

/**
 * 目录提纲（docs/v2/context/wiki-outline.md）：有哪些栏目，各收什么、多少页、照哪页写；能写这个空间的人在这里改、加、删、排序。
 * 还没有提纲时给几种开始的办法；起草、样张还没走完时最上面说清轮到谁。只能读的人看到同样的内容，没有动作。
 */
const props = defineProps<{ space: string; outline: Outline | null; error: string; editable: boolean; manage: boolean; pages: { slug: string; title: string }[]; adding?: boolean; organizing?: boolean; /** 打开时直接看还没归栏的页。 */ filing?: boolean; /** 打开时直接改这一栏。 */ focus?: string }>();
const emit = defineEmits<{ close: []; changed: []; started: []; plan: []; review: [id: string] }>();
const kinds = usePageKinds(() => props.space);
const contentKinds = useContentKinds();
const sections = computed(() => props.outline?.sections ?? []);
const pageSize = 12;
const search = ref("");
const offset = ref(0);
const matches = computed(() => sections.value.map((s, i) => ({ s, i })).filter(({ s }) => sectionMatches(s, search.value, contentKinds.value)));
const shown = computed(() => matches.value.slice(offset.value, offset.value + pageSize));
watch(search, () => { offset.value = 0; });
watch(matches, rows => {
  if (rows.length <= offset.value) offset.value = Math.max(0, Math.ceil(rows.length / pageSize) - 1) * pageSize;
});
const waiting = computed(() => ["drafting", "proposed"].includes(props.outline?.progress?.step ?? ""));
const titleOf = (slug?: string) => props.pages.find((p) => p.slug === slug)?.title;
const at = (path: string) => `/api/wiki/${encodeURIComponent(props.space)}/sections/${path}`;

// ---- 一次改一个栏目 ----
const NEW = "";
/** 正在改的栏目 id；新加的是空字符串，没在改是 null。 */
const editing = ref<string | null>(null);
let before: Section | null = null;
const form = ref(toForm(null));
const busy = ref(false);
const dirty = () => editing.value !== null && JSON.stringify(form.value) !== JSON.stringify(toForm(before));
const discard = async () => !dirty() || (await confirmDialog("改的内容还没保存，放弃吗？", { okText: "放弃修改", danger: true }));
const box = ref<HTMLElement>();
async function edit(s: Section | null) {
  if (!(await discard())) return;
  before = s;
  form.value = toForm(s);
  editing.value = s?.id ?? NEW;
  await nextTick();
  const el = box.value?.querySelector<HTMLElement>(".editing");
  el?.scrollIntoView({ block: "nearest" });
  el?.querySelector<HTMLInputElement>("input")?.focus();
}
const cancel = async () => { if (await discard()) editing.value = null; };
const close = async () => { if (await discard()) emit("close"); };
onMounted(() => { if (props.adding && props.editable) void edit(null); });
// 提纲是打开以后才读的，读到了再打开要改的那一栏。
watch(() => props.editable && props.focus && props.outline ? props.focus : "", (id) => {
  const i = sections.value.findIndex(s => s.id === id);
  if (i < 0) return;
  offset.value = Math.floor(i / pageSize) * pageSize;
  void edit(sections.value[i]);
}, { immediate: true });

async function act(step: () => Promise<unknown>, done: string) {
  busy.value = true;
  try {
    await step();
    toast(done, "ok");
    emit("changed");
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  } finally {
    busy.value = false;
  }
}
async function save() {
  const problem = formProblem(form.value);
  if (problem) {
    // 表单比一屏长：保存在最底下，缺的多半在最上面。
    box.value?.querySelector(".editing")?.scrollIntoView();
    return toast(problem, "error");
  }
  const id = editing.value || newSectionId(form.value.folder, [...sections.value, ...props.outline!.problems].map((s) => s.id));
  if (await act(() => put(at(id), { ...sectionPatch(form.value, before), base: before ? before.base : null }), before ? "已保存，以后写的页照新的来" : `加上了“${form.value.name.trim()}”`)) editing.value = null;
}
async function remove(s: Section & { pages: number }) {
  const stopsDefinitions = listsKind(s, "definitions") && !sections.value.some(other => other.id !== s.id && listsKind(other, "definitions"));
  const message = [s.pages ? `已有的 ${s.pages} 页留在原处，只是不再归在这个栏目下。` : "", "助理以后不往这里写新页。",
    stopsDefinitions ? "这个空间将停止收录数据口径，已有口径仍保留。" : "", sections.value.length === 1 ? "这是最后一个，删掉后这个空间就没有目录提纲了。" : ""].join("");
  if (await confirmDialog(`删除栏目“${s.name}”？`, { message, okText: "删除", danger: true })) await act(() => del(at(s.id)), "已删除");
}
async function removeFile(id: string) {
  if (await confirmDialog(`删除 ${id}.md？`, { message: "知识库的 Git 历史里还能找回。", okText: "删除", danger: true })) await act(() => del(at(id)), "已删除");
}
async function move(i: number, by: 1 | -1) {
  const ids = sections.value.map((s) => s.id);
  [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
  await act(() => post(at("order"), { ids }), "顺序改好了");
}
</script>

<template>
  <SideSheet label="目录提纲" tag="目录提纲" :width="780" @close="close">
    <div ref="box" class="outline">
      <HelpText>栏目按用户会问的问题分。助理照着它写页面，回答时也先看提纲。</HelpText>
      <p v-if="error" class="small">{{ error }} <button type="button" class="btn ghost sm" @click="emit('changed')">重试</button></p>
      <Skeleton v-else-if="!outline" :rows="5" variant="lines" />
      <template v-else>
        <OutlineStep v-if="outline.progress" :space="space" :progress="outline.progress" :manage="manage" :editable="editable" @changed="emit('changed')" @plan="emit('plan')" @review="emit('review', $event)" />

        <div v-for="p in outline.problems" :key="p.id" class="broken" role="alert">
          <Icon name="alert" :size="16" />
          <div class="grow small">
            <strong>有一个栏目的文件写坏了，规划和写作时跳过它</strong>
            <p><code>library/{{ space }}/sections/{{ p.id }}.md</code>：{{ p.message }}</p>
          </div>
          <button v-if="editable" type="button" class="btn sm" :disabled="busy" @click="removeFile(p.id)">删掉这个文件</button>
        </div>

        <OutlineOrganization v-if="editable && pages.length && !outline.problems.length" v-show="editing === null" :space="space" :outline="outline" :direct="organizing" @started="emit('started')" />
        <OutlineStart v-if="editable && !waiting && editing === null && !outline.problems.length" :space="space" :pages="pages.length" :manage="manage" :current="sections" @changed="emit('changed')" @add="edit(null)" />
        <p v-if="!editable && !sections.length" class="muted">这个空间还没有目录提纲。</p>

        <OutlineFiling v-if="pages.length && !outline.problems.length && editing === null" :space="space" :sections="sections" :editable="editable" :expanded="filing" @changed="emit('changed')" />

        <div v-if="sections.length > pageSize || search" class="row wrap tools">
          <input v-model="search" type="search" class="input" aria-label="筛选栏目" placeholder="栏目名、目录、用途或问法" :disabled="editing !== null" />
          <span class="small muted" role="status">{{ shown.length ? `${offset + 1}–${offset + shown.length} / ${matches.length}` : "没有匹配的栏目" }}</span>
          <button v-if="matches.length > pageSize" type="button" class="btn sm" :disabled="!offset || editing !== null" @click="offset -= pageSize">上一批</button>
          <button v-if="matches.length > pageSize" type="button" class="btn sm" :disabled="offset + pageSize >= matches.length || editing !== null" @click="offset += pageSize">下一批</button>
        </div>
        <div v-for="{ s, i } in shown" :key="s.id" class="item">
          <form v-if="editing === s.id" class="editing" @submit.prevent="save">
            <SectionForm v-model="form" :kinds="kinds" :pages="pages" :sections="sections" :editing="s.id" />
            <SectionFields v-model="form" :space="space" :before="before" />
            <SectionContents v-model="form" :space="space" />
            <SectionSearch v-model="form" />
            <p v-if="form.folder !== s.folder && s.pages" class="small hint">保存后可在“按提纲整理已有页面”里检查这 {{ s.pages }} 页。开始整理前，页面位置不变。</p>
            <div class="row"><span class="spacer" /><button type="button" class="btn sm" @click="cancel">取消</button><button class="btn sm primary" :disabled="busy">保存</button></div>
          </form>
          <SectionCard v-else :space="space" :sections="sections" :section="s" :kinds="kinds" :pages="s.pages" :sample-title="titleOf(s.sample)">
            <template #actions>
              <router-link class="btn ghost sm" :to="pageRoute(space, sectionPath(s.id))">打开</router-link>
              <template v-if="editable">
              <button v-if="sections.length > 1 && !search" type="button" class="btn ghost sm icon up" :disabled="busy || i === 0" :aria-label="`把${s.name}往前排`" title="往前排" @click="move(i, -1)"><Icon name="down" :size="14" /></button>
              <button v-if="sections.length > 1 && !search" type="button" class="btn ghost sm icon" :disabled="busy || i === sections.length - 1" :aria-label="`把${s.name}往后排`" title="往后排" @click="move(i, 1)"><Icon name="down" :size="14" /></button>
              <button type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`删除${s.name}`" title="删除" @click="remove(s)"><Icon name="trash" :size="14" /></button>
              <button type="button" class="btn sm" @click="edit(s)">改</button>
              </template>
            </template>
          </SectionCard>
        </div>

        <form v-if="editing === NEW" class="item editing" @submit.prevent="save">
          <h3>新加一个栏目</h3>
          <SectionForm v-model="form" :kinds="kinds" :pages="pages" :sections="sections" />
          <SectionFields v-model="form" :space="space" :before="null" />
          <SectionContents v-model="form" :space="space" />
          <SectionSearch v-model="form" />
          <div class="row"><span class="spacer" /><button type="button" class="btn sm" @click="cancel">取消</button><button class="btn sm primary" :disabled="busy">加上</button></div>
        </form>
      </template>
    </div>
    <template v-if="editable && sections.length && editing === null" #foot>
      <button type="button" class="btn sm" :disabled="busy" @click="edit(null)"><Icon name="plus" :size="14" />加一个栏目</button>
      <span class="small muted">共 {{ sections.length }} 个栏目</span>
    </template>
  </SideSheet>
</template>

<style scoped>
.outline {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}
.outline p {
  margin: 0;
}
.tools .input { flex: 1 1 210px; min-width: 0; }
.item {
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
.editing {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.editing h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
}
.up :deep(svg) {
  transform: rotate(180deg);
}
.broken {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--danger-soft);
}
.broken > :deep(svg) {
  flex: none;
  margin-top: 2px;
  color: var(--danger);
}
.broken p {
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.grow {
  flex: 1 1 220px;
  min-width: 0;
}
code {
  word-break: break-all;
}
</style>
