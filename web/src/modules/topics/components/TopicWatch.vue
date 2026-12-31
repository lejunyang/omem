<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, post } from "../../../api";
import { openCitation } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { base, labelOf, shortTime, type Field, type Head, type Request, type Row } from "../lib/model";

type Settings = { fields: string[]; refs?: string[]; review?: { field: string; days: number; onlyOpenItem: boolean } };
type Report = {
  enabled: boolean; version?: string; settings?: Settings; since?: string; through?: string; continued?: boolean; failed?: number; queued?: number;
  blocked?: boolean; reason?: string | null; visible?: number;
  changes?: { ref: string; title: string; fields: string[]; reason: string; at: string }[];
  review?: { key: string; title: string; ref: string; field: string; end: string; date?: string; topics: string[] }[];
};
type Trial = { seal: string; count: number; fields: string[]; note: string };
const props = defineProps<{ head: Head; space: string; fields: Field[]; rows: Row[] }>();
const emit = defineEmits<{ proposed: [p: Request] }>();
const data = ref<Report>(), failure = ref(""), showing = ref(false), busy = ref(false), editing = ref(false);
const selected = ref<string[]>([]), subset = ref(false), refs = ref<string[]>([]);
const date = ref(""), days = ref("7"), activeOnly = ref(false);
const trial = ref<{ reply: Trial; settings: Settings | null }>();
const path = computed(() => base(props.space) + "/watch");
const fieldName = (id: string) => props.head.draft.columns.find(c => c.field === id)?.label ?? labelOf(props.fields, id);
const choices = computed(() => props.head.draft.columns.map(c => ({ label: fieldName(c.field), value: c.field })));
const deadlines = computed(() => choices.value.filter(c => selected.value.includes(c.value) && props.fields.some(f => f.field === c.value && f.type === "date")));
const allowOpen = computed(() => choices.value.some(c => c.value === "items.status") && (props.head.draft.root === "items" || !!props.head.draft.link));
const options = computed(() => {
  const out = props.rows.map((r, i) => {
    const title = r.values.find(v => ["items.title", "definitions.title", "pages.title", "records." + props.head.draft.model?.identity].includes(v.field));
    return { value: r.ref, label: title?.value ? String(title.value) : "当前记录 " + (i + 1) };
  });
  for (const key of refs.value) if (!out.some(o => o.value === key)) out.push({ value: key, label: "已选的其他记录" });
  return out;
});
const ready = computed(() => selected.value.length && (!subset.value || refs.value.length && refs.value.length <= 20) &&
  (!date.value || /^(\d{1,4})$/.test(days.value) && +days.value <= 3660));
const reviews = computed(() => data.value?.review?.length ?? 0);
const button = computed(() => !data.value ? "查看订阅" : data.value.enabled
  ? reviews.value ? "待复查 " + reviews.value : "我的订阅" : "订阅变化");
