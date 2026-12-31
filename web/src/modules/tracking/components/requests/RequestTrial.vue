<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, put } from "../../../../api";
import SideSheet from "../../../../ui/SideSheet.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import Skeleton from "../../../../ui/Skeleton.vue";

const props = defineProps<{ space: string; conversations: { id: string; title: string }[] }>();
const emit = defineEmits<{ close: [] }>();
const choices = [{ value: "delivery", label: "应受理" }, { value: "skip", label: "直接办或沿用已有工作" }, { value: "clarify", label: "应先澄清" }] as const;
const issues = [{ id: "person", label: "找错人" }, { id: "handoff", label: "漏交接" }, { id: "duplicate", label: "重复催办" }] as const;
const stages = { pending: "待确认", accepted: "已受理", closed: "确认结束", preview: "仅试算", unseen: "未见记录" };
const reasons = { once: "一次性任务", discussion: "讨论", progress: "进度查询", unclear: "指代不清", delivery: "明确交办" };
const outcomes = { observe: "观察建议", draft: "生成预览", exists: "已有工作", missing: "缺范围或验收", owner: "承接人不可用", tier: "需核对级别", "local-only": "限本地交付", skip: "跳过受理" };
type Score = { expected: typeof choices[number]["value"]; issues: string[] };
type Turn = {
  run: string; at: string; question: string; stage: keyof typeof stages; mode?: "observe" | "assist"; purpose?: keyof typeof reasons;
  outcome?: keyof typeof outcomes; base: string; outdated: boolean; score: Score | null; elapsed: number | null; tokens: number | null;
  items: { id: string; status: string }[]; cards: number;
};
type Report = { until: string; rows: Turn[]; measures: {
  turns: number; labeled: number; proposed: number; accepted: number; falseOffers: number; falseAccepts: number; missed: number;
  wrongPerson: number; handoff: number; duplicate: number; elapsed: number | null; timed: number; tokens: number | null; metered: number;
} };
const conversation = ref(props.conversations[0]?.id ?? "");
const endpoint = computed(() => `/api/tracking/${encodeURIComponent(props.space)}/request-trial`);
const report = ref<Report>(), trial = computed(() => report.value?.measures);
const error = ref(""), busy = ref(false), editing = ref("");
const draft = ref<{ expected: Score["expected"] | null; issues: string[] }>({ expected: null, issues: [] });
const time = (s: string) => new Date(s).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const seconds = (ms: number) => (ms / 1000).toFixed(1);
let seq = 0;
async function load(edit?: { row: Turn; clear: boolean }) {
  const id = ++seq, c = conversation.value;
  const until = edit && report.value?.until;
  busy.value = true;
  error.value = "";
  try {
    if (edit) await put(endpoint.value, { conversation: c, run: edit.row.run, base: edit.row.base, score: edit.clear ? null : draft.value });
    if (id !== seq) return;
    const qs = new URLSearchParams({ conversation: c, ...(until && { until }) });
    const next = await get<Report>(endpoint.value + "?" + qs);
    if (id === seq) {
      report.value = next;
      editing.value = "";
    }
  } catch (e) {
    if (id === seq) {
      report.value = undefined;
      error.value = (e as Error).message;
    }
  } finally {
    if (id === seq) busy.value = false;
  }
}
function edit(row: Turn) {
  draft.value = { expected: row.score?.expected ?? null, issues: [...(row.score?.issues ?? [])] };
  editing.value = row.run;
}
watch([conversation, () => props.space], () => { report.value = undefined; void load(); }, { immediate: true });
</script>

