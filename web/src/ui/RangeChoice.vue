<script setup lang="ts">
import { computed, ref } from "vue";
import { put } from "../api";
import { state, toast } from "../store";
import HelpText from "./HelpText.vue";
import UiSegmented from "./UiSegmented.vue";

/**
 * “跟着我 / 仅私下” of something in one's own personal space: a source, a memory, a page (src/context/shared/range.ts).
 * Shown nowhere else; the server refuses anyone but the space's own person.
 */
type Range = "mine" | "private";
type Change = { range: Range; sources: number; memories: number; pages: number; items: number; mixed: number; unshared: number; withdrawn: number };
const props = defineProps<{ kind: "source" | "memory" | "page"; id: string; spaceId: string; visibility?: string | null; memoryKind?: string }>();
const emit = defineEmits<{ changed: [private_: boolean] }>();

const member = computed(() => !!state.me && state.me.role !== "owner");
const mine = computed(() => props.spaceId === (member.value ? `personal-${state.me!.id}` : "personal"));
/** A preference says what the person wants: it goes with them wherever it was heard. */
const always = computed(() => props.memoryKind === "preference");
const range = computed<Range>(() => (props.visibility === "private" ? "private" : "mine"));
const busy = ref(false);
const options = [{ value: "mine" as Range, label: "跟着我" }, { value: "private" as Range, label: "仅私下" }];

/** What went with it, in the person's words. */
function told(c: Change) {
  const followed = [[c.memories - Number(props.kind === "memory"), "条记忆"], [c.pages - Number(props.kind === "page"), "个页面"], [c.items, "件事项"]].filter(([n]) => (n as number) > 0).map(([n, what]) => `${n} ${what}`);
  return [
    c.range === "private" ? "改成仅私下了" : "改成跟着你了",
    followed.length ? `由它写出的 ${followed.join("、")}一起改了` : "",
    c.mixed ? `另有 ${c.mixed} 处还有别的依据，没有改，要改请逐个改` : "",
    c.unshared ? `收回了 ${c.unshared} 处分享` : "",
    c.withdrawn ? `撤回了 ${c.withdrawn} 条等别人决定的提议` : "",
  ].filter(Boolean).join("；");
}
async function choose(value: Range) {
  if (busy.value || value === range.value) return;
  busy.value = true;
  try {
    const change = await put<Change>("/api/range", { kind: props.kind, id: props.id, range: value });
    emit("changed", value === "private");
    toast(told(change), "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="mine" class="range small">
    <span class="muted">在哪能用</span>
    <span v-if="always" class="muted">偏好一直跟着你：在哪问助手都照着做。</span>
    <template v-else>
      <UiSegmented :model-value="range" size="sm" aria-label="在哪能用" :options="options" @change="choose" />
      <HelpText class="why">{{ range === "private" ? `只有你能看，你和助手私聊、在网页里问时才用，群里的回答不用${member ? "；omem 的主人也看不到" : ""}。` : member ? "你在哪问助手都能用，包括群里。omem 的主人能不能看，见“我的账号”。" : "只有你能看，你在哪问助手都能用，包括群里。" }}</HelpText>
    </template>
  </div>
</template>

<style scoped>
.range {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.why {
  flex: 1 1 260px;
  min-width: 0;
}
</style>
