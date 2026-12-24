<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { get } from "../../../api";
import { toast } from "../../../store";
import { shownSteps, since, STEPS, type Step, type StepFilter } from "../lib/worlds";
import Markdown from "../../../ui/Markdown.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/** What one replay did, in order (`products/timeline.json`): what each role was told, every tool it used, every version of a page. */
const props = defineProps<{ result: string; dir: string; error?: string }>();
const file = (path: string) => get<{ text: string }>(`/api/evals/results/${props.result}/file?path=${encodeURIComponent(`${props.dir}/products/${path}`)}`).then((r) => r.text);

const steps = ref<Step[] | null>(null);
const usage = ref<Record<string, { turns: number; input?: number; output?: number }>>({});
const failed = ref("");
const filter = ref<StepFilter>("all");
const text = ref<{ title: string; body: string } | null>(null);
let gone = false;
onBeforeUnmount(() => { gone = true; });

file("timeline.json").then((t) => { if (!gone) steps.value = JSON.parse(t); }, (e: Error) => { if (!gone) failed.value = e.message; });
file("usage.json").then((t) => { if (!gone) usage.value = (JSON.parse(t) as { roles: typeof usage.value }).roles; }, () => { /* 有的回放没有用量 */ });

const shown = computed(() => shownSteps(steps.value ?? [], filter.value));
const wan = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1).replace(/\.0$/, "")} 万` : String(n));
const cost = computed(() => Object.entries(usage.value).filter(([role]) => role).map(([role, u]) => `${role} ${u.turns} 轮${(u.input ?? 0) + (u.output ?? 0) ? `，${wan((u.input ?? 0) + (u.output ?? 0))} token` : ""}`).join(" · "));
const on = (s: Step) => [...s.pages, ...(s.sources.length ? [`材料 ${s.sources.length} 份`] : [])].slice(0, 6).join("、");

async function open(s: Step) {
  try { text.value = { title: s.what, body: await file(s.file!) }; } catch (e) { toast((e as Error).message, "error"); }
}
</script>

<template>
  <section class="tl">
    <p v-if="error" class="danger small">{{ error }}</p>
    <Skeleton v-if="!steps && !failed" :rows="6" />
    <p v-else-if="failed" class="muted small">这次没有留下过程：{{ failed }}</p>
    <template v-else-if="steps">
      <p v-if="cost" class="muted small">{{ cost }}</p>
      <UiSegmented v-model="filter" size="sm" aria-label="看哪些步骤" :options="Object.entries(STEPS).map(([value, label]) => ({ value: value as StepFilter, label }))" />
      <p v-if="!shown.length" class="muted small">没有这样的步骤。</p>
      <VirtualList v-else :items="shown" :item-key="(_s, i) => i" :estimate="40">
        <template #default="{ item: s }">
          <div class="step" :class="[s.type, { failed: s.failed }]">
            <span class="at muted small">{{ since(steps[0].at, s.at) }}</span>
            <span class="what">
              <span v-if="s.role && s.type !== 'run'" class="muted small role">{{ s.role }}</span>{{ s.what }}
              <span v-if="on(s)" class="muted small on">{{ on(s) }}</span>
            </span>
            <button v-if="s.file" type="button" class="btn ghost sm" @click="open(s)">{{ s.type === "task" ? "看任务" : "看这一稿" }}</button>
          </div>
        </template>
      </VirtualList>
    </template>
    <SideSheet v-if="text" :label="text.title" :width="760" @close="text = null">
      <template #head><strong class="small sheet-title">{{ text.title }}</strong></template>
      <Markdown :source="text.body" compact />
    </SideSheet>
  </section>
</template>

<style scoped>
.tl { display: grid; gap: 8px; align-content: start; min-width: 0; }
.tl > .ui-seg { justify-self: start; }
.tl p { margin: 0; max-width: none; overflow-wrap: anywhere; }
.danger { color: var(--danger); }
.step { display: flex; align-items: baseline; gap: 10px; min-width: 0; padding: 5px 0; font-size: 13px; }
.step.run { margin-top: 6px; border-top: 1px solid var(--line); font-weight: 600; }
.step.failed .what { color: var(--danger); }
.at { flex: none; width: 76px; font-variant-numeric: tabular-nums; font-weight: 400; }
.what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.on { display: block; }
.role { margin-right: 8px; }
.step .btn { flex: none; }
.sheet-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
