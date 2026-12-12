<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import Markdown from "../../../ui/Markdown.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { plainLine } from "../../../lib/plain";
import { fmtTime, toast } from "../../../store";

/**
 * A coding delegation while it runs (src/loops/coding/code-steer.ts): the owner's words for the coding
 * Agent without waiting for the round to end, and the review the rounds get from now on. The same
 * as telling the assistant (continue_code_run).
 */
type Note = { id: string; text: string; at: string; deliveredAt?: string };
type RoundReview = { tier?: string; checks?: string[]; split?: boolean; rotate?: boolean };
/** `tasks`: a delegation driven by tasks, where another model takes a second look instead of each round switching. */
const props = defineProps<{ runId: string; coding: boolean; notes: Note[]; review: RoundReview | undefined; tasks?: boolean; space?: string }>();
const emit = defineEmits<{ changed: [] }>();

// What the owner added so far: the latest two by their first line, older ones folded; one opens in full
// (its paragraphs and lists kept), so the input stays on the first screen.
const RECENT = 2;
const latestFirst = computed(() => [...props.notes].reverse());
const olderOpen = ref(false);
const shownNotes = computed(() => (olderOpen.value ? latestFirst.value : latestFirst.value.slice(0, RECENT)));
const openNote = ref<string | null>(null);
const headLine = (n: Note) => plainLine(n.text, 160);
const longNote = (n: Note) => n.text.trim().includes("\n") || n.text.length > 160;

const text = ref("");
const sending = ref(false);
async function send() {
  if (!text.value.trim() || sending.value) return;
  sending.value = true;
  try {
    const r = await post<{ stage: string }>(`/api/runs/${props.runId}/notes`, { text: text.value.trim() });
    text.value = "";
    toast(r.stage === "coding" ? "已交给编码 Agent" : "编码已写完，下一轮带上", "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    sending.value = false;
  }
}

const tiers = ref<{ id: string; name: string }[]>([]);
onMounted(async () => {
  try {
    tiers.value = (await get<{ tiers: { id: string; name: string }[] }>("/api/review-tiers")).tiers;
  } catch {
    /* the review choice is optional */
  }
});
const tier = ref(props.review?.tier ?? "");
const split = ref(props.review?.split !== false);
const rotateOf = (r?: RoundReview) => (r?.rotate === undefined ? "" : r.rotate ? "on" : "off");
const rotate = ref<"" | "on" | "off">(rotateOf(props.review));
watch(() => props.review, (r) => { tier.value = r?.tier ?? ""; split.value = r?.split !== false; rotate.value = rotateOf(r); });
const reviewOpen = ref(false);
const reviewSummary = computed(() => [
  tier.value ? `「${tiers.value.find((t) => t.id === tier.value)?.name ?? tier.value}」档` : "",
  split.value ? "" : "不拆需求",
  rotate.value === "on" ? (props.tasks ? "每次换模型复看" : "每轮换模型") : rotate.value === "off" ? (props.tasks ? "不复看" : "不换模型") : "",
].filter(Boolean).join("，") || "按改动自动选");
const ROTATE = computed(() => props.tasks
  ? [{ value: "" as const, label: "复看由评审负责人定" }, { value: "on" as const, label: "每次换模型复看" }, { value: "off" as const, label: "不复看" }]
  : [{ value: "" as const, label: "模型按档位设置" }, { value: "on" as const, label: "每轮换模型" }, { value: "off" as const, label: "不换模型" }]);
const tierOptions = computed(() => [{ value: "", label: "按改动自动选" }, ...tiers.value.map((t) => ({ value: t.id, label: `「${t.name}」档` }))]);
async function saveReview() {
  try {
    const r = await put<{ current: boolean }>(`/api/runs/${props.runId}/round-review`, { tier: tier.value, split: split.value, ...(rotate.value ? { rotate: rotate.value === "on" } : {}) });
    toast(r.current ? "这一轮就按这个评审" : "这一轮已在评审，从下一轮开始", "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
</script>

<template>
  <section class="card pad block steer">
    <div class="row wrap">
      <div class="section-title flat">补充给编码 Agent</div>
      <span class="spacer" />
      <span class="muted small">{{ coding ? "它下一次调用 omem 工具时收到，最晚在这一轮检查之前" : "这一轮已写完代码，补充随下一轮交给它" }}</span>
    </div>
    <div class="row">
      <input v-model="text" class="input sm grow" placeholder="新要求或纠正，原话就行" aria-label="补充给编码 Agent" @keydown.enter="send" />
      <button class="btn sm" :disabled="sending || !text.trim()" @click="send">发送</button>
    </div>
    <ul v-if="notes.length" class="notes small" aria-label="已补充的要求">
      <li v-for="n in shownNotes" :key="n.id" :class="{ open: openNote === n.id }">
        <button class="nhead" :aria-expanded="longNote(n) ? openNote === n.id : undefined" :disabled="!longNote(n)" @click="openNote = openNote === n.id ? null : n.id">
          <span class="ntext">{{ headLine(n) }}</span>
          <span class="nmeta muted">{{ fmtTime(n.at) }}</span>
          <span class="badge" :class="{ ok: n.deliveredAt }">{{ n.deliveredAt ? "已交给它" : "等待交付" }}</span>
        </button>
        <Markdown v-if="openNote === n.id" class="nfull" compact :source="n.text" :space="space" />
      </li>
      <li v-if="notes.length > RECENT" class="more"><button class="lnk" :aria-expanded="olderOpen" @click="olderOpen = !olderOpen">{{ olderOpen ? "只看最近 2 条" : `更早的 ${notes.length - RECENT} 条` }}</button></li>
    </ul>
    <button class="lnk small review-toggle" :aria-expanded="reviewOpen" @click="reviewOpen = !reviewOpen">之后的评审：{{ reviewSummary }} {{ reviewOpen ? "▴" : "▾" }}</button>
    <div v-if="reviewOpen" class="row wrap small choices">
      <UiSelect v-model="tier" :options="tierOptions" size="sm" width="170px" aria-label="之后各轮的评审档位" @change="saveReview" />
      <UiSelect v-model="rotate" :options="ROTATE" size="sm" width="170px" :aria-label="tasks ? '要不要换模型复看' : '之后各轮评审换不换模型'" @change="saveReview" />
      <UiCheckbox v-model="split" size="sm" @update:model-value="saveReview">拆需求</UiCheckbox>
    </div>
  </section>
</template>

<style scoped>
.steer { display: grid; gap: 8px; }
.flat { margin: 0; }
.grow { flex: 1; min-width: 0; }
.notes { margin: 0; padding: 0; list-style: none; display: grid; gap: 2px; }
.notes li { min-width: 0; border-top: 1px solid var(--line); }
.nhead { display: flex; align-items: center; gap: 4px 10px; width: 100%; min-width: 0; padding: 5px 2px; border: 0; background: none; font: inherit; color: var(--ink); text-align: left; cursor: pointer; }
.nhead:disabled { cursor: default; opacity: 1; }
.nhead:not(:disabled):hover { background: var(--hover); }
.ntext { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.open .ntext { white-space: normal; }
.nmeta { flex: none; white-space: nowrap; }
.nhead .badge { flex: none; }
.nfull { padding: 2px 2px 8px; max-height: 420px; overflow: auto; }
.notes .more { border-top: 0; padding: 2px; }
.review-toggle { justify-self: start; }
.choices { gap: 10px; align-items: center; padding: 8px 10px; border-radius: 8px; background: var(--sunken); }
</style>