<template>
  <SideSheet label="交付试点复核" tag="交付试点复核" :width="720" @close="emit('close')">
    <template #tools><button type="button" class="btn ghost sm" :disabled="busy" @click="load()">刷新</button></template>
    <div class="trial">
      <UiSelect v-model="conversation" width="100%" aria-label="复核会话" :disabled="busy"
        :options="conversations.map(c => ({ value: c.id, label: c.title || '未命名会话', hint: c.id }))" />
      <div class="small muted">看近 30 天这个会话里你能读到的直接交办和提问，最多 30 轮。判断只存这台设备，只有你可见。不会改事项或通知别人。</div>
      <div v-if="error" role="alert">{{ error }}</div>
      <Skeleton v-else-if="busy && !report" :rows="4" />
      <template v-else-if="trial && report">
        <div v-if="!trial.turns" class="small">没有可复核的已结束对话。</div>
        <template v-else>
          <dl class="figures">
            <div><dt>已复核</dt><dd>{{ trial.labeled }} / {{ trial.turns }}</dd></div>
            <div><dt>发卡轮次</dt><dd>{{ trial.proposed }}</dd></div>
            <div><dt>实际受理</dt><dd>{{ trial.accepted }}</dd></div>
            <div><dt>误受理</dt><dd>{{ trial.falseAccepts }}</dd></div>
          </dl>
          <div class="small audit">
            <span>多发卡 {{ trial.falseOffers }}</span><span>应发未见 {{ trial.missed }}</span>
            <span>找错人 {{ trial.wrongPerson }}</span><span>漏交接 {{ trial.handoff }}</span><span>重复催办 {{ trial.duplicate }}</span>
          </div>
          <div class="small muted">
            <template v-if="trial.elapsed !== null">{{ trial.timed }} 轮有计时，平均 {{ seconds(trial.elapsed) }} 秒。</template>
            <template v-if="trial.tokens !== null">{{ trial.metered }} 轮报告了用量，合计 {{ trial.tokens.toLocaleString() }} token。</template>
            有误或遗漏只算你复核过的轮次。应发未见不含已知的观察和查重结果，未试算时无法判断当时的模式。
          </div>
          <VirtualList :items="report.rows" :item-key="r => r.run" :estimate="125" v-slot="{ item: row }">
            <article>
              <div class="meta small muted">
                <time>{{ time(row.at) }}</time>
                <span v-if="row.mode">{{ row.mode === "observe" ? "观察" : "协助" }}</span>
                <span v-if="row.purpose">{{ reasons[row.purpose] }}</span>
                <span v-if="row.outcome">{{ outcomes[row.outcome] }}</span>
                <b>{{ stages[row.stage] }}</b>
              </div>
              <a :href="`#/runs/${encodeURIComponent(row.run)}`" target="_blank" rel="noopener">{{ row.question }}</a>
              <div class="meta small">
                <a v-for="(item, i) in row.items" :key="item.id" :href="`#/items/${encodeURIComponent(item.id)}`" target="_blank" rel="noopener">看事项{{ row.items.length > 1 ? i + 1 : "" }}</a>
                <span v-if="row.score">{{ choices.find(c => c.value === row.score?.expected)?.label }}</span>
                <span v-for="issue in issues.filter(i => row.score?.issues.includes(i.id))" :key="issue.id">{{ issue.label }}</span>
                <span v-if="row.outdated" class="warn">记录有变化，请重新核对</span>
                <span class="spacer" />
                <button v-if="editing !== row.run" type="button" class="btn sm" :disabled="busy" @click="edit(row)">{{ row.score ? "改判断" : "复核" }}</button>
              </div>
              <div v-if="editing === row.run" class="review">
                <UiSelect v-model="draft.expected" width="100%" aria-label="期望动作" placeholder="这轮应该怎样办？" :disabled="busy" :options="[...choices]" />
                <div class="meta small">
                  <UiCheckbox v-for="issue in issues" :key="issue.id" :disabled="busy" v-model="draft.issues" :value="issue.id">{{ issue.label }}</UiCheckbox>
                </div>
                <div class="meta">
                  <button v-if="row.score" class="btn sm ghost" type="button" :disabled="busy" @click="load({ row, clear: true })">清除判断</button>
                  <span class="spacer" />
                  <button class="btn sm" type="button" :disabled="busy" @click="editing = ''">取消</button>
                  <button class="btn sm primary" type="button" :disabled="busy || !draft.expected" @click="load({ row, clear: false })">记下判断</button>
                </div>
              </div>
            </article>
          </VirtualList>
        </template>
      </template>
    </div>
  </SideSheet>
</template>

<style scoped>
.trial, .review { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.figures { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 0; gap: 10px; }
dt { color: var(--muted); font-size: 12px; }
dd { font-size: 20px; font-weight: 600; margin: 2px 0 0; font-variant-numeric: tabular-nums; }
.audit, .meta { display: flex; gap: 5px 12px; align-items: center; flex-wrap: wrap; }
article { border-top: 1px solid var(--line); padding: 14px 0; display: grid; gap: 7px; grid-template-columns: minmax(0, 1fr); }
article a { color: var(--accent); overflow-wrap: anywhere; }
.meta b { color: var(--ink-2); }
.review { padding: 12px; border: 1px solid var(--line); border-radius: 10px; }
</style>