let seq = 0;
async function load() {
  const token = ++seq;
  busy.value = true;
  failure.value = "";
  try {
    const next = await get<Report>(path.value + "?topic=" + encodeURIComponent(props.head.id));
    if (token !== seq) return;
    if (data.value?.version !== next.version) { editing.value = false; trial.value = undefined; }
    data.value = next;
  } catch (e) {
    if (seq === token) { failure.value = (e as Error).message; data.value = undefined; trial.value = undefined; }
  } finally { if (token === seq) busy.value = false; }
}
async function open() {
  showing.value = true;
  editing.value = false;
  trial.value = undefined;
  await load();
  if (data.value && !data.value.enabled) change();
}
function change() {
  const settings = data.value?.settings;
  selected.value = settings?.fields.slice() ?? choices.value.map(c => c.value);
  refs.value = settings?.refs?.slice() ?? [];
  subset.value = !!settings?.refs;
  date.value = settings?.review?.field ?? "";
  days.value = String(settings?.review?.days ?? 7);
  activeOnly.value = settings?.review?.onlyOpenItem ?? allowOpen.value;
  trial.value = undefined;
  editing.value = true;
}
const input = (settings: Settings | null) => ({
  topic: props.head.id, revision: props.head.revision, base: data.value?.version, settings,
});
async function send(step: "preview" | "stop" | "propose") {
  if (busy.value || !data.value) return;
  busy.value = true;
  failure.value = "";
  try {
    if (step === "propose" && trial.value) {
      const p = await post<Request>(path.value + "/propose", { ...input(trial.value.settings), seal: trial.value.reply.seal });
      showing.value = false;
      emit("proposed", p);
      return;
    }
    const settings: Settings | null = step === "stop" ? null : {
      fields: selected.value.slice(),
      ...(subset.value && { refs: refs.value.slice() }),
      ...(date.value && { review: { field: date.value, days: +days.value, onlyOpenItem: activeOnly.value && allowOpen.value } }),
    };
    const reply = await post<Trial>(path.value + "/preview", input(settings));
    trial.value = { reply, settings };
  } catch (e) {
    failure.value = (e as Error).message;
    trial.value = undefined;
  } finally { busy.value = false; }
}
function cite(ref: string) {
  if (ref.startsWith("src:")) openCitation({ kind: "source", id: ref.slice(4) });
  if (ref.startsWith("page:")) openCitation({ kind: "page", space: props.space, slug: ref.slice(ref.indexOf("/") + 1) });
}
watch(() => props.head, () => { void load(); }, { immediate: true });
watch(deadlines, list => { if (!list.some(f => f.value === date.value)) date.value = ""; });
onBeforeUnmount(() => { ++seq; });
</script>

