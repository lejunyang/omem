<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { ApiError, get, post } from "../../../api";
import type { CasePreview } from "../lib/evals";
import { plainLine } from "../../../lib/plain";
import { fmtTime, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * Which rounds go into the case (GET /api/evals/cases/preview, src/loops/improve/evals/turns.ts): the whole segment of
 * the conversation around this run by default, only this round, or a start and an end inside it. A
 * segment that overlaps a case already collected comes back 409 with that case, linked here.
 */
const props = defineProps<{ runId: string; existing: { id: string; title: string; turnCount?: number }[] }>();
const emit = defineEmits<{ close: []; collected: [id: string] }>();

const preview = ref<CasePreview | null>(null);
const failed = ref("");
const mode = ref<"whole" | "turn" | "range">("whole");
const from = ref(0);
const to = ref(0);
const busy = ref(false);
const clash = ref<{ message: string; caseId: string | null } | null>(null);

onMounted(async () => {
  try {
    const p = await get<CasePreview>(`/api/evals/cases/preview?runId=${encodeURIComponent(props.runId)}`);
    preview.value = p;
    from.value = p.suggested?.from ?? 0;
    to.value = p.suggested?.to ?? p.turns.length - 1;
  } catch (e) {
    failed.value = (e as Error).message;
  }
});

const turns = computed(() => preview.value?.turns ?? []);
const many = computed(() => turns.value.length > 1);
const here = computed(() => Math.max(0, turns.value.findIndex((t) => t.runId === preview.value?.runId)));
/** The rounds that would go in, as indexes into the segment. */
/** The rounds collected by default: this matter, without the ones asked hours later in the same chat. */
const suggested = computed<[number, number]>(() => [preview.value?.suggested?.from ?? 0, preview.value?.suggested?.to ?? turns.value.length - 1]);
const span = computed<[number, number]>(() => (mode.value === "turn" ? [here.value, here.value] : mode.value === "range" ? [from.value, to.value] : suggested.value));
const inside = (i: number) => i >= span.value[0] && i <= span.value[1];
const count = computed(() => span.value[1] - span.value[0] + 1);
const modes = computed(() => [
  { value: "whole" as const, label: `这件事 ${suggested.value[1] - suggested.value[0] + 1} 轮` },
  { value: "turn" as const, label: "只收这一轮" },
  { value: "range" as const, label: "选起止" },
]);
const head = (text: string, n: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return Array.from(t).length > n ? `${Array.from(t).slice(0, n).join("")}…` : t;
};
const roundOptions = computed(() => turns.value.map((t, i) => ({ value: i, label: `第 ${i + 1} 轮`, hint: head(t.question, 24) })));
function setFrom(v: number) {
  from.value = v;
  if (to.value < v) to.value = v;
  clash.value = null;
}
function setTo(v: number) {
  to.value = v;
  if (from.value > v) from.value = v;
  clash.value = null;
}

function body() {
  const p = preview.value!;
  if (mode.value === "turn") return { runId: p.runId, scope: "turn" };
  if (mode.value === "range" && (from.value !== suggested.value[0] || to.value !== suggested.value[1])) return { runId: p.runId, scope: "session", from: turns.value[from.value].runId, to: turns.value[to.value].runId };
  return { runId: p.runId, scope: "session" };
}
type Collected = { id: string; missing: string[]; materials: { sources: number; memories: number; pages: number; calls: { outside: number; commands: number } } };
async function submit() {
  if (!preview.value || busy.value) return;
  busy.value = true;
  clash.value = null;
  try {
    const c = await post<Collected>("/api/evals/cases", body());
    const m = c.materials;
    const kept = [m.sources ? `${m.sources} 份材料` : "", m.memories ? `${m.memories} 条记忆` : "", m.pages ? `${m.pages} 个页面` : "", m.calls.outside + m.calls.commands ? `${m.calls.outside + m.calls.commands} 次外部查询的返回` : ""].filter(Boolean).join("、");
    toast(`已收进评测集${count.value > 1 ? `（${count.value} 轮）` : ""}${kept ? `，冻结了${kept}` : ""}${c.missing.length ? `。材料不全：${c.missing[0]}` : "。参考答案可以在评测集里补"}`, c.missing.length ? "info" : "ok");
    emit("collected", c.id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      const d = (e.data ?? {}) as { caseId?: string };
      clash.value = { message: "这段已经收过：选中的轮次和评测集里的一道题有重叠。", caseId: d.caseId ?? null };
    } else toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}

const box = ref<HTMLElement | null>(null);
let returnFocus: HTMLElement | null = null;
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && !e.defaultPrevented) (e.preventDefault(), emit("close"));
}
onMounted(async () => {
  returnFocus = document.activeElement as HTMLElement | null;
  await nextTick();
  box.value?.querySelector<HTMLElement>("button")?.focus();
});
onBeforeUnmount(() => returnFocus?.focus?.());
const caseLink = (id: string) => ({ path: "/evolution", query: { tab: "evals", case: id } });
</script>

