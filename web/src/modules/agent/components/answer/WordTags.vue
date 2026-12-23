<script setup lang="ts">
import { ref } from "vue";

/**
 * 一串短词，每个一个可去掉的小标签，末尾打字加一个：回车、顿号、逗号或离开输入框就收进去，空着按退格去掉最后一个。
 */
const words = defineModel<string[]>({ required: true });
const props = defineProps<{ label: string; placeholder: string; max: number; maxLength: number }>();
const typed = ref("");
function take() {
  const next = [...words.value];
  for (const word of typed.value.split(/[、,，\n]+/).map((w) => w.trim()).filter(Boolean)) if (!next.includes(word) && next.length < props.max) next.push(word);
  typed.value = "";
  if (next.length !== words.value.length) words.value = next;
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Enter") (e.preventDefault(), take());
  else if (e.key === "Backspace" && !typed.value && words.value.length) words.value = words.value.slice(0, -1);
}
const onInput = () => /[、,，]/.test(typed.value) && take();
const drop = (word: string) => (words.value = words.value.filter((w) => w !== word));
</script>

<template>
  <div class="words" @click="($event.currentTarget as HTMLElement).querySelector('input')?.focus()">
    <span v-for="w in words" :key="w" class="word">{{ w }}<button type="button" class="x" :aria-label="`去掉 ${w}`" @click.stop="drop(w)">×</button></span>
    <input v-if="words.length < max" v-model="typed" class="typed" :maxlength="maxLength" :aria-label="label" :placeholder="placeholder" @keydown="onKey" @input="onInput" @blur="take" />
    <span v-else class="muted small">最多 {{ max }} 个</span>
  </div>
</template>

<style scoped>
.words {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 36px;
  padding: 5px 8px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
  cursor: text;
}
.words:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.word {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  min-width: 0;
  padding: 0 2px 0 9px;
  border-radius: 999px;
  background: var(--sunken);
  font-size: 13px;
  line-height: 24px;
  overflow-wrap: anywhere;
}
.x {
  flex: none;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--muted);
  font: inherit;
  line-height: 1;
  cursor: pointer;
}
.x:hover {
  color: var(--danger);
}
.typed {
  flex: 1 1 130px;
  min-width: 90px;
  height: 24px;
  border: 0;
  outline: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: 13px;
}
</style>
