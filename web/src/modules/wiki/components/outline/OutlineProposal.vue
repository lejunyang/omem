<script setup lang="ts">
import { computed, ref } from "vue";
import { toast } from "../../../../store";
import type { Proposal } from "../../../improve/lib/proposals";
import Icon from "../../../../ui/Icon.vue";
import RichText from "../../../../ui/RichText.vue";
import { changesText, chooseWriting, draftPreview, draftsChange, draftsProblem, toDraft, type Draft, type PlannedPage, type ProposedSection } from "../../lib/outline";
import { managesSpace, useOutline, usePageKinds } from "../../lib/outline-state";
import OutlineStep from "./OutlineStep.vue";
import SectionCard from "./SectionCard.vue";
import SectionContents from "./SectionContents.vue";
import SectionFields from "./SectionFields.vue";
import SectionForm from "./SectionForm.vue";
import SectionSearch from "./SectionSearch.vue";

/**
 * 提议页里的一份目录提纲：一个栏目一张卡，带打算写的页和依据的材料。能决定的人可以去掉栏目和页、改字，
 * 采纳时把改过的那份交上去（`take`，ProposalDetail 调）。采纳之后这里接着说样张写到哪了，写好了就在这里定。
 */
const props = defineProps<{ proposal: Proposal; editable: boolean }>();
const change = computed(() => props.proposal.change as { spaceId: string; sections: ProposedSection[]; questions: string[] });
const space = computed(() => change.value.spaceId);
const kinds = usePageKinds(() => space.value);
const drafts = ref<Draft[]>(change.value.sections.map(toDraft));
const fresh = computed(() => change.value.sections.some((s) => s.pages.length));
const open = ref<string | null>(null);
const said = computed(() => (props.editable ? changesText(drafts.value) : ""));
const left = computed(() => drafts.value.filter((d) => !d.off).length);
function drop(d: Draft) {
  d.off = true;
  if (open.value === d.from.id) open.value = null;
}
/** 收起时看的是改过的样子。 */
const sections = computed(() => draftPreview(drafts.value));
const shown = (d: Draft) => sections.value.find(s => s.id === d.from.id)!;
function edit(d: Draft) {
  // 来源栏目可能刚在这份草稿里改过，打开时取它现在的写法。
  if (d.form.templateFrom) chooseWriting(d.form, sections.value, d.form.templateFrom);
  open.value = d.from.id;
}
function reset() {
  drafts.value = change.value.sections.map(toDraft);
  open.value = null;
}
const cites = (p: PlannedPage) => p.sources.map((s, i) => `[材料 ${i + 1}](${s})`).join("　");

/** 采纳时要交的改动：没改就没有；哪里还不能交就说出来，返回 false。 */
function take(): { change?: unknown } | false {
  const problem = said.value && draftsProblem(drafts.value);
  if (problem) return toast(problem, "error"), false;
  return said.value ? { change: draftsChange(drafts.value) } : {};
}
defineExpose({ take, said });

const { outline, load } = useOutline(() => space.value, () => props.proposal.state === "applied");
const step = computed(() => (outline.value?.progress?.proposalId === props.proposal.ref.id ? outline.value.progress : null));
</script>

