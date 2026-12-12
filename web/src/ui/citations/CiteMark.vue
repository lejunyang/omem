<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { get } from "../../api";
import { citeMarkTitle, type CiteCounts } from "../../lib/cite-marks";
import { citeRow, citeRowOrder, type CiteListed } from "../../lib/cite-state";
import { openCitation } from "../../store";
import Skeleton from "../Skeleton.vue";

/**
 * A small mark on a material in a list (a memory, a design, a review finding) whose citations' originals
 * changed or are gone since it was written (docs/v2/context/cite-anchors.md §5). Its tooltip says how many.
 * With `holder`, a click opens a popover listing those citations (`GET /api/cite-anchors?holder=`), each
 * opening the citation drawer at what changed; `openLabel` adds a link in its head that opens the material
 * itself (`open`). Without `holder`, a click is `open`.
 */
/** `still`: inside a link (a list row), a plain mark with its tooltip, not a button. */
const props = defineProps<{ counts?: CiteCounts | null; still?: boolean; holder?: string | null; openLabel?: string }>();
const emit = defineEmits<{ open: [] }>();
const title = computed(() => citeMarkTitle(props.counts));
const gone = computed(() => !!props.counts?.gone && !props.counts.changed);

const open = ref(false);
const loading = ref(false);
const failed = ref(false);
const list = ref<CiteListed[]>([]);
const trigger = ref<HTMLButtonElement | null>(null);
const pop = ref<HTMLElement | null>(null);
const pos = ref({ top: 0, left: 0, up: false });
const uid = `cite-${Math.random().toString(36).slice(2, 9)}`;
const rows = computed(() => citeRowOrder(list.value).map((c) => ({ c, ...citeRow(c) })));

const WIDTH = 360;
function place() {
  const r = trigger.value?.getBoundingClientRect();
  if (!r) return;
  const width = Math.min(WIDTH, window.innerWidth - 16);
  const up = window.innerHeight - r.bottom < 240 && r.top > window.innerHeight - r.bottom;
  pos.value = { top: up ? r.top - 4 : r.bottom + 4, left: Math.min(Math.max(8, r.left), window.innerWidth - width - 8), up };
}

let seq = 0;
async function load() {
  const mine = ++seq;
  loading.value = true;
  failed.value = false;
  try {
    const r = await get<{ cites: CiteListed[] }>(`/api/cite-anchors?holder=${encodeURIComponent(props.holder!)}`);
    if (mine === seq) list.value = r.cites;
  } catch {
    if (mine === seq) failed.value = true;
  } finally {
    if (mine === seq) loading.value = false;
  }
}

const items = () => [...(pop.value?.querySelectorAll<HTMLElement>("button") ?? [])];
async function show() {
  place();
  open.value = true;
  void load().then(() => nextTick()).then(focusFirst);
  await nextTick();
  focusFirst();
}
/** The first citation gets focus once listed; while loading, the popover itself holds it. */
function focusFirst() {
  const at = document.activeElement;
  if (!open.value || (at && at !== pop.value && pop.value?.contains(at))) return;
  (pop.value?.querySelector<HTMLElement>(".row-btn") ?? pop.value)?.focus();
}
function hide(refocus = true) {
  if (!open.value) return;
  open.value = false;
  if (refocus) trigger.value?.focus();
}
function click() {
  if (!props.holder) return emit("open");
  open.value ? hide() : void show();
}
function openMaterial() {
  hide();
  emit("open");
}
function openRow(c: CiteListed) {
  // Focus goes back to the mark first, so the drawer gives it back there when it closes.
  hide();
  openCitation({ kind: "source", id: c.sourceId, from: c.lines[0], to: c.lines[1], holder: props.holder! });
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    return hide();
  }
  if (e.key === "Tab") return hide(false);
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const all = items();
  if (!all.length) return;
  const i = all.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : (i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length;
  all[next]?.focus();
}

function onDoc(e: MouseEvent) {
  const t = e.target as Node;
  if (!trigger.value?.contains(t) && !pop.value?.contains(t)) hide(false);
}
const onWin = () => open.value && place();
function listen(on: boolean) {
  if (on) {
    document.addEventListener("mousedown", onDoc, true);
    window.addEventListener("resize", onWin);
    window.addEventListener("scroll", onWin, true);
  } else {
    document.removeEventListener("mousedown", onDoc, true);
    window.removeEventListener("resize", onWin);
    window.removeEventListener("scroll", onWin, true);
  }
}
watch(open, listen);
onBeforeUnmount(() => listen(false));
</script>

<template>
  <span v-if="title && still" class="badge cite-mark still" :class="gone ? 'danger' : 'warn'" :title="title">引用已变</span>
  <button
    v-else-if="title"
    ref="trigger"
    type="button"
    class="badge cite-mark"
    :class="gone ? 'danger' : 'warn'"
    :title="open ? undefined : title"
    :aria-label="title"
    :aria-haspopup="holder ? 'dialog' : undefined"
    :aria-expanded="holder ? open : undefined"
    :aria-controls="holder && open ? uid : undefined"
    @click.stop="click"
    @keydown="open && onKey($event)"
  >引用已变</button>
  <Teleport to="body">
    <div
      v-if="open"
      :id="uid"
      ref="pop"
      class="cite-pop"
      :class="{ up: pos.up }"
      :style="{ top: `${pos.top}px`, left: `${pos.left}px` }"
      role="dialog"
      :aria-label="title ?? '引用已变'"
      tabindex="-1"
      @keydown="onKey"
      @click.stop
    >
      <div class="head">
        <span class="small muted ellipsis">{{ title }}</span>
        <button v-if="openLabel" type="button" class="lnk small" @click="openMaterial">{{ openLabel }}</button>
      </div>
      <Skeleton v-if="loading && !list.length" variant="lines" :rows="2" />
      <p v-else-if="failed" class="small muted none">没取到是哪几处，稍后再点一次。</p>
      <p v-else-if="!rows.length" class="small muted none">现在没有变了的引用。</p>
      <ul v-else>
        <li v-for="r in rows" :key="`${r.c.sourceId}#${r.c.lines[0]}-${r.c.lines[1]}`">
          <button type="button" class="row-btn" :title="r.c.uri ?? r.name" @click="openRow(r.c)">
            <span class="name ellipsis">{{ r.name }}</span>
            <span class="lines small" :class="r.tone">{{ r.lines }}</span>
          </button>
        </li>
      </ul>
    </div>
  </Teleport>
</template>

<style scoped>
.cite-mark.still {
  cursor: help;
}
.cite-mark {
  cursor: pointer;
  border: 0;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
}
.cite-pop {
  position: fixed;
  z-index: 200;
  width: min(360px, calc(100vw - 16px));
  max-height: min(360px, calc(100vh - 16px));
  overflow-y: auto;
  padding: 6px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow-lg);
  outline: none;
}
.cite-pop.up {
  transform: translateY(-100%);
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px 6px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 4px;
}
.head .ellipsis {
  flex: 1;
  min-width: 0;
}
.head .lnk {
  flex: none;
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
.row-btn {
  display: flex;
  align-items: baseline;
  gap: 10px;
  width: 100%;
  padding: 6px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.row-btn:hover,
.row-btn:focus-visible {
  background: var(--accent-soft);
  outline: none;
}
.name {
  flex: 1;
  min-width: 0;
}
.lines {
  flex: none;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.lines.info {
  color: var(--muted);
}
.lines.warn {
  color: var(--warn);
}
.lines.danger {
  color: var(--danger);
}
.none {
  margin: 0;
  padding: 6px;
}
</style>
