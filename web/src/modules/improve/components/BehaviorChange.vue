<script lang="ts">
import type { ChangeBlock, ChangeFile } from "../../../ui/diff/ChangeBlocks.vue";
export type { ChangeBlock };
export type BehaviorChangeView = {
  title: string;
  runTitle: string | null;
  reason: string | null;
  runs: number;
  explicit: boolean;
  /** What each write said will differ, why, and what it came from (empty for notices made before these were kept). */
  notes?: { effect: string; reason: string | null; source: string; at: string }[];
  /** Which option of the ask takes the change back (-1: none), and for how many days it can be. */
  undo?: number;
  undoDays?: number;
  target: { kind: string; label: string; name: string };
  current: string | null;
  files: ChangeFile[];
};
</script>

<script setup lang="ts">
import { computed, ref } from "vue";
import { post, type Ask } from "../../../api";
import { diffLayout, diffLayoutOptions, splitFits } from "../../../lib/diffLayout";
import { toast } from "../../../store";
import ChangeBlocks from "../../../ui/diff/ChangeBlocks.vue";
import Markdown from "../../../ui/Markdown.vue";
import RichText from "../../../ui/RichText.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * A change the assistant made to how it works (src/loops/improve/behavior-changes.ts): what will differ and
 * why, undo, then every file's paragraphs before and after (ChangeBlocks: one column or side by side).
 * Shown in the sheet the 进化 list opens (EvolutionCompare.vue) and, inside Feishu, on its own page
 * (`#/ui/<askId>`). `revise`: offer 接着改 (the list starts the conversation).
 */
const props = defineProps<{ ask: Ask; change: BehaviorChangeView; revise?: boolean }>();
const emit = defineEmits<{ answered: []; revise: [] }>();

const busy = ref(false);
async function answer(choice: number) {
  busy.value = true;
  try {
    const r = await post<{ result?: string }>(`/api/asks/${props.ask.id}/answer`, { choice });
    toast(r.result || "已处理", "ok");
    emit("answered");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}

const notes = computed(() => props.change.notes ?? []);
/** Notices made before each write's own words were kept: the run's title and the reason. */
const why = computed(() => (notes.value.length ? "" : [props.change.runTitle, props.change.reason].filter(Boolean).join("：")));
const whyOf = (n: NonNullable<BehaviorChangeView["notes"]>[number]) => (n.reason ? `起因：${n.reason}（${n.source}）` : `起因：${n.source}。`);
/** Notices made when 保留 was an option too have 撤回 second. */
const undo = computed(() => props.change.undo ?? 1);
const status = computed(() => {
  if (props.ask.status === "pending") return "";
  if (props.ask.status === "answered") return props.ask.result || `已选：${props.ask.answer ?? ""}`;
  // Past its days without being taken back, the server closes it with the reason (`lapsed`).
  const a = props.ask as Ask & { lapsed?: string | null; lapsedAs?: string | null };
  const how = a.lapsed ? [a.lapsedAs, a.lapsed].filter(Boolean).join("：") : a.result;
  return how ? `${how}。`.replace(/。。$/, "。") : "这条通知已经失效。";
});
/** Side by side only says something for a file that was there before and after. */
const sideable = computed(() => splitFits.value && props.change.files.some((f) => f.status === "changed"));
</script>

<template>
  <article class="bc">
    <header class="bc-head">
      <p class="kicker small">{{ change.target.label }} · {{ change.target.name }}<template v-if="change.runs > 1"> · 合并了 {{ change.runs }} 次运行的改动</template></p>
      <h1>{{ change.title }}</h1>
      <p v-if="why" class="why"><RichText :text="why" /></p>
      <div v-for="(n, i) in notes" :key="i" class="note">
        <p v-if="notes.length > 1" class="kicker small">第 {{ i + 1 }} 次</p>
        <Markdown :source="n.effect" compact />
        <p class="why small"><RichText :text="whyOf(n)" /></p>
      </div>
      <div class="row acts">
        <template v-if="ask.status === 'pending'">
          <button v-if="undo >= 0" class="btn sm danger" :disabled="busy" @click="answer(undo)">撤回</button>
          <button v-if="revise" class="btn sm" :disabled="busy" @click="emit('revise')">接着改</button>
          <span class="muted small">已经生效，不用处理{{ change.undoDays ? `；${change.undoDays} 天内可以撤回` : "" }}。</span>
        </template>
        <template v-else>
          <button v-if="revise" class="btn sm" @click="emit('revise')">接着改</button>
          <p class="status small" role="status">{{ status }}</p>
        </template>
        <span class="spacer" />
        <UiSegmented v-if="sideable" v-model="diffLayout" size="sm" :options="diffLayoutOptions" aria-label="对照的排列" />
        <a v-if="change.current" class="btn sm ghost" :href="change.current">现在的全文</a>
      </div>
    </header>

    <ChangeBlocks :files="change.files" />
  </article>
</template>

<style scoped>
.bc {
  display: grid;
  gap: 20px;
  min-width: 0;
}
.bc-head {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.kicker {
  margin: 0;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.bc-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.why {
  margin: 0;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.note {
  display: grid;
  gap: 4px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.acts {
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.status {
  margin: 0;
  color: var(--muted);
  overflow-wrap: anywhere;
}
</style>
