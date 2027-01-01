<script setup lang="ts">
import { computed } from "vue";
import DiffFile from "../../../../ui/diff/DiffFile.vue";
import { refAction } from "../../../../lib/refs";
import { openCitation } from "../../../../store";
import type { DiffEntry } from "../../../../lib/patch";
import { rangeName, SHAPE, slicePatch, WHY, type TourSegment, type TourWhy } from "../../lib/tour";

/** One piece of code in the tour: what it does, why and where that was said, beside its lines of the diff. */
const props = defineProps<{ seg: TourSegment; file?: DiffEntry; runId: string; repo?: string; fresh: boolean; read?: boolean; /** Where the editor opens this piece. */ ide?: string }>();
const lines = computed(() => (props.file ? slicePatch(props.file, props.seg) : []));
const where = computed(() => `${props.repo ? `${props.repo} · ` : ""}${rangeName(props.seg)}`);
/** Lines of the file as it is now: once the code has moved on they no longer say where this was. */
const open = () => openCitation({ kind: "file", runId: props.runId, space: props.seg.space, path: props.seg.file, from: props.seg.side ? undefined : props.seg.start, to: props.seg.side ? undefined : props.seg.end }, true);
const source = (w: TourWhy) => {
  if (!w.ref) return null;
  if (w.ref.startsWith("file:")) return () => openCitation({ kind: "file", runId: props.runId, path: w.ref!.slice(5) }, true);
  return w.ref.startsWith("src:") ? refAction(w.ref) : null;
};
</script>

<template>
  <article class="seg" :class="{ read }">
    <div class="note" :data-ask-label="`导读 · ${where}`">
      <p class="what">{{ seg.what }}</p>
      <div v-for="(w, i) in seg.why" :key="i" class="why">
        <p><span class="badge" :class="WHY[w.source].cls" :title="WHY[w.source].title">{{ WHY[w.source].text }}</span> {{ w.text }}</p>
        <blockquote v-if="w.quote">{{ w.quote }}<cite><a v-if="source(w)" href="#" @click.prevent="source(w)!()">{{ w.label }}</a><template v-else>{{ w.label }}</template></cite></blockquote>
      </div>
      <p v-if="seg.shape" class="shape"><span class="badge" :class="SHAPE[seg.shape.verdict].cls">写法：{{ SHAPE[seg.shape.verdict].text }}</span> {{ seg.shape.text }}</p>
    </div>
    <div class="code">
      <div class="fn"><span class="mono small">{{ where }}</span><span v-if="seg.side" class="badge">删掉的代码</span><button v-if="fresh && file?.status !== 'deleted'" class="btn ghost sm" @click="open">看整个文件</button><a v-if="ide" class="btn ghost sm ide" :href="ide" title="在装了 omem 插件的编辑器里打开，讲解和问答都在那边">在编辑器里看</a></div>
      <DiffFile v-if="lines.length" class="diff" :run-id="runId" :space="seg.space" :lines="lines" :expandable="false" />
      <p v-else class="muted small gone">这份导读没有存下这段代码。</p>
    </div>
    <div class="under"><slot /></div>
  </article>
</template>

<style scoped>
.seg { display: grid; grid-template-columns: minmax(0, 320px) minmax(0, 1fr); border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); overflow: clip; }
.note { display: grid; gap: 12px; align-content: start; padding: 14px 16px; border-right: 1px solid var(--line); font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.note p { margin: 0; }
.note .badge { vertical-align: 1px; }
.why { display: grid; gap: 4px; }
blockquote { margin: 0; padding-left: 10px; border-left: 2px solid var(--line-strong); color: var(--muted); font-size: 13px; line-height: 1.6; white-space: pre-line; }
cite { display: block; font-style: normal; }
.shape { padding-top: 10px; border-top: 1px dashed var(--line-strong); }
.code { min-width: 0; }
.seg.read { border-color: var(--ok); }
.under { grid-column: 1 / -1; min-width: 0; border-top: 1px solid var(--line); }
.fn { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 6px 12px; background: var(--sunken); border-bottom: 1px solid var(--line); }
.fn .mono { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.diff { max-height: 560px; overflow: auto; }
.gone { margin: 0; padding: 12px; }
@media (max-width: 860px) { .ide { display: none; } }
@media (max-width: 1080px) {
  .seg { grid-template-columns: minmax(0, 1fr); }
  .note { border-right: 0; border-bottom: 1px solid var(--line); }
}
</style>
