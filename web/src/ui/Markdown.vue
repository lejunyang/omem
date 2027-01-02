<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { linkifyPaths, renderCharts, renderMarkdown, renderMermaid } from "../lib/markdown";
import { layoutCallouts, sizeTables } from "../lib/doc-layout";
import { toast } from "../store";
import { headingFor } from "../lib/wiki-references";
import { citeClick, vReadableLinks } from "../lib/cite-click";
import { previewFromClick } from "../lib/image-preview";

/**
 * `runId`: the text is about a coding run (a review finding); `路径:行` opens that run's file instead of an indexed original.
 * `holder`: the material this text is (page:…, design:<id>@<版本>, finding:…): citations open with it (lib/cite-click.ts).
 * `pageTitles`: this space's pages by slug; a bare `[[slug]]` to one of them reads as its title.
 * `compact`: the text sits in a card, a rail or a drawer, not on a reading page (styles.css `.prose.compact`).
 */
const props = withDefaults(defineProps<{ source: string; space?: string; wikiSlug?: string; fragment?: string; preview?: boolean; linkify?: boolean; existingPages?: string[]; pageTitles?: Record<string, string>; breaks?: boolean; runId?: string; holder?: string; compact?: boolean }>(), { linkify: true });
const root = ref<HTMLElement>();
const router = useRouter();
const emit = defineEmits<{ rendered: [el: HTMLElement] }>();
const html = computed(() => renderMarkdown(props.source, {
  breaks: props.breaks,
  wiki: props.wikiSlug && props.space ? { space: props.space, slug: props.wikiSlug } : undefined,
}));

/** A link written as a bare slug takes the page's title; the list of pages may come after the text. */
function nameWikiLinks() {
  if (!props.existingPages && !props.pageTitles) return;
  const missing = "目录中未找到页面，点击检查引用";
  const pages = props.existingPages && new Set(props.existingPages);
  for (const a of root.value?.querySelectorAll<HTMLAnchorElement>("a.wikilink[data-wiki]") ?? []) {
    const target = a.dataset.wiki!.split("#")[0];
    const [space, slug] = target.includes(":") ? target.split(":") : [props.space, target];
    if (space !== props.space) continue;
    const title = props.pageTitles?.[slug];
    if (!a.dataset.omem && title && a.textContent === slug.split("/").pop()) a.textContent = title;
    if (pages && !pages.has(slug)) {
      a.classList.add("missing");
      a.title = missing;
    } else if (a.title === missing) {
      a.classList.remove("missing");
      a.title = a.dataset.omem ?? "";
    }
  }
}

function showSection() {
  if (!root.value || !props.fragment) return;
  const headings = [...root.value.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")];
  const section = headingFor(headings, props.fragment);
  if (section) section.scrollIntoView({ block: "start" });
  else toast("未找到唯一匹配的小节，已打开整页。");
}

let stopDiagrams: (() => void) | undefined;
onBeforeUnmount(() => stopDiagrams?.());

async function enhance() {
  await nextTick();
  if (!root.value) return;
  stopDiagrams?.();
  if (props.linkify) linkifyPaths(root.value);
  layoutCallouts(root.value);
  sizeTables(root.value);
  nameWikiLinks();
  root.value.querySelectorAll<HTMLElement>("h2, h3").forEach((h, i) => (h.id ||= `s-${i + 1}`));
  emit("rendered", root.value);
  showSection();
  stopDiagrams = renderMermaid(root.value);
  void renderCharts(root.value);
}
onMounted(enhance);
watch([html, () => props.fragment], ([next], [before]) => {
  if (next === before) showSection();
  else void enhance();
}, { flush: "post" });
watch([() => props.pageTitles, () => props.existingPages], nameWikiLinks);

function onClick(e: MouseEvent) {
  // A picture opens in the page's preview with the text's other pictures, not in a new tab.
  if (previewFromClick(e, root.value)) return;
  citeClick(e, { space: props.space, runId: props.runId, holder: props.holder, preview: props.preview, go: (path) => void router.push(path) });
}
</script>

<template>
  <div ref="root" class="prose" :class="{ compact }" v-html="html" v-readable-links="html" @click="onClick" />
</template>
