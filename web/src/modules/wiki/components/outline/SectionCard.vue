<script setup lang="ts">
import { computed } from "vue";
import { openCitation } from "../../../../store";
import Markdown from "../../../../ui/Markdown.vue";
import { contentText, fieldText, recheckText, searchText, type Section } from "../../lib/outline";
import { useContentKinds, useSearchKinds, type PageKind } from "../../lib/outline-state";

/** 一个栏目，读的样子：回答什么、什么时候看、收什么不收什么；模板和几条规定收起来。`sampleTitle`：照着写的那页的标题。 */
const props = defineProps<{ space: string; section: Section; sections?: Section[]; kinds: PageKind[]; sampleTitle?: string; pages?: number }>();
const contentKinds = useContentKinds(), searchKinds = useSearchKinds();
const facts = computed(() => {
  const s = props.section, source = props.sections?.find(other => other.id === s.templateFrom);
  return [["文章写法", s.templateFrom ? source ? `沿用「${source.name}」（${source.folder}/）` : "沿用其他栏目" : ""], ["什么时候看", s.when], ["收什么", s.collect], ["不收什么", s.skip], ["写给谁看", s.readers.join("、")],
    ["另外列出", (s.contents ?? []).map(c => contentText(c, contentKinds.value)).join("、")], ["怎么查", searchText(s.search, searchKinds.value)]].filter(([, v]) => v);
});
const rules = computed(() => {
  const s = props.section;
  return [`写成“${props.kinds.find((k) => k.kind === s.kind)?.label ?? s.kind}”`, `放在 ${s.folder}/ 下`, s.limits?.chars ? `一页最多 ${s.limits.chars} 字` : "", s.recheck ? `${recheckText(s.recheck)}没核对就复查` : ""].filter(Boolean).join("，");
});
</script>

<template>
  <article class="sec">
    <header>
      <h3>{{ section.name }}</h3>
      <span v-if="pages !== undefined" class="muted small nowrap" title="按页面中记录的栏目统计，不含目录页、口径、画像和工作线">{{ `已归栏 ${pages} 页` }}</span>
      <span v-if="$slots.actions" class="acts"><slot name="actions" /></span>
    </header>
    <p class="answers">{{ section.answers }}</p>
    <dl class="small">
      <template v-for="[k, v] in facts" :key="k"><dt>{{ k }}</dt><dd>{{ v }}</dd></template>
      <template v-if="section.sample">
        <dt>照着写</dt>
        <dd><button type="button" class="link" @click="openCitation({ kind: 'page', space, slug: section.sample }, true)">{{ sampleTitle ?? section.sample }}</button></dd>
      </template>
    </dl>
    <dl v-if="section.fields?.length" class="small">
      <template v-for="f in section.fields" :key="f.name">
        <dt>{{ f.name }}</dt><dd>{{ fieldText(f) }}</dd>
      </template>
    </dl>
    <slot />
    <details>
      <summary class="small">每页怎么写</summary>
      <p class="small muted">{{ rules }}。</p>
      <div class="tpl"><Markdown :source="section.body" :linkify="false" compact /></div>
    </details>
  </article>
</template>

<style scoped>
.sec {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
}
header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.nowrap {
  white-space: nowrap;
}
/* 摆不下时整组换到下一行，不单独掉一个按钮。 */
.acts {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.sec p {
  margin: 0;
}
.answers {
  font-size: 14px;
  line-height: 1.6;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
dl {
  display: grid;
  grid-template-columns: 5.5em minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
  line-height: 1.6;
}
dt {
  color: var(--muted);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.link:hover {
  text-decoration: underline;
}
summary {
  width: fit-content;
  color: var(--muted);
  cursor: pointer;
}
summary:hover {
  color: var(--ink-2);
}
details p {
  margin: 8px 0;
}
.tpl {
  padding: 10px 14px;
  border-radius: 8px;
  background: var(--sunken);
}
</style>
