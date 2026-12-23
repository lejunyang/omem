<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ApiError, get } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import ChangeBlocks from "../../../ui/diff/ChangeBlocks.vue";
import { msText } from "../../rules/lib/first-look";
import { outcomeOf, placeOf, versions, type OutputCheck } from "../lib/output-checks";

/**
 * 运行页的“发出前检查”：这次运行写给人看的文字，每查过一处一行：写到哪、哪几条没过、最后怎样。点开看每个问题怎么答的
 * 和两版对照。没查过、或者看不到内容的运行不出现这一块（GET /api/runs/:id/output-checks）。
 */
const props = defineProps<{ runId: string; status: string; space?: string }>();
const checks = ref<OutputCheck[]>([]);
const failed = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  failed.value = "";
  try {
    const r = await get<{ checks: OutputCheck[] }>(`/api/runs/${encodeURIComponent(props.runId)}/output-checks`);
    if (n === seq) checks.value = r.checks;
  } catch (e) {
    // 别人设成仅私下的内容，这一页别的部分已经说明过。
    if (n === seq && (e as ApiError).status !== 403) failed.value = (e as Error).message;
  }
}
// 运行页切到另一次时整块重新挂；同一次只在状态变了时再读（跑完才有最后的结果）。
watch(() => props.status, load, { immediate: true });

const open = ref<string | null>(null);
const rows = computed(() => checks.value.map((c) => ({ c, end: outcomeOf(c), left: c.revisedProblems ?? [], files: open.value === c.id && c.revised !== null ? [versions(c.text, c.revised)] : null })));
const sure = (v: number | null | undefined) => (v == null ? "" : ` · 把握 ${Math.round(v * 100)}%`);
/** 没过的问题在“没过的”里已经写全了，后面只补它的把握。 */
const sureOf = (c: OutputCheck, text: string) => sure(c.answers.find((a) => a.failed && text.startsWith(`${a.ask}：`))?.sure);
</script>

<template>
  <section v-if="checks.length || failed" class="card pad checks">
    <div class="section-title">发出前检查</div>
    <p v-if="failed" class="small err" role="alert">没读出来：{{ failed }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <article v-for="{ c, end, left, files } in rows" :key="c.id" class="one">
      <button type="button" class="line" :aria-expanded="open === c.id" @click="open = open === c.id ? null : c.id">
        <Icon :name="open === c.id ? 'down' : 'right'" :size="14" class="chev" />
        <span class="grow">
          <span class="top"><strong>{{ c.label }}</strong><span class="small muted">按“{{ c.templateName }}”</span></span>
          <span v-if="c.problems.length && open !== c.id" class="small bad clamp">{{ c.problems.map((p) => p.text).join("；") }}</span>
        </span>
        <span class="small end" :class="end.tone">{{ end.text }}</span>
      </button>
      <div v-if="open === c.id" class="body">
        <template v-if="c.problems.length">
          <h4>{{ c.revised === null ? "没过的" : "原来那版没过的" }}</h4>
          <ul class="small"><li v-for="(p, i) in c.problems" :key="i">{{ p.text }}<span class="muted nb">{{ sureOf(c, p.text) }}</span></li></ul>
        </template>
        <template v-if="left.length">
          <h4>改后那版没过的</h4>
          <ul class="small"><li v-for="(p, i) in left" :key="i">{{ p.text }}</li></ul>
        </template>
        <template v-if="c.answers.some((a) => !a.failed)">
          <h4>{{ c.problems.length ? "别的问题" : "每个问题怎么答的" }}</h4>
          <ul class="small"><li v-for="(a, i) in c.answers.filter((x) => !x.failed)" :key="i">{{ a.ask }}：{{ a.said }}<span class="muted">{{ sure(a.sure) }}{{ a.said === "没做到" ? "，不够，不算没过" : "" }}</span></li></ul>
        </template>
        <p v-if="c.preferred" class="small"><span class="badge accent">你选了{{ c.preferred === "revised" ? "改后的" : "原来的" }}</span></p>
        <ChangeBlocks v-if="files" :files="files" :sides="['原来的', '改后的']" beside />
        <template v-else>
          <h4>查的是这一段</h4>
          <div class="text"><Markdown :source="c.text" :space="space" :linkify="false" compact /></div>
        </template>
        <p class="small muted foot"><span>多等了 {{ msText(c.ms) }}</span><MonoLine v-if="placeOf(c)" :text="placeOf(c)" /></p>
      </div>
    </article>
  </section>
</template>

<style scoped>
.checks {
  margin-bottom: 20px;
}
.err {
  margin: 0;
  color: var(--danger);
}
.one + .one {
  border-top: 1px solid var(--line);
}
.line {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 9px 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.line:hover strong {
  color: var(--accent);
}
.chev {
  flex: none;
  margin-top: 4px;
  color: var(--muted);
}
.grow {
  display: grid;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
}
.top strong {
  font-weight: 500;
}
.bad {
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.end {
  flex: none;
  max-width: 40%;
  margin-top: 2px;
  color: var(--ink-2);
}
.end.ok {
  color: var(--ok);
}
.end.warn {
  color: var(--warn);
}
.body {
  display: grid;
  gap: 8px;
  padding: 2px 0 16px 22px;
  min-width: 0;
}
h4 {
  margin: 4px 0 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
ul {
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 1.3em;
  overflow-wrap: anywhere;
}
.body p {
  margin: 0;
}
.text {
  padding: 8px 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  min-width: 0;
}
.foot {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 14px;
  min-width: 0;
}
.nb {
  white-space: nowrap;
}
/* 窄屏最后怎样换到下面一行，不和左边的文字抢宽度。 */
@media (max-width: 760px) {
  .line {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 2px 8px;
  }
  .end {
    grid-column: 2;
    max-width: none;
    margin: 0;
  }
  .body {
    padding-left: 0;
  }
}
</style>
