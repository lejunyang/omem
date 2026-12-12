<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import Icon from "../../../ui/Icon.vue";
import { askProblems } from "../lib/asks";
import { toast } from "../../../store";

/**
 * The 问法 of a Wiki page or a memory (lib/asks.ts): quiet chips under a small label, and for those who
 * may write it a list to add to, change and remove from, checked against the same limits as the server.
 * Saving only changes the 问法; the text, its version and its review stay as they are.
 *
 * `hideEmpty`: nothing is shown while there are none (a memory row opens the editor from its own button).
 * `edit()` opens the editor from outside.
 */
const props = withDefaults(defineProps<{
  asks: string[];
  title: string;
  limit: number;
  editable?: boolean;
  save: (asks: string[]) => Promise<string[]>;
  label?: string;
  hideEmpty?: boolean;
}>(), { label: "怎么会被问到", editable: false, hideEmpty: false });
const emit = defineEmits<{ saved: [asks: string[]]; close: [] }>();

const editing = ref(false);
const draft = ref<string[]>([]);
const saving = ref(false);
const tried = ref(false);
const box = ref<HTMLElement>();
const shown = ref<string[]>([...props.asks]);
watch(() => props.asks, (v) => { if (!editing.value) shown.value = [...v]; });

const filled = computed(() => draft.value.filter((a) => a.trim()));
const problems = computed(() => askProblems(draft.value, props.title, props.limit));
const full = computed(() => draft.value.length >= props.limit);

function focusRow(i: number) {
  void nextTick(() => box.value?.querySelectorAll<HTMLInputElement>("input.ask-input")[i]?.focus());
}
function edit() {
  draft.value = shown.value.length ? [...shown.value] : [""];
  tried.value = false;
  editing.value = true;
  focusRow(shown.value.length ? 0 : 0);
}
function add() {
  if (full.value) return;
  draft.value.push("");
  focusRow(draft.value.length - 1);
}
function remove(i: number) {
  draft.value.splice(i, 1);
  if (!draft.value.length) draft.value.push("");
  focusRow(Math.min(i, draft.value.length - 1));
}
function onEnter(i: number, e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  if (i === draft.value.length - 1 && draft.value[i].trim() && !full.value) add();
  else if (i < draft.value.length - 1) focusRow(i + 1);
}
function cancel() {
  editing.value = false;
  emit("close");
}
async function commit() {
  tried.value = true;
  if (problems.value.length) return;
  saving.value = true;
  try {
    const saved = await props.save(filled.value.map((a) => a.trim()));
    shown.value = saved;
    editing.value = false;
    emit("saved", saved);
    toast(saved.length ? `已保存 ${saved.length} 条问法` : "已清空问法", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
defineExpose({ edit });
</script>

<template>
  <div v-if="editing" ref="box" class="asks-edit" role="group" :aria-label="`编辑${label}`">
    <div class="asks-edit-head small">
      <strong>{{ label }}</strong>
      <span class="muted">别人会怎么问到这里，一行一种说法，4–80 字，最多 {{ limit }} 条</span>
    </div>
    <div v-for="(_, i) in draft" :key="i" class="ask-line">
      <input
        v-model="draft[i]"
        class="input sm ask-input"
        :aria-label="`第 ${i + 1} 条问法`"
        maxlength="120"
        placeholder="如：退款到账要几天"
        @keydown.enter="onEnter(i, $event)"
        @keydown.esc.stop="cancel"
      />
      <button type="button" class="btn ghost sm icon" :aria-label="`去掉第 ${i + 1} 条`" @click="remove(i)"><Icon name="x" :size="14" /></button>
    </div>
    <ul v-if="tried && problems.length" class="ask-problems small" role="alert">
      <li v-for="p in problems" :key="p">{{ p }}</li>
    </ul>
    <div class="asks-edit-foot">
      <button type="button" class="btn ghost sm" :disabled="full" @click="add"><Icon name="plus" :size="14" />加一条</button>
      <span v-if="full" class="muted small">已经 {{ limit }} 条，是上限</span>
      <span class="grow" />
      <button type="button" class="btn sm" @click="cancel">取消</button>
      <button type="button" class="btn primary sm" :disabled="saving" @click="commit">{{ saving ? "保存中…" : "保存" }}</button>
    </div>
  </div>
  <div v-else-if="shown.length" class="asks">
    <span class="asks-label muted small">{{ label }}</span>
    <ul class="ask-chips">
      <li v-for="a in shown" :key="a" class="ask-chip">{{ a }}</li>
    </ul>
    <button v-if="editable" type="button" class="btn ghost sm asks-change" :aria-label="`修改${label}`" @click="edit"><Icon name="edit" :size="13" />改</button>
  </div>
  <p v-else-if="editable && !hideEmpty" class="asks-empty muted small">
    还没写过别人会怎么问到这页。<button type="button" class="linkish" @click="edit">加一条</button>
  </p>
</template>

<style scoped>
.asks {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 8px;
  min-width: 0;
}
.asks-label {
  flex: none;
}
.ask-chips {
  display: contents;
  list-style: none;
}
.ask-chip {
  max-width: 100%;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--sunken);
  color: var(--ink-2);
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.asks-change {
  gap: 3px;
  padding-inline: 6px;
}
.asks-empty {
  margin: 0;
}
.linkish {
  font: inherit;
  color: var(--accent);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
.linkish:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.asks-edit {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel);
  min-width: 0;
}
.asks-edit-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
}
.ask-line {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.ask-input {
  flex: 1;
  min-width: 0;
}
.ask-problems {
  margin: 0;
  padding-left: 1.2em;
  color: var(--danger);
}
.asks-edit-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.grow {
  flex: 1;
}
</style>
