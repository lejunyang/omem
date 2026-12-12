<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { authUrl, get, onServerEvent } from "../../../api";
import Icon from "../../../components/Icon.vue";
import Markdown from "../../../components/Markdown.vue";
import RichText from "../../../components/RichText.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiDesignFrame from "../components/UiDesignFrame.vue";
import UiSegmented from "../../../components/UiSegmented.vue";
import VirtualList from "../../../components/VirtualList.vue";
import { plainLine } from "../../../lib/plain";
import { pageParam } from "../../../lib/route";
import { BRIEF_STATUS, COVERED, durationText, udPath, udSpaces, type BriefStatus, type UiBrief } from "../lib/uidesign";
import { relTime, state } from "../../../store";

/**
 * 设计 → 简报 (docs/v2/ui-design.md §5): what the design assistant handed the designer — the background,
 * the flow, the states, whether the spec covers it — and what the designer decided. The current space's
 * briefs (with its repositories'), newest first; one opened beside the list (`/uidesign/briefs/<id>`).
 */
const id = pageParam("/uidesign/briefs/:id?");
const briefs = ref<UiBrief[] | null>(null);
const filter = ref<"" | BriefStatus>("");
let seq = 0;
async function load() {
  const my = ++seq;
  const lists = await Promise.all(udSpaces(state.spaces, state.space).map((s) => get<UiBrief[]>(`/api/uidesign/briefs?space=${encodeURIComponent(s)}&limit=200`).catch(() => [] as UiBrief[])));
  if (my !== seq) return;
  const seen = new Set<string>();
  briefs.value = lists.flat().filter((b) => !seen.has(b.id) && seen.add(b.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "ask" || e.type === "run") {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 1200);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const shown = computed(() => (briefs.value ?? []).filter((b) => !filter.value || b.status === filter.value));
const filters = computed(() => [
  { value: "" as const, label: "全部" },
  { value: "waiting" as const, label: `等设计 ${(briefs.value ?? []).filter((b) => b.status === "waiting").length || ""}`.trim() },
  { value: "decided" as const, label: "已定" },
  { value: "answered" as const, label: "已答复" },
]);

const open = ref<UiBrief | null>(null);
const openFailed = ref("");
watch(id, async (v) => {
  open.value = null;
  openFailed.value = "";
  if (!v) return;
  try {
    const b = await get<UiBrief>(`/api/uidesign/briefs/${encodeURIComponent(v)}`);
    if (id.value === v) open.value = b;
  } catch (e) {
    if (id.value === v) openFailed.value = (e as Error).message;
  }
}, { immediate: true });
const designer = (b: UiBrief) => (b.designer === state.me?.id ? "你" : b.designerName ?? b.designer);
</script>

<template>
  <UiDesignFrame tab="briefs">
    <template #head>
      <UiSegmented v-model="filter" size="sm" :options="filters" aria-label="简报的状态" />
    </template>
    <template #list>
      <Skeleton v-if="!briefs" :rows="5" />
      <p v-else-if="!shown.length" class="muted small none">{{ briefs.length ? "没有这一类的简报。" : "这个空间还没有简报。群里有人问界面怎么做时，设计助理先问清楚，再把要设计同学定的那一点整理成简报交到这里。" }}</p>
      <VirtualList v-else :items="shown" :item-key="(b) => b.id" :estimate="64">
        <template #default="{ item: b }">
          <router-link :to="udPath('briefs', b.id)" class="ud-row" :class="{ on: b.id === id }" :aria-current="b.id === id ? 'page' : undefined">
            <span class="t clamp2" :title="b.title">{{ b.title }}</span>
            <span class="row wrap small meta">
              <span class="badge" :class="COVERED[b.covered].tone">{{ COVERED[b.covered].label }}</span>
              <span class="badge" :class="BRIEF_STATUS[b.status].tone">{{ BRIEF_STATUS[b.status].label }}</span>
              <span class="muted">{{ b.askedBy }} 问 · {{ relTime(b.createdAt) }}{{ b.leadMs !== null ? ` · 用时 ${durationText(b.leadMs)}` : "" }}</span>
            </span>
          </router-link>
        </template>
      </VirtualList>
    </template>

    <div v-if="id && !open && !openFailed"><Skeleton variant="text" :rows="6" /></div>
    <div v-else-if="openFailed" class="card pad err" role="alert">{{ openFailed }}</div>
    <article v-else-if="open" class="ud-brief">
      <header>
        <h2>{{ open.title }}</h2>
        <p class="row wrap small">
          <span class="badge" :class="COVERED[open.covered].tone">{{ COVERED[open.covered].label }}</span>
          <span class="badge" :class="BRIEF_STATUS[open.status].tone">{{ BRIEF_STATUS[open.status].label }}</span>
          <span class="muted">{{ open.askedBy }} 提问 · 交给 {{ designer(open) }} · {{ relTime(open.createdAt) }}{{ open.leadMs !== null ? ` · 从提问到简报 ${durationText(open.leadMs)}` : "" }}</span>
        </p>
        <p v-if="open.itemId" class="small"><a :href="`#/items/${open.itemId}`">事项：{{ open.itemTitle ?? "打开事项" }}</a></p>
      </header>

      <section v-if="open.decide" class="ud-decide" :class="{ done: open.status === 'decided' }">
        <span class="small muted">要设计同学定的</span>
        <RichText :text="open.decide" :space="open.spaceId" tag="p" />
      </section>
      <section v-if="open.decision" class="ud-decision">
        <span class="small muted">{{ open.status === "overturned" ? `${designer(open)}说“不对，我来看”` : `${designer(open)}的决定` }}{{ open.decidedAt ? ` · ${relTime(open.decidedAt)}` : "" }}</span>
        <p>{{ open.decision }}</p>
      </section>
      <section v-if="open.answer">
        <h3>助手照规范给的做法</h3>
        <Markdown :source="open.answer" :space="open.spaceId" compact />
      </section>
      <section>
        <h3>背景</h3>
        <Markdown :source="open.background" :space="open.spaceId" compact />
      </section>
      <section v-if="open.flow">
        <h3>前后链路</h3>
        <Markdown :source="open.flow" :space="open.spaceId" compact />
      </section>
      <section v-if="open.states.length">
        <h3>涉及的状态</h3>
        <div class="row wrap"><span v-for="s in open.states" :key="s" class="badge">{{ s }}</span></div>
      </section>
      <section v-if="open.options.length">
        <h3>几种做法</h3>
        <ol class="ud-options">
          <li v-for="(o, i) in open.options" :key="i" :class="{ picked: open.decision && plainLine(open.decision).includes(o.label) }">
            <strong>{{ o.label }}</strong>
            <RichText v-if="o.note" :text="o.note" :space="open.spaceId" tag="p" />
            <img v-if="o.image" :src="o.image.startsWith('/api/') ? authUrl(o.image) : o.image" :alt="`${o.label} 的示意图`" loading="lazy" />
            <a v-if="o.proto" :href="o.proto" target="_blank" rel="noopener" class="small">打开原型 <Icon name="external" :size="12" /></a>
          </li>
        </ol>
      </section>
      <p v-if="open.pattern" class="small muted">对应规范里的页面模式：<code>{{ open.pattern }}</code></p>
    </article>
    <div v-else class="empty">
      <Icon name="inbox" :size="34" />
      <h3>简报</h3>
      <p>设计助理在群里问清楚背景以后交的简报：用在哪、前后链路、涉及的状态，规范是否已经覆盖，以及要设计同学拍板的那一点。点左边一份看全文和设计同学的决定。</p>
    </div>
  </UiDesignFrame>
</template>

<style scoped>
.err {
  color: var(--danger);
}
.ud-brief {
  max-width: 760px;
  display: grid;
  gap: 18px;
}
.ud-brief h2 {
  font-family: var(--serif);
  font-size: 22px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.ud-brief header p {
  margin: 6px 0 0;
  gap: 6px;
}
.ud-brief h3 {
  font-size: 14px;
  font-weight: 650;
  margin-bottom: 6px;
}
.ud-decide,
.ud-decision {
  padding: 12px 14px;
  border-radius: var(--radius);
  display: grid;
  gap: 4px;
}
.ud-decide {
  background: var(--warn-soft);
}
.ud-decide.done {
  background: var(--sunken);
}
.ud-decision {
  background: var(--ok-soft);
}
.ud-decide p,
.ud-decision p {
  margin: 0;
}
.ud-options {
  margin: 0;
  padding-left: 1.4em;
  display: grid;
  gap: 10px;
}
.ud-options li {
  display: grid;
  gap: 4px;
  justify-items: start;
}
.ud-options li.picked strong::after {
  content: " · 选了这个";
  color: var(--ok);
  font-weight: 500;
  font-size: 12px;
}
.ud-options p {
  margin: 0;
}
.ud-options img {
  max-width: min(100%, 420px);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
</style>