<template>
  <button class="btn sm" :class="{ ghost: !reviews }" @click="open"><Icon :name="reviews ? 'clock' : 'eye'" :size="14" />{{ button }}</button>
  <SideSheet v-if="showing" label="个人订阅" tag="个人订阅" @close="showing = false">
    <template #tools>
      <button v-if="trial" class="btn sm" :disabled="busy" @click="trial = undefined">返回</button>
      <button v-if="trial" class="btn sm primary" :disabled="busy" @click="send('propose')">提出并查看</button>
      <button v-else-if="editing" class="btn sm primary" :disabled="busy || !ready" @click="send('preview')">预览订阅</button>
      <button v-else class="btn sm" :disabled="busy" @click="load">刷新</button>
    </template>
    <div class="stack watch">
      <h2>{{ head.draft.name }}</h2>
      <div v-if="failure" class="error" role="alert">{{ failure }} <button class="btn sm" @click="open">重新核对</button></div>
      <Skeleton v-if="busy && !editing && !trial" :rows="4" />
      <template v-else-if="trial">
        <p>{{ trial.reply.note }}</p>
        <template v-if="trial.settings">
          <p>{{ trial.settings.refs ? "仅所选记录" : "现有和新增的可见记录" }} · 当前 {{ trial.reply.count }} 条</p>
          <p>{{ trial.reply.fields.join("、") }}</p>
          <p v-if="trial.settings.review">{{ fieldName(trial.settings.review.field) }}{{ trial.settings.review.days ? "前 " + trial.settings.review.days + " 天" : "当天" }}复查{{ trial.settings.review.onlyOpenItem ? "，只看仍在进行的事项" : "" }}。</p>
          <p v-else>只核对字段变化，不安排到期复查。</p>
        </template>
      </template>
      <template v-else-if="editing && data">
        <p class="small muted">订阅只在本机对你生效。按你能看的范围核对，结果留在专题里，不发消息。</p>
        <label class="field"><span>关心的字段</span><UiSelect v-model="selected" multiple :options="choices" width="100%" aria-label="关心的字段" /></label>
        <UiCheckbox v-model="subset">只核对选定的记录</UiCheckbox>
        <div v-if="subset" class="field">
          <UiSelect v-model="refs" multiple :options="options" width="100%" aria-label="选定的记录" placeholder="从当前结果里选择，最多 20 条" />
          <small class="muted">只列出已加载的记录。需要更多时，先在专题页点继续查。</small>
        </div>
        <template v-if="deadlines.length">
          <label class="field"><span>到期复查</span><UiSelect v-model="date" :options="[{ value: '', label: '只看变化' }, ...deadlines]" width="100%" aria-label="到期复查" /></label>
          <template v-if="date">
            <label class="field"><span>提前几天，填 0 表示当天</span><input class="input" v-model="days" inputmode="numeric" /></label>
            <UiCheckbox v-if="allowOpen" v-model="activeOnly">只复查仍在进行的事项</UiCheckbox>
          </template>
        </template>
        <p v-if="data.enabled" class="muted small">修改订阅后会重新核对当前范围，之前的变化记录不再显示。</p>
      </template>
      <template v-else-if="data">
        <div v-if="data.reason" class="warn">{{ data.reason }}</div>
        <template v-if="data.enabled && !data.blocked && data.settings">
          <p class="muted">{{ data.settings.fields.map(fieldName).join("、") }}</p>
          <p v-if="data.settings.review">{{ fieldName(data.settings.review.field) }}{{ data.settings.review.days ? "前 " + data.settings.review.days + " 天" : "当天" }}核对{{ data.settings.review.onlyOpenItem ? "，仅限未结束的事项" : "" }}。</p>
          <div class="counts">
            <div>可见记录<b>{{ data.visible }}</b></div>
            <div>待核对<b>{{ data.queued }}</b></div>
            <div>待重试<b>{{ data.failed }}</b></div>
          </div>
          <p class="small muted">{{ data.through ? "上次完成一轮核对 " + shortTime(data.through) : "等待首轮核对完成" }}{{ data.continued ? "，正在分批继续" : "" }}。仅供本人查看。</p>
          <h3>到期复查</h3>
          <p class="muted" v-if="!reviews">当前没有需要复查的记录。</p>
          <VirtualList v-if="data.review?.length" :items="data.review" :item-key="w => w.key" :estimate="78" v-slot="{ item: w }">
          <article>
            <RouterLink v-if="w.ref.startsWith('item:')" :to="'/items/' + w.ref.slice(5)">{{ w.title }} · 查看事项</RouterLink>
            <strong v-else>{{ w.title }}</strong>
            <div>{{ w.field }} · {{ w.date || shortTime(w.end) }}</div>
            <small v-if="w.topics.length > 1" class="muted">{{ w.topics.length }} 个专题共用这次复查</small>
          </article>
          </VirtualList>
          <h3>最近变化</h3>
          <p class="muted" v-if="!data.changes?.length">还没有核实过的变化。</p>
          <VirtualList v-if="data.changes?.length" :items="data.changes" :item-key="c => c.ref" :estimate="95" v-slot="{ item: c }">
          <article>
            <RouterLink v-if="c.ref.startsWith('item:')" :to="'/items/' + c.ref.slice(5)">{{ c.title }}</RouterLink>
            <button v-else-if="/^(src|page):/.test(c.ref)" class="btn ghost sm" @click="cite(c.ref)">{{ c.title }}</button>
            <strong v-else>{{ c.title }}</strong>
            <div>{{ c.reason }} · {{ c.fields.join("、") || "适用条件" }}</div>
            <small class="muted">{{ shortTime(c.at) }}</small>
          </article>
          </VirtualList>
        </template>
        <div class="buttons">
          <button class="btn sm" v-if="data.enabled" @click="send('stop')">停止订阅</button>
          <button class="btn sm" v-if="!data.blocked" @click="change">{{ data.enabled ? "调整订阅" : "选择字段" }}</button>
        </div>
      </template>
    </div>
  </SideSheet>
</template>

<style scoped>
.watch { gap: 15px; overflow-wrap: anywhere; line-height: 1.55; }
h2, h3, p { margin: 0; }
h2 { font-size: 18px; }
h3 { font-size: 15px; padding-top: 10px; border-top: 1px solid var(--line); }
.counts { background: var(--bg); border-radius: var(--radius-sm); padding: 13px; display: grid; grid-template-columns: repeat(3, 1fr); color: var(--ink-2); font-size: 12px; }
.counts b { display: block; font-weight: 600; font-size: 21px; color: var(--ink); }
article { display: grid; gap: 4px; padding-bottom: 10px; }
.buttons { display: flex; gap: 10px; justify-content: end; }
.warn { color: var(--warn); }
.error { color: var(--danger); }
</style>
