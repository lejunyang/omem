<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { dayKey } from "../../../lib/time";
import { post } from "../../../api";
import { fmtTime } from "../../../store";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { proposalQuery, type Proposal } from "../../improve/lib/proposals";
import type { Commitments } from "../lib/item-board";

const props = defineProps<{ itemId: string; data: Commitments; editable: boolean }>();
const router = useRouter();
const picking = ref(false), busy = ref(false), error = ref("");
const selected = ref(""), quote = ref(""), exact = ref(false);
const promised = ref<string | null>(null), review = ref<string | null>(null);
const options = computed(() => props.data.answers.map(a => ({
  value: a.change, label: a.name + " · " + fmtTime(a.saidAt), hint: a.text.slice(0, 80),
})));
const answer = computed(() => props.data.answers.find(a => a.change === selected.value));
const time = (t: string) => t.length === 10 ? t : fmtTime(t);
function edit(change = props.data.answers[0]?.change) {
  picking.value = true;
  selected.value = change ?? "";
  quote.value = answer.value && answer.value.text.length <= 240 ? answer.value.text : "";
  promised.value = review.value = null;
  exact.value = false;
  error.value = "";
}
watch(() => props.itemId, () => { picking.value = false; });
async function propose() {
  if (!answer.value || !promised.value || !quote.value.trim() || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const id = props.itemId;
    const p = await post<Proposal>("/api/proposals", { kind: "item-commitment", input: {
      item_id: id, change: selected.value, quote: quote.value.trim(), promised_at: exact.value ? promised.value : dayKey(promised.value), check_at: review.value ?? undefined,
    } });
    if (props.itemId === id) await router.push({ path: "/evolution", query: proposalQuery(p.ref) });
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="promises" aria-label="承诺与复查">
    <div class="row">
      <strong>承诺与复查</strong>
      <span class="spacer" />
      <button v-if="editable && data.answers.length && !picking" class="btn sm" @click="edit()">从答复中核对</button>
    </div>
    <div v-for="r in data.current" :key="r.id" class="one">
      <div class="row wrap">
        <strong>{{ r.name }} · {{ time(r.promised) }}</strong>
        <span class="badge">{{ r.status }}</span>
        <RouterLink class="small" :to="{ path: '/evolution', query: proposalQuery({ kind: 'item-commitment', id: r.proposal }) }">查看决定</RouterLink>
      </div>
      <div class="said">{{ r.text }}</div>
      <div class="muted small">{{ r.stage ? r.stage + " · " : "" }}{{ r.reviewedAt ? "已核对 " + fmtTime(r.reviewedAt) : r.checkAt ? "复查 " + fmtTime(r.checkAt) : "只记日期" }}</div>
    </div>
    <p v-if="!data.current.length && !picking" class="muted small">收到成员的进展答复。核对原话后可单独记下承诺，保留正式截止。</p>
    <form v-if="picking" class="one" @submit.prevent="propose">
      <UiSelect :model-value="selected" :options="options" aria-label="选择进展答复" @update:model-value="v => edit(String(v))" />
      <div v-if="answer" class="said">{{ answer.text }}</div>
      <div v-if="answer" class="muted small">原话 {{ fmtTime(answer.saidAt) }} · 收到 {{ fmtTime(answer.receivedAt) }}</div>
      <label class="stack">承诺原话<textarea v-model="quote" class="input" maxlength="240" rows="2" placeholder="选取答复中明确承诺的原句" /></label>
      <div class="row wrap">
        <span>承诺时间</span>
        <UiCheckbox v-model="exact" size="sm" @change="promised = null">明确到时刻</UiCheckbox>
      </div>
      <UiDateTime :key="String(exact)" v-model="promised" :date-only="!exact" aria-label="承诺时间" placeholder="选择原话里的日期" />
      <UiDateTime v-model="review" clearable aria-label="另约复查时刻" placeholder="另约复查时刻（可选）" />
      <div class="small muted">{{ review ? "按另约的时间复查。" : exact ? "到承诺时刻复查。" : "只记日期，暂不安排复查。" }}复查只看已有进展，不改截止，不催人。</div>
      <div v-if="error" class="warn small" role="alert">{{ error }}</div>
      <div class="row">
        <button class="btn primary sm" :disabled="busy || !promised || !quote.trim() || !answer">查看提议</button>
        <button type="button" class="btn ghost sm" :disabled="busy" @click="picking = false">取消</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.promises, .one, .stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.promises { border-top: 1px solid var(--line); padding: 12px 0; font-size: 13px; }
.one { border-left: 2px solid var(--line); padding: 4px 12px; }
.wrap { flex-wrap: wrap; }
.said { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 9em; overflow: auto; }
.stack textarea { resize: vertical; }
.promises p { margin: 0; }
</style>