<template>
  <Teleport to="body">
    <div class="ec-scrim" @mousedown.self="emit('close')" @keydown="onKey">
      <form ref="box" class="ec-dialog" role="dialog" aria-modal="true" aria-labelledby="ec-title" @submit.prevent="submit">
        <div class="row">
          <h3 id="ec-title" class="spacer">收进评测集</h3>
          <button type="button" class="btn ghost sm icon" aria-label="关闭" @click="emit('close')"><Icon name="x" :size="15" /></button>
        </div>
        <p class="muted small lead">把这段问答固定成一道题：留下每轮的问题、当时引用的证据和外部查询的返回。多轮的题重答时一轮轮接着问，看第几轮查到。</p>

        <div v-if="existing.length" class="have small">
          <span>已经在评测集里：</span>
          <RouterLink v-for="c in existing" :key="c.id" class="have-link" :to="caseLink(c.id)" @click="emit('close')">{{ c.title }}<template v-if="(c.turnCount ?? 1) > 1"> · {{ c.turnCount }} 轮</template></RouterLink>
        </div>

        <Skeleton v-if="!preview && !failed" :rows="3" variant="text" />
        <p v-else-if="failed" class="warn small">{{ failed }}</p>
        <template v-else-if="preview">
          <div v-if="many" class="pick">
            <UiSegmented v-model="mode" size="sm" aria-label="收哪几轮" :options="modes" @update:model-value="clash = null" />
            <span v-if="mode === 'range'" class="range small">
              <span>从</span>
              <UiSelect :model-value="from" size="sm" width="96px" aria-label="从第几轮" :options="roundOptions" @update:model-value="(v) => setFrom(Number(v))" />
              <span>到</span>
              <UiSelect :model-value="to" size="sm" width="96px" aria-label="到第几轮" :options="roundOptions" @update:model-value="(v) => setTo(Number(v))" />
            </span>
          </div>
          <p v-else class="muted small">这段只有这一轮问答。</p>

          <ol class="turns" aria-label="这段问答的各轮">
            <li v-for="(t, i) in turns" :key="t.runId" class="turn" :class="{ out: !inside(i) }">
              <div class="turn-head small">
                <strong>第 {{ i + 1 }} 轮</strong>
                <span>{{ t.asker }}</span>
                <span class="muted">{{ fmtTime(t.asOf) }}</span>
                <span v-if="many && i === here" class="badge accent">这一轮</span>
                <span v-if="!inside(i)" class="muted">不收</span>
              </div>
              <p class="q" :title="t.question">{{ t.question || "（没有文字）" }}</p>
              <p v-if="t.answer" class="a muted small" :title="plainLine(t.answer, 200)">答：{{ plainLine(t.answer, 200) }}</p>
            </li>
          </ol>
        </template>

        <p v-if="clash" class="clash small" role="alert">
          {{ clash.message }}
          <RouterLink v-if="clash.caseId" :to="caseLink(clash.caseId)" @click="emit('close')">打开那道题</RouterLink>
        </p>

        <div class="row wrap actions">
          <span class="small muted spacer">{{ preview && many ? `将收 ${count} 轮${count > 1 ? "，存成一道多轮题" : ""}` : "" }}</span>
          <button type="button" class="btn" @click="emit('close')">取消</button>
          <button type="submit" class="btn primary" :disabled="!preview || busy">{{ busy ? "正在冻结材料…" : "收进评测集" }}</button>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<style scoped>
.ec-scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 17, 20, 0.36);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 7vh 16px 16px;
  overflow-y: auto;
}
.ec-dialog {
  width: min(600px, 100%);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  padding: 18px 20px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.ec-dialog p {
  margin: 0;
}
h3 {
  margin: 0;
  font-size: 16px;
}
.lead {
  margin-top: -6px;
}
.have {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--accent-soft);
  min-width: 0;
}
.have-link {
  min-width: 0;
  overflow-wrap: anywhere;
}
.pick {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
}
.range {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.turns {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  max-height: 46vh;
  overflow-y: auto;
  min-width: 0;
  border-top: 1px solid var(--line);
}
.turn {
  display: grid;
  gap: 2px;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}
.turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.q,
.a {
  min-width: 0;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.q {
  font-size: 14px;
}
.turn.out .q,
.turn.out .turn-head strong,
.turn.out .turn-head > span:not(.muted) {
  color: var(--muted);
}
.warn,
.clash {
  color: var(--warn);
  overflow-wrap: anywhere;
}
.actions {
  gap: 8px;
}
@media (max-width: 560px) {
  .ec-dialog {
    padding: 16px;
  }
}
</style>
