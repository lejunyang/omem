<script setup lang="ts">
import { computed } from "vue";
import { refWords } from "../../../lib/refs";
import { useRouter } from "vue-router";
import { citeClick } from "../../../lib/cite-click";
import { memoryLinks } from "../lib/memory-links";
import { openCitation, type CitationTarget } from "../../../store";

/** `holder`: the material this is (mem:<id>), passed with its `src:` citations so the drawer can follow them. */
const props = defineProps<{ text: string; space?: string; holder?: string }>();

const router = useRouter();
type MemoryPart = { text: string; target?: CitationTarget; href?: string };
const RE = /\[([^\]]+)\]\((src:[^)\s]+)\)|\b(src|mem|msg):([\w.-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g;

function src(id: string, from?: string, to?: string): CitationTarget {
  return { kind: "source", id, from: from ? +from : undefined, to: to ? +to : from ? +from : undefined, holder: props.holder };
}
function appendText(out: MemoryPart[], text: string) {
  let last = 0;
  for (const m of text.matchAll(RE)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    last = m.index + m[0].length;
    if (m[1]) {
      const r = /^src:([^#]+)(?:#L(\d+)(?:-L?(\d+))?)?/.exec(m[2]);
      out.push(r ? { text: m[1], target: src(r[1], r[2], r[3]) } : { text: m[0] });
    } else if (m[3] === "src") out.push({ text: refWords(m[0]), target: src(m[4], m[5], m[6]) });
    else out.push({ text: refWords(m[0]), target: { kind: m[3] === "mem" ? "memory" : "message", id: m[4] } });
  }
  if (last < text.length) out.push({ text: text.slice(last) });
}

const parts = computed(() => {
  const out: MemoryPart[] = [];
  let last = 0;
  for (const { start, end, part } of memoryLinks(props.text, props.space)) {
    appendText(out, props.text.slice(last, start));
    out.push(part);
    last = end;
  }
  appendText(out, props.text.slice(last));
  return out;
});

function follow(e: MouseEvent) {
  citeClick(e, { space: props.space, holder: props.holder, preview: true, go: path => void router.push(path) });
}

function open(e: MouseEvent, t: CitationTarget) {
  // Inside the drawer a reference goes one layer deeper; elsewhere it opens the drawer afresh.
  openCitation(t, !(e.target as HTMLElement).closest(".drawer"));
}
</script>

<template>
  <span class="memory-text"><template v-for="(p, i) in parts" :key="i">
    <a v-if="p.href" :key="p.href" :href="p.href" :data-omem="p.href" class="ref" :title="p.href" @click.prevent.stop="follow">{{ p.text }}</a>
    <a v-else-if="p.target" href="#" class="ref" :class="`ref-${p.target.kind}`" :title="p.target.kind === 'page' ? `${p.target.space}:${p.target.slug}` : undefined" @click.prevent.stop="open($event, p.target)">{{ p.text }}</a>
    <template v-else>{{ p.text }}</template>
  </template></span>
</template>

<style scoped>
.ref {
  color: var(--accent);
  text-decoration: none;
  border-bottom: 1px dashed currentColor;
}
.ref:hover {
  text-decoration: none;
  border-bottom-style: solid;
}
/* Prefixed: a bare `page` class would pick up the global page layout (padding). */
.ref-source,
.ref-memory,
.ref-message {
  font-size: 0.92em;
}
</style>