<template>
  <div class="plan">
    <template v-if="proposal.state === 'applied'">
      <OutlineStep v-if="step" :space="space" :progress="step" :manage="managesSpace(space)" :editable="false" @changed="load" />
      <p class="small">这些栏目已经写进空间的目录提纲，以后在 <router-link :to="{ path: `/wiki/${space}`, query: { outline: '1' } }">Wiki 页的“目录提纲”</router-link>里改。</p>
    </template>
    <div v-if="change.questions.length && proposal.state === 'pending'" class="ask">
      <strong>助理看不准，要你定的</strong>
      <ul><li v-for="q in change.questions" :key="q">{{ q }}</li></ul>
      <p v-if="editable" class="small">想好了就直接改下面的栏目，比如“写给谁看”。</p>
    </div>
    <p v-if="editable" class="small muted">不要的栏目去掉，说法不对的点“改”。{{ fresh ? "采纳后每个栏目先写一页样张，写好再问你要不要照这样写其余的。" : "采纳后旧页不动，以后写的新页都要归到一个栏目。" }}</p>

    <template v-for="d in drafts" :key="d.from.id">
      <div v-if="d.off" class="card pad gone small"><span class="grow"><s>{{ d.from.name }}</s>　不要这个栏目</span><button type="button" class="btn ghost sm" @click="d.off = false">放回来</button></div>
      <div v-else class="card pad">
        <template v-if="open === d.from.id">
          <div class="forms">
            <SectionForm v-model="d.form" :kinds="kinds" :sections="sections" :editing="d.from.id" />
            <SectionFields v-model="d.form" :space="space" :before="null" />
            <SectionContents v-model="d.form" :space="space" />
            <SectionSearch v-model="d.form" />
          </div>
          <div v-if="d.pages.length" class="field pages">
            <span>打算写的页，第一页先写成样张</span>
            <div v-for="(p, i) in d.pages" :key="p.slug" class="planned">
              <input v-model="p.title" class="input" maxlength="100" :aria-label="`第 ${i + 1} 页的标题`" placeholder="标题" />
              <input v-model="p.who" class="input" maxlength="300" :aria-label="`第 ${i + 1} 页，谁会带着什么问题来找它`" placeholder="谁会带着什么问题来找它" />
              <button v-if="d.pages.length > 1" type="button" class="btn ghost sm icon" :aria-label="`不写“${p.title}”`" title="不写这一页" @click="d.pages.splice(i, 1)"><Icon name="x" :size="14" /></button>
            </div>
          </div>
          <div class="row"><span class="spacer" /><button type="button" class="btn sm" @click="open = null">改好了，收起</button></div>
        </template>
        <SectionCard v-else :space="space" :sections="sections" :section="shown(d)" :kinds="kinds" sample-title="看这一页">
          <template v-if="editable" #actions>
            <button v-if="left > 1" type="button" class="btn ghost sm" @click="drop(d)">去掉</button>
            <button type="button" class="btn sm" @click="edit(d)">改</button>
          </template>
          <div v-if="d.pages.length" class="todo">
            <span class="small muted">打算写的页</span>
            <ol>
              <li v-for="(p, i) in d.pages" :key="p.slug">
                <span class="title">{{ p.title }}<span v-if="i === 0" class="badge accent">先写成样张</span></span>
                <span class="small who">{{ p.who }}</span>
                <RichText v-if="p.sources.length" class="small" :text="`依据：${cites(p)}`" />
              </li>
            </ol>
          </div>
        </SectionCard>
      </div>
    </template>
    <div v-if="said" class="said small" role="status"><span class="grow">你{{ said }}。采纳时按改过的来。</span><button type="button" class="btn ghost sm" @click="reset">恢复原样</button></div>
  </div>
</template>

<style scoped>
.plan {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
.plan p {
  margin: 0;
}
.ask {
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--warn-soft);
}
.ask ul {
  margin: 6px 0;
  padding-left: 20px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.gone,
.said {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}
.gone {
  padding-block: 8px;
  color: var(--muted);
}
.said {
  position: sticky;
  bottom: -18px;
  margin: 0 -18px -18px;
  padding: 10px 18px;
  border-top: 1px solid var(--line);
  background: var(--accent-soft);
}
.grow {
  flex: 1 1 200px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.forms {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.pages {
  margin: 14px 0;
}
.planned {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 28px;
  align-items: center;
  gap: 8px;
}
.todo ol {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
}
.todo li {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  padding-left: 10px;
  border-left: 2px solid var(--line);
}
.title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.who {
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
@media (max-width: 600px) {
  .planned {
    grid-template-columns: minmax(0, 1fr) 28px;
  }
  .planned .input:nth-child(2) {
    grid-area: 2 / 1;
  }
}
</style>
