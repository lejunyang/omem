<script lang="ts">
/** One open at a time, across the page: a pinned one gives way to the next. */
let closeOpen: (() => void) | null = null;
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

/**
 * What a name means, kept out of the page: a small (i) after the slot, the explanation floating while the
 * pointer is on either or while the keyboard is in them, pinned by a click on the (i) (touch). For a name in
 * a row or a list of choices; a sentence that explains a whole card stays `HelpText`. `text`: one paragraph
 * or several, the first being the explanation itself. `skipTab`: the slot has a control that takes the focus
 * already, so the (i) is no second stop.
 */
const props = defineProps<{ text: string | string[]; skipTab?: boolean }>();
const lines = computed(() => (Array.isArray(props.text) ? props.text : [props.text]).filter(Boolean));

const host = ref<HTMLElement>();
const pop = ref<HTMLElement>();
const open = ref(false);
const pinned = ref(false);
const pos = ref({ top: 0, left: 0 });
const uid = `tip-${Math.random().toString(36).slice(2, 9)}`;
let timer: ReturnType<typeof setTimeout> | undefined;

function place() {
  const r = host.value?.getBoundingClientRect(), p = pop.value?.getBoundingClientRect();
  if (!r || !p) return;
  const up = r.bottom + 6 + p.height > window.innerHeight - 8 && r.top - 6 - p.height >= 8;
  pos.value = { top: up ? r.top - 6 - p.height : r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - p.width - 8)) };
}
async function show() {
  clearTimeout(timer);
  if (open.value || !lines.value.length) return;
  closeOpen?.();
  closeOpen = hide;
  open.value = true;
  listen(true);
  await nextTick();
  place();
}
function hide() {
  clearTimeout(timer);
  open.value = pinned.value = false;
  if (closeOpen === hide) closeOpen = null;
  listen(false);
}
/** A pause before opening, so running the pointer down a list opens nothing; one before closing, to reach the text. */
function enter(e: PointerEvent) {
  if (e.pointerType !== "mouse") return;
  clearTimeout(timer);
  timer = setTimeout(() => void show(), 180);
}
function leave(e: PointerEvent) {
  if (e.pointerType !== "mouse" || pinned.value) return;
  clearTimeout(timer);
  timer = setTimeout(hide, 120);
}
function focusIn(e: FocusEvent) {
  if ((e.target as HTMLElement).matches(":focus-visible")) void show();
}
function focusOut() {
  if (!pinned.value) hide();
}
function pin() {
  if (pinned.value) return hide();
  void show();
  pinned.value = true;
}
function onDoc(e: Event) {
  if (!host.value?.contains(e.target as Node) && !pop.value?.contains(e.target as Node)) hide();
}
/** Esc closes what is pinned here before the sheet around it; one that only hovers lets the key through. */
function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  if (pinned.value) (e.preventDefault(), e.stopPropagation());
  hide();
}
function listen(on: boolean) {
  const act = on ? "addEventListener" : "removeEventListener";
  document[act]("pointerdown", onDoc, true);
  window[act]("keydown", onKey as EventListener, true);
  window[act]("resize", place);
  window[act]("scroll", place, true);
}
onBeforeUnmount(hide);
</script>

<template>
  <span ref="host" class="help-tip" @pointerenter="enter" @pointerleave="leave" @focusin="focusIn" @focusout="focusOut">
    <slot />
    <button
      v-if="lines.length" type="button" class="help-tip-i" :class="{ open }" :tabindex="skipTab ? -1 : 0"
      :aria-label="`说明：${lines.join(' ')}`" :aria-expanded="open" :aria-controls="open ? uid : undefined" @click.stop.prevent="pin"
    ><Icon name="info" :size="13" /></button>
    <Teleport to="body">
      <div v-if="open" :id="uid" ref="pop" class="help-tip-pop" role="tooltip" :style="{ top: `${pos.top}px`, left: `${pos.left}px` }" @pointerenter="enter" @pointerleave="leave">
        <p v-for="(line, i) in lines" :key="i">{{ line }}</p>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.help-tip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  max-width: 100%;
}
.help-tip-i {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--muted);
  opacity: 0.6;
  cursor: help;
}
.help-tip:hover .help-tip-i,
.help-tip-i.open {
  opacity: 1;
}
.help-tip-i:hover,
.help-tip-i.open {
  color: var(--accent);
}
.help-tip-i:focus-visible {
  opacity: 1;
  outline: 2px solid var(--accent);
  outline-offset: -1px;
}
</style>

<style>
/* Teleported to body: not scoped. Above a side sheet (39) and its lists (200), below a dialog (300). */
.help-tip-pop {
  position: fixed;
  z-index: 210;
  display: grid;
  gap: 6px;
  width: max-content;
  max-width: min(320px, calc(100vw - 16px));
  max-height: min(60vh, 420px);
  overflow-y: auto;
  padding: 9px 12px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
  color: var(--ink-2);
  box-shadow: var(--shadow-lg);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.6;
}
.help-tip-pop p {
  margin: 0;
}
.help-tip-pop p + p {
  color: var(--muted);
}
</style>
